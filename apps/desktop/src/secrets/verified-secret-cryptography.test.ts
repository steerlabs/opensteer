import { describe, expect, it, vi } from "vitest";
import type { DesktopSecretCryptography } from "./protected-json-file.js";
import { VerifiedDesktopSecretCryptography } from "./verified-secret-cryptography.js";

describe("VerifiedDesktopSecretCryptography", () => {
  it("requires a successful encryption round trip instead of trusting the capability flag", async () => {
    const cryptography = delegate();
    cryptography.encryptStringAsync = vi.fn(async () => {
      throw new Error("login keychain is locked");
    });
    const onVerificationFailure = vi.fn();
    const verified = new VerifiedDesktopSecretCryptography(cryptography, {
      onVerificationFailure,
    });

    await expect(verified.isAsyncEncryptionAvailable()).resolves.toBe(false);
    expect(cryptography.encryptStringAsync).toHaveBeenCalledOnce();
    expect(onVerificationFailure).toHaveBeenCalledWith({
      error: expect.objectContaining({ message: "login keychain is locked" }),
      phase: "encrypt",
    });
  });

  it("rejects a backend that cannot decrypt its own readiness probe", async () => {
    const cryptography = delegate();
    cryptography.decryptStringAsync = vi.fn(async () => ({
      result: "different plaintext",
      shouldReEncrypt: false,
    }));

    await expect(
      new VerifiedDesktopSecretCryptography(cryptography).isAsyncEncryptionAvailable(),
    ).resolves.toBe(false);
  });

  it("asks once per process, as Electron does, and reports a refusal once", async () => {
    const cryptography = delegate();
    cryptography.encryptStringAsync = vi.fn(async () => {
      throw new Error("login keychain is locked");
    });
    const onVerificationFailure = vi.fn();
    const verified = new VerifiedDesktopSecretCryptography(cryptography, {
      onVerificationFailure,
    });

    await expect(verified.isAsyncEncryptionAvailable()).resolves.toBe(false);
    await expect(verified.isAsyncEncryptionAvailable()).resolves.toBe(false);
    expect(cryptography.encryptStringAsync).toHaveBeenCalledOnce();
    expect(onVerificationFailure).toHaveBeenCalledOnce();
  });

  it("shares one probe between everyone who asks while the key is on its way", async () => {
    const cryptography = delegate();
    const key = Promise.withResolvers<boolean>();
    vi.mocked(cryptography.isAsyncEncryptionAvailable).mockReturnValue(key.promise);
    const verified = new VerifiedDesktopSecretCryptography(cryptography);

    const answers = [verified.isAsyncEncryptionAvailable(), verified.isAsyncEncryptionAvailable()];
    key.resolve(true);
    await expect(Promise.all(answers)).resolves.toEqual([true, true]);
    expect(cryptography.encryptStringAsync).toHaveBeenCalledOnce();
  });
});

function delegate(): DesktopSecretCryptography {
  return {
    decryptStringAsync: vi.fn(async (encrypted) => ({
      result: encrypted.toString("utf8"),
      shouldReEncrypt: false,
    })),
    encryptStringAsync: vi.fn(async (plaintext) => Buffer.from(plaintext, "utf8")),
    getSelectedStorageBackend: () => "keychain",
    isAsyncEncryptionAvailable: vi.fn(async () => true),
  };
}
