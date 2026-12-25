import { WebSocketServer } from "ws";
import { EventEmitter, once } from "node:events";
import type WebSocket from "ws";
import { it, expect, vi } from "vitest";
import { hostedFixture, page } from "./hosted-browser.test-support.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { HostedCdp } from "./hosted-cdp.js";
import { createId } from "@opensteer/core";
import {
  acquireDeploymentAuthorityLease,
  subscribeDatabaseChannel,
  TriggerStore,
  type DatabaseChannelCallbacks,
  type DatabaseChannelSubscription,
} from "@opensteer/database";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import { describeStore } from "@opensteer/database/test-support/store";
import { HostedCatalog } from "./hosted-catalog.js";
import { sql } from "kysely";
import { BrowserService } from "./browser-service.js";
import { HostedAccount, HostedHome } from "./hosted-home.js";

it("reconciles a popup from two agents and a frame once, rejecting stale documents and old targets", async () => {
  const f = await hostedFixture();
  try {
    const { catalog } = f;
    const tabs = [page("main"), { ...page("popup"), openerId: "main" }];
    const agent = tabs.map((t) => ({ ...t, targetId: t.id + "-old" }));
    await Promise.all([
      catalog.hint({ ...f.empty, tabs }),
      catalog.targets(agent),
      catalog.targets(agent),
    ]);
    expect((await f.rows()).map((r) => r.id).sort()).toEqual([f.id("main"), f.id("popup")]);
    expect(await catalog.target(f.id("popup"), "doc")).toBe("popup-old");
    await catalog.targets(agent.map((t) => ({ ...t, targetId: t.id + "-new" })));
    expect(await catalog.target(f.id("popup"), "doc")).toBe("popup-new");
    await catalog.hint({ ...f.empty, tabs: [{ ...tabs[1]!, documentId: "second" }] });
    await expect(catalog.target(f.id("popup"), "doc")).rejects.toThrow();
  } finally {
    await f.close();
  }
});
it("narrows before granting, checks revocation on send and never replays after a loss", async () => {
  const allowed = vi.fn(async () => {}),
    grant = vi.fn(
      async () => "wss://r.h.browsers.example/source/slot-1/api/debug/cdpsocket?door=example",
    );
  const sent: string[] = [];
  const socket = () => new FakeSocket(sent);
  let live = socket();
  const cdp = new HostedCdp({
    grant,
    authorize: allowed,
    connect: () => (live = socket()) as unknown as WebSocket,
    onEvent: () => {},
    targets: async () => {},
  });
  try {
    allowed.mockRejectedValueOnce(new Error("wrong profile"));
    await expect(cdp.request({ method: "Target.getTargets" })).rejects.toThrow("wrong profile");
    expect(grant).not.toHaveBeenCalled();
    const pending = cdp.request({
      method: "Target.createTarget",
      parameters: { url: "about:blank" },
    });
    await vi.waitFor(() => expect(sent).toContain("Target.createTarget"));
    live.close();
    await expect(pending).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    await cdp.request({ method: "Opensteer.downloads" });
    expect(grant).toHaveBeenCalledTimes(2);
    expect(sent.filter((s) => s === "Target.createTarget")).toHaveLength(1);
    allowed.mockRejectedValue(new Error("revoked"));
    await expect(cdp.request({ method: "Opensteer.stageFile" })).rejects.toThrow("revoked");
    expect(sent).not.toContain("Opensteer.stageFile");
  } finally {
    cdp.close();
  }
});
class FakeSocket extends EventEmitter {
  readyState = 1;
  readonly sent: string[];
  constructor(sent: string[]) {
    super();
    this.sent = sent;
  }
  bufferedAmount = 0;
  terminate() {
    this.readyState = 3;
  }
  close() {
    this.terminate();
    this.emit("close");
  }
  send(data: string) {
    const { id, method } = JSON.parse(data);
    this.sent.push(method);
    if (method !== "Target.createTarget")
      queueMicrotask(() =>
        this.emit(
          "message",
          JSON.stringify({
            id,
            result: method === "Opensteer.downloads" ? { files: [] } : { tabs: [] },
          }),
        ),
      );
  }
}

class AgentSocket extends EventEmitter {
  documentId = "doc";
  children: { id: string; openerId: string }[] = [];
  readyState = 1;
  bufferedAmount = 0;
  readonly calls: { method: string; params?: Record<string, unknown> }[] = [];
  terminate() {
    this.readyState = 3;
  }
  lose() {
    this.terminate();
    this.emit("close");
  }
  send(data: string) {
    const { id, method, params } = JSON.parse(data);
    this.calls.push({ method, params });
    const tabs = ["root", "other", "private", "sheet", ...this.children.map((t) => t.id)].map(
      (id) => ({
        ...page(id),
        documentId: this.documentId,
        ...(id === "sheet" ? { popup: true, openerId: "root" } : {}),
        ...this.children.find((child) => child.id === id),
        targetId: id + "-target",
        contextId: id === "private" ? "isolated" : "",
      }),
    );
    const result: unknown =
      method === "Opensteer.tabs"
        ? { tabs }
        : method === "Target.getTargets"
          ? {
              targetInfos: tabs.map((t) => ({
                targetId: t.targetId,
                title: t.title,
                type: "page",
                url: t.url,
                attached: false,
                browserContextId: t.contextId,
              })),
            }
          : method === "Target.createBrowserContext"
            ? { browserContextId: "isolated" }
            : method === "Target.getBrowserContexts"
              ? { browserContextIds: ["isolated", "different-agent"] }
              : method === "Target.createTarget"
                ? { targetId: "private-target" }
                : method === "Target.attachToTarget"
                  ? { sessionId: "physical" }
                  : method === "Opensteer.stageFile"
                    ? { path: "/stage/item" }
                    : method === "Opensteer.downloads"
                      ? {
                          files: [
                            { id: "item", tabId: "root", size: 1, done: true },
                            { id: "hidden", tabId: "other" },
                            { id: "watch", tabId: "private" },
                            { id: "orphan", tabId: null },
                          ],
                        }
                      : method === "Opensteer.readDownload"
                        ? { data: "YQ==", eof: true }
                        : {};
    queueMicrotask(() => this.emit("message", JSON.stringify({ id, result })));
  }
}

