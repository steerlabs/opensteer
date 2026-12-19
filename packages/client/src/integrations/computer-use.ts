import { agentAskAnswers } from "../host/agent-ask.js";
import type {
  ComputerUseAppApproval,
  DesktopAppIdentity,
  IntegrationAccess,
  IntegrationDefinitionSummaryView,
} from "@opensteer/integration-core";
import { isPhoneDisplayDefinitionId, sameOwner, type WorkOwner } from "@opensteer/core";
import {
  computerTargetId,
  deviceReasonLabel,
  type ClientComputerConnection,
  type ClientComputerSetupRequest,
} from "../host/device-projection.js";
import type { PhoneDisplayView, DeviceCapabilityReason } from "@opensteer/protocol";
import { computerAppIdentityKey } from "@opensteer/integration-core";
import {
  computerUseSessionAppKey,
  computerUseSessionApps,
  deviceAllowed,
  type ComputerUsePermissionPane,
  type ComputerUsePermissions,
  type ComputerUseSessionSummary,
  type MachineComputerUse,
  type MachineSummary,
  type PermissionRemedyCode,
} from "@opensteer/protocol";
import { turnComputer, type TranscriptGroup, type Turn } from "../host/agent-activity-model.js";
import { mutationIdempotencyKey, unwrapRpcResult } from "../host/host-session-client.js";
import type { HostClient } from "../host/index.js";
import { canWatchComputer } from "./computer-reasons.js";
import { withDeviceSwitch } from "../computers/device-access-request.js";
import { androidAccessibilityStep, type PhoneScreenChoice } from "./phone-screen.js";

export {
  canWatchComputer,
  canWatchComputer as canStreamComputerDisplay,
} from "./computer-reasons.js";

/**
 * Computer use on a Mac or a Host-projected phone display, as every client surface
 * reasons about it.
 *
 * Computer use is the one computer app with many connections on one machine,
 * one per approved app, so the one-row-per-definition projection in
 * `computer-apps.ts` does not describe it. This module does, framework free,
 * so web, desktop panels and the mobile app agree on what a Mac offers, what
 * still needs the person, and what is happening right now.
 *
 * An Android phone is used whole: one owner-set connection and one task at a
 * time on its entire screen. It has its own smaller view below, so no sentence
 * about a Mac is ever said about a phone.
 */

export const computerUseAccessLabel: Readonly<Record<IntegrationAccess, string>> = {
  read: "Can see",
  "read-write": "Can see and control",
};

export const computerUseAccessSummary: Readonly<Record<IntegrationAccess, string>> = {
  read: "Agents can read the app's interface and take screenshots of it. Nothing is clicked or typed.",
  "read-write":
    "Agents can see the app and click, type, scroll, press keys, and open it in the background. What the app can do, agents can do through it.",
};

/**
 * The feature in one sentence, where the computer is named as the viewer sees it. Only a Mac
 * is operated in the background; on Windows and Linux acting uses the person's own pointer.
 */
export function computerUseIntroduction(viewer: {
  readonly here: boolean;
  readonly machineName: string;
  readonly desktop?: boolean | undefined;
}): string {
  return viewer.desktop
    ? `Let agents see and operate apps on ${computerUseWhere(viewer)}. Operating an app uses the pointer and keyboard, one task at a time.`
    : `Let agents see and operate apps on ${viewer.here ? "this Mac" : viewer.machineName} while you keep using it.`;
}

export const macosAccessibilityLabel = "macOS Accessibility";
export const macosScreenRecordingLabel = "macOS Screen Recording";
/** How the macOS Privacy & Security lists name the helper. */
export const computerUseHelperName = "Opensteer Computer Use";
/** How they name the helper that reads Messages, Calendar, Contacts and Reminders. */
export const appleDataHelperName = "Opensteer Apple Data";
/** Why the setup panel opens by itself once after an update moved this Mac's data grants. */
export const appleDataMovedSentence = `Opensteer now keeps access to Apple data in ${appleDataHelperName}; allow it again to keep using Messages, Calendar, Contacts and Reminders.`;

export type ComputerUseGrant = "accessibility" | "screen-recording";

export const computerUseGrantLabel: Readonly<Record<ComputerUseGrant, string>> = {
  accessibility: macosAccessibilityLabel,
  "screen-recording": macosScreenRecordingLabel,
};

/** The per-Mac App approvals policy, in the words of its two choices. */
export const computerUseAppApprovalLabel: Readonly<Record<ComputerUseAppApproval, string>> = {
  ask: "Ask for each app",
  automatic: "Allow any app automatically",
};

export const computerUseAppApprovalsTitle = "App approvals";
/** The same choice, asked once when a Mac has just been set up. */
export const computerUseSetupQuestion = "Which apps can agents use?";
/** Under automatic the list fills itself, so an empty one is not a problem to solve. */
export const computerUseAutomaticNote = "Apps appear below as agents use them.";

export function computerUseAppApprovalDetail(
  appApproval: ComputerUseAppApproval,
  machineName: string,
): string {
  return appApproval === "ask"
    ? `You approve each app on ${machineName} the first time a task needs it.`
    : "Agents can use any app a task needs without asking; password managers, terminals and automation tools stay off limits.";
}

/**
 * Who is looking at a Mac's computer use: from that Mac itself (the desktop
 * app running there), or from anywhere else — another computer, a browser, or
 * the phone. Every sentence that names a place depends on it.
 */
export interface ComputerUseViewer {
  readonly here: boolean;
  readonly machineName: string;
  /** A Windows or Linux computer (`ComputerUseView.desktop`), never called a Mac. */
  readonly desktop?: boolean | undefined;
}

/** `this Mac` (or `this computer` on Windows and Linux) on itself, its name everywhere else. */
export function computerUseWhere(viewer: ComputerUseViewer): string {
  return viewer.here ? (viewer.desktop ? "this computer" : "this Mac") : viewer.machineName;
}

/** The owner reviews access on their current device. */
export function computerUseApproveOn(_machineName: string): string {
  return "Review access";
}

