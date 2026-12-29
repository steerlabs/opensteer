import { z } from "zod";
import {
  ComputerAppIdentityViewSchema,
  DesktopAppIdentitySchema,
  desktopAppSigner,
  PortableDesktopAppIdentityViewSchema,
} from "./computer-app.js";
import {
  sameGrantedApp,
  DeviceThingSchema,
  deviceThingKey,
  type DeviceThing,
} from "./device-thing.js";
import { DeviceIdSchema } from "./devices.js";
import { BrowserProfileIdSchema } from "./ids.js";
import { ThreadAccessModeSchema, threadAccessModeAtMost, type ThreadAccessMode } from "./models.js";
import { toolScopeMaxNames } from "./access-rule.js";
import { intersectResourceAccess, type ResourceAccessLevel } from "./resource-access.js";

export const agentGrantMaxResources = 64;

/** Who may act through a plugin grant; the tagged kind is the identity boundary. */
export const AgentGrantPluginTargetSchema = z.strictObject({
  kind: z.literal("installed"),
  pluginId: z.string().min(1).max(200),
  deviceId: DeviceIdSchema.optional(),
});
export type AgentGrantPluginTarget = z.infer<typeof AgentGrantPluginTargetSchema>;
export const AgentGrantAppIdentitySchema = DesktopAppIdentitySchema;
export type AgentGrantAppIdentity = z.infer<typeof AgentGrantAppIdentitySchema>;

/** The saved AccountId in the plugin SDK. Validate before persisting a grant or edit. */
export const PluginAccountIdSchema = z.string().startsWith("acc_").min(5).max(240);

/** Omission includes future links. An explicit list only includes those saved user accounts.
 * Accounts bound to the app itself are part of the app, not a caller's selectable links. */
const accountAccessRow = {
  accountId: PluginAccountIdSchema,
  access: z.enum(["read", "read-write"]),
  /** Only these tools, within `access`. Omitted is every tool `access` allows, later ones too. */
  tools: z
    .array(z.string().min(1).max(255))
    .max(toolScopeMaxNames)
    .transform((names) => [...new Set(names)].sort())
    .optional(),
};

/** Whether the tools `held` names, now or later, include all that `wanted` names. */
function toolNamesCover(
  held: readonly string[] | undefined,
  wanted: readonly string[] | undefined,
): boolean {
  return !held || (wanted !== undefined && wanted.every((name) => held.includes(name)));
}
/** The tools both lists name; a list that is not there names every tool. */
export function intersectToolNames(left: string[] | undefined, right: string[] | undefined) {
  if (!left) return right;
  return right ? left.filter((name) => right.includes(name)) : left;
}
const withTools = (tools: string[] | undefined) => (tools ? { tools } : {});

function pluginAccountAccessSchema(kind: "input" | "view") {
  return z
    .array(kind === "input" ? z.strictObject(accountAccessRow) : z.object(accountAccessRow))
    .max(100)
    .refine(
      (rows) => new Set(rows.map((r) => r.accountId)).size === rows.length,
      "Choose a single access level for each account",
    )
    .transform((rows) =>
      [...rows].sort((a, b) =>
        a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
      ),
    );
}

export const PluginAccountAccessSchema = pluginAccountAccessSchema("input");
export const PluginAccountAccessViewSchema = pluginAccountAccessSchema("view");
export type PluginAccountAccess = z.infer<typeof PluginAccountAccessSchema>;

export function accountAccessCovers(
  held: PluginAccountAccess | undefined,
  requested: PluginAccountAccess | undefined,
) {
  if (!held) return true;
  return (
    requested !== undefined &&
    requested.every((row) =>
      held.some(
        (item) =>
          item.accountId === row.accountId &&
          (item.access === "read-write" || row.access === "read") &&
          toolNamesCover(item.tools, row.tools),
      ),
    )
  );
}

/** The narrowest grant for each account present on both sides, never a union of agent privileges. */
export function intersectAccountAccess(
  left: PluginAccountAccess | undefined,
  right: PluginAccountAccess | undefined,
): PluginAccountAccess | undefined {
  if (!left) return right;
  if (!right) return left;
  return left.flatMap((row) => {
    const match = right.find((item) => item.accountId === row.accountId);
    if (!match) return [];
    return [
      {
        accountId: row.accountId,
        access: intersectResourceAccess(row.access, match.access)!,
        ...withTools(intersectToolNames(row.tools, match.tools)),
      },
    ];
  });
}

