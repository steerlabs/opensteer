import { RequestIdSchema, ThreadIdSchema } from "@opensteer/core";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";

/**
 * How the Home answers a command for this caller: it runs, it asks the person, or it depends.
 * `ask in person`: it always asks, and the person approves it only at one of their own devices.
 */
const CommandAnswerSchema = z.enum(["now", "ask", "now or ask", "ask in person"]);

export const opensteer_commands = defineAgentTool({
  name: "opensteer_commands",
  title: "List what you can change",
  description:
    "List what you can change in Opensteer: no input lists families, family lists its commands (each runs now, asks the person, or asks in person: approved only at their own device), type gives one command's input. A command not listed is unavailable. Current setup is in opensteer_state.",
  input: z.strictObject({
    family: z.string().min(1).max(40).optional(),
    type: z.string().min(1).max(100).optional(),
  }),
  output: z.union([
    z.object({
      families: z.array(
        z.object({
          family: z.string(),
          title: z.string(),
          now: z.number().int(),
          ask: z.number().int(),
        }),
      ),
    }),
    z.object({
      family: z.string(),
      commands: z.array(
        z.object({ type: z.string(), title: z.string(), answer: CommandAnswerSchema }),
      ),
    }),
    z.object({
      type: z.string(),
      title: z.string(),
      answer: CommandAnswerSchema,
      input: z.record(z.string(), z.unknown()),
    }),
  ]),
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_command = defineAgentTool({
  name: "opensteer_command",
  title: "Change Opensteer",
  description:
    "Send one command from opensteer_commands. One that asks the person returns pending with a Request, which they can approve as sent, complete on their own device, or decline. Verify the result in current state. Leave secret fields out. withdraw takes back your own pending Request.",
  input: z.strictObject({
    command: z
      .object({ type: z.string().min(1).max(100) })
      .catchall(z.unknown())
      .optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    withdraw: RequestIdSchema.optional(),
    taskId: ThreadIdSchema.optional().describe("Ignored. Kept so older prompts still work."),
  }),
  output: z.union([
    z.object({ status: z.literal("done"), result: z.unknown().optional() }),
    z.object({
      status: z.literal("pending"),
      requestId: RequestIdSchema,
      next: z.string(),
    }),
    z.object({
      // person-says-done: the person says they did it themselves; done-by-person: their own
      // command did it. Either way the proposal itself did not run.
      status: z.enum(["declined", "withdrawn", "closed", "person-says-done", "done-by-person"]),
      requestId: RequestIdSchema,
    }),
    z.object({
      status: z.literal("answered"),
      requestId: RequestIdSchema,
      outcome: z.object({ status: z.string() }).catchall(z.unknown()),
    }),
  ]),
  access: "write",
  callers: ["run", "program", "connection"] as const,
  opensRequest: true,
});

/** The areas of Opensteer an agent may read, each as the person's apps read it. */
export const stateAreas = [
  "view",
  "settings",
  "ui",
  "connections",
  "devices",
  "chats",
  "engines",
  "requests",
  "activity",
  "problems",
] as const;

export type StateArea = (typeof stateAreas)[number];

/**
 * What a connection's grant lets it see of `opensteer_state`, the one function its listing, its
 * description and the Home's answer read (rule 5): no chats for any connection (they are other
 * connections), and for a selected grant no settings or engines, and devices
 * only with a computer app it was given or a device it covers (all of one, its apps, its Guest
 * browser).
 */
export function connectionStateAreas(
  grant:
    | { readonly scope: "everything" }
    | { readonly scope: "selected"; readonly resources: readonly { readonly kind: string }[] },
): readonly StateArea[] {
  return stateAreas.filter((area) => {
    if (area === "chats" || area === "view") return false;
    if (grant.scope === "everything") return true;
    if (area === "settings" || area === "engines" || area === "problems" || area === "ui")
      return false;
    if (area === "devices")
      return grant.resources.some((resource) =>
        ["computer-app", "device", "device-apps", "guest-browser"].includes(resource.kind),
      );
    return true;
  });
}

const stateAreaWords: Readonly<Record<StateArea, string>> = {
  view: "view: the foreground app during a live call.",
  settings:
    "settings: owner name, model and access defaults, quietTaskDays and idleCompactionPolicy.",
  ui: "ui: Home source revision and interface builds.",
  connections:
    "connections: connected agents (other AI apps the person connected) and what each may use.",
  devices: "devices: devices and what each allows.",
  chats: "chats: chat accounts/chats.",
  engines: "engines: AI accounts.",
  requests: "requests: what waits for the person and the results of recent approvals and declines.",
  activity: "activity: agent actions.",
  problems: "problems: what is going wrong with this Home.",
};
const stateLead = "See what is set up in Opensteer now, limited to what you may see.";

/** The state tool's description for a connection: only the areas it may read. */
export function connectionStateDescription(
  areas: readonly StateArea[],
  wholeHome: boolean,
): string {
  const words = areas.map((area) =>
    area === "connections"
      ? "connections: this connection and its grant. Use connectionId for activity and before for its next page." +
        (wholeHome
          ? " Your whole-Home grant also reads the Agents directory and its activity."
          : "")
      : area === "devices"
        ? "devices: granted devices."
        : stateAreaWords[area],
  );
  return [stateLead, ...words].join(" ");
}

export const opensteer_state = defineAgentTool({
  name: "opensteer_state",
  title: "See what is set up",
  description:
    "See what is set up in Opensteer now, as the person's apps show it, cut to what you may see. connections: connected agents (the other AI apps the person connected) and what each may use. Pass connectionId for its activity and before for its next page. devices: the person's devices and what each allows. chats: chat accounts and their chats. engines: AI engine accounts. requests: what waits for the person and what happened after recent approvals and declines. activity: what agents did. problems: what is going wrong with this Home. settings: owner name, model and access defaults, quietTaskDays and idleCompactionPolicy. view: during a live call, the foreground screen, visible IDs in order, atSpeech if the person moved, and current actions for show_to_person. ui: Home source revision and interface builds. Read here what another agent, a device or a chat can use. An area you cannot see is unavailable.",
  input: z
    .strictObject({
      area: z.enum(stateAreas),
      connectionId: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe("For connections, read this connection's activity."),
      before: z
        .string()
        .max(255)
        .optional()
        .describe("Page through a connection's activity using nextBefore."),
    })
    .refine(
      ({ area, connectionId, before }) =>
        (connectionId === undefined && before === undefined) ||
        (area === "connections" && connectionId !== undefined),
      "Activity pagination requires a connectionId in the connections area.",
    ),
  output: z.object({ area: z.string(), view: z.record(z.string(), z.unknown()) }),
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const commandTools = [opensteer_commands, opensteer_command, opensteer_state] as const;
