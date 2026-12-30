import { createHash, randomUUID } from "node:crypto";
import { createReadStream, constants as fsConstants, createWriteStream } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  rm,
  rmdir,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { sql } from "kysely";
import { settleRestoredPluginWork } from "../plugins/engine-storage.js";
import type { HostConfig } from "@opensteer/config";
import { OpensteerError, type ComputerFolder, type RunnerId } from "@opensteer/core";
import {
  archiveCopyRoots,
  agentHomePlace,
  appendLines,
  archiveTreeRoots,
  dumpDatabase,
  makeLink,
  linesIn,
  packArchive,
  postgresConnection,
  RoomLeft,
  unpackArchive,
  verificationKeySet,
  type ArchiveId,
  type ArchiveInput,
  type ArchiveManifest,
  type ArchiveTreeRoot,
  type ArchiveTreeSource,
  type ArchiveTreeStream,
  type ArchiveWriteReport,
} from "@opensteer/deployment-archive";
import {
  acquireDeploymentAuthorityLease,
  beginDeploymentAdoption,
  completeDeploymentAdoption,
  createDatabase,
  databaseIsEmpty,
  deploymentAdoptionUnfinished,
  deploymentPredecessorVerificationKeys,
  findPersonalSettings,
  clearRestoredMainComputer,
  holdAfterRestore,
  installRestoreFence,
  type KeptHomeReclaim,
  reclaimKeptHome,
  type RestoreFence,
  settleRestoredWork,
  withDatabaseTransaction,
  messageSearchIndexName,
  wordSearchIndexName,
  migrateToLatest,
  companyOf,
  OpensteerStore,
  type DatabaseSchema,
  type DeploymentAdoptionReport,
  type DeploymentAuthorityLease,
} from "@opensteer/database";
import { personalCredentialKeySource } from "@opensteer/shared/processSecrets";
import {
  noFollowFlag,
  setPrivateDirectoryMode,
  syncDirectory,
} from "@opensteer/shared/privateFiles";
import type { Kysely } from "kysely";
import { z } from "zod";
import { CredentialService, loadCredentialKey } from "../identity/credential-service.js";
import { loadOrCreateHostInstance } from "../identity/host-instance.js";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";
import { homeMigrationNames, homeMigrations } from "../runtime/home-migrations.js";
import {
  agentHomeHandoverDirectory,
  agentHomeHandoverPending,
  arrivedAgentHome,
  recordAgentHomeArrival,
} from "./agent-home-handover.js";
import { archivedTreeDeletions } from "./archived-tree-deletions.js";
import { archivedTreeDirectories } from "./archived-trees.js";
import { arrivedHostCopy, type ArrivedHostCopy } from "./arrived-copies.js";
import { DumpDoor, readingDump } from "./dump-reader.js";
import { restoreDatabaseAhead, type DatabaseLooksSent } from "./database-ahead.js";
import {
  DeploymentArchiveNeedsUpdateError,
  makeNewestTables,
  ownTablesFile,
  preparedTables,
  restoreArchivedDatabase,
  type RestoredDatabase,
} from "./own-tables.js";

export { DeploymentArchiveNeedsUpdateError };

function treeDirectories(config: HostConfig, agentHome: string) {
  return archivedTreeDirectories(config.dataDirectory, agentHome);
}

function postgresTools(config: HostConfig): string {
  if (!config.postgresBinDirectory)
    throw new Error(
      "OPENSTEER_POSTGRES_BIN_DIR must name the directory with pg_dump and pg_restore",
    );
  return config.postgresBinDirectory;
}

async function serverMajor(database: Kysely<DatabaseSchema>): Promise<number> {
  const result = await sql<{
    version: string;
  }>`select current_setting('server_version_num') as version`.execute(database);
  return Math.floor(Number(result.rows[0]!.version) / 10_000);
}

function openDatabase(config: HostConfig) {
  const database = createDatabase({
    applicationName: "opensteer-deployment-transfer",
    connectionString: config.databaseUrl,
    // One more than the work needs: adoption keeps the authority lock on its own connection.
    maxConnections: 3,
  });
  // Nothing is started or allowed here. The Host reads its company, if it has one, as it starts.
  companyOf(database).set(null);
  return database;
}

/** Run the candidate's migrations alone, before any Host or agent may take work. */
export async function checkDeploymentUpdate(
  config: HostConfig,
  beforeMigration?: () => void,
): Promise<"changed" | "unchanged"> {
  const database = openDatabase(config);
  let authority: DeploymentAuthorityLease | undefined;
  try {
    authority = await acquireDeploymentAuthorityLease(database);
    if (await deploymentAdoptionUnfinished(database))
      throw new Error("This Home has not finished moving.");
    const result = await migrateToLatest(database, homeMigrations, { beforeMigration });
    return result.results?.length ? "changed" : "unchanged";
  } finally {
    await authority?.close().catch(() => undefined);
    await database.destroy();
  }
}

/**
 * Run only against an isolated restored database, before starting its Host. A Cloud Computer's
 * comes with the fence its Account gave this machine alone. With `reclaim` it is the copy a Mac
 * kept of a Home that moved away, which completes that transfer at the Account once it starts.
 */
