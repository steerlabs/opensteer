import {
  BrowserSessionIdSchema,
  ExecutionPreferencesViewSchema,
  QuietTaskDaysSchema,
  TaskGroupListSchema,
  TabIdSchema,
  utf8ByteLength,
} from "@opensteer/core";
import { z } from "zod";
import {
  IdentityConfigViewSchema,
  OwnerProfileViewSchema,
  PersonalEnvironmentsViewSchema,
  PersonalHarnessesViewSchema,
  PersonalMachinesViewSchema,
  PersonalSettingsViewSchema,
} from "./bootstrap.js";
import {
  BrowserPlacementsViewSchema,
  BrowserPoolReportsViewSchema,
  BrowserProfileDeletionsViewSchema,
  BrowserProfileHomesViewSchema,
  BrowserProfilesViewSchema,
} from "./browser.js";
import { PluginEngineStateViewSchema, type PluginResourceCategory } from "./plugins.js";
import { DeviceConnectedNoticeSchema, RemovedDeviceSummarySchema } from "./machines.js";
import { TabBootstrapSchema } from "./tabs.js";

export const pluginCategoryResources = {
  scheduledRuns: "plugin-scheduled-runs",
  workflowRuns: "plugin-workflow-runs",
  webhooks: "plugin-webhooks",
  webhookSources: "plugin-webhook-sources",
  schedules: "plugin-schedules",
} as const satisfies Record<PluginResourceCategory, string>;

export const pluginChangeResources = ["plugin", ...Object.values(pluginCategoryResources)] as const;

export const personalResourceKinds = [
  "settings",
  "identity",
  "owner-profile",
  "environment",
  "machine",
  "harness",
  "harness-catalog",
  "tab",
  "tab-layout",
  "browser-profile",
  "browser-placement",
  "browser-home",
  "browser-availability",
  ...pluginChangeResources,
  "plugin-engine",
] as const;

export const PersonalRevisionSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/u)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");
export const PersonalResourceKindSchema = z.enum(personalResourceKinds);
/** Kinds whose revision a personal commit bumps; the rest change only at runtime. */
export const durablePersonalResourceKinds = personalResourceKinds.filter(
  (kind) => kind === "plugin" || !kind.startsWith("plugin-"),
);
export type DurablePersonalResourceKind = (typeof durablePersonalResourceKinds)[number];
export type DurablePersonalResourceRevisions = Record<DurablePersonalResourceKind, string>;

/**
 * Compared only for equality. A kind's durable revision, followed by the Host
 * boot and a counter once a runtime fact (a Runner, a browser placement, a
 * plugin) has changed it during that boot, so a restarted Host never repeats one.
 */
export const PersonalResourceRevisionSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})(\.[0-9a-f]{16}\.[1-9][0-9]{0,15})?$/u)
  .refine((value) => {
    const durable = value.split(".", 1)[0]!;
    return durable.length < 19 || durable <= "9223372036854775807";
  });
export const PersonalResourceRevisionsSchema = z
  .partialRecord(PersonalResourceKindSchema, PersonalResourceRevisionSchema)
  .refine((value) => Object.keys(value).length > 0);
export const InstalledResourceRevisionsSchema = z.partialRecord(
  PersonalResourceKindSchema,
  PersonalResourceRevisionSchema,
);
export const PersonalResourceInterestsSchema = z
  .array(PersonalResourceKindSchema)
  .max(personalResourceKinds.length)
  .refine((kinds) => new Set(kinds).size === kinds.length);

export type PersonalResourceKind = z.infer<typeof PersonalResourceKindSchema>;
export type PersonalResourceRevisions = z.infer<typeof InstalledResourceRevisionsSchema>;

/** One `resources.detail.get` response holds as many rows as fit this many bytes. */
export const personalResourcePageBytes = 64 * 1024;
/**
 * The most one read of a kind's inventory carries, all its pages together. A row too large to
 * share a page travels alone, as large as it is up to this: no transport between the Host and a
 * client caps a response below it. The largest rows stored today are a few MiB (an AI account with
 * every model setting it may hold; a catalog model, which arrives in one Runner frame of at most
 * 8 MiB), far below it.
 */
export const personalResourceReadCeilingBytes = 32 * 1024 * 1024;

export const PersonalResourceDataSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("settings"),
    settings: PersonalSettingsViewSchema,
    quietTaskDays: QuietTaskDaysSchema,
    executionPreferences: ExecutionPreferencesViewSchema,
    /** The person's task groups in their order. Absent from Homes without `task-groups-v1`. */
    taskGroups: TaskGroupListSchema.optional(),
  }),
  z.object({ kind: z.literal("identity"), identity: IdentityConfigViewSchema }),
  z.object({
    kind: z.literal("owner-profile"),
    ownerProfile: OwnerProfileViewSchema.nullable(),
  }),
  z.object({ kind: z.literal("environment"), environments: PersonalEnvironmentsViewSchema }),
  z.object({
    kind: z.literal("machine"),
    machines: PersonalMachinesViewSchema,
    notices: z.array(DeviceConnectedNoticeSchema).max(100).optional(),
    removedDevices: z.array(RemovedDeviceSummarySchema).max(400).optional(),
  }),
  z.object({ kind: z.literal("harness"), harnesses: PersonalHarnessesViewSchema }),
  z.object({
    kind: z.literal("harness-catalog"),
    environments: PersonalEnvironmentsViewSchema,
  }),
  z.object({
    kind: z.enum(["tab", "tab-layout"]),
    tabs: TabBootstrapSchema,
    /** Owner-only live session bindings for open page tabs on this page of the inventory. */
    pageSessions: z.record(TabIdSchema, BrowserSessionIdSchema).optional(),
  }),
  z.object({
    kind: z.literal("browser-profile"),
    profiles: BrowserProfilesViewSchema,
    deletions: BrowserProfileDeletionsViewSchema,
  }),
  z.object({
    kind: z.literal("browser-placement"),
    placements: BrowserPlacementsViewSchema,
    /** Only from a Home with a pooled browser. */
    pools: BrowserPoolReportsViewSchema.optional(),
  }),
  z.object({ kind: z.literal("browser-home"), homes: BrowserProfileHomesViewSchema }),
  z.object({ kind: z.literal("browser-availability"), available: z.boolean() }),
  z.object({ kind: z.enum(pluginChangeResources) }),
  z.object({ kind: z.literal("plugin-engine"), engine: PluginEngineStateViewSchema }),
]);

export const PersonalResourceDetailSchema = z
  .object({
    revision: PersonalResourceRevisionSchema,
    data: PersonalResourceDataSchema,
    next: z.string().max(4096).nullable(),
  })
  // A page is at most `personalResourcePageBytes`, unless it carries one larger row alone.
  .refine((value) => utf8ByteLength(JSON.stringify(value)) <= personalResourceReadCeilingBytes);
