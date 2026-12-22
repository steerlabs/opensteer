import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
import { resetManagedCloudTables } from "../apps/control-plane/src/cloud-computers/reset.test-support.js";
import { CloudComputerSecretCipher } from "../apps/control-plane/src/cloud-computers/secret-cipher.js";
import { CloudComputerStore } from "../apps/control-plane/src/cloud-computers/store.js";
import type { StripeBilling } from "../apps/control-plane/src/cloud-computers/stripe.js";
import { createControlPlaneDatabase } from "../apps/control-plane/src/database/database.js";
import { migrateControlPlaneToLatest } from "../apps/control-plane/src/database/migrations.js";
import { ControlPlaneStore } from "../apps/control-plane/src/database/store.js";
import { cloudComputerTransfers } from "../apps/control-plane/src/main-computer/cloud-computer-transfers.js";
import {
  MainComputerLeaseStore,
  hostLeaseAccountMilliseconds,
} from "../apps/control-plane/src/main-computer/lease.js";
import {
  bearer,
  insertMacDeployment,
  publishConnectRoute,
  resetDatabase,
  type TestHost,
} from "../apps/control-plane/src/main-computer/main-computer.test-support.js";
import {
  DeploymentTransferService,
  leaseTransfer,
} from "../apps/control-plane/src/main-computer/transfers.js";
import { createControlPlaneServer } from "../apps/control-plane/src/server/server.js";
import { AccountRetry } from "../apps/host/src/access/account-retry.js";
import {
  signHostDiscovery,
  signMainComputerTransferProof,
} from "../apps/host/src/identity/host-keys.js";
import { MainComputerLeaseKeeper } from "../apps/host/src/main-computer/lease-keeper.js";
import { MainComputerAccountClient } from "../apps/host/src/main-computer/main-computer-account-client.js";
import {
  MainComputerChange,
  type MainComputerChangePorts,
} from "../apps/host/src/main-computer/main-computer-change.js";
import {
  ManualLeaseClock,
  MemoryMainComputerState,
} from "../apps/host/src/main-computer/main-computer.test-support.js";
import { MainComputerSeal } from "../apps/host/src/main-computer/seal.js";
import {
  registerTransferArchiveDownload,
  removeTransferArchive,
  servedTransferArchive,
  transferArchiveFile,
  writeTransferArchive,
} from "../apps/host/src/main-computer/transfer-archive.js";
import {
  AccountDeploymentAbandonResponseSchema,
  CloudComputerIdSchema,
  CloudComputerTransferClaimResponseSchema,
  ControlPlaneAccountIdSchema,
  TransferCancelResponseSchema,
  TransferClaimSchema,
  accountDeploymentAbandonPath,
  accountTransferClaimPath,
  accountTransferPath,
  cloudComputerTransferClaimPath,
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
  transferArchiveDownloadPath,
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
 * `MainComputerAccountClient`, `MainComputerLeaseKeeper`, `MainComputerChange`, the archive writer
 * and download route of `transfer-archive.ts`, `signHostDiscovery`, and
 * `signMainComputerTransferProof`, proving both sides agree on every wire shape and that a target
 * fetches and opens the archive exactly as the Account's claim describes it.
 */
integration("main computer wire agreement: real Host client against real Account", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 6,
  });
  let clock = new ManualLeaseClock(Date.now());
  const now = () => new Date(clock.wall());
  const provider = new MemoryConnectProvider();
  const cipher = new CloudComputerSecretCipher(cloudCipherKey);
  const connectLifecycle = new ConnectLifecycleService(database, provider, {
    managedConnectDomain: "connect.wire.test.invalid",
  });
  const afterFlip = vi.fn();
  const transfers = new DeploymentTransferService(database, {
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
  });
  const auth = createControlPlaneAuth(database, {
    publicOrigin,
    authSecret,
    googleClientId: "google-client-id",
    googleClientSecret: "google-client-secret",
  });
  let app: Awaited<ReturnType<typeof createControlPlaneServer>>;
  let listener: URL;
  /** Each source Host's own server and data folder, gone after its test. */
  const sourceServers: FastifyInstance[] = [];
  const dataDirectories: string[] = [];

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
    provider.calls.length = 0;
    afterFlip.mockClear();
    // Other files share this database and leave Cloud Computers behind, with rows that point at them.
    await resetManagedCloudTables(database);
    await resetDatabase(database);
    await database.deleteFrom("oauthClients").execute();
  });

  afterEach(async () => {
    for (const server of sourceServers.splice(0)) await server.close();
    for (const directory of dataDirectories.splice(0))
      await rm(directory, { recursive: true, force: true });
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

  /**
   * A source Host as the runtime wires it: its Change writes the move's archive with the real
   * writer into its own data folder, and its own server answers the real download route from its
   * main computer's row. The Deployment's Connect route points at that server, so the claim's url
   * reaches it.
   */
  async function makeSourceHost(input: {
    readonly host: TestHost;
    readonly credential: string;
    readonly name: string;
    readonly payload: Buffer;
    readonly resolveTarget: MainComputerChangePorts["resolveTarget"];
    readonly onTransfer?: (transfer: TransferView | null) => void;
    readonly work?: (sealed: boolean) => number;
    readonly automaticAttempts?: Promise<boolean>[];
  }) {
    const { host } = input;
    const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-wire-source-"));
    dataDirectories.push(dataDirectory);
    const state = new MemoryMainComputerState();
    state.name = input.name;
    const server = Fastify();
    sourceServers.push(server);
    registerTransferArchiveDownload(server, async (transferId) =>
      servedTransferArchive(await state.read(), dataDirectory, transferId),
    );
    const origin = new URL(await server.listen({ host: "127.0.0.1", port: 0 })).origin;
    await publishConnectRoute(database, host.deploymentId, origin);
    const client = makeHostClient(() => input.credential);
    const seal = new MainComputerSeal({
      state,
      commandsRunning: () => input.work?.(Boolean(state.row?.sealedAt)) ?? 0,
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
      onSuperseded: () => change.close(),
      onTransfer: (transfer, sentAt) => {
        input.onTransfer?.(transfer);
        change.onTransfer(transfer, sentAt);
      },
      onWaitingCloudComputer: (computer) => {
        input.automaticAttempts?.push(change.startAutomaticCloudComputerMove(computer));
      },
      bootTimeoutMs: 5_000,
    });
    change = new MainComputerChange({
      state,
      account: client,
      seal,
      archive: {
        write: (write) =>
          writeTransferArchive({
            ...write,
            dataDirectory,
            deploymentId: host.deploymentId,
            exportArchive: makeExporter({
              deploymentId: host.deploymentId,
              hostInstanceId: host.hostInstanceId,
              epoch: 1,
              payload: input.payload,
            }),
          }),
        remove: (transferId) => removeTransferArchive(dataDirectory, transferId),
      },
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      resolveTarget: input.resolveTarget,
      renewLease: () => keeper.renewNow(),
      now: () => clock.wall(),
      retry: new AccountRetry(() => 50),
    });
    return {
      state,
      client,
      keeper,
      change,
      origin,
      dataDirectory,
      /** The move as the source recorded it: what it told the Account, and its archive's file. */
      recorded() {
        const recorded = state.row!.change as {
          readonly step: string;
          readonly transferId: string;
          readonly dataKey: string;
          readonly downloadToken: string;
          readonly sizeBytes: number;
        };
        return { ...recorded, file: transferArchiveFile(dataDirectory, recorded.transferId) };
      },
      close() {
        change.close();
        keeper.close();
      },
    };
  }

  /**
   * Fetches the sealed archive the way the target does: from the claim's url with its download
   * token, the second half again with `Range` as a dropped download resumes.
   */
  async function downloadClaimedArchive(claim: TransferClaim): Promise<Buffer> {
    const authorization = `Bearer ${claim.archive.downloadToken}`;
    const whole = await fetch(claim.archive.url, { headers: { authorization } });
    expect(whole.status).toBe(200);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(whole.headers.get("cache-control")).toBe("no-store");
    const bytes = Buffer.from(await whole.arrayBuffer());
    expect(bytes.byteLength).toBe(claim.archive.sizeBytes);
    const resumeAt = Math.floor(bytes.byteLength / 2);
    const rest = await fetch(claim.archive.url, {
      headers: { authorization, range: `bytes=${resumeAt}-` },
    });
    expect(rest.status).toBe(206);
    expect(rest.headers.get("content-range")).toBe(
      `bytes ${resumeAt}-${bytes.byteLength - 1}/${bytes.byteLength}`,
    );
    const resumed = Buffer.concat([
      bytes.subarray(0, resumeAt),
      Buffer.from(await rest.arrayBuffer()),
    ]);
    expect(resumed).toEqual(bytes);
    return resumed;
  }

  /** Opens a sealed archive with the claim's key, as adoption does; returns the plaintext. */
  async function openClaimedArchive(claim: TransferClaim, sealed: Buffer): Promise<Buffer> {
    const key = Buffer.from(claim.archive.dataKey, "base64");
    const chunks: Buffer[] = [];
    let header: { readonly archiveId: string; readonly deploymentId: string } | undefined;
    const opener = openArchive(key, { onHeader: (read) => (header = read) });
    await new Promise<void>((resolve, reject) => {
      opener.on("data", (chunk: Buffer) => chunks.push(chunk));
      opener.once("error", reject);
      opener.once("end", resolve);
      Readable.from([sealed]).pipe(opener);
    });
    expect(header).toMatchObject({
      archiveId: claim.archive.manifest.archiveId,
      deploymentId: claim.deploymentId,
    });
    return Buffer.concat(chunks);
  }

  async function fetchArchive(url: string, authorization?: string) {
    const response = await fetch(url, authorization ? { headers: { authorization } } : {});
    await response.arrayBuffer();
    return response.status;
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
      retry: new AccountRetry(() => 50),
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

  it("refuses a move begun by a Host that would keep its archive with the Account", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const client = makeHostClient(() => credential);
    const target = { kind: "device" as const, deviceId: "dev_new_mac", name: "New Mac" };
    // An older Host's begin carries no `archive`: it would seal, then have nowhere to put it.
    await expect(
      client.beginTransfer({
        deploymentId: host.deploymentId,
        hostInstanceId: host.hostInstanceId,
        epoch: 1,
        target,
      }),
    ).rejects.toMatchObject({ status: 409, refusal: "main-computer-update-needed" });
    expect(await store.listDeployments(owner.id)).toEqual([
      expect.objectContaining({ id: host.deploymentId, transfer: null }),
    ]);
    // The same begin from a Host that keeps the archive on its own disk opens the move, once
    // other computers can reach it.
    await publishConnectRoute(database, host.deploymentId);
    const begun = await client.beginTransfer({
      deploymentId: host.deploymentId,
      hostInstanceId: host.hostInstanceId,
      epoch: 1,
      target,
      archive: "source",
    });
    expect(begun.state).toBe("preparing");
  });

  it("moves from a Mac to another Mac: the target fetches the source's archive, opens it, completes, and supersedes the source", async () => {
    const owner = await createSessionAccount();
    const { host: sourceHost, credential: sourceCredential } = await insertMacDeployment(
      database,
      owner.id,
    );
    const payload = Buffer.from("quiesced-home-state-for-change");
    const source = await makeSourceHost({
      host: sourceHost,
      credential: sourceCredential,
      name: "Old Mac",
      payload,
      resolveTarget: async (target) => {
        if (target.kind !== "device") throw new Error("expected device target");
        return { kind: "device", deviceId: target.deviceId, name: "New Mac" };
      },
    });

    let target: ReturnType<typeof makeTargetHost> | undefined;
    try {
      await source.keeper.start();
      await source.change.start({ kind: "device", deviceId: "dev_new_mac" as DeviceId });
      await source.change.idle();

      const recorded = source.recorded();
      expect(recorded.step).toBe("waiting");
      expect(source.state.row?.sealedTransferId).toBe(recorded.transferId);
      // The sealed archive rests on the source, in its private file, and nowhere else.
      expect((await stat(recorded.file)).size).toBe(recorded.sizeBytes);

      // Account directory shows the ready transfer.
      const listedBefore = await store.listDeployments(owner.id);
      expect(listedBefore).toEqual([
        expect.objectContaining({
          id: sourceHost.deploymentId,
          epoch: 1,
          transfer: {
            transferId: recorded.transferId,
            kind: "change",
            state: "ready",
            target: { kind: "device", deviceId: "dev_new_mac", name: "New Mac" },
          },
        }),
      ]);

      // Target app claims the ready transfer via POST /v1/account/transfers/:id/claim.
      const claimRes = await http({
        method: "POST",
        url: accountTransferClaimPath(recorded.transferId),
        headers: owner.headers,
        payload: {
          claimantKey: randomBytes(32).toString("base64url"),
          deviceId: "dev_new_mac",
          archive: "source",
        },
      });
      expect(claimRes.statusCode).toBe(200);
      const claim = TransferClaimSchema.parse(claimRes.json());
      expect(claim.deploymentId).toBe(sourceHost.deploymentId);
      expect(claim.fromEpoch).toBe(1);
      // The claim carries exactly what the source made and serves.
      expect(claim.archive).toMatchObject({
        sizeBytes: recorded.sizeBytes,
        dataKey: recorded.dataKey,
        downloadToken: recorded.downloadToken,
        url: `${source.origin}${transferArchiveDownloadPath(recorded.transferId)}`,
      });

      // Only the claim's token fetches it.
      expect(await fetchArchive(claim.archive.url)).toBe(404);
      expect(await fetchArchive(claim.archive.url, "Bearer otd_wrong")).toBe(404);
      expect(
        await fetchArchive(
          claim.archive.url,
          `Bearer otd_${randomBytes(32).toString("base64url")}`,
        ),
      ).toBe(404);
      expect(await fetchArchive(claim.archive.url, `Basic ${claim.archive.downloadToken}`)).toBe(
        404,
      );

      const sealed = await downloadClaimedArchive(claim);
      expect(await openClaimedArchive(claim, sealed)).toEqual(payload);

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
      await source.keeper.renewNow();
      expect(source.keeper.superseded).toBe(true);
      expect(source.state.row?.supersededEpoch).toBe(2);
      expect(mainComputerStanding(await source.state.read(), now())).toBe("moved");
      // A moved source serves its archive to nobody.
      expect(await fetchArchive(claim.archive.url, `Bearer ${claim.archive.downloadToken}`)).toBe(
        404,
      );

      // Source's old credential no longer works anywhere else.
      await expect(
        source.client.beginTransfer({
          deploymentId: sourceHost.deploymentId,
          hostInstanceId: sourceHost.hostInstanceId,
          epoch: 1,
          target: { kind: "device", deviceId: "dev_new_mac", name: "New Mac" },
          archive: "source",
        }),
      ).rejects.toMatchObject({ status: 401 });
      await expect(
        store.authenticateHostCredential(bearer(sourceCredential)),
      ).rejects.toMatchObject({ code: "unauthorized" });
    } finally {
      target?.keeper.close();
      source.close();
    }
  });

  it("propagates cancelled Changes (by source and by owner) cleanly to both sides, and the archive goes with them", async () => {
    const owner = await createSessionAccount();
    const { host, credential } = await insertMacDeployment(database, owner.id);
    const observedTransfers: (TransferView | null)[] = [];
    const source = await makeSourceHost({
      host,
      credential,
      name: "Source Mac",
      payload: Buffer.from("cancel-test-archive"),
      resolveTarget: async (target) => {
        if (target.kind !== "device") throw new Error("expected device target");
        return { kind: "device", deviceId: target.deviceId, name: "Other Mac" };
      },
      onTransfer: (transfer) => observedTransfers.push(transfer),
    });
    const { state, keeper, change } = source;
    const archiveUrl = (transferId: string) =>
      `${source.origin}${transferArchiveDownloadPath(transferId)}`;

    try {
      await keeper.start();

      // 1) Source cancels its own ready Change.
      await change.start({ kind: "device", deviceId: "dev_other" as DeviceId });
      await change.idle();
      const first = source.recorded();
      expect(state.row?.sealedTransferId).toBe(first.transferId);
      expect(
        await fetchArchive(archiveUrl(first.transferId), `Bearer ${first.downloadToken}`),
      ).toBe(200);

      await change.cancel();
      await change.idle();
      expect(state.row?.change).toBeNull();
      expect(state.row?.sealedTransferId).toBeNull();
      expect(mainComputerStanding(await state.read(), now())).toBe("ok");
      expect(await store.listDeployments(owner.id)).toEqual([
        expect.objectContaining({ id: host.deploymentId, transfer: null }),
      ]);
      await expect(stat(first.file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await fetchArchive(archiveUrl(first.transferId), `Bearer ${first.downloadToken}`),
      ).toBe(404);

      // 2) Owner cancels a second ready Change; Source learns on its next lease renewal and unseals.
      clock.advance(5_000);
      await change.start({ kind: "device", deviceId: "dev_other" as DeviceId });
      await change.idle();
      const second = source.recorded();
      expect(second.transferId).not.toBe(first.transferId);
      expect(second.downloadToken).not.toBe(first.downloadToken);
      expect(state.row?.sealedTransferId).toBe(second.transferId);
      expect(
        await fetchArchive(archiveUrl(second.transferId), `Bearer ${second.downloadToken}`),
      ).toBe(200);

      const cancelled = await http({
        method: "DELETE",
        url: accountTransferPath(second.transferId),
        headers: owner.headers,
      });
      expect(cancelled.statusCode).toBe(200);
      expect(TransferCancelResponseSchema.parse(cancelled.json())).toEqual({
        transferId: second.transferId,
        state: "cancelled",
      });
      // The cancelled transfer can no longer be claimed, so nobody learns its key or token.
      const lateClaim = await http({
        method: "POST",
        url: accountTransferClaimPath(second.transferId),
        headers: owner.headers,
        payload: {
          claimantKey: randomBytes(32).toString("base64url"),
          deviceId: "dev_other",
          archive: "source",
        },
      });
      expect(lateClaim.statusCode).toBe(409);

      clock.advance(5_000);
      await keeper.renewNow();
      await change.idle();
      expect(observedTransfers.at(-1)).toMatchObject({
        transferId: second.transferId,
        kind: "change",
        state: "cancelled",
      });
      expect(state.row?.change).toBeNull();
      expect(state.row?.sealedTransferId).toBeNull();
      expect(mainComputerStanding(await state.read(), now())).toBe("ok");
      await expect(stat(second.file)).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        await fetchArchive(archiveUrl(second.transferId), `Bearer ${second.downloadToken}`),
      ).toBe(404);
    } finally {
      source.close();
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

  it.each(["manual", "automatic"])("moves to a waiting Cloud Computer (%s)", async (mode) => {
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

    // Source Mac starts a Change to this Cloud Computer, seals, writes the archive on its own disk,
    // and tells the Account it is ready.
    const payload = Buffer.from("mac-to-cloud-computer-archive");
    let busy = mode === "automatic";
    let startOnSeal = false;
    const attempts: Promise<boolean>[] = [];
    const source = await makeSourceHost({
      host: sourceHost,
      credential: sourceCredential,
      name: "Source Mac",
      payload,
      resolveTarget: async () => ({ kind: "cloud-computer", computerId }),
      ...(mode === "automatic" ? { automaticAttempts: attempts } : {}),
      work: (sealed) => {
        if (startOnSeal && sealed) busy = true;
        return busy ? 1 : 0;
      },
    });
    const { state: sourceState, keeper: sourceKeeper, change: sourceChange } = source;

    let cloudTarget: ReturnType<typeof makeTargetHost> | undefined;
    try {
      await sourceKeeper.start();
      if (mode === "manual") {
        await sourceChange.start({ kind: "cloud-computer", computerId });
      } else {
        // Checkout finished during an existing command. No transfer starts.
        expect(await attempts[0]).toBe(false);
        expect(sourceState.row?.sealedAt).toBeNull();
        expect(sourceState.row?.change).toBeNull();

        // A command slips in between the next offer and the seal. Account
        // must acknowledge cancellation before the Mac reopens. Its next
        // lease must still offer this purchase, even with a cancelled move.
        busy = false;
        startOnSeal = true;
        await sourceKeeper.renewNow();
        expect(await attempts[1]).toBe(true);
        await sourceChange.idle();
        await vi.waitFor(() => expect(attempts).toHaveLength(3), { timeout: 5000 });
        expect(await attempts[2]).toBe(false);
        expect(busy).toBe(true);
        expect(sourceState.row?.sealedAt).toBeNull();
        expect(sourceState.row?.change).toBeNull();
        expect(sourceState.row?.declinedCloudComputerIds ?? []).toEqual([]);

        // The command finishes. A normal renewal completes the original
        // request without a second checkout or explicit manual move.
        startOnSeal = false;
        busy = false;
        await sourceKeeper.renewNow();
        expect(await attempts[3]).toBe(true);
      }
      await sourceChange.idle();

      // Cloud Computer claims with its OIDC Basic credentials.
      const claimRes = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(computerId),
        headers: { authorization: oidcAuth },
        payload: { archive: "source" },
      });
      expect(claimRes.statusCode).toBe(200);
      const { claim } = CloudComputerTransferClaimResponseSchema.parse(claimRes.json());
      expect(claim).not.toBeNull();
      expect(claim!.archive.url).toBe(
        `${source.origin}${transferArchiveDownloadPath(claim!.transferId)}`,
      );
      expect(await openClaimedArchive(claim!, await downloadClaimedArchive(claim!))).toEqual(
        payload,
      );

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
      source.close();
    }
  });
});
