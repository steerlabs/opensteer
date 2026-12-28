import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId, HarnessIdSchema, type EnvironmentId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileRunnerIdentityStore,
  RunnerDataDirectoryLock,
  inspectRunnerIdentity,
  loadOrCreateRunnerIdentity,
  providerContinuationIdentityProjector,
} from "./identity.js";

// Everything a contender does with the directory passes here first, so a test can hold it there.
const disk = vi.hoisted(() => ({
  before: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const held =
    <A extends unknown[], R>(step: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await disk.before?.();
      return step(...args);
    };
  return {
    ...real,
    link: held(real.link),
    lstat: held(real.lstat as (...args: unknown[]) => Promise<unknown>),
    mkdir: held(real.mkdir as (...args: unknown[]) => Promise<unknown>),
    open: held(real.open),
    readdir: held(real.readdir as (...args: unknown[]) => Promise<unknown>),
    rename: held(real.rename),
    rm: held(real.rm),
    rmdir: held(real.rmdir),
    utimes: held(real.utimes),
    writeFile: held(real.writeFile as (...args: unknown[]) => Promise<void>),
  };
});

interface Pause {
  stepsLeft: number;
  readonly reached: PromiseWithResolvers<void>;
  readonly resume: PromiseWithResolvers<void>;
}
const pauses = new AsyncLocalStorage<Pause>();
disk.before = async () => {
  const pause = pauses.getStore();
  if (!pause || pause.stepsLeft-- !== 0) return;
  pause.reached.resolve();
  await pause.resume.promise;
};

/** Runs something that stops just before its nth step in the directory. */
function pausedAt<T>(step: number, run: () => Promise<T>) {
  const pause: Pause = {
    stepsLeft: step,
    reached: Promise.withResolvers<void>(),
    resume: Promise.withResolvers<void>(),
  };
  const outcome = pauses.run(pause, run).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  const paused = Promise.race([pause.reached.promise.then(() => true), outcome.then(() => false)]);
  return { outcome, paused, resume: () => pause.resume.resolve() };
}

const directories: string[] = [];

/** An agents Runner has exactly one work location; a module-only one has none. */
function agentEnvironmentIds(identity: { readonly environmentId: EnvironmentId | null }) {
  return identity.environmentId === null ? [] : [identity.environmentId];
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("Runner identity", () => {
  it("reports whether a persisted identity has completed enrollment", async () => {
    const directory = await temporaryDirectory();
    await expect(inspectRunnerIdentity(directory)).resolves.toBeNull();

    const store = new FileRunnerIdentityStore({ dataDirectory: directory });
    const identity = await store.loadOrCreate();
    await expect(inspectRunnerIdentity(directory)).resolves.toEqual({
      enrolled: false,
      environmentId: identity.environmentId,
      runnerId: identity.runnerId,
    });

    await store.acceptHostConnection({
      connectionGeneration: 1,
      environmentIds: agentEnvironmentIds(identity),
      reenrolled: false,
      runnerId: identity.runnerId,
    });
    await expect(inspectRunnerIdentity(directory)).resolves.toEqual({
      enrolled: true,
      environmentId: identity.environmentId,
      runnerId: identity.runnerId,
    });
  });

  it("persists stable IDs in a mode-safe file", async () => {
    const directory = await temporaryDirectory();
    const first = await loadOrCreateRunnerIdentity({ dataDirectory: directory });
    const second = await loadOrCreateRunnerIdentity({ dataDirectory: directory });

    expect(second).toEqual(first);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, "identity.json"))).mode & 0o777).toBe(0o600);
  });

  it("upgrades a version 2 agent identity without changing its enrolled identity", async () => {
    const directory = await temporaryDirectory();
    const identityPath = join(directory, "identity.json");
    const store = new FileRunnerIdentityStore({ dataDirectory: directory });
    const created = await store.loadOrCreate();
    const currentFile = JSON.parse(await readFile(identityPath, "utf8")) as Record<string, unknown>;
    const legacyFile = { ...currentFile, version: 2 };
    await writeFile(identityPath, `${JSON.stringify(legacyFile, undefined, 2)}\n`, { mode: 0o600 });

    const loaded = await new FileRunnerIdentityStore({
      dataDirectory: directory,
      ...(created.environmentId ? { environmentId: created.environmentId } : {}),
      runnerId: created.runnerId,
    }).loadOrCreate();
    expect(loaded).toMatchObject({
      createdAt: created.createdAt,
      environmentId: created.environmentId,
      lastConnectionGeneration: created.lastConnectionGeneration,
      publicKeyPem: created.publicKeyPem,
      runnerId: created.runnerId,
      version: 3,
    });
    expect(JSON.parse(await readFile(identityPath, "utf8"))).toEqual({
      ...legacyFile,
      version: 3,
    });

    await store.acceptHostConnection({
      connectionGeneration: created.lastConnectionGeneration + 1,
      environmentIds: agentEnvironmentIds(created),
      reenrolled: false,
      runnerId: created.runnerId,
    });
    expect(JSON.parse(await readFile(identityPath, "utf8"))).toEqual({
      ...legacyFile,
      lastConnectionGeneration: created.lastConnectionGeneration + 1,
      version: 3,
    });
  });

  it("does not rewrite a version 2 identity whose key pair is invalid", async () => {
    const directory = await temporaryDirectory();
    const identityPath = join(directory, "identity.json");
    await loadOrCreateRunnerIdentity({ dataDirectory: directory });
    const currentFile = JSON.parse(await readFile(identityPath, "utf8")) as Record<string, unknown>;
    const invalidLegacyFile = {
      ...currentFile,
      privateKeyPem: "not a private key".repeat(8),
      version: 2,
    };
    await writeFile(identityPath, `${JSON.stringify(invalidLegacyFile, undefined, 2)}\n`, {
      mode: 0o600,
    });

    await expect(loadOrCreateRunnerIdentity({ dataDirectory: directory })).rejects.toThrow(
      /invalid key/u,
    );
    expect(JSON.parse(await readFile(identityPath, "utf8"))).toEqual(invalidLegacyFile);
  });

  it("projects private provider paths into stable Runner-scoped identities", async () => {
    const firstDirectory = await temporaryDirectory();
    const firstIdentity = await loadOrCreateRunnerIdentity({ dataDirectory: firstDirectory });
    const reloadedIdentity = await loadOrCreateRunnerIdentity({ dataDirectory: firstDirectory });
    const secondIdentity = await loadOrCreateRunnerIdentity({
      dataDirectory: await temporaryDirectory(),
    });
    const project = providerContinuationIdentityProjector(firstIdentity.privateKey);
    const privateIdentity = {
      continuationKey: "codex:home:/Users/person/.codex",
      driverKind: HarnessIdSchema.parse("codex"),
    };
    const projected = project(privateIdentity);

    expect(projected).toEqual(project(privateIdentity));
    expect(
      providerContinuationIdentityProjector(reloadedIdentity.privateKey)(privateIdentity),
    ).toEqual(projected);
    expect(projected.continuationKey).toMatch(/^runner:v1:[A-Za-z0-9_-]{43}$/);
    expect(projected.continuationKey).not.toContain("person");
    expect(
      project({ ...privateIdentity, continuationKey: "codex:home:/Users/test/.codex" }),
    ).not.toEqual(projected);
    expect(
      project({ ...privateIdentity, driverKind: HarnessIdSchema.parse("claude") }),
    ).not.toEqual(projected);
    expect(
      providerContinuationIdentityProjector(secondIdentity.privateKey)(privateIdentity),
    ).not.toEqual(projected);
  });

  it("fails when configured IDs disagree with persisted identity", async () => {
    const directory = await temporaryDirectory();
    const identity = await loadOrCreateRunnerIdentity({ dataDirectory: directory });
    await expect(
      loadOrCreateRunnerIdentity({
        dataDirectory: directory,
        ...(identity.environmentId ? { environmentId: identity.environmentId } : {}),
        runnerId: createId("runner"),
      }),
    ).rejects.toThrow("does not match");
  });

  it("persists and enforces a monotonic Host connection generation", async () => {
    const directory = await temporaryDirectory();
    const store = new FileRunnerIdentityStore({ dataDirectory: directory });
    const identity = await store.loadOrCreate();
    const accepted = await store.acceptHostConnection({
      connectionGeneration: 1,
      environmentIds: agentEnvironmentIds(identity),
      reenrolled: false,
      runnerId: identity.runnerId,
    });
    expect(accepted.lastConnectionGeneration).toBe(1);
    expect((await store.loadOrCreate()).lastConnectionGeneration).toBe(1);
    await expect(
      store.acceptHostConnection({
        connectionGeneration: 1,
        environmentIds: agentEnvironmentIds(identity),
        reenrolled: false,
        runnerId: identity.runnerId,
      }),
    ).rejects.toThrow(/did not advance/);
  });

  it("assigns a work location once when an enrolled browser computer starts agents", async () => {
    const directory = await temporaryDirectory();
    const browserStore = new FileRunnerIdentityStore({
      dataDirectory: directory,
      environmentless: true,
    });
    const browser = await browserStore.loadOrCreate();
    expect(browser.environmentId).toBeNull();
    await browserStore.acceptHostConnection({
      connectionGeneration: 1,
      environmentIds: [],
      reenrolled: true,
      runnerId: browser.runnerId,
    });
    const agents = await new FileRunnerIdentityStore({ dataDirectory: directory }).loadOrCreate();
    expect(agents.environmentId).not.toBeNull();
    expect(agents.runnerId).toBe(browser.runnerId);
    expect(agents.publicKeyPem).toBe(browser.publicKeyPem);
    expect(agents.lastConnectionGeneration).toBe(1);
    const offAgain = await browserStore.loadOrCreate();
    expect(offAgain.environmentId).toBe(agents.environmentId);
    expect(
      (await new FileRunnerIdentityStore({ dataDirectory: directory }).loadOrCreate())
        .environmentId,
    ).toBe(agents.environmentId);
  });

  it("keeps a saved work location through a connection that advertises no agents", async () => {
    // A reach-only computer advertises shell alone, so the Host acknowledges no
    // environment. The same computer runs agents again the moment its owner
    // turns that back on, and it must still know where its work happens.
    const directory = await temporaryDirectory();
    const store = new FileRunnerIdentityStore({ dataDirectory: directory });
    const identity = await store.loadOrCreate();

    const accepted = await store.acceptHostConnection({
      connectionGeneration: 1,
      environmentIds: [],
      reenrolled: false,
      runnerId: identity.runnerId,
    });

    expect(accepted.environmentId).toBe(identity.environmentId);
    await expect(
      store.acceptHostConnection({
        connectionGeneration: 2,
        environmentIds: [createId("environment")],
        reenrolled: false,
        runnerId: identity.runnerId,
      }),
    ).rejects.toThrow(/different execution environment/);
  });

  it("starts a new connection generation lineage after re-enrollment", async () => {
    const directory = await temporaryDirectory();
    const store = new FileRunnerIdentityStore({ dataDirectory: directory });
    const identity = await store.loadOrCreate();
    await store.acceptHostConnection({
      connectionGeneration: 7,
      environmentIds: agentEnvironmentIds(identity),
      reenrolled: false,
      runnerId: identity.runnerId,
    });

    const reenrolled = await store.acceptHostConnection({
      connectionGeneration: 1,
      environmentIds: agentEnvironmentIds(identity),
      reenrolled: true,
      runnerId: identity.runnerId,
    });

    expect(reenrolled.lastConnectionGeneration).toBe(1);
    await expect(
      store.acceptHostConnection({
        connectionGeneration: 1,
        environmentIds: agentEnvironmentIds(identity),
        reenrolled: false,
        runnerId: identity.runnerId,
      }),
    ).rejects.toThrow(/did not advance/);
  });

  it("refuses a zero-byte identity file without replacing it and yields one identity under concurrent starts", async () => {
    const emptyDirectory = await temporaryDirectory();
    const emptyPath = join(emptyDirectory, "identity.json");
    await writeFile(emptyPath, "", { mode: 0o600 });
    await expect(
      new FileRunnerIdentityStore({ dataDirectory: emptyDirectory }).loadOrCreate(),
    ).rejects.toThrow(/invalid JSON/u);
    expect(await readFile(emptyPath, "utf8")).toBe("");

    const raceDirectory = await temporaryDirectory();
    const [first, second] = await Promise.all([
      new FileRunnerIdentityStore({ dataDirectory: raceDirectory }).loadOrCreate(),
      new FileRunnerIdentityStore({ dataDirectory: raceDirectory }).loadOrCreate(),
    ]);
    expect(second.runnerId).toBe(first.runnerId);
    expect(second.publicKeyPem).toBe(first.publicKeyPem);
  });
});