export async function prepareRestoredDeployment(
  config: HostConfig,
  fence?: RestoreFence,
  reclaim?: KeptHomeReclaim,
): Promise<void> {
  if (Boolean(config.managedHome) !== Boolean(fence))
    throw new Error("A Cloud Computer's restore needs its Account's fence, and only that one.");
  if (reclaim && (fence || !config.deploymentIdentity))
    throw new Error("Only a Mac's own copy of a Home that moved away can be reclaimed.");
  const database = openDatabase(config);
  let authority: DeploymentAuthorityLease | undefined;
  try {
    authority = await acquireDeploymentAuthorityLease(database);
    if ((await databaseIsEmpty(database)) || (await deploymentAdoptionUnfinished(database)))
      throw new Error("Expected a restored Home database.");
    await migrateToLatest(database, homeMigrations);
    const now = new Date();
    if (fence || reclaim) await clearRestoredMainComputer(database, now);
    await settleRestoredWork(database, now);
    await withDatabaseTransaction(database, settleRestoredPluginWork);
    await withDatabaseTransaction(database, (tx) =>
      holdAfterRestore(
        tx,
        now,
        fence
          ? (held) => installRestoreFence(held, fence, now)
          : reclaim &&
              ((held) =>
                reclaimKeptHome(held, config.deploymentIdentity!.hostInstanceId, reclaim, now)),
        config.managedHome?.personalLinux === true,
        fence?.snapshotCreatedAt,
      ),
    );
  } finally {
    await authority?.close().catch(() => undefined);
    await database.destroy();
  }
}

/** A fresh archive id in the manifest's format. */
export function newArchiveId(): string {
  return `arc_${randomUUID()}`;
}

export interface DeploymentExportResult {
  readonly manifest: ArchiveManifest;
  readonly report: ArchiveWriteReport;
}

/**
 * Writes this Home's plaintext archive to `output`: the database first (one consistent snapshot,
 * taken without locks that stall a live Home), then the file trees, then the credential key. Works
 * on a running or a stopped Home; `quiesced` says whether the Home was sealed before.
 */
export async function exportDeployment(
  config: HostConfig,
  output: Writable,
  options: {
    readonly quiesced: boolean;
    /** Where this computer's Agent home is, when it differs from the path the Home recorded. */
    readonly agentHome?: string;
    /**
     * Agent home as the main computer reads it now, for a Home whose Agent home lives on its own
     * machine (`managedHome.personalLinux`): such a Home never archives a folder of its own in
     * its place.
     */
    readonly agentHomeTree?: (
      agentHome: ComputerFolder,
      signal: AbortSignal,
    ) => Promise<AsyncIterable<Uint8Array>>;
    readonly hostVersion?: string;
    /** The move's copies brought every tree: the archive carries the database and the key. */
    readonly copied?: boolean;
    /** The looks at the database, where the copies brought it too (`DatabaseAhead`). */
    readonly databaseLooks?: () => Promise<DatabaseLooksSent | null>;
    /** The archive's id, when the caller seals it and so names it first; a new one otherwise. */
    readonly archiveId?: ArchiveId;
    /**
     * Narrow accessor for the credential key a running Host already holds in memory; avoids
     * re-reading a key file or a one-use startup secrets descriptor.
     */
    readonly credentialKey?: () => Buffer;
    readonly now?: () => Date;
  },
): Promise<DeploymentExportResult> {
  const binDirectory = postgresTools(config);
  const dataDirectory = resolve(config.dataDirectory);
  const hostInstance = await loadOrCreateHostInstance(
    dataDirectory,
    config.deploymentIdentity?.hostInstanceId,
  );
  const keys = await loadOrCreateHostKeys({
    dataDirectory,
    ...(config.privateKeyPath ? { privateKeyPath: config.privateKeyPath } : {}),
    ...(config.publicKeyPath ? { publicKeyPath: config.publicKeyPath } : {}),
  });
  // The key the Home already has, never a new one: a made-up key would travel with an archive
  // whose secrets it cannot open.
  const credentialKey = options.credentialKey
    ? Buffer.from(options.credentialKey())
    : await loadCredentialKey({
        dataDirectory,
        ...(config.credentialKeyPath ? { keyPath: config.credentialKeyPath } : {}),
        ...(config.credentialKey ? { key: config.credentialKey } : {}),
      });
  const work = await mkdtemp(join(tmpdir(), "opensteer-export-"));
  const database = openDatabase(config);
  let releaseDeletions: (() => void) | undefined;
  const reading = new AbortController();
  const abandoned = () => reading.abort(new Error("The archive destination closed"));
  output.once("close", abandoned);
  if (output.destroyed) abandoned();
  try {
    if (await deploymentAdoptionUnfinished(database))
      throw new Error("This Home's database is an unfinished move; it cannot be exported");
    const deployment = await database
      .selectFrom("deployments")
      .selectAll()
      .where("singletonKey", "=", "primary")
      .executeTakeFirstOrThrow();
    if (deployment.activeHostInstanceId !== hostInstance.hostInstanceId)
      throw new Error("This Home's database belongs to another Host instance than this computer's");
    await new CredentialService({
      key: credentialKey,
      store: new OpensteerStore(database),
    }).assertOpensExistingSecrets();
    const latest = await sql<{
      name: string;
    }>`select max(name) as name from public.kysely_migration`.execute(database);
    const settings = await findPersonalSettings(database);
    const agentHome = options.agentHome ?? settings?.agentHome.path ?? config.personal?.agentHome;
    if (!agentHome) throw new Error("This Home has no Agent home to export");
    // Agent home on its own machine is read there. Until that machine has it after a move, the
    // copy the move left here is the only one.
    const remoteAgentHome = config.managedHome?.personalLinux === true;
    // Brought here by a move, and not in its place yet: whatever is there is not Agent home.
    if (
      (await arrivedAgentHome(dataDirectory)) !== null &&
      (await agentHomeHandoverPending(database))
    )
      throw new OpensteerError({
        code: "folder_unavailable",
        message: "Agent home has just moved here and is still being put in place. Try again soon.",
        retryable: true,
      });
    if (remoteAgentHome && options.agentHome !== undefined)
      throw new OpensteerError({
        code: "folder_unavailable",
        message: "Copy Agent home through the connected personal computer.",
      });
    const handoverPending = remoteAgentHome && (await agentHomeHandoverPending(database));
    if (remoteAgentHome && !handoverPending && (!settings || !options.agentHomeTree))
      throw new OpensteerError({
        code: "folder_unavailable",
        message:
          "Agent home is on your Linux computer, so Opensteer copies it from there while it runs",
      });
    const described: Omit<ArchiveManifest, "trees"> = {
      format: 1,
      deploymentId: deployment.id,
      archiveId: options.archiveId ?? newArchiveId(),
      createdAt: (options.now?.() ?? new Date()).toISOString(),
      quiesced: options.quiesced,
      source: {
        hostInstanceId: hostInstance.hostInstanceId,
        epoch: deployment.epoch,
        shape: deployment.deploymentShape,
        hostVersion:
          options.hostVersion ?? config.webDistribution?.expectedHostVersion ?? "development",
        verificationKeys: [
          {
            algorithm: "Ed25519",
            spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
          },
        ],
      },
      database: {
        postgresMajor: await serverMajor(database),
        latestMigration: latest.rows[0]!.name,
      },
    };
    const agentHomeTree =
      remoteAgentHome && !handoverPending && !options.copied
        ? await options.agentHomeTree!(settings!.agentHome, reading.signal)
        : undefined;
    reading.signal.throwIfAborted();
    const dumpPath = join(work, "database.dump");
    // From before the snapshot until the last tree is read, no file a row in it refers to goes.
    releaseDeletions = archivedTreeDeletions.hold();
    const looks = options.copied ? ((await options.databaseLooks?.()) ?? null) : null;
    if (looks === null)
      await dumpDatabase({
        binDirectory,
        connection: postgresConnection(config.databaseUrl),
        output: createWriteStream(dumpPath, { flags: "wx", mode: 0o600 }),
        signal: reading.signal,
      });
    const spool = join(work, "spool");
    await mkdir(spool, { mode: 0o700 });
    // The snapshot must agree on where Agent home was: a handover that finished meanwhile moved it.
    if (remoteAgentHome && (await agentHomeHandoverPending(database)) !== handoverPending)
      throw new OpensteerError({
        code: "conflict",
        retryable: true,
        message: "Agent home moved to your Linux computer while it was being copied; copy again",
      });
    const directories = {
      ...treeDirectories(config, agentHome),
      ...(handoverPending ? { "agent-home": agentHomeHandoverDirectory(dataDirectory) } : {}),
    };
    // Read after the snapshot: an interface's files are in place before its row is written.
    const interfaces = await readdir(directories["host/ui-builds"]).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    const manifest: ArchiveManifest = {
      ...described,
      ...(looks === null ? {} : { database: { ...described.database, looks } }),
      ...(options.copied ? { copied: true as const } : {}),
      trees: archiveTreeRoots.filter(
        (root) => !options.copied && (root !== "host/ui-builds" || interfaces.length > 0),
      ),
    };
    const trees = manifest.trees.map((root): ArchiveTreeSource | ArchiveTreeStream =>
      root === "agent-home" && agentHomeTree
        ? { root, tree: agentHomeTree }
        : { root, directory: directories[root] },
    );
    const report = await packArchive(
      {
        manifest,
        databaseDumpPath: dumpPath,
        trees,
        credentialKey,
        spoolDirectory: spool,
      },
      output,
    );
    return { manifest, report };
  } finally {
    output.off("close", abandoned);
    reading.abort(new Error("The export ended"));
    credentialKey.fill(0);
    releaseDeletions?.();
    await database.destroy();
    await rm(work, { recursive: true, force: true });
  }
}

