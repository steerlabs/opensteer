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
  "A pending executionId waits for the person in Needs you; plugin_resume continues it after they answer. Answering it yourself or rerunning the plugin is not possible or safe: earlier effects are not rolled back.";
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
    "Find plugin tools by words in their paths, descriptions and labels; omit query to list a namespace. Approved device data apps (Calendar, Contacts, Reminders, Messages, iPhone Location and Photos) and local servers are plugins too. Returns exact paths, one-line descriptions and input types, with plugins and linked accounts listed once; blocked namespaces and tools carry {code,message,next}. Pass next as the whole input for the following page (null ends). Read tools stay usable when a write needs more access; only the person changes Read-only or Off.",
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
  description:
    "Read full descriptions and TypeScript input/output signatures for exact paths from plugin_search. Unknown paths come back in missing with the closest paths.",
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
  description: `Call plugin tools at exact paths from plugin_search: one {path,input}, or an array of independent calls run concurrently, with results in order. When one result feeds another call or a large result needs filtering, plugin_execute does it in one program. Accounts connect through plugin_account_request, never chat. ${pending}`,
  input: z.strictObject({ ...directInput, calls: z.union([call, z.array(call).min(1).max(100)]) }),
  output: directExecutionOutput,
});
export const plugin_execute = defineAgentTool({
  name: "plugin_execute",
  title: "Run a plugin program",
  access: "write",
  callers: executionCallers,
  openWorld: true,
  description: `Run a short JavaScript program over tools.<plugin>.<tool>() when one result feeds another call or large results should be filtered before reaching you (read opensteer:plugins and its code mode reference). Discover with plugin_search or tools.search, and full signatures with plugin_describe or tools.search.describe({paths}). No filesystem, process or direct network APIs. A blocked plugin returns {kind:'blocked',blocked:{code,message,next}}. ${pending}`,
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
    "Collect or continue an execution by executionId after the person answers in Needs you; approvals and input answers come only from the person. An id belongs to the task or program that started it. Pending means wait, without polling. Interrupted or expired means check current state before new work; rerunning blindly can repeat effects.",
  input: z.strictObject({ ...directInput, executionId: id }),
  output: directExecutionOutput,
});
export const opensteer_plugin_list = defineAgentTool({
  name: "opensteer_plugin_list",
  title: "List plugins",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "List installed plugins with newest versions, account links, agent access and status, and local tools (device data apps and local servers) with tool counts; a server awaiting launch approval appears only here. Pass cursor to continue (null ends); pluginId lists every kept version. Callable tools come from plugin_search.",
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
    "Install without approval from a catalog id, a URL (MCP, OpenAPI or GraphQL) or an Agent home folder of sandboxed TypeScript plugin source (read opensteer:plugins first; pluginId deploys a new version). Build errors and OpenAPI omissions return as data. Installation never links an account.",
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
    "Write a deployed plugin version's source into a new Agent home folder (existing folders are refused); install it with pluginId to deploy an edit.",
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
    "Make an installed earlier version the running one. Rollback changes code, not plugin data; widened credential destinations need the person's consent again.",
  input: z.strictObject({ pluginId: id, versionId: id }),
  output: z.object({ ok: z.literal(true) }),
});
export const opensteer_plugin_remove = defineAgentTool({
  name: "opensteer_plugin_remove",
  title: "Remove a plugin",
  access: "settings",
  callers: ["run", "program"],
  destructive: true,
  description:
    "Remove an installed plugin. Other plugins' access and account links are unaffected.",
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
    "Ask the person in Needs you to connect or link an account to a plugin requirement. Linking always needs their approval, even to reuse a saved account; credentials never pass through you. Pending is not permission: continue other work and do not repeat the request.",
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
    "Find plugins to install by service name or purpose, with catalog ids, one-line descriptions and required account methods. Pass cursor to continue (null ends). Install with opensteer_plugin_install.",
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
    "List live plugin skills with {} or {app:namespace}; read one with {app,name} and a referenced file with {app,name,file}. These skills may depend on linked accounts; a read never links one.",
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
    "Read a plugin's schedules and runs, workflow declarations and runs (newest first, page with the returned cursor), or webhook subscriptions. The first page carries definitions with names and input schemas; null means current definitions could not be evaluated, while durable runs stay readable. Run outputs show only to your own tasks while the plugin is on. Reads start nothing and reveal no webhook secrets.",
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
    "Configure a declared schedule or run it now, start or stop a workflow, or remove a webhook subscription, using identities from plugin_resources. A workflow start needs a unique key; reusing it recovers the same start. Manual provider cleanup, scheduled approvals, webhook secret setup and account links stay with the person.",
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
