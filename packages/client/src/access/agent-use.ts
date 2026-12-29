import type { AgentGrant, ThreadAccessMode } from "@opensteer/core";
import {
  sharesMayReachBrowserProfiles,
  type AccessDeviceView,
  type AccessView,
  type MachineSummary,
} from "@opensteer/protocol";
import { signInWarningBeforeAgreement } from "./agent-sign-in-warning.js";
import { tasksWithOtherAgents } from "./copy.js";
import { deviceKind } from "./devices.js";
import { appRow } from "./computer-use.js";
import { browserBlocked } from "./available-access.js";
import type { agentAccessView, AgentThingRow } from "./agents.js";
import { draftHas, type AgentGrantDraft, type GrantNames } from "../host/connected-agent-view.js";
import { noComputerCanBrowse } from "../host/browser-profile-settings.js";
import type { BrowserOptions } from "../host/connected-agent-options.js";
import type { ConnectedAgentRosterLine } from "../host/connected-agent-roster.js";
import { machineSelfRunnerId } from "../host/device-projection.js";
import { named, type SentencePart } from "../host/sentence-parts.js";
import { agentWords } from "../host/connected-agents-copy.js";
import { agentAccessLine } from "../host/agent-view.js";

export { signInWarningBeforeAgreement };

type Page = ReturnType<typeof agentAccessView>;
type Device = Page["devices"][number];
export type UseAppearance = "consent" | "connected";

export const signInsWarning = "It can use and copy every sign-in in this browser.";

/** The summary also describes commands that would require approval. */
function offersCommands(device: AccessDeviceView) {
  return (
    device.access !== "none" && (device.files?.rule === "allow" || device.files?.rule === "ask")
  );
}

function everythingOn(device: AccessDeviceView) {
  const conditional = !device.main && device.files?.rule === "ask";
  return "everything on this " + deviceKind(device.platform) + (conditional ? " if approved" : "");
}

export function filesTitle(device: AccessDeviceView) {
  return device.main || offersCommands(device)
    ? "Files and commands · " + everythingOn(device)
    : device.files?.rule === "selected"
      ? "Selected folders"
      : "Files and commands";
}

/** A shell reaches local browsers even when no Opensteer profile is listed.
 * On the main computer this row represents Tasks, never a direct shell grant. */
export function agentFilesDetail(device: AccessDeviceView) {
  if (device.main) return agentUseWords.tasksWithBrowsers;
  if (offersCommands(device)) return agentUseWords.filesWithBrowsers;
  if (device.access === "none" || device.files?.rule !== "selected") return "Blocked in Devices.";
  return sharesMayReachBrowserProfiles(device.files.folders)
    ? agentUseWords.foldersWithBrowsers
    : "Selected folders only. Commands are off.";
}

/** On the Home only tasks reach its shell. Another computer also needs a files grant. */
function grantedFiles(device: AccessDeviceView, grant: AgentGrant | AgentGrantDraft) {
  if (device.main) return grant.scope === "everything" || grant.tasks;
  return (
    device.access !== "none" &&
    (grant.scope === "everything" ||
      !!grant.files?.includes(device.deviceId) ||
      grant.resources.some((r) => r.kind === "device" && r.deviceId === device.deviceId))
  );
}

/** The current reach of the grant, before anyone approves an Ask rule. */
function browserFileAccess(device: AccessDeviceView, grant: AgentGrant | AgentGrantDraft) {
  if (!grantedFiles(device, grant)) return null;
  if (device.main || device.files?.rule === "allow") return "commands";
  return device.files?.rule === "selected" && sharesMayReachBrowserProfiles(device.files.folders)
    ? "folders"
    : null;
}

/** Separation limits the browser tools. Files and commands still reach a
 * dedicated browser's local data. For existing profiles use the Home's answer. */
function coversNewBrowser(device: AccessDeviceView, grant: AgentGrant, separate: boolean) {
  return (
    browserFileAccess(device, grant) !== null ||
    (!separate &&
      (grant.scope === "everything" ||
        grant.resources.some((r) => r.kind === "device" && r.deviceId === device.deviceId)))
  );
}

