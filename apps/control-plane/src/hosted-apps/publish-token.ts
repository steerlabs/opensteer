import {
  hostedAppInternalAccountDeletePath,
  hostedAppMaxArchiveBytes,
  hostedAppPublishTokenAudience,
  hostedAppPublishTokenLifetimeSeconds,
  hostPublishTokenPath,
  type ControlPlaneAccountId,
  type HostPublishTokenResponse,
} from "@opensteer/control-plane-protocol";
import type { FastifyInstance } from "fastify";
import { createPrivateKey, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";
import type { ControlPlaneStore, HostAuthority } from "../database/store.js";
import { ControlPlaneError } from "../server/errors.js";

export interface HostedAppsPublishingBridgeConfig {
  readonly publishApiUrl: string;
  readonly hostedAppsDomain: string;
  readonly issuer: string;
  readonly tokenSigningKeyPem: string;
  readonly internalToken: string;
  readonly maxAppsPerAccount: number;
  readonly fetch?: typeof fetch;
  readonly nowSeconds?: () => number;
}

/**
 * Thin Account-side bridge to the standalone `apps/hosted-apps` service on Fly.io:
 * 1. Mints short-lived Ed25519 JWTs for linked Hosts (`POST /v1/host/publish-token`).
 * 2. Notifies `apps/hosted-apps` when an Opensteer Account is deleted so all published
 *    static & server apps for that account are revoked and torn down.
 */
export class HostedAppsPublishingBridge {
  readonly #publishApiUrl: string;
  readonly #hostedAppsDomain: string;
  readonly #issuer: string;
  readonly #privateKey: KeyObject;
  readonly #internalToken: string;
  readonly #maxAppsPerAccount: number;
  readonly #fetch: typeof fetch;
  readonly #nowSeconds: () => number;

  constructor(config: HostedAppsPublishingBridgeConfig) {
    this.#privateKey = createPrivateKey(config.tokenSigningKeyPem);
    if (this.#privateKey.asymmetricKeyType !== "ed25519") {
      throw new TypeError("OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY must be an Ed25519 private key");
    }
    this.#publishApiUrl = new URL(config.publishApiUrl).origin;
    this.#hostedAppsDomain = config.hostedAppsDomain.toLowerCase();
    this.#issuer = new URL(config.issuer).origin;
    this.#internalToken = config.internalToken;
    this.#maxAppsPerAccount = config.maxAppsPerAccount;
    this.#fetch = config.fetch ?? fetch;
    this.#nowSeconds = config.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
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
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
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
    const url = new URL(hostedAppInternalAccountDeletePath(accountId), this.#publishApiUrl);
    const response = await this.#fetch(url, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${this.#internalToken}`,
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
  app.post(hostPublishTokenPath, async (request, reply) => {
    const issuedAt = Math.floor(Date.now() / 1_000);
    const authority = await dependencies.store.authenticateHostPublishCredential(
      Array.isArray(request.headers.authorization)
        ? request.headers.authorization[0]
        : request.headers.authorization,
    );
    const response: HostPublishTokenResponse = dependencies.bridge
      ? await dependencies.bridge.issueToken(authority, issuedAt)
      : { enabled: false };
    return reply.header("cache-control", "no-store").send(response);
  });
}
