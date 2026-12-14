/**
 * Crash-safe, resumable PostgreSQL 17 -> 18 dump-and-restore upgrade for a
 * Personal Deployment.
 *
 * At every instant on disk, exactly one of these invariants holds and is
 * discoverable from `postgres-upgrade.journal.json` beside `postgres/`:
 *   - the original PostgreSQL 17 cluster at `<deploymentRoot>/postgres` is live
 *     and untouched; or
 *   - the complete PostgreSQL 18 cluster is live at `<deploymentRoot>/postgres`
 *     and the original PostgreSQL 17 directory is preserved as a snapshot under
 *     `<deploymentRoot>/snapshots/<snapshotName>/postgres`.
 *
 * The Host is never started on a half-restored cluster, and the OAuth restore
 * fence is written only on the archived PostgreSQL 17 snapshot, never on the
 * live upgraded PostgreSQL 18 directory.
 */
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { delay } from "@opensteer/shared/delay";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { ensurePrivateDirectory, syncDirectory } from "@opensteer/shared/privateFiles";
import { throwIfAborted } from "@opensteer/shared/throwIfAborted";
import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, statfs } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { VerifiedPersonalRuntimeRelease } from "../releases/personal-runtime-release.js";
import {
  PersonalFilesystemError,
  PersonalRuntimeIdentitySchema,
  type PersonalRuntimeIdentity,
} from "../secrets/personal-deployment-store.js";
import {
  assertPersonalSnapshotReady,
  assertPostgresStopped,
  finalizeDatabaseSnapshot,
  snapshotDirectoryName,
} from "./personal-database-snapshot.js";
import type {
  PersonalChildProcess,
  PersonalProcessPort,
  PersonalProcessSpec,
} from "./personal-process-port.js";

const journalFileName = "postgres-upgrade.journal.json";
const workDirectoryName = "postgres-upgrade-work";
const defaultStartupTimeoutMs = 60_000;
const defaultCommandTimeoutMs = 10 * 60_000;
const defaultShutdownTimeoutMs = 30_000;

export const PostgresUpgradeStepSchema = z.enum([
  "started",
  "dumped",
  "initialized",
  "restored",
  "swapping",
  "swapped",
]);
export type PostgresUpgradeStep = z.infer<typeof PostgresUpgradeStepSchema>;

export const PostgresUpgradeJournalSchema = z.strictObject({
  createdAt: z.string().min(1),
  databases: z.array(z.string().min(1)).optional(),
  fromMajor: z.literal(17),
  fromRelease: PersonalRuntimeIdentitySchema,
  pinned: z.boolean(),
  schemaVersion: z.literal(1),
  snapshotName: z.string().min(1),
  step: PostgresUpgradeStepSchema,
  /** User tables per database, in `databases` order, counted on PostgreSQL 17. */
  tableCounts: z.array(z.number().int().nonnegative()).optional(),
  toMajor: z.literal(18),
  toRelease: PersonalRuntimeIdentitySchema,
});
export type PostgresUpgradeJournal = z.infer<typeof PostgresUpgradeJournalSchema>;

export class PersonalDatabaseUpgradeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PersonalDatabaseUpgradeError";
  }
}

export interface UpgradePersonalPostgresInput {
  readonly allocatePort: () => Promise<number>;
  readonly availableBytes?: (directory: string) => Promise<number>;
  readonly commandTimeoutMs?: number;
  readonly databasePassword: string;
  readonly deploymentRoot: string;
  readonly discardInitPassword: () => Promise<void>;
  readonly fromRelease: PersonalRuntimeIdentity;
  readonly now: () => Date;
  readonly onAfterSnapshotRename?: () => Promise<void> | void;
  readonly onStep?: (step: PostgresUpgradeStep) => Promise<void> | void;
  readonly pinned: boolean;
  readonly postgresDataDirectory: string;
  readonly processes: PersonalProcessPort;
  readonly release: VerifiedPersonalRuntimeRelease;
  readonly shutdownTimeoutMs?: number;
  readonly signal: AbortSignal;
  readonly stageInitPassword: (password: string) => Promise<string>;
  readonly startupTimeoutMs?: number;
  /** Makes a directory's entries durable; tests observe it, production uses fsync. */
  readonly syncDirectory?: (directory: string) => Promise<void>;
}

export interface UpgradePersonalPostgresResult {
  readonly databases: readonly string[];
  readonly snapshotName: string;
}

export function postgresUpgradeJournalPath(deploymentRoot: string): string {
  return path.join(deploymentRoot, journalFileName);
}

export async function readPostgresUpgradeJournal(
  deploymentRoot: string,
): Promise<PostgresUpgradeJournal | null> {
  const filePath = postgresUpgradeJournalPath(deploymentRoot);
  let serialized: string;
  try {
    const metadata = await lstat(filePath);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new PersonalDatabaseUpgradeError(
        "PostgreSQL upgrade journal must be a real regular file.",
      );
    }
    serialized = await readFile(filePath, "utf8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    throw error;
  }
  try {
    return PostgresUpgradeJournalSchema.parse(JSON.parse(serialized));
  } catch (error) {
    throw new PersonalDatabaseUpgradeError("PostgreSQL upgrade journal is corrupted.", {
      cause: error,
    });
  }
}

export async function removePostgresUpgradeJournal(deploymentRoot: string): Promise<void> {
  await rm(postgresUpgradeJournalPath(deploymentRoot), { force: true });
}

