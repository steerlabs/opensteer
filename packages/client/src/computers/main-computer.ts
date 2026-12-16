import { cloudWords, type CloudComputerView } from "@opensteer/control-plane-protocol";
import type { MachineSummary } from "@opensteer/protocol";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { isServiceMachine } from "./computers.js";
import { isDeviceAsleep } from "./devices.js";

/**
 * The main computer as a person reads it on every app: Export, changing it, the move, and
 * Opensteer paused. Web and phone both read these words, so they say the same thing.
 */
export const mainComputerCopy = {
  label: "Main computer",
  change: "Change…",
  "export.title": "Export",
  "export.detail": "Download everything in your Opensteer",
  "export.action": "Download",
  "export.running": "Preparing…",
  "export.phone": "Export from a computer",
  "deletion.exportFirst": "Download everything in your Opensteer first. Deleting can’t be undone.",
  "here.agents":
    "Agents can run commands and use files here only if you gave them Everything Opensteer can do, because this computer holds Opensteer itself.",
  "change.title": "Change main computer",
  "change.lead": "Where should Opensteer live?",
  "change.macOnline": "Mac · Online",
  "change.windowsOnline": "Windows · Online",
  "change.linuxOnline": "Linux · Online",
  "change.macAsleep": "Asleep. Wake it to choose it.",
  "change.macAway": "Not connected. Open Opensteer on it to choose it.",
  "change.macUpdate": "Update Opensteer on it to choose it.",
  "change.cloud": "Cloud Computer",
  "change.cloudReady": "Ready for Opensteer",
  "change.cloudPreparing": "Getting ready. You can choose it soon.",
  "change.cloudGet": "Get a Cloud Computer",
  "change.cloudGetDetail": "Always on, even when your Mac sleeps",
  "change.noMacs": "Add another computer to Devices to move Opensteer there.",
  "change.whatHappens": "What happens",
  "change.pause":
    "Agents pause and running tasks stop while Opensteer moves. Keep both computers on until it’s done.",
  "change.oldDevice":
    "{old} becomes one of your devices and keeps its own saved passwords and cards.",
  "change.oldCloud": `Your Cloud Computer is deleted and its subscription ends. ${cloudWords("cloud.delete.linux")}`,
  "change.signIns":
    "AI sign-ins stay on each computer, so you may be asked to sign in to Claude, ChatGPT or Gemini again on {new}.",
  "change.history": "Tasks from before the move stay as history.",
  "change.move": "Move Opensteer",
  "change.moving": "Moving…",
  "change.phone": "Change it from a computer",
  "move.title": "Moving to {target}…",
  "move.preparing": "Getting ready",
  "move.packing": "Packing up · {percent}%",
  "move.waiting": "Waiting for {target} · keep both on",
  "move.stopping": "Stopping…",
  "move.stop": "Stop",
  "move.stopTitle": "Stop moving Opensteer?",
  "move.stopDetail": "Opensteer stays on {name}.",
  "move.held": "Sends when the move finishes",
  "move.heldDetail": "Sends when done",
  "moved.title": "Opensteer now runs on {target}. This Mac is one of your devices.",
  "paused.title": "Opensteer is paused",
  "paused.held": "Sends when Opensteer continues",
  "paused.detail":
    "It can’t reach your account right now, so it isn’t starting tasks or automations. It continues by itself when it can.",
  "paused.detailElsewhere":
    "Opensteer was started on a copy of this computer and runs there now, so it isn’t starting tasks or automations here. Restart Opensteer on this computer to use it here instead.",
  "paused.detailClock":
    "Check this computer’s date and time. Opensteer isn’t starting tasks or automations until they’re right, then it continues by itself.",
  "moveHere.download":
    "Opensteer didn’t arrive intact, even after downloading it again. Try again, or cancel and it stays where it is.",
  "moveHere.space":
    "This Mac needs at least {size} free to finish. Free up space and this continues by itself.",
  "moveHere.spaceUnknown": "This Mac is out of space. Free up space and this continues by itself.",
  "moveHere.start":
    "Opensteer couldn’t start on this Mac. It keeps trying. If this doesn’t clear up, restart this Mac.",
  "moveHere.account":
    "Can’t reach the computer Opensteer is moving from, or your account. Keep that computer on and awake. Opensteer keeps trying.",
  "moveHere.copying": "Copying Opensteer to this Mac",
  "moveHere.settingUp": "Setting it up here",
  "moveHere.starting": "Starting it",
  "moveHere.keepOn":
    "Keep both computers on while Opensteer copies. If one sleeps or Opensteer quits, this continues when it’s back.",
  "moveHere.signIn": "Sign in again to keep going",
  "moveHere.update": "Update Opensteer on this Mac to finish. It continues after the update.",
  "moveHere.tryAgain": "Try again",
  "moveHere.cancel": "Cancel",
  "notice.moveStopped": "Opensteer didn’t move to this Mac. Nothing on this Mac changed.",
  "target.cloud": "your Cloud Computer",
  "target.thisMac": "this Mac",
  "target.unknown": "another computer",
} as const;

