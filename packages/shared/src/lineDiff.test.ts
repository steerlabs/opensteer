import { describe, expect, it } from "vitest";
import { lineDiff, unifiedDiff } from "./lineDiff.js";

const drawn = (before: string, after: string) =>
  lineDiff(before, after).map(
    ({ kind, text }) => ({ added: "+", context: " ", gap: "…", removed: "-" })[kind] + text,
  );
const numbered = (count: number) => Array.from({ length: count }, (_, at) => `line ${at + 1}`);

describe("the lines a change took out and put in", () => {
  it("keeps what both have and marks the rest", () => {
    expect(drawn("a\nb\nc\n", "a\nx\nc\nd\n")).toEqual([" a", "-b", "+x", " c", "+d"]);
    expect(drawn("", "new\n")).toEqual(["+new"]);
    expect(drawn("gone", "")).toEqual(["-gone"]);
    expect(drawn("same\r\n", "same\n")).toEqual([]);
  });

  it("leaves out unchanged lines far from any change", () => {
    const before = numbered(30);
    const after = before.with(4, "changed").with(25, "changed too");
    expect(drawn(before.join("\n"), after.join("\n"))).toEqual([
      " line 2",
      " line 3",
      " line 4",
      "-line 5",
      "+changed",
      " line 6",
      " line 7",
      " line 8",
      "…",
      " line 23",
      " line 24",
      " line 25",
      "-line 26",
      "+changed too",
      " line 27",
      " line 28",
      " line 29",
    ]);
  });

  it("answers at once for two texts with nothing in common", () => {
    const started = performance.now();
    const lines = lineDiff(
      numbered(50_000).join("\n"),
      numbered(50_000)
        .map((line) => `${line}!`)
        .join("\n"),
    );
    expect(lines).toHaveLength(100_000);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("writes the change as unified diff text", () => {
    expect(unifiedDiff("a.ts", "a\nb\n", "a\nc\n")).toBe(
      "--- a/a.ts\n+++ b/a.ts\n@@ @@\n a\n-b\n+c",
    );
    expect(unifiedDiff("a.ts", null, "a\n")).toBe("--- /dev/null\n+++ b/a.ts\n@@ @@\n+a");
  });
});