/**
 * Cleans up a journal left at `swapped` if the app crashed right after
 * committing the new PostgreSQL 18 manifest revision and before removing the
 * journal file.
 */
export async function finalizeInterruptedPostgresUpgrade(deploymentRoot: string): Promise<boolean> {
  const journal = await readPostgresUpgradeJournal(deploymentRoot);
  if (!journal) return false;
  if (journal.step !== "swapped") {
    throw new PersonalDatabaseUpgradeError(
      `Found an unfinished PostgreSQL upgrade journal at step "${journal.step}" for an already-committed release.`,
    );
  }
  await finalizeSwappedUpgrade(deploymentRoot, path.join(deploymentRoot, "postgres"), journal);
  await removePostgresUpgradeJournal(deploymentRoot);
  return true;
}

/**
 * Runs or resumes a crash-safe PostgreSQL 17 -> 18 dump-and-restore upgrade.
 *
 * Leaves the journal at `step = "swapped"` on success so the caller can commit
 * the new manifest revision before removing the journal; a crash between those
 * two writes is recovered idempotently on the next start.
 */
export async function upgradePersonalPostgres(
  input: UpgradePersonalPostgresInput,
): Promise<UpgradePersonalPostgresResult> {
  const startupTimeoutMs = input.startupTimeoutMs ?? defaultStartupTimeoutMs;
  const commandTimeoutMs = input.commandTimeoutMs ?? defaultCommandTimeoutMs;
  const shutdownTimeoutMs = input.shutdownTimeoutMs ?? defaultShutdownTimeoutMs;
  const checkAvailableBytes = input.availableBytes ?? defaultAvailableBytes;
  const syncDirectoryEntries = input.syncDirectory ?? syncDirectory;
  const workDir = path.join(input.deploymentRoot, workDirectoryName);
  const dumpsDir = path.join(workDir, "dumps");
  const newClusterDir = path.join(workDir, "postgres-next");

  let journal = await readPostgresUpgradeJournal(input.deploymentRoot);
  let resumedFromInitialized = false;

  if (!journal) {
    await assertPersonalSnapshotReady(input.postgresDataDirectory);
    const currentMajor = await readPgVersion(input.postgresDataDirectory);
    if (currentMajor !== "17") {
      throw new PersonalDatabaseUpgradeError(
        `Expected a PostgreSQL 17 data directory to upgrade, found ${currentMajor ?? "none"}.`,
      );
    }
    await assertPostgresStopped(input.postgresDataDirectory);
    await assertUpgradeDiskSpace(
      input.deploymentRoot,
      input.postgresDataDirectory,
      checkAvailableBytes,
    );
    if (input.release.legacyPostgres?.major !== 17) {
      throw new PersonalDatabaseUpgradeError(
        "This Personal runtime does not bundle a PostgreSQL 17 server binary to upgrade existing data.",
      );
    }
    const createdAt = input.now();
    const snapshotName = await uniqueSnapshotName(
      path.join(input.deploymentRoot, "snapshots"),
      createdAt,
      input.fromRelease.hostVersion,
    );
    journal = await writeJournal(input.deploymentRoot, {
      createdAt: createdAt.toISOString(),
      fromMajor: 17,
      fromRelease: input.fromRelease,
      pinned: input.pinned,
      schemaVersion: 1,
      snapshotName,
      step: "started",
      toMajor: 18,
      toRelease: input.release.identity,
    });
    await input.onStep?.("started");
  } else {
    if (journal.step === "initialized") {
      // Never reuse a half-restored PG 18 directory after an interrupted restore.
      resumedFromInitialized = true;
      await rm(newClusterDir, { force: true, recursive: true });
    }
    if (journal.step === "restored") {
      const stagedValid = await isCompleteStoppedPg18Cluster(newClusterDir);
      if (!stagedValid) {
        await rm(newClusterDir, { force: true, recursive: true });
        journal = await writeJournal(input.deploymentRoot, {
          ...journal,
          step: "dumped",
        });
      }
    }
    if (journal.step === "dumped" || resumedFromInitialized) {
      const dumpsValid =
        journal.tableCounts?.length === journal.databases?.length &&
        (await areDumpsIntact(dumpsDir, journal.databases));
      if (!dumpsValid) {
        resumedFromInitialized = false;
        journal = await writeJournal(input.deploymentRoot, {
          ...journal,
          databases: undefined,
          step: "started",
          tableCounts: undefined,
        });
      }
    }
  }

  // Step 1: Dump every non-template database from PostgreSQL 17 using PostgreSQL 18 pg_dump.
  if (journal.step === "started") {
    if (input.release.legacyPostgres?.major !== 17) {
      throw new PersonalDatabaseUpgradeError(
        "This Personal runtime does not bundle a PostgreSQL 17 server binary to upgrade existing data.",
      );
    }
    await assertPersonalSnapshotReady(input.postgresDataDirectory);
    await assertPostgresStopped(input.postgresDataDirectory);
    await assertUpgradeDiskSpace(
      input.deploymentRoot,
      input.postgresDataDirectory,
      checkAvailableBytes,
    );
    try {
      await rm(workDir, { force: true, recursive: true });
      await ensurePrivateDirectory(workDir);
      await ensurePrivateDirectory(dumpsDir);

      const inventory = await dumpLegacyCluster({
        allocatePort: input.allocatePort,
        commandTimeoutMs,
        databasePassword: input.databasePassword,
        deploymentRoot: input.deploymentRoot,
        dumpsDir,
        legacyPostgresExecutable: input.release.legacyPostgres.postgres,
        postgresDataDirectory: input.postgresDataDirectory,
        processes: input.processes,
        release: input.release,
        shutdownTimeoutMs,
        signal: input.signal,
        startupTimeoutMs,
      });

      journal = await writeJournal(input.deploymentRoot, {
        ...journal,
        databases: inventory.databases,
        step: "dumped",
        tableCounts: inventory.tableCounts,
      });
    } catch (error) {
      await rollbackPreSwapUpgrade(input.deploymentRoot, workDir);
      throw error;
    }
    await input.onStep?.("dumped");
  }

  // Step 2: Initialize a clean PostgreSQL 18 cluster in the sibling staging directory.
  if (journal.step === "dumped" || resumedFromInitialized) {
    try {
      await rm(newClusterDir, { force: true, recursive: true });
      await ensurePrivateDirectory(workDir);
      await initializeTargetCluster({
        commandTimeoutMs: startupTimeoutMs,
        databasePassword: input.databasePassword,
        deploymentRoot: input.deploymentRoot,
        discardInitPassword: input.discardInitPassword,
        newClusterDir,
        processes: input.processes,
        release: input.release,
        signal: input.signal,
        stageInitPassword: input.stageInitPassword,
      });
      journal = await writeJournal(input.deploymentRoot, {
        ...journal,
        step: "initialized",
      });
    } catch (error) {
      await rollbackPreSwapUpgrade(input.deploymentRoot, workDir);
      throw error;
    }
    await input.onStep?.("initialized");
  }

  // Step 3: Start PostgreSQL 18, create non-default databases, restore every dump (stop on error).
  if (journal.step === "initialized") {
    const databases = journal.databases;
    const tableCounts = journal.tableCounts;
    if (!databases || databases.length === 0 || tableCounts?.length !== databases.length) {
      await rollbackPreSwapUpgrade(input.deploymentRoot, workDir);
      throw new PersonalDatabaseUpgradeError(
        "PostgreSQL upgrade journal is missing the list of dumped databases.",
      );
    }
    try {
      await restoreTargetCluster({
        allocatePort: input.allocatePort,
        commandTimeoutMs,
        databasePassword: input.databasePassword,
        databases,
        deploymentRoot: input.deploymentRoot,
        dumpsDir,
        newClusterDir,
        tableCounts,
        processes: input.processes,
        release: input.release,
        shutdownTimeoutMs,
        signal: input.signal,
        startupTimeoutMs,
      });
      journal = await writeJournal(input.deploymentRoot, {
        ...journal,
        step: "restored",
      });
    } catch (error) {
      await rollbackPreSwapUpgrade(input.deploymentRoot, workDir);
      throw error;
    }
    await input.onStep?.("restored");
  }

  // Step 4: Crash-safe directory swap (old PG 17 -> snapshots/<name>/postgres, new PG 18 -> postgres).
  if (journal.step === "restored") {
    const snapshotsDir = path.join(input.deploymentRoot, "snapshots");
    await ensurePrivateDirectory(snapshotsDir);
    await mkdir(path.join(snapshotsDir, journal.snapshotName), { mode: 0o700, recursive: true });
    journal = await writeJournal(input.deploymentRoot, {
      ...journal,
      step: "swapping",
    });
    await input.onStep?.("swapping");
  }

  if (journal.step === "swapping") {
    await completeDirectorySwap({
      deploymentRoot: input.deploymentRoot,
      liveDir: input.postgresDataDirectory,
      newClusterDir,
      ...(input.onAfterSnapshotRename
        ? { onAfterSnapshotRename: input.onAfterSnapshotRename }
        : {}),
      snapshotName: journal.snapshotName,
      syncDirectory: syncDirectoryEntries,
    });
    journal = await writeJournal(input.deploymentRoot, {
      ...journal,
      step: "swapped",
    });
    await input.onStep?.("swapped");
  }

  // Step 5: Mark archived PG 17 snapshot with OAuth fence & snapshot.json, prune old snapshots, clean dumps.
  if (journal.step === "swapped") {
    await finalizeSwappedUpgrade(input.deploymentRoot, input.postgresDataDirectory, journal);
  }

  return {
    databases: journal.databases ?? [],
    snapshotName: journal.snapshotName,
  };
}

