import { z } from "zod";
import {
  BrowserNavigationErrorSchema,
  ClosedPositionSchema,
  BrowserProfileIdSchema,
  BrowserTabResidencySchema,
  PageOpenUrlSchema,
  PluginIdSchema,
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  RunnerIdSchema,
  TabViewSchema,
  TabGroupSchema,
  TabGroupViewSchema,
  TabGroupIdSchema,
  TabGroupColorSchema,
  TabIdSchema,
  TabKindSchema,
  TabLayoutViewSchema,
  TabTargetSchema,
  ToolErrorViewSchema,
  tabsMaxPerMutation,
} from "@opensteer/core";
import { ComputerViewSchema } from "./computer-view.js";
import { keyedStreamViewSchema } from "./keyed-stream.js";
export const TabIdsSchema = z
  .array(TabIdSchema)
  .min(1)
  .max(tabsMaxPerMutation)
  .refine((ids) => new Set(ids).size === ids.length, "Tab IDs must be unique.")
  .describe("Tab ID(s) from tab_list, tab_open, or a bound computer_use handle.");
const tabId = TabIdSchema.describe(
  "Tab ID(s) from tab_list, tab_open, or a bound computer_use handle.",
);
const groupId = TabGroupIdSchema.describe("Group ID from tab_list.groups.");
export const TabListInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(200).optional(),
  kind: TabKindSchema.optional(),
  cursor: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe("nextCursor from tab_list; omit for the first page and keep the same filters."),
});
export type TabListInput = z.infer<typeof TabListInputSchema>;
export const TabListResultSchema = z.object({
  tabs: z.array(TabViewSchema).max(50),
  groups: z.array(TabGroupViewSchema).max(200),
  /** Which of these tabs the person pinned. */
  pinnedTabIds: z.array(TabIdSchema).max(50),
  nextCursor: z.string().min(1).max(512).nullable(),
});
export type TabListResult = z.infer<typeof TabListResultSchema>;
export const TabOpenInputSchema = z.strictObject({ target: TabTargetSchema });
export const TabOpenResultSchema = z.object({ tab: TabViewSchema });
export const TabCloseInputSchema = z.strictObject({ tabIds: TabIdsSchema });
export const TabCloseResultSchema = z.object({
  closed: z.array(TabIdSchema).max(500),
  failed: z.array(z.object({ tabId: TabIdSchema, error: ToolErrorViewSchema })).max(500),
});
export type TabCloseResult = z.infer<typeof TabCloseResultSchema>;
export const TabOrganizeInputSchema = z.strictObject({
  tabIds: TabIdsSchema,
  group: z.union([
    z.strictObject({ groupId }),
    z.strictObject({ name: TabGroupSchema.shape.name, color: TabGroupColorSchema }),
    z.null(),
  ]),
  beforeTabId: TabIdSchema.optional().describe(
    "Tab ID from tab_list. Inside a group, inserts before that member. At root, a group’s first member anchors its top-level boundary. Whole-group moves use an outside anchor; omit it to append the block. Empty groups cannot be anchors.",
  ),
});
/**
 * The same move as the person makes it, who alone pins. `pinned` pins or unpins the tabs; absent
 * (an app from before pins), each stays as it is, and lands on its own side of the pins.
 */
export const PersonTabOrganizeInputSchema = TabOrganizeInputSchema.extend({
  pinned: z.boolean().optional(),
});
export type TabOrganizeInput = z.infer<typeof PersonTabOrganizeInputSchema>;
export const TabOrganizeResultSchema = z.object({
  tabs: z.array(TabViewSchema).max(500),
  groups: z.array(TabGroupViewSchema).max(200),
});
export type TabOrganizeResult = z.infer<typeof TabOrganizeResultSchema>;
export const TabGroupUpdateInputSchema = z
  .strictObject({
    groupId,
    name: TabGroupSchema.shape.name.optional(),
    color: TabGroupColorSchema.optional(),
    collapsed: z.boolean().optional(),
  })
  .refine(
    (input) =>
      input.name !== undefined || input.color !== undefined || input.collapsed !== undefined,
    "Supply at least one changed field.",
  );
