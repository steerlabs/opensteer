import { terminationGraceMs, killSettleMs } from "./termination.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { readFile, readdir, readlink } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  isEngineQuestion,
  runningSupervisedProcesses,
  type HarnessProcessLaunch,
  type HarnessProcessLaunchWrapper,
  type RunningSupervisedProcess,
} from "@opensteer/harness";
import type { LinuxExecutionCgroups } from "./execution-cgroup.js";

const execFileAsync = promisify(execFile);

/**
 * Names the execution a process belongs to. A process inherits it from the
 * launch the Runner wrapped and passes it on to everything it starts, including
 * descendants that leave its process group. A descendant that drops it is
 * still found below one that carries it.
 */
export const executionScopeVariable = "OPENSTEER_EXECUTION_SCOPE";

/**
 * On Linux prefer ending a command over the engine waiting for its result, and either
 * over the Runner. Descendants inherit the score, so only a command launched through
 * this wrapper can be distinguished from its engine. A failed write must never prevent
 * a launch. The shell execs the target in place.
 */
export function withMemoryPressureScore(
  launch: HarnessProcessLaunch,
  score: 500 | 1000,
  shell = "/bin/sh",
): HarnessProcessLaunch {
  return {
    ...launch,
    executable: shell,
    args: [
      "-c",
      `{ echo ${score} > /proc/self/oom_score_adj; } 2>/dev/null; exec "$@"`,
      "opensteer-execution",
      launch.executable,
      ...launch.args,
    ],
  };
}

const pollMs = 100;
/** Far beyond what a loaded computer needs, and short enough for someone who waits. */
const listAnswerMs = 20_000;

/**
 * `unknown`: something of the execution survived even SIGKILL. `unverifiable`:
 * this platform cannot list an execution's processes at all.
 */
export type TerminationProof = "proven" | "unknown" | "unverifiable";

export const RunnerShutdownProofSchema = z.strictObject({
  bootId: z.string().regex(/^rbt_[a-zA-Z0-9_-]+$/u),
  termination: z.enum(["proven", "unknown", "unverifiable"]),
  processIdentities: z.array(z.string()),
  unconfirmedScopes: z.array(z.string()).default([]),
});
export type RunnerShutdownProof = z.infer<typeof RunnerShutdownProofSchema>;

/**
 * Stop must let the worker drain its modules and prove containment before
 * forcing it to exit. The shell helper alone allows seven seconds, followed
 * by the five-second process sweep and time to send the receipt.
 */
export const runnerShutdownProofTimeoutMs = 15_000;

export async function confirmRunnerShutdown(
  dataDirectory: string,
  proof?: Pick<RunnerShutdownProof, "bootId" | "processIdentities">,
  options?: {
    readonly terminationGraceMs?: number;
    /**
     * True only when the caller proved the child never reached `onStarted`
     * (its receipt file was never created and it never connected), so this boot
     * could not have started any execution or noted process identities. Earlier
     * boots are still reaped and verified.
     */
    readonly neverStarted?: boolean;
  },
): Promise<boolean> {
  const containment = new ExecutionContainment({
    bootId: proof?.bootId ?? "desktop",
    dataDirectory,
    ...(options?.terminationGraceMs !== undefined
      ? { terminationGraceMs: options.terminationGraceMs }
      : {}),
  });
  if (!proof) {
    const earlier = await containment.reapEarlierBoots();
    return options?.neverStarted === true && earlier === "proven";
  }
  return (await containment.reapBoot(proof.processIdentities)) === "proven";
}

/** One of the Runner user's processes, and the execution its environment names, if any. */
interface ListedProcess {
  /** The pid and when the process started: a pid the system gave out again is another process. */
  readonly identity: string;
  readonly pid: number;
  readonly ppid: number;
  readonly processGroupId?: number;
  readonly scope: string | null;
  /** True when this process's start environment or identity could not be read. */
  readonly unreadable?: boolean;
  /** How to signal it when that is not `process.kill`. */
  readonly signal?: (name: NodeJS.Signals) => void;
}

/** Result of one process scan; `incomplete` means the scanner knows it could have missed a member. */
interface ProcessInventory {
  readonly processes: readonly ListedProcess[];
  readonly incomplete?: boolean;
  readonly vanishedPids?: ReadonlySet<number>;
}

/** Every process of the Runner's user, with the marker each carries. */
type ProcessLister = (
  variable: string,
  signal?: AbortSignal,
) => Promise<readonly ListedProcess[] | ProcessInventory>;

/**
 * Lets everybody who asks while a listing is read share the next one: executions that end together
 * cost one, not one each. A listing reads every process of the computer on the Runner's one thread,
 * and with some hundred agents that thread did little else while many of them ended.
 *
 * Each answer still comes from a listing that began after its question, so no proof that an
 * execution is gone rests on an older look.
 */
function sharedLister(list: ProcessLister): ProcessLister {
  let last: Promise<unknown> = Promise.resolve();
  let next: ReturnType<ProcessLister> | undefined;
  return (variable) => {
    if (next) return next;
    const listing = last.then(() => {
      // It begins now: whoever asks from here on gets the one after it.
      next = undefined;
      return list(variable);
    });
    next = listing;
    last = listing.catch(() => undefined);
    return listing;
  };
}

type ProcessProbe = (pid: number) => "alive" | "gone" | "unknown";

/** When Linux started a process, in clock ticks since the computer did. */
const startOf = ({ identity }: ListedProcess) => Number(identity.slice(identity.indexOf("@") + 1));

/** The arguments of each process that still runs. A Mac says them in one line, cut at the spaces. */
async function processArguments(
  pids: readonly number[],
  platform: NodeJS.Platform,
): Promise<ReadonlyMap<number, readonly string[]>> {
  if (platform === "linux")
    return new Map(
      await Promise.all(
        pids.map(async (pid) => {
          const line = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
          return [pid, line.split("\0")] as const;
        }),
      ),
    );
  if (platform !== "darwin") return new Map();
  const { stdout } = await execFileAsync(
    "/bin/ps",
    ["-ww", "-o", "pid=,command=", "-p", pids.join(",")],
    { signal: AbortSignal.timeout(2_000) },
  );
  return new Map(
    [...stdout.matchAll(/^\s*(\d+) (.*)$/gmu)].map(([, pid, line]) => [
      Number(pid),
      line!.split(" "),
    ]),
  );
}

/** The port of each socket that listens on this Linux computer, by its inode. */
async function listeningSockets(): Promise<ReadonlyMap<string, number>> {
  const listening = new Map<string, number>();
  for (const table of ["tcp", "tcp6"]) {
    const data = await readFile("/proc/net/" + table, "utf8").catch(() => "");
    for (const row of data.trim().split("\n")) {
      const fields = row.trim().split(/\s+/u);
      if (fields[3] === "0A" && fields[9] && fields[1])
        listening.set(fields[9], parseInt(fields[1].split(":")[1]!, 16));
    }
  }
  return listening;
}

