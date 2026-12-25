import { RunnerIdSchema, workOwnerKey } from "@opensteer/core";
import { DeviceIdSchema } from "@opensteer/core";
import {
  createId,
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  TabGroupIdSchema,
  TabIdSchema,
  WindowIdSchema,
  type TabLayout,
} from "@opensteer/core";
import type { ComputerView } from "@opensteer/protocol";
import type { TabAuthorization, TabRecord, TabStore } from "@opensteer/database";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { NativeTabTargetsPort, NativeTargetAcquiredHandler, TabActor } from "./ports.js";
import { TabService, type TabServiceOptions } from "./tab-service.js";

const ownerId = createId("user"),
  computerId = createId("runner"),
  taskId = createId("thread"),
  hiddenTask = createId("thread");
const tabId = () => TabIdSchema.parse(`tab_${randomUUID()}`);
const actor: TabActor = { kind: "person", ownerId };
function row(kind: "phone" | "window" = "phone"): TabRecord {
  return {
    id: tabId(),
    kind,
    ownerId,
    computerId: DeviceIdSchema.parse(computerId),
    title: kind,
    openedBy: { taskId },
    generation: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
    closedAt: null,
    closedPosition: null,
    pageBinding: null,
    url: null,
    profileId: null,
    profileName: null,
    pluginId: null,
    windowId: kind === "window" ? WindowIdSchema.parse(`win_${randomUUID()}`) : null,
    windowApp:
      kind === "window" ? { bundleId: "test.app", displayName: "Test", teamId: null } : null,
    favicon: null,
    iconRef: null,
    previewRef: null,
    previewWidth: null,
    previewHeight: null,
    openerTabId: null,
  };
}
function fixture(rows: TabRecord[]) {
  let layout: TabLayout = {
    revision: 1,
    items: rows.map((row) => ({ kind: "tab", tabId: row.id })),
  };
  let acquired: NativeTargetAcquiredHandler | undefined;
  const unavailable = async () => {
    throw new Error("Unexpected native action");
  };
  const native: NativeTabTargetsPort = {
    resolveWindow: unavailable,
    windowState: async () => ({
      state: "asleep",
      usedBy: [{ taskId }, { taskId: hiddenTask }, { taskId }],
    }),
    phoneState: async () => ({ state: "asleep", usedBy: [{ taskId }] }),
    openOwnerView: unavailable,
    closeOwnerViews: async () => {},
    onTargetAcquired: (handler) => {
      acquired = handler;
      return () => {
        acquired = undefined;
      };
    },
  };
  const store = {
    database: {} as TabStore["database"],
    snapshot: async () => ({
      rows: rows.filter((row) => !row.closedAt),
      layout: structuredClone(layout),
    }),
    rows: async (_owner: unknown, ids: string[]) =>
      rows
        .filter((row) => ids.includes(row.id) && !row.closedAt)
        .map((row) => structuredClone(row)),
    get: async (_owner: unknown, id: unknown) =>
      structuredClone(rows.find((row) => row.id === id && !row.closedAt) ?? null),
  } as unknown as TabStore;
  const options: TabServiceOptions = {
    store,
    devices: {
      requireSelfDeviceId: async (id) => DeviceIdSchema.parse(id),
      requireDeviceSelfRunnerId: async (id) => RunnerIdSchema.parse(id),
    },
    nativeTargets: native,
    plugins: { page: unavailable, pages: unavailable },
    pages: {
      open: unavailable,
      activate: unavailable,
      bind: unavailable,
      closeViewers: async () => {},
      state: async () => ({ state: "asleep", usedBy: [] }),
    },
    computer: async () => ({ name: "Computer", connected: true, removed: false }),
    canRead: async () => true,
    readableWork: async (_actor, owners) =>
      new Set(
        owners
          .filter((owner) => owner.kind !== "task" || owner.threadId !== hiddenTask)
          .map(workOwnerKey),
      ),
    authorize: async () => {},
    authorizeMembership: async () => {},
    onError: (error) => {
      throw error;
    },
  };
  const service = new TabService(options);
  return {
    service,
    options,
    native,
    acquired: () => acquired,
    setLayout: (next: TabLayout) => {
      layout = next;
    },
  };
}
describe("tab projection and viewer admission", () => {
  it("only returns a visible restore anchor for a closed hosted page", async () => {
    const next = row();
    const closed: TabRecord = {
      ...row(),
      kind: "page",
      id: TabIdSchema.parse("hbt:cloud:gone"),
      openedBy: "person",
      closedAt: new Date(),
      closedPosition: { groupId: null, beforeTabId: next.id },
      url: "https://example.org/",
    };
    const f = fixture([next]);
    const original = f.options.store.get;
    f.options.store.get = async (...args) => (args[1] === closed.id ? closed : original(...args));
    f.options.store.reopen = async () => ({
      tabIds: [closed.id],
      layout: { revision: 3, items: [{ kind: "tab", tabId: next.id }] },
    });
    try {
      const result = await f.service.reopen(actor, closed.id, "position");
      expect(result.reopenAt).toEqual(closed.closedPosition);
      expect(result.layout.items).toEqual([{ kind: "tab", tabId: next.id }]);
      closed.closedPosition = { groupId: null, beforeTabId: tabId() };
      expect((await f.service.reopen(actor, closed.id, "missing")).reopenAt).toBeUndefined();
    } finally {
      f.service.dispose();
    }
  });

  it("requests the physical close of every closed tab's page, a Run's in the same lineage too", async () => {
    const sessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
    const page = (id: typeof taskId): TabRecord => ({
      ...row(),
      kind: "page",
      openedBy: { taskId: id },
      pageBinding: {
        lineageId: sessionId,
        sessionId,
        surfaceId: BrowserSurfaceIdSchema.parse(`bsf_${randomUUID()}`),
      },
    });
    const direct = page(taskId),
      run = page(hiddenTask);
    const f = fixture([direct, run]);
    const closes = vi.spyOn(f.options.pages, "closeViewers");
    f.options.store.close = async (_owner, ids, _key, authorize, include) => {
      const rows = [direct, run];
      const layout: TabLayout = { revision: 2, items: [] };
      await authorize?.({} as unknown as Parameters<TabAuthorization>[0], rows, layout);
      const closed = rows.filter((row) => ids.includes(row.id) && (!include || include(row)));
      for (const row of closed) row.closedAt = new Date();
      return { tabIds: closed.map(({ id }) => id), layout };
    };
    try {
      expect(await f.service.close(actor, [direct.id, run.id], "same-lineage-close")).toEqual({
        closed: [direct.id, run.id],
        failed: [],
      });
      expect(closes.mock.calls).toEqual([
        [ownerId, direct, true],
        [ownerId, run, true],
      ]);
    } finally {
      f.service.dispose();
    }
  });

  it("hides the entire partial-reach group and unauthorized holders without hiding offline tabs", async () => {
    const a = row("window"),
      b = row();
    const f = fixture([a, b]);
    f.setLayout({
      revision: 5,
      items: [
        {
          kind: "group",
          group: {
            groupId: TabGroupIdSchema.parse(`tgp_${randomUUID()}`),
            name: "Private",
            color: "blue",
            collapsed: false,
            tabIds: [a.id, b.id],
          },
        },
      ],
    });
    f.options.canRead = async (_actor, tab) => tab.id !== b.id;
    const visible = await f.service.list(actor, {});
    expect(visible.groups).toEqual([]);
    expect(visible.tabs).toMatchObject([
      { tabId: a.id, groupId: null, state: "asleep", usedBy: [{ taskId }] },
    ]);
    f.options.computer = async (_owner, id) => ({
      name: "Computer",
      connected: id !== a.computerId,
      removed: false,
    });
    f.service.changed(ownerId);
    expect((await f.service.list(actor, {})).tabs[0]).toMatchObject({
      tabId: a.id,
      state: "unavailable",
      unavailableCode: "computer-offline",
      openedBy: { taskId },
    });
    f.service.dispose();
  });
  it("refuses a late owner-view reply after close/reopen and cleans only that old viewer generation", async () => {
    const a = row("window"),
      f = fixture([a]);
    let finish!: (value: ComputerView) => void;
    const started = Promise.withResolvers<void>();
    f.native.openOwnerView = async () => {
      started.resolve();
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    const close = vi.spyOn(f.native, "closeOwnerViews");
    const activation = f.service.activate(ownerId, a.id, "view");
    await withTimeout(started.promise, 1000, {
      timeoutError: () => new Error("Owner view did not start"),
    });
    a.generation = 3;
    finish({} as ComputerView);
    await expect(activation).rejects.toMatchObject({ code: "conflict" });
    expect(close).toHaveBeenCalledWith(ownerId, a.id, 1);
    f.service.dispose();
  });
  it("projects an ordered bounded prefix and refreshes changed tab state", async () => {
    const a = row(),
      b = row("window"),
      f = fixture([a, b]);
    b.computerId = DeviceIdSchema.parse(createId("runner"));
    const full = await f.service.bootstrap(ownerId, 65536);
    const prefix = await f.service.bootstrap(
      ownerId,
      Buffer.byteLength(JSON.stringify({ ...full, tabs: [full.tabs[0]], complete: false })),
    );
    expect(prefix.tabs.map((tab) => tab.tabId)).toEqual([a.id]);
    expect(prefix.complete).toBe(false);
    a.title = "New title";
    f.service.changed(ownerId);
    const updated = await f.service.project(actor);
    expect(updated.tabs).toMatchObject([{ tabId: a.id, title: "New title" }, { tabId: b.id }]);
    expect(updated.layout).toEqual(full.layout);
    f.options.computer = async (_owner, id) => ({
      name: "Computer",
      connected: id !== a.computerId,
      removed: false,
    });
    f.service.changed(ownerId);
    expect((await f.service.project(actor)).tabs[0]).toMatchObject({
      state: "unavailable",
      unavailableCode: "computer-offline",
    });
    f.options.computer = async () => ({ name: "Computer", connected: true, removed: false });
    f.service.changed(ownerId);
    const online = (await f.service.project(actor)).tabs[0];
    expect(online).toMatchObject({ state: "asleep" });
    expect(online).not.toHaveProperty("unavailableCode");
    f.service.dispose();
  });
});

it("keeps unrelated tabs listable while a plugin is deleting or missing", async () => {
  const ordinary = row(),
    app = { ...row(), kind: "plugin" as const, pluginId: `app_${randomUUID()}` };
  const f = fixture([ordinary, app]);
  f.options.plugins.pages = async () => new Map([[app.pluginId, null]]);
  const listed = await f.service.list(actor, {});
  expect(listed.tabs).toMatchObject([
    { tabId: ordinary.id },
    { tabId: app.id, state: "unavailable", unavailableCode: "plugin-no-page" },
  ]);
  ordinary.title = "Still available";
  f.service.changed(ownerId, [ordinary.id]);
  expect((await f.service.project(actor)).tabs).toMatchObject([
    { tabId: ordinary.id, title: "Still available" },
    { tabId: app.id, state: "unavailable", unavailableCode: "plugin-no-page" },
  ]);
  f.service.dispose();
});

it("shares one owner read and refreshes only the changed binding for two devices", async () => {
  const rows = Array.from({ length: 80 }, () => row("window")),
    f = fixture(rows);
  const reads = vi.spyOn(f.options.store, "snapshot"),
    windows = vi.spyOn(f.native, "windowState"),
    computers = vi.spyOn(f.options, "computer"),
    work = vi.spyOn(f.options, "readableWork");
  await Promise.all([f.service.project(actor), f.service.project(actor)]);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(windows).toHaveBeenCalledTimes(80);
  await f.service.bootstrap(ownerId, 240 * 1024);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(windows).toHaveBeenCalledTimes(80);
  reads.mockClear();
  windows.mockClear();
  computers.mockClear();
  work.mockClear();
  rows[0]!.title = "Changed";
  f.service.changed(ownerId, [rows[0]!.id]);
  const projections = await Promise.all([f.service.project(actor), f.service.project(actor)]);
  for (const projection of projections) expect(projection.tabs[0]?.title).toBe("Changed");
  expect({
    databaseSnapshots: reads.mock.calls.length,
    nativeRPCs: windows.mock.calls.length,
    computerReads: computers.mock.calls.length,
    // Both tasks using the tab, read in one batch.
    workReads: work.mock.calls.length,
  }).toEqual({ databaseSnapshots: 0, nativeRPCs: 1, computerReads: 1, workReads: 1 });
  f.service.dispose();
});

it("projects only the opened ungrouped tab for a Run actor without scanning unrelated tabs", async () => {
  const existing = Array.from({ length: 12 }, () => row("window"));
  const f = fixture(existing);
  const runActor: TabActor = {
    kind: "run",
    claims: {
      aud: "opensteer-run-tools",
      iss: "opensteer-host",
      iat: 1,
      exp: 9_999_999_999,
      jti: "jti-1",
      runId: createId("run"),
      threadId: taskId,
      environmentId: createId("environment"),
      requestedBy: ownerId,
      runnerId: computerId,
      runnerBootId: "boot-1",
      bindingGeneration: 1,
      grantId: createId("grant"),
    },
  };
  let openedRow: TabRecord | undefined;
  f.options.pages.open = async (_actor, target) => ({
    id: tabId(),
    ownerId,
    kind: "page",
    computerId: DeviceIdSchema.parse(computerId),
    title: "Opened",
    url: target.url ?? null,
    openedBy: { taskId },
    pageBinding: {
      lineageId: BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`),
      sessionId: BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`),
      surfaceId: BrowserSurfaceIdSchema.parse(`bsf_${randomUUID()}`),
    },
  });
  f.options.store.open = async (write) => {
    const created: TabRecord = {
      ...row("phone"),
      id: write.id,
      kind: "page",
      title: write.title,
      url: write.kind === "page" ? (write.url ?? null) : null,
      openedBy: write.openedBy,
      pageBinding: write.kind === "page" ? (write.pageBinding ?? null) : null,
    };
    openedRow = created;
    existing.push(created);
    const layout: TabLayout = {
      revision: 2,
      items: existing.map((item) => ({ kind: "tab", tabId: item.id })),
    };
    f.setLayout(layout);
    return { tab: created, tabIds: [created.id], layout };
  };
  const snapshots = vi.spyOn(f.options.store, "snapshot");
  const windows = vi.spyOn(f.native, "windowState");
  const pageStates = vi.spyOn(f.options.pages, "state");

  const opened = await f.service.open(
    runActor,
    { kind: "page", guest: true, url: "https://example.test/" },
    "run-open-key",
    1,
  );
  expect(opened.tab.tabId).toBe(openedRow!.id);
  expect(snapshots).not.toHaveBeenCalled();
  expect(windows).not.toHaveBeenCalled();
  expect(pageStates).toHaveBeenCalledTimes(1);
  f.service.dispose();
});