async function dumpLegacyCluster(input: {
  readonly allocatePort: () => Promise<number>;
  readonly commandTimeoutMs: number;
  readonly databasePassword: string;
  readonly deploymentRoot: string;
  readonly dumpsDir: string;
  readonly legacyPostgresExecutable: string;
  readonly postgresDataDirectory: string;
  readonly processes: PersonalProcessPort;
  readonly release: VerifiedPersonalRuntimeRelease;
  readonly shutdownTimeoutMs: number;
  readonly signal: AbortSignal;
  readonly startupTimeoutMs: number;
}): Promise<{ readonly databases: string[]; readonly tableCounts: number[] }> {
  const port = await input.allocatePort();
  const server = startTemporaryPostgres(
    input.processes,
    {
      dataDirectory: input.postgresDataDirectory,
      deploymentRoot: input.deploymentRoot,
      executable: input.legacyPostgresExecutable,
      port,
    },
    input.databasePassword,
  );
  let stoppedCleanly = false;
  try {
    await waitForTemporaryPostgres({
      deploymentRoot: input.deploymentRoot,
      pgIsReady: input.release.entrypoints.pgIsReady,
      port,
      processes: input.processes,
      server,
      signal: input.signal,
      startupTimeoutMs: input.startupTimeoutMs,
    });

    const query = {
      commandTimeoutMs: input.commandTimeoutMs,
      databasePassword: input.databasePassword,
      deploymentRoot: input.deploymentRoot,
      outputFile: path.join(path.dirname(input.dumpsDir), "inventory.json"),
      port,
      processes: input.processes,
      psql: input.release.entrypoints.psql,
      signal: input.signal,
    };
    const databases = await listDatabases(query, "PostgreSQL 17");
    if (databases.length === 0) {
      throw new PersonalDatabaseUpgradeError(
        "PostgreSQL 17 cluster reported no non-template databases to upgrade.",
      );
    }
    const tableCounts: number[] = [];
    for (const databaseName of databases) {
      tableCounts.push(await countUserTables(query, databaseName, "PostgreSQL 17"));
    }

    for (const [index, databaseName] of databases.entries()) {
      throwIfAborted(input.signal, "PostgreSQL upgrade was cancelled.");
      const dumpFile = dumpFilePath(input.dumpsDir, index);
      const dumped = await input.processes.run(
        {
          arguments: [
            "--format=custom",
            "--no-password",
            "--file",
            dumpFile,
            "--dbname",
            connectionUri(port, databaseName),
          ],
          component: "postgresql",
          cwd: input.deploymentRoot,
          environment: postgresCommandEnvironment(),
          executable: input.release.entrypoints.pgDump,
          secretEnvironment: { PGPASSWORD: input.databasePassword },
        },
        { signal: input.signal, timeoutMs: input.commandTimeoutMs },
      );
      if (dumped.code !== 0) {
        throw new PersonalDatabaseUpgradeError(
          `pg_dump failed for database "${databaseName}": ${commandFailureDetail(dumped)}`,
        );
      }
      const metadata = await lstat(dumpFile).catch(() => null);
      if (!metadata || metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1) {
        throw new PersonalDatabaseUpgradeError(
          `pg_dump did not produce a valid dump file for database "${databaseName}".`,
        );
      }
    }

    await stopTemporaryPostgres(server, input.shutdownTimeoutMs, "PostgreSQL 17");
    stoppedCleanly = true;
    return { databases, tableCounts };
  } finally {
    if (!stoppedCleanly) {
      await stopTemporaryPostgresBestEffort(server, input.shutdownTimeoutMs);
    }
  }
}

