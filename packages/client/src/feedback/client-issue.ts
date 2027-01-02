import { homeWakeLabel } from "../connections/connection-notice.js";
import { cantOpenText, leavingText } from "@opensteer/control-plane-protocol";
import { companyGateReason } from "@opensteer/protocol";
import {
  classifyClientFailure,
  isMissingClientResource,
  type ClientFailure,
} from "../connections/operation-error.js";

export const deviceSignOutHint = "To sign out this device, remove it in Devices.";

export type ClientIssueCode =
  | "connection"
  | "sign-in"
  /** A locked computer waits for its company: the Home answers nothing else until then. */
  | "company"
  | "unsupported"
  | "update-app"
  | "update-server"
  | "web-outdated"
  | "access-lost"
  | "open-failed"
  | "read-failed"
  | "refresh-failed"
  | "not-sent"
  | "unconfirmed"
  | "message-removed-locally"
  | "rejected"
  | "action-failed"
  | "login-storage-unavailable"
  | "draft-changed"
  | "draft-previous-login"
  | "draft-unsaved"
  | "draft-limit"
  | "dictation-recovered"
  | "storage-unavailable"
  | "queue-full"
  | "preparation-required";

export interface ClientIssue {
  readonly code: ClientIssueCode;
  readonly reason?: string;
  readonly retryable?: boolean;
  readonly name?: string;
  readonly target?: "computer";
  readonly route?: "same-computer" | "private-network" | "connect";
  readonly asleep?: boolean;
  readonly signedOut?: boolean;
  /** What the computer the agents run on is, when the app knows: only a person's own sleeps. */
  readonly home?: AwayHome;
  readonly resource?: string;
  /** The whole verb phrase, as "Couldn't {action}." says it: "close this tab". */
  readonly action?: string;
  /** Its past participle, as "Not {done}." says it: "closed". */
  readonly done?: string;
  /** The full clause "Couldn't confirm {happened}." says: "your answer was sent". */
  readonly happened?: string;
  /** The Home's own sentence, said as it is: what the company doesn't allow, and who can. */
  readonly said?: string;
}

/**
 * A refusal in the Home's own words that it doesn't call retryable: asked again, it answers the
 * same, so no Try again stands beside it. Takes a `ClientIssue` or a `ClientFailure`.
 */
export function refusalStands(
  refusal: Pick<ClientIssue, "retryable" | "said"> | null | undefined,
): boolean {
  return refusal?.said !== undefined && refusal.retryable !== true;
}

export interface ClientIssuePresentation {
  readonly title: string;
  readonly detail: string | null;
  readonly action: "retry" | "sign-in" | "update" | "reload" | "check" | null;
}

interface ClientIssueContext {
  readonly operation: "read" | "refresh" | "action";
  readonly label: string;
}

export function clientIssue(error: unknown, context: ClientIssueContext): ClientIssue | null {
  return clientIssueFromFailure(classifyClientFailure(error), context);
}

/** Wire reasons that mean this client is too old for the Host's API window. */
export const clientTooOldReasons = [
  "client-too-old",
  "api-version-mismatch",
  "unsupported-version",
] as const;

export function isClientTooOldReason(reason: string | undefined): boolean {
  return reason !== undefined && (clientTooOldReasons as readonly string[]).includes(reason);
}

