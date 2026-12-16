import { describe, expect, it } from "vitest";
import {
  accessRuleWidens,
  allTools,
  coversTool,
  decideAccess,
  deviceReachRule,
  deviceThingDecision,
  pluginAccountRule,
  DeviceRulesSchema,
  readOnlyTools,
  toolScopeOf,
  toolScopeWithin,
  ToolScopeSchema,
  type AccessDecision,
  type DeviceReachRule,
  type RuledDevice,
  type ToolScope,
} from "./access-rule.js";

const read = { name: "events.find", readOnly: true };
const write = { name: "events.create", readOnly: false };
const only = (...names: string[]): ToolScope => ({ kind: "selected", names });

describe("tools a rule covers", () => {
  it.each<[ToolScope, boolean, boolean]>([
    [allTools, true, true],
    [readOnlyTools, true, false],
    [only("events.create"), false, true],
    [only(), false, false],
  ])("%j covers reading %s and writing %s", (scope, reads, writes) => {
    expect(coversTool(scope, read)).toBe(reads);
    expect(coversTool(scope, write)).toBe(writes);
  });

  it("matches a name exactly, so a renamed tool leaves a specific list", () => {
    expect(coversTool(only("events.create"), { ...write, name: "events.create2" })).toBe(false);
    expect(coversTool(only("events.*"), write)).toBe(false);
  });

  it("keeps names once, in one order, so equal choices are stored equal", () => {
    expect(ToolScopeSchema.parse({ kind: "selected", names: ["b", "a", "b"] })).toEqual(
      only("a", "b"),
    );
  });

  it("puts names within read-only only when the rule itself says read-only", () => {
    expect(toolScopeWithin(readOnlyTools, allTools)).toBe(true);
    expect(toolScopeWithin(allTools, readOnlyTools)).toBe(false);
    expect(toolScopeWithin(only("events.find"), readOnlyTools)).toBe(false);
    expect(toolScopeWithin(readOnlyTools, only("events.find"))).toBe(false);
    expect(toolScopeWithin(only("a"), only("a", "b"))).toBe(true);
    expect(toolScopeWithin(only("a", "c"), only("a", "b"))).toBe(false);
  });

  it("reads a level as the scope it stands for, and names as the narrower of the two", () => {
    expect(toolScopeOf("read-write")).toEqual(allTools);
    expect(toolScopeOf("read", null)).toEqual(readOnlyTools);
    expect(toolScopeOf("read-write", [])).toEqual(only());
  });
});

describe("plugin account defaults", () => {
  const choices = [null, "allow", "ask", "refuse"] as const;
  const scopes = [allTools, readOnlyTools, only("events.find")];
  it.each([
    ["allow", false, ["allow", "allow", "ask", "refuse"]],
    ["allow", true, ["ask", "allow", "ask", "refuse"]],
    ["ask", false, ["ask", "allow", "ask", "refuse"]],
    ["ask", true, ["ask", "allow", "ask", "refuse"]],
    ["refuse", false, ["refuse", "refuse", "refuse", "refuse"]],
    ["refuse", true, ["refuse", "refuse", "refuse", "refuse"]],
  ] as const)("resolves %s with askUnlisted %s", (decision, askUnlisted, answers) => {
    for (const tools of scopes)
      for (const [i, own] of choices.entries())
        for (const scope of [undefined, ...scopes]) {
          const account = { decision: own, ...(scope ? { tools: scope } : {}) };
          const expected = { decision: answers[i], tools: scope ?? tools };
          expect(pluginAccountRule({ decision, tools }, account, askUnlisted)).toEqual(expected);
          if (!own && !scope)
            expect(pluginAccountRule({ decision, tools }, undefined, askUnlisted)).toEqual(
              expected,
            );
        }
  });
});

