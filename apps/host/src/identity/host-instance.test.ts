import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createId } from "@opensteer/core";
import { loadOrCreateHostInstance } from "./host-instance.js";

describe("Host instance identity", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
  });

  it("creates one private installation identity and reuses it across restarts", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-host-instance-"));
    directories.push(dataDirectory);

    const first = await loadOrCreateHostInstance(dataDirectory);
    const second = await loadOrCreateHostInstance(dataDirectory);

    expect(second.hostInstanceId).toBe(first.hostInstanceId);
    expect(first.hostInstanceId).toMatch(/^hst_/);
    expect(JSON.parse(await readFile(first.path, "utf8"))).toEqual({
      hostInstanceId: first.hostInstanceId,
      schemaVersion: 1,
    });
    expect((await lstat(first.path)).mode & 0o777).toBe(0o600);
  });

  it("refuses to follow a substituted identity symlink", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-host-instance-"));
    const targetDirectory = await mkdtemp(join(tmpdir(), "opensteer-host-instance-target-"));
    directories.push(dataDirectory, targetDirectory);
    await mkdir(dataDirectory, { recursive: true });
    const target = join(targetDirectory, "identity.json");
    await symlink(target, join(dataDirectory, "host-instance.json"));

    await expect(loadOrCreateHostInstance(dataDirectory)).rejects.toThrow(
      /Unable to load Host instance identity/,
    );
  });

  it("pins a configured identity on first start and every restart", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-host-instance-pinned-"));
    directories.push(dataDirectory);
    const expected = createId("hostInstance");

    await expect(loadOrCreateHostInstance(dataDirectory, expected)).resolves.toMatchObject({
      hostInstanceId: expected,
    });
    await expect(loadOrCreateHostInstance(dataDirectory, expected)).resolves.toMatchObject({
      hostInstanceId: expected,
    });
    await expect(loadOrCreateHostInstance(dataDirectory, createId("hostInstance"))).rejects.toThrow(
      /Unable to load Host instance identity/u,
    );
  });

  it("refuses a zero-byte identity file without replacing it and yields one id across concurrent starts", async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), "opensteer-host-instance-empty-"));
    const raceDir = await mkdtemp(join(tmpdir(), "opensteer-host-instance-race-"));
    directories.push(emptyDir, raceDir);

    const emptyPath = join(emptyDir, "host-instance.json");
    await writeFile(emptyPath, "", { mode: 0o600 });
    await expect(loadOrCreateHostInstance(emptyDir)).rejects.toThrow(
      /Unable to load Host instance identity/u,
    );
    expect(await readFile(emptyPath, "utf8")).toBe("");

    const [first, second] = await Promise.all([
      loadOrCreateHostInstance(raceDir),
      loadOrCreateHostInstance(raceDir),
    ]);
    expect(second.hostInstanceId).toBe(first.hostInstanceId);
    expect(await readdir(raceDir)).toEqual(["host-instance.json"]);
  });

  it("reads an existing identity from a read-only folder without writing temporary files", async () => {
    const readOnlyDir = await mkdtemp(join(tmpdir(), "opensteer-host-instance-ro-"));
    directories.push(readOnlyDir);
    const created = await loadOrCreateHostInstance(readOnlyDir);
    try {
      if (process.platform !== "win32") await chmod(readOnlyDir, 0o500);
      await expect(loadOrCreateHostInstance(readOnlyDir)).resolves.toEqual(created);
      expect(await readdir(readOnlyDir)).toEqual(["host-instance.json"]);
      if (process.platform !== "win32") {
        expect((await lstat(readOnlyDir)).mode & 0o777).toBe(0o500);
        await chmod(readOnlyDir, 0o755);
        await expect(loadOrCreateHostInstance(readOnlyDir)).resolves.toEqual(created);
        expect((await lstat(readOnlyDir)).mode & 0o777).toBe(0o700);
      }
    } finally {
      if (process.platform !== "win32") await chmod(readOnlyDir, 0o700);
    }
  });
});
