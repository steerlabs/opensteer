import { lock } from "proper-lockfile";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm as remove, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  maximumPluginPackageFiles,
  retryPluginFileOperation,
  PluginPackageMismatchError,
  readVerifiedPluginSnapshot,
  writePluginSnapshot,
} from "@opensteer/agent-plugins";
import type { HarnessSkill } from "@opensteer/harness";
import { OpensteerError } from "@opensteer/core";
import {
  companySkillsPackageId,
  hostInternalRoutePaths,
  hostRoute,
  type RunPluginsPlan,
} from "@opensteer/protocol";
import type { HostTransport } from "@opensteer/runner-client";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { z } from "zod";

const rm = (...args: Parameters<typeof remove>) => retryPluginFileOperation(() => remove(...args));

type PinnedPlugin = RunPluginsPlan["versions"][number];

const snapshotSchema = z
  .array(
    z.strictObject({
      path: z
        .string()
        .min(1)
        .max(4096)
        .refine(
          (v) =>
            !v.includes("\\") &&
            !v.includes("\0") &&
            v.split("/").every((p) => p && p !== "." && p !== ".."),
        ),
      mode: z.number().int().min(0).max(0o777),
      content: z
        .string()
        .max(24 * 1024 * 1024)
        .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u),
    }),
  )
  .max(maximumPluginPackageFiles);
const pending = new Map<string, Promise<string>>();
const verified = new Map<string, { readonly device: number; readonly inode: number }>();
const retentionMs = 30 * 24 * 60 * 60 * 1000;

export async function readComputerPluginPackage(
  transport: Pick<HostTransport, "fetch"> | undefined,
  digest: string,
  source: { readonly token: string } | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!source) throw new Error("Package source is unavailable");
  if (!transport) throw new Error("Host transport is unavailable");
  const transferSignal = AbortSignal.any([
    AbortSignal.timeout(30_000),
    ...(signal ? [signal] : []),
  ]);
  const response = await transport.fetch(
    hostRoute(hostInternalRoutePaths.computerPluginPackages, { digest }),
    { headers: { authorization: "Bearer " + source.token }, signal: transferSignal },
  );
  return JSON.parse(
    Buffer.from(
      await readBoundedResponse(response, {
        maximumBytes: 96 * 1024 * 1024,
        sizeError: () => new Error("Package too large"),
        signal: transferSignal,
      }),
    ).toString("utf8"),
  ) as unknown;
}

/** Checks disk only. Packages are atomically published after snapshot verification. */
async function isCachedPackage(root: string, digest: string): Promise<boolean> {
  try {
    const stat = await lstat(root);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      const identity = verified.get(root);
      if (identity?.device !== stat.dev || identity.inode !== stat.ino) {
        await readVerifiedPluginSnapshot(root, digest);
        verified.set(root, { device: stat.dev, inode: stat.ino });
      }
      return true;
    }
  } catch {
    // Missing and invalid snapshots are both cache misses.
  }
  verified.delete(root);
  return false;
}

