import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "kysely";
import { test, expect, vi } from "vitest";
import {
  PluginService,
  type PluginServiceOptions,
} from "../apps/host/src/plugins/plugin-service.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import { createDatabase } from "../packages/database/src/connection.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  pluginFixtureFiles,
  pluginFixtureProcesses,
  pluginFixtureRegistry,
} from "../scripts/plugin-engine/fixture.ts";

const caller = { caller: "owner:task", mode: "ask" as const };
const deadline = <T>(promise: Promise<T>, message: string) =>
  withTimeout(promise, 15_000, { timeoutError: () => new Error(message) });
const stopped = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

async function fixture(context: { onTestFinished(fn: () => unknown): void }) {
  const clone = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-plugin-lifecycle-"));
  context.onTestFinished(() => rm(directory, { force: true, recursive: true }));
  const registry = await pluginFixtureRegistry();
  context.onTestFinished(() => registry.close());
  const options: PluginServiceOptions = {
    processEntry: new URL("../apps/host/dist/plugin-engine.js", import.meta.url),
    bridge: fileURLToPath(new URL("../apps/host/dist/plugin-engine-bridge.json", import.meta.url)),
    databaseUrl: clone.url,
    dataDirectory: directory,
    owner: "owner",
    credentialKey: new Uint8Array(32).fill(1),
    origin: "https://fixture.invalid",
    npmRegistry: registry.origin,
    idleMs: 0,
  };
  const open = async (extra: Partial<PluginServiceOptions> = {}) => {
    const service = new PluginService({ ...options, ...extra });
    await ownTestDatabaseProducer(clone.url, async () => ({ close: () => service.close() }));
    context.onTestFinished(() => service.close());
    return service;
  };
  const home = await EngineHome.open(clone.url);
  context.onTestFinished(() => home.close());
  return { url: clone.url, open, home, directory };
}

test("starts on first use for concurrent callers and stops when idle without losing a waiting execution", async (context) => {
  const { open, home } = await fixture(context);
  let launches = 0;
  const service = await open({
    onState: (state) => {
      if (state.status === "starting") launches += 1;
    },
  });
  await deadline(service.start(), "Service did not settle");
  expect(service.state()).toMatchObject({ status: "idle" });
  expect(service.state().pid).toBeUndefined();

  const first = await deadline(
    Promise.all([service.health({}, caller), service.health({}, caller), service.list({}, caller)]),
    "Concurrent first calls did not complete",
  );
  expect(launches).toBe(1);
  expect(first[1].pid).toBe(first[0].pid);

  const installed = await service.install(
    {
      kind: "files",
      name: "Fixture",
      files: pluginFixtureFiles(1),
      publication: await home.publication("Fixture"),
    },
    caller,
  );
  expect(installed.status).toBe("installed");
  const paused = await service.execute(
    { code: "return await tools.fixture.reviewed({ amount: 7 });" },
    caller,
  );
  expect(paused.state).toBe("waiting");
  const running = service.state().pid!;
  const processes = pluginFixtureProcesses(running);
  expect(await service.stopIfIdle()).toBe(false);
  expect(service.state()).toMatchObject({ status: "ready", pid: running });

  await service.answer({ execution: paused.id, response: { action: "accept" } }, caller);
  expect((await service.resume({ execution: paused.id }, caller)).result).toMatchObject({
    status: "completed",
    execution: { value: 8 },
  });
  expect(await service.stopIfIdle()).toBe(true);
  expect(service.state()).toMatchObject({ status: "idle" });
  for (const row of processes) expect(stopped(row.pid), `process ${row.pid} survived`).toBe(true);

  const again = await service.call(
    { calls: { path: "tools.fixture.read", input: { amount: 2 } } },
    caller,
  );
  expect(again.result).toMatchObject({ execution: { value: { ok: true, value: 3 } } });
  expect(service.state().pid).not.toBe(running);
});

