import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
  recordTestDatabaseSetup,
} from "@opensteer/database/test-support/database";
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import {
  AdoptExistingDeploymentRequestSchema,
  ControlPlaneAccountIdSchema,
  HostAccountAdoptionCompletionGrantClaimsSchema,
  HostAccountAdoptionProofCredentialSchema,
  HostAccountAdoptionProofIdSchema,
  accountOpensteerCapacity,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  createId,
  opensteerAccountNativeOAuthClients,
  opensteerDesktopClient,
  opensteerAccountDeleteOAuthScopes,
  opensteerMobileAccountOAuthCallback,
  opensteerMobileOAuthClientId,
  type DeploymentId,
  type HostInstanceId,
} from "@opensteer/core";
import {
  HostDiscoveryEnvelopeSchema,
  hostDiscoverySigningBytes,
} from "@opensteer/deployment-authority";
import { createLocalJWKSet, decodeJwt, jwtVerify } from "jose";
import { sql } from "kysely";
import { setTokenUtil } from "better-auth/oauth2";
import { describe, expect, it as baseIt, vi } from "vitest";
import {
  createControlPlaneAuth,
  freshAccountSessionMilliseconds,
  ControlPlaneAuthenticator,
  type ControlPlaneAuth,
} from "../auth/auth.js";
import { appAnswer } from "../auth/app-answer.test-support.js";
import type { HostAccountAdoptionProofVerification } from "../adoption/adoption-verifier.js";
import type { ControlPlaneConfig } from "../config.js";
import {
  createHostCredential,
  createOAuthClientSecret,
  hashCredential,
} from "../auth/credentials.js";
import { AccountDeletionService } from "../account/account-deletion.js";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { ControlPlaneError } from "../server/errors.js";
import { createControlPlaneDatabase } from "./database.js";

import { createControlPlaneServer } from "../server/server.js";
import { ControlPlaneStore } from "./store.js";
import { AdoptionOperationCipher } from "../adoption/adoption-operation-crypto.js";
import { BetterAuthAccountAdoptionCompletionGrantIssuer } from "../adoption/adoption-grant-issuer.js";
import {
  recordedLockOrderEdges,
  withLockOrderMode,
} from "@opensteer/database/test-support/lock-order";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://accounts.test.opensteer.invalid");
const testDomain = "connect.test.opensteer.invalid";
const config: ControlPlaneConfig = {
  adoptionOperationKey: "A".repeat(43),
  personalAccountLinkOperationKey: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
  environment: "test",
  databaseUrl: databaseUrl ?? "postgresql://unconfigured",
  publicOrigin,
  authSecret: "test-control-plane-secret-with-at-least-32-bytes",
  googleClientId: "test-google-client",
  googleClientSecret: "test-google-secret",
  portalOrigin: new URL(`https://${testDomain}`),
  connectDomain: "connect.store.test.invalid",
  connectCloudflare: {
    accountId: "a".repeat(32),
    apiToken: "test-cloudflare-api-token",
    credentialDerivationSecret: "d".repeat(32),
    workersRouteBypass: false,
    zoneId: "b".repeat(32),
  },
  nativeOAuthClients: opensteerAccountNativeOAuthClients,
  listenHost: "127.0.0.1",
  listenPort: 41_142,
};