export async function fetchPluginPackage(input: {
  readonly stateDirectory: string;
  readonly digest: string;
  readonly fetchSnapshot: () => Promise<unknown>;
}): Promise<string> {
  if (!/^[a-f0-9]{64}$/u.test(input.digest)) throw new Error("Invalid plugin digest");
  const root = join(input.stateDirectory, "plugins", input.digest);
  let operation = pending.get(root);
  if (!operation) {
    operation = (async () => {
      if (await isCachedPackage(root, input.digest)) return root;
      await rm(root, { recursive: true, force: true });
      const files = snapshotSchema
        .parse(await input.fetchSnapshot())
        .map(({ path, mode, content }) => ({ path, mode, bytes: Buffer.from(content, "base64") }));
      if (
        files.reduce((n, f) => n + f.bytes.length, 0) > 64 * 1024 * 1024 ||
        files.some((f) => f.bytes.length > 16 * 1024 * 1024)
      )
        throw new Error("Plugin package digest mismatch or size limit exceeded");
      await mkdir(dirname(root), { recursive: true, mode: 0o700 });
      const stage = join(dirname(root), `.stage-${randomUUID()}`);
      try {
        // Re-read with the install loader's limits before publishing.
        await writePluginSnapshot(stage, files, input.digest).catch((error: unknown) => {
          if (error instanceof PluginPackageMismatchError)
            throw new Error("Plugin package digest mismatch");
          throw error;
        });
        await readVerifiedPluginSnapshot(stage, input.digest);
        try {
          await retryPluginFileOperation(() => rename(stage, root));
        } catch (error) {
          if (!["EEXIST", "ENOTEMPTY"].includes(String((error as NodeJS.ErrnoException).code)))
            throw error;
        }
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
      if (!(await isCachedPackage(root, input.digest))) throw new Error("Invalid cached package");
      return root;
    })();
    pending.set(root, operation);
    void operation.finally(() => pending.delete(root)).catch(() => undefined);
  }
  const result = await operation;
  const now = new Date();
  await utimes(root, now, now);
  return result;
}

/**
 * The folder one launch of a local server runs from: a private copy written from bytes read and
 * checked against the digest just now, which no earlier process was given. The shared cache is
 * never a server's root, so nothing a server writes to its own folder reaches another launch or a
 * Run's skills; the copy goes when its session ends. Read-only modes would not do this: the
 * server runs as the same user, who can change them back.
 */
export async function launchPluginPackage(input: {
  readonly stateDirectory: string;
  readonly digest: string;
  readonly fetchSnapshot: () => Promise<unknown>;
}): Promise<{ readonly root: string; readonly remove: () => Promise<void> }> {
  const release = await retainPluginPackages(input.stateDirectory, [input.digest]);
  try {
    let cached = await fetchPluginPackage(input);
    const files = await readVerifiedPluginSnapshot(cached, input.digest).catch(async () => {
      // Changed since this process last checked it: fetched again from the Host.
      verified.delete(cached);
      cached = await fetchPluginPackage(input);
      return readVerifiedPluginSnapshot(cached, input.digest);
    });
    const launches = join(input.stateDirectory, "plugin-launches");
    await mkdir(launches, { recursive: true, mode: 0o700 });
    const root = join(launches, `${process.pid}-${randomUUID()}`);
    try {
      await writePluginSnapshot(root, files, input.digest);
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    } finally {
      for (const file of files) file.bytes.fill(0);
    }
    return { root, remove: () => rm(root, { recursive: true, force: true }) };
  } finally {
    await release();
  }
}

async function cacheLock(stateDirectory: string) {
  const root = join(stateDirectory, "plugins");
  await mkdir(root, { recursive: true, mode: 0o700 });
  return lock(root, { realpath: false, retries: { retries: 50, minTimeout: 10, maxTimeout: 100 } });
}

export async function retainPluginPackages(
  stateDirectory: string,
  digests: readonly string[],
): Promise<() => Promise<void>> {
  return retainSelectedPluginPackages(stateDirectory, () => digests);
}

async function retainSelectedPluginPackages(
  stateDirectory: string,
  select: () => readonly string[] | Promise<readonly string[]>,
): Promise<() => Promise<void>> {
  const unlock = await cacheLock(stateDirectory);
  let digests: readonly string[];
  const leases: string[] = [];
  try {
    digests = [...new Set(await select())];
    for (const digest of digests) {
      if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("Invalid plugin digest");
      const directory = join(stateDirectory, "plugin-cache-references", digest);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const lease = join(directory, `${process.pid}-${randomUUID()}`);
      await writeFile(lease, "", { flag: "wx", mode: 0o600 });
      leases.push(lease);
    }
  } catch (error) {
    await Promise.allSettled(leases.map((lease) => rm(lease, { force: true })));
    throw error;
  } finally {
    await unlock();
  }
  if (leases.length === 0) return async () => {};
  let released = false;
  return async () => {
    if (released) return;
    const unlock = await cacheLock(stateDirectory);
    try {
      for (const digest of digests) {
        const now = new Date();
        await utimes(join(stateDirectory, "plugins", digest), now, now).catch(() => undefined);
      }
      for (const lease of leases) await rm(lease, { force: true });
      released = true;
    } finally {
      await unlock();
    }
  };
}

async function hasProcessReference(stateDirectory: string, digest: string): Promise<boolean> {
  const directory = join(stateDirectory, "plugin-cache-references", digest);
  let active = false;
  for (const lease of await entriesOf(directory)) {
    if (processAlive(lease)) active = true;
    else await rm(join(directory, lease), { force: true });
  }
  return active;
}

/** Whether the process named by a `<pid>-…` entry may still be running. */
function processAlive(entry: string): boolean {
  const pid = Number(entry.split("-")[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function entriesOf(directory: string): Promise<string[]> {
  return readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
}

export async function prunePluginCache(stateDirectory: string, now = Date.now()): Promise<void> {
  const unlock = await cacheLock(stateDirectory);
  try {
    await pruneUnreferenced(stateDirectory, now);
  } finally {
    await unlock();
  }
}

async function pruneUnreferenced(stateDirectory: string, now: number): Promise<void> {
  const root = join(stateDirectory, "plugins");
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (!/^[a-f0-9]{64}$/u.test(entry.name) || !entry.isDirectory()) continue;
    const path = join(root, entry.name);
    const stat = await lstat(path);
    if (
      pending.has(path) ||
      now - stat.mtimeMs < retentionMs ||
      (await hasProcessReference(stateDirectory, entry.name))
    )
      continue;
    await rm(path, { recursive: true, force: true });
    verified.delete(path);
  }
  // A launch's copy outlives its session only when its Runner stopped first.
  const launches = join(stateDirectory, "plugin-launches");
  for (const launch of await entriesOf(launches))
    if (!processAlive(launch)) await rm(join(launches, launch), { recursive: true, force: true });
}

const requiredPackageWaitMs = 60_000;

/** Waits for a package a Run never starts without, or fails the Run and says why. */
async function requirePackage(
  root: string,
  digest: string,
  request: () => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const until = Date.now() + requiredPackageWaitMs;
  let retryAt = 0;
  for (let retryMs = 1_000; !(await isCachedPackage(root, digest));) {
    if (Date.now() >= until)
      throw new OpensteerError({
        code: "harness_error",
        message:
          "Your company's skills haven't reached this computer. Check its connection and try again.",
        retryable: true,
      });
    if (Date.now() >= retryAt) {
      request();
      retryAt = Date.now() + retryMs;
      retryMs = Math.min(retryMs * 2, 15_000);
    }
    await delay(100, undefined, { signal });
  }
}

export async function resolveCachedRunPlugins(input: {
  readonly plan: RunPluginsPlan;
  readonly stateDirectory: string;
  readonly onMissing?: (version: PinnedPlugin) => void;
  readonly signal?: AbortSignal;
}): Promise<{
  skills: HarnessSkill[];
  directories: string[];
  missing: readonly PinnedPlugin[];
  digest: string;
  release: () => Promise<void>;
}> {
  const { plan, stateDirectory, signal } = input;
  signal?.throwIfAborted();
  if (!plan.versions.length)
    return { digest: "[]", directories: [], missing: [], skills: [], release: async () => {} };

  for (const version of plan.versions)
    if (version.pluginId === companySkillsPackageId && /^[a-f0-9]{64}$/u.test(version.digest))
      await requirePackage(
        join(stateDirectory, "plugins", version.digest),
        version.digest,
        () => input.onMissing?.(version),
        signal,
      );

  const skills: HarnessSkill[] = [];
  const directories = new Set<string>();
  const missing: PinnedPlugin[] = [];
  const available: PinnedPlugin[] = [];
  // Selection and lease creation share the pruner's lock.
  const release = await retainSelectedPluginPackages(stateDirectory, async () => {
    for (const version of plan.versions) {
      signal?.throwIfAborted();
      if (!/^[a-f0-9]{64}$/u.test(version.digest)) throw new Error("Invalid plugin digest");
      const root = join(stateDirectory, "plugins", version.digest);
      if (await isCachedPackage(root, version.digest)) available.push(version);
      else missing.push(version);
    }
    return available.map(({ digest }) => digest);
  });
  try {
    signal?.throwIfAborted();
    for (const version of missing) input.onMissing?.(version);
    for (const version of available) {
      signal?.throwIfAborted();
      const root = join(stateDirectory, "plugins", version.digest);
      directories.add(root);
      for (const entry of (
        await readdir(join(root, "skills"), { withFileTypes: true }).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
          },
        )
      ).sort((a, b) => a.name.localeCompare(b.name))) {
        signal?.throwIfAborted();
        if (
          entry.isDirectory() &&
          (await lstat(join(root, "skills", entry.name, "SKILL.md")).then(
            (stat) => stat.isFile(),
            () => false,
          ))
        ) {
          skills.push({
            plugin: version.name,
            localName: entry.name,
            fullName: `${version.name}:${entry.name}`,
            path: join(root, "skills", entry.name),
          });
        }
      }
    }
    signal?.throwIfAborted();
    return {
      digest: JSON.stringify(available.sort((a, b) => a.pluginId.localeCompare(b.pluginId))),
      directories: [...directories],
      missing,
      skills,
      release,
    };
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
}