it("resolves earlier projection callers without starvation when changed() fires mid-pass", async () => {
  const a = row("window"),
    f = fixture([a]);
  const firstPass = Promise.withResolvers<void>();
  const secondPass = Promise.withResolvers<void>();
  let pass = 0;
  f.native.windowState = vi.fn(async () => {
    pass += 1;
    if (pass === 1) await firstPass.promise;
    else await secondPass.promise;
    return { state: "asleep" as const, usedBy: [] };
  });

  const firstCaller = f.service.project(actor);
  await vi.waitFor(() => {
    expect(pass).toBe(1);
  });

  // A new mutation arrives while the first pass is still in flight.
  a.title = "Updated during pass 1";
  f.service.changed(ownerId, [a.id]);
  const secondCaller = f.service.project(actor);

  // Finishing pass 1 must immediately resolve the first caller without waiting for pass 2.
  firstPass.resolve();
  const firstResult = await withTimeout(firstCaller, 1_000, {
    timeoutError: () => new Error("First caller starved behind later invalidation"),
  });
  expect(firstResult.tabs[0]?.title).toBe("window");

  // Second caller advances to pass 2 and sees the updated state.
  await vi.waitFor(() => {
    expect(pass).toBe(2);
  });
  secondPass.resolve();
  const secondResult = await secondCaller;
  expect(secondResult.tabs[0]?.title).toBe("Updated during pass 1");
  f.service.dispose();
});

it("refreshes only the matching window tab on windowChanged()", async () => {
  const first = row("window"),
    second = row("window"),
    f = fixture([first, second]);
  await f.service.project(actor);
  const reads = vi.spyOn(f.options.store, "snapshot");
  const windowStates = vi.spyOn(f.native, "windowState");
  windowStates.mockResolvedValueOnce({
    state: "unavailable",
    unavailableCode: "window-closed",
    unavailableReason: "Window closed",
    usedBy: [],
  });

  f.service.windowChanged(ownerId, first.windowId!);
  const projected = await f.service.project(actor);
  expect(reads).not.toHaveBeenCalled();
  expect(windowStates).toHaveBeenCalledTimes(1);
  expect(windowStates).toHaveBeenCalledWith(
    ownerId,
    expect.any(String),
    first.windowId,
    first.windowApp,
    f.options.store.database,
  );
  expect(projected.tabs).toMatchObject([
    { tabId: first.id, state: "unavailable", unavailableCode: "window-closed" },
    { tabId: second.id, state: "asleep" },
  ]);
  f.service.dispose();
});

