import {
  menuBarActivity,
  type MenuBarMachine,
  type MenuBarRecordFacts,
} from "@opensteer/client/computers";
import { idleTaskWork } from "@opensteer/core";
import { taskWorkView } from "@opensteer/client/host";
import type { DesktopRunnerStateSchema, HostApiClient, MachineSummary } from "@opensteer/protocol";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import type { z } from "zod";
import { hostApiData } from "../connections/desktop-host-api.js";

export const homeReadTimeoutMs = 5_000;

export type HomeHost = Pick<
  HostApiClient,
  "attention.get" | "commands.dispatch" | "machines.list" | "personal.shell.get"
>;

export interface HomeRead {
  readonly deploymentId: string;
  /** This Mac's row there; null when the Home lists none for its Runner. */
  readonly machine: MachineSummary | null;
  /** The tasks this Mac's own Home is running, and whether each runs here. */
  readonly tasks: readonly ({
    readonly threadId: string;
    readonly title: string;
    readonly here: boolean;
  } & Pick<MenuBarRecordFacts, "agent">)[];
  readonly runningTasks: readonly string[];
  /** Where this Mac's own Home stands with moving to another computer. */
  readonly mainComputer: MainComputerStatus | null;
}

export function readHomeMachines(host: HomeHost) {
  return host["machines.list"]({}, { signal: AbortSignal.timeout(homeReadTimeoutMs) }).then(
    hostApiData,
  );
}

/**
 * One owner read of a Home: this Mac's row there and, for the Home this Mac
 * hosts, the tasks running on it. Rejects when either read fails, so a caller
 * deciding whether this Mac is idle never mistakes a failed read for none.
 */
export async function readHome(
  host: HomeHost,
  input: {
    readonly deploymentId: string;
    readonly runnerId: string | null;
    readonly environmentId?: string | null;
    readonly hosted: boolean;
    readonly machines?: ReturnType<typeof readHomeMachines>;
  },
): Promise<HomeRead> {
  const signal = () => AbortSignal.timeout(homeReadTimeoutMs);
  const [machines, shell] = await Promise.all([
    input.machines ?? readHomeMachines(host),
    input.hosted ? host["personal.shell.get"]({}, { signal: signal() }).then(hostApiData) : null,
  ]);
  const runnerId = input.runnerId;
  const tasks = (shell?.tasks ?? [])
    .filter(
      (task) =>
        task.status === "running" ||
        task.status === "waiting" ||
        taskWorkView({ work: task.work ?? idleTaskWork }).tone === "working",
    )
    // A connected agent works as itself, never as a task: every task here is the Home's own.
    .map((task) => ({
      threadId: task.id,
      title: task.title,
      here: input.environmentId != null && task.environmentId === input.environmentId,
    }));
  return {
    deploymentId: input.deploymentId,
    machine: runnerId ? (machines.machines.find((row) => isThisMac(row, runnerId)) ?? null) : null,
    tasks,
    runningTasks: tasks.map((task) => task.title.trim() || "Untitled task"),
    mainComputer: shell?.mainComputer ?? null,
  };
}

/** This Mac's own row. It also drives the screen of an iPhone, which is a device of its own. */
export function isThisMac(machine: MachineSummary, runnerId: string): boolean {
  return (
    machine.id === runnerId ||
    machine.selfRunnerId === runnerId ||
    machine.drivers?.some((driver) => driver.role === "self" && driver.runnerId === runnerId) ===
      true
  );
}

export interface ActivitySnapshot {
  /** False when something that may be using this Mac could not be read. */
  readonly known: boolean;
  readonly hostsHome: boolean;
  /** Homes this Mac is a Device of, by name. */
  readonly deviceHomes: readonly string[];
  readonly lines: readonly string[];
}

/** Idle only when everything that could be using this Mac was read and nothing is. */
export function activityIdle(snapshot: ActivitySnapshot): boolean {
  return snapshot.known && snapshot.lines.length === 0;
}

