import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { GroupMemory, memoryStat, memoryStatKeys } from "./group-memory.js";
import { LocalGroups, RunMemory, trackMemory, requiredMemory } from "./run-memory.js";
import { workerControl } from "./worker-control.js";

const MiB = 1024 ** 2;

it("raises immediately, decays gradually, and starts cold after a restart", () => {
  const memory = new RunMemory();
  expect(memory.estimate("claude")).toBe(1536 * MiB);
  expect(memory.estimate("claude", 2048 * MiB)).toBe(768 * MiB);
  expect(requiredMemory([], 768 * MiB, false, 2048 * MiB)).toBe(1152 * MiB);
  for (let i = 0; i < 10; i++) memory.observe("claude", 350 * MiB);
  expect(memory.estimate("claude")).toBe(525 * MiB);
  memory.observe("claude", 2500 * MiB);
  expect(memory.estimate("claude")).toBe(3750 * MiB);
  expect(memory.estimate("claude", 2048 * MiB)).toBe(1024 * MiB);
  memory.observe("claude", 350 * MiB);
  expect(memory.estimate("claude")).toBe(3000 * MiB);
  expect(memory.estimate("codex")).toBe(1536 * MiB);
  memory.observe("claude", 400 * MiB, { reservation: 3000 * MiB, oom: true });
  expect(memory.estimate("claude")).toBe(3000 * MiB);
  for (let i = 0; i < 8; i++)
    memory.observe("claude", undefined, { reservation: 3000 * MiB, oom: true });
  expect(memory.estimate("claude")).toBe(3256 * MiB);
  for (let i = 0; i < 10; i++) memory.observe("claude", 10 * MiB);
  expect(memory.estimate("claude")).toBe(512 * MiB);
  expect(new RunMemory().estimate("claude")).toBe(1536 * MiB);
});

it("decays from the actual first reservation on a small computer", () => {
  const memory = new RunMemory();
  const total = 2048 * MiB;
  const reservation = memory.estimate("claude", total);
  memory.observe("claude", 200 * MiB, { reservation });
  expect(memory.estimate("claude", total)).toBe(Math.ceil(reservation * 0.8));
});

it("uses a fresh group's kernel peak and never a reused engine's lifetime peak", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "runner-group-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "memory.peak"), "1234000\n");
  expect(trackMemory(dir, false)().peakBytes).toBe(1234000);
  expect(trackMemory(dir, true)().peakBytes).toBeUndefined();
  if (process.platform === "linux") {
    writeFileSync(join(dir, "cgroup.procs"), String(process.pid));
    expect(trackMemory(dir, true)().memory.peak?.workingBytes).toBeGreaterThan(0);
  }
});

it("charges anonymous memory and unreclaimable kernel memory and excludes the NFS cache", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "runner-stat-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "memory.stat"),
    "anon 200\nkernel 70\nslab_reclaimable 20\nslab_unreclaimable 10\nfile 400\ninactive_file 250\n",
  );
  writeFileSync(join(dir, "memory.peak"), "820");
  const { memory, peakBytes } = trackMemory(dir, false)();
  expect(memory.peak).toMatchObject({
    workingBytes: 250,
    anon: 200,
    file: 400,
    kernel: 70,
    inactive_file: 250,
    slab_unreclaimable: 10,
  });
  expect(peakBytes).toBe(820);
});

it("samples a shared group once, counts new child kills, and marks its aggregate samples", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "shared-engine-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const events = join(dir, "memory.events");
  writeFileSync(events, "oom_kill 2\n");
  const groups = new LocalGroups();
  const a = groups.acquire(dir, true);
  const b = groups.acquire(dir, true);
  expect(a.memory).toBe(b.memory);
  expect(a.finish().oom).toBe(false);
  expect(b.memory.shared).toBe(true);
  writeFileSync(join(dir, "memory.stat"), "anon " + 1800 * MiB);
  writeFileSync(events, "oom_kill 3\n");
  const result = b.finish()!;
  expect(result.oom).toBe(true);
  expect(groups.acquire(dir, true).finish()?.oom).toBe(false);
});

it("lets one heavy cancellation decay without lowering the estimate on small cancellations", () => {
  const memory = new RunMemory();
  memory.observe("engine", 2500 * MiB, { completed: false });
  memory.observe("engine", 10 * MiB, { completed: false });
  expect(memory.estimate("engine")).toBe(3750 * MiB);
  memory.observe("engine", 10 * MiB);
  expect(memory.estimate("engine")).toBe(3000 * MiB);
});

it("credits the combined usage of concurrent turns only against their own group", () => {
  const memory = new LocalGroups().acquire("/missing", true);
  memory.memory.sample("anon 1700");
  expect(
    requiredMemory(
      [
        { bytes: 1000, memory: memory.memory },
        { bytes: 800, memory: memory.memory },
        { bytes: 400 },
      ],
      0,
      false,
    ),
  ).toBe(768 * MiB + 500);
  memory.finish();
});