test("starts at boot for a claimed scheduled run and stops once the engine has recovered it", async (context) => {
  const { url, open } = await fixture(context);
  const first = await open();
  await first.start();
  await first.health({}, caller);
  await first.close();

  const database = createDatabase({ connectionString: url, maxConnections: 1 });
  try {
    await sql`INSERT INTO plugin_engine.plugin_engine_scheduled_runs
        (id, schedule_id, app, owner, name, status, scheduled_at, started_at, runner, revision)
      VALUES ('run_lost', 'schedule_lost', 'app_lost', 'owner', 'Lost', 'running',
        now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC', 'host', 'revision')`.execute(database);
  } finally {
    await database.destroy();
  }

  const service = await open();
  await deadline(service.start(), "Engine did not start for saved work");
  const pid = service.state().pid;
  expect(service.state()).toMatchObject({ status: "ready" });
  await vi.waitFor(async () => expect(await service.stopIfIdle()).toBe(true), {
    timeout: 15_000,
    interval: 250,
  });
  expect(stopped(pid!)).toBe(true);
});

test("reading what is installed from an engine that happens to run does not keep it", async (context) => {
  const service = await (await fixture(context)).open({ idleMs: 1_000 });
  await service.health({}, caller);
  // Each look is just over when the engine is asked to stop, more often than it takes to be idle.
  await vi.waitFor(
    async () => {
      await service.installedIfReady({}, caller);
      expect(await service.stopIfIdle()).toBe(true);
    },
    { timeout: 15_000, interval: 100 },
  );
});

test("a scheduled run waiting for the person keeps the engine, which acts on their answer", async (context) => {
  const { url, open } = await fixture(context);
  const first = await open();
  await first.health({}, caller);
  await first.close();
  const database = createDatabase({ connectionString: url, maxConnections: 1 });
  try {
    await sql`INSERT INTO plugin_engine.plugin_engine_schedules
        (id, app, owner, name, timing, enabled, next_at, active_run, revision)
      VALUES ('schedule_held', 'app_gone', 'owner', 'Held',
        '{"kind":"interval","milliseconds":3600000}', true,
        (now() AT TIME ZONE 'UTC') + interval '1 hour', 'run_held', 'run_held')`.execute(database);
    await sql`INSERT INTO plugin_engine.plugin_engine_scheduled_runs
        (id, schedule_id, app, owner, name, status, scheduled_at, started_at, expires_at, runner,
          revision)
      VALUES ('run_held', 'schedule_held', 'app_gone', 'owner', 'Held', 'awaiting-approval',
        now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC',
        (now() AT TIME ZONE 'UTC') + interval '1 day', 'host', 'run_held')`.execute(database);
  } finally {
    await database.destroy();
  }
  let answered = false;
  const settled: string[] = [];
  const service = await open({
    schedules: {
      admit: async () => "decline",
      decided: async (runs) => (answered ? runs.map(({ id }) => id) : []),
      settled: async ({ runId }) => {
        settled.push(runId);
      },
    },
  });
  await service.start();
  expect(await service.stopIfIdle()).toBe(false);
  // Nothing tells the engine of the answer: it asks.
  answered = true;
  await vi.waitFor(() => expect(settled).toEqual(["run_held"]), { timeout: 10_000 });
});

const caches = async (directory: string) =>
  (await readdir(directory)).filter((name) => name.startsWith("plugin-engine-cache-")).sort();

const cacheName = (hash: string) => "plugin-engine-cache-" + hash;

