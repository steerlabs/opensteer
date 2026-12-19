import {
  AccessDecisionSchema,
  AgentConnectionIdSchema,
  AgentGrantPluginTargetViewSchema,
  ComputerAppIdentityViewSchema,
  DesktopAppIdentitySchema,
  DeviceIdSchema,
  DeviceReachRuleSchema,
  PluginAccountIdSchema,
  PortableDesktopAppIdentityViewSchema,
  ToolScopeSchema,
  ToolScopeViewSchema,
  desktopAppKey,
} from "@opensteer/core";
import { z } from "zod";
import { MachineAccessShareSchema, machineAccessMaxShares } from "./shell.js";

/**
 * What the person lets agents use: one read (`access.get`) and one write (`access.set`), for
 * every device, app, folder and plugin. Settings, "Always allow" on a request, agents and older
 * clients' commands all end in the same change, so there is one answer to what is allowed.
 */

/** A plugin that comes with a device is named by its catalog ID, an installed one by its own. */
const pluginId = z.string().min(1).max(200);

/** Where a plugin works: on a device, through a linked account, or neither (the plugin itself). */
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

/** The one thing a rule is about. */
export const AccessTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("device"), deviceId: DeviceIdSchema }),
  z.strictObject({ kind: z.literal("apps"), deviceId: DeviceIdSchema }),
  z.strictObject({ kind: z.literal("files"), deviceId: DeviceIdSchema }),
  z.strictObject({
    kind: z.literal("app"),
    deviceId: DeviceIdSchema,
    app: DesktopAppIdentitySchema,
  }),
  /** A phone's whole screen. */
  z.strictObject({ kind: z.literal("screen"), deviceId: DeviceIdSchema }),
  z.strictObject({ kind: z.literal("plugin"), pluginId, source: PluginSourceSchema }),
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

const deviceId = DeviceIdSchema;
/**
 * What to save about it. `null` follows what is above: the device for an app, its files or a
 * plugin on it, and the plugin for one of its accounts.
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
  z.strictObject({ kind: z.literal("screen"), deviceId, rule: AccessDecisionSchema.nullable() }),
  z.strictObject({
    kind: z.literal("plugin"),
    pluginId,
    source: PluginSourceSchema,
    /** Omitted keeps the decision and changes only the tools. */
    rule: AccessDecisionSchema.nullable().optional(),
    /** Omitted keeps the saved tools. */
    tools: ToolScopeSchema.optional(),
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
   * The revision `access.get` gave the device or plugin. A change made since refuses this one
   * instead of writing over it. A single decision may be sent without it.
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

/** Allowed, but the person has something to do first. */
const needsView = z
  .object({
    title: z.string(),
    detail: z.string().nullable(),
    /** Only a released Home still sends it. */
    kind: z.enum(["permission", "update"]).optional(),
  })
  .nullable();

export const AccessDeviceViewSchema = z.object({
  deviceId: DeviceIdSchema,
  name: z.string(),
  platform: z.string(),
  main: z.boolean(),
  revision,
  access: z.enum(["allow", "ask", "none"]),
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
  screen: decisionView.nullable(),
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
  /** The plugins that come with it, by plugin ID. */
  plugins: z.array(pluginId).max(100),
  /** Null from this Home, and read only by released apps: a device's own facts say what it needs. */
  needs: needsView,
  agents: agentsView,
});
export type AccessDeviceView = z.infer<typeof AccessDeviceViewSchema>;

export const AccessPluginSourceViewSchema = decisionView.extend({
  source: PluginSourceViewSchema,
  name: z.string(),
  /** What a connected agent's grant names to be given it; null where it can't be given. */
  grantTarget: AgentGrantPluginTargetViewSchema.nullable(),
  tools: ToolScopeViewSchema,
  /**
   * Allowed, but the person has something to do first. What macOS keeps off isn't said here: it is
   * one of the device's own facts.
   */
  needs: needsView,
  agents: agentsView,
});
export type AccessPluginSourceView = z.infer<typeof AccessPluginSourceViewSchema>;

export const AccessPluginViewSchema = z.object({
  pluginId,
  name: z.string(),
  icon: z.string().nullable(),
  /** It came with a device, rather than being installed. */
  fromDevice: z.boolean(),
  revision,
  sources: z.array(AccessPluginSourceViewSchema).max(200),
  /** Null while its tools can't be listed, as before an account is linked. */
  tools: z
    .array(z.object({ name: z.string(), title: z.string(), readOnly: z.boolean() }))
    .max(1_000)
    .nullable(),
});
export type AccessPluginView = z.infer<typeof AccessPluginViewSchema>;

export const AccessViewSchema = z.object({
  devices: z.array(AccessDeviceViewSchema).max(200),
  /** Up to 500 installed, and those that come with devices. */
  plugins: z.array(AccessPluginViewSchema).max(600),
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
