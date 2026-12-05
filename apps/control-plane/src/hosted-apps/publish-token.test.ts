import {
  ControlPlaneAccountIdSchema,
  hostedAppPublishTokenAudience,
  HostPublishTokenClaimsSchema,
  HostPublishTokenResponseSchema,
} from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema } from "@opensteer/core";
import { createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { jwtVerify } from "jose";
import { describe, expect, it } from "vitest";
import { HostedAppsPublishingBridge } from "./publish-token.js";

describe("HostedAppsPublishingBridge", () => {
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  it("signs verifiable Ed25519 publish tokens and calls internal account deletion", async () => {
    const deleteCalls: Array<{ url: string; auth: string | null }> = [];
    const bridge = new HostedAppsPublishingBridge({
      publishApiUrl: "https://publish.opensteerapp.test",
      hostedAppsDomain: "opensteerapp.test",
      issuer: "https://accounts.opensteer.test",
      tokenSigningKeyPem: keys.privateKey,
      internalToken: "internal-secret-token-123456",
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

    const verified = await jwtVerify(issued.token, createPublicKey(keys.publicKey), {
      algorithms: ["EdDSA"],
      issuer: "https://accounts.opensteer.test",
      audience: hostedAppPublishTokenAudience,
    });
    const claims = HostPublishTokenClaimsSchema.parse(verified.payload);
    expect(claims.sub).toBe(ownerAccountId);
    expect(claims.deploymentId).toBe(deploymentId);
    expect(claims.maxApps).toBe(25);

    await bridge.destroyAccountApps(ownerAccountId);
    expect(deleteCalls).toEqual([
      {
        url: `https://publish.opensteerapp.test/internal/accounts/${ownerAccountId}`,
        auth: "Bearer internal-secret-token-123456",
      },
    ]);
  });
});
