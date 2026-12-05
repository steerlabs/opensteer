import { RequestIdSchema, ThreadIdSchema } from "@opensteer/core";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";

/** How the Home answers a command for this caller: it runs, it asks the person, or it depends. */
const CommandAnswerSchema = z.enum(["now", "ask", "now or ask"]);

export const opensteer_commands = defineAgentTool({
  name: "opensteer_commands",
  title: "List what you can change",
  description:
    "List available Opensteer commands: {} = families, {family} = commands (now/ask), {type} = input schema. Current state is in opensteer_state.",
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
    "Run a command from opensteer_commands (ask-commands return pending Request; omit secret fields). Pass withdraw to cancel your own pending Request.",
  input: z.strictObject({
    command: z
      .object({ type: z.string().min(1).max(100) })
      .catchall(z.unknown())
      .optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    withdraw: RequestIdSchema.optional(),
    /** A connected agent: its direct-work task, and the operation a pending call returned. */
    taskId: ThreadIdSchema.optional(),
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
  "settings",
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
    if (area === "chats") return false;
    if (grant.scope === "everything") return true;
    if (area === "settings" || area === "engines" || area === "problems") return false;
    if (area === "devices")
      return grant.resources.some((resource) =>
        ["computer-app", "device", "device-apps", "guest-browser"].includes(resource.kind),
      );
    return true;
  });
}

const stateAreaWords: Readonly<Record<StateArea, string>> = {
  settings: "settings: person settings.",
  connections: "connections: connected agents and grants.",
  devices: "devices: devices and switches.",
  chats: "chats: chat accounts/chats.",
  engines: "engines: AI accounts.",
  requests: "requests: pending/recent Requests.",
  activity: "activity: agent actions.",
  problems: "problems: Home issues.",
};
const stateLead = "Read current Opensteer state (scoped to your access).";

/** The state tool's description for a connection: only the areas it may read. */
export function connectionStateDescription(areas: readonly StateArea[]): string {
  const words = areas.map((area) =>
    area === "connections"
      ? "connections: this connection and its grant."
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
    "Read current Opensteer state (scoped to your access): settings, connections (connected agents & grants), devices (switches), chats, engines (AI accounts), requests, activity, problems.",
  input: z.strictObject({ area: z.enum(stateAreas) }),
  output: z.object({ area: z.string(), view: z.record(z.string(), z.unknown()) }),
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const commandTools = [opensteer_commands, opensteer_command, opensteer_state] as const;
