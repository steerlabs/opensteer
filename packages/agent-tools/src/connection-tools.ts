import { DeviceIdSchema, requestOperationCallsMaxLength, type AgentGrant } from "@opensteer/core";
import { z } from "zod";
import type { AgentTool, AgentToolName } from "./tools/index.js";
import { opensteer_task_create } from "./tools/threads.js";
import {
  connectionStateAreas,
  connectionStateDescription,
  type StateArea,
} from "./tools/commands.js";
import { ask_person } from "./tools/person.js";

const callsLimit = requestOperationCallsMaxLength.toLocaleString("en-US");

const descriptions = {
  saved_login_request:
    'Request a login for tabId and site in a shared profile. In browser_use: openPage(tabId), focus field, await page.cdp("Opensteer.fillLogin", {loginRef, field}) (username|password|code). Scripts on the page can read filled values; never read back, print or store them.',
  card_request:
    'Request a card for tabId and site. In browser_use: openPage(tabId), focus field, await page.cdp("Opensteer.fillCard", {cardRef, field}) (number|expiry|expiry-month|expiry-year|cvc|name|billing-postal-code). Opensteer fills the card into the page without returning it. A script in that page can read it. Never read back or store it. Get purchase approval.',
  plugin_call: `Call one plugin's {path,input} from discover (max ${callsLimit} JSON chars). Pending input: plugin_resume(executionId, taskId). Pending approval: repeat with operationId.`,
  plugin_execute: `Run JS in one namespace from discover (max ${callsLimit} chars). Pending input: plugin_resume(executionId, taskId). Pending approval: repeat with operationId.`,
  plugin_resume:
    "Resume plugin input with executionId and its direct-work taskId; repeat while pending (waits <=25s).",
  opensteer_task_create:
    "Start a task for the person's agent (default account/model); track via opensteer_task_wait or opensteer_task_read.",
  opensteer_task_read: "Read messages or activity for a person-agent task (itemId for one full item).",
  opensteer_task_send:
    "Send to a person-agent task: report (context), queue (next turn; waits if paused; supports freshContext), steer (active turn). Accepted != read.",
  opensteer_task_interrupt:
    "Stop a person-agent task's active turn and pause its queue. Only the person can resume it.",
  opensteer_task_wait:
    "Wait for a person-agent task to settle or ask a question (or child taskId from discover). Timeout stops nothing; page with afterMessageId if hasMore.",
  ask_person:
    "Ask one single-choice question (decision in title, prepared work in detail; >=2 options or omit for Done/Unable). Never ask for secrets in chat.",
} satisfies Partial<Record<AgentToolName, string>>;

export function connectionHasBrowserProfiles(grant: AgentGrant) {
  return (
    grant.scope === "everything" || grant.resources.some(({ kind }) => kind === "browser-profile")
  );
}

/** What a grant, as the Home holds it, lets `computer_use` reach: Mac apps, phone screens. */
export function connectionComputerKinds(grant: AgentGrant) {
  return {
    apps:
      grant.scope === "everything" ||
      grant.resources.some(
        (r) => (r.kind === "computer-app" && r.app.kind === "mac-app") || r.kind === "device-apps",
      ),
    phones:
      grant.scope === "everything" ||
      grant.resources.some((r) => r.kind === "computer-app" && r.app.kind === "phone-screen"),
  };
}

export function connectionHasChromeTabs(grant: AgentGrant) {
  return grant.scope === "everything" || grant.resources.some(({ kind }) => kind === "chrome-tabs");
}

export const connectionDirectTools: ReadonlySet<string> = new Set([
  "browser_use",
  "browser_connect",
  "computer_use",
  "plugin_call",
  "plugin_execute",
  "plugin_resume",
  "ask_person",
  "saved_login_request",
  "card_request",
]);

