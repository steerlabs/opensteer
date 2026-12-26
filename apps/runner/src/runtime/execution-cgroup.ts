import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { HarnessProcessLaunch } from "@opensteer/harness";

export const executionCgroupRootVariable = "OPENSTEER_EXECUTION_CGROUP_ROOT";
export const executionCgroupMemoryMaxVariable = "OPENSTEER_EXECUTION_MEMORY_MAX_BYTES";

const mebibyte = 1024 * 1024;
const pageSizeBytes = 4096;
/** Memory kept outside `runs/` for the kernel, sshd, guest agent, and Runner. */
export const runsMemoryReserveBytes = 1_280 * mebibyte;
const minRunsMemoryLimitBytes = 512 * mebibyte;

/**
 * What a Run a person asked for gets of a busy processor, against the kernel's 100 for a Run an
 * agent or a schedule started. It counts only while there is not enough for all.
 */
const askedCpuWeight = 1_000;
const plainCpuWeight = 100;

const defaultKillSettleMs = 3_000;
const defaultPollMs = 50;

export interface ExecutionCgroupFs {
  accessWritable(target: string): boolean;
  exists(target: string): boolean;
  mkdir(target: string): void;
  readdir(target: string): readonly string[];
  readFile(target: string): string;
  rmdir(target: string): void;
  writeFile(target: string, data: string): void;
}