export type MainComputerCopyId = keyof typeof mainComputerCopy;

export function mainComputerWords(
  id: MainComputerCopyId,
  values: Readonly<Record<string, string | number>> = {},
): string {
  return mainComputerCopy[id].replace(/\{(\w+)\}/gu, (whole, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : whole,
  );
}

/** "2.4 GB", "350 MB": a size the way this Mac's own windows say it. */
export function byteSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1).replace(/\.0$/u, "")} GB`;
  return `${Math.max(1, Math.ceil(bytes / 1e6))} MB`;
}

/**
 * Why Opensteer moving onto this Mac is held, in one sentence with what to do next: downloads
 * that never arrived intact, a full disk (with how much it needs, when known), Opensteer not
 * starting here, or the computer it moves from or the account out of reach.
 */
export function moveHereProblemLine(
  problem: "download" | "space" | "start" | "account",
  neededBytes: number | null = null,
): string {
  if (problem === "space")
    return neededBytes
      ? mainComputerWords("moveHere.space", { size: byteSize(neededBytes) })
      : mainComputerWords("moveHere.spaceUnknown");
  return mainComputerWords(problem === "download" ? "moveHere.download" : `moveHere.${problem}`);
}

/** Where Opensteer is moving or moved to, as a sentence names it. */
export function mainComputerTargetName(target: MainComputerStatus["target"]): string {
  if (!target) return mainComputerWords("target.unknown");
  return target.kind === "mac" ? target.name : mainComputerWords("target.cloud");
}

/** A move in progress, as every app shows it in place of the main computer and the composer. */
export interface MainComputerMoveView {
  readonly kind: "moving";
  /** "Moving to Studio Mac…": with the step and Stop, one line each at phone width. */
  readonly title: string;
  /**
   * The honest step: "Getting ready", "Packing up · 40%", "Waiting for Studio Mac · keep both on".
   */
  readonly step: string;
  /** Stop stays offered while the move can still be stopped. */
  readonly canStop: boolean;
  /** What a message, task or approval sent meanwhile says. */
  readonly held: string;
}

export interface MainComputerPausedView {
  readonly kind: "paused";
  readonly title: string;
  readonly detail: string;
  readonly held: string;
}

/** Opensteer is moving or paused: what replaces the card and sits where tasks start. */
export type MainComputerHoldView = MainComputerMoveView | MainComputerPausedView;

export function mainComputerHold(
  status: MainComputerStatus | null | undefined,
): MainComputerHoldView | null {
  if (!status) return null;
  if (status.state === "waiting-to-confirm")
    return {
      kind: "paused",
      title: mainComputerWords("paused.title"),
      detail: mainComputerWords(
        status.startedElsewhere
          ? "paused.detailElsewhere"
          : status.clockWrong
            ? "paused.detailClock"
            : "paused.detail",
      ),
      held: mainComputerWords("paused.held"),
    };
  if (status.state === "moved") return null;
  if (status.state !== "moving" && status.change === null) return null;
  const target = mainComputerTargetName(status.target);
  const change = status.change;
  const step =
    change === null || change.step === "preparing"
      ? mainComputerWords("move.preparing")
      : // `backing-up` is the archive being written on this computer, ready to be copied.
        change.step === "backing-up"
        ? mainComputerWords("move.packing", { percent: Math.round(change.fraction * 100) })
        : change.step === "waiting-for-other-computer"
          ? mainComputerWords("move.waiting", { target })
          : mainComputerWords("move.stopping");
  return {
    kind: "moving",
    title: mainComputerWords("move.title", { target }),
    step,
    canStop: change !== null && change.step !== "stopping",
    held: mainComputerWords("move.held"),
  };
}

/** Said once on the computer Opensteer moved away from; null anywhere else. */
export function mainComputerMovedLine(
  status: MainComputerStatus | null | undefined,
): string | null {
  if (status?.state !== "moved") return null;
  return mainComputerWords("moved.title", { target: mainComputerTargetName(status.target) });
}

/**
 * Where Opensteer could live instead: a choice in Change main computer. `mac` is any computer
 * the Opensteer app runs on, a Mac, a Windows PC or a Linux computer, as the Account says it.
 */
export interface MainComputerChoice {
  readonly key: string;
  readonly kind: "mac" | "cloud-computer" | "get-cloud-computer";
  readonly title: string;
  readonly detail: string;
  /** What `mainComputer.change.start` is sent with; null for Get a Cloud Computer. */
  readonly target:
    | { readonly kind: "device"; readonly deviceId: string }
    | { readonly kind: "cloud-computer"; readonly computerId: string }
    | null;
  /** False while it can't be chosen: asleep, not connected, or still getting ready. */
  readonly available: boolean;
  /** The machine, for a Mac: the picture its row draws. */
  readonly machine: MachineSummary | null;
}

/** What an online computer of each platform says, as a Mac always has. */
const onlineWords = {
  macos: "change.macOnline",
  windows: "change.windowsOnline",
  linux: "change.linuxOnline",
} as const;

function isDesktopComputer(machine: MachineSummary): boolean {
  const platform = machine.device?.platform;
  return (
    machine.kind === "computer" &&
    (platform === "macos" || platform === "windows" || platform === "linux") &&
    !machine.phoneDisplay &&
    !isServiceMachine(machine)
  );
}

function computerChoice(machine: MachineSummary): MainComputerChoice {
  const platform = machine.device?.platform;
  const needsUpdate =
    machine.status === "needs-update" ||
    machine.status === "updating" ||
    machine.status === "update-pending";
  const detail = needsUpdate
    ? mainComputerWords("change.macUpdate")
    : isDeviceAsleep(machine)
      ? mainComputerWords("change.macAsleep")
      : machine.status === "online"
        ? mainComputerWords(
            platform === "windows" || platform === "linux"
              ? onlineWords[platform]
              : onlineWords.macos,
          )
        : mainComputerWords("change.macAway");
  return {
    key: machine.id,
    kind: "mac",
    title: machine.name,
    detail,
    target: { kind: "device", deviceId: machine.id },
    available: machine.status === "online",
    machine,
  };
}

/**
 * Where Opensteer can live: each other computer of this Opensteer (one asleep or away can't be
 * chosen until it is back), then a Cloud Computer: the one bought for this Opensteer, else Get a Cloud
 * Computer. Phones are never listed; nor is a Cloud Computer while Opensteer already runs on one.
 */
export function mainComputerChoices(input: {
  readonly machines: readonly MachineSummary[];
  /** The main computer's own machine id, never a choice. */
  readonly mainMachineId: string | null;
  readonly onCloudComputer: boolean;
  /** The Account's Cloud Computers; null when this app can't read them. */
  readonly cloudComputers: readonly CloudComputerView[] | null;
  readonly deploymentId: string | null;
}): readonly MainComputerChoice[] {
  const macs = input.machines
    .filter((machine) => machine.id !== input.mainMachineId && machine.kind !== "home")
    .filter(isDesktopComputer)
    .map(computerChoice)
    .sort((a, b) => Number(b.available) - Number(a.available) || a.title.localeCompare(b.title));
  if (input.onCloudComputer) return macs;
  const bought = (input.cloudComputers ?? []).find(
    (view) =>
      (view.status === "waiting-for-opensteer" || view.status === "preparing") &&
      view.adoptsDeploymentId !== undefined &&
      view.adoptsDeploymentId === input.deploymentId,
  );
  const cloud: MainComputerChoice = bought
    ? {
        key: bought.id,
        kind: "cloud-computer",
        title: mainComputerWords("change.cloud"),
        detail:
          bought.status === "waiting-for-opensteer"
            ? mainComputerWords("change.cloudReady")
            : mainComputerWords("change.cloudPreparing"),
        target: { kind: "cloud-computer", computerId: bought.id },
        available: bought.status === "waiting-for-opensteer",
        machine: null,
      }
    : {
        key: "get-cloud-computer",
        kind: "get-cloud-computer",
        title: mainComputerWords("change.cloudGet"),
        detail: mainComputerWords("change.cloudGetDetail"),
        target: null,
        available: true,
        machine: null,
      };
  return [...macs, cloud];
}

/**
 * What happens when Opensteer moves, in four short lines. A Cloud Computer it moves away from is
 * deleted and its subscription cancelled once the move completes; a Mac stays a device.
 */
export function mainComputerChangeConsequences(input: {
  readonly from: string;
  readonly fromCloudComputer: boolean;
  readonly to: string;
}): readonly string[] {
  return [
    mainComputerWords("change.pause"),
    input.fromCloudComputer
      ? mainComputerWords("change.oldCloud")
      : mainComputerWords("change.oldDevice", { old: input.from }),
    mainComputerWords("change.signIns", { new: input.to }),
    mainComputerWords("change.history"),
  ];
}

/** The name a choice is moved to, as the consequences say it. */
export function mainComputerChoiceName(choice: MainComputerChoice): string {
  return choice.kind === "mac" ? choice.title : mainComputerWords("target.cloud");
}
