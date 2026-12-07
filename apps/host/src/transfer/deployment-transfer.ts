import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable, Writable } from "node:stream";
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
  type ArchiveManifest,
  type ArchiveTreeRoot,
  type ArchiveWriteReport,
} from "@opensteer/deployment-archive";
import {
  beginDeploymentAdoption,
  completeDeploymentAdoption,
  createDatabase,
  databaseIsEmpty,
  deploymentAdoptionUnfinished,
  findPersonalSettings,
  migrateToLatest,
  migrationProvider,
  type DatabaseSchema,
  type DeploymentAdoptionReport,
} from "@opensteer/database";
import { personalCredentialKeySource } from "@opensteer/shared/processSecrets";
import { noFollowFlag, setPrivateDirectoryMode } from "@opensteer/shared/privateFiles";
import type { Kysely } from "kysely";
import { loadOrCreateCredentialKey } from "../identity/credential-service.js";
import { loadOrCreateHostInstance } from "../identity/host-instance.js";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";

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

/** Where each of the brain's file trees is on this computer. */
function treeDirectories(
  config: HostConfig,
  agentHome: string,
): Readonly<Record<ArchiveTreeRoot, string>> {
  const data = resolve(config.dataDirectory);
  return {
    "host/plugins": join(data, "plugins"),
    "host/attachments": join(data, "attachments"),
    "host/apps": join(data, "apps"),
    "host/media-blobs": join(data, "media-blobs"),
    "host/output-images": join(data, "output-images"),
    "agent-home": resolve(agentHome),
  };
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
    maxConnections: 2,
  });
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
    readonly hostVersion?: string;
    /** The archive's id, when the caller named it to the Account before the export began. */
    readonly archiveId?: string;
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
  const credentialKey = await loadOrCreateCredentialKey({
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
    const latest = await sql<{
      name: string;
    }>`select max(name) as name from public.kysely_migration`.execute(database);
    const settings = await findPersonalSettings(database);
    const agentHome = options.agentHome ?? settings?.agentHome.path ?? config.personal?.agentHome;
    if (!agentHome) throw new Error("This Home has no Agent home to export");
    const manifest: ArchiveManifest = {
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
    const dumpPath = join(work, "database.dump");
    await dumpDatabase({
      binDirectory,
      connection: postgresConnection(config.databaseUrl),
      outputPath: dumpPath,
    });
    const spool = join(work, "spool");
    await mkdir(spool, { mode: 0o700 });
    const directories = treeDirectories(config, agentHome);
    const { stream, report } = packArchive({
      manifest,
      databaseDumpPath: dumpPath,
      trees: archiveTreeRoots.map((root) => ({ root, directory: directories[root] })),
      credentialKey,
      spoolDirectory: spool,
    });
    await pipeline(stream, output);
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
  /**
   * Pending transfer completion for an account-managed move/restore: stored durably so the target
   * Host completes the transfer at the Account before starting any work. Never logged.
   */
  readonly completion?: {
    readonly transferId: string;
    readonly completionToken: string;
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

/**
 * Completes a Deployment transfer onto this computer before its Host first starts: restores the
 * archive into this computer's empty database and empty folders, migrates it, and rebinds the
 * Deployment to this computer's Host instance, origin and shape. It only writes where nothing
 * was; if it fails or is interrupted, those places can be wiped and the adoption run again, and
 * no Host starts on what it left.
 */
export async function adoptDeployment(
  config: HostConfig,
  input: Readable,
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
  try {
    if (!(await databaseIsEmpty(database)))
      throw new OpensteerError({
        code: "conflict",
        message: "This computer's database is not empty; move its contents aside first",
      });
    for (const directory of Object.values(directories)) await assertEmptyDirectory(directory);
    await assertAbsent(keyPath);
    const known = new Set(Object.keys(await migrationProvider().getMigrations()));
    const localMajor = await serverMajor(database);
    const connection = postgresConnection(config.databaseUrl);
    const manifest = await unpackArchive(input, {
      onManifest: async (manifest) => {
        if (!known.has(manifest.database.latestMigration))
          throw new DeploymentArchiveNeedsUpdateError(
            `Its database was updated by a newer Opensteer (${manifest.database.latestMigration}).`,
          );
        if (manifest.database.postgresMajor > localMajor)
          throw new DeploymentArchiveNeedsUpdateError(
            `It was made with PostgreSQL ${manifest.database.postgresMajor}; this computer has ${localMajor}.`,
          );
        if (
          config.deploymentIdentity &&
          config.deploymentIdentity.deploymentId !== manifest.deploymentId
        )
          throw new OpensteerError({
            code: "conflict",
            message: "This computer is set up for another Opensteer than the archive's",
          });
        await beginDeploymentAdoption(database, manifest.archiveId);
      },
      database: (dump) => restoreDatabase({ binDirectory, connection, dump }),
      trees: directories,
      onCredentialKey: async (key) => {
        await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
        await setPrivateDirectoryMode(dirname(keyPath));
        const handle = await open(
          keyPath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
          0o600,
        );
        try {
          await handle.writeFile(`${key.toString("base64url")}\n`);
        } finally {
          await handle.close();
        }
      },
    });
    await migrateToLatest(database);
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
        archiveCreatedAt: new Date(manifest.createdAt),
        kind: options.kind,
        source: {
          hostInstanceId: manifest.source.hostInstanceId,
          epoch: manifest.source.epoch,
          verificationKeys: manifest.source.verificationKeys,
        },
        target: {
          hostInstanceId: hostInstance.hostInstanceId,
          canonicalOrigin: origin,
          deploymentShape: config.deploymentShape,
          environmentId,
        },
        ...(options.promoteRunnerId ? { promoteRunnerId: options.promoteRunnerId } : {}),
        ...(options.completion ? { completion: options.completion } : {}),
        links: { threadUrl: (threadId) => `${linkOrigin}/tasks/${threadId}` },
      },
      options.now?.() ?? new Date(),
    );
    return { manifest, adoption };
  } finally {
    await database.destroy();
  }
}
