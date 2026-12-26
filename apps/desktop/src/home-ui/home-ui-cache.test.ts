import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createId, type DeploymentId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeUiBuildCache, HomeUiCacheError } from "./home-ui-cache.js";
import type { UiBuildFile, UiBuildId, UiBuildManifest } from "./home-ui-contract.js";

const homeA = createId("deployment") as DeploymentId;
const homeB = createId("deployment") as DeploymentId;

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { force: true, recursive: true })));
});

async function cacheDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-home-ui-cache-"));
  directories.push(directory);
  return directory;
}

const buildId = (n: number) =>
  `uib_00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as UiBuildId;

function build(n: number, contents: Record<string, string>) {
  const files: UiBuildFile[] = Object.entries(contents).map(([filePath, text]) => ({
    path: filePath,
    sha256: createHash("sha256").update(text).digest("hex"),
    sizeBytes: Buffer.byteLength(text),
    contentType: "application/octet-stream",
  }));
  const manifest: UiBuildManifest = { buildId: buildId(n), platform: "web", files };
  const fetch = vi.fn(async (file: UiBuildFile) => new TextEncoder().encode(contents[file.path]!));
  return { manifest, fetch };
}

const signal = () => new AbortController().signal;

describe("Home UI build cache", () => {
  it("stores verified files by sha256 and serves them by path", async () => {
    const cache = new HomeUiBuildCache({ directory: await cacheDirectory() });
    const { manifest, fetch } = build(1, {
      "index.html": "<div id=home></div>",
      "assets/app.js": "export {};",
      "assets/data.bin": "bytes",
    });
    const stored = await cache.store(homeA, manifest, fetch, { signal: signal() });
    expect(fetch).toHaveBeenCalledTimes(3);
    const script = stored.file("assets/app.js")!;
    expect(script.contentType).toBe("text/javascript; charset=utf-8");
    expect(path.basename(script.filePath)).toBe(manifest.files[1]!.sha256);
    // A type this app has no rule for is the Home's.
    expect(stored.file("assets/data.bin")!.contentType).toBe("application/octet-stream");
    expect(stored.file("missing.js")).toBeNull();
    expect((await cache.load(homeA, buildId(1)))?.buildId).toBe(buildId(1));
  });

  it("reuses a file another build already brought, fetching only what is new", async () => {
    const cache = new HomeUiBuildCache({ directory: await cacheDirectory() });
    const first = build(1, { "index.html": "one", "assets/vendor.js": "shared" });
    await cache.store(homeA, first.manifest, first.fetch, { signal: signal() });
    const second = build(2, { "index.html": "two", "assets/vendor.js": "shared" });
    await cache.store(homeA, second.manifest, second.fetch, { signal: signal() });
    expect(second.fetch.mock.calls.map(([file]) => file.path)).toEqual(["index.html"]);
    // A file named twice in one build with the same contents is fetched once.
    const third = build(3, { "index.html": "x", "copy.html": "x" });
    await cache.store(homeA, third.manifest, third.fetch, { signal: signal() });
    expect(third.fetch).toHaveBeenCalledOnce();
  });

  it("refuses a file that does not match its manifest, and keeps nothing of that build", async () => {
    const cache = new HomeUiBuildCache({ directory: await cacheDirectory() });
    const { manifest } = build(1, { "index.html": "good", "assets/app.js": "good js" });
    const tampered = vi.fn(async (file: UiBuildFile) =>
      new TextEncoder().encode(file.path === "assets/app.js" ? "evil js" : "good"),
    );
    await expect(
      cache.store(homeA, manifest, tampered, { signal: signal() }),
    ).rejects.toBeInstanceOf(HomeUiCacheError);
    expect(await cache.load(homeA, buildId(1))).toBeNull();
    const short = vi.fn(async () => new TextEncoder().encode("go"));
    await expect(cache.store(homeA, manifest, short, { signal: signal() })).rejects.toThrow(
      /does not match/u,
    );
    expect(await cache.load(homeA, buildId(1))).toBeNull();
  });

  it("stops the other downloads when one file fails, and ends after them", async () => {
    const directory = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory, concurrency: 2 });
    const { manifest } = build(1, { "a.js": "good a", "b.js": "good b", "c.js": "good c" });
    const [a, b] = manifest.files.map((file) => file.path);
    const steps: string[] = [];
    const fetch = async (file: UiBuildFile, stop: AbortSignal) => {
      steps.push(`asked ${file.path}`);
      if (file.path === a) return new TextEncoder().encode("evil a");
      // Still under way when the first file is refused, and only then told.
      await vi.waitFor(() => expect(stop.aborted).toBe(true));
      steps.push(`stopped ${file.path}`);
      throw stop.reason;
    };
    await expect(cache.store(homeA, manifest, fetch, { signal: signal() })).rejects.toThrow(
      `${a} does not match`,
    );
    // The two start side by side, in either order. Not the third file.
    expect(steps.slice(0, 2).sort()).toEqual([`asked ${a}`, `asked ${b}`]);
    expect(steps.slice(2)).toEqual([`stopped ${b}`]);
    expect(await readdir(path.join(directory, "blobs"))).toEqual([]);
  });

  it("refuses a build larger than it keeps before fetching anything", async () => {
    const cache = new HomeUiBuildCache({ directory: await cacheDirectory(), maximumBuildBytes: 4 });
    const { manifest, fetch } = build(1, { "index.html": "too large" });
    await expect(cache.store(homeA, manifest, fetch, { signal: signal() })).rejects.toBeInstanceOf(
      HomeUiCacheError,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the three most recently used builds and the pinned one, and their files only", async () => {
    const directory = await cacheDirectory();
    let now = 0;
    const cache = new HomeUiBuildCache({ directory, now: () => ++now });
    for (const n of [1, 2, 3]) {
      const next = build(n, { "index.html": `build ${n}`, "assets/vendor.js": "shared" });
      await cache.store(homeA, next.manifest, next.fetch, { signal: signal() });
    }
    // Using build 1 again makes build 2 the oldest.
    expect(await cache.load(homeA, buildId(1))).not.toBeNull();
    const fourth = build(4, { "index.html": "build 4", "assets/vendor.js": "shared" });
    await cache.store(homeA, fourth.manifest, fourth.fetch, { signal: signal() });
    expect(await cache.load(homeA, buildId(2))).toBeNull();
    for (const n of [1, 3, 4])
      expect(await cache.load(homeA, buildId(n)), String(n)).not.toBeNull();
    // Blobs: 3 index files and the shared vendor file.
    expect(await readdir(path.join(directory, "blobs"))).toHaveLength(4);

    const fifth = build(5, { "index.html": "build 5" });
    await cache.store(homeA, fifth.manifest, fifth.fetch, {
      signal: signal(),
      pinned: [{ deploymentId: homeA, buildId: buildId(3) }],
    });
    for (const n of [3, 4, 5])
      expect(await cache.load(homeA, buildId(n)), String(n)).not.toBeNull();
  });

  it("does not read a build whose files are gone, and drops a stray record", async () => {
    const directory = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory });
    const first = build(1, { "index.html": "one" });
    await cache.store(homeA, first.manifest, first.fetch, { signal: signal() });
    await rm(path.join(directory, "blobs", first.manifest.files[0]!.sha256));
    expect(await cache.load(homeA, buildId(1))).toBeNull();
    await writeFile(path.join(directory, "builds", "not-a-build.json"), "{}");
    const second = build(2, { "index.html": "two" });
    await cache.store(homeA, second.manifest, second.fetch, { signal: signal() });
    expect(await readdir(path.join(directory, "builds"))).not.toContain("not-a-build.json");
  });

  it("does not read a build whose file changed on disk at the same size, and fetches it again", async () => {
    const directory = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory });
    const first = build(1, { "index.html": "good", "assets/app.js": "export {};" });
    await cache.store(homeA, first.manifest, first.fetch, { signal: signal() });
    const blob = path.join(directory, "blobs", first.manifest.files[0]!.sha256);
    await writeFile(blob, "evil");
    expect(await cache.load(homeA, buildId(1))).toBeNull();
    // The bad file is gone; a store brings that one back and nothing else.
    first.fetch.mockClear();
    const restored = await cache.store(homeA, first.manifest, first.fetch, { signal: signal() });
    expect(first.fetch).toHaveBeenCalledExactlyOnceWith(first.manifest.files[0], expect.anything());
    expect(await readFile(restored.file("index.html")!.filePath, "utf8")).toBe("good");
    expect((await cache.load(homeA, buildId(1)))?.buildId).toBe(buildId(1));
  });

  it("deletes every same-size corrupted blob on load and verifies existing blobs during store", async () => {
    const directory = await cacheDirectory();
    const cache = new HomeUiBuildCache({ directory });
    const first = build(1, { "index.html": "good", "assets/app.js": "export {};" });
    await cache.store(homeA, first.manifest, first.fetch, { signal: signal() });
    const htmlBlob = path.join(directory, "blobs", first.manifest.files[0]!.sha256);
    const jsBlob = path.join(directory, "blobs", first.manifest.files[1]!.sha256);
    // Corrupt BOTH blobs at their exact original byte lengths.
    await writeFile(htmlBlob, "evil");
    await writeFile(jsBlob, "evil();   ");

    expect(await cache.load(homeA, buildId(1))).toBeNull();
    // Both corrupted blobs were deleted in one load pass.
    expect(await readdir(path.join(directory, "blobs"))).toEqual([]);

    // Now corrupt a shared blob and store a second build referencing it WITHOUT calling load() first.
    first.fetch.mockClear();
    await cache.store(homeA, first.manifest, first.fetch, { signal: signal() });
    await writeFile(jsBlob, "evil();   ");
    const second = build(2, { "index.html": "two!", "assets/app.js": "export {};" });
    const stored = await cache.store(homeA, second.manifest, second.fetch, { signal: signal() });
    // store() detected the same-size corruption on assets/app.js and re-fetched both files.
    expect(second.fetch.mock.calls.map(([file]) => file.path).sort()).toEqual([
      "assets/app.js",
      "index.html",
    ]);
    expect(await readFile(stored.file("assets/app.js")!.filePath, "utf8")).toBe("export {};");
  });

  it("isolates build records per Home when two Homes report the same buildId while sharing identical sha256 blobs", async () => {
    const directory = await cacheDirectory();
    let now = 0;
    const cache = new HomeUiBuildCache({ directory, keepBuilds: 2, now: () => ++now });
    const fromA = build(1, { "index.html": "<p>from Home A</p>", "assets/vendor.js": "shared" });
    const fromB = build(1, { "index.html": "<p>from Home B</p>", "assets/vendor.js": "shared" });

    await cache.store(homeA, fromA.manifest, fromA.fetch, { signal: signal() });
    // Home B has not cached build 1 yet; Home A's build record is never visible to Home B.
    expect(await cache.load(homeB, buildId(1))).toBeNull();

    await cache.store(homeB, fromB.manifest, fromB.fetch, { signal: signal() });
    // Home B fetched its own index.html and safely reused the content-addressed vendor blob.
    expect(fromB.fetch.mock.calls.map(([file]) => file.path)).toEqual(["index.html"]);

    const loadedA = await cache.load(homeA, buildId(1));
    const loadedB = await cache.load(homeB, buildId(1));
    expect(await readFile(loadedA!.file("index.html")!.filePath, "utf8")).toBe(
      "<p>from Home A</p>",
    );
    expect(await readFile(loadedB!.file("index.html")!.filePath, "utf8")).toBe(
      "<p>from Home B</p>",
    );

    // Evicting Home A's record keeps Home B's record and the shared vendor blob intact.
    const nextB = build(2, { "index.html": "<p>Home B v2</p>" });
    await cache.store(homeB, nextB.manifest, nextB.fetch, { signal: signal() });
    expect(await cache.load(homeA, buildId(1))).toBeNull();
    const stillB = await cache.load(homeB, buildId(1));
    expect(await readFile(stillB!.file("assets/vendor.js")!.filePath, "utf8")).toBe("shared");
  });
});
