import { expect, it, vi } from "vitest";
import { MachineFactsSampler } from "../machine-facts.js";
import {
  runMemoryAllowanceBytes,
  runnerAvailableMemoryBytes,
  runnerMemoryBytes,
  WarmEnginePool,
  warmEngineIdleCap,
} from "./warm-engine-pool.js";

const mib = 1024 ** 2;
const gib = 1024 ** 3;

it("keeps one or two idle engines on an 8 GB computer or smaller", () => {
  expect([1, 4, 8, 16, 32].map((size) => warmEngineIdleCap(size * gib))).toEqual([1, 1, 2, 8, 8]);
});

it("keeps an unavailable sample independent of the current container limit", () => {
  const probe = vi.spyOn(process, "constrainedMemory").mockReturnValue(1280 * mib);
  try {
    expect(runnerMemoryBytes(undefined, 16 * gib)).toBe(16 * gib);
    expect(probe).not.toHaveBeenCalled();
    expect(warmEngineIdleCap()).toBe(1);
    expect(probe).toHaveBeenCalledTimes(1);
  } finally {
    probe.mockRestore();
  }
});

it("sizes the warm cap from the memory limit the Runner runs under, not the whole machine's", () => {
  // A Cloud Computer's Runner: a 16 GiB machine, a container limited to 1280 MiB.
  expect(runnerMemoryBytes(1280 * mib, 16 * gib)).toBe(1280 * mib);
  expect(warmEngineIdleCap(runnerMemoryBytes(1280 * mib, 16 * gib))).toBe(1);
  // A self-hosted Home's Runner, limited to its default 8 GiB, keeps two (it kept eight when the
  // cap read a 16 GiB machine).
  expect(runnerMemoryBytes(8 * gib, 16 * gib)).toBe(8 * gib);
  expect(warmEngineIdleCap(runnerMemoryBytes(8 * gib, 16 * gib))).toBe(2);
  // No limit (0), or one larger than the machine: the machine's memory.
  expect(runnerMemoryBytes(0, 16 * gib)).toBe(16 * gib);
  expect(runnerMemoryBytes(undefined, 16 * gib)).toBe(16 * gib);
  expect(runnerMemoryBytes(2 ** 64, 16 * gib)).toBe(16 * gib);
  expect(warmEngineIdleCap(runnerMemoryBytes(0, 16 * gib))).toBe(8);
  // A limit above the computer (a Mac's constrainedMemory) is no limit either.
  expect(runnerMemoryBytes(2 ** 62, 16 * gib)).toBe(16 * gib);
});

/** A pool of `threads` idle engines put one after another, and what it retires. */
async function poolWith(
  threads: readonly string[],
  available: (retired: readonly string[]) => number | undefined,
) {
  const retired: string[] = [];
  const pool = new WarmEnginePool({
    availableMemory: () => available(retired),
    maxIdle: 8,
    retire: async (engine) => void retired.push(engine.threadId),
  });
  // Distinct ages, so the oldest is the first put.
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (const [index, threadId] of threads.entries()) {
      vi.setSystemTime(index * 1_000);
      await pool.put({ threadId } as never);
    }
  } finally {
    vi.useRealTimers();
  }
  return { pool, retired };
}

it("retires idle engines oldest first as a Run starts while less than one Run's allowance is available", async () => {
  expect(runMemoryAllowanceBytes).toBe(1536 * mib);
  // The machine starts 1 GiB short of the allowance; each retired engine gives back 700 MiB.
  const { pool, retired } = await poolWith(
    ["thr_1", "thr_2", "thr_3"],
    (gone) => runMemoryAllowanceBytes - 1024 * mib + gone.length * 700 * mib,
  );
  await pool.relieveMemoryPressure();
  // Two retirements bring it back above the allowance; the newest engine stays warm.
  expect(retired).toEqual(["thr_1", "thr_2"]);
  expect(pool.size).toBe(1);
  expect(await pool.take("thr_3" as never)).toEqual({ threadId: "thr_3" });
});

