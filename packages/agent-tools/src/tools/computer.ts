import { DeviceFactsSchema, DeviceIdSchema } from "@opensteer/core";
import { LiveMachineFactsSchema, WorkspaceReturnSchema } from "@opensteer/protocol";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { CursorSchema } from "./inputs.js";
import { ComputerAppsOutputSchema, ComputerUseOutputSchema } from "./computer-outputs.js";
import { AgentLinkSchema } from "./outputs.js";
import { scriptInput } from "./tabs.js";

const accessState = z.enum(["enabled", "disabled", "unsupported"]);
const availability = z.object({
  state: z.string(),
  reason: z.object({ kind: z.string() }).nullable(),
});
const PhoneDisplaySchema = z.object({
  definitionId: z.string(),
  control: availability,
  input: availability,
  navigationButtons: z
    .array(z.object({ id: z.string() }))
    .transform((buttons) => buttons.map(({ id }) => id)),
  actions: z.array(z.string()),
  setup: z.object({ location: z.string(), driverRunnerName: z.string().optional() }),
});
export const computer_list = defineAgentTool({
  name: "computer_list",
  title: "List computers",
  description:
    "List the computers and phones you can see, including whether each is online, whether it can run tasks, its live memory, running tasks and power, and which access switches are on. A phone with screen control has phoneDisplay, with availability, navigation buttons, actions and setup. An iPhone names its connected Mac only if you can see that Mac. Listing a computer does not grant access.",
  input: z.strictObject({
    cursor: CursorSchema.optional().describe("nextCursor from the previous page."),
  }),
  output: z.object({
    computers: z.array(
      z.object({
        computerId: DeviceIdSchema,
        link: AgentLinkSchema.optional(),
        name: z.string(),
        kind: z.string(),
        online: z.boolean(),
        asleep: z.boolean().optional(),
        workspaceReturn: WorkspaceReturnSchema.optional(),
        facts: DeviceFactsSchema.nullable().optional(),
        live: LiveMachineFactsSchema.optional(),
        visibility: z.literal("limited").optional(),
        agentsMayUse: z.boolean().optional(),
        hosting: z.boolean().optional(),
        canRunTasks: z.boolean(),
        temporary: z.literal(true).optional(),
        capabilities: z.array(z.string()).optional(),
        revoked: z.boolean(),
        access: z
          .object({
            browser: accessState,
            apps: accessState,
            files: accessState,
            agents: accessState.optional(),
          })
          .optional(),
        sessions: z.array(z.object({ id: z.string() })).optional(),
        phoneDisplay: PhoneDisplaySchema.optional(),
      }),
    ),
    nextCursor: z.string().nullable(),
  }),
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const computer_use = defineAgentTool({
  name: "computer_use",
  title: "Operate desktop apps and phones",
  description:
    "Run JavaScript to operate approved desktop app windows (Mac, Windows, Linux) and phone screens (Android Agent Phones and Mac-driven iPhones); variables and handles last for this Run attempt. tab(tabId), using an ID from tab_list or tab_open, binds that exact window or phone. apps() and phones() list visible targets with either access (read/read-write) or blocked {code,message,next}; app(query) and phone(query) match name, id or computerId and ask the person automatically where access is set to Ask first. Bound handles report tabId. Observe before using screenshot coordinates or element indices. Await calls and print() results; execution has a 100 second deadline. Read opensteer:computer-use for the window and phone API. After an outcome-unknown action, observe before repeating it. In Supervised and Auto-accept edits the person reviews changes once per script on one app or phone. opensteer_request_read({requestId, waitMs}) waits for a decision without running the script. Approval applies once to the matching script and target with requestId as operationKey. Connected agents: name one app or phone screen shared with you by computerId and app (omit app for a phone screen); the script reaches only that one, and tab() is not available. Use at most 20,000 characters. Set readOnly: true to observe without approval.",
  advertisedInputSchema: z.toJSONSchema(
    z.strictObject({
      code: z.string().min(1).max(65536),
      reason: scriptInput.reason,
      operationKey: scriptInput.operationKey,
    }),
    { io: "input" },
  ),
  input: z.strictObject({
    code: z.string().min(1).max(65536),
    computerId: DeviceIdSchema.optional().describe(
      "Connected agents only: the computer or phone from computer_apps.",
    ),
    app: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .optional()
      .describe(
        "Connected agents only: the app's name or id (a Mac bundleId); omit for a phone screen.",
      ),
    readOnly: z.boolean().optional().describe("Allow observation, with no input or other changes."),
    ...scriptInput,
  }),
  output: ComputerUseOutputSchema,
  capability: "computerUse",
  access: "write",
  callers: ["run", "program", "connection"] as const,
  openWorld: true,
  destructive: true,
});

export const ComputerAppsInputSchema = z
  .strictObject({
    computerId: DeviceIdSchema.optional().describe(
      "Omit for an overview. Required for query, limit and cursor.",
    ),
    query: z.string().trim().max(240).optional().describe("Filters a computer's installed apps."),
    limit: z.number().int().min(1).max(50).optional().describe("Defaults to 20."),
    cursor: z
      .string()
      .regex(/^\d{1,5}$/u)
      .transform(Number)
      .pipe(z.number().int().max(10_000))
      .optional()
      .describe("nextCursor from the previous page."),
  })
  .refine(
    ({ computerId, query, limit, cursor }) =>
      computerId !== undefined ||
      (query === undefined && limit === undefined && cursor === undefined),
    "query, limit and cursor require computerId.",
  );
export const computer_apps = defineAgentTool({
  name: "computer_apps",
  title: "List desktop apps and phones",
  description:
    "List computers set up for computer use and phone screens (Android Agent Phones and Mac-driven iPhones). Each visible app or phone has access (read/read-write) or blocked {code,message,next}. A computer can carry its own blocker. Pass a computerId to list that computer's or phone's installed apps, filtered by query; phone apps include the opaque appId that launch takes. Listing grants no access. computer_use asks the person when needed.",
  input: ComputerAppsInputSchema,
  output: ComputerAppsOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const computerTools = [computer_list, computer_use, computer_apps] as const;
