import { RequestDeadlines } from "../agents/request-deadlines.js";
import { gate } from "@opensteer/shared/test-support/observation";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { createBrowserSessionId } from "@opensteer/protocol/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createId,
  RunnerIdSchema,
  RunIdSchema,
  ThreadIdSchema,
  UserIdSchema,
  DeploymentIdSchema,
  type Request,
  type RunnerId,
} from "@opensteer/core";
import {
  BrowserSessionIdSchema,
  type BrowserSurfaceId,
  type LoginAuthorizationOutcome,
  type CardAuthorizationOutcome,
  type PasswordSignInAuthorityEvent,
} from "@opensteer/protocol";
import { agentWorkBinding } from "@opensteer/database";
import { RealtimeHub } from "@opensteer/orchestration";
import { RequestHold } from "../mcp/request-hold.js";
import type { RunCaller } from "../mcp/agent-caller.js";
import { ContinuationService } from "../agents/continuation-service.js";
import type { BrowserSignInTarget } from "./browser-service.js";
import {
  PasswordSignInService,
  type PasswordSignInServiceOptions,
} from "./password-sign-in-service.js";

const services: Pick<PasswordSignInService, "close">[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  vi.useRealTimers();
});

describe("Passwords wait authority", () => {
  {
    it("refuses another Run's late approval", async () => {
      vi.useFakeTimers();
      const h = harness();
      const starter = h.start();
      await vi.advanceTimersByTimeAsync(1);
      const other = { ...h.call, ...otherRun(), callId: "other" };
      const joined = h.service.join({ ...other, site: h.site });
      h.event({ kind: "needs", need: "approval" });
      expect(await joined).toEqual({ status: "unavailable", reason: "busy", site: h.site });
      expect((await starter).status).toBe("pending");
      expect(
        h.hub.sendPasswordSignIn.mock.calls.some(([, command]) => command.type === "login.cancel"),
      ).toBe(false);
      expect(
        h.requests.openPasswordSignIn.mock.calls.every(
          ([input]) =>
            input.originatingRunId === h.call.runId &&
            input.originatingThreadId === h.call.threadId,
        ),
      ).toBe(true);
      await h.service.respond({
        expectedRevision: "1",
        ownerId: h.call.ownerId,
        requestId: h.request().id,
        sessionId: "test-session",
        revalidate: async () => {},
        decision: {
          kind: "approve",
          loginId: "00000000-0000-4000-8000-000000000001",
          revision: 1,
          remember: false,
          permissionVersion: 6,
        },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(h.resolved).toHaveBeenCalledTimes(1);
    });
  }

  it("ignores a non-approval login.needs(null) event while waiting for login.result", async () => {
    vi.useFakeTimers();
    const h = harness();
    const first = h.start();
    await vi.advanceTimersByTimeAsync(1);
    // Older desktop authorities could emit login.needs(null) right before login.result.
    h.event({ kind: "needs", need: null });
    await vi.advanceTimersByTimeAsync(1);
    expect(
      h.hub.sendPasswordSignIn.mock.calls.some(([, command]) => command.type === "login.cancel"),
    ).toBe(false);
    h.event({
      kind: "result",
      outcome: {
        kind: "authorized",
        account: "a•••",
        loginRef: h.loginRef(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    expect(await first).toMatchObject({
      status: "ready",
      account: "a•••",
      loginRef: h.loginRef(),
    });
    expect(
      h.hub.sendPasswordSignIn.mock.calls.some(([, command]) => command.type === "login.cancel"),
    ).toBe(false);
  });

  it("expires a terminal no-Request identity even when no cancellation was sent", async () => {
    vi.useFakeTimers();
    const h = harness();
    const first = h.start();
    await vi.advanceTimersByTimeAsync(1);
    const start = h.hub.sendPasswordSignIn.mock.calls
      .map(([, command]) => command)
      .find((command) => command.type === "login.authorize" && "loginRef" in command);
    if (start?.type !== "login.authorize") throw new Error("Missing authorization start");
    h.event({ kind: "result", outcome: { kind: "busy" } });
    expect(await first).toMatchObject({ status: "unavailable", reason: "busy" });

    await vi.advanceTimersByTimeAsync(Date.parse(start.expiresAt) - Date.now());
    expect(h.service.join({ ...h.call, site: h.site })).toBeNull();
  });
});

function otherRun() {
  return {
    runId: RunIdSchema.parse("run_00000000-0000-4000-8000-000000000002"),
    threadId: ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000002"),
  };
}

function harness() {
  const vaultRunnerId = RunnerIdSchema.parse("rnr_00000000-0000-4000-8000-000000000001");
  const call = {
    vaultRunnerId,
    callId: "first",
    ownerId: UserIdSchema.parse("usr_00000000-0000-4000-8000-000000000001"),
    reason: "Read the page",
    runId: RunIdSchema.parse("run_00000000-0000-4000-8000-000000000001"),
    threadId: ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001"),
    deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000001"),
  };
  const target = {
    sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000001"),
    deploymentId: call.deploymentId,
    computer: { name: "Test Mac", runnerId: vaultRunnerId },
    signIn: true,
    stateImport: true,
    profileName: null,
    profileId: null,
    live: true,
  } satisfies BrowserSignInTarget;
  const vaults = new Map<RunnerId, { name: string; runnerId: RunnerId }>([
    [vaultRunnerId, target.computer],
  ]);
  const site = "https://example.test";
  let emit: (
    runnerId: typeof target.computer.runnerId,
    event: PasswordSignInAuthorityEvent,
  ) => void = () => {
    throw new Error("No listener");
  };
  let operationId = "";
  let loginRef = "";
  const resolved = vi.fn();
  const hub = {
    onPasswordSignIn: (listener: typeof emit) => {
      emit = listener;
      return () => undefined;
    },
    passwordSignInSupported: vi.fn(() => true),
    cardUseSupported: vi.fn(() => true),
    agentSessionGuardsSupported: vi.fn(() => true),
    refuseOutdatedForAgentSession: vi.fn(async () => ""),
    sendPasswordSignIn: vi.fn<PasswordSignInServiceOptions["authority"]["sendPasswordSignIn"]>(
      async (_runnerId, command) => {
        if (command.type === "signin.probe")
          return { type: "signin.probe.result", passwords: "has-login" };
        if (command.type === "card.probe") return { type: "card.probe.result", cards: "has-card" };
        if (command.type === "login.authorize" && "cardRef" in command) {
          operationId = command.operationId;
          loginRef = command.cardRef;
          return { type: "login.authorize.started" };
        }
        if (command.type === "login.authorize" && "loginRef" in command) {
          operationId = command.operationId;
          loginRef = command.loginRef;
          return { type: "login.authorize.started" };
        }
        if (command.type === "login.approve" && "credential" in command) {
          emit(target.computer.runnerId, {
            type: "login.result",
            operationId,
            outcome: {
              kind: "authorized",
              cardRef: loginRef,
              brand: "Visa",
              lastFour: "4242",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          });
          return { type: "login.approve.result", result: { ok: true } };
        }
        if (command.type === "login.approve") {
          emit(target.computer.runnerId, {
            type: "login.result",
            operationId,
            outcome: {
              kind: "authorized",
              account: "a•••",
              loginRef,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          });
          return { type: "login.approve.result", result: { ok: true } };
        }
        if (command.type === "login.commit") return { type: "login.committed", committed: true };
        // Like the desktop authority, a confirmed cancel is its last word on the operation.
        if (command.type === "login.cancel") return { type: "login.cancelled" };
        return { type: "login.seal.result", status: "denied" };
      },
    ),
  } satisfies PasswordSignInServiceOptions["authority"];
  let request: Request | null = null;
  let runActive = true;
  let workspaceActive = true;
  const requests = {
    get: vi.fn(async () => request),
    revision: vi.fn(async () => "1"),
    hasActiveRunPasswordSignInAuthority: vi.fn(async () => runActive),
    hasDurablePasswordSignInRequestAuthority: vi.fn(
      async ({ ownerId, requestId }) =>
        workspaceActive &&
        request !== null &&
        request.id === requestId &&
        request.requestedBy === ownerId,
    ),
    listPendingPasswordSignIns: vi.fn(async () => []),
    openPasswordSignIn: vi.fn<PasswordSignInServiceOptions["requests"]["openPasswordSignIn"]>(
      async (input) => {
        if (!request || request.status !== "pending")
          request = {
            ...input,
            id: createId("request"),
            status: "pending",
          } as unknown as Request;
        return { request, replayed: false };
      },
    ),
    openAgentPasswordSignIn: vi.fn<
      NonNullable<PasswordSignInServiceOptions["requests"]["openAgentPasswordSignIn"]>
    >(async (input) => {
      request = { ...input, id: createId("request"), status: "pending" } as unknown as Request;
      return { request, replayed: false };
    }),
    settlePasswordSignInRequest: vi.fn<
      PasswordSignInServiceOptions["requests"]["settlePasswordSignInRequest"]
    >(async (input) => {
      if (!request) return null;
      const correction =
        request.status === "fulfilled" &&
        request.response.kind === "external" &&
        request.response.value?.outcome === "authorized" &&
        input.settlement.status === "fulfilled" &&
        input.settlement.response.outcome === "interrupted";
      if (request.status !== "pending" && !correction) return null;
      request = {
        ...request,
        status: input.settlement.status,
        response: {
          kind: "external",
          value:
            input.settlement.status === "declined"
              ? { decision: "declined" }
              : input.settlement.response,
        },
        settlementProvenance: correction
          ? request.settlementProvenance
          : input.settlementSessionId
            ? { sessionId: input.settlementSessionId, deviceLabel: "Test phone" }
            : null,
      } as unknown as Request;
      return { request, replayed: false };
    }),
  } satisfies PasswordSignInServiceOptions["requests"];
  const pins = vi.fn();
  const service = new PasswordSignInService({
    onPendingBrowserPins: pins,
    authority: hub,
    resolveVault: async (_ownerId, runnerId) => vaults.get(runnerId) ?? null,
    requests,
    agentWaitMs: 1_000,
    declineAnswerMs: 50,
    describe: async () => ({
      deploymentId: call.deploymentId,
      deploymentName: "Test",
      threadTitle: "Test",
    }),
    onContinuationReady: resolved,
    onDeadlineChanged: () => deadlines.wake(),
  });
  const deadlines = new RequestDeadlines({
    next: async () => service.nextDeadline(),
    settle: () => service.settleDeadlines(),
    onError: (error) => {
      throw error;
    },
  });
  services.push({
    close: async () => {
      await deadlines.close();
      await service.close();
    },
  });
  return {
    call,
    pins,
    target,
    site,
    service,
    hub,
    requests,
    resolved,
    request: () => request!,
    revokedeployment: () => {
      workspaceActive = false;
    },
    completeRun: () => {
      runActive = false;
    },
    end: () => emit(target.computer.runnerId, { type: "login.ended", operationId }),
    operationId: () => operationId,
    loginRef: () => loginRef,
    /** Another Mac whose vault answers sign-ins. */
    addVault: (name: string) => {
      const runnerId = createId("runner");
      vaults.set(runnerId, { name, runnerId });
      return runnerId;
    },
    emit: (runnerId: RunnerId, event: PasswordSignInAuthorityEvent) => emit(runnerId, event),
    start: () => service.request({ ...call, site, admitStart: () => true }),
    event: (
      event:
        | { kind: "needs"; need: "approval" | null }
        | {
            kind: "result";
            outcome: LoginAuthorizationOutcome | CardAuthorizationOutcome;
          },
    ) =>
      emit(target.computer.runnerId, {
        ...event,
        type: event.kind === "needs" ? "login.needs" : "login.result",
        operationId,
      } as PasswordSignInAuthorityEvent),
  };
}

describe("a vault per Mac", () => {
  it("signs two Macs in to one site at once, each through its own vault alone", async () => {
    vi.useFakeTimers();
    const h = harness();
    const studio = h.addVault("Studio Mac");
    const here = h.start();
    const there = h.service.request({
      ...h.call,
      ...otherRun(),
      callId: "studio",
      vaultRunnerId: studio,
      site: h.site,
      admitStart: () => true,
    });
    await vi.advanceTimersByTimeAsync(1);
    const starts = h.hub.sendPasswordSignIn.mock.calls.flatMap(([runnerId, command]) =>
      command.type === "login.authorize" && "loginRef" in command
        ? [{ runnerId, operationId: command.operationId, loginRef: command.loginRef }]
        : [],
    );
    expect(starts.map(({ runnerId }) => runnerId)).toEqual([h.target.computer.runnerId, studio]);
    const [mine, theirs] = starts;
    const authorized = (start: NonNullable<typeof mine>) => ({
      type: "login.result" as const,
      operationId: start.operationId,
      outcome: {
        kind: "authorized" as const,
        account: "a•••",
        loginRef: start.loginRef,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    // One Mac never answers for another's operation.
    h.emit(studio, authorized(mine!));
    h.emit(studio, authorized(theirs!));
    h.emit(h.target.computer.runnerId, authorized(mine!));
    expect(await here).toMatchObject({ status: "ready", loginRef: mine!.loginRef });
    expect(await there).toMatchObject({ status: "ready", loginRef: theirs!.loginRef });
    const lease = (loginRef: string, vaultRunnerId: RunnerId) =>
      h.service.validateLease({ loginRef, deploymentId: h.call.deploymentId, vaultRunnerId });
    expect(lease(mine!.loginRef, h.target.computer.runnerId)).toBe(true);
    expect(lease(theirs!.loginRef, studio)).toBe(true);
    // A lease fills only the browser on its own vault's Mac.
    expect(lease(mine!.loginRef, studio)).toBe(false);
    expect(lease(theirs!.loginRef, h.target.computer.runnerId)).toBe(false);
    // A later call reuses only the lease of the Mac it names.
    expect(
      await h.service.request({
        ...h.call,
        callId: "again",
        vaultRunnerId: studio,
        site: h.site,
        admitStart: () => true,
      }),
    ).toMatchObject({ status: "ready", loginRef: theirs!.loginRef });
  });

  it("lets a lease type into an app only on its own vault's Mac, and a browser tab's into no phone app", async () => {
    vi.useFakeTimers();
    const h = harness();
    const studio = h.addVault("Studio Mac");
    const mainMac = h.target.computer.runnerId;
    const forApp = h.start();
    const inStudioBrowser = h.service.request({
      ...h.call,
      ...otherRun(),
      callId: "studio-tab",
      vaultRunnerId: studio,
      sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000002"),
      surfaceId: "tab-studio" as BrowserSurfaceId,
      site: h.site,
      admitStart: () => true,
    });
    await vi.advanceTimersByTimeAsync(1);
    const starts = h.hub.sendPasswordSignIn.mock.calls.flatMap(([runnerId, command]) =>
      command.type === "login.authorize" && "loginRef" in command
        ? [{ runnerId, operationId: command.operationId, loginRef: command.loginRef }]
        : [],
    );
    for (const start of starts)
      h.emit(start.runnerId, {
        type: "login.result",
        operationId: start.operationId,
        outcome: {
          kind: "authorized",
          account: "a•••",
          loginRef: start.loginRef,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
      });
    const appLease = (await forApp) as { loginRef: string };
    const tabLease = (await inStudioBrowser) as { loginRef: string };
    const fill = (loginRef: string, where: { vaultRunnerId?: RunnerId; approvedForApp?: true }) =>
      h.service.validateLease({ loginRef, deploymentId: h.call.deploymentId, ...where });
    // The Studio Mac's browser approval never types into an app on the main computer or a phone.
    expect(fill(tabLease.loginRef, { vaultRunnerId: mainMac })).toBe(false);
    expect(fill(tabLease.loginRef, { approvedForApp: true })).toBe(false);
    expect(fill(tabLease.loginRef, { vaultRunnerId: studio })).toBe(true);
    // A login approved for an app types on the Mac whose vault released it, or a phone.
    expect(fill(appLease.loginRef, { vaultRunnerId: mainMac })).toBe(true);
    expect(fill(appLease.loginRef, { vaultRunnerId: studio })).toBe(false);
    expect(fill(appLease.loginRef, { approvedForApp: true })).toBe(true);
  });

  it("asks the named Mac's vault, and names that Mac in the Request", async () => {
    vi.useFakeTimers();
    const h = harness();
    const studio = h.addVault("Studio Mac");
    await h.service.probe(h.call.ownerId, studio, h.site);
    await h.service.probeCard(h.call.ownerId, studio);
    expect(h.hub.sendPasswordSignIn.mock.calls.map(([runnerId]) => runnerId)).toEqual([
      studio,
      studio,
    ]);
    const pending = h.service.request({
      ...h.call,
      vaultRunnerId: studio,
      site: h.site,
      admitStart: () => true,
    });
    await vi.advanceTimersByTimeAsync(1);
    h.emit(studio, {
      type: "login.needs",
      operationId: h.operationId(),
      need: "approval",
    } as PasswordSignInAuthorityEvent);
    expect(await pending).toMatchObject({ status: "pending" });
    expect(h.request().payload).toMatchObject({ computerName: "Studio Mac", runnerId: studio });
  });
});

describe("connected agent login leases", () => {
  it.each([false, true])(
    "requires a personal answer and scopes the released reference (approval %s)",
    async (approve) => {
      vi.useFakeTimers();
      const h = harness();
      const { runId: _runId, ...call } = h.call;
      const connectionId = createId("agentConnection");
      const operationId = createId("agentOperation");
      const bindingId = agentWorkBinding(connectionId, 1);
      const profileId = createId("browserProfile");
      const tabId = createId("tab");
      const browserSessionId = h.target.sessionId;
      const authorized = vi.fn(async () => true);
      const result = h.service.requestForAgent({
        ...call,
        callId: operationId,
        scope: operationId,
        site: h.site,
        sessionId: browserSessionId,
        surfaceId: tabId,
        admitStart: () => true,
        direct: {
          connectionId,
          generation: 1,
          operationId,
          bindingId,
          grantRevision: 3,
          profileId,
          tabGeneration: 1,
          authorized,
          signal: new AbortController().signal,
        },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(h.requests.openAgentPasswordSignIn).toHaveBeenCalledWith(
        expect.objectContaining({
          originatingConnectionId: connectionId,
          originatingThreadId: null,
          generation: 1,
          operationId,
          grantRevision: 3,
        }),
      );
      expect(h.hub.sendPasswordSignIn).toHaveBeenCalledWith(
        h.target.computer.runnerId,
        expect.objectContaining({ type: "login.authorize", alwaysAsk: true }),
      );
      if (!approve) {
        h.event({
          kind: "result",
          outcome: {
            kind: "authorized",
            account: "unprompted",
            loginRef: h.loginRef(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        });
        expect(await result).toMatchObject({ status: "unavailable" });
        expect(h.hub.sendPasswordSignIn).toHaveBeenCalledWith(
          h.target.computer.runnerId,
          expect.objectContaining({ type: "login.cancel" }),
        );
        return;
      }
      await h.service.respond({
        ownerId: call.ownerId,
        requestId: h.request().id,
        expectedRevision: "1",
        sessionId: "phone",
        revalidate: async () => {},
        decision: {
          kind: "approve",
          loginId: "00000000-0000-4000-8000-000000000001",
          revision: 1,
          remember: true,
          permissionVersion: 6,
        },
      });
      expect(await result).toMatchObject({ status: "ready", loginRef: h.loginRef() });
      const fill = {
        loginRef: h.loginRef(),
        deploymentId: call.deploymentId,
        sessionId: browserSessionId,
        bindingId,
        profileId,
        tabId,
        vaultRunnerId: h.target.computer.runnerId,
      };
      expect(h.service.validateLease(fill)).toBe(false);
      await expect(h.service.validateAgentLease(fill)).resolves.toBe(true);
      for (const other of [
        // The agent's next generation of work, and another agent, never fill this lease.
        { bindingId: agentWorkBinding(connectionId, 2) },
        { bindingId: agentWorkBinding(createId("agentConnection"), 1) },
        { sessionId: createBrowserSessionId() },
        { profileId: createId("browserProfile") },
        { tabId: createId("tab") },
        // Another Mac's browser never fills this Mac's lease.
        { vaultRunnerId: createId("runner") },
        { vaultRunnerId: null },
      ])
        await expect(h.service.validateAgentLease({ ...fill, ...other })).resolves.toBe(false);
      authorized.mockResolvedValue(false);
      await expect(h.service.validateAgentLease(fill)).resolves.toBe(false);
      await expect(h.service.replayAgentResult(operationId)).resolves.toBeUndefined();
    },
  );
});

describe("a connected agent's fill on a released Runner", () => {
  it("is refused before any frame, while an own agent's fill still goes", async () => {
    vi.useFakeTimers();
    const h = harness();
    // The Runner of `v0.1.716-insider` does not advertise `agent-session-guards-v1`.
    h.hub.agentSessionGuardsSupported.mockReturnValue(false);
    h.hub.refuseOutdatedForAgentSession.mockResolvedValue(
      "Update Opensteer on Test Mac to fill a saved login for a connected agent.",
    );
    const { runId: _runId, ...call } = h.call;
    const connectionId = createId("agentConnection");
    const operationId = createId("agentOperation");
    await expect(
      h.service.requestForAgent({
        ...call,
        callId: operationId,
        scope: operationId,
        site: h.site,
        sessionId: h.target.sessionId,
        surfaceId: createId("tab"),
        admitStart: () => true,
        direct: {
          connectionId,
          generation: 1,
          operationId,
          bindingId: agentWorkBinding(connectionId, 1),
          grantRevision: 3,
          profileId: createId("browserProfile"),
          tabGeneration: 1,
          authorized: async () => true,
          signal: new AbortController().signal,
        },
      }),
    ).rejects.toMatchObject({
      message: "Update Opensteer on Test Mac to fill a saved login for a connected agent.",
      reason: "runner-outdated",
    });
    expect(h.hub.refuseOutdatedForAgentSession).toHaveBeenCalledWith(
      h.target.computer.runnerId,
      "fill a saved login for a connected agent",
    );
    expect(h.requests.openAgentPasswordSignIn).not.toHaveBeenCalled();
    expect(h.hub.sendPasswordSignIn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "login.authorize" }),
    );

    // An own agent's fill asks by the person's settings, as before, with no new field.
    void h.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.hub.sendPasswordSignIn).toHaveBeenCalledWith(
      h.target.computer.runnerId,
      expect.objectContaining({ type: "login.authorize" }),
    );
    expect(h.hub.sendPasswordSignIn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ alwaysAsk: true }),
    );
  });
});

describe("deployment login leases", () => {
  it("reserves a ref without a browser and reuses it only in its deployment", async () => {
    vi.useFakeTimers();
    const h = harness();
    const started = h.start();
    await vi.advanceTimersByTimeAsync(1);
    h.event({
      kind: "result",
      outcome: {
        kind: "authorized",
        account: "t•••@example.test",
        loginRef: h.loginRef(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    expect(await started).toMatchObject({ status: "ready", loginRef: h.loginRef() });
    expect(await h.service.join({ ...h.call, callId: "reuse", site: h.site })).toMatchObject({
      status: "ready",
      loginRef: h.loginRef(),
    });
    expect(
      h.service.validateLease({ loginRef: h.loginRef(), deploymentId: h.call.deploymentId }),
    ).toBe(true);
    expect(
      h.service.validateLease({
        loginRef: h.loginRef(),
        deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000002"),
      }),
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(
      h.service.validateLease({ loginRef: h.loginRef(), deploymentId: h.call.deploymentId }),
    ).toBe(false);
  });
  it("never republishes an automatic lease after its authority ends", async () => {
    vi.useFakeTimers();
    const h = harness();
    const started = h.start();
    await vi.advanceTimersByTimeAsync(1);
    h.event({
      kind: "result",
      outcome: {
        kind: "authorized",
        account: "masked",
        loginRef: h.loginRef(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    expect(await started).toMatchObject({ status: "ready" });
    expect(h.service.leaseForOperation(h.operationId())).not.toBeNull();
    h.end();
    expect(h.service.leaseForOperation(h.operationId())).toBeNull();
    expect(
      h.service.validateLease({ loginRef: h.loginRef(), deploymentId: h.call.deploymentId }),
    ).toBe(false);
  });
  it("never accepts an authority substituting another reference", async () => {
    vi.useFakeTimers();
    const h = harness();
    const started = h.start();
    await vi.advanceTimersByTimeAsync(1);
    h.event({
      kind: "result",
      outcome: {
        kind: "authorized",
        account: "masked",
        loginRef: "lgn_" + "f".repeat(32),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    });
    expect(await started).toMatchObject({ status: "unavailable" });
    expect(h.service.leaseForOperation(h.operationId())).toBeNull();
  });
  it("opens a personal v6 Request on approval", async () => {
    vi.useFakeTimers();
    const h = harness();
    const started = h.start();
    await vi.advanceTimersByTimeAsync(1);
    h.event({ kind: "needs", need: "approval" });
    await started;
    expect(h.requests.openPasswordSignIn.mock.calls[0]?.[0].payload).toMatchObject({
      scope: "personal",
      permissionVersion: 6,
    });
    expect(h.requests.openPasswordSignIn.mock.calls[0]?.[0].payload).not.toHaveProperty(
      "sessionId",
    );
  });
});

describe("human Passwords settlement", () => {
  async function pending() {
    vi.useFakeTimers();
    const h = harness();
    const call = h.start();
    await vi.advanceTimersByTimeAsync(1);
    h.event({ kind: "needs", need: "approval" });
    await call;
    return h;
  }
  it.each(["shutdown", "authority loss"])(
    "joins %s Request settlement before close completes",
    async (cause) => {
      const h = await pending();
      vi.useRealTimers();
      const settlement = gate({ label: "shutdown Request settlement", deadlineMs: 1_000 });
      const settle = h.requests.settlePasswordSignInRequest.getMockImplementation()!;
      h.requests.settlePasswordSignInRequest.mockImplementationOnce(async (input) => {
        await settlement.enter();
        return settle(input);
      });
      if (cause === "authority loss") h.end();
      const closed = Promise.resolve(h.service.close()).then(() => h.request().status);
      try {
        await settlement.entered;
      } finally {
        settlement.release();
      }
      expect(
        await withTimeout(closed, 1_000, {
          timeoutError: () => new Error("password sign-in shutdown never joined settlement"),
        }),
      ).toBe("fulfilled");
      expect(h.request().response).toEqual({ kind: "external", value: { outcome: "interrupted" } });
    },
  );
  it("joins a Request still opening when shutdown begins", async () => {
    vi.useFakeTimers();
    const h = harness();
    const call = h.start();
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    const opening = gate({ label: "lazy Request creation", deadlineMs: 1_000 });
    const open = h.requests.openPasswordSignIn.getMockImplementation()!;
    h.requests.openPasswordSignIn.mockImplementationOnce(async (input) => {
      await opening.enter();
      return open(input);
    });
    h.event({ kind: "needs", need: "approval" });
    try {
      await opening.entered;
      const closed = Promise.resolve(h.service.close()).then(() => h.request()?.status);
      opening.release();
      expect(
        await withTimeout(closed, 1_000, {
          timeoutError: () => new Error("password sign-in shutdown never joined Request creation"),
        }),
      ).toBe("fulfilled");
      expect(h.request().response).toEqual({ kind: "external", value: { outcome: "interrupted" } });
    } finally {
      opening.release();
      await withTimeout(call, 1_000, {
        timeoutError: () => new Error("the sign-in caller never finished after shutdown"),
      });
    }
  });
  const decision = {
    kind: "approve",
    loginId: "00000000-0000-4000-8000-000000000001",
    revision: 3,
    remember: true,
    permissionVersion: 6,
  } as const;
  function answer(h: Awaited<ReturnType<typeof pending>>, revalidate = async () => {}) {
    return h.service.respond({
      expectedRevision: "1",
      ownerId: h.call.ownerId,
      requestId: h.request().id,
      sessionId: "test-session",
      decision,
      revalidate,
    });
  }
  function replies(h: Awaited<ReturnType<typeof pending>>) {
    const original = h.hub.sendPasswordSignIn.getMockImplementation()!;
    h.hub.sendPasswordSignIn.mockImplementation(async (runner, command) => {
      if (command.type === "login.approve") {
        h.event({
          kind: "result",
          outcome: {
            kind: "authorized",
            account: "a•••",
            loginRef: h.loginRef(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        });
        return { type: "login.approve.result", result: { ok: true } };
      }
      if (command.type === "login.commit") return { type: "login.committed", committed: true };
      return original(runner, command);
    });
  }
  it("reads and approves the stored durable Request after its asking Run ends", async () => {
    const h = await pending();
    const liveChecks = h.requests.hasActiveRunPasswordSignInAuthority.mock.calls.length;
    h.completeRun();
    await expect(
      h.service.get({ ownerId: h.call.ownerId, requestId: h.request().id }),
    ).resolves.toEqual({ stage: "gone" });
    await expect(answer(h)).resolves.toMatchObject({ status: "fulfilled" });
    expect(h.requests.hasDurablePasswordSignInRequestAuthority).toHaveBeenCalledWith({
      ownerId: h.call.ownerId,
      requestId: h.request().id,
    });
    expect(h.service.leaseForOperation(h.operationId())?.loginRef).toBe(h.loginRef());
    expect(h.requests.hasActiveRunPasswordSignInAuthority).toHaveBeenCalledTimes(liveChecks);
  });
  it("refuses chooser reads and approval after the completed Run loses deployment authority", async () => {
    const h = await pending();
    h.completeRun();
    await expect(
      h.service.get({ ownerId: h.call.ownerId, requestId: h.request().id }),
    ).resolves.toEqual({ stage: "gone" });
    const commandsBeforeRevocation = h.hub.sendPasswordSignIn.mock.calls.length;
    h.revokedeployment();
    await expect(
      h.service.get({ ownerId: h.call.ownerId, requestId: h.request().id }),
    ).rejects.toThrow("This sign-in no longer has personal authority.");
    await expect(answer(h)).rejects.toThrow("This sign-in no longer has personal authority.");
    expect(
      h.hub.sendPasswordSignIn.mock.calls
        .slice(commandsBeforeRevocation)
        .some(([, c]) => c.type === "login.get" || c.type === "login.approve"),
    ).toBe(false);
  });
  it.each([true, false])(
    "defers continuation delivery until publication finishes (committed=%s)",
    async (committed) => {
      const h = await pending();
      const commit = Promise.withResolvers<void>();
      const send = h.hub.sendPasswordSignIn.getMockImplementation()!;
      h.hub.sendPasswordSignIn.mockImplementation(async (runner, command) => {
        if (command.type === "login.commit") {
          await commit.promise;
          return { type: "login.committed", committed };
        }
        return send(runner, command);
      });
      const recordContinuationAttempt = vi.fn(async () => true);
      const enqueueThreadInput = vi.fn(async () => ({ disposition: "run-queued" as const }));
      const continuations = new ContinuationService({
        commands: { enqueueThreadInput } as unknown as ConstructorParameters<
          typeof ContinuationService
        >[0]["commands"],
        passwordSignIn: (operationId) => h.service.continuationState(operationId),
        onError: (error) => {
          throw error;
        },
        requests: {
          get: async () => h.request(),
          continuationGrant: async () => undefined,
          nextContinuationDeadline: async () => null,
          listPendingContinuations: vi.fn(async () =>
            h.request().status === "fulfilled"
              ? [
                  {
                    request: h.request(),
                    attemptedAt: null,
                    reason: null,
                    status: "waiting" as const,
                  },
                ]
              : [],
          ),
          recordContinuationAttempt,
        },
      });
      h.resolved.mockImplementation(() => continuations.notify());
      continuations.start();
      const response = answer(h);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(h.request().status).toBe("fulfilled");
        continuations.notify();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.service.leaseForOperation(h.operationId())).toBeNull();
        expect(enqueueThreadInput).not.toHaveBeenCalled();
        expect(recordContinuationAttempt).not.toHaveBeenCalled();
        commit.resolve();
        await response;
        await vi.advanceTimersByTimeAsync(0);
        expect(enqueueThreadInput).toHaveBeenCalledOnce();
        if (committed)
          expect(JSON.stringify(enqueueThreadInput.mock.calls)).toContain(h.loginRef());
        else {
          expect(JSON.stringify(enqueueThreadInput.mock.calls)).not.toContain(h.loginRef());
          expect(h.request()).toMatchObject({ response: { value: { outcome: "interrupted" } } });
        }
        expect(recordContinuationAttempt).toHaveBeenCalledWith({
          requestId: h.request().id,
          reason: null,
          status: "queued",
        });
      } finally {
        commit.resolve();
        await response;
        await continuations.close();
      }
    },
  );
  it.each([true, false])(
    "holds through publication and rereads a snapshot taken before broker commit (committed=%s)",
    async (committed) => {
      const h = await pending();
      const commit = Promise.withResolvers<void>();
      const releaseSnapshot = Promise.withResolvers<void>();
      const send = h.hub.sendPasswordSignIn.getMockImplementation()!;
      h.hub.sendPasswordSignIn.mockImplementation(async (runner, command) => {
        if (command.type === "login.commit") {
          await commit.promise;
          return { type: "login.committed", committed };
        }
        return send(runner, command);
      });
      const response = answer(h);
      await vi.advanceTimersByTimeAsync(0);
      const continuations = new ContinuationService({
        commands: { enqueueThreadInput: vi.fn() },
        passwordSignIn: (id) => h.service.continuationState(id),
        requests: {
          get: async () => h.request(),
          continuationGrant: async () => undefined,
          nextContinuationDeadline: async () => null,
          listPendingContinuations: async () => [],
          recordContinuationAttempt: async () => true,
        },
        onError: (error) => {
          throw error;
        },
      });
      const snapshot = () => ({
        request: h.request(),
        run: { status: "running" as const, phase: "turn" as const, voiceSessionId: null },
        queued: false,
        steered: false,
      });
      const holdSnapshot = vi
        .fn(async () => snapshot())
        .mockImplementationOnce(async () => snapshot())
        .mockImplementationOnce(async () => {
          const stale = snapshot();
          await releaseSnapshot.promise;
          return stale;
        });
      const markToolDelivered = vi.fn(async () => "delivered" as const);
      const controller = new AbortController();
      const realtime = new RealtimeHub();
      // The Request settled before this call held it, so only the end of publication wakes it.
      h.resolved.mockImplementation(() => realtime.wake("1", new Set(["requests"])));
      const hold = new RequestHold({
        store: {
          requests: { holdSnapshot, markToolDelivered, personSteerCount: async () => 0 },
          stopHeldRun: async () => null,
        },
        continuations,
        realtime,
        onStopped: vi.fn(),
        onError: vi.fn(),
      });
      let returned = false;
      const call = hold
        .wait({
          caller: { claims: h.call } as unknown as RunCaller,
          result: { status: "pending", requestId: h.request().id },
          tool: "saved_login_request",
          admittedAt: Date.now(),
          steersAtAdmission: 0,
          limitMs: 45_000,
          signal: controller.signal,
        })
        .then((value) => {
          returned = true;
          return value;
        });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(h.request().status).toBe("fulfilled");
        expect(returned).toBe(false);
        expect(markToolDelivered).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(holdSnapshot).toHaveBeenCalledOnce();
        // A second read starts on another Request's change, and ends after publication does.
        realtime.wake("1", new Set(["requests"]));
        await vi.advanceTimersByTimeAsync(0);
        expect(holdSnapshot).toHaveBeenCalledTimes(2);
        commit.resolve();
        await response;
        releaseSnapshot.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(returned).toBe(true);
        const result = await call;
        if (committed) {
          expect(result).toMatchObject({
            record: {
              status: "fulfilled",
              loginStatus: "ready",
              loginRef: h.loginRef(),
              account: expect.any(String),
            },
          });
          expect(result?.text).toContain(h.loginRef());
        } else {
          expect(result).toMatchObject({
            record: { status: "fulfilled", loginStatus: "unavailable", reason: "interrupted" },
            text: expect.stringContaining("stopped"),
          });
          expect(JSON.stringify(result)).not.toContain(h.loginRef());
        }
      } finally {
        commit.resolve();
        releaseSnapshot.resolve();
        controller.abort();
        await Promise.allSettled([response, call]);
        await continuations.close();
      }
    },
  );

  it("withholds release authority until durable settlement, then commits the broker", async () => {
    const h = await pending();
    replies(h);
    const gate =
      Promise.withResolvers<Awaited<ReturnType<typeof h.requests.settlePasswordSignInRequest>>>();
    const settle = h.requests.settlePasswordSignInRequest.getMockImplementation()!;
    h.requests.settlePasswordSignInRequest.mockImplementationOnce(async (input) => {
      await gate.promise;
      return settle(input);
    });
    const response = answer(h);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.service.leaseForOperation(h.operationId())).toBeNull();
    expect(h.hub.sendPasswordSignIn.mock.calls.some(([, c]) => c.type === "login.commit")).toBe(
      false,
    );
    gate.resolve(null);
    await response;
    expect(h.service.leaseForOperation(h.operationId())).not.toBeNull();
    expect(h.requests.settlePasswordSignInRequest).toHaveBeenCalledWith(
      expect.objectContaining({ settlementSessionId: "test-session" }),
    );
  });
  it.each(["refused", "lost-response", "ended", "expired"] as const)(
    "records an interrupted outcome after broker commit %s, preserving the approval",
    async (failure) => {
      const h = await pending();
      replies(h);
      const original = h.hub.sendPasswordSignIn.getMockImplementation()!;
      h.hub.sendPasswordSignIn.mockImplementation(async (runner, command) => {
        if (command.type !== "login.commit") return original(runner, command);
        if (failure === "lost-response") throw new Error("Lost commit response");
        if (failure === "ended") h.end();
        if (failure === "expired") vi.setSystemTime(Date.now() + 60 * 60_000);
        return { type: "login.committed", committed: failure !== "refused" };
      });
      const requestId = h.request().id;
      await answer(h);
      expect(h.service.leaseForOperation(h.operationId())).toBeNull();
      expect(h.request()).toMatchObject({
        response: { kind: "external", value: { outcome: "interrupted" } },
        settlementProvenance: { sessionId: "test-session", deviceLabel: "Test phone" },
      });
      expect(h.requests.settlePasswordSignInRequest.mock.calls[0]?.[0]).toMatchObject({
        settlement: { status: "fulfilled", response: { outcome: "authorized" } },
        settlementSessionId: "test-session",
      });
      expect(h.hub.sendPasswordSignIn).toHaveBeenCalledWith(
        h.target.computer.runnerId,
        expect.objectContaining({ type: "login.cancel" }),
      );
      const next = h.service.request({
        ...h.call,
        callId: "try-again",
        site: h.site,
        admitStart: () => true,
      });
      await vi.advanceTimersByTimeAsync(1);
      h.event({ kind: "needs", need: "approval" });
      expect(await next).toMatchObject({ status: "pending" });
      expect(h.request().id).not.toBe(requestId);
    },
  );
  for (const failure of ["lost", "failed"] as const)
    it(`never commits a grant when durable settlement ${failure}`, async () => {
      const h = await pending();
      replies(h);
      if (failure === "lost") h.requests.settlePasswordSignInRequest.mockResolvedValueOnce(null);
      else
        h.requests.settlePasswordSignInRequest.mockRejectedValueOnce(
          new Error("database unavailable"),
        );
      await answer(h);
      // Settled elsewhere, publication ends here too, and whoever waits on it hears so.
      if (failure === "lost") expect(h.resolved).toHaveBeenCalledWith(h.request().id);
      expect(h.service.leaseForOperation(h.operationId())).toBeNull();
      expect(h.hub.sendPasswordSignIn.mock.calls.some(([, c]) => c.type === "login.commit")).toBe(
        false,
      );
      expect(h.hub.sendPasswordSignIn).toHaveBeenCalledWith(
        h.target.computer.runnerId,
        expect.objectContaining({ type: "login.cancel" }),
      );
    });
  it.each(["interruption-write"] as const)(
    "retries interruption after %s fails, preserving provenance",
    async () => {
      const h = await pending();
      replies(h);
      const send = h.hub.sendPasswordSignIn.getMockImplementation()!;
      h.hub.sendPasswordSignIn.mockImplementation(async (runner, command) =>
        command.type === "login.commit"
          ? { type: "login.committed", committed: false }
          : send(runner, command),
      );
      const settle = h.requests.settlePasswordSignInRequest.getMockImplementation()!;
      h.requests.settlePasswordSignInRequest
        .mockImplementationOnce(settle)
        .mockRejectedValueOnce(new Error("Interruption write failed"));
      await answer(h);
      expect(h.service.leaseForOperation(h.operationId())).toBeNull();
      expect(h.service.continuationState(h.operationId())).toEqual({ publishing: true });
      expect(h.resolved).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(h.request()).toMatchObject({
        response: { kind: "external", value: { outcome: "interrupted" } },
        settlementProvenance: { sessionId: "test-session", deviceLabel: "Test phone" },
      });
      expect(h.resolved).toHaveBeenCalledTimes(1);
      expect(h.service.continuationState(h.operationId())).toEqual({
        publishing: false,
        loginRef: undefined,
      });
    },
  );
  it("refuses an older client's login decision on a stored card Request", async () => {
    const h = await pending();
    const request = h.request();
    if (request.payload.kind !== "browser.password-sign-in")
      throw new Error("Expected Passwords Request");
    request.payload.credential = "card";
    await expect(answer(h)).rejects.toThrow("requires card approval");
    expect(request.status).toBe("pending");
    expect(
      h.hub.sendPasswordSignIn.mock.calls.some(([, command]) => command.type === "login.approve"),
    ).toBe(false);
    expect(h.requests.settlePasswordSignInRequest).not.toHaveBeenCalled();
  });
  it("refuses another user's chooser and answer", async () => {
    const h = await pending();
    const ownerId = UserIdSchema.parse("usr_00000000-0000-4000-8000-000000000099");
    await expect(h.service.get({ ownerId, requestId: h.request().id })).rejects.toThrow(
      "not found",
    );
    await expect(
      h.service.respond({
        expectedRevision: "1",
        ownerId,
        requestId: h.request().id,
        sessionId: "session",
        decision,
        revalidate: async () => {},
      }),
    ).rejects.toThrow("not found");
  });
  it("revalidates a queued session and sends no approval after revocation", async () => {
    const h = await pending();
    h.completeRun();
    const revalidate = vi.fn().mockRejectedValue(new Error("Session revoked"));
    await expect(answer(h, revalidate)).rejects.toThrow("Session revoked");
    expect(h.hub.sendPasswordSignIn.mock.calls.some(([, c]) => c.type === "login.approve")).toBe(
      false,
    );
  });
  it("admits only one device's pending decision", async () => {
    const h = await pending();
    replies(h);
    const gate = Promise.withResolvers<void>();
    const first = answer(h, () => gate.promise);
    await expect(answer(h)).rejects.toThrow("already being answered");
    gate.resolve();
    await first;
    expect(
      h.hub.sendPasswordSignIn.mock.calls.filter(([, c]) => c.type === "login.approve"),
    ).toHaveLength(1);
  });
  it("settles a decline once the authority confirms the cancel, without waiting out its window", async () => {
    const h = await pending();
    let settled = false;
    const declined = h.service
      .respond({
        expectedRevision: "1",
        ownerId: h.call.ownerId,
        requestId: h.request().id,
        sessionId: "declining-session",
        decision: { kind: "decline" },
        revalidate: async () => {},
      })
      .then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await declined;
    expect(h.request().status).toBe("declined");
  });
  it("records the declining session without inventing an automatic approver", async () => {
    const h = await pending();
    await h.service.respond({
      expectedRevision: "1",
      ownerId: h.call.ownerId,
      requestId: h.request().id,
      sessionId: "declining-session",
      decision: { kind: "decline" },
      revalidate: async () => {},
    });
    expect(h.requests.settlePasswordSignInRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        settlementSessionId: "declining-session",
        settlement: { status: "declined" },
      }),
    );
  });
});

describe("card personal lifecycle", () => {
  it("settles a fresh Request before committing and publishing the reusable card lease", async () => {
    vi.useFakeTimers();
    const h = harness();
    const input = { ...h.call, site: h.site, admitStart: () => true };
    const first = h.service.requestCard(input);
    await vi.advanceTimersByTimeAsync(1);
    h.event({ kind: "needs", need: "approval" });
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toMatchObject({ status: "pending" });
    expect(h.request().payload).toMatchObject({ credential: "card", permissionVersion: 6 });
    expect(h.service.leaseForOperation(h.operationId())).toBeNull();
    h.hub.sendPasswordSignIn.mockImplementationOnce(async () => ({
      type: "login.approve.result",
      result: { ok: true },
    }));
    await expect(
      h.service.respond({
        expectedRevision: "1",
        ownerId: h.call.ownerId,
        requestId: h.request().id,
        sessionId: "phone",
        revalidate: async () => {},
        decision: {
          kind: "approve",
          loginId: "00000000-0000-4000-8000-000000000001",
          revision: 1,
          remember: false,
          permissionVersion: 6,
        },
      }),
    ).rejects.toThrow("requires card approval");
    // The rejected login decision never reached the authority.
    expect(h.hub.sendPasswordSignIn.mock.calls.some(([, c]) => c.type === "login.approve")).toBe(
      false,
    );
    h.hub.sendPasswordSignIn.mockReset();
    h.hub.sendPasswordSignIn.mockImplementation(async (_runner, c) => {
      if (c.type === "login.approve") {
        h.event({
          kind: "result",
          outcome: {
            kind: "authorized",
            cardRef: h.loginRef(),
            brand: "Visa",
            lastFour: "4242",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        });
        return { type: "login.approve.result", result: { ok: true } };
      }
      if (c.type === "login.commit") {
        expect(h.request().status).toBe("fulfilled");
        expect(h.service.leaseForOperation(h.operationId())).toBeNull();
        return { type: "login.committed", committed: true };
      }
      return { type: "login.cancelled" };
    });
    await h.service.respond({
      expectedRevision: "1",
      ownerId: h.call.ownerId,
      requestId: h.request().id,
      sessionId: "phone",
      revalidate: async () => {},
      decision: {
        kind: "approve-card",
        cardId: "00000000-0000-4000-8000-000000000001",
        revision: 1,
        permissionVersion: 7,
      },
    });
    // A call whose Request settled while it was reading it replays the live card lease.
    expect(h.service.replayResult(h.request(), h.call.deploymentId)).toMatchObject({
      status: "ready",
      loginRef: h.loginRef(),
    });
    expect(await h.service.requestCard({ ...input, callId: "reuse" })).toMatchObject({
      status: "ready",
      cardRef: h.loginRef(),
      brand: "Visa",
      lastFour: "4242",
    });
    expect(
      h.service.validateLease({ deploymentId: createId("deployment"), loginRef: h.loginRef() }),
    ).toBe(false);
    expect(JSON.stringify(h.request())).not.toContain(h.loginRef());
    h.end();
    expect(h.service.continuationState(h.operationId())).toEqual({
      publishing: false,
      loginRef: undefined,
    });
    expect(
      h.service.validateLease({ deploymentId: h.call.deploymentId, loginRef: h.loginRef() }),
    ).toBe(false);
  });
  it("refuses an unknown vault and an outdated card runtime before sending a card command", async () => {
    const h = harness();
    expect(
      await h.service.requestCard({
        ...h.call,
        vaultRunnerId: createId("runner"),
        site: h.site,
        admitStart: () => true,
      }),
    ).toMatchObject({ status: "unavailable", reason: "unsupported" });
    expect(await h.service.probe(h.call.ownerId, createId("runner"), h.site)).toBe("unsupported");
    h.hub.cardUseSupported.mockReturnValue(false);
    expect(
      await h.service.requestCard({ ...h.call, site: h.site, admitStart: () => true }),
    ).toMatchObject({ status: "unavailable", reason: "runtime-outdated" });
    expect(h.hub.sendPasswordSignIn).not.toHaveBeenCalled();
    expect(h.requests.openPasswordSignIn).not.toHaveBeenCalled();
  });
});

it("pins a session sign-in while authorization and its Request wait, then releases on settlement", async () => {
  vi.useFakeTimers();
  const h = harness();
  const sessionId = createBrowserSessionId();
  const result = h.service.request({ ...h.call, sessionId, site: h.site, admitStart: () => true });
  await vi.advanceTimersByTimeAsync(1);
  expect(h.pins).toHaveBeenLastCalledWith(h.operationId(), [{ sessionId, runId: h.call.runId }]);
  h.event({ kind: "needs", need: "approval" });
  expect((await result).status).toBe("pending");
  expect(h.pins).toHaveBeenLastCalledWith(h.operationId(), [{ sessionId, runId: h.call.runId }]);
  h.end();
  await vi.advanceTimersByTimeAsync(1);
  expect(h.pins).toHaveBeenLastCalledWith(h.operationId(), []);
});
