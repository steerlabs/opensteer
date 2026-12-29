import { browserSiteDomain, browserSiteFromUrl } from "@opensteer/browser-profile/source-state";
import { named, plainSentence, sentence, type SentencePart } from "./said.js";
import { isLoopbackHostname, type BrowserSourceId } from "@opensteer/core";
import { decodeBrowserSourceInvitation } from "@opensteer/deployment-authority";
import {
  BrowserSignInRequestResponseSchema,
  opensteerChromeExtensionId,
  type BrowserSignInProblem,
  type BrowserSourceExportProblem,
  type BrowserSourceInspection,
  type BrowserSourcePairing,
  type BrowserSourceReconnectReason,
  type BrowserSourcesState,
  type BrowserSourceSummary,
} from "@opensteer/protocol/browser-sources";
import { formatTimeAgo } from "./thread-list-model.js";

/**
 * Words and small decisions every client shares for Chrome sign-ins, so the
 * web, desktop and mobile cards say the same thing about the same state.
 */

/** The public page a Chrome without Opensteer open is sent to. */
export const chromeConnectPagePath = "/connect/chrome";
/** An image the extension exposes to web pages; loading it proves the extension is installed. */
export const chromeExtensionProbeUrl = `chrome-extension://${opensteerChromeExtensionId}/icons/probe.png`;

export function chromeExtensionConnectUrl(invitation: string): string {
  return `chrome-extension://${opensteerChromeExtensionId}/connect.html#${invitation}`;
}

const folderParameter = "&folder=";

/**
 * `extensionDirectory` is only for a hand-off to Chrome on the Host's own
 * computer: it names the folder the desktop app keeps current, so that page
 * says to load that folder rather than download a copy nothing updates.
 */
export function chromeConnectPageUrl(
  origin: string,
  invitation: string,
  extensionDirectory: string | null = null,
): string {
  const folder = extensionDirectory
    ? `${folderParameter}${encodeURIComponent(extensionDirectory)}`
    : "";
  return `${origin}${chromeConnectPagePath}#${invitation}${folder}`;
}

/** `github.com` for `https://github.com`. */
export function browserSiteLabel(site: string): string {
  try {
    return browserSiteDomain(site);
  } catch {
    try {
      return new URL(site).hostname;
    } catch {
      return site;
    }
  }
}

/** A page that failed to load belongs to no site, whatever address it shows. */
export function browserSiteForTab(tab: {
  readonly navigationFailed?: boolean | undefined;
  readonly url: string;
}): string | null {
  return tab.navigationFailed ? null : browserSiteForUrl(tab.url);
}