async function initializeTargetCluster(input: {
  readonly commandTimeoutMs: number;
  readonly databasePassword: string;
  readonly deploymentRoot: string;
  readonly discardInitPassword: () => Promise<void>;
  readonly newClusterDir: string;
  readonly processes: PersonalProcessPort;
  readonly release: VerifiedPersonalRuntimeRelease;
  readonly signal: AbortSignal;
  readonly stageInitPassword: (password: string) => Promise<string>;
}): Promise<void> {
  const passwordFile = await input.stageInitPassword(input.databasePassword);
  let result;
  try {
    result = await input.processes.run(
      {
        arguments: [
          "--pgdata",
          input.newClusterDir,
          "--username",
          "opensteer",
          "--auth-local=scram-sha-256",
          "--auth-host=scram-sha-256",
          "--encoding=UTF8",
          "--no-locale",
          `--pwfile=${passwordFile}`,
        ],
        component: "postgresql",
        cwd: input.deploymentRoot,
        environment: postgresCommandEnvironment(),
        executable: input.release.entrypoints.initdb,
      },
      { signal: input.signal, timeoutMs: input.commandTimeoutMs },
    );
  } finally {
    await input.discardInitPassword().catch(() => undefined);
  }
  if (result.code !== 0) {
    throw new PersonalDatabaseUpgradeError(
      `PostgreSQL 18 initdb failed during upgrade: ${commandFailureDetail(result)}`,
    );
  }
  const version = await readPgVersion(input.newClusterDir);
  if (version !== "18") {
    throw new PersonalDatabaseUpgradeError(
      `PostgreSQL 18 initdb produced unexpected PG_VERSION ${version ?? "none"}.`,
    );
  }
}