export function clientIssueFromFailure(
  failure: ClientFailure,
  context: ClientIssueContext,
): ClientIssue | null {
  if (failure.kind === "cancelled") return null;
  if (failure.reason === "login-storage-unavailable") return { code: "login-storage-unavailable" };
  if (failure.reason === "storage-unavailable") return { code: "storage-unavailable" };
  if (failure.reason === "session-changed") return { code: "sign-in" };
  if (failure.reason === "draft-changed" || failure.reason === "draft-superseded")
    return { code: "draft-changed" };
  if (failure.reason === "draft-previous-login") return { code: "draft-previous-login" };
  if (failure.reason === "draft-files-full" || failure.reason === "draft-text-full")
    return { code: "draft-limit", reason: failure.reason };
  if (failure.reason === "message-too-long")
    return { code: "rejected", reason: failure.reason, done: "sent" };
  if (failure.reason === "queue-full") return { code: "queue-full" };
  if (failure.code === "unauthorized") return { code: "sign-in" };
  if (failure.reason === companyGateReason) return { code: "company" };
  if (failure.code === "conflict" && failure.reason === "device-sign-out")
    return {
      code: "rejected",
      reason: failure.reason,
      action: context.label,
      retryable: false,
      said: deviceSignOutHint,
    };
  if (failure.said)
    return {
      code: "rejected",
      reason: failure.reason,
      action: context.label,
      retryable: failure.retryable,
      said: failure.said,
    };
  if (failure.reason === "unsupported" || failure.reason === "unknown-method")
    return { code: "unsupported", reason: failure.reason };
  if (isClientTooOldReason(failure.reason)) return { code: "update-app" };
  if (failure.reason === "host-too-old") return { code: "update-server" };
  if (failure.kind === "session") return { code: "access-lost" };
  if (context.operation !== "action" && isMissingClientResource(failure))
    return { code: "access-lost", reason: failure.reason };
  if (context.operation !== "action")
    return {
      code: context.operation === "read" ? "read-failed" : "refresh-failed",
      resource: context.label,
      reason: failure.reason,
    };
  if (
    failure.outcomeUnknown ||
    failure.reason === "outcome-unknown" ||
    failure.kind === "transport" ||
    failure.kind === "protocol" ||
    failure.kind === "unexpected"
  )
    return { code: "unconfirmed", action: context.label };
  if (failure.kind === "rejection") {
    return { code: "rejected", reason: failure.reason, action: context.label };
  }
  if (
    failure.kind === "service" &&
    (failure.code === "runner_offline" || Boolean(unreachableSource(failure.reason)))
  ) {
    return {
      code: "action-failed",
      action: context.label,
      reason: failure.reason,
      ...(failure.retryable ? { retryable: true } : {}),
    };
  }
  return { code: "unconfirmed", action: context.label };
}

/** A page asked of a Cloud Computer that has no cloud browser. */
export const cloudBrowserMissingWords = "This Cloud Computer has no browser yet.";

export const unassignedCloudProfileWords =
  "This profile has no cloud browser. Delete it and create a new profile.";

