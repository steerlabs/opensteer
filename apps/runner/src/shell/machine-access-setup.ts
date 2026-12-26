import { createId, type ThreadAccessMode } from "@opensteer/core";
import { spawnSupervised, type HarnessProcessLaunchWrapper } from "@opensteer/harness";
import type {
  LiveMachineFacts,
  MachineAccessRunContext,
  MachineAccessRunMachine,
} from "@opensteer/protocol";
import {
  setFileMode,
  setPrivateDirectoryMode,
  setPrivateFileMode,
} from "@opensteer/shared/privateFiles";
import { safeMessage } from "@opensteer/shared/safeMessage";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import type { RunnerLogger } from "../host/host-connection.js";
import type { HostTransport } from "@opensteer/runner-client";
import { ShellRelay } from "./shell-relay.js";
import { shellSentence } from "./shell-transport.js";

const relaySocketPathMaxBytes = 99;
const validationProbeTimeoutMs = 10_000;
const validationProbeOutputMaxBytes = 256 * 1024;

/**
 * What one Run can reach and how its launch directory would be written, decided
 * before anything is created. Its notice is the Run's own; everything else is
 * what an engine's launch directory is built from, and stays fixed for as long
 * as that engine runs.
 */
export interface MachineAccessRoutes {
  readonly clients: { readonly scp?: string; readonly sftp?: string; readonly ssh: string };
  readonly helperBinary: string;
  /** Fitted with the notice, so the notice names exactly what ssh_config addresses. */
  readonly inventory: MachineAccessRunContext;
  readonly notice: string;
  readonly platform: "darwin" | "linux" | "win32";
}

export type MachineAccessPlan = MachineAccessRoutes | MachineAccessUnavailable;

/**
 * An engine's launch directory — shims, ssh_config, known_hosts — and the relay
 * socket in it. The engine's PATH and sandbox are fixed to it when the engine
 * starts, so it lives as long as the engine; its relay is lent to one Run at a
 * time.
 */
export interface MachineAccessSetup {
  readonly environment: Readonly<Record<string, string>>;
  readonly launchDirectory: string;
  readonly relay: Pick<ShellRelay, "bind" | "suspend">;
  /** The exact launch seam the probe went through; the harness must start through the same one. */
  readonly wrapProcessLaunch: HarnessProcessLaunchWrapper;
  /** Ends every connection, stops listening and removes the launch directory. */
  close(): Promise<void>;
}

/**
 * Why a Run has no reachable computers. Each reason becomes one sentence in the
 * model's notice, so the agent can tell the person what actually stands in the
 * way instead of guessing at settings that are already right.
 */
export type MachineAccessUnavailableReason =
  "worker" | "none-reachable" | "platform" | "driver-access-mode" | "no-ssh" | "probe-failed";

export interface MachineAccessUnavailable {
  readonly reason: MachineAccessUnavailableReason;
}

export type MachineAccessOutcome = MachineAccessSetup | MachineAccessUnavailable;

export function isMachineAccessSetup(outcome: MachineAccessOutcome): outcome is MachineAccessSetup {
  return "launchDirectory" in outcome;
}

export function isMachineAccessRoutes(plan: MachineAccessPlan): plan is MachineAccessRoutes {
  return "inventory" in plan;
}

export interface MachineAccessValidationCommand {
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
  /** The Run's Workspace: harness commands start there, so the probe does too. */
  readonly workingDirectory: string;
}

export interface MachineAccessValidationHook {
  execute(command: MachineAccessValidationCommand): Promise<{ readonly stdout: string }>;
}

/**
 * Whether this Run can reach the relay socket. Any engine is eligible on
 * macOS, Linux and Windows — the Runner's launch probe verifies the actual relay
 * socket and `ssh` shim before the engine starts — except a driver whose own
 * command sandbox deterministically blocks AF_UNIX outside `full-access`
 * (`requiresFullAccess: true`, e.g. Codex).
 */
export function machineAccessUnavailableReason(
  platform: NodeJS.Platform,
  accessMode: ThreadAccessMode,
  options?: { readonly requiresFullAccess?: boolean },
): MachineAccessUnavailableReason | undefined {
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") return "platform";
  if (options?.requiresFullAccess && accessMode !== "full-access") return "driver-access-mode";
  return undefined;
}

