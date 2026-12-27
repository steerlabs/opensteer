import { DeviceIdSchema, BlockedSchema } from "@opensteer/core";
import {
  PluginCommandSchema,
  PluginInstallSourceSchema,
  PluginUpdateStateSchema,
} from "@opensteer/protocol";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { opensteer_command } from "./commands.js";
import { directInput, directOutput } from "./tabs.js";
import {
  id,
  json,
  plugin_resources,
  opensteer_plugin_resource_update,
} from "./plugin-resources.js";
export { plugin_resources, opensteer_plugin_resource_update } from "./plugin-resources.js";

const object = z.record(z.string(), json);
const searchInput = z.strictObject({
  query: z.string().max(2000).optional(),
  namespace: id.optional(),
  limit: z.number().int().min(1).max(100).optional().describe("At most 100. Page with next."),
  offset: z.number().int().nonnegative().optional(),
});
const executionOutput = z.object({
  executionId: id,
  phase: z.enum(["access", "approval", "input", "answered", "running"]).optional(),
  replayed: z.boolean().optional(),
  status: z.enum(["pending", "completed", "cancelled", "expired", "interrupted", "failed"]),
  requestId: id.optional(),
  result: json.optional(),
  reason: z.string().optional(),
  next: z.string(),
  truncated: z.literal(true).optional(),
});
const pending =
  "With a pending executionId, wait for the person's answer in Opensteer, then call plugin_resume with that id. Never answer for them or rerun the plugin. Earlier effects are not rolled back.";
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
  .or(executionOutput)
  .or(
    z.object({
      status: z.enum(["pending", "declined", "cancelled"]),
      requestId: id,
      phase: z.literal("access").optional(),
      replayed: z.boolean().optional(),
      next: z.string(),
    }),
  );

export const pluginResumeConnectionOutput = executionOutput
  .extend({ status: z.literal("pending") })
  .or(directExecutionOutput);
export const plugin_search = defineAgentTool({
  name: "plugin_search",
  title: "Find plugin tools",
  access: "read",
  callers: discoveryCallers,
  description:
    "Find tools by path, description or label. Results show exact paths, inputs, linked accounts and any action needed before a call. Use the paths with plugin_call or plugin_describe. Filter by namespace or pass the next input to continue. A plugin on several computers, and what an iPhone lends, has a namespace for each device.",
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
  description: `Call plugin tools at exact paths from plugin_search. Pass one {path,input} as calls, or an array of independent calls to run concurrently; results keep that order with ok and value or error. plugin_execute can chain calls and filter large results. Connected agents call one plugin per operation. Accounts connect through access_request; never collect secrets in chat. ${pending}`,
  input: z.strictObject({
    ...directInput,
    operationKey: directInput.operationKey.describe(
      "Identifies a repeated call or access request.",
    ),
    reason: directInput.reason.describe("Shown to the person if access is requested."),
    calls: z.union([call, z.array(call).min(1).max(100)]),
  }),
  output: directExecutionOutput,
});
export const plugin_execute = defineAgentTool({
  name: "plugin_execute",
  title: "Run a plugin program",
  access: "write",
  callers: executionCallers,
  openWorld: true,
  description: `Run a short JavaScript program over tools.<plugin>.<tool>() when one result feeds another call or large results should be filtered before reaching you. For one or a few independent calls use plugin_call. Discover with plugin_search or tools.search, and full signatures with plugin_describe or tools.search.describe({paths}). First read opensteer:plugins and its code mode reference. A blocked plugin setting returns {kind:'blocked',blocked:{code,message,next}}. Return only the result needed. Connected agents supply the one plugin namespace the program may use, as shown by plugin_search. No filesystem, process or direct network APIs. ${pending}`,
  advertisedInputSchema: z.toJSONSchema(z.strictObject({ code: z.string().min(1).max(65536) }), {
    io: "input",
  }),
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
    "Collect or continue an execution by executionId after the person answers in Opensteer. Pass no approval or input answer; only the person can provide those. An id belongs to the task, program or connected agent that started it. Pending means wait, without polling. Interrupted or expired means check current state before starting any new work; never rerun blindly.",
  advertisedInputSchema: z.toJSONSchema(z.strictObject({ executionId: id }), { io: "input" }),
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
      kind: z.enum(["start", "launch", "attach", "app"]),
      localUrl: z.string().optional(),
      multiple: z.boolean(),
      installations: z.array(
        z.object({
          deviceId: id,
          name: z.string(),
          providerId: id.optional(),
          state: z.string(),
          desiredState: z.enum(["running", "stopped"]),
          lastError: z.string().nullable(),
          version: versionNumber,
          /** Only of a copy that is not called by the plugin's own slug: it is on several computers. */
          slug: z.string().optional(),
          access: z.enum(["all", "read-only"]).optional(),
          blocked: BlockedSchema.optional(),
        }),
      ),
    })
    .nullable(),
  versions: z.array(z.object({ version: versionNumber, active: z.boolean() })),
  versionCount: z.number().int().nonnegative(),
  access: z.enum(["all", "read-only"]),
  /**
   * Its newest release in the catalog: `available` and `sign-in` wait for plugins.update; `failed`
   * could not be installed, and what works keeps working.
   */
  update: PluginUpdateStateSchema.optional(),
  toolCount: z.number().int().nonnegative().optional(),
  /** What keeps its tools from running; one that asks first is asked about by calling it. */
  blocked: BlockedSchema.optional(),
});
export const opensteer_plugin_list = defineAgentTool({
  name: "opensteer_plugin_list",
  title: "List plugins",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "List installed plugins you can reach. An app is a plugin with a page: pass hasPage true for those. Filter by name with query, or pass a plugin ID to see its versions. opensteer_state access shows its rules and access.set proposes a change. links[].access shows effective access. Pass the returned cursor to continue. Use the tool namespace (slug) with plugin_search. When details say load on use, use plugin_describe to check a tool's readiness. Each server installation names its deviceId; if several, a slug. plugins.server.install adds a copy if server.multiple is true and moves the server otherwise. With a selected grant, links omit identities and only reachable installations appear. A server of kind app is a Mac app that opens when called. With Home-wide access a page server includes its localUrl.",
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
            z.object({
              requirement: z.string(),
              scope: z.string(),
              account: z.string().optional(),
              label: z.string().optional(),
              description: z.string().optional(),
              identity: z.string().optional(),
              access: z.enum(["read", "read-write"]).optional(),
              /** An account that asks first: calling a tool with it asks the person. */
              blocked: BlockedSchema.optional(),
            }),
          ),
          status: z.string(),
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
    "Install from a catalog ID or an MCP, OpenAPI or GraphQL URL. Pass deviceId for a catalog plugin with runsOn when several computers can run it; installing it again there adds that computer. Use opensteer_plugin_publish for your own code. Installation leaves accounts unlinked. Build errors and import warnings are returned with the result.",
  input: z.strictObject({ source: PluginInstallSourceSchema, deviceId: DeviceIdSchema.optional() }),
  output: opensteer_command.output,
});
const sharedPageUpdate =
  "A shared plugin can publish a shareable page to existing links automatically. Links may still show the previous version. Cloud updates can erase data without persistent storage.";
