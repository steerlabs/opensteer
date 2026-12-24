import type { Run } from "@opensteer/core";
import type { HarnessDurableEvent } from "@opensteer/harness";
import { PendingAgentEventV2Schema, runTakesEvent } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { RunStart } from "./run-start.js";

type EventType = HarnessDurableEvent["type"];

/** Every event the wire knows, so one added later is held to the same rule without a new test. */
const eventTypes = PendingAgentEventV2Schema.options.map(({ shape }) => shape.type.value);
const endings: readonly EventType[] = ["run.completed", "run.failed", "run.interrupted"];

// Only the type decides what is recorded, and when.
const event = (type: EventType) => ({ data: {}, type }) as HarnessDurableEvent;

/** The Host's side: it records each event under its own rule, or refuses and ends the Run. */
function recordedBy(reported: readonly EventType[]): readonly EventType[] {
  const start = new RunStart();
  const recorded: EventType[] = [];
  let status: Run["status"] = "starting";
  for (const type of reported)
    for (const { type: next } of start.admit(event(type))) {
      if (!runTakesEvent(status, next))
        throw new Error(`${next} is refused while the Run is ${status} (${reported.join(", ")})`);
      recorded.push(next);
      if (next === "run.started") status = "running";
      else if (next === "request.opened") status = "waiting";
      else if (next === "run.completed") status = "completed";
    }
  return recorded;
}

describe("the order an engine's start is recorded in", () => {
  it("knows the wire's events", () => {
    expect(eventTypes).toEqual(expect.arrayContaining(["run.started", "run.context-measured"]));
    expect(new Set(eventTypes).size).toBe(eventTypes.length);
  });

  it.each(eventTypes)("never has the Host refuse a Run whose engine reports %s first", (first) => {
    recordedBy([first]);
    recordedBy(["run.context-measured", first]);
    if (endings.includes(first)) return;
    for (const next of eventTypes) {
      recordedBy([first, next]);
      if (endings.includes(next)) continue;
      recordedBy([first, next, "run.started", "message.injected", "run.completed"]);
    }
  });

  it("starts the Run before the first work, once", () => {
    expect(recordedBy(["tool.started", "run.started", "assistant.message"])).toEqual([
      "run.started",
      "tool.started",
      "assistant.message",
    ]);
  });

  it("holds the latest context size until the start", () => {
    const start = new RunStart();
    const measured = (usedTokens: number): HarnessDurableEvent => ({
      data: { measuredAt: 1, promptCacheTtlMs: null, requestStartedAt: null, usedTokens },
      type: "run.context-measured",
    });
    expect(start.admit(measured(0))).toEqual([]);
    expect(start.admit(measured(7))).toEqual([]);
    expect(start.admit({ data: { status: "running" }, type: "run.started" })).toEqual([
      { data: { status: "running" }, type: "run.started" },
      measured(7),
    ]);
    expect(start.admit(measured(9))).toEqual([measured(9)]);
  });

  it.each(["run.failed", "run.interrupted"] as const)(
    "leaves a Run that never started unstarted when it ends with %s",
    (end) => {
      expect(recordedBy(["run.context-measured", end])).toEqual([end]);
    },
  );
});
