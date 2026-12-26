import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { holdClaudeStart } from "./sign-in-hold.js";

const hour = 3_600_000;
let home: string;
let file: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "claude-sign-in-"));
  file = join(home, ".credentials.json");
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(home, { recursive: true, force: true });
});

const write = (accessToken: string, msLeft: number) =>
  writeFile(
    file,
    JSON.stringify({ claudeAiOauth: { accessToken, expiresAt: Date.now() + msLeft } }),
    { mode: 0o600 },
  );

/** What a Claude that is renewing keeps beside the sign-in, touched `agoMs` ago. */
const renewingLock = async (agoMs = 0) => {
  const lock = join(home, ".oauth_refresh.lock");
  await mkdir(lock, { recursive: true });
  const touched = new Date(Date.now() - agoMs);
  await utimes(lock, touched, touched);
  return () => rm(lock, { recursive: true });
};

/** Passes `ms` in steps short enough for a held start to look at the disk between them. */
const pass = async (ms: number, each: () => Promise<unknown> = async () => undefined) => {
  for (let passed = 0; passed < ms; passed += 5_000) {
    await each();
    await vi.advanceTimersByTimeAsync(5_000);
  }
};

it("has a start that renews the sign-in by itself wait until the new one is on disk", async () => {
  vi.useFakeTimers();
  await write("old", 4 * 60_000);
  const hold = await holdClaudeStart(file);
  expect(hold.renews).toBe(true);
  const done = vi.fn();
  void hold.over().then(done);
  // Its time counts from when it has initialized, however long that took.
  await pass(110_000);
  hold.initialized();
  await pass(85_000);
  expect(done).not.toHaveBeenCalled();
  await write("new", 8 * hour);
  await vi.waitFor(() => expect(done).toHaveBeenCalled());
  // One that never initialized has ended, and there is nothing to wait for.
  await write("old", 4 * 60_000);
  const failed = await holdClaudeStart(file);
  failed.failed();
  await failed.over();
});

it("holds a start that turned out to be too early to renew only while a Claude is renewing", async () => {
  // Near enough that it might have renewed, and not near enough once it has initialized.
  await write("old", 5 * 60_000 + 25_000);
  const hold = await holdClaudeStart(file);
  expect(hold.renews).toBe(true);
  hold.initialized();
  await hold.over();
  const renewing = await holdClaudeStart(file);
  const release = await renewingLock();
  const done = vi.fn();
  vi.useFakeTimers();
  renewing.initialized();
  void renewing.over().then(done);
  await pass(30_000, renewingLock);
  expect(done).not.toHaveBeenCalled();
  await release();
  await pass(10_000);
  await vi.waitFor(() => expect(done).toHaveBeenCalled());
});

it("lets any other start end at once, unless a Claude says it is renewing", async () => {
  await write("old", hour);
  const hold = await holdClaudeStart(file);
  expect(hold.renews).toBe(false);
  await hold.over();
  // On macOS there is no file to read an expiry from.
  await rm(file);
  const unknown = await holdClaudeStart(file);
  expect(unknown.renews).toBe(false);
  vi.useFakeTimers();
  const release = await renewingLock();
  const done = vi.fn();
  void unknown.over().then(done);
  await pass(30_000, renewingLock);
  expect(done).not.toHaveBeenCalled();
  await release();
  // Another that waited for it takes it over within a moment.
  await vi.advanceTimersByTimeAsync(2_000);
  await pass(10_000, renewingLock);
  expect(done).not.toHaveBeenCalled();
  await release();
  await pass(10_000);
  await vi.waitFor(() => expect(done).toHaveBeenCalled());
});