it.each(["Target.createTarget", "Target.closeTarget"])(
  "keeps %s uncertain if the socket closes before the tab list confirms it",
  async (method) => {
    const f = await hostedFixture();
    const live = new AgentSocket();
    const send = live.send.bind(live);
    live.send = (frame) => {
      const request = JSON.parse(frame);
      if (request.method !== method) return send(frame);
      const result = method === "Target.createTarget" ? { targetId: "new" } : { success: true };
      queueMicrotask(() => {
        live.emit("message", JSON.stringify({ id: request.id, result }));
        live.lose();
      });
    };
    const cdp = new HostedCdp({
      grant: async () => "ws://127.0.0.1/",
      authorize: async () => {},
      connect: () => live as unknown as WebSocket,
      onEvent: () => {},
      catalog: f.catalog,
      targets: f.catalog.targets.bind(f.catalog),
    });
    try {
      const result =
        method === "Target.createTarget" ? cdp.create("about:blank") : cdp.closeTab(f.id("root"));
      await expect(result).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    } finally {
      cdp.close();
      await f.close();
    }
  },
);

it("confirms an unfamiliar frame document on the attached guest and accepts a real navigation", async () => {
  const f = await hostedFixture();
  const live = new AgentSocket();
  const cdp = new HostedCdp({
    grant: async () => "test",
    authorize: async () => {},
    connect: () => live as unknown as WebSocket,
    onEvent: () => {},
    catalog: f.catalog,
    targets: f.catalog.targets.bind(f.catalog),
  });
  try {
    await cdp.request({ method: "Target.getTargets" });
    const id = f.id("root");
    const pageAt = (documentId: string) =>
      f.catalog.hint({ ...f.empty, tabs: [{ ...page("root"), documentId, title: documentId }] });
    expect((await pageAt("unseen")).tabIds).not.toContain(id);
    expect(await f.catalog.target(id, "doc")).toBe("root-target");
    live.documentId = "next";
    expect((await pageAt("next")).tabIds).toContain(id);
    expect(await f.catalog.target(id, "next")).toBe("root-target");
    cdp.close();
    expect((await pageAt("doc")).tabIds).not.toContain(id);
    expect((await pageAt("after")).tabIds).toContain(id);
  } finally {
    cdp.close();
    await f.close();
  }
});

it("retains sheet targets for the agent without projecting them into the person's catalog", async () => {
  const f = await hostedFixture();
  const live = new AgentSocket();
  const cdp = new HostedCdp({
    grant: async () => "test",
    authorize: async () => {},
    connect: () => live as unknown as WebSocket,
    onEvent: () => {},
    catalog: f.catalog,
    targets: f.catalog.targets.bind(f.catalog),
  });
  try {
    const { targetInfos } = (await cdp.request({ method: "Target.getTargets" })) as {
      targetInfos: { targetId: string }[];
    };
    expect(targetInfos.map((t) => t.targetId)).toContain("sheet-target");
    expect(await f.order()).toEqual([f.id("root"), f.id("other")]);
  } finally {
    cdp.close();
    await f.close();
  }
});

it.each(["script", "standard"])(
  "claims only new guest descendants of a %s seed, in either strip order",
  async (kind) => {
    const f = await hostedFixture();
    const live = new AgentSocket();
    const root = f.id("root");
    const cdp = new HostedCdp({
      grant: async () => "test",
      authorize: async () => {},
      connect: () => live as unknown as WebSocket,
      onEvent: () => {},
      connection: true,
      ...(kind === "script" ? { script: root } : { standard: true, seed: root }),
      catalog: f.catalog,
      targets: f.catalog.targets.bind(f.catalog),
    });
    const targets = async () => {
      const { targetInfos } = (await cdp.request({ method: "Target.getTargets" })) as {
        targetInfos: { targetId: string }[];
      };
      return targetInfos.map((info) => info.targetId).sort();
    };
    try {
      expect(await targets()).toEqual(["root-target"]);
      live.children = [
        { id: "grandchild", openerId: "child" },
        { id: "child", openerId: "root" },
        { id: "unrelated", openerId: "other" },
      ];
      // A target notice prompts a refresh. Only the guest's tab records name the opener.
      live.emit(
        "message",
        JSON.stringify({
          method: "Target.targetCreated",
          params: {
            targetInfo: { type: "page", targetId: "unrelated-target", openerId: "root-target" },
          },
        }),
      );
      await cdp.request({ method: "Opensteer.resumeTab", parameters: { surfaceId: root } });
      expect(await targets()).toEqual(["child-target", "grandchild-target", "root-target"]);
      await expect(
        cdp.request({
          method: "Target.attachToTarget",
          parameters: { targetId: "unrelated-target", flatten: true },
        }),
      ).rejects.toThrow();
    } finally {
      cdp.close();
      await f.close();
    }
  },
);

