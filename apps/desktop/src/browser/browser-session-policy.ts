import type { DesktopDownloads } from "../downloads/desktop-downloads.js";
import type { Session } from "electron";
import {
  AcceptChStore,
  applyBrowserRequestIdentityHeaders,
  browserIdentity,
  clientHintHeaderMap,
  isChromiumDerivativeAuthOrigin,
  isExtensionUrl,
  type BrowserSystemIdentity,
} from "@opensteer/browser-core";
import {
  isDynamicExtensionHop,
  recordDynamicExtensionRequestHop,
  recordExtensionRedirect,
  takeDynamicExtensionRequestHop,
} from "./extensions/extension-redirects.js";
import { isPdfViewerOrigin, isPdfViewerUrl } from "./extensions/pdf-viewer.js";
import { mayReachExtensionResource } from "./extensions/web-accessible.js";
import { isLoopbackHostname } from "@opensteer/core";
import { browserPagePermissionsPolicy } from "@opensteer/browser-runtime-core/page-policy";
import {
  homeElsewhereText,
  isHomeSessionCookieName,
  type ThisHomeAddressSet,
} from "@opensteer/shared/homeAddress";

export { homeElsewhereText };

export { browserIdentity, chromeUserAgent } from "@opensteer/browser-core";
export type { BrowserIdentity, BrowserUserAgentMetadata } from "@opensteer/browser-core";

/** Tabs whose page was refused one of this Home's addresses, until they show where it opens. */
const homeRefusals = new Set<number>();

/** Whether this tab's last page was refused because it was this Home's; asked once per refusal. */
export function takeHomeRefusal(webContentsId: number): boolean {
  return homeRefusals.delete(webContentsId);
}

/**
 * Removes this Home's session cookies from a browser profile it owns, once at start (G1): a profile
 * from before this rule may hold one. None can arrive again, since none of its pages loads here.
 */
export async function forgetHomeSessionCookies(session: Pick<Session, "cookies">): Promise<void> {
  for (const cookie of await session.cookies.get({}))
    if (isHomeSessionCookieName(cookie.name)) {
      const host = (cookie.domain ?? "").replace(/^\./u, "");
      await session.cookies
        .remove(`${cookie.secure ? "https" : "http"}://${host}${cookie.path ?? "/"}`, cookie.name)
        .catch(() => undefined);
    }
}

export interface BrowserSessionPolicyOptions {
  readonly provider?: boolean;
  readonly requestGate?: BrowserSessionRequestGate;
  readonly onUploadRequest?: (webContentsId: number, requestId: number) => void;
  readonly onRequestFinished?: (requestId: number) => void;
  readonly onMainFrameRequest?: (webContentsId: number, method: string) => void;
  /** Whether a WebContents is currently controlled by a connected agent (cancels the profile's `chrome-extension:` requests and denies clipboard writes). */
  readonly isConnectionWebContents?: (webContentsId: number) => boolean;
  /**
   * Called in `setPermissionRequestHandler` right before granting a human page's
   * `clipboard-sanitized-write` request. Returns `undefined` when no remote scope
   * is active; otherwise resolves with a callback invoked right after `callback(true)`.
   */
  readonly onClipboardWriteRequest?: (
    webContentsId: number,
  ) => Promise<() => void> | (() => void) | undefined;
  /** This Home's addresses, as the Home last told this browser (G1). */
  readonly homeAddresses?: () => ThisHomeAddressSet;
  /**
   * Called before a tab loads a page where the person acts as themselves (`isPersons`): when it
   * returns, no agent is on the tab, nor anything one prepared there.
   */
  readonly onOwnPage?: (webContentsId: number) => void;
  readonly acceptLanguages?: string;
  readonly system?: BrowserSystemIdentity;
  /** Sanitized `Opensteer/<version>` token appended on Chromium-derivative auth origins (e.g. `accounts.google.com`). */
  readonly browserProductToken?: string;
  readonly downloads: Pick<DesktopDownloads, "accept">;
  /** Absolute path of the bundled `browser-page-preload.cjs`. */
  readonly pagePolicyPreloadPath: string;
}

