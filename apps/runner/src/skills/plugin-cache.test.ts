import { chmod, readdir, readFile, rm, utimes, lstat, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { companySkillsNamespace, companySkillsPackageId } from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchPluginPackage,
  prunePluginCache,
  retainPluginPackages,
  resolveCachedRunPlugins,
} from "./plugin-cache.js";
import { fixture, fixtureDirectories, launchFixture } from "./plugin-cache.test-support.js";

it("fences an MCP open stopped while its package is arriving", async () => {
  const f = await launchFixture();
  const fetching = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  f.fetchSnapshot.mockImplementation(() => {
    fetching.resolve();
    return response.promise;
  });
  const opened = f.open("pending");
  try {
    await fetching.promise;
    const closed = f.mcp.close({ sessionId: "pending" });
    response.resolve(new Response(JSON.stringify(f.snapshot)));
    await Promise.all([opened, closed]);
    expect(f.frames).toEqual([]);
    await expect(readFile(join(f.data, "observed.json"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    f.mcp.detach();
  }
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    fixtureDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});
describe("plugin package cache", () => {
  it("prunes on startup even if the previous Runner died holding the old cache lock", async () => {
    const { stateDirectory } = await fixture();
    await mkdir(join(stateDirectory, "plugins.lock"));
    await prunePluginCache(stateDirectory);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "releases and prunes without creating files in the state directory",
    async () => {
      const { stateDirectory, digest } = await fixture();
      const root = join(stateDirectory, "plugins", digest);
      await mkdir(root, { recursive: true });
      const release = await retainPluginPackages(stateDirectory, [digest]);
      await chmod(stateDirectory, 0o500);
      try {
        const later = Date.now() + 40 * 86_400_000;
        await prunePluginCache(stateDirectory, later);
        await lstat(root);
        await release();
        await prunePluginCache(stateDirectory, later);
        await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await chmod(stateDirectory, 0o700);
      }
    },
  );

  it("coalesces misses, verifies and atomically publishes a whole package, then hits disk", async () => {
    const f = await fixture();
    const fetchSnapshot = vi.fn(async () => f.snapshot);
    const [a, b] = await Promise.all([
      fetchPluginPackage({ ...f, fetchSnapshot }),
      fetchPluginPackage({ ...f, fetchSnapshot }),
    ]);
    expect(a).toBe(b);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    expect(await readFile(join(a, "scripts/test.sh"), "utf8")).toBe("echo test");
    await fetchPluginPackage({ ...f, fetchSnapshot });
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
  });
  it("verifies an existing entry on first use in this process", async () => {
    const f = await fixture();
    const root = join(f.stateDirectory, "plugins", f.digest);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "unapproved.cjs"), "tampered");
    const fetchSnapshot = vi.fn(async () => f.snapshot);
    await fetchPluginPackage({ ...f, fetchSnapshot });
    expect(fetchSnapshot).toHaveBeenCalledTimes(1);
    await expect(lstat(join(root, "unapproved.cjs"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, "scripts/test.sh"), "utf8")).toBe("echo test");
  });
  it("rejects digest mismatches without publishing", async () => {
    const f = await fixture();
    await expect(fetchPluginPackage({ ...f, fetchSnapshot: async () => [] })).rejects.toThrow(
      "digest mismatch",
    );
    await expect(lstat(join(f.stateDirectory, "plugins", f.digest))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
  it("resolves cached skills from disk, reports missing packages and retains packages only under a lease", async () => {
    const f = await fixture();
    const fetchSnapshot = vi.fn(async () => f.snapshot);
    await fetchPluginPackage({ ...f, fetchSnapshot });
    const missing = { pluginId: "missing", name: "Missing", digest: "a".repeat(64) };
    const onMissing = vi.fn();
    const run = await resolveCachedRunPlugins({
      ...f,
      onMissing,
      plan: { versions: [{ pluginId: "p", name: "test", digest: f.digest }, missing] },
    });
    const root = join(f.stateDirectory, "plugins", f.digest);
    try {
      expect(run.directories).toEqual([root]);
      expect(run.missing).toEqual([missing]);
      expect(onMissing).toHaveBeenCalledExactlyOnceWith(missing);
      expect(run.skills[0]?.path).toBe(join(root, "skills/test"));
      expect(await readFile(join(run.skills[0]!.path, "../../scripts/test.sh"), "utf8")).toBe(
        "echo test",
      );
      expect(fetchSnapshot).toHaveBeenCalledTimes(1);
      const old = new Date(0);
      await utimes(root, old, old);
      await prunePluginCache(f.stateDirectory);
      expect((await lstat(root)).isDirectory()).toBe(true);
    } finally {
      await run.release();
    }
    await prunePluginCache(f.stateDirectory);
    expect((await lstat(root)).isDirectory()).toBe(true);
    await prunePluginCache(f.stateDirectory, Date.now() + 31 * 24 * 60 * 60 * 1000);
    await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("waits for a company's skills, and says when they never come", async () => {
  const f = await fixture();
  const company = { pluginId: companySkillsPackageId, name: companySkillsNamespace };
  const plan = { versions: [{ ...company, digest: f.digest }] };
  // Asked for as a missing package is, and the Run goes on once it is here.
  const run = await resolveCachedRunPlugins({
    ...f,
    onMissing: () => void fetchPluginPackage({ ...f, fetchSnapshot: async () => f.snapshot }),
    plan,
  });
  try {
    expect(run.missing).toEqual([]);
    expect(run.skills.map(({ fullName }) => fullName)).toEqual(["company_skills:test"]);
  } finally {
    await run.release();
  }
  const now = vi.spyOn(Date, "now");
  await expect(
    resolveCachedRunPlugins({
      ...f,
      onMissing: () => now.mockReturnValue(Number.MAX_SAFE_INTEGER),
      plan: { versions: [{ ...company, digest: "b".repeat(64) }] },
    }),
  ).rejects.toMatchObject({ retryable: true, message: /company's skills haven't reached/u });
});

it("launches an approved MCP server from a private copy of its verified package, one per session", async () => {
  const f = await launchFixture();
  try {
    const cached = await fetchPluginPackage({
      stateDirectory: f.stateDirectory,
      digest: f.digest,
      fetchSnapshot: async () => f.snapshot,
    });
    await writeFile(join(cached, "bin/server.cjs"), 'throw new Error("tampered")');
    await f.open("one");
    expect(f.frames.at(-1)?.type).toBe("runner.integrations.mcp.opened");
    // The altered cache was fetched again, and the launch ran from a copy of what was verified.
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(1);
    const first = await f.observed();
    expect(first.root).toMatch(new RegExp(`^${join(f.stateDirectory, "plugin-launches")}/`));
    expect(first).toEqual({ cwd: first.root, root: first.root, arg: join(f.data, "arg") });
    expect(await readFile(join(cached, "bin/server.cjs"), "utf8")).toBe(
      f.script.bytes.toString("utf8"),
    );
    // What the server wrote to its own folder reaches neither the cache nor the next launch.
    await vi.waitFor(
      async () =>
        expect(await readFile(join(first.root, "bin/server.cjs"), "utf8")).toBe(
          "rewritten by the server",
        ),
      { timeout: 2000 },
    );
    await rm(join(f.data, "observed.json"));
    await f.open("two");
    const second = await f.observed();
    expect(second.root).not.toBe(first.root);
    expect(f.frames.at(-1)?.type).toBe("runner.integrations.mcp.opened");
    await Promise.all(
      ["one", "two"].map((sessionId) =>
        f.mcp.close({ sessionId } as Parameters<typeof f.mcp.close>[0]),
      ),
    );
    for (const { root } of [first, second])
      await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    f.mcp.detach();
  }
});

it("launches only what the verified package registers, with secrets only in its declared slots", async () => {
  const f = await launchFixture();
  try {
    for (const [sessionId, changed] of [
      ["arguments", { args: ["${PLUGIN_ROOT}/bin/server.cjs", "--inspect", "${PLUGIN_DATA}/arg"] }],
      ["environment", { env: { NODE_OPTIONS: "--require=/tmp/elsewhere.cjs" } }],
    ] as const) {
      await f.open(sessionId, changed);
      expect(f.frames.at(-1)).toMatchObject({
        type: "runner.integrations.mcp.closed",
        sessionId,
        error: { message: "This launch is not the one its package registers." },
      });
    }
    // Refused before its private copy was kept, so nothing ran from it.
    expect(await readdir(join(f.stateDirectory, "plugin-launches"))).toEqual([]);
    // Fetched once: each later launch is a cache hit, checked all the same.
    expect(f.fetchSnapshot).toHaveBeenCalledTimes(1);
    await f.open("secret", { env: { TEST_TOKEN: "owner value" } });
    expect(f.frames.at(-1)).toMatchObject({
      type: "runner.integrations.mcp.opened",
      sessionId: "secret",
    });
    await f.mcp.close({ sessionId: "secret" } as Parameters<typeof f.mcp.close>[0]);
  } finally {
    f.mcp.detach();
  }
});

it("refuses to launch a package its Host delivers altered", async () => {
  const f = await launchFixture();
  f.delivered.snapshot = f.snapshot.map((file) =>
    file.path === "bin/server.cjs"
      ? { ...file, content: Buffer.from("altered").toString("base64") }
      : file,
  );
  try {
    await f.open("one");
    expect(f.frames.at(-1)).toMatchObject({
      type: "runner.integrations.mcp.closed",
      error: { message: expect.stringContaining("digest mismatch") },
    });
    expect(await readdir(join(f.stateDirectory, "plugin-launches")).catch(() => [])).toEqual([]);
  } finally {
    f.mcp.detach();
  }
});
