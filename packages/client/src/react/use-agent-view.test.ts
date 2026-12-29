// @vitest-environment happy-dom
import type { AgentLive, AgentOperationId, AgentOperationView } from "@opensteer/core";
import { rpcSuccess } from "@opensteer/protocol";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentWatchTab } from "../host/agent-place-links.js";
import { agentHistoryDayLabel } from "../host/agent-view.js";
import type { HostClient } from "../host/client.js";
import { mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useAgentView, useOperationCalls } from "./use-agent-view.js";

/*
 * An agent's one view reads its history once, then again only when the Home says the agent did
 * more (its live `epoch:activity`) or stops saying anything of it (a reattach), keeps the earlier pages the person opened, and sends Stop and
 * Resume from its dock.
 */

type View = ReturnType<typeof useAgentView>;
type ActivityResult = Awaited<ReturnType<HostClient["rpc"]["connections.activity"]>>;

let root: ReturnType<typeof createRoot>;
let view: View | null;
let clients: MockHostClient[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  view = null;
  clients = [];
});

afterEach(() => {
  act(() => root.unmount());
  for (const client of clients) client.dispose();
  vi.unstubAllGlobals();
});

function Reader({ client, connectionId }: { client: HostClient; connectionId: string }) {
  view = useAgentView(client, connectionId);
  return null;
}

function render(client: HostClient, connectionId: string) {
  return act(async () => root.render(createElement(Reader, { client, connectionId })));
}

async function seeded() {
  const host = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
  clients.push(host);
  await host.load();
  host.mockAgentWork();
  return host;
}

/** The host, its snapshot's live records under the test's hand, and its history reads counted. */
async function controlled(
  answer?: (input: { readonly before?: string | undefined }) => Promise<ActivityResult>,
) {
  const host = await seeded();
  let snapshot = host.getSnapshot();
  const listeners = new Set<() => void>();
  vi.spyOn(host, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(host, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const setLive = (records: Record<string, AgentLive>) => {
    snapshot = { ...snapshot, agentLive: records };
    for (const listener of listeners) listener();
  };
  const rpc = host.rpc;
  const reads = vi.fn<(typeof rpc)["connections.activity"]>((input, options) =>
    answer ? answer(input) : rpc["connections.activity"](input, options),
  );
  Object.defineProperty(host, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => (name === "connections.activity" ? reads : Reflect.get(target, name)),
    }),
  });
  const getLive = () => snapshot.agentLive ?? {};
  return { host, setLive, getLive, reads, live: getLive() };
}

