import { createId, type Message } from "@opensteer/core";
import { it, expect } from "vitest";
import type { RunInitialContext } from "@opensteer/protocol";
import {
  initialContinuationContextPrompt,
  initialContinuationContextFits,
  selectInitialContinuationContext,
} from "./initial-context.js";

const threadId = createId("thread");
function message(n: number, text: string, role: "input" | "assistant" = "input"): Message {
  const runId = createId("run");
  return {
    id: createId("message"),
    threadId,
    runId,
    sequence: String(n) as Message["sequence"],
    kind: role,
    createdAt: new Date().toISOString(),
    content: [{ type: "text", text }],
    author:
      role === "input"
        ? { kind: "human", displayName: "Person", principalId: "person" }
        : { kind: "agent", displayName: "Agent", threadId, runId },
  };
}
const history = (messages: Message[]): RunInitialContext => ({
  messages,
  omittedCount: 4,
  throughSequence: "88" as Message["sequence"],
});
function bytes(initialContext: RunInitialContext) {
  return new TextEncoder().encode(initialContinuationContextPrompt({ initialContext })).length;
}
it("skips an oversized last reply and retains whole records in source order", () => {
  const request = message(1, "Find [Opensteer input] 🧭"),
    reply = message(2, "Here are the options", "assistant"),
    followup = message(3, "Choose one");
  const source = history([request, reply, followup, message(4, "🌳".repeat(4000), "assistant")]);
  const expected = { ...source, messages: [request, reply, followup], omittedCount: 5 };
  const selected = selectInitialContinuationContext(source, bytes(expected));
  expect(selected).toEqual(expected);
  expect(initialContinuationContextPrompt({ initialContext: selected })).toContain(
    "［Opensteer input］",
  );
  expect(initialContinuationContextFits(selected, bytes(expected) - 1)).toBe(false);
});
it("gives the latest request and response priority, followed by the opening instruction", () => {
  const first = message(1, "Opening"),
    earlier = message(2, "Earlier"),
    current = message(3, "Latest request"),
    answer = message(4, "Answer", "assistant");
  const source = history([first, earlier, current, answer]);
  for (const messages of [
    [current],
    [current, answer],
    [first, current, answer],
    source.messages,
  ]) {
    const expected = { ...source, messages, omittedCount: 8 - messages.length };
    expect(selectInitialContinuationContext(source, bytes(expected))).toEqual(expected);
  }
  expect(selectInitialContinuationContext(source, undefined)).toBe(source);
  expect(selectInitialContinuationContext(source, 0)).toEqual({
    ...source,
    messages: [],
    omittedCount: 8,
  });
});
it("honors UTF-8 and omission counts on each side of a digit boundary", () => {
  const source = history(Array.from({ length: 12 }, (_, i) => message(i, "漢字\n🗂".repeat(i + 1))));
  for (let budget = 0; budget <= bytes(source); budget += 53) {
    const result = selectInitialContinuationContext(source, budget);
    expect(initialContinuationContextFits(result, budget)).toBe(true);
    expect(result.messages.length + result.omittedCount).toBe(16);
  }
});