export const AgentGrantResourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("browser-profile"), profileId: BrowserProfileIdSchema }),
  z
    .strictObject({
      kind: z.literal("device-thing"),
      deviceId: DeviceIdSchema,
      thing: DeviceThingSchema,
      app: AgentGrantAppIdentitySchema.optional(),
      access: z.enum(["read", "read-write"]),
      tools: accountAccessRow.tools,
    })
    .refine(validThing, "App grants must pin the matching identity"),
  z.strictObject({
    kind: z.literal("plugin"),
    target: AgentGrantPluginTargetSchema,
    accounts: PluginAccountAccessSchema.optional(),
    access: z.enum(["read", "read-write"]),
    /** Only these tools, within `access`; each account's own list narrows it further. */
    tools: accountAccessRow.tools,
  }),
  /**
   * Everything on one of the person's devices (`agentGrantCoveringKinds`). On a computer: the
   * browser profiles whose home it is, its Guest browser, every app the person allows there (now
   * or later), the plugins it runs, and a shell to it under the same mode rule as any shell. On a
   * phone: its screen and what the person shares from it. Each still needs the device's switch
   * and what the person chose for it there.
   */
  z.strictObject({ kind: z.literal("device"), deviceId: DeviceIdSchema }),
  /**
   * Every desktop app the person allows on one computer, now or later — a Mac app, or a Windows or Linux
   * app on those computers; on a phone it holds nothing.
   */
  z.strictObject({ kind: z.literal("device-apps"), deviceId: DeviceIdSchema }),
  /** The Guest browser on one computer. */
  z.strictObject({ kind: z.literal("guest-browser"), deviceId: DeviceIdSchema }),
]);
export type AgentGrantResource = z.infer<typeof AgentGrantResourceSchema>;

/**
 * The kinds that cover narrower things on one device instead of naming one. What they cover is
 * decided only by `agentGrantAccess` and by the Home's reading of a connection's standing
 * (`readConnectionStanding`), which adds what a device covers of the things whose device is a
 * fact it alone knows (a profile's home, the computer a plugin runs on).
 */
export const agentGrantCoveringKinds = ["device", "device-apps", "guest-browser"] as const;
export type AgentGrantCoveringResource = Extract<
  AgentGrantResource,
  { kind: (typeof agentGrantCoveringKinds)[number] }
>;
export function isAgentGrantCoveringResource(
  resource: AgentGrantResource,
): resource is AgentGrantCoveringResource {
  return (agentGrantCoveringKinds as readonly string[]).includes(resource.kind);
}

/**
 * Devices whose files and commands it may use, as far as the person allows them there. Its own
 * list, beside what `resources` names: an app or a Home that doesn't know it grants nothing by it.
 */
const grantedFiles = z
  .array(DeviceIdSchema)
  .max(agentGrantMaxResources)
  .transform((ids) => [...new Set(ids)].sort())
  .optional();

const AgentGrantInputSchema = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("everything") }),
  z.strictObject({
    scope: z.literal("selected"),
    tasks: z.boolean(),
    resources: z.array(AgentGrantResourceSchema).max(agentGrantMaxResources),
    files: grantedFiles,
  }),
]);

/** Only on a grant as held. Never part of a stored or transmitted grant. */
export const excludedBrowsers = Symbol("excludedBrowsers");
export type AgentGrant =
  | { readonly scope: "everything"; readonly [excludedBrowsers]?: ReadonlySet<string> }
  | {
      readonly scope: "selected";
      readonly tasks: boolean;
      readonly resources: readonly AgentGrantResource[];
      readonly files?: readonly string[] | undefined;
    };
/** One validated value: resources deduplicated by identity and sorted. */
export const AgentGrantSchema: z.ZodType<AgentGrant, unknown> =
  AgentGrantInputSchema.transform(canonicalAgentGrant);