export function browserSharing(
  view: AccessView,
  agents: readonly ConnectedAgentRosterLine[] | null,
  connectionId: string | undefined,
  target: { profileId: string } | { deviceId: string | null },
) {
  if (!view.reach || !agents) return null;
  const separate = !!view.reach.separateAgentBrowsers;
  const device = "deviceId" in target && view.devices.find((d) => d.deviceId === target.deviceId);
  const reach =
    "profileId" in target
      ? view.reach.browsers.find((p) => p.profileId === target.profileId)
      : view.reach.devices.find((d) => d.deviceId === target.deviceId);
  const others = agents.filter(
    (line) =>
      line.connectionId !== connectionId &&
      line.state !== "stopped" &&
      reach?.agents.some((a) => a.connectionId === line.connectionId) &&
      ("profileId" in target ||
        (device && coversNewBrowser(device, line.connection.grant, separate))),
  );
  if (!others.length) return null;

  const parts: SentencePart[] = [" "];
  others.forEach((line, i) => {
    if (i) parts.push(i === others.length - 1 ? " and " : ", ");
    parts.push(named(line.name));
    if (line.distinction) parts.push(" (" + line.distinction + ")");
  });
  return [...parts, " can use it too."];
}

const browsers =
  /(?:\b(?:chrome|chromium|safari|firefox|edge|brave|opera|arc|vivaldi|duckduckgo|orion|zen|dia)|browser)\b/iu;

export function isBrowserApp(name: string) {
  return browsers.test(name);
}

// The saved names are exceptions, not an inventory of installed apps. On a
// shared-input computer the Home asks before using any app not named here.
function allowsAllApps(device: AccessDeviceView) {
  return device.apps?.rule === "allow" && device.apps.canAllowAll;
}

function allowedAppNames(device: AccessDeviceView) {
  return (
    device.apps?.set
      .filter(({ app }) => appRow(device, app).decision === "allow")
      .map(({ app }) => app.displayName) ?? []
  );
}

function appsDescription(device: AccessDeviceView, names: string[]): SentencePart[] {
  const apps = device.apps;
  if (!apps) return ["App control unavailable."];
  if (apps.rule === "refuse") return ["Apps blocked in Devices."];
  const rank = (name: string) => (name === "Notes" ? 0 : isBrowserApp(name) ? 1 : 2);
  names.sort((a, b) => rank(a) - rank(b));
  const shown = names.slice(0, 3);
  const anyBrowser =
    (allowsAllApps(device) && !names.some(isBrowserApp)) || names.slice(3).some(isBrowserApp);

  const parts: SentencePart[] = ["Use all allowed apps as you"];
  if (shown.length || anyBrowser) parts.push(", including ");
  shown.forEach((name, i) => {
    if (i) parts.push(i === shown.length - 1 && !anyBrowser ? " and " : ", ");
    parts.push(named(name));
  });
  if (anyBrowser) parts.push(shown.length ? " and browser apps" : "browser apps");
  return [...parts, "."];
}

export function agentDeviceDetail(device: Device): readonly SentencePart[] {
  const d = device.access;
  if (d.access === "none") return ["Blocked in Devices."];
  if (d.features.length)
    return [
      d.features.some((f) => f.kind === "screen" && f.decision !== "refuse")
        ? "It can see and tap the whole screen as you and use allowed phone data."
        : "It can use the phone features you allow.",
    ];
  const names = allowedAppNames(d);
  const browserWarning = allowsAllApps(d) || names.some(isBrowserApp);
  if (device.whole.on)
    return [
      `Whole computer, including allowed apps, plugins and ${device.wholeBrowsers}.`,
      ...(browserWarning ? [" ", agentUseWords.browserApps] : []),
    ];
  return [
    ...appsDescription(d, names),
    ...(d.apps && d.apps.rule !== "refuse" && device.computerUse?.on && browserWarning
      ? [" ", agentUseWords.browserApps]
      : []),
  ];
}

function deviceSwitch(device: Device): AgentThingRow | null {
  if (device.whole.on || device.access.features.length) return device.whole;
  const apps = device.computerUse;
  if (
    apps &&
    !apps.on &&
    (device.access.access === "none" || device.access.apps?.rule === "refuse")
  )
    return { ...apps, disabled: true };
  return apps;
}

/** What its own browser may do, said in that browser's row and nowhere else. */
const ownBrowserWork = {
  "consent.browser.own": "It can work there without asking, sending and buying included.",
  "consent.browser.may": "It might work there without asking, sending and buying included.",
};