export function isMachineAccessEligible(
  platform: NodeJS.Platform,
  accessMode: ThreadAccessMode,
  options?: { readonly requiresFullAccess?: boolean },
): boolean {
  return machineAccessUnavailableReason(platform, accessMode, options) === undefined;
}

export async function planMachineAccess(options: {
  readonly accessMode: ThreadAccessMode;
  readonly environment: Readonly<Record<string, string>>;
  readonly helperBinary: string;
  readonly machineAccess: MachineAccessRunContext;
  readonly platform?: NodeJS.Platform;
  readonly requiresFullAccess?: boolean;
}): Promise<MachineAccessPlan> {
  const platform = options.platform ?? process.platform;
  if (options.machineAccess.machines.length === 0) {
    return { reason: "none-reachable" };
  }
  const ineligible = machineAccessUnavailableReason(
    platform,
    options.accessMode,
    options.requiresFullAccess !== undefined
      ? { requiresFullAccess: options.requiresFullAccess }
      : undefined,
  );
  if (ineligible || (platform !== "darwin" && platform !== "linux" && platform !== "win32")) {
    return { reason: ineligible ?? "platform" };
  }
  // What the note lists is what the ssh config addresses: one fitted list
  // feeds both, so the note never names a computer the Run cannot reach.
  const inventory = fitMachineAccessNotice(options.machineAccess);
  if (inventory.machines.length === 0) return { reason: "none-reachable" };
  const path =
    options.environment.PATH ?? (platform === "win32" ? options.environment.Path : undefined);
  const clients = path ? await resolveClientBinaries(path, platform) : undefined;
  if (!clients) return { reason: "no-ssh" };
  return {
    clients,
    helperBinary: resolve(options.helperBinary),
    inventory,
    notice: renderMachineAccessNotice(inventory),
    platform,
  };
}

/**
 * Everything a launch directory is written from, for the warm-engine key: two
 * Runs with the same value can share one engine's launch directory. The route
 * manifest is each fitted computer's alias, Runner and pinned host key; what
 * the note says about a computer — online, shares, commands, forwarding — is
 * the Run's and is left out, since the Host authorizes every connection
 * against the live policy. A launch that could not be set up is its own
 * value, which no plan produces, so the next Run starts a fresh engine.
 */
export function machineAccessLaunchIdentity(plan: MachineAccessPlan | undefined): string {
  if (!plan) return JSON.stringify(null);
  if (!isMachineAccessRoutes(plan)) return JSON.stringify({ unavailable: plan.reason });
  return JSON.stringify({
    clients: [plan.clients.ssh, plan.clients.scp ?? null, plan.clients.sftp ?? null],
    helperBinary: plan.helperBinary,
    platform: plan.platform,
    routes: plan.inventory.machines
      .map((machine) => [machine.alias, machine.runnerId, machine.hostPublicKey])
      .sort((left, right) => (left.join("\n") < right.join("\n") ? -1 : 1)),
  });
}

/** The Runners a Run's relay binding may reach: exactly what its note lists. */
export function machineAccessTargets(plan: MachineAccessRoutes): readonly string[] {
  return plan.inventory.machines.map((machine) => machine.runnerId);
}

