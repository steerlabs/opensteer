import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeFullDiskAccess } from "./full-disk-access.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe.skipIf(process.platform === "win32")("probeFullDiskAccess", () => {
  it("reads the helper's two admitted answers", async () => {
    await expect(probeFullDiskAccess(await helper("echo granted"))).resolves.toBe(true);
    await expect(probeFullDiskAccess(await helper("echo denied"))).resolves.toBe(false);
  });

  it("asks a new process each time, only for the answer, so a grant made since counts", async () => {
    const path = await helper(
      'echo "$$ $*" >> "$0.asked"\n[ -e "$0.on" ] && echo granted || echo denied',
    );
    await expect(probeFullDiskAccess(path)).resolves.toBe(false);
    await writeFile(`${path}.on`, "");
    await expect(probeFullDiskAccess(path)).resolves.toBe(true);

    const asked = (await readFile(`${path}.asked`, "utf8")).trim().split("\n");
    expect(asked.map((line) => line.replace(/^\d+ /u, ""))).toEqual([
      "full-disk-access",
      "full-disk-access",
    ]);
    expect(new Set(asked).size).toBe(2);
  });

  it("refuses to guess from an answer it does not recognize", async () => {
    await expect(probeFullDiskAccess(await helper("echo maybe"))).rejects.toThrow(
      "unrecognized macOS Full Disk Access answer: maybe",
    );
    await expect(probeFullDiskAccess(await helper("exit 0"))).rejects.toThrow(
      "unrecognized macOS Full Disk Access answer:",
    );
  });

  it("reports the helper's own stderr when the probe fails", async () => {
    await expect(
      probeFullDiskAccess(
        await helper('echo "full-disk-access is only meaningful on macOS" >&2\nexit 1'),
      ),
    ).rejects.toThrow(
      "could not probe macOS Full Disk Access: full-disk-access is only meaningful on macOS",
    );
  });
});

async function helper(body: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-full-access-test-"));
  directories.push(directory);
  const path = join(directory, "opensteer-native-fs");
  await writeFile(path, `#!/bin/sh\n${body}\n`, "utf8");
  await chmod(path, 0o700);
  return path;
}
