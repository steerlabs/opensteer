import { describe, expect, it } from "vitest";
import { allTools, coversTool, readOnlyTools, type ToolScope } from "./access-rule.js";
import { limitedTools, narrowestTools } from "./tool-limit.js";

const tools = [
  { name: "find", readOnly: true },
  { name: "list", readOnly: true },
  { name: "send", readOnly: false },
];
const only = (...names: string[]): ToolScope => ({ kind: "selected", names });

describe("a computer's tools within the whole plugin's limit", () => {
  it.each<[string, ToolScope, ToolScope, ToolScope]>([
    ["no limit", allTools, only("send"), only("send")],
    ["no choice of its own", readOnlyTools, allTools, readOnlyTools],
    ["the same choice", readOnlyTools, readOnlyTools, readOnlyTools],
    ["named tools under Read-only", readOnlyTools, only("find", "send"), only("find")],
    ["Read-only under named tools", only("find", "send"), readOnlyTools, only("find")],
    ["fewer names", only("find", "send"), only("find", "list"), only("find")],
    ["more names", only("find"), only("find", "list"), only("find")],
    ["a name that is gone", readOnlyTools, only("gone"), only()],
  ])("%s", (_name, limit, own, expected) => {
    const shown = limitedTools(limit, own, tools);
    expect(shown).toEqual(expected);
    // It says of each tool what both choices together let through.
    for (const tool of tools)
      expect(coversTool(shown, tool)).toBe(coversTool(limit, tool) && coversTool(own, tool));
  });
});

describe("what several computers' choices of tools leave between them", () => {
  it.each<[string, ToolScope[], ToolScope]>([
    ["nothing chosen", [allTools, allTools], allTools],
    ["one choice", [allTools, only("send")], only("send")],
    ["Read-only and named tools", [only("find", "send"), readOnlyTools], only("find")],
    [
      "three that differ",
      [only("find", "list"), readOnlyTools, only("list", "send")],
      only("list"),
    ],
    ["names with nothing in common", [only("find"), only("send")], only()],
  ])("%s", (_name, choices, expected) => {
    expect(narrowestTools(choices, tools)).toEqual(expected);
    expect(narrowestTools(choices.toReversed(), tools)).toEqual(expected);
  });

  it("falls back to Read-only only where names would have to be told apart", () => {
    expect(narrowestTools([only("find"), readOnlyTools], [])).toEqual(readOnlyTools);
    expect(narrowestTools([only("find", "send"), only("find")], [])).toEqual(only("find"));
  });
});
