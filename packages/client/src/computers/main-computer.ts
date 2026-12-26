import {
  cantOpenText,
  type CantOpenReason,
  type CantOpenText,
  type CloudComputerView,
  type Opensteer,
} from "@opensteer/control-plane-protocol";
import type { MachineSummary } from "@opensteer/protocol";
import type { FollowingWork, MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { accessList } from "../access/copy.js";
import { clientDisplayName } from "../feedback/client-issue.js";
import { DeviceIdSchema, resolveHostHomeKind } from "@opensteer/core";
import type { HostSnapshot } from "../host/client.js";
import { hostsDeployment } from "./computers.js";
import { mainComputerDevices } from "@opensteer/protocol/personal-sync";
import { mutationIdempotencyKey } from "../host/rpc-result.js";

/**
 * The main computer as a person reads it on every app: Export, changing it, the move, and
 * Opensteer paused. Web and phone both read these words, so they say the same thing.
 */
export const mainComputerCopy = {
  label: "Your agents run on",
  change: "Change…",
  "export.title": "Export",
  "export.detail": "Download everything in your Opensteer",
  "export.action": "Download",
  "export.running": "Preparing…",
  "export.phone": "Export from a computer",
  "deletion.exportFirst": "Download everything in your Opensteer first. Deleting can’t be undone.",
  "change.title": "Change where your agents run",
  "change.lead": "Where should your agents run?",
  "change.macOnline": "Mac · Awake",
  "change.windowsOnline": "Windows · Awake",
  "change.linuxOnline": "Linux · Awake",
  "change.macAsleep": "Asleep. Wake it to choose it.",
  "change.macAway": "Asleep. Wake it and open Opensteer on it to choose it.",
  "change.macUpdate": "Update Opensteer on it to choose it.",
  "change.cloud": "Cloud Computer",
  "change.cloudReady": "Ready for Opensteer",
  "change.cloudPreparing": "Getting ready. You can choose it soon.",
  "change.cloudGet": "Get a Cloud Computer",
  "change.cloudGetDetail": "Always on, even when your computer sleeps",
  "change.noMacs": "Add another computer to Devices to move Opensteer there.",
  "change.whatHappens": "What happens",
  "change.pause":
    "Your files go first, while you work. Then agents pause and running tasks stop until Opensteer has moved. Keep both computers on until it’s done.",
  "change.oldDevice":
    "{old} becomes one of your devices and keeps its own saved passwords and cards.",
  "change.oldCloud":
    "Your Cloud Computer is turned off and its subscription ends. Its browser, its Linux workspace and its files are kept for 30 days, in case you move back. After that they’re deleted for good.",
  "change.signIns":
    "AI sign-ins stay on each computer, so you may be asked to sign in to Claude, ChatGPT or Gemini again on {new}.",
  "change.work.some": "Moving along: {work}. Each task goes on with its messages so far.",
  "change.work.any": "Your tasks and automations move along and go on with their messages so far.",
  "change.stays": "Staying on {old}: {work}, for the files in {folders} there.",
  "change.stays.any": "Those that work in a folder of their own on {old} stay there.",
  "ready.title": "Your Cloud Computer is ready",
  "ready.detail":
    "Recent changes copy first, then running tasks stop. Allow a minute or two for Opensteer to switch. Sign in to your AI accounts there once.",
  "ready.switch": "Switch",
  "ready.prepare": "Get it ready",
  "ready.move": "Move Opensteer",
  "ready.stop": "Stop",
  "ready.offer": "Get your Cloud Computer ready?",
  "ready.explain":
    "Copy Opensteer’s files to your Cloud Computer while you work. This can slow your connection. You have 7 days to switch. Stop in Devices keeps files already copied and doesn’t cancel your subscription.",
  "ready.later": "Not now",
  "ready.copyingTitle": "Getting your Cloud Computer ready",
  "ready.copying": "Copying your files there while you work · {percent}%",
  "starting.title": "Your Cloud Computer is starting",
  "starting.detail": "You can start tasks when it’s ready. This goes away by itself.",
  "continue.action": "Continue on {main}",
  "continue.detail": "It goes on there with its messages so far.",
  "continue.detailFolder":
    "It goes on there with its messages so far. The files in {folder} stay on {old}.",
  "continue.watch":
    "Its automation starts there too. If it is still running on {old}, it stops there once {old} is back, so until then it can run on both.",
  "continue.watchUnknown":
    "If it has an automation that runs all the time, that starts there too. It may still be running on {old}, and stops there once {old} is back, so until then it can run on both.",
  "change.move": "Move Opensteer",
  "change.moving": "Moving…",
  "change.phone": "Change it from a computer",
  "move.title": "Moving to {target}…",
  "move.preparing": "Getting ready",
  "move.copying": "Copying your files while you work · {percent}%",
  "move.packing": "Packing up · {percent}%",
  "move.waiting": "Waiting for {target} · keep both on",
  "move.stopping": "Stopping…",
  "move.stop": "Stop",
  "move.stopTitle": "Stop moving Opensteer?",
  "move.stopDetail": "Opensteer stays on {name}.",
  "move.held": "You may need to send again after the move.",
  "moved.title": "Opensteer now runs on {target}. This computer is one of your devices.",
  "stayed.disk-full":
    "Opensteer didn’t move: the disk of the computer it runs on is full. Free up space there, then move it again.",
  "stayed.write-failed":
    "Opensteer didn’t move: something kept it from finishing. Check that both computers are on, connected and up to date, then move it again.",
  "stayed.archive-refused":
    "Opensteer didn’t move: your Opensteer account didn’t accept the copy. Move it again.",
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
    "This computer needs at least {size} free to finish. Free up space and this continues by itself.",
  "moveHere.spaceUnknown":
    "This computer is out of space. Free up space and this continues by itself.",
  "moveHere.start":
    "Opensteer can’t be set up on this computer yet, and keeps trying. If its folder is on another disk, connect that disk. If this doesn’t clear up, restart this computer.",
  "moveHere.account":
    "Can’t reach the computer Opensteer is moving from, or your account. Keep that computer on and awake. Opensteer keeps trying.",
  "moveHere.copying": "Copying Opensteer to this computer",
  "moveHere.settingUp": "Setting it up here",
  "moveHere.starting": "Starting it",
  "moveHere.keepOn":
    "Keep both computers on while Opensteer copies. If one sleeps or Opensteer quits, this continues when it’s back.",
  "moveHere.signIn": "Sign in again to keep going",
  "moveHere.update": "Update Opensteer on this computer to finish. It continues after the update.",
  "moveHere.tryAgain": "Try again",
  "moveHere.cancel": "Cancel",
  "notice.moveStopped": "Opensteer didn’t move to this computer. Nothing on this computer changed.",
  "target.cloud": "your Cloud Computer",
  "target.thisComputer": "this computer",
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
   * The honest step: "Getting ready", "Copying your files while you work · 40%", "Packing up · 40%",
   * "Waiting for Studio Mac · keep both on".
   */
  readonly step: string;
  /** Stop stays offered while the move can still be stopped. */
  readonly canStop: boolean;
  /** What a message, task or approval sent meanwhile says; null while everything goes on as usual. */
  readonly held: string | null;
}

export interface MainComputerPausedView {
  readonly restoreId?: string;
  readonly kind: "paused";
  readonly title: string;
  readonly detail: string;
  readonly held: string;
}

/** Opensteer is moving or paused: what replaces the card and sits where tasks start. */
export type MainComputerHoldView = MainComputerMoveView | MainComputerPausedView;

const backupTime = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

export function mainComputerHold(
  status: MainComputerStatus | null | undefined,
): MainComputerHoldView | null {
  if (!status) return null;
  if (status.restoreId && status.state === "waiting-to-confirm")
    return {
      kind: "paused",
      restoreId: status.restoreId,
      title: "Restored from a backup",
      detail: `${status.restoredFrom ? `This backup is from about ${backupTime(status.restoredFrom)}. Anything newer is missing. ` : ""}Resume starts queued tasks, future schedules and new messages. Review queued tasks first. Agents and devices must reconnect separately.`,
      held: "Opensteer is paused after a restore. Resume in Devices when you’re ready.",
    };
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
        ? mainComputerWords(change.whileWorking ? "move.copying" : "move.packing", {
            percent: Math.round(change.fraction * 100),
          })
        : change.step === "waiting-for-other-computer"
          ? mainComputerWords("move.waiting", { target })
          : mainComputerWords("move.stopping");
  const working = change?.step === "backing-up" && change.whileWorking === true;
  return {
    kind: "moving",
    title: mainComputerWords("move.title", { target }),
    step,
    canStop: change !== null && change.step !== "stopping",
    held: working ? null : mainComputerWords("move.held"),
  };
}

/**
 * Opensteer on a Cloud Computer whose own computer hasn't come yet, as in its first minute or right
 * after a move: everything can be read, and nothing can run. False once it came, asleep or not.
 */
export function cloudComputerStarting(
  snapshot: Pick<HostSnapshot, "identityConfig" | "loadedResources" | "machines" | "mainComputer">,
): boolean {
  return (
    resolveHostHomeKind(snapshot.identityConfig) === "cloud-computer" &&
    snapshot.loadedResources.includes("machine") &&
    !snapshot.machines.some(hostsDeployment) &&
    snapshot.mainComputer?.state !== "moved" &&
    mainComputerHold(snapshot.mainComputer) === null
  );
}

/** The Cloud Computer that waits for this Opensteer; null while none does, or it is moving. */
export function waitingCloudComputer(
  status: MainComputerStatus | null | undefined,
): NonNullable<MainComputerStatus["waitingCloudComputer"]> | null {
  return status?.waitingCloudComputer ?? null;
}

export type WaitingCloudAction = "prepare" | "switch" | "move" | "stop";

export function waitingCloudComputerCommand(action: WaitingCloudAction, computerId: string) {
  if (action === "stop")
    return {
      type: "mainComputer.change.cancel" as const,
      copyTo: computerId,
      idempotencyKey: mutationIdempotencyKey("stop-copy"),
    };
  if (action === "prepare")
    return {
      type: "mainComputer.change.prepare" as const,
      computerId,
      idempotencyKey: mutationIdempotencyKey("prepare-cloud-computer"),
    };
  const move = mainComputerChangeCommand({ kind: "cloud-computer", computerId });
  return action === "switch" ? { ...move, ifReady: true as const } : move;
}

/** Only a Home that offers preparation can receive Get it ready. */
export function waitingCloudComputerView({
  copied,
  preparation,
  waitingFor,
}: NonNullable<MainComputerStatus["waitingCloudComputer"]>): {
  readonly action: Exclude<WaitingCloudAction, "stop"> | null;
  readonly canStop: boolean;
  readonly title: string;
  readonly detail: string;
} {
  if (preparation === "available")
    return {
      action: "prepare",
      canStop: false,
      title: mainComputerWords("ready.offer"),
      detail: mainComputerWords("ready.explain"),
    };
  if (waitingFor)
    return {
      action: null,
      canStop: true,
      title: "Copy paused",
      detail:
        waitingFor === "battery"
          ? "Copying continues when you plug your Mac into power."
          : "Copying continues when your Mac has a network without a data limit.",
    };
  if (preparation === "stopping")
    return {
      action: null,
      canStop: false,
      title: mainComputerWords("move.stopping"),
      detail: "Opensteer stays here. Files already copied stay on your Cloud Computer.",
    };
  if (copied === undefined)
    return {
      action: "move",
      canStop: false,
      title: mainComputerWords("ready.title"),
      detail: mainComputerWords("change.pause"),
    };
  if (copied >= 1)
    return {
      action: "switch",
      canStop: true,
      title: mainComputerWords("ready.title"),
      detail: mainComputerWords("ready.detail"),
    };
  return {
    action: null,
    canStop: true,
    title: mainComputerWords("ready.copyingTitle"),
    detail: mainComputerWords("ready.copying", { percent: Math.floor(copied * 100) }),
  };
}

/** Why the last move ended by itself; null after any other, and once a new one starts. */
export function mainComputerStayedLine(
  status: MainComputerStatus | null | undefined,
): string | null {
  return status?.stayed ? mainComputerWords(`stayed.${status.stayed.reason}`) : null;
}

/** Said once on the computer Opensteer moved away from; null anywhere else. */
export function mainComputerMovedLine(
  status: MainComputerStatus | null | undefined,
): string | null {
  if (status?.state !== "moved") return null;
  return mainComputerWords("moved.title", { target: mainComputerTargetName(status.target) });
}

/**
 * Where Opensteer could live instead: a choice in Change where your agents run. `mac` is any computer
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

export function mainComputerChangeCommand(target: NonNullable<MainComputerChoice["target"]>) {
  return {
    idempotencyKey: mutationIdempotencyKey("main-computer-change"),
    type: "mainComputer.change.start" as const,
    target:
      target.kind === "device"
        ? { kind: "device" as const, deviceId: DeviceIdSchema.parse(target.deviceId) }
        : target,
  };
}

type MoveDevice = NonNullable<FollowingWork["devices"]>[number];

function computerChoice(machine: MachineSummary, state: MoveDevice["state"]): MainComputerChoice {
  const platform = machine.device?.platform;
  const detail =
    state === "update"
      ? mainComputerWords("change.macUpdate")
      : state === "asleep"
        ? mainComputerWords("change.macAsleep")
        : state === "ready"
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
    available: state === "ready",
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
  readonly devices?: FollowingWork["devices"];
  /** The main computer's own machine id, never a choice. */
  readonly mainMachineId: string | null;
  readonly onCloudComputer: boolean;
  /** The Account's Cloud Computers; null when this app can't read them. */
  readonly cloudComputers: readonly CloudComputerView[] | null;
  readonly deploymentId: string | null;
  /** The one the Home says is ready, for an app that can't read the Account's. */
  readonly waitingCloudComputerId?: string | null;
}): readonly MainComputerChoice[] {
  const machines = new Map(input.machines.map((machine) => [machine.id, machine]));
  const macs = (input.devices ?? mainComputerDevices(input.machines))
    .flatMap(({ deviceId, state }) => {
      const machine = machines.get(deviceId);
      return machine && machine.id !== input.mainMachineId ? [computerChoice(machine, state)] : [];
    })
    .sort((a, b) => Number(b.available) - Number(a.available) || a.title.localeCompare(b.title));
  if (input.onCloudComputer) return macs;
  const bought = (input.cloudComputers ?? []).find(
    (view) =>
      (view.status === "waiting-for-opensteer" || view.status === "preparing") &&
      view.adoptsDeploymentId !== undefined &&
      view.adoptsDeploymentId === input.deploymentId,
  );
  const waiting = bought ? null : (input.waitingCloudComputerId ?? null);
  const cloud: MainComputerChoice = waiting
    ? {
        key: waiting,
        kind: "cloud-computer",
        title: mainComputerWords("change.cloud"),
        detail: mainComputerWords("change.cloudReady"),
        target: { kind: "cloud-computer", computerId: waiting },
        available: true,
        machine: null,
      }
    : bought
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
 * What happens when Opensteer moves, in a few short lines. A Cloud Computer it moves away from is
 * deleted and its subscription cancelled once the move completes; a Mac stays a device.
 */
export function mainComputerChangeConsequences(input: {
  readonly from: string;
  readonly fromCloudComputer: boolean;
  readonly to: string;
  /** What the Home counted; null until it did, or when it can't. */
  readonly work: FollowingWork | null;
}): readonly string[] {
  return [
    mainComputerWords("change.pause"),
    ...followingWorkLines(input.from, input.work),
    input.fromCloudComputer
      ? mainComputerWords("change.oldCloud")
      : mainComputerWords("change.oldDevice", { old: input.from }),
    mainComputerWords("change.signIns", { new: input.to }),
  ];
}

function followingWorkLines(old: string, work: FollowingWork | null): readonly string[] {
  if (!work)
    return [mainComputerWords("change.work.any"), mainComputerWords("change.stays.any", { old })];
  const moving = countedWork(work);
  const staying = countedWork(work.staying);
  return [
    ...(moving ? [mainComputerWords("change.work.some", { work: moving })] : []),
    ...(staying
      ? [
          mainComputerWords("change.stays", {
            work: staying,
            old,
            folders: accessList(work.staying.folders),
          }),
        ]
      : []),
  ];
}

/** "12 tasks and 1 automation"; null for none. */
function countedWork(work: { readonly tasks: number; readonly automations: number }) {
  const counted = (n: number, word: string) =>
    n === 0 ? [] : [`${n} ${word}${n === 1 ? "" : "s"}`];
  const parts = [...counted(work.tasks, "task"), ...counted(work.automations, "automation")];
  return parts.length > 0 ? parts.join(" and ") : null;
}

/** The name a choice is moved to, as the consequences say it. */
export function mainComputerChoiceName(choice: MainComputerChoice): string {
  return choice.kind === "mac" ? choice.title : mainComputerWords("target.cloud");
}

/**
 * Why the account's Opensteer can't be opened, when only part of it is known: paused when
 * Opensteer was signed out there; else the reason the account's list gave (`opensteerDestination`);
 * else what it runs on says: a Cloud Computer isn't responding, a server can't be reached, and a
 * person's computer is asleep. A Cloud Computer or a server is never called asleep.
 */
function cantOpenReason(why: CantOpenFacts): CantOpenReason {
  if (why.signedOut === true) return "paused";
  return why.cantOpen ?? guessedCantOpen[why.kind];
}

/** What an app knows of why the account's Opensteer can't be opened. */
interface CantOpenFacts {
  readonly cantOpen?: CantOpenReason | null | undefined;
  readonly kind: Opensteer["kind"];
  readonly signedOut?: boolean | null | undefined;
  /** What a stopped Cloud Computer's own page says of it (`cloudComputerReasonSentence`). */
  readonly cloudReason?: string | null | undefined;
}

/** Why one can't open when nothing said, from what it runs on alone. */
const guessedCantOpen = {
  cloud: "not-responding",
  computer: "asleep",
  server: "unreachable",
} as const satisfies Record<Opensteer["kind"], CantOpenReason>;

/**
 * What every app says while the account's Opensteer can't be opened: the website's words
 * (`cantOpenText`), from why (`cantOpenReason`) and what it runs on, with the computer named as
 * this app safely can. The reason it settled on comes back too, so the screen can offer what
 * helps with it.
 */
export function cantOpenWords(
  name: string | null | undefined,
  known: CantOpenFacts,
): CantOpenText & { readonly cantOpen: CantOpenReason } {
  const cantOpen = cantOpenReason(known);
  return {
    ...cantOpenText(cantOpen, known.kind, {
      cloudReason: known.cloudReason,
      name: { start: clientDisplayName(name, "computer", true), within: clientDisplayName(name) },
    }),
    cantOpen,
  };
}