describe("targeted tab mutations, single-tab reads, and projection batching", () => {
  it("closes, opens, reopens, organizes, updates, and deletes groups via executeCommand without full-catalog projection", async () => {
    const a = row("window");
    const b = row("window");
    const c = row("window");
    const rows = [a, b, c];
    let layout: TabLayout = {
      revision: 1,
      items: rows.map((item) => ({ kind: "tab", tabId: item.id })),
    };
    const f = fixture(rows);
    const closedRows = new Map<string, TabRecord>();
    const openRow = (id: TabRecord["id"], title: string): TabRecord => ({
      ...row("window"),
      id,
      title,
    });
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.resourceLayout = vi.fn(async () => ({
      revision: layout.revision,
      entries: [],
    }));
    storeMock.resourceTabGroups = vi.fn(async (_db: unknown, _owner: unknown, ids: string[]) => {
      const map = new Map<string, string>();
      for (const item of layout.items) {
        if (item.kind === "group") {
          for (const id of item.group.tabIds) {
            if (ids.includes(id)) map.set(id, item.group.groupId);
          }
        }
      }
      return map;
    });
    storeMock.open = vi.fn(async (write: { id: TabRecord["id"]; title: string }) => {
      const created = openRow(write.id, write.title);
      rows.push(created);
      layout = {
        revision: layout.revision + 1,
        items: [...layout.items, { kind: "tab", tabId: created.id }],
      };
      return { tabIds: [created.id], layout: structuredClone(layout) };
    });
    const closeMock = vi.fn(
      async (
        _owner: unknown,
        tabIds: string[],
        _key: string,
        authorize: (tx: unknown, all: TabRecord[], current: TabLayout) => Promise<void>,
      ): Promise<{
        tabIds: string[];
        layout: TabLayout;
        replayed?: boolean;
      }> => {
        await authorize(f.options.store.database, rows, layout);
        for (const id of tabIds) {
          const found = rows.find((item) => item.id === id && !item.closedAt);
          if (found) {
            found.closedAt = new Date();
            closedRows.set(id, found);
          }
        }
        layout = {
          revision: layout.revision + 1,
          items: layout.items.filter((item) => item.kind !== "tab" || !tabIds.includes(item.tabId)),
        };
        return { tabIds, layout: structuredClone(layout) };
      },
    );
    storeMock.close = closeMock;
    storeMock.reopen = vi.fn(async (_owner: unknown, targetId?: string) => {
      const found = targetId ? closedRows.get(targetId) : [...closedRows.values()].at(-1);
      if (!found) throw new Error("missing closed row");
      found.closedAt = null;
      found.generation += 1;
      closedRows.delete(found.id);
      layout = {
        revision: layout.revision + 1,
        items: [...layout.items, { kind: "tab", tabId: found.id }],
      };
      return { tabIds: [found.id], layout: structuredClone(layout) };
    });
    const groupId = TabGroupIdSchema.parse(`tgp_${randomUUID()}`);
    storeMock.organize = vi.fn(async (_owner: unknown, input: { tabIds: TabRecord["id"][] }) => {
      layout = {
        revision: layout.revision + 1,
        items: [
          {
            kind: "group",
            group: {
              groupId,
              name: "Work",
              color: "blue",
              collapsed: false,
              tabIds: [...input.tabIds],
            },
          },
          ...layout.items.filter(
            (item) => item.kind !== "tab" || !input.tabIds.includes(item.tabId),
          ),
        ],
      };
      return { tabIds: input.tabIds, layout: structuredClone(layout) };
    });
    storeMock.updateGroup = vi.fn(async (_owner: unknown, input: { name?: string }) => {
      layout = {
        revision: layout.revision + 1,
        items: layout.items.map((item) =>
          item.kind === "group" && item.group.groupId === groupId
            ? {
                kind: "group",
                group: { ...item.group, name: input.name ?? item.group.name },
              }
            : item,
        ),
      };
      return { tabIds: [a.id], layout: structuredClone(layout) };
    });
    storeMock.deleteGroup = vi.fn(async () => {
      layout = {
        revision: layout.revision + 1,
        items: layout.items.flatMap<TabLayout["items"][number]>((item) =>
          item.kind === "group" && item.group.groupId === groupId
            ? item.group.tabIds.map((id) => ({ kind: "tab" as const, tabId: id }))
            : [item],
        ),
      };
      return { tabIds: [a.id], layout: structuredClone(layout) };
    });

    // Warm the owner catalog once.
    await f.service.project(actor);

    const snapshots = vi.spyOn(f.options.store, "snapshot");
    const windowStates = vi.spyOn(f.native, "windowState");
    snapshots.mockClear();
    windowStates.mockClear();

    // Close does ZERO snapshot reads and ZERO windowState probes, and updates the cache.
    const closed = await f.service.executeCommand(ownerId, {
      type: "tab.close",
      idempotencyKey: "close-b",
      tabIds: [b.id],
    });
    expect(closed).toMatchObject({
      type: "tab.close",
      closed: [b.id],
      failed: [],
      layout: { revision: 2 },
    });
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).not.toHaveBeenCalled();
    expect((await f.service.project(actor)).tabs.map((tab) => tab.tabId)).toEqual([a.id, c.id]);
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).not.toHaveBeenCalled();

    // Reopen projects ONLY the reopened tab (1 windowState call, 0 snapshots).
    const reopened = await f.service.executeCommand(ownerId, {
      type: "tab.reopen",
      idempotencyKey: "reopen-b",
      tabId: b.id,
    });
    expect(reopened).toMatchObject({
      type: "tab.reopen",
      tab: { tabId: b.id },
      layout: { revision: 3 },
    });
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).toHaveBeenCalledTimes(1);
    windowStates.mockClear();

    // Organize projects ONLY the moved tab(s), updates groupId on cache cleanly.
    const organized = await f.service.executeCommand(ownerId, {
      type: "tab.organize",
      idempotencyKey: "org-a",
      tabIds: [a.id],
      group: { name: "Work", color: "blue" },
    });
    expect(organized).toMatchObject({
      type: "tab.organize",
      tabs: [{ tabId: a.id, groupId }],
      layout: { revision: 4 },
    });
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).toHaveBeenCalledTimes(1);
    windowStates.mockClear();

    // Update group does ZERO tab projections and updates cached layout.
    const updatedGroup = await f.service.executeCommand(ownerId, {
      type: "tab.group.update",
      idempotencyKey: "rename-group",
      groupId,
      name: "Focus",
    });
    expect(updatedGroup).toMatchObject({
      type: "tab.group.update",
      group: { groupId, name: "Focus" },
      layout: { revision: 5 },
    });
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).not.toHaveBeenCalled();

    // Delete group does ZERO tab projections and clears cached groupId.
    const deletedGroup = await f.service.executeCommand(ownerId, {
      type: "tab.group.delete",
      idempotencyKey: "delete-group",
      groupId,
    });
    expect(deletedGroup).toMatchObject({
      type: "tab.group.delete",
      layout: { revision: 6 },
    });
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).not.toHaveBeenCalled();
    const afterDelete = await f.service.project(actor);
    expect(afterDelete.tabs.find((tab) => tab.tabId === a.id)?.groupId).toBeNull();
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).not.toHaveBeenCalled();

    // Open projects ONLY the newly opened tab.
    f.native.resolveWindow = vi.fn(async () => ({
      windowId: WindowIdSchema.parse(`win_${randomUUID()}`),
      app: { bundleId: "test.app", displayName: "Test", teamId: null },
      appName: "Test",
      bundleId: "test.app",
      title: "Opened",
    }));
    const opened = await f.service.executeCommand(ownerId, {
      type: "tab.open",
      idempotencyKey: "open-d",
      target: { kind: "window", computerId: a.computerId, bundleId: "test.app" },
    });
    expect(opened).toMatchObject({
      type: "tab.open",
      layout: { revision: 7 },
    });
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).toHaveBeenCalledTimes(1);

    // Idempotent replay returning an older layout revision must NOT regress cached layout
    // and must NOT terminate viewers for a reopened tab or return stale historical layout.
    const closeOwnerViews = vi.spyOn(f.native, "closeOwnerViews");
    closeOwnerViews.mockClear();
    closeMock.mockImplementationOnce(
      async (
        _owner: unknown,
        _tabIds: string[],
        _key: string,
        authorize: (tx: unknown, all: TabRecord[], current: TabLayout) => Promise<void>,
      ) => {
        // Real TabStore runs authorize against current open rows before returning the replay receipt.
        await authorize(f.options.store.database, rows, layout);
        return {
          tabIds: [b.id],
          layout: structuredClone(layout),
          replayed: true,
        };
      },
    );
    const replayedClose = await f.service.executeCommand(ownerId, {
      type: "tab.close",
      idempotencyKey: "close-b",
      tabIds: [b.id],
    });
    expect(closeOwnerViews).not.toHaveBeenCalled();
    expect(replayedClose).toMatchObject({
      type: "tab.close",
      layout: { revision: 7 },
    });
    const current = await f.service.project(actor);
    expect(current.layout.revision).toBe(7);
    expect(current.tabs).toHaveLength(4);
    f.service.dispose();
  });

  it("invalidates warm catalog when post-commit projection fails after open/reopen/organize", async () => {
    const a = row("window");
    const rows = [a];
    let layout: TabLayout = {
      revision: 1,
      items: [{ kind: "tab", tabId: a.id }],
    };
    const f = fixture(rows);
    f.setLayout(layout);
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.resourceLayout = vi.fn(async () => ({ revision: layout.revision, entries: [] }));
    storeMock.open = vi.fn(async (write: { id: TabRecord["id"]; title: string }) => {
      const created = { ...row("window"), id: write.id, title: write.title };
      rows.push(created);
      layout = {
        revision: layout.revision + 1,
        items: [...layout.items, { kind: "tab", tabId: created.id }],
      };
      f.setLayout(layout);
      return { tabIds: [created.id], layout: structuredClone(layout) };
    });
    f.native.resolveWindow = vi.fn(async () => ({
      windowId: WindowIdSchema.parse(`win_${randomUUID()}`),
      app: { bundleId: "test.app", displayName: "Test", teamId: null },
      appName: "Test",
      bundleId: "test.app",
      title: "Opened",
    }));

    // Warm catalog at revision 1.
    expect((await f.service.project(actor)).tabs).toHaveLength(1);

    // Simulate post-commit projection failure during open.
    const windowState = vi.spyOn(f.native, "windowState");
    windowState.mockRejectedValueOnce(new Error("transient projection failure"));
    await expect(
      f.service.executeCommand(ownerId, {
        type: "tab.open",
        idempotencyKey: "open-fail-proj",
        target: { kind: "window", computerId: a.computerId, bundleId: "test.app" },
      }),
    ).rejects.toThrow("transient projection failure");

    // Warm catalog must have been invalidated so next project() sees the committed revision 2.
    const afterFailure = await f.service.project(actor);
    expect(afterFailure.layout.revision).toBe(2);
    expect(afterFailure.tabs).toHaveLength(2);
    f.service.dispose();
  });

  it("preserves mid-projection invalidations during organize and open without erasing newer updates", async () => {
    const a = row("window");
    const b = row("window");
    const rows = [a, b];
    let layout: TabLayout = {
      revision: 1,
      items: rows.map((item) => ({ kind: "tab", tabId: item.id })),
    };
    const f = fixture(rows);
    f.setLayout(layout);
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.resourceLayout = vi.fn(async () => ({ revision: layout.revision, entries: [] }));
    storeMock.organize = vi.fn(async () => {
      layout = {
        revision: layout.revision + 1,
        items: [
          { kind: "tab", tabId: b.id },
          { kind: "tab", tabId: a.id },
        ],
      };
      f.setLayout(layout);
      return { tabIds: [b.id], layout: structuredClone(layout) };
    });

    await f.service.project(actor);

    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.native.windowState = vi.fn(async () => {
      started.resolve();
      await finish.promise;
      return { state: "asleep" as const, usedBy: [] };
    });

    const organizing = f.service.executeCommand(ownerId, {
      type: "tab.organize",
      idempotencyKey: "move-b",
      tabIds: [b.id],
      group: null,
      beforeTabId: a.id,
    });
    await started.promise;

    // A title update + invalidation arrives while organize's projection is still in flight.
    b.title = "Fresh Title After Move";
    f.service.changed(ownerId, [b.id]);

    finish.resolve();
    await organizing;

    // Reset windowState for the follow-up refresh.
    f.native.windowState = vi.fn(async () => ({ state: "asleep" as const, usedBy: [] }));
    const projected = await f.service.project(actor);
    expect(projected.tabs.map((tab) => tab.tabId)).toEqual([b.id, a.id]);
    expect(projected.tabs[0]?.title).toBe("Fresh Title After Move");
    f.service.dispose();
  });

  it("does not overwrite a newer groupId when organize runs concurrently with activate", async () => {
    const a = row("window");
    const rows = [a];
    const groupId = TabGroupIdSchema.parse(`tgp_${randomUUID()}`);
    let layout: TabLayout = {
      revision: 1,
      items: [{ kind: "tab", tabId: a.id }],
    };
    const f = fixture(rows);
    f.setLayout(layout);
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.resourceTabGroups = vi.fn(async () => new Map());
    storeMock.organize = vi.fn(async () => {
      layout = {
        revision: layout.revision + 1,
        items: [
          {
            kind: "group",
            group: {
              groupId,
              name: "Grouped",
              color: "blue",
              collapsed: false,
              tabIds: [a.id],
            },
          },
        ],
      };
      f.setLayout(layout);
      return { tabIds: [a.id], layout: structuredClone(layout) };
    });
    f.native.openOwnerView = vi.fn(async () => ({}) as ComputerView);

    await f.service.project(actor);

    const fenceStarted = Promise.withResolvers<void>();
    const finishFence = Promise.withResolvers<void>();
    const originalGet = f.options.store.get.bind(f.options.store);
    let getCalls = 0;
    f.options.store.get = vi.fn(async (owner, id) => {
      getCalls += 1;
      // 1st get: activate #row, 2nd get: activate this.get, 3rd get: activate #fence
      if (getCalls === 3) {
        fenceStarted.resolve();
        await finishFence.promise;
      }
      return originalGet(owner, id);
    });

    const activating = f.service.activate(ownerId, a.id, "act-1");
    await fenceStarted.promise;

    // Organize moves `a` into `groupId` while activate is paused at #fence.
    await f.service.executeCommand(ownerId, {
      type: "tab.organize",
      idempotencyKey: "group-a",
      tabIds: [a.id],
      group: { name: "Grouped", color: "blue" },
    });

    finishFence.resolve();
    await activating;

    // Catalog must retain `groupId` from organize rather than being overwritten with null.
    const after = await f.service.project(actor);
    expect(after.tabs[0]?.groupId).toBe(groupId);
    f.service.dispose();
  });

  it("answers a replayed group.update from the list as it is, so a deleted group throws not_found", async () => {
    const a = row("window");
    const groupId = TabGroupIdSchema.parse(`tgp_${randomUUID()}`);
    const layout: TabLayout = {
      revision: 3,
      items: [{ kind: "tab", tabId: a.id }],
    };
    const f = fixture([a]);
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.updateGroup = vi.fn(async () => ({
      tabIds: [a.id],
      layout,
      replayed: true,
    }));

    await expect(
      f.service.executeCommand(ownerId, {
        type: "tab.group.update",
        idempotencyKey: "rename-old",
        groupId,
        name: "Renamed",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    f.service.dispose();
  });

  it("does not let an older organize overwrite a refresh that already completed while paused", async () => {
    const a = row("window");
    const b = row("window");
    b.title = "Original";
    const rows = [a, b];
    let layout: TabLayout = {
      revision: 1,
      items: rows.map((item) => ({ kind: "tab", tabId: item.id })),
    };
    const f = fixture(rows);
    f.setLayout(layout);
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.organize = vi.fn(async () => {
      layout = {
        revision: layout.revision + 1,
        items: [
          { kind: "tab", tabId: b.id },
          { kind: "tab", tabId: a.id },
        ],
      };
      f.setLayout(layout);
      return { tabIds: [b.id], layout: structuredClone(layout) };
    });

    await f.service.project(actor);

    const organizePaused = Promise.withResolvers<void>();
    const resumeOrganize = Promise.withResolvers<void>();
    let calls = 0;
    f.native.windowState = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        organizePaused.resolve();
        await resumeOrganize.promise;
      }
      return { state: "asleep" as const, usedBy: [] };
    });

    const organizing = f.service.executeCommand(ownerId, {
      type: "tab.organize",
      idempotencyKey: "org-raced",
      tabIds: [b.id],
      group: null,
      beforeTabId: a.id,
    });
    await organizePaused.promise;

    // While organize is paused, b changes AND project() completes its refresh, consuming dirty.
    b.title = "Updated";
    f.service.changed(ownerId, [b.id]);
    const refreshed = await f.service.project(actor);
    expect(refreshed.tabs.find((tab) => tab.tabId === b.id)?.title).toBe("Updated");

    // Resume the older organize; it must keep the newer refreshed row instead of overwriting with Original.
    resumeOrganize.resolve();
    await organizing;

    const after = await f.service.project(actor);
    expect(after.tabs.map((tab) => tab.tabId)).toEqual([b.id, a.id]);
    expect(after.tabs[0]?.title).toBe("Updated");
    f.service.dispose();
  });

  it("keeps the original page intent and membership fence through acquisition and rolls back a refused commit", async () => {
    const f = fixture([]);
    const target = { kind: "page", guest: true, url: "https://example.com/wanted" } as const;
    const rollback = vi.fn();
    const admitted = vi.fn();
    const sessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
    const id = tabId();
    let operation = "";
    f.options.pages.admitted = admitted;
    f.options.pages.open = async (_actor, _target, key, _typed, onRollback) => {
      operation = key;
      onRollback?.(rollback);
      f.setLayout({ revision: 2, items: [] });
      return {
        id,
        ownerId,
        kind: "page",
        computerId: DeviceIdSchema.parse(computerId),
        title: "Redirect",
        url: "https://example.com/redirect",
        openedBy: "person",
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: id },
      };
    };
    const tx = {} as Parameters<TabAuthorization>[0];
    f.options.authorize = async (_actor, check, database) => {
      if (database === tx && "pageBinding" in check) throw new Error("authority changed");
    };
    f.options.store.open = async (write, key, asked, authorize, revision) => {
      expect(operation).not.toBe("");
      expect(key).toBe(operation);
      expect(asked).toEqual(target);
      expect(write.url).toBe("https://example.com/redirect");
      expect(revision).toBe(1);
      await authorize?.(tx, [], { revision: 2, items: [] });
      throw new Error("missing authorization");
    };
    try {
      await expect(f.service.open(actor, target, "original")).rejects.toThrow("authority changed");
      expect(rollback).toHaveBeenCalledOnce();
      expect(admitted).not.toHaveBeenCalled();
    } finally {
      f.service.dispose();
    }
  });

  it("still calls pages.admitted on replayed page open and authorizes replayed reopen-latest against replayedTabIds", async () => {
    const pageRow: TabRecord = {
      ...row("phone"),
      kind: "page",
      url: "https://example.com",
      title: "Example",
      generation: 3,
      pageBinding: {
        lineageId: "lin_1" as NonNullable<TabRecord["pageBinding"]>["lineageId"],
        sessionId: "bsn_1" as NonNullable<TabRecord["pageBinding"]>["sessionId"],
        surfaceId: tabId(),
      },
    };
    pageRow.id = pageRow.pageBinding!.surfaceId;
    const reopenRow = row("window");
    const f = fixture([pageRow, reopenRow]);
    const layout: TabLayout = {
      revision: 3,
      items: [
        { kind: "tab", tabId: pageRow.id },
        { kind: "tab", tabId: reopenRow.id },
      ],
    };
    f.setLayout(layout);
    const admitted = vi.fn(async () => {});
    f.options.pages.admitted = admitted;
    f.options.pages.open = vi.fn(async () => ({
      id: pageRow.id,
      ownerId,
      kind: "page" as const,
      computerId: pageRow.computerId,
      title: "Example",
      url: "https://example.com",
      openedBy: "person" as const,
      pageBinding: pageRow.pageBinding!,
    }));
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.resourceLayout = vi.fn(async () => ({ revision: layout.revision, entries: [] }));
    storeMock.open = vi.fn(async () => ({
      tabIds: [pageRow.id],
      layout: structuredClone(layout),
      replayed: true,
    }));

    await f.service.executeCommand(ownerId, {
      type: "tab.open",
      idempotencyKey: "open-page-replay",
      target: {
        kind: "page",
        computerId: pageRow.computerId,
        guest: true,
        url: "https://example.com",
      },
    });
    expect(admitted).toHaveBeenCalledTimes(1);

    // Replaying reopen without tabId when no closed rows remain must authorize against replayedTabIds.
    storeMock.reopen = vi.fn(
      async (
        _owner: unknown,
        _target: unknown,
        _key: string,
        authorize: (
          tx: unknown,
          all: TabRecord[],
          current: TabLayout,
          replayedTabIds?: readonly TabRecord["id"][],
        ) => Promise<void>,
      ) => {
        await authorize(f.options.store.database, [reopenRow], layout, [reopenRow.id]);
        return {
          tabIds: [reopenRow.id],
          layout: structuredClone(layout),
          replayed: true,
        };
      },
    );
    const reopened = await f.service.executeCommand(ownerId, {
      type: "tab.reopen",
      idempotencyKey: "reopen-latest-replay",
    });
    expect(reopened).toMatchObject({ type: "tab.reopen", tab: { tabId: reopenRow.id } });
    f.service.dispose();
  });

  it("does not let a paused organize overwrite a completed activation in the warm catalog", async () => {
    const a = row("window");
    const b = row("window");
    const rows = [a, b];
    let layout: TabLayout = {
      revision: 1,
      items: rows.map((item) => ({ kind: "tab", tabId: item.id })),
    };
    const f = fixture(rows);
    f.setLayout(layout);
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.resourceTabGroups = vi.fn(async () => new Map());
    storeMock.organize = vi.fn(async () => {
      layout = {
        revision: layout.revision + 1,
        items: [
          { kind: "tab", tabId: b.id },
          { kind: "tab", tabId: a.id },
        ],
      };
      f.setLayout(layout);
      return { tabIds: [b.id], layout: structuredClone(layout) };
    });
    f.native.openOwnerView = vi.fn(async () => ({}) as ComputerView);

    await f.service.project(actor);

    const organizePaused = Promise.withResolvers<void>();
    const resumeOrganize = Promise.withResolvers<void>();
    let stateCalls = 0;
    f.native.windowState = vi.fn(async () => {
      stateCalls += 1;
      if (stateCalls === 1) {
        organizePaused.resolve();
        await resumeOrganize.promise;
        return { state: "asleep" as const, usedBy: [] };
      }
      return { state: "open" as const, usedBy: [] };
    });

    const organizing = f.service.executeCommand(ownerId, {
      type: "tab.organize",
      idempotencyKey: "org-vs-activate",
      tabIds: [b.id],
      group: null,
      beforeTabId: a.id,
    });
    await organizePaused.promise;

    // Activate b while organize is paused -> completes and records b as "open".
    const activated = await f.service.activate(ownerId, b.id, "act-b");
    expect(activated.tab.state).toBe("open");

    // Resume the older organize; it must not overwrite "open" with its stale "asleep" projection.
    resumeOrganize.resolve();
    await organizing;

    const after = await f.service.project(actor);
    expect(after.tabs.find((tab) => tab.tabId === b.id)?.state).toBe("open");
    f.service.dispose();
  });

  it("projects only the single target tab for get() and authorizeShow()", async () => {
    const rows = Array.from({ length: 10 }, () => row("window"));
    const f = fixture(rows);
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.resourceTabGroups = vi.fn(async () => new Map());
    const snapshots = vi.spyOn(f.options.store, "snapshot");
    const windowStates = vi.spyOn(f.native, "windowState");

    const single = await f.service.get(ownerId, rows[3]!.id);
    expect(single.tabId).toBe(rows[3]!.id);
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).toHaveBeenCalledTimes(1);

    windowStates.mockClear();
    const shown = await f.service.authorizeShow(
      {
        kind: "run",
        claims: {
          aud: "opensteer-run-tools",
          bindingGeneration: 1,
          environmentId: createId("environment"),
          requestedBy: ownerId,
          runId: createId("run"),
          runnerBootId: "boot",
          runnerId: computerId,
          threadId: taskId,
          exp: 100,
          iat: 1,
          iss: "opensteer-host",
          jti: "token",
        },
      },
      rows[5]!.id,
    );
    expect(shown.tabId).toBe(rows[5]!.id);
    expect(snapshots).not.toHaveBeenCalled();
    expect(windowStates).toHaveBeenCalledTimes(1);
    f.service.dispose();
  });

  it("batches windowStates, deduplicates plugin pages, and reuses computer.selfRunnerId", async () => {
    const pluginId = `app_${randomUUID()}`;
    const win1 = row("window");
    const win2 = row("window");
    const app1 = { ...row(), kind: "plugin" as const, pluginId };
    const app2 = { ...row(), kind: "plugin" as const, pluginId };
    const f = fixture([win1, win2, app1, app2]);
    const selfRunnerId = RunnerIdSchema.parse(computerId);
    f.options.computer = async () => ({
      name: "Computer",
      connected: true,
      removed: false,
      selfRunnerId,
    });
    const requireRunner = vi.spyOn(f.options.devices, "requireDeviceSelfRunnerId");
    const pluginPages = vi.fn(
      async () => new Map([[pluginId, { name: "Dashboard", state: "open" as const }]]),
    );
    f.options.plugins.pages = pluginPages;
    const windowStatesBatch = vi.fn(
      async (_owner: unknown, windows: readonly { readonly tabId: TabRecord["id"] }[]) =>
        new Map(
          windows.map((entry) => [entry.tabId, { state: "asleep" as const, usedBy: [{ taskId }] }]),
        ),
    );
    f.native.windowStates = windowStatesBatch;
    const singleWindowState = vi.spyOn(f.native, "windowState");

    const projected = await f.service.project(actor);
    expect(projected.tabs).toHaveLength(4);
    expect(requireRunner).not.toHaveBeenCalled();
    expect(pluginPages.mock.calls).toEqual([[ownerId, [pluginId], f.options.store.database]]);
    expect(windowStatesBatch).toHaveBeenCalledTimes(1);
    expect(windowStatesBatch.mock.calls[0]?.[1]).toHaveLength(2);
    expect(singleWindowState).not.toHaveBeenCalled();
    f.service.dispose();
  });

  it("asks once for the plugins of all its tabs, and never for one on a removed computer", async () => {
    const plugin = (title: string, computer: string = computerId) => ({
      ...row(),
      kind: "plugin" as const,
      title,
      computerId: DeviceIdSchema.parse(computer),
      pluginId: `app_${randomUUID()}`,
    });
    const gone = DeviceIdSchema.parse(createId("runner"));
    const shown = {
      open: plugin("Old name"),
      off: plugin("Off"),
      stopped: plugin("Stopped"),
      failed: plugin("Failed"),
      offline: plugin("Offline"),
    };
    const none = plugin("No page"),
      removed = plugin("Removed computer", gone);
    const f = fixture([removed, none, ...Object.values(shown).reverse()]);
    f.options.computer = async (_owner, id) => ({
      name: "Computer",
      connected: true,
      removed: id === gone,
    });
    // `page` stays the fixture's, which throws: a plugin without a page is not looked up again.
    const pages = vi.fn<TabServiceOptions["plugins"]["pages"]>(
      async () =>
        new Map([
          [none.pluginId, null],
          ...Object.entries(shown).map(
            ([state, { pluginId }]) =>
              [pluginId, { name: `Now ${state}`, state: state as keyof typeof shown }] as const,
          ),
        ]),
    );
    f.options.plugins.pages = pages;
    const { tabs } = await f.service.project(actor);
    expect(pages).toHaveBeenCalledTimes(1);
    expect(new Set(pages.mock.calls[0]![1])).toEqual(
      new Set([none, ...Object.values(shown)].map(({ pluginId }) => pluginId)),
    );
    expect(tabs.map((tab) => [tab.title, tab.unavailableCode ?? tab.state])).toEqual([
      ["Removed computer", "computer-removed"],
      ["No page", "plugin-no-page"],
      ["Now offline", "computer-offline"],
      ["Now failed", "plugin-failed"],
      ["Now stopped", "plugin-stopped"],
      ["Now off", "plugin-off"],
      ["Now open", "open"],
    ]);
    f.service.dispose();
  });
});

