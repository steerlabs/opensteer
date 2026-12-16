import { z } from "zod";
import { ComputerAppBundleIdSchema, ComputerAppTeamIdSchema } from "./computer-app.js";
import { DeviceIdSchema, PhoneDisplayDefinitionIdSchema } from "./devices.js";
import { BrowserProfileIdSchema } from "./ids.js";
import { ThreadAccessModeSchema, threadAccessModeAtMost, type ThreadAccessMode } from "./models.js";
import { toolScopeMaxNames } from "./access-rule.js";
import { intersectResourceAccess, type ResourceAccessLevel } from "./resource-access.js";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const integrationId = (prefix: string) =>
  z
    .string()
    .regex(new RegExp(`^${prefix}_${uuid}$`, "i"))
    .transform((value) => value.toLowerCase());

export const agentGrantMaxResources = 64;

/** Who may act through a plugin grant; the tagged kind is the identity boundary. */
export const AgentGrantPluginTargetSchema = z.discriminatedUnion("kind", [
  /** An installed plugin, by its stable package key. */
  z.strictObject({ kind: z.literal("installed"), pluginId: z.string().min(1).max(200) }),
  /** One device data account, such as Calendar on one phone. */
  z.strictObject({
    kind: z.literal("device-account"),
    integrationConnectionId: integrationId("con"),
  }),
]);
export type AgentGrantPluginTarget = z.infer<typeof AgentGrantPluginTargetSchema>;

/**
 * What a granted app is: a Mac app pinned to its bundle id and signer (`null` is
 * an explicitly unsigned app), or one phone screen by its display definition.
 */
export const AgentGrantAppIdentitySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("mac-app"),
    bundleId: ComputerAppBundleIdSchema.transform((value) => value.toLowerCase()),
    teamId: ComputerAppTeamIdSchema.nullable(),
  }),
  z.strictObject({ kind: z.literal("phone-screen"), definitionId: PhoneDisplayDefinitionIdSchema }),
]);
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
export const ResetPluginAccountsSchema = z
  .array(z.string().min(1).max(200))
  .max(agentGrantMaxResources);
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
  /** The exact owner approval row on one Device, and the app it approved. */
  z.strictObject({
    kind: z.literal("computer-app"),
    approvalId: integrationId("con"),
    deviceId: DeviceIdSchema,
    app: AgentGrantAppIdentitySchema,
  }),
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
   * browser profiles whose home it is, its Guest browser, every app approved there (now or
   * later), its device data accounts and local servers, and a shell to it under the same mode
   * rule as any shell. On a phone: its screen and its device data. Each still needs the device's
   * switch and, for an app or a screen, the person's approval there.
   */
  z.strictObject({ kind: z.literal("device"), deviceId: DeviceIdSchema }),
  /**
   * Every desktop app approved on one computer, now or later — a Mac app, or a Windows or Linux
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
 * fact it alone knows (a profile's home, a local server's computer, a data account's device).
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

export type AgentGrant =
  | { readonly scope: "everything" }
  | {
      readonly scope: "selected";
      readonly tasks: boolean;
      readonly resources: readonly AgentGrantResource[];
      readonly files?: readonly string[] | undefined;
    };
/** One validated value: resources deduplicated by identity (widest access kept) and sorted. */
export const AgentGrantSchema: z.ZodType<AgentGrant, unknown> =
  AgentGrantInputSchema.transform(canonicalAgentGrant);
