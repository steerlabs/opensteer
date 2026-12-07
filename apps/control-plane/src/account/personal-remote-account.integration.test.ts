import Fastify from "fastify";
import { registerControlPlaneRoutes } from "../portal/routes.js";
import {
  generateOAuthBrokerEphemeralKeyPair,
  openOAuthBrokerPayload,
} from "@opensteer/control-plane-protocol/broker-sealing";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  AccountLinkGenerationSchema,
  PersonalHostAccountLinkCompletionPayloadSchema,
  personalHostAccountLinkCompletionContext,
  AdoptExistingDeploymentRequestSchema,
  ConsumeHostAccountAdoptionProofResponseSchema,
  ControlPlaneAccountIdSchema,
  HostAccountAdoptionProofCredentialSchema,
  HostAccountAdoptionProofIdSchema,
  PersonalHostAccountAuthoritySchema,
  PersonalHostAccessRouteEnvelopeSchema,
  PersonalHostAccountLinkChallengeIdSchema,
  PersonalHostAccountLinkProofEnvelopeSchema,
  PersonalHostAccountLinkOperationIdSchema,
  type PersonalHostAccountLinkOperationId,
  personalHostAccessRouteSigningBytes,
  personalHostAccountLinkProofSigningBytes,
  type ControlPlaneAccountId,
  type IssuePersonalHostAccountLinkChallengeResponse,
  accountOpensteerCapacity,
} from "@opensteer/control-plane-protocol";
import { createId, HostKeyFingerprintSchema, type DeploymentId } from "@opensteer/core";
import {
  HostDiscoveryEnvelopeSchema,
  hostDiscoverySigningBytes,
  hostKeyFingerprint,
} from "@opensteer/deployment-authority";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ControlPlaneAuth } from "../auth/auth.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { hashCredential } from "../auth/credentials.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { PersonalAccountLinkOperationCipher } from "./personal-account-link-operation-crypto.js";
import { PersonalRemoteAccountService } from "./personal-remote-account.js";
import { ControlPlaneStore } from "../database/store.js";
import { AdoptionOperationCipher } from "../adoption/adoption-operation-crypto.js";
import { BetterAuthAccountAdoptionCompletionGrantIssuer } from "../adoption/adoption-grant-issuer.js";
import {
  recordedLockOrderEdges,
  withLockOrderMode,
} from "@opensteer/database/test-support/lock-order";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const issuer = new URL("https://account.personal.test.invalid");

