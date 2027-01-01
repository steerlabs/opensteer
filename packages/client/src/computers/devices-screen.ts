import type { CloudComputerView } from "@opensteer/control-plane-protocol";
import type { AuthSessionSummary, HostRuntimeHomeKind } from "@opensteer/core";
import { workspaceReturnLabel, type MachineSummary } from "@opensteer/protocol";
import type { EnvironmentSummary } from "../host/client.js";
import { accessCopy } from "../access/copy.js";
import { phoneHasApp, phoneScreenMac, phoneScreenStatus } from "../integrations/phone-screen.js";
import { cloudComputerDetail, cloudSuggestionAllowed } from "./cloud-computer.js";
import {
  cloudWords,
  personalLinuxStatus,
  trafficRestLabel,
  workspaceTrafficNotice,
} from "./cloud-computer-copy.js";
import type { ClientIssue } from "../feedback/client-issue.js";
import {
  computerPresence,
  computerStatus,
  hostsDeployment,
  isServiceMachine,
} from "./computers.js";
import { deviceWords } from "./devices-copy.js";
import {
  deviceChoice,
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
  /** Only where the Account's Ubuntu is the main computer of this deployment. */
  readonly personalComputer?: CloudComputerView;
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

/** A Mac can offer a Cloud Computer. On a Cloud Computer, the row leads to its status. */
const cloudEntryDetails = {
  "this-mac": "cloud.entry.detail",
  mac: "cloud.entry.detail",
  server: "cloud.lead",
  cloud: "cloud.entry.here",
} as const satisfies Record<HomeKind, Parameters<typeof cloudWords>[0]>;

export function homeKind(input: {
  readonly exposure: "loopback" | "networked" | undefined;
  /** What the Home's own configuration says it is; absent until it is read, and on a system it has
   * no word for. A Windows or Linux computer is a person's own computer, as a Mac is. */
  readonly homeKind?: HostRuntimeHomeKind | undefined;
  readonly deploymentId: string | null;
  /** The Device this app runs on hosts the Home. */
  readonly hostedHere: boolean;
  /** Null until the Account was read, or when this app has no Account. */
  readonly account: HomeAccountFacts | null;
}): HomeKindFact {
  if (input.deploymentId !== null && input.account !== null) {
    const id = input.deploymentId;
    const computer = input.account.computers.find((view) => view.deploymentId === id);
    if (computer)
      return {
        kind: "cloud",
        from: "account",
        ...(computer.personalLinux ? { personalComputer: computer } : {}),
      };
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
  readonly trafficNotice?: string;
  readonly title: string;
  /** Its status, and the choice after it while the device is online. */
  readonly detail: string;
  /** The two apart, for a list with room for each: how it is, and what agents may use there. */
  readonly status: string;
  readonly choice: string | null;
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

/** A Runner started on its own reports `0.0.0`, no build. Phones have their own update path. */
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
    readonly now: Date;
    readonly main?: DeviceStatus;
  },
): DeviceScreenRow {
  const { status, tone } = options.main ?? deviceRowStatus(machine, options.now);
  const preset = deviceChoice(machine);
  // A screen is never lent by its phone's choice: it asks until it is set itself. On a phone that is
  // only its screen, "Full access" would say what is not so; No access still holds.
  const choice =
    preset && (preset === "none" || !isScreenOnly(machine)) ? accessCopy.preset[preset] : null;
  return {
    machine,
    title: machine.name,
    temporary: isTemporaryComputer(machine),
    thisDevice: options.thisDevice,
    main: options.main !== undefined,
    detail: (tone === "online" || preset === "none") && choice ? `${status} · ${choice}` : status,
    status,
    choice,
    tone,
  };
}

/** A phone agents know only by its screen, without the Opensteer app signed in on it. */
function isScreenOnly(machine: MachineSummary): boolean {
  return Boolean(machine.phoneDisplay) && !phoneHasApp(machine);
}

type DeviceStatus = Pick<DeviceScreenRow, "status" | "tone">;

function deviceIssue(machine: MachineSummary, now: Date): DeviceStatus | null {
  // The Home lets it in no more, however it is itself.
  if (machine.refused) return { status: machine.refused, tone: "offline" };
  if (
    machine.status === "needs-update" ||
    machine.status === "updating" ||
    machine.status === "update-pending"
  )
    return {
      status: deviceWords("devices.status.needsUpdate", { device: machine.name }),
      tone: "attention",
    };
  // Refused until its owner signs in on it again.
  if (machine.signInRequired)
    return { status: deviceWords("devices.status.signInAgain"), tone: "attention" };
  // A Stop on the Device itself says more than its connection; its words are the Mac's.
  const stopped = deviceStoppedLabel(machine, now);
  if (stopped) return { status: stopped, tone: "waiting" };
  return null;
}

function deviceRowStatus(machine: MachineSummary, now: Date): DeviceStatus {
  const issue = deviceIssue(machine, now);
  if (issue) return issue;
  // "Awake", or "On" for a server, as the footer says it.
  const status = computerStatus(machine, now);
  // A phone of only its screen is as its screen is; one with the app is as the phone is.
  if (isScreenOnly(machine)) {
    const screen = phoneScreenStatus(machine);
    const mac = phoneScreenMac(machine);
    if (mac && screen?.tone === "online")
      return {
        status: deviceWords("devices.status.screenThrough", { device: mac.name }),
        tone: "online",
      };
    // Without a Mac, its own screen controller says what it is doing.
    const { label, tone } = mac && screen ? screen : status;
    return {
      status: label,
      tone: tone === "online" ? "online" : tone === "offline" ? "offline" : "waiting",
    };
  }
  if (isDeviceAsleep(machine)) return { status: status.label, tone: "asleep" };
  return {
    status: status.label,
    tone:
      machine.status === "online"
        ? "online"
        : machine.status === "offline" && !machine.unconfirmed
          ? "offline"
          : "waiting",
  };
}

export interface MainComputerFacts {
  readonly home: HomeKindFact;
  readonly environments?:
    | readonly (Pick<
        EnvironmentSummary,
        "kind" | "connected" | "can" | "workspaceReturn" | "managedWorkspace" | "trafficRestUntil"
      > & { readonly runnerId?: string | null })[]
    | undefined;
  /** The connection can know the Home is unreachable before its list changes. */
  readonly notice?: ClientIssue | null;
  readonly now?: Date;
}

/** Match the managed computer by its Home identity, including an optional Linux device. */
export function deviceTrafficNotice(machine: MachineSummary | null, facts: MainComputerFacts) {
  const { home, now = new Date() } = facts;
  if (
    machine &&
    (machine.status !== "offline" ||
      deviceIssue(machine, now) ||
      unanswered(facts.notice ?? null, machine, home, now))
  )
    return;
  const main = !machine || hostsDeployment(machine);
  const environment = facts.environments?.find((env) =>
    main
      ? env.kind === "main"
      : env.kind === "local" && env.runnerId === (machine.selfRunnerId ?? machine.id),
  );
  if (environment?.connected) return;
  const computer = main ? home.personalComputer : undefined;
  if (computer && (computer.status !== "ready" || computer.silent)) return;
  const traffic = computer?.workspace?.trafficToday;
  return (
    (traffic?.rest && trafficRestLabel(traffic.until, now)) ??
    (environment && workspaceTrafficNotice(environment, now))
  );
}

/**
 * The Home answers even while its Ubuntu sleeps. A lost Home connection and explicit
 * device restrictions come first. For a disconnected Ubuntu, a return in progress wins
 * over sleep. Account power distinguishes a deliberate stop from automatic sleep.
 * A live sleep report can be newer than the Account's last running state.
 */
export function mainDeviceStatus(
  machine: MachineSummary | null,
  facts: MainComputerFacts,
  compact = false,
): DeviceStatus {
  const { home, now = new Date() } = facts;
  if (machine) {
    const issue = unanswered(facts.notice ?? null, machine, home, now) ?? deviceIssue(machine, now);
    if (issue) return issue;
  }

  const cloud = home.kind === "cloud";
  const alwaysOn = cloud || home.kind === "server";
  if (cloud && (!machine || machine.status === "offline")) {
    const main = facts.environments?.find(({ kind }) => kind === "main");
    const computer = home.personalComputer;
    if (computer && (computer.status !== "ready" || computer.silent)) {
      const { label, tone } = cloudComputerDetail(computer).status;
      if (computer.status === "preparing" || computer.status === "waiting-for-opensteer")
        return { status: label, tone: "waiting" };
      return { status: label, tone: tone === "attention" ? "attention" : "offline" };
    }
    const traffic = deviceTrafficNotice(machine, facts);
    if (traffic) return { status: traffic, tone: "waiting" };
    if (main?.workspaceReturn && !main.connected)
      return {
        status:
          workspaceReturnLabel(main.workspaceReturn) || deviceWords("devices.status.connecting"),
        tone: "waiting",
      };

    const workspace = computer?.status === "ready" ? computer.workspace : undefined;
    const sleeps = workspace?.state === "stopped" && workspace.autoWake;
    if (workspace && !sleeps && workspace.state !== "running") {
      const { label, tone } = personalLinuxStatus(workspace);
      return {
        status: label,
        tone:
          tone === "attention"
            ? "attention"
            : workspace.state === "stopped"
              ? "offline"
              : "waiting",
      };
    }
    // A manual wake offer alone is also possible after a dropped connection.
    const wakesForWork = main && !main.connected && main.can.wakeWorkspace && main.can.executeTasks;
    const reportedAsleep = machine && isDeviceAsleep(machine);
    if (sleeps || wakesForWork || reportedAsleep)
      return {
        status: computerPresence({
          awake: false,
          seenAt: compact ? null : (machine?.lastSeenAt ?? machine?.asleepSince),
          now,
        }),
        tone: "asleep",
      };
  }
  if (!machine) return { status: computerPresence({ awake: true, alwaysOn }), tone: "online" };
  const current = computerStatus(machine, now, { alwaysOn });
  if (machine.status !== "offline" || machine.unconfirmed)
    return { status: current.label, tone: current.tone };
  return {
    status: compact ? computerPresence({ awake: false, alwaysOn }) : current.label,
    tone: !alwaysOn && isDeviceAsleep(machine) ? "asleep" : "offline",
  };
}

function mainComputer(
  fact: HomeKindFact,
  machine: MachineSummary | null,
  deploymentName: string,
  state: DeviceStatus,
): MainComputerView {
  const cloudWord = cloudWords("cloud.shortTitle");
  const title = fact.kind === "cloud" ? cloudWord : (machine?.name ?? deploymentName);
  const name = machine?.name ?? title;
  const detail =
    fact.kind === "this-mac" && state.tone === "online"
      ? deviceWords("devices.main.thisComputer")
      : state.status;
  const kindWord =
    fact.kind === "cloud" && !name.toLowerCase().includes(cloudWord.toLowerCase())
      ? cloudWord
      : null;
  return {
    kind: fact.kind,
    machineId: machine?.id ?? null,
    title,
    name,
    detail,
    summary: [kindWord, detail].filter(Boolean).join(" · "),
    tone: state.tone,
    symbol: homeSymbol(fact),
  };
}

function homeSymbol(fact: HomeKindFact): HomeSymbol {
  return fact.kind === "cloud" ? "cloud" : fact.kind === "server" ? "server" : "laptop";
}

function leadMain(fact: HomeKindFact, main: MainComputerView): string {
  if (fact.kind === "cloud") return deviceWords("devices.lead.cloud");
  return main.title;
}

/**
 * Where this Opensteer's agents run, in the words every app's footer and menu share: "Running on
 * this computer", "Running on {name}" or "Running on your Cloud Computer", and how that computer
 * is now.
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
export function agentsRunOn(
  input: MainComputerFacts & {
    readonly machines: readonly MachineSummary[];
    /** The Device this app runs on, when it is one. */
    readonly hereId: string | null;
    /** The Device this app runs on hosts the Home. */
    readonly hostedHere: boolean;
  },
): AgentsRunOnView | null {
  const machine = input.machines.find(hostsDeployment);
  if (!machine) return null;
  const cloud = input.home.kind === "cloud";
  const here = !cloud && (input.hostedHere || machine.id === input.hereId);
  // A Cloud Computer's machine keeps whatever label it enrolled with; it is called what it is,
  // as the screens that say it isn't responding call it.
  const name = cloud ? cloudWords("cloud.shortTitle") : machine.name;
  return {
    name,
    line: here
      ? deviceWords("where.here")
      : cloud
        ? deviceWords("where.cloud")
        : deviceWords("where.there", { name }),
    ...mainDeviceStatus(machine, input),
    symbol: homeSymbol(input.home),
    here,
  };
}

