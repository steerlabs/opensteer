import { testResourceData } from "../server/test-host-api-request.js";
import { DeviceIdSchema } from "@opensteer/core";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { hostApiVersion } from "@opensteer/deployment-authority";
import { MachineAccessPolicyViewSchema, hostApiVersionHeader } from "@opensteer/protocol";
import { browserRows } from "./browser-rows.test-support.js";
import {
  connectCallerMachine,
  dispatchCallerRun,
  enrollmentToken,
  startPrivateMachineHost,
  type CallerMachine,
  type MachineAccessHost,
} from "../runtime/private-machine-host.test-support.js";

import { createId } from "@opensteer/core";
import { createDatabase, migrateToLatest } from "@opensteer/database";

import {
  BrowserServerMessageSchema,
  createBrowserSessionId,
  browserHostMethods,
  BrowserClientMessageSchema,
} from "@opensteer/protocol";

import { sql } from "kysely";
import { writeFile } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import sharp from "sharp";

import { testRpcData, testRpcRequest } from "../server/test-host-api-request.js";
import { startBrowserRuntime } from "./browser-runtime.test-support.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
"browser-access-".padEnd(40, "a");

integration("Host browser broker vertical", () => {
  let browserRuntime: Awaited<ReturnType<typeof startBrowserRuntime>> | undefined;
  let caller: CallerMachine | undefined;
  let runtime: import("../runtime/runtime.js").PersonalHostRuntime | undefined;
  let personalHost: MachineAccessHost | undefined;
  let uiSocket: WebSocket | undefined;

  beforeEach(async () => {
    const database = createDatabase({ connectionString: databaseUrl ?? "postgres://unconfigured" });
    await migrateToLatest(database);
    await sql`
      truncate table credential_vault_canaries, deployments, users, runners restart identity cascade
    `.execute(database);
    await sql`
      insert into principals(id, kind, user_id, display_name)
      values ('pri_00000000-0000-4000-8000-000000000001', 'system', null, 'Opensteer')
      on conflict (id) do nothing
    `.execute(database);
    await database.destroy();
  });

  afterEach(async () => {
    uiSocket?.terminate();
    await caller?.close();
    await personalHost?.close();
    await Promise.allSettled([browserRuntime?.close()]);
  });

  it("persists only checked live previews and fences same-site navigations, reloads and protection", async () => {
    const host = (personalHost = await startPrivateMachineHost(databaseUrl!, {
      remoteAccess: true,
    }));
    const remote = (browserRuntime = await startBrowserRuntime(
      host.hostPort,
      await enrollmentToken(host, {
        allowedModules: ["browser"],
        idempotencyKey: "preview",
        name: "Browser",
      }),
      { agentReady: true, personalTabs: true, targetedStreaming: true, tabPreview: true },
    ));
    const { browser, tabs } = host.runtime;
    const { ownerId } = host;
    await vi.waitFor(() => expect(browser.available).toBe(true), { timeout: 5_000 });
    const profile = await host.store.createBrowserProfile({
      homeRunnerId: remote.runnerId,
      ownerId,
      name: "Saved",
      idempotencyKey: "preview-profile",
    });
    const url = "https://first.example/";
    const { tab } = await tabs.open(
      { kind: "person", ownerId },
      { kind: "page", profileId: profile.id, url },
      "preview-tab",
    );
    const { tabId } = tab;
    const session = remote.lastClaims()!.sessionId;
    const navigate = async (documentId: string, url: string) => {
      remote.publishTabs({ surfaces: [{ id: tabId, url, documentId, title: "Preview" }] });
      await vi.waitFor(() =>
        expect(browser.pageInventory(session)?.records.get(tabId)?.documentId).toBe(documentId),
      );
      await browser.flushPendingTabDescriptors(session);
    };
    const picture = async (width: number) =>
      sharp({ create: { width, height: 120, channels: 3, background: "#369" } })
        .jpeg()
        .toBuffer();
    const preview = async () => (await tabs.get(ownerId, tabId)).preview;
    const request = async (documentId: string) => {
      const start = remote.receivedCommands().length;
      const result = browser.readTabStill(ownerId, { tabId });
      const command = await vi.waitFor(() => {
        const message = remote
          .receivedCommands()
          .slice(start)
          .find((m) => m.type === "cdp.command");
        const parsed = BrowserClientMessageSchema.parse(message);
        if (parsed.type !== "cdp.command") throw new Error("Expected a preview command");
        return parsed;
      });
      expect(command.command).toEqual({
        method: browserHostMethods.tabPreview,
        parameters: { surfaceId: tabId, documentId },
      });
      return async (width: number | null) => {
        const data = width === null ? null : (await picture(width)).toString("base64");
        remote.sendServer({ type: "cdp.result", requestId: command.requestId, result: { data } });
        return result;
      };
    };
    await navigate("first", url);
    const upload = await host.runtime.app.inject({
      method: "PUT",
      url: `/v1/tabs/${tabId}/preview`,
      headers: { ...host.ownerHeaders, "content-type": "image/jpeg" },
      payload: await picture(220),
    });
    expect(upload.statusCode).toBe(204);
    expect(await (await request("first"))(null)).toEqual({ still: null });
    expect(await preview()).toBeNull();
    expect((await (await request("first"))(200)).still?.width).toBe(200);
    await vi.waitFor(async () => expect((await preview())?.width).toBe(200));
    const ref = (await preview())!.ref;
    const fetchPreview = (reference: string) =>
      host.runtime.app.inject({
        method: "GET",
        url: `/v1/tabs/${tabId}/preview/${reference}`,
        headers: host.ownerHeaders,
      });
    expect((await fetchPreview(ref)).statusCode).toBe(200);
    const nextUrl = `${url}next`;
    await navigate("second", nextUrl);
    expect(await preview()).toBeNull();
    expect((await fetchPreview(ref)).statusCode).toBe(404);
    const late = await request("second");
    await navigate("third", nextUrl);
    expect(await late(270)).toEqual({ still: null });
    expect(await preview()).toBeNull();
    await (
      await request("third")
    )(300);
    await vi.waitFor(async () => expect((await preview())?.width).toBe(300));
    const third = (await preview())!.ref;
    await navigate("reload", nextUrl);
    expect(await preview()).toBeNull();
    expect((await fetchPreview(third)).statusCode).toBe(404);
    const protectedCapture = await request("reload");
    browser.tabMediaProtection(session, tabId, true);
    browser.tabMediaProtection(session, tabId, false);
    expect(await protectedCapture(320)).toEqual({ still: null });
    expect(await preview()).toBeNull();
    await (
      await request("reload")
    )(340);
    await vi.waitFor(async () => expect((await preview())?.width).toBe(340));
    const saved = (await preview())!.ref;
    browser.tabMediaProtection(session, tabId, true);
    expect((await fetchPreview(saved)).statusCode).toBe(404);
    await vi.waitFor(async () => expect(await preview()).toBeNull());
    expect(await browser.readTabStill(ownerId, { tabId })).toEqual({ still: null });
    expect(remote.receivedCommands().some((message) => message.type === "media.start")).toBe(false);
  });

  it("keeps Browser Runtime private while relaying authenticated view and input", async () => {
    personalHost = await startPrivateMachineHost(databaseUrl!, { remoteAccess: true });
    runtime = personalHost.runtime;

    const hostPort = personalHost.hostPort;
    const origin = personalHost.origin.origin;
    const cookie = personalHost.ownerHeaders.cookie!;
    const sessionHeaders = personalHost.ownerHeaders;
    // The browser is a module of an enrolled computer: it dials the Host and
    // relays over its own stream, so no Runtime address is ever configured.
    const enrollment = await testRpcData(
      origin,
      "commands.dispatch",
      {
        allowedModules: ["browser"],
        idempotencyKey: "browser-relay-computer",
        name: "Relay computer",
        // Added for agents, as setup does: a new computer starts with "Let agents use" off.
        access: { use: true, browser: true, apps: false, files: false },
        type: "runner.enrollment.createLocal",
      },
      { headers: sessionHeaders },
    );
    if (enrollment.type !== "runner.enrollment.createLocal") {
      throw new Error("Runner enrollment command mismatch.");
    }
    browserRuntime = await startBrowserRuntime(hostPort, enrollment.token, {
      agentReady: true,
      navigation: true,
      mobileViewport: true,
    });

    const owner = await runtime.store.firstUser();
    if (!owner) throw new Error("Owner was not created");
    const machineHost = personalHost;
    caller = await connectCallerMachine(machineHost, {
      name: "Storage computer",
      token: await machineHost.hostingRunnerEnrollmentToken,
    });
    await testRpcData(origin, "personal.shell.get", {}, { headers: sessionHeaders });

    // Identity is explicit at open: profiles are never auto-provisioned.
    const createdProfile = await testRpcData(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "browser-profile-1",
        input: { name: "Integration browser", homeRunnerId: browserRuntime.runnerId },
        type: "browser.profile.create",
      },
      { headers: sessionHeaders },
    );
    if (createdProfile.type !== "browser.profile.create")
      throw new Error("Profile command mismatch.");
    const starting = testRpcData(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "browser-session-1",
        input: {
          initialUrl: "https://example.com/",
          profileId: createdProfile.profile.id,
          reuseExisting: false,
        },
        type: "browser.session.start",
      },
      { headers: sessionHeaders },
    );
    const started = await starting;
    if (started.type !== "browser.session.start") throw new Error("Session command mismatch.");
    expect(started.session).toMatchObject({
      runtimeId: "browser-runtime-integration",
      navigationVersion: 1,
      state: "ready",
    });
    expect(browserRuntime.connectionCount()).toBe(1);
    const profileClaims = browserRuntime.lastClaims();
    expect(profileClaims?.mobileViewport).toBe(1);
    expect(profileClaims?.identity).toMatchObject({ kind: "profile-local", initialized: false });
    await expect(
      runtime.store.getBrowserProfileStorage(createdProfile.profile.id),
    ).resolves.toMatchObject({
      kind: "local",
      initialized: true,
    });
    expect(profileClaims?.initialNavigation).toMatchObject({ url: "https://example.com/" });
    await expectUpgradeRejected(
      `ws://127.0.0.1:${hostPort}/v1/browser-sessions/${started.session.id}/connect`,
      { cookie, origin: "http://evil.example" },
      403,
    );

    const connected = await openBrowserSocket(
      `ws://127.0.0.1:${hostPort}/v1/browser-sessions/${started.session.id}/connect?mobileViewport=1`,
      { cookie, origin },
    );
    uiSocket = connected.socket;
    expect(connected.messages.map((message) => message.type)).toEqual(["browser.snapshot"]);
    uiSocket.send(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-integration" }));
    await expect(browserRuntime.nextCommand()).resolves.toEqual({
      type: "stream.subscribe",
      surfaceId: "page-integration",
    });
    await vi.waitFor(() =>
      expect(connected.messages.find((frame) => frame.type === "browser.surface")).toMatchObject({
        surface: { mobileViewport: false },
      }),
    );
    const phone = {
      type: "viewport.follow",
      surfaceId: "page-integration",
      width: 382,
      height: 575,
      mobile: true,
    };
    uiSocket.send(JSON.stringify(phone));
    await expect(browserRuntime.nextCommand()).resolves.toMatchObject(phone);

    uiSocket.send(
      JSON.stringify({
        type: "navigation.reload",
        surfaceId: "page-integration",
        ignoreCache: true,
      }),
    );
    await expect(browserRuntime.nextCommand()).resolves.toMatchObject({
      type: "navigation.reload",
      ignoreCache: true,
    });
    uiSocket.send(
      JSON.stringify({
        height: 1_000,
        surfaceId: "page-integration",
        type: "viewport.set",
        width: 1_600,
      }),
    );
    await expect(browserRuntime.nextCommand()).resolves.toMatchObject({
      height: 1_000,
      surfaceId: "page-integration",
      type: "viewport.set",
      width: 1_600,
    });

    const watched = await openBrowserSocket(
      `ws://127.0.0.1:${hostPort}/v1/browser-sessions/${started.session.id}/connect?mode=watch`,
      { cookie, origin },
    );
    const watchSocket = watched.socket;
    // Pictures travel only over the media link: the control and Watch sockets carry none.
    const binary: Buffer[] = [];
    for (const socket of [uiSocket, watchSocket])
      socket.on("message", (raw, isBinary) => {
        if (isBinary) binary.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
      });
    // Watch follows the page passively; the runtime already follows it for the control viewer.
    watchSocket.send(JSON.stringify({ type: "stream.subscribe", surfaceId: "page-integration" }));
    await vi.waitFor(() =>
      expect(watched.messages.some((message) => message.type === "browser.surface")).toBe(true),
    );
    browserRuntime.publishTabs({
      surfaces: [
        {
          active: true,
          id: "page-integration",
          canGoBack: true,
          canGoForward: false,
          mobileViewport: true,
          title: "Renamed page",
          url: "https://example.com/next",
        },
      ],
    });
    await vi.waitFor(() =>
      expect(
        watched.messages.some(
          (message) =>
            message.type === "browser.surface" &&
            (message as { surface?: { title?: string } }).surface?.title === "Renamed page",
        ),
      ).toBe(true),
    );
    for (const frames of [connected.messages, watched.messages]) {
      const snapshots = frames.filter((frame) => frame.type === "browser.snapshot");
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0]).toMatchObject({ surfaces: [] });
      const surfaces = frames
        .map((frame) => BrowserServerMessageSchema.parse(frame))
        .flatMap((frame) =>
          frame.type === "browser.surface" && frame.surface ? [frame.surface] : [],
        );
      expect(surfaces.length).toBeGreaterThan(0);
      for (const surface of surfaces) expect(surface.id).toBe("page-integration");
      // The page's history travels with the surface its viewer shows.
      expect(surfaces.at(-1)).toMatchObject({ canGoBack: true, canGoForward: false });
      if (frames === connected.messages) expect(surfaces.at(-1)?.mobileViewport).toBe(true);
      else expect(surfaces.at(-1)).not.toHaveProperty("mobileViewport");
      expect(frames.some((frame) => frame.type === "browser.surfaces.changed")).toBe(false);
    }
    const catalog = await browserRows(runtime.browser, owner.id, started.session.id);
    expect(catalog.tabs[0]).toMatchObject({ canGoBack: true, canGoForward: false });
    const watchClosed = waitForClose(watchSocket);
    watchSocket.send(JSON.stringify({ type: "navigation.reload" }));
    expect((await watchClosed).code).toBe(4002);

    const secondViewer = await openBrowserSocket(
      `ws://127.0.0.1:${hostPort}/v1/browser-sessions/${started.session.id}/connect?mode=watch`,
      { cookie, origin },
    );
    secondViewer.socket.send(
      JSON.stringify({ type: "stream.subscribe", surfaceId: "page-integration" }),
    );
    await vi.waitFor(() =>
      expect(secondViewer.messages.some((message) => message.type === "browser.surface")).toBe(
        true,
      ),
    );
    expect(secondViewer.socket.readyState).toBe(WebSocket.OPEN);
    secondViewer.socket.close();
    expect(binary).toEqual([]);
    expect(
      browserRuntime.receivedCommands().filter((command) => command.type === "stream.subscribe"),
      "Watch followed a page the runtime already follows.",
    ).toHaveLength(1);

    const browserOptions = { headers: { cookie } };
    expect(await testResourceData(origin, "browser-availability", browserOptions)).toMatchObject({
      available: true,
    });
    expect(await testResourceData(origin, "browser-profile", browserOptions)).toMatchObject({
      profiles: [{ name: "Integration browser" }],
    });
    const bootstrap = await testResourceData(origin, "tab", browserOptions);
    expect(bootstrap.tabs).toMatchObject({
      complete: true,
      tabs: [expect.objectContaining({ kind: "page", state: "open" })],
    });
    // Only an active Run holds a session; one that is not running holds nothing.
    const projectionRunId = createId("run");
    await expect(
      runtime.store.attachBrowserSession({
        agentBindingId: `run:${projectionRunId}`,
        ownerId: (await runtime.store.firstUser())!.id,
        sessionId: started.session.id,
      }),
    ).resolves.toBe(false);
    const detachedBootstrap = await testResourceData(origin, "tab", { headers: { cookie } });
    expect(detachedBootstrap.tabs.tabs.every((tab) => tab.usedBy.length === 0)).toBe(true);

    const laterAcknowledgment = vi.spyOn(runtime.store, "acknowledgeBrowserProfileReady");
    const reopened = await testRpcData(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "browser-profile-reopen",
        input: { profileId: createdProfile.profile.id, reuseExisting: false },
        type: "browser.session.start",
      },
      { headers: sessionHeaders },
    );
    expect(reopened.type).toBe("browser.session.start");
    expect(browserRuntime.lastClaims()?.identity).toMatchObject({
      kind: "profile-local",
      initialized: true,
    });

    expect(laterAcknowledgment).not.toHaveBeenCalled();
    laterAcknowledgment.mockRestore();

    const unavailableProfile = await testRpcData(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "browser-profile-archived-before-ready",
        input: { name: "Archived before readiness", homeRunnerId: browserRuntime.runnerId },
        type: "browser.profile.create",
      },
      { headers: sessionHeaders },
    );
    if (unavailableProfile.type !== "browser.profile.create")
      throw new Error("Profile command mismatch.");
    const acknowledge = runtime.store.acknowledgeBrowserProfileReady.bind(runtime.store);
    const acknowledgment = vi
      .spyOn(runtime.store, "acknowledgeBrowserProfileReady")
      .mockImplementationOnce(async (binding) => {
        const database = createDatabase({ connectionString: databaseUrl! });
        try {
          await database
            .updateTable("browserProfiles")
            .set({ archivedAt: new Date() })
            .where("id", "=", binding.profileId)
            .execute();
        } finally {
          await database.destroy();
        }
        await acknowledge(binding);
      });
    const transitions = vi.spyOn(runtime.store, "transitionBrowserSession");
    try {
      await expect(
        testRpcData(
          origin,
          "commands.dispatch",
          {
            idempotencyKey: "browser-open-archived-before-ready",
            input: { profileId: unavailableProfile.profile.id, reuseExisting: false },
            type: "browser.session.start",
          },
          { headers: sessionHeaders },
        ),
      ).rejects.toThrow();
      const failedClaims = browserRuntime.lastClaims()!;
      const database = createDatabase({ connectionString: databaseUrl! });
      try {
        const failed = await database
          .selectFrom("browserSessions")
          .select("state")
          .where("id", "=", failedClaims.sessionId)
          .executeTakeFirstOrThrow();
        expect(failed.state).toBe("failed");
        const profile = await database
          .selectFrom("browserProfiles")
          .select("initialized")
          .where("id", "=", unavailableProfile.profile.id)
          .executeTakeFirstOrThrow();
        expect(profile.initialized).toBe(false);
      } finally {
        await database.destroy();
      }
      expect(runtime.browser.pageInventory(failedClaims.sessionId)).toBeUndefined();
      const refusedViewer = new WebSocket(
        `ws://127.0.0.1:${hostPort}/v1/browser-sessions/${failedClaims.sessionId}/connect`,
        { headers: { cookie, origin, [hostApiVersionHeader]: String(hostApiVersion) } },
      );
      const refusedMessages: WebSocket.RawData[] = [];
      refusedViewer.on("message", (raw) => refusedMessages.push(raw));
      try {
        expect(
          (
            await withTimeout(waitForClose(refusedViewer), 5_000, {
              timeoutError: () => new Error("Failed browser viewer was not closed."),
            })
          ).code,
        ).toBe(4002);
        expect(refusedMessages).toEqual([]);
      } finally {
        refusedViewer.terminate();
      }
      expect(
        transitions.mock.calls
          .filter(([input]) => input.sessionId === failedClaims.sessionId)
          .map(([input]) => input.state),
      ).not.toContain("ready");
    } finally {
      acknowledgment.mockRestore();
      transitions.mockRestore();
    }

    // A fresh session needs no profile and no grant, and carries no lease.

    const freshSession = await testRpcData(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "browser-session-2",
        input: {
          fresh: true,
          placement: { kind: "runner", runnerId: browserRuntime.runnerId },
          reuseExisting: false,
        },
        type: "browser.session.start",
      },
      { headers: sessionHeaders },
    );
    if (freshSession.type !== "browser.session.start") throw new Error("Session command mismatch.");
    expect(freshSession.session).toMatchObject({ profileId: null, state: "ready" });
    expect(browserRuntime.lastClaims()?.identity).toEqual({ kind: "fresh" });

    const agentRun = await dispatchCallerRun(personalHost, caller, {
      key: "device-browser-fence",
      title: "Use this browser",
    });
    try {
      const input = {
        agentBindingId: `run:${agentRun.runId}`,
        ownerId: owner.id,
        sessionId: freshSession.session.id,
      };
      await runtime.browser.openAgentSession(input);
      let agentClosed = false;
      const agent = await runtime.browser.attachCdpForAgent(
        input,
        () => {},
        () => {
          agentClosed = true;
        },
      );
      const before = await runtime.store.database
        .selectFrom("devices")
        .select(["accessPolicy", "accessPolicyRevision"])
        .where("id", "=", DeviceIdSchema.parse(browserRuntime.runnerId))
        .executeTakeFirstOrThrow();
      await testRpcData(
        origin,
        "commands.dispatch",
        {
          type: "machine.access.update",
          idempotencyKey: "browser-off",
          runnerId: browserRuntime.runnerId,
          expectedRevision: before.accessPolicyRevision,
          policy: { ...MachineAccessPolicyViewSchema.parse(before.accessPolicy), browser: false },
        },
        { headers: sessionHeaders },
      );
      expect(agentClosed).toBe(true);
      await expect(agent.dispatch({ method: "Target.getTargets" })).rejects.toThrow(
        "attachment has ended",
      );
      await expect(runtime.browser.openAgentSession(input)).rejects.toMatchObject({
        reason: "device-access-off",
        machineId: browserRuntime.runnerId,
        capability: "browser",
      });
      expect(browserRuntime.streamOpen()).toBe(true);
      const after = await testResourceData(origin, "browser-home", { headers: sessionHeaders });
      expect(after.homes).toContain(browserRuntime.runnerId);
      const person = await runtime.browser.start({
        fresh: true,
        ownerId: owner.id,
        placement: { kind: "runner", runnerId: browserRuntime.runnerId },
      });
      expect(person.session.state).toBe("ready");
    } finally {
      await agentRun.complete();
    }

    const stopped = await testRpcRequest(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "browser-close-1",
        sessionId: started.session.id,
        type: "browser.session.close",
      },
      { headers: sessionHeaders },
    );
    expect(stopped.status).toBe(200);
    // Restart browser is for a pooled Cloud Computer browser only: this Home has none, and
    // refuses in the fixed words with nothing changed.
    const restart = await testRpcRequest(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "browser-pool-restart-1",
        runnerId: browserRuntime.runnerId,
        type: "browser.pool.restart",
      },
      { headers: sessionHeaders },
    );
    expect(await restart.json()).toMatchObject({
      ok: false,
      error: { code: "not_found", message: "This browser does not restart." },
    });
    const revocationViewer = await openBrowserSocket(
      `ws://127.0.0.1:${hostPort}/v1/browser-sessions/${freshSession.session.id}/connect?mode=watch`,
      { cookie, origin },
    );
    const revokedSocket = waitForClose(revocationViewer.socket);
    const inventory = await testRpcData(origin, "sessions.list", {}, { headers: { cookie } });
    const ownSession = inventory.sessions.find((item: { current: boolean }) => item.current);
    if (!ownSession) throw new Error("Current login was absent from session inventory.");
    await testRpcData(
      origin,
      "commands.dispatch",
      {
        idempotencyKey: "browser-watch-login-revoke",
        sessionId: ownSession.id,
        type: "session.revoke",
      },
      { headers: sessionHeaders },
    );
    const revokedCloseCode = (await revokedSocket).code;
    expect(revokedCloseCode).toBe(1008);

    const artifact = process.env.OPENSTEER_BROWSER_WATCH_ARTIFACT_PATH;
    if (artifact) {
      await writeFile(
        artifact,
        JSON.stringify(
          {
            mode: "watch",
            sessionId: started.session.id,
            mutationCloseCode: 4002,
            inactiveRunProjection: [],
            revokedSocketCloseCode: revokedCloseCode,
          },
          null,
          2,
        ),
      );
    }
  });

  it("closes browser viewer sockets with 1013 (tryAgain) on retryable reconnect errors instead of 4002", async () => {
    personalHost = await startPrivateMachineHost(databaseUrl!, { remoteAccess: true });
    runtime = personalHost.runtime;
    const hostPort = personalHost.hostPort;
    const origin = personalHost.origin.origin;
    const cookie = personalHost.ownerHeaders.cookie!;
    const sessionId = createBrowserSessionId();
    const { OpensteerError } = await import("@opensteer/core");

    for (const error of [
      new OpensteerError({
        code: "conflict",
        message: "Browser is not synchronized.",
        retryable: true,
      }),
      new OpensteerError({
        code: "runner_offline",
        message: "Browser is reconnecting.",
        retryable: true,
      }),
    ]) {
      const attachSpy = vi.spyOn(runtime.browser, "attach").mockRejectedValueOnce(error);
      const viewer = new WebSocket(
        `ws://127.0.0.1:${hostPort}/v1/browser-sessions/${sessionId}/connect?mode=watch`,
        { headers: { cookie, origin, [hostApiVersionHeader]: String(hostApiVersion) } },
      );
      try {
        const closed = await withTimeout(waitForClose(viewer), 5_000, {
          timeoutError: () => new Error("Retryable browser viewer was not closed."),
        });
        expect(closed.code).toBe(1013);
      } finally {
        attachSpy.mockRestore();
        viewer.terminate();
      }
    }
  });
});

