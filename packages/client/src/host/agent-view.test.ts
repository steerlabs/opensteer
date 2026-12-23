import type {
  AgentCommandActivity,
  AgentLive,
  AgentOperationTarget,
  AgentOperationView,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { mockAgentWorkAgents, mockAgentLiveEpoch } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  agentDock,
  agentHistory,
  agentHistoryDayLabel,
  agentHistoryLastAt,
  type AgentActivityPage,
} from "./agent-view.js";
import type { WaitingRequestView } from "./client.js";

const studio = { id: "rnr_00000000-0000-4000-8000-0000000000c1", name: "Studio Mac" };
const personal = {
  grant: { kind: "browser-profile", profileId: "bpr_personal" },
  name: "Personal",
  device: studio,
} as AgentOperationTarget;
const work = {
  grant: { kind: "browser-profile", profileId: "bpr_work" },
  name: "Work",
  device: studio,
} as AgentOperationTarget;

const now = new Date(2026, 11, 10, 15, 0, 0);
const at = (daysAgo: number, minute: number) =>
  new Date(2026, 11, 10 - daysAgo, 10, minute, 0).toISOString();

let counter = 0;
function operation(
  target: AgentOperationTarget,
  createdAt: string,
  patch: Partial<AgentOperationView> = {},
): AgentOperationView {
  counter += 1;
  return {
    id: `aop_${counter}`,
    tool: "browser_use",
    target,
    mode: "auto",
    effect: "write",
    state: "completed",
    decision: { by: "full-access" },
    outcome: "completed",
    requestId: null,
    createdAt,
    handedOffAt: createdAt,
    completedAt: createdAt,
    ...patch,
  } as AgentOperationView;
}

function command(createdAt: string, sentence: string): AgentCommandActivity {
  counter += 1;
  return {
    id: `cmd_${counter}`,
    type: "thread.rename",
    sentence,
    status: "done",
    outcome: null,
    requestId: null,
    createdAt,
  } as AgentCommandActivity;
}

/** A page as `connections.activity` returns it: newest first. */
const page = (
  operations: readonly AgentOperationView[],
  commands: readonly AgentCommandActivity[] = [],
  nextBefore: string | null = null,
): AgentActivityPage => ({ operations: [...operations].reverse(), commands, nextBefore });

