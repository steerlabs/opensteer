import { sql } from "kysely";
import {
  BrowserProfileIdSchema,
  BrowserSurfaceIdSchema,
  TabIdSchema,
} from "../packages/core/src/index.js";
import { TabStore } from "../packages/database/src/tab-store.js";
import {
  MediaRecordType,
  encodeAckRecord,
  encodeControlRecord,
  peekMediaRecord,
  readFrameHeader,
} from "../packages/media/src/index.js";
import { rawDataBuffer } from "../packages/shared/src/webSocketFrame.js";
import { once } from "node:events";
import { runtimeBrowserCommand } from "./browser-sessions.test-support.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { browserInventory } from "./browser-sessions.test-support.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import {
  nextJson,
  startBrowserRuntime,
} from "../apps/host/src/browser/browser-runtime.test-support.js";
import { sharp, WebSocket } from "../apps/host/src/browser/browser-watch-e2e.test-support.js";
import { injectRpcRequest } from "../apps/host/src/server/test-host-api-request.js";

import {
  HttpHostClient,
  type WebSocketClient,
} from "../packages/client/src/host/host-session-client.js";

import { createId, ModelSelectionSchema, UserIdSchema } from "../packages/core/src/index.js";
import {
  BrowserServerMessageSchema,
  BrowserSessionIdSchema,
} from "../packages/protocol/src/browser.js";
import {
  browserFixtureOwner,
  addCleanup,
  browserAvailable,
  createProfile,
  deployment,
  enrollBrowserComputer,
  killChromium,
  run,
  startBrowser,
  waitFor,
} from "./browser-deployment.test-support.js";
import {
  describeViewerEntry,
  openBrowserView,
  popupDialogSite,
  recordBrowserView,
  sizeReportingSite,
  startPersonBrowser,
  waitForBrowserClosing,
  writeViewReport,
  type ViewerEntry,
} from "./browser-sessions.test-support.js";

async function tabClient(stack: Awaited<ReturnType<typeof deployment>>) {
  const client = new HttpHostClient({
    baseUrl: stack.hostOrigin,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("cookie", stack.sessionCookie);
      headers.set("origin", stack.hostOrigin.origin);
      return fetch(input, { ...init, headers });
    },
    webSocketFactory: (url) =>
      new WebSocket(url, {
        headers: { cookie: stack.sessionCookie, origin: stack.hostOrigin.origin },
      }) as unknown as WebSocketClient,
  });
  const releaseTabs = client.watchPersonalResource("tab", () => {});
  addCleanup("Host client", async () => {
    releaseTabs();
    client.dispose();
  });
  await client.load();
  return client;
}

function holdAdmittedTabOpen(
  store: Awaited<ReturnType<typeof deployment>>["host"]["store"],
  idempotencyKey: string,
) {
  const admitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const bind = store.bindBrowserTabOpen.bind(store);
  const spy = vi.spyOn(store, "bindBrowserTabOpen").mockImplementation(async (input) => {
    const result = await bind(input);
    if (input.binding.idempotencyKey === idempotencyKey) {
      admitted.resolve();
      await withTimeout(release.promise, 5_000, {
        timeoutError: () => new Error("The admitted tab open was not released"),
      });
    }
    return result;
  });
  return {
    waitForAdmission: () =>
      withTimeout(admitted.promise, 5_000, {
        timeoutError: () => new Error("The tab open was not admitted"),
      }),
    release: () => release.resolve(),
    restore: () => spy.mockRestore(),
  };
}

