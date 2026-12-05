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
    "List browser profiles and sites approved for Chrome cookie copy. Profiles open only on their home computer (if offline, stop; never substitute). A name never proves login.",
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
    "Request a saved card for checkout in the Home computer's browser only. With cardRef, focus each field and call fillCard(cardRef, field); Opensteer fills without returning values (scripts on the page can read them; never read back, print, log, copy or save). Approval covers filling, not permission to buy.",
  input: z.strictObject({
    site: z.string().trim().min(1).max(2048),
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

const SiteInputSchema = z.string().trim().min(1).max(2_048).describe("Site, e.g. github.com (covers subdomains).");
const ReasonInputSchema = z.string().trim().min(1).max(500);

export const chrome_cookies_request = defineAgentTool({
  name: "chrome_cookies_request",
  opensRequest: true,
  title: "Request Chrome cookies",
  description:
    'Copy the person\'s Chrome cookies for site into tabId with approval (some sites refuse copied cookies; use saved_login_request instead). On cookiesStatus "copied", reload and check the account; fulfilled alone does not prove cookies arrived.',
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
    'Request a login from Opensteer Passwords (Home browser for web, or omit tabId for a genuine app). With loginRef (~1h), fill via fillLogin(loginRef, "username"|"password"|"code") or app type({loginRef, field}). Opensteer fills without returning values; never read back, print or store them. Statuses (missing/off/unconfigured) apply only when returned; call again if the person says it is fixed.',
  input: z
    .strictObject({
      reason: ReasonInputSchema,
      tabId: BrowserSurfaceIdSchema.optional().describe("Sign-in tab; omit for native apps."),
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
    "Ask the person to create or choose a profile when none in browser_profile_list fits (not for available profiles or merely signed-out browsing). Only the person creates/grants profiles; pending grants none.",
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
    "Run a browser script in a granted profile or shared Chrome tab (pass tabId). await pages(), openPage(tabId), newPage(url, {profileId}); Playwright-style locator/goto/js/cdp/screenshot. Keep handles on globalThis; look before repeating uncertain outcomes. Saved logins/cards require saved_login_request/card_request.",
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
    "Get a WebSocket endpoint for chromium.connectOverCDP() on a granted profile (<=10m, full profile cookies/logins) or shared Chrome tab (pass tabId; covers tab and popups). Attach within 1m; use returned connect line verbatim.",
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
