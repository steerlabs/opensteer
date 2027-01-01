import {
  cantOpenText,
  supportEmail,
  type CantOpenReason,
  type CantOpenText,
  type CloudComputerView,
  type Opensteer,
} from "@opensteer/control-plane-protocol";
import { clientDisplayName } from "../feedback/client-issue.js";
import { localTrafficReset } from "./cloud-computer-copy.js";
import { DeviceIdSchema, resolveHostHomeKind } from "@opensteer/core";
import type { HostSnapshot } from "../host/client.js";
import { canRespondToRequests } from "../host/host-connection.js";
import { hostsDeployment, shouldOfferDeviceApps } from "./computers.js";
import { lendsOnlyItsBrowser } from "@opensteer/protocol";
import { mainComputerDevices, type MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { mutationIdempotencyKey } from "../host/rpc-result.js";

/**
 * The main computer as a person reads it on every app: Export, changing it, the move, and
 * Opensteer paused. Web and phone both read these words, so they say the same thing.
 */
export const mainComputerCopy = {
  label: "Your agents run on",
  "export.title": "Export",
  "export.detail":
    "Download your tasks and your Agent home folder. Files you keep outside that folder and unsent drafts aren’t included. Save those files separately and copy drafts from each device. Keep the download private. Don’t share it.",
  "export.action": "Download",
  "export.running": "Preparing…",
  "export.phone": "Export from a computer",
  "deletion.exportFirst":
    "Export doesn’t include files you keep outside Agent home or unsent drafts. Keep the download private. Don’t share it. Deleting can’t be undone.",
  "switch.cloud": "Cloud Computer",
  "switch.action": "Switch",
  "switch.stop": "Stop switch",
  "switch.stopCopying": "Stop copying",
  "switch.stopHere": "{stop}. Your agents stay on {computer}.",
  "switch.copying": "Copying your files",
  "switch.battery": "Paused on battery",
  "switch.network": "Paused on this network",
  "switch.unmeasured": "Copying files · You can keep working",
  "switch.measured": "Switches in about {time}",
  "switch.signIn": "Check Opensteer on {computer}",
  "switch.waitsForSignIn":
    "{engines} isn’t signed in on {computer}. Tasks that use it wait until you sign in there.",
  "switch.waitForSignIns":
    "{engines} aren’t signed in on {computer}. Tasks that use them wait until you sign in there.",
  "switch.now": "Switching · Agents paused",
  "switch.stopping": "Stopping…",
  "switch.stoppingDetail": "Waiting for your account to confirm.",
  "switch.title": "Computer switch",
  "switch.cantCheck": "Can’t check the switch right now.",
  "switch.full": "Couldn’t switch. Free up space on {computer}.",
  "switch.failed": "Couldn’t switch. Everything is still on {computer}.",
  "switch.silent":
    "Couldn’t switch. The other computer stopped answering. Everything is still on {computer}.",
  "switch.gone":
    "Couldn’t switch. The other computer was signed out or removed. Everything is still on {computer}. Sign in there and switch again.",
  "switch.sameName":
    "Couldn’t switch. “{one}” and “{other}” have the same name on the other computer. Rename one of them in your agents’ folder, then switch again.",
  "switch.olderCloud":
    "Everything is still on {computer}. Try switching again after your Cloud Computer updates automatically.",
  "switch.resting": "Switching to {target}.",
  "switch.paused": "Agents are paused.",
  "switch.pause.minute": "{agents} pause for about a minute.",
  "switch.pause.minutes": "{agents} pause for a few minutes.",
  "switch.pause.long":
    "Agents on the original computer have been paused for about {minutes} minutes. This is taking longer than usual. The switch keeps your saved work.",
  "switch.pause.stop": "Choose “{stop}” in Devices to resume there if your account confirms.",
  "switch.done": "Your agents run on {computer} now.",
  "switch.here": "Run your agents here",
  "switch.asleep": "Wake it to switch",
  "switch.away": "Wake it and open Opensteer to switch",
  "switch.update": "Update Opensteer on it to switch",
  "switch.leavesCloud": "Switch to {computer}?",
  "switch.leavesCloudDetail":
    "Your task history moves to {computer}. {pause}{off}. Its subscription ends, and unused time isn’t refunded. {stays} You can’t use them until you come back to it: restart the subscription within 30 days. After that, they can be deleted.",
  "switch.leavesGivenCloudDetail": `Your task history moves to {computer}. {pause}{off}. {stays} Write to us at ${supportEmail} before you switch: at the moment you may not be able to come back to it. What stays there can be deleted after 30 days.`,
  "switch.leavesUnknownCloudDetail":
    "Your task history moves to {computer}. {pause}{off}. {stays} We couldn’t check billing. If you were given this Cloud Computer, you may not be able to come back to it. Check Cloud Computer settings before you switch.",
  "switch.stays":
    "Its browser with your sign-ins, and files outside your agents’ folder, stay there.",
  // A browser of the computer's own ends with the switch: nothing brings its sign-ins back.
  "switch.staysOwnBrowser":
    "Sites you signed in to in its browser stay behind. You sign in again on the new one. Files outside your agents’ folder stay there.",
  "switch.toOwnBrowser":
    "Sites you signed in to in the browser on {computer} stay behind. You sign in again on the new one.",
  "switch.cloudOff": "Your Cloud Computer turns off",
  "switch.cloudOffEnds": "Your Cloud Computer turns off, and programs still running on {them} end",
  "switch.cloudOffEndsKept":
    "Your Cloud Computer turns off, even with {setting} on, and programs still running on {them} end",
  "starting.title": "Starting your Cloud Computer.",
  "starting.detail": "Your agents begin as soon as it’s ready.",
  "continue.action": "Continue on {main}",
  "continue.detail": "It goes on there with its messages so far.",
  "continue.detailFolder":
    "It goes on there with its messages so far. The files in {folder} stay on {old}.",
  "continue.watch":
    "Its automation starts there too. If it is still running on {old}, it stops there once {old} is back, so until then it can run on both.",
  "continue.watchUnknown":
    "If it has an automation that runs all the time, that starts there too. It may still be running on {old}, and stops there once {old} is back, so until then it can run on both.",
  "paused.title": "Opensteer is paused",
  "paused.detail":
    "It can’t reach your account right now, so it isn’t starting tasks or automations. It continues by itself when it can.",
  "paused.detailElsewhere":
    "Opensteer was started on a copy of this computer and runs there now, so it isn’t starting tasks or automations here. Restart Opensteer on this computer to use it here instead.",
  "paused.detailClock":
    "Check this computer’s date and time. Opensteer isn’t starting tasks or automations until they’re right, then it continues by itself.",
  "moveHere.download": "Your files didn’t arrive intact, even after copying them again.",
  "moveHere.space":
    "This computer needs at least {size} free to finish. Free up space and this continues by itself.",
  "moveHere.spaceUnknown":
    "This computer is out of space. Free up space and this continues by itself.",
  "moveHere.start":
    "Opensteer can’t be set up on this computer yet, and keeps trying. If its folder is on another disk, connect that disk. If this doesn’t clear up, restart this computer.",
  "moveHere.account":
    "Can’t reach the computer Opensteer switches from, or your account. Keep that computer on and awake. Opensteer keeps trying.",
  "moveHere.title": "Switching to this computer…",
  "moveHere.signIn": "Sign in to Opensteer to finish switching",
  "moveHere.signInAction": "Sign in",
  "moveHere.inBrowser": "Finish signing in to Opensteer in your browser",
  "moveHere.openAgain": "Open again",
  "moveHere.update": "Update Opensteer on this computer to finish. It continues after the update.",
  "moveHere.tryAgain": "Try again",
  "notice.moveStopped": "Opensteer stays where it was. Nothing on this computer changed.",
  "target.cloud": "your Cloud Computer",
  "target.thisComputer": "this computer",
  "target.unknown": "another computer",
  "target.other": "Another computer",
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

/** What a switch to this computer waits for, in one sentence; null while it goes on. */
export function moveHereProblemLine(move: {
  readonly problem: "sign-in" | "update" | "download" | "space" | "start" | "account" | null;
  /** For `space`: how much it needs, when known. */
  readonly neededBytes?: number | null | undefined;
}): string | null {
  const { neededBytes, problem } = move;
  if (!problem) return null;
  if (problem === "space")
    return neededBytes
      ? mainComputerWords("moveHere.space", { size: byteSize(neededBytes) })
      : mainComputerWords("moveHere.spaceUnknown");
  return mainComputerWords(`moveHere.${problem === "sign-in" ? "signIn" : problem}`);
}

/** Where Opensteer is moving or moved to, as a sentence names it. */
export function mainComputerTargetName(target: MainComputerStatus["target"]): string {
  if (!target) return mainComputerWords("target.unknown");
  return target.kind === "mac" ? target.name : mainComputerWords("target.cloud");
}

/** Opensteer paused, or restored from a backup and waiting for its owner's word. */
export interface MainComputerPausedView {
  readonly restoreId?: string;
  readonly title: string;
  readonly detail: string;
}

const backupTime = (at: string) =>
  new Date(at).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });

export function restoredBackupLine(at: string): string {
  return `Restored from a backup taken ${backupTime(at)}`;
}

/** A link alone cannot tell us when, or even whether, this task or message existed. */
export function missingWorkAfterRestore(at: string | undefined): string | undefined {
  return at
    ? `Opensteer was restored from a backup taken ${backupTime(at)}. Tasks and messages created between the backup and the restore are missing.`
    : undefined;
}

export function mainComputerPaused(
  status: MainComputerStatus | null | undefined,
): MainComputerPausedView | null {
  if (status?.state !== "waiting-to-confirm") return null;
  if (status.restoreId)
    return {
      restoreId: status.restoreId,
      title: "Restored from a backup",
      detail: `${status.restoredFrom ? `This backup is from about ${backupTime(status.restoredFrom)}. Anything newer is missing. ` : ""}Resume starts queued tasks, future schedules and new messages. Review queued tasks first. Connect your agents and the Chrome extension again.`,
    };
  return {
    title: mainComputerWords("paused.title"),
    detail: mainComputerWords(
      status.startedElsewhere
        ? "paused.detailElsewhere"
        : status.clockWrong
          ? "paused.detailClock"
          : "paused.detail",
    ),
  };
}

/** The computer Opensteer can switch to, or is switching to: its row in Devices on every app. */
export interface MainComputerSwitchView {
  /** "Cloud Computer", "Studio Mac" */
  readonly name: string;
  readonly cloud: boolean;
  readonly line: string | null;
  /** Agents rest: it happens now. */
  readonly now: boolean;
  /** The Account has explained why a new switch cannot start. */
  readonly blocked?: true;
  /** What Switch switches to; null once it was pressed. */
  readonly target: Extract<MainComputerTarget, { kind: "cloud-computer" }> | null;
  /**
   * What Stop ends: a switch, or files that only go ahead (`copying`). By name, so that it never ends
   * one that began after this was drawn; older Homes give none. Null while nothing goes on, or it is
   * stopping.
   */
  readonly stops: { readonly copying: boolean; readonly startedAt?: string | undefined } | null;
}

