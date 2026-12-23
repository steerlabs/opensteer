import { lastTabIcon } from "@opensteer/protocol";
import { ScopedHostMessageSchema } from "@opensteer/protocol/personal-sync";
import { DeviceIdSchema } from "@opensteer/core";
import { TabStore } from "@opensteer/database";
import { TabIdSchema } from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { browserRows } from "./browser-rows.test-support.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostApiVersion } from "@opensteer/deployment-authority";
import WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closed,
  createMachineAccessDatabase,
  connectCallerMachine,
  dispatchCallerRun,
  enrollmentToken,
  startPrivateMachineHost,
  waitForMessage,
  type MachineAccessHost,
} from "../runtime/private-machine-host.test-support.js";
import { createHostRuntime } from "../runtime/runtime.js";
import { testRpcData, testRpcRequest } from "../server/test-host-api-request.js";
import { startBrowserRuntime } from "./browser-runtime.test-support.js";

/*
 * A durable tab keeps its site icon after its browser is gone. Through a real
 * Host on PostgreSQL and a relayed Browser Runtime:
 *
 * - the icon a live page shows is stored with its tab, and a later icon-only
 *   change is stored once, while loading and geometry changes are not writes;
 * - a navigation the Runtime commits clears the old icon, and an icon shown
 *   for another address is never stored against the committed one;
 * - after the Runtime ends, and again after the Host restarts against the same
 *   database, a cold client's tab metadata names an icon reference without its
 *   image, and the existing icon RPC returns the bytes without reaching a
 *   Runtime, starting a session or subscribing a stream;
 * - closing the tab revokes its icon, and a stranger is refused.
 *
 * The artifact records the revisions, references and statuses each step saw.
 */

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

const iconA =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7i8AAAAASUVORK5CYII=";
const iconB =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const iconC =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function until<Value>(
  produce: () => Value | undefined | Promise<Value | undefined>,
  describeState: () => unknown = () => undefined,
  timeoutMs = 10_000,
): Promise<Value> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await produce();
    if (value !== undefined) return value;
    if (Date.now() >= deadline)
      throw new Error(`timed out; last state ${JSON.stringify(await describeState())}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

/** The owner's realtime socket, following the Workspace so catalog notices arrive. */
async function listen(host: MachineAccessHost, headers = host.ownerHeaders) {
  const socket = new WebSocket(`ws://127.0.0.1:${host.hostPort}/v1/realtime`, {
    headers,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const messages: Record<string, unknown>[] = [];
  socket.on("message", (frame: WebSocket.RawData) => {
    const message = JSON.parse(frame.toString()) as Record<string, unknown>;
    messages.push(message);
    const scoped = ScopedHostMessageSchema.safeParse(message);
    if (
      scoped.success &&
      (scoped.data.type === "host.snapshot" || scoped.data.type === "host.changes")
    ) {
      const { generation, subscriptionId, throughSequence } = scoped.data;
      socket.send(
        JSON.stringify({ type: "client.ack", generation, subscriptionId, throughSequence }),
      );
    }
  });
  const synchronized = waitForMessage(socket, (message) => message.type === "host.synchronized");
  socket.send(
    JSON.stringify({
      type: "client.attach",
      apiVersion: hostApiVersion,
      generation: 1,
      interests: [],
      installed: {},
    }),
  );
  await synchronized;
  return {
    messages,
    close: async () => {
      socket.close();
      await closed(socket);
    },
  };
}

