import { mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { pluginSnapshotDigest } from "@opensteer/agent-plugins";
import { type HostPluginsSync } from "@opensteer/protocol";
import {
  createHostTransport,
  HostTransportError,
  type HostTransport,
} from "@opensteer/runner-client";
import { fixture, fixtureDirectories } from "./plugin-cache.test-support.js";
import { fetchPluginPackage, resolveCachedRunPlugins } from "./plugin-cache.js";
import { PluginSyncManager } from "./plugin-sync.js";

const host = createHostTransport({
  mode: "development",
  hostOrigin: new URL("https://host.example"),
});
const version = (digest: string) => ({ digest, pluginId: digest, name: "Test" });
const sync = (digests: readonly string[], token = "sync-token", expiration = Date.now() + 60_000) =>
  ({
    type: "host.plugins.sync",
    manifestId: token,
    chunkIndex: 0,
    chunkCount: 1,
    token,
    tokenExpiresAt: new Date(expiration).toISOString(),
    versions: digests.map(version),
  }) as HostPluginsSync;

afterEach(async () => {
  await Promise.all(
    fixtureDirectories.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

it("downloads two at a time, coalesces ensures, prunes after sync, and releases the desired lease", async () => {
  const cached = await fixture();
  const obsolete = "f".repeat(64);
  const obsoleteRoot = join(cached.stateDirectory, "plugins", obsolete);
  const digests = new Map(
    Array.from({ length: 3 }, (_, i) => {
      const file = { path: "file.txt", mode: 0o600, bytes: Buffer.from(String(i)) };
      return [
        pluginSnapshotDigest([file]),
        [{ path: file.path, mode: file.mode, content: file.bytes.toString("base64") }],
      ] as const;
    }),
  );
  await fetchPluginPackage({ ...cached, fetchSnapshot: async () => cached.snapshot });
  const cachedRoot = join(cached.stateDirectory, "plugins", cached.digest);
  // The sync keeps its offered packages and prunes an old unreferenced entry.
  const old = new Date(0);
  await mkdir(obsoleteRoot);
  await Promise.all([utimes(obsoleteRoot, old, old), utimes(cachedRoot, old, old)]);
  const opened: Array<PromiseWithResolvers<void>> = [];
  const fetch = vi.fn<HostTransport["fetch"]>(async (path, init) => {
    expect(init?.headers).toEqual({ authorization: "Bearer sync-token" });
    const digest = path.split("/").at(-1)!;
    expect(path).toBe(`/internal/v1/plugin-cache/${digest}`);
    const ready = Promise.withResolvers<void>();
    opened.push(ready);
    await ready.promise;
    return Response.json(digests.get(digest));
  });
  const manager = new PluginSyncManager({
    hostTransport: { ...host, fetch },
    stateDirectory: cached.stateDirectory,
    requestSync: vi.fn(),
  });
  try {
    const desired = [cached.digest, ...digests.keys()];
    manager.apply(sync(desired));
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    for (const digest of desired) manager.ensure(digest);
    expect(fetch).toHaveBeenCalledTimes(2);
    opened[0]!.resolve();
    await vi.waitFor(() => expect(opened).toHaveLength(3));
    for (const item of opened) item.resolve();
    await vi.waitFor(async () => {
      const result = await resolveCachedRunPlugins({
        plan: { versions: desired.map(version) },
        stateDirectory: cached.stateDirectory,
      });
      await result.release();
      expect(result.missing).toEqual([]);
      await expect(stat(obsoleteRoot)).rejects.toMatchObject({ code: "ENOENT" });
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(
      await readdir(join(cached.stateDirectory, "plugin-cache-references", cached.digest)),
    ).toHaveLength(1);
  } finally {
    for (const item of opened) item.resolve();
    await manager.close();
  }
  expect(
    await readdir(join(cached.stateDirectory, "plugin-cache-references", cached.digest)),
  ).toEqual([]);
});

it("applies a manifest of 131 versions only after all of its chunks arrive", async () => {
  const { stateDirectory } = await fixture();
  const digests = Array.from({ length: 131 }, (_, i) => i.toString(16).padStart(64, "0"));
  const manifest = { ...sync(digests), chunkCount: 2 };
  const fetch = vi.fn<HostTransport["fetch"]>(async () => {
    throw new Error("unavailable test package");
  });
  const manager = new PluginSyncManager({
    hostTransport: { ...host, fetch },
    stateDirectory,
    requestSync: vi.fn(),
  });
  try {
    manager.apply({ ...manifest, manifestId: "superseded", versions: [version("f".repeat(64))] });
    manager.apply({ ...manifest, chunkIndex: 1, versions: manifest.versions.slice(128) });
    manager.apply({ ...manifest, chunkIndex: 1, versions: [version("e".repeat(64))] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetch).not.toHaveBeenCalled();

    manager.apply({ ...manifest, versions: manifest.versions.slice(0, 128) });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(digests.length), { timeout: 4_000 });
    expect(fetch.mock.calls.map(([route]) => route.split("/").at(-1)).sort()).toEqual(digests);
  } finally {
    await manager.close();
  }
});

it.each([false, true])("refreshes once after a 404 (digest missing: %s)", async (missing) => {
  const { stateDirectory, digest, snapshot } = await fixture();
  const logger = { error: vi.fn(), info: vi.fn() };
  const fetch = vi.fn<HostTransport["fetch"]>(async (route, init) => {
    if (!missing && new Headers(init?.headers).get("authorization") === "Bearer refreshed")
      return Response.json(snapshot);
    throw new HostTransportError({
      kind: "refused",
      origin: host.origin.origin,
      method: "GET",
      route,
      status: 404,
    });
  });
  const requestSync = vi.fn(() => {
    manager.apply(sync([digest], "refreshed"));
  });
  const manager = new PluginSyncManager({
    hostTransport: { ...host, fetch },
    stateDirectory,
    requestSync,
    logger,
  });
  try {
    manager.apply(sync([digest]));
    const path = join(stateDirectory, "plugins", digest);
    if (missing) {
      await vi.waitFor(() => expect(logger.error).toHaveBeenCalledTimes(2));
      await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await vi.waitFor(async () => expect((await stat(path)).isDirectory()).toBe(true));
    }
    expect(requestSync).toHaveBeenCalledTimes(1);
    expect(
      fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("authorization")),
    ).toEqual(["Bearer sync-token", "Bearer refreshed"]);
  } finally {
    await manager.close();
  }
});

it("requests a new sync once for a burst of 401s and aborts downloads on close", async () => {
  const { stateDirectory, digest } = await fixture();
  const rejected = Promise.withResolvers<void>();
  const downloading = Promise.withResolvers<AbortSignal>();
  const requestSync = vi.fn();
  const fetch = vi.fn<HostTransport["fetch"]>(async (route, init) => {
    if (init?.headers && new Headers(init.headers).get("authorization") === "Bearer current") {
      const signal = init.signal!;
      downloading.resolve(signal);
      return new Promise<Response>((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
    }
    await rejected.promise;
    throw new HostTransportError({
      kind: "refused",
      origin: host.origin.origin,
      method: "GET",
      route,
      status: 401,
    });
  });
  const manager = new PluginSyncManager({
    hostTransport: { ...host, fetch },
    stateDirectory,
    requestSync,
  });
  try {
    manager.apply(sync([digest, "b".repeat(64)]));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    rejected.resolve();
    await vi.waitFor(() => expect(requestSync).toHaveBeenCalledTimes(1));
    manager.apply(sync([digest], "current"));
    const signal = await downloading.promise;
    expect(signal.aborted).toBe(false);
    await manager.close();
    expect(signal.aborted).toBe(true);
    expect(requestSync).toHaveBeenCalledTimes(1);
    await expect(stat(join(stateDirectory, "plugins", digest))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    rejected.resolve();
    await manager.close();
  }
});

it("requests a sync for missing or expired credentials without fetching packages", async () => {
  const { stateDirectory, digest } = await fixture();
  const requestSync = vi.fn();
  const fetch = vi.fn();
  const manager = new PluginSyncManager({
    hostTransport: { ...host, fetch },
    stateDirectory,
    requestSync,
  });
  try {
    manager.ensure(digest);
    manager.apply(sync([digest], "expired", Date.now() - 1));
    manager.ensure(digest);
    await vi.waitFor(async () =>
      expect(await readdir(join(stateDirectory, "plugin-cache-references", digest))).toHaveLength(
        1,
      ),
    );
    expect(requestSync).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await manager.close();
  }
});
