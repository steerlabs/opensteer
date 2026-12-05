import { z } from "zod";
import { DeviceIdSchema } from "@opensteer/core";
import { OperationKeySchema } from "./inputs.js";
import { defineAgentTool } from "../registry.js";

const name = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)
  .refine((value) => !value.includes("--"), "Use single hyphens");
const secret = z.strictObject({
  name: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u)
    .describe("Environment variable the program reads."),
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(240).optional(),
});
const server = z.object({
  name: z.string(),
  pluginId: z.string(),
  path: z.string(),
  computer: z.string().nullable(),
  computerId: DeviceIdSchema.nullable(),
  kind: z.enum(["program", "loopback"]),
  state: z.enum(["approved", "waiting", "declined", "unavailable"]),
  detail: z.string().optional(),
  device: z.object({ name: z.string(), kind: z.string() }).optional(),
});

export const local_server_add = defineAgentTool({
  name: "local_server_add",
  title: "Add a local server",
  access: "settings",
  callers: ["run", "program"],
  description:
    "Register or update an MCP server by name on a computer you can run code on. Supply a program to launch or a loopback URL it serves. Declare secret names for the person to fill in. Its tools appear under its name in plugin_search. The computer runs a snapshot of folder from Agent home (./path, ${PLUGIN_ROOT}, ${PLUGIN_DATA}). device identifies a TV, speaker or other device the server controls.",
  input: z
    .strictObject({
      name,
      operationKey: OperationKeySchema.optional(),
      description: z.string().trim().max(500).optional(),
      computerId: DeviceIdSchema.optional().describe(
        "From computer_list. A new server defaults to the Home computer; an update keeps its computer.",
      ),
      launch: z
        .strictObject({
          command: z.string().min(1).max(4096).describe("Executable on PATH or ./path in folder."),
          args: z.array(z.string().max(32_768)).max(256).optional(),
          env: z
            .record(z.string().min(1).max(256), z.string().max(32_768))
            .optional()
            .describe("Non-secret env only."),
          cwd: z.string().max(4096).optional().describe("./, ${PLUGIN_ROOT} or ${PLUGIN_DATA}."),
          secrets: z.array(secret).min(1).max(16).optional(),
        })
        .optional(),
      url: z.url().optional().describe("Loopback URL on that computer."),
      folder: z.string().min(1).max(4096).optional(),
      device: z
        .strictObject({
          name: z.string().trim().min(1).max(80),
          kind: z.enum(["tv", "speaker", "light", "camera", "other"]),
        })
        .optional(),
    })
    .refine((input) => (input.launch === undefined) !== (input.url === undefined), {
      message: "Pass launch or url",
      path: ["launch"],
    }),
  output: z.object({
    server: server.optional(),
    issues: z.array(z.string()),
    next: z.string(),
  }),
});
export const local_server_list = defineAgentTool({
  name: "local_server_list",
  title: "List local servers",
  access: "read",
  callers: ["run", "program", "connection"],
  description:
    "List registered local servers with their computer, availability and tool path in plugin_search.",
  input: z.strictObject({}),
  output: z.object({ servers: z.array(server) }),
});
export const local_server_remove = defineAgentTool({
  name: "local_server_remove",
  title: "Remove a local server",
  access: "settings",
  callers: ["run", "program"],
  destructive: true,
  description:
    "Remove a local server and its data, such as a device pairing, on the Host and every computer that ran it (an offline computer removes it on reconnect).",
  input: z.strictObject({ name, operationKey: OperationKeySchema.optional() }),
  output: z.object({ ok: z.literal(true) }),
});
export const localServerTools = [local_server_add, local_server_list, local_server_remove] as const;
