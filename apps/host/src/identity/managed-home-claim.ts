import { createHash, sign } from "node:crypto";
import {
  CloudComputerClaimReceiptResponseSchema,
  CloudComputerClaimResponseSchema,
  cloudComputerClaimPath,
  cloudComputerClaimReceiptPath,
  CloudComputerIdSchema,
  ManagedHomeClaimReceiptDocumentSchema,
  ManagedHomeClaimReceiptSchema,
  ManagedHomeClaimRequestSchema,
  managedHomeClaimReceiptSigningBytes,
  type ManagedHomeClaimReceipt,
} from "@opensteer/control-plane-protocol";
import { OpensteerError, type HostInstanceId, type HostKeyFingerprint } from "@opensteer/core";
import type { HostDiscoveryEnvelope } from "@opensteer/deployment-authority";
import type { IdentityService } from "@opensteer/identity";
import type { PersonalAccountGrantVerifier } from "../access/personal-account-grant-verifier.js";
import type { HostKeyPair } from "./host-keys.js";

/**
 * The Account-bound claim of an Opensteer Cloud Computer's Home: the setup code
 * the Account sealed at checkout, an Account-signed assertion naming the owner,
 * and the Account link credential the assertion pins. Every binding is this
 * Home's own: its deployment identity, canonical origin and claim generation.
 */
interface ManagedClaimTarget {
  readonly cloudComputerId: string;
  readonly generation: number;
}

export class ManagedHomeClaimService {
  readonly #identity: Pick<IdentityService, "claimManagedOwner">;
  readonly #verifier: Pick<PersonalAccountGrantVerifier, "issuer" | "verifyManagedHomeClaim">;
  readonly #managed: ManagedClaimTarget;
  readonly #authority: {
    readonly canonicalOrigin: string;
    readonly deploymentId: string;
    readonly hostInstanceId: HostInstanceId;
    readonly hostKeyFingerprint: HostKeyFingerprint;
  };
  readonly #keys: Pick<HostKeyPair, "privateKey" | "publicKey">;
  readonly #now: () => Date;
  readonly #onClaimed: (() => void) | undefined;

  constructor(options: {
    readonly identity: Pick<IdentityService, "claimManagedOwner">;
    readonly verifier: Pick<PersonalAccountGrantVerifier, "issuer" | "verifyManagedHomeClaim">;
    readonly managed: ManagedClaimTarget;
    readonly authority: {
      readonly canonicalOrigin: string;
      readonly deploymentId: string;
      readonly hostInstanceId: HostInstanceId;
      readonly hostKeyFingerprint: HostKeyFingerprint;
    };
    readonly keys: Pick<HostKeyPair, "privateKey" | "publicKey">;
    readonly now?: () => Date;
    readonly onClaimed?: () => void;
  }) {
    this.#identity = options.identity;
    this.#verifier = options.verifier;
    this.#managed = options.managed;
    this.#authority = options.authority;
    this.#keys = options.keys;
    this.#now = options.now ?? (() => new Date());
    this.#onClaimed = options.onClaimed;
  }

  async claim(input: unknown): Promise<ManagedHomeClaimReceipt> {
    const request = ManagedHomeClaimRequestSchema.parse(input);
    const claims = await this.#verifier.verifyManagedHomeClaim(request.assertion);
    const authority = this.#authority;
    if (
      claims.authority.deploymentId !== authority.deploymentId ||
      claims.authority.hostInstanceId !== authority.hostInstanceId ||
      claims.authority.hostKeyFingerprint !== authority.hostKeyFingerprint ||
      claims.authority.canonicalOrigin !== authority.canonicalOrigin
    )
      throw new OpensteerError({
        code: "forbidden",
        message: "This claim is for a different Home",
        reason: "managed-home-identity-mismatch",
      });
    if (
      claims.claim.cloudComputerId !== this.#managed.cloudComputerId ||
      claims.claim.generation !== this.#managed.generation
    )
      throw new OpensteerError({
        code: "conflict",
        message: "This claim is for another generation of this Cloud Computer",
        reason: "managed-home-generation-stale",
      });
    const credentialDigest = sha256(request.hostCredential);
    if (claims.link.hostCredentialSha256 !== credentialDigest)
      throw new OpensteerError({
        code: "forbidden",
        message: "The Account link credential does not match this claim",
        reason: "managed-home-link-mismatch",
      });
    const document = ManagedHomeClaimReceiptDocumentSchema.parse({
      purpose: "opensteer-managed-home-claim-receipt",
      documentVersion: 1,
      account: { issuer: this.#verifier.issuer, subject: claims.sub },
      authority,
      claim: claims.claim,
      linkGeneration: claims.link.generation,
      hostCredentialSha256: credentialDigest,
      claimedAt: this.#now().toISOString(),
    });
    const receipt = ManagedHomeClaimReceiptSchema.parse({
      document,
      publicKey: {
        algorithm: "Ed25519",
        spki: this.#keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      },
      signature: sign(
        null,
        managedHomeClaimReceiptSigningBytes(document),
        this.#keys.privateKey,
      ).toString("base64url"),
    });
    const result = await this.#identity.claimManagedOwner({
      claimKey: `${claims.claim.cloudComputerId}:${claims.claim.generation}:${claims.sub}`,
      cloudComputerId: claims.claim.cloudComputerId,
      issuer: this.#verifier.issuer,
      // The Home's Account link commits with its owner: push and the hosted
      // OAuth broker speak for this Home from the moment it is claimed.
      commit: async (transaction, existing) => {
        const now = this.#now();
        const generation = {
          grantId: claims.jti,
          hostCredential: request.hostCredential,
          linkGeneration: claims.link.generation,
          updatedAt: now,
        };
        if (existing) {
          await transaction
            .updateTable("personalRemoteAccountLink")
            .set(generation)
            .where("singletonKey", "=", "opensteer-account")
            .executeTakeFirstOrThrow();
          return;
        }
        await transaction
          .insertInto("personalRemoteAccountLink")
          .values({
            challengeId: claims.claim.cloudComputerId,
            ...generation,
            issuer: this.#verifier.issuer,
            linkedAt: now,
            singletonKey: "opensteer-account",
            state: "active",
            subject: claims.sub,
          })
          .executeTakeFirstOrThrow();
      },
      owner: claims.owner,
      receipt,
      setupCode: request.setupCode,
      subject: claims.sub,
    });
    const committed = ManagedHomeClaimReceiptSchema.parse(result.receipt);
    // The same claim again answers its first receipt only with the credential it installed.
    if (result.replayed && committed.document.hostCredentialSha256 !== credentialDigest)
      throw new OpensteerError({
        code: "conflict",
        message: "This Home was claimed with a different Account link credential",
        reason: "managed-home-link-mismatch",
      });
    this.#onClaimed?.();
    return committed;
  }
}