export type TabGroupUpdateInput = z.infer<typeof TabGroupUpdateInputSchema>;
export const TabGroupUpdateResultSchema = z.object({ group: TabGroupViewSchema });
export const LocalTabDescriptorSchema = z
  .strictObject({
    tabId: TabIdSchema,
    profileId: BrowserProfileIdSchema.nullable(),
    guestContextId: z.string().min(1).max(255).nullable().optional(),
    url: PageOpenUrlSchema,
    title: z.string().max(1024),
    pendingUrl: z.string().max(16_384).nullable().optional(),
    progress: z.number().min(0).max(1).nullable().optional(),
    navigationError: BrowserNavigationErrorSchema.nullable().optional(),
    residency: BrowserTabResidencySchema.optional(),
    openerTabId: TabIdSchema.nullable().optional(),
    afterTabId: TabIdSchema.nullable().optional(),
    generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .refine(
    (tab) => tab.profileId === null || !tab.guestContextId,
    "guestContextId is only valid for Guest tabs (profileId === null).",
  );
export type LocalTabDescriptor = z.infer<typeof LocalTabDescriptorSchema>;
export const TabRegisterLocalInputSchema = LocalTabDescriptorSchema.safeExtend({
  runnerId: RunnerIdSchema,
});
export type TabRegisterLocalInput = z.infer<typeof TabRegisterLocalInputSchema>;
export const TabSyncLocalInputSchema = z.strictObject({
  runnerId: RunnerIdSchema,
  tabs: z.array(LocalTabDescriptorSchema).max(tabsMaxPerMutation),
  /**
   * In place of closedTabIds on a Home advertising tab-close-generation-v1. Each closes only a tab
   * whose generation is no later than this one.
   */
  closedTabs: z
    .array(z.strictObject({ tabId: TabIdSchema, generation: z.number().int().positive() }))
    .max(tabsMaxPerMutation)
    .optional(),
  closedTabIds: z
    .array(TabIdSchema)
    .max(tabsMaxPerMutation)
    .refine((ids) => new Set(ids).size === ids.length, "closedTabIds must be unique.")
    .optional(),
  ackedClosedTabIds: z
    .array(TabIdSchema)
    .max(tabsMaxPerMutation)
    .refine((ids) => new Set(ids).size === ids.length, "ackedClosedTabIds must be unique.")
    .optional(),
});
export type TabSyncLocalInput = z.infer<typeof TabSyncLocalInputSchema>;
/** Only the synced rows travel with the full layout. Other devices' rows stay in the catalog. */
export const TabLocalSyncResultSchema = z.object({
  tabs: z.array(TabViewSchema).max(tabsMaxPerMutation),
  layout: TabLayoutViewSchema,
  closeTabIds: z.array(TabIdSchema).max(tabsMaxPerMutation),
});
export type TabLocalSyncResult = z.infer<typeof TabLocalSyncResultSchema>;
export const TabViewerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("page"),
    sessionId: BrowserSessionIdSchema,
    surfaceId: BrowserSurfaceIdSchema,
  }),
  z.object({ kind: z.literal("window"), view: ComputerViewSchema }),
  z.object({ kind: z.literal("phone"), view: ComputerViewSchema }),
  z.object({ kind: z.literal("plugin"), pluginId: PluginIdSchema }),
]);
export type TabViewer = z.infer<typeof TabViewerSchema>;
export const TabBootstrapSchema = z.object({
  tabs: z.array(TabViewSchema).max(1000),
  layout: TabLayoutViewSchema,
  complete: z.boolean(),
});
export type TabBootstrap = z.infer<typeof TabBootstrapSchema>;
export const TabStreamSchema = keyedStreamViewSchema(
  TabViewSchema,
  z.object({ layout: TabLayoutViewSchema }),
  "tabId",
);
export type TabStream = z.infer<typeof TabStreamSchema>;
export const HostTabsSchema = z.object({ type: z.literal("host.tabs"), stream: TabStreamSchema });
const command = { idempotencyKey: z.string().min(1).max(255) };
export const TabCommandSchema = z.discriminatedUnion("type", [
  TabOpenInputSchema.extend({
    ...command,
    type: z.literal("tab.open"),
    /** The person typed this page's address; their browsing history ranks it for completion. */
    typed: z.literal(true).optional(),
  }),
  TabCloseInputSchema.extend({ ...command, type: z.literal("tab.close") }),
  z.strictObject({ ...command, type: z.literal("tab.reopen"), tabId: tabId.optional() }),
  z.strictObject({
    ...command,
    type: z.literal("tab.activate"),
    tabId,
  }),
  PersonTabOrganizeInputSchema.extend({ ...command, type: z.literal("tab.organize") }),
  TabGroupUpdateInputSchema.safeExtend({ ...command, type: z.literal("tab.group.update") }),
  z.strictObject({ ...command, type: z.literal("tab.group.delete"), groupId }),
  /**
   * Closes the group's members, and the group once none is left. With `tabIds`, only those
   * members close: a proposal names the members the person was shown, and one that is no longer
   * in the group refuses the close as changed. Without, the members it has when it runs.
   */
  z.strictObject({
    ...command,
    type: z.literal("tab.group.close"),
    groupId,
    tabIds: z.array(TabIdSchema).max(500).optional(),
  }),
  TabRegisterLocalInputSchema.safeExtend({ ...command, type: z.literal("tab.registerLocal") }),
  TabSyncLocalInputSchema.extend({ ...command, type: z.literal("tab.syncLocal") }),
]);
export type TabCommand = z.infer<typeof TabCommandSchema>;
export const TabCommandResultSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tab.open"),
    tab: TabViewSchema,
    layout: TabLayoutViewSchema,
    viewer: TabViewerSchema.optional(),
  }),
  z.object({
    type: z.literal("tab.reopen"),
    reopenAt: ClosedPositionSchema.strip().optional(),
    tab: TabViewSchema,
    layout: TabLayoutViewSchema,
    viewer: TabViewerSchema.optional(),
  }),
  TabCloseResultSchema.extend({ type: z.literal("tab.close"), layout: TabLayoutViewSchema }),
  z.object({
    type: z.literal("tab.organize"),
    tabs: z.array(TabViewSchema).max(500),
    layout: TabLayoutViewSchema,
  }),
  z.object({
    type: z.literal("tab.group.update"),
    group: TabGroupViewSchema,
    layout: TabLayoutViewSchema,
  }),
  z.object({ type: z.literal("tab.group.delete"), layout: TabLayoutViewSchema }),
  TabCloseResultSchema.extend({
    type: z.literal("tab.group.close"),
    /** Whether the group is gone: false while a member that could not close keeps it. */
    groupClosed: z.boolean(),
    layout: TabLayoutViewSchema,
  }),
  z.object({ type: z.literal("tab.activate"), tab: TabViewSchema, viewer: TabViewerSchema }),
  TabLocalSyncResultSchema.extend({ type: z.literal("tab.registerLocal") }),
  TabLocalSyncResultSchema.extend({ type: z.literal("tab.syncLocal") }),
]);
export type TabCommandResult = z.infer<typeof TabCommandResultSchema>;
export const TabGetInputSchema = z.strictObject({ tabId });