/** Where the grants are given, for a surface that is not that Mac. */
export function computerUseSetUpFrom(machineName: string): string {
  return `Set up from ${machineName}`;
}

/**
 * The way to that Mac's own page, said right after `computerUseSetUpFrom`. A
 * browser on the Mac is "elsewhere" too: only the desktop app can open the
 * macOS panels, so the instruction names the app rather than a URL.
 */
export function computerUseSetUpFromSteps(machineName: string): string {
  return `In the Opensteer desktop app there, open Settings → Devices → ${machineName}.`;
}

/** A blocked app requires another owner approval. */
export function computerUseUnblockOn(_viewer: ComputerUseViewer): string {
  return "Unblock";
}

/** Said while the policy change waits for its owner. */
export const computerUseConfirmApproval = "Review the approval to continue.";

/**
 * A remote owner can select an app on the computer and approve its access.
 */
export function computerUseAddAppsOn(machineName: string): string {
  return `Add an app on ${machineName}, or allow a task’s request here.`;
}

/** Why each grant is asked for, beside its name. */
export const computerUseGrantPurpose: Readonly<Record<ComputerUseGrant, string>> = {
  accessibility: "So agents can operate it.",
  "screen-recording": "So agents can see the app.",
};

/** Seeing comes before operating, on the page and in System Settings. */
export const computerUseGrantOrder: readonly ComputerUseGrant[] = [
  "screen-recording",
  "accessibility",
];

/**
 * No Mac in this deployment can do computer use yet. The desktop app is what
 * holds the helper, so installing it on a Mac and adding that Mac is the whole
 * next step.
 */
export const computerUseNoMac = {
  action: "Go to Devices",
  detail:
    "Install Opensteer on the Mac agents should use and sign in with the same account. Then choose Add this Mac there.",
  title: "No Mac is set up for computer use yet.",
} as const;

/**
 * What to do about a Mac without the desktop app, from somewhere else. On the
 * Mac itself the status line already says it, in the Host's own words.
 */
export function computerUseInstallOn(machineName: string): string {
  return `Install and open the Opensteer desktop app on ${machineName}; its page there shows the next step.`;
}

export interface ComputerUseAppRow {
  readonly access: IntegrationAccess;
  /** The owner blocked it: no tools, no grants, and it never returns on its own. */
  readonly blocked: boolean;
  readonly connectionId: string;
  /** A Mac app (untagged), or a Windows or Linux app; every one has a `displayName`. */
  readonly identity: DesktopAppIdentity;
  /** True while one of the computer's live sessions holds this app. */
  readonly inUse: boolean;
}

export interface ComputerUsePendingApp {
  readonly access: IntegrationAccess;
  readonly identity: DesktopAppIdentity;
  readonly request: ClientComputerSetupRequest;
}

export type ComputerUseState =
  | { readonly kind: "offline" }
  | { readonly detail: string; readonly kind: "unavailable" }
  | {
      readonly kind: "permission-required";
      /** The macOS grants missing; empty on Windows and Linux, which never have them. */
      readonly missing: readonly ComputerUseGrant[];
      readonly permissions: ComputerUsePermissions | null;
      /** What a Windows or Linux computer needs, in its driver's words. */
      readonly detail?: string | undefined;
    }
  | { readonly kind: "ready" };

/** A Windows or Linux computer's report: seeing and operating apart, and who holds the pointer. */
export type ComputerUseDesktop = NonNullable<MachineComputerUse["desktop"]>;

export interface ComputerUseView {
  readonly appApproval: ComputerUseAppApproval;
  readonly apps: readonly ComputerUseAppRow[];
  readonly definition: IntegrationDefinitionSummaryView;
  readonly pending: readonly ComputerUsePendingApp[];
  readonly sessions: readonly ComputerUseSessionSummary[];
  readonly state: ComputerUseState;
  /** A Windows or Linux computer; absent on a Mac, whose helper sees and acts in the background. */
  readonly desktop?: ComputerUseDesktop | undefined;
}

/**
 * The Mac's computer app: the one whose connections each name an app. A
 * phone's `display` definition is also operated in sessions, so the kind is
 * what tells them apart, never which one the catalog lists first.
 */
export function computerUseDefinition(
  definitions: readonly IntegrationDefinitionSummaryView[],
): IntegrationDefinitionSummaryView | null {
  return definitions.find((definition) => definition.computerApp?.kind === "gui") ?? null;
}

/**
 * Whether this computer is an iPhone, which lends only its own Calendar,
 * Contacts and Reminders, and only while Opensteer is open on it. It turns its
 * apps on and answers requests for more access itself.
 */
export function isIphone(
  machine: Pick<MachineSummary, "device" | "capabilities" | "phoneDisplay" | "kind">,
): boolean {
  if (machine.capabilities) return machine.kind === "phone" && machine.phoneDisplay === null;
  return machine.device?.platform === "ios";
}

/**
 * Computer use on one machine, or `null` when nothing about it applies.
 *
 * A machine that is not a Mac, or a Mac the Host has never heard describe
 * computer use, is `null` and the page shows nothing. A Mac that reported once
 * keeps its block while offline, so approved apps stay visible. A phone is
 * always `null` here: `phoneUseView` describes it.
 */