const outdatedBrowser = "This cloud browser needs an update. For now, sign in on the site.";
const rejectionReasons: Readonly<Record<string, string>> = {
  "presence-required": "Sign in again to continue.",
  "request-changed": "This request changed. Review it before answering.",
  "request-review-required": "Review the latest request before answering.",
  "reminder-time-passed": "That time has passed. Choose a later time.",
  forbidden: "You don't have access.",
  "permission-denied": "You don't have access.",
  "access-denied": "You don't have access.",
  not_found: "It may have been deleted, or you don't have access.",
  "thread-not-found": "This task is no longer available.",
  "thread-closed": "This task is closed.",
  "ai-not-on-main-computer":
    "The AI chosen for it isn't on the computer your agents run on now. Edit it and choose another one.",
  "thread-folder-path":
    "Edit the task and give the folder’s full path, or choose a folder inside Agent home.",
  "folder-left-in-cloud":
    "The folder chosen for it stayed on your Cloud Computer. Edit it and choose another one.",
  "message-too-long": "This message is too long. Shorten it or send it in parts.",
  "draft-unverified": "The draft may have changed or been discarded. Edit to recover your message.",
  "browser-session-closed": "This tab is closed.",
  "browser-tab-closed": "This tab is closed.",
  "browser-tab-open-failed": "Couldn’t open this page. Try again.",
  "cloud-browser-missing": cloudBrowserMissingWords,
  "cloud-profile-unassigned": unassignedCloudProfileWords,
  // Only a page that took no input at all for minutes fills its lane: the rest is delivered.
  "browser-input-overload": "The page isn't responding.",
  "browser-capture-limit": "Too many pages are being watched.",
  "browser-input-owner-conflict": "Someone else is using this page.",
  "chrome-update-required": "Update the Opensteer extension in Chrome, then copy again.",
  "cloud-browser-outdated": outdatedBrowser,
  "browser-profile-home-unavailable":
    "Check that the profile’s computer is online and Opensteer is open.",
  "browser-profile-unavailable":
    "This browser profile is unavailable. Check your profiles in Settings.",
  "browser-placement-unavailable":
    "No browser is available on this computer. Check your devices in Settings.",
  "browser-placement-ambiguous": "Choose a computer for this profile.",
  "runtime-outdated": "Update Opensteer on that computer, then copy again.",
  "personal-remote-access-off":
    "Sign in on the computer your agents run on first, then add this one.",
  "device-stopped": "Agents are stopped on this device.",
  "computer-stopped": "Agents are stopped. Resume them to continue.",
  "device-access-off": "Access is off on this device.",
  "device-offline": "Open Opensteer on the device and keep it open, then try again.",
  "device-needs-update": "Update Opensteer on this computer and try again.",
  "device-asleep": "This device is asleep. Wait until it wakes, then try again.",
  "computer-app-connecting": "Opensteer on the device is still connecting. Try again in a moment.",
  "computer-app-not-offered":
    "This device doesn't offer the app. Check for an Opensteer update on the device.",
  "computer-app-approval-changed":
    "This request changed or is no longer waiting. Review the current access.",
  "computer-app-definition-changed":
    "The app or its available access changed. Review it and request access again.",
  "computer-app-installation-invalid":
    "Opensteer couldn't read this app's installation. Update Opensteer on the computer your agents run on.",
  "resource-exhausted": "Too many messages waiting.",
  "plugin-key-invalid": "Check this key and its fields.",
  "plugin-key-rejected": "The service didn't accept this key. Check it and paste it again.",
  "plugin-consent-changed": "What this plugin asks for changed. Review it again.",
  "plugin-webhooks-active": "Remove this plugin's webhook subscriptions first.",
  "plugin-workflows-active": "Stop this plugin's workflow runs first.",
  "plugin-version-incompatible":
    "That version isn't compatible with this plugin's data. The current version is still active.",
  "plugin-version-changed": "Another change to this plugin finished first. Try again.",
  "plugin-oauth-client-secret-required": "Enter the OAuth client secret and try again.",
  "server-secret-required": "Enter the required server secret and try again.",
  "source-required":
    "Only an app whose folder is in Agent home can be shared. Ask an agent to move it there.",
  "hosted-apps-unavailable":
    "Sign in to your Opensteer account. If you are signed in, try again later.",
  "messages-signed-out": "Messages on that Mac isn’t signed in to iMessage. Sign in there first.",
  "messages-permission": "Messages is off in macOS on that Mac. Turn it on there first.",
  "messages-unreachable":
    "Messages on that Mac couldn’t be reached. Open Opensteer there, then try again.",
  // A chat's grant, in the Home's words (core's chatGrantRefusal).
  "bridge-needs-tasks": "A chat can only start tasks, so it always needs tasks.",
  "bridge-anyone-grant":
    "When anyone in the conversation can message it, it can use only tasks and the plugins you choose.",
  "automation-secret-invalid-name":
    "Use 1 to 64 letters, digits, or underscores starting with a letter or underscore.",
  "automation-secret-invalid-value":
    "Secret values can't be empty, contain NUL bytes, or exceed 64 KiB.",
  "automation-secret-case-conflict":
    "A secret with that name already exists with different capitalization.",
  "automation-secret-limit": "An automation can hold at most 64 secrets.",
  "automation-secret-size-limit": "All secrets on an automation together can't exceed 64 KiB.",
  "automation-secrets-unreadable":
    "These secrets can no longer be read. Clear all secrets before saving new ones.",
  "automation-secrets-unavailable": "Couldn't read this automation's secrets right now. Try again.",
};

