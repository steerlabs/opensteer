import { z } from "zod";
import {
  AgentOperationIdSchema,
  RequestIdSchema,
  TabViewSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import { AgentLinkSchema } from "./agent-links.js";
import { defineAgentTool } from "../registry.js";
import {
  TabCloseInputSchema,
  TabCloseResultSchema,
  TabGroupUpdateInputSchema,
  TabGroupUpdateResultSchema,
  TabListInputSchema,
  TabListResultSchema,
  TabOpenInputSchema,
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
export const tab_open = defineAgentTool({
  name: "tab_open",
  title: "Open a tab",
  description:
    "Open a website, desktop window, phone screen or plugin page in the shared tab list. A profile stays on its home computer. Use windowId from computer_use or an approved bundleId for Mac apps. Phone screens and plugin pages reuse their tab. Use the returned tabId with tab tools and show_to_person.",
  advertisedInputSchema: z.toJSONSchema(
    TabOpenInputSchema.extend({
      operationKey: directInput.operationKey.describe("Identifies a repeated open command."),
    }),
    { io: "input" },
  ),
  input: TabOpenInputSchema.extend(directInput),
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
export const tab_close = defineAgentTool({
  name: "tab_close",
  title: "Close tabs",
  description:
    "Remove entries from the shared tab list. The underlying program keeps running. The result includes successes and per-tab errors. Use opensteer_plugin_stop to stop a plugin server.",
  advertisedInputSchema: z.toJSONSchema(
    TabCloseInputSchema.extend({
      operationKey: directInput.operationKey.describe("Identifies a repeated close command."),
    }),
    { io: "input" },
  ),
  input: TabCloseInputSchema.extend(directInput),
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