export function computerUseView(input: {
  /** False when this client cannot confirm activity with its Host. */
  readonly hostConnected: boolean;
  readonly connections: readonly ClientComputerConnection[];
  readonly definitions: readonly IntegrationDefinitionSummaryView[];
  readonly machine: MachineSummary;
  readonly setupRequests?: readonly ClientComputerSetupRequest[];
}): ComputerUseView | null {
  const definition = computerUseDefinition(input.definitions);
  if (!definition) return null;
  const { machine } = input;
  if (machine.phoneDisplay) return null;
  const report = machine.computerUse ?? null;
  // A machine of no known kind lends computer use only when it is a Mac (a Mac whose Runner was
  // connected without the Opensteer app), or a Windows or Linux computer whose desktop reports it.
  if (
    machine.capabilities &&
    (!machine.capabilities.some((entry) => entry.id === "apps") ||
      (machine.kind === "unknown" && machine.device?.platform !== "macos" && !report?.desktop))
  )
    return null;
  // A disconnected Runner cannot have a confirmed live session. Keep its
  // approved apps visible, but never describe an old report as active use.
  const sessions =
    input.hostConnected && machine.status === "online" ? (report?.sessions ?? []) : [];
  const held = new Set(
    sessions.flatMap((session) =>
      computerUseSessionApps(session).map((app) => computerAppIdentityKey(app)),
    ),
  );
  const apps = input.connections
    .flatMap((connection): ComputerUseAppRow[] => {
      const computer = connection.computer;
      // A Windows or Linux app rides beside the Mac-only `app` slot.
      const identity =
        computer?.app ?? (computer && "desktopApp" in computer ? computer.desktopApp : undefined);
      if (
        connection.status === "revoked" ||
        connection.definitionId !== definition.id ||
        !computer ||
        computerTargetId(computer) !== machine.id ||
        !identity
      ) {
        return [];
      }
      return [
        {
          access: computer.access,
          blocked: computer.blockedAt !== null,
          connectionId: connection.id,
          identity,
          inUse: held.has(computerAppIdentityKey(identity)),
        },
      ];
    })
    // Blocked apps read last: they are the ones agents cannot use.
    .sort(
      (left, right) =>
        Number(left.blocked) - Number(right.blocked) ||
        left.identity.displayName.localeCompare(right.identity.displayName),
    );
  const pending = (input.setupRequests ?? []).flatMap((request): ComputerUsePendingApp[] => {
    const identity = request.app ?? ("desktopApp" in request ? request.desktopApp : undefined);
    return request.kind === "app" &&
      computerTargetId(request) === machine.id &&
      request.definitionId === definition.id &&
      identity
      ? [{ access: request.access, identity, request }]
      : [];
  });
  if (!report && apps.length === 0 && pending.length === 0) return null;
  return {
    appApproval: report?.appApproval ?? "ask",
    apps,
    definition,
    pending,
    sessions,
    state: computerUseState(machine),
    ...(report?.desktop ? { desktop: report.desktop } : {}),
  };
}

export function computerUseState(machine: MachineSummary): ComputerUseState {
  if (machine.status !== "online") return { kind: "offline" };
  const report = machine.computerUse;
  if (!report || report.state === "unavailable") {
    return {
      detail: report?.detail ?? "Computer use needs the Opensteer desktop app on this Mac.",
      kind: "unavailable",
    };
  }
  if (report.state === "permission-required" && report.desktop) {
    // A Windows or Linux driver names what it needs as a remedy, never a macOS grant.
    return {
      detail: report.detail ?? "Computer use needs a setting changed on this computer.",
      kind: "permission-required",
      missing: [],
      permissions: null,
    };
  }
  if (report.state === "permission-required") {
    const permissions = report.permissions;
    // Seeing comes before operating, on the page and in System Settings.
    const missing: ComputerUseGrant[] = [];
    if (permissions?.screenRecording !== "granted") missing.push("screen-recording");
    if (permissions?.accessibility !== "granted") missing.push("accessibility");
    return { kind: "permission-required", missing, permissions };
  }
  return { kind: "ready" };
}