export const AgentGrantPluginTargetViewSchema = z.object(AgentGrantPluginTargetSchema.shape);
export const AgentGrantAppIdentityViewSchema = z.union([
  ComputerAppIdentityViewSchema,
  PortableDesktopAppIdentityViewSchema,
]);
function validThing(row: { thing: DeviceThing; app?: AgentGrantAppIdentity | undefined }) {
  return row.app ? deviceThingKey(row.app) === row.thing : !row.thing.startsWith("app:");
}
const [
  browserProfileGrant,
  appGrant,
  pluginGrant,
  deviceGrant,
  deviceAppsGrant,
  guestBrowserGrant,
] = AgentGrantResourceSchema.options;
const AgentGrantResourceViewSchema = z.discriminatedUnion("kind", [
  z.object(browserProfileGrant.shape),
  z
    .object({ ...appGrant.shape, app: AgentGrantAppIdentityViewSchema.optional() })
    .refine(validThing),
  z.object({
    ...pluginGrant.shape,
    target: AgentGrantPluginTargetViewSchema,
    accounts: PluginAccountAccessViewSchema.optional(),
  }),
  z.object(deviceGrant.shape),
  z.object(deviceAppsGrant.shape),
  z.object(guestBrowserGrant.shape),
]);
const [everythingGrant, selectedGrant] = AgentGrantInputSchema.options;
export const AgentGrantViewSchema: z.ZodType<AgentGrant, unknown> = z
  .discriminatedUnion("scope", [
    z.object(everythingGrant.shape),
    z.object({
      ...selectedGrant.shape,
      resources: z.array(AgentGrantResourceViewSchema).max(agentGrantMaxResources),
    }),
  ])
  .transform(canonicalAgentGrant);

export const everythingAgentGrant: AgentGrant = Object.freeze({ scope: "everything" });

export function agentGrantResourceKey(resource: AgentGrantResource): string {
  switch (resource.kind) {
    case "browser-profile":
      return `browser-profile:${resource.profileId}`;
    case "device-thing":
      return JSON.stringify([
        resource.kind,
        resource.deviceId,
        resource.thing,
        resource.app ? desktopAppSigner(resource.app) : null,
      ]);
    case "plugin":
      return `plugin:${agentGrantPluginTargetKey(resource.target)}`;
    case "device":
    case "device-apps":
    case "guest-browser":
      return `${resource.kind}:${resource.deviceId}`;
  }
}
export function agentGrantPluginTargetKey(target: AgentGrantPluginTarget): string {
  return JSON.stringify([target.kind, target.pluginId, target.deviceId]);
}

/** A plugin's aggregate access cannot exceed its most permissive saved account. */
export function scopedPluginGrant(
  target: AgentGrantPluginTarget,
  access: "read" | "read-write",
  accounts?: PluginAccountAccess,
  tools?: string[],
): Extract<AgentGrantResource, { kind: "plugin" }> {
  if (!accounts) return { kind: "plugin", target, access, ...withTools(tools) };
  const scoped =
    access === "read" ? accounts.map((row) => ({ ...row, access: "read" as const })) : accounts;
  return {
    kind: "plugin",
    target,
    accounts: scoped,
    access: scoped.some((row) => row.access === "read-write") ? "read-write" : "read",
    ...withTools(tools),
  };
}

function canonicalAgentGrant(
  grant: z.output<typeof AgentGrantInputSchema>,
  context: z.RefinementCtx,
): AgentGrant {
  if (grant.scope === "everything") return { scope: "everything" };
  const byKey = new Map<string, AgentGrantResource>();
  for (const item of grant.resources) {
    const resource =
      item.kind === "plugin"
        ? scopedPluginGrant(item.target, item.access, item.accounts, item.tools)
        : item;
    if (
      resource.kind === "plugin" &&
      resource.accounts &&
      (resource.target.kind !== "installed" || !resource.accounts.length)
    ) {
      context.addIssue({
        code: "custom",
        message: "Choose linked accounts within the installed plugin's access level",
        path: ["resources"],
      });
      continue;
    }
    const key = agentGrantResourceKey(resource);
    const held = byKey.get(key);
    // Two different statements about one resource are refused, never merged.
    if (held && JSON.stringify(held) !== JSON.stringify(resource))
      context.addIssue({
        code: "custom",
        message: `The grant names ${key} twice with different terms`,
        path: ["resources"],
      });
    else if (!held) byKey.set(key, resource);
  }
  return {
    scope: "selected",
    tasks: grant.tasks,
    resources: [...byKey.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, resource]) => resource),
    // An explicit empty list clears a previous selection. Older editors omit the field.
    ...(grant.files ? { files: grant.files } : {}),
  };
}