/** Single host-system identity shared by session Client Hints and Electron pages. */
export function electronBrowserSystemIdentity(): BrowserSystemIdentity {
  return {
    architecture: process.arch === "arm64" ? "arm" : process.arch === "x64" ? "x86" : "",
    bitness: process.arch === "arm64" || process.arch === "x64" ? "64" : "",
    platformVersion:
      process.platform === "darwin" && typeof process.getSystemVersion === "function"
        ? process.getSystemVersion()
        : "",
    ...(process.versions.chrome ? { fullVersion: process.versions.chrome } : {}),
  };
}

/**
 * Permissions Chromium grants without asking and that genuinely work in this
 * browser; everything else stays denied until a person-facing prompt exists.
 */
const grantedPermissions = new Set([
  "background-sync",
  "clipboard-sanitized-write",
  "fullscreen",
  "payment-handler",
  "screen-wake-lock",
  "sensors",
]);
// Clipboard reads stay denied for all pages (`clipboard-read` and
// `deprecated-sync-clipboard-read` are never granted). Sanitized writes
// (`clipboard-sanitized-write`, which Chromium already gates on transient user
// activation) are granted for human-controlled pages so website Copy buttons
// work, while staying denied for connected-agent WebContents. The CDP router
// continues to refuse a connected agent's copy, cut, paste and clipboard
// permission grants.
/** Expands each preferred language with its base language, as Chrome does. */
export function browserAcceptLanguages(preferred: readonly string[]): string {
  const languages: string[] = [];
  for (const language of preferred) {
    if (!languages.includes(language)) languages.push(language);
    const base = language.split("-")[0];
    if (base && base !== language && !languages.includes(base)) languages.push(base);
  }
  return languages.join(",");
}

/**
 * Configures Chromium command-line switches required by Opensteer's desktop
 * browser before `app.whenReady()`. Electron has no native FedCM dialog UI, so
 * disabling `FedCm` prevents sites offering Google One Tap from stalling while
 * preserving any caller-supplied `--disable-features` values.
 */
export function configureElectronBrowserCommandLine(
  commandLine: Pick<Electron.CommandLine, "getSwitchValue" | "appendSwitch">,
): void {
  const existing = commandLine.getSwitchValue("disable-features").trim();
  const features = existing
    ? existing
        .split(",")
        .map((feature) => feature.trim())
        .filter((feature) => feature.length > 0)
    : [];
  if (!features.includes("FedCm")) features.push("FedCm");
  commandLine.appendSwitch("disable-features", features.join(","));
  // Left pages are not kept.
  commandLine.appendSwitch("disable-back-forward-cache");
}

const requestGates = new WeakMap<Session, BrowserSessionRequestGate>();
const sessionHeaderStates = new WeakMap<Session, { provider: boolean; acceptCh: AcceptChStore }>();
export function bindBrowserSessionRequestGate(
  session: Session,
  gate: BrowserSessionRequestGate,
): void {
  requestGates.set(session, gate);
}

/**
 * The rules every Browser Session page shares: no device permissions except
 * HTML fullscreen, downloads owned by the desktop, negotiated WebAuthn policy, only web schemes
 * (the browser's own only for its PDF viewer), and a Chrome user agent.
 */
