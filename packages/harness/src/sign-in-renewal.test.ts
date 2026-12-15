import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  keepSignInFresh,
  renewSignIn,
  resetSignInRenewalsForTest,
  signInKeeperIntervalMs,
  signInRenewalAbandonMs,
  signInRenewalCooldownMs,
  signInRenewalEndingMs,
  signInRenewalsUnderWay,
  type RenewableSignIn,
} from "./sign-in-renewal.js";
import { workerEligibility } from "./worker-sign-in.js";

beforeEach(() => resetSignInRenewalsForTest());
afterEach(() => vi.useRealTimers());

/** A sign-in file stand-in: the credential, and an engine that may renew it. */
function signIn(initial: string) {
  let credential: string | undefined = initial;
  const gate = Promise.withResolvers<void>();
  return {
    read: vi.fn(async (): Promise<RenewableSignIn | undefined> =>
      credential === undefined ? undefined : { credential, expiresAt: undefined },
    ),
    set: (value: string | undefined) => (credential = value),
    gate,
  };
}

it("runs one renewal for every caller at once, and each reads the result", async () => {
  const file = signIn("old");
  const start = vi.fn(async () => {
    await file.gate.promise;
    file.set("new");
  });
  const key = randomUUID();
  const both = Promise.all([
    renewSignIn(key, { start, read: file.read, waitMs: 60_000 }),
    renewSignIn(key, { start, read: file.read, waitMs: 60_000 }),
  ]);
  await vi.waitFor(() => expect(start).toHaveBeenCalled());
  file.gate.resolve();
  expect(await both).toEqual(["renewed", "renewed"]);
  expect(start).toHaveBeenCalledTimes(1);
});

it("stops waiting on a slow renewal but never stops it: later callers join it", async () => {
  const file = signIn("old");
  let stopped = false;
  const start = vi.fn(async () => {
    await file.gate.promise;
    file.set("new");
  });
  const key = randomUUID();
  // The renewal takes longer than this caller waits.
  expect(await renewSignIn(key, { start, read: file.read, waitMs: 0 })).toBe("pending");
  // A Runner that stops meanwhile can wait for it.
  expect(signInRenewalsUnderWay()).toHaveLength(1);
  expect(await renewSignIn(key, { start, read: file.read, waitMs: 0 })).toBe("pending");
  expect(start).toHaveBeenCalledTimes(1);
  const later = renewSignIn(key, {
    start: async () => {
      stopped = true;
    },
    read: file.read,
    waitMs: 60_000,
  });
  file.gate.resolve();
  expect(await later).toBe("renewed");
  await vi.waitFor(() => expect(signInRenewalsUnderWay()).toHaveLength(0));
  expect(stopped).toBe(false);
  expect(start).toHaveBeenCalledTimes(1);
});

it("after a renewal that changed nothing, starts none for about a minute", async () => {
  let now = 1_000_000;
  const file = signIn("same");
  const start = vi.fn(async () => undefined);
  const key = randomUUID();
  const ask = () => renewSignIn(key, { start, read: file.read, waitMs: 60_000, now: () => now });
  expect(await ask()).toBe("unchanged");
  expect(await ask()).toBe("cooling");
  now += signInRenewalCooldownMs - 1;
  expect(await ask()).toBe("cooling");
  expect(start).toHaveBeenCalledTimes(1);
  now += 1;
  // A renewal that could not even run counts the same.
  start.mockRejectedValueOnce(new Error("offline"));
  expect(await ask()).toBe("unchanged");
  expect(await ask()).toBe("cooling");
  expect(start).toHaveBeenCalledTimes(2);
  // A renewal that signs nothing in (signed out) changed nothing either.
  now += signInRenewalCooldownMs;
  start.mockImplementationOnce(async () => {
    file.set(undefined);
  });
  expect(await ask()).toBe("unchanged");
});

it("counts only a later expiry on disk as renewed, and reports each attempt once", async () => {
  let now = 0;
  let current: RenewableSignIn = { credential: "old", expiresAt: 1_000 };
  const finished = vi.fn();
  const attempt = (after: RenewableSignIn, error?: Error) =>
    renewSignIn("effect", {
      start: async () => {
        current = after;
        if (error) throw error;
      },
      read: async () => current,
      waitMs: 60_000,
      now: () => (now += signInRenewalCooldownMs),
      finished,
    });
  // Another credential that ends no later is not what a renewal is for.
  expect(await attempt({ credential: "other", expiresAt: 1_000 })).toBe("unchanged");
  // How the engine ended does not matter once the new sign-in is there.
  const error = new Error("exit 1");
  expect(await attempt({ credential: "new", expiresAt: 2_000 }, error)).toBe("renewed");
  expect(finished.mock.calls).toEqual([
    [{ renewed: false, elapsedMs: expect.any(Number) }],
    [{ renewed: true, elapsedMs: expect.any(Number), error }],
  ]);
});

it("starts nothing for a sign-in that is no longer due, or cannot be read just now", async () => {
  let current: RenewableSignIn | undefined;
  const start = vi.fn(async () => {
    current = { credential: "new", expiresAt: 2_000 };
  });
  const attempt = () =>
    renewSignIn("due", {
      start,
      read: async () => current,
      due: ({ expiresAt }) => expiresAt! < 2_000,
      waitMs: 60_000,
    });
  expect(await attempt()).toBe("unchanged");
  // Renewed by something else since the caller looked.
  current = { credential: "other", expiresAt: 3_000 };
  expect(await attempt()).toBe("renewed");
  expect(start).not.toHaveBeenCalled();
  // Neither counts as an attempt that the next one waits for.
  current = { credential: "old", expiresAt: 1_000 };
  expect(await attempt()).toBe("renewed");
  expect(start).toHaveBeenCalledOnce();
});

