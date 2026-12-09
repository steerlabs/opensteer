import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectLifecycleService } from "../apps/control-plane/src/account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../apps/control-plane/src/account/memory-connect-provider.test-support.js";
import {
  ControlPlaneAuthenticator,
  createControlPlaneAuth,
} from "../apps/control-plane/src/auth/auth.js";
import {
  createHostCredential,
  hashCredential,
} from "../apps/control-plane/src/auth/credentials.js";
import { loadCloudComputerConfig } from "../apps/control-plane/src/cloud-computers/config.js";
import { browserPoolRelease } from "../apps/control-plane/src/cloud-computers/pool-release.test-support.js";
import { CloudComputerSecretCipher } from "../apps/control-plane/src/cloud-computers/secret-cipher.js";
import { CloudComputerStore } from "../apps/control-plane/src/cloud-computers/store.js";
import type { StripeBilling } from "../apps/control-plane/src/cloud-computers/stripe.js";
import { createControlPlaneDatabase } from "../apps/control-plane/src/database/database.js";
import { migrateControlPlaneToLatest } from "../apps/control-plane/src/database/migrations.js";
import { ControlPlaneStore } from "../apps/control-plane/src/database/store.js";
import { MemoryBackupStorage } from "../apps/control-plane/src/main-computer/backup-storage.js";
import { DeploymentBackupService } from "../apps/control-plane/src/main-computer/backups.js";
import { cloudComputerTransfers } from "../apps/control-plane/src/main-computer/cloud-computer-transfers.js";
import { LocalBackupKeyring } from "../apps/control-plane/src/main-computer/keyring.js";
import {
  MainComputerLeaseStore,
  hostLeaseAccountMilliseconds,
} from "../apps/control-plane/src/main-computer/lease.js";
import {
  bearer,
  insertMacDeployment,
  resetDatabase,
} from "../apps/control-plane/src/main-computer/main-computer.test-support.js";
import {
  DeploymentTransferService,
  leaseTransfer,
  transferProtectedBackups,
} from "../apps/control-plane/src/main-computer/transfers.js";
import { createControlPlaneServer } from "../apps/control-plane/src/server/server.js";
import {
  signHostDiscovery,
  signMainComputerTransferProof,
} from "../apps/host/src/identity/host-keys.js";
import { BackupScheduler, writeBackup } from "../apps/host/src/main-computer/backups.js";
import { MainComputerLeaseKeeper } from "../apps/host/src/main-computer/lease-keeper.js";
import { MainComputerAccountClient } from "../apps/host/src/main-computer/main-computer-account-client.js";
import { MainComputerChange } from "../apps/host/src/main-computer/main-computer-change.js";
import {
  ManualLeaseClock,
  MemoryMainComputerState,
} from "../apps/host/src/main-computer/main-computer.test-support.js";
import { MainComputerSeal } from "../apps/host/src/main-computer/seal.js";
import {
  AccountDeploymentAbandonResponseSchema,
  AccountDeploymentRestoreResponseSchema,
  CloudComputerIdSchema,
  CloudComputerTransferClaimResponseSchema,
  ControlPlaneAccountIdSchema,
  TransferCancelResponseSchema,
  TransferClaimSchema,
  accountDeploymentAbandonPath,
  accountDeploymentRestorePath,
  accountTransferClaimPath,
  accountTransferPath,
  cloudComputerTransferClaimPath,
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
  type TransferClaim,
  type TransferView,
} from "../packages/control-plane-protocol/src/index.js";
import {
  createId,
  type DeploymentId,
  type DeviceId,
  type HostInstanceId,
} from "../packages/core/src/index.js";
import { mainComputerStanding } from "../packages/database/src/index.js";
import { openArchive, type ArchiveManifest } from "../packages/deployment-archive/src/index.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = databaseUrl ? describe : describe.skip;

const publicOrigin = new URL("https://account.main-computer-wire.test.invalid");
const portalOrigin = new URL("https://portal.main-computer-wire.test.invalid");
const authSecret = "main-computer-wire-test-auth-secret-32";
const cloudCipherKey = Buffer.alloc(32, 7).toString("base64url");
const digest = "a".repeat(64);

const cloudServices = [
  "host",
  "runner",
  "browser-runtime",
  "browser-egress",
  "channel-runtime",
  "gateway",
];
const cloudConfig = loadCloudComputerConfig({
  OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL: "provisioner@wire.iam.gserviceaccount.com",
  OPENSTEER_CLOUD_COMPUTER_DOMAIN: "home.wire.test.invalid",
  OPENSTEER_CLOUD_COMPUTER_REGION: "us-central1-a",
  OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE: "e2-standard-4",
  OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON: JSON.stringify({
    version: "1.2.3",
    installerUrl: "https://releases.wire.test.invalid/install.sh",
    installerSha256: digest,
    images: Object.fromEntries(
      cloudServices.map((service) => [service, `wire.test/${service}@sha256:${digest}`]),
    ),
  }),
  OPENSTEER_CLOUD_COMPUTER_RELEASE_MANIFEST_URL: "https://releases.wire.test.invalid/manifest.json",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY: "sk_test_abcdefghijklmno",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_WEBHOOK_SECRET: "whsec_wiretest1234",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: "price_wiretest1",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_PORTAL_CONFIGURATION_ID: "bpc_wire_test",
  OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Cloud Computer",
  OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
  OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2000",
  OPENSTEER_CLOUD_COMPUTER_POOL_SLOTS_PER_HOST: "4",
  OPENSTEER_CLOUD_COMPUTER_POOL_RELEASE_JSON: JSON.stringify(browserPoolRelease(digest)),
})!;

