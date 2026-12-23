import { expect, it } from "vitest";
import { createId } from "./ids.js";
import type { Message } from "./models.js";
import { continuationHistory } from "./continuation-history.js";

it("keeps the request, answer, opening, latest outcome and file change in source order", () => {
  const threadId = createId("thread");
  const runId = createId("run");
  const history = [
    "opening",
    "file-change",
    "earlier",
    "last",
    "command",
    "error",
    "command",
    "answer",
    "/compact",
  ].map((text, index): Message => {
    const activity = ["file-change", "error", "command"].includes(text);
    return {
      id: createId("message"),
      threadId,
      runId,
      sequence: String(index) as Message["sequence"],
      kind: activity ? "continuation" : text === "answer" ? "assistant" : "input",
      createdAt: new Date().toISOString(),
      content: [{ type: "text", text }],
      author: activity
        ? { kind: "platform", cause: text }
        : text === "answer"
          ? { kind: "agent", displayName: "Agent", threadId, runId }
          : { kind: "human", displayName: "Person", principalId: "person" },
    };
  });
  expect(continuationHistory(history, 100, () => 1, 5)).toEqual(
    [0, 1, 3, 6, 7].map((i) => history[i]),
  );
  expect(continuationHistory(history, 3, () => 1)).toEqual([history[3], history[7]]);
});