/**
 * The lease timings production uses are seconds long; these are the same shape
 * scaled down so a test can wait out a whole staleness window.
 */
const timings = { renewalIntervalMs: 60, staleAfterMs: 300 };

describe("Runner data directory lease", () => {
  it("allows only one daemon to own a runtime directory", async () => {
    const directory = await temporaryDirectory();
    // A long window, which no busy machine takes to notice one renewal.
    const window = { ...timings, staleAfterMs: 2_000 };
    const first = await RunnerDataDirectoryLock.acquire(directory, window);
    await expect(stat(lockPath(directory))).resolves.toBeDefined();

    // The owner keeps renewing, so a challenger learns it is alive and stops
    // waiting long before the staleness window could expire.
    const started = Date.now();
    await expect(RunnerDataDirectoryLock.acquire(directory, window)).rejects.toThrow(
      "already using",
    );
    expect(Date.now() - started).toBeLessThan(window.staleAfterMs);

    await first.release();
    // An earlier Runner reads only this file's age, and takes this one for long abandoned.
    expect((await stat(lockPath(directory))).mtimeMs).toBe(0);
    const second = await RunnerDataDirectoryLock.acquire(directory, window);
    await second.release();
  });

  it("reclaims a lease nothing has renewed for a whole window", async () => {
    const directory = await temporaryDirectory();
    const path = lockPath(directory);
    // What a container leaves behind when it is killed: a lock naming a pid the
    // successor's fresh PID namespace hands right back to it.
    // A long window, so a busy machine's slow first claim is never mistaken
    // for waiting one out, while waiting one out still fails well inside the
    // test's timeout.
    const window = { ...timings, staleAfterMs: 2_000 };
    await writeAbandonedLock(path, window.staleAfterMs * 4);

    const started = Date.now();
    const lock = await RunnerDataDirectoryLock.acquire(directory, window);
    expect(Date.now() - started).toBeLessThan(window.staleAfterMs);
    expect(await readFile(path, "utf8")).not.toContain("abandoned");
    await lock.release();
  });

  it("waits out a fresh lease before reclaiming it", async () => {
    const directory = await temporaryDirectory();
    await writeAbandonedLock(lockPath(directory), 0);

    const started = Date.now();
    const lock = await RunnerDataDirectoryLock.acquire(directory, timings);
    // Seconds, not a crash loop: the window is spent once and then the
    // directory is usable.
    expect(Date.now() - started).toBeGreaterThanOrEqual(timings.staleAfterMs - 50);
    await lock.release();
  });

  // Windows has no process namespace to compare, so there every lease is waited out.
  it.skipIf(process.platform === "win32")(
    "starts at once after an owner that died here, and waits for one it cannot see",
    async () => {
      const window = { ...timings, staleAfterMs: 2_000 };
      const child = spawn(process.execPath, ["-e", ""]);
      await once(child, "exit");
      const waited = async (change: object) => {
        const directory = await temporaryDirectory();
        const path = join(`${lockPath(directory)}.d`, "1");
        const own = await RunnerDataDirectoryLock.acquire(directory, window);
        const record = JSON.parse(await readFile(path, "utf8")) as object;
        await own.release();
        await writeFile(path, JSON.stringify({ ...record, ...change }), {
          mode: 0o600,
        });
        const started = Date.now();
        await (await RunnerDataDirectoryLock.acquire(directory, window)).release();
        return Date.now() - started;
      };
      const [dead, elsewhere, reused] = await Promise.all([
        waited({ pid: child.pid }),
        waited({ pid: child.pid, namespace: "another container" }),
        waited({}),
      ]);
      expect(dead).toBeLessThan(window.staleAfterMs / 2);
      expect(elsewhere).toBeGreaterThanOrEqual(window.staleAfterMs - 50);
      expect(reused).toBeGreaterThanOrEqual(window.staleAfterMs - 50);
    },
  );

  it("keeps the lease window for an owner paused beyond its renewal deadline", async () => {
    const directory = await temporaryDirectory();
    const owner = await RunnerDataDirectoryLock.acquire(directory, { renewalIntervalMs: 60_000 });
    const started = Date.now();
    const successor = await RunnerDataDirectoryLock.acquire(directory, timings);
    expect(Date.now() - started).toBeGreaterThanOrEqual(timings.staleAfterMs - 50);
    await owner.release();
    await expect(RunnerDataDirectoryLock.acquire(directory, timings)).rejects.toThrow(
      "already using",
    );
    await successor.release();
  });

  // Sixty takeovers at once: a busy machine may keep an owner from renewing for longer than the
  // short window, and then whoever comes next rightly takes over.
  const unhurried = { ...timings, staleAfterMs: 2_000 };

  it.each(["a new Runner", "an earlier Runner"])(
    "never disturbs %s that took over while a contender was paused, wherever it was paused",
    async (kind) => {
      const takeOverAt = async (step: number): Promise<boolean> => {
        const directory = await temporaryDirectory();
        await writeAbandonedLock(lockPath(directory), unhurried.staleAfterMs * 4);
        const contender = pausedAt(step, () =>
          RunnerDataDirectoryLock.acquire(directory, unhurried),
        );
        if (!(await contender.paused)) {
          const { value } = (await contender.outcome) as { value: RunnerDataDirectoryLock };
          await value.release();
          return false;
        }
        const successor = await (kind === "a new Runner"
          ? RunnerDataDirectoryLock.acquire(directory, unhurried)
          : acquireAsEarlierRunner(directory, unhurried));
        let lost = false;
        successor.onLost(() => {
          lost = true;
        });
        contender.resume();
        const outcome = await contender.outcome;
        // Refused only once the successor has renewed again, so it noticed nothing.
        await expect(RunnerDataDirectoryLock.acquire(directory, unhurried)).rejects.toThrow(
          "already using",
        );
        expect({ step, lost, outcome }).toEqual({
          step,
          lost: false,
          outcome: {
            error: expect.objectContaining({ message: expect.stringContaining("already using") }),
          },
        });
        await successor.release();
        return true;
      };
      const reached = await Promise.all(Array.from({ length: 60 }, (_, step) => takeOverAt(step)));
      // The last ones ran to the end, so every step was covered.
      expect(reached[0]).toBe(true);
      expect(reached.at(-1)).toBe(false);
    },
  );

  it.each(["a new Runner", "an earlier Runner"])(
    "never disturbs %s that took over while the last owner was paused in its release",
    async (kind) => {
      const takeOverAt = async (step: number): Promise<boolean> => {
        const directory = await temporaryDirectory();
        const owner = await RunnerDataDirectoryLock.acquire(directory, unhurried);
        const release = pausedAt(step, () => owner.release());
        if (!(await release.paused)) return false;
        const successor = await (kind === "a new Runner"
          ? RunnerDataDirectoryLock.acquire(directory, unhurried)
          : acquireAsEarlierRunner(directory, unhurried));
        release.resume();
        await expect(release.outcome).resolves.toEqual({ value: undefined });
        await expect(RunnerDataDirectoryLock.acquire(directory, unhurried)).rejects.toThrow(
          "already using",
        );
        await expect(acquireAsEarlierRunner(directory, unhurried)).rejects.toThrow("already using");
        await successor.release();
        return true;
      };
      const reached = await Promise.all(Array.from({ length: 8 }, (_, n) => takeOverAt(n)));
      expect(reached[0]).toBe(true);
      expect(reached.at(-1)).toBe(false);
    },
  );

  it("reclaims an unreadable lock on exactly the same terms", async () => {
    const directory = await temporaryDirectory();
    const path = lockPath(directory);
    await writeFile(path, "{ this is not a lock", { mode: 0o600 });
    const past = new Date(Date.now() - timings.staleAfterMs * 4);
    await utimes(path, past, past);

    const lock = await RunnerDataDirectoryLock.acquire(directory, timings);
    expect(await readFile(path, "utf8")).not.toContain("not a lock");
    await lock.release();
  });

  it("keeps the lock file fresh while it is held", async () => {
    const directory = await temporaryDirectory();
    const lock = await RunnerDataDirectoryLock.acquire(directory, timings);
    const created = (await stat(lockPath(directory))).mtimeMs;

    await vi.waitFor(async () =>
      expect((await stat(lockPath(directory))).mtimeMs).toBeGreaterThan(created),
    );
    await lock.release();
  });

  it("tells a displaced owner it lost the directory and leaves the successor alone", async () => {
    const directory = await temporaryDirectory();
    const path = lockPath(directory);
    const owner = await RunnerDataDirectoryLock.acquire(directory, timings);
    let lost: Error | undefined;
    owner.onLost((reason) => {
      lost = reason;
    });

    await rm(path, { force: true });
    await vi.waitFor(() => expect(lost?.message).toContain("took the Opensteer Runner lock"));
    const successor = await RunnerDataDirectoryLock.acquire(directory, timings);

    // Releasing a lock it no longer owns must not evict the successor.
    await owner.release();
    await expect(RunnerDataDirectoryLock.acquire(directory, timings)).rejects.toThrow(
      "already using",
    );
    await successor.release();
  });

  it("shares a directory with an earlier Runner in either order", async () => {
    const directory = await temporaryDirectory();
    // A long window, so starting at once and waiting one out cannot be confused.
    const window = { ...timings, staleAfterMs: 2_000 };
    for (const _update of [1, 2]) {
      const earlier = await acquireAsEarlierRunner(directory, window);
      await expect(RunnerDataDirectoryLock.acquire(directory, window)).rejects.toThrow(
        "already using",
      );
      await earlier.release();
      const updated = await RunnerDataDirectoryLock.acquire(directory, window);
      await expect(acquireAsEarlierRunner(directory, window)).rejects.toThrow("already using");
      const started = Date.now();
      await updated.release();
      // Going back to the earlier version after a clean stop costs no wait either.
      await (await acquireAsEarlierRunner(directory, window)).release();
      expect(Date.now() - started).toBeLessThan(window.staleAfterMs / 2);
    }
  });

  it("tells an owner that an earlier Runner took over, and the other way round", async () => {
    const directory = await temporaryDirectory();
    // A long window, which no busy machine takes to notice one renewal.
    const window = { ...timings, staleAfterMs: 2_000 };
    /** What a sleep longer than the window leaves behind, without waiting for it. */
    const runOut = () => {
      const past = new Date(Date.now() - window.staleAfterMs * 4);
      return utimes(lockPath(directory), past, past);
    };

    const owner = await acquireAsleep(() => RunnerDataDirectoryLock.acquire(directory, window));
    const lost = new Promise((resolve) => owner.lock.onLost(resolve));
    await runOut();
    const earlier = await acquireAsEarlierRunner(directory, window);
    owner.wake();
    await expect(lost).resolves.toBeInstanceOf(Error);
    await owner.lock.release();
    await expect(RunnerDataDirectoryLock.acquire(directory, window)).rejects.toThrow(
      "already using",
    );
    await earlier.release();

    const asleep = await acquireAsleep(() => acquireAsEarlierRunner(directory, window));
    const earlierLost = new Promise<void>((resolve) => asleep.lock.onLost(resolve));
    await runOut();
    const successor = await RunnerDataDirectoryLock.acquire(directory, window);
    asleep.wake();
    await earlierLost;
    await asleep.lock.release();
    await expect(acquireAsEarlierRunner(directory, window)).rejects.toThrow("already using");
    await successor.release();
  });
});

