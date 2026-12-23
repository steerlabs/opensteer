import type { DesktopSecretCryptography } from "./protected-json-file.js";

const readinessProbe = "opensteer-desktop-protected-storage-readiness-v1";

export interface DesktopSecretCryptographyVerificationFailure {
  readonly error: unknown;
  readonly phase: "availability" | "decrypt" | "encrypt" | "round-trip";
}

/**
 * Whether the operating system really let this process have its key. Electron can say encryption
 * is available when the key was refused, so this proves the complete encrypt/decrypt path.
 *
 * It asks once, as Electron does: the key is read once per process, and a refusal stands until the
 * app is opened again. The answer has no time limit, because lateness is not one. macOS holds the
 * key while a person reads its prompt or its keychain service is busy, and Electron delivers it
 * whenever it comes. Startup is the one place that waits (`protected-storage-wait.ts`); everything
 * later finds the answer in.
 */
export class VerifiedDesktopSecretCryptography implements DesktopSecretCryptography {
  readonly #cryptography: DesktopSecretCryptography;
  readonly #onVerificationFailure:
    ((failure: DesktopSecretCryptographyVerificationFailure) => void) | undefined;
  #verification: Promise<boolean> | null = null;

  constructor(
    cryptography: DesktopSecretCryptography,
    options: {
      readonly onVerificationFailure?: (
        failure: DesktopSecretCryptographyVerificationFailure,
      ) => void;
    } = {},
  ) {
    this.#cryptography = cryptography;
    this.#onVerificationFailure = options.onVerificationFailure;
  }

  decryptStringAsync(
    encrypted: Buffer,
  ): Promise<{ readonly result: string; readonly shouldReEncrypt: boolean }> {
    return this.#cryptography.decryptStringAsync(encrypted);
  }

  encryptStringAsync(plainText: string): Promise<Buffer> {
    return this.#cryptography.encryptStringAsync(plainText);
  }

  getSelectedStorageBackend(): string {
    return this.#cryptography.getSelectedStorageBackend();
  }

  isAsyncEncryptionAvailable(): Promise<boolean> {
    return (this.#verification ??= this.#verify());
  }

  async #verify(): Promise<boolean> {
    let available: boolean;
    try {
      available = await this.#cryptography.isAsyncEncryptionAvailable();
    } catch (error) {
      this.#reportFailure("availability", error);
      return false;
    }
    if (!available) {
      this.#reportFailure("availability", new Error("The provider reported unavailable."));
      return false;
    }
    let encrypted: Buffer;
    try {
      encrypted = await this.#cryptography.encryptStringAsync(readinessProbe);
    } catch (error) {
      this.#reportFailure("encrypt", error);
      return false;
    }
    if (!Buffer.isBuffer(encrypted) || encrypted.byteLength === 0) {
      this.#reportFailure("encrypt", new Error("The provider returned empty ciphertext."));
      return false;
    }
    let decrypted: { readonly result: string; readonly shouldReEncrypt: boolean };
    try {
      decrypted = await this.#cryptography.decryptStringAsync(encrypted);
    } catch (error) {
      this.#reportFailure("decrypt", error);
      return false;
    }
    if (decrypted.result !== readinessProbe) {
      this.#reportFailure("round-trip", new Error("The provider returned different plaintext."));
      return false;
    }
    return true;
  }

  #reportFailure(
    phase: DesktopSecretCryptographyVerificationFailure["phase"],
    error: unknown,
  ): void {
    try {
      this.#onVerificationFailure?.({ error, phase });
    } catch {
      // Diagnostics cannot change the protected-storage decision.
    }
  }
}
