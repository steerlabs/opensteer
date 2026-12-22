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

  it("reads existing keys from a read-only folder and refuses a dangling symlink without temporary files", async () => {
    const readOnlyDir = await mkdtemp(join(tmpdir(), "opensteer-host-keys-ro-"));
    const symlinkDir = await mkdtemp(join(tmpdir(), "opensteer-host-keys-link-"));
    directories.push(readOnlyDir, symlinkDir);

    const created = await loadOrCreateHostKeys({ dataDirectory: readOnlyDir });
    const keysDir = join(readOnlyDir, "keys");
    try {
      if (process.platform !== "win32") await chmod(keysDir, 0o500);
      const reloaded = await loadOrCreateHostKeys({ dataDirectory: readOnlyDir });
      expect(reloaded.publicKeyPem).toBe(created.publicKeyPem);
      expect((await readdir(keysDir)).sort()).toEqual(["host-private.pem", "host-public.pem"]);
      if (process.platform !== "win32") {
        expect((await lstat(keysDir)).mode & 0o777).toBe(0o500);
        await chmod(keysDir, 0o755);
        expect((await loadOrCreateHostKeys({ dataDirectory: readOnlyDir })).publicKeyPem).toBe(
          created.publicKeyPem,
        );
        expect((await lstat(keysDir)).mode & 0o777).toBe(0o700);
      }
    } finally {
      if (process.platform !== "win32") await chmod(keysDir, 0o700);
    }

    const linkKeysDir = join(symlinkDir, "keys");
    await mkdir(linkKeysDir, { recursive: true, mode: 0o700 });
    await symlink(join(symlinkDir, "missing.pem"), join(linkKeysDir, "host-private.pem"));
    await expect(loadOrCreateHostKeys({ dataDirectory: symlinkDir })).rejects.toThrow();
    expect(await readdir(linkKeysDir)).toEqual(["host-private.pem"]);
  });

  it("follows a link when the operator names the key files, as mounted secrets are", async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-host-keys-mounted-"));
    directories.push(dataDirectory);
    const created = await loadOrCreateHostKeys({ dataDirectory });
    const mounted = join(dataDirectory, "mounted");
    await mkdir(mounted);
    const privateKeyPath = join(mounted, "private.pem");
    const publicKeyPath = join(mounted, "public.pem");
    await symlink(created.privateKeyPath, privateKeyPath);
    await symlink(created.publicKeyPath, publicKeyPath);

    const named = await loadOrCreateHostKeys({ dataDirectory, privateKeyPath, publicKeyPath });
    expect(named.publicKeyPem).toBe(created.publicKeyPem);
    expect((await readdir(mounted)).sort()).toEqual(["private.pem", "public.pem"]);
  });
});
