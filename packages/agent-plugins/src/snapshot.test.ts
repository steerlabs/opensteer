import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, test, vi } from "vitest";
import { fixture } from "./loader.test-support.js";
import { readVerifiedPluginSnapshot, storePluginSnapshot, writePluginSnapshot } from "./loader.js";
import {
  namesFilesWithoutFormat,
  pluginPackageManifest,
  portableSnapshotFormat,
  type SnapshotFile,
  pluginSnapshotDigest,
  PluginPackageMismatchError,
  restoreSnapshot,
  retryPluginFileOperation,
  snapshotManifestName,
} from "./snapshot.js";

const file = (path: string, mode = 0o600) => ({ path, mode, bytes: Buffer.from(path) });
const portableManifest = (files: readonly SnapshotFile[]) =>
  pluginPackageManifest(files, portableSnapshotFormat);
const portableDigest = (files: readonly SnapshotFile[]) =>
  pluginSnapshotDigest(files, portableSnapshotFormat);

test("a digest from before formats names its files in each order it was made in, and no others", () => {
  const digest = (paths: readonly string[]) => {
    const hash = createHash("sha256");
    for (const path of paths) hash.update(`${path}\0${0o600}\0`).update(path);
    return hash.digest("hex");
  };
  const files = ["bin.txt", "a.txt", "bin/server.txt", "B.txt"].map((path) => file(path));
  for (const paths of [
    // By language, folder by folder and by whole path; then by code unit.
    ["a.txt", "B.txt", "bin/server.txt", "bin.txt"],
    ["a.txt", "B.txt", "bin.txt", "bin/server.txt"],
    ["B.txt", "a.txt", "bin/server.txt", "bin.txt"],
    ["B.txt", "a.txt", "bin.txt", "bin/server.txt"],
  ]) {
    expect(namesFilesWithoutFormat(files, digest(paths)), String(paths)).toBe(true);
    expect(namesFilesWithoutFormat(files.slice(1), digest(paths))).toBe(false);
  }
  expect(namesFilesWithoutFormat(files, pluginSnapshotDigest(files))).toBe(true);
});

test.skipIf(process.platform === "win32")(
  "new POSIX packages retain the exact raw modes, paths and digests from 14064d1b82",
  () =>
    fixture(async (root, load) => {
      const files = [file("data:1", 0o751), file("aux.txt")];
      expect(pluginSnapshotDigest(files)).toBe(
        "e6a1397639e54b6aa98012ac2a26a6ff342d08dc9867eb1429c535f2336a3137",
      );
      for (const { path, mode, bytes } of files) {
        await writeFile(join(root, path), bytes);
        await chmod(join(root, path), mode);
      }
      await writeFile(join(root, snapshotManifestName), "regular");
      await chmod(join(root, snapshotManifestName), 0o644);
      const { root: stored } = await load({ name: "example", launch: { command: "node" } });
      expect(basename(stored)).toBe(
        "1e5200101ff22e66ddd156c9c9f5ae9f9dbed72e0cd1401bc581655c63ab3dcb",
      );
      expect(await readFile(join(stored, snapshotManifestName), "utf8")).toBe("regular");
      expect(await readVerifiedPluginSnapshot(stored, basename(stored))).toEqual(
        expect.arrayContaining(files),
      );
    }),
);

test("Windows restores exact package/2 modes without changing the digest sent to a legacy Runner", () =>
  fixture(async (root) => {
    const files = [file("data", 0o640), file("run", 0o751)];
    const digest = pluginSnapshotDigest(files);
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const tree = await storePluginSnapshot(
        root,
        files.map((f) => ({ ...f, bytes: Buffer.from(f.bytes) })),
      );
      expect(basename(tree)).toBe(digest);
      const delivered = await readVerifiedPluginSnapshot(tree, digest);
      expect(delivered).toEqual(expect.arrayContaining(files));
      expect(pluginSnapshotDigest(delivered)).toBe(digest);
      expect(() => pluginSnapshotDigest([file("aux.txt")])).toThrow("Windows");
    } finally {
      platform.mockRestore();
    }
  }));

