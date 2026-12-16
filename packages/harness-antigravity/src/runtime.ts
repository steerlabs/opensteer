// Managed install modeled on @opensteer/harness-acp's RegistryInstaller and T3
// Code's AntigravityInstallation: Google's channel manifest names one release per
// target; each verified release is published once, read-only, and activated by
// atomically replacing a small pointer file.
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { delay } from "@opensteer/shared/delay";
import { sha256File } from "@opensteer/shared/fileDigest";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { setPrivateDirectoryMode, setPrivateFileMode } from "@opensteer/shared/privateFiles";
import { z } from "zod";
import { extractAntigravityExecutable } from "./archive.js";
import {
  antigravityManifestUrl,
  antigravityMinimumVersion,
  antigravityTarget,
  antigravityUnavailableReason,
  compareAntigravityVersions,
  parseAntigravityRelease,
  type AntigravityRelease,
  type AntigravityTarget,
} from "./release.js";

/** How often a working install asks Google's channel for a newer release. */
export const antigravityUpdateIntervalMs = 24 * 60 * 60 * 1_000;
/** A replaced release stays this long, so another process can finish with it. */
const retiredRetentionMs = 7 * antigravityUpdateIntervalMs;
const maxDownloadBytes = 1_024 ** 3;
const maxExecutableBytes = 1_024 ** 3;
const maxManifestBytes = 64 * 1_024;
const maxRecordBytes = 16 * 1_024;
const manifestTimeoutMs = 30_000;
const installTimeoutMs = 45 * 60_000;
const markerName = ".opensteer-antigravity-release.json";
const pointerName = "current.json";
const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;
const releaseDirectoryPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}-[a-f0-9]{8}$/u;

const MarkerSchema = z.strictObject({
  authMethods: z.array(z.string().min(1).max(128)).max(64),
  executable: z.strictObject({
    name: z.enum(["agy.exe", "antigravity"]),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    sizeBytes: z.number().int().positive(),
  }),
  protocolVersion: z.union([z.literal(1), z.literal(2)]),
  sha512: z.string().regex(/^[a-f0-9]{128}$/u),
  target: z.string(),
  version: z.string().regex(versionPattern),
});
type Marker = z.infer<typeof MarkerSchema>;

const PointerSchema = z.strictObject({
  checkedAt: z.number().int().nonnegative(),
  directory: z.string().regex(releaseDirectoryPattern),
  retired: z
    .array(
      z.strictObject({
        at: z.number().int().nonnegative(),
        directory: z.string().regex(releaseDirectoryPattern),
      }),
    )
    .max(256),
});
type Pointer = z.infer<typeof PointerSchema>;

export interface PreparedAntigravityRuntime {
  /** Sign-in methods the release advertised when it was verified. */
  readonly authMethods?: readonly string[];
  readonly directory: string;
  readonly executable: string;
  readonly protocolVersion: 1 | 2;
  readonly version: string;
}

export interface AntigravityRuntimeIdentity {
  readonly authMethods: readonly string[];
  readonly protocolVersion: 1 | 2;
}

export interface AntigravityRuntimeCandidate {
  readonly directory: string;
  readonly executable: string;
  /** A private, empty directory the check may use as its profile and home. */
  readonly scratchDirectory: string;
  readonly version: string;
}

export interface PrepareAntigravityRuntimeOptions {
  readonly cacheDirectory: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly signal: AbortSignal;
  readonly target?: AntigravityTarget;
  /** The ACP initialize check a new release must pass before it is activated. */
  readonly validate: (
    candidate: AntigravityRuntimeCandidate,
    signal: AbortSignal,
  ) => Promise<AntigravityRuntimeIdentity>;
}

export interface ActiveAntigravityRuntime {
  readonly runtime: PreparedAntigravityRuntime;
  /** True once a day has passed since Google's channel was last checked. */
  readonly stale: boolean;
}

interface Layout {
  readonly pointer: string;
  readonly releases: string;
  readonly root: string;
}

interface InspectedRelease {
  readonly marker: Marker;
  readonly runtime: PreparedAntigravityRuntime;
}

/** Releases this process has handed out: never deleted while it runs. */
const inUse = new Set<string>();
const queues = new Map<string, Promise<void>>();

function layout(cacheDirectory: string, target: AntigravityTarget): Layout {
  const root = join(resolve(cacheDirectory), "antigravity", target);
  return { pointer: join(root, pointerName), releases: join(root, "releases"), root };
}

function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return next;
}

const windowsLockCodes = new Set(["EACCES", "EBUSY", "ENOTEMPTY", "EPERM"]);

/**
 * Windows briefly keeps handles on a fresh executable after its process exits
 * or while antivirus scans it. Retry for up to ten seconds there.
 */