export async function setupMachineAccess(options: {
  readonly environment: Readonly<Record<string, string>>;
  readonly hostTransport: HostTransport;
  readonly logger?: RunnerLogger;
  readonly plan: MachineAccessRoutes;
  readonly privateStateRoot: string;
  readonly temporaryDirectory?: string;
  readonly validationHook?: MachineAccessValidationHook;
  /** Where the harness will run, and so where the setup probe runs. */
  readonly workspacePath: string;
  /**
   * How this Run's harness launches a model command under its own command
   * sandbox. The probe goes through it first, then through the Runner's
   * process-launch seam, so what it proves is what a command the model runs
   * will find.
   */
  readonly wrapModelCommand: HarnessProcessLaunchWrapper;
  /** The Runner's process-launch seam for this Run. */
  readonly wrapProcessLaunch: HarnessProcessLaunchWrapper;
}): Promise<MachineAccessOutcome> {
  const { plan } = options;
  const windows = plan.platform === "win32";
  const path = options.environment.PATH ?? (windows ? options.environment.Path : undefined) ?? "";
  let launchDirectory: string | undefined;
  let relay: ShellRelay | undefined;
  try {
    launchDirectory = await mkdtemp(join(options.temporaryDirectory ?? tmpdir(), "opensteer-"));
    await setPrivateDirectoryMode(launchDirectory);
    const canonicalLaunch = await realpath(launchDirectory);
    const canonicalPrivate = await canonicalPath(options.privateStateRoot);
    if (pathContains(canonicalPrivate, canonicalLaunch)) {
      throw new Error("Machine access launch directory resolved inside Runner private state");
    }
    const relaySocket = windows
      ? `opensteer-shell-${randomUUID()}`
      : join(canonicalLaunch, "relay.sock");
    if (!windows && Buffer.byteLength(relaySocket, "utf8") > relaySocketPathMaxBytes) {
      throw new Error("Machine access relay socket path must be shorter than 100 UTF-8 bytes");
    }
    const binDirectory = join(canonicalLaunch, "bin");
    await mkdir(binDirectory, { mode: 0o700 });
    await setPrivateDirectoryMode(binDirectory);
    await access(plan.helperBinary, constants.X_OK);

    const machines = plan.inventory.machines;
    const configPath = join(canonicalLaunch, "ssh_config");
    const knownHostsPath = join(canonicalLaunch, "known_hosts");
    await writePrivateFile(
      configPath,
      renderSshConfig({
        helperBinary: plan.helperBinary,
        knownHostsPath,
        machines,
        platform: plan.platform,
        relaySocket,
      }),
    );
    await writePrivateFile(
      knownHostsPath,
      `${machines.map((machine) => `${machine.runnerId} ${machine.hostPublicKey}`).join("\n")}\n`,
    );
    for (const name of ["ssh", "scp", "sftp"] as const) {
      const binary = plan.clients[name];
      if (!binary) continue;
      if (windows) {
        // OpenSSH and the harness both launch .exe files directly. The
        // helper forwards argv to the real client with this Run's -F file.
        await writePrivateFile(join(canonicalLaunch, `${name}.exe.path`), binary);
        await copyFile(
          plan.helperBinary,
          join(binDirectory, `${name}.exe`),
          constants.COPYFILE_EXCL,
        );
        continue;
      }
      const shim = join(binDirectory, name);
      await writeFile(shim, renderShim(binary, configPath), { mode: 0o700 });
      await setFileMode(shim, 0o700);
    }

    const validationTarget = createId("runner");
    relay = new ShellRelay({
      hostTransport: options.hostTransport,
      socketPath: windows ? `\\\\.\\pipe\\${relaySocket}` : relaySocket,
      validationTarget,
    });
    await relay.start();
    const environment = Object.freeze({
      ...options.environment,
      PATH: `${binDirectory}${delimiter}${path}`,
    });
    // v3.2: one probe for every Runner kind, launched the way the Runner
    // launches harness commands. The test harness may inject its own.
    const validationHook = options.validationHook ?? harnessLaunchValidationHook;
    const { wrapProcessLaunch } = options;
    const relayProbeError = await validateMachineAccessSetup({
      alias: machines[0]?.alias,
      environment,
      helperBinary: plan.helperBinary,
      knownHostsPath,
      proxyTarget: validationTarget,
      relaySocket,
      runnerId: machines[0]?.runnerId,
      validationHook: {
        execute: (command) => {
          const launch = wrapProcessLaunch(
            options.wrapModelCommand({
              args: command.arguments,
              cwd: command.workingDirectory,
              environment: command.environment,
              executable: command.executable,
            }),
          );
          return validationHook.execute({
            arguments: launch.args,
            environment: launch.environment,
            executable: launch.executable,
            workingDirectory: launch.cwd,
          });
        },
      },
      workingDirectory: options.workspacePath,
    });
    // The relay is the judge of the second probe: it answers the request line
    // itself, so a reply of either kind proves the socket was reached from the
    // harness launch surface. Only a probe that never got that far matters.
    if (!relay.validationAnswered) {
      throw (
        relayProbeError ??
        new Error("The harness launch surface did not reach the shell relay socket")
      );
    }
    const activeRelay = relay;
    return {
      close: async () => {
        await activeRelay.close();
        await rm(canonicalLaunch, { force: true, recursive: true });
      },
      environment,
      launchDirectory: canonicalLaunch,
      relay: activeRelay,
      wrapProcessLaunch,
    };
  } catch (error) {
    await relay?.close().catch(() => undefined);
    if (launchDirectory)
      await rm(launchDirectory, { force: true, recursive: true }).catch(() => undefined);
    options.logger?.error("Machine access was not set up for this Run", {
      error: safeMessage(error, { fallback: "Machine access setup failed", singleLine: true }),
    });
    return { reason: "probe-failed" };
  }
}

