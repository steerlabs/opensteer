import {
  commandRequestOutcomeSchema,
  givesNothing,
  HarnessInstanceIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
} from "@opensteer/core";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { AgentLinkSchema } from "./agent-links.js";

/**
 * How the Home answers a command for this caller: it runs, it asks the person, or it depends.
 * `ask in person` is kept in the schema for compatibility with older Hosts.
 */
const CommandAnswerSchema = z.enum(["now", "ask", "now or ask", "ask in person", "person action"]);

export const opensteer_commands = defineAgentTool({
  name: "opensteer_commands",
  title: "List what you can change",
  description:
    "List families, pass family for offered commands, or type for inputs and where to find IDs. Now runs directly. Ask requires approval. Person action creates a request the person completes on their own screen. Use opensteer_state for current facts.",
  input: z.strictObject({
    query: z.string().trim().min(1).max(500).optional(),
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
          nowOrAsk: z.number().int(),
          samples: z.array(z.string()),
        }),
      ),
    }),
    z.object({
      query: z.string(),
      commands: z
        .array(
          z.object({
            type: z.string(),
            title: z.string(),
            family: z.string(),
            answer: CommandAnswerSchema,
          }),
        )
        .max(15),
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
      sources: z.record(z.string(), z.string()).optional(),
    }),
  ]),
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const opensteer_command = defineAgentTool({
  name: "opensteer_command",
  title: "Change Opensteer",
  description:
    "Send one command from opensteer_commands. Omit secrets. A pending Request lets the person approve as sent, finish on their device, or decline. Verify current state. Use withdraw to cancel your own Request.",
  input: z.strictObject({
    command: z
      .object({ type: z.string().min(1).max(100) })
      .catchall(z.unknown())
      .optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    withdraw: RequestIdSchema.optional(),
    onPending: z
      .enum(["hold", "notify", "return"])
      .optional()
      .describe(
        "In a task, hold waits here (default), notify returns now and continues the task on settlement, return leaves follow-up to you. Reusing an open request keeps its original notification choice.",
      ),
    taskId: ThreadIdSchema.optional().describe("Ignored. Kept so older prompts still work."),
  }),
  output: z.union([
    z.object({
      status: z.literal("done"),
      result: z.unknown().optional(),
      next: z.string().optional(),
    }),
    z.object({
      status: z.literal("pending"),
      requestId: RequestIdSchema,
      link: AgentLinkSchema,
      waitingFor: z.enum(["approval", "person-action"]),
      onPending: z.enum(["hold", "notify", "return"]),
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
      outcome: commandRequestOutcomeSchema,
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
  "access",
  "chats",
  "engines",
  "sessions",
  "browser-sources",
  "remote-access",
  "requests",
  "activity",
  "problems",
  "usage",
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
    | {
        readonly scope: "selected";
        readonly files?: readonly string[] | undefined;
        readonly resources: readonly {
          readonly kind: string;
          readonly tools?: readonly string[] | undefined;
        }[];
      },
): readonly StateArea[] {
  return stateAreas.filter((area) => {
    if (area === "chats") return false;
    if (grant.scope === "everything") return true;
    const given = grant.resources.filter((resource) => !givesNothing(resource));
    if (area === "devices")
      return given.some((resource) =>
        ["device-thing", "device", "device-apps", "guest-browser"].includes(resource.kind),
      );
    if (area === "access")
      return (
        Boolean(grant.files?.length) ||
        given.some((resource) =>
          ["device-thing", "device", "device-apps", "plugin"].includes(resource.kind),
        )
      );
    return area === "connections" || area === "requests" || area === "activity";
  });
}

const stateAreaWords: Readonly<Record<StateArea, string>> = {
  view: "view: the person's open screens, the one they are most likely on first, each with its tab, task, visible IDs and actions.",
  settings:
    "settings: owner name, model and access defaults, quietTaskDays, idleCompactionPolicy, usageLimitRecovery.autoResume, taskGroups[].id (task-list sections) and skills in Agent home with their switch.",
  ui: "ui: Home source revision and interface builds.",
  connections:
    "connections: connected agents (other AI apps the person connected) and what each may use.",
  access: "access: devices, apps, folders and plugin rules you may see.",
  devices: "devices: devices and what each allows.",
  chats: "chats: chat accounts/chats.",
  engines:
    "engines: AI accounts, connections, sign-in methods and each connected computer’s drivers, sources, install and update status. Pass modelPage with harnessInstanceId and optional offset for native model IDs.",
  sessions: "sessions: signed-in devices and session IDs.",
  "browser-sources": "browser-sources: paired Chrome sources and connectivity.",
  "remote-access": "remote-access: mode, reachability and current operation.",
  requests: "requests: what waits for the person and the results of recent approvals and declines.",
  activity: "activity: agent actions.",
  problems: "problems: what is going wrong with this Home.",
  usage:
    "usage: tokens each task used in the last day and week, helpers included, under the model it ran with; dollars only where the engine states them.",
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

const baseStateInput = z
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
  );
const stateInput = baseStateInput
  .safeExtend({
    modelPage: z
      .strictObject({
        harnessInstanceId: HarnessInstanceIdSchema,
        offset: z.number().int().nonnegative().optional(),
      })
      .optional(),
  })
  .refine(
    ({ area, modelPage }) => !modelPage || area === "engines",
    "modelPage requires the engines area.",
  );

export function stateInputFor(areas: readonly StateArea[]) {
  const base = areas.includes("engines") ? stateInput : baseStateInput;
  return base.safeExtend({ area: z.enum(areas) });
}

export const opensteer_state = defineAgentTool({
  name: "opensteer_state",
  title: "See what is set up",
  description: [
    stateLead,
    ...stateAreas.map((area) => stateAreaWords[area]),
    "Use connectionId for its activity and before for the next page. During a live call, view is the calling app, with atSpeech.",
  ].join(" "),
  input: stateInput,
  output: z.object({ area: z.string(), view: z.record(z.string(), z.unknown()) }),
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const commandTools = [opensteer_commands, opensteer_command, opensteer_state] as const;