describe("useAgentView", () => {
  const claude = mockAgentWorkAgents.working;

  it("writes out format characters in an open history line", async () => {
    const calls = "// note\u2066\u200B\n\tprint(1)";
    const { host, live } = await controlled(async () =>
      rpcSuccess({ operations: [], commands: [], nextBefore: null, calls }),
    );
    const id = live[claude]!.operations[0]!.id;
    let shown: string | null = null;
    function Calls() {
      shown = useOperationCalls(host, claude, id);
      return null;
    }
    await act(async () => root.render(createElement(Calls)));
    expect(shown).toBe("// note\\u2066\\u200B\n\tprint(1)");
  });

  it("reads its history once, then again only when its activity or its Home process moves", async () => {
    const { host, setLive, getLive, reads, live } = await controlled();
    const record = live[claude]!;
    await render(host, claude);
    await vi.waitFor(() => expect(view?.history.loading).toBe(false));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(view?.history.days.length).toBeGreaterThan(0);

    // The same state said again, or acting stopped with nothing new done: no read.
    await act(async () => setLive({ ...live, [claude]: { ...record } }));
    await act(async () => setLive({ ...live, [claude]: { ...record, acting: false } }));
    expect(reads).toHaveBeenCalledTimes(1);
    // A reattach drops the record: work that closed meanwhile is told by none, so it reads once.
    await act(async () => setLive({}));
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    // The Home says it again as it was: no read.
    await act(async () => setLive({ ...live, [claude]: record }));
    expect(reads).toHaveBeenCalledTimes(2);

    // It did more.
    await act(async () =>
      setLive({ ...live, [claude]: { ...record, activity: record.activity + 1 } }),
    );
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
    // A restarted Home, whatever its count says.
    await act(async () =>
      setLive({
        ...live,
        [claude]: {
          ...record,
          activity: record.activity + 1,
          epoch: "0f1c2a4e-3b5d-4c7e-9f80-1a2b3c4d5e6f",
        },
      }),
    );
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(4));
    // Another agent's change is not this one's.
    const grok = mockAgentWorkAgents.waiting;
    const restarted = getLive()[claude]!;
    await act(async () =>
      setLive({
        ...live,
        [claude]: restarted,
        [grok]: { ...live[grok]!, activity: live[grok]!.activity + 5 },
      }),
    );
    expect(reads).toHaveBeenCalledTimes(4);
  });

  it("names only the live handoff in the tab's own profile, never a waiting approval", async () => {
    let operations: AgentOperationView[] = [];
    const { host, setLive, live } = await controlled(async () =>
      rpcSuccess({ operations, commands: [], nextBefore: null }),
    );
    const record = live[claude]!;
    if (record.place?.kind !== "tab") throw new Error("No live tab");
    const tab = host.getSnapshot().tabs.rows.get(record.place.tabId)!;
    const current = record.operations[0]!;
    const same = tab.profile!.profileId;
    const step = (id: string, name: string, profileId: string, state: "handed-off" | "pending") =>
      ({
        id,
        tool: "browser_use",
        mode: "auto",
        effect: "read",
        state,
        outcome: null,
        createdAt: current.since,
        target: { grant: { kind: "browser-profile", profileId }, name, device: null },
        handedOffAt: state === "pending" ? null : current.since,
        completedAt: null,
        decision: null,
        requestId: null,
      }) as AgentOperationView;
    operations = [
      step("other", "Other profile", "other", "pending"),
      step("older", "Earlier", same, "handed-off"),
      step(current.id, "Current", same, "handed-off"),
    ];
    await render(host, claude);
    await vi.waitFor(() => expect(view?.history.loading).toBe(false));
    const places = () =>
      view?.history.days.flatMap((day) => day.items.map((item) => item.place.name));
    // It works in another browser than its latest tab's: that tab is not where it is.
    expect(places()).toEqual(["Current", "Other profile"]);
    const target = { ...current.target, grant: { kind: "browser-profile", profileId: same } };
    await act(async () =>
      setLive({
        ...live,
        [claude]: { ...record, operations: [{ ...current, target }] } as AgentLive,
      }),
    );
    expect(places()).toEqual([tab.title, "Earlier", "Other profile"]);
  });

  it("pages earlier activity and keeps it when the newest page is read again", async () => {
    const day = new Date();
    day.setHours(10, 0, 0, 0);
    const at = (daysAgo: number, minute: number) =>
      new Date(day.getTime() - daysAgo * 86_400_000 + minute * 60_000).toISOString();
    const operation = (id: string, createdAt: string): AgentOperationView =>
      ({
        id: id as AgentOperationId,
        tool: "tab_open",
        target: {
          grant: { kind: "browser-profile", profileId: "bpr_1" },
          name: "Work",
          device: null,
        },
        mode: "auto",
        effect: "write",
        state: "completed",
        decision: { by: "full-access" },
        outcome: "completed",
        requestId: null,
        createdAt,
        handedOffAt: createdAt,
        completedAt: createdAt,
      }) as AgentOperationView;
    let newest = [operation("aop_today", at(0, 0))];
    const older = [operation("aop_older", at(3, 0))];
    const { host, setLive, reads, live } = await controlled(async ({ before }) =>
      rpcSuccess(
        before === "cursor"
          ? { operations: older, commands: [], nextBefore: null }
          : { operations: newest, commands: [], nextBefore: "cursor" },
      ),
    );
    await render(host, claude);
    await vi.waitFor(() =>
      expect(view?.history.more).toMatchObject({ label: "Earlier activity", disabled: false }),
    );
    expect(view?.history.days.map((entry) => agentHistoryDayLabel(entry, new Date()))).toEqual([
      "Today",
    ]);

    await act(async () => view!.showEarlier());
    expect(reads).toHaveBeenLastCalledWith(
      { connectionId: claude, before: "cursor" },
      expect.anything(),
    );
    expect(view?.history.days).toHaveLength(2);
    expect(view?.history.more).toBeNull();

    // It does more: the newest page is read again and laid over what was read, each step once.
    newest = [operation("aop_later", at(0, 5)), ...newest];
    const record = live[claude]!;
    await act(async () =>
      setLive({ ...live, [claude]: { ...record, activity: record.activity + 1 } }),
    );
    await vi.waitFor(() =>
      expect(
        view?.history.days.flatMap(({ items }) =>
          items.flatMap((item) => item.steps.map(({ id }) => id)),
        ),
      ).toEqual(["aop_older", "aop_today", "aop_later"]),
    );
    // What was paged in stays paged in.
    expect(view?.history.more).toBeNull();
  });

  it("stops the agent from its dock, offers Resume, and resumes it", async () => {
    const host = await seeded();
    await render(host, claude);
    await vi.waitFor(() => expect(view?.dock?.state).toBe("working"));
    expect(view?.dock?.control).toMatchObject({ kind: "stop" });
    // Watch opens the tab it works in.
    expect(agentWatchTab(host.getSnapshot(), claude, view!.dock!.watch)).toEqual({
      tabId: "mock-tab-1-0",
    });

    await act(async () => {
      await view!.stop();
    });
    await vi.waitFor(() => expect(view?.dock?.state).toBe("stopped"));
    expect(view?.dock).toMatchObject({ control: { kind: "resume" }, watch: null });
    expect(view?.live).toMatchObject({ acting: false, place: null });

    await act(async () => {
      await view!.resume();
    });
    await vi.waitFor(() => expect(view?.dock?.state).toBe("quiet"));
    // Resumed and quiet, it can be stopped again at any time.
    expect(view?.dock?.control).toMatchObject({ kind: "stop" });
  });

  it("shows the agent's own asks oldest first, and the dock asks with Stop", async () => {
    const host = await seeded();
    const grok = mockAgentWorkAgents.waiting;
    await render(host, grok);
    await vi.waitFor(() => expect(view?.dock?.state).toBe("asking"));
    expect(view?.asks.map(({ request }) => request.originatingConnectionId)).toEqual([grok]);
    expect(view?.dock?.control).toMatchObject({ kind: "stop" });
    // Stopping it closes its ask.
    await act(async () => {
      await view!.stop();
    });
    await vi.waitFor(() => expect(view?.asks).toEqual([]));
    expect(view?.dock?.state).toBe("stopped");
  });
});
