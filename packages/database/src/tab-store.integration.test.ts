import {
  BrowserPageContentPartSchema,
  DeviceIdSchema,
  RunnerIdSchema,
  TabIdSchema,
  WindowIdSchema,
  createId,
  isRaisedBeforeEffect,
  noBrowserSessionId,
  pinnedTabIds,
  pinnedTabsMax,
  tabLayoutIds,
  type AgentGrant,
  type BrowserProfileId,
  type PageBinding,
  type TabId,
  type TabTarget,
} from "@opensteer/core";
import { createBrowserSessionId } from "@opensteer/protocol";
import { sql } from "kysely";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createDatabase } from "./connection.js";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { personalFixtureOwner } from "./personal-run-fixture.test-support.js";
import { cloneTestDatabase, ownTestDatabaseProducer } from "./test-database.test-support.js";
import { OpensteerStore } from "./store.js";
import { grantedContent, ungrantedPlaceText } from "./agent-grant-targets.js";
import { createBrowserSession, listBrowserSessions } from "./browser-session-store.js";
import {
  TabStore,
  tabMutationMeta,
  type LocalTabSyncInput,
  type PageWrite,
  type TabWrite,
} from "./tab-store.js";

// The integration launcher supplies an isolated PostgreSQL database.
const integration = process.env.OPENSTEER_TEST_DATABASE_URL ? describe : describe.skip;
const id = () => TabIdSchema.parse(`tab_${randomUUID()}`);

/** What a caller asks for to open `tab`. */
function targetOf(tab: TabWrite): TabTarget {
  switch (tab.kind) {
    case "page":
      return tab.profileId
        ? { kind: "page", url: tab.url!, profileId: tab.profileId }
        : { kind: "page", url: tab.url!, guest: true };
    case "window":
      return { kind: "window", computerId: tab.computerId, windowId: tab.windowId! };
    case "plugin":
      return { kind: "plugin", pluginId: tab.pluginId! };
    default:
      return { kind: "phone", computerId: tab.computerId };
  }
}
const openTab = (tabs: TabStore, tab: TabWrite, key: string) => tabs.open(tab, key, targetOf(tab));

/** A device's own report of its tabs, as `tab.syncLocal` carries it. */
const syncLocal = (tabs: TabStore, input: LocalTabSyncInput, key: string) =>
  tabs.syncLocal(input, {
    key,
    type: "tab.syncLocal",
    asked: {
      runnerId: RunnerIdSchema.parse(input.computerId),
      tabs: input.tabs.map(({ profileName: _profileName, ...tab }) => tab),
      ...(input.closedTabs ? { closedTabs: input.closedTabs } : {}),
      ...(input.closedTabIds ? { closedTabIds: [...input.closedTabIds] } : {}),
    },
  });