integration("Durable tab icons", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  });

  it("records committed person visits per profile and keeps their icons after tab closure", async () => {
    const database = await createMachineAccessDatabase(databaseUrl!);
    cleanups.push(() => database.drop());
    const host = await startPrivateMachineHost(database.url, { remoteAccess: true });
    cleanups.push(() => host.close());
    const runtime = await startBrowserRuntime(
      host.hostPort,
      await enrollmentToken(host, {
        allowedModules: ["browser"],
        idempotencyKey: "history-browser",
        name: "History browser",
      }),
      {
        agentReady: true,
        uniqueTabs: true,
        targetedStreaming: true,
        navigation: true,
        navigationAttribution: true,
        personalTabs: true,
      },
    );
    cleanups.push(() => runtime.close());
    await vi.waitFor(() => expect(host.runtime.browser.available).toBe(true), { timeout: 5_000 });
    const caller = await connectCallerMachine(host, {
      name: "History caller",
      token: await host.hostingRunnerEnrollmentToken,
    });
    cleanups.push(() => caller.close());
    await testRpcData(
      host.origin,
      "resources.detail.get",
      { kind: "browser-placement" },
      { headers: host.ownerHeaders },
    );
    const profile = await host.store.createBrowserProfile({
      homeRunnerId: runtime.runnerId,
      ownerId: host.ownerId,
      name: "History",
      idempotencyKey: "history-profile",
    });
    const profileId = profile.id;
    const stranger = { headers: { origin: host.origin.origin } };
    const devices = await Promise.all([listen(host), listen(host)]);
    for (const device of devices) cleanups.push(() => device.close());
    const notices = (device: (typeof devices)[number]) =>
      device.messages.filter((message) => message.type === "host.browser-history-changed");
    let noticeCount = 0;
    const changed = async () => {
      noticeCount++;
      await vi.waitFor(
        () => {
          for (const device of devices.slice(0, 2)) {
            expect(notices(device)).toHaveLength(noticeCount);
            expect(notices(device).at(-1)).toEqual({
              type: "host.browser-history-changed",
              profileId,
            });
          }
        },
        { timeout: 5_000 },
      );
    };
    const read = () =>
      testRpcData(
        host.origin,
        "browser.history.get",
        { profileId },
        { headers: host.ownerHeaders },
      );
    const mutate = (
      type: "browser.history.clear" | "browser.history.remove",
      key: string,
      url?: string,
    ) =>
      type === "browser.history.clear"
        ? testRpcData(
            host.origin,
            "commands.dispatch",
            { type, profileId, idempotencyKey: key },
            { headers: host.ownerHeaders },
          )
        : testRpcData(
            host.origin,
            "commands.dispatch",
            { type, profileId, idempotencyKey: key, url: url! },
            { headers: host.ownerHeaders },
          );
    const request = async (method: string, after = 0) =>
      vi.waitFor(
        () => {
          const command = runtime
            .receivedCommands()
            .slice(after)
            .find(
              (command) =>
                command.type === "cdp.command" &&
                (command.command as { method?: string })?.method === method,
            );
          expect(command, `Runtime never received ${method}`).toBeDefined();
          return command!;
        },
        { timeout: 5_000 },
      );
    const answer = (command: Record<string, unknown>, result: unknown) =>
      runtime.sendServer({
        type: "cdp.result",
        requestId: command.requestId,
        result,
      });
    const surface = (
      id: string,
      url: string,
      documentId: string,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      url,
      documentId,
      title: "Amazon",
      active: true,
      order: 0,
      openerId: null,
      ...extra,
    });
    // Initial navigation carries the same browser attribution as later address-bar actions.
    const opening = host.runtime.browser.openTab(host.ownerId, {
      type: "browser.tab.open",
      identity: { kind: "profile", profileId },
      url: "https://amazon.com/",
      typed: true,
      idempotencyKey: "history-first",
    });
    // The Runtime submits it from the signed ticket; the Host sends no CDP navigation.
    const opened = await opening;
    const initialWrite = {
      id: opened.tabId,
      ownerId: host.ownerId,
      computerId: DeviceIdSchema.parse(runtime.runnerId),
      kind: "page" as const,
      title: "Amazon",
      url: "https://amazon.com/",
      profileId,
      profileName: "History",
      openedBy: "person" as const,
      pageBinding: {
        lineageId: opened.groupId!,
        sessionId: opened.sessionId,
        surfaceId: opened.tabId,
      },
    };
    await new TabStore(host.store.database).recordPage(initialWrite);
    await host.runtime.browser.pageTabs.admitted!(initialWrite);
    let sessionId = opened.sessionId;
    const initialNavigation = runtime.lastClaims()?.initialNavigation;
    expect(initialNavigation).toMatchObject({ url: "https://amazon.com/" });
    expect(runtime.receivedCommands().some((command) => command.type === "cdp.command")).toBe(
      false,
    );
    runtime.publishTabs(
      {
        surfaces: [
          surface(opened.tabId, "https://www.amazon.com/", "amazon-1", {
            favicon: iconA,
          }),
        ],
      },
      sessionId,
    );
    runtime.sendServer(
      {
        type: "navigation.committed",
        navigationId: initialNavigation!.navigationId!,
        surfaceId: opened.tabId,
        documentId: "amazon-1",
        url: "https://www.amazon.com/",
      },
      sessionId,
    );
    await changed();
    expect((await read()).entries).toMatchObject([
      { url: "https://www.amazon.com/", typedCount: 1, visitCount: 1 },
    ]);
    expect((await read()).entries.some((entry) => entry.url === "https://amazon.com/")).toBe(false);
    let viewer = new WebSocket(
      `ws://127.0.0.1:${host.hostPort}/v1/browser-sessions/${sessionId}/connect`,
      {
        headers: host.ownerHeaders,
      },
    );
    cleanups.push(async () => {
      viewer.close();
      await closed(viewer);
    });
    await waitForMessage(viewer, (message) => message.type === "browser.snapshot");
    const viewerErrors: unknown[] = [];
    viewer.on("message", (raw, binary) => {
      if (!binary) {
        const message = JSON.parse(raw.toString()) as { type: string };
        if (message.type === "browser.error") viewerErrors.push(message);
      }
    });
    viewer.send(JSON.stringify({ type: "stream.subscribe", surfaceId: opened.tabId }));
    const sendSurfaces = async (surfaces: Record<string, unknown>[]) => {
      const marker = randomUUID();
      const received = waitForMessage(
        viewer,
        (message) =>
          message.type === "browser.error" &&
          (message as { error?: { message?: string } }).error?.message === marker,
      );
      runtime.publishTabs(
        {
          surfaces: surfaces.map(({ navigationId: _navigationId, ...surface }) => surface),
        },
        sessionId,
      );
      for (const surface of surfaces)
        if (surface.navigationId)
          runtime.sendServer(
            {
              type: "navigation.committed",
              navigationId: surface.navigationId,
              surfaceId: surface.id,
              documentId: surface.documentId,
              url: surface.url,
            },
            sessionId,
          );
      runtime.sendServer(
        { type: "browser.error", error: { code: "conflict", message: marker, retryable: false } },
        sessionId,
      );
      await received;
    };
    const go = async (url: string, typed = false) => {
      const count = runtime.receivedCommands().length;
      viewer.send(JSON.stringify({ type: "navigation.go", surfaceId: opened.tabId, url, typed }));
      await vi.waitFor(
        () =>
          expect(
            runtime
              .receivedCommands()
              .slice(count)
              .some((command) => command.type === "navigation.go"),
            JSON.stringify({
              url,
              commands: runtime.receivedCommands().slice(count),
              errors: viewerErrors,
            }),
          ).toBe(true),
        { timeout: 5_000 },
      );
      return runtime
        .receivedCommands()
        .slice(count)
        .find((command) => command.type === "navigation.go")!.navigationId;
    };
    await sendSurfaces([
      surface(opened.tabId, "https://www.amazon.com/", "amazon-1", {
        favicon: iconA,
        title: "Amazon shopping",
      }),
    ]);
    expect((await read()).entries[0]).toMatchObject({
      title: "Amazon shopping",
      typedCount: 1,
      visitCount: 1,
    });
    await changed();
    // Agent snapshots can refresh a visited site's icon, but cannot create visits.
    await sendSurfaces([
      surface(opened.tabId, "https://agent.example/", "agent-1", { favicon: iconB }),
    ]);
    expect((await read()).entries).toHaveLength(1);
    await sendSurfaces([
      surface(opened.tabId, "https://www.amazon.com/agent", "agent-2", { favicon: iconB }),
    ]);
    expect((await read()).entries).toHaveLength(1);
    let iconRef = (await read()).icons[0]!.iconRef;
    expect(
      await testRpcData(
        host.origin,
        "browser.history.icons.get",
        { profileId, iconRefs: [iconRef] },
        { headers: host.ownerHeaders },
      ),
    ).toEqual({ icons: [{ iconRef, favicon: iconB }] });

    await changed();
    // The icon was already shown for an agent-only origin; that no-op write must not suppress it after a person visits.
    await sendSurfaces([
      surface(opened.tabId, "https://committed.example/agent", "agent-only", {
        favicon: iconC,
      }),
    ]);
    const personNavigation = await go("https://requested.example/", true);
    // Only a browser-attributed commit satisfies the navigation, even while loading.
    await sendSurfaces([surface(opened.tabId, "https://www.amazon.com/agent", "agent-2")]);
    expect((await read()).entries).toHaveLength(1);
    await sendSurfaces([
      surface(opened.tabId, "https://committed.example/", "person-2", {
        loading: true,
        navigationId: personNavigation,
      }),
    ]);
    expect((await read()).entries).toHaveLength(2);
    await changed();
    await sendSurfaces([
      surface(opened.tabId, "https://committed.example/", "person-2", { favicon: iconC }),
    ]);
    expect((await read()).entries[0]).toMatchObject({
      url: "https://committed.example/",
      typedCount: 1,
      visitCount: 1,
    });
    await changed();
    expect((await read()).icons).toContainEqual({
      profileId,
      origin: "https://committed.example",
      iconRef: expect.any(String),
    });
    await go("https://stopped.example/", true);
    const stoppedAt = runtime.receivedCommands().length;
    viewer.send(JSON.stringify({ type: "navigation.stop", surfaceId: opened.tabId }));
    await vi.waitFor(
      () =>
        expect(
          runtime
            .receivedCommands()
            .slice(stoppedAt)
            .some((command) => command.type === "navigation.stop"),
        ).toBe(true),
      { timeout: 5_000 },
    );
    await sendSurfaces([surface(opened.tabId, "https://stopped.example/", "stopped")]);
    expect((await read()).entries).toHaveLength(2);
    await go("https://superseded.example/", true);
    const latestNavigation = await go("https://latest.example/", false);
    await sendSurfaces([
      surface(opened.tabId, "https://latest.example/", "latest", {
        navigationId: latestNavigation,
      }),
    ]);
    expect((await read()).entries[0]).toMatchObject({
      url: "https://latest.example/",
      typedCount: 0,
    });

    await changed();
    // A reused browser may publish the opened tab before its correlated CDP result.
    const beforeOpen = runtime.receivedCommands().length;
    const secondOpen = host.runtime.browser.openTab(host.ownerId, {
      type: "browser.tab.open",
      sessionId,
      url: "https://second.example/",
      typed: false,
      idempotencyKey: "history-second",
    });
    void secondOpen.catch(() => undefined);
    const openCommand = await request("Opensteer.openTab", beforeOpen);
    await sendSurfaces([
      surface(opened.tabId, "https://latest.example/", "latest", { active: false }),
      surface("second-page", "https://www.second.example/", "second", {
        favicon: iconA,
        order: 1,
        navigationId: openCommand.navigationId,
      }),
    ]);
    answer(openCommand, { tabId: "second-page" });
    await secondOpen;
    expect((await read()).entries[0]).toMatchObject({
      url: "https://www.second.example/",
      visitCount: 1,
      typedCount: 0,
    });
    await changed();
    await sendSurfaces([]);
    await host.runtime.browser.flushPendingTabDescriptors();
    iconRef = (await read()).icons.find(
      (icon) => icon.origin === "https://www.second.example",
    )!.iconRef;
    expect(
      await testRpcData(
        host.origin,
        "browser.history.icons.get",
        { profileId, iconRefs: [iconRef] },
        { headers: host.ownerHeaders },
      ),
    ).toEqual({ icons: [{ iconRef, favicon: iconA }] });
    // Read across every profile the person owns, each page names its profile.
    const everything = await testRpcData(
      host.origin,
      "browser.history.get",
      {},
      { headers: host.ownerHeaders },
    );
    expect(everything.entries.length).toBeGreaterThan(0);
    expect(everything.entries.every((entry) => entry.profileId !== undefined)).toBe(true);
    expect(everything.entries).toContainEqual(
      expect.objectContaining({ profileId, url: "https://www.second.example/" }),
    );

    for (const method of ["browser.history.get", "browser.history.icons.get"] as const) {
      const response =
        method === "browser.history.get"
          ? await testRpcRequest(host.origin, method, { profileId }, { headers: stranger.headers })
          : await testRpcRequest(
              host.origin,
              method,
              { profileId, iconRefs: [iconRef] },
              { headers: stranger.headers },
            );
      expect(response.status).toBe(401);
    }
    // Nor may they read across every profile.
    expect(
      (await testRpcRequest(host.origin, "browser.history.get", {}, { headers: stranger.headers }))
        .status,
    ).toBe(401);
    for (const command of [
      {
        type: "browser.history.remove" as const,
        profileId,
        url: "https://www.second.example/",
        idempotencyKey: "unauthorized-remove",
      },
      { type: "browser.history.clear" as const, profileId, idempotencyKey: "unauthorized-clear" },
    ]) {
      const response = await testRpcRequest(host.origin, "commands.dispatch", command, {
        headers: stranger.headers,
      });
      expect(response.status).toBe(401);
    }
    await mutate("browser.history.remove", "history-remove", "https://www.second.example/");
    expect((await read()).icons.some((icon) => icon.origin === "https://www.second.example")).toBe(
      false,
    );
    await changed();
    await sendSurfaces([surface(opened.tabId, "https://latest.example/", "latest")]);
    const saved = new TabStore(host.store.database);
    await saved.reopen(host.ownerId, opened.tabId, "history-reopen");
    // The closed tab let go of its page: reopened, it loads in a page of its own, in a new session.
    const reopened = await host.runtime.browser.pageTabs.activate(
      host.ownerId,
      (await saved.get(host.ownerId, opened.tabId))!,
      "history-view",
    );
    if (reopened.kind !== "page") throw new Error("The reopened tab has no page.");
    expect(reopened.sessionId).not.toBe(sessionId);
    sessionId = reopened.sessionId;
    viewer.close();
    await closed(viewer);
    viewer = new WebSocket(
      `ws://127.0.0.1:${host.hostPort}/v1/browser-sessions/${sessionId}/connect`,
      { headers: host.ownerHeaders },
    );
    viewer.on("message", (raw, binary) => {
      if (!binary) viewerErrors.push(JSON.parse(raw.toString()));
    });
    await waitForMessage(viewer, (message) => message.type === "browser.snapshot");
    viewer.send(JSON.stringify({ type: "stream.subscribe", surfaceId: opened.tabId }));
    const clearedNavigation = await go("https://pending-clear.example/");
    await mutate("browser.history.clear", "history-clear");
    await changed();
    await sendSurfaces([
      surface(opened.tabId, "https://pending-clear.example/", "cleared", {
        favicon: iconA,
        navigationId: clearedNavigation,
      }),
    ]);
    expect((await read()).entries).toMatchObject([{ url: "https://pending-clear.example/" }]);
    await changed();
    // A replay neither erases the new visit nor publishes another invalidation.
    await mutate("browser.history.clear", "history-clear");
    expect((await read()).entries).toHaveLength(1);
    await mutate("browser.history.clear", "clear-before-revisit");
    await changed();
    const revisitNavigation = await go("https://pending-clear.example/");
    await sendSurfaces([
      surface(opened.tabId, "https://pending-clear.example/", "revisited", {
        navigationId: revisitNavigation,
      }),
    ]);
    await changed();
    expect((await read()).icons).toContainEqual({
      profileId,
      origin: "https://pending-clear.example",
      iconRef: expect.any(String),
    });
    await mutate("browser.history.remove", "remove-new", "https://pending-clear.example/");
    await changed();
    await host.store.browserHistory.recordVisit({
      profileId,
      ownerId: host.ownerId,
      url: "https://expired.example/",
      title: "Expired",
      typed: false,
    });
    await host.store.database
      .updateTable("browserHistoryEntries")
      .set({ lastVisitAt: new Date(0) })
      .where("profileId", "=", profileId)
      .execute();
    await host.runtime.browser.pruneHistory();
    await changed();
    expect(await read()).toEqual({ entries: [], icons: [] });
    // Guest navigation never writes a profile's history or icon rows.
    const guest = await host.runtime.browser.start({
      placement: { kind: "runner", runnerId: runtime.runnerId },
      ownerId: host.ownerId,

      fresh: true,
    });
    const guestSurfaceId = (await browserRows(host.runtime.browser, host.ownerId, guest.session.id))
      .tabs[0]!.id;
    expect((await saved.get(host.ownerId, guestSurfaceId))?.pageBinding?.sessionId).toBe(
      guest.session.id,
    );
    const guestViewer = new WebSocket(
      `ws://127.0.0.1:${host.hostPort}/v1/browser-sessions/${guest.session.id}/connect`,
      { headers: host.ownerHeaders },
    );
    cleanups.push(async () => {
      guestViewer.close();
      await closed(guestViewer);
    });
    await waitForMessage(guestViewer, (message) => message.type === "browser.snapshot");
    const guestCommandCount = runtime.receivedCommands().length;
    guestViewer.send(
      JSON.stringify({
        type: "navigation.go",
        surfaceId: guestSurfaceId,
        url: "https://guest.example/",
        typed: true,
      }),
    );
    await vi.waitFor(
      () =>
        expect(runtime.receivedCommands().slice(guestCommandCount)).toContainEqual(
          expect.objectContaining({ type: "navigation.go", url: "https://guest.example/" }),
        ),
      { timeout: 5_000 },
    );
    const guestMarker = randomUUID();
    const guestCommitted = waitForMessage(
      guestViewer,
      (message) =>
        message.type === "browser.error" &&
        (message as { error?: { message?: string } }).error?.message === guestMarker,
    );
    runtime.publishTabs(
      {
        surfaces: [surface(guestSurfaceId, "https://guest.example/", "guest", { favicon: iconA })],
      },
      guest.session.id,
    );
    runtime.sendServer(
      {
        type: "browser.error",
        error: { code: "conflict", message: guestMarker, retryable: false },
      },
      guest.session.id,
    );
    await guestCommitted;
    expect(await read()).toEqual({ entries: [], icons: [] });
    expect(
      await host.store.database.selectFrom("browserHistoryEntries").selectAll().execute(),
    ).toEqual([]);
    await host.runtime.browser.deleteProfile({ ownerId: host.ownerId, profileId });
    await host.runtime.browser.deleteProfile({ ownerId: host.ownerId, profileId });
    await expect(
      host.runtime.browser.readHistory(host.ownerId, { profileId: profileId }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    // A history mutation is a delivery barrier: neither deletion emits a history notice.
    const otherProfile = await host.store.createBrowserProfile({
      homeRunnerId: runtime.runnerId,
      ownerId: host.ownerId,
      name: "Other",
      idempotencyKey: "other-history-profile",
    });
    await host.store.browserHistory.recordVisit({
      profileId: otherProfile.id,
      ownerId: host.ownerId,
      url: "https://other.example/",
      title: "Other",
      typed: false,
    });
    const otherChanged = devices.slice(0, 2).map((device) => device.messages.length);
    await host.runtime.browser.forgetHistory(host.ownerId, {
      profileId: otherProfile.id,
      idempotencyKey: "history-after-profile-deletion",
    });
    await vi.waitFor(
      () => {
        for (const [index, device] of devices.slice(0, 2).entries()) {
          expect(device.messages.length).toBeGreaterThan(otherChanged[index]!);
          expect(notices(device)).toHaveLength(noticeCount + 1);
          expect(notices(device).at(-1)).toEqual({
            type: "host.browser-history-changed",
            profileId: otherProfile.id,
          });
        }
      },
      { timeout: 5_000 },
    );
  }, 60_000);

  it("writes the rest of a batch when one tab is on an extension's page (P4)", async () => {
    const database = await createMachineAccessDatabase(databaseUrl!);
    cleanups.push(() => database.drop());
    const host = await startPrivateMachineHost(database.url, { remoteAccess: true });
    cleanups.push(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Batch caller",
      token: await host.hostingRunnerEnrollmentToken,
    });
    cleanups.push(() => caller.close());
    await dispatchCallerRun(host, caller, { key: "batch", title: "Batch" });
    const runtime = await startBrowserRuntime(
      host.hostPort,
      await enrollmentToken(host, {
        allowedModules: ["browser"],
        idempotencyKey: "batch-browser",
        name: "Batch browser",
      }),
      { agentReady: true, targetedStreaming: true, personalTabs: true },
    );
    cleanups.push(() => runtime.close());
    await until(() => (host.runtime.browser.available ? true : undefined));
    const opened = await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "browser.session.start",
        idempotencyKey: "batch-session",
        input: { placement: { kind: "runner", runnerId: runtime.runnerId }, fresh: true },
      },
      { headers: host.ownerHeaders },
    );
    if (opened.type !== "browser.session.start") throw new Error("Unexpected command");
    const sessionId = opened.session.id;
    const db = host.store.database;
    const row = (id: string) =>
      db
        .selectFrom("personalTabs")
        .selectAll()
        .where("id", "=", TabIdSchema.parse(id))
        .executeTakeFirst();
    const ids = ["page-a", "page-b", "page-c", "page-d"];
    for (const id of ids) {
      const tabId = TabIdSchema.parse(id);
      await new TabStore(db).recordPage({
        id: tabId,
        ownerId: host.ownerId,
        computerId: DeviceIdSchema.parse(runtime.runnerId),
        kind: "page",
        title: id,
        url: "about:blank",
        openedBy: "person",
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: tabId },
      });
      await host.runtime.browser.pageTabs.admitted!(
        (await new TabStore(db).get(host.ownerId, tabId))!,
      );
    }
    const descriptor = (id: string, url: string, order: number) => ({
      id,
      title: id.toUpperCase(),
      url,
      order,
      openerId: null,
    });
    const surface = (id: string, url: string, order: number) => ({
      ...descriptor(id, url, order),
      active: order === 0,
      documentId: `document-${id}`,
      geometryRevision: 1,
    });
    // The tabs as they are, then one batch: a web tab, an extension's options page the person
    // has open, a tab that navigates, and a fourth that closes.
    runtime.publishTabs({
      surfaces: ids.map((id, order) => surface(id, "about:blank", order)),
    });
    runtime.publishTabs({
      surfaces: [
        descriptor("page-a", "https://a.example/", 0),
        descriptor("page-b", `chrome-extension://${"a".repeat(32)}/options.html`, 1),
        descriptor("page-c", "https://c.example/after", 2),
      ],
      closed: ["page-d"],
    });
    await until(
      async () =>
        (await row("page-c"))?.url === "https://c.example/after" &&
        (await row("page-d")) === undefined
          ? true
          : undefined,
      async () => ({ c: await row("page-c"), d: await row("page-d") }),
    );
    expect((await row("page-a"))?.url).toBe("https://a.example/");
    // The extension's page is skipped: its row keeps its last web address.
    expect((await row("page-b"))?.url).toBe("about:blank");
  });

  it("stores live icons, survives Runtime end and Host restart, and serves them lazily to the owner", async () => {
    const database = await createMachineAccessDatabase(databaseUrl!);
    cleanups.push(() => database.drop());
    const host = await startPrivateMachineHost(database.url, { remoteAccess: true });
    cleanups.push(() => host.close());
    const caller = await connectCallerMachine(host, {
      name: "Icon caller",
      token: await host.hostingRunnerEnrollmentToken,
    });
    cleanups.push(() => caller.close());
    await dispatchCallerRun(host, caller, { key: "icons", title: "Icons" });
    const runtime = await startBrowserRuntime(
      host.hostPort,
      await enrollmentToken(host, {
        allowedModules: ["browser"],
        idempotencyKey: "icon-browser",
        name: "Icon browser",
      }),
      { agentReady: true, targetedStreaming: true, personalTabs: true },
    );
    cleanups.push(() => runtime.close());
    await until(() => (host.runtime.browser.available ? true : undefined));
    const opened = await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "browser.session.start",

        idempotencyKey: "icon-session",
        input: { placement: { kind: "runner", runnerId: runtime.runnerId }, fresh: true },
      },
      { headers: host.ownerHeaders },
    );
    if (opened.type !== "browser.session.start") throw new Error("Unexpected command");
    const sessionId = opened.session.id;
    let db = host.store.database;
    const row = (id: string) =>
      db
        .selectFrom("personalTabs")
        .selectAll()
        .where("id", "=", TabIdSchema.parse(id))
        .executeTakeFirst();
    const updates = vi.spyOn(TabStore.prototype, "updatePages");
    cleanups.push(async () => updates.mockRestore());
    // Count only committed changes to page-a. A batch may also contain unchanged rows.
    const pageA = TabIdSchema.parse("page-a");
    const revision = async () => {
      await host.runtime.browser.flushPendingTabDescriptors();
      return updates.mock.settledResults.filter(
        (result) => result.type === "fulfilled" && result.value.changed.includes(pageA),
      ).length;
    };
    const geometry = async (expected: number) => {
      await vi.waitFor(
        () =>
          expect(
            host.runtime.browser.pageInventory(sessionId)?.records.get("page-a")?.geometryRevision,
          ).toBe(expected),
        { timeout: 5_000 },
      );
      await host.runtime.browser.flushPendingTabDescriptors();
    };
    const surface = (
      id: string,
      url: string,
      favicon: string | undefined,
      extra: Record<string, unknown> = {},
    ) => ({
      id,
      active: id === "page-a",
      title: id.toUpperCase(),
      url,
      order: id === "page-a" ? 0 : 1,
      documentId: `document-${id}`,
      geometryRevision: 1,
      openerId: null,
      ...(favicon ? { favicon } : {}),
      ...extra,
    });
    const descriptor = (id: string, url: string) => ({
      id,
      title: id.toUpperCase(),
      url,
      order: id === "page-a" ? 0 : 1,
      openerId: null,
    });
    for (const id of ["page-a", "page-b"]) {
      const tabId = TabIdSchema.parse(id);
      await new TabStore(db).recordPage({
        id: tabId,
        ownerId: host.ownerId,
        computerId: DeviceIdSchema.parse(runtime.runnerId),
        kind: "page",
        title: id,
        url: "about:blank",
        openedBy: "person",
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: tabId },
      });
      await host.runtime.browser.pageTabs.admitted!(
        (await new TabStore(db).get(host.ownerId, tabId))!,
      );
    }
    const urlOne = "https://a.example/one?token=hidden";
    const urlTwo = "https://a.example/two";
    const urlB = "https://b.example/";
    const steps: Record<string, unknown>[] = [];

    runtime.publishTabs({
      surfaces: [surface("page-a", urlOne, iconA), surface("page-b", urlB, undefined)],
    });
    runtime.publishTabs({
      surfaces: [descriptor("page-a", urlOne), descriptor("page-b", urlB)],
      closed: ["page-integration"],
    });
    await until(
      async () => ((await row("page-a"))?.favicon === iconA ? true : undefined),
      async () => row("page-a"),
    );
    expect((await row("page-b"))?.favicon ?? null).toBeNull();
    const stored = await revision();
    expect(updates.mock.calls.some(([, batch]) => batch.length === 2)).toBe(true);
    steps.push({ step: "live icon stored", revision: stored });

    // An icon-only change: the Runtime's durable descriptors do not change.
    runtime.publishTabs({
      surfaces: [surface("page-a", urlOne, iconB), surface("page-b", urlB, undefined)],
    });
    await until(
      async () => ((await row("page-a"))?.favicon === iconB ? true : undefined),
      async () => row("page-a"),
    );
    expect(await revision()).toBe(stored + 1);
    steps.push({ step: "icon-only change stored", revision: await revision() });

    // Loading, geometry and a transiently absent icon on the same page are not writes.
    runtime.publishTabs({
      surfaces: [
        surface("page-a", urlOne, undefined, { loading: true, geometryRevision: 2 }),
        surface("page-b", urlB, undefined, { geometryRevision: 2 }),
      ],
    });
    await geometry(2);
    const retainedCatalog = await browserRows(host.runtime.browser, host.ownerId, sessionId);
    expect(retainedCatalog.tabs.find((tab) => tab.id === "page-a")?.iconRef).toBe(
      (await row("page-a"))?.iconRef,
    );
    runtime.publishTabs({
      surfaces: [
        surface("page-a", urlOne, iconB, { geometryRevision: 3 }),
        surface("page-b", urlB, undefined, { geometryRevision: 3 }),
      ],
    });
    await geometry(3);
    expect(await revision()).toBe(stored + 1);
    expect((await row("page-a"))?.favicon).toBe(iconB);
    steps.push({ step: "loading and geometry not stored", revision: await revision() });

    // A committed navigation clears the old icon before the new page names one.
    runtime.publishTabs({
      surfaces: [descriptor("page-a", urlTwo), descriptor("page-b", urlB)],
      closed: [],
    });
    await until(
      async () => ((await row("page-a"))?.url === urlTwo ? true : undefined),
      async () => row("page-a"),
    );
    await host.runtime.browser.flushPendingTabDescriptors();
    expect((await row("page-a"))?.favicon ?? null).toBeNull();
    expect((await row("page-a"))?.iconRef ?? null).toBeNull();
    runtime.publishTabs({
      surfaces: [surface("page-a", urlTwo, iconC), surface("page-b", urlB, undefined)],
    });
    await until(async () => ((await row("page-a"))?.favicon === iconC ? true : undefined));
    runtime.publishTabs({
      surfaces: [surface("page-a", urlTwo, iconA), surface("page-b", urlB, undefined)],
    });
    await until(
      async () => ((await row("page-a"))?.favicon === iconA ? true : undefined),
      async () => row("page-a"),
    );
    steps.push({ step: "navigation cleared then settled", revision: await revision() });

    const coldTabs = async (currentHost = host) => {
      const group = await testRpcData(
        currentHost.origin,
        "tabs.state",
        {},
        {
          headers: currentHost.ownerHeaders,
        },
      );
      const read = await browserRows(currentHost.runtime.browser, currentHost.ownerId, sessionId);
      expect(JSON.stringify(group)).not.toContain("data:image");
      expect(JSON.stringify(read)).not.toContain("data:image");
      const refs = (
        tabs: readonly { id: string; iconRef?: string | null | undefined }[] | undefined,
      ) => Object.fromEntries((tabs ?? []).map((tab) => [tab.id, tab.iconRef ?? null]));
      expect(refs(read.tabs)).toEqual(
        refs(group.tabs.map((tab) => ({ id: tab.tabId, iconRef: tab.iconRef }))),
      );
      return { group, refs: refs(read.tabs) };
    };
    const live = await coldTabs();
    expect(live.refs["page-a"]).toEqual(expect.any(String));
    expect(live.refs["page-b"]).toBeNull();
    const iconRef = live.refs["page-a"]!;
    const fetchIcon = (headers: Record<string, string>, ref = iconRef) =>
      testRpcRequest(host.origin, "browser.tabIcon.get", { sessionId, iconRef: ref }, { headers });
    const liveIcon = await fetchIcon(host.ownerHeaders);
    expect(liveIcon.status).toBe(200);
    expect(JSON.stringify(await liveIcon.json())).toContain(iconA);

    // The Runtime ends: the tabs are dormant and their icons are still served from the store.
    const sessionCount = async () =>
      Number(
        (
          await db
            .selectFrom("browserSessions")
            .select((eb) => eb.fn.countAll().as("count"))
            .executeTakeFirstOrThrow()
        ).count,
      );
    const currentState = async () =>
      (await host.runtime.tabs.get(host.ownerId, TabIdSchema.parse("page-a"))).state;
    const sessionsBefore = await sessionCount();
    await runtime.close();
    await until(
      async () => ((await currentState()) === "unavailable" ? true : undefined),
      async () => row("page-a"),
      30_000,
    );
    const commandsAfterEnd = runtime.receivedCommands().length;
    const ended = await coldTabs();
    expect(ended.refs).toEqual(live.refs);
    expect(ended.group.tabs.map((tab) => tab.state)).toEqual(["unavailable", "unavailable"]);
    const endedIcon = await fetchIcon(host.ownerHeaders);
    expect(endedIcon.status).toBe(200);
    expect(await endedIcon.json()).toMatchObject({ data: { favicon: iconA } });
    steps.push({ step: "icon served after Runtime end", status: endedIcon.status });

    // The Host restarts against the same database; the Runtime does not return.
    await host.runtime.close();
    const restarted = await createHostRuntime(host.config);
    if (restarted.kind !== "personal") {
      await restarted.close();
      throw new Error("Expected Personal Host");
    }
    db = restarted.store.database;
    cleanups.push(() => restarted.close());
    await restarted.listen();
    const restartedHost: MachineAccessHost = {
      ...host,
      runtime: restarted,
      store: restarted.store,
    };
    const afterRestart = await coldTabs(restartedHost);
    expect(afterRestart.refs).toEqual(live.refs);
    const restartedIcon = await fetchIcon(host.ownerHeaders);
    expect(restartedIcon.status).toBe(200);
    expect(await restartedIcon.json()).toMatchObject({ data: { favicon: iconA } });
    const stranger = { headers: { origin: host.origin.origin } };
    const strangerIcon = await fetchIcon(stranger.headers);
    expect(strangerIcon.status).toBe(401);
    expect(await strangerIcon.text()).not.toContain("data:image");
    const wrongRef = await fetchIcon(host.ownerHeaders, "A".repeat(43));
    expect(await wrongRef.text()).not.toContain("data:image");
    // Reading icons neither restored the browser nor reached the departed Runtime.
    expect(await sessionCount()).toBe(sessionsBefore);
    expect(runtime.receivedCommands()).toHaveLength(commandsAfterEnd);
    expect(runtime.receivedCommands().some((command) => command.type === "stream.subscribe")).toBe(
      false,
    );
    expect(
      (await coldTabs(restartedHost)).group.tabs.every((tab) => tab.state === "unavailable"),
    ).toBe(true);
    steps.push({ step: "icon served after Host restart", status: restartedIcon.status });

    // Beside the Guest page, one that browses with a profile of the person's.
    const profile = await restarted.store.createBrowserProfile({
      homeRunnerId: runtime.runnerId,
      ownerId: host.ownerId,
      name: "Kept",
      idempotencyKey: "kept-profile",
    });
    const keptId = TabIdSchema.parse("page-kept");
    await new TabStore(db).recordPage({
      id: keptId,
      ownerId: host.ownerId,
      computerId: DeviceIdSchema.parse(runtime.runnerId),
      kind: "page",
      title: "Kept",
      url: urlTwo,
      favicon: iconA,
      openedBy: "person",
      pageBinding: { lineageId: sessionId, sessionId, surfaceId: keptId },
      profileId: profile.id,
      profileName: profile.name,
    });
    const closedTab = await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "tab.close", tabIds: ["page-a", "page-kept"], idempotencyKey: "icon-close" },
      { headers: host.ownerHeaders },
    );
    expect(closedTab.type).toBe("tab.close");
    const revoked = await fetchIcon(host.ownerHeaders);
    const revokedBody = await revoked.text();
    expect(revokedBody).not.toContain("data:image");
    expect(revoked.status === 404 || JSON.parse(revokedBody).data?.favicon === null).toBe(true);
    steps.push({ step: "closed tab revoked", status: revoked.status });
    // A reply still names the tab it used: its owner is served the icon that tab last showed.
    const lastIcon = async (tabId: string, headers: Record<string, string>) => {
      const answer = await testRpcRequest(
        host.origin,
        "browser.tabIcon.get",
        { tabId, iconRef: lastTabIcon },
        { headers },
      );
      return { body: await answer.text(), status: answer.status };
    };
    const kept = await lastIcon("page-kept", host.ownerHeaders);
    expect(JSON.parse(kept.body)).toMatchObject({ data: { favicon: iconA } });
    expect((await lastIcon("page-kept", stranger.headers)).status).toBe(401);
    // A closed Guest page leaves none behind, and a tab that never was has none.
    for (const tabId of ["page-a", "page-gone"])
      expect(JSON.parse((await lastIcon(tabId, host.ownerHeaders)).body)).toMatchObject({
        data: { favicon: null },
      });

    const directory = process.env.OPENSTEER_BROWSER_PRESENCE_ARTIFACT_DIR;
    if (directory) {
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "durable-favicon.json"),
        JSON.stringify(
          {
            sessionId,
            iconRef,
            refs: { live: live.refs, ended: ended.refs, restarted: afterRestart.refs },
            steps,
            statuses: {
              live: liveIcon.status,
              ended: endedIcon.status,
              restarted: restartedIcon.status,
              stranger: strangerIcon.status,
              wrongRef: wrongRef.status,
              revoked: revoked.status,
            },
            runtimeCommands: runtime.receivedCommands(),
            protocolErrors: runtime.protocolErrors(),
          },
          null,
          2,
        ),
      );
    }
  }, 120_000);
});