export function applyBrowserSessionPolicy(
  session: Session,
  options: BrowserSessionPolicyOptions,
): void {
  if (options.requestGate) bindBrowserSessionRequestGate(session, options.requestGate);
  const identity = browserIdentity(
    session.getUserAgent(),
    options.system ?? electronBrowserSystemIdentity(),
  );
  session.setUserAgent(
    identity.userAgent,
    ...(options.acceptLanguages ? [options.acceptLanguages] : []),
  );
  session.webRequest.onBeforeRequest((details, callback) => {
    // G1: no address of this Home loads in a browser the Home owns, for anyone: a page, a popup, a
    // frame, a redirect hop (each is asked here), a worker or a service worker (no WebContents).
    // Its pages never load here, so nobody signs in to it here and its session cookie never
    // exists in these profiles. One scan of the address for the person's own pages.
    if (options.homeAddresses?.().includesReported(details.url) === true) {
      if (details.resourceType === "mainFrame" && details.webContentsId !== undefined)
        homeRefusals.add(details.webContentsId);
      callback({ cancel: true });
      return;
    }
    if (
      details.resourceType === "mainFrame" &&
      details.webContentsId !== undefined &&
      options.homeAddresses?.().isPersons(details.url) === true
    )
      options.onOwnPage?.(details.webContentsId);
    if (details.webContentsId !== undefined && !["GET", "HEAD"].includes(details.method))
      options.onUploadRequest?.(details.webContentsId, details.id);
    if (details.resourceType === "mainFrame" && details.webContentsId !== undefined)
      options.onMainFrameRequest?.(details.webContentsId, details.method);
    const kind = classifyBrowserRequest(details.url);
    if (kind === "denied") callback({ cancel: true });
    else if (kind === "browser") callback({ cancel: !isPdfViewerResourceRequest(details) });
    // An extension's own files are part of the browser, not the web: they
    // never wait for the profile's cookies, and its worker starts from them.
    // Pages controlled by a connected agent cannot load or probe the profile's extensions (M1a,
    // S1), nor open any extension page as their own; the built-in PDF viewer is the browser's,
    // so a PDF shows in their pages too. Any page loads only what an extension lists as
    // web-accessible for it.
    else if (kind === "extension") {
      const cancel =
        (details.webContentsId !== undefined &&
          options.isConnectionWebContents?.(details.webContentsId) === true &&
          (details.resourceType === "mainFrame" || !isPdfViewerUrl(details.url))) ||
        !mayRequestExtensionResource(session, details);
      callback({ cancel });
    } else if (requestGates.has(session))
      requestGates.get(session)!.beforeRequest(details.webContentsId, callback);
    else callback({ cancel: false });
  });
  // A navigation a server redirects into an extension is judged by the origin that redirects
  // (W1): only this hook names it, before the page's `will-redirect` takes it. It also sees
  // Chromium's own rewrite of an extension's dynamic address into its static one, for any request.
  session.webRequest.onBeforeRedirect(
    { urls: ["<all_urls>", "chrome-extension://*/*"] },
    (details) => {
      if (!details.redirectURL.includes("chrome-extension:")) return;
      const navigation =
        details.resourceType === "mainFrame" || details.resourceType === "subFrame";
      if (!navigation) {
        if (isDynamicExtensionHop(details.url, details.redirectURL))
          recordDynamicExtensionRequestHop(session, details.id, details.redirectURL);
        return;
      }
      if (details.webContentsId === undefined || !isExtensionUrl(details.redirectURL)) return;
      let frameTreeNodeId: number | undefined;
      try {
        frameTreeNodeId = details.frame?.frameTreeNodeId;
      } catch {
        frameTreeNodeId = undefined;
      }
      if (frameTreeNodeId === undefined) return;
      recordExtensionRedirect(
        session,
        details.webContentsId,
        frameTreeNodeId,
        details.url,
        details.redirectURL,
      );
    },
  );
  if (options.onRequestFinished) {
    session.webRequest.onCompleted((details) => options.onRequestFinished!(details.id));
    session.webRequest.onErrorOccurred((details) => options.onRequestFinished!(details.id));
  }
  const allowPermission = (contents: Electron.WebContents | null, permission: string): boolean => {
    if (!grantedPermissions.has(permission)) return false;
    if (permission === "clipboard-sanitized-write") {
      if (!contents || contents.isDestroyed?.() || typeof contents.id !== "number") return false;
      if (options.isConnectionWebContents?.(contents.id) === true) return false;
    }
    return true;
  };
  session.setPermissionCheckHandler((contents, permission) =>
    allowPermission(contents, permission),
  );
  session.setPermissionRequestHandler((contents, permission, callback) => {
    if (!allowPermission(contents, permission)) {
      callback(false);
      return;
    }
    if (permission === "clipboard-sanitized-write" && contents && options.onClipboardWriteRequest) {
      const prepared = options.onClipboardWriteRequest(contents.id);
      if (prepared) {
        void Promise.resolve(prepared)
          .then((afterGrant) => {
            const stillAllowed = allowPermission(contents, permission);
            callback(stillAllowed);
            if (stillAllowed) afterGrant();
          })
          .catch(() => {
            callback(allowPermission(contents, permission));
          });
        return;
      }
    }
    callback(true);
  });
  const acceptCh = new AcceptChStore();
  const headerState = { provider: options.provider === true, acceptCh };
  sessionHeaderStates.set(session, headerState);
  // Delegate all browser request identity headers (RFC 8942 Accept-CH Client
  // Hints + honest Opensteer product token on Chromium-derivative auth origins)
  // to the single `@opensteer/browser-core` identity authority.
  if (identity.userAgentMetadata || options.browserProductToken) {
    const hintMap = identity.userAgentMetadata
      ? clientHintHeaderMap(identity.userAgentMetadata)
      : undefined;
    session.webRequest.onBeforeSendHeaders?.((details, callback) => {
      const origin = secureHintOrigin(details.url);
      if (!origin) {
        callback({});
        return;
      }
      const needsAuthToken =
        Boolean(options.browserProductToken) && isChromiumDerivativeAuthOrigin(origin);
      const hasPersistedHints = Boolean(hintMap) && acceptCh.has(origin);
      // Hot-path exit for normal subresource requests (images, media chunks,
      // scripts, XHRs) where Chromium already attached Sec-CH-UA, no persisted
      // Accept-CH high-entropy hints apply, and the origin needs no auth token:
      // skip webContents.getURL(), top-frame URL parsing, and header cloning.
      if (
        !needsAuthToken &&
        !hasPersistedHints &&
        (!hintMap || hasHeaderCaseInsensitive(details.requestHeaders, "sec-ch-ua"))
      ) {
        callback({});
        return;
      }
      // RFC 8942: send persisted high-entropy hints only on top-level
      // navigations and same-origin requests, never leaking cross-origin.
      let includeHighEntropy = details.resourceType === "mainFrame";
      if (!includeHighEntropy && hasPersistedHints) {
        const contents = details.webContents;
        const topUrl =
          (contents && !contents.isDestroyed?.() ? contents.getURL?.() : "") || details.referrer;
        if (!topUrl) {
          includeHighEntropy = true;
        } else {
          includeHighEntropy = urlOrigin(topUrl) === origin;
        }
      }
      const updated = applyBrowserRequestIdentityHeaders({
        origin,
        requestHeaders: details.requestHeaders,
        acceptCh,
        ...(hintMap ? { hintMap } : {}),
        includeHighEntropy,
        fallbackUserAgent: identity.userAgent,
        ...(options.browserProductToken
          ? { browserProductToken: options.browserProductToken }
          : {}),
      });
      callback(updated ? { requestHeaders: updated } : {});
    });
  }
  // Only this policy's own preload is replaced: the profile's extensions keep theirs.
  for (const preload of session.getPreloadScripts())
    if (preload.id === pagePolicyPreloadId) session.unregisterPreloadScript(preload.id);
  // Sandboxed frame preload runs in main frame and every subframe/OOPIF
  // inside Chromium's isolated preload world.
  session.registerPreloadScript({
    filePath: options.pagePolicyPreloadPath,
    id: pagePolicyPreloadId,
    type: "frame",
  });
  installSessionResponseHeaders(session, headerState);
  options.downloads.accept(session);
}

