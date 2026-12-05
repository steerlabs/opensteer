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
    "Publish a UTF-8 HTML file, a static bundle folder (static: true, with index.html), or a server folder from Agent home. Use appId from app_list to update an app. With start, a full-access Run starts and verifies the server on 127.0.0.1 at its fixed PORT. Set persistentData to keep the server's ./data in the cloud. Publishing HTML or a static bundle stops its server. Publishing adds a chat card. Use tab_open with kind app to open a tab.",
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
    "List the person's published apps, including ones whose origin chat was deleted. A server app's localUrl is on the Home computer (call it there with curl or fetch; its README documents the API). app_start and app_stop control a server; tab_close only removes a tab.",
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
    "Start a server app on its saved computer and fixed port (full-access Runs only). It keeps running after this Run and restarts when that computer reconnects. Opening or viewing a stopped app does not start it.",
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