integration("control-plane PostgreSQL boundary", () => {
  async function createTestFixture() {
    const clone = await cloneTestDatabase("controlPlane");
    const databaseUrl = clone.url;
    const { database } = await ownTestDatabaseProducer(databaseUrl, async () => {
      const database = createControlPlaneDatabase({
        connectionString: databaseUrl,
        maxConnections: 4,
      });
      return { database, close: () => database.destroy() };
    });
    const store = new ControlPlaneStore(database, publicOrigin, {
      portalOrigin: new URL(`https://${testDomain}`),
    });
    const connectLifecycle = new ConnectLifecycleService(database, {
      delete: async () => undefined,
      ensure: async () => Promise.reject(new Error("Connect provider is not used by this fixture")),
      readConnectorToken: async () =>
        Promise.reject(new Error("Connect provider is not used by this fixture")),
      rotateConnectorToken: async () =>
        Promise.reject(new Error("Connect provider is not used by this fixture")),
    });
    const ownerId = accountId();
    const memberId = accountId();
    const now = new Date();
    await database
      .insertInto("users")
      .values([
        {
          id: ownerId,
          displayName: "Owner",
          email: `owner-${ownerId}@example.test`,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: memberId,
          displayName: "Member",
          email: `member-${memberId}@example.test`,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .execute();
    return Object.freeze({ database, store, connectLifecycle, ownerId, memberId, databaseUrl });
  }
  type StoreFixture = Awaited<ReturnType<typeof createTestFixture>>;
  const it = baseIt.extend<{ storeFixture: StoreFixture }>({
    storeFixture: async ({ task }, use) => {
      const started = performance.now();
      const fixture = await createTestFixture();
      recordTestDatabaseSetup(task, started);
      await use(fixture);
    },
  });

  it("provisions every first-party native client without replacing the desktop row or credentials", async ({
    storeFixture,
  }) => {
    const { store, database, ownerId, connectLifecycle } = storeFixture;
    await store.ensureOfficialNativeClients({
      clients: [opensteerAccountNativeOAuthClients[0]!],
    });
    const desktopBefore = await database
      .selectFrom("oauthClients")
      .select(["id", "clientId"])
      .where("clientId", "=", "opensteer-desktop")
      .executeTakeFirstOrThrow();
    await database
      .updateTable("oauthClients")
      .set({ referenceId: "official-native" })
      .where("id", "=", desktopBefore.id)
      .executeTakeFirstOrThrow();
    const auth = createControlPlaneAuth(database, config);
    const cookie = await signedSessionCookie(auth, ownerId);
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store,
    });
    const credentials = await authorizeNativeClient(
      server,
      cookie,
      opensteerDesktopClient.clientId,
      opensteerDesktopClient.accountCallback,
    );
    const credentialsBefore = await database
      .selectFrom("oauthRefreshToken")
      .select(["id", "revoked"])
      .where("clientId", "=", opensteerDesktopClient.clientId)
      .executeTakeFirstOrThrow();
    try {
      await store.ensureOfficialNativeClients({ clients: config.nativeOAuthClients });
      await store.ensureOfficialNativeClients({ clients: config.nativeOAuthClients });
      const clients = await database
        .selectFrom("oauthClients")
        .select([
          "clientId",
          "clientSecret",
          "id",
          "redirectUris",
          "referenceId",
          "requirePkce",
          "applicationType",
        ])
        .where((expression) =>
          expression.or([
            expression("referenceId", "=", "official-native"),
            expression("referenceId", "like", "official-native:%"),
          ]),
        )
        .orderBy("clientId")
        .execute();
      expect(clients).toEqual(
        [...config.nativeOAuthClients]
          .sort((left, right) => left.clientId.localeCompare(right.clientId))
          .map((client) =>
            expect.objectContaining({
              clientId: client.clientId,
              clientSecret: null,
              id:
                client.clientId === desktopBefore.clientId ? desktopBefore.id : expect.any(String),
              referenceId:
                client.clientId === desktopBefore.clientId
                  ? "official-native"
                  : `official-native:${client.clientId}`,
              redirectUris: client.redirectUris,
              requirePkce: true,
              applicationType: "native",
            }),
          ),
      );
      await expect(
        database
          .selectFrom("oauthClients")
          .select(["clientId", "referenceId"])
          .where("referenceId", "=", "official-native")
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        clientId: "opensteer-desktop",
        referenceId: "official-native",
      });
      await expect(
        database
          .selectFrom("oauthRefreshToken")
          .select(["id", "revoked"])
          .where("clientId", "=", opensteerDesktopClient.clientId)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual(credentialsBefore);
      const deployments = await server.inject({
        headers: { authorization: `Bearer ${credentials.accessToken}` },
        method: "GET",
        url: "/v1/account/deployments",
      });
      expect(deployments.statusCode, deployments.body).toBe(200);
      const refreshed = await refreshNativeClient(
        server,
        opensteerDesktopClient.clientId,
        credentials.refreshToken,
      );
      expect(refreshed.statusCode, refreshed.body).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("does not expose legacy Account-created Personal Host authority", async ({ storeFixture }) => {
    const { database, ownerId, connectLifecycle, store } = storeFixture;
    const auth = createControlPlaneAuth(database, config);
    const cookie = await signedSessionCookie(auth, ownerId);
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store,
    });
    try {
      const response = await server.inject({
        headers: { cookie, origin: publicOrigin.origin },
        method: "POST",
        payload: {},
        url: "/v1/account/deployments",
      });
      expect(response.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("identifies Account tables separately from the Host schema", async ({ storeFixture }) => {
    const { store, ownerId, database } = storeFixture;
    await withLockOrderMode("enforce", async () => {
      const start = recordedLockOrderEdges.length;
      await store.revokeAccountSessions(ownerId);
      await database.transaction().execute(async (transaction) => {
        await sql`select pg_advisory_xact_lock(hashtextextended('opensteer:account-deployment-quota:' || ${ownerId}, 0))`.execute(
          transaction,
        );
        await transaction
          .selectFrom("users")
          .select("id")
          .where("id", "=", ownerId)
          .forShare()
          .execute();
      });
      expect(
        recordedLockOrderEdges.slice(start).some((edge) => edge.to === "control-plane:users"),
      ).toBe(true);
    });
  });

  it("enforces the one-Opensteer capacity before Host adoption", async ({ storeFixture }) => {
    const { database, ownerId } = storeFixture;
    await insertQuotaDeployments(database, ownerId, accountOpensteerCapacity);
    const verify = vi.fn();
    const auth = createControlPlaneAuth(database, config);
    const adoptionStore = new ControlPlaneStore(database, publicOrigin, {
      adoptionCompletionGrantIssuer: new BetterAuthAccountAdoptionCompletionGrantIssuer(
        auth,
        publicOrigin,
      ),
      adoptionOperationCipher: new AdoptionOperationCipher(config.adoptionOperationKey),
      adoptionProofVerifier: { verify },
      portalOrigin: new URL(`https://${testDomain}`),
    });
    await expect(
      adoptionStore.adoptExistingDeployment(ownerId, adoptionRequest()),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(verify).not.toHaveBeenCalled();
  });

  it("exposes no public route that could rotate, delete, or transfer Host authority", async ({
    storeFixture,
  }) => {
    const { database, ownerId, connectLifecycle, store } = storeFixture;
    const fixture = await registerFixture(database, ownerId);
    const before = await database
      .selectFrom("deploymentCredentials")
      .innerJoin("deployments", "deployments.id", "deploymentCredentials.deploymentId")
      .select([
        "deploymentCredentials.tokenHash as tokenHash",
        "deployments.activeHostInstanceId as activeHostInstanceId",
        "deployments.lifecycle as lifecycle",
      ])
      .where("deployments.id", "=", fixture.deploymentId)
      .executeTakeFirstOrThrow();
    const auth = createControlPlaneAuth(database, config);
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store,
    });
    try {
      const responses = await Promise.all([
        server.inject({
          method: "POST",
          url: `/v1/account/deployments/${fixture.deploymentId}/credentials/rotate`,
        }),
        server.inject({
          method: "POST",
          url: `/v1/account/deployments/${fixture.deploymentId}/transfers`,
        }),
        server.inject({
          method: "DELETE",
          url: `/v1/account/deployments/${fixture.deploymentId}/transfers`,
        }),
        server.inject({
          method: "POST",
          url: `/v1/deployments/${fixture.deploymentId}/transfers/dtx_unused/complete`,
        }),
      ]);
      // Host credential rotation, Deployment destruction, and transfer are not
      // built. Nothing answers on their paths, so no partially-implemented
      // handler can mutate authority.
      for (const response of responses) {
        expect(response.statusCode, response.body).toBe(404);
        expect(response.json()).not.toMatchObject({ error: { code: expect.anything() } });
      }
    } finally {
      await server.close();
    }
    await expect(
      database
        .selectFrom("deploymentCredentials")
        .innerJoin("deployments", "deployments.id", "deploymentCredentials.deploymentId")
        .select([
          "deploymentCredentials.tokenHash as tokenHash",
          "deployments.activeHostInstanceId as activeHostInstanceId",
          "deployments.lifecycle as lifecycle",
        ])
        .where("deployments.id", "=", fixture.deploymentId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual(before);
  });

  it("holds no database connection while a Host answers for its adoption", async ({
    storeFixture,
  }) => {
    const { ownerId, databaseUrl } = storeFixture;
    // An Account server has few connections. One Host that is slow to answer must not keep them.
    const narrow = createControlPlaneDatabase({
      connectionString: databaseUrl,
      maxConnections: 1,
      connectionTimeoutMs: 1_500,
    });
    try {
      const adoptionStore = new ControlPlaneStore(narrow, publicOrigin, {
        adoptionCompletionGrantIssuer: { issue: async () => `${"a".repeat(64)}.b.c` as never },
        adoptionOperationCipher: new AdoptionOperationCipher(config.adoptionOperationKey),
        adoptionProofVerifier: {
          verify: async (input) => {
            // Needs the one connection there is: refused by the pool if the adoption still holds it.
            await expect(adoptionStore.listDeployments(ownerId)).resolves.toEqual([]);
            return {
              account: input.account,
              authority: input.authority,
              authorizedBy: { sessionId: createId("authSession"), userId: createId("user") },
              consumedAt: new Date().toISOString(),
              proofId: input.proofId,
            };
          },
        },
        portalOrigin: new URL(`https://${testDomain}`),
      });
      const request = adoptionRequest();
      await expect(adoptionStore.adoptExistingDeployment(ownerId, request)).resolves.toMatchObject({
        proofId: request.proof.proofId,
      });
    } finally {
      await narrow.destroy();
    }
  });

  it("re-checks sign-in, removal and concurrent adoption after the Host answers", async ({
    storeFixture,
  }) => {
    const { ownerId, database, connectLifecycle } = storeFixture;
    const auth = createControlPlaneAuth(database, config);
    const completionGrantIssuer = new BetterAuthAccountAdoptionCompletionGrantIssuer(
      auth,
      publicOrigin,
    );
    let onVerify: (input: HostAccountAdoptionProofVerification) => Promise<void> = async () =>
      undefined;
    let authorizedBy:
      | {
          readonly sessionId: ReturnType<typeof createId<"authSession">>;
          readonly userId: ReturnType<typeof createId<"user">>;
        }
      | { readonly admissionId: ReturnType<typeof createId<"authAdmission">> } = {
      sessionId: createId("authSession"),
      userId: createId("user"),
    };
    const adoptionStore = new ControlPlaneStore(database, publicOrigin, {
      adoptionCompletionGrantIssuer: completionGrantIssuer,
      adoptionOperationCipher: new AdoptionOperationCipher(config.adoptionOperationKey),
      adoptionProofVerifier: {
        verify: async (input) => {
          await onVerify(input);
          return {
            account: input.account,
            authority: input.authority,
            authorizedBy,
            consumedAt: new Date().toISOString(),
            proofId: input.proofId,
          };
        },
      },
      portalOrigin: new URL(`https://${testDomain}`),
    });
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store: adoptionStore,
    });
    try {
      // 1. Signed out while the Host answers: refused, nothing written.
      const signOutRequest = adoptionRequest();
      onVerify = async () => {
        await adoptionStore.revokeAccountSessions(ownerId);
      };
      const signedOut = await server.inject({
        headers: {
          cookie: await signedSessionCookie(auth, ownerId),
          origin: publicOrigin.origin,
        },
        method: "POST",
        payload: signOutRequest,
        url: "/v1/account/deployment-adoptions",
      });
      expect(signedOut.statusCode).toBe(401);
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("id", "=", signOutRequest.authority.deploymentId)
          .execute(),
      ).resolves.toEqual([]);
      await expect(
        database
          .selectFrom("deploymentAdoptionOperations")
          .select("proofId")
          .where("proofId", "=", signOutRequest.proof.proofId)
          .execute(),
      ).resolves.toEqual([]);

      // 2. Concurrent requests with the same proofId both receive the first result.
      const racingRequest = adoptionRequest();
      let secondResult: Awaited<ReturnType<typeof adoptionStore.adoptExistingDeployment>> | null =
        null;
      let calls = 0;
      onVerify = async () => {
        calls += 1;
        if (calls === 1) {
          secondResult = await adoptionStore.adoptExistingDeployment(ownerId, racingRequest);
        }
      };
      const firstResult = await adoptionStore.adoptExistingDeployment(ownerId, racingRequest);
      expect(secondResult).not.toBeNull();
      expect(firstResult.provisioningBundle).toEqual(secondResult!.provisioningBundle);

      // 3. Existing deployment removed while a re-adoption's Host answers: refused, not resurrected.
      authorizedBy = { admissionId: createId("authAdmission") };
      const readoptRequest = {
        ...racingRequest,
        proof: adoptionRequest().proof,
      };
      onVerify = async () => {
        await database
          .deleteFrom("deployments")
          .where("id", "=", racingRequest.authority.deploymentId)
          .execute();
      };
      await expect(
        adoptionStore.adoptExistingDeployment(ownerId, readoptRequest),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("id", "=", racingRequest.authority.deploymentId)
          .execute(),
      ).resolves.toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("adopts an existing Host only with a fresh, one-use proof for the exact Account", async ({
    storeFixture,
  }) => {
    const { store, ownerId, database, connectLifecycle } = storeFixture;
    const request = adoptionRequest();
    await expect(store.adoptExistingDeployment(ownerId, request)).rejects.toMatchObject({
      code: "forbidden",
    });

    const consumedAt = new Date().toISOString();
    const verify = vi.fn(async (input: HostAccountAdoptionProofVerification) => {
      expect(input.account).toEqual({ issuer: publicOrigin.origin, subject: ownerId });
      return {
        account: input.account,
        authority: input.authority,
        authorizedBy: { sessionId: createId("authSession"), userId: createId("user") },
        consumedAt,
        proofId: input.proofId,
      };
    });
    const auth = createControlPlaneAuth(database, config);
    const completionGrantIssuer = new BetterAuthAccountAdoptionCompletionGrantIssuer(
      auth,
      publicOrigin,
    );
    const issue = vi.spyOn(completionGrantIssuer, "issue");
    const adoptionStore = new ControlPlaneStore(database, publicOrigin, {
      adoptionCompletionGrantIssuer: completionGrantIssuer,
      adoptionOperationCipher: new AdoptionOperationCipher(config.adoptionOperationKey),
      adoptionProofVerifier: { verify },
      portalOrigin: new URL(`https://${testDomain}`),
    });

    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store: adoptionStore,
    });
    try {
      const missingProof = await server.inject({
        headers: {
          cookie: await signedSessionCookie(auth, ownerId),
          origin: publicOrigin.origin,
        },
        method: "POST",
        payload: {
          name: request.name,
          reachability: "canonical",
          authority: request.authority,
        },
        url: "/v1/account/deployment-adoptions",
      });
      expect(missingProof.statusCode).toBe(400);
      expect(verify).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }

    verify.mockRejectedValueOnce(new Error("simulated invalid Host proof"));
    await expect(adoptionStore.adoptExistingDeployment(ownerId, request)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      database
        .selectFrom("deploymentAdoptionOperations")
        .select("proofId")
        .where("proofId", "=", request.proof.proofId)
        .execute(),
    ).resolves.toEqual([]);

    const adopted = await adoptionStore.adoptExistingDeployment(ownerId, request);
    expect(verify).toHaveBeenCalledWith({
      proofId: request.proof.proofId,
      proofCredential: request.proof.proofCredential,
      account: { issuer: publicOrigin.origin, subject: ownerId },
      authority: request.authority,
    });
    expect(adopted).toMatchObject({
      proofId: request.proof.proofId,
      provisioningBundle: {
        provisioningMode: "adoption",
        deployment: {
          canonicalOrigin: request.authority.canonicalOrigin,
          deploymentId: request.authority.deploymentId,
          hostInstanceId: request.authority.hostInstanceId,
        },
      },
    });
    expect(new Date(adopted.resultExpiresAt).getTime()).toBeGreaterThan(Date.now());
    await expect(
      database
        .selectFrom("deploymentAdoptionOperations")
        .select(["sealedProvisioningBundle", "state"])
        .where("proofId", "=", request.proof.proofId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      sealedProvisioningBundle: expect.stringMatching(/^aop1\./u),
      state: "completed",
    });
    const verifiedGrant = await jwtVerify(
      adopted.completionGrant,
      createLocalJWKSet(await auth.api.getJwks()),
      {
        algorithms: ["EdDSA"],
        audience: request.authority.canonicalOrigin,
        issuer: publicOrigin.origin,
      },
    );
    expect(
      HostAccountAdoptionCompletionGrantClaimsSchema.parse(verifiedGrant.payload),
    ).toMatchObject({
      account: { issuer: publicOrigin.origin, subject: ownerId },
      authority: request.authority,
      proof: { id: request.proof.proofId },
      tokenUse: "opensteer-host-account-adoption",
    });
    const persisted = await database
      .selectFrom("deployments")
      .select(["activeHostInstanceId", "canonicalOrigin"])
      .where("id", "=", request.authority.deploymentId)
      .executeTakeFirstOrThrow();
    expect(persisted).toMatchObject({
      activeHostInstanceId: request.authority.hostInstanceId,
      canonicalOrigin: request.authority.canonicalOrigin,
    });

    await expect(adoptionStore.adoptExistingDeployment(ownerId, request)).resolves.toMatchObject({
      proofId: request.proof.proofId,
      provisioningBundle: adopted.provisioningBundle,
    });
    expect(verify).toHaveBeenCalledTimes(2);
    expect(issue).toHaveBeenCalledTimes(2);
    await expect(
      adoptionStore.adoptExistingDeployment(ownerId, { ...request, name: "Changed name" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(verify).toHaveBeenCalledTimes(2);

    const deploymentCollision = adoptionRequest({
      authority: request.authority,
      proof: newAdoptionProof(),
    });
    await expect(
      adoptionStore.adoptExistingDeployment(ownerId, deploymentCollision),
    ).rejects.toMatchObject({ code: "conflict" });

    const originCollision = adoptionRequest({
      authority: {
        ...request.authority,
        deploymentId: createId("deployment"),
        hostInstanceId: createId("hostInstance"),
      },
      proof: newAdoptionProof(),
    });
    await expect(
      adoptionStore.adoptExistingDeployment(ownerId, originCollision),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      database
        .selectFrom("oauthClients")
        .select("id")
        .where("referenceId", "=", `deployment:${originCollision.authority.deploymentId}`)
        .execute(),
    ).resolves.toHaveLength(0);

    const authority = await adoptionStore.authenticateHostCredential(
      `Bearer ${adopted.provisioningBundle.hostCredential}`,
    );
    const acknowledgementServer = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store: adoptionStore,
    });
    try {
      const acknowledge = () =>
        acknowledgementServer.inject({
          headers: { authorization: `Bearer ${adopted.provisioningBundle.hostCredential}` },
          method: "POST",
          payload: {},
          url: `/v1/host/account-adoptions/${request.proof.proofId}/acknowledge`,
        });
      const acknowledged = await acknowledge();
      expect(acknowledged.statusCode, acknowledged.body).toBe(200);
      expect(acknowledged.json()).toMatchObject({
        acknowledged: true,
        proofId: request.proof.proofId,
      });
      const retry = await acknowledge();
      expect(retry.statusCode, retry.body).toBe(200);
    } finally {
      await acknowledgementServer.close();
    }
    await expect(
      database
        .selectFrom("deploymentAdoptionOperations")
        .select(["acknowledgedAt", "sealedProvisioningBundle", "state"])
        .where("proofId", "=", request.proof.proofId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      acknowledgedAt: expect.any(Date),
      sealedProvisioningBundle: null,
      state: "acknowledged",
    });
    await expect(
      adoptionStore.acknowledgeAccountAdoption(authority, request.proof.proofId),
    ).resolves.toBeUndefined();
    await expect(adoptionStore.adoptExistingDeployment(ownerId, request)).rejects.toMatchObject({
      code: "conflict",
    });

    // One Account has one Opensteer: the first adopted Home leaves before the next is adopted.
    await database
      .deleteFrom("deployments")
      .where("id", "=", request.authority.deploymentId)
      .executeTakeFirstOrThrow();
    const expiringRequest = adoptionRequest({
      authority: {
        canonicalOrigin: "https://expiring-self-host.example",
        deploymentId: createId("deployment"),
        hostInstanceId: createId("hostInstance"),
        hostKeyFingerprint: `sha256:${"b".repeat(43)}`,
      },
    });
    await adoptionStore.adoptExistingDeployment(ownerId, expiringRequest);
    await adoptionStore.rotateHostCredential(ownerId, expiringRequest.authority.deploymentId);
    await expect(
      adoptionStore.adoptExistingDeployment(ownerId, expiringRequest),
    ).rejects.toMatchObject({ code: "conflict" });
    const expiredAt = new Date(Date.now() - 1_000);
    await database
      .updateTable("deploymentAdoptionOperations")
      .set({ resultExpiresAt: expiredAt })
      .where("proofId", "=", expiringRequest.proof.proofId)
      .executeTakeFirstOrThrow();
    await expect(adoptionStore.purgeExpiredAdoptionResults()).resolves.toBe(1);
    await expect(
      database
        .selectFrom("deploymentAdoptionOperations")
        .select(["sealedProvisioningBundle", "state"])
        .where("proofId", "=", expiringRequest.proof.proofId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ sealedProvisioningBundle: null, state: "expired" });
    await expect(
      adoptionStore.adoptExistingDeployment(ownerId, expiringRequest),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("treats a team server a previous release registered as a deployment that does not exist", async ({
    storeFixture,
  }) => {
    const { database, ownerId, store } = storeFixture;
    const home = await registerFixture(database, ownerId);
    const team = await registerFixture(database, ownerId);
    // As the previous release stored a team server: its signed shape says "team".
    await sql`update deployments
      set authority_envelope=jsonb_set(authority_envelope,'{document,deploymentShape,kind}','"team"')
      where id=${team.deploymentId}`.execute(database);

    expect((await store.listDeployments(ownerId)).map(({ id }) => id)).toEqual([home.deploymentId]);
    await expect(store.deploymentForAccount(ownerId, team.deploymentId)).resolves.toBeNull();
    await expect(store.deploymentForAccount(ownerId, home.deploymentId)).resolves.toMatchObject({
      id: home.deploymentId,
    });
    await expect(
      store.authenticateHostCredential(`Bearer ${team.registration.hostCredential}`),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      store.authenticateHostCredential(`Bearer ${home.registration.hostCredential}`),
    ).resolves.toMatchObject({ deploymentId: home.deploymentId });
  });

  it("lets only the exact Host replace the Account's copy of its signed authority", async ({
    storeFixture,
  }) => {
    const { database, ownerId, store } = storeFixture;
    const fixture = await registerFixture(database, ownerId);
    const other = await registerFixture(database, ownerId);
    const authority = await store.authenticateHostCredential(
      `Bearer ${fixture.registration.hostCredential}`,
    );
    // The stored copy predates a signed-document format change: the Account
    // still lists it, but nothing that parses it strictly can use it.
    const obsolete = {
      ...fixture.authorityEnvelope,
      document: { ...fixture.authorityEnvelope.document, protocolVersion: 3 },
    };
    await database
      .updateTable("deployments")
      .set({ authorityEnvelope: obsolete, updatedAt: new Date("2026-08-25T00:00:00.000Z") })
      .where("id", "=", fixture.deploymentId)
      .executeTakeFirstOrThrow();
    await expect(store.deploymentForAccount(ownerId, fixture.deploymentId)).rejects.toThrow();

    await expect(
      store.publishHostAuthority(authority, { authorityEnvelope: fixture.authorityEnvelope }),
    ).resolves.toEqual({ deploymentId: fixture.deploymentId, published: true });
    const republished = await database
      .selectFrom("deployments")
      .select(["authorityEnvelope", "updatedAt"])
      .where("id", "=", fixture.deploymentId)
      .executeTakeFirstOrThrow();
    expect(republished.authorityEnvelope).toEqual(fixture.authorityEnvelope);
    expect(republished.updatedAt.getTime()).toBeGreaterThan(Date.parse("2026-08-25T00:00:00.000Z"));
    await expect(store.deploymentForAccount(ownerId, fixture.deploymentId)).resolves.toMatchObject({
      authorityEnvelope: fixture.authorityEnvelope,
    });

    // Every Host start republishes; an unchanged document must not churn the row.
    await store.publishHostAuthority(authority, { authorityEnvelope: fixture.authorityEnvelope });
    await expect(
      database
        .selectFrom("deployments")
        .select("updatedAt")
        .where("id", "=", fixture.deploymentId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ updatedAt: republished.updatedAt });

    // Another Host's signed document, even from the same owner, is a different identity.
    await expect(
      store.publishHostAuthority(authority, { authorityEnvelope: other.authorityEnvelope }),
    ).rejects.toMatchObject({ code: "conflict" });
    const rotated = await store.rotateHostCredential(ownerId, fixture.deploymentId);
    await expect(
      store.publishHostAuthority(authority, { authorityEnvelope: fixture.authorityEnvelope }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      store.publishHostAuthority(
        await store.authenticateHostCredential(`Bearer ${rotated.hostCredential}`),
        { authorityEnvelope: fixture.authorityEnvelope },
      ),
    ).resolves.toMatchObject({ published: true });
  });

  it("enumerates current and historical Host artifacts without parsing the collection atomically", async ({
    storeFixture,
  }) => {
    const { database, ownerId, store } = storeFixture;
    const historical = await registerFixture(database, ownerId);
    const current = await registerFixture(database, ownerId);
    await database
      .updateTable("deployments")
      .set({
        authorityEnvelope: {
          ...historical.authorityEnvelope,
          document: {
            ...historical.authorityEnvelope.document,
          },
        },
      })
      .where("id", "=", historical.deploymentId)
      .executeTakeFirstOrThrow();

    const directory = await store.listDeployments(ownerId);
    expect(directory.map(({ id }) => id).sort()).toEqual(
      [historical.deploymentId, current.deploymentId].sort(),
    );
    const historicalEntry = directory.find(({ id }) => id === historical.deploymentId);
    expect(historicalEntry).toMatchObject({ access: "owner", lifecycle: "active" });
    if (!historicalEntry || historicalEntry.lifecycle !== "active") {
      throw new Error("Historical directory entry was not returned");
    }
    expect(historicalEntry.authorityEnvelope).toMatchObject({
      document: {},
    });
  });

  it("rejects legacy Personal Connect projections without a Host-signed route", async ({
    storeFixture,
  }) => {
    const { database, ownerId, store } = storeFixture;
    const fixture = await registerFixture(database, ownerId);
    const now = new Date();
    await database
      .insertInto("deploymentConnectResources")
      .values({
        createdAt: now,
        credentialGeneration: 1,
        deploymentId: fixture.deploymentId,
        dnsRecordId: "c".repeat(32),
        hostname: new URL(fixture.registration.deployment.canonicalOrigin).hostname,
        lastCompletedOperationId: null,
        lastCompletedOperationKind: null,
        localOrigin: "http://127.0.0.1:4310",
        operationExpiresAt: null,
        operationId: null,
        operationKind: null,
        provider: "cloudflare",
        state: "ready",
        tunnelId: "11111111-1111-4111-8111-111111111111",
        tunnelName: `opensteer-${fixture.deploymentId.slice("dep_".length)}`,
        updatedAt: now,
      })
      .executeTakeFirstOrThrow();
    const authority = await store.authenticateHostCredential(
      `Bearer ${fixture.registration.hostCredential}`,
    );
    await expect(
      store.projectConnect(authority, {
        hostInstanceId: fixture.hostInstanceId,
        generation: 1,
        state: "ready",
        origin: "https://wrong-connect.example",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      store.projectConnect(authority, {
        hostInstanceId: fixture.hostInstanceId,
        generation: 1,
        state: "ready",
        origin: fixture.registration.deployment.canonicalOrigin,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  const liveConnectResource = async (
    database: StoreFixture["database"],
    deploymentId: DeploymentId,
    hostname: string,
  ) => {
    const now = new Date();
    await database
      .insertInto("deploymentConnectResources")
      .values({
        createdAt: now,
        credentialGeneration: 1,
        deploymentId,
        dnsRecordId: "c".repeat(32),
        hostname,
        lastCompletedOperationId: null,
        lastCompletedOperationKind: null,
        localOrigin: "http://127.0.0.1:4310",
        operationExpiresAt: null,
        operationId: null,
        operationKind: null,
        provider: "cloudflare",
        state: "ready",
        tunnelId: "11111111-1111-4111-8111-111111111111",
        tunnelName: `opensteer-${deploymentId.slice("dep_".length)}`,
        updatedAt: now,
      })
      .executeTakeFirstOrThrow();
  };
  const accountExists = async (
    database: StoreFixture["database"],
    id: ControlPlaneAccountId,
  ): Promise<boolean> =>
    (await database.selectFrom("users").select("id").where("id", "=", id).executeTakeFirst()) !==
    undefined;

  it("deletes an Account with the Deployments it owns, but never past a live tunnel", async ({
    storeFixture,
  }) => {
    const { database, ownerId, store, memberId } = storeFixture;
    const fixture = await registerFixture(database, ownerId);
    await liveConnectResource(
      database,
      fixture.deploymentId,
      new URL(fixture.registration.deployment.canonicalOrigin).hostname,
    );
    const attempt = await store.beginAccountDeletion(ownerId);
    await expect(store.deleteAccount(ownerId, attempt)).rejects.toMatchObject({
      code: "conflict",
      reason: "connect-resource-active",
    });
    expect(await accountExists(database, ownerId)).toBe(true);
    await database
      .updateTable("deploymentConnectResources")
      .set({ dnsRecordId: null, state: "revoked", tunnelId: null })
      .where("deploymentId", "=", fixture.deploymentId)
      .execute();

    await store.deleteAccount(ownerId, attempt);
    expect(await accountExists(database, ownerId)).toBe(false);
    expect(await accountExists(database, memberId)).toBe(true);
    expect(await database.selectFrom("deployments").selectAll().execute()).toEqual([]);
  });

  it("keeps only identity and basic scopes on a company account and a partial update", async ({
    storeFixture,
  }) => {
    const { database, ownerId } = storeFixture;
    const { internalAdapter } = await createControlPlaneAuth(database, config).$context;
    const tokens = {
      idToken: "fixture",
      accessToken: "fixture",
      accessTokenExpiresAt: new Date(),
      refreshToken: "fixture",
      refreshTokenExpiresAt: new Date(),
      scope: "profile,extra openid",
    };
    const company = await internalAdapter.createAccount({
      providerId: "company.example",
      accountId: "company-subject",
      userId: ownerId,
      ...tokens,
    });
    const kept = () =>
      database
        .selectFrom("authAccounts")
        .where("id", "=", company.id)
        .select([
          "providerId",
          "scope",
          "accessToken",
          "accessTokenExpiresAt",
          "refreshToken",
          "refreshTokenExpiresAt",
          "idToken",
        ])
        .executeTakeFirstOrThrow();
    const identity = {
      providerId: "company.example",
      scope: "openid,profile",
      accessToken: null,
      accessTokenExpiresAt: null,
      refreshToken: null,
      refreshTokenExpiresAt: null,
      idToken: null,
    };
    expect(await kept()).toEqual(identity);
    await internalAdapter.updateAccount(company.id, { ...tokens, scope: "extra email" });
    expect(await kept()).toEqual({ ...identity, scope: "email" });
  });

  it("revokes Connect first, tells Apple only after the commit, and retries cleanly", async ({
    storeFixture,
  }) => {
    const { database, connectLifecycle, ownerId, store } = storeFixture;
    const fixture = await registerFixture(database, ownerId);
    const hostname = new URL(fixture.registration.deployment.canonicalOrigin).hostname;
    await liveConnectResource(database, fixture.deploymentId, hostname);
    const auth = createControlPlaneAuth(database, config);
    const context = await auth.$context;
    const refreshTokenExpiresAt = new Date(Date.now() + 60_000);
    const apple = await context.internalAdapter.createAccount({
      refreshTokenExpiresAt,
      accountId: "apple-subject",
      providerId: "apple",
      accessToken: "fixture",
      accessTokenExpiresAt: new Date(),
      scope: "email,extra",
      refreshToken: await setTokenUtil(
        "apple-refresh-token",
        context as unknown as Parameters<typeof setTokenUtil>[1],
      ),
      userId: ownerId,
    });
    const kept = () =>
      database
        .selectFrom("authAccounts")
        .where("id", "=", apple.id)
        .select(["accessToken", "accessTokenExpiresAt", "scope", "refreshTokenExpiresAt"])
        .executeTakeFirstOrThrow();
    const expected = {
      accessToken: null,
      accessTokenExpiresAt: null,
      scope: "email",
      refreshTokenExpiresAt,
    };
    expect(await kept()).toEqual(expected);
    await context.internalAdapter.updateAccount(apple.id, {
      providerId: "apple",
      accessToken: "fixture-again",
      accessTokenExpiresAt: new Date(),
    });
    expect(await kept()).toEqual(expected);
    await context.internalAdapter.updateAccount(apple.id, {
      accessToken: "fixture",
      accessTokenExpiresAt: new Date(),
      refreshToken: "fixture",
      refreshTokenExpiresAt: new Date(),
    });
    expect(await kept()).toEqual(expected);
    const revocations: { account: boolean; body: URLSearchParams; url: string }[] = [];
    const deletion = new AccountDeletionService({
      appleSignIn: {
        clientId: "com.opensteer.account",
        keyId: "ABCDE12345",
        privateKeyPem: generateKeyPairSync("ec", { namedCurve: "P-256" })
          .privateKey.export({ format: "pem", type: "pkcs8" })
          .toString(),
        teamId: "TEAM123456",
      },
      auth,
      connectLifecycle,
      fetch: async (url, init) => {
        revocations.push({
          account: await accountExists(database, ownerId),
          body: init?.body as URLSearchParams,
          url: url.toString(),
        });
        return new Response(null, { status: 200 });
      },
      store,
    });

    // Another device turns Connect back on after this attempt's revoke.
    vi.spyOn(store, "deleteAccount").mockImplementationOnce(async () => {
      await database
        .updateTable("deploymentConnectResources")
        .set({
          dnsRecordId: "c".repeat(32),
          state: "ready",
          tunnelId: "11111111-1111-4111-8111-111111111111",
        })
        .where("deploymentId", "=", fixture.deploymentId)
        .execute();
      throw new ControlPlaneError("conflict", "Revoke Connect before deleting the Account");
    });
    await expect(deletion.delete(ownerId)).rejects.toMatchObject({ code: "conflict" });
    expect(await accountExists(database, ownerId)).toBe(true);
    expect(revocations).toEqual([]);

    await deletion.delete(ownerId);
    expect(await accountExists(database, ownerId)).toBe(false);
    expect(revocations).toHaveLength(1);
    expect(revocations[0]).toMatchObject({
      account: false,
      url: "https://appleid.apple.com/auth/revoke",
    });
    expect(revocations[0]?.body.get("token")).toBe("apple-refresh-token");
    expect(revocations[0]?.body.get("token_type_hint")).toBe("refresh_token");

    await expect(deletion.delete(ownerId)).resolves.toBeUndefined();
  });

  /** Moves the Account's deletion fence `minutes` closer to lapsing, as time passing would. */
  const elapse = async (
    database: StoreFixture["database"],
    accountId: ControlPlaneAccountId,
    minutes: number,
  ) => {
    await database
      .updateTable("users")
      .set({
        deletionFencedUntil: sql<Date>`deletion_fenced_until - make_interval(mins => ${minutes})`,
      })
      .where("id", "=", accountId)
      .execute();
  };

  it("keeps a slow deletion fenced from start to finish, and refuses a second one meanwhile", async ({
    storeFixture,
  }) => {
    const { database, connectLifecycle, ownerId, store } = storeFixture;
    const computers = [
      await registerFixture(database, ownerId),
      await registerFixture(database, ownerId),
    ];
    for (const [index, computer] of computers.entries()) {
      await liveConnectResource(
        database,
        computer.deploymentId,
        new URL(computer.registration.deployment.canonicalOrigin).hostname,
      );
      // Each computer has its own tunnel and DNS record.
      await database
        .updateTable("deploymentConnectResources")
        .set({
          dnsRecordId: String(index).repeat(32),
          tunnelId: `${index}1111111-1111-4111-8111-111111111111`,
        })
        .where("deploymentId", "=", computer.deploymentId)
        .execute();
    }
    const deletion = new AccountDeletionService({
      auth: createControlPlaneAuth(database, config),
      connectLifecycle,
      store,
    });
    const refusals: unknown[] = [];
    const revoked: DeploymentId[] = [];
    let turningOff = false;
    // Turning off each of the two computers takes six minutes, longer together than a fence lasts.
    vi.spyOn(connectLifecycle, "revoke").mockImplementation(async (_owner, deploymentId) => {
      if (!turningOff) {
        turningOff = true;
        await elapse(database, ownerId, 6);
        refusals.push(await deletion.delete(ownerId).catch((error: unknown) => error));
        turningOff = false;
      }
      revoked.push(deploymentId);
      await database
        .updateTable("deploymentConnectResources")
        .set({ dnsRecordId: null, state: "revoked", tunnelId: null })
        .where("deploymentId", "=", deploymentId)
        .execute();
      return {} as never;
    });

    await deletion.delete(ownerId);
    expect(revoked.toSorted()).toEqual(
      computers.map(({ deploymentId }) => deploymentId).toSorted(),
    );
    expect(refusals).toEqual([
      expect.objectContaining({
        message: "Account deletion already in progress.",
        reason: "account-deletion-in-progress",
      }),
      expect.objectContaining({
        message: "Account deletion already in progress.",
        reason: "account-deletion-in-progress",
      }),
    ]);
    expect(await accountExists(database, ownerId)).toBe(false);
  });

  it("lets a dead deletion's fence lapse, and an attempt clear only its own fence", async ({
    storeFixture,
  }) => {
    const { database, ownerId, store } = storeFixture;
    const inProgress = { reason: "account-deletion-in-progress" };
    // An attempt whose replica dies keeps the Account fenced for a while, then lets go.
    const dead = await store.beginAccountDeletion(ownerId);
    await expect(store.beginAccountDeletion(ownerId)).rejects.toMatchObject(inProgress);
    await elapse(database, ownerId, 11);
    const live = await store.beginAccountDeletion(ownerId);
    // The dead attempt wakes: it can't carry on, and its cleanup leaves the live fence alone.
    await expect(store.renewAccountDeletion(ownerId, dead)).rejects.toMatchObject({
      code: "unavailable",
    });
    await store.abandonAccountDeletion(ownerId, dead);
    await expect(store.beginAccountDeletion(ownerId)).rejects.toMatchObject(inProgress);
    // A stalled attempt that wakes after another took over can't finish the deletion either.
    await expect(store.deleteAccount(ownerId, dead)).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(await accountExists(database, ownerId)).toBe(true);
    // A live attempt that falls behind can't pick its lapsed fence back up either.
    await elapse(database, ownerId, 11);
    await expect(store.deleteAccount(ownerId, live)).rejects.toMatchObject({
      code: "unavailable",
    });
    await expect(store.renewAccountDeletion(ownerId, live)).rejects.toMatchObject({
      code: "unavailable",
    });
    await store.abandonAccountDeletion(ownerId, live);
    expect(await accountExists(database, ownerId)).toBe(true);
    await expect(store.beginAccountDeletion(ownerId)).resolves.toEqual(expect.any(String));
  });

  it("requires a recent Account sign-in for the unrecoverable Account deletion", async ({
    storeFixture,
  }) => {
    const { database, connectLifecycle, store, ownerId } = storeFixture;
    const auth = createControlPlaneAuth(database, config);
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store,
    });
    try {
      const staleCookie = await signedSessionCookie(auth, ownerId);
      await database
        .updateTable("authSessions")
        .set({ createdAt: new Date(Date.now() - freshAccountSessionMilliseconds - 60_000) })
        .where("userId", "=", ownerId)
        .execute();
      const stale = await server.inject({
        headers: { cookie: staleCookie, origin: publicOrigin.origin },
        method: "DELETE",
        url: "/v1/account",
      });
      expect(stale.statusCode, stale.body).toBe(401);
      expect(stale.json()).toMatchObject({ error: { code: "recent_sign_in_required" } });
      expect(
        await database
          .selectFrom("users")
          .select("id")
          .where("id", "=", ownerId)
          .executeTakeFirst(),
      ).toBeDefined();

      const deleted = await server.inject({
        headers: { cookie: await signedSessionCookie(auth, ownerId), origin: publicOrigin.origin },
        method: "DELETE",
        url: "/v1/account",
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(deleted.json()).toMatchObject({ deleted: true });
      expect(
        await database
          .selectFrom("users")
          .select("id")
          .where("id", "=", ownerId)
          .executeTakeFirst(),
      ).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("serves well-known metadata and the strict Host directory route", async ({ storeFixture }) => {
    const { database, ownerId, connectLifecycle, store, memberId } = storeFixture;
    const fixture = await registerFixture(database, ownerId);
    const auth = createControlPlaneAuth(database, config);
    const accountSession = await (await auth.$context).internalAdapter.createSession(ownerId);
    const signed = await auth.api.signJWT({
      body: {
        payload: {
          aud: publicOrigin.origin,
          iss: publicOrigin.origin,
          scope: "deployments:read",
          sid: accountSession.id,
          sub: ownerId,
        },
      },
    });
    expect(signed.token.split(".")).toHaveLength(3);
    expect(await database.selectFrom("authJwks").select("id").executeTakeFirst()).toBeDefined();
    await expect(
      new ControlPlaneAuthenticator(auth, database, publicOrigin).authenticate(
        new Headers({ authorization: `Bearer ${signed.token}` }),
        { scope: "deployments:read" },
      ),
    ).resolves.toEqual({
      accountId: ownerId,
      application: null,
      credential: {
        accountId: ownerId,
        clientId: null,
        issuedAt: null,
        sessionId: accountSession.id,
      },
      kind: "bearer",
      sessionId: accountSession.id,
      signInProvider: null,
    });
    await database.deleteFrom("authSessions").where("id", "=", accountSession.id).execute();
    await expect(
      new ControlPlaneAuthenticator(auth, database, publicOrigin).authenticate(
        new Headers({ authorization: `Bearer ${signed.token}` }),
        { scope: "deployments:read" },
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store,
    });
    try {
      const metadata = await server.inject({
        method: "GET",
        url: "/.well-known/openid-configuration",
      });
      expect(metadata.statusCode).toBe(200);
      expect(metadata.json()).toMatchObject({ issuer: publicOrigin.origin });

      const authorize = new URL("/api/auth/oauth2/authorize", publicOrigin);
      authorize.searchParams.set("client_id", fixture.registration.oidc.clientId);
      authorize.searchParams.set("redirect_uri", fixture.registration.oidc.redirectUri);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("scope", "openid profile email");
      authorize.searchParams.set("state", "state-must-be-verified-by-the-host");
      authorize.searchParams.set("code_challenge", "A".repeat(43));
      authorize.searchParams.set("code_challenge_method", "S256");
      const authorization = await server.inject({
        method: "GET",
        url: authorize.pathname + authorize.search,
      });
      expect(authorization.statusCode).toBe(302);
      expect(authorization.headers.location).toContain("/sign-in?");

      authorize.searchParams.delete("state");
      const missingState = await server.inject({
        method: "GET",
        url: authorize.pathname + authorize.search,
      });
      expect(missingState.statusCode).toBe(400);
      expect(missingState.json()).toMatchObject({ error: { code: "bad_request" } });

      const published = await server.inject({
        method: "PUT",
        url: "/v1/host/authority",
        headers: { authorization: `Bearer ${fixture.registration.hostCredential}` },
        payload: { authorityEnvelope: fixture.authorityEnvelope },
      });
      expect(published.statusCode, published.body).toBe(200);
      expect(published.json()).toEqual({ deploymentId: fixture.deploymentId, published: true });
      const unauthenticatedPublish = await server.inject({
        method: "PUT",
        url: "/v1/host/authority",
        payload: { authorityEnvelope: fixture.authorityEnvelope },
      });
      expect(unauthenticatedPublish.statusCode).toBe(401);

      // A Home publishes no list of who may reach it: only its owner ever does.
      const projection = await server.inject({
        method: "PUT",
        url: `/v1/host/directory/${memberId}`,
        headers: { authorization: `Bearer ${fixture.registration.hostCredential}` },
        payload: {
          hostInstanceId: fixture.hostInstanceId,
          generation: 1,
          present: true,
          observedAt: new Date().toISOString(),
        },
      });
      expect(projection.statusCode).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("completes mobile authorization-code login with S256 PKCE and JSON-backed scopes", async ({
    storeFixture,
  }) => {
    const { store, database, ownerId, connectLifecycle } = storeFixture;
    await store.ensureOfficialNativeClients({ clients: config.nativeOAuthClients });
    const auth = createControlPlaneAuth(database, config);
    const cookie = await signedSessionCookie(auth, ownerId);
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store,
    });
    try {
      const verifier = "native-pkce-verifier-with-at-least-forty-three-characters-0123456789";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const redirectUri = opensteerMobileAccountOAuthCallback;
      const authorization = new URL("/api/auth/oauth2/authorize", publicOrigin);
      authorization.searchParams.set("client_id", opensteerMobileOAuthClientId);
      authorization.searchParams.set("code_challenge", challenge);
      authorization.searchParams.set("code_challenge_method", "S256");
      authorization.searchParams.set("redirect_uri", redirectUri);
      authorization.searchParams.set("resource", publicOrigin.origin);
      authorization.searchParams.set("response_type", "code");
      authorization.searchParams.set("scope", opensteerAccountDeleteOAuthScopes.join(" "));
      authorization.searchParams.set("state", "native-state-with-entropy");
      const authorizationResponse = await server.inject({
        headers: { accept: "application/json", cookie },
        method: "GET",
        url: authorization.pathname + authorization.search,
      });
      expect(authorizationResponse.statusCode).toBe(200);
      const authorizationPayload = authorizationResponse.json<{
        redirect?: unknown;
        url?: unknown;
      }>();
      expect(authorizationPayload.redirect).toBe(true);
      expect(authorizationPayload.url, authorizationResponse.body).toEqual(expect.any(String));
      const consentPage = new URL(String(authorizationPayload.url), publicOrigin);
      expect(consentPage.origin).toBe(publicOrigin.origin);
      expect(consentPage.pathname).toBe("/consent");
      const renderedConsent = await server.inject({
        headers: { cookie },
        method: "GET",
        url: consentPage.pathname + consentPage.search,
      });
      expect(renderedConsent.statusCode, renderedConsent.body).toBe(200);
      expect(renderedConsent.headers["content-type"]).toContain("text/html");
      // Opensteer's own app asks one question: continue as this account, for what it asks.
      expect(renderedConsent.body).toContain(`Continue as owner-${ownerId}@example.test?`);
      expect(renderedConsent.body).toContain("avatar--large");
      expect(renderedConsent.body).toContain(
        "Opensteer on this phone asks to delete this account.",
      );
      expect(renderedConsent.body).not.toContain("Allow Opensteer Mobile?");
      expect(renderedConsent.headers["content-security-policy"]).toContain("font-src 'self'");
      const consent = await server.inject({
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
          origin: publicOrigin.origin,
        },
        method: "POST",
        payload: new URLSearchParams({
          decision: "accept",
          oauth_query: consentPage.search.slice(1),
        }).toString(),
        url: "/consent",
      });
      expect(consent.statusCode, consent.body).toBe(302);
      const callback = new URL(String(consent.headers.location));
      expect(callback.protocol).toBe("com.opensteer.mobile:");
      expect(callback.searchParams.get("state")).toBe("native-state-with-entropy");
      const code = callback.searchParams.get("code");
      expect(code).toBeTruthy();

      const tokenResponse = await server.inject({
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
        payload: new URLSearchParams({
          client_id: opensteerMobileOAuthClientId,
          code: code ?? "",
          code_verifier: verifier,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
          resource: publicOrigin.origin,
        }).toString(),
        url: "/api/auth/oauth2/token",
      });
      expect(tokenResponse.statusCode).toBe(200);
      const tokens = tokenResponse.json<{
        access_token?: unknown;
        id_token?: unknown;
        refresh_token?: unknown;
        token_type?: unknown;
      }>();
      expect(tokens).toMatchObject({
        access_token: expect.any(String),
        id_token: expect.any(String),
        refresh_token: expect.any(String),
        token_type: "Bearer",
      });
      expect(decodeJwt(String(tokens.id_token))).toMatchObject({
        aud: opensteerMobileOAuthClientId,
        email: `owner-${ownerId}@example.test`,
        sub: ownerId,
      });

      const repeatedAuthorization = await server.inject({
        headers: { accept: "application/json", cookie },
        method: "GET",
        url: authorization.pathname + authorization.search,
      });
      expect(repeatedAuthorization.statusCode, repeatedAuthorization.body).toBe(200);
      const repeatedCallback = new URL(
        String(repeatedAuthorization.json<{ url?: unknown }>().url),
        publicOrigin,
      );
      expect(repeatedCallback.protocol).toBe("com.opensteer.mobile:");
      expect(repeatedCallback.pathname).toBe("/oauth/account-callback");
      expect(repeatedCallback.searchParams.get("code")).toBeTruthy();

      const deployments = await server.inject({
        headers: { authorization: `Bearer ${String(tokens.access_token)}` },
        method: "GET",
        url: "/v1/account/deployments",
      });
      expect(deployments.statusCode).toBe(200);
      expect(deployments.json()).toEqual({ deployments: [] });

      const refresh = await database
        .selectFrom("oauthRefreshToken")
        .select(["sessionId", "scopes"])
        .where("userId", "=", ownerId)
        .executeTakeFirstOrThrow();
      expect(refresh.scopes).toContain("offline_access");
      // The browser session that approved the app ends; the app's offline grant outlives it.
      await database.deleteFrom("authSessions").where("id", "=", refresh.sessionId).execute();
      await expect(
        database
          .selectFrom("oauthRefreshToken")
          .select("sessionId")
          .where("userId", "=", ownerId)
          .execute(),
      ).resolves.toEqual([{ sessionId: null }]);
      const kept = await server.inject({
        headers: { authorization: `Bearer ${String(tokens.access_token)}` },
        method: "GET",
        url: "/v1/account/deployments",
      });
      expect(kept.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("completes confidential Host OIDC login with exact callback, secret, and PKCE", async ({
    storeFixture,
  }) => {
    const { database, ownerId, connectLifecycle, store } = storeFixture;
    const fixture = await registerFixture(database, ownerId);
    const auth = createControlPlaneAuth(database, config);
    const cookie = await signedSessionCookie(auth, ownerId);
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      publicOrigin,
      store,
    });
    try {
      const verifier = "host-pkce-verifier-with-at-least-forty-three-characters-012345678901";
      const challenge = createHash("sha256").update(verifier).digest("base64url");
      const authorization = new URL("/api/auth/oauth2/authorize", publicOrigin);
      authorization.searchParams.set("client_id", fixture.registration.oidc.clientId);
      authorization.searchParams.set("code_challenge", challenge);
      authorization.searchParams.set("code_challenge_method", "S256");
      authorization.searchParams.set("redirect_uri", fixture.registration.oidc.redirectUri);
      authorization.searchParams.set("response_type", "code");
      authorization.searchParams.set("scope", "openid profile email");
      authorization.searchParams.set("state", "host-state-with-entropy");
      const authorizationResponse = await server.inject({
        headers: { accept: "application/json", cookie },
        method: "GET",
        url: authorization.pathname + authorization.search,
      });
      expect(authorizationResponse.statusCode).toBe(200);
      const callback = new URL(String(authorizationResponse.json<{ url?: unknown }>().url));
      expect(callback.origin + callback.pathname).toBe(fixture.registration.oidc.redirectUri);
      expect(callback.searchParams.get("state")).toBe("host-state-with-entropy");

      const code = callback.searchParams.get("code") ?? "";
      const tokenResponse = await server.inject({
        headers: {
          authorization: `Basic ${Buffer.from(
            `${fixture.registration.oidc.clientId}:${fixture.registration.oidcClientSecret}`,
          ).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        method: "POST",
        payload: new URLSearchParams({
          code,
          code_verifier: verifier,
          grant_type: "authorization_code",
          redirect_uri: fixture.registration.oidc.redirectUri,
        }).toString(),
        url: "/api/auth/oauth2/token",
      });
      expect(tokenResponse.statusCode).toBe(200);
      const tokens = tokenResponse.json<{
        access_token?: unknown;
        id_token?: unknown;
        refresh_token?: unknown;
      }>();
      expect(tokens).toMatchObject({
        access_token: expect.any(String),
        id_token: expect.any(String),
      });
      expect(tokens.refresh_token).toBeUndefined();
      expect(decodeJwt(String(tokens.id_token))).toMatchObject({
        aud: fixture.registration.oidc.clientId,
        email: `owner-${ownerId}@example.test`,
        sub: ownerId,
      });
      const storedAccess = await database
        .selectFrom("oauthAccessTokens")
        .select(["sessionId", "scopes"])
        .where("clientId", "=", fixture.registration.oidc.clientId)
        .executeTakeFirstOrThrow();
      expect(storedAccess.scopes).toEqual(["openid", "profile", "email"]);
      await database.deleteFrom("authSessions").where("id", "=", storedAccess.sessionId).execute();
      await expect(
        database
          .selectFrom("oauthAccessTokens")
          .select("id")
          .where("clientId", "=", fixture.registration.oidc.clientId)
          .execute(),
      ).resolves.toHaveLength(0);
    } finally {
      await server.close();
    }
  });
});

async function registerFixture(
  database: ReturnType<typeof createControlPlaneDatabase>,
  ownerId: ControlPlaneAccountId,
) {
  const deploymentId = createId("deployment");
  const hostInstanceId = createId("hostInstance");
  const hostKeys = generateKeyPairSync("ed25519");
  const hostSpki = hostKeys.publicKey.export({ format: "der", type: "spki" });
  const hostKeyFingerprint = `sha256:${createHash("sha256")
    .update(hostSpki)
    .digest("base64url")}` as const;
  const canonicalOrigin = managedOrigin(deploymentId);
  const authority = {
    canonicalOrigin,
    deploymentId,
    hostInstanceId,
    hostKey: { algorithm: "Ed25519" as const },
    deploymentShape: {
      kind: "personal" as const,
    },
  };
  const authorityEnvelope = HostDiscoveryEnvelopeSchema.parse({
    document: authority,
    publicKey: { algorithm: "Ed25519", spki: hostSpki.toString("base64url") },
    signature: sign(null, hostDiscoverySigningBytes(authority), hostKeys.privateKey).toString(
      "base64url",
    ),
  });
  const hostCredential = createHostCredential();
  const oidcClientSecret = createOAuthClientSecret();
  const oidc = {
    clientId: `osh_${deploymentId.slice("dep_".length)}`,
    issuer: publicOrigin.origin,
    redirectUri: `${canonicalOrigin}/v1/auth/oidc/callback`,
    requirePkce: true,
    scopes: ["openid", "profile", "email"],
    tokenEndpointAuthMethod: "client_secret_basic" as const,
  };
  const now = new Date();
  await database.transaction().execute(async (transaction) => {
    await transaction
      .insertInto("oauthClients")
      .values({
        id: `oac_${crypto.randomUUID()}`,
        clientId: oidc.clientId,
        clientSecret: hashCredential(oidcClientSecret),
        disabled: false,
        skipConsent: true,
        enableEndSession: false,
        subjectType: "public",
        scopes: JSON.stringify(oidc.scopes),
        userId: ownerId,
        createdAt: now,
        updatedAt: now,
        name: "Opensteer Host: Stable deployment",
        uri: canonicalOrigin,
        icon: null,
        contacts: null,
        tos: null,
        policy: null,
        softwareId: "opensteer-host",
        softwareVersion: null,
        softwareStatement: null,
        redirectUris: JSON.stringify([oidc.redirectUri]),
        postLogoutRedirectUris: null,
        tokenEndpointAuthMethod: oidc.tokenEndpointAuthMethod,
        grantTypes: JSON.stringify(["authorization_code"]),
        responseTypes: JSON.stringify(["code"]),
        applicationType: "web",
        requirePkce: true,
        referenceId: `deployment:${deploymentId}`,
        metadata: { managedBy: "test-fixture", deploymentId },
      })
      .executeTakeFirstOrThrow();
    await transaction
      .insertInto("deployments")
      .values({
        accountLink: {
          generation: "g".repeat(43),
          issuer: publicOrigin.origin,
          subject: ownerId,
        },
        authorityEnvelope,
        directoryGeneration: 1,
        id: deploymentId,
        ownerAccountId: ownerId,
        name: "Stable deployment",
        reachability: "routed",
        activeHostInstanceId: hostInstanceId,
        hostKeyFingerprint,
        canonicalOrigin,
        lifecycle: "active",
        oidcClientId: oidc.clientId,
        createdAt: now,
        updatedAt: now,
      })
      .executeTakeFirstOrThrow();
    await transaction
      .insertInto("deploymentCredentials")
      .values({
        deploymentId,
        tokenHash: hashCredential(hostCredential),
        createdAt: now,
        rotatedAt: now,
      })
      .executeTakeFirstOrThrow();
    await transaction
      .insertInto("deploymentConnect")
      .values({
        deploymentId,
        state: "disabled",
        origin: null,
        generation: 0,
        accessRoute: null,
        observedAt: null,
        updatedAt: now,
      })
      .executeTakeFirstOrThrow();
  });
  return {
    authorityEnvelope,
    deploymentId,
    hostInstanceId,
    registration: {
      deployment: { canonicalOrigin, id: deploymentId },
      hostCredential,
      oidc,
      oidcClientSecret,
    },
  };
}

async function insertQuotaDeployments(
  database: ReturnType<typeof createControlPlaneDatabase>,
  ownerId: ControlPlaneAccountId,
  count: number,
): Promise<void> {
  const now = new Date();
  const authorities = Array.from({ length: count }, (_, index) => ({
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKeyFingerprint: `sha256:${createHash("sha256")
      .update(`${ownerId}:${index}:${crypto.randomUUID()}`)
      .digest("base64url")}` as const,
    canonicalOrigin: `http://127.0.0.1:${20_000 + index}`,
  }));
  await database.transaction().execute(async (transaction) => {
    await transaction
      .insertInto("deployments")
      .values(
        authorities.map((authority, index) => ({
          accountLink: {
            generation: "g".repeat(43),
            issuer: publicOrigin.origin,
            subject: ownerId,
          },
          id: authority.deploymentId,
          ownerAccountId: ownerId,
          name: `Quota fixture ${index + 1}`,
          reachability: "routed" as const,
          activeHostInstanceId: authority.hostInstanceId,
          hostKeyFingerprint: authority.hostKeyFingerprint,
          canonicalOrigin: authority.canonicalOrigin,
          lifecycle: "active" as const,
          oidcClientId: null,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .execute();
    await transaction
      .insertInto("deploymentConnect")
      .values(
        authorities.map((authority) => ({
          deploymentId: authority.deploymentId,
          state: "disabled" as const,
          origin: null,
          generation: 0,
          accessRoute: null,
          observedAt: null,
          updatedAt: now,
        })),
      )
      .execute();
  });
}

function adoptionRequest(
  options: {
    readonly authority?: {
      readonly deploymentId: DeploymentId;
      readonly hostInstanceId: HostInstanceId;
      readonly canonicalOrigin: string;
      readonly hostKeyFingerprint: string;
    };
    readonly proof?: ReturnType<typeof newAdoptionProof>;
  } = {},
) {
  return AdoptExistingDeploymentRequestSchema.parse({
    name: "Existing self-host",
    reachability: "canonical",
    authority: options.authority ?? {
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      canonicalOrigin: "https://owned-self-host.example",
      hostKeyFingerprint: `sha256:${createHash("sha256")
        .update(crypto.randomUUID())
        .digest("base64url")}`,
    },
    proof: options.proof ?? newAdoptionProof(),
  });
}

function newAdoptionProof() {
  return {
    proofId: HostAccountAdoptionProofIdSchema.parse(`hap_${crypto.randomUUID()}`),
    proofCredential: HostAccountAdoptionProofCredentialSchema.parse(
      `oap_${crypto.randomUUID().replaceAll("-", "").padEnd(43, "A")}`,
    ),
  };
}

function managedOrigin(deploymentId: string): string {
  return `https://d-${deploymentId.slice("dep_".length)}.${testDomain}`;
}

async function authorizeNativeClient(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  cookie: string,
  clientId: string,
  redirectUri: string,
) {
  const verifier = "native-pkce-verifier-with-at-least-forty-three-characters-0123456789";
  const authorization = new URL("/api/auth/oauth2/authorize", publicOrigin);
  authorization.searchParams.set("client_id", clientId);
  authorization.searchParams.set(
    "code_challenge",
    createHash("sha256").update(verifier).digest("base64url"),
  );
  authorization.searchParams.set("code_challenge_method", "S256");
  authorization.searchParams.set("redirect_uri", redirectUri);
  authorization.searchParams.set("resource", publicOrigin.origin);
  authorization.searchParams.set("response_type", "code");
  authorization.searchParams.set("scope", opensteerAccountDeleteOAuthScopes.join(" "));
  authorization.searchParams.set("state", crypto.randomUUID());
  const begin = await server.inject({
    headers: { accept: "application/json", cookie },
    method: "GET",
    url: authorization.pathname + authorization.search,
  });
  expect(begin.statusCode, begin.body).toBe(200);
  const consentPage = new URL(String(begin.json<{ url?: unknown }>().url), publicOrigin);
  const consent = await server.inject({
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie,
      origin: publicOrigin.origin,
    },
    method: "POST",
    payload: new URLSearchParams({
      decision: "accept",
      oauth_query: consentPage.search.slice(1),
    }).toString(),
    url: "/consent",
  });
  const callback = appAnswer(consent);
  expect(`${callback.protocol}${callback.pathname}`).toBe(redirectUri);
  const token = await server.inject({
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
    payload: new URLSearchParams({
      client_id: clientId,
      code: callback.searchParams.get("code") ?? "",
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      resource: publicOrigin.origin,
    }).toString(),
    url: "/api/auth/oauth2/token",
  });
  expect(token.statusCode, token.body).toBe(200);
  const credentials = token.json<{ access_token?: unknown; refresh_token?: unknown }>();
  expect(credentials).toMatchObject({
    access_token: expect.any(String),
    refresh_token: expect.any(String),
  });
  return {
    accessToken: String(credentials.access_token),
    refreshToken: String(credentials.refresh_token),
  };
}

function refreshNativeClient(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  clientId: string,
  refreshToken: string,
) {
  return server.inject({
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
    payload: new URLSearchParams({
      client_id: clientId,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      resource: publicOrigin.origin,
    }).toString(),
    url: "/api/auth/oauth2/token",
  });
}

function accountId(): ControlPlaneAccountId {
  return ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
}

async function signedSessionCookie(
  auth: ControlPlaneAuth,
  accountId: ControlPlaneAccountId,
): Promise<string> {
  const context = await auth.$context;
  const session = await context.internalAdapter.createSession(accountId);
  const signature = createHmac("sha256", config.authSecret).update(session.token).digest("base64");
  return `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
}