integration("Personal remote Account PostgreSQL boundary", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  });
  const signedClaims: unknown[] = [];
  const fakeAuth = {
    api: {
      signJWT: async ({ body }: { body: { payload: unknown } }) => {
        signedClaims.push(body.payload);
        return { token: `${"a".repeat(24)}.${"b".repeat(24)}.${"c".repeat(24)}` };
      },
    },
  } as unknown as ControlPlaneAuth;
  const service = new PersonalRemoteAccountService({
    auth: fakeAuth,
    database,
    issuer,
    operationCipher: new PersonalAccountLinkOperationCipher(
      Buffer.alloc(32, 11).toString("base64url"),
    ),
  });
  const ownerA = accountId();
  const ownerB = accountId();
  /** A store wired for the real Host-adoption entry point. */
  const adoptionStore = (target: typeof database) =>
    new ControlPlaneStore(target, issuer, {
      adoptionCompletionGrantIssuer: new BetterAuthAccountAdoptionCompletionGrantIssuer(
        fakeAuth,
        issuer,
      ),
      adoptionOperationCipher: new AdoptionOperationCipher("A".repeat(43)),
      adoptionProofVerifier: {
        verify: async (input) =>
          ConsumeHostAccountAdoptionProofResponseSchema.parse({
            account: input.account,
            authorizedBy: {
              sessionId: createId("authSession"),
              userId: createId("user"),
            },
            authority: input.authority,
            consumedAt: new Date().toISOString(),
            proofId: input.proofId,
          }),
      },
      portalOrigin: new URL("https://connect.personal.test.invalid"),
    });

  /** The Deployment IDs the Account's directory lists, sorted. */
  const listedFor = async (owner: ControlPlaneAccountId) =>
    (
      await new ControlPlaneStore(database, issuer, {
        portalOrigin: new URL("https://connect.personal.test.invalid"),
      }).listDeployments(owner)
    )
      .map(({ id }) => id)
      .sort();
  /** The Host removes its own live link, as the Mac does on unlink. */
  const unlink = (link: Awaited<ReturnType<typeof linkedPersonalHost>>) =>
    service.unlinkPersonalHost(`Bearer ${link.hostCredential}`, {
      challengeId: link.challengeId,
      linkGeneration: link.linkGeneration,
    });
  /** Moves a live link to another Account, as a release before the one-Opensteer cap stored it. */
  const transferLink = async (
    link: Awaited<ReturnType<typeof linkedPersonalHost>>,
    owner: ControlPlaneAccountId,
  ) => {
    const deploymentId = link.host.authority.deploymentId;
    // In the declared lock order: the link, then its Deployment, then its listing.
    await database.transaction().execute(async (transaction) => {
      await transaction
        .updateTable("personalHostAccountLinkChallenges")
        .set({ ownerAccountId: owner })
        .where("challengeId", "=", link.challengeId)
        .execute();
      const row = await transaction
        .selectFrom("deployments")
        .select("accountLink")
        .where("id", "=", deploymentId)
        .executeTakeFirstOrThrow();
      await transaction
        .updateTable("deployments")
        .set({ ownerAccountId: owner, accountLink: { ...row.accountLink!, subject: owner } })
        .where("id", "=", deploymentId)
        .execute();
      await transaction
        .updateTable("deploymentDirectoryEntries")
        .set({ accountId: owner })
        .where("deploymentId", "=", deploymentId)
        .execute();
    });
    return link;
  };

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
  });

  beforeEach(async () => {
    signedClaims.length = 0;
    await sql`truncate table deployments, personal_host_account_link_challenges, users cascade`.execute(
      database,
    );
    const now = new Date();
    await database
      .insertInto("users")
      .values([account(ownerA, now), account(ownerB, now)])
      .execute();
  });

  afterAll(async () => {
    await database.destroy();
  });

  it.each([false, true])(
    "refuses a courier completion key (re-signed: %s) before reserving a credential",
    async (resigned) => {
      const host = hostAuthority();
      const challenge = await issueChallenge(service, ownerA, host);
      const request = signedLinkRequest(challenge, host.privateKey);
      request.proof.document.completionPublicKey = generateOAuthBrokerEphemeralKeyPair().publicKey;
      if (resigned) {
        const attacker = generateKeyPairSync("ed25519");
        request.proof.publicKey.spki = generatePublicSpki(attacker.privateKey);
        request.proof.signature = sign(
          null,
          personalHostAccountLinkProofSigningBytes(request.proof.document),
          attacker.privateKey,
        ).toString("base64url");
      }
      await expect(service.completeLink(ownerA, request)).rejects.toMatchObject({
        code: "forbidden",
      });
      const row = await database
        .selectFrom("personalHostAccountLinkChallenges")
        .select(["state", "hostCredentialHash"])
        .where("challengeId", "=", challenge.challengeId)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ state: "pending", hostCredentialHash: null });
    },
  );

  it("links an existing loopback Personal Host exactly once without OIDC", async () => {
    await withLockOrderMode("enforce", async () => {
      const host = hostAuthority();
      const challenge = await issueChallenge(service, ownerA, host);
      const request = signedLinkRequest(challenge, host.privateKey);
      const acquisitionsStart = recordedLockOrderEdges.length;
      const [first, replay] = await Promise.all([
        service.completeLink(ownerA, request),
        service.completeLink(ownerA, request),
      ]);
      expect(openCompletion(replay).hostCredential).toBe(openCompletion(first).hostCredential);
      // Completion fences the User before its Challenge, never the reverse; the
      // forward edge also proves the checker observed this completion at all.
      const edges = recordedLockOrderEdges.slice(acquisitionsStart);
      const between = (from: string, to: string) =>
        edges.filter(
          (edge) =>
            new RegExp(`(?:^|:)${from}$`, "u").test(edge.from) &&
            new RegExp(`(?:^|:)${to}$`, "u").test(edge.to),
        );
      expect(between("users", "personal_host_account_link_challenges")).not.toEqual([]);
      expect(between("personal_host_account_link_challenges", "users")).toEqual([]);
      // Completion names no Deployment: none exists until the Host activates.
      expect(first).toHaveProperty("schemaVersion", 2);
      expect(first).not.toHaveProperty("hostCredential");
      expect(first).not.toHaveProperty("completionGrant");
      expect(JSON.stringify(first)).not.toContain(openCompletion(first).hostCredential);
      expect(first).not.toHaveProperty("reservation");

      const deployment = await database
        .selectFrom("deployments")
        .select(["canonicalOrigin", "lifecycle", "oidcClientId", "ownerAccountId"])
        .where("id", "=", host.authority.deploymentId)
        .executeTakeFirst();
      expect(deployment).toBeUndefined();
      const directory = new ControlPlaneStore(database, issuer, {
        portalOrigin: new URL("https://connect.personal.test.invalid"),
      });
      await expect(directory.listDeployments(ownerA)).resolves.toEqual([]);
      await expect(
        directory.authenticateHostCredential(`Bearer ${openCompletion(first).hostCredential}`),
      ).rejects.toMatchObject({ code: "unauthorized" });
      const activation = {
        challengeId: challenge.challengeId,
        linkGeneration: first.linkGeneration,
      };
      await expect(
        service.activateLink(`Bearer ${openCompletion(first).hostCredential}`, activation),
      ).resolves.toMatchObject({
        activated: true,
        deploymentId: host.authority.deploymentId,
      });
      await expect(
        service.activateLink(`Bearer ${openCompletion(first).hostCredential}`, activation),
      ).resolves.toMatchObject({ activated: true });
      const app = Fastify();
      app.setErrorHandler((error, _request, reply) => {
        if (error instanceof Error && "code" in error && error.code === "unauthorized")
          return reply.code(401).send();
        return reply.code(500).send();
      });
      registerControlPlaneRoutes(app, {
        accountDeletion: {} as never,
        store: directory,
        authenticator: {} as never,
        connectLifecycle: {} as never,
      });
      try {
        const courier = [challenge, request.proof, first, replay];
        const visibleStrings = JSON.stringify(courier)
          .match(/"([^"\\]*)"/gu)!
          .map((value) => JSON.parse(value) as string);
        for (const value of new Set(visibleStrings)) {
          for (const path of ["/v1/host/connect/provision", "/v1/host/connect/credential/rotate"]) {
            const response = await app.inject({
              method: "POST",
              url: path,
              payload: {},
              headers: { authorization: `Bearer ${value}` },
            });
            expect(response.statusCode, "Courier material authorized Connect retrieval").toBe(401);
          }
        }
      } finally {
        await app.close();
      }
      await expect(directory.listDeployments(ownerA)).resolves.toMatchObject([
        { access: "owner", id: host.authority.deploymentId, lifecycle: "active" },
      ]);
      await expect(service.completeLink(ownerA, request)).rejects.toMatchObject({
        code: "conflict",
      });
    });
  });

  it("atomically rejects a cross-Account race for the same Host aliases", async () => {
    const host = hostAuthority();
    const results = await Promise.allSettled([
      issueChallenge(service, ownerA, host),
      issueChallenge(service, ownerB, host),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejection = results.find((result) => result.status === "rejected");
    expect(rejection).toMatchObject({ reason: { code: "conflict" } });
    await expect(
      database
        .selectFrom("personalHostAccountLinkChallenges")
        .select("challengeId")
        .where("state", "=", "pending")
        .execute(),
    ).resolves.toHaveLength(1);
  });

  it("replays the exact challenge after an issue response is lost", async () => {
    const host = hostAuthority();
    const operationId = PersonalHostAccountLinkOperationIdSchema.parse(
      `plo_${crypto.randomUUID()}`,
    );
    const first = await issueChallenge(service, ownerA, host, operationId);
    const replay = await issueChallenge(service, ownerA, host, operationId);
    expect(replay).toEqual(first);
    await expect(
      database
        .selectFrom("personalHostAccountLinkChallenges")
        .select("challengeId")
        .where("ownerAccountId", "=", ownerA)
        .execute(),
    ).resolves.toHaveLength(1);
  });

  it("cancels pending and reserved Account operations without a timeout dead zone", async () => {
    const host = hostAuthority();
    const pendingOperationId = PersonalHostAccountLinkOperationIdSchema.parse(
      `plo_${crypto.randomUUID()}`,
    );
    await issueChallenge(service, ownerA, host, pendingOperationId);
    await expect(
      service.cancelLinkOperation(ownerA, { operationId: pendingOperationId }),
    ).resolves.toMatchObject({ cancelled: true, operationId: pendingOperationId });
    await expect(
      service.cancelLinkOperation(ownerA, { operationId: pendingOperationId }),
    ).resolves.toMatchObject({ cancelled: true });

    const reservedOperationId = PersonalHostAccountLinkOperationIdSchema.parse(
      `plo_${crypto.randomUUID()}`,
    );
    const challenge = await issueChallenge(service, ownerA, host, reservedOperationId);
    await service.completeLink(ownerA, signedLinkRequest(challenge, host.privateKey));
    await service.cancelLinkOperation(ownerA, {
      operationId: reservedOperationId,
    });

    await expect(issueChallenge(service, ownerB, host)).resolves.toBeDefined();
    await expect(
      database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.authority.deploymentId)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
  });

  it("reports a cancel of an operation this Account never had as not found", async () => {
    const host = hostAuthority();
    await issueChallenge(service, ownerA, host);
    const strangerOperationId = PersonalHostAccountLinkOperationIdSchema.parse(
      `plo_${crypto.randomUUID()}`,
    );
    await expect(
      service.cancelLinkOperation(ownerA, { operationId: strangerOperationId }),
    ).rejects.toMatchObject({ code: "not_found", reason: "personal-account-link-not-found" });
  });

  it("refuses to cancel an activated link from the Account side", async () => {
    const host = hostAuthority();
    const operationId = PersonalHostAccountLinkOperationIdSchema.parse(
      `plo_${crypto.randomUUID()}`,
    );
    const challenge = await issueChallenge(service, ownerA, host, operationId);
    const completion = await service.completeLink(
      ownerA,
      signedLinkRequest(challenge, host.privateKey),
    );
    await service.activateLink(`Bearer ${openCompletion(completion).hostCredential}`, {
      challengeId: challenge.challengeId,
      linkGeneration: completion.linkGeneration,
    });
    await expect(service.cancelLinkOperation(ownerA, { operationId })).rejects.toMatchObject({
      code: "conflict",
      reason: "personal-account-link-already-active",
    });
  });

  it("supersedes this Account's own live operation when its client lost the journal", async () => {
    const host = hostAuthority();
    const lost = await issueChallenge(service, ownerA, host);
    const reissued = await issueChallenge(service, ownerA, host);
    expect(reissued.challengeId).not.toBe(lost.challengeId);
    await expect(
      database
        .selectFrom("personalHostAccountLinkChallenges")
        .select("state")
        .where("challengeId", "=", lost.challengeId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ state: "cancelled" });
    // The superseded challenge released its Deployment slot with its identity.
    await expect(
      database
        .selectFrom("personalHostAccountLinkChallenges")
        .select("challengeId")
        .where("ownerAccountId", "=", ownerA)
        .where("state", "in", ["pending", "reserved"])
        .execute(),
    ).resolves.toHaveLength(1);
    await expect(
      service.completeLink(ownerA, signedLinkRequest(reissued, host.privateKey)),
    ).resolves.toHaveProperty("schemaVersion", 2);
  });

  it("supersedes a reserved operation and retires the Host credential it issued", async () => {
    const host = hostAuthority();
    const lost = await issueChallenge(service, ownerA, host);
    const stale = await service.completeLink(ownerA, signedLinkRequest(lost, host.privateKey));

    const reissued = await issueChallenge(service, ownerA, host);
    const fresh = await service.completeLink(ownerA, signedLinkRequest(reissued, host.privateKey));
    expect(openCompletion(fresh).hostCredential).not.toBe(openCompletion(stale).hostCredential);
    await expect(
      service.activateLink(`Bearer ${openCompletion(stale).hostCredential}`, {
        challengeId: lost.challengeId,
        linkGeneration: stale.linkGeneration,
      }),
    ).rejects.toMatchObject({ code: "conflict", reason: "personal-account-link-cancelled" });
    await expect(
      service.activateLink(`Bearer ${openCompletion(fresh).hostCredential}`, {
        challengeId: reissued.challengeId,
        linkGeneration: fresh.linkGeneration,
      }),
    ).resolves.toMatchObject({ activated: true, deploymentId: host.authority.deploymentId });
  });

  it("never supersedes another Account's live operation for the same Host", async () => {
    const host = hostAuthority();
    await issueChallenge(service, ownerA, host);
    await expect(issueChallenge(service, ownerB, host)).rejects.toMatchObject({
      code: "conflict",
      reason: "personal-host-already-linked",
    });
    await expect(
      database
        .selectFrom("personalHostAccountLinkChallenges")
        .select("ownerAccountId")
        .where("state", "=", "pending")
        .execute(),
    ).resolves.toEqual([{ ownerAccountId: ownerA }]);
  });

  it("serializes a Personal reservation against Host adoption at the last slot", async () => {
    await fillOwnedQuota(database, ownerA, accountOpensteerCapacity - 1);
    const results = await Promise.allSettled([
      issueChallenge(service, ownerA, hostAuthority()),
      adoptionStore(database).adoptExistingDeployment(ownerA, adoptionRequest()),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { code: "conflict", reason: "account-deployment-quota-exceeded" } },
    ]);
  });

  it("serializes a Personal reservation against a shared directory membership", async () => {
    await fillOwnedQuota(database, ownerA, accountOpensteerCapacity - 1);
    const sharedHost = await linkedPersonalHost(service, ownerB);
    const directory = new ControlPlaneStore(database, issuer, {
      portalOrigin: new URL("https://connect.personal.test.invalid"),
    });
    const authority = await directory.authenticateHostCredential(
      `Bearer ${sharedHost.hostCredential}`,
    );
    const results = await Promise.allSettled([
      issueChallenge(service, ownerA, hostAuthority()),
      directory.projectDirectoryEntry(authority, ownerA, {
        generation: 1,
        hostInstanceId: sharedHost.host.authority.hostInstanceId,
        observedAt: new Date().toISOString(),
        present: true,
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toMatchObject([
      { reason: { code: "conflict", reason: "account-deployment-quota-exceeded" } },
    ]);
  });

  it("activates a reservation at the quota because the reservation already holds the slot", async () => {
    const host = hostAuthority();
    const challenge = await issueChallenge(service, ownerA, host);
    const completion = await service.completeLink(
      ownerA,
      signedLinkRequest(challenge, host.privateKey),
    );
    await fillOwnedQuota(database, ownerA, accountOpensteerCapacity - 1);
    await expect(
      service.activateLink(`Bearer ${openCompletion(completion).hostCredential}`, {
        challengeId: challenge.challengeId,
        linkGeneration: completion.linkGeneration,
      }),
    ).resolves.toMatchObject({ activated: true });
  });

  it("links exactly one of two Macs that race to become one Account's Opensteer", async () => {
    await withLockOrderMode("enforce", async () => {
      const results = await Promise.allSettled([
        linkedPersonalHost(service, ownerA),
        linkedPersonalHost(service, ownerA),
      ]);
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((result) => result.status === "rejected")).toMatchObject([
        {
          reason: {
            code: "conflict",
            reason: "account-deployment-quota-exceeded",
            message: "This account already has Opensteer.",
          },
        },
      ]);
      await expect(listedFor(ownerA)).resolves.toHaveLength(1);
    });
  });

  it("refuses a second Mac but links the same Mac again after it unlinks", async () => {
    const first = await linkedPersonalHost(service, ownerA);
    await expect(issueChallenge(service, ownerA, hostAuthority())).rejects.toMatchObject({
      code: "conflict",
      reason: "account-deployment-quota-exceeded",
      message: "This account already has Opensteer.",
    });
    // A second challenge for the very Home still linked is refused as already linked, as before.
    await expect(issueChallenge(service, ownerA, first.host)).rejects.toMatchObject({
      reason: "personal-host-already-linked",
    });
    await unlink(first);
    // Unlink deletes the Deployment row, so the Account's one slot is free again.
    await expect(
      database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", first.host.authority.deploymentId)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
    const again = await linkedPersonalHost(service, ownerA, first.host);
    await expect(listedFor(ownerA)).resolves.toEqual([again.host.authority.deploymentId]);
  });

  it("never lets a Home unlinked before the Account took another Opensteer come back as a second", async () => {
    const mac = await linkedPersonalHost(service, ownerA);
    await unlink(mac);
    const replacement = await linkedPersonalHost(service, ownerA);
    await expect(issueChallenge(service, ownerA, mac.host)).rejects.toMatchObject({
      reason: "account-deployment-quota-exceeded",
    });
    await expect(listedFor(ownerA)).resolves.toEqual([replacement.host.authority.deploymentId]);
  });

  it("keeps every Opensteer an Account held before the cap, but never links one it unlinked back", async () => {
    const first = await linkedPersonalHost(service, ownerA);
    // As a release before the cap left it: a second Mac linked to the same Account.
    const second = await transferLink(await linkedPersonalHost(service, ownerB), ownerA);
    const both = [first.host.authority.deploymentId, second.host.authority.deploymentId].sort();
    await expect(listedFor(ownerA)).resolves.toEqual(both);
    // Each one it still has keeps opening and replaying its own activation.
    const directory = new ControlPlaneStore(database, issuer, {
      portalOrigin: new URL("https://connect.personal.test.invalid"),
    });
    for (const link of [first, second]) {
      await expect(
        directory.deploymentForAccount(ownerA, link.host.authority.deploymentId),
      ).resolves.toMatchObject({ id: link.host.authority.deploymentId });
      await expect(
        service.activateLink(`Bearer ${link.hostCredential}`, {
          challengeId: link.challengeId,
          linkGeneration: link.linkGeneration,
        }),
      ).resolves.toMatchObject({ activated: true });
    }
    // It cannot add a third.
    await expect(issueChallenge(service, ownerA, hostAuthority())).rejects.toMatchObject({
      reason: "account-deployment-quota-exceeded",
    });

    // Unlinking one is one-way while it still holds the other, whichever goes first.
    await unlink(first);
    await expect(issueChallenge(service, ownerA, first.host)).rejects.toMatchObject({
      code: "conflict",
      reason: "account-deployment-quota-exceeded",
      message: "This account already has Opensteer.",
    });
    await expect(listedFor(ownerA)).resolves.toEqual([second.host.authority.deploymentId]);
    await expect(
      directory.deploymentForAccount(ownerA, second.host.authority.deploymentId),
    ).resolves.toMatchObject({ id: second.host.authority.deploymentId });

    // Once it holds none, it is an ordinary Account again: either Home links back.
    await unlink(second);
    const firstAgain = await linkedPersonalHost(service, ownerA, first.host);
    await expect(listedFor(ownerA)).resolves.toEqual([firstAgain.host.authority.deploymentId]);
    await expect(issueChallenge(service, ownerA, second.host)).rejects.toMatchObject({
      reason: "account-deployment-quota-exceeded",
    });
  });

  it("refuses re-linking an owned Home while the Account holds a membership elsewhere", async () => {
    const mac = await linkedPersonalHost(service, ownerA);
    const shared = await linkedPersonalHost(service, ownerB);
    const directory = new ControlPlaneStore(database, issuer, {
      portalOrigin: new URL("https://connect.personal.test.invalid"),
    });
    // As a release before the cap left it: a membership on another Account's Home as well.
    await database
      .insertInto("deploymentDirectoryEntries")
      .values({
        accountId: ownerA,
        deploymentId: shared.host.authority.deploymentId,
        generation: 1,
        observedAt: new Date(),
        present: true,
        updatedAt: new Date(),
      })
      .execute();
    await expect(listedFor(ownerA)).resolves.toEqual(
      [mac.host.authority.deploymentId, shared.host.authority.deploymentId].sort(),
    );
    await unlink(mac);
    await expect(issueChallenge(service, ownerA, mac.host)).rejects.toMatchObject({
      reason: "account-deployment-quota-exceeded",
    });
    await expect(
      directory.deploymentForAccount(ownerA, shared.host.authority.deploymentId),
    ).resolves.toMatchObject({ id: shared.host.authority.deploymentId });
  });

  it("refuses Host adoption of an identity a live Personal reservation already holds", async () => {
    const host = hostAuthority();
    await issueChallenge(service, ownerA, host);
    const request = adoptionRequest({
      authority: {
        canonicalOrigin: "https://adopted-self-host.test.invalid",
        deploymentId: host.authority.deploymentId,
        hostInstanceId: host.authority.hostInstanceId,
        hostKeyFingerprint: hostKeyFingerprint(host.spki),
      },
    });
    await expect(
      adoptionStore(database).adoptExistingDeployment(ownerB, request),
    ).rejects.toMatchObject({ code: "conflict", reason: "personal-host-already-linked" });
    await expect(
      database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.authority.deploymentId)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
  });

  it("refuses a Host unlink while its Connect resource is still live", async () => {
    const host = hostAuthority();
    const linked = await linkedPersonalHost(service, ownerA, host);
    await database
      .insertInto("deploymentConnectResources")
      .values(connectResource(host.authority.deploymentId, new Date()))
      .executeTakeFirstOrThrow();
    const unlink = {
      challengeId: linked.challengeId,
      linkGeneration: linked.linkGeneration,
    };
    await expect(
      service.unlinkPersonalHost(`Bearer ${linked.hostCredential}`, unlink),
    ).rejects.toMatchObject({ code: "conflict", reason: "connect-resource-active" });
    await expect(
      database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.authority.deploymentId)
        .executeTakeFirst(),
    ).resolves.toMatchObject({ id: host.authority.deploymentId });

    await database
      .updateTable("deploymentConnectResources")
      .set({ dnsRecordId: null, state: "revoked", tunnelId: null, updatedAt: new Date() })
      .where("deploymentId", "=", host.authority.deploymentId)
      .executeTakeFirstOrThrow();
    await expect(
      service.unlinkPersonalHost(`Bearer ${linked.hostCredential}`, unlink),
    ).resolves.toMatchObject({ unlinked: true });
  });

  it("holds an unlink decision until an in-flight Connect session settles", async () => {
    const host = hostAuthority();
    const linked = await linkedPersonalHost(service, ownerA, host);
    const lockIdentity = `opensteer-connect:${host.authority.deploymentId}`;
    await database.connection().execute(async (provisioner) => {
      // Exactly what ConnectLifecycleService holds across its provider call.
      await sql`select pg_advisory_lock(hashtextextended(${lockIdentity}, 0))`.execute(provisioner);
      let settled = false;
      const unlink = service
        .unlinkPersonalHost(`Bearer ${linked.hostCredential}`, {
          challengeId: linked.challengeId,
          linkGeneration: linked.linkGeneration,
        })
        .finally(() => {
          settled = true;
        });
      unlink.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 250));
      // Without the shared lock this would already have deleted the Deployment
      // while the tunnel was still being created.
      expect(settled).toBe(false);
      const now = new Date();
      await provisioner
        .insertInto("deploymentConnectResources")
        .values(connectResource(host.authority.deploymentId, now))
        .executeTakeFirstOrThrow();
      await sql`select pg_advisory_unlock(hashtextextended(${lockIdentity}, 0))`.execute(
        provisioner,
      );
      await expect(unlink).rejects.toMatchObject({
        code: "conflict",
        reason: "connect-resource-active",
      });
    });
    await expect(
      database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.authority.deploymentId)
        .executeTakeFirst(),
    ).resolves.toMatchObject({ id: host.authority.deploymentId });
  });

  it("links a Home on its own server at its HTTPS origin and lists it there", async () => {
    const home = "https://home.personal.test.invalid";
    const host = hostAuthority(home);
    const linked = await linkedPersonalHost(service, ownerA, host);
    await expect(
      database
        .selectFrom("deployments")
        .select(["canonicalOrigin", "reachability"])
        .where("id", "=", host.authority.deploymentId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ canonicalOrigin: home, reachability: "canonical" });
    const directory = new ControlPlaneStore(database, issuer, {
      portalOrigin: new URL("https://connect.personal.test.invalid"),
    });
    // Clients reach it at its own address, as they reach a team; there is no route.
    await expect(directory.listDeployments(ownerA)).resolves.toMatchObject([
      {
        access: "owner",
        canonicalOrigin: home,
        id: host.authority.deploymentId,
        reachability: "canonical",
      },
    ]);
    // Its link credential is what push and the hosted OAuth broker authenticate.
    await expect(
      directory.authenticateHostCredential(`Bearer ${linked.hostCredential}`),
    ).resolves.toMatchObject({ deploymentId: host.authority.deploymentId });
    await expect(
      service.unlinkPersonalHost(`Bearer ${linked.hostCredential}`, {
        challengeId: linked.challengeId,
        linkGeneration: linked.linkGeneration,
      }),
    ).resolves.toMatchObject({ unlinked: true });
    await expect(directory.listDeployments(ownerA)).resolves.toEqual([]);
  });

  it("tombstones a Host unlink of an active link as unlinked, not cancelled", async () => {
    const host = hostAuthority();
    const linked = await linkedPersonalHost(service, ownerA, host);
    const unlink = {
      challengeId: linked.challengeId,
      linkGeneration: linked.linkGeneration,
    };
    await expect(
      service.unlinkPersonalHost(`Bearer ${linked.hostCredential}`, unlink),
    ).resolves.toMatchObject({ unlinked: true });
    await expect(
      database
        .selectFrom("personalHostAccountLinkChallenges")
        .select("state")
        .where("challengeId", "=", linked.challengeId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ state: "unlinked" });
    // A replayed unlink is the same terminal fact, not a downgrade to cancelled.
    await expect(
      service.unlinkPersonalHost(`Bearer ${linked.hostCredential}`, unlink),
    ).resolves.toMatchObject({ unlinked: true });
    await expect(
      database
        .selectFrom("personalHostAccountLinkChallenges")
        .select("state")
        .where("challengeId", "=", linked.challengeId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({ state: "unlinked" });
  });

  it("answers an unknown challenge or credential with one not-found shape", async () => {
    const host = hostAuthority();
    const challenge = await issueChallenge(service, ownerA, host);
    const completion = await service.completeLink(
      ownerA,
      signedLinkRequest(challenge, host.privateKey),
    );
    const strangerChallengeId = PersonalHostAccountLinkChallengeIdSchema.parse(
      `phc_${crypto.randomUUID()}`,
    );
    const strangerCredential = `Bearer osc_${"z".repeat(43)}`;
    const notFound = { code: "not_found", reason: "personal-account-link-not-found" };
    await expect(
      service.activateLink(`Bearer ${openCompletion(completion).hostCredential}`, {
        challengeId: strangerChallengeId,
        linkGeneration: completion.linkGeneration,
      }),
    ).rejects.toMatchObject(notFound);
    await expect(
      service.activateLink(strangerCredential, {
        challengeId: challenge.challengeId,
        linkGeneration: completion.linkGeneration,
      }),
    ).rejects.toMatchObject(notFound);
    await expect(
      service.unlinkPersonalHost(strangerCredential, {
        challengeId: challenge.challengeId,
        linkGeneration: completion.linkGeneration,
      }),
    ).rejects.toMatchObject(notFound);
    await expect(
      service.unlinkPersonalHost(`Bearer ${openCompletion(completion).hostCredential}`, {
        challengeId: strangerChallengeId,
        linkGeneration: completion.linkGeneration,
      }),
    ).rejects.toMatchObject(notFound);
  });

  it("cancels an unactivated reservation without leaving a Deployment tombstone", async () => {
    const host = hostAuthority();
    const challenge = await issueChallenge(service, ownerA, host);
    const completion = await service.completeLink(
      ownerA,
      signedLinkRequest(challenge, host.privateKey),
    );
    await expect(
      service.unlinkPersonalHost(`Bearer ${openCompletion(completion).hostCredential}`, {
        challengeId: challenge.challengeId,
        linkGeneration: completion.linkGeneration,
      }),
    ).resolves.toMatchObject({ unlinked: true });
    await expect(
      database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.authority.deploymentId)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
    await expect(issueChallenge(service, ownerB, host)).resolves.not.toHaveProperty(
      "schemaVersion",
    );
  });

  it("deletes an Account after its active Personal Host is unlinked", async () => {
    const host = hostAuthority();
    const challenge = await issueChallenge(service, ownerA, host);
    const completion = await service.completeLink(
      ownerA,
      signedLinkRequest(challenge, host.privateKey),
    );
    await service.activateLink(`Bearer ${openCompletion(completion).hostCredential}`, {
      challengeId: challenge.challengeId,
      linkGeneration: completion.linkGeneration,
    });
    await service.unlinkPersonalHost(`Bearer ${openCompletion(completion).hostCredential}`, {
      challengeId: challenge.challengeId,
      linkGeneration: completion.linkGeneration,
    });
    const directory = new ControlPlaneStore(database, issuer, {
      portalOrigin: new URL("https://connect.personal.test.invalid"),
    });
    const attempt = await directory.beginAccountDeletion(ownerA);
    await expect(directory.deleteAccount(ownerA, attempt)).resolves.toBeUndefined();
    await expect(
      database.selectFrom("users").select("id").where("id", "=", ownerA).executeTakeFirst(),
    ).resolves.toBeUndefined();
  });

  it("allows the same Personal Host to link to another Account only after Host-authorized unlink", async () => {
    const host = hostAuthority();
    const firstChallenge = await issueChallenge(service, ownerA, host);
    const first = await service.completeLink(
      ownerA,
      signedLinkRequest(firstChallenge, host.privateKey),
    );
    const directory = new ControlPlaneStore(database, issuer, {
      portalOrigin: new URL("https://connect.personal.test.invalid"),
    });
    const firstActivation = {
      challengeId: firstChallenge.challengeId,
      linkGeneration: first.linkGeneration,
    };
    await service.activateLink(`Bearer ${openCompletion(first).hostCredential}`, firstActivation);
    await service.unlinkPersonalHost(`Bearer ${openCompletion(first).hostCredential}`, {
      challengeId: firstChallenge.challengeId,
      linkGeneration: first.linkGeneration,
    });

    const secondChallenge = await issueChallenge(service, ownerB, host);
    const second = await service.completeLink(
      ownerB,
      signedLinkRequest(secondChallenge, host.privateKey),
    );
    expect(second.linkGeneration).not.toBe(first.linkGeneration);
    await expect(directory.listDeployments(ownerA)).resolves.toEqual([]);
    await expect(directory.listDeployments(ownerB)).resolves.toEqual([]);
    const secondActivation = {
      challengeId: secondChallenge.challengeId,
      linkGeneration: second.linkGeneration,
    };
    await service.activateLink(`Bearer ${openCompletion(second).hostCredential}`, secondActivation);
    await expect(directory.listDeployments(ownerB)).resolves.toMatchObject([
      { access: "owner", id: host.authority.deploymentId, lifecycle: "active" },
    ]);
  });

  it("issues a short grant only for the exact current signed Connect route", async () => {
    const host = hostAuthority();
    const challenge = await issueChallenge(service, ownerA, host);
    const completion = await service.completeLink(
      ownerA,
      signedLinkRequest(challenge, host.privateKey),
    );
    const activation = {
      challengeId: challenge.challengeId,
      linkGeneration: completion.linkGeneration,
    };
    await service.activateLink(`Bearer ${openCompletion(completion).hostCredential}`, activation);
    const route = signedRoute(host, 9);
    const now = new Date();
    await database
      .updateTable("deploymentConnect")
      .set({
        accessRoute: route,
        generation: 9,
        observedAt: now,
        origin: route.document.route.origin,
        state: "offline",
        updatedAt: now,
      })
      .where("deploymentId", "=", host.authority.deploymentId)
      .executeTakeFirstOrThrow();
    await expect(
      service.issueSessionGrant(ownerA, host.authority.deploymentId, {
        clientSurface: "desktop",
        expectedAuthority: host.authority,
        expectedRoute: route,
        targetKind: "personal-connect",
      }),
    ).resolves.not.toHaveProperty("schemaVersion");
    expect(signedClaims.at(-1)).toMatchObject({
      authority: host.authority,
      route: { route: { generation: 9, kind: "connect" } },
      sub: ownerA,
      targetKind: "personal-connect",
      tokenUse: "opensteer-account-host-session",
    });

    // A phone is a separate application, and the surface it is signed for is
    // what a Host derives its credential delivery from.
    await expect(
      service.issueSessionGrant(ownerA, host.authority.deploymentId, {
        clientSurface: "native",
        expectedAuthority: host.authority,
        expectedRoute: route,
        targetKind: "personal-connect",
      }),
    ).resolves.not.toHaveProperty("schemaVersion");
    expect(signedClaims.at(-1)).toMatchObject({ clientSurface: "native" });
    expect(signedClaims.at(-1)).not.toHaveProperty("portalOrigin");

    const stale = signedRoute(host, 8);
    await expect(
      service.issueSessionGrant(ownerA, host.authority.deploymentId, {
        clientSurface: "desktop",
        expectedAuthority: host.authority,
        expectedRoute: stale,
        targetKind: "personal-connect",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await database
      .updateTable("deploymentConnect")
      .set({ accessRoute: null, generation: 10, observedAt: now, origin: null, state: "revoked" })
      .where("deploymentId", "=", host.authority.deploymentId)
      .executeTakeFirstOrThrow();
    await expect(
      service.issueSessionGrant(ownerA, host.authority.deploymentId, {
        clientSurface: "desktop",
        expectedAuthority: host.authority,
        expectedRoute: route,
        targetKind: "personal-connect",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    await database
      .updateTable("deploymentConnect")
      .set({
        accessRoute: route,
        generation: 9,
        observedAt: now,
        origin: route.document.route.origin,
        state: "offline",
      })
      .where("deploymentId", "=", host.authority.deploymentId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("deployments")
      .set({ activeHostInstanceId: createId("hostInstance") })
      .where("id", "=", host.authority.deploymentId)
      .executeTakeFirstOrThrow();
    await expect(
      service.issueSessionGrant(ownerA, host.authority.deploymentId, {
        clientSurface: "desktop",
        expectedAuthority: host.authority,
        expectedRoute: route,
        targetKind: "personal-connect",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("fences reserved credentials to exact activation and expires abandoned reservations", async () => {
    const host = hostAuthority();
    const challenge = await issueChallenge(service, ownerA, host);
    const completion = await service.completeLink(
      ownerA,
      signedLinkRequest(challenge, host.privateKey),
    );
    const otherHost = hostAuthority();
    // Another Account's challenge: this one already holds its only slot.
    const otherChallenge = await issueChallenge(service, ownerB, otherHost);
    const directory = new ControlPlaneStore(database, issuer, {
      portalOrigin: new URL("https://connect.personal.test.invalid"),
    });
    await expect(
      service.activateLink(`Bearer ${openCompletion(completion).hostCredential}`, {
        challengeId: otherChallenge.challengeId,
        linkGeneration: completion.linkGeneration,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      service.activateLink(`Bearer ${openCompletion(completion).hostCredential}`, {
        challengeId: challenge.challengeId,
        linkGeneration: AccountLinkGenerationSchema.parse("x".repeat(43)),
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      service.unlinkPersonalHost(`Bearer ${openCompletion(completion).hostCredential}`, {
        challengeId: challenge.challengeId,
        linkGeneration: AccountLinkGenerationSchema.parse("x".repeat(43)),
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    await database
      .updateTable("personalHostAccountLinkChallenges")
      .set({ resultExpiresAt: new Date(Date.now() - 1_000) })
      .where("challengeId", "=", challenge.challengeId)
      .executeTakeFirstOrThrow();
    await expect(service.purgeExpired(new Date())).resolves.toMatchObject({
      expired: 1,
      purged: 0,
    });
    await expect(
      database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.authority.deploymentId)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
    await expect(directory.listDeployments(ownerA)).resolves.toEqual([]);
    await expect(issueChallenge(service, ownerA, host)).resolves.not.toHaveProperty(
      "schemaVersion",
    );
  });
});

function hostAuthority(canonicalOrigin = "http://127.0.0.1:4310") {
  const keys = generateKeyPairSync("ed25519");
  const spki = keys.publicKey.export({ format: "der", type: "spki" });
  const authority = PersonalHostAccountAuthoritySchema.parse({
    canonicalOrigin,
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    hostKey: {
      algorithm: "Ed25519",
    },
    deploymentShape: {
      kind: "personal" as const,
    },
  });
  return { authority, privateKey: keys.privateKey, spki: spki.toString("base64url") };
}

function signedLinkRequest(
  challenge: IssuePersonalHostAccountLinkChallengeResponse,
  privateKey: KeyObject,
) {
  const issuedAt = new Date();
  let completionKeys = hostCompletionKeys.get(challenge.challengeId);
  if (!completionKeys) {
    completionKeys = {
      ...generateOAuthBrokerEphemeralKeyPair(),
      authority: challenge.authorityEnvelope.document,
    };
    hostCompletionKeys.set(challenge.challengeId, completionKeys);
  }
  const document = {
    account: challenge.account,
    authority: challenge.authorityEnvelope.document,
    challenge: {
      credentialSha256: hashCredential(challenge.challengeCredential),
      id: challenge.challengeId,
    },
    documentVersion: 3,
    completionPublicKey: completionKeys.publicKey,
    expiresAt: new Date(
      Math.min(new Date(challenge.expiresAt).getTime(), issuedAt.getTime() + 120_000),
    ).toISOString(),
    issuedAt: issuedAt.toISOString(),
    purpose: "opensteer-personal-host-account-link",
  } as const;
  const publicKey = generatePublicSpki(privateKey);
  return {
    challengeCredential: challenge.challengeCredential,
    proof: PersonalHostAccountLinkProofEnvelopeSchema.parse({
      document,
      publicKey: { algorithm: "Ed25519", spki: publicKey },
      signature: sign(
        null,
        personalHostAccountLinkProofSigningBytes(document),
        privateKey,
      ).toString("base64url"),
    }),
  };
}

function signedRoute(host: ReturnType<typeof hostAuthority>, generation: number) {
  const document = {
    authority: host.authority,
    documentVersion: 2,
    purpose: "opensteer-personal-access-route",
    route: {
      generation,
      kind: "connect",
      origin: "https://connect-personal.test.invalid",
    },
  } as const;
  return PersonalHostAccessRouteEnvelopeSchema.parse({
    document,
    publicKey: { algorithm: "Ed25519", spki: host.spki },
    schemaVersion: 1,
    signature: sign(null, personalHostAccessRouteSigningBytes(document), host.privateKey).toString(
      "base64url",
    ),
  });
}

function generatePublicSpki(privateKey: KeyObject): string {
  return createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64url");
}

function issueChallenge(
  service: PersonalRemoteAccountService,
  ownerAccountId: ControlPlaneAccountId,
  host: ReturnType<typeof hostAuthority>,
  operationId: PersonalHostAccountLinkOperationId = PersonalHostAccountLinkOperationIdSchema.parse(
    `plo_${crypto.randomUUID()}`,
  ),
) {
  return service.issueLinkChallenge(ownerAccountId, {
    authorityEnvelope: signedAuthorityEnvelope(host),
    name: "This Mac",
    operationId,
  });
}

function signedAuthorityEnvelope(host: ReturnType<typeof hostAuthority>) {
  return HostDiscoveryEnvelopeSchema.parse({
    document: host.authority,
    publicKey: { algorithm: "Ed25519", spki: host.spki },
    signature: sign(null, hostDiscoverySigningBytes(host.authority), host.privateKey).toString(
      "base64url",
    ),
  });
}

/** Occupies exactly `count` owned Deployment slots so a race meets the ceiling. */
async function fillOwnedQuota(
  database: ReturnType<typeof createControlPlaneDatabase>,
  ownerAccountId: ControlPlaneAccountId,
  count: number,
): Promise<void> {
  if (count === 0) return;
  const now = new Date();
  await database
    .insertInto("deployments")
    .values(
      Array.from({ length: count }, (_, index) => ({
        accountLink: null,
        activeHostInstanceId: createId("hostInstance"),
        authorityEnvelope: null,
        canonicalOrigin: `https://quota-${index}-${crypto.randomUUID()}.test.invalid`,
        createdAt: now,
        directoryGeneration: 1,
        hostKeyFingerprint: HostKeyFingerprintSchema.parse(
          `sha256:${createHash("sha256").update(`quota-${index}-${crypto.randomUUID()}`).digest("base64url")}`,
        ),
        reachability: "canonical" as const,
        id: createId("deployment"),
        lifecycle: "active" as const,
        name: `Quota ${index}`,
        oidcClientId: null,
        ownerAccountId,
        updatedAt: now,
      })),
    )
    .execute();
}

/** Drives the real issue -> complete -> activate path to one active Deployment. */
async function linkedPersonalHost(
  service: PersonalRemoteAccountService,
  ownerAccountId: ControlPlaneAccountId,
  host = hostAuthority(),
) {
  const authorityEnvelope = signedAuthorityEnvelope(host);
  const challenge = await issueChallenge(service, ownerAccountId, host);
  const completion = await service.completeLink(
    ownerAccountId,
    signedLinkRequest(challenge, host.privateKey),
  );
  await service.activateLink(`Bearer ${openCompletion(completion).hostCredential}`, {
    challengeId: challenge.challengeId,
    linkGeneration: completion.linkGeneration,
  });
  return {
    authorityEnvelope,
    challengeId: challenge.challengeId,
    host,
    hostCredential: openCompletion(completion).hostCredential,
    linkGeneration: completion.linkGeneration,
  };
}

function adoptionRequest(
  options: {
    readonly authority?: {
      readonly canonicalOrigin: string;
      readonly deploymentId: string;
      readonly hostInstanceId: string;
      readonly hostKeyFingerprint: string;
    };
  } = {},
) {
  return AdoptExistingDeploymentRequestSchema.parse({
    authority: options.authority ?? {
      canonicalOrigin: `https://adopted-${crypto.randomUUID()}.test.invalid`,
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      hostKeyFingerprint: `sha256:${createHash("sha256").update(crypto.randomUUID()).digest("base64url")}`,
    },
    reachability: "canonical",
    name: "Existing self-host",
    proof: {
      proofCredential: HostAccountAdoptionProofCredentialSchema.parse(
        `oap_${crypto.randomUUID().replaceAll("-", "").padEnd(43, "A")}`,
      ),
      proofId: HostAccountAdoptionProofIdSchema.parse(`hap_${crypto.randomUUID()}`),
    },
  });
}

/** One ready Cloudflare-backed Connect resource, as the provisioner commits it. */
function connectResource(deploymentId: DeploymentId, now: Date) {
  const suffix = deploymentId.slice("dep_".length);
  return {
    createdAt: now,
    credentialGeneration: 1,
    deploymentId,
    dnsRecordId: `dns-${suffix}`,
    hostname: `connect-${suffix}.test.invalid`,
    lastCompletedOperationId: null,
    lastCompletedOperationKind: null,
    localOrigin: "http://127.0.0.1:4310",
    operationExpiresAt: null,
    operationId: null,
    operationKind: null,
    provider: "cloudflare" as const,
    state: "ready" as const,
    tunnelId: `tunnel-${suffix}`,
    tunnelName: `opensteer-${suffix}`,
    updatedAt: now,
  };
}

function accountId(): ControlPlaneAccountId {
  return ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
}

function account(id: ControlPlaneAccountId, now: Date) {
  return {
    createdAt: now,
    displayName: `Account ${id}`,
    email: `${id}@example.test`,
    emailVerified: true,
    id,
    image: null,
    updatedAt: now,
  };
}

const hostCompletionKeys = new Map<
  string,
  ReturnType<typeof generateOAuthBrokerEphemeralKeyPair> & {
    authority: import("@opensteer/control-plane-protocol").PersonalHostAccessAuthority;
  }
>();
function openCompletion(
  completion: import("@opensteer/control-plane-protocol").CompletePersonalHostAccountLinkResponse,
) {
  const keys = hostCompletionKeys.get(completion.challengeId)!;
  return PersonalHostAccountLinkCompletionPayloadSchema.parse(
    openOAuthBrokerPayload(
      completion.sealedCompletion,
      keys.privateKey,
      personalHostAccountLinkCompletionContext(
        keys.authority,
        completion.challengeId,
        completion.linkGeneration,
      ),
    ),
  );
}