async function portOf(pid: number, listening: ReadonlyMap<string, number>) {
  const dir = "/proc/" + pid + "/fd";
  for (const fd of await readdir(dir).catch(() => [])) {
    const link = await readlink(dir + "/" + fd).catch(() => "");
    const inode = /^socket:\[(\d+)\]$/u.exec(link)?.[1];
    if (inode && listening.has(inode)) return listening.get(inode);
  }
  return undefined;
}

/**
 * Where each program runs, as words after its name: its folder, and the port it answers on. Its
 * task needs both to start it again. Only Linux says so without a further program.
 */
export async function linuxPlaces(pids: readonly number[]): Promise<ReadonlyMap<number, string>> {
  const listening = await listeningSockets();
  const home = homedir();
  const places = await Promise.all(
    pids.map(async (pid): Promise<[number, string]> => {
      const [folder, port] = await Promise.all([
        readlink("/proc/" + pid + "/cwd").catch(() => ""),
        portOf(pid, listening),
      ]);
      const inHome = folder === home || folder.startsWith(home + "/");
      const shown = inHome ? "~" + folder.slice(home.length) : folder;
      return [pid, (shown && ` in ${shown}`) + (port ? `, port ${port}` : "")];
    }),
  );
  return new Map(places);
}

/**
 * What each of these programs of this Linux computer is, for people: its name, its folder and the
 * port it answers on. One that has ended meanwhile is left out.
 */
export async function linuxPrograms(
  pids: readonly number[],
): Promise<ReadonlyMap<number, { readonly program: string; readonly place: string }>> {
  const [found, places] = await Promise.all([processArguments(pids, "linux"), linuxPlaces(pids)]);
  return new Map(
    pids.flatMap((pid) => {
      const program = programName(found.get(pid) ?? []);
      return program ? [[pid, { program, place: places.get(pid) ?? "" }] as const] : [];
    }),
  );
}

const interpreter = /^(?:ba|da|z|k|fi)?sh$|^(?:node|bun|deno|python|ruby|perl|php)[\d.]*$/u;

/**
 * What a process is called for people: its program, and the file of a script. Never another
 * argument, which can hold a password or a token that nobody here knows to hide.
 */
function programName([command = "", script = ""]: readonly string[]): string {
  const name = (file: string) => file.slice(file.lastIndexOf("/") + 1);
  const program = name(command).replace(/^-/u, "");
  const runsFile = interpreter.test(program) && /^[^-]/u.test(script);
  return runsFile ? `${program} ${name(script)}` : program;
}

function normalizeInventory(result: readonly ListedProcess[] | ProcessInventory): {
  readonly processes: readonly ListedProcess[];
  readonly incomplete: boolean;
  readonly vanishedPids: ReadonlySet<number>;
} {
  if (Array.isArray(result)) {
    return {
      processes: result,
      incomplete: false,
      vanishedPids: new Set(),
    };
  }
  const inventory = result as ProcessInventory;
  return {
    processes: inventory.processes,
    incomplete: inventory.incomplete === true,
    vanishedPids: inventory.vanishedPids ?? new Set(),
  };
}

function ownRootPids(): ReadonlySet<number> {
  const roots = new Set<number>([process.pid]);
  for (const running of runningSupervisedProcesses()) {
    if (running.pid > 0) roots.add(running.pid);
  }
  return roots;
}

/**
 * An unreadable process entry (e.g. setuid EACCES on `/proc/<pid>/environ` or
 * `hidepid` EPERM on `/proc/<pid>/stat`) makes a scope unverifiable only when
 * that entry is a member or could be one: it is in the member/noted/Runner-or-
 * supervisor set, or its parent chain reaches one of those without passing
 * through a readable ancestor carrying a different execution's scope. An
 * unreadable process whose parent chain reaches PID 1 through non-members says
 * nothing about this execution.
 */
function findRelevantUnreadable(
  processes: readonly ListedProcess[],
  members: readonly ListedProcess[],
  matches: (scope: string) => boolean,
  found: ReadonlySet<string>,
  roots: ReadonlySet<number>,
  suspectUnreadable?: ReadonlySet<string>,
): readonly ListedProcess[] {
  let hasAnyUnreadable = false;
  for (const proc of processes) {
    if (proc.unreadable === true) {
      hasAnyUnreadable = true;
      break;
    }
  }
  if (!hasAnyUnreadable) return [];
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
  const memberPids = new Set(members.map((member) => member.pid));
  const notedPids = new Set<number>();
  for (const identity of found) {
    const pid = pidFromIdentity(identity);
    if (pid > 0) notedPids.add(pid);
  }
  const relevant: ListedProcess[] = [];
  for (const proc of processes) {
    if (proc.unreadable !== true) continue;
    if (
      suspectUnreadable?.has(proc.identity) ||
      memberPids.has(proc.pid) ||
      notedPids.has(proc.pid) ||
      roots.has(proc.pid)
    ) {
      relevant.push(proc);
      continue;
    }
    const visited = new Set<number>([proc.pid]);
    let currentPpid = proc.ppid;
    while (currentPpid > 1 && !visited.has(currentPpid)) {
      visited.add(currentPpid);
      if (memberPids.has(currentPpid) || notedPids.has(currentPpid) || roots.has(currentPpid)) {
        relevant.push(proc);
        break;
      }
      const parent = byPid.get(currentPpid);
      if (!parent) break;
      if (parent.scope !== null && !matches(parent.scope)) break;
      currentPpid = parent.ppid;
    }
  }
  return relevant;
}

function hasRelevantUnreadable(
  processes: readonly ListedProcess[],
  members: readonly ListedProcess[],
  matches: (scope: string) => boolean,
  found: ReadonlySet<string>,
  roots: ReadonlySet<number>,
): boolean {
  return findRelevantUnreadable(processes, members, matches, found, roots).length > 0;
}

function hasVanishedMemberCandidate(
  vanishedPids: ReadonlySet<number>,
  members: readonly ListedProcess[],
  found: ReadonlySet<string>,
  roots: ReadonlySet<number>,
): boolean {
  if (vanishedPids.size === 0) return false;
  for (const member of members) {
    if (vanishedPids.has(member.pid)) return true;
  }
  for (const identity of found) {
    const pid = pidFromIdentity(identity);
    if (pid > 0 && vanishedPids.has(pid)) return true;
  }
  for (const root of roots) {
    if (vanishedPids.has(root)) return true;
  }
  return false;
}

function defaultProbeAlive(pid: number): "alive" | "gone" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "alive";
    return "unknown";
  }
}

function pidFromIdentity(identity: string): number {
  const prefix = identity.split("@", 1)[0];
  const pid = Number(prefix);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : 0;
}