/** A read the Host answered, saying a source beyond it can't be reached now. */
const unreachableSources: Readonly<Record<string, string>> = {
  "plugin-catalog-unavailable": "The plugin catalog can't be reached right now.",
  runner_offline: "The computer is unavailable right now.",
  "runner-unavailable": "The computer is unavailable right now.",
  "transport-disconnected": "The computer's connection was interrupted.",
  "primary-lost": "The computer's connection was interrupted.",
  "device-restarting": "The computer is restarting.",
  "target-suspended": "The browser tab is temporarily suspended.",
};
const unreachableSource = (reason: string | undefined) =>
  reason && Object.hasOwn(unreachableSources, reason) ? unreachableSources[reason] : undefined;

function rejectionDetail(reason: string | undefined): string | undefined {
  return reason && Object.hasOwn(rejectionReasons, reason) ? rejectionReasons[reason] : undefined;
}

/** How a sentence names what it is about. */
const clientTargets = {
  computer: { fallback: "your computer", longestName: 18 },
} as const;

/**
 * The name a sentence says, or "your computer" when there is no
 * safe one. `sentenceStart` capitalizes only that fallback: a real name like
 * "iMac" is said as written.
 */
export function clientDisplayName(
  name: string | null | undefined,
  target: "computer" = "computer",
  sentenceStart = false,
): string {
  const safe = name
    ? Array.from(name)
        .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
        .join("")
        .trim()
    : undefined;
  const words = clientTargets[target];
  if (safe && safe.length <= words.longestName) return safe;
  const fallback = words.fallback;
  return sentenceStart ? `Y${fallback.slice(1)}` : fallback;
}

/**
 * What the computer the agents run on is, as far as the words for it not answering go: a person's
 * own computer sleeps or is signed out, a server is off or offline, and a Cloud Computer is never
 * asleep: it isn't responding.
 */
export type AwayHome = "computer" | "server" | "cloud";

/** More help behind a quiet link under Try again: its label, and what it opens to. */
export interface AwayHelp {
  readonly label: string;
  readonly tips: readonly string[];
}

/**
 * The one way every app says the main computer can't be reached from here: asleep, or paused when
 * the Account says the person signed out on it, and for a server or a Cloud Computer what is true
 * of them. Screens never write their own words for this.
 */
export interface MainComputerAwayWords {
  /** "Studio Mac is asleep", "Opensteer is paused on Studio Mac" */
  readonly title: string;
  readonly detail: string;
  /** What a message written meanwhile says instead of "Waiting to send". */
  readonly waiting: string;
  readonly help: AwayHelp;
}

/**
 * `name` is the main computer's own name; without a safe one, "your computer". The words are the
 * website's and every app's (`cantOpenText`): a Cloud Computer isn't responding, a computer signed
 * out there is paused, and otherwise a person's computer is asleep and a server can't be reached.
 */
export function mainComputerAwayWords(
  name: string | null | undefined,
  signedOut = false,
  options: { readonly home?: AwayHome } = {},
): MainComputerAwayWords {
  const home = options.home ?? "computer";
  const { title, detail, waiting, help } = cantOpenText(
    home === "cloud" ? "not-responding" : signedOut ? "paused" : "asleep",
    home,
    { name: { start: clientDisplayName(name, "computer", true), within: clientDisplayName(name) } },
  );
  return { title, detail, waiting, help };
}

type AwayState = Pick<
  import("../connections/connection-controller.js").ClientConnectionState,
  "asleep" | "issue" | "name" | "phase" | "route" | "showInterruption" | "signedOut"
>;

/**
 * The words for this connection while its main computer can't be reached (past the quiet moment,
 * and not Opensteer on this very computer failing to answer); null while it is healthy, or while
 * a person's computer is known not to be asleep (`asleep === false`) and not signed out. A server
 * or a Cloud Computer has words of its own whether or not anyone saw it sleep.
 */
