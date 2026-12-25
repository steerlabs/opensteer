import { spawn } from "node:child_process";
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

/** What a test does before a file is opened or removed, to stop a Runner while it takes over. */
const files = vi.hoisted(() => ({
  opening: undefined as ((path: string) => void) | undefined,
  removing: undefined as ((path: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: (...args: Parameters<typeof real.open>) => {
      files.opening?.(String(args[0]));
      return real.open(...args);
    },
    rm: async (...args: Parameters<typeof real.rm>) => {
      await files.removing?.(String(args[0]));
      return real.rm(...args);
    },
  };
});

const directories: string[] = [];

/** An agents Runner has exactly one work location; a module-only one has none. */
function agentEnvironmentIds(identity: { readonly environmentId: EnvironmentId | null }) {
  return identity.environmentId === null ? [] : [identity.environmentId];
}

afterEach(async () => {
  files.opening = undefined;
  files.removing = undefined;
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
const timings = { renewalIntervalMs: 60, staleAfterMs: 300 } as const;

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
    await expect(stat(lockPath(directory))).rejects.toThrow();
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
    const claimed = JSON.parse(await readFile(path, "utf8")) as { nonce: string };
    expect(claimed.nonce).not.toBe("abandoned");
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
        const path = lockPath(directory);
        const own = await RunnerDataDirectoryLock.acquire(directory, window);
        const record = JSON.parse(await readFile(path, "utf8")) as object;
        await own.release();
        await writeFile(path, JSON.stringify({ ...record, nonce: "gone", ...change }), {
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

  // Both start after the same crash and find the same dead owner.
  it.skipIf(process.platform === "win32")(
    "lets one of two Runners take over, however late the other removes what they both found",
    async () => {
      const window = { ...timings, staleAfterMs: 2_000 };
      const child = spawn(process.execPath, ["-e", ""]);
      await once(child, "exit");
      const directory = await temporaryDirectory();
      const path = lockPath(directory);
      const own = await RunnerDataDirectoryLock.acquire(directory, window);
      const record = JSON.parse(await readFile(path, "utf8")) as object;
      await own.release();
      await writeFile(path, JSON.stringify({ ...record, nonce: "gone", pid: child.pid }), {
        mode: 0o600,
      });
      const taken: Promise<RunnerDataDirectoryLock>[] = [];
      const other = Promise.withResolvers<void>();
      let turns = 0;
      files.opening = (opened) => {
        if (opened === `${path}.reclaim` && ++turns === 2) other.resolve();
      };
      let late = false;
      files.removing = async (removed) => {
        if (removed !== path || late) return;
        late = true;
        // Held up until the other has taken over, or has found that it is not its turn.
        await Promise.race([Promise.any(taken).catch(() => undefined), other.promise]);
      };
      taken.push(
        RunnerDataDirectoryLock.acquire(directory, window),
        RunnerDataDirectoryLock.acquire(directory, window),
      );
      const outcomes = await Promise.allSettled(taken);
      expect(late).toBe(true);
      expect(outcomes.map(({ status }) => status).toSorted()).toEqual(["fulfilled", "rejected"]);
      for (const outcome of outcomes)
        if (outcome.status === "fulfilled") await outcome.value.release();
      await expect(stat(path)).rejects.toThrow();
      await expect(stat(`${path}.reclaim`)).rejects.toThrow();
    },
  );

  it("takes over although the one before died in the middle of taking over", async () => {
    const directory = await temporaryDirectory();
    const path = lockPath(directory);
    await writeAbandonedLock(path, timings.staleAfterMs * 4);
    await writeFile(`${path}.reclaim`, "", { mode: 0o600 });
    const past = new Date(Date.now() - timings.staleAfterMs * 4);
    await utimes(`${path}.reclaim`, past, past);
    await (await RunnerDataDirectoryLock.acquire(directory, timings)).release();
  });

  it("reclaims an unreadable lock on exactly the same terms", async () => {
    const directory = await temporaryDirectory();
    const path = lockPath(directory);
    await writeFile(path, "{ this is not a lock", { mode: 0o600 });
    const past = new Date(Date.now() - timings.staleAfterMs * 4);
    await utimes(path, past, past);

    const lock = await RunnerDataDirectoryLock.acquire(directory, timings);
    const claimed = JSON.parse(await readFile(path, "utf8")) as { nonce: string };
    expect(claimed.nonce).toHaveLength(36);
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
    const successor = await RunnerDataDirectoryLock.acquire(directory, timings);
    const successorNonce = (JSON.parse(await readFile(path, "utf8")) as { nonce: string }).nonce;
    await vi.waitFor(() => expect(lost?.message).toContain("took the Opensteer Runner lock"));

    // Releasing a lock it no longer owns must not evict the successor.
    await owner.release();
    const survivor = JSON.parse(await readFile(path, "utf8")) as { nonce: string };
    expect(survivor.nonce).toBe(successorNonce);

    await successor.release();
    await expect(stat(path)).rejects.toThrow();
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

async function temporaryDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "opensteer-runner-test-"));
  directories.push(path);
  return path;
}
