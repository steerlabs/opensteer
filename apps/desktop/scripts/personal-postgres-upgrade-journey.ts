/**
 * Personal PostgreSQL 17 -> 18 automatic dump-and-restore upgrade journey,
 * executed with real PostgreSQL 17 and 18 binaries on a disposable deployment.
 *
 *   OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE=<relocatable PostgreSQL 18 dir> \
 *   OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE=<relocatable PostgreSQL 17 dir> \
 *     pnpm --filter @opensteer/desktop exec tsx scripts/personal-postgres-upgrade-journey.ts
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createId } from "@opensteer/core";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { createDatabase } from "../../../packages/database/src/connection.js";
import {
  assignmentCancellationMigrationName,
  migrateToLatest,
  migrationProvider,
} from "../../../packages/database/src/migrations.js";
import type { VerifiedPersonalRuntimeRelease } from "../src/releases/personal-runtime-release.js";
import {
  NativePersonalDeploymentFilesystem,
  type PersonalRuntimeIdentity,
} from "../src/secrets/personal-deployment-store.js";
import {
  assertPersonalSnapshotReady,
  PersonalSnapshotRestorePendingError,
} from "../src/supervisor/personal-database-snapshot.js";
import {
  removePostgresUpgradeJournal,
  upgradePersonalPostgres,
} from "../src/supervisor/personal-postgres-upgrade.js";
import {
  NodePersonalProcessPort,
  type PersonalChildProcess,
  type PersonalOneShotProcessOptions,
  type PersonalProcessPort,
  type PersonalProcessResult,
  type PersonalProcessSpec,
} from "../src/supervisor/personal-process-port.js";
import { postgresReleaseVersion } from "./postgres-release-version.js";

const usage = `Usage:
  OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE=<relocatable PostgreSQL 18 dir> \\
  OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE=<relocatable PostgreSQL 17 dir> \\
    pnpm --filter @opensteer/desktop exec tsx scripts/personal-postgres-upgrade-journey.ts

Runs a real PostgreSQL 17 -> 18 dump-and-restore upgrade through upgradePersonalPostgres()
on a disposable deployment, verifying server version 18, migration rows, multi-database row
counts, and snapshot/OAuth-fence invariants.

Environment variables:
  OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE            Required. PostgreSQL 18 binary directory
  OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE  Required. Full PostgreSQL 17 including initdb and pg_isready
  OPENSTEER_PROCESS_SUPERVISOR_BINARY_SOURCE            Optional. Process supervisor binary
  OPENSTEER_PERSONAL_UPGRADE_EVIDENCE_DIR               Optional evidence output dir
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(usage);
  process.exit(0);
}

const pg18Source = process.env.OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE?.trim();
const pg17Source = process.env.OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE?.trim();
if (!pg18Source || !pg17Source) {
  throw new Error(
    "Both OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE (18) and OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE (17) are required. Run with --help.",
  );
}

const pg18Bin = (name: string) => path.join(pg18Source, "bin", name);
const pg17Bin = (name: string) => path.join(pg17Source, "bin", name);
const pg18Version = await postgresReleaseVersion(pg18Source, "darwin", captureVersion);
const pg17Version = await postgresReleaseVersion(pg17Source, "darwin", captureVersion);
assert.equal(Number(pg18Version.split(".", 1)[0]), 18, `Expected PG 18, got ${pg18Version}`);
assert.equal(Number(pg17Version.split(".", 1)[0]), 17, `Expected PG 17, got ${pg17Version}`);

const evidenceDirectory =
  process.env.OPENSTEER_PERSONAL_UPGRADE_EVIDENCE_DIR ??
  path.join(tmpdir(), "opensteer-personal-pg-upgrade");
await mkdir(evidenceDirectory, { recursive: true });
const root = await mkdtemp(path.join(tmpdir(), "opensteer-pg-upgrade-journey-"));
const evidence: Record<string, unknown> = {
  pg17Version,
  pg18Version,
  startedAt: new Date().toISOString(),
  steps: [],
};
const step = (name: string, fields: Record<string, unknown> = {}) => {
  (evidence.steps as unknown[]).push({ at: new Date().toISOString(), step: name, ...fields });
  process.stdout.write(`${name} ${JSON.stringify(fields)}\n`);
};

const architecture = process.arch === "x64" ? ("amd64" as const) : ("arm64" as const);
const release17: PersonalRuntimeIdentity = {
  architecture,
  hostVersion: "0.1.780",
  manifestSha256: "a".repeat(64),
  operatingSystem: "darwin",
  postgresMajor: 17,
  postgresVersion: pg17Version,
  runnerVersion: "0.1.780",
};
const release18Identity: PersonalRuntimeIdentity = {
  architecture,
  hostVersion: "0.1.781",
  manifestSha256: "b".repeat(64),
  operatingSystem: "darwin",
  postgresMajor: 18,
  postgresVersion: pg18Version,
  runnerVersion: "0.1.781",
};
const release18: VerifiedPersonalRuntimeRelease = {
  assets: {
    agentSkills: root,
    webDistribution: { directory: root, hostVersion: "0.1.781", manifestPath: root },
  },
  directory: root,
  entrypoints: {
    browserHarness: pg18Bin("postgres"),
    channelRuntime: pg18Bin("postgres"),
    host: pg18Bin("postgres"),
    initdb: pg18Bin("initdb"),
    nativeFsHelper: pg18Bin("postgres"),
    node: process.execPath,
    pgDump: pg18Bin("pg_dump"),
    pgIsReady: pg18Bin("pg_isready"),
    pgRestore: pg18Bin("pg_restore"),
    postgres: pg18Bin("postgres"),
    psql: pg18Bin("psql"),
    runner: pg18Bin("postgres"),
  },
  harnesses: {
    codex: pg18Bin("postgres"),
    opencode: pg18Bin("postgres"),
    pi: pg18Bin("postgres"),
  },
  identity: release18Identity,
  legacyPostgres: {
    major: 17,
    postgres: pg17Bin("postgres"),
    version: pg17Version,
  },
  manifest: {} as VerifiedPersonalRuntimeRelease["manifest"],
};

class DirectJourneyProcessPort implements PersonalProcessPort {
  async run(
    spec: PersonalProcessSpec,
    options: PersonalOneShotProcessOptions,
  ): Promise<PersonalProcessResult> {
    return await new Promise<PersonalProcessResult>((resolvePromise, rejectPromise) => {
      const child = spawn(spec.executable, [...spec.arguments], {
        cwd: spec.cwd,
        env: { ...spec.environment, ...spec.secretEnvironment },
        shell: false,
        signal: options.signal,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: options.timeoutMs,
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("error", rejectPromise);
      child.once("close", (code, signal) => resolvePromise({ code, signal, stderr, stdout }));
    });
  }

  spawn(spec: PersonalProcessSpec): PersonalChildProcess {
    const child = spawn(spec.executable, [...spec.arguments], {
      cwd: spec.cwd,
      env: { ...spec.environment, ...spec.secretEnvironment },
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const wrapper: PersonalChildProcess = {
      get pid() {
        return child.pid;
      },
      stderr: child.stderr,
      stdout: child.stdout,
      once(event, listener) {
        if (event === "error") {
          child.once("error", listener as (error: Error) => void);
        } else {
          child.once(
            "exit",
            listener as (code: number | null, signal: NodeJS.Signals | null) => void,
          );
        }
        return wrapper;
      },
      async terminate(mode) {
        if (child.exitCode === null) {
          child.kill(mode === "graceful" ? "SIGTERM" : "SIGKILL");
        }
      },
    };
    return wrapper;
  }
}

const supervisorBinary = process.env.OPENSTEER_PROCESS_SUPERVISOR_BINARY_SOURCE?.trim();
const processes: PersonalProcessPort = supervisorBinary
  ? new NodePersonalProcessPort({ supervisorExecutable: path.resolve(supervisorBinary) })
  : new DirectJourneyProcessPort();

const databasePassword = "journey-scram-password-42";
let activePostgres: ChildProcess | undefined;
try {
  const files = new NativePersonalDeploymentFilesystem({
    dataDirectory: root,
    minimumFreeBytes: 0,
  });
  const now = new Date().toISOString();
  const postgresPort = await freePort();
  let manifest = await files.create({
    createdAt: now,
    databaseInitialized: true,
    deploymentId: createId("deployment"),
    environmentId: createId("environment"),
    hostInstanceId: createId("hostInstance"),
    hostKeyFingerprint: null,
    hostPort: await freePort(),
    name: "PG 17 to 18 upgrade journey",
    ownerInitialized: true,
    postgresPort,
    release: release17,
    runnerId: createId("runner"),
    schemaVersion: 3,
    setupIntentId: globalThis.crypto.randomUUID(),
    updatedAt: now,
  });
  const paths = await files.prepare(manifest);

  // 1. Initialize and populate a real PostgreSQL 17 cluster with scram-sha-256 auth.
  const pwfile = await files.stageDatabaseInitPassword(manifest, databasePassword);
  try {
    runSync(pg17Bin("initdb"), [
      "--pgdata",
      paths.postgresDataDirectory,
      "--username",
      "opensteer",
      "--auth-local=scram-sha-256",
      "--auth-host=scram-sha-256",
      "--encoding=UTF8",
      "--no-locale",
      `--pwfile=${pwfile}`,
    ]);
  } finally {
    await files.discardDatabaseInitPassword(manifest);
  }
  assert.equal(
    (await readFile(path.join(paths.postgresDataDirectory, "PG_VERSION"), "utf8")).trim(),
    "17",
  );

  activePostgres = await startPostgres(
    pg17Bin("postgres"),
    pg17Bin("pg_isready"),
    paths.postgresDataDirectory,
    postgresPort,
  );
  const url = `postgresql://opensteer:${encodeURIComponent(databasePassword)}@127.0.0.1:${postgresPort}/postgres?sslmode=disable`;
  let database = createDatabase({ connectionString: url, maxConnections: 2 });
  // The last desktop shipping PostgreSQL 17 ended at 0152. Later Host
  // migrations can require 18 (including RETURNING OLD in 0201). Follow
  // PersonalDeploymentSupervisor and update the server before running them.
  const migrations = await migrationProvider().getMigrations();
  const current = Object.keys(migrations).sort();
  const lastLegacy = current.indexOf(assignmentCancellationMigrationName);
  assert.ok(lastLegacy >= 0 && lastLegacy < current.length - 1);
  const legacy = current.slice(0, lastLegacy + 1);
  await migrateToLatest(database, {
    getMigrations: async () => Object.fromEntries(legacy.map((name) => [name, migrations[name]!])),
  });
  const sentinel = database.withTables<{ upgrade_sentinel: { id: string; note: string } }>();
  await sentinel.schema
    .createTable("upgrade_sentinel")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("note", "text", (column) => column.notNull())
    .execute();
  await sentinel
    .insertInto("upgrade_sentinel")
    .values([
      { id: "row-1", note: "created on PostgreSQL 17" },
      { id: "row-2", note: "unicode café 🚀" },
      { id: "row-3", note: "preserved across 17 -> 18" },
    ])
    .execute();
  const migrationsBefore = await appliedMigrations(database);
  assert.deepEqual(migrationsBefore, legacy);
  await database.destroy();

  // Create a second non-template database to confirm multi-database dump/restore.
  runPsql(pg18Bin("psql"), postgresPort, "postgres", databasePassword, "CREATE DATABASE extra_app");
  runPsql(
    pg18Bin("psql"),
    postgresPort,
    "extra_app",
    databasePassword,
    "CREATE TABLE notes (id int PRIMARY KEY, body text NOT NULL); INSERT INTO notes VALUES (1, 'alpha'), (2, 'beta');",
  );
  const version17 = runPsql(
    pg18Bin("psql"),
    postgresPort,
    "postgres",
    databasePassword,
    "SHOW server_version",
  ).trim();
  await stopPostgres(activePostgres);
  activePostgres = undefined;
  step("pg17-populated", { migrations: migrationsBefore.length, serverVersion: version17 });

  // 2. Run our real upgradePersonalPostgres() code path.
  const started = performance.now();
  const upgraded = await upgradePersonalPostgres({
    allocatePort: freePort,
    databasePassword,
    deploymentRoot: paths.rootDirectory,
    discardInitPassword: () => files.discardDatabaseInitPassword(manifest),
    fromRelease: manifest.release,
    now: () => new Date(),
    pinned: false,
    postgresDataDirectory: paths.postgresDataDirectory,
    processes,
    release: release18,
    signal: new AbortController().signal,
    stageInitPassword: (password) => files.stageDatabaseInitPassword(manifest, password),
  });
  manifest = await files.commitCompatibleRelease(
    manifest,
    release18Identity,
    new Date().toISOString(),
  );
  await removePostgresUpgradeJournal(paths.rootDirectory);
  const upgradeMs = Math.round(performance.now() - started);

  assert.equal(
    (await readFile(path.join(paths.postgresDataDirectory, "PG_VERSION"), "utf8")).trim(),
    "18",
  );
  assert.equal(await files.inspectDatabase(manifest), "initialized");
  await assertPersonalSnapshotReady(paths.postgresDataDirectory);

  const archivedPg17 = path.join(
    paths.rootDirectory,
    "snapshots",
    upgraded.snapshotName,
    "postgres",
  );
  assert.equal((await readFile(path.join(archivedPg17, "PG_VERSION"), "utf8")).trim(), "17");
  await assert.rejects(
    assertPersonalSnapshotReady(archivedPg17),
    PersonalSnapshotRestorePendingError,
  );
  step("upgraded-17-to-18", {
    databases: upgraded.databases,
    snapshot: upgraded.snapshotName,
    upgradeMs,
  });

  // 3. Start PostgreSQL 18 on the upgraded data directory and verify version + row counts.
  activePostgres = await startPostgres(
    pg18Bin("postgres"),
    pg18Bin("pg_isready"),
    paths.postgresDataDirectory,
    postgresPort,
  );
  const version18 = runPsql(
    pg18Bin("psql"),
    postgresPort,
    "postgres",
    databasePassword,
    "SHOW server_version",
  ).trim();
  const versionNum18 = Number(
    runPsql(
      pg18Bin("psql"),
      postgresPort,
      "postgres",
      databasePassword,
      "SELECT current_setting('server_version_num')",
    ).trim(),
  );
  assert.ok(versionNum18 >= 180000 && versionNum18 < 190000, `Expected PG 18, got ${version18}`);

  database = createDatabase({ connectionString: url, maxConnections: 2 });
  const restored = await appliedMigrations(database);
  assert.deepEqual(restored, migrationsBefore);
  await migrateToLatest(database);
  const migrationsAfter = await appliedMigrations(database);
  const rowsAfter = await database
    .withTables<{ upgrade_sentinel: { id: string; note: string } }>()
    .selectFrom("upgrade_sentinel")
    .select(["id", "note"])
    .orderBy("id")
    .execute();
  await database.destroy();
  assert.deepEqual(migrationsAfter, current);
  assert.deepEqual(rowsAfter, [
    { id: "row-1", note: "created on PostgreSQL 17" },
    { id: "row-2", note: "unicode café 🚀" },
    { id: "row-3", note: "preserved across 17 -> 18" },
  ]);

  const extraCount = Number(
    runPsql(
      pg18Bin("psql"),
      postgresPort,
      "extra_app",
      databasePassword,
      "SELECT count(*) FROM notes",
    ).trim(),
  );
  assert.equal(extraCount, 2);
  await stopPostgres(activePostgres);
  activePostgres = undefined;
  step("pg18-verified", {
    extraAppRows: extraCount,
    restoredMigrations: restored.length,
    migrations: migrationsAfter.length,
    sentinelRows: rowsAfter.length,
    serverVersion: version18,
    serverVersionNum: versionNum18,
  });

  evidence.result = "passed";
} catch (error) {
  evidence.result = "failed";
  evidence.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.exitCode = 1;
} finally {
  if (activePostgres)
    await stopPostgres(activePostgres).catch(() => activePostgres?.kill("SIGKILL"));
  await rm(root, { force: true, recursive: true });
  evidence.finishedAt = new Date().toISOString();
  await writeFile(
    path.join(evidenceDirectory, "journey.json"),
    `${JSON.stringify(evidence, null, 2)}\n`,
  );
  process.stdout.write(
    `journey ${String(evidence.result)}: ${path.join(evidenceDirectory, "journey.json")}\n`,
  );
}

async function captureVersion(executable: string, args: readonly string[], timeoutMs: number) {
  const result = spawnSync(executable, [...args], { encoding: "utf8", timeout: timeoutMs });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${executable} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function runSync(executable: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync(executable, [...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${executable} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function runPsql(
  psqlBin: string,
  port: number,
  dbname: string,
  password: string,
  command: string,
): string {
  return runSync(
    psqlBin,
    [
      "--host=127.0.0.1",
      `--port=${port}`,
      "--username=opensteer",
      `--dbname=${dbname}`,
      "--no-psqlrc",
      "--tuples-only",
      "--no-align",
      "--set=ON_ERROR_STOP=1",
      `--command=${command}`,
    ],
    { PGPASSWORD: password },
  );
}

async function startPostgres(
  postgresBin: string,
  pgIsReadyBin: string,
  dataDirectory: string,
  port: number,
) {
  const child = spawn(
    postgresBin,
    [
      "-D",
      dataDirectory,
      "-h",
      "127.0.0.1",
      "-p",
      String(port),
      "-c",
      "listen_addresses=127.0.0.1",
      "-c",
      "unix_socket_directories=",
      "-c",
      "logging_collector=off",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const deadline = Date.now() + 30_000;
  while (
    spawnSync(pgIsReadyBin, ["-q", "-h", "127.0.0.1", "-p", String(port), "-U", "opensteer"])
      .status !== 0
  ) {
    if (child.exitCode !== null) throw new Error(`PostgreSQL exited during startup: ${stderr}`);
    if (Date.now() > deadline) throw new Error(`PostgreSQL did not become ready: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return child;
}

async function stopPostgres(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGTERM");
  await exited;
}

async function appliedMigrations(database: ReturnType<typeof createDatabase>): Promise<string[]> {
  const rows = await database
    .withTables<{ kysely_migration: { name: string; timestamp: string } }>()
    .selectFrom("kysely_migration")
    .select("name")
    .orderBy("name")
    .execute();
  return rows.map(({ name }) => name);
}
