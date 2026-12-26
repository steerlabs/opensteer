import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { availableParallelism, loadavg, totalmem } from "node:os";
import { join } from "node:path";
import {
  RunnerMachineFactsSchema,
  type RunnerMachineFacts,
  type RunnerMachinePower,
  type WorkspaceDisk,
} from "@opensteer/protocol";
import { runnerMemoryBytes } from "./runtime/warm-engine-pool.js";

/** What the sampler reads from the computer; injected in tests. */
export interface MachineFactsProbe {
  /** `process.constrainedMemory()`: a container's limit, or 0 or a huge number without one. */
  readonly constrainedMemory: () => number | undefined;
  readonly totalMemory: () => number;
  /**
   * `process.availableMemory()`: what is left under a container's limit, or free memory without
   * one. On a Mac that is free pages alone, so it stands in only until `reclaimableMemory` answers.
   */
  readonly availableMemory: () => number;
  /**
   * The memory the computer can hand out without swapping, read off the heartbeat's path. Present
   * on a Mac, where the kernel keeps most idle memory as inactive or cached pages that
   * `availableMemory` does not count.
   */
  readonly reclaimableMemory?: () => Promise<number | undefined>;
  readonly cpuCount: () => number;
  readonly loadAverage1m: () => number;
  /** Absent where this Runner does not read power at all. */
  readonly power?: () => Promise<RunnerMachinePower | undefined>;
}

/** The facts the heartbeat carries; `undefined` when this Runner cannot state them. */
export interface MachineFactsSource {
  sample(): RunnerMachineFacts | undefined;
  readonly workspaceDisk?: (() => WorkspaceDisk | undefined) | undefined;
  /**
   * Available memory usable for memory-pressure eviction (reclaimable memory via `vm_stat` on
   * macOS, `process.availableMemory()` elsewhere), or `undefined` when not yet meaningfully known.
   */
  availableMemoryBytes?(): number | undefined;
  totalMemoryBytes?(): number;
}

/** Power changes when a person plugs in or the battery drains: once a minute is fresh enough. */
export const powerSampleIntervalMs = 60_000;
/**
 * Memory moves with every Run that starts or ends, and agents read it to choose where work
 * goes, so a Mac reads it at the heartbeat's own pace (at most every 15 seconds). That costs one
 * `vm_stat`, a process that exits in a few milliseconds, and it still runs off the heartbeat's
 * path: a heartbeat always sends the value the previous read left.
 */
export const memorySampleIntervalMs = 15_000;

/**
 * One value read in the background at most once per interval. Asking for it never waits: it
 * starts a read when the last one is old enough and returns what the last read left. A read
 * that fails clears the value; one still running keeps the previous value and starts no second.
 */
class BackgroundReading<T> {
  readonly #read: () => Promise<T | undefined>;
  readonly #intervalMs: number;
  readonly #now: () => number;
  #value: T | undefined;
  #readAt: number | undefined;
  #reading: Promise<void> | undefined;

  constructor(read: () => Promise<T | undefined>, intervalMs: number, now: () => number) {
    this.#read = read;
    this.#intervalMs = intervalMs;
    this.#now = now;
  }

  current(): T | undefined {
    const now = this.#now();
    if (!this.#reading && (this.#readAt === undefined || now - this.#readAt >= this.#intervalMs)) {
      this.#readAt = now;
      this.#reading = Promise.resolve()
        .then(this.#read)
        .then(
          (value) => {
            this.#value = value;
          },
          () => {
            this.#value = undefined;
          },
        )
        .finally(() => {
          this.#reading = undefined;
        });
    }
    return this.#value;
  }

  async settled(): Promise<void> {
    await this.#reading;
  }
}

/**
 * Live facts about this computer for the heartbeat: memory, CPU and power.
 *
 * Memory and CPU are read synchronously on each sample and cost nothing,
 * except a Mac's available memory, which needs `vm_stat`. That and power
 * (a child process on macOS, a few file reads on Linux) are never read on the
 * heartbeat's path: each is a `BackgroundReading` the sample only asks for its
 * last value. Until a Mac's first `vm_stat` lands, or after one fails,
 * available memory falls back to `process.availableMemory()`; a failed power
 * read leaves power absent. Nothing here throws, and no timer of its own runs:
 * the heartbeat's cadence is the only clock.
 */
export class MachineFactsSampler implements MachineFactsSource {
  readonly #probe: MachineFactsProbe;
  readonly #platform: NodeJS.Platform;
  readonly #power: BackgroundReading<RunnerMachinePower> | undefined;
  readonly #reclaimable: BackgroundReading<number> | undefined;
  readonly workspaceDisk?: () => WorkspaceDisk | undefined;

