import {
  hostedAppPublishTokenAudience,
  hostedAppPublishTokenLifetimeSeconds,
  HostPublishTokenClaimsSchema,
  type ControlPlaneAccountId,
  type HostPublishTokenClaims,
} from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { HostedAppsError } from "../errors.js";

export interface VerifiedPublishAuthority {
  readonly accountId: ControlPlaneAccountId;
  readonly deploymentId: DeploymentId;
  readonly maxApps: number;
  readonly issuedAt: Date;
}

/**
 * Verifies short-lived Ed25519 JWTs signed by Opensteer's Account service
 * (`POST /v1/host/publish-token`). Verification is 100% offline using the
 * Account's public key — zero synchronous round-trips to Account or Cloud SQL.
 */
export class PublishTokenVerifier {
  readonly #publicKey: KeyObject;
  readonly #issuer: string;

  constructor(options: { readonly publicKeyPem: string; readonly issuer: string }) {
    this.#publicKey = createPublicKey(options.publicKeyPem);
    if (this.#publicKey.asymmetricKeyType !== "ed25519") {
      throw new TypeError("Publish token verification requires an Ed25519 public key");
    }
    this.#issuer = new URL(options.issuer).origin;
  }

  async verifyAuthorization(
    authorizationHeader: string | string[] | undefined,
  ): Promise<VerifiedPublishAuthority> {
    const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
    const match = typeof raw === "string" ? /^Bearer\s+([^\s]+)$/u.exec(raw.trim()) : null;
    if (!match) {
      throw new HostedAppsError("unauthorized", "Missing publish authorization token");
    }
    return this.verifyToken(match[1]!);
  }

  async verifyToken(token: string): Promise<VerifiedPublishAuthority> {
    try {
      const verified = await jwtVerify(token, this.#publicKey, {
        algorithms: ["EdDSA"],
        issuer: this.#issuer,
        audience: hostedAppPublishTokenAudience,
      });
      const claims: HostPublishTokenClaims = HostPublishTokenClaimsSchema.parse(verified.payload);
      if (
        claims.exp <= claims.iat ||
        claims.exp - claims.iat > hostedAppPublishTokenLifetimeSeconds + 60
      ) {
        throw new Error("Token lifetime out of bounds");
      }
      return {
        accountId: claims.sub,
        deploymentId: claims.deploymentId,
        maxApps: claims.maxApps,
        issuedAt: new Date(claims.iat * 1_000),
      };
    } catch {
      throw new HostedAppsError(
        "unauthorized",
        "Publish authorization token is invalid or expired",
      );
    }
  }
}

/** Helper used by tests and Account token minting to sign Ed25519 publish tokens. */
export async function signPublishToken(input: {
  readonly privateKeyPem: string;
  readonly issuer: string;
  readonly accountId: ControlPlaneAccountId;
  readonly deploymentId: DeploymentId;
  readonly maxApps: number;
  readonly nowSeconds?: number;
  readonly ttlSeconds?: number;
}): Promise<{ readonly token: string; readonly expiresAt: string }> {
  const privateKey = createPrivateKey(input.privateKeyPem);
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new TypeError("Publish token signing requires an Ed25519 private key");
  }
  const iat = input.nowSeconds ?? Math.floor(Date.now() / 1_000);
  const ttl = Math.min(
    input.ttlSeconds ?? hostedAppPublishTokenLifetimeSeconds,
    hostedAppPublishTokenLifetimeSeconds,
  );
  const exp = iat + ttl;
  const issuer = new URL(input.issuer).origin;
  const token = await new SignJWT({
    tokenUse: hostedAppPublishTokenAudience,
    deploymentId: input.deploymentId,
    maxApps: input.maxApps,
  })
    .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
    .setIssuer(issuer)
    .setAudience(hostedAppPublishTokenAudience)
    .setSubject(input.accountId)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(privateKey);
  return { token, expiresAt: new Date(exp * 1_000).toISOString() };
}