/** Updates only the policy that depends on the negotiated provider mode. */
export function updateBrowserPasskeyPolicy(session: Session, provider: boolean): void {
  const existing = sessionHeaderStates.get(session);
  if (existing) {
    existing.provider = provider;
    return;
  }
  const state = { provider, acceptCh: new AcceptChStore() };
  sessionHeaderStates.set(session, state);
  installSessionResponseHeaders(session, state);
}

function installSessionResponseHeaders(
  session: Session,
  state: { provider: boolean; acceptCh: AcceptChStore },
): void {
  session.webRequest.onHeadersReceived(
    { types: ["mainFrame", "subFrame"], urls: ["<all_urls>"] },
    (details, callback) => {
      if (details.resourceType === "mainFrame") {
        const origin = secureHintOrigin(details.url);
        if (origin) state.acceptCh.observeResponseHeaders(origin, details.responseHeaders);
      }
      let deny = !state.provider;
      if (state.provider && details.resourceType === "subFrame") {
        // Keep the site's computed policy visible for the frames we serve. A
        // missing frame identity, like a foreign ancestor, is refused closed.
        const frame = details.frame;
        try {
          const origin = new URL(details.url).origin;
          let ancestor = frame?.parent;
          deny = !ancestor || origin === "null";
          while (ancestor) {
            if (new URL(ancestor.url).origin !== origin) deny = true;
            ancestor = ancestor.parent;
          }
        } catch {
          deny = true;
        }
      }
      callback({
        responseHeaders: deny
          ? withPagePermissionsPolicy(details.responseHeaders)
          : (details.responseHeaders ?? {}),
      });
    },
  );
}

