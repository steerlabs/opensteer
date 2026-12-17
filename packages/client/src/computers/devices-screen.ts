import type { CloudComputerView } from "@opensteer/control-plane-protocol";
import type { DeploymentShape, AuthSessionSummary, HostRuntimeHomeKind } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { phoneHasApp, phoneScreenMac, phoneScreenStatus } from "../integrations/phone-screen.js";
import { cloudSuggestionAllowed } from "./cloud-computer.js";
import { cloudWords } from "./cloud-computer-copy.js";
import type { ClientIssue } from "../feedback/client-issue.js";
import {
  computerPresence,
  computerStatus,
  hostsDeployment,
  isServiceMachine,
} from "./computers.js";
import { deviceWords } from "./devices-copy.js";
import {
  deviceCapabilitiesView,
  deviceStoppedLabel,
  devicesView,
  isDeviceAsleep,
  isTemporaryComputer,
} from "./devices.js";

/**
 * What kind of Home this Opensteer lives on. The Home does not send a kind, so it is
 * derived, in this order, from facts the client already holds:
 * - `cloud`: the Account's Cloud Computer view whose `deploymentId` is this Deployment's;
 * - `server`: otherwise, a Home the Host reports as `exposure: "networked"`;
 * - `this-mac`: a loopback Home whose Device is the one this app runs on;
 * - `mac`: any other loopback Home.
 */
export type HomeKind = "this-mac" | "mac" | "server" | "cloud";

export interface HomeKindFact {
  readonly kind: HomeKind;
  /** Which fact decided it, for tests and the report; never shown. */
  readonly from: "account" | "home" | "exposure" | "this-device";
}

/** The Account's Cloud Computer read, as far as this question needs it. */
export interface HomeAccountFacts {
  readonly computers: readonly CloudComputerView[];
}

/**
 * The Homes the Account itself says are Opensteer Cloud Computers: what a list of Homes marks
 * "Cloud Computer". Empty until the Account was read.
 */
export function cloudComputerDeployments(
  account: HomeAccountFacts | null | undefined,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const view of account?.computers ?? []) if (view.deploymentId) ids.add(view.deploymentId);
  return ids;
}

/**
 * What the Opensteer Cloud Computer row in Settings says under its name: on a Cloud Computer
 * it is about the Home already open, and only on a Mac does it offer to keep
 * agents working while the Mac sleeps.
 */
export function cloudComputerEntryDetail(kind: HomeKind): string {
  return cloudWords(cloudEntryDetails[kind]);
}

/** A Mac sleeps; a server and a Cloud Computer don't, so their rows never say it does. */
const cloudEntryDetails = {
  "this-mac": "cloud.entry.detail",
  mac: "cloud.entry.detail",
  server: "cloud.lead",
  cloud: "cloud.entry.here",
} as const satisfies Record<HomeKind, Parameters<typeof cloudWords>[0]>;

export function homeKind(input: {
  readonly exposure: "loopback" | "networked" | undefined;
  /** What the Home's own configuration says it is; absent from older Homes. A Windows or
   * Linux computer is a person's own computer, as a Mac is. */
  readonly homeKind?: HostRuntimeHomeKind | undefined;
  readonly deploymentId: string | null;
  /** The Device this app runs on hosts the Home. */
  readonly hostedHere: boolean;
  /** Null until the Account was read, or when this app has no Account. */
  readonly account: HomeAccountFacts | null;
}): HomeKindFact {
  if (input.deploymentId !== null && input.account !== null) {
    const id = input.deploymentId;
    if (input.account.computers.some((view) => view.deploymentId === id))
      return { kind: "cloud", from: "account" };
  }
  // The Home's own word, when it gave one.
  if (input.homeKind)
    return {
      kind:
        input.homeKind === "cloud-computer"
          ? "cloud"
          : input.homeKind === "server"
            ? "server"
            : input.hostedHere
              ? "this-mac"
              : "mac",
      from: "home",
    };
  if (input.exposure === "networked") return { kind: "server", from: "exposure" };
  return input.hostedHere
    ? { kind: "this-mac", from: "this-device" }
    : { kind: "mac", from: "exposure" };
}

