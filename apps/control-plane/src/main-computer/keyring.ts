import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { z } from "zod";

/** Whose backup a data key seals: bound into every wrap, so a key never opens another's. */
export interface BackupKeyContext {
  readonly accountId: ControlPlaneAccountId;
  readonly deploymentId: DeploymentId;
}

/**
 * Wraps the data key each backup is sealed with. The plaintext key leaves the Account only to the
 * Host that seals or adopts that one archive; the wrapped key is stored only in the backup's row.
 */
export interface DeploymentBackupKeyring {
  wrap(dataKey: Buffer, context: BackupKeyContext): Promise<string>;
  unwrap(wrapped: string, context: BackupKeyContext): Promise<Buffer>;
}

export function newDataKey(): Buffer {
  return randomBytes(32);
}

function additionalData(context: BackupKeyContext): Buffer {
  return Buffer.from(
    `opensteer-deployment-backup-key-v1\0${context.accountId}\0${context.deploymentId}`,
    "utf8",
  );
}

const localPattern = /^lk1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{22})$/u;

/** For development and tests: wraps with one AES-256-GCM key from configuration. */
export class LocalBackupKeyring implements DeploymentBackupKeyring {
  readonly #key: Buffer;

  constructor(encodedKey: string) {
    const key = Buffer.from(encodedKey, "base64url");
    if (key.byteLength !== 32 || key.toString("base64url") !== encodedKey)
      throw new TypeError("The backup wrapping key must be canonical base64url for 32 bytes");
    this.#key = key;
  }

  async wrap(dataKey: Buffer, context: BackupKeyContext): Promise<string> {
    if (dataKey.byteLength !== 32) throw new TypeError("A data key is 32 bytes");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(additionalData(context));
    const sealed = Buffer.concat([cipher.update(dataKey), cipher.final()]);
    return `lk1.${nonce.toString("base64url")}.${sealed.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}`;
  }

  async unwrap(wrapped: string, context: BackupKeyContext): Promise<Buffer> {
    const match = localPattern.exec(wrapped);
    if (!match) throw new Error("A wrapped backup key is invalid");
    const [, nonce, sealed, tag] = match;
    const decipher = createDecipheriv("aes-256-gcm", this.#key, Buffer.from(nonce!, "base64url"));
    decipher.setAAD(additionalData(context));
    decipher.setAuthTag(Buffer.from(tag!, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(sealed!, "base64url")), decipher.final()]);
  }
}

export const GoogleKmsKeyNameSchema = z
  .string()
  .regex(
    /^projects\/[a-z][a-z0-9-]{4,29}\/locations\/[a-z0-9-]+\/keyRings\/[\w-]+\/cryptoKeys\/[\w-]+$/u,
  );

const metadataToken =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

/**
 * Envelope encryption with one Google Cloud KMS key: the data key is made here and wrapped by KMS
 * with the account id and Deployment id as additional authenticated data. The Account reaches KMS
 * as its own service account, from the metadata server, as `backup-vault.ts` reaches Secret
 * Manager.
 */
export class GoogleKmsBackupKeyring implements DeploymentBackupKeyring {
  readonly #keyName: string;
  readonly #fetch: typeof fetch;

  constructor(keyName: string, options: { readonly fetch?: typeof fetch } = {}) {
    this.#keyName = GoogleKmsKeyNameSchema.parse(keyName);
    this.#fetch = options.fetch ?? fetch;
  }

  async wrap(dataKey: Buffer, context: BackupKeyContext): Promise<string> {
    if (dataKey.byteLength !== 32) throw new TypeError("A data key is 32 bytes");
    const { ciphertext } = z.object({ ciphertext: z.base64() }).parse(
      await this.#call("encrypt", {
        plaintext: dataKey.toString("base64"),
        additionalAuthenticatedData: additionalData(context).toString("base64"),
      }),
    );
    return `kms1.${ciphertext}`;
  }

  async unwrap(wrapped: string, context: BackupKeyContext): Promise<Buffer> {
    if (!wrapped.startsWith("kms1.")) throw new Error("A wrapped backup key is invalid");
    const { plaintext } = z.object({ plaintext: z.base64() }).parse(
      await this.#call("decrypt", {
        ciphertext: wrapped.slice("kms1.".length),
        additionalAuthenticatedData: additionalData(context).toString("base64"),
      }),
    );
    const key = Buffer.from(plaintext, "base64");
    if (key.byteLength !== 32) throw new Error("A backup data key is invalid");
    return key;
  }

  async #call(method: "encrypt" | "decrypt", body: object): Promise<unknown> {
    const signal = AbortSignal.timeout(8_000);
    try {
      const token = await this.#fetch(metadataToken, {
        headers: { "metadata-flavor": "Google" },
        redirect: "error",
        signal,
      });
      const { access_token } = z
        .object({ access_token: z.string().min(1) })
        .parse(await json(token, signal));
      const response = await this.#fetch(
        `https://cloudkms.googleapis.com/v1/${this.#keyName}:${method}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${access_token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal,
        },
      );
      return await json(response, signal);
    } catch {
      throw new Error(`Deployment backup key ${method === "encrypt" ? "wrap" : "unwrap"} failed`);
    }
  }
}

async function json(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Google Cloud request failed");
  }
  return JSON.parse(
    new TextDecoder().decode(
      await readBoundedResponse(response, { maximumBytes: 64 * 1024, signal }),
    ),
  );
}