/**
 * Adds the page policy as its own field line. Permissions-Policy lines combine
 * into one RFC 8941 dictionary in which a repeated feature takes its last
 * value, so a site's own header cannot re-enable WebAuthn. Malformed entries in
 * an existing header would abort Chromium's parser before our appended line, so
 * syntactically broken members are stripped before appending.
 */
function withPagePermissionsPolicy(
  headers: Record<string, string[]> = {},
): Record<string, string[]> {
  const name =
    Object.keys(headers).find((key) => key.toLowerCase() === "permissions-policy") ??
    "Permissions-Policy";
  const existing = (headers[name] ?? [])
    .map(sanitizePermissionsPolicyLine)
    .filter((line) => line.length > 0);
  return { ...headers, [name]: [...existing, browserPagePermissionsPolicy] };
}

function sanitizePermissionsPolicyLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return "";
  const members = splitStructuredMembers(trimmed);
  if (members === null) return "";
  const valid: string[] = [];
  for (const member of members) {
    if (isValidPermissionsPolicyMember(member)) valid.push(member);
  }
  return valid.length === members.length ? line : valid.join(", ");
}

function splitStructuredMembers(input: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inQuotes) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === "(") depth++;
    else if (ch === ")") {
      if (depth === 0) return null;
      depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (inQuotes || depth !== 0) return null;
  parts.push(input.slice(start).trim());
  return parts.filter((part) => part.length > 0);
}

function isValidPermissionsPolicyMember(member: string): boolean {
  const eq = member.indexOf("=");
  if (eq <= 0) return false;
  const key = member.slice(0, eq).trim();
  const value = member.slice(eq + 1).trim();
  if (!/^[a-z*][a-z0-9_.*-]*$/u.test(key) || value.length === 0) return false;
  if (value === "*" || value === "self" || value === "src") return true;
  if (value.startsWith("(") && value.endsWith(")")) {
    const inner = value.slice(1, -1).trim();
    if (inner.length === 0) return true;
    // Inner list items: tokens (self, src, *) or quoted origins.
    const tokens = inner.match(/"(?:[^"\\]|\\.)*"|\S+/gu);
    if (!tokens) return false;
    return tokens.every(
      (item) =>
        item === "*" || item === "self" || item === "src" || /^"(?:[^"\\]|\\.)*"$/u.test(item),
    );
  }
  return /^"(?:[^"\\]|\\.)*"$/u.test(value);
}

const canonicalHostAuthorityRe = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[1-9][0-9]{0,4})?$/u;

function hasHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>>,
  lowercaseName: string,
): boolean {
  for (const key in headers) {
    if (key.toLowerCase() === lowercaseName) return true;
  }
  return false;
}

function fastCanonicalAuthority(value: string, start: number): string | null {
  let end = value.length;
  for (let i = start; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 47 || code === 63 || code === 35) {
      end = i;
      break;
    }
  }
  if (end <= start) return null;
  const authority = value.slice(start, end);
  if (!canonicalHostAuthorityRe.test(authority)) return null;
  const colon = authority.indexOf(":");
  if (colon !== -1) {
    const port = Number(authority.slice(colon + 1));
    if (port > 65_535) return null;
  }
  return authority;
}

function urlOrigin(value: string): string | null {
  if (value.startsWith("https://")) {
    const authority = fastCanonicalAuthority(value, 8);
    if (authority && !authority.endsWith(":443")) return `https://${authority}`;
  } else if (value.startsWith("http://")) {
    const authority = fastCanonicalAuthority(value, 7);
    if (authority && !authority.endsWith(":80")) return `http://${authority}`;
  }
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function secureHintOrigin(value: string): string | null {
  if (value.startsWith("https://")) {
    const authority = fastCanonicalAuthority(value, 8);
    if (authority && !authority.endsWith(":443")) return `https://${authority}`;
  } else if (!value.startsWith("http://")) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol === "https:") return url.origin;
    if (url.protocol === "http:" && isLoopbackHostname(url.hostname)) return url.origin;
    return null;
  } catch {
    return null;
  }
}