/** `Notes`, `Notes and Calendar`, `Notes, Calendar and 2 more`. */
export function computerUseAppsPhrase(apps: readonly { readonly displayName: string }[]): string {
  const names = apps.map((app) => app.displayName);
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/**
 * `Using Notes`, `Using Notes and Calendar`: one live session, by what it
 * holds. A phone's session holds its whole screen rather than apps.
 */
export function computerUseSessionTitle(session: ComputerUseSessionSummary): string {
  return session.display
    ? "Using the whole screen"
    : `Using ${computerUseAppsPhrase(computerUseSessionApps(session))}`;
}

/**
 * The Host's reason a Mac cannot do computer use, for this viewer.
 *
 * The Host and the Runner say it from the Mac's side (`… on this Mac.`), which
 * is true on that Mac and wrong everywhere else, so elsewhere the Mac is named
 * and the rest of the sentence is kept: it is the only thing that says why.
 */
export function computerUseUnavailableDetail(detail: string, viewer: ComputerUseViewer): string {
  if (viewer.here) return detail;
  const named = detail.replaceAll("this Mac", viewer.machineName);
  return viewer.desktop ? named.replaceAll("this computer", viewer.machineName) : named;
}

/** The status line under the block's title, for this viewer. */
export function computerUseStatusLine(view: ComputerUseView, viewer: ComputerUseViewer): string {
  switch (view.state.kind) {
    case "offline":
      return `${viewer.machineName} is offline.`;
    case "unavailable":
      return computerUseUnavailableDetail(view.state.detail, viewer);
    case "permission-required":
      if (view.state.missing.length === 0)
        return computerUseUnavailableDetail(
          view.state.detail ?? "Computer use needs a setting changed on this computer.",
          viewer,
        );
      return view.state.missing.length === 2
        ? `Needs ${macosScreenRecordingLabel} and ${macosAccessibilityLabel}.`
        : `Needs ${computerUseGrantLabel[view.state.missing[0] ?? "accessibility"]}.`;
    case "ready": {
      if (view.sessions.length > 0) {
        const held = new Map(
          view.sessions
            .flatMap((session) => computerUseSessionApps(session))
            .map((app) => [computerAppIdentityKey(app), app] as const),
        );
        return `Using ${computerUseAppsPhrase([...held.values()])} now.`;
      }
      const approved = view.apps.filter((row) => !row.blocked).length;
      // A Windows or Linux desktop can be seen while operating it still needs something.
      const seeOnly =
        view.desktop && view.desktop.act !== "ready"
          ? " Agents can see apps but not operate them yet."
          : "";
      return approved === 0
        ? `Ready. No apps approved yet.${seeOnly}`
        : `${approved} ${approved === 1 ? "app" : "apps"} approved.${seeOnly}`;
    }
  }
}

/** One thing a Windows or Linux computer needs before agents can do everything there. */
export interface ComputerUseDesktopRemedyStep {
  readonly code: PermissionRemedyCode;
  readonly title: string;
  readonly steps: string;
  /**
   * Present when the desktop itself can raise the prompt that grants it — a Wayland portal's
   * consent dialog — from a button on that computer: `permissions.request` with this pane asks
   * the driver for exactly this remedy. Absent for what only the person's settings can change.
   */
  readonly request?: ComputerUseDesktopRemedyRequest;
}

/** The button that asks the desktop for one remedy's own prompt, on the computer itself. */
export interface ComputerUseDesktopRemedyRequest {
  /** What `permissions.request` names: seeing (`screen-recording`) or operating (`accessibility`). */
  readonly pane: ComputerUsePermissionPane;
  readonly label: string;
  readonly busyLabel: string;
}

/**
 * The remedies whose OS prompt a driver can raise on request: xdg-desktop-portal's consent
 * dialogs. The pane is the one part of the work each unblocks, which is how the driver picks it.
 */
const desktopRemedyRequests: Partial<
  Record<PermissionRemedyCode, ComputerUseDesktopRemedyRequest>
> = {
  "linux-portal-screencast": {
    pane: "screen-recording",
    label: "Open the sharing prompt",
    busyLabel: "Opening…",
  },
  "linux-portal-remote-desktop": {
    pane: "accessibility",
    label: "Open the control prompt",
    busyLabel: "Opening…",
  },
};

/**
 * What a Windows or Linux driver's remedies ask of the person, in the order they matter. A
 * Mac's grants are its own steps (`missing`), so a macOS code is never listed here.
 */
const desktopRemedySteps: Partial<
  Record<PermissionRemedyCode, { readonly title: string; readonly steps: string }>
> = {
  "desktop-session-locked": {
    title: "Unlock this computer",
    steps: "Agents continue once the desktop is unlocked.",
  },
  "driver-update-required": {
    title: "Update Opensteer",
    steps: "Update the Opensteer desktop app on this computer to use computer use.",
  },
  "windows-session-disconnected": {
    title: "Sign in to the desktop",
    steps:
      "This Windows session is disconnected. Sign in to the desktop so agents have a screen to work on.",
  },
  "windows-secure-desktop": {
    title: "Finish the Windows prompt",
    steps:
      "Windows is showing a sign-in or administrator prompt. Answer it; agents continue on the normal desktop.",
  },
  "windows-graphics-capture-unavailable": {
    title: "Update Windows",
    steps:
      "Windows cannot capture app windows here. Update Windows and the graphics driver so agents can see apps.",
  },
  "windows-elevated-target": {
    title: "An app runs as administrator",
    steps:
      "Agents can see it but not operate it. Open that app without administrator rights to let agents use it.",
  },
  "linux-portal-unavailable": {
    title: "Install a screen-sharing portal",
    steps:
      "Install xdg-desktop-portal and your desktop's portal backend, then sign out and back in.",
  },
  "linux-portal-screencast": {
    title: "Allow screen sharing",
    steps:
      "When the desktop asks whether Opensteer may share the screen, choose Share. It asks once each session.",
  },
  "linux-portal-remote-desktop": {
    title: "Allow remote control",
    steps:
      "When the desktop asks whether Opensteer may control the screen, allow it so agents can operate apps.",
  },
  "linux-x11-xtest-unavailable": {
    title: "Turn on X11 input",
    steps:
      "This X server has no XTEST extension, so agents can see apps but not operate them. Enable XTEST to let them act.",
  },
  "linux-atspi-disabled": {
    title: "Turn on accessibility",
    steps:
      "Turn on assistive technologies in the desktop's accessibility settings so agents can read app structure, not only pixels.",
  },
};
const desktopRemedyOrder = Object.keys(desktopRemedySteps) as PermissionRemedyCode[];

/**
 * The steps a Windows or Linux computer's driver asks for, never hidden behind an empty list of
 * macOS grants: each remedy it names, with what to do about it there.
 */
export function computerUseDesktopRemedies(
  desktop: ComputerUseDesktop,
): readonly ComputerUseDesktopRemedyStep[] {
  const named = new Set(desktop.remedyCodes);
  return desktopRemedyOrder.flatMap((code) => {
    const step = desktopRemedySteps[code];
    const request = desktopRemedyRequests[code];
    return named.has(code) && step ? [{ code, ...step, ...(request ? { request } : {}) }] : [];
  });
}

/** One thing agents get, or do not, on a Windows or Linux computer. */
export interface ComputerUseDesktopAbility {
  readonly key: "tree" | "screenshots" | "video" | "ownerViews";
  readonly label: string;
  readonly available: boolean;
  readonly detail: string;
}

/**
 * What agents and the person get on a Windows or Linux computer, as its driver and this Host
 * serve it; null until the computer's driver has described itself, so nothing is claimed early.
 */
export function computerUseDesktopAbilities(
  desktop: ComputerUseDesktop,
): readonly ComputerUseDesktopAbility[] | null {
  const capabilities = desktop.capabilities;
  if (!capabilities) return null;
  return [
    {
      key: "tree",
      label: "App structure",
      available: capabilities.tree,
      detail: capabilities.tree
        ? "Agents read each app's buttons and text."
        : "Agents work from screenshots only; this desktop does not share app structure.",
    },
    {
      key: "screenshots",
      label: "Screenshots",
      available: capabilities.screenshots,
      detail: capabilities.screenshots
        ? "Agents see the app windows they work in."
        : "This desktop cannot capture single app windows.",
    },
    {
      key: "video",
      label: "Live video",
      available: capabilities.video,
      detail: capabilities.video
        ? "You can watch a task's window live."
        : "A task's window is not streamed live from this computer.",
    },
    {
      key: "ownerViews",
      label: "Your own views",
      available: capabilities.ownerViews,
      detail: capabilities.ownerViews
        ? "You can open a live view of an approved app."
        : "Opening your own live view of an app is not available on this computer.",
    },
  ];
}

/**
 * The block's state as one of four tones: the agent at work (ember, the
 * agent's own colour), ready, waiting on the person, or nothing to do here.
 */
export type ComputerUseTone = "live" | "ready" | "attention" | "idle";

export function computerUseTone(view: ComputerUseView): ComputerUseTone {
  switch (view.state.kind) {
    case "ready":
      return view.sessions.length > 0 ? "live" : "ready";
    case "permission-required":
      return "attention";
    case "offline":
    case "unavailable":
      return "idle";
  }
}

/**
 * A Mac that has just been set up has nothing in it yet, so the policy is
 * asked as the question it answers rather than shown as a setting.
 */
export function computerUseFirstRun(view: ComputerUseView): boolean {
  return (
    view.state.kind === "ready" &&
    view.appApproval === "ask" &&
    view.apps.length === 0 &&
    view.pending.length === 0 &&
    view.sessions.length === 0
  );
}

/**
 * Taking an app back, in the words of the Mac's policy: under Ask for each app
 * the approval is removed and a task can ask again; under automatic a removed
 * app would come straight back, so it is blocked. Either acts on the first tap.
 */
export function computerUseTakeBack(input: {
  readonly appApproval: ComputerUseAppApproval;
  readonly appName: string;
  readonly machineName: string;
}): { readonly busyLabel: string; readonly consequence: string; readonly label: string } {
  return input.appApproval === "automatic"
    ? {
        busyLabel: "Blocking…",
        consequence: `Agents can no longer use ${input.appName} on ${input.machineName}, and automatic approval will not bring it back.`,
        label: "Block",
      }
    : {
        busyLabel: "Removing…",
        consequence: `Agents can no longer use ${input.appName} on ${input.machineName}. A task can ask for it again.`,
        label: "Remove",
      };
}

/**
 * A pending approval's one control. A task's request is the agent asking, so
 * the owner declines it, as on the thread's card; one the owner started is
 * cancelled.
 */
export function computerUsePendingAction(pending: Pick<ComputerUsePendingApp, "request">): {
  readonly busyLabel: string;
  readonly label: string;
} {
  return pending.request.threadId
    ? { busyLabel: "Declining…", label: agentAskAnswers.notNow }
    : { busyLabel: "Cancelling…", label: "Cancel" };
}

/** The line under App approvals while automatic is on. */
export function computerUseAutomaticFootnote(view: ComputerUseView): string {
  return view.apps.some((row) => !row.blocked)
    ? `${computerUseAutomaticNote} Block one to keep agents out of it.`
    : computerUseAutomaticNote;
}

/**
 * One Mac's computer use in a list of Macs, before its page is open: the state
 * when something is in the way, what is live, and otherwise the policy, which
 * is the one thing that can be changed from away.
 */
export function computerUseMachineLine(machine: MachineSummary, hostConnected: boolean): string {
  if (!hostConnected) return "Status unavailable";
  if (machine.phoneDisplay) return phoneUseMachineLine(machine);
  const state = computerUseState(machine);
  switch (state.kind) {
    case "offline":
      return "Offline";
    case "unavailable":
      if (machine.computerUse?.macSession === "locked") return "Locked";
      if (machine.computerUse?.macSession === "inactive") return "Inactive";
      if (machine.computerUse?.macSession === "unknown") return "Connecting…";
      return "Not set up";
    case "permission-required":
      // A Windows or Linux computer needs a setting of its own desktop, never a macOS grant.
      return computerUseOnDesktop(machine) ? "Needs permissions" : "Needs macOS permissions";
    case "ready": {
      const sessions = machine.computerUse?.sessions ?? [];
      if (sessions.length === 0) {
        return computerUseAppApprovalLabel[machine.computerUse?.appApproval ?? "ask"];
      }
      // Every app a session holds, on any OS: a Windows or Linux one rides in `desktopApps`.
      const held = new Map(
        sessions
          .flatMap((session) => computerUseSessionApps(session))
          .map((app) => [computerUseSessionAppKey(app), app] as const),
      );
      return `Using ${computerUseAppsPhrase([...held.values()])} now`;
    }
  }
}

/** Whether this computer's computer use is a Windows or Linux desktop's rather than a Mac's. */
function computerUseOnDesktop(machine: MachineSummary): boolean {
  if (machine.computerUse?.desktop) return true;
  const platform = machine.device?.platform;
  return platform === "windows" || platform === "linux";
}

/* ------------------------------------------------------------------------- *
 * A phone display
 * ------------------------------------------------------------------------- */

/**
 * The phone's computer app: the `display` one, which names no app because a
 * session holds the phone's entire screen.
 */
export function phoneUseDefinition(
  definitions: readonly IntegrationDefinitionSummaryView[],
  definitionId?: string,
): IntegrationDefinitionSummaryView | null {
  return (
    definitions.find(
      (definition) =>
        isPhoneDisplayDefinitionId(definition.id) &&
        (definitionId === undefined || definition.id === definitionId),
    ) ?? null
  );
}

/**
 * Where a phone stands. A phone has no helper to install and no grants to
 * give from afar: it is there or not, paused or not, and on Android only its
 * own accessibility setting can be missing.
 */
export type PhoneUseState =
  | { readonly kind: "needs-update"; readonly detail?: string }
  | { readonly kind: "offline" }
  | { readonly detail: string; readonly kind: "unavailable" }
  | { readonly detail: string; readonly kind: "permission-required" }
  | { readonly kind: "ready" };

export interface PhoneUseView {
  readonly driver?: PhoneDisplayView["driver"];
  readonly reason?: DeviceCapabilityReason | null;
  readonly setup?: PhoneDisplayView["setup"];
  readonly navigationButtons?: PhoneDisplayView["navigationButtons"];
  readonly actions?: PhoneDisplayView["actions"];
  readonly wake?: boolean;
  readonly lock?: boolean | null;
  readonly canView?: boolean;
  readonly canInput?: boolean;
  /** What agents may do on the phone; null when its owner turned access off. */
  readonly access: IntegrationAccess | null;
  readonly connectionId: string | null;
  readonly definition: IntegrationDefinitionSummaryView;
  /** The one task holding the phone's screen now. */
  readonly session: ComputerUseSessionSummary | null;
  readonly state: PhoneUseState;
}

/**
 * The Host-selected phone display and its current driver, access and hold.
 */
export function phoneUseView(input: {
  /** False when this client cannot confirm activity with its Host. */
  readonly hostConnected: boolean;
  readonly connections: readonly ClientComputerConnection[];
  readonly definitions: readonly IntegrationDefinitionSummaryView[];
  readonly machine: MachineSummary;
}):
  | (PhoneUseView &
      PhoneDisplayView & {
        readonly reason: DeviceCapabilityReason | null;
        readonly canView: boolean;
        readonly canInput: boolean;
      })
  | null {
  const { machine } = input;
  const projection = machine;
  const display = projection.phoneDisplay;
  if (
    !display ||
    !isPhoneDisplayDefinitionId(display.definitionId) ||
    !["phone", "agent-phone"].includes(projection.kind ?? "unknown")
  )
    return null;
  const definition = phoneUseDefinition(input.definitions, display.definitionId);
  if (!definition) return null;
  // A blocked connection grants nothing.
  const connection =
    input.connections.find(
      ({ computer, definitionId, status }) =>
        status !== "revoked" &&
        definitionId === definition.id &&
        computerTargetId(computer) === machine.id &&
        computer?.blockedAt === null,
    ) ?? null;
  const report = machine.computerUse ?? null;
  // A disconnected phone cannot have a confirmed live session.
  const session =
    input.hostConnected && display.control.state === "ready"
      ? (report?.sessions.find(({ display }) => display) ?? null)
      : null;
  return {
    ...display,
    reason: display.control.reason,
    canView: input.hostConnected && display.view.state === "ready",
    canInput:
      input.hostConnected &&
      display.input.state === "ready" &&
      connection?.computer?.access === "read-write",
    access: connection?.computer?.access ?? null,
    connectionId: connection?.id ?? null,
    definition,
    session,
    state: phoneUseState(machine),
  };
}

export function phoneUseState(machine: MachineSummary): PhoneUseState {
  const display = machine.phoneDisplay;
  if (!display) return { kind: "unavailable", detail: "Screen control is not available." };
  const android = display.setup.location === "android-usb";
  const reason = display.control.reason;
  if (reason?.kind === "driver-update-required") {
    if (android && (machine.status === "updating" || machine.status === "update-pending"))
      return {
        kind: "unavailable",
        detail:
          machine.detail ??
          (machine.status === "updating"
            ? `Updating Opensteer on ${machine.name}…`
            : `Tap Update on ${machine.name}.`),
      };
    return {
      kind: "needs-update",
      ...(machine.detail
        ? { detail: machine.detail }
        : !android
          ? { detail: deviceReasonLabel(reason) }
          : {}),
    };
  }
  if (display.control.state === "ready") return { kind: "ready" };
  if (
    (reason?.kind === "driver-offline" ||
      reason?.kind === "driver-asleep" ||
      reason?.kind === "driver-stopped") &&
    display.driver?.role !== "screen"
  )
    return { kind: "offline" };
  if (reason?.kind === "permission-required")
    return {
      kind: "permission-required",
      detail:
        machine.computerUse?.detail ??
        (android ? androidAccessibilityStep : deviceReasonLabel(reason)),
    };
  if (reason?.kind === "unreported")
    return { kind: "unavailable", detail: "Waiting for the phone to report." };
  return {
    kind: "unavailable",
    detail: machine.computerUse?.detail ?? (reason ? deviceReasonLabel(reason) : "Unavailable"),
  };
}

/** The phone's status line, under its block's title. */
export function phoneUseStatusLine(view: PhoneUseView, phoneName: string): string {
  switch (view.state.kind) {
    case "needs-update":
      return view.state.detail ?? `Update Opensteer on ${phoneName}.`;
    case "offline":
      return `${phoneName} is offline.`;
    case "unavailable":
    case "permission-required":
      return view.state.detail;
    case "ready":
      if (view.session !== null) return "In use now.";
      if (view.access === null) return "Access is off.";
      return view.access === "read-write" ? "Agents can see and control it." : "Agents can see it.";
  }
}

export function phoneUseTone(view: PhoneUseView): ComputerUseTone {
  switch (view.state.kind) {
    case "needs-update":
      return "attention";
    case "ready":
      if (view.session !== null) return "live";
      return view.access === null ? "idle" : "ready";
    case "permission-required":
      return "attention";
    case "offline":
    case "unavailable":
      return "idle";
  }
}

/**
 * How a phone joins, said wherever a phone is the computer still missing: it
 * is set up over USB from a computer, never from itself.
 */
export function addPhoneSteps(phone: string): string {
  return `Plug ${phone} into a computer, open Opensteer there, and in Devices choose Add a device › Phone › Set up screen control by cable.`;
}

/** No phone in this deployment can be used by agents yet. */
export const phoneUseNoPhone = {
  action: "Go to Devices",
  detail: addPhoneSteps("an Android phone with Android 11 or later"),
  title: "No phone is set up yet.",
} as const;

/** The phone in one sentence, for its page. */
export const phoneUseIntroduction =
  "Agents see and operate this phone’s whole screen, one task at a time. You control their access here.";

/** One phone's line in a list of computers. */
function phoneUseMachineLine(machine: MachineSummary): string {
  const state = phoneUseState(machine);
  switch (state.kind) {
    case "needs-update":
      return state.detail ?? `Update Opensteer on ${machine.name}.`;
    case "offline":
      return "Offline";
    case "unavailable":
      return state.detail;
    case "permission-required":
      return "Needs Accessibility";
    case "ready":
      return machine.computerUse?.sessions.some(({ display }) => display) ? "In use now" : "Ready";
  }
}

/**
 * Where a `computer.app.access` Request is answered. Mac approval happens on
 * that Mac; phone access is an owner command available from any client.
 */
export function computerAppAccessApproval(input: {
  readonly definitionId: "android-phone" | "iphone-screen" | "macos-app";
  readonly machines: readonly Pick<MachineSummary, "id" | "name">[];
  readonly onThatMac: boolean;
  readonly deviceId: string;
}): { readonly approveOn: string; readonly detail: string } {
  const name = input.machines.find(({ id }) => id === input.deviceId)?.name;
  if (isPhoneDisplayDefinitionId(input.definitionId)) {
    const where = name ?? "that phone";
    return {
      approveOn: "Allow on this device",
      detail: `You can give agents access to ${where} here.`,
    };
  }
  const where = input.onThatMac ? "this Mac" : (name ?? "that Mac");
  return {
    approveOn: "Allow on this device",
    detail: `You can give agents access to ${where} here.`,
  };
}

/** What a Mac's computer use block reads beyond the machine the snapshot carries. */
export interface ComputerUseData {
  readonly connections: readonly ClientComputerConnection[];
  readonly definitions: readonly IntegrationDefinitionSummaryView[];
  readonly setupRequests: readonly ClientComputerSetupRequest[];
}

export async function loadComputerUseData(
  hostClient: Pick<HostClient, "rpc">,
): Promise<ComputerUseData> {
  const [dashboard, platform, setup] = await Promise.all([
    hostClient.rpc["integrations.get"]({}).then(unwrapRpcResult),
    hostClient.rpc["integration.platform.get"]({}).then(unwrapRpcResult),
    hostClient.rpc["integration.computer.setup.list"]({}).then(unwrapRpcResult),
  ]);
  return {
    connections: dashboard.connections,
    definitions: platform.catalog.map(({ definition }) => definition),
    setupRequests: setup.requests,
  };
}

/**
 * Turning automatic approval off only narrows what agents may do, so the owner
 * can do it from anywhere and nothing asks the Mac. The policy is part of the
 * Mac's summary, so the snapshot is refreshed to show it.
 */
export async function askForEachComputerUseApp(
  hostClient: Pick<HostClient, "dispatch" | "refresh">,
  runnerId: string,
): Promise<void> {
  const result = await hostClient.dispatch({
    idempotencyKey: mutationIdempotencyKey(`computer-use:policy:${runnerId}`),
    input: { appApproval: "ask", runnerId },
    type: "integration.computer.policy.set",
  });
  if (result.type !== "integration.computer.policy.set") {
    throw new Error("App approvals did not change.");
  }
  await hostClient.refresh();
}

/** Remove under Ask for each app, Block under automatic; see `computerUseTakeBack`. */
export async function takeBackComputerUseApp(
  hostClient: Pick<HostClient, "dispatch">,
  input: { readonly appApproval: ComputerUseAppApproval; readonly connectionId: string },
): Promise<void> {
  const { connectionId } = input;
  const result =
    input.appApproval === "automatic"
      ? await hostClient.dispatch({
          connectionId,
          idempotencyKey: mutationIdempotencyKey(`computer-use:block:${connectionId}`),
          type: "integration.computer.app.block",
        })
      : await hostClient.dispatch({
          connectionId,
          idempotencyKey: mutationIdempotencyKey(`computer-use:remove:${connectionId}`),
          type: "integration.disconnect",
        });
  if (
    result.type !== "integration.computer.app.block" &&
    result.type !== "integration.disconnect"
  ) {
    throw new Error("The app was not changed.");
  }
}

/** Declines a task's pending app, or cancels one the owner started. */
export async function cancelComputerUseSetup(
  hostClient: Pick<HostClient, "dispatch">,
  requestId: string,
): Promise<void> {
  await hostClient.dispatch({
    idempotencyKey: mutationIdempotencyKey(`computer-use:cancel:${requestId}`),
    requestId,
    type: "integration.computer.setup.cancel",
  });
}

export async function stopComputerUseSession(
  hostClient: Pick<HostClient, "dispatch">,
  sessionId: ComputerUseSessionSummary["sessionId"],
): Promise<void> {
  // The person's command, through the one door (AD10).
  await hostClient.dispatch({
    idempotencyKey: mutationIdempotencyKey(`computer-use:stop:${sessionId}`),
    sessionId,
    type: "integration.computer.session.stop",
  });
}

/** One owner-visible computer session that can show a live picture. */
export interface WatchableComputerSession {
  readonly machine: MachineSummary;
  readonly session: ComputerUseSessionSummary;
}

/**
 * A task's or a connected agent's computer use that can be watched now, newest first: a session
 * naming this owner is its work in progress (the Host ends a Run's sessions when the Run ends).
 */
export function ownerComputerSessions(input: {
  readonly hostConnected: boolean;
  readonly machines: readonly MachineSummary[];
  readonly owner: WorkOwner | null;
}): WatchableComputerSession[] {
  const { owner } = input;
  if (!input.hostConnected || owner === null) return [];
  return input.machines
    .filter(canWatchComputer)
    .flatMap((machine) =>
      (machine.computerUse?.sessions ?? [])
        .filter((session) => sameOwner(session.owner, owner))
        .map((session) => ({ machine, session })),
    )
    .sort((left, right) => right.session.openedAt.localeCompare(left.session.openedAt));
}

/**
 * A live turn at work on one of the reader's computers, and the session its Stop
 * ends. The turn's status line says it — what the agent is doing, then where —
 * in place of "Working", so it is read where the reply is being written and
 * never beside the composer, whose Stop ends the whole reply.
 *
 * It needs the session as well as the step. The Host shows a Mac's sessions
 * to its owner alone, who is the one the agent acts for there and the only
 * one who can stop it; everyone else reads the turn's ordinary status. And a
 * session that has ended — stopped, swept, its Mac gone — takes the line with
 * it at once, while the step that last happened there still stands in the
 * transcript.
 */
interface ComputerUseNowBase {
  /** What the agent is doing there now: `Typing in Notes`, `Using Notes`. */
  readonly action: string;
  /** Where, and what else it holds there: `On Mac mini · also using Calendar`. */
  readonly place: string;
  readonly machine: MachineSummary;
  readonly session: ComputerUseSessionSummary;
}

export type ComputerUseNow = ComputerUseNowBase &
  ({ readonly kind: "app"; readonly app: string } | { readonly kind: "phone" });

export function computerUseNow(
  turn: Turn,
  machines: readonly MachineSummary[],
): ComputerUseNow | null {
  const at = turnComputer(turn);
  if (at === null) return null;
  const machine = machines.find(({ id }) => id === at.runnerId);
  // An offline computer's last report is not a session anybody can see or stop.
  const session =
    machine?.status === "online"
      ? machine.computerUse?.sessions.find(({ runId }) => runId === turn.runId)
      : undefined;
  if (!machine || !session) return null;
  if (at.kind === "phone") {
    return {
      action: at.action,
      kind: "phone",
      machine,
      place: `On ${machine.name}`,
      session,
    };
  }
  const currentKeys = new Set([
    at.bundleId,
    computerAppIdentityKey({
      bundleId: at.bundleId,
      displayName: at.app,
      teamId: null,
    }),
  ]);
  const others = computerUseSessionApps(session).filter(
    (app) =>
      !currentKeys.has(computerUseSessionAppKey(app)) &&
      !currentKeys.has(computerAppIdentityKey(app)),
  );
  return {
    action: at.action,
    app: at.app,
    kind: "app",
    machine,
    place: `On ${machine.name}${others.length > 0 ? ` · also using ${computerUseAppsPhrase(others)}` : ""}`,
    session,
  };
}

/**
 * The same, for a Thread's transcript as a whole: its latest turn is the only
 * one that can be live. The jump button asks it while the reader is scrolled
 * away from the line, because that is where the Stop is.
 */
export function threadComputerUseNow(
  groups: readonly TranscriptGroup[],
  machines: readonly MachineSummary[],
): ComputerUseNow | null {
  const latest = groups.findLast((group) => group.kind === "turn");
  return latest?.kind === "turn" ? computerUseNow(latest.turn, machines) : null;
}

/**
 * `Using Notes on Mac mini`: the jump button's words while the line is out of
 * view — the app, not each step, so a floating button holds its size.
 */
export function computerUseNowSummary(now: ComputerUseNow): string {
  return now.kind === "phone"
    ? `Using ${now.machine.name}`
    : `Using ${now.app} on ${now.machine.name}`;
}

/**
 * The line's one control. It ends this Run's use of that Mac and nothing
 * else: the reply carries on without it, which is what sets it apart from
 * the composer's Stop.
 */
export const computerUseStop = { busyLabel: "Stopping…", label: "Stop using Mac" } as const;

/**
 * The Stop's spoken name: its visible words, then which Mac, so a person
 * saying what they see can press it and a listener hears where it acts.
 */
export function computerUseStopLabel(machineName: string): string {
  return `${computerUseStop.label}, ${machineName}`;
}

export function phoneUseCardTitle(view: Pick<PhoneUseView, "driver">): string {
  return view.driver?.role === "screen"
    ? `Screen control through ${view.driver.runnerName}`
    : "Screen control";
}

export function phoneUseSetupLocation(setup: PhoneDisplayView["setup"]): {
  readonly label: string;
  readonly detail: string;
  readonly driverRunnerId: string | null;
} {
  switch (setup.location) {
    case "driver-mac":
      return {
        label: `Set up on ${setup.driverRunnerName}`,
        detail: `Open Opensteer on ${setup.driverRunnerName}, the Mac connected to this iPhone.`,
        driverRunnerId: setup.driverRunnerId,
      };
    case "android-usb":
      return { label: "Set up over USB", detail: addPhoneSteps("the phone"), driverRunnerId: null };
    case "this-device":
      return {
        label: "Set up on this device",
        detail: "Open Opensteer on this device to finish setup.",
        driverRunnerId: null,
      };
  }
}

/**
 * Sets what agents may do with a phone's screen in one choice; "none" withdraws its approval.
 * Allowing it turns the phone's apps on with it. A Home that serves phones whole does that in the
 * same write, so only an older Home is asked for it first.
 */
export async function setPhoneScreenAccess(
  client: Pick<HostClient, "dispatch" | "refresh" | "getSnapshot" | "updateMachineAccess">,
  machine: MachineSummary,
  connectionId: string | null,
  choice: PhoneScreenChoice,
): Promise<void> {
  if (choice === "none") {
    if (connectionId === null) return;
    const result = await client.dispatch({
      connectionId,
      idempotencyKey: mutationIdempotencyKey(`phone-access:${machine.id}`),
      type: "integration.disconnect",
    });
    if (result.type !== "integration.disconnect") throw new Error("Access didn’t change.");
    await client.refresh();
    return;
  }
  if (
    client.getSnapshot().unifiedPhonesAvailable !== true &&
    machine.access &&
    !deviceAllowed(machine.access.policy).apps
  ) {
    const result = await client.updateMachineAccess({
      deviceId: machine.id,
      expectedRevision: machine.access.revision,
      policy: withDeviceSwitch(machine.access.policy, "apps", true),
    });
    if (result.outcome === "conflict") {
      await client.refresh({ resources: ["machine"] });
      throw new Error("This changed on another device. Choose again.");
    }
  }
  await setPhoneUseAccess(client, machine, choice);
}

/** Whole-display approval belongs to the phone Device, independently of its driver. */
export async function setPhoneUseAccess(
  client: Pick<HostClient, "dispatch" | "refresh" | "getSnapshot">,
  machine: MachineSummary,
  access: IntegrationAccess,
): Promise<void> {
  const display = machine.phoneDisplay;
  if (!display) throw new Error("This device has no phone display.");
  await setPhoneDisplayAccess(client, {
    deviceId: machine.id,
    definitionId: display.definitionId,
    access,
  });
}

export async function setPhoneDisplayAccess(
  client: Pick<HostClient, "dispatch" | "refresh" | "getSnapshot">,
  input: {
    readonly deviceId: string;
    readonly definitionId: "android-phone" | "iphone-screen";
    readonly access: IntegrationAccess;
  },
): Promise<void> {
  const result = await client.dispatch({
    type: "integration.computer.setup.set",
    idempotencyKey: mutationIdempotencyKey("phone-access"),
    input: {
      kind: "app",
      deviceId: input.deviceId,
      definitionId: input.definitionId,
      app: null,
      access: input.access,
    },
  });
  if (result.type !== "integration.computer.setup.set")
    throw new Error("Phone access was not set.");
  await client.refresh();
}
