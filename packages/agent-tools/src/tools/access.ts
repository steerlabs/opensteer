import {
  BrowserProfileIdSchema,
  DeviceIdSchema,
  RequestStatusSchema,
  requestReasonMaxLength,
} from "@opensteer/core";
import { IntegrationAccessSchema } from "@opensteer/integration-core/access";
import { z } from "zod";
import { defineAgentTool } from "../registry.js";
import { OperationKeySchema } from "./inputs.js";
import { AgentLinkSchema } from "./agent-links.js";

const access = IntegrationAccessSchema.describe("read observes; read-write also acts.");

/**
 * One thing a task can ask the person for. Each kind names what the listings and refusals
 * already name, so a refusal's `next` carries the ask ready to copy (`accessRequestCall`).
 */
export const AccessAskSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("computer"),
      computerId: DeviceIdSchema.describe("Computer or phone from the refusal or computer_list."),
      access: z
        .enum(["browser", "apps", "files", "commands", "agents", "full_disk_access"])
        .describe("The capability id the device reports, or full_disk_access."),
    })
    .describe(
      "One switch a computer or phone reports as off, or macOS Full Disk Access when authorized SSH work needs protected files and the other-computers note says it is off. Never for an offline device or one agents can't use.",
    ),
  z
    .strictObject({
      kind: z.literal("app"),
      computerId: DeviceIdSchema.optional().describe(
        "The computer, from computer_apps; omit for this task's computer.",
      ),
      app: z.string().trim().min(1).max(255).describe("App name, path, or id (a Mac bundle ID)."),
      access,
    })
    .describe("One desktop app, operated through computer_use. Only a running task can ask."),
  z
    .strictObject({
      kind: z.literal("phone"),
      computerId: DeviceIdSchema.describe("The phone, from computer_apps."),
      access,
    })
    .describe(
      "A whole phone screen, operated through computer_use. A Mac-driven iPhone screen needs its own approval.",
    ),
  z
    .strictObject({
      kind: z.literal("data-app"),
      computerId: DeviceIdSchema.optional().describe(
        "Name the device when more than one offers this plugin.",
      ),
      dataApp: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .describe(
          "calendar, contacts, reminders or messages on a Mac; calendar, contacts, reminders, photos or location on an iPhone.",
        ),
      access,
    })
    .describe("A device data app, whose tools appear in plugin_search."),
  z
    .strictObject({
      kind: z.literal("plugin-account"),
      pluginId: z.string().min(1).max(256),
      requirement: z.string().min(1).max(256),
      scope: z.enum(["app", "user"]),
    })
    .describe(
      "An account linked to a plugin requirement, which can be one already saved. Credentials stay with the person.",
    ),
  z
    .strictObject({
      kind: z.literal("browser-profile"),
      profileId: BrowserProfileIdSchema.optional().describe("An existing profile to be granted."),
      name: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .optional()
        .describe("A new profile's suggested name: 1–2 plain words, e.g. Work or Finance."),
    })
    .refine((ask) => !(ask.profileId && ask.name), {
      message: "Name an existing profileId or a new profile's name, not both",
      path: ["name"],
    })
    .describe(
      "A browser profile when none in browser_profile_list fits; omit both fields to let the person choose. Signed-out work needs no new profile.",
    ),
]);
export type AccessAsk = z.input<typeof AccessAskSchema>;
export type AccessAskOf<Kind extends AccessAsk["kind"]> = Extract<
  z.output<typeof AccessAskSchema>,
  { kind: Kind }
>;

/** The call a refusal names, complete but for the reason, so the agent copies it. */
export function accessRequestCall(ask: AccessAsk): string {
  return `access_request ${JSON.stringify({ ask, reason: "<why you need it>" })}`;
}

export const AccessRequestOutputSchema = z.object({
  profile: z.object({ id: BrowserProfileIdSchema, name: z.string() }).optional(),
  pluginId: z.string().optional(),
  computerId: z.string().optional(),
  computer: z.string().optional(),
  app: z.object({ displayName: z.string(), bundleId: z.string() }).nullable().optional(),
  link: AgentLinkSchema.optional(),
  status: RequestStatusSchema.or(z.literal("blocked")),
  kind: z.string(),
  replayed: z.boolean().optional(),
  requestId: z.string().nullable(),
  next: z.string().min(1),
});

export const access_request = defineAgentTool({
  name: "access_request",
  opensRequest: true,
  title: "Request access",
  description:
    "Ask ahead for one thing this task needs. Normal calls already ask when needed. Choose a device switch, a desktop app, a phone screen, a device data app, a plugin account or a browser profile. Use the ids from discovery. Ask for several at once with parallel calls. Pending grants nothing: continue other work, and the answer returns here or resumes this task in a new Run. Never repeat a pending or declined ask in this task. Sign-ins and cards have their own tools.",
  input: z.strictObject({
    ask: AccessAskSchema,
    reason: z
      .string()
      .trim()
      .min(1)
      .max(requestReasonMaxLength)
      .describe("Why this task needs it."),
    operationKey: OperationKeySchema.optional(),
  }),
  output: AccessRequestOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
});

export const accessTools = [access_request] as const;
