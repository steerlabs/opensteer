import { lock } from "proper-lockfile";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  maximumPluginPackageFiles,
  pluginSnapshotDigest,
  readVerifiedPluginSnapshot,
  writePluginSnapshot,
} from "@opensteer/agent-plugins";
import type { HarnessSkill } from "@opensteer/harness";
import type { RunPluginsPlan } from "@opensteer/protocol";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { z } from "zod";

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
const verified = new Set<string>();
const retentionMs = 30 * 24 * 60 * 60 * 1000;

export async function readComputerPluginPackage(
  source: { readonly url: string; readonly token: string } | undefined,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!source) throw new Error("Package source is unavailable");
  const response = await fetch(source.url, {
    headers: { authorization: `Bearer ${source.token}` },
    redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
  });
  if (!response.ok) throw new Error(`Plugin package fetch failed: ${response.status}`);
  return JSON.parse(
    Buffer.from(
      await readBoundedResponse(response, {
        maximumBytes: 96 * 1024 * 1024,
        sizeError: () => new Error("Package too large"),
        ...(signal ? { signal } : {}),
      }),
    ).toString("utf8"),
  ) as unknown;
}

export interface CachedRunPlugins {
  readonly cleanup: () => Promise<void>;
  readonly digest: string;
  readonly directories: readonly string[];
  readonly skills: readonly HarnessSkill[];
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
      try {
        const stat = await lstat(root);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid cached package");
        if (verified.has(root)) return root;
        await readVerifiedPluginSnapshot(root, input.digest);
        verified.add(root);
        return root;
      } catch {
        // Missing or invalid entries, including symlinks, are rebuilt below.
      }
      verified.delete(root);
      await rm(root, { recursive: true, force: true });
      const files = snapshotSchema
        .parse(await input.fetchSnapshot())
        .map(({ path, mode, content }) => ({ path, mode, bytes: Buffer.from(content, "base64") }));
      if (
        files.reduce((n, f) => n + f.bytes.length, 0) > 64 * 1024 * 1024 ||
        files.some((f) => f.bytes.length > 16 * 1024 * 1024) ||
        pluginSnapshotDigest(files) !== input.digest
      )
        throw new Error("Plugin package digest mismatch or size limit exceeded");
      await mkdir(dirname(root), { recursive: true, mode: 0o700 });
      const stage = join(dirname(root), `.stage-${randomUUID()}`);
      try {
        // Re-read with the install loader's limits before publishing.
        await writePluginSnapshot(stage, files);
        await readVerifiedPluginSnapshot(stage, input.digest);
        try {
          await rename(stage, root);
        } catch (error) {
          if (!["EEXIST", "ENOTEMPTY"].includes(String((error as NodeJS.ErrnoException).code)))
            throw error;
        }
      } finally {
        await rm(stage, { recursive: true, force: true });
      }
      await readVerifiedPluginSnapshot(root, input.digest);
      verified.add(root);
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
      await writePluginSnapshot(root, files);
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
  const unlock = await cacheLock(stateDirectory);
  const leases: string[] = [];
  try {
    for (const digest of new Set(digests)) {
      if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("Invalid plugin digest");
      const directory = join(stateDirectory, "plugin-cache-references", digest);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const lease = join(directory, `${process.pid}-${randomUUID()}`);
      await writeFile(lease, "", { flag: "wx", mode: 0o600 });
      leases.push(lease);
    }
  } finally {
    await unlock();
  }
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

export async function cacheRunPlugins(input: {
  readonly plan: RunPluginsPlan;
  readonly stateDirectory: string;
  readonly signal: AbortSignal;
  readonly threadId: string;
}): Promise<CachedRunPlugins> {
  const cleanup = await retainPluginPackages(
    input.stateDirectory,
    input.plan.versions.map((v) => v.digest),
  );
  try {
    await prunePluginCache(input.stateDirectory);
    const skills: HarnessSkill[] = [];
    const directories: string[] = [];
    for (const version of input.plan.versions) {
      const root = await fetchPluginPackage({
        ...input,
        digest: version.digest,
        fetchSnapshot: async () => {
          const response = await fetch(`${input.plan.url}/${version.digest}`, {
            headers: { authorization: `Bearer ${input.plan.token}` },
            redirect: "error",
            signal: AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]),
          });
          if (!response.ok) throw new Error(`Plugin package fetch failed: ${response.status}`);
          return JSON.parse(
            Buffer.from(
              await readBoundedResponse(response, {
                maximumBytes: 96 * 1024 * 1024,
                sizeError: () => new Error("Plugin package too large"),
              }),
            ).toString("utf8"),
          ) as unknown;
        },
      });
      directories.push(root);
      for (const entry of await readdir(join(root, "skills"), { withFileTypes: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return [];
          throw error;
        },
      )) {
        if (
          entry.isDirectory() &&
          (await lstat(join(root, "skills", entry.name, "SKILL.md")).then(
            (s) => s.isFile(),
            () => false,
          ))
        )
          skills.push({
            plugin: version.name,
            localName: entry.name,
            fullName: `${version.name}:${entry.name}`,
            path: join(root, "skills", entry.name),
          });
      }
    }
    return {
      cleanup,
      digest: JSON.stringify(
        [...input.plan.versions].sort((a, b) => a.pluginId.localeCompare(b.pluginId)),
      ),
      directories: [...new Set(directories)],
      skills,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
