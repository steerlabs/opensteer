import {
  ControlPlaneAccountIdSchema,
  hostedAppInternalTokenAudience,
  hostedAppPublishTokenAudience,
  hostPublishTokenPath,
  hostPublishTrackHeader,
  HostPublishTokenClaimsSchema,
  HostPublishTokenResponseSchema,
} from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema } from "@opensteer/core";
import Fastify from "fastify";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { HostedAppsPublishingBridge, registerHostedAppPublishTokenRoute } from "./publish-token.js";

describe("HostedAppsPublishingBridge", () => {
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  it("only offers a beta rollout to linked beta Homes, including the account limit", async () => {
    const app = Fastify();
    const bridge = new HostedAppsPublishingBridge({
      publishApiUrl: "https://publish.opensteerapp.test",
      hostedAppsDomain: "opensteerapp.test",
      issuer: "https://accounts.opensteer.test",
      tokenSigningKeyPem: keys.privateKey,
      maxAppsPerAccount: 2,
      betaOnly: true,
    });
    const authority = {
      deploymentId: DeploymentIdSchema.parse(`dep_${randomUUID()}`),
      ownerAccountId: ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`),
    };
    registerHostedAppPublishTokenRoute(app, {
      bridge,
      store: { authenticateHostPublishCredential: async () => authority as never },
    });
    try {
      for (const track of [undefined, "stable", "unknown", "beta"]) {
        const response = await app.inject({
          method: "POST",
          url: hostPublishTokenPath,
          headers: track ? { [hostPublishTrackHeader]: track } : {},
        });
        expect(response.statusCode).toBe(200);
        if (track === "beta") {
          expect(response.json()).toMatchObject({ enabled: true, maxAppsPerAccount: 2 });
        } else {
          expect(response.json()).toEqual({ enabled: false });
        }
      }
    } finally {
      await app.close();
    }
  });

  it("signs publish tokens and account deletion with the one key it serves, and shares no secret", async () => {
    const deleteCalls: Array<{ url: string; auth: string | null }> = [];
    const bridge = new HostedAppsPublishingBridge({
      publishApiUrl: "https://publish.opensteerapp.test",
      hostedAppsDomain: "opensteerapp.test",
      issuer: "https://accounts.opensteer.test",
      tokenSigningKeyPem: keys.privateKey,
      maxAppsPerAccount: 25,
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers);
        deleteCalls.push({ url: String(url), auth: headers.get("authorization") });
        return new Response(JSON.stringify({ deletedApps: 2 }), { status: 200 });
      },
    });

    const ownerAccountId = ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`);
    const deploymentId = DeploymentIdSchema.parse(`dep_${randomUUID()}`);
    const issued = HostPublishTokenResponseSchema.parse(
      await bridge.issueToken({
        deploymentId,
        ownerAccountId,
        hostInstanceId: "his_test" as never,
        connectState: "ready",
        reachability: "routed",
      } as never),
    );
    expect(issued.enabled).toBe(true);
    if (!issued.enabled) throw new Error("expected enabled");
    expect(issued.publishApiUrl).toBe("https://publish.opensteerapp.test");
    expect(issued.hostedAppsDomain).toBe("opensteerapp.test");
    expect(issued.maxAppsPerAccount).toBe(25);

    // The publishing service learns the key only from what the Account serves.
    const served = createLocalJWKSet(
      JSON.parse(JSON.stringify(await bridge.keys())) as Parameters<typeof createLocalJWKSet>[0],
    );
    const [servedKey] = (await bridge.keys()).keys;
    expect(servedKey).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig" });
    expect(servedKey).not.toHaveProperty("d");
    expect(decodeProtectedHeader(issued.token).kid).toBe(servedKey!.kid);
    const verified = await jwtVerify(issued.token, served, {
      algorithms: ["EdDSA"],
      issuer: "https://accounts.opensteer.test",
      audience: hostedAppPublishTokenAudience,
    });
    const claims = HostPublishTokenClaimsSchema.parse(verified.payload);
    expect(claims.sub).toBe(ownerAccountId);
    expect(claims.deploymentId).toBe(deploymentId);
    expect(claims.maxApps).toBe(25);

    await bridge.destroyAccountApps(ownerAccountId);
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0]!.url).toBe(
      `https://publish.opensteerapp.test/internal/accounts/${ownerAccountId}`,
    );
    const deletion = await jwtVerify(deleteCalls[0]!.auth!.replace(/^Bearer /u, ""), served, {
      algorithms: ["EdDSA"],
      issuer: "https://accounts.opensteer.test",
      audience: hostedAppInternalTokenAudience,
    });
    expect(deletion.payload.sub).toBe(ownerAccountId);
    expect(deletion.payload.exp! - deletion.payload.iat!).toBe(60);
    // A deletion token is no publish token, and the reverse.
    await expect(
      jwtVerify(deleteCalls[0]!.auth!.replace(/^Bearer /u, ""), served, {
        audience: hostedAppPublishTokenAudience,
      }),
    ).rejects.toThrow();
  });
});
