import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { HostBuildFiles, type HostSource } from "./host-builds.js";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const bundle = (name: string) => JSON.stringify({ modules: { "app.js": name }, migrations: [] });

let directory: string;
let files: HostBuildFiles;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "host-builds-"));
  files = new HostBuildFiles(directory);
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const ago = async (path: string, ms: number) => {
  const then = new Date(Date.now() - ms);
  await utimes(path, then, then);
};

describe("HostBuildFiles", () => {
  it("stores a build under the digest of its bytes and reads it back verified", async () => {
    const text = bundle("one");
    const digest = sha256(text);
    await files.putBuild(digest, text);
    expect(files.buildPath(digest)).toBe(join(directory, "builds", `${digest}.js`));
    expect(await files.readBuild(digest)).toBe(text);
    expect((await stat(files.buildPath(digest))).mode & 0o077).toBe(0);
  });

  it("refuses a build whose bytes are not its digest, and digests that are not lowercase hex", async () => {
    await expect(files.putBuild(sha256("other"), bundle("one"))).rejects.toThrow(/match/u);
    await expect(files.putBuild("A".repeat(64), "x")).rejects.toThrow(/64 lowercase hex/u);
    expect(() => files.buildPath("../../etc/passwd")).toThrow(/64 lowercase hex/u);
    expect(await readdir(join(directory, "builds")).catch(() => [])).toEqual([]);
  });

  it("reads a build whose bytes changed on disk as missing, and replaces it when stored again", async () => {
    const text = bundle("one");
    const digest = sha256(text);
    await files.putBuild(digest, text);
    await writeFile(files.buildPath(digest), bundle("tampered"));
    expect(await files.readBuild(digest)).toBeNull();
    await files.putBuild(digest, text);
    expect(await files.readBuild(digest)).toBe(text);
    expect(await files.readBuild(sha256("never stored"))).toBeNull();
  });

  it("stores a source snapshot by the digest of its canonical JSON", async () => {
    const source: HostSource = {
      packageJson: { name: "p", dependencies: { apps: "^2.0.0" } },
      files: { "index.ts": "export {}", "logo.png": { encoding: "base64", content: "AAE=" } },
    };
    const digest = await files.putSource(source);
    expect(digest).toBe(sha256(canonicalJson(source)));
    // The same source in another key order is the same snapshot.
    expect(await files.putSource({ files: source.files, packageJson: source.packageJson })).toBe(
      digest,
    );
    expect(await files.readSource(digest)).toEqual(source);
    await writeFile(files.sourcePath(digest), "{}");
    expect(await files.readSource(digest)).toBeNull();
  });

  it("collects unreferenced files past the grace and keeps referenced, young and foreign ones", async () => {
    const kept = bundle("kept");
    const old = bundle("old");
    const young = bundle("young");
    for (const text of [kept, old, young]) await files.putBuild(sha256(text), text);
    const source = await files.putSource({ files: { "index.ts": "" }, packageJson: {} });
    const orphanSource = await files.putSource({ files: { "a.ts": "" }, packageJson: {} });
    const temporary = join(
      directory,
      "builds",
      `${sha256(old)}.js.tmp-123e4567-e89b-42d3-a456-426614174000`,
    );
    await writeFile(temporary, "partial");
    await writeFile(join(directory, "builds", "README"), "not ours");
    for (const path of [
      files.buildPath(sha256(kept)),
      files.buildPath(sha256(old)),
      files.sourcePath(source),
      files.sourcePath(orphanSource),
      temporary,
      join(directory, "builds", "README"),
    ])
      await ago(path, 60 * 60_000);

    const forgotten: Date[] = [];
    await files.collectGarbage({
      deleteUnreferencedBuilds: async (before) => {
        forgotten.push(before);
        return [sha256(old)];
      },
      referencedDigests: async () => ({ builds: [sha256(kept)], sources: [source] }),
    });

    expect(forgotten).toHaveLength(1);
    expect(Date.now() - forgotten[0]!.getTime()).toBeGreaterThanOrEqual(10 * 60_000);
    expect((await readdir(join(directory, "builds"))).sort()).toEqual(
      [`${sha256(kept)}.js`, `${sha256(young)}.js`, "README"].sort(),
    );
    expect(await readdir(join(directory, "sources"))).toEqual([`${source}.json`]);
  });

  it("asks the store nothing where the host never started", async () => {
    const asked: string[] = [];
    await files.collectGarbage({
      deleteUnreferencedBuilds: async () => {
        asked.push("delete");
        return [];
      },
      referencedDigests: async () => {
        asked.push("referenced");
        return { builds: [], sources: [] };
      },
    });
    expect(asked).toEqual([]);
    // Where it did, even with no file yet, unreferenced builds are forgotten.
    await mkdir(join(directory, "builds"));
    await files.collectGarbage({
      deleteUnreferencedBuilds: async () => {
        asked.push("delete");
        return [];
      },
      referencedDigests: async () => {
        asked.push("referenced");
        return { builds: [], sources: [] };
      },
    });
    expect(asked).toEqual(["delete", "referenced"]);
  });

  it("counts a build stored again as new, so the collector waits for its version", async () => {
    const text = bundle("again");
    const digest = sha256(text);
    await files.putBuild(digest, text);
    await ago(files.buildPath(digest), 60 * 60_000);
    await files.putBuild(digest, text);
    await files.collectGarbage({
      deleteUnreferencedBuilds: async () => [],
      referencedDigests: async () => ({ builds: [], sources: [] }),
    });
    expect(await files.readBuild(digest)).toBe(text);
  });
});