/** A concrete thing an effect touches, as the Home resolved it at use time. */
export type AgentGrantTarget =
  | { readonly kind: "browser-profile"; readonly profileId: string }
  | {
      readonly kind: "device-thing";
      readonly deviceId: string;
      readonly thing: DeviceThing;
      readonly app?: AgentGrantAppIdentity | undefined;
    }
  | { readonly kind: "plugin"; readonly target: AgentGrantPluginTarget }
  /** The Guest browser on one computer: a `guest-browser` or `device` resource grants it. */
  | { readonly kind: "guest-browser"; readonly deviceId: string }
  /**
   * A shell to one device: only a `device` resource or its files grant it, and never on the computer that
   * hosts the Home (the Home holds that one as what it covers, `grantAsHeld`); the caller applies
   * its mode rule.
   */
  | { readonly kind: "shell"; readonly deviceId: string }
  /** Remote Device files, forwarding and mini-apps: no selected resource grants them. */
  | { readonly kind: "device" };

/** Resolve identity before checking tools. An excluded tool must never fall through
 * to a wider grant. Device resources cover only the things of that device. */
export function grantedResource(grant: AgentGrant, target: AgentGrantTarget) {
  if (grant.scope === "everything") return;
  const rows = grant.resources;
  const deviceId =
    target.kind === "plugin"
      ? target.target.deviceId
      : "deviceId" in target
        ? target.deviceId
        : undefined;
  switch (target.kind) {
    case "plugin": {
      const named =
        pluginGrantResource(grant, target.target) ??
        (deviceId &&
          pluginGrantResource(grant, { kind: "installed", pluginId: target.target.pluginId }));
      if (named) return named;
      break;
    }
    case "device-thing": {
      if (!validThing(target)) return;
      const named = rows.find(
        (r) =>
          r.kind === "device-thing" &&
          r.deviceId === deviceId &&
          r.thing === target.thing &&
          sameGrantedApp(r.app ?? null, target.app ?? null),
      );
      if (named) return named;
      if (target.app) {
        const apps = rows.find((r) => r.kind === "device-apps" && r.deviceId === deviceId);
        if (apps) return apps;
      }
      break;
    }
    case "browser-profile":
      return rows.find((r) => r.kind === "browser-profile" && r.profileId === target.profileId);
    case "guest-browser":
      return rows.find(
        (r) => (r.kind === "guest-browser" || r.kind === "device") && r.deviceId === deviceId,
      );
    case "device":
      return;
  }
  return rows.find((r) => r.kind === "device" && r.deviceId === deviceId);
}

/** An entry with no tool gives nothing: it takes its thing out of something broader. */
export function givesNothing(resource: {
  readonly kind?: string;
  readonly tools?: readonly string[] | undefined;
}): boolean {
  return resource.tools?.length === 0;
}

/**
 * What a selected grant gives by name. Whatever lists or names what an agent has reads this, so a
 * thing only taken out reads as one it was never given.
 */
export function givenResources(grant: AgentGrant): readonly AgentGrantResource[] {
  return grant.scope === "everything"
    ? []
    : grant.resources.filter((resource) => !givesNothing(resource));
}

export function agentGrantAccess(
  grant: AgentGrant,
  target: AgentGrantTarget,
  tool?: import("./access-rule.js").RuledTool,
): ResourceAccessLevel | null {
  if (grant.scope === "everything")
    return target.kind === "browser-profile" && grant[excludedBrowsers]?.has(target.profileId)
      ? null
      : "read-write";
  if (target.kind === "shell" && grant.files?.includes(target.deviceId)) return "read-write";
  const row = grantedResource(grant, target);
  if (!row || givesNothing(row)) return null;
  if (!("access" in row)) return "read-write";
  if (
    tool &&
    ((row.access === "read" && !tool.readOnly) || (row.tools && !row.tools.includes(tool.name)))
  )
    return null;
  return row.access;
}

/** Exact saved entry for editing. Use grantedResource for authorization. */
export function pluginGrantResource(grant: AgentGrant, target: AgentGrantPluginTarget) {
  if (grant.scope === "everything") return undefined;
  return grant.resources.find(
    (row): row is Extract<AgentGrantResource, { kind: "plugin" }> =>
      row.kind === "plugin" &&
      row.target.pluginId === target.pluginId &&
      row.target.deviceId === target.deviceId,
  );
}