export type DeviceRowTone = "online" | "asleep" | "offline" | "attention" | "waiting";
export type HomeSymbol = "laptop" | "server" | "cloud";

export interface MainComputerView {
  readonly kind: HomeKind;
  readonly machineId: string | null;
  readonly title: string;
  readonly detail: string;
  readonly symbol: HomeSymbol;
  /**
   * The computer's own name: the one its row under Computers shows, so a summary that names the
   * main computer never calls it something else. `title` until the Home lists its machine.
   */
  readonly name: string;
  /**
   * One status line for a summary that leads with `name`: what kind of computer it is when the
   * name doesn't already say (a Cloud Computer), then its status.
   */
  readonly summary: string;
  readonly tone: DeviceRowTone;
}

export interface DeviceScreenRow {
  readonly machine: MachineSummary;
  readonly title: string;
  /** Status first, then what is switched on. */
  readonly detail: string;
  /** Surfaces with room for a separate status can show what is available under the name. */
  readonly online?: { readonly label: string; readonly uses: string };
  readonly temporary: boolean;
  readonly tone: DeviceRowTone;
  readonly thisDevice: boolean;
  readonly main: boolean;
}

export interface DevicesScreen {
  readonly title: string;
  readonly lead: string;
  readonly main: MainComputerView;
  readonly computers: readonly DeviceScreenRow[];
  readonly phones: readonly DeviceScreenRow[];
  readonly alsoSignedIn: ReturnType<typeof devicesView>["alsoSignedIn"];
  readonly alsoSignedInCaption: string;
}

/** Whether a machine is listed under Phones rather than Computers. */
export function isPhoneMachine(machine: Pick<MachineSummary, "kind" | "phoneDisplay">): boolean {
  return (
    machine.kind === "phone" || machine.kind === "agent-phone" || Boolean(machine.phoneDisplay)
  );
}

/** Older computers reported a placeholder build. Phones have their own update path. */
export function computerVersionLine(machine: MachineSummary): string | null {
  if (machine.kind !== "computer" && machine.kind !== "home") return null;
  const version = machine.runtimeVersion;
  return version && version !== "0.0.0" ? `${deviceWords("home.version")} ${version}` : null;
}

/** One Device's row: its status first, then what agents may use on it when it is online. */
export function deviceScreenRow(
  machine: MachineSummary,
  options: {
    readonly thisDevice: boolean;
    readonly devicesAvailable: boolean;
    readonly now: Date;
    readonly main?: boolean;
  },
): DeviceScreenRow {
  const base = {
    machine,
    title: machine.name,
    temporary: isTemporaryComputer(machine),
    thisDevice: options.thisDevice,
    main: options.main ?? false,
  };
  if (
    machine.status === "needs-update" ||
    machine.status === "updating" ||
    machine.status === "update-pending"
  )
    return {
      ...base,
      detail: deviceWords("devices.status.needsUpdate", { device: machine.name }),
      tone: "attention",
    };
  // Refused until its owner signs in on it again.
  if (machine.signInRequired)
    return { ...base, detail: deviceWords("devices.status.signInAgain"), tone: "attention" };
  // A Stop on the Device itself says more than its connection; its words are the Mac's.
  const stopped = deviceStoppedLabel(machine, options.now);
  if (stopped) return { ...base, detail: stopped, tone: "waiting" };
  // A phone of only its screen is as its screen is; one with the app is as the phone is.
  const screenOnly = Boolean(machine.phoneDisplay) && !phoneHasApp(machine);
  const mac = screenOnly ? phoneScreenMac(machine) : null;
  const screen = phoneScreenStatus(machine);
  if (mac && screen) {
    if (screen.tone !== "online")
      return {
        ...base,
        detail: screen.label,
        tone: screen.tone === "offline" ? "offline" : "waiting",
      };
    const detail = deviceWords("devices.status.screenThrough", { device: mac.name });
    return {
      ...base,
      detail,
      tone: "online",
      online: { label: deviceWords("devices.status.online"), uses: detail },
    };
  }
  // A phone with its own screen controller says what that controller is doing.
  if (screenOnly) {
    const status = computerStatus(machine, options.now);
    return {
      ...base,
      detail: status.label,
      tone: status.tone === "online" ? "online" : status.tone === "offline" ? "offline" : "waiting",
    };
  }
  if (isDeviceAsleep(machine))
    return { ...base, detail: computerStatus(machine, options.now).label, tone: "asleep" };
  if (machine.status === "online") {
    // "Awake", or "On" for a server, as the footer and Change… say it; a phone is "Online".
    const label = computerStatus(machine, options.now).label;
    const uses = machine.capabilities ? deviceCapabilitiesView(machine).summary : null;
    return {
      ...base,
      detail: uses ? `${label} · ${uses}` : label,
      ...(uses ? { online: { label, uses } } : {}),
      tone: "online",
    };
  }
  if (machine.status === "offline") {
    const status = computerStatus(machine, options.now);
    return { ...base, detail: status.label, tone: "offline" };
  }
  return { ...base, detail: computerStatus(machine, options.now).label, tone: "waiting" };
}

