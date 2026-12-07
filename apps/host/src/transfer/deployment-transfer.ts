import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Writable } from "node:stream";
import { sql } from "kysely";
import type { HostConfig } from "@opensteer/config";
import { OpensteerError, type RunnerId } from "@opensteer/core";
import {
  archiveTreeRoots,
  dumpDatabase,
  packArchive,
  postgresConnection,
  restoreDatabase,
  unpackArchive,
  verificationKeySet,
  type ArchiveId,
  type ArchiveInput,
  type ArchiveManifest,
  type ArchiveTreeRoot,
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
  migrateToLatest,
  migrationProvider,
  OpensteerStore,
  type DatabaseSchema,
  type DeploymentAdoptionReport,
  type DeploymentAuthorityLease,
} from "@opensteer/database";
import { personalCredentialKeySource } from "@opensteer/shared/processSecrets";
import { noFollowFlag, syncDirectory } from "@opensteer/shared/privateFiles";
import type { Kysely } from "kysely";
import { CredentialService, loadCredentialKey } from "../identity/credential-service.js";
import { loadOrCreateHostInstance } from "../identity/host-instance.js";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";
import { archivedTreeDirectories } from "./archived-trees.js";

/**
 * The archive needs a newer Opensteer than this one: its database was migrated further, or made
 * by a newer PostgreSQL. What the person reads: "Update Opensteer on this computer".
 */
export class DeploymentArchiveNeedsUpdateError extends OpensteerError {
  constructor(detail: string) {
    super({
      code: "conflict",
      reason: "update-required",
      message: `Update Opensteer on this computer. ${detail}`,
    });
  }
}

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
  return createDatabase({
    applicationName: "opensteer-deployment-transfer",
    connectionString: config.databaseUrl,
    // One more than the work needs: adoption keeps the authority lock on its own connection.
    maxConnections: 3,
  });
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
    readonly hostVersion?: string;
    /** The archive's id, when the caller seals it and so names it first; a new one otherwise. */
    readonly archiveId?: ArchiveId;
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
  const credentialKey = await loadCredentialKey({
    dataDirectory,
    ...(config.credentialKeyPath ? { keyPath: config.credentialKeyPath } : {}),
  });
  const work = await mkdtemp(join(tmpdir(), "opensteer-export-"));
  const database = openDatabase(config);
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
    const manifest: ArchiveManifest = {
      format: 1,
      deploymentId: deployment.id,
      archiveId: options.archiveId ?? `arc_${randomUUID()}`,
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
      trees: [...archiveTreeRoots],
      database: {
        postgresMajor: await serverMajor(database),
        latestMigration: latest.rows[0]!.name,
      },
    };
    const dumpPath = join(work, "database.dump");
    await dumpDatabase({
      binDirectory,
      connection: postgresConnection(config.databaseUrl),
      outputPath: dumpPath,
    });
    const spool = join(work, "spool");
    await mkdir(spool, { mode: 0o700 });
    const directories = treeDirectories(config, agentHome);
    const report = await packArchive(
      {
        manifest,
        databaseDumpPath: dumpPath,
        trees: archiveTreeRoots.map((root) => ({ root, directory: directories[root] })),
        credentialKey,
        spoolDirectory: spool,
      },
      output,
    );
    return { manifest, report };
  } finally {
    await database.destroy();
    await rm(work, { recursive: true, force: true });
  }
}

