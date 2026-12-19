import { createId, DeviceIdSchema } from "@opensteer/core";
import {
  rpcSuccess,
  type PluginEngineStateView,
  type PluginLocalToolSummaryView,
  type PluginServerSummaryView,
  type PluginSummaryView,
  type PluginsInstalledFilter,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { conversationRows, groupTranscriptEntries } from "./agent-activity-model.js";
import { appNoticeTitle, PluginsList, type PluginsSource } from "./apps.js";
import { HostClientRequestError } from "./client.js";
import { transcriptCard } from "./transcript-item-view.js";

it("renders the scoped plugin publication in conversation mode", () => {
  const runId = createId("run");
  const pluginId = "plg_11111111-1111-4111-8111-111111111111";
  const row = transcriptCard({
    kind: "plugin",
    id: pluginId,
    pluginId,
    version: 2,
    revision: "2",
    position: "1",
    nodeId: null,
    attemptId: null,
    isTurnStart: false,
    runId,
    createdAt: "2026-11-15T12:00:00.000Z",
    view: { title: "Budget" },
  });
  expect(row).toMatchObject({ kind: "plugin", pluginId, title: "Budget", version: 2, runId });
  const rows = conversationRows(groupTranscriptEntries(row ? [row] : []), {
    live: true,
    atComputer: () => false,
  });
  expect(rows.map((entry) => [entry.group.kind, entry.key])).toEqual([["plugin", pluginId]]);
});

describe("PluginsList", () => {
  const computerId = createId("runner");
  const plugin = (
    name: string,
    state: NonNullable<PluginServerSummaryView["installations"]>[number]["state"] = "running",
  ): PluginSummaryView => ({
    id: "app_22222222-2222-4222-8222-222222222222",
    name,
    slug: "budget",
    icon: null,
    author: "agent",
    access: "all",
    activeVersion: "2",
    status: "ready",
    accounts: { required: 0, linked: 0 },
    version: 2,
    hasPage: true,
    taskId: null,
    server: {
      computerId,
      state,
      multiple: false,
      installations: [
        {
          deviceId: DeviceIdSchema.parse(computerId),
          state,
          desiredState: state === "stopped" ? "stopped" : "running",
          lastError: null,
          version: 2,
        },
      ],
    },
    updatedAt: "2026-11-15T12:00:00.000Z",
  });
  const reply = (
    plugins: PluginSummaryView[],
  ): {
    readonly engine: PluginEngineStateView;
    readonly plugins: PluginSummaryView[];
    readonly cursor: string | null;
    readonly local: PluginLocalToolSummaryView[];
  } => ({
    engine: { status: "ready" },
    plugins,
    cursor: null,
    local: [],
  });
  function harness(filter?: PluginsInstalledFilter) {
    let revision = 0;
    const listeners = new Set<() => void>();
    const reads: {
      filter: PluginsInstalledFilter;
      resolve: (plugins: PluginSummaryView[], cursor?: string) => void;
    }[] = [];
    const listRpc = vi.fn(
      (input: PluginsInstalledFilter) =>
        new Promise<ReturnType<typeof rpcSuccess<ReturnType<typeof reply>>>>((resolve) =>
          reads.push({
            filter: input,
            resolve: (plugins, cursor) =>
              resolve(rpcSuccess({ ...reply(plugins), cursor: cursor ?? null })),
          }),
        ),
    );
    const pageRpc = vi.fn<PluginsSource["client"]["rpc"]["plugins.installed.page"]>();
    const client = {
      rpc: { "plugins.installed.list": listRpc, "plugins.installed.page": pageRpc },
    } as unknown as PluginsSource["client"];
    const list = new PluginsList({
      client,
      ...(filter ? { filter } : {}),
      revision: () => revision,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const notify = () => {
      for (const listener of listeners) listener();
    };
    const invalidate = () => {
      revision++;
      notify();
    };
    return { list, listRpc, pageRpc, reads, invalidate, notify };
  }
  const settled = () => new Promise<void>((resolve) => queueMicrotask(resolve));

  it("reads only while shown, forwards filter, and never lets a stale answer overwrite it", async () => {
    const { list, listRpc, reads, invalidate, notify } = harness({
      hasPage: true,
      query: "  budget ",
    });
    expect(listRpc).not.toHaveBeenCalled();
    const release = list.subscribe(() => {});
    expect(listRpc).toHaveBeenCalledTimes(1);
    expect(reads[0]!.filter).toEqual({ hasPage: true, query: "budget" });
    // A slow read on a busy stream: unrelated Host updates ask for nothing more.
    for (let index = 0; index < 20; index++) notify();
    expect(listRpc).toHaveBeenCalledTimes(1);
    // Changes while it is out queue exactly one more read, sent once it answers.
    invalidate();
    invalidate();
    notify();
    expect(listRpc).toHaveBeenCalledTimes(1);
    reads[0]!.resolve([plugin("Before")]);
    await vi.waitFor(() => expect(listRpc).toHaveBeenCalledTimes(2));
    expect(list.state.plugins).toBeNull();
    reads[1]!.resolve([plugin("After")]);
    await settled();
    expect(list.state.plugins?.map((held) => held.name)).toEqual(["After"]);
    expect(list.state.loading).toBe(false);
    for (let index = 0; index < 20; index++) notify();
    expect(listRpc).toHaveBeenCalledTimes(2);
    // Try again reads afresh, and joins a read already out for the same change.
    const reload = list.reload();
    expect(list.reload()).toBe(reload);
    expect(listRpc).toHaveBeenCalledTimes(3);
    reads[2]!.resolve([plugin("Again")]);
    await reload;
    expect(list.state.plugins?.map((held) => held.name)).toEqual(["Again"]);
    release();
    invalidate();
    expect(listRpc).toHaveBeenCalledTimes(3);
  });

  it("still says how an open ended after the Host stops listing its plugin", async () => {
    const { list, reads, invalidate } = harness();
    list.subscribe(() => {});
    const budget = plugin("Budget");
    reads[0]!.resolve([budget]);
    await settled();
    let fail!: (error: Error) => void;
    const opening = list.track(
      budget.id,
      "open",
      () => new Promise((_resolve, reject) => (fail = reject)),
    );
    expect(list.state.notices).toEqual([]);
    invalidate();
    reads[1]!.resolve([]);
    await settled();
    const notice = { pluginId: budget.id, name: "Budget", action: "open" as const };
    expect(list.state.notices).toEqual([{ ...notice, message: null }]);
    expect(appNoticeTitle(list.state.notices[0]!)).toBe("Opening “Budget”…");
    // The Home refused, in its own words for the person.
    fail(
      new HostClientRequestError({
        code: "conflict",
        provenance: "host",
        status: 409,
        message: "This plugin's page is no longer available.",
      }),
    );
    await expect(opening).resolves.toBe(false);
    expect(list.state.notices).toEqual([
      {
        ...notice,
        message: "This plugin's page is no longer available.",
      },
    ]);
    expect(appNoticeTitle(list.state.notices[0]!)).toBe("“Budget” could not be opened");
    list.dismissFailure(budget.id);
    expect(list.state.notices).toEqual([]);
  });

  it("drops stale pages and retries a failed cursor, stopping if the cursor repeats", async () => {
    const { list, reads, invalidate, pageRpc } = harness({ hasPage: true, query: "budget" });
    list.subscribe(() => {});
    reads[0]!.resolve([plugin("Before")], "old");
    await settled();
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof pageRpc>>>();
    pageRpc.mockReturnValueOnce(pending.promise);
    const stale = list.more();
    await list.more();
    expect(pageRpc).toHaveBeenCalledExactlyOnceWith({
      hasPage: true,
      query: "budget",
      cursor: "old",
    });
    expect(list.state.loadingMore).toBe(true);

    invalidate();
    reads[1]!.resolve([plugin("Current")], "next");
    await settled();
    pending.resolve(rpcSuccess({ plugins: [plugin("Stale")], cursor: null }));
    await stale;
    expect(list.state.plugins?.map(({ name }) => name)).toEqual(["Current"]);
    expect(list.state.loadingMore).toBe(false);

    pageRpc.mockRejectedValueOnce(new Error("page failed"));
    await list.more();
    expect(list.state.moreError?.code).toBe("read-failed");
    expect(list.state.cursor).toBe("next");
    pageRpc.mockResolvedValueOnce(rpcSuccess({ plugins: [plugin("Current")], cursor: "next" }));
    await list.more();
    expect(list.state.moreError).toBeNull();
    expect(list.state.plugins).toHaveLength(1);
    expect(list.state.cursor).toBeNull();
    await list.more();
    expect(pageRpc).toHaveBeenCalledTimes(3);
  });

  it("tracks one open at a time per plugin and records failures", async () => {
    const { list, reads } = harness();
    list.subscribe(() => {});
    const budget = plugin("Budget", "stopped");
    reads[0]!.resolve([budget]);
    await settled();
    let fail!: (error: Error) => void;
    const opening = list.track(
      budget.id,
      "open",
      () => new Promise((_resolve, reject) => (fail = reject)),
    );
    expect(list.state.pending.get(budget.id)).toBe("open");
    const secondOpen = vi.fn(async () => undefined);
    await expect(list.track(budget.id, "open", secondOpen)).resolves.toBe(false);
    expect(secondOpen).not.toHaveBeenCalled();
    fail(
      new HostClientRequestError({
        code: "conflict",
        provenance: "host",
        status: 409,
        message: "The plugin's server is stopped.",
      }),
    );
    await expect(opening).resolves.toBe(false);
    expect(list.state.pending.size).toBe(0);
    expect(list.state.failures.get(budget.id)).toEqual({
      action: "open",
      message: "The plugin's server is stopped.",
    });
    expect(list.state.plugins?.[0]?.server?.installations?.[0]?.state).toBe("stopped");
  });
});
