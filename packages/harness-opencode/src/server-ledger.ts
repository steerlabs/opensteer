import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { debuglog, promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);
const debug = debuglog("opensteer:opencode:ledger");

const ledgerFilePattern = /^\d+\.json$/u;
const darwinPsLinePattern =
  /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3} \w{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(.*)$/u;

const LedgerOwnerSchema = z.object({
  pid: z.number().int().positive(),
  startTime: z.string().min(1),
});

const LedgerEntrySchema = z.object({
  version: z.literal(1),
  pgid: z.number().int().positive(),
  pid: z.number().int().positive(),
  startTime: z.string().min(1),
  command: z.string(),
  args: z.array(z.string()),
  port: z.number().int().nonnegative(),
  stateDir: z.string().min(1),
  owner: LedgerOwnerSchema,
});

export type OpencodeServerLedgerEntry = z.infer<typeof LedgerEntrySchema>;

export interface ObservedProcess {
  readonly pid: number;
  readonly pgid: number;
  readonly zombie: boolean;
  readonly startTime: string;
  readonly command: string;
}

export interface ProcessInspector {
  readonly platform: NodeJS.Platform;
  readonly ownerPid: number;
  observe(pid: number): Promise<ObservedProcess | undefined>;
  observeGroup(pgid: number): Promise<readonly ObservedProcess[]>;
  signalGroup(pgid: number, signal: NodeJS.Signals): void;
  groupExists(pgid: number): boolean;
  sleep(ms: number): Promise<void>;
}

export function parseDarwinPsOutput(output: string): ObservedProcess[] {
  const entries: ObservedProcess[] = [];
  for (const line of output.split("\n")) {
    const match = darwinPsLinePattern.exec(line);
    if (!match) continue;
    entries.push({
      pid: Number(match[1]),
      pgid: Number(match[2]),
      zombie: match[3]!.startsWith("Z"),
      startTime: match[4]!,
      command: match[5]!.trimEnd(),
    });
  }
  return entries;
}

export function runsServeCommand(command: string, args: readonly string[]): boolean {
  return args.length > 0 && command.endsWith(` ${args.join(" ")}`);
}

async function observeLinux(
  pid: number,
  requiredPgid?: number,
): Promise<ObservedProcess | undefined> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return undefined;
    const fields = stat
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/u);
    const state = fields[0];
    const pgid = Number(fields[2]);
    const startTime = fields[19];
    if (!Number.isSafeInteger(pgid) || pgid <= 0 || !startTime) return undefined;
    if (requiredPgid !== undefined && pgid !== requiredPgid) return undefined;
    const rawCmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    const command = rawCmdline.replace(/\0$/u, "").replaceAll("\0", " ");
    return {
      pid,
      pgid,
      zombie: state === "Z",
      startTime,
      command,
    };
  } catch {
    return undefined;
  }
}

async function runDarwinPs(args: readonly string[]): Promise<ObservedProcess[]> {
  try {
    const { stdout } = await execFileAsync(
      "/bin/ps",
      ["-ww", "-o", "pid=,pgid=,stat=,lstart=,args=", ...args],
      {
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        timeout: 5_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    return parseDarwinPsOutput(stdout);
  } catch {
    return [];
  }
}

function defaultSignalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // Already exited or inaccessible.
  }
}

function defaultGroupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return nodeErrorCode(error) !== "ESRCH";
  }
}

export function createDefaultProcessInspector(
  platform: NodeJS.Platform = process.platform,
  ownerPid = process.pid,
): ProcessInspector {
  return {
    platform,
    ownerPid,
    async observe(pid: number): Promise<ObservedProcess | undefined> {
      if (platform === "linux") return observeLinux(pid);
      if (platform === "darwin") {
        const rows = await runDarwinPs(["-p", String(pid)]);
        return rows.find((row) => row.pid === pid);
      }
      return undefined;
    },
    async observeGroup(pgid: number): Promise<readonly ObservedProcess[]> {
      if (platform === "linux") {
        try {
          const entries = await readdir("/proc");
          const results = await Promise.all(
            entries
              .filter((entry) => /^\d+$/u.test(entry))
              .map((entry) => observeLinux(Number(entry), pgid)),
          );
          return results.filter((entry): entry is ObservedProcess => entry !== undefined);
        } catch {
          return [];
        }
      }
      if (platform === "darwin") {
        const rows = await runDarwinPs(["-A"]);
        return rows.filter((row) => row.pgid === pgid);
      }
      return [];
    },
    signalGroup: defaultSignalGroup,
    groupExists: defaultGroupExists,
    sleep: async (ms: number) => {
      await delay(ms);
    },
  };
}

export interface OpencodeServerLedgerOptions {
  readonly stateDir: string;
  readonly inspector?: ProcessInspector;
  readonly sigtermPollAttempts?: number;
  readonly sigtermPollMs?: number;
}

export interface TrackedServerProcess {
  readonly pgid: number;
  readonly port: number;
  readonly args: readonly string[];
}

/**
 * PID/PGID orphan reaper ledger stored under `<stateDir>/opencode-servers`.
 * Records each managed `opencode serve` process group alongside its owner's
 * PID + OS start-time so a later Opensteer run can safely SIGTERM/SIGKILL
 * orphaned servers left behind by a crashed parent without risking PID reuse.
 */
export class OpencodeServerLedger {
  readonly stateDir: string;
  readonly ledgerDir: string;
  readonly #inspector: ProcessInspector;
  readonly #sigtermPollAttempts: number;
  readonly #sigtermPollMs: number;
  #ownerInfoPromise:
    Promise<{ readonly pid: number; readonly startTime: string } | undefined> | undefined;