export function browserWarning(page: Page, runner: string | null) {
  const consent = page.browserConsent(runner);
  return (
    "Starts signed out. " + (consent ? ownBrowserWork[consent] : "Sign in only to what it needs.")
  );
}

/** The Home grants the browser exception only for direct use. Tasks have their own review. */
export function agentReview(
  mode: ThreadAccessMode,
  draft: AgentGrantDraft,
  own: "consent.browser.own" | "consent.browser.may" | undefined,
  view: AccessView,
) {
  const all = draft.scope === "everything";
  const tasks = all || draft.tasks;
  const direct = all || !!draft.newProfile || !!draft.resources.length || !!draft.files?.length;
  const supported = !!view.reach?.localBrowserConsent;
  if (!tasks && !draft.newProfile) {
    if (!direct) return "Nothing is selected, so it can’t make changes.";
    if (
      !draft.resources.length &&
      !view.devices.some(
        (d) => !d.main && grantedFiles(d, draft) && d.files && d.files.rule !== "refuse",
      )
    )
      return "File access is blocked in Devices.";
    if (
      !draft.files?.length &&
      draft.resources.every(
        (r) => (r.kind === "plugin" || r.kind === "device-thing") && r.access === "read",
      )
    )
      return draft.resources.some((r) => r.kind === "plugin")
        ? "It can only look things up, without asking. For plugins, Opensteer relies on what the plugin marks as read-only."
        : "It can only read, without asking.";
  }
  if (mode === "full-access") {
    const actor = tasks ? (direct ? "It and its tasks" : "Its tasks") : "It";
    const limit = supported
      ? "one of your rules says to ask"
      : "your rules or your company say to ask";
    return `${actor} can change, send and buy without asking you, unless ${limit}.`;
  }
  const rule = "It asks before it changes anything of yours, or sends or buys anything.";
  const start = "It can start tasks without asking";
  const sentences = [];
  if (all && mode !== "approval-required") {
    sentences.push(
      "It can start, message, change or stop your tasks and manage automations, tabs and browser sessions without asking.",
      "It asks before other changes, sending or buying.",
    );
  } else sentences.push(rule);
  if (tasks) {
    if (mode === "approval-required") sentences.push(start + "; they ask before changes too.");
    else if (!all) sentences.push(start + ".");
  }
  if (tasks && mode !== "approval-required")
    sentences.push(
      !supported
        ? "Its tasks may need approval depending on company rules."
        : mode === "auto"
          ? "Its tasks can make changes without asking when their safety check allows."
          : "Its tasks can edit files in their own folder without asking.",
    );
  if (own)
    sentences.push(
      own === "consent.browser.own"
        ? "In its own browser it doesn’t ask."
        : "In its own browser it might go ahead without asking.",
    );
  return sentences.join(" ");
}

const tasksWithBrowsers = `Tasks can change files, run commands and use every browser here with its sign-ins. ${tasksWithOtherAgents}`;

export const agentUseWords = {
  keptFromAgents: "Kept from agents until you give it to one.",
  agents: "Agents",
  emptyConsent:
    "It can’t use anything yet. Switch something on here, or later in Settings → Agents.",
  browserRefused:
    "There’s no room for another browser any more. Press Allow again to connect without a browser of its own.",
  emptyConnected: "It can’t use anything yet. Switch something on here.",
  disconnect: "You can disconnect it any time in Settings → Agents.",
  activity: "What it did",
  moreAccess: "Apps, files, plugins and tasks",
  connectionDetails: "Connection details",
  another: "Another agent",
  anotherDetail: "Grok or any other agent that can add a server address",
  wantsIn: "An agent wants in.",
  unverified: "Opensteer couldn’t verify this name. Only allow this if you started it yourself.",
  unmatched:
    "Opensteer couldn’t match this request to one you started. Only allow this if you started it yourself.",
  started: "Only allow this if you started it yourself.",
  compareCode: "If another tab shows a code, check that it matches.",
  dropped: "Some choices are no longer available. Check what’s left.",
  keepOn: "Keep the browser on",
  more: "More",
  less: "Show less",
  mainFiles: "Files and commands · everything on the main computer",
  settings: "It and the tasks it starts can change your settings.",
  askSettings: "It asks you before it changes your settings.",
  otherAgent: "Any other agent",
  everyBrowser: "It can use and copy every sign-in in every browser you allow.",
  included: "Included with this computer.",
  tasksWithBrowsers,
  filesWithBrowsers:
    "It can change files, run commands and use every browser here with its sign-ins.",
  foldersWithBrowsers: "Commands are off. These folders may contain browser data and sign-ins.",
  includedBrowser: "Included with files and commands",
  includedFolders: "Included with the folders you share",
  browserApps: "In browser apps it can use every site you’re signed in to.",
  mayUse: "May use",
  mayResume: "May use when resumed",
  consent: "It may use",
};