function expectUpgradeRejected(
  url: string,
  headers: Record<string, string>,
  expectedStatus: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {
      headers: { ...headers, [hostApiVersionHeader]: String(hostApiVersion) },
    });
    socket.once("open", () => reject(new Error("Unexpected WebSocket upgrade success.")));
    socket.once("unexpected-response", (_request, response) => {
      if (response.statusCode === expectedStatus) resolve();
      else reject(new Error(`Expected HTTP ${expectedStatus}, received ${response.statusCode}.`));
      response.resume();
    });
    socket.once("error", () => undefined);
  });
}

function openBrowserSocket(
  url: string,
  headers: Record<string, string>,
): Promise<{ readonly messages: Array<{ type: string }>; readonly socket: WebSocket }> {
  return new Promise((resolve, reject) => {
    const messages: Array<{ type: string }> = [];
    const socket = new WebSocket(url, {
      headers: { ...headers, [hostApiVersionHeader]: String(hostApiVersion) },
    });
    const timeout = setTimeout(() => reject(new Error("Browser UI attach timed out.")), 5_000);
    socket.on("message", (raw, isBinary) => {
      if (isBinary) return;
      const message = JSON.parse(raw.toString()) as { type: string };
      messages.push(message);
      if (message.type !== "browser.snapshot") return;
      clearTimeout(timeout);
      resolve({ messages, socket });
    });
    socket.once("error", reject);
  });
}

function waitForClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) =>
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
}
