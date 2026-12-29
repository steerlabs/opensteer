import {
  AccessDecisionSchema,
  AgentConnectionIdSchema,
  BrowserProfileIdSchema,
  ComputerAppIdentityViewSchema,
  DesktopAppIdentitySchema,
  DeviceFeatureSchema,
  DeviceIdSchema,
  DevicePermissionStateSchema,
  DeviceReachRuleSchema,
  PluginAccountIdSchema,
  PluginIconRefSchema,
  PluginIdSchema,
  PortableDesktopAppIdentityViewSchema,
  ToolScopeSchema,
  ToolScopeViewSchema,
  agentGrantAccess,
  coversTool,
  desktopAppKey,
  type AgentGrant,
  type AgentGrantTarget,
  type ToolScope,
  type DesktopAppIdentity,
  type ThreadAccessMode,
} from "@opensteer/core";
import { z } from "zod";
import { MachineAccessShareSchema, machineAccessMaxShares } from "./shell.js";

/**
 * What the person lets agents use: one read (`access.get`) and one write (`access.set`), for
 * every plugin and every device with what belongs to it. Settings, "Always allow" on a request and
 * agents all end in the same change, so there is one answer to what is allowed.
 */

/** What each choice is called, wherever the person makes it or is asked about it. */
export const accessNames = {
  device: { allow: "Full access", ask: "Ask first", none: "No access" },
  rule: { allow: "Allow", ask: "Ask first", refuse: "Don’t allow" },
  apps: {
    allow: "Allow all apps",
    ask: "Ask first",
    selected: "Specific apps",
    refuse: "Don’t allow",
  },
  files: {
    allow: "All files and commands",
    ask: "Ask first",
    selected: "Specific folders",
    refuse: "Don’t allow",
  },
} as const;

/** The same action the computer checks before it lets an agent click, type or tap. */
export const actTool = { name: "act", readOnly: false } as const;

export const toolLimitWords = {
  selected: "only these of its tools: ",
  none: "none of its tools",
} as const;

const apps =
  "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.";
const screen = "sees the whole screen and taps as you, in every app.";
export const controlWords = {
  readOnly: ", only to look at",
  apps,
  screen: `It ${screen}`,
  everything: `${apps} On a phone, it ${screen}`,
} as const;

export function gainsControl(before: AgentGrant, after: AgentGrant, target: AgentGrantTarget) {
  return (
    target.kind === "device-thing" &&
    (!!target.app || target.thing === "screen") &&
    agentGrantAccess(after, target, actTool) === "read-write" &&
    agentGrantAccess(before, target, actTool) !== "read-write"
  );
}

export function controlWarning(
  target: { kind: string; thing?: string; app?: DesktopAppIdentity | undefined },
  tools: readonly ToolScope[] = [],
) {
  if (!tools.every((scope) => coversTool(scope, actTool))) return null;
  const kind = target.kind === "device-thing" ? (target.app ? "app" : target.thing) : target.kind;
  if (kind === "screen") return controlWords.screen;
  if (kind === "app" || kind === "apps" || kind === "device-apps") return controlWords.apps;
  return null;
}

/** How much a task may do without asking. */
export const taskModeNames: Readonly<Record<ThreadAccessMode, string>> = {
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

/** Where a plugin works: on a computer, through a linked account, or neither (the plugin itself). */
export const PluginSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("device"), deviceId: DeviceIdSchema }),
  z.strictObject({ kind: z.literal("account"), accountId: PluginAccountIdSchema }),
  z.strictObject({ kind: z.literal("plugin") }),
]);
export type PluginSource = z.infer<typeof PluginSourceSchema>;
const PluginSourceViewSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("device"), deviceId: DeviceIdSchema }),
  z.object({ kind: z.literal("account"), accountId: PluginAccountIdSchema }),
  z.object({ kind: z.literal("plugin") }),
]);

const deviceId = DeviceIdSchema;
/** The one thing a rule is about. */
export const AccessTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("device"), deviceId }),
  z.strictObject({ kind: z.literal("apps"), deviceId }),
  z.strictObject({ kind: z.literal("files"), deviceId }),
  z.strictObject({ kind: z.literal("app"), deviceId, app: DesktopAppIdentitySchema }),
  /** What a phone has of its own: its screen and, on an iPhone, its photos, calendar and the rest. */
  z.strictObject({ kind: DeviceFeatureSchema, deviceId }),
  z.strictObject({
    kind: z.literal("plugin"),
    pluginId: PluginIdSchema,
    source: PluginSourceSchema,
  }),
]);
export type AccessTarget = z.infer<typeof AccessTargetSchema>;