export interface DeploymentAdoptOptions {
  readonly promoteRunnerId?: RunnerId;
  /** Where this computer's Agent home goes; the Host's configured one by default. */
  readonly agentHome?: string;
  /**
   * Where the credential key goes when the Host takes its key from the desktop app
   * (`OPENSTEER_CREDENTIAL_KEY_PATH=desktop`): the app keeps it, never the Host's data folder.
   */
  readonly credentialKeyOut?: string;
  /** Where the move's copies brought this Home's own files (`receiveHostCopy`), if they came first. */
  readonly arrived?: string;
  /** Where our own tables were made ready for a move (`prepareOwnTables`), if they were. */
  readonly tables?: string;
  /**
   * A folder this computer shares with whoever reads the archive's database for it (`serveDump`): the
   * dump lies there alone. Without one this program reads it itself.
   */
  readonly reading?: string;
  /**
   * Pending transfer completion for an account-managed move: stored durably so the target
   * Host completes the transfer at the Account before starting any work. Never logged.
   */
  readonly completion?: {
    readonly transferId: string;
    readonly completionToken: string;
    /** The claim's `fromEpoch`; the adopted Home takes the next epoch. */
    readonly fromEpoch: number;
  };
  readonly now?: () => Date;
}

export interface DeploymentAdoptResult {
  readonly manifest: ArchiveManifest;
  readonly adoption: DeploymentAdoptionReport;
}

async function assertEmptyDirectory(path: string): Promise<void> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory()) throw notOurs(path);
  const [first] = await readdir(path);
  if (first !== undefined) throw notOurs(join(path, first));
}

async function assertAbsent(path: string): Promise<void> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (stat)
    throw new OpensteerError({
      code: "conflict",
      message: `${path} exists; move it aside first`,
    });
}

/**
 * Each tree waits inside its own folder until the whole archive is proved: on the same filesystem,
 * and needing nothing of the folder's parent. The folder itself is never replaced, only filled,
 * since it may be a mount point (a Cloud Computer's Agent home is a volume).
 */
