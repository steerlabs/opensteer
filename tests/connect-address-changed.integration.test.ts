import Fastify from "fastify";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { connectHostname } from "../apps/control-plane/src/account/connect-lifecycle.js";
import {
  DesktopConnectCredentialStateSchema,
  type DesktopConnectCredentialState,
} from "../apps/desktop/src/secrets/connect-credential-store.js";
import { NativePersonalRemoteHostControl } from "../apps/desktop/src/supervisor/personal-host-control.js";
import { PersonalHostConnectOrchestrator } from "../apps/desktop/src/supervisor/personal-host-connect-orchestrator.js";
import { testPersonalHostRuntime } from "../apps/desktop/src/supervisor/personal-host-runtime-test-support.js";
import { PersonalRemoteAccessService } from "../apps/host/src/access/personal-remote-access-service.js";
import { installHostHttpBoundary } from "../apps/host/src/server/host-http-boundary.js";
import { ProvisionConnectRequestSchema } from "../packages/control-plane-protocol/src/index.js";
import { createId, type AuthenticatedSession } from "../packages/core/src/index.js";
import { createDatabase, OpensteerStore } from "../packages/database/src/index.js";
import { seedPersonalOwnerResources } from "../packages/database/src/personal-fixture.test-support.js";
import { cloneTestDatabase } from "../packages/database/src/test-database.test-support.js";
import { hostKeyFingerprint } from "../packages/deployment-authority/src/index.js";

/*
 * Failure mode: the Account's address domain moved, and its entry for this Home was made anew, so it
 * no longer names the old address. The Home refused each good answer, and the Mac app asked for a
 * new tunnel every minute, for ever, while Remote access stayed dead and nothing said why.
 */
