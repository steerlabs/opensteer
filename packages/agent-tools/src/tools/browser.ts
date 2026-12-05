import { defineAgentTool } from "../registry.js";
import { BrowserProfileIdSchema, BrowserSurfaceIdSchema, ThreadIdSchema } from "@opensteer/core";

import { z } from "zod";
import { TabIdSchema } from "@opensteer/core";
import { StandardCdpModeSchema } from "@opensteer/protocol/standard-cdp";
import { ComputerUseOutputSchema } from "./computer-outputs.js";
import { directInput, directOutput } from "./tabs.js";

import { OperationKeySchema, BrowserAccessSuggestionInputSchema } from "./inputs.js";
import {
  BrowserProfileListOutputSchema,
  CopyChromeCookiesOutputSchema,
  UseSavedLoginOutputSchema,
  UseCardOutputSchema,
  SessionPersonOutputSchema,
  RequestCreationOutputSchema,
} from "./outputs.js";
export const browser_profile_list = defineAgentTool({
  name: "browser_profile_list",
  title: "List browser profiles",
  description:
    "List the person's browser profiles and the sites whose Chrome cookies they let Opensteer copy. Each profile opens only on its home computer; if that computer is offline, name it and stop rather than substitute another profile. A profile's name never proves a login.",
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
    "Ask the person to approve a saved card for this checkout site, in the Home computer's browser only. With cardRef, focus each field and call fillCard(cardRef, field). Opensteer fills the card into the page without returning it; scripts in the page can read it, so never read back, print, log, copy or save card values. Approval covers filling, not permission to buy: the person's request must cover the purchase.",
  input: z.strictObject({
    site: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .describe("The checkout page's origin, with its https:// scheme."),
    reason: z.string().trim().min(1).max(500),
    tabId: BrowserSurfaceIdSchema,
    taskId: ThreadIdSchema.optional(),
    operationKey: OperationKeySchema.optional(),
    operationId: directInput.operationId,
  }),
  output: z.union([UseCardOutputSchema, SessionPersonOutputSchema]),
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
    'Sign in with a login saved in Opensteer Passwords, with the person\'s approval (websites in the Home computer\'s browser; omit tabId for a genuine Mac or phone app). With loginRef, focus each field and call fillLogin(loginRef, "username" | "password" | "code"), or in an app type {loginRef, field}; then submit and check the account. Opensteer fills the value without returning it. The reference lasts about an hour; call again to sign back in. When Passwords lacks the login or is off, Opensteer shows the person how to fix it and tells you once a login is saved; that status holds only when returned, so call again when the person says it is fixed.',
  input: z
    .strictObject({
      reason: ReasonInputSchema,
      tabId: BrowserSurfaceIdSchema.optional().describe(
        "Tab showing the sign-in form; omit for a genuine app.",
      ),
      site: SiteInputSchema,
    })
    .safeExtend({
      taskId: ThreadIdSchema.optional(),
      operationKey: OperationKeySchema.optional(),
      operationId: directInput.operationId,
    }),
  output: z.union([UseSavedLoginOutputSchema, SessionPersonOutputSchema]),
  access: "write",
  callers: ["run", "connection"] as const,
});

export const browser_profile_request = defineAgentTool({
  name: "browser_profile_request",
  opensRequest: true,
  title: "Request a browser profile",
  description:
    "Ask the person for a browser profile when none in browser_profile_list fits: they want a new one, or the work needs a separate identity. An available profile just opens. Signed-out work does not need a new profile: a profile browses signed-out sites with an aged identity, while a Guest tab is a brand-new browser that sites challenge more. Only the person creates or grants profiles; when fulfilled, open the profile the result names.",
  input: z
    .strictObject({
      reason: z.string().trim().min(1).max(500),
      suggestion: BrowserAccessSuggestionInputSchema,
    })
    .safeExtend({ operationKey: OperationKeySchema.optional() }),
  output: RequestCreationOutputSchema,
  access: "write",
  callers: ["run", "program"] as const,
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
    "Run a browser script in a granted profile or a Chrome tab the person shared (pass its tabId; its popups and signed-in sites are reachable, but creating or closing tabs needs a separate browser context). await pages() finds your tabs, openPage(tabId) binds one and newPage(url, { profileId }) opens one. Pages have goto, getByRole, locator, js(expression), cdp(method, params) and screenshot(), which captures the viewport without resizing the person's view. Await every call; print() results; handles kept on globalThis last for this task. Saved passwords and cards need saved_login_request and card_request. Look at the page before repeating an uncertain action.",
  input: z.strictObject({
    code: z.string().min(1).max(65_536),
    ...browserPlace,
    ...directInput,
  }),
  output: ComputerUseOutputSchema,
  access: "write",
  callers: ["connection"] as const,
  openWorld: true,
  destructive: true,
});

export const browser_connect = defineAgentTool({
  name: "browser_connect",
  title: "Connect to a browser profile",
  description:
    "Get a WebSocket endpoint for chromium.connectOverCDP() for a granted profile (your task's own pages, with every cookie and signed-in site in the profile, for up to 10 minutes) or a Chrome tab the person shared (pass its tabId; covers the tab and its popups). Connect within a minute using the returned connect line exactly; it ends when time runs out or the person stops or disconnects you.",
  input: z.strictObject({ ...browserPlace, ...directInput }),
  output: z
    .object({
      endpoint: z.string().max(2_048),
      mode: StandardCdpModeSchema,
      connect: z.string().max(200),
      tabId: TabIdSchema,
      expiresAt: z.iso.datetime({ offset: true }),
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
  browser_profile_request,
  saved_login_request,
  chrome_cookies_request,
  card_request,
] as const;