async function whileWindowsHoldsHandles<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        process.platform !== "win32" ||
        attempt >= 40 ||
        !windowsLockCodes.has(nodeErrorCode(error) ?? "")
      ) {
        throw error;
      }
      await delay(250);
    }
  }
}

function invalidRelease(): Error {
  return new Error("The installed Antigravity runtime is incomplete or changed");
}

async function assertRealDirectory(path: string): Promise<void> {
  const details = await lstat(path);
  if (!details.isDirectory() || details.isSymbolicLink()) throw invalidRelease();
}

async function readRecord<T extends z.ZodType>(path: string, schema: T): Promise<z.infer<T>> {
  const details = await lstat(path);
  if (!details.isFile() || details.size > maxRecordBytes) throw invalidRelease();
  return schema.parse(JSON.parse(await readFile(path, "utf8")));
}

async function readPointer(path: string): Promise<Pointer | undefined> {
  try {
    return await readRecord(path, PointerSchema);
  } catch (error) {
    const code = nodeErrorCode(error);
    if (code !== undefined && code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return undefined;
  }
}

async function inspectRelease(
  releases: string,
  name: string,
  target: AntigravityTarget,
  verifyDigest: boolean,
): Promise<InspectedRelease> {
  if (!releaseDirectoryPattern.test(name)) throw invalidRelease();
  const directory = join(releases, name);
  await assertRealDirectory(releases);
  await assertRealDirectory(directory);
  const marker = await readRecord(join(directory, markerName), MarkerSchema);
  if (
    marker.target !== target ||
    !name.startsWith(`${marker.version}-`) ||
    compareAntigravityVersions(marker.version, antigravityMinimumVersion) < 0 ||
    marker.executable.name !== (target.startsWith("windows_") ? "agy.exe" : "antigravity")
  ) {
    throw invalidRelease();
  }
  const entries = (await readdir(directory)).sort();
  const expected = [markerName, marker.executable.name].sort();
  if (entries.length !== expected.length || entries.some((entry, i) => entry !== expected[i])) {
    throw invalidRelease();
  }
  const executable = join(directory, marker.executable.name);
  const details = await lstat(executable);
  if (
    !details.isFile() ||
    details.size !== marker.executable.sizeBytes ||
    (process.platform !== "win32" && (details.mode & 0o111) === 0)
  ) {
    throw invalidRelease();
  }
  if (verifyDigest && (await sha256File(executable)) !== marker.executable.sha256) {
    throw invalidRelease();
  }
  return {
    marker,
    runtime: {
      authMethods: marker.authMethods,
      directory,
      executable,
      protocolVersion: marker.protocolVersion,
      version: marker.version,
    },
  };
}

function isFresh(pointer: Pointer, now: number): boolean {
  const age = now - pointer.checkedAt;
  return age >= 0 && age < antigravityUpdateIntervalMs;
}

/** POSIX directories are published read-only; make a tree removable again. */
async function unlockTree(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const details = await lstat(path).catch(() => undefined);
  if (!details?.isDirectory() || details.isSymbolicLink()) return;
  await setPrivateDirectoryMode(path, 0o700).catch(() => undefined);
  for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory()) await unlockTree(join(path, entry.name));
  }
}

async function removeTree(path: string): Promise<boolean> {
  try {
    await unlockTree(path);
    await whileWindowsHoldsHandles(() => rm(path, { force: true, recursive: true }));
    return true;
  } catch {
    return false;
  }
}

/**
 * The one active release: verified members, no download, and whether a day has
 * passed since Google's channel was last checked.
 */
export async function readActiveAntigravityRuntime(options: {
  readonly cacheDirectory: string;
  readonly now?: () => number;
  readonly target?: AntigravityTarget;
}): Promise<ActiveAntigravityRuntime | undefined> {
  const target = options.target ?? antigravityTarget();
  if (!target) return undefined;
  const paths = layout(options.cacheDirectory, target);
  const pointer = await readPointer(paths.pointer);
  if (!pointer) return undefined;
  const active = await inspectRelease(paths.releases, pointer.directory, target, false).catch(
    () => undefined,
  );
  if (!active) return undefined;
  inUse.add(active.runtime.directory);
  return {
    runtime: active.runtime,
    stale: !isFresh(pointer, (options.now ?? Date.now)()),
  };
}

/**
 * Returns a verified Antigravity runtime. Within a day of the last check it is
 * the active release; otherwise Google's channel manifest is read and, for a
 * new release, the file is downloaded, checked against the manifest's SHA-512,
 * started for an ACP handshake from a private scratch profile, published
 * read-only and activated. A failed or offline refresh keeps the working
 * release, and nothing a running session uses is moved or removed.
 */
