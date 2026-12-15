import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { LocalGroups, RunMemory, trackMemory, requiredMemory } from "./run-memory.js";

const MiB = 1024 ** 2;

it("raises immediately, decays gradually, and remembers one estimate across restarts", (t) => {
  const root = mkdtempSync(join(tmpdir(), "runner-memory-"));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "memory.json");
  const memory = new RunMemory(file);
  expect(memory.estimate("claude")).toBe(1536 * MiB);
  expect(memory.estimate("claude", 2048 * MiB)).toBe(768 * MiB);
  expect(requiredMemory([], 768 * MiB, false, 2048 * MiB)).toBe(1152 * MiB);
  for (let i = 0; i < 10; i++) memory.observe("claude", 350 * MiB);
  expect(memory.estimate("claude")).toBe(525 * MiB);
  memory.observe("claude", 2500 * MiB);
  expect(memory.estimate("claude")).toBe(3750 * MiB);
  expect(memory.estimate("claude", 2048 * MiB)).toBe(1024 * MiB);
  memory.observe("claude", 350 * MiB);
  const restarted = new RunMemory(file);
  expect(restarted.estimate("claude")).toBe(3000 * MiB);
  expect(restarted.estimate("codex")).toBe(1536 * MiB);
  restarted.observe("claude", 400 * MiB, { reservation: 3000 * MiB, oom: true });
  expect(restarted.estimate("claude")).toBe(3000 * MiB);
  for (let i = 0; i < 8; i++)
    restarted.observe("claude", undefined, { reservation: 3000 * MiB, oom: true });
  expect(new RunMemory(file).estimate("claude")).toBe(3256 * MiB);
  for (let i = 0; i < 10; i++) restarted.observe("claude", 10 * MiB);
  expect(restarted.estimate("claude")).toBe(512 * MiB);
  writeFileSync(file, "{");
  expect(new RunMemory(file).estimate("claude")).toBe(1536 * MiB);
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

it("samples a shared group once, counts new child kills, and keeps its history separate", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "shared-engine-"));
  t.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const events = join(dir, "memory.events");
  writeFileSync(events, "oom_kill 2\n");
  const groups = new LocalGroups();
  const a = groups.acquire(dir, true);
  const b = groups.acquire(dir, true);
  expect(a.memory).toBe(b.memory);
  expect(a.finish().oom).toBe(false);
  expect(b.memory.concurrency).toBe(2);
  writeFileSync(join(dir, "memory.stat"), "anon " + 1800 * MiB);
  writeFileSync(events, "oom_kill 3\n");
  const result = b.finish()!;
  expect(result.oom).toBe(true);
  expect(groups.acquire(dir, true).finish()?.oom).toBe(false);
  const memory = new RunMemory();
  for (let i = 0; i < 10; i++) memory.observe("codex:shared", result.memory.peak?.workingBytes);
  expect(memory.estimate("codex:shared")).toBe(2700 * MiB);
  expect(memory.estimate("codex")).toBe(1536 * MiB);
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
