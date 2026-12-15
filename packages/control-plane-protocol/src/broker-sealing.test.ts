import { describe, expect, it } from "vitest";
import {
  generateOAuthBrokerEphemeralKeyPair,
  openOAuthBrokerPayload,
  sealOAuthBrokerPayload,
} from "./broker-sealing.js";

describe("OAuth broker sealing", () => {
  it("requires a canonical 12-byte nonce and 16-byte tag before decryption", () => {
    const host = generateOAuthBrokerEphemeralKeyPair();
    const context = { attemptId: "hoa_exact" };
    const payload = { accessToken: "marker" };
    const sealed = sealOAuthBrokerPayload(payload, host.publicKey, context);
    const tag = Buffer.from(sealed.tag, "base64url");
    expect(tag.byteLength).toBe(16);
    expect(Buffer.from(sealed.nonce, "base64url").byteLength).toBe(12);
    expect(openOAuthBrokerPayload(sealed, host.privateKey, context)).toEqual(payload);

    for (const change of [
      { tag: tag.subarray(0, 4).toString("base64url") },
      { tag: tag.subarray(0, 12).toString("base64url") },
      { nonce: Buffer.alloc(11).toString("base64url") },
      { nonce: Buffer.alloc(13).toString("base64url") },
      { nonce: sealed.nonce + "=" },
      { tag: sealed.tag + "==" },
    ]) {
      expect(() =>
        openOAuthBrokerPayload({ ...sealed, ...change }, host.privateKey, context),
      ).toThrow("Invalid broker sealed-payload nonce or tag");
    }
  });

  it("binds ciphertext to every authenticated context field", () => {
    const host = generateOAuthBrokerEphemeralKeyPair();
    const context = {
      accountSubject: "acct_exact",
      attemptId: "hoa_exact",
      authority: "digest",
      expiry: "2030-01-01T00:00:00.000Z",
      revision: 1,
      scopes: "scope-digest",
    };
    const sealed = sealOAuthBrokerPayload({ accessToken: "marker" }, host.publicKey, context);
    expect(openOAuthBrokerPayload(sealed, host.privateKey, context)).toEqual({
      accessToken: "marker",
    });
    for (const field of Object.keys(context)) {
      expect(() =>
        openOAuthBrokerPayload(sealed, host.privateKey, { ...context, [field]: "other" }),
      ).toThrow();
    }
    const otherHost = generateOAuthBrokerEphemeralKeyPair();
    expect(() => openOAuthBrokerPayload(sealed, otherHost.privateKey, context)).toThrow();
  });
});