export function prepareAntigravityRuntime(
  options: PrepareAntigravityRuntimeOptions,
): Promise<PreparedAntigravityRuntime> {
  const target = options.target ?? antigravityTarget();
  if (!target) return Promise.reject(new Error(antigravityUnavailableReason()));
  const paths = layout(options.cacheDirectory, target);
  return serialized(paths.root, () => prepareSerialized(options, target, paths));
}

async function prepareSerialized(
  options: PrepareAntigravityRuntimeOptions,
  target: AntigravityTarget,
  paths: Layout,
): Promise<PreparedAntigravityRuntime> {
  options.signal.throwIfAborted();
  const now = options.now ?? Date.now;
  const pointer = await readPointer(paths.pointer);
  let current = pointer
    ? await inspectRelease(paths.releases, pointer.directory, target, false).catch(() => undefined)
    : undefined;
  if (pointer && current && isFresh(pointer, now())) {
    inUse.add(current.runtime.directory);
    return current.runtime;
  }
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(installTimeoutMs)]);
  const request = options.fetch ?? fetch;
  try {
    const release = await fetchRelease(target, request, signal);
    let chosen: InspectedRelease | undefined;
    if (pointer && current?.marker.sha512 === release.sha512) {
      // Trust the same release for another day only after rereading its bytes.
      chosen = await inspectRelease(paths.releases, pointer.directory, target, true).catch(
        () => undefined,
      );
      if (!chosen) current = undefined;
    }
    chosen ??= await installRelease({
      paths,
      release,
      request,
      signal,
      validate: options.validate,
    });
    signal.throwIfAborted();
    await activate(paths, pointer, basename(chosen.runtime.directory), now());
    inUse.add(chosen.runtime.directory);
    await removeLegacyReleases(options.cacheDirectory);
    return chosen.runtime;
  } catch (error) {
    options.signal.throwIfAborted();
    // An offline or failed refresh keeps the last working release.
    if (!current) throw error;
    inUse.add(current.runtime.directory);
    return current.runtime;
  }
}

async function readBoundedText(response: Response, maximumBytes: number): Promise<string> {
  if (!response.body) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maximumBytes) throw new Error("Google's Antigravity release manifest is too large");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchRelease(
  target: AntigravityTarget,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<AntigravityRelease> {
  const response = await request(antigravityManifestUrl(target), {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(manifestTimeoutMs)]),
  });
  if (!response.ok) {
    throw new Error(`Google's Antigravity release manifest returned HTTP ${response.status}`);
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readBoundedText(response, maxManifestBytes));
  } catch (error) {
    signal.throwIfAborted();
    throw new Error("Google's Antigravity release manifest could not be read", { cause: error });
  }
  const release = parseAntigravityRelease(manifest, target);
  if (!release) {
    throw new Error("Google's Antigravity release manifest does not name a usable release");
  }
  return release;
}

async function downloadRelease(
  release: AntigravityRelease,
  destination: string,
  request: typeof fetch,
  signal: AbortSignal,
): Promise<{ readonly sha256: string; readonly sizeBytes: number }> {
  const response = await request(release.url, {
    headers: { "accept-encoding": "identity" },
    redirect: "error",
    signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`Antigravity download failed with HTTP ${response.status}`);
  }
  const stated = response.headers.get("content-length");
  if (stated !== null && (!/^\d+$/u.test(stated) || Number(stated) > maxDownloadBytes)) {
    throw new Error("The Antigravity download is larger than allowed");
  }
  const sha512 = createHash("sha512");
  const sha256 = createHash("sha256");
  let sizeBytes = 0;
  await pipeline(
    Readable.from(response.body as AsyncIterable<Uint8Array>),
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        sizeBytes += chunk.byteLength;
        if (sizeBytes > maxDownloadBytes) {
          done(new Error("The Antigravity download is larger than allowed"));
          return;
        }
        sha512.update(chunk);
        sha256.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    { signal },
  );
  if (
    sizeBytes === 0 ||
    (stated !== null && Number(stated) !== sizeBytes) ||
    sha512.digest("hex") !== release.sha512
  ) {
    throw new Error("The Antigravity download failed its size or SHA-512 check");
  }
  return { sha256: sha256.digest("hex"), sizeBytes };
}

/** Removes install leftovers a crashed or killed Runner left behind. */
async function sweepLeftovers(paths: Layout, now: number): Promise<void> {
  for (const [directory, pattern] of [
    [paths.releases, /^\.install-/u],
    [paths.root, /^\.current-[a-f0-9]{8}\.json$/u],
  ] as const) {
    for (const entry of await readdir(directory).catch(() => [])) {
      if (!pattern.test(entry)) continue;
      const path = join(directory, entry);
      const details = await lstat(path).catch(() => undefined);
      if (details && now - details.mtimeMs >= antigravityUpdateIntervalMs) await removeTree(path);
    }
  }
}