/**
 * Asks the Account whose Home this is, takes that owner and returns the signed receipt. The Home
 * always dials out, so nothing has to reach it. Every step can be repeated: the Account hands out
 * the same claim until it has the receipt, and the Home answers it with its first one.
 */
export class ManagedHomeClaimer {
  readonly #service: Pick<ManagedHomeClaimService, "claim">;
  readonly #authorityEnvelope: HostDiscoveryEnvelope;
  readonly #managed: ManagedClaimTarget & {
    readonly accountOrigin: URL;
    readonly oidc: { readonly clientId: string; readonly clientSecret: string };
  };
  readonly #fetch: typeof globalThis.fetch;
  readonly #retryMs: number;
  readonly #onRecorded: () => void;
  readonly #onError: (error: unknown) => void;
  readonly #ending = new AbortController();
  #timer: NodeJS.Timeout | undefined;
  #attempts = 0;

  constructor(options: {
    readonly service: Pick<ManagedHomeClaimService, "claim">;
    readonly authorityEnvelope: HostDiscoveryEnvelope;
    readonly managed: ManagedClaimTarget & {
      readonly accountOrigin: URL;
      readonly oidc: { readonly clientId: string; readonly clientSecret: string };
    };
    readonly fetch?: typeof globalThis.fetch;
    /** The first wait; each later one doubles, up to a minute. */
    readonly retryMs?: number;
    /** The Account has the receipt: from now on this Home's own credential counts there. */
    readonly onRecorded: () => void;
    readonly onError: (error: unknown) => void;
  }) {
    this.#service = options.service;
    this.#authorityEnvelope = options.authorityEnvelope;
    this.#managed = options.managed;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#retryMs = options.retryMs ?? 1_000;
    this.#onRecorded = options.onRecorded;
    this.#onError = options.onError;
  }

  start(): void {
    if (this.#ending.signal.aborted || this.#timer) return;
    this.#schedule(0);
  }

  close(): void {
    this.#ending.abort();
    clearTimeout(this.#timer);
  }

  #schedule(delayMs: number): void {
    this.#timer = setTimeout(() => {
      void this.#exchange().catch((error: unknown) => {
        if (this.#ending.signal.aborted) return;
        // Before boot-complete is recorded the Account knows no Home to give an owner: expected.
        if (!(error instanceof ClaimNotOpen)) this.#onError(error);
        this.#schedule(Math.min(60_000, this.#retryMs * 2 ** Math.min(this.#attempts++, 6)));
      });
    }, delayMs);
    this.#timer.unref();
  }

  async #exchange(): Promise<void> {
    const id = CloudComputerIdSchema.parse(this.#managed.cloudComputerId);
    const authorityEnvelope = this.#authorityEnvelope;
    const { claim } = CloudComputerClaimResponseSchema.parse(
      await this.#post(cloudComputerClaimPath(id), { authorityEnvelope }),
    );
    if (claim) {
      const receipt = await this.#service.claim(claim);
      CloudComputerClaimReceiptResponseSchema.parse(
        await this.#post(cloudComputerClaimReceiptPath(id), { authorityEnvelope, receipt }),
      );
    }
    this.#onRecorded();
  }

  async #post(path: string, body: object): Promise<unknown> {
    const { accountOrigin, oidc } = this.#managed;
    const response = await this.#fetch(new URL(path, accountOrigin), {
      method: "POST",
      // Never followed: the answer comes from the Account's own origin or not at all.
      redirect: "manual",
      signal: AbortSignal.any([this.#ending.signal, AbortSignal.timeout(15_000)]),
      headers: {
        authorization:
          "Basic " + Buffer.from(`${oidc.clientId}:${oidc.clientSecret}`).toString("base64"),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (response.status === 401) throw new ClaimNotOpen();
    if (!response.ok)
      throw new Error(`The Account refused this Home's claim (HTTP ${response.status})`);
    return response.json();
  }
}

class ClaimNotOpen extends Error {}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("base64url");
}
