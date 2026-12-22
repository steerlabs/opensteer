import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  lstat,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { buildBlockMap } from "app-builder-lib/out/targets/blockmap/blockmap.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rewriteUpdateArchive } from "../scripts/desktop-update-archive.js";

const exec = promisify(execFile);
let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "opensteer-update-archive-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

/** Text that compresses like code does, and never repeats. */
function source(lines: number, seed: number): string {
  let state = seed;
  const word = () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8).toString(36);
  };
  return Array.from({ length: lines }, () => `const ${word()} = call("${word()}");`).join("\n");
}

const bundle = source(60_000, 1);

/** A signed app as the release builds it: every file stamped with the time of the build. */
async function release(name: string, options: { bundle: string; builtAt: Date }): Promise<string> {
  const app = path.join(root, name, "Opensteer.app");
  const resources = path.join(app, "Contents/Resources");
  await mkdir(path.join(resources, "docs"), { recursive: true });
  await mkdir(path.join(resources, "runner"));
  await writeFile(path.join(app, "Contents/Info.plist"), `<plist>${name}</plist>`);
  await writeFile(path.join(resources, "app.asar"), options.bundle);
  await writeFile(path.join(resources, "vendor"), source(5_000, 2));
  await writeFile(path.join(resources, "runner/helper"), "#!/bin/sh\n");
  await chmod(path.join(resources, "runner/helper"), 0o755);
  await symlink("vendor", path.join(resources, "link"));
  await Promise.all(
    Array.from({ length: 120 }, (_, index) =>
      writeFile(path.join(resources, "docs", `${index}.md`), source(5, index + 10)),
    ),
  );
  for (const entry of await readdir(app, { recursive: true }))
    if (!entry.endsWith("link"))
      await utimes(path.join(app, entry), options.builtAt, options.builtAt);
  const zip = path.join(root, `${name}.zip`);
  await exec("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zip]);
  return zip;
}

async function extracted(zip: string) {
  const out = `${zip}.out`;
  await exec("ditto", ["-x", "-k", zip, out]);
  const files = (await readdir(out, { recursive: true })).toSorted();
  return Promise.all(
    files.map(async (file) => {
      const full = path.join(out, file);
      const info = await lstat(full);
      const content = info.isSymbolicLink()
        ? await readlink(full)
        : info.isFile()
          ? await readFile(full, "base64")
          : null;
      return { file, mode: info.mode, content };
    }),
  );
}

/** What electron-updater downloads to get from one archive to the next. */
async function updateBytes(from: string, to: string): Promise<number> {
  const blocks = async (zip: string) => {
    const map = `${zip}.blockmap`;
    await buildBlockMap(zip, "gzip", map);
    const { files } = JSON.parse(gunzipSync(await readFile(map)).toString()) as {
      files: [{ checksums: string[]; sizes: number[] }];
    };
    return files[0];
  };
  const held = new Set((await blocks(from)).checksums);
  const { checksums, sizes } = await blocks(to);
  return sizes.reduce((sum, size, index) => sum + (held.has(checksums[index]!) ? 0 : size), 0);
}

describe.skipIf(process.platform !== "darwin")("rewriteUpdateArchive", () => {
  it("makes a small change a small update, and leaves the app as it was", async () => {
    const edited = `${bundle.slice(0, 1_000)}// An early edit.\n${bundle.slice(1_000)}`;
    const [first, second] = await Promise.all([
      release("first", { bundle, builtAt: new Date("2026-12-01T10:00:00Z") }),
      release("second", { bundle: edited, builtAt: new Date("2026-12-02T11:30:00Z") }),
    ]);
    const before = await updateBytes(first, second);
    const apps = await Promise.all([extracted(first), extracted(second)]);
    await Promise.all(
      [first, second].map(async (zip) => {
        await rm(`${zip}.out`, { recursive: true });
        await rewriteUpdateArchive(zip);
        await exec("unzip", ["-tqq", zip]);
      }),
    );
    expect(await Promise.all([extracted(first), extracted(second)])).toEqual(apps);
    expect(await updateBytes(first, second)).toBeLessThan(before / 4);
  });

  it("dates a file by its content, and the bundle macOS watches by its build", async () => {
    const builtAt = new Date("2026-12-01T10:00:00Z");
    const zip = await release("dated", { bundle, builtAt });
    await rewriteUpdateArchive(zip);
    await extracted(zip);
    const modified = async (file: string) =>
      (await lstat(path.join(`${zip}.out`, "Opensteer.app/Contents", file))).mtimeMs;
    expect(await modified("Info.plist")).toBe(builtAt.getTime());
    expect(await modified("Resources/app.asar")).not.toBe(builtAt.getTime());
    expect(await modified("Resources/docs/1.md")).not.toBe(await modified("Resources/docs/2.md"));
  });

  it("leaves an entry's comment alone, even one that looks like a time", async () => {
    const zip = await release("commented", { bundle, builtAt: new Date() });
    const bytes = await readFile(zip);
    const comment = Buffer.from("UX\x08\0 remark.");
    const endAt = bytes.length - 22;
    const commented = Buffer.concat([bytes.subarray(0, endAt), comment, bytes.subarray(endAt)]);
    commented.writeUInt16LE(comment.length, bytes.lastIndexOf("PK\x01\x02") + 32);
    commented.writeUInt32LE(
      bytes.readUInt32LE(endAt + 12) + comment.length,
      endAt + comment.length + 12,
    );
    await writeFile(zip, commented);
    await rewriteUpdateArchive(zip);
    await exec("unzip", ["-tqq", zip]);
    expect((await readFile(zip)).includes(comment)).toBe(true);
  });

  it("refuses an archive it does not fully understand, and leaves it alone", async () => {
    const zip = await release("odd", { bundle, builtAt: new Date() });
    const bytes = await readFile(zip);
    const odd = path.join(root, "prefixed.zip");
    await writeFile(odd, Buffer.concat([Buffer.from("stub"), bytes]));
    const prefixed = await readFile(odd);
    await expect(rewriteUpdateArchive(odd)).rejects.toThrow(/zip directory/u);
    expect(await readFile(odd)).toEqual(prefixed);
    await copyFile(zip, odd);
    await exec("zip", ["-dq", odd, "Opensteer.app/Contents/Resources/app.asar", "*/runner/*"]);
    await expect(rewriteUpdateArchive(odd)).rejects.toThrow();
    expect((await readdir(root)).filter((name) => name.endsWith(".next"))).toEqual([]);
  });
});
