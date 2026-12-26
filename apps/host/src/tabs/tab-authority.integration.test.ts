import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { HostedCdp } from "../browser/hosted-cdp.js";
import { agentCommandRegistry } from "../commands/agent-door.js";
import { connection, serveMcp } from "../mcp/connection-caller.test-support.js";
import { CommandTools } from "../mcp/handlers/commands.js";
import { TabToolHandlers } from "../mcp/handlers/tabs.js";
import { TabLocalSyncResultSchema } from "@opensteer/protocol";
import { upsertSelfDeviceInTransaction } from "@opensteer/database";
import { DeviceIdSchema, workOwnerKey } from "@opensteer/core";
import { createId, TabIdSchema, WindowIdSchema, type TabId } from "@opensteer/core";
import { AgentConnectionStore, TabStore } from "@opensteer/database";
import { chooseAccess } from "../mcp/device-things.test-support.js";
import { createStoreFixture } from "@opensteer/database/test-support/store";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  authorizeTabTarget,
  authorizeTabActor,
  canReadTab,
  deniedTabRows,
  tabComputer,
  tabComputers,
  tabReadAuthority,
  tabWriteAuthority,
} from "./tab-authority.js";
import { HostedCatalog } from "../browser/hosted-catalog.js";
import { page } from "../browser/hosted-browser.test-support.js";
import { TabService } from "./tab-service.js";
import type { NativeTargetAcquiredHandler, TabActor } from "./ports.js";
import type { RunToolScope } from "../agents/run-tool-tokens.js";

