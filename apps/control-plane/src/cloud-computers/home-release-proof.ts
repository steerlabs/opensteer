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
// Fulcio's "Source Repository Identifier" (15) and "Token Subject" (24). An environment also has a
// field of its own (23), which is missing without one. What has to be there is the safer thing to ask.
const fulcio = (field: number) => ({ id: [1, 3, 6, 1, 4, 1, 57264, 1, field] });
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
    oids: [{ oid: fulcio(15), value: Buffer.from(maker.repositoryId) }],
  });
  // The library's own check of this name takes it as a pattern, which a branch "main-2" also fits.
  if (signer.identity?.subjectAlternativeName !== maker.workflow)
    throw new Error("Another workflow or branch made this release");
  // Says what it found: GitHub gives a renamed repository another form of it, and our release run
  // checks its own signature with this very function so that somebody sees it there.
  const subject = signer.identity.oids
    ?.find(({ oid }) => oid?.id.join(".") === fulcio(24).id.join("."))
    // Behind the two bytes that say "text" and how long it is.
    ?.value.subarray(2);
  if (!subject?.equals(Buffer.from(maker.subject)))
    throw new Error(`Signed for "${subject?.toString() ?? "nobody"}", not "${maker.subject}"`);
  if (
    bundle.content.$case !== "dsseEnvelope" ||
    bundle.content.dsseEnvelope.payloadType !== "application/vnd.in-toto+json"
  )
    throw new Error("The proof says nothing about where a file came from");
  const { subject: files } = statementSchema.parse(
    JSON.parse(Buffer.from(bundle.content.dsseEnvelope.payload).toString("utf8")),
  );
  const sha256 = createHash("sha256").update(file).digest("hex");
  if (!files.some(({ digest }) => digest.sha256 === sha256))
    throw new Error("The proof is about another file");
}
