/**
 * A copy of a Personal Deployment's stopped PostgreSQL cluster, taken on the
 * first start of a new app version, before its Host migrates. The restore is
 * manual (docs/releases.md), and on APFS the copy is a clone, so it costs
 * nearly no space until the live database changes and guards against a bad
 * migration, not a failing disk.
 *
 * Until this Deployment has once started healthy on an app that converts
 * Personal state (migration 0038), the copy is a gate and is pinned: no copy,
 * no update, and later updates do not age it out until that first healthy
 * start writes the converted marker.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { ensurePrivateDirectory } from "@opensteer/shared/privateFiles";
import type { PersonalRuntimeIdentity } from "../secrets/personal-deployment-store.js";

export const retainedDatabaseSnapshots = 3;
const metadataName = "snapshot.json";
const convertedMarker = "personal-state-converted";
const restoreFence = "opensteer-oauth-restore-required";
const execFileAsync = promisify(execFile);
const keyStorageNames = new Set([
  "credential-keys",
  "credentials.key",
  "credential-v1.key",
  "host-credential-key.v1.json",
]);

export class PersonalSnapshotRestorePendingError extends Error {
  constructor() {
    super(
      "This Personal database came from a snapshot. Complete OAuth recovery before starting Opensteer.",
    );
    this.name = "PersonalSnapshotRestorePendingError";
  }
}

/** The marker travels with PGDATA on restore and is cleared only after offline OAuth recovery. */
export async function assertPersonalSnapshotReady(postgresDirectory: string): Promise<void> {
  try {
    await lstat(path.join(postgresDirectory, restoreFence));
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return;
    throw error;
  }
  throw new PersonalSnapshotRestorePendingError();
}

export function snapshotDirectoryName(createdAt: Date, fromHostVersion: string): string {
  return `${createdAt.toISOString().replace(/[-:]|\.[0-9]+/gu, "")}-${fromHostVersion}`;
}

/**
 * Clones only `<deploymentRoot>/postgres` into `<deploymentRoot>/snapshots/<UTC>-<fromVersion>/postgres`
 * and commits it by writing `snapshot.json` last, then keeps the newest three.
 * The cluster must already be stopped; a running one is refused.
 */
export async function snapshotDatabase(input: {
  readonly deploymentRoot: string;
  readonly fromRelease: PersonalRuntimeIdentity;
  readonly toRelease: PersonalRuntimeIdentity;
  readonly createdAt: Date;
  /** Kept past the newest three until the converted marker exists. */
  readonly pinned?: boolean;
}): Promise<string> {
  const dataDirectory = path.join(input.deploymentRoot, "postgres");
  if (!(await lstat(dataDirectory)).isDirectory()) {
    throw new Error("Personal PostgreSQL data must be a real directory to take a snapshot.");
  }
  await assertPersonalSnapshotReady(dataDirectory);
  await assertPostgresStopped(dataDirectory);
  const snapshots = path.join(input.deploymentRoot, "snapshots");
  await ensurePrivateDirectory(snapshots);
  await removeIncompleteSnapshots(snapshots);
  const name = snapshotDirectoryName(input.createdAt, input.fromRelease.hostVersion);
  const directory = path.join(snapshots, name);
  const postgresCopy = path.join(directory, "postgres");
  await mkdir(directory, { mode: 0o700 });
  try {
    await copyStoppedPostgres(dataDirectory, postgresCopy);
    await finalizeDatabaseSnapshot({
      createdAt: input.createdAt,
      deploymentRoot: input.deploymentRoot,
      fromRelease: input.fromRelease,
      ...(input.pinned === undefined ? {} : { pinned: input.pinned }),
      snapshotName: name,
      toRelease: input.toRelease,
    });
  } catch (error) {
    await rm(directory, { force: true, recursive: true });
    throw error;
  }
  return name;
}

/**
 * Marks a snapshot's PostgreSQL directory with the OAuth restore fence, writes
 * `snapshot.json`, cleans incomplete snapshots, and enforces snapshot retention.
 * Idempotent so an interrupted major-version upgrade can finish finalization on retry.
 */