function stagingDirectory(target: string, archiveId: string): string {
  return join(target, `.adopting-${archiveId}`);
}

/** Where an adoption keeps its database dump until the whole archive is proved. */
function adoptionWorkDirectory(dataDirectory: string, archiveId: string): string {
  return join(dataDirectory, `.adoption-${archiveId}`);
}

/**
 * Completes a Deployment transfer onto this computer before its Host first starts: restores the
 * archive into this computer's empty database and empty folders, migrates it, and rebinds the
 * Deployment to this computer's Host instance, origin and shape. It only writes where nothing
 * was. If it fails or is interrupted, no Host starts on what it left, and running it again with
 * the same archive discards what it left and starts over; another archive is refused until then.
 *
 * Where the trust comes from: a sealed archive opens only with the data key the Opensteer account
 * service made for it and hands to this computer, so its contents were written by a Home that
 * held that key. Everything is staged while the archive is read, and nothing reaches the
 * database, the trees or the key file until the archive authenticated to its end. A plain
 * archive proves nothing; adopting one is an operator's own word, said by naming it unauthenticated.
 *
 * Files are placed as files, and the database's rows go into tables made here (`own-tables.ts`).
 */
export async function adoptDeployment(
  config: HostConfig,
  archive: ArchiveInput,
  options: DeploymentAdoptOptions,
): Promise<DeploymentAdoptResult> {
  const binDirectory = postgresTools(config);
  const dataDirectory = resolve(config.dataDirectory);
  // A Home whose Agent home is on its own Linux computer keeps the archive's Agent home aside
  // until that computer takes it over (`AgentHomeHandover`); it never has an Agent home here.
  if (config.managedHome?.personalLinux && options.agentHome !== undefined)
    throw new Error("A managed transfer must hand Agent home to the personal computer");
  const agentHome = config.managedHome?.personalLinux
    ? agentHomeHandoverDirectory(dataDirectory)
    : (options.agentHome ?? config.personal?.agentHome);
  if (!agentHome || !config.personal) throw new Error("A Personal Home needs an Agent home");
  const environmentId = config.personal.environmentId;
  const directories = treeDirectories(config, await agentHomePlace(agentHome));
  const keyFromDesktop = config.credentialKeyPath === personalCredentialKeySource;
  const keyPath = keyFromDesktop
    ? options.credentialKeyOut
    : resolve(config.credentialKeyPath ?? join(dataDirectory, "keys", "credential-v1.key"));
  if (!keyPath)
    throw new Error("This Host takes its credential key from the app: name --credential-key-out");
  const hostInstance = await loadOrCreateHostInstance(
    dataDirectory,
    config.deploymentIdentity?.hostInstanceId,
  );
  const database = openDatabase(config);
  // What goes if the adoption does not finish: only this adoption's own private staging folders
  // and work files (never the placement journal, and never recursively outside staging). Any
  // ancestor folders we created for staging are removed only if still empty (rmdir bottom-up).
  let cleanup:
    | {
        work: string;
        treeStaging: string[];
        createdAncestors: { readonly leaf: string; readonly firstCreated: string }[];
      }
    | undefined;
  let authority: DeploymentAuthorityLease | undefined;
  /** Our own tables, ready or being made while the archive is read. */
  let ready: ReturnType<typeof preparedTables> | undefined;
  let door: DumpDoor | undefined;
  const dumpIn = (work: string) =>
    options.reading ? join(options.reading, readingDump) : join(work, "database.dump");
  try {
    if (options.reading) door = await DumpDoor.open(options.reading);
    // The lock a Host takes to start, held on its own connection from the first check until the
    // adoption completes: no Host migrates or starts this database while it is being adopted.
    authority = await acquireDeploymentAuthorityLease(database);
    const nothingHere = async () => {
      for (const directory of Object.values(directories)) await assertEmptyDirectory(directory);
      await assertAbsent(keyPath);
    };
    // An unfinished adoption is resumed or refused once the archive names itself.
    if (!(await deploymentAdoptionUnfinished(database))) {
      if (!(await databaseIsEmpty(database)))
        throw new OpensteerError({
          code: "conflict",
          message: "This computer's database is not empty; move its contents aside first",
        });
      await nothingHere();
    }
    await assertCredentialKeyFolder(keyPath);
    const known = new Set(await homeMigrationNames());
    const localMajor = await serverMajor(database);
    let arrived: ArrivedHostCopy | undefined;
    const { manifest, credentialKey, directoryModes } = await unpackArchive(
      archive,
      async (manifest) => {
        if (!known.has(manifest.database.latestMigration))
          throw new DeploymentArchiveNeedsUpdateError(
            `Its database was updated by a newer Opensteer (${manifest.database.latestMigration}).`,
          );
        if (manifest.database.postgresMajor > localMajor)
          throw new DeploymentArchiveNeedsUpdateError(
            `It was made with PostgreSQL ${manifest.database.postgresMajor}; this computer has ${localMajor}.`,
          );
        // A move hands over a Home that was sealed and stopped first.
        if (!manifest.quiesced)
          throw new OpensteerError({
            code: "conflict",
            message:
              "This copy was made while Opensteer was running, so it can't be used to move Opensteer",
          });
        // An archive says nothing of custom interfaces when there are none, or when it is from
        // before archives carried them. Then this computer's folder starts empty.
        const missing = archiveTreeRoots.filter(
          (root) => root !== "host/ui-builds" && !manifest.trees.includes(root) && !manifest.copied,
        );
        if (missing.length > 0)
          throw new OpensteerError({
            code: "conflict",
            message: `This archive does not carry ${missing.join(", ")}, so it cannot be adopted`,
          });
        if (
          config.deploymentIdentity &&
          config.deploymentIdentity.deploymentId !== manifest.deploymentId
        )
          throw new OpensteerError({
            code: "conflict",
            message: "This computer is set up for a different Opensteer than this archive",
          });
        if (manifest.copied) arrived = await arrivedHostCopy(options.arrived, manifest.archiveId);
        const work = adoptionWorkDirectory(dataDirectory, manifest.archiveId);
        // Agent home of a move whose copies came first is with the main computer's Runner, which puts
        // it in place once the Home runs (`AgentHomeHandover`): nothing of it here.
        const trees = Object.fromEntries(
          archiveTreeRoots.map((root) => [
            root,
            arrived && root === "agent-home"
              ? join(work, "no-agent-home")
              : stagingDirectory(directories[root], manifest.archiveId),
          ]),
        ) as Record<ArchiveTreeRoot, string>;
        const own: NonNullable<typeof cleanup> = { work, treeStaging: [], createdAncestors: [] };
        if (!(await deploymentAdoptionUnfinished(database))) {
          await nothingHere();
          // A fresh attempt makes its own work folder, before the database names it as started:
          // whatever is already there (another attempt's dump or journal, anyone's files) is never
          // read as this attempt's nor deleted, here or by a resumed attempt later.
          try {
            await mkdir(work, { mode: 0o700 });
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") throw notOurs(work);
            throw error;
          }
          cleanup = own;
        }
        const state = await beginDeploymentAdoption(database, manifest.archiveId);
        if (state === "resumed") {
          // Clear only our own leftover private staging; placed files stay verified in place so
          // adoption never deletes recursively outside staging.
          await clearPrivateStaging(work, Object.values(trees));
          const placed = await readPlaced(work);
          for (const root of archiveTreeRoots)
            await verifyTargetTree(directories[root], manifest.archiveId, placed);
          await verifyTargetKey(keyPath, placed);
          cleanup = own;
          await mkdir(work, { recursive: true, mode: 0o700 });
        }
        // Most Homes that move are of this same version: their tables are made meanwhile.
        ready = (async () => {
          const made =
            options.tables && (await preparedTables(options.tables).catch(() => undefined));
          if (made) return made;
          return manifest.database.latestMigration === [...known].at(-1)
            ? makeNewestTables({ binDirectory, databaseUrl: config.databaseUrl }, work)
            : undefined;
        })();
        ready.catch(() => undefined);
        for (const root of arrived ? archiveCopyRoots.host : archiveTreeRoots) {
          const made = await mkdir(directories[root], { recursive: true, mode: 0o700 });
          if (made) own.createdAncestors.push({ leaf: directories[root], firstCreated: made });
          own.treeStaging.push(trees[root]);
          if (arrived) await arrived.copyTree(root, trees[root]);
          else if (!manifest.trees.includes(root)) await mkdir(trees[root], { mode: 0o700 });
        }
        return { databaseDumpPath: dumpIn(work), trees };
      },
      // Keep staging roots and nested directories writable while moving children out; archived
      // modes are applied deepest-first to the destination once adoption completes.
      { applyDirectoryModes: false },
    );
    // The whole archive is proved: verify every target folder and key against our placement
    // journal and the authenticated staging trees before touching the database or placing anything.
    const work = adoptionWorkDirectory(dataDirectory, manifest.archiveId);
    const placed = await readPlaced(work);
    const verifiedTrees = new Map<ArchiveTreeRoot, VerifiedTree>();
    const roots = arrived ? archiveCopyRoots.host : archiveTreeRoots;
    for (const root of roots) {
      const target = directories[root];
      const staging = stagingDirectory(target, manifest.archiveId);
      verifiedTrees.set(root, await verifyTargetTree(target, manifest.archiveId, placed, staging));
    }
    const keyAlreadyPlaced = await verifyTargetKey(keyPath, placed, keyFileDigest(credentialKey));
    const compressions = await sql<{ lz4: boolean }>`
      select 'lz4' = any(enumvals) as lz4 from pg_settings where name = 'default_toast_compression'
    `.execute(database);
    const dump = dumpIn(work);
    const restore = {
      binDirectory,
      databaseUrl: config.databaseUrl,
      dump,
      folder: work,
      ...(ready ? { ready } : {}),
      ...(door ? { read: door.read } : {}),
      ...(manifest.database.latestMigration === [...known].at(-1)
        ? {
            startOver: async () => {
              await beginDeploymentAdoption(database, manifest.archiveId);
            },
          }
        : {}),
      // The Host builds it once it runs. A migration still to come may expect it.
      withoutIndexes:
        manifest.database.latestMigration === [...known].at(-1)
          ? [messageSearchIndexName, wordSearchIndexName]
          : [],
      lz4: compressions.rows[0]?.lz4 === true,
    };
    const { looks } = manifest.database;
    let restored: RestoredDatabase | undefined;
    const takeIn = async () => (restored = await restoreArchivedDatabase(restore));
    try {
      if (looks === undefined) await takeIn();
      else {
        if (!arrived || !("sealed" in archive))
          throw new Error("Only a move's sealed archive opens the database that came before it");
        const { archiveId, deploymentId } = manifest;
        await restoreDatabaseAhead(
          {
            folder: arrived.database,
            sent: looks,
            archive: { archiveId, deploymentId, dataKey: archive.dataKey.toString("base64") },
          },
          dump,
          work,
          takeIn,
          config.databaseUrl,
        );
      }
      await restored?.finish();
      await restored?.check();
    } catch (error) {
      // Nothing half taken in stays: only the mark that this archive's adoption didn't finish.
      await beginDeploymentAdoption(database, manifest.archiveId).catch(() => undefined);
      throw error;
    }
    await rm(dump);
    for (const root of roots) {
      const target = directories[root];
      const staging = stagingDirectory(target, manifest.archiveId);
      await placeTree(work, target, staging, verifiedTrees.get(root)!);
      await rm(staging, { recursive: true, force: true });
      await syncDirectory(target);
    }
    if (!keyAlreadyPlaced) {
      await recordPlaced(work, [
        { kind: "key", file: keyPath, sha256: keyFileDigest(credentialKey) },
      ]);
      try {
        await writeCredentialKey(keyPath, credentialKey);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw notOurs(keyPath);
        throw error;
      }
    }
    await migrateToLatest(database, homeMigrations);
    await new CredentialService({
      key: credentialKey,
      store: new OpensteerStore(database),
    }).assertOpensExistingSecrets();
    // The keys every Host here will verify with: the restored predecessors' and the source's
    // own, each an Ed25519 public key, each once, within the bound, or the adoption stops here.
    const restoredKeys = await deploymentPredecessorVerificationKeys(database);
    const restoredSpkis = new Set(restoredKeys.map((key) => key.spki));
    const verificationKeys = verificationKeySet([
      ...restoredKeys,
      ...manifest.source.verificationKeys,
    ]).filter((key) => !restoredSpkis.has(key.spki));
    // Written before the adoption counts as done: the Home then knows its Agent home came by itself.
    if (manifest.copied) await recordAgentHomeArrival(dataDirectory, manifest.archiveId);
    const origin = config.canonicalOrigin.origin;
    // Links name Opensteer's stable address when it has one, which the move does not change.
    const route = await database
      .selectFrom("personalRemoteAccess")
      .select("routeOrigin")
      .where("singletonKey", "=", "personal")
      .where("mode", "!=", "off")
      .executeTakeFirst();
    const linkOrigin = route?.routeOrigin ?? origin;
    const adoption = await completeDeploymentAdoption(
      database,
      {
        deploymentId: manifest.deploymentId,
        source: {
          hostInstanceId: manifest.source.hostInstanceId,
          epoch: manifest.source.epoch,
          verificationKeys,
        },
        target: {
          hostInstanceId: hostInstance.hostInstanceId,
          canonicalOrigin: origin,
          deploymentShape: config.deploymentShape,
          environmentId,
        },
        ...(options.promoteRunnerId ? { promoteRunnerId: options.promoteRunnerId } : {}),
        linuxMain: config.managedHome?.personalLinux === true,
        ...(options.completion ? { completion: options.completion } : {}),
        links: { threadUrl: (threadId) => `${linkOrigin}/tasks/${threadId}` },
      },
      options.now?.() ?? new Date(),
    );
    // Apply archived directory modes deepest-first (nested directories first, then tree roots) now
    // that all files are placed and no retry will need to stage inside these folders.
    for (const entry of [...directoryModes, ...(arrived?.directoryModes ?? [])]) {
      await setPrivateDirectoryMode(join(directories[entry.root], ...entry.segments), entry.mode);
    }
    cleanup = undefined;
    // Only what this code writes there, by name; the folder goes only once it is empty.
    await clearPrivateStaging(work, []);
    await rm(join(work, journalName), { force: true });
    await rmdir(work).catch(() => undefined);
    return { manifest, adoption };
  } finally {
    await door?.close();
    if (options.reading) await rm(join(options.reading, readingDump), { force: true });
    // It writes beside what is cleared here.
    await ready?.catch(() => undefined);
    if (cleanup) {
      // Recursive deletion is strictly confined to our own private `.adopting-<archiveId>` staging
      // directories. Any created ancestor directories are removed only when empty via rmdir, and
      // `work` is removed only when empty so a placement journal survives for the next retry.
      await clearPrivateStaging(cleanup.work, cleanup.treeStaging);
      await rmdir(cleanup.work).catch(() => undefined);
      for (const { leaf, firstCreated } of cleanup.createdAncestors) {
        await removeEmptyAncestors(leaf, firstCreated);
      }
    }
    await authority?.close().catch(() => undefined);
    await database.destroy();
  }
}