export function renderSshConfig(options: {
  readonly helperBinary: string;
  readonly knownHostsPath: string;
  readonly machines: readonly MachineAccessRunMachine[];
  readonly relaySocket: string;
  readonly platform?: NodeJS.Platform;
}): string {
  const windows = (options.platform ?? process.platform) === "win32";
  const blocks = options.machines.map((machine) => {
    const proxyCommand = windows
      ? `${sshToken(options.helperBinary.replaceAll("\\", "/"))} ssh-proxy --relay ${sshToken(options.relaySocket)} %h`
      : `${shellQuote(escapeSshTokens(options.helperBinary))} ssh-proxy --relay ${shellQuote(
          escapeSshTokens(options.relaySocket),
        )} %h`;
    return [
      `Host ${machine.alias}`,
      `  HostName ${machine.runnerId}`,
      "  User opensteer",
      `  ProxyCommand ${proxyCommand}`,
      `  UserKnownHostsFile ${sshToken(windows ? options.knownHostsPath.replaceAll("\\", "/") : options.knownHostsPath)}`,
      "  StrictHostKeyChecking yes",
      "  CheckHostIP no",
      "  IdentitiesOnly yes",
      "  IdentityFile none",
      "  IdentityAgent none",
      "  PreferredAuthentications none",
      "  BatchMode yes",
      "  ControlMaster no",
      "  ControlPath none",
      "  ControlPersist no",
      "  ForwardAgent no",
      "  ForwardX11 no",
      "  ClearAllForwardings no",
      "  RequestTTY no",
      "  ServerAliveInterval 15",
      "  ServerAliveCountMax 3",
      windows ? "  GlobalKnownHostsFile none" : "  GlobalKnownHostsFile /dev/null",
      "  KnownHostsCommand none",
      "  VerifyHostKeyDNS no",
      "  UpdateHostKeys no",
      "  HostKeyAlgorithms ssh-ed25519",
      "  CanonicalizeHostname no",
    ].join("\n");
  });
  const patterns = [...options.machines.map((machine) => `!${machine.alias}`), "*"].join(",");
  blocks.push(`Match originalhost ${patterns}\n  Include ~/.ssh/config`);
  return `${blocks.join("\n\n")}\n`;
}

export function renderShim(realBinary: string, configPath: string): string {
  return `#!/bin/sh\nexec ${doubleQuotedShell(realBinary)} -F ${doubleQuotedShell(configPath)} "$@"\n`;
}

const bytesPerGb = 1024 ** 3;

function formatGb(bytes: number): string {
  const gb = bytes / bytesPerGb;
  if (gb < 10) {
    const rounded = Math.round(gb * 10) / 10;
    return rounded < 10 ? (Number.isInteger(rounded) ? `${rounded}` : rounded.toFixed(1)) : "10";
  }
  return `${Math.round(gb)}`;
}

/** Terse live facts for one computer in the per-Run notice; unknown fields are omitted. */
export function formatLiveMachineFacts(live: LiveMachineFacts): string {
  const cpus = live.cpuCount === 1 ? "1 CPU" : `${live.cpuCount} CPUs`;
  const parts = [
    `${formatGb(live.memoryAvailableBytes)} of ${formatGb(live.memoryTotalBytes)} GB memory free`,
    live.loadAverage1m === undefined
      ? cpus
      : `load ${Math.round(live.loadAverage1m * 10) / 10} on ${cpus}`,
    live.runningTasks === 1 ? "1 task running" : `${live.runningTasks} tasks running`,
  ];
  if (live.power) {
    if (live.power.source === "battery") {
      parts.push(
        live.power.batteryPercent !== undefined
          ? `on battery ${live.power.batteryPercent}%`
          : "on battery",
      );
    } else {
      parts.push(
        live.power.batteryPercent !== undefined
          ? `plugged in ${live.power.batteryPercent}%`
          : "plugged in",
      );
    }
  }
  return parts.join(", ");
}