test("a new release prunes ten old release caches and preserves their neighbours", async (context) => {
  const { open, directory } = await fixture(context);
  const stale = Array.from({ length: 10 }, (_, n) => cacheName(String(n).padStart(64, "0")));
  for (const name of stale) await mkdir(join(directory, name));

  const releaseVersion = "2.0.0";
  const keep = [
    "plugins",
    "unrelated",
    cacheName(""),
    cacheName("a".repeat(63)),
    cacheName("a".repeat(65)),
    cacheName("A".repeat(64)),
    cacheName("a".repeat(64) + ".bak"),
    cacheName(createHash("sha256").update(releaseVersion).digest("hex")),
  ];
  for (const name of keep) {
    await mkdir(join(directory, name));
    await writeFile(join(directory, name, "entry"), name);
  }
  const file = join(directory, cacheName("b".repeat(64)));
  await writeFile(file, "regular file");
  const outside = await mkdtemp(join(tmpdir(), "opensteer-cache-target-"));
  context.onTestFinished(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "entry"), "outside");
  const link = join(directory, cacheName("c".repeat(64)));
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");

  const current = await open({ releaseVersion });
  await current.health({}, caller);
  await vi.waitFor(async () =>
    expect((await caches(directory)).filter((name) => stale.includes(name))).toEqual([]),
  );
  await current.close();
  for (const name of keep) {
    expect(await readFile(join(directory, name, "entry"), "utf8")).toBe(name);
  }
  expect((await lstat(file)).isFile()).toBe(true);
  expect(await readFile(file, "utf8")).toBe("regular file");
  expect((await lstat(link)).isSymbolicLink()).toBe(true);
  expect(await readFile(join(link, "entry"), "utf8")).toBe("outside");
  expect(await readFile(join(outside, "entry"), "utf8")).toBe("outside");
});

test("an inherited cache outside the Home cannot trigger pruning in either directory", async (context) => {
  const { open, directory } = await fixture(context);
  const outside = await mkdtemp(join(tmpdir(), "opensteer-other-home-"));
  context.onTestFinished(() => rm(outside, { recursive: true, force: true }));
  const stale = cacheName("d".repeat(64));
  for (const root of [directory, outside]) {
    await mkdir(join(root, stale));
    await writeFile(join(root, stale, "entry"), root);
  }
  const inherited = join(outside, cacheName("e".repeat(64)));
  vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", undefined);
  vi.stubEnv("NODE_COMPILE_CACHE", inherited);
  context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const service = await open();
  await service.health({}, caller);
  await service.close();
  expect((await readdir(inherited)).length).toBeGreaterThan(0);
  for (const root of [directory, outside]) {
    expect(await readFile(join(root, stale, "entry"), "utf8")).toBe(root);
  }
});

test(
  "only the engine holding the Home lock prunes old release caches, including on downgrade",
  { timeout: 90_000 },
  async (context) => {
    const { open, directory } = await fixture(context);
    const older = await open({ releaseVersion: "1.0.0" });
    await older.health({}, caller);
    await vi.waitFor(async () => expect(await caches(directory)).toHaveLength(1));
    const [original] = await caches(directory);
    const waiting = Promise.withResolvers<void>();
    const newer = await open({
      releaseVersion: "2.0.0",
      onDiagnostic: (phase) => {
        if (phase === "directory-wait") waiting.resolve();
      },
    });
    const pending = newer.health({}, caller);
    await deadline(waiting.promise, "Second engine did not wait for the Home lock");
    const both = await caches(directory);
    expect(both).toHaveLength(2);
    expect(both).toContain(original);
    expect((await older.health({}, caller)).pid).toBe(older.state().pid);
    await older.close();
    await pending;
    await vi.waitFor(async () =>
      expect(await caches(directory)).toEqual(both.filter((name) => name !== original)),
    );
    await newer.close();
    const downgrade = await open({ releaseVersion: "1.0.0" });
    await downgrade.health({}, caller);
    await vi.waitFor(async () => expect(await caches(directory)).toEqual([original]));
  },
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an old release cache that cannot be removed is reported without failing startup",
  async (context) => {
    const { open, directory } = await fixture(context);
    const stale = join(directory, "plugin-engine-cache-" + "0".repeat(64));
    await mkdir(stale);
    await writeFile(join(stale, "entry"), "old");
    await chmod(stale, 0o500);
    context.onTestFinished(() => chmod(stale, 0o700));
    const failures: string[] = [];
    const service = await open({
      releaseVersion: "2.0.0",
      onDiagnostic: (phase, detail) => {
        if (phase === "compile-cache-cleanup" && detail) failures.push(detail);
      },
    });
    await service.health({}, caller);
    await vi.waitFor(() => expect(failures).toHaveLength(1));
    expect(await readdir(stale)).toEqual(["entry"]);
  },
);
