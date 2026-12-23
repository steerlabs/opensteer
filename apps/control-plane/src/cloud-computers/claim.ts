import { createHash, createPublicKey, verify } from "node:crypto";
import {
  ManagedHomeClaimClaimsSchema,
  managedHomeClaimReceiptSigningBytes,
  type CloudComputerId,
  type ManagedHomeClaimClaims,
  type ManagedHomeClaimReceipt,
  type ManagedHomeClaimRequest,
} from "@opensteer/control-plane-protocol";
import {
  hostKeyFingerprint,
  verifyHostDiscoveryEnvelope,
  type HostDiscoveryEnvelope,
} from "@opensteer/deployment-authority";
import { ControlPlaneError } from "../server/errors.js";
import type { CloudComputerClaimJob, CloudComputerStore } from "./store.js";

type Store = Pick<CloudComputerStore, "claimForHome" | "claimMaterial" | "recordClaim">;
const conflict = (message: string) => new ControlPlaneError("conflict", message);

/**
 * Gives a booted Home to the person who bought it. The Home asks, so nothing has to reach it: it
 * proves it is the identity Account pinned at boot-complete, gets the sealed setup code with a
 * freshly signed assertion naming the owner, and returns its signed receipt. A lost answer is
 * recovered by asking again: the Home answers the same claim with its first receipt.
 */
export class CloudComputerClaims {
  readonly #store: Store;
  readonly #sign: (claims: ManagedHomeClaimClaims) => Promise<string>;
  readonly #issuer: string;
  readonly #now: () => number;

  constructor(input: {
    readonly store: Store;
    readonly sign: (claims: ManagedHomeClaimClaims) => Promise<string>;
    readonly issuer: URL;
    readonly now?: () => number;
  }) {
    this.#store = input.store;
    this.#sign = input.sign;
    this.#issuer = input.issuer.origin;
    this.#now = input.now ?? Date.now;
  }

  /** What the Home needs to take its owner, or null once its receipt is recorded. */
  async offer(
    id: CloudComputerId,
    authorization: string | undefined,
    envelope: HostDiscoveryEnvelope,
  ): Promise<ManagedHomeClaimRequest | null> {
    const job = await this.#store.claimForHome(id, authorization);
    if (!job) return null;
    const document = pinnedDocument(job, envelope);
    const material = await this.#store.claimMaterial(job);
    const issuedAt = Math.floor(this.#now() / 1_000);
    const assertion = await this.#sign(
      ManagedHomeClaimClaimsSchema.parse({
        tokenUse: "opensteer-managed-home-claim",
        iss: this.#issuer,
        aud: document.canonicalOrigin,
        sub: job.accountId,
        iat: issuedAt,
        exp: issuedAt + 120,
        jti: `mhc_${crypto.randomUUID()}`,
        authority: {
          canonicalOrigin: document.canonicalOrigin,
          deploymentId: job.deploymentId,
          hostInstanceId: document.hostInstanceId,
          hostKeyFingerprint: job.hostKeyFingerprint,
        },
        claim: { cloudComputerId: job.id, generation: job.generation },
        owner: material.owner,
        link: {
          generation: material.linkGeneration,
          hostCredentialSha256: sha256(material.hostCredential),
        },
      }),
    );
    return {
      schemaVersion: 1,
      setupCode: material.setupCode,
      assertion,
      hostCredential: material.hostCredential,
    };
  }

  /** Records the Home's receipt for exactly the claim it was offered. */
  async record(
    id: CloudComputerId,
    authorization: string | undefined,
    envelope: HostDiscoveryEnvelope,
    receipt: ManagedHomeClaimReceipt,
  ): Promise<void> {
    const job = await this.#store.claimForHome(id, authorization);
    if (!job) return;
    const document = pinnedDocument(job, envelope);
    const material = await this.#store.claimMaterial(job);
    const answered = receipt.document;
    if (
      receipt.publicKey.spki !== envelope.publicKey.spki ||
      !verify(
        null,
        managedHomeClaimReceiptSigningBytes(answered),
        createPublicKey({
          key: Buffer.from(receipt.publicKey.spki, "base64url"),
          format: "der",
          type: "spki",
        }),
        Buffer.from(receipt.signature, "base64url"),
      ) ||
      answered.account.issuer !== this.#issuer ||
      answered.account.subject !== job.accountId ||
      answered.authority.canonicalOrigin !== document.canonicalOrigin ||
      answered.authority.deploymentId !== job.deploymentId ||
      answered.authority.hostInstanceId !== document.hostInstanceId ||
      answered.authority.hostKeyFingerprint !== job.hostKeyFingerprint ||
      answered.claim.cloudComputerId !== job.id ||
      answered.claim.generation !== job.generation ||
      answered.linkGeneration !== material.linkGeneration ||
      answered.hostCredentialSha256 !== sha256(material.hostCredential)
    )
      throw conflict("The receipt is for a different claim");
    if (!(await this.#store.recordClaim(job, receipt, envelope)))
      throw conflict("This Cloud Computer cannot take its owner now");
  }
}

/** The Home's own signed discovery, which must be the identity pinned at boot-complete. */
function pinnedDocument(job: CloudComputerClaimJob, envelope: HostDiscoveryEnvelope) {
  let document;
  try {
    document = verifyHostDiscoveryEnvelope(envelope);
  } catch {
    throw conflict("The Home's identity didn't verify");
  }
  if (
    document.canonicalOrigin !== `https://${job.hostname}` ||
    document.deploymentId !== job.deploymentId ||
    hostKeyFingerprint(envelope.publicKey.spki) !== job.hostKeyFingerprint
  )
    throw conflict("This is a different Home");
  return document;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}