function formatCallerSentence(callerMachineName: string, live?: LiveMachineFacts): string {
  return live
    ? `This Run is on ${callerMachineName} (${formatLiveMachineFacts(live)}).`
    : `This Run is on ${callerMachineName}.`;
}

const awayAgentHome =
  "This Run works in a working folder on this computer. The Agent home (AGENTS.md, memory/, skills/, the person's files, published apps) is";
const awayAgentHomeUnreachableSentence = `${awayAgentHome} on the Home computer, which this Run cannot reach.`;

/**
 * Where the Agent home is, for a Run away from the Home computer: the Home's entry when it is
 * listed, and otherwise that this Run cannot reach it (not granted, offline past the list, left
 * off for space or with no ssh here: each means no address for it this Run).
 */
function renderAwayAgentHomeSentence(context: MachineAccessRunContext): string | undefined {
  if (context.callerIsHome !== false) return undefined;
  const home = context.machines.find((machine) => machine.home);
  if (!home) return awayAgentHomeUnreachableSentence;
  const location = home.agentHomePath
    ? `${home.agentHomePath} on ${home.alias}`
    : `on ${home.alias}`;
  return `${awayAgentHome} ${location}: read and write it there over ssh.`;
}

/**
 * What the model reads when no computer is reachable. It is stated rather than
 * omitted because a resumed conversation may still hold an earlier Run's list,
 * and only an explicit replacement can retire it.
 */
export function noReachableComputersNotice(
  callerMachineName: string,
  options?: {
    readonly callerIsHome?: boolean;
    readonly live?: LiveMachineFacts;
  },
): string {
  const line = `${formatCallerSentence(callerMachineName, options?.live)} ${machineAccessUnavailableSentence("none-reachable")}`;
  return options?.callerIsHome === false ? `${line}\n${awayAgentHomeUnreachableSentence}` : line;
}

/**
 * The largest note a Run may carry. Codex accepts a per-turn context value of
 * at most 1,000 tokens, which it estimates at four bytes each and truncates
 * from the middle beyond that; a note cut in the middle would name computers
 * the Run cannot address or lose the guidance at its end. Whole machines are
 * dropped and counted instead, the way the Host fits the list to its own
 * transport budget.
 */
export const machineAccessNoticeMaxBytes = 3 * 1024;

// Folder details must not let one computer consume the entire Run's inventory.
// Keep complete paths: a shortened path would name a different resource.
const machineNoticeSharesMaxBytes = 512;
const machineNoticeSharesMaxCount = 3;

function renderMachineNoticeShares(shares: MachineAccessRunMachine["shares"]): string {
  if (shares.length === 0) return "no shared folders";
  const listed: string[] = [];
  let bytes = 0;
  for (const share of shares) {
    const entry = `${share.path} (${share.mode === "read" ? "read-only" : "read-write"})`;
    const size = Buffer.byteLength(entry, "utf8") + (listed.length > 0 ? 2 : 0);
    if (
      listed.length >= machineNoticeSharesMaxCount ||
      bytes + size > machineNoticeSharesMaxBytes
    ) {
      continue;
    }
    listed.push(entry);
    bytes += size;
  }
  const omitted = shares.length - listed.length;
  const summary =
    omitted > 0 ? `${omitted} shared ${omitted === 1 ? "folder" : "folders"} not listed` : "";
  return [listed.length > 0 ? `shares ${listed.join(", ")}` : "", summary]
    .filter(Boolean)
    .join("; ");
}

/**
 * What the macOS grant means for the commands the agent is about to write.
 *
 * Only a Mac has the gate, so only a Mac says anything: a clause on a Linux
 * computer would describe a setting that does not exist there. When it is off,
 * the clause says protected data may be unavailable without claiming that this
 * one permission is the only macOS gate on every protected location.
 */
function renderMachineNoticeFullAccess(machine: MachineAccessRunMachine): string {
  if (machine.platform !== "darwin" || machine.fullDiskAccess === null) return "";
  return machine.fullDiskAccess
    ? "; macOS Full Disk Access on"
    : `; macOS Full Disk Access off (some protected data may be unavailable; computerId ${machine.runnerId})`;
}

