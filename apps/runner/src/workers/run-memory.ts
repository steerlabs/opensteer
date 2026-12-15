import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GroupMemory } from "./group-memory.js";
import { runMemoryAllowanceBytes } from "../runtime/warm-engine-pool.js";

const MiB = 1024 ** 2;
// Leave room for the Runner, browser and OS during a burst on the computer.
const computerReserve = 768 * MiB;
// The worker also brings in up to ~370 MB of cold engine files over NFS.
const workerReserve = 1024 * MiB;

type Live = Iterable<{ bytes: number; memory?: GroupMemory }>;

export function requiredMemory(live: Live, bytes: number, worker: boolean, total = Infinity) {
  let needed =
    bytes + (worker ? workerReserve : Math.min(computerReserve, Math.floor((total * 3) / 16)));
  const groups = new Map<GroupMemory, number>();
  for (const run of live) {
    if (!run.memory) needed += run.bytes;
    else groups.set(run.memory, (groups.get(run.memory) ?? 0) + run.bytes);
  }
  for (const [memory, reserved] of groups)
    needed += Math.max(0, reserved - (memory.exit?.workingBytes ?? 0));
  return needed;
}

export function fits(
  available: number,
  live: Live,
  bytes: number,
  worker: boolean,
  total = Infinity,
) {
  return available >= requiredMemory(live, bytes, worker, total);
}

// Learn a single working-set reservation per engine. A new peak takes
// effect immediately. Each smaller completed run can lower it by one fifth.
export class RunMemory {
  readonly #history = new Map<string, number>();
  readonly #file: string | undefined;

  constructor(file?: string) {
    this.#file = file;
    if (!file) return;
    try {
      for (const [engine, values] of Object.entries(JSON.parse(readFileSync(file, "utf8")))) {
        if (typeof values === "number" && Number.isSafeInteger(values) && values > 0)
          this.#history.set(engine, values);
      }
    } catch {
      // Missing or corrupt history is a cold start.
    }
  }

  estimate(engine: string, machineBytes = 8192 * MiB) {
    const turn = engine.endsWith(":turn");
    const initial = turn
      ? 128 * MiB
      : Math.min(runMemoryAllowanceBytes, Math.floor((machineBytes * 3) / 8));
    return Math.min(Math.floor(machineBytes / 2), this.#history.get(engine) ?? initial);
  }

  observe(
    engine: string,
    peak: number | undefined,
    {
      reservation = this.estimate(engine),
      completed = true,
      oom = false,
    }: {
      reservation?: number;
      completed?: boolean;
      oom?: boolean;
    } = {},
  ) {
    if (oom && peak && peak < reservation) return;
    if (!peak && !oom) return;
    // The first reservation already reflects the size of the machine.
    const previous = this.#history.get(engine) ?? reservation;
    const sample = peak ? Math.ceil(peak * 1.5) : reservation + 256 * MiB;
    const floor = (engine.endsWith(":turn") ? 64 : 512) * MiB;
    const next = Math.max(floor, sample, completed && !oom ? Math.ceil(previous * 0.8) : previous);
    if (!Number.isSafeInteger(next) || next === previous) return;
    this.#history.set(engine, next);
    if (!this.#file) return;
    try {
      mkdirSync(dirname(this.#file), { recursive: true, mode: 0o700 });
      const temp = this.#file + "." + process.pid;
      writeFileSync(temp, JSON.stringify(Object.fromEntries(this.#history)), { mode: 0o600 });
      renameSync(temp, this.#file);
    } catch {
      // Learning is best effort. Keep using the in-memory observations.
    }
  }
}

// A delegated execution group need not have its memory controller enabled.
// Sample anonymous RSS then. A reused process's lifetime peak predates this turn.
export function trackMemory(directory: string, reused: boolean) {
  const memory = new GroupMemory();
  const read = (path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return "";
    }
  };
  const kills = () => {
    const value = /^oom_kill (\d+)/mu.exec(read(join(directory, "memory.events")));
    return value ? Number(value[1]) : undefined;
  };
  const before = kills() ?? 0;
  const sample = () => {
    const stat = read(join(directory, "memory.stat"));
    if (stat) return memory.sample(stat);
    let anon = 0;
    for (const pid of read(join(directory, "cgroup.procs")).trim().split(/\s+/u)) {
      if (!pid) continue;
      const status = read(join("/proc", pid, "status"));
      anon += Number(/^RssAnon:\s+(\d+)/mu.exec(status)?.[1] ?? 0) * 1024;
    }
    memory.sample("anon " + anon);
  };
  const timer = setInterval(sample, 1000).unref();
  const snapshot = () => {
    sample();
    const peakBytes = reused
      ? undefined
      : Number(read(join(directory, "memory.peak"))) || undefined;
    const after = kills();
    return { memory, peakBytes, oom: after === undefined ? undefined : after > before };
  };
  return Object.assign(
    () => {
      clearInterval(timer);
      return snapshot();
    },
    { memory, snapshot },
  );
}

// Concurrent turns on a shared server see one accounting group. Credit its
// usage once on admission and take a snapshot at every turn boundary.
export class LocalGroups {
  readonly #groups = new Map<string, { users: number; finish: ReturnType<typeof trackMemory> }>();

  acquire(directory: string, reused: boolean) {
    const entry = this.#groups.get(directory) ?? {
      users: 0,
      finish: trackMemory(directory, reused),
    };
    this.#groups.set(directory, entry);
    entry.users++;
    entry.finish.memory.concurrency = Math.max(entry.users, entry.finish.memory.concurrency);
    return {
      memory: entry.finish.memory,
      finish: () => {
        if (--entry.users > 0) return entry.finish.snapshot();
        this.#groups.delete(directory);
        return entry.finish();
      },
    };
  }
}