describe("an agent's history", () => {
  it("reads all of its work as one history, oldest first, each day under its date", () => {
    const yesterday = operation(personal, at(1, 0));
    const first = operation(personal, at(0, 0));
    const second = operation(personal, at(0, 1));
    const third = operation(work, at(0, 2));
    const history = agentHistory({
      page: page([yesterday, first, second, third]),
      loadingMore: false,
      failed: false,
    });
    expect(history.days.map((day) => agentHistoryDayLabel(day, now))).toEqual([
      "Yesterday",
      "Today",
    ]);
    const today = history.days[1]!;
    expect(
      today.items.map((item) => (item.kind === "stretch" ? item.stretch.place.name : "command")),
    ).toEqual(["Personal", "Work"]);
    const opening = today.items[0]!;
    expect(
      opening.kind === "stretch" &&
        opening.stretch.steps.flatMap(({ operationIds }) => operationIds),
    ).toEqual([first.id, second.id]);
    expect(history).toMatchObject({ loading: false, failed: false, empty: false, more: null });
    expect(history.latest?.operationIds).toEqual([third.id]);
    expect(agentHistoryLastAt(history)).toBe(third.completedAt);
  });

  it("keeps the latest finish when overlapping calls fold or appear on different rows", () => {
    const first = operation(personal, at(0, 0), { completedAt: at(0, 10) });
    const repeated = operation(personal, at(0, 1), { completedAt: at(0, 2) });
    const other = operation(personal, at(0, 3), { tool: "tab_open", completedAt: at(0, 4) });
    const history = agentHistory({
      page: page([first, repeated, other]),
      loadingMore: false,
      failed: false,
    });
    const item = history.days[0]!.items[0]!;
    if (item.kind !== "stretch") throw new Error("Expected a stretch of work");
    expect(item.stretch.time).toBe("10:00–10:10");
    expect(item.stretch.steps.map(({ count, at }) => [count, at])).toEqual([
      [2, first.completedAt],
      [1, other.completedAt],
    ]);
    expect(agentHistoryLastAt(history)).toBe(first.completedAt);
  });

  it("dates an older day plainly, and orders pages read out of order by when each step began", () => {
    const old = operation(work, at(5, 0));
    const recent = operation(personal, at(0, 0));
    const history = agentHistory({
      // An earlier page appended after the first: still oldest first.
      page: { operations: [recent, old], commands: [], nextBefore: null },
      loadingMore: false,
      failed: false,
    });
    expect(history.days).toHaveLength(2);
    expect(agentHistoryDayLabel(history.days[0]!, now)).not.toMatch(/Today|Yesterday/);
    expect(agentHistoryDayLabel(history.days[1]!, now)).toBe("Today");
    // The next day the same history names its days again, and holds the same entries.
    const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9);
    expect(agentHistoryDayLabel(history.days[1]!, tomorrow)).toBe("Yesterday");
  });

  it("puts a command where it happened among the steps, and on a day with no steps", () => {
    const before = operation(personal, at(0, 0));
    const after = operation(work, at(0, 10));
    const renamed = command(at(0, 5), "Claude renamed a task: “Notes”");
    const alone = command(at(2, 0), "Claude created a task: “Trip”");
    const history = agentHistory({
      page: page([before, after], [alone, renamed]),
      loadingMore: false,
      failed: false,
    });
    expect(history.days.map(({ items }) => items.map(({ kind }) => kind))).toEqual([
      ["command"],
      ["stretch", "command", "stretch"],
    ]);
    expect(
      history.days[1]!.items.flatMap((item) => (item.kind === "command" ? [item.row.action] : [])),
    ).toEqual([renamed.sentence]);
    expect(agentHistoryLastAt(history)).toBe(after.completedAt);
  });

  it("keeps a command between identical actions in the same place", () => {
    const before = operation(personal, at(0, 0));
    const after = operation(personal, at(0, 2));
    const between = command(at(0, 1), "Renamed a task");
    const history = agentHistory({
      page: page([before, after], [between]),
      loadingMore: false,
      failed: false,
    });
    expect(history.days[0]!.items.map(({ key }) => key)).toEqual([before.id, between.id, after.id]);
    expect(history.latest?.operationIds).toEqual([after.id]);
  });

  it("says loading, empty, a failed read, and earlier work still to read, each apart", () => {
    expect(agentHistory({ page: undefined, loadingMore: false, failed: false })).toMatchObject({
      loading: true,
      failed: false,
      empty: false,
      latest: null,
    });
    expect(agentHistory({ page: null, loadingMore: false, failed: true })).toMatchObject({
      loading: false,
      failed: true,
      empty: false,
    });
    expect(agentHistory({ page: page([]), loadingMore: false, failed: false })).toMatchObject({
      loading: false,
      failed: false,
      empty: true,
    });
    const earlier = page([operation(personal, at(0, 0))], [], "cursor");
    expect(agentHistory({ page: earlier, loadingMore: false, failed: false }).more).toMatchObject({
      label: "Earlier activity",
      disabled: false,
    });
    expect(agentHistory({ page: earlier, loadingMore: false, failed: true }).more).toMatchObject({
      disabled: false,
      label: "Try again",
      accessibilityLabel: "Try loading earlier activity again",
      issue: "Couldn’t load earlier activity.",
    });
    // Reading the earlier page: the button waits; that read failing keeps what was read.
    expect(agentHistory({ page: earlier, loadingMore: true, failed: true })).toMatchObject({
      failed: false,
      moreFailed: true,
      more: { disabled: true },
      empty: false,
    });
  });

  it("shows each step as the person is shown it", () => {
    const step = operation(personal, at(0, 0));
    const history = agentHistory({
      page: page([step]),
      loadingMore: false,
      failed: false,
      shown: (operations) =>
        operations.map((row) => ({ ...row, target: { ...row.target, name: "Renamed" } })),
    });
    const [stretch] = history.days[0]!.items;
    expect(stretch?.kind === "stretch" && stretch.stretch.place.name).toBe("Renamed");
  });
});