function findLastDropIndex(machines: readonly MachineAccessRunMachine[]): number {
  for (let index = machines.length - 1; index >= 0; index -= 1) {
    if (!machines[index]?.home) return index;
  }
  return machines.length - 1;
}

/**
 * Live facts as wide as a large computer's, measured in place of the real ones when choosing
 * which computers fit, so the choice depends on which computers report facts, never on their
 * numbers.
 */
const liveFactsRoom: LiveMachineFacts = {
  cpuCount: 128,
  loadAverage1m: 100.5,
  memoryAvailableBytes: 1000.5 * bytesPerGb,
  memoryTotalBytes: 1024 * bytesPerGb,
  power: { batteryPercent: 100, source: "battery" },
  runningTasks: 100,
};

/**
 * Fits the note under its cap. Which computers are kept is decided with room for live facts
 * (`liveFactsRoom`) rather than the facts themselves, so the routes (and the warm-engine key,
 * `machineAccessLaunchIdentity`) never change because a number did: computers are dropped whole
 * from the end, the Home computer last. Facts wider than that room are then left off (other
 * computers' from the end, the Home's, then this Run's own) only while the note would not fit.
 */
export function fitMachineAccessNotice(context: MachineAccessRunContext): MachineAccessRunContext {
  const fits = (candidate: MachineAccessRunContext) =>
    Buffer.byteLength(renderMachineAccessNotice(candidate), "utf8") <= machineAccessNoticeMaxBytes;
  const withoutLive = ({ live: _live, ...machine }: MachineAccessRunMachine) => machine;
  const withRoom = (machine: MachineAccessRunMachine) =>
    machine.live ? { ...machine, live: liveFactsRoom } : machine;
  const machines = [...context.machines];
  let omittedMachines = context.omittedMachines;
  const snapshot = (
    listed: readonly MachineAccessRunMachine[],
    live: LiveMachineFacts | undefined,
  ): MachineAccessRunContext => ({
    ...(context.callerIsHome !== undefined ? { callerIsHome: context.callerIsHome } : {}),
    callerMachineName: context.callerMachineName,
    ...(live !== undefined ? { live } : {}),
    machines: [...listed],
    omittedMachines,
  });
  while (
    machines.length > 0 &&
    !fits(snapshot(machines.map(withRoom), context.live && liveFactsRoom))
  ) {
    // Drop non-Home machines from the end first so an away Run keeps the Home computer
    // and its Agent home path as long as anything fits.
    machines.splice(findLastDropIndex(machines), 1);
    omittedMachines += 1;
  }
  let callerLive = context.live;
  const listed = [...machines];
  const order = [
    ...listed.flatMap((machine, index) => (machine.home ? [] : [index])).reverse(),
    ...listed.flatMap((machine, index) => (machine.home ? [index] : [])),
  ];
  for (const index of order) {
    if (fits(snapshot(listed, callerLive))) return snapshot(listed, callerLive);
    if (listed[index]?.live) listed[index] = withoutLive(listed[index]);
  }
  if (!fits(snapshot(listed, callerLive))) callerLive = undefined;
  return snapshot(listed, callerLive);
}

/**
 * One sentence per reason, written for the person the agent will relay it to.
 * Nothing here names a setting to change on the target computer: when a Run
 * cannot reach anything, the cause is on this Runner or in this Run.
 */
export function machineAccessUnavailableSentence(reason: MachineAccessUnavailableReason): string {
  switch (reason) {
    case "worker":
      return "Machine access is unavailable on a temporary worker.";
    case "none-reachable":
      return "No other computers are reachable from this Run. Nothing in the opensteer:computers skill applies.";
    case "platform":
      return "This Runner's operating system cannot reach other computers.";
    case "driver-access-mode":
      return "This AI engine reaches other computers only in Full access mode, and this Run is not in it; a new Run in Full access can.";
    case "no-ssh":
      return "This Runner has no ssh client on its PATH.";
    case "probe-failed":
      return "This Runner could not reach its own shell relay, so no computer is addressable this Run.";
  }
}

