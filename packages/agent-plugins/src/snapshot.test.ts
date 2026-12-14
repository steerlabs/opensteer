import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { fixture } from "./loader.test-support.js";
import { readVerifiedPluginSnapshot, writePluginSnapshot } from "./loader.js";
import {
  pluginPackageManifest,
  pluginSnapshotDigest,
  PluginPackageMismatchError,
  restoreSnapshot,
  retryPluginFileOperation,
  snapshotManifestName,
} from "./snapshot.js";

const file = (path: string, mode = 0o600) => ({ path, mode, bytes: Buffer.from(path) });

test("the portable digest distinguishes execution but ignores other synthesized bits", () => {
  const files = [file("data"), file("bin/run", 0o755)];
  expect(pluginSnapshotDigest(files)).toBe(
    pluginSnapshotDigest([file("data", 0o444), file("bin/run", 0o100)]),
  );
  expect(pluginSnapshotDigest(files)).not.toBe(
    pluginSnapshotDigest([file("data"), file("bin/run")]),
  );
  expect(pluginPackageManifest([file("é"), file("z"), file("A")])).toMatch(
    /"path":"A".*"path":"z".*"path":"é"/u,
  );
});

test("Windows restores intent from canonical metadata and verifies the actual bytes", () =>
  fixture(async (root) => {
    const files = [file("data"), file("bin/run", 0o755)];
    const tree = join(root, "tree");
    await writePluginSnapshot(tree, files);
    const text = await readFile(join(tree, snapshotManifestName), "utf8");
    expect(text).toBe(pluginPackageManifest(files));
    const synthetic = [file("data", 0o666), file("bin/run", 0o444)];
    const restored = restoreSnapshot(synthetic, text, "win32");
    expect(pluginSnapshotDigest(restored)).toBe(pluginSnapshotDigest(files));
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
    await expect(readVerifiedPluginSnapshot(tree, pluginSnapshotDigest(files))).rejects.toThrow(
      PluginPackageMismatchError,
    );
  }));

test("a package survives a POSIX to Windows to POSIX round trip", () =>
  fixture(async (root) => {
    const files = [file("data"), file("bin/run", 0o755)];
    const digest = pluginSnapshotDigest(files);
    const tree = join(root, "windows");
    await writePluginSnapshot(tree, files, digest);
    await chmod(join(tree, "data"), 0o444);
    await chmod(join(tree, "bin/run"), 0o666);
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    let delivered;
    try {
      delivered = await readVerifiedPluginSnapshot(tree, digest);
      expect(delivered).toHaveLength(2);
      expect(pluginSnapshotDigest(delivered)).toBe(digest);
      await expect(readVerifiedPluginSnapshot(tree, "")).rejects.toThrow(
        PluginPackageMismatchError,
      );
    } finally {
      platform.mockRestore();
    }
    const next = join(root, "next");
    await writePluginSnapshot(next, delivered, digest);
    const restored = await readVerifiedPluginSnapshot(next, digest);
    expect(pluginPackageManifest(restored)).toBe(pluginPackageManifest(files));
  }));

test.skipIf(process.platform === "win32")(
  "POSIX checks the actual executable bit even with intact metadata",
  () =>
    fixture(async (root) => {
      const files = [file("bin/run", 0o755)];
      const tree = join(root, "tree");
      await writePluginSnapshot(tree, files);
      await chmod(join(tree, "bin/run"), 0o644);
      await expect(readVerifiedPluginSnapshot(tree, pluginSnapshotDigest(files))).rejects.toThrow(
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
  expect(() => pluginPackageManifest([file(path)])).toThrow(/Windows|reserved/u);
});

test.each([
  ["A", "a"],
  ["folder/A", "Folder/b"],
  ["Name", "name/file"],
  ["a/b", "a"],
  ["a", "a/b"],
])("rejects conflicting paths %s and %s", (a, b) => {
  expect(() => pluginPackageManifest([file(a), file(b)])).toThrow("collide");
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