function mainMachineStatus(
  machine: MachineSummary | null,
  now: Date,
  alwaysOn: boolean,
): string | null {
  if (!machine) return null;
  if (
    machine.status === "needs-update" ||
    machine.status === "updating" ||
    machine.status === "update-pending"
  )
    return deviceWords("devices.status.needsUpdate", { device: machine.name });
  if (machine.signInRequired) return deviceWords("devices.status.signInAgain");
  const stopped = deviceStoppedLabel(machine, now);
  if (stopped) return stopped;
  if (machine.status === "offline") return computerStatus(machine, now, { alwaysOn }).label;
  return null;
}

function mainComputer(
  fact: HomeKindFact,
  machine: MachineSummary | null,
  deploymentName: string,
  now: Date,
): MainComputerView {
  const card = mainComputerCard(fact, machine, deploymentName, now);
  const name = machine?.name ?? card.title;
  const cloudWord = cloudWords("cloud.shortTitle");
  // A Cloud Computer's machine may carry any name; the line says what it is unless the name does.
  const kindWord =
    fact.kind === "cloud" && !name.toLowerCase().includes(cloudWord.toLowerCase())
      ? cloudWord
      : null;
  return {
    ...card,
    name,
    summary: [kindWord, card.detail].filter(Boolean).join(" · "),
    tone: plainTone(mainMachineTone(machine, now), homeNeverSleeps(fact)),
  };
}

/** The dot beside the main computer's status: the same tones its row under Computers uses. */
function mainMachineTone(machine: MachineSummary | null, now: Date): DeviceRowTone {
  if (!machine) return "online";
  if (
    machine.status === "needs-update" ||
    machine.status === "updating" ||
    machine.status === "update-pending"
  )
    return "attention";
  if (machine.signInRequired) return "attention";
  if (deviceStoppedLabel(machine, now)) return "waiting";
  if (isDeviceAsleep(machine)) return "asleep";
  if (machine.status === "offline") return "offline";
  if (machine.status === "online") return "online";
  return "waiting";
}

function mainComputerCard(
  fact: HomeKindFact,
  machine: MachineSummary | null,
  deploymentName: string,
  now: Date,
): Omit<MainComputerView, "name" | "summary" | "tone"> {
  const name = machine?.name ?? deploymentName;
  const machineId = machine?.id ?? null;
  const status = mainMachineStatus(machine, now, homeNeverSleeps(fact));
  switch (fact.kind) {
    case "this-mac":
      return {
        kind: fact.kind,
        machineId,
        title: name,
        detail: status ?? deviceWords("devices.main.thisComputer"),
        symbol: "laptop",
      };
    case "mac":
      return {
        kind: fact.kind,
        machineId,
        title: name,
        detail: status ?? deviceWords("devices.main.mac"),
        symbol: "laptop",
      };
    case "server":
      return {
        kind: fact.kind,
        machineId,
        title: name,
        detail: status ?? deviceWords("devices.main.server"),
        symbol: "server",
      };
    case "cloud":
      return {
        kind: fact.kind,
        machineId,
        title: cloudWords("cloud.shortTitle"),
        detail: status ?? deviceWords("devices.main.cloud"),
        symbol: "cloud",
      };
  }
}