export function renderMachineAccessNotice(
  context: MachineAccessRunContext,
  unavailable?: MachineAccessUnavailableReason,
): string {
  if (context.machines.length === 0 && context.omittedMachines === 0) {
    const notice = noReachableComputersNotice(context.callerMachineName, {
      ...(context.callerIsHome !== undefined ? { callerIsHome: context.callerIsHome } : {}),
      ...(context.live !== undefined ? { live: context.live } : {}),
    });
    return unavailable === "worker"
      ? `${notice} ${machineAccessUnavailableSentence(unavailable)}`
      : notice;
  }
  const away = renderAwayAgentHomeSentence(context);
  const lines = [
    formatCallerSentence(context.callerMachineName, context.live),
    ...(away ? [away] : []),
    context.machines.length === 0
      ? `No computers are listed for access from this Run.${
          unavailable ? ` ${machineAccessUnavailableSentence(unavailable)}` : ""
        }`
      : "Other computers you can reach over SSH (ssh, scp, sftp, rsync, git as usual; no interactive terminal, so run non-interactive commands):",
    ...context.machines
      .toSorted(
        (a, b) =>
          (a.home ? 0 : 1) - (b.home ? 0 : 1) ||
          (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0),
      )
      .map((machine) => {
        const platform =
          machine.platform === "darwin"
            ? "macOS"
            : machine.platform === "win32"
              ? "Windows"
              : "Linux";
        const status =
          machine.status === "online"
            ? "online"
            : machine.status === "asleep"
              ? "asleep, connecting wakes it"
              : machine.lastSeenAt
                ? "offline"
                : "never seen";
        const details = [
          platform,
          status,
          ...(machine.home ? ["Home computer"] : []),
          ...(machine.live ? [formatLiveMachineFacts(machine.live)] : []),
        ].join(", ");
        // A command reaches every file of the account, and so do sftp and scp beside it.
        const shares = machine.commands
          ? "all files"
          : renderMachineNoticeShares(
              machine.platform === "win32"
                ? machine.shares.map((share) => ({
                    ...share,
                    path: `/${share.path.replaceAll("\\", "/")}`,
                  }))
                : machine.shares,
            );
        return `- ${machine.alias} (${details}): ${shares}; commands ${machine.commands ? "allowed" : "off"}; port forwarding ${machine.forwarding ? "allowed" : "off"}${renderMachineNoticeFullAccess(machine)}.`;
      }),
  ];
  if (context.omittedMachines > 0) {
    lines.push(
      context.omittedMachines === 1
        ? "…and 1 more computer is not listed and cannot be addressed this Run."
        : `…and ${context.omittedMachines} more computers are not listed and cannot be addressed this Run.`,
    );
  }
  lines.push(
    "Paths are absolute or relative to that computer's home. Commands run as that computer's Opensteer account. A refusal means the owner's access settings said no, not that your command was wrong. Sessions end when your Run ends. Details: the opensteer:computers skill.",
  );
  return lines.join("\n");
}

/**
 * Proves the launch surface the harness will actually use: `ssh` resolves the
 * managed alias through the shim, and the helper reaches the relay socket. The
 * `ssh -G` probe must succeed outright; the relay probe's verdict belongs to
 * the relay, so its failure is returned rather than thrown.
 */
async function validateMachineAccessSetup(options: {
  readonly alias: string | undefined;
  readonly environment: Readonly<Record<string, string>>;
  readonly helperBinary: string;
  readonly knownHostsPath: string;
  readonly proxyTarget: string;
  readonly relaySocket: string;
  readonly runnerId: string | undefined;
  readonly validationHook: MachineAccessValidationHook;
  readonly workingDirectory: string;
}): Promise<Error | undefined> {
  if (!options.alias || !options.runnerId) throw new Error("Machine access has no managed alias");
  const result = await options.validationHook.execute({
    arguments: ["-G", options.alias],
    environment: options.environment,
    executable: "ssh",
    workingDirectory: options.workingDirectory,
  });
  const config = parseSshG(result.stdout);
  if (
    config.hostname !== options.runnerId ||
    !config.proxycommand?.includes("ssh-proxy") ||
    resolve(config.userknownhostsfile ?? "") !== resolve(options.knownHostsPath)
  ) {
    throw new Error("OpenSSH did not resolve the managed machine configuration as expected");
  }
  try {
    await options.validationHook.execute({
      arguments: ["ssh-proxy", "--relay", options.relaySocket, options.proxyTarget],
      environment: options.environment,
      executable: options.helperBinary,
      workingDirectory: options.workingDirectory,
    });
    return undefined;
  } catch (error) {
    return error instanceof Error
      ? error
      : new Error(safeMessage(error, { fallback: "The shell relay probe failed" }));
  }
}