async function restoreTargetCluster(input: {
  readonly allocatePort: () => Promise<number>;
  readonly commandTimeoutMs: number;
  readonly databasePassword: string;
  readonly databases: readonly string[];
  readonly deploymentRoot: string;
  readonly dumpsDir: string;
  readonly newClusterDir: string;
  readonly processes: PersonalProcessPort;
  readonly release: VerifiedPersonalRuntimeRelease;
  readonly shutdownTimeoutMs: number;
  readonly signal: AbortSignal;
  readonly startupTimeoutMs: number;
  readonly tableCounts: readonly number[];
}): Promise<void> {
  const port = await input.allocatePort();
  const server = startTemporaryPostgres(
    input.processes,
    {
      dataDirectory: input.newClusterDir,
      deploymentRoot: input.deploymentRoot,
      executable: input.release.entrypoints.postgres,
      port,
    },
    input.databasePassword,
  );
  let stoppedCleanly = false;
  try {
    await waitForTemporaryPostgres({
      deploymentRoot: input.deploymentRoot,
      pgIsReady: input.release.entrypoints.pgIsReady,
      port,
      processes: input.processes,
      server,
      signal: input.signal,
      startupTimeoutMs: input.startupTimeoutMs,
    });

    for (const [index, databaseName] of input.databases.entries()) {
      throwIfAborted(input.signal, "PostgreSQL upgrade was cancelled.");
      if (databaseName !== "postgres") {
        const created = await input.processes.run(
          {
            arguments: [
              "--host=127.0.0.1",
              `--port=${port}`,
              "--username=opensteer",
              "--dbname=postgres",
              "--no-psqlrc",
              "--set=ON_ERROR_STOP=1",
              `--command=CREATE DATABASE ${quotePostgresIdentifier(databaseName)} WITH TEMPLATE = template0 ENCODING = 'UTF8'`,
            ],
            component: "postgresql",
            cwd: input.deploymentRoot,
            environment: postgresCommandEnvironment(),
            executable: input.release.entrypoints.psql,
            secretEnvironment: { PGPASSWORD: input.databasePassword },
          },
          { signal: input.signal, timeoutMs: input.commandTimeoutMs },
        );
        if (created.code !== 0) {
          throw new PersonalDatabaseUpgradeError(
            `Could not create database "${databaseName}" in PostgreSQL 18: ${commandFailureDetail(created)}`,
          );
        }
      }

      const dumpFile = dumpFilePath(input.dumpsDir, index);
      const restored = await input.processes.run(
        {
          arguments: [
            "--exit-on-error",
            "--no-password",
            "--dbname",
            connectionUri(port, databaseName),
            dumpFile,
          ],
          component: "postgresql",
          cwd: input.deploymentRoot,
          environment: postgresCommandEnvironment(),
          executable: input.release.entrypoints.pgRestore,
          secretEnvironment: { PGPASSWORD: input.databasePassword },
        },
        { signal: input.signal, timeoutMs: input.commandTimeoutMs },
      );
      if (restored.code !== 0) {
        throw new PersonalDatabaseUpgradeError(
          `pg_restore failed for database "${databaseName}": ${commandFailureDetail(restored)}`,
        );
      }
    }

    await verifyRestoredInventory(
      {
        commandTimeoutMs: input.commandTimeoutMs,
        databasePassword: input.databasePassword,
        deploymentRoot: input.deploymentRoot,
        outputFile: path.join(path.dirname(input.dumpsDir), "inventory-restored.json"),
        port,
        processes: input.processes,
        psql: input.release.entrypoints.psql,
        signal: input.signal,
      },
      input.databases,
      input.tableCounts,
    );

    await stopTemporaryPostgres(server, input.shutdownTimeoutMs, "PostgreSQL 18");
    stoppedCleanly = true;
  } finally {
    if (!stoppedCleanly) {
      await stopTemporaryPostgresBestEffort(server, input.shutdownTimeoutMs);
    }
  }
}

interface InventoryQuery {
  readonly commandTimeoutMs: number;
  readonly databasePassword: string;
  readonly deploymentRoot: string;
  /** psql writes results here, whole and unredacted; its stdout is a bounded diagnostic log. */
  readonly outputFile: string;
  readonly port: number;
  readonly processes: PersonalProcessPort;
  readonly psql: string;
  readonly signal: AbortSignal;
}

const DatabaseInventorySchema = z.strictObject({
  count: z.number().int().nonnegative(),
  names: z.array(z.string().regex(/^(?:[0-9a-f]{2})+$/u)),
});
const TableCountSchema = z.strictObject({ tables: z.number().int().nonnegative() });

// Names travel as hex of their UTF-8 bytes inside one JSON value, so no name
// can be cut, trimmed or split, and the count proves the list is whole.
const listDatabasesSql =
  "SELECT json_build_object('count', count(*), 'names', coalesce(json_agg(encode(convert_to(datname::text, 'UTF8'), 'hex') ORDER BY datname), '[]'::json)) FROM pg_catalog.pg_database WHERE NOT datistemplate";
const countUserTablesSql =
  "SELECT json_build_object('tables', count(*)) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_(toast|temp_)'";

async function queryJson(
  input: InventoryQuery,
  databaseName: string,
  sql: string,
  label: string,
): Promise<unknown> {
  await rm(input.outputFile, { force: true });
  const result = await input.processes.run(
    {
      arguments: [
        "--no-password",
        "--no-psqlrc",
        "--tuples-only",
        "--no-align",
        "--set=ON_ERROR_STOP=1",
        `--output=${input.outputFile}`,
        `--command=${sql}`,
        "--dbname",
        connectionUri(input.port, databaseName),
      ],
      component: "postgresql",
      cwd: input.deploymentRoot,
      environment: postgresCommandEnvironment(),
      executable: input.psql,
      secretEnvironment: { PGPASSWORD: input.databasePassword },
    },
    { signal: input.signal, timeoutMs: input.commandTimeoutMs },
  );
  if (result.code !== 0) {
    throw new PersonalDatabaseUpgradeError(
      `Could not read the ${label} database inventory: ${commandFailureDetail(result)}`,
    );
  }
  try {
    const output = await readFile(input.outputFile, "utf8");
    return JSON.parse(output);
  } catch (error) {
    throw new PersonalDatabaseUpgradeError(`${label} returned an unreadable database inventory.`, {
      cause: error,
    });
  } finally {
    await rm(input.outputFile, { force: true });
  }
}