run("Browser Sessions through a whole deployment", () => {
  it("keeps a closed local Guest out of the strip when an offline device syncs after Host restart", async () => {
    const stack = await deployment(undefined);
    const owner = await browserFixtureOwner(stack);
    const { id: runnerId } = await stack.host.store.database
      .selectFrom("runners")
      .select("id")
      .where("revokedAt", "is", null)
      .executeTakeFirstOrThrow();
    const tabId = createId("tab");
    const sync = () =>
      stack.api["commands.dispatch"]({
        type: "tab.syncLocal",
        idempotencyKey: randomUUID(),
        runnerId,
        tabs: [{ tabId, profileId: null, url: "https://guest.test/private", title: "Private" }],
      });
    expect(await sync()).toMatchObject({ ok: true, data: { tabs: [{ tabId }], closeTabIds: [] } });
    expect(
      await stack.api["commands.dispatch"]({
        type: "tab.close",
        idempotencyKey: randomUUID(),
        tabIds: [tabId],
      }),
    ).toMatchObject({ ok: true, data: { closed: [tabId], failed: [] } });

    await stack.restartHost();
    expect(await sync()).toMatchObject({
      ok: true,
      data: { tabs: [], closeTabIds: [tabId], layout: { items: [] } },
    });
    const db = stack.host.store.database;
    expect(await db.selectFrom("personalTabs").select("id").execute()).toEqual([]);
    expect(await db.selectFrom("guestTabTombstones").selectAll().execute()).toEqual([
      {
        tabIdHash: createHash("sha256")
          .update(owner.id + ":" + tabId)
          .digest("hex"),
        expiresAt: expect.any(Date),
      },
    ]);
  });

  it.each(["close-before-admission", "admitted-before-close", "open-before-close"] as const)(
    "verifies the explicit %s tab interleaving without losing or resurrecting durable rows",
    async (order) => {
      const browser = await startBrowser();
      addCleanup("interleaving Browser Runtime", () => browser.close());
      const stack = await deployment(browser);
      await browserAvailable(stack);
      const owner = await stack.host.store.firstUser();
      if (!owner) throw new Error("Missing owner");
      const sessionId = BrowserSessionIdSchema.parse(
        await startPersonBrowser(stack, { viewport: { height: 700, width: 1000 } }),
      );
      const initial = await browserInventory(stack, sessionId);
      expect(initial.tabs).toHaveLength(1);
      const command = {
        type: "browser.tab.open" as const,
        sessionId,
        idempotencyKey: randomUUID(),
      };
      const close = () =>
        runtimeBrowserCommand(stack, {
          type: "browser.tab.close",
          sessionId,
          surfaceId: initial.tabs[0]!.id,
          inventoryRevision: initial.inventoryRevision,
          idempotencyKey: randomUUID(),
        });
      const barrier =
        order === "admitted-before-close"
          ? holdAdmittedTabOpen(stack.host.store, command.idempotencyKey)
          : null;
      let opening: Awaited<ReturnType<typeof runtimeBrowserCommand>>;
      let closing: Awaited<ReturnType<typeof close>>;
      try {
        if (order === "close-before-admission") {
          closing = await close();
          opening = await runtimeBrowserCommand(stack, command);
        } else if (order === "admitted-before-close") {
          const pending = runtimeBrowserCommand(stack, command);
          await barrier!.waitForAdmission();
          closing = await close();
          barrier!.release();
          opening = await pending;
        } else {
          opening = await runtimeBrowserCommand(stack, command);
          closing = await close();
        }
      } finally {
        barrier?.release();
        barrier?.restore();
      }
      const replay = await runtimeBrowserCommand(stack, command);
      const record = await stack.host.store.getBrowserSessionForOwner(sessionId, owner.id);
      const rows = await stack.host.store.database
        .selectFrom("personalTabs")
        .select(["id", "closedAt"])
        // The session's rows: its bound tabs, and its first tab, which a close lets go of.
        .where(
          sql<boolean>`(page_binding ->> 'sessionId' = ${sessionId} or id = ${initial.tabs[0]!.id})`,
        )
        .orderBy("id")
        .execute();
      const binding = await stack.host.store.getBrowserTabOpen(owner.id, command.idempotencyKey);
      if (order === "open-before-close") {
        expect(opening).toMatchObject({ ok: true, data: { type: "browser.tab.open" } });
        expect(closing).toMatchObject({ ok: false, error: { reason: "stale-tab-inventory" } });
        expect(record?.state).toBe("ready");
        expect(rows).toHaveLength(2);
        if (!opening.ok || opening.data.type !== "browser.tab.open")
          throw new Error("The ordered open did not succeed");
        expect(rows.map((row) => row.id)).toEqual([initial.tabs[0]!.id, opening.data.tabId].sort());
        expect(
          rows.every(
            (row) =>
              row.closedAt === null && stack.host.browser.tabStateOf(sessionId, row.id) === "live",
          ),
        ).toBe(true);
        const inventory = await browserInventory(stack, sessionId);
        expect(inventory.tabs.map((tab) => tab.id).sort()).toEqual(rows.map((row) => row.id));
        expect(binding?.outcome.kind).toBe("opened");
      } else {
        expect(closing).toMatchObject({ ok: true, data: { outcome: "session-closed" } });
        expect(opening).toMatchObject({
          ok: false,
          error: {
            reason:
              order === "close-before-admission"
                ? "browser-session-closed"
                : "browser-tab-open-failed",
          },
        });
        expect(record?.state).toBe("closed");
        // The last Guest page and any rejected open leave no tab row, including for Undo.
        expect(rows).toEqual([]);
        expect(binding?.outcome.kind).toBe(
          order === "close-before-admission" ? undefined : "failed",
        );
        await vi.waitFor(() => expect(browser.health().sessionCount).toBe(0), { timeout: 5_000 });
      }
      expect(replay).toEqual(opening);
      expect(
        await stack.host.store.database
          .selectFrom("personalTabs")
          .select(["id", "closedAt"])
          .where(
            sql<boolean>`(page_binding ->> 'sessionId' = ${sessionId} or id = ${initial.tabs[0]!.id})`,
          )
          .orderBy("id")
          .execute(),
      ).toEqual(rows);
    },
  );

  it("opens authoritative tabs without a viewer, replays keys, and fences last-tab close", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    await browserAvailable(stack);
    const sessionId = BrowserSessionIdSchema.parse(
      await startPersonBrowser(stack, { viewport: { height: 700, width: 1000 } }),
    );
    const command = { type: "browser.tab.open" as const, sessionId, idempotencyKey: randomUUID() };
    const [first, retry] = await Promise.all([
      runtimeBrowserCommand(stack, command),
      runtimeBrowserCommand(stack, command),
    ]);
    if (!first.ok || first.data.type !== "browser.tab.open") throw new Error(JSON.stringify(first));
    const firstOpened = first.data;
    expect(retry).toEqual(first);
    const firstInventory = await browserInventory(stack, sessionId);
    expect(firstInventory.tabs).toHaveLength(2);
    expect(firstInventory.tabs.some((tab) => tab.id === firstOpened.tabId)).toBe(true);
    const mismatch = await runtimeBrowserCommand(stack, {
      ...command,
      url: "https://example.com/",
    });
    expect(mismatch).toMatchObject({ ok: false, error: { code: "conflict" } });
    for (const url of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:secret@example.com/",
    ]) {
      const invalid = { ...command, url, idempotencyKey: randomUUID() };
      expect(await runtimeBrowserCommand(stack, invalid)).toMatchObject({
        ok: false,
        error: { reason: "invalid-payload", retryable: false },
      });
      const response = await injectRpcRequest(stack.host.app, "commands.dispatch", invalid, {
        cookie: stack.sessionCookie,
        origin: stack.hostOrigin.origin,
      });
      // Only the Home opens a tab this way: apps have no such command to send.
      expect(response.statusCode, response.body).toBe(404);
      expect(response.json<unknown>()).toMatchObject({
        ok: false,
        error: { reason: "unsupported" },
      });
    }
    const owner = await stack.host.store.firstUser();
    if (!owner) throw new Error("Missing owner");
    await expect(
      stack.host.browser.openTab(UserIdSchema.parse(`usr_${randomUUID()}`), command),
    ).rejects.toMatchObject({ code: "not_found" });
    const closed = await runtimeBrowserCommand(stack, {
      type: "browser.tab.close",
      sessionId,
      surfaceId: first.data.tabId,
      inventoryRevision: firstInventory.inventoryRevision,
      idempotencyKey: randomUUID(),
    });
    if (!closed.ok || closed.data.type !== "browser.tab.close")
      throw new Error(JSON.stringify(closed));
    expect(await runtimeBrowserCommand(stack, command)).toMatchObject({
      ok: true,
      data: { tabId: first.data.tabId },
    });
    const site = await sizeReportingSite();
    addCleanup("test site", () => site.close());
    const client = new HttpHostClient({
      baseUrl: stack.hostOrigin,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("cookie", stack.sessionCookie);
        headers.set("origin", stack.hostOrigin.origin);
        return fetch(input, { ...init, headers });
      },
      webSocketFactory: (url) => {
        expect(url).not.toContain("/browser-sessions/");
        return new WebSocket(url, {
          headers: { cookie: stack.sessionCookie, origin: stack.hostOrigin.origin },
        }) as unknown as WebSocketClient;
      },
    });
    const releaseTabs = client.watchPersonalResource("tab", () => {});
    addCleanup("Host client", async () => {
      releaseTabs();
      client.dispose();
    });
    const urlSessionId = BrowserSessionIdSchema.parse(
      await startPersonBrowser(stack, { viewport: { height: 700, width: 1000 } }),
    );
    await client.load();
    const clientResult = await client.dispatch({
      type: "tab.open",
      target: { kind: "page", guest: true, url: site.origin },
      idempotencyKey: randomUUID(),
    });
    if (clientResult.type !== "tab.open") throw new Error("Expected page");
    const activated = await client.activateTab(clientResult.tab.tabId);
    if (activated.kind !== "page") throw new Error("Expected page viewer");
    const clientOpened = { tabId: clientResult.tab.tabId, sessionId: activated.sessionId };
    await vi.waitFor(() => {
      expect(client.getSnapshot().tabs.get(clientOpened.tabId)).toBeDefined();
    });
    await waitFor(
      async () =>
        (await client.readBrowserContextCandidate(clientOpened.sessionId, clientOpened.tabId))
          .url === `${site.origin}/`,
      15_000,
    );
    await stack.host.browser.stop(owner.id, urlSessionId);
    let afterClose = await browserInventory(stack, sessionId);
    const otherIds = afterClose.tabs.slice(1).map((tab) => tab.id);
    for (const id of otherIds) {
      const outcome = await runtimeBrowserCommand(stack, {
        type: "browser.tab.close",
        sessionId,
        surfaceId: id,
        inventoryRevision: afterClose.inventoryRevision,
        idempotencyKey: randomUUID(),
      });
      expect(outcome).toMatchObject({ ok: true });
      afterClose = await browserInventory(stack, sessionId);
    }
    const last = afterClose.tabs[0]!;
    // Keep the open admitted but not sent to the Runtime when last-tab close wins.
    const raceKey = randomUUID();
    const barrier = holdAdmittedTabOpen(stack.host.store, raceKey);
    const openingRequest = runtimeBrowserCommand(stack, { ...command, idempotencyKey: raceKey });
    const racingClose = async () => {
      await barrier.waitForAdmission();
      try {
        return await runtimeBrowserCommand(stack, {
          type: "browser.tab.close",
          sessionId,
          surfaceId: last.id,
          inventoryRevision: afterClose.inventoryRevision,
          idempotencyKey: randomUUID(),
        });
      } finally {
        barrier.release();
      }
    };
    const race = await Promise.all([racingClose(), openingRequest]).finally(() => {
      barrier.release();
      barrier.restore();
    });
    const closing = race[0];
    const opening = race[1];
    if (
      closing.ok &&
      closing.data.type === "browser.tab.close" &&
      closing.data.outcome === "session-closed"
    ) {
      expect(opening).toMatchObject({ ok: false, error: { reason: "browser-tab-open-failed" } });
      expect(
        await runtimeBrowserCommand(stack, { ...command, idempotencyKey: randomUUID() }),
      ).toMatchObject({ ok: false, error: { reason: "browser-session-closed" } });
    } else {
      expect(closing).toMatchObject({ ok: false, error: { reason: "stale-tab-inventory" } });
      expect(opening.ok).toBe(true);
    }
    await stack.host.browser.stop(owner.id, sessionId);
    expect(
      await runtimeBrowserCommand(stack, { ...command, idempotencyKey: randomUUID() }),
    ).toMatchObject({ ok: false, error: { reason: "browser-session-closed" } });
    expect(await runtimeBrowserCommand(stack, command)).toMatchObject({
      ok: true,
      data: { tabId: first.data.tabId },
    });
    const directory =
      process.env.OPENSTEER_TAB_OPEN_E2E_ARTIFACT_DIR ??
      path.join(tmpdir(), "opensteer-tab-open-e2e");
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "host-tab-open.json"),
      JSON.stringify(
        {
          first,
          retry,
          mismatch,
          race,
          clientOpened,
          sessionClosedAfterRace: true,
          noViewerRequired: true,
          invalidSchemesAndCredentialsRefused: true,
          outsiderRefused: true,
        },
        null,
        2,
      ),
    );
  }, 90_000);

  it("watches nine tabs past a failing reader and refuses an old two-tab close decision", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    await browserAvailable(stack);
    const sessionId = BrowserSessionIdSchema.parse(
      await startPersonBrowser(stack, { viewport: { height: 600, width: 800 } }),
    );
    for (let index = 1; index < 9; index++) {
      const opened = await runtimeBrowserCommand(stack, {
        type: "browser.tab.open",
        sessionId,
        idempotencyKey: `capacity-tab-${index}`,
      });
      expect(opened.ok).toBe(true);
    }
    const catalog = await browserInventory(stack, sessionId);
    expect(catalog.tabs).toHaveLength(9);
    const client = await tabClient(stack);
    const targets = catalog.tabs.map((tab) => tab.id);
    for (const tabId of targets) await client.activateTab(BrowserSurfaceIdSchema.parse(tabId));
    // Every tab is watched at once: a Watch is admitted to its tab, and its pictures (over the
    // media link) set no limit on how many.
    const release = targets.map((surfaceId) => client.retainBrowserWatch(sessionId, surfaceId));
    addCleanup("browser watch leases", async () => {
      for (const drop of release) drop();
    });
    await waitFor(
      async () => targets.every((id) => client.browserWatchState(sessionId, id).status === "live"),
      25_000,
      "The nine browser watches did not become live",
    );
    const owner = await stack.host.store.firstUser();
    if (!owner) throw new Error("Missing browser owner");
    // A reader whose write fails is closed on its own; every other viewer keeps watching.
    let failSurface = true;
    let writerFailures = 0;
    let failedReaderClosed = false;
    const brittle = await stack.host.browser.attach(
      owner.id,
      sessionId,
      {
        id: `failed-reader-${randomUUID()}`,
        isOpen: () => !failedReaderClosed,
        close: () => {
          failedReaderClosed = true;
        },
        send: async (data, binary) => {
          if (!binary && JSON.parse(String(data)).type === "browser.surface" && failSurface) {
            failSurface = false;
            writerFailures++;
            throw new Error("The reader disconnected while its tab's surface was sent.");
          }
        },
      },
      { authSessionId: createId("authSession"), mode: "watch", signedIn: async () => true },
    );
    addCleanup("brittle viewer", async () => brittle.close());
    await brittle.handle(
      Buffer.from(JSON.stringify({ type: "stream.subscribe", surfaceId: targets[8]! })),
      false,
    );
    await waitFor(async () => failedReaderClosed, 10_000, "The failing reader was not closed");
    expect(writerFailures).toBe(1);
    const watched = targets.map((id) => ({
      id,
      status: client.browserWatchState(sessionId, id).status,
    }));
    expect(watched.every(({ status }) => status === "live")).toBe(true);
    for (const drop of release) drop();
    let current = catalog;
    for (const surfaceId of targets.slice(2)) {
      const closed = await runtimeBrowserCommand(stack, {
        type: "browser.tab.close",
        sessionId,
        surfaceId,
        inventoryRevision: current.inventoryRevision!,
        idempotencyKey: randomUUID(),
      });
      if (!closed.ok || closed.data.type !== "browser.tab.close")
        throw new Error(JSON.stringify(closed));
      current = await browserInventory(stack, sessionId);
    }
    expect(current.tabs).toHaveLength(2);
    const displayed = current;
    const removedElsewhere = await runtimeBrowserCommand(stack, {
      type: "browser.tab.close",
      sessionId,
      surfaceId: targets[1]!,
      inventoryRevision: displayed.inventoryRevision!,
      idempotencyKey: randomUUID(),
    });
    const firstDecision = await runtimeBrowserCommand(stack, {
      type: "browser.tab.close",
      sessionId,
      surfaceId: targets[0]!,
      inventoryRevision: displayed.inventoryRevision!,
      idempotencyKey: randomUUID(),
    });
    expect(firstDecision).toMatchObject({ ok: false, error: { reason: "stale-tab-inventory" } });
    const surviving = await browserInventory(stack, sessionId);
    expect(surviving.tabs).toEqual([
      expect.objectContaining({ id: targets[0]!, availability: "ready" }),
    ]);
    const secondDecision = await runtimeBrowserCommand(stack, {
      type: "browser.tab.close",
      sessionId,
      surfaceId: targets[0]!,
      inventoryRevision: surviving.inventoryRevision!,
      idempotencyKey: randomUUID(),
    });
    expect(secondDecision).toMatchObject({ ok: true, data: { outcome: "session-closed" } });
    await writeViewReport("capacity-and-confirmation", {
      sessionId,
      watched,
      displayed,
      removedElsewhere,
      firstDecision,
      surviving,
      secondDecision,
      isolatedReaderWriteFailure: writerFailures === 1 && failedReaderClosed,
    });
  }, 120_000);

  it("finishes persisting a closed session before acknowledging its close", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    await browserAvailable(stack);
    const sessionId = BrowserSessionIdSchema.parse(
      await startPersonBrowser(stack, { viewport: { height: 700, width: 1_000 } }),
    );
    const owner = await stack.host.store.firstUser();
    if (!owner) throw new Error("The deployment has no owner");
    // The terminal write: a session that is not pooled closes through its own writer (W5).
    const close = stack.host.store.closeUnpooledBrowserSession.bind(stack.host.store);
    const persisting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const held = vi
      .spyOn(stack.host.store, "closeUnpooledBrowserSession")
      .mockImplementation(async (input) => {
        if (input.sessionId === sessionId) {
          persisting.resolve();
          await release.promise;
        }
        return close(input);
      });
    let closeCompleted = false;
    const closing = stack.host.browser.stop(owner.id, sessionId).then(() => {
      closeCompleted = true;
    });
    try {
      await persisting.promise;
      // Drain the socket-close continuations while the terminal write is held.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const before = await stack.host.store.getBrowserSessionForOwner(sessionId, owner.id);
      expect(before?.state).toBe("closing");
      expect(closeCompleted).toBe(false);
      release.resolve();
      await closing;
      const after = await stack.host.store.getBrowserSessionForOwner(sessionId, owner.id);
      expect(after?.state).toBe("closed");
      const endedMessage =
        "This tab has ended or is unavailable. Use tab_list and Browser Harness openPage(tabId).";
      await expect(
        stack.host.browser.attachCdpForAgent(
          {
            agentBindingId: `trigger:${createId("triggerOccurrence")}`,
            ownerId: owner.id,
            sessionId,
          },
          () => undefined,
        ),
      ).rejects.toThrow(endedMessage);
      await writeViewReport("closed-session-durable", {
        after: after?.state,
        before: before?.state,
        closeCompleted,
        endedMessage,
        sessionId,
      });
    } finally {
      release.resolve();
      await closing;
      held.mockRestore();
    }
  }, 60_000);

  it("keeps a terminal session when an earlier closing write finishes later", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    await browserAvailable(stack);
    const sessionId = BrowserSessionIdSchema.parse(
      await startPersonBrowser(stack, { viewport: { height: 700, width: 1_000 } }),
    );
    const owner = await stack.host.store.firstUser();
    if (!owner) throw new Error("The deployment has no owner");
    const transition = stack.host.store.transitionBrowserSession.bind(stack.host.store);
    const persisting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let held = false;
    const writes: { requested: string; persisted: string }[] = [];
    const spy = vi
      .spyOn(stack.host.store, "transitionBrowserSession")
      .mockImplementation(async (input) => {
        if (input.sessionId === sessionId && input.state === "closing" && !held) {
          held = true;
          persisting.resolve();
          await release.promise;
        }
        const result = await transition(input);
        if (input.sessionId === sessionId)
          writes.push({ requested: input.state, persisted: result.session.state });
        return result;
      });
    const closing = stack.host.browser.stop(owner.id, sessionId);
    try {
      await persisting.promise;
      killChromium(process.pid);
      await waitFor(
        async () =>
          (await stack.host.store.getBrowserSessionForOwner(sessionId, owner.id))?.state ===
          "closed",
        10_000,
      );
      const before = await stack.host.store.getBrowserSessionForOwner(sessionId, owner.id);
      release.resolve();
      await closing;
      const after = await stack.host.store.getBrowserSessionForOwner(sessionId, owner.id);
      expect(after).toEqual(before);
      expect(after?.state).toBe("closed");
      await expect(
        stack.host.browser.attachCdpForAgent(
          {
            agentBindingId: `trigger:${createId("triggerOccurrence")}`,
            ownerId: owner.id,
            sessionId,
          },
          () => undefined,
        ),
      ).rejects.toThrow(
        "This tab has ended or is unavailable. Use tab_list and Browser Harness openPage(tabId).",
      );
      await writeViewReport("closed-session-delayed-closing", { before, after, sessionId, writes });
    } finally {
      release.resolve();
      await closing.finally(() => spy.mockRestore());
    }
  }, 60_000);

  it.each(["requested", "unsolicited"] as const)(
    "reports failed terminal persistence after %s close and still cleans up",
    async (source) => {
      const browser = await startBrowser();
      addCleanup("local Browser Runtime", () => browser.close());
      const stack = await deployment(browser);
      await browserAvailable(stack);
      const sessionId = BrowserSessionIdSchema.parse(
        await startPersonBrowser(stack, { viewport: { height: 700, width: 1_000 } }),
      );
      const owner = await stack.host.store.firstUser();
      if (!owner) throw new Error("The deployment has no owner");
      const threadId = await stack.createThread({
        title: "Observe browser close",
        modelSelection: ModelSelectionSchema.parse({
          modelId: "gpt-5.6-sol",
          providerId: "openai",
          options: {},
        }),
      });
      const agent = {
        agentBindingId: `thread:${threadId}`,
        ownerId: owner.id,
        sessionId,
      };
      const consumerClosed = vi.fn();
      const attachment = await stack.host.browser.attachCdpForAgent(
        agent,
        () => undefined,
        consumerClosed,
      );
      const transition = stack.host.store.transitionBrowserSession.bind(stack.host.store);
      const close = stack.host.store.closeUnpooledBrowserSession.bind(stack.host.store);
      const failure = new Error("Injected terminal database failure");
      let attempts = 0;
      // Both terminal writes fail: a close (its own writer, W5) and a failure.
      const closeSpy = vi
        .spyOn(stack.host.store, "closeUnpooledBrowserSession")
        .mockImplementation(async (input) => {
          if (input.sessionId === sessionId) {
            attempts += 1;
            throw failure;
          }
          return close(input);
        });
      const spy = vi
        .spyOn(stack.host.store, "transitionBrowserSession")
        .mockImplementation(async (input) => {
          if (input.sessionId === sessionId && input.state === "failed") {
            attempts += 1;
            throw failure;
          }
          return transition(input);
        });
      const reported = vi.spyOn(console, "error");
      try {
        let outcome = "unsolicited";
        if (source === "requested") {
          outcome = await stack.host.browser.closeAgentSession(agent).then(
            () => "resolved",
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          );
        } else {
          killChromium(process.pid);
          await waitFor(
            () => Promise.resolve(reported.mock.calls.some((call) => call.includes(sessionId))),
            10_000,
          );
        }
        const after = await stack.host.store.getBrowserSessionForOwner(sessionId, owner.id);
        const refusal = await stack.host.browser
          .attachCdpForAgent(agent, () => undefined)
          .then(
            () => "attached",
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          );
        if (source === "requested")
          expect(outcome).toBe(
            "The browser disconnected, but Opensteer could not save its ended state. Use tab_list to select another tab.",
          );
        expect(consumerClosed).toHaveBeenCalledOnce();
        expect(attempts).toBe(1);
        expect(after?.state).toBe("closing");
        expect(refusal).toBe(
          "This tab lost its browser connection. Use tab_list and Browser Harness openPage(tabId) to reconnect.",
        );
        expect(reported.mock.calls.some((call) => call.includes(sessionId))).toBe(true);
        await writeViewReport(`closed-session-failed-${source}`, {
          attempts,
          consumerClosed: consumerClosed.mock.calls.length,
          outcome,
          refusal,
          reported: reported.mock.calls.map((call) => call.map(String)),
          sessionId,
          state: after?.state,
        });
      } finally {
        spy.mockRestore();
        closeSpy.mockRestore();
        reported.mockRestore();
        attachment.close();
        await stack.host.browser.stop(owner.id, sessionId);
      }
    },
    60_000,
  );

  it("opens a person's browser at their view's size and follows only their own view", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    const site = await sizeReportingSite();
    addCleanup("test site", () => site.close());
    await browserAvailable(stack);

    // The first page loads at the view's size; it never reflows into it.
    const startView = { height: 777, width: 1_111 };
    const sessionId = await startPersonBrowser(stack, {
      initialUrl: `${site.origin}/sized`,
      viewport: startView,
    });
    await waitFor(async () => site.seen.some((entry) => entry.at === "load"), 20_000);
    const firstLoad = site.seen.find((entry) => entry.at === "load");
    expect(firstLoad).toMatchObject(startView);
    const control = await openBrowserView(stack, sessionId, "control");
    addCleanup("control viewer", async () => control.socket.terminate());
    const surfaceId = control.activeSurfaceId;
    const viewer = recordBrowserView(control.socket);
    /** The latest facts the control viewer was sent about the page it follows. */
    const shown = () =>
      viewer.entries
        .flatMap((entry) =>
          entry.kind === "message" &&
          entry.message.type === "browser.surface" &&
          entry.message.surfaceId === surfaceId &&
          entry.message.surface
            ? [entry.message.surface]
            : [],
        )
        .at(-1);
    control.socket.send(JSON.stringify({ type: "stream.subscribe", surfaceId }));
    await waitFor(async () => shown() !== undefined, 20_000);
    const startSurface = shown()!;
    const reflowsBeforeFollow = site.seen.filter((entry) => entry.at === "resize");
    expect(reflowsBeforeFollow).toEqual([]);

    // A browser that follows the view takes the person's size, and its viewer is told of the
    // page's new geometry.
    const followed = { height: 700, width: 1_000 };
    control.socket.send(JSON.stringify({ ...followed, surfaceId, type: "viewport.follow" }));
    await waitFor(
      async () =>
        site.seen.some(
          (entry) =>
            entry.at === "resize" &&
            entry.width === followed.width &&
            entry.height === followed.height,
        ),
      10_000,
    );
    await waitFor(
      async () => (shown()?.geometryRevision ?? -1) > startSurface.geometryRevision,
      10_000,
    );
    const followedSurface = shown()!;

    // A watch is refused like any other command and sizes nothing.
    const watch = await openBrowserView(stack, sessionId, "watch");
    addCleanup("watch viewer", async () => watch.socket.terminate());
    const watchClosed = waitForBrowserClosing(watch.socket);
    watch.socket.send(
      JSON.stringify({ height: 650, surfaceId, type: "viewport.follow", width: 900 }),
    );
    const watchRefusal = await watchClosed;
    expect(watchRefusal).toEqual({ code: 4002, reason: "Watch can only follow a page." });
    await new Promise((resolve) => setTimeout(resolve, 750));
    const watchResizes = site.seen.filter(
      (entry) => entry.at === "resize" && entry.width === 900 && entry.height === 650,
    );
    expect(watchResizes).toEqual([]);
    control.socket.send(JSON.stringify({ type: "navigation.reload", surfaceId }));
    await waitFor(async () => site.seen.filter((entry) => entry.at === "load").length >= 2, 10_000);
    const reload = site.seen.filter((entry) => entry.at === "load").at(-1);
    expect(reload).toMatchObject(followed);
    expect(viewer.entries.filter((entry) => entry.kind === "binary")).toEqual([]);

    // Through the Host and Runner, a phone gets Chromium's mobile layout. A site
    // without a viewport tag uses a wider layout. A responsive site takes the
    // actual phone width, even on its first load in this tab.
    const phone = { height: 752, width: 390 };
    expect(shown()?.mobileViewport).toBe(false);
    control.socket.send(
      JSON.stringify({ ...phone, mobile: true, surfaceId, type: "viewport.follow" }),
    );
    await waitFor(
      async () =>
        shown()?.mobileViewport === true &&
        site.seen.some((entry) => entry.at === "resize" && entry.width === 980),
      10_000,
    );
    control.socket.send(
      JSON.stringify({ type: "navigation.go", surfaceId, url: `${site.origin}/responsive` }),
    );
    await waitFor(
      async () => site.seen.some((entry) => entry.at === "load" && entry.width === phone.width),
      10_000,
    );
    expect(site.seen.filter((entry) => entry.at === "load").at(-1)).toMatchObject(phone);
    expect(shown()?.mobileViewport).toBe(true);
    control.socket.send(JSON.stringify({ ...phone, surfaceId, type: "viewport.follow" }));
    await waitFor(async () => shown()?.mobileViewport === false, 10_000);

    // A tab opened into the running browser starts at its own view's size, not
    // the size the browser last followed: an unfocused view never corrects it.
    const tabView = { height: 640, width: 1_180 };
    const loads = () => site.seen.filter((entry) => entry.at === "load");
    const loadsBeforeTab = loads().length;
    const opened = await runtimeBrowserCommand(stack, {
      type: "browser.tab.open",
      sessionId,
      url: `${site.origin}/sized`,
      viewport: tabView,
      idempotencyKey: randomUUID(),
    });
    expect(opened).toMatchObject({ ok: true, data: { browserStarted: false } });
    await waitFor(async () => loads().length > loadsBeforeTab, 10_000);
    const tabLoad = loads().at(-1);
    expect(tabLoad).toMatchObject(tabView);

    await writeViewReport("relayed-chromium", {
      startView,
      firstLoad,
      startSurface,
      reflowsBeforeFollow,
      followed: { requested: followed, surface: followedSurface },
      watchRefusal,
      watchResizes,
      afterWatch: { reload },
      openedTab: { requested: tabView, load: tabLoad },
      pageSizeLog: site.seen,
    });
  }, 120_000);

  it.each([
    ["no saved preview", { width: 1024, height: 768 }, { width: 512, height: 384 }],
    ["missing file", { width: 390, height: 780 }, { width: 320, height: 640 }],
    ["Guest", { width: 390, height: 780 }, { width: 320, height: 640 }],
  ] as const)(
    "fills a missing thumbnail without a viewer or reflow (%s)",
    async (reason, viewport, expected) => {
      const browser = await startBrowser();
      addCleanup("local Browser Runtime", () => browser.close());
      const stack = await deployment(browser);
      const site = await sizeReportingSite();
      addCleanup("test site", () => site.close());
      await browserAvailable(stack);
      const identity =
        reason === "Guest"
          ? { guest: true as const }
          : { profileId: BrowserProfileIdSchema.parse(await createProfile(stack)) };
      const client = await tabClient(stack);
      const url = `${site.origin}/responsive`;
      const { tabId } = await client.openTab({ kind: "page", ...identity, viewport, url });
      const tab = () => client.getSnapshot().tabs.get(tabId);
      await waitFor(async () => tab()?.title === "Sized page" && !tab()?.loading, 15_000);
      expect(tab()?.preview).toBeFalsy();
      const headers = { cookie: stack.sessionCookie, origin: stack.hostOrigin.origin };
      const previewUrl = () => client.tabPreviewSource(tabId, tab()!.preview!)!.uri;
      if (reason === "missing file") {
        // A restored catalog can still point at bytes that did not survive on this Host.
        const owner = await browserFixtureOwner(stack);
        const store = new TabStore(stack.host.store.database);
        const missing = { ref: "lost", width: 512, height: 384 };
        const row = (await store.get(owner.id, TabIdSchema.parse(tabId)))!;
        await store.setPreview(owner.id, row.id, {
          ...missing,
          generation: row.generation,
          page: { sessionId: row.pageBinding!.sessionId, url },
        });
        await waitFor(async () => tab()?.preview?.ref === missing.ref, 10_000);
        expect((await fetch(previewUrl(), { headers })).status).toBe(404);
      }
      const picture = await client.readBrowserTabStill(tabId);
      expect(picture.still).toMatchObject(expected);
      if (reason === "Guest") {
        const owner = await browserFixtureOwner(stack);
        const store = new TabStore(stack.host.store.database);
        const row = await store.get(owner.id, TabIdSchema.parse(tabId));
        expect(row).toMatchObject({ profileId: null, previewRef: null });
        expect(tab()?.preview).toBeFalsy();
      } else {
        await waitFor(async () => !!tab()?.preview && tab()?.preview?.ref !== "lost", 10_000);
        expect(tab()?.preview).toMatchObject(expected);
        expect((await fetch(previewUrl(), { headers })).status).toBe(200);
      }
      expect(await client.readBrowserTabStill(tabId, picture.still!.revision)).toEqual({
        still: null,
        unchanged: true,
      });
      expect(site.seen).toEqual([{ at: "load", ...viewport }]);
    },
    120_000,
  );

  it("opens at phone width and serves a portrait card after the viewer leaves the stream", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    const site = await sizeReportingSite();
    addCleanup("test site", () => site.close());
    await browserAvailable(stack);
    const profileId = BrowserProfileIdSchema.parse(await createProfile(stack));
    const client = await tabClient(stack);
    const viewport = { width: 390, height: 752 };
    const { tabId } = await client.openTab(
      { kind: "page", profileId, viewport, url: `${site.origin}/responsive` },
      { typed: true },
    );
    const activated = await client.activateTab(tabId);
    if (activated.kind !== "page") throw new Error("Expected a browser tab");
    const { sessionId } = activated;
    const surfaceId = BrowserSurfaceIdSchema.parse(tabId);
    const release = client.retainBrowserViewer(sessionId, tabId, { selected: true });
    addCleanup("phone viewer", async () => release());
    const surface = () => client.browserViewerSurface(sessionId, tabId);
    await waitFor(async () => surface()?.mobileViewport === false, 20_000);
    await waitFor(async () => site.seen.some((entry) => entry.at === "load"), 20_000);
    expect(site.seen.find((entry) => entry.at === "load")).toMatchObject(viewport);
    client.sendBrowserCommand(sessionId, {
      type: "viewport.follow",
      surfaceId,
      ...viewport,
      mobile: true,
    });
    await waitFor(async () => surface()?.mobileViewport === true, 10_000);

    const headers = { cookie: stack.sessionCookie, origin: stack.hostOrigin.origin };
    const media = new WebSocket(client.mediaWebSocketUrl(), { headers });
    addCleanup("phone media", async () => media.terminate());
    await once(media, "open", { signal: AbortSignal.timeout(10_000) });
    const pictures: { width: number; height: number }[] = [];
    media.on("message", (raw) => {
      const bytes = rawDataBuffer(raw);
      if (peekMediaRecord(bytes).type !== MediaRecordType.FRAME) return;
      const frame = readFrameHeader(bytes);
      pictures.push({ width: frame.width, height: frame.height });
      media.send(encodeAckRecord(frame.stream, frame.epoch, frame.sequence));
    });
    media.send(
      encodeControlRecord({
        type: MediaRecordType.SUBSCRIBE,
        stream: 0,
        body: {
          requestId: randomUUID(),
          target: { kind: "browser", sessionId, surfaceId },
          mode: "control",
          maxLongSide: 1920,
          viewLongSide: viewport.height,
        },
      }),
    );
    await waitFor(async () => pictures.length > 0, 20_000, "The viewer never received a frame");
    expect(pictures[0]).toEqual(viewport);
    media.close();
    await once(media, "close", { signal: AbortSignal.timeout(10_000) });
    release();
    const preview = () => client.getSnapshot().tabs.get(tabId)?.preview;
    await waitFor(async () => !!preview(), 15_000, "The tab never received a persisted preview");
    const source = client.tabPreviewSource(tabId, preview()!)!;
    expect(source).toMatchObject({ width: 332, height: 640 });
    const image = await fetch(source.uri, { headers });
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/webp");
    const bytes = Buffer.from(await image.arrayBuffer());
    expect(bytes.toString("ascii", 8, 12)).toBe("WEBP");
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 332, height: 640 });
    // The grid clips its own card. The transition needs the whole viewport, including the foot.
    const pixel = (y: number) => (y * info.width + Math.floor(info.width / 2)) * info.channels;
    expect(data[pixel(48)]! - data[pixel(48) + 1]!).toBeGreaterThan(100);
    expect(data[pixel(380) + 1]! - data[pixel(380) + 2]!).toBeGreaterThan(100);
    expect(data[pixel(610) + 2]! - data[pixel(610)]!).toBeGreaterThan(100);
  }, 120_000);

  it("keeps the session when a popup asks before it draws, and shows a waiting tab's dialog again", async () => {
    const browser = await startBrowser();
    addCleanup("local Browser Runtime", () => browser.close());
    const stack = await deployment(browser);
    const site = await popupDialogSite();
    addCleanup("test site", () => site.close());
    await browserAvailable(stack);
    const view = { height: 700, width: 1_000 };
    const sessionId = await startPersonBrowser(stack, {
      initialUrl: `${site.origin}/opener`,
      viewport: view,
    });
    const control = await openBrowserView(stack, sessionId, "control");
    addCleanup("control viewer", async () => control.socket.terminate());
    const opener = control.activeSurfaceId;
    const viewer = recordBrowserView(control.socket);
    control.socket.send(JSON.stringify({ type: "stream.subscribe", surfaceId: opener }));
    await waitFor(async () => site.seen.includes("opener-load"), 20_000);
    /** The facts that make this page the one the viewer follows. */
    const surfaceOf = (surfaceId: string) => (entry: ViewerEntry) =>
      entry.kind === "message" &&
      entry.message.type === "browser.surface" &&
      entry.message.surface?.id === surfaceId;
    const isCleared = (entry: ViewerEntry) =>
      entry.kind === "message" &&
      entry.message.type === "browser.dialog.changed" &&
      entry.message.dialog === null;
    const journeys = [];
    for (const kind of ["confirm", "alert"] as const) {
      await waitFor(async () => viewer.entries.some(surfaceOf(opener)), 10_000);
      // The person clicks the page's button; it opens a popup whose first script asks before
      // the popup draws anything.
      const from = viewer.entries.length;
      for (const action of ["down", "up"] as const) {
        control.socket.send(
          JSON.stringify({
            action,
            button: "left",
            clickCount: 1,
            surfaceId: opener,
            type: "input.pointer",
            viewportHeight: view.height,
            viewportWidth: view.width,
            x: 0.5,
            y: 0.5,
          }),
        );
      }
      let openedPopup: string | undefined;
      await waitFor(async () => {
        openedPopup = (await browserInventory(stack, sessionId)).tabs.find(
          (surface) => surface.openerId != null && surface.id !== opener,
        )?.id;
        return openedPopup !== undefined;
      }, 10_000);
      expect(control.activeSurfaceId).toBe(opener);
      control.socket.send(JSON.stringify({ type: "stream.subscribe", surfaceId: openedPopup }));
      const since = () => viewer.entries.slice(from);
      const shownAt = () =>
        since().findIndex(
          (entry) =>
            entry.kind === "message" &&
            entry.message.type === "browser.dialog.changed" &&
            entry.message.dialog !== null &&
            entry.message.dialog.surfaceId !== opener,
        );
      await waitFor(async () => shownAt() !== -1, 10_000);
      const shown = since()[shownAt()];
      const dialog =
        shown?.kind === "message" && shown.message.type === "browser.dialog.changed"
          ? shown.message.dialog
          : null;
      if (!dialog) throw new Error("The popup's dialog was not shown.");
      const popup = dialog.surfaceId;
      const namedAt = since().findIndex(surfaceOf(popup));
      const order = since()
        .slice(0, shownAt() + 1)
        .map((entry) => describeViewerEntry(entry, { [opener]: "opener", [popup]: "popup" }));

      // They answer the dialog they see, by its id; the popup then draws.
      const answeredFrom = viewer.entries.length;
      control.socket.send(
        JSON.stringify({
          accept: true,
          dialogId: dialog.id,
          surfaceId: popup,
          type: "dialog.respond",
        }),
      );
      await waitFor(
        async () => site.seen.some((at) => at.startsWith(`popup-answered:${kind}`)),
        10_000,
      );
      await waitFor(async () => viewer.entries.slice(answeredFrom).some(isCleared), 10_000);

      // Closing the popup returns them to the opener, which is as it was.
      const closedFrom = viewer.entries.length;
      const closed = await runtimeBrowserCommand(stack, {
        type: "browser.tab.close",
        sessionId,
        surfaceId: popup,
        inventoryRevision: (await browserInventory(stack, sessionId)).inventoryRevision,
        idempotencyKey: randomUUID(),
      });
      expect(closed, JSON.stringify(closed)).toMatchObject({ ok: true });
      control.socket.send(JSON.stringify({ surfaceId: opener, type: "stream.subscribe" }));
      await waitFor(async () => viewer.entries.slice(closedFrom).some(surfaceOf(opener)), 10_000);
      const surfacesAfterClose = (await browserInventory(stack, sessionId)).tabs.map((surface) => ({
        id: surface.id,
      }));
      journeys.push({
        kind,
        dialog,
        order,
        namedBeforeShown: namedAt !== -1 && namedAt < shownAt(),
        answeredInPage: site.seen.filter((at) => at.startsWith(`popup-answered:${kind}`)),
        openerAfterClose: surfacesAfterClose,
      });
    }

    // A tab whose dialog waits cannot draw. Turning back to it shows its dialog again, with the
    // facts that make it the tab shown.
    const isDialogOn = (surfaceId: string) => (entry: ViewerEntry) =>
      entry.kind === "message" &&
      entry.message.type === "browser.dialog.changed" &&
      entry.message.dialog?.surfaceId === surfaceId;
    const shownTab = (from: number) =>
      viewer.entries
        .slice(from)
        .flatMap((entry) =>
          entry.kind === "message" &&
          entry.message.type === "browser.surface" &&
          entry.message.surface
            ? [entry.message.surface.id]
            : [],
        )
        .at(-1);
    const openedFrom = viewer.entries.length;
    const existingTabs = new Set(
      (await browserInventory(stack, sessionId)).tabs.map((tab) => tab.id),
    );
    control.socket.send(
      JSON.stringify({ type: "surface.open", url: `${site.origin}/asks`, viewport: view }),
    );
    let askingId: string | undefined;
    await waitFor(async () => {
      askingId = (await browserInventory(stack, sessionId)).tabs.find(
        (tab) => !existingTabs.has(tab.id),
      )?.id;
      return askingId !== undefined;
    }, 10_000);
    control.socket.send(JSON.stringify({ type: "stream.subscribe", surfaceId: askingId }));
    await waitFor(
      async () =>
        shownTab(openedFrom) !== undefined &&
        shownTab(openedFrom) !== opener &&
        site.seen.includes("asks-load"),
      10_000,
    ).catch(async (error: unknown) => {
      const directory =
        process.env.OPENSTEER_BROWSER_FOLLOW_E2E_ARTIFACT_DIR ??
        path.join(tmpdir(), "opensteer-browser-follow-e2e");
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, "surface-open-failure.json"),
        JSON.stringify(
          {
            closed: viewer.closed(),
            seen: site.seen,
            entries: viewer.entries,
            tabs: (await browserInventory(stack)).tabs,
          },
          null,
          2,
        ),
      );
      throw error;
    });
    const asking = shownTab(openedFrom)!;
    const askFrom = viewer.entries.length;
    for (const action of ["down", "up"] as const) {
      control.socket.send(
        JSON.stringify({
          action,
          button: "left",
          clickCount: 1,
          surfaceId: asking,
          type: "input.pointer",
          viewportHeight: view.height,
          viewportWidth: view.width,
          x: 0.5,
          y: 0.5,
        }),
      );
    }
    await waitFor(async () => viewer.entries.slice(askFrom).some(isDialogOn(asking)), 10_000);
    const askedEntry = viewer.entries.slice(askFrom).find(isDialogOn(asking));
    const waitingDialog =
      askedEntry?.kind === "message" && askedEntry.message.type === "browser.dialog.changed"
        ? askedEntry.message.dialog
        : null;
    if (!waitingDialog) throw new Error("The tab's dialog was not shown.");
    const awayFrom = viewer.entries.length;
    control.socket.send(JSON.stringify({ surfaceId: opener, type: "stream.subscribe" }));
    await waitFor(async () => viewer.entries.slice(awayFrom).some(surfaceOf(opener)), 10_000);
    const returnFrom = viewer.entries.length;
    control.socket.send(JSON.stringify({ surfaceId: asking, type: "stream.subscribe" }));
    await vi.waitFor(
      () =>
        expect(
          viewer.entries.slice(returnFrom).some(isDialogOn(asking)),
          "The held tab did not show its dialog again while it waited.",
        ).toBe(true),
      { timeout: 10_000 },
    );
    const back = viewer.entries.slice(returnFrom);
    const listAt = back.findIndex(surfaceOf(asking));
    const reshownAt = back.findIndex(isDialogOn(asking));
    const reshown = back[reshownAt];
    const pageAnsweredBeforeReturn = site.seen.some((at) => at.startsWith("asked:"));
    const answerFrom = viewer.entries.length;
    control.socket.send(
      JSON.stringify({
        accept: true,
        dialogId: waitingDialog.id,
        surfaceId: asking,
        type: "dialog.respond",
      }),
    );
    await waitFor(async () => site.seen.includes("asked:true"), 10_000);
    await waitFor(async () => viewer.entries.slice(answerFrom).some(isCleared), 10_000);
    const waitingTab = {
      dialog: waitingDialog,
      order: back
        .slice(0, Math.max(reshownAt, listAt) + 1)
        .map((entry) =>
          describeViewerEntry(entry, { [opener]: "opener", [asking]: "waiting tab" }),
        ),
      named: listAt !== -1,
      reshownDialog:
        reshown?.kind === "message" && reshown.message.type === "browser.dialog.changed"
          ? reshown.message.dialog
          : null,
      pageAnsweredBeforeReturn,
    };
    const owner = await browserFixtureOwner(stack);
    const sessionState = (
      await stack.host.store.getBrowserSessionForOwner(
        BrowserSessionIdSchema.parse(sessionId),
        owner.id,
      )
    )?.state;
    const outcome = {
      view,
      journeys,
      waitingTab,
      viewerClosed: viewer.closed(),
      sessionState,
      pageLog: site.seen,
    };
    await writeViewReport("popup-first-script-dialog", outcome);
    expect(
      viewer.entries.filter(
        (entry) =>
          entry.kind === "binary" ||
          (entry.kind === "message" && entry.message.type === "browser.error"),
      ),
    ).toEqual([]);
    for (const journey of journeys) {
      expect(journey.dialog, journey.kind).toMatchObject({
        message: "Immediate popup",
        type: journey.kind,
      });
      expect(journey.namedBeforeShown, JSON.stringify(journey.order)).toBe(true);
      expect(journey.answeredInPage).toEqual([
        `popup-answered:${journey.kind}:${journey.kind === "confirm" ? "true" : "undefined"}`,
      ]);
      expect(journey.openerAfterClose).toEqual([{ id: opener }]);
    }
    expect(waitingTab.named, JSON.stringify(waitingTab.order)).toBe(true);
    expect(waitingTab.reshownDialog).toEqual(waitingDialog);
    expect(waitingTab.pageAnsweredBeforeReturn).toBe(false);
    expect(outcome.viewerClosed).toBeNull();
    expect(outcome.sessionState).toBe("ready");
  }, 120_000);

  it("keeps current browser computers connected while forwarding viewer commands", async () => {
    const startView = { height: 777, width: 1_111 };
    const journey = async () => {
      const stack = await deployment(undefined);
      const enrollmentToken = await enrollBrowserComputer(stack, "Browser computer");
      const releasedDialog = {
        message: "Continue?",
        surfaceId: "page-integration",
        type: "confirm",
      };
      const runtime = await startBrowserRuntime(Number(stack.hostOrigin.port), enrollmentToken, {
        agentReady: true,
        initialDialog: { ...releasedDialog, id: randomUUID() },
      });
      addCleanup("protocol runtime", () => runtime.close());
      const forwarded: Record<string, unknown>[] = [];
      void (async () => {
        for (;;) {
          const command = await runtime.nextCommand();
          if (command.type !== "cdp.command") {
            // What is forwarded, without the identity, sequence and generation the Host stamps on
            // every viewer command.
            const {
              producerId: _producerId,
              inputGeneration: _inputGeneration,
              inputSequence: _inputSequence,
              ...viewerCommand
            } = command;
            forwarded.push(viewerCommand);
            continue;
          }
          const method = (command.command as { method?: string } | undefined)?.method;
          runtime.sendServer({
            requestId: command.requestId,
            result:
              method === "Target.getTargets"
                ? { targetInfos: [{ targetId: "target-integration", type: "page" }] }
                : method === "Target.attachToTarget"
                  ? { sessionId: "cdp-integration" }
                  : {},
            type: "cdp.result",
          });
        }
      })();
      await browserAvailable(stack);
      const sessionId = await startPersonBrowser(stack, {
        placement: { kind: "runner", runnerId: runtime.runnerId },
        viewport: startView,
      });
      const ticketViewport = runtime.lastClaims()?.viewport ?? null;
      const control = await openBrowserView(stack, sessionId, "control");
      addCleanup("control viewer", async () => control.socket.terminate());
      const surfaceId = control.activeSurfaceId;
      expect(control.snapshot.dialog).toBeNull();
      const held = nextJson(control.socket, "browser.dialog.changed");
      control.socket.send(JSON.stringify({ type: "stream.subscribe", surfaceId }));
      const heldMessage = BrowserServerMessageSchema.parse(await held);
      if (heldMessage.type !== "browser.dialog.changed") throw new Error("Expected held dialog");
      const snapshotDialog = heldMessage.dialog;
      expect(snapshotDialog).toMatchObject(releasedDialog);
      expect(snapshotDialog?.id).toMatch(/^[0-9a-f-]{36}$/);
      const late = await openBrowserView(stack, sessionId, "control");
      addCleanup("late viewer", async () => late.socket.terminate());
      expect(late.snapshot.dialog).toBeNull();
      const lateHeld = nextJson(late.socket, "browser.dialog.changed");
      late.socket.send(JSON.stringify({ type: "stream.subscribe", surfaceId }));
      expect(BrowserServerMessageSchema.parse(await lateHeld)).toMatchObject({
        dialog: snapshotDialog,
      });

      control.socket.send(
        JSON.stringify({ height: 700, surfaceId, type: "viewport.follow", width: 1_000 }),
      );
      control.socket.send(
        JSON.stringify({ type: "surface.open", url: "https://example.com/", viewport: startView }),
      );
      control.socket.send(
        JSON.stringify({ height: 650, surfaceId, type: "viewport.set", width: 900 }),
      );

      const changed = nextJson(control.socket, "browser.dialog.changed");
      runtime.sendServer({
        dialog: { ...releasedDialog, id: randomUUID() },
        type: "browser.dialog.changed",
      });
      const dialogEvent = BrowserServerMessageSchema.parse(await changed);
      if (dialogEvent.type !== "browser.dialog.changed" || !dialogEvent.dialog) {
        throw new Error("The browser sent no active dialog.");
      }
      const dialogId = dialogEvent.dialog.id;
      expect(dialogId).not.toBe(snapshotDialog?.id);
      control.socket.send(
        JSON.stringify({ accept: true, dialogId, surfaceId, type: "dialog.respond" }),
      );
      control.socket.send(JSON.stringify({ type: "navigation.reload", surfaceId }));
      await vi.waitFor(
        () => expect(forwarded).toContainEqual({ type: "navigation.reload", surfaceId }),
        {
          timeout: 10_000,
        },
      );
      expect(runtime.protocolErrors()).toEqual([]);
      expect(runtime.streamOpen()).toBe(true);
      expect(control.socket.readyState).toBe(WebSocket.OPEN);
      const owner = await browserFixtureOwner(stack);
      expect(
        (
          await stack.host.store.getBrowserSessionForOwner(
            BrowserSessionIdSchema.parse(sessionId),
            owner.id,
          )
        )?.state,
      ).toBe("ready");
      return {
        browserModule: runtime.browserModule(),
        dialogId,
        forwarded,
        protocolErrors: runtime.protocolErrors(),
        receivedCommands: runtime.receivedCommands(),
        snapshotDialog,
        streamOpen: runtime.streamOpen(),
        ticketViewport,
      };
    };
    const current = await journey();
    expect(current.browserModule).toEqual({
      wireVersion: 2,
      localProfileStorage: {
        storageInstanceId: "20000000-0000-4000-8000-000000000001",
        engine: "chromium",
      },
      runtimeId: "browser-runtime-integration",
      cdpBoundary: 1,
      sharedControl: 1,
    });
    expect(current.ticketViewport).toEqual(startView);
    expect(current.forwarded).toEqual([
      { type: "stream.subscribe", surfaceId: "page-integration" },
      { height: 700, surfaceId: "page-integration", type: "viewport.follow", width: 1_000 },
      { type: "surface.open", url: "https://example.com/", viewport: startView },
      { height: 650, surfaceId: "page-integration", type: "viewport.set", width: 900 },
      {
        accept: true,
        dialogId: current.dialogId,
        surfaceId: "page-integration",
        type: "dialog.respond",
      },
      { type: "navigation.reload", surfaceId: "page-integration" },
    ]);
    await writeViewReport("current-runtime", { startView, current });
  }, 120_000);

  it("requires dialog ids from a computer advertising shared control", async () => {
    const stack = await deployment(undefined);
    const enrollmentToken = await enrollBrowserComputer(stack, "Malformed current browser");
    const runtime = await startBrowserRuntime(Number(stack.hostOrigin.port), enrollmentToken, {
      agentReady: true,
      initialDialog: { message: "Continue?", surfaceId: "page-integration", type: "confirm" },
    });
    addCleanup("protocol runtime", () => runtime.close());
    await browserAvailable(stack);
    await expect(
      startPersonBrowser(stack, {
        placement: { kind: "runner", runnerId: runtime.runnerId },
        viewport: { height: 777, width: 1_111 },
      }),
    ).rejects.toThrow();
    expect(runtime.streamOpen()).toBe(true);
    await writeViewReport("current-runtime-requires-dialog-id", { refused: true });
  }, 60_000);
});