const journalName = "placed.json";

/**
 * What an adoption put on this computer, journaled before it is placed, a line for each: every directory created,
 * every regular file by its device, inode and SHA-256 content digest, every link by where it
 * points, and the credential key file by its digest. A retry verifies already-placed entries
 * against this journal and continues idempotently without deleting anything outside private
 * staging.
 */
const PlacedEntrySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("dir"),
    tree: z.string().min(1),
    path: z.string().min(1),
  }),
  z.object({
    kind: z.literal("file"),
    tree: z.string().min(1),
    path: z.string().min(1),
    dev: z.string(),
    ino: z.string(),
    sha256: z.string(),
  }),
  z.object({
    kind: z.literal("link"),
    tree: z.string().min(1),
    path: z.string().min(1),
    target: z.string().min(1),
  }),
  z.object({
    kind: z.literal("key"),
    file: z.string().min(1),
    sha256: z.string(),
  }),
]);
type PlacedEntry = z.infer<typeof PlacedEntrySchema>;

interface PlacedIndex {
  readonly dirs: ReadonlySet<string>;
  /** What each file is (`fileIs`). */
  readonly files: ReadonlyMap<string, string>;
  readonly links: ReadonlyMap<string, string>;
  readonly keys: ReadonlyMap<string, Extract<PlacedEntry, { kind: "key" }>>;
}