const unusedStripe: StripeBilling = {
  validateOffer: async () => undefined,
  validatePortal: async () => undefined,
  checkout: async () => {
    throw new Error("Stripe checkout is unused in wire test");
  },
  findCheckout: async () => undefined,
  expireCheckout: async () => {
    throw new Error("Stripe expireCheckout is unused in wire test");
  },
  subscription: async () => {
    throw new Error("Stripe subscription is unused in wire test");
  },
  cancel: async () => undefined,
  refundCheckout: async () => false,
  deleteIdleCustomer: async () => undefined,
  portal: async () => {
    throw new Error("Stripe portal is unused in wire test");
  },
};

/**
 * Drives the real Account Fastify server and PostgreSQL database with the Host's real
 * `MainComputerAccountClient`, `MainComputerLeaseKeeper`, `writeBackup`, `MainComputerChange`,
 * `signHostDiscovery`, and `signMainComputerTransferProof`, proving both sides agree on every
 * wire shape.
 */
integration("main computer wire agreement: real Host client against real Account", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 6,
  });
  let clock = new ManualLeaseClock(Date.now());
  const now = () => new Date(clock.wall());
  const storage = new MemoryBackupStorage();
  const provider = new MemoryConnectProvider();
  const cipher = new CloudComputerSecretCipher(cloudCipherKey);
  const connectLifecycle = new ConnectLifecycleService(database, provider, {
    managedConnectDomain: "connect.wire.test.invalid",
  });
  const backups = new DeploymentBackupService(database, {
    keyring: new LocalBackupKeyring(randomBytes(32).toString("base64url")),
    storage,
    prefix: "deployment-backups",
    now,
    protectedBackups: transferProtectedBackups,
  });
  const afterFlip = vi.fn();
  const transfers = new DeploymentTransferService(database, {
    backups,
    operationKey: randomBytes(32).toString("base64url"),
    issuer: publicOrigin,
    now,
    cloudComputers: cloudComputerTransfers(afterFlip, cipher),
    settleConnectHandoff: (deploymentId) => connectLifecycle.settleHandoff(deploymentId),
  });
  const lease = new MainComputerLeaseStore(database, { now, openTransfer: leaseTransfer });
  const store = new ControlPlaneStore(database, publicOrigin, { portalOrigin });
  const cloudComputers = new CloudComputerStore(database, {
    config: cloudConfig,
    accountOrigin: publicOrigin,
    portalOrigin,
    cipher,
    stripe: unusedStripe,
    now,
    transfersAvailable: true,
  });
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
      cloudComputers: {
        store: cloudComputers,
        stripeWebhookSecret: "whsec_wiretest1234",
        verifyProvisioner: async () => undefined,
      },
      portalOrigin,
      publicOrigin,
      store,
    });
    listener = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  });

  beforeEach(async () => {
    clock = new ManualLeaseClock(Date.now());
    storage.objects.clear();
    storage.uploads.clear();
    provider.calls.length = 0;
    kickBackupSweep.mockClear();
    afterFlip.mockClear();
    // Other files share this database and leave Cloud Computers behind; clear what points at them.
    await database.deleteFrom("browserPoolSlots").execute();
    await database.deleteFrom("cloudComputerBackupTargets").execute();
    await database.deleteFrom("cloudComputers").execute();
    await resetDatabase(database);
    await database.deleteFrom("oauthClients").execute();
  });

  afterAll(async () => {
    await app?.close();
    await database.destroy();
  });

  /** Intercepts only the faked object-storage origin; every Account request hits the real server. */
  const wireFetch: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(url).hostname === "storage.test.invalid") {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT") {
        const body = init?.body;
        const bytes =
          body instanceof Uint8Array
            ? Buffer.from(body)
            : typeof body === "string"
              ? Buffer.from(body)
              : Buffer.alloc(0);
        const etag = storage.put(url, bytes);
        return new Response(null, { status: 200, headers: { etag } });
      }
      throw new Error(`Unexpected fake storage method ${method}`);
    }
    return globalThis.fetch(input, init);
  };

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
        displayName: "Wire Tester",
        email: `${id}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now(),
        updatedAt: now(),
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

  function makeHostClient(getCredential: () => string | null) {
    return new MainComputerAccountClient({
      accountLink: async () => {
        const credential = getCredential();
        return credential ? { issuer: listener.origin, hostCredential: credential } : null;
      },
      accountIssuer: async () => listener.origin,
      fetch: wireFetch,
    });
  }

  function makeExporter(input: {
    readonly deploymentId: DeploymentId;
    readonly hostInstanceId: HostInstanceId;
    readonly epoch: number;
    readonly payload: Buffer;
  }) {
    const spki = generateKeyPairSync("ed25519")
      .publicKey.export({ format: "der", type: "spki" })
      .toString("base64url");
    return async (
      output: NodeJS.WritableStream,
      options: { readonly quiesced: boolean; readonly archiveId: string },
    ): Promise<{ readonly manifest: ArchiveManifest }> => {
      await new Promise<void>((resolve, reject) => {
        output.once("error", reject);
        output.end(input.payload, resolve);
      });
      return {
        manifest: {
          format: 1,
          deploymentId: input.deploymentId,
          archiveId: options.archiveId,
          createdAt: now().toISOString(),
          quiesced: options.quiesced,
          source: {
            hostInstanceId: input.hostInstanceId,
            epoch: input.epoch,
            shape: { kind: "personal" },
            hostVersion: "1.0.0",
            verificationKeys: [{ algorithm: "Ed25519", spki }],
          },
          trees: [],
          database: {
            postgresMajor: 17,
            latestMigration: "0001_baseline",
          },
        },
      };
    };
  }

  async function unsealDownloadedArchive(claim: TransferClaim): Promise<Buffer> {
    const sealed = storage.get(claim.archive.url);
    expect(sealed).toBeDefined();
    const key = Buffer.from(claim.archive.dataKey, "base64");
    const chunks: Buffer[] = [];
    const opener = openArchive(key);
    await new Promise<void>((resolve, reject) => {
      opener.on("data", (chunk: Buffer) => chunks.push(chunk));
      opener.once("error", reject);
      opener.once("end", resolve);
      Readable.from([sealed!]).pipe(opener);
    });
    return Buffer.concat(chunks);
  }

  function makeTargetHost(input: {
    readonly deploymentId: DeploymentId;
    readonly claim: TransferClaim;
    readonly canonicalOrigin: string;
    readonly kind: "mac" | "cloud-computer";
    readonly name: string;
  }) {
    const keys = generateKeyPairSync("ed25519");
    const hostInstanceId = createId("hostInstance") as HostInstanceId;
    const discoveryEnvelope = signHostDiscovery(keys, {
      canonicalOrigin: input.canonicalOrigin,
      deploymentId: input.deploymentId,
      hostInstanceId,
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" },
    });
    const state = new MemoryMainComputerState();
    state.deploymentEpoch = input.claim.fromEpoch + 1;
    state.name = input.name;
    const client = makeHostClient(() => state.credential);
    const keeper = new MainComputerLeaseKeeper({
      state,
      account: client,
      clock,
      deploymentId: input.deploymentId,
      hostInstanceId,
      kind: input.kind,
      fallbackName: () => input.name,
      linked: async () => state.credential !== null,
      completionProof: (transfer) => ({
        authorityEnvelope: discoveryEnvelope,
        proof: signMainComputerTransferProof(keys, {
          ...transfer,
          deploymentId: input.deploymentId,
          hostInstanceId,
          now: now(),
        }),
      }),
      completionIssuer: async () => listener.origin,
      bootTimeoutMs: 5_000,
      retryBaseMs: 50,
    });
    return { keys, hostInstanceId, state, client, keeper };
  }

  it("handles first lease, renewal, and refusal when another instance or epoch holds it", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const state = new MemoryMainComputerState();
    state.name = "Source Mac";
    const client = makeHostClient(() => credential);
    const keeper = new MainComputerLeaseKeeper({
      state,
      account: client,
      clock,
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      kind: "mac",
      fallbackName: () => "source.local",
      linked: async () => true,
      bootTimeoutMs: 5_000,
    });
    try {
      const firstSent = clock.wall();
      await keeper.start();
      expect(mainComputerStanding(await state.read(), now())).toBe("ok");
      expect(state.row?.leaseUntil?.getTime()).toBe(
        firstSent + hostLeaseLifetimeMilliseconds - hostLeaseClockMarginMilliseconds,
      );
      expect(await store.listDeployments(owner.id)).toEqual([
        expect.objectContaining({
          id: host.deploymentId,
          epoch: 1,
          leaseExpired: false,
          mainComputer: {
            kind: "mac",
            name: "Source Mac",
            lastSeenAt: new Date(firstSent).toISOString(),
            signedOut: false,
          },
        }),
      ]);

      // Advance clock and renew.
      clock.advance(5 * 60_000);
      const secondSent = clock.wall();
      await keeper.renewNow();
      expect(state.row?.leaseUntil?.getTime()).toBe(
        secondSent + hostLeaseLifetimeMilliseconds - hostLeaseClockMarginMilliseconds,
      );
      expect(await store.listDeployments(owner.id)).toEqual([
        expect.objectContaining({
          mainComputer: {
            kind: "mac",
            name: "Source Mac",
            lastSeenAt: new Date(secondSent).toISOString(),
            signedOut: false,
          },
        }),
      ]);

      // Another Host instance presenting this credential is refused with 403.
      const otherInstanceId = createId("hostInstance") as HostInstanceId;
      await expect(
        client.lease({
          deploymentId: host.deploymentId,
          hostInstanceId: otherInstanceId,
          epoch: 1,
          mainComputer: { kind: "mac", name: "Rogue Mac" },
        }),
      ).rejects.toMatchObject({ status: 403 });

      // Wrong epoch is refused with 409.
      await expect(
        client.lease({
          deploymentId: host.deploymentId,
          hostInstanceId: host.hostInstanceId,
          epoch: 2,
          mainComputer: { kind: "mac", name: "Source Mac" },
        }),
      ).rejects.toMatchObject({ status: 409 });
    } finally {
      keeper.close();
    }
  });

  it("waits through a same-instance credential rotation and resumes with the new credential by itself", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    let current = credential;
    const state = new MemoryMainComputerState();
    const keeper = new MainComputerLeaseKeeper({
      state,
      account: makeHostClient(() => current),
      clock,
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      kind: "mac",
      fallbackName: () => "rotated.local",
      linked: async () => true,
      bootTimeoutMs: 5_000,
    });
    try {
      await keeper.start();
      expect(mainComputerStanding(await state.read(), now())).toBe("ok");
      // Signing in again on this Mac rotates the credential for the same deployment, epoch and
      // instance (`adoptExistingDeployment`); a renewal still carrying the old one gets a 401.
      const rotated = createHostCredential();
      await database
        .updateTable("deploymentCredentials")
        .set({ tokenHash: hashCredential(rotated), rotatedAt: new Date() })
        .where("deploymentId", "=", host.deploymentId)
        .executeTakeFirstOrThrow();
      await keeper.renewNow();
      expect(keeper.superseded).toBe(false);
      expect(state.row?.supersededEpoch).toBeNull();
      // The sign-in stores the new credential on this Home; the next renewal reads it.
      current = rotated;
      clock.advance(60_000);
      await keeper.renewNow();
      expect(state.row?.leaseRenewedAt?.getTime()).toBe(clock.wall());
      expect(mainComputerStanding(await state.read(), now())).toBe("ok");
    } finally {
      keeper.close();
    }
  });

  it("signs out for good: the release fences the old Host's renewals until a Host started after Sign in renews", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const state = new MemoryMainComputerState();
    await state.ensure();
    const keeperFor = () =>
      new MainComputerLeaseKeeper({
        state,
        account: makeHostClient(() => credential),
        clock,
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        kind: "mac",
        fallbackName: () => "signed-out.local",
        linked: async () => true,
        bootTimeoutMs: 5_000,
      });
    const before = keeperFor();
    let after: MainComputerLeaseKeeper | undefined;
    try {
      await before.start();
      // The generation the Account issued this Host at its start.
      const generation = (
        await database
          .selectFrom("deployments")
          .select("mainComputerLeaseGeneration")
          .where("id", "=", host.deploymentId)
          .executeTakeFirstOrThrow()
      ).mainComputerLeaseGeneration!;
      await before.release();
      expect(mainComputerStanding(await state.read(), now())).toBe("waiting-to-confirm");
      expect(await store.listDeployments(owner.id)).toEqual([
        expect.objectContaining({ mainComputer: expect.objectContaining({ signedOut: true }) }),
      ]);
      // A renewal of that Host's generation reaching the Account after the release is refused.
      await expect(
        makeHostClient(() => credential).lease({
          deploymentId: host.deploymentId,
          hostInstanceId: host.hostInstanceId,
          epoch: 1,
          leaseGeneration: generation,
          mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
        }),
      ).rejects.toMatchObject({ status: 409, refusal: "main-computer-signed-out" });
      before.close();

      // Signed in again: a newly started Host gets a fresh grant.
      after = keeperFor();
      await after.start();
      expect(mainComputerStanding(await state.read(), now())).toBe("ok");
      expect(await store.listDeployments(owner.id)).toEqual([
        expect.objectContaining({ mainComputer: expect.objectContaining({ signedOut: false }) }),
      ]);
    } finally {
      before.close();
      after?.close();
    }
  });

  it("runs a real backup begin/parts/complete (listed as lastBackupAt) and abort", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const client = makeHostClient(() => credential);

    const payload = Buffer.from("opensteer-wire-backup-archive-bytes");
    const archiveId = `arc_${crypto.randomUUID()}`;
    const written = await writeBackup({
      account: client,
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      epoch: 1,
      archiveId,
      quiesced: false,
      exportArchive: makeExporter({
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        payload,
      }),
    });
    expect(written.sizeBytes).toBeGreaterThan(payload.byteLength);
    expect(await store.listDeployments(owner.id)).toEqual([
      expect.objectContaining({
        id: host.deploymentId,
        lastBackupAt: written.completedAt.toISOString(),
      }),
    ]);

    // Abort an in-progress backup when the export fails mid-flight: DELETE /v1/host/backups/:id.
    const abortArchiveId = `arc_${crypto.randomUUID()}`;
    await expect(
      writeBackup({
        account: client,
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        archiveId: abortArchiveId,
        quiesced: false,
        exportArchive: async () => {
          throw new Error("export failed mid-stream");
        },
      }),
    ).rejects.toThrow("export failed mid-stream");

    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("archiveId", "=", abortArchiveId)
        .execute(),
    ).toEqual([]);
    await backups.sweep();
    expect(storage.uploads.size).toBe(0);
  });

  it("completes a full Change from a Mac to another Mac device, flips the epoch, and supersedes the source", async () => {
    const owner = await createSessionAccount();
    const { host: sourceHost, credential: sourceCredential } = await insertMacDeployment(
      database,
      owner.id,
    );
    const sourceState = new MemoryMainComputerState();
    sourceState.name = "Old Mac";
    const sourceClient = makeHostClient(() => sourceCredential);
    const payload = Buffer.from("quiesced-home-state-for-change");
    const backupScheduler = new BackupScheduler({
      state: sourceState,
      now: () => clock.wall(),
      write: async ({ quiesced, onProgress, signal }) => {
        // Advance clock by 1s so backup.createdAt >= transfer.createdAt even under strict clocks.
        clock.advance(1_000);
        return writeBackup({
          account: sourceClient,
          deploymentId: sourceHost.deploymentId,
          hostInstanceId: sourceHost.hostInstanceId,
          epoch: 1,
          archiveId: `arc_${crypto.randomUUID()}`,
          quiesced,
          exportArchive: makeExporter({
            deploymentId: sourceHost.deploymentId,
            hostInstanceId: sourceHost.hostInstanceId,
            epoch: 1,
            payload,
          }),
          ...(onProgress ? { onProgress } : {}),
          ...(signal ? { signal } : {}),
        });
      },
    });
    const seal = new MainComputerSeal({
      state: sourceState,
      inFlight: async () => ({
        runs: [],
        runningOccurrences: 0,
        dispatchedCommands: 0,
        openOperations: 0,
        activeDeliveries: 0,
      }),
      stopRun: async () => undefined,
      settle: async () => undefined,
      wakeWork: () => undefined,
      now: () => clock.wall(),
    });
    let sourceChange: MainComputerChange;
    const sourceKeeper = new MainComputerLeaseKeeper({
      state: sourceState,
      account: sourceClient,
      clock,
      deploymentId: sourceHost.deploymentId,
      hostInstanceId: sourceHost.hostInstanceId,
      kind: "mac",
      fallbackName: () => "old-mac.local",
      linked: async () => true,
      onSuperseded: () => {
        sourceChange.close();
        backupScheduler.close();
      },
      onTransfer: (transfer, sentAt) => sourceChange.onTransfer(transfer, sentAt),
      bootTimeoutMs: 5_000,
    });
    sourceChange = new MainComputerChange({
      state: sourceState,
      account: sourceClient,
      seal,
      backups: backupScheduler,
      deploymentId: sourceHost.deploymentId,
      hostInstanceId: sourceHost.hostInstanceId,
      resolveTarget: async (target) => {
        if (target.kind !== "device") throw new Error("expected device target");
        return { kind: "device", deviceId: target.deviceId, name: "New Mac" };
      },
      renewLease: () => sourceKeeper.renewNow(),
      now: () => clock.wall(),
      retryBaseMs: 50,
    });

    let target: ReturnType<typeof makeTargetHost> | undefined;
    try {
      await sourceKeeper.start();
      await sourceChange.start({ kind: "device", deviceId: "dev_new_mac" as DeviceId });
      await sourceChange.idle();

      const storedChange = sourceState.row?.change as {
        readonly step: string;
        readonly transferId: string;
      };
      expect(storedChange.step).toBe("waiting");
      expect(sourceState.row?.sealedTransferId).toBe(storedChange.transferId);

      // Account directory shows the ready transfer.
      const listedBefore = await store.listDeployments(owner.id);
      expect(listedBefore).toEqual([
        expect.objectContaining({
          id: sourceHost.deploymentId,
          epoch: 1,
          transfer: {
            transferId: storedChange.transferId,
            kind: "change",
            state: "ready",
            target: { kind: "device", deviceId: "dev_new_mac", name: "New Mac" },
          },
        }),
      ]);

      // Target app claims the ready transfer via POST /v1/account/transfers/:id/claim.
      const claimRes = await http({
        method: "POST",
        url: accountTransferClaimPath(storedChange.transferId),
        headers: owner.headers,
        payload: {
          claimantKey: randomBytes(32).toString("base64url"),
          deviceId: "dev_new_mac",
        },
      });
      expect(claimRes.statusCode).toBe(200);
      const claim = TransferClaimSchema.parse(claimRes.json());
      expect(claim.deploymentId).toBe(sourceHost.deploymentId);
      expect(claim.fromEpoch).toBe(1);
      expect(await unsealDownloadedArchive(claim)).toEqual(payload);

      // Target Host boots with the pending completion token and completes via real proof + discovery.
      target = makeTargetHost({
        deploymentId: sourceHost.deploymentId,
        claim,
        canonicalOrigin: "http://127.0.0.1:4311",
        kind: "mac",
        name: "New Mac",
      });
      await target.state.ensure();
      target.state.row!.pendingCompletionTransferId = claim.transferId;
      target.state.row!.pendingCompletionToken = claim.completionToken;

      await target.keeper.start();
      expect(target.state.credential).toMatch(/^osc_[A-Za-z0-9_-]{43}$/u);
      expect(target.state.credential).not.toBe(sourceCredential);
      expect(mainComputerStanding(await target.state.read(), now())).toBe("ok");

      // Target's next lease renewal is current at epoch 2.
      clock.advance(60_000);
      await target.keeper.renewNow();
      expect(mainComputerStanding(await target.state.read(), now())).toBe("ok");

      // Source's next lease renewal learns it is superseded at epoch 2.
      await sourceKeeper.renewNow();
      expect(sourceKeeper.superseded).toBe(true);
      expect(sourceState.row?.supersededEpoch).toBe(2);
      expect(mainComputerStanding(await sourceState.read(), now())).toBe("moved");

      // Source's old credential no longer works anywhere else.
      await expect(
        sourceClient.beginBackup({
          deploymentId: sourceHost.deploymentId,
          hostInstanceId: sourceHost.hostInstanceId,
          epoch: 1,
          archiveId: `arc_${crypto.randomUUID()}`,
          quiesced: false,
        }),
      ).rejects.toMatchObject({ status: 401 });
      await expect(
        store.authenticateHostCredential(bearer(sourceCredential)),
      ).rejects.toMatchObject({ code: "unauthorized" });
    } finally {
      target?.keeper.close();
      sourceChange.close();
      backupScheduler.close();
      sourceKeeper.close();
    }
  });

  it("propagates cancelled Changes (by source and by owner) cleanly to both sides", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const state = new MemoryMainComputerState();
    state.name = "Source Mac";
    const client = makeHostClient(() => credential);
    const backupScheduler = new BackupScheduler({
      state,
      now: () => clock.wall(),
      write: async ({ quiesced, signal }) => {
        clock.advance(1_000);
        return writeBackup({
          account: client,
          deploymentId: host.deploymentId,
          hostInstanceId: host.hostInstanceId,
          epoch: 1,
          archiveId: `arc_${crypto.randomUUID()}`,
          quiesced,
          exportArchive: makeExporter({
            deploymentId: host.deploymentId,
            hostInstanceId: host.hostInstanceId,
            epoch: 1,
            payload: Buffer.from("cancel-test-archive"),
          }),
          ...(signal ? { signal } : {}),
        });
      },
    });
    const seal = new MainComputerSeal({
      state,
      inFlight: async () => ({
        runs: [],
        runningOccurrences: 0,
        dispatchedCommands: 0,
        openOperations: 0,
        activeDeliveries: 0,
      }),
      stopRun: async () => undefined,
      settle: async () => undefined,
      wakeWork: () => undefined,
      now: () => clock.wall(),
    });
    const observedTransfers: (TransferView | null)[] = [];
    let change: MainComputerChange;
    const keeper = new MainComputerLeaseKeeper({
      state,
      account: client,
      clock,
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      kind: "mac",
      fallbackName: () => "source.local",
      linked: async () => true,
      onTransfer: (transfer, sentAt) => {
        observedTransfers.push(transfer);
        change.onTransfer(transfer, sentAt);
      },
      bootTimeoutMs: 5_000,
    });
    change = new MainComputerChange({
      state,
      account: client,
      seal,
      backups: backupScheduler,
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      resolveTarget: async (target) => {
        if (target.kind !== "device") throw new Error("expected device target");
        return { kind: "device", deviceId: target.deviceId, name: "Other Mac" };
      },
      renewLease: () => keeper.renewNow(),
      now: () => clock.wall(),
      retryBaseMs: 50,
    });

    try {
      await keeper.start();

      // 1) Source cancels its own ready Change.
      await change.start({ kind: "device", deviceId: "dev_other" as DeviceId });
      await change.idle();
      const firstId = (state.row!.change as { readonly transferId: string }).transferId;
      expect(state.row?.sealedTransferId).toBe(firstId);

      await change.cancel();
      await change.idle();
      expect(state.row?.change).toBeNull();
      expect(state.row?.sealedTransferId).toBeNull();
      expect(mainComputerStanding(await state.read(), now())).toBe("ok");
      expect(await store.listDeployments(owner.id)).toEqual([
        expect.objectContaining({ id: host.deploymentId, transfer: null }),
      ]);

      // 2) Owner cancels a second ready Change; Source learns on its next lease renewal and unseals.
      clock.advance(5_000);
      await change.start({ kind: "device", deviceId: "dev_other" as DeviceId });
      await change.idle();
      const secondId = (state.row!.change as { readonly transferId: string }).transferId;
      expect(secondId).not.toBe(firstId);
      expect(state.row?.sealedTransferId).toBe(secondId);

      const cancelled = await http({
        method: "DELETE",
        url: accountTransferPath(secondId),
        headers: owner.headers,
      });
      expect(cancelled.statusCode).toBe(200);
      expect(TransferCancelResponseSchema.parse(cancelled.json())).toEqual({
        transferId: secondId,
        state: "cancelled",
      });

      clock.advance(5_000);
      await keeper.renewNow();
      await change.idle();
      expect(observedTransfers.at(-1)).toMatchObject({
        transferId: secondId,
        kind: "change",
        state: "cancelled",
      });
      expect(state.row?.change).toBeNull();
      expect(state.row?.sealedTransferId).toBeNull();
      expect(mainComputerStanding(await state.read(), now())).toBe("ok");
    } finally {
      change.close();
      backupScheduler.close();
      keeper.close();
    }
  });

  it("handles Restore (lease-active refusal, open after lapse, claim, complete, old Host superseded)", async () => {
    const owner = await createSessionAccount();
    const { host: oldHost, credential: oldCredential } = await insertMacDeployment(
      database,
      owner.id,
    );
    const oldState = new MemoryMainComputerState();
    oldState.name = "Lost Mac";
    const oldClient = makeHostClient(() => oldCredential);
    const oldKeeper = new MainComputerLeaseKeeper({
      state: oldState,
      account: oldClient,
      clock,
      deploymentId: oldHost.deploymentId,
      hostInstanceId: oldHost.hostInstanceId,
      kind: "mac",
      fallbackName: () => "lost.local",
      linked: async () => true,
      bootTimeoutMs: 5_000,
    });
    let restored: ReturnType<typeof makeTargetHost> | undefined;
    try {
      await oldKeeper.start();
      const payload = Buffer.from("backup-bytes-for-restore");
      await writeBackup({
        account: oldClient,
        deploymentId: oldHost.deploymentId,
        hostInstanceId: oldHost.hostInstanceId,
        epoch: 1,
        archiveId: `arc_${crypto.randomUUID()}`,
        quiesced: false,
        exportArchive: makeExporter({
          deploymentId: oldHost.deploymentId,
          hostInstanceId: oldHost.hostInstanceId,
          epoch: 1,
          payload,
        }),
      });

      // While lease is active, restore answers lease-active.
      const activeRes = await http({
        method: "POST",
        url: accountDeploymentRestorePath(oldHost.deploymentId),
        headers: owner.headers,
      });
      expect(activeRes.statusCode).toBe(200);
      const activeBody = AccountDeploymentRestoreResponseSchema.parse(activeRes.json());
      expect(activeBody.status).toBe("lease-active");

      // Advance past Account's lease lifetime + clock margin so the lease lapses.
      clock.advance(hostLeaseAccountMilliseconds + 1_000);
      const openRes = await http({
        method: "POST",
        url: accountDeploymentRestorePath(oldHost.deploymentId),
        headers: owner.headers,
      });
      expect(openRes.statusCode).toBe(200);
      const opened = AccountDeploymentRestoreResponseSchema.parse(openRes.json());
      expect(opened.status).toBe("opened");
      if (opened.status !== "opened") throw new Error("expected opened restore");

      // While restore is open, returning old Host gets 409 and does not permanently stop yet.
      await oldKeeper.renewNow();
      expect(oldKeeper.superseded).toBe(false);

      // Claim and complete the restore on the new Mac.
      const claimRes = await http({
        method: "POST",
        url: accountTransferClaimPath(opened.transfer.transferId),
        headers: owner.headers,
        payload: { claimantKey: randomBytes(32).toString("base64url") },
      });
      expect(claimRes.statusCode).toBe(200);
      const claim = TransferClaimSchema.parse(claimRes.json());
      expect(await unsealDownloadedArchive(claim)).toEqual(payload);

      restored = makeTargetHost({
        deploymentId: oldHost.deploymentId,
        claim,
        canonicalOrigin: "http://127.0.0.1:4312",
        kind: "mac",
        name: "Restored Mac",
      });
      await restored.state.ensure();
      restored.state.row!.pendingCompletionTransferId = claim.transferId;
      restored.state.row!.pendingCompletionToken = claim.completionToken;
      await restored.keeper.start();
      expect(mainComputerStanding(await restored.state.read(), now())).toBe("ok");

      // Returning old Host now learns it was superseded at epoch 2.
      await oldKeeper.renewNow();
      expect(oldKeeper.superseded).toBe(true);
      expect(oldState.row?.supersededEpoch).toBe(2);
      expect(mainComputerStanding(await oldState.read(), now())).toBe("moved");
    } finally {
      restored?.keeper.close();
      oldKeeper.close();
    }
  });

  it("keeps the returning Host waiting, never stopped, when its deployment was abandoned", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const state = new MemoryMainComputerState();
    state.name = "Erased Mac";
    const client = makeHostClient(() => credential);
    const keeper = new MainComputerLeaseKeeper({
      state,
      account: client,
      clock,
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      kind: "mac",
      fallbackName: () => "erased.local",
      linked: async () => true,
      bootTimeoutMs: 5_000,
    });
    try {
      await keeper.start();
      clock.advance(hostLeaseAccountMilliseconds + 1_000);
      const abandoned = await http({
        method: "POST",
        url: accountDeploymentAbandonPath(host.deploymentId),
        headers: owner.headers,
      });
      expect(abandoned.statusCode).toBe(200);
      expect(AccountDeploymentAbandonResponseSchema.parse(abandoned.json())).toEqual({
        status: "abandoned",
      });

      // A 401 is no authenticated answer that another instance is pinned: the Host waits, starts
      // no work, and is never finished by it.
      await keeper.renewNow();
      expect(keeper.superseded).toBe(false);
      const standing = mainComputerStanding(await state.read(), now());
      expect(standing).not.toBe("moved");
      expect(standing).not.toBe("ok");
    } finally {
      keeper.close();
    }
  });

  it("claims and completes a Change onto a waiting Cloud Computer with its OIDC client credentials", async () => {
    const owner = await createSessionAccount();
    const { host: sourceHost, credential: sourceCredential } = await insertMacDeployment(
      database,
      owner.id,
    );
    const computerId = CloudComputerIdSchema.parse(`cc_${crypto.randomUUID()}`);
    const hostname = `${computerId.replace("_", "-")}.home.wire.test.invalid`;
    const oidcClientId = `occ_${computerId.slice("cc_".length)}`;
    const oidcClientSecret = `ocs_${randomBytes(32).toString("base64url")}`;
    await database
      .insertInto("oauthClients")
      .values({
        id: `oac_${crypto.randomUUID()}`,
        clientId: oidcClientId,
        clientSecret: hashCredential(oidcClientSecret),
        disabled: false,
        skipConsent: true,
        enableEndSession: false,
        subjectType: "public",
        scopes: JSON.stringify(["openid", "profile", "email"]),
        userId: owner.id,
        createdAt: now(),
        updatedAt: now(),
        name: "Opensteer Cloud Computer",
        uri: `https://${hostname}`,
        icon: null,
        contacts: null,
        tos: null,
        policy: null,
        softwareId: "opensteer-host",
        softwareVersion: null,
        softwareStatement: null,
        redirectUris: JSON.stringify([`https://${hostname}/v1/auth/oidc/callback`]),
        postLogoutRedirectUris: null,
        tokenEndpointAuthMethod: "client_secret_basic",
        grantTypes: JSON.stringify(["authorization_code"]),
        responseTypes: JSON.stringify(["code"]),
        applicationType: "web",
        requirePkce: true,
        referenceId: `cloud-computer:${computerId}`,
        metadata: { managedBy: "cloud-computer", computerId },
      })
      .execute();
    await database
      .insertInto("cloudComputers")
      .values({
        id: computerId,
        accountId: owner.id,
        adoptDeploymentId: sourceHost.deploymentId,
        generation: 1,
        state: "active",
        hostname,
        region: cloudConfig.region,
        serverType: cloudConfig.serverType,
        release: JSON.stringify(cloudConfig.release),
        readinessStartedAt: now(),
        phase: "booting",
        oidcClientId,
        sealedOidcClientSecret: cipher.seal(`oidc:${computerId}`, 1, oidcClientSecret),
        stripeCheckoutId: `cs_${crypto.randomUUID()}`,
        stripeCustomerId: `cus_${crypto.randomUUID()}`,
        stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
        stripePriceId: cloudConfig.stripePriceId,
        billingCurrency: cloudConfig.plan.currency,
        billingStatus: "active",
        createdAt: now(),
        updatedAt: now(),
      })
      .execute();

    const oidcAuth = `Basic ${Buffer.from(`${oidcClientId}:${oidcClientSecret}`).toString("base64")}`;

    // Before a Change is ready, transfer/claim answers { claim: null }.
    const emptyClaim = await http({
      method: "POST",
      url: cloudComputerTransferClaimPath(computerId),
      headers: { authorization: oidcAuth },
    });
    expect(emptyClaim.statusCode).toBe(200);
    expect(CloudComputerTransferClaimResponseSchema.parse(emptyClaim.json())).toEqual({
      claim: null,
    });

    // Source Mac starts a Change to this Cloud Computer, seals, backs up, and attaches the archive.
    const sourceState = new MemoryMainComputerState();
    const sourceClient = makeHostClient(() => sourceCredential);
    const payload = Buffer.from("mac-to-cloud-computer-archive");
    const backupScheduler = new BackupScheduler({
      state: sourceState,
      now: () => clock.wall(),
      write: async ({ quiesced, signal }) => {
        clock.advance(1_000);
        return writeBackup({
          account: sourceClient,
          deploymentId: sourceHost.deploymentId,
          hostInstanceId: sourceHost.hostInstanceId,
          epoch: 1,
          archiveId: `arc_${crypto.randomUUID()}`,
          quiesced,
          exportArchive: makeExporter({
            deploymentId: sourceHost.deploymentId,
            hostInstanceId: sourceHost.hostInstanceId,
            epoch: 1,
            payload,
          }),
          ...(signal ? { signal } : {}),
        });
      },
    });
    const seal = new MainComputerSeal({
      state: sourceState,
      inFlight: async () => ({
        runs: [],
        runningOccurrences: 0,
        dispatchedCommands: 0,
        openOperations: 0,
        activeDeliveries: 0,
      }),
      stopRun: async () => undefined,
      settle: async () => undefined,
      wakeWork: () => undefined,
      now: () => clock.wall(),
    });
    let sourceChange: MainComputerChange;
    const sourceKeeper = new MainComputerLeaseKeeper({
      state: sourceState,
      account: sourceClient,
      clock,
      deploymentId: sourceHost.deploymentId,
      hostInstanceId: sourceHost.hostInstanceId,
      kind: "mac",
      fallbackName: () => "source.local",
      linked: async () => true,
      onSuperseded: () => {
        sourceChange.close();
        backupScheduler.close();
      },
      onTransfer: (transfer, sentAt) => sourceChange.onTransfer(transfer, sentAt),
      bootTimeoutMs: 5_000,
    });
    sourceChange = new MainComputerChange({
      state: sourceState,
      account: sourceClient,
      seal,
      backups: backupScheduler,
      deploymentId: sourceHost.deploymentId,
      hostInstanceId: sourceHost.hostInstanceId,
      resolveTarget: async () => ({ kind: "cloud-computer", computerId }),
      renewLease: () => sourceKeeper.renewNow(),
      now: () => clock.wall(),
      retryBaseMs: 50,
    });

    let cloudTarget: ReturnType<typeof makeTargetHost> | undefined;
    try {
      await sourceKeeper.start();
      await sourceChange.start({ kind: "cloud-computer", computerId });
      await sourceChange.idle();

      // Cloud Computer claims with its OIDC Basic credentials.
      const claimRes = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(computerId),
        headers: { authorization: oidcAuth },
      });
      expect(claimRes.statusCode).toBe(200);
      const { claim } = CloudComputerTransferClaimResponseSchema.parse(claimRes.json());
      expect(claim).not.toBeNull();
      expect(await unsealDownloadedArchive(claim!)).toEqual(payload);

      // Cloud Computer's adopted Host completes the transfer with its canonical HTTPS origin.
      cloudTarget = makeTargetHost({
        deploymentId: sourceHost.deploymentId,
        claim: claim!,
        canonicalOrigin: `https://${hostname}`,
        kind: "cloud-computer",
        name: "Cloud Computer",
      });
      await cloudTarget.state.ensure();
      cloudTarget.state.row!.pendingCompletionTransferId = claim!.transferId;
      cloudTarget.state.row!.pendingCompletionToken = claim!.completionToken;
      await cloudTarget.keeper.start();

      expect(mainComputerStanding(await cloudTarget.state.read(), now())).toBe("ok");
      expect(afterFlip).toHaveBeenCalledTimes(1);
      expect(await cloudComputers.show(computerId, owner.id)).toMatchObject({
        status: "ready",
        deploymentId: sourceHost.deploymentId,
      });

      // Source Mac learns it is superseded.
      await sourceKeeper.renewNow();
      expect(sourceKeeper.superseded).toBe(true);
      expect(sourceState.row?.supersededEpoch).toBe(2);
    } finally {
      cloudTarget?.keeper.close();
      sourceChange.close();
      backupScheduler.close();
      sourceKeeper.close();
    }
  });
});
