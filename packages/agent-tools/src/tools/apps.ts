import { defineAgentTool } from "../registry.js";
import { z } from "zod";
import { AppPublishInputSchema, AppIdSchema } from "@opensteer/core";
import {
  AppPublishOutputSchema,
  AppListOutputSchema,
  AppLifecycleOutputSchema,
  AppDeleteOutputSchema,
} from "./outputs.js";
const appIdField = AppIdSchema;
export const app_publish = defineAgentTool({
  name: "app_publish",
  title: "Publish an app",
  description:
    "Publish an HTML file, static bundle (static: true with index.html), or server folder from Agent home (appId updates it). With start (full access), starts and verifies on 127.0.0.1:$PORT (port stays fixed; HTML/static stops its server). Adds a chat card, not a tab.",
  input: AppPublishInputSchema,
  output: AppPublishOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
  capability: "apps",
});
export const app_list = defineAgentTool({
  name: "app_list",
  title: "List apps",
  description:
    "List published apps (including after origin chat deletion). Call server localUrl on Home; check the app's README for its API.",
  input: z.strictObject({ query: z.string().trim().min(1).max(200).optional() }),
  output: AppListOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
  capability: "apps",
});
export const app_start = defineAgentTool({
  name: "app_start",
  title: "Start an app server",
  description:
    "Start a server app on its saved computer and fixed port (full access); persists across Runs and reconnects. Viewing a stopped app does not start it.",
  input: z.strictObject({ appId: appIdField }),
  output: AppLifecycleOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
  capability: "apps",
});
export const app_stop = defineAgentTool({
  name: "app_stop",
  title: "Stop an app server",
  description:
    "Stop a server app across reconnects without deleting its folder or tabs (offline computer records stopped intent).",
  input: z.strictObject({ appId: appIdField }),
  output: AppLifecycleOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
  capability: "apps",
});
export const app_delete = defineAgentTool({
  name: "app_delete",
  title: "Delete an app",
  description:
    "Stop an app's server, close its tabs, revoke access and remove publications; its folder and data remain on disk.",
  input: z.strictObject({ appId: appIdField }),
  output: AppDeleteOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
  capability: "apps",
  destructive: true,
});
export const appTools = [app_publish, app_list, app_start, app_stop, app_delete] as const;
