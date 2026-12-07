import { createHmac, randomBytes } from "node:crypto";
import {
  AccountDeletionViewSchema,
  ControlPlaneAccountIdSchema,
  accountDeletionPath,
  accountTransferClaimPath,
  hostBackupCompletePath,
  hostBackupPartsPath,
  hostBackupsPath,
  hostLeasePath,
  hostTransferArchivePath,
  hostTransferCompletePath,
  hostTransfersPath,
  type HostBackupCompleteRequest,
} from "@opensteer/control-plane-protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { ControlPlaneAuthenticator, createControlPlaneAuth } from "../auth/auth.js";
import { hashCredential } from "../auth/credentials.js";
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
  completionRequest,
  endLease,
  insertMacDeployment,
  resetDatabase,
  testHost,
} from "./main-computer.test-support.js";
import { DeploymentTransferService, leaseTransfer, transferProtectedBackups } from "./transfers.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://account.deletion.test.invalid");
const portalOrigin = new URL("https://portal.deletion.test.invalid");
const authSecret = "test-auth-secret-for-account-deletion-32";

integration("account deletion with main computer backups and transfers", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 6,
  });
  let clock = new Date();
  const now = () => clock;
  const storage = new MemoryBackupStorage();
  const provider = new MemoryConnectProvider();
  const connectLifecycle = new ConnectLifecycleService(database, provider, {
    managedConnectDomain: "connect.deletion.test.invalid",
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
    kickBackupSweep.mockClear();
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

  async function createSessionAccount() {
    const id = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    await database
      .insertInto("users")
      .values({
        id,
        displayName: "Deletion Tester",
        email: `${id}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: clock,
        updatedAt: clock,
      })
      .execute();
    const context = await auth.$context;
    const session = await context.internalAdapter.createSession(id);
    const signature = createHmac("sha256", authSecret).update(session.token).digest("base64");
    const headers = {
      cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`,
      origin: publicOrigin.origin,
      host: publicOrigin.host,
    };
    return { id, headers };
  }

  it("reports whether a main computer is still current before deletion", async () => {
    const account = await createSessionAccount();
    const empty = await http({
      method: "GET",
      url: accountDeletionPath,
      headers: account.headers,
    });
    expect(empty.statusCode).toBe(200);
    expect(AccountDeletionViewSchema.parse(empty.json())).toEqual({
      mainComputerCurrent: false,
      mainComputer: null,
      leaseEndsAt: null,
    });

    const { host, credential } = await insertMacDeployment(database, account.id);
    const renewed = await http({
      method: "POST",
      url: hostLeasePath,
      headers: { authorization: bearer(credential) },
      payload: {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
      },
    });
    expect(renewed.statusCode).toBe(200);

    const active = await http({
      method: "GET",
      url: accountDeletionPath,
      headers: account.headers,
    });
    expect(active.statusCode).toBe(200);
    expect(AccountDeletionViewSchema.parse(active.json())).toMatchObject({
      mainComputerCurrent: true,
      mainComputer: {
        kind: "mac",
        name: "Tim's MacBook Pro",
        lastSeenAt: clock.toISOString(),
      },
      leaseEndsAt: expect.any(String),
    });

    await endLease(database, host.deploymentId);
    const expired = await http({
      method: "GET",
      url: accountDeletionPath,
      headers: account.headers,
    });
    expect(expired.statusCode).toBe(200);
    expect(AccountDeletionViewSchema.parse(expired.json())).toEqual({
      mainComputerCurrent: false,
      mainComputer: {
        kind: "mac",
        name: "Tim's MacBook Pro",
        lastSeenAt: clock.toISOString(),
        signedOut: false,
      },
      leaseEndsAt: null,
    });
  });

  it("deletes backups, open transfers, former instances and stored bytes on account deletion, leaving nothing readable", async () => {
    const account = await createSessionAccount();
    const bystander = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, account.id);
    const other = await insertMacDeployment(database, bystander.id);

    // Bystander writes a backup that must survive our account's deletion.
    const bystanderArchive = crypto.randomUUID();
    const bystanderStart = await backups.begin(bearer(other.credential), {
      deploymentId: other.host.deploymentId,
      hostInstanceId: other.host.hostInstanceId,
      epoch: 1,
      archiveId: bystanderArchive,
      quiesced: false,
    });
    const bystanderPart = await backups.signPart(
      bearer(other.credential),
      bystanderStart.backupId,
      {
        partNumber: 1,
      },
    );
    const bystanderBytes = randomBytes(32);
    await backups.complete(bearer(other.credential), bystanderStart.backupId, {
      parts: [{ partNumber: 1, etag: storage.put(bystanderPart.url, bystanderBytes) }],
      sizeBytes: bystanderBytes.byteLength,
      manifest: {
        archiveId: bystanderArchive,
        createdAt: clock.toISOString(),
        quiesced: false,
        sourceEpoch: 1,
        hostVersion: "1.0.0",
        postgresMajor: 17,
        latestMigration: "0001_baseline",
      },
    });

    // Our account has a completed backup (attached to a claimed transfer), an uploading backup,
    // and a former instance row.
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
    const begunTransfer = await http({
      method: "POST",
      url: hostTransfersPath,
      headers: { authorization: bearer(credential) },
      payload: {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        target: { kind: "device", deviceId: "dev_mac_2", name: "Second Mac" },
      },
    });
    expect(begunTransfer.statusCode).toBe(200);
    const { transferId } = begunTransfer.json() as { transferId: string };
    clock = new Date(clock.getTime() + 1_000);

    const archiveId = crypto.randomUUID();
    const backupStart = await http({
      method: "POST",
      url: hostBackupsPath,
      headers: { authorization: bearer(credential) },
      payload: {
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        archiveId,
        quiesced: true,
      },
    });
    const { backupId } = backupStart.json() as { backupId: string };
    const partResp = await http({
      method: "POST",
      url: hostBackupPartsPath(backupId),
      headers: { authorization: bearer(credential) },
      payload: { partNumber: 1 },
    });
    const archiveBytes = randomBytes(64);
    const etag = storage.put((partResp.json() as { url: string }).url, archiveBytes);
    const manifest: HostBackupCompleteRequest["manifest"] = {
      archiveId,
      createdAt: clock.toISOString(),
      quiesced: true,
      sourceEpoch: 1,
      hostVersion: "1.0.0",
      postgresMajor: 17,
      latestMigration: "0001_baseline",
    };
    expect(
      (
        await http({
          method: "POST",
          url: hostBackupCompletePath(backupId),
          headers: { authorization: bearer(credential) },
          payload: {
            parts: [{ partNumber: 1, etag }],
            sizeBytes: archiveBytes.byteLength,
            manifest,
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await http({
          method: "POST",
          url: hostTransferArchivePath(transferId),
          headers: { authorization: bearer(credential) },
          payload: { backupId },
        })
      ).statusCode,
    ).toBe(200);

    // Also start an in-progress upload.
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

    // Claim the transfer before deletion so we hold a live signed download URL and completion token.
    const claimResp = await http({
      method: "POST",
      url: accountTransferClaimPath(transferId),
      headers: account.headers,
      payload: {
        claimantKey: randomBytes(32).toString("base64url"),
        deviceId: "dev_mac_2",
      },
    });
    expect(claimResp.statusCode).toBe(200);
    const claim = claimResp.json() as Parameters<typeof completionRequest>[0];
    expect(storage.get(claim.archive.url)).toEqual(archiveBytes);

    // Delete the account.
    const deleted = await http({
      method: "DELETE",
      url: "/v1/account",
      headers: account.headers,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true });
    expect(kickBackupSweep).toHaveBeenCalledTimes(1);

    // Every row for this account's Deployment, backups, open transfer and former instances is gone.
    expect(
      await database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom("deploymentBackups")
        .selectAll()
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom("deploymentTransfers")
        .selectAll()
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);
    expect(
      await database
        .selectFrom("deploymentFormerInstances")
        .selectAll()
        .where("deploymentId", "=", host.deploymentId)
        .execute(),
    ).toEqual([]);

    // Neither the former Host nor the claimed completion token can act any more.
    expect(
      (
        await http({
          method: "POST",
          url: hostLeasePath,
          headers: { authorization: bearer(credential) },
          payload: {
            deploymentId: host.deploymentId,
            hostInstanceId: host.hostInstanceId,
            epoch: 1,
            mainComputer: { kind: "mac", name: "Mac" },
          },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await http({
          method: "POST",
          url: hostTransferCompletePath(transferId),
          payload: completionRequest(claim, testHost(host.deploymentId), { issuedAt: clock }),
        })
      ).statusCode,
    ).toBe(404);

    // Sweep erases the deleted account's objects and aborts its uploading backup, leaving nothing readable.
    await backups.sweep();
    expect(storage.get(claim.archive.url)).toBeUndefined();
    expect(storage.uploads.size).toBe(0);
    expect(await database.selectFrom("deploymentBackupPurges").selectAll().execute()).toEqual([]);

    // Bystander's backup is untouched.
    expect(storage.objects.size).toBe(1);
    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("id", "=", bystanderStart.backupId)
        .executeTakeFirst(),
    ).toEqual({ id: bystanderStart.backupId });
  });
});
