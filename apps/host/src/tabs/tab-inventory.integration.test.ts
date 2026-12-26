import {
  BrowserSessionIdSchema,
  TabIdSchema,
  createId,
  tabsMaxPerOwner,
  type TabGroupId,
  type TabId,
} from "@opensteer/core";
import { HttpHostClient, type WebSocketClient } from "@opensteer/client/host";
import { pluginListLimit, TabStore } from "@opensteer/database";
import { authorizedSyncState, withPersonalSyncRead } from "@opensteer/database/personal-sync-store";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import type { PersonalResourceDetailSchema } from "@opensteer/protocol/resources";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { z } from "zod";
import {
  startPrivateMachineHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";

/*
 * A person's tabs as their apps read them from a running Host. What can go wrong: one changed tab
 * costs a read of them all; a reader is told less than what changed, so its list is wrong for good;
 * a page of a long list belongs to another list than the page before it; a Host that cannot say what
 * changed says that nothing did.
 */
type Detail = z.infer<typeof PersonalResourceDetailSchema>;
type Read = { readonly cursor?: string; readonly since?: string };

describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL)("a person's tabs, read by an app", () => {
  const count = 130;
  const sessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
  let database: Awaited<ReturnType<typeof cloneTestDatabase>>;
  let host: PrivateMachineHost;
  let store: TabStore;
  let opened = 0;

  const binding = (tabId: TabId) => ({ lineageId: sessionId, sessionId, surfaceId: tabId });
  async function open(name = `bsf_${String(opened++).padStart(4, "0")}`) {
    const id = TabIdSchema.parse(name);
    await store.recordPage({
      id,
      computerId: await host.store.requireSelfDeviceId(host.hostingComputerId),
      ownerId: host.ownerId,
      kind: "page",
      title: `Page ${id}`,
      url: `https://${id.replace("_", "-").slice(0, 40)}.test/`,
      openedBy: "person",
      pageBinding: binding(id),
    });
    return id;
  }
  const retitle = (ids: readonly TabId[], title: string) =>
    store.updatePages(
      host.ownerId,
      ids.map((id) => ({
        generation: 1,
        binding: binding(id),
        descriptor: { title, url: `https://${id.replace("_", "-")}.test/`, loading: false },
        restoring: false,
      })),
    );
  const close = (id: TabId) => store.close(host.ownerId, [id], randomUUID());
  async function group(tabIds: TabId[], groupId?: TabGroupId) {
    const { layout } = await store.organize(
      host.ownerId,
      { tabIds, group: groupId ? { groupId } : { name: "Group", color: "blue" } },
      randomUUID(),
    );
    const item = layout.items.find(
      (each) => each.kind === "group" && each.group.tabIds.includes(tabIds[0]!),
    );
    if (item?.kind !== "group") throw new Error("The tabs are in no group");
    return item.group.groupId;
  }

  async function read(input: Read = {}, kind: "tab" | "tab-layout" = "tab"): Promise<Detail> {
    const answer = await host.api["resources.detail.get"]({ kind, ...input });
    if (!answer.ok) throw new Error(answer.error.message);
    return answer.data;
  }
  async function readWhole(first?: Detail) {
    const pages = [first ?? (await read())];
    while (pages.at(-1)!.next) pages.push(await read({ cursor: pages.at(-1)!.next! }));
    return pages;
  }
  const tabs = ({ data }: Detail) =>
    data.kind === "tab" || data.kind === "tab-layout" ? data.tabs.tabs : [];
  const titles = (pages: readonly Detail[]) =>
    new Map(pages.flatMap(tabs).map(({ tabId, title }) => [tabId, title]));

  beforeAll(async () => {
    database = await cloneTestDatabase("host");
    host = await startPrivateMachineHost(database.url, { logger: false });
    store = new TabStore(host.store.database);
    await host.store.createBrowserSession({
      id: sessionId,
      ownerId: host.ownerId,
      runnerId: host.hostingComputerId,
      origin: "agent",
      opener: { kind: "person", userId: host.ownerId },
      placementKey: "test",
      profileId: null,
      runtimeId: "test",
    });
    for (let at = 0; at < count; at++) await open();
  }, 120_000);
  afterAll(async () => {
    await host?.close();
    await database?.drop();
  }, 60_000);

  it("sends only what changed since the inventory a reader names", async () => {
    const pages = await readWhole();
    expect(pages.length).toBeGreaterThan(1);
    expect(titles(pages).size).toBe(opened);
    const [state, ...others] = new Set(pages.map((page) => page.state));
    expect(state).toEqual(expect.any(String));
    expect(others).toEqual([]);

    const nothing = await read({ since: state! });
    expect(nothing).toMatchObject({ next: null, removed: [], state });
    expect(tabs(nothing)).toEqual([]);

    const [renamed, gone] = [...titles(pages).keys()] as [TabId, TabId];
    await retitle([renamed], "Renamed");
    const one = await read({ since: state! });
    expect(tabs(one).map(({ tabId, title }) => [tabId, title])).toEqual([[renamed, "Renamed"]]);
    expect(one).toMatchObject({ next: null, removed: [] });
    expect(one.state).not.toBe(state);

    await close(gone);
    const added = await open();
    const two = await read({ since: one.state! });
    expect(tabs(two).map(({ tabId }) => tabId)).toEqual([added]);
    expect(two.removed).toEqual([gone]);
    // A reader further behind is told all of it at once.
    const both = await read({ since: state! });
    expect(new Set(tabs(both).map(({ tabId }) => tabId))).toEqual(new Set([renamed, added]));
    expect(both.removed).toEqual([gone]);
  });

  it("tells of a closed tab however long its ID is", async () => {
    const id = await open(`bsf_${"a".repeat(508)}`);
    const { state } = (await readWhole())[0]!;
    await close(id);
    expect((await read({ since: state! })).removed).toEqual([id]);
  });

  it("serves the rest of the list a read began with, whatever changes meanwhile", async () => {
    const first = await read();
    const last = [...titles(await readWhole()).keys()].at(-1)! as TabId;
    const title = `While reading ${randomUUID()}`;
    await retitle([last], title);
    const pages = await readWhole(first);
    expect(new Set(pages.map(({ state }) => state)).size).toBe(1);
    expect(titles(pages).size).toBe(titles(await readWhole()).size);
    expect(titles(pages).get(last)).not.toBe(title);
    // What it missed is what it is told next.
    const next = await read({ since: first.state! });
    expect(tabs(next).map(({ tabId, title: named }) => [tabId, named])).toEqual([[last, title]]);
  });

  it("sends the whole list when it cannot say what changed, or too much did", async () => {
    const unknown = await read({ since: "another-boot:1" });
    expect(unknown.removed).toBeUndefined();
    expect(titles(await readWhole(unknown)).size).toBe(titles(await readWhole()).size);

    const held = await readWhole();
    const ids = [...titles(held).keys()] as TabId[];
    const title = `All ${randomUUID()}`;
    for (let at = 0; at < 110; at += 10) await retitle(ids.slice(at, at + 10), title);
    const many = await read({ since: held[0]!.state! });
    expect(many.removed).toBeUndefined();
    const now = titles(await readWhole(many));
    expect(now.size).toBe(ids.length);
    expect([...now.values()].filter((each) => each === title)).toHaveLength(110);
  });

  it("serves the order of every tab as one page", async () => {
    const layout = await read({}, "tab-layout");
    expect(layout.next).toBeNull();
    const items = layout.data.kind === "tab-layout" ? layout.data.tabs.layout.items : [];
    expect(items).toHaveLength(titles(await readWhole()).size);
  });

  it("keeps an app's list as the Host's while tabs change, reading one short page a change", async () => {
    const reads: { readonly since: boolean; readonly bytes: number }[] = [];
    const client = new HttpHostClient({
      baseUrl: host.origin,
      fetch: async (url, init) => {
        const response = await fetch(url, {
          ...init,
          headers: { ...Object.fromEntries(new Headers(init?.headers)), ...host.ownerHeaders },
        });
        const asked = new URL(String(url)).searchParams.get("input");
        const input = asked ? (JSON.parse(asked) as { kind?: string; since?: string }) : {};
        if (input.kind === "tab") {
          const bytes = (await response.clone().arrayBuffer()).byteLength;
          reads.push({ since: input.since !== undefined, bytes });
        }
        return response;
      },
      webSocketFactory: (url) =>
        new WebSocket(url, { headers: host.ownerHeaders }) as unknown as WebSocketClient,
    });
    const stop = client.watchPersonalResource("tab", () => undefined);
    const shown = () =>
      new Map([...client.getSnapshot().tabs.rows.values()].map((tab) => [tab.tabId, tab.title]));
    const matches = async () => {
      const expected = titles(await readWhole());
      await vi.waitFor(() => expect(shown()).toEqual(expected), { timeout: 20_000, interval: 25 });
    };
    try {
      await client.load();
      await matches();
      reads.length = 0;
      const [renamed, gone] = [...shown().keys()] as [TabId, TabId];
      await retitle([renamed], "Seen by the app");
      await matches();
      await close(gone);
      await matches();
      await open();
      await matches();
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every(({ since }) => since)).toBe(true);
      expect(Math.max(...reads.map(({ bytes }) => bytes))).toBeLessThan(4_096);
    } finally {
      stop();
      client.dispose();
    }
  });

  it("reads a group once, however many of its tabs are listed", async () => {
    const ids = [await open(), await open(), await open()];
    const groupId = await group(ids);
    let rows = 0;
    const database = host.store.database.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        rows += result.rows.filter((row) => row.groupId === groupId).length;
        return result;
      },
    });
    const listed = await host.runtime.tabs.resourceTabs(host.ownerId, database, {
      limit: tabsMaxPerOwner,
    });
    const groups = new Map(listed.map(({ id, tab }) => [id, tab?.groupId]));
    expect(ids.map((id) => groups.get(id))).toEqual([groupId, groupId, groupId]);
    expect(rows).toBe(1);
  });

  it("asks once for the plugins of all its tabs, however many are open", async () => {
    let statements = 0;
    const database = host.store.database.withPlugin({
      transformQuery: ({ node }) => {
        statements++;
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    const computerId = await host.store.requireSelfDeviceId(host.hostingComputerId);
    const plugins = async (count: number) => {
      const now = new Date();
      const rows = Array.from({ length: count }, () => ({
        id: createId("tab"),
        ownerId: host.ownerId,
        kind: "plugin" as const,
        computerId,
        title: "Removed plugin",
        pluginId: `app_${randomUUID()}`,
        openedBy: sql<"person">`'"person"'::jsonb`,
        createdAt: now,
        updatedAt: now,
      }));
      if (count) await host.store.database.insertInto("personalTabs").values(rows).execute();
      try {
        statements = 0;
        const listed = await host.runtime.tabs.resourceTabs(host.ownerId, database, {
          limit: tabsMaxPerOwner,
        });
        const asked = new Set(rows.map(({ id }) => id));
        const shown = listed.flatMap(({ id, tab }) =>
          asked.has(id) ? [tab?.unavailableCode] : [],
        );
        expect(shown).toEqual(rows.map(() => "plugin-no-page"));
        return statements;
      } finally {
        if (count)
          await host.store.database
            .deleteFrom("personalTabs")
            .where(
              "id",
              "in",
              rows.map(({ id }) => id),
            )
            .execute();
      }
    };
    await open();
    const without = await plugins(0);
    const more: number[] = [];
    for (const count of [1, 4, pluginListLimit + 1]) more.push((await plugins(count)) - without);
    expect(more).toEqual([1, 1, 2]);
  });

  it("shows tabs that move to another group while it reads all where they were, then all moved", async () => {
    const pair = [await open(), await open()];
    const from = await group(pair);
    const to = await group([await open()]);
    const groups = (read: readonly { readonly tabId: TabId; readonly groupId: unknown }[]) =>
      read.flatMap(({ tabId, groupId }) => (pair.includes(tabId) ? [groupId] : []));
    const { state } = await read();
    // Another request moves them: it holds no connection of this read.
    const fixed = Promise.withResolvers<void>();
    const moving = fixed.promise.then(() => group(pair, to));
    const during = await withPersonalSyncRead(host.store.database, async (tx) => {
      // The first statement fixes what this read sees.
      await authorizedSyncState(tx, host.ownerId);
      fixed.resolve();
      await moving;
      return host.runtime.tabs.resourceTabs(host.ownerId, tx, { limit: tabsMaxPerOwner });
    });
    expect(groups(during.flatMap(({ tab }) => (tab ? [tab] : [])))).toEqual([from, from]);
    const moved = await read({ since: state! });
    expect(new Set(tabs(moved).map(({ tabId }) => tabId))).toEqual(new Set(pair));
    expect(groups(tabs(moved))).toEqual([to, to]);
  });
});