function leadMain(fact: HomeKindFact, main: MainComputerView): string {
  if (fact.kind === "cloud") return deviceWords("devices.lead.cloud");
  return main.title;
}

/**
 * Where this Opensteer's agents run, in the words every app's footer and menu share: "Running on
 * this computer", "Running on {name}" or "Running on your Cloud Computer", and how that computer
 * is now. A Cloud Computer or a server is "On" or "Not responding", never asleep.
 */
export interface AgentsRunOnView {
  /** The computer's own name, as its row under Computers says it; "Cloud Computer" for one. */
  readonly name: string;
  /** "Running on this computer", "Running on {name}" or "Running on your Cloud Computer". */
  readonly line: string;
  /** "Awake", "On", "Asleep · seen 5 min ago", "Not responding"… */
  readonly status: string;
  readonly tone: DeviceRowTone;
  readonly symbol: HomeSymbol;
  /** The window is on the computer the agents run on. */
  readonly here: boolean;
}

/** Null until the Home lists the computer it runs on. */
export function agentsRunOn(input: {
  readonly machines: readonly MachineSummary[];
  readonly home: HomeKindFact;
  /** The Device this app runs on, when it is one. */
  readonly hereId: string | null;
  /** The Device this app runs on hosts the Home. */
  readonly hostedHere: boolean;
  /**
   * What the connection's pill says right now (`connectionNotice`), so the line never says Awake
   * while the pill says the computer is asleep: the Home's list is only as new as its last answer.
   */
  readonly notice?: ClientIssue | null;
  readonly now?: Date;
}): AgentsRunOnView | null {
  const machine = input.machines.find(hostsDeployment);
  if (!machine) return null;
  const now = input.now ?? new Date();
  const cloud = input.home.kind === "cloud";
  const neverSleeps = homeNeverSleeps(input.home);
  const here = !cloud && (input.hostedHere || machine.id === input.hereId);
  const tone = mainMachineTone(machine, now);
  // A Cloud Computer's machine keeps whatever label it enrolled with; it is called what it is,
  // as the screens that say it isn't responding call it.
  const name = cloud ? cloudWords("cloud.shortTitle") : machine.name;
  const away = unanswered(input.notice ?? null, machine, input.home, now);
  return {
    name,
    line: here
      ? deviceWords("where.here")
      : cloud
        ? deviceWords("where.cloud")
        : deviceWords("where.there", { name }),
    status: away?.status ?? agentsRunOnStatus(machine, neverSleeps, now),
    tone: away?.tone ?? plainTone(tone, neverSleeps),
    symbol: cloud ? "cloud" : input.home.kind === "server" ? "server" : "laptop",
    here,
  };
}

function agentsRunOnStatus(machine: MachineSummary, neverSleeps: boolean, now: Date): string {
  return (
    mainMachineStatus(machine, now, neverSleeps) ??
    computerStatus(machine, now, { alwaysOn: neverSleeps }).label
  );
}

/**
 * While the pill says the computer the agents run on doesn't answer, the same, in the words its
 * status is always said in: asleep for a person's own computer, not responding for a Cloud
 * Computer, a server, or Opensteer on this one, and a sign-in when it was signed out there. Null
 * while the pill says nothing of it.
 */
function unanswered(
  notice: ClientIssue | null,
  machine: MachineSummary,
  home: HomeKindFact,
  now: Date,
): { readonly status: string; readonly tone: DeviceRowTone } | null {
  if (notice?.code !== "connection" || notice.reason !== "unreachable") return null;
  const notResponding = {
    status: deviceWords("devices.status.notResponding"),
    tone: "offline",
  } as const;
  if (notice.route === "same-computer" || home.kind === "cloud") return notResponding;
  if (notice.signedOut === true)
    return { status: deviceWords("devices.status.signInAgain"), tone: "attention" };
  if (homeNeverSleeps(home) || notice.asleep === false) return notResponding;
  return {
    status: computerPresence({
      awake: false,
      seenAt: machine.lastSeenAt ?? machine.asleepSince,
      now,
    }),
    tone: "asleep",
  };
}

