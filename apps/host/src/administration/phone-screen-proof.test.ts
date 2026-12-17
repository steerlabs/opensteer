import { generateKeyPairSync, sign } from "node:crypto";
import {
  createId,
  DeviceIdSchema,
  phoneScreenProofLifetimeMs,
  phoneScreenProofTranscriptBytes,
  type DeviceId,
} from "@opensteer/core";
import type { PhoneScreenProof } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { verifyPhoneScreenProof } from "./phone-screen-proof.js";

const deploymentId = "dep_home";
const ownerId = createId("user");
const runnerId = createId("runner");
const deviceId = DeviceIdSchema.parse(runnerId);
const now = Date.parse("2026-12-16T12:00:00.000Z");
const app = generateKeyPairSync("ed25519");
const publicKeyPem = app.publicKey.export({ format: "pem", type: "spki" }).toString();

function proof(
  overrides: { issuedAt?: string; deploymentId?: string; key?: typeof app.privateKey } = {},
): PhoneScreenProof {
  const context = {
    deploymentId: overrides.deploymentId ?? deploymentId,
    issuedAt: overrides.issuedAt ?? new Date(now - 1_000).toISOString(),
    nonce: "nonce-0123456789abcdef",
    runnerId,
  };
  return {
    issuedAt: context.issuedAt,
    nonce: context.nonce,
    runnerId,
    signature: sign(
      null,
      phoneScreenProofTranscriptBytes(context),
      overrides.key ?? app.privateKey,
    ).toString("base64url"),
  };
}
const store = (signer: { deviceId: DeviceId | null; publicKeyPem: string } | null = null) => ({
  phoneScreenProofSigner: vi.fn(async () => signer),
});
const verified = (signers: ReturnType<typeof store>, signed = proof()) =>
  verifyPhoneScreenProof(signers, { deploymentId, now, ownerId, proof: signed });

describe("verifyPhoneScreenProof", () => {
  it("names the phone whose app signed it", async () => {
    const signers = store({ deviceId, publicKeyPem });
    await expect(verified(signers)).resolves.toBe(deviceId);
    // The phone is the person's own phone app's, looked up for this person only.
    expect(signers.phoneScreenProofSigner).toHaveBeenCalledWith({ ownerId, runnerId });
  });

  it("names no phone once the proof is older (or earlier) than the lifetime allows", async () => {
    const signers = store({ deviceId, publicKeyPem });
    const at = (offset: number) => proof({ issuedAt: new Date(now + offset).toISOString() });
    for (const offset of [-phoneScreenProofLifetimeMs, phoneScreenProofLifetimeMs])
      await expect(verified(signers, at(offset))).resolves.toBe(deviceId);
    // Signed by the app, so not refused: it is no proof, and the person's choice decides.
    for (const offset of [-phoneScreenProofLifetimeMs - 1, phoneScreenProofLifetimeMs + 1])
      await expect(verified(signers, at(offset))).resolves.toBeUndefined();
  });

  it("names no phone when its signer is no longer the app of one of the person's phones", async () => {
    await expect(verified(store({ deviceId: null, publicKeyPem }))).resolves.toBeUndefined();
  });

  it("refuses another key, another Opensteer, a tampered proof and a runner it does not know", async () => {
    const other = generateKeyPairSync("ed25519");
    const signers = store({ deviceId, publicKeyPem });
    for (const refused of [
      proof({ key: other.privateKey }),
      proof({ deploymentId: "dep_other" }),
      { ...proof(), nonce: "nonce-tampered-0123456" },
      // Stale as well as forged: the signature is checked first.
      proof({
        key: other.privateKey,
        issuedAt: new Date(now - phoneScreenProofLifetimeMs - 1).toISOString(),
      }),
    ])
      await expect(verified(signers, refused)).rejects.toMatchObject({
        code: "forbidden",
        message: /which phone it is/u,
      });
    await expect(verified(store(null))).rejects.toMatchObject({ code: "forbidden" });
    // A key that is not Ed25519 signs nothing.
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await expect(
      verified(
        store({
          deviceId,
          publicKeyPem: rsa.publicKey.export({ format: "pem", type: "spki" }).toString(),
        }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });
});
