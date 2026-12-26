import { z } from "zod";
import {
  AgentOperationIdSchema,
  BrowserProfileIdSchema,
  DeviceIdSchema,
  PageOpenUrlSchema,
  PluginIdSchema,
  RequestIdSchema,
  TabIdSchema,
  TabTargetSchema,
  TabViewSchema,
  ThreadIdSchema,
  WindowIdSchema,
  type TabTarget,
} from "@opensteer/core";
import { AgentLinkSchema } from "./agent-links.js";
import { defineAgentTool } from "../registry.js";
import {
  TabCloseResultSchema,
  TabGroupUpdateInputSchema,
  TabGroupUpdateResultSchema,
  TabListInputSchema,
  TabIdsSchema,
  TabListResultSchema,
  TabOpenResultSchema,
  TabOrganizeInputSchema,
  TabOrganizeResultSchema,
} from "@opensteer/protocol";
/**
 * A connected agent's direct call: its receipt and why it is made. Direct work belongs to no task;
 * a taskId is accepted and ignored.
 */
export const directInput = {
  operationId: AgentOperationIdSchema.optional().describe("Connected agents only."),
  operationKey: z.string().trim().min(1).max(200).optional().describe("Connected agents only."),
  taskId: ThreadIdSchema.optional().describe("Ignored. Kept so older prompts still work."),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe("Connected agents only; shown if approval is asked."),
};
export const scriptInput = {
  ...directInput,
  operationKey: directInput.operationKey.describe(
    "Use the Request ID to resume an approved script once. Connected agents can also supply their own key.",
  ),
  reason: directInput.reason.describe(
    "Why this change is needed. Shown to the person during review.",
  ),
};
/** What a connected agent's direct call reports beside the tool's own result. */
export const directOutput = {
  operationId: AgentOperationIdSchema.optional(),
  status: z.enum(["completed", "pending", "failed", "unknown"]).optional(),
  requestId: RequestIdSchema.nullable().optional(),
  next: z.string().max(500).optional(),
  summary: z.record(z.string(), z.unknown()).nullable().optional(),
};
const AgentTabSchema = z.union([
  TabViewSchema,
  z.strictObject(TabViewSchema.shape).omit({ computer: true }),
]);

export const tab_list = defineAgentTool({
  name: "tab_list",
  title: "List tabs",
  description:
    "Find the person's page, window, phone and plugin tabs, including asleep and unavailable tabs. Query matches title, URL, group, profile, app or computer name. Results follow workspace order, 50 per page; keep query and kind when using nextCursor. Groups organize tabs and grant no access. pinnedTabIds names the tabs the person pinned: work in them, but they cannot be closed or moved. Use tab_open to open a target, Browser Harness openPage(tabId) for pages, or computer_use tab(tabId) for windows and phones.",
  advertisedInputSchema: z.toJSONSchema(TabListInputSchema, { io: "input" }),
  input: TabListInputSchema.extend(directInput),
  output: TabListResultSchema.partial().extend({
    ...directOutput,
    tabs: z.array(AgentTabSchema).max(50).optional(),
  }),
  access: "read",
  callers: ["run", "program", "connection"] as const,
  capability: "tabs",
});
/** Which field is given says what to open, so no kind stands beside it. */
const tabOpenFields = {
  url: PageOpenUrlSchema.optional().describe(
    "Page to open. Without a profileId it does not get the person's sign-ins.",
  ),
  profileId: BrowserProfileIdSchema.optional().describe(
    "Opens the page with this profile's sign-ins, on its home computer. From browser_profile_list.",
  ),
  viewport: z
    .strictObject({
      width: z.number().int().min(1).max(8192),
      height: z.number().int().min(1).max(8192),
    })
    .optional(),
  windowId: WindowIdSchema.optional().describe(
    "Window from computer_use app.windows(), with its computerId.",
  ),
  bundleId: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe("Approved app from computer_use apps(), with its computerId. Binds one window."),
  pluginId: PluginIdSchema.optional().describe(
    "Plugin whose page to open, from opensteer_plugin_list or opensteer_plugin_publish.",
  ),
  computerId: DeviceIdSchema.optional().describe(
    "From computer_list. Alone, it opens that phone's screen. A page needs none.",
  ),
};
const { operationKey } = directInput;
const TabOpenFieldsSchema = z.strictObject({
  ...tabOpenFields,
  ...directInput,
  // How the tool was written up to 0.1.219, in Runners and saved scripts. Remove after 31 March 2027.
  target: z.unknown().optional(),
});

