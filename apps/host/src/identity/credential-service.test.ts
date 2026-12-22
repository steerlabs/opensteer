import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { OpensteerStore } from "@opensteer/database";
import {
  personalCredentialKeySecret,
  personalCredentialKeySource,
} from "@opensteer/shared/processSecrets";
import { describe, expect, it, vi } from "vitest";
import { CredentialService, loadOrCreateCredentialKey } from "./credential-service.js";

describe("Personal Host startup key", () => {
  it("reads and validates the key from the startup descriptor once", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "opensteer-host-credential-"));
    const key = randomBytes(32);
    const secrets = path.join(directory, "process-input");
    writeFileSync(
      secrets,
      JSON.stringify({ [personalCredentialKeySecret]: key.toString("base64url") }),
      { mode: 0o600 },
    );
    const descriptor = openSync(secrets, "r");
    try {
      const environment = { OPENSTEER_SECRETS_FD: String(descriptor) };
      const options = {
        dataDirectory: directory,
        environment,
        keyPath: personalCredentialKeySource,
      };
      await expect(loadOrCreateCredentialKey(options)).resolves.toEqual(key);
      await expect(loadOrCreateCredentialKey(options)).rejects.toThrow(/did not supply a valid/u);
    } finally {
      closeSync(descriptor);
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("fails closed even when a fallback file and an environment key exist", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "opensteer-host-credential-"));
    try {
      const existing = await loadOrCreateCredentialKey({ dataDirectory: directory });
      await expect(
        loadOrCreateCredentialKey({
          dataDirectory: directory,
          environment: { [personalCredentialKeySecret]: existing.toString("base64url") },
          keyPath: personalCredentialKeySource,
        }),
      ).rejects.toThrow(/did not supply a valid/u);
      await expect(loadOrCreateCredentialKey({ dataDirectory: directory })).resolves.toEqual(
        existing,
      );
      await expect(
        loadOrCreateCredentialKey({
          dataDirectory: directory,
          keyPath: path.join(directory, "keys", "credential-v1.key"),
        }),
      ).resolves.toEqual(existing);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it("refuses a zero-byte key file without replacing it and yields one key across concurrent starts", async () => {
    const emptyDir = mkdtempSync(path.join(tmpdir(), "opensteer-host-credential-empty-"));
    const raceDir = mkdtempSync(path.join(tmpdir(), "opensteer-host-credential-race-"));
    try {
      const keyPath = path.join(emptyDir, "keys", "credential-v1.key");
      mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
      writeFileSync(keyPath, "", { mode: 0o600 });
      await expect(loadOrCreateCredentialKey({ dataDirectory: emptyDir })).rejects.toThrow(
        /Unable to read credential encryption key/u,
      );
      expect(readFileSync(keyPath, "utf8")).toBe("");

      const [first, second] = await Promise.all([
        loadOrCreateCredentialKey({ dataDirectory: raceDir }),
        loadOrCreateCredentialKey({ dataDirectory: raceDir }),
      ]);
      expect(second).toEqual(first);
      expect(readdirSync(path.join(raceDir, "keys"))).toEqual(["credential-v1.key"]);
    } finally {
      rmSync(emptyDir, { force: true, recursive: true });
      rmSync(raceDir, { force: true, recursive: true });
    }
  });

  it("reads an existing key from a read-only folder and refuses a dangling symlink without writing temporary files", async () => {
    const readOnlyDir = mkdtempSync(path.join(tmpdir(), "opensteer-host-credential-ro-"));
    const symlinkDir = mkdtempSync(path.join(tmpdir(), "opensteer-host-credential-link-"));
    const keysDir = path.join(readOnlyDir, "keys");
    try {
      const existing = await loadOrCreateCredentialKey({ dataDirectory: readOnlyDir });
      if (process.platform !== "win32") chmodSync(keysDir, 0o500);
      await expect(loadOrCreateCredentialKey({ dataDirectory: readOnlyDir })).resolves.toEqual(
        existing,
      );
      expect(readdirSync(keysDir)).toEqual(["credential-v1.key"]);
      if (process.platform !== "win32") {
        expect(statSync(keysDir).mode & 0o777).toBe(0o500);
        chmodSync(keysDir, 0o755);
        await expect(loadOrCreateCredentialKey({ dataDirectory: readOnlyDir })).resolves.toEqual(
          existing,
        );
        expect(statSync(keysDir).mode & 0o777).toBe(0o700);
      }

      const linkKeysDir = path.join(symlinkDir, "keys");
      mkdirSync(linkKeysDir, { recursive: true, mode: 0o700 });
      symlinkSync(
        path.join(symlinkDir, "missing.key"),
        path.join(linkKeysDir, "credential-v1.key"),
      );
      await expect(loadOrCreateCredentialKey({ dataDirectory: symlinkDir })).rejects.toThrow(
        /Unable to read credential encryption key/u,
      );
      expect(readdirSync(linkKeysDir)).toEqual(["credential-v1.key"]);
    } finally {
      if (process.platform !== "win32") chmodSync(keysDir, 0o700);
      rmSync(readOnlyDir, { force: true, recursive: true });
      rmSync(symlinkDir, { force: true, recursive: true });
    }
  });
});

describe("CredentialService vault startup", () => {
  it("fails immediately when a restored database is paired with the wrong key", async () => {
    let canary: { encryptedPayload: Buffer; keyVersion: number } | null = null;
    const store = {
      createCredentialVaultCanary: vi.fn(async (input: typeof canary) => {
        canary = input;
      }),
      credentialVaultCanary: vi.fn(async () => canary),
    } as unknown as OpensteerStore;
    const key = randomBytes(32);
    await expect(new CredentialService({ key, store }).initialize()).resolves.toBeUndefined();
    await expect(
      new CredentialService({ key: Buffer.from(key), store }).initialize(),
    ).resolves.toBeUndefined();
    await expect(
      new CredentialService({ key: randomBytes(32), store }).initialize(),
    ).rejects.toThrow(/could not be decrypted/);
  });
});