it("keeps idle engines while memory is plentiful, or where it cannot be read meaningfully", async () => {
  for (const available of [runMemoryAllowanceBytes, 8 * gib, undefined]) {
    const { pool, retired } = await poolWith(["thr_1", "thr_2"], () => available);
    await pool.relieveMemoryPressure();
    expect(retired).toEqual([]);
    expect(pool.size).toBe(2);
  }
});

it("retires every idle engine when memory stays low, and stops when none is left", async () => {
  const { pool, retired } = await poolWith(["thr_1", "thr_2", "thr_3"], () => 0);
  await pool.relieveMemoryPressure();
  expect(retired).toEqual(["thr_1", "thr_2", "thr_3"]);
  expect(pool.size).toBe(0);
  await pool.relieveMemoryPressure();
  expect(retired).toHaveLength(3);
});

it("gives back an engine kept beside running Runs when less than one Run's allowance is available", async () => {
  // Runs A and B run together; A ends and its engine is kept while B may still peak.
  const short = runMemoryAllowanceBytes - 512 * mib;
  const retired: string[] = [];
  const pool = new WarmEnginePool({
    availableMemory: () => (retired.length === 0 ? short : runMemoryAllowanceBytes),
    maxIdle: 1,
    retire: async (engine) => void retired.push(engine.threadId),
  });
  await pool.put({ threadId: "thr_a" } as never, { othersRunning: true });
  expect(retired).toEqual(["thr_a"]);
  expect(pool.size).toBe(0);
});

it("keeps an engine with no other Run running, or while memory is plentiful or unreadable", async () => {
  const cases: readonly [boolean, number | undefined][] = [
    [false, 0],
    [true, runMemoryAllowanceBytes],
    [true, undefined],
  ];
  for (const [othersRunning, available] of cases) {
    const retired: string[] = [];
    const pool = new WarmEnginePool({
      availableMemory: () => available,
      maxIdle: 1,
      retire: async (engine) => void retired.push(engine.threadId),
    });
    await pool.put({ threadId: "thr_a" } as never, { othersRunning });
    expect(retired).toEqual([]);
    expect(pool.size).toBe(1);
  }
});

it("retires idle warm engines on macOS using MachineFactsSampler reclaimable memory", async () => {
  let reclaimable: number | undefined = 4 * gib;
  let now = 0;
  const sampler = new MachineFactsSampler({
    memoryIntervalMs: 1_000,
    now: () => now,
    platform: "darwin",
    probe: {
      // Mach free pages alone are tiny by design on macOS; reclaimableMemory must govern eviction.
      availableMemory: () => 64 * mib,
      constrainedMemory: () => undefined,
      cpuCount: () => 8,
      loadAverage1m: () => 1,
      reclaimableMemory: async () => reclaimable,
      totalMemory: () => 16 * gib,
    },
  });
  const retired: string[] = [];
  const pool = new WarmEnginePool({
    availableMemory: () => sampler.availableMemoryBytes(),
    maxIdle: 8,
    retire: async (engine) => void retired.push(engine.threadId),
  });
  await pool.put({ threadId: "thr_mac_1" } as never);

  // Before the first vm_stat resolves, availableMemoryBytes() returns undefined and does not falsely evict.
  await pool.relieveMemoryPressure();
  expect(retired).toEqual([]);

  // After vm_stat reports plentiful reclaimable memory (4 GiB), engine stays warm.
  await sampler.settled();
  await pool.relieveMemoryPressure();
  expect(retired).toEqual([]);

  // Under real memory pressure (512 MiB reclaimable), the idle engine is retired.
  reclaimable = 512 * mib;
  now += 2_000;
  sampler.availableMemoryBytes();
  await sampler.settled();
  await pool.relieveMemoryPressure();
  expect(retired).toEqual(["thr_mac_1"]);
  expect(pool.size).toBe(0);
});

it("reads process.availableMemory() on both linux and win32, and defers to sampler on darwin", () => {
  expect(typeof runnerAvailableMemoryBytes("linux")).toBe("number");
  expect(typeof runnerAvailableMemoryBytes("win32")).toBe("number");
  expect(runnerAvailableMemoryBytes("darwin")).toBeUndefined();
});