export function agentGrantAllows(
  grant: AgentGrant,
  target: AgentGrantTarget,
  level: ResourceAccessLevel,
): boolean {
  const access = agentGrantAccess(grant, target);
  return access !== null && (level === "read" || access === "read-write");
}

export function agentGrantAllowsTasks(grant: AgentGrant): boolean {
  return grant.scope === "everything" || grant.tasks;
}

/** Tool families a grant implies; settings also need `full-access`, which the caller checks. */
export type AgentGrantToolFamily = "tasks" | "browser" | "computer" | "plugins" | "settings";
export function agentGrantToolFamilies(grant: AgentGrant): ReadonlySet<AgentGrantToolFamily> {
  if (grant.scope === "everything")
    return new Set(["tasks", "browser", "computer", "plugins", "settings"]);
  const families = new Set<AgentGrantToolFamily>();
  if (grant.tasks) families.add("tasks");
  for (const resource of givenResources(grant))
    switch (resource.kind) {
      case "browser-profile":
      case "guest-browser":
        families.add("browser");
        break;
      case "device-thing":
        // A phone's own features, such as its Calendar, are called as plugins are.
        families.add(resource.app || resource.thing === "screen" ? "computer" : "plugins");
        break;
      case "device-apps":
        families.add("computer");
        break;
      case "plugin":
        families.add("plugins");
        break;
      case "device":
        // Its own target is a shell, which no tool family names. What it covers that a tool
        // reaches (profiles, apps, the Guest browser, plugins) is in the grant as the Home reads it.
        break;
    }
  return families;
}

/**
 * Whether a grant allows everything one resource allows: the resource itself, or a covering one
 * that holds it (`agentGrantAccess`), at the same access or wider. A `device` is held only by
 * itself (nothing else grants its shell); `device-apps` by itself or its `device`. One that gives
 * nothing is always held.
 */
export function agentGrantHolds(grant: AgentGrant, resource: AgentGrantResource): boolean {
  if (grant.scope === "everything")
    return resource.kind !== "browser-profile" || agentGrantAccess(grant, resource) !== null;
  if (givesNothing(resource)) return true;
  switch (resource.kind) {
    case "device":
      return grant.resources.some(
        (held) => held.kind === "device" && held.deviceId === resource.deviceId,
      );
    case "device-apps":
      return grant.resources.some(
        (held) =>
          (held.kind === "device" || held.kind === "device-apps") &&
          held.deviceId === resource.deviceId,
      );
    case "guest-browser":
      return agentGrantAccess(grant, resource) !== null;
    case "plugin":
    case "device-thing": {
      const held = grantedResource(grant, resource);
      return (
        !!held &&
        (!("access" in held) ||
          ((held.access === "read-write" || resource.access === "read") &&
            toolNamesCover(held.tools, resource.tools) &&
            (held.kind !== "plugin" ||
              resource.kind !== "plugin" ||
              accountAccessCovers(held.accounts, resource.accounts))))
      );
    }
    case "browser-profile":
      return agentGrantAccess(grant, resource) !== null;
  }
}

/** What one grant allows that another does not (`agentGrantBeyond`). */
export interface AgentGrantBeyond {
  /** Everything the person allows, where the other names what it gives. */
  readonly everything: boolean;
  readonly tasks: boolean;
  readonly files: readonly string[];
  /** Each as far as the grant gives it, which may be only partly beyond the other. */
  readonly resources: readonly AgentGrantResource[];
}

/**
 * What `grant` allows that `within` does not: what each resource of `grant` allows is compared with
 * what `within` covers, so a resource that something there covers is not beyond it. Read over the
 * grants as the Home holds them (`connectionGrantsAsHeld`), a profile, local server or data account a
 * device covers is compared by what it is, not by how it was given.
 */