/**
 * Finds, stops and proves gone every process one execution started.
 *
 * A Run's engine may hang in its own shutdown, leave descendants behind when
 * its leader exits, or start one that detaches into a session of its own. None
 * of that may outlive its scope. A warm session keeps that scope across
 * replies until the task stops or the Runner retires the session. A Runner that died
 * leaves its executions running; the next boot of the same installation reaps
 * them before it accepts work. One Runner holds an installation's data
 * directory at a time, so a scope from another boot of it is always a dead one.
 *
 * An execution's processes are those that carry its marker and everything
 * below them. They are noted before the engine is told to stop, and a process
 * found once is followed by its pid and start time until it is gone, though
 * its parent dies and it is handed to init. What escapes both — a process
 * that drops the marker and leaves the tree between two looks — is beyond any
 * user-level inventory; only a sandbox with a pid namespace of its own ends
 * it with its engine.
 *
 * macOS and Linux expose a same-user process's start environment. Windows
 * does not, but there every launch runs under the process supervisor, whose
 * Job holds all it starts: each running supervisor stands for its whole tree.
 */
export class ExecutionContainment {
  readonly #bootId: string;
  readonly #installation: string;
  readonly #list: ProcessLister | undefined;
  readonly #probeAlive: ProcessProbe | undefined;
  readonly #supervisorPids: () => Iterable<number>;
  readonly #supervisedProcesses: () => readonly Pick<
    RunningSupervisedProcess,
    "pid" | "environment"
  >[];
  readonly #readProcStat: (pid: number) => string;
  readonly #platform: NodeJS.Platform;
  readonly #arguments: typeof processArguments;
  readonly #places: typeof linuxPlaces;
  readonly #selfPid: number;
  readonly #terminationGraceMs: number;
  readonly #cgroups: LinuxExecutionCgroups | null;
  /** The shell that sets each launch's `oom_score_adj`; none off Linux. */
  readonly #oomShell: string | undefined;
  /** The processes noted for each execution before its engine was told to stop. */
  readonly #noted = new Map<string, Set<string>>();

  constructor(options: {
    readonly bootId: string;
    /** The Runner's data directory, which one Runner process holds at a time. */
    readonly dataDirectory: string;
    readonly listProcesses?: ProcessLister;
    /** How long one listing may take; `listAnswerMs` by default. */
    readonly listAnswerMs?: number;
    readonly probeAlive?: ProcessProbe;
    readonly supervisorPids?: () => Iterable<number>;
    readonly supervisedProcesses?: () => readonly Pick<
      RunningSupervisedProcess,
      "pid" | "environment"
    >[];
    readonly readProcStat?: (pid: number) => string;
    readonly processArguments?: typeof processArguments;
    readonly processPlaces?: typeof linuxPlaces;
    readonly selfPid?: number;
    readonly platform?: NodeJS.Platform;
    readonly terminationGraceMs?: number;
    /** Optional preconfigured cgroup manager (auto-discovered on Linux when delegated). */
    readonly cgroups?: LinuxExecutionCgroups | null;
    /** The shell that raises each launch's `oom_score_adj` on Linux; `/bin/sh` by default. */
    readonly oomShell?: string;
  }) {
    this.#bootId = options.bootId;
    this.#installation = createHash("sha256")
      .update(options.dataDirectory)
      .digest("base64url")
      .slice(0, 16);
    const platform = options.platform ?? process.platform;
    const list = options.listProcesses ?? processListerFor(platform);
    // Whoever waits for the next listing waits no longer than the one before may take.
    this.#list = list && sharedLister(answeredWithin(options.listAnswerMs ?? listAnswerMs, list));
    this.#probeAlive =
      options.probeAlive ??
      (options.listProcesses === undefined && (platform === "linux" || platform === "darwin")
        ? defaultProbeAlive
        : undefined);
    this.#supervisorPids =
      options.supervisorPids ?? (() => runningSupervisedProcesses().map((running) => running.pid));
    this.#supervisedProcesses = options.supervisedProcesses ?? runningSupervisedProcesses;
    this.#readProcStat =
      options.readProcStat ?? ((pid) => readFileSync(`/proc/${pid}/stat`, "latin1"));
    this.#platform = platform;
    this.#arguments = options.processArguments ?? processArguments;
    this.#places =
      options.processPlaces ??
      (process.platform === "linux" ? linuxPlaces : async () => new Map<number, string>());
    this.#selfPid = options.selfPid ?? process.pid;
    this.#terminationGraceMs = options.terminationGraceMs ?? terminationGraceMs;
    this.#cgroups = options.cgroups ?? null;
    const oomShell = options.oomShell ?? "/bin/sh";
    // Only where the kernel picks its victim by score, and only through a shell that is there.
    this.#oomShell = platform === "linux" && existsSync(oomShell) ? oomShell : undefined;
  }

  scope(executionId: string): string {
    return `${this.#installation}.${this.#bootId}.${executionId}`;
  }

  /**
   * Marks every process a launch starts as belonging to `executionId`. On Linux, `asked`
   * gives it more of a busy processor, independently of its memory pressure score.
   */
  wrap(
    executionId: string,
    inner: HarnessProcessLaunchWrapper,
    asked = false,
  ): HarnessProcessLaunchWrapper {
    const scope = this.scope(executionId);
    const cgroupPath = this.#cgroups?.prepare(this.#bootId, executionId, asked) ?? null;
    const oomShell = this.#oomShell;
    return (launch, role) => {
      const marked = inner(
        {
          ...launch,
          environment: { ...launch.environment, [executionScopeVariable]: scope },
        },
        role,
      );
      const contained =
        cgroupPath && this.#cgroups ? this.#cgroups.wrapLaunch(cgroupPath, marked) : marked;
      return oomShell
        ? withMemoryPressureScore(contained, role === "command" ? 1000 : 500, oomShell)
        : contained;
    };
  }

  /** Stops whatever of `executionId` is still running and says whether all of it is gone. */
  /**
   * Notes every process of `executionId` now, before its engine is told to
   * stop: what the engine orphans as it exits is then still known to
   * `terminate`.
   */
  async note(
    executionId: string,
    processGroups: readonly number[] = [],
  ): Promise<readonly string[]> {
    const list = this.#list;
    if (!list) return [];
    const scope = this.scope(executionId);
    const noted = this.#noted.get(scope) ?? new Set<string>();
    const { processes } = normalizeInventory(await list(executionScopeVariable));
    const groups = new Set(processGroups);
    for (const process of processes)
      if (process.processGroupId !== undefined && groups.has(process.processGroupId))
        noted.add(process.identity);
    for (const { identity } of membersOf(processes, (candidate) => candidate === scope, noted))
      noted.add(identity);
    this.#noted.set(scope, noted);
    return [...noted];
  }