it("takes this Home's own address on the Account's new domain, and no other Home's", async ({
  onTestFinished,
}) => {
  const clone = await cloneTestDatabase("host");
  onTestFinished(() => clone.drop());
  const database = createDatabase({
    applicationName: "connect-address-changed",
    connectionString: clone.url,
    maxConnections: 4,
  });
  onTestFinished(() => database.destroy());
  const server = Fastify();
  installHostHttpBoundary(server as never);
  server.post("/v1/personal-remote-access/executor/connect-provision", async (request) =>
    home.connectCredentialForExecutor(ProvisionConnectRequestSchema.parse(request.body), false),
  );
  const localOrigin = await server.listen({ host: "127.0.0.1", port: 0 });
  onTestFinished(() => server.close());

  const now = new Date();
  const later = new Date(now.getTime() + 3_600_000);
  const user = {
    id: createId("user"),
    displayName: "Owner",
    email: "owner@example.test",
    emailVerified: true,
    image: null,
    disabledAt: null,
  };
  await database.insertInto("users").values(user).execute();
  const deployment = await new OpensteerStore(database).ensureDeployment({
    canonicalOrigin: localOrigin,
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    deploymentShape: { kind: "personal" },
  });
  await seedPersonalOwnerResources(database, {
    deploymentId: deployment.id,
    userId: user.id,
    path: "/tmp/connect-address-changed",
  });
  const session: AuthenticatedSession = {
    id: createId("authSession"),
    createdAt: now.toISOString(),
    expiresAt: later.toISOString(),
    absoluteExpiresAt: later.toISOString(),
    user,
  };
  await database
    .insertInto("authSessions")
    .values({
      id: session.id,
      userId: user.id,
      token: randomUUID(),
      expiresAt: later,
      absoluteExpiresAt: later,
      ipAddress: null,
      userAgent: null,
      deviceLabel: "This Mac",
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .execute();
  await database
    .insertInto("personalRemoteAccountLink")
    .values({
      singletonKey: "opensteer-account",
      accountOperation: null,
      challengeId: `phc_${randomUUID()}`,
      grantId: `phg_${randomUUID()}`,
      issuer: "https://accounts.opensteer.test",
      hostCredential: `osc_${"a".repeat(43)}`,
      linkGeneration: "n".repeat(43),
      state: "active",
      subject: `acct_${randomUUID()}`,
      linkedAt: now,
      updatedAt: now,
    })
    .execute();
  const addressOf = (id: typeof deployment.id, domain: string) =>
    `https://${connectHostname(id, domain)}`;
  await database
    .updateTable("personalRemoteAccess")
    .set({ mode: "connect", routeOrigin: addressOf(deployment.id, "before.test"), generation: 3 })
    .execute();

  const authority = {
    canonicalOrigin: localOrigin,
    deploymentId: deployment.id,
    hostInstanceId: deployment.activeHostInstanceId,
    hostKey: { algorithm: "Ed25519" as const },
    deploymentShape: { kind: "personal" as const },
  };
  const runtime = testPersonalHostRuntime({
    discovery: authority,
    localOrigin,
    observedAt: now.toISOString(),
    ownership: "desktop-personal-host-supervisor",
    state: "ready",
    verification: "signed-loopback-discovery",
  });
  let answered = addressOf(createId("deployment"), "after.test");
  const account = vi.fn<typeof fetch>(async () =>
    Response.json({
      canonicalOrigin: localOrigin,
      connectorCredentialGeneration: 1,
      deploymentId: deployment.id,
      hostInstanceId: deployment.activeHostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(runtime.discoveryEnvelope.publicKey.spki),
      routeOrigin: answered,
      tunnelToken: "t".repeat(48),
    }),
  );
  const home = new PersonalRemoteAccessService({
    authority,
    database,
    fetch: account,
    grantVerifier: { issuer: "https://accounts.opensteer.test" } as never,
    identity: { announceSessionsEnded: () => undefined } as never,
    keys: generateKeyPairSync("ed25519"),
  });
  onTestFinished(() => home.administration.close());
  const address = async () => (await home.status()).route?.document.route.origin;

  const control = new NativePersonalRemoteHostControl({
    executorAuthorization: () => "Bearer supervisor",
    runtime: { current: async () => runtime },
  });
  let stored: DesktopConnectCredentialState = DesktopConnectCredentialStateSchema.parse({
    authority: runtime,
    credential: null,
    desiredState: "enabled",
    pendingOperation: { kind: "repair", operationId: `cop_${randomUUID()}` },
    schemaVersion: 2,
  });
  const connector = { state: "stopped" };
  const app = new PersonalHostConnectOrchestrator({
    controlPlane: {
      provision: (_id, request) => control.connectCredential(runtime, request, false),
      rotate: (_id, request) => control.connectCredential(runtime, request, true),
    },
    home: runtime,
    projection: { publish: async () => undefined },
    retryBackoffMs: [5],
    routes: {
      configureConnect: async (_home, routeOrigin) =>
        (await home.configure({ session }, { mode: "connect", routeOrigin, schemaVersion: 1 }))
          .route!,
      disableConnect: async () => undefined,
    },
    runtime: { current: async () => runtime },
    store: {
      load: async () => structuredClone(stored),
      replace: async (_id, _from, next) => {
        if (next) stored = next;
        return next;
      },
    },
    supervisor: {
      status: connector as never,
      rotateToken: async () => undefined,
      start: async () => void (connector.state = "healthy"),
      stop: async () => void (connector.state = "stopped"),
    },
    teardown: {} as never,
  });
  onTestFinished(async () => void (await app.shutdown()));

  // Another Home's address is refused as before, however often the app asks.
  await expect(app.repair()).rejects.toThrow(/address changed while reconnecting/u);
  await vi.waitFor(() => expect(account.mock.calls.length).toBeGreaterThan(3), { timeout: 10_000 });
  expect(await address()).toBe(addressOf(deployment.id, "before.test"));
  expect(stored.pendingOperation?.kind).toBe("repair");

  // Its own, on the new domain, ends the asking.
  answered = addressOf(deployment.id, "after.test");
  await vi.waitFor(() => expect(app.status.state).toBe("enabled"), { timeout: 10_000 });
  expect(await address()).toBe(answered);
  expect(stored).toMatchObject({ credential: { routeOrigin: answered }, pendingOperation: null });
  const asked = account.mock.calls.length;
  await app.reconcile();
  expect(account).toHaveBeenCalledTimes(asked);
});
