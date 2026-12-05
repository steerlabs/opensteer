import { BlockedSchema } from "@opensteer/core";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { directInput, directOutput } from "./tabs.js";

const id = z.string().min(1).max(256);
const json = z.json();
const object = z.record(z.string(), json);
const searchInput = z.strictObject({
  query: z.string().max(2000).optional(),
  namespace: id.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().nonnegative().optional(),
});
const executionOutput = z.object({
  executionId: id,
  status: z.enum(["pending", "completed", "cancelled", "expired", "interrupted", "failed"]),
  requestId: id.optional(),
  result: json.optional(),
  reason: z.string().optional(),
  next: z.string(),
  truncated: z.literal(true).optional(),
});
const pending =
  "On pending executionId, wait for the person in Needs you, then call plugin_resume (never answer or rerun; earlier effects persist).";
const discoveryCallers = ["run", "program", "connection"] as const;
const executionCallers = ["run", "program", "connection"] as const;
const directExecutionOutput = z
  .object({
    ...executionOutput.partial().shape,
    ...directOutput,
    taskId: directOutput.taskId.unwrap(),
    operationId: directOutput.operationId.unwrap(),
    status: executionOutput.shape.status.or(z.literal("unknown")),
    next: executionOutput.shape.next.optional(),
  })
  .or(executionOutput);

export const pluginResumeConnectionOutput = executionOutput
  .extend({ status: z.literal("pending"), taskId: directOutput.taskId.unwrap() })
  .or(directExecutionOutput);