  /**
   * Stops whatever of `executionId` is still running and says whether all of
   * it is gone. With `stopEngine`, every process is noted first and the
   * engine then stops itself.
   */
  async terminate(
    executionId: string,
    stopEngine?: () => Promise<unknown>,
  ): Promise<TerminationProof> {
    const scope = this.scope(executionId);
    let proof = await this.#terminate(
      (candidate) => candidate === scope,
      stopEngine,
      this.#noted.get(scope),
    );
    if (this.#cgroups) {
      const cgroupProof = await this.#cgroups.killAndVerify(this.#bootId, executionId);
      if (cgroupProof === "unknown") proof = "unknown";
    }
    if (proof === "proven") this.#noted.delete(scope);
    return proof;
  }

  /** A task's own kernel cgroup, or a live parent chain to a supervisor the Runner
   * launched. A marker alone never proves ownership. For a shared engine we also
   * need the particular command's task marker below the shared supervisor. */
  async ownsListener(
    executionId: string,
    pid: number,
    sharedEngines: ReadonlySet<string>,
  ): Promise<boolean> {
    if (pid <= 1 || pid === this.#selfPid) return false;
    const group = this.#cgroups?.readProcs(this.#bootId, executionId);
    if (group === null) return false;
    if (group?.includes(pid)) return true;
    if (!this.#list) return false;
    const listing = normalizeInventory(await this.#list(executionScopeVariable));
    if (listing.incomplete) return false;
    const byPid = new Map(listing.processes.map((p) => [p.pid, p]));
    const supervisors = new Map(
      this.#supervisedProcesses().map((p) => [p.pid, p.environment[executionScopeVariable]]),
    );
    const scope = this.scope(executionId);
    const shared = new Set([...sharedEngines].map((id) => this.scope(id)));
    let command = false;
    const seen = new Set<number>();
    for (let p = byPid.get(pid); p && !seen.has(p.pid); p = byPid.get(p.ppid)) {
      if (p.unreadable || listing.vanishedPids?.has(p.pid)) return false;
      seen.add(p.pid);
      if (supervisors.has(p.pid)) {
        const launch = supervisors.get(p.pid);
        if (pid === p.pid || p.ppid !== this.#selfPid || !launch) return false;
        return launch === scope || (shared.has(launch) && command);
      }
      if (p.scope === scope) command = true;
      else if (p.scope && !shared.has(p.scope)) return false;
    }
    return false;
  }

  /** Detached servers can outlast the command whose terminal the provider closed. */
  async listeningPort(executionId: string): Promise<number | undefined> {
    if (!this.#list || process.platform === "win32") return;
    const scope = this.scope(executionId);
    const scan = normalizeInventory(await this.#list(executionScopeVariable));
    if (scan.incomplete) throw new Error("Could not check listening servers on this computer");
    const members = membersOf(
      scan.processes,
      (candidate) => candidate === scope,
      this.#noted.get(scope) ?? new Set(),
    );
    const pids = members.map((member) => member.pid).filter((pid) => pid !== process.pid);
    if (!pids.length) return;
    if (process.platform === "darwin") {
      const result = await execFileAsync(
        "/usr/sbin/lsof",
        ["-nP", "-a", "-p", pids.join(","), "-iTCP", "-sTCP:LISTEN", "-Fn"],
        // The `timeout` option would also wait for the lsof it ends to exit.
        { signal: AbortSignal.timeout(2_000) },
      ).catch((error: unknown) => {
        // lsof exits 1 for an empty selection. Timeouts give us no answer.
        if (error instanceof Error && "code" in error && error.code === 1) return undefined;
        throw error;
      });
      const port = result?.stdout.match(/^n.*:(\d+)$/mu)?.[1];
      return port ? Number(port) : undefined;
    }
    if (process.platform !== "linux") return;
    const listening = await listeningSockets();
    for (const pid of pids) {
      const port = await portOf(pid, listening);
      if (port) return port;
    }
    return;
  }

  /**
   * How many process trees `executionId` runs, as used by warm-engine parking
   * (`#keepWarmEngine`). One is the supervised launch; none is an execution
   * whose engine is shared and that left nothing behind.
   *
   * On Linux, `opensteer-process-supervisor` enables `PR_SET_CHILD_SUBREAPER`,
   * so a detached program (such as a dev server started with `nohup ... &`) is
   * re-parented onto the supervisor and remains counted inside the supervisor's
   * tree (`1`), preserving today's PCC behavior where the engine can park and
   * the detached program lives until idle eviction, Stop, or retirement. Use
   * `liveProcessRoots()` (and `serviceCgroupOnlyContains()` for sleep) whenever
   * subreaper-adopted orphans must be counted separately.
   *
   * What a task leaves in the background can still be starting its commands: one born during the
   * count belongs to a tree already counted. Alone, it is what an ended one left, never nothing.
   */
  async liveRoots(executionId: string): Promise<number | "unverifiable"> {
    const { newborn, roots } = await this.#roots(executionId, false);
    return !roots || (newborn && !roots.length) ? "unverifiable" : roots.length;
  }

  /**
   * True count of independent process trees in `executionId`, unwrapping
   * running Linux `opensteer-process-supervisor` subreapers so a supervised
   * engine plus any `PR_SET_CHILD_SUBREAPER`-adopted orphan counts as 2 (never
   * 1). When a supervisor has no listed children (as on Windows, where
   * `listSupervisedProcesses` lists supervisors only), it remains counted as 1
   * root. Used for audits that must see detached orphans rather than warm
   * engine parking.
   */
  async liveProcessRoots(executionId: string): Promise<number | "unverifiable"> {
    const { newborn, roots } = await this.#roots(executionId, true);
    return !roots || newborn ? "unverifiable" : roots.length;
  }

  /**
   * What `executionId` runs beside its engine: each process tree its agent detached, by the name
   * of its program. The engine is its supervisor, or on Linux the first child of that supervisor, which
   * adopts what is detached later. An engine that several Runs share is none of this one's
   * processes, so it is looked for among all. Undefined when the trees cannot be told apart.
   */
  async detached(
    executionId: string,
  ): Promise<readonly { readonly id: string; readonly program: string }[] | undefined> {
    const { newborn, processes = [], roots } = await this.#roots(executionId, true);
    if (!roots || (newborn && !roots.length)) return;
    const supervisors = [...this.#supervisorPids()];
    const engines = new Set(supervisors);
    for (const supervisor of supervisors) {
      const [engine] = processes
        .filter(({ ppid }) => ppid === supervisor)
        .sort((left, right) => startOf(left) - startOf(right));
      if (engine) engines.add(engine.pid);
    }
    const left = roots
      .filter(({ pid }) => !engines.has(pid))
      .sort((left, right) => left.pid - right.pid);
    if (!left.length) return [];
    const found = await this.#arguments(
      left.map(({ pid }) => pid),
      this.#platform,
    );
    const places = await this.#places(left.map(({ pid }) => pid));
    return left.flatMap(({ identity, pid }) => {
      const program = programName(found.get(pid) ?? []);
      return program
        ? [{ id: `detached:${identity}`, program: program + (places.get(pid) ?? "") }]
        : [];
    });
  }

  /**
   * The process trees of `executionId`, or none where they cannot be verified, and everything that
   * ran beside them. `newborn` says that its cgroup also holds a process that started during the
   * listing.
   */
  async #roots(
    executionId: string,
    unwrapSubreaper: boolean,
  ): Promise<{
    readonly roots?: readonly ListedProcess[];
    readonly processes?: readonly ListedProcess[];
    readonly newborn?: boolean;
  }> {
    const list = this.#list;
    if (!list) return {};
    const scope = this.scope(executionId);
    const matches = (candidate: string) => candidate === scope;
    const before = this.#cgroups?.readProcs(this.#bootId, executionId);
    const scan = normalizeInventory(await list(executionScopeVariable));
    if (scan.incomplete) return {};
    const seeded = new Set<string>();
    let newborn = false;
    if (this.#cgroups) {
      const cgroupPids = this.#cgroups.readProcs(this.#bootId, executionId);
      if (!before || !cgroupPids) return {};
      const byPid = new Map(scan.processes.map((proc) => [proc.pid, proc]));
      for (const pid of cgroupPids) {
        if (pid === process.pid) continue;
        const listed = byPid.get(pid);
        if (listed) seeded.add(listed.identity);
        else if (before.includes(pid)) return {};
        else newborn = true;
      }
    }
    const members = membersOf(scan.processes, matches, seeded);
    const roots = ownRootPids();
    if (
      hasRelevantUnreadable(scan.processes, members, matches, seeded, roots) ||
      hasVanishedMemberCandidate(scan.vanishedPids, members, seeded, roots)
    ) {
      return {};
    }
    const pids = new Set(members.map(({ pid }) => pid));
    const unwrappedSupervisors = new Set<number>();
    if (unwrapSubreaper) {
      for (const supervisorPid of this.#supervisorPids()) {
        if (
          supervisorPid > 0 &&
          pids.has(supervisorPid) &&
          members.some((member) => member.ppid === supervisorPid)
        ) {
          unwrappedSupervisors.add(supervisorPid);
        }
      }
    }
    const parentPids = new Set(
      members.filter(({ pid }) => !unwrappedSupervisors.has(pid)).map(({ pid }) => pid),
    );
    return {
      newborn,
      processes: scan.processes,
      roots: members.filter(
        ({ pid, ppid }) => !unwrappedSupervisors.has(pid) && !parentPids.has(ppid),
      ),
    };
  }

  /**
   * Positively verifies that the Runner's entire delegated Linux service
   * cgroup subtree contains ONLY the Runner itself and clean parked engines
   * belonging to `parkedExecutionIds` (each having at most its running
   * supervisor in the Runner leaf and a single non-zombie engine process in
   * its own execution leaf whose `ppid` is that supervisor).
   *
   * What the Runner started only to ask an engine something may run in the
   * Runner leaf as well, with everything below it.
   *
   * Any other process anywhere under the service cgroup — a detached `nohup`
   * program inside a leaf or re-parented to the supervisor, a process that
   * moved itself into the service root or a sibling cgroup, an active app
   * server, an uncontained execution, or any unreadable cgroup/stat entry —
   * returns `false` so the guest keeps the computer awake.
   */
  serviceCgroupOnlyContains(parkedExecutionIds: readonly string[]): boolean {
    if (!this.#cgroups) return false;
    const subtree = this.#cgroups.readSubtreeProcs();
    if (!subtree) return false;

    const leafByScope = new Map<string, string>();
    const allowedLeaves = new Set<string>();
    for (const executionId of parkedExecutionIds) {
      const leafDir = this.#cgroups.directoryPath(this.#bootId, executionId);
      leafByScope.set(this.scope(executionId), leafDir);
      allowedLeaves.add(leafDir);
    }

    const allowedSupervisors = new Set<number>();
    const questions = new Set<number>();
    const supervisorsByLeaf = new Map<string, Set<number>>();
    for (const running of this.#supervisedProcesses()) {
      if (running.pid <= 0) continue;
      const scope = running.environment[executionScopeVariable];
      if (!scope) {
        if (isEngineQuestion(running)) questions.add(running.pid);
        continue;
      }
      const leafDir = leafByScope.get(scope);
      if (!leafDir) continue;
      allowedSupervisors.add(running.pid);
      let leafSupervisors = supervisorsByLeaf.get(leafDir);
      if (!leafSupervisors) {
        leafSupervisors = new Set<number>();
        supervisorsByLeaf.set(leafDir, leafSupervisors);
      }
      leafSupervisors.add(running.pid);
    }

    const rootDir = this.#cgroups.root;
    const runnerDir = path.posix.join(rootDir, "runner");
    for (const [dir, pids] of subtree) {
      if (pids.length === 0) continue;
      if (dir === rootDir || dir === runnerDir) {
        for (const pid of pids) {
          if (
            pid !== this.#selfPid &&
            !allowedSupervisors.has(pid) &&
            !this.#startedBy(pid, questions)
          )
            return false;
        }
        continue;
      }
      if (!allowedLeaves.has(dir)) return false;
      // A clean parked warm or shared engine holds exactly its own single
      // process inside its leaf, parented directly by its supervisor. Any
      // extra process (a detached orphan, a background job, or a child tool)
      // fails closed.
      if (pids.length !== 1) return false;
      const leafSupervisors = supervisorsByLeaf.get(dir);
      if (!leafSupervisors || leafSupervisors.size === 0) return false;
      const leafPid = pids[0]!;
      let stat: string;
      try {
        stat = this.#readProcStat(leafPid);
      } catch {
        return false;
      }
      const close = stat.lastIndexOf(")");
      if (close < 0) return false;
      const fields = stat.slice(close + 2).split(" ");
      const state = fields[0];
      const ppid = Number(fields[1]);
      if (!state || state === "Z" || state === "X" || !Number.isSafeInteger(ppid)) return false;
      if (!leafSupervisors.has(ppid)) return false;
    }
    return true;
  }

  /** Whether a process is one of `roots` or came from one, by the kernel's own word. */
  #startedBy(pid: number, roots: ReadonlySet<number>): boolean {
    for (let depth = 0; depth < 8 && pid > 1; depth++) {
      if (roots.has(pid)) return true;
      try {
        const stat = this.#readProcStat(pid);
        pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      } catch {
        return false;
      }
    }
    return false;
  }

  /** Reaps a stopped owner's boot without touching a replacement already running. */
  async reapBoot(processIdentities: readonly string[] = []): Promise<TerminationProof> {
    const prefix = `${this.#installation}.${this.#bootId}.`;
    let proof = await this.#terminate(
      (scope) => scope.startsWith(prefix),
      undefined,
      new Set([...processIdentities, ...[...this.#noted.values()].flatMap((notes) => [...notes])]),
    );
    if (this.#cgroups) {
      const cgroupProof = await this.#cgroups.reapBoot(this.#bootId);
      if (cgroupProof === "unknown") proof = "unknown";
    }
    return proof;
  }

  async shutdownProof(): Promise<RunnerShutdownProof> {
    const prefix = `${this.#installation}.${this.#bootId}.`;
    const observed = new Set([...this.#noted.values()].flatMap((notes) => [...notes]));
    let remaining: readonly ListedProcess[] = [];
    let termination = await this.#terminate(
      (scope) => scope.startsWith(prefix),
      undefined,
      observed,
      (processes) => {
        remaining = processes;
        for (const process of processes) observed.add(process.identity);
      },
    ).catch(() => "unknown" as const);
    if (this.#cgroups) {
      const cgroupProof = await this.#cgroups
        .reapBoot(this.#bootId)
        .catch(() => "unknown" as const);
      if (cgroupProof === "unknown") termination = "unknown";
    }
    return {
      bootId: this.#bootId,
      processIdentities: [...observed],
      termination,
      unconfirmedScopes:
        termination === "proven"
          ? []
          : [...new Set(remaining.map((process) => process.scope ?? process.identity))],
    };
  }

  /** Stops what an earlier boot of this installation left running. */
  async reapEarlierBoots(): Promise<TerminationProof> {
    const prefix = `${this.#installation}.`;
    const current = `${prefix}${this.#bootId}.`;
    let proof = await this.#terminate(
      (scope) => scope.startsWith(prefix) && !scope.startsWith(current),
    );
    if (this.#cgroups) {
      const cgroupProof = await this.#cgroups.reapEarlierBoots(this.#bootId);
      if (cgroupProof === "unknown") proof = "unknown";
    }
    return proof;
  }

  async #terminate(
    matches: (scope: string) => boolean,
    stopEngine?: () => Promise<unknown>,
    noted?: ReadonlySet<string>,
    observe?: (members: readonly ListedProcess[]) => void,
  ): Promise<TerminationProof> {
    const list = this.#list;
    if (!list) {
      await stopEngine?.();
      return "unverifiable";
    }
    // Followed until gone: a member whose parent dies is handed to init and
    // is no longer below anything that carries the marker. Any previously seen
    // member whose fate cannot be observed (incomplete scan or PID still alive
    // outside the user listing) keeps termination unverifiable rather than proven.
    const found = new Set<string>(noted);
    const foundPids = new Map<string, number>();
    for (const identity of found) {
      const pid = pidFromIdentity(identity);
      if (pid > 0) foundPids.set(identity, pid);
    }
    const suspectUnreadable = new Set<string>();
    const remaining = async (): Promise<ScanResult> => {
      const scan = normalizeInventory(await list(executionScopeVariable));
      const members = membersOf(scan.processes, matches, found);
      observe?.(members);
      const presentIdentities = new Set(members.map(({ identity }) => identity));
      const listedByPid = new Map(scan.processes.map((process) => [process.pid, process]));
      let unobservedFate = false;
      const nextFound = new Set<string>();
      for (const member of members) {
        nextFound.add(member.identity);
        foundPids.set(member.identity, member.pid);
      }
      for (const previous of found) {
        if (presentIdentities.has(previous)) continue;
        if (scan.incomplete) {
          nextFound.add(previous);
          unobservedFate = true;
          continue;
        }
        const pid = foundPids.get(previous) ?? pidFromIdentity(previous);
        if (pid > 0) {
          const currentAtPid = listedByPid.get(pid);
          // A different readable start identity at the same PID proves PID reuse after exit.
          if (currentAtPid && !currentAtPid.unreadable && currentAtPid.identity !== previous)
            continue;
          if (this.#probeAlive && this.#probeAlive(pid) !== "gone") {
            nextFound.add(previous);
            unobservedFate = true;
          }
        }
      }
      const roots = ownRootPids();
      const relevantUnreadable = findRelevantUnreadable(
        scan.processes,
        members,
        matches,
        found,
        roots,
        suspectUnreadable,
      );
      const nextSuspectUnreadable = new Set<string>();
      for (const proc of relevantUnreadable) nextSuspectUnreadable.add(proc.identity);
      for (const previous of suspectUnreadable) {
        if (nextSuspectUnreadable.has(previous)) continue;
        if (scan.incomplete) {
          nextSuspectUnreadable.add(previous);
          unobservedFate = true;
          continue;
        }
        const pid = pidFromIdentity(previous);
        if (pid > 0) {
          const currentAtPid = listedByPid.get(pid);
          if (currentAtPid && !currentAtPid.unreadable && currentAtPid.identity !== previous)
            continue;
          if (this.#probeAlive && this.#probeAlive(pid) !== "gone") {
            nextSuspectUnreadable.add(previous);
            unobservedFate = true;
          }
        }
      }
      const unreadableRelevant = relevantUnreadable.length > 0;
      const vanishedRelevant = hasVanishedMemberCandidate(scan.vanishedPids, members, found, roots);
      found.clear();
      for (const identity of nextFound) found.add(identity);
      suspectUnreadable.clear();
      for (const identity of nextSuspectUnreadable) suspectUnreadable.add(identity);
      return {
        processes: members,
        inconclusive: scan.incomplete || unobservedFate || unreadableRelevant || vanishedRelevant,
      };
    };
    if (stopEngine) {
      // The engine is stopped whatever this first look finds or fails to.
      await remaining().catch(() => undefined);
      await stopEngine();
    }
    // Keep Stop's total bound unchanged (terminationGraceMs + killSettleMs).
    // An inconclusive pass (vanished member candidate, transient scan error,
    // relevant unreadable entry, or briefly alive unobserved PID) retries within
    // that bound until one pass completes cleanly with no members left (proven),
    // a member appears (handled by SIGTERM -> SIGKILL), or the bound expires.
    const overallDeadline = Date.now() + this.#terminationGraceMs + killSettleMs;
    const remainingBudget = () => Math.max(0, overallDeadline - Date.now());
    let current = await remaining();
    if (current.processes.length === 0 && !current.inconclusive) return "proven";
    if (current.processes.length === 0) {
      current = await waitUntilSettled(remaining, Math.min(killSettleMs, remainingBudget()), {
        initial: current,
        stopOnMembers: true,
      });
      if (current.processes.length === 0) {
        return current.inconclusive ? "unverifiable" : "proven";
      }
    }
    signal(current.processes, "SIGTERM");
    current = await waitUntilSettled(
      remaining,
      Math.min(this.#terminationGraceMs, remainingBudget()),
    );
    if (current.processes.length === 0 && !current.inconclusive) return "proven";
    current = await waitUntilSettled(remaining, remainingBudget(), { resignal: "SIGKILL" });
    if (current.processes.length > 0) return "unknown";
    return current.inconclusive ? "unverifiable" : "proven";
  }
}

interface ScanResult {
  readonly processes: readonly ListedProcess[];
  readonly inconclusive: boolean;
}

/**
 * Polls until one pass completes cleanly with nothing remaining (or until a live
 * member appears when `stopOnMembers` is set), sending `resignal` to whatever
 * each poll finds. Its timers keep the process alive: a boot that reaps an
 * earlier one's processes has nothing else holding it open yet.
 */
async function waitUntilSettled(
  remaining: () => Promise<ScanResult>,
  withinMs: number,
  options: {
    readonly initial?: ScanResult;
    readonly resignal?: NodeJS.Signals;
    readonly stopOnMembers?: boolean;
  } = {},
): Promise<ScanResult> {
  const deadline = Date.now() + withinMs;
  let current = options.initial ?? (await remaining());
  while (Date.now() < deadline) {
    if (current.processes.length > 0) {
      if (options.stopOnMembers) break;
      if (options.resignal) signal(current.processes, options.resignal);
    } else if (!current.inconclusive) {
      break;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
    current = await remaining();
  }
  return current;
}

/**
 * The processes of the executions `matches` names: each that carries one of
 * their markers, each already `found`, and everything below them. A process
 * that carries another execution's marker is that execution's.
 */
function membersOf(
  processes: readonly ListedProcess[],
  matches: (scope: string) => boolean,
  found: ReadonlySet<string>,
): readonly ListedProcess[] {
  const children = new Map<number, ListedProcess[]>();
  const groups = new Map<number, ListedProcess[]>();
  for (const listed of processes) {
    if (listed.processGroupId !== undefined) {
      const group = groups.get(listed.processGroupId);
      if (group) group.push(listed);
      else groups.set(listed.processGroupId, [listed]);
    }
    const siblings = children.get(listed.ppid);
    if (siblings) siblings.push(listed);
    else children.set(listed.ppid, [listed]);
  }
  const members = new Map<number, ListedProcess>();
  const pending = processes.filter(({ identity, scope }) =>
    scope === null ? found.has(identity) : matches(scope),
  );
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (members.has(next.pid)) continue;
    members.set(next.pid, next);
    const ownedGroup = next.processGroupId === next.pid ? groups.get(next.pid) : undefined;
    for (const child of [...(children.get(next.pid) ?? []), ...(ownedGroup ?? [])]) {
      if (child.scope === null || matches(child.scope)) pending.push(child);
    }
  }
  return [...members.values()];
}

function signal(processes: readonly ListedProcess[], name: NodeJS.Signals): void {
  for (const { pid, signal: own } of processes) {
    try {
      if (own) own(name);
      else process.kill(pid, name);
    } catch {
      // Gone already, or never ours to signal; the next listing decides.
    }
  }
}

/**
 * A listing that has not answered in time is given up, not waited for: under
 * heavy load `ps` can take minutes, and be as slow to exit once it is ended.
 * No answer says nothing about what still runs, so it is an incomplete
 * inventory and never an empty one.
 */
function answeredWithin(limitMs: number, list: ProcessLister): ProcessLister {
  return async (variable) => {
    const late = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const givenUp = new Promise<ProcessInventory>((resolve) => {
      timer = setTimeout(() => {
        resolve({ processes: [], incomplete: true });
        late.abort();
      }, limitMs);
    });
    try {
      return await Promise.race([list(variable, late.signal), givenUp]);
    } finally {
      clearTimeout(timer);
    }
  };
}

function processListerFor(platform: NodeJS.Platform): ProcessLister | undefined {
  if (platform === "linux")
    return (variable, signal) => listLinuxProcesses(variable, "/proc", signal);
  if (platform === "darwin") return listDarwinProcesses;
  if (platform === "win32") return listSupervisedProcesses;
  return undefined;
}

/**
 * The supervisors this Runner started whose trees are not proven gone. A Job
 * lets nothing out, and its supervisor exits only once it has waited out every
 * other member, so a tree is gone exactly when its supervisor is; one that
 * exits without that proof stays listed, and its execution stays unknown. One
 * a dead Runner started ends with the Runner, because its control pipe closes.
 */
async function listSupervisedProcesses(variable: string): Promise<readonly ListedProcess[]> {
  return runningSupervisedProcesses().map((running) => ({
    identity: running.identity,
    pid: running.pid,
    ppid: process.pid,
    scope: running.environment[variable] ?? null,
    signal: (name) => running.control(name === "SIGKILL" ? "force" : "graceful"),
  }));
}

const linuxProcSliceBudgetMs = 15;

/** A process's start identity remains readable after it loses its start environment. */
export async function listLinuxProcesses(
  variable: string,
  procRoot = "/proc",
  signal?: AbortSignal,
): Promise<ProcessInventory> {
  const maxAttempts = 3;
  let previousVanished: ReadonlySet<number> | undefined;
  let last: ProcessInventory = {
    processes: [],
    incomplete: true,
  };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const scan = await scanLinuxProcOnce(variable, procRoot, signal);
    if (scan.incomplete) {
      return { processes: scan.processes, incomplete: true, vanishedPids: scan.vanishedPids };
    }
    if (previousVanished) {
      // A PID that stays listed and keeps failing with ENOENT/ESRCH across
      // passes indicates an unstable or broken /proc listing, not a normal exit.
      for (const pid of scan.vanishedPids) {
        if (previousVanished.has(pid)) {
          return { processes: scan.processes, incomplete: true, vanishedPids: scan.vanishedPids };
        }
      }
    }
    if (scan.vanishedPids.size === 0) {
      return { processes: scan.processes, incomplete: false };
    }
    previousVanished = scan.vanishedPids;
    // After retrying so any child forked before prior vanished PIDs exited is
    // captured in a fresh readdirSync, strictly disjoint exits on a busy host
    // do not poison containment unless a PID keeps vanishing or a member vanished.
    last = { processes: scan.processes, incomplete: false, vanishedPids: scan.vanishedPids };
  }
  return last;
}

async function scanLinuxProcOnce(
  variable: string,
  procRoot: string,
  signal?: AbortSignal,
): Promise<{
  readonly processes: readonly ListedProcess[];
  readonly incomplete: boolean;
  readonly vanishedPids: ReadonlySet<number>;
}> {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return {
      processes: [],
      incomplete: true,
      vanishedPids: new Set(),
    };
  }
  const prefix = `${variable}=`;
  const found: ListedProcess[] = [];
  const vanishedPids = new Set<number>();
  let incomplete = false;
  let sliceStart = performance.now();
  // /proc entries are kernel-backed memory; yielding only when a slice reaches
  // its wall-clock budget keeps normal scans fast and atomic while bounding
  // event-loop stalls on large or heavily loaded hosts.
  for (const entry of entries) {
    if (!/^[1-9][0-9]*$/u.test(entry)) continue;
    if (performance.now() - sliceStart >= linuxProcSliceBudgetMs) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      // Nobody waits for it any more, and the next scan must not run beside this one.
      if (signal?.aborted) return { processes: found, incomplete: true, vanishedPids };
      sliceStart = performance.now();
    }
    const pid = Number(entry);
    if (pid === process.pid) continue;
    let stat: string;
    try {
      stat = readFileSync(`${procRoot}/${entry}/stat`, "latin1");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ESRCH") {
        vanishedPids.add(pid);
      } else if (code === "EACCES" || code === "EPERM") {
        // Under hidepid, other users' /proc/<pid>/stat returns EACCES/EPERM.
        // Mark the entry unreadable so only a previously noted or related PID
        // affects containment instead of poisoning every Stop on the machine.
        found.push({
          identity: `${pid}@unreadable`,
          pid,
          ppid: 0,
          scope: null,
          unreadable: true,
        });
      } else {
        incomplete = true;
      }
      continue;
    }
    // The command name is parenthesized and may hold anything; after its
    // closing parenthesis the state is field 0, parent pid field 1, pgid field 2,
    // and start time in clock ticks since boot field 19.
    const close = stat.lastIndexOf(")");
    if (close < 0) {
      incomplete = true;
      continue;
    }
    const fields = stat.slice(close + 2).split(" ");
    const state = fields[0];
    const ppid = Number(fields[1]);
    const processGroupId = Number(fields[2]);
    const startTime = fields[19];
    if (
      !state ||
      !Number.isSafeInteger(ppid) ||
      !Number.isSafeInteger(processGroupId) ||
      !startTime ||
      !/^[0-9]+$/u.test(startTime)
    ) {
      incomplete = true;
      continue;
    }
    // Linux kernel threads (kthreadd and its children) never belong to a user
    // execution and never expose a readable /proc/<pid>/environ.
    if (pid === 2 || ppid === 2) continue;
    let environ = "";
    try {
      environ = readFileSync(`${procRoot}/${entry}/environ`, "latin1");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (
        code === "ESRCH" ||
        ((state === "Z" || state === "X") &&
          (code === "ENOENT" || code === "EACCES" || code === "EPERM"))
      ) {
        // Linux clears a dying/zombie process's mm_struct before its parent reaps
        // it, so /proc/<pid>/environ returns ESRCH or EACCES even for a direct child
        // while its stat still shows Z/X. Keep its start identity listed so containment
        // still tracks already-seen PIDs until reaped without falsely failing the scan.
        found.push({
          identity: `${pid}@${startTime}`,
          pid,
          ppid,
          processGroupId,
          scope: null,
        });
        continue;
      }
      if (code === "ENOENT") {
        vanishedPids.add(pid);
        continue;
      }
      if (code === "EACCES" || code === "EPERM") {
        // Record the entry unreadable with its parent and process group so
        // membership and ancestry decide whether it can belong to this scope.
        found.push({
          identity: `${pid}@${startTime}`,
          pid,
          ppid,
          processGroupId,
          scope: null,
          unreadable: true,
        });
        continue;
      }
      incomplete = true;
      continue;
    }
    const scope = environ.split("\0").find((value) => value.startsWith(prefix));
    found.push({
      identity: `${pid}@${startTime}`,
      pid,
      ppid,
      processGroupId,
      scope: scope ? scope.slice(prefix.length) : null,
    });
  }
  return { processes: found, incomplete, vanishedPids };
}

/**
 * `ps -E` prints a same-user process's start environment after its arguments.
 * A scope holds no whitespace, so the first one after the variable's name ends
 * it.
 */
async function listDarwinProcesses(
  variable: string,
  signal?: AbortSignal,
): Promise<ProcessInventory> {
  const uid = process.getuid?.();
  if (uid === undefined) return { processes: [], incomplete: true };
  let stdout: string;
  let stderr: string;
  try {
    ({ stdout, stderr } = await execFileAsync(
      "/bin/ps",
      ["-E", "-ww", "-U", String(uid), "-o", "pid=,ppid=,pgid=,lstart=,command="],
      { maxBuffer: 64 * 1_024 * 1_024, signal },
    ));
  } catch {
    return { processes: [], incomplete: true };
  }
  let incomplete = stderr.trim().length > 0;
  const marker = ` ${variable}=`;
  const found: ListedProcess[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    // `lstart` is always five words: weekday, month, day, time and year.
    const words = line.trimStart().split(/\s+/u, 9);
    if (words.length < 8) {
      incomplete = true;
      continue;
    }
    const [pid, ppid, processGroupId] = words.slice(0, 3).map(Number);
    const lstart = words.slice(3, 8);
    if (
      !Number.isSafeInteger(pid) ||
      !Number.isSafeInteger(ppid) ||
      !Number.isSafeInteger(processGroupId) ||
      !/^\d{2}:\d{2}:\d{2}$/u.test(lstart[3] ?? "") ||
      !/^\d{4}$/u.test(lstart[4] ?? "")
    ) {
      incomplete = true;
      continue;
    }
    if (pid === process.pid) continue;
    const at = line.indexOf(marker);
    const scope = at < 0 ? null : line.slice(at + marker.length).split(/\s/u, 1)[0] || null;
    found.push({
      identity: `${pid}@${lstart.join(" ")}`,
      pid: pid!,
      ppid: ppid!,
      processGroupId: processGroupId!,
      scope,
    });
  }
  return { processes: found, ...(incomplete ? { incomplete: true } : {}) };
}

let cachedMachineBootId: string | null | undefined;

/**
 * Reads a stable identifier for the current OS boot (changes on machine reboot).
 * Returns `undefined` when the platform cannot supply one so unknown stays unknown.
 */
export function readMachineBootId(
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === process.platform && cachedMachineBootId !== undefined) {
    return cachedMachineBootId ?? undefined;
  }
  let resolved: string | undefined;
  try {
    if (platform === "linux") {
      const value = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (value) resolved = `linux:${value}`;
    } else if (platform === "darwin") {
      const output = execFileSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], {
        encoding: "utf8",
        timeout: 2_000,
      });
      const match = /sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)/u.exec(output);
      if (match) resolved = `darwin:${match[1]}.${match[2]}`;
    }
  } catch {
    resolved = undefined;
  }
  if (platform === process.platform) cachedMachineBootId = resolved ?? null;
  return resolved;
}