  constructor(
    options: {
      readonly platform?: NodeJS.Platform;
      readonly probe?: MachineFactsProbe;
      readonly memory?:
        Pick<MachineFactsProbe, "constrainedMemory" | "availableMemory"> | undefined;
      readonly now?: () => number;
      readonly readWorkspaceDisk?: () => Promise<WorkspaceDisk | undefined>;
      readonly powerIntervalMs?: number;
      readonly memoryIntervalMs?: number;
    } = {},
  ) {
    this.#platform = options.platform ?? process.platform;
    this.#probe = options.probe ?? { ...systemProbe(this.#platform), ...options.memory };
    const now = options.now ?? Date.now;
    if (options.readWorkspaceDisk) {
      const disk = new BackgroundReading(options.readWorkspaceDisk, 60_000, now);
      this.workspaceDisk = () => disk.current();
    }
    this.#power = this.#probe.power
      ? new BackgroundReading(
          this.#probe.power,
          options.powerIntervalMs ?? powerSampleIntervalMs,
          now,
        )
      : undefined;
    this.#reclaimable = this.#probe.reclaimableMemory
      ? new BackgroundReading(
          this.#probe.reclaimableMemory,
          options.memoryIntervalMs ?? memorySampleIntervalMs,
          now,
        )
      : undefined;
  }