it("waits longer after several renewals in a row changed nothing, and afresh for a new sign-in", async () => {
  let now = 0;
  let current: RenewableSignIn = { credential: "old", expiresAt: 1_000 };
  const start = vi.fn(async () => undefined);
  const ask = () =>
    renewSignIn("backoff", { start, read: async () => current, waitMs: 60_000, now: () => now });
  const minutesUntilNext = async () => {
    for (let minutes = 0; ; minutes += 1) {
      if ((await ask()) === "unchanged") return minutes;
      now += signInRenewalCooldownMs;
    }
  };
  const waits = [];
  for (let failed = 0; failed < 8; failed += 1) waits.push(await minutesUntilNext());
  expect(waits).toEqual([0, 1, 1, 1, 2, 4, 8, 8]);
  // Another sign-in, such as after the person signed in again, starts over.
  now += 8 * signInRenewalCooldownMs;
  current = { credential: "signed in again", expiresAt: 2_000 };
  expect([await minutesUntilNext(), await minutesUntilNext()]).toEqual([0, 1]);
});

it("gives up on a renewal that never ends, lets one other start if even that ends nothing, and no more", async () => {
  vi.useFakeTimers();
  const file = signIn("old");
  const stuck = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const finished = vi.fn();
  const start = vi.fn(
    (_givenUp: AbortSignal) => stuck[start.mock.calls.length - 1]?.promise ?? Promise.resolve(),
  );
  const ask = () => renewSignIn("stuck", { start, read: file.read, waitMs: 1_000, finished });
  const outcome = async () => {
    const asked = ask();
    await vi.advanceTimersByTimeAsync(1_000);
    return asked;
  };
  expect(await outcome()).toBe("pending");
  await vi.advanceTimersByTimeAsync(signInRenewalAbandonMs - 3_000);
  // Still the same one, which everybody joins.
  expect(await outcome()).toBe("pending");
  expect(start.mock.lastCall![0].aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(start.mock.lastCall![0].aborted).toBe(true);
  // Nothing else starts, and no Runner stops, while its engine is being ended.
  expect(await outcome()).toBe("pending");
  expect(signInRenewalsUnderWay()).toHaveLength(1);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(signInRenewalEndingMs);
  expect(start).toHaveBeenCalledOnce();
  expect(finished).toHaveBeenCalledExactlyOnceWith({
    renewed: false,
    abandoned: true,
    elapsedMs: expect.any(Number),
  });
  // A Runner that is stopping waits for it no longer either.
  expect(signInRenewalsUnderWay()).toEqual([]);
  await vi.advanceTimersByTimeAsync(signInRenewalCooldownMs);
  expect(await outcome()).toBe("pending");
  expect(start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(
    signInRenewalAbandonMs + signInRenewalEndingMs + signInRenewalCooldownMs,
  );
  expect(await outcome()).toBe("cooling");
  // One of them ended after all.
  stuck[0]!.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(await outcome()).toBe("unchanged");
  expect(start).toHaveBeenCalledTimes(3);
});

it("looks after a sign-in with one timer while any Run uses it, and none afterwards", async () => {
  vi.useFakeTimers();
  let due = false;
  const read = vi.fn(async () => ({ credential: "a", expiresAt: 1 }));
  const renew = vi.fn(async () => undefined);
  const keep = () => keepSignInFresh("file", { read, renew, due: () => due });
  const [first, second] = [keep(), keep()];
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(0);
  // Once at once, for a Run that starts close to the expiry.
  expect(read).toHaveBeenCalledTimes(1);
  expect(renew).not.toHaveBeenCalled();
  due = true;
  await vi.advanceTimersByTimeAsync(signInKeeperIntervalMs);
  expect(renew).toHaveBeenCalledTimes(1);
  first();
  first();
  // A failed look is followed by the next one.
  renew.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(2 * signInKeeperIntervalMs);
  expect(renew).toHaveBeenCalledTimes(3);
  // The Run that began last knows the engine installed now.
  const updated = vi.fn(async () => undefined);
  const third = keepSignInFresh("file", { read, renew: updated, due: () => true });
  await vi.advanceTimersByTimeAsync(signInKeeperIntervalMs);
  expect(updated).toHaveBeenCalledTimes(1);
  expect(renew).toHaveBeenCalledTimes(3);
  third();
  second();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10 * signInKeeperIntervalMs);
  expect(renew).toHaveBeenCalledTimes(3);
});

it("keeps each sign-in's renewals apart", async () => {
  const a = signIn("a");
  const b = signIn("b");
  const startA = vi.fn(async () => undefined);
  const startB = vi.fn(async () => {
    b.set("b2");
  });
  expect(await renewSignIn("a-file", { start: startA, read: a.read, waitMs: 60_000 })).toBe(
    "unchanged",
  );
  expect(await renewSignIn("b-file", { start: startB, read: b.read, waitMs: 60_000 })).toBe(
    "renewed",
  );
  // A renewal that changed the sign-in leaves the next one free to run.
  expect(await renewSignIn("b-file", { start: startB, read: b.read, waitMs: 60_000 })).toBe(
    "unchanged",
  );
  expect(startB).toHaveBeenCalledTimes(2);
});

it("offers a subscription to workers only for an engine that keeps renewal on the computer", () => {
  expect(workerEligibility("subscription")).toMatchObject({ allowed: false });
  expect(workerEligibility("subscription", { subscription: true })).toEqual({ allowed: true });
});
