import { createHmac, randomBytes } from "node:crypto";
import {
  AccountDeploymentAbandonResponseSchema,
  ConnectOperationIdSchema,
  ControlPlaneAccountIdSchema,
  accountDeploymentAbandonPath,
  hostBackupCompletePath,
  hostBackupPartsPath,
  hostBackupsPath,
  hostLeasePath,
  hostTransfersPath,
  type ControlPlaneAccountId,
  type HostBackupCompleteRequest,
} from "@opensteer/control-plane-protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountOpensteerSlots } from "../account/account-deployment-capacity.js";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import {
  ControlPlaneAuthenticator,
  createControlPlaneAuth,
  freshAccountSessionMilliseconds,
} from "../auth/auth.js";
import { hashCredential } from "../auth/credentials.js";
import { resetManagedCloudTables } from "../cloud-computers/reset.test-support.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { createControlPlaneServer } from "../server/server.js";
import { MemoryBackupStorage } from "./backup-storage.js";
import { DeploymentBackupService } from "./backups.js";
import { LocalBackupKeyring } from "./keyring.js";
import { MainComputerLeaseStore } from "./lease.js";
import {
  bearer,
  endLease,
  insertMacDeployment,
  resetDatabase,
  testHost,
} from "./main-computer.test-support.js";
import { DeploymentTransferService, leaseTransfer, transferProtectedBackups } from "./transfers.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://account.abandon.test.invalid");
const portalOrigin = new URL("https://portal.abandon.test.invalid");
const authSecret = "test-auth-secret-for-deployment-abandon-32";