async function installRelease(input: {
  readonly paths: Layout;
  readonly release: AntigravityRelease;
  readonly request: typeof fetch;
  readonly signal: AbortSignal;
  readonly validate: PrepareAntigravityRuntimeOptions["validate"];
}): Promise<InspectedRelease> {
  const { paths, release, signal } = input;
  await mkdir(paths.releases, { mode: 0o700, recursive: true });
  await assertRealDirectory(paths.root);
  await assertRealDirectory(paths.releases);
  await sweepLeftovers(paths, Date.now());
  const staging = await mkdtemp(join(paths.releases, ".install-"));
  try {
    const runtimeDirectory = join(staging, "runtime");
    await mkdir(runtimeDirectory, { mode: 0o700 });
    const executable = join(runtimeDirectory, release.executableName);
    let member: { readonly sha256: string; readonly sizeBytes: number };
    if (release.format === "executable") {
      member = await downloadRelease(release, executable, input.request, signal);
      if (member.sizeBytes > maxExecutableBytes) {
        throw new Error(`The Antigravity executable ${release.executableName} is invalid`);
      }
    } else {
      const archive = join(staging, "download.tar.gz");
      await downloadRelease(release, archive, input.request, signal);
      member = await extractAntigravityExecutable({
        archive,
        destination: executable,
        maximumBytes: maxExecutableBytes,
        name: release.executableName,
        signal,
      });
      await rm(archive, { force: true });
    }
    await setPrivateFileMode(executable, 0o755);
    const scratchDirectory = join(staging, "verify");
    await mkdir(scratchDirectory, { mode: 0o700 });
    const identity = await input.validate(
      { directory: runtimeDirectory, executable, scratchDirectory, version: release.version },
      signal,
    );
    signal.throwIfAborted();
    const marker: Marker = {
      authMethods: [...identity.authMethods],
      executable: { name: release.executableName, ...member },
      protocolVersion: identity.protocolVersion,
      sha512: release.sha512,
      target: release.target,
      version: release.version,
    };
    await writeFile(join(runtimeDirectory, markerName), `${JSON.stringify(marker)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    // Files are read-only before publication; the directory is locked after the
    // rename, because macOS needs write permission on a moved directory to update
    // its `..` entry. Read-only files keep a self-updater from replacing them.
    await setPrivateFileMode(executable, 0o555);
    await setPrivateFileMode(join(runtimeDirectory, markerName), 0o400);
    const name = `${release.version}-${randomBytes(4).toString("hex")}`;
    const destination = join(paths.releases, name);
    await whileWindowsHoldsHandles(() => rename(runtimeDirectory, destination));
    await setPrivateDirectoryMode(destination, 0o500);
    return await inspectRelease(paths.releases, name, release.target, false);
  } finally {
    await removeTree(staging);
  }
}

/**
 * Atomically points at `directory` and retires the previous release. Retired
 * releases are removed after a week, unless this process launched them; a
 * removal Windows refuses because the executable is still running is retried
 * on a later activation.
 */
async function activate(
  paths: Layout,
  previous: Pointer | undefined,
  directory: string,
  now: number,
): Promise<void> {
  const retired = [...(previous?.retired ?? [])];
  if (previous && previous.directory !== directory) {
    retired.push({ at: now, directory: previous.directory });
  }
  // An interrupted or concurrent install may have published without activating.
  for (const entry of await readdir(paths.releases)) {
    if (
      releaseDirectoryPattern.test(entry) &&
      entry !== directory &&
      !retired.some((release) => release.directory === entry)
    ) {
      retired.push({ at: now, directory: entry });
    }
  }
  const kept: Pointer["retired"] = [];
  for (const release of retired) {
    if (release.directory === directory) continue;
    const path = join(paths.releases, release.directory);
    if (now - release.at < retiredRetentionMs || inUse.has(path) || !(await removeTree(path))) {
      kept.push(release);
    }
  }
  const record: Pointer = { checkedAt: now, directory, retired: kept.slice(-256) };
  const temporary = join(paths.root, `.current-${randomBytes(4).toString("hex")}.json`);
  try {
    await writeFile(temporary, `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
    await whileWindowsHoldsHandles(() => rename(temporary, paths.pointer));
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Earlier builds pinned one digest-named release directly below `antigravity/`. */
async function removeLegacyReleases(cacheDirectory: string): Promise<void> {
  const root = join(resolve(cacheDirectory), "antigravity");
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (
      entry.isDirectory() &&
      (/^[a-f0-9]{64}$/u.test(entry.name) || /^\.install-[a-f0-9]{12}-/u.test(entry.name))
    ) {
      await removeTree(join(root, entry.name));
    }
  }
}
