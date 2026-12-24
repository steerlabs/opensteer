import { z } from "zod";
import type { ResourceAccessLevel } from "./resource-access.js";

/**
 * What a person lets agents use, as one rule: whether it may be used, and which of its tools.
 * Agents can use what the person allows, a connected agent can be limited further, and the
 * stricter answer wins. `decideAccess` is the only place that order is written down; listing,
 * admission, hand-off, requests and Settings all ask it.
 */
export const AccessDecisionSchema = z.enum(["allow", "ask", "refuse"]);
export type AccessDecision = z.infer<typeof AccessDecisionSchema>;

export const toolScopeMaxNames = 500;
/**
 * Which tools. `all` and `readOnly` take in tools added later; `selected` is exact names and
 * never grows, so a renamed tool leaves it and is not let back in by its new name.
 */
export const ToolScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("all") }),
  z.strictObject({ kind: z.literal("readOnly") }),
  z.strictObject({
    kind: z.literal("selected"),
    names: z
      .array(z.string().min(1).max(255))
      .max(toolScopeMaxNames)
      .transform((names) => [...new Set(names)].sort()),
  }),
]);
export type ToolScope = z.infer<typeof ToolScopeSchema>;
/** The same scope as a client reads it: a newer Home may say more about it. */
export const ToolScopeViewSchema: z.ZodType<ToolScope, unknown> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }),
  z.object({ kind: z.literal("readOnly") }),
  z.object({ kind: z.literal("selected"), names: z.array(z.string()).max(toolScopeMaxNames) }),
]);

export const allTools: ToolScope = Object.freeze({ kind: "all" });
export const readOnlyTools: ToolScope = Object.freeze({ kind: "readOnly" });

export interface AccessRule {
  readonly decision: AccessDecision;
  readonly tools: ToolScope;
}

/** One tool as its live catalog describes it. A tool that does not say it only reads, writes. */
export interface RuledTool {
  readonly name: string;
  readonly readOnly: boolean;
}

export function coversTool(scope: ToolScope, tool: RuledTool): boolean {
  switch (scope.kind) {
    case "all":
      return true;
    case "readOnly":
      return tool.readOnly;
    case "selected":
      return scope.names.includes(tool.name);
  }
}

/** Whether everything `inner` covers, now and later, `outer` covers too. */
export function toolScopeWithin(inner: ToolScope, outer: ToolScope): boolean {
  if (outer.kind === "all") return true;
  // Names can't be proven read-only without a live catalog, so only the rule itself is within it.
  if (outer.kind === "readOnly") return inner.kind === "readOnly";
  return inner.kind === "selected" && inner.names.every((name) => outer.names.includes(name));
}

/** The scope a read / read-write level stands for, where names narrow it. */
export function toolScopeOf(
  access: ResourceAccessLevel,
  names?: readonly string[] | null,
): ToolScope {
  if (names) return { kind: "selected", names: [...names] };
  return access === "read" ? readOnlyTools : allTools;
}

/** How much of a device's apps or files agents reach. `selected` is only what the person picked. */
export const DeviceReachRuleSchema = z.enum(["allow", "ask", "selected", "refuse"]);
export type DeviceReachRule = z.infer<typeof DeviceReachRuleSchema>;

/**
 * A device's own rules. `preset` answers for everything on it that has no rule of its own; `apps`
 * and `files` are present only where the person chose differently from it.
 */
export const DeviceRulesSchema = z.strictObject({
  preset: z.enum(["allow", "ask"]),
  apps: DeviceReachRuleSchema.optional(),
  files: DeviceReachRuleSchema.optional(),
});
export type DeviceRules = z.infer<typeof DeviceRulesSchema>;

/** A device as every rule on it reads it. Off is No access: it wins, and the rules are kept. */
export interface RuledDevice {
  readonly off: boolean;
  readonly rules: DeviceRules;
}

export function deviceReachRule(device: RuledDevice, part: "apps" | "files"): DeviceReachRule {
  return device.off ? "refuse" : (device.rules[part] ?? device.rules.preset);
}