function checkTabOpen(input: z.output<typeof TabOpenFieldsSchema>, ctx: z.RefinementCtx): void {
  const refuse = (message: string) => ctx.addIssue({ code: "custom", message });
  const { url, profileId, viewport, windowId, bundleId, pluginId, computerId } = input;
  const things = [url, windowId, bundleId, pluginId].filter((thing) => thing !== undefined).length;
  if (input.target !== undefined) {
    if (
      things ||
      profileId ||
      viewport ||
      computerId ||
      !TabTargetSchema.safeParse(input.target).success
    )
      refuse(
        "Leave out target and kind: tab_open takes the fields themselves, as in { url, profileId }.",
      );
  } else if (things > 1 || (!things && !computerId))
    refuse("Give one thing to open: url, windowId, bundleId, pluginId, or a phone's computerId.");
  else if (url === undefined) {
    if (profileId || viewport) refuse("profileId and viewport need a url.");
    if ((windowId || bundleId) && !computerId) refuse("Give the window's computerId as well.");
    if (pluginId && computerId) refuse("A plugin's page takes no computerId.");
  } else if (profileId && computerId)
    refuse("A profile opens on its home computer. Leave out computerId.");
}
/** The Home's own name for what a call of tab_open opens. */
export function tabOpenTarget(input: z.output<typeof TabOpenFieldsSchema>): TabTarget {
  const {
    target,
    operationId: _id,
    operationKey: _key,
    taskId: _task,
    reason: _reason,
    ...fields
  } = input;
  const { url, profileId, pluginId, windowId, bundleId } = fields;
  const kind = url ? "page" : pluginId ? "plugin" : windowId || bundleId ? "window" : "phone";
  const signedOut = url && !profileId ? { guest: true } : {};
  return TabTargetSchema.parse(target ?? { kind, ...fields, ...signedOut });
}
/** Said of a page nobody chose sign-ins for: the wrong one can look right. */
export function guestPageHint(input: z.output<typeof TabOpenFieldsSchema>): string | undefined {
  return input.url && !input.profileId
    ? "Without a profileId, a page does not get the person's sign-ins. If the task is about their account, open it with one from browser_profile_list."
    : undefined;
}
export const tab_open = defineAgentTool({
  name: "tab_open",
  title: "Open a tab",
  description:
    "Open a page, desktop window, phone screen or plugin page in the shared tab list. A page gets the person's sign-ins only with a profileId. Phone screens and plugin pages reuse their tab. Use the returned tabId with tab tools and show_to_person.",
  advertisedInputSchema: z.toJSONSchema(
    z.strictObject({
      ...tabOpenFields,
      operationKey: operationKey.describe("Identifies a repeated open command."),
    }),
    { io: "input" },
  ),
  input: TabOpenFieldsSchema.superRefine(checkTabOpen),
  output: TabOpenResultSchema.partial().extend({
    tab: AgentTabSchema.optional(),
    status: z
      .enum([
        "done",
        "pending",
        "running",
        "failed",
        "unknown",
        "declined",
        "withdrawn",
        "closed",
        "person-says-done",
        "done-by-person",
      ])
      .optional(),
    requestId: RequestIdSchema.optional(),
    link: AgentLinkSchema.optional(),
    waitingFor: z.enum(["approval", "person-action"]).optional(),
    onPending: z.enum(["hold", "notify", "return"]).optional(),
    code: z.string().optional(),
    message: z.string().optional(),
    next: z.string().optional(),
  }),
  access: "write",
  callers: ["run", "program"] as const,
  capability: "tabs",
});
const closedTabId = TabIdSchema.describe("From tab_list or tab_open.");
export const tab_close = defineAgentTool({
  name: "tab_close",
  title: "Close a tab",
  description:
    "Remove one tab from the shared tab list. Its program keeps running; use opensteer_plugin_stop to stop a plugin server.",
  advertisedInputSchema: z.toJSONSchema(
    z.strictObject({
      tabId: closedTabId,
      operationKey: operationKey.describe("Identifies a repeated close command."),
    }),
    { io: "input" },
  ),
  input: z
    .strictObject({
      tabId: closedTabId.optional(),
      // How the tool was written up to 0.1.219, in Runners and saved scripts. Remove after 31 March 2027.
      tabIds: TabIdsSchema.optional(),
      ...directInput,
    })
    .refine(({ tabId, tabIds }) => !tabId !== !tabIds, "Give the tabId of one tab."),
  output: TabCloseResultSchema.extend({
    status: z.enum(["completed", "partial", "failed"]),
    next: z.string(),
  }),
  access: "write",
  callers: ["run", "program"] as const,
  capability: "tabs",
});
export const tab_organize = defineAgentTool({
  name: "tab_organize",
  title: "Organize tabs",
  description:
    "Move tabs into an existing group, a new named group, or no group (null). All kinds can mix. tabIds gives their order. beforeTabId inserts before a destination tab; omit it to append. To move a whole group, pass all of its tabIds with its groupId; beforeTabId then places the group before that tab. Get IDs from tab_list. A stale destination fails without moving anything.",
  input: TabOrganizeInputSchema,
  output: TabOrganizeResultSchema,
  access: "write",
  callers: ["run", "program"] as const,
  capability: "tabs",
});
export const tab_group_update = defineAgentTool({
  name: "tab_group_update",
  title: "Update a tab group",
  description:
    "Rename, recolor, collapse or expand a tab group from tab_list. Supply at least one changed field. Collapsing changes the shared list; it does not close tabs or stop work.",
  input: TabGroupUpdateInputSchema,
  output: TabGroupUpdateResultSchema,
  access: "write",
  callers: ["run", "program"] as const,
  capability: "tabs",
});
export const tabTools = [tab_list, tab_open, tab_close, tab_organize, tab_group_update] as const;