async function listDatabases(input: InventoryQuery, label: string): Promise<string[]> {
  const parsed = DatabaseInventorySchema.safeParse(
    await queryJson(input, "postgres", listDatabasesSql, label),
  );
  if (!parsed.success || parsed.data.names.length !== parsed.data.count) {
    throw new PersonalDatabaseUpgradeError(`${label} returned an incomplete database inventory.`);
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  return parsed.data.names.map((hex) => decoder.decode(Buffer.from(hex, "hex")));
}

async function countUserTables(
  input: InventoryQuery,
  databaseName: string,
  label: string,
): Promise<number> {
  const parsed = TableCountSchema.safeParse(
    await queryJson(input, databaseName, countUserTablesSql, label),
  );
  if (!parsed.success) {
    throw new PersonalDatabaseUpgradeError(
      `${label} returned an unreadable table count for database "${databaseName}".`,
    );
  }
  return parsed.data.tables;
}

/**
 * The PostgreSQL 18 cluster must hold every database the 17 cluster had, with
 * the same number of user tables, before the swap may begin. initdb's own
 * `postgres` database is the only one allowed beyond them.
 */
async function verifyRestoredInventory(
  input: InventoryQuery,
  databases: readonly string[],
  tableCounts: readonly number[],
): Promise<void> {
  const restored = new Set(await listDatabases(input, "PostgreSQL 18"));
  const expected = new Set(databases);
  const missing = databases.filter((name) => !restored.has(name));
  const unexpected = [...restored].filter((name) => !expected.has(name) && name !== "postgres");
  if (missing.length > 0 || unexpected.length > 0) {
    throw new PersonalDatabaseUpgradeError(
      `PostgreSQL 18 does not hold the same databases as PostgreSQL 17 after restore (missing ${JSON.stringify(missing)}, unexpected ${JSON.stringify(unexpected)}).`,
    );
  }
  for (const [index, databaseName] of databases.entries()) {
    const tables = await countUserTables(input, databaseName, "PostgreSQL 18");
    if (tables !== tableCounts[index]) {
      throw new PersonalDatabaseUpgradeError(
        `PostgreSQL 18 database "${databaseName}" has ${tables} tables after restore; PostgreSQL 17 had ${tableCounts[index]}.`,
      );
    }
  }
}

async function completeDirectorySwap(input: {
  readonly deploymentRoot: string;
  readonly liveDir: string;
  readonly newClusterDir: string;
  readonly onAfterSnapshotRename?: () => Promise<void> | void;
  readonly snapshotName: string;
  readonly syncDirectory: (directory: string) => Promise<void>;
}): Promise<void> {
  const snapshotDir = path.join(input.deploymentRoot, "snapshots", input.snapshotName);
  const snapshotPostgresDir = path.join(snapshotDir, "postgres");
  await mkdir(snapshotDir, { mode: 0o700, recursive: true });
  // A rename is durable only once both the directory it left and the one it
  // entered are synced; the journal may say `swapped` only after that, since
  // recovery from `swapped` cleans up the staging directory and fences the
  // snapshot without looking back.
  const syncRenamedParents = async (): Promise<void> => {
    for (const directory of new Set([
      path.dirname(input.liveDir),
      snapshotDir,
      path.dirname(input.newClusterDir),
    ])) {
      await input.syncDirectory(directory);
    }
  };

  const liveMajor = await readPgVersion(input.liveDir);
  const newMajor = await readPgVersion(input.newClusterDir);
  const snapshotMajor = await readPgVersion(snapshotPostgresDir);

  if (liveMajor === "18" && snapshotMajor === "17") {
    // Both renames already completed before a crash prior to writing `swapped`.
    await syncRenamedParents();
    return;
  }

  if (liveMajor === "17" && newMajor === "18" && snapshotMajor === null) {
    await rename(input.liveDir, snapshotPostgresDir);
    await input.syncDirectory(path.dirname(input.liveDir));
    await input.syncDirectory(snapshotDir);
    await input.onAfterSnapshotRename?.();
    await rename(input.newClusterDir, input.liveDir);
    await syncRenamedParents();
    return;
  }

  if (snapshotMajor === "17" && newMajor === "18" && liveMajor === null) {
    // Interrupted between Rename #1 and Rename #2. `prepare()` may have
    // recreated an empty `postgres/` directory before recovery ran.
    if (await isEmptyDirectory(input.liveDir)) {
      await rmdir(input.liveDir);
    }
    await rename(input.newClusterDir, input.liveDir);
    await syncRenamedParents();
    return;
  }

  throw new PersonalDatabaseUpgradeError(
    `Cannot complete PostgreSQL 17 -> 18 directory swap from unexpected directory state (live=${liveMajor ?? "none"}, staged=${newMajor ?? "none"}, snapshot=${snapshotMajor ?? "none"}).`,
  );
}

async function finalizeSwappedUpgrade(
  deploymentRoot: string,
  liveDir: string,
  journal: PostgresUpgradeJournal,
): Promise<void> {
  // Before anything is fenced or cleaned up, the disk must show what the
  // journal says: PostgreSQL 18 live and PostgreSQL 17 kept as the snapshot.
  // Anything else (a swap the disk lost) stops here with every directory as is.
  const liveMajor = await readPgVersion(liveDir);
  const snapshotMajor = await readPgVersion(
    path.join(deploymentRoot, "snapshots", journal.snapshotName, "postgres"),
  );
  if (liveMajor !== "18" || snapshotMajor !== "17") {
    throw new PersonalDatabaseUpgradeError(
      `PostgreSQL upgrade journal says the swap finished, but the data directories do not match (live=${liveMajor ?? "none"}, snapshot=${snapshotMajor ?? "none"}). Nothing was changed.`,
    );
  }
  await finalizeDatabaseSnapshot({
    createdAt: new Date(journal.createdAt),
    deploymentRoot,
    fromRelease: journal.fromRelease,
    pinned: journal.pinned,
    snapshotName: journal.snapshotName,
    toRelease: journal.toRelease,
  });
  await rm(path.join(deploymentRoot, workDirectoryName), { force: true, recursive: true });
}

async function rollbackPreSwapUpgrade(deploymentRoot: string, workDir: string): Promise<void> {
  await rm(workDir, { force: true, recursive: true }).catch(() => undefined);
  await removePostgresUpgradeJournal(deploymentRoot).catch(() => undefined);
}

interface TemporaryPostgresHandle {
  readonly child: PersonalChildProcess;
  readonly exit: Promise<{
    readonly code: number | null;
    readonly error?: Error;
    readonly signal: NodeJS.Signals | null;
  }>;
  readonly stderr: () => string;
}

function startTemporaryPostgres(
  processes: PersonalProcessPort,
  options: {
    readonly dataDirectory: string;
    readonly deploymentRoot: string;
    readonly executable: string;
    readonly port: number;
  },
  databasePassword: string,
): TemporaryPostgresHandle {
  const spec: PersonalProcessSpec = {
    arguments: [
      "-D",
      options.dataDirectory,
      "-h",
      "127.0.0.1",
      "-p",
      String(options.port),
      "-c",
      "listen_addresses=127.0.0.1",
      ...(process.platform === "darwin" ? [] : ["-c", "unix_socket_directories="]),
      "-c",
      "password_encryption=scram-sha-256",
      "-c",
      "logging_collector=off",
      "-c",
      "max_parallel_workers_per_gather=0",
      "-c",
      "max_wal_size=256MB",
      "-c",
      "wal_level=minimal",
      "-c",
      "max_wal_senders=0",
      "-c",
      "max_replication_slots=0",
      "-c",
      "max_logical_replication_workers=0",
    ],
    component: "postgresql",
    cwd: options.deploymentRoot,
    environment: postgresCommandEnvironment(),
    executable: options.executable,
  };
  const child = processes.spawn(spec);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    stderr = (stderr + text).slice(-8_192);
  });
  const exit = new Promise<{
    readonly code: number | null;
    readonly error?: Error;
    readonly signal: NodeJS.Signals | null;
  }>((resolvePromise) => {
    let settled = false;
    const finish = (outcome: {
      readonly code: number | null;
      readonly error?: Error;
      readonly signal: NodeJS.Signals | null;
    }) => {
      if (settled) return;
      settled = true;
      resolvePromise(outcome);
    };
    child.once("error", (error) => finish({ code: null, error, signal: null }));
    child.once("exit", (code, signal) => finish({ code, signal }));
  });
  return {
    child,
    exit,
    stderr: () =>
      databasePassword ? stderr.replaceAll(databasePassword, "[redacted]").trim() : stderr.trim(),
  };
}

