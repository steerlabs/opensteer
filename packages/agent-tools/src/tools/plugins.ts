import { BlockedSchema } from "@opensteer/core";
import { PluginCommandSchema, PluginInstallSourceSchema } from "@opensteer/protocol";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { opensteer_command } from "./commands.js";
import { directInput, directOutput } from "./tabs.js";

const id = z.string().min(1).max(256);
const json = z.json();
const object = z.record(z.string(), json);
const searchInput = z.strictObject({
  query: z.string().max(2000).optional(),
  namespace: id.optional(),
  limit: z.number().int().min(1).max(100).optional().describe("At most 100. Page with next."),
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
  "If the plugin returns a pending executionId, wait for the person to answer in Needs you, then use plugin_resume with that id. Never answer it yourself or rerun the plugin. Earlier effects are not rolled back.";
const discoveryCallers = ["run", "program", "connection"] as const;
const executionCallers = ["run", "program", "connection"] as const;
const directExecutionOutput = z
  .object({
    ...executionOutput.partial().shape,
    ...directOutput,
    operationId: directOutput.operationId.unwrap(),
    status: executionOutput.shape.status.or(z.literal("unknown")),
    next: executionOutput.shape.next.optional(),
  })
  .or(executionOutput);

export const pluginResumeConnectionOutput = executionOutput
  .extend({ status: z.literal("pending") })
  .or(directExecutionOutput);
export const plugin_search = defineAgentTool({
  name: "plugin_search",
  title: "Find plugin tools",
  access: "read",
  callers: discoveryCallers,
  description:
    "Find tools by path, description or label. Results show exact paths, inputs, linked accounts and any action needed before a call. Use the paths with plugin_call or plugin_describe. Filter by namespace or pass the next input to continue. Device data tools appear under their own namespaces.",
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
    "Read the whole description and TypeScript signature, including input and output types, for exact paths from plugin_search. Blocked tools explain why. Unknown paths appear in missing with closest paths.",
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
  description: `Call plugin tools at exact paths from plugin_search. Pass one {path,input} as calls, or an array of independent calls to run concurrently; results keep that order with ok and value or error. Keep apps 2 plugins in a separate batch from other targets. Use plugin_execute when output feeds another call or to filter large results. Connected agents call one plugin per operation. Accounts connect through access_request; never collect secrets in chat. ${pending}`,
  input: z.strictObject({ ...directInput, calls: z.union([call, z.array(call).min(1).max(100)]) }),
  output: directExecutionOutput,
});
export const plugin_execute = defineAgentTool({
  name: "plugin_execute",
  title: "Run a plugin program",
  access: "write",
  callers: executionCallers,
  openWorld: true,
  description: `Run a short JavaScript program over tools.<plugin>.<tool>() when one result feeds another call or large results should be filtered before reaching you. For one or a few independent calls use plugin_call. Discover with plugin_search or tools.search, and full signatures with plugin_describe or tools.search.describe({paths}). See opensteer:plugins for code mode. Name namespaces explicitly and keep apps 2 plugins in separate programs from other targets. A blocked plugin setting returns {kind:'blocked',blocked:{code,message,next}}. Return only the result needed. Connected agents supply the one plugin namespace the program may use, as shown by plugin_search. No filesystem, process or direct network APIs. ${pending}`,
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
    "Collect or continue an execution by executionId after the person answers in Needs you. Pass no approval or input answer; only the person can provide those. An id belongs to the task, program or connected agent that started it. Pending means wait, without polling. Interrupted or expired means check current state before starting any new work; never rerun blindly.",
  input: z.strictObject({ ...directInput, executionId: id }),
  output: directExecutionOutput,
});
const versionNumber = z.number().int().positive();
const installedPlugin = z.object({
  id,
  name: z.string(),
  slug: z.string().nullable(),
  version: versionNumber.nullable(),
  hasPage: z.boolean(),
  server: z
    .object({
      computerId: z.string().nullable(),
      state: z.string(),
      localUrl: z.string().optional(),
    })
    .nullable(),
  versions: z.array(z.object({ version: versionNumber, active: z.boolean() })),
  versionCount: z.number().int().nonnegative(),
  access: z.enum(["all", "read-only"]),
  toolCount: z.number().int().nonnegative().optional(),
});
export const opensteer_plugin_list = defineAgentTool({
  name: "opensteer_plugin_list",
  title: "List plugins",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "List installed plugins you can reach. An app is a plugin with a page: pass hasPage true for those. Filter by name with query, or pass a plugin ID to see its versions. Pass the returned cursor to continue. Use the tool namespace (slug) with plugin_search. When details say load on use, use plugin_describe to check a tool's readiness. A server shows its computer and state, and a page server its localUrl to call from that computer.",
  input: z.strictObject({
    pluginId: id.optional(),
    hasPage: z.boolean().optional(),
    query: z.string().trim().min(1).max(200).optional(),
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
      installedPlugin
        .extend({
          requirements: z.record(
            z.string(),
            z.object({ scope: z.enum(["app", "user"]), provider: z.string() }),
          ),
          links: z.array(
            z.object({ requirement: z.string(), scope: z.string(), account: z.string() }),
          ),
          status: z.string(),
          blocked: BlockedSchema.optional(),
        })
        .or(installedPlugin.extend({ details: z.literal("load on use") })),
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
    "Install from a catalog ID or an MCP, OpenAPI or GraphQL URL. Use opensteer_plugin_publish for your own code. Installation leaves accounts unlinked. Build errors and import warnings are returned with the result.",
  input: z.strictObject({ source: PluginInstallSourceSchema }),
  output: opensteer_command.output,
});
const fakeUser = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u);
const fakeFields = z.record(id, z.string().max(4096));
export const opensteer_plugin_try = defineAgentTool({
  name: "opensteer_plugin_try",
  title: "Try a plugin draft",
  callers: ["run", "program"],
  capability: "apps",
  access: "write",
  readsOnly: (input) => !input.allowNetwork,
  openWorld: true,
  description:
    "Build an apps 2 sandbox folder in Agent home. List tools and accounts, run calls in order or run a named job once, and discard everything. Use fake accounts only (slot or slot:user, append #id for many). Calls use bare names and default to user test. Reports whether approval would be needed. Offline by default. allowNetwork permits real public requests and package downloads in Auto or Full access.",
  input: z.strictObject({
    path: z.string().min(1).max(4096),
    calls: z
      .array(
        z.union([
          z.strictObject({ tool: id, input: object, as: fakeUser.optional() }),
          z.strictObject({ job: id }),
        ]),
      )
      .max(20)
      .optional(),
    accounts: z.record(id, z.union([z.string().min(1).max(4096), fakeFields])).optional(),
    settings: fakeFields.optional(),
    allowNetwork: z.boolean().optional(),
  }),
  output: json,
});
const publishCommand = PluginCommandSchema.options[0];
export const opensteer_plugin_publish = defineAgentTool({
  name: "opensteer_plugin_publish",
  title: "Publish a plugin",
  access: "write",
  callers: ["run", "program"],
  capability: "apps",
  description:
    "Publish a sandbox, a page, a server, or a combination. New sandbox code uses apps 2 and Effect 4 with a separate pages part for any page. For an update, keep the format and pass pluginId. Choose pageSource when several parts serve a page. Read opensteer:plugins for source paths, PORT, persistent data and connection grants. A version with a page shows a card in this task; one without shows nothing to open. Use tab_open with kind plugin to open a page.",
  input: publishCommand.omit({ type: true, idempotencyKey: true }),
  output: opensteer_command.output,
});
export const opensteer_plugin_start = defineAgentTool({
  name: "opensteer_plugin_start",
  title: "Start a plugin server",
  access: "write",
  callers: ["run", "program"],
  capability: "apps",
  description:
    "Start the plugin server on its assigned computer. It remains running until stopped or its authority ends. Opening its page does not start it.",
  input: z.strictObject({ pluginId: id }),
  output: opensteer_command.output,
});
export const opensteer_plugin_stop = defineAgentTool({
  name: "opensteer_plugin_stop",
  title: "Stop a plugin server",
  access: "write",
  callers: ["run", "program"],
  capability: "apps",
  description:
    "Stop this plugin server and keep it stopped on reconnect. Its version, data, and page tabs stay.",
  input: z.strictObject({ pluginId: id }),
  output: opensteer_command.output,
});
export const opensteer_plugin_export = defineAgentTool({
  name: "opensteer_plugin_export",
  title: "Export plugin source",
  access: "settings",
  callers: ["run", "program"],
  description:
    "Write a sandbox plugin version's retained source into a new Agent home folder. Keep its framework format and publish with the same plugin ID. Source export excludes stored secrets and connections; a page or server part is not exported.",
  input: z.strictObject({
    pluginId: id,
    version: versionNumber.optional(),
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
    "Activate a retained plugin version. This restores that version's code and page while keeping plugin storage. Provider credentials follow their linked account scopes.",
  input: z.strictObject({ pluginId: id, version: versionNumber }),
  output: opensteer_command.output,
});
export const opensteer_plugin_remove = defineAgentTool({
  name: "opensteer_plugin_remove",
  title: "Remove a plugin",
  access: "settings",
  callers: ["run", "program"],
  destructive: true,
  description:
    "Remove an installed plugin, close its page tabs and revoke its links. This stops its managed servers and disconnects its plugin connection.",
  input: z.strictObject({ pluginId: id }),
  output: opensteer_command.output,
});
export const opensteer_plugin_catalog = defineAgentTool({
  name: "opensteer_plugin_catalog",
  title: "Find catalog plugins",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "Find plugins available to install by service name or purpose. Returns catalog ids, names, one-line descriptions and required account methods. Pass cursor to continue; null ends paging. Use the returned id with opensteer_plugin_install; installation never links an account.",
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
    "List live plugin skills with {} or {app:namespace}; read one with {app,name}, and a referenced file with {app,name,file}. Use the namespace from plugin_search or opensteer_plugin_list. These skills may depend on linked accounts; a read never links one. Native packaged skills remain available without starting the plugin engine.",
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
    "Read a sandbox plugin's schedules, workflows, runs or classic webhook subscriptions. Use its plugin ID and pass the cursor for older runs. The first page includes current declarations when available.",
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
  access: "write",
  callers: ["run", "program"],
  openWorld: true,
  description:
    "Configure or run a schedule or stop a workflow. Only classic plugins support direct workflow starts and webhook removal. Reuse the same unique key to recover a start. Read plugin_resources for current identities. Your task's mode decides whether the person is asked.",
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
  opensteer_plugin_try,
  opensteer_plugin_publish,
  opensteer_plugin_start,
  opensteer_plugin_stop,
  opensteer_plugin_export,
  opensteer_plugin_activate,
  opensteer_plugin_remove,
] as const;