integration("workspace tabs", () => {
  async function fixture() {
    const clone = await cloneTestDatabase("host");
    const { legacy, database } = await ownTestDatabaseProducer(clone.url, async () => {
      const legacy = createDatabase({ connectionString: clone.url });
      const database = createDatabase<DatabaseSchema>({ connectionString: clone.url });
      return {
        legacy,
        database,
        close: async () => {
          await database.destroy();
          await legacy.destroy();
        },
      };
    });
    const { userId: ownerId } = await personalFixtureOwner(legacy, clone.url);
    const settings = await database
      .selectFrom("personalSettings")
      .select("agentHomeComputerId")
      .executeTakeFirstOrThrow();
    const computerId = settings.agentHomeComputerId;
    const tabs = new TabStore(database);
    const write = (
      kind: "phone" | "plugin" | "window" | "page",
      extra: Partial<TabWrite> = {},
    ): TabWrite => ({
      id: id(),
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind,
      title: kind,
      openedBy: "person",
      ...extra,
    });
    return { database, legacy, ownerId, computerId, tabs, write };
  }
  it("keeps one mixed layout and singleton identity across concurrent opens, close, replay and reopen", async () => {
    const { tabs, write, ownerId, database } = await fixture();
    const phone = write("phone", {
        id: TabIdSchema.parse("tab_00000000-0000-4000-8000-000000000000"),
      }),
      app = write("plugin", { pluginId: `app_${randomUUID()}` });
    const window = write("window", {
      windowId: WindowIdSchema.parse(`win_${randomUUID()}`),
      windowApp: { bundleId: "test.app", displayName: "Test", teamId: null },
    });
    const results = await Promise.all([
      openTab(tabs, phone, "phone-a"),
      openTab(tabs, { ...phone, id: id() }, "phone-b"),
      openTab(tabs, app, "app"),
      openTab(tabs, window, "window"),
    ]);
    expect(results[0]!.tabIds).toEqual(results[1]!.tabIds);
    // Either concurrent open may win, and its id becomes the phone's.
    const phoneId = results[0]!.tabIds[0]!;
    const ids = [phoneId, app.id, window.id];
    const grouped = await tabs.organize(
      ownerId,
      { tabIds: ids, group: { name: "Work", color: "blue" } },
      "group",
    );
    expect(tabLayoutIds(grouped.layout)).toEqual(ids);
    const group = grouped.layout.items[0]!;
    expect(group.kind).toBe("group");
    const first = await tabs.resourceTabs(database, ownerId, { limit: 2 });
    const next = await tabs.resourceTabs(database, ownerId, { limit: 2, after: first[1]!.id });
    expect([...first, ...next].map(({ id }) => id)).toEqual([...ids].sort());
    expect(await tabs.resourceLayout(database, ownerId, { after: 0, limit: 1 })).toEqual({
      revision: grouped.layout.revision,
      entries: [{ item: group, ordinal: 1 }],
    });
    expect(await tabs.resourceLayout(database, ownerId, { after: 1, limit: 1 })).toEqual({
      revision: grouped.layout.revision,
      entries: [],
    });
    expect([...(await tabs.resourceTabGroups(database, ownerId, [phoneId]))]).toEqual([
      [phoneId, group.kind === "group" ? group.group.groupId : null],
    ]);
    await tabs.close(ownerId, [app.id], "close");
    await expect(
      tabs.open(app, "late-open", targetOf(app), undefined, grouped.layout.revision),
    ).rejects.toMatchObject({ code: "conflict" });
    const closed = await tabs.get(ownerId, app.id, true);
    expect(closed).toMatchObject({ generation: 2, closedPosition: { beforeTabId: window.id } });
    await openTab(tabs, app, "app");
    expect(await tabs.get(ownerId, app.id)).toBeNull();
    const reopened = await tabs.reopen(ownerId, app.id, "reopen");
    expect(tabLayoutIds(reopened.layout)).toEqual(ids);
    expect(await tabs.get(ownerId, app.id)).toMatchObject({ id: app.id, generation: 3 });
    await tabs.close(ownerId, [phoneId], "close-phone");
    expect((await openTab(tabs, { ...phone, id: id() }, "reopen-phone")).tabIds).toEqual([phoneId]);
    expect(await tabs.get(ownerId, phoneId)).toMatchObject({ generation: 3 });
    expect((await tabs.snapshot(ownerId)).rows).toHaveLength(3);
  });
  it("moves whole groups, rejects stale anchors atomically, retains empty groups and dissolves in place", async () => {
    const { tabs, write, ownerId } = await fixture();
    const a = write("plugin", { pluginId: `app_${randomUUID()}` }),
      b = write("phone"),
      c = write("plugin", { pluginId: `app_${randomUUID()}` });
    await openTab(tabs, a, "a");
    await openTab(tabs, b, "b");
    await openTab(tabs, c, "c");
    const grouped = await tabs.organize(
      ownerId,
      { tabIds: [a.id, b.id], group: { name: "Mixed", color: "green" } },
      "group",
    );
    const item = grouped.layout.items[0]!;
    if (item.kind !== "group") throw new Error("Mixed group missing");
    const before = await tabs.snapshot(ownerId);
    await expect(
      tabs.organize(
        ownerId,
        { tabIds: [a.id], group: { groupId: item.group.groupId }, beforeTabId: c.id },
        "invalid",
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await tabs.snapshot(ownerId)).toEqual(before);
    await tabs.organize(
      ownerId,
      { tabIds: [b.id, a.id], group: { groupId: item.group.groupId }, beforeTabId: c.id },
      "move",
    );
    await tabs.close(ownerId, [a.id, b.id], "close");
    expect((await tabs.snapshot(ownerId)).layout.items[0]).toMatchObject({
      kind: "group",
      group: { tabIds: [] },
    });
    await tabs.deleteGroup(ownerId, item.group.groupId, "delete");
    await tabs.reopen(ownerId, a.id, "reopen");
    expect(tabLayoutIds((await tabs.snapshot(ownerId)).layout)).toEqual([c.id, a.id]);
  });
  /** A group of `count` app tabs, opened in order, with one more tab outside it. */
  async function groupOf(count: number) {
    const f = await fixture();
    const members = Array.from({ length: count }, () =>
      f.write("plugin", { pluginId: `app_${randomUUID()}` }),
    );
    const outside = f.write("plugin", { pluginId: `app_${randomUUID()}` });
    for (const [index, tab] of [...members, outside].entries())
      await openTab(f.tabs, tab, `open-${index}`);
    const grouped = await f.tabs.organize(
      f.ownerId,
      { tabIds: members.map((tab) => tab.id), group: { name: "Research", color: "blue" } },
      "group",
    );
    const item = grouped.layout.items.find((item) => item.kind === "group");
    if (item?.kind !== "group") throw new Error("The group was not made");
    return { ...f, members, outside, groupId: item.group.groupId };
  }
  const groupIn = (layout: Awaited<ReturnType<TabStore["snapshot"]>>["layout"], groupId: string) =>
    layout.items.find((item) => item.kind === "group" && item.group.groupId === groupId);

  describe("pinned tabs", () => {
    /** `count` app tabs, opened in order. */
    async function listed(count: number) {
      const f = await fixture();
      const ids = Array.from({ length: count }, () => id());
      for (const [index, tabId] of ids.entries())
        await openTab(
          f.tabs,
          f.write("plugin", { id: tabId, pluginId: `app_${randomUUID()}` }),
          `open-${index}`,
        );
      let calls = 0;
      const pin = (tabId: (typeof ids)[number], extra = {}) =>
        f.tabs.organize(
          f.ownerId,
          { tabIds: [tabId], group: null, pinned: true, ...extra },
          `pin-${calls++}`,
        );
      const layout = async () => (await f.tabs.snapshot(f.ownerId)).layout;
      return { ...f, ids, pin, layout };
    }

    it("keeps pins ahead of the list for every device, through closes, reopens and replays", async () => {
      const { tabs, ownerId, ids, pin, layout } = await listed(4);
      const [a, b, c, d] = ids as [TabId, TabId, TabId, TabId];
      await pin(c);
      const pinned = await pin(d, { beforeTabId: c });
      expect(pinnedTabIds(pinned.layout)).toEqual([d, c]);
      expect(tabLayoutIds(await layout())).toEqual([d, c, a, b]);
      expect(await tabs.isPinned(ownerId, d)).toBe(true);
      expect(await tabs.isPinned(ownerId, a)).toBe(false);
      // Undo brings a pin back as a pin, where it was.
      await tabs.close(ownerId, [d], "close-pin");
      expect(pinnedTabIds(await layout())).toEqual([c]);
      expect(await tabs.isPinned(ownerId, d)).toBe(false);
      const reopened = await tabs.reopen(ownerId, undefined, "undo");
      expect(reopened.tabIds).toEqual([d]);
      expect(pinnedTabIds(reopened.layout)).toEqual([d, c]);
      // A retry answers as the first time and changes nothing.
      const replayed = await tabs.reopen(ownerId, undefined, "undo");
      expect(pinnedTabIds(replayed.layout)).toEqual([d, c]);
      expect((await layout()).revision).toBe(reopened.layout.revision);
      // An app from before pins moves one: it stays pinned.
      await tabs.organize(ownerId, { tabIds: [d], group: null }, "old-app");
      expect(pinnedTabIds(await layout())).toEqual([c, d]);
      await tabs.organize(
        ownerId,
        { tabIds: [c], group: null, pinned: false, beforeTabId: a },
        "unpin",
      );
      expect(pinnedTabIds(await layout())).toEqual([d]);
      expect(tabLayoutIds(await layout())).toEqual([d, c, a, b]);
    });

    it("refuses a thirteenth from a second device, and lists one that comes back to full pins", async () => {
      const { tabs, ownerId, ids, pin, layout } = await listed(pinnedTabsMax + 2);
      for (const tabId of ids.slice(0, pinnedTabsMax - 1)) await pin(tabId);
      // Two devices pin the last place at once: one has it.
      const [x, y] = ids.slice(pinnedTabsMax - 1) as [TabId, TabId];
      const raced = await Promise.allSettled([pin(x), pin(y)]);
      expect(raced.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(raced.find(({ status }) => status === "rejected")).toMatchObject({
        reason: { code: "conflict", message: "You can pin up to 12 tabs. Unpin one first." },
      });
      expect(pinnedTabIds(await layout())).toHaveLength(pinnedTabsMax);
      const gone = ids[0]!;
      await tabs.close(ownerId, [gone], "close");
      await pin(pinnedTabIds(await layout()).includes(x) ? y : x);
      const back = await tabs.reopen(ownerId, gone, "reopen");
      expect(pinnedTabIds(back.layout)).toHaveLength(pinnedTabsMax);
      expect(tabLayoutIds(back.layout)[pinnedTabsMax]).toBe(gone);
    });

    it("lists a tab opened from a pin, and reopens a singleton as the pin it was", async () => {
      const { tabs, ownerId, ids, pin, write, layout, database } = await listed(2);
      const [a, b] = ids as [TabId, TabId];
      const phone = write("phone");
      await openTab(tabs, phone, "phone");
      await pin(phone.id);
      const opened = write("plugin", { pluginId: `app_${randomUUID()}`, openerTabId: phone.id });
      await openTab(tabs, opened, "from-pin");
      expect(pinnedTabIds(await layout())).toEqual([phone.id]);
      expect(tabLayoutIds(await layout())).toEqual([phone.id, opened.id, a, b]);
      await tabs.close(ownerId, [phone.id], "close-phone");
      expect((await openTab(tabs, { ...phone, id: id() }, "open-again")).tabIds).toEqual([
        phone.id,
      ]);
      expect(pinnedTabIds(await layout())).toEqual([phone.id]);
      expect((await tabs.resourceTabs(database, ownerId, { limit: 10 })).length).toBe(4);
    });

    it("keeps a pinned page whose page ended, asleep, and closes any other with its page", async () => {
      const { tabs, ownerId, computerId, legacy, write, layout, pin } = await listed(0);
      const sessionId = createBrowserSessionId();
      await new OpensteerStore(legacy).createBrowserSession({
        id: sessionId,
        runnerId: computerId,
        ownerId,
        origin: "agent",
        opener: { kind: "person", userId: ownerId },
        placementKey: "test",
        profileId: null,
        runtimeId: "test",
      });
      const page = (tabId: TabId) =>
        write("page", {
          id: tabId,
          url: "https://calendar.example/",
          profileId: createId("browserProfile"),
          profileName: "Work",
          pageBinding: { lineageId: sessionId, sessionId, surfaceId: tabId },
        });
      const kept = id(),
        other = id(),
        guest = id();
      await openTab(tabs, page(kept), "kept");
      await openTab(tabs, page(other), "other");
      await openTab(tabs, { ...page(guest), profileId: null, profileName: null }, "guest");
      await pin(kept);
      await expect(pin(guest)).rejects.toMatchObject({ code: "bad_request" });
      const before = await layout();
      const ended = (tabId: TabId) => tabs.pageEnded(ownerId, tabId, async () => undefined);
      expect(await ended(kept)).toBe(false);
      expect(await layout()).toEqual(before);
      expect(await tabs.get(ownerId, kept)).toMatchObject({
        closedAt: null,
        pageBinding: null,
        generation: 2,
        url: "https://calendar.example/",
      });
      expect(await ended(other)).toBe(true);
      // A page that ended twice ended once, and neither ending leaves a receipt.
      expect(await ended(other)).toBe(false);
      expect(await ended(kept)).toBe(false);
      expect(tabLayoutIds(await layout())).toEqual([kept, guest]);
    });
  });

  it("closes a group's members as they are when it closes, a tab back by Undo Close included, and the group with them", async () => {
    const { tabs, ownerId, members, outside, groupId } = await groupOf(2);
    // The person closes one member and brings it back: it returns to its group.
    await tabs.close(ownerId, [members[0]!.id], "close-one");
    await tabs.reopen(ownerId, members[0]!.id, "undo");
    expect(groupIn((await tabs.snapshot(ownerId)).layout, groupId)).toMatchObject({
      group: { tabIds: expect.arrayContaining([members[0]!.id, members[1]!.id]) },
    });
    const closed = await tabs.closeGroup(ownerId, groupId, "close-group");
    expect([...closed.tabIds].sort()).toEqual(members.map((tab) => tab.id).sort());
    expect(groupIn(closed.layout, groupId)).toBeUndefined();
    expect(tabLayoutIds(closed.layout)).toEqual([outside.id]);
    // A replay of the same key changes nothing and answers the same.
    expect((await tabs.closeGroup(ownerId, groupId, "close-group")).tabIds.sort()).toEqual(
      closed.tabIds.sort(),
    );
  });

  it("closes a member the closing side never named: the group names its members, not the caller", async () => {
    const { tabs, ownerId, members, groupId, write } = await groupOf(2);
    // Another device moves a third tab into the group; the closing device never saw it.
    const late = write("plugin", { pluginId: `app_${randomUUID()}` });
    await openTab(tabs, late, "late");
    await tabs.organize(ownerId, { tabIds: [late.id], group: { groupId } }, "join");
    const closed = await tabs.closeGroup(ownerId, groupId, "close-group");
    expect([...closed.tabIds].sort()).toEqual([...members.map((tab) => tab.id), late.id].sort());
    expect(groupIn(closed.layout, groupId)).toBeUndefined();
    for (const id of closed.tabIds) expect(await tabs.get(ownerId, id)).toBeNull();
  });

  it("closes the group only while it holds exactly the members the person was shown: a tab that joined since refuses it (D4)", async () => {
    const { tabs, ownerId, members, groupId, write } = await groupOf(2);
    const shown = members.map((tab) => tab.id);
    // A third tab joins after the person read the card: the group changed, and nothing closes.
    const late = write("plugin", { pluginId: `app_${randomUUID()}` });
    await openTab(tabs, late, "late");
    await tabs.organize(ownerId, { tabIds: [late.id], group: { groupId } }, "join");
    await expect(
      tabs.closeGroup(ownerId, groupId, "close-shown", undefined, undefined, shown),
    ).rejects.toMatchObject({ code: "conflict" });
    for (const id of [...shown, late.id])
      expect(await tabs.get(ownerId, id)).toMatchObject({ closedAt: null });
    // As shown, it closes whole.
    const closed = await tabs.closeGroup(ownerId, groupId, "close-all", undefined, undefined, [
      ...shown,
      late.id,
    ]);
    expect([...closed.tabIds].sort()).toEqual([...shown, late.id].sort());
    expect(groupIn(closed.layout, groupId)).toBeUndefined();
  });

  it("refuses a close of shown members when the group no longer holds them all", async () => {
    const { tabs, ownerId, members, groupId } = await groupOf(2);
    await tabs.organize(ownerId, { tabIds: [members[0]!.id], group: null } as never, "leave");
    await expect(
      tabs.closeGroup(
        ownerId,
        groupId,
        "close-stale",
        undefined,
        undefined,
        members.map((tab) => tab.id),
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await tabs.get(ownerId, members[1]!.id)).not.toBeNull();
  });

  it("removes a group that is already empty", async () => {
    const { tabs, ownerId, members, outside, groupId } = await groupOf(2);
    // Closing every member one by one keeps the empty group, for Undo.
    await tabs.close(
      ownerId,
      members.map((tab) => tab.id),
      "close-each",
    );
    expect(groupIn((await tabs.snapshot(ownerId)).layout, groupId)).toMatchObject({
      group: { tabIds: [] },
    });
    const closed = await tabs.closeGroup(ownerId, groupId, "close-empty");
    expect(closed.tabIds).toEqual([]);
    expect(groupIn(closed.layout, groupId)).toBeUndefined();
    expect(tabLayoutIds(closed.layout)).toEqual([outside.id]);
  });

  it("keeps the group with a member that may not close, and closes the rest", async () => {
    const { tabs, ownerId, members, groupId } = await groupOf(3);
    const kept = members[1]!.id;
    const closed = await tabs.closeGroup(
      ownerId,
      groupId,
      "close-refused",
      undefined,
      (row) => row.id !== kept,
    );
    expect([...closed.tabIds].sort()).toEqual([members[0]!.id, members[2]!.id].sort());
    expect(groupIn(closed.layout, groupId)).toMatchObject({ group: { tabIds: [kept] } });
    expect(await tabs.get(ownerId, kept)).toMatchObject({ id: kept });
  });

  it("brings a tab of a closed group back with Undo Close as an open tab of its own, without the group", async () => {
    const { tabs, ownerId, members, outside, groupId } = await groupOf(2);
    await tabs.closeGroup(ownerId, groupId, "close-group");
    const reopened = await tabs.reopen(ownerId, members[1]!.id, "undo");
    expect(groupIn(reopened.layout, groupId)).toBeUndefined();
    expect(reopened.layout.items).toEqual([
      { kind: "tab", tabId: outside.id },
      { kind: "tab", tabId: members[1]!.id },
    ]);
    expect(await tabs.get(ownerId, members[1]!.id)).toMatchObject({ closedAt: null });
  });

  it("inserts roots at a group's first-member boundary and appends whole group blocks without an anchor", async () => {
    const { tabs, write, ownerId } = await fixture();
    const [a, b, c, d] = Array.from({ length: 4 }, () =>
      write("plugin", { pluginId: `app_${randomUUID()}` }),
    );
    for (const row of [a!, b!, c!, d!]) await openTab(tabs, row, row.id);
    const grouped = await tabs.organize(
      ownerId,
      { tabIds: [b!.id, c!.id], group: { name: "Block", color: "blue" } },
      "block",
    );
    const group = grouped.layout.items[1]!;
    if (group.kind !== "group") throw new Error("Block missing");
    const moved = await tabs.organize(
      ownerId,
      { tabIds: [d!.id], group: null, beforeTabId: b!.id },
      "root-before-group",
    );
    expect(moved.layout.items).toEqual([
      { kind: "tab", tabId: a!.id },
      { kind: "tab", tabId: d!.id },
      group,
    ]);
    await expect(
      tabs.organize(
        ownerId,
        { tabIds: [a!.id], group: null, beforeTabId: c!.id },
        "root-inside-group",
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    await tabs.organize(
      ownerId,
      { tabIds: [b!.id, c!.id], group: { groupId: group.group.groupId }, beforeTabId: a!.id },
      "group-first",
    );
    const appended = await tabs.organize(
      ownerId,
      { tabIds: [b!.id, c!.id], group: { groupId: group.group.groupId } },
      "group-last",
    );
    expect(appended.layout.items).toEqual(moved.layout.items);
    await tabs.close(ownerId, [b!.id, c!.id], "empty-group");
    const rootEnd = await tabs.organize(
      ownerId,
      { tabIds: [a!.id], group: null },
      "append-after-empty-group",
    );
    expect(rootEnd.layout.items).toMatchObject([
      { kind: "tab", tabId: d!.id },
      { kind: "group", group: { tabIds: [] } },
      { kind: "tab", tabId: a!.id },
    ]);
  });
  it("moves a group's first tab out to just before its own group", async () => {
    const { tabs, write, ownerId } = await fixture();
    const [a, b, c] = Array.from({ length: 3 }, () =>
      write("plugin", { pluginId: `app_${randomUUID()}` }),
    );
    for (const row of [a!, b!, c!]) await openTab(tabs, row, row.id);
    const grouped = await tabs.organize(
      ownerId,
      { tabIds: [b!.id, c!.id], group: { name: "Block", color: "blue" } },
      "block",
    );
    const group = grouped.layout.items[1]!;
    if (group.kind !== "group") throw new Error("Block missing");
    // The group's place is named by its first member that stays, as the UI sends it.
    const out = await tabs.organize(
      ownerId,
      { tabIds: [b!.id], group: null, beforeTabId: c!.id },
      "first-out",
    );
    expect(out.layout.items).toEqual([
      { kind: "tab", tabId: a!.id },
      { kind: "tab", tabId: b!.id },
      { kind: "group", group: { ...group.group, tabIds: [c!.id] } },
    ]);
  });
  it("returns the inserted page from the one authorized commit and never readmits its generation on replay", async () => {
    const { tabs, legacy, database, ownerId, computerId, write } = await fixture();
    const store = new OpensteerStore(legacy);
    const sessionId = createBrowserSessionId();
    await createBrowserSession(database, {
      id: sessionId,
      runnerId: computerId,
      ownerId,
      origin: "person",
      opener: { kind: "person", userId: ownerId },
      placementKey: "guest",
      profileId: null,
      runtimeId: "test",
    });
    const candidates = () =>
      listBrowserSessions(database, ownerId, { ready: { runnerId: computerId, profileId: null } });
    expect(await candidates()).toEqual([]);
    await store.transitionBrowserSession({ sessionId, state: "ready", from: ["starting"] });
    expect((await candidates()).map((row) => row.id)).toEqual([sessionId]);
    const tabId = id();
    const page = write("page", {
      id: tabId,
      pageBinding: { sessionId, lineageId: sessionId, surfaceId: tabId },
      url: "https://example.com/",
    });
    const asked = { kind: "page", guest: true, url: page.url! } as const;
    const sequence = async () =>
      Number(
        (await database.selectFrom("clientSyncState").select("sequence").executeTakeFirstOrThrow())
          .sequence,
      );
    const before = await sequence();
    await expect(
      tabs.open(
        page,
        "explicit",
        asked,
        async () => {
          throw new Error("revoked");
        },
        0,
      ),
    ).rejects.toThrow("revoked");
    expect(await tabs.get(ownerId, tabId)).toBeNull();
    const opened = await tabs.open(page, "explicit", asked, undefined, 0);
    expect(tabMutationMeta(opened).insertedPage).toEqual(await tabs.get(ownerId, tabId));
    expect(opened.layout).toEqual({ revision: 1, items: [{ kind: "tab", tabId }] });
    expect(await sequence()).toBe(before + 1);
    const closed = await tabs.close(ownerId, [tabId], "close");
    const replay = await tabs.open({ ...page, title: "Later" }, "explicit", asked, undefined, 0);
    // The same tab as first answered, beside the list as it is now.
    expect(replay).toEqual({ tabIds: opened.tabIds, layout: closed.layout });
    expect(tabMutationMeta(replay).insertedPage).toBeUndefined();
    expect(tabMutationMeta(replay).replayed).toBe(true);
    await expect(tabs.open(page, "late", asked, undefined, 0)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      tabs.open({ ...page, freshPage: true }, "racing-close", asked, undefined, 0),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      tabs.open(page, "current", asked, undefined, closed.layout.revision),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(tabs.open(page, "descriptor", asked)).rejects.toMatchObject({
      code: "not_found",
    });
    const reused = await tabs
      .open(page, "explicit", { ...asked, url: "https://other.test/" })
      .catch((error: unknown) => error);
    expect(reused).toMatchObject({ code: "conflict" });
    // Its page opened before the store was asked, so nothing may say this attempt did nothing.
    expect(isRaisedBeforeEffect(reused)).toBe(false);
    expect(await tabs.get(ownerId, tabId)).toBeNull();
    expect(await sequence()).toBe(before + 2);
  });
  it("records a page the browser reports once, whatever it shows by then, and never reopens its closed tab", async () => {
    const { tabs, database, ownerId, computerId, write } = await fixture();
    const profileId = createId("browserProfile");
    await sql`insert into browser_profiles(id,owner_id,name) values (${profileId},${ownerId},'Work')`.execute(
      database,
    );
    const session = async (profile: typeof profileId | null) => {
      const sessionId = createBrowserSessionId();
      await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
        values (${sessionId},${sessionId},'person',${profile},'test',${computerId},'browser','ready')`.execute(
        database,
      );
      return sessionId;
    };
    const reported = (
      sessionId: PageBinding["sessionId"],
      profile: typeof profileId | null,
    ): PageWrite => {
      const tabId = id();
      return {
        ...write("page", { id: tabId, title: "", url: "https://bank.test/private?token=abc" }),
        kind: "page",
        favicon:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7i8AAAAASUVORK5CYII=",
        profileId: profile,
        profileName: profile && "Work",
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: tabId },
      };
    };
    const saved = reported(await session(profileId), profileId),
      guest = reported(await session(null), null);
    // Reported at once by two who both saw it: one tab, and its title as it was first written.
    const [first, second] = await Promise.all([
      tabs.recordPage(saved),
      tabs.recordPage({ ...saved, title: "My private page", url: "https://bank.test/later" }),
    ]);
    expect(second).toEqual(first);
    const again = await tabs.recordPage({ ...saved, title: "Renamed since" });
    expect(again).toEqual(first);
    expect(again).toEqual(await tabs.get(ownerId, saved.id));
    await tabs.recordPage(guest);
    expect(tabLayoutIds((await tabs.snapshot(ownerId)).layout)).toEqual([saved.id, guest.id]);
    // Refused where its session or its owner's authority is, and then nothing is written.
    await expect(
      tabs.recordPage(reported(saved.pageBinding.sessionId, profileId), async () => {
        throw new Error("revoked");
      }),
    ).rejects.toThrow("revoked");
    await tabs.close(ownerId, [saved.id, guest.id], "close-both");
    const closed = await tabs.snapshot(ownerId);
    expect(await tabs.recordPage(saved)).toMatchObject({
      id: saved.id,
      closedAt: expect.any(Date),
      pageBinding: null,
    });
    expect(await tabs.recordPage(guest)).toBeNull();
    expect(await tabs.snapshot(ownerId)).toEqual(closed);
    // The pages were nobody's request: the one receipt is the close's, and it names ids alone.
    const receipts = await database.selectFrom("commands").select(["type", "payload"]).execute();
    expect(receipts).toEqual([
      {
        type: "tab.close",
        payload: {
          request: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
          result: { tabIds: expect.arrayContaining([saved.id, guest.id]) },
        },
      },
    ]);
  });

  it("keeps no address, title or tab list in any request's receipt", async () => {
    const { tabs, database, ownerId, computerId, write } = await fixture();
    const profileId = createId("browserProfile");
    await sql`insert into browser_profiles(id,owner_id,name) values (${profileId},${ownerId},'Work')`.execute(
      database,
    );
    const sessionId = createBrowserSessionId();
    await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
      values (${sessionId},${sessionId},'person',${profileId},'personal',${computerId},'browser','ready')`.execute(
      database,
    );
    const tabId = id();
    const page = write("page", {
      id: tabId,
      title: "Secret title",
      url: "https://secret.test/typed",
      profileId,
      profileName: "Work",
      pageBinding: { lineageId: sessionId, sessionId, surfaceId: tabId },
    });
    await openTab(tabs, page, "open");
    const local = id();
    const report = {
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      tabs: [
        {
          tabId: local,
          profileId,
          profileName: "Work",
          title: "Secret phone title",
          url: "https://secret.test/phone",
        },
      ],
    };
    const synced = await syncLocal(tabs, report, "sync");
    const grouped = await tabs.organize(
      ownerId,
      { tabIds: [tabId, local], group: { name: "Secret group", color: "blue" } },
      "group",
    );
    const item = grouped.layout.items[0]!;
    if (item.kind !== "group") throw new Error("The group was not made");
    const { groupId } = item.group;
    await tabs.updateGroup(ownerId, { groupId, name: "Secret rename" }, "rename");
    await tabs.closeGroup(ownerId, groupId, "close-group", undefined, (row) => row.id !== local);
    await tabs.deleteGroup(ownerId, groupId, "delete-group");
    await tabs.reopen(ownerId, tabId, "reopen");
    // Each is still answered as it first was, from ids and the list as it is now.
    const now = (await tabs.snapshot(ownerId)).layout;
    expect(await openTab(tabs, { ...page, title: "Changed since" }, "open")).toEqual({
      tabIds: [tabId],
      layout: now,
    });
    expect(await syncLocal(tabs, report, "sync")).toEqual({ ...synced, layout: now });
    expect(await tabs.closeGroup(ownerId, groupId, "close-group")).toEqual({
      tabIds: [tabId],
      keptTabIds: [local],
      layout: now,
    });
    const receipts = await database.selectFrom("commands").select(["type", "payload"]).execute();
    expect(receipts.map(({ type }) => type).sort()).toEqual([
      "tab.group.close",
      "tab.group.delete",
      "tab.group.update",
      "tab.open",
      "tab.organize",
      "tab.reopen",
      "tab.syncLocal",
    ]);
    expect(JSON.stringify(receipts)).not.toMatch(/secret|layout|items/iu);
  });

  it("commits one descriptor revision per batch, fencing stale generations and ignoring no-ops", async () => {
    const { tabs, legacy, database, ownerId, computerId, write } = await fixture();
    const sessionId = createBrowserSessionId();
    await new OpensteerStore(legacy).createBrowserSession({
      id: sessionId,
      runnerId: computerId,
      ownerId,
      origin: "agent",
      opener: { kind: "person", userId: ownerId },
      placementKey: "test",
      profileId: null,
      runtimeId: "test",
    });
    const sequence = async () =>
      Number(
        (await database.selectFrom("clientSyncState").select("sequence").executeTakeFirstOrThrow())
          .sequence,
      );
    const ids = [id(), id(), id()].sort();
    const updates = ids.map((surfaceId, index) => ({
      binding: { sessionId, lineageId: sessionId, surfaceId },
      generation: index === 1 ? 2 : 1,
      descriptor: { title: "Changed", url: "https://example.com/new" },
    }));
    for (const { binding } of updates)
      await openTab(
        tabs,
        write("page", { id: binding.surfaceId, pageBinding: binding, url: "https://example.com/" }),
        binding.surfaceId,
      );
    const before = await sequence();
    const batch = await tabs.updatePages(ownerId, updates.reverse());
    expect(batch.changed).toEqual([ids[0], ids[2]]);
    expect(batch.unmatched).toEqual(new Set([ids[1]]));
    expect(
      (await tabs.resourceTabs(database, ownerId, { limit: 3 })).map((row) => row.title),
    ).toEqual(["Changed", "page", "Changed"]);
    expect((await tabs.updatePages(ownerId, updates)).changed).toEqual([]);
    expect(await sequence()).toBe(before + 1);
    await expect(
      tabs.updatePages(ownerId, [
        updates[0]!,
        {
          ...updates[1]!,
          binding: { ...updates[1]!.binding, sessionId: createBrowserSessionId() },
        },
      ]),
    ).rejects.toMatchObject({ code: "bad_request" });
  });
  describe("a page change", () => {
    const start = { title: "Start", url: "https://example.com/start" };
    const next = { title: "Next", url: "https://example.com/next" };

    /** `count` open pages of one browser, by ascending ID, and a second Home on their database. */
    async function pages(count: number) {
      const f = await fixture();
      const { database, ownerId, tabs } = f;
      const profileId = createId("browserProfile");
      const sessionId = createBrowserSessionId();
      await sql`insert into browser_profiles(id,owner_id,name) values (${profileId},${ownerId},'Work')`.execute(
        database,
      );
      await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
        values (${sessionId},${sessionId},'person',${profileId},'personal',${f.computerId},'browser','ready')`.execute(
        database,
      );
      const ids = Array.from({ length: count }, id).sort();
      const binding = (surfaceId: TabId) => ({ sessionId, lineageId: sessionId, surfaceId });
      for (const tabId of ids)
        await tabs.recordPage({
          ...f.write("page", { ...start, id: tabId, profileId, profileName: "Work" }),
          kind: "page",
          pageBinding: binding(tabId),
        });
      const change = (tabIds: readonly TabId[], descriptor = next, home = tabs) =>
        home.updatePages(
          ownerId,
          tabIds.map((tabId) => ({ generation: 1, binding: binding(tabId), descriptor })),
        );
      const group = async (name: string, tabIds: TabId[]) => {
        const { layout } = await tabs.organize(
          ownerId,
          { tabIds, group: { name, color: "blue" } },
          name,
        );
        const item = layout.items.find((item) => item.kind === "group" && item.group.name === name);
        if (item?.kind !== "group") throw new Error("The group was not made");
        return item.group.groupId;
      };
      /** The other Home shares the database with this one, and nothing in memory. */
      const other = new TabStore(f.legacy);
      return { ...f, sessionId, ids, change, group, other };
    }

    /** Both writers are at the database before either may write; the first to arrive goes first. */
    async function race<Change, Rival>(
      { database }: Awaited<ReturnType<typeof fixture>>,
      changeFirst: boolean,
      change: () => Promise<Change>,
      rival: () => Promise<Rival>,
    ): Promise<[Change, Rival]> {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const gate = database.transaction().execute(async (tx) => {
        await tx.selectFrom("clientSyncState").select("sequence").forNoKeyUpdate().execute();
        held.resolve();
        await release.promise;
      });
      const waiting = (count: number) =>
        vi.waitFor(
          async () => {
            const { rows } = await sql<{ count: number }>`select count(*)::integer as count
              from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`.execute(database);
            expect(rows[0]!.count).toBe(count);
          },
          { timeout: 5_000, interval: 10 },
        );
      let changing: Promise<Change> | undefined;
      let rivalling: Promise<Rival> | undefined;
      try {
        await Promise.race([held.promise, gate]);
        if (changeFirst) changing = change();
        else rivalling = rival();
        await waiting(1);
        changing ??= change();
        rivalling ??= rival();
        await waiting(2);
      } finally {
        release.resolve();
        await Promise.allSettled([gate, changing, rivalling]);
      }
      return Promise.all([changing, rivalling]);
    }

    it("locks its tabs under the sync lock, and never the layout", async () => {
      const { change, ids } = await pages(2);
      const locks: string[] = [];
      const layouts: string[] = [];
      const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
      const trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
        this: pg.Client,
        ...args: unknown[]
      ) {
        const first = args[0] as string | { readonly text: string };
        const text = typeof first === "string" ? first : first.text;
        if (text.includes("tab_layouts")) layouts.push(text);
        if (/for (?:no key )?update/u.test(text)) locks.push(/from "(\w+)"/u.exec(text)![1]!);
        return Reflect.apply(query, this, args) as never;
      });
      try {
        // The lock-order checker sends locking reads of its own.
        await withLockOrderMode("off", async () => {
          expect((await change(ids)).changed).toEqual(ids);
        });
      } finally {
        trace.mockRestore();
      }
      expect(locks).toEqual(["client_sync_state", "personal_tabs"]);
      expect(layouts).toEqual([]);
    });

    describe.each([
      { order: "first", changeFirst: true },
      { order: "second", changeFirst: false },
    ])("that comes $order", ({ changeFirst }) => {
      it("never reaches a tab another Home closed", async () => {
        const f = await pages(1);
        const [tabId] = f.ids as [TabId];
        const [change] = await race(
          f,
          changeFirst,
          () => f.change([tabId]),
          () => f.other.close(f.ownerId, [tabId], "close"),
        );
        expect(change).toEqual(
          changeFirst
            ? { changed: [tabId], unmatched: new Set() }
            : { changed: [], unmatched: new Set([tabId]) },
        );
        expect(await f.tabs.get(f.ownerId, tabId, true)).toMatchObject({
          ...(changeFirst ? next : start),
          closedAt: expect.any(Date),
          generation: 2,
          pageBinding: null,
        });
        expect((await f.tabs.snapshot(f.ownerId)).layout.items).toEqual([]);
      });

      it("of a page its tab let go of leaves the reopened tab alone", async () => {
        const f = await pages(1);
        const [tabId] = f.ids as [TabId];
        await f.tabs.close(f.ownerId, [tabId], "close");
        const [change, reopened] = await race(
          f,
          changeFirst,
          () => f.change([tabId]),
          () => f.other.reopen(f.ownerId, tabId, "reopen"),
        );
        expect(change).toEqual({ changed: [], unmatched: new Set([tabId]) });
        expect(reopened.tabIds).toEqual([tabId]);
        expect(await f.tabs.get(f.ownerId, tabId)).toMatchObject({
          ...start,
          generation: 3,
          pageBinding: null,
        });
        expect(tabLayoutIds((await f.tabs.snapshot(f.ownerId)).layout)).toEqual([tabId]);
      });

      it("and its tab's move into another group both stay", async () => {
        const f = await pages(3);
        const [a, b, c] = f.ids as [TabId, TabId, TabId];
        const from = await f.group("From", [a, b]);
        const to = await f.group("To", [c]);
        const { revision } = (await f.tabs.snapshot(f.ownerId)).layout;
        const [change] = await race(
          f,
          changeFirst,
          () => f.change([a]),
          () =>
            f.other.organize(f.ownerId, { tabIds: [a], group: { groupId: to } }, "into-another"),
        );
        expect(change.changed).toEqual([a]);
        expect(await f.tabs.get(f.ownerId, a)).toMatchObject(next);
        const { layout } = await f.tabs.snapshot(f.ownerId);
        expect(layout.revision).toBe(revision + 1);
        expect(groupIn(layout, from)).toMatchObject({ group: { tabIds: [b] } });
        expect(groupIn(layout, to)).toMatchObject({ group: { tabIds: [c, a] } });
      });

      it("and its group's move both stay", async () => {
        const f = await pages(3);
        const [a, b, c] = f.ids as [TabId, TabId, TabId];
        const groupId = await f.group("Moving", [b, c]);
        const { layout: before } = await f.tabs.snapshot(f.ownerId);
        expect(tabLayoutIds(before)).toEqual([a, b, c]);
        const [change] = await race(
          f,
          changeFirst,
          () => f.change([b, c]),
          () =>
            f.other.organize(
              f.ownerId,
              { tabIds: [b, c], group: { groupId }, beforeTabId: a },
              "move-group",
            ),
        );
        expect(change.changed).toEqual([b, c]);
        const { rows, layout } = await f.tabs.snapshot(f.ownerId);
        expect(rows.map(({ id, title }) => [id, title])).toEqual([
          [b, "Next"],
          [c, "Next"],
          [a, "Start"],
        ]);
        expect(layout.revision).toBe(before.revision + 1);
        expect(groupIn(layout, groupId)).toMatchObject({ group: { tabIds: [b, c] } });
      });

      it("to another address never keeps a picture of the last one", async () => {
        const f = await pages(1);
        const [tabId] = f.ids as [TabId];
        const ref = "web2-" + "a".repeat(32);
        const [change, preview] = await race(
          f,
          changeFirst,
          () => f.change([tabId]),
          () =>
            f.other.setPreview(f.ownerId, tabId, {
              generation: 1,
              page: { sessionId: f.sessionId, url: start.url },
              ref,
              width: 512,
              height: 384,
            }),
        );
        expect(change.changed).toEqual([tabId]);
        expect(preview).toEqual({ updated: !changeFirst, previousRef: null });
        expect(await f.tabs.get(f.ownerId, tabId)).toMatchObject({
          ...next,
          previewRef: null,
          previewWidth: null,
          previewHeight: null,
        });
      });

      it("of the same pages in the opposite order waits its turn", async () => {
        const f = await pages(2);
        const last = { title: "Last", url: "https://example.com/last" };
        const [change, rival] = await race(
          f,
          changeFirst,
          () => f.change(f.ids),
          () => f.change(f.ids.toReversed(), last, f.other),
        );
        expect(change.changed).toEqual(f.ids);
        expect(rival.changed).toEqual(f.ids);
        const { title } = changeFirst ? last : next;
        expect((await f.tabs.snapshot(f.ownerId)).rows.map((row) => row.title)).toEqual([
          title,
          title,
        ]);
      });
    });
  });

  it("fences per-tab session descriptors, preserves restore URLs and never resurrects closed pages or automation", async () => {
    const { tabs, legacy, database, ownerId, computerId } = await fixture();
    const store = new OpensteerStore(legacy),
      sessionId = createBrowserSessionId();
    await store.createBrowserSession({
      id: sessionId,
      runnerId: computerId,
      ownerId,
      origin: "agent",
      opener: { kind: "person", userId: ownerId },
      placementKey: "test",
      profileId: null,
      runtimeId: "test",
    });
    // The database clock can be ahead of the Host clock, especially in a VM.
    await database
      .updateTable("browserSessions")
      .set({ createdAt: new Date("2100-01-01T00:00:00.000Z") })
      .where("id", "=", sessionId)
      .execute();
    const tabId = id(),
      binding = { lineageId: sessionId, sessionId, surfaceId: tabId };
    const page: TabWrite = {
      id: tabId,
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind: "page",
      title: "Saved",
      url: `https://example.com/saved?query=${"a".repeat(12000)}`,
      favicon:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7i8AAAAASUVORK5CYII=",
      pageBinding: binding,
      openedBy: "person",
    };
    await openTab(tabs, page, "open");
    expect(
      await tabs.updatePage(
        ownerId,
        tabId,
        1,
        binding,
        { title: "Blank", url: "about:blank" },
        true,
      ),
    ).toBe(false);
    expect((await tabs.get(ownerId, tabId))?.url).toBe(page.url);
    const iconRef = (await tabs.get(ownerId, tabId))?.iconRef;
    expect((await tabs.resourceTabs(database, ownerId, { limit: 1 }))[0]).toMatchObject({
      iconRef,
      favicon: null,
    });
    expect(
      await tabs.updatePage(ownerId, tabId, 1, binding, { title: "Changed title", url: page.url! }),
    ).toBe(true);
    expect(await tabs.get(ownerId, tabId)).toMatchObject({ iconRef, favicon: page.favicon });
    await expect(
      tabs.updatePage(ownerId, tabId, 1, binding, {
        title: "Invalid icon",
        url: page.url!,
        favicon: "https://example.com/icon.png",
      }),
    ).rejects.toThrow();
    const strangerId = await store.createUser("Stranger");
    expect(await tabs.get(strangerId, tabId)).toBeNull();
    const later = createBrowserSessionId();
    await store.createBrowserSession({
      id: later,
      tabGroupId: sessionId,
      runnerId: computerId,
      ownerId,
      origin: "agent",
      opener: { kind: "person", userId: ownerId },
      placementKey: "test",
      profileId: null,
      runtimeId: "test",
    });
    await database
      .updateTable("browserSessions")
      .set({
        createdAt: sql<Date>`(select created_at + interval '1 second' from browser_sessions where id = ${sessionId})`,
      })
      .where("id", "=", later)
      .execute();
    expect(
      await tabs.updatePage(ownerId, tabId, 1, binding, {
        title: "Stale",
        url: "https://example.com/stale",
      }),
    ).toBe(true);
    expect(await tabs.get(ownerId, tabId)).toMatchObject({ iconRef: null, favicon: null });
    const next = { ...binding, sessionId: later };
    expect(await tabs.bindPage(ownerId, tabId, 1, binding, next)).toMatchObject({
      id: tabId,
      generation: 1,
      pageBinding: next,
    });
    expect(
      await tabs.updatePage(ownerId, tabId, 1, binding, {
        title: "Retired",
        url: "https://example.com/retired",
      }),
    ).toBe(false);
    await tabs.close(ownerId, [tabId], "close");
    expect(
      await tabs.updatePage(ownerId, tabId, 1, next, {
        title: "Late",
        url: "https://example.com/late",
      }),
    ).toBe(false);
    expect(await tabs.bindPage(ownerId, tabId, 1, next, next)).toBeNull();
    const automation = createBrowserSessionId();
    await store.createBrowserSession({
      id: automation,
      runnerId: computerId,
      ownerId,
      origin: "trigger",
      opener: { kind: "automation" },
      placementKey: "test",
      profileId: null,
      runtimeId: "test",
    });
    const automationTab = id();
    await expect(
      openTab(
        tabs,
        {
          ...page,
          id: automationTab,
          pageBinding: { lineageId: automation, sessionId: automation, surfaceId: automationTab },
        },
        "automation",
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    expect((await tabs.snapshot(ownerId)).rows).toEqual([]);
  });
  it("keeps a tab's title while a new document at its address loads untitled, and lets the loaded document decide", async () => {
    const { tabs, legacy, database, ownerId, computerId } = await fixture();
    const store = new OpensteerStore(legacy),
      sessionId = createBrowserSessionId();
    await store.createBrowserSession({
      id: sessionId,
      runnerId: computerId,
      ownerId,
      origin: "agent",
      opener: { kind: "person", userId: ownerId },
      placementKey: "test",
      profileId: null,
      runtimeId: "test",
    });
    await database
      .updateTable("browserSessions")
      .set({ createdAt: new Date("2100-01-01T00:00:00.000Z") })
      .where("id", "=", sessionId)
      .execute();
    const tabId = id(),
      binding = { lineageId: sessionId, sessionId, surfaceId: tabId },
      address = "https://example.com/f1b";
    await tabs.recordPage({
      id: tabId,
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind: "page",
      title: "Restore /f1b",
      url: address,
      pageBinding: binding,
      openedBy: "person",
    });
    const title = async () => (await tabs.get(ownerId, tabId))?.title;
    // The restored page commits at the same address before its document names itself.
    await tabs.updatePage(ownerId, tabId, 1, binding, { title: "", url: address, loading: true });
    expect(await title(), "a loading document's empty title replaced the tab's").toBe(
      "Restore /f1b",
    );
    // Its own title, once it has one, stands at once.
    await tabs.updatePage(ownerId, tabId, 1, binding, {
      title: "Recovered",
      url: address,
      loading: true,
    });
    expect(await title()).toBe("Recovered");
    // A page that has loaded with no title has none: the last one does not stay for good.
    await tabs.updatePage(ownerId, tabId, 1, binding, { title: "", url: address, loading: true });
    expect(await title()).toBe("Recovered");
    await tabs.updatePage(ownerId, tabId, 1, binding, { title: "", url: address, loading: false });
    expect(await title()).toBe("");
    // Another address never shows the last page's title beside it.
    await tabs.updatePage(ownerId, tabId, 1, binding, {
      title: "Page A",
      url: address,
      loading: false,
    });
    await tabs.updatePage(ownerId, tabId, 1, binding, {
      title: "",
      url: "https://example.com/b",
      loading: true,
    });
    expect(await title()).toBe("");
  });
  it("removes open and closed app records inside the app deletion transaction without disturbing other kinds", async () => {
    const { tabs, database, ownerId, write } = await fixture();
    const app = write("plugin", {
        id: TabIdSchema.parse("tab_00000000-0000-4000-8000-000000000000"),
        pluginId: `app_${randomUUID()}`,
      }),
      phone = write("phone", {
        id: TabIdSchema.parse("tab_ffffffff-ffff-4fff-bfff-ffffffffffff"),
      });
    await openTab(tabs, app, "app");
    await openTab(tabs, phone, "phone");
    await tabs.close(ownerId, [app.id], "close");
    const { commitPersonalMutation } = await import("./personal-mutation.js");
    await commitPersonalMutation(database, (tx) => tabs.removeTabs(tx, app.pluginId!));
    expect(await tabs.get(ownerId, app.id, true)).toBeNull();
    expect(tabLayoutIds((await tabs.snapshot(ownerId)).layout)).toEqual([phone.id]);
  });
  it("rolls back opens and new groups at the shared workspace caps", async () => {
    const { tabs, database, ownerId, computerId, write } = await fixture();
    const ids = Array.from({ length: 1000 }, () => id());
    await sql`insert into personal_tabs(id,owner_id,kind,computer_id,title,plugin_id,opened_by)
      select value->>'id',${ownerId},'plugin',${computerId},'App',value->>'pluginId','"person"'::jsonb
      from jsonb_array_elements(${JSON.stringify(ids.map((id) => ({ id, pluginId: `app_${randomUUID()}` })))}::jsonb) value`.execute(
      database,
    );
    const groups = Array.from({ length: 200 }, (_, index) => ({
      kind: "group",
      group: {
        groupId: `tgp_${randomUUID()}`,
        name: `Group ${index}`,
        color: "blue",
        collapsed: false,
        tabIds: [],
      },
    }));
    const items = [...groups, ...ids.map((tabId) => ({ kind: "tab", tabId }))];
    await database
      .insertInto("tabLayouts")
      .values({ ownerId, revision: 1, items: sql`${JSON.stringify(items)}::jsonb` })
      .execute();
    const phone = write("phone");
    await expect(openTab(tabs, phone, "overflow")).rejects.toMatchObject({ code: "conflict" });
    expect(await tabs.get(ownerId, phone.id)).toBeNull();
    await expect(
      tabs.organize(
        ownerId,
        { tabIds: [ids[0]!], group: { name: "Overflow", color: "red" } },
        "group-overflow",
      ),
    ).rejects.toMatchObject({ code: "conflict" });
    const snapshot = await tabs.snapshot(ownerId);
    expect(snapshot.rows).toHaveLength(1000);
    expect(snapshot.layout).toEqual({ revision: 1, items });
  });

  it("refuses opening a page tab when its session's profile was archived while the session is still ready, while keeping Guest sessions", async () => {
    const { tabs, database, ownerId, computerId } = await fixture();
    const profileId = createId("browserProfile");
    await database
      .insertInto("browserProfiles")
      .values({
        id: profileId,
        ownerId,
        homeRunnerId: computerId as never,
        name: "Work",
        archivedAt: null,
      })
      .execute();
    const profileSessionId = createBrowserSessionId();
    const guestSessionId = createBrowserSessionId();
    await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
      values
        (${profileSessionId},${profileSessionId},'person',${profileId},'personal',${computerId},'browser','ready'),
        (${guestSessionId},${guestSessionId},'person',null,'guest',${computerId},'browser','ready')`.execute(
      database,
    );
    // Archive commits while the session is still ready (before stop completes).
    await database
      .updateTable("browserProfiles")
      .set({ archivedAt: new Date() })
      .where("id", "=", profileId)
      .execute();

    const archivedTabId = TabIdSchema.parse(`${profileSessionId}-late`);
    await expect(
      tabs.recordPage({
        id: archivedTabId,
        ownerId,
        computerId: DeviceIdSchema.parse(computerId),
        kind: "page",
        title: "Late page",
        url: "https://example.com/",
        profileId,
        profileName: "Work",
        openedBy: "person",
        pageBinding: {
          lineageId: profileSessionId,
          sessionId: profileSessionId,
          surfaceId: archivedTabId,
        },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await tabs.get(ownerId, archivedTabId, true)).toBeNull();

    // Guest sessions (`profileId === null`) continue to open page tabs.
    const guestTabId = TabIdSchema.parse(`${guestSessionId}-guest`);
    await tabs.recordPage({
      id: guestTabId,
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind: "page",
      title: "Guest page",
      url: "https://example.com/",
      profileId: null,
      profileName: null,
      openedBy: "person",
      pageBinding: {
        lineageId: guestSessionId,
        sessionId: guestSessionId,
        surfaceId: guestTabId,
      },
    });
    expect(await tabs.get(ownerId, guestTabId)).not.toBeNull();
  });

  it("persists content-addressed tab preview pointers, refuses Guest tabs, and fences old documents on navigation", async () => {
    const { tabs, database, ownerId, computerId, write } = await fixture();
    const profileId = createId("browserProfile");
    await database
      .insertInto("browserProfiles")
      .values({
        id: profileId,
        ownerId,
        homeRunnerId: computerId as never,
        name: "Personal",
        archivedAt: null,
      })
      .execute();
    const sessionId = createBrowserSessionId();
    const guestSessionId = createBrowserSessionId();
    await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
      values
        (${sessionId},${sessionId},'person',${profileId},'personal',${computerId},'browser','ready'),
        (${guestSessionId},${guestSessionId},'person',null,'guest',${computerId},'browser','ready')`.execute(
      database,
    );

    const pageId = TabIdSchema.parse(`${sessionId}-page`);
    const binding = { lineageId: sessionId, sessionId, surfaceId: pageId };
    await tabs.recordPage({
      id: pageId,
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind: "page",
      title: "Docs",
      url: "https://example.com/start",
      profileId,
      profileName: "Personal",
      openedBy: "person",
      pageBinding: binding,
    });

    const guestId = TabIdSchema.parse(`${guestSessionId}-guest`);
    await tabs.recordPage({
      id: guestId,
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind: "page",
      title: "Guest",
      url: "https://example.com/",
      profileId: null,
      profileName: null,
      openedBy: "person",
      pageBinding: { lineageId: guestSessionId, sessionId: guestSessionId, surfaceId: guestId },
    });

    // Guest tabs never persist preview pointers.
    expect(
      await tabs.setPreview(ownerId, guestId, { ref: "guest-ref", width: 512, height: 384 }),
    ).toEqual({ updated: false, previousRef: null });

    // Stale generation is refused.
    expect(
      await tabs.setPreview(ownerId, pageId, {
        generation: 99,
        ref: "stale-ref",
        width: 512,
        height: 384,
      }),
    ).toEqual({ updated: false, previousRef: null });

    // Valid capture sets ref and is indexed for startup GC sweep & direct reads.
    const page = { sessionId, url: "https://example.com/start" };
    const checked = "web2-" + "b".repeat(32);
    expect(await tabs.allowsPreview(ownerId, pageId, { generation: 1, page })).toBe(true);
    expect(
      await tabs.setPreview(ownerId, pageId, {
        generation: 1,
        page,
        ref: checked,
        width: 512,
        height: 384,
      }),
    ).toEqual({ updated: true, previousRef: null });
    expect(await tabs.hasPreview(ownerId, pageId, checked)).toBe(true);
    expect(
      await tabs.allowsPreview(ownerId, pageId, {
        generation: 1,
        page: { ...page, sessionId: guestSessionId },
      }),
    ).toBe(false);
    expect(await tabs.preparePreviewSweep()).toContainEqual({
      ownerId,
      tabId: pageId,
      ref: checked,
    });

    // Neither an unbound upload nor a late result can replace a checked picture.
    const image = { ref: "other", width: 320, height: 240, generation: 1 };
    expect((await tabs.setPreview(ownerId, pageId, image)).updated).toBe(false);
    expect(
      (await tabs.setPreview(ownerId, pageId, { ...image, page, isCurrent: () => false })).updated,
    ).toBe(false);
    await tabs.updatePage(ownerId, pageId, 1, binding, { title: "Renamed", url: page.url });
    expect(await tabs.hasPreview(ownerId, pageId, checked)).toBe(true);
    await tabs.updatePage(ownerId, pageId, 1, binding, {
      title: "Renamed",
      url: page.url,
      documentChanged: true,
    });
    expect(await tabs.hasPreview(ownerId, pageId, checked)).toBe(false);
    expect((await tabs.setPreview(ownerId, pageId, { ...image, page })).updated).toBe(true);
    const next = { sessionId, url: "https://example.com/next" };
    await tabs.updatePage(ownerId, pageId, 1, binding, {
      title: "Docs — Page 2",
      url: next.url,
    });
    expect(await tabs.hasPreview(ownerId, pageId, image.ref)).toBe(false);
    expect((await tabs.setPreview(ownerId, pageId, { ...image, page })).updated).toBe(false);
    expect((await tabs.setPreview(ownerId, pageId, { ...image, page: next })).updated).toBe(true);

    // Cross-origin navigation clears the preview pointer immediately.
    await tabs.updatePage(ownerId, pageId, 1, binding, {
      title: "Other site",
      url: "https://other.invalid/",
    });
    expect(await tabs.hasPreview(ownerId, pageId, image.ref)).toBe(false);
    // A slow preview can finish after the descriptor clears it, in the same tab generation.
    expect(await tabs.allowsPreview(ownerId, pageId, { generation: 1, page })).toBe(false);
    expect(
      await tabs.setPreview(ownerId, pageId, {
        generation: 1,
        page,
        ref: "late",
        width: 512,
        height: 384,
      }),
    ).toEqual({ updated: false, previousRef: null });
    const afterCross = await tabs.get(ownerId, pageId);
    expect(afterCross?.previewRef).toBeNull();

    // Upgrading an existing Host must not replay unchecked pictures, even with no live browser.
    const input = { ...image, page: { sessionId, url: "https://other.invalid/" } };
    await tabs.setPreview(ownerId, pageId, { ...input, ref: "a".repeat(32) });
    expect(await tabs.preparePreviewSweep()).toEqual([]);
    expect((await tabs.get(ownerId, pageId))?.previewRef).toBeNull();
    await tabs.setPreview(ownerId, pageId, { ...input, ref: checked });
    expect(await tabs.preparePreviewSweep()).toEqual([{ ownerId, tabId: pageId, ref: checked }]);
    expect(await tabs.hasPreview(ownerId, pageId, checked)).toBe(true);

    // A closed WebView also has no page binding, and its hash can match an old remote picture.
    const localId = id();
    const localProfile = createId("browserProfile");
    await database
      .insertInto("browserProfiles")
      .values({
        id: localProfile,
        ownerId,
        name: "Phone",
        storageEngine: "wkwebview",
        archivedAt: null,
      })
      .execute();
    await syncLocal(
      tabs,
      {
        ownerId,
        computerId: DeviceIdSchema.parse(computerId),
        tabs: [
          {
            tabId: localId,
            profileId: localProfile,
            profileName: "Phone",
            title: "Local",
            url: page.url,
          },
        ],
      },
      "preview-local",
    );
    const display = write("phone");
    await openTab(tabs, display, "preview-display");
    const legacy = "c".repeat(32);
    const keep = [localId, display.id].map((tabId) => ({ ownerId, tabId, ref: legacy }));
    for (const { tabId } of keep) {
      await tabs.setPreview(ownerId, tabId, { ...image, ref: legacy });
    }
    await tabs.setPreview(ownerId, pageId, { ...input, ref: legacy });
    await tabs.close(ownerId, [pageId, localId], "preview-close");
    expect((await tabs.get(ownerId, pageId, true))?.pageBinding).toBeNull();
    expect(new Set(await tabs.preparePreviewSweep())).toEqual(new Set(keep));
    expect(await tabs.hasPreview(ownerId, pageId, legacy)).toBe(false);
    expect(new Set(await tabs.preparePreviewSweep())).toEqual(new Set(keep));
    await tabs.reopen(ownerId, pageId, "preview-reopen");
    expect(await tabs.allowsPreview(ownerId, pageId)).toBe(false);
  });

  it("allows URL-fenced uploads for bound phone WebView tabs, preserves them across startup sweep, and clears stale previews on local URL changes", async () => {
    const { tabs, ownerId, computerId, database } = await fixture();
    const phoneProfileId = createId("browserProfile");
    await sql`insert into browser_profiles(id,owner_id,name,storage_engine) values (${phoneProfileId},${ownerId},'iPhone','wkwebview')`.execute(
      database,
    );
    const phoneSession = createBrowserSessionId();
    await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
      values (${phoneSession},${phoneSession},'person',${phoneProfileId},'phone',${computerId},'phone-browser','ready')`.execute(
      database,
    );
    const boundPhoneTab = TabIdSchema.parse(`bsf_${randomUUID()}`);
    await tabs.recordPage({
      id: boundPhoneTab,
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind: "page",
      title: "Phone Page",
      url: "https://phone.example/a",
      profileId: phoneProfileId,
      profileName: "iPhone",
      openedBy: "person",
      pageBinding: { lineageId: phoneSession, sessionId: phoneSession, surfaceId: boundPhoneTab },
    });

    // Missing URL, missing generation, missing documentId, stale live document, or mismatched URL is refused on a bound phone tab.
    expect(await tabs.allowsPreview(ownerId, boundPhoneTab, { generation: 1 })).toBe(false);
    expect(
      await tabs.allowsPreview(ownerId, boundPhoneTab, {
        url: "https://phone.example/a",
        documentId: "doc-1",
      }),
    ).toBe(false);
    expect(
      await tabs.allowsPreview(ownerId, boundPhoneTab, {
        generation: 1,
        url: "https://phone.example/a",
      }),
    ).toBe(false);
    expect(
      await tabs.allowsPreview(ownerId, boundPhoneTab, {
        generation: 1,
        url: "https://phone.example/stale",
        documentId: "doc-1",
      }),
    ).toBe(false);
    // Same-URL reload: live document changed from doc-1 to doc-2 while URL and generation stayed equal -> refused!
    expect(
      await tabs.setPreview(ownerId, boundPhoneTab, {
        generation: 1,
        url: "https://phone.example/a",
        documentId: "doc-1",
        isBoundDocumentCurrent: (_sessionId, docId) => docId === "doc-2",
        ref: "s".repeat(32),
        width: 390,
        height: 640,
      }),
    ).toEqual({ updated: false, previousRef: null });
    // Exact URL + generation + current documentId succeeds even though pageBinding is non-null.
    const phoneRef = "p".repeat(32);
    expect(
      await tabs.setPreview(ownerId, boundPhoneTab, {
        generation: 1,
        url: "https://phone.example/a",
        documentId: "doc-2",
        isBoundDocumentCurrent: (sessionId, docId) =>
          sessionId === phoneSession && docId === "doc-2",
        ref: phoneRef,
        width: 390,
        height: 640,
      }),
    ).toEqual({ updated: true, previousRef: null });
    expect(await tabs.hasPreview(ownerId, boundPhoneTab, phoneRef)).toBe(true);
    // Startup sweep preserves phone WebView previews on bound phone tabs.
    const active = await tabs.preparePreviewSweep();
    expect(active).toContainEqual({ ownerId, tabId: boundPhoneTab, ref: phoneRef });
    expect(await tabs.hasPreview(ownerId, boundPhoneTab, phoneRef)).toBe(true);

    // Unbound local tab clears stale preview on same-origin URL change but keeps it on title-only updates.
    const localTab = TabIdSchema.parse(`bsf_${randomUUID()}`);
    await syncLocal(
      tabs,
      {
        ownerId,
        computerId: DeviceIdSchema.parse(computerId),
        tabs: [
          {
            tabId: localTab,
            profileId: phoneProfileId,
            profileName: "iPhone",
            url: "https://phone.example/start",
            title: "Start",
          },
        ],
      },
      "local-phone-sync-1",
    );
    const localRef = "l".repeat(32);
    expect(
      await tabs.setPreview(ownerId, localTab, {
        url: "https://phone.example/start",
        ref: localRef,
        width: 390,
        height: 640,
      }),
    ).toEqual({ updated: true, previousRef: null });
    await syncLocal(
      tabs,
      {
        ownerId,
        computerId: DeviceIdSchema.parse(computerId),
        tabs: [
          {
            tabId: localTab,
            profileId: phoneProfileId,
            profileName: "iPhone",
            url: "https://phone.example/start",
            title: "Start — Updated",
          },
        ],
      },
      "local-phone-sync-2",
    );
    expect(await tabs.hasPreview(ownerId, localTab, localRef)).toBe(true);
    await syncLocal(
      tabs,
      {
        ownerId,
        computerId: DeviceIdSchema.parse(computerId),
        tabs: [
          {
            tabId: localTab,
            profileId: phoneProfileId,
            profileName: "iPhone",
            url: "https://phone.example/account",
            title: "Account",
          },
        ],
      },
      "local-phone-sync-3",
    );
    expect(await tabs.hasPreview(ownerId, localTab, localRef)).toBe(false);
  });

  it("hard-deletes Guest tabs on close with zero trace in personal_tabs or commands and skips Guest on reopen", async () => {
    const { tabs, ownerId, computerId, database } = await fixture();
    const profileId = createId("browserProfile");
    await sql`insert into browser_profiles(id,owner_id,name) values (${profileId},${ownerId},'Personal')`.execute(
      database,
    );
    const profileSession = createBrowserSessionId();
    const guestSession = createBrowserSessionId();
    await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
      values
        (${profileSession},${profileSession},'person',${profileId},'personal',${computerId},'browser','ready'),
        (${guestSession},${guestSession},'person',null,'guest',${computerId},'browser','ready')`.execute(
      database,
    );

    const savedId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const guestId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const secretUrl = "https://zero-trace-guest.invalid/top-secret";

    await tabs.recordPage({
      id: savedId,
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind: "page",
      title: "Saved",
      url: "https://saved.example/",
      profileId,
      profileName: "Personal",
      openedBy: "person",
      pageBinding: { lineageId: profileSession, sessionId: profileSession, surfaceId: savedId },
    });
    await tabs.recordPage({
      id: guestId,
      ownerId,
      computerId: DeviceIdSchema.parse(computerId),
      kind: "page",
      title: "Secret Guest Page",
      url: secretUrl,
      profileId: null,
      profileName: null,
      openedBy: "person",
      pageBinding: { lineageId: guestSession, sessionId: guestSession, surfaceId: guestId },
    });

    expect(await tabs.allowsPreview(ownerId, guestId)).toBe(false);
    expect(
      await tabs.allowsPreview(ownerId, savedId, {
        generation: 1,
        page: { sessionId: profileSession, url: "https://saved.example/" },
      }),
    ).toBe(true);

    // Close saved tab first, then Guest tab most recently.
    await tabs.close(ownerId, [savedId], "zero-trace-close-saved");
    await tabs.close(ownerId, [guestId], "zero-trace-close-guest");

    // Guest row is hard-deleted (not even includeClosed finds it).
    expect(await tabs.get(ownerId, guestId, true)).toBeNull();
    const rawGuest = await database
      .selectFrom("personalTabs")
      .selectAll()
      .where("id", "=", guestId)
      .executeTakeFirst();
    expect(rawGuest).toBeUndefined();

    // Commands ledger stores only hashed intent for Guest tab.open (no plaintext Guest URL).
    const cmdRows = await database
      .selectFrom("commands")
      .select(["idempotencyKey", "payload"])
      .where("requestedBy", "=", ownerId)
      .execute();
    expect(JSON.stringify(cmdRows)).not.toContain(secretUrl);
    expect(JSON.stringify(cmdRows)).not.toContain("Secret Guest Page");

    // Explicit Guest reopen fails; latest reopen skips Guest and reopens the saved profile tab.
    await expect(tabs.reopen(ownerId, guestId, "reopen-guest-explicit")).rejects.toMatchObject({
      code: "not_found",
    });
    const reopened = await tabs.reopen(ownerId, undefined, "reopen-latest");
    expect(reopened.tabIds).toEqual([savedId]);
  });

  it("ignores moves and closes of an older generation under the same layout lock", async () => {
    const { tabs, ownerId, computerId, database } = await fixture();
    const profileId = createId("browserProfile");
    await sql`insert into browser_profiles(id,owner_id,name) values (${profileId},${ownerId},'Work')`.execute(
      database,
    );
    const tab = {
      tabId: id(),
      profileId,
      profileName: "Work",
      title: "Current",
      url: "https://current.test/",
    };
    const target = { ownerId, computerId: DeviceIdSchema.parse(computerId) };
    await syncLocal(tabs, { ...target, tabs: [tab] }, "first");
    await tabs.close(ownerId, [tab.tabId], "close");
    await tabs.reopen(ownerId, tab.tabId, "reopen");
    await syncLocal(
      tabs,
      { ...target, tabs: [{ ...tab, title: "Old", generation: 1 }] },
      "old-move",
    );
    const close = (generation: number) =>
      syncLocal(
        tabs,
        { ...target, tabs: [], closedTabs: [{ tabId: tab.tabId, generation }] },
        "close-" + generation,
      );
    expect((await close(1)).closedTabIds).toEqual([]);
    expect(await tabs.get(ownerId, tab.tabId)).toMatchObject({ title: "Current", generation: 3 });
    expect((await close(3)).closedTabIds).toEqual([tab.tabId]);
  });
  it("declaratively registers and syncs local tabs via syncLocal without resurrecting closed or tombstoned tabs", async () => {
    const { tabs, ownerId, computerId, database } = await fixture();
    const profileId = createId("browserProfile");
    await sql`insert into browser_profiles(id,owner_id,name) values (${profileId},${ownerId},'Work')`.execute(
      database,
    );
    const deviceId = DeviceIdSchema.parse(computerId);
    const firstId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const secondId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const guestId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const tombstonedGuestId = TabIdSchema.parse(`bsf_${randomUUID()}`);

    const firstSync = await syncLocal(
      tabs,
      {
        ownerId,
        computerId: deviceId,
        tabs: [
          {
            tabId: firstId,
            profileId,
            profileName: "Work",
            url: "https://first.example/",
            title: "First",
          },
          {
            tabId: guestId,
            profileId: null,
            profileName: null,
            url: "https://guest-live.example/",
            title: "Guest Live",
            afterTabId: firstId,
          },
          {
            tabId: tombstonedGuestId,
            profileId: null,
            profileName: null,
            url: "https://do-not-resurrect.example/",
            title: "Stale Guest",
          },
        ],
        tombstonedTabIds: new Set([tombstonedGuestId]),
      },
      "sync-local-1",
    );

    expect(firstSync.tabIds).toEqual([firstId, guestId]);
    expect(firstSync.closeTabIds).toEqual([tombstonedGuestId]);
    expect(tabLayoutIds(firstSync.layout)).toEqual([firstId, guestId]);
    expect(await tabs.get(ownerId, tombstonedGuestId, true)).toBeNull();

    // Insert secondId right after firstId and update firstId's title/url.
    const secondSync = await syncLocal(
      tabs,
      {
        ownerId,
        computerId: deviceId,
        tabs: [
          {
            tabId: firstId,
            profileId,
            profileName: "Work",
            url: "https://first.example/docs",
            title: "First Docs",
          },
          {
            tabId: secondId,
            profileId,
            profileName: "Work",
            url: "https://second.example/",
            title: "Second",
            afterTabId: firstId,
          },
        ],
      },
      "sync-local-2",
    );
    expect(tabLayoutIds(secondSync.layout)).toEqual([firstId, secondId, guestId]);
    expect(await tabs.get(ownerId, firstId)).toMatchObject({
      title: "First Docs",
      url: "https://first.example/docs",
    });

    // Close firstId on Host (soft-close bumps generation to 2) and close guestId via syncLocal closedTabIds.
    await tabs.close(ownerId, [firstId], "close-first-remotely");
    const closeAndRetrySync = await syncLocal(
      tabs,
      {
        ownerId,
        computerId: deviceId,
        tabs: [
          {
            tabId: firstId,
            profileId,
            profileName: "Work",
            url: "https://first.example/stale",
            title: "Stale Local Copy",
            generation: 1,
          },
        ],
        closedTabIds: [guestId],
      },
      "sync-local-3",
    );
    // firstId is already closed at a newer generation -> rejected via closeTabIds, never resurrected!
    expect(closeAndRetrySync.closeTabIds).toEqual([firstId]);
    // guestId was closed via closedTabIds -> hard-deleted and returned in closedGuestTabIds!
    expect(closeAndRetrySync.closedTabIds).toEqual([guestId]);
    expect(closeAndRetrySync.closedGuestTabIds).toEqual([guestId]);
    expect(await tabs.get(ownerId, guestId, true)).toBeNull();
    expect(tabLayoutIds(closeAndRetrySync.layout)).toEqual([secondId]);
  });

  it("stores only owner-scoped Guest digests and lazily prunes expired closures", async () => {
    const { tabs, ownerId, computerId, database } = await fixture();
    const guest = {
      tabId: id(),
      profileId: null,
      profileName: null,
      title: "Private",
      url: "https://guest.test/",
    };
    const second = { ...guest, tabId: id() };
    const third = { ...guest, tabId: id() };
    const target = { ownerId, computerId: DeviceIdSchema.parse(computerId) };
    await syncLocal(tabs, { ...target, tabs: [guest, second, third] }, "open-all");
    await tabs.close(ownerId, [guest.tabId, second.tabId], "first-close");
    const hash = createHash("sha256")
      .update(ownerId + ":" + guest.tabId)
      .digest("hex");
    const read = () => database.selectFrom("guestTabTombstones").selectAll().execute();
    const closed = await read();
    expect(closed).toHaveLength(2);
    const row = closed.find(({ tabIdHash }) => tabIdHash === hash);
    expect(row).toEqual({ tabIdHash: hash, expiresAt: expect.any(Date) });
    expect(Math.round((row!.expiresAt.getTime() - Date.now()) / 86400000)).toBe(7);
    expect(await tabs.closedGuestTabs(createId("user"), [guest.tabId])).toEqual(new Set());
    expect(await tabs.closedGuestTabs(ownerId, [guest.tabId])).toEqual(new Set([guest.tabId]));
    await database
      .updateTable("guestTabTombstones")
      .set({ expiresAt: new Date(0) })
      .execute();
    expect(await tabs.closedGuestTabs(ownerId, [guest.tabId])).toEqual(new Set());
    await syncLocal(tabs, { ...target, tabs: [], closedTabIds: [third.tabId] }, "second-close");
    const remaining = await read();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.tabIdHash).toBe(
      createHash("sha256")
        .update(ownerId + ":" + third.tabId)
        .digest("hex"),
    );
  });

  it("batches multi-tab syncLocal updates, skips commands writes on pure no-op syncLocal, and leaves zero Guest traces", async () => {
    const { tabs, ownerId, computerId, database } = await fixture();
    const profileId = createId("browserProfile");
    await sql`insert into browser_profiles(id,owner_id,name) values (${profileId},${ownerId},'Work')`.execute(
      database,
    );
    const deviceId = DeviceIdSchema.parse(computerId);
    const firstId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const secondId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const guestId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const secretGuestUrl = "https://guest-secret.example/private?token=xyz";
    const secretGuestTitle = "Top Secret Guest Tab";

    // Multi-tab batched insert.
    const created = await syncLocal(
      tabs,
      {
        ownerId,
        computerId: deviceId,
        tabs: [
          {
            tabId: firstId,
            profileId,
            profileName: "Work",
            url: "https://one.example/",
            title: "One",
          },
          {
            tabId: secondId,
            profileId,
            profileName: "Work",
            url: "https://two.example/",
            title: "Two",
          },
          {
            tabId: guestId,
            profileId: null,
            profileName: null,
            url: secretGuestUrl,
            title: secretGuestTitle,
          },
        ],
      },
      "batch-sync-1",
    );
    expect(tabMutationMeta(created)).toMatchObject({ layoutChanged: true });
    expect(tabLayoutIds(created.layout)).toEqual([firstId, secondId, guestId]);

    // Multi-tab batched update (single VALUES UPDATE for all 3 tabs, no layout change).
    const updated = await syncLocal(
      tabs,
      {
        ownerId,
        computerId: deviceId,
        tabs: [
          {
            tabId: firstId,
            profileId,
            profileName: "Work",
            url: "https://one.example/v2",
            title: "One v2",
          },
          {
            tabId: secondId,
            profileId,
            profileName: "Work",
            url: "https://two.example/v2",
            title: "Two v2",
          },
          {
            tabId: guestId,
            profileId: null,
            profileName: null,
            url: `${secretGuestUrl}&step=2`,
            title: `${secretGuestTitle} v2`,
          },
        ],
      },
      "batch-sync-2",
    );
    expect(updated.layout.revision).toBe(created.layout.revision);
    expect(tabMutationMeta(updated).layoutChanged).toBe(false);
    expect(new Set(tabMutationMeta(updated).changedTabIds)).toEqual(
      new Set([firstId, secondId, guestId]),
    );
    expect(await tabs.get(ownerId, firstId)).toMatchObject({
      title: "One v2",
      url: "https://one.example/v2",
    });
    expect(await tabs.get(ownerId, secondId)).toMatchObject({
      title: "Two v2",
      url: "https://two.example/v2",
    });

    // Pure no-op syncLocal writes zero commands rows and does not bump layout revision.
    const commandsBeforeNoop = await database
      .selectFrom("commands")
      .select("id")
      .where("requestedBy", "=", ownerId)
      .execute();
    const noop = await syncLocal(
      tabs,
      {
        ownerId,
        computerId: deviceId,
        tabs: [
          {
            tabId: firstId,
            profileId,
            profileName: "Work",
            url: "https://one.example/v2",
            title: "One v2",
          },
          {
            tabId: secondId,
            profileId,
            profileName: "Work",
            url: "https://two.example/v2",
            title: "Two v2",
          },
        ],
      },
      "batch-sync-noop",
    );
    const commandsAfterNoop = await database
      .selectFrom("commands")
      .select("id")
      .where("requestedBy", "=", ownerId)
      .execute();
    expect(noop.layout.revision).toBe(updated.layout.revision);
    expect(tabMutationMeta(noop)).toMatchObject({ layoutChanged: false, changedTabIds: [] });
    expect(commandsAfterNoop.length).toBe(commandsBeforeNoop.length);

    // Close Guest tab -> hard-deleted from personal_tabs, gone from tab_layouts, and zero strings in commands.
    await syncLocal(
      tabs,
      {
        ownerId,
        computerId: deviceId,
        tabs: [],
        closedTabIds: [guestId],
      },
      "batch-sync-close-guest",
    );
    const rawGuest = await database
      .selectFrom("personalTabs")
      .selectAll()
      .where("id", "=", guestId)
      .executeTakeFirst();
    expect(rawGuest).toBeUndefined();
    const layoutRow = await database
      .selectFrom("tabLayouts")
      .selectAll()
      .where("ownerId", "=", ownerId)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(layoutRow.items)).not.toContain(guestId);
    const allCommands = await database
      .selectFrom("commands")
      .select(["type", "payload"])
      .where("requestedBy", "=", ownerId)
      .execute();
    expect(JSON.stringify(allCommands)).not.toContain(secretGuestUrl);
    expect(JSON.stringify(allCommands)).not.toContain(secretGuestTitle);
  });

  it("finds the session of an included page by its tab alone, and only for its owner", async () => {
    const { tabs, write, ownerId, computerId, database, legacy } = await fixture();
    const store = new OpensteerStore(legacy);
    const profileId = createId("browserProfile");
    await database
      .insertInto("browserProfiles")
      .values({
        id: profileId,
        ownerId,
        name: "Work",
        storageEngine: "wkwebview",
        archivedAt: null,
      })
      .execute();
    const sessionId = createBrowserSessionId();
    await store.createBrowserSession({
      id: sessionId,
      runnerId: computerId,
      ownerId,
      origin: "agent",
      opener: { kind: "person", userId: ownerId },
      placementKey: "test",
      profileId: null,
      runtimeId: "test",
    });
    const page = { profileId, profileName: "Work", url: "https://shop.example/cart" };
    const own = id();
    const streamed = id();
    await syncLocal(
      tabs,
      {
        ownerId,
        computerId: DeviceIdSchema.parse(computerId),
        tabs: [{ ...page, tabId: own, title: "Cart" }],
      },
      "own",
    );
    await openTab(
      tabs,
      write("page", {
        ...page,
        id: streamed,
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: streamed },
      }),
      "streamed",
    );
    const find = async (tabId: string, seenIn: string = noBrowserSessionId, owner = ownerId) =>
      (
        await store.includedPageSession(
          BrowserPageContentPartSchema.parse({
            type: "browser-page",
            sessionId: seenIn,
            tabId,
            title: "Cart",
            url: page.url,
          }),
          owner,
        )
      )?.id ?? null;
    // Named by its tab: a page a phone shows by itself is in no session, a streamed one in its own.
    expect(await find(own)).toBeNull();
    expect(await find(streamed)).toBe(sessionId);
    expect(await find(streamed, noBrowserSessionId, createId("user"))).toBeNull();
    // Named by its session, as apps before this do, whatever became of the tab, and never by both.
    expect(await find("tab-gone", sessionId)).toBe(sessionId);
    expect(await find(streamed, createBrowserSessionId())).toBeNull();
    // Whose profile a tab is in, open or closed; never another owner's, nor an archived one's.
    await tabs.close(ownerId, [own], "close-own");
    const gone = TabIdSchema.parse("tab-gone");
    expect(await store.pageTabProfiles(ownerId, [own, streamed, gone])).toEqual(
      new Map([
        [own, profileId],
        [streamed, profileId],
      ]),
    );
    expect(await store.pageTabProfiles(createId("user"), [streamed])).toEqual(new Map());

    // A connected agent reads the page only when its grant names the profile the tab is in.
    const part = BrowserPageContentPartSchema.parse({
      type: "browser-page",
      sessionId: noBrowserSessionId,
      tabId: streamed,
      title: "Cart",
      url: page.url,
    });
    const grant = (granted: BrowserProfileId): AgentGrant => ({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "browser-profile", profileId: granted }],
    });
    const read = async (granted: BrowserProfileId) =>
      (await grantedContent(database, ownerId, grant(granted), [part]))(part);
    const hidden = { type: "text", text: ungrantedPlaceText };
    expect(await read(profileId)).toEqual(part);
    expect(await read(createId("browserProfile"))).toEqual(hidden);
    await database
      .updateTable("browserProfiles")
      .set({ archivedAt: new Date() })
      .where("id", "=", profileId)
      .execute();
    expect(await store.pageTabProfiles(ownerId, [streamed])).toEqual(new Map());
    expect(await read(profileId)).toEqual(hidden);
  });
});
