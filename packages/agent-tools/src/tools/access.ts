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
      computerId: DeviceIdSchema.describe("Computer from the refusal or computer_list."),
      access: z
        .enum(["apps", "files", "full_disk_access"])
        .describe("apps is Computer Use. files is files and commands."),
    })
    .describe(
      "What agents may use on a computer as a whole. full_disk_access is macOS's own, for authorized SSH work that needs protected files when the other-computers note says it is off. Never for an offline device or one set to No access.",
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
      "A phone's screen, operated through computer_use. What its Mac allows never covers an iPhone's screen.",
    ),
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
    "Ask ahead for one thing this task needs. Normal calls already ask when needed. Choose a computer's apps or files, one desktop app, a phone's screen, a plugin account or a browser profile. A plugin set to Ask first asks when you call it. Use the ids from discovery. Pending grants nothing: continue other work, and the answer returns here or resumes this task in a new Run. Never repeat a pending or declined ask in this task. Sign-ins and cards have their own tools.",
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
