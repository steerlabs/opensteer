import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateHostKeys } from "./host-keys.js";

describe("Host signing keys", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
  });

  it("creates one Ed25519 key pair, reuses it untouched, and converges under concurrent starts", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-host-keys-race-"));
    directories.push(dataDirectory);

    const [first, second] = await Promise.all([
      loadOrCreateHostKeys({ dataDirectory }),
      loadOrCreateHostKeys({ dataDirectory }),
    ]);

    expect(second.publicKeyPem).toBe(first.publicKeyPem);
    const privateBefore = await lstat(first.privateKeyPath);
    const privateBytes = await readFile(first.privateKeyPath, "utf8");
    const again = await loadOrCreateHostKeys({ dataDirectory });
    expect(again.publicKeyPem).toBe(first.publicKeyPem);
    expect((await lstat(first.privateKeyPath)).ino).toBe(privateBefore.ino);
    expect(await readFile(first.privateKeyPath, "utf8")).toBe(privateBytes);
    if (process.platform !== "win32") expect(privateBefore.mode & 0o777).toBe(0o600);
    expect((await readdir(join(dataDirectory, "keys"))).sort()).toEqual([
      "host-private.pem",
      "host-public.pem",
    ]);
  });

  it("refuses a zero-byte private or public key file without replacing it", async () => {
    const emptyPrivateDir = await mkdtemp(join(tmpdir(), "opensteer-host-keys-empty-priv-"));
    const emptyPublicDir = await mkdtemp(join(tmpdir(), "opensteer-host-keys-empty-pub-"));
    directories.push(emptyPrivateDir, emptyPublicDir);

    const privatePath = join(emptyPrivateDir, "keys", "host-private.pem");
    await mkdir(join(emptyPrivateDir, "keys"), { recursive: true, mode: 0o700 });
    await writeFile(privatePath, "", { mode: 0o600 });
    await expect(loadOrCreateHostKeys({ dataDirectory: emptyPrivateDir })).rejects.toThrow();
    expect(await readFile(privatePath, "utf8")).toBe("");

    const created = await loadOrCreateHostKeys({ dataDirectory: emptyPublicDir });
    await writeFile(created.publicKeyPath, "", { mode: 0o644 });
    await expect(loadOrCreateHostKeys({ dataDirectory: emptyPublicDir })).rejects.toThrow();
    expect(await readFile(created.publicKeyPath, "utf8")).toBe("");
  });
});
