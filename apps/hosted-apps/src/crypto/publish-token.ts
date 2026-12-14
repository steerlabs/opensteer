import {
  hostedAppInternalTokenAudience,
  hostedAppInternalTokenLifetimeSeconds,
  hostedAppKeysPath,
  hostedAppPublishTokenAudience,
  hostedAppPublishTokenLifetimeSeconds,
  HostPublishTokenClaimsSchema,
  type ControlPlaneAccountId,
  type HostPublishTokenClaims,
} from "@opensteer/control-plane-protocol";
import type { DeploymentId } from "@opensteer/core";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose";
import { HostedAppsError } from "../errors.js";

export interface VerifiedPublishAuthority {
  readonly accountId: ControlPlaneAccountId;
  readonly deploymentId: DeploymentId;
  readonly maxApps: number;
  readonly issuedAt: Date;
}

/**
 * Verifies short-lived Ed25519 JWTs signed by Opensteer's Account service: Hosts' publish tokens
 * (`POST /v1/host/publish-token`) and the Account's own calls, such as account deletion. The keys
 * are the ones the configured issuer serves (`/.well-known/opensteer-hosted-apps-keys`), fetched
 * once and cached, so the service shares no secret with the Account and verifies offline after.
 */
export class PublishTokenVerifier {
  readonly #keys: JWTVerifyGetKey;
  readonly #issuer: string;

  constructor(options: {
    readonly issuer: string;
    readonly publicKeyPem?: string;
    readonly keys?: JWTVerifyGetKey;
  }) {
    this.#issuer = new URL(options.issuer).origin;
    // Keep existing offline verifiers working while Account rolls out its public key endpoint.
    if (options.publicKeyPem) {
      const key = createPublicKey(options.publicKeyPem);
      if (key.asymmetricKeyType !== "ed25519")
        throw new TypeError("Expected an Ed25519 public key");
      this.#keys = async () => key;
    } else {
      this.#keys = options.keys ?? createRemoteJWKSet(new URL(hostedAppKeysPath, this.#issuer));
    }
  }

  /** The Account's own call about one account: a token for exactly it, minted moments ago. */
  async verifyInternalAuthorization(
    authorizationHeader: string | string[] | undefined,
    accountId: ControlPlaneAccountId,
  ): Promise<void> {
    const token = bearer(authorizationHeader);
    if (!token) throw new HostedAppsError("unauthorized", "Missing internal authorization");
    try {
      const { payload } = await jwtVerify(token, this.#keys, {
        algorithms: ["EdDSA"],
        issuer: this.#issuer,
        audience: hostedAppInternalTokenAudience,
        subject: accountId,
        requiredClaims: ["iat", "exp"],
        maxTokenAge: hostedAppInternalTokenLifetimeSeconds,
      });
      if (payload.exp! - payload.iat! > hostedAppInternalTokenLifetimeSeconds) {
        throw new Error("Token lifetime out of bounds");
      }
    } catch {
      throw new HostedAppsError("unauthorized", "Invalid internal authorization");
    }
  }

  async verifyAuthorization(
    authorizationHeader: string | string[] | undefined,
  ): Promise<VerifiedPublishAuthority> {
    const token = bearer(authorizationHeader);
    if (!token) {
      throw new HostedAppsError("unauthorized", "Missing publish authorization token");
    }
    return this.verifyToken(token);
  }

  async verifyToken(token: string): Promise<VerifiedPublishAuthority> {
    try {
      const verified = await jwtVerify(token, this.#keys, {
        algorithms: ["EdDSA"],
        issuer: this.#issuer,
        audience: hostedAppPublishTokenAudience,
        maxTokenAge: hostedAppPublishTokenLifetimeSeconds + 60,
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

function bearer(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  return (typeof raw === "string" ? /^Bearer\s+([^\s]+)$/u.exec(raw.trim()) : null)?.[1] ?? null;
}

/** Helper used by tests to sign Ed25519 publish tokens as the Account does. */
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