export function agentSignInWarning(
  grant: AgentGrant,
  action: Parameters<typeof signInWarningBeforeAgreement>[1],
  machines: readonly MachineSummary[],
) {
  if (!signInWarningBeforeAgreement(grant, action, machines)) return null;
  return grant.scope === "selected" &&
    grant.resources.filter((r) => r.kind === "browser-profile").length === 1 &&
    !grant.resources.some((r) => r.kind === "device")
    ? signInsWarning
    : agentUseWords.everyBrowser;
}

/** The same first words on a file switch and in the agent's short summary. */
export function agentUseLine(
  grant: AgentGrant,
  names: GrantNames,
  view: AccessView | null,
  style: "short" | "full" = "short",
): readonly SentencePart[] {
  const broad =
    view?.devices.filter((d) => (d.main || offersCommands(d)) && grantedFiles(d, grant)) ?? [];
  if (broad.length)
    return broad.flatMap((d, i) => [
      ...(i ? [" · "] : []),
      filesTitle(d),
      ...(!d.main || broad.length > 1 ? [" · ", named(d.name)] : []),
    ]);
  if (grant.scope === "selected" && grant.tasks) return [agentUseWords.mainFiles];
  if (style === "short" && grant.scope === "selected" && !grant.files?.length) {
    const labels: SentencePart[] = [];
    for (const r of grant.resources) {
      const name =
        r.kind === "browser-profile"
          ? names.profiles.find((p) => p.id === r.profileId)?.name
          : r.kind === "device" || r.kind === "device-apps"
            ? names.devices?.find((d) => d.id === r.deviceId)?.name
            : null;
      if (!name) return agentAccessLine(grant, names);
      if (labels.length) labels.push(", ");
      labels.push(named(name));
      if (r.kind === "device-apps") labels.push(" apps");
    }
    if (labels.length && !grant.tasks) return labels;
  }
  return agentAccessLine(grant, names);
}

export function agentNewBrowser(
  page: Page,
  browser: BrowserOptions,
  draft: AgentGrantDraft,
  place: string | null = null,
  consent?: { canChooseProfile: boolean },
) {
  if (!page.newProfile) return null;
  const homes = browser.homes ?? [];
  const full = browser.noRoom;
  const noComputer = browser.homes?.length === 0 && !full;
  const unavailable = noComputer || !!full;
  const runner =
    draft.newProfile?.homeRunnerId ??
    (homes.some((home) => home.runnerId === place) ? place : browser.defaultHome);
  const home = homes.find((item) => item.runnerId === runner);
  const location: SentencePart[] = [];
  const noRoomOn = "No room for another browser on ";
  let detail: string;
  if (full) {
    location.push(noRoomOn, named(full.computer));
    if (consent) {
      location.push(". ");
      detail = consent.canChooseProfile
        ? "The agent can still connect, or use a browser you choose below."
        : "The agent can still connect without one.";
    } else detail = " right now.";
  } else if (noComputer)
    detail = consent
      ? `${noComputerCanBrowse} The agent can still connect without a browser.`
      : noComputerCanBrowse;
  else {
    if (!draft.newProfile && browser.refusedComputer)
      location.push(noRoomOn, named(browser.refusedComputer), " right now. ");
    if (!home) location.push("Opensteer chooses the computer. ");
    else if (homes.length === 1) location.push("On ", named(home.name), ". ");
    detail = browserWarning(page, runner);
  }
  return {
    key: "new",
    title: agentWords("consent.browser.newProfile"),
    detail,
    noComputer,
    location,
    runner,
    home,
    homes,
    link: null,
    on: !unavailable && !!draft.newProfile,
    disabled: !!unavailable,
    set: (on: boolean) => ({
      ...draft,
      newProfile: on && !unavailable ? page.newBrowser(runner) : null,
    }),
    setHome: (homeRunnerId: string) =>
      draft.newProfile && homes.some((h) => h.runnerId === homeRunnerId)
        ? { ...draft, newProfile: page.newBrowser(homeRunnerId) }
        : draft,
  };
}

