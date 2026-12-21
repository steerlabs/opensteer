import { z } from "zod";
import { defineAgentTool } from "../registry.js";

export const id = z.string().min(1).max(256);
export const json = z.json();

export const plugin_resources = defineAgentTool({
  name: "plugin_resources",
  title: "Read plugin background work",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "Read a sandbox plugin's schedules, workflows, runs or webhook subscriptions. Use its plugin ID and pass the cursor for older runs. The first page includes current declarations when available.",
  input: z
    .strictObject({
      pluginId: id,
      resource: z.enum(["schedules", "workflows", "webhooks"]),
      cursor: z.string().max(512).optional(),
    })
    .refine(
      ({ resource, cursor }) => resource !== "webhooks" || cursor === undefined,
      "Webhook subscriptions are unpaged.",
    ),
  output: json,
});
export const opensteer_plugin_resource_update = defineAgentTool({
  name: "opensteer_plugin_resource_update",
  title: "Manage plugin background work",
  access: "write",
  callers: ["run", "program"],
  openWorld: true,
  description:
    "Configure or run a declared schedule, start or stop a workflow, or remove a webhook subscription; your task's mode decides whether the person is asked. Read plugin_resources first for current identities. Starting a workflow needs a unique key: reusing that key recovers the same start.",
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