  totalMemoryBytes() {
    return Math.floor(
      runnerMemoryBytes(this.#probe.constrainedMemory(), this.#probe.totalMemory()),
    );
  }

  sample(): RunnerMachineFacts | undefined {
    try {
      const power = this.#power?.current();
      const reclaimable = this.#reclaimable?.current();
      const memoryTotalBytes = this.totalMemoryBytes();
      const facts = {
        cpuCount: Math.max(1, Math.floor(this.#probe.cpuCount())),
        // A container's figures come from two reads of a moving cgroup, and a Mac's from a
        // moment ago; never say more is available than there is.
        memoryAvailableBytes: Math.min(
          memoryTotalBytes,
          Math.max(0, Math.floor(reclaimable ?? this.#probe.availableMemory())),
        ),
        memoryTotalBytes,
        // Windows has no load average; Node reports zeros there.
        ...(this.#platform === "win32"
          ? {}
          : { loadAverage1m: Math.round(this.#probe.loadAverage1m() * 100) / 100 }),
        ...(power ? { power } : {}),
      };
      // A fact out of the wire's bounds would make the Home refuse the whole heartbeat.
      const parsed = RunnerMachineFactsSchema.safeParse(facts);
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Cached available memory for warm-engine pressure eviction: on macOS, returns the latest
   * reclaimable reading from `vm_stat` (or `undefined` until the first reading lands or after a
   * failure, avoiding false evictions from Mach free-page counts alone); on Linux/Windows, reads
   * `process.availableMemory()` clamped to the Runner's memory limit.
   */
  availableMemoryBytes(): number | undefined {
    try {
      const memoryTotalBytes = this.totalMemoryBytes();
      if (this.#reclaimable) {
        const reclaimable = this.#reclaimable.current();
        if (reclaimable === undefined) return undefined;
        return Math.min(memoryTotalBytes, Math.max(0, Math.floor(reclaimable)));
      }
      return Math.min(memoryTotalBytes, Math.max(0, Math.floor(this.#probe.availableMemory())));
    } catch {
      return undefined;
    }
  }

  /** The background reads in flight, for tests that wait for them to land. */
  async settled(): Promise<void> {
    await Promise.all([this.#power?.settled(), this.#reclaimable?.settled()]);
  }
}

function systemProbe(platform: NodeJS.Platform): MachineFactsProbe {
  const power =
    platform === "darwin" ? macPower : platform === "linux" ? () => linuxPower() : undefined;
  return {
    availableMemory: () => process.availableMemory(),
    constrainedMemory: () => process.constrainedMemory(),
    cpuCount: availableParallelism,
    loadAverage1m: () => loadavg()[0] ?? 0,
    totalMemory: totalmem,
    ...(platform === "darwin" ? { reclaimableMemory: macReclaimableMemory } : {}),
    ...(power ? { power } : {}),
  };
}

function macReclaimableMemory(): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/vm_stat",
      [],
      { env: { PATH: "/usr/sbin:/usr/bin:/bin" }, maxBuffer: 64 * 1024, timeout: 5_000 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(parseVmStatAvailable(stdout));
      },
    );
  });
}

/**
 * Reads `vm_stat`:
 *
 *     Mach Virtual Memory Statistics: (page size of 16384 bytes)
 *     Pages free:                                  2221231.
 *     Pages inactive:                              2646402.
 *     Pages speculative:                            192901.
 *     Pages purgeable:                              108200.
 *
 * What a Mac can hand out without swapping is its free pages plus the ones the
 * kernel drops or reuses on demand: inactive, speculative (read ahead, `Pages
 * free` already leaves them out) and purgeable. The page size is the header's:
 * 16 KiB on Apple silicon, 4 KiB on Intel. Output missing any of these is not
 * guessed at.
 */
export function parseVmStatAvailable(output: string): number | undefined {
  const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0) return undefined;
  let pages = 0;
  for (const kind of ["free", "inactive", "speculative", "purgeable"]) {
    const count = new RegExp(`^Pages ${kind}:\\s+(\\d+)\\.?\\s*$`, "m").exec(output)?.[1];
    if (count === undefined) return undefined;
    pages += Number(count);
  }
  const bytes = pages * pageSize;
  return Number.isSafeInteger(bytes) ? bytes : undefined;
}

function macPower(): Promise<RunnerMachinePower | undefined> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/pmset",
      ["-g", "batt"],
      { env: { PATH: "/usr/sbin:/usr/bin:/bin" }, maxBuffer: 16 * 1024, timeout: 5_000 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(parsePmsetBattery(stdout));
      },
    );
  });
}

/**
 * Reads `pmset -g batt`:
 *
 *     Now drawing from 'Battery Power'
 *      -InternalBattery-0 (id=4653155)	85%; discharging; 5:12 remaining present: true
 *
 * A Mac without a battery (a Mac mini, a Mac Studio) prints the first line
 * alone and reports mains power with no percent. A Mac running from a UPS is on
 * battery: the mains is gone.
 */
export function parsePmsetBattery(output: string): RunnerMachinePower | undefined {
  const [header = "", ...lines] = output.split("\n");
  const drawingFrom = /Now drawing from '([^']+)'/.exec(header)?.[1];
  const source =
    drawingFrom === "AC Power"
      ? "ac"
      : drawingFrom === "Battery Power" || drawingFrom === "UPS Power"
        ? "battery"
        : undefined;
  if (!source) return undefined;
  const percent = lines
    .filter((line) => !line.includes("present: false"))
    .map((line) => /(\d{1,3})%;/.exec(line)?.[1])
    .find((match) => match !== undefined);
  return percent === undefined
    ? { source }
    : { batteryPercent: Math.min(100, Number(percent)), source };
}

/**
 * Reads `/sys/class/power_supply`. A computer with no system battery — a
 * server, a VM, a container, a desktop — runs on mains by construction, so it
 * reports `ac` with no percent rather than leaving power unknown. Batteries
 * scoped to a peripheral (a mouse, a headset) are not the computer's.
 */
export async function linuxPower(
  root = "/sys/class/power_supply",
): Promise<RunnerMachinePower | undefined> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { source: "ac" };
    throw error;
  }
  const supplies = await Promise.all(
    names.map(async (name) => {
      const read = (file: string) =>
        readFile(join(root, name, file), "utf8").then(
          (value) => value.trim(),
          () => undefined,
        );
      const [type, scope, online, capacity, status] = await Promise.all([
        read("type"),
        read("scope"),
        read("online"),
        read("capacity"),
        read("status"),
      ]);
      return { capacity, online, scope, status, type };
    }),
  );
  const batteries = supplies.filter(
    (supply) => supply.type === "Battery" && supply.scope !== "Device",
  );
  if (batteries.length === 0) return { source: "ac" };
  const adapters = supplies.filter(
    (supply) => supply.type !== "Battery" && supply.scope !== "Device" && supply.online,
  );
  const source = adapters.some((adapter) => adapter.online === "1")
    ? "ac"
    : adapters.length > 0 || batteries.some((battery) => battery.status === "Discharging")
      ? "battery"
      : "ac";
  const capacities = batteries
    .map((battery) => Number.parseInt(battery.capacity ?? "", 10))
    .filter((capacity) => Number.isInteger(capacity) && capacity >= 0);
  if (capacities.length === 0) return { source };
  const percent = Math.round(capacities.reduce((sum, value) => sum + value, 0) / capacities.length);
  return { batteryPercent: Math.min(100, percent), source };
}