export interface DesktopActivityOptions {
  readonly hostedHome: () => Promise<{
    readonly deploymentId: string;
    readonly runnerId: string | null;
  } | null>;
  readonly deviceHomes: () => Promise<
    readonly {
      readonly deploymentId: string;
      readonly name: string;
      readonly runner: z.infer<typeof DesktopRunnerStateSchema>;
      readonly runnerId: string | null;
    }[]
  >;
  /** Each Home's typed API under that Home's own owner session, selected or not. */
  readonly host: (deploymentId: string) => HomeHost;
  readonly local: () => {
    readonly appSessions: number;
    readonly browserTabs: number;
    /** Runs the Device Runners here are working on. */
    readonly runs?: number;
    /** True while this Mac is carrying Cloud Browser traffic as an exit. */
    readonly browserExitCarrying?: boolean;
    /** Opensteer is on its way to this Mac, and doesn't wait for an update here. */
    readonly movingHere?: boolean;
  };
}

/**
 * What is using this Mac, read fresh, for the two decisions that would stop
 * it: Quit Opensteer's question, and installing an update. Every
 * Home this Mac works for is read, the one it hosts and each one whose Device
 * Runner is running here. A read that failed, or a Home that does not list
 * this Mac's Runner, makes the answer unknown, never idle.
 */
export class DesktopActivity {
  readonly #options: DesktopActivityOptions;

  constructor(options: DesktopActivityOptions) {
    this.#options = options;
  }

  async snapshot(
    options: { readonly blockedDeploymentId?: string | null } = {},
  ): Promise<ActivitySnapshot> {
    let known = true;
    const [hosted, devices] = await Promise.all([
      this.#options.hostedHome(),
      this.#options.deviceHomes(),
    ]);
    // A Home refusing this app's version cannot give it work. Still count local
    // Runner activity, and always read tasks on a Home hosted on this computer.
    const working = devices.filter(
      (home) =>
        home.deploymentId !== hosted?.deploymentId &&
        home.deploymentId !== options.blockedDeploymentId,
    );
    const targets = [
      ...(hosted
        ? [{ deploymentId: hosted.deploymentId, runnerId: hosted.runnerId, hosted: true }]
        : []),
      ...working.map((home) => ({
        deploymentId: home.deploymentId,
        runnerId: home.runnerId,
        hosted: false,
      })),
    ];
    const machines = new Map<string, MenuBarMachine>();
    const runningTasks: string[] = [];
    let moving = false;
    const reads = await Promise.allSettled(
      targets.map((target) => readHome(this.#options.host(target.deploymentId), target)),
    );
    for (const [index, read] of reads.entries()) {
      const target = targets[index]!;
      if (read.status === "rejected") {
        known = false;
        continue;
      }
      // A Runner the Home does not list is one whose work this read cannot see.
      if (!target.runnerId || !read.value.machine) known = false;
      machines.set(target.deploymentId, { machine: read.value.machine });
      runningTasks.push(...read.value.runningTasks);
      moving ||= Boolean(read.value.mainComputer?.change);
    }
    let local: ReturnType<DesktopActivityOptions["local"]>;
    try {
      local = this.#options.local();
    } catch {
      known = false;
      local = { appSessions: 0, browserTabs: 0 };
    }
    const lines = menuBarActivity({ machines, runningTasks, local });
    if ((local.runs ?? 0) > 0)
      lines.push(
        local.runs === 1
          ? "A Device on this Mac is running a task"
          : `Devices on this Mac are running ${local.runs} tasks`,
      );
    if (local.browserExitCarrying) lines.push("This Mac is carrying Cloud Browser traffic");
    // A new version in the middle could be one the other computer cannot take over.
    if (moving) lines.push("Opensteer is moving to another computer");
    if (local.movingHere) lines.push("Opensteer is moving to this Mac");
    return {
      known,
      hostsHome: hosted !== null,
      deviceHomes: devices
        .filter((home) => home.deploymentId !== hosted?.deploymentId)
        .map((home) => home.name),
      lines,
    };
  }
}
