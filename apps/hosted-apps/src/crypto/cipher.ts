import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

const sealedPattern = /^has1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{22})$/u;

/**
 * AES-256-GCM cipher for hosted-app secrets at rest.
 *
 * Security boundary: `edge` holds ONLY the edge/share cipher key (for verifying
 * share links and injecting `X-Opensteer-Edge-Auth`). User runtime environment
 * variables (`sealed_env`) are sealed under a SEPARATE `env` cipher key held
 * exclusively by `control` + `worker` — a compromised `edge` replica can never
 * decrypt user environment secrets.
 */
export class HostedAppSecretCipher {
  readonly #key: Buffer;
  readonly #digestKey: Buffer;

  constructor(encodedKey: string, purpose = "opensteer-hosted-app-secret-v1") {
    const key = Buffer.from(encodedKey, "base64url");
    if (key.byteLength !== 32 || key.toString("base64url") !== encodedKey) {
      throw new TypeError("The secret key must be canonical base64url for 32 bytes");
    }
    this.#key = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), purpose, 32));
    this.#digestKey = Buffer.from(
      hkdfSync("sha256", key, Buffer.alloc(0), `${purpose}:digest`, 32),
    );
  }

  /** A keyed digest: equal values compare equal, and the digest alone reveals nothing. */
  digest(context: string, value: string): string {
    return createHmac("sha256", this.#digestKey)
      .update(context, "utf8")
      .update("\0")
      .update(value, "utf8")
      .digest("base64url");
  }

  seal(context: string, value: string): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(Buffer.from(context, "utf8"));
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return `has1.${nonce.toString("base64url")}.${ciphertext.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
  }

  open(context: string, sealed: string): string {
    const match = sealedPattern.exec(sealed);
    if (!match) {
      throw new Error("A stored hosted app secret is invalid");
    }
    const [, nonce, ciphertext, tag] = match;
    const decipher = createDecipheriv("aes-256-gcm", this.#key, Buffer.from(nonce!, "base64url"));
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(Buffer.from(tag!, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext!, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  }
}
