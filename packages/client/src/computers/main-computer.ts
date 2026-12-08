import type { CloudComputerView } from "@opensteer/control-plane-protocol";
import type { MachineSummary } from "@opensteer/protocol";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { isServiceMachine } from "./computers.js";
import { isDeviceAsleep } from "./devices.js";

/**
 * The main computer as a person reads it on every app: its backups, changing it, the move, and
 * Opensteer paused. Web and phone both read these words, so they say the same thing.
 */
export const mainComputerCopy = {
  label: "Main computer",
  change: "Change…",
  "backup.never": "Not backed up yet",
  "backup.running": "Backing up…",
  "backup.done": "Backed up {time}",
  "backup.now": "Back up now",
  "backup.title": "Backups",
  "backup.detail":
    "Backed up {time} to Opensteer. Encrypted. Kept so you can restore on a new computer.",
  "backup.detailNever":
    "Not backed up yet. Backups go to Opensteer, encrypted, so you can restore on a new computer.",
  "backup.detailRunning":
    "Backing up to Opensteer now. Encrypted. Kept so you can restore on a new computer.",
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
  "change.macAsleep": "Asleep. Wake it to choose it.",
  "change.macAway": "Not connected. Open Opensteer on it to choose it.",
  "change.macUpdate": "Update Opensteer on it to choose it.",
  "change.cloud": "Cloud Computer",
  "change.cloudReady": "Ready for Opensteer",
  "change.cloudPreparing": "Getting ready. You can choose it soon.",
  "change.cloudGet": "Get a Cloud Computer",
  "change.cloudGetDetail": "Always on, even when your Mac sleeps",
  "change.noMacs": "Add another Mac to Devices to move Opensteer there.",
  "change.whatHappens": "What happens",
  "change.pause": "Agents pause and running tasks stop while Opensteer moves.",
  "change.oldDevice":
    "{old} becomes one of your devices and keeps its own saved passwords and cards.",
  "change.oldCloud": "Your Cloud Computer is deleted and its subscription ends.",
  "restore.secretsStay": "Saved passwords and cards stay on {old}.",
  "restore.cloudDeleted":
    "Saved passwords and cards aren’t restored. Your Cloud Computer is deleted with them, and its subscription ends.",
  "change.signIns":
    "AI sign-ins stay on each computer, so you may be asked to sign in to Claude, ChatGPT or Gemini again on {new}.",
  "change.history": "Tasks from before the move stay as history.",
  "change.move": "Move Opensteer",
  "change.moving": "Moving…",
  "change.phone": "Change it from a computer",
  "move.title": "Moving to {target}…",
  "move.preparing": "Getting ready",
  "move.backingUp": "Backing up · {percent}%",
  "move.waiting": "Waiting for {target}",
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
  "moveHere.account": "Can’t reach your account right now. Opensteer keeps trying.",
  "moveHere.copying": "Copying Opensteer to this Mac",
  "moveHere.settingUp": "Setting it up here",
  "moveHere.starting": "Starting it",
  "moveHere.keepOn":
    "Keep this Mac on. If it sleeps or Opensteer quits, this continues when it’s back.",
  "moveHere.signIn": "Sign in again to keep going",
  "moveHere.update": "Update Opensteer on this Mac to finish. It continues after the update.",
  "moveHere.tryAgain": "Try again",
  "moveHere.cancel": "Cancel",
  "notice.moveStopped": "Opensteer didn’t move to this Mac. Nothing on this Mac changed.",
  "notice.restoreStopped": "Opensteer wasn’t restored on this Mac. Nothing on this Mac changed.",
  "notice.restoreFailed": "Opensteer couldn’t restore here. Try again.",
  "notice.restoreBlocked":
    "Opensteer can’t restore here yet: another account’s Opensteer is still moving to this Mac. Sign in with that account to finish or cancel it.",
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
 * starting here, or the account out of reach.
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

/** "just now", "5 minutes ago", "2 hours ago", "3 days ago", else the day: "on Sep 16". */
export function backupTimeAgo(iso: string, now = new Date()): string {
  const at = new Date(iso).getTime();
  if (!Number.isFinite(at)) return "";
  const minutes = Math.floor(Math.max(0, now.getTime() - at) / 60_000);
  const count = (value: number, unit: string) => `${value} ${unit}${value === 1 ? "" : "s"} ago`;
  if (minutes < 1) return "just now";
  if (minutes < 60) return count(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return count(hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 7) return count(days, "day");
  return `on ${new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
}

/** "Backed up 2 hours ago", "Backing up…" or "Not backed up yet". */
export function mainComputerBackupLine(
  status: Pick<MainComputerStatus, "backingUp" | "lastBackupAt">,
  now = new Date(),
): string {
  if (status.backingUp) return mainComputerWords("backup.running");
  const time = status.lastBackupAt ? backupTimeAgo(status.lastBackupAt, now) : "";
  return time ? mainComputerWords("backup.done", { time }) : mainComputerWords("backup.never");
}

/** The Account's Backups line: when, where, and why it is kept. */
export function mainComputerBackupDetail(
  status: Pick<MainComputerStatus, "backingUp" | "lastBackupAt">,
  now = new Date(),
): string {
  if (status.backingUp) return mainComputerWords("backup.detailRunning");
  const time = status.lastBackupAt ? backupTimeAgo(status.lastBackupAt, now) : "";
  return time
    ? mainComputerWords("backup.detail", { time })
    : mainComputerWords("backup.detailNever");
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
  /** The honest step: "Getting ready", "Backing up · 40%", "Waiting for Studio Mac". */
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
      : change.step === "backing-up"
        ? mainComputerWords("move.backingUp", { percent: Math.round(change.fraction * 100) })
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

/** Where Opensteer could live instead: a choice in Change main computer. */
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

function isMac(machine: MachineSummary): boolean {
  return (
    machine.kind === "computer" &&
    machine.device?.platform === "macos" &&
    !machine.phoneDisplay &&
    !isServiceMachine(machine)
  );
}

function macChoice(machine: MachineSummary): MainComputerChoice {
  const needsUpdate =
    machine.status === "needs-update" ||
    machine.status === "updating" ||
    machine.status === "update-pending";
  const detail = needsUpdate
    ? mainComputerWords("change.macUpdate")
    : isDeviceAsleep(machine)
      ? mainComputerWords("change.macAsleep")
      : machine.status === "online"
        ? mainComputerWords("change.macOnline")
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
 * Where Opensteer can live: each other Mac of this Opensteer (one asleep or away can't be chosen
 * until it is back), then a Cloud Computer: the one bought for this Opensteer, else Get a Cloud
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
    .filter(isMac)
    .map(macChoice)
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

/**
 * What Restore does to the computer Opensteer ran on: a backup carries no saved passwords or
 * cards, so they stay on a Mac; a Cloud Computer is deleted once the restore completes, with them.
 */
export function mainComputerRestoreConsequence(input: {
  readonly from: string;
  readonly fromCloudComputer: boolean;
}): string {
  return input.fromCloudComputer
    ? mainComputerWords("restore.cloudDeleted")
    : mainComputerWords("restore.secretsStay", { old: input.from });
}

/** The name a choice is moved to, as the consequences say it. */
export function mainComputerChoiceName(choice: MainComputerChoice): string {
  return choice.kind === "mac" ? choice.title : mainComputerWords("target.cloud");
}
