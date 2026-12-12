import type { AgentLive, AgentOperationTarget, AgentOperationView } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { mockAgentLiveEpoch, mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { agentDock, agentHistory } from "./agent-view.js";
import {
  workClock,
  workStepState,
  workTrace,
  workTraceRuns,
  type WorkTraceStep,
} from "./agent-work-trace.js";
import { plainSentence } from "./sentence-parts.js";

const studio = { id: "rnr_00000000-0000-4000-8000-0000000000c1", name: "Studio Mac" };
const helium = {
  grant: {
    kind: "computer-app",
    approvalId: "approval_helium",
    deviceId: studio.id,
    app: { kind: "mac-app", bundleId: "net.imput.helium", teamId: null },
  },
  name: "Helium",
  device: studio,
} as AgentOperationTarget;
const calendar = {
  grant: {
    kind: "computer-app",
    approvalId: "approval_calendar",
    deviceId: studio.id,
    app: { kind: "mac-app", bundleId: "com.apple.iCal", teamId: null },
  },
  name: "Calendar",
  device: studio,
} as AgentOperationTarget;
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
    expect(trace.current?.head).toMatchObject({ label: "Using Helium", tone: "running" });
  });

  it("never repeats the same line: identical steps that ended collapse with a count", () => {
    const trace = workTrace([
      operation(personal, 0, 1, { tool: "browser_use" }),
      operation(personal, 2, 3, { tool: "browser_use" }),
      operation(personal, 4, 5, { tool: "browser_use" }),
      operation(personal, 6, 7, { tool: "tab_open" }),
    ]);
    const steps = trace.stretches[0]!.steps;
    expect(steps.map(({ headline, count }) => [headline, count])).toEqual([
      ["Ran a script on Personal", 3],
      ["Opened a tab in Personal", 1],
    ]);
    expect(steps[0]!.head.detail).toBe("3 times");
    expect(steps[0]!.operationIds).toHaveLength(3);
    expect(steps[0]!.id).toBe(trace.stretches[0]!.key);
    expect(trace.current?.state).toBe("done");
  });

  it("distinguishes observations from computer actions and counts each failure once", () => {
    const failure = {
      state: "failed",
      outcome: "failed",
      failure: { from: "work", words: "Window closed" },
    } as const;
    const trace = workTrace([
      operation(helium, 0, 1, { effect: "read" }),
      operation(helium, 1, 2),
      operation(helium, 2, 3),
      operation(helium, 3, 4, failure),
      operation(helium, 4, 5, failure),
      operation(helium, 5, 6, { ...failure, effect: "read" }),
    ]);
    const steps = trace.stretches[0]!.steps;
    expect(steps.map(({ head }) => [head.label, head.detail, head.errors])).toEqual([
      ["Looked at Helium", "", 0],
      ["2 actions completed", "", 0],
      ["2 actions failed", "", 2],
      ["Couldn’t look at Helium", "", 1],
    ]);
    expect(steps[2]).toMatchObject({ headline: "Couldn’t use Helium", detail: "Window closed" });
  });

  it("folds only long runs and counts attempts without hiding the latest problem", () => {
    const failure = { state: "failed", outcome: "failed" } as const;
    const steps = workTrace([
      operation(helium, 0, 1),
      operation(helium, 1, 2),
      operation(helium, 2, 3, failure),
      operation(helium, 3, 4, failure),
      operation(helium, 4, 5),
      operation(helium, 5, 6, failure),
      operation(helium, 6, 7),
      operation(helium, 7, 8, failure),
    ]).stretches[0]!.steps;
    expect(workTraceRuns(steps.slice(0, 3))[0]!.summary).toBeNull();
    const runs = workTraceRuns(steps);
    expect(runs.map(({ summary }) => summary)).toEqual([
      { completed: "4 actions completed", failed: "3 failed" },
      null,
    ]);
    expect(runs[1]!.steps).toEqual([steps.at(-1)]);
    expect(runs.flatMap((run) => run.steps)).toEqual(steps);
  });

  it.each(["active", "asking", "refused", "unknown"] as const)(
    "keeps %s rows between runs in view",
    (state) => {
      const step = workTrace([operation(helium, 0, 1)]).current!;
      const rows = Array.from({ length: 9 }, (_, index) => ({
        ...step,
        id: String(index),
        state: index === 4 ? state : step.state,
      }));
      const runs = workTraceRuns(rows);
      expect(runs.map(({ summary }) => summary?.completed)).toEqual([
        "4 actions completed",
        undefined,
        "4 actions completed",
      ]);
      expect(runs[1]!.steps).toEqual([rows[4]]);
    },
  );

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
      detail: "Couldn’t click ‘Export PDF’",
      detailParts: [{ name: "Couldn’t click “Export PDF”" }],
      head: { tone: "error", errors: 1 },
    });
    const home = operation(helium, 0, 2, {
      tool: "plugin_call",
      state: "failed",
      outcome: "failed",
      failure: { from: "home", words: "The plugin call never left the Home." },
    });
    expect(workTrace([home]).current?.detailParts).toEqual([
      "The plugin call never left the Home.",
    ]);
    // An older Home sends no reason: the headline alone says it.
    expect(
      workTrace([operation(helium, 0, 2, { state: "failed", outcome: "failed" })]).current,
    ).toMatchObject({ headline: "Couldn’t use Helium", detail: null });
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
    expect(a).toMatchObject({ headline: "Use Helium", detail: "Waiting for you" });
    expect(r).toMatchObject({ headline: "Use Helium", detail: "You didn’t allow it" });
    expect(c.detail).toBe("You closed the tab before anything was sent.");
    expect(u).toMatchObject({ detail: "Uncertain", head: { tone: "stopped" } });
    expect(u.explanation).toContain("can’t say whether this happened");
  });

  it("names the tab a browser stretch worked in, where the Home recorded it", () => {
    const trace = workTrace([
      operation(personal, 0, 1, { tool: "browser_connect", tabId: "tab_7" as never }),
      operation(personal, 2, 3, { tool: "browser_use" }),
    ]);
    expect(trace.stretches[0]!.place).toMatchObject({ kind: "browser-profile", tabId: "tab_7" });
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
    expect(status).toMatchObject({ tone: "working", text: "Using Helium", since: second(6) });
    expect(workClock(status.since!, new Date(second(34)))).toBe("0:28");
    expect(workClock(second(0), new Date(Date.UTC(2026, 11, 9, 11, 2, 3)))).toBe("1:02:03");
  });

  it("says the latest step once quiet, and a failed one as what it could not do", () => {
    expect(dock([operation(helium, 0, 5)], null).status).toMatchObject({
      tone: "quiet",
      text: "Used Helium",
      at: second(5),
    });
    expect(
      dock([operation(helium, 0, 5, { state: "failed", outcome: "failed" })], null).status,
    ).toMatchObject({ tone: "failed", text: "Couldn’t use Helium" });
  });
});