describe("an agent's dock", () => {
  const scene = mockConnectedAgents("seeded", now);
  const claude = scene.connections.find(({ id }) => id === mockAgentWorkAgents.working)!;
  const live = (patch: Partial<AgentLive> = {}): AgentLive => ({
    connectionId: claude.id,
    activity: 3,
    epoch: mockAgentLiveEpoch,
    acting: true,
    operations: [
      { id: "aop_live" as never, tool: "browser_use", target: personal, since: at(0, 30) },
    ],
    connections: 0,
    lastActivityAt: at(0, 30),
    place: { kind: "tab", tabId: "tab_1" as never },
    ...patch,
  });
  function asksOf(connectionId: string): readonly WaitingRequestView[] {
    const client = new MockHostClient({ latencyMs: 0, ...scene, now: () => now });
    try {
      client.mockAgentWork();
      return client
        .getSnapshot()
        .waitingRequests.filter(({ request }) => request.originatingConnectionId === connectionId);
    } finally {
      client.dispose();
    }
  }

  it("offers Stop while the agent works, naming where it works, and Watch opens that place", () => {
    const working = live();
    const dock = agentDock({
      connection: claude,
      phase: "active",
      live: working,
      asks: [],
      latest: null,
    });
    expect(dock.state).toBe("working");
    expect(dock.status).toMatchObject({ tone: "working", since: at(0, 30), plainNames: true });
    expect(dock.status.text).toContain("Personal");
    expect(dock.control).toMatchObject({ kind: "stop", word: "Stop", label: "Stop Claude" });
    expect(dock.control?.detail).toContain("until you resume it");
    expect(dock.watch).toEqual(working.place);
    expect(dock.noComposer).toContain("works from its own app");
  });

  it("says it works when it runs nothing the Home can name, with nowhere to watch", () => {
    const dock = agentDock({
      connection: claude,
      phase: "active",
      live: live({ operations: [], connections: 1, place: null }),
      asks: [],
      latest: null,
    });
    expect(dock).toMatchObject({ state: "working", watch: null, control: { kind: "stop" } });
    expect(dock.status.text).toBe("“Claude” is working");
  });

  it("offers Stop while the agent asks, with its question as the line, and Watch its place", () => {
    const asks = asksOf(mockAgentWorkAgents.waiting);
    expect(asks).toHaveLength(1);
    const grok = scene.connections.find(({ id }) => id === mockAgentWorkAgents.waiting)!;
    const asking = live({ connectionId: grok.id, acting: false, operations: [] });
    const dock = agentDock({ connection: grok, phase: "active", live: asking, asks, latest: null });
    expect(dock).toMatchObject({ state: "asking", control: { kind: "stop" }, watch: asking.place });
    expect(dock.status).toMatchObject({ tone: "asking", since: asks[0]!.request.createdAt });
    expect(dock.status.text).toBe(asks[0]!.request.presentation.title);
  });

  it("offers Resume only while stopped, and Stop outranks what it was doing", () => {
    const stoppedAt = at(0, 40);
    const dock = agentDock({
      connection: { ...claude, stoppedAt },
      phase: "active",
      live: live(),
      asks: [],
      latest: null,
    });
    expect(dock).toMatchObject({
      state: "stopped",
      status: { tone: "ended", text: "Stopped by you", at: stoppedAt },
      control: { kind: "resume", word: "Resume", label: "Resume Claude" },
      watch: null,
    });
    expect(dock.control?.detail).toBe("Lets Claude work again from its next call.");
  });

  it("offers Stop while quiet, saying its last step, and Watch while its work holds a place", () => {
    const failed = operation(personal, at(0, 5), {
      state: "failed",
      outcome: "failed",
    });
    const history = agentHistory({ page: page([failed]), loadingMore: false, failed: false });
    const resting = live({ acting: false, operations: [] });
    const dock = agentDock({
      connection: claude,
      phase: "active",
      live: resting,
      asks: [],
      latest: history.latest,
    });
    // Stop is a standing refusal, not the end of a stretch of work: a quiet agent can be stopped.
    expect(dock).toMatchObject({ state: "quiet", control: { kind: "stop" }, watch: resting.place });
    expect(dock.status).toMatchObject({ tone: "failed", at: history.latest!.at });
    const idle = agentDock({
      connection: claude,
      phase: "active",
      live: null,
      asks: [],
      latest: null,
    });
    // Its work closed (released while quiet): still Stop, and nowhere to watch.
    expect(idle).toMatchObject({ state: "quiet", control: { kind: "stop" }, watch: null });
    expect(idle.status).toMatchObject({ tone: "quiet", text: "“Claude” is idle" });
  });

  it("says why a disconnected or expired agent no longer works, with no control", () => {
    for (const phase of ["revoked", "stopping", "stopped"] as const) {
      const dock = agentDock({ connection: claude, phase, live: live(), asks: [], latest: null });
      expect(dock).toMatchObject({ state: "ended", control: null, watch: null });
      expect(dock.status.text).toBe("Ended: “Claude” was disconnected");
    }
    expect(
      agentDock({ connection: claude, phase: "expired", live: null, asks: [], latest: null }).status
        .text,
    ).toBe("Ended: “Claude”’s access expired");
  });
});
