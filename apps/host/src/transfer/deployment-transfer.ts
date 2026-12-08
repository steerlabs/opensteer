import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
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
import { z } from "zod";
import { CredentialService, loadCredentialKey } from "../identity/credential-service.js";
import { loadOrCreateHostInstance } from "../identity/host-instance.js";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";
import { archivedTreeDeletions } from "./archived-tree-deletions.js";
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
      });
  const work = await mkdtemp(join(tmpdir(), "opensteer-export-"));
  const database = openDatabase(config);
  let releaseDeletions: (() => void) | undefined;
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
      trees: [...archiveTreeRoots],
      database: {
        postgresMajor: await serverMajor(database),
        latestMigration: latest.rows[0]!.name,
      },
    };
    const dumpPath = join(work, "database.dump");
    // From before the snapshot until the last tree is read, no file a row in it refers to goes.
    releaseDeletions = archivedTreeDeletions.hold();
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
    credentialKey.fill(0);
    releaseDeletions?.();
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
    /** The claim's `fromEpoch`; the adopted Home takes the next epoch. */
    readonly fromEpoch?: number;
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
  // What goes if the archive is not proved: this adoption's work, its staging, and each tree
  // folder (or the first missing folder above it) that it made to stage in.
  let staged: string[] | undefined;
  let authority: DeploymentAuthorityLease | undefined;
  try {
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
            "This backup was made while Opensteer was running, so it can be restored but not used to move Opensteer",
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
          message: "This computer is set up for a different Opensteer than this backup",
        });
      const work = adoptionWorkDirectory(dataDirectory, manifest.archiveId);
      // The same archive again: what its unfinished adoption left goes, and it starts over.
      if ((await beginDeploymentAdoption(database, manifest.archiveId)) === "resumed")
        await discardAdoption(work, manifest.archiveId, directories);
      await nothingHere();
      const trees = Object.fromEntries(
        archiveTreeRoots.map((root) => [
          root,
          stagingDirectory(directories[root], manifest.archiveId),
        ]),
      ) as Record<ArchiveTreeRoot, string>;
      staged = [work];
      await mkdir(work, { mode: 0o700 });
      for (const root of archiveTreeRoots) {
        const made = await mkdir(directories[root], { recursive: true, mode: 0o700 });
        staged.push(made ?? trees[root]);
      }
      return { databaseDumpPath: join(work, "database.dump"), trees };
    });
    // The whole archive is proved: only now does any of it go where it is used. From here an
    // interruption leaves what a retry of this archive discards: the database under the marker,
    // and the trees and key the journal lists.
    staged = undefined;
    const work = adoptionWorkDirectory(dataDirectory, manifest.archiveId);
    // Each folder held only its staging when the archive began; anything that arrived since (a file
    // the person saved while this ran) stops the adoption before it places anything.
    for (const root of archiveTreeRoots)
      await assertOnlyStaging(directories[root], manifest.archiveId);
    await restoreDatabase({
      binDirectory,
      connection: postgresConnection(config.databaseUrl),
      dump: join(work, "database.dump"),
    });
    await rm(join(work, "database.dump"));
    for (const root of archiveTreeRoots) {
      const target = directories[root];
      const staging = stagingDirectory(target, manifest.archiveId);
      // Each entry is journaled by what it is (device and inode, which a rename keeps), before
      // any moves: a retry takes back an entry only while it is still the one placed here.
      const names = await readdir(staging);
      const entries: PlacedEntry[] = [];
      for (const name of names) {
        await assertNothingAt(join(target, name));
        entries.push({ tree: target, name, ...(await identity(join(staging, name))) });
      }
      await recordPlaced(work, entries);
      for (const name of names) await rename(join(staging, name), join(target, name));
      await rmdir(staging);
      await syncDirectory(target);
    }
    await recordPlaced(work, [{ file: keyPath, sha256: keyFileDigest(credentialKey) }]);
    await writeCredentialKey(keyPath, credentialKey);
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
          verificationKeys,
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
    await rm(work, { recursive: true, force: true });
    return { manifest, adoption };
  } finally {
    // Staging is this adoption's own and was never used: it goes whatever happened.
    for (const path of staged ?? []) await rm(path, { recursive: true, force: true });
    await authority?.close().catch(() => undefined);
    await database.destroy();
  }
}

const journalName = "placed.json";

/**
 * What an adoption put on this computer, journaled before it is put there: a tree entry by its
 * identity, the credential key file by its contents.
 */
const PlacedEntrySchema = z.union([
  z.object({
    tree: z.string().min(1),
    name: z.string().min(1),
    dev: z.string(),
    ino: z.string(),
  }),
  z.object({ file: z.string().min(1), sha256: z.string() }),
]);
type PlacedEntry = z.infer<typeof PlacedEntrySchema>;

async function identity(path: string): Promise<{ dev: string; ino: string }> {
  const stat = await lstat(path, { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino) };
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

async function assertNothingAt(path: string): Promise<void> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (stat) throw notOurs(path);
}

/** The folder holds this adoption's staging and nothing else. */
async function assertOnlyStaging(target: string, archiveId: string): Promise<void> {
  const staging = basename(stagingDirectory(target, archiveId));
  const other = (await readdir(target)).find((name) => name !== staging);
  if (other !== undefined) throw notOurs(join(target, other));
}

/** Adds entries to the journal before this adoption puts them anywhere, so a retry can take them back. */
async function recordPlaced(work: string, entries: readonly PlacedEntry[]): Promise<void> {
  const journal = join(work, journalName);
  const placed = await readPlaced(work);
  const next = `${journal}.next`;
  await rm(next, { force: true });
  const handle = await open(
    next,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollowFlag(),
    0o600,
  );
  try {
    await handle.writeFile(JSON.stringify([...placed, ...entries]));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(next, journal);
  await syncDirectory(work);
}

async function readPlaced(work: string): Promise<PlacedEntry[]> {
  const text = await readFile(join(work, journalName), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    },
  );
  return z.array(PlacedEntrySchema).parse(JSON.parse(text));
}

/**
 * Takes back what an unfinished adoption of this archive put on this computer: each journaled
 * entry that is still the one it placed, its staging and its work folder. Anything else where an
 * entry was (the person's own file under the same name) stops it before anything is removed, and
 * whatever else is in the folders still has to be moved away for the adoption to go on. A folder
 * the person made inside a placed folder goes with it; nothing outside the placed entries does.
 */
async function discardAdoption(
  work: string,
  archiveId: string,
  directories: Readonly<Record<ArchiveTreeRoot, string>>,
): Promise<void> {
  const remove: string[] = [];
  for (const entry of await readPlaced(work)) {
    const path = "tree" in entry ? join(entry.tree, entry.name) : entry.file;
    const present = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!present) continue;
    const ours =
      "tree" in entry
        ? await identity(path).then(({ dev, ino }) => dev === entry.dev && ino === entry.ino)
        : present.isFile() &&
          createHash("sha256")
            .update(await readFile(path))
            .digest("hex") === entry.sha256;
    if (!ours) throw notOurs(path);
    remove.push(path);
  }
  for (const path of remove) await rm(path, { recursive: true, force: true });
  for (const target of Object.values(directories))
    await rm(stagingDirectory(target, archiveId), { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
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