export function agentUseRows({
  page,
  view,
  draft,
  browser,
  machines,
  appearance,
  cloudProfiles,
  place,
}: {
  page: Page;
  view: AccessView;
  draft: AgentGrantDraft;
  browser: BrowserOptions;
  machines: readonly MachineSummary[];
  appearance: UseAppearance;
  cloudProfiles?: ReadonlySet<string>;
  place?: string | null;
}) {
  const fileAccess = new Map(view.devices.map((d) => [d.deviceId, browserFileAccess(d, draft)]));
  const profiles = browser.profiles.map((profile, i) => {
    const machine = machines.find(
      (m) => profile.homeRunnerId && machineSelfRunnerId(m) === profile.homeRunnerId,
    );
    const device = view.devices.find((d) => d.deviceId === machine?.id);
    const direct = draft.scope === "selected" && draftHas(draft, profile.resource);
    const rule = page.profiles[i];
    const files =
      device && !profile.keptFromAgents && !cloudProfiles?.has(profile.id)
        ? fileAccess.get(device.deviceId)
        : null;
    const everything =
      draft.scope === "everything" && page.includesBrowser(profile.madeFor, profile.keptFromAgents);
    const covered = !!files || everything || !!rule?.disabled;
    const includedWithFiles = !!files && appearance === "connected";
    const blocked = browserBlocked(machine, view);
    const on = covered || !!rule?.on;
    function description() {
      const kept = profile.keptFromAgents ? agentUseWords.keptFromAgents : null;
      if (!on) return kept;
      const included =
        files === "folders" ? agentUseWords.includedFolders : agentUseWords.includedBrowser;
      if (includedWithFiles) return included;
      const parts = kept ? [kept] : [];
      if (files) parts.push(included + ".");
      else if (everything) parts.push("Included with Everything.");
      else if (covered) parts.push(agentUseWords.included);
      else if (blocked) parts.push("Blocked in Devices.");
      if (appearance !== "consent" && (files !== "folders" || direct || rule?.on))
        parts.push(signInsWarning);
      if (page.ownConsent && rule && rule.key === page.ownProfile?.key)
        parts.push(ownBrowserWork[page.ownConsent]);
      return parts.filter(Boolean).join(" ");
    }
    return {
      profile,
      deviceId: device?.deviceId,
      on,
      covered,
      blocked,
      direct,
      includedWithFiles,
      detail: description(),
      rule: rule && { ...rule, on, disabled: covered || (blocked && !direct) },
    };
  });
  const devices = page.devices.map((device) => {
    const d = device.access;
    const children = profiles.filter((p) => p.deviceId === device.deviceId);
    const control = deviceSwitch(device);
    const tasks = page.tasks;
    const fileRow: AgentThingRow | undefined =
      d.main && tasks
        ? { ...tasks, key: "tasks", disabled: false, link: null }
        : device.rows.find((r) => r.key === "files");
    const files = fileRow?.on
      ? {
          ...fileRow,
          title: filesTitle(d),
          detail: agentFilesDetail(d),
        }
      : null;
    const inUse =
      !!files || !!control?.on || device.rows.some((r) => r.on) || children.some((p) => p.on);
    return {
      device,
      control,
      files,
      detail:
        inUse || d.access === "none" || d.features.length || !d.apps || d.apps.rule === "refuse"
          ? agentDeviceDetail(device)
          : ["Use all allowed apps as you."],
      profiles: children,
      keep: d.main || inUse,
    };
  });
  return {
    devices,
    profiles,
    newBrowser: agentNewBrowser(
      page,
      browser,
      draft,
      place,
      appearance === "consent"
        ? { canChooseProfile: profiles.some((p) => p.rule && !p.rule.disabled) }
        : undefined,
    ),
    loose: profiles.filter((p) => !p.deviceId),
  };
}

export function agentConsentWarning(verified: boolean, expected: boolean): string | null {
  if (!verified) return agentUseWords.unverified;
  return expected ? null : agentUseWords.unmatched;
}