/** One string per thing, the same for the same thing however it was spelled. */
export function accessTargetKey(target: AccessTarget): string {
  switch (target.kind) {
    case "app":
      return JSON.stringify(["app", target.deviceId, desktopAppKey(target.app)]);
    case "plugin": {
      const { source } = target;
      const where =
        source.kind === "device"
          ? source.deviceId
          : source.kind === "account"
            ? source.accountId
            : null;
      return JSON.stringify(["plugin", target.pluginId, source.kind, where]);
    }
    default:
      return JSON.stringify([target.kind, target.deviceId]);
  }
}

/** Omitted keeps the decision and changes only the tools. */
const rule = AccessDecisionSchema.nullable().optional();
/** Omitted keeps the saved tools. */
const tools = ToolScopeSchema.optional();
/**
 * What to save about it. `null` follows what is above: the device for what belongs to it, and the
 * plugin for one of its computers or accounts.
 */
export const AccessChangeSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("device"),
    deviceId,
    /** `none` is No access: agents can't use the device or ask to, and every choice is kept. */
    access: z.enum(["allow", "ask", "none"]),
    /** Clears every choice under it, so the whole device follows `access`. */
    reset: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal("apps"), deviceId, rule: DeviceReachRuleSchema.nullable() }),
  z.strictObject({
    kind: z.literal("files"),
    deviceId,
    rule: DeviceReachRuleSchema.nullable(),
    /** The folders `selected` is about. Omitted keeps the saved ones. */
    folders: z.array(MachineAccessShareSchema).max(machineAccessMaxShares).optional(),
    /** Whether tasks run on this device while all its files are allowed. Omitted keeps it. */
    runTasks: z.boolean().optional(),
  }),
  z.strictObject({
    kind: z.literal("app"),
    deviceId,
    app: DesktopAppIdentitySchema,
    rule: AccessDecisionSchema.nullable(),
  }),
  z.strictObject({ kind: DeviceFeatureSchema, deviceId, rule, tools }),
  z.strictObject({
    kind: z.literal("plugin"),
    pluginId: PluginIdSchema,
    source: PluginSourceSchema,
    rule,
    tools,
  }),
]);
export type AccessChange = z.infer<typeof AccessChangeSchema>;

export function accessChangeTarget(change: AccessChange): AccessTarget {
  switch (change.kind) {
    case "app":
      return { kind: "app", deviceId: change.deviceId, app: change.app };
    case "plugin":
      return { kind: "plugin", pluginId: change.pluginId, source: change.source };
    default:
      return { kind: change.kind, deviceId: change.deviceId };
  }
}

const revision = z.string().min(1).max(128);
export const AccessSetCommandSchema = z.strictObject({
  type: z.literal("access.set"),
  idempotencyKey: z.string().trim().min(1).max(255),
  change: AccessChangeSchema,
  /**
   * The revision a read gave the device or plugin. A change made since refuses this one instead of
   * writing over it. A single decision may be sent without it.
   */
  expectedRevision: revision.optional(),
});
export type AccessSetCommand = z.infer<typeof AccessSetCommandSchema>;

/* What a client reads. Loose objects: a newer Home may say more. */

/** Who, besides the person's own tasks, can use a thing now or when it is allowed. */
const agentsView = z
  .array(
    z.object({ connectionId: AgentConnectionIdSchema, name: z.string(), everything: z.boolean() }),
  )
  .max(200);

const decisionView = z.object({
  /** What holds now, whatever it comes from. */
  decision: AccessDecisionSchema,
  /** The thing's own rule, or null while it follows what is above. */
  own: AccessDecisionSchema.nullable(),
});
/** Every tool a rule can name. */
const toolsView = z
  .array(z.object({ name: z.string(), title: z.string(), readOnly: z.boolean() }))
  .max(1_000);

export const AccessDeviceFeatureViewSchema = decisionView.extend({
  kind: DeviceFeatureSchema,
  /** Which of `offers` the rule covers. */
  tools: ToolScopeViewSchema,
  /** What agents can do with it. */
  offers: toolsView,
  /**
   * What the phone's own system allows, as the phone last said it. Null for the screen, which no
   * system switch governs, and for what this phone has not said it can serve.
   */
  system: DevicePermissionStateSchema.nullable(),
});
export type AccessDeviceFeatureView = z.infer<typeof AccessDeviceFeatureViewSchema>;

/** The person's one choice for a device: Full access, Ask first or No access. */
export const DeviceChoiceSchema = z.enum(["allow", "ask", "none"]);
export type DeviceChoice = z.infer<typeof DeviceChoiceSchema>;

