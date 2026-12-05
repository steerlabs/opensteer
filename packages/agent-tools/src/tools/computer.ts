import { DeviceFactsSchema, DeviceIdSchema, requestReasonMaxLength } from "@opensteer/core";
import { IntegrationAccessSchema } from "@opensteer/integration-core/access";
import { LiveMachineFactsSchema } from "@opensteer/protocol";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { CursorSchema, OperationKeySchema } from "./inputs.js";
import {
  AppAccessRequestOutputSchema,
  ComputerAppsOutputSchema,
  ComputerUseOutputSchema,
} from "./computer-outputs.js";
import { AgentLinkSchema, RequestCreationOutputSchema } from "./outputs.js";
import { directInput } from "./tabs.js";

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
    "List the computers and phones you can see: online state, whether each can run tasks, live memory, running tasks, power and access switches. A phone with screen control has phoneDisplay (availability, navigation buttons, actions, setup); an iPhone names its driving Mac only if you can see that Mac. Listing grants no access.",
  input: z.strictObject({
    cursor: CursorSchema.optional(),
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
        facts: DeviceFactsSchema.nullable().optional(),
        live: LiveMachineFactsSchema.optional(),
        hosting: z.boolean(),
        canRunTasks: z.boolean(),
        temporary: z.literal(true).optional(),
        capabilities: z.array(z.string()),
        revoked: z.boolean(),
        access: z.object({
          browser: accessState,
          apps: accessState,
          files: accessState,
          agents: accessState.optional(),
        }),
        sessions: z.array(z.object({ id: z.string() })),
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
  title: "Operate Mac apps and phones",
  description:
    "Run JavaScript to operate approved Mac windows and phone screens (Android Agent Phones and Mac-driven iPhones); read opensteer:computer-use for the API. Variables and handles last for this Run attempt; each call has a 100-second deadline. tab(tabId) binds that exact window or phone; apps() and phones() list targets with access or blocked {code,message,next}, and app(query) and phone(query) bind one or throw that blocked error. Await calls and print() results. Observe before using coordinates or element indices, and after an outcome-unknown action. readOnly: true observes without approval.",
  input: z.strictObject({
    code: z.string().min(1).max(65536),
    computerId: DeviceIdSchema.optional().describe("Connected agents only."),
    app: z
      .string()
      .trim()
      .min(1)
      .max(240)
      .optional()
      .describe("Connected agents only: a Mac app's name or bundleId; omit for a phone screen."),
    readOnly: z.boolean().optional(),
    ...directInput,
  }),
  output: ComputerUseOutputSchema,
  capability: "computerUse",
  access: "write",
  callers: ["run", "program", "connection"] as const,
  openWorld: true,
  destructive: true,
});

export const computer_access_request = defineAgentTool({
  name: "computer_access_request",
  opensRequest: true,
  title: "Request computer access",
  description:
    "Ask the person to turn on a computer's browser, apps or files switch when a refusal or computer_list shows it off, or macOS Full Disk Access when authorized SSH work needs protected files. An offline computer cannot be fixed this way, and Not now holds for the rest of this task. Access granted later resumes in a new Run; app, profile and system permissions still apply.",
  input: z.strictObject({
    computerId: DeviceIdSchema,
    access: z.enum(["browser", "apps", "files", "full_disk_access"]),
    reason: z.string().trim().min(1).max(500),
    operationKey: OperationKeySchema.optional(),
  }),
  output: RequestCreationOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
});

export const ComputerAppsInputSchema = z.strictObject({
  computerId: DeviceIdSchema.optional().describe(
    "Lists that computer's installed apps; omit to list Macs and phone screens.",
  ),
  query: z.string().trim().max(240).default(""),
  limit: z.number().int().min(1).max(50).default(20),
  cursor: z
    .string()
    .regex(/^\d{1,5}$/u)
    .transform(Number)
    .pipe(z.number().int().max(10_000))
    .optional(),
});
export const computer_apps = defineAgentTool({
  name: "computer_apps",
  title: "List Mac apps and phones",
  description:
    "List Macs set up for computer use and phone screens (Android Agent Phones and Mac-driven iPhones), each with access (read/read-write) or blocked {code,message,next}. With computerId, list that device's installed apps; phone apps include the opaque appId that launch takes. Listing grants no access.",
  input: ComputerAppsInputSchema,
  output: ComputerAppsOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

/**
 * One app on one Mac, a whole phone, one device data app, or one local server. The Host resolves
 * what `app`, `dataApp` and `server` name.
 */
export const AppAccessRequestInputSchema = z
  .strictObject({
    computerId: DeviceIdSchema.optional().describe(
      "Omit for a Mac app on this task's computer or for server. For a dataApp with no connection yet, the person chooses its computer.",
    ),
    app: z.string().trim().min(1).max(255).optional().describe("Mac app name/path/bundleId."),
    dataApp: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe(
        "A data app whose tools appear in plugin_search: calendar, contacts, reminders or messages on a Mac; calendar, contacts, reminders, photos or location on an iPhone.",
      ),
    server: z.string().trim().min(1).max(64).optional().describe("A name from local_server_list."),
    access: IntegrationAccessSchema,
    reason: z.string().trim().min(1).max(requestReasonMaxLength),
    operationKey: OperationKeySchema.optional(),
  })
  .superRefine((input, context) => {
    const named = [input.app, input.dataApp, input.server].filter((value) => value !== undefined);
    if (named.length > 1)
      context.addIssue({
        code: "custom",
        message: "Name one of app, dataApp or server",
        path: ["app"],
      });
    if (named.length === 0 && input.computerId === undefined)
      context.addIssue({
        code: "custom",
        message: "Name the app on a Mac, a dataApp, a server, or the phone by its computerId",
        path: ["app"],
      });
  });
export const app_access_request = defineAgentTool({
  name: "app_access_request",
  opensRequest: true,
  title: "Request an app, phone or local server",
  description:
    "Ask the person for a device data app (dataApp), a local server (server), a Mac app for computer_use (app, plus computerId unless it is on this task's computer) or a whole phone screen (computerId only; a Mac-driven iPhone needs its own approval). Only a running task can ask for computer_use access; a Trigger occurrence can ask for the others and gets pending without a continuation. read observes; read-write also acts. Pending grants nothing, and a pending or declined ask is not repeated.",
  input: AppAccessRequestInputSchema,
  output: AppAccessRequestOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
});

export const computerTools = [
  computer_list,
  computer_use,
  computer_apps,
  computer_access_request,
  app_access_request,
] as const;