  constructor(options: OpencodeServerLedgerOptions) {
    this.stateDir = options.stateDir;
    this.ledgerDir = join(options.stateDir, "opencode-servers");
    this.#inspector = options.inspector ?? createDefaultProcessInspector();
    this.#sigtermPollAttempts = options.sigtermPollAttempts ?? 40;
    this.#sigtermPollMs = options.sigtermPollMs ?? 50;
  }

  get #supported(): boolean {
    return this.#inspector.platform === "linux" || this.#inspector.platform === "darwin";
  }

  async #ownerInfo(): Promise<{ readonly pid: number; readonly startTime: string } | undefined> {
    this.#ownerInfoPromise ??= this.#inspector
      .observe(this.#inspector.ownerPid)
      .then((observed) =>
        observed && !observed.zombie
          ? { pid: this.#inspector.ownerPid, startTime: observed.startTime }
          : undefined,
      )
      .catch(() => undefined);
    return this.#ownerInfoPromise;
  }

  async track(server: TrackedServerProcess): Promise<() => Promise<void>> {
    const noop = async () => undefined;
    if (!this.#supported || !Number.isSafeInteger(server.pgid) || server.pgid <= 0) return noop;
    try {
      const [owner, direct, group] = await Promise.all([
        this.#ownerInfo(),
        this.#inspector.observe(server.pgid),
        this.#inspector.observeGroup(server.pgid),
      ]);
      const candidates: ObservedProcess[] = [];
      if (direct && !direct.zombie && direct.pgid === server.pgid) candidates.push(direct);
      for (const proc of group) {
        if (!proc.zombie && !candidates.some((existing) => existing.pid === proc.pid)) {
          candidates.push(proc);
        }
      }
      const matched =
        candidates.find((proc) => runsServeCommand(proc.command, server.args)) ?? candidates[0];
      if (!owner || !matched) {
        if (this.#inspector.groupExists(server.pgid)) {
          debug("Could not record OpenCode server %d in ledger", server.pgid);
        }
        return noop;
      }
      await mkdir(this.ledgerDir, { recursive: true, mode: 0o700 });
      const entryPath = join(this.ledgerDir, `${server.pgid}.json`);
      const entry: OpencodeServerLedgerEntry = {
        version: 1,
        pgid: server.pgid,
        pid: matched.pid,
        startTime: matched.startTime,
        command: matched.command,
        args: [...server.args],
        port: server.port,
        stateDir: this.stateDir,
        owner,
      };
      await replacePrivateFileAtomically(entryPath, `${JSON.stringify(entry)}\n`);
      let forgotten = false;
      return async () => {
        if (forgotten) return;
        forgotten = true;
        await rm(entryPath, { force: true }).catch((cause: unknown) => {
          debug("Could not remove OpenCode ledger entry %s: %o", entryPath, cause);
        });
      };
    } catch (cause) {
      debug("Could not record OpenCode server process in ledger: %o", cause);
      return noop;
    }
  }

  async reapOrphans(): Promise<number> {
    if (!this.#supported) return 0;
    let files: string[];
    try {
      files = await readdir(this.ledgerDir);
    } catch {
      return 0;
    }
    const matching = files.filter((file) => ledgerFilePattern.test(file));
    let reaped = 0;
    await Promise.all(
      matching.map(async (file) => {
        if (await this.#reapEntry(join(this.ledgerDir, file))) reaped += 1;
      }),
    );
    return reaped;
  }

  async #reapEntry(entryPath: string): Promise<boolean> {
    let reaped = false;
    try {
      const raw = await readFile(entryPath, "utf8");
      const parsed = LedgerEntrySchema.safeParse(JSON.parse(raw) as unknown);
      if (parsed.success && parsed.data.stateDir === this.stateDir) {
        const entry = parsed.data;
        const owner = await this.#inspector.observe(entry.owner.pid);
        if (owner && !owner.zombie && owner.startTime === entry.owner.startTime) {
          // Owning Opensteer process is still alive; leave entry and server intact.
          return false;
        }
        reaped = await this.#stopOrphan(entry);
      }
      await rm(entryPath, { force: true });
    } catch (cause) {
      debug("Cleaning up unreadable OpenCode ledger entry %s: %o", entryPath, cause);
      await rm(entryPath, { force: true }).catch(() => undefined);
    }
    return reaped;
  }

  async #stopOrphan(entry: OpencodeServerLedgerEntry): Promise<boolean> {
    const observed = await this.#inspector.observe(entry.pid);
    if (
      !observed ||
      observed.zombie ||
      observed.startTime !== entry.startTime ||
      observed.pgid !== entry.pgid ||
      (observed.command !== entry.command && !runsServeCommand(observed.command, entry.args))
    ) {
      return false;
    }
    debug("Stopping orphaned OpenCode server pgid=%d port=%d", entry.pgid, entry.port);
    this.#inspector.signalGroup(entry.pgid, "SIGTERM");
    for (let attempt = 0; attempt < this.#sigtermPollAttempts; attempt += 1) {
      if (!this.#inspector.groupExists(entry.pgid)) return true;
      await this.#inspector.sleep(this.#sigtermPollMs);
    }
    if (this.#inspector.groupExists(entry.pgid)) {
      this.#inspector.signalGroup(entry.pgid, "SIGKILL");
    }
    return true;
  }
}
