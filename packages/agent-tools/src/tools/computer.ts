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
    "List visible computers and phones: online state, canRunTasks, live memory/tasks/power, access switches, and phoneDisplay (screen control, buttons, actions, setup). Listing grants no access.",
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
    "Run JavaScript against approved Mac windows and phone screens (Android Agent Phones, Mac-driven iPhones); state lasts for this Run attempt (100s deadline). Bind via tab(tabId), app(query), or phone(query); list via apps()/phones(). Await calls and print() results; read opensteer:computer-use for the API. Observe before using coordinates/indices and after outcome-unknown.",
  input: z.strictObject({
    code: z.string().min(1).max(65536),
    computerId: DeviceIdSchema.optional(),
    app: z.string().trim().min(1).max(240).optional(),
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
    "Ask the person to enable browser, apps, files, or macOS full_disk_access on an online computer/phone when shown off. Never ask for an offline device or re-ask after Not now in this task.",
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
  computerId: DeviceIdSchema.optional().describe("Omit to list Macs and phone screens."),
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
    "List Macs and phone screens (Android Agent Phones, Mac-driven iPhones) with access or blocked {code,message,next}. Pass computerId to list its installed apps (phone apps include opaque appId for launch). Listing grants no access.",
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
      "Omit for local Mac app or server; pass phone computerId alone for a phone screen.",
    ),
    app: z.string().trim().min(1).max(255).optional().describe("Mac app name/path/bundleId."),
    dataApp: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe(
        "Mac: calendar/contacts/reminders/messages; iPhone: calendar/contacts/reminders/photos/location.",
      ),
    server: z.string().trim().min(1).max(64).optional().describe("Local server name."),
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
    "Request access to a device dataApp, local server, Mac app (app + optional computerId), or whole phone screen (computerId only; iPhone screen needs its own approval). read observes; read-write also acts. Pending grants nothing; never repeat a pending or declined ask.",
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
