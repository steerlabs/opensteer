import { chmod, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeCredentialKey } from "./deployment-transfer.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-credential-key-"));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const key = Buffer.alloc(32, 5);

it("makes a missing folder private", async () => {
  const path = join(directory, "made", "credential.key");
  await writeCredentialKey(path, key);
  expect((await stat(join(directory, "made"))).mode & 0o777).toBe(0o700);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await readFile(path, "utf8")).toBe(`${key.toString("base64url")}\n`);
});

it("never changes an existing folder's permissions", async () => {
  const shared = join(directory, "shared");
  await mkdir(shared);
  await chmod(shared, 0o755);
  await writeCredentialKey(join(shared, "credential.key"), key);
  expect((await stat(shared)).mode & 0o777).toBe(0o755);
});

it("refuses a folder other users can write", async () => {
  const open = join(directory, "open");
  await mkdir(open);
  await chmod(open, 0o777);
  await expect(writeCredentialKey(join(open, "credential.key"), key)).rejects.toThrow(
    /Other users can write/u,
  );
  expect((await stat(open)).mode & 0o777).toBe(0o777);
  await expect(stat(join(open, "credential.key"))).rejects.toThrow(/ENOENT/u);
});