export interface DeploymentAdoptOptions {
  readonly kind: "change" | "restore";
  readonly promoteRunnerId?: RunnerId;
  /** Where this computer's Agent home goes; the Host's configured one by default. */
  readonly agentHome?: string;
  /**
   * Where the credential key goes when the Host takes its key from the desktop app
   * (`OPENSTEER_CREDENTIAL_KEY_PATH=desktop`): the app keeps it, never the Host's data folder.
   */
  readonly credentialKeyOut?: string;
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
  if (!stat.isDirectory() || (await readdir(path)).length > 0)
    throw new OpensteerError({
      code: "conflict",
      message: `${path} is not empty; move its contents aside first`,
    });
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

/** Each tree waits beside its place until the whole archive is proved, on the same filesystem. */
function stagingDirectory(target: string, archiveId: string): string {
  return join(dirname(target), `.${basename(target)}.adopting-${archiveId}`);
}

/** Where an adoption keeps its database dump until the whole archive is proved. */
function adoptionWorkDirectory(dataDirectory: string, archiveId: string): string {
  return join(dataDirectory, `.adoption-${archiveId}`);
}

/**
 * Completes a Deployment transfer onto this computer before its Host first starts: restores the
 * archive into this computer's empty database and empty folders, migrates it, and rebinds the
 * Deployment to this computer's Host instance, origin and shape. It only writes where nothing
 * was; if it fails or is interrupted, those places can be wiped and the adoption run again, and
 * no Host starts on what it left.
 *
 * Where the trust comes from: a sealed archive opens only with the data key the Opensteer account
 * service made for it and hands to this computer, so its contents were written by a Home that
 * held that key. Everything is staged while the archive is read, and nothing reaches
 * `pg_restore`, the trees or the key file until the archive authenticated to its end. A plain
 * archive proves nothing; adopting one is an operator's own word, said by naming it unauthenticated.
 */
export async function adoptDeployment(
  config: HostConfig,
  archive: ArchiveInput,
  options: DeploymentAdoptOptions,
): Promise<DeploymentAdoptResult> {
  const binDirectory = postgresTools(config);
  const dataDirectory = resolve(config.dataDirectory);
  const agentHome = options.agentHome ?? config.personal?.agentHome;
  if (!agentHome || !config.personal) throw new Error("A Personal Home needs an Agent home");
  const environmentId = config.personal.environmentId;
  const directories = treeDirectories(config, agentHome);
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
  let staged: { readonly work: string; readonly trees: readonly string[] } | undefined;
  let authority: DeploymentAuthorityLease | undefined;
  try {
    // The lock a Host takes to start, held on its own connection from the first check until the
    // adoption completes: no Host migrates or starts this database while it is being adopted.
    authority = await acquireDeploymentAuthorityLease(database);
    if (!(await databaseIsEmpty(database)))
      throw new OpensteerError({
        code: "conflict",
        message: "This computer's database is not empty; move its contents aside first",
      });
    for (const directory of Object.values(directories)) await assertEmptyDirectory(directory);
    await assertAbsent(keyPath);
    await assertCredentialKeyFolder(keyPath);
    const known = new Set(Object.keys(await migrationProvider().getMigrations()));
    const localMajor = await serverMajor(database);
    const { manifest, credentialKey } = await unpackArchive(archive, async (manifest) => {
      if (!known.has(manifest.database.latestMigration))
        throw new DeploymentArchiveNeedsUpdateError(
          `Its database was updated by a newer Opensteer (${manifest.database.latestMigration}).`,
        );
      if (manifest.database.postgresMajor > localMajor)
        throw new DeploymentArchiveNeedsUpdateError(
          `It was made with PostgreSQL ${manifest.database.postgresMajor}; this computer has ${localMajor}.`,
        );
      // A move hands over a Home that was sealed and stopped first; a live backup is a restore.
      if (options.kind === "change" && !manifest.quiesced)
        throw new OpensteerError({
          code: "conflict",
          message:
            "This archive was made while Opensteer was running, so it can only be restored, not adopted as a move",
        });
      const missing = archiveTreeRoots.filter((root) => !manifest.trees.includes(root));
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
          message: "This computer is set up for another Opensteer than the archive's",
        });
      await beginDeploymentAdoption(database, manifest.archiveId);
      const work = adoptionWorkDirectory(dataDirectory, manifest.archiveId);
      const trees = Object.fromEntries(
        archiveTreeRoots.map((root) => [
          root,
          stagingDirectory(directories[root], manifest.archiveId),
        ]),
      ) as Record<ArchiveTreeRoot, string>;
      staged = { work, trees: Object.values(trees) };
      await mkdir(work, { mode: 0o700 });
      for (const staging of Object.values(trees))
        await mkdir(dirname(staging), { recursive: true, mode: 0o700 });
      return { databaseDumpPath: join(work, "database.dump"), trees };
    });
    // The whole archive is proved: only now does any of it go where it is used.
    const work = adoptionWorkDirectory(dataDirectory, manifest.archiveId);
    await restoreDatabase({
      binDirectory,
      connection: postgresConnection(config.databaseUrl),
      dump: join(work, "database.dump"),
    });
    for (const root of archiveTreeRoots) {
      const target = directories[root];
      // Only an empty folder can stand in the way: it was checked before the archive was read.
      await rmdir(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      await rename(stagingDirectory(target, manifest.archiveId), target);
      await syncDirectory(dirname(target));
    }
    await writeCredentialKey(keyPath, credentialKey);
    await rm(work, { recursive: true, force: true });
    staged = undefined;
    await migrateToLatest(database);
    await new CredentialService({
      key: credentialKey,
      store: new OpensteerStore(database),
    }).assertOpensExistingSecrets();
    // The keys every Host here will verify with: the restored predecessors' and the source's
    // own, each an Ed25519 public key, each once, within the bound, or the adoption stops here.
    const restoredKeys = await deploymentPredecessorVerificationKeys(database);
    const restored = new Set(restoredKeys.map((key) => key.spki));
    const verificationKeys = verificationKeySet([
      ...restoredKeys,
      ...manifest.source.verificationKeys,
    ]).filter((key) => !restored.has(key.spki));
    const origin = config.canonicalOrigin.origin;
    const adoption = await completeDeploymentAdoption(
      database,
      {
        deploymentId: manifest.deploymentId,
        archiveCreatedAt: new Date(manifest.createdAt),
        kind: options.kind,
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
        links: { threadUrl: (threadId) => `${origin}/tasks/${threadId}` },
      },
      options.now?.() ?? new Date(),
    );
    return { manifest, adoption };
  } finally {
    // Staging is this adoption's own and was never used: it goes whatever happened.
    if (staged)
      for (const path of [staged.work, ...staged.trees])
        await rm(path, { recursive: true, force: true });
    await authority?.close().catch(() => undefined);
    await database.destroy();
  }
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
    await handle.writeFile(`${key.toString("base64url")}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(dirname(keyPath));
}