it("shares one local 1 s timer across tracked groups, keeps peaks exact, and stops after the last release", (t) => {
  vi.useFakeTimers();
  const intervals = vi.spyOn(globalThis, "setInterval");
  const dirA = mkdtempSync(join(tmpdir(), "shared-tick-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "shared-tick-b-"));
  t.onTestFinished(() => {
    vi.useRealTimers();
    intervals.mockRestore();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  });
  writeFileSync(join(dirA, "memory.stat"), "anon 100\nkernel 50\nslab_reclaimable 10\n");
  writeFileSync(
    join(dirB, "memory.stat"),
    "anon 300\nslab_unreclaimable 20\nkernel_stack 5\npagetables 5\n",
  );
  writeFileSync(join(dirA, "memory.events"), "oom_kill 0\n");
  writeFileSync(join(dirB, "memory.events"), "oom_kill 1\n");

  const groups = new LocalGroups();
  const a = groups.acquire(dirA, false);
  const b = groups.acquire(dirB, false);
  expect(intervals).toHaveBeenCalledTimes(1);

  vi.advanceTimersByTime(1000);
  expect(a.memory.peak?.workingBytes).toBe(140);
  expect(b.memory.peak?.workingBytes).toBe(330);

  // Drop A below its peak, spike B, and record an OOM on B.
  writeFileSync(join(dirA, "memory.stat"), "anon 20\n");
  writeFileSync(join(dirB, "memory.stat"), "anon 600\nslab_unreclaimable 20\n");
  writeFileSync(join(dirB, "memory.events"), "oom_kill 2\n");
  vi.advanceTimersByTime(1000);
  expect(a.memory.peak?.workingBytes).toBe(140);
  expect(a.memory.exit?.workingBytes).toBe(20);
  expect(b.memory.peak?.workingBytes).toBe(620);

  const endA = a.finish();
  expect(endA.oom).toBe(false);
  expect(endA.memory.peak?.workingBytes).toBe(140);
  const endB = b.finish();
  expect(endB.oom).toBe(true);
  expect(endB.memory.peak?.workingBytes).toBe(620);

  // No further timer wakes or reads after the last release.
  writeFileSync(join(dirA, "memory.stat"), "anon 999999\n");
  vi.advanceTimersByTime(60_000);
  expect(a.memory.exit?.workingBytes).toBe(20);
});

it("sends only tracked tokens and required counters over SSH and ignores unknown cgroup fields", async (t) => {
  // Confirm memoryStat produces identical accounting from raw text and filtered counter maps.
  const raw =
    "anon 500\nshmem 40\nkernel 90\nslab_reclaimable 30\nslab_unreclaimable 15\nfile 700\ninactive_file 200\npgfault 999999\nworkingset_refault_anon 42\n";
  const picked = {
    anon: 500,
    shmem: 40,
    kernel: 90,
    slab_reclaimable: 30,
    slab_unreclaimable: 15,
    file: 700,
    inactive_file: 200,
  };
  expect(memoryStat(picked)).toEqual(memoryStat(raw));
  expect(
    memoryStat({ anon: 100, slab_unreclaimable: 20, kernel_stack: 10, pagetables: 5 }),
  ).toEqual(memoryStat("anon 100\nslab_unreclaimable 20\nkernel_stack 10\npagetables 5\n"));
  expect(memoryStatKeys).toHaveLength(9);

  // Exercise workerControl's request protocol: only tracked tokens are sent, and cleaned groups stop being requested.
  const root = mkdtempSync(join(tmpdir(), "worker-ctrl-"));
  const stub = join(root, "fake-ssh");
  const log = join(root, "requests.jsonl");
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(
    stub,
    `#!/usr/bin/python3
import json, sys
from pathlib import Path
args = sys.argv[1:]
if "-M" in args:
    print("ready", flush=True)
    for line in sys.stdin:
        cmd = line.strip()
        with Path(${JSON.stringify(log)}).open("a") as f:
            f.write(cmd + "\\n")
        parts = cmd.split()
        if parts[0] == "idle":
            print("true", flush=True)
        else:
            stats = {tok: {"anon": 1000, "kernel": 200, "slab_reclaimable": 50} for tok in parts[1:]}
            print(json.dumps([4096 * 1024, stats]), flush=True)
else:
    print("empty 1 5555")
    print("2048")
    print("anon 1200\\nkernel 200\\nslab_reclaimable 50")
`,
    { mode: 0o700 },
  );
  const control = workerControl(stub, join(root, "sock"), (command, extra) => [...extra, command]);
  try {
    await control.ready;
    expect(await control.memoryBytes()).toBe(4096 * 1024);

    const g1 = new GroupMemory();
    const g2 = new GroupMemory();
    control.track("tok-a", undefined, g1);
    control.track("tok-b", undefined, g2);
    await control.memoryBytes();
    expect(g1.peak?.workingBytes).toBe(1150);
    expect(g2.peak?.workingBytes).toBe(1150);

    const cleaned = await control.clean("tok-a");
    expect(cleaned).toMatchObject({ empty: true, oom: true, peakBytes: 5555 });
    expect(cleaned.memory?.exit?.workingBytes).toBe(1350);

    await control.memoryBytes();
    const sent = (await import("node:fs")).readFileSync(log, "utf8").trim().split("\n");
    expect(sent).toEqual(["sample", "sample tok-a tok-b", "sample tok-b"]);
  } finally {
    control.close();
  }
});
