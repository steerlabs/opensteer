import { createPublicKey, verify } from "node:crypto";
import {
  OpensteerError,
  phoneScreenProofLifetimeMs,
  phoneScreenProofTranscriptBytes,
  type DeviceId,
  type UserId,
} from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import type { PhoneScreenProof } from "@opensteer/protocol";

/**
 * The phone the Opensteer app on a plugged-in Android phone says it is. A proof its runner did
 * not sign is refused. One it signed names its phone while it is recent and that runner is still
 * the app of one of the person's own phones; otherwise it names none, as if there were no proof,
 * and the person's choice decides. It only names a phone the person already has and grants
 * nothing, so a proof seen before is not refused.
 */
export async function verifyPhoneScreenProof(
  store: Pick<OpensteerStore, "phoneScreenProofSigner">,
  input: {
    readonly deploymentId: string;
    readonly now: number;
    readonly ownerId: UserId;
    readonly proof: PhoneScreenProof;
  },
): Promise<DeviceId | undefined> {
  const { proof } = input;
  const signer = await store.phoneScreenProofSigner({
    ownerId: input.ownerId,
    runnerId: proof.runnerId,
  });
  if (!signer || !signed(signer.publicKeyPem, input.deploymentId, proof))
    throw new OpensteerError({
      code: "forbidden",
      message:
        "Opensteer on the plugged-in phone could not show which phone it is. Open Opensteer on the phone and try again.",
    });
  const fresh = Math.abs(input.now - Date.parse(proof.issuedAt)) <= phoneScreenProofLifetimeMs;
  return fresh ? (signer.deviceId ?? undefined) : undefined;
}

function signed(publicKeyPem: string, deploymentId: string, proof: PhoneScreenProof): boolean {
  try {
    return verify(
      null,
      phoneScreenProofTranscriptBytes({
        deploymentId,
        issuedAt: proof.issuedAt,
        nonce: proof.nonce,
        runnerId: proof.runnerId,
      }),
      createPublicKey(publicKeyPem),
      Buffer.from(proof.signature, "base64url"),
    );
  } catch {
    // A key that is not Ed25519 (or not a key) signed nothing.
    return false;
  }
}