function lockPath(directory: string): string {
  return join(directory, ".runner.lock");
}

async function writeAbandonedLock(path: string, ageMs: number): Promise<void> {
  await writeFile(
    path,
    `${JSON.stringify({ nonce: "abandoned", pid: process.pid, startedAt: new Date().toISOString() })}\n`,
    { mode: 0o600 },
  );
  if (ageMs > 0) {
    const past = new Date(Date.now() - ageMs);
    await utimes(path, past, past);
  }
}

/** A Runner whose computer sleeps from now on: it renews nothing until `wake`, then once. */
async function acquireAsleep<Lock>(
  acquire: () => Promise<Lock>,
): Promise<{ readonly lock: Lock; readonly wake: () => void }> {
  let wake: (() => void) | undefined;
  const interval = vi.spyOn(globalThis, "setInterval").mockImplementation(((renew: () => void) => {
    wake = renew;
    return setTimeout(() => undefined, 0);
  }) as typeof setInterval);
  try {
    return { lock: await acquire(), wake: () => wake!() };
  } finally {
    interval.mockRestore();
  }
}

/** What every Runner before numbered claims does with the same directory. */
async function acquireAsEarlierRunner(directory: string, window = timings) {
  const path = lockPath(directory);
  const nonce = randomUUID();
  const since = Date.now();
  let seen: number | undefined;
  const taken = await vi.waitFor(
    async () => {
      const content = JSON.stringify({ nonce, pid: process.pid, startedAt: new Date() });
      const created = await writeFile(path, content, { flag: "wx", mode: 0o600 }).then(
        () => true,
        () => false,
      );
      if (created) return true;
      const found = await stat(path);
      if (seen !== undefined && seen !== found.mtimeMs) return false;
      seen = found.mtimeMs;
      const now = Date.now();
      if (Math.max(now - seen, now - since) >= window.staleAfterMs) await rm(path, { force: true });
      throw new Error("Not decided yet");
    },
    { interval: 25, timeout: window.staleAfterMs * 3 },
  );
  if (!taken) throw new Error("already using");
  const owns = async () => {
    const content = await readFile(path, "utf8").catch(() => "{}");
    return (JSON.parse(content) as { nonce?: string }).nonce === nonce;
  };
  let lost: (() => void) | undefined;
  // One after another, so that letting go waits for every renewal on its way.
  let renewal: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    renewal = renewal.then(owns).then(async (ours) => {
      if (ours) return utimes(path, new Date(), new Date());
      clearInterval(timer);
      lost?.();
    });
  }, window.renewalIntervalMs);
  return {
    onLost: (listener: () => void) => {
      lost = listener;
    },
    release: async () => {
      clearInterval(timer);
      await renewal;
      if (await owns()) await rm(path, { force: true });
    },
  };
}

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "opensteer-runner-test-"));
  directories.push(path);
  return path;
}
