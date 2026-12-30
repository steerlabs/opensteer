import {
  DeviceIdSchema,
  givenResources,
  TabIdSchema,
  ThreadIdSchema,
  requestOperationCallsMaxLength,
  type AgentGrant,
} from "@opensteer/core";
import { z } from "zod";
import type { AgentTool, AgentToolName } from "./tools/index.js";
import { opensteer_task_create } from "./tools/threads.js";
import {
  connectionStateAreas,
  connectionStateDescription,
  stateInputFor,
} from "./tools/commands.js";
import { SingleAnswerQuestionSchema } from "./tools/person.js";

const callsLimit = requestOperationCallsMaxLength.toLocaleString("en-US");

const descriptions = {
  saved_login_request:
    'Request a login for tabId and site in a shared profile. In browser_use: const page = await openPage(tabId); focus the field, then await page.cdp("Opensteer.fillLogin", {loginRef, field}) with field username, password or code. A script controlling the page can read filled values; never read them back, print or store them.',
  card_request:
    'Request a card for tabId and site. In browser_use: const page = await openPage(tabId); focus the field, then await page.cdp("Opensteer.fillCard", {cardRef, field}) with field number, expiry, expiry-month, expiry-year, cvc, name or billing-postal-code. Opensteer fills the card into the page without returning it. A script in that page can read it. Never read it back or store it. Filling is not purchase approval; get that from the person.',
  plugin_call: `Call one plugin's {path,input} from discover (at most ${callsLimit} JSON characters). Pending input: plugin_resume(executionId). Pending approval: repeat with operationId.`,
  plugin_execute: `Run JavaScript in one namespace from discover, up to ${callsLimit} characters. Pending input: plugin_resume(executionId). Pending approval: repeat with operationId.`,
  plugin_resources:
    "List shared plugin schedules, workflow runs or webhook metadata by pluginId. This read omits workflow outputs and definitions.",
  plugin_resume:
    "Resume plugin input with executionId. Each call waits up to 25 seconds while pending.",
  opensteer_task_read:
    "Read messages or activity of a task run by the person's agent; itemId reads one full item.",
  opensteer_task_queue:
    "List waiting inputs for a task. Use the IDs and revisions with commands offered by opensteer_commands.",
  opensteer_task_send:
    "Send to a task run by the person's agent: report leaves context, queue requests a turn and waits if paused, steer speaks to its current turn. freshContext applies only to queue. Accepted does not mean read.",
  opensteer_task_interrupt:
    "Stop the current turn of a task run by the person's agent and hold its queue. Only the person can resume it.",
  opensteer_task_wait:
    "Wait for a task run by the person's agent to settle or ask a question; a child taskId from discover gets its delegated result. A timeout leaves work running. If hasMore, wait again after the last message.",
  show_to_person:
    "Put a tabId or taskId on the person's screen, over whatever is there. Use it when they ask to see something. changed and already-visible mean it is there, in view unless foreground is false. Follow the instructions in next if present.",
  ask_person:
    "Ask one question. Omit options for typing. Set custom to allow typing alongside choices, required for a single choice. Answers give information only. Never ask for secrets or use an answer as approval.",
} satisfies Partial<Record<AgentToolName, string>>;

/** What a grant, as the Home holds it, lets `computer_use` reach: desktop apps, phone screens. */
export function connectionComputerKinds(grant: AgentGrant) {
  return {
    apps:
      grant.scope === "everything" ||
      givenResources(grant).some(
        (r) => (r.kind === "device-thing" && r.app !== undefined) || r.kind === "device-apps",
      ),
    phones:
      grant.scope === "everything" ||
      // A whole device may be a phone.
      givenResources(grant).some(
        (r) => (r.kind === "device-thing" && r.thing === "screen") || r.kind === "device",
      ),
  };
}

export const connectionDirectTools: ReadonlySet<string> = new Set([
  "browser_use",
  "browser_connect",
  "computer_use",
  "plugin_call",
  "plugin_execute",
  "plugin_resume",
  "ask_person",
  "show_to_person",
  "saved_login_request",
  "card_request",
]);

const personAgentTaskTools: ReadonlySet<string> = new Set([
  "opensteer_task_queue",
  "opensteer_task_read",
  "opensteer_task_send",
  "opensteer_task_interrupt",
  "opensteer_task_wait",
]);

export function connectionTaskKind(name: string) {
  if (name === "discover" || connectionDirectTools.has(name)) return "direct";
  if (personAgentTaskTools.has(name)) return "person-agent";
  return undefined;
}