export function agentGrantBeyond(grant: AgentGrant, within: AgentGrant): AgentGrantBeyond {
  const none = { everything: false, tasks: false, files: [], resources: [] };
  if (within.scope === "everything")
    return grant.scope === "everything" || !within[excludedBrowsers]
      ? none
      : { ...none, resources: grant.resources.filter((row) => !agentGrantHolds(within, row)) };
  if (grant.scope === "everything") return { ...none, everything: true };
  const beyond = (resource: AgentGrantResource) =>
    agentGrantHolds(within, resource) ? [] : [resource];
  // An exception there can take part of what covers it here, with that the same in both.
  const exceptions = within.resources.flatMap((row): AgentGrantResource[] => {
    if (row.kind !== "plugin" && row.kind !== "device-thing") return [];
    if (row.kind === "plugin" && !row.target.deviceId && !pluginGrantResource(grant, row.target))
      // A plugin-wide default also shadows each device that covers it.
      return grant.resources.flatMap((r) => {
        if (r.kind !== "device") return [];
        const target = { ...row.target, deviceId: r.deviceId };
        return pluginGrantResource(grant, target)
          ? []
          : beyond(scopedPluginGrant(target, "read-write"));
      });
    const prior = grantedResource(grant, row);
    if (!prior) return [];
    const wanted = "access" in prior ? prior : { access: "read-write" as const };
    return beyond(
      row.kind === "plugin"
        ? { ...wanted, kind: "plugin", target: row.target }
        : { ...row, access: wanted.access, tools: "tools" in wanted ? wanted.tools : undefined },
    );
  });
  return {
    everything: false,
    tasks: grant.tasks && !within.tasks,
    files: (grant.files ?? []).filter(
      (deviceId) => !agentGrantAllows(within, { kind: "shell", deviceId }, "read"),
    ),
    // Any change to what one entry names (another Device or signer) is beyond the original.
    resources: [...grant.resources.flatMap(beyond), ...exceptions],
  };
}

/**
 * Whether `after` withdraws anything `before` allowed. Removing or replacing a covering resource is
 * a narrowing, and replacing named things with one that covers them is not.
 */
export function agentGrantNarrowed(before: AgentGrant, after: AgentGrant): boolean {
  const { everything, files, resources, tasks } = agentGrantBeyond(before, after);
  return everything || tasks || files.length > 0 || resources.length > 0;
}

/**
 * What lets agents do more than they could: the one definition every person-side change asks
 * "Confirm it's you" by, decided against what is stored, under its lock. Narrowing, renaming,
 * denying and revoking never widen.
 *
 * A grant widens when `after` allows anything `before` did not (`selected` to `everything`, a
 * resource added or raised, tasks turned on): `agentGrantNarrowed` read the other way. Read
 * over the grants as the Home holds them (`connectionGrantsAsHeld`), as narrowing is.
 */
export function agentGrantWidened(before: AgentGrant, after: AgentGrant): boolean {
  return agentGrantNarrowed(after, before);
}

/** A connection widens when its grant does or its access mode goes up. */
export function agentConnectionWidened(
  before: { readonly grant: AgentGrant; readonly accessMode: ThreadAccessMode },
  after: { readonly grant: AgentGrant; readonly accessMode: ThreadAccessMode },
): boolean {
  return (
    agentGrantWidened(before.grant, after.grant) ||
    !threadAccessModeAtMost(after.accessMode, before.accessMode)
  );
}

/**
 * What a person allows on a device (an app, a phone's screen) widens when nothing was allowed
 * (`null`) or its level goes up from `read` to `read-write`.
 */
export function deviceApprovalWidened(
  before: ResourceAccessLevel | null,
  after: ResourceAccessLevel,
): boolean {
  return before === null || (before === "read" && after === "read-write");
}

export function minThreadAccessMode(
  ...modes: readonly (ThreadAccessMode | null | undefined)[]
): ThreadAccessMode {
  const present = modes.filter((mode): mode is ThreadAccessMode => Boolean(mode));
  if (!present.length) throw new Error("minThreadAccessMode needs at least one mode");
  return present.reduce((lowest, mode) =>
    ThreadAccessModeSchema.options.indexOf(mode) < ThreadAccessModeSchema.options.indexOf(lowest)
      ? mode
      : lowest,
  );
}

/**
 * The modes a connection may hold, the one rule (the Home refuses by it, and the screens and the
 * preview Home offer only it). A connected agent is Supervised, Auto or Full access: Auto-accept
 * edits would ask before each of its own direct actions exactly as Supervised does. A chat has no
 * direct actions, and each mode means something of its own for the tasks it starts, so a chat may
 * hold all four. The person's own tasks are not connections and keep all four.
 */