export async function finalizeDatabaseSnapshot(input: {
  readonly deploymentRoot: string;
  readonly snapshotName: string;
  readonly fromRelease: PersonalRuntimeIdentity;
  readonly toRelease: PersonalRuntimeIdentity;
  readonly createdAt: Date;
  readonly pinned?: boolean;
}): Promise<string> {
  const snapshots = path.join(input.deploymentRoot, "snapshots");
  const directory = path.join(snapshots, input.snapshotName);
  const postgresCopy = path.join(directory, "postgres");
  await stripKeyStorageFromSnapshot(postgresCopy);
  await replacePrivateFileAtomically(
    path.join(postgresCopy, restoreFence),
    "Clear restored OAuth grants before starting the Home. See docs/security/casa-key-custody-and-verification.md.\n",
  );
  await replacePrivateFileAtomically(
    path.join(directory, metadataName),
    `${JSON.stringify(
      {
        createdAt: input.createdAt.toISOString(),
        fromRelease: input.fromRelease,
        ...(input.pinned ? { pinned: true } : {}),
        toRelease: input.toRelease,
      },
      null,
      2,
    )}\n`,
  );
  await removeIncompleteSnapshots(snapshots);
  const keepPinned = !(await personalStateConverted(input.deploymentRoot));
  const complete: string[] = [];
  for (const entry of await snapshotNames(snapshots)) {
    if (entry === input.snapshotName) continue;
    if (keepPinned && (await readMetadata(snapshots, entry))?.pinned === true) continue;
    complete.push(entry);
  }
  for (const stale of complete
    .sort()
    .toReversed()
    .slice(retainedDatabaseSnapshots - 1)) {
    await rm(path.join(snapshots, stale), { force: true, recursive: true });
  }
  return input.snapshotName;
}

async function stripKeyStorageFromSnapshot(postgresCopy: string): Promise<void> {
  const listed = await readdir(postgresCopy, { recursive: true, withFileTypes: true });
  for (const entry of listed) {
    if (!keyStorageNames.has(entry.name.toLowerCase())) continue;
    const parent = entry.parentPath ?? postgresCopy;
    await rm(path.join(parent, entry.name), { force: true, recursive: true });
  }
}

async function copyStoppedPostgres(source: string, destination: string): Promise<void> {
  if (process.platform === "darwin") {
    const entries = await readdir(source, { recursive: true, withFileTypes: true });
    if (entries.every((entry) => !keyStorageNames.has(entry.name.toLowerCase()))) {
      // The stopped, app-owned cluster has no key storage. Apple's recursive copy uses APFS
      // clones and preserves symlinks as links without the per-file Node/libuv round trips.
      await execFileAsync("/bin/cp", ["-cRP", source, destination]);
      return;
    }
  }
  await cp(source, destination, {
    errorOnExist: true,
    filter: (file) => !keyStorageNames.has(path.basename(file).toLowerCase()),
    force: false,
    mode: constants.COPYFILE_FICLONE,
    recursive: true,
    verbatimSymlinks: true,
  });
}

/** Whether this Deployment has started healthy since Personal state was converted. */
export async function personalStateConverted(deploymentRoot: string): Promise<boolean> {
  return isFile(path.join(deploymentRoot, convertedMarker));
}

/** The first healthy start after conversion releases the pinned copy to normal retention. */
export async function markPersonalStateConverted(deploymentRoot: string): Promise<void> {
  if (await personalStateConverted(deploymentRoot)) return;
  await replacePrivateFileAtomically(path.join(deploymentRoot, convertedMarker), "converted\n");
}

/**
 * The app version that wrote the pre-conversion copy: the oldest pin, taken
 * before any conversion batch ran, and the one that version can open.
 */
export async function pinnedSnapshotSourceVersion(deploymentRoot: string): Promise<string | null> {
  const snapshots = path.join(deploymentRoot, "snapshots");
  for (const entry of (await snapshotNames(snapshots)).sort()) {
    const metadata = await readMetadata(snapshots, entry);
    if (metadata?.pinned === true) return metadata.fromRelease?.hostVersion ?? null;
  }
  return null;
}

async function readMetadata(
  snapshots: string,
  entry: string,
): Promise<{ pinned?: unknown; fromRelease?: { hostVersion?: string } } | null> {
  try {
    return JSON.parse(await readFile(path.join(snapshots, entry, metadataName), "utf8"));
  } catch {
    return null;
  }
}

/** A directory without `snapshot.json` is a copy that never finished. */
export async function removeIncompleteSnapshots(snapshots: string): Promise<void> {
  const complete = new Set(await snapshotNames(snapshots));
  for (const entry of await entries(snapshots)) {
    if (!complete.has(entry))
      await rm(path.join(snapshots, entry), { force: true, recursive: true });
  }
}

async function snapshotNames(snapshots: string): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await entries(snapshots)) {
    if (await isFile(path.join(snapshots, entry, metadataName))) names.push(entry);
  }
  return names;
}

async function entries(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return [];
    throw error;
  }
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isFile();
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** A postmaster that still runs would be copied mid-write; a stale pid file after a crash is fine. */
export async function assertPostgresStopped(dataDirectory: string): Promise<void> {
  let pidFile: string;
  try {
    pidFile = await readFile(path.join(dataDirectory, "postmaster.pid"), "utf8");
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return;
    throw error;
  }
  const pid = Number(pidFile.split("\n", 1)[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (nodeErrorCode(error) === "ESRCH") return;
    throw error;
  }
  throw new Error("PostgreSQL is still running.");
}