integration("abandoning a lost Opensteer with no completed backup", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 6,
  });
  let clock = new Date();
  const now = () => clock;
  const storage = new MemoryBackupStorage();
  const provider = new MemoryConnectProvider();
  const connectLifecycle = new ConnectLifecycleService(database, provider, {
    managedConnectDomain: "connect.abandon.test.invalid",
  });
  const backups = new DeploymentBackupService(database, {
    keyring: new LocalBackupKeyring(randomBytes(32).toString("base64url")),
    storage,
    prefix: "deployment-backups",
    now,
    protectedBackups: transferProtectedBackups,
  });
  const transfers = new DeploymentTransferService(database, {
    backups,
    operationKey: randomBytes(32).toString("base64url"),
    issuer: publicOrigin,
    now,
    settleConnectHandoff: (deploymentId) => connectLifecycle.settleHandoff(deploymentId),
  });
  const lease = new MainComputerLeaseStore(database, { now, openTransfer: leaseTransfer });
  const store = new ControlPlaneStore(database, publicOrigin, { portalOrigin });
  const auth = createControlPlaneAuth(database, {
    publicOrigin,
    authSecret,
    googleClientId: "google-client-id",
    googleClientSecret: "google-client-secret",
  });
  const kickBackupSweep = vi.fn();
  let app: Awaited<ReturnType<typeof createControlPlaneServer>>;
  let listener: URL;

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
    app = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      mainComputer: {
        lease,
        backups,
        transfers,
        kickBackupSweep,
      },
      portalOrigin,
      publicOrigin,
      store,
    });
    listener = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  });

  beforeEach(async () => {
    clock = new Date();
    storage.objects.clear();
    storage.uploads.clear();
    provider.calls.length = 0;
    kickBackupSweep.mockClear();
    // Other files share this database and leave Cloud Computers behind, with rows that point at them.
    await resetManagedCloudTables(database);
    await resetDatabase(database);
  });

  afterAll(async () => {
    await app?.close();
    await database.destroy();
  });

  async function http(input: {
    readonly method: string;
    readonly url: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly payload?: unknown;
  }) {
    const headers = new Headers(input.headers);
    if (input.payload !== undefined && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    const response = await fetch(new URL(input.url, listener), {
      method: input.method,
      headers,
      ...(input.payload === undefined ? {} : { body: JSON.stringify(input.payload) }),
    });
    const text = await response.text();
    return {
      statusCode: response.status,
      json: () => (text ? (JSON.parse(text) as unknown) : undefined),
    };
  }

  async function createSessionAccount(options: { readonly stale?: boolean } = {}) {
    const id = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    await database
      .insertInto("users")
      .values({
        id,
        displayName: "Abandon Tester",
        email: `${id}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: clock,
        updatedAt: clock,
      })
      .execute();
    const context = await auth.$context;
    const session = await context.internalAdapter.createSession(id);
    if (options.stale) {
      await database
        .updateTable("authSessions")
        .set({ createdAt: new Date(Date.now() - freshAccountSessionMilliseconds - 60_000) })
        .where("id", "=", session.id)
        .execute();
    }
    const signature = createHmac("sha256", authSecret).update(session.token).digest("base64");
    const headers = {
      cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`,
      origin: publicOrigin.origin,
      host: publicOrigin.host,
    };
    return { id, headers };
  }

  async function completeBackup(
    credential: string,
    host: ReturnType<typeof testHost>,
  ): Promise<string> {
    const archiveId = crypto.randomUUID();
    const begun = await http({
      method: "POST",
      url: hostBackupsPath,
      headers: { authorization: bearer(credential) },
      payload: {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        archiveId,
        quiesced: false,
      },
    });
    expect(begun.statusCode).toBe(200);
    const { backupId } = begun.json() as { backupId: string };
    const part = await http({
      method: "POST",
      url: hostBackupPartsPath(backupId),
      headers: { authorization: bearer(credential) },
      payload: { partNumber: 1 },
    });
    const bytes = randomBytes(48);
    const etag = storage.put((part.json() as { url: string }).url, bytes);
    const manifest: HostBackupCompleteRequest["manifest"] = {
      archiveId,
      createdAt: clock.toISOString(),
      quiesced: false,
      sourceEpoch: 1,
      hostVersion: "1.0.0",
      postgresMajor: 17,
      latestMigration: "0001_baseline",
    };
    const completed = await http({
      method: "POST",
      url: hostBackupCompletePath(backupId),
      headers: { authorization: bearer(credential) },
      payload: {
        parts: [{ partNumber: 1, etag }],
        sizeBytes: bytes.byteLength,
        manifest,
      },
    });
    expect(completed.statusCode).toBe(200);
    return backupId;
  }

  async function slots(accountId: ControlPlaneAccountId) {
    return database.transaction().execute((tx) => accountOpensteerSlots(tx, accountId));
  }

  it("requires authentication, a fresh sign-in, and ownership", async () => {
    const owner = await createSessionAccount();
    const stranger = await createSessionAccount();
    const staleOwner = await createSessionAccount({ stale: true });
    const { host } = await insertMacDeployment(database, owner.id);
    const staleDeployment = await insertMacDeployment(database, staleOwner.id);
    await endLease(database, host.deploymentId, clock);
    await endLease(database, staleDeployment.host.deploymentId, clock);

    // Unauthenticated.
    expect(
      (
        await http({
          method: "POST",
          url: accountDeploymentAbandonPath(host.deploymentId),
          headers: { origin: publicOrigin.origin, host: publicOrigin.host },
        })
      ).statusCode,
    ).toBe(401);

    // Non-owner reads as not_found (same as nonexistent).
    const otherRes = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(host.deploymentId),
      headers: stranger.headers,
    });
    expect(otherRes.statusCode).toBe(404);
    expect(otherRes.json()).toMatchObject({ error: { code: "not_found" } });

    const missingRes = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(testHost().deploymentId),
      headers: owner.headers,
    });
    expect(missingRes.statusCode).toBe(404);
    expect(missingRes.json()).toMatchObject({ error: { code: "not_found" } });

    // Stale sign-in is refused just like restore.
    const staleRes = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(staleDeployment.host.deploymentId),
      headers: staleOwner.headers,
    });
    expect(staleRes.statusCode).toBe(401);
  });

  it("answers lease-active while the lease runs and refuses when a transfer is open or a completed backup exists", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);

    // Lease active -> 200 { status: "lease-active", leaseEndsAt }.
    const activeRes = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(host.deploymentId),
      headers: owner.headers,
    });
    expect(activeRes.statusCode).toBe(200);
    expect(AccountDeploymentAbandonResponseSchema.parse(activeRes.json())).toEqual({
      status: "lease-active",
      leaseEndsAt: expect.any(String),
    });

    // Open change transfer -> 409 main-computer-transfer-open (even after lease lapses).
    const begun = await http({
      method: "POST",
      url: hostTransfersPath,
      headers: { authorization: bearer(credential) },
      payload: {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        target: { kind: "device", deviceId: "dev_other", name: "Other Mac" },
      },
    });
    expect(begun.statusCode).toBe(200);
    const { transferId } = begun.json() as { transferId: string };
    await endLease(database, host.deploymentId, clock);

    const openChangeRes = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(host.deploymentId),
      headers: owner.headers,
    });
    expect(openChangeRes.statusCode).toBe(409);
    expect(openChangeRes.json()).toMatchObject({
      error: { code: "conflict", reason: "main-computer-transfer-open" },
    });

    // Cancel the change, complete a backup, then check completed backup refusal and open restore refusal.
    await transfers.cancelByOwner(owner.id, transferId);
    await completeBackup(credential, host);

    const hasBackupRes = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(host.deploymentId),
      headers: owner.headers,
    });
    expect(hasBackupRes.statusCode).toBe(409);
    expect(hasBackupRes.json()).toMatchObject({ error: { code: "conflict" } });

    // Open a restore -> 409 main-computer-restore-open.
    const openedRestore = await transfers.restore(owner.id, host.deploymentId);
    expect(openedRestore.status).toBe("opened");
    const openRestoreRes = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(host.deploymentId),
      headers: owner.headers,
    });
    expect(openRestoreRes.statusCode).toBe(409);
    expect(openRestoreRes.json()).toMatchObject({
      error: { code: "conflict", reason: "main-computer-restore-open" },
    });

    // Deployment is still intact.
    expect(await store.listDeployments(owner.id)).toHaveLength(1);
    expect(kickBackupSweep).not.toHaveBeenCalled();
  });

  it("never abandons or restores a self-hosted Home, which keeps no lease", async () => {
    const owner = await createSessionAccount();
    // Linked, never renewed: a Home on the owner's own server keeps no lease.
    const { host } = await insertMacDeployment(database, owner.id, undefined, { renewed: false });
    clock = new Date(clock.getTime() + 2 * 60 * 60 * 1_000);
    const refused = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(host.deploymentId),
      headers: owner.headers,
    });
    expect(refused.statusCode).toBe(409);
    await expect(transfers.restore(owner.id, host.deploymentId)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await store.listDeployments(owner.id)).toHaveLength(1);
  });

  it("decides in one locked step: a Mac that renews after the decision is refused, and Connect goes only then", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const authority = await store.authenticateHostCredential(bearer(credential));
    await connectLifecycle.provision(authority, host.deploymentId, {
      hostInstanceId: host.hostInstanceId,
      localOrigin: "http://127.0.0.1:4310",
      operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
    });
    await endLease(database, host.deploymentId, clock);
    const renewal = {
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      epoch: 1,
      mainComputer: { kind: "mac" as const, name: "Lost Mac" },
    };
    // The Mac comes back while Abandon cleans up Connect: once decided, it can no longer renew.
    let renewed: unknown;
    const racing = {
      settleHandoff: async (deploymentId: typeof host.deploymentId) => {
        renewed = await lease.renew(bearer(credential), renewal).catch((error: unknown) => error);
        await connectLifecycle.settleHandoff(deploymentId);
      },
    };
    await expect(transfers.abandon(owner.id, host.deploymentId, racing)).resolves.toEqual({
      status: "abandoned",
    });
    expect(renewed).toMatchObject({ code: "unauthorized" });
    expect(provider.calls).toContainEqual({ call: "delete", deploymentId: host.deploymentId });
    expect(await store.listDeployments(owner.id)).toEqual([]);
  });

  it("revokes nothing when a renewal reached the Account first", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const authority = await store.authenticateHostCredential(bearer(credential));
    await connectLifecycle.provision(authority, host.deploymentId, {
      hostInstanceId: host.hostInstanceId,
      localOrigin: "http://127.0.0.1:4310",
      operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
    });
    await endLease(database, host.deploymentId, clock);
    await lease.renew(bearer(credential), {
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      epoch: 1,
      mainComputer: { kind: "mac", name: "Back again" },
    });
    await expect(transfers.abandon(owner.id, host.deploymentId, connectLifecycle)).resolves.toEqual(
      { status: "lease-active", leaseEndsAt: expect.any(String) },
    );
    expect(provider.calls).not.toContainEqual({ call: "delete", deploymentId: host.deploymentId });
    await expect(store.authenticateHostCredential(bearer(credential))).resolves.toBeDefined();
  });

  it("removes the Opensteer, revokes Connect, clears adoption pointers, frees the slot, and rejects the returning old Host with 401", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const authority = await store.authenticateHostCredential(bearer(credential));

    // Provision a Connect resource on the Deployment.
    const provisioned = await connectLifecycle.provision(authority, host.deploymentId, {
      hostInstanceId: host.hostInstanceId,
      localOrigin: "http://127.0.0.1:4310",
      operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
    });
    expect(provisioned.tunnelToken).toBeTruthy();
    expect(provider.calls).toContainEqual({ call: "ensure", deploymentId: host.deploymentId });

    // Add an activated personal link challenge, a former instance row, and an incomplete uploading backup.
    await database
      .insertInto("personalHostAccountLinkChallenges")
      .values({
        challengeId: `phc_${crypto.randomUUID()}` as never,
        ownerAccountId: owner.id,
        credentialHash: hashCredential("challenge-token"),
        name: "Lost Mac",
        authority: host.envelope.document,
        reservedDeploymentId: host.deploymentId,
        reservedHostInstanceId: host.hostInstanceId,
        reservedHostKeyFingerprint: host.fingerprint as never,
        proofFingerprint: "p".repeat(43),
        state: "activated",
        challengeExpiresAt: clock,
        resultExpiresAt: clock,
        activatedAt: clock,
        hostCredentialHash: hashCredential(credential),
        linkGeneration: "g".repeat(43),
        operationId: `plo_${crypto.randomUUID()}` as never,
      })
      .execute();
    await database
      .insertInto("deploymentFormerInstances")
      .values({
        deploymentId: host.deploymentId,
        epoch: 1,
        hostInstanceId: testHost(host.deploymentId).hostInstanceId,
        credentialHash: hashCredential(`osc_${randomBytes(32).toString("base64url")}`),
        supersededAt: clock,
      })
      .execute();
    expect(
      (
        await http({
          method: "POST",
          url: hostBackupsPath,
          headers: { authorization: bearer(credential) },
          payload: {
            deploymentId: host.deploymentId,
            hostInstanceId: host.hostInstanceId,
            epoch: 1,
            archiveId: crypto.randomUUID(),
            quiesced: false,
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(storage.uploads.size).toBe(1);

    // Add a Cloud Computer and checkout both pointing at this Deployment via adopt_deployment_id.
    const requestId = crypto.randomUUID();
    const computerId = `cc_${crypto.randomUUID()}`;
    await database
      .insertInto("cloudComputers")
      .values({
        id: computerId as never,
        accountId: owner.id,
        adoptDeploymentId: host.deploymentId,
        generation: 1,
        state: "active",
        hostname: `${computerId.replace("_", "-")}.abandon.test.invalid`,
        region: "us-central1-a",
        serverType: "e2-small",
        release: JSON.stringify({ version: "1.0.0", images: {} }),
        readinessStartedAt: clock,
        phase: "booting",
        stripeCheckoutId: `cs_${crypto.randomUUID()}`,
        stripeCustomerId: `cus_${crypto.randomUUID()}`,
        stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
        stripePriceId: "price_test",
        billingCurrency: "usd",
        billingStatus: "active",
        deletionRequestedAt: clock,
        tombstonedAt: clock,
        createdAt: clock,
        updatedAt: clock,
      })
      .execute();
    await database
      .insertInto("cloudComputerCheckouts")
      .values({
        accountId: owner.id,
        requestId,
        stripePriceId: "price_test",
        currency: "usd",
        status: "expired",
        stripeSessionId: null,
        url: null,
        createdAt: clock,
        lastStripeAttemptAt: clock,
        targetComputerId: null,
        adoptDeploymentId: host.deploymentId,
        expiresAt: clock,
        returnUrl: null,
      })
      .execute();

    // Lapse the lease and abandon.
    await endLease(database, host.deploymentId, clock);
    const abandoned = await http({
      method: "POST",
      url: accountDeploymentAbandonPath(host.deploymentId),
      headers: owner.headers,
    });
    expect(abandoned.statusCode).toBe(200);
    expect(AccountDeploymentAbandonResponseSchema.parse(abandoned.json())).toEqual({
      status: "abandoned",
    });
    expect(kickBackupSweep).toHaveBeenCalledTimes(1);

    // Deployment and all its rows are gone; Connect tunnel was revoked; challenge is unlinked;
    // adoption pointer was cleared; uploading backup is purged by sweep.
    expect(await store.listDeployments(owner.id)).toEqual([]);
    expect(provider.calls).toContainEqual({ call: "delete", deploymentId: host.deploymentId });
    expect(
      await database
        .selectFrom("deploymentConnectResources")
        .select("deploymentId")
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom("cloudComputers")
        .select("adoptDeploymentId")
        .where("id", "=", computerId as never)
        .executeTakeFirst(),
    ).toEqual({ adoptDeploymentId: null });
    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom("deploymentFormerInstances")
        .select("epoch")
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom("personalHostAccountLinkChallenges")
        .select("state")
        .where("reservedDeploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([{ state: "unlinked" }]);
    expect(
      await database
        .selectFrom("cloudComputerCheckouts")
        .select("adoptDeploymentId")
        .where("requestId", "=", requestId)
        .executeTakeFirst(),
    ).toEqual({ adoptDeploymentId: null });

    await backups.sweep();
    expect(storage.uploads.size).toBe(0);

    // The account's slot is free again and a new Opensteer can be set up.
    expect(await slots(owner.id)).toBe(0);
    const replacement = await insertMacDeployment(database, owner.id);
    expect(await store.listDeployments(owner.id)).toEqual([
      expect.objectContaining({ id: replacement.host.deploymentId }),
    ]);

    // If the old computer ever returns, /v1/host/lease answers 401 unauthorized.
    const returning = await http({
      method: "POST",
      url: hostLeasePath,
      headers: { authorization: bearer(credential) },
      payload: {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        mainComputer: { kind: "mac", name: "Lost Mac" },
      },
    });
    expect(returning.statusCode).toBe(401);
  });
});