const personAgentTaskTools: ReadonlySet<string> = new Set([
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
  const description = describeConnectionTool(tool, grant);
  return connectionTaskKind(tool.name) === "direct" &&
    tool.name !== "plugin_resume" &&
    tool.name !== "discover"
    ? description + " Uses a direct-work taskId."
    : description;
}

function describeConnectionTool(tool: AgentTool, grant: AgentGrant): string {
  if (tool.name === "opensteer_state")
    return connectionStateDescription(connectionStateAreas(grant));
  const profile = connectionHasBrowserProfiles(grant);
  const chrome = connectionHasChromeTabs(grant);
  const { apps, phones } = connectionComputerKinds(grant);
  if (
    tool.name === "plugin_call" &&
    grant.scope === "selected" &&
    !grant.resources.some(
      (resource) => resource.kind === "plugin" && resource.access === "read-write",
    )
  )
    return descriptions.plugin_call + " Only read tools run.";
  if (tool.name === "discover")
    return tool.description + " A taskId applies only to live reads and names direct work.";
  if (tool.name === "computer_use")
    return [
      `Run JS against one target from discover (max ${callsLimit} chars); pass computerId.`,
      ...(apps ? ["Mac app: pass app (name/bundleId), then await (await target).window()."] : []),
      ...(phones ? ["Phone: await (await target).observe()."] : []),
      "help() prints API; await calls; print() results; readOnly observes only.",
    ].join(" ");
  if (tool.name === "browser_use")
    return [
      `Run one browser script (max ${callsLimit} chars): await pages(), openPage(tabId), Playwright-style locator/goto; print() results, help() for API.`,
      ...(profile ? ["Shared profile: newPage(url, {profileId}) and page.close()."] : []),
      ...(chrome
        ? ["Shared Chrome tab: pass tabId; follows popups, cannot create/close tabs."]
        : []),
    ].join(" ");
  if (tool.name === "browser_connect")
    return [
      "Connect with stock Playwright (chromium.connectOverCDP(endpoint, { noDefaults: true })) or Puppeteer; context.newCDPSession(page) works. Attach within 1m; renew with tabId.",
      ...(profile
        ? [
            "Profile connection: controls your task's pages with profile cookies/logins for <=10m (omit tabId for blank tab).",
          ]
        : []),
      ...(chrome ? ["Shared Chrome tab: pass tabId (covers tab and popups)."] : []),
    ].join(" ");
  return descriptions[tool.name as keyof typeof descriptions] ?? tool.description;
}

const { question, options } = ask_person.input.shape.questions.element.shape;
const singleQuestion = z.strictObject({ question, options });
const pluginArguments = z.strictObject({ path: z.string(), input: z.unknown().nonoptional() });

export const connectionTaskCreateInput = z
  .strictObject(opensteer_task_create.input.shape)
  .omit({ aiAccountId: true, model: true })
  .safeExtend({
    computerId: DeviceIdSchema.optional().describe(
      "Computer to run on: a device id from opensteer_state (devices) with canRunTasks; omitted: the Home computer.",
    ),
  });

export function connectionToolInput(tool: AgentTool, grant: AgentGrant): z.ZodObject {
  let input: z.ZodObject = tool.input;
  switch (tool.name) {
    case "opensteer_state":
      input = z.strictObject({
        area: z.enum(connectionStateAreas(grant) as [StateArea, ...StateArea[]]),
      });
      break;
    case "ask_person":
      input = tool.input.safeExtend({ questions: z.array(singleQuestion).length(1) });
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
    case "plugin_resume":
      input = tool.input.required({ taskId: true });
      break;
    case "opensteer_task_create":
      input = connectionTaskCreateInput;
      break;
  }
  if (
    (tool.name === "browser_use" || tool.name === "browser_connect") &&
    !connectionHasBrowserProfiles(grant)
  )
    input = z.strictObject(input.shape).omit({ profileId: true }).required({ tabId: true });
  if (connectionTaskKind(tool.name) === "person-agent" && "taskId" in input.shape)
    input = z.strictObject(input.shape).required({ taskId: true });
  return input;
}

export function connectionToolSchema(tool: AgentTool, grant: AgentGrant) {
  const input = connectionToolInput(tool, grant);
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