export const AgentGrantPluginTargetViewSchema = z.discriminatedUnion("kind", [
  z.object(AgentGrantPluginTargetSchema.options[0].shape),
  z.object(AgentGrantPluginTargetSchema.options[1].shape),
]);
export const AgentGrantAppIdentityViewSchema = z.discriminatedUnion("kind", [
  z.object(AgentGrantAppIdentitySchema.options[0].shape),
  z.object(AgentGrantAppIdentitySchema.options[1].shape),
]);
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
  z.object({ ...appGrant.shape, app: AgentGrantAppIdentityViewSchema }),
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
    case "computer-app":
      return `computer-app:${resource.approvalId}`;
    case "plugin":
      return `plugin:${agentGrantPluginTargetKey(resource.target)}`;
    case "device":
    case "device-apps":
    case "guest-browser":
      return `${resource.kind}:${resource.deviceId}`;
  }
}
export function agentGrantPluginTargetKey(target: AgentGrantPluginTarget): string {
  switch (target.kind) {
    case "installed":
      return `installed:${target.pluginId}`;
    case "device-account":
      return `device-account:${target.integrationConnectionId}`;
  }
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
      readonly kind: "computer-app";
      readonly approvalId: string;
      readonly deviceId: string;
      readonly app:
        | { readonly kind: "mac-app"; readonly bundleId: string; readonly teamId: string | null }
        /**
         * A Windows or Linux app, by its opaque `desktopAppKey` and its signer (the Windows
         * publisher; null where the platform states none). No named grant resource spells
         * one yet, so only a covering `device` or `device-apps` resource reaches it: a
         * named Mac grant can never be read as a grant for an app that has no bundle id.
         */
        | { readonly kind: "desktop-app"; readonly appKey: string; readonly signer: string | null }
        | { readonly kind: "phone-screen"; readonly definitionId: string };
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

/**
 * The grant's ceiling for one target: `read-write` for `everything`, and otherwise the widest
 * level of the resources that match it, or null. A named resource matches by identity: a target
 * whose identity changed (another signer, a new approval row) does not match it. A covering
 * resource matches by device: `device` matches an approval on it (an app or a phone screen), its
 * Guest browser and a shell to it (the Home never holds a `device` on its own computer as itself,
 * so that shell is `everything`'s alone); `device-apps` an approved Mac app on it; `guest-browser`
 * its Guest browser. What a device covers whose device only the Home knows (a profile's home, a local
 * server's computer, a data account's device) is added to the grant when the Home reads a
 * connection's standing, so it is matched here by name.
 */
export function agentGrantAccess(
  grant: AgentGrant,
  target: AgentGrantTarget,
): ResourceAccessLevel | null {
  if (grant.scope === "everything") return "read-write";
  // What the person allows of the device's files and commands is the shell's own to hold.
  if (target.kind === "shell" && grant.files?.includes(target.deviceId)) return "read-write";
  let access: ResourceAccessLevel | null = null;
  for (const resource of grant.resources) {
    const level = resourceAccess(resource, target);
    if (level === "read-write") return level;
    access ??= level;
  }
  return access;
}
function resourceAccess(
  resource: AgentGrantResource,
  target: AgentGrantTarget,
): ResourceAccessLevel | null {
  switch (target.kind) {
    case "browser-profile":
      return resource.kind === "browser-profile" && resource.profileId === target.profileId
        ? "read-write"
        : null;
    case "computer-app":
      if (resource.kind === "computer-app")
        return resource.approvalId === target.approvalId.toLowerCase() &&
          resource.deviceId === target.deviceId &&
          sameApp(resource.app, target.app)
          ? "read-write"
          : null;
      if (resource.kind === "device" || resource.kind === "device-apps")
        return resource.deviceId === target.deviceId &&
          (resource.kind === "device" ||
            target.app.kind === "mac-app" ||
            target.app.kind === "desktop-app")
          ? "read-write"
          : null;
      return null;
    case "plugin":
      return resource.kind === "plugin" &&
        agentGrantPluginTargetKey(resource.target) === pluginTargetKey(target.target)
        ? resource.access
        : null;
    case "guest-browser":
      return (resource.kind === "guest-browser" || resource.kind === "device") &&
        resource.deviceId === target.deviceId
        ? "read-write"
        : null;
    case "shell":
      return resource.kind === "device" && resource.deviceId === target.deviceId
        ? "read-write"
        : null;
    case "device":
      return null;
  }
}
function pluginTargetKey(target: AgentGrantPluginTarget): string {
  const parsed = AgentGrantPluginTargetSchema.safeParse(target);
  return parsed.success ? agentGrantPluginTargetKey(parsed.data) : "";
}
function sameApp(
  granted: AgentGrantAppIdentity,
  current: Extract<AgentGrantTarget, { kind: "computer-app" }>["app"],
): boolean {
  if (granted.kind === "phone-screen")
    return current.kind === "phone-screen" && current.definitionId === granted.definitionId;
  // A named Mac grant pins a bundle id and team; a Windows or Linux app has neither.
  return (
    current.kind === "mac-app" &&
    current.bundleId.toLowerCase() === granted.bundleId &&
    current.teamId === granted.teamId
  );
}

export function pluginGrantResource(grant: AgentGrant, target: AgentGrantPluginTarget) {
  if (grant.scope === "everything") return undefined;
  return grant.resources.find(
    (row): row is Extract<AgentGrantResource, { kind: "plugin" }> =>
      row.kind === "plugin" &&
      agentGrantPluginTargetKey(row.target) === agentGrantPluginTargetKey(target),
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
  for (const resource of grant.resources)
    switch (resource.kind) {
      case "browser-profile":
      case "guest-browser":
        families.add("browser");
        break;
      case "computer-app":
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
 * itself (nothing else grants its shell); `device-apps` by itself or its `device`.
 */
export function agentGrantHolds(grant: AgentGrant, resource: AgentGrantResource): boolean {
  if (grant.scope === "everything") return true;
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
    case "plugin": {
      const held = pluginGrantResource(grant, resource.target);
      return (
        !!held &&
        (held.access === "read-write" || resource.access === "read") &&
        accountAccessCovers(held.accounts, resource.accounts) &&
        toolNamesCover(held.tools, resource.tools)
      );
    }
    case "browser-profile":
    case "computer-app":
      return agentGrantAccess(grant, resource) !== null;
  }
}

/**
 * Whether `after` withdraws anything `before` allowed: what each resource of `before` allows is
 * compared with what `after` covers, so removing or replacing a covering resource is a narrowing
 * and replacing named things with one that covers them is not. Read over the grants as the Home
 * holds them (`connectionGrantsAsHeld`), a profile, local server or data account a device covers
 * is compared by what it is, not by how it was given.
 */
export function agentGrantNarrowed(before: AgentGrant, after: AgentGrant): boolean {
  if (after.scope === "everything") return false;
  if (before.scope === "everything") return true;
  if (before.tasks && !after.tasks) return true;
  if (
    before.files?.some((deviceId) => !agentGrantAllows(after, { kind: "shell", deviceId }, "read"))
  )
    return true;
  // Any change to one approval's terms (another Device or signer) withdraws the original.
  return before.resources.some((resource) => !agentGrantHolds(after, resource));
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
 * An approval on a device (a Mac app, a phone screen) widens when there was none in force
 * (`null`: never approved, removed or blocked) or its level goes up from `read` to `read-write`.
 */
export function deviceApprovalWidened(
  before: ResourceAccessLevel | null,
  after: ResourceAccessLevel,
): boolean {
  return before === null || (before === "read" && after === "read-write");
}

/** A computer's app approval widens when "Allow any app" (automatic) is turned on. */
export function appApprovalModeWidened(
  before: "ask" | "automatic",
  after: "ask" | "automatic",
): boolean {
  return before !== "automatic" && after === "automatic";
}

/**
 * What agents may do with one plugin, `off` < `read-only` < `all` (no setting reads `all`),
 * widens when it goes up.
 */
export function pluginAgentAccessWidened(
  before: "all" | "read-only" | "off",
  after: "all" | "read-only" | "off",
): boolean {
  const order = ["off", "read-only", "all"] as const;
  return order.indexOf(after) > order.indexOf(before);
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
        resources: ["browser-profile", "computer-app", "plugin", ...agentGrantCoveringKinds],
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
      grant.resources.some((resource) => !shape.resources.includes(resource.kind)))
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