/**
 * The production probe (v3.2). It is a child process launched exactly the way
 * the Runner launches harness commands — the same supervisor, the same
 * allowlisted environment with the launch bin directory first on PATH, and the
 * Run's Workspace as its working directory — so what it proves is what the
 * harness itself will find. Every Runner kind uses it; only the test harness
 * substitutes another.
 */
export const harnessLaunchValidationHook: MachineAccessValidationHook = {
  execute: async (command) => {
    const supervised = spawnSupervised({
      args: command.arguments,
      cwd: command.workingDirectory,
      environment: command.environment,
      executable: command.executable,
      maxOutputBytes: validationProbeOutputMaxBytes,
      signal: AbortSignal.timeout(validationProbeTimeoutMs),
    });
    // Nothing is piped in, and the relay proxy copies stdin until it ends.
    supervised.child.stdin?.end();
    const [stdout, stderr, exit] = await Promise.allSettled([
      collectProbeOutput(supervised.stdout),
      collectProbeOutput(supervised.stderr),
      supervised.exited,
    ]);
    if (exit.status === "rejected") {
      throw new Error(
        shellSentence(
          safeMessage(exit.reason, {
            fallback: "The setup probe could not start",
            singleLine: true,
          }),
          "The setup probe could not start",
        ),
      );
    }
    if (exit.value.code !== 0) {
      const detail = stderr.status === "fulfilled" ? stderr.value.trim().split("\n").at(-1) : "";
      throw new Error(
        `${command.executable} ${command.arguments[0] ?? ""} failed during machine access setup${
          detail ? `: ${detail}` : ""
        }`,
      );
    }
    return { stdout: stdout.status === "fulfilled" ? stdout.value : "" };
  },
};

async function collectProbeOutput(stream: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveClientBinaries(
  path: string,
  platform: NodeJS.Platform,
): Promise<{ readonly scp?: string; readonly sftp?: string; readonly ssh: string } | undefined> {
  const [ssh, scp, sftp] = await Promise.all([
    findExecutable(platform === "win32" ? "ssh.exe" : "ssh", path),
    findExecutable(platform === "win32" ? "scp.exe" : "scp", path),
    findExecutable(platform === "win32" ? "sftp.exe" : "sftp", path),
  ]);
  if (!ssh) return undefined;
  return {
    ...(scp ? { scp } : {}),
    ...(sftp ? { sftp } : {}),
    ssh,
  };
}

async function findExecutable(name: string, path: string): Promise<string | undefined> {
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    const candidate = resolve(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue through PATH exactly as a shell would.
    }
  }
  return undefined;
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

function pathContains(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

async function writePrivateFile(path: string, contents: string): Promise<void> {
  await writeFile(path, contents, { mode: 0o600 });
  await setPrivateFileMode(path);
}

function sshToken(value: string): string {
  assertSingleLinePath(value);
  return `"${escapeSshTokens(value).replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

function escapeSshTokens(value: string): string {
  assertSingleLinePath(value);
  return value.replace(/%/gu, "%%");
}

function shellQuote(value: string): string {
  assertSingleLinePath(value);
  return `'${value.replace(/'/gu, `'"'"'`)}'`;
}

function doubleQuotedShell(value: string): string {
  assertSingleLinePath(value);
  return `"${value.replace(/[\\"$`]/gu, "\\$&")}"`;
}

function assertSingleLinePath(value: string): void {
  if (/[\0\r\n]/u.test(value)) throw new Error("Machine access paths must fit on one line");
}

function parseSshG(output: string): Readonly<Record<string, string>> {
  const parsed: Record<string, string> = {};
  for (const line of output.split(/\r?\n/u)) {
    const space = line.indexOf(" ");
    if (space > 0) parsed[line.slice(0, space)] ??= line.slice(space + 1);
  }
  return parsed;
}
