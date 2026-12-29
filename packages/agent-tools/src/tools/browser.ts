import { defineAgentTool } from "../registry.js";
import {
  requestOperationCallsMaxLength,
  BrowserProfileIdSchema,
  BrowserSurfaceIdSchema,
} from "@opensteer/core";

import { z } from "zod";
import { TabIdSchema } from "@opensteer/core";
import { StandardCdpModeSchema } from "@opensteer/protocol/standard-cdp";
import { ComputerUseOutputSchema } from "./computer-outputs.js";
import { directInput, directOutput, scriptInput } from "./tabs.js";

import { OperationKeySchema } from "./inputs.js";
import {
  BrowserProfileListOutputSchema,
  CopyChromeCookiesOutputSchema,
  UseSavedLoginOutputSchema,
  UseCardOutputSchema,
  AgentPersonOutputSchema,
} from "./outputs.js";
export const browser_profile_list = defineAgentTool({
  name: "browser_profile_list",
  title: "List browser profiles",
  description:
    "List the person's browser profiles and the sites whose Chrome cookies they let Opensteer copy. Each profile opens only on its home computer. home.reachable reports whether that computer is available. A profile's name never proves a login.",
  input: z.strictObject({}),
  output: BrowserProfileListOutputSchema,
  access: "read",
  callers: ["run", "program", "connection"] as const,
});

export const card_request = defineAgentTool({
  name: "card_request",
  opensRequest: true,
  title: "Request a saved card",
  description:
    "Ask the person to approve a saved card for this checkout site. Each Mac keeps its own cards, filled only in that Mac's browser. With cardRef, focus each field and call fillCard(cardRef, field). Opensteer fills the card into the page without returning it; scripts in the page can read it, so never read back, print, log, copy or save card values. Approval covers filling, not permission to buy: the person's request must cover the purchase.",
  input: z.strictObject({
    site: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .describe("The checkout page's origin, with its https:// scheme."),
    reason: z.string().trim().min(1).max(500),
    tabId: BrowserSurfaceIdSchema,
    taskId: directInput.taskId,
    operationKey: OperationKeySchema.optional(),
    operationId: directInput.operationId,
  }),
  output: z.union([UseCardOutputSchema, AgentPersonOutputSchema]),
  access: "write",
  callers: ["run", "connection"] as const,
});

const SiteInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(2_048)
  .describe("Such as github.com; covers its subdomains.");
const ReasonInputSchema = z.string().trim().min(1).max(500);

export const chrome_cookies_request = defineAgentTool({
  name: "chrome_cookies_request",
  opensRequest: true,
  title: "Request Chrome cookies",
  description:
    'Sign in by copying the person\'s Chrome cookies for site into tabId, with their approval. Nothing to type, but some sites (often banks) tie a login to the original browser and refuse copies; saved_login_request signs in fresh instead. Fulfilled alone does not mean cookies arrived: on cookiesStatus "copied", reload and check the account. Results omit cookie values.',
  input: z
    .strictObject({
      reason: ReasonInputSchema,
      tabId: BrowserSurfaceIdSchema,
      site: SiteInputSchema,
    })
    .safeExtend({ operationKey: OperationKeySchema.optional() }),
  output: CopyChromeCookiesOutputSchema,
  access: "write",
  callers: ["run"] as const,
});

export const saved_login_request = defineAgentTool({
  name: "saved_login_request",
  opensRequest: true,
  title: "Request a saved login",
  description:
    'Sign in with a login saved in Opensteer Passwords, with the person\'s approval (websites in a Mac\'s browser, from that Mac\'s own saved logins; omit tabId for a genuine Mac or phone app). With loginRef, focus each field and call fillLogin(loginRef, "username" | "password" | "code"), or in an app type {loginRef, field}; then submit and check the account. Opensteer fills the value without returning it. A sign-in the person asked for covers its emailed or texted code: read it through a plugin you already have and enter it only into the genuine challenge. The reference lasts about an hour; call again to sign back in. When Passwords lacks the login or is off, Opensteer shows the person how to fix it and tells you once a login is saved; that status holds only when returned, so call again when the person says it is fixed.',
  input: z
    .strictObject({
      reason: ReasonInputSchema,
      tabId: BrowserSurfaceIdSchema.optional().describe(
        "Tab showing the sign-in form; omit for a genuine app.",
      ),
      site: SiteInputSchema,
    })
    .safeExtend({
      taskId: directInput.taskId,
      operationKey: OperationKeySchema.optional(),
      operationId: directInput.operationId,
    }),
  output: z.union([UseSavedLoginOutputSchema, AgentPersonOutputSchema]),
  access: "write",
  callers: ["run", "connection"] as const,
});

/** Where a connected agent's browser work happens: a tab it can see, or a profile shared with it. */
const browserPlace = {
  tabId: TabIdSchema.optional(),
  profileId: BrowserProfileIdSchema.optional(),
};

export const browser_use = defineAgentTool({
  name: "browser_use",
  title: "Run a browser script",
  description:
    "Run one browser script in a granted profile. In Supervised and Auto-accept edits the person reviews the script before it runs. opensteer_request_read({requestId, waitMs}) waits for a decision without running the script. Approval applies once to the matching script and target with requestId as operationKey. await pages() finds your tabs, openPage(tabId) binds one and newPage(url, { profileId }) opens one. Pages have goto, getByRole, locator, js(expression), cdp(method, params) and screenshot(), which captures the viewport without resizing the person's view. Await every call; print() results; handles kept on globalThis last for this task. Saved passwords and cards need saved_login_request and card_request. Look at the page before repeating an uncertain action.",
  input: z.strictObject({
    code: z.string().min(1).max(requestOperationCallsMaxLength),
    ...browserPlace,
    ...scriptInput,
  }),
  output: ComputerUseOutputSchema,
  access: "write",
  callers: ["connection", "run", "program"] as const,
  openWorld: true,
  destructive: true,
});

export const browser_connect = defineAgentTool({
  name: "browser_connect",
  title: "Connect to a browser profile",
  description:
    "Get a WebSocket endpoint for chromium.connectOverCDP() for a granted profile (your task's own pages, with every cookie and signed-in site in the profile). Use the returned connect line once within a minute, before expiresAt. The connection lasts as long as your access. Supervised approvals and exclusive connections last at most 10 minutes.",
  input: z.strictObject({ ...browserPlace, ...directInput }),
  output: z
    .object({
      reopened: z.boolean(),
      note: z.string(),
      endpoint: z.string().max(2_048),
      mode: StandardCdpModeSchema,
      connect: z.string().max(200),
      tabId: TabIdSchema,
      expiresAt: z.iso.datetime({ offset: true }),
      connectionExpiresAt: z.iso.datetime({ offset: true }),
      duration: z.string(),
    })
    .partial()
    .extend(directOutput),
  access: "write",
  callers: ["connection"] as const,
  openWorld: true,
  destructive: true,
});

export const browserTools = [
  browser_use,
  browser_connect,
  browser_profile_list,
  saved_login_request,
  chrome_cookies_request,
  card_request,
] as const;