export const AccessDeviceViewSchema = z.object({
  deviceId,
  name: z.string(),
  platform: z.string(),
  main: z.boolean(),
  revision,
  access: DeviceChoiceSchema,
  /** How many choices differ from `access`; what Reset clears. */
  changed: z.number().int().nonnegative(),
  /** Null where the device has no apps to control. */
  apps: z
    .object({
      rule: DeviceReachRuleSchema,
      own: DeviceReachRuleSchema.nullable(),
      /** False where an app shares the person's own pointer, so each one is asked about. */
      canAllowAll: z.boolean(),
      /** Only the apps with a rule of their own. */
      set: z
        .array(
          z.object({
            app: z.union([PortableDesktopAppIdentityViewSchema, ComputerAppIdentityViewSchema]),
            rule: AccessDecisionSchema,
          }),
        )
        .max(1_000),
    })
    .nullable(),
  files: z
    .object({
      rule: DeviceReachRuleSchema,
      own: DeviceReachRuleSchema.nullable(),
      /** The main computer runs tasks, so its files and commands are always on. */
      alwaysOn: z.boolean(),
      folders: z.array(z.object(MachineAccessShareSchema.shape)).max(machineAccessMaxShares),
      runTasks: z.boolean(),
    })
    .nullable(),
  /** What a phone has of its own, in the order it is shown. Empty on a computer. */
  features: z.array(AccessDeviceFeatureViewSchema).max(32),
  agents: agentsView,
});
export type AccessDeviceView = z.infer<typeof AccessDeviceViewSchema>;

/** The rule of a plugin at one place it works: each computer, each account, or the plugin itself. */
export const AccessPluginSourceViewSchema = decisionView.extend({
  source: PluginSourceViewSchema,
  name: z.string(),
  /** The person's choice for the computer it is on: `none` refuses it. Null for an account. */
  device: DeviceChoiceSchema.nullable(),
  /** Which of `offers` the rule covers. */
  tools: ToolScopeViewSchema,
  /**
   * What agents can do with it there: a computer has the tools of the version it is on. Null while
   * they can't be listed.
   */
  offers: toolsView.nullable(),
  agents: agentsView,
});
export type AccessPluginSourceView = z.infer<typeof AccessPluginSourceViewSchema>;

export const AccessPluginViewSchema = z.object({
  pluginId: PluginIdSchema,
  name: z.string(),
  iconRef: PluginIconRefSchema.nullable(),
  /** The mark it wears where it has no image of its own (`pluginMark`). */
  mark: z.string(),
  revision,
  /** The tools chosen for the whole plugin: every computer it is on stays within them. */
  limit: ToolScopeViewSchema,
  sources: z.array(AccessPluginSourceViewSchema).max(200),
  /**
   * What every place offers, by name. One only reads where it only reads at each. Null while its
   * tools can't be listed, as before an account is linked.
   */
  tools: toolsView.nullable(),
});
export type AccessPluginView = z.infer<typeof AccessPluginViewSchema>;

/**
 * Who, besides the person's own tasks, can reach each browser and device now, as the Home holds
 * their access: what a list says of a thing, never worked out from a grant. Whoever the person
 * stopped is not in it, and neither is anyone a device's own rule keeps out.
 */
const reached = {
  /** The person's own tasks may use it. */
  tasks: z.boolean(),
  agents: agentsView,
};
export const AccessReachViewSchema = z.object({
  /** The Home records ownership when it creates a local browser during consent. */
  localBrowserConsent: z.literal(true).optional(),
  browserOnUpdate: z.literal(true).optional(),
  /** Everything and a whole computer leave out browsers made for other agents. */
  separateAgentBrowsers: z.literal(true).optional(),
  browsers: z
    .array(
      z.object({
        profileId: BrowserProfileIdSchema,
        ...reached,
        withoutAsking: z.array(AgentConnectionIdSchema).max(200).optional(),
      }),
    )
    .max(1_000),
  devices: z.array(z.object({ deviceId, ...reached })).max(200),
});
export type AccessReachView = z.infer<typeof AccessReachViewSchema>;

export const AccessViewSchema = z.object({
  devices: z.array(AccessDeviceViewSchema).max(200),
  plugins: z.array(AccessPluginViewSchema).max(500),
  /** The person's alone: absent for every agent, and from a Home older than this. */
  reach: AccessReachViewSchema.optional(),
});
export type AccessView = z.infer<typeof AccessViewSchema>;

export const AccessSetResultSchema = z.object({
  type: z.literal("access.set"),
  /** `conflict`: it changed since it was read, and nothing was saved. */
  outcome: z.enum(["saved", "conflict"]),
  /** What holds for the thing now; null after a conflict. */
  decision: z.enum(["allow", "ask", "selected", "refuse"]).nullable(),
  revision: revision.nullable(),
});
export type AccessSetResult = z.infer<typeof AccessSetResultSchema>;

/**
 * The person's own setting that refused a call: a tool failure's `error.access`. A limit of the
 * agent's own is never named here, as that call reads exactly as something that isn't there.
 */
export const AccessRefusalSchema = z.object({
  target: AccessTargetSchema,
  /** The setting is Don't allow, or its tools leave this one out. */
  because: z.enum(["rule", "tools"]),
  tool: z.string().min(1).max(200).optional(),
  /** A path outside the folders the person picked. */
  folder: z.literal(true).optional(),
});
export type AccessRefusal = z.infer<typeof AccessRefusalSchema>;