export function mainComputerAwayFor(
  state: AwayState,
  options: { readonly home?: AwayHome } = {},
): MainComputerAwayWords | null {
  const issue = state.issue;
  const leaving = leavingWords(issue);
  if (leaving && state.showInterruption && state.phase !== "ready") return leaving;
  const asleep = state.asleep ?? issue?.asleep;
  const away =
    state.showInterruption &&
    state.phase !== "ready" &&
    issue?.code === "connection" &&
    issue.reason === "unreachable" &&
    (state.route ?? issue.route) !== "same-computer" &&
    ((options.home ?? "computer") !== "computer" || state.signedOut === true || asleep !== false);
  return away ? mainComputerAwayWords(state.name, state.signedOut === true, options) : null;
}

/** The Home said why it goes away for a moment; `ConnectionController` ends this after a minute. */
function leavingWords(issue: ClientIssue | null): MainComputerAwayWords | null {
  if (issue?.code !== "connection") return null;
  return issue.reason === "updating" || issue.reason === "switching"
    ? leavingText[issue.reason]
    : null;
}
function leavingPresentation(issue: ClientIssue): ClientIssuePresentation | null {
  const words = leavingWords(issue);
  return words && { title: words.title, detail: words.detail, action: null };
}

/** A sleeping or paused computer comes back by itself; a server or a Cloud Computer is retried. */
function awayPresentation(
  name: string | null | undefined,
  signedOut = false,
  home: AwayHome = "computer",
): ClientIssuePresentation {
  const { title, detail } = mainComputerAwayWords(name, signedOut, { home });
  return { title, detail, action: home === "computer" ? null : "retry" };
}

function unreachablePresentation(
  name: string | null | undefined,
  target: "computer" | undefined,
  options: {
    readonly asleep?: boolean;
    readonly signedOut?: boolean;
    readonly home?: AwayHome | undefined;
    readonly detail?: string | null;
  },
): ClientIssuePresentation {
  if (options.home && options.home !== "computer")
    return awayPresentation(name, options.signedOut === true, options.home);
  if (options.signedOut) return awayPresentation(name, true);
  if (options.asleep !== false) return awayPresentation(name, false);
  const display = clientDisplayName(name, target);
  return {
    title: `Can't reach ${display}`,
    detail: options.detail ?? null,
    action: "retry",
  };
}

