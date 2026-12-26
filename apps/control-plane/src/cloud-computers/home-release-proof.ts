import { bundleFromJSON } from "@sigstore/bundle";
import { TrustedRoot } from "@sigstore/protobuf-specs";
import { Verifier, toSignedEntity, toTrustMaterial } from "@sigstore/verify";
import { createHash } from "node:crypto";
import { z } from "zod";
import root from "./sigstore-trusted-root.json" with { type: "json" };

/** The workflow, on one branch of one repository, whose releases a Cloud Computer may run. */
export interface ReleaseMaker {
  readonly workflow: string;
  /** GitHub's own number for the repository. It stays the same when a name is given away. */
  readonly repositoryId: string;
  /**
   * Whom GitHub gave the identity to. A job in an environment has that in here in place of the
   * branch, and other jobs of the same workflow run whatever their packages bring.
   */
  readonly subject: string;
}

export const opensteerReleases: ReleaseMaker = {
  workflow: "https://github.com/steerlabs/opensteer/.github/workflows/release.yml@refs/heads/main",
  repositoryId: "1155837015",
  subject: "repo:steerlabs/opensteer:ref:refs/heads/main",
};

const issuer = "https://token.actions.githubusercontent.com";
// Fulcio's "Source Repository Identifier" and "Token Subject". Its "Deployment Environment" (23) is no
// help: GitHub's own CLI is released from an environment, and there the field is empty.
const fulcio = (field: number) => ({ id: [1, 3, 6, 1, 4, 1, 57264, 1, field] });
/** A short DER UTF8String, as the certificate holds it. */
const der = (text: string) => Buffer.concat([Buffer.from([0x0c, text.length]), Buffer.from(text)]);
const statementSchema = z.object({
  predicateType: z.literal("https://slsa.dev/provenance/v1"),
  subject: z.array(z.object({ digest: z.object({ sha256: z.string() }) })).min(1),
});

/**
 * Throws unless `proof` shows that exactly this file came out of that workflow. GitHub signs which
 * workflow ran, Sigstore's public log keeps the signature, and both are checked here against the
 * keys in sigstore-trusted-root.json (`gh attestation trusted-root`, its first line). No one is asked.
 */
export function requireReleaseProof(
  file: Uint8Array,
  proof: unknown,
  maker: ReleaseMaker = opensteerReleases,
): void {
  const bundle = bundleFromJSON(proof);
  const verifier = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(root)), {
    ctlogThreshold: 1,
    tlogThreshold: 1,
    timestampThreshold: 1,
  });
  const signer = verifier.verify(toSignedEntity(bundle), {
    extensions: { issuer },
    oids: [
      { oid: fulcio(15), value: der(maker.repositoryId) },
      { oid: fulcio(24), value: der(maker.subject) },
    ],
  });
  // The library's own check of this name takes it as a pattern, which a branch "main-2" also fits.
  if (signer.identity?.subjectAlternativeName !== maker.workflow)
    throw new Error("Another workflow or branch made this release");
  if (
    bundle.content.$case !== "dsseEnvelope" ||
    bundle.content.dsseEnvelope.payloadType !== "application/vnd.in-toto+json"
  )
    throw new Error("The proof says nothing about where a file came from");
  const { subject } = statementSchema.parse(
    JSON.parse(Buffer.from(bundle.content.dsseEnvelope.payload).toString("utf8")),
  );
  const sha256 = createHash("sha256").update(file).digest("hex");
  if (!subject.some(({ digest }) => digest.sha256 === sha256))
    throw new Error("The proof is about another file");
}