/** A computer that never sleeps is not drawn asleep either: it isn't responding. */
function plainTone(tone: DeviceRowTone, neverSleeps: boolean): DeviceRowTone {
  return neverSleeps && tone === "asleep" ? "offline" : tone;
}

/** A Cloud Computer or a server: On or Not responding, never asleep. */
export function homeNeverSleeps(fact: HomeKindFact): boolean {
  return fact.kind === "cloud" || fact.kind === "server";
}

const rowRank = (row: DeviceScreenRow) => (row.main ? 0 : row.thisDevice ? 1 : 2);

/** The Devices screen: the main computer, Computers, Phones, then who else is signed in. */
export function devicesScreen(input: {
  readonly machines: readonly MachineSummary[];
  readonly sessions: readonly AuthSessionSummary[];
  /** The Device this app runs on, when it is one. */
  readonly hereId: string | null;
  readonly home: HomeKindFact;
  readonly deploymentName: string;
  readonly devicesAvailable: boolean;
  readonly now?: Date;
}): DevicesScreen {
  const now = input.now ?? new Date();
  const view = devicesView({
    machines: input.machines,
    sessions: input.sessions,
    hereId: input.hereId,
  });
  const homeMachine =
    view.devices.find(({ machine }) => machine.kind === "home")?.machine ??
    view.devices.find(({ machine }) => hostsDeployment(machine))?.machine ??
    null;
  const main = mainComputer(input.home, homeMachine, input.deploymentName, now);
  const computers: DeviceScreenRow[] = [];
  const phones: DeviceScreenRow[] = [];
  for (const { machine, thisDevice } of view.devices) {
    if (isServiceMachine(machine)) continue;
    const isMain = machine.id === homeMachine?.id;
    const row = deviceScreenRow(machine, {
      thisDevice,
      devicesAvailable: input.devicesAvailable,
      now,
      main: isMain,
    });
    if (!isMain && isPhoneMachine(machine)) phones.push(row);
    else computers.push(row);
  }
  computers.sort((a, b) => rowRank(a) - rowRank(b));
  phones.sort((a, b) => rowRank(a) - rowRank(b));
  return {
    title: deviceWords("devices.title"),
    lead: deviceWords("devices.lead", { home: leadMain(input.home, main) }),
    main,
    computers,
    phones,
    alsoSignedIn: view.alsoSignedIn,
    alsoSignedInCaption: view.alsoSignedInCaption,
  };
}

/* ------------------------------------------------------------------------- *
 * The asleep moment: one quiet line where real work was blocked, and the
 * Cloud Computer offer under it, at most once every two weeks.
 * ------------------------------------------------------------------------- */

/** What this device remembers about the suggestion: one moment, when, and whether dismissed. */
export interface CloudSuggestionMemory {
  readonly shownAt: number;
  readonly moment: string;
  readonly dismissed: boolean;
}

export const cloudSuggestionStorageKey = "opensteer.cloud-suggestion.v1";

export function parseCloudSuggestionMemory(text: string | null): CloudSuggestionMemory | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (
      typeof value === "object" &&
      value !== null &&
      typeof (value as CloudSuggestionMemory).shownAt === "number" &&
      typeof (value as CloudSuggestionMemory).moment === "string" &&
      typeof (value as CloudSuggestionMemory).dismissed === "boolean"
    )
      return value as CloudSuggestionMemory;
  } catch {
    return null;
  }
  return null;
}

/**
 * Whether the offer may show for this moment: never off a Mac Home; once shown for a moment
 * it stays with that moment until Not now; another moment waits two weeks from the last.
 */