it("keeps a connected script on its seed, filters isolated contexts, and passes only browser file methods through", async () => {
  const f = await hostedFixture();
  const { catalog } = f;
  const live = new AgentSocket();
  const cdp = new HostedCdp({
    grant: async () => "test",
    authorize: async () => {},
    connect: () => live as unknown as WebSocket,
    onEvent: () => {},
    connection: true,
    script: f.id("root"),
    catalog,
    targets: catalog.targets.bind(catalog),
  });
  try {
    const { targetInfos } = (await cdp.request({ method: "Target.getTargets" })) as {
      targetInfos: unknown[];
    };
    expect(targetInfos).toHaveLength(1);
    expect(await f.order()).toEqual([f.id("root"), f.id("other")]);
    await expect(
      cdp.request({
        method: "Target.attachToTarget",
        parameters: { targetId: "other-target", flatten: true },
      }),
    ).rejects.toThrow();
    await expect(
      cdp.request({ method: "Opensteer.resumeTab", parameters: { surfaceId: f.id("other") } }),
    ).rejects.toThrow();
    expect(
      await cdp.request({
        method: "Opensteer.resumeTab",
        parameters: { surfaceId: f.id("root"), documentId: "doc" },
      }),
    ).toMatchObject({
      surfaceId: f.id("root"),
      documentId: "doc",
      targetId: "root-target",
      reloaded: false,
    });
    const { sessionId } = (await cdp.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "root-target", flatten: true },
    })) as { sessionId: string };
    expect(sessionId).not.toBe("physical");
    await expect(
      cdp.request({
        method: "Input.dispatchKeyEvent",
        parameters: { type: "rawKeyDown", key: "v", modifiers: 4, commands: ["paste"] },
        sessionId,
      }),
    ).rejects.toThrow("clipboard is not available");
    await expect(
      cdp.request({
        method: "Browser.grantPermissions",
        parameters: { permissions: ["geolocation"] },
      }),
    ).rejects.toThrow("Browser permissions cannot be changed");
    await expect(
      cdp.request({
        method: "DOM.setFileInputFiles",
        parameters: { nodeId: 1, files: ["/stage/item"] },
        sessionId,
      }),
    ).rejects.toThrow();
    await cdp.request({
      method: "Opensteer.stageFile",
      parameters: { fileId: "item", name: "item", offset: 0, size: 1, data: "YQ==" },
    });
    await cdp.request({
      method: "DOM.setFileInputFiles",
      parameters: { nodeId: 1, files: ["/stage/item"] },
      sessionId,
    });
    expect(await cdp.request({ method: "Opensteer.downloads" })).toEqual({
      files: [{ id: "item", tabId: "root", size: 1, done: true }],
    });
    for (const id of ["hidden", "watch", "orphan"])
      await expect(
        cdp.request({ method: "Opensteer.readDownload", parameters: { id } }),
      ).rejects.toThrow();
    expect(live.calls.some((c) => c.method === "Opensteer.readDownload")).toBe(false);
    expect(
      await cdp.request({
        method: "Opensteer.readDownload",
        parameters: { id: "item", length: 1, offset: 0 },
      }),
    ).toEqual({ data: "YQ==", eof: true });
    for (const method of ["Opensteer.fillCard", "Opensteer.fillLogin"]) {
      expect(await cdp.request({ method })).toMatchObject({ status: "unavailable" });
      expect(live.calls.some((c) => c.method === method)).toBe(false);
    }
  } finally {
    cdp.close();
    await f.close();
  }
});

