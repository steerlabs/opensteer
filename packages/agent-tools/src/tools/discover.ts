import {
  BlockedSchema,
  ThreadIdSchema,
  TabGroupIdSchema,
  PluginAccountAccessViewSchema,
  PluginAccountIdSchema,
} from "@opensteer/core";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";

const item = z.object({
  id: z.string(),
  kind: z.enum([
    "browser-profile",
    "app",
    "phone",
    "plugin",
    "task",
    "tab",
    "device",
    "tool",
    "document",
  ]),
  name: z.string(),
  use: z.object({
    tool: z.enum(["discover", "browser_use", "computer_use", "plugin_call", "opensteer_task_read"]),
    argument: z.string(),
    value: z.string(),
    computerId: z.string().optional(),
  }),
  computer: z.string().optional(),
  phoneSetup: z
    .object({
      location: z.string(),
      driverRunnerName: z.string().optional(),
    })
    .optional(),
  appId: z.string().optional(),
  groupId: TabGroupIdSchema.optional(),
  pluginId: z.string().optional(),
  requirements: z
    .record(z.string(), z.object({ scope: z.enum(["app", "user"]), provider: z.string() }))
    .optional(),
  accountAccess: PluginAccountAccessViewSchema.nullable().optional(),
  accounts: z
    .array(
      z.object({
        accountId: PluginAccountIdSchema,
        requirement: z.string().optional(),
        label: z.string().optional(),
        access: z.enum(["read", "read-write"]),
      }),
    )
    .max(100)
    .optional(),
  reachable: z.boolean().optional(),
  access: z.enum(["read-only", "read-write"]).optional(),
  status: z.string().optional(),
  description: z.string().optional(),
  input: z.string().optional(),
  signature: z.string().optional(),
  blocked: BlockedSchema.optional(),
  text: z.string().optional(),
  revision: z.string().optional(),
  untrusted: z.literal(true).optional(),
});

export type DiscoverItem = z.output<typeof item>;

export const discover = defineAgentTool({
  name: "discover",
  title: "Discover shared resources",
  description:
    "Find what is shared with you. Pass back an id to see details, or the cursor for more.",
  input: z.strictObject({
    id: z.string().optional(),
    query: z.string().trim().min(1).max(200).optional(),
    cursor: z.string().optional(),
    taskId: ThreadIdSchema.optional().describe("Ignored. Kept so older prompts still work."),
  }),
  output: z.object({
    item: item.optional(),
    items: z.array(item).optional(),
    nextCursor: z.string().nullable().optional(),
    status: z.enum(["completed", "pending", "failed", "unknown"]).optional(),
    operationId: z.string().optional(),
    next: z.string().optional(),
    requestId: z.string().nullable().optional(),
    summary: z.record(z.string(), z.unknown()).nullable().optional(),
    replayed: z.literal(true).optional(),
    error: z
      .object({
        code: z.enum(["not_found", "invalid_input"]),
        message: z.string(),
        next: z.null(),
      })
      .optional(),
  }),
  access: "read",
  callers: ["connection"],
});
