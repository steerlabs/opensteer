import { z } from "zod";
import {
  AgentOperationIdSchema,
  RequestIdSchema,
  TabViewSchema,
  ThreadIdSchema,
} from "@opensteer/core";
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
/** A connected agent's direct call: which of its tasks it belongs to, and why it is made. */
export const directInput = {
  operationId: AgentOperationIdSchema.optional().describe("Connected agents only."),
  operationKey: z.string().trim().min(1).max(200).optional().describe("Connected agents only."),
  taskId: ThreadIdSchema.optional().describe("Connected agents only."),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe("Connected agents only; shown if approval is asked."),
};
/** What a connected agent's direct call reports beside the tool's own result. */
export const directOutput = {
  taskId: ThreadIdSchema.optional(),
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
    "Find the person's page, window, phone and app tabs, including asleep and unavailable ones, 50 per page in workspace order (keep query and kind with nextCursor). query matches title, URL, group, profile, app or computer name. Groups grant no access.",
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
    "Open a website, exact desktop window, phone screen or published app in the person's tab list without moving their view. A profile stays on its home computer; Guest defaults to the Home computer. bundleId opens or launches that approved app and binds its chosen window. Phone and app targets reuse their one tab.",
  input: TabOpenInputSchema.extend(directInput),
  output: TabOpenResultSchema.partial().extend({ ...directOutput, tab: AgentTabSchema.optional() }),
  access: "write",
  callers: ["run", "program"] as const,
  capability: "tabs",
});
export const tab_close = defineAgentTool({
  name: "tab_close",
  title: "Close tabs",
  description:
    "Remove entries from the person's tab list. Nothing they show quits or stops: not a desktop app, a phone, agent work or an app server (app_stop stops a server). failed lists per-tab errors.",
  input: TabCloseInputSchema.extend(directInput),
  output: TabCloseResultSchema.partial().extend(directOutput),
  access: "write",
  callers: ["run", "program"] as const,
  capability: "tabs",
});
export const tab_organize = defineAgentTool({
  name: "tab_organize",
  title: "Organize tabs",
  description:
    "Move tabs into an existing group, a new named group or no group (null); kinds can mix. tabIds gives their order; beforeTabId inserts before that tab (omit to append). Passing all of a group's tabIds with its groupId moves the whole group. A stale destination fails without moving anything.",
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
    "Rename, recolor, collapse or expand a tab group. Collapsing does not close tabs or stop work.",
  input: TabGroupUpdateInputSchema,
  output: TabGroupUpdateResultSchema,
  access: "write",
  callers: ["run", "program"] as const,
  capability: "tabs",
});
export const tabTools = [tab_list, tab_open, tab_close, tab_organize, tab_group_update] as const;