describe("a thing on a device", () => {
  const device = (preset: "allow" | "ask", apps?: DeviceReachRule): RuledDevice => ({
    off: false,
    rules: { preset, ...(apps ? { apps } : {}) },
  });
  const decisions: readonly (AccessDecision | null)[] = [null, "allow", "ask", "refuse"];

  it("is refused while the device is off, whatever was chosen, and the choices are kept", () => {
    const on = device("allow", "allow");
    const off = { ...on, off: true };
    for (const kind of ["plugin", "app", "shared-input"] as const)
      for (const own of decisions) expect(deviceThingDecision(off, kind, own)).toBe("refuse");
    expect(deviceReachRule(off, "files")).toBe("refuse");
    expect(deviceThingDecision(on, "app", null)).toBe("allow");
  });

  it.each<[DeviceReachRule | undefined, AccessDecision | null, AccessDecision]>([
    ["allow", null, "allow"],
    ["allow", "ask", "ask"],
    ["allow", "refuse", "refuse"],
    ["ask", null, "ask"],
    ["ask", "allow", "allow"],
    ["ask", "refuse", "refuse"],
    ["selected", null, "refuse"],
    ["selected", "allow", "allow"],
    ["selected", "ask", "ask"],
    ["refuse", null, "refuse"],
    ["refuse", "allow", "refuse"],
    [undefined, null, "allow"],
  ])("apps %s with its own rule %s answers %s", (apps, own, answer) => {
    expect(deviceThingDecision(device("allow", apps), "app", own)).toBe(answer);
  });

  it("follows the preset for a plugin, untouched by the rule for apps", () => {
    for (const apps of [undefined, "allow", "ask", "selected", "refuse"] as const) {
      expect(deviceThingDecision(device("allow", apps), "plugin", null)).toBe("allow");
      expect(deviceThingDecision(device("ask", apps), "plugin", null)).toBe("ask");
      expect(deviceThingDecision(device("ask", apps), "plugin", "allow")).toBe("allow");
    }
  });

  it("never lets a device's rule hand over the person's own pointer or screen", () => {
    expect(deviceThingDecision(device("allow"), "shared-input", null)).toBe("ask");
    expect(deviceThingDecision(device("allow", "allow"), "shared-input", null)).toBe("ask");
    expect(deviceThingDecision(device("allow"), "shared-input", "allow")).toBe("allow");
    expect(deviceThingDecision(device("allow", "selected"), "shared-input", null)).toBe("refuse");
  });

  it("refuses a rule it doesn't know", () => {
    expect(DeviceRulesSchema.safeParse({ preset: "refuse" }).success).toBe(false);
    expect(DeviceRulesSchema.safeParse({ preset: "ask", browser: "allow" }).success).toBe(false);
  });
});

describe("decideAccess", () => {
  const rule = (decision: AccessDecision, tools: ToolScope = allTools) => ({ decision, tools });

  it.each([
    ["nothing was given", null, rule("ask"), write, "refuse", "not-given"],
    ["the agent's tools leave it out", readOnlyTools, rule("ask"), write, "refuse", "agent-tools"],
    ["the person said no", allTools, rule("refuse"), read, "refuse", "rule"],
    [
      "the person's tools leave it out",
      allTools,
      rule("ask", readOnlyTools),
      write,
      "refuse",
      "tools",
    ],
    ["it asks first", allTools, rule("ask"), write, "ask", "rule"],
    ["it is allowed", readOnlyTools, rule("allow", readOnlyTools), read, "allow", "rule"],
  ] as const)("when %s", (_, given, held, tool, answer, because) => {
    expect(decideAccess({ given, rule: held, tool })).toEqual({ answer, because });
  });

  it("needs both lists to name a tool, and neither stands in for the other", () => {
    const given = only("events.find", "events.create");
    const held = rule("allow", readOnlyTools);
    expect(decideAccess({ given, rule: held, tool: read }).answer).toBe("allow");
    expect(decideAccess({ given, rule: held, tool: write }).answer).toBe("refuse");
  });

  it("judges the thing as a whole when no tool is named", () => {
    expect(decideAccess({ given: readOnlyTools, rule: rule("ask", readOnlyTools) })).toEqual({
      answer: "ask",
      because: "rule",
    });
  });

  it("never asks about something an agent wasn't given", () => {
    for (const decision of ["allow", "ask", "refuse"] as const)
      expect(decideAccess({ given: null, rule: rule(decision) }).because).toBe("not-given");
  });
});

describe("what counts as giving more", () => {
  it.each<[AccessDecision, ToolScope, AccessDecision, ToolScope, boolean]>([
    ["refuse", allTools, "ask", allTools, true],
    ["ask", allTools, "allow", allTools, true],
    ["allow", allTools, "ask", allTools, false],
    ["allow", allTools, "allow", readOnlyTools, false],
    ["allow", readOnlyTools, "allow", allTools, true],
    ["allow", readOnlyTools, "ask", allTools, true],
    ["allow", readOnlyTools, "allow", only("events.create"), true],
    ["ask", readOnlyTools, "refuse", allTools, false],
    ["allow", only("a", "b"), "allow", only("a"), false],
  ])("%s %j to %s %j: %s", (from, fromTools, to, toTools, widens) => {
    expect(
      accessRuleWidens({ decision: from, tools: fromTools }, { decision: to, tools: toTools }),
    ).toBe(widens);
  });
});
