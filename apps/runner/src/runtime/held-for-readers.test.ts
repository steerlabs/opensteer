import type { HarnessDurableEvent } from "@opensteer/harness";
import { describe, expect, it } from "vitest";
import { HeldForReaders } from "./held-for-readers.js";

const event = (type: HarnessDurableEvent["type"], data: object = {}) =>
  ({ data, type }) as HarnessDurableEvent;
const about = (callId: string) => event("tool.started", { callId, provisional: true });
const started = (callId: string) => event("tool.started", { callId });
const completed = (callId: string) => event("tool.completed", { callId });
const measured = (usedTokens: number) => event("run.context-measured", { usedTokens });
const thought = event("reasoning.completed");

/** What the Home is told of these events while nobody reads the Run, or somebody does. */
const recorded = (events: readonly HarnessDurableEvent[], read: boolean) => {
  const held = new HeldForReaders();
  return events.flatMap((one) => [...held.admit(one, read)]);
};

describe("what only a reader of a Run needs", () => {
  // One step of an agent, as Claude Code reports it.
  const step = (id: string, tokens: number) => [
    thought,
    about(id),
    started(id),
    measured(tokens),
    completed(id),
  ];

  it("costs the Home nothing while nobody reads, and is all told while somebody does", () => {
    const steps = [...step("a", 1), ...step("b", 2)];
    expect(recorded(steps, true)).toEqual(steps);
    expect(recorded(steps, false)).toEqual([
      thought,
      started("a"),
      completed("a"),
      thought,
      started("b"),
      completed("b"),
    ]);
  });

  it("leaves the last measurement with the Run when it ends, is asked something or compacts", () => {
    for (const type of [
      "run.completed",
      "run.interrupted",
      "request.opened",
      "run.compaction",
    ] as const)
      expect(recorded([...step("a", 1), ...step("b", 2), event(type)], false).slice(-2)).toEqual([
        measured(2),
        event(type),
      ]);
  });

  it("is told to a reader who comes, except what has been overtaken", () => {
    const held = new HeldForReaders();
    const before = [...step("a", 1), ...step("b", 2), about("c"), measured(3), about("d")];
    for (const one of before) held.admit(one, false);
    expect(held.release()).toEqual([about("c"), measured(3), about("d")]);
    expect(held.release()).toEqual([]);
    expect(held.admit(started("c"), true)).toEqual([started("c")]);
  });

  it("forgets a tool that never started when the Run ends", () => {
    expect(recorded([about("a"), event("run.interrupted")], false)).toEqual([
      event("run.interrupted"),
    ]);
  });
});
