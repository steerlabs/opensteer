import type { AgentCard, RunningNow, RunningRow } from "@opensteer/client/host";
import { describe, expect, it } from "vitest";
import { withHandedOut } from "./running-now-model.js";

/*
 * Running now with every open task the conversation handed out. What can go
 * wrong: a task listed twice, once by its card and once by its worker; a
 * nested subagent torn from the one that started it when the list puts the
 * reader's questions first; the counts leave out what was added; a model
 * with nothing to add comes back as a new value and redraws its screen.
 */

function card(key: string, values: Partial<AgentCard> = {}): AgentCard {
  return {
    detail: [],
    lastKnown: false,
    moving: false,
    opens: null,
    origin: "subagent",
    startedAt: "2026-11-29T10:00:00.000Z",
    tone: "working",
    ...values,
    key,
  } as Partial<AgentCard> as AgentCard;
}

const task = (key: string, worker: string, values: Partial<AgentCard> = {}) =>
  card(key, { opens: { kind: "thread", threadId: worker }, origin: "task", ...values });

const row = (value: AgentCard, depth = 0): RunningRow => ({ card: value, depth, within: null });

function model(rows: readonly RunningRow[]): RunningNow {
  return {
    commands: [],
    count: "",
    detail: [],
    lead: rows[0]?.card ?? null,
    name: "Running now",
    newest: null,
    rows,
  };
}

describe("Running now with the tasks a conversation handed out", () => {
  it("comes back unchanged when it already lists them all in order", () => {
    const listed = model([row(card("a")), row(task("task:1", "thr_1"))]);
    expect(withHandedOut(listed, [task("task:1", "thr_1")])).toBe(listed);
    expect(withHandedOut(null, [])).toBeNull();
  });

  it("adds an open task it did not list, once per worker, and counts it", () => {
    const listed = model([row(card("a")), row(task("task:1", "thr_1"))]);
    const next = withHandedOut(listed, [
      task("task:1", "thr_1"),
      // Another Assignment of a worker it lists is the same task.
      task("task:2", "thr_1"),
      task("task:3", "thr_3"),
    ])!;
    expect(next.rows.map(({ card }) => card.key)).toEqual(["a", "task:1", "task:3"]);
    expect(next.name).toBe("Running now: 1 subagent, 2 tasks working");
  });

  it("puts whoever needs the reader first, with what is nested under each", () => {
    const listed = model([row(card("a")), row(card("a.1"), 1), row(card("b"))]);
    const next = withHandedOut(listed, [task("task:1", "thr_1", { tone: "needs-you" })])!;
    expect(next.rows.map(({ card }) => card.key)).toEqual(["task:1", "a", "a.1", "b"]);
    expect(next.lead?.key).toBe("task:1");
    expect(next.name).toBe("Running now: 3 subagents, 1 task, 1 needs you, 3 working");
    // A nested subagent that asks moves with the one that started it.
    const nested = withHandedOut(
      model([row(card("a")), row(card("b")), row(card("b.1", { tone: "needs-you" }), 1)]),
      [],
    )!;
    expect(nested.rows.map(({ card }) => card.key)).toEqual(["b", "b.1", "a"]);
  });

  it("lists a paused task as paused, not working", () => {
    const next = withHandedOut(null, [task("task:1", "thr_1", { tone: "stopped" })])!;
    expect(next.name).toBe("Running now: 1 task, 1 paused");
  });
});