const publishCommand = PluginCommandSchema.options[0];
export const opensteer_plugin_publish = defineAgentTool({
  name: "opensteer_plugin_publish",
  title: "Publish a plugin",
  access: "write",
  callers: ["run", "program"],
  capability: "apps",
  description: `Publish a sandbox, page, server or combination. To update, pass pluginId and the expectedVersion your files came from. ${sharedPageUpdate} Choose pageSource if several parts serve a page. Folders start at Agent home. Read opensteer:plugins for PORT, persistent data and connection grants. Pages appear as cards in this task. tab_open({ pluginId }) opens the page.`,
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
  input: z.strictObject({ pluginId: id, deviceId: DeviceIdSchema.optional() }),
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
  input: z.strictObject({ pluginId: id, deviceId: DeviceIdSchema.optional() }),
  output: opensteer_command.output,
});
export const opensteer_plugin_export = defineAgentTool({
  name: "opensteer_plugin_export",
  title: "Export plugin source",
  access: "settings",
  callers: ["run", "program"],
  description:
    "Write a sandbox plugin version's retained source into a new Agent home folder. Edit it and publish with the same plugin ID. Source export excludes stored secrets and connections; a page or server part is not exported.",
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
  description: `Restore a saved version's code and page. Local data stays. ${sharedPageUpdate} Provider credentials follow their linked account scopes.`,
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
    "Remove a plugin, close its tabs, revoke its links, stop managed servers and disconnect its plugin connection. Removal can delete managed data. Files may remain even after reconnecting.",
  input: z.strictObject({ pluginId: id }),
  output: opensteer_command.output,
});
export const opensteer_plugin_catalog = defineAgentTool({
  name: "opensteer_plugin_catalog",
  title: "Find catalog plugins",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "Find plugins available to install by service name or purpose. Returns catalog ids, names, one-line descriptions, required account methods and, for an installed one, its pluginId. runsOn names the computers a plugin needs and the permissions its system asks the person for; without it the Home runs the plugin. Pass cursor to continue. Supply the id as source.catalogId with plugins.install via opensteer_command. Installation leaves existing grants and account links unchanged.",
  input: z.strictObject({
    search: z.string().max(2000).optional(),
    cursor: id.optional(),
    limit: z.number().int().min(1).max(30).optional(),
  }),
  output: z.object({
    items: z.array(
      z.object({
        id,
        name: z.string(),
        description: z.string(),
        accounts: z.array(z.string()),
        runsOn: z
          .object({
            platforms: z.array(z.string()),
            minimumOS: z.string(),
            permissions: z.array(z.string()),
          })
          .optional(),
        /** The plugin it is installed as, or null; absent where installed plugins are not shown. */
        pluginId: id.nullable().optional(),
      }),
    ),
    cursor: z.string().nullable(),
    next: z.string().optional(),
  }),
});
export const plugin_skills = defineAgentTool({
  name: "plugin_skills",
  title: "Read plugin skills",
  access: "read",
  callers: discoveryCallers,
  description:
    "List live plugin skills with {} or {app:namespace}; read one with {app,name}, and a referenced file with {app,name,file}. Use the namespace from plugin_search or opensteer_plugin_list. These skills may depend on linked accounts; a read never links one. Native packaged skills remain available without starting the plugin engine.",
  input: z
    .strictObject({
      app: id.optional(),
      name: id.optional(),
      file: id.optional(),
      version: id.optional(),
      revision: id.optional(),
    })
    .superRefine((value, ctx) => {
      if (!value.app && (value.name || value.version || value.revision))
        ctx.addIssue({ code: "custom", message: "name, version and revision require app." });
      if (value.file && (!value.app || !value.name))
        ctx.addIssue({ code: "custom", message: "file requires app and name." });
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
  opensteer_plugin_publish,
  opensteer_plugin_start,
  opensteer_plugin_stop,
  opensteer_plugin_export,
  opensteer_plugin_activate,
  opensteer_plugin_remove,
] as const;
