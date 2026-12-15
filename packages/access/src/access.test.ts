import { randomBytes } from "node:crypto";
import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  AesGcmCredentialVault,
  AesGcmSecretVault,
  createCredentialResponseRedactor,
  StaticEncryptionKeyProvider,
  UNREADABLE_SECRET_ENVELOPE_REASON,
} from "./index.js";
import { isPublicIp } from "./public-network.js";

describe("credential vault", () => {
  it("binds ciphertext to credential identity and detects tampering", async () => {
    const vault = new AesGcmCredentialVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    );
    const context = {
      credentialId: createId("credential"),
      ownerId: createId("user"),
      provider: "github",
    };
    const sealed = await vault.seal({ token: "real-secret" }, context);
    await expect(vault.open(sealed.envelope, context)).resolves.toEqual({ token: "real-secret" });
    await expect(
      vault.open(sealed.envelope, { ...context, credentialId: createId("credential") }),
    ).rejects.toThrow(/could not be decrypted/);
  });

  it("round-trips secret fields with prototype-like names as own data", async () => {
    const vault = new AesGcmCredentialVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    );
    const context = {
      credentialId: createId("credential"),
      ownerId: createId("user"),
      provider: "custom",
    };
    const secrets = JSON.parse('{"__proto__":"safe","constructor":"also-safe"}') as Record<
      string,
      string
    >;
    const opened = await vault.open((await vault.seal(secrets, context)).envelope, context);
    expect(Object.hasOwn(opened, "__proto__")).toBe(true);
    expect(opened.__proto__).toBe("safe");
    expect(opened.constructor).toBe("also-safe");
  });
});

describe("generic Host secret vault", () => {
  const scope = { purpose: "test", recordId: "record", scope: "instance" };

  it("opens an immutable v1 ciphertext fixture produced by the previous release", async () => {
    const vault = new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, Buffer.alloc(32, 0x42)]]), 1),
    );
    const persisted = Buffer.from(
      JSON.stringify({
        algorithm: "aes-256-gcm",
        ciphertext: "yEVffAap7gUGvhTSBOGX7AhGZ4MzPKRenw",
        iv: "ERERERERERERERER",
        keyVersion: 1,
        tag: "P2j3kEi_BNMc_yort3xO4g",
        version: 1,
      }),
      "utf8",
    );
    await expect(
      vault.open(persisted, { purpose: "test", recordId: "legacy-record", scope: "instance" }),
    ).resolves.toEqual({ token: "legacy-secret" });
  });

  it("requires a canonical 12-byte IV and 16-byte tag before decryption", async () => {
    const vault = new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    );
    const payload = { token: "secret" };
    const { envelope } = await vault.seal(payload, scope);
    const fields = JSON.parse(envelope.toString("utf8")) as {
      iv: string;
      tag: string;
      ciphertext: string;
    };
    const tag = Buffer.from(fields.tag, "base64url");
    expect(tag.byteLength).toBe(16);
    expect(Buffer.from(fields.iv, "base64url").byteLength).toBe(12);
    await expect(vault.open(envelope, scope)).resolves.toEqual(payload);

    for (const change of [
      { tag: tag.subarray(0, 4).toString("base64url") },
      { tag: tag.subarray(0, 12).toString("base64url") },
      { iv: randomBytes(11).toString("base64url") },
      { iv: randomBytes(13).toString("base64url") },
      { iv: fields.iv + "=" },
      { tag: fields.tag + "==" },
      { ciphertext: fields.ciphertext + "!" },
    ]) {
      const invalid = Buffer.from(JSON.stringify({ ...fields, ...change }));
      await expect(vault.open(invalid, scope)).rejects.toMatchObject({
        message: "Secret envelope is invalid",
        reason: UNREADABLE_SECRET_ENVELOPE_REASON,
      });
    }
  });

  it("clears each key copy after use, including on failure, and preserves the stored key", async () => {
    const copies: Buffer[] = [];
    class TrackingKeys extends StaticEncryptionKeyProvider {
      override async byVersion(version: number) {
        const result = await super.byVersion(version);
        copies.push(result.key);
        return result;
      }
    }
    const key = randomBytes(32);
    const keys = new TrackingKeys(new Map([[1, key]]), 1);
    const vault = new AesGcmSecretVault(keys);
    const payload = { token: "secret" };
    const { envelope } = await vault.seal(payload, scope);
    await expect(vault.open(envelope, scope)).resolves.toEqual(payload);
    await expect(vault.open(envelope, { ...scope, recordId: "other" })).rejects.toThrow();
    const fingerprint = await vault.fingerprint(payload, scope);
    await expect(vault.fingerprint(payload, scope, 1)).resolves.toBe(fingerprint);
    const broken = {
      get token(): string {
        throw new Error("Cannot read secret");
      },
    };
    await expect(vault.seal(broken, scope)).rejects.toThrow("Cannot read secret");
    await expect(vault.fingerprint(broken, scope)).rejects.toThrow("Cannot read secret");

    expect(copies).toHaveLength(7);
    for (const copy of copies) expect(copy).toEqual(Buffer.alloc(32));
    expect((await keys.current()).key).toEqual(key);
  });

  it("binds ciphertext to record, scope, and purpose", async () => {
    const vault = new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    );
    const context = {
      binding: "google",
      purpose: "provider-application",
      recordId: "ipa_example",
      scope: "instance",
    };
    const sealed = await vault.seal({ clientSecret: "secret" }, context);
    await expect(vault.open(sealed.envelope, context)).resolves.toEqual({
      clientSecret: "secret",
    });
    await expect(
      vault.open(sealed.envelope, { ...context, purpose: "provider-connection" }),
    ).rejects.toThrow("Secret could not be decrypted");
    await expect(vault.open(sealed.envelope, { ...context, binding: "github" })).rejects.toThrow(
      "Secret could not be decrypted",
    );
  });
});

describe("credential response redactor", () => {
  it("scrubs raw and encoded credential representations", () => {
    const secret = "secret with spaces";
    const redactor = createCredentialResponseRedactor([secret]);
    const reflected = `${secret} ${encodeURIComponent(secret)} ${Buffer.from(secret).toString("base64")}`;
    const output = redactor.redactText(reflected);
    expect(output).not.toContain(secret);
    expect(output).not.toContain(encodeURIComponent(secret));
    expect(output).not.toContain(Buffer.from(secret).toString("base64"));
  });
});

describe("public egress address policy", () => {
  it("rejects private, documentation, and address-transition ranges", () => {
    expect(isPublicIp("8.8.8.8")).toBe(true);
    expect(isPublicIp("10.0.0.1")).toBe(false);
    expect(isPublicIp("2001:4860:4860::8888")).toBe(true);
    expect(isPublicIp("2001:db8::1")).toBe(false);
    expect(isPublicIp("2002:7f00:1::")).toBe(false);
    expect(isPublicIp("::ffff:127.0.0.1")).toBe(false);
  });
});