/**
 * What kind of thing on a device a rule is about:
 * - `plugin`: a plugin that comes with the device, such as Calendar. It follows the preset.
 * - `app`: a desktop app, under the device's rule for apps.
 * - `shared-input`: an app or a whole screen that is worked with the person's own pointer or
 *   display (Windows, Linux, a phone's screen). A device's rule never allows one by itself; only
 *   a rule of its own does.
 */
export type DeviceThingKind = "plugin" | "app" | "shared-input";

/** The answer for one thing on a device: its own rule, else the device's. */
export function deviceThingDecision(
  device: RuledDevice,
  kind: DeviceThingKind,
  own: AccessDecision | null,
): AccessDecision {
  if (device.off) return "refuse";
  if (kind === "plugin") return own ?? device.rules.preset;
  const apps = deviceReachRule(device, "apps");
  if (apps === "refuse") return "refuse";
  if (own) return own;
  if (apps === "selected") return "refuse";
  return kind === "shared-input" ? "ask" : apps;
}

/** A plugin supplies defaults to its user accounts. Refusing the plugin stops all of them. */
export function pluginAccountRule(
  plugin: AccessRule,
  own: { readonly decision: AccessDecision | null; readonly tools?: ToolScope } | undefined,
  askUnlisted: boolean,
): AccessRule {
  return {
    decision:
      plugin.decision === "refuse"
        ? "refuse"
        : (own?.decision ?? (askUnlisted ? "ask" : plugin.decision)),
    tools: own?.tools ?? plugin.tools,
  };
}

/** Why, in the order it is decided. The first two are the agent's own limits, never the person's. */
export type AccessReason = "not-given" | "agent-tools" | "rule" | "tools";

/**
 * May this caller use this thing, or this tool of it?
 *
 * What a connected agent was not given is refused before the person's rule is read, so nobody is
 * ever asked about it. `given` is every tool for the person's own tasks. Without a `tool`, the
 * thing as a whole is judged.
 */
export function decideAccess(input: {
  readonly given: ToolScope | null;
  readonly rule: AccessRule;
  readonly tool?: RuledTool;
}): { readonly answer: AccessDecision; readonly because: AccessReason } {
  const { given, rule, tool } = input;
  if (given === null) return { answer: "refuse", because: "not-given" };
  if (tool && !coversTool(given, tool)) return { answer: "refuse", because: "agent-tools" };
  if (rule.decision === "refuse") return { answer: "refuse", because: "rule" };
  if (tool && !coversTool(rule.tools, tool)) return { answer: "refuse", because: "tools" };
  return { answer: rule.decision, because: "rule" };
}

const decisionOrder: readonly AccessDecision[] = ["refuse", "ask", "allow"];
/** Whether `next` lets an agent do, or ask to do, anything `stored` does not. */
export function accessRuleWidens(stored: AccessRule, next: AccessRule): boolean {
  if (next.decision === "refuse") return false;
  return (
    decisionOrder.indexOf(next.decision) > decisionOrder.indexOf(stored.decision) ||
    !toolScopeWithin(next.tools, stored.tools)
  );
}

/** A local installation can override Ask, but never an off device or a refused plugin.
 * Check both scopes separately: named tools can become writes in a later version. */
export function decidePluginAccess(input: {
  readonly device: RuledDevice;
  readonly plugin: AccessRule;
  readonly own: { readonly decision: AccessDecision | null; readonly tools: ToolScope };
  readonly given: ToolScope | null;
  readonly tool?: RuledTool;
  readonly unattended?: boolean;
}): ReturnType<typeof decideAccess> {
  const { device, plugin, own, tool } = input;
  const decision =
    device.off || plugin.decision === "refuse"
      ? "refuse"
      : (own.decision ?? (device.rules.preset === "ask" ? "ask" : plugin.decision));
  const result = decideAccess({ ...input, rule: { decision, tools: plugin.tools } });
  if (result.answer === "refuse") return result;
  if (tool && !coversTool(own.tools, tool)) return { answer: "refuse", because: "tools" };
  return input.unattended && result.answer === "ask"
    ? { answer: "refuse", because: "rule" }
    : result;
}
