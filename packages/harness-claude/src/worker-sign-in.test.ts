import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetSignInRenewalsForTest,
  signInKeeperIntervalMs,
  signInRenewalAbandonMs,
  signInRenewalCooldownMs,
  signInRenewalsUnderWay,
} from "@opensteer/harness";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claudeRenewalMarginMs } from "./worker-relay.js";
import {
  ClaudeRenewalError,
  holdClaudeStart,
  openClaudeWorkerRelay,
  renewClaudeSignIn,
  type ClaudeRenewal,
} from "./worker-sign-in.js";

const hour = 3_600_000;
let home: string;
let file: string;
beforeEach(async () => {
  resetSignInRenewalsForTest();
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

/** An installed Claude that does `effect` when it is started, and ends when told to. */
function claude(effect: () => Promise<void>, currentVersion = "2.1.347") {
  const finished = vi.fn();
  const end = vi.fn();
  const stop = vi.fn(async (): Promise<void> => undefined);
  const start = vi.fn(async () => {
    const exited = Promise.withResolvers<{ code: number; signal: null }>();
    end.mockImplementation(() => exited.resolve({ code: 0, signal: null }));
    stop.mockImplementation(async () => exited.resolve({ code: 0, signal: null }));
    void effect();
    return { exited: exited.promise, end, stop };
  });
  return {
    executable: "/opt/claude/2.1.347",
    version: "2.1.347",
    currentVersion: async () => currentVersion,
    start,
    end,
    stop,
    finished,
  } satisfies ClaudeRenewal & { end: unknown; stop: unknown };
}

it("never starts a copy of Claude other than the one in use", async () => {
  await write("old", 60_000);
  const replaced = claude(() => write("new", hour), "2.1.294");
  expect(await renewClaudeSignIn(file, replaced)).toBe("unchanged");
  expect(replaced.start).not.toHaveBeenCalled();
  const [result] = replaced.finished.mock.lastCall!;
  expect(result).toMatchObject({ renewed: false, exit: undefined });
  expect(result.error).toBeInstanceOf(ClaudeRenewalError);
});

it("holds Claude until the renewed sign-in is on disk, and no longer", async () => {
  await write("old", 60_000);
  const answered = Promise.withResolvers<void>();
  const slow = claude(() => answered.promise.then(() => write("new", hour)));
  const renewed = renewClaudeSignIn(file, slow);
  // Started and initialized, it has answered all it was asked, and is kept all the same.
  await vi.waitFor(() => expect(slow.start).toHaveBeenCalled());
  expect(await renewClaudeSignIn(file, slow, 300)).toBe("pending");
  expect(slow.end).not.toHaveBeenCalled();
  answered.resolve();
  expect(await renewed).toBe("renewed");
  expect(slow.end).toHaveBeenCalledOnce();
  expect(slow.finished.mock.lastCall![0]).toMatchObject({ renewed: true, exit: { code: 0 } });
  // One that renews nothing is ended too, once nothing can come of it any more.
  resetSignInRenewalsForTest();
  await write("old", 60_000);
  const idle = { ...claude(async () => undefined), holdMs: 200 };
  expect(await renewClaudeSignIn(file, idle)).toBe("unchanged");
  expect(idle.end).toHaveBeenCalledOnce();
});

it("renews ahead of expiry while a relay is open, without any request, and tries again", async () => {
  vi.useFakeTimers();
  await write("old", claudeRenewalMarginMs + signInKeeperIntervalMs / 2);
  const effects = [async () => undefined, () => write("new", 8 * hour)];
  const renewal = claude(async () => effects.shift()?.());
  const relay = await openClaudeWorkerRelay(file, renewal);
  const other = await openClaudeWorkerRelay(file, renewal);
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(renewal.start).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(signInKeeperIntervalMs);
    await vi.waitFor(() => expect(renewal.start).toHaveBeenCalledTimes(1));
    await pass(95_000);
    await vi.waitFor(() => expect(renewal.finished).toHaveBeenCalledTimes(1));
    // It had no effect, so it is made again well before the sign-in ends.
    await relay.close();
    await vi.advanceTimersByTimeAsync(signInRenewalCooldownMs + 2 * signInKeeperIntervalMs);
    await vi.waitFor(() => expect(renewal.finished).toHaveBeenCalledTimes(2));
    expect(renewal.finished.mock.lastCall![0]).toMatchObject({ renewed: true });
  } finally {
    await Promise.all([relay.close(), other.close()]);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("starts no Claude for a sign-in renewed by something else in the meantime", async () => {
  await write("old", 60_000);
  const late = {
    ...claude(async () => undefined),
    // Asking the copy for its version takes a moment, in which another Claude renews.
    currentVersion: async () => {
      await write("new", 8 * hour);
      return "2.1.347";
    },
  };
  expect(await renewClaudeSignIn(file, late)).toBe("renewed");
  expect(late.start).not.toHaveBeenCalled();
  expect(late.finished.mock.lastCall![0]).toMatchObject({ renewed: true, started: false });
});

it("starts no Claude for a sign-in that cannot be read just before the start", async () => {
  await write("old", 60_000);
  const late = {
    ...claude(async () => undefined),
    currentVersion: async () => {
      await writeFile(file, "{", { mode: 0o600 });
      return "2.1.347";
    },
  };
  expect(await renewClaudeSignIn(file, late)).toBe("unchanged");
  expect(late.start).not.toHaveBeenCalled();
});

it("does not end a Claude that says it is still renewing, however long its hold was", async () => {
  vi.useFakeTimers();
  await write("old", 60_000);
  const slow = claude(async () => undefined);
  const renewed = renewClaudeSignIn(file, slow, 10 * 60_000);
  await vi.waitFor(() => expect(slow.start).toHaveBeenCalled());
  await pass(120_000, renewingLock);
  expect(slow.end).not.toHaveBeenCalled();
  // Claude saves first and lets go of its lock after.
  await write("new", 8 * hour);
  await pass(10_000, renewingLock);
  expect(slow.end).not.toHaveBeenCalled();
  await (
    await renewingLock()
  )();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await renewed).toBe("renewed");
});

it("does not wait for ever on a Claude that says it is renewing, or on one that was killed", async () => {
  vi.useFakeTimers();
  await write("old", 60_000);
  const stuck = claude(async () => undefined);
  void renewClaudeSignIn(file, stuck, 0);
  await vi.waitFor(() => expect(stuck.start).toHaveBeenCalled());
  await pass(295_000, renewingLock);
  expect(stuck.end).not.toHaveBeenCalled();
  await pass(10_000, renewingLock);
  await vi.waitFor(() => expect(stuck.end).toHaveBeenCalled());
  // Nobody has touched this lock for over a minute.
  resetSignInRenewalsForTest();
  await renewingLock(61_000);
  const after = claude(async () => undefined);
  void renewClaudeSignIn(file, after, 0);
  await vi.waitFor(() => expect(after.start).toHaveBeenCalled());
  await pass(85_000);
  expect(after.end).not.toHaveBeenCalled();
  await pass(10_000);
  await vi.waitFor(() => expect(after.end).toHaveBeenCalled());
});

it("stops a Claude given up on, but not while one says that it is renewing", async () => {
  vi.useFakeTimers();
  await write("old", 60_000);
  const hung = claude(async () => undefined);
  void renewClaudeSignIn(file, hung, 0);
  await vi.waitFor(() => expect(hung.start).toHaveBeenCalled());
  // Its input ends, and it does not.
  hung.end.mockImplementation(() => undefined);
  await pass(signInRenewalAbandonMs - 5_000);
  await vi.waitFor(() => expect(hung.end).toHaveBeenCalled());
  expect(hung.stop).not.toHaveBeenCalled();
  // A Claude saves the sign-in just then, for longer than the giving up is waited for.
  await pass(150_000, renewingLock);
  expect(hung.finished.mock.lastCall![0]).toMatchObject({ abandoned: true, renewed: false });
  expect(hung.stop).not.toHaveBeenCalled();
  // No Runner stops meanwhile.
  expect(signInRenewalsUnderWay()).toHaveLength(1);
  // It hangs there, so nothing touches its lock any more.
  await pass(55_000);
  expect(hung.stop).not.toHaveBeenCalled();
  await pass(15_000);
  await vi.waitFor(() => expect(hung.stop).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(signInRenewalsUnderWay()).toEqual([]));
});

it("stops a Claude given up on that says for ever that it is renewing", async () => {
  vi.useFakeTimers();
  await write("old", 60_000);
  const endless = claude(async () => undefined);
  void renewClaudeSignIn(file, endless, 0);
  await vi.waitFor(() => expect(endless.start).toHaveBeenCalled());
  endless.end.mockImplementation(() => undefined);
  await pass(signInRenewalAbandonMs + 4 * 60_000, renewingLock);
  expect(endless.stop).not.toHaveBeenCalled();
  await pass(70_000, renewingLock);
  await vi.waitFor(() => expect(endless.stop).toHaveBeenCalledOnce());
});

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

it("ends a Claude soon after it gave up, so that the next attempt comes in time", async () => {
  vi.useFakeTimers();
  await write("old", 4 * 60_000);
  const refused = claude(async () => undefined);
  const renewed = renewClaudeSignIn(file, refused, 10 * 60_000);
  await vi.waitFor(() => expect(refused.start).toHaveBeenCalled());
  await pass(5_000, renewingLock);
  await (
    await renewingLock()
  )();
  expect(refused.end).not.toHaveBeenCalled();
  await pass(15_000);
  await vi.waitFor(() => expect(refused.end).toHaveBeenCalled());
  expect(await renewed).toBe("unchanged");
});