const nodeExecutionCgroupFs: ExecutionCgroupFs = {
  accessWritable: (target) => {
    try {
      accessSync(target, fsConstants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  exists: (target) => existsSync(target),
  mkdir: (target) => {
    mkdirSync(target, { recursive: true });
  },
  readdir: (target) => readdirSync(target),
  readFile: (target) => readFileSync(target, "utf8"),
  rmdir: (target) => {
    rmdirSync(target);
  },
  writeFile: (target, data) => {
    writeFileSync(target, data, "utf8");
  },
};

export interface LinuxExecutionCgroupsOptions {
  readonly installation: string;
  readonly root: string;
  readonly leafRoot?: string | undefined;
  readonly memoryMaxBytes?: number | undefined;
  readonly shell?: string | undefined;
  readonly fs?: ExecutionCgroupFs | undefined;
  readonly killPid?: ((pid: number, signal: NodeJS.Signals) => void) | undefined;
  readonly killSettleMs?: number | undefined;
  readonly pollMs?: number | undefined;
}

/**
 * Parses Linux `/proc/self/cgroup` for the unified cgroup v2 hierarchy (`0::<relPath>`).
 */
export function parseCgroupV2Path(procSelfCgroup: string): string | null {
  for (const line of procSelfCgroup.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("0::")) continue;
    const rel = trimmed.slice(3);
    if (!rel.startsWith("/")) return null;
    return rel;
  }
  return null;
}

/**
 * Discovers a writable delegated cgroup v2 root on Linux.
 *
 * Uses `OPENSTEER_EXECUTION_CGROUP_ROOT` if set, otherwise probes the Runner's
 * own unified cgroup v2 directory under `/sys/fs/cgroup`. Returns `null` when
 * not on Linux or when no writable cgroup v2 directory is delegated to this user.
 */
export function discoverDelegatedCgroupRoot(
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fs?: ExecutionCgroupFs;
    readonly platform?: NodeJS.Platform;
    readonly sysCgroupRoot?: string;
  } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return null;
  const fs = options.fs ?? nodeExecutionCgroupFs;
  const env = options.env ?? process.env;
  const explicit = env[executionCgroupRootVariable]?.trim();
  const sysRoot = options.sysCgroupRoot ?? "/sys/fs/cgroup";

  let candidate: string | null = null;
  if (explicit) {
    if (!path.isAbsolute(explicit)) return null;
    candidate = explicit;
  } else {
    try {
      const rel = parseCgroupV2Path(fs.readFile("/proc/self/cgroup"));
      if (!rel) return null;
      candidate = path.posix.join(sysRoot, rel);
    } catch {
      return null;
    }
  }

  // Must be a real cgroup v2 directory writable by the current user.
  if (!fs.exists(path.posix.join(candidate, "cgroup.controllers"))) return null;
  if (!fs.accessWritable(candidate)) return null;
  return candidate;
}

// The leaf created below has no limit. The service limit still applies to
// the Runner and all sibling runs, including when systemd changes it live.
export function serviceMemory(root: string, fs = nodeExecutionCgroupFs) {
  const read = (name: string) => {
    try {
      const value = Number(fs.readFile(path.posix.join(root, name)));
      return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const constrainedMemory = () => read("memory.max") ?? process.constrainedMemory();
  return {
    constrainedMemory,
    availableMemory: () => {
      const available = process.availableMemory();
      const limit = read("memory.max");
      if (limit === undefined) return available;
      return Math.min(available, Math.max(0, limit - (read("memory.current") ?? limit)));
    },
  };
}

const controllersIn = (fs: ExecutionCgroupFs, file: string) => fs.readFile(file).split(/\s+/u);

/**
 * Shares the processor by group below `dir`, where the kernel offers it. Without it every thread
 * counts the same, and the one Runner among a hundred starting engines hardly gets a turn.
 */
function shareProcessor(dir: string, fs: ExecutionCgroupFs): void {
  try {
    const file = path.posix.join(dir, "cgroup.subtree_control");
    if (controllersIn(fs, file).includes("cpu")) return;
    if (!controllersIn(fs, path.posix.join(dir, "cgroup.controllers")).includes("cpu")) return;
    fs.writeFile(file, "+cpu");
  } catch {
    // Memory and containment stand without it.
  }
}

// A cgroup v2 domain can distribute memory only while it has no resident
// processes. Move only this Runner, never another member of the service.
export function enableExecutionMemory(root: string, fs = nodeExecutionCgroupFs) {
  try {
    const file = path.posix.join(root, "cgroup.subtree_control");
    const hasMemory = (name: string) => controllersIn(fs, name).includes("memory");
    if (hasMemory(file)) {
      shareProcessor(root, fs);
      return true;
    }
    if (!hasMemory(path.posix.join(root, "cgroup.controllers"))) return false;
    const members = fs.readFile(path.posix.join(root, "cgroup.procs")).trim();
    if (members) {
      if (members !== String(process.pid)) return false;
      const leaf = path.posix.join(root, "runner");
      fs.mkdir(leaf);
      fs.writeFile(path.posix.join(leaf, "cgroup.procs"), String(process.pid));
    }
    fs.writeFile(file, "+memory");
    shareProcessor(root, fs);
    return hasMemory(file);
  } catch {
    // The delegated root can still provide process containment and RSS.
    return false;
  }
}

/**
 * Computes the `memory.max` cap for the shared `runs/` cgroup (`total - 1,280 MiB`,
 * page-aligned), leaving headroom outside `runs/` for the kernel, sshd, guest
 * agent, and Runner so concurrent heavy compiles cannot livelock a zero-swap VM.
 */
export function runsMemoryLimitBytes(totalBytes: number): number | undefined {
  if (
    !Number.isSafeInteger(totalBytes) ||
    totalBytes < runsMemoryReserveBytes + minRunsMemoryLimitBytes
  ) {
    return undefined;
  }
  return Math.floor((totalBytes - runsMemoryReserveBytes) / pageSizeBytes) * pageSizeBytes;
}

/**
 * What `runs/memory.max` is on a computer of `totalBytes` whose Runner may use `memoryBytes`.
 *
 * With no swap, Runs that reach a cgroup's limit rarely end: the kernel evicts the programs' own
 * pages, reads them back from the disk, counts that as progress and lets every Run stand still.
 * `lru_gen/min_ttl_ms` makes it end a process instead, but the kernel looks at it only while the
 * whole computer runs short. Where it is on, `runs/` therefore has no limit of its own; the Runner
 * and system normally outlive Runs because engines and commands raise `oom_score_adj`.
 */
export function runsMemoryMax(
  memoryBytes: number,
  totalBytes: number,
  fs = nodeExecutionCgroupFs,
): number | "max" | undefined {
  const limit = runsMemoryLimitBytes(memoryBytes);
  if (limit === undefined || memoryBytes < totalBytes) return limit;
  try {
    const read = (name: string) => Number(fs.readFile(`/sys/kernel/mm/lru_gen/${name}`).trim());
    return read("enabled") & 1 && read("min_ttl_ms") > 0 ? "max" : limit;
  } catch {
    return limit;
  }
}

/**
 * Creates a dedicated `runs/` memory domain under the delegated service cgroup,
 * distributes `+memory` to its per-run leaves, and sets `runs/memory.max` while
 * keeping `runner/` outside it and uncapped.
 */
export function enableRunsMemoryDomain(
  root: string,
  memoryMax: number | "max",
  fs = nodeExecutionCgroupFs,
): string | null {
  try {
    const runsDir = path.posix.join(root, "runs");
    fs.mkdir(runsDir);
    const subtreeControl = path.posix.join(runsDir, "cgroup.subtree_control");
    const controllers = path.posix.join(runsDir, "cgroup.controllers");
    const hasMemory = (name: string) => controllersIn(fs, name).includes("memory");
    if (!hasMemory(subtreeControl)) {
      if (!hasMemory(controllers)) return null;
      fs.writeFile(subtreeControl, "+memory");
      if (!hasMemory(subtreeControl)) return null;
    }
    shareProcessor(runsDir, fs);
    const memoryMaxPath = path.posix.join(runsDir, "memory.max");
    if (!fs.exists(memoryMaxPath)) return null;
    fs.writeFile(memoryMaxPath, `${memoryMax}\n`);
    return runsDir;
  } catch {
    return null;
  }
}

/**
 * Runs a one-time round-trip self-test against a candidate cgroup v2 root:
 * creates a throwaway leaf, verifies a child shell can actually move itself
 * into `cgroup.procs` (checking delegation/common-ancestor permission), and
 * removes the throwaway leaf.
 */
export function verifyDelegatedCgroupRoot(
  root: string,
  options: {
    readonly fs?: ExecutionCgroupFs;
    readonly shell?: string;
    readonly runProbe?: (cgroupPath: string, shell: string) => boolean;
  } = {},
): boolean {
  const fs = options.fs ?? nodeExecutionCgroupFs;
  const shell = options.shell ?? "/bin/sh";
  const probeDir = path.posix.join(
    root,
    `opensteer-probe-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  try {
    fs.mkdir(probeDir);
    const runProbe =
      options.runProbe ??
      ((dir, sh) => {
        const result = spawnSync(sh, ["-c", 'printf "%s\\n" "$$" > "$1/cgroup.procs"', "--", dir], {
          stdio: "ignore",
          timeout: 2_000,
        });
        return result.status === 0;
      });
    return runProbe(probeDir, shell);
  } catch {
    return false;
  } finally {
    try {
      fs.rmdir(probeDir);
    } catch {
      // Best-effort cleanup of probe directory.
    }
  }
}

export function parsePositiveMemoryLimitBytes(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 16 * 1024 * 1024) return undefined;
  return parsed;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function parsePopulated(eventsText: string): boolean | null {
  const match = /^populated\s+(\d+)$/m.exec(eventsText);
  if (!match) return null;
  return Number(match[1]) > 0;
}

function parseProcs(procsText: string): readonly number[] {
  const pids: number[] = [];
  for (const line of procsText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

/**
 * Per-execution Linux cgroup v2 containment.
 *
 * Places every process spawned for an execution inside its own cgroup v2 leaf
 * before `exec`, optionally bounds its memory via `memory.max`, and terminates
 * the entire tree atomically via `cgroup.kill` (falling back to signaling
 * `cgroup.procs` on kernels older than 5.14) before verifying `populated 0`
 * and removing the empty directory.
 */
export class LinuxExecutionCgroups {
  readonly #installationPrefix: string;
  readonly #root: string;
  readonly #leafRoot: string;
  readonly #memoryMaxBytes: number | undefined;
  readonly #shell: string;
  readonly #fs: ExecutionCgroupFs;
  readonly #killPid: (pid: number, signal: NodeJS.Signals) => void;
  readonly #killSettleMs: number;
  readonly #pollMs: number;

  constructor(options: LinuxExecutionCgroupsOptions) {
    this.#installationPrefix = `opensteer-${shortHash(options.installation)}-`;
    this.#root = options.root;
    this.#leafRoot = options.leafRoot ?? options.root;
    this.#memoryMaxBytes = options.memoryMaxBytes;
    this.#shell = options.shell ?? "/bin/sh";
    this.#fs = options.fs ?? nodeExecutionCgroupFs;
    this.#killPid = options.killPid ?? ((pid, signal) => process.kill(pid, signal));
    this.#killSettleMs = options.killSettleMs ?? defaultKillSettleMs;
    this.#pollMs = options.pollMs ?? defaultPollMs;
  }

  get root(): string {
    return this.#root;
  }

  get leafRoot(): string {
    return this.#leafRoot;
  }

  directoryName(bootId: string, executionId: string): string {
    return `${this.#installationPrefix}${shortHash(bootId)}-${shortHash(executionId)}`;
  }

  directoryPath(bootId: string, executionId: string): string {
    return path.posix.join(this.#leafRoot, this.directoryName(bootId, executionId));
  }

  /**
   * Every known parent directory that may hold execution leaves: the active
   * `leafRoot`, `<root>/runs` (even if the current boot fell back to `root`),
   * and `<root>` itself.
   */
  #leafParents(): readonly string[] {
    const parents: string[] = [];
    const add = (dir: string) => {
      if (!parents.includes(dir)) parents.push(dir);
    };
    add(this.#leafRoot);
    add(path.posix.join(this.#root, "runs"));
    add(this.#root);
    return parents;
  }

  /**
   * Lists the live PIDs currently inside the execution's cgroup leaf across
   * both `<root>/runs` and `<root>` regardless of where new launches place
   * leaves. Returns `[]` when no matching leaf exists, and `null` when a
   * parent or leaf exists but cannot be read so callers fail closed.
   */
  readProcs(bootId: string, executionId: string): readonly number[] | null {
    const name = this.directoryName(bootId, executionId);
    const pids = new Set<number>();
    for (const parent of this.#leafParents()) {
      if (parent !== this.#root && !this.#fs.exists(parent)) continue;
      try {
        this.#fs.readdir(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && parent !== this.#root) continue;
        return null;
      }
      const dir = path.posix.join(parent, name);
      if (!this.#fs.exists(dir)) continue;
      try {
        for (const pid of parseProcs(this.#fs.readFile(path.posix.join(dir, "cgroup.procs")))) {
          pids.add(pid);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        return null;
      }
    }
    return [...pids];
  }

  /**
   * Creates the per-execution cgroup directory and applies `memory.max` when
   * configured and supported by the delegated subtree. `asked` says a person waits
   * for this execution; an engine that serves many Runs at once always counts as one.
   * Returns `null` if the directory could not be prepared so the caller falls back cleanly.
   */
  prepare(bootId: string, executionId: string, asked = false): string | null {
    const dir = this.directoryPath(bootId, executionId);
    try {
      this.#fs.mkdir(dir);
      const cpuWeightPath = path.posix.join(dir, "cpu.weight");
      if (this.#fs.exists(cpuWeightPath)) {
        try {
          // Written each time: an engine kept warm goes from an agent's Run to a person's and back.
          const more = asked || executionId.startsWith("engine-");
          this.#fs.writeFile(cpuWeightPath, `${more ? askedCpuWeight : plainCpuWeight}\n`);
        } catch {
          // The kernel's equal share stands.
        }
      }
      if (this.#memoryMaxBytes !== undefined) {
        const memoryMaxPath = path.posix.join(dir, "memory.max");
        if (this.#fs.exists(memoryMaxPath)) {
          try {
            this.#fs.writeFile(memoryMaxPath, `${this.#memoryMaxBytes}\n`);
          } catch {
            // Memory controller may not be enabled in subtree_control; keep cgroup isolation.
          }
        }
      }
      return dir;
    } catch {
      return null;
    }
  }

  /**
   * Moves the spawned shell into `<cgroupPath>/cgroup.procs` before `exec`ing
   * the real executable so every descendant — even one that calls `setsid()`
   * or scrubs its environment — is kernel-bound to the cgroup from birth.
   */
  wrapLaunch(cgroupPath: string, launch: HarnessProcessLaunch): HarnessProcessLaunch {
    return {
      ...launch,
      executable: this.#shell,
      args: [
        "-c",
        'printf "%s\\n" "$$" > "$1/cgroup.procs" 2>/dev/null || true; shift && exec "$@"',
        "--",
        cgroupPath,
        launch.executable,
        ...launch.args,
      ],
    };
  }

  /**
   * Reads `cgroup.procs` across the entire delegated cgroup root and every
   * nested child cgroup directory. Returns `null` on any read failure so
   * callers fail closed.
   */
  readSubtreeProcs(): ReadonlyMap<string, readonly number[]> | null {
    const result = new Map<string, readonly number[]>();
    const walk = (dir: string, depth: number): boolean => {
      if (depth > 8) return false;
      let entries: readonly string[];
      let procsText: string;
      try {
        procsText = this.#fs.readFile(path.posix.join(dir, "cgroup.procs"));
        entries = this.#fs.readdir(dir);
      } catch {
        return false;
      }
      result.set(dir, parseProcs(procsText));
      for (const name of entries) {
        const child = path.posix.join(dir, name);
        if (
          !(depth === 0 && name === "runs") &&
          !this.#fs.exists(path.posix.join(child, "cgroup.procs"))
        ) {
          continue;
        }
        if (!walk(child, depth + 1)) return false;
      }
      return true;
    };
    return walk(this.#root, 0) ? result : null;
  }

  async killAndVerify(
    bootId: string,
    executionId: string,
  ): Promise<"proven" | "unknown" | "unavailable"> {
    const name = this.directoryName(bootId, executionId);
    let found = false;
    let outcome: "proven" | "unknown" = "proven";
    for (const parent of this.#leafParents()) {
      if (parent !== this.#root && !this.#fs.exists(parent)) continue;
      try {
        this.#fs.readdir(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && parent !== this.#root) continue;
        return "unknown";
      }
      const dir = path.posix.join(parent, name);
      if (!this.#fs.exists(dir)) continue;
      found = true;
      const result = await this.#killDirectory(dir);
      if (result === "unknown") outcome = "unknown";
    }
    return found ? outcome : "unavailable";
  }

  async reapBoot(bootId: string): Promise<"proven" | "unknown"> {
    const prefix = `${this.#installationPrefix}${shortHash(bootId)}-`;
    return this.#reapMatching((name) => name.startsWith(prefix));
  }

  async reapEarlierBoots(currentBootId: string): Promise<"proven" | "unknown"> {
    const currentPrefix = `${this.#installationPrefix}${shortHash(currentBootId)}-`;
    return this.#reapMatching(
      (name) => name.startsWith(this.#installationPrefix) && !name.startsWith(currentPrefix),
    );
  }

  async #reapMatching(matches: (name: string) => boolean): Promise<"proven" | "unknown"> {
    let outcome: "proven" | "unknown" = "proven";
    for (const parent of this.#leafParents()) {
      if (parent !== this.#root && !this.#fs.exists(parent)) continue;
      let entries: readonly string[];
      try {
        entries = this.#fs.readdir(parent);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT" && parent !== this.#root) {
          continue;
        }
        outcome = "unknown";
        continue;
      }
      for (const name of entries) {
        if (!matches(name)) continue;
        const result = await this.#killDirectory(path.posix.join(parent, name));
        if (result === "unknown") outcome = "unknown";
      }
    }
    return outcome;
  }

  async #killDirectory(dir: string): Promise<"proven" | "unknown"> {
    const deadline = Date.now() + this.#killSettleMs;
    const killFile = path.posix.join(dir, "cgroup.kill");
    const hasCgroupKill = this.#fs.exists(killFile);

    for (;;) {
      if (this.#isEmpty(dir)) {
        try {
          this.#fs.rmdir(dir);
        } catch {
          // Directory may already be removed or briefly busy.
        }
        return "proven";
      }

      if (hasCgroupKill) {
        try {
          this.#fs.writeFile(killFile, "1\n");
        } catch {
          this.#signalProcs(dir);
        }
      } else {
        this.#signalProcs(dir);
      }

      if (this.#isEmpty(dir)) {
        try {
          this.#fs.rmdir(dir);
        } catch {
          // Ignore already-removed directory.
        }
        return "proven";
      }
      if (Date.now() >= deadline) return "unknown";
      await new Promise((resolve) => setTimeout(resolve, this.#pollMs));
    }
  }

  #isEmpty(dir: string): boolean {
    if (!this.#fs.exists(dir)) return true;
    try {
      const procs = parseProcs(this.#fs.readFile(path.posix.join(dir, "cgroup.procs")));
      if (procs.length > 0) return false;
    } catch {
      return false;
    }
    try {
      const eventsPath = path.posix.join(dir, "cgroup.events");
      if (this.#fs.exists(eventsPath)) {
        const populated = parsePopulated(this.#fs.readFile(eventsPath));
        if (populated === true) return false;
      }
    } catch {
      // Fall back to empty cgroup.procs when cgroup.events is absent.
    }
    return true;
  }

  #signalProcs(dir: string): void {
    let pids: readonly number[];
    try {
      pids = parseProcs(this.#fs.readFile(path.posix.join(dir, "cgroup.procs")));
    } catch {
      return;
    }
    for (const pid of pids) {
      try {
        this.#killPid(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }
}