export function presentClientIssue(issue: ClientIssue): ClientIssuePresentation {
  const name = clientDisplayName(issue.name, issue.target);
  const subject = clientDisplayName(issue.name, issue.target, true);
  const result = (
    title: string,
    action: ClientIssuePresentation["action"] = null,
    detail: string | null = null,
  ): ClientIssuePresentation => ({ title, detail, action });
  const leaving = leavingPresentation(issue);
  if (leaving) return leaving;
  switch (issue.code) {
    case "connection":
      return issue.reason === "offline"
        ? result("Offline")
        : issue.reason === "unreachable"
          ? issue.route === "same-computer"
            ? result("Opensteer isn't responding", "retry")
            : unreachablePresentation(issue.name, issue.target, {
                ...(issue.asleep !== undefined ? { asleep: issue.asleep } : {}),
                signedOut: issue.signedOut === true,
                home: issue.home,
              })
          : result("Reconnecting…");
    case "sign-in":
      return issue.reason === "first-sign-in"
        ? result("Sign in", "sign-in")
        : result("Signed out", "sign-in");
    case "company":
      return result("Opensteer is waiting for your company");
    case "unsupported":
      return result("This feature isn’t available on the computer your agents run on.");
    case "update-app":
      return result("Update Opensteer", "update");
    case "update-server":
      return result(`${subject} needs an update`);
    case "web-outdated":
      return result(
        "Opensteer was updated",
        "reload",
        "Reload this page to use the latest version.",
      );
    case "access-lost":
      return result(
        "This isn't available",
        null,
        "It may have been deleted, or you don't have access.",
      );
    case "open-failed":
      return result(`Couldn't open ${issue.resource ?? name}`, "retry", "Try again in a moment.");
    case "read-failed":
      return result(
        unreachableSource(issue.reason) ?? `Couldn't load ${issue.resource ?? "this"}.`,
        "retry",
        issue.reason === "not_found" ? (rejectionDetail(issue.reason) ?? null) : null,
      );
    case "refresh-failed":
      return result(
        unreachableSource(issue.reason) ?? `Couldn't refresh ${issue.resource ?? "this"}.`,
        "retry",
      );
    case "not-sent":
      // No reason: a check after a lost answer found it was not done, so it can be tried again.
      return issue.reason === undefined
        ? result(`Not ${issue.done ?? "changed"}.`, "retry")
        : result(
            issue.reason === "offline"
              ? `Not ${issue.done ?? "changed"}. You're offline.`
              : issue.signedOut === true ||
                  issue.asleep !== false ||
                  (issue.home !== undefined && issue.home !== "computer")
                ? mainComputerAwayWords(
                    issue.name,
                    issue.signedOut === true,
                    issue.home ? { home: issue.home } : {},
                  ).title
                : `Not ${issue.done ?? "changed"}. Can't reach ${name}.`,
          );
    case "message-removed-locally":
      return result(`Removed here. If it already reached ${name}, it may still appear.`);
    case "unconfirmed":
      return result(`Couldn't confirm ${issue.happened ?? "this change"}.`, "check");
    case "action-failed":
      return result(
        `Couldn't ${issue.action ?? "complete this action"}.`,
        issue.retryable ? "retry" : null,
        unreachableSource(issue.reason) ?? rejectionDetail(issue.reason) ?? null,
      );
    case "rejected": {
      if (issue.said) return result(issue.said);
      const reason = rejectionDetail(issue.reason);
      if (
        issue.reason === "cloud-browser-outdated" ||
        issue.reason === "cloud-browser-outdated-source" ||
        issue.reason === "cloud-browser-outdated-target"
      )
        return result(outdatedBrowser);
      return result(
        reason
          ? `Not ${issue.done ?? "changed"}. ${reason}`
          : `Couldn't ${issue.action ?? "change this"}.`,
      );
    }
    case "login-storage-unavailable":
      return result("Couldn't access sign-in storage on this device.");
    case "draft-changed":
      return {
        title: "This draft changed while the task was starting.",
        detail: null,
        action: null,
      };
    case "draft-unsaved":
      return result(
        "Couldn't save this draft on this device.",
        null,
        "It stays here until you close Opensteer.",
      );
    case "draft-limit":
      return result(
        issue.reason === "draft-files-full"
          ? "Too many files to combine these drafts. Your edit is still here."
          : "Too much text to combine these drafts. Your edit is still here.",
      );
    case "dictation-recovered":
      return result(
        issue.reason === "unsaved"
          ? "Couldn’t save the dictated text. Copy it before closing Opensteer."
          : "Dictated text was saved separately.",
      );
    case "draft-previous-login":
      return result(
        "This reply belongs to a previous sign-in. Edit the draft to send a new reply.",
      );
    case "storage-unavailable":
      return result("Couldn't save this message on this device. Try again.", "retry");
    case "queue-full":
      return result("Too many messages waiting.");
    case "preparation-required":
      return result("Waiting to upload", null, "Waiting for a connection to upload your files.");
  }
}

/** `computer` is the verified name of the computer the message went to, when the issue has none. */
export function presentMessageDelivery(issue?: ClientIssue, computer?: string | null): string {
  if (issue?.code === "unconfirmed")
    return presentClientIssue({ happened: "this message was sent", ...issue }).title;
  return `Not sent. ${presentMessageRejection(
    issue && !issue.name && computer ? { ...issue, name: computer } : issue,
  )}`;
}

export function presentMessageRejection(issue?: ClientIssue): string {
  return (
    issue?.said ??
    rejectionDetail(issue?.reason) ??
    `${clientDisplayName(issue?.name, issue?.target, true)} didn't accept it.`
  );
}

/** `action` is the whole verb phrase, as "Couldn’t {action}." says it: "close this tab". */
export function presentActionFailure(error: unknown, action: string): string {
  const issue = clientIssue(error, { operation: "action", label: action });
  return issue ? failureSentence(presentClientIssue(issue)) : "";
}