export const connectedAgentAccessModes: readonly ThreadAccessMode[] = [
  "approval-required",
  "auto",
  "full-access",
];
export function connectionAccessModes(kind: "agent" | "chat"): readonly ThreadAccessMode[] {
  return kind === "chat" ? ThreadAccessModeSchema.options : connectedAgentAccessModes;
}

/**
 * Why a connection may not hold this mode, or why a task in a connected agent's lineage may not be
 * set to it by that lineage, in the Home's words; null when it may.
 */
export function connectionModeRefusal(
  kind: "agent" | "chat",
  mode: ThreadAccessMode,
  of: "connection" | "task" = "connection",
): { readonly reason: "connection-mode-unavailable"; readonly message: string } | null {
  if (connectionAccessModes(kind).includes(mode)) return null;
  return {
    reason: "connection-mode-unavailable",
    message:
      of === "connection"
        ? "A connected agent can be Supervised, Auto or Full access."
        : "A connected agent’s tasks can be Supervised, Auto or Full access.",
  };
}

/**
 * What a chat's grant may contain, the one rule (the Home refuses by it, sends it with each chat,
 * and the screens offer only it): Tasks always, since a chat can only ask your own agents to
 * work; where anyone in its one channel may speak, only Tasks and the plugins chosen; otherwise
 * everything a connected agent may hold.
 */
export interface ChatGrantShape {
  readonly everything: boolean;
  readonly resources: readonly AgentGrantResource["kind"][];
  readonly tasks: "required";
}
export function chatGrantShape(senders: "owner" | "anyone"): ChatGrantShape {
  return senders === "anyone"
    ? { everything: false, resources: ["plugin"], tasks: "required" }
    : {
        everything: true,
        resources: ["browser-profile", "device-thing", "plugin", ...agentGrantCoveringKinds],
        tasks: "required",
      };
}
/** Why a chat may not hold this grant, in the Home's words; null when it may. */
export function chatGrantRefusal(
  shape: ChatGrantShape,
  grant: AgentGrant,
): {
  readonly reason: "bridge-needs-tasks" | "bridge-anyone-grant";
  readonly message: string;
} | null {
  if (grant.scope === "selected" && !grant.tasks)
    return {
      reason: "bridge-needs-tasks",
      message: "A chat can only start tasks, so it always needs tasks.",
    };
  if (
    (grant.scope === "everything" && !shape.everything) ||
    (grant.scope === "selected" &&
      (grant.resources.some((resource) => !shape.resources.includes(resource.kind)) ||
        // Files are part of a device, and are lent only where one may be.
        (!!grant.files?.length && !shape.resources.includes("device"))))
  )
    return {
      reason: "bridge-anyone-grant",
      message:
        "When anyone in the conversation can message it, it can use only tasks and the plugins you choose.",
    };
  return null;
}

/** The Home's words when a chat can't be added; the Home and its preview say the same. */
export const chatAddRefusals = {
  accountGone: "That messaging account is no longer connected.",
  conversationTaken: "Another chat already answers in this conversation.",
  directMessagesOwnerOnly: "Direct messages answer only you.",
} as const;

/**
 * Why a chat may not be added with these senders and this grant, before anything is read: direct
 * messages answer only you, and the grant must fit who may speak (`chatGrantRefusal`).
 */
export function chatConsentRefusal(
  senders: "owner" | "anyone",
  coversOneConversation: boolean,
  grant: AgentGrant,
): {
  readonly reason?: "bridge-needs-tasks" | "bridge-anyone-grant";
  readonly message: string;
} | null {
  if (senders === "anyone" && !coversOneConversation)
    return { message: chatAddRefusals.directMessagesOwnerOnly };
  return chatGrantRefusal(chatGrantShape(senders), grant);
}

/**
 * The consent a connection gave covers direct work (browser, computer, plugins, asking the
 * person) from this version on. The one predicate for listing those tools and for calling them
 * (B5): a connection that consented before is listed none of them and refused none it is shown.
 */
export const directWorkConsentVersion = 2;

export function consentAllowsDirectWork(consentVersion: number): boolean {
  return consentVersion >= directWorkConsentVersion;
}

/**
 * From this version on the person also read `browserProfileAccessWarning` before they agreed: the
 * agent may use the cookies of a browser it was given. One below it asks them first.
 */
export const signInCopyConsentVersion = 3;

export function consentAllowsSignInCopies(consentVersion: number): boolean {
  return consentVersion >= signInCopyConsentVersion;
}