export function connectionToolDescription(tool: AgentTool, grant: AgentGrant): string {
  if (tool.name === "opensteer_state")
    return connectionStateDescription(connectionStateAreas(grant), grant.scope === "everything");
  if (tool.name === "opensteer_task_create")
    return [
      "Start a task for the person's agent with their default account and model.",
      ...(connectionStateAreas(grant).includes("devices")
        ? ["Choose a computer with opensteer_state (devices), or omit computerId for the Home."]
        : []),
      "For heavy work on a Cloud Computer, ask the agent to use pcc run -- <command>. It can use an extra computer or wait for a turn locally.",
      "Use taskId with opensteer_task_wait or opensteer_task_read.",
    ].join(" ");
  const { apps, phones } = connectionComputerKinds(grant);
  if (tool.name === "computer_use")
    return [
      `Run JavaScript against one target from discover, up to ${callsLimit} characters. Pass computerId.`,
      ...(apps
        ? ["For a Mac app pass app (name or bundleId), then await (await target).window()."]
        : []),
      ...(phones ? ["For a phone use await (await target).observe()."] : []),
      "help() prints the API. Await calls and print() results. readOnly observes without input.",
    ].join(" ");
  if (tool.name === "browser_use")
    return [
      `Run one browser script, up to ${callsLimit} characters. Await pages(), openPage(tabId), page.goto() and page.locator() actions (Playwright names where supported). print() results; help() shows the full API.`,
      "In a shared profile, await newPage(url, {profileId}) opens a tab and await page.close() closes it.",
    ].join(" ");
  if (tool.name === "browser_connect")
    return [
      "Use the returned connect line with stock Playwright (chromium.connectOverCDP(endpoint)) or Puppeteer; context.newCDPSession(page) works. Use the address once within a minute, before expiresAt. For another address, reuse the returned tabId.",
      "A profile connection controls your own pages, with every cookie and signed-in site in the profile. Without tabId it opens a blank tab. The connection lasts as long as your access. Supervised approvals and exclusive connections last at most 10 minutes.",
    ].join(" ");
  return descriptions[tool.name as keyof typeof descriptions] ?? tool.description;
}

const pluginArguments = z.strictObject({ path: z.string(), input: z.unknown().nonoptional() });

export const connectionTaskCreateInput = z
  .strictObject(opensteer_task_create.input.shape)
  .omit({ aiAccountId: true, model: true, accessMode: true })
  .safeExtend({
    computerId: DeviceIdSchema.optional().describe(
      "Computer to run on: a device id from opensteer_state (devices) with canRunTasks; omitted: the Home computer.",
    ),
  });

const queueListInput = z.strictObject({ taskId: ThreadIdSchema, action: z.literal("list") });

/** The actual input contract for connected callers. Use it when parsing calls
 * as well as when describing the supported input. */
export function connectionCallInput(tool: AgentTool) {
  switch (tool.name) {
    case "opensteer_task_create":
      return connectionTaskCreateInput;
    case "opensteer_task_queue":
      return queueListInput;
    case "ask_person":
      // Keep accepting explicit multiSelect: false from older callers.
      return tool.input.safeExtend({
        questions: z
          .array(
            SingleAnswerQuestionSchema.safeExtend({ multiSelect: z.literal(false).optional() }),
          )
          .length(1),
      });
    default:
      return tool.input;
  }
}

export function connectionToolInput(tool: AgentTool, grant: AgentGrant): z.ZodObject {
  let input: z.ZodObject = connectionCallInput(tool);
  switch (tool.name) {
    case "opensteer_command":
      input = tool.input.omit({ onPending: true, taskId: true });
      break;
    case "opensteer_state":
      input = stateInputFor(connectionStateAreas(grant));
      break;
    case "ask_person":
      input = tool.input.safeExtend({ questions: z.array(SingleAnswerQuestionSchema).length(1) });
      break;
    case "show_to_person":
      input = tool.input.omit({ reason: true }).extend({
        target: z.union([
          z.strictObject({ tabId: TabIdSchema }),
          z.strictObject({ taskId: ThreadIdSchema }),
        ]),
      });
      break;
    case "saved_login_request":
    case "card_request":
      input = z.strictObject(tool.input.shape).required({ tabId: true });
      break;
    case "computer_use":
      input = tool.input
        .required({ computerId: true })
        .safeExtend({ code: z.string().min(1).max(requestOperationCallsMaxLength) });
      const { apps, phones } = connectionComputerKinds(grant);
      if (!apps) input = z.strictObject(input.shape).omit({ app: true });
      if (!phones) input = z.strictObject(input.shape).required({ app: true });
      break;
    case "browser_use":
      input = tool.input.safeExtend({
        code: z.string().min(1).max(requestOperationCallsMaxLength),
      });
      break;
    case "plugin_call":
      input = z.strictObject({
        ...tool.input.shape,
        calls: z.union([pluginArguments, z.array(pluginArguments).min(1).max(100)]),
      });
      break;
    case "plugin_execute":
      input = tool.input
        .required({ namespace: true })
        .safeExtend({ code: z.string().min(1).max(requestOperationCallsMaxLength) });
      break;
  }
  if (connectionTaskKind(tool.name) === "person-agent" && "taskId" in input.shape)
    input = z.strictObject(input.shape).required({ taskId: true });
  return input;
}

export function connectionToolSchema(tool: AgentTool, grant: AgentGrant) {
  let input = connectionToolInput(tool, grant);
  // Direct work belongs to no task: a taskId an older prompt sends is accepted and ignored, never
  // offered.
  if (connectionTaskKind(tool.name) === "direct" && "taskId" in input.shape)
    input = input.omit({ taskId: true });
  const advertised =
    "operationId" in input.shape ? input.safeExtend({ operationId: z.string().optional() }) : input;
  return z.toJSONSchema(advertised, {
    io: "input",
    override: ({ jsonSchema }) => {
      delete jsonSchema.description;
      delete jsonSchema.default;
      if (jsonSchema.additionalProperties === true) delete jsonSchema.additionalProperties;
      if (jsonSchema.enum !== undefined || jsonSchema.const !== undefined) delete jsonSchema.type;
      if (jsonSchema.format === "uuid") delete jsonSchema.format;
      if (jsonSchema.minLength === 1) delete jsonSchema.minLength;
      if (jsonSchema.maxLength !== requestOperationCallsMaxLength) delete jsonSchema.maxLength;
      if (jsonSchema.minimum === 1) delete jsonSchema.minimum;
      if (jsonSchema.minimum === 0) delete jsonSchema.minimum;
      delete jsonSchema.maximum;
    },
  });
}