export function presentReadFailure(error: unknown, resource: string): string {
  const issue = clientIssue(error, { operation: "read", label: resource });
  if (!issue) return "";
  return failureSentence(presentClientIssue(issue));
}
export function presentDeliveryActions(): {
  readonly edit: string;
  readonly delete: string;
  readonly discard: string;
  readonly retry: string;
} {
  return { edit: "Edit", delete: "Delete", discard: "Don't send", retry: "Send again" };
}

/**
 * Why Edit, Delete or Don't send didn't happen. They touch only this device,
 * so a failure is its storage; a send that began first leaves the message,
 * whose own status says so.
 */
export function presentMessageActionFailure(error: unknown): string | null {
  return classifyClientFailure(error).reason === "message-unconfirmed"
    ? "This message is already on its way."
    : "Couldn't change this message on this device. Try again.";
}

/** What Edit came to, when the message could not go back to the draft. */
export function presentMessageTakeBack(outcome: "restored" | "occupied" | "sent"): string | null {
  if (outcome === "occupied") return "Couldn't add this to your draft.";
  if (outcome === "sent") return "This message is already on its way.";
  return null;
}

export const connectedLabel = "Connected";
export function presentConnectionStarting(
  name?: string | null,
  target: "computer" = "computer",
): string {
  return `Connecting to ${clientDisplayName(name, target)}…`;
}