test("portable snapshots use the same digest and path checks on Linux and Windows", () =>
  fixture(async (root) => {
    const files = [file("data", 0o666), file("bin/run", 0o755)];
    const tree = await storePluginSnapshot(root, files, portableSnapshotFormat);
    const stored = await readVerifiedPluginSnapshot(tree, basename(tree));
    for (const os of ["linux", "win32"] as const) {
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue(os);
      try {
        expect(portableDigest([file("bin/run", 0o700), file("data", 0o600)])).toBe(basename(tree));
        expect(portableDigest(stored)).toBe(basename(tree));
        for (const path of ["aux.txt", "data:1"])
          await expect(
            storePluginSnapshot(root, [file(path)], portableSnapshotFormat),
          ).rejects.toThrow("Windows");
      } finally {
        platform.mockRestore();
      }
    }
  }));

test("the portable digest distinguishes execution but ignores other synthesized bits", () => {
  const files = [file("data"), file("bin/run", 0o755)];
  expect(JSON.parse(portableManifest(files))).toMatchObject({
    format: "opensteer.plugin-snapshot/2",
    files: [
      { path: "bin/run", executable: true },
      { path: "data", executable: false },
    ],
  });
  expect(portableDigest(files)).toBe(portableDigest([file("data", 0o444), file("bin/run", 0o100)]));
  expect(portableDigest(files)).not.toBe(portableDigest([file("data"), file("bin/run")]));
  expect(portableManifest([file("é"), file("z"), file("A")])).toMatch(
    /"path":"A".*"path":"z".*"path":"é"/u,
  );
});

test("Windows restores intent from canonical metadata and verifies the actual bytes", () =>
  fixture(async (root) => {
    const files = [file("data"), file("bin/run", 0o755)];
    const tree = join(root, "tree");
    await writePluginSnapshot(tree, files, portableDigest(files));
    const text = await readFile(join(tree, snapshotManifestName), "utf8");
    expect(text).toBe(portableManifest(files));
    const synthetic = [file("data", 0o666), file("bin/run", 0o444)];
    const restored = restoreSnapshot(synthetic, text, "win32");
    expect(portableDigest(restored)).toBe(portableDigest(files));
    expect(() => restoreSnapshot(synthetic, text, "linux")).toThrow(PluginPackageMismatchError);
    expect(() => restoreSnapshot([synthetic[0]!], text, "win32")).toThrow(
      PluginPackageMismatchError,
    );
    expect(() => restoreSnapshot([...synthetic, file("extra")], text, "win32")).toThrow(
      PluginPackageMismatchError,
    );
    synthetic[0]!.bytes.fill(1);
    expect(() => restoreSnapshot(synthetic, text, "win32")).toThrow(PluginPackageMismatchError);
    await writeFile(
      join(tree, snapshotManifestName),
      text.replace('"executable":true', '"executable":false'),
    );
    await expect(readVerifiedPluginSnapshot(tree, portableDigest(files))).rejects.toThrow(
      PluginPackageMismatchError,
    );
  }));

test("a package survives a POSIX to Windows to POSIX round trip", () =>
  fixture(async (root) => {
    const files = [file("data"), file("bin/run", 0o755)];
    const digest = portableDigest(files);
    const tree = join(root, "windows");
    await writePluginSnapshot(tree, files, digest);
    await chmod(join(tree, "data"), 0o444);
    await chmod(join(tree, "bin/run"), 0o666);
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    let delivered;
    try {
      delivered = await readVerifiedPluginSnapshot(tree, digest);
      expect(delivered).toHaveLength(2);
      expect(portableDigest(delivered)).toBe(digest);
      await expect(readVerifiedPluginSnapshot(tree, "")).rejects.toThrow(
        PluginPackageMismatchError,
      );
    } finally {
      platform.mockRestore();
    }
    const next = join(root, "next");
    await writePluginSnapshot(next, delivered, digest);
    const restored = await readVerifiedPluginSnapshot(next, digest);
    expect(portableManifest(restored)).toBe(portableManifest(files));
  }));