it("gives a fresh bridge its own context and disposes only that context on loss and close", async () => {
  const sockets: AgentSocket[] = [];
  const targets = vi.fn(async () => {});
  const cdp = new HostedCdp({
    grant: async () => "test",
    authorize: async () => {},
    connect: () => {
      const socket = new AgentSocket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    onEvent: () => {},
    targets,
    isolated: true,
  });
  try {
    for (let i = 0; i < 2; i++) {
      const { targetInfos } = (await cdp.request({ method: "Target.getTargets" })) as {
        targetInfos: unknown[];
      };
      expect(targetInfos).toEqual([expect.objectContaining({ targetId: "private-target" })]);
      const calls = sockets[i]!.calls;
      expect(calls).toContainEqual({
        method: "Target.createBrowserContext",
        params: { disposeOnDetach: true },
      });
      expect(calls).toContainEqual({
        method: "Target.createTarget",
        params: { url: "about:blank", browserContextId: "isolated" },
      });
      await expect(
        cdp.request({
          method: "Target.attachToTarget",
          parameters: { targetId: "root-target", flatten: true },
        }),
      ).rejects.toThrow();
      expect(await cdp.request({ method: "Opensteer.downloads" })).toEqual({
        files: [{ id: "watch", tabId: "private" }],
      });
      if (!i) sockets[0]!.lose();
    }
    expect(targets).not.toHaveBeenCalled();
  } finally {
    cdp.close();
  }
  const dispose = sockets[1]!.calls.filter((c) => c.method === "Target.disposeBrowserContext");
  expect(dispose.map((c) => c.params)).toEqual([
    { browserContextId: "isolated" },
    { browserContextId: "isolated" },
  ]);
});

async function signedInHome(options?: ConstructorParameters<typeof HostedHome>[2]) {
  const f = await hostedFixture();
  const { catalog } = f;
  const id = createId("authSession"),
    now = new Date(options?.clock ? options.clock.now() : Date.now()),
    expiresAt = new Date(+now + 60000);
  const db = catalog.store.database;
  await db
    .insertInto("authSessions")
    .values({
      id,
      userId: catalog.ownerId,
      token: crypto.randomUUID(),
      deviceLabel: "Test",
      expiresAt,
      absoluteExpiresAt: new Date(+now + 120000),
      ipAddress: null,
      userAgent: null,
      createdAt: now,
      lastSeenAt: now,
      updatedAt: now,
    })
    .execute();
  const account = new HostedAccount(catalog.store, new URL("https://account.test"), vi.fn());
  const call = vi
    .spyOn(account, "call")
    .mockImplementation(async (action) =>
      action === "end" ? { queued: true } : { url: "https://browser.example.test/" },
    );
  let listening: Promise<void> | undefined;
  const home = new HostedHome(
    catalog,
    account,
    options?.listen
      ? options
      : {
          ...options,
          listen: (database, channel, callbacks) => {
            const ready = Promise.withResolvers<void>();
            listening = ready.promise;
            return subscribeDatabaseChannel(database, channel, {
              ...callbacks,
              onListening: () => {
                callbacks.onListening?.();
                ready.resolve();
              },
            });
          },
        },
  );
  if (listening) {
    await listening;
    await home.settled();
  }
  return {
    db,
    catalog,
    account,
    id,
    expiresAt,
    home,
    call,
    open: () => home.open(catalog.ownerId, id, { watch: false, browserId: catalog.browserId }),
    close: async () => {
      home.close();
      await f.close();
    },
  };
}

it("does not end a signed-in person's session when only the saved browser expiry is stale", async () => {
  const f = await signedInHome();
  try {
    await f.db
      .insertInto("hostedBrowserSessions")
      .values({ sessionId: f.id, expiresAt: new Date(0) })
      .execute();
    await f.home.endAgents();
    expect(
      f.call.mock.calls.filter(([action]) => action === "end").map(([, body]) => body),
    ).toEqual([{ deviceSessionId: null }]);
    expect(
      await f.db
        .selectFrom("hostedBrowserSessions")
        .select("expiresAt")
        .where("sessionId", "=", f.id)
        .executeTakeFirst(),
    ).toEqual({ expiresAt: f.expiresAt });
  } finally {
    await f.close();
  }
});
it("only acknowledges the exact end delivered before a later write", async () => {
  const f = await signedInHome();
  try {
    const later = new Date(Date.now() + 90000);
    f.call.mockImplementationOnce(async () => {
      await f.db
        .updateTable("hostedBrowserSessions")
        .set({ expiresAt: later })
        .where("sessionId", "=", "agent")
        .execute();
      return { queued: true };
    });
    await f.home.endAgents();
    expect(
      await f.db
        .selectFrom("hostedBrowserSessions")
        .select("expiresAt")
        .where("sessionId", "=", "agent")
        .executeTakeFirst(),
    ).toEqual({ expiresAt: later });
  } finally {
    await f.close();
  }
});
it("tells the Account that agents ended though the answer to writing it down was lost", async () => {
  const f = await signedInHome();
  /** The same query, which runs and then loses its connection. */
  const losing = <Query extends object>(query: Query): Query =>
    new Proxy(query, {
      get(target, key) {
        const member: unknown = Reflect.get(target, key);
        if (typeof member !== "function") return member;
        return key === "execute"
          ? async () => {
              await member.call(target);
              throw new Error("connection lost");
            }
          : (...args: unknown[]) => losing(member.apply(target, args) as object);
      },
    });
  const insertInto = f.db.insertInto.bind(f.db);
  vi.spyOn(f.db, "insertInto").mockImplementationOnce(((table: never) =>
    losing(insertInto(table))) as never);
  try {
    await expect(f.home.endAgents()).rejects.toThrow("connection lost");
    await vi.waitFor(() =>
      expect(f.call).toHaveBeenCalledWith(
        "end",
        { deviceSessionId: null },
        expect.any(AbortSignal),
      ),
    );
  } finally {
    await f.close();
  }
});
it("makes no periodic query while idle or before expiry, and observes direct deletion within one second", async () => {
  const clock = new ManualClock();
  const listening = Promise.withResolvers<void>();
  const f = await signedInHome({
    clock,
    listen: (db, channel, callbacks) =>
      subscribeDatabaseChannel(db, channel, {
        ...callbacks,
        onListening: () => {
          callbacks.onListening?.();
          listening.resolve();
        },
      }),
  });
  let queries = 0;
  const selectFrom = f.db.selectFrom.bind(f.db);
  const spy = vi.spyOn(f.db, "selectFrom").mockImplementation(((table: never) => {
    if (table === "hostedBrowserSessions") queries++;
    return selectFrom(table);
  }) as typeof f.db.selectFrom);
  try {
    // Wait for LISTEN + startup drain to settle, then verify an idle hour does zero queries.
    await listening.promise;
    await f.home.settled();
    const idleBaseline = queries;
    clock.advanceBy(60 * 60_000);
    await f.home.settled();
    expect(queries).toBe(idleBaseline);

    // Open a session expiring in 1 hour; verify no 1 s polling runs (only the 30 s safety pass).
    const distant = new Date(clock.now() + 60 * 60_000);
    await f.db
      .updateTable("authSessions")
      .set({ expiresAt: distant, absoluteExpiresAt: new Date(+distant + 60_000) })
      .where("id", "=", f.id)
      .execute();
    await f.open();
    await f.home.settled();
    const afterOpen = queries;
    expect(afterOpen).toBeGreaterThan(idleBaseline);
    clock.advanceBy(29_000);
    await f.home.settled();
    expect(queries).toBe(afterOpen);

    // Direct deletion outside IdentityService must notify and end within one second.
    const started = performance.now();
    await f.db.deleteFrom("authSessions").where("id", "=", f.id).execute();
    await vi.waitFor(
      () =>
        expect(f.call).toHaveBeenCalledWith(
          "end",
          { deviceSessionId: f.id },
          expect.any(AbortSignal),
        ),
      { timeout: 1000 },
    );
    expect(performance.now() - started).toBeLessThan(1000);
  } finally {
    spy.mockRestore();
    await f.close();
  }
});

it("reuses the Deployment authority connection for LISTEN without opening an extra backend", async () => {
  const f = await hostedFixture();
  const { catalog } = f;
  const db = catalog.store.database;
  const lease = await acquireDeploymentAuthorityLease(db);
  const id = createId("authSession");
  const now = new Date();
  await db
    .insertInto("authSessions")
    .values({
      id,
      userId: catalog.ownerId,
      token: crypto.randomUUID(),
      deviceLabel: "Test",
      expiresAt: new Date(+now + 60 * 60_000),
      absoluteExpiresAt: new Date(+now + 2 * 60 * 60_000),
      ipAddress: null,
      userAgent: null,
      createdAt: now,
      lastSeenAt: now,
      updatedAt: now,
    })
    .execute();
  const account = new HostedAccount(catalog.store, new URL("https://account.test"), vi.fn());
  const call = vi
    .spyOn(account, "call")
    .mockImplementation(async (action) =>
      action === "end" ? { queued: true } : { url: "https://browser.example.test/" },
    );
  const listening = Promise.withResolvers<void>();
  const home = new HostedHome(catalog, account, {
    listen: (database, channel, callbacks) =>
      subscribeDatabaseChannel(database, channel, {
        ...callbacks,
        onListening: () => {
          callbacks.onListening?.();
          listening.resolve();
        },
      }),
  });
  try {
    await listening.promise;
    await home.open(catalog.ownerId, id, { watch: false, browserId: catalog.browserId });
    await home.settled();

    // Confirm LISTEN ran on the exact backend holding the Deployment authority advisory lock.
    const listenerOnAuthority = await sql<{ pid: number }>`
      select a.pid
      from pg_stat_activity a
      join pg_locks l on l.pid = a.pid and l.locktype = 'advisory'
      where a.datname = current_database()
        and a.query ilike '%listen hosted_browser_logout%'
    `.execute(db);
    expect(listenerOnAuthority.rows).toHaveLength(1);

    const started = performance.now();
    await db.deleteFrom("authSessions").where("id", "=", id).execute();
    await vi.waitFor(
      () =>
        expect(call).toHaveBeenCalledWith("end", { deviceSessionId: id }, expect.any(AbortSignal)),
      { timeout: 1000 },
    );
    expect(performance.now() - started).toBeLessThan(1000);
  } finally {
    home.close();
    await lease.close();
    await f.close();
  }
});

it("re-arms to the extended expiry on concurrent session renewal and recovers across lost listener", async () => {
  const clock = new ManualClock();
  let listener!: DatabaseChannelCallbacks;
  const f = await signedInHome({
    clock,
    listen: (_db, _channel, callbacks): DatabaseChannelSubscription => {
      listener = callbacks;
      return { close: () => {} };
    },
  });
  try {
    listener.onListening?.();
    await f.open();
    await f.home.settled();
    // Extend auth_sessions before the initial 60 s browser expiry elapses.
    const extended = new Date(clock.now() + 180_000);
    await f.db
      .updateTable("authSessions")
      .set({ expiresAt: extended, absoluteExpiresAt: new Date(+extended + 60_000) })
      .where("id", "=", f.id)
      .execute();
    clock.advanceBy(30_000);
    await f.home.settled();
    clock.advanceBy(30_000);
    await vi.waitFor(
      async () =>
        expect(
          await f.db
            .selectFrom("hostedBrowserSessions")
            .select("expiresAt")
            .where("sessionId", "=", f.id)
            .executeTakeFirst(),
        ).toEqual({ expiresAt: extended }),
      { timeout: 4000 },
    );
    expect(f.call.mock.calls.filter(([action]) => action === "end")).toHaveLength(0);

    // Simulate losing the LISTEN connection: a direct delete must still be caught within 1 s.
    listener.onDisconnected?.();
    await f.home.settled();
    await f.db.deleteFrom("authSessions").where("id", "=", f.id).execute();
    clock.advanceBy(1000);
    await vi.waitFor(
      () =>
        expect(f.call).toHaveBeenCalledWith(
          "end",
          { deviceSessionId: f.id },
          expect.any(AbortSignal),
        ),
      { timeout: 4000 },
    );

    // Reconnect runs a recovery pass for a deletion that happened while disconnected.
    const secondId = createId("authSession");
    await f.db
      .insertInto("authSessions")
      .values({
        id: secondId,
        userId: f.catalog.ownerId,
        token: crypto.randomUUID(),
        deviceLabel: "Second",
        expiresAt: new Date(clock.now() + 60_000),
        absoluteExpiresAt: new Date(clock.now() + 120_000),
        ipAddress: null,
        userAgent: null,
        createdAt: new Date(clock.now()),
        lastSeenAt: new Date(clock.now()),
        updatedAt: new Date(clock.now()),
      })
      .execute();
    await f.home.open(f.catalog.ownerId, secondId, {
      watch: false,
      browserId: f.catalog.browserId,
    });
    await f.db.deleteFrom("authSessions").where("id", "=", secondId).execute();
    listener.onListening?.();
    await vi.waitFor(
      () =>
        expect(f.call).toHaveBeenCalledWith(
          "end",
          { deviceSessionId: secondId },
          expect.any(AbortSignal),
        ),
      { timeout: 4000 },
    );
  } finally {
    await f.close();
  }
});

it("recovers within one second after an Account outage, handles >32 rows, fresh sign-outs behind failing ones, hanging calls, and failed outbox reads", async () => {
  const clock = new ManualClock();
  let listener!: DatabaseChannelCallbacks;
  const f = await signedInHome({
    clock,
    listen: (_db, _channel, callbacks): DatabaseChannelSubscription => {
      listener = callbacks;
      return { close: () => {} };
    },
  });
  let queries = 0;
  const selectFrom = f.db.selectFrom.bind(f.db);
  let failOutboxRead = false;
  const selectSpy = vi.spyOn(f.db, "selectFrom").mockImplementation(((table: never) => {
    if (table === "hostedBrowserSessions") {
      queries++;
      if (failOutboxRead) {
        failOutboxRead = false;
        throw new Error("transient db read error");
      }
    }
    return selectFrom(table);
  }) as typeof f.db.selectFrom);

  try {
    listener.onListening?.();
    await f.home.settled();

    // 1. Account outage across multiple failed retries, ending between two tries:
    //    must deliver within 1 s once Account is reachable again (no 60 s backoff).
    await f.open();
    await f.home.settled();
    let outage = true;
    f.call.mockImplementation(async (action) => {
      if (action === "end" && outage) throw new Error("account unreachable");
      return action === "end" ? { queued: true } : { url: "https://browser.example.test/" };
    });
    await f.db.deleteFrom("authSessions").where("id", "=", f.id).execute();
    listener.onNotification();
    await f.home.settled();
    // Simulate a 10 s outage with failed retries each second.
    for (let s = 0; s < 10; s++) {
      clock.advanceBy(1_000);
      await f.home.settled();
    }
    expect(
      await f.db
        .selectFrom("hostedBrowserSessions")
        .select("sessionId")
        .where("sessionId", "=", f.id)
        .executeTakeFirst(),
    ).toBeDefined();
    // Account becomes reachable between tries (500 ms after the last try).
    clock.advanceBy(500);
    outage = false;
    clock.advanceBy(500);
    await vi.waitFor(
      async () =>
        expect(
          await f.db
            .selectFrom("hostedBrowserSessions")
            .select("sessionId")
            .where("sessionId", "=", f.id)
            .executeTakeFirst(),
        ).toBeUndefined(),
      { timeout: 4000 },
    );

    // 2. More than 32 waiting rows + a fresh sign-out behind failing ones.
    const batchIds = Array.from({ length: 34 }, () => createId("authSession"));
    outage = true;
    await f.db
      .insertInto("hostedBrowserSessions")
      .values(
        batchIds.map((sessionId, index) => ({
          sessionId,
          expiresAt: new Date(clock.now() - 10_000 + index),
          ended: true,
        })),
      )
      .execute();
    listener.onNotification();
    await f.home.settled();
    for (let s = 0; s < 5; s++) {
      clock.advanceBy(1_000);
      await f.home.settled();
    }
    const freshBehind = createId("authSession");
    await f.db
      .insertInto("hostedBrowserSessions")
      .values({ sessionId: freshBehind, expiresAt: new Date(clock.now()), ended: true })
      .execute();
    outage = false;
    clock.advanceBy(1_000);
    await vi.waitFor(
      async () =>
        expect(
          await f.db.selectFrom("hostedBrowserSessions").select("sessionId").execute(),
        ).toEqual([]),
      { timeout: 4000 },
    );

    // 3. Hanging call does not block a fresh sign-out, and retries within 1 s once the hang ends.
    const hangingId = createId("authSession");
    const concurrentFreshId = createId("authSession");
    const hang = Promise.withResolvers<unknown>();
    let firstHang = true;
    f.call.mockImplementation(async (action, body) => {
      if (
        action === "end" &&
        firstHang &&
        (body as { deviceSessionId?: string }).deviceSessionId === hangingId
      ) {
        firstHang = false;
        return hang.promise;
      }
      return action === "end" ? { queued: true } : { url: "https://browser.example.test/" };
    });
    await f.db
      .insertInto("hostedBrowserSessions")
      .values({ sessionId: hangingId, expiresAt: new Date(clock.now()), ended: true })
      .execute();
    listener.onNotification();
    await f.home.settled();
    await f.db
      .insertInto("hostedBrowserSessions")
      .values({ sessionId: concurrentFreshId, expiresAt: new Date(clock.now()), ended: true })
      .execute();
    listener.onNotification();
    await vi.waitFor(
      async () =>
        expect(
          await f.db
            .selectFrom("hostedBrowserSessions")
            .select("sessionId")
            .where("sessionId", "=", concurrentFreshId)
            .executeTakeFirst(),
        ).toBeUndefined(),
      { timeout: 4000 },
    );
    // Reject the hanging call after several ticks; must retry within 1 s.
    clock.advanceBy(5_000);
    await f.home.settled();
    hang.reject(new Error("timed out"));
    await hang.promise.catch(() => undefined);
    await Promise.resolve();
    await Promise.resolve();
    clock.advanceBy(1_000);
    await vi.waitFor(
      async () =>
        expect(
          await f.db
            .selectFrom("hostedBrowserSessions")
            .select("sessionId")
            .where("sessionId", "=", hangingId)
            .executeTakeFirst(),
        ).toBeUndefined(),
      { timeout: 4000 },
    );

    // 4. Failed outbox read retries within 1 s (not 5 s).
    const failedReadId = createId("authSession");
    await f.db
      .insertInto("hostedBrowserSessions")
      .values({ sessionId: failedReadId, expiresAt: new Date(clock.now()), ended: true })
      .execute();
    failOutboxRead = true;
    listener.onNotification();
    await f.home.settled();
    clock.advanceBy(1_000);
    await vi.waitFor(
      async () =>
        expect(
          await f.db
            .selectFrom("hostedBrowserSessions")
            .select("sessionId")
            .where("sessionId", "=", failedReadId)
            .executeTakeFirst(),
        ).toBeUndefined(),
      { timeout: 4000 },
    );

    // 5. Once the post-delivery pass sees nothing waiting, an idle hour reads nothing.
    clock.advanceBy(1_000);
    await f.home.settled();
    const settledQueries = queries;
    clock.advanceBy(60 * 60_000);
    await f.home.settled();
    expect(queries).toBe(settledQueries);
  } finally {
    selectSpy.mockRestore();
    await f.close();
  }
});

it("catches an unannounced deletion within 30 s on a silenced LISTEN socket and reports endAgents Account failures", async () => {
  const clock = new ManualClock();
  let listener!: DatabaseChannelCallbacks;
  const f = await signedInHome({
    clock,
    listen: (_db, _channel, callbacks): DatabaseChannelSubscription => {
      listener = callbacks;
      return { close: () => {} };
    },
  });
  try {
    listener.onListening?.();
    await f.home.settled();
    const distant = new Date(clock.now() + 60 * 60_000);
    await f.db
      .updateTable("authSessions")
      .set({ expiresAt: distant, absoluteExpiresAt: new Date(+distant + 60_000) })
      .where("id", "=", f.id)
      .execute();
    await f.open();
    await f.home.settled();

    // Silenced LISTEN socket: delete directly without firing onNotification or onDisconnected.
    await f.db.deleteFrom("authSessions").where("id", "=", f.id).execute();
    clock.advanceBy(30_000);
    await vi.waitFor(
      () =>
        expect(f.call).toHaveBeenCalledWith(
          "end",
          { deviceSessionId: f.id },
          expect.any(AbortSignal),
        ),
      { timeout: 4000 },
    );

    // endAgents() must propagate Account failures so BrowserService reports them to onError.
    f.call.mockRejectedValueOnce(new Error("account down"));
    await expect(f.home.endAgents()).rejects.toThrow("account down");
  } finally {
    await f.close();
  }
});

it("resolves Deployment authority lease loss even if a channel disconnect listener throws", async () => {
  const f = await hostedFixture();
  const db = f.catalog.store.database;
  const lease = await acquireDeploymentAuthorityLease(db);
  const listening = Promise.withResolvers<void>();
  const sub = subscribeDatabaseChannel(db, "hosted_browser_logout", {
    onNotification: () => {},
    onListening: () => listening.resolve(),
    onDisconnected: () => {
      throw new Error("subscriber callback failed");
    },
  });
  try {
    await listening.promise;
    const pid = await sql<{ pid: number }>`
      select pid from pg_locks
      where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database())
    `.execute(db);
    expect(pid.rows).toHaveLength(1);
    await sql`select pg_terminate_backend(${pid.rows[0]!.pid})`.execute(db);
    await expect(lease.lost).resolves.toBeInstanceOf(Error);
  } finally {
    sub.close();
    await lease.close().catch(() => undefined);
    await f.close();
  }
});
it("keeps a real wait distinct from unavailable or incompatible Account replies", async () => {
  const f = await signedInHome();
  try {
    f.call
      .mockResolvedValueOnce({ waiting: "opening" })
      .mockResolvedValueOnce({ unexpected: true })
      .mockRejectedValueOnce(new Error("transport failed"));
    expect(await f.open()).toEqual({ waiting: "opening" });
    await expect(f.open()).rejects.toMatchObject({
      code: "runner_offline",
      reason: "incompatible-browser-reply",
      message: expect.stringMatching(/reply|response|incompatible/i),
    });
    await expect(f.open()).rejects.toMatchObject({ code: "runner_offline", reason: undefined });
    expect(f.call).toHaveBeenCalledTimes(3);
  } finally {
    await f.close();
  }
});

describeStore("Hosted Home", (it) => {
  it("opens a hosted profile and a separate watch session without attaching a runner runtime", async ({
    storeFixture,
  }) => {
    const run = await storeFixture.startRunFixture("hosted-watch");
    const { store, database } = storeFixture;
    const { userId: ownerId, runnerId, environmentId, threadId } = run;
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", runnerId)
      .execute();
    const catalog = (await HostedCatalog.create(
      store,
      "browser",
      ownerId,
      runnerId,
      [environmentId],
      () => {},
    ))!;
    const { trigger } = await new TriggerStore(database).create({
      actorThreadId: null,
      anchorThreadId: threadId,
      createdBy: ownerId,
      idempotencyKey: "hosted-watch",
      name: "Watch",
      script: { interpreter: null, text: "true" },
      source: { kind: "watch" },
    });
    const watch = await database
      .selectFrom("triggerWatchActivations")
      .select("id")
      .where("triggerId", "=", trigger.id)
      .executeTakeFirstOrThrow();

    const browser = new BrowserService({
      deploymentId: createId("deployment"),
      hostOrigin: new URL("https://host.test"),
      repository: catalog.store,
      tabs: catalog.tabs,
      tabPlaces: { write: (input) => catalog.store.recordRunTabPlace(input), notice: () => {} },
      signer: {} as never,
      personal: true,
      onSessionsChanged: () => {},
      targetResolver: { placements: () => [], resolve: () => undefined },
    });
    const home = new HostedHome(
      catalog,
      new HostedAccount(catalog.store, new URL("https://account.test"), vi.fn()),
    );
    browser.hosted = home;
    const door = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(door, "listening");
    const address = door.address();
    if (!address || typeof address === "string") throw new Error("No socket");
    const endpoint = "ws://127.0.0.1:" + address.port;
    const inventory = [{ ...page("personal"), targetId: "T1" }];
    const grant = vi.spyOn(home.main, "agent").mockResolvedValue(endpoint);
    door.on("connection", (socket) => {
      socket.on("message", (data) => {
        const { id, method, params } = JSON.parse(data.toString());
        const answer = (result: unknown) => socket.send(JSON.stringify({ id, result }));
        if (method === "Target.createTarget") {
          inventory.push({ ...page("made"), targetId: "T2" });
          return answer({ targetId: "T2" });
        }
        if (method === "Opensteer.tabs") return answer({ tabs: inventory });
        if (method === "Target.getTargets")
          return answer({
            targetInfos: inventory.map((t) => ({ ...t, type: "page", attached: false })),
          });
        if (method === "Target.attachToTarget")
          return answer({ sessionId: "channel:" + params.targetId });
        if (method === "Runtime.evaluate") return answer({ result: { type: "number", value: 4 } });
        return answer({});
      });
    });

    try {
      await expect(
        browser.ensureEngineSignInProfile({ ownerId, runnerId, name: "AI engine sign-in" }),
      ).rejects.toMatchObject({ code: "conflict", message: "This cloud browser has one profile." });
      const agentBindingId = "watch:" + watch.id;
      const fresh = await browser.openAgentSession({ ownerId, agentBindingId, fresh: true });
      expect(fresh.session.id).not.toBe(catalog.sessionId);
      expect(fresh.session.profileId).toBeNull();
      await browser.closeTriggerSessionsForBinding(agentBindingId);
      await expect(
        browser.openAgentSession({
          ownerId,
          agentBindingId: "run:" + run.run.id,
          chosenRunnerId: runnerId,
          fresh: true,
        }),
      ).rejects.toThrow("Guest is unavailable");
      const profile = await browser.openAgentSession({
        ownerId,
        agentBindingId: "run:" + run.run.id,
        profileId: catalog.profileId,
      });
      expect(profile.session.id).toBe(catalog.sessionId);
      const inputPage = { sessionId: catalog.sessionId, tabId: catalog.id("personal") };
      const observe = (documentId: string) =>
        catalog.hint({
          browserId: catalog.browserId,
          tabs: [{ ...page("personal"), documentId }],
          closed: [],
          visits: [],
        });
      await observe("before");
      await expect(browser.readContextCandidate(ownerId, inputPage)).resolves.toMatchObject({
        ...inputPage,
        documentId: "before",
      });
      await expect(browser.readContextCandidate(createId("user"), inputPage)).rejects.toThrow();
      await expect(
        browser.readContextCandidate(ownerId, { ...inputPage, tabId: catalog.id("missing") }),
      ).rejects.toThrow();
      // No local capture is available for this page. The grid uses its site
      // placeholder without starting a guest or asking for agent access.
      expect(await browser.readTabStill(ownerId, { tabId: inputPage.tabId })).toEqual({
        still: null,
      });
      await observe("after");
      await expect(browser.readContextCandidate(ownerId, inputPage)).resolves.toMatchObject({
        ...inputPage,
        documentId: "after",
      });
      expect(grant).not.toHaveBeenCalled();
      const authority = { ownerId, agentBindingId: "run:" + run.run.id };
      const agent = { ...authority, owner: { kind: "task" as const, threadId } };
      const input = {
        identity: { kind: "profile" as const, profile: catalog.profileId },
        operationKey: "launch",
        url: "https://example.test/made",
      };
      const opened = await browser.openAgentTab(agent, input);
      expect(opened.tabId).toBe(catalog.id("made"));
      // A new observation changes the page, never the identity of the request.
      inventory[1] = { ...inventory[1]!, url: "https://example.test/next", title: "Next" };
      await catalog.targets(inventory);
      expect((await browser.openAgentTab(agent, input)).tabId).toBe(opened.tabId);
      await expect(
        browser.openAgentTab(agent, { ...input, url: "https://example.test/different" }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(inventory).toHaveLength(2);
      const row = await catalog.tabs.get(ownerId, opened.tabId);
      expect(row?.openedBy).not.toBe("person");
      const runRelay = await browser.attachCdpForAgent(
        { ...authority, sessionId: catalog.sessionId },
        () => {},
      );
      const script = await browser.attachCdpForAgent(
        {
          ...authority,
          sessionId: catalog.sessionId,
          scriptTabId: opened.tabId,
          scriptOwner: agent.owner,
        },
        () => {},
      );
      for (const relay of [runRelay, script]) {
        // A permission granted by one Run would outlive its attachment.
        await expect(
          relay.request({
            method: "Browser.grantPermissions",
            parameters: { permissions: ["clipboardReadWrite"] },
          }),
        ).rejects.toThrow("Clipboard permissions cannot be granted");
        expect(
          await relay.request({
            method: "Opensteer.resumeTab",
            parameters: { surfaceId: opened.tabId },
          }),
        ).toMatchObject({ targetId: "T2" });
        const { sessionId } = (await relay.request({
          method: "Target.attachToTarget",
          parameters: { targetId: "T2", flatten: true },
        })) as { sessionId: string };
        expect(
          await relay.request({
            method: "Runtime.evaluate",
            parameters: { expression: "2+2" },
            sessionId,
          }),
        ).toMatchObject({ result: { value: 4 } });
      }
      const { ticket } = await browser.issueStandardCdpTicket({
        authority,
        browserSessionId: catalog.sessionId,
        mode: "session",
      });
      const claims = browser.standardCdpTickets.consume(ticket)!;
      expect(browser.standardCdpTickets.consume(ticket)).toBeUndefined();
      const link = await browser.attachStandardCdpForAgent(claims, new AbortController().signal);
      const reply = Promise.withResolvers<Buffer>();
      link.onFrame(reply.resolve);
      await link.send(Buffer.from(JSON.stringify({ id: 42, method: "Target.getTargets" })));
      expect(JSON.parse((await reply.promise).toString())).toMatchObject({
        id: 42,
        result: { targetInfos: [{ targetId: "T1" }, { targetId: "T2" }] },
      });
      expect(grant).toHaveBeenCalledTimes(4);
      browser.closeStandardCdpForBinding(authority.agentBindingId, "stopped");
      expect(link.signal.aborted).toBe(true);
      expect(await browser.closeAgentSession({ ...authority, sessionId: catalog.sessionId })).toBe(
        catalog.sessionId,
      );
      await expect(script.request({ method: "Target.getTargets" })).rejects.toThrow();
      expect(browser.browserBindingEnded(authority.agentBindingId)).toBe(false);
      expect(
        (await browser.openAgentSession({ ...authority, profileId: catalog.profileId })).session.id,
      ).toBe(catalog.sessionId);
      script.close();
      runRelay.close();
      // A program and an automation hear of it when the browser ends the connection by itself.
      const again = { ...authority, sessionId: catalog.sessionId };
      const next = await browser.issueStandardCdpTicket({
        authority,
        browserSessionId: catalog.sessionId,
        mode: "session",
      });
      const program = await browser.attachStandardCdpForAgent(
        browser.standardCdpTickets.consume(next.ticket)!,
        new AbortController().signal,
      );
      const answered = Promise.withResolvers<Buffer>();
      program.onFrame(answered.resolve);
      await program.send(Buffer.from(JSON.stringify({ id: 1, method: "Target.getTargets" })));
      await answered.promise;
      const automation = vi.fn();
      const held = await browser.attachCdpForAgent(again, () => {}, automation);
      await held.request({ method: "Target.getTargets" });
      expect([program.signal.aborted, automation.mock.calls.length]).toEqual([false, 0]);
      for (const socket of door.clients) socket.terminate();
      await vi.waitFor(() => expect(automation).toHaveBeenCalledTimes(1));
      expect(program.signal.aborted).toBe(true);
    } finally {
      for (const socket of door.clients) socket.terminate();
      door.close();
      home.close();
      await browser.close();
    }
  });
});

it("refuses an agent close of a pinned guest before forwarding it", async () => {
  const f = await hostedFixture();
  const live = new AgentSocket();
  const { catalog } = f;
  const cdp = new HostedCdp({
    grant: async () => "test",
    authorize: async () => {},
    connect: () => live as unknown as WebSocket,
    onEvent: () => {},
    catalog,
    targets: catalog.targets.bind(catalog),
  });
  try {
    await cdp.request({ method: "Target.getTargets" });
    const { sessionId } = (await cdp.request({
      method: "Target.attachToTarget",
      parameters: { targetId: "root-target", flatten: true },
    })) as { sessionId: string };
    await catalog.tabs.organize(
      catalog.ownerId,
      { tabIds: [f.id("root")], group: null, pinned: true },
      "pin",
    );
    await expect(cdp.request({ method: "Page.close", sessionId })).rejects.toThrow(/person pinned/);
    await expect(
      cdp.request({ method: "Target.closeTarget", parameters: { targetId: "root-target" } }),
    ).rejects.toThrow(/person pinned/);
    expect(
      live.calls.some(({ method }) => method === "Page.close" || method === "Target.closeTarget"),
    ).toBe(false);
    await catalog.tabs.organize(
      catalog.ownerId,
      { tabIds: [f.id("root")], group: null, pinned: false },
      "unpin",
    );
    await cdp.request({ method: "Page.close", sessionId });
    expect(live.calls.at(-1)?.method).toBe("Page.close");
  } finally {
    cdp.close();
    await f.close();
  }
});