/** Whether this Opensteer's own computer runs its own browser, which ends when Opensteer leaves. */
const hasOwnBrowser = (machines: HostSnapshot["machines"]) =>
  machines.some(({ allowedModules }) => lendsOnlyItsBrowser(allowedModules));

/** "a minute", "20 minutes", "an hour", "2 hours" */
function spokenTime(minutes: number): string {
  if (minutes < 60) return minutes === 1 ? "a minute" : `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours === 1 ? "an hour" : `${hours} hours`;
}

/**
 * `computer` is the name of the one the agents run on now. `signIns` is which AI isn't signed
 * in on the other one (`signInsAfterSwitch`), said for as long as Switch can be pressed; so is that
 * sites need signing in again, where this Opensteer runs on a computer with its own browser
 * (`machines`), or the Account says (`computers`) that the other one has.
 */
export function mainComputerSwitch(
  status: MainComputerStatus | null | undefined,
  computer: string,
  signIns?: string | null,
  account?: {
    readonly deploymentId?: string | null | undefined;
    readonly computers: readonly CloudComputerView[] | undefined;
    readonly machines?: HostSnapshot["machines"] | undefined;
  },
): MainComputerSwitchView | null {
  if (!status || (status.state !== "ok" && status.state !== "moving")) return null;
  const { change, startedAt, target, waitingCloudComputer: waiting } = status;
  // `moving` is the Home's own word that agents rest, whatever step it is at.
  const now = status.state === "moving";
  if (change || now) {
    const stopping = change?.step === "stopping";
    const copying = change?.step === "backing-up" ? change : undefined;
    const minutes = copying?.minutesLeft;
    const name =
      target?.kind === "mac"
        ? target.name
        : mainComputerWords(target ? "switch.cloud" : "target.other");
    return {
      name,
      cloud: target?.kind === "cloud-computer",
      line: stopping
        ? mainComputerWords("switch.stopping")
        : now
          ? mainComputerWords("switch.now")
          : copying?.waitsForTarget
            ? mainComputerWords("switch.signIn", { computer: name })
            : minutes
              ? mainComputerWords("switch.measured", { time: spokenTime(minutes) })
              : mainComputerWords("switch.unmeasured"),
      now: now && !stopping,
      target: null,
      stops: change && !stopping ? { copying: false, startedAt } : null,
    };
  }
  // The Account may have withdrawn an offer since the Home's last lease. An
  // already admitted move (including files going ahead) keeps its controls.
  if (account?.deploymentId && !startedAt && waiting?.copied === undefined) {
    const destination = account.computers?.find(
      (one) =>
        one.adoptsDeploymentId === account.deploymentId &&
        (!waiting || one.id === waiting.computerId),
    );
    if (destination?.status === "needs_attention" && !destination.reasonCode)
      return {
        name: mainComputerWords("switch.cloud"),
        cloud: true,
        line: destination.reason,
        blocked: true,
        now: false,
        target: null,
        stops: null,
      };
  }
  if (!waiting) return null;
  const { computerId } = waiting;
  const copying = waiting.copied !== undefined && waiting.copied < 1;
  const stayed = mainComputerStayedLine(status, computer);
  const sites =
    (hasOwnBrowser(account?.machines ?? []) ||
      account?.computers?.some(({ id, ownBrowser }) => ownBrowser && id === computerId)) &&
    mainComputerWords("switch.toOwnBrowser", { computer });
  const again = [signIns, sites].filter(Boolean).join(" ");
  const line =
    stayed ?? (copying && mainComputerWords(`switch.${waiting.waitingFor ?? "copying"}`));
  return {
    name: mainComputerWords("switch.cloud"),
    cloud: true,
    line: [line, again].filter(Boolean).join(stayed ? " " : " · ") || null,
    now: false,
    target: { kind: "cloud-computer", computerId },
    stops: copying ? { copying, startedAt } : null,
  };
}

/**
 * The other computers a page lists: the one Opensteer switches to has its row beside the main one
 * meanwhile. The status only names it, so where two have that name both stay.
 */
export function besideSwitch<Row>(
  status: MainComputerStatus | null | undefined,
  rows: readonly Row[],
  nameOf: (row: Row) => string,
): readonly Row[] {
  const view = mainComputerSwitch(status, "");
  const named = view && !view.cloud ? rows.filter((row) => nameOf(row) === view.name) : [];
  return named.length === 1 ? rows.filter((row) => row !== named[0]) : rows;
}

/** The words on Stop: of a switch that was pressed, or of files that only go ahead. */
export const mainComputerStopLabel = (stops: NonNullable<MainComputerSwitchView["stops"]>) =>
  mainComputerWords(stops.copying ? "switch.stopCopying" : "switch.stop");

/** Stop, of a switch that was pressed or of files that only go ahead. */
export function mainComputerStopCommand({
  startedAt,
}: NonNullable<MainComputerSwitchView["stops"]>) {
  return {
    ...(startedAt ? { startedAt } : {}),
    type: "mainComputer.change.cancel" as const,
    idempotencyKey: mutationIdempotencyKey("main-computer-change-cancel"),
  };
}

/** How long agents pause in a switch, where the Home knows it. */
const pauseWords = ({ pause }: MainComputerStatus, agents: string) =>
  pause ? mainComputerWords(`switch.pause.${pause}`, { agents }) : null;

function switchPauseDetail(
  status: MainComputerStatus,
  pauseStart: number | undefined,
  now: number,
): string {
  // The switch itself may have been copying for hours while agents could still work.
  const elapsed =
    status.pausedForMs !== undefined && pauseStart !== undefined ? now - pauseStart : undefined;
  if (elapsed === undefined || !Number.isFinite(elapsed) || elapsed <= 90_000)
    return pauseWords(status, "Agents") ?? mainComputerWords("switch.paused");

  const minutes = Math.round(elapsed / 60_000);
  const waited = mainComputerWords("switch.pause.long", { minutes });
  const stops = mainComputerSwitch(status, "")?.stops;
  if (!stops) return waited;
  const stop = mainComputerStopLabel(stops);
  return `${waited} ${mainComputerWords("switch.pause.stop", { stop })}`;
}

/** The one line above every message box while agents can't work, and for no other time. */
export function mainComputerNotice(
  snapshot: Pick<
    HostSnapshot,
    | "connection"
    | "environments"
    | "identityConfig"
    | "loadedResources"
    | "machines"
    | "mainComputer"
    | "mainComputerPauseStart"
    | "network"
    | "session"
  >,
  now = performance.now(),
  options?: { readonly live?: boolean },
): MainComputerPausedView | null {
  const status = snapshot.mainComputer;
  if (status?.state === "moving") {
    if (options?.live === false || !canRespondToRequests(snapshot))
      return {
        title: mainComputerWords("switch.title"),
        detail: mainComputerWords("switch.cantCheck"),
      };
    if (status.change?.step === "stopping")
      return {
        title: mainComputerWords("switch.stopping"),
        detail: mainComputerWords("switch.stoppingDetail"),
      };
    return {
      title: mainComputerWords("switch.resting", { target: mainComputerTargetName(status.target) }),
      detail: switchPauseDetail(status, snapshot.mainComputerPauseStart, now),
    };
  }
  const paused = mainComputerPaused(status);
  if (paused) return paused;
  const arriving = snapshot.environments.some(
    ({ filesArriving, managedWorkspace }) => filesArriving && managedWorkspace,
  );
  return cloudComputerStarting(snapshot) || arriving
    ? { title: mainComputerWords("starting.title"), detail: mainComputerWords("starting.detail") }
    : null;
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
    (!snapshot.mainComputer ||
      (snapshot.mainComputer.state === "ok" && snapshot.mainComputer.change === null))
  );
}

/** Why the last switch ended by itself; null after any other, and once a new one starts. */
export function mainComputerStayedLine(
  status: MainComputerStatus | null | undefined,
  computer: string,
): string | null {
  if (!status?.stayed) return null;
  if (status.stayed.cloudComputerIsOlder)
    return mainComputerWords("switch.olderCloud", { computer });
  if (status.stayed.targetGone) return mainComputerWords("switch.gone", { computer });
  if (status.stayed.targetSilent) return mainComputerWords("switch.silent", { computer });
  if (status.stayed.sameName) {
    const [one, other] = status.stayed.sameName;
    return mainComputerWords("switch.sameName", { one, other });
  }
  return status.stayed.reason === "disk-full"
    ? mainComputerWords("switch.full", { computer })
    : mainComputerWords("switch.failed", { computer });
}

type MainComputerTarget =
  | { readonly kind: "device"; readonly deviceId: string }
  | { readonly kind: "cloud-computer"; readonly computerId: string };

export function mainComputerChangeCommand(target: MainComputerTarget) {
  return {
    idempotencyKey: mutationIdempotencyKey("main-computer-change"),
    type: "mainComputer.change.start" as const,
    target:
      target.kind === "device"
        ? { kind: "device" as const, deviceId: DeviceIdSchema.parse(target.deviceId) }
        : target,
  };
}

/** Run your agents here, on the own page of every computer Opensteer can switch to. */
export interface RunAgentsHereView {
  /** What has to happen on it first; null once Switch can be pressed. */
  readonly line: string | null;
  readonly target: Extract<MainComputerTarget, { kind: "device" }>;
  /** Asked before the switch, for the only one that ends something. */
  readonly question: { readonly title: string; readonly detail: string } | null;
}

/** That it turns off, and what ends with it: nothing more where nothing can run on its Linux. */
function cloudTurnsOff(cloud: CloudComputerView | null): string {
  const linux = cloud?.status === "ready" ? cloud.workspace : undefined;
  // Asleep, its programs are only frozen. Never started, failed or turned off by hand, it has none.
  const holds =
    linux?.state === "stopped"
      ? linux.autoWake
      : linux && linux.state !== "available" && linux.state !== "failed";
  if (!cloud || !linux || !holds) return mainComputerWords("switch.cloudOff");
  const extra = linux.activeWorkers;
  return mainComputerWords(linux.alwaysOn ? "switch.cloudOffEndsKept" : "switch.cloudOffEnds", {
    setting: cloud.personalLinux ? "Keep computer running" : "Keep Linux running",
    them: extra ? `it and on ${extra} extra ${extra === 1 ? "computer" : "computers"}` : "it",
  });
}

export function runAgentsHere(
  snapshot: Pick<HostSnapshot, "identityConfig" | "machines" | "mainComputer" | "loadedResources">,
  machineId: string,
  /** The Cloud Computer it leaves, where the app knows it. */
  cloud: CloudComputerView | null = null,
): RunAgentsHereView | null {
  const status = snapshot.mainComputer;
  if (status?.state !== "ok" || status.change || !shouldOfferDeviceApps(snapshot)) return null;
  const machine = snapshot.machines.find(({ id }) => id === machineId);
  const device = machine && mainComputerDevices([machine])[0];
  if (!device) return null;
  const pause = pauseWords(status, "Your agents");
  return {
    line: device.state === "ready" ? null : mainComputerWords(`switch.${device.state}`),
    target: { kind: "device", deviceId: device.deviceId },
    question:
      resolveHostHomeKind(snapshot.identityConfig) === "cloud-computer"
        ? {
            title: mainComputerWords("switch.leavesCloud", { computer: machine.name }),
            detail: mainComputerWords(
              !cloud
                ? "switch.leavesUnknownCloudDetail"
                : cloud.given
                  ? "switch.leavesGivenCloudDetail"
                  : "switch.leavesCloudDetail",
              {
                computer: machine.name,
                pause: pause ? `${pause} ` : "",
                off: cloudTurnsOff(cloud),
                stays: mainComputerWords(
                  hasOwnBrowser(snapshot.machines) ? "switch.staysOwnBrowser" : "switch.stays",
                ),
              },
            ),
          }
        : null,
  };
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
  locale?: string,
): CantOpenText & { readonly cantOpen: CantOpenReason } {
  const cantOpen = cantOpenReason(known);
  return {
    ...cantOpenText(cantOpen, known.kind, {
      cloudReason: known.cloudReason
        ? localTrafficReset(known.cloudReason, locale)
        : known.cloudReason,
      name: { start: clientDisplayName(name, "computer", true), within: clientDisplayName(name) },
    }),
    cantOpen,
  };
}