test.skipIf(process.platform === "win32")(
  "POSIX checks the actual executable bit even with intact metadata",
  () =>
    fixture(async (root) => {
      const files = [file("bin/run", 0o755)];
      const tree = join(root, "tree");
      await writePluginSnapshot(tree, files, portableDigest(files));
      await chmod(join(tree, "bin/run"), 0o644);
      await expect(readVerifiedPluginSnapshot(tree, portableDigest(files))).rejects.toThrow(
        PluginPackageMismatchError,
      );
    }),
);

test.each([
  "NUL",
  "aux.txt",
  "nested/COM1.foo",
  "CONIN$",
  "ConOut$.log",
  "cOm³",
  "LPT²",
  "prn .bar",
  "name.",
  "dir /file",
  "foo:bar",
  "<a>",
  'a"b',
  "a*b",
  "a?b",
  "a|b",
  "a\u001fb",
  "x".repeat(256),
  snapshotManifestName.toUpperCase(),
  snapshotManifestName + "/x",
])("rejects nonportable path %j", (path) => {
  expect(() => portableManifest([file(path)])).toThrow(/Windows|reserved/u);
});

test.each([
  ["A", "a"],
  ["folder/A", "Folder/b"],
  ["Name", "name/file"],
  ["a/b", "a"],
  ["a", "a/b"],
])("rejects conflicting paths %s and %s", (a, b) => {
  expect(() => portableManifest([file(a), file(b)])).toThrow("collide");
});

test
  .skipIf(process.platform === "win32")
  .each(["opensteer.plugin-package/1", "opensteer.plugin-package/2"])(
  "reads and rematerializes pinned %s, including legacy POSIX names",
  (format) =>
    fixture(async (root) => {
      const files = [file("aux.txt"), file("run", 0o755)];
      const sha256 = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
      const digest = sha256(
        canonicalJson({
          format,
          files: files.map(({ bytes, mode, path }) => ({
            mode,
            path,
            size: bytes.length,
            sha256: sha256(bytes),
          })),
        }),
      );
      const tree = join(root, "old");
      await mkdir(tree);
      for (const { path, mode, bytes } of files) {
        await writeFile(join(tree, path), bytes);
        await chmod(join(tree, path), mode);
      }
      const verified = await readVerifiedPluginSnapshot(tree, digest);
      const copy = join(root, "launch");
      await writePluginSnapshot(copy, verified, digest);
      expect(await readVerifiedPluginSnapshot(copy, digest)).toEqual(expect.arrayContaining(files));
      await chmod(join(tree, "run"), 0o700);
      await expect(readVerifiedPluginSnapshot(tree, digest)).rejects.toThrow(
        PluginPackageMismatchError,
      );
    }),
);

test("only Windows retries temporary file holds", async () => {
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  try {
    const held = (code: string) => Object.assign(new Error("held"), { code });
    const work = vi
      .fn()
      .mockRejectedValueOnce(held("EPERM"))
      .mockRejectedValueOnce(held("EACCES"))
      .mockRejectedValueOnce(held("EBUSY"))
      .mockResolvedValue("done");
    expect(await retryPluginFileOperation(work)).toBe("done");
    expect(work).toHaveBeenCalledTimes(4);
    work.mockRejectedValueOnce(held("EINVAL"));
    await expect(retryPluginFileOperation(work)).rejects.toMatchObject({ code: "EINVAL" });
    platform.mockReturnValue("linux");
    work.mockRejectedValueOnce(held("EPERM"));
    await expect(retryPluginFileOperation(work)).rejects.toMatchObject({ code: "EPERM" });
  } finally {
    platform.mockRestore();
  }
});