async function waitForTemporaryPostgres(input: {
  readonly deploymentRoot: string;
  readonly pgIsReady: string;
  readonly port: number;
  readonly processes: PersonalProcessPort;
  readonly server: TemporaryPostgresHandle;
  readonly signal: AbortSignal;
  readonly startupTimeoutMs: number;
}): Promise<void> {
  const deadline = Date.now() + input.startupTimeoutMs;
  const exitedEarly = input.server.exit.then((outcome) => {
    const detail = input.server.stderr();
    if (outcome.error) {
      throw new PersonalDatabaseUpgradeError(
        `Temporary PostgreSQL failed to start${detail ? `: ${detail}` : ""}.`,
        { cause: outcome.error },
      );
    }
    throw new PersonalDatabaseUpgradeError(
      `Temporary PostgreSQL stopped during startup (exited with ${outcome.signal ?? outcome.code})${detail ? `: ${detail}` : ""}`,
    );
  });
  // Prevent unhandled rejection if readiness succeeds before exit resolves.
  void exitedEarly.catch(() => undefined);

  const ready = (async () => {
    while (true) {
      throwIfAborted(input.signal, "PostgreSQL upgrade was cancelled.");
      if (Date.now() > deadline) {
        const detail = input.server.stderr();
        throw new PersonalDatabaseUpgradeError(
          `Temporary PostgreSQL did not become ready within ${input.startupTimeoutMs}ms${detail ? `: ${detail}` : ""}`,
        );
      }
      const probe = await input.processes.run(
        {
          arguments: [
            "--host=127.0.0.1",
            `--port=${input.port}`,
            "--username=opensteer",
            "--dbname=postgres",
            "--quiet",
          ],
          component: "postgresql",
          cwd: input.deploymentRoot,
          environment: postgresCommandEnvironment(),
          executable: input.pgIsReady,
        },
        { signal: input.signal, timeoutMs: Math.min(input.startupTimeoutMs, 2_000) },
      );
      if (probe.code === 0) return;
      await delay(100, input.signal);
    }
  })();

  await Promise.race([ready, exitedEarly]);
}

