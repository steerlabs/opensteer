import type { AgentOperationTarget, AgentOperationView } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { sessionSlotFromHome, sessionTaskView } from "./agent-work.js";
import {
  sessionClock,
  sessionStepState,
  sessionTrace,
  type SessionTraceStep,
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
    sessionId: "ags_1",
    taskId: "thr_1",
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

describe("a connected agent's session as a trace", () => {
  it("reads like a native trace: a place, then each step in plain words, and how long it worked", () => {
    const trace = sessionTrace(
      [operation(calendar, 0, 6), operation(helium, 8, 20), operation(helium, 21, null)],
      { now: new Date(second(28)) },
    );
    expect(
      trace.stretches.map(({ place }) => plainSentence(place.parts, { quoteNames: false })),
    ).toEqual(["Calendar · Studio Mac", "Helium · Studio Mac"]);
    // Where every place is on the one shared device, the device goes unsaid.
    expect(
      sessionTrace([operation(helium, 0, 1)], { sharedDeviceName: "Studio Mac" }).stretches[0]!
        .place.parts,
    ).toEqual([{ name: "Helium" }]);
    expect(trace.stretches[1]!.steps.map(({ headline, state }) => [headline, state])).toEqual([
      ["Used Helium", "done"],
      ["Using Helium", "active"],
    ]);
    expect(trace.summary).toMatchObject({
      settledLabel: "Worked for 28s",
      liveLabel: "Using Helium",
      live: true,
      placesLabel: "Calendar & Helium",
      stepsLabel: "3 steps",
      tone: "running",
    });
    expect(plainSentence(trace.summary!.labelParts, { quoteNames: false })).toBe(
      "Worked for 28s · Calendar & Helium · 3 steps",
    );
    expect(trace.current?.headline).toBe("Using Helium");
    expect(trace.current?.head).toMatchObject({ label: "Using Helium", tone: "running" });
  });

  it("never repeats the same line: identical steps that ended collapse with a count", () => {
    const trace = sessionTrace([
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
    expect(trace.summary?.stepsLabel).toBe("4 steps");
    expect(trace.summary?.live).toBe(false);
  });

  it("says why a step failed, the work's own words isolated as text from outside", () => {
    const failed = operation(helium, 0, 2, {
      state: "failed",
      outcome: "failed",
      failure: { from: "work", words: "Couldn’t click “Export PDF”" },
    });
    const [step] = sessionTrace([failed]).stretches[0]!.steps;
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
    expect(sessionTrace([home]).current?.detailParts).toEqual([
      "The plugin call never left the Home.",
    ]);
    // An older Home sends no reason: the headline alone says it.
    expect(
      sessionTrace([operation(helium, 0, 2, { state: "failed", outcome: "failed" })]).current,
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
      (one) => sessionTrace([one]).current!,
    ) as [SessionTraceStep, SessionTraceStep, SessionTraceStep, SessionTraceStep];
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

  it("counts no time the agent waited on the person's Allow", () => {
    const asked = operation(helium, 0, 40, {
      requestId: "req_1" as never,
      handedOffAt: second(30),
    });
    expect(sessionTrace([asked]).summary?.settledLabel).toBe("Worked for 10s");
  });

  it("names the tab a browser stretch worked in, where the Home recorded it", () => {
    const trace = sessionTrace([
      operation(personal, 0, 1, { tool: "browser_connect", tabId: "tab_7" as never }),
      operation(personal, 2, 3, { tool: "browser_use" }),
    ]);
    expect(trace.stretches[0]!.place).toMatchObject({ kind: "browser-profile", tabId: "tab_7" });
  });

  it("is empty before its first step", () => {
    expect(sessionTrace([])).toEqual({ stretches: [], summary: null, current: null });
  });
});

describe("a step's state", () => {
  it("follows the outcome, and an unsettled step runs unless it asks", () => {
    expect(sessionStepState({ outcome: null, state: "pending" })).toBe("asking");
    expect(sessionStepState({ outcome: null, state: "approved" })).toBe("active");
    expect(sessionStepState({ outcome: "refused", state: "refused" })).toBe("refused");
  });
});

describe("the session's thin bar", () => {
  const work = {
    sessionId: "ags_1",
    status: "active" as const,
    endReason: null,
    connection: { id: "mcn_1", label: "Personal", clientName: "ChatGPT" },
  };
  const view = (
    operations: readonly AgentOperationView[],
    status: "running" | "waiting" | "idle",
    acting: boolean,
    slotPatch: Partial<typeof work> = {},
  ) =>
    sessionTaskView({
      thread: { status, agentSessionId: "ags_1" },
      // `threads.activity` lists newest first.
      slot: sessionSlotFromHome({ ...work, ...slotPatch } as never, [...operations].reverse()),
      acting,
      now: new Date(second(30)),
    })!;

  it("says what runs now, from when it began, for a running clock", () => {
    const status = view(
      [operation(helium, 0, 5), operation(helium, 6, null)],
      "running",
      true,
    ).status;
    expect(status).toMatchObject({ tone: "working", text: "Using Helium", since: second(6) });
    expect(sessionClock(status.since!, new Date(second(34)))).toBe("0:28");
    expect(sessionClock(second(0), new Date(Date.UTC(2026, 11, 9, 11, 2, 3)))).toBe("1:02:03");
  });

  it("asks, says the latest step once quiet, and a failed one as what it could not do", () => {
    expect(
      view([operation(helium, 0, null, { state: "pending" })], "waiting", false).status,
    ).toMatchObject({ tone: "asking", text: "Waiting for you", since: second(0) });
    expect(view([operation(helium, 0, 5)], "idle", false).status).toMatchObject({
      tone: "quiet",
      text: "Used Helium",
      at: second(5),
    });
    expect(
      view([operation(helium, 0, 5, { state: "failed", outcome: "failed" })], "idle", false).status,
    ).toMatchObject({ tone: "failed", text: "Couldn’t use Helium" });
  });

  it("says how it ended, and keeps the long note apart for a hint", () => {
    const stopped = view([operation(helium, 0, 5)], "idle", false, {
      status: "ended" as never,
      endReason: "stopped" as never,
    });
    expect(stopped.status).toMatchObject({ tone: "ended", text: "Stopped by you", at: second(5) });
    expect(stopped.noComposer).toContain("works this task itself");
    expect(stopped.trace?.summary?.settledLabel).toBe("Worked for 5s");
  });

  it("has no trace until the operations are read, and the same status line as before", () => {
    const unread = sessionTaskView({
      thread: { status: "running", agentSessionId: "ags_1" },
      slot: sessionSlotFromHome(work as never),
      acting: true,
    })!;
    expect(unread.trace).toBeNull();
    expect(unread.status).toMatchObject({ tone: "working", text: unread.statusLine, since: null });
  });
});
