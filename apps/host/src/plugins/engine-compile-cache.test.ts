import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi, type TestContext } from "vitest";
import { PluginService } from "./plugin-service.js";

vi.mock("./engine-storage.js", () => ({ engineActiveVersions: async () => new Map() }));
vi.mock("./engine-resources.js", async (original) => ({
  ...(await original<typeof import("./engine-resources.js")>()),
  pluginEngineUnavailableReason: async () => undefined,
}));

// Ask a real Node child whether the cache was enabled before its entry module loaded.
async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "plugin-compile-"));
  context.onTestFinished(() => rm(directory, { recursive: true, force: true }));
  vi.stubEnv("NODE_COMPILE_CACHE", undefined);
  vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", undefined);
  context.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const entry = join(directory, "engine.mjs");
  await writeFile(
    entry,
    `import { getCompileCacheDir } from "node:module";
    const pid = process.pid;
    process.on("message", ({ type, id, operation }) => {
      if (type === "init") {
        process.send({ type: "diagnostic", phase: "cache", detail: getCompileCacheDir() });
        process.send({ type: "ready", pid, startupMs: 0 });
      }
      if (type === "request") process.send({ type: "result", id, operation, result: { pid, rss: 1, startupMs: 0 } });
      if (type === "stop") process.disconnect();
    });`,
  );
  const start = async (releaseVersion = "1.0.0") => {
    let cache: string | undefined;
    const service = new PluginService({
      releaseVersion,
      processEntry: pathToFileURL(entry),
      databaseUrl: "postgres://unused.invalid/unused",
      dataDirectory: directory,
      owner: "owner",
      origin: "https://fixture.invalid",
      credentialKey: new Uint8Array(32),
      onDiagnostic: (phase, detail) => {
        if (phase === "cache") cache = detail;
      },
    });
    try {
      const health = await service.health({}, { caller: "owner", mode: "automatic" });
      expect(health.pid).toBeGreaterThan(0);
    } finally {
      await service.close();
    }
    return cache;
  };
  return { directory, start };
}

it("reuses a private cache for the same release and isolates the next release", async (context) => {
  const { directory, start } = await fixture(context);
  const first = await start();
  assert(typeof first === "string");
  expect(first.startsWith(directory)).toBe(true);
  expect((await readdir(first)).length).toBeGreaterThan(0);
  if (process.platform !== "win32") expect((await stat(dirname(first))).mode & 0o777).toBe(0o700);
  expect(await start()).toBe(first);
  const next = await start("1.0.1");
  assert(typeof next === "string");
  expect(next).not.toBe(first);
});

it("allows two engines to populate the same empty release cache", async (context) => {
  const { start } = await fixture(context);
  const [a, b] = await Promise.all([start(), start()]);
  assert(typeof a === "string");
  expect(b).toBe(a);
  expect((await readdir(a)).length).toBeGreaterThan(0);
});

it("starts when the cache path is a file", async (context) => {
  const { start } = await fixture(context);
  const cache = await start();
  assert(typeof cache === "string");
  const path = dirname(cache);
  await rm(path, { recursive: true });
  await writeFile(path, "unavailable");
  expect(await start()).toBeUndefined();
});

it("starts with corrupt compile cache entries", async (context) => {
  const { start } = await fixture(context);
  const cache = await start();
  assert(typeof cache === "string");
  const entries = await readdir(cache);
  expect(entries.length).toBeGreaterThan(0);
  for (const file of entries) await writeFile(join(cache, file), "broken");
  await start();
});

it.skipIf(process.platform === "win32").for([
  ["unreadable", 0o000],
  ["unwritable", 0o500],
] as const)("starts when the compile cache is %s", async ([, mode], context) => {
  const { start } = await fixture(context);
  const cache = await start();
  assert(typeof cache === "string");
  if (mode === 0o500) {
    for (const file of await readdir(cache)) await rm(join(cache, file));
  }
  await chmod(cache, mode);
  try {
    await start();
  } finally {
    await chmod(cache, 0o700);
  }
});

it("honors Node's compile cache opt-out", async (context) => {
  const { start } = await fixture(context);
  vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", "1");
  expect(await start()).toBeUndefined();
});