describe("the person's pinned tabs", () => {
  const agent: TabActor = {
    kind: "browser-binding",
    authority: { agentBindingId: "run:test", ownerId },
    owner: { kind: "task", threadId: taskId },
  };
  /** Two pins and two listed tabs, over a store that runs its admissions as the real one does. */
  function pinned() {
    const rows = [row(), row(), row(), row()];
    const f = fixture(rows);
    const layout: TabLayout = {
      revision: 3,
      items: rows.map(({ id }, index) => ({
        kind: "tab",
        tabId: id,
        ...(index < 2 ? { pinned: true as const } : {}),
      })),
    };
    f.setLayout(layout);
    const admit = async (authorize: TabAuthorization | undefined) =>
      authorize?.({} as Parameters<TabAuthorization>[0], rows, structuredClone(layout));
    f.options.store.close = async (_owner, ids, _key, authorize, include) => {
      await admit(authorize);
      return { tabIds: ids.filter((id) => include?.(rows.find((row) => row.id === id)!)), layout };
    };
    const organize = vi.fn(async (_owner, input, _key, authorize) => {
      await admit(authorize);
      return { tabIds: [...input.tabIds], layout };
    }) as unknown as TabStore["organize"];
    f.options.store.organize = organize;
    return { ...f, ids: rows.map(({ id }) => id) };
  }

  it("stay open for an agent, which is told why and closes the rest", async () => {
    const f = pinned();
    const [pin, , listed] = f.ids as [TabRecord["id"], TabRecord["id"], TabRecord["id"]];
    try {
      expect(await f.service.close(agent, [pin, listed], "agent-close")).toEqual({
        closed: [listed],
        failed: [
          {
            tabId: pin,
            error: expect.objectContaining({
              code: "access_denied",
              message: "The person pinned this tab, so only they can close it.",
              next: expect.stringContaining("You can still work in it."),
            }),
          },
        ],
      });
      expect(await f.service.close(actor, [pin], "person-close")).toEqual({
        closed: [pin],
        failed: [],
      });
    } finally {
      f.service.dispose();
    }
  });

  it("stay where they are: no agent moves, groups, pins or unpins one, by tool or command", async () => {
    const f = pinned();
    const [pin, , listed] = f.ids as [TabRecord["id"], TabRecord["id"], TabRecord["id"]];
    try {
      const group = { name: "Trip", color: "blue" } as const;
      for (const input of [
        { tabIds: [pin], group: null },
        { tabIds: [listed, pin], group },
        { tabIds: [listed], group: null, pinned: true },
        { tabIds: [pin], group: null, pinned: false },
      ]) {
        await expect(f.service.organize(agent, input, "agent")).rejects.toMatchObject({
          code: "forbidden",
        });
        await expect(
          f.service.executeCommand(agent, {
            type: "tab.organize",
            idempotencyKey: "agent-command",
            ...input,
          }),
        ).rejects.toMatchObject({ code: "forbidden" });
      }
      await f.service.organize(agent, { tabIds: [listed], group }, "agent-listed");
      await f.service.organize(actor, { tabIds: [listed], group: null, pinned: true }, "person");
      expect(vi.mocked(f.options.store.organize).mock.lastCall?.[1]).toMatchObject({
        pinned: true,
      });
    } finally {
      f.service.dispose();
    }
  });

  it("are named to agents beside the tabs they list", async () => {
    const f = pinned();
    try {
      expect((await f.service.list(agent, {})).pinnedTabIds).toEqual(f.ids.slice(0, 2));
      f.options.canRead = async (_actor, tab) => tab.id !== f.ids[0];
      f.service.changed(ownerId);
      expect((await f.service.list(agent, {})).pinnedTabIds).toEqual([f.ids[1]]);
    } finally {
      f.service.dispose();
    }
  });
});