async function stopTemporaryPostgres(
  server: TemporaryPostgresHandle,
  timeoutMs: number,
  label: string,
): Promise<void> {
  await server.child.terminate("graceful");
  const outcome = await waitForExitWithTimeout(server.exit, timeoutMs);
  if (outcome === "timeout") {
    await server.child.terminate("force").catch(() => undefined);
    await waitForExitWithTimeout(server.exit, 5_000).catch(() => undefined);
    throw new PersonalDatabaseUpgradeError(`${label} did not stop cleanly during upgrade.`);
  }
  const cleanExit =
    !outcome.error &&
    (outcome.code === 0 || (outcome.code === null && outcome.signal === "SIGTERM"));
  if (!cleanExit) {
    const detail = server.stderr();
    if (outcome.error) {
      throw new PersonalDatabaseUpgradeError(
        `${label} exited abnormally during upgrade${detail ? `: ${detail}` : ""}.`,
        { cause: outcome.error },
      );
    }
    throw new PersonalDatabaseUpgradeError(
      `${label} exited abnormally during upgrade (${outcome.signal ?? outcome.code})${detail ? `: ${detail}` : ""}`,
    );
  }
}

async function stopTemporaryPostgresBestEffort(
  server: TemporaryPostgresHandle,
  timeoutMs: number,
): Promise<void> {
  await server.child.terminate("graceful").catch(() => undefined);
  const outcome = await waitForExitWithTimeout(server.exit, Math.min(timeoutMs, 10_000));
  if (outcome === "timeout") {
    await server.child.terminate("force").catch(() => undefined);
    await waitForExitWithTimeout(server.exit, 5_000);
  }
}

async function waitForExitWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<"timeout">((resolvePromise) => {
        timer = setTimeout(() => resolvePromise("timeout"), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function writeJournal(
  deploymentRoot: string,
  journal: PostgresUpgradeJournal,
): Promise<PostgresUpgradeJournal> {
  const validated = PostgresUpgradeJournalSchema.parse(journal);
  await replacePrivateFileAtomically(
    postgresUpgradeJournalPath(deploymentRoot),
    `${JSON.stringify(validated, null, 2)}\n`,
  );
  return validated;
}

async function assertUpgradeDiskSpace(
  deploymentRoot: string,
  postgresDataDirectory: string,
  availableBytes: (directory: string) => Promise<number>,
): Promise<void> {
  const dataBytes = await directoryBytes(postgresDataDirectory);
  const requiredBytes = dataBytes + Math.ceil(dataBytes * 0.1);
  const freeBytes = await availableBytes(deploymentRoot);
  if (freeBytes < requiredBytes) {
    throw new PersonalFilesystemError(
      "disk-space-insufficient",
      `Not enough free disk space to upgrade PostgreSQL 17 to 18 (need at least ${requiredBytes} bytes free, ${freeBytes} bytes available). Free some disk space and try again.`,
    );
  }
}

async function directoryBytes(directory: string): Promise<number> {
  let total = 0;
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(target);
      } else if (entry.isFile()) {
        const stats = await lstat(target);
        total += stats.size;
      }
    }
  };
  await walk(directory);
  return total;
}

async function defaultAvailableBytes(directory: string): Promise<number> {
  const stats = await statfs(directory);
  const value = BigInt(stats.bavail) * BigInt(stats.bsize);
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

async function readPgVersion(directory: string): Promise<string | null> {
  try {
    const versionPath = path.join(directory, "PG_VERSION");
    const metadata = await lstat(versionPath);
    if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size > 32) return null;
    return (await readFile(versionPath, "utf8")).trim() || null;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT" || nodeErrorCode(error) === "ENOTDIR") return null;
    throw error;
  }
}

async function isCompleteStoppedPg18Cluster(directory: string): Promise<boolean> {
  if ((await readPgVersion(directory)) !== "18") return false;
  try {
    await assertPostgresStopped(directory);
    return true;
  } catch {
    return false;
  }
}

async function areDumpsIntact(
  dumpsDir: string,
  databases: readonly string[] | undefined,
): Promise<boolean> {
  if (!databases || databases.length === 0) return false;
  for (let index = 0; index < databases.length; index += 1) {
    const metadata = await lstat(dumpFilePath(dumpsDir, index)).catch(() => null);
    if (!metadata || metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1) {
      return false;
    }
  }
  return true;
}

async function isEmptyDirectory(directory: string): Promise<boolean> {
  try {
    const metadata = await lstat(directory);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) return false;
    return (await readdir(directory)).length === 0;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function uniqueSnapshotName(
  snapshotsDir: string,
  createdAt: Date,
  fromHostVersion: string,
): Promise<string> {
  let timestampMs = createdAt.getTime();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const candidate = snapshotDirectoryName(new Date(timestampMs), fromHostVersion);
    const exists = await lstat(path.join(snapshotsDir, candidate)).then(
      () => true,
      (error: unknown) => {
        if (nodeErrorCode(error) === "ENOENT") return false;
        throw error;
      },
    );
    if (!exists) return candidate;
    timestampMs += 1_000;
  }
  return `${snapshotDirectoryName(createdAt, fromHostVersion)}-${process.pid}`;
}

function dumpFilePath(dumpsDir: string, index: number): string {
  return path.join(dumpsDir, `${String(index).padStart(4, "0")}.dump`);
}

function connectionUri(port: number, databaseName: string): string {
  return `postgresql://opensteer@127.0.0.1:${port}/${encodeURIComponent(databaseName)}?sslmode=disable`;
}

function quotePostgresIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function postgresCommandEnvironment(): Readonly<Record<string, string>> {
  return { LANG: "C", LC_ALL: "C" };
}

function commandFailureDetail(result: {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}): string {
  const stderr = result.stderr.trim();
  return stderr || `exited with ${result.signal ?? result.code}`;
}
