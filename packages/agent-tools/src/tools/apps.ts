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
    "Publish UTF-8 HTML, a static bundle with static: true and index.html, or a server folder from Agent home. Use appId from app_list to update an app. With Full access, start runs and verifies a server listening on 127.0.0.1 at PORT before publishing. Its port stays fixed. Set persistentData to keep the hosted server's ./data in the cloud. Publishing HTML or a static bundle stops the local server. Publishing adds a chat card. Open its tab with tab_open using kind app.",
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
    "List the person's published apps, including ones whose origin chat was deleted. Call a server app's localUrl from its computer. Its README documents the API. Use app_start and app_stop to control its server.",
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
    "Start an app server in Full access on its saved computer and fixed port. It keeps running after the task and restarts on reconnect when its running intent is confirmed. Use this to start an app before opening its page.",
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
    "Stop a server app and keep it stopped across reconnects; its folder and tabs remain. On an offline computer the stop takes effect on reconnect.",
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