export function cloudSuggestionVisible(input: {
  readonly homeKind: HomeKind | null;
  readonly memory: CloudSuggestionMemory | null;
  readonly moment: string;
  readonly now: number;
}): boolean {
  if (input.homeKind !== "mac" && input.homeKind !== "this-mac") return false;
  const { memory } = input;
  if (memory === null) return true;
  if (memory.moment === input.moment) return !memory.dismissed;
  return cloudSuggestionAllowed(memory.shownAt, input.now);
}

/** The memory after the offer first shows for a moment; unchanged if it already did. */
export function cloudSuggestionShown(
  memory: CloudSuggestionMemory | null,
  moment: string,
  now: number,
): CloudSuggestionMemory {
  return memory?.moment === moment ? memory : { shownAt: now, moment, dismissed: false };
}

/** The memory after Not now: quiet for two weeks from now. */
export function cloudSuggestionDismissed(moment: string, now: number): CloudSuggestionMemory {
  return { shownAt: now, moment, dismissed: true };
}

export interface CloudSuggestionWords {
  readonly link: string;
  readonly notNow: string;
  readonly notNowDetail: string;
}
export const cloudSuggestionWords: CloudSuggestionWords = {
  link: cloudWords("cloud.asleep.link"),
  notNow: cloudWords("cloud.notNow"),
  notNowDetail: cloudWords("cloud.notNowDetail"),
};

/**
 * A tool call the Home refused because the Device it needed is asleep: the Home's own
 * `computer_asleep` code, never a guess from words. Names the Device the Home's refusal
 * named, or else the one the call said, by its `computerId`.
 */
export function asleepToolFailure(
  tool: {
    readonly state: string;
    readonly output: { readonly text: string } | undefined;
    readonly arguments: unknown;
  },
  machines: readonly Pick<MachineSummary, "id" | "name">[],
): { readonly line: string; readonly device: string | null } | null {
  if (tool.state !== "failed" || !tool.output) return null;
  let code: unknown;
  let named: unknown;
  try {
    const parsed: unknown = JSON.parse(tool.output.text);
    const error =
      typeof parsed === "object" && parsed !== null && "error" in parsed
        ? (parsed as { error?: { code?: unknown; device?: { name?: unknown } } }).error
        : undefined;
    code = error?.code;
    named = error?.device?.name;
  } catch {
    return null;
  }
  if (code !== "computer_asleep") return null;
  const args = tool.arguments;
  const computerId =
    typeof args === "object" && args !== null && "computerId" in args
      ? (args as { computerId?: unknown }).computerId
      : undefined;
  // The Device the Home named when it refused, else the one the call itself named.
  const device =
    typeof named === "string" && named
      ? named
      : typeof computerId === "string"
        ? (machines.find((machine) => machine.id === computerId)?.name ?? null)
        : null;
  return {
    device,
    line: deviceWords("asleep.activity", { device: device ?? deviceWords("asleep.someDevice") }),
  };
}

/** The Home page's facts for a server Home: its address, its version, who is signed in. */
export function personalHomeShape(shape: DeploymentShape | null | undefined): boolean {
  return shape != null;
}

export function serverHomeFacts(input: {
  readonly publicOrigin: string | null;
  readonly homeMachine: Pick<MachineSummary, "runtimeVersion"> | null;
  /** A personal Home has one person, its owner. */
  readonly personal: boolean;
  /** The signed-in person's relation to the Home, when the Home said it. */
  readonly role?: "owner" | "member" | undefined;
}): {
  readonly address: { readonly label: string; readonly value: string } | null;
  readonly version: { readonly label: string; readonly value: string } | null;
  readonly owner: string | null;
} {
  return {
    address: input.publicOrigin
      ? { label: deviceWords("home.address"), value: input.publicOrigin }
      : null,
    version:
      input.homeMachine?.runtimeVersion && input.homeMachine.runtimeVersion !== "0.0.0"
        ? { label: deviceWords("home.version"), value: input.homeMachine.runtimeVersion }
        : null,
    owner:
      (input.role ?? (input.personal ? "owner" : null)) === "owner"
        ? deviceWords("home.owner")
        : null,
  };
}
