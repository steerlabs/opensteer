import { inventoryChangesMaxRows } from "./inventory-history.js";
import { BrowserExitViewSchema } from "@opensteer/control-plane-protocol/browser-exit";
import {
  AgentAccessNoticeSchema,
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
  BrowserProfileDeletionsViewSchema,
  BrowserProfileHomesViewSchema,
  BrowserProfilesViewSchema,
} from "./browser.js";
import { SignInCopyStatusSchema } from "./browser-sources.js";
import { CompanyStateSchema } from "./company.js";
import { PluginEngineStateViewSchema } from "./plugins.js";
import { DeviceConnectedNoticeSchema, RemovedDeviceSummarySchema } from "./machines.js";
import { TabBootstrapSchema } from "./tabs.js";

import {
  personalResourceKinds,
  pluginChangeResources,
  type DurablePersonalResourceKind,
} from "./resource-kinds.js";
export * from "./resource-kinds.js";

export const PersonalRevisionSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/u)
  .refine((value) => value.length < 19 || value <= "9223372036854775807");
export const PersonalResourceKindSchema = z.enum(personalResourceKinds);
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

/**
 * One `resources.detail.get` response holds as many rows as fit this many bytes. The Host sends a
 * long list in larger pages, so a reader counts only on the ceiling below.
 */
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
    /** Absent without a company. Its times are as of the last change: `company.get` has them now. */
    company: CompanyStateSchema.optional(),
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
    agentAccessNotices: z.array(AgentAccessNoticeSchema).max(100).optional(),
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
    signInCopies: z.array(SignInCopyStatusSchema).optional(),
  }),
  z.object({
    kind: z.literal("browser-placement"),
    placements: BrowserPlacementsViewSchema,
    exit: BrowserExitViewSchema.optional(),
  }),
  z.object({ kind: z.literal("browser-home"), homes: BrowserProfileHomesViewSchema }),
  z.object({
    kind: z.literal("browser-availability"),
    available: z.boolean(),
    /** The Home is waiting for its own browser's first placement, even before enrollment. */
    ownBrowserStarting: z.literal(true).optional(),
  }),
  z.object({ kind: z.enum(pluginChangeResources) }),
  z.object({ kind: z.literal("plugin-engine"), engine: PluginEngineStateViewSchema }),
]);

export type PersonalResourceData = z.infer<typeof PersonalResourceDataSchema>;

/** Names one inventory a Host sent. Only that Host, in that boot, knows what it held. */
export const PersonalResourceStateSchema = z.string().min(1).max(64);

export const PersonalResourceDetailSchema = z
  .object({
    revision: PersonalResourceRevisionSchema,
    data: PersonalResourceDataSchema,
    next: z.string().max(4096).nullable(),
    /**
     * The inventory this read leaves its reader with, to send as the next read's `since`. Only from
     * a Host that can say what changed since, and only for a kind whose inventory grows long.
     */
    state: PersonalResourceStateSchema.optional(),
    /**
     * Present when `data` holds only the rows that changed since the reader's `since`: these IDs
     * are gone, and every other row stands. Absent, `data` is the inventory itself.
     */
    removed: z.array(z.string().max(512)).max(inventoryChangesMaxRows).optional(),
  })
  // Pages are far smaller; one row too large to share a page travels alone, up to this.
  .refine((value) => utf8ByteLength(JSON.stringify(value)) <= personalResourceReadCeilingBytes);