describe("closing a group", () => {
  it("answers a replay with the same key exactly as the first call answered", async () => {
    const [kept, closed] = [row(), row()];
    const groupId = TabGroupIdSchema.parse(`tgp_${randomUUID()}`);
    const f = fixture([kept, closed]);
    const group = (tabIds: TabRecord["id"][]): TabLayout["items"][number] => ({
      kind: "group",
      group: { groupId, name: "Research", color: "blue", collapsed: false, tabIds },
    });
    let layout: TabLayout = { revision: 1, items: [group([kept.id, closed.id])] };
    const answered = new Map<
      string,
      { tabIds: TabRecord["id"][]; keptTabIds: TabRecord["id"][] }
    >();
    // As the store does: authority first, then a replay's stored answer or the close itself.
    (f.options.store as unknown as Record<string, unknown>).closeGroup = async (
      _owner: unknown,
      _group: unknown,
      key: string,
      authorize: TabAuthorization,
      canClose: (row: TabRecord) => boolean,
    ) => {
      const open = [kept, closed].filter((row) => !row.closedAt);
      await authorize({} as never, open, structuredClone(layout));
      const stored = answered.get(key);
      if (stored) return { ...structuredClone(stored), layout, replayed: true };
      const tabIds = open.filter(canClose).map((row) => row.id);
      for (const row of open) if (tabIds.includes(row.id)) row.closedAt = new Date();
      const keptTabIds = open.filter((row) => !tabIds.includes(row.id)).map((row) => row.id);
      layout = { revision: 2, items: keptTabIds.length ? [group(keptTabIds)] : [] };
      answered.set(key, { tabIds, keptTabIds });
      return { tabIds, keptTabIds, layout: structuredClone(layout) };
    };
    // The first call may not close `kept`; by the replay that refusal has gone.
    let refused = new Set([kept.id]);
    f.options.deniedRows = async () => refused;
    const first = await f.service.closeGroup(actor, groupId, "close-group");
    expect(first).toMatchObject({
      closed: [closed.id],
      failed: [{ tabId: kept.id }],
      groupClosed: false,
    });
    refused = new Set();
    const replay = await f.service.closeGroup(actor, groupId, "close-group");
    expect({ ...replay, layout: undefined }).toEqual({ ...first, layout: undefined });
    f.service.dispose();
  });

  it("returns owner-only sessionId on resourceTabs only for open page tabs", async () => {
    const sessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
    const makePage = (id = tabId()): TabRecord => ({
      ...row("phone"),
      id,
      kind: "page",
      url: "https://example.test/",
      pageBinding: {
        lineageId: sessionId,
        sessionId,
        surfaceId: BrowserSurfaceIdSchema.parse(id),
      },
    });
    const openPage = makePage();
    const asleepPage = makePage();
    const windowTab = row("window");
    const f = fixture([openPage, asleepPage, windowTab]);
    const storeMock = f.options.store as unknown as Record<string, unknown>;
    storeMock.resourceTabs = vi.fn(async () => [openPage, asleepPage, windowTab]);
    storeMock.resourcePageGroups = vi.fn(async () => new Map());
    f.options.pages.state = vi.fn(async (_actor, record) =>
      record.id === asleepPage.id
        ? { state: "asleep" as const, usedBy: [] }
        : { state: "open" as const, usedBy: [] },
    );
    const entries = await f.service.resourceTabs(ownerId, {} as never, { limit: 10 });
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    expect(byId.get(openPage.id)).toMatchObject({
      id: openPage.id,
      sessionId,
      tab: { tabId: openPage.id, state: "open" },
    });
    expect("sessionId" in (byId.get(asleepPage.id) ?? {})).toBe(false);
    expect("sessionId" in (byId.get(windowTab.id) ?? {})).toBe(false);

    f.options.pages.hosted = (record) => record.id === openPage.id;
    f.options.computer = async () => ({ name: "Computer", connected: false, removed: false });
    const offline = await f.service.resourceTabs(ownerId, {} as never, { limit: 10 });
    expect(offline.find((entry) => entry.id === openPage.id)).toMatchObject({
      sessionId,
      tab: { state: "open" },
    });
    expect(offline.find((entry) => entry.id === asleepPage.id)?.tab).toMatchObject({
      unavailableCode: "computer-offline",
    });
    f.options.computer = async () => ({ name: "Computer", connected: false, removed: true });
    const removed = await f.service.resourceTabs(ownerId, {} as never, { limit: 10 });
    expect(removed.every((entry) => !entry.sessionId)).toBe(true);
    f.service.dispose();
  });

  it("tombstones closed Guest tabs, supports idempotent replay after hard-delete, and refuses Guest reopen", async () => {
    const guest: TabRecord = {
      ...row("phone"),
      id: TabIdSchema.parse(`bsf_${randomUUID()}`),
      kind: "page",
      title: "Private Search",
      url: "https://private.example/secret",
      profileId: null,
      profileName: null,
      openedBy: "person",
      pageBinding: null,
    };
    const saved: TabRecord = {
      ...row("phone"),
      id: TabIdSchema.parse(`bsf_${randomUUID()}`),
      kind: "page",
      title: "Saved Page",
      url: "https://saved.example/",
      profileId: createId("browserProfile"),
      profileName: "Default",
      openedBy: "person",
      pageBinding: null,
    };
    const rows = [guest, saved];
    let currentLayout: TabLayout = {
      revision: 1,
      items: [
        { kind: "tab", tabId: guest.id },
        { kind: "tab", tabId: saved.id },
      ],
    };
    const f = fixture(rows);
    let closedGuestOnce = false;
    f.options.store.close = async (_owner, ids, _key, authorize, include) => {
      if (closedGuestOnce) {
        // Hard-deleted Guest row is gone from DB; replay passes replayedTabIds to authorize.
        await authorize?.({} as never, rows, currentLayout, [guest.id]);
        return { tabIds: [guest.id], layout: currentLayout };
      }
      await authorize?.({} as never, rows, currentLayout);
      const closing = rows.filter(
        (entry) => ids.includes(entry.id) && (!include || include(entry)),
      );
      for (const entry of closing) {
        if (entry.profileId === null) {
          rows.splice(rows.indexOf(entry), 1);
          closedGuestOnce = true;
        } else {
          entry.closedAt = new Date();
        }
      }
      currentLayout = {
        revision: currentLayout.revision + 1,
        items: currentLayout.items.filter(
          (item) => item.kind !== "tab" || !closing.some((entry) => entry.id === item.tabId),
        ),
      };
      return { tabIds: closing.map((entry) => entry.id), layout: currentLayout };
    };
    f.options.store.reopen = async (_owner, _id, _key, authorize) => {
      await authorize?.({} as never, [guest], currentLayout);
      return { tabIds: [], layout: currentLayout };
    };
    try {
      expect(f.service.isGuestTabTombstoned(guest.id)).toBe(false);
      const first = await f.service.close(actor, [guest.id], "close-guest");
      expect(first).toEqual({ closed: [guest.id], failed: [] });
      expect(f.service.isGuestTabTombstoned(guest.id)).toBe(true);

      // Replaying the close after Guest row hard-deletion succeeds cleanly.
      const replay = await f.service.close(actor, [guest.id], "close-guest");
      expect(replay).toEqual({ closed: [guest.id], failed: [] });

      // Explicit or latest reopen refuses a Guest page tab even if a legacy closed row were present.
      guest.closedAt = new Date();
      await expect(f.service.reopen(actor, guest.id, "reopen-guest")).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(f.service.reopen(actor, undefined, "reopen-latest")).rejects.toMatchObject({
        code: "not_found",
      });
    } finally {
      f.service.dispose();
    }
  });

  it("registers and declaratively syncs local tabs, blocks tombstoned Guest resurrection, and projects local metadata", async () => {
    const guestId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const liveId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const rows: TabRecord[] = [];
    let currentLayout: TabLayout = { revision: 1, items: [] };
    const f = fixture(rows);
    f.options.store.snapshot = async () => ({
      rows: rows.filter((entry) => !entry.closedAt),
      layout: structuredClone(currentLayout),
    });
    f.options.store.rows = async (_owner, ids) =>
      rows
        .filter((entry) => ids.includes(entry.id) && !entry.closedAt)
        .map((entry) => structuredClone(entry));
    let closeWhileWaiting = false;
    f.options.store.syncLocal = async (input, _request, authorize) => {
      if (closeWhileWaiting) {
        f.service.recordClosedGuestTab(guestId);
        closeWhileWaiting = false;
      }
      await authorize?.({} as never, rows, currentLayout);
      const tabIds: TabRecord["id"][] = [];
      const closeTabIds: TabRecord["id"][] = [];
      for (const entry of input.tabs) {
        if (input.tombstonedTabIds?.has(entry.tabId)) {
          closeTabIds.push(entry.tabId);
          continue;
        }
        const record: TabRecord = {
          ...row("phone"),
          id: entry.tabId,
          kind: "page",
          computerId: input.computerId,
          title: entry.title,
          url: entry.url,
          profileId: entry.profileId,
          profileName: entry.profileName,
          openedBy: "person",
          pageBinding: null,
        };
        const existingIndex = rows.findIndex((candidate) => candidate.id === entry.tabId);
        if (existingIndex >= 0) rows[existingIndex] = record;
        else {
          rows.push(record);
          currentLayout = {
            revision: currentLayout.revision + 1,
            items: [...currentLayout.items, { kind: "tab", tabId: entry.tabId }],
          };
        }
        tabIds.push(entry.tabId);
      }
      return {
        tabIds,
        closedTabIds: [],
        closedGuestTabIds: [],
        closeTabIds,
        layout: structuredClone(currentLayout),
      };
    };

    try {
      // Non-person actor cannot call tab.registerLocal / tab.syncLocal.
      await expect(
        f.service.executeCommand(
          {
            kind: "run",
            claims: {
              aud: "opensteer-run-tools",
              iss: "opensteer-host",
              iat: 0,
              exp: 9_999_999_999,
              jti: randomUUID(),
              requestedBy: ownerId,
              threadId: taskId,
              runId: createId("run"),
              environmentId: createId("environment"),
              runnerId: computerId,
              runnerBootId: `rbt_${randomUUID()}`,
              bindingGeneration: 1,
            },
          },
          {
            type: "tab.registerLocal",
            idempotencyKey: "agent-denied",
            runnerId: computerId,
            tabId: liveId,
            profileId: null,
            url: "https://example.com/",
            title: "Example",
          },
        ),
      ).rejects.toMatchObject({ code: "not_found" });

      // A remote close wins while the reconnecting device waits for the layout lock.
      closeWhileWaiting = true;

      const synced = await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            {
              tabId: guestId,
              profileId: null,
              url: "https://stale-guest.example/",
              title: "Stale Guest",
              residency: "live",
            },
            {
              tabId: liveId,
              profileId: null,
              url: "https://docs.example/",
              title: "Docs",
              pendingUrl: "https://docs.example/next",
              progress: 0.5,
              residency: "live",
            },
          ],
        },
        "sync-1",
      );
      expect(synced.closeTabIds).toEqual([guestId]);
      expect(f.service.isGuestTabTombstoned(guestId)).toBe(true);
      expect(synced.tabs.map((tab) => tab.tabId)).toEqual([liveId]);
      expect(synced.tabs[0]).toMatchObject({
        tabId: liveId,
        state: "open",
        pendingUrl: "https://docs.example/next",
        progress: 0.5,
        residency: "live",
        security: "https",
      });

      // Device acknowledges closing guestId -> tombstone clears cleanly.
      await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            {
              tabId: liveId,
              profileId: null,
              url: "https://docs.example/next",
              title: "Next",
              residency: "live",
            },
          ],
          ackedClosedTabIds: [guestId],
        },
        "sync-2",
      );
      expect(f.service.isGuestTabTombstoned(guestId)).toBe(false);

      // Removed device is refused.
      f.options.computer = async () => ({ name: "Old Mac", connected: false, removed: true });
      await expect(
        f.service.registerLocal(
          ownerId,
          {
            runnerId: computerId,
            tabId: TabIdSchema.parse(`bsf_${randomUUID()}`),
            profileId: null,
            url: "https://example.com/",
            title: "Blocked",
          },
          "removed-device",
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      f.service.dispose();
    }
  });

  it("skips store.syncLocal writes on pure transient updates and keeps Guest tombstones bounded and TTL-pruned", async () => {
    const liveId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const rows: TabRecord[] = [];
    let currentLayout: TabLayout = { revision: 1, items: [] };
    let storeSyncCalls = 0;
    const f = fixture(rows);
    f.options.store.snapshot = async () => ({
      rows: rows.filter((entry) => !entry.closedAt),
      layout: structuredClone(currentLayout),
    });
    f.options.store.rows = async (_owner, ids) =>
      rows
        .filter((entry) => ids.includes(entry.id) && !entry.closedAt)
        .map((entry) => structuredClone(entry));
    f.options.store.syncLocal = async (input, _request, authorize) => {
      storeSyncCalls += 1;
      await authorize?.({} as never, rows, currentLayout);
      const tabIds: TabRecord["id"][] = [];
      for (const entry of input.tabs) {
        const record: TabRecord = {
          ...row("phone"),
          id: entry.tabId,
          kind: "page",
          computerId: input.computerId,
          title: entry.title,
          url: entry.url,
          profileId: entry.profileId,
          profileName: entry.profileName,
          openedBy: "person",
          pageBinding: null,
        };
        const existingIndex = rows.findIndex((candidate) => candidate.id === entry.tabId);
        if (existingIndex >= 0) rows[existingIndex] = record;
        else {
          rows.push(record);
          currentLayout = {
            revision: currentLayout.revision + 1,
            items: [...currentLayout.items, { kind: "tab", tabId: entry.tabId }],
          };
        }
        tabIds.push(entry.tabId);
      }
      return {
        tabIds,
        closedTabIds: [],
        closedGuestTabIds: [],
        closeTabIds: [],
        layout: structuredClone(currentLayout),
      };
    };

    try {
      // Initial sync registers the tab in Postgres (1 store write).
      await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            {
              tabId: liveId,
              profileId: null,
              url: "https://docs.example/",
              title: "Docs",
              progress: 0.2,
              residency: "live",
            },
          ],
        },
        "transient-1",
      );
      expect(storeSyncCalls).toBe(1);

      // Pure transient updates (progress, pendingUrl, navigationError, active residency) skip DB writes completely!
      const afterProgress = await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            {
              tabId: liveId,
              profileId: null,
              url: "https://docs.example/",
              title: "Docs",
              pendingUrl: "https://docs.example/loading",
              progress: 0.75,
              residency: "retained",
            },
          ],
        },
        "transient-2",
      );
      expect(storeSyncCalls).toBe(1);
      expect(afterProgress.tabs[0]).toMatchObject({
        tabId: liveId,
        state: "open",
        pendingUrl: "https://docs.example/loading",
        progress: 0.75,
        residency: "retained",
        security: "https",
      });

      const afterError = await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            {
              tabId: liveId,
              profileId: null,
              url: "https://docs.example/",
              title: "Docs",
              progress: null,
              navigationError: {
                kind: "offline",
                code: "ERR_INTERNET_DISCONNECTED",
                failedUrl: "https://docs.example/loading",
              },
              residency: "live",
            },
          ],
        },
        "transient-3",
      );
      expect(storeSyncCalls).toBe(1);
      expect(afterError.tabs[0]).toMatchObject({
        tabId: liveId,
        progress: null,
        security: "error",
        navigationError: { kind: "offline", code: "ERR_INTERNET_DISCONNECTED" },
      });
      expect(afterError.tabs[0]?.pendingUrl).toBeUndefined();

      const cleared = await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [{ tabId: liveId, profileId: null, title: "Docs", url: "https://docs.example/" }],
        },
        "transient-clear",
      );
      expect(cleared.tabs[0]?.navigationError).toBeUndefined();
      expect(cleared.tabs[0]?.pendingUrl).toBeUndefined();
      expect(cleared.tabs[0]?.residency).toBeUndefined();
      // A device that says nothing of a page holds none: so a pinned page that ended sleeps.
      expect(cleared.tabs[0]?.state).toBe("asleep");
      expect(storeSyncCalls).toBe(1);

      // Persisted title change DOES write to Postgres.
      await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            {
              tabId: liveId,
              profileId: null,
              url: "https://docs.example/",
              title: "Docs Updated",
              residency: "live",
            },
          ],
        },
        "transient-4",
      );
      expect(storeSyncCalls).toBe(2);

      // A state transition and another tab's progress can arrive in the same frame.
      const sibling = {
        tabId: TabIdSchema.parse(`bsf_${randomUUID()}`),
        profileId: null,
        url: "https://other.example/",
        title: "Other",
      };
      await f.service.syncLocal(
        ownerId,
        { runnerId: computerId, tabs: [{ ...sibling, residency: "live" }] },
        "sibling",
      );
      const mixed = await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            { ...sibling, residency: "sleeping" },
            {
              tabId: liveId,
              profileId: null,
              url: "https://docs.example/",
              title: "Docs Updated",
              progress: 0.5,
              residency: "live",
            },
          ],
        },
        "mixed",
      );
      expect(storeSyncCalls).toBe(3);
      expect(mixed.tabs.find((tab) => tab.tabId === liveId)?.progress).toBe(0.5);
      expect(mixed.tabs.find((tab) => tab.tabId === sibling.tabId)?.residency).toBe("sleeping");

      // Guest tombstones stay strictly bounded at 4,096 entries and prune expired entries without timers.
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const firstId = TabIdSchema.parse(`bsf_${randomUUID()}`);
      f.service.recordClosedGuestTab(firstId);
      let newestId = firstId;
      for (let i = 0; i < 4_100; i += 1) {
        newestId = TabIdSchema.parse(`bsf_${randomUUID()}`);
        f.service.recordClosedGuestTab(newestId);
      }
      expect(f.service.isGuestTabTombstoned(firstId)).toBe(false);
      expect(f.service.isGuestTabTombstoned(newestId)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Advance past 7-day TTL: prefix pruning expires old entries cleanly.
      vi.advanceTimersByTime(7 * 24 * 60 * 60 * 1000 + 1_000);
      expect(f.service.isGuestTabTombstoned(newestId)).toBe(false);
      const freshId = TabIdSchema.parse(`bsf_${randomUUID()}`);
      f.service.recordClosedGuestTab(freshId);
      expect(f.service.isGuestTabTombstoned(freshId)).toBe(true);
    } finally {
      vi.useRealTimers();
      f.service.dispose();
    }
  });

  it("ignores stale-generation transient metadata so an older report cannot touch a reopened generation", async () => {
    const liveId = TabIdSchema.parse(`bsf_${randomUUID()}`);
    const currentRow: TabRecord = {
      ...row("phone"),
      id: liveId,
      kind: "page",
      computerId: DeviceIdSchema.parse(computerId),
      title: "New Gen",
      url: "https://new.example/",
      generation: 3,
      openedBy: "person",
      pageBinding: null,
    };
    const rows = [currentRow];
    const currentLayout: TabLayout = {
      revision: 3,
      items: [{ kind: "tab", tabId: liveId }],
    };
    const f = fixture(rows);
    f.options.store.snapshot = async () => ({ rows, layout: structuredClone(currentLayout) });
    f.options.store.rows = async (_owner, ids) =>
      rows.filter((entry) => ids.includes(entry.id)).map((entry) => structuredClone(entry));
    f.options.store.syncLocal = async (input) => {
      const staleTabIds = input.tabs
        .filter(
          (entry) => entry.generation !== undefined && entry.generation < currentRow.generation,
        )
        .map((entry) => entry.tabId);
      return {
        tabIds: input.tabs.map((entry) => entry.tabId),
        staleTabIds,
        closedTabIds: [],
        closedGuestTabIds: [],
        closeTabIds: [],
        layout: structuredClone(currentLayout),
      };
    };

    try {
      // Generation 3 writes live transient state (pendingUrl + residency).
      await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            {
              tabId: liveId,
              generation: 3,
              profileId: null,
              url: "https://new.example/",
              title: "New Gen",
              pendingUrl: "https://new.example/loading",
              residency: "live",
            },
          ],
        },
        "gen-3",
      );

      // A stale generation-1 report arrives with an error and different pendingUrl.
      const staleReply = await f.service.syncLocal(
        ownerId,
        {
          runnerId: computerId,
          tabs: [
            {
              tabId: liveId,
              generation: 1,
              profileId: null,
              url: "https://old.example/",
              title: "Old Gen",
              pendingUrl: "https://old.example/stale",
              navigationError: {
                kind: "offline",
                code: "ERR_STALE",
                failedUrl: "https://old.example/stale",
              },
              residency: "discarded",
            },
          ],
        },
        "gen-1-stale",
      );

      expect(staleReply.tabs[0]).toMatchObject({
        tabId: liveId,
        generation: 3,
        url: "https://new.example/",
        pendingUrl: "https://new.example/loading",
        residency: "live",
      });
      expect(staleReply.tabs[0]?.navigationError).toBeUndefined();
    } finally {
      f.service.dispose();
    }
  });
});
