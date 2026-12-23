import { apiRead, browserAction } from "@opensteer/shared/browserCookies";
import {
  hostedAppInternalAccountDeletePath,
  hostedAppInternalTokenAudience,
  hostedAppInternalTokenLifetimeSeconds,
  hostedAppKeysPath,
  hostedAppMaxArchiveBytes,
  hostedAppPublishTokenAudience,
  hostedAppPublishTokenLifetimeSeconds,
  hostPublishTokenPath,
  hostPublishTrackHeader,
  type ControlPlaneAccountId,
  type HostPublishTokenResponse,
} from "@opensteer/control-plane-protocol";
import type { FastifyInstance } from "fastify";
import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { calculateJwkThumbprint, exportJWK, SignJWT, type JWK } from "jose";
import type { ControlPlaneStore, HostAuthority } from "../database/store.js";
import { ControlPlaneError } from "../server/errors.js";

export interface HostedAppsPublishingBridgeConfig {
  readonly publishApiUrl: string;
  readonly hostedAppsDomain: string;
  readonly issuer: string;
  readonly tokenSigningKeyPem: string;
  readonly maxAppsPerAccount: number;
  readonly betaOnly?: boolean;
  readonly fetch?: typeof fetch;
  readonly nowSeconds?: () => number;
}

/**
 * Thin Account-side bridge to the standalone hosted-apps service on Fly.io:
 * 1. Mints short-lived Ed25519 JWTs for linked Hosts (`POST /v1/host/publish-token`).
 * 2. Serves the public key those tokens verify against (`GET /.well-known/opensteer-hosted-apps-keys`),
 *    so the publishing service needs only this Account's origin and the two share no secret.
 * 3. Tells hosted-apps, with a token of its own, when an Opensteer Account is deleted so all
 *    published static & server apps for that account are revoked and torn down.
 */
export class HostedAppsPublishingBridge {
  readonly #publishApiUrl: string;
  readonly #hostedAppsDomain: string;
  readonly #issuer: string;
  readonly #privateKey: KeyObject;
  readonly #maxAppsPerAccount: number;
  readonly betaOnly: boolean;
  readonly #fetch: typeof fetch;
  readonly #nowSeconds: () => number;
  readonly #publicKey: Promise<JWK & { readonly kid: string }>;

  constructor(config: HostedAppsPublishingBridgeConfig) {
    this.#privateKey = createPrivateKey(config.tokenSigningKeyPem);
    if (this.#privateKey.asymmetricKeyType !== "ed25519") {
      throw new TypeError("OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY must be an Ed25519 private key");
    }
    this.#publishApiUrl = new URL(config.publishApiUrl).origin;
    this.#hostedAppsDomain = config.hostedAppsDomain.toLowerCase();
    this.#issuer = new URL(config.issuer).origin;
    this.#maxAppsPerAccount = config.maxAppsPerAccount;
    this.betaOnly = config.betaOnly ?? false;
    this.#fetch = config.fetch ?? fetch;
    this.#nowSeconds = config.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
    const publicKey = createPublicKey(this.#privateKey);
    this.#publicKey = (async () => {
      const jwk = await exportJWK(publicKey);
      return { ...jwk, kid: await calculateJwkThumbprint(jwk), alg: "EdDSA", use: "sig" };
    })();
  }

  /** The public keys the publishing service verifies this Account's tokens with. */
  async keys(): Promise<{ readonly keys: readonly JWK[] }> {
    return { keys: [await this.#publicKey] };
  }

  async issueToken(
    authority: HostAuthority,
    issuedAt = this.#nowSeconds(),
  ): Promise<HostPublishTokenResponse> {
    if (!authority.ownerAccountId) {
      throw new ControlPlaneError("unauthorized", "Host credential is missing account ownership");
    }
    const iat = issuedAt;
    const exp = iat + hostedAppPublishTokenLifetimeSeconds;
    const token = await new SignJWT({
      tokenUse: hostedAppPublishTokenAudience,
      deploymentId: authority.deploymentId,
      maxApps: this.#maxAppsPerAccount,
    })
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: (await this.#publicKey).kid })
      .setIssuer(this.#issuer)
      .setAudience(hostedAppPublishTokenAudience)
      .setSubject(authority.ownerAccountId)
      .setIssuedAt(iat)
      .setExpirationTime(exp)
      .sign(this.#privateKey);

    return {
      enabled: true,
      publishApiUrl: this.#publishApiUrl,
      hostedAppsDomain: this.#hostedAppsDomain,
      token,
      expiresAt: new Date(exp * 1_000).toISOString(),
      maxAppsPerAccount: this.#maxAppsPerAccount,
      maxArchiveBytes: hostedAppMaxArchiveBytes,
    };
  }

  async destroyAccountApps(accountId: ControlPlaneAccountId): Promise<void> {
    const iat = this.#nowSeconds();
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT", kid: (await this.#publicKey).kid })
      .setIssuer(this.#issuer)
      .setAudience(hostedAppInternalTokenAudience)
      .setSubject(accountId)
      .setIssuedAt(iat)
      .setExpirationTime(iat + hostedAppInternalTokenLifetimeSeconds)
      .sign(this.#privateKey);
    const url = new URL(hostedAppInternalAccountDeletePath(accountId), this.#publishApiUrl);
    const response = await this.#fetch(url, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${token}`,
      },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    const detail = response.ok ? "" : (await response.text().catch(() => "")).slice(0, 300);
    if (response.ok) {
      await response.body?.cancel();
      return;
    }
    throw new ControlPlaneError(
      "conflict",
      `Could not destroy hosted apps before account deletion (HTTP ${response.status}): ${detail}`,
    );
  }
}

export function registerHostedAppPublishTokenRoute(
  app: FastifyInstance,
  dependencies: {
    readonly store: Pick<ControlPlaneStore, "authenticateHostPublishCredential">;
    readonly bridge?: HostedAppsPublishingBridge;
  },
): void {
  app.post(hostPublishTokenPath, browserAction(), async (request, reply) => {
    const issuedAt = Math.floor(Date.now() / 1_000);
    const authority = await dependencies.store.authenticateHostPublishCredential(
      Array.isArray(request.headers.authorization)
        ? request.headers.authorization[0]
        : request.headers.authorization,
    );
    const response: HostPublishTokenResponse =
      dependencies.bridge &&
      (!dependencies.bridge.betaOnly || request.headers[hostPublishTrackHeader] === "beta")
        ? await dependencies.bridge.issueToken(authority, issuedAt)
        : { enabled: false };
    return reply.header("cache-control", "no-store").send(response);
  });
  const bridge = dependencies.bridge;
  if (bridge) {
    app.get(hostedAppKeysPath, apiRead(), async (_request, reply) =>
      reply.header("cache-control", "public, max-age=300").send(await bridge.keys()),
    );
  }
}