interface VerifiedTree {
  readonly dirs: ReadonlySet<string>;
  /** Regular files and links. */
  readonly files: ReadonlySet<string>;
}

/** One file and no other, in few letters: there may be a million of them. */
const fileIs = (file: { readonly dev: string; readonly ino: string; readonly sha256: string }) =>
  `${file.dev} ${file.ino} ${file.sha256}`;

async function fileIdentityAndDigest(
  path: string,
): Promise<{ readonly dev: string; readonly ino: string; readonly sha256: string } | null> {
  const handle = await open(path, fsConstants.O_RDONLY | noFollowFlag()).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ELOOP" || error.code === "EISDIR") return null;
      throw error;
    },
  );
  if (!handle) return null;
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) return null;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream("", { fd: handle.fd, autoClose: false, start: 0 })) {
      hash.update(chunk as Buffer);
    }
    return { dev: String(stat.dev), ino: String(stat.ino), sha256: hash.digest("hex") };
  } finally {
    await handle.close();
  }
}

function keyFileDigest(key: Buffer): string {
  return createHash("sha256").update(credentialKeyFileText(key)).digest("hex");
}

function credentialKeyFileText(key: Buffer): string {
  return `${key.toString("base64url")}\n`;
}

/** The sentence a person reads when something of theirs is where Opensteer is being set up. */
function notOurs(path: string): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: `Opensteer didn't put ${path} there. Move it to another folder, then try again.`,
  });
}