/** `home` is what the computer the agents run on is, when the app knows. */
export function presentConnectionGate(
  state: import("../connections/connection-controller.js").ClientConnectionState,
  home?: AwayHome,
): ClientIssuePresentation {
  const name = clientDisplayName(state.name, state.target);
  const subject = clientDisplayName(state.name, state.target, true);
  if (state.homeWake && (!state.issue || state.issue.code === "connection"))
    return {
      title: homeWakeLabel(state) ?? "Opening your threads",
      detail: null,
      action: null,
    };
  if (!state.showInterruption)
    return {
      title: presentConnectionStarting(state.name, state.target),
      detail: null,
      action: null,
    };
  const issue = state.issue;
  if (!issue)
    return {
      title: presentConnectionStarting(state.name, state.target),
      detail: null,
      action: null,
    };
  const leaving = leavingPresentation(issue);
  if (leaving) return leaving;
  const route = state.route ?? issue.route ?? null;
  const sameComputer = route === "same-computer";
  const value = {
    ...issue,
    ...(state.name ? { name: state.name } : {}),
    ...(route ? { route } : {}),
    ...(home ? { home } : {}),
    target: state.target,
  };
  if (issue.code === "connection") {
    if (issue.reason === "offline")
      return {
        title: "You're offline",
        detail: "Your tasks will show up when you're back online.",
        action: null,
      };
    if (issue.reason === "unreachable")
      return sameComputer
        ? {
            title: "Opensteer isn't responding",
            detail: "Opensteer on this computer isn't responding right now.",
            action: "retry",
          }
        : unreachablePresentation(state.name, state.target, {
            ...((state.asleep ?? issue.asleep) !== undefined
              ? { asleep: state.asleep ?? issue.asleep }
              : {}),
            signedOut: state.signedOut === true || issue.signedOut === true,
            home: home ?? issue.home,
            detail: `Can't reach ${name} right now. Opensteer keeps trying.`,
          });
    if (state.phase === "connecting")
      return {
        title: presentConnectionStarting(state.name, state.target),
        detail: sameComputer
          ? "Opensteer on this computer is taking longer than usual to respond."
          : "This is taking longer than usual.",
        action: null,
      };
    return {
      title: "Reconnecting…",
      detail: sameComputer
        ? "Opensteer on this computer is reconnecting on its own."
        : "Opensteer is reconnecting on its own.",
      action: null,
    };
  }
  if (issue.code === "sign-in")
    return issue.reason === "account-required"
      ? {
          title: "Sign in to your Opensteer account",
          detail: `Use the account ${name} belongs to.`,
          action: "sign-in",
        }
      : issue.reason === "first-sign-in"
        ? {
            title: `Sign in to ${name}`,
            detail: "Sign in to see your work.",
            action: "sign-in",
          }
        : { title: `Sign in to ${name}`, detail: "You were signed out.", action: "sign-in" };
  if (issue.code === "update-app")
    return {
      title: "Update Opensteer",
      detail: `${subject} needs a newer version of this app. Choose Update on this device to check for one.`,
      action: "update",
    };
  if (issue.code === "update-server")
    return {
      title: `${subject} needs an update`,
      detail: `On ${name}, open the Opensteer menu and choose Check for Updates…`,
      action: null,
    };
  return presentClientIssue(value);
}
export function presentConnectionDetail(
  issue: ClientIssue,
  device: "phone" | "device" = "device",
): ClientIssuePresentation {
  const name = clientDisplayName(issue.name, issue.target);
  const subject = clientDisplayName(issue.name, issue.target, true);
  const leaving = leavingPresentation(issue);
  if (leaving) return leaving;
  switch (issue.code) {
    case "connection":
      return issue.reason === "offline"
        ? {
            title: `This ${device} is offline`,
            detail: "Messages you send will go out when you're back online.",
            action: null,
          }
        : issue.reason === "unreachable"
          ? issue.route === "same-computer"
            ? {
                title: "Opensteer isn't responding",
                detail:
                  "Opensteer on this computer isn't responding right now. Opensteer keeps trying.",
                action: "retry",
              }
            : unreachablePresentation(issue.name, issue.target, {
                ...(issue.asleep !== undefined ? { asleep: issue.asleep } : {}),
                signedOut: issue.signedOut === true,
                home: issue.home,
                detail: `This ${device} can't reach ${name} right now. Opensteer keeps trying.`,
              })
          : {
              title: "Reconnecting…",
              detail:
                issue.route === "same-computer"
                  ? "Opensteer on this computer is reconnecting on its own."
                  : "Opensteer is reconnecting on its own. Messages you send will go out when it's back.",
              action: null,
            };
    case "sign-in":
      return issue.reason === "first-sign-in"
        ? {
            title: `Sign in to ${name}`,
            detail: "Sign in to see your work.",
            action: "sign-in",
          }
        : {
            title: "Signed out",
            detail: `Sign in again to keep using ${name}.`,
            action: "sign-in",
          };
    case "update-app":
      return {
        title: "This app needs an update",
        detail: `${subject} runs a newer Opensteer. Choose Update on this ${device}.`,
        action: "update",
      };
    case "update-server":
      return {
        title: "Needs an update",
        detail: `On ${name}, open the Opensteer menu and choose Check for Updates…`,
        action: null,
      };
    default:
      return presentClientIssue(issue);
  }
}
/** The words on the one thing to do about what a notice says, the same on every screen. */
export const feedbackActions = {
  tryAgain: "Try again",
  signIn: "Sign in",
  update: "Update",
  reload: "Reload",
  check: "Check",
  undo: "Undo",
  close: "Close",
  openTask: "Open task",
  open: "Open",
  answer: "Answer",
} as const;

/** The label of what a presented issue offers; null when it offers nothing. */
export function issueActionLabel(action: ClientIssuePresentation["action"]): string | null {
  switch (action) {
    case "retry":
      return feedbackActions.tryAgain;
    case "sign-in":
      return feedbackActions.signIn;
    case "update":
      return feedbackActions.update;
    case "reload":
      return feedbackActions.reload;
    case "check":
      return feedbackActions.check;
    case null:
      return null;
  }
}

/** A failure as every notice says it: what happened, then why when that is known. */
export interface FailureWords {
  readonly title: string;
  readonly detail: string | null;
}

/** Both sentences on one line, for a failure said beside its control. */
export function failureSentence({ title, detail }: FailureWords): string {
  if (!detail) return title;
  return `${title}${/[.!?…]$/u.test(title) ? "" : "."} ${detail}`;
}

export const clientReadPlaceholderLabel = "Not loaded yet";
