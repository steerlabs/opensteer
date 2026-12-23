import { MediaHub } from "../media/media-hub.js";
import { mediaRouter } from "../media/media-service.js";
import { TabStills } from "./tab-stills.js";
import sharp from "sharp";
import { BrowserPoolGate } from "./browser-pool-gate.js";
import type { BrowserPoolCoordinator } from "./browser-pool-coordinator.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { RunnerIdSchema, type DeviceId } from "@opensteer/core";
import { DeviceIdSchema } from "@opensteer/core";
import { DeviceAccessRefusal } from "../administration/device-access.js";
import {
  BrowserRuntime,
  BrowserRuntimeError,
  type BrowserAttachment,
} from "@opensteer/browser-runtime-core";
import {
  FakeContext,
  FakePage,
  FakeLaunchedBrowser,
  FakeLauncher,
  FakeTicketVerifier,
  FakeSink,
  testSessionFilesRoot,
} from "@opensteer/browser-runtime-core/test-support";
import { browserRows } from "./browser-rows.test-support.js";
import { KeyedStreamPublisher } from "@opensteer/protocol/keyed-stream";
import {
  BrowserTabRecordSchema,
  type BrowserTabRecord,
  type BrowserSurface,
  type BrowserViewerSurface,
} from "@opensteer/protocol/browser";
import {
  BrowserPageContentPartSchema,
  createId,
  noBrowserSessionId,
  OpensteerError,
  RunIdSchema,
  SequenceSchema,
  type AgentEvent,
  type BrowserProfileId,
  type EnvironmentId,
  type Request,
  type RequestId,
  type RunId,
  type RunnerId,
  type AgentConnectionId,
  type ThreadId,
  type UserId,
  type WorkOwner,
  sameOwner,
  workOwnerKey,
} from "@opensteer/core";
import type {
  BrowserHistoryStore,
  PageWrite,
  TabStore,
  TabRecord,
  TabWrite,
} from "@opensteer/database";
import { agentWorkBinding, databaseOperation, parseAgentWorkBinding } from "@opensteer/database";
import {
  BrowserAttachTicketClaimsSchema,
  BrowserClientMessageSchema,
  browserHostMethods,
  BrowserServerMessageSchema,
  browserSessionMaxThreads,
  BrowserSurfaceIdSchema,
  createBrowserSessionId,
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerBrowserModuleSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  type BrowserSessionId,
  type HostedBrowserSessionState,
  type PersonFillVersion,
} from "@opensteer/protocol";
import { BrowserPasskeyOfferSchema } from "@opensteer/protocol/passkeys";
import type { Clock } from "@opensteer/shared/clock";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { createHash, generateKeyPairSync, randomUUID, verify, type KeyObject } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";
import { installWebSocketLiveness } from "../server/websocket-liveness.js";
import {
  BrowserLocalProfiles,
  type BrowserLocalProfileRepository,
} from "./browser-local-profiles.js";
import {
  BrowserService,
  BrowserConsumerOutlet,
  HostedBrowserBroker,
  loadOwnedBrowserSession,
  type BrowserConsumerPeer,
  type BrowserProfileRecord,
  type BrowserRuntimeTarget,
  type BrowserRuntimeTargetResolver,
  type BrowserSessionRecord,
  type BrowserSessionRepository,
  type BrowserUsageCredit,
  type BrowserUsePage,
  type OwnedBrowserSessionRecord,
} from "./browser-service.js";
import { BrowserAttachTicketSigner } from "./browser-ticket.js";
import { RunnerBrowserHub, type RunnerBrowserPeer } from "./runner-browser-hub.js";
import {
  BrowserRuntimeProtocolFailure,
  RunnerBrowserRuntimeRouter,
  type BrowserRuntimeRelayEvent,
} from "./runner-browser-runtime.js";

const editingEvidenceRoot =
  process.env.OPENSTEER_BROWSER_SERVICE_EVIDENCE_DIR ??
  `/tmp/opensteer-browser-service-${randomUUID()}`;

const cleanups: Array<() => Promise<void>> = [];
const eligibleRunners = new Map<RunnerId, string>();

/**
 * One computer's browser, reachable at a test runtime's socket. Every browser
 * belongs to a Runner now, so even the simplest case names a machine.
 */
function runnerTarget(options: {
  readonly surfaceState?: boolean | undefined;
  readonly mobileViewport?: 1 | undefined;
  readonly initialPageMismatch?: boolean;
  readonly handedOffReadiness?: "missing" | "mismatched";
  readonly navigationVersion?: boolean;
  readonly navigationAttributionVersion?: boolean;
  readonly passkeysEnabled?: boolean;
  readonly passkeys?: boolean;
  readonly personFill?: PersonFillVersion | undefined;
  readonly sharedControl?: boolean;
  readonly editing?: boolean | 1 | 2 | undefined;
  readonly clipboard?: boolean | undefined;
  readonly connectionCommands?: boolean;
  readonly tabRestoreVersion?: boolean;
  readonly tabPreview?: boolean;
  readonly environmentIds?: readonly EnvironmentId[];
  readonly label?: string;
  readonly runnerId?: RunnerId;
  readonly runtimeId?: string;
  readonly url: URL;
}): BrowserRuntimeTargetResolver & { readonly runnerId: RunnerId } {
  const runnerId = options.runnerId ?? createId("runner");
  eligibleRunners.set(runnerId, options.label ?? "Test computer");
  const runtimeId = options.runtimeId ?? "runtime-1";
  const url = browserRuntimeSocketUrl(options.url);
  return {
    placements: () => [
      {
        available: true,
        agents: true,
        environmentIds: [...(options.environmentIds ?? [])],
        kind: "runner" as const,
        label: options.label ?? "Test computer",
        runnerId,
        runtimeId,
      },
    ],
    resolve: (placement) =>
      placement.runnerId === runnerId
        ? {
            connect: (ticket) => {
              const socket = new WebSocket(url, {
                followRedirects: false,
                headers: { authorization: `Bearer ${ticket}` },
                perMessageDeflate: false,
              });
              if (options.handedOffReadiness) Object.assign(socket, { attachHandedOff: true });
              if (options.handedOffReadiness !== "missing") {
                const claims = BrowserAttachTicketClaimsSchema.parse(
                  JSON.parse(Buffer.from(ticket.split(".")[1]!, "base64url").toString("utf8")),
                );
                Object.assign(socket, {
                  initialPage: {
                    operationKey:
                      options.initialPageMismatch || options.handedOffReadiness === "mismatched"
                        ? "wrong-operation"
                        : claims.initialNavigation!.operationKey,
                    surfaceId: "page-1",
                    navigation: claims.initialNavigation!.url ? "submitted" : "blank",
                  },
                });
              }
              installWebSocketLiveness(socket);
              return socket;
            },
            localProfileStorage: fixtureStorage,
            ...(options.connectionCommands ? { connectionCommands: true } : {}),
            navigationVersion: options.navigationVersion ?? false,
            navigationAttributionVersion: options.navigationAttributionVersion ?? false,
            passkeys: options.passkeys === true,
            personFill: options.personFill,
            cdpBoundary: true,
            surfaceState: options.surfaceState ? 1 : undefined,
            mobileViewport: options.mobileViewport,
            tabRestoreVersion: options.tabRestoreVersion ?? false,
            ...(options.tabPreview ? { tabPreview: true } : {}),
            sharedControl: options.sharedControl ?? true,
            editing: options.editing === true ? 1 : options.editing || undefined,
            clipboard: options.clipboard,
            placementKey: `runner:${runnerId}:${runtimeId}`,
            runtimeId,
          }
        : undefined,
    runnerId,
  };
}

function browserRuntimeSocketUrl(value: URL): URL {
  const url = new URL(value);
  url.protocol =
    url.protocol === "https:" ? "wss:" : url.protocol === "http:" ? "ws:" : url.protocol;
  if (url.pathname === "" || url.pathname === "/") url.pathname = "/v1/browser";
  return url;
}

const fixtureStorage = {
  engine: "electron" as const,
  storageInstanceId: "20000000-0000-4000-8000-000000000001",
};
function nativeProfileOptions() {
  const bindings = new Map<string, import("@opensteer/protocol").BrowserProfileStorage>();
  return {
    ...profileStateOptions,
    localProfiles: new BrowserLocalProfiles({
      deploymentId: createId("deployment"),
      baseUrl: new URL("https://host.test"),
      repository: {
        listPendingBrowserProfileDeletions: async () => [],
        getBrowserProfileStorage: async (id: BrowserProfileId) =>
          bindings.get(id) ?? { kind: "unbound" },
        acknowledgeBrowserProfileReady: async (
          binding: import("@opensteer/protocol").LocalProfileBinding,
        ) => {
          const storage = bindings.get(binding.profileId);
          if (storage?.kind !== "local") throw new Error("Native profile was not bound.");
          bindings.set(binding.profileId, { ...storage, initialized: true });
        },
        bindBrowserProfile: async (binding: import("@opensteer/protocol").LocalProfileBinding) => {
          const storage = { kind: "local" as const, binding, initialized: false };
          bindings.set(binding.profileId, storage);
          return storage;
        },
      } as unknown as BrowserLocalProfileRepository,
    }),
  };
}
const profileStateOptions = {
  deploymentId: createId("deployment"),
  onSessionsChanged: () => undefined,
  hostOrigin: new URL("https://host.test"),
};

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
  eligibleRunners.clear();
  vi.unstubAllEnvs();
});

describe("BrowserService", () => {
  it("bounds queued database admission and fences it when the owner retries after timeout", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const entered = Promise.withResolvers<void>(),
      release =
        Promise.withResolvers<Awaited<ReturnType<MemoryBrowserRepository["getBrowserTabOpen"]>>>();
    const original = repository.getBrowserTabOpen.bind(repository);
    const binding = await original(ownerId, "deadline-admission");
    vi.spyOn(repository, "getBrowserTabOpen").mockImplementationOnce(() => {
      entered.resolve();
      return release.promise;
    });
    const bind = vi.spyOn(repository, "bindBrowserTabOpen"),
      create = vi.spyOn(repository, "createBrowserSession");
    const service = freshService({ keys, runtime, repository });
    vi.useFakeTimers();
    try {
      const opening = service.openTab(ownerId, {
        type: "browser.tab.open",
        identity: { kind: "guest" },
        idempotencyKey: "deadline-admission",
      });
      const rejected = expect(opening).rejects.toMatchObject({ reason: "browser-open.timeout" });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(18_000);
      await rejected;
      release.resolve(binding);
      await vi.advanceTimersByTimeAsync(0);
      expect(bind).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(runtime.connectionCount()).toBe(0);
    } finally {
      release.resolve(binding);
      vi.useRealTimers();
    }
  });
  it("orders profile deletion after startup admission so a late browser cannot escape erasure", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Delete during startup");
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const createSession = repository.createBrowserSession.bind(repository);
    vi.spyOn(repository, "createBrowserSession").mockImplementation(async (input) => {
      const result = await createSession(input);
      entered.resolve();
      await release.promise;
      return result;
    });
    const deleted = vi.spyOn(repository, "deleteBrowserProfile");
    const service = freshService({ keys, repository, runtime });
    const opening = service.start({ ownerId, profileId: profile.id }).catch((error) => error);
    await withTimeout(entered.promise, 1_000, {
      timeoutError: () => new Error("startup never reserved its session"),
    });
    const deleting = service.deleteProfile({ ownerId, profileId: profile.id });
    try {
      expect(deleted).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await deleting;
      await opening;
    }
    expect(deleted).toHaveBeenCalledOnce();
    expect(await repository.getBrowserProfile(profile.id, ownerId)).toBeNull();
    expect(
      (await repository.listBrowserSessions(ownerId)).every((session) => terminal(session.state)),
    ).toBe(true);
  });

  it("starts independent profiles without waiting for another runtime's readiness", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      deferInitialSnapshot: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const first = repository.addHostedProfile("First"),
      second = repository.addHostedProfile("Second");
    const service = freshService({ keys, repository, runtime });
    const openings: Promise<unknown>[] = [service.start({ ownerId, profileId: first.id })];
    try {
      await vi.waitFor(
        () => expect(runtime.connectionCount(), "first profile did not reach the runtime").toBe(1),
        { timeout: 1_000 },
      );
      openings.push(service.start({ ownerId, profileId: second.id }));
      await vi.waitFor(
        () =>
          expect(
            runtime.connectionCount(),
            "independent profile remained behind startup readiness",
          ).toBe(2),
        { timeout: 1_000 },
      );
    } finally {
      runtime.releaseInitialSnapshots();
      await Promise.all(openings);
    }
  });

  it("signs initial navigation and returns its existing page without Host CDP navigation", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(() => service.close());
    const command = {
      type: "browser.tab.open" as const,
      idempotencyKey: randomUUID(),
      identity: { kind: "guest" as const },
      url: "https://example.com/start",
      viewport: { width: 382, height: 639 },
    };
    const opened = await service.openTab(ownerId, command);
    expect(runtime.lastClaims()).not.toHaveProperty("mobileViewport");
    expect(runtime.lastClaims()).toMatchObject({
      viewport: command.viewport,
      initialNavigation: {
        operationKey: createHash("sha256")
          .update(`${ownerId}:${command.idempotencyKey}`)
          .digest("hex"),
        url: command.url,
      },
    });
    expect(opened).toMatchObject({ tabId: "page-1" });
    expect(runtime.receivedCommands().filter((command) => command.type === "cdp.command")).toEqual(
      [],
    );
    expect(await service.openTab(ownerId, command)).toEqual(opened);
    expect(runtime.connectionCount()).toBe(1);
  });

  it("records a native initial open only when its attributed document commits", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      navigationAttribution: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Native history");
    const recordVisit = vi.fn<BrowserHistoryStore["recordVisit"]>().mockResolvedValue(true);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      history: {
        recordVisit,
        list: async () => ({ entries: [], icons: [] }),
      } as unknown as BrowserHistoryStore,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({
        url: runtime.url,
        navigationAttributionVersion: true,
      }),
    });
    cleanups.push(() => service.close());
    const command = {
      type: "browser.tab.open" as const,
      identity: { kind: "profile" as const, profileId: profile.id },
      idempotencyKey: "native-history",
      url: "https://history.example/",
      typed: true,
    };
    await service.openTab(ownerId, command);
    const navigationId = runtime.lastClaims()!.initialNavigation?.navigationId;
    expect(navigationId).toEqual(expect.any(String));
    expect(recordVisit).not.toHaveBeenCalled();
    expect(runtime.receivedCommands().filter((command) => command.type === "cdp.command")).toEqual(
      [],
    );
    runtime.sendServer({
      type: "navigation.committed",
      navigationId,
      surfaceId: "page-1",
      documentId: "native-document",
      url: "https://history.example/redirected",
    });
    await vi.waitFor(
      () =>
        expect(recordVisit).toHaveBeenCalledExactlyOnceWith({
          profileId: profile.id,
          ownerId,
          typed: true,
          title: "",
          url: "https://history.example/redirected",
        }),
      { timeout: 1000 },
    );
    await service.openTab(ownerId, command);
    expect(recordVisit).toHaveBeenCalledOnce();
  });

  it("durably replays a failed initial open without starting another browser", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const create = vi.spyOn(repository, "createBrowserSession");
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({
        url: runtime.url,
        initialPageMismatch: true,
      }),
    });
    cleanups.push(() => service.close());
    const command = {
      type: "browser.tab.open" as const,
      identity: { kind: "guest" as const },
      idempotencyKey: randomUUID(),
    };
    await expect(service.openTab(ownerId, command)).rejects.toBeDefined();
    expect(
      (await repository.getBrowserTabOpen(ownerId, command.idempotencyKey))?.outcome,
    ).toMatchObject({ kind: "failed" });
    await expect(service.openTab(ownerId, command)).rejects.toMatchObject({
      reason: "browser-tab-open-failed",
    });
    expect(create).toHaveBeenCalledOnce();
    await expect(
      service.openTab(ownerId, { ...command, url: "https://different.test/" }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("replays a failed additional tab while leaving the shared browser ready", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, repository, runtime });
    const opened = await service.start({ ownerId, fresh: true });
    const command = {
      type: "browser.tab.open" as const,
      sessionId: opened.session.id,
      idempotencyKey: randomUUID(),
    };
    const opening = service.openTab(ownerId, command);
    const refused = expect(opening).rejects.toMatchObject({ reason: "browser-tab-open-failed" });
    const request = await runtime.nextCommand();
    expect(request.type).toBe("cdp.command");
    runtime.sendServer({
      type: "cdp.error",
      requestId: request.requestId,
      // A definite refusal: the runtime made no page.
      error: { code: "conflict", message: "Could not create page", retryable: false, unsent: true },
    });
    await refused;
    expect((await repository.getBrowserSessionForOwner(opened.session.id, ownerId))?.state).toBe(
      "ready",
    );
    await expect(service.openTab(ownerId, command)).rejects.toMatchObject({
      reason: "browser-tab-open-failed",
    });
    expect(runtime.receivedCommands()).toHaveLength(1);
    const retry = service.openTab(ownerId, { ...command, idempotencyKey: randomUUID() });
    const retried = expect(retry).rejects.toMatchObject({ reason: "browser-tab-open-failed" });
    const next = await runtime.nextCommand();
    runtime.sendServer({
      type: "cdp.error",
      requestId: next.requestId,
      // A definite refusal: the runtime made no page.
      error: { code: "conflict", message: "Could not create page", retryable: false, unsent: true },
    });
    await retried;
    expect(runtime.receivedCommands()).toHaveLength(2);
  });

  it("reuses the person's session at 64 tabs and beyond, including concurrent opens", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, repository, runtime });
    const open = () =>
      service.openTab(ownerId, {
        type: "browser.tab.open",
        identity: { kind: "guest" },
        idempotencyKey: randomUUID(),
      });
    const first = await open();
    for (const count of [64, 129]) {
      runtime.publishTabs({
        surfaces: Array.from({ length: count }, (_, index) => ({
          id: `tab-${index}`,
          active: index === 0,
          title: `Tab ${index}`,
          url: "https://example.test/",
        })),
      });
      await vi.waitFor(() =>
        expect(service.pageInventory(first.sessionId)?.records.size).toBe(count),
      );
      const results = [open(), open()];
      for (const result of results) void result.catch(() => undefined);
      await vi.waitFor(() => expect(repository.tabOpens.size).toBe(count === 64 ? 3 : 5));
      expect(
        [...repository.tabOpens.values()].every(
          (binding) => binding.chosenSessionId === first.sessionId,
        ),
      ).toBe(true);
      for (let index = 0; index < 2; index++) {
        const request = await runtime.nextCommand();
        runtime.sendServer({
          type: "cdp.result",
          requestId: request.requestId,
          result: { tabId: `opened-${count}-${index}` },
        });
      }
      expect(await Promise.all(results)).toEqual([
        expect.objectContaining({ sessionId: first.sessionId, browserStarted: false }),
        expect.objectContaining({ sessionId: first.sessionId, browserStarted: false }),
      ]);
    }
  });

  it("keeps an unanswered additional tab recoverable by its original key", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, repository, runtime });
    const opened = await service.start({ ownerId, fresh: true });
    const command = {
      type: "browser.tab.open" as const,
      sessionId: opened.session.id,
      idempotencyKey: randomUUID(),
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let request: Record<string, unknown>;
    try {
      const opening = service.openTab(ownerId, command);
      const unknown = expect(opening).rejects.toMatchObject({
        reason: "browser-tab-open-outcome-unknown",
      });
      request = await runtime.nextCommand();
      await vi.advanceTimersByTimeAsync(20_000);
      await unknown;
    } finally {
      vi.useRealTimers();
    }
    expect((await repository.getBrowserTabOpen(ownerId, command.idempotencyKey))?.outcome).toEqual({
      kind: "pending",
    });
    const retry = service.openTab(ownerId, command);
    const resent = await runtime.nextCommand();
    expect(resent).toMatchObject({
      type: "cdp.command",
      command: {
        parameters: {
          idempotencyKey: (request.command as { parameters: { idempotencyKey: string } }).parameters
            .idempotencyKey,
        },
      },
    });
    runtime.sendServer({
      type: "cdp.result",
      requestId: resent.requestId,
      result: { tabId: "page-2" },
    });
    await expect(retry).resolves.toMatchObject({ tabId: "page-2" });
  });

  it.each(["missing", "mismatched"] as const)(
    "keeps %s readiness after handoff unconfirmed",
    async (handedOffReadiness) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const service = new BrowserService({
        ...nativeProfileOptions(),
        ...profileStateOptions,
        repository,
        signer: new BrowserAttachTicketSigner({
          keyId: "host-primary",
          privateKey: keys.privateKey,
        }),
        targetResolver: runnerTarget({
          url: runtime.url,
          handedOffReadiness,
        }),
      });
      cleanups.push(() => service.close());
      await expect(service.start({ ownerId, fresh: true })).rejects.toBeInstanceOf(
        OperationOutcomeUnknown,
      );
      expect((await repository.listBrowserSessions(ownerId))[0]?.state).toBe("failed");
    },
  );

  it.each([
    ["forbidden", "profile-deleted", "forbidden", false, "host"],
    ["forbidden", "profile-deleted", "conflict", false, "runtime"],
    ["not_found", "device-missing", "conflict", false, "runtime"],
    ["not_found", "browser-session-closed", "not_found", false, "runtime"],
    ["internal", "device-bug", "conflict", false, "runtime"],
    ["conflict", "unsupported-operation", "conflict", false],
    ["bad_request", "invalid-argument", "bad_request", false],
    ["conflict", "runner-unavailable", "runner_offline", true],
    ["conflict", "transport-disconnected", "runner_offline", true],
    ["conflict", "target-suspended", "runner_offline", true],
    ["conflict", "outcome-unknown", "conflict", false],
  ] as const)(
    "keeps browser start failure fidelity (%s, %s to %s)",
    async (code, reason, result, retryable, source?) => {
      const keys = generateKeyPairSync("ed25519");
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const resolver = runnerTarget({ url: new URL("http://127.0.0.1") });
      const message = "The runtime could not open this browser.";
      const service = new BrowserService({
        ...nativeProfileOptions(),
        ...profileStateOptions,
        repository,
        signer: new BrowserAttachTicketSigner({
          keyId: "host-primary",
          privateKey: keys.privateKey,
        }),
        targetResolver: {
          ...resolver,
          resolve(placement) {
            const target = resolver.resolve(placement);
            return (
              target && {
                ...target,
                connect: () => {
                  if (source === "runtime")
                    throw new BrowserRuntimeProtocolFailure({ code, reason, message, retryable });
                  throw new OpensteerError({ code, reason, message });
                },
              }
            );
          },
        },
      });
      cleanups.push(() => service.close());
      const opening = service.start({ ownerId, fresh: true });
      if (reason === "outcome-unknown")
        await expect(opening).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      else
        await expect(opening).rejects.toMatchObject({ code: result, reason, message, retryable });
      expect((await repository.listBrowserSessions(ownerId))[0]?.state).toBe("failed");
    },
  );

  it("keeps a failed session read unconfirmed after the runtime opens the page", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const get = repository.getBrowserSessionForOwner.bind(repository);
    vi.spyOn(repository, "getBrowserSessionForOwner").mockImplementation(async (...args) => {
      const row = await get(...args);
      if (row?.state === "ready") throw new Error("Database read failed");
      return row;
    });
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(() => service.close());
    await expect(
      service.start({ ownerId, fresh: true, initialUrl: "https://example.test/" }),
    ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  });

  it.each(["profile", "session"] as const)(
    "bounds a first open's ready writes when the open has no deadline (%s row held)",
    async (held) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = repository.addHostedProfile("Locked");
      const options = nativeProfileOptions();
      const blocked = Promise.withResolvers<void>();
      // Like the store's lock wait, the write ends only when its database deadline cancels it.
      const lockWait = () => {
        blocked.resolve();
        const signal = databaseOperation()?.signal;
        return new Promise<never>((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true }),
        );
      };
      if (held === "profile")
        vi.spyOn(options.localProfiles, "acknowledgeReady").mockImplementation(lockWait);
      else {
        const transition = repository.transitionBrowserSession.bind(repository);
        vi.spyOn(repository, "transitionBrowserSession").mockImplementation((input) =>
          input.state === "ready" ? lockWait() : transition(input),
        );
      }
      const service = new BrowserService({
        ...options,
        ...profileStateOptions,
        repository,
        connectTimeoutMs: 500,
        signer: new BrowserAttachTicketSigner({
          keyId: "host-primary",
          privateKey: keys.privateKey,
        }),
        targetResolver: runnerTarget({ url: runtime.url }),
      });
      cleanups.push(() => service.close());
      const opening = service.start({ ownerId, profileId: profile.id });
      void opening.catch(() => undefined);
      await withTimeout(blocked.promise, 2_000, {
        timeoutError: () => new Error("The first open never reached its ready writes."),
      });
      expect((await repository.listBrowserSessions(ownerId))[0]?.state).toBe("starting");
      await expect(
        withTimeout(opening, 2_000, {
          timeoutError: () => new Error("A held row lock kept the open pending."),
        }),
      ).rejects.toMatchObject({ code: "runner_offline" });
      expect((await repository.listBrowserSessions(ownerId))[0]?.state).toBe("failed");
    },
  );

  it("keeps native profiles on their computer, refuses old runtimes and omits saved site data", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Native");
    const relay = runnerTarget({ url: runtime.url });
    const binding = {
      version: 1 as const,
      deploymentId: createId("deployment"),
      profileId: profile.id,
      runnerId: relay.runnerId,
      storageInstanceId: randomUUID(),
      bindingId: randomUUID(),
      engine: "electron" as const,
    };
    const localProfiles = new BrowserLocalProfiles({
      deploymentId: binding.deploymentId,
      baseUrl: new URL("https://host.test"),
      repository: {
        getBrowserProfileStorage: async () => ({
          kind: "local",
          binding,
          initialized: true,
        }),
        listPendingBrowserProfileDeletions: async () => [],
      } as unknown as BrowserLocalProfileRepository,
    });
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      localProfiles,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: relay,
    });
    cleanups.push(() => service.close());
    await expect(service.start({ ownerId, profileId: profile.id })).rejects.toThrow(
      "This computer's profile storage changed. Restore the original storage instance.",
    );
    await expect(
      service.openTab(ownerId, {
        type: "browser.tab.open",
        idempotencyKey: randomUUID(),
        identity: { kind: "profile", profileId: profile.id },
        placement: { kind: "runner", runnerId: relay.runnerId },
      }),
    ).rejects.toMatchObject({
      reason: "browser-tab-open-failed",
      code: "conflict",
    });
    expect(runtime.connectionCount()).toBe(0);
    const offline = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      localProfiles,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: { placements: () => [], resolve: () => undefined },
    });
    cleanups.push(() => offline.close());
    await expect(
      offline.openTab(ownerId, {
        type: "browser.tab.open",
        idempotencyKey: randomUUID(),
        identity: { kind: "profile", profileId: profile.id },
      }),
    ).rejects.toMatchObject({
      reason: "browser-profile-home-unavailable",
      details: { runnerId: relay.runnerId },
    });
  });

  it.each([false, true])(
    "retains the same icon after an agent-only visit and clear/revisit (already present: %s)",
    async (present) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
      });
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = await repository.createBrowserProfile({ ownerId, name: "History" });
      let visited = false;
      const recordVisit = vi
        .fn<BrowserHistoryStore["recordVisit"]>()
        .mockImplementation(async () => {
          visited = true;
          return true;
        });
      const retainIcon = vi
        .fn<BrowserHistoryStore["retainIcon"]>()
        .mockImplementation(async () => visited);
      const service = freshService({
        keys,
        runtime,
        repository,
        history: {
          recordVisit,
          retainIcon,
          retitle: async () => false,
          clear: async () => {
            visited = false;
            return true;
          },
          list: async () => ({ entries: [], icons: [] }),
        } as unknown as BrowserHistoryStore,
      });
      const opened = await service.start({ ownerId, profileId: profile.id });
      const peer = new RecordingPeer("history-icons");
      const attachment = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
      const favicon = "data:image/png;base64,AAAA";
      const snapshot = async (documentId: string, withIcon: boolean) => {
        const previous = vi.spyOn(service, "tabInventoryChanged");
        runtime.publishTabs({
          surfaces: [
            {
              id: "page-1",
              active: true,
              title: "",
              documentId,
              url: `https://icons.example/${documentId}`,
              ...(withIcon ? { favicon } : {}),
            },
          ],
        });
        await vi.waitFor(
          () => expect(previous).toHaveBeenCalledWith(opened.session.id, expect.any(Array)),
          {
            timeout: 1_000,
          },
        );
        previous.mockRestore();
        await service.readHistory(ownerId, { profileId: profile.id });
      };
      await snapshot("agent", true);
      expect(retainIcon).toHaveBeenCalledTimes(1); // No retained history exists yet.
      for (const documentId of ["person", "revisit"]) {
        await attachment.handle(
          Buffer.from(
            JSON.stringify({
              type: "navigation.go",
              surfaceId: "page-1",
              url: `https://icons.example/${documentId}`,
            }),
          ),
          false,
        );
        const command = await runtime.nextCommand();
        await snapshot(documentId, present);
        runtime.sendServer({
          type: "navigation.committed",
          navigationId: command.navigationId,
          surfaceId: "page-1",
          documentId,
          url: `https://icons.example/${documentId}`,
        });
        await snapshot(documentId, true);
        expect(recordVisit).toHaveBeenLastCalledWith(
          expect.objectContaining({
            url: `https://icons.example/${documentId}`,
            ...(present ? { favicon } : {}),
          }),
        );
        if (!present)
          expect(retainIcon).toHaveBeenLastCalledWith({
            profileId: profile.id,
            origin: "https://icons.example",
            favicon,
          });
        if (!present) expect(retainIcon).toHaveBeenCalledTimes(documentId === "person" ? 2 : 3);
        expect(peer.textFrames.some((frame) => frame.includes('"navigation.committed"'))).toBe(
          false,
        );
        await service.forgetHistory(ownerId, {
          profileId: profile.id,
          idempotencyKey: `clear-${documentId}`,
        });
      }
      const retained = retainIcon.mock.calls.length;
      const previous = vi.spyOn(service, "tabInventoryChanged");
      runtime.publishTabs({
        surfaces: [
          {
            id: "page-1",
            active: true,
            title: "",
            documentId: "failed",
            favicon,
            navigationFailed: true,
            url: "https://never-loaded.example/",
          },
        ],
      });
      await vi.waitFor(
        () => expect(previous).toHaveBeenCalledWith(opened.session.id, expect.any(Array)),
        {
          timeout: 1_000,
        },
      );
      await service.readHistory(ownerId, { profileId: profile.id });
      expect(retainIcon).toHaveBeenCalledTimes(retained);
      attachment.close();
    },
  );

  it.each(["same-document", "replaced", "unannounced"] as const)(
    "records attribution using its committed URL and document metadata (%s)",
    async (mode) => {
      const replaced = mode === "replaced";
      const metadataKnown = mode === "same-document";
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
      });
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = await repository.createBrowserProfile({ ownerId, name: "History" });
      const recordVisit = vi.fn<BrowserHistoryStore["recordVisit"]>().mockResolvedValue(true);
      const retitle = vi.fn<BrowserHistoryStore["retitle"]>().mockResolvedValue(true);
      const service = freshService({
        keys,
        runtime,
        repository,
        history: {
          recordVisit,
          retitle,
          retainIcon: async () => false,
          list: async () => ({ entries: [], icons: [] }),
        } as unknown as BrowserHistoryStore,
      });
      const opened = await service.start({ ownerId, profileId: profile.id });
      const peer = new RecordingPeer("history-late");
      const attachment = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
      await attachment.handle(
        Buffer.from(
          JSON.stringify({
            type: "navigation.go",
            surfaceId: "page-1",
            url: "https://person.example/",
          }),
        ),
        false,
      );
      const command = await runtime.nextCommand();
      const snapshot = async (title: string) => {
        const previous = vi.spyOn(service, "tabInventoryChanged");
        runtime.publishTabs({
          surfaces: [
            {
              id: "page-1",
              active: true,
              documentId: replaced ? "agent" : "person",
              title,
              url: "https://person.example/agent-route",
              favicon: "data:image/png;base64,AAAA",
            },
          ],
        });
        await vi.waitFor(
          () => expect(previous).toHaveBeenCalledWith(opened.session.id, expect.any(Array)),
          {
            timeout: 1_000,
          },
        );
        previous.mockRestore();
        await service.readHistory(ownerId, { profileId: profile.id });
      };
      if (mode !== "unannounced") await snapshot("Current");
      const event = {
        type: "navigation.committed",
        navigationId: command.navigationId,
        surfaceId: "page-1",
        documentId: "person",
        url: "https://person.example/#committed",
      };
      runtime.sendServer(event);
      await snapshot("Better");
      expect(recordVisit).toHaveBeenCalledExactlyOnceWith({
        profileId: profile.id,
        ownerId,
        url: event.url,
        typed: false,
        title: metadataKnown ? "Current" : "",
        ...(metadataKnown ? { favicon: "data:image/png;base64,AAAA" } : {}),
      });
      if (replaced) expect(retitle).not.toHaveBeenCalled();
      else
        expect(retitle).toHaveBeenCalledExactlyOnceWith({
          profileId: profile.id,
          url: event.url,
          title: "Better",
        });
      runtime.sendServer(event);
      await snapshot("Better");
      expect(recordVisit).toHaveBeenCalledTimes(1);
      attachment.close();
    },
  );

  it.each(
    [false, true].flatMap((cleared) =>
      (["tab-open", "person-start", "agent-start"] as const).map((path) => ({ cleared, path })),
    ),
  )(
    "attributes initial person navigation for $path (cleared during startup=$cleared)",
    async ({ cleared, path }) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
        deferInitialSnapshot: true,
      });
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = await repository.createBrowserProfile({ ownerId, name: "History" });
      const recordVisit = vi.fn<BrowserHistoryStore["recordVisit"]>().mockResolvedValue(true);
      const history = {
        recordVisit,
        clear: async () => undefined,
        retainIcon: async () => undefined,
        list: async () => ({ entries: [], icons: [] }),
      } as unknown as BrowserHistoryStore;
      const service = freshService({ keys, runtime, repository, history });
      const opening =
        path === "tab-open"
          ? service.openTab(ownerId, {
              type: "browser.tab.open",
              identity: { kind: "profile", profileId: profile.id },
              url: "https://amazon.com/",
              typed: true,
              idempotencyKey: "initial-open",
            })
          : service.start(
              {
                ownerId,

                profileId: profile.id,
                initialUrl: "https://amazon.com/",
                ...(path === "agent-start"
                  ? { origin: "agent", agentBindingId: "initial-agent" }
                  : {}),
              },
              path === "person-start" ? { typed: false } : undefined,
            );
      void opening.catch(() => undefined);
      await vi.waitFor(() => expect(runtime.connectionCount()).toBe(1), { timeout: 1_000 });
      if (cleared)
        await service.forgetHistory(ownerId, {
          profileId: profile.id,
          idempotencyKey: "clear-during-start",
        });
      runtime.releaseInitialSnapshots();
      runtime.publishTabs({
        surfaces: [
          {
            id: "page-1",
            active: true,
            documentId: "initial-blank",
            title: "",
            url: "about:blank",
          },
        ],
      });
      expect(runtime.lastClaims()?.creationOrigin).toBe(
        path === "agent-start" ? "agent" : "person",
      );
      const navigate = await runtime.nextCommand();
      expect(navigate).toMatchObject({ type: "cdp.command", command: { method: "Page.navigate" } });
      if (path === "agent-start") expect(navigate).not.toHaveProperty("navigationId");
      else expect(navigate.navigationId).toEqual(expect.any(String));
      runtime.publishTabs({
        surfaces: [
          {
            id: "page-1",
            active: true,
            documentId: "after-clear",
            title: "Amazon",
            url: "https://www.amazon.com/",
          },
        ],
      });
      if (navigate.navigationId)
        runtime.sendServer({
          type: "navigation.committed",
          navigationId: navigate.navigationId,
          surfaceId: "page-1",
          documentId: "after-clear",
          url: "https://www.amazon.com/",
        });
      runtime.sendServer({ type: "cdp.result", requestId: navigate.requestId, result: {} });
      await opening;
      await service.readHistory(ownerId, { profileId: profile.id });
      if (path === "agent-start") expect(recordVisit).not.toHaveBeenCalled();
      else
        await vi.waitFor(
          () =>
            expect(
              recordVisit,
              "Initial browser commit was not recorded",
            ).toHaveBeenCalledExactlyOnceWith({
              profileId: profile.id,
              ownerId,
              url: "https://www.amazon.com/",
              title: "Amazon",
              typed: path === "tab-open",
            }),
          { timeout: 1_000 },
        );
    },
  );

  it("records each browser-attributed commit once, including overlapping viewers, titles and icons", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = await repository.createBrowserProfile({ ownerId, name: "History" });
    const recordVisit = vi.fn<BrowserHistoryStore["recordVisit"]>().mockResolvedValue(true);
    const retitle = vi.fn<BrowserHistoryStore["retitle"]>().mockResolvedValue(true);
    const retainIcon = vi.fn<BrowserHistoryStore["retainIcon"]>().mockResolvedValue(true);
    const history = {
      recordVisit,
      retitle,
      retainIcon,
      list: async () => ({ entries: [], icons: [] }),
    } as unknown as BrowserHistoryStore;
    const onError = vi.fn(),
      onHistoryChanged = vi.fn();
    const service = freshService({ keys, runtime, repository, history, onError, onHistoryChanged });
    const opened = await service.start({ ownerId, profileId: profile.id });
    const peer = new RecordingPeer("history-person");
    const first = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
    const second = await service.attach(
      ownerId,
      opened.session.id,
      new RecordingPeer("second-person"),
      consumerOptions(),
    );
    const send = async (message: Record<string, unknown>, attachment = first) => {
      await attachment.handle(Buffer.from(JSON.stringify(message)), false);
      return runtime.nextCommand();
    };
    const iconA = "data:image/png;base64,AAAA",
      iconB = "data:image/png;base64,BBBB";
    const snapshot = async (documentId: string | null, extra: Record<string, unknown> = {}) => {
      const previous = vi.spyOn(service, "tabInventoryChanged");
      const { navigationId, ...surfaceExtra } = extra;
      runtime.publishTabs({
        surfaces:
          documentId === null
            ? []
            : [
                {
                  id: "page-1",
                  documentId,
                  active: true,
                  title: "",
                  url: "https://history.example/",
                  ...surfaceExtra,
                },
              ],
      });
      if (navigationId)
        runtime.sendServer({
          type: "navigation.committed",
          navigationId,
          surfaceId: "page-1",
          documentId,
          url: extra.url ?? "https://history.example/",
        });
      await vi.waitFor(
        () => expect(previous).toHaveBeenCalledWith(opened.session.id, expect.any(Array)),
        {
          timeout: 1_000,
        },
      );
      previous.mockRestore();
      await service.readHistory(ownerId, { profileId: profile.id });
      expect(peer.textFrames.at(-1)).not.toContain("navigationId");
    };
    const go = (url = "https://history.example/", typed = false, attachment = first) =>
      send({ type: "navigation.go", surfaceId: "page-1", url, typed }, attachment);
    const a = await go("https://a.example/", true);
    const b = await go("https://b.example/", false, second);
    expect(a.navigationId).toEqual(expect.any(String));
    expect(b.navigationId).not.toBe(a.navigationId);
    // A's commit must not consume B's typed flag or B's attribution.
    await snapshot("a", { url: "https://a.example/", navigationId: a.navigationId, loading: true });
    await snapshot("b", {
      url: "https://b.example/",
      navigationId: b.navigationId,
      loading: true,
      favicon: iconA,
    });
    expect(recordVisit.mock.calls.map(([visit]) => [visit.url, visit.typed])).toEqual([
      ["https://a.example/", true],
      ["https://b.example/", false],
    ]);
    await snapshot("b", {
      url: "https://b.example/",
      navigationId: b.navigationId,
      title: "Better title",
      favicon: iconA,
    });
    expect(recordVisit).toHaveBeenCalledTimes(2);
    expect(retitle).toHaveBeenCalledExactlyOnceWith({
      profileId: profile.id,
      url: "https://b.example/",
      title: "Better title",
    });
    await snapshot("agent", {
      url: "https://b.example/agent",
      title: "Agent title",
      favicon: iconB,
    });
    expect(retitle).toHaveBeenCalledTimes(1);
    expect(retainIcon.mock.calls.map(([icon]) => icon.favicon)).toEqual([iconA, iconB]);
    expect(onHistoryChanged).toHaveBeenCalledTimes(5);
    // A download commits no document. Back cannot consume its uncommitted id.
    await go("https://download.example/file", true);
    await send({ type: "navigation.back", surfaceId: "page-1" });
    await snapshot("back", { url: "https://b.example/" });
    expect(recordVisit).toHaveBeenCalledTimes(2);
    // Closed surfaces discard ids even if a runtime later reuses a surface name.
    const closed = await go();
    await snapshot(null);
    await snapshot("recreated", { navigationId: closed.navigationId });
    expect(recordVisit).toHaveBeenCalledTimes(2);
    recordVisit.mockRejectedValueOnce(new Error("https://secret.example/token"));
    const failed = await go();
    await snapshot("failed-write", { navigationId: failed.navigationId });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toBe("Error: Browser history persistence failed");
    expect(peer.closed).toBeNull();
    await snapshot("failed-write", { navigationId: failed.navigationId });
    expect(recordVisit).toHaveBeenCalledTimes(3);
    // An older runtime, or an unissued attribution, cannot create visits.
    await go();
    await snapshot("old-runtime");
    await snapshot("unissued", { navigationId: randomUUID() });
    expect(recordVisit).toHaveBeenCalledTimes(3);
    first.close();
    second.close();
  });

  describe("a command already written to the browser", () => {
    const written = async (options: { readonly cdpReplyBudget?: true } = {}) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
        ...options,
      });
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = await repository.createBrowserProfile({ ownerId, name: "Written" });
      const service = freshService({ keys, runtime, repository });
      const opened = await service.start({ ownerId, profileId: profile.id });
      const agent = await service.attachCdpForAgent(
        { ownerId, sessionId: opened.session.id, agentBindingId: "written-agent" },
        () => {},
      );
      return { runtime, service, ownerId, sessionId: opened.session.id, agent };
    };

    it("is unknown, never a time-out to retry, when its answer does not come", async () => {
      const w = await written();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const action = w.agent.request({
          method: "Input.dispatchMouseEvent",
          parameters: { type: "mousePressed", x: 1, y: 1 },
        });
        const settled = action.then(
          () => undefined,
          (error: unknown) => error,
        );
        // It left for the browser: from here it may have run.
        await w.runtime.nextCommand();
        await vi.advanceTimersByTimeAsync(15_000);
        const error = await settled;
        // Still connected: it says what happened, not a disconnect.
        expect(error).toMatchObject({
          reason: "outcome-unknown",
          message:
            "The browser did not confirm the action in time. It may have run. Observe the page before trying again.",
        });
        expect(error).not.toMatchObject({ retryable: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it("is unknown, whatever its time-out, when its browser session ends before the answer", async () => {
      const w = await written();
      const action = w.agent.request({
        method: "Input.dispatchMouseEvent",
        parameters: { type: "mousePressed", x: 1, y: 1 },
      });
      const settled = action.then(
        () => undefined,
        (error: unknown) => error,
      );
      await w.runtime.nextCommand();
      await w.service.stop(w.ownerId, w.sessionId);
      expect(await settled).toMatchObject({ reason: "outcome-unknown" });
    });

    it("tells a person whose tab close the browser did not confirm that it may have closed, not that the tabs changed", async () => {
      const w = await written();
      w.runtime.publishTabs({
        inventoryRevision: 7,
        surfaces: [{ active: true, id: "page-1", title: "One", url: "about:blank" }],
      });
      await vi.waitFor(() =>
        expect(w.service.pageInventory(w.sessionId)?.records.has("page-1")).toBe(true),
      );
      const revision = w.service.pageInventory(w.sessionId)!.inventoryRevision;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const closing = w.service
          .closeTab(w.ownerId, {
            type: "browser.tab.close",
            sessionId: w.sessionId,
            surfaceId: BrowserSurfaceIdSchema.parse("page-1"),
            inventoryRevision: revision,
            idempotencyKey: randomUUID(),
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          );
        // The close left for the browser, which does not answer.
        await vi.waitFor(() =>
          expect(
            w.runtime
              .receivedCommands()
              .some(
                (command) =>
                  command.type === "cdp.command" &&
                  (command.command as { method?: string } | undefined)?.method ===
                    browserHostMethods.closeTab,
              ),
          ).toBe(true),
        );
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await closing).toMatchObject({ reason: "outcome-unknown" });
      } finally {
        vi.useRealTimers();
      }
    });

    it("is never written once its caller has gone, even when its dispatch has a bound of its own", async () => {
      // A browser that runs confirmed dispatches, so only the caller's end can stop this one.
      const w = await written({ cdpReplyBudget: true });
      const before = w.runtime.receivedCommands().length;
      const gone = new AbortController();
      gone.abort(new Error("The caller's socket closed."));
      const own = new AbortController();
      await expect(
        w.agent.dispatch(
          { method: "Input.dispatchMouseEvent", parameters: { type: "mousePressed", x: 1, y: 1 } },
          { maxBytes: 1_000_000, maxDepth: 32, maxEntries: 10_000, signal: own.signal },
          gone.signal,
        ),
      ).rejects.toThrow();
      // A write happens before the dispatch settles: none happened.
      expect(
        w.runtime
          .receivedCommands()
          .slice(before)
          .filter((command) => command.type === "cdp.command"),
      ).toEqual([]);
    });
  });

  it.each(["Runtime.evaluate", "Input.dispatchMouseEvent"])(
    "ignores an agent %s during a pending person navigation",
    async (method) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
      });
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = await repository.createBrowserProfile({ ownerId, name: "History" });

      const recordVisit = vi.fn().mockResolvedValue(true);
      const history = {
        recordVisit,
        list: async () => ({ entries: [], icons: [] }),
      } as unknown as BrowserHistoryStore;
      const service = freshService({ keys, runtime, repository, history });
      const opened = await service.start({ ownerId, profileId: profile.id });
      const peer = new RecordingPeer("person");
      const attachment = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
      const agent = await service.attachCdpForAgent(
        { ownerId, sessionId: opened.session.id, agentBindingId: "history-agent" },
        () => {},
      );
      await attachment.handle(
        Buffer.from(
          JSON.stringify({
            type: "navigation.go",
            surfaceId: "page-1",
            url: "https://person.example/",
            typed: true,
          }),
        ),
        false,
      );
      const person = await runtime.nextCommand();
      const action = agent.request({
        method,
        parameters:
          method === "Runtime.evaluate"
            ? { expression: "location.href='https://agent.example/'" }
            : { type: "mousePressed", x: 1, y: 1 },
      });
      const command = await runtime.nextCommand();
      runtime.sendServer({ type: "cdp.result", requestId: command.requestId, result: {} });
      await action;
      const snapshot = async (documentId: string, url: string, navigationId?: unknown) => {
        const previous = vi.spyOn(service, "tabInventoryChanged");
        runtime.publishTabs({
          surfaces: [
            {
              id: "page-1",
              documentId,
              url,
              title: "",
              active: true,
            },
          ],
        });
        if (navigationId)
          runtime.sendServer({
            type: "navigation.committed",
            navigationId,
            surfaceId: "page-1",
            documentId,
            url,
          });
        await vi.waitFor(
          () => expect(previous).toHaveBeenCalledWith(opened.session.id, expect.any(Array)),
          {
            timeout: 1_000,
          },
        );
        previous.mockRestore();
        await service.readHistory(ownerId, { profileId: profile.id });
      };
      await snapshot("agent", "https://agent.example/");
      expect(recordVisit).not.toHaveBeenCalled();
      await snapshot("person", "https://person.example/", person.navigationId);
      expect(recordVisit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ url: "https://person.example/", typed: true }),
      );
      agent.close();
      attachment.close();
    },
  );

  it("attributes tab-open commits before the tab id reply and ignores an agent takeover", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = await repository.createBrowserProfile({ ownerId, name: "History" });
    const recordVisit = vi.fn().mockResolvedValue(true);
    const service = freshService({
      keys,
      runtime,
      repository,
      history: {
        recordVisit,
        list: async () => ({ entries: [], icons: [] }),
      } as unknown as BrowserHistoryStore,
    });
    const opened = await service.start({ ownerId, profileId: profile.id });
    const peer = new RecordingPeer("person");
    const attachment = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
    const open = async (key: string, attributed: boolean) => {
      const input = {
        type: "browser.tab.open" as const,
        sessionId: opened.session.id,
        url: "https://person.example/",
        idempotencyKey: key,
      };
      const opening = service.openTab(ownerId, input);
      const command = await runtime.nextCommand();
      const previous = vi.spyOn(service, "tabInventoryChanged");
      runtime.publishTabs({
        surfaces: [
          {
            id: key,
            active: true,
            documentId: key,
            title: "",
            url: attributed ? input.url : "https://agent.example/",
            loading: true,
          },
        ],
      });
      if (attributed)
        runtime.sendServer({
          type: "navigation.committed",
          navigationId: command.navigationId,
          surfaceId: key,
          documentId: key,
          url: input.url,
        });
      await vi.waitFor(
        () => expect(previous).toHaveBeenCalledWith(opened.session.id, expect.any(Array)),
        {
          timeout: 1_000,
        },
      );
      previous.mockRestore();
      await service.readHistory(ownerId, { profileId: profile.id });
      expect(recordVisit).toHaveBeenCalledTimes(attributed ? 1 : 0);
      runtime.sendServer({
        type: "cdp.result",
        requestId: command.requestId,
        result: { tabId: key },
      });
      await opening;
      await service.openTab(ownerId, input);
    };
    await open("takeover", false);
    await open("person", true);
    expect(recordVisit).toHaveBeenCalledTimes(1);
    attachment.close();
  });

  it.each(["guest", "older-runtime"] as const)(
    "records no visits for %s and never trusts a consumer's navigation id",
    async (kind) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
        navigationAttribution: kind !== "older-runtime",
      });
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = await repository.createBrowserProfile({ ownerId, name: "History" });
      const recordVisit = vi.fn();
      const service = freshService({
        keys,
        runtime,
        repository,
        navigationAttribution: kind !== "older-runtime",
        history: {
          recordVisit,
          list: async () => ({ entries: [], icons: [] }),
        } as unknown as BrowserHistoryStore,
      });
      const opened = await service.start({
        ownerId,

        ...(kind === "guest" ? {} : { profileId: profile.id }),
      });
      const peer = new RecordingPeer("person");
      const attachment = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
      const forged = randomUUID();
      await attachment.handle(
        Buffer.from(
          JSON.stringify({
            type: "navigation.go",
            url: "https://person.example/",
            navigationId: forged,
          }),
        ),
        false,
      );
      expect(await runtime.nextCommand()).not.toHaveProperty("navigationId");
      const previous = vi.spyOn(service, "tabInventoryChanged");
      runtime.publishTabs({
        surfaces: [
          {
            id: "page-1",
            active: true,
            url: "https://person.example/",
            title: "",
            documentId: "person",
          },
        ],
      });
      runtime.sendServer({
        type: "navigation.committed",
        navigationId: forged,
        surfaceId: "page-1",
        documentId: "person",
        url: "https://person.example/",
      });
      await vi.waitFor(
        () => expect(previous).toHaveBeenCalledWith(opened.session.id, expect.any(Array)),
        {
          timeout: 1_000,
        },
      );
      previous.mockRestore();
      await service.readHistory(ownerId, { profileId: profile.id });
      expect(recordVisit).not.toHaveBeenCalled();
      attachment.close();
    },
  );

  it("never attributes a resumed tab open after an uncertain response or a replayed clear", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = await repository.createBrowserProfile({ ownerId, name: "History" });
    const recordVisit = vi.fn().mockResolvedValue(true);
    const history = {
      recordVisit,
      clear: async () => false,
      list: async () => ({ entries: [], icons: [] }),
    } as unknown as BrowserHistoryStore;
    const service = freshService({ keys, runtime, repository, history });
    const opened = await service.start({ ownerId, profileId: profile.id });
    const peer = new RecordingPeer("person");
    const attachment = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
    const input = {
      type: "browser.tab.open" as const,
      sessionId: opened.session.id,
      url: "https://old.example/",
      idempotencyKey: "lost-open",
    };
    const opening = service.openTab(ownerId, input);
    const rejected = expect(opening).rejects.toMatchObject({
      code: "conflict",
      reason: "browser-tab-open-failed",
    });
    const command = await runtime.nextCommand();
    runtime.publishTabs({
      surfaces: [
        {
          id: "page-1",
          documentId: "old",
          title: "Old",
          url: input.url,
          active: true,
        },
      ],
    });
    runtime.sendServer({
      type: "navigation.committed",
      navigationId: command.navigationId,
      surfaceId: "page-1",
      documentId: "old",
      url: input.url,
    });
    runtime.sendServer({
      type: "cdp.error",
      requestId: command.requestId,
      error: { code: "internal", message: "Response lost", retryable: true },
    });
    await rejected;
    await service.forgetHistory(ownerId, { profileId: profile.id, idempotencyKey: "clear" });
    expect(recordVisit).toHaveBeenCalledTimes(1);
    recordVisit.mockClear();
    const count = runtime.receivedCommands().length;
    await expect(service.openTab(ownerId, input)).rejects.toMatchObject({
      reason: "browser-tab-open-failed",
    });
    expect(runtime.receivedCommands()).toHaveLength(count);
    await service.readHistory(ownerId, { profileId: profile.id });
    expect(recordVisit).not.toHaveBeenCalled();
    await attachment.handle(
      Buffer.from(
        JSON.stringify({ type: "navigation.go", surfaceId: "page-1", url: "https://new.example/" }),
      ),
      false,
    );
    const navigation = await runtime.nextCommand();
    await service.forgetHistory(ownerId, { profileId: profile.id, idempotencyKey: "clear" });
    runtime.publishTabs({
      surfaces: [
        {
          id: "page-1",
          documentId: "new",
          title: "New",
          url: "https://new.example/",
          active: true,
        },
      ],
    });
    runtime.sendServer({
      type: "navigation.committed",
      navigationId: navigation.navigationId,
      surfaceId: "page-1",
      documentId: "new",
      url: "https://new.example/",
    });
    await vi.waitFor(() => expect(recordVisit).toHaveBeenCalled(), { timeout: 1_000 });
    expect(recordVisit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ url: "https://new.example/" }),
    );
    attachment.close();
  });

  it("prunes expired history during existing browser maintenance without breaking startup on failure", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const repository = new MemoryBrowserRepository(createId("user"));
    const prune = vi.fn().mockRejectedValue(new Error("https://secret.example/"));
    const onError = vi.fn();
    const service = freshService({
      keys,
      runtime,
      repository,
      history: { prune } as unknown as BrowserHistoryStore,
      onError,
    });
    await service.initialize();
    expect(prune).toHaveBeenCalledTimes(1);
    expect(String(onError.mock.calls[0]?.[0])).toBe("Error: Browser history persistence failed");
    const changes = [{ ownerId: createId("user"), profileId: createId("browserProfile") }];
    const onHistoryChanged = vi.fn();
    const publishing = freshService({
      keys,
      runtime,
      repository,
      history: { prune: async () => changes } as unknown as BrowserHistoryStore,
      onHistoryChanged,
    });
    await publishing.pruneHistory();
    expect(onHistoryChanged).toHaveBeenCalledExactlyOnceWith(
      changes[0]!.ownerId,
      changes[0]!.profileId,
    );
  });

  it.each([
    [undefined, undefined, [undefined, undefined, undefined]],
    [1, true, [undefined, 1, 1]],
    [2, false, [undefined, undefined, 2]],
    [2, true, [undefined, 1, 2]],
  ] as const)(
    "projects every viewer version for runtime %s clipboard %s",
    async (version, clipboard, expectedVersions) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        editing: version,
        clipboard,
      });
      const ownerId = createId("user");
      const service = freshService({
        keys,
        runtime,
        editing: version,
        clipboard,
        repository: new MemoryBrowserRepository(ownerId),
      });
      const opened = await service.openAgentSession({
        agentBindingId: `split-${version}-${clipboard}`,
        ownerId,

        fresh: true,
      });
      expect(runtime.lastClaims()?.editingVersion).toBe(version);
      expect(runtime.lastClaims()).toMatchObject(version === 2 ? { clipboard } : {});
      const evidence: unknown[] = [];
      const nextInput = async () => {
        for (;;) {
          const command = await runtime.nextCommand();
          if (
            command.type !== "stream.subscribe" &&
            command.type !== "stream.unsubscribe" &&
            command.type !== "input.cancel"
          )
            return command;
        }
      };
      for (const requested of [undefined, 1, 2] as const) {
        for (const mode of ["control", "watch"] as const) {
          const peer = new RecordingPeer(`split-${requested}-${mode}`);
          const attachment = await service.attach(ownerId, opened.session.id, peer, {
            ...consumerOptions(),
            mode,
            editing: requested,
          });
          const snapshot = peer
            .text()
            .map((message) => BrowserServerMessageSchema.parse(message))
            .find((message) => message.type === "browser.snapshot");
          const expected = expectedVersions[requested ?? 0];
          expect(snapshot?.type).toBe("browser.snapshot");
          if (snapshot?.type !== "browser.snapshot") throw new Error("No projected snapshot");
          expect(snapshot.editingVersion).toBe(expected);
          expect(snapshot).toEqual(expect.objectContaining(expected === 2 ? { clipboard } : {}));
          if (expected !== 2) expect(snapshot).not.toHaveProperty("clipboard");
          await attachment.handle(
            Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
            false,
          );
          if (version)
            runtime.sendServer({
              type: "browser.editing",
              surfaceId: "page-1",
              context: { contextId: randomUUID(), field: null, caret: null },
            });
          if (mode === "watch")
            runtime.sendServer({
              type: "clipboard.data",
              surfaceId: "page-1",
              text: "watch-secret",
            });
          const marker = `split-marker-${requested}-${mode}`;
          runtime.sendServer({
            type: "browser.error",
            error: { code: "conflict", message: marker, retryable: false },
          });
          await waitFor(() =>
            peer
              .text()
              .map((message) => BrowserServerMessageSchema.parse(message))
              .some(
                (message) => message.type === "browser.error" && message.error.message === marker,
              ),
          );
          expect(peer.text().some((message) => message.type === "browser.editing")).toBe(
            Boolean(expected),
          );
          if (mode === "watch")
            expect(peer.text().some((message) => message.type.startsWith("clipboard."))).toBe(
              false,
            );
          if (mode === "control") {
            const command = {
              type: "input.command",
              surfaceId: "page-1",
              command: "selectAll",
              contextId: crypto.randomUUID(),
            };
            if (expected) {
              await attachment.handle(Buffer.from(JSON.stringify(command)), false);
              expect(await nextInput()).toMatchObject(command);
            } else
              await expect(
                attachment.handle(Buffer.from(JSON.stringify(command)), false),
              ).rejects.toThrow("not negotiated");
            if (version === 2 && !clipboard) {
              await attachment.handle(
                Buffer.from(
                  JSON.stringify({
                    type: "input.key",
                    surfaceId: "page-1",
                    action: "down",
                    code: "KeyC",
                    key: "c",
                    modifiers: ["meta"],
                  }),
                ),
                false,
              );
              const copy = await nextInput();
              expect(copy).toMatchObject({ type: "input.key", key: "c" });
              expect(copy.consumerToken).toBeTypeOf("string");
              runtime.sendServer({
                type: "clipboard.data",
                surfaceId: "page-1",
                consumerToken: copy.consumerToken,
                text: "baseline-copy",
              });
              await waitFor(() => peer.text().some((message) => message.type === "clipboard.data"));
              await expect(
                attachment.handle(
                  Buffer.from(
                    JSON.stringify({
                      type: "clipboard.copy",
                      surfaceId: "page-1",
                      operationId: randomUUID(),
                      contextId: randomUUID(),
                    }),
                  ),
                  false,
                ),
              ).rejects.toThrow();
            }
          }
          evidence.push({ requested, mode, expected, messages: peer.text() });
          attachment.close();
        }
      }
      const path = `${editingEvidenceRoot}/split-${version}-${clipboard}`;
      await mkdir(path, { recursive: true });
      await writeFile(
        `${path}/report.json`,
        JSON.stringify({ passed: true, version, clipboard, evidence }, null, 2),
      );
      console.info(`Browser split projection evidence: ${path}`);
    },
  );

  it("forwards clipboard.written and ordered parts to the acting v2 control viewer on clipboard-false runtimes while blocking others", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      editing: 2,
      clipboard: false,
    });
    const ownerId = createId("user");
    const service = freshService({
      keys,
      runtime,
      editing: 2,
      clipboard: false,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "page-write-v2-false",
      ownerId,
      fresh: true,
    });
    const controlPeer = new RecordingPeer("control-v2");
    const watchPeer = new RecordingPeer("watch-v2");
    const baselinePeer = new RecordingPeer("control-baseline");
    const otherControlPeer = new RecordingPeer("control-other");
    const control = await service.attach(ownerId, opened.session.id, controlPeer, {
      ...consumerOptions(),
      mode: "control",
      editing: 2,
    });
    const watch = await service.attach(ownerId, opened.session.id, watchPeer, {
      ...consumerOptions(),
      mode: "watch",
      editing: 2,
    });
    const baseline = await service.attach(ownerId, opened.session.id, baselinePeer, {
      ...consumerOptions(),
      mode: "control",
    });
    const otherControl = await service.attach(ownerId, opened.session.id, otherControlPeer, {
      ...consumerOptions(),
      mode: "control",
      editing: 2,
    });
    try {
      for (const attachment of [control, watch, baseline, otherControl]) {
        await attachment.handle(
          Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
          false,
        );
      }
      await control.handle(
        Buffer.from(
          JSON.stringify({
            type: "input.pointer",
            surfaceId: "page-1",
            action: "down",
            button: "left",
            x: 0.5,
            y: 0.5,
            viewportWidth: 800,
            viewportHeight: 600,
          }),
        ),
        false,
      );
      let pointerCmd;
      for (;;) {
        const command = await runtime.nextCommand();
        if (command.type === "input.pointer") {
          pointerCmd = command;
          break;
        }
      }
      const token = pointerCmd.consumerToken;
      expect(token).toBeTypeOf("string");

      // Valid clipboard.written + part 0 must reach ONLY controlPeer.
      const opId = randomUUID();
      runtime.sendServer({
        type: "clipboard.written",
        surfaceId: "page-1",
        consumerToken: token,
        operationId: opId,
        items: [{ type: "text/plain", size: 5 }],
      });
      runtime.sendServer({
        type: "clipboard.part",
        consumerToken: token,
        part: { operationId: opId, index: 0, data: Buffer.from("hello").toString("base64") },
      });
      // Stray part for unknown operation and clipboard.result must both be dropped.
      runtime.sendServer({
        type: "clipboard.part",
        consumerToken: token,
        part: {
          operationId: randomUUID(),
          index: 0,
          data: Buffer.from("stray").toString("base64"),
        },
      });
      runtime.sendServer({
        type: "clipboard.result",
        surfaceId: "page-1",
        consumerToken: token,
        operationId: randomUUID(),
        outcome: "copied",
        items: [{ type: "text/plain", size: 6 }],
      });
      const marker = "page-write-flush";
      runtime.sendServer({
        type: "browser.error",
        error: { code: "conflict", message: marker, retryable: false },
      });
      await Promise.all(
        [controlPeer, watchPeer, baselinePeer, otherControlPeer].map((peer) =>
          waitFor(() =>
            peer
              .text()
              .map((message) => BrowserServerMessageSchema.parse(message))
              .some(
                (message) => message.type === "browser.error" && message.error.message === marker,
              ),
          ),
        ),
      );
      expect(controlPeer.text().filter((message) => message.type.startsWith("clipboard."))).toEqual(
        [
          {
            type: "clipboard.written",
            surfaceId: "page-1",
            consumerToken: token,
            operationId: opId,
            items: [{ type: "text/plain", size: 5 }],
          },
          {
            type: "clipboard.part",
            consumerToken: token,
            part: { operationId: opId, index: 0, data: Buffer.from("hello").toString("base64") },
          },
        ],
      );
      for (const peer of [watchPeer, baselinePeer, otherControlPeer]) {
        expect(peer.text().filter((message) => message.type.startsWith("clipboard."))).toEqual([]);
      }
    } finally {
      control.close();
      watch.close();
      baseline.close();
      otherControl.close();
    }
  });
  it("sends a viewer editing only for the surface it subscribed to", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
      editing: 2,
      clipboard: false,
    });
    const ownerId = createId("user");
    const service = freshService({
      keys,
      runtime,
      editing: 2,
      clipboard: false,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "editing-routing",
      ownerId,

      fresh: true,
    });
    const targeted = new RecordingPeer("editing-routing-targeted");
    const workspace = new RecordingPeer("editing-routing-workspace");
    const attachments = await Promise.all(
      [targeted, workspace].map((peer) =>
        service.attach(ownerId, opened.session.id, peer, { ...consumerOptions(), editing: 2 }),
      ),
    );
    // A download opens a second surface that comes forward over the watched one.
    runtime.publishTabs({
      inventoryRevision: 2,
      surfaces: [
        { active: false, id: "page-integration", title: "Integration page", url: "about:blank" },
        { active: true, id: "page-download", title: "Download", url: "about:blank" },
      ],
    });
    const context = (surfaceId: string) => ({
      type: "browser.editing",
      surfaceId,
      context: { contextId: randomUUID(), field: null, caret: null },
    });
    const editing = (peer: RecordingPeer) =>
      peer
        .text()
        .map((message) => BrowserServerMessageSchema.parse(message))
        .flatMap((message) => (message.type === "browser.editing" ? [message.surfaceId] : []));
    let markers = 0;
    const flush = async () => {
      const marker = `editing-routing-${markers++}`;
      runtime.sendServer({
        type: "browser.error",
        error: { code: "conflict", message: marker, retryable: false },
      });
      for (const peer of [targeted, workspace])
        await waitFor(() =>
          peer
            .text()
            .map((message) => BrowserServerMessageSchema.parse(message))
            .some(
              (message) => message.type === "browser.error" && message.error.message === marker,
            ),
        );
    };
    runtime.sendServer(context("page-integration"));
    runtime.sendServer(context("page-download"));
    await flush();
    expect(editing(targeted)).toEqual([]);
    expect(editing(workspace)).toEqual([]);
    const late = new RecordingPeer("editing-routing-late");
    const lateAttachment = await service.attach(ownerId, opened.session.id, late, {
      ...consumerOptions(),
      editing: 2,
    });
    expect(editing(late)).toEqual([]);
    await lateAttachment.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-integration" })),
      false,
    );
    await waitFor(() => editing(late).length > 0);
    expect(editing(late)).toEqual(["page-integration"]);
    lateAttachment.close();

    await attachments[0]!.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-integration" })),
      false,
    );
    await attachments[1]!.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-download" })),
      false,
    );
    await flush();
    expect(editing(targeted)).toEqual(["page-integration"]);
    expect(editing(workspace)).toEqual(["page-download"]);

    runtime.sendServer(context("page-download"));
    runtime.sendServer(context("page-integration"));
    await flush();
    expect(editing(targeted)).toEqual(["page-integration", "page-integration"]);
    expect(editing(workspace)).toEqual(["page-download", "page-download"]);
    for (const attachment of attachments) attachment.close();
  });

  it("drops unaddressed copies even when only one viewer sent copy keys", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const service = freshService({
      keys,
      runtime,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "unattributed-copy",
      ownerId,

      fresh: true,
    });
    const copier = new RecordingPeer("unattributed-copier");
    const other = new RecordingPeer("unattributed-other");
    const copierAttachment = await service.attach(
      ownerId,
      opened.session.id,
      copier,
      consumerOptions(),
    );
    const otherAttachment = await service.attach(
      ownerId,
      opened.session.id,
      other,
      consumerOptions(),
    );
    const copyKey = Buffer.from(
      JSON.stringify({
        type: "input.key",
        surfaceId: "page-integration",
        action: "down",
        code: "KeyC",
        key: "c",
        modifiers: ["meta"],
      }),
    );
    const copies = (peer: RecordingPeer) =>
      peer
        .text()
        .flatMap((message) =>
          message.type === "clipboard.data" && "text" in message ? [message.text] : [],
        );
    let markers = 0;
    const flush = async (peers: RecordingPeer[]) => {
      const marker = `unattributed-${markers++}`;
      runtime.sendServer({
        type: "browser.error",
        error: { code: "conflict", message: marker, retryable: false },
      });
      for (const peer of peers)
        await waitFor(() =>
          peer
            .text()
            .map((message) => BrowserServerMessageSchema.parse(message))
            .some(
              (message) => message.type === "browser.error" && message.error.message === marker,
            ),
        );
    };
    await copierAttachment.handle(copyKey, false);
    const forwarded = await runtime.nextCommand();
    expect(forwarded).toMatchObject({ type: "input.key", key: "c" });
    expect(forwarded).toMatchObject({ consumerToken: expect.any(String), targeted: true });
    runtime.sendServer({ type: "clipboard.data", surfaceId: "page-integration", text: "own" });
    await flush([copier, other]);
    expect(copies(copier)).toEqual([]);
    expect(copies(other)).toEqual([]);

    // The other viewer types too; then the copier copies and leaves before
    // its text returns. The one remaining viewer did not make that copy.
    await otherAttachment.handle(
      Buffer.from(
        JSON.stringify({
          type: "input.key",
          surfaceId: "page-integration",
          action: "down",
          code: "KeyA",
          key: "a",
          modifiers: [],
        }),
      ),
      false,
    );
    await runtime.nextCommand();
    await copierAttachment.handle(copyKey, false);
    await runtime.nextCommand();
    copierAttachment.close();
    runtime.sendServer({ type: "clipboard.data", surfaceId: "page-integration", text: "departed" });
    await flush([other]);
    expect(copies(other)).toEqual([]);

    // Once two viewers have sent such keys, no later copy can be attributed.
    await otherAttachment.handle(copyKey, false);
    await runtime.nextCommand();
    runtime.sendServer({
      type: "clipboard.data",
      surfaceId: "page-integration",
      text: "ambiguous",
    });
    await flush([other]);
    expect(copies(other)).toEqual([]);
    otherAttachment.close();
  });

  it("does not credit a newcomer with an unattributed copy it never sent", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const service = freshService({
      keys,
      runtime,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "unattributed-newcomer",
      ownerId,

      fresh: true,
    });
    const copier = new RecordingPeer("unattributed-departing");
    const copierAttachment = await service.attach(
      ownerId,
      opened.session.id,
      copier,
      consumerOptions(),
    );
    await copierAttachment.handle(
      Buffer.from(
        JSON.stringify({
          type: "input.key",
          surfaceId: "page-integration",
          action: "down",
          code: "KeyC",
          key: "c",
          modifiers: ["meta"],
        }),
      ),
      false,
    );
    await runtime.nextCommand();
    copierAttachment.close();
    const newcomer = new RecordingPeer("unattributed-newcomer");
    const newcomerAttachment = await service.attach(
      ownerId,
      opened.session.id,
      newcomer,
      consumerOptions(),
    );
    runtime.sendServer({ type: "clipboard.data", surfaceId: "page-integration", text: "stale" });
    runtime.sendServer({
      type: "browser.error",
      error: { code: "conflict", message: "newcomer-processed", retryable: false },
    });
    await waitFor(() =>
      newcomer
        .text()
        .map((message) => BrowserServerMessageSchema.parse(message))
        .some(
          (message) =>
            message.type === "browser.error" && message.error.message === "newcomer-processed",
        ),
    );
    expect(newcomer.text().some((message) => message.type === "clipboard.data")).toBe(false);
    newcomerAttachment.close();
  });

  it("targets editing activation and replaces forged consumer identities", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", { editing: true });
    const ownerId = createId("user");
    const service = freshService({
      keys,
      runtime,
      editing: true,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "editing-activation",
      ownerId,

      fresh: true,
    });
    const evidence: Record<string, unknown>[] = [];
    const forgedToken = randomUUID();
    for (const editing of [true, false]) {
      const peer = new RecordingPeer(`editing-${editing}`);
      const attachment = await service.attach(ownerId, opened.session.id, peer, {
        ...consumerOptions(),
        editing: editing ? 1 : undefined,
      });
      await attachment.handle(
        Buffer.from(
          JSON.stringify({
            type: "input.key",
            surfaceId: "page-1",
            action: "down",
            key: "c",
            code: "KeyC",
            modifiers: [],
            targeted: false,
            consumerToken: forgedToken,
          }),
        ),
        false,
      );
      const key = await nextAfterCancels(runtime);
      expect(key.type).toBe("input.key");
      expect(key.targeted).toBe(true);
      expect(key.consumerToken).not.toBe(forgedToken);
      expect(key.consumerToken).toBeTypeOf("string");
      evidence.push({ editing, key });
      attachment.close();
    }
    expect(
      new Set(evidence.map((entry) => (entry.key as Record<string, unknown>).consumerToken)).size,
    ).toBe(2);
    const path = `${editingEvidenceRoot}/host-activation`;
    await mkdir(path, { recursive: true });
    console.info(`Browser service editing evidence: ${path}`);
    await writeFile(`${path}/report.json`, JSON.stringify({ passed: true, evidence }, null, 2));
  });

  it("refuses a malformed clipboard stream once and never forwards its remaining bytes", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
      editing: true,
    });
    const ownerId = createId("user");
    const service = freshService({
      keys,
      runtime,
      editing: true,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "editing-parts",
      ownerId,

      fresh: true,
    });
    const peer = new RecordingPeer("editing-parts");
    const attachment = await service.attach(ownerId, opened.session.id, peer, {
      ...consumerOptions(),
      editing: 1,
    });
    const send = (message: object) =>
      attachment.handle(Buffer.from(JSON.stringify(message)), false);
    await send({ type: "stream.subscribe", surfaceId: "page-1" });
    expect(await runtime.nextCommand()).toMatchObject({
      type: "stream.subscribe",
      surfaceId: "page-1",
    });
    const operationId = randomUUID();
    await send({
      type: "clipboard.paste-data",
      surfaceId: "page-1",
      operationId,
      items: [{ type: "text/plain", size: 1 }],
      contextId: randomUUID(),
    });
    const paste = await runtime.nextCommand();
    await send({ type: "clipboard.part", part: { operationId, index: 0, data: "!" } });
    expect(peer.text().filter((m) => m.type === "clipboard.result")).toHaveLength(1);
    await send({
      type: "clipboard.part",
      part: { operationId, index: 0, data: Buffer.from("x").toString("base64") },
    });
    await send({ type: "navigation.reload", surfaceId: "page-1" });
    expect(await runtime.nextCommand()).toMatchObject({ type: "navigation.reload" });
    runtime.sendServer({
      type: "clipboard.result",
      operationId,
      surfaceId: "page-1",
      consumerToken: paste.consumerToken,
      outcome: "stale",
    });
    const dialogsBefore = peer.text().filter((m) => m.type === "browser.dialog.changed").length;
    runtime.sendServer({ type: "browser.dialog.changed", surfaceId: "page-1", dialog: null });
    await waitFor(
      () =>
        peer.text().filter((m) => m.type === "browser.dialog.changed").length === dialogsBefore + 1,
    );
    expect(peer.text().filter((m) => m.type === "clipboard.result")).toHaveLength(1);
    expect(peer.closed).toBeNull();
    const evidence = `${editingEvidenceRoot}/host-malformed-parts`;
    await mkdir(evidence, { recursive: true });
    console.info(`Browser service editing evidence: ${evidence}`);
    await writeFile(
      `${evidence}/report.json`,
      JSON.stringify({ passed: true, messages: peer.text() }, null, 2),
    );
    attachment.close();
  });

  it("removes a closed page's person viewers without closing its physical target", async () => {
    const keys = generateKeyPairSync("ed25519"),
      runtime = await startFakeRuntime(keys.publicKey, "host-primary", { targetedStreaming: true }),
      ownerId = createId("user"),
      repository = new MemoryBrowserRepository(ownerId),
      memory = memoryTabs();
    const service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      tabRestoreVersion: true,
    });
    const descriptor = await service.pageTabs.open(
      { kind: "person", ownerId },
      { kind: "page", guest: true, url: "about:blank" },
      "open",
    );
    await memory.add(descriptor);
    const row = memory.rows.get(descriptor.id)!;
    const peer = new RecordingPeer("viewer");
    const view = await service.attach(ownerId, row.pageBinding!.sessionId, peer, consumerOptions());
    await view.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: row.id })),
      false,
    );
    await service.pageTabs.closeViewers(ownerId, row);
    expect(
      runtime
        .receivedCommands()
        .filter(
          (command) =>
            command.type === "cdp.command" &&
            Reflect.get(command.command as object, "method") === "Opensteer.closeTab",
        ),
    ).toEqual([]);
    expect(service.pageInventory(row.pageBinding!.sessionId)?.records.has(row.id)).toBe(true);
  });
  it("publishes a page's own title for the same document while its untitled read is still answering", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository: new MemoryBrowserRepository(ownerId),
      connectTimeoutMs: 2_000,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(() => service.close());
    const sessionId = (await service.start({ fresh: true, ownerId })).session.id;
    const tab = async () => (await browserRows(service, ownerId, sessionId)).tabs[0];
    const page = {
      active: true,
      id: "page-1",
      documentId: "document-pay",
      title: "",
      url: "https://site.test/pay",
    };
    // The page commits; its title is not read yet.
    runtime.publishTabs({ surfaces: [page] });
    await vi.waitFor(async () => expect((await tab())?.title).toBe(""));
    expect(await tab()).toMatchObject({ documentId: "document-pay", title: "" });
    let answered = false;
    const reading = service
      .readContextCandidate(ownerId, { sessionId, tabId: BrowserSurfaceIdSchema.parse("page-1") })
      .finally(() => {
        answered = true;
      });
    const command = (await runtime.nextCommand()) as {
      requestId: string;
      command: { method: string };
    };
    expect(command.command.method).toBe(browserHostMethods.contextCandidate);
    // The page names itself while its read is out: viewers hear of it then,
    // through the ordinary coalesced notice, for the same document.
    runtime.publishTabs({
      surfaces: [{ ...page, title: "Automatic context /pay" }],
    });
    await vi.waitFor(async () => expect((await tab())?.title).toBe("Automatic context /pay"));
    expect(await tab()).toMatchObject({
      documentId: "document-pay",
      title: "Automatic context /pay",
    });
    expect(answered).toBe(false);
    // The read answers as the page was when it was read; the Host adds no title.
    runtime.sendServer({
      type: "cdp.result",
      requestId: command.requestId,
      result: {
        sessionId,
        tabId: "page-1",
        documentId: "document-pay",
        title: "",
        url: page.url,
      },
    });
    expect(await reading).toMatchObject({
      documentId: "document-pay",
      title: "",
      url: page.url,
    });
  });

  it.each([undefined, 1, 2])("disables unsupported navigation feature versions (%s)", (version) => {
    expect(
      RunnerBrowserModuleSchema.parse({ runtimeId: "test", navigationVersion: version })
        .navigationVersion,
    ).toBe(version === 1 ? 1 : undefined);
  });
  it.each([undefined, 1, 2])(
    "negotiates attribution only for supported advertisements (%s)",
    async (version) => {
      const advertised = RunnerBrowserModuleSchema.parse({
        runtimeId: "test",
        navigationAttributionVersion: version,
      });
      expect(advertised.navigationAttributionVersion).toBe(version === 1 ? 1 : undefined);
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = await repository.createBrowserProfile({ ownerId, name: "History" });
      const service = freshService({
        keys,
        runtime,
        repository,
        navigationAttribution: advertised.navigationAttributionVersion === 1,
        history: {
          list: async () => ({ entries: [], icons: [] }),
        } as unknown as BrowserHistoryStore,
      });
      const opened = await service.start({ ownerId, profileId: profile.id });
      const claims = JSON.parse(JSON.stringify(runtime.lastClaims()));
      if (version === 1) expect(claims.navigationAttributionVersion).toBe(1);
      else {
        expect(claims).not.toHaveProperty("navigationAttributionVersion");
        BrowserAttachTicketClaimsSchema.parse(claims);
      }
      const attachment = await service.attach(
        ownerId,
        opened.session.id,
        new RecordingPeer("attribution"),
        consumerOptions(),
      );
      try {
        await attachment.handle(
          Buffer.from(JSON.stringify({ type: "navigation.go", url: "https://person.example/" })),
          false,
        );
        const command = await runtime.nextCommand();
        if (version === 1) expect(command.navigationId).toEqual(expect.any(String));
        else {
          expect(command).not.toHaveProperty("navigationId");
          BrowserClientMessageSchema.parse(command);
        }
      } finally {
        attachment.close();
      }
    },
  );
  it.each([false, true])(
    "negotiates navigation and keeps strict viewers compatible (%s)",
    async (capable) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        navigation: true,
        targetedStreaming: true,
      });
      const ownerId = createId("user");

      const service = new BrowserService({
        ...nativeProfileOptions(),
        ...profileStateOptions,
        repository: new MemoryBrowserRepository(ownerId),
        connectTimeoutMs: 2000,
        signer: new BrowserAttachTicketSigner({
          keyId: "host-primary",
          privateKey: keys.privateKey,
        }),
        targetResolver: runnerTarget({
          url: runtime.url,
          navigationVersion: capable,
        }),
      });
      cleanups.push(() => service.close());
      const opened = await service.start({ fresh: true, ownerId });
      expect(runtime.lastClaims()?.navigationVersion).toBe(capable ? 1 : undefined);
      expect(opened.session.navigationVersion).toBe(capable ? 1 : undefined);
      expect(service.pageInventory(opened.session.id)?.navigation).toBe(capable);
      expect((await browserRows(service, ownerId, opened.session.id)).tabs[0]).toMatchObject(
        capable ? { canGoBack: false, canGoForward: false } : {},
      );
      const control = new RecordingPeer("navigation-control");
      const watch = new RecordingPeer("navigation-watch");
      const attachment = await service.attach(
        ownerId,
        opened.session.id,
        control,
        consumerOptions(),
      );
      const watching = await service.attach(ownerId, opened.session.id, watch, {
        ...consumerOptions(),
        mode: "watch",
      });
      const surface = {
        active: true,
        id: "page-1",
        title: "Next",
        url: "https://example.com/next",
        ...(capable ? { canGoBack: true, canGoForward: false } : {}),
      };
      runtime.publishTabs({ surfaces: [surface] });
      await vi.waitFor(async () =>
        expect((await browserRows(service, ownerId, opened.session.id)).tabs[0]?.title).toBe(
          "Next",
        ),
      );
      for (const peer of [control, watch]) {
        expect(peer.textFrames).toHaveLength(1);
        expect(peer.text()[0]).toMatchObject({ type: "browser.snapshot", surfaces: [] });
      }
      const catalog = await browserRows(service, ownerId, opened.session.id);
      expect(catalog.tabs[0]?.canGoBack).toBe(capable);
      expect(catalog.tabs[0]?.canGoForward).toBe(false);
      const send = (message: object) =>
        attachment.handle(Buffer.from(JSON.stringify(message)), false);
      if (capable) {
        await send({ type: "navigation.reload", surfaceId: "page-1", ignoreCache: true });
        expect(await runtime.nextCommand()).toMatchObject({
          type: "navigation.reload",
          surfaceId: "page-1",
          ignoreCache: true,
        });
      } else
        for (const ignoreCache of [false, true]) {
          // A refusal is said to the viewer, and its socket stays open.
          await send({ type: "navigation.reload", surfaceId: "page-1", ignoreCache });
          expect(control.text().at(-1)).toMatchObject({
            type: "browser.error",
            error: {
              code: "conflict",
              message: "Update the browser computer to reload without cache.",
            },
          });
          expect(control.closed).toBeNull();
        }
      await expect(
        watching.handle(
          Buffer.from(JSON.stringify({ type: "navigation.reload", ignoreCache: true })),
          false,
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      await send({ type: "navigation.reload", surfaceId: "page-1" });
      const reload = await runtime.nextCommand();
      expect(reload).toMatchObject({ type: "navigation.reload", surfaceId: "page-1" });
      expect(reload).not.toHaveProperty("ignoreCache");
    },
  );
  it.each([false, true])(
    "advertises durable participation only for a negotiated session (%s)",
    async (capable) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
      });
      const ownerId = createId("user");

      const repository = new MemoryBrowserRepository(ownerId);
      const onSessionsChanged = vi.fn();
      const service = new BrowserService({
        ...nativeProfileOptions(),
        ...profileStateOptions,
        onSessionsChanged,
        repository,
        connectTimeoutMs: 2000,
        signer: new BrowserAttachTicketSigner({
          keyId: "host-primary",
          privateKey: keys.privateKey,
        }),
        targetResolver: runnerTarget({ url: runtime.url, tabRestoreVersion: capable }),
      });
      cleanups.push(() => service.close());
      const opened = await service.start({ fresh: true, ownerId });
      expect(runtime.lastClaims()?.tabRestoreVersion).toBe(capable ? 1 : undefined);
      expect(opened.session.tabRestoreVersion).toBe(capable ? 1 : undefined);
      const bootstrap = await service.workspaceBootstrap(ownerId);
      expect(bootstrap).not.toHaveProperty("tabs");
      if (capable) {
        runtime.publishTabs({
          surfaces: [
            {
              id: "page-1",
              title: "Saved page",
              url: "https://example.com",
              order: 0,
              openerId: null,
              documentId: "document-1",
            },
          ],
          closed: [],
        });
        await vi.waitFor(async () =>
          expect((await browserRows(service, ownerId, opened.session.id)).tabs[0]?.title).toBe(
            "Saved page",
          ),
        );
        expect(
          onSessionsChanged.mock.calls.some(([, , source]) => source === "browser.catalog-flush"),
        ).toBe(false);
      }
    },
  );
  it.each([64, 500])("delivers only the subscribed viewer surface among %s tabs", async (count) => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const service = freshService({
      keys,
      runtime,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "run:viewer-surface",
      ownerId,

      fresh: true,
    });
    const peer = new RecordingPeer("viewer-surface");
    const attachment = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
    const updates = () =>
      peer.textFrames
        .map(
          (frame) => JSON.parse(frame) as { type: string; surfaceId?: string; surface?: unknown },
        )
        .filter((message) => message.type === "browser.surface");
    await attachment.handle(
      Buffer.from(
        JSON.stringify({
          type: "stream.subscribe",
          surfaceId: "page-1",
        }),
      ),
      false,
    );
    expect(updates()).toMatchObject([
      {
        surfaceId: "page-1",
        surface: { id: "page-1", title: "Example", url: "about:blank" },
      },
    ]);
    const own = { id: "page-1", title: "Example", url: "about:blank" };
    const neighbors = Array.from({ length: count - 2 }, (_, index) => ({
      id: `neighbor-${index}`,
      title: `Page ${index}`,
      url: `https://sibling.example/private/${index}`,
    }));
    runtime.publishTabs({
      surfaces: [
        own,
        { id: "page-2", title: "Private sibling", url: "https://sibling.example/private" },
        ...neighbors,
      ],
    });
    await vi.waitFor(() =>
      expect(service.pageInventory(opened.session.id)?.records.get("page-2")?.title).toBe(
        "Private sibling",
      ),
    );
    expect(updates()).toHaveLength(1);
    const sibling = {
      id: "page-2",
      title: "Changed sibling",
      url: "https://sibling.example/private",
    };
    const siblingFrames = peer.textFrames.length;
    const bytesBeforeSibling = peer.textFrames.reduce(
      (sum, frame) => sum + Buffer.byteLength(frame),
      0,
    );
    runtime.publishTabs({ surfaces: [own, sibling, ...neighbors] });
    await vi.waitFor(() =>
      expect(service.pageInventory(opened.session.id)?.records.get("page-2")?.title).toBe(
        "Changed sibling",
      ),
    );
    expect(peer.textFrames).toHaveLength(siblingFrames);
    expect(updates()).toHaveLength(1);
    const siblingTitleBytes =
      peer.textFrames.reduce((sum, frame) => sum + Buffer.byteLength(frame), 0) -
      bytesBeforeSibling;
    const bytesBeforeOwn = peer.textFrames.reduce(
      (sum, frame) => sum + Buffer.byteLength(frame),
      0,
    );
    runtime.publishTabs({ surfaces: [{ ...own, title: "Changed" }, sibling, ...neighbors] });
    await vi.waitFor(() => expect(updates()).toHaveLength(2));
    const ownTitleBytes =
      peer.textFrames.reduce((sum, frame) => sum + Buffer.byteLength(frame), 0) - bytesBeforeOwn;
    expect(siblingTitleBytes).toBe(0);
    expect(ownTitleBytes).toBeGreaterThan(0);
    await mkdir(editingEvidenceRoot, { recursive: true });
    await writeFile(
      `${editingEvidenceRoot}/viewer-bytes-${count}.json`,
      JSON.stringify({ tabs: count, siblingTitleBytes, ownTitleBytes }),
    );
    const favicon = `data:image/png;base64,${Buffer.alloc(16 * 1024).toString("base64")}`;
    runtime.publishTabs({
      surfaces: [{ ...own, title: "Changed", favicon }, sibling, ...neighbors],
    });
    await vi.waitFor(() => expect(updates()).toHaveLength(3));
    expect(updates()[2]).toMatchObject({
      surfaceId: "page-1",
      surface: { title: "Changed", favicon: null },
    });
    const iconStart = peer.textFrames.length;
    const changes = [
      { title: "New title" },
      { title: "New title", loading: true },
      { title: "New title", loading: true, geometryRevision: 2 },
    ];
    for (const [index, change] of changes.entries()) {
      runtime.publishTabs({ surfaces: [{ ...own, ...change, favicon }, sibling, ...neighbors] });
      await vi.waitFor(() => expect(updates()).toHaveLength(4 + index));
    }
    expect(peer.textFrames.slice(iconStart).join("")).not.toContain(favicon);
    expect(
      peer.textFrames
        .slice(iconStart)
        .reduce((bytes, frame) => bytes + Buffer.byteLength(frame), 0),
    ).toBeLessThan(3 * 1024);
    expect(
      peer.textFrames
        .map((frame) => JSON.parse(frame))
        .filter((message) => message.type === "browser.tab.icon"),
    ).toEqual([
      {
        type: "browser.tab.icon",
        key: createHash("sha256").update(favicon).digest("base64url"),
        favicon,
      },
    ]);
    const replacementIcon = "data:image/png;base64,aWNvbjI=";
    runtime.publishTabs({
      surfaces: [{ ...own, title: "Changed", favicon: replacementIcon }, sibling, ...neighbors],
    });
    await vi.waitFor(() =>
      expect(updates(), "The viewer did not receive its replacement icon.").toHaveLength(7),
    );
    expect(updates()[6]).toMatchObject({ surface: { title: "Changed", favicon: null } });
    expect(JSON.stringify(updates())).not.toContain("sibling.example");
    runtime.publishTabs({ surfaces: [{ id: "page-2", title: "Sibling" }] });
    await vi.waitFor(() =>
      expect(updates().at(-1)).toEqual({
        type: "browser.surface",
        surfaceId: "page-1",
        surface: null,
      }),
    );
    attachment.close();
  });

  it("keeps checked Guest stills only in memory and ignores browser posters, even after protection ends", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const tabs = memoryTabs();
    const onKeep = vi.fn();
    const stills = new TabStills({ onKeep });
    const service = freshService({
      keys,
      runtime,
      repository: new MemoryBrowserRepository(ownerId),
      tabs: tabs.store,
      tabStills: stills,
    });
    const opened = await service.openAgentSession({
      ownerId,

      fresh: true,
      agentBindingId: "still",
    });
    const page = {
      id: "page-1",
      title: "Own",
      url: "https://example.test/",
      documentId: "document-1",
      geometryRevision: 0,
    };
    runtime.publishTabs({ surfaces: [page] });
    await vi.waitFor(() =>
      expect(service.pageInventory(opened.session.id)?.records.get("page-1")?.documentId).toBe(
        "document-1",
      ),
    );
    await tabs.add({
      id: "page-1",
      kind: "page",
      ownerId,
      pageBinding: {
        lineageId: opened.session.id,
        sessionId: opened.session.id,
        surfaceId: "page-1",
      },
      title: "Own",
      url: page.url,
    } as never);
    const snapshot = vi.spyOn(tabs.store, "snapshot");
    const read = (tabId: string, have?: string) =>
      service.readTabStill(ownerId, {
        tabId: BrowserSurfaceIdSchema.parse(tabId),
        ...(have === undefined ? {} : { have }),
      });
    // Nothing has carried a picture of it yet: there is no still, and none is captured for it.
    expect(await read("page-1")).toEqual({ still: null });
    const commands = runtime.receivedCommands().length;
    // No browser poster has a runtime privacy decision, even if its document matches.
    const poster = await sharp({
      create: { background: "#369", channels: 3, height: 400, width: 640 },
    })
      .jpeg()
      .toBuffer();
    const media = mediaRouter(() => service);
    const deliver = (documentId: string | null) =>
      media.onPoster?.({
        stream: 1,
        targetKey: "key",
        documentId,
        payload: poster,
        width: 640,
        height: 400,
        target: { kind: "browser", sessionId: opened.session.id, surfaceId: "page-1" },
      });
    const checked = (documentId: string) =>
      stills.fill(
        "page-1",
        documentId,
        {
          ownerId,
          generation: 1,
          memoryOnly: true,
          page: { sessionId: opened.session.id, url: page.url },
        },
        async () => poster.toString("base64"),
        () => true,
      );
    deliver(null);
    deliver("document-1");
    expect(await read("page-1")).toEqual({ still: null });
    await checked("document-1");
    const first = await read("page-1");
    expect(first.still).toMatchObject({ height: 320, width: 512 });
    expect(first.still?.image).toMatch(/^data:image\/jpeg;base64,/u);
    // What the reader holds is not sent again, and a tab that is not theirs has no still.
    expect(await read("page-1", first.still!.revision)).toEqual({ still: null, unchanged: true });
    expect(await read("page-2")).toEqual({ still: null });
    expect(
      await service.readTabStill(createId("user"), {
        tabId: BrowserSurfaceIdSchema.parse("page-1"),
      }),
    ).toEqual({ still: null });
    expect(snapshot).not.toHaveBeenCalled();
    expect(onKeep, "The guest picture must stay in memory").not.toHaveBeenCalled();
    // A replacement session has no broker or document yet. It must not inherit this still.
    const row = tabs.rows.get("page-1")!;
    const binding = row.pageBinding!;
    row.pageBinding = { ...binding, sessionId: createBrowserSessionId() };
    expect(await read("page-1", first.still!.revision)).toEqual({ still: null });
    row.pageBinding = binding;
    // A navigation invalidates the checked still.
    runtime.publishTabs({ surfaces: [{ ...page, documentId: "document-2" }] });
    await vi.waitFor(() =>
      expect(service.pageInventory(opened.session.id)?.records.get("page-1")?.documentId).toBe(
        "document-2",
      ),
    );
    expect(await read("page-1")).toEqual({ still: null });
    deliver("document-1");
    expect(await read("page-1")).toEqual({ still: null });
    service.tabMediaProtection(opened.session.id, "page-1", true);
    deliver("document-2");
    expect(await read("page-1")).toEqual({ still: null });
    service.tabMediaProtection(opened.session.id, "page-1", false);
    deliver("document-2");
    expect(await read("page-1")).toEqual({ still: null });
    await checked("document-2");
    expect((await read("page-1")).still).toMatchObject({ height: 320, width: 512 });
    expect(runtime.receivedCommands().length, "Reading a still reached the runtime.").toBe(
      commands,
    );
  });

  it("coalesces a slow viewer's surface updates", async () => {
    const pending = deferred<void>();
    const peer = new RecordingPeer("slow-surface");
    const send = peer.send.bind(peer);
    peer.send = async (data, binary) => {
      await send(data, binary);
      if (peer.textFrames.length === 1) await pending.promise;
    };
    const outlet = new BrowserConsumerOutlet(
      peer,
      "control",
      async () => true,
      () => {},
    );
    outlet.surfaceId = "page-1";
    outlet.subscribed = true;
    const surface: BrowserViewerSurface = {
      id: BrowserSurfaceIdSchema.parse("page-1"),
      state: "live",
      title: "First",
      url: "https://example.test/private",
      favicon: null,
      documentId: "document",
      geometryRevision: 1,
      loading: false,
      navigationFailed: false,
      canGoBack: false,
      canGoForward: false,
      sizedByAgent: false,
    };
    try {
      outlet.sendSurface("page-1", surface);
      outlet.sendSurface("page-1", { ...surface, title: "Intermediate" });
      outlet.sendSurface("page-1", { ...surface, title: "Latest" });
      expect(peer.textFrames).toHaveLength(1);
      pending.resolve();
      await vi.waitFor(() => expect(peer.textFrames).toHaveLength(2));
      expect(JSON.parse(peer.textFrames[1]!)).toMatchObject({ surface: { title: "Latest" } });
      outlet.sendSurface("page-1", { ...surface, title: "Latest" });
      expect(peer.textFrames).toHaveLength(2);
      outlet.subscribed = false;
      outlet.resetSubscription();
      outlet.sendSurface("page-1", surface);
      expect(peer.textFrames).toHaveLength(2);
    } finally {
      pending.resolve();
      outlet.close();
    }
  });

  it("follows every tab its viewers name, with no capture limit, and clears a closed target", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const service = freshService({
      keys,
      runtime,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "run:follow-many",
      ownerId,

      fresh: true,
    });
    const peer = new RecordingPeer("follow-native");
    const native = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
    const surfaces = Array.from({ length: 12 }, (_, index) => ({
      active: index === 0,
      id: `page-${index + 1}`,
      title: "Tab",
      url: "about:blank",
    }));
    runtime.publishTabs({ surfaces });
    await vi.waitFor(() =>
      expect(service.pageInventory(opened.session.id)?.records.has("page-12")).toBe(true),
    );
    const surfaceId = surfaces.at(-1)!.id;
    await native.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId })),
      false,
    );
    expect(await runtime.nextCommand()).toEqual({ type: "stream.subscribe", surfaceId });
    for (const surface of surfaces.slice(0, -1)) {
      const viewer = await service.attach(
        ownerId,
        opened.session.id,
        new RecordingPeer(surface.id),
        consumerOptions(),
      );
      await viewer.handle(
        Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: surface.id })),
        false,
      );
      expect(await runtime.nextCommand()).toEqual({
        type: "stream.subscribe",
        surfaceId: surface.id,
      });
    }
    runtime.publishTabs({ surfaces: surfaces.slice(0, -1) });
    expect(await runtime.nextCommand()).toEqual({ type: "stream.unsubscribe", surfaceId });
    await native.handle(
      Buffer.from(JSON.stringify({ type: "stream.unsubscribe", surfaceId })),
      false,
    );
    expect(peer.binaryFrames).toEqual([]);
    native.close();
  });

  it("follows a target for its dialogs and shares one runtime subscription among its viewers", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, repository, runtime });
    const dialogs = vi.spyOn(service.media, "notifyTargetDialog");
    const opened = await service.openAgentSession({
      agentBindingId: "run:native",
      ownerId,

      fresh: true,
    });
    const native = new RecordingPeer("native");
    const attachment = await service.attach(ownerId, opened.session.id, native, consumerOptions());
    const send = (message: object) =>
      attachment.handle(Buffer.from(JSON.stringify(message)), false);
    const surfaces = [
      { active: true, id: "page-1", title: "One", url: "about:blank" },
      { active: false, id: "page-2", title: "Two", url: "about:blank" },
    ];
    runtime.publishTabs({ surfaces });
    const dialog = {
      id: "00000000-0000-4000-8000-000000000002",
      surfaceId: "page-2",
      type: "alert",
      message: "Second page",
    };
    runtime.sendServer({ type: "browser.dialog.changed", surfaceId: "page-2", dialog });
    runtime.publishTabs({ surfaces });
    await vi.waitFor(() =>
      expect(service.pageInventory(opened.session.id)?.records.has("page-2")).toBe(true),
    );
    // Whoever owes the tab's picture holds its deadline while the dialog waits for an answer.
    expect(dialogs.mock.calls).toEqual([[opened.session.id, "page-2", true]]);
    await send({ type: "stream.subscribe", surfaceId: "page-2" });
    expect(await runtime.nextCommand()).toEqual({ type: "stream.subscribe", surfaceId: "page-2" });
    expect(native.textFrames.map((frame) => JSON.parse(frame))).toContainEqual({
      type: "browser.dialog.changed",
      surfaceId: "page-2",
      dialog,
    });
    await expect(send({ type: "navigation.reload", surfaceId: "page-1" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await send({
      type: "dialog.respond",
      surfaceId: "page-2",
      dialogId: "00000000-0000-4000-8000-000000000002",
      accept: true,
    });
    expect(await runtime.nextCommand()).toMatchObject({
      type: "dialog.respond",
      surfaceId: "page-2",
      dialogId: "00000000-0000-4000-8000-000000000002",
    });
    const before = native.textFrames.length;
    runtime.sendServer({ type: "browser.dialog.changed", surfaceId: "page-1", dialog: null });
    runtime.sendServer({ type: "browser.dialog.changed", surfaceId: "page-2", dialog: null });
    await waitFor(() => native.textFrames.length > before);
    expect(native.textFrames.slice(before).map((frame) => JSON.parse(frame))).toEqual([
      { type: "browser.dialog.changed", surfaceId: "page-2", dialog: null },
    ]);
    expect(dialogs.mock.calls).toEqual([
      [opened.session.id, "page-2", true],
      [opened.session.id, "page-2", false],
    ]);

    // Another viewer of the same tab shares its subscription; one leaving keeps it for the other.
    const second = await service.attach(
      ownerId,
      opened.session.id,
      new RecordingPeer("second-native"),
      consumerOptions(),
    );
    await second.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-2" })),
      false,
    );
    await second.handle(
      Buffer.from(JSON.stringify({ type: "stream.unsubscribe", surfaceId: "page-2" })),
      false,
    );
    second.close();
    await send({ type: "stream.subscribe", surfaceId: "page-1" });
    expect(await nextAfterCancels(runtime)).toEqual({
      type: "stream.unsubscribe",
      surfaceId: "page-2",
    });
    expect(await nextAfterCancels(runtime)).toEqual({
      type: "stream.subscribe",
      surfaceId: "page-1",
    });
    attachment.close();
    expect(await nextAfterCancels(runtime)).toEqual({
      type: "stream.unsubscribe",
      surfaceId: "page-1",
    });
    expect(native.binaryFrames).toEqual([]);
    runtime.publishTabs({ surfaces: [{ ...surfaces[1]!, state: "suspended" }] });
    await vi.waitFor(
      () =>
        expect(
          service.pageInventory(opened.session.id)?.records.get("page-2")?.state,
          "The Host never received the suspended tab row",
        ).toBe("suspended"),
      { timeout: 1_000 },
    );
    const sleeping = new RecordingPeer("sleeping-native");
    const asleep = await withTimeout(
      service.attach(ownerId, opened.session.id, sleeping, consumerOptions()),
      1_000,
      {
        timeoutError: () => new Error("The suspended control viewer never received its snapshot"),
      },
    );
    expect(sleeping.textFrames.map((frame) => JSON.parse(frame))).toContainEqual(
      expect.objectContaining({
        type: "browser.snapshot",
        sessionId: opened.session.id,
        state: "ready",
      }),
    );
    await asleep.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-2" })),
      false,
    );
    expect(
      await withTimeout(runtime.nextCommand(), 1_000, {
        timeoutError: () => new Error("The suspended tab's subscribe never reached the runtime"),
      }),
    ).toEqual({ type: "stream.subscribe", surfaceId: "page-2" });
    asleep.close();
    expect(
      await withTimeout(nextAfterCancels(runtime), 1_000, {
        timeoutError: () => new Error("The suspended tab's unsubscribe never reached the runtime"),
      }),
    ).toEqual({
      type: "stream.unsubscribe",
      surfaceId: "page-2",
    });
  });

  it("tells a popup only to the viewer whose input opened it, if it asked to hear", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const service = freshService({
      keys,
      runtime,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const opened = await service.openAgentSession({
      agentBindingId: "run:popup",
      ownerId,

      fresh: true,
    });
    const attach = async (
      name: string,
      options: { readonly mode?: "control" | "watch"; readonly popups?: boolean },
    ) => {
      const peer = new RecordingPeer(name);
      await service.attach(ownerId, opened.session.id, peer, {
        ...consumerOptions(),
        ...options,
      });
      const snapshot = BrowserServerMessageSchema.parse(peer.text()[0]);
      if (snapshot.type !== "browser.snapshot") throw new Error("Missing snapshot");
      return { peer, token: snapshot.consumerToken };
    };
    const actor = await attach("popup-actor", { popups: true });
    const bystander = await attach("popup-bystander", { popups: true });
    const old = await attach("popup-old", {});
    const watcher = await attach("popup-watch", { mode: "watch", popups: true });
    expect(old.token).toBeUndefined();
    expect(watcher.token).toBeUndefined();

    runtime.sendServer({
      type: "browser.popup.opened",
      surfaceId: "page-2",
      consumerToken: actor.token!,
    });
    const marker = "popup-routing";
    runtime.sendServer({
      type: "browser.error",
      error: { code: "conflict", message: marker, retryable: false },
    });
    const received = ({ peer }: { peer: RecordingPeer }) =>
      peer.text().map((message) => BrowserServerMessageSchema.parse(message));
    for (const viewer of [actor, bystander, old])
      await waitFor(() =>
        received(viewer).some(
          (message) => message.type === "browser.error" && message.error.message === marker,
        ),
      );
    const popups = (viewer: { peer: RecordingPeer }) =>
      received(viewer).filter((message) => message.type === "browser.popup.opened");
    expect(popups(actor)).toEqual([
      { type: "browser.popup.opened", surfaceId: "page-2", consumerToken: actor.token },
    ]);
    expect(popups(bystander)).toEqual([]);
    expect(popups(old)).toEqual([]);
    expect(popups(watcher)).toEqual([]);
  });

  it("lets Watch follow a target passively and retains access rechecks without pictures", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, runtime, repository });
    const opened = await service.openAgentSession({
      agentBindingId: "run:access-control",
      ownerId,

      fresh: true,
    });
    const peer = new RecordingPeer("access-control");
    const watchPeer = new RecordingPeer("watch-control");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const attachment = await service.attach(ownerId, opened.session.id, peer, consumerOptions());
      const watch = await service.attach(ownerId, opened.session.id, watchPeer, {
        ...consumerOptions(),
        mode: "watch",
      });
      for (const viewer of [attachment, watch])
        await expect(
          viewer.handle(Buffer.from(JSON.stringify({ type: "stream.subscribe" })), false),
        ).rejects.toMatchObject({ code: "bad_request" });
      // Watch follows a page: the runtime hears a plain subscription, never a selection or input.
      await watch.handle(
        Buffer.from(
          JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1", selected: true }),
        ),
        false,
      );
      expect(await runtime.nextCommand()).toEqual({
        type: "stream.subscribe",
        surfaceId: "page-1",
      });
      // Not vi.waitFor: under fake intervals it would advance the access recheck clock.
      expect(watchPeer.text().some((message) => message.type === "browser.surface")).toBe(true);
      for (const refused of [
        { type: "surface.activate", surfaceId: "page-1" },
        { type: "navigation.reload", surfaceId: "page-1" },
        {
          type: "input.key",
          surfaceId: "page-1",
          action: "down",
          key: "a",
          code: "KeyA",
          modifiers: [],
        },
      ])
        await expect(
          watch.handle(Buffer.from(JSON.stringify(refused)), false),
        ).rejects.toMatchObject({ code: "forbidden" });
      // The control viewer of the same page shares the runtime's subscription.
      await attachment.handle(
        Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
        false,
      );
      const commands = runtime.receivedCommands();
      expect(commands.filter((command) => command.type === "stream.subscribe")).toEqual([
        { type: "stream.subscribe", surfaceId: "page-1" },
      ]);
      expect(
        commands.filter((command) =>
          ["surface.activate", "navigation.reload", "input.key"].includes(String(command.type)),
        ),
      ).toEqual([]);
      expect(peer.binaryFrames).toEqual([]);
      expect(watchPeer.binaryFrames).toEqual([]);
      const access = vi.spyOn(repository, "getBrowserSessionForOwner").mockResolvedValue(null);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(access).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(peer.closed).toMatchObject({ code: 4003 });
      expect(watchPeer.closed).toMatchObject({ code: 4003 });
      expect(await nextAfterCancels(runtime)).toEqual({
        type: "stream.unsubscribe",
        surfaceId: "page-1",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes only bounded current-page metadata in the catalog", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, repository, runtime });
    const opened = await service.openAgentSession({
      agentBindingId: "run:catalog",
      ownerId,

      fresh: true,
    });
    const peer = new RecordingPeer("catalog-metadata");
    await service.attach(ownerId, opened.session.id, peer, consumerOptions());
    runtime.publishTabs({
      surfaces: Array.from({ length: 64 }, (_, index) => ({
        active: index === 0,
        id: `page-${index}`,
        title: "A".repeat(1000),
        url: `https://example.com/${"x".repeat(10000)}?private=value`,
      })),
    });
    await vi.waitFor(() => expect(service.pageInventory(opened.session.id)?.records.size).toBe(64));
    const catalog = await service.workspaceBootstrap(ownerId);
    expect(service.pageInventory(opened.session.id)?.page).toEqual({
      title: "A".repeat(256),
      url: "https://example.com",
    });
    expect(catalog).not.toHaveProperty("sessions");
    expect(Buffer.byteLength(JSON.stringify(catalog))).toBeLessThan(128 * 1024);
  });

  async function actorAdmissionFixture(
    options: {
      readonly holdAnswers?: boolean;
      readonly onError?: (error: unknown) => void;
      readonly activityClock?: Clock;
    } = {},
  ) {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const runId = createId("run");
    const threadId = createId("thread");
    const repository = new MemoryBrowserRepository(ownerId);
    const backing: BrowserSessionRepository = repository;
    const service = freshService({
      keys,
      repository,
      runtime,
      actorMetadataTimeoutMs: 25,
      ...(options.activityClock ? { activityClock: options.activityClock } : {}),
      ...(options.onError ? { onError: options.onError } : {}),
    });
    const authority = { agentBindingId: `run:${runId}`, ownerId };
    const opened = await service.openAgentSession({ ...authority, fresh: true });
    const cdp = await service.attachCdpForAgent(
      { ...authority, sessionId: opened.session.id },
      () => undefined,
    );
    const audience = [
      {
        agentBindingId: authority.agentBindingId,
        ownerId,
        runId,
        owner: { kind: "task" as const, threadId },
        generation: 1,
        lineageThreadIds: [threadId],
      },
    ];
    const forwarded: { actorToken?: string | undefined; requestId: string }[] = [];
    const send = WebSocket.prototype.send;
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, ...args) {
      Reflect.apply(send, this, args);
      const [data] = args;
      if (typeof data !== "string") return;
      const parsed = BrowserClientMessageSchema.safeParse(JSON.parse(data));
      if (!parsed.success || parsed.data.type !== "cdp.command") return;
      forwarded.push(parsed.data);
      const { command } = parsed.data;
      // An attach names its page, as Chromium's answer does.
      const attached =
        command.method === "Target.attachToTarget" &&
        typeof command.parameters?.targetId === "string"
          ? command.parameters.targetId
          : null;
      if (!options.holdAnswers)
        runtime.sendServer({
          type: "cdp.result",
          requestId: parsed.data.requestId,
          result: attached ? { sessionId: `cdp-${attached}`, surfaceId: attached } : {},
        });
    });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const answer = (requestId: string, result: Record<string, unknown>) =>
      runtime.sendServer({ type: "cdp.result", requestId, result });
    return {
      runtime,
      answer,
      authority,
      audience,
      backing,
      cdp,
      forwarded,
      service,
      sessionId: opened.session.id,
    };
  }

  async function runPlaceFixture(activityClock?: Clock) {
    const onError = vi.fn();
    const f = await actorAdmissionFixture({ onError, ...(activityClock ? { activityClock } : {}) });
    vi.useRealTimers();
    vi.spyOn(f.backing, "resolvePlaceActors").mockResolvedValue(f.audience);
    const acknowledge = () =>
      withTimeout(f.cdp.request({ method: "Browser.getVersion" }), 1_000, {
        timeoutError: () => new Error("Runtime did not acknowledge preceding place activity"),
      });
    await acknowledge();
    const actorToken = f.forwarded[0]?.actorToken;
    expect(actorToken).toEqual(expect.any(String));
    f.runtime.publishTabs({
      surfaces: ["page-1", "page-2", "page-3"].map((id, index) => ({
        id,
        active: index === 0,
        title: id,
        url: "https://example.com",
        geometryRevision: 1,
      })),
    });
    await acknowledge();
    let seq = 0;
    return {
      ...f,
      onError,
      record: vi.spyOn(f.backing, "recordRunTabPlace"),
      activity: async (surfaceId: string) => {
        f.runtime.sendServer({
          type: "browser.activity",
          actorToken,
          surfaceId,
          seq: ++seq,
          geometryRevision: 1,
          pointer: null,
        });
        await acknowledge();
      },
      drain: () =>
        withTimeout(f.service.drainRunPlaces(f.audience[0]!.runId), 1_000, {
          timeoutError: () => new Error("Pending Run place writes did not drain"),
        }),
    };
  }

  it("records a Run's place on an extension's page as on any page, for the person and their own agents (P3)", async () => {
    const f = await runPlaceFixture(new ManualClock(0));
    f.record.mockResolvedValue(true);
    f.runtime.publishTabs({
      surfaces: [
        {
          id: "page-1",
          active: true,
          title: "My Extension Options",
          url: `chrome-extension://${"a".repeat(32)}/options.html`,
          geometryRevision: 1,
        },
        {
          id: "page-2",
          active: false,
          title: "Web",
          url: "https://example.com",
          geometryRevision: 1,
        },
      ],
    });
    await f.activity("page-1");
    await f.activity("page-2");
    await f.drain();
    // What a connection reads of it is decided where places are read (authorizePlaceSite).
    expect(f.record.mock.calls.map(([input]) => input.data.tabId)).toEqual(["page-1", "page-2"]);
    expect(f.record.mock.calls[0]?.[0].data).toMatchObject({
      title: "My Extension Options",
      site: null,
    });
  });

  it("bounds interleaved activity writes and converges usage on the final surface", async () => {
    const clock = new ManualClock(0);
    const f = await runPlaceFixture(clock);
    f.record.mockResolvedValue(true);
    const usage = vi.spyOn(f.backing, "recordAgentBrowserUse");
    for (let index = 0; index < 30; index++) await f.activity(`page-${(index % 3) + 1}`);
    expect(f.record).toHaveBeenCalledTimes(1);
    expect(usage.mock.calls.map(([input]) => input.tabId)).toEqual(["page-1", "page-2", "page-3"]);
    clock.advanceBy(1000);
    await f.drain();
    expect(f.record.mock.calls.map(([input]) => input.data.tabId)).toEqual(["page-1", "page-3"]);
    expect(usage.mock.calls.map(([input]) => input.tabId)).toEqual([
      "page-1",
      "page-2",
      "page-3",
      "page-3",
    ]);
    f.runtime.publishTabs({
      surfaces: [1, 2, 3].map((index) => ({
        id: `page-${index}`,
        active: index === 1,
        title: index === 2 ? "New page" : `page-${index}`,
        url: "https://example.com",
        geometryRevision: 1,
      })),
    });
    await f.activity("page-2");
    expect(usage).toHaveBeenCalledTimes(5);
    expect(usage.mock.calls.at(-1)?.[0]).toMatchObject({
      tabId: "page-2",
      page: { title: "New page" },
    });
    await f.drain();
    clock.advanceBy(1000);
    await f.activity("page-1");
    await f.drain();
    expect(usage.mock.calls.at(-1)?.[0].tabId).toBe("page-1");
  });

  it("converges usage when a burst returns to its leading place without another place write", async () => {
    const clock = new ManualClock(0);
    const f = await runPlaceFixture(clock);
    const usage = vi.spyOn(f.backing, "recordAgentBrowserUse");
    await f.activity("page-1");
    await f.activity("page-2");
    await f.activity("page-1");
    clock.advanceBy(1000);
    await f.drain();
    expect(f.record).toHaveBeenCalledTimes(1);
    expect(usage.mock.calls.map(([input]) => input.tabId)).toEqual(["page-1", "page-2", "page-1"]);
  });

  it("records native transitions in the browser's Run place lane and ignores activity-ended notices", async () => {
    const clock = new ManualClock(0);
    const f = await runPlaceFixture(clock);
    const actor = f.audience[0]!;
    const native = {
      ...actor,
      threadId: actor.owner.threadId,
      tabId: BrowserSurfaceIdSchema.parse("native-tab"),
      title: "Notes",
      at: Date.now(),
      ended: false,
    };
    await f.activity("page-1");
    clock.advanceBy(1000);
    f.service.beginRunTabPlace(
      native.runId,
      native.generation,
    )({ tabId: native.tabId, title: native.title, site: null });
    f.service.noteTabActivity(native);
    clock.advanceBy(1000);
    await f.activity("page-1");
    f.service.noteTabActivity({ ...native, ended: true });
    await f.drain();
    expect(f.record.mock.calls.map(([input]) => input.data.tabId)).toEqual([
      "page-1",
      "native-tab",
      "page-1",
    ]);
  });

  it("records a tab the agent switches back to only when its page changed", async () => {
    const f = await runPlaceFixture();
    const usage = vi.spyOn(f.backing, "recordAgentBrowserUse");
    for (const targetId of ["page-1", "page-2", "page-1", "page-2"])
      await f.cdp.request({
        method: "Target.attachToTarget",
        parameters: { targetId, flatten: true },
      });
    await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(2), { timeout: 1000 });
    await f.cdp.request({ method: "Browser.getVersion" });
    expect(usage.mock.calls.map(([input]) => input.tabId)).toEqual(["page-1", "page-2"]);
  });

  it("credits the settled tab after Stop ends the Run's actor", async () => {
    const clock = new ManualClock(0);
    const f = await runPlaceFixture(clock);
    f.record.mockResolvedValue(true);
    const usage = vi.spyOn(f.backing, "recordAgentBrowserUse");
    await f.activity("page-1");
    await f.activity("page-2");
    await f.activity("page-1");
    const actor = f.audience[0]!;
    f.service.endRevokedRunActors([{ runId: actor.runId, bindingGeneration: actor.generation }]);
    await f.drain();
    expect(usage.mock.calls.map(([input]) => input.tabId)).toEqual(["page-1", "page-2", "page-1"]);
  });

  it("records no site for a place whose page failed to load, whatever address it shows", async () => {
    const f = await runPlaceFixture();
    f.runtime.publishTabs({
      surfaces: [
        {
          id: "page-1",
          active: true,
          title: "never-loaded.example",
          url: "https://never-loaded.example/",
          geometryRevision: 1,
          navigationFailed: true,
        },
      ],
    });
    await f.activity("page-1");
    await f.drain();
    expect(f.record.mock.calls.at(-1)?.[0]).toMatchObject({
      data: { tabId: "page-1", site: null },
    });
  });

  it("drains Run places without ending its browser binding or actor", async () => {
    const f = await runPlaceFixture();
    await f.activity("page-1");
    await f.drain();
    expect(f.record).toHaveBeenCalledTimes(1);
    await f.activity("page-2");
    await f.drain();
    expect(f.record).toHaveBeenCalledTimes(2);
    expect(f.record.mock.calls[1]?.[0]).toMatchObject({
      runId: f.audience[0]!.runId,
      data: { tabId: "page-2" },
    });
    expect(
      await f.backing.listActiveBrowserSessionsForAgentBinding(f.authority.agentBindingId),
    ).toHaveLength(1);
    expect(f.forwarded.at(-1)?.actorToken).toBe(f.forwarded[0]?.actorToken);
  });

  it("ends only a revoked Run's actor, without rereading any other", async () => {
    const f = await runPlaceFixture();
    await f.activity("page-1");
    await f.drain();
    const { runId, generation } = f.audience[0]!;
    const token = f.forwarded.at(-1)?.actorToken;
    const reads = vi.mocked(f.backing.resolvePlaceActors).mock.calls.length;

    f.service.endRevokedRunActors([{ runId, bindingGeneration: generation + 1 }]);
    await f.cdp.request({ method: "Browser.getVersion" });
    expect(f.forwarded.at(-1)?.actorToken).toBe(token);
    expect(vi.mocked(f.backing.resolvePlaceActors).mock.calls).toHaveLength(reads);

    vi.mocked(f.backing.resolvePlaceActors).mockResolvedValue([]);
    f.service.endRevokedRunActors([{ runId, bindingGeneration: generation }]);
    await f.cdp.request({ method: "Browser.getVersion" });
    expect(f.forwarded.at(-1)?.actorToken).toBeUndefined();
  });

  it("replaces the actor token when a Run advances to a new binding generation", async () => {
    const f = await runPlaceFixture();
    const previous = f.forwarded.at(-1)?.actorToken;
    await f.activity("page-1");
    await f.drain();
    vi.mocked(f.backing.resolvePlaceActors).mockResolvedValue(
      f.audience.map((actor) => ({ ...actor, generation: actor.generation + 1 })),
    );
    f.service.invalidatePlaceAuthority();
    await f.cdp.request({ method: "Browser.getVersion" });
    const token = f.forwarded.at(-1)?.actorToken;
    expect(token).toEqual(expect.any(String));
    expect(token).not.toBe(previous);
    f.runtime.sendServer({
      type: "browser.activity",
      actorToken: token,
      surfaceId: "page-2",
      seq: 1,
      geometryRevision: 1,
      pointer: null,
    });
    await f.cdp.request({ method: "Browser.getVersion" });
    await f.drain();
    expect(f.record.mock.calls.at(-1)?.[0]).toMatchObject({ bindingGeneration: 2 });
  });

  it("drains rejected pending Run place writes without throwing", async () => {
    const f = await runPlaceFixture();
    const pending = Promise.withResolvers<boolean>();
    const failure = new Error("place write refused");
    f.record.mockReturnValueOnce(pending.promise);
    await f.activity("page-1");
    expect(f.record).toHaveBeenCalledTimes(1);
    const drained = f.drain();
    const assertion = expect(drained).resolves.toBeUndefined();
    pending.reject(failure);
    await assertion;
    expect(f.onError).toHaveBeenCalledWith(failure);
  });

  it("retries a failed Run place on the next action and gates repeated successful activity", async () => {
    const f = await runPlaceFixture();
    const failure = new Error("place write refused");
    f.record.mockRejectedValueOnce(failure);
    await f.activity("page-1");
    expect(f.onError).toHaveBeenCalledWith(failure);
    await f.activity("page-1");
    expect(f.record).toHaveBeenCalledTimes(2);
    await f.activity("page-1");
    await f.activity("page-1");
    expect(f.record).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer Run place transition when an older pending write fails", async () => {
    const f = await runPlaceFixture();
    const pending = Promise.withResolvers<boolean>();
    const failure = new Error("old place write refused");
    f.record.mockReturnValueOnce(pending.promise);
    try {
      await f.activity("page-1");
      await f.activity("page-2");
      expect(f.record).toHaveBeenCalledTimes(1);
      pending.reject(failure);
      await f.activity("page-2");
      expect(f.onError).toHaveBeenCalledWith(failure);
      expect(f.record).toHaveBeenCalledTimes(2);
      expect(f.record.mock.calls[1]?.[0]).toMatchObject({
        data: { tabId: "page-2" },
      });
    } finally {
      pending.resolve(false);
    }
  });

  it.each(["viewers", "actors"] as const)(
    "bounds a stalled actor metadata lookup on a controlled clock (%s)",
    async (stage) => {
      const f = await actorAdmissionFixture();
      const entered = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      if (stage === "viewers") {
        vi.spyOn(f.backing, "listBrowserSessionViewers").mockImplementation(async () => {
          entered.resolve();
          await held.promise;
          return null;
        });
      } else {
        vi.spyOn(f.backing, "resolvePlaceActors").mockImplementation(async () => {
          entered.resolve();
          await held.promise;
          return f.audience;
        });
      }
      const request = f.cdp.request({ method: "Browser.getVersion" });
      void request.catch(() => undefined);
      try {
        await entered.promise;
        expect(f.forwarded).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(25);
        expect(f.forwarded).toHaveLength(1);
        expect(f.forwarded[0]?.actorToken).toBeUndefined();
        await request;
      } finally {
        vi.useRealTimers();
        await f.service.close();
        held.resolve();
        await Promise.allSettled([request]);
      }
    },
  );

  it.each([
    ["attachment", "identity"],
    ["service", "identity"],
    ["binding", "identity"],
    ["attachment", "admission"],
    ["service", "admission"],
    ["binding", "admission"],
  ] as const)("refuses forwarding after %s closes during %s", async (ending, stage) => {
    const f = await actorAdmissionFixture();
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    if (stage === "identity") {
      vi.spyOn(f.backing, "resolvePlaceActors").mockImplementation(async () => {
        entered.resolve();
        await held.promise;
        return f.audience;
      });
    } else {
      const read = f.backing.getBrowserSessionForOwner.bind(f.backing);
      vi.spyOn(f.backing, "getBrowserSessionForOwner").mockImplementation(async (...args) => {
        entered.resolve();
        await held.promise;
        return read(...args);
      });
    }
    const request = f.cdp.request({ method: "Browser.getVersion" });
    const outcome = request.then(
      () => null,
      (error: unknown) => error,
    );
    let closing: Promise<void> | undefined;
    try {
      await entered.promise;
      if (ending === "attachment") f.cdp.close();
      else if (ending === "service") closing = f.service.close();
      else await f.service.detachAgentSessionsForBinding(f.authority.agentBindingId);
      held.resolve();
      expect(await outcome).toMatchObject({ name: "BrowserCdpConnectionEnded" });
      expect(f.forwarded).toHaveLength(0);
    } finally {
      vi.useRealTimers();
      held.resolve();
      await closing;
      await f.service.close();
      await outcome;
    }
  });

  it("joins binding detachment before closing and admits no detach after close", async () => {
    const repository = new MemoryBrowserRepository(createId("user"));
    const service = freshService({
      keys: generateKeyPairSync("ed25519"),
      repository,
      runtime: { url: new URL("http://127.0.0.1:1") },
    });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const lookup = vi
      .spyOn(repository, "listActiveBrowserSessionsForAgentBinding")
      .mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return [];
      });
    const detaching = service.detachAgentSessionsForBinding("run:ending");
    let closed = false;
    let closing: Promise<void> | undefined;
    try {
      await withTimeout(entered.promise, 1_000, {
        timeoutError: () => new Error("Binding detachment never reached its session lookup"),
      });
      vi.useFakeTimers();
      closing = service.close().then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(closed).toBe(false);
      await expect(service.detachAgentSessionsForBinding("run:late")).resolves.toEqual([]);
      expect(lookup).toHaveBeenCalledTimes(1);
      release.resolve();
      vi.useRealTimers();
      await withTimeout(Promise.all([detaching, closing]), 1_000, {
        timeoutError: () => new Error("Browser close did not join released detachment"),
      });
      expect(closed).toBe(true);
    } finally {
      release.resolve();
      vi.useRealTimers();
      await withTimeout(Promise.all([detaching, closing, service.close()]), 1_000, {
        timeoutError: () => new Error("Browser detachment cleanup did not settle"),
      });
    }
  });

  it("answers a command already handed to the browser after its Run ends", async () => {
    // Admission fences end at the hand-off; what the browser already has, it answers.
    const f = await actorAdmissionFixture({ holdAnswers: true });
    try {
      const { result } = await f.cdp.dispatch({ method: "Browser.getVersion" });
      expect(f.forwarded).toHaveLength(1);
      await f.service.detachAgentSessionsForBinding(f.authority.agentBindingId);
      f.answer(f.forwarded[0]!.requestId, { product: "answered after the Run" });
      await expect(result).resolves.toEqual({ product: "answered after the Run" });
    } finally {
      vi.useRealTimers();
      await f.service.close();
    }
  });

  it("answers a late command without restoring an ended Run's actor or attachment", async () => {
    const f = await actorAdmissionFixture();
    try {
      await f.service.detachAgentSessionsForBinding(f.authority.agentBindingId);
      const resolveActors = vi.spyOn(f.backing, "resolvePlaceActors");
      await expect(f.cdp.request({ method: "Browser.getVersion" })).resolves.toEqual({});
      expect(f.forwarded).toHaveLength(1);
      expect(f.forwarded[0]?.actorToken).toBeUndefined();
      expect(resolveActors).not.toHaveBeenCalled();
      expect(
        await f.backing.listActiveBrowserSessionsForAgentBinding(f.authority.agentBindingId),
      ).toEqual([]);
    } finally {
      vi.useRealTimers();
      await f.service.close();
    }
  });

  it("follows a replacement actor resolution after authority invalidates", async () => {
    const f = await actorAdmissionFixture();
    const first = Promise.withResolvers<void>();
    const firstEntered = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const secondEntered = Promise.withResolvers<void>();
    vi.spyOn(f.backing, "resolvePlaceActors")
      .mockImplementationOnce(async () => {
        firstEntered.resolve();
        await first.promise;
        return f.audience;
      })
      .mockImplementationOnce(async () => {
        secondEntered.resolve();
        await second.promise;
        return f.audience.map((identity) => ({ ...identity, generation: 2 }));
      });
    const request = f.cdp.request({ method: "Browser.getVersion" });
    void request.catch(() => undefined);
    try {
      await firstEntered.promise;
      f.service.invalidatePlaceAuthority();
      first.resolve();
      await secondEntered.promise;
      second.resolve();
      await request;
      expect(f.forwarded).toHaveLength(1);
      expect(f.forwarded[0]?.actorToken).toEqual(expect.any(String));
    } finally {
      vi.useRealTimers();
      first.resolve();
      second.resolve();
      await f.service.close();
      await Promise.allSettled([request]);
    }
  });

  it.each(["resolved", "unavailable"] as const)(
    "attributes the first command even when resolving its Run identity is delayed (%s)",
    async (identity) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
      });
      const ownerId = createId("user");

      const runId = createId("run");
      const threadId = createId("thread");
      const repository = new MemoryBrowserRepository(ownerId);
      const service = freshService({ keys, repository, runtime });
      const authority = { agentBindingId: `run:${runId}`, ownerId };
      const opened = await service.openAgentSession({ ...authority, fresh: true });
      const cdp = await service.attachCdpForAgent(
        { ...authority, sessionId: opened.session.id },
        () => undefined,
      );
      const resolving = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const backing: BrowserSessionRepository = repository;
      const identities = vi.spyOn(backing, "resolvePlaceActors").mockImplementation(async () => {
        resolving.resolve();
        await release.promise;
        if (identity === "unavailable") throw new Error("Identity store unavailable");
        return [
          {
            agentBindingId: authority.agentBindingId,
            ownerId,
            runId,
            owner: { kind: "task" as const, threadId },
            generation: 1,
            lineageThreadIds: [threadId],
          },
        ];
      });
      const request = cdp.request({
        method: "Target.attachToTarget",
        parameters: { targetId: "target-page-1", flatten: true },
      });
      void request.catch(() => undefined);
      try {
        await resolving.promise;
        release.resolve();
        const command = await runtime.nextCommand();
        runtime.sendServer({
          type: "cdp.result",
          requestId: command.requestId,
          result: { sessionId: "cdp-page-1", surfaceId: "page-1" },
        });
        await request;
        expect(command.type).toBe("cdp.command");
        if (identity === "resolved") expect(command.actorToken).toEqual(expect.any(String));
        else expect(command.actorToken).toBeUndefined();
      } finally {
        release.resolve();
        identities.mockRestore();
        cdp.close();
        await service.close();
        await Promise.allSettled([request]);
      }
    },
  );

  it("announces a page a Run first uses as conversation usage, and never as a session change", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const announced: BrowserSessionId[][] = [];
    const usage: BrowserUsageCredit[] = [];
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({ url: runtime.url }),
      onSessionsChanged: (id) => announced.push([...id]),
      onUsageChanged: (credits) => usage.push(...credits),
    });
    cleanups.push(async () => service.close());
    const authority = { agentBindingId: "run:revisit", ownerId };
    const opened = await service.openAgentSession({ ...authority, fresh: true });
    const cdp = await service.attachCdpForAgent(
      { ...authority, sessionId: opened.session.id },
      () => undefined,
    );
    announced.length = 0;
    usage.length = 0;
    const attachTo = async (surfaceId: string) => {
      const request = cdp.request({
        method: "Target.attachToTarget",
        parameters: { targetId: `target-${surfaceId}`, flatten: true },
      });
      const command = await runtime.nextCommand();
      runtime.sendServer({
        type: "cdp.result",
        requestId: command.requestId,
        result: { sessionId: `cdp-${surfaceId}`, surfaceId },
      });
      await request;
    };
    await attachTo("page-1");
    await attachTo("page-1");
    // The page is recorded after the agent has its answer.
    await waitFor(() => usage.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(announced).toEqual([]);
    expect(usage).toEqual([
      { joined: false, owner: { kind: "task", threadId: "thr_run:revisit" } },
    ]);
    expect(
      repository.uses.get(`${opened.session.id}|task:thr_run:revisit|run:revisit|page-1`),
    ).toEqual({
      site: "about:blank",
      title: "Example",
    });
  });

  it("refuses an older runtime that cannot preserve shared tab identity", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, repository, runtime, sharedControl: false });
    const authority = { agentBindingId: "run:old-browser", ownerId };
    const opened = await service.openAgentSession({ ...authority, fresh: true });
    await expect(
      service.attachCdpForAgent({ ...authority, sessionId: opened.session.id }, () => undefined),
    ).rejects.toThrow("Update Opensteer");
  });
  it("owns one authenticated Runtime connection and brokers strict UI consumers", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      connectTimeoutMs: 2_000,
      repository,
      signer: new BrowserAttachTicketSigner({
        keyId: "host-primary",
        privateKey: keys.privateKey,
      }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(async () => service.close());

    await service.initialize();
    const workProfile = repository.addHostedProfile("Work");
    const starting = service.start({
      initialUrl: "https://example.com/start",
      ownerId,
      profileId: workProfile.id,
    });

    const navigation = await runtime.nextCommand();
    expect(navigation).toMatchObject({
      type: "cdp.command",
      command: {
        method: "Page.navigate",
        parameters: { url: "https://example.com/start" },
      },
    });
    runtime.sendServer({
      type: "cdp.result",
      requestId: navigation.requestId,
      result: { frameId: "frame-first" },
    });
    const started = await starting;
    expect(started.session.state).toBe("ready");
    expect(runtime.connectionCount()).toBe(1);
    expect(runtime.lastClaims()?.identity).toMatchObject({
      kind: "profile-local",
      binding: { profileId: workProfile.id },
    });

    const peer = new RecordingPeer("ui-1");
    const attachment = await service.attach(ownerId, started.session.id, peer, consumerOptions());
    expect(peer.text().map((message) => message.type)).toEqual(["browser.snapshot"]);
    await attachment.handle(Buffer.from(JSON.stringify({ type: "navigation.back" })), false);
    await expect(runtime.nextCommand()).resolves.toMatchObject({ type: "navigation.back" });
    await expect(attachment.handle(Buffer.from([1, 2, 3]), true)).rejects.toMatchObject({
      code: "bad_request",
    });
    await expect(
      attachment.handle(
        Buffer.from(
          JSON.stringify({
            devicePixelRatio: 2,
            height: 600,
            type: "stream.resize",
            width: 800,
          }),
        ),
        false,
      ),
    ).rejects.toMatchObject({ code: "bad_request" });
    await expect(
      attachment.handle(
        Buffer.from(
          JSON.stringify({
            devicePixelRatio: 2,
            height: 900,
            surfaceId: "page-1",
            type: "viewport.set",
            width: 1_440,
          }),
        ),
        false,
      ),
    ).rejects.toMatchObject({ code: "bad_request" });
    await attachment.handle(
      Buffer.from(
        JSON.stringify({ height: 900, surfaceId: "page-1", type: "viewport.set", width: 1_440 }),
      ),
      false,
    );
    await expect(runtime.nextCommand()).resolves.toMatchObject({
      height: 900,
      surfaceId: "page-1",
      type: "viewport.set",
      width: 1_440,
    });

    const recordsBeforePublish = vi.spyOn(service, "tabInventoryChanged");
    runtime.publishTabs({
      surfaces: [
        {
          active: true,
          id: "page-1",
          title: "Example",
          url: "about:blank",
        },
      ],
    });
    await vi.waitFor(() =>
      expect(recordsBeforePublish).toHaveBeenCalledWith(started.session.id, expect.any(Array)),
    );
    recordsBeforePublish.mockRestore();
    expect(peer.binaryFrames).toHaveLength(0);
    await attachment.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
      false,
    );
    await expect(runtime.nextCommand()).resolves.toMatchObject({ type: "stream.subscribe" });

    const authority = { agentBindingId: "run:test", ownerId };
    const agentSession = await service.openAgentSession({
      ...authority,
      profileId: workProfile.id,
    });
    expect(agentSession.session.id).not.toBe(started.session.id);
    const cdp = await service.attachCdpForAgent(authority, () => undefined);
    const agentRequest = cdp.request({
      method: "Browser.getVersion",
    });
    const command = await runtime.nextCommand();
    expect(command).toMatchObject({ type: "cdp.command" });
    if (typeof command.requestId !== "string") throw new Error("Missing CDP request ID");
    runtime.sendServer({
      requestId: command.requestId,
      result: { product: "Chrome/151" },
      type: "cdp.result",
    });
    await expect(agentRequest).resolves.toEqual({ product: "Chrome/151" });
    expect(runtime.connectionCount()).toBe(2);
    const secondAuthority = { agentBindingId: "run:second", ownerId };
    const shared = await service.openAgentSession({
      ...secondAuthority,
      sessionId: agentSession.session.id,
    });
    expect(shared).toMatchObject({
      session: {
        activeAttachmentCount: 2,
        attached: true,
        id: agentSession.session.id,
      },
      wasExisting: true,
    });
    await expect(service.detachAgentSessionsForBinding(authority.agentBindingId)).resolves.toEqual([
      agentSession.session.id,
    ]);
    await expect(attachedSessionIds(service, authority)).resolves.toEqual([]);
    await expect(attachedSessionIds(service, secondAuthority)).resolves.toEqual([
      agentSession.session.id,
    ]);
    expect(repository.session(agentSession.session.id)?.state).toBe("ready");
    await service.detachAgentSessionsForBinding(secondAuthority.agentBindingId);
    expect(repository.session(agentSession.session.id)?.state).toBe("ready");
    await expect(attachedSessionIds(service, secondAuthority)).resolves.toEqual([]);
    expect(repository.session(started.session.id)?.state).toBe("ready");

    // A second viewer of the same tab joins the subscription already under way.
    const joining = new RecordingPeer("ui-joining");
    const joiningAttachment = await service.attach(
      ownerId,
      started.session.id,
      joining,
      consumerOptions(),
    );
    await joiningAttachment.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
      false,
    );
    await vi.waitFor(() =>
      expect(joining.text().some((message) => message.type === "browser.surface")).toBe(true),
    );
    await joiningAttachment.handle(
      Buffer.from(JSON.stringify({ type: "stream.unsubscribe" })),
      false,
    );
    await attachment.handle(Buffer.from(JSON.stringify({ type: "stream.unsubscribe" })), false);
    await expect(nextAfterCancels(runtime)).resolves.toMatchObject({ type: "stream.unsubscribe" });
    expect(peer.binaryFrames).toEqual([]);
    expect(joining.binaryFrames).toEqual([]);

    await service.stop(ownerId, started.session.id);
    expect(repository.session(started.session.id)?.state).toBe("closed");
    expect(peer.closed?.code).toBe(1000);
  });

  it("gives late viewers only their selected page's current metadata", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const service = freshService({
      keys,
      runtime,
      repository: new MemoryBrowserRepository(ownerId),
    });
    const started = await service.start({ fresh: true, ownerId });
    runtime.publishTabs({
      surfaces: [
        { id: "page-1", title: "Private sibling", url: "https://sibling.example/private" },
        { id: "page-2", active: true, title: "Account", url: "https://account.example/current" },
      ],
    });
    await vi.waitFor(() => expect(service.pageInventory(started.session.id)?.records.size).toBe(2));
    const dialog = {
      id: "00000000-0000-4000-8000-0000000000d1",
      message: "Continue?",
      surfaceId: "page-2",
      type: "confirm",
    };
    runtime.sendServer({ type: "browser.dialog.changed", surfaceId: "page-2", dialog });
    const peer = new RecordingPeer("late");
    const attachment = await service.attach(ownerId, started.session.id, peer, consumerOptions());
    expect(peer.text()[0]).toMatchObject({ type: "browser.snapshot", surfaces: [] });
    await attachment.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-2" })),
      false,
    );
    await vi.waitFor(() =>
      expect(peer.text()).toContainEqual({
        type: "browser.dialog.changed",
        surfaceId: "page-2",
        dialog,
      }),
    );
    expect(peer.text()).toContainEqual(
      expect.objectContaining({
        type: "browser.surface",
        surfaceId: "page-2",
        surface: expect.objectContaining({
          title: "Account",
          url: "https://account.example/current",
        }),
      }),
    );
    expect(JSON.stringify(peer.text())).not.toContain("sibling.example");
    runtime.sendServer({ type: "browser.dialog.changed", surfaceId: "page-2", dialog: null });
    await vi.waitFor(() =>
      expect(peer.text().at(-1)).toMatchObject({ type: "browser.dialog.changed", dialog: null }),
    );
    const next = new RecordingPeer("later");
    const later = await service.attach(ownerId, started.session.id, next, consumerOptions());
    await later.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-2" })),
      false,
    );
    expect(next.text()).toContainEqual({
      type: "browser.dialog.changed",
      surfaceId: "page-2",
      dialog: null,
    });
  });

  it("admits a viewer only while its login is signed in, and lets go of one whose access cannot be read", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      connectTimeoutMs: 2_000,
      repository,
      signer: new BrowserAttachTicketSigner({
        keyId: "host-primary",
        privateKey: keys.privateKey,
      }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(async () => service.close());
    const started = await service.start({ fresh: true, ownerId });

    // A login that ended before this viewer could be reached by
    // `closeAuthSession` is caught by the one check made after it could.
    const signedOut = new RecordingPeer("ui-signed-out");
    await expect(
      service.attach(ownerId, started.session.id, signedOut, {
        ...consumerOptions(),
        signedIn: async () => false,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(signedOut.closed?.code).toBe(1008);
    expect(signedOut.textFrames).toEqual([]);

    // A login that cannot be read is not admitted, and is tried again.
    const unreadable = new RecordingPeer("ui-unreadable");
    await expect(
      service.attach(ownerId, started.session.id, unreadable, {
        ...consumerOptions(),
        signedIn: async () => {
          throw new Error("database unavailable");
        },
      }),
    ).rejects.toThrow("database unavailable");
    expect(unreadable.closed?.code).toBe(1013);

    // A login check that never answers is let go at its deadline, not left
    // connecting forever.
    const stalledLogin = new RecordingPeer("ui-login-stalled");
    await expect(
      service.attach(ownerId, started.session.id, stalledLogin, {
        ...consumerOptions(),
        signedIn: () => new Promise<boolean>(() => undefined),
      }),
    ).rejects.toThrow("Browser login check timed out.");
    expect(stalledLogin.closed?.code).toBe(1013);

    // Access that stops answering ends the viewer within one check and its
    // deadline, rather than leaving it streaming unchecked.
    const viewer = new RecordingPeer("ui-stalled");
    await service.attach(ownerId, started.session.id, viewer, consumerOptions());
    repository.hangSessionReads = true;
    await waitFor(() => viewer.closed !== null, 12_000);
    expect(viewer.closed?.code).toBe(1013);
  }, 30_000);

  it("announces sessions whenever a Browser Session appears or changes state", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const announced: BrowserSessionId[][] = [];
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      connectTimeoutMs: 2_000,
      onSessionsChanged: (id) => announced.push([...id]),
      repository,
      signer: new BrowserAttachTicketSigner({
        keyId: "host-primary",
        privateKey: keys.privateKey,
      }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(async () => service.close());

    const started = await service.start({ fresh: true, ownerId });
    // The row appearing, then the Runtime reporting the session ready.
    expect(announced).toEqual([[started.session.id], [started.session.id]]);

    announced.length = 0;
    await service.stop(ownerId, started.session.id);

    expect(repository.session(started.session.id)?.state).toBe("closed");
    expect(announced).toEqual([[started.session.id], [started.session.id]]);
  });

  it("holds an early viewer until the Runtime publishes its authoritative snapshot", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      deferInitialSnapshot: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      connectTimeoutMs: 2_000,
      repository,
      signer: new BrowserAttachTicketSigner({
        keyId: "host-primary",
        privateKey: keys.privateKey,
      }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(async () => service.close());
    const starting = service.start({ fresh: true, ownerId });
    await waitFor(() => runtime.connectionCount() === 1);
    const record = (await repository.listBrowserSessions(ownerId)).find(
      (session) => session.state === "starting",
    );
    if (!record) throw new Error("Starting browser session was not recorded.");
    const peer = new RecordingPeer("ui-early");
    const attaching = service.attach(ownerId, record.id, peer, consumerOptions());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(peer.textFrames).toEqual([]);

    runtime.releaseInitialSnapshots();
    await expect(starting).resolves.toMatchObject({ session: { id: record.id, state: "ready" } });
    await expect(attaching).resolves.toBeDefined();
    expect(peer.text().map((message) => message.type)).toEqual(["browser.snapshot"]);
  });

  it.each(["event before snapshot", "missing targeted streaming"] as const)(
    "rejects a Runtime with %s",
    async (invalid) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(
        keys.publicKey,
        "host-primary",
        invalid === "event before snapshot"
          ? { beforeInitialSnapshot: [{ state: "closing", type: "browser.status" }] }
          : { targetedStreaming: false },
      );
      const ownerId = createId("user");

      const repository = new MemoryBrowserRepository(ownerId);
      const service = new BrowserService({
        ...nativeProfileOptions(),
        ...profileStateOptions,
        connectTimeoutMs: 2_000,
        repository,
        signer: new BrowserAttachTicketSigner({
          keyId: "host-primary",
          privateKey: keys.privateKey,
        }),
        targetResolver: runnerTarget({ url: runtime.url }),
      });
      cleanups.push(async () => service.close());

      await expect(service.start({ fresh: true, ownerId })).rejects.toMatchObject({
        code: "runner_offline",
      });
      expect(await repository.listBrowserSessions(ownerId)).toEqual([
        expect.objectContaining({ state: "failed" }),
      ]);
    },
  );

  it("rejects a Runtime snapshot whose dialog references an unknown surface", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      initialDialog: { message: "Continue?", surfaceId: "page-missing", type: "confirm" },
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      connectTimeoutMs: 2_000,
      repository,
      signer: new BrowserAttachTicketSigner({
        keyId: "host-primary",
        privateKey: keys.privateKey,
      }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(async () => service.close());

    await expect(service.start({ fresh: true, ownerId })).rejects.toMatchObject({
      code: "runner_offline",
    });
    expect(await repository.listBrowserSessions(ownerId)).toEqual([
      expect.objectContaining({ state: "failed" }),
    ]);
  });

  it("reconciles stale active rows and rejects unsupported navigation schemes", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Client account");
    const target = runnerTarget({ url: runtime.url });
    const stale = await repository.createBrowserSession({
      id: createBrowserSessionId(),
      origin: "person",
      placementKey: `runner:${target.runnerId}:runtime-1`,
      profileId: profile.id,
      runnerId: target.runnerId,
      runtimeId: "runtime-1",
    });
    const service = new BrowserService({
      personal: true,
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({
        keyId: "host-primary",
        privateKey: keys.privateKey,
      }),
      targetResolver: target,
    });
    cleanups.push(async () => service.close());

    await service.initialize();
    expect(repository.session(stale.id)?.state).toBe("failed");
    await expect(
      service.start({ fresh: true, initialUrl: "file:///etc/passwd", ownerId }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("deduplicates browser access only by Run call identity and returns one uniform result", async () => {
    const home = testRunner({});
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-v1", privateKey: keys.privateKey }),
    });
    const request = {
      callId: "browser-access-unit-request",

      ownerId,
      reason: "Sign in to the client portal",
      runId: createId("run"),
      suggestion: { kind: "new", suggestedName: "Client portal" } as const,
      threadId: createId("thread"),
    };

    const requested = await service.requestAccess(request);
    expect(requested).toEqual({
      kind: "browser.access",
      replayed: false,
      requestId: expect.stringMatching(/^req_/),
      status: "pending",
    });
    await expect(repository.requests.get(requested.requestId)).resolves.toMatchObject({
      id: requested.requestId,
      kind: "browser.access",
      status: "pending",
    });
    const duplicate = await service.requestAccess({
      ...request,
      reason: "This changed payload is still the same tool call",
      suggestion: { kind: "user_choice" },
    });
    expect(duplicate).toEqual({ ...requested, replayed: true });

    // There is deliberately no semantic or per-Workspace uniqueness. A new
    // tool call is a new Request even when it asks the same question.
    const distinct = await service.requestAccess({ ...request, callId: "browser-access-second" });
    expect(distinct).toMatchObject({
      kind: "browser.access",
      replayed: false,
      status: "pending",
    });
    expect(distinct.requestId).not.toBe(requested.requestId);

    const response = {
      kind: "external",
      value: {
        createProfile: { name: "Client portal", homeRunnerId: home.runnerId },
        decision: "fulfilled",
      },
    } as const;
    const resolved = await service.resolveRequest({
      requestId: requested.requestId,
      expectedRevision: "1",
      resolvedBy: ownerId,
      response,
    });

    expect(resolved.profile).toMatchObject({ name: "Client portal" });
    expect(resolved.request).toMatchObject({
      id: requested.requestId,
      response,
      status: "fulfilled",
    });
    await expect(repository.requests.get(requested.requestId)).resolves.toMatchObject({
      id: requested.requestId,
      response,
      status: "fulfilled",
    });
    await expect(service.requestAccess(request)).resolves.toEqual({
      ...requested,
      replayed: true,
      status: "fulfilled",
    });
    await expect(service.listAgentProfiles(ownerId)).resolves.toEqual([
      {
        id: resolved.profile?.id,
        name: "Client portal",
        home: null,
      },
    ]);
    await expect(
      service.resolveRequest({
        requestId: requested.requestId,
        expectedRevision: "1",
        resolvedBy: ownerId,
        response: { kind: "external", value: { decision: "declined" } },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("declines new-profile consent without creating a profile", async () => {
    const keys = generateKeyPairSync("ed25519"),
      ownerId = createId("user"),
      repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-v1", privateKey: keys.privateKey }),
    });
    const request = {
      callId: "browser-access-decline",
      ownerId,
      reason: "Sign in to the client portal",
      runId: createId("run"),
      suggestion: { kind: "new", suggestedName: "Client portal" } as const,
      threadId: createId("thread"),
    };
    const pending = await service.requestAccess(request);
    const response = { kind: "external", value: { decision: "declined" } } as const;
    expect(
      await service.resolveRequest({
        requestId: pending.requestId,
        expectedRevision: "1",
        resolvedBy: ownerId,
        response,
      }),
    ).toMatchObject({ profile: null, request: { response, status: "declined" } });
    await expect(service.listAgentProfiles(ownerId)).resolves.toEqual([]);
    await expect(service.requestAccess(request)).resolves.toEqual({
      ...pending,
      replayed: true,
      status: "declined",
    });
  });

  it("asks to create a profile and refuses redundant consent for an owned profile", async () => {
    const keys = generateKeyPairSync("ed25519"),
      ownerId = createId("user"),
      repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-v1", privateKey: keys.privateKey }),
    });
    const request = {
      callId: "browser-access-new",
      ownerId,
      reason: "Sign in to the client portal",
      runId: createId("run"),
      suggestion: { kind: "new", suggestedName: "Client portal" } as const,
      threadId: createId("thread"),
    };
    await expect(service.requestAccess(request)).resolves.toMatchObject({
      kind: "browser.access",
      status: "pending",
    });
    const owned = repository.addHostedProfile("Personal");
    await expect(
      service.requestAccess({
        ...request,
        callId: "owned",
        suggestion: { kind: "existing", profileId: owned.id },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      service.requestAccess({
        ...request,
        callId: "advisory",
        suggestion: { kind: "existing", profileId: createId("browserProfile") },
      }),
    ).resolves.toMatchObject({ kind: "browser.access", status: "pending" });
  });

  it("keeps a worst-case maximum browser catalog below the serialized bootstrap ceiling", async () => {
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");

    const repository = new MaximumBrowserCatalogRepository(ownerId, 128);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-v1", privateKey: keys.privateKey }),
    });

    const bootstrap = await service.workspaceBootstrap(ownerId);
    expect(bootstrap.profiles).toHaveLength(128);
    expect(bootstrap).not.toHaveProperty("sessions");
    expect(bootstrap).not.toHaveProperty("personalTabs");
    expect(Buffer.byteLength(JSON.stringify(bootstrap), "utf8")).toBeLessThanOrEqual(
      1 * 1_024 * 1_024,
    );
    expect(Buffer.byteLength(JSON.stringify(bootstrap), "utf8")).toBeGreaterThan(10 * 1_024);

    const overflow = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository: new MaximumBrowserCatalogRepository(ownerId, 129),
      signer: new BrowserAttachTicketSigner({ keyId: "host-v1", privateKey: keys.privateKey }),
    });
    await expect(overflow.workspaceBootstrap(ownerId)).rejects.toMatchObject({ code: "conflict" });
  });

  it("requires profile ownership before raw CDP reaches a Runtime", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Alex's Mac");
    const environmentId = createId("environment");
    const target = runnerTarget({
      environmentIds: [environmentId],
      label: "Alex's Mac",
      runtimeId: "browser-main",
      url: runtime.url,
    });
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: target,
    });
    cleanups.push(async () => service.close());
    const authority = { agentBindingId: "run:runner-test", ownerId };
    await expect(
      service.openAgentSession({
        ...authority,
        ownerId: createId("user"),
        environmentId,
        profileId: profile.id,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(runtime.connectionCount()).toBe(0);

    const visible = await service.start({ ownerId, profileId: profile.id });
    expect(visible.session.placement).toEqual({ kind: "runner", runnerId: target.runnerId });
    const opened = await service.openAgentSession({ ...authority, profileId: profile.id });
    expect(opened.session).toMatchObject({
      placement: { kind: "runner", runnerId: target.runnerId },
      profileId: profile.id,
      runtimeId: "browser-main",
    });
    expect(opened.session.id).not.toBe(visible.session.id);
    const cdp = await service.attachCdpForAgent(authority, () => undefined);
    const pending = cdp.request({ method: "Browser.getVersion" });
    const request = await runtime.nextCommand();
    expect(request).toMatchObject({
      command: { method: "Browser.getVersion" },
      type: "cdp.command",
    });
    if (typeof request.requestId !== "string") throw new Error("Missing CDP request ID");
    runtime.sendServer({
      requestId: request.requestId,
      result: { product: "Chrome/151" },
      type: "cdp.result",
    });
    await expect(pending).resolves.toEqual({ product: "Chrome/151" });
    await expect(
      service.closeAgentSession({ ...authority, sessionId: opened.session.id }),
    ).resolves.toBe(opened.session.id);
    await expect(attachedSessionIds(service, authority)).resolves.toEqual([]);
  });

  it("sends a browser session to the computer that runs its work location", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const environmentId = createId("environment");
    const bound = testRunner({ environmentIds: [environmentId] });
    const service = placementService({
      keys,
      ownerId,
      runners: [bound, testRunner({})],
      runtime,
    });

    const opened = await service.openAgentSession({
      agentBindingId: "run:bound-environment",
      environmentId,
      fresh: true,
      ownerId,
    });

    expect(opened.session.placement).toEqual({ kind: "runner", runnerId: bound.runnerId });
  });

  it("requires an explicit choice when two computers run the same work location", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const environmentId = createId("environment");
    const first = testRunner({ environmentIds: [environmentId] });
    const second = testRunner({ environmentIds: [environmentId] });
    const service = placementService({
      keys,
      ownerId,
      runners: [first, second],
      runtime,
    });

    await expect(
      service.openAgentSession({
        agentBindingId: "run:ambiguous-binding",
        environmentId,
        fresh: true,
        ownerId,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      // The refusal names the candidates, because the agent's only way out of
      // it is to call again with one of these computers.
      message:
        "Choose which connected computer should run this browser: " +
        `Computer ${first.runnerId} (computerId ${first.runnerId}), ` +
        `Computer ${second.runnerId} (computerId ${second.runnerId}).`,
    });
    expect(runtime.connectionCount()).toBe(0);
  });

  it("runs a browser session on the machine the agent named", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const runEnvironmentId = createId("environment");
    const here = testRunner({ environmentIds: [runEnvironmentId] });
    const there = testRunner({ environmentIds: [createId("environment")] });
    const service = placementService({
      keys,
      ownerId,
      runners: [here, there],
      runtime,
    });

    const opened = await service.openAgentSession({
      agentBindingId: "run:chosen-machine",
      chosenRunnerId: there.runnerId,
      environmentId: runEnvironmentId,
      fresh: true,
      ownerId,
    });
    expect(opened.session.placement).toEqual({ kind: "runner", runnerId: there.runnerId });

    // The same binding asking for the other machine is a different session,
    // not the one already attached.
    const back = await service.openAgentSession({
      agentBindingId: "run:chosen-machine",
      chosenRunnerId: here.runnerId,
      environmentId: runEnvironmentId,
      fresh: true,
      ownerId,
    });
    expect(back.session.placement).toEqual({ kind: "runner", runnerId: here.runnerId });
    expect(back.session.id).not.toBe(opened.session.id);
  });

  it("refuses a named machine that runs no connected browser", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const browserEnvironmentId = createId("environment");
    const withBrowser = testRunner({ environmentIds: [browserEnvironmentId] });
    const service = placementService({
      keys,
      ownerId,
      runners: [withBrowser],
      runtime,
    });

    await expect(
      service.openAgentSession({
        agentBindingId: "run:headless-machine",
        chosenRunnerId: createId("runner"),
        fresh: true,
        ownerId,
      }),
    ).rejects.toMatchObject({
      code: "bad_request",
      message:
        "That computer does not run a connected browser. These do: " +
        `Computer ${withBrowser.runnerId} (computerId ${withBrowser.runnerId}).`,
    });
    expect(runtime.connectionCount()).toBe(0);

    await expect(
      service.openAgentSession({
        agentBindingId: "run:headless-machine",
        chosenRunnerId: withBrowser.runnerId,
        ownerId,
        sessionId: createBrowserSessionId(),
      }),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: "An existing tab already belongs to a computer, so selecting it cannot choose one.",
    });
  });

  it("opens an agent Guest on the only reachable browser without an agents module", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const runner = testRunner({ agents: false });
    const service = placementService({ keys, ownerId, runtime, runners: [runner], personal: true });
    await expect(
      service.openAgentSession({
        agentBindingId: "run:guest",
        ownerId,
        fresh: true,
      }),
    ).resolves.toMatchObject({
      session: { placement: { kind: "runner", runnerId: runner.runnerId } },
    });
    expect(runtime.connectionCount()).toBe(1);
  });

  it("opens an agent Guest on a connected browser while the hosting computer is still away", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const main = testRunner({});
    const laptop = testRunner({ agents: false });
    const repository = new MemoryBrowserRepository(ownerId);
    repository.mainRunnerId = main.runnerId;
    const service = placementService({
      keys,
      ownerId,
      repository,
      runtime,
      runners: [laptop],
      personal: true,
      awaitsBrowsers: true,
    });
    await expect(
      service.openAgentSession({ agentBindingId: "run:guest", ownerId, fresh: true }),
    ).resolves.toMatchObject({
      session: { placement: { kind: "runner", runnerId: laptop.runnerId } },
    });
  });

  it.each(["person", "agent"] as const)(
    "opens a homed profile on a browser-only device for a %s",
    async (caller) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
      });
      const ownerId = createId("user");

      const environmentId = createId("environment");
      const home = testRunner({ agents: false });
      const agent = testRunner({ environmentIds: [environmentId] });
      const repository = new MemoryBrowserRepository(ownerId);
      const profile = repository.addHostedProfile("Work", home.runnerId);

      const service = placementService({
        keys,
        ownerId,

        repository,
        runtime,
        runners: [home, agent],
      });
      const opened =
        caller === "agent"
          ? await service.openAgentSession({
              agentBindingId: "run:home",
              ownerId,

              profileId: profile.id,
              chosenRunnerId: agent.runnerId,
            })
          : await service.openTab(ownerId, {
              type: "browser.tab.open",
              identity: { kind: "profile", profileId: profile.id },
              idempotencyKey: "home",
              placement: { kind: "runner", runnerId: agent.runnerId },
            });
      expect(opened.session.placement).toEqual({ kind: "runner", runnerId: home.runnerId });
      if (caller === "agent") {
        const attachment = await service.attachCdpForAgent(
          { agentBindingId: "run:home", ownerId },
          () => undefined,
        );
        for (const method of ["Opensteer.fillLogin", "Opensteer.fillCard"]) {
          await expect(
            withTimeout(
              attachment.request({ method, parameters: { loginRef: "ref", cardRef: "ref" } }),
              1_000,
              { timeoutError: () => new Error("A fill without a vault was not refused") },
            ),
          ).resolves.toEqual({ status: "unavailable", reason: "no-passwords-in-this-browser" });
        }
        attachment.close();
      }
    },
  );

  it("names an offline profile home without falling back to a connected browser", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const home = testRunner({});
    const other = testRunner({});
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Work", home.runnerId);

    const service = placementService({
      keys,
      ownerId,

      repository,
      runtime,
      runners: [other],
    });
    const refusal = {
      reason: "browser-profile-home-unavailable",
      message: expect.stringContaining(`Computer ${home.runnerId}`),
      details: { runnerId: home.runnerId, name: `Computer ${home.runnerId}` },
    };
    await expect(
      service.openAgentSession({
        agentBindingId: "run:offline",
        ownerId,

        profileId: profile.id,
      }),
    ).rejects.toMatchObject(refusal);
    await expect(
      service.openTab(ownerId, {
        type: "browser.tab.open",
        identity: { kind: "profile", profileId: profile.id },
        idempotencyKey: "offline",
      }),
    ).rejects.toMatchObject(refusal);
    expect(runtime.connectionCount()).toBe(0);
  });

  it("uses Personal Main for a person's Guest unless they choose an eligible browser device", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const main = testRunner({});
    const phone = testRunner({ agents: false });
    const repository = new MemoryBrowserRepository(ownerId);
    repository.mainRunnerId = main.runnerId;
    const runners = [main, phone];
    const service = placementService({
      keys,
      ownerId,

      runtime,
      repository,
      runners,
      personal: true,
    });
    const open = (idempotencyKey: string, runnerId?: RunnerId) =>
      service.openTab(ownerId, {
        type: "browser.tab.open",
        identity: { kind: "guest" },
        idempotencyKey,
        ...(runnerId ? { placement: { kind: "runner" as const, runnerId } } : {}),
      });
    expect((await open("main-guest")).session.placement).toEqual({
      kind: "runner",
      runnerId: main.runnerId,
    });
    expect((await open("phone-guest", phone.runnerId)).session.placement).toEqual({
      kind: "runner",
      runnerId: phone.runnerId,
    });
    const openAgent = () =>
      service.openAgentSession({
        agentBindingId: "run:personal-guest",
        ownerId,
        fresh: true,
      });
    expect((await openAgent()).session.placement).toEqual({
      kind: "runner",
      runnerId: main.runnerId,
    });
    runners.splice(0, 1);
    await expect(open("offline-main")).rejects.toMatchObject({
      reason: "browser-placement-unavailable",
    });
    expect((await openAgent()).session.placement).toEqual({
      kind: "runner",
      runnerId: phone.runnerId,
    });
    expect(runtime.connectionCount()).toBe(4);
  });

  it("falls back to the only connected computer and refuses to guess between many", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const only = testRunner({ environmentIds: [createId("environment")] });

    const sole = placementService({
      keys,
      ownerId,
      runners: [only],
      runtime,
    });
    await expect(sole.start({ fresh: true, ownerId })).resolves.toMatchObject({
      session: { placement: { kind: "runner", runnerId: only.runnerId } },
    });
    // An environment nothing is bound to falls through to the same single
    // computer rather than failing: one machine is never ambiguous.
    await expect(
      sole.openAgentSession({
        agentBindingId: "run:unbound-environment",
        environmentId: createId("environment"),
        fresh: true,
        ownerId,
      }),
    ).resolves.toMatchObject({
      session: { placement: { kind: "runner", runnerId: only.runnerId } },
    });

    const conflict = placementService({
      keys,
      ownerId,
      runners: [only, testRunner({})],
      runtime,
    });
    await expect(conflict.start({ fresh: true, ownerId })).rejects.toMatchObject({
      code: "conflict",
    });

    const unavailable = placementService({
      keys,
      ownerId,
      runners: [],
      runtime,
    });
    await expect(unavailable.start({ fresh: true, ownerId })).rejects.toMatchObject({
      code: "runner_offline",
    });
  });

  it("does not route a chosen incompatible browser to another computer", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const outdatedEnvironmentId = createId("environment");
    const reason = "Update the Browser Runtime on this computer; snapshot version 2 is required.";
    const outdated = testRunner({
      environmentIds: [outdatedEnvironmentId],
      unavailableReason: reason,
    });
    const current = testRunner({ environmentIds: [createId("environment")] });
    const service = placementService({
      keys,
      ownerId,
      runners: [outdated, current],
      runtime,
    });
    await service.initialize();

    expect((await service.workspaceBootstrap(ownerId)).placements).toEqual([
      expect.objectContaining({
        available: false,
        runnerId: outdated.runnerId,
        unavailableReason: reason,
      }),
      expect.objectContaining({ available: true, runnerId: current.runnerId }),
    ]);
    await expect(
      service.openAgentSession({
        agentBindingId: "run:outdated",
        environmentId: outdatedEnvironmentId,
        fresh: true,
        ownerId,
      }),
    ).rejects.toMatchObject({ code: "runner_offline", message: reason });
    await expect(
      service.start({
        fresh: true,
        ownerId,
        placement: { kind: "runner", runnerId: outdated.runnerId },
      }),
    ).rejects.toMatchObject({ code: "runner_offline", message: reason });
    expect(runtime.connectionCount()).toBe(0);
  });

  it("keeps established session and profile placement ahead of explicit environments", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const environmentId = createId("environment");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Established profile");

    const established = testRunner({});
    const bound = testRunner({ environmentIds: [environmentId] });
    const service = placementService({
      keys,
      ownerId,
      repository,
      runners: [established, bound],
      runtime,
    });

    const initial = await service.start({
      ownerId,
      placement: { kind: "runner", runnerId: established.runnerId },
      profileId: profile.id,
    });
    const reused = await service.start({
      ownerId,

      profileId: profile.id,
      reuseExisting: true,
      placement: { kind: "runner", runnerId: bound.runnerId },
    });
    expect(reused.session.id).toBe(initial.session.id);
    const profileOpen = await service.openAgentSession({
      agentBindingId: "run:profile-affinity",
      chosenRunnerId: bound.runnerId,
      environmentId,
      ownerId,
      profileId: profile.id,
    });
    expect(profileOpen.session.placement).toEqual({
      kind: "runner",
      runnerId: established.runnerId,
    });

    const existing = await service.start({
      fresh: true,
      ownerId,
      placement: { kind: "runner", runnerId: established.runnerId },
    });
    const reattached = await service.openAgentSession({
      agentBindingId: "run:session-affinity",
      environmentId,
      ownerId,
      sessionId: existing.session.id,
    });
    expect(reattached.session).toMatchObject({
      id: existing.session.id,
      placement: { kind: "runner", runnerId: established.runnerId },
    });
  });

  it("never reuses a person session on a different profile", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const granted = repository.addHostedProfile("Granted");
    const userOnly = repository.addHostedProfile("User only");
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(async () => service.close());
    await service.start({ ownerId, profileId: userOnly.id });

    const agent = await service.openAgentSession({
      agentBindingId: "run:isolation-test",
      ownerId,
      profileId: granted.id,
    });
    expect(agent.session).toMatchObject({ profileId: granted.id });
    expect(agent.session.id).not.toBe(
      (await repository.findActiveBrowserSessionForPerson(ownerId))?.id,
    );
    expect(runtime.connectionCount()).toBe(2);
  });

  it("stops a deleted profile's sessions, tells the owner's devices and never starts it again", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Shopping");
    const onProfilesChanged = vi.fn();
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      onProfilesChanged,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(async () => service.close());
    const { session } = await service.start({ ownerId, profileId: profile.id });

    await service.deleteProfile({ ownerId, profileId: profile.id });

    expect(repository.session(session.id)?.state).toBe("closed");
    expect(onProfilesChanged).toHaveBeenCalledWith(ownerId);
    await expect(service.start({ ownerId, profileId: profile.id })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("refreshes open tasks' browser usage as soon as a profile delete commits", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = repository.addHostedProfile("Work");
    const order: string[] = [];
    const deleteBrowserProfile = repository.deleteBrowserProfile.bind(repository);
    vi.spyOn(repository, "deleteBrowserProfile").mockImplementation(async (input) => {
      const result = await deleteBrowserProfile(input);
      order.push("committed");
      return result;
    });
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      onProfileArchived: () => order.push("refreshed"),
      onProfilesChanged: () => order.push("profiles changed"),
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: runnerTarget({ url: runtime.url }),
    });
    cleanups.push(async () => service.close());

    await service.deleteProfile({ ownerId, profileId: profile.id });
    expect(order).toEqual(["committed", "refreshed", "profiles changed"]);

    // A refused delete commits nothing, so nothing rereads.
    await expect(
      service.deleteProfile({ ownerId: createId("user"), profileId: profile.id }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(order).toEqual(["committed", "refreshed", "profiles changed"]);
  });

  it("opens a fresh agent session with no profile, no grant, and no lease", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, repository, runtime });

    const authority = { agentBindingId: "run:fresh", ownerId };
    await expect(service.listAgentProfiles(ownerId)).resolves.toEqual([]);
    const opened = await service.openAgentSession({ ...authority, fresh: true });
    expect(opened).toMatchObject({
      session: { attached: true, profileId: null, profileName: null },
      wasExisting: false,
    });
    expect(runtime.lastClaims()?.identity).toEqual({ kind: "fresh" });
    expect(JSON.stringify(runtime.lastClaims())).not.toContain("profileLeaseToken");
    expect(repository.session(opened.session.id)).toMatchObject({ profileId: null });

    await expect(service.listAgentSessions(authority)).resolves.toEqual([
      expect.objectContaining({ id: opened.session.id, profileName: null }),
    ]);
    // Opening is always explicit: a second fresh open is a second session, and
    // the Run holds both.
    const second = await service.openAgentSession({ ...authority, fresh: true });
    expect(second).toMatchObject({ session: { attached: true }, wasExisting: false });
    expect(second.session.id).not.toBe(opened.session.id);
    await expect(attachedSessionIds(service, authority)).resolves.toEqual(
      expect.arrayContaining([opened.session.id, second.session.id]),
    );
    expect(runtime.connectionCount()).toBe(2);
    const profile = repository.addHostedProfile("Client portal");
    const backed = await service.openAgentSession({ ...authority, profileId: profile.id });
    expect(backed.session.id).not.toBe(opened.session.id);
    expect(backed.session.profileId).toBe(profile.id);
  });

  it("requires exactly one identity when an agent opens a Browser Session", async () => {
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-v1", privateKey: keys.privateKey }),
    });
    const authority = { agentBindingId: "run:identity", ownerId };
    const profileId = repository.addHostedProfile("Client portal").id;
    for (const identity of [
      {},
      { fresh: true as const, profileId },
      { fresh: true as const, sessionId: createBrowserSessionId() },
      { profileId, sessionId: createBrowserSessionId() },
    ]) {
      await expect(service.openAgentSession({ ...authority, ...identity })).rejects.toMatchObject({
        code: "bad_request",
      });
    }
  });

  it("shares a personal session across its owner's tasks and refuses another owner", async () => {
    const keys = generateKeyPairSync("ed25519"),
      runtime = await startFakeRuntime(keys.publicKey, "host-primary", { targetedStreaming: true }),
      ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId),
      service = freshService({ keys, repository, runtime });
    const opened = await service.openAgentSession({
      agentBindingId: "run:owner",
      fresh: true,
      ownerId,
    });
    const otherOwner = createId("user");
    await expect(
      service.openAgentSession({
        agentBindingId: "run:foreign",
        ownerId: otherOwner,
        sessionId: opened.session.id,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      service.listAgentSessions({ agentBindingId: "run:foreign", ownerId: otherOwner }),
    ).resolves.toEqual([]);
    await expect(
      service.openAgentSession({
        agentBindingId: "run:another-task",
        ownerId,
        sessionId: opened.session.id,
      }),
    ).resolves.toMatchObject({ session: { id: opened.session.id, profileName: null } });
    await expect(
      service.listAgentSessions({ agentBindingId: "run:another-task", ownerId }),
    ).resolves.toEqual([expect.objectContaining({ id: opened.session.id, profileName: null })]);
  });

  it("keeps a person session's identity immutable across reuse", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");

    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({ keys, repository, runtime });
    const profile = repository.addHostedProfile("Client portal");

    const fresh = await service.start({ fresh: true, ownerId });
    expect(fresh.session.profileId).toBeNull();
    await expect(
      service.start({ fresh: true, ownerId, reuseExisting: true }),
    ).resolves.toMatchObject({
      session: { id: fresh.session.id },
      wasExisting: true,
    });
    await expect(
      service.start({ ownerId, profileId: profile.id, reuseExisting: true }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "This browser is using a signed-out browser session.",
    });

    await service.stop(ownerId, fresh.session.id);
    const backed = await service.start({ ownerId, profileId: profile.id });
    expect(backed.session.profileId).toBe(profile.id);
    await expect(
      service.start({ fresh: true, ownerId, reuseExisting: true }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "This browser is using a browser profile.",
    });
  });
});

it("serializes an agent attachment with Browser-off and fences it before the off turn returns", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const entered = Promise.withResolvers<RunnerId>();
  const release = Promise.withResolvers<void>();
  let hold = true;
  let off = false;
  const service = freshService({
    keys,
    runtime,
    repository: new MemoryBrowserRepository(ownerId),
    requireAgentAccess: async (runnerId) => {
      if (hold) {
        hold = false;
        entered.resolve(runnerId);
        await withTimeout(release.promise, 2000, {
          timeoutError: () => new Error("agent admission was not released"),
        });
      }
      if (off)
        throw new DeviceAccessRefusal(
          "device-access-off",
          DeviceIdSchema.parse(runnerId),
          "browser",
        );
    },
  });
  const person = await service.start({ fresh: true, ownerId });
  let closed = false;
  const attaching = service.attachCdpForAgent(
    { ownerId, sessionId: person.session.id, agentBindingId: "device-fence" },
    () => {},
    () => {
      closed = true;
    },
  );
  const runnerId = await withTimeout(entered.promise, 2000, {
    timeoutError: () => new Error("agent admission never read access"),
  });
  const switchingOff = service.withRunnerAdmission(runnerId, async () => {
    off = true;
    await service.disableAgentAccess(runnerId);
  });
  release.resolve();
  const attachment = await attaching;
  await switchingOff;
  expect(closed).toBe(true);
  await expect(attachment.dispatch({ method: "Target.getTargets" })).rejects.toThrow(
    "attachment has ended",
  );
  await expect(
    service.closeAgentSession({
      ownerId,
      sessionId: person.session.id,
      agentBindingId: "device-fence",
    }),
  ).rejects.toMatchObject({ reason: "device-access-off" });
  expect((await service.start({ fresh: true, ownerId })).session.state).toBe("ready");
});

function freshService(options: {
  readonly runnerId?: RunnerId;
  readonly mobileViewport?: 1 | undefined;
  readonly requireAgentAccess?: (runnerId: RunnerId) => Promise<void>;
  readonly surfaceState?: boolean | undefined;
  readonly tabRestoreVersion?: boolean;
  readonly tabPreview?: boolean;
  readonly history?: BrowserHistoryStore;
  readonly navigationAttribution?: boolean;
  readonly onHistoryChanged?: (ownerId: UserId, profileId: BrowserProfileId) => void;
  readonly onError?: (error: unknown) => void;
  readonly passkeysEnabled?: boolean;
  readonly passkeys?: boolean;
  readonly personFill?: PersonFillVersion | undefined;
  readonly personal?: boolean;
  readonly sharedControl?: boolean;
  readonly connectionCommands?: boolean;
  readonly editing?: boolean | 1 | 2 | undefined;
  readonly clipboard?: boolean | undefined;
  readonly actorMetadataTimeoutMs?: number;
  readonly activityClock?: Clock;
  readonly keys: { readonly privateKey: KeyObject };
  readonly repository: MemoryBrowserRepository;
  readonly runtime: { readonly url: URL };
  readonly tabs?: TabStore;
  readonly tabStills?: TabStills;
}): BrowserService {
  const media: MediaHub = new MediaHub(mediaRouter((): BrowserService => service));
  const service = new BrowserService({
    media,
    ...(options.tabStills ? { tabStills: options.tabStills } : {}),
    ...(options.requireAgentAccess ? { requireAgentAccess: options.requireAgentAccess } : {}),
    ...(options.tabs
      ? {
          tabs: options.tabs,
          tabPlaces: { write: async () => false, notice: () => {} },
        }
      : {}),
    ...nativeProfileOptions(),
    passkeys: options.passkeysEnabled === true,
    personal: options.personal === true,
    ...profileStateOptions,
    ...(options.history ? { history: options.history } : {}),
    ...(options.onHistoryChanged ? { onHistoryChanged: options.onHistoryChanged } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
    connectTimeoutMs: 2_000,
    ...(options.activityClock ? { activityClock: options.activityClock } : {}),
    ...(options.actorMetadataTimeoutMs === undefined
      ? {}
      : {
          actorMetadataTimeoutMs: options.actorMetadataTimeoutMs,
        }),
    repository: options.repository,
    signer: new BrowserAttachTicketSigner({
      keyId: "host-primary",
      privateKey: options.keys.privateKey,
    }),
    targetResolver: runnerTarget({
      url: options.runtime.url,
      ...(options.runnerId ? { runnerId: options.runnerId } : {}),
      surfaceState: options.surfaceState,
      mobileViewport: options.mobileViewport,
      tabRestoreVersion: options.tabRestoreVersion ?? false,
      ...(options.tabPreview ? { tabPreview: true } : {}),
      navigationAttributionVersion: options.navigationAttribution ?? options.history !== undefined,
      sharedControl: options.sharedControl ?? true,
      passkeys: options.passkeys === true,
      personFill: options.personFill,
      editing: options.editing,
      clipboard: options.clipboard,
      connectionCommands: options.connectionCommands === true,
    }),
  });
  cleanups.push(async () => service.close());
  return service;
}

interface TestBrowserRunner {
  readonly agents?: boolean;
  readonly environmentIds: readonly EnvironmentId[];
  readonly runnerId: RunnerId;
  readonly runtimeId: string;
  readonly unavailableReason?: string;
}

/** One enrolled computer offering a browser, bound to the work locations it runs. */
function testRunner(input: {
  readonly agents?: boolean;
  readonly environmentIds?: readonly EnvironmentId[];
  readonly unavailableReason?: string;
}): TestBrowserRunner {
  const runnerId = createId("runner");
  eligibleRunners.set(runnerId, `Computer ${runnerId}`);
  return {
    agents: input.agents ?? true,
    environmentIds: [...(input.environmentIds ?? [])],
    runnerId,
    runtimeId: `browser-${runnerId}`,
    ...(input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
  };
}

function placementService(options: {
  readonly personal?: boolean;
  /** Admission waits that never settle: an open that waits on an absent computer hangs. */
  readonly awaitsBrowsers?: boolean;
  readonly keys: { readonly privateKey: KeyObject };
  readonly ownerId: UserId;
  readonly repository?: MemoryBrowserRepository;
  readonly runners: readonly TestBrowserRunner[];
  readonly runtime: { readonly url: URL };
}): BrowserService {
  // Every Runner here shares one fake runtime socket: placement is what these
  // tests are about, not what happens after the browser answers.
  const relay = runnerTarget({ url: options.runtime.url });
  const targetResolver: BrowserRuntimeTargetResolver = {
    ...(options.awaitsBrowsers ? { waitForTarget: () => new Promise<void>(() => undefined) } : {}),
    placements: () =>
      options.runners.map((runner) => ({
        agents: runner.agents === true,
        available: runner.unavailableReason === undefined,
        environmentIds: [...runner.environmentIds],
        kind: "runner" as const,
        label: `Computer ${runner.runnerId}`,
        runnerId: runner.runnerId,
        runtimeId: runner.runtimeId,
        ...(runner.unavailableReason ? { unavailableReason: runner.unavailableReason } : {}),
      })),
    resolve: (placement) => {
      const runner = options.runners.find((candidate) => candidate.runnerId === placement.runnerId);
      if (!runner) return undefined;
      if (runner.unavailableReason) {
        throw new OpensteerError({
          code: "runner_offline",
          message: runner.unavailableReason,
        });
      }
      return {
        localProfileStorage: fixtureStorage,
        cdpBoundary: true,
        sharedControl: true,
        connect: (ticket) => relayConnection(relay).connect(ticket),
        placementKey: `runner:${runner.runnerId}:${runner.runtimeId}`,
        runtimeId: runner.runtimeId,
      };
    },
  };
  const service = new BrowserService({
    ...nativeProfileOptions(),
    ...profileStateOptions,
    personal: options.personal === true,
    repository: options.repository ?? new MemoryBrowserRepository(options.ownerId),
    signer: new BrowserAttachTicketSigner({
      keyId: "host-primary",
      privateKey: options.keys.privateKey,
    }),
    targetResolver,
  });
  cleanups.push(async () => service.close());
  return service;
}

function relayConnection(
  relay: BrowserRuntimeTargetResolver & { readonly runnerId: RunnerId },
): BrowserRuntimeTarget {
  const target = relay.resolve({ kind: "runner", runnerId: relay.runnerId });
  if (!target) throw new Error("The test relay must resolve its own placement");
  return target;
}

function consumerOptions() {
  return {
    authSessionId: createId("authSession"),
    mode: "control" as const,
    signedIn: async () => true,
  };
}

class RecordingPeer implements BrowserConsumerPeer {
  readonly binaryFrames: Buffer[] = [];
  readonly id: string;
  readonly textFrames: string[] = [];
  closed: { code: number; reason: string } | null = null;

  constructor(id: string) {
    this.id = id;
  }

  close(code: number, reason: string): void {
    this.closed = { code, reason };
  }

  isOpen(): boolean {
    return this.closed === null;
  }

  async send(data: Buffer | string, binary: boolean): Promise<void> {
    if (binary) this.binaryFrames.push(Buffer.from(data));
    else this.textFrames.push(String(data));
  }

  text(): Array<{ type: string }> {
    return this.textFrames.map((frame) => JSON.parse(frame) as { type: string });
  }
}

async function attachedSessionIds(
  service: BrowserService,
  authority: {
    readonly agentBindingId: string;
    readonly ownerId: UserId;
  },
): Promise<readonly BrowserSessionId[]> {
  return (await service.listAgentSessions(authority))
    .filter((session) => session.attached)
    .map((session) => session.id);
}

class MemoryBrowserRepository implements BrowserSessionRepository {
  async requireSelfDeviceId(runnerId: RunnerId) {
    return DeviceIdSchema.parse(runnerId);
  }
  async requireDeviceSelfRunnerId(deviceId: DeviceId) {
    return RunnerIdSchema.parse(deviceId);
  }

  async resolveResourceAccess(): ReturnType<
    NonNullable<BrowserSessionRepository["resolveResourceAccess"]>
  > {
    return {
      execution: {
        mode: "full-access" as const,
        actor: "native" as const,
        agentConnection: null,
        threadId: null,
        runId: null,
        taskMode: null,
        runMode: null,
        ownerUserId: createId("user"),
        subject: { kind: "person" as const },
      },
      grantAccess: "read-write" as const,
      access: "read-write" as const,
      runAccess: "read-write" as const,
    };
  }
  mainRunnerId: RunnerId | undefined;
  rememberedPlacement: RunnerId | null = null;
  async listEligibleBrowserRunners(): ReturnType<
    BrowserSessionRepository["listEligibleBrowserRunners"]
  > {
    return [...eligibleRunners].map(([id, name]) => ({
      id,
      name,
      kind: id === this.mainRunnerId ? ("main" as const) : ("local" as const),
      ownerKind: "user" as const,
      ownerUserId: null,
      allowedModules: ["browser" as const],
    }));
  }
  readonly tabOpens = new Map<string, import("@opensteer/protocol").BrowserTabOpenBinding>();

  async getBrowserTabOpen(ownerId: UserId, key: string) {
    return this.tabOpens.get(`${ownerId}:${key}`) ?? null;
  }
  async bindBrowserTabOpen(input: {
    binding: import("@opensteer/protocol").BrowserTabOpenBinding;
  }) {
    this.tabOpens.set(
      `${input.binding.callerUserId}:${input.binding.idempotencyKey}`,
      input.binding,
    );
  }
  async settleBrowserTabOpen(binding: import("@opensteer/protocol").BrowserTabOpenBinding) {
    const key = binding.callerUserId + ":" + binding.idempotencyKey;
    const current = this.tabOpens.get(key);
    if (
      current?.outcome.kind === "pending" &&
      current.requestFingerprint === binding.requestFingerprint
    )
      this.tabOpens.set(key, binding);
    return this.tabOpens.get(key) ?? null;
  }
  async rememberedBrowserPlacement() {
    return this.rememberedPlacement;
  }
  async browserSessionOpenerForBinding() {
    return null;
  }

  async listBrowserSessionViewers(): Promise<{ userIds: UserId[] } | null> {
    return null;
  }
  async resolvePlaceActors() {
    return [];
  }
  async listBrowserPlaceHoldings() {
    return [];
  }
  /** Durable uses by session, conversation or binding, and page; the value is the page last seen. */
  readonly uses = new Map<string, BrowserUsePage | null>();

  /** Each session's tasks and agents, most recently joined first. */
  readonly #members = new Map<BrowserSessionId, WorkOwner[]>();

  async recordBrowserSessionUse(input: {
    readonly sessionId: BrowserSessionId;
    readonly owner: WorkOwner;
    readonly tabId?: string | null;
    readonly page?: BrowserUsePage | null;
  }): Promise<readonly BrowserUsageCredit[]> {
    return this.#credit(input.sessionId, input.owner, "person", input.tabId ?? null, input.page);
  }

  async recordRunTabPlace(): Promise<boolean> {
    return false;
  }

  async recordAgentBrowserUse(input: {
    readonly agentBindingId: string;
    readonly sessionId: BrowserSessionId;
    readonly tabId: string | null;
    readonly page: BrowserUsePage | null;
  }): Promise<readonly BrowserUsageCredit[]> {
    // An agent's own work is its connection's; this repository names a Run's task after its
    // binding.
    const work = parseAgentWorkBinding(input.agentBindingId);
    const owner: WorkOwner = work
      ? { kind: "agent", connectionId: work.connectionId }
      : { kind: "task", threadId: `thr_${input.agentBindingId}` as ThreadId };
    return this.#credit(input.sessionId, owner, input.agentBindingId, input.tabId, input.page);
  }

  async listBrowserSessionThreads(input: {
    readonly sessionIds: readonly BrowserSessionId[];
  }): Promise<ReadonlyMap<BrowserSessionId, readonly ThreadId[]>> {
    return new Map(
      input.sessionIds.flatMap((sessionId) => {
        const members = this.#members.get(sessionId);
        return members
          ? [
              [
                sessionId,
                members.flatMap((member) => (member.kind === "task" ? [member.threadId] : [])),
              ] as const,
            ]
          : [];
      }),
    );
  }

  #credit(
    sessionId: BrowserSessionId,
    owner: WorkOwner,
    usedBy: string,
    tabId: string | null,
    page: BrowserUsePage | null | undefined,
  ): readonly BrowserUsageCredit[] {
    const members = this.#members.get(sessionId) ?? [];
    const joined = !members.some((member) => sameOwner(member, owner));
    if (joined) this.#members.set(sessionId, [owner, ...members]);
    const key = `${sessionId}|${workOwnerKey(owner)}|${usedBy}|${tabId ?? ""}`;
    const created = !this.uses.has(key);
    this.uses.set(key, page ?? this.uses.get(key) ?? null);
    return joined || created ? [{ joined, owner }] : [];
  }
  readonly #requestCallIds = new Map<string, RequestId>();
  readonly #requests = new Map<RequestId, Request>();
  /** Keyed by binding and session; insertion order is attachment recency. */
  readonly #attachments = new Map<
    string,
    {
      readonly agentBindingId: string;
      readonly ownerId: UserId;
      readonly sessionId: BrowserSessionId;
    }
  >();

  readonly #ownerId: UserId;

  readonly #profiles = new Map<BrowserProfileId, BrowserProfileRecord>();
  readonly #deletedProfiles = new Set<BrowserProfileId>();
  readonly #sessions = new Map<BrowserSessionId, BrowserSessionRecord>();

  constructor(ownerId: UserId) {
    this.#ownerId = ownerId;
  }

  readonly requests: BrowserSessionRepository["requests"] = {
    findByCallIdentity: async (input) => {
      const existingId = this.#requestCallIds.get(`${input.originatingRunId}\0${input.callId}`);
      return existingId ? (this.#requests.get(existingId) ?? null) : null;
    },
    create: async (input) => {
      const callIdentity = `${input.originatingRunId}\0${input.callId}`;
      const existingId = this.#requestCallIds.get(callIdentity);
      if (existingId) {
        return {
          events: [],
          replayed: true,
          request: this.#requests.get(existingId)!,
        };
      }
      const request: Request = {
        callId: input.callId,
        cancellationReason: null,
        createdAt: new Date().toISOString(),
        id: createId("request"),
        kind: input.kind,
        mode: input.mode,
        originatingOccurrenceId: input.originatingOccurrenceId ?? null,
        originatingRunId: input.originatingRunId ?? null,
        originatingThreadId: input.originatingThreadId,

        payload: input.payload,
        presentation: input.presentation,
        requestedBy: input.requestedBy,
        requiredActor: input.requiredActor,
        resolvedAt: null,
        resolvedBy: null,
        response: null,
        status: "pending",
      };
      this.#requestCallIds.set(callIdentity, request.id);
      this.#requests.set(request.id, request);
      return {
        events: [this.#requestEvent(request)],
        replayed: false,
        request,
      };
    },
    get: async (id) => this.#requests.get(id) ?? null,
    resolveBrowserRequest: async (input) => {
      const pending = this.#requests.get(input.requestId);
      if (
        !pending ||
        pending.status !== "pending" ||
        pending.requestedBy !== input.resolvedBy ||
        input.response.kind !== "external" ||
        pending.kind !== "browser.access"
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "Browser Request is no longer pending",
        });
      }
      const value = input.response.value as
        | {
            readonly createProfile?: { readonly name: string };
            readonly decision?: string;
            readonly name?: string;
            readonly profileId?: string;
          }
        | undefined;
      const fulfilled = value?.decision === "fulfilled";
      let profile: BrowserProfileRecord | null = null;
      if (fulfilled && pending.kind === "browser.access") {
        if (value.createProfile) {
          profile = {
            id: createId("browserProfile"),
            name: value.createProfile.name,
            ownerId: input.resolvedBy,
          };
        } else if (value.profileId) {
          profile =
            this.#profiles.get(value.profileId as BrowserProfileId)?.ownerId === input.resolvedBy
              ? (this.#profiles.get(value.profileId as BrowserProfileId) ?? null)
              : null;
        }
        if (!profile) {
          throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
        }
      }
      const request: Request = {
        ...pending,
        cancellationReason: null,
        resolvedAt: new Date().toISOString(),
        resolvedBy: input.resolvedBy,
        response: input.response,
        status: fulfilled ? "fulfilled" : "declined",
      };

      // Everything above is prepared and validated before this synchronous
      // commit boundary, mirroring the production database transaction.
      if (profile && !this.#profiles.has(profile.id)) this.#profiles.set(profile.id, profile);

      this.#requests.set(request.id, request);
      return {
        events: [this.#requestEvent(request)],
        profile,
        request,
      };
    },
  };

  addHostedProfile(name: string, homeRunnerId?: RunnerId): BrowserProfileRecord {
    const profile = {
      id: createId("browserProfile"),
      name,
      ownerId: this.#ownerId,
      ...(homeRunnerId ? { homeRunnerId } : {}),
    };
    this.#profiles.set(profile.id, profile);
    return profile;
  }

  async createBrowserProfile(input: {
    readonly name: string;
    readonly ownerId: UserId;
  }): Promise<BrowserProfileRecord> {
    const profile: BrowserProfileRecord = {
      id: createId("browserProfile"),
      name: input.name,
      ownerId: input.ownerId,
    };
    this.#profiles.set(profile.id, profile);
    return profile;
  }

  #requestEvent(request: Request): AgentEvent {
    // This repository keeps only the Requests of Runs, each asked in its task.
    const threadId = request.originatingThreadId;
    if (!threadId) throw new Error("A Run's Request is asked in its task.");
    const envelope = {
      createdAt: request.createdAt,
      environmentId: createId("environment"),
      eventId: createId("event"),
      runId: request.originatingRunId,
      sequence: SequenceSchema.parse("1"),
      threadId,
    };
    if (request.status === "pending") {
      return {
        ...envelope,
        data: { request },
        type: "request.opened",
      };
    }
    if (request.status === "cancelled") {
      return {
        ...envelope,
        data: { reason: request.cancellationReason, requestId: request.id },
        type: "request.cancelled",
      };
    }
    return {
      ...envelope,
      data: { request },
      type: "request.resolved",
    };
  }

  async listActiveBrowserSessionsForAgent(input: { readonly ownerId: UserId }) {
    return [...this.#sessions.values()]
      .filter((session) => input.ownerId === this.#ownerId && !terminal(session.state))
      .map((session) => ({
        ...session,
        activeAttachmentCount: [...this.#attachments.values()].filter(
          (attachment) => attachment.sessionId === session.id,
        ).length,
      }));
  }

  async listAttachedRunIdsForBrowserSessions(sessionIds: readonly BrowserSessionId[]) {
    const attached = new Map<BrowserSessionId, RunId[]>();
    for (const attachment of this.#attachments.values()) {
      if (
        !sessionIds.includes(attachment.sessionId) ||
        !attachment.agentBindingId.startsWith("run:")
      )
        continue;
      const runId = RunIdSchema.safeParse(attachment.agentBindingId.slice(4));
      if (!runId.success) continue;
      const ids = attached.get(attachment.sessionId) ?? [];
      if (!ids.includes(runId.data)) ids.push(runId.data);
      attached.set(attachment.sessionId, ids);
    }
    return attached;
  }

  async createBrowserSession(input: {
    readonly id: BrowserSessionId;
    readonly placementKey: string;
    readonly runnerId: RunnerId;
    readonly origin: "agent" | "trigger" | "person";
    readonly opener?: BrowserSessionRecord["opener"];
    readonly profileId: BrowserProfileId | null;
    readonly runtimeId: string;
  }): Promise<BrowserSessionRecord> {
    const now = new Date();
    const record: BrowserSessionRecord = {
      createdAt: now,
      id: input.id,
      opener: input.opener ?? null,
      origin: input.origin,
      placementKey: input.placementKey,
      profileId: input.profileId,
      runnerId: input.runnerId,
      runtimeId: input.runtimeId,
      state: "starting",
      updatedAt: now,
    };
    this.#sessions.set(record.id, record);
    return record;
  }

  async countBrowserSessionAttachments(sessionId: BrowserSessionId): Promise<number> {
    return [...this.#attachments.values()].filter(
      (attachment) => attachment.sessionId === sessionId,
    ).length;
  }

  async attachBrowserSession(input: {
    readonly agentBindingId: string;
    readonly ownerId: UserId;
    readonly sessionId: BrowserSessionId;
  }): Promise<boolean> {
    const key = `${input.agentBindingId}\u0000${input.sessionId}`;
    const created = !this.#attachments.has(key);
    this.#attachments.delete(key);
    this.#attachments.set(key, {
      agentBindingId: input.agentBindingId,
      ownerId: input.ownerId,
      sessionId: input.sessionId,
    });
    return created;
  }

  async detachBrowserSessionAttachments(
    agentBindingId: string,
  ): Promise<readonly BrowserSessionId[]> {
    const detached: BrowserSessionId[] = [];
    for (const [key, attachment] of this.#attachments) {
      if (attachment.agentBindingId !== agentBindingId) continue;
      this.#attachments.delete(key);
      detached.push(attachment.sessionId);
    }
    return detached;
  }

  async failActiveBrowserSessions(placementKey?: string): Promise<{
    readonly events: readonly AgentEvent[];
    readonly failed: number;
  }> {
    let count = 0;
    if (placementKey === undefined)
      for (const [key, binding] of this.tabOpens)
        if (binding.outcome.kind === "pending")
          this.tabOpens.set(key, {
            ...binding,
            outcome: { kind: "failed", reason: "interrupted" },
          });
    const events: AgentEvent[] = [];
    for (const session of this.#sessions.values()) {
      if ((placementKey && session.placementKey !== placementKey) || terminal(session.state))
        continue;
      this.#sessions.set(session.id, { ...session, state: "failed", updatedAt: new Date() });

      for (const [bindingId, attachment] of this.#attachments) {
        if (attachment.sessionId === session.id) this.#attachments.delete(bindingId);
      }
      count += 1;
    }
    return { events, failed: count };
  }

  async findActiveBrowserSessionForPerson(ownerId: UserId): Promise<BrowserSessionRecord | null> {
    return ownerId === this.#ownerId
      ? ([...this.#sessions.values()].find(
          (session) => session.origin === "person" && !terminal(session.state),
        ) ?? null)
      : null;
  }

  async listActiveBrowserSessionsForAgentBinding(
    agentBindingId: string,
  ): Promise<readonly BrowserSessionRecord[]> {
    return [...this.#attachments.values()]
      .filter((attachment) => attachment.agentBindingId === agentBindingId)
      .reverse()
      .flatMap((attachment) => {
        const session = this.#sessions.get(attachment.sessionId);
        return session && !terminal(session.state) ? [session] : [];
      });
  }

  async findBrowserSessionHoldingProfilePlacement(
    profileId: BrowserProfileId,
  ): Promise<BrowserSessionRecord | null> {
    return (
      [...this.#sessions.values()]
        .filter((session) => session.profileId === profileId && !terminal(session.state))
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())[0] ?? null
    );
  }

  async ensureEngineSignInProfile(): Promise<never> {
    throw new Error("Unexpected engine sign-in");
  }

  async seedPersonalBrowserProfile(): Promise<never> {
    throw new Error("Unexpected profile seeding");
  }

  async getStoredBrowserProfile(profileId: BrowserProfileId, ownerId: UserId) {
    return this.getBrowserProfile(profileId, ownerId);
  }

  async getBrowserProfile(
    profileId: BrowserProfileId,
    ownerId: UserId,
  ): Promise<BrowserProfileRecord | null> {
    const profile = this.#profiles.get(profileId);
    return profile?.ownerId === ownerId && !this.#deletedProfiles.has(profileId) ? profile : null;
  }

  async renameBrowserProfile(input: {
    readonly name: string;
    readonly ownerId: UserId;
    readonly profileId: BrowserProfileId;
  }): Promise<BrowserProfileRecord> {
    const profile = await this.getBrowserProfile(input.profileId, input.ownerId);
    if (!profile)
      throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
    const renamed = { ...profile, name: input.name };
    this.#profiles.set(renamed.id, renamed);
    return renamed;
  }

  /** The archived row stays, as the database keeps it; active-session queries exclude archived profiles. */
  async deleteBrowserProfile(input: {
    readonly ownerId: UserId;
    readonly profileId: BrowserProfileId;
  }) {
    if (this.#profiles.get(input.profileId)?.ownerId !== input.ownerId) {
      throw new OpensteerError({ code: "not_found", message: "Browser profile not found" });
    }
    this.#deletedProfiles.add(input.profileId);

    const sessions = [...this.#sessions.values()].filter(
      (session) => session.profileId === input.profileId && !terminal(session.state),
    );
    return {
      sessionIds: sessions.map((session) => session.id),
      sessions,
    };
  }

  /** Session reads that never answer, as a stalled database's would not. */
  hangSessionReads = false;

  async getBrowserSessionForOwner(
    sessionId: BrowserSessionId,
    ownerId: UserId,
  ): Promise<BrowserSessionRecord | null> {
    if (this.hangSessionReads) return await new Promise<never>(() => undefined);
    const session = this.#sessions.get(sessionId);
    if (!session) return null;
    return this.#ownsSession(session, ownerId) ? session : null;
  }

  /** Pages named by their tab alone are the tab store's own test. */
  async includedPageSession(page: { readonly sessionId: BrowserSessionId }, ownerId: UserId) {
    return this.getBrowserSessionForOwner(page.sessionId, ownerId);
  }

  async ownedPageTabs(): Promise<ReadonlySet<string>> {
    return new Set();
  }

  /** Fresh sessions belong to the personal owner; archived profiles' sessions are excluded as in Postgres. */
  #ownsSession(session: BrowserSessionRecord, ownerId: UserId): boolean {
    if (session.profileId === null) return ownerId === this.#ownerId;
    return (
      this.#profiles.get(session.profileId)?.ownerId === ownerId &&
      !this.#deletedProfiles.has(session.profileId)
    );
  }

  async listBrowserProfiles(ownerId: UserId): Promise<readonly BrowserProfileRecord[]> {
    return [...this.#profiles.values()].filter(
      (profile) => profile.ownerId === ownerId && !this.#deletedProfiles.has(profile.id),
    );
  }

  async listBrowserSessions(ownerId: UserId): Promise<readonly BrowserSessionRecord[]> {
    return [...this.#sessions.values()].filter((session) => this.#ownsSession(session, ownerId));
  }

  session(sessionId: BrowserSessionId): BrowserSessionRecord | undefined {
    return this.#sessions.get(sessionId);
  }

  async closeUnpooledBrowserSession(input: {
    readonly from?: readonly HostedBrowserSessionState[];
    readonly sessionId: BrowserSessionId;
  }) {
    return this.transitionBrowserSession({ ...input, state: "closed" });
  }

  async transitionBrowserSession(input: {
    readonly from?: readonly HostedBrowserSessionState[];
    readonly sessionId: BrowserSessionId;
    readonly state: HostedBrowserSessionState;
  }): Promise<{
    readonly events: readonly AgentEvent[];
    readonly session: BrowserSessionRecord;
  }> {
    const current = this.#sessions.get(input.sessionId);
    if (!current) throw new Error("not found");
    if (input.from && !input.from.includes(current.state)) {
      if (current.state === input.state) {
        return {
          events: [],
          session: current,
        };
      }
      throw new Error("invalid transition");
    }
    const next = { ...current, state: input.state, updatedAt: new Date() };
    this.#sessions.set(input.sessionId, next);
    if (terminal(input.state)) {
      for (const [bindingId, attachment] of this.#attachments) {
        if (attachment.sessionId === input.sessionId) this.#attachments.delete(bindingId);
      }
    }
    return {
      events: [],
      session: next,
    };
  }
}

/** The runtime's next command after a viewer's input cancels: its release on close, or a re-target. */
async function nextAfterCancels(runtime: {
  nextCommand(): Promise<Record<string, unknown>>;
}): Promise<Record<string, unknown>> {
  for (;;) {
    const command = await runtime.nextCommand();
    if (command.type !== "input.cancel") return command;
  }
}

async function startFakeRuntime(
  publicKey: CryptoKeyLike,
  keyId: string,
  options: {
    readonly core?: { runtime: BrowserRuntime; verifier: FakeTicketVerifier; sink: FakeSink };
    readonly beforeInitialSnapshot?: readonly Record<string, unknown>[];
    readonly deferInitialSnapshot?: boolean;
    readonly initialTabCount?: number;
    readonly initialDialog?: Record<string, unknown> | null;
    readonly targetedStreaming?: boolean;
    readonly navigationAttribution?: boolean;
    readonly navigation?: boolean;
    readonly editing?: boolean | 1 | 2 | undefined;
    readonly clipboard?: boolean | undefined;
    /** The snapshot offers reply budgets and command cancellation, as the shipped runtime does. */
    readonly cdpReplyBudget?: boolean;
    /** The snapshot offers scoped script attachments, as the shipped runtime does. */
    readonly scriptAttachments?: boolean;
  } = {},
): Promise<{
  connectionCount(): number;
  lastClaims(): ReturnType<typeof BrowserAttachTicketClaimsSchema.parse> | undefined;
  nextCommand(): Promise<Record<string, unknown>>;
  receivedCommands(): readonly Record<string, unknown>[];
  releaseInitialSnapshots(): void;
  sendServer(message: Record<string, unknown>): void;
  publishTabs(input: {
    surfaces: readonly (Partial<Omit<BrowserSurface, "id" | "openerId">> & {
      id?: string;
      openerId?: string | null;
    })[];
    inventoryRevision?: number;
    closed?: readonly string[];
  }): void;
  url: URL;
}> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Unexpected fake Runtime address.");
  const commands: Array<Record<string, unknown>> = [];
  const receivedCommands: Array<Record<string, unknown>> = [];
  const waiters: Array<(command: Record<string, unknown>) => void> = [];
  let initialTabCount = options.initialTabCount;
  const streams = new Map<
    WebSocket,
    {
      publisher: KeyedStreamPublisher<
        BrowserTabRecord,
        {
          activeId: import("@opensteer/protocol").BrowserSurfaceId | null;
          inventoryRevision: number;
        }
      >;
      rows: Map<string, BrowserTabRecord>;
      meta: {
        activeId: import("@opensteer/protocol").BrowserSurfaceId | null;
        inventoryRevision: number;
      };
    }
  >();
  const publishTabs = (
    socket: WebSocket,
    input: {
      surfaces: readonly (Partial<Omit<BrowserSurface, "id" | "openerId">> & {
        id?: string;
        openerId?: string | null;
      })[];
      inventoryRevision?: number;
      closed?: readonly string[];
    },
  ) => {
    let stream = streams.get(socket);
    if (!stream) {
      const rows = new Map<string, BrowserTabRecord>();
      const meta = {
        activeId: null as import("@opensteer/protocol").BrowserSurfaceId | null,
        inventoryRevision: 1,
      };
      stream = {
        rows,
        meta,
        publisher: new KeyedStreamPublisher({
          ids: () => rows.keys(),
          read: (id) => rows.get(id),
          meta: () => ({ ...meta }),
          targetBytes: 64 * 1024,
          envelopeBytes: 64,
        }),
      };
      streams.set(socket, stream);
    }
    for (const id of stream.rows.keys())
      if (!input.surfaces.some((row) => row.id === id)) {
        stream.rows.delete(id);
        stream.publisher.mark(id);
      }
    for (const [order, surface] of input.surfaces.entries()) {
      if (!surface.id) throw new Error("Missing fake tab id.");
      const previous = stream.rows.get(surface.id);
      const icon = surface.favicon
        ? createHash("sha256").update(surface.favicon).digest("base64url")
        : null;
      if (icon)
        socket.send(
          JSON.stringify({ type: "browser.tab.icon", key: icon, favicon: surface.favicon }),
        );
      stream.rows.set(
        surface.id,
        BrowserTabRecordSchema.parse({
          state: "live",
          url: "about:blank",
          openerId: null,
          documentId: "document-1",
          geometryRevision: 0,
          loading: false,
          navigationFailed: false,
          canGoBack: false,
          canGoForward: false,
          sizedByAgent: false,
          ...previous,
          ...Object.fromEntries(
            Object.entries(surface).filter(([key]) => key !== "active" && key !== "favicon"),
          ),
          order: surface.order ?? order,
          title: (surface.title ?? "").slice(0, 256),
          icon: icon ?? (previous && previous.url === surface.url ? previous.icon : null),
        }),
      );
      stream.publisher.mark(surface.id);
    }
    const active = input.surfaces.find((row) => row.active)?.id ?? input.surfaces[0]?.id;
    stream.meta.activeId = active ? BrowserSurfaceIdSchema.parse(active) : null;
    stream.meta.inventoryRevision = input.inventoryRevision ?? stream.meta.inventoryRevision;
    stream.publisher.markMeta();
    let frame = stream.publisher.next();
    if (!frame) {
      stream.publisher.reset();
      frame = stream.publisher.next();
    }
    for (; frame; frame = stream.publisher.next()) {
      socket.send(
        JSON.stringify({
          type: "browser.tabs",
          stream:
            frame.op === "end" && initialTabCount !== undefined
              ? { ...frame, count: initialTabCount }
              : frame,
        }),
      );
      if (frame.op === "end") initialTabCount = undefined;
      stream.publisher.settled(frame, true);
    }
  };
  const sockets = new Set<WebSocket>();
  const pendingInitialSnapshots: Array<() => void> = [];
  let connections = 0;
  let latestClaims: ReturnType<typeof BrowserAttachTicketClaimsSchema.parse> | undefined;
  server.on("connection", (socket, request) => {
    connections += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith("Bearer ")) {
      socket.close(1008, "missing ticket");
      return;
    }
    const claims = verifyTicket(authorization.slice(7), publicKey, keyId);
    latestClaims = claims;
    if (options.core) {
      const { runtime, verifier, sink } = options.core;
      verifier.claims = { ...claims, initialSurfaceId: BrowserSurfaceIdSchema.parse("page-1") };
      sink.sendServerImplementation = async (message) => {
        socket.send(JSON.stringify(message));
      };
      const attached = runtime.attach(authorization.slice(7), sink);
      let tail = Promise.resolve();
      socket.on("message", (raw, isBinary) => {
        if (isBinary) return;
        const command = JSON.parse(raw.toString()) as Record<string, unknown>;
        tail = tail.then(async () => {
          await (await attached).handle(raw.toString());
          receivedCommands.push(command);
        });
        void tail.catch(() => socket.close(1011, "Test runtime command failed"));
      });
      socket.once("close", () => {
        void attached.then((a) => a.close());
      });
      void attached.catch(() => socket.close(1011, "Test runtime attach failed"));
      return;
    }
    if (claims.initialNavigation?.url) {
      const navigation = {
        type: "cdp.command",
        requestId: randomUUID(),
        ...(claims.initialNavigation.navigationId
          ? { navigationId: claims.initialNavigation.navigationId }
          : {}),
        command: { method: "Page.navigate", parameters: { url: claims.initialNavigation.url } },
      };
      const waiting = waiters.shift();
      if (waiting) waiting(navigation);
      else commands.push(navigation);
    }
    for (const message of options.beforeInitialSnapshot ?? []) {
      socket.send(JSON.stringify(message));
    }
    const sendInitialSnapshot = () => {
      socket.send(
        JSON.stringify({
          access: claims.access,
          dialog: options.initialDialog ?? null,
          sessionId: claims.sessionId,
          state: "ready",
          type: "browser.snapshot",
          ...(claims.navigationAttributionVersion === 1 && options.navigationAttribution !== false
            ? { navigationAttributionVersion: 1 }
            : {}),
          ...(claims.surfaceState === 1 ? { surfaceState: 1 } : {}),
          ...(claims.personFillVersion ? { personFillVersion: claims.personFillVersion } : {}),
          ...(options.targetedStreaming !== false ? { targetedStreamingVersion: 1 } : {}),
          ...(options.cdpReplyBudget ? { cdpReplyBudget: 1, scriptCancellation: 1 } : {}),
          ...(options.scriptAttachments
            ? { cdpReplyBudget: 1, scriptAttachments: 1, scriptCancellation: 1 }
            : {}),
          ...(options.editing && claims.editingVersion
            ? {
                editingVersion: claims.editingVersion,
                ...(claims.editingVersion === 2 ? { clipboard: options.clipboard ?? true } : {}),
              }
            : {}),
        }),
      );
      publishTabs(socket, {
        surfaces: [
          {
            active: true,
            id: BrowserSurfaceIdSchema.parse("page-1"),
            title: "Example",
            url: "about:blank",
          },
        ],
      });
    };
    if (options.deferInitialSnapshot) pendingInitialSnapshots.push(sendInitialSnapshot);
    else sendInitialSnapshot();
    socket.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const command = JSON.parse(raw.toString()) as Record<string, unknown>;
      receivedCommands.push(command);
      const waiter = waiters.shift();
      if (waiter) waiter(command);
      else commands.push(command);
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.terminate();
        server.close(() => resolve());
      }),
  );
  return {
    connectionCount: () => connections,
    lastClaims: () => latestClaims,
    receivedCommands: () => receivedCommands,
    nextCommand: () => {
      const command = commands.shift();
      return command
        ? Promise.resolve(command)
        : new Promise<Record<string, unknown>>((resolve, reject) => {
            const accept = (message: Record<string, unknown>) => {
              clearTimeout(timer);
              resolve(message);
            };
            const timer = setTimeout(() => {
              const index = waiters.indexOf(accept);
              if (index >= 0) waiters.splice(index, 1);
              reject(
                new Error(
                  "The fake browser runtime did not receive the expected command within 3 seconds.",
                ),
              );
            }, 3_000);
            waiters.push(accept);
          });
    },
    releaseInitialSnapshots: () => {
      for (const send of pendingInitialSnapshots.splice(0)) send();
    },
    publishTabs: (input) => {
      for (const socket of sockets) publishTabs(socket, input);
    },
    sendServer: (message) => {
      if (message.type === "browser.editing") message = { geometryRevision: 0, ...message };
      for (const socket of sockets) socket.send(JSON.stringify(message));
    },
    url: new URL(`http://127.0.0.1:${address.port}`),
  };
}

type CryptoKeyLike = Parameters<typeof verify>[2];

function verifyTicket(
  token: string,
  publicKey: CryptoKeyLike,
  keyId: string,
): ReturnType<typeof BrowserAttachTicketClaimsSchema.parse> {
  const [headerSegment, payloadSegment, signatureSegment] = token.split(".");
  if (!headerSegment || !payloadSegment || !signatureSegment) throw new Error("invalid ticket");
  const header = JSON.parse(Buffer.from(headerSegment, "base64url").toString()) as {
    kid?: unknown;
  };
  if (header.kid !== keyId) throw new Error("unknown ticket key");
  if (
    !verify(
      null,
      Buffer.from(`${headerSegment}.${payloadSegment}`, "ascii"),
      publicKey,
      Buffer.from(signatureSegment, "base64url"),
    )
  ) {
    throw new Error("invalid ticket signature");
  }
  return BrowserAttachTicketClaimsSchema.parse(
    JSON.parse(Buffer.from(payloadSegment, "base64url").toString()),
  );
}

/** A frame of `surfaceId` carrying a real picture, as a runtime sends one. */
class MaximumBrowserCatalogRepository extends MemoryBrowserRepository {
  readonly #profileCount: number;
  readonly #ownerId: UserId;
  readonly #profileId: BrowserProfileId;

  constructor(ownerId: UserId, profileCount: number) {
    super(ownerId);
    this.#profileCount = profileCount;
    this.#ownerId = ownerId;
    this.#profileId = this.addHostedProfile("Default browser").id;
  }

  override async listBrowserProfiles(ownerId: UserId) {
    if (ownerId !== this.#ownerId) return [];
    return Array.from({ length: this.#profileCount }, (_, index) => ({
      id: index === 0 ? this.#profileId : createId("browserProfile"),
      name: `Profile ${index}`.padEnd(120, "p"),
      ownerId,
      revision: Number.MAX_SAFE_INTEGER,
    }));
  }

  override async listBrowserSessionThreads(input: {
    readonly sessionIds: readonly BrowserSessionId[];
  }): Promise<ReadonlyMap<BrowserSessionId, readonly ThreadId[]>> {
    return new Map(
      input.sessionIds.map((sessionId) => [
        sessionId,
        Array.from({ length: browserSessionMaxThreads }, () => createId("thread")),
      ]),
    );
  }

  override async listBrowserSessions(ownerId: UserId) {
    if (ownerId !== this.#ownerId) return [];
    return Array.from({ length: 100 }, (_, index) => ({
      createdAt: new Date(10_000 + index),
      id: createBrowserSessionId(),
      origin: "person" as const,
      placementKey: `runner:catalog-${index}`,
      profileId: this.#profileId,
      runnerId: createId("runner"),
      runtimeId: `runtime-${index}`.padEnd(255, "r"),
      state: "closed" as const,
      updatedAt: new Date(20_000 + index),
    }));
  }
}

function terminal(state: HostedBrowserSessionState): boolean {
  return state === "closed" || state === "failed";
}

async function waitFor(assertion: () => boolean, timeoutMs = 2_000): Promise<void> {
  await vi.waitFor(
    () => expect(assertion(), "The expected browser event never arrived.").toBe(true),
    { timeout: timeoutMs },
  );
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

it.each([
  [undefined, false],
  [undefined, true],
  ["1", false],
  ["1", true],
] as const)(
  "negotiates passkeys only with a capable runtime and enabled Host (flag=%s, advertised=%s)",
  async (flag, advertised) => {
    vi.stubEnv("OPENSTEER_PASSKEYS", flag);
    const enabled = flag === "1" && advertised;
    try {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
      });
      const ownerId = createId("user");
      const repository = new MemoryBrowserRepository(ownerId);
      const service = freshService({
        keys,
        runtime,
        repository,
        passkeys: advertised,
        passkeysEnabled: flag === "1",
      });
      const opened = await service.openAgentSession({
        ownerId,

        agentBindingId: "passkey-compat",
        fresh: true,
      });
      expect(runtime.lastClaims()?.passkeys).toBe(enabled ? 1 : undefined);
      if (!enabled)
        BrowserAttachTicketClaimsSchema.parse(JSON.parse(JSON.stringify(runtime.lastClaims())));
      const old = new RecordingPeer("old-viewer"),
        modern = new RecordingPeer("modern-viewer");
      const baseline = await service.attach(ownerId, opened.session.id, old, consumerOptions());
      const opted = await service.attach(ownerId, opened.session.id, modern, {
        ...consumerOptions(),
        passkeys: "native",
      });
      expect(old.text()[0]).not.toHaveProperty("passkeys");
      await baseline.handle(
        Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
        false,
      );
      await runtime.nextCommand();
      if (enabled) {
        expect(modern.text()[0]).toMatchObject({ passkeys: "native" });
        await opted.handle(
          Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
          false,
        );
        const request = {
          type: "passkey.ceremony",
          ceremonyId: randomUUID(),
          surfaceId: "page-1",
          documentId: "document",
          op: "get",
          origin: "https://login.example.test",
          rpId: "example.test",
          options: {
            challenge: "AQID",
            allowCredentials: [],
            userVerification: "preferred",
            extensions: {},
          },
          clientDataJSON: "AQID",
          cause: "unknown",
          deadline: Date.now() + 10_000,
        };
        runtime.sendServer(request);
        await waitFor(() =>
          modern.text().some((message) => message.type === "browser.passkey.offer"),
        );
        expect(
          old
            .text()
            .some(
              (message) =>
                message.type.startsWith("browser.passkey.") || message.type === "passkey.ceremony",
            ),
        ).toBe(false);
        const offer = BrowserPasskeyOfferSchema.parse(
          modern.text().find((message) => message.type === "browser.passkey.offer"),
        );
        if (offer.type !== "browser.passkey.offer") throw new Error("Missing offer");
        await opted.handle(
          Buffer.from(JSON.stringify({ type: "passkey.claim", requestId: offer.requestId })),
          false,
        );
        await waitFor(() =>
          modern.text().some((message) => message.type === "browser.passkey.request"),
        );
        await opted.handle(
          Buffer.from(
            JSON.stringify({
              type: "passkey.respond",
              requestId: offer.requestId,
              outcome: { kind: "refused", error: "NotAllowedError" },
            }),
          ),
          false,
        );
      } else expect(modern.text()[0]).not.toHaveProperty("passkeys");
      opted.close();
      baseline.close();
      for (const frame of old.text()) BrowserServerMessageSchema.parse(frame);
      if (!enabled) {
        expect(runtime.receivedCommands().length).toBeGreaterThan(0);
        for (const frame of runtime.receivedCommands()) BrowserClientMessageSchema.parse(frame);
        for (const frame of modern.text()) BrowserServerMessageSchema.parse(frame);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it("runs the next control socket command after a passkey authorization deadline", async () => {
  vi.stubEnv("OPENSTEER_PASSKEYS", "1");
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  const service = freshService({
    keys,
    runtime,
    repository,
    passkeys: true,
    passkeysEnabled: true,
  });
  const opened = await service.openAgentSession({
    ownerId,

    agentBindingId: "passkey-deadline",
    fresh: true,
  });
  const peer = new RecordingPeer("passkey-deadline");
  let reads = 0;
  const attachment = await service.attach(ownerId, opened.session.id, peer, {
    ...consumerOptions(),
    passkeys: "native",
    signedIn: async () => (++reads === 1 ? true : new Promise(() => {})),
  });
  try {
    const snapshot = BrowserServerMessageSchema.parse(peer.text()[0]);
    if (snapshot.type !== "browser.snapshot") throw new Error("Missing snapshot");
    await attachment.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
      false,
    );
    await runtime.nextCommand();
    runtime.sendServer({
      type: "passkey.ceremony",
      ceremonyId: randomUUID(),
      surfaceId: "page-1",
      documentId: "document",
      op: "get",
      origin: "https://login.example.test",
      rpId: "example.test",
      options: {
        challenge: "AQID",
        allowCredentials: [],
        userVerification: "preferred",
        extensions: {},
      },
      clientDataJSON: "AQID",
      cause: { person: snapshot.passkeyConsumerToken },
      deadline: Date.now() + 1000,
    });
    await waitFor(() => peer.text().some((message) => message.type === "browser.passkey.request"));
    const request = BrowserServerMessageSchema.parse(
      peer.text().find((message) => message.type === "browser.passkey.request"),
    );
    if (request.type !== "browser.passkey.request") throw new Error("Missing request");
    // The server awaits each handle call before reading the next socket command.
    const queued = attachment
      .handle(
        Buffer.from(
          JSON.stringify({
            type: "passkey.respond",
            requestId: request.requestId,
            outcome: {
              kind: "asserted",
              credentialId: "AQID",
              clientDataJSON: "BAUG",
              authenticatorData: "BwgJ",
              signature: "CgsM",
              userHandle: null,
              authenticatorAttachment: "platform",
            },
          }),
        ),
        false,
      )
      .then(() =>
        attachment.handle(
          Buffer.from(JSON.stringify({ type: "navigation.reload", surfaceId: "page-1" })),
          false,
        ),
      );
    await queued;
    expect(await runtime.nextCommand()).toMatchObject({
      type: "passkey.result",
      outcome: { kind: "refused", error: "NotAllowedError" },
    });
    expect(await runtime.nextCommand()).toMatchObject({
      type: "navigation.reload",
      surfaceId: "page-1",
    });
  } finally {
    attachment.close();
  }
});

it("attributes browser input to the login that opened each control socket", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const service = freshService({ keys, runtime, repository: new MemoryBrowserRepository(ownerId) });
  const { session } = await service.start({ ownerId, fresh: true });
  const mark = vi.spyOn(service.media, "markViewerInput");
  const first = consumerOptions();
  const second = consumerOptions();
  const local = await service.attach(ownerId, session.id, new RecordingPeer("local"), first);
  const remote = await service.attach(ownerId, session.id, new RecordingPeer("remote"), second);
  const input = Buffer.from(
    JSON.stringify({
      type: "input.key",
      surfaceId: "page-1",
      action: "down",
      key: "a",
      code: "KeyA",
      modifiers: [],
    }),
  );
  try {
    await local.handle(input, false);
    await remote.handle(input, false);
    expect(mark.mock.calls).toEqual([
      [ownerId, session.id, "page-1", first.authSessionId],
      [ownerId, session.id, "page-1", second.authSessionId],
    ]);
  } finally {
    local.close();
    remote.close();
    mark.mockRestore();
  }
});

it("coalesces only adjacent compatible viewer input while the runtime socket is writing", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const service = freshService({ keys, runtime, repository: new MemoryBrowserRepository(ownerId) });
  const opened = await service.start({ ownerId, fresh: true });
  const viewer = await service.attach(
    ownerId,
    opened.session.id,
    new RecordingPeer("moves"),
    consumerOptions(),
  );
  const send = (message: object) => viewer.handle(Buffer.from(JSON.stringify(message)), false);
  const sent: Record<string, unknown>[] = [];
  const release = Promise.withResolvers<void>();
  const original = WebSocket.prototype.send;
  const spy = vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (
    this: WebSocket,
    ...args
  ) {
    const data = args[0];
    if (typeof data === "string" && JSON.parse(data).type.startsWith("input.")) {
      const command = JSON.parse(data);
      BrowserClientMessageSchema.parse(command);
      sent.push(command);
      const callback = args.at(-1);
      if (typeof callback === "function") {
        if (sent.length === 1) void release.promise.then(() => callback());
        else callback();
      }
      return;
    }
    return Reflect.apply(original, this, args);
  });
  try {
    const at = {
      surfaceId: "page-1",
      x: 0.1,
      y: 0.2,
      viewportHeight: 720,
      viewportWidth: 1280,
      inputSequenceStart: 99,
      inputGeneration: 20,
      inputSequence: 999,
    };
    const move = { ...at, type: "input.pointer", button: "none", action: "move", buttons: 0 };
    const wheel = { ...at, type: "input.wheel", deltaX: 1.5, deltaY: 2 };
    await send(move);
    await send({ ...move, x: 0.2 });
    await send({ ...move, x: 0.9, y: 0.8, cursorSequence: 9 });
    const queued = [
      { ...move, buttons: 1 },
      { ...move, action: "down", button: "left" },
      { ...move, action: "up", button: "left" },
      wheel,
      { ...wheel, deltaX: 2, deltaY: 3 },
      { ...wheel, modifiers: ["shift"] },
      { ...wheel, deltaX: -1.5 },
      {
        type: "input.key",
        surfaceId: "page-1",
        action: "down",
        key: "a",
        code: "KeyA",
        modifiers: [],
      },
      { ...wheel, deltaX: 0, deltaY: 20 },
      { ...wheel, deltaX: 1, deltaY: 20 },
      { ...wheel, deltaX: -1, deltaY: 20 },
      move,
      { type: "input.cancel", surfaceId: "page-1", ended: true },
      move,
      { ...move, surfaceId: "page-2" },
    ].map(send);
    expect(sent).toHaveLength(1);
    release.resolve();
    await Promise.all(queued);
    await vi.waitFor(() => expect(sent).toHaveLength(14));
    expect(sent.map((m) => m.inputSequence)).toEqual([
      1, 3, 4, 5, 6, 8, 9, 10, 11, 14, 15, 16, 17, 18,
    ]);
    expect(sent[0]).not.toHaveProperty("inputSequenceStart");
    expect(sent[1]).toMatchObject({
      inputSequenceStart: 2,
      x: 0.9,
      y: 0.8,
      cursorSequence: 9,
      targeted: true,
    });
    expect(sent[5]).toMatchObject({ inputSequenceStart: 7, deltaX: 3.5, deltaY: 5 });
    expect(sent[9]).toMatchObject({ inputSequenceStart: 12, deltaX: 0, deltaY: 60 });
    expect(sent[11]).toMatchObject({ type: "input.cancel", inputGeneration: 0 });
    expect(sent[11]).not.toHaveProperty("ended");
    expect(sent[12]).toMatchObject({ inputGeneration: 1, surfaceId: "page-1" });
    expect(sent[13]).toMatchObject({ inputGeneration: 1, surfaceId: "page-2" });
  } finally {
    release.resolve();
    spy.mockRestore();
    viewer.close();
  }
});

it("delivers cursor hints only to their controller and refuses Watch cursor resets", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const service = freshService({
    keys,
    runtime,
    repository: new MemoryBrowserRepository(ownerId),
  });
  const opened = await service.openAgentSession({
    ownerId,

    agentBindingId: "cursor-hints",
    fresh: true,
  });
  const first = new RecordingPeer("cursor-first"),
    second = new RecordingPeer("cursor-second"),
    watch = new RecordingPeer("cursor-watch");
  const controller = await service.attach(ownerId, opened.session.id, first, consumerOptions());
  const other = await service.attach(ownerId, opened.session.id, second, consumerOptions());
  const watching = await service.attach(ownerId, opened.session.id, watch, {
    ...consumerOptions(),
    mode: "watch",
  });
  try {
    await controller.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
      false,
    );
    expect(await runtime.nextCommand()).toMatchObject({
      type: "stream.subscribe",
      surfaceId: "page-1",
    });
    await controller.handle(
      Buffer.from(
        JSON.stringify({
          type: "input.pointer",
          surfaceId: "page-1",
          action: "move",
          button: "none",
          x: 0.5,
          y: 0.5,
          viewportWidth: 1280,
          viewportHeight: 720,
          cursorSequence: 3,
        }),
      ),
      false,
    );
    const command = await runtime.nextCommand();
    runtime.sendServer({
      type: "browser.cursor",
      surfaceId: "page-1",
      consumerToken: command.producerId,
      cursorSequence: 3,
      documentId: "doc",
      geometryRevision: 0,
      captureRevision: 0,
      cursor: "pointer",
    });
    await vi.waitFor(
      () => expect(first.text().some((message) => message.type === "browser.cursor")).toBe(true),
      { timeout: 1000 },
    );
    expect(second.text().some((message) => message.type === "browser.cursor")).toBe(false);
    expect(watch.text().some((message) => message.type === "browser.cursor")).toBe(false);
    const before = runtime.receivedCommands().length;
    await expect(
      watching.handle(
        Buffer.from(JSON.stringify({ type: "cursor.reset", surfaceId: "page-1" })),
        false,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(runtime.receivedCommands()).toHaveLength(before);
  } finally {
    controller.close();
    other.close();
    watching.close();
  }
});

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
] as const)(
  "negotiates autofill only for Personal with an advertising runtime (personal=%s, advertised=%s)",
  async (personal, personFill) => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const service = freshService({
      keys,
      runtime,
      repository: new MemoryBrowserRepository(ownerId),
      personal,
      personFill: personFill ? 1 : undefined,
    });
    const opened = await service.openAgentSession({
      ownerId,

      agentBindingId: "autofill",
      fresh: true,
    });
    expect(runtime.lastClaims()?.personFillVersion).toBe(personal && personFill ? 1 : undefined);
    const peer = new RecordingPeer("autofill-negotiation");
    const attachment = await service.attach(ownerId, opened.session.id, peer, {
      ...consumerOptions(),
      autofill: 1,
    });
    expect(peer.text()[0]).toMatchObject(personal && personFill ? { personFillVersion: 1 } : {});
    if (!(personal && personFill)) {
      expect(peer.text()[0]).not.toHaveProperty("personFillVersion");
      await expect(
        attachment.handle(
          Buffer.from(
            JSON.stringify({
              type: "autofill.fill",
              surfaceId: "page-1",
              offerId: randomUUID(),
              loginId: randomUUID(),
              revision: 1,
            }),
          ),
          false,
        ),
      ).rejects.toThrow("autofill was not negotiated");
    }
  },
);

it("reports viewport ownership per outlet without sending the holder token", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user");
  const service = freshService({
    keys,
    runtime,
    repository: new MemoryBrowserRepository(ownerId),
    mobileViewport: 1,
  });
  const { session } = await service.start({ ownerId, fresh: true });
  expect(runtime.lastClaims()?.mobileViewport).toBe(1);
  const attach = async (id: string, mobileViewport?: 1) => {
    const peer = new RecordingPeer(id);
    const socket = await service.attach(ownerId, session.id, peer, {
      ...consumerOptions(),
      popups: true,
      mobileViewport,
    });
    const snapshot = BrowserServerMessageSchema.parse(peer.text()[0]);
    if (snapshot.type !== "browser.snapshot" || !snapshot.consumerToken)
      throw new Error("Missing consumer token");
    const send = (message: object) => socket.handle(Buffer.from(JSON.stringify(message)), false);
    await send({ type: "stream.subscribe", surfaceId: "page-1" });
    return {
      peer,
      socket,
      send,
      token: snapshot.consumerToken,
      surface: () => {
        const message = peer.text().findLast(({ type }) => type === "browser.surface");
        return message && BrowserServerMessageSchema.parse(message);
      },
    };
  };
  const local = await attach("viewport-local", 1);
  const remote = await attach("viewport-remote", 1);
  const legacy = await attach("viewport-legacy");
  try {
    await vi.waitFor(() => {
      expect(local.surface()).toMatchObject({ surface: { sizeOwner: "none" } });
      expect(remote.surface()).toMatchObject({ surface: { sizeOwner: "none" } });
    });
    const size = { width: 382, height: 575, surfaceId: "page-1", mobile: true };
    // A runtime without layout metadata can only take the dimensions.
    await local.send({ ...size, width: 386, type: "viewport.follow" });
    await vi.waitFor(() => {
      const command = runtime
        .receivedCommands()
        .findLast((item) => item.type === "viewport.follow" && item.width === 386);
      expect(command).toBeDefined();
      expect(command).not.toHaveProperty("mobile");
    });
    runtime.publishTabs({ surfaces: [{ id: "page-1", active: true, sizeHolder: "native:mac" }] });
    await vi.waitFor(() =>
      expect(local.surface()).toMatchObject({ surface: { sizeOwner: "other" } }),
    );
    runtime.publishTabs({
      surfaces: [{ id: "page-1", active: true, sizeHolder: local.token, mobileViewport: true }],
    });
    await vi.waitFor(() => {
      expect(local.surface()).toMatchObject({
        surface: { sizeOwner: "self", mobileViewport: true },
      });
      expect(remote.surface()).toMatchObject({
        surface: { sizeOwner: "other", mobileViewport: true },
      });
      expect(legacy.surface()).toMatchObject({ surface: { sizeOwner: "other" } });
      expect(legacy.surface()).not.toHaveProperty("surface.mobileViewport");
    });
    await local.send({ ...size, type: "viewport.follow" });
    await remote.send({ ...size, type: "viewport.set" });
    await vi.waitFor(() => {
      expect(runtime.receivedCommands()).toContainEqual(
        expect.objectContaining({
          ...size,
          type: "viewport.follow",
          producerId: local.token,
        }),
      );
      expect(runtime.receivedCommands()).toContainEqual(
        expect.objectContaining({
          ...size,
          type: "viewport.set",
          producerId: remote.token,
        }),
      );
    });
    runtime.publishTabs({ surfaces: [{ id: "page-1", active: true, sizeHolder: remote.token }] });
    await vi.waitFor(() => {
      expect(local.surface()).toMatchObject({ surface: { sizeOwner: "other" } });
      expect(remote.surface()).toMatchObject({ surface: { sizeOwner: "self" } });
    });
    expect(local.peer.textFrames.join("")).not.toContain(remote.token);
    expect(remote.peer.textFrames.join("")).not.toContain("sizeHolder");
    remote.socket.close();
    await vi.waitFor(() =>
      expect(runtime.receivedCommands()).toContainEqual(
        expect.objectContaining({ type: "input.cancel", producerId: remote.token, ended: true }),
      ),
    );
    runtime.publishTabs({ surfaces: [{ id: "page-1", active: true, sizeHolder: null }] });
    await vi.waitFor(() =>
      expect(local.surface()).toMatchObject({ surface: { sizeOwner: "none" } }),
    );
  } finally {
    local.socket.close();
    remote.socket.close();
    legacy.socket.close();
  }
});

it("authorizes size release only for Host cancellations of departing subscriptions", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user");
  const service = freshService({ keys, runtime, repository: new MemoryBrowserRepository(ownerId) });
  const { session } = await service.start({ ownerId, fresh: true });
  runtime.publishTabs({
    surfaces: [
      { id: "page-1", active: true },
      { id: "page-2", active: false, title: "Second", url: "about:blank" },
    ],
  });
  await vi.waitFor(() =>
    expect(service.pageInventory(session.id)?.records.has("page-2")).toBe(true),
  );
  const peer = new RecordingPeer("departing-control");
  const control = await service.attach(ownerId, session.id, peer, {
    ...consumerOptions(),
    popups: true,
  });
  const snapshot = BrowserServerMessageSchema.parse(peer.text()[0]);
  if (snapshot.type !== "browser.snapshot" || !snapshot.consumerToken)
    throw new Error("Missing control consumer token");
  const send = (command: object) => control.handle(Buffer.from(JSON.stringify(command)), false);
  try {
    await send({ type: "stream.subscribe", surfaceId: "page-1", subscriptionRevision: 1 });
    await send({
      type: "input.cancel",
      surfaceId: "page-1",
      producerId: randomUUID(),
      releaseViewport: true,
      ended: true,
    });
    await send({ type: "stream.subscribe", surfaceId: "page-2", subscriptionRevision: 2 });
    await send({ type: "stream.unsubscribe" });
    await vi.waitFor(() => {
      const cancels = runtime.receivedCommands().filter(({ type }) => type === "input.cancel");
      expect(cancels).toEqual([
        expect.objectContaining({
          type: "input.cancel",
          surfaceId: "page-1",
          producerId: snapshot.consumerToken,
        }),
        expect.objectContaining({
          type: "input.cancel",
          surfaceId: "page-1",
          producerId: snapshot.consumerToken,
          releaseViewport: true,
        }),
        expect.objectContaining({
          type: "input.cancel",
          surfaceId: "page-2",
          producerId: snapshot.consumerToken,
          releaseViewport: true,
        }),
      ]);
      expect(cancels[0]).not.toHaveProperty("releaseViewport");
      expect(cancels[0]).not.toHaveProperty("ended");
    });
  } finally {
    control.close();
  }
});

it("routes ephemeral autofill only to its opted-in controlling consumer and stamps choices", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user");
  const service = freshService({
    keys,
    runtime,
    repository: new MemoryBrowserRepository(ownerId),
    personal: true,
    personFill: 2,
  });
  const opened = await service.openAgentSession({
    ownerId,

    agentBindingId: "autofill",
    fresh: true,
  });
  const attach = async (
    id: string,
    autofill: 0 | PersonFillVersion,
    mode: "control" | "watch" = "control",
  ) => {
    const peer = new RecordingPeer(id);
    const attachment = await service.attach(ownerId, opened.session.id, peer, {
      ...consumerOptions(),
      mode,
      ...(autofill ? { autofill } : {}),
      popups: true,
    });
    const snapshot = BrowserServerMessageSchema.parse(peer.text()[0]);
    if (snapshot.type !== "browser.snapshot") throw new Error("Missing snapshot");
    return { peer, attachment, token: snapshot.consumerToken };
  };
  const actor = await attach("actor", 2),
    bystander = await attach("bystander", 2),
    fillOnly = await attach("fill-only", 1),
    old = await attach("old", 0),
    watch = await attach("watch", 2, "watch");
  expect(actor.peer.text()[0]).toMatchObject({ personFillVersion: 2 });
  expect(fillOnly.peer.text()[0]).toMatchObject({ personFillVersion: 1 });
  expect(old.peer.text()[0]).not.toHaveProperty("personFillVersion");
  expect(watch.peer.text()[0]).not.toHaveProperty("personFillVersion");
  const offerId = randomUUID(),
    loginId = randomUUID();
  const offer = {
    type: "browser.autofill.offer",
    surfaceId: "page-1",
    consumerToken: actor.token,
    offerId,
    role: "username",
    geometryRevision: 0,
    anchor: { x: 0.2, y: 0.3, width: 0.1, height: 0.05 },
    accounts: [{ id: loginId, revision: 1, username: "fixture", label: null, ready: false }],
  };
  runtime.sendServer(offer);
  runtime.sendServer({
    type: "browser.autofill.result",
    surfaceId: "page-1",
    consumerToken: actor.token,
    offerId,
    status: "filled",
  });
  runtime.sendServer({
    type: "browser.autofill.withdrawn",
    surfaceId: "page-1",
    consumerToken: actor.token,
    offerId,
  });
  const saveOfferId = randomUUID();
  for (const consumerToken of [actor.token, fillOnly.token]) {
    runtime.sendServer({
      type: "browser.passwordSave.offer",
      surfaceId: "page-1",
      consumerToken,
      offerId: saveOfferId,
      offer: { kind: "save", origin: "https://example.com", username: "fixture" },
    });
    runtime.sendServer({
      type: "browser.passwordSave.ended",
      surfaceId: "page-1",
      consumerToken,
      offerId: saveOfferId,
      status: "saved",
    });
  }
  runtime.sendServer({
    type: "browser.error",
    error: { code: "conflict", message: "autofill-route-marker", retryable: false },
  });
  for (const viewer of [actor, bystander, fillOnly, old, watch]) {
    await vi.waitFor(() =>
      expect(viewer.peer.text(), "Viewer never received the routing barrier").toContainEqual(
        expect.objectContaining({ type: "browser.error" }),
      ),
    );
  }
  const messages = (viewer: typeof actor) =>
    viewer.peer
      .text()
      .filter(
        (message) =>
          message.type.startsWith("browser.autofill.") ||
          message.type.startsWith("browser.passwordSave."),
      );
  expect(messages(actor)).toHaveLength(5);
  // A viewer that predates saving never receives a save offer, even one naming it.
  expect(messages(fillOnly)).toEqual([]);
  expect(messages(bystander)).toEqual([]);
  expect(messages(old)).toEqual([]);
  expect(messages(watch)).toEqual([]);
  const late = await attach("late", 2);
  expect(messages(late)).toEqual([]);
  const fill = {
    type: "autofill.fill",
    surfaceId: "page-1",
    offerId,
    loginId,
    revision: 1,
    producerId: randomUUID(),
  };
  const send = (viewer: typeof actor) =>
    viewer.attachment.handle(Buffer.from(JSON.stringify(fill)), false);
  await expect(send(old)).rejects.toThrow("autofill was not negotiated");
  await expect(send(watch)).rejects.toThrow("autofill was not negotiated");
  await send(actor);
  await vi.waitFor(() =>
    expect(
      runtime.receivedCommands().some((command) => command.type === "autofill.fill"),
      "Runtime never received the chosen account",
    ).toBe(true),
  );
  expect(runtime.receivedCommands().filter((command) => command.type === "autofill.fill")).toEqual([
    expect.objectContaining({ ...fill, producerId: actor.token }),
  ]);
  const answer = {
    type: "passwordSave.answer",
    surfaceId: "page-1",
    offerId: saveOfferId,
    save: true,
    producerId: randomUUID(),
  };
  const answerFrom = (viewer: typeof actor) =>
    viewer.attachment.handle(Buffer.from(JSON.stringify(answer)), false);
  await expect(answerFrom(fillOnly)).rejects.toThrow("autofill was not negotiated");
  await expect(answerFrom(watch)).rejects.toThrow("autofill was not negotiated");
  await answerFrom(actor);
  await vi.waitFor(() =>
    expect(
      runtime.receivedCommands().some((command) => command.type === "passwordSave.answer"),
      "Runtime never received the save answer",
    ).toBe(true),
  );
  expect(
    runtime.receivedCommands().filter((command) => command.type === "passwordSave.answer"),
  ).toEqual([expect.objectContaining({ ...answer, producerId: actor.token })]);
  // A viewer that leaves for good says so, which ends its save offers.
  actor.attachment.close();
  await vi.waitFor(
    () =>
      expect(
        runtime.receivedCommands().filter((command) => command.type === "input.cancel"),
        "Runtime never heard the viewer left",
      ).toContainEqual(expect.objectContaining({ producerId: actor.token, ended: true })),
    { timeout: 2_000 },
  );
});

it("lets the explicit open own only its surface before the CDP result and reconciles newer changes after admission", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  vi.spyOn(repository, "listBrowserSessionViewers").mockResolvedValue({ userIds: [ownerId] });
  const memory = memoryTabs();
  const open = vi.spyOn(memory.store, "open");
  const service = freshService({
    keys,
    runtime,
    repository,
    tabs: memory.store,
    tabRestoreVersion: true,
  });
  const actor = { kind: "person", ownerId } as const;
  const target = { kind: "page", guest: true, url: "https://example.com/wanted" } as const;
  let rollback!: () => void;
  const initial = await service.pageTabs.open(actor, target, "first", false, (release) => {
    rollback = release;
  });
  expect(initial.freshPage).toBe(true);
  // The browser operation settled, but the catalog write failed. Retry the
  // original command before descriptor discovery can race its transaction.
  rollback();
  const first = await service.pageTabs.open(actor, target, "first");
  expect(first.id).toBe(initial.id);
  expect(first.freshPage).toBeUndefined();
  const sessionId = first.pageBinding!.sessionId;
  expect(first.url).toBe(target.url);
  expect(open).not.toHaveBeenCalled();
  await memory.store.open(first, "first", target);
  await service.pageTabs.admitted!(first);
  expect(memory.rows.get(first.id)?.url).toBe(target.url);
  const pending = service.pageTabs.open(actor, target, "second");
  const request = await vi.waitFor(() => {
    const request = runtime
      .receivedCommands()
      .find(
        (row) =>
          (row.command as { method?: string } | undefined)?.method === browserHostMethods.openTab,
      );
    expect(request).toBeDefined();
    return request!;
  });
  const id = BrowserSurfaceIdSchema.parse(
    (request.command as { parameters: { surfaceId: string } }).parameters.surfaceId,
  );
  const surfaces = [
    { id: first.id, title: "Example" },
    { id, title: "Opening" },
    { id: "independent", title: "Independent" },
    { id: "popup", openerId: first.id, title: "Popup" },
    { id: "child", openerId: id, title: "New child" },
  ];
  runtime.publishTabs({ surfaces });
  await vi.waitFor(async () => {
    await service.flushPendingTabDescriptors();
    expect(memory.rows.get("popup")?.openerTabId).toBe(first.id);
    expect(memory.rows.has("independent")).toBe(true);
  });
  expect(memory.rows.has(id)).toBe(false);
  expect(memory.rows.has("child")).toBe(false);
  runtime.sendServer({ type: "cdp.result", requestId: request.requestId, result: { tabId: id } });
  const second = await pending;
  expect(second).toMatchObject({ id, url: target.url, freshPage: true });
  runtime.publishTabs({
    surfaces: surfaces.map((row) =>
      row.id === id ? { ...row, title: "Arrived", url: "https://example.com/redirect" } : row,
    ),
  });
  await vi.waitFor(() =>
    expect(service.pageInventory(sessionId)?.records.get(id)?.title).toBe("Arrived"),
  );
  await service.flushPendingTabDescriptors();
  expect(memory.rows.has(id)).toBe(false);
  await memory.store.open(second, "second", target);
  await service.pageTabs.admitted!(memory.rows.get(id)!, sessionId);
  expect(memory.rows.get(id)).toMatchObject({
    url: "https://example.com/redirect",
    title: "Arrived",
  });
  expect(memory.rows.get("child")?.openerTabId).toBe(id);
  expect(open.mock.calls.filter(([write]) => write.id === first.id).map(([, key]) => key)).toEqual([
    "first",
  ]);
  expect(open.mock.calls.filter(([write]) => write.id === second.id).map(([, key]) => key)).toEqual(
    ["second"],
  );
  const replay = await service.pageTabs.open(actor, target, "second");
  expect(replay.id).toBe(id);
  expect(replay.freshPage).toBeUndefined();
  expect(runtime.receivedCommands().filter((row) => row.type === "cdp.command")).toHaveLength(1);
  await expect(
    service.pageTabs.open(actor, { ...target, url: "https://different.test/" }, "second"),
  ).rejects.toMatchObject({ code: "conflict" });
});

it("retains a physical close received before the explicit tab commits", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  vi.spyOn(repository, "listBrowserSessionViewers").mockResolvedValue({ userIds: [ownerId] });
  const memory = memoryTabs();
  const service = freshService({
    keys,
    runtime,
    repository,
    tabs: memory.store,
    tabRestoreVersion: true,
  });
  const page = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "closing",
  );
  runtime.publishTabs({ surfaces: [] });
  await vi.waitFor(() =>
    expect(service.pageInventory(page.pageBinding!.sessionId)?.records.size).toBe(0),
  );
  await service.flushPendingTabDescriptors();
  expect(memory.close).not.toHaveBeenCalled();
  const row = await memory.add(page);
  await service.pageTabs.admitted!(row, page.pageBinding!.sessionId);
  expect(memory.close).toHaveBeenCalledOnce();
  expect(memory.rows.has(page.id)).toBe(false);
  expect(await memory.store.closedGuestTabs(ownerId, [page.id])).toEqual(new Set([page.id]));
});

it("keeps a physical close across catalog rollback, descriptor flush and replay of the same open", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  vi.spyOn(repository, "listBrowserSessionViewers").mockResolvedValue({ userIds: [ownerId] });
  const memory = memoryTabs();
  const service = freshService({
    keys,
    runtime,
    repository,
    tabs: memory.store,
    tabRestoreVersion: true,
  });
  const actor = { kind: "person", ownerId } as const;
  const target = { kind: "page", guest: true, url: "about:blank" } as const;
  const key = "closed-before-rollback";
  let rollback!: () => void;
  const page = await service.pageTabs.open(actor, target, key, false, (release) => {
    rollback = release;
  });
  const sessionId = page.pageBinding!.sessionId;
  expect(service.pageInventory(sessionId)?.records.has(page.id)).toBe(true);
  runtime.publishTabs({ surfaces: [] });
  await vi.waitFor(() => expect(service.pageInventory(sessionId)?.records.size).toBe(0));

  vi.spyOn(memory.store, "open").mockRejectedValueOnce(new Error("transient catalog failure"));
  await expect(memory.store.open(page, key, target)).rejects.toThrow("transient catalog failure");
  rollback();
  await service.flushPendingTabDescriptors();
  expect(memory.close).not.toHaveBeenCalled();

  const retry = await service.pageTabs.open(actor, target, key);
  expect(retry.id).toBe(page.id);
  await memory.store.open(retry, key, target);
  await service.pageTabs.admitted!(retry);
  expect(memory.close).toHaveBeenCalledOnce();
  expect(await memory.store.get(ownerId, page.id)).toBeNull();
  expect(memory.rows.has(page.id)).toBe(false);
  expect(await memory.store.closedGuestTabs(ownerId, [page.id])).toEqual(new Set([page.id]));
});

it("keeps workspace descriptors after a runtime retires and closes viewers gracefully", async () => {
  const keys = generateKeyPairSync("ed25519"),
    runtime = await startFakeRuntime(keys.publicKey, "host-primary"),
    ownerId = createId("user"),
    repository = new MemoryBrowserRepository(ownerId),
    memory = memoryTabs();
  const service = freshService({
    keys,
    repository,
    runtime,
    tabs: memory.store,
    tabRestoreVersion: true,
  });
  const descriptor = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "retire",
  );
  await memory.add(descriptor);
  const peer = new RecordingPeer("retired");
  await service.attach(ownerId, descriptor.pageBinding!.sessionId, peer, consumerOptions());
  runtime.sendServer({ type: "browser.status", state: "closed", reason: "retired" });
  await vi.waitFor(
    () =>
      expect(
        repository.session(descriptor.pageBinding!.sessionId)?.state,
        "Runtime never retired",
      ).toBe("closed"),
    { timeout: 1000 },
  );
  expect(memory.rows.get(descriptor.id)?.closedAt).toBeNull();
  expect(peer.closed?.code).toBe(1000);
});

it("writes an untitled page again when its load ends, so the tab's last title does not stay for good", async () => {
  const keys = generateKeyPairSync("ed25519"),
    runtime = await startFakeRuntime(keys.publicKey, "host-primary"),
    ownerId = createId("user"),
    repository = new MemoryBrowserRepository(ownerId),
    memory = memoryTabs(),
    service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      tabRestoreVersion: true,
    });
  const initial = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "initial",
  );
  await memory.add(initial);
  vi.spyOn(repository, "listBrowserSessionViewers").mockResolvedValue({ userIds: [ownerId] });
  await service.pageTabs.admitted!(initial);
  const writes = vi.spyOn(memory.store, "updatePages");
  const address = "https://example.com/untitled";
  const written = () =>
    writes.mock.calls
      .flatMap(([, batch]) => batch)
      .map(({ descriptor }) => ({
        title: descriptor.title,
        loading: descriptor.loading ?? false,
      }));
  runtime.publishTabs({
    surfaces: [{ id: initial.id, active: true, title: "", url: address, loading: true }],
  });
  await vi.waitFor(async () => {
    await service.flushPendingTabDescriptors();
    expect(written()).toEqual([{ title: "", loading: true }]);
  });
  runtime.publishTabs({
    surfaces: [{ id: initial.id, active: true, title: "", url: address, loading: false }],
  });
  await vi.waitFor(async () => {
    await service.flushPendingTabDescriptors();
    expect(written(), "the finished load of an untitled page was never written").toEqual([
      { title: "", loading: true },
      { title: "", loading: false },
    ]);
  });
});

it.each(["generation admission", "a concurrent durable open"])(
  "retains descriptors received before %s",
  async (race) => {
    const keys = generateKeyPairSync("ed25519"),
      runtime = await startFakeRuntime(keys.publicKey, "host-primary"),
      ownerId = createId("user"),
      repository = new MemoryBrowserRepository(ownerId),
      memory = memoryTabs(),
      service = freshService({
        keys,
        runtime,
        repository,
        tabs: memory.store,
        tabRestoreVersion: true,
      });
    const initial = await service.pageTabs.open(
      { kind: "person", ownerId },
      { kind: "page", guest: true, url: "about:blank" },
      "initial",
    );
    await memory.add(initial);
    vi.spyOn(repository, "listBrowserSessionViewers").mockResolvedValue({ userIds: [ownerId] });
    await service.pageTabs.admitted!(initial);
    const id = BrowserSurfaceIdSchema.parse("new-page");
    const write: TabWrite = {
      ...initial,
      id,
      title: "New tab",
      pageBinding: { ...initial.pageBinding!, surfaceId: id },
    };
    await memory.add(write);
    if (race === "a concurrent durable open") {
      vi.spyOn(memory.store, "get").mockResolvedValueOnce(null);
      vi.spyOn(memory.store, "open").mockResolvedValueOnce({
        tabIds: [id],
        layout: { revision: 1, items: [{ kind: "tab", tabId: id }] },
      });
    }
    runtime.publishTabs({ surfaces: [{ id, active: true, title: "Ready page" }] });
    await vi.waitFor(() =>
      expect(service.pageInventory(initial.pageBinding!.sessionId)?.records.get(id)?.title).toBe(
        "Ready page",
      ),
    );
    await service.flushPendingTabDescriptors();
    if (race === "generation admission") {
      expect(memory.rows.get(id)?.title).toBe("New tab");
      await service.pageTabs.admitted!(write);
    }
    expect(memory.rows.get(id)?.title).toBe("Ready page");
  },
);

it("closes durable rows only on a change removal, never an interrupted or committed snapshot", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  const memory = memoryTabs();
  const recordChanges = memory.close;
  vi.spyOn(repository, "listBrowserSessionViewers").mockResolvedValue({ userIds: [ownerId] });
  const service = new BrowserService({
    ...nativeProfileOptions(),
    ...profileStateOptions,
    repository,
    signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
    targetResolver: runnerTarget({ url: runtime.url, tabRestoreVersion: true }),
    tabs: memory.store,
    tabPlaces: { write: async () => false, notice: () => {} },
  });
  cleanups.push(() => service.close());
  const descriptor = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "snapshot",
  );
  await memory.add(descriptor);
  await service.pageTabs.admitted!(descriptor);
  const opened = { session: { id: descriptor.pageBinding!.sessionId } };
  recordChanges.mockClear();
  runtime.sendServer({ type: "browser.tabs", stream: { op: "begin", generation: "resnapshot" } });
  runtime.sendServer({
    type: "browser.tabs",
    stream: { op: "end", revision: 7, count: 0, meta: { activeId: null, inventoryRevision: 1 } },
  });
  await vi.waitFor(() => expect(service.pageInventory(opened.session.id)?.records.size).toBe(0), {
    timeout: 1000,
  });
  await service.flushPendingTabDescriptors();
  expect(recordChanges).not.toHaveBeenCalled();
  const row = BrowserTabRecordSchema.parse({
    id: "page-1",
    state: "live",
    title: "Saved",
    url: "https://example.com",
    icon: null,
    order: 0,
    openerId: null,
    documentId: "document-1",
    geometryRevision: 0,
    loading: false,
    navigationFailed: false,
    canGoBack: false,
    canGoForward: false,
    sizedByAgent: false,
  });
  runtime.sendServer({
    type: "browser.tabs",
    stream: { op: "change", generation: "resnapshot", base: 7, revision: 8, add: [row] },
  });
  await vi.waitFor(
    async () =>
      expect((await browserRows(service, ownerId, opened.session.id)).tabs).toHaveLength(1),
    { timeout: 1000 },
  );
  await service.flushPendingTabDescriptors();
  recordChanges.mockClear();
  runtime.sendServer({ type: "browser.tabs", stream: { op: "begin", generation: "interrupted" } });
  runtime.sendServer({ type: "browser.tabs", stream: { op: "rows", rows: [row] } });
  runtime.sendServer({
    type: "browser.tabs",
    stream: { op: "end", revision: 8, count: 2, meta: { activeId: row.id, inventoryRevision: 1 } },
  });
  expect(await runtime.nextCommand()).toMatchObject({ type: "tabs.resync" });
  expect((await browserRows(service, ownerId, opened.session.id)).tabs).toHaveLength(1);
  expect(recordChanges).not.toHaveBeenCalled();
  runtime.sendServer({ type: "browser.tabs", stream: { op: "begin", generation: "recovered" } });
  runtime.sendServer({ type: "browser.tabs", stream: { op: "rows", rows: [row] } });
  runtime.sendServer({
    type: "browser.tabs",
    stream: { op: "end", revision: 0, count: 1, meta: { activeId: row.id, inventoryRevision: 1 } },
  });
  runtime.sendServer({
    type: "browser.tabs",
    stream: { op: "change", generation: "recovered", base: 0, revision: 1, remove: [row.id] },
  });
  await vi.waitFor(
    async () => {
      await service.flushPendingTabDescriptors();
      expect(memory.rows.has(row.id)).toBe(false);
    },
    { timeout: 1000 },
  );
  await service.flushPendingTabDescriptors();
  expect(recordChanges).toHaveBeenCalledOnce();
  expect(memory.rows.has(row.id)).toBe(false);
});

it("resynchronizes an initial tab gap before announcing readiness", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", { initialTabCount: 2 });
  const ownerId = createId("user");
  const service = new BrowserService({
    ...nativeProfileOptions(),
    ...profileStateOptions,
    repository: new MemoryBrowserRepository(ownerId),
    connectTimeoutMs: 2000,
    signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
    targetResolver: runnerTarget({ url: runtime.url }),
  });
  cleanups.push(() => service.close());
  const starting = service.start({ fresh: true, ownerId }).then(
    (result) => ({ result }),
    (error) => ({ error }),
  );
  expect(await runtime.nextCommand()).toMatchObject({ type: "tabs.resync" });
  runtime.publishTabs({
    surfaces: [{ id: "page-1", active: true, title: "Example", url: "about:blank" }],
  });
  expect(await starting).toMatchObject({ result: { session: { state: "ready" } } });
});

it("batches additive person-use marks once per runtime connection and replays only existing tabs", async () => {
  const ids = Array.from({ length: 7_000 }, (_, i) =>
    BrowserSurfaceIdSchema.parse(`srf_${String(i).padStart(40, "0")}`),
  );
  const marks = { tabs: new Set(ids.slice(0, -2)), ended: false };
  async function connect(present: typeof ids, savedTabIds?: typeof ids) {
    const socket = new EventEmitter();
    const sent: Record<string, unknown>[] = [];
    let failNext = false;
    Object.assign(socket, {
      readyState: WebSocket.OPEN,
      send: (data: string, _options: unknown, callback: (error?: Error) => void) => {
        if (failNext) {
          failNext = false;
          callback(new Error("Write failed"));
          return;
        }
        sent.push(JSON.parse(data));
        callback();
      },
      close: () => socket.emit("close", 1000, Buffer.from("closed")),
    });
    const sessionId = createBrowserSessionId();
    const broker = new HostedBrowserBroker({
      socket,
      sessionId,
      groupId: sessionId,

      readSessionState: async () => ({ runs: 0, pinned: [] }),
      personUse: marks,
      savedTabIds,
      profileId: null,
      surfaceState: 1,
      sharedControl: true,
      connectTimeoutMs: 1000,
      passkeys: false,
      onState: async (state: string) => ({ state }),
      onTerminal: () => undefined,
      onTabsChanged: () => undefined,
      onRecordsChanged: () => undefined,
      onPageChanged: () => undefined,
    } as unknown as ConstructorParameters<typeof HostedBrowserBroker>[0]);
    const emit = (message: unknown) =>
      socket.emit("message", Buffer.from(JSON.stringify(message)), false);
    emit({
      type: "browser.snapshot",
      sessionId,
      access: "read-write",
      state: "ready",
      dialog: null,
      surfaceState: 1,
      targetedStreamingVersion: 1,
    });
    const rows = new Map(
      present.map((id, order) => [
        id,
        BrowserTabRecordSchema.parse({
          id,
          order,
          title: "Tab",
          url: "about:blank",
          state: "live",
          icon: null,
          openerId: null,
          documentId: "doc",
          geometryRevision: 1,
          loading: false,
          navigationFailed: false,
          canGoBack: false,
          canGoForward: false,
          sizedByAgent: false,
        }),
      ]),
    );
    const publisher = new KeyedStreamPublisher({
      ids: () => rows.keys(),
      read: (id) => rows.get(BrowserSurfaceIdSchema.parse(id)),
      meta: () => ({ activeId: present[0] ?? null, inventoryRevision: 1 }),
      targetBytes: 64 * 1024,
      envelopeBytes: 256,
    });
    for (let stream = publisher.next(); stream; stream = publisher.next()) {
      emit({ type: "browser.tabs", stream });
      publisher.settled(stream, true);
    }
    await broker.ready();
    cleanups.push(async () => {
      socket.emit("close", 1000, Buffer.from("closed"));
    });
    return {
      broker,
      sent,
      failNext: () => {
        failNext = true;
      },
      add: (id: (typeof ids)[number]) => {
        rows.set(id, { ...rows.values().next().value!, id, order: rows.size });
        publisher.mark(id);
        for (let stream = publisher.next(); stream; stream = publisher.next()) {
          emit({ type: "browser.tabs", stream });
          publisher.settled(stream, true);
        }
      },
    };
  }
  const first = await connect(ids);
  const states = first.sent.filter((message) => message.type === "session.state");
  expect(states.length).toBeGreaterThan(1);
  expect(
    states.every(
      (message) => Buffer.byteLength(JSON.stringify(message)) <= 256 * 1024 && !message.keepAwake,
    ),
  ).toBe(true);
  expect(states.flatMap((message) => message.personUsed)).toEqual(ids.slice(0, -2));
  const before = first.sent.length;
  await first.broker.markPersonUsed(ids[0]!);
  expect(first.sent).toHaveLength(before);
  first.failNext();
  await expect(first.broker.markPersonUsed(ids.at(-2)!)).rejects.toThrow("Write failed");
  await first.broker.markPersonUsed(ids.at(-2)!);
  expect(first.sent.at(-1)).toMatchObject({ personUsed: [ids.at(-2)!] });
  await first.broker.markPersonUsed(ids.at(-1)!);
  expect(first.sent.at(-1)).toMatchObject({ personUsed: [ids.at(-1)!] });
  const delayed = await connect(ids.slice(0, 5), ids.slice(0, 6));
  expect(
    delayed.sent
      .filter((message) => message.type === "session.state")
      .flatMap((message) => message.personUsed),
  ).toEqual(ids.slice(0, 5));
  delayed.add(ids[5]!);
  await vi.waitFor(
    () =>
      expect(
        delayed.sent.filter((message) => message.type === "session.state").at(-1),
      ).toMatchObject({ personUsed: [ids[5]!] }),
    { timeout: 1000 },
  );
  const second = await connect(ids.slice(0, 5));
  expect(
    second.sent
      .filter((message) => message.type === "session.state")
      .flatMap((message) => message.personUsed),
  ).toEqual(ids.slice(0, 5));
  marks.ended = true;
  marks.tabs.clear();
  const ended = await connect(ids.slice(0, 5));
  await ended.broker.markPersonUsed(ids[0]!);
  expect(
    ended.sent
      .filter((message) => message.type === "session.state")
      .flatMap((message) => message.personUsed),
  ).toEqual([]);
});

it("sends authoritative sleep state after commit and keeps two viewers and Watch independent of Run holds", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  const service = freshService({
    keys,
    runtime,
    repository,
    surfaceState: true,
  });
  const opened = await service.openAgentSession({
    ownerId,

    agentBindingId: "sleep-run",
    fresh: true,
  });
  const sessionId = opened.session.id;
  const lastState = () => runtime.receivedCommands().findLast((m) => m.type === "session.state");
  await vi.waitFor(() =>
    expect(lastState()).toEqual({
      type: "session.state",
      runs: 1,
      personUsed: [],
      viewed: [],
      pinned: [],
    }),
  );
  const harness = await service.attachCdpForAgent(
    { ownerId, agentBindingId: "sleep-run", sessionId },
    () => undefined,
  );
  harness.close();
  const attach = async (id: string, mode: "control" | "watch") => {
    const peer = new RecordingPeer(id);
    const viewer = await service.attach(ownerId, sessionId, peer, {
      ...consumerOptions(),
      mode,
    });
    await viewer.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
      false,
    );
    return { viewer, peer };
  };
  const { viewer: one } = await attach("one", "control");
  const { viewer: two, peer: twoPeer } = await attach("two", "control");
  const { viewer: watch } = await attach("watch", "watch");
  await vi.waitFor(() =>
    expect(lastState()).toMatchObject({
      runs: 1,
      personUsed: [],
      viewed: ["page-1"],
      pinned: ["page-1"],
    }),
  );
  await service.detachAgentSessionsForBinding("sleep-run");
  await vi.waitFor(() =>
    expect(lastState()).toMatchObject({
      runs: 0,
      personUsed: [],
      viewed: ["page-1"],
      pinned: ["page-1"],
    }),
  );
  one.close();
  await two.handle(
    Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
    false,
  );
  await vi.waitFor(() => expect(lastState()).toMatchObject({ personUsed: [], viewed: ["page-1"] }));
  await two.handle(Buffer.from(JSON.stringify({ type: "stream.unsubscribe" })), false);
  await vi.waitFor(() =>
    expect(lastState()).toMatchObject({ runs: 0, personUsed: [], viewed: [], pinned: ["page-1"] }),
  );
  watch.close();
  await vi.waitFor(() =>
    expect(lastState()).toMatchObject({ runs: 0, personUsed: [], viewed: [], pinned: [] }),
  );
  // Explicit person tab selection on a Control subscription marks personUsed without activateTab.
  await two.handle(
    Buffer.from(
      JSON.stringify({
        type: "stream.subscribe",
        surfaceId: "page-1",
        subscriptionRevision: 1,
        selected: true,
      }),
    ),
    false,
  );
  await vi.waitFor(() =>
    expect(lastState()).toMatchObject({ runs: 0, personUsed: ["page-1"], viewed: ["page-1"] }),
  );
  // A rejected re-target on a revisioned Control socket returns browser.surface: null without closing.
  await two.handle(
    Buffer.from(
      JSON.stringify({
        type: "stream.subscribe",
        surfaceId: "missing-page",
        subscriptionRevision: 2,
      }),
    ),
    false,
  );
  expect(twoPeer.closed).toBeNull();
  expect(
    twoPeer.textFrames
      .map((frame) => JSON.parse(frame) as Record<string, unknown>)
      .find((msg) => msg.type === "browser.surface" && msg.surfaceId === "missing-page"),
  ).toMatchObject({
    type: "browser.surface",
    surfaceId: "missing-page",
    surface: null,
    subscriptionRevision: 2,
  });
  two.close();
});

it("admits paged listing and exact resume only inside an agent's own session", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  const service = freshService({ keys, runtime, repository, surfaceState: true });
  const opened = await service.openAgentSession({
    ownerId,

    agentBindingId: "sleep-run",
    fresh: true,
  });
  const cdp = await service.attachCdpForAgent(
    { ownerId, agentBindingId: "sleep-run", sessionId: opened.session.id },
    () => undefined,
  );
  await service.openAgentSession({
    ownerId,

    agentBindingId: "other-holding-run",
    sessionId: opened.session.id,
  });
  runtime.publishTabs({
    surfaces: [{ id: "page-1", active: true, state: "suspended", title: "Sleeping" }],
  });
  await vi.waitFor(() =>
    expect(service.tabStateOf(opened.session.id, BrowserSurfaceIdSchema.parse("page-1"))).toBe(
      "suspended",
    ),
  );
  const forward = async (method: string, parameters: Record<string, unknown>) => {
    const before = runtime.receivedCommands().length;
    const { result } = await cdp.dispatch({ method, parameters });
    await vi.waitFor(() =>
      expect(
        runtime
          .receivedCommands()
          .slice(before)
          .find((m) => m.type === "cdp.command"),
      ).toBeDefined(),
    );
    const sent = runtime
      .receivedCommands()
      .slice(before)
      .find((m) => m.type === "cdp.command")!;
    expect(sent.command).toEqual({
      method,
      // TS11: an agent's wake is answered once the page it woke has loaded.
      parameters: method === "Opensteer.resumeTab" ? { ...parameters, loaded: true } : parameters,
    });
    runtime.sendServer({ type: "cdp.result", requestId: sent.requestId, result: { ok: true } });
    expect(await result).toEqual({ ok: true });
  };
  await forward("Opensteer.listTabs", { cursor: "42" });
  await forward("Opensteer.resumeTab", { surfaceId: "page-1" });
  expect(await repository.countBrowserSessionAttachments(opened.session.id)).toBe(2);
  // A tab this session does not hold is the runtime's to refuse, never this Home's copy of the
  // tab's state: it reads as not found, the same as one that never existed.
  const before = runtime.receivedCommands().length;
  const outside = cdp.request({
    method: "Opensteer.resumeTab",
    parameters: { surfaceId: "other-session-tab" },
  });
  const asked = await vi.waitFor(() => {
    const sent = runtime
      .receivedCommands()
      .slice(before)
      .find((m) => m.type === "cdp.command");
    expect(sent).toBeDefined();
    return sent!;
  });
  runtime.sendServer({
    type: "cdp.error",
    requestId: asked.requestId,
    error: {
      code: "not_found",
      message: "The browser tab closed.",
      retryable: false,
      unsent: true,
    },
  });
  await expect(outside).rejects.toMatchObject({ code: "not_found" });
  await expect(cdp.request({ method: "Opensteer.openTab", parameters: {} })).rejects.toMatchObject({
    code: "forbidden",
  });
  cdp.close();
});

it.each([
  ["retained", "device-restarting", { form: "laptop", platform: "macos" }],
  ["lost", "device-restarting", { form: "laptop", platform: "linux" }],
  ["retained", "transport-disconnected", { form: "phone", platform: "ios" }],
  ["retained", "primary-lost", { form: "phone", platform: "android" }],
  ["lost-during-open", "lease-expired", { form: "phone", platform: "ios" }],
  ["lost-during-open", "transport-disconnected", { form: "phone", platform: "android" }],
] as const)(
  "handles loss of a person's browser stream without repeating initial navigation (%s after %s on %j)",
  async (outcome, loss, device) => {
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");
    const runnerId = createId("runner");
    const runtimeId = "restart-fixture";
    const initialUrl = "https://example.test/form";
    const homeAddresses = { origins: ["https://home.example.test"], loopbackPorts: [4310] };
    const updatedAddresses = { ...homeAddresses, loopbackPorts: [4311] };
    const hostFrames: unknown[] = [];
    eligibleRunners.set(runnerId, "Test computer");
    const tickets: ReturnType<typeof verifyTicket>[] = [];
    const makeRuntime = (url?: string) => {
      const page = new FakePage(url ? { url } : {});
      let text = "";
      page.cdpSession.responses.set("Page.navigate", () => {
        text = "";
        page.navigate(initialUrl, "Form");
        return {};
      });
      page.cdpSession.responses.set(
        "Input.insertText",
        (input: Record<string, unknown> | undefined) => {
          text += String(input?.text);
          return {};
        },
      );
      const launcher = new FakeLauncher(new FakeLaunchedBrowser(new FakeContext([page])));
      const runtime = new BrowserRuntime({
        launcher,
        runtimeId,
        sessionFilesRoot: testSessionFilesRoot(),
        ticketVerifier: {
          verify: async (ticket) => {
            const claims = verifyTicket(ticket, keys.publicKey, "host-primary");
            tickets.push(claims);
            return claims;
          },
        },
      });
      return { runtime, launcher, page, text: () => text };
    };
    const original = makeRuntime(initialUrl);
    const replacement = outcome === "lost" ? makeRuntime() : original;
    const hub = new RunnerBrowserHub();
    const router = new RunnerBrowserRuntimeRouter({ registry: hub });
    const repository = new MemoryBrowserRepository(ownerId);
    const tabs = memoryTabs();
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      connectTimeoutMs: 2_000,
      repository,
      signer: new BrowserAttachTicketSigner({
        keyId: "host-primary",
        privateKey: keys.privateKey,
        homeAddresses: () => homeAddresses,
      }),
      tabs: tabs.store,
      tabPlaces: { write: async () => false, notice: () => {} },
      targetResolver: router,
    });
    cleanups.push(async () => {
      try {
        await service.close();
      } finally {
        router.close();
        hub.close();
        await replacement.runtime.shutdown();
        if (replacement !== original) await original.runtime.shutdown();
      }
    });

    const sameBoot = loss !== "device-restarting";
    const retainedBootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
    const attachRunner = (connectionGeneration: number, runtime: BrowserRuntime) => {
      const auxiliaryStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
      const runnerFence = {
        bootId: sameBoot ? retainedBootId : RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        connectionGeneration,
        connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
        connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
        runnerId,
      };
      const fence = { ...runnerFence, auxiliaryStreamId, module: "browser" as const };
      let attachment: BrowserAttachment | undefined;
      const result = Promise.withResolvers<BrowserRuntimeError | null>();
      const reply = (event: BrowserRuntimeRelayEvent) => hub.handleMessage(peer, event);
      const peer: RunnerBrowserPeer = {
        id: auxiliaryStreamId,
        close: () => {},
        send: async (message) => {
          if (message.type === "capability.grant") {
            const { capabilityGeneration, capabilityLeaseId, runtimeId } = message.lease;
            await reply({
              ...fence,
              requestId: message.requestId,
              type: "capability.accepted",
              capability: { capabilityGeneration, capabilityLeaseId, runtimeId },
            });
          } else if (message.type === "capability.revoke") {
            await reply({ ...message, type: "capability.revoked" });
          } else if (message.type === "browser.attach") {
            const { capability, channelId, requestId } = message;
            const sink = new FakeSink();
            if (outcome !== "lost-during-open")
              sink.sendServerImplementation = (frame) =>
                reply({
                  ...fence,
                  capability,
                  channelId,
                  type: "browser.server-message",
                  message: frame,
                });
            try {
              attachment = await runtime.attach(message.attachTicket, sink);
            } catch (error) {
              if (!(error instanceof BrowserRuntimeError)) throw error;
              result.resolve(error);
              await reply({
                ...fence,
                requestId,
                channelId,
                type: "browser.command-error",
                error: error.toProtocolError(),
              });
              return;
            }
            await reply({
              ...fence,
              requestId,
              capability,
              channelId,
              type: "browser.attached",
              ...(attachment.initialPage ? { initialPage: attachment.initialPage } : {}),
            });
            result.resolve(null);
          } else if (message.type === "browser.client-message") {
            hostFrames.push(message.message);
            await attachment?.handle(JSON.stringify(message.message));
          } else if (message.type === "browser.close") {
            await attachment?.close();
            await reply({ ...message, type: "browser.closed", code: 1000, reason: "" });
          }
        },
      };
      hub.attach(peer, {
        auxiliaryStreamId,
        fence,
        identity: {
          ...runnerFence,
          fence: runnerFence,
          allowedModules: ["browser"],
          capabilities: [],
          device,
          name: "Test computer",
          environmentIds: [],
          personalRemoteAccessGeneration: null,
          runnerKind: "local",
          runtimeVersion: "test",
          modules: {
            browser: {
              runtimeId,
              wireVersion: 2,
              actorClaim: 1,
              tabRestoreVersion: 1,
              ...(sameBoot ? { personTransportReattach: 1 } : {}),
            },
          },
        },
        streamLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      return {
        result: result.promise,
        restart: async () => {
          await attachment!.close(true, true);
          hub.detach(peer, loss);
        },
      };
    };

    const first = attachRunner(1, original.runtime);
    if (outcome === "lost-during-open") {
      const command = {
        type: "browser.tab.open" as const,
        identity: { kind: "guest" as const },
        idempotencyKey: randomUUID(),
        url: initialUrl,
      };
      const opening = service.openTab(ownerId, command);
      const unconfirmed = expect(opening).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      expect(await first.result).toBeNull();
      await new Promise<void>((resolve) => setImmediate(resolve));
      await first.restart();
      await unconfirmed;

      await expect(service.openTab(ownerId, command)).rejects.toBeInstanceOf(
        OperationOutcomeUnknown,
      );
      expect(
        (await repository.getBrowserTabOpen(ownerId, command.idempotencyKey))?.outcome,
      ).toEqual({ kind: "pending" });
      expect(tickets).toHaveLength(1);
      expect(
        original.page.cdpSession.sent.filter(({ method }) => method === "Page.navigate"),
      ).toHaveLength(1);
      return;
    }
    const { session } = await service.start({ fresh: true, initialUrl, ownerId });
    expect(await first.result).toBeNull();
    expect(tickets[0]).toMatchObject({
      actor: "person",
      initialNavigation: { url: initialUrl },
      tabRestoreVersion: 1,
    });
    expect(tickets[0]!.reattach).toBeUndefined();
    expect(tickets[0]!.homeAddresses).toEqual(device.form === "phone" ? undefined : homeAddresses);
    service.sendHomeAddresses(updatedAddresses);
    const [tab] = await service.savedPages(ownerId, session.id);
    expect(tab).toMatchObject({ url: initialUrl });
    const navigations = () =>
      original.page.cdpSession.sent.filter((command) => command.method === "Page.navigate");
    await vi.waitFor(() => expect(navigations()).toHaveLength(1));
    if (device.form === "phone") {
      expect(hostFrames).not.toContainEqual(expect.objectContaining({ type: "home.addresses" }));
    } else {
      await vi.waitFor(() =>
        expect(hostFrames).toContainEqual({
          type: "home.addresses",
          homeAddresses: updatedAddresses,
        }),
      );
    }
    await original.page.cdpSession.send("Input.insertText", { text: "unfinished draft" });
    const document = original.page.loaderId;

    await first.restart();
    if (outcome === "lost") await original.runtime.shutdown();
    const reconnected = await attachRunner(2, replacement.runtime).result;
    expect(tickets[1]).toMatchObject({ reattach: true, sessionId: session.id });
    expect(tickets[1]!.homeAddresses).toEqual(device.form === "phone" ? undefined : homeAddresses);
    expect(tickets[1]!.nonce).not.toBe(tickets[0]!.nonce);
    if (outcome === "lost") {
      expect(reconnected).toMatchObject({ code: "not_found" });
      expect(replacement.runtime.health().sessionCount).toBe(0);
      expect(replacement.launcher.launchCount).toBe(0);
      expect(replacement.page.cdpSession.sent).toEqual([]);
      await vi.waitFor(() => expect(service.pageInventory(session.id)).toBeUndefined());
      expect(repository.session(session.id)?.state).toBe("failed");
    } else {
      expect(reconnected).toBeNull();
      expect(original.runtime.health().sessionCount).toBe(1);
      expect(original.launcher.launchCount).toBe(1);
      expect(original.page.isClosed()).toBe(false);
      expect(navigations()).toHaveLength(1);
      expect(original.page.loaderId).toBe(document);
      expect(original.text()).toBe("unfinished draft");
    }
    expect(await service.savedPages(ownerId, session.id)).toMatchObject([
      { id: tab!.id, url: initialUrl },
    ]);
  },
);

it("holds a viewer attaching during a Runner restart until the replacement reattaches, and marks reconnect races retryable", async () => {
  const keys = generateKeyPairSync("ed25519");
  const ownerId = createId("user");
  const runnerId = createId("runner");
  const runtimeId = "restart-viewer-fixture";
  const initialUrl = "https://example.test/form";
  eligibleRunners.set(runnerId, "Test computer");
  const page = new FakePage({ url: initialUrl });
  const runtime = new BrowserRuntime({
    launcher: new FakeLauncher(new FakeLaunchedBrowser(new FakeContext([page]))),
    runtimeId,
    sessionFilesRoot: testSessionFilesRoot(),
    ticketVerifier: {
      verify: async (ticket) => verifyTicket(ticket, keys.publicKey, "host-primary"),
    },
  });
  const hub = new RunnerBrowserHub();
  const router = new RunnerBrowserRuntimeRouter({ registry: hub });
  const repository = new MemoryBrowserRepository(ownerId);
  const tabs = memoryTabs();
  const service = new BrowserService({
    ...nativeProfileOptions(),
    ...profileStateOptions,
    connectTimeoutMs: 400,
    repository,
    signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
    tabs: tabs.store,
    tabPlaces: { write: async () => false, notice: () => {} },
    targetResolver: router,
  });
  cleanups.push(async () => {
    try {
      await service.close();
    } finally {
      router.close();
      hub.close();
      await runtime.shutdown();
    }
  });

  const attachRunner = (connectionGeneration: number) => {
    const auxiliaryStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
    const runnerFence = {
      bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
      connectionGeneration,
      connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
      connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(`rls_${randomUUID()}`),
      runnerId,
    };
    const fence = { ...runnerFence, auxiliaryStreamId, module: "browser" as const };
    let attachment: BrowserAttachment | undefined;
    const result = Promise.withResolvers<BrowserRuntimeError | null>();
    const reply = (event: BrowserRuntimeRelayEvent) => hub.handleMessage(peer, event);
    const peer: RunnerBrowserPeer = {
      id: auxiliaryStreamId,
      close: () => {},
      send: async (message) => {
        if (message.type === "capability.grant") {
          const { capabilityGeneration, capabilityLeaseId, runtimeId } = message.lease;
          await reply({
            ...fence,
            requestId: message.requestId,
            type: "capability.accepted",
            capability: { capabilityGeneration, capabilityLeaseId, runtimeId },
          });
        } else if (message.type === "capability.revoke") {
          await reply({ ...message, type: "capability.revoked" });
        } else if (message.type === "browser.attach") {
          const { capability, channelId, requestId } = message;
          const sink = new FakeSink();
          sink.sendServerImplementation = (frame) =>
            reply({
              ...fence,
              capability,
              channelId,
              type: "browser.server-message",
              message: frame,
            });
          try {
            attachment = await runtime.attach(message.attachTicket, sink);
          } catch (error) {
            if (!(error instanceof BrowserRuntimeError)) throw error;
            result.resolve(error);
            await reply({
              ...fence,
              requestId,
              channelId,
              type: "browser.command-error",
              error: error.toProtocolError(),
            });
            return;
          }
          await reply({
            ...fence,
            requestId,
            capability,
            channelId,
            type: "browser.attached",
            ...(attachment.initialPage ? { initialPage: attachment.initialPage } : {}),
          });
          result.resolve(null);
        } else if (message.type === "browser.client-message") {
          await attachment?.handle(JSON.stringify(message.message));
        } else if (message.type === "browser.close") {
          await attachment?.close();
          await reply({ ...message, type: "browser.closed", code: 1000, reason: "" });
        }
      },
    };
    hub.attach(peer, {
      auxiliaryStreamId,
      fence,
      identity: {
        ...runnerFence,
        fence: runnerFence,
        allowedModules: ["browser"],
        capabilities: [],
        name: "Test computer",
        environmentIds: [],
        personalRemoteAccessGeneration: null,
        runnerKind: "local",
        runtimeVersion: "test",
        modules: { browser: { runtimeId, wireVersion: 2, actorClaim: 1, tabRestoreVersion: 1 } },
      },
      streamLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    return {
      result: result.promise,
      restart: async () => {
        await attachment!.close(true, true);
        hub.detach(peer, "device-restarting");
      },
    };
  };

  const first = attachRunner(1);
  const { session } = await service.start({ fresh: true, initialUrl, ownerId });
  expect(await first.result).toBeNull();
  const [tab] = await service.savedPages(ownerId, session.id);
  expect(tab).toBeDefined();

  // Start a Runner restart and wait until the broker has entered reconnect state.
  await first.restart();
  await vi.waitFor(() => expect(service.pageInventory(session.id)?.ready).toBe(false));

  // A viewer connecting mid-restart waits for the replacement instead of failing with conflict.
  const waitingPeer = new RecordingPeer("viewer-mid-restart");
  let settled = false;
  const waitingAttach = service
    .attach(ownerId, session.id, waitingPeer, { ...consumerOptions(), mode: "watch" })
    .finally(() => {
      settled = true;
    });
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  expect(settled).toBe(false);

  const second = attachRunner(2);
  expect(await second.result).toBeNull();
  const attached = await waitingAttach;
  expect(
    waitingPeer.textFrames.some((frame) => JSON.parse(frame).type === "browser.snapshot"),
  ).toBe(true);

  // If another Runner restart starts while an attached viewer sends a command, the rejection is retryable.
  await second.restart();
  await vi.waitFor(() => expect(service.pageInventory(session.id)?.ready).toBe(false));
  await expect(
    attached.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: tab!.id })),
      false,
    ),
  ).rejects.toMatchObject({ code: "conflict", retryable: true });
  attached.close();

  // If the Runner does not return before connectTimeoutMs, a waiting viewer gets a retryable error.
  const timedOutPeer = new RecordingPeer("viewer-reconnect-timeout");
  await expect(
    service.attach(ownerId, session.id, timedOutPeer, { ...consumerOptions(), mode: "watch" }),
  ).rejects.toMatchObject({ code: "runner_offline", retryable: true });
});

it.each(["Guest", "saved-profile"])(
  "refuses an agent's new page whose %s tab closed before it was told",
  async (kind) => {
    const verifier = new FakeTicketVerifier();
    const engine = new BrowserRuntime({
      launcher: new FakeLauncher(new FakeLaunchedBrowser(new FakeContext([new FakePage()]))),
      runtimeId: "runtime-1",
      ticketVerifier: verifier,
      sessionFilesRoot: testSessionFilesRoot(),
    });
    cleanups.push(() => engine.shutdown());
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      core: { runtime: engine, verifier, sink: new FakeSink() },
    });
    const ownerId = createId("user");
    const memory = memoryTabs();
    const repository = new MemoryBrowserRepository(ownerId);
    const service = freshService({
      keys,
      runtime,
      repository,
      surfaceState: true,
      tabRestoreVersion: true,
      tabs: memory.store,
    });
    const runId = createId("run");
    const threadId = createId("thread");
    const agent = { ownerId, agentBindingId: `run:${runId}` };
    vi.spyOn(repository, "resolvePlaceActors").mockResolvedValue([
      {
        ...agent,
        runId,
        owner: { kind: "task", threadId },
        generation: 1,
        lineageThreadIds: [threadId],
      },
    ] as never);
    const { session } = await service.openAgentSession({ ...agent, fresh: true });
    const cdp = await service.attachCdpForAgent(
      { ...agent, sessionId: session.id },
      () => undefined,
    );
    const record = memory.store.recordPage;
    vi.spyOn(memory.store, "recordPage").mockImplementation(async (write) => {
      const row = await record(write);
      return kind === "Guest" ? null : { ...row!, closedAt: new Date() };
    });
    await expect(
      cdp.request({ method: "Target.createTarget", parameters: { url: "https://new.test/" } }),
    ).rejects.toMatchObject({ code: "not_found", message: "This tab has closed." });
  },
);

it("lets the runtime sleep an unviewed leftover only after its Run's durable hold ends", async () => {
  const context = new FakeContext([new FakePage()]);
  const verifier = new FakeTicketVerifier();
  const engine = new BrowserRuntime({
    launcher: new FakeLauncher(new FakeLaunchedBrowser(context)),
    runtimeId: "runtime-1",
    ticketVerifier: verifier,
    sessionFilesRoot: testSessionFilesRoot(),
  });
  cleanups.push(() => engine.shutdown());
  const sink = new FakeSink();
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    core: { runtime: engine, verifier, sink },
  });
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  const service = freshService({
    keys,
    runtime,
    repository,
    surfaceState: true,
    tabRestoreVersion: true,
  });
  const opened = await service.openAgentSession({
    ownerId,

    agentBindingId: "leftover-run",
    fresh: true,
  });
  const cdp = await service.attachCdpForAgent(
    { ownerId, agentBindingId: "leftover-run", sessionId: opened.session.id },
    () => undefined,
  );
  await cdp.request({
    method: "Target.createTarget",
    parameters: { url: "https://leftover.test/" },
  });
  const tab = [...sink.tabs.rows.values()].find((tab) => tab.order === 1)!;
  expect(tab).toBeDefined();
  await vi.waitFor(() =>
    expect(runtime.receivedCommands().findLast((m) => m.type === "session.state")).toMatchObject({
      runs: 1,
    }),
  );
  vi.useFakeTimers();
  try {
    cdp.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sink.tabs.rows.get(tab.id)?.state).toBe("live");
    await service.detachAgentSessionsForBinding("leftover-run");
    await vi.waitFor(() =>
      expect(runtime.receivedCommands().findLast((m) => m.type === "session.state")).toMatchObject({
        runs: 0,
      }),
    );
    await vi.advanceTimersByTimeAsync(59_000);
    expect(sink.tabs.rows.get(tab.id)?.state).toBe("live");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sink.tabs.rows.get(tab.id)?.state).toBe("suspended");
  } finally {
    await engine.shutdown();
    vi.useRealTimers();
  }
});

it("retains the requesting tab's pin after its actor ends and keeps unknown Host facts awake", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user"),
    runId = createId("run"),
    threadId = createId("thread");
  const repository = new MemoryBrowserRepository(ownerId);
  vi.spyOn(repository as BrowserSessionRepository, "resolvePlaceActors").mockImplementation(
    async () => [
      {
        agentBindingId: `run:${runId}`,
        ownerId,
        runId,
        owner: { kind: "task" as const, threadId },
        generation: 1,
        lineageThreadIds: [threadId],
      },
    ],
  );
  const service = freshService({ keys, runtime, repository, surfaceState: true });
  const authority = { ownerId, agentBindingId: `run:${runId}` };
  const { session } = await service.openAgentSession({ ...authority, fresh: true });
  const cdp = await service.attachCdpForAgent(
    { ...authority, sessionId: session.id },
    () => undefined,
  );
  const attached = await cdp.dispatch({
    method: "Target.attachToTarget",
    parameters: { targetId: "target-1", flatten: true },
  });
  await vi.waitFor(() =>
    expect(runtime.receivedCommands().findLast((m) => m.type === "cdp.command")).toBeDefined(),
  );
  const command = runtime.receivedCommands().findLast((m) => m.type === "cdp.command")!;
  runtime.sendServer({
    type: "cdp.result",
    requestId: command.requestId,
    result: { surfaceId: "page-1", sessionId: "attached" },
  });
  await attached.result;
  const pins = [{ sessionId: session.id, runId }];
  service.setRequestPins("sign-in", pins);
  service.setRequestPins("card", pins);
  const last = () => runtime.receivedCommands().findLast((m) => m.type === "session.state");
  await vi.waitFor(() => expect(last()).toMatchObject({ pinned: ["page-1"] }));
  await service.detachAgentSessionsForBinding(authority.agentBindingId);
  service.setRequestPins("sign-in", []);
  await vi.waitFor(() => expect(last()).toMatchObject({ runs: 0, pinned: ["page-1"] }));
  service.setRequestPins("card", []);
  await vi.waitFor(() => expect(last()).toMatchObject({ runs: 0, pinned: [] }));
  const count = vi
    .spyOn(repository, "countBrowserSessionAttachments")
    .mockRejectedValue(new Error("store unavailable"));
  service.setRequestPins("unknown", pins);
  await vi.waitFor(() => expect(last()).toMatchObject({ keepAwake: true }));
  count.mockRestore();
  service.setRequestPins("unknown", []);
  await vi.waitFor(() =>
    expect(last()).toEqual({
      type: "session.state",
      runs: 0,
      personUsed: [],
      viewed: [],
      pinned: [],
    }),
  );
  cdp.close();
});

it("tells the runtime which tabs a live agent works in, so they are slept last, and forgets them when the agent leaves (TS12)", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user"),
    runId = createId("run"),
    threadId = createId("thread");
  const repository = new MemoryBrowserRepository(ownerId);
  vi.spyOn(repository as BrowserSessionRepository, "resolvePlaceActors").mockImplementation(
    async () => [
      {
        agentBindingId: `run:${runId}`,
        ownerId,
        runId,
        owner: { kind: "task" as const, threadId },
        generation: 1,
        lineageThreadIds: [threadId],
      },
    ],
  );
  const service = freshService({ keys, runtime, repository, surfaceState: true });
  const authority = { ownerId, agentBindingId: `run:${runId}` };
  const { session } = await service.openAgentSession({ ...authority, fresh: true });
  const cdp = await service.attachCdpForAgent(
    { ...authority, sessionId: session.id },
    () => undefined,
  );
  const attached = await cdp.dispatch({
    method: "Target.attachToTarget",
    parameters: { targetId: "target-1", flatten: true },
  });
  await vi.waitFor(() =>
    expect(runtime.receivedCommands().findLast((m) => m.type === "cdp.command")).toBeDefined(),
  );
  const command = runtime.receivedCommands().findLast((m) => m.type === "cdp.command")!;
  runtime.sendServer({
    type: "cdp.result",
    requestId: command.requestId,
    result: { surfaceId: "page-1", sessionId: "attached" },
  });
  await attached.result;
  runtime.publishTabs({
    surfaces: ["page-1", "page-2"].map((id, index) => ({
      id,
      active: index === 0,
      state: "live",
      title: id,
      url: "https://example.com",
      geometryRevision: 1,
    })),
  });
  const last = () => runtime.receivedCommands().findLast((m) => m.type === "session.state");
  // The tab it attached to is bound at once; a tab it then works in joins it.
  await vi.waitFor(() => expect(last()).toMatchObject({ runs: 1, agentTabs: ["page-1"] }));
  runtime.sendServer({
    type: "browser.activity",
    actorToken: command.actorToken,
    surfaceId: "page-2",
    seq: 1,
    geometryRevision: 1,
    pointer: null,
  });
  await vi.waitFor(() =>
    expect(last()).toMatchObject({ runs: 1, agentTabs: ["page-1", "page-2"] }),
  );
  await service.detachAgentSessionsForBinding(authority.agentBindingId);
  await vi.waitFor(() => expect(last()).toMatchObject({ runs: 0 }));
  expect(last()).not.toHaveProperty("agentTabs");
});

it("publishes a passkey offer as a pin until the ceremony is cancelled", async () => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
    targetedStreaming: true,
  });
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  const service = freshService({
    keys,
    runtime,
    repository,
    surfaceState: true,
    passkeys: true,
    passkeysEnabled: true,
  });
  const { session } = await service.start({ ownerId, fresh: true });
  const peer = new RecordingPeer("passkey-pin");
  const viewer = await service.attach(ownerId, session.id, peer, {
    ...consumerOptions(),
    passkeys: "native",
  });
  await viewer.handle(
    Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-1" })),
    false,
  );
  const ceremonyId = randomUUID();
  runtime.sendServer({
    type: "passkey.ceremony",
    ceremonyId,
    surfaceId: "page-1",
    documentId: "document-1",
    op: "get",
    origin: "https://login.example.test",
    rpId: "example.test",
    options: {
      challenge: "AQID",
      allowCredentials: [],
      userVerification: "preferred",
      extensions: {},
    },
    clientDataJSON: "AQID",
    cause: "agent",
    deadline: Date.now() + 10_000,
  });
  const last = () => runtime.receivedCommands().findLast((m) => m.type === "session.state");
  await vi.waitFor(() =>
    expect(last()).toMatchObject({ personUsed: [], viewed: ["page-1"], pinned: ["page-1"] }),
  );
  runtime.sendServer({ type: "passkey.cancel", ceremonyId });
  await vi.waitFor(() =>
    expect(last()).toMatchObject({ personUsed: [], viewed: ["page-1"], pinned: [] }),
  );
  viewer.close();
});

it.each([
  ["profile", "about:blank"],
  ["guest", "about:blank"],
  ["profile", "https://example.test/"],
  ["guest", "https://example.test/"],
] as const)("activates a locally registered %s tab at %s", async (identity, url) => {
  const keys = generateKeyPairSync("ed25519");
  const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
  const ownerId = createId("user");
  const repository = new MemoryBrowserRepository(ownerId);
  const memory = memoryTabs();
  const runnerId = createId("runner");
  const service = freshService({
    runnerId,
    keys,
    runtime,
    repository,
    tabs: memory.store,
    tabRestoreVersion: true,
    personal: true,
  });
  const profile =
    identity === "profile"
      ? await repository.createBrowserProfile({ ownerId, name: "Saved" })
      : null;
  // Desktop registers the local page before activation gives it a Host session.
  const row = await memory.add({
    id: BrowserSurfaceIdSchema.parse("page-1"),
    kind: "page",
    ownerId,
    computerId: await repository.requireSelfDeviceId(runnerId),
    openedBy: "person",
    title: "New tab",
    url,
    profileId: profile?.id ?? null,
    profileName: profile?.name ?? null,
  });
  expect(row.pageBinding).toBeNull();
  const viewer = await service.pageTabs.activate(ownerId, row, "activate");
  expect(viewer).toEqual({
    kind: "page",
    surfaceId: row.id,
    sessionId: row.pageBinding!.sessionId,
  });
  expect(runtime.connectionCount()).toBe(1);
  const initial = runtime.lastClaims()!.initialNavigation!;
  if (url === "about:blank") expect(initial).not.toHaveProperty("url");
  else expect(initial.url).toBe(url);
});

it("person activation resumes the exact suspended workspace tab in its existing session", async () => {
  const keys = generateKeyPairSync("ed25519"),
    runtime = await startFakeRuntime(keys.publicKey, "host-primary"),
    ownerId = createId("user"),
    repository = new MemoryBrowserRepository(ownerId),
    memory = memoryTabs(),
    service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      surfaceState: true,
      tabRestoreVersion: true,
    });
  const descriptor = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "sleep",
  );
  await memory.add(descriptor);
  const row = memory.rows.get(descriptor.id)!,
    sessionId = row.pageBinding!.sessionId;
  runtime.publishTabs({
    surfaces: [{ id: row.id, state: "suspended", active: true, title: "Sleeping" }],
  });
  await vi.waitFor(() => expect(service.tabStateOf(sessionId, row.id)).toBe("suspended"));
  const activated = service.pageTabs.activate(ownerId, row, "activate");
  let command = await runtime.nextCommand();
  while (command.type !== "cdp.command") command = await runtime.nextCommand();
  expect(command.command).toEqual({
    method: "Opensteer.resumeTab",
    parameters: { surfaceId: row.id },
  });
  runtime.sendServer({ type: "cdp.result", requestId: command.requestId, result: {} });
  expect(await activated).toEqual({ kind: "page", sessionId, surfaceId: row.id });
});

it("person activation asks the runtime to wake the tab even while this Home still has it live, so a sleep a moment before the ask never leaves the tab unopened (TS10)", async () => {
  const keys = generateKeyPairSync("ed25519"),
    runtime = await startFakeRuntime(keys.publicKey, "host-primary"),
    ownerId = createId("user"),
    repository = new MemoryBrowserRepository(ownerId),
    memory = memoryTabs(),
    service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      surfaceState: true,
      tabRestoreVersion: true,
    });
  const descriptor = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "sleep",
  );
  await memory.add(descriptor);
  const row = memory.rows.get(descriptor.id)!,
    sessionId = row.pageBinding!.sessionId;
  runtime.publishTabs({
    surfaces: [{ id: row.id, state: "live", active: true, title: "Awake here" }],
  });
  await vi.waitFor(() => expect(service.tabStateOf(sessionId, row.id)).toBe("live"));
  // The runtime has just put it to sleep; its update has not reached this Home.
  const activated = service.pageTabs.activate(ownerId, row, "activate");
  let command = await runtime.nextCommand();
  while (command.type !== "cdp.command") command = await runtime.nextCommand();
  expect(command.command).toEqual({
    method: "Opensteer.resumeTab",
    parameters: { surfaceId: row.id },
  });
  runtime.sendServer({ type: "cdp.result", requestId: command.requestId, result: {} });
  expect(await activated).toEqual({ kind: "page", sessionId, surfaceId: row.id });
});

it("ends an agent's bind at once when its operation ends while the tab wakes, and cancels the runtime's wait (V3)", async () => {
  const keys = generateKeyPairSync("ed25519"),
    runtime = await startFakeRuntime(keys.publicKey, "host-primary", { cdpReplyBudget: true }),
    ownerId = createId("user"),
    repository = new MemoryBrowserRepository(ownerId),
    memory = memoryTabs(),
    service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      surfaceState: true,
      tabRestoreVersion: true,
    });
  const descriptor = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "bind-wake",
  );
  await memory.add(descriptor);
  const row = memory.rows.get(descriptor.id)!;
  runtime.publishTabs({
    surfaces: [{ id: row.id, state: "suspended", active: true, title: "Sleeping" }],
  });
  await vi.waitFor(() =>
    expect(service.tabStateOf(row.pageBinding!.sessionId, row.id)).toBe("suspended"),
  );
  const stop = new AbortController();
  const binding = service.pageTabs.bindBrowserScript!(
    {
      authority: { ownerId, agentBindingId: "run:bind-wake" },
      threadId: createId("thread"),
      signal: stop.signal,
    } as never,
    row,
  );
  void binding.catch(() => undefined);
  const resume = await vi.waitFor(() => {
    const sent = runtime
      .receivedCommands()
      .findLast(
        (m) =>
          m.type === "cdp.command" &&
          (m.command as { method?: string }).method === "Opensteer.resumeTab",
      );
    expect(sent).toBeDefined();
    return sent!;
  });
  // The runtime is still waking the tab and waiting for its page; the agent's task stops.
  const stopped = performance.now();
  stop.abort(new Error("The task was stopped."));
  await expect(binding).rejects.toThrow();
  expect(performance.now() - stopped).toBeLessThan(1_000);
  await vi.waitFor(() =>
    expect(
      runtime
        .receivedCommands()
        .some(
          (m) =>
            m.type === "cdp.command" &&
            (m.command as { method?: string; parameters?: { requestId?: string } }).method ===
              "Opensteer.cancelScriptCommand" &&
            (m.command as { parameters?: { requestId?: string } }).parameters?.requestId ===
              resume.requestId,
        ),
    ).toBe(true),
  );
});

it("tells an agent's bind that its tab was reopened at its address, when the runtime says so (V4)", async () => {
  const keys = generateKeyPairSync("ed25519"),
    runtime = await startFakeRuntime(keys.publicKey, "host-primary", { cdpReplyBudget: true }),
    ownerId = createId("user"),
    repository = new MemoryBrowserRepository(ownerId),
    memory = memoryTabs(),
    service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      surfaceState: true,
      tabRestoreVersion: true,
    });
  const descriptor = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "bind-reopened",
  );
  await memory.add(descriptor);
  const row = memory.rows.get(descriptor.id)!;
  runtime.publishTabs({
    surfaces: [{ id: row.id, state: "suspended", active: true, title: "Sleeping" }],
  });
  await vi.waitFor(() =>
    expect(service.tabStateOf(row.pageBinding!.sessionId, row.id)).toBe("suspended"),
  );
  const binding = service.pageTabs.bindBrowserScript!(
    {
      authority: { ownerId, agentBindingId: "run:bind-reopened" },
      threadId: createId("thread"),
      signal: new AbortController().signal,
    } as never,
    row,
  );
  const resume = await vi.waitFor(() => {
    const sent = runtime
      .receivedCommands()
      .findLast(
        (m) =>
          m.type === "cdp.command" &&
          (m.command as { method?: string }).method === "Opensteer.resumeTab",
      );
    expect(sent).toBeDefined();
    return sent!;
  });
  runtime.sendServer({
    type: "cdp.result",
    requestId: resume.requestId,
    result: {
      surfaceId: row.id,
      targetId: "target-1",
      documentId: "document-1",
      dialog: null,
      userActivity: null,
      pageResize: null,
      reloaded: true,
      reopened: true,
    },
  });
  await expect(binding).resolves.toMatchObject({ reloaded: true, reopened: true });
});

/*
 * Z1: this Home's copy of a tab's state is a picture of the past and decides nothing on the
 * runtime. (A) a woken tab whose load did not finish in the first try is announced live, and the
 * retry must still be asked of the runtime, which waits for that load; (B) a tab that slept on
 * the runtime before this Home heard of it is still live here, and the bind must still wake it.
 * In both the Home holds "live"; the old bind skipped the runtime and handed the tab over as it was.
 */
it.each([
  ["a retry after the wake's load did not finish in time", true],
  ["a tab that slept on the runtime before this Home heard", true],
] as const)(
  "asks the runtime on every bind, whatever this Home last heard of the tab: %s (Z1)",
  async (_case, runtimeWoke) => {
    const keys = generateKeyPairSync("ed25519"),
      runtime = await startFakeRuntime(keys.publicKey, "host-primary", { cdpReplyBudget: true }),
      ownerId = createId("user"),
      repository = new MemoryBrowserRepository(ownerId),
      memory = memoryTabs(),
      service = freshService({
        keys,
        runtime,
        repository,
        tabs: memory.store,
        surfaceState: true,
        tabRestoreVersion: true,
      });
    const descriptor = await service.pageTabs.open(
      { kind: "person", ownerId },
      { kind: "page", guest: true, url: "about:blank" },
      "bind-cached-live",
    );
    await memory.add(descriptor);
    const row = memory.rows.get(descriptor.id)!;
    runtime.publishTabs({
      surfaces: [{ id: row.id, state: "live", active: true, title: "Awake here" }],
    });
    await vi.waitFor(() =>
      expect(service.tabStateOf(row.pageBinding!.sessionId, row.id)).toBe("live"),
    );
    const binding = service.pageTabs.bindBrowserScript!(
      {
        authority: { ownerId, agentBindingId: "run:bind-cached-live" },
        threadId: createId("thread"),
        signal: new AbortController().signal,
      } as never,
      row,
    );
    void binding.catch(() => undefined);
    const resume = await vi.waitFor(
      () => {
        const sent = runtime
          .receivedCommands()
          .findLast(
            (m) =>
              m.type === "cdp.command" &&
              (m.command as { method?: string }).method === "Opensteer.resumeTab",
          );
        expect(sent).toBeDefined();
        return sent!;
      },
      { timeout: 2_000 },
    );
    expect((resume.command as { parameters?: unknown }).parameters).toEqual({
      surfaceId: row.id,
      loaded: true,
    });
    // The runtime says it woke the tab (or that its wake's load is what this retry waited for).
    runtime.sendServer({
      type: "cdp.result",
      requestId: resume.requestId,
      result: {
        surfaceId: row.id,
        targetId: "target-1",
        documentId: "document-1",
        dialog: null,
        userActivity: null,
        pageResize: null,
        reloaded: runtimeWoke,
      },
    });
    await expect(binding).resolves.toMatchObject({ reloaded: true });
  },
);

it.each([
  ["confirmed", { outcome: "tab-closed" }, { code: "not_found" }],
  ["not confirmed", { outcome: "unexpected" }, { code: "conflict", reason: "outcome-unknown" }],
] as const)(
  "a tab closed while activation reopens it closes its new page once, and says so only when %s",
  async (_case, answer, refusal) => {
    const keys = generateKeyPairSync("ed25519"),
      runtime = await startFakeRuntime(keys.publicKey, "host-primary"),
      ownerId = createId("user"),
      repository = new MemoryBrowserRepository(ownerId),
      memory = memoryTabs(),
      service = freshService({
        keys,
        runtime,
        repository,
        tabs: memory.store,
        surfaceState: true,
        tabRestoreVersion: true,
        onError: () => {},
      });
    const descriptor = await service.pageTabs.open(
      { kind: "person", ownerId },
      { kind: "page", guest: true, url: "about:blank" },
      "sleep",
    );
    await memory.add(descriptor);
    const row = memory.rows.get(descriptor.id)!;
    // Its browser ended while it slept: activation starts a session of its own for it.
    row.pageBinding = { ...row.pageBinding!, sessionId: createBrowserSessionId() };
    row.url = "https://example.test/f1";
    // The person closes the tab once the restore has read it, while its page is starting.
    const get = memory.store.get.bind(memory.store);
    let reads = 0;
    (memory.store as { get: typeof get }).get = async (owner, id, closed) => {
      const current = await get(owner, id, closed);
      if (id === row.id && ++reads === 1) row.closedAt = new Date();
      return current;
    };
    const activation = service.pageTabs.activate!(ownerId, row, "activate");
    void activation.catch(() => undefined);
    const sent = (method: string) =>
      runtime.receivedCommands().filter((message) => {
        const command = message.command as
          { method?: string; parameters?: { surfaceId?: string } } | undefined;
        return (
          message.type === "cdp.command" &&
          command?.method === method &&
          command.parameters?.surfaceId === row.id
        );
      });
    // The page that started for it is fenced and closed, in one attempt the refusal waits for.
    await vi.waitFor(() => expect(sent(browserHostMethods.fenceTab)).toHaveLength(1));
    runtime.sendServer({
      type: "cdp.result",
      requestId: sent(browserHostMethods.fenceTab)[0]!.requestId,
      result: {},
    });
    await vi.waitFor(() => expect(sent(browserHostMethods.closeTab)).toHaveLength(1));
    runtime.sendServer({
      type: "cdp.result",
      requestId: sent(browserHostMethods.closeTab)[0]!.requestId,
      result: answer,
    });
    await expect(activation).rejects.toMatchObject(refusal);
    expect(sent(browserHostMethods.closeTab)).toHaveLength(1);
  },
);

it("a reopening whose last read fails for another reason keeps the open tab and its new page", async () => {
  const keys = generateKeyPairSync("ed25519"),
    runtime = await startFakeRuntime(keys.publicKey, "host-primary"),
    ownerId = createId("user"),
    repository = new MemoryBrowserRepository(ownerId),
    memory = memoryTabs(),
    service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      surfaceState: true,
      tabRestoreVersion: true,
    });
  const descriptor = await service.pageTabs.open(
    { kind: "person", ownerId },
    { kind: "page", guest: true, url: "about:blank" },
    "sleep",
  );
  await memory.add(descriptor);
  const row = memory.rows.get(descriptor.id)!;
  // Its browser ended while it slept: activation starts a session of its own for it.
  const dead = createBrowserSessionId();
  row.pageBinding = { ...row.pageBinding!, sessionId: dead };
  row.url = "https://example.test/f1";
  // The read after the page started fails, as a lost database connection does; the tab is open.
  const failure = new Error("Connection terminated unexpectedly");
  const get = memory.store.get.bind(memory.store);
  let reads = 0;
  (memory.store as { get: typeof get }).get = async (owner, id, closed) => {
    // The fourth read of this tab is the reopening's own, after its page started.
    if (id === row.id && ++reads === 4) throw failure;
    return get(owner, id, closed);
  };
  await expect(service.pageTabs.activate!(ownerId, row, "activate")).rejects.toBe(failure);
  const started = row.pageBinding!.sessionId;
  expect(started).not.toBe(dead);
  expect(row.closedAt).toBeNull();
  // The page is there, and the next activation finds it in the same session.
  runtime.publishTabs({
    surfaces: [
      {
        id: row.id,
        state: "live",
        active: true,
        title: "Restored",
        url: "https://example.test/f1",
      },
    ],
  });
  await vi.waitFor(() => expect(service.tabStateOf(started, row.id)).toBe("live"));
  const again = service.pageTabs.activate!(ownerId, row, "again");
  // TS10: activation always asks a runtime that sleeps tabs to wake the tab; it is awake.
  const resume = await vi.waitFor(() => {
    const sent = runtime
      .receivedCommands()
      .findLast(
        (m) =>
          m.type === "cdp.command" &&
          (m.command as { method?: string }).method === browserHostMethods.resumeTab,
      );
    expect(sent).toBeDefined();
    return sent!;
  });
  runtime.sendServer({ type: "cdp.result", requestId: resume.requestId, result: {} });
  expect(await again).toMatchObject({
    kind: "page",
    sessionId: started,
    surfaceId: row.id,
  });
  // A queued close would have refused that activation as still closing; nothing was sent for it.
  const sentFor = (method: string) =>
    runtime.receivedCommands().some((message) => {
      const command = message.command as
        { method?: string; parameters?: { surfaceId?: string } } | undefined;
      return (
        message.type === "cdp.command" &&
        command?.method === method &&
        command.parameters?.surfaceId === row.id
      );
    });
  expect(sentFor(browserHostMethods.fenceTab)).toBe(false);
  expect(sentFor(browserHostMethods.closeTab)).toBe(false);
});

/*
 * A7: an agent's command answered by an error. One the runtime says came before the command
 * reached the page (`unsent`) is a refusal, and so is an answer that arrived over its limit (the
 * command ran: it fails with the answer's size); one that does not say may have come after its
 * effect, and its outcome is unknown: never failed, never retried by the Home.
 */
const answerOverLimit =
  "The page ran the command, but its answer is 1.1 MiB, over the 1020 KiB limit for one answer, so it exceeds the bounded agent transport and was dropped.";
it.each([
  ["after", undefined],
  ["before", true],
  ["with an answer over its limit after", undefined],
] as const)(
  "tells an agent's command apart by whether its error came %s it reached the page (A7)",
  async (when, unsent) => {
    const keys = generateKeyPairSync("ed25519"),
      runtime = await startFakeRuntime(keys.publicKey, "host-primary", { cdpReplyBudget: true }),
      ownerId = createId("user"),
      repository = new MemoryBrowserRepository(ownerId),
      memory = memoryTabs(),
      service = freshService({
        keys,
        runtime,
        repository,
        tabs: memory.store,
        surfaceState: true,
        tabRestoreVersion: true,
      });
    const descriptor = await service.pageTabs.open(
      { kind: "person", ownerId },
      { kind: "page", guest: true, url: "about:blank" },
      `bind-${when.length}`,
    );
    await memory.add(descriptor);
    const row = memory.rows.get(descriptor.id)!;
    const binding = service.pageTabs.bindBrowserScript!(
      {
        authority: { ownerId, agentBindingId: `run:bind-${when.length}` },
        threadId: createId("thread"),
        signal: new AbortController().signal,
      } as never,
      row,
    );
    void binding.catch(() => undefined);
    const resume = await vi.waitFor(() => {
      const sent = runtime
        .receivedCommands()
        .findLast(
          (m) =>
            m.type === "cdp.command" &&
            (m.command as { method?: string }).method === "Opensteer.resumeTab",
        );
      expect(sent).toBeDefined();
      return sent!;
    });
    expect(resume.replyBudget).toBeDefined();
    runtime.sendServer({
      type: "cdp.error",
      requestId: resume.requestId,
      error:
        unsent === true
          ? {
              code: "conflict",
              message: "This tab is awake, but its page is still loading. Try again shortly.",
              retryable: true,
              unsent: true,
            }
          : when === "after"
            ? // The page went away mid-command: whether it ran is not known.
              { code: "internal", message: "Target closed.", retryable: false }
            : {
                code: "bad_message",
                message: answerOverLimit,
                reason: "browser-reply-limit",
                retryable: false,
              },
    });
    if (when !== "after") {
      const refused = await binding.then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(OpensteerError);
      expect(refused).not.toBeInstanceOf(OperationOutcomeUnknown);
      if (unsent !== true)
        expect(refused).toMatchObject({ reason: "browser-reply-limit", message: answerOverLimit });
    } else await expect(binding).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  },
);

function memoryTabs() {
  const rows = new Map<string, TabRecord>();
  const add = async (write: TabWrite) => {
    const row = {
      url: null,
      profileId: null,
      profileName: null,
      pluginId: null,
      windowId: null,
      windowApp: null,
      pageBinding: null,
      favicon: null,
      iconRef: null,
      previewRef: null,
      previewWidth: null,
      previewHeight: null,
      openerTabId: null,
      generation: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
      closedPosition: null,
      ...write,
    } as TabRecord;
    rows.set(row.id, row);
    return row;
  };
  const tombstones = new Set<string>();
  const close = vi.fn(async (_owner: UserId, ids: readonly string[]) => {
    for (const id of ids) {
      const row = rows.get(id);
      if (row?.profileId === null) {
        rows.delete(id);
        tombstones.add(id);
      } else if (row) row.closedAt = new Date();
    }
    return { tabIds: ids, closed: ids, failed: [] };
  });
  const store = {
    rows: async (owner: UserId, ids: readonly string[]) =>
      [...rows.values()].filter(
        (row) => row.ownerId === owner && !row.closedAt && ids.includes(row.id),
      ),
    closedGuestTabs: async (_owner: UserId, ids: readonly string[]) =>
      new Set(ids.filter((id) => tombstones.has(id))),
    get: async (_owner: UserId, id: string, closed = false) => {
      const row = rows.get(id);
      return row && (closed || !row.closedAt) ? row : null;
    },
    snapshot: async () => ({
      rows: [...rows.values()].filter((row) => !row.closedAt),
      layout: { revision: 1, items: [] },
    }),
    open: add,
    recordPage: async (write: PageWrite) =>
      rows.get(write.id) ?? (tombstones.has(write.id) ? null : await add(write)),
    updatePages: async (_owner: UserId, updates: Parameters<TabStore["updatePages"]>[1]) => {
      const unmatched = new Set<string>();
      for (const { binding, generation, descriptor } of updates) {
        const row = rows.get(binding.surfaceId);
        if (
          !row ||
          row.closedAt ||
          row.generation !== generation ||
          row.pageBinding?.sessionId !== binding.sessionId
        )
          unmatched.add(binding.surfaceId);
        else Object.assign(row, descriptor);
      }
      return { unmatched };
    },
    updatePage: async (
      _owner: UserId,
      id: string,
      _generation: number,
      _binding: unknown,
      descriptor: object,
    ) => {
      Object.assign(rows.get(id) ?? {}, descriptor);
    },
    bindPage: async (
      _owner: UserId,
      id: string,
      generation: number,
      previous: unknown,
      binding: TabRecord["pageBinding"],
    ) => {
      const row = rows.get(id);
      if (
        !row ||
        row.closedAt ||
        row.generation !== generation ||
        JSON.stringify(row.pageBinding) !== JSON.stringify(previous)
      )
        return null;
      row.pageBinding = binding;
      return { ...row };
    },
    close,
    // Nothing here is pinned, so a tab closes with its page.
    isPinned: async () => false,
    pageEnded: async (owner: UserId, id: string) => {
      await close(owner, [id]);
      return true;
    },
  } as unknown as TabStore;
  return { rows, store, add, close };
}

it.each(["register", "inventory", "revoke", "offline", "expire", "close"] as const)(
  "handles a browser opening during startup: %s",
  async (outcome) => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const relay = runnerTarget({ url: runtime.url });
    if (outcome !== "offline" && outcome !== "inventory") repository.mainRunnerId = relay.runnerId;
    let available = false;
    const waiters = new Set<() => void>();
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const service = new BrowserService({
      ...nativeProfileOptions(),
      ...profileStateOptions,
      personal: true,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "host-primary", privateKey: keys.privateKey }),
      targetResolver: {
        pendingAdmission: () => outcome === "inventory",
        placements: () => (available ? relay.placements() : []),
        resolve: (placement) => (available ? relay.resolve(placement) : undefined),
        waitForTarget: (_runnerId, signal) =>
          new Promise<void>((resolve, reject) => {
            const done = () => {
              waiters.delete(done);
              signal.removeEventListener("abort", abort);
              resolve();
            };
            const abort = () => {
              waiters.delete(done);
              signal.removeEventListener("abort", abort);
              reject(signal.reason);
            };
            waiters.add(done);
            signal.addEventListener("abort", abort, { once: true });
            entered();
          }),
      },
    });
    cleanups.push(() => service.close());
    const command = {
      type: "browser.tab.open" as const,
      idempotencyKey: randomUUID(),
      identity: { kind: "guest" as const },
      ...(outcome === "offline" || outcome === "inventory"
        ? { placement: { kind: "runner" as const, runnerId: relay.runnerId } }
        : {}),
    };
    if (outcome === "expire") vi.useFakeTimers();
    try {
      const opening = service.openTab(ownerId, command);
      const settled = opening.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      if (outcome === "offline") {
        expect(await settled).toMatchObject({ error: { reason: "browser-placement-unavailable" } });
      } else {
        await withTimeout(
          Promise.race([
            waiting,
            settled.then(() => {
              throw new Error("Open refused before admission");
            }),
          ]),
          1_000,
          { timeoutError: () => new Error("Open never waited for browser admission") },
        );
        if (outcome === "revoke") {
          eligibleRunners.delete(relay.runnerId);
          available = true;
          for (const done of waiters) done();
          expect(await settled).toMatchObject({
            error: { reason: "browser-placement-unavailable" },
          });
          expect(await repository.listBrowserSessions(ownerId)).toHaveLength(0);
        } else if (outcome === "register" || outcome === "inventory") {
          const duplicate = service.openTab(ownerId, command);
          available = true;
          for (const done of waiters) done();
          const result = await opening;
          expect(await duplicate).toEqual(result);
          expect(await repository.listBrowserSessions(ownerId)).toHaveLength(1);
          expect(repository.tabOpens.size).toBe(1);
        } else if (outcome === "close") {
          await service.close();
          expect(await settled).toMatchObject({ error: { code: "runner_offline" } });
        } else {
          await vi.advanceTimersByTimeAsync(18_000);
          expect(await settled).toMatchObject({ error: { reason: "browser-open.timeout" } });
        }
      }
      expect(waiters.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  },
);

/** The connected agent a selected grant belongs to, and its open work's binding. */
const selectedConnectionId = createId("agentConnection");
const selectedWork = agentWorkBinding(selectedConnectionId, 1);
const selectedAgent = { kind: "agent", connectionId: selectedConnectionId } as const;
/** Under an `everything` grant each binding is its own connection's: its own work's, or a Run's. */
const everythingConnections = new Map<string, AgentConnectionId>();
function bindingConnection(binding: string): AgentConnectionId {
  const work = parseAgentWorkBinding(binding);
  if (work) return work.connectionId;
  let connectionId = everythingConnections.get(binding);
  if (!connectionId)
    everythingConnections.set(binding, (connectionId = createId("agentConnection")));
  return connectionId;
}

/** A connected agent's selected grant, as the Home resolves it for any binding of its lineage. */
class SelectedGrantRepository extends MemoryBrowserRepository {
  granted: readonly BrowserProfileId[] = [];
  /** The execution's effective mode as the resolver reports it now. */
  mode: import("@opensteer/core").ThreadAccessMode = "full-access";
  /** `everything`: one connection per binding, so each binding is its own lineage. */
  scope: "selected" | "everything" = "selected";
  override async resolveResourceAccess(
    input?: Parameters<NonNullable<BrowserSessionRepository["resolveResourceAccess"]>>[0],
  ): ReturnType<NonNullable<BrowserSessionRepository["resolveResourceAccess"]>> {
    const base = await super.resolveResourceAccess();
    if (this.scope === "everything")
      return {
        ...base,
        execution: {
          ...base.execution,
          actor: "agent" as const,
          mode: this.mode,
          agentConnection: {
            agentConnectionId: bindingConnection(input?.agentBindingId ?? "none"),
            grantRevision: 1,
            consentVersion: 2,
            accessMode: "full-access" as const,
            grant: { scope: "everything" as const },
          },
        },
      };
    return {
      ...base,
      execution: {
        ...base.execution,
        actor: "agent" as const,
        mode: this.mode,
        agentConnection: {
          agentConnectionId: selectedConnectionId,
          grantRevision: 2,
          consentVersion: 2,
          accessMode: "full-access" as const,
          grant: {
            scope: "selected" as const,
            tasks: true,
            resources: this.granted.map((profileId) => ({
              kind: "browser-profile" as const,
              profileId,
              access: "read-write" as const,
            })),
          },
        },
      },
    };
  }
}

describe("a connected agent's selected grant admits the exact profile before any browser starts", () => {
  async function setup() {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new SelectedGrantRepository(ownerId);
    const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
    const withdrawn = await repository.createBrowserProfile({ ownerId, name: "Withdrawn" });
    // The grant kept one profile and withdrew the other.
    repository.granted = [kept.id];
    const create = vi.spyOn(repository, "createBrowserSession"),
      bind = vi.spyOn(repository, "bindBrowserTabOpen");
    const service = freshService({ keys, runtime, repository });
    const nothingStarted = () => {
      expect(create).not.toHaveBeenCalled();
      expect(bind).not.toHaveBeenCalled();
      expect(runtime.connectionCount()).toBe(0);
    };
    return { ownerId, kept, withdrawn, service, runtime, create, nothingStarted, repository };
  }
  const refusal = { code: "forbidden", reason: "target-unavailable" };

  it("is told of a page no browser holds only when its tab is in a profile the agent is given", async () => {
    const ownerId = createId("user");
    const repository = new SelectedGrantRepository(ownerId);
    const kept = createId("browserProfile");
    repository.granted = [kept];
    const tabs = new Map<string, BrowserProfileId | null>([
      ["tab_kept", kept],
      ["tab_other", createId("browserProfile")],
      ["tab_guest", null],
    ]);
    const keys = generateKeyPairSync("ed25519");
    const service = freshService({
      keys,
      runtime: await startFakeRuntime(keys.publicKey, "host-primary"),
      repository,
      tabs: {
        get: async (_owner: UserId, tabId: string) =>
          tabs.has(tabId) ? { profileId: tabs.get(tabId) } : null,
      } as unknown as TabStore,
    });
    cleanups.push(async () => service.close());
    const include = (tabId: string) =>
      service.assertPagesIncludable({
        ownerId,
        threadId: createId("thread"),
        pages: [
          BrowserPageContentPartSchema.parse({
            type: "browser-page",
            sessionId: noBrowserSessionId,
            tabId,
            title: "Cart",
            url: "https://shop.example/cart",
          }),
        ],
      });
    await include("tab_kept");
    for (const tabId of ["tab_other", "tab_guest", "tab_unknown"])
      await expect(include(tabId), tabId).rejects.toMatchObject({ code: "forbidden" });
    // The person's own task is told of any page they name.
    vi.spyOn(repository, "resolveResourceAccess").mockImplementation(() =>
      new MemoryBrowserRepository(ownerId).resolveResourceAccess(),
    );
    for (const tabId of ["tab_other", "tab_guest", "tab_unknown"]) await include(tabId);
  });

  it("refuses direct browser connections to a runtime without page lineage", async () => {
    const { ownerId, kept, service } = await setup();
    const authority = { ownerId, agentBindingId: selectedWork, owner: selectedAgent };
    const opened = await service.openAgentSession({ ...authority, profileId: kept.id });
    await expect(
      service.issueStandardCdpTicket({
        authority,
        browserSessionId: opened.session.id,
        mode: "whole-context",
      }),
    ).rejects.toThrow(
      "This device needs a newer version of Opensteer for a direct browser connection. You can still use browser_use.",
    );
  });

  it("answers like a missing target when the direct browser admission loses its profile", async () => {
    const { ownerId, kept, withdrawn, service, repository } = await setup();
    const authority = { ownerId, agentBindingId: selectedWork, owner: selectedAgent };
    const opened = await service.openAgentSession({ ...authority, profileId: kept.id });
    repository.granted = [withdrawn.id];
    const missingSession = createBrowserSessionId();
    const mcp = new OpensteerMcpService({
      callers: {
        authenticate: async () => ({
          kind: "connection",
          key: `connection:${selectedConnectionId}`,
          userId: ownerId,
          connectionId: selectedConnectionId,
          accessMode: "full-access",
          grant: {
            scope: "selected",
            tasks: false,
            resources: [{ kind: "browser-profile", profileId: kept.id, access: "read-write" }],
          },
          grantRevision: 1,
        }),
      },
      store: {
        readTask: async () => null,
        threadOrigins: async () => new Map(),
        requests: { get: async () => null },
      },
      handlers: {
        browser_connect: ({ input, operationKey }) =>
          service.openTab(
            ownerId,
            {
              type: "browser.tab.open",
              sessionId: input.profileId === kept.id ? opened.session.id : missingSession,
              idempotencyKey: operationKey,
            },
            authority,
          ),
      },
    });
    try {
      const call = (profileId: BrowserProfileId) =>
        mcp.callToolResult(
          "selected",
          "browser_connect",
          { profileId },
          { operationKey: profileId },
        );
      const missing = await call(createId("browserProfile"));
      expect(missing).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "not_found" } },
      });
      expect(await call(kept.id)).toEqual(missing);
    } finally {
      await mcp.close();
    }
  });

  it.each([
    ["the withdrawn profile", "withdrawn"],
    ["Guest", "guest"],
  ] as const)("tab_open of %s starts, restores and opens nothing", async (_name, which) => {
    const { ownerId, withdrawn, service, nothingStarted } = await setup();
    await expect(
      service.openTab(
        ownerId,
        {
          type: "browser.tab.open",
          idempotencyKey: `selected-${which}`,
          identity:
            which === "guest" ? { kind: "guest" } : { kind: "profile", profileId: withdrawn.id },
        },
        {
          ownerId,
          agentBindingId: "run:selected-open",
          owner: { kind: "task" as const, threadId: createId("thread") },
        },
      ),
    ).rejects.toMatchObject(
      which === "withdrawn"
        ? { code: "not_found", message: "Browser profile not found." }
        : refusal,
    );
    nothingStarted();
  });

  it.each([
    ["an agent Run, the withdrawn profile", "run:selected-session", "withdrawn"],
    ["an agent Run, Guest", "run:selected-session", "guest"],
    ["an automation occurrence (its CDP opens Guest)", "trigger:selected-occurrence", "guest"],
    ["a Watch activation (its CDP opens Guest)", "watch:selected-activation", "guest"],
  ] as const)(
    "a session for %s is refused before any browser starts",
    async (_name, binding, which) => {
      const { ownerId, withdrawn, service, nothingStarted } = await setup();
      await expect(
        service.openAgentSession({
          agentBindingId: binding,
          ownerId,
          ...(which === "guest" ? { fresh: true as const } : { profileId: withdrawn.id }),
        }),
      ).rejects.toMatchObject(refusal);
      nothingStarted();
      expect(await service.listAgentSessions({ agentBindingId: binding, ownerId })).toEqual([]);
    },
  );

  it.each([
    ["its last browser record", false],
    ["no browser record left", true],
  ] as const)(
    "binding a Guest page restores nothing for a selected grant, with %s",
    async (_name, recordGone) => {
      const keys = generateKeyPairSync("ed25519"),
        runtime = await startFakeRuntime(keys.publicKey, "host-primary"),
        ownerId = createId("user"),
        repository = new SelectedGrantRepository(ownerId),
        memory = memoryTabs();
      const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
      repository.granted = [kept.id];
      const service = freshService({
        keys,
        runtime,
        repository,
        tabs: memory.store,
        tabRestoreVersion: true,
      });
      const descriptor = await service.pageTabs.open(
        { kind: "person", ownerId },
        { kind: "page", guest: true, url: "https://example.com/" },
        "guest-restore",
      );
      await memory.add(descriptor);
      await service.stop(ownerId, descriptor.pageBinding!.sessionId);
      const create = vi.spyOn(repository, "createBrowserSession");
      const connections = runtime.connectionCount();
      if (recordGone) {
        const lookup = repository.getBrowserSessionForOwner.bind(repository);
        vi.spyOn(repository, "getBrowserSessionForOwner").mockImplementation(async (id, owner) =>
          id === descriptor.pageBinding!.sessionId ? null : lookup(id, owner),
        );
      }
      const claims = {
        requestedBy: ownerId,
        runId: createId("run"),
        threadId: createId("thread"),
      } as unknown as import("../agents/run-tool-tokens.js").RunToolScope;
      await expect(service.bindPage(claims, memory.rows.get(descriptor.id)!)).rejects.toMatchObject(
        refusal,
      );
      expect(create).not.toHaveBeenCalled();
      expect(runtime.connectionCount()).toBe(connections);
    },
  );

  it("still opens the profile the grant keeps", async () => {
    const { ownerId, kept, service, runtime, create } = await setup();
    const opened = await service.openAgentSession({
      agentBindingId: "run:selected-kept",
      ownerId,
      profileId: kept.id,
    });
    expect(opened.wasExisting).toBe(false);
    expect(create).toHaveBeenCalledOnce();
    expect(runtime.connectionCount()).toBe(1);
  });

  it.each(["a lowered mode", "a withdrawn profile"] as const)(
    "refuses a write after %s at the attach and at each command, and forwards nothing",
    async (change) => {
      const keys = generateKeyPairSync("ed25519");
      const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
        targetedStreaming: true,
      });
      const ownerId = createId("user");
      const repository = new SelectedGrantRepository(ownerId);
      const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
      repository.granted = [kept.id];
      const service = freshService({ keys, runtime, repository });
      const authority = { agentBindingId: "run:selected-write", ownerId };
      const opened = await service.openAgentSession({ ...authority, profileId: kept.id });
      const cdp = await service.attachCdpForAgent(
        { ...authority, sessionId: opened.session.id },
        () => undefined,
      );
      const forwarded: string[] = [];
      const send = WebSocket.prototype.send;
      vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, ...args) {
        const [data] = args;
        if (typeof data === "string" && JSON.parse(data).type === "cdp.command")
          forwarded.push(data);
        return Reflect.apply(send, this, args);
      });
      // Changed after the attach was admitted and before the command is enqueued.
      if (change === "a lowered mode") repository.mode = "approval-required";
      else repository.granted = [];
      await expect(
        cdp.dispatch({ method: "Runtime.evaluate", params: { expression: "1" } } as never),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        service.attachCdpForAgent({ ...authority, sessionId: opened.session.id }, () => undefined),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(forwarded).toEqual([]);
    },
  );

  it.each(["openAgentSession", "tab_open"] as const)(
    "stops the browser %s started when the profile is withdrawn while it starts",
    async (path) => {
      const { ownerId, kept, withdrawn, service, create, repository } = await setup();
      // Withdrawn after the start check admitted it, before the browser came up; another
      // profile stays granted, so only a check of this exact profile refuses it.
      create.mockImplementationOnce(async (input) => {
        const created = await MemoryBrowserRepository.prototype.createBrowserSession.call(
          repository,
          input,
        );
        repository.granted = [withdrawn.id];
        return created;
      });
      const agent = {
        ownerId,
        agentBindingId: "run:selected-start",
        owner: { kind: "task" as const, threadId: createId("thread") },
      };
      await expect(
        path === "openAgentSession"
          ? service.openAgentSession({ ...agent, profileId: kept.id })
          : service.openTab(
              ownerId,
              {
                type: "browser.tab.open",
                idempotencyKey: "withdrawn-while-starting",
                identity: { kind: "profile", profileId: kept.id },
              },
              agent,
            ),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(create).toHaveBeenCalledOnce();
      const sessionId = create.mock.calls[0]![0].id;
      // The browser it started is stopped, not left running for nobody.
      expect((await repository.getBrowserSessionForOwner(sessionId, ownerId))?.state).toMatch(
        /^(closed|failed)$/,
      );
    },
  );

  it("refuses Guest opens before either connected lineage starts a browser", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new SelectedGrantRepository(ownerId);
    repository.scope = "everything";
    const create = vi.spyOn(repository, "createBrowserSession");
    const service = freshService({ keys, runtime, repository });
    for (const lineage of ["first", "second"]) {
      await expect(
        service.openTab(
          ownerId,
          {
            type: "browser.tab.open",
            idempotencyKey: `guest-${lineage}`,
            identity: { kind: "guest" },
          },
          {
            ownerId,
            agentBindingId: `run:guest-${lineage}`,
            owner: { kind: "task" as const, threadId: createId("thread") },
          },
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
    repository.scope = "selected";
    await expect(
      service.openTab(
        ownerId,
        { type: "browser.tab.open", idempotencyKey: "guest-selected", identity: { kind: "guest" } },
        {
          ownerId,
          agentBindingId: "run:guest-selected",
          owner: { kind: "task" as const, threadId: createId("thread") },
        },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(create).not.toHaveBeenCalled();
  });
});

describe("work under a connection's authority never uses the clipboard or changes a browser permission", () => {
  const sentence =
    "The clipboard is not available to a connected agent. Use Input.insertText to enter text.";
  const permissionSentence = "Browser permissions cannot be changed by a connected agent.";
  const clipboardGrantSentence =
    "Clipboard permissions cannot be granted to a page. Paste with a key chord, or use Input.insertText to enter text.";
  const permissionChanges = [
    ["Browser.grantPermissions", { permissions: ["audioCapture"] }],
    ["Browser.grantPermissions", { permissions: ["videoCapture"] }],
    ["Browser.grantPermissions", { permissions: ["geolocation"] }],
    ["Browser.grantPermissions", { permissions: ["clipboardReadWrite"] }],
    ["Browser.setPermission", { permission: { name: "camera" }, setting: "granted" }],
    ["Browser.resetPermissions", {}],
  ] as const;
  const cmdV = {
    type: "rawKeyDown",
    modifiers: 4,
    key: "v",
    code: "KeyV",
    windowsVirtualKeyCode: 86,
  };
  async function attached(
    repository: MemoryBrowserRepository,
    ownerId: UserId,
    agentBindingId: string,
    connectionCommands = false,
  ) {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const service = freshService({ keys, runtime, repository, connectionCommands });
    cleanups.push(async () => service.close());
    const authority = { agentBindingId, ownerId };
    // A connected agent works only in a saved profile, never in Guest.
    const profile = await repository.createBrowserProfile({ ownerId, name: "Saved" });
    const opened = await service.openAgentSession({ ...authority, profileId: profile.id });
    const cdp = await service.attachCdpForAgent(
      { ...authority, sessionId: opened.session.id },
      () => undefined,
    );
    /** Sends one command and answers it as the browser, returning what reached the runtime. */
    const forwarded = async (method: string, parameters: Record<string, unknown>) => {
      const request = cdp.request({ method, parameters, sessionId: "cdp-page-1" });
      const command = await runtime.nextCommand();
      runtime.sendServer({ type: "cdp.result", requestId: command.requestId, result: {} });
      await request;
      return command.command;
    };
    return { cdp, runtime, forwarded };
  }

  it("refuses a lineage Run's paste, copy, cut and permission changes before anything leaves the Home", async () => {
    const ownerId = createId("user");
    const repository = new SelectedGrantRepository(ownerId);
    repository.scope = "everything";
    const { cdp, runtime } = await attached(repository, ownerId, "run:lineage");
    const refused = [
      ["Input.dispatchKeyEvent", cmdV],
      ["Input.dispatchKeyEvent", { ...cmdV, commands: ["paste"] }],
      ["Input.dispatchKeyEvent", { ...cmdV, key: "c", code: "KeyC", windowsVirtualKeyCode: 67 }],
      ["Input.dispatchKeyEvent", { ...cmdV, modifiers: 2, key: "x", code: "KeyX" }],
      [
        "Target.sendMessageToTarget",
        {
          sessionId: "child",
          message: JSON.stringify({ id: 1, method: "Input.dispatchKeyEvent", params: cmdV }),
        },
      ],
      ...permissionChanges,
      [
        "Target.sendMessageToTarget",
        {
          sessionId: "child",
          message: JSON.stringify({
            id: 2,
            method: "Browser.grantPermissions",
            params: { permissions: ["audioCapture"] },
          }),
        },
      ],
    ] as const;
    const expected = (method: string, index: number) =>
      method === "Input.dispatchKeyEvent" || index === 4 ? sentence : permissionSentence;
    const settled = refused.map(([method, parameters]) =>
      cdp.request({ method, parameters, sessionId: "cdp-page-1" }).then(
        () => "answered",
        (error: unknown) => error,
      ),
    );
    // Nothing of them reached the runtime: the first command it sees is the one sent after them.
    const next = cdp.request({
      method: "Input.dispatchKeyEvent",
      parameters: { type: "rawKeyDown", modifiers: 4, code: "KeyA" },
      sessionId: "cdp-page-1",
    });
    const first = await runtime.nextCommand();
    expect(first.command, "the first command to reach the runtime").toMatchObject({
      method: "Input.dispatchKeyEvent",
      parameters: { code: "KeyA" },
    });
    runtime.sendServer({ type: "cdp.result", requestId: first.requestId, result: {} });
    await next;
    for (const [index, outcome] of (await Promise.all(settled)).entries())
      expect(outcome, refused[index]![0]).toMatchObject({
        code: "forbidden",
        message: expected(refused[index]![0], index),
      });
  });

  it("forwards the person's own Run's paste and permissions as before, but no clipboard grant", async () => {
    const ownerId = createId("user");
    const { cdp, runtime, forwarded } = await attached(
      new MemoryBrowserRepository(ownerId),
      ownerId,
      "run:own",
    );
    await expect(forwarded("Input.dispatchKeyEvent", cmdV)).resolves.toEqual({
      method: "Input.dispatchKeyEvent",
      parameters: cmdV,
      sessionId: "cdp-page-1",
    });
    for (const [method, parameters] of permissionChanges.filter(
      ([, parameters]) => !JSON.stringify(parameters).includes("clipboard"),
    ))
      await expect(forwarded(method, parameters), method).resolves.toMatchObject({ method });
    // A clipboard grant would outlast the Run and serve a connected agent's page script.
    const grants = [
      { permissions: ["clipboardReadWrite"] },
      { permissions: ["geolocation", "clipboardSanitizedWrite"] },
    ].map((parameters) =>
      cdp.request({ method: "Browser.grantPermissions", parameters }).then(
        () => "answered",
        (error: unknown) => error,
      ),
    );
    const next = cdp.request({
      method: "Input.dispatchKeyEvent",
      parameters: { type: "rawKeyDown", code: "KeyA" },
    });
    const first = await runtime.nextCommand();
    expect(first.command, "the first command to reach the runtime").toMatchObject({
      parameters: { code: "KeyA" },
    });
    runtime.sendServer({ type: "cdp.result", requestId: first.requestId, result: {} });
    await next;
    for (const outcome of await Promise.all(grants))
      expect(outcome).toMatchObject({ code: "forbidden", message: clipboardGrantSentence });
  });

  const outsideList = [
    ["Tracing.start", {}, undefined],
    ["SystemInfo.getProcessInfo", {}, undefined],
    ["Storage.getCookies", {}, undefined],
    ["Storage.clearDataForOrigin", { origin: "https://a.test", storageTypes: "all" }, "cdp-page-1"],
    ["ServiceWorker.unregister", { scopeURL: "https://a.test/" }, "cdp-page-1"],
    ["Page.crash", {}, "cdp-page-1"],
    ["Page.close", {}, "cdp-page-1"],
    ["Network.getAllCookies", {}, "cdp-page-1"],
    [
      "Target.sendMessageToTarget",
      {
        sessionId: "child",
        message: JSON.stringify({ id: 1, method: "Storage.clearDataForOrigin", params: {} }),
      },
      "cdp-page-1",
    ],
    [
      "Target.sendMessageToTarget",
      {
        sessionId: "child",
        message: JSON.stringify({
          id: 1,
          method: "Target.setAutoAttach",
          params: { autoAttach: true, waitForDebuggerOnStart: true },
        }),
      },
      "cdp-page-1",
    ],
  ] as const;

  for (const binding of ["run:lineage", "trigger:lineage", "watch:lineage"])
    it(`refuses a connection's ${binding.split(":")[0]} every method outside the standard lists before anything leaves the Home`, async () => {
      const ownerId = createId("user");
      const repository = new SelectedGrantRepository(ownerId);
      repository.scope = "everything";
      const { cdp, runtime } = await attached(repository, ownerId, binding);
      const settled = outsideList.map(([method, parameters, sessionId]) =>
        cdp.request({ method, parameters, ...(sessionId ? { sessionId } : {}) }).then(
          () => "answered",
          (error: unknown) => error,
        ),
      );
      // Listed methods go out, and a page auto-attach goes out limited.
      const next = [
        cdp.request({ method: "Browser.getVersion" }),
        cdp.request({
          method: "Target.setAutoAttach",
          parameters: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
          sessionId: "cdp-page-1",
        }),
      ];
      const seen = [];
      for (let index = 0; index < 2; index++) {
        const command = await runtime.nextCommand();
        seen.push(command.command);
        runtime.sendServer({ type: "cdp.result", requestId: command.requestId, result: {} });
      }
      expect(seen, "the first commands to reach the runtime").toEqual([
        { method: "Browser.getVersion" },
        {
          method: "Target.setAutoAttach",
          parameters: {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
            filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }],
          },
          sessionId: "cdp-page-1",
        },
      ]);
      await Promise.all(next);
      for (const [index, outcome] of (await Promise.all(settled)).entries()) {
        const [method] = outsideList[index]!;
        expect(outcome, `${method} ${index}`).toMatchObject({
          code: "forbidden",
          message:
            index === outsideList.length - 1
              ? "A connected agent sends Target.setAutoAttach to the page itself, not inside Target.sendMessageToTarget."
              : // The exact sentence every door gives for a command outside the list.
                `${index === outsideList.length - 2 ? "Storage.clearDataForOrigin" : method} is not available to a connected agent. Its CDP acts on its own pages through the Accessibility, Console, CSS, Debugger, DOM, DOMSnapshot, Emulation, Fetch, Input, Log, Network, Page, Performance, Runtime, Target domains, and at the browser root only through Target and Browser.getVersion.`,
        });
      }
    });

  it("forwards the person's own Run every method as before", async () => {
    const ownerId = createId("user");
    const { forwarded } = await attached(new MemoryBrowserRepository(ownerId), ownerId, "run:own");
    for (const [method, parameters] of outsideList)
      await expect(forwarded(method, parameters), method).resolves.toMatchObject({
        method,
        parameters,
      });
    await expect(
      forwarded("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true }),
    ).resolves.toMatchObject({ parameters: { autoAttach: true, waitForDebuggerOnStart: true } });
  });

  const malformedNested = {
    array: ['{"id":1,"method":"Page.crash","params":{}}'],
    object: { id: 1, method: "Page.crash", params: {} },
    unparsable: '{"id":1,"method":',
    "non-string method": '{"id":1,"method":["Page.crash"]}',
  } as const;

  for (const [who, binding] of [
    ["a connection's Run", "run:lineage"],
    ["the person's own Run", "run:own"],
  ] as const)
    it(`refuses ${who} a nested message that is not a JSON string of one command, before anything leaves the Home`, async () => {
      const ownerId = createId("user");
      const repository =
        binding === "run:own"
          ? new MemoryBrowserRepository(ownerId)
          : Object.assign(new SelectedGrantRepository(ownerId), { scope: "everything" as const });
      const { cdp, runtime } = await attached(repository, ownerId, binding);
      const settled = Object.values(malformedNested).map((message) =>
        cdp
          .request({
            method: "Target.sendMessageToTarget",
            parameters: { sessionId: "child", message },
            sessionId: "cdp-page-1",
          })
          .then(
            () => "answered",
            (error: unknown) => error,
          ),
      );
      const next = cdp.request({ method: "Browser.getVersion" });
      const first = await runtime.nextCommand();
      expect(first.command, "the first command to reach the runtime").toEqual({
        method: "Browser.getVersion",
      });
      runtime.sendServer({ type: "cdp.result", requestId: first.requestId, result: {} });
      await next;
      for (const [index, outcome] of (await Promise.all(settled)).entries())
        expect(outcome, Object.keys(malformedNested)[index]).toMatchObject({
          code: "forbidden",
          message: "Invalid nested CDP message.",
        });
    });

  it("tells a runtime that holds the rules itself which commands are a connection's", async () => {
    const send = async (binding: string, connectionCommands: boolean) => {
      const ownerId = createId("user");
      const repository =
        binding === "run:own"
          ? new MemoryBrowserRepository(ownerId)
          : Object.assign(new SelectedGrantRepository(ownerId), { scope: "everything" as const });
      const { cdp, runtime } = await attached(repository, ownerId, binding, connectionCommands);
      const request = cdp.request({ method: "Browser.getVersion" });
      const command = await runtime.nextCommand();
      runtime.sendServer({ type: "cdp.result", requestId: command.requestId, result: {} });
      await request;
      return command.connection;
    };
    expect(await send("run:lineage", true)).toBe(true);
    expect(await send(selectedWork, true)).toBe(true);
    // The person's own work, and any runtime that does not say it holds them, are sent nothing new.
    expect(await send("run:own", true)).toBeUndefined();
    expect(await send("run:lineage", false)).toBeUndefined();
  });

  it("checks authority, session ownership, and device access once per dispatched CDP command", async () => {
    const ownerId = createId("user");
    const repository = new SelectedGrantRepository(ownerId);
    repository.scope = "everything";
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const requireAgentAccess = vi.fn(async () => undefined);
    const service = freshService({ keys, runtime, repository, requireAgentAccess });
    cleanups.push(async () => service.close());
    const authority = { agentBindingId: selectedWork, ownerId };
    const profile = await repository.createBrowserProfile({ ownerId, name: "Saved" });
    const opened = await service.openAgentSession({ ...authority, profileId: profile.id });
    const cdp = await service.attachCdpForAgent(
      { ...authority, sessionId: opened.session.id },
      () => undefined,
    );
    const resolveAccess = vi.spyOn(repository, "resolveResourceAccess");
    const getSession = vi.spyOn(repository, "getBrowserSessionForOwner");
    requireAgentAccess.mockClear();

    const request = cdp.request({ method: "Browser.getVersion" });
    const command = await runtime.nextCommand();
    runtime.sendServer({ type: "cdp.result", requestId: command.requestId, result: {} });
    await request;

    expect(resolveAccess).toHaveBeenCalledTimes(1);
    expect(getSession).toHaveBeenCalledTimes(1);
    expect(requireAgentAccess).toHaveBeenCalledTimes(1);
  });

  it("refuses a CDP command when the session profile is deleted during resolveResourceAccess", async () => {
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const service = freshService({ keys, runtime, repository });
    cleanups.push(async () => service.close());
    const authority = { agentBindingId: `run:${createId("run")}`, ownerId };
    const profile = await repository.createBrowserProfile({ ownerId, name: "Saved" });
    const opened = await service.openAgentSession({ ...authority, profileId: profile.id });
    const cdp = await service.attachCdpForAgent(
      { ...authority, sessionId: opened.session.id },
      () => undefined,
    );

    let profileDeleted = false;
    const origGetSession = repository.getBrowserSessionForOwner.bind(repository);
    vi.spyOn(repository, "getBrowserSessionForOwner").mockImplementation(async (id, owner) =>
      profileDeleted ? null : origGetSession(id, owner),
    );
    const origResolve = repository.resolveResourceAccess.bind(repository);
    vi.spyOn(repository, "resolveResourceAccess").mockImplementation(async (...args) => {
      const result = await origResolve(...args);
      profileDeleted = true;
      return result;
    });

    const forwardedBefore = runtime.receivedCommands().length;
    await expect(cdp.dispatch({ method: "Browser.getVersion" })).rejects.toThrow();
    expect(runtime.receivedCommands()).toHaveLength(forwardedBefore);
  });

  it("brands owned session records via loadOwnedBrowserSession and exposes no unchecked boolean on admitAgentBrowser", async () => {
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const service = freshService({ keys, runtime, repository });
    cleanups.push(async () => service.close());
    const authority = { agentBindingId: `run:${createId("run")}`, ownerId };
    const profile = await repository.createBrowserProfile({ ownerId, name: "Saved" });
    const opened = await service.openAgentSession({ ...authority, profileId: profile.id });

    const owned = await loadOwnedBrowserSession(repository, opened.session.id, ownerId);
    expect(owned?.id).toBe(opened.session.id);
    const acceptOwned = (record: OwnedBrowserSessionRecord) => record.id;
    expect(acceptOwned(owned!)).toBe(opened.session.id);
    const unbranded = (await repository.listBrowserSessions(ownerId))[0]!;
    // @ts-expect-error An unverified BrowserSessionRecord cannot be treated as an OwnedBrowserSessionRecord.
    acceptOwned(unbranded);
    void (() =>
      service.admitAgentBrowser(
        authority,
        "read-write",
        [unbranded],
        repository,
        false,
        undefined,
        undefined,
        // @ts-expect-error Public admitAgentBrowser accepts no unchecked ownedRecordsVerified boolean.
        true,
      ));
  });

  it.each(["agent", "run"] as const)(
    "refuses a second CDP command when grant, device switch, or profile changes between commands (%s binding)",
    async (bindingKind) => {
      const startSession = async (
        requireAgentAccess: (runnerId: RunnerId) => Promise<void> = async () => undefined,
      ) => {
        const ownerId = createId("user");
        const repository = new SelectedGrantRepository(ownerId);
        const profile = await repository.createBrowserProfile({ ownerId, name: "Saved" });
        const other = await repository.createBrowserProfile({ ownerId, name: "Other" });
        repository.granted = [profile.id];
        const keys = generateKeyPairSync("ed25519");
        const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
        const service = freshService({ keys, runtime, repository, requireAgentAccess });
        cleanups.push(async () => service.close());
        const authority = {
          agentBindingId: bindingKind === "agent" ? selectedWork : `run:${createId("run")}`,
          ownerId,
        };
        const opened = await service.openAgentSession({ ...authority, profileId: profile.id });
        const cdp = await service.attachCdpForAgent(
          { ...authority, sessionId: opened.session.id },
          () => undefined,
        );
        const first = cdp.request({ method: "Browser.getVersion" });
        const cmd = await runtime.nextCommand();
        runtime.sendServer({ type: "cdp.result", requestId: cmd.requestId, result: {} });
        await first;
        return { ownerId, repository, profile, other, runtime, service, authority, opened, cdp };
      };

      // 1. Grant narrowed between two commands on the same session.
      {
        const { repository, other, runtime, cdp } = await startSession();
        const before = runtime.receivedCommands().length;
        repository.granted = [other.id];
        await expect(cdp.dispatch({ method: "Browser.getVersion" })).rejects.toMatchObject(
          bindingKind === "agent"
            ? { code: "not_found", message: "Tab not found." }
            : { code: "forbidden" },
        );
        expect(runtime.receivedCommands()).toHaveLength(before);
      }

      // 2. Device switch turned off between two commands on the same session.
      {
        let deviceOff = false;
        const machineId = DeviceIdSchema.parse(createId("device"));
        const { runtime, cdp } = await startSession(async () => {
          if (deviceOff) throw new DeviceAccessRefusal("device-access-off", machineId, "browser");
        });
        const before = runtime.receivedCommands().length;
        deviceOff = true;
        await expect(cdp.dispatch({ method: "Browser.getVersion" })).rejects.toMatchObject({
          code: "forbidden",
          reason: "device-access-off",
        });
        expect(runtime.receivedCommands()).toHaveLength(before);
      }

      // 3. Profile removed between two commands on the same session.
      {
        const { repository, runtime, cdp } = await startSession();
        const before = runtime.receivedCommands().length;
        vi.spyOn(repository, "getBrowserSessionForOwner").mockResolvedValue(null);
        await expect(cdp.dispatch({ method: "Browser.getVersion" })).rejects.toThrow();
        expect(runtime.receivedCommands()).toHaveLength(before);
      }
    },
  );

  it("refuses an ended Run's late CDP command when device access is off", async () => {
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    let deviceOff = false;
    const machineId = DeviceIdSchema.parse(createId("device"));
    const service = freshService({
      keys,
      runtime,
      repository,
      requireAgentAccess: async () => {
        if (deviceOff) throw new DeviceAccessRefusal("device-access-off", machineId, "browser");
      },
    });
    cleanups.push(async () => service.close());
    const authority = { agentBindingId: `run:${createId("run")}`, ownerId };
    const profile = await repository.createBrowserProfile({ ownerId, name: "Saved" });
    const opened = await service.openAgentSession({ ...authority, profileId: profile.id });
    const cdp = await service.attachCdpForAgent(
      { ...authority, sessionId: opened.session.id },
      () => undefined,
    );
    await service.detachAgentSessionsForBinding(authority.agentBindingId);
    const before = runtime.receivedCommands().length;
    deviceOff = true;
    await expect(cdp.dispatch({ method: "Browser.getVersion" })).rejects.toMatchObject({
      code: "forbidden",
      reason: "device-access-off",
    });
    expect(runtime.receivedCommands()).toHaveLength(before);
  });

  it("answers not_found before device-offline on issueStandardCdpTicket for a tab outside a selected grant", async () => {
    const ownerId = createId("user");
    const repository = new SelectedGrantRepository(ownerId);
    const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
    const hidden = await repository.createBrowserProfile({ ownerId, name: "Hidden" });
    repository.granted = [kept.id, hidden.id];
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    let offline = false;
    const machineId = DeviceIdSchema.parse(createId("device"));
    const service = freshService({
      keys,
      runtime,
      repository,
      requireAgentAccess: async () => {
        if (offline)
          throw new DeviceAccessRefusal("device-offline", machineId, "browser", "Work Mac");
      },
    });
    cleanups.push(async () => service.close());
    const authority = { agentBindingId: selectedWork, ownerId, owner: selectedAgent };
    const opened = await service.openAgentSession({ ...authority, profileId: hidden.id });
    repository.granted = [kept.id];
    offline = true;

    await expect(
      service.issueStandardCdpTicket({
        authority,
        browserSessionId: opened.session.id,
        mode: "whole-context",
      }),
    ).rejects.toMatchObject({
      code: "not_found",
      message: "Tab not found.",
    });
  });

  it("skips duplicate agent use writes for consecutive holds by the same binding and writes again when another actor intervenes", async () => {
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const service = freshService({ keys, runtime, repository });
    cleanups.push(async () => service.close());
    const profile = await repository.createBrowserProfile({ ownerId, name: "Shared" });
    const recordUse = vi.spyOn(repository, "recordAgentBrowserUse");
    const bindingA = { agentBindingId: `run:${createId("run")}`, ownerId };
    const bindingB = { agentBindingId: `run:${createId("run")}`, ownerId };

    const opened = await service.openAgentSession({ ...bindingA, profileId: profile.id });
    const countAfterOpen = recordUse.mock.calls.length;
    expect(countAfterOpen).toBe(1);

    const cdpA = await service.attachCdpForAgent(
      { ...bindingA, sessionId: opened.session.id },
      () => undefined,
    );
    expect(recordUse.mock.calls.length).toBe(countAfterOpen);

    const reopened = await service.openAgentSession({
      ...bindingA,
      sessionId: opened.session.id,
    });
    expect(reopened.session.id).toBe(opened.session.id);
    expect(recordUse.mock.calls.length).toBe(countAfterOpen);

    const cdpB = await service.attachCdpForAgent(
      { ...bindingB, sessionId: opened.session.id },
      () => undefined,
    );
    expect(recordUse.mock.calls.length).toBe(countAfterOpen + 1);

    await service.openAgentSession({ ...bindingA, sessionId: opened.session.id });
    expect(recordUse.mock.calls.length).toBe(countAfterOpen + 2);

    cdpA.close();
    cdpB.close();
  });

  it("refuses bindPage and openAgentTab when the Run's mode is lowered while #holdForAgent awaits attachBrowserSession", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new SelectedGrantRepository(ownerId);
    const memory = memoryTabs();
    const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
    const keptTwo = await repository.createBrowserProfile({ ownerId, name: "Kept Two" });
    repository.granted = [kept.id, keptTwo.id];
    const service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      tabRestoreVersion: true,
    });
    cleanups.push(async () => service.close());

    const descriptor = await service.pageTabs.open(
      { kind: "person", ownerId },
      { kind: "page", profileId: kept.id, url: "https://example.com/" },
      "mode-lower-bind",
    );
    await memory.add(descriptor);

    // 1. bindPage: lower mode during #holdForAgent's attachBrowserSession await.
    const enteredBind = Promise.withResolvers<void>();
    const releaseBind = Promise.withResolvers<void>();
    const originalAttach = repository.attachBrowserSession.bind(repository);
    vi.spyOn(repository, "attachBrowserSession").mockImplementationOnce(async (input) => {
      enteredBind.resolve();
      await releaseBind.promise;
      return originalAttach(input);
    });
    const claims = {
      requestedBy: ownerId,
      runId: createId("run"),
      threadId: createId("thread"),
    } as unknown as import("../agents/run-tool-tokens.js").RunToolScope;
    const binding = service.bindPage(claims, memory.rows.get(descriptor.id)!);
    await enteredBind.promise;
    repository.mode = "approval-required";
    releaseBind.resolve();
    await expect(binding).rejects.toMatchObject({
      code: "forbidden",
      message:
        "Raw browser control cannot pause for approval. Use browser_use to submit one script for review.",
    });

    // 2. openAgentTab: lower mode during #holdForAgent's attachBrowserSession await.
    repository.mode = "full-access";
    const enteredOpen = Promise.withResolvers<void>();
    const releaseOpen = Promise.withResolvers<void>();
    vi.spyOn(repository, "attachBrowserSession").mockImplementationOnce(async (input) => {
      enteredOpen.resolve();
      await releaseOpen.promise;
      return originalAttach(input);
    });
    const opening = service.openAgentTab(
      {
        ownerId,
        agentBindingId: `run:${createId("run")}`,
        owner: { kind: "task" as const, threadId: createId("thread") },
      },
      {
        identity: { kind: "profile", profile: keptTwo.id },
        operationKey: "mode-lower-open-agent-tab",
      },
    );
    await enteredOpen.promise;
    repository.mode = "approval-required";
    releaseOpen.resolve();
    await expect(opening).rejects.toMatchObject({
      code: "forbidden",
      message:
        "Raw browser control cannot pause for approval. Use browser_use to submit one script for review.",
    });
  });

  it("refuses bindPage when the Run's mode is lowered while pageTabs.admitted awaits", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new SelectedGrantRepository(ownerId);
    const memory = memoryTabs();
    const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
    repository.granted = [kept.id];
    const service = freshService({
      keys,
      runtime,
      repository,
      tabs: memory.store,
      tabRestoreVersion: true,
    });
    cleanups.push(async () => service.close());

    const descriptor = await service.pageTabs.open(
      { kind: "person", ownerId },
      { kind: "page", profileId: kept.id, url: "https://example.com/" },
      "mode-lower-admitted",
    );
    await memory.add(descriptor);

    const recordUse = vi.spyOn(repository, "recordAgentBrowserUse");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalAdmitted = service.pageTabs.admitted!;
    vi.spyOn(service.pageTabs, "admitted").mockImplementationOnce(async (write) => {
      entered.resolve();
      await release.promise;
      return originalAdmitted(write);
    });
    const claims = {
      requestedBy: ownerId,
      runId: createId("run"),
      threadId: createId("thread"),
    } as unknown as import("../agents/run-tool-tokens.js").RunToolScope;

    const binding = service.bindPage(claims, memory.rows.get(descriptor.id)!);
    await entered.promise;
    repository.mode = "approval-required";
    release.resolve();
    await expect(binding).rejects.toMatchObject({
      code: "forbidden",
      message:
        "Raw browser control cannot pause for approval. Use browser_use to submit one script for review.",
    });
    expect(recordUse.mock.calls.filter(([input]) => input.tabId !== null)).toEqual([]);
  });

  it("records usage again when the same Run revisits an earlier session after holding another session", async () => {
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const service = freshService({ keys, runtime, repository });
    cleanups.push(async () => service.close());
    const profileOne = await repository.createBrowserProfile({ ownerId, name: "First" });
    const profileTwo = await repository.createBrowserProfile({ ownerId, name: "Second" });
    const recordUse = vi.spyOn(repository, "recordAgentBrowserUse");
    const runBinding = { agentBindingId: `run:${createId("run")}`, ownerId };

    const first = await service.openAgentSession({ ...runBinding, profileId: profileOne.id });
    const second = await service.openAgentSession({ ...runBinding, profileId: profileTwo.id });
    await service.openAgentSession({ ...runBinding, sessionId: first.session.id });

    expect(recordUse.mock.calls.map(([input]) => input.sessionId)).toEqual([
      first.session.id,
      second.session.id,
      first.session.id,
    ]);
  });

  it("records usage again when a Run re-holds a session after a per-command use in another session", async () => {
    const ownerId = createId("user");
    const runId = createId("run");
    const threadId = createId("thread");
    const repository = new MemoryBrowserRepository(ownerId);
    const backing: BrowserSessionRepository = repository;
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const service = freshService({ keys, runtime, repository });
    cleanups.push(async () => service.close());
    const profileOne = await repository.createBrowserProfile({ ownerId, name: "First" });
    const profileTwo = await repository.createBrowserProfile({ ownerId, name: "Second" });
    const runBinding = { agentBindingId: `run:${runId}`, ownerId };
    vi.spyOn(backing, "resolvePlaceActors").mockResolvedValue([
      {
        agentBindingId: runBinding.agentBindingId,
        ownerId,
        runId,
        owner: { kind: "task" as const, threadId },
        generation: 1,
        lineageThreadIds: [threadId],
      },
    ]);
    const recordUse = vi.spyOn(repository, "recordAgentBrowserUse");

    const first = await service.openAgentSession({ ...runBinding, profileId: profileOne.id });
    const cdpFirst = await service.attachCdpForAgent(
      { ...runBinding, sessionId: first.session.id },
      () => undefined,
    );
    const second = await service.openAgentSession({ ...runBinding, profileId: profileTwo.id });

    runtime.publishTabs({
      surfaces: [
        {
          id: "page-1",
          active: true,
          title: "First",
          url: "https://first.example/",
          geometryRevision: 1,
        },
      ],
    });
    const attachRequest = cdpFirst.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "page-1", flatten: true },
    });
    const forwarded = await runtime.nextCommand();
    expect(forwarded).toMatchObject({
      type: "cdp.command",
      command: { method: "Target.attachToTarget" },
    });
    runtime.sendServer({
      type: "cdp.result",
      requestId: forwarded.requestId,
      result: { sessionId: "cdp-page-1", surfaceId: "page-1" },
    });
    await attachRequest;
    await vi.waitFor(() =>
      expect(recordUse.mock.calls.map(([input]) => input.sessionId)).toEqual([
        first.session.id,
        second.session.id,
        first.session.id,
      ]),
    );

    await service.openAgentSession({ ...runBinding, sessionId: second.session.id });
    expect(recordUse.mock.calls.map(([input]) => input.sessionId)).toEqual([
      first.session.id,
      second.session.id,
      first.session.id,
      second.session.id,
    ]);
    cdpFirst.close();
  });

  it("gates Extensions.loadUnpacked and Extensions.uninstall on Rule 1 Full access standing (2b)", async () => {
    const ownerId = createId("user");
    const runId = createId("run");
    const threadId = createId("thread");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const service = freshService({ keys, runtime, repository });
    cleanups.push(async () => service.close());
    const profile = await repository.createBrowserProfile({ ownerId, name: "Extensions Profile" });
    const runBinding = { agentBindingId: `run:${runId}`, ownerId };

    let standing: {
      actor: "native" | "agent";
      mode: "full-access" | "auto" | "approval-required";
      agentConnection: {
        agentConnectionId: string;
        grant: { scope: "everything" };
        grantRevision: number;
        consentVersion: number;
        accessMode: "full-access";
        bridgeSenders: null;
      } | null;
    } = { actor: "native", mode: "full-access", agentConnection: null };

    repository.resolveResourceAccess = async () => ({
      access: "read-write",
      runAccess: "read-write",
      grantAccess: "read-write",
      execution: {
        ownerUserId: ownerId,
        subject: { kind: "binding", bindingId: runBinding.agentBindingId },
        actor: standing.actor,
        threadId,
        runId,
        agentConnection: standing.agentConnection,
        taskMode: standing.mode,
        runMode: standing.mode,
        mode: standing.mode,
      },
    });

    const opened = await service.openAgentSession({ ...runBinding, profileId: profile.id });
    const cdp = await service.attachCdpForAgent(
      { ...runBinding, sessionId: opened.session.id },
      () => undefined,
    );

    // Full access native Run on person's own lineage: carries manageExtensions: true for mutations.
    const loadReq = cdp.request({
      method: "Extensions.loadUnpacked",
      parameters: { path: "/tmp/ext" },
    });
    const loadForward = await runtime.nextCommand();
    expect(loadForward).toMatchObject({
      type: "cdp.command",
      manageExtensions: true,
      command: { method: "Extensions.loadUnpacked", parameters: { path: "/tmp/ext" } },
    });
    runtime.sendServer({
      type: "cdp.result",
      requestId: loadForward.requestId,
      result: { id: "a".repeat(32) },
    });
    expect(await loadReq).toEqual({ id: "a".repeat(32) });

    // Non-mutating Extensions.getExtensions does NOT set manageExtensions.
    const listReq = cdp.request({ method: "Extensions.getExtensions" });
    const listForward = await runtime.nextCommand();
    expect(listForward).toMatchObject({
      type: "cdp.command",
      command: { method: "Extensions.getExtensions" },
    });
    expect("manageExtensions" in listForward && listForward.manageExtensions).toBeFalsy();
    runtime.sendServer({
      type: "cdp.result",
      requestId: listForward.requestId,
      result: { extensions: [] },
    });
    expect(await listReq).toEqual({ extensions: [] });

    // Auto mode Run: refused at Host before reaching the runtime.
    standing = { actor: "native", mode: "auto", agentConnection: null };
    await expect(
      cdp.request({ method: "Extensions.loadUnpacked", parameters: { path: "/tmp/ext" } }),
    ).rejects.toThrow(/Full access/u);
    await expect(
      cdp.request({ method: "Extensions.uninstall", parameters: { id: "a".repeat(32) } }),
    ).rejects.toThrow(/Full access/u);

    // Run under a connected agent's lineage (even at full-access): refused with Rule 5 neutral message.
    const connectedRunId = createId("run");
    const connectedBinding = { agentBindingId: `run:${connectedRunId}`, ownerId };
    standing = {
      actor: "agent",
      mode: "full-access",
      agentConnection: {
        agentConnectionId: `acn_${randomUUID()}`,
        grant: { scope: "everything" },
        grantRevision: 1,
        consentVersion: 1,
        accessMode: "full-access",
        bridgeSenders: null,
      },
    };
    const connectedOpened = await service.openAgentSession({
      ...connectedBinding,
      profileId: profile.id,
    });
    const connectedCdp = await service.attachCdpForAgent(
      { ...connectedBinding, sessionId: connectedOpened.session.id },
      () => undefined,
    );
    await expect(
      connectedCdp.request({ method: "Extensions.loadUnpacked", parameters: { path: "/tmp/ext" } }),
    ).rejects.toThrow(/Extensions\.loadUnpacked is not available to a connected agent/u);
    await expect(connectedCdp.request({ method: "Extensions.getExtensions" })).rejects.toThrow(
      /Extensions\.getExtensions is not available to a connected agent/u,
    );

    // S-c & S4: root-state Target.* events naming chrome-extension: targets AND subsequent no-URL
    // Target.targetDestroyed / Target.detachedFromTarget events for those hidden IDs never reach a
    // connectionWork subscriber.
    const rootEvents: unknown[] = [];
    const connectedRoot = await service.attachCdpForAgent(
      { ...connectedBinding, sessionId: connectedOpened.session.id },
      (event) => rootEvents.push(event),
    );
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.targetCreated",
        parameters: {
          targetInfo: {
            targetId: "ext-target",
            type: "service_worker",
            url: `chrome-extension://${"a".repeat(32)}/worker.js`,
          },
        },
        sequence: 1,
      },
    });
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.detachedFromTarget",
        parameters: { sessionId: "ext-sess", targetId: "ext-target" },
        sequence: 2,
      },
    });
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.targetDestroyed",
        parameters: { targetId: "ext-target" },
        sequence: 3,
      },
    });
    // S-c: an extension target created BEFORE this subscription started also has its no-URL
    // destroy/detach events dropped because only targets shown with a non-extension URL pass.
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.targetDestroyed",
        parameters: { targetId: "preexisting-ext-target" },
        sequence: 4,
      },
    });
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.targetCreated",
        parameters: {
          targetInfo: { targetId: "web-target", type: "page", url: "https://example.test/" },
        },
        sequence: 5,
      },
    });
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.targetDestroyed",
        parameters: { targetId: "web-target" },
        sequence: 6,
      },
    });
    await vi.waitFor(() => expect(rootEvents).toHaveLength(2));
    expect(JSON.stringify(rootEvents)).not.toContain("chrome-extension:");
    expect(JSON.stringify(rootEvents)).not.toContain("ext-target");
    expect(JSON.stringify(rootEvents)).not.toContain("preexisting-ext-target");
    expect(JSON.stringify(rootEvents)).toContain("web-target");

    // F1: manual attach to an already-admitted web page without prior Target.targetCreated must
    // still receive its Target.detachedFromTarget and Target.targetDestroyed terminal events.
    const request = connectedRoot.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "already-admitted-web-page", flatten: true },
    });
    const forward = await runtime.nextCommand();
    expect(forward).toMatchObject({
      type: "cdp.command",
      command: { method: "Target.attachToTarget" },
    });
    runtime.sendServer({
      type: "cdp.result",
      requestId: forward.requestId,
      result: { sessionId: "cdp_manual" },
    });
    await expect(request).resolves.toEqual({ sessionId: "cdp_manual" });
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.detachedFromTarget",
        parameters: { targetId: "already-admitted-web-page", sessionId: "cdp_manual" },
        sequence: 7,
      },
    });
    await vi.waitFor(() =>
      expect(rootEvents).toContainEqual(
        expect.objectContaining({
          method: "Target.detachedFromTarget",
          parameters: { targetId: "already-admitted-web-page", sessionId: "cdp_manual" },
        }),
      ),
    );
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.targetDestroyed",
        parameters: { targetId: "already-admitted-web-page" },
        sequence: 8,
      },
    });
    await vi.waitFor(() =>
      expect(rootEvents).toContainEqual(
        expect.objectContaining({
          method: "Target.targetDestroyed",
          parameters: { targetId: "already-admitted-web-page" },
        }),
      ),
    );

    // F1 race: Target.detachedFromTarget arriving BEFORE the Target.attachToTarget reply settles
    // is still delivered once the attach succeeds, while an unseen extension detach during a
    // failed attach is never leaked.
    const earlyAttach = connectedRoot.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "early-detach-page", flatten: true },
    });
    const earlyForward = await runtime.nextCommand();
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.detachedFromTarget",
        parameters: { targetId: "early-detach-page", sessionId: "cdp_early" },
        sequence: 9,
      },
    });
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.detachedFromTarget",
        parameters: { targetId: "unseen-ext-during-race", sessionId: "ext_other_sess" },
        sequence: 10,
      },
    });
    runtime.sendServer({
      type: "cdp.result",
      requestId: earlyForward.requestId,
      result: { sessionId: "cdp_early" },
    });
    await expect(earlyAttach).resolves.toEqual({ sessionId: "cdp_early" });
    await vi.waitFor(() =>
      expect(rootEvents).toContainEqual(
        expect.objectContaining({
          method: "Target.detachedFromTarget",
          parameters: { targetId: "early-detach-page", sessionId: "cdp_early" },
        }),
      ),
    );
    expect(JSON.stringify(rootEvents)).not.toContain("unseen-ext-during-race");
    expect(JSON.stringify(rootEvents)).not.toContain("ext_other_sess");

    // A rejected attach for an unseen extension target must not leak its terminal events either.
    const rejectedAttach = connectedRoot.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "unseen-ext-refused", flatten: true },
    });
    const rejectedForward = await runtime.nextCommand();
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.targetDestroyed",
        parameters: { targetId: "unseen-ext-refused" },
        sequence: 11,
      },
    });
    runtime.sendServer({
      type: "cdp.error",
      requestId: rejectedForward.requestId,
      error: {
        code: "not_found",
        message: "CDP target is not available here.",
        retryable: false,
        unsent: true,
      },
    });
    await expect(rejectedAttach).rejects.toThrow(/CDP target is not available here/u);
    expect(JSON.stringify(rootEvents)).not.toContain("unseen-ext-refused");

    connectedRoot.close();
    connectedCdp.close();
    cdp.close();
  });

  it("delivers scoped script-attachment terminal events without prior discovery (F1)", async () => {
    const ownerId = createId("user");
    const runId = createId("run");
    const threadId = createId("thread");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      scriptAttachments: true,
    });
    const service = freshService({
      keys,
      runtime,
      repository,
      connectionCommands: true,
      surfaceState: true,
    });
    cleanups.push(async () => service.close());
    const profile = await repository.createBrowserProfile({ ownerId, name: "Script F1 Profile" });
    const connectedBinding = { agentBindingId: `run:${runId}`, ownerId };
    repository.resolveResourceAccess = async () => ({
      access: "read-write",
      runAccess: "read-write",
      grantAccess: "read-write",
      execution: {
        ownerUserId: ownerId,
        subject: { kind: "binding", bindingId: connectedBinding.agentBindingId },
        actor: "agent",
        threadId,
        runId,
        agentConnection: {
          agentConnectionId: `acn_${randomUUID()}`,
          grant: { scope: "everything" },
          grantRevision: 1,
          consentVersion: 1,
          accessMode: "full-access",
          bridgeSenders: null,
        },
        taskMode: "full-access",
        runMode: "full-access",
        mode: "full-access",
      },
    });
    const opened = await service.openAgentSession({ ...connectedBinding, profileId: profile.id });
    const scriptEvents: unknown[] = [];
    const scriptTabId = BrowserSurfaceIdSchema.parse("tab_f1");
    const connectedScript = await service.attachCdpForAgent(
      {
        ...connectedBinding,
        sessionId: opened.session.id,
        scriptTabId,
      },
      (event) => scriptEvents.push(event),
    );
    const nextCdpCommand = async () => {
      for (;;) {
        const command = await runtime.nextCommand();
        if (command.type === "cdp.command") return command;
      }
    };
    const scriptResumeDispatch = connectedScript.dispatch(
      {
        method: browserHostMethods.resumeTab,
        parameters: { surfaceId: scriptTabId },
      },
      {
        maxBytes: 65_536,
        maxDepth: 16,
        maxEntries: 64,
        eventBudget: { maxBytes: 65_536, maxDepth: 16, maxEntries: 64 },
      },
    );
    const scriptResumeForward = await nextCdpCommand();
    const scriptAttachmentId = scriptResumeForward.scriptAttachmentId;
    expect(scriptAttachmentId).toEqual(expect.any(String));
    runtime.sendServer({
      type: "cdp.result",
      requestId: scriptResumeForward.requestId,
      result: { targetId: "script-root-target" },
    });
    await expect((await scriptResumeDispatch).result).resolves.toEqual({
      targetId: "script-root-target",
    });
    runtime.sendServer({
      type: "cdp.event",
      event: {
        scriptAttachmentId,
        method: "Target.targetDestroyed",
        parameters: { targetId: "script-root-target" },
        sequence: 1,
      },
    });
    runtime.sendServer({
      type: "cdp.event",
      event: {
        scriptAttachmentId,
        method: "Target.detachedFromTarget",
        parameters: { targetId: "script-root-target", sessionId: "cdp_script_session" },
        sequence: 2,
      },
    });
    await vi.waitFor(() => {
      expect(scriptEvents).toContainEqual(
        expect.objectContaining({
          method: "Target.targetDestroyed",
          parameters: { targetId: "script-root-target" },
        }),
      );
      expect(scriptEvents).toContainEqual(
        expect.objectContaining({
          method: "Target.detachedFromTarget",
          parameters: { targetId: "script-root-target", sessionId: "cdp_script_session" },
        }),
      );
    });
    connectedScript.close();
  });

  it("refuses a script's close of the page a pinned tab shows, before anything is sent", async () => {
    const ownerId = createId("user");
    const runId = createId("run");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      scriptAttachments: true,
    });
    const scriptTabId = BrowserSurfaceIdSchema.parse("tab_pinned");
    let pinned = true;
    const { store } = memoryTabs();
    store.isPinned = async (owner, tabId) => pinned && owner === ownerId && tabId === scriptTabId;
    const service = freshService({
      keys,
      runtime,
      repository,
      connectionCommands: true,
      surfaceState: true,
      tabs: store,
    });
    cleanups.push(async () => service.close());
    const profile = await repository.createBrowserProfile({ ownerId, name: "Pinned" });
    const binding = { agentBindingId: `run:${runId}`, ownerId };
    const opened = await service.openAgentSession({ ...binding, profileId: profile.id });
    const script = await service.attachCdpForAgent(
      { ...binding, sessionId: opened.session.id, scriptTabId },
      () => {},
    );
    const budget = { maxBytes: 65_536, maxDepth: 16, maxEntries: 64 };
    const nextCdpCommand = async () => {
      for (;;) {
        const command = await runtime.nextCommand();
        if (command.type === "cdp.command") return command;
      }
    };
    const bound = script.dispatch(
      { method: browserHostMethods.resumeTab, parameters: { surfaceId: scriptTabId } },
      { ...budget, eventBudget: budget },
    );
    const resumed = await nextCdpCommand();
    runtime.sendServer({
      type: "cdp.result",
      requestId: resumed.requestId,
      result: { surfaceId: scriptTabId, targetId: "pinned-target" },
    });
    await (
      await bound
    ).result;
    const close = () =>
      script.dispatch(
        { method: "Target.closeTarget", parameters: { targetId: "pinned-target" } },
        { ...budget, eventBudget: budget },
      );
    // The page's own session closes it as surely, and so does one command carried in another.
    const pageClose = { id: 1, method: "Page.close", params: {} };
    const others = [
      { method: "Page.close", parameters: {}, sessionId: "page-session" },
      {
        method: "Target.sendMessageToTarget",
        parameters: { sessionId: "child", message: JSON.stringify(pageClose) },
        sessionId: "page-session",
      },
    ].map((command) => () => script.dispatch(command, { ...budget, eventBudget: budget }));
    for (const refused of [close, ...others])
      await expect(refused()).rejects.toMatchObject({
        code: "forbidden",
        message: "The person pinned this tab, so only they can close it.",
      });
    // Unpinned, the same command is the next the browser gets: the refused one never reached it.
    pinned = false;
    const closing = close();
    const sent = await nextCdpCommand();
    expect(sent.command).toMatchObject({ method: "Target.closeTarget" });
    runtime.sendServer({
      type: "cdp.result",
      requestId: sent.requestId,
      result: { success: true },
    });
    await expect((await closing).result).resolves.toEqual({ success: true });
    script.close();
  });

  async function connectedRootAttachment(name: string, surfaceState = false) {
    const ownerId = createId("user");
    const runId = createId("run");
    const threadId = createId("thread");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const service = freshService({ keys, runtime, repository, surfaceState });
    cleanups.push(async () => service.close());
    const profile = await repository.createBrowserProfile({ ownerId, name });
    const binding = { agentBindingId: `run:${runId}`, ownerId };
    // One of your own agents (no connection leads it) when false.
    let asConnection = true;
    repository.resolveResourceAccess = async () => ({
      access: "read-write",
      runAccess: "read-write",
      grantAccess: "read-write",
      execution: {
        ownerUserId: ownerId,
        subject: { kind: "binding", bindingId: binding.agentBindingId },
        actor: asConnection ? "agent" : "native",
        threadId,
        runId,
        agentConnection: asConnection
          ? {
              agentConnectionId: `acn_${randomUUID()}`,
              grant: { scope: "everything" },
              grantRevision: 1,
              consentVersion: 1,
              accessMode: "full-access",
              bridgeSenders: null,
            }
          : null,
        taskMode: "full-access",
        runMode: "full-access",
        mode: "full-access",
      },
    });
    const opened = await service.openAgentSession({ ...binding, profileId: profile.id });
    const attach = async (connection = true) => {
      asConnection = connection;
      const events: {
        method: string;
        parameters: Record<string, unknown>;
        sessionId?: string;
      }[] = [];
      const attached = await service
        .attachCdpForAgent({ ...binding, sessionId: opened.session.id }, (event) =>
          events.push(event as (typeof events)[number]),
        )
        .finally(() => {
          asConnection = true;
        });
      return { attached, events };
    };
    return { runtime, attach };
  }

  it("keeps a subscriber's own early detach however many other targets end during its attach (S1)", async () => {
    const { runtime, attach } = await connectedRootAttachment("S1 Profile");
    const { attached, events } = await attach();
    const request = attached.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "own-tab", flatten: true },
    });
    const forward = await runtime.nextCommand();
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.detachedFromTarget",
        parameters: { sessionId: "cdp_own", targetId: "own-tab" },
        sequence: 1,
      },
    });
    for (let index = 0; index < 64; index += 1) {
      runtime.sendServer({
        type: "cdp.event",
        event: {
          method: "Target.targetDestroyed",
          parameters: { targetId: `other-${index}` },
          sequence: 2 + index,
        },
      });
      runtime.sendServer({
        type: "cdp.event",
        event: {
          method: "Target.detachedFromTarget",
          parameters: { sessionId: `cdp_other_${index}`, targetId: `other-${index}` },
          sequence: 100 + index,
        },
      });
    }
    runtime.sendServer({
      type: "cdp.result",
      requestId: forward.requestId,
      result: { sessionId: "cdp_own" },
    });
    await expect(request).resolves.toEqual({ sessionId: "cdp_own" });
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          method: "Target.detachedFromTarget",
          parameters: { sessionId: "cdp_own", targetId: "own-tab" },
        }),
      ),
    );
    expect(JSON.stringify(events)).not.toContain("other-");
    attached.close();
  });

  it("replays a created or resumed tab's own early end, and churn never pushes out an attach's (G3)", async () => {
    const { runtime, attach } = await connectedRootAttachment("G3 Profile", true);
    const { attached, events } = await attach();
    let sequence = 1;
    const send = (method: string, parameters: Record<string, unknown>) =>
      runtime.sendServer({
        type: "cdp.event",
        event: { method, parameters, sequence: sequence++ },
      });
    const nextCdp = async () => {
      for (;;) {
        const command = await runtime.nextCommand();
        if (command.type === "cdp.command") return command;
      }
    };
    // A create, a resume and a named attach all pending at once.
    const create = attached.request({
      method: "Target.createTarget",
      parameters: { url: "https://new.test/" },
    });
    const createForward = await nextCdp();
    const resume = attached.request({
      method: browserHostMethods.resumeTab,
      parameters: { surfaceId: BrowserSurfaceIdSchema.parse("tab_g3") },
    });
    const resumeForward = await nextCdp();
    const attach_ = attached.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "named-tab", flatten: true },
    });
    const attachForward = await nextCdp();
    send("Target.targetCrashed", { targetId: "created-tab", status: "crashed", errorCode: 1 });
    send("Target.targetDestroyed", { targetId: "created-tab" });
    send("Target.targetDestroyed", { targetId: "resumed-tab" });
    send("Target.detachedFromTarget", { sessionId: "cdp_named", targetId: "named-tab" });
    for (let index = 0; index < 200; index += 1) {
      send("Target.targetDestroyed", { targetId: `other-${index}` });
      send("Target.detachedFromTarget", {
        sessionId: `cdp_other_${index}`,
        targetId: `other-${index}`,
      });
    }
    runtime.sendServer({
      type: "cdp.result",
      requestId: createForward.requestId,
      result: { targetId: "created-tab" },
    });
    runtime.sendServer({
      type: "cdp.result",
      requestId: resumeForward.requestId,
      result: { targetId: "resumed-tab" },
    });
    runtime.sendServer({
      type: "cdp.result",
      requestId: attachForward.requestId,
      result: { sessionId: "cdp_named" },
    });
    await Promise.all([create, resume, attach_]);
    await vi.waitFor(() => expect(events).toHaveLength(4));
    expect(events.map(({ method, parameters }) => [method, parameters.targetId])).toEqual([
      ["Target.targetCrashed", "created-tab"],
      ["Target.targetDestroyed", "created-tab"],
      ["Target.targetDestroyed", "resumed-tab"],
      ["Target.detachedFromTarget", "named-tab"],
    ]);
    // Nothing pending: an unknown target's end is dropped, not kept.
    send("Target.targetDestroyed", { targetId: "late-unknown" });
    send("Target.targetDestroyed", { targetId: "created-tab" });
    send("Page.marker", {});
    await vi.waitFor(() => expect(events.at(-1)?.method).toBe("Page.marker"));
    expect(events).toHaveLength(5);
    attached.close();
  });

  /*
   * Generated sequences on one shared root: two connected subscribers and one of your own agents
   * on one Browser Session. Random attaches, creates and resumes answered or refused in any order;
   * their own detaches, destroys and crashes before and after the reply; their own tabs going web
   * -> extension -> web; auto-attached children; page events and nested replies on their
   * sessions; web tabs announced at the root; a close in mid-flight; and foreign churn (extension
   * pages, service workers and their sessions, other targets' ends, target-less detaches,
   * browser-level events). After every step a connected subscriber may receive no id of the
   * other's sessions or unannounced targets, of an extension's targets or sessions, and no
   * extension address; at the end each of its own events arrived exactly as often as it happened
   * (none while its tab was on an extension page: E1), none of a refused command's, none after
   * its close. Your own agent's subscriber hears every event the runtime sent, as before. Bounds:
   * churn stays below 4,096 terminal events inside any one create's or resume's wait (the bound
   * test pins what happens above it).
   */
  it("keeps both invariants for generated sequences on a shared root", async () => {
    const prng = (seed: number) => {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
      };
    };
    const { runtime, attach } = await connectedRootAttachment("Generated Profile", true);
    const nextCdp = async () => {
      for (;;) {
        const command = await runtime.nextCommand();
        if (command.type === "cdp.command") return command;
      }
    };
    const failures: string[] = [];
    const extensionUrl = (id: number) => `chrome-extension://${"e".repeat(32)}/p-${id}.html`;
    for (let seed = 1; seed <= 30 && failures.length === 0; seed += 1) {
      const random = prng(seed);
      const pick = <T>(values: readonly T[]): T | undefined =>
        values[Math.floor(random() * values.length)];
      const trace: string[] = [];
      let serial = 0;
      let sequence = 1;
      let marker = 0;
      let sent = 0;
      const subscribers = await Promise.all(
        ["s1", "s2"].map(async (name) => {
          const attached = await attach();
          return {
            name,
            ...attached,
            open: true,
            checked: 0,
            own: new Set<string>(),
            expected: new Map<string, number>(),
            pending: [] as {
              kind: "attach" | "create" | "resume";
              requestId: string;
              target: string;
              session?: string;
              result: Promise<unknown>;
            }[],
            sessions: [] as { id: string; target: string; ended: boolean }[],
            targets: [] as { id: string; destroyed: boolean; hidden: boolean }[],
          };
        }),
      );
      const yours = await attach(false);
      type Subscriber = (typeof subscribers)[number];
      // Terminal events sent for a pending command's ids, delivered only if it succeeds.
      const early = new Map<Subscriber["pending"][number], string[]>();
      const send = (method: string, parameters: Record<string, unknown>, sessionId?: string) => {
        sent += 1;
        trace.push(`runtime ${method} ${sessionId ?? ""} ${JSON.stringify(parameters)}`);
        runtime.sendServer({
          type: "cdp.event",
          event: { method, parameters, sequence: sequence++, ...(sessionId ? { sessionId } : {}) },
        });
      };
      const bump = (sub: Subscriber, key: string) => {
        if (sub.open) sub.expected.set(key, (sub.expected.get(key) ?? 0) + 1);
      };
      const hiddenTarget = (sub: Subscriber, id: string) =>
        sub.targets.some((t) => t.id === id && t.hidden);
      const terminal = (
        sub: Subscriber,
        key: string,
        method: string,
        parameters: Record<string, unknown>,
        pending?: Subscriber["pending"][number],
      ) => {
        if (pending) early.set(pending, [...(early.get(pending) ?? []), key]);
        else if (!hiddenTarget(sub, String(parameters.targetId))) bump(sub, key);
        send(method, parameters);
      };
      let churn = 0;
      const announced = new Set<string>();
      const steps: ((sub: Subscriber) => Promise<void> | void)[] = [
        async (sub) => {
          if (!sub.open) return;
          const kind = pick(["attach", "create", "resume"] as const)!;
          const id = ++serial;
          const target = `tgt-${sub.name}-${id}`;
          const command =
            kind === "attach"
              ? { method: "Target.attachToTarget", parameters: { targetId: target, flatten: true } }
              : kind === "create"
                ? { method: "Target.createTarget", parameters: { url: `https://new-${id}.test/` } }
                : {
                    method: browserHostMethods.resumeTab,
                    parameters: {
                      surfaceId: BrowserSurfaceIdSchema.parse(`tab_${sub.name}_${id}`),
                    },
                  };
          const result = sub.attached.request(command).then(
            (value) => value,
            (error: unknown) => ({ refused: String(error) }),
          );
          const forward = await nextCdp();
          trace.push(`${sub.name} ${kind} ${target}`);
          sub.pending.push({
            kind,
            requestId: String(forward.requestId),
            target,
            ...(kind === "attach" ? { session: `cdp_${sub.name}_${id}` } : {}),
            result,
          });
        },
        async (sub) => {
          const pending = pick(sub.pending);
          if (!pending) return;
          sub.pending.splice(sub.pending.indexOf(pending), 1);
          const refused = random() < 0.2;
          trace.push(
            `${sub.name} reply ${pending.kind} ${pending.target} ${refused ? "refused" : "ok"}`,
          );
          runtime.sendServer(
            refused
              ? {
                  type: "cdp.error",
                  requestId: pending.requestId,
                  error: {
                    code: "not_found",
                    message: "Not here.",
                    retryable: false,
                    unsent: true,
                  },
                }
              : {
                  type: "cdp.result",
                  requestId: pending.requestId,
                  result:
                    pending.kind === "attach"
                      ? { sessionId: pending.session }
                      : { targetId: pending.target },
                },
          );
          await pending.result;
          if (refused) return;
          for (const key of early.get(pending) ?? []) bump(sub, key);
          sub.own.add(pending.target);
          if (!sub.targets.some((t) => t.id === pending.target))
            sub.targets.push({
              id: pending.target,
              destroyed: (early.get(pending) ?? []).includes(`destroy:${pending.target}`),
              hidden: false,
            });
          if (pending.session) {
            sub.own.add(pending.session);
            sub.sessions.push({
              id: pending.session,
              target: pending.target,
              ended: (early.get(pending) ?? []).includes(`detach:${pending.session}`),
            });
          }
        },
        // Its own terminal event, before or after the reply.
        (sub) => {
          const before = random() < 0.5 && sub.pending.length > 0;
          if (before) {
            const pending = pick(sub.pending)!;
            if ((early.get(pending) ?? []).length) return;
            if (pending.session && random() < 0.5)
              terminal(
                sub,
                `detach:${pending.session}`,
                "Target.detachedFromTarget",
                { sessionId: pending.session, targetId: pending.target },
                pending,
              );
            else if (random() < 0.5)
              terminal(
                sub,
                `crash:${pending.target}`,
                "Target.targetCrashed",
                { targetId: pending.target, status: "crashed", errorCode: 1 },
                pending,
              );
            else
              terminal(
                sub,
                `destroy:${pending.target}`,
                "Target.targetDestroyed",
                { targetId: pending.target },
                pending,
              );
            return;
          }
          const session = pick(sub.sessions.filter((s) => !s.ended));
          const target = pick(sub.targets.filter((t) => !t.destroyed));
          if (session && random() < 0.5) {
            session.ended = true;
            terminal(sub, `detach:${session.id}`, "Target.detachedFromTarget", {
              sessionId: session.id,
              targetId: session.target,
            });
          } else if (target && random() < 0.4) {
            terminal(sub, `crash:${target.id}`, "Target.targetCrashed", {
              targetId: target.id,
              status: "crashed",
              errorCode: 1,
            });
          } else if (target) {
            terminal(sub, `destroy:${target.id}`, "Target.targetDestroyed", {
              targetId: target.id,
            });
            target.destroyed = true;
          }
        },
        // Its own tab goes to an extension page, or back to the web.
        (sub) => {
          const target = pick(sub.targets.filter((t) => !t.destroyed));
          if (!target) return;
          target.hidden = !target.hidden;
          // Announced at the root: on a shared root every subscriber may know a web tab.
          if (!target.hidden) announced.add(target.id);
          send("Target.targetInfoChanged", {
            targetInfo: {
              targetId: target.id,
              type: "page",
              url: target.hidden ? extensionUrl(++serial) : `https://back-${++serial}.test/`,
            },
          });
        },
        // An auto-attached child of one of its sessions, and later its end.
        (sub) => {
          const parent = pick(sub.sessions.filter((s) => !s.ended));
          if (!parent || hiddenTarget(sub, parent.target)) return;
          const id = ++serial;
          const child = {
            id: `cdp_${sub.name}_child_${id}`,
            target: `tgt-${sub.name}-frame-${id}`,
          };
          send(
            "Target.attachedToTarget",
            {
              sessionId: child.id,
              targetInfo: {
                targetId: child.target,
                type: "iframe",
                url: `https://frame-${id}.test/`,
              },
              waitingForDebugger: false,
            },
            parent.id,
          );
          sub.own.add(child.id);
          sub.own.add(child.target);
          sub.sessions.push({ ...child, ended: false });
          if (random() < 0.5) {
            sub.sessions.at(-1)!.ended = true;
            bump(sub, `detach:${child.id}`);
            send(
              "Target.detachedFromTarget",
              { sessionId: child.id, targetId: child.target },
              parent.id,
            );
          }
        },
        // A page event on one of its sessions, and a nested reply to it: its own, the other's not.
        (sub) => {
          const session = pick(sub.sessions.filter((s) => !s.ended));
          if (!session) return;
          bump(sub, `page:${session.id}`);
          send("Page.loadEventFired", { timestamp: ++serial }, session.id);
          bump(sub, `nested:${session.id}`);
          send("Target.receivedMessageFromTarget", {
            sessionId: session.id,
            message: JSON.stringify({ id: serial, result: {} }),
          });
        },
        // A web tab of the session announced at the root: every subscriber may know it. Its
        // opener, parent and their frames may be anything: a subscriber's own tab (on the web or
        // on an extension page), another's, an extension's target, a tab announced before.
        () => {
          const id = ++serial;
          const pool = [
            ...subscribers.flatMap((sub) => sub.targets.map((t) => t.id)),
            ...announced,
            `tgt-ext-${serial - 1}`,
          ];
          const related = () => (random() < 0.7 ? pick(pool) : undefined);
          const [openerId, openerFrameId, parentId, parentFrameId] = [
            related(),
            related(),
            related(),
            related(),
          ];
          send("Target.targetCreated", {
            targetInfo: {
              targetId: `tgt-web-${id}`,
              type: "page",
              url: `https://web-${id}.test/`,
              ...(openerId ? { openerId, canAccessOpener: true } : {}),
              ...(openerFrameId ? { openerFrameId } : {}),
              ...(parentId ? { parentId } : {}),
              ...(parentFrameId ? { parentFrameId } : {}),
            },
          });
          if (random() < 0.5) send("Target.targetDestroyed", { targetId: `tgt-web-${id}` });
        },
        // Its own session detaches while its tab sits on an extension page: not told (E1).
        (sub) => {
          const session = pick(sub.sessions.filter((s) => !s.ended && hiddenTarget(sub, s.target)));
          if (!session) return;
          session.ended = true;
          terminal(sub, `detach:${session.id}`, "Target.detachedFromTarget", {
            sessionId: session.id,
            targetId: session.target,
          });
        },
        // A close in mid-flight: from now on it hears nothing.
        (sub) => {
          if (!sub.open || random() < 0.7) return;
          trace.push(`${sub.name} close`);
          sub.open = false;
          sub.attached.close();
        },
        // Foreign churn: extension targets and pages, their sessions and ends, other ids' ends.
        () => {
          const count = Math.floor(random() * (churn > 2_000 ? 10 : 200));
          churn += count;
          for (let index = 0; index < count; index += 1) {
            const id = ++serial;
            const ext = extensionUrl(id);
            switch (index % 7) {
              case 0:
                send("Target.targetCreated", {
                  targetInfo: { targetId: `tgt-ext-${id}`, type: "page", url: ext },
                });
                break;
              case 1:
                send("Target.attachedToTarget", {
                  sessionId: `cdp_ext_${id}`,
                  targetInfo: { targetId: `tgt-ext-${id}`, type: "service_worker", url: ext },
                  waitingForDebugger: false,
                });
                break;
              case 2:
                send("Target.detachedFromTarget", {
                  sessionId: `cdp_churn_${id}`,
                  targetId: `tgt-churn-${id}`,
                });
                break;
              case 3:
                send("Target.targetDestroyed", { targetId: `tgt-churn-${id}` });
                break;
              case 4:
                send("Browser.downloadWillBegin", {
                  frameId: `tgt-ext-${id}`,
                  guid: `g-${id}`,
                  url: ext,
                  suggestedFilename: "f.txt",
                });
                break;
              case 5:
                send("Target.detachedFromTarget", { sessionId: `cdp_churn_${id}` });
                break;
              default:
                send("Target.targetCrashed", {
                  targetId: `tgt-churn-${id}`,
                  status: "crashed",
                  errorCode: 1,
                });
            }
          }
        },
      ];
      // Every message before a marker has been handled once every subscriber hears the marker.
      const settle = async () => {
        const n = ++marker;
        send("Page.marker", { n });
        await vi.waitFor(
          () => {
            for (const sub of [...subscribers.filter((x) => x.open), yours])
              expect(
                sub.events.some((e) => e.method === "Page.marker" && e.parameters.n === n),
              ).toBe(true);
          },
          { interval: 2 },
        );
      };
      const check = (step: string) => {
        for (const sub of subscribers) {
          const other = subscribers.find((x) => x !== sub)!;
          const fresh = JSON.stringify(sub.events.slice(sub.checked));
          sub.checked = sub.events.length;
          const leaked =
            (fresh.includes("chrome-extension:") && "an extension's address") ||
            [/"tgt-ext-\d+"/u, /"cdp_ext_\d+"/u, /"tgt-churn-\d+"/u, /"cdp_churn_\d+"/u]
              .map((pattern) => fresh.match(pattern)?.[0])
              .find(Boolean) ||
            [...other.own, ...other.pending.flatMap((p) => [p.target, p.session ?? ""])]
              .filter((id) => id && !announced.has(id))
              .find((id) => fresh.includes(`"${id}"`)) ||
            sub.targets
              .filter((t) => t.hidden)
              .map((t) => t.id)
              .find((id) => fresh.includes(`"${id}"`));
          if (leaked)
            failures.push(
              `seed ${seed} at ${step}: ${sub.name} received ${leaked}\n${trace.join("\n")}`,
            );
          if (!sub.open && fresh !== "[]")
            failures.push(
              `seed ${seed} at ${step}: ${sub.name} heard after its close\n${trace.join("\n")}`,
            );
        }
        // Your own agent's subscriber: every event the runtime sent, nothing taken.
        if (yours.events.length !== sent)
          failures.push(
            `seed ${seed} at ${step}: your own agent heard ${yours.events.length} of ${sent}\n${trace.join("\n")}`,
          );
      };
      try {
        for (let step = 0; step < 30 && failures.length === 0; step += 1) {
          await pick(steps)!(pick(subscribers)!);
          await settle();
          check(`step ${step}`);
        }
        // The end: every pending command is answered.
        for (const sub of subscribers)
          while (sub.pending.length) {
            const pending = sub.pending.shift()!;
            runtime.sendServer({
              type: "cdp.result",
              requestId: pending.requestId,
              result:
                pending.kind === "attach"
                  ? { sessionId: pending.session }
                  : { targetId: pending.target },
            });
            await pending.result;
            for (const key of early.get(pending) ?? []) bump(sub, key);
          }
        await settle();
        check("end");
        for (const sub of subscribers) {
          const counted = new Map<string, number>();
          for (const event of sub.events) {
            const p = event.parameters as { targetId?: unknown; sessionId?: unknown };
            const key =
              event.method === "Target.targetCrashed"
                ? `crash:${String(p.targetId)}`
                : event.method === "Target.targetDestroyed"
                  ? `destroy:${String(p.targetId)}`
                  : event.method === "Target.detachedFromTarget"
                    ? `detach:${String(p.sessionId)}`
                    : event.method === "Page.loadEventFired"
                      ? `page:${String(event.sessionId)}`
                      : event.method === "Target.receivedMessageFromTarget"
                        ? `nested:${String(p.sessionId)}`
                        : undefined;
            // Announced tabs are every subscriber's to hear: only its own are counted.
            const id = key?.slice(key.indexOf(":") + 1);
            if (key && id && !key.includes("tgt-web-") && (sub.own.has(id) || !announced.has(id)))
              counted.set(key, (counted.get(key) ?? 0) + 1);
          }
          for (const key of new Set([...counted.keys(), ...sub.expected.keys()]))
            if ((counted.get(key) ?? 0) !== (sub.expected.get(key) ?? 0))
              failures.push(
                `seed ${seed}: ${sub.name} expected ${sub.expected.get(key) ?? 0} of ${key}, received ${counted.get(key) ?? 0}\n${trace.join("\n")}`,
              );
        }
      } finally {
        for (const sub of subscribers) if (sub.open) sub.attached.close();
        yours.attached.close();
      }
    }
    expect(failures.slice(0, 1)).toEqual([]);
  });

  it("keeps a created tab's own early end below 4,096 other ends in its wait, and only there (bound)", async () => {
    const { runtime, attach } = await connectedRootAttachment("Bound Profile");
    const nextCdp = async () => {
      for (;;) {
        const command = await runtime.nextCommand();
        if (command.type === "cdp.command") return command;
      }
    };
    let sequence = 1;
    for (const [others, kept] of [
      [4_095, true],
      [4_096, false],
    ] as const) {
      const { attached, events } = await attach();
      const create = attached.request({
        method: "Target.createTarget",
        parameters: { url: "https://bound.test/" },
      });
      const forward = await nextCdp();
      const own = `bound-tab-${others}`;
      const send = (targetId: string) =>
        runtime.sendServer({
          type: "cdp.event",
          event: {
            method: "Target.targetDestroyed",
            parameters: { targetId },
            sequence: sequence++,
          },
        });
      send(own);
      for (let index = 0; index < others; index += 1) send(`bound-other-${others}-${index}`);
      runtime.sendServer({
        type: "cdp.result",
        requestId: forward.requestId,
        result: { targetId: own },
      });
      await create;
      runtime.sendServer({
        type: "cdp.event",
        event: { method: "Page.boundMarker", parameters: { others }, sequence: sequence++ },
      });
      await vi.waitFor(() =>
        expect(events.some((e) => e.method === "Page.boundMarker")).toBe(true),
      );
      expect(
        events
          .filter((e) => e.method === "Target.targetDestroyed")
          .map((e) => e.parameters.targetId),
      ).toEqual(kept ? [own] : []);
      attached.close();
    }
  });

  it("delivers nothing to a connection's shared-root attachment after its Disconnect or its binding's end", async () => {
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const service = freshService({ keys, runtime, repository });
    cleanups.push(async () => service.close());
    const profile = await repository.createBrowserProfile({ ownerId, name: "Disconnect Profile" });
    let agentConnectionId = `acn_${randomUUID()}`;
    const connected = { agentBindingId: `run:${createId("run")}`, ownerId };
    const ownAgent = { agentBindingId: `run:${createId("run")}`, ownerId };
    const threadId = createId("thread");
    let isConnected = true;
    repository.resolveResourceAccess = async () => {
      return {
        access: "read-write",
        runAccess: "read-write",
        grantAccess: "read-write",
        execution: {
          ownerUserId: ownerId,
          subject: {
            kind: "binding",
            bindingId: isConnected ? connected.agentBindingId : ownAgent.agentBindingId,
          },
          actor: isConnected ? "agent" : "native",
          threadId,
          runId: createId("run"),
          agentConnection: isConnected
            ? {
                agentConnectionId,
                grant: { scope: "everything" },
                grantRevision: 1,
                consentVersion: 1,
                accessMode: "full-access",
                bridgeSenders: null,
              }
            : null,
          taskMode: "full-access",
          runMode: "full-access",
          mode: "full-access",
        },
      };
    };
    const opened = await service.openAgentSession({ ...connected, profileId: profile.id });
    const attach = async (binding: typeof connected) => {
      isConnected = binding === connected;
      const events: { method: string }[] = [];
      let closed = false;
      const attached = await service.attachCdpForAgent(
        { ...binding, sessionId: opened.session.id },
        (event) => events.push(event),
        () => {
          closed = true;
        },
      );
      return { attached, events, closed: () => closed };
    };
    let sequence = 1;
    const send = (method: string) =>
      runtime.sendServer({
        type: "cdp.event",
        event: { method, parameters: {}, sequence: sequence++ },
      });
    for (const end of ["disconnect", "binding-ended"] as const) {
      // A disconnected connection admits nothing more: each case its own connection.
      agentConnectionId = `acn_${randomUUID()}`;
      const theirs = await attach(connected);
      const mine = await attach(ownAgent);
      send("Page.before");
      await vi.waitFor(() => expect(theirs.events.at(-1)?.method).toBe("Page.before"));
      if (end === "disconnect")
        service.closeStandardCdpForConnection(
          agentConnectionId,
          "Agent connection authority ended.",
        );
      else await service.detachAgentSessionsForBinding(connected.agentBindingId);
      send("Page.after");
      // Your own agent's attachment, on the same shared root, still hears it: so it has arrived.
      await vi.waitFor(() => expect(mine.events.at(-1)?.method).toBe("Page.after"));
      expect(
        theirs.events.map(({ method }) => method),
        end,
      ).not.toContain("Page.after");
      if (end === "disconnect") expect(theirs.closed(), end).toBe(true);
      theirs.attached.close();
      mine.attached.close();
      if (end === "binding-ended") break;
    }
  });

  it("keeps target-less foreign detaches out of an attach's buffer, and hides a tab that went to an extension page (shared root)", async () => {
    const { runtime, attach } = await connectedRootAttachment("Shared Root Profile");
    const { attached, events } = await attach();
    let sequence = 1;
    const send = (method: string, parameters: Record<string, unknown>, sessionId?: string) =>
      runtime.sendServer({
        type: "cdp.event",
        event: { method, parameters, sequence: sequence++, ...(sessionId ? { sessionId } : {}) },
      });
    const settle = async (n: number) => {
      send("Page.marker", { n });
      await vi.waitFor(() =>
        expect(events.some((e) => e.method === "Page.marker" && e.parameters.n === n)).toBe(true),
      );
    };
    // 1. An attach's own early detach survives any number of target-less foreign detaches.
    const request = attached.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "own-tab", flatten: true },
    });
    const forward = await runtime.nextCommand();
    send("Target.detachedFromTarget", { sessionId: "cdp_own", targetId: "own-tab" });
    for (let index = 0; index < 100; index += 1)
      send("Target.detachedFromTarget", { sessionId: `cdp_foreign_${index}` });
    runtime.sendServer({
      type: "cdp.result",
      requestId: forward.requestId,
      result: { sessionId: "cdp_own" },
    });
    await request;
    await settle(1);
    expect(events.filter((e) => e.method === "Target.detachedFromTarget")).toEqual([
      expect.objectContaining({ parameters: { sessionId: "cdp_own", targetId: "own-tab" } }),
    ]);
    // 2. Its own tab goes to an extension page: its id is named no more (its end included), and a
    // page it opens is told without its opener; back on the web, it is told again.
    const second = attached.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "own-tab-2", flatten: true },
    });
    const secondForward = await runtime.nextCommand();
    runtime.sendServer({
      type: "cdp.result",
      requestId: secondForward.requestId,
      result: { sessionId: "cdp_own_2" },
    });
    await second;
    const before = events.length;
    const extension = `chrome-extension://${"a".repeat(32)}/options.html`;
    send("Target.targetInfoChanged", {
      targetInfo: { targetId: "own-tab-2", type: "page", url: extension },
    });
    send("Target.targetCreated", {
      targetInfo: {
        targetId: "popup",
        type: "page",
        url: "https://popup.test/",
        openerId: "own-tab-2",
        openerFrameId: "own-tab-2",
        canAccessOpener: true,
      },
    });
    send("Target.targetCrashed", { targetId: "own-tab-2", status: "crashed", errorCode: 1 });
    await settle(2);
    const hidden = JSON.stringify(events.slice(before));
    expect(hidden).not.toContain("own-tab-2");
    expect(hidden).not.toContain("chrome-extension:");
    expect(events.find((e) => e.parameters.targetInfo)?.parameters).toBeDefined();
    expect(
      events.slice(before).find((e) => e.method === "Target.targetCreated")?.parameters.targetInfo,
    ).toEqual({
      targetId: "popup",
      type: "page",
      url: "https://popup.test/",
      canAccessOpener: false,
    });
    send("Target.targetInfoChanged", {
      targetInfo: { targetId: "own-tab-2", type: "page", url: "https://back.test/" },
    });
    send("Target.targetDestroyed", { targetId: "own-tab-2" });
    await settle(3);
    expect(
      events
        .slice(before)
        .filter((e) => JSON.stringify(e).includes("own-tab-2"))
        .map((e) => e.method),
    ).toEqual(["Target.targetInfoChanged", "Target.targetDestroyed"]);
    attached.close();
  });

  it("delivers nothing to a connection's work after its connection or binding ends, on every path (P1)", async () => {
    // Every delivery function of a connection's shared-root subscription, against both ends.
    const paths = [
      "live event",
      "buffered early detach",
      "attach registering after the end",
    ] as const;
    const ends = ["connection ended", "binding ended"] as const;
    for (const path of paths)
      for (const end of ends) {
        const ownerId = createId("user");
        const repository = new MemoryBrowserRepository(ownerId);
        const keys = generateKeyPairSync("ed25519");
        const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
        const service = freshService({ keys, runtime, repository });
        cleanups.push(async () => service.close());
        const profile = await repository.createBrowserProfile({ ownerId, name: `${path} ${end}` });
        const agentConnectionId = `acn_${randomUUID()}`;
        const binding = { agentBindingId: `run:${createId("run")}`, ownerId };
        const yourOwn = { agentBindingId: `run:${createId("run")}`, ownerId };
        let asConnection = true;
        repository.resolveResourceAccess = async () => ({
          access: "read-write",
          runAccess: "read-write",
          grantAccess: "read-write",
          execution: {
            ownerUserId: ownerId,
            subject: {
              kind: "binding",
              bindingId: asConnection ? binding.agentBindingId : yourOwn.agentBindingId,
            },
            actor: asConnection ? "agent" : "native",
            threadId: createId("thread"),
            runId: createId("run"),
            agentConnection: asConnection
              ? {
                  agentConnectionId,
                  grant: { scope: "everything" },
                  grantRevision: 1,
                  consentVersion: 1,
                  accessMode: "full-access",
                  bridgeSenders: null,
                }
              : null,
            taskMode: "full-access",
            runMode: "full-access",
            mode: "full-access",
          },
        });
        const opened = await service.openAgentSession({ ...binding, profileId: profile.id });
        // One of your own agents on the same session: it hears every event, so it says when one
        // has arrived.
        asConnection = false;
        const heard: string[] = [];
        const observer = await service.attachCdpForAgent(
          { ...yourOwn, sessionId: opened.session.id },
          (event) => heard.push(event.method),
        );
        asConnection = true;
        const arrived = (method: string) => vi.waitFor(() => expect(heard).toContain(method));
        const events: string[] = [];
        let closed = false;
        const endIt = async () => {
          if (end === "connection ended")
            service.closeStandardCdpForConnection(
              agentConnectionId,
              "Agent connection authority ended.",
            );
          else await service.detachAgentSessionsForBinding(binding.agentBindingId);
        };
        let sequence = 1;
        const send = (method: string, parameters: Record<string, unknown> = {}) =>
          runtime.sendServer({
            type: "cdp.event",
            event: { method, parameters, sequence: sequence++ },
          });
        const attach = () =>
          service.attachCdpForAgent(
            { ...binding, sessionId: opened.session.id },
            (event) => events.push(event.method),
            () => {
              closed = true;
            },
          );
        if (path === "attach registering after the end") {
          // The attach is admitted, then held inside #holdForAgent while the end happens.
          const gate = Promise.withResolvers<void>();
          const hold = repository.attachBrowserSession.bind(repository);
          const held = vi
            .spyOn(repository, "attachBrowserSession")
            .mockImplementation(async (...args) => {
              await gate.promise;
              return hold(...args);
            });
          const attaching = attach().then(
            (attached) => ({ attached }),
            (error: unknown) => ({ error }),
          );
          await vi.waitFor(() => expect(held).toHaveBeenCalled());
          await endIt();
          gate.resolve();
          const outcome = await attaching;
          held.mockRestore();
          send("Page.afterTheEnd");
          await arrived("Page.afterTheEnd");
          // It registers after the end: it fails closed, and nothing reaches it.
          expect("error" in outcome, `${path} / ${end}`).toBe(true);
        } else {
          const attached = await attach();
          if (path === "live event") {
            await endIt();
            send("Page.afterTheEnd");
            await arrived("Page.afterTheEnd");
          } else {
            const request = attached.request({
              method: "Target.attachToTarget",
              parameters: { targetId: "own-tab", flatten: true },
            });
            const forward = await runtime.nextCommand();
            send("Target.detachedFromTarget", { sessionId: "cdp_own", targetId: "own-tab" });
            // It has reached the Host (and the connection's buffer) before the end.
            await arrived("Target.detachedFromTarget");
            // A binding's end is recorded at once; its sessions detach after a store write, which
            // is held here so the attach's reply lands in between (when the buffer is flushed).
            const gate = Promise.withResolvers<void>();
            const detach = repository.detachBrowserSessionAttachments.bind(repository);
            const held = vi
              .spyOn(repository, "detachBrowserSessionAttachments")
              .mockImplementation(async (...args) => {
                await gate.promise;
                return detach(...args);
              });
            const ending = endIt();
            runtime.sendServer({
              type: "cdp.result",
              requestId: forward.requestId,
              result: { sessionId: "cdp_own" },
            });
            await request.catch(() => undefined);
            gate.resolve();
            await ending;
            held.mockRestore();
          }
          attached.close();
        }
        observer.close();
        // The same session, attached by one of your own agents' work, hears what was sent after.
        expect(events, `${path} / ${end}`).not.toContain("Page.afterTheEnd");
        expect(events, `${path} / ${end}`).not.toContain("Target.detachedFromTarget");
        if (end === "connection ended" && path !== "attach registering after the end")
          expect(closed, `${path} / ${end}`).toBe(true);
      }
  });

  it("keeps a tab that went to an extension page untold past the hidden set's bound (P8)", async () => {
    const { runtime, attach } = await connectedRootAttachment("Hidden Bound Profile");
    const { attached, events } = await attach();
    let sequence = 1;
    const send = (method: string, parameters: Record<string, unknown>) =>
      runtime.sendServer({
        type: "cdp.event",
        event: { method, parameters, sequence: sequence++ },
      });
    const request = attached.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "own-tab", flatten: true },
    });
    const forward = await runtime.nextCommand();
    runtime.sendServer({
      type: "cdp.result",
      requestId: forward.requestId,
      result: { sessionId: "cdp_own" },
    });
    await request;
    const extension = (n: number) => `chrome-extension://${"a".repeat(32)}/p-${n}.html`;
    send("Target.targetInfoChanged", {
      targetInfo: { targetId: "own-tab", type: "page", url: extension(0) },
    });
    // 4,096 other targets go to extension pages too: the hidden set no longer holds own-tab.
    for (let index = 1; index <= 4_096; index += 1)
      send("Target.targetInfoChanged", {
        targetInfo: { targetId: `other-${index}`, type: "page", url: extension(index) },
      });
    send("Target.targetDestroyed", { targetId: "own-tab" });
    send("Page.marker", {});
    await vi.waitFor(() => expect(events.at(-1)?.method).toBe("Page.marker"), { timeout: 10_000 });
    expect(events.filter((e) => e.method === "Target.targetDestroyed")).toEqual([]);
    attached.close();
  });

  it("keeps a subscriber's own child however many children a neighbour opens on the shared root (S2)", async () => {
    const { runtime, attach } = await connectedRootAttachment("S2 Profile");
    const own = await attach();
    const neighbour = await attach();
    const attachPage = async (
      attached: Awaited<ReturnType<typeof attach>>["attached"],
      targetId: string,
      sessionId: string,
    ) => {
      const request = attached.request({
        method: "Target.attachToTarget",
        parameters: { targetId, flatten: true },
      });
      const forward = await runtime.nextCommand();
      runtime.sendServer({
        type: "cdp.result",
        requestId: forward.requestId,
        result: { sessionId },
      });
      await expect(request).resolves.toEqual({ sessionId });
    };
    await attachPage(own.attached, "own-tab", "cdp_own");
    await attachPage(neighbour.attached, "neighbour-tab", "cdp_neighbour");
    let sequence = 1;
    const childAttached = (envelope: string, sessionId: string, targetId: string) =>
      runtime.sendServer({
        type: "cdp.event",
        event: {
          method: "Target.attachedToTarget",
          sessionId: envelope,
          parameters: {
            sessionId,
            targetInfo: { targetId, type: "iframe", url: "https://frame.test/" },
            waitingForDebugger: false,
          },
          sequence: sequence++,
        },
      });
    childAttached("cdp_own", "cdp_own_child", "own-frame");
    for (let index = 0; index < 4_200; index += 1)
      childAttached("cdp_neighbour", `cdp_neighbour_child_${index}`, `neighbour-frame-${index}`);
    runtime.sendServer({
      type: "cdp.event",
      event: {
        method: "Target.detachedFromTarget",
        sessionId: "cdp_own",
        parameters: { sessionId: "cdp_own_child", targetId: "own-frame" },
        sequence: sequence++,
      },
    });
    await vi.waitFor(() =>
      expect(own.events).toContainEqual(
        expect.objectContaining({
          method: "Target.detachedFromTarget",
          parameters: { sessionId: "cdp_own_child", targetId: "own-frame" },
        }),
      ),
    );
    own.attached.close();
    neighbour.attached.close();
  });

  it("never deadlocks when attachCdpForAgent or agent start races #holdForAgent on the same profile (PH1)", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary");
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const profile = await repository.createBrowserProfile({ ownerId, name: "Shared Profile" });

    let pauseNextAccess = false;
    let enteredAccess = Promise.withResolvers<void>();
    let releaseAccess = Promise.withResolvers<void>();
    const service = freshService({
      keys,
      runtime,
      repository,
      requireAgentAccess: async () => {
        if (pauseNextAccess) {
          pauseNextAccess = false;
          enteredAccess.resolve();
          await releaseAccess.promise;
        }
      },
    });
    const person = await service.start({ ownerId, profileId: profile.id });

    // Sequence 1: attachCdpForAgent (Call A) pauses inside admission while openAgentSession (Call B)
    // reaches #holdForAgent on the same profile P. Both must acquire profile lane before runner lane.
    pauseNextAccess = true;
    const callA = service.attachCdpForAgent(
      { ownerId, sessionId: person.session.id, agentBindingId: "ph1-binding-a" },
      () => undefined,
    );
    await withTimeout(enteredAccess.promise, 1000, {
      timeoutError: () => new Error("Call A never reached admission"),
    });
    const callB = service.openAgentSession({
      ownerId,
      sessionId: person.session.id,
      agentBindingId: "ph1-binding-b",
    });
    // Let Call B advance through its pre-hold checks and contend on the lanes.
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
    releaseAccess.resolve();
    const [attachmentA, sessionB] = await withTimeout(Promise.all([callA, callB]), 1500, {
      timeoutError: () =>
        new Error("PH1 deadlock: attachCdpForAgent and #holdForAgent inverted lanes"),
    });
    expect(sessionB.session.id).toBe(person.session.id);
    attachmentA.close();

    // Sequence 2: an agent browser start on profile P pauses inside admission while #holdForAgent
    // runs for an existing session on profile P. Both must complete without deadlock.
    enteredAccess = Promise.withResolvers<void>();
    releaseAccess = Promise.withResolvers<void>();
    pauseNextAccess = true;
    const startingC = service.openAgentSession({
      ownerId,
      profileId: profile.id,
      agentBindingId: "ph1-binding-c",
    });
    await withTimeout(enteredAccess.promise, 1000, {
      timeoutError: () => new Error("Agent start never reached admission"),
    });
    const holdingD = service.openAgentSession({
      ownerId,
      sessionId: person.session.id,
      agentBindingId: "ph1-binding-d",
    });
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
    releaseAccess.resolve();
    const [resC, resD] = await withTimeout(
      Promise.all([startingC.catch((e: unknown) => e), holdingD]),
      1500,
      {
        timeoutError: () => new Error("PH1 deadlock: agent start and #holdForAgent inverted lanes"),
      },
    );
    expect(resD.session.id).toBe(person.session.id);
    expect(resC).toBeDefined();

    // Dynamic lock-order check: acquiring a profile lane from inside withRunnerAdmission throws immediately.
    const personRecord = (await repository.getBrowserSessionForOwner(person.session.id, ownerId))!;
    await expect(
      service.withRunnerAdmission(personRecord.runnerId, () =>
        service.openAgentSession({
          ownerId,
          sessionId: person.session.id,
          agentBindingId: "ph1-binding-nested",
        }),
      ),
    ).rejects.toThrow("BrowserService lock-order violation");
  });

  it("refuses to treat an undefined or stateless onState result as confirmed ready (PH5)", async () => {
    const sent: Array<{ type: string }> = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: (data: string, _options: unknown, callback: (error?: Error) => void) => {
        sent.push(JSON.parse(data));
        callback();
      },
      close: () => socket.emit("close", 1000, Buffer.from("closed")),
    });
    const sessionId = createBrowserSessionId();
    let onStateCalled = 0;
    const broker = new HostedBrowserBroker({
      socket,
      sessionId,
      groupId: sessionId,
      readSessionState: async () => ({ runs: 0, pinned: [] }),
      personUse: { tabs: new Set(), persist: async () => undefined },
      savedTabIds: [],
      profileId: null,
      surfaceState: 1,
      sharedControl: true,
      connectTimeoutMs: 1000,
      passkeys: false,
      onState: async () => {
        onStateCalled++;
        return {};
      },
      onTerminal: () => undefined,
      onTabsChanged: () => undefined,
      onRecordsChanged: () => undefined,
      onPageChanged: () => undefined,
    } as unknown as ConstructorParameters<typeof HostedBrowserBroker>[0]);
    cleanups.push(async () => {
      socket.emit("close", 1000, Buffer.from("closed"));
    });
    const emit = (message: unknown) =>
      socket.emit("message", Buffer.from(JSON.stringify(message)), false);
    const tabId = BrowserSurfaceIdSchema.parse(`surface_${randomUUID()}`);
    emit({
      type: "browser.snapshot",
      sessionId,
      access: "read-write",
      state: "ready",
      dialog: null,
      surfaceState: 1,
      targetedStreamingVersion: 1,
    });
    const rows = new Map([
      [
        tabId,
        BrowserTabRecordSchema.parse({
          id: tabId,
          order: 0,
          title: "Tab",
          url: "about:blank",
          state: "live",
          icon: null,
          openerId: null,
          documentId: "doc",
          geometryRevision: 1,
          loading: false,
          navigationFailed: false,
          canGoBack: false,
          canGoForward: false,
          sizedByAgent: false,
        }),
      ],
    ]);
    const publisher = new KeyedStreamPublisher({
      ids: () => rows.keys(),
      read: (id) => rows.get(BrowserSurfaceIdSchema.parse(id)),
      meta: () => ({ activeId: tabId, inventoryRevision: 1 }),
      targetBytes: 64 * 1024,
      envelopeBytes: 256,
    });
    for (let stream = publisher.next(); stream; stream = publisher.next()) {
      emit({ type: "browser.tabs", stream });
      publisher.settled(stream, true);
    }
    let resolved = false;
    void broker.ready().then(
      () => {
        resolved = true;
      },
      () => undefined,
    );
    await vi.waitFor(() => expect(onStateCalled).toBe(1), { timeout: 1000 });
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
    expect(resolved).toBe(false);
    expect(sent.filter((message) => message.type === "session.state")).toEqual([]);
  });
});

describe("a pooled broker whose channel closes", () => {
  it("is not live from the moment its channel closes, before it finishes", async () => {
    // The pool's loss scan keeps a session lost only while its broker is not live: a dead
    // broker still read live until it finished, so a scan in between opened the gate on a
    // session with no channel, and a tab call there found no page (two-tests-that-race).
    const socket = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: (_data: string, _options: unknown, callback: (error?: Error) => void) => callback(),
      close: () => socket.emit("close", 1000, Buffer.from("closed")),
    });
    const sessionId = createBrowserSessionId();
    const liveAtLoss: boolean[] = [];
    let broker!: HostedBrowserBroker;
    broker = new HostedBrowserBroker({
      socket,
      sessionId,
      groupId: sessionId,
      adoptedFromPool: true,
      poolAdmission: {
        runnerId: RunnerIdSchema.parse(`rnr_${randomUUID()}`),
        now: () => ({ release: () => undefined }),
        wait: async () => ({ release: () => undefined }),
        retiring: () => false,
        refusesWrite: () => false,
      },
      onChannelLost: () => liveAtLoss.push(broker.live),
      readSessionState: async () => ({ runs: 0, pinned: [] }),
      personUse: { tabs: new Set(), persist: async () => undefined },
      savedTabIds: [],
      profileId: null,
      surfaceState: 1,
      sharedControl: true,
      connectTimeoutMs: 1000,
      passkeys: false,
      onState: async (state: string) => ({ state }),
      onTerminal: () => undefined,
      onTabsChanged: () => undefined,
      onRecordsChanged: () => undefined,
      onPageChanged: () => undefined,
    } as unknown as ConstructorParameters<typeof HostedBrowserBroker>[0]);
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "browser.snapshot",
          sessionId,
          access: "read-write",
          state: "ready",
          dialog: null,
          surfaceState: 1,
          targetedStreamingVersion: 1,
        }),
      ),
      false,
    );
    const tabId = BrowserSurfaceIdSchema.parse(`surface_${randomUUID()}`);
    const rows = new Map([
      [
        tabId,
        BrowserTabRecordSchema.parse({
          id: tabId,
          order: 0,
          title: "Tab",
          url: "about:blank",
          state: "live",
          icon: null,
          openerId: null,
          documentId: "doc",
          geometryRevision: 1,
          loading: false,
          navigationFailed: false,
          canGoBack: false,
          canGoForward: false,
          sizedByAgent: false,
        }),
      ],
    ]);
    const publisher = new KeyedStreamPublisher({
      ids: () => rows.keys(),
      read: (id) => rows.get(BrowserSurfaceIdSchema.parse(id)),
      meta: () => ({ activeId: tabId, inventoryRevision: 1 }),
      targetBytes: 64 * 1024,
      envelopeBytes: 256,
    });
    for (let stream = publisher.next(); stream; stream = publisher.next()) {
      socket.emit("message", Buffer.from(JSON.stringify({ type: "browser.tabs", stream })), false);
      publisher.settled(stream, true);
    }
    await broker.ready();
    expect(broker.live).toBe(true);
    socket.emit("close", 1011, Buffer.from("runner restarting"));
    expect(broker.live).toBe(false);
    await vi.waitFor(() => expect(liveAtLoss).toEqual([false]));
  });
});

describe("pooled identity open authority precheck and outage refusal words (pool-wake review)", () => {
  const makePooledSetup = async (options?: {
    readonly gateOpen?: boolean;
    readonly requireAgentAccess?: (runnerId: RunnerId) => Promise<void>;
    readonly unavailableReason?: () => string | undefined;
    readonly unanswered?: boolean;
    readonly refused?: string;
    readonly onReserve?: () => void;
    readonly onEnsureRelay?: () => Promise<void>;
  }) => {
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");
    const runnerId = createId("runner");
    const repository = new SelectedGrantRepository(ownerId);
    const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
    const withdrawn = await repository.createBrowserProfile({ ownerId, name: "Withdrawn" });
    repository.granted = [kept.id];
    const gate = new BrowserPoolGate();
    if (options?.gateOpen) gate.set({ recovered: true, away: null });
    else gate.set({ recovered: true, away: "parked" });
    let reserveCalls = 0;
    const realReserve = gate.reserve.bind(gate);
    gate.reserve = ((...args: Parameters<typeof gate.reserve>) => {
      reserveCalls++;
      options?.onReserve?.();
      return realReserve(...args);
    }) as typeof gate.reserve;
    let ensureRelayCalls = 0;
    const coordinator = {
      runtimeId: "browser-main",
      gate,
      get unanswered() {
        return options?.unanswered ?? false;
      },
      report: () =>
        options?.refused
          ? { phase: "failed" as const, since: new Date(), refused: options.refused }
          : options?.unanswered
            ? { phase: "waking" as const, since: new Date() }
            : undefined,
      setAdopter: () => undefined,
      recover: async () => undefined,
      retire: async () => undefined,
      close: () => undefined,
      ensureRelayAttached: async () => {
        ensureRelayCalls++;
        await options?.onEnsureRelay?.();
      },
    } as unknown as BrowserPoolCoordinator;
    const service = new BrowserService({
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "test", privateKey: keys.privateKey }),
      personal: true,
      pooledOnly: true,
      requireAgentAccess: options?.requireAgentAccess ?? (async () => undefined),
      targetResolver: {
        resolve: () => undefined,
        placements: () => [],
      },
      onSessionsChanged: () => undefined,
      onError: () => undefined,
    });
    if (options?.unavailableReason) service.setPooledUnavailableReason(options.unavailableReason);
    const originalList = repository.listEligibleBrowserRunners.bind(repository);
    repository.listEligibleBrowserRunners = async () => [
      ...(await originalList()),
      {
        id: runnerId,
        kind: "main",
        name: "Cloud Computer",
        allowedModules: ["browser"],
        ownerKind: "deployment",
        ownerUserId: null,
      },
    ];
    await service.adoptPool(runnerId, coordinator, {
      label: "Cloud Computer",
      environmentIds: [],
    });
    cleanups.push(() => service.close());
    return {
      ownerId,
      runnerId,
      repository,
      kept,
      withdrawn,
      gate,
      service,
      getReserveCalls: () => reserveCalls,
      getEnsureRelayCalls: () => ensureRelayCalls,
    };
  };

  it("checks exact agent profile grant and device switch before taking any hold or dialing a running pool with detached relay", async () => {
    let deviceBrowserAllowed = true;
    const setup = await makePooledSetup({
      gateOpen: true,
      requireAgentAccess: async (id) => {
        if (!deviceBrowserAllowed)
          throw new DeviceAccessRefusal("device-access-off", DeviceIdSchema.parse(id), "browser");
      },
    });
    const agent = {
      ownerId: setup.ownerId,
      agentBindingId: selectedWork,
      owner: selectedAgent,
    };

    // Narrowed grant before entry: profile outside grant gets not_found with 0 reservations and 0 relay dials.
    await expect(
      setup.service.openTab(
        setup.ownerId,
        {
          type: "browser.tab.open",
          idempotencyKey: `narrowed-${randomUUID()}`,
          identity: { kind: "profile", profileId: setup.withdrawn.id },
          url: "https://example.test/denied",
        },
        agent,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(setup.getReserveCalls()).toBe(0);
    expect(setup.getEnsureRelayCalls()).toBe(0);
    expect(setup.gate.held).toBe(0);

    // Narrowed grant AFTER entry check (while listing eligible runners), with gate admitting and
    // relay detached: must still get not_found with 0 reservations and 0 relay dials, never an
    // availability refusal.
    const baseList = setup.repository.listEligibleBrowserRunners.bind(setup.repository);
    let narrowOnNextList = true;
    setup.repository.listEligibleBrowserRunners = async () => {
      if (narrowOnNextList) {
        narrowOnNextList = false;
        setup.repository.granted = [];
      }
      return baseList();
    };
    await expect(
      setup.service.openTab(
        setup.ownerId,
        {
          type: "browser.tab.open",
          idempotencyKey: `narrowed-mid-${randomUUID()}`,
          identity: { kind: "profile", profileId: setup.kept.id },
          url: "https://example.test/denied-mid",
        },
        agent,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(setup.getReserveCalls()).toBe(0);
    expect(setup.getEnsureRelayCalls()).toBe(0);
    expect(setup.gate.held).toBe(0);

    // Device browser switch off: granted profile must get device-access-off with 0 reservations and 0 relay dials.
    setup.repository.granted = [setup.kept.id];
    deviceBrowserAllowed = false;
    await expect(
      setup.service.openTab(
        setup.ownerId,
        {
          type: "browser.tab.open",
          idempotencyKey: `device-off-${randomUUID()}`,
          identity: { kind: "profile", profileId: setup.kept.id },
          url: "https://example.test/device-off",
        },
        agent,
      ),
    ).rejects.toMatchObject({ code: "forbidden", reason: "device-access-off" });
    expect(setup.getReserveCalls()).toBe(0);
    expect(setup.getEnsureRelayCalls()).toBe(0);
    expect(setup.gate.held).toBe(0);
  });

  it("runs the exact grant read last before reserving so narrowing during the device read takes zero reservations or dials", async () => {
    let setup!: Awaited<ReturnType<typeof makePooledSetup>>;
    setup = await makePooledSetup({
      gateOpen: true,
      requireAgentAccess: async () => {
        // Narrow the grant while the device-access read is in flight.
        setup.repository.granted = [];
      },
    });
    const agent = {
      ownerId: setup.ownerId,
      agentBindingId: selectedWork,
      owner: selectedAgent,
    };
    await expect(
      setup.service.openTab(
        setup.ownerId,
        {
          type: "browser.tab.open",
          idempotencyKey: `narrow-during-device-${randomUUID()}`,
          identity: { kind: "profile", profileId: setup.kept.id },
          url: "https://example.test/narrow-during-device",
        },
        agent,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(setup.getReserveCalls()).toBe(0);
    expect(setup.getEnsureRelayCalls()).toBe(0);
    expect(setup.gate.held).toBe(0);
  });

  it("refuses immediately instead of waiting on a pending pooled relay when Browser access is off before or during wait", async () => {
    vi.useFakeTimers();
    try {
      let deviceBrowserAllowed = false;
      let waitCalls = 0;
      let waitEntered!: () => void;
      const enteredWait = new Promise<void>((resolve) => {
        waitEntered = resolve;
      });
      let waitSignalAborted = false;
      const keys = generateKeyPairSync("ed25519");
      const ownerId = createId("user");
      const runnerId = createId("runner");
      const repository = new SelectedGrantRepository(ownerId);
      const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
      repository.granted = [kept.id];
      const gate = new BrowserPoolGate();
      gate.set({ recovered: true, away: null });
      let reserveCalls = 0;
      const realReserve = gate.reserve.bind(gate);
      gate.reserve = ((...args: Parameters<typeof gate.reserve>) => {
        reserveCalls++;
        return realReserve(...args);
      }) as typeof gate.reserve;
      const coordinator = {
        runtimeId: "browser-main",
        gate,
        unanswered: false,
        report: () => undefined,
        setAdopter: () => undefined,
        recover: async () => undefined,
        retire: async () => undefined,
        close: () => undefined,
        ensureRelayAttached: async () => undefined,
      } as unknown as BrowserPoolCoordinator;
      const service = new BrowserService({
        ...profileStateOptions,
        repository,
        signer: new BrowserAttachTicketSigner({ keyId: "test", privateKey: keys.privateKey }),
        personal: true,
        pooledOnly: true,
        requireAgentAccess: async (id) => {
          if (!deviceBrowserAllowed)
            throw new DeviceAccessRefusal("device-access-off", DeviceIdSchema.parse(id), "browser");
        },
        targetResolver: {
          resolve: () => undefined,
          placements: () => [],
          pendingAdmission: (id) => id === runnerId,
          waitForTarget: (_id, signal) => {
            waitCalls++;
            waitEntered();
            return new Promise<void>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  waitSignalAborted = true;
                  reject(signal.reason);
                },
                { once: true },
              );
            });
          },
        },
        onSessionsChanged: () => undefined,
        onError: () => undefined,
      });
      const originalList = repository.listEligibleBrowserRunners.bind(repository);
      repository.listEligibleBrowserRunners = async () => [
        ...(await originalList()),
        {
          id: runnerId,
          kind: "main",
          name: "Cloud Computer",
          allowedModules: ["browser"],
          ownerKind: "deployment",
          ownerUserId: null,
        },
      ];
      await service.adoptPool(runnerId, coordinator, {
        label: "Cloud Computer",
        environmentIds: [],
      });
      cleanups.push(() => service.close());
      const agent = {
        ownerId,
        agentBindingId: selectedWork,
        owner: selectedAgent,
      };

      // Switch off BEFORE pending-admission wait: immediate refusal, zero waitForTarget or reserve calls.
      await expect(
        service.openTab(
          ownerId,
          {
            type: "browser.tab.open",
            idempotencyKey: `pending-off-before-${randomUUID()}`,
            identity: { kind: "profile", profileId: kept.id },
            placement: { kind: "runner", runnerId },
            url: "https://example.test/pending-off-before",
          },
          agent,
        ),
      ).rejects.toMatchObject({ code: "forbidden", reason: "device-access-off" });
      expect(waitCalls).toBe(0);
      expect(reserveCalls).toBe(0);

      // Switch turned off DURING pending-admission wait: aborts waitForTarget and refuses immediately.
      deviceBrowserAllowed = true;
      const opening = service.openTab(
        ownerId,
        {
          type: "browser.tab.open",
          idempotencyKey: `pending-off-during-${randomUUID()}`,
          identity: { kind: "profile", profileId: kept.id },
          placement: { kind: "runner", runnerId },
          url: "https://example.test/pending-off-during",
        },
        agent,
      );
      await withTimeout(enteredWait, 5_000, {
        timeoutError: () => new Error("waitForTarget was not entered"),
      });
      deviceBrowserAllowed = false;
      await service.withRunnerAdmission(runnerId, () => service.disableAgentAccess(runnerId));
      await expect(opening).rejects.toMatchObject({
        code: "forbidden",
        reason: "device-access-off",
      });
      expect(waitCalls).toBe(1);
      expect(waitSignalAborted).toBe(true);
      expect(reserveCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries the pool's unreachable reason (not generic timeout) when an ordinary 18s person open gets no answer, while keeping the placement offered", async () => {
    vi.useFakeTimers();
    try {
      const setup = await makePooledSetup({
        gateOpen: false,
        unanswered: true,
        unavailableReason: () =>
          "Your Cloud Computer’s browser couldn’t be reached. Try again in a moment.",
      });
      // Placement stays offered so asking is the retry.
      expect(setup.service.resourcePlacements()).toMatchObject([
        { runnerId: setup.runnerId, available: true },
      ]);
      const opening = setup.service.openTab(setup.ownerId, {
        type: "browser.tab.open",
        idempotencyKey: `unreachable-18s-${randomUUID()}`,
        identity: { kind: "profile", profileId: setup.kept.id },
        url: "https://example.test/unreachable",
      });
      const settled = opening.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(18_000);
      expect(await settled).toMatchObject({
        error: {
          code: "conflict",
          reason: "browser-pool-unreachable",
          message: "Your Cloud Computer’s browser couldn’t be reached. Try again in a moment.",
        },
      });
      // Placement still stays offered for a retry.
      expect(setup.service.resourcePlacements()).toMatchObject([
        { runnerId: setup.runnerId, available: true },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a waiting person open at once with the pool's start-refusal reason when the controller answers no, and retries on the next open", async () => {
    vi.useFakeTimers();
    try {
      let refused: string | undefined;
      let demandCount = 0;
      const setup = await makePooledSetup({
        gateOpen: false,
        unavailableReason: () =>
          refused
            ? "Your Cloud Computer’s browser can’t start right now. Your tabs and sign-ins are kept."
            : "Setting up your browser… This can take a few minutes.",
      });
      // Wire the coordinator's refusal into the mock report() too.
      const pool = setup.service.resourcePlacements();
      expect(pool).toMatchObject([{ runnerId: setup.runnerId, available: true }]);
      setup.gate.onChange = () => {
        demandCount++;
        if (demandCount === 1) {
          refused = "egress-proxy-down";
          setup.gate.noteAttemptRefused("egress-proxy-down", true);
        } else {
          refused = undefined;
          setup.gate.set({ recovered: true, away: null });
        }
      };

      // Ordinary person open (18s deadline): must end immediately on refusal without advancing timers.
      const firstOpen = setup.service.openTab(setup.ownerId, {
        type: "browser.tab.open",
        idempotencyKey: `refused-now-${randomUUID()}`,
        identity: { kind: "profile", profileId: setup.kept.id },
        url: "https://example.test/refused",
      });
      await expect(firstOpen).rejects.toMatchObject({
        code: "conflict",
        reason: "browser-pool-refused",
        message:
          "Your Cloud Computer’s browser can’t start right now. Your tabs and sign-ins are kept.",
      });
      // Placement stays offered so asking is the retry.
      expect(setup.service.resourcePlacements()).toMatchObject([
        { runnerId: setup.runnerId, available: true },
      ]);
      // Next open creates fresh demand, wakes the gate, and reaches target resolution (0 holds leaked).
      await expect(
        setup.service.openTab(setup.ownerId, {
          type: "browser.tab.open",
          idempotencyKey: `retry-after-refusal-${randomUUID()}`,
          identity: { kind: "profile", profileId: setup.kept.id },
          url: "https://example.test/retry",
        }),
      ).rejects.toMatchObject({ reason: "browser-pool-disconnected" });
      expect(demandCount).toBe(2);
      expect(setup.gate.held).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases and re-waits in the identity-open loop when a running gate closes to reconnecting before a target is ready", async () => {
    let transitionOnce = true;
    let targetReady = false;
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");
    const runnerId = createId("runner");
    const repository = new SelectedGrantRepository(ownerId);
    const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
    const gate = new BrowserPoolGate();
    gate.set({ recovered: true, away: null });
    let reserveCalls = 0;
    const realReserve = gate.reserve.bind(gate);
    gate.reserve = ((...args: Parameters<typeof gate.reserve>) => {
      reserveCalls++;
      return realReserve(...args);
    }) as typeof gate.reserve;
    const coordinator = {
      runtimeId: "browser-main",
      gate,
      unanswered: false,
      report: () => undefined,
      identity: () => ({
        runnerId,
        runtimeId: "browser-main",
        slotId: "bps_test",
        term: 1,
        instanceId: "guest-1",
        epoch: 1,
      }),
      fence: () => ({ slot: "bps_test", term: 1, instance: "guest-1", epoch: 1 }),
      setAdopter: () => undefined,
      recover: async () => undefined,
      retire: async () => undefined,
      close: () => undefined,
      ensureRelayAttached: async () => {
        if (transitionOnce) {
          transitionOnce = false;
          // Simulates a running gate closing to reconnecting as pendingChannelLoss lands.
          gate.set({ recovered: true, away: "reconnecting" });
          setTimeout(() => {
            targetReady = true;
            gate.set({ recovered: true, away: null });
          }, 10);
        }
      },
    } as unknown as BrowserPoolCoordinator;
    const bindSpy = vi.spyOn(repository, "bindBrowserTabOpen");
    const service = new BrowserService({
      ...profileStateOptions,
      repository,
      signer: new BrowserAttachTicketSigner({ keyId: "test", privateKey: keys.privateKey }),
      personal: true,
      pooledOnly: true,
      onSessionsChanged: () => undefined,
      onError: () => undefined,
      targetResolver: {
        resolve: () =>
          targetReady
            ? ({
                runnerId,
                runtimeId: "browser-main",
                openSocket: async () => {
                  throw new OpensteerError({ code: "conflict", message: "reached-connect" });
                },
              } as unknown as import("./browser-service.js").BrowserRuntimeTarget)
            : undefined,
        placements: () => [],
      },
    });
    const originalList = repository.listEligibleBrowserRunners.bind(repository);
    repository.listEligibleBrowserRunners = async () => [
      ...(await originalList()),
      {
        id: runnerId,
        kind: "main",
        name: "Cloud Computer",
        allowedModules: ["browser"],
        ownerKind: "deployment",
        ownerUserId: null,
      },
    ];
    await service.adoptPool(runnerId, coordinator, { label: "Cloud Computer", environmentIds: [] });
    cleanups.push(() => service.close());

    // The open enters with gate open (reserve #1), transitions to reconnecting, releases & continues,
    // waits for reconnect (reserve #2), and enters session start with zero leaked holds afterwards.
    await expect(
      service.openTab(ownerId, {
        type: "browser.tab.open",
        idempotencyKey: `reconnect-continue-${randomUUID()}`,
        identity: { kind: "profile", profileId: kept.id },
        url: "https://example.test/reconnected",
      }),
    ).rejects.toMatchObject({ reason: "browser-tab-open-failed" });
    expect(bindSpy).toHaveBeenCalledTimes(1);
    expect(reserveCalls).toBe(2);
    expect(gate.held).toBe(0);
  });

  it("cancels an agent's post-reservation pending-relay wait and releases its gate hold when Browser access is turned off", async () => {
    vi.useFakeTimers();
    try {
      let deviceBrowserAllowed = true;
      let pending = false;
      let waitEntered!: () => void;
      const enteredWait = new Promise<void>((resolve) => {
        waitEntered = resolve;
      });
      let waitSignalAborted = false;
      const keys = generateKeyPairSync("ed25519");
      const ownerId = createId("user");
      const runnerId = createId("runner");
      const repository = new SelectedGrantRepository(ownerId);
      const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
      repository.granted = [kept.id];
      const gate = new BrowserPoolGate();
      gate.set({ recovered: true, away: null });
      const realReserve = gate.reserve.bind(gate);
      gate.reserve = ((...args: Parameters<typeof gate.reserve>) => {
        // Relay becomes pending right after reservation is granted (after initial selection check).
        pending = true;
        return realReserve(...args);
      }) as typeof gate.reserve;
      const coordinator = {
        runtimeId: "browser-main",
        gate,
        unanswered: false,
        report: () => undefined,
        setAdopter: () => undefined,
        recover: async () => undefined,
        retire: async () => undefined,
        close: () => undefined,
        ensureRelayAttached: async () => undefined,
      } as unknown as BrowserPoolCoordinator;
      const service = new BrowserService({
        ...profileStateOptions,
        repository,
        signer: new BrowserAttachTicketSigner({ keyId: "test", privateKey: keys.privateKey }),
        personal: true,
        pooledOnly: true,
        requireAgentAccess: async (id) => {
          if (!deviceBrowserAllowed)
            throw new DeviceAccessRefusal("device-access-off", DeviceIdSchema.parse(id), "browser");
        },
        targetResolver: {
          resolve: () => undefined,
          placements: () => [],
          pendingAdmission: (id) => pending && id === runnerId,
          waitForTarget: (_id, signal) => {
            waitEntered();
            return new Promise<void>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => {
                  waitSignalAborted = true;
                  reject(signal.reason);
                },
                { once: true },
              );
            });
          },
        },
        onSessionsChanged: () => undefined,
        onError: () => undefined,
      });
      const originalList = repository.listEligibleBrowserRunners.bind(repository);
      repository.listEligibleBrowserRunners = async () => [
        ...(await originalList()),
        {
          id: runnerId,
          kind: "main",
          name: "Cloud Computer",
          allowedModules: ["browser"],
          ownerKind: "deployment",
          ownerUserId: null,
        },
      ];
      await service.adoptPool(runnerId, coordinator, {
        label: "Cloud Computer",
        environmentIds: [],
      });
      cleanups.push(() => service.close());
      const agent = {
        ownerId,
        agentBindingId: selectedWork,
        owner: selectedAgent,
      };

      const opening = service.openTab(
        ownerId,
        {
          type: "browser.tab.open",
          idempotencyKey: `post-reserve-off-${randomUUID()}`,
          identity: { kind: "profile", profileId: kept.id },
          placement: { kind: "runner", runnerId },
          url: "https://example.test/post-reserve-off",
        },
        agent,
      );
      await withTimeout(enteredWait, 5_000, {
        timeoutError: () => new Error("post-reservation waitForTarget was not entered"),
      });
      expect(gate.held).toBe(1);
      deviceBrowserAllowed = false;
      await service.withRunnerAdmission(runnerId, () => service.disableAgentAccess(runnerId));
      await expect(opening).rejects.toMatchObject({
        code: "forbidden",
        reason: "device-access-off",
      });
      expect(waitSignalAborted).toBe(true);
      expect(gate.held).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs the exact grant read last before reserving on existing-page bind and restore so narrowing during device or ownership reads takes zero reservations", async () => {
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");
    const runnerId = createId("runner");
    const repository = new SelectedGrantRepository(ownerId);
    const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
    repository.granted = [kept.id];
    const memory = memoryTabs();
    const gate = new BrowserPoolGate();
    gate.set({ recovered: true, away: null });
    let reserveCalls = 0;
    const realReserve = gate.reserve.bind(gate);
    gate.reserve = ((...args: Parameters<typeof gate.reserve>) => {
      reserveCalls++;
      return realReserve(...args);
    }) as typeof gate.reserve;
    const coordinator = {
      runtimeId: "browser-main",
      gate,
      unanswered: false,
      report: () => undefined,
      setAdopter: () => undefined,
      recover: async () => undefined,
      retire: async () => undefined,
      close: () => undefined,
      ensureRelayAttached: async () => undefined,
    } as unknown as BrowserPoolCoordinator;
    let narrowOnDeviceRead = false;
    const service = new BrowserService({
      ...profileStateOptions,
      repository,
      tabs: memory.store,
      tabPlaces: { write: async () => false, notice: () => {} },
      signer: new BrowserAttachTicketSigner({ keyId: "test", privateKey: keys.privateKey }),
      personal: true,
      pooledOnly: true,
      requireAgentAccess: async () => {
        if (narrowOnDeviceRead) {
          narrowOnDeviceRead = false;
          repository.granted = [];
        }
      },
      targetResolver: {
        resolve: () => undefined,
        placements: () => [],
      },
      onSessionsChanged: () => undefined,
      onError: () => undefined,
    });
    const originalList = repository.listEligibleBrowserRunners.bind(repository);
    repository.listEligibleBrowserRunners = async () => [
      ...(await originalList()),
      {
        id: runnerId,
        kind: "main",
        name: "Cloud Computer",
        allowedModules: ["browser"],
        ownerKind: "deployment",
        ownerUserId: null,
      },
    ];
    await service.adoptPool(runnerId, coordinator, { label: "Cloud Computer", environmentIds: [] });
    cleanups.push(() => service.close());

    // 1) Existing-page bind: narrowing grant during the device-access read before reservation takes 0 holds.
    const existingSession = await repository.createBrowserSession({
      id: createBrowserSessionId(),
      placementKey: `runner:${runnerId}`,
      runnerId,
      runtimeId: "browser-main",
      profileId: kept.id,
      origin: "person",
      opener: { kind: "person", userId: ownerId },
    });
    const surfaceId = createId("tab");
    const existingRow = {
      id: surfaceId,
      ownerId,
      kind: "page" as const,
      generation: 1,
      computerId: runnerId,
      profileId: kept.id,
      url: "https://example.test/existing",
      title: "Existing",
      state: "open" as const,
      pageBinding: {
        sessionId: existingSession.id,
        surfaceId,
        lineageId: existingSession.id,
      },
    };
    memory.rows.set(surfaceId, existingRow as never);
    narrowOnDeviceRead = true;
    await expect(
      service.pageTabs.bindBrowserScript!(
        {
          authority: { ownerId, agentBindingId: selectedWork },
          owner: selectedAgent,
        } as never,
        existingRow as never,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(reserveCalls).toBe(0);
    expect(gate.held).toBe(0);

    // 2) Restore path (ended session -> #restoreWorkspacePage -> #admitStart): narrowing during device read takes 0 holds.
    repository.granted = [kept.id];
    await repository.transitionBrowserSession({
      sessionId: existingSession.id,
      from: ["starting", "ready"],
      state: "closed",
    });
    narrowOnDeviceRead = true;
    await expect(
      service.pageTabs.bindBrowserScript!(
        {
          authority: { ownerId, agentBindingId: selectedWork },
          owner: selectedAgent,
        } as never,
        existingRow as never,
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(reserveCalls).toBe(0);
    expect(gate.held).toBe(0);
  });

  it("omits the tabs-and-sign-ins-kept promise when a refusal did not prove saved state was kept", async () => {
    vi.useFakeTimers();
    try {
      const setup = await makePooledSetup({ gateOpen: false });
      setup.gate.onChange = () => {
        setup.gate.noteAttemptRefused("resume-refused", false);
      };
      await expect(
        setup.service.openTab(setup.ownerId, {
          type: "browser.tab.open",
          idempotencyKey: `refused-no-saved-state-${randomUUID()}`,
          identity: { kind: "profile", profileId: setup.kept.id },
          url: "https://example.test/refused-fresh",
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        reason: "browser-pool-start-refused",
        message: "Your Cloud Computer’s browser can’t start right now. Try again in a moment.",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports unreachable instead of a stale refusal when a new open times out while retrying a refused wake", async () => {
    vi.useFakeTimers();
    try {
      const keys = generateKeyPairSync("ed25519");
      const ownerId = createId("user");
      const runnerId = createId("runner");
      const repository = new SelectedGrantRepository(ownerId);
      const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
      const gate = new BrowserPoolGate();
      gate.set({ recovered: true, away: "parked" });
      const coordinator = {
        runtimeId: "browser-main",
        gate,
        unanswered: false,
        retryingRefused: true,
        report: () => ({
          phase: "failed" as const,
          since: new Date(),
          refused: "egress-required",
          savedStateKept: true,
        }),
        setAdopter: () => undefined,
        recover: async () => undefined,
        retire: async () => undefined,
        close: () => undefined,
        ensureRelayAttached: async () => undefined,
      } as unknown as BrowserPoolCoordinator;
      const service = new BrowserService({
        ...profileStateOptions,
        repository,
        signer: new BrowserAttachTicketSigner({ keyId: "test", privateKey: keys.privateKey }),
        personal: true,
        pooledOnly: true,
        targetResolver: { resolve: () => undefined, placements: () => [] },
        onSessionsChanged: () => undefined,
        onError: () => undefined,
      });
      const originalList = repository.listEligibleBrowserRunners.bind(repository);
      repository.listEligibleBrowserRunners = async () => [
        ...(await originalList()),
        {
          id: runnerId,
          kind: "main",
          name: "Cloud Computer",
          allowedModules: ["browser"],
          ownerKind: "deployment",
          ownerUserId: null,
        },
      ];
      await service.adoptPool(runnerId, coordinator, {
        label: "Cloud Computer",
        environmentIds: [],
      });
      cleanups.push(() => service.close());

      const opening = service.openTab(ownerId, {
        type: "browser.tab.open",
        idempotencyKey: `retry-timeout-${randomUUID()}`,
        identity: { kind: "profile", profileId: kept.id },
        url: "https://example.test/retry-timeout",
      });
      const settled = opening.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await vi.advanceTimersByTimeAsync(18_000);
      expect(await settled).toMatchObject({
        error: {
          code: "conflict",
          reason: "browser-pool-unreachable",
          message: "Your Cloud Computer’s browser couldn’t be reached. Try again in a moment.",
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["fenced", "slot-deleted"] as const)(
    "reports a definitively ended (%s) pool target as setting up instead of an outage",
    async (overReason) => {
      const keys = generateKeyPairSync("ed25519");
      const ownerId = createId("user");
      const runnerId = createId("runner");
      const repository = new SelectedGrantRepository(ownerId);
      const kept = await repository.createBrowserProfile({ ownerId, name: "Kept" });
      const gate = new BrowserPoolGate();
      gate.set({ recovered: true, away: null, hold: "over" });
      const coordinator = {
        runtimeId: "browser-main",
        gate,
        unanswered: false,
        over: overReason,
        report: () => ({
          phase: "failed" as const,
          since: new Date(),
          refused: overReason,
          savedStateKept: false,
        }),
        setAdopter: () => undefined,
        recover: async () => undefined,
        retire: async () => undefined,
        close: () => undefined,
        ensureRelayAttached: async () => undefined,
      } as unknown as BrowserPoolCoordinator;
      const service = new BrowserService({
        ...profileStateOptions,
        repository,
        signer: new BrowserAttachTicketSigner({ keyId: "test", privateKey: keys.privateKey }),
        personal: true,
        pooledOnly: true,
        targetResolver: { resolve: () => undefined, placements: () => [] },
        onSessionsChanged: () => undefined,
        onError: () => undefined,
      });
      const originalList = repository.listEligibleBrowserRunners.bind(repository);
      repository.listEligibleBrowserRunners = async () => [
        ...(await originalList()),
        {
          id: runnerId,
          kind: "main",
          name: "Cloud Computer",
          allowedModules: ["browser"],
          ownerKind: "deployment",
          ownerUserId: null,
        },
      ];
      await service.adoptPool(runnerId, coordinator, {
        label: "Cloud Computer",
        environmentIds: [],
      });
      cleanups.push(() => service.close());

      // Both default-placement open and explicit-placement open report setting up, not an outage.
      await expect(
        service.openTab(ownerId, {
          type: "browser.tab.open",
          idempotencyKey: `over-${overReason}-${randomUUID()}`,
          identity: { kind: "profile", profileId: kept.id },
          url: "https://example.test/over",
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        reason: "browser-pool-setting-up",
        message: "Setting up your browser… This can take a few minutes.",
      });
      await expect(
        service.openTab(ownerId, {
          type: "browser.tab.open",
          idempotencyKey: `over-explicit-${overReason}-${randomUUID()}`,
          identity: { kind: "profile", profileId: kept.id },
          placement: { kind: "runner", runnerId },
          url: "https://example.test/over-explicit",
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        reason: "browser-pool-setting-up",
        message: "Setting up your browser… This can take a few minutes.",
      });
    },
  );

  it("answers with the refusal words at once when selecting a sleeping tab or restoring an ended tab", async () => {
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");
    const runnerId = createId("runner");
    const repository = new SelectedGrantRepository(ownerId);
    const memory = memoryTabs();
    const profile = await repository.createBrowserProfile({ ownerId, name: "Default" });
    const gate = new BrowserPoolGate();
    gate.set({ recovered: true, away: "parked", hold: null });
    let lastRefusal:
      | { readonly refused: string; readonly savedStateKept: boolean; readonly since: Date }
      | undefined;
    const coordinator = {
      runtimeId: "browser-main",
      gate,
      unanswered: false,
      over: undefined,
      report: () => (lastRefusal ? { phase: "failed" as const, ...lastRefusal } : undefined),
      setAdopter: () => undefined,
      recover: async () => undefined,
      retire: async () => undefined,
      close: () => undefined,
      ensureRelayAttached: async () => undefined,
    } as unknown as BrowserPoolCoordinator;
    const service = new BrowserService({
      ...profileStateOptions,
      repository,
      tabs: memory.store,
      tabPlaces: { write: async () => false, notice: () => {} },
      signer: new BrowserAttachTicketSigner({ keyId: "test", privateKey: keys.privateKey }),
      personal: true,
      pooledOnly: true,
      targetResolver: { resolve: () => undefined, placements: () => [] },
      onSessionsChanged: () => undefined,
      onError: () => undefined,
    });
    const originalList = repository.listEligibleBrowserRunners.bind(repository);
    repository.listEligibleBrowserRunners = async () => [
      ...(await originalList()),
      {
        id: runnerId,
        kind: "main",
        name: "Cloud Computer",
        allowedModules: ["browser"],
        ownerKind: "deployment",
        ownerUserId: null,
      },
    ];
    await service.adoptPool(runnerId, coordinator, {
      label: "Cloud Computer",
      environmentIds: [],
    });
    cleanups.push(() => service.close());

    const liveSessionId = createBrowserSessionId();
    await repository.createBrowserSession({
      id: liveSessionId,
      opener: { kind: "person", userId: ownerId },
      placementKey: `runner:${runnerId}`,
      runnerId,
      origin: "person",
      profileId: profile.id,
      runtimeId: "browser-main",
    });
    await repository.transitionBrowserSession({ sessionId: liveSessionId, state: "ready" });

    const liveTabId = BrowserSurfaceIdSchema.parse(`srf_${randomUUID()}`);
    const liveRow = {
      id: liveTabId,
      ownerId,
      kind: "page",
      generation: 1,
      computerId: runnerId,
      profileId: profile.id,
      title: "Sleeping",
      url: "https://example.test/sleeping",
      pageBinding: { sessionId: liveSessionId, surfaceId: liveTabId },
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
    } as unknown as TabRecord;
    memory.rows.set(liveTabId, liveRow);

    // 1. Selecting an existing sleeping tab refuses at once with savedStateKept wording.
    const startedActivate = Date.now();
    const activating = service.pageTabs.activate(ownerId, liveRow, "activate-refused");
    await vi.waitFor(() => expect(gate.demand).toBe(true));
    lastRefusal = {
      refused: "profile-disk-missing",
      savedStateKept: true,
      since: new Date(),
    };
    gate.noteAttemptRefused("profile-disk-missing", true);
    await expect(activating).rejects.toMatchObject({
      reason: "browser-pool-refused",
      message:
        "Your Cloud Computer’s browser can’t start right now. Your tabs and sign-ins are kept.",
    });
    expect(Date.now() - startedActivate).toBeLessThan(2_000);

    // 2. Restoring a tab whose session ended refuses at once without promising saved state kept.
    const endedTabId = BrowserSurfaceIdSchema.parse(`srf_${randomUUID()}`);
    const endedRow = {
      ...liveRow,
      id: endedTabId,
      profileId: null,
      pageBinding: { sessionId: createBrowserSessionId(), surfaceId: endedTabId },
    } as unknown as TabRecord;
    memory.rows.set(endedTabId, endedRow);
    const startedRestore = Date.now();
    const restoring = service.pageTabs.activate(ownerId, endedRow, "restore-refused");
    void restoring.catch(() => undefined);
    await vi.waitFor(() => expect(gate.demand).toBe(true));
    lastRefusal = {
      refused: "resume-failed",
      savedStateKept: false,
      since: new Date(),
    };
    gate.noteAttemptRefused("resume-failed", false);
    await expect(restoring).rejects.toMatchObject({
      reason: "browser-pool-start-refused",
      message: "Your Cloud Computer’s browser can’t start right now. Try again in a moment.",
    });
    expect(Date.now() - startedRestore).toBeLessThan(2_000);
  });

  it("P1-5: holds pool.gate.viewing() for /v1/media viewers, returns tryAgain for parked watch, and wakes parked control", async () => {
    const keys = generateKeyPairSync("ed25519");
    const ownerId = createId("user");
    const runnerId = createId("runner");
    const repository = new MemoryBrowserRepository(ownerId);
    const surfaceId = BrowserSurfaceIdSchema.parse(`surface_${randomUUID()}`);
    const target: BrowserRuntimeTargetResolver = {
      placements: () => [
        {
          available: true,
          agents: true,
          environmentIds: [],
          kind: "runner",
          label: "Cloud Computer",
          runnerId,
          runtimeId: "browser-main",
        },
      ],
      resolve: (placement) =>
        placement.runnerId === runnerId
          ? ({
              connect: (ticket: string) => {
                const claims = JSON.parse(
                  Buffer.from(ticket.split(".")[1]!, "base64url").toString("utf8"),
                ) as { sessionId: BrowserSessionId };
                const socket = Object.assign(new EventEmitter(), {
                  readyState: WebSocket.OPEN as number,
                  OPEN: WebSocket.OPEN,
                  CONNECTING: WebSocket.CONNECTING,
                  initialPage: {
                    operationKey: claims.sessionId,
                    navigation: "blank" as const,
                    surfaceId,
                  },
                  send: vi.fn((_raw: unknown, optionsOrCb?: unknown, maybeCb?: unknown) => {
                    const cb =
                      typeof maybeCb === "function"
                        ? maybeCb
                        : typeof optionsOrCb === "function"
                          ? optionsOrCb
                          : undefined;
                    if (cb) (cb as (error?: Error) => void)();
                  }),
                  close: vi.fn(() => {
                    if (socket.readyState === WebSocket.CLOSED) return;
                    socket.readyState = WebSocket.CLOSED;
                    socket.emit("close", 1000, Buffer.from("closed"));
                  }),
                  terminate: vi.fn(() => {
                    if (socket.readyState === WebSocket.CLOSED) return;
                    socket.readyState = WebSocket.CLOSED;
                    socket.emit("close", 1006, Buffer.from("terminated"));
                  }),
                  ping: vi.fn(),
                });
                queueMicrotask(() => {
                  socket.emit("open");
                  socket.emit(
                    "message",
                    Buffer.from(
                      JSON.stringify({
                        type: "browser.snapshot",
                        sessionId: claims.sessionId,
                        access: "read-write",
                        state: "ready",
                        dialog: null,
                        surfaceState: 1,
                        targetedStreamingVersion: 1,
                      }),
                    ),
                    false,
                  );
                  const rows = new Map([
                    [
                      surfaceId,
                      BrowserTabRecordSchema.parse({
                        id: surfaceId,
                        order: 0,
                        title: "Pooled Media Tab",
                        url: "https://example.test/pooled-media",
                        state: "live",
                        icon: null,
                        openerId: null,
                        documentId: "doc-pooled",
                        geometryRevision: 1,
                        loading: false,
                        navigationFailed: false,
                        canGoBack: false,
                        canGoForward: false,
                        sizedByAgent: false,
                      }),
                    ],
                  ]);
                  const publisher = new KeyedStreamPublisher({
                    ids: () => rows.keys(),
                    read: (id) => rows.get(BrowserSurfaceIdSchema.parse(id)),
                    meta: () => ({ activeId: surfaceId, inventoryRevision: 1 }),
                    targetBytes: 64 * 1024,
                    envelopeBytes: 256,
                  });
                  for (let frame = publisher.next(); frame; frame = publisher.next()) {
                    socket.emit(
                      "message",
                      Buffer.from(JSON.stringify({ type: "browser.tabs", stream: frame })),
                      false,
                    );
                    publisher.settled(frame, true);
                  }
                });
                return socket as unknown as WebSocket;
              },
              cdpBoundary: true,
              surfaceState: 1,
              sharedControl: true,
              placementKey: `runner:${runnerId}:browser-main`,
              runtimeId: "browser-main",
            } as unknown as BrowserRuntimeTarget)
          : undefined,
    };
    const gate = new BrowserPoolGate();
    gate.set({ recovered: true, away: null, hold: null });
    const slotId = `bps_${randomUUID()}`;
    const instanceId = randomUUID();
    const coordinator = {
      runtimeId: "browser-main",
      gate,
      unanswered: false,
      over: undefined,
      report: () => undefined,
      identity: () => ({
        runnerId,
        runtimeId: "browser-main",
        slotId,
        term: 1,
        instanceId,
        epoch: 1,
      }),
      fence: () => ({ slot: slotId, term: 1, instance: instanceId, epoch: 1 }),
      setAdopter: () => undefined,
      recover: async () => undefined,
      retire: async () => undefined,
      close: () => undefined,
      ensureRelayAttached: async () => undefined,
    } as unknown as BrowserPoolCoordinator;
    const signer = new BrowserAttachTicketSigner({
      keyId: "browser-main",
      privateKey: keys.privateKey,
    });
    const service = new BrowserService({
      ...profileStateOptions,
      repository,
      signer,
      poolSigner: signer,
      personal: true,
      pooledOnly: true,
      targetResolver: target,
      onSessionsChanged: () => undefined,
      onError: () => undefined,
    });
    const originalList = repository.listEligibleBrowserRunners.bind(repository);
    repository.listEligibleBrowserRunners = async () => [
      ...(await originalList()),
      {
        id: runnerId,
        kind: "main",
        name: "Cloud Computer",
        allowedModules: ["browser"],
        ownerKind: "deployment",
        ownerUserId: null,
      },
    ];
    await service.adoptPool(runnerId, coordinator, {
      label: "Cloud Computer",
      environmentIds: [],
    });
    cleanups.push(() => service.close());

    const started = await service.start({ ownerId, fresh: true });
    const sessionId = started.session.id;
    expect(gate.viewers).toBe(0);
    expect(gate.held).toBe(0);

    // 1. Open pool + watch viewer acquires gate.viewing() hold (vetoing idle park) and releases cleanly.
    const watchAuth = await service.authorizeMediaViewer({
      userId: ownerId,
      sessionId,
      surfaceId,
      mode: "watch",
    });
    expect(watchAuth.allowed).toBe(true);
    if (!watchAuth.allowed) throw new Error("expected watch auth");
    expect(gate.viewers).toBe(1);
    expect(gate.held).toBe(0);
    expect(gate.beginPark(false)).toBe(false);

    // Reauthorization does NOT acquire a second viewing hold.
    const reauth = await service.authorizeMediaViewer({
      userId: ownerId,
      sessionId,
      surfaceId,
      mode: "watch",
      reauthorize: true,
    });
    expect(reauth.allowed).toBe(true);
    expect(gate.viewers).toBe(1);

    watchAuth.onDetached?.();
    expect(gate.viewers).toBe(0);

    // 2. Parked pool: watch viewer returns tryAgain immediately without creating wake demand.
    gate.set({ recovered: true, away: "parked", hold: null });
    const parkedWatch = await service.authorizeMediaViewer({
      userId: ownerId,
      sessionId,
      surfaceId,
      mode: "watch",
    });
    expect(parkedWatch).toEqual({
      allowed: false,
      code: 1013,
      reason: "Browser is waking",
    });
    expect(gate.demand).toBe(false);
    expect(gate.viewers).toBe(0);

    // 3. Parked pool: control viewer demands wake via #reservePool and acquires viewing() once awake!
    const controlPromise = service.authorizeMediaViewer({
      userId: ownerId,
      sessionId,
      surfaceId,
      mode: "control",
    });
    await vi.waitFor(() => expect(gate.demand).toBe(true));
    gate.set({ recovered: true, away: null, hold: null });
    const controlAuth = await controlPromise;
    expect(controlAuth.allowed).toBe(true);
    if (!controlAuth.allowed) throw new Error("expected control auth");
    expect(gate.viewers).toBe(1);
    expect(gate.held).toBe(0);
    controlAuth.onDetached?.();
    expect(gate.viewers).toBe(0);
  });

  it("captures settled previews after agent activity on saved tabs while skipping Guest tabs and subscribed viewers", async () => {
    const keys = generateKeyPairSync("ed25519");
    const runtime = await startFakeRuntime(keys.publicKey, "host-primary", {
      targetedStreaming: true,
    });
    const ownerId = createId("user");
    const repository = new MemoryBrowserRepository(ownerId);
    const backing: BrowserSessionRepository = repository;
    const profile = repository.addHostedProfile("Agent Preview Profile");
    const tabs = memoryTabs();
    const onKeep = vi.fn(async (_tabId: string) => undefined);
    const stills = new TabStills({ onKeep });
    const clock = new ManualClock(1_000);
    const service = freshService({
      keys,
      repository,
      runtime,
      tabs: tabs.store,
      tabStills: stills,
      tabPreview: true,
      tabRestoreVersion: true,
      activityClock: clock,
      actorMetadataTimeoutMs: 25,
    });

    const previewBytes = await sharp({
      create: { background: "#246", channels: 3, height: 288, width: 512 },
    })
      .jpeg()
      .toBuffer();

    const previewRequests: Array<{ surfaceId: string; documentId?: string }> = [];
    const actorTokens: string[] = [];
    const send = WebSocket.prototype.send;
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, ...args) {
      Reflect.apply(send, this, args);
      const [data] = args;
      if (typeof data !== "string") return;
      const parsed = BrowserClientMessageSchema.safeParse(JSON.parse(data));
      if (!parsed.success || parsed.data.type !== "cdp.command") return;
      if (parsed.data.actorToken) actorTokens.push(parsed.data.actorToken);
      if (parsed.data.command.method === browserHostMethods.tabPreview) {
        const params = parsed.data.command.parameters as {
          surfaceId: string;
          documentId?: string;
        };
        previewRequests.push(params);
        runtime.sendServer({
          type: "cdp.result",
          requestId: parsed.data.requestId,
          result: {
            data: previewBytes.toString("base64"),
            width: 512,
            height: 288,
          },
        });
        return;
      }
      runtime.sendServer({
        type: "cdp.result",
        requestId: parsed.data.requestId,
        result: {},
      });
    });

    const runId = createId("run");
    const threadId = createId("thread");
    const authority = { agentBindingId: `run:${runId}`, ownerId };
    vi.spyOn(repository, "listBrowserSessionViewers").mockResolvedValue({ userIds: [ownerId] });
    vi.spyOn(backing, "resolvePlaceActors").mockResolvedValue([
      {
        agentBindingId: authority.agentBindingId,
        ownerId,
        runId,
        owner: { kind: "task" as const, threadId },
        generation: 1,
        lineageThreadIds: [threadId],
      },
    ]);

    const opened = await service.openAgentSession({
      ...authority,
      profileId: profile.id,
    });
    const cdp = await service.attachCdpForAgent(
      { ...authority, sessionId: opened.session.id },
      () => undefined,
    );
    await withTimeout(cdp.request({ method: "Browser.getVersion" }), 1_000, {
      timeoutError: () => new Error("initial CDP command timed out"),
    });

    const actorToken = actorTokens[0];
    expect(actorToken).toEqual(expect.any(String));

    // Publish two tabs: page-1 is still loading, page-2 is live and watched by a viewer.
    runtime.publishTabs({
      surfaces: [
        {
          id: "page-1",
          active: true,
          title: "Loading",
          url: "https://example.test/agent-page",
          documentId: "doc-1",
          geometryRevision: 1,
          loading: true,
        },
        {
          id: "page-2",
          active: false,
          title: "Watched",
          url: "https://example.test/watched-page",
          documentId: "doc-2",
          geometryRevision: 1,
          loading: false,
        },
      ],
    });
    await vi.waitFor(() =>
      expect(service.pageInventory(opened.session.id)?.records.get("page-1")?.documentId).toBe(
        "doc-1",
      ),
    );
    for (const [id, url] of [
      ["page-1", "https://example.test/agent-page"],
      ["page-2", "https://example.test/watched-page"],
    ] as const) {
      await tabs.add({
        id,
        kind: "page",
        ownerId,
        profileId: profile.id,
        pageBinding: {
          lineageId: opened.session.id,
          sessionId: opened.session.id,
          surfaceId: id,
        },
        title: id,
        url,
      } as never);
    }

    // Subscribe a viewer to page-2 so settled agent activity skips duplicate capture there.
    const viewerPeer = new RecordingPeer("viewer-page-2");
    const viewer = await service.attach(ownerId, opened.session.id, viewerPeer, {
      ...consumerOptions(),
      mode: "watch",
    });
    await viewer.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-2" })),
      false,
    );

    // Emit agent activity on both pages.
    runtime.sendServer({
      type: "browser.activity",
      actorToken,
      surfaceId: "page-1",
      seq: 1,
      geometryRevision: 1,
      pointer: null,
    });
    runtime.sendServer({
      type: "browser.activity",
      actorToken,
      surfaceId: "page-2",
      seq: 2,
      geometryRevision: 1,
      pointer: null,
    });
    await withTimeout(cdp.request({ method: "Browser.getVersion" }), 1_000, {
      timeoutError: () => new Error("activity barrier timed out"),
    });

    // Advance past acting window: page-1 is still loading (deferred, not dropped), page-2 has a viewer (skipped).
    clock.advanceBy(20_000);
    await withTimeout(cdp.request({ method: "Browser.getVersion" }), 1_000, {
      timeoutError: () => new Error("settled acting barrier timed out"),
    });
    expect(previewRequests).toEqual([]);

    // Finish loading page-1 with a new URL (which schedules a 100ms deferred descriptor flush).
    // Verify that #capturePagePreview flushes the new URL to TabStore BEFORE capturing & calling onKeep,
    // and that a transient capture miss retries once via the activity clock.
    let committedUrlAtKeep: string | null = null;
    onKeep.mockImplementation(async (tabId) => {
      committedUrlAtKeep = (await tabs.store.get(ownerId, tabId as never))?.url ?? null;
    });
    let firstPreviewMiss = true;
    const prevSendImpl = (
      WebSocket.prototype.send as ReturnType<typeof vi.spyOn>
    ).getMockImplementation()!;
    vi.spyOn(WebSocket.prototype, "send").mockImplementation(function (this: WebSocket, ...args) {
      const [data] = args;
      if (typeof data === "string") {
        const parsed = BrowserClientMessageSchema.safeParse(JSON.parse(data));
        if (
          parsed.success &&
          parsed.data.type === "cdp.command" &&
          parsed.data.command.method === browserHostMethods.tabPreview &&
          firstPreviewMiss
        ) {
          firstPreviewMiss = false;
          Reflect.apply(send, this, args);
          const params = parsed.data.command.parameters as {
            surfaceId: string;
            documentId?: string;
          };
          previewRequests.push(params);
          runtime.sendServer({
            type: "cdp.result",
            requestId: parsed.data.requestId,
            result: { data: null },
          });
          return;
        }
      }
      return prevSendImpl.apply(this, args);
    });
    runtime.publishTabs({
      surfaces: [
        {
          id: "page-1",
          active: true,
          title: "Loaded",
          url: "https://example.test/agent-page-v2",
          documentId: "doc-1-v2",
          geometryRevision: 1,
          loading: false,
        },
        {
          id: "page-2",
          active: false,
          title: "Watched",
          url: "https://example.test/watched-page",
          documentId: "doc-2",
          geometryRevision: 1,
          loading: false,
        },
      ],
    });
    // First attempt flushes descriptor update first, then misses transiently.
    await vi.waitFor(() => {
      expect(previewRequests).toEqual([{ surfaceId: "page-1", documentId: "doc-1-v2" }]);
    });
    expect(onKeep).not.toHaveBeenCalled();
    // Advance clock 800ms to fire the single transient retry; TabStore ALREADY has the committed URL!
    clock.advanceBy(800);
    await vi.waitFor(() => {
      expect(previewRequests).toEqual([
        { surfaceId: "page-1", documentId: "doc-1-v2" },
        { surfaceId: "page-1", documentId: "doc-1-v2" },
      ]);
      expect(onKeep).toHaveBeenCalledOnce();
    });
    expect(committedUrlAtKeep).toBe("https://example.test/agent-page-v2");

    // Guest session (profileId === null): never captures settled agent previews.
    const guestRunId = createId("run");
    const guestAuthority = { agentBindingId: `run:${guestRunId}`, ownerId };
    vi.spyOn(backing, "resolvePlaceActors").mockResolvedValue([
      {
        agentBindingId: guestAuthority.agentBindingId,
        ownerId,
        runId: guestRunId,
        owner: { kind: "task" as const, threadId },
        generation: 1,
        lineageThreadIds: [threadId],
      },
    ]);
    const guestOpened = await service.openAgentSession({
      ...guestAuthority,
      fresh: true,
    });
    const guestCdp = await service.attachCdpForAgent(
      { ...guestAuthority, sessionId: guestOpened.session.id },
      () => undefined,
    );
    await withTimeout(guestCdp.request({ method: "Browser.getVersion" }), 1_000, {
      timeoutError: () => new Error("guest CDP command timed out"),
    });
    const guestActorToken = actorTokens.at(-1);
    expect(guestActorToken).toEqual(expect.any(String));
    runtime.publishTabs({
      surfaces: [
        {
          id: "guest-page",
          active: true,
          title: "Guest",
          url: "https://example.test/guest",
          documentId: "doc-guest",
          geometryRevision: 1,
          loading: false,
        },
      ],
    });
    await vi.waitFor(() =>
      expect(
        service.pageInventory(guestOpened.session.id)?.records.get("guest-page")?.documentId,
      ).toBe("doc-guest"),
    );
    runtime.sendServer({
      type: "browser.activity",
      actorToken: guestActorToken,
      surfaceId: "guest-page",
      seq: 1,
      geometryRevision: 1,
      pointer: null,
    });
    await withTimeout(guestCdp.request({ method: "Browser.getVersion" }), 1_000, {
      timeoutError: () => new Error("guest activity barrier timed out"),
    });
    clock.advanceBy(20_000);
    await withTimeout(guestCdp.request({ method: "Browser.getVersion" }), 1_000, {
      timeoutError: () => new Error("guest settled barrier timed out"),
    });
    expect(previewRequests).toEqual([
      { surfaceId: "page-1", documentId: "doc-1-v2" },
      { surfaceId: "page-1", documentId: "doc-1-v2" },
    ]);

    viewer.close();
    cdp.close();
    guestCdp.close();
  });
});