/** The site a page belongs to, or null for pages no sign-in can apply to. */
export function browserSiteForUrl(url: string): string | null {
  if (!/^https?:\/\//iu.test(url.trim())) return null;
  try {
    return browserSiteFromUrl(url);
  } catch {
    return null;
  }
}

/**
 * Which address a Chrome should connect through. Chrome on the computer running
 * a Personal Deployment reaches it on loopback; any other Chrome needs the
 * remote address, which exists only while remote access is on.
 */
export function chromeConnectOrigins(pairing: Pick<BrowserSourcePairing, "destinations">): {
  readonly here: string;
  readonly elsewhere: string | null;
} {
  const [first] = pairing.destinations;
  const remote =
    pairing.destinations.find((destination) => destination.remote)?.origin ??
    (pairing.destinations.length === 1 &&
    first &&
    !isLoopbackHostname(new URL(first.origin).hostname)
      ? first.origin
      : null);
  return { elsewhere: remote, here: first?.origin ?? remote ?? "" };
}

/** What the public connect page can read from a link before anything is sent. */
export interface ChromeConnectLink {
  readonly deploymentName: string;
  /** The desktop-managed extension folder, read only on a loopback page. */
  readonly extensionDirectory: string | null;
  readonly expiresAt: string;
  readonly invitation: string;
}

/**
 * Throws the sentence to show when the link is damaged, expired or from
 * elsewhere. A link is only honored on a page of the Deployment it names:
 * anyone can sign an invitation for a Deployment they run, so a page that
 * forwarded a stranger's link would pair this Chrome with it in one click.
 */
export function readChromeConnectLink(value: string, pageOrigin: string): ChromeConnectLink {
  const { extensionDirectory, invitation } = splitChromeConnectFragment(value, pageOrigin);
  if (!invitation) {
    throw new Error(
      "This link is missing its connection code. Go back to Opensteer and choose Connect Chrome again.",
    );
  }
  const decoded = decodeBrowserSourceInvitation(invitation);
  if (!decoded.destinations.some((destination) => sameOrigin(destination.origin, pageOrigin))) {
    throw new Error(
      "This link is for a different Opensteer. Open Opensteer and choose Connect Chrome there.",
    );
  }
  return {
    deploymentName: decoded.deploymentName,
    expiresAt: decoded.expiresAt,
    extensionDirectory,
    invitation,
  };
}

/** The invitation, and the managed folder only when the page is on loopback. */
export function splitChromeConnectFragment(
  value: string,
  pageOrigin: string,
): { readonly extensionDirectory: string | null; readonly invitation: string } {
  const fragment = value.replace(/^#/u, "");
  const folderAt = fragment.indexOf(folderParameter);
  const invitation = decodeURIComponent(
    folderAt === -1 ? fragment : fragment.slice(0, folderAt),
  ).trim();
  if (folderAt === -1) return { extensionDirectory: null, invitation };
  try {
    if (!isLoopbackHostname(new URL(pageOrigin).hostname)) {
      return { extensionDirectory: null, invitation };
    }
    const folder = decodeURIComponent(fragment.slice(folderAt + folderParameter.length));
    const usable = folder.startsWith("/") && folder.length <= 4_096 && !folder.includes("\0");
    return { extensionDirectory: usable ? folder : null, invitation };
  } catch {
    return { extensionDirectory: null, invitation };
  }
}

function sameOrigin(left: string, right: string): boolean {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

/** Short relative text like "last seen 1d ago", or null when unknown. */
export function browserSourceLastSeenText(
  lastSeenAt: string | null | undefined,
  now = new Date(),
): string | null {
  if (!lastSeenAt) return null;
  const ago = formatTimeAgo(lastSeenAt, now);
  return ago ? `last seen ${ago}` : null;
}

/** Plain explanation for why a paired browser must be reconnected. */
export function browserSourceReconnectReasonText(reason: BrowserSourceReconnectReason): string {
  switch (reason) {
    case "route-changed":
      return "Opensteer’s address changed";
    case "update-required":
      return "Extension update required";
  }
}

const dottedVersionPattern = /^\d+(?:\.\d+)*$/u;

/** True when a connected browser is running an older extension copy than the desktop bundle. */
export function browserSourceNeedsUpdate(
  source: Pick<BrowserSourceSummary, "connected" | "extensionVersion">,
  bundledVersion: string | null | undefined,
): boolean {
  if (!source.connected || !source.extensionVersion || !bundledVersion) return false;
  const cmp = compareDottedVersion(source.extensionVersion.trim(), bundledVersion.trim());
  return cmp !== null && cmp < 0;
}

function compareDottedVersion(left: string, right: string): number | null {
  if (!dottedVersionPattern.test(left) || !dottedVersionPattern.test(right)) return null;
  const a = left.split(".").map((part) => Number.parseInt(part, 10));
  const b = right.split(".").map((part) => Number.parseInt(part, 10));
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Online, or why/when this Chrome was last connected. */
export function chromeProfilePresence(
  source: Pick<BrowserSourceSummary, "connected" | "lastSeenAt" | "reconnectReason">,
  now = new Date(),
): string {
  if (source.connected) return "Online";
  if (source.reconnectReason) {
    return `Needs reconnect · ${browserSourceReconnectReasonText(source.reconnectReason)}`;
  }
  const seen = browserSourceLastSeenText(source.lastSeenAt, now);
  return seen ? `Offline · ${seen}` : "Offline";
}

/** A Chrome profile that can finish a sign-in: now, or once reconnected. */
export interface ChromeSignInChoice {
  readonly lastSeenAt: string | null;
  readonly name: string;
  readonly online: boolean;
  readonly reconnectReason: BrowserSourceReconnectReason | null;
  readonly sourceId: BrowserSourceId;
}

export type ChromeSignInAvailability =
  | { readonly kind: "no-chrome" }
  | { readonly choices: readonly ChromeSignInChoice[]; readonly kind: "choices" }
  | {
      readonly kind: "problem";
      readonly problem: BrowserSourceExportProblem | "chrome-offline";
      /** Null when the problem is shared by several Chrome profiles. */
      readonly sourceName: string | null;
    };

/** Problems the person clears in Chrome itself, in the order worth saying. */
const fixableInChrome: readonly BrowserSourceExportProblem[] = [
  "stopped",
  "chrome-blocked",
  "limit",
];

/**
 * Reads an inspection as the one thing to show. `offlineCounts` is true where a
 * sign-in may wait for Chrome to come back (an agent's Request, which finishes
 * when that Chrome reconnects); the browser toolbar signs in now or not at all.
 */
export function chromeSignInAvailability(
  inspection: Pick<BrowserSourceInspection, "candidates">,
  options: { readonly offlineCounts: boolean },
): ChromeSignInAvailability {
  const { candidates } = inspection;
  if (candidates.length === 0) return { kind: "no-chrome" };
  const online = candidates
    .filter((candidate) => candidate.status === "available")
    .map((candidate) => ({
      lastSeenAt: candidate.lastSeenAt ?? null,
      name: candidate.name,
      online: true,
      reconnectReason: null,
      sourceId: candidate.sourceId,
    }));
  const offline = candidates
    .filter((candidate) => candidate.status === "offline")
    .map((candidate) => ({
      lastSeenAt: candidate.lastSeenAt ?? null,
      name: candidate.name,
      online: false,
      reconnectReason: candidate.reconnectReason ?? null,
      sourceId: candidate.sourceId,
    }));
  if (online.length > 0) return { choices: online, kind: "choices" };
  const problem = (
    wanted: readonly BrowserSourceExportProblem[],
  ): ChromeSignInAvailability | null => {
    for (const status of wanted) {
      const matching = candidates.filter((candidate) => candidate.status === status);
      if (matching.length > 0) {
        return {
          kind: "problem",
          problem: status,
          sourceName: matching.length === 1 ? (matching[0]?.name ?? null) : null,
        };
      }
    }
    return null;
  };
  // A Chrome that is on and has the site, but withholds it, is fixed right
  // now; that beats waiting for an offline Chrome that may not have it.
  const fixable = problem(fixableInChrome);
  if (fixable) return fixable;
  if (offline.length > 0 && options.offlineCounts) return { choices: offline, kind: "choices" };
  if (offline.length > 0 && candidates.every((candidate) => candidate.status === "offline")) {
    return {
      kind: "problem",
      problem: "chrome-offline",
      sourceName: offline.length === 1 ? (offline[0]?.name ?? null) : null,
    };
  }
  return (
    problem(["no-state", "too-large", "unsupported"]) ?? {
      kind: "problem",
      problem: "chrome-offline",
      sourceName: null,
    }
  );
}

/**
 * Where a sign-in problem is read: `browser` is the person's own tap in a
 * browser, which they try again; `request` is an agent's sign-in Request, which
 * stays open until Chrome can answer.
 */
export type BrowserSignInContext = "browser" | "request" | "page";

/**
 * What is wrong, then the single action that fixes it, when there is one: as words, and as the
 * parts they were made of (`said.ts`), the site an address, so a client draws it as one.
 */
export interface BrowserSignInProblemCopy {
  readonly fix: string | null;
  readonly fixParts: readonly SentencePart[] | null;
  readonly title: string;
  readonly titleParts: readonly SentencePart[];
}

/**
 * The words for one problem, shared by every client. `sourceName` names the
 * Chrome profile when there is exactly one; `connectHere` is false where
 * Chrome cannot be connected from the current screen (a phone).
 */
export function browserSignInProblemCopy(
  problem: BrowserSignInProblem,
  input: {
    readonly connectHere?: boolean;
    readonly context: BrowserSignInContext;
    readonly site: string;
    readonly sourceName: string | null;
  },
): BrowserSignInProblemCopy {
  const words = problemWords(problem, input);
  return {
    fix: words.fix === null ? null : plainSentence(words.fix),
    fixParts: words.fix,
    title: plainSentence(words.title),
    titleParts: words.title,
  };
}

/** A problem's words, made with the site as an address and a Chrome's name as a name. */
function problemWords(
  problem: BrowserSignInProblem,
  input: Parameters<typeof browserSignInProblemCopy>[1],
): {
  readonly fix: readonly SentencePart[] | null;
  readonly title: readonly SentencePart[];
} {
  const domain = browserSiteLabel(input.site);
  const chrome = input.sourceName ?? "Chrome";
  switch (problem) {
    case "no-chrome":
      return {
        fix:
          input.connectHere === false
            ? sentence`Connect Chrome from Opensteer on your computer.`
            : sentence`Connect Chrome to use your sign-in.`,
        title: sentence`Chrome isn’t connected yet`,
      };
    case "chrome-offline":
      return input.sourceName
        ? {
            fix: sentence`Check that it’s open with the Opensteer extension on, or reconnect it.`,
            title: sentence`${named(input.sourceName)} isn’t connected`,
          }
        : {
            fix: sentence`Check that your browser is open with the Opensteer extension on, or reconnect it.`,
            title: sentence`Browser isn’t connected`,
          };
    case "choose-source":
      return {
        fix: sentence`Choose one.`,
        title: sentence`More than one Chrome profile is signed in to ${domain}`,
      };
    case "session-closed":
      return input.context === "request"
        ? {
            fix: sentence`Your agent signs in to ${domain} the next time it needs it.`,
            title: sentence`The agent’s browser closed`,
          }
        : {
            fix: sentence`Open it again to sign in.`,
            title:
              input.context === "page"
                ? sentence`This page was closed`
                : sentence`This browser closed`,
          };
    case "runtime-outdated":
      return {
        fix:
          input.context === "page"
            ? sentence`Update Opensteer on the computer it runs on, then open the page again.`
            : sentence`Update Opensteer on the computer it runs on, then open the browser again.`,
        title:
          input.context === "page"
            ? sentence`This page can’t take a Chrome sign-in yet`
            : sentence`This browser can’t take a Chrome sign-in yet`,
      };
    case "unsupported-operation":
      return {
        fix: sentence`Sign in to ${domain} on the page itself.`,
        title:
          input.context === "page"
            ? sentence`This page can’t take a Chrome sign-in`
            : sentence`This browser can’t take a Chrome sign-in`,
      };
    case "no-state":
      return input.sourceName
        ? {
            fix: sentence`Sign in to ${domain} in that Chrome.`,
            title: sentence`${named(chrome)} isn’t signed in to ${domain}`,
          }
        : {
            fix: sentence`Sign in to ${domain} in Chrome.`,
            title: sentence`Chrome isn’t signed in to ${domain}`,
          };
    case "stopped":
      return {
        fix: sentence`Open the Opensteer extension in Chrome and choose Share again.`,
        title: sentence`Sharing ${domain} is stopped in ${named(chrome)}`,
      };
    case "chrome-blocked":
      return {
        fix: sentence`In Chrome, right-click the extension’s icon and set “This can read and change site data” to On all sites.`,
        title: sentence`Chrome doesn’t let the Opensteer extension read ${domain}`,
      };
    case "limit":
      return {
        fix: sentence`Open the Opensteer extension in Chrome and choose Allow more today.`,
        title: sentence`${named(chrome)} reached today’s limit of new sites`,
      };
    case "not-allowed":
      return {
        fix: null,
        title: sentence`Opensteer can’t sign in to itself or to sites on this computer`,
      };
    case "site-removed":
      return {
        fix:
          input.context === "request"
            ? sentence`Allow it again to sign in.`
            : sentence`Sign in again to allow it.`,
        title: sentence`${domain} was removed from your allowed sites`,
      };
    case "unsupported":
    case "too-large":
      return {
        fix:
          input.context === "request"
            ? sentence`Sign in to ${domain} yourself in the agent’s browser instead.`
            : input.context === "page"
              ? sentence`Sign in to ${domain} in this page instead.`
              : sentence`Sign in to ${domain} in this browser instead.`,
        title:
          problem === "too-large"
            ? sentence`${domain}’s sign-in is too large to share`
            : sentence`${domain} can’t share its sign-in from Chrome`,
      };
  }
}

/** The problem as one line: what is wrong, then what fixes it. */
export function browserSignInProblemMessage(
  problem: BrowserSignInProblem,
  input: Parameters<typeof browserSignInProblemCopy>[1],
): string {
  const copy = browserSignInProblemCopy(problem, input);
  return copy.fix === null ? `${copy.title}.` : `${copy.title}. ${copy.fix}`;
}

/** True when the problem clears without anyone coming back to this screen. */
export function browserSignInProblemResolvesItself(_problem: BrowserSignInProblem): boolean {
  // Silence on the browser socket is absence of evidence — never promise auto-recovery.
  return false;
}

/**
 * True when fixing the problem in Chrome shows up in the next inspection, so an
 * allowed sign-in may finish once that Chrome reads `available`. Anything else
 * — a browser that closed or is too old, a site Chrome cannot share, a site
 * Opensteer refuses — no inspection can clear.
 */
export function browserSignInProblemClearsInChrome(problem: BrowserSignInProblem): boolean {
  return (
    problem === "no-state" ||
    problem === "stopped" ||
    problem === "chrome-blocked" ||
    problem === "limit"
  );
}

/** One Chrome in a list of choices: what it can do for this site right now. */
export function chromeCandidateDetail(
  candidate: BrowserSourceInspection["candidates"][number],
  site: string,
): string {
  const domain = browserSiteLabel(site);
  switch (candidate.status) {
    case "available":
      return `Signed in to ${domain}`;
    case "offline": {
      if (candidate.reconnectReason) {
        return `Needs reconnect · ${browserSourceReconnectReasonText(candidate.reconnectReason)}`;
      }
      const seen = browserSourceLastSeenText(candidate.lastSeenAt);
      return seen ? `Offline · ${seen}` : "Offline";
    }
    case "no-state":
      return `Not signed in to ${domain}`;
    case "stopped":
      return `Sharing ${domain} is stopped`;
    case "chrome-blocked":
      return `Chrome is blocking ${domain}`;
    case "limit":
      return "Daily limit reached";
    case "unsupported":
    case "too-large":
      return "Can’t share this site";
  }
}

export function browserSitePreferredSource(
  state: Pick<BrowserSourcesState, "sites">,
  site: string,
): string | null {
  return state.sites.find((grant) => grant.site === site)?.preferredSourceId ?? null;
}

export function skippedChromeSignIn(value: unknown) {
  const response = BrowserSignInRequestResponseSchema.safeParse(value);
  return response.success && response.data.outcome === "chrome-unreachable";
}
export function chromeSkipWords(allowed: boolean) {
  return (
    "Skipped Chrome sign-in. Nothing was copied." +
    (allowed ? " Agents still have permission for this site." : "")
  );
}