/** Places a regular file without ever replacing an existing entry at `destination`. */
export async function placeFileNoReplace(source: string, destination: string): Promise<void> {
  try {
    await link(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw notOurs(destination);
    throw error;
  }
  await unlink(source);
}

/** Makes a link anew where its staged one goes, without ever replacing an entry already there. */
async function placeLinkNoReplace(
  source: string,
  destination: string,
  target: string,
  tree: string,
): Promise<void> {
  try {
    await makeLink(target, destination, tree);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw notOurs(destination);
    throw error;
  }
  await unlink(source);
}

/** Creates a directory without ever replacing an existing entry at `destination`. */
async function createDirectoryNoReplace(destination: string): Promise<void> {
  try {
    await mkdir(destination, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw notOurs(destination);
    throw error;
  }
}

/** Removes only private staging directories and scratch files inside `work`. */
async function clearPrivateStaging(work: string, treeStaging: readonly string[]): Promise<void> {
  for (const staging of treeStaging) {
    await rm(staging, { recursive: true, force: true });
  }
  await rm(join(work, "database.dump"), { force: true });
  await rm(join(work, "database.dump.list"), { force: true });
  await rm(join(work, ownTablesFile), { force: true });
  await rm(join(work, `${journalName}.next`), { force: true });
}

/** Removes empty directories walking up from `leaf` through `firstCreated`, never deleting files. */
async function removeEmptyAncestors(leaf: string, firstCreated: string): Promise<void> {
  let current = resolve(leaf);
  const stop = resolve(firstCreated);
  for (;;) {
    try {
      await rmdir(current);
    } catch {
      return;
    }
    if (current === stop) return;
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/**
 * Verifies every existing entry anywhere under `target` (ignoring our private `.adopting-*`
 * staging folder) against what this adoption journaled—and, once unpacked, against `staging`.
 * Any unjournaled, replaced, edited, or unexpected entry stops adoption immediately without
 * deleting anything.
 */
async function verifyTargetTree(
  target: string,
  archiveId: string,
  placed: PlacedIndex,
  staging?: string,
): Promise<VerifiedTree> {
  const dirs = new Set<string>();
  const files = new Set<string>();
  const rootStat = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!rootStat) return { dirs, files };
  if (!rootStat.isDirectory()) throw notOurs(target);
  const stagingName = basename(stagingDirectory(target, archiveId));
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const name of await readdir(directory)) {
      if (prefix === "" && name === stagingName) continue;
      const relPath = prefix === "" ? name : `${prefix}/${name}`;
      const fullPath = join(directory, name);
      const entryStat = await lstat(fullPath, { bigint: true });
      if (entryStat.isDirectory()) {
        if (!placed.dirs.has(`${target}\0${relPath}`)) throw notOurs(fullPath);
        if (staging) {
          const stagedStat = await lstat(join(staging, ...relPath.split("/"))).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            },
          );
          if (!stagedStat?.isDirectory()) throw notOurs(fullPath);
        }
        dirs.add(relPath);
        await walk(fullPath, relPath);
        continue;
      }
      if (entryStat.isFile()) {
        const recorded = placed.files.get(`${target}\0${relPath}`);
        if (!recorded) throw notOurs(fullPath);
        const actual = await fileIdentityAndDigest(fullPath);
        if (!actual || fileIs(actual) !== recorded) throw notOurs(fullPath);
        if (staging) {
          const stagedStat = await lstat(join(staging, ...relPath.split("/"))).catch(
            (error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return null;
              throw error;
            },
          );
          if (!stagedStat?.isFile()) throw notOurs(fullPath);
        }
        files.add(relPath);
        continue;
      }
      if (entryStat.isSymbolicLink()) {
        const points = placed.links.get(`${target}\0${relPath}`);
        if (points === undefined || (await readlink(fullPath)) !== points) throw notOurs(fullPath);
        if (staging && (await linkTarget(join(staging, ...relPath.split("/")))) !== points)
          throw notOurs(fullPath);
        files.add(relPath);
        continue;
      }
      throw notOurs(fullPath);
    }
  };
  await walk(target, "");
  return { dirs, files };
}

/** Where the link at `path` points; null when there is none. */
async function linkTarget(path: string): Promise<string | null> {
  return readlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "EINVAL") return null;
    throw error;
  });
}

