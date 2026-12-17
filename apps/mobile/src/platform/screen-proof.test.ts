import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  phoneScreenProofAction,
  phoneScreenProofComponent,
  phoneScreenProofTranscriptBytes,
} from "@opensteer/core";
import { PhoneScreenProofSchema } from "@opensteer/protocol";
import { expect, it } from "vitest";

/*
 * The Android app's answer to screen setup over ADB (ScreenProofReceiver), checked from the
 * TypeScript side: the receiver the module's manifest declares is the one the Home's setup calls,
 * and the bytes the Kotlin signs are the transcript packages/core verifies. ScreenProofsTest.kt
 * pins the same vector, signed with the device-proof vectors' runner seed.
 */
const vectors = JSON.parse(
  readFileSync(
    new URL("../../../../packages/runner-auth/fixtures/device-proofs.v1.json", import.meta.url),
    "utf8",
  ),
) as { readonly runnerSeed: string; readonly publicKeyPem: string };
const manifest = readFileSync(
  new URL("../../modules/phone-connection/android/src/main/AndroidManifest.xml", import.meta.url),
  "utf8",
);
const proof = {
  deploymentId: "dep_0192f4a1-0000-4000-8000-000000000001",
  runnerId: "rnr_0192f4a1-1111-4111-8111-111111111111",
  nonce: "n0nce_Of-Twenty4Chars-xyz",
  issuedAt: "2026-11-12T18:30:00.000Z",
};
const kotlinSignature =
  "PopIOX_r_VIZqwxu2mpX3W2Wr2GnGCziud2pbUF6F7kCbchUkmQUcZxo-4Ryk-dP01_zvZLM7lgHE1bIBSPvAg";

it("declares the receiver the setup broadcasts to, reachable only by the ADB shell", () => {
  const [pkg, receiver] = phoneScreenProofComponent.split("/");
  expect(pkg).toBe("com.opensteer.mobile");
  const declared = /<receiver\b([^>]*)>([\s\S]*?)<\/receiver>/u.exec(manifest);
  expect(declared, "the module declares no receiver").not.toBeNull();
  const [, attributes, body] = declared!;
  expect(attributes).toContain(`android:name="${receiver}"`);
  expect(attributes).toContain('android:exported="true"');
  expect(attributes).toContain('android:permission="android.permission.DUMP"');
  expect(body).toContain(`<action android:name="${phoneScreenProofAction}" />`);
});

it("signs exactly the transcript the Home verifies, byte for byte", () => {
  const bytes = phoneScreenProofTranscriptBytes(proof);
  expect(new TextDecoder().decode(bytes)).toBe(
    JSON.stringify([
      "opensteer-phone-screen-v1",
      proof.deploymentId,
      proof.runnerId,
      proof.nonce,
      proof.issuedAt,
    ]),
  );
  const key = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.from(vectors.runnerSeed, "hex"),
    ]),
    format: "der",
    type: "pkcs8",
  });
  expect(sign(null, bytes, key).toString("base64url")).toBe(kotlinSignature);
  expect(
    verify(
      null,
      bytes,
      createPublicKey(vectors.publicKeyPem),
      Buffer.from(kotlinSignature, "base64url"),
    ),
  ).toBe(true);
  // What the receiver writes, less the Opensteer the command already names, is what it accepts.
  const { deploymentId: _named, ...carried } = proof;
  expect(PhoneScreenProofSchema.safeParse({ ...carried, signature: kotlinSignature }).success).toBe(
    true,
  );
});