const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);
integration("production tab authority", () => {
  async function fixture() {
    const f = await createStoreFixture(),
      run = await f.startRunFixture("tab-authority");
    const claims: RunToolScope = {
      aud: "opensteer-run-tools",
      iss: "opensteer-host",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: randomUUID(),
      requestedBy: run.userId,
      threadId: run.threadId,
      runId: run.runId,
      environmentId: run.environmentId,
      runnerId: run.runnerId,
      runnerBootId: run.runnerBootId,
      bindingGeneration: run.bindingGeneration,
    };
    const store = new TabStore(f.database);
    let acquired: NativeTargetAcquiredHandler | undefined,
      capture: ((ownerId: typeof run.userId) => Promise<number>) | undefined;
    const unused = async (): Promise<never> => {
      throw new Error("Unexpected native work");
    };
    const service = new TabService({
      store,
      devices: f.store,
      pages: {
        open: unused,
        state: async () => ({ state: "asleep", usedBy: [] }),
        activate: unused,
        bind: unused,
        closeViewers: async () => {},
      },
      nativeTargets: {
        resolveWindow: unused,
        windowState: async () => ({ state: "asleep", usedBy: [] }),
        phoneState: async () => ({ state: "asleep", usedBy: [] }),
        openOwnerView: unused,
        closeOwnerViews: async () => {},
        onTargetAcquired: (handler, before) => {
          acquired = handler;
          capture = before;
          return () => {};
        },
      },
      plugins: { page: unused, pages: unused },
      computer: async (owner, id, db) => ({
        ...(await tabComputer(owner, id, db)),
        connected: false,
      }),
      canRead: canReadTab,
      deniedRows: deniedTabRows,
      readAuthority: tabReadAuthority,
      writeAuthority: tabWriteAuthority,
      readableWork: async (_actor, owners) => new Set(owners.map(workOwnerKey)),
      authorize: authorizeTabTarget,
      authorizeMembership: authorizeTabActor,
      onError: (error) => {
        throw error;
      },
    });
    const page = async (computerId: typeof run.runnerId, label: string) => {
      const sessionId = `bsn_${randomUUID()}` as import("@opensteer/core").BrowserSessionId;
      await f.store.createBrowserSession({
        id: sessionId,
        ownerId: run.userId,
        runnerId: computerId,
        origin: "agent",
        opener: { kind: "person", userId: run.userId },
        placementKey: "test",
        profileId: null,
        runtimeId: "test",
      });
      const id = TabIdSchema.parse(`bsf_${label}`);
      await store.recordPage({
        id,
        ownerId: run.userId,
        computerId: DeviceIdSchema.parse(computerId),
        kind: "page",
        title: label,
        url: `https://${label}.test/private`,
        openedBy: "person",
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: id },
      });
      return id;
    };
    return {
      f,
      run,
      claims,
      store,
      service,
      actor: { kind: "run", claims } as TabActor,
      page,
      acquired: () => acquired!,
      capture: () => capture!,
    };
  }
  async function hostedGroup(t: Awaited<ReturnType<typeof fixture>>, sleeping = false) {
    const { userId, runnerId, environmentId } = t.run;
    await t.f.database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", runnerId)
      .execute();
    const catalog = (await HostedCatalog.create(
      t.f.store,
      "browser",
      userId,
      runnerId,
      [environmentId],
      () => {},
    ))!;
    const hint = {
      browserId: catalog.browserId,
      tabs: ["a", "b", "c"].map(page),
      visits: [],
      closed: [],
    };
    await catalog.hint(hint);
    const tabIds = [catalog.id("a"), catalog.id("b")];
    if (sleeping) {
      await t.store.organize(userId, { tabIds, group: null, pinned: true }, "pin");
      await catalog.hint({ ...hint, tabs: [], closed: ["a", "b"] });
    }
    const { layout } = await t.store.organize(
      userId,
      { tabIds, pinned: false, group: { name: "Review", color: "blue" } },
      "group",
    );
    const item = layout.items.find((x) => x.kind === "group");
    if (item?.kind !== "group") throw Error("Expected group");
    const close = vi.fn<NonNullable<typeof t.service.options.pages.confirmHostedClose>>(
      async () => {},
    );
    t.service.options.pages.hasHostedPages = () => true;
    t.service.options.pages.confirmHostedClose = close;
    return { catalog, groupId: item.group.groupId, tabIds, third: catalog.id("c"), close };
  }
  it.each(["single", "mixed", "group", "survives", "pinned", "excluded"])(
    "reports a hosted close to the connected agent (%s)",
    async (scenario) => {
      const t = await fixture();
      try {
        const { catalog, groupId, tabIds } = await hostedGroup(t);
        const { userId } = t.run;
        const pair = scenario === "mixed" || scenario === "group";
        const ids = pair ? tabIds : tabIds.slice(0, 1);
        if (scenario === "pinned")
          await t.store.organize(userId, { tabIds: ids, group: null, pinned: true }, "pin");
        let tabs = ["a", "b", "c"].map((id) => ({
          ...page(id),
          targetId: id + "-target",
          contextId: "",
        }));
        const sent: string[] = [];
        const lostAt = scenario === "group" ? 1 : ids.length;
        class Guest extends EventEmitter {
          readyState = 1;
          bufferedAmount = 0;
          terminate() {
            this.readyState = 3;
          }
          send(frame: string) {
            const { id, method, params } = JSON.parse(frame);
            queueMicrotask(() => {
              const closing = method === "Target.closeTarget";
              if (closing) {
                sent.push(params.targetId);
                if (scenario === "survives" && sent.length === 1) {
                  this.terminate();
                  this.emit("close");
                  return;
                }
                tabs = tabs.filter((tab) => tab.targetId !== params.targetId);
              }
              const result = closing
                ? { success: true }
                : method === "Opensteer.tabs"
                  ? { tabs }
                  : {};
              this.emit("message", JSON.stringify({ id, result }));
              // Lose the first group close or the last individual close before confirmation.
              if (closing && sent.length === lostAt) {
                this.terminate();
                this.emit("close");
              }
            });
          }
        }
        t.service.options.pages.confirmHostedClose = async (_actor, row) => {
          const cdp = new HostedCdp({
            grant: async () => "ws://127.0.0.1/",
            authorize: async () => {},
            connect: () => new Guest() as unknown as WebSocket,
            onEvent: () => {},
            catalog,
            seed: row.id,
            targets: (tabs) => catalog.targets(tabs),
          });
          try {
            await cdp.closeTab(row.id);
          } finally {
            cdp.close();
          }
        };
        const url = await serveMcp(t.f, {
          commands: new CommandTools({
            database: t.f.database,
            registry: agentCommandRegistry({
              tabs: new TabToolHandlers(t.service),
              administration: {} as never,
            }),
            requests: () => undefined,
            administration: {} as never,
            secretDigestKey: Buffer.alloc(32),
          }),
        });
        const agent = await connection(t.f.store, url, {
          userId,
          accessMode: "full-access",
          grant:
            scenario === "excluded"
              ? {
                  scope: "selected",
                  tasks: true,
                  resources: [{ kind: "browser-profile", profileId: createId("browserProfile") }],
                }
              : { scope: "everything" },
        });
        const command =
          scenario === "group"
            ? { type: "tab.group.close", groupId }
            : { type: "tab.close", tabIds: ids };
        // A repeated MCP session and request ID identify the same command.
        const call = async (id = 7) => {
          const response = await fetch(url, {
            method: "POST",
            headers: {
              authorization: `Bearer ${agent.token}`,
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
              "mcp-session-id": "close-tabs",
              "mcp-protocol-version": "2025-11-25",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name: "opensteer_command", arguments: { command } },
            }),
          });
          const body = await response.text();
          return JSON.parse(body.split("data: ").at(-1)!).result.structuredContent;
        };
        const answer = await call();
        if (scenario === "excluded" || scenario === "pinned") {
          expect(sent).toEqual([]);
          expect(answer).toMatchObject({
            error: { code: scenario === "excluded" ? "not_found" : "conflict" },
          });
          return;
        }
        expect(sent).toHaveLength(ids.length);
        expect(tabs).toHaveLength(scenario === "survives" ? 3 : 3 - ids.length);
        const uncertain = sent[lostAt - 1]!.replace("-target", "");
        const current = async () =>
          (await t.store.snapshot(userId)).rows.map((row) => row.id).sort();
        expect(await current()).toEqual(
          [
            catalog.id(uncertain),
            ...tabs.filter((tab) => tab.id !== uncertain).map((tab) => catalog.id(tab.id)),
          ].sort(),
        );
        expect(answer).toMatchObject({
          error: {
            code: "outcome_unknown",
            message: "This change may have happened. Check before trying again.",
            next: "Observe before repeating an effectful call.",
          },
        });
        expect(await call()).toEqual(answer);
        expect(sent).toHaveLength(ids.length);
        expect(
          await t.f.database
            .selectFrom("commandAttempts")
            .select("state")
            .where("connectionId", "=", agent.id)
            .execute(),
        ).toEqual([{ state: "unknown" }]);
        if (scenario === "survives") {
          await catalog.targets(tabs);
          expect(await current()).toContain(catalog.id(uncertain));
          expect(await call(8)).toMatchObject({ status: "done" });
          expect(sent).toEqual(["a-target", "a-target"]);
        } else {
          // A viewer that saw the page disappear reports its ID explicitly.
          await catalog.hint({
            browserId: catalog.browserId,
            tabs: tabs.map((tab) => page(tab.id)),
            visits: [],
            closed: [uncertain],
          });
        }
        expect(await current()).not.toContain(catalog.id(uncertain));
      } finally {
        await t.f.close();
      }
    },
  );
  it("checks every approved group member before asking the guest to close any page", async () => {
    const t = await fixture();
    try {
      const { groupId, tabIds, third, close } = await hostedGroup(t);
      await t.store.organize(t.run.userId, { tabIds: [third], group: { groupId } }, "join");
      await expect(
        t.service.closeGroup(t.actor, groupId, "close", undefined, tabIds),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(close).not.toHaveBeenCalled();
      expect((await t.store.snapshot(t.run.userId)).rows).toHaveLength(3);
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("keeps later joiners out of an admitted guest close and never dispatches a replay", async () => {
    const t = await fixture();
    try {
      const { groupId, tabIds, third, close } = await hostedGroup(t);
      close.mockImplementationOnce(async () => {
        await t.store.organize(t.run.userId, { tabIds: [third], group: { groupId } }, "join");
      });
      const execute = () => t.service.closeGroup(t.actor, groupId, "close", undefined, tabIds);
      const first = await execute();
      expect(first).toMatchObject({ groupClosed: false, failed: [] });
      expect(new Set(first.closed)).toEqual(new Set(tabIds));
      expect((await t.store.snapshot(t.run.userId)).rows.map((row) => row.id)).toEqual([third]);
      expect((await execute()).closed).toEqual(first.closed);
      await expect(
        t.service.closeGroup(t.actor, groupId, "close", undefined, [third]),
      ).rejects.toThrow();
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("leaves a person's live hosted pages to the guest", async () => {
    const t = await fixture();
    try {
      const { groupId, close } = await hostedGroup(t);
      const person = { kind: "person", ownerId: t.run.userId } as const;
      const answer = await t.service.closeGroup(person, groupId, "close");
      expect(answer).toMatchObject({ groupClosed: false, closed: [] });
      expect(close).not.toHaveBeenCalled();
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("takes a person's hosted tab off the list only when its browser no longer has it", async () => {
    const t = await fixture();
    try {
      const { catalog, tabIds, close } = await hostedGroup(t);
      const person = { kind: "person", ownerId: t.run.userId } as const;
      const [pinned, open] = tabIds as [TabId, TabId];
      await t.store.organize(t.run.userId, { tabIds: [pinned], group: null, pinned: true }, "pin");
      close.mockImplementation(async (_actor, row) => {
        if (row.id === open) throw new Error("Close this page in the cloud browser.");
      });
      const answer = await t.service.close(person, tabIds, "close");
      expect(answer.closed).toEqual([pinned]);
      expect(answer.failed).toMatchObject([{ tabId: open }]);
      const left = async () => (await t.store.snapshot(t.run.userId)).rows.map((row) => row.id);
      expect((await left()).sort()).toEqual([open, catalog.id("c")].sort());
      // A page that still answers from an older look does not bring it back.
      await catalog.hint({ browserId: "browser", tabs: [page("a")], visits: [], closed: [] });
      expect(await left()).not.toContain(pinned);
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("lets the person close sleeping hosted members without sending a guest close", async () => {
    const t = await fixture();
    try {
      const { groupId, tabIds, close } = await hostedGroup(t, true);
      const person = { kind: "person", ownerId: t.run.userId } as const;
      const answer = await t.service.closeGroup(person, groupId, "close");
      expect(answer).toMatchObject({ groupClosed: true, failed: [] });
      expect(new Set(answer.closed)).toEqual(new Set(tabIds));
      expect(close).not.toHaveBeenCalled();
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  async function secondDevice(t: Awaited<ReturnType<typeof fixture>>) {
    const other = createId("runner");
    const source = await t.f.database
      .selectFrom("runners")
      .selectAll()
      .where("id", "=", t.run.runnerId)
      .executeTakeFirstOrThrow();
    await t.f.database
      .insertInto("runners")
      .values({
        ...source,
        id: other,
        name: "Second computer",
        kind: "local",
        ownerKind: "user",
        ownerUserId: t.run.userId,
        publicKeyFingerprint: `sha256:${randomUUID()}`,
        enrollmentTokenHash: `sha256:${randomUUID()}`,
        capabilities: sql`${JSON.stringify(source.capabilities)}::jsonb`,
        allowedModules: sql`${JSON.stringify(source.allowedModules)}::jsonb`,
        moduleDescriptors: sql`${JSON.stringify(source.moduleDescriptors)}::jsonb`,
      })
      .execute();
    await upsertSelfDeviceInTransaction(t.f.database, other);
    return other;
  }
  it("refuses new sign-in tabs and local sync by profile ID while keeping existing tabs available to their owner", async () => {
    const t = await fixture();
    try {
      const { userId: ownerId, runnerId } = t.run;
      await t.f.enrollBrowserRunner(ownerId, "Browser");
      const { id: profileId, name } = await t.f.store.ensureEngineSignInProfile({
        ownerId,
        runnerId,
        name: "Sign in",
      });
      const person = { kind: "person", ownerId } as const;
      const target = { kind: "page", profileId, url: "https://signin.test/" } as const;
      for (const actor of [person, t.actor]) {
        await expect(t.service.open(actor, target, randomUUID())).rejects.toMatchObject({
          code: "not_found",
        });
      }
      const denied = createId("tab");
      const synced = await t.service.syncLocal(
        ownerId,
        { runnerId, tabs: [{ tabId: denied, profileId, title: name, url: target.url }] },
        randomUUID(),
      );
      expect(synced.closeTabIds).toEqual([denied]);
      expect(await t.store.get(ownerId, denied, true)).toBeNull();
      const id = await t.page(runnerId, "sign-in");
      await t.f.database
        .updateTable("personalTabs")
        .set({ profileId, profileName: name })
        .where("id", "=", id)
        .execute();
      const row = (await t.store.get(ownerId, id))!;
      expect(await canReadTab(t.actor, row, t.f.database)).toBe(false);
      await expect(authorizeTabTarget(t.actor, row, t.f.database)).rejects.toMatchObject({
        code: "not_found",
      });
      expect((await t.service.close(t.actor, [id], "agent-close-sign-in")).closed).toEqual([]);
      expect(await canReadTab(person, row, t.f.database)).toBe(true);
      await authorizeTabTarget(person, row, t.f.database);
      expect((await t.service.close(person, [id], "close-sign-in")).closed).toEqual([id]);
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("judges each profile under the write lock and still moves and closes other tabs", async () => {
    const t = await fixture();
    try {
      const { userId: ownerId, runnerId } = t.run;
      const profileId = createId("browserProfile");
      const foreign = createId("browserProfile");
      const removed = createId("browserProfile");
      const other = await secondDevice(t);
      await t.f.database
        .insertInto("browserProfiles")
        .values(
          [profileId, foreign, removed].map((id) => ({
            id,
            name: "Work",
            ownerId,
            homeRunnerId: id === foreign ? other : runnerId,
            purpose: "person" as const,
          })),
        )
        .execute();
      const page = () => ({
        tabId: createId("tab"),
        profileId,
        title: "Page",
        url: "https://first.test/",
      });
      const move = page(),
        close = page(),
        stale = page();
      await t.service.syncLocal(ownerId, { runnerId, tabs: [move, close, stale] }, "first");
      await t.store.close(ownerId, [stale.tabId], "closed");
      await t.store.reopen(ownerId, stale.tabId, "reopened");
      const bad = [foreign, removed, createId("browserProfile")].map((profileId) => ({
        ...page(),
        profileId,
      }));
      const sync = t.store.syncLocal.bind(t.store);
      vi.spyOn(t.store, "syncLocal").mockImplementationOnce(async (...args) => {
        await t.f.database
          .updateTable("browserProfiles")
          .set({ archivedAt: new Date() })
          .where("id", "=", removed)
          .execute();
        return sync(...args);
      });
      const result = await t.service.syncLocal(
        ownerId,
        {
          runnerId,
          tabs: [...bad, { ...move, url: "https://moved.test/" }],
          closedTabs: [close, stale].map(({ tabId }) => ({ tabId, generation: 1 })),
        },
        "mixed",
      );
      expect(result.closeTabIds).toEqual(bad.map((tab) => tab.tabId));
      for (const tab of bad) expect(await t.store.get(ownerId, tab.tabId, true)).toBeNull();
      expect(await t.store.get(ownerId, move.tabId)).toMatchObject({ url: "https://moved.test/" });
      expect(await t.store.get(ownerId, close.tabId)).toBeNull();
      expect(await t.store.get(ownerId, stale.tabId)).toMatchObject({ generation: 3 });
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("returns only touched rows when 502 open tabs span two devices", async () => {
    const t = await fixture();
    try {
      const { userId: ownerId, runnerId } = t.run;
      const other = await secondDevice(t);
      const tabs = () =>
        Array.from({ length: 251 }, () => ({
          tabId: createId("tab"),
          title: "Home",
          profileId: null,
          url: "https://home.test/",
        }));
      const first = tabs();
      await t.service.syncLocal(ownerId, { runnerId, tabs: first }, "first");
      const second = await t.service.syncLocal(
        ownerId,
        { runnerId: other, tabs: tabs() },
        "second",
      );
      expect(second.tabs).toHaveLength(251);
      const updated = { ...first[0]!, title: "Updated" };
      for (const entry of [
        updated,
        { ...updated, progress: 0.75 },
        { ...updated, residency: "live" as const },
      ]) {
        const result = TabLocalSyncResultSchema.parse(
          await t.service.syncLocal(ownerId, { runnerId, tabs: [entry] }, randomUUID()),
        );
        expect(result.tabs.map((tab) => tab.tabId)).toEqual([updated.tabId]);
        expect(result.layout.items).toHaveLength(502);
      }
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("tells a device to discard a closed Guest when it retries a lost registration reply", async () => {
    const t = await fixture();
    try {
      const input = {
        tabId: TabIdSchema.parse(`bsf_${randomUUID()}`),
        runnerId: t.run.runnerId,
        profileId: null,
        url: "https://guest.test/",
        title: "Guest",
      };
      const ownerId = t.run.userId;
      const register = () => t.service.registerLocal(ownerId, input, "same-registration");
      expect((await register()).closeTabIds).toEqual([]);
      await t.service.close({ kind: "person", ownerId }, [input.tabId], "remote-close");
      expect(await register()).toMatchObject({ tabs: [], closeTabIds: [input.tabId] });
      expect(await t.store.get(ownerId, input.tabId, true)).toBeNull();
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });

  it("rejects a stale offline Guest sync with a fresh key after a Host restart", async () => {
    const t = await fixture();
    const { userId: ownerId, runnerId } = t.run;
    const tabId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const input = {
      runnerId,
      tabs: [{ tabId, profileId: null, url: "https://guest.test/private", title: "Guest secret" }],
    };
    try {
      await t.service.syncLocal(ownerId, input, "online");
      await t.service.close({ kind: "person", ownerId }, [tabId], "closed");
      t.service.dispose();
      const restarted = new TabService({ ...t.service.options, store: new TabStore(t.f.database) });
      try {
        expect(restarted.isGuestTabTombstoned(tabId)).toBe(false);
        expect(await restarted.syncLocal(ownerId, input, "reconnected")).toMatchObject({
          tabs: [],
          closeTabIds: [tabId],
          layout: { items: [] },
        });
        expect(await t.f.database.selectFrom("personalTabs").selectAll().execute()).toEqual([]);
        const stones = await t.f.database.selectFrom("guestTabTombstones").selectAll().execute();
        expect(stones).toEqual([
          { tabIdHash: expect.stringMatching(/^[0-9a-f]{64}$/u), expiresAt: expect.any(Date) },
        ]);
        expect(stones[0]!.expiresAt.getTime() - Date.now()).toBeGreaterThan(6 * 86400000);
      } finally {
        restarted.dispose();
      }
    } finally {
      await t.f.close();
    }
  });

  it("keeps human Guest pages private even from connected work with full access", async () => {
    const t = await fixture();
    try {
      await t.f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"browser":true,"apps":true,"files":true}'::jsonb` })
        .where("id", "=", DeviceIdSchema.parse(t.run.runnerId))
        .execute();
      const id = await t.page(t.run.runnerId, "private");
      const row = (await t.store.get(t.run.userId, id))!;
      expect(await canReadTab(t.actor, row, t.f.database)).toBe(true);
      const connections = new AgentConnectionStore(t.f.database);
      const connection = await connections.create({
        userId: t.run.userId,
        label: "Connected agent",
        clientName: "Connected agent",
        accessMode: "full-access",
        resource: "https://opensteer.test/mcp",
        expiresAt: new Date(Date.now() + 3_600_000),
        grant: { scope: "everything" },
      });
      await connections.connect(connection.id, { accessHash: randomUUID() });
      await t.f.database
        .updateTable("threads")
        .set({ originConnectionId: connection.id })
        .where("id", "=", t.run.threadId)
        .execute();
      await t.f.database
        .updateTable("runs")
        .set({ connectionId: connection.id })
        .where("id", "=", t.run.runId)
        .execute();
      expect(await canReadTab(t.actor, row, t.f.database)).toBe(false);
      expect(await t.service.close(t.actor, [id], "connected-close")).toMatchObject({
        closed: [],
        failed: [{ tabId: id, error: { code: "not_found" } }],
      });
      expect(
        await t.service.close({ kind: "person", ownerId: t.run.userId }, [id], "human-close"),
      ).toEqual({ closed: [id], failed: [] });
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("keeps denied computer tabs and partial-group metadata secret, even when computers are offline", async () => {
    const t = await fixture();
    try {
      const denied = await secondDevice(t);
      await t.f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"browser":true,"apps":true,"files":true}'::jsonb` })
        .where("id", "=", DeviceIdSchema.parse(t.run.runnerId))
        .execute();
      await t.f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"browser":false,"apps":true,"files":true}'::jsonb` })
        .where("id", "=", DeviceIdSchema.parse(denied))
        .execute();
      const allowedId = await t.page(t.run.runnerId, "allowed"),
        deniedId = await t.page(denied, "denied");
      await t.store.organize(
        t.run.userId,
        { tabIds: [allowedId, deniedId], group: { name: "Secret mixed group", color: "blue" } },
        "group",
      );
      const list = await t.service.list(t.actor, {});
      expect(list.tabs).toMatchObject([
        {
          tabId: allowedId,
          groupId: null,
          state: "unavailable",
          unavailableCode: "computer-offline",
        },
      ]);
      expect(list.groups).toEqual([]);
      expect(JSON.stringify(list)).not.toContain("denied.test");
      expect(JSON.stringify(list)).not.toContain("Secret mixed group");
      await expect(t.service.authorizeShow(t.actor, deniedId)).rejects.toMatchObject({
        code: "not_found",
      });
      expect(await t.service.close(t.actor, [deniedId], "close-denied")).toMatchObject({
        closed: [deniedId],
        failed: [],
      });
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("allows limited Runs to read but rechecks write authority within the membership transaction", async () => {
    const t = await fixture();
    try {
      await t.f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"browser":true,"apps":true,"files":true}'::jsonb` })
        .where("id", "=", DeviceIdSchema.parse(t.run.runnerId))
        .execute();
      const id = await t.page(t.run.runnerId, "readable");
      await t.f.database
        .updateTable("runs")
        .set({ accessMode: "approval-required" })
        .where("id", "=", t.run.runId)
        .execute();
      expect((await t.service.list(t.actor, {})).tabs.map((tab) => tab.tabId)).toEqual([id]);
      expect(await t.service.close(t.actor, [id], "close-readonly")).toMatchObject({
        closed: [],
        failed: [{ error: { code: "access_denied" } }],
      });
      await expect(
        t.service.organize(
          t.actor,
          { tabIds: [id], group: { name: "No write", color: "blue" } },
          "organize-readonly",
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        t.service.open(t.actor, { kind: "phone", computerId: t.run.runnerId }, "open-readonly"),
      ).rejects.toMatchObject({ code: "forbidden" });
      await t.f.database
        .updateTable("runs")
        .set({ accessMode: "full-access" })
        .where("id", "=", t.run.runId)
        .execute();
      const admitted = (await t.store.get(t.run.userId, id))!;
      const lateId = TabIdSchema.parse("surface_uncommitted");
      t.service.options.pages.open = async () => {
        await t.f.database
          .updateTable("runs")
          .set({ accessMode: "approval-required" })
          .where("id", "=", t.run.runId)
          .execute();
        return {
          id: lateId,
          ownerId: t.run.userId,
          computerId: DeviceIdSchema.parse(t.run.runnerId),
          kind: "page",
          title: "Not admitted",
          url: "https://not-admitted.test",
          openedBy: { taskId: t.run.threadId },
          pageBinding: { ...admitted.pageBinding!, surfaceId: lateId },
        };
      };
      await expect(
        t.service.open(
          t.actor,
          { kind: "page", guest: true, url: "https://not-admitted.test" },
          "revoked-after-native-open",
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      expect(await t.store.get(t.run.userId, lateId, true)).toBeNull();
      expect((await t.store.snapshot(t.run.userId)).layout.items).toEqual([
        { kind: "tab", tabId: id },
      ]);
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("lets the owner and writable Runs organize and close removed targets while acquisition still fails", async () => {
    const t = await fixture();
    try {
      const removed = await t.page(t.run.runnerId, "removed-computer");
      const profileTab = await t.page(t.run.runnerId, "deleted-profile");
      await t.f.database
        .updateTable("personalTabs")
        .set({ profileId: createId("browserProfile"), profileName: "Deleted" })
        .where("id", "=", profileTab)
        .execute();
      // Retain the hosting computer's authority but remove the saved target computer.
      const removedDeviceId = createId("device");
      const home = await t.f.store.getDevice(await t.f.store.requireSelfDeviceId(t.run.runnerId));
      if (!home) throw new Error("Fixture Device missing");
      await t.f.database
        .insertInto("devices")
        .values({
          ...home,
          id: removedDeviceId,
          accessPolicy: sql`${JSON.stringify(home.accessPolicy)}::jsonb`,
          removedAt: new Date(),
        })
        .execute();
      await t.f.database
        .updateTable("personalTabs")
        .set({ computerId: removedDeviceId })
        .where("id", "=", removed)
        .execute();
      const person = { kind: "person", ownerId: t.run.userId } as const;
      const grouped = await t.service.organize(
        person,
        { tabIds: [removed, profileTab], group: { name: "Unavailable", color: "blue" } },
        "organize-removed",
      );
      for (const id of [removed, profileTab]) {
        await expect(t.service.activate(t.run.userId, id, `activate-${id}`)).rejects.toMatchObject({
          code: "not_found",
        });
      }
      await t.service.organize(
        t.actor,
        { tabIds: [removed, profileTab], group: null },
        "agent-organize-removed",
      );
      await t.f.database
        .updateTable("runs")
        .set({ accessMode: "approval-required" })
        .where("id", "=", t.run.runId)
        .execute();
      await expect(
        t.service.updateGroup(
          t.actor,
          { groupId: grouped.groups[0]!.groupId, name: "Denied" },
          "readonly-empty-group",
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      await t.f.database
        .updateTable("runs")
        .set({ accessMode: "full-access" })
        .where("id", "=", t.run.runId)
        .execute();
      expect(await t.service.close(person, [removed], "close-removed")).toEqual({
        closed: [removed],
        failed: [],
      });
      expect(await t.service.close(t.actor, [profileTab], "close-profile")).toEqual({
        closed: [profileTab],
        failed: [],
      });
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("says no to a deleted profile's tab for work, as for a missing profile, and the person still sees and closes it", async () => {
    const t = await fixture();
    try {
      await t.f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"browser":true,"apps":true,"files":true}'::jsonb` })
        .where("id", "=", DeviceIdSchema.parse(t.run.runnerId))
        .execute();
      // A profile at home on the Run's computer, matching what the store writes.
      const profile = await t.f.database
        .insertInto("browserProfiles")
        .values({
          archivedAt: null,
          id: createId("browserProfile"),
          name: "Work",
          ownerId: t.run.userId,
          homeRunnerId: t.run.runnerId,
          purpose: "person",
        })
        .returning(["id", "name"])
        .executeTakeFirstOrThrow();
      const id = await t.page(t.run.runnerId, "archived-profile");
      await t.f.database
        .updateTable("personalTabs")
        .set({ profileId: profile.id, profileName: profile.name })
        .where("id", "=", id)
        .execute();
      const person = { kind: "person", ownerId: t.run.userId } as const;
      const row = async () => (await t.store.get(t.run.userId, id))!;
      // Before archiving the Run reaches the tab.
      expect(await canReadTab(t.actor, await row(), t.f.database)).toBe(true);
      await authorizeTabTarget(t.actor, await row(), t.f.database);
      // Archive the profile row directly to verify tab authority still refuses any stale tab row
      // belonging to an archived profile.
      await t.f.database
        .updateTable("browserProfiles")
        .set({ archivedAt: new Date() })
        .where("id", "=", profile.id)
        .execute();
      expect(
        (await t.f.database
          .selectFrom("browserProfiles")
          .select("archivedAt")
          .where("id", "=", profile.id)
          .executeTakeFirstOrThrow())!.archivedAt,
      ).not.toBeNull();
      expect(await canReadTab(t.actor, await row(), t.f.database)).toBe(false);
      await expect(authorizeTabTarget(t.actor, await row(), t.f.database)).rejects.toMatchObject({
        code: "not_found",
        message: "Tab not found.",
      });
      expect((await t.service.list(t.actor, {})).tabs.map((tab) => tab.tabId)).not.toContain(id);
      // The person's own read is as before: the tab is listed, activation fails not_found like a
      // missing profile, and closing it still works.
      expect(await canReadTab(person, await row(), t.f.database)).toBe(true);
      expect((await t.service.list(person, {})).tabs.map((tab) => tab.tabId)).toContain(id);
      await expect(t.service.activate(t.run.userId, id, "activate-archived")).rejects.toMatchObject(
        { code: "not_found" },
      );
      expect(await t.service.close(person, [id], "close-archived")).toEqual({
        closed: [id],
        failed: [],
      });
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("shares one iPhone Device tab with approved Runs and cannot reacquire it after removal", async () => {
    const t = await fixture();
    try {
      const deviceId = createId("device");
      const home = await t.f.store.getDevice(await t.f.store.requireSelfDeviceId(t.run.runnerId));
      if (!home) throw new Error("Fixture Device missing");
      await t.f.database
        .insertInto("devices")
        .values({
          ...home,
          id: deviceId,
          name: "Travel iPhone",
          kind: "phone",
          platform: "ios",
          form: "phone",
          ownerKind: "user",
          ownerUserId: t.run.userId,
          accessPolicy: sql`'{"browser":false,"apps":true,"reach":"nobody","commands":false,"forwarding":false,"shares":[]}'::jsonb`,
        })
        .execute();
      const rule = (tools: "all" | "readOnly") =>
        chooseAccess(t.f.database, t.run.userId, {
          kind: "screen",
          deviceId,
          rule: "allow",
          tools: { kind: tools },
        });
      await rule("all");
      const person = { kind: "person", ownerId: t.run.userId } as const;
      const first = await t.service.open(
        person,
        { kind: "phone", computerId: deviceId },
        "phone-first",
      );
      const second = await t.service.open(
        person,
        { kind: "phone", computerId: deviceId },
        "phone-second",
      );
      expect(second.tab.tabId).toBe(first.tab.tabId);
      const acquisition = {
        ownerId: t.run.userId,
        runClaims: t.claims,
        kind: "phone" as const,
        computerId: deviceId,
        key: "phone-acquired",
        membershipRevision: (await t.store.snapshot(t.run.userId)).layout.revision,
      };
      expect(await t.service.acquired(acquisition)).toBe(first.tab.tabId);
      expect((await t.service.list(t.actor, {})).tabs).toMatchObject([
        { tabId: first.tab.tabId, computer: { computerId: deviceId, name: "Travel iPhone" } },
      ]);
      await rule("readOnly");
      await expect(t.service.authorizeBind(t.claims, first.tab.tabId)).resolves.toBeUndefined();
      await expect(
        t.service.acquired({ ...acquisition, key: "read-only-acquisition" }),
      ).rejects.toMatchObject({ code: "not_found" });
      await t.f.store.removeDevice(deviceId, t.run.userId);
      await expect(
        t.service.activate(t.run.userId, first.tab.tabId, "removed-view"),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        t.service.acquired({ ...acquisition, key: "removed-acquisition" }),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(t.service.authorizeBind(t.claims, first.tab.tabId)).rejects.toMatchObject({
        code: "not_found",
      });
      expect((await t.store.snapshot(t.run.userId)).rows).toHaveLength(1);
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("returns a late acquired handle without reopening membership closed after admission", async () => {
    const t = await fixture();
    try {
      const id = TabIdSchema.parse(`tab_${randomUUID()}`),
        windowId = WindowIdSchema.parse(`win_${randomUUID()}`);
      await t.store.open(
        {
          id,
          ownerId: t.run.userId,
          computerId: DeviceIdSchema.parse(t.run.runnerId),
          kind: "window",
          windowId,
          windowApp: { bundleId: "test.app", displayName: "Test", teamId: null },
          title: "Window",
          openedBy: "person",
        },
        "window",
        { kind: "window", computerId: DeviceIdSchema.parse(t.run.runnerId), windowId },
      );
      const membershipRevision = await t.capture()(t.run.userId);
      await t.store.close(t.run.userId, [id], "close-during-bind");
      // Native acquisition already checked its resource; isolate the membership race here.
      t.service.options.authorize = async () => {};
      expect(
        await t.service.acquired({
          ownerId: t.run.userId,
          runClaims: t.claims,
          computerId: await t.f.store.requireSelfDeviceId(t.run.runnerId),
          kind: "window",
          windowId,
          key: "late",
          membershipRevision,
        }),
      ).toBe(id);
      expect(await t.store.get(t.run.userId, id)).toBeNull();
      expect((await t.store.get(t.run.userId, id, true))?.closedAt).not.toBeNull();
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
  it("opens a plugin's page under a selected grant on that plugin, and no other plugin's", async () => {
    const t = await fixture();
    try {
      await t.f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"browser":true,"apps":true,"files":true}'::jsonb` })
        .where("id", "=", DeviceIdSchema.parse(t.run.runnerId))
        .execute();
      const plugin = async (name: string) => {
        const pluginId = `app_${randomUUID()}`,
          now = new Date();
        // The plugin's active version is checked at commit: both rows land in one transaction.
        await t.f.database.transaction().execute(async (tx) => {
          await tx
            .insertInto("plugins")
            .values({
              id: pluginId,
              ownerId: t.run.userId,
              source: { kind: "app", computerId: t.run.runnerId },
              namespace: null,
              description: null,
              activeVersion: 1,
              activeVersionBase: null,
              originConnectionId: null,
              name,
              createdAt: now,
              updatedAt: now,
              threadId: null,
              runId: null,
              creationKey: null,
              latestVersion: 1,
            })
            .execute();
          await tx
            .insertInto("pluginVersions")
            .values({
              pluginId,
              version: 1,
              pages: { sha256: "0".repeat(64), sizeBytes: 10 },
              pageSource: "pages",
              server: null,
              sandbox: null,
              packageDigest: null,
              packageFormat: null,
              packageManifest: null,
              createdByRun: null,
              publishCallerKey: null,
              publishKey: null,
              createdAt: now,
            })
            .execute();
        });
        return pluginId;
      };
      const granted = await plugin("Granted"),
        other = await plugin("Other");
      // The Run works for a connection whose selected grant names only the first plugin.
      const connections = new AgentConnectionStore(t.f.database);
      const connection = await connections.create({
        userId: t.run.userId,
        label: "Selected agent",
        clientName: "Selected agent",
        accessMode: "full-access",
        resource: "https://opensteer.test/mcp",
        expiresAt: new Date(Date.now() + 3_600_000),
        grant: {
          scope: "selected",
          tasks: true,
          resources: [
            {
              kind: "plugin",
              target: { kind: "installed", pluginId: granted },
              access: "read-write",
            },
          ],
        },
      });
      await connections.connect(connection.id, { accessHash: randomUUID() });
      await t.f.database
        .updateTable("threads")
        .set({ originConnectionId: connection.id })
        .where("id", "=", t.run.threadId)
        .execute();
      await t.f.database
        .updateTable("runs")
        .set({ connectionId: connection.id })
        .where("id", "=", t.run.runId)
        .execute();
      t.service.options.plugins.pages = async () =>
        new Map([[granted, { name: "Granted", state: "open" }]]);
      const opened = await t.service.open(
        t.actor,
        { kind: "plugin", pluginId: granted },
        "granted",
      );
      expect(opened.tab).toMatchObject({ kind: "plugin", title: "Granted", state: "open" });
      await expect(
        t.service.open(t.actor, { kind: "plugin", pluginId: other }, "other"),
      ).rejects.toMatchObject({ code: "not_found" });
    } finally {
      t.service.dispose();
      await t.f.close();
    }
  });
});

integration("tab projection database cost", () => {
  it("uses one batched owner projection and one native RPC for a changed row across two reads", async () => {
    const f = await createStoreFixture(),
      run = await f.startRunFixture("tab-projection-cost");
    let queries = 0,
      nativeRPCs = 0;
    const database = f.database.withPlugin({
      transformQuery: ({ node }) => {
        queries++;
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    const store = new TabStore(database),
      rows: TabId[] = [];
    const snapshots = vi.spyOn(store, "snapshot"),
      targeted = vi.spyOn(store, "rows");
    for (let index = 0; index < 40; index++) {
      const id = TabIdSchema.parse(`tab_${randomUUID()}`),
        windowId = WindowIdSchema.parse(`win_${randomUUID()}`);
      await store.open(
        {
          id,
          ownerId: run.userId,
          computerId: DeviceIdSchema.parse(run.runnerId),
          kind: "window",
          windowId,
          windowApp: { bundleId: "test.app", displayName: "Test", teamId: null },
          title: `Window ${index}`,
          openedBy: "person",
        },
        `open-${index}`,
        { kind: "window", computerId: DeviceIdSchema.parse(run.runnerId), windowId },
      );
      rows.push(id);
    }
    const unused = async (): Promise<never> => {
      throw new Error("Unexpected action");
    };
    const service = new TabService({
      store,
      devices: f.store,
      pages: {
        open: unused,
        state: unused,
        activate: unused,
        bind: unused,
        closeViewers: async () => {},
      },
      nativeTargets: {
        resolveWindow: unused,
        windowState: async () => {
          nativeRPCs++;
          return { state: "asleep", usedBy: [] };
        },
        phoneState: unused,
        openOwnerView: unused,
        closeOwnerViews: async () => {},
        onTargetAcquired: () => () => {},
      },
      plugins: { page: unused, pages: unused },
      computer: async (owner, id, db) => ({
        ...(await tabComputer(owner, id, db)),
        connected: true,
      }),
      computers: async (owner, ids, db, admittedOwner) =>
        new Map(
          [...(await tabComputers(owner, ids, db, admittedOwner))].map(([id, value]) => [
            id,
            { ...value, connected: true },
          ]),
        ),
      canRead: canReadTab,
      readAuthority: tabReadAuthority,
      writeAuthority: tabWriteAuthority,
      readableWork: async () => new Set(),
      authorize: authorizeTabTarget,
      authorizeMembership: authorizeTabActor,
      onError: (error) => {
        throw error;
      },
    });
    const actor = { kind: "person", ownerId: run.userId } as const;
    const projectForDevices = () => Promise.all([service.project(actor), service.project(actor)]);
    try {
      await projectForDevices();
      expect(nativeRPCs).toBe(40);
      await database
        .updateTable("personalTabs")
        .set({ title: "Changed", updatedAt: new Date() })
        .where("id", "=", rows[0]!)
        .execute();
      queries = 0;
      nativeRPCs = 0;
      snapshots.mockClear();
      targeted.mockClear();
      service.changed(run.userId, [rows[0]!]);
      const projections = await projectForDevices();
      expect(snapshots).not.toHaveBeenCalled();
      expect(targeted).toHaveBeenCalledExactlyOnceWith(run.userId, [rows[0]!]);
      expect(await targeted.mock.results[0]!.value).toHaveLength(1);
      expect(nativeRPCs, "rows projected through the native state port").toBe(1);
      // Both viewers are checked independently. The shared projection admits
      // the owner once and reads the changed row and its device once each.
      expect(queries).toBe(5);
      for (const { tabs } of projections)
        expect(tabs.find((tab) => tab.tabId === rows[0])).toMatchObject({ title: "Changed" });
    } finally {
      service.dispose();
      await f.close();
    }
  });
});
