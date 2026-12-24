import type { RunId } from "@opensteer/core";
import { signInRenewalsUnderWay } from "@opensteer/harness";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GroupMemory } from "./group-memory.js";
import { runMemoryAllowanceBytes } from "../runtime/warm-engine-pool.js";

const MiB = 1024 ** 2;
// A sign-in renewal runs outside any run's group (about 85 MiB with 2.1.294).
const signInRenewalBytes = 128 * MiB;
// Leave room for the Runner, browser and OS during a burst on the computer.
const computerReserve = 768 * MiB;
// The worker also brings in up to ~370 MB of cold engine files over NFS.
const workerReserve = 1024 * MiB;

type Reservation = { bytes: number; memory?: GroupMemory; runId?: RunId };
type Live = Iterable<Reservation>;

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
  readonly #local = new Set<Reservation>();
  readonly #total: () => number;
  readonly #onRelease: (() => void) | undefined;

  constructor(total: () => number = () => 8192 * MiB, onRelease?: () => void) {
    this.#total = total;
    this.#onRelease = onRelease;
  }

  get idle() {
    return !this.#local.size;
  }

  // Renewing a sign-in briefly holds an engine of its own.
  #onComputer() {
    return [...this.#local, ...signInRenewalsUnderWay().map(() => ({ bytes: signInRenewalBytes }))];
  }

  required(engine: string) {
    return requiredMemory(this.#onComputer(), this.estimate(engine), false, this.#total());
  }

  reserveLocal(runId: RunId, engine: string) {
    const bytes = this.estimate(engine);
    this.#local.add({ runId, bytes });
    return bytes;
  }

  track(runId: RunId, memory: GroupMemory) {
    for (const start of this.#local) if (start.runId === runId) start.memory = memory;
  }

  finished(
    runId: RunId,
    engine: string,
    peak: number | undefined,
    oom: boolean,
    completed = true,
    reservation?: number,
  ) {
    let released = false;
    for (const start of this.#local) {
      if (start.runId !== runId) continue;
      this.#local.delete(start);
      released = true;
      reservation = start.bytes;

      // An overlapping server sample measures several runs together.
      if (start.memory?.shared) {
        this.#onRelease?.();
        return;
      }
    }
    if (reservation) this.observe(engine, peak, { reservation, completed, oom });
    if (released) this.#onRelease?.();
  }

  reserveCheck(bytes: number, available: number | undefined) {
    if (
      available === undefined ||
      !fits(available, this.#onComputer(), bytes, false, this.#total())
    )
      return undefined;
    const check: Reservation = { bytes };
    this.#local.add(check);
    return {
      track: (memory: GroupMemory) => {
        check.memory = memory;
      },
      release: () => {
        if (this.#local.delete(check)) this.#onRelease?.();
      },
    };
  }

  estimate(engine: string, machineBytes = this.#total()) {
    const initial = Math.min(runMemoryAllowanceBytes, Math.floor((machineBytes * 3) / 8));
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
    const next = Math.max(
      512 * MiB,
      sample,
      completed && !oom ? Math.ceil(previous * 0.8) : previous,
    );
    if (!Number.isSafeInteger(next) || next === previous) return;
    this.#history.set(engine, next);
  }
}

// One local 1 s timer shared across all tracked groups; stops with the last release.
const localSamplers = new Set<() => void>();
let localSamplerTimer: ReturnType<typeof setInterval> | undefined;

function subscribeLocalSampler(sample: () => void) {
  localSamplers.add(sample);
  localSamplerTimer ??= setInterval(() => {
    for (const run of localSamplers) run();
  }, 1000).unref();
  return () => {
    localSamplers.delete(sample);
    if (!localSamplers.size && localSamplerTimer) {
      clearInterval(localSamplerTimer);
      localSamplerTimer = undefined;
    }
  };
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
  const stop = subscribeLocalSampler(sample);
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
      stop();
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
    if (entry.users > 1) entry.finish.memory.shared = true;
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