const pagePolicyPreloadId = "opensteer-page-policy";

/**
 * Whether a page's own request for an extension resource may load (Chrome's web-accessible
 * rule, `mayReachExtensionResource`), judged by the requesting frame's origin, or by the
 * request's initiator when it has no frame (a worker, a keepalive request after its page went).
 * Navigations are decided by the page's navigation events instead: a load the browser itself
 * starts (an extension's popup, its options page) arrives here carrying the frame's previous
 * origin. A request with neither a frame nor an initiator is left to Chromium's own extension
 * loader, which already refuses a web page's request for a file that is not web-accessible.
 */
function mayRequestExtensionResource(
  session: Session,
  details: Electron.OnBeforeRequestListenerDetails,
): boolean {
  if (details.resourceType === "mainFrame" || details.resourceType === "subFrame") return true;
  // Chromium's own rewrite of an extension's dynamic address: it enforces the resource's access
  // at this static address itself.
  if (takeDynamicExtensionRequestHop(session, details.id, details.url)) return true;
  let origin: string | undefined;
  try {
    origin = details.frame ? details.frame.origin : details.initiatorOrigin;
  } catch {
    // The frame is gone: its initiator, if Electron gives one, still says who asked.
    if (details.initiatorOrigin === undefined) return false;
    origin = details.initiatorOrigin;
  }
  if (origin === undefined) return true;
  return mayReachExtensionResource(
    details.url,
    origin,
    (extensionId) => session.extensions.getExtension(extensionId)?.manifest as unknown,
  );
}

/**
 * The browser's own resources load only as the built-in PDF viewer's shared code and styles
 * (`chrome://resources/…`): a subresource its frame asks for, never a navigation, never for any
 * other frame. A request the frame no longer stands behind, or one no frame made, gets none.
 */
function isPdfViewerResourceRequest(details: Electron.OnBeforeRequestListenerDetails): boolean {
  if (details.resourceType === "mainFrame" || details.resourceType === "subFrame") return false;
  if (!details.url.startsWith("chrome://resources/")) return false;
  try {
    return isPdfViewerOrigin(details.frame?.origin);
  } catch {
    return false;
  }
}

/**
 * Classifies one request URL without adding a second `new URL()` parse on the hot web path:
 * Chromium delivers canonical URLs here, so ordinary `https://`/`http://` requests skip extension
 * recursion while `chrome-extension:` and `blob:`/`filesystem:` wrappers are still caught.
 * `chrome:` is the browser's own scheme.
 */
function classifyBrowserRequest(value: string): "browser" | "denied" | "extension" | "web" {
  if (value.startsWith("chrome-extension:")) return "extension";
  if (value.startsWith("https://") && fastCanonicalAuthority(value, 8)) return "web";
  if (value.startsWith("http://") && fastCanonicalAuthority(value, 7)) return "web";
  if (value.startsWith("wss://") && fastCanonicalAuthority(value, 6)) return "web";
  if (value.startsWith("ws://") && fastCanonicalAuthority(value, 5)) return "web";
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "chrome-extension:") return "extension";
    if (parsed.protocol === "chrome:") return "browser";
    if (
      (parsed.protocol === "blob:" || parsed.protocol === "filesystem:") &&
      isExtensionUrl(parsed.pathname)
    )
      return "extension";
    return ["blob:", "data:", "http:", "https:", "ws:", "wss:"].includes(parsed.protocol)
      ? "web"
      : "denied";
  } catch {
    return "denied";
  }
}

/** Session-wide: worker requests need the same restoration fence as page requests. */
export class BrowserSessionRequestGate {
  #mode: "closed" | "dormant" | "open" | "failed" = "closed";

  beforeRequest(
    _webContentsId: number | undefined,
    callback: (response: { cancel: boolean }) => void,
  ): void {
    callback({ cancel: this.#mode !== "open" });
  }

  close(): void {
    if (this.#mode !== "failed") this.#mode = "closed";
  }
  dormant(): void {
    if (this.#mode !== "failed") this.#mode = "dormant";
  }
  open(): void {
    if (this.#mode !== "failed") this.#mode = "open";
  }
  fail(): void {
    this.#mode = "failed";
  }
}