export const plugin_search = defineAgentTool({
  name: "plugin_search",
  title: "Find plugin tools",
  access: "read",
  callers: discoveryCallers,
  description:
    "Search plugin, device data app (Calendar, Contacts, Reminders, Messages, iPhone Location/Photos) and local server tools. Returns exact paths, input types, namespaces, linked accounts, and blocked {code,message,next}. Pass next as input to page. Read tools stay usable when writes need access; Read-only/Off is person-only.",
  input: searchInput,
  output: z.object({
    items: z.array(
      z.object({
        path: id,
        description: z.string(),
        input: z.string().optional(),
        inputTruncated: z.literal(true).optional(),
        blocked: BlockedSchema.optional(),
      }),
    ),
    namespaces: z.array(object),
    remaining: z.number(),
    next: searchInput.nullable(),
    unavailableApps: z
      .array(z.object({ app: id, name: z.string(), reason: z.string(), blocked: BlockedSchema }))
      .optional(),
  }),
});
export const plugin_describe = defineAgentTool({
  name: "plugin_describe",
  title: "Describe plugin tools",
  access: "read",
  callers: discoveryCallers,
  description: "Full descriptions and TypeScript signatures for exact paths from plugin_search.",
  input: z.strictObject({ paths: z.array(id).min(1).max(100) }),
  output: z.object({
    items: z.array(
      z.object({
        path: id,
        description: z.string(),
        signature: z.string().optional(),
        blocked: BlockedSchema.optional(),
      }),
    ),
    namespaces: z.array(object),
    missing: z.array(z.object({ path: id, matches: z.array(z.string()) })),
    unavailableApps: z
      .array(z.object({ app: id, name: z.string(), reason: z.string(), blocked: BlockedSchema }))
      .optional(),
  }),
});
const call = z.strictObject({ path: id, input: json });
export const plugin_call = defineAgentTool({
  name: "plugin_call",
  title: "Call plugin tools",
  access: "write",
  callers: executionCallers,
  openWorld: true,
  description: `Call one {path,input} or an array concurrently at exact paths from plugin_search. Accounts connect via plugin_account_request; never collect secrets in chat. ${pending}`,
  input: z.strictObject({ ...directInput, calls: z.union([call, z.array(call).min(1).max(100)]) }),
  output: directExecutionOutput,
});
export const plugin_execute = defineAgentTool({
  name: "plugin_execute",
  title: "Run a plugin program",
  access: "write",
  callers: executionCallers,
  openWorld: true,
  description: `Run JavaScript over tools.<plugin>.<tool>() to chain calls or filter large results (read opensteer:plugins code mode). No fs, process or direct network APIs. Blocked returns {kind:'blocked',blocked:{code,message,next}}. ${pending}`,
  input: z.strictObject({
    ...directInput,
    namespace: id.optional(),
    code: z.string().min(1).max(65536),
  }),
  output: directExecutionOutput,
});
export const plugin_resume = defineAgentTool({
  name: "plugin_resume",
  title: "Resume a plugin execution",
  access: "write",
  callers: executionCallers,
  description:
    "Resume an execution by executionId after the person answers in Needs you (never supply approvals/input yourself). Pending = wait without polling; interrupted/expired = check state before retrying.",
  input: z.strictObject({ ...directInput, executionId: id }),
  output: directExecutionOutput,
});
export const opensteer_plugin_list = defineAgentTool({
  name: "opensteer_plugin_list",
  title: "List plugins",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "List installed plugins (versions, links, access, status) and local tools (device data apps, local servers; unapproved servers appear only here). Pass pluginId for all kept versions.",
  input: z.strictObject({
    pluginId: id.optional(),
    cursor: z.string().min(1).max(2048).optional(),
  }),
  output: z.object({
    local: z.array(
      z.object({
        id,
        name: z.string(),
        slug: z.string(),
        access: z.enum(["all", "read-only"]),
        status: z.enum(["active", "unavailable"]),
        blocked: BlockedSchema.optional(),
        toolCount: z.number().int().nonnegative(),
        readOnlyToolCount: z.number().int().nonnegative(),
      }),
    ),
    plugins: z.array(
      z.object({
        id,
        name: z.string(),
        slug: z.string(),
        activeVersion: z.string().nullable(),
        versions: z.array(z.object({ id, active: z.boolean() })),
        versionCount: z.number().int().nonnegative(),
        requirements: z.record(
          z.string(),
          z.object({ scope: z.enum(["app", "user"]), provider: z.string() }),
        ),
        access: z.enum(["all", "read-only"]),
        links: z.array(
          z.object({ requirement: z.string(), scope: z.string(), account: z.string() }),
        ),
        status: z.string(),
        blocked: BlockedSchema.optional(),
      }),
    ),
    cursor: z.string().nullable(),
    pluginsUnavailable: z.literal(true).optional(),
  }),
});
export const opensteer_plugin_install = defineAgentTool({
  name: "opensteer_plugin_install",
  title: "Install a plugin",
  access: "settings",
  callers: ["run", "program"],
  description:
    "Install without approval from catalogId, URL (mcp/openapi/graphql), or an Agent home TypeScript plugin folder (pass pluginId to deploy a new version; read opensteer:plugins first). Never links an account.",
  input: z.strictObject({
    source: z.enum(["catalog", "mcp", "openapi", "graphql", "folder"]),
    catalogId: id.optional(),
    url: z.url().optional(),
    name: id.optional(),
    directory: z.string().min(1).max(4096).optional(),
    pluginId: id.optional(),
  }),
  output: z.object({
    status: z.enum(["installed", "build-error"]),
    plugin: object.optional(),
    version: object.optional(),
    error: object.optional(),
    warnings: z.array(z.string()).optional(),
    next: z.string().optional(),
  }),
});
export const opensteer_plugin_export = defineAgentTool({
  name: "opensteer_plugin_export",
  title: "Export plugin source",
  access: "settings",
  callers: ["run", "program"],
  description:
    "Export a deployed plugin version's source to a new Agent home folder (refuses existing folders).",
  input: z.strictObject({
    pluginId: id,
    versionId: id.optional(),
    directory: z.string().min(1).max(4096),
  }),
  output: z.object({ directory: z.string(), files: z.number().int(), next: z.string() }),
});
export const opensteer_plugin_activate = defineAgentTool({
  name: "opensteer_plugin_activate",
  title: "Activate a plugin version",
  access: "settings",
  callers: ["run", "program"],
  description:
    "Activate an earlier plugin version (code only, not data; widened credential hosts require new consent).",
  input: z.strictObject({ pluginId: id, versionId: id }),
  output: z.object({ ok: z.literal(true) }),
});
export const opensteer_plugin_remove = defineAgentTool({
  name: "opensteer_plugin_remove",
  title: "Remove a plugin",
  access: "settings",
  callers: ["run", "program"],
  destructive: true,
  description: "Remove an installed plugin.",
  input: z.strictObject({ pluginId: id }),
  output: z.object({ ok: z.literal(true) }),
});
export const plugin_account_request = defineAgentTool({
  name: "plugin_account_request",
  title: "Request a plugin account",
  access: "read",
  callers: ["run", "program"],
  opensRequest: true,
  description:
    "Ask the person in Needs you to connect/link an account to a plugin requirement (always requires approval, even for saved accounts). Never collect/link credentials yourself; pending grants nothing.",
  input: z.strictObject({
    pluginId: id,
    requirement: id,
    scope: z.enum(["app", "user"]),
    reason: z.string().min(1).max(4000),
  }),
  output: z.object({ status: z.string(), requestId: id, next: z.string() }),
});
export const opensteer_plugin_catalog = defineAgentTool({
  name: "opensteer_plugin_catalog",
  title: "Find catalog plugins",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "Search installable catalog plugins by service or purpose; install returned ids with opensteer_plugin_install.",
  input: z.strictObject({
    search: z.string().max(2000).optional(),
    cursor: id.optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
  output: z.object({
    items: z.array(
      z.object({ id, name: z.string(), description: z.string(), accounts: z.array(z.string()) }),
    ),
    cursor: z.string().nullable(),
  }),
});
export const plugin_skills = defineAgentTool({
  name: "plugin_skills",
  title: "Read plugin skills",
  access: "read",
  callers: discoveryCallers,
  description:
    "List/read live plugin skills: {} lists all, {app} lists a namespace, {app,name} reads a skill, {app,name,file} reads a reference. Never links accounts.",
  input: z.strictObject({
    app: id.optional(),
    name: id.optional(),
    file: id.optional(),
    version: id.optional(),
    revision: id.optional(),
  }),
  output: json,
});
export const plugin_resources = defineAgentTool({
  name: "plugin_resources",
  title: "Read plugin background work",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "Read a plugin's schedules, workflows (newest first; page with cursor) or webhooks. First page includes definitions (null if eval failed). Never starts work or reveals secrets; scheduled approvals and manual webhook setup/cleanup are person-only.",
  input: z.strictObject({
    pluginId: id,
    resource: z.enum(["schedules", "workflows", "webhooks"]),
    cursor: z.string().max(512).optional(),
  }),
  output: json,
});
export const opensteer_plugin_resource_update = defineAgentTool({
  name: "opensteer_plugin_resource_update",
  title: "Manage plugin background work",
  access: "settings",
  callers: ["run", "program"],
  openWorld: true,
  description:
    "Configure/run a plugin schedule, start/stop a workflow, or remove a webhook (read plugin_resources first). workflow.start key is idempotent. Manual cleanup, scheduled approvals, webhook secrets and account links are person-only.",
  input: z.strictObject({
    pluginId: id,
    change: z.discriminatedUnion("action", [
      z.strictObject({
        action: z.literal("schedule.configure"),
        schedule: id,
        enabled: z.boolean(),
      }),
      z.strictObject({ action: z.literal("schedule.run"), schedule: id, scheduleId: id }),
      z.strictObject({ action: z.literal("workflow.start"), workflow: id, input: json, key: id }),
      z.strictObject({ action: z.literal("workflow.stop"), runId: id }),
      z.strictObject({ action: z.literal("webhook.remove"), webhookId: id }),
    ]),
  }),
  output: json,
});
export const pluginTools = [
  plugin_search,
  opensteer_plugin_catalog,
  plugin_skills,
  plugin_resources,
  opensteer_plugin_resource_update,
  plugin_describe,
  plugin_call,
  plugin_execute,
  plugin_resume,
  opensteer_plugin_list,
  opensteer_plugin_install,
  opensteer_plugin_export,
  opensteer_plugin_activate,
  opensteer_plugin_remove,
  plugin_account_request,
] as const;
