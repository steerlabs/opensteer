import type { AgentLive, AgentOperationTarget, AgentOperationView } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { mockAgentLiveEpoch, mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { agentDock, agentHistory } from "./agent-view.js";
import { workClock, workStepState, workTrace, type WorkTraceStep } from "./agent-work-trace.js";
import { plainSentence } from "./sentence-parts.js";

const studio = { id: "rnr_00000000-0000-4000-8000-0000000000c1", name: "Studio Mac" };
const helium = {
  grant: {
    kind: "device-thing",
    thing: "app:macos:net.imput.helium",
    deviceId: studio.id,
  },
  name: "Helium",
  device: studio,
} as unknown as AgentOperationTarget;
const calendar = {
  grant: {
    kind: "device-thing",
    thing: "app:macos:com.apple.iCal",
    deviceId: studio.id,
  },
  name: "Calendar",
  device: studio,
} as unknown as AgentOperationTarget;
const personal = {
  grant: { kind: "browser-profile", profileId: "bpr_personal" },
  name: "Personal",
  device: studio,
} as AgentOperationTarget;

let counter = 0;
const second = (n: number) => new Date(Date.UTC(2026, 11, 9, 10, 0, n)).toISOString();

/** A settled operation `from` → `to` seconds past ten, unless the patch says otherwise. */
function operation(
  target: AgentOperationTarget,
  from: number,
  to: number | null,
  patch: Partial<AgentOperationView> = {},
): AgentOperationView {
  counter += 1;
  return {
    id: `aop_${counter}`,
    tool: "computer_use",
    target,
    mode: "auto",
    effect: "write",
    state: to === null ? "handed-off" : "completed",
    decision: { by: "full-access" },
    outcome: to === null ? null : "completed",
    requestId: null,
    createdAt: second(from),
    handedOffAt: second(from),
    completedAt: to === null ? null : second(to),
    ...patch,
  } as AgentOperationView;
}

describe("a connected agent's work as a trace", () => {
  it("reads like a native trace: a place, then each step in plain words", () => {
    const trace = workTrace([
      operation(calendar, 0, 6),
      operation(helium, 8, 20),
      operation(helium, 21, null),
    ]);
    expect(
      trace.stretches.map(({ place }) => plainSentence(place.parts, { quoteNames: false })),
    ).toEqual(["Calendar · Studio Mac", "Helium · Studio Mac"]);
    // Where every place is on the one shared device, the device goes unsaid.
    expect(
      workTrace([operation(helium, 0, 1)], { sharedDeviceName: "Studio Mac" }).stretches[0]!.place
        .parts,
    ).toEqual([{ name: "Helium" }]);
    expect(trace.stretches[1]!.steps.map(({ headline, state }) => [headline, state])).toEqual([
      ["Used Helium", "done"],
      ["Using Helium", "active"],
    ]);
    expect(trace.current?.headline).toBe("Using Helium");
    expect(trace.stretches[1]!.live).toBe(true);
  });

  it("groups visits, preserves each script and uses only supplied reasons", () => {
    const page = { tabId: "tab_1" as never, title: "Notes", site: "example.test" };
    const visit = (n: number, patch: Partial<AgentOperationView> = {}) =>
      operation(personal, n, n + 1, { tool: "browser_use", page, ...patch });
    const { stretches } = workTrace([
      visit(0, { agentReason: "Find the date", canReadCalls: true }),
      visit(1),
      visit(2, { page: { ...page, title: "" } }),
      visit(3),
      visit(4, { page: { ...page, tabId: "tab_2" as never } }),
      visit(5, { page: undefined }),
      visit(6, { page: undefined, tabId: page.tabId }),
    ]);
    expect(stretches.map(({ place }) => place.name)).toEqual([
      "Notes",
      "example.test",
      "Notes",
      "Personal",
    ]);
    expect(stretches[0]).toMatchObject({
      reason: [{ name: "Find the date" }],
      status: null,
      live: false,
    });
    expect(stretches[0]!.steps.map((s) => !!s.callsId)).toEqual([true, false]);
    expect(stretches.at(-1)!.steps).toHaveLength(2);
    expect(stretches.at(-1)!.reason).toBeNull();
  });

  it("says what a visit's own line says only there", () => {
    const [visit] = workTrace([
      operation(personal, 0, 1, { agentReason: "Open it" }),
      operation(personal, 1, 2, { agentReason: "Read the date" }),
    ]).stretches;
    expect(visit!.reason).toEqual([{ name: "Read the date" }]);
    expect(visit!.steps.map(({ reason }) => reason)).toEqual([[{ name: "Open it" }], null]);
  });

  it("asks for a look at a failure or lost contact, and not at what the person ended", () => {
    const ended = (patch: Partial<AgentOperationView>) =>
      workTrace([operation(personal, 0, 1, patch)]).stretches[0]!;
    const unknown = { state: "unknown", outcome: "unknown" } as const;
    expect(ended({ ...unknown, ending: "stopped" })).toMatchObject({
      status: "Stopped",
      alert: false,
    });
    expect(ended({ ...unknown, ending: "contact-lost" })).toMatchObject({
      status: "Lost contact. It may have happened.",
      alert: true,
    });
    expect(ended({ state: "failed", outcome: "failed" })).toMatchObject({ alert: true });
    expect(ended({})).toMatchObject({ status: null, alert: false });
  });

  it("groups adjacent commands by the actual task, retaining their sentences", () => {
    const command = {
      id: "a",
      type: "thread.start",
      task: { id: "t", title: "Write the pickup notes" },
      sentence: "Started a task",
      createdAt: second(1),
      status: "done" as const,
      outcome: null,
      requestId: null,
    };
    const { stretches } = workTrace([command, { ...command, id: "b", sentence: "Renamed a task" }]);
    expect(stretches).toHaveLength(1);
    expect(stretches[0]!.place.parts).toEqual([{ name: "Write the pickup notes" }]);
    expect(stretches[0]!.status).toBeNull();
    expect(
      workTrace([{ ...command, task: { ...command.task, stopped: true } }]).stretches[0]?.status,
    ).toBe("Stopped");
    expect(
      workTrace([{ ...command, task: { ...command.task, queuedForAgent: "Helper" } }]).stretches[0]
        ?.status,
    ).toBe("Queued · Resume Helper to go on.");
    expect(stretches[0]!.steps.map((s) => s.headline)).toEqual([
      "Started a task",
      "Renamed a task",
    ]);
  });

  it("shortens outside words on the row and keeps the whole reason in the step", () => {
    const agentReason = "x".repeat(2000);
    const [row] = workTrace([operation(personal, 0, 1, { agentReason })]).stretches;
    expect(row?.reason).toEqual([{ name: "x".repeat(159) + "…" }]);
    expect(row?.steps[0]?.reason).toEqual([{ name: agentReason }]);
  });

  it("says why a step failed, the work's own words isolated as text from outside", () => {
    const failed = operation(helium, 0, 2, {
      state: "failed",
      outcome: "failed",
      failure: { from: "work", words: "Couldn’t click “Export PDF”" },
    });
    const [step] = workTrace([failed]).stretches[0]!.steps;
    expect(step).toMatchObject({
      state: "failed",
      headline: "Couldn’t use Helium",
      status: "Failed",
      detailParts: null,
    });
    expect(workTrace([failed]).stretches[0]?.reason).toEqual([
      { name: "Couldn’t click “Export PDF”" },
    ]);
    expect(workTrace([{ ...failed, agentReason: "Save a copy" }]).stretches[0]?.reason).toEqual([
      { name: "Save a copy" },
    ]);
    const home = operation(helium, 0, 2, {
      tool: "plugin_call",
      state: "failed",
      outcome: "failed",
      failure: { from: "home", words: "The plugin call never left the Home." },
    });
    expect(workTrace([home]).current?.detailParts).toEqual([
      "The plugin call never left the Home.",
    ]);
    // Recorded without a reason, the headline alone says it.
    expect(
      workTrace([operation(helium, 0, 2, { state: "failed", outcome: "failed" })]).current,
    ).toMatchObject({ headline: "Couldn’t use Helium", detailParts: null });
  });

  it("says when a step waits for the person, was not sent, or may have happened", () => {
    const asking = operation(helium, 0, null, { state: "pending", requestId: "req_1" as never });
    const refused = operation(helium, 0, 1, {
      state: "refused",
      outcome: "refused",
      decision: { by: "refused", reason: "person", message: "No." },
    });
    const closed = operation(personal, 0, 1, {
      tool: "browser_use",
      state: "refused",
      outcome: "refused",
      decision: { by: "refused", reason: "changed", message: "The tab closed." },
      ending: "tab-closed",
    });
    const lost = operation(helium, 0, 1, { state: "unknown", outcome: "unknown" });
    const [a, r, c, u] = [asking, refused, closed, lost].map(
      (one) => workTrace([one]).current!,
    ) as [WorkTraceStep, WorkTraceStep, WorkTraceStep, WorkTraceStep];
    expect([a, r, c, u].map(({ state }) => state)).toEqual([
      "asking",
      "refused",
      "refused",
      "unknown",
    ]);
    expect(a).toMatchObject({ headline: "Use Helium", status: "Waiting for you" });
    expect(r).toMatchObject({ headline: "Use Helium", status: "You didn’t allow it" });
    expect(c.status).toBe("Tab closed");
    expect(u.status).toBe("Lost contact. It may have happened.");
  });

  it("keeps failure visible across a successful retry and active work", () => {
    const { stretches } = workTrace([
      operation(helium, 0, 1, { state: "failed", outcome: "failed" }),
      operation(helium, 2, 3),
      operation(helium, 3, null),
    ]);
    expect(stretches[0]).toMatchObject({ status: "Failed", live: true });
  });

  it("is empty before its first step", () => {
    expect(workTrace([])).toEqual({ stretches: [], current: null });
  });
});

describe("a step's state", () => {
  it("follows the outcome, and an unsettled step runs unless it asks", () => {
    expect(workStepState({ outcome: null, state: "pending" })).toBe("asking");
    expect(workStepState({ outcome: null, state: "approved" })).toBe("active");
    expect(workStepState({ outcome: "refused", state: "refused" })).toBe("refused");
  });
});

describe("the dock's line beside the trace", () => {
  const connection = mockConnectedAgents("seeded").connections.find(
    ({ id }) => id === mockAgentWorkAgents.quiet,
  )!;
  const dock = (operations: readonly AgentOperationView[], live: AgentLive | null) =>
    agentDock({
      connection,
      phase: "active",
      live,
      asks: [],
      latest: agentHistory({
        // `connections.activity` lists newest first.
        page: { operations: [...operations].reverse(), commands: [], nextBefore: null },
        loadingMore: false,
        failed: false,
      }).latest,
    });
  const live = (operations: AgentLive["operations"]): AgentLive => ({
    connectionId: connection.id,
    activity: 1,
    epoch: mockAgentLiveEpoch,
    acting: true,
    operations,
    connections: 0,
    place: null,
  });

  it("says what runs now, from when it began, for a running clock", () => {
    const running = operation(helium, 6, null);
    const status = dock(
      [operation(helium, 0, 5), running],
      live([{ id: running.id, tool: running.tool, target: helium, since: second(6) }]),
    ).status;
    expect(status).toMatchObject({ tone: "working", text: "Working in Helium", since: second(6) });
    expect(workClock(status.since!, new Date(second(34)))).toBe("0:28");
    expect(workClock(second(0), new Date(Date.UTC(2026, 11, 9, 11, 2, 3)))).toBe("1:02:03");
  });

  it("uses only the newest live operation's own words, even on the same page", () => {
    const first = operation(personal, 1, null, { agentReason: "Check the time" });
    const secondOp = operation(personal, 2, null, { agentReason: "Check the date" });
    const active = live(
      [first, secondOp].map(({ id, tool, target, createdAt }) => ({
        id,
        tool,
        target,
        since: createdAt,
      })),
    );
    const read = (last: AgentOperationView) => {
      const history = agentHistory({
        page: { operations: [last, first], commands: [], nextBefore: null },
        liveId: active.operations.at(-1)?.id,
        loadingMore: false,
        failed: false,
      });
      return agentDock({ connection, phase: "active", live: active, asks: [], ...history }).status;
    };
    expect(read(secondOp)).toMatchObject({
      text: "Check the date",
      place: [{ name: "Personal" }],
      more: "+ 1 more",
      since: second(2),
    });
    expect(read({ ...secondOp, agentReason: undefined }).text).toBe("Working in Personal");
  });

  it("leaves old steps in history when there are no holdings", () => {
    expect(dock([operation(helium, 0, 5)], null).status).toMatchObject({
      tone: "quiet",
      text: "",
      at: second(5),
    });
    expect(
      dock([operation(helium, 0, 5, { state: "failed", outcome: "failed" })], null).status,
    ).toMatchObject({ tone: "quiet", text: "" });
  });
});