/** A lost connection describes the Home, independently of its last workspace report. */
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
  if (home.kind === "server" || notice.asleep === false) return notResponding;
  return {
    status: computerPresence({
      awake: false,
      seenAt: machine.lastSeenAt ?? machine.asleepSince,
      now,
    }),
    tone: "asleep",
  };
}

const rowRank = (row: DeviceScreenRow) => (row.main ? 0 : row.thisDevice ? 1 : 2);

/** The Devices screen: the main computer, Computers, Phones, then who else is signed in. */
export function devicesScreen(
  input: MainComputerFacts & {
    readonly machines: readonly MachineSummary[];
    readonly sessions: readonly AuthSessionSummary[];
    /** The Device this app runs on, when it is one. */
    readonly hereId: string | null;
    readonly deploymentName: string;
  },
): DevicesScreen {
  const now = input.now ?? new Date();
  const view = devicesView({
    machines: input.machines,
    sessions: input.sessions,
    hereId: input.hereId,
  });
  const homeMachine = view.devices.find(({ machine }) => hostsDeployment(machine))?.machine ?? null;
  const state = mainDeviceStatus(homeMachine, { ...input, now });
  const main = mainComputer(input.home, homeMachine, input.deploymentName, state);
  const computers: DeviceScreenRow[] = [];
  const phones: DeviceScreenRow[] = [];
  for (const { machine, thisDevice } of view.devices) {
    if (isServiceMachine(machine)) continue;
    const isMain = machine.id === homeMachine?.id;
    const row = deviceScreenRow(machine, {
      thisDevice,
      now,
      ...(isMain ? { main: state } : {}),
    });
    if (!isMain && isPhoneMachine(machine)) phones.push(row);
    else {
      const traffic = !isMain && deviceTrafficNotice(machine, input);
      computers.push(
        traffic
          ? { ...row, trafficNotice: traffic, status: traffic, detail: traffic, tone: "waiting" }
          : row,
      );
    }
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

export function serverHomeFacts(input: {
  readonly publicOrigin: string | null;
  readonly homeMachine: Pick<MachineSummary, "runtimeVersion"> | null;
  /** The signed-in person's relation to the Home, once it is read. */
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
    owner: input.role === "owner" ? deviceWords("home.owner") : null,
  };
}