/** Verifies an existing credential key file matches what this adoption journaled. */
async function verifyTargetKey(
  keyPath: string,
  placed: PlacedIndex,
  expectedSha256?: string,
): Promise<boolean> {
  const present = await lstat(keyPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!present) return false;
  if (!present.isFile()) throw notOurs(keyPath);
  const recorded = placed.keys.get(keyPath);
  if (!recorded) throw notOurs(keyPath);
  if (expectedSha256 !== undefined && recorded.sha256 !== expectedSha256) throw notOurs(keyPath);
  const actual = await fileIdentityAndDigest(keyPath);
  if (!actual || actual.sha256 !== recorded.sha256) throw notOurs(keyPath);
  return true;
}

/**
 * Places every directory, file and link from `staging` into `target` without ever replacing an
 * existing entry. Entries already verified at `target` from an interrupted attempt of this archive are kept
 * untouched and their staged duplicates are unlinked.
 */
async function placeTree(
  work: string,
  target: string,
  staging: string,
  verified: VerifiedTree,
): Promise<void> {
  const room = new RoomLeft();
  const at = (tree: string, path: string) => join(tree, ...path.split("/"));
  /** Folders whose entries have to be on disk before this counts as done. */
  const touched = new Set<string>();
  let next: PlacedEntry[] = [];
  /** Writes down what comes next, and then puts it there. */
  const placeNext = async () => {
    const entries = next;
    next = [];
    if (entries.length === 0) return;
    await recordPlaced(work, entries, room);
    for (const entry of entries) {
      if (entry.kind === "key") continue;
      const destination = at(target, entry.path);
      if (entry.kind === "dir") {
        await createDirectoryNoReplace(destination);
        continue;
      }
      const source = at(staging, entry.path);
      if (entry.kind === "file") await placeFileNoReplace(source, destination);
      else await placeLinkNoReplace(source, destination, entry.target, target);
      touched.add(dirname(destination));
    }
  };
  const links: PlacedEntry[] = [];
  // A folder before what is in it, a few thousand entries at a time: there may be a million files.
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const name of await readdir(directory)) {
      const path = prefix === "" ? name : `${prefix}/${name}`;
      const source = join(directory, name);
      const entryStat = await lstat(source);
      if (entryStat.isDirectory()) {
        if (!verified.dirs.has(path)) next.push({ kind: "dir", tree: target, path });
        if (next.length >= placedAtOnce) await placeNext();
        await walk(source, path);
        continue;
      }
      if (verified.files.has(path)) {
        await unlink(source);
        continue;
      }
      if (entryStat.isSymbolicLink())
        links.push({ kind: "link", tree: target, path, target: await readlink(source) });
      else {
        const info = await fileIdentityAndDigest(source);
        if (!info) throw new Error(`Staged entry ${source} is not a regular file`);
        next.push({ kind: "file", tree: target, path, ...info });
      }
      if (next.length >= placedAtOnce) await placeNext();
    }
  };
  await walk(staging, "");
  await placeNext();
  // Links last: nothing here is ever placed through one.
  next = links;
  await placeNext();
  for (const directory of touched) await syncDirectory(directory);
}
const placedAtOnce = 5_000;

/** Adds entries to the journal before this adoption puts them anywhere, so a retry verifies them. */
async function recordPlaced(
  work: string,
  entries: readonly PlacedEntry[],
  room = new RoomLeft(),
): Promise<void> {
  await appendLines(join(work, journalName), jsonOf(entries), (bytes) => room.take(bytes, work));
}

function* jsonOf(entries: Iterable<PlacedEntry>): Generator<string> {
  for (const entry of entries) yield JSON.stringify(entry);
}

/** Of an entry that is there twice the last one counts: what a try that broke off didn't place. */
async function readPlaced(work: string): Promise<PlacedIndex> {
  const dirs = new Set<string>();
  const files = new Map<string, string>();
  const links = new Map<string, string>();
  const keys = new Map<string, Extract<PlacedEntry, { kind: "key" }>>();
  for await (const { line } of linesIn(join(work, journalName))) {
    if (line === "") continue;
    let read: unknown;
    try {
      read = JSON.parse(line);
    } catch {
      // A power cut left half a line. Nothing of what it was written with had been placed.
      continue;
    }
    // An earlier version wrote all of them as one list.
    for (const entry of z.array(PlacedEntrySchema).parse(Array.isArray(read) ? read : [read]))
      if (entry.kind === "dir") dirs.add(`${entry.tree}\0${entry.path}`);
      else if (entry.kind === "file") files.set(`${entry.tree}\0${entry.path}`, fileIs(entry));
      else if (entry.kind === "link") links.set(`${entry.tree}\0${entry.path}`, entry.target);
      else keys.set(entry.file, entry);
  }
  return { dirs, files, links, keys };
}

/**
 * The folder the credential key goes in: one that does not exist yet is made private; an existing
 * one is never changed, and one that other users can write is refused.
 */
export async function assertCredentialKeyFolder(keyPath: string): Promise<void> {
  const folder = dirname(keyPath);
  const stat = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return;
  if (!stat.isDirectory())
    throw new OpensteerError({ code: "conflict", message: `${folder} is not a folder` });
  if (process.platform !== "win32" && (stat.mode & 0o022) !== 0)
    throw new OpensteerError({
      code: "conflict",
      message: `Other users can write in ${folder}; put the credential key in a private folder`,
    });
}

export async function writeCredentialKey(keyPath: string, key: Buffer): Promise<void> {
  await assertCredentialKeyFolder(keyPath);
  await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
  const handle = await open(
    keyPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
    0o600,
  );
  try {
    await handle.writeFile(credentialKeyFileText(key));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(dirname(keyPath));
}
