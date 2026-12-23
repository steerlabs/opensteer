import { expect, it } from "vitest";
import { acpFileChanges } from "./tool-calls.js";
import type { AcpToolCall } from "./types.js";

const edited = (over: Partial<AcpToolCall> = {}) =>
  ({
    status: "completed",
    toolCallId: "edit-1",
    content: [
      { type: "diff", path: "src/a.ts", oldText: "one\ntwo\n", newText: "one\n2\n" },
      { type: "diff", path: "new.md", oldText: null, newText: "hello\n" },
    ],
    ...over,
  }) as AcpToolCall;

it("records what an edit changed in each file", () => {
  expect(acpFileChanges(edited())).toBe(
    [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ @@",
      " one",
      "-two",
      "+2",
      "--- /dev/null",
      "+++ b/new.md",
      "@@ @@",
      "+hello",
    ].join("\n"),
  );
});

it("leaves a failed edit its error, and a call that changed nothing its own output", () => {
  expect(acpFileChanges(edited({ status: "failed" }))).toBeUndefined();
  expect(
    acpFileChanges(edited({ content: [{ type: "content", content: { type: "text" } }] as never })),
  ).toBeUndefined();
  expect(acpFileChanges(edited({ content: null } as never))).toBeUndefined();
});
