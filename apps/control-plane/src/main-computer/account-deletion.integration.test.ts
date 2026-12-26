import { createHmac, randomBytes } from "node:crypto";
import {
  AccountDeletionViewSchema,
  ControlPlaneAccountIdSchema,
  accountDeletionPath,
  accountTransferClaimPath,
  hostLeasePath,
  hostTransferArchivePath,
  hostTransferCompletePath,
  hostTransfersPath,
} from "@opensteer/control-plane-protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { ControlPlaneAuthenticator, createControlPlaneAuth } from "../auth/auth.js";
import { hashCredential } from "../auth/credentials.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { createControlPlaneServer } from "../server/server.js";
import { MainComputerLeaseStore } from "./lease.js";
import {
  bearer,
  completionRequest,
  endLease,
  insertMacDeployment,
  publishConnectRoute,
  resetDatabase,
  sourceArchive,
  testHost,
} from "./main-computer.test-support.js";
import { DeploymentTransferService, leaseTransfer } from "./transfers.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://account.deletion.test.invalid");
const portalOrigin = new URL("https://portal.deletion.test.invalid");
const authSecret = "test-auth-secret-for-account-deletion-32";

integration("account deletion with main computer transfers", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 6,
  });
  let clock = new Date();
  const now = () => clock;
  const provider = new MemoryConnectProvider();
  const connectLifecycle = new ConnectLifecycleService(database, provider, {
    managedConnectDomain: "connect.deletion.test.invalid",
  });
  const transfers = new DeploymentTransferService(database, {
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
        transfers,
      },
      portalOrigin,
      publicOrigin,
      store,
    });
    listener = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  });

  beforeEach(async () => {
    clock = new Date();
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

    await endLease(database, host.deploymentId, clock);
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

  it("deletes open transfers, their sealed keys and former instances on account deletion, leaving nothing usable", async () => {
    const account = await createSessionAccount();
    const bystander = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, account.id);
    const other = await insertMacDeployment(database, bystander.id);
    const target = { kind: "device", deviceId: "dev_mac_2", name: "Second Mac" } as const;

    // Each source sealed and wrote its archive for a move, and said so.
    async function readyMove(source: { host: typeof host; credential: string }) {
      await publishConnectRoute(database, source.host.deploymentId);
      const begun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(source.credential) },
        payload: {
          deploymentId: source.host.deploymentId,
          hostInstanceId: source.host.hostInstanceId,
          epoch: 1,
          target,
          archive: "source",
        },
      });
      expect(begun.statusCode).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      const attached = await http({
        method: "POST",
        url: hostTransferArchivePath(transferId),
        headers: { authorization: bearer(source.credential) },
        payload: sourceArchive(),
      });
      expect(attached.statusCode).toBe(200);
      expect(attached.json()).toEqual({ transferId, state: "ready" });
      return transferId;
    }
    // The bystander's move must survive our account's deletion.
    const bystanderTransferId = await readyMove(other);

    // Our account has a ready move and a former instance row.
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
    const transferId = await readyMove({ host, credential });

    // Claim the transfer before deletion so we hold its key, download token and completion token.
    const claimResp = await http({
      method: "POST",
      url: accountTransferClaimPath(transferId),
      headers: account.headers,
      payload: {
        claimantKey: randomBytes(32).toString("base64url"),
        deviceId: "dev_mac_2",
        archive: "source",
      },
    });
    expect(claimResp.statusCode).toBe(200);
    const claim = claimResp.json() as Parameters<typeof completionRequest>[0];

    // Delete the account.
    const deleted = await http({
      method: "DELETE",
      url: "/v1/account",
      headers: account.headers,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true });

    // Every row for this account's Deployment, its open transfer (with the sealed key and token)
    // and former instances is gone.
    expect(
      await database
        .selectFrom("deployments")
        .select("id")
        .where("id", "=", host.deploymentId)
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

    // The bystander's move is untouched.
    expect(
      await database
        .selectFrom("deploymentTransfers")
        .select(["state", "sealedArchive"])
        .where("id", "=", bystanderTransferId)
        .executeTakeFirst(),
    ).toEqual({ state: "ready", sealedArchive: expect.stringMatching(/^hts1\./u) });
  });
});