it("uses the current admission threshold for warm pressure", async () => {
  const { pool, retired } = await poolWith(
    ["thr_1", "thr_2"],
    (gone) => 2 * gib + gone.length * gib,
  );
  await pool.relieveMemoryPressure(3 * gib);
  expect(retired).toEqual(["thr_1"]);
});

it("ends no program for a computer full of Runs, only where there is no room for a single one", async () => {
  // Ten Runs on 16 GB: counted in full they need more than there is, with 6 GiB still free.
  const required = 11 * runMemoryAllowanceBytes;
  let available = 6 * gib;
  const retired: string[] = [];
  const pool = new WarmEnginePool({
    availableMemory: () => available,
    pinned: (engine) => engine.threadId.startsWith("build"),
    retire: async (engine) => void retired.push(engine.threadId),
  });
  for (const threadId of ["build_1", "build_2", "idle"]) await pool.put({ threadId } as never);
  await pool.relieveMemoryPressure(required);
  expect(retired).toEqual(["idle"]);
  available = runMemoryAllowanceBytes;
  await pool.relieveMemoryPressure(required);
  expect(retired).toEqual(["idle"]);
  // Really short: the oldest goes, and the next one only if that was not enough.
  available -= mib;
  const relieved = pool.relieveMemoryPressure(required);
  available += 200 * mib;
  await relieved;
  expect(retired).toEqual(["idle", "build_1"]);
});

it("releases only idle sessions without background work when their shared engine drains", async () => {
  const server = new AbortController();
  const retired: string[] = [];
  const pool = new WarmEnginePool({
    maxIdle: 8,
    pinned: (engine) => engine.scope === "background",
    retire: async (engine) => void retired.push(engine.threadId),
  });
  const park = (threadId: string, engineDraining = server.signal) =>
    pool.put({ threadId, scope: threadId, session: { engineDraining, usable: true } } as never);
  try {
    await park("idle");
    await park("taken");
    await park("background");
    await park("elsewhere", new AbortController().signal);
    const taken = pool.take("taken" as never);
    server.abort();
    expect(await taken).toMatchObject({ threadId: "taken" });
    // The process can start draining between releaseForReuse and parking.
    await park("late");
    expect([...retired]).toEqual(["idle", "late"]);
    expect(pool.size).toBe(2);
    expect(pool.has("background" as never)).toBe(true);
    expect(pool.has("elsewhere" as never)).toBe(true);
  } finally {
    await pool.close();
  }
});

it("pins work across idle deadlines and cache churn but still yields to memory pressure", async () => {
  vi.useFakeTimers();
  const retire = vi.fn(async () => undefined);
  const pool = new WarmEnginePool({
    idleMs: 1000,
    maxIdle: 1,
    pinned: (engine) => engine.scope === "server",
    availableMemory: () => 0,
    retire,
  });
  try {
    const server = { scope: "server", threadId: "server", session: { usable: true } } as never;
    await pool.put(server);
    await pool.put({ threadId: "a" } as never);
    await pool.put({ threadId: "b" } as never);
    await vi.advanceTimersByTimeAsync(10000);
    expect(pool.size).toBe(1);
    expect(retire).not.toHaveBeenCalledWith(server, expect.any(String));
    await pool.relieveMemoryPressure();
    expect(retire).toHaveBeenCalledWith(server, "Stopped to free memory on this computer.");
  } finally {
    await pool.close();
    vi.useRealTimers();
  }
});

it("only the owning task can use an idle engine's preview scope", async () => {
  const pool = new WarmEnginePool({ retire: async () => {} });
  const id = "thr_a" as never;
  await pool.put({ threadId: id, scope: "one" } as never);
  expect(pool.idleScope(id)).toBe("one");
  expect(pool.idleScope("thr_b" as never)).toBeUndefined();
  await pool.take(id);
  expect(pool.idleScope(id)).toBeUndefined();
});
