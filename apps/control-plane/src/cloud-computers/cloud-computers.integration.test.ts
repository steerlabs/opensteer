import { accountDeploymentAbandonPath } from "@opensteer/control-plane-protocol/main-computer-completion";
import { resetManagedCloudTables } from "./reset.test-support.js";
import { testBackupVault } from "./backup-erasure.test-support.js";
import { ControlPlaneError } from "../server/errors.js";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  accountCloudComputerBillingPortalPath,
  accountCloudComputerCheckoutPath,
  accountCloudComputerPath,
  accountCloudComputersPath,
  accountDeploymentRestorePath,
  accountTransferClaimPath,
  CloudComputerBootResponseSchema,
  type CloudComputerCheck,
  CloudComputerDesiredResponseSchema,
  CloudComputerIdSchema,
  type CloudComputerId,
  CloudComputerIdentitySchema,
  cloudComputerBootPath,
  cloudComputerCheckPath,
  cloudComputerEgressPath,
  cloudComputerReleaseFeedPath,
  CloudComputerReleaseFeedResponseSchema,
  cloudComputerBootCompletePath,
  cloudComputerLeasePath,
  cloudComputerLeaseHeader,
  cloudComputerDeleteConfirmation,
  cloudComputerReadinessDeadline,
  cloudComputerStatusPath,
  cloudComputerStripeWebhookPath,
  cloudComputerTransferClaimPath,
  cloudComputerTransferNotHoldingPath,
  cloudComputerTransferStatusPath,
  cloudComputersDesiredPath,
  ControlPlaneAccountIdSchema,
  GoogleComputeServerRefSchema,
  hostBackupCompletePath,
  hostBackupPartsPath,
  hostBackupsPath,
  hostLeasePath,
  hostTransferArchivePath,
  hostTransferCompletePath,
  hostTransferPath,
  hostTransfersPath,
  PersonalHostAccountAuthoritySchema,
  PersonalHostAccountLinkOperationIdSchema,
  ManagedHomeClaimClaimsSchema,
  ManagedHomeClaimReceiptDocumentSchema,
  ManagedHomeClaimReceiptSchema,
  ManagedHomeClaimRequestSchema,
  managedHomeClaimPath,
  managedHomeClaimReceiptSigningBytes,
  type CloudComputerBootResponse,
  type CloudComputerDesired,
  type CloudComputerReport,
  type ControlPlaneAccountId,
  type ManagedHomeClaimReceipt,
} from "@opensteer/control-plane-protocol";
import {
  HostDiscoveryDocumentSchema,
  HostDiscoveryEnvelopeSchema,
  hostApiVersion,
  hostDiscoverySigningBytes,
  hostKeyFingerprint,
  minimumHostApiVersion,
} from "@opensteer/deployment-authority";
import { digestSecret } from "@opensteer/shared/secretDigest";
import { createLocalJWKSet, exportJWK, jwtVerify, SignJWT } from "jose";
import {
  sql,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { accountOpensteerSlots } from "../account/account-deployment-capacity.js";
import { PersonalAccountLinkOperationCipher } from "../account/personal-account-link-operation-crypto.js";
import { PersonalRemoteAccountService } from "../account/personal-remote-account.js";
import { createId, DeploymentIdSchema, HostKeyFingerprintSchema } from "@opensteer/core";
import { ControlPlaneAuthenticator, createControlPlaneAuth } from "../auth/auth.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { googleServiceAccountVerifier } from "./provisioner-verifier.js";
import { CloudComputerSecretCipher } from "./secret-cipher.js";
import { createControlPlaneServer } from "../server/server.js";
import { CloudComputerClaimer, HttpManagedHomeClient } from "./claim.js";
import { loadCloudComputerConfig } from "./config.js";
import { browserPoolRelease } from "./pool-release.test-support.js";
import {
  billingLapseKeptMilliseconds,
  CloudComputerStore,
  type CloudComputerFinding,
} from "./store.js";
import { hashCredential } from "../auth/credentials.js";
import { MemoryBackupStorage } from "../main-computer/backup-storage.js";
import { DeploymentBackupService } from "../main-computer/backups.js";
import { cloudComputerTransfers } from "../main-computer/cloud-computer-transfers.js";
import { LocalBackupKeyring } from "../main-computer/keyring.js";
import { MainComputerLeaseStore } from "../main-computer/lease.js";
import {
  bearer,
  completionRequest,
  insertMacDeployment,
  testHost,
} from "../main-computer/main-computer.test-support.js";
import {
  DeploymentTransferService,
  leaseTransfer,
  transferProtectedBackups,
} from "../main-computer/transfers.js";
import { billingErrorDetails } from "./billing-error.js";
import { cloudComputerBillingSettledMigration } from "./migration.js";
import { cloudComputerOperatorUsage, runCloudComputerOperator } from "./operator.js";
import type { StripeBilling, StripeSubscription } from "./stripe.js";
import {
  cloudComputerHealthPath,
  reportTime,
  type HomeHealthReport,
} from "@opensteer/protocol/problems";

const url = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = url ? describe : describe.skip;
const publicOrigin = new URL("https://account.cloud-computers.example.test");
const portalOrigin = new URL("https://portal.cloud-computers.example.test");
const authSecret = "test-auth-secret-for-cloud-computers-32";
const provisionerEmail = "home@example.iam.gserviceaccount.com";
const webhookSecret = "whsec_abcdefghijklmno";
const checkoutUrl = "https://checkout.stripe.example.test/pay";
const portalUrl = "https://billing.stripe.example.test/session";
const digest = "a".repeat(64);
const releaseManifestUrl = "https://releases.example.test/managed/stable.json";
const services = [
  "host",
  "runner",
  "browser-runtime",
  "browser-egress",
  "channel-runtime",
  "gateway",
];
const config = loadCloudComputerConfig({
  OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL: provisionerEmail,
  OPENSTEER_CLOUD_COMPUTER_DOMAIN: "home.example.test",
  OPENSTEER_CLOUD_COMPUTER_REGION: "us-central1-a",
  OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE: "e2-standard-4",
  OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON: JSON.stringify({
    version: "1.2.3",
    installerUrl: "https://releases.example.test/install.sh",
    installerSha256: digest,
    images: Object.fromEntries(
      services.map((service) => [service, `example.test/${service}@sha256:${digest}`]),
    ),
  }),
  OPENSTEER_CLOUD_COMPUTER_RELEASE_MANIFEST_URL: releaseManifestUrl,
  OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY: "sk_test_abcdefghijklmno",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_WEBHOOK_SECRET: webhookSecret,
  OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: "price_1",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_PORTAL_CONFIGURATION_ID: "bpc_cloud",
  OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Cloud Computer",
  OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
  OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2900",
  OPENSTEER_CLOUD_COMPUTER_POOL_SLOTS_PER_HOST: "10",
  OPENSTEER_CLOUD_COMPUTER_POOL_RELEASE_JSON: JSON.stringify(browserPoolRelease(digest)),
})!;
// The Home's own signing key: the fingerprint Account pins is the one its discovery proves.
const homeKeys = generateKeyPairSync("ed25519");
const homeSpki = homeKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const identity = CloudComputerIdentitySchema.parse({
  deploymentId: "dep_00000000-0000-4000-8000-000000000010",
  hostKeyFingerprint: hostKeyFingerprint(homeSpki),
});

integration("Cloud Computer Account service", () => {
  const database = createControlPlaneDatabase({ connectionString: url!, maxConnections: 4 });
  const other = createControlPlaneDatabase({ connectionString: url!, maxConnections: 1 });
  const subscriptions = new Map<string, StripeSubscription>();
  const byRequest = new Map<string, string>();
  const checkout = vi.fn<StripeBilling["checkout"]>(async (input) => {
    const id = byRequest.get(input.requestId);
    if (!id) throw new Error("Unexpected Checkout request");
    return { id, url: checkoutUrl };
  });
  const stripe = {
    checkout,
    portal: vi.fn<StripeBilling["portal"]>(async () => ({ url: portalUrl })),
    subscription: vi.fn(async (id: string) => subscriptions.get(id)!),
    validateOffer: vi.fn<StripeBilling["validateOffer"]>(async () => {}),
    validatePortal: vi.fn<StripeBilling["validatePortal"]>(async () => {}),
    expireCheckout: vi.fn<StripeBilling["expireCheckout"]>(async (id) => ({
      id,
      status: "expired",
      url: null,
      payment: undefined,
    })),
    refundCheckout: vi.fn<StripeBilling["refundCheckout"]>(async () => true),
    deleteIdleCustomer: vi.fn<StripeBilling["deleteIdleCustomer"]>(async () => {}),
    findCheckout: vi.fn<StripeBilling["findCheckout"]>(async () => undefined),
    cancel: vi.fn<StripeBilling["cancel"]>(async (id) => {
      subscriptions.set(id, { ...subscriptions.get(id)!, status: "canceled" });
    }),
  } satisfies StripeBilling;
  const logs: string[] = [];
  const billingAttention = vi.fn<(message: string) => void>();
  let now = new Date();
  let app: Awaited<ReturnType<typeof createControlPlaneServer>>;
  const auth = createControlPlaneAuth(database, {
    publicOrigin,
    authSecret,
    googleClientId: "test-client",
    googleClientSecret: "test-secret",
  });
  const cipher = new CloudComputerSecretCipher(Buffer.alloc(32, 5).toString("base64url"));
  const vault = testBackupVault();
  const eraseKey = vi.fn(vault.destroy);
  const purge = vi.fn<import("./backup-purge.js").BackupPurgeStep>(async () => true);
  const cloudOptions: ConstructorParameters<typeof CloudComputerStore>[1] = {
    backupKeyVault: { ...vault, destroy: eraseKey },
    purgeBackupStep: purge,
    onBillingAttention: billingAttention,
    config,
    accountOrigin: publicOrigin,
    portalOrigin,
    cipher,
    stripe,
    transfersAvailable: true,
    now: () => now,
    connectDomain: "connect.test.invalid",
  };
  const cloud = new CloudComputerStore(database, cloudOptions);
  const connectProvider = new MemoryConnectProvider();
  const connectLifecycle = new ConnectLifecycleService(database, connectProvider, {
    managedConnectDomain: "connect.test.invalid",
  });
  const kickBootstrap = vi.fn();
  const kickBilling = vi.fn();
  const claimErrors: unknown[] = [];
  const directory = new ControlPlaneStore(database, publicOrigin, { portalOrigin });
  const backupStorage = new MemoryBackupStorage();
  const deploymentBackups = new DeploymentBackupService(database, {
    keyring: new LocalBackupKeyring(randomBytes(32).toString("base64url")),
    storage: backupStorage,
    prefix: "deployment-backups",
    now: () => now,
    protectedBackups: transferProtectedBackups,
  });
  const claimer = (
    fetch: typeof globalThis.fetch,
    store: ConstructorParameters<typeof CloudComputerClaimer>[0]["store"] = cloud,
  ) =>
    new CloudComputerClaimer({
      store,
      home: new HttpManagedHomeClient({ fetch }),
      issuer: publicOrigin,
      sign: async (claims) => (await auth.api.signJWT({ body: { payload: claims } })).token,
      onError: (error) => claimErrors.push(error),
      now: () => now.getTime(),
    });

  /**
   * A Home behind exactly the two routes Account calls, making the same checks
   * the real Host makes (pinned in apps/host managed-home.integration.test.ts):
   * the Account's EdDSA assertion against its live JWKS, every binding, the
   * setup code against the digest it booted with, one owner, replay.
   */
  function fakeHome(input: {
    readonly hostname: string;
    readonly boot: CloudComputerBootResponse;
    readonly deploymentId?: string;
    readonly hostInstanceId?: string;
    readonly privateKey?: KeyObject;
    readonly spki?: string;
  }) {
    const spki = input.spki ?? homeSpki;
    const privateKey = input.privateKey ?? homeKeys.privateKey;
    const origin = `https://${input.hostname}`;
    const document = HostDiscoveryDocumentSchema.parse({
      canonicalOrigin: origin,
      deploymentId: input.deploymentId ?? identity.deploymentId,
      hostInstanceId: input.hostInstanceId ?? "hst_00000000-0000-4000-8000-000000000020",
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" },
    });
    const authority = {
      document,
      publicKey: { algorithm: "Ed25519", spki },
      signature: sign(null, hostDiscoverySigningBytes(document), privateKey).toString("base64url"),
    };
    const state: {
      claims: number;
      receipt?: ManagedHomeClaimReceipt;
      owner?: string;
      hostCredential?: string;
    } = {
      claims: 0,
    };
    const answer = (status: number) => Response.json({ error: { status } }, { status });
    const fetch: typeof globalThis.fetch = async (target, init) => {
      const url = new URL(String(target));
      expect(url.origin).toBe(origin);
      if (url.pathname === "/.well-known/opensteer")
        return Response.json({
          kind: "personal",
          apiVersion: minimumHostApiVersion,
          currentApiVersion: hostApiVersion,
          authority,
          bootstrapMethods: ["oidc"],
          capabilities: [],
        });
      if (url.pathname !== managedHomeClaimPath) return answer(404);
      state.claims += 1;
      const request = ManagedHomeClaimRequestSchema.parse(JSON.parse(String(init?.body)));
      const jwks = await http({ method: "GET", url: "/api/auth/jwks" });
      let claims;
      try {
        const verified = await jwtVerify(request.assertion, createLocalJWKSet(jwks.json()), {
          algorithms: ["EdDSA"],
          audience: origin,
          issuer: publicOrigin.origin,
          maxTokenAge: "5m",
        });
        claims = ManagedHomeClaimClaimsSchema.parse(verified.payload);
      } catch {
        return answer(403);
      }
      if (
        claims.authority.deploymentId !== document.deploymentId ||
        claims.authority.hostKeyFingerprint !== hostKeyFingerprint(spki) ||
        claims.authority.canonicalOrigin !== origin ||
        claims.link.hostCredentialSha256 !==
          createHash("sha256").update(request.hostCredential).digest("base64url") ||
        digestSecret(request.setupCode) !== input.boot.setupCodeDigest
      )
        return answer(403);
      if (
        claims.claim.cloudComputerId !== input.boot.managedHome?.cloudComputerId ||
        claims.claim.generation !== input.boot.managedHome.generation
      )
        return answer(409);
      if (state.receipt)
        return state.owner === claims.sub ? Response.json(state.receipt) : answer(409);
      const receiptDocument = ManagedHomeClaimReceiptDocumentSchema.parse({
        purpose: "opensteer-managed-home-claim-receipt",
        documentVersion: 1,
        account: { issuer: publicOrigin.origin, subject: claims.sub },
        authority: {
          canonicalOrigin: origin,
          deploymentId: document.deploymentId,
          hostInstanceId: document.hostInstanceId,
          hostKeyFingerprint: hostKeyFingerprint(spki),
        },
        claim: claims.claim,
        linkGeneration: claims.link.generation,
        hostCredentialSha256: claims.link.hostCredentialSha256,
        claimedAt: new Date().toISOString(),
      });
      state.receipt = ManagedHomeClaimReceiptSchema.parse({
        document: receiptDocument,
        publicKey: { algorithm: "Ed25519", spki },
        signature: sign(
          null,
          managedHomeClaimReceiptSigningBytes(receiptDocument),
          privateKey,
        ).toString("base64url"),
      });
      state.owner = claims.sub;
      state.hostCredential = request.hostCredential;
      return Response.json(state.receipt);
    };
    return { fetch, state };
  }
  const google = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let provisionerToken: string;
  let listener: URL;
  const lease = randomUUID();
  const leaseHeaders = () => ({
    authorization: `Bearer ${provisionerToken}`,
    [cloudComputerLeaseHeader]: lease,
  });

  async function http(input: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    payload?: unknown;
    redirect?: RequestInit["redirect"];
  }) {
    const headers = new Headers(input.headers);
    if (input.payload !== undefined && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    const response = await fetch(new URL(input.url, listener), {
      method: input.method,
      redirect: input.redirect ?? "follow",
      headers,
      ...(input.payload === undefined
        ? {}
        : {
            body: typeof input.payload === "string" ? input.payload : JSON.stringify(input.payload),
          }),
    });
    const body = await response.text();
    return {
      statusCode: response.status,
      body,
      headers: Object.fromEntries(response.headers),
      json: () => JSON.parse(body),
    };
  }

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
    const keys = createLocalJWKSet({
      keys: [{ ...(await exportJWK(google.publicKey)), kid: "gke", alg: "RS256" }],
    });
    const deploymentTransfers = new DeploymentTransferService(database, {
      backups: deploymentBackups,
      operationKey: Buffer.alloc(32, 9).toString("base64url"),
      issuer: publicOrigin,
      now: () => now,
      cloudComputers: cloudComputerTransfers(() => kickBilling(), cipher),
      settleConnectHandoff: (deploymentId) => connectLifecycle.settleHandoff(deploymentId),
      freshBoot: async (computerId) => {
        await cloud.mutate(computerId as CloudComputerId, "reissue");
      },
    });
    app = await createControlPlaneServer(
      {
        auth,
        authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
        connectLifecycle,
        mainComputer: {
          lease: new MainComputerLeaseStore(database, {
            now: () => now,
            openTransfer: leaseTransfer,
          }),
          backups: deploymentBackups,
          transfers: deploymentTransfers,
        },
        cloudComputers: {
          store: cloud,
          kickBootstrap,
          kickBilling,
          stripeWebhookSecret: webhookSecret,
          verifyProvisioner: googleServiceAccountVerifier({
            audience: publicOrigin.origin,
            email: provisionerEmail,
            keys,
          }),
        },
        portalOrigin,
        publicOrigin,
        store: new ControlPlaneStore(database, publicOrigin, { portalOrigin }),
      },
      { logger: { level: "error", stream: { write: (line: string) => logs.push(line) } } },
    );
    provisionerToken = await workloadToken(provisionerEmail);
    listener = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  });

  beforeEach(async () => {
    await resetManagedCloudTables(database);
    await database
      .deleteFrom("deployments")
      .where("id", "=", DeploymentIdSchema.parse(identity.deploymentId))
      .execute();
    await database.deleteFrom("deploymentBackupPurges").execute();
    backupStorage.objects.clear();
    backupStorage.uploads.clear();
    claimErrors.length = 0;
    checkout.mockClear();
    eraseKey.mockReset().mockImplementation(vault.destroy);
    purge.mockReset().mockResolvedValue(true);
    stripe.subscription.mockClear();
    stripe.portal.mockClear();
    stripe.cancel.mockClear();
    stripe.validatePortal.mockReset().mockResolvedValue(undefined);
    stripe.expireCheckout.mockClear();
    stripe.refundCheckout.mockReset().mockResolvedValue(true);
    stripe.deleteIdleCustomer.mockReset().mockResolvedValue(undefined);
    billingAttention.mockClear();
    stripe.findCheckout.mockReset().mockResolvedValue(undefined);
    stripe.validateOffer.mockReset().mockResolvedValue(undefined);
    kickBootstrap.mockClear();
    kickBilling.mockClear();
    logs.length = 0;
    now = new Date();
    await cloud.checkOffer();
    await cloud.addBackupTarget({
      endpoint: "https://s3.example.test",
      bucket: "test-backups",
      prefix: "first",
      accessKeyId: "access-a",
      secretAccessKey: "secret-a",
    });
    await cloud.addBackupTarget({
      endpoint: "https://s3.example.test",
      bucket: "test-backups",
      prefix: "second",
      accessKeyId: "access-b",
      secretAccessKey: "secret-b",
    });
    expect(
      (
        await http({
          method: "POST",
          url: cloudComputerLeasePath,
          headers: leaseHeaders(),
          payload: { holder: lease, poolNetwork: "10.40.0.0/20" },
        })
      ).statusCode,
    ).toBe(200);
  });

  afterAll(async () => {
    await app?.close();
    await Promise.all([database.destroy(), other.destroy()]);
  });

  async function workloadToken(email: string) {
    return new SignJWT({ email, email_verified: true })
      .setProtectedHeader({ alg: "RS256", kid: "gke" })
      .setIssuer("https://accounts.google.com")
      .setAudience(publicOrigin.origin)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(google.privateKey);
  }

  async function createAccount() {
    const id = ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`);
    await database
      .insertInto("users")
      .values({
        id,
        displayName: "Cloud tester",
        email: `${id}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      })
      .executeTakeFirst();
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

  async function webhook(
    type: string,
    object: unknown,
    id = `evt_${randomUUID().replaceAll("-", "")}`,
  ) {
    const body = JSON.stringify({ id, type, data: { object } });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", webhookSecret)
      .update(`${timestamp}.${body}`)
      .digest("hex");
    return http({
      method: "POST",
      url: cloudComputerStripeWebhookPath,
      payload: body,
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${timestamp},v1=${signature}`,
      },
    });
  }

  function purchase(accountId: ControlPlaneAccountId) {
    const requestId = randomUUID();
    const key = requestId.replaceAll("-", "");
    const checkoutId = `cs_test_${key}`;
    const customer = `cus_${key}`;
    const subscription = `sub_${key}`;
    const metadata = { account_id: accountId, request_id: requestId };
    const details = {
      id: subscription,
      customer,
      status: "active",
      latest_invoice: { status: "paid", attempt_count: 1 },
      metadata,
      items: {
        has_more: false,
        data: [{ quantity: 1, price: { id: "price_1", currency: "usd" } }],
      },
    } satisfies StripeSubscription;
    byRequest.set(requestId, checkoutId);
    subscriptions.set(subscription, details);
    return {
      requestId,
      details,
      subscription,
      customer,
      session: {
        id: checkoutId,
        mode: "subscription",
        client_reference_id: accountId,
        metadata,
        subscription,
        customer,
        payment_status: "paid",
        currency: "usd",
      },
    };
  }

  async function buy(existing?: Awaited<ReturnType<typeof createAccount>>) {
    const account = existing ?? (await createAccount());
    const order = purchase(account.id);
    const response = await http({
      method: "POST",
      url: accountCloudComputerCheckoutPath,
      headers: account.headers,
      payload: { requestId: order.requestId },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ url: checkoutUrl });
    expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    const id = (
      await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .where("tombstonedAt", "is", null)
        .executeTakeFirstOrThrow()
    ).id;
    return { account, order, id };
  }

  async function getDesired(id: CloudComputerDesired["id"], provider?: "google") {
    const response = await http({
      method: "GET",
      url: provider
        ? `${cloudComputersDesiredPath}?provider=${provider}`
        : cloudComputersDesiredPath,
      headers: leaseHeaders(),
    });
    expect(response.statusCode, response.body).toBe(200);
    return CloudComputerDesiredResponseSchema.parse(response.json()).computers.find(
      (computer) => computer.id === id,
    );
  }

  function report(computer: CloudComputerDesired, patch: Partial<CloudComputerReport> = {}) {
    return http({
      method: "POST",
      url: cloudComputerStatusPath(computer.id),
      headers: leaseHeaders(),
      payload: {
        id: computer.id,
        generation: computer.generation,
        revision: computer.revision,
        phase: "ready",
        providerServerId: 7,
        ipv4: "192.0.2.7",
        ipv6: null,
        observedIdentity: identity,
        lastError: null,
        ...patch,
      },
    });
  }

  function boot(computer: CloudComputerDesired, token = computer.bootstrapToken, id = computer.id) {
    return http({
      method: "POST",
      url: cloudComputerBootPath(id),
      payload: { hostname: computer.hostname, bootstrapToken: token },
    });
  }

  function complete(computer: CloudComputerDesired, observed = identity) {
    return http({
      method: "POST",
      url: cloudComputerBootCompletePath(computer.id),
      payload: {
        hostname: computer.hostname,
        bootstrapToken: computer.bootstrapToken,
        identity: observed,
      },
    });
  }
  async function bootable(computer: CloudComputerDesired) {
    expect(
      (await report(computer, { phase: "provisioning", observedIdentity: null })).json(),
    ).toEqual({ recorded: true });
    return CloudComputerBootResponseSchema.parse((await boot(computer)).json());
  }

  function requestAs(
    account: Awaited<ReturnType<typeof createAccount>>,
    method: string,
    url: string,
    payload?: unknown,
  ) {
    return http({
      method,
      url,
      headers: account.headers,
      ...(payload !== undefined ? { payload } : {}),
    });
  }

  it("reports only observed preparation, location, Home identity, egress and Stripe renewal facts", async () => {
    const { id, account, order } = await buy();
    const path = accountCloudComputerPath(id);
    const read = async () => {
      const response = await requestAs(account, "GET", path);
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const steps = (machine: string, opensteer: string, claim: string) => [
      { id: "payment", state: "done" },
      { id: "machine", state: machine },
      { id: "opensteer", state: opensteer },
      { id: "claim", state: claim },
    ];
    const initial = await read();
    expect(initial).toMatchObject({
      status: "preparing",
      region: { id: "us-central1-a", label: "Council Bluffs, IA" },
      steps: steps("current", "pending", "pending"),
    });
    for (const key of ["deploymentId", "egressAddress", "renewsAt", "lastBackupAt"])
      expect(initial).not.toHaveProperty(key);

    const endpoint = await cloud.addEgressEndpoint({
      url: "https://proxy.example.test:8443",
      username: "user",
      password: "test-password",
    });
    const preparing = (await getDesired(id))!;
    const install = await bootable(preparing);
    const booted = await read();
    // Its browser's egress is its pool host's to ask for, not its Home's boot.
    expect(booted).toMatchObject({
      status: "preparing",
      egress: "pending",
      steps: steps("done", "current", "pending"),
    });
    expect(booted).not.toHaveProperty("deploymentId");
    expect(booted).not.toHaveProperty("egressAddress");

    expect((await complete(preparing)).statusCode).toBe(200);
    expect(await cloud.assignEgress(id)).toMatchObject({ endpointId: endpoint });
    expect(await read()).toMatchObject({ egress: "assigned" });
    expect(await read()).not.toHaveProperty("egressAddress");
    await expect(cloud.setEgressAddress(endpoint, "proxy.example.test")).rejects.toThrow(
      "Invalid browser egress address",
    );
    await cloud.setEgressAddress(endpoint, "203.0.113.5");
    expect((await read()).egressAddress).toBe("203.0.113.5");
    await cloud.setEgressAddress(endpoint, null);
    expect(await read()).not.toHaveProperty("egressAddress");
    expect(await read()).toMatchObject({
      status: "preparing",
      deploymentId: identity.deploymentId,
      steps: steps("done", "current", "pending"),
    });
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    expect(await read()).toMatchObject({
      status: "preparing",
      steps: steps("done", "done", "current"),
    });
    const home = fakeHome({ hostname: preparing.hostname, boot: install });
    expect(await claimer(home.fetch).runOnce()).toBe(1);

    const period = Math.floor(now.getTime() / 1000) + 3600;
    const stripePeriod = (current_period_end: number) => ({
      ...order.details,
      items: { has_more: false, data: [{ ...order.details.items.data[0]!, current_period_end }] },
    });
    subscriptions.set(order.subscription, stripePeriod(period));
    expect(
      (await webhook("customer.subscription.updated", { id: order.subscription })).statusCode,
    ).toBe(200);
    const ready = await read();
    expect(ready).toMatchObject({
      status: "ready",
      deploymentId: identity.deploymentId,
      renewsAt: new Date(period * 1000).toISOString(),
    });
    expect(ready).not.toHaveProperty("steps");

    subscriptions.set(order.subscription, stripePeriod(period + 3600));
    const billingErrors = vi.fn();
    await cloud.reconcileBilling(billingErrors);
    expect(billingErrors).not.toHaveBeenCalled();
    const listed = await requestAs(account, "GET", accountCloudComputersPath);
    expect(listed.json().computers).toMatchObject([
      {
        id,
        deploymentId: identity.deploymentId,
        renewsAt: new Date((period + 3600) * 1000).toISOString(),
      },
    ]);
    subscriptions.set(order.subscription, {
      ...stripePeriod(period + 3600),
      cancel_at_period_end: true,
    });
    expect(
      (await webhook("customer.subscription.updated", { id: order.subscription })).statusCode,
    ).toBe(200);
    expect(await read()).not.toHaveProperty("renewsAt");
  });

  it("returns distinct client reasons for purchase refusals and billing trouble", async () => {
    const { id, account, order } = await buy();
    const checkoutFor = (buyer: typeof account) =>
      requestAs(buyer, "POST", accountCloudComputerCheckoutPath, { requestId: randomUUID() });
    const duplicate = await checkoutFor(account);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({
      error: {
        reason: "cloud-computer-already-exists",
        message: "You already have a Cloud Computer subscription.",
      },
    });

    await buy();
    const buyer = await createAccount();
    const atCapacity = await checkoutFor(buyer);
    expect(atCapacity.statusCode).toBe(503);
    expect(atCapacity.json()).toMatchObject({
      error: {
        reason: "cloud-computer-no-capacity",
        message: "Cloud Computer checkout is not available right now",
      },
    });
    stripe.validateOffer.mockRejectedValueOnce(new Error("Invalid offer"));
    await expect(cloud.checkOffer()).rejects.toThrow("Invalid offer");
    const salesClosed = await checkoutFor(buyer);
    expect(salesClosed.statusCode).toBe(503);
    expect(salesClosed.json()).toMatchObject({
      error: {
        reason: "cloud-computer-sales-not-open",
        message: "Cloud Computer checkout is not available right now",
      },
    });

    subscriptions.set(order.subscription, { ...order.details, status: "past_due" });
    expect(
      (await webhook("invoice.payment_failed", { subscription: order.subscription })).statusCode,
    ).toBe(200);
    const billed = await requestAs(account, "GET", accountCloudComputerPath(id));
    expect(billed.json()).toMatchObject({
      status: "suspended",
      reason: "Your subscription needs attention.",
      reasonCode: "cloud-computer-billing-problem",
    });
  });

  it("mounts every Cloud Computer route in the production Fastify composition", async () => {
    const prefix = "/v1/cloud-computers";
    const account = accountCloudComputersPath;
    for (const [method, url] of [
      ["GET", `${prefix}/desired`],
      ["POST", `${prefix}/lease`],
      ["POST", `${prefix}/:id/check`],
      ["POST", `${prefix}/:id/status`],
      ["POST", `${prefix}/:id/boot`],
      ["POST", `${prefix}/:id/boot-complete`],
      ["POST", cloudComputerStripeWebhookPath],
      ["GET", account],
      ["GET", `${account}/:id`],
      ["DELETE", `${account}/:id`],
      ["POST", `${account}/:id/suspend`],
      ["POST", `${account}/:id/resume`],
      ["POST", accountCloudComputerCheckoutPath],
      ["POST", accountCloudComputerBillingPortalPath],
    ] as const)
      expect(app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    expect(app.hasRoute({ method: "POST", url: `${prefix}/:id/bootstrap` })).toBe(false);
    const denied = await http({ method: "GET", url: cloudComputersDesiredPath });
    expect(denied.statusCode).toBe(401);
    const competing = await http({
      method: "POST",
      url: cloudComputerLeasePath,
      headers: leaseHeaders(),
      payload: { holder: randomUUID(), poolNetwork: "10.40.0.0/20" },
    });
    expect(competing.statusCode).toBe(409);
  });

  it("runs checkout through the real reconciler, boot configuration, readiness, suspend, resume and tombstone", async () => {
    const { account, order, id } = await buy();
    const first = await getDesired(id);
    let server:
      | {
          id: number;
          generation: number;
          status: "off" | "running";
          ipv4: string;
          ipv6: null;
          firewalls: readonly [];
        }
      | undefined;
    let records = false;
    let discovers = true;
    // The provider's next read fails with this; a newer generation appears beside this one.
    let findFails: Error | undefined;
    let newerGeneration = false;
    // The next report is delivered twice: a retried request whose first copy landed.
    let duplicate = false;
    // Every report the provisioner sent, and the provider's answer to the next create.
    const sent: CloudComputerReport[] = [];
    let createRefusal: Error | undefined;
    // The shared firewall step refused for the whole stack while this is set (an IAM change).
    let firewallRefused = false;
    let bootCount = 0;
    let booted: CloudComputerBootResponse | undefined;
    const provider = {
      ensureFirewall: async () => {
        if (firewallRefused) throw new RemoteRequestError("Google Compute Engine", 403);
        return 1;
      },
      ensureFirewallAttached: async () => true,
      listManaged: async () => [],
      find: async () => {
        const failure = findFails;
        findFails = undefined;
        if (failure) throw failure;
        if (!server) return [];
        return newerGeneration
          ? [server, { ...server, id: 8, generation: server.generation + 1 }]
          : [server];
      },
      create: async ({ generation, userData }: { generation: number; userData: string }) => {
        const refusal = createRefusal;
        createRefusal = undefined;
        if (refusal) throw refusal;
        expect(first?.bootstrapToken).toBeTruthy();
        expect(userData).toContain(first!.bootstrapToken!);
        server = { id: 7, generation, status: "off", ipv4: "192.0.2.7", ipv6: null, firewalls: [] };
        return server;
      },
      describe: async () => server,
      powerOn: async () => {
        if (!bootCount++) {
          const response = await boot(first!);
          expect(response.statusCode, response.body).toBe(200);
          booted = CloudComputerBootResponseSchema.parse(response.json());
          expect(booted).toMatchObject({
            hostname: first!.hostname,
            accountOrigin: publicOrigin.origin,
            // The account's portal, which the Home's own pages link to (Add a device).
            portalOrigin: portalOrigin.origin,
            release: { version: "1.2.3" },
            // What the Home needs to accept its Account-bound claim and Account sign-in.
            managedHome: {
              cloudComputerId: first!.id,
              generation: first!.generation,
              oidc: { clientId: expect.stringMatching(/^occ_/u) },
            },
          });
        }
        server = { ...server!, status: "running" };
      },
      powerOff: async () => {
        server = { ...server!, status: "off" };
      },
      delete: async () => {
        server = undefined;
      },
    };
    const dns = {
      listManaged: async () => [],
      ensureRecords: async () => {
        records = true;
      },
      removeRecords: async () => {
        records = false;
      },
    };
    const { accountClient } = await vi.importActual<{
      accountClient: (
        origin: URL,
        token: () => Promise<string>,
        http: { timeoutMs: number },
        holder: string,
        provider?: "google",
        poolNetwork?: string,
      ) => {
        desired: (signal: AbortSignal) => Promise<readonly CloudComputerDesired[]>;
        report: (report: CloudComputerReport, signal: AbortSignal) => Promise<boolean>;
      };
    }>("../../../home-provisioner/src/account.js");
    const { RemoteRequestError, ProviderWriteRejected } = await vi.importActual<{
      RemoteRequestError: new (service: string, status: number) => Error;
      ProviderWriteRejected: new (original: Error) => Error;
    }>("../../../home-provisioner/src/http.js");
    const client = accountClient(
      listener,
      async () => provisionerToken,
      { timeoutMs: 5000 },
      lease,
      undefined,
      "10.40.0.0/20",
    );
    const options = {
      account: {
        ...client,
        report: async (report: CloudComputerReport, signal: AbortSignal) => {
          sent.push(report);
          const recorded = await client.report(report, signal);
          if (duplicate) {
            duplicate = false;
            await client.report(report, signal);
          }
          return recorded;
        },
      },
      provider,
      dns,
      discover: async () => (discovers ? identity : undefined),
      accountOrigin: publicOrigin,
      image: "image",
      defaultRegion: "us-central1-a",
      defaultServerType: "e2-standard-4",
      concurrency: 1,
      readinessTimeoutMs: 10 * 60_000,
      now: () => now.getTime(),
    };
    const { Reconciler } = await vi.importActual<{
      Reconciler: new (input: typeof options) => { pass: (signal: AbortSignal) => Promise<void> };
    }>("../../../home-provisioner/src/reconcile.js");
    const reconciler = new Reconciler(options);
    const pass = () => reconciler.pass(new AbortController().signal);
    const path = accountCloudComputerPath(id);
    const read = () => http({ method: "GET", url: path, headers: account.headers });
    const mutation = (action: string) =>
      http({ method: "POST", url: `${path}/${action}`, headers: account.headers });
    expect((await read()).json()).toMatchObject({ status: "preparing" });
    // A create the provider refused (a 400) fails the computer, and pages at once (Q2); the next
    // pass creates it.
    createRefusal = new ProviderWriteRejected(new RemoteRequestError("Google Compute Engine", 400));
    await pass();
    expect(createRefusal).toBeUndefined();
    expect(
      (await cloud.watch(30 * 60_000)).filter(
        (finding) => finding.event === "account.cloud_computer.not_ready",
      ),
    ).toEqual([
      expect.objectContaining({ computerId: id, phase: "failed", code: "provider-failed" }),
    ]);
    await pass();
    expect(records).toBe(true);
    expect(kickBootstrap).not.toHaveBeenCalled();
    expect((await complete(first!)).json()).toEqual({ completed: true });
    await pass();
    // Running is not ready: nobody can sign in until the Home is claimed for its Account.
    expect((await read()).json()).toMatchObject({ status: "preparing" });
    expect(kickBootstrap).toHaveBeenCalledOnce();
    await expect(directory.listDeployments(account.id)).resolves.toEqual([]);
    const home = fakeHome({ hostname: first!.hostname, boot: booted! });
    expect(await claimer(home.fetch).runOnce()).toBe(1);
    expect(claimErrors).toEqual([]);
    expect(home.state.owner).toBe(account.id);
    // Its address is its Opensteer's stable one, never the VM's own hostname.
    expect((await read()).json()).toMatchObject({
      status: "ready",
      address: `https://connect-${identity.deploymentId.slice("dep_".length)}.connect.test.invalid`,
      egress: "pending",
    });
    // Its owner's devices list it as a Mac is listed: routed, linked to their Account, reached at
    // its Connect route once its Host turns Connect on.
    await expect(directory.listDeployments(account.id)).resolves.toMatchObject([
      {
        id: identity.deploymentId,
        reachability: "routed",
        accountLink: { subject: account.id },
        connectRoute: null,
        authorityEnvelope: {
          document: {
            canonicalOrigin: `https://${first!.hostname}`,
            deploymentShape: { kind: "personal" },
          },
        },
      },
    ]);
    await expect(
      database
        .selectFrom("oauthClients")
        .select(["clientId", "redirectUris", "userId"])
        .where("clientId", "=", booted!.managedHome!.oidc.clientId)
        .executeTakeFirst(),
    ).resolves.toMatchObject({
      redirectUris: [`https://${first!.hostname}/v1/auth/oidc/callback`],
      userId: account.id,
    });
    expect(await claimer(home.fetch).runOnce()).toBe(0);
    expect(records).toBe(true);
    expect((await getDesired(id))?.observedIdentity).toEqual(identity);
    expect((await boot(first!)).statusCode).toBe(401);
    // Case a through the real provisioner: ready for 23 minutes, then a 26-second restart in
    // which its discovery misses once. It read the desired state while the computer was still
    // ready, so it judged its ten-minute deadline by the clock of the attempt before (V1). The
    // account records that first report as booting and starts this outage's clocks: never failed,
    // never a page, never a set-up failure on its owner's page.
    const notReady = async () =>
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.not_ready",
      );
    const clocks = () =>
      database
        .selectFrom("cloudComputers")
        .select(["phase", "lastError", "readinessStartedAt", "downAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const logged = logs.length;
    now = new Date(now.getTime() + 23 * 60_000);
    discovers = false;
    // And that first report is delivered twice: the second copy, judged against the attempt
    // before this outage, changes nothing (P1).
    duplicate = true;
    await pass();
    expect(duplicate).toBe(false);
    expect(await clocks()).toEqual({
      phase: "booting",
      lastError: null,
      readinessStartedAt: now,
      downAt: now,
    });
    expect(await notReady()).toEqual([]);
    expect((await read()).json()).not.toMatchObject({ status: "failed" });
    now = new Date(now.getTime() + 26_000);
    expect(await notReady()).toEqual([]);
    discovers = true;
    await pass();
    expect(await clocks()).toMatchObject({ phase: "ready", downAt: null });
    expect(await notReady()).toEqual([]);
    expect(
      logs
        .slice(logged)
        .filter(
          (line) => line.includes("account.cloud_computer.setup_failed") && line.includes(id),
        ),
    ).toEqual([]);
    // A copy of that first report arriving now, after the computer is ready again: it names an
    // attempt that is over and changes nothing, and nothing pages thirty minutes on (Q1).
    const firstNews = sent.find(
      ({ lastError }) =>
        lastError === "The Cloud Computer did not become ready before its deadline.",
    )!;
    expect(firstNews.judgedReadinessStartedAt).toBeDefined();
    expect(await client.report(firstNews, new AbortController().signal)).toBe(true);
    expect(await clocks()).toMatchObject({ phase: "ready", downAt: null });
    now = new Date(now.getTime() + 30 * 60_000);
    expect(await notReady()).toEqual([]);
    expect((await read()).json()).toMatchObject({ status: "ready" });
    // A second outage, and no pass between its first report and ten real minutes in: the deadline
    // then names this outage's attempt, so it is sent though it reads like the stale one before,
    // and it fails the computer and pages at ten minutes, not thirty (P1).
    now = new Date(now.getTime() + 23 * 60_000);
    discovers = false;
    await pass();
    expect(await clocks()).toMatchObject({ phase: "booting", readinessStartedAt: now });
    now = new Date(now.getTime() + 10 * 60_000);
    await pass();
    expect(await clocks()).toMatchObject({
      phase: "failed",
      lastError: "The Cloud Computer did not become ready before its deadline.",
    });
    expect(await notReady()).toEqual([
      expect.objectContaining({ computerId: id, phase: "failed", code: "readiness-timeout" }),
    ]);
    discovers = true;
    await pass();
    expect(await clocks()).toMatchObject({ phase: "ready", lastError: null });
    // A provider read that failed (a 503) says nothing of the computer: nothing is reported, it
    // stays ready, nothing pages, and its owner's page never says its set-up failed (P2).
    findFails = new RemoteRequestError("Google Compute Engine", 503);
    await pass();
    expect(findFails).toBeUndefined();
    expect(await clocks()).toMatchObject({ phase: "ready", lastError: null });
    expect(await notReady()).toEqual([]);
    expect((await read()).json()).toMatchObject({ status: "ready" });
    // The firewall step every computer shares, refused (403) for the whole stack: the stack's
    // problem, not this computer's, which is still read and reported as it is: ready, and
    // nothing pages (Q3, Q4).
    firewallRefused = true;
    await pass();
    expect(await clocks()).toMatchObject({ phase: "ready", lastError: null });
    expect(await notReady()).toEqual([]);
    // And while it stays refused, a machine that stopped is still reported, so its outage begins
    // and the watch pages it by the ordinary clocks (Q4).
    server = { ...server!, status: "off" };
    discovers = false;
    await pass();
    expect(await clocks()).toMatchObject({ phase: "booting", downAt: now });
    now = new Date(now.getTime() + 31 * 60_000);
    expect(await notReady()).toEqual([
      expect.objectContaining({ computerId: id, phase: "booting" }),
    ]);
    firewallRefused = false;
    discovers = true;
    await pass();
    expect(await clocks()).toMatchObject({ phase: "ready", lastError: null });
    // Evidence of a terminal state still fails it, and pages at once.
    newerGeneration = true;
    await pass();
    expect(await clocks()).toMatchObject({
      phase: "failed",
      lastError: "The provider has a newer Cloud Computer generation.",
    });
    expect(await notReady()).toEqual([
      expect.objectContaining({ computerId: id, phase: "failed", code: "newer-generation" }),
    ]);
    newerGeneration = false;
    await pass();
    expect((await read()).json()).toMatchObject({ status: "ready" });
    expect((await mutation("suspend")).statusCode).toBe(200);
    expect((await mutation("resume")).statusCode).toBe(200);
    await pass();
    expect((await read()).json()).toMatchObject({ status: "ready" });
    expect((await mutation("suspend")).statusCode).toBe(200);
    await pass();
    expect(server?.status).toBe("off");
    expect(records).toBe(false);
    expect((await read()).json()).toMatchObject({
      status: "suspended",
      reason: "You suspended this Cloud Computer.",
    });
    expect((await mutation("resume")).statusCode).toBe(200);
    await pass();
    expect((await read()).json()).toMatchObject({ status: "ready" });
    expect(
      (
        await http({
          method: "POST",
          url: accountCloudComputerBillingPortalPath,
          headers: account.headers,
        })
      ).json(),
    ).toEqual({ url: portalUrl });
    expect(stripe.portal).toHaveBeenCalledOnce();
    const [customer, returnUrl, configuration] = stripe.portal.mock.calls[0]!;
    expect(configuration).toBe("bpc_cloud");
    expect(customer).toBe(order.customer);
    expect(returnUrl).toBeUndefined();
    expect(
      (
        await http({
          method: "DELETE",
          url: path,
          headers: account.headers,
          payload: { confirmation: id },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await http({
          method: "DELETE",
          url: path,
          headers: account.headers,
          payload: { confirmation: cloudComputerDeleteConfirmation(id) },
        })
      ).statusCode,
    ).toBe(200);
    expect((await getDesired(id))?.state).toBe("deleted");
    await pass();
    expect(server).toBeUndefined();
    expect(records).toBe(false);
    expect(await getDesired(id)).toBeUndefined();
    expect((await read()).json()).toMatchObject({ status: "deleted" });
    // A deleted Cloud Computer leaves no listing and no sign-in client behind.
    await expect(directory.listDeployments(account.id)).resolves.toEqual([]);
    await expect(
      database
        .selectFrom("oauthClients")
        .select("clientId")
        .where("clientId", "=", booted!.managedHome!.oidc.clientId)
        .execute(),
    ).resolves.toEqual([]);
    expect(
      (
        await database
          .selectFrom("cloudComputers")
          .select("tombstonedAt")
          .where("id", "=", id)
          .executeTakeFirst()
      )?.tombstonedAt,
    ).toBeInstanceOf(Date);

    // A new purchase while the shared firewall step is refused: no machine can be created for
    // it, so it is reported provisioning, fails at its ten-minute deadline and pages (Q4).
    const next = await buy();
    firewallRefused = true;
    await pass();
    const phaseOf = async () =>
      await database
        .selectFrom("cloudComputers")
        .select(["phase", "lastError"])
        .where("id", "=", next.id)
        .executeTakeFirstOrThrow();
    expect(await phaseOf()).toEqual({ phase: "provisioning", lastError: null });
    expect(server).toBeUndefined();
    now = new Date(now.getTime() + 10 * 60_000);
    await pass();
    expect(await phaseOf()).toEqual({
      phase: "failed",
      lastError: "The Cloud Computer did not become ready before its deadline.",
    });
    expect(
      (await cloud.watch(30 * 60_000)).filter(
        (finding) => finding.event === "account.cloud_computer.not_ready",
      ),
    ).toEqual([
      expect.objectContaining({
        computerId: next.id,
        phase: "failed",
        code: "readiness-timeout",
      }),
    ]);
  });

  it("replays checkout requests and events, fences one live computer and honors billing without undoing manual suspension", async () => {
    const { account, order, id } = await buy();
    const start = (requestId: string) =>
      http({
        method: "POST",
        url: accountCloudComputerCheckoutPath,
        headers: account.headers,
        payload: { requestId },
      });
    expect((await start(order.requestId)).json()).toEqual({ url: checkoutUrl });
    expect(checkout).toHaveBeenCalledOnce();
    expect((await start(randomUUID())).statusCode).toBe(409);
    expect(
      (await webhook("checkout.session.completed", order.session, "evt_replay")).statusCode,
    ).toBe(200);
    expect(
      (await webhook("checkout.session.completed", order.session, "evt_replay")).statusCode,
    ).toBe(200);
    const list = await http({
      method: "GET",
      url: accountCloudComputersPath,
      headers: account.headers,
    });
    expect(list.json()).toMatchObject({ computers: [{ id }], plan: config.plan });
    expect(
      await database
        .selectFrom("cloudComputerStripeEvents")
        .selectAll()
        .where("id", "=", "evt_replay")
        .execute(),
    ).toHaveLength(1);
    expect(stripe.subscription).toHaveBeenCalledOnce();

    const invoice = { parent: { subscription_details: { subscription: order.subscription } } };
    subscriptions.set(order.subscription, { ...order.details, status: "past_due" });
    expect((await webhook("invoice.payment_failed", invoice, "evt_failed")).statusCode).toBe(200);
    expect((await webhook("invoice.payment_failed", invoice, "evt_failed")).statusCode).toBe(200);
    expect(stripe.subscription).toHaveBeenCalledTimes(2);
    expect(await cloud.show(id)).toMatchObject({ status: "suspended" });
    subscriptions.set(order.subscription, order.details);
    expect((await webhook("invoice.paid", invoice)).statusCode).toBe(200);
    expect((await getDesired(id))?.state).toBe("active");
    await cloud.mutate(id, "suspend", account.id);
    expect((await webhook("invoice.paid", invoice)).statusCode).toBe(200);
    expect((await getDesired(id))?.state).toBe("suspended");
    await cloud.mutate(id, "resume", account.id);
    subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    expect(
      (await webhook("customer.subscription.deleted", { id: order.subscription })).statusCode,
    ).toBe(200);
    expect((await webhook("invoice.paid", invoice)).statusCode).toBe(200);
    expect((await getDesired(id))?.state).toBe("suspended");
    expect(await cloud.show(id)).toMatchObject({ reason: "Your subscription ended." });
  });

  it("starts boot expiry on server creation, fences revisions, and pins only boot-complete", async () => {
    const { account, id } = await buy();
    expect(
      (
        await http({
          method: "GET",
          url: cloudComputersDesiredPath,
          headers: {
            authorization: `Bearer ${await workloadToken("team@example.iam.gserviceaccount.com")}`,
          },
        })
      ).statusCode,
    ).toBe(403);
    const initial = (await getDesired(id))!;
    expect(initial.bootstrapToken).toBeTruthy();
    const denied = await boot(
      initial,
      initial.bootstrapToken,
      CloudComputerIdSchema.parse(`cc_${randomUUID()}`),
    );
    expect(denied.statusCode).toBe(401);
    expect(denied.body).not.toContain(initial.bootstrapToken!);
    expect((await boot(initial)).statusCode).toBe(401);
    expect((await report(initial)).json()).toEqual({ recorded: false });
    now = new Date(now.getTime() + 21 * 60_000);
    expect(await cloud.lease(lease, true, "10.40.0.0/20")).toBe(true);
    expect((await getDesired(id))?.bootstrapToken).toBe(initial.bootstrapToken);
    await cloud.mutate(id, "reissue");
    const first = (await getDesired(id))!;
    expect(first.generation).toBe(initial.generation);
    expect(first.bootstrapToken).not.toBe(initial.bootstrapToken);
    expect(
      (await report(initial, { phase: "provisioning", observedIdentity: null })).json(),
    ).toEqual({ recorded: false });

    const config = await bootable(first);
    expect((await boot(first)).json()).toEqual(config);
    expect((await getDesired(id))?.observedIdentity).toBeUndefined();
    expect((await report(first)).json()).toEqual({ recorded: false });
    expect((await complete(first)).json()).toEqual({ completed: true });
    expect((await complete(first)).json()).toEqual({ completed: true });
    expect(
      (await complete(first, { ...identity, hostKeyFingerprint: `sha256:${"b".repeat(43)}` }))
        .statusCode,
    ).toBe(401);
    expect((await boot(first)).statusCode).toBe(401);
    const pinned = (await getDesired(id))!;
    expect(pinned.observedIdentity).toEqual(identity);
    expect((await report(pinned)).json()).toEqual({ recorded: true });
    expect(
      (
        await report(pinned, {
          observedIdentity: { ...identity, hostKeyFingerprint: `sha256:${"b".repeat(43)}` },
        })
      ).statusCode,
    ).toBe(409);
    const setup = await cloud.setupCodeForReadyHome(id, pinned.generation);
    expect(digestSecret(setup!)).toBe(config.setupCodeDigest);
    expect(JSON.stringify(config)).not.toContain(setup!);
    expect(logs.join("")).not.toContain(first.bootstrapToken!);

    // Down again 50 ms after it became ready: the provisioner's deadline clock starts again with
    // this outage, never kept from the attempt before it. The watch's outage starts now; its run
    // of outages is the one the reissue began, 50 ms ago, since it was ready only 50 ms between.
    const reissuedAt = now;
    now = new Date(now.getTime() + 50);
    expect((await report(pinned, { phase: "booting" })).json()).toEqual({ recorded: true });
    expect((await getDesired(id))?.readinessStartedAt).toBe(now.toISOString());
    expect(
      await database
        .selectFrom("cloudComputers")
        .select(["downAt", "unstableSince"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ downAt: now, unstableSince: reissuedAt });
    expect((await getDesired(id))?.observedIdentity).toEqual(identity);

    await expect(cloud.mutate(id, "reissue")).rejects.toThrow("still working can only be replaced");
    await expect(cloud.mutate(id, "replace")).rejects.toThrow("no active Opensteer");
    // Record the claimed deployment and a completed backup so replace restores from it without
    // deleting the Deployment or its recovery backups.
    const depId = DeploymentIdSchema.parse(identity.deploymentId);
    await database
      .insertInto("deployments")
      .values({
        activeHostInstanceId: createId("hostInstance"),
        accountLink: null,
        authorityEnvelope: null,
        canonicalOrigin: `https://${pinned.hostname}`,
        createdAt: now,
        directoryGeneration: 1,
        hostKeyFingerprint: identity.hostKeyFingerprint,
        id: depId,
        lifecycle: "active",
        name: "Cloud Computer",
        oidcClientId: config.managedHome!.oidc.clientId,
        ownerAccountId: account.id,
        reachability: "canonical",
        updatedAt: now,
      })
      .execute();
    const backupId = `dbk_${randomUUID()}`;
    await database
      .insertInto("deploymentBackups")
      .values({
        id: backupId,
        deploymentId: depId,
        accountId: account.id,
        epoch: 1,
        archiveId: randomUUID(),
        quiesced: false,
        state: "completed",
        objectKey: `backups/${backupId}`,
        uploadId: null,
        wrappedKey: "wrapped-test-key",
        manifest: JSON.stringify({
          archiveId: randomUUID(),
          createdAt: now.toISOString(),
          quiesced: false,
          sourceEpoch: 1,
          hostVersion: "1.0.0",
          postgresMajor: 17,
          latestMigration: "0001_baseline",
        }),
        sizeBytes: 64,
        createdAt: now,
        completedAt: now,
      })
      .execute();
    await runCloudComputerOperator(cloud, ["replace", id]);
    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("id", "=", backupId)
        .executeTakeFirst(),
    ).toEqual({ id: backupId });
    expect(await database.selectFrom("deploymentBackupPurges").selectAll().execute()).toEqual([]);
    const replacement = (await getDesired(id))!;
    expect(replacement).toMatchObject({
      generation: pinned.generation + 1,
      previousProviderServerId: 7,
    });
    expect(replacement.restoreSnapshot).toBeUndefined();
    expect((await boot(replacement, first.bootstrapToken)).statusCode).toBe(401);
    const newConfig = await bootable(replacement);
    expect(newConfig.adoptsDeploymentId).toBe(depId);
    expect(newConfig.restoreSnapshot).toBeUndefined();
    now = new Date(now.getTime() + 21 * 60_000);
    expect((await boot(replacement)).statusCode).toBe(401);
    expect((await complete(replacement)).statusCode).toBe(401);
    // Older callers (Stable 0.1.808) that do not declare `understands=waiting-for-opensteer` see
    // `preparing`; callers that declare it see `waiting-for-opensteer`.
    expect((await requestAs(account, "GET", accountCloudComputerPath(id))).json()).toMatchObject({
      status: "preparing",
      adoptsDeploymentId: depId,
    });
    expect(
      (
        await requestAs(
          account,
          "GET",
          `${accountCloudComputerPath(id)}?understands=waiting-for-opensteer`,
        )
      ).json(),
    ).toMatchObject({
      status: "waiting-for-opensteer",
      adoptsDeploymentId: depId,
    });
    expect(
      (await requestAs(account, "GET", accountCloudComputersPath)).json().computers,
    ).toContainEqual(expect.objectContaining({ id, status: "preparing" }));
    expect(
      (
        await requestAs(
          account,
          "GET",
          `${accountCloudComputersPath}?understands=waiting-for-opensteer`,
        )
      ).json().computers,
    ).toContainEqual(expect.objectContaining({ id, status: "waiting-for-opensteer" }));
  });

  it("recovers a claim the Home committed from the Home's own receipt", async () => {
    const { account, id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    expect((await complete(computer)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    const home = fakeHome({ hostname: computer.hostname, boot: booted });
    let crash = true;
    const crashing = {
      claimDue: () => cloud.claimDue(),
      claimMaterial: (job: Parameters<typeof cloud.claimMaterial>[0]) => cloud.claimMaterial(job),
      deferClaim: (job: Parameters<typeof cloud.deferClaim>[0], at: Date) =>
        cloud.deferClaim(job, at),
      failClaim: (job: Parameters<typeof cloud.failClaim>[0], reason: string) =>
        cloud.failClaim(job, reason),
      recordClaim: async (...args: Parameters<typeof cloud.recordClaim>) => {
        if (crash) {
          crash = false;
          throw new Error("Account stopped before recording the claim");
        }
        return cloud.recordClaim(...args);
      },
    };
    // The Home committed its owner, then Account lost the answer.
    expect(await claimer(home.fetch, crashing).runOnce()).toBe(1);
    expect(home.state.owner).toBe(account.id);
    const first = home.state.receipt;
    expect((await cloud.show(id, account.id)).status).toBe("preparing");
    // Not due again until its backoff passes.
    expect(await claimer(home.fetch).runOnce()).toBe(0);
    // Its backoff elapses (moved, not waited for: the assertion is signed at the real time).
    await database
      .updateTable("cloudComputers")
      .set({ claimNextAt: new Date(now.getTime() - 1) })
      .where("id", "=", id)
      .execute();
    expect(await claimer(home.fetch).runOnce()).toBe(1);
    expect(claimErrors).toHaveLength(1);
    expect(home.state.claims).toBe(2);
    expect(home.state.receipt).toBe(first);
    expect(
      (
        await database
          .selectFrom("cloudComputers")
          .select("bootstrapReceipt")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).bootstrapReceipt,
    ).toEqual(first);
    expect((await cloud.show(id, account.id)).status).toBe("ready");
    await expect(directory.listDeployments(account.id)).resolves.toHaveLength(1);
  });

  it("never claims a Home whose identity differs from the one Account pinned", async () => {
    const { account, id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    expect((await complete(computer)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    const impostor = fakeHome({
      hostname: computer.hostname,
      boot: booted,
      deploymentId: "dep_00000000-0000-4000-8000-000000000099",
    });
    expect(await claimer(impostor.fetch).runOnce()).toBe(1);
    expect(impostor.state.claims).toBe(0);
    expect(await cloud.show(id, account.id)).toMatchObject({
      status: "needs_attention",
      reason: "Opensteer couldn’t add this Cloud Computer to your account. Contact support.",
    });
    expect(await claimer(impostor.fetch).runOnce()).toBe(0);
    await expect(directory.listDeployments(account.id)).resolves.toEqual([]);
    expect(await runCloudComputerOperator(cloud, ["show", id])).toMatchObject({
      claim: { error: "setup-failed", receiptAt: null },
    });
    await database
      .updateTable("cloudComputers")
      .set({ readinessStartedAt: new Date(now.getTime() - 61 * 60_000) })
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(await runCloudComputerOperator(cloud, ["claim-retry", id])).toEqual({ queued: true });
    const home = fakeHome({ hostname: computer.hostname, boot: booted });
    expect(await claimer(home.fetch).runOnce()).toBe(1);
    expect(home.state.owner).toBe(account.id);
    expect(await runCloudComputerOperator(cloud, ["show", id])).toMatchObject({
      claim: { error: null, receiptAt: expect.any(Date) },
      generation: computer.generation,
      readinessStartedAt: now,
    });
    await expect(runCloudComputerOperator(cloud, ["claim-retry", id])).rejects.toThrow(
      "no eligible failed claim",
    );
  });

  it("diagnoses a Home with operator list and show without printing boot secrets", async () => {
    const { account, id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    expect(booted.releaseManifestUrl).toBe(releaseManifestUrl);
    expect(booted.release.images.host).toMatch(/@sha256:/u);
    const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
    expect(await run("show", id)).toMatchObject({
      id,
      accountId: account.id,
      state: "active",
      phase: "provisioning",
      generation: computer.generation,
      revision: computer.revision,
      hostname: computer.hostname,
      providerServerId: "7",
      ipv4: "192.0.2.7",
      bootstrapExpiresAt: expect.any(Date),
      deletionRequestedAt: null,
    });
    expect((await complete(computer)).statusCode).toBe(200);
    const pinned = (await getDesired(id))!;
    expect((await report(pinned)).statusCode).toBe(200);
    const view = await run("show", id);
    expect(view).toMatchObject({
      phase: "ready",
      deploymentId: identity.deploymentId,
      hostKeyFingerprint: identity.hostKeyFingerprint,
      bootCompletedAt: expect.any(Date),
      claim: { error: null, receiptAt: null },
      lastError: null,
    });
    expect(await run("list")).toEqual([view]);
    const output = JSON.stringify(view);
    for (const secret of [
      computer.bootstrapToken,
      booted.managedHome?.oidc.clientSecret,
      booted.setupCodeDigest,
      booted.backup.password,
      booted.backup.secretAccessKey,
    ])
      expect(output).not.toContain(secret!);
    expect(cloudComputerOperatorUsage).toContain(
      "replace restores the newest completed Deployment backup",
    );
    stripe.cancel.mockRejectedValueOnce(new Error("Stripe is unreachable"));
    await run("delete", id);
    expect(await run("show", id)).toMatchObject({ deletionRequestedAt: expect.any(Date) });
  });

  it("lists reserved backup targets and removes released targets without permitting old prefixes", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: order.requestId,
        })
      ).statusCode,
    ).toBe(200);
    const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
    const pool = await cloud.listBackupTargets();
    const reserved = pool.find((target) => target.reserved)!;
    expect(await run("backup-list")).toContainEqual(
      expect.objectContaining({
        id: reserved.id,
        computerId: null,
        reservation: {
          accountId: account.id,
          requestId: order.requestId,
          stripeSessionId: order.session.id,
          expiresAt: expect.any(Date),
          paidAt: null,
        },
      }),
    );
    expect(JSON.stringify(pool)).not.toMatch(/secret-[ab]|access-[ab]|checkout\.stripe/u);
    await expect(run("backup-remove", reserved.id)).rejects.toThrow("reserved");
    expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    const id = (await cloud.listForAccount(account.id))[0]!.id;
    await expect(run("backup-remove", reserved.id)).rejects.toThrow("assigned");
    await run("delete", id);
    const deleting = (await getDesired(id))!;
    await report(deleting, {
      phase: "deleted",
      providerServerId: null,
      ipv4: null,
      observedIdentity: null,
    });
    expect(await run("backup-list")).toContainEqual(
      expect.objectContaining({
        id: reserved.id,
        needsRotation: true,
        reserved: false,
      }),
    );
    await expect(run("backup-remove", reserved.id)).rejects.toThrow("reserved");
    await cloud.reconcileBackupErasure(() => {
      throw new Error("Purge failed");
    });
    expect(await run("backup-remove", reserved.id)).toEqual({ removed: true });
    expect(await run("backup-list")).not.toContainEqual(
      expect.objectContaining({ id: reserved.id }),
    );
    await expect(
      cloud.addBackupTarget({
        endpoint: reserved.endpoint,
        bucket: reserved.bucket,
        prefix: reserved.prefix,
        accessKeyId: "new-key",
        secretAccessKey: "new-secret",
      }),
    ).rejects.toThrow();
  });

  it("reads Cloud Computer lastBackupAt and watch backup_overdue from completed deploymentBackups", async () => {
    const { account, id } = await buy();
    const current = (await getDesired(id))!;
    const booted = await bootable(current);
    expect((await complete(current)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    expect(
      await claimer(fakeHome({ hostname: current.hostname, boot: booted }).fetch).runOnce(),
    ).toBe(1);
    const depId = DeploymentIdSchema.parse(identity.deploymentId);
    const read = () => requestAs(account, "GET", accountCloudComputerPath(id));
    expect((await read()).json()).not.toHaveProperty("lastBackupAt");
    // Legacy 0.1.808 Cloud Computer Homes still post daily backup reports via backup.sh.
    const oidcAuth = `Basic ${Buffer.from(
      `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
    ).toString("base64")}`;
    expect(
      (
        await http({
          method: "POST",
          url: `/v1/cloud-computers/${id}/backup`,
          headers: { authorization: oidcAuth },
          payload: {
            completedAt: new Date(now.getTime() - 10_000).toISOString(),
            snapshotId: "01234567",
          },
        })
      ).statusCode,
    ).toBe(204);
    // Views and watch still read from completed deploymentBackups, not legacy cloud_computers.last_backup_at.
    expect((await read()).json()).not.toHaveProperty("lastBackupAt");

    // An uploading backup is not yet completed, so lastBackupAt stays absent.
    const uploadingId = `dbk_${randomUUID()}`;
    await database
      .insertInto("deploymentBackups")
      .values({
        id: uploadingId,
        deploymentId: depId,
        accountId: account.id,
        epoch: 1,
        archiveId: randomUUID(),
        quiesced: false,
        state: "uploading",
        objectKey: `backups/${uploadingId}`,
        uploadId: "upload-1",
        wrappedKey: "wrapped-test-key",
        manifest: null,
        sizeBytes: null,
        createdAt: now,
        completedAt: null,
      })
      .execute();
    expect((await read()).json()).not.toHaveProperty("lastBackupAt");

    // Once a Deployment backup completes, show, listForAccount, and watch read its timestamp.
    const firstCompletedAt = new Date(now.getTime() + 1_000);
    const firstBackupId = `dbk_${randomUUID()}`;
    await database
      .insertInto("deploymentBackups")
      .values({
        id: firstBackupId,
        deploymentId: depId,
        accountId: account.id,
        epoch: 1,
        archiveId: randomUUID(),
        quiesced: false,
        state: "completed",
        objectKey: `backups/${firstBackupId}`,
        uploadId: null,
        wrappedKey: "wrapped-test-key",
        manifest: JSON.stringify({
          archiveId: randomUUID(),
          createdAt: firstCompletedAt.toISOString(),
          quiesced: false,
          sourceEpoch: 1,
          hostVersion: "1.0.0",
          postgresMajor: 17,
          latestMigration: "0001_baseline",
        }),
        sizeBytes: 64,
        createdAt: firstCompletedAt,
        completedAt: firstCompletedAt,
      })
      .execute();
    expect((await read()).json()).toHaveProperty("lastBackupAt", firstCompletedAt.toISOString());
    expect(
      (await requestAs(account, "GET", accountCloudComputersPath)).json().computers,
    ).toContainEqual(expect.objectContaining({ id, lastBackupAt: firstCompletedAt.toISOString() }));

    // A healthy computer booted 40 hours ago with a completed deployment backup 2 hours ago is NOT overdue.
    const bootTime = now;
    now = new Date(bootTime.getTime() + 40 * 60 * 60_000);
    const recentCompletedAt = new Date(now.getTime() - 2 * 60 * 60_000);
    const recentBackupId = `dbk_${randomUUID()}`;
    await database
      .insertInto("deploymentBackups")
      .values({
        id: recentBackupId,
        deploymentId: depId,
        accountId: account.id,
        epoch: 1,
        archiveId: randomUUID(),
        quiesced: false,
        state: "completed",
        objectKey: `backups/${recentBackupId}`,
        uploadId: null,
        wrappedKey: "wrapped-test-key",
        manifest: JSON.stringify({
          archiveId: randomUUID(),
          createdAt: recentCompletedAt.toISOString(),
          quiesced: false,
          sourceEpoch: 1,
          hostVersion: "1.0.0",
          postgresMajor: 17,
          latestMigration: "0001_baseline",
        }),
        sizeBytes: 64,
        createdAt: recentCompletedAt,
        completedAt: recentCompletedAt,
      })
      .execute();
    expect((await read()).json()).toHaveProperty("lastBackupAt", recentCompletedAt.toISOString());
    expect(
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.backup_overdue",
      ),
    ).toEqual([]);

    // 37 hours after that newest completed backup, watch reports backup_overdue.
    now = new Date(recentCompletedAt.getTime() + 37 * 60 * 60_000);
    expect(
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.backup_overdue",
      ),
    ).toEqual([
      { event: "account.cloud_computer.backup_overdue", computerId: id, minutes: 37 * 60 },
    ]);
  });

  it("tells a booted Home the feed it updates from now, and nobody else", async () => {
    const { id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    const oidc = booted.managedHome!.oidc;
    const credentials = (secret: string) =>
      `Basic ${Buffer.from(`${oidc.clientId}:${secret}`).toString("base64")}`;
    const read = (authorization?: string) =>
      http({
        method: "GET",
        url: cloudComputerReleaseFeedPath(id),
        ...(authorization ? { headers: { authorization } } : {}),
      });
    // Not before its boot completed.
    expect((await read(credentials(oidc.clientSecret))).statusCode).toBe(401);
    expect((await complete(computer)).statusCode).toBe(200);
    const answer = await read(credentials(oidc.clientSecret));
    expect(answer.statusCode).toBe(200);
    expect(answer.headers["cache-control"]).toBe("no-store");
    // The account's feed as it is configured now, not the one the Home was born with, and the
    // recipe of its release: the installer and SHA-256 pinned in the account's own config.
    expect(CloudComputerReleaseFeedResponseSchema.parse(answer.json())).toEqual({
      releaseManifestUrl,
      portalOrigin: portalOrigin.origin,
      appHostSuffix: null,
      recipe: { url: "https://releases.example.test/install.sh", sha256: digest },
    });
    expect((await read()).statusCode).toBe(401);
    expect((await read(credentials("ocs_" + "A".repeat(43)))).statusCode).toBe(401);
    expect((await read(`Bearer ${computer.bootstrapToken}`)).statusCode).toBe(401);
  });

  it("omits appHostSuffix in desired and sends explicit null on boot/release-feed when no apps domain is configured, and emits <cc-label>.<appsDomain> when configured (M1, S5)", async () => {
    const { id } = await buy();
    const desiredDefault = (await getDesired(id))!;
    expect(desiredDefault.appHostSuffix).toBeUndefined();
    const bootedDefault = await bootable(desiredDefault);
    expect(bootedDefault.appHostSuffix).toBeNull();

    // With OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN configured, the same stored Home derives
    // <cc-label>.<appsDomain> in desired, boot, and release-feed without any DB migration.
    const separateConfig = { ...config, appsDomain: "home-apps.example.net" };
    const separateStore = new CloudComputerStore(database, {
      config: separateConfig,
      accountOrigin: publicOrigin,
      portalOrigin,
      cipher,
      stripe,
      now: () => now,
      backupKeyVault: vault,
      purgeBackupStep: purge,
    });
    const expectedSuffix = `${id.replace("_", "-")}.home-apps.example.net`;
    const separateDesired = (await separateStore.desired()).computers.find((c) => c.id === id)!;
    expect(separateDesired.appHostSuffix).toBe(expectedSuffix);
    const separateBoot = await separateStore.boot(id, {
      hostname: desiredDefault.hostname,
      bootstrapToken: desiredDefault.bootstrapToken!,
    });
    expect(CloudComputerBootResponseSchema.parse(separateBoot).appHostSuffix).toBe(expectedSuffix);

    expect((await complete(desiredDefault)).statusCode).toBe(200);
    const oidc = bootedDefault.managedHome!.oidc;
    const auth = `Basic ${Buffer.from(`${oidc.clientId}:${oidc.clientSecret}`).toString("base64")}`;
    const feedDefault = await http({
      method: "GET",
      url: cloudComputerReleaseFeedPath(id),
      headers: { authorization: auth },
    });
    expect(feedDefault.statusCode).toBe(200);
    expect(
      CloudComputerReleaseFeedResponseSchema.parse(feedDefault.json()).appHostSuffix,
    ).toBeNull();
    expect((await separateStore.releaseFeedForHome(id, auth)).appHostSuffix).toBe(expectedSuffix);
  });

  it("keeps each Cloud Computer's latest health report for its operator, and takes no report from anyone else", async () => {
    const { id } = await buy();
    const current = (await getDesired(id))!;
    const oidc = (await bootable(current)).managedHome!.oidc;
    const report: HomeHealthReport = {
      schema: 1,
      home: "cloud-computer",
      version: "1.4.0",
      disk: "70-85",
      services: { host: "healthy", runner: "unhealthy" },
      problems: [
        {
          code: "stop.unconfirmed",
          count: 2,
          firstSeenAt: reportTime(now),
          lastSeenAt: reportTime(now),
          fields: {},
        },
      ],
    };
    const send = (payload: unknown, credentials = oidc) =>
      http({
        method: "POST",
        url: cloudComputerHealthPath(id),
        headers: {
          authorization: `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString("base64")}`,
        },
        payload,
      });
    const show = async () =>
      ((await runCloudComputerOperator(cloud, ["show", id])) as { health: unknown }).health;
    // Only a booted Home, with its own credentials, and only the fixed schema.
    expect((await send(report)).statusCode).toBe(401);
    expect((await complete(current)).statusCode).toBe(200);
    expect(
      (await send(report, { ...oidc, clientSecret: `ocs_${"x".repeat(43)}` })).statusCode,
    ).toBe(401);
    for (const bad of [
      { ...report, note: "https://example.com/a-private-page" },
      { ...report, home: "server" },
      { ...report, version: "1.0.0-person.example.com" },
      { ...report, problems: [{ ...report.problems[0], firstSeenAt: now.toISOString() }] },
      { ...report, problems: [{ ...report.problems[0], fields: { detail: "Bearer TOKEN" } }] },
    ])
      expect((await send(bad)).statusCode).toBe(400);
    expect(await show()).toBeNull();
    expect((await send(report)).statusCode).toBe(204);
    expect(await show()).toEqual({ receivedAt: now, report });
    // The next report replaces it; nothing older is kept.
    now = new Date(now.getTime() + 15 * 60_000);
    const later = { ...report, services: { host: "healthy", runner: "healthy" }, problems: [] };
    expect((await send(later)).statusCode).toBe(204);
    expect(await show()).toEqual({ receivedAt: now, report: later });
    expect(await database.selectFrom("cloudComputerHealth").select("computerId").execute()).toEqual(
      [{ computerId: id }],
    );
    // There is no route for anyone else to read it.
    expect(
      (await http({ method: "GET", url: `/v1/account/cloud-computers/${id}/health` })).statusCode,
    ).toBe(404);

    // Ready and claimed, then an hour with no report: the watch says so.
    await database
      .updateTable("cloudComputers")
      .set({ phase: "ready", bootstrapReceiptAt: now })
      .where("id", "=", id)
      .execute();
    now = new Date(now.getTime() + 61 * 60_000);
    expect(
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.report_missing",
      ),
    ).toEqual([{ event: "account.cloud_computer.report_missing", computerId: id, minutes: 61 }]);

    // A person's own Home sends Opensteer nothing: there is no route to send it to.
    expect(
      (await http({ method: "POST", url: "/v1/problem-reports", payload: {} })).statusCode,
    ).toBe(404);
  });

  it("assigns a late egress endpoint and never serves it to the Home, whose browser is in the pool", async () => {
    const { account, id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    expect(booted.egress).toBeUndefined();
    const oidc = booted.managedHome!.oidc;
    const credentials = (secret: string) =>
      `Basic ${Buffer.from(`${oidc.clientId}:${secret}`).toString("base64")}`;
    const read = (authorization?: string) =>
      http({
        method: "GET",
        url: cloudComputerEgressPath(id),
        ...(authorization ? { headers: { authorization } } : {}),
      });
    const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
    expect((await read(credentials(oidc.clientSecret))).statusCode).toBe(401);
    await expect(run("egress-assign", id)).rejects.toThrow("active and booted");
    expect((await complete(computer)).statusCode).toBe(200);
    expect((await read(credentials(oidc.clientSecret))).json()).toEqual({});
    await expect(run("egress-assign", id)).rejects.toThrow("No browser egress endpoint");
    const proxy = {
      url: "https://late.example.test:8443",
      username: "late-user",
      password: "late-password",
    };
    const endpointId = await cloud.addEgressEndpoint({ ...proxy, publicAddress: "192.0.2.8" });
    expect(await run("egress-assign", id)).toEqual({ endpointId, publicAddress: "192.0.2.8" });
    expect(await run("egress-assign", id)).toEqual({ endpointId, publicAddress: "192.0.2.8" });
    expect(await run("egress-list")).toEqual([
      {
        id: endpointId,
        computerId: id,
        needsRotation: false,
        url: proxy.url,
        username: proxy.username,
        publicAddress: "192.0.2.8",
      },
    ]);
    const authorized = await read(credentials(oidc.clientSecret));
    expect(authorized.statusCode).toBe(200);
    expect(authorized.headers["cache-control"]).toBe("no-store");
    // T9: only its pool host holds the egress password.
    expect(authorized.json()).toEqual({});
    expect((await read()).statusCode).toBe(401);
    expect((await read(credentials("ocs_" + "A".repeat(43)))).statusCode).toBe(401);
    expect((await read(`Bearer ${computer.bootstrapToken}`)).statusCode).toBe(401);
    await expect(run("egress-remove", endpointId)).rejects.toThrow("assigned");
    expect(
      (await requestAs(account, "POST", `${accountCloudComputerPath(id)}/suspend`)).statusCode,
    ).toBe(200);
    expect((await read(credentials(oidc.clientSecret))).statusCode).toBe(401);
    await run("delete", id);
    const deleting = (await getDesired(id))!;
    await report(deleting, {
      phase: "deleted",
      providerServerId: null,
      ipv4: null,
      observedIdentity: null,
    });
    expect(await run("egress-list")).toContainEqual(
      expect.objectContaining({ id: endpointId, needsRotation: true }),
    );
    expect(await run("egress-remove", endpointId)).toEqual({ removed: true });
    expect(await run("egress-list")).toEqual([]);
    await expect(cloud.addEgressEndpoint(proxy)).rejects.toThrow("new password");
    await expect(
      cloud.addEgressEndpoint({ ...proxy, password: "new-late-password" }),
    ).resolves.toBe(endpointId);
    expect(logs.join("")).not.toContain(proxy.password);
  });

  it("shows the lease and atomically releases only the named expired holder", async () => {
    const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
    expect(await run("lease-show")).toMatchObject({
      holder: lease,
      expiresAt: expect.any(Date),
      expired: false,
    });
    await expect(run("lease-release", lease)).rejects.toThrow("expired lease");
    now = new Date(now.getTime() + 10 * 60_000 + 1);
    expect(await run("lease-show")).toMatchObject({ holder: lease, expired: true });
    await expect(run("lease-release", randomUUID())).rejects.toThrow("expired lease");
    expect(await run("lease-release", lease)).toEqual({ released: true });
    expect(await run("lease-show")).toBeNull();
    const holder = randomUUID();
    expect(
      (
        await http({
          method: "POST",
          url: cloudComputerLeasePath,
          headers: leaseHeaders(),
          payload: { holder, poolNetwork: "10.40.0.0/20" },
        })
      ).statusCode,
    ).toBe(200);
    await expect(run("lease-release", lease)).rejects.toThrow("expired lease");
    expect(await run("lease-show")).toMatchObject({ holder, expired: false });
  });

  it("runs billing once through the shared advisory lock and redacts diagnostic errors", async () => {
    const run = () => runCloudComputerOperator(cloud, ["billing-reconcile"]);
    await other.connection().execute(async (connection) => {
      await sql`select pg_advisory_lock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
        connection,
      );
      try {
        expect(await run()).toEqual({ ran: false, errors: [] });
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
          connection,
        );
      }
    });
    stripe.validateOffer.mockRejectedValueOnce(
      new ControlPlaneError("unavailable", "sk_test_private", {
        cause: new Error("webhook-secret-private"),
      }),
    );
    expect(await run()).toEqual({
      ran: true,
      errors: [
        {
          type: "ControlPlaneError",
          code: "unavailable",
          status: 503,
          message: "Account billing request failed",
        },
      ],
    });
  });

  it("reconciles a subscription and reports findings with one pooled connection", async () => {
    const { id } = await buy();
    stripe.subscription.mockClear();
    const billing = new CloudComputerStore(other, cloudOptions);
    const onError = vi.fn();
    const onFinding = vi.fn();
    await expect(
      billing.reconcileBilling(onError, { onFinding, notReadyAfterMs: 0 }),
    ).resolves.toBe(true);
    expect(onError).not.toHaveBeenCalled();
    expect(stripe.subscription).toHaveBeenCalled();
    expect(onFinding).toHaveBeenCalledWith(
      expect.objectContaining({ event: "account.cloud_computer.not_ready", computerId: id }),
    );
  });

  it("tells the operator of a person who paid and has no working Cloud Computer, an overdue backup and a low pool", async () => {
    const { id, account } = await buy();
    const findings = async (event: string) =>
      (await cloud.watch(30 * 60_000)).filter((finding) => finding.event === event);
    expect(await findings("account.cloud_computer.not_ready")).toEqual([]);
    now = new Date(now.getTime() + 31 * 60_000);
    expect(await findings("account.cloud_computer.not_ready")).toEqual([
      expect.objectContaining({ computerId: id, phase: "provisioning", minutes: 31 }),
    ]);
    // A failed setup is said once, with its cause, as it turns failed; the watch keeps saying it.
    // The provisioner's lease lapsed with the half hour: it takes it again.
    expect(
      (
        await http({
          method: "POST",
          url: cloudComputerLeasePath,
          headers: leaseHeaders(),
          payload: { holder: lease, poolNetwork: "10.40.0.0/20" },
        })
      ).statusCode,
    ).toBe(200);
    const computer = (await getDesired(id))!;
    const failed = {
      phase: "failed",
      observedIdentity: null,
      providerServerId: null,
      ipv4: null,
      lastError: "The Cloud Computer provider operation failed.",
    } as const;
    expect((await report(computer, failed)).json()).toEqual({ recorded: true });
    expect((await report(computer, failed)).json()).toEqual({ recorded: true });
    const setupFailed = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === "account.cloud_computer.setup_failed");
    expect(setupFailed).toEqual([
      expect.objectContaining({ computerId: id, code: "provider-failed", phase: "failed" }),
    ]);
    expect(await findings("account.cloud_computer.not_ready")).toEqual([
      expect.objectContaining({ computerId: id, phase: "failed", code: "provider-failed" }),
    ]);
    // Ready and claimed, with its last completed deployment backup 37 hours ago.
    const watchedDep = await insertMacDeployment(database, account.id);
    const oldBackupAt = new Date(now.getTime() - 37 * 60 * 60_000);
    const oldBackupId = `dbk_${randomUUID()}`;
    await database
      .insertInto("deploymentBackups")
      .values({
        id: oldBackupId,
        deploymentId: watchedDep.host.deploymentId,
        accountId: account.id,
        epoch: 1,
        archiveId: randomUUID(),
        quiesced: false,
        state: "completed",
        objectKey: `backups/${oldBackupId}`,
        uploadId: null,
        wrappedKey: "wrapped-test-key",
        manifest: JSON.stringify({
          archiveId: randomUUID(),
          createdAt: oldBackupAt.toISOString(),
          quiesced: false,
          sourceEpoch: 1,
          hostVersion: "1.0.0",
          postgresMajor: 17,
          latestMigration: "0001_baseline",
        }),
        sizeBytes: 64,
        createdAt: oldBackupAt,
        completedAt: oldBackupAt,
      })
      .execute();
    await database
      .updateTable("cloudComputers")
      .set({
        phase: "ready",
        lastError: null,
        deploymentId: watchedDep.host.deploymentId,
        bootstrapReceiptAt: now,
        bootCompletedAt: now,
      })
      .where("id", "=", id)
      .execute();
    expect(await findings("account.cloud_computer.not_ready")).toEqual([]);
    expect(await findings("account.cloud_computer.backup_overdue")).toEqual([
      { event: "account.cloud_computer.backup_overdue", computerId: id, minutes: 37 * 60 },
    ]);
    // Two backup targets, one held by this computer; no egress endpoint at all.
    expect(await findings("account.pool.low")).toEqual([
      { event: "account.pool.low", pool: "backup", free: 1 },
      { event: "account.pool.low", pool: "egress", free: 0 },
    ]);
    // Claimed, then resumed or rebooted and never ready again: readiness starts over, and once the
    // limit passes it is a person who pays and has no working computer (R2).
    await database
      .updateTable("cloudComputers")
      .set({ phase: "booting", readinessStartedAt: now })
      .where("id", "=", id)
      .execute();
    expect(await findings("account.cloud_computer.not_ready")).toEqual([]);
    now = new Date(now.getTime() + 31 * 60_000);
    expect(await findings("account.cloud_computer.not_ready")).toEqual([
      { event: "account.cloud_computer.not_ready", computerId: id, phase: "booting", minutes: 31 },
    ]);
  });

  it("never pages a working computer for one short restart, whatever clock was kept (U1)", async () => {
    const { id } = await buy();
    await database
      .updateTable("cloudComputers")
      .set({ bootCompletedAt: now, bootstrapReceiptAt: now })
      .where("id", "=", id)
      .execute();
    const takeLease = () =>
      http({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: leaseHeaders(),
        payload: { holder: lease, poolNetwork: "10.40.0.0/20" },
      });
    const to = async (phase: "ready" | "booting") => {
      expect((await takeLease()).statusCode).toBe(200);
      const current = (await getDesired(id))!;
      expect(
        (
          await report(
            current,
            phase === "ready"
              ? {}
              : {
                  phase: "booting",
                  observedIdentity: null,
                  providerServerId: 7,
                  ipv4: "192.0.2.7",
                },
          )
        ).json(),
      ).toEqual({ recorded: true });
    };
    const notReady = async () =>
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.not_ready",
      );
    const later = (ms: number) => {
      now = new Date(now.getTime() + ms);
    };
    // A slow first set-up: ready ten minutes after its clock began.
    later(10 * 60_000);
    await to("ready");
    // A 26-second restart (an update, a provider write not confirmed on one pass) at any minute
    // of the next forty, the window the kept clock would have paged in included.
    for (let minute = 1; minute <= 40; minute += 3) {
      later(3 * 60_000);
      await to("booting");
      expect(await notReady(), `minute ${minute}`).toEqual([]);
      later(26_000);
      expect(await notReady(), `minute ${minute}`).toEqual([]);
      await to("ready");
    }
    // The review's case: ready for hours, one real outage of 8 minutes, ready again for 23, then
    // one booting report.
    later(6 * 60 * 60_000);
    await to("booting");
    later(8 * 60_000);
    await to("ready");
    later(23 * 60_000);
    await to("booting");
    expect(await notReady()).toEqual([]);
    later(26_000);
    expect(await notReady()).toEqual([]);
    // Still down two minutes on, inside the clock kept from the 8-minute outage: now it pages.
    later(2 * 60_000);
    expect(await notReady()).toEqual([
      expect.objectContaining({ computerId: id, phase: "booting" }),
    ]);
  });

  it("pages a computer that was ready, then resumed or replaced, with no report from the provisioner after", async () => {
    const takeLease = () =>
      http({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: leaseHeaders(),
        payload: { holder: lease, poolNetwork: "10.40.0.0/20" },
      });
    const notReady = async () =>
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.not_ready",
      );
    // Ready and claimed through the provisioner's own report, so its outage clock was cleared.
    const working = async () => {
      const bought = await buy();
      await database
        .updateTable("cloudComputers")
        .set({ bootCompletedAt: now, bootstrapReceiptAt: now })
        .where("id", "=", bought.id)
        .execute();
      expect((await takeLease()).statusCode).toBe(200);
      expect((await report((await getDesired(bought.id))!, {})).json()).toEqual({
        recorded: true,
      });
      return bought;
    };
    const resumed = await working();
    const replaced = await working();
    const replacedDep = await insertMacDeployment(database, replaced.account.id);
    await database
      .updateTable("cloudComputers")
      .set({ deploymentId: replacedDep.host.deploymentId })
      .where("id", "=", replaced.id)
      .execute();
    const replacedBackupId = `dbk_${randomUUID()}`;
    await database
      .insertInto("deploymentBackups")
      .values({
        id: replacedBackupId,
        deploymentId: replacedDep.host.deploymentId,
        accountId: replaced.account.id,
        epoch: 1,
        archiveId: randomUUID(),
        quiesced: false,
        state: "completed",
        objectKey: `backups/${replacedBackupId}`,
        uploadId: null,
        wrappedKey: "wrapped-test-key",
        manifest: JSON.stringify({
          archiveId: randomUUID(),
          createdAt: now.toISOString(),
          quiesced: false,
          sourceEpoch: 1,
          hostVersion: "1.0.0",
          postgresMajor: 17,
          latestMigration: "0001_baseline",
        }),
        sizeBytes: 64,
        createdAt: now,
        completedAt: now,
      })
      .execute();
    now = new Date(now.getTime() + 60 * 60_000);
    expect(await notReady()).toEqual([]);
    // A Resume and a replacement put each back to provisioning; the provisioner never reports
    // either of them again (it is down, or it lost them).
    await cloud.mutate(resumed.id, "suspend", resumed.account.id);
    await cloud.mutate(resumed.id, "resume", resumed.account.id);
    await cloud.mutate(replaced.id, "replace");
    expect(await notReady()).toEqual([]);
    now = new Date(now.getTime() + 31 * 60_000);
    const paged = await notReady();
    expect(paged).toHaveLength(2);
    expect(paged).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ computerId: resumed.id, phase: "provisioning" }),
        expect.objectContaining({ computerId: replaced.id, phase: "provisioning" }),
      ]),
    );
  });

  it("pages a computer that keeps going down faster than the limit, though each outage is short (U2)", async () => {
    const { id } = await buy();
    // Up and claimed, as after its first set-up.
    await database
      .updateTable("cloudComputers")
      .set({ bootCompletedAt: now, bootstrapReceiptAt: now })
      .where("id", "=", id)
      .execute();
    const takeLease = () =>
      http({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: leaseHeaders(),
        payload: { holder: lease, poolNetwork: "10.40.0.0/20" },
      });
    const flap = async (phase: "ready" | "booting") => {
      expect((await takeLease()).statusCode).toBe(200);
      const current = (await getDesired(id))!;
      expect(
        (
          await report(
            current,
            phase === "ready"
              ? {}
              : {
                  phase: "booting",
                  observedIdentity: null,
                  providerServerId: 7,
                  ipv4: "192.0.2.7",
                },
          )
        ).json(),
      ).toEqual({ recorded: true });
    };
    await flap("ready");
    const notReady = async () =>
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.not_ready",
      );
    // Every ten minutes for an hour: down for three, back for seven, never up for the limit.
    const pages: number[] = [];
    for (let minute = 0; minute < 60; minute += 10) {
      await flap("booting");
      now = new Date(now.getTime() + 3 * 60_000);
      if ((await notReady()).length) pages.push(minute + 3);
      await flap("ready");
      now = new Date(now.getTime() + 7 * 60_000);
    }
    await flap("booting");
    now = new Date(now.getTime() + 3 * 60_000);
    if ((await notReady()).length) pages.push(63);
    // Its first outage began at minute 0, so from minute 33 on, each time it is down, it pages.
    expect(pages).toEqual([33, 43, 53, 63]);
    // Up again for the whole limit, then down: a fresh outage, with a fresh clock.
    await flap("ready");
    now = new Date(now.getTime() + 30 * 60_000);
    await flap("booting");
    now = new Date(now.getTime() + 29 * 60_000);
    expect(await notReady()).toEqual([]);
    now = new Date(now.getTime() + 60_000);
    expect(await notReady()).toEqual([
      expect.objectContaining({ computerId: id, phase: "booting", minutes: 30 }),
    ]);
  });

  it("pages by the two clocks, case by case (the fourth look's cases a to h)", async () => {
    const minutes = (count: number) => count * 60_000;
    const later = (ms: number) => {
      now = new Date(now.getTime() + ms);
    };
    const deadline = "The Cloud Computer did not become ready before its deadline.";
    // One backup target for each computer below, beside the two every test has.
    for (let n = 0; n < 9; n += 1)
      await cloud.addBackupTarget({
        endpoint: "https://s3.example.test",
        bucket: "test-backups",
        prefix: `case-${n}`,
        accessKeyId: `access-case-${n}`,
        secretAccessKey: `secret-case-${n}`,
      });
    // Bought, booted and claimed for its buyer: a person's working computer, still setting up.
    const working = async (claimed = true) => {
      const { id } = await buy();
      await database
        .updateTable("cloudComputers")
        .set({
          bootCompletedAt: now,
          bootstrapReceiptAt: claimed ? now : null,
        })
        .where("id", "=", id)
        .execute();
      return id;
    };
    const to = async (id: CloudComputerId, phase: "ready" | "booting" | "failed") => {
      const leased = await http({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: leaseHeaders(),
        payload: { holder: lease, poolNetwork: "10.40.0.0/20" },
      });
      expect(leased.statusCode).toBe(200);
      const current = (await getDesired(id))!;
      const response = await report(
        current,
        phase === "ready"
          ? {}
          : phase === "booting"
            ? { phase, observedIdentity: null, providerServerId: 7, ipv4: "192.0.2.7" }
            : {
                phase,
                observedIdentity: null,
                lastError: deadline,
                // As the provisioner sends it: the attempt it read in the desired state.
                judgedReadinessStartedAt: current.readinessStartedAt,
              },
      );
      expect(response.json()).toEqual({ recorded: true });
    };
    // What the watch says of this one computer: whether it pages, and the digest's word.
    const says = async (id: CloudComputerId) =>
      (await cloud.watch(minutes(30)))
        .filter((finding) => "computerId" in finding && finding.computerId === id)
        .filter(({ event }) => event !== "account.cloud_computer.report_missing")
        .map(({ event }) => event.replace("account.cloud_computer.", ""));
    const phaseOf = async (id: CloudComputerId) =>
      (
        await database
          .selectFrom("cloudComputers")
          .select("phase")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).phase;

    // a. Ready at 8 minutes, a 26-second restart at minute 31, the provisioner's first report of
    // it a deadline failure measured by the clock it read while the computer was still ready:
    // recorded as booting, not paged, not failed.
    const a = await working();
    later(minutes(8));
    await to(a, "ready");
    later(minutes(23));
    await to(a, "failed");
    expect(await phaseOf(a)).toBe("booting");
    expect(await says(a)).toEqual([]);
    later(26_000);
    expect(await says(a)).toEqual([]);
    await to(a, "ready");
    expect(await says(a)).toEqual([]);

    // b. The same restart lasting three minutes: one outage of three minutes is not paged. Ten
    // real minutes into it the provisioner's deadline, now this outage's, fails it: pages at once.
    later(minutes(60));
    await to(a, "booting");
    later(minutes(3));
    expect(await says(a)).toEqual([]);
    later(minutes(7));
    await to(a, "failed");
    expect(await phaseOf(a)).toBe("failed");
    expect(await says(a)).toEqual(["not_ready"]);

    // c. Ready for days, then down without a break: pages once it has been down for the limit.
    const c = await working();
    await to(c, "ready");
    later(minutes(3 * 24 * 60));
    await to(c, "booting");
    later(minutes(29));
    expect(await says(c)).toEqual([]);
    later(minutes(1));
    expect(await says(c)).toEqual(["not_ready"]);

    // d. Down three minutes, ready one, again and again: pages once the run has lasted the limit
    // and this outage two minutes, so from minute 31 each time it is down.
    const d = await working();
    await to(d, "ready");
    later(minutes(60));
    const pagedAt: number[] = [];
    for (let minute = 0; minute < 40; minute += 4) {
      await to(d, "booting");
      later(minutes(3));
      if ((await says(d)).includes("not_ready")) pagedAt.push(minute + 3);
      await to(d, "ready");
      later(minutes(1));
    }
    expect(pagedAt).toEqual([31, 35, 39]);

    // e. Down 90 seconds each time for an hour: never paged, each outage under the floor. Once the
    // run has lasted the limit it is one finding for the daily digest, while the run goes on.
    const e = await working();
    await to(e, "ready");
    later(minutes(60));
    const unstableAt: number[] = [];
    for (let second = 0; second < 3600; second += 180) {
      await to(e, "booting");
      later(90_000);
      const said = await says(e);
      expect(said, `second ${second + 90}`).not.toContain("not_ready");
      if (said.includes("unstable")) unstableAt.push(second + 90);
      await to(e, "ready");
      later(90_000);
    }
    expect(unstableAt[0]).toBe(31.5 * 60);
    expect(unstableAt.at(-1)).toBe(58.5 * 60);
    later(minutes(28));
    expect(await says(e)).toEqual(["unstable"]);
    later(minutes(2));
    expect(await says(e)).toEqual([]);

    // f. Two booting reports in a row: the second keeps when the outage, its run and its attempt
    // began; pages when both hold.
    const f = await working();
    await to(f, "ready");
    later(minutes(60));
    await to(f, "booting");
    const clocksOf = (id: CloudComputerId) =>
      database
        .selectFrom("cloudComputers")
        .select(["downAt", "unstableSince", "readinessStartedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const first = await clocksOf(f);
    later(minutes(1));
    await to(f, "booting");
    expect(await clocksOf(f)).toEqual(first);
    later(minutes(29));
    expect(await says(f)).toEqual(["not_ready"]);

    // g. Not paged while its owner suspended it, its deletion is asked or its billing is not
    // active; a Resume with no report after it pages at the limit (the test above); a ready
    // computer never claimed pages at the limit of its attempt.
    const suspended = await working();
    await to(suspended, "ready");
    const owner = (
      await database
        .selectFrom("cloudComputers")
        .select("accountId")
        .where("id", "=", suspended)
        .executeTakeFirstOrThrow()
    ).accountId!;
    await cloud.mutate(suspended, "suspend", owner);
    const deleting = await working();
    await to(deleting, "booting");
    await database
      .updateTable("cloudComputers")
      .set({ deletionRequestedAt: now })
      .where("id", "=", deleting)
      .execute();
    const unpaid = await working();
    await to(unpaid, "booting");
    await database
      .updateTable("cloudComputers")
      .set({ billingStatus: "past_due" })
      .where("id", "=", unpaid)
      .execute();
    const unclaimed = await working(false);
    await to(unclaimed, "ready");
    later(minutes(29));
    expect(await says(unclaimed)).toEqual([]);
    later(minutes(2));
    for (const id of [suspended, deleting, unpaid]) expect(await says(id)).toEqual([]);
    expect(await says(unclaimed)).toEqual(["not_ready"]);

    // Time not active never counts, and never erases (P3). A computer that never comes up again,
    // suspended and resumed every eight minutes, pages after thirty active minutes.
    const ownerOf = async (id: CloudComputerId) =>
      (
        await database
          .selectFrom("cloudComputers")
          .select("accountId")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).accountId!;
    const cycled = await working();
    await to(cycled, "ready");
    later(minutes(60));
    const pagedAtActive: number[] = [];
    let active = 0;
    for (let cycle = 0; cycle < 5; cycle += 1) {
      await cloud.mutate(cycled, "suspend", await ownerOf(cycled));
      later(minutes(5));
      await cloud.mutate(cycled, "resume", await ownerOf(cycled));
      for (let minute = 0; minute < 8; minute += 1) {
        later(minutes(1));
        active += 1;
        if ((await says(cycled)).includes("not_ready")) pagedAtActive.push(active);
      }
    }
    expect(pagedAtActive[0]).toBe(30);
    // And one suspended for days soon after it came back from an outage keeps that short run,
    // not the days: not paged two minutes after its Resume.
    const rested = await working();
    await to(rested, "ready");
    later(minutes(60));
    await to(rested, "booting");
    later(minutes(5));
    await to(rested, "ready");
    later(minutes(1));
    await cloud.mutate(rested, "suspend", await ownerOf(rested));
    later(minutes(3 * 24 * 60));
    await cloud.mutate(rested, "resume", await ownerOf(rested));
    later(minutes(2));
    expect(await says(rested)).toEqual([]);

    // h. Passes do not overlap: while another replica holds the billing pass's lock, a pass
    // reports nothing, so each finding is said once a pass.
    const said: CloudComputerFinding[] = [];
    await other.connection().execute(async (connection) => {
      await sql`select pg_advisory_lock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
        connection,
      );
      try {
        expect(
          await cloud.reconcileBilling(() => undefined, {
            onFinding: (finding) => said.push(finding),
            notReadyAfterMs: minutes(30),
          }),
        ).toBe(false);
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
          connection,
        );
      }
    });
    expect(said).toEqual([]);
  });

  it("keeps deletion pending without key erasure and a backup target reserved until an empty listing", async () => {
    const { id, account } = await buy();
    const original = await getDesired(id);
    const booted = await bootable(original!);
    const target = (await cloud.listBackupTargets()).find(({ computerId }) => computerId === id)!;
    expect(await vault.read(id, 1)).toBe(booted.backup.password);
    const url = accountCloudComputerPath(id);
    expect(
      (
        await requestAs(account, "DELETE", url, {
          confirmation: cloudComputerDeleteConfirmation(id),
        })
      ).statusCode,
    ).toBe(200);
    eraseKey.mockRejectedValueOnce(new Error("Vault timeout"));
    const deleting = (await getDesired(id))!;
    expect(
      (
        await report(deleting, {
          phase: "deleted",
          providerServerId: null,
          ipv4: null,
          observedIdentity: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    expect((await requestAs(account, "GET", url)).json()).toMatchObject({
      status: "needs_attention",
      deletion: {
        computerDestroyedAt: expect.any(String),
        backupsUnreadableAt: null,
        storedBackupDataRemovedAt: null,
      },
    });
    expect((await cloud.listBackupTargets()).find(({ id }) => id === target.id)).toMatchObject({
      purgeComputerId: id,
    });
    await expect(cloud.removeBackupTarget(target.id)).rejects.toThrow("reserved");

    const errors = vi.fn();
    purge.mockRejectedValueOnce(new Error("Storage unavailable")).mockResolvedValueOnce(false);
    await cloud.reconcileBackupErasure(errors);
    expect(errors).toHaveBeenCalledOnce();
    await expect(vault.read(id, 1)).rejects.toThrow("No test backup key");
    expect((await requestAs(account, "GET", url)).json()).toMatchObject({
      status: "deleted",
      deletion: {
        computerDestroyedAt: expect.any(String),
        backupsUnreadableAt: expect.any(String),
        storedBackupDataRemovedAt: null,
      },
    });
    await cloud.reconcileBackupErasure(errors);
    await expect(cloud.removeBackupTarget(target.id)).rejects.toThrow("reserved");
    expect(purge).toHaveBeenLastCalledWith(
      expect.objectContaining({
        prefix: booted.backup.prefix,
        accessKeyId: booted.backup.accessKeyId,
        secretAccessKey: booted.backup.secretAccessKey,
      }),
    );
    await cloud.reconcileBackupErasure(errors);
    expect((await requestAs(account, "GET", url)).json()).toMatchObject({
      status: "deleted",
      deletion: { storedBackupDataRemovedAt: expect.any(String) },
    });
    await expect(cloud.removeBackupTarget(target.id)).resolves.toBeUndefined();
  });

  it("assigns egress exclusively and releases it only upon a confirmed tombstone", async () => {
    const endpoint = {
      url: "https://proxy.example.test:8443",
      username: "egress-user",
      password: "egress-password",
    };
    const endpointId = await cloud.addEgressEndpoint(endpoint);
    await expect(cloud.addEgressEndpoint({ ...endpoint, username: "second-user" })).rejects.toThrow(
      "already exists",
    );
    const first = (await getDesired((await buy()).id))!;
    const second = (await getDesired((await buy()).id))!;
    const firstBoot = await bootable(first);
    const secondBoot = await bootable(second);
    expect(firstBoot.backup.accessKeyId).not.toBe(secondBoot.backup.accessKeyId);
    expect(firstBoot.backup.prefix).not.toBe(secondBoot.backup.prefix);
    // A Home's boot carries no egress: its browser's pool host asks for it.
    expect(firstBoot).not.toHaveProperty("egress");
    expect(secondBoot).not.toHaveProperty("egress");
    expect(secondBoot.backup.password).not.toBe(firstBoot.backup.password);
    expect((await complete(first)).statusCode).toBe(200);
    expect((await complete(second)).statusCode).toBe(200);
    expect(await cloud.assignEgress(first.id)).toMatchObject({ endpointId });
    await expect(cloud.assignEgress(second.id)).rejects.toThrow("No browser egress endpoint");
    await expect(cloud.removeEgressEndpoint(endpointId)).rejects.toThrow("assigned");
    await cloud.mutate(first.id, "delete");
    expect((await cloud.listEgressEndpoints())[0]?.computerId).toBe(first.id);
    expect(
      (
        await report((await getDesired(first.id))!, {
          phase: "deleted",
          providerServerId: null,
          ipv4: null,
          observedIdentity: null,
        })
      ).statusCode,
    ).toBe(200);
    expect((await cloud.listEgressEndpoints())[0]?.computerId).toBeNull();
    // Released, it waits for new credentials before anyone else gets it.
    await expect(cloud.assignEgress(second.id)).rejects.toThrow("No browser egress endpoint");
    expect((await cloud.listEgressEndpoints())[0]?.needsRotation).toBe(true);
    const retired = (await cloud.listBackupTargets()).find(
      (target) => target.prefix === firstBoot.backup.prefix,
    )!;
    expect(retired.needsRotation).toBe(true);
    const customer = await createAccount();
    const order = purchase(customer.id);
    await expect(cloud.checkout(customer.id, order.requestId)).rejects.toThrow(
      "not available right now",
    );
    await cloud.reconcileBackupErasure(() => {
      throw new Error("Purge failed");
    });
    await expect(
      cloud.rotateBackupTarget(retired.id, {
        prefix: retired.prefix,
        accessKeyId: "access-c",
        secretAccessKey: "secret-c",
      }),
    ).rejects.toThrow("current or retired target");
    await cloud.rotateBackupTarget(retired.id, {
      prefix: "third",
      accessKeyId: "access-c",
      secretAccessKey: "secret-c",
    });
    await expect(
      cloud.addBackupTarget({
        endpoint: retired.endpoint,
        bucket: retired.bucket,
        prefix: retired.prefix,
        accessKeyId: "access-d",
        secretAccessKey: "secret-d",
      }),
    ).rejects.toThrow("current or retired target");
    await cloud.rotateEgressEndpoint(endpointId, {
      username: "egress-user",
      password: "rotated-password",
    });
    const third = await buy(customer);
    const thirdDesired = (await getDesired(third.id))!;
    const config = await bootable(thirdDesired);
    expect(config.backup.accessKeyId).toBe("access-c");
    expect(config.backup.prefix).toBe("third");
    expect((await complete(thirdDesired)).statusCode).toBe(200);
    expect((await cloud.listEgressEndpoints())[0]?.needsRotation).toBe(false);
    expect(await cloud.assignEgress(third.id)).toMatchObject({ endpointId });
  });

  it("records delete before contacting Stripe and tombstones only after cancellation", async () => {
    const { id, account, order } = await buy();
    await bootable((await getDesired(id))!);
    stripe.cancel.mockRejectedValueOnce(new Error("Stripe unavailable"));
    expect(await cloud.mutate(id, "delete", account.id)).toMatchObject({
      status: "needs_attention",
    });
    expect((await getDesired(id))?.state).toBe("active");
    expect(
      (
        await database
          .selectFrom("cloudComputers")
          .select("deletionRequestedAt")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).deletionRequestedAt,
    ).toBeInstanceOf(Date);
    const errors: unknown[] = [];
    await cloud.reconcileBilling((error) => errors.push(error));
    expect(stripe.cancel).toHaveBeenLastCalledWith(order.subscription);
    expect((await getDesired(id))?.state).toBe("deleted");
    // The first attempt failed: the pass says so once it is cancelled, and refunds nothing.
    expect(errors).toEqual([expect.objectContaining({ name: "CloudComputerCancelledLate" })]);
  });

  it("reuses the same suspended Home after a final subscription cancellation", async () => {
    const { id, account, order } = await buy();
    const first = (await getDesired(id))!;
    const config = await bootable(first);
    subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected periodic billing failure");
    });
    expect(await cloud.show(id)).toMatchObject({ status: "suspended" });
    const replacement = await buy(account);
    expect(replacement.id).toBe(id);
    const resumed = (await getDesired(id))!;
    expect(resumed).toMatchObject({
      generation: first.generation,
      providerServerId: 7,
      state: "active",
    });
    const same = CloudComputerBootResponseSchema.parse((await boot(first)).json());
    expect(same.backup).toEqual(config.backup);
  });

  it("keeps capacity while a Checkout create is in flight and reuses the original Stripe parameters", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    const entered = Promise.withResolvers<void>();
    const completeCreate = Promise.withResolvers<void>();
    checkout.mockImplementationOnce(async () => {
      entered.resolve();
      await completeCreate.promise;
      return { id: order.session.id, url: checkoutUrl };
    });
    const first = requestAs(account, "POST", accountCloudComputerCheckoutPath, {
      requestId: order.requestId,
    });
    await entered.promise;
    try {
      now = new Date(now.getTime() + 60_001);
      const competing = await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
        requestId: randomUUID(),
      });
      expect(competing.json()).toMatchObject({
        error: { reason: "cloud-computer-checkout-in-progress" },
      });
      expect(checkout.mock.calls).toHaveLength(2);
      expect(checkout.mock.calls[1]).toEqual(checkout.mock.calls[0]);
      await buy();
      const buyer = await createAccount();
      const full = await requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
        requestId: randomUUID(),
      });
      expect(full.json()).toMatchObject({ error: { reason: "cloud-computer-no-capacity" } });
    } finally {
      completeCreate.resolve();
      await first;
    }
    expect((await first).statusCode).toBe(200);
  });

  it("closes a completed but unpaid Checkout only after Stripe confirms cancellation", async () => {
    const account = await createAccount();
    const initial = purchase(account.id);
    const start = (requestId: string) =>
      requestAs(account, "POST", accountCloudComputerCheckoutPath, { requestId });
    expect((await start(initial.requestId)).statusCode).toBe(200);
    const unpaid = {
      id: initial.session.id,
      status: "complete",
      url: null,
      subscription: initial.subscription,
      payment: undefined,
    } as const;
    stripe.findCheckout.mockResolvedValueOnce(unpaid).mockResolvedValueOnce(unpaid);
    const replacement = purchase(account.id);
    expect((await start(replacement.requestId)).statusCode).toBe(200);
    expect(stripe.cancel).toHaveBeenCalledWith(initial.subscription);
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
  });

  it("durably defers payment during an Account deletion fence", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: order.requestId,
        })
      ).statusCode,
    ).toBe(200);
    await database
      .updateTable("users")
      .where("id", "=", account.id)
      .set({ deletionFencedUntil: new Date(now.getTime() + 60_001) })
      .executeTakeFirst();
    expect(
      (await webhook("checkout.session.completed", order.session, "evt_fenced")).statusCode,
    ).toBe(200);
    expect(await cloud.listForAccount(account.id)).toEqual([]);
    expect(
      (
        await database
          .selectFrom("cloudComputerStripeEvents")
          .select("deferredCheckout")
          .where("id", "=", "evt_fenced")
          .executeTakeFirstOrThrow()
      ).deferredCheckout,
    ).toMatchObject({ id: order.session.id });
    expect(await runCloudComputerOperator(cloud, ["checkout-list"])).toMatchObject({
      paidAttempts: [
        { accountId: account.id, requestId: order.requestId, paidAt: expect.any(Date) },
      ],
      deferredEvents: [
        {
          eventId: "evt_fenced",
          stripeSessionId: order.session.id,
          stripeSubscriptionId: order.subscription,
          accountId: account.id,
          requestId: order.requestId,
        },
      ],
    });
    now = new Date(now.getTime() + 60_002);
    expect(await runCloudComputerOperator(cloud, ["billing-reconcile"])).toEqual({
      ran: true,
      errors: [],
    });
    expect(await runCloudComputerOperator(cloud, ["checkout-list"])).toEqual({
      deferredEvents: [],
      paidAttempts: [],
    });
    expect(await cloud.listForAccount(account.id)).toHaveLength(1);
    expect(
      (
        await database
          .selectFrom("cloudComputerStripeEvents")
          .select("deferredCheckout")
          .where("id", "=", "evt_fenced")
          .executeTakeFirstOrThrow()
      ).deferredCheckout,
    ).toBeNull();
  });

  it("blocks sales on an invalid Stripe offer and recovers missed completion, paused collection and payment", async () => {
    const customer = await createAccount();
    const order = purchase(customer.id);
    stripe.validateOffer.mockRejectedValueOnce(new Error("offer differs"));
    await expect(cloud.checkOffer()).rejects.toThrow("offer differs");
    await expect(cloud.checkout(customer.id, order.requestId)).rejects.toThrow(
      "not available right now",
    );
    expect(checkout).not.toHaveBeenCalled();
    await cloud.checkOffer();
    await cloud.checkout(customer.id, order.requestId);
    stripe.findCheckout.mockResolvedValueOnce({
      id: order.session.id,
      status: "complete",
      url: null,
      payment: { ...order.session, mode: "subscription", payment_status: "paid" },
    });
    const tick = () =>
      cloud.reconcileBilling(() => {
        throw new Error("unexpected periodic billing failure");
      });
    await tick();
    const [computer] = await cloud.listForAccount(customer.id);
    expect(computer?.status).toBe("preparing");
    subscriptions.set(order.subscription, {
      ...order.details,
      latest_invoice: { status: "draft", attempt_count: 0 },
    });
    expect(
      (await webhook("customer.subscription.updated", { id: order.subscription })).statusCode,
    ).toBe(200);
    expect(
      (await requestAs(customer, "GET", accountCloudComputerPath(computer!.id))).json(),
    ).toMatchObject({ status: "preparing" });
    subscriptions.set(order.subscription, {
      ...order.details,
      pause_collection: { behavior: "void" },
    });
    await tick();
    expect(await cloud.show(computer!.id)).toMatchObject({ status: "suspended" });
    subscriptions.set(order.subscription, order.details);
    await tick();
    expect(await cloud.show(computer!.id)).toMatchObject({ status: "preparing" });
  });

  it("cancels at once while a completion wins the Stripe expiry race, and refunds that payment", async () => {
    const { id, account, order } = await buy();
    subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected billing failure");
    });
    const second = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: second.requestId,
        })
      ).statusCode,
    ).toBe(200);
    const payment = { ...second.session, mode: "subscription", payment_status: "paid" } as const;
    const open = {
      id: second.session.id,
      status: "open",
      url: checkoutUrl,
      payment: undefined,
    } as const;
    const complete = { id: second.session.id, status: "complete", url: null, payment } as const;
    const expiryStarted = Promise.withResolvers<void>();
    const completePayment = Promise.withResolvers<void>();
    stripe.findCheckout.mockResolvedValue(open);
    stripe.expireCheckout.mockImplementationOnce(async () => {
      expiryStarted.resolve();
      await completePayment.promise;
      stripe.findCheckout.mockResolvedValue(complete);
      return complete;
    });
    stripe.refundCheckout.mockResolvedValue(false);
    const deletion = requestAs(account, "DELETE", accountCloudComputerPath(id), {
      confirmation: cloudComputerDeleteConfirmation(id),
    });
    await expiryStarted.promise;
    const racingEvent = webhook("checkout.session.completed", payment, "evt_race_completed");
    completePayment.resolve();
    expect((await deletion).statusCode).toBe(200);
    expect((await racingEvent).statusCode).toBe(200);
    // The computer's own subscription is cancelled at once: the checkout no longer holds it.
    expect((await getDesired(id))?.state).toBe("deleted");
    // The checkout keeps its own path: expired, and the payment that won cancelled and refunded.
    expect(stripe.expireCheckout).toHaveBeenCalledWith(second.session.id);
    expect(stripe.cancel).toHaveBeenCalledWith(second.subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledWith(payment);

    stripe.refundCheckout.mockResolvedValue(true);
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected billing failure");
    });
    expect((await getDesired(id))?.state).toBe("deleted");
    expect((await requestAs(account, "GET", accountCloudComputerPath(id))).json()).toMatchObject({
      status: "needs_attention",
      deletion: { startedAt: expect.any(String), computerDestroyedAt: null },
    });
  });

  it("expires an open payable Checkout before allowing deletion", async () => {
    const { id, account, order } = await buy();
    subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected billing failure");
    });
    const next = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: next.requestId,
        })
      ).statusCode,
    ).toBe(200);
    stripe.findCheckout.mockResolvedValueOnce({
      id: next.session.id,
      status: "open",
      url: checkoutUrl,
      payment: undefined,
    });
    const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(id), {
      confirmation: cloudComputerDeleteConfirmation(id),
    });
    expect(stripe.expireCheckout).toHaveBeenCalledWith(next.session.id);
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
    expect(deleted.json()).toMatchObject({
      status: "needs_attention",
      deletion: { startedAt: expect.any(String), computerDestroyedAt: null },
    });
  });

  it("refunds a paid attempt after its fulfillment bound and logs the reason", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: order.requestId,
        })
      ).statusCode,
    ).toBe(200);
    await database
      .updateTable("cloudComputerBackupTargets")
      .set({ needsRotation: true, checkoutKey: null })
      .execute();
    const paid = { ...order.session, mode: "subscription", payment_status: "paid" } as const;
    expect((await webhook("checkout.session.completed", paid, "evt_unfulfilled")).statusCode).toBe(
      200,
    );
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
    now = new Date(now.getTime() + 15 * 60_000 + 1);
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected billing failure");
    });
    expect(stripe.cancel).toHaveBeenCalledWith(order.subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledWith(paid);
    expect(billingAttention).toHaveBeenCalledWith(
      expect.stringContaining("Cancelling and refunding"),
    );
    expect((await requestAs(account, "GET", accountCloudComputersPath)).json().computers).toEqual(
      [],
    );
  });

  it("continues to find and cancel a pending Checkout after Account deletion", async () => {
    const owner = await createAccount();
    const order = purchase(owner.id);
    await cloud.checkout(owner.id, order.requestId);
    await database.deleteFrom("users").where("id", "=", owner.id).executeTakeFirst();
    expect(
      await database
        .selectFrom("cloudComputerCheckouts")
        .select("requestId")
        .where("accountId", "=", owner.id)
        .execute(),
    ).toEqual([{ requestId: order.requestId }]);
    stripe.findCheckout.mockResolvedValueOnce({
      id: order.session.id,
      status: "complete",
      url: null,
      payment: { ...order.session, mode: "subscription", payment_status: "paid" },
    });
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected periodic billing failure");
    });
    expect(stripe.cancel).toHaveBeenCalledWith(order.subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ id: order.session.id }),
    );
    expect(
      await database
        .selectFrom("cloudComputerBackupTargets")
        .select("checkoutKey")
        .where("checkoutKey", "is not", null)
        .execute(),
    ).toEqual([]);
  });

  async function liveReconciler(input: {
    id: CloudComputerDesired["id"];
    holder?: string;
    server?: FakeVm;
    invalidDiscovery?: boolean;
    unreachableDiscovery?: boolean;
    interceptCheck?: (check: CloudComputerCheck, reply: Promise<boolean>) => Promise<boolean>;
  }) {
    const { accountClient } = await vi.importActual<{
      accountClient(
        origin: URL,
        token: () => Promise<string>,
        http: { timeoutMs: number },
        holder: string,
        provider?: "google",
        poolNetwork?: string,
      ): { check(id: string, check: CloudComputerCheck, signal: AbortSignal): Promise<boolean> };
    }>("../../../home-provisioner/src/account.js");
    const { discoverHome } = await vi.importActual<{
      discoverHome(http: { timeoutMs: number; fetch: typeof fetch }): () => Promise<unknown>;
    }>("../../../home-provisioner/src/discovery.js");
    const machine = { server: input.server, previous: undefined as FakeVm | undefined };
    const provider = {
      ensureFirewall: async () => 1,
      ensureFirewallAttached: async () => true,
      listManaged: async () => [],
      find: async (id: string) =>
        id === input.id ? [machine.server, machine.previous].filter(Boolean) : [],
      create: vi.fn(
        async (
          { generation }: { generation: number },
          _signal: AbortSignal,
          check?: () => Promise<void>,
        ) => {
          await check?.();
          return (machine.server = vm(generation, "off"));
        },
      ),
      describe: async (id: number) =>
        [machine.server, machine.previous].find((server) => server?.id === id),
      powerOn: vi.fn(async (_id: number, _signal: AbortSignal, check?: () => Promise<void>) => {
        await check?.();
        machine.server = { ...machine.server!, status: "running" };
      }),
      powerOff: vi.fn(async (id: number) => {
        if (machine.server && machine.server.id === id)
          machine.server = { ...machine.server, status: "off" };
        if (machine.previous && machine.previous.id === id)
          machine.previous = { ...machine.previous, status: "off" };
      }),
      delete: vi.fn(async (id: number) => {
        if (machine.server?.id === id) machine.server = undefined;
        if (machine.previous?.id === id) machine.previous = undefined;
      }),
    };
    const dnsState = { token: undefined as string | undefined, published: false };
    const dns = {
      listManaged: async () => [],
      observeWrites: async () => (dnsState.token ? [dnsState.token] : []),
      ensureRecords: vi.fn(
        async (
          _host: string,
          _addresses: object,
          _signal: AbortSignal,
          _check?: () => Promise<void>,
          publish?: (type: "A", send: (token: string) => Promise<void>) => Promise<void>,
        ) => {
          await publish?.("A", async (token) => {
            dnsState.token = token;
            dnsState.published = true;
          });
        },
      ),
      removeRecords: vi.fn(
        async (
          _host: string,
          _signal: AbortSignal,
          _check?: () => Promise<void>,
          observed?: (token: string) => Promise<void>,
        ) => {
          if (dnsState.token) await observed?.(dnsState.token);
          dnsState.token = undefined;
          dnsState.published = false;
        },
      ),
    };
    const options = {
      account: accountClient(
        listener,
        async () => provisionerToken,
        { timeoutMs: 5000 },
        input.holder ?? lease,
        undefined,
        "10.40.0.0/20",
      ),
      provider,
      dns,
      discover:
        input.invalidDiscovery || input.unreachableDiscovery
          ? discoverHome({
              timeoutMs: 5000,
              fetch: async () =>
                input.unreachableDiscovery
                  ? new Response(null, { status: 503 })
                  : Response.json({ kind: "personal", authority: {} }),
            })
          : async () => identity,
      accountOrigin: publicOrigin,
      image: "image",
      defaultRegion: "us-central1-a",
      defaultServerType: "e2-standard-4",
      concurrency: 1,
      readinessTimeoutMs: 20 * 60_000,
      now: () => now.getTime(),
    };
    const { Reconciler } = await vi.importActual<{
      Reconciler: new (input: typeof options) => { pass(signal: AbortSignal): Promise<void> };
    }>("../../../home-provisioner/src/reconcile.js");
    function pass(holder = input.holder ?? lease) {
      const client = accountClient(
        listener,
        async () => provisionerToken,
        { timeoutMs: 5000 },
        holder,
        undefined,
        "10.40.0.0/20",
      );
      const account = input.interceptCheck
        ? {
            ...client,
            check: (id: string, check: CloudComputerCheck, signal: AbortSignal) =>
              input.interceptCheck!(check, client.check(id, check, signal)),
          }
        : client;
      return new Reconciler({ ...options, account }).pass(AbortSignal.timeout(8000));
    }
    return { pass, machine, provider, dns, dnsState };
  }

  type FakeVm = ReturnType<typeof vm>;
  function vm(generation: number, status: "off" | "running") {
    return { id: 6 + generation, generation, status, ipv4: "192.0.2.7", ipv6: null, firewalls: [] };
  }

  it.each(["create", "dns-a"] as const)(
    "keeps pools reserved when a journaled %s lands after the lease changes",
    async (kind) => {
      const { id, account } = await buy();
      const harness = await liveReconciler({
        id,
        ...(kind === "dns-a" ? { server: vm(1, "running") } : {}),
      });
      const dispatched = Promise.withResolvers<void>();
      const deliver = Promise.withResolvers<void>();
      if (kind === "create") {
        harness.provider.create.mockImplementationOnce(async ({ generation }, _signal, check) => {
          await check?.();
          dispatched.resolve();
          await deliver.promise;
          return (harness.machine.server = vm(generation, "off"));
        });
      } else {
        harness.dns.ensureRecords.mockImplementationOnce(
          async (_host, _addresses, _signal, check, publish) => {
            await check?.();
            await publish?.("A", async (token) => {
              dispatched.resolve();
              await deliver.promise;
              harness.dnsState.token = token;
              harness.dnsState.published = true;
            });
          },
        );
      }
      const old = harness.pass().catch((error: unknown) => error);
      await dispatched.promise;
      const holder = randomUUID();
      try {
        const journaled = await getDesired(id);
        expect(journaled?.pendingProviderWrites).toMatchObject([{ kind, generation: 1 }]);
        expect(
          (
            await requestAs(account, "DELETE", accountCloudComputerPath(id), {
              confirmation: cloudComputerDeleteConfirmation(id),
            })
          ).statusCode,
        ).toBe(200);
        now = new Date(now.getTime() + 11 * 60_000);
        await harness.pass(holder);
        const premature = await database
          .selectFrom("cloudComputers")
          .select(["phase", "tombstonedAt"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        expect(premature).toEqual({ phase: "deleting", tombstonedAt: null });
        expect((await cloud.listBackupTargets()).some((entry) => entry.computerId === id)).toBe(
          true,
        );
      } finally {
        deliver.resolve();
        await old;
      }
      await harness.pass(holder);
      expect(harness.machine.server).toBeUndefined();
      expect(harness.dnsState.published).toBe(false);
      expect((await cloud.listBackupTargets()).some((entry) => entry.needsRotation)).toBe(true);
    },
  );

  it("powers off a suspended Home even when withdrawing DNS fails", async () => {
    const { id, account } = await buy();
    const harness = await liveReconciler({ id, server: vm(1, "running") });
    harness.dnsState.published = true;
    harness.dns.removeRecords.mockRejectedValueOnce(new Error("Cloudflare unavailable"));
    expect(
      (await requestAs(account, "POST", `${accountCloudComputerPath(id)}/suspend`)).statusCode,
    ).toBe(200);
    await harness.pass();
    expect(harness.machine.server?.status).toBe("off");
    expect(harness.dnsState.published).toBe(true);
    await harness.pass();
    expect(harness.dnsState.published).toBe(false);
  });

  it("withdraws DNS for an invalid discovery response at the pinned address", async () => {
    const { id, account } = await buy();
    const computer = (await getDesired(id))!;
    await bootable(computer);
    expect((await complete(computer)).statusCode).toBe(200);
    const harness = await liveReconciler({ id, server: vm(1, "running"), invalidDiscovery: true });
    harness.dnsState.published = true;
    await harness.pass();
    expect(harness.dnsState.published).toBe(false);
    expect(harness.dns.ensureRecords).not.toHaveBeenCalled();
    expect((await requestAs(account, "GET", accountCloudComputerPath(id))).json()).toMatchObject({
      status: "needs_attention",
    });
    const unreachable = await liveReconciler({
      id,
      server: vm(1, "running"),
      unreachableDiscovery: true,
    });
    await unreachable.pass();
    expect(unreachable.dns.ensureRecords).not.toHaveBeenCalled();
    expect((await getDesired(id))?.dnsQuarantined).toBe(true);
  });

  it("returns all desired rows through the listener's cursor pages", async () => {
    const first = await buy();
    const second = await buy();
    const page = async (cursor?: string) => {
      const response = await http({
        method: "GET",
        url: `${cloudComputersDesiredPath}?limit=1${cursor ? "&after=" + cursor : ""}`,
        headers: leaseHeaders(),
      });
      expect(response.statusCode).toBe(200);
      return CloudComputerDesiredResponseSchema.parse(response.json());
    };
    const one = await page();
    expect(one.computers).toHaveLength(1);
    expect(one.next).toBe(one.computers[0]?.id);
    const two = await page(one.next);
    expect(two.computers).toHaveLength(1);
    expect(two.next).toBeUndefined();
    expect([one.computers[0]?.id, two.computers[0]?.id]).toEqual([first.id, second.id].sort());
  });

  it("round-trips a Google instance ID and keeps the original desired wire readable", async () => {
    const { id } = await buy();
    const computer = (await getDesired(id, "google"))!;
    expect(computer.bootstrapReceiptRecorded).toBe(false);
    const ref = GoogleComputeServerRefSchema.parse(
      `os-${id.replace("_", "-")}-${computer.generation}/18446744073709551615`,
    );
    expect(
      (
        await report(computer, {
          phase: "provisioning",
          providerServerId: null,
          providerServerRef: ref,
          observedIdentity: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    expect(await getDesired(id, "google")).toMatchObject({ providerServerRef: ref });
    expect(await getDesired(id)).not.toHaveProperty("providerServerRef");
    const token = randomUUID();
    const check = (payload: CloudComputerCheck) =>
      http({
        method: "POST",
        url: cloudComputerCheckPath(id),
        headers: leaseHeaders(),
        payload,
      });
    expect(
      (
        await check({
          operation: "begin-provider-write",
          revision: computer.revision,
          write: { kind: "power-on", token, generation: computer.generation, serverRef: ref },
        })
      ).json(),
    ).toEqual({ allowed: true });
    expect((await getDesired(id, "google"))?.pendingProviderWrites?.[0]?.serverRef).toBe(ref);
    expect((await getDesired(id))?.pendingProviderWrites?.[0]).not.toHaveProperty("serverRef");
    expect((await check({ operation: "finish-provider-write", token })).json()).toEqual({
      allowed: true,
    });
    const booted = CloudComputerBootResponseSchema.parse((await boot(computer)).json());
    expect((await complete(computer)).statusCode).toBe(200);
    expect((await boot(computer)).statusCode).toBe(401);
    expect((await complete(computer)).statusCode).toBe(200);
    expect(
      (
        await report((await getDesired(id, "google"))!, {
          providerServerId: null,
          providerServerRef: ref,
        })
      ).json(),
    ).toEqual({ recorded: true });
    expect((await getDesired(id, "google"))?.bootstrapReceiptRecorded).toBe(false);
    const home = fakeHome({ hostname: computer.hostname, boot: booted });
    expect(await claimer(home.fetch).runOnce()).toBe(1);
    expect((await getDesired(id, "google"))?.bootstrapReceiptRecorded).toBe(true);
  });

  async function uploadCloudBackup(
    deploymentId: ReturnType<typeof DeploymentIdSchema.parse>,
    hostInstanceId: string,
    credential: string,
    epoch = 1,
  ) {
    const archiveId = randomUUID();
    const start = await http({
      method: "POST",
      url: hostBackupsPath,
      headers: { authorization: bearer(credential) },
      payload: {
        deploymentId,
        hostInstanceId,
        epoch,
        archiveId,
        quiesced: false,
      },
    });
    expect(start.statusCode).toBe(200);
    const { backupId } = start.json() as { backupId: string };
    const part = await http({
      method: "POST",
      url: hostBackupPartsPath(backupId),
      headers: { authorization: bearer(credential) },
      payload: { partNumber: 1 },
    });
    const bytes = randomBytes(64);
    const etag = backupStorage.put((part.json() as { url: string }).url, bytes);
    expect(
      (
        await http({
          method: "POST",
          url: hostBackupCompletePath(backupId),
          headers: { authorization: bearer(credential) },
          payload: {
            parts: [{ partNumber: 1, etag }],
            sizeBytes: bytes.byteLength,
            manifest: {
              archiveId,
              createdAt: now.toISOString(),
              quiesced: false,
              sourceEpoch: epoch,
              hostVersion: "1.0.0",
              postgresMajor: 17,
              latestMigration: "0001_baseline",
            },
          },
        })
      ).statusCode,
    ).toBe(200);
    return { backupId, bytes };
  }

  it("resets signing keys left by a fixture that used another Account secret", async () => {
    const other = createControlPlaneAuth(database, {
      publicOrigin,
      authSecret: "different-fixture-secret-with-at-least-32-bytes",
    });
    await other.api.signJWT({ body: { payload: { sub: "other-fixture" } } });
    await resetManagedCloudTables(database);
    const { token } = await auth.api.signJWT({ body: { payload: { sub: "current-fixture" } } });
    const jwks = createLocalJWKSet((await http({ method: "GET", url: "/api/auth/jwks" })).json());
    await expect(jwtVerify(token, jwks, { issuer: publicOrigin.origin })).resolves.toMatchObject({
      payload: { sub: "current-fixture" },
    });
  });

  it("replaces a Cloud Computer via Restore without deleting its Deployment or backups, waiting for lease expiry before flipping", async () => {
    const { id, account } = await buy();
    const first = (await getDesired(id))!;
    const firstBoot = await bootable(first);
    expect((await complete(first)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    expect(
      await claimer(fakeHome({ hostname: first.hostname, boot: firstBoot }).fetch).runOnce(),
    ).toBe(1);
    const depId = DeploymentIdSchema.parse(identity.deploymentId);

    // Replacing without a completed Deployment backup is refused and touches nothing.
    await expect(runCloudComputerOperator(cloud, ["replace", id])).rejects.toThrow("no backup");
    expect(
      await database
        .selectFrom("cloudComputers")
        .select(["generation", "deploymentId", "adoptDeploymentId"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ generation: first.generation, deploymentId: depId, adoptDeploymentId: null });

    // Upload a completed Deployment backup via the main-computer backup API.
    const hostCredential = `osc_${randomBytes(32).toString("base64url")}`;
    const depRow = await database
      .selectFrom("deployments")
      .select(["activeHostInstanceId", "leaseExpiresAt"])
      .where("id", "=", depId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("deploymentCredentials")
      .set({ tokenHash: hashCredential(hostCredential) })
      .where("deploymentId", "=", depId)
      .execute();
    const { backupId, bytes } = await uploadCloudBackup(
      depId,
      depRow.activeHostInstanceId,
      hostCredential,
    );

    // Operator replace keeps the Deployment and all its recovery backups, opens a restore transfer,
    // revokes the old OIDC client, and bumps to a fresh VM generation in adoption mode.
    await runCloudComputerOperator(cloud, ["replace", id]);
    expect(
      await database
        .selectFrom("deployments")
        .select(["id", "oidcClientId"])
        .where("id", "=", depId)
        .executeTakeFirst(),
    ).toEqual({ id: depId, oidcClientId: null });
    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("id", "=", backupId)
        .executeTakeFirst(),
    ).toEqual({ id: backupId });
    expect(await database.selectFrom("deploymentBackupPurges").selectAll().execute()).toEqual([]);

    const restored = (await getDesired(id))!;
    expect(restored.generation).toBe(first.generation + 1);
    expect(restored.restoreSnapshot).toBeUndefined();
    expect(restored.waitingToAdopt).toBeUndefined();
    const current = vm(restored.generation, "running");
    expect(
      (
        await report(restored, {
          phase: "provisioning",
          providerServerId: current.id,
          observedIdentity: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    const install = await bootable(restored);
    expect(install.adoptsDeploymentId).toBe(depId);
    expect(install.restoreSnapshot).toBeUndefined();

    // Provisioner powers off the old VM but keeps it until the replacement completes restore.
    const harness = await liveReconciler({ id, server: current });
    harness.machine.previous = vm(first.generation, "running");
    await harness.pass();
    expect(harness.machine.previous?.status).toBe("off");
    expect(harness.provider.delete).not.toHaveBeenCalled();

    // While the old VM's lease is active, transfer/claim waits (returns claim: null).
    const oidcAuth = `Basic ${Buffer.from(
      `${install.managedHome!.oidc.clientId}:${install.managedHome!.oidc.clientSecret}`,
    ).toString("base64")}`;
    await database
      .updateTable("deployments")
      .set({ leaseExpiresAt: new Date(now.getTime() + 60_000) })
      .where("id", "=", depId)
      .execute();
    expect(
      (
        await http({
          method: "POST",
          url: cloudComputerTransferClaimPath(id),
          headers: { authorization: oidcAuth },
        })
      ).json(),
    ).toEqual({ claim: null });

    // Once the old VM's lease expires, the fresh VM claims the restore transfer and completes it.
    now = new Date(now.getTime() + 61_000);
    const claimResp = await http({
      method: "POST",
      url: cloudComputerTransferClaimPath(id),
      headers: { authorization: oidcAuth },
    });
    expect(claimResp.statusCode).toBe(200);
    const { claim: claimed } = claimResp.json() as {
      claim: Parameters<typeof completionRequest>[0];
    };
    expect(claimed).toMatchObject({ deploymentId: depId, kind: "restore", fromEpoch: 1 });
    expect(backupStorage.get(claimed.archive.url)).toEqual(bytes);

    const newHost = testHost(depId, `https://${restored.hostname}`);
    const completeResp = await http({
      method: "POST",
      url: hostTransferCompletePath(claimed.transferId),
      payload: {
        ...completionRequest(claimed, newHost, { issuedAt: now }),
        mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
      },
    });
    expect(completeResp.statusCode).toBe(200);
    expect(completeResp.json()).toMatchObject({ epoch: 2 });

    // Deployment and its backup remain intact; replacement is ready and old VM can now be deleted.
    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("id", "=", backupId)
        .executeTakeFirst(),
    ).toEqual({ id: backupId });
    expect(await cloud.show(id, account.id)).toMatchObject({
      status: "ready",
      deploymentId: depId,
    });
    await expect(cloud.mutate(id, "reissue")).rejects.toThrow("still working can only be replaced");
  });

  it("reissues an unready replacement generation while keeping the Deployment, backups, and restore transfer", async () => {
    const { id, account } = await buy();
    const first = (await getDesired(id))!;
    const firstBoot = await bootable(first);
    expect((await complete(first)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    expect(
      await claimer(fakeHome({ hostname: first.hostname, boot: firstBoot }).fetch).runOnce(),
    ).toBe(1);
    const depId = DeploymentIdSchema.parse(identity.deploymentId);
    const backupId = `dbk_${randomUUID()}`;
    await database
      .insertInto("deploymentBackups")
      .values({
        id: backupId,
        deploymentId: depId,
        accountId: account.id,
        epoch: 1,
        archiveId: randomUUID(),
        quiesced: false,
        state: "completed",
        objectKey: `backups/${backupId}`,
        uploadId: null,
        wrappedKey: "wrapped-test-key",
        manifest: JSON.stringify({
          archiveId: randomUUID(),
          createdAt: now.toISOString(),
          quiesced: false,
          sourceEpoch: 1,
          hostVersion: "1.0.0",
          postgresMajor: 17,
          latestMigration: "0001_baseline",
        }),
        sizeBytes: 64,
        createdAt: now,
        completedAt: now,
      })
      .execute();

    await cloud.mutate(id, "replace");
    const gen2 = (await getDesired(id))!;
    await bootable(gen2);
    // Gen 2 failed before completing adoption; operator reissues bootstrap for gen 3.
    await cloud.mutate(id, "reissue");
    const gen3 = (await getDesired(id))!;
    expect(gen3.generation).toBe(gen2.generation + 1);
    expect(gen3.waitingToAdopt).toBeUndefined();
    const gen3Boot = await bootable(gen3);
    expect(gen3Boot.adoptsDeploymentId).toBe(depId);
    expect(
      await database
        .selectFrom("deploymentBackups")
        .select("id")
        .where("id", "=", backupId)
        .executeTakeFirst(),
    ).toEqual({ id: backupId });
    expect(
      await database
        .selectFrom("deploymentTransfers")
        .select(["kind", "state", "backupId"])
        .where("deploymentId", "=", depId)
        .execute(),
    ).toEqual([{ kind: "restore", state: "ready", backupId }]);
  });

  it("renews an unused token in place when only the create fence was checked", async () => {
    const { id } = await buy();
    const current = (await getDesired(id))!;
    const check = await http({
      method: "POST",
      url: `/v1/cloud-computers/${id}/check`,
      headers: leaseHeaders(),
      payload: { operation: "create", revision: current.revision },
    });
    expect(check.json()).toEqual({ allowed: true });
    await cloud.mutate(id, "reissue");
    const updated = (await getDesired(id))!;
    expect(updated.generation).toBe(current.generation);
    expect(updated.bootstrapToken).not.toBe(current.bootstrapToken);
  });

  it("requires the dedicated Stripe portal configuration at the account-facing endpoint", async () => {
    const { account } = await buy();
    stripe.validatePortal.mockRejectedValueOnce(
      new ControlPlaneError("unavailable", "Unsupported portal configuration", {
        reason: "cloud-computer-billing-problem",
      }),
    );
    const blocked = await requestAs(account, "POST", accountCloudComputerBillingPortalPath);
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json()).toMatchObject({ error: { reason: "cloud-computer-billing-problem" } });
    expect(stripe.portal).not.toHaveBeenCalled();

    const opened = await requestAs(account, "POST", accountCloudComputerBillingPortalPath);
    expect(opened.json()).toEqual({ url: portalUrl });
    expect(stripe.portal.mock.calls[0]?.[2]).toBe("bpc_cloud");
  });

  it("reissues a never-ready boot-completed Home with a clean pin and fresh credentials", async () => {
    const { id } = await buy();
    const oldEndpoint = await cloud.addEgressEndpoint({
      url: "https://old.example.test:8443",
      username: "first-user",
      password: "first-secret",
    });
    const original = (await getDesired(id))!;
    const first = await bootable(original);
    expect((await complete(original)).statusCode).toBe(200);
    expect(await cloud.assignEgress(id)).toMatchObject({ endpointId: oldEndpoint });
    await cloud.addEgressEndpoint({
      url: "https://new.example.test:8443",
      username: "next-user",
      password: "next-secret",
    });
    await cloud.mutate(id, "reissue");
    const next = (await getDesired(id))!;
    expect(next.generation).toBe(original.generation + 1);
    expect(next.observedIdentity).toBeUndefined();
    expect(next.bootCompleted).toBe(false);
    expect((await complete(original)).statusCode).toBe(401);
    const replacement = await bootable(next);
    expect(replacement.setupCodeDigest).not.toBe(first.setupCodeDigest);
    expect(replacement.managedHome?.oidc.clientSecret).not.toBe(
      first.managedHome?.oidc.clientSecret,
    );
    expect(replacement.backup.prefix).not.toBe(first.backup.prefix);
    expect(replacement.backup.password).not.toBe(first.backup.password);
    expect(replacement).not.toHaveProperty("egress");
    expect((await cloud.listEgressEndpoints()).filter((entry) => entry.needsRotation)).toHaveLength(
      1,
    );
  });

  it("returns a retryable failure and logs a redacted error for a malformed paid subscription Checkout", async () => {
    const paid = await webhook("checkout.session.completed", {
      id: "cs_malformed",
      mode: "subscription",
      payment_status: "paid",
      stray: "private-input",
    });
    expect(paid.statusCode).toBe(503);
    expect(paid.json()).toMatchObject({
      error: { message: "Could not interpret a paid Stripe Checkout Session" },
    });
    expect(logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        route: cloudComputerStripeWebhookPath,
        status: 503,
        code: "unavailable",
        msg: "request failed",
      }),
    );
    const diagnostics = logs.join("");
    expect(diagnostics).not.toContain("Could not interpret a paid Stripe Checkout Session");
    expect(diagnostics).not.toContain("private-input");
  });

  describe("one Opensteer per Account", () => {
    const personal = new PersonalRemoteAccountService({
      auth,
      database,
      issuer: publicOrigin,
      operationCipher: new PersonalAccountLinkOperationCipher(
        Buffer.alloc(32, 11).toString("base64url"),
      ),
    });
    /** A Mac's Home asks to become this Account's Opensteer. */
    const linkMac = (accountId: ControlPlaneAccountId, via = personal) => {
      const keys = generateKeyPairSync("ed25519");
      const authority = PersonalHostAccountAuthoritySchema.parse({
        canonicalOrigin: "http://127.0.0.1:4310",
        deploymentId: createId("deployment"),
        hostInstanceId: createId("hostInstance"),
        hostKey: { algorithm: "Ed25519" },
        deploymentShape: { kind: "personal" },
      });
      return via.issueLinkChallenge(accountId, {
        authorityEnvelope: HostDiscoveryEnvelopeSchema.parse({
          document: authority,
          publicKey: {
            algorithm: "Ed25519",
            spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
          },
          signature: sign(null, hostDiscoverySigningBytes(authority), keys.privateKey).toString(
            "base64url",
          ),
        }),
        name: "This Mac",
        operationId: PersonalHostAccountLinkOperationIdSchema.parse(`plo_${randomUUID()}`),
      });
    };
    /** A Mac's Home this Account already owns, as its Deployment row stands. */
    const ownedMac = async (accountId: ControlPlaneAccountId) => {
      const id = createId("deployment");
      await database
        .insertInto("deployments")
        .values({
          accountLink: null,
          activeHostInstanceId: createId("hostInstance"),
          authorityEnvelope: null,
          canonicalOrigin: `https://mac-${randomUUID()}.test.invalid`,
          createdAt: now,
          directoryGeneration: 1,
          hostKeyFingerprint: HostKeyFingerprintSchema.parse(
            `sha256:${createHash("sha256").update(randomUUID()).digest("base64url")}`,
          ),
          reachability: "canonical",
          id,
          lifecycle: "active",
          name: "This Mac",
          oidcClientId: null,
          ownerAccountId: accountId,
          updatedAt: now,
          mainComputerKind: "mac",
          mainComputerName: "This Mac",
          mainComputerSeenAt: now,
        })
        .execute();
      return id;
    };
    const slots = (accountId: ControlPlaneAccountId) =>
      database.transaction().execute((tx) => accountOpensteerSlots(tx, accountId, { now }));
    const startCheckout = (account: Awaited<ReturnType<typeof createAccount>>, requestId: string) =>
      requestAs(account, "POST", accountCloudComputerCheckoutPath, { requestId });
    /** Boots and claims a bought Cloud Computer, which lists its Deployment for the owner. */
    async function claim(id: CloudComputerId) {
      const computer = (await getDesired(id))!;
      const booted = await bootable(computer);
      expect((await complete(computer)).statusCode).toBe(200);
      expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
      expect(
        await claimer(fakeHome({ hostname: computer.hostname, boot: booted }).fetch).runOnce(),
      ).toBe(1);
    }
    const macRefusal = {
      code: "conflict",
      reason: "account-deployment-quota-exceeded",
      message: "This account already has Opensteer.",
    };
    const cloudRefusal = {
      reason: "account-opensteer-exists",
      message:
        "Opensteer already runs on another computer. To move it there, choose Change… next to Main computer in Devices.",
    };

    it("holds the slot from checkout, through payment and preparation, to the claimed Home", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect(await slots(account.id)).toBe(1);
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);

      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(await slots(account.id)).toBe(1);
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);

      await claim(id);
      // Its Deployment row and its Cloud Computer are one Opensteer, not two.
      expect(await slots(account.id)).toBe(1);
      await expect(directory.listDeployments(account.id)).resolves.toHaveLength(1);
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);
      // The checkout replays as before, and its own Cloud Computer never refuses it.
      expect((await startCheckout(account, order.requestId)).json()).toEqual({ url: checkoutUrl });
      expect((await startCheckout(account, randomUUID())).json()).toMatchObject({
        error: { reason: "cloud-computer-already-exists" },
      });
    });

    it("counts a Cloud Computer once when its claim commits while a Mac link is counting", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const computer = (await getDesired(id))!;
      const booted = await bootable(computer);
      expect((await complete(computer)).statusCode).toBe(200);
      expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
      // Booted but not yet claimed: the Cloud Computer is the slot, with no Deployment row.
      expect(await slots(account.id)).toBe(1);

      // The link holds the capacity lock and stops right after its first count of owned
      // Deployments. The claim takes the same capacity lock, so it waits for the link to settle
      // and neither ordering can ever admit a second Opensteer.
      const pause = new PauseAfterFirstDeploymentCount();
      const paused = new PersonalRemoteAccountService({
        auth,
        database: database.withPlugin(pause),
        issuer: publicOrigin,
        operationCipher: new PersonalAccountLinkOperationCipher(
          Buffer.alloc(32, 11).toString("base64url"),
        ),
      });
      const linking = linkMac(account.id, paused);
      linking.catch(() => undefined);
      await pause.reached;
      const claiming = claimer(
        fakeHome({ hostname: computer.hostname, boot: booted }).fetch,
      ).runOnce();
      pause.release();

      await expect(linking).rejects.toMatchObject(macRefusal);
      await expect(claiming).resolves.toBe(1);
      expect(await slots(account.id)).toBe(1);
      await expect(directory.listDeployments(account.id)).resolves.toHaveLength(1);
      await expect(
        database
          .selectFrom("personalHostAccountLinkChallenges")
          .select("challengeId")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([]);
    });

    it("keeps the account's existing Deployment and backups intact when a Cloud Computer is replaced", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      await claim(id);
      const depId = DeploymentIdSchema.parse(identity.deploymentId);
      const backupId = `dbk_${randomUUID()}`;
      await database
        .insertInto("deploymentBackups")
        .values({
          id: backupId,
          deploymentId: depId,
          accountId: account.id,
          epoch: 1,
          archiveId: randomUUID(),
          quiesced: false,
          state: "completed",
          objectKey: `backups/${backupId}`,
          uploadId: null,
          wrappedKey: "wrapped-test-key",
          manifest: JSON.stringify({
            archiveId: randomUUID(),
            createdAt: now.toISOString(),
            quiesced: false,
            sourceEpoch: 1,
            hostVersion: "1.0.0",
            postgresMajor: 17,
            latestMigration: "0001_baseline",
          }),
          sizeBytes: 64,
          createdAt: now,
          completedAt: now,
        })
        .execute();
      const first = (await getDesired(id))!;
      await cloud.mutate(id, "replace");
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([{ id: depId }]);
      expect(await slots(account.id)).toBe(1);
      const nextDesired = (await getDesired(id))!;
      expect(nextDesired.generation).toBe(first.generation + 1);
      expect(nextDesired.waitingToAdopt).toBeUndefined();
      const nextBoot = await bootable(nextDesired);
      expect(nextBoot.adoptsDeploymentId).toBe(depId);
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: depId,
      });
      await expect(cloud.claimDue()).resolves.toBeUndefined();
    });

    it("refuses a checkout before Stripe while a Mac is linking the Account's Opensteer", async () => {
      const linking = await createAccount();
      await linkMac(linking.id);
      for (const account of [linking]) {
        const refused = await startCheckout(account, randomUUID());
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({ error: cloudRefusal });
        await expect(
          database
            .selectFrom("cloudComputerCheckouts")
            .select("requestId")
            .where("accountId", "=", account.id)
            .execute(),
        ).resolves.toEqual([]);
      }
      expect(checkout).not.toHaveBeenCalled();
    });

    it("takes a checkout while a Mac holds the Account's Opensteer as moving it there, in the same slot", async () => {
      const account = await createAccount();
      const mac = await ownedMac(account.id);
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "adoptDeploymentId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(bought.adoptDeploymentId).toBe(mac);
      expect(await slots(account.id)).toBe(1);
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);
      // A second Cloud Computer purchase while one is already waiting to adopt is refused.
      const secondCheckout = await startCheckout(account, randomUUID());
      expect(secondCheckout.statusCode).toBe(409);
      expect(secondCheckout.json()).toMatchObject({
        error: { code: "conflict", reason: "cloud-computer-already-exists" },
      });
      // Before the VM boots, the view is preparing with adoptsDeploymentId; after boot it is waiting-for-opensteer.
      expect(await cloud.listForAccount(account.id)).toEqual([
        expect.objectContaining({
          id: bought.id,
          status: "preparing",
          adoptsDeploymentId: mac,
        }),
      ]);
      // It waits for the Opensteer to move onto it: no Home of its own is claimed for it.
      const computer = (await getDesired(bought.id))!;
      const booted = await bootable(computer);
      expect(booted.adoptsDeploymentId).toBe(mac);
      expect(await cloud.listForAccount(account.id)).toEqual([
        expect.objectContaining({
          id: bought.id,
          status: "waiting-for-opensteer",
          adoptsDeploymentId: mac,
        }),
      ]);
      expect((await complete(computer)).statusCode).toBe(409);
      await expect(cloud.claimDue()).resolves.toBeUndefined();
    });

    it("rebuilds a paid Cloud Computer waiting to adopt an abandoned Opensteer as a fresh one", async () => {
      const account = await createAccount();
      const mac = await ownedMac(account.id);
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const waiting = (await getDesired(bought.id))!;
      expect((await bootable(waiting)).adoptsDeploymentId).toBe(mac);

      // The Mac is lost with no backup; its owner chooses "Start new".
      await database
        .updateTable("deployments")
        .set({ leaseExpiresAt: new Date(now.getTime() - 1_000) })
        .where("id", "=", mac)
        .execute();
      const abandoned = await requestAs(account, "POST", accountDeploymentAbandonPath(mac));
      expect(abandoned.statusCode, abandoned.body).toBe(200);
      expect(abandoned.json()).toEqual({ status: "abandoned" });

      // Its next boot generation installs a new Opensteer instead of waiting for the old one.
      const rebuilt = (await getDesired(bought.id))!;
      expect(rebuilt.generation).toBe(waiting.generation + 1);
      expect(rebuilt.bootstrapToken).not.toBe(waiting.bootstrapToken);
      expect((await bootable(rebuilt)).adoptsDeploymentId).toBeUndefined();
    });

    it("moves Opensteer from a Mac onto a waiting Cloud Computer and back to a Mac", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      // Each main computer's Host turns Connect on with its own deployment credential; the
      // connector runs beside it (the Mac app, or the VM's connector), always at loopback.
      const provisionConnect = async (credential: string, hostInstanceId: string) =>
        connectLifecycle.provision(
          await directory.authenticateHostCredential(bearer(credential)),
          macHost.deploymentId,
          {
            hostInstanceId: hostInstanceId as never,
            localOrigin: "http://127.0.0.1:4310",
            operationId: `cop_${randomUUID()}` as never,
          },
        );
      const connectResource = () =>
        database
          .selectFrom("deploymentConnectResources")
          .select(["state", "handoffOperationId", "hostname"])
          .where("deploymentId", "=", macHost.deploymentId)
          .executeTakeFirstOrThrow();
      const stableAddress = `https://connect-${macHost.deploymentId.slice("dep_".length)}.connect.test.invalid`;
      await expect(provisionConnect(macCredential, macHost.hostInstanceId)).resolves.toMatchObject({
        routeOrigin: stableAddress,
      });
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "hostname"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const desired = (await getDesired(bought.id))!;
      const booted = await bootable(desired);
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;

      // Before a transfer is ready, the Cloud Computer polls and sees no claim.
      const emptyClaim = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(bought.id),
        headers: { authorization: oidcAuth },
      });
      expect(emptyClaim.statusCode).toBe(200);
      expect(emptyClaim.json()).toEqual({ claim: null });

      // The Mac starts a change to this Cloud Computer, writes a quiesced backup, and attaches it.
      const begun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          target: { kind: "cloud-computer", computerId: bought.id },
        },
      });
      expect(begun.statusCode).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      now = new Date(now.getTime() + 1_000);
      const archiveId = randomUUID();
      const backupBegun = await http({
        method: "POST",
        url: hostBackupsPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          archiveId,
          quiesced: true,
        },
      });
      expect(backupBegun.statusCode).toBe(200);
      const { backupId } = backupBegun.json() as { backupId: string };
      const partResp = await http({
        method: "POST",
        url: hostBackupPartsPath(backupId),
        headers: { authorization: bearer(macCredential) },
        payload: { partNumber: 1 },
      });
      const bytes = randomBytes(48);
      const etag = backupStorage.put((partResp.json() as { url: string }).url, bytes);
      const completedBackup = await http({
        method: "POST",
        url: hostBackupCompletePath(backupId),
        headers: { authorization: bearer(macCredential) },
        payload: {
          parts: [{ partNumber: 1, etag }],
          sizeBytes: bytes.byteLength,
          manifest: {
            archiveId,
            createdAt: now.toISOString(),
            quiesced: true,
            sourceEpoch: 1,
            hostVersion: "1.0.0",
            postgresMajor: 17,
            latestMigration: "0001_baseline",
          },
        },
      });
      expect(completedBackup.statusCode).toBe(200);
      const attached = await http({
        method: "POST",
        url: hostTransferArchivePath(transferId),
        headers: { authorization: bearer(macCredential) },
        payload: { backupId },
      });
      expect(attached.statusCode).toBe(200);

      // The Cloud Computer claims the ready transfer and completes it with its canonical origin.
      const claimedResp = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(bought.id),
        headers: { authorization: oidcAuth },
      });
      expect(claimedResp.statusCode).toBe(200);
      const { claim: claimed } = claimedResp.json() as {
        claim: Parameters<typeof completionRequest>[0];
      };
      expect(claimed).toMatchObject({
        transferId,
        deploymentId: macHost.deploymentId,
        fromEpoch: 1,
      });
      expect(backupStorage.get(claimed.archive.url)).toEqual(bytes);
      const cloudHost = testHost(macHost.deploymentId, `https://${bought.hostname}`);
      const completeResp = await http({
        method: "POST",
        url: hostTransferCompletePath(transferId),
        payload: {
          ...completionRequest(claimed, cloudHost, { issuedAt: now }),
          mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
        },
      });
      expect(completeResp.statusCode).toBe(200);
      const completed = completeResp.json() as {
        deploymentCredential: string;
        epoch: number;
      };
      expect(completed.epoch).toBe(2);
      // The flip cut the Mac's connector off (its tunnel deleted after commit), the Mac's old
      // credential fetches nothing, and the Cloud Computer's Host gets the very same address.
      await expect(connectResource()).resolves.toMatchObject({
        state: "revoked",
        handoffOperationId: null,
      });
      expect(connectProvider.calls.at(-1)).toMatchObject({ call: "delete" });
      await expect(provisionConnect(macCredential, macHost.hostInstanceId)).rejects.toMatchObject({
        code: "unauthorized",
      });
      await expect(
        provisionConnect(completed.deploymentCredential, cloudHost.hostInstanceId),
      ).resolves.toMatchObject({ routeOrigin: stableAddress });

      // The Cloud Computer is now ready and listed as this Deployment's computer; the old Mac is superseded.
      expect(await cloud.listForAccount(account.id)).toEqual([
        expect.objectContaining({
          id: bought.id,
          status: "ready",
          address: `https://connect-${macHost.deploymentId.slice("dep_".length)}.connect.test.invalid`,
          deploymentId: macHost.deploymentId,
        }),
      ]);
      const dirAfterToCloud = await requestAs(
        account,
        "GET",
        "/v1/account/deployments?understands=canonical-personal",
      );
      expect(dirAfterToCloud.statusCode).toBe(200);
      expect(dirAfterToCloud.json()).toMatchObject({
        deployments: [
          expect.objectContaining({
            id: macHost.deploymentId,
            epoch: 2,
            // Still routed: the move kept the one stable address.
            reachability: "routed",
            authority: expect.objectContaining({ canonicalOrigin: `https://${bought.hostname}` }),
            mainComputer: expect.objectContaining({ kind: "cloud-computer" }),
          }),
        ],
      });
      const superseded = await http({
        method: "POST",
        url: hostLeasePath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          mainComputer: { kind: "mac", name: "Old Mac" },
        },
      });
      expect(superseded.statusCode).toBe(200);
      expect(superseded.json()).toEqual({ status: "superseded", epoch: 2 });

      // Now move Opensteer away from the Cloud Computer back onto a Mac.
      kickBilling.mockClear();
      const toMacBegun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(completed.deploymentCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: cloudHost.hostInstanceId,
          epoch: 2,
          target: { kind: "device", deviceId: "dev_new_mac", name: "New Mac" },
        },
      });
      expect(toMacBegun.statusCode).toBe(200);
      const toMacId = (toMacBegun.json() as { transferId: string }).transferId;
      now = new Date(now.getTime() + 1_000);
      const secondArchiveId = randomUUID();
      const secondBackup = await http({
        method: "POST",
        url: hostBackupsPath,
        headers: { authorization: bearer(completed.deploymentCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: cloudHost.hostInstanceId,
          epoch: 2,
          archiveId: secondArchiveId,
          quiesced: true,
        },
      });
      const secondBackupId = (secondBackup.json() as { backupId: string }).backupId;
      const secondPart = await http({
        method: "POST",
        url: hostBackupPartsPath(secondBackupId),
        headers: { authorization: bearer(completed.deploymentCredential) },
        payload: { partNumber: 1 },
      });
      const secondBytes = randomBytes(48);
      const secondEtag = backupStorage.put((secondPart.json() as { url: string }).url, secondBytes);
      expect(
        (
          await http({
            method: "POST",
            url: hostBackupCompletePath(secondBackupId),
            headers: { authorization: bearer(completed.deploymentCredential) },
            payload: {
              parts: [{ partNumber: 1, etag: secondEtag }],
              sizeBytes: secondBytes.byteLength,
              manifest: {
                archiveId: secondArchiveId,
                createdAt: now.toISOString(),
                quiesced: true,
                sourceEpoch: 2,
                hostVersion: "1.0.0",
                postgresMajor: 17,
                latestMigration: "0001_baseline",
              },
            },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await http({
            method: "POST",
            url: hostTransferArchivePath(toMacId),
            headers: { authorization: bearer(completed.deploymentCredential) },
            payload: { backupId: secondBackupId },
          })
        ).statusCode,
      ).toBe(200);
      const macClaimResp = await requestAs(account, "POST", accountTransferClaimPath(toMacId), {
        claimantKey: randomBytes(32).toString("base64url"),
        deviceId: "dev_new_mac",
      });
      expect(macClaimResp.statusCode).toBe(200);
      const nextMacHost = testHost(macHost.deploymentId);
      const backToMac = await http({
        method: "POST",
        url: hostTransferCompletePath(toMacId),
        payload: completionRequest(
          macClaimResp.json() as Parameters<typeof completionRequest>[0],
          nextMacHost,
          { issuedAt: now },
        ),
      });
      expect(backToMac.statusCode).toBe(200);
      expect(backToMac.json()).toMatchObject({ epoch: 3 });
      // And back: the Cloud Computer's connector is cut off, the Mac keeps the same address.
      await expect(connectResource()).resolves.toMatchObject({
        state: "revoked",
        handoffOperationId: null,
      });
      await expect(
        provisionConnect(completed.deploymentCredential, cloudHost.hostInstanceId),
      ).rejects.toMatchObject({ code: "unauthorized" });
      await expect(
        provisionConnect(
          (backToMac.json() as { deploymentCredential: string }).deploymentCredential,
          nextMacHost.hostInstanceId,
        ),
      ).resolves.toMatchObject({ routeOrigin: stableAddress });
      expect(kickBilling).toHaveBeenCalled();

      // The former Cloud Computer enters deletion; billing reconcile cancels its subscription.
      const formerRow = await database
        .selectFrom("cloudComputers")
        .select(["deploymentId", "deletionRequestedAt", "stripeSubscriptionId"])
        .where("id", "=", bought.id)
        .executeTakeFirstOrThrow();
      expect(formerRow.deploymentId).toBeNull();
      expect(formerRow.deletionRequestedAt).not.toBeNull();
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(stripe.cancel).toHaveBeenCalledWith(formerRow.stripeSubscriptionId);
      expect(
        (
          await database
            .selectFrom("cloudComputers")
            .select("state")
            .where("id", "=", bought.id)
            .executeTakeFirstOrThrow()
        ).state,
      ).toBe("deleted");
      const dirAfterToMac = await requestAs(account, "GET", "/v1/account/deployments");
      expect(dirAfterToMac.json()).toMatchObject({
        deployments: [
          expect.objectContaining({
            id: macHost.deploymentId,
            epoch: 3,
            reachability: "routed",
            mainComputer: expect.objectContaining({ kind: "mac" }),
          }),
        ],
      });
    });

    it("surfaces waitingCloudComputer on the lease only while booted and waiting, and cancels an open move when the purchase is cancelled", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const leaseBody = {
        deploymentId: macHost.deploymentId,
        hostInstanceId: macHost.hostInstanceId,
        epoch: 1,
        mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
      };
      const renew = async () => {
        const response = await http({
          method: "POST",
          url: hostLeasePath,
          headers: { authorization: bearer(macCredential) },
          payload: leaseBody,
        });
        expect(response.statusCode).toBe(200);
        return response.json() as {
          status: string;
          transfer: { transferId: string; state: string } | null;
          waitingCloudComputer?: { computerId: string; name: string };
        };
      };

      // Before a Cloud Computer is bought, no hint is present.
      expect((await renew()).waitingCloudComputer).toBeUndefined();

      // Paid for, but not booted far enough to adopt yet: still no hint.
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect((await renew()).waitingCloudComputer).toBeUndefined();

      // Once booted far enough to adopt (oidcClientId assigned), the hint appears.
      const desired = (await getDesired(bought.id))!;
      await bootable(desired);
      expect((await renew()).waitingCloudComputer).toEqual({
        computerId: bought.id,
        name: "Cloud Computer",
      });

      // Once a transfer is open, the hint disappears while the transfer is reported.
      const begun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          target: { kind: "cloud-computer", computerId: bought.id },
        },
      });
      expect(begun.statusCode).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      const whileMoving = await renew();
      expect(whileMoving.transfer).toMatchObject({ transferId, state: "preparing" });
      expect(whileMoving.waitingCloudComputer).toBeUndefined();

      // Cancelling the Cloud Computer purchase cancels the open transfer and removes the hint.
      const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(bought.id), {
        confirmation: cloudComputerDeleteConfirmation(bought.id),
      });
      expect(deleted.statusCode).toBe(200);
      const transferRow = await database
        .selectFrom("deploymentTransfers")
        .select(["state", "cancelledAt"])
        .where("id", "=", transferId)
        .executeTakeFirstOrThrow();
      expect(transferRow.state).toBe("cancelled");
      expect(transferRow.cancelledAt).not.toBeNull();
      const afterCancel = await renew();
      expect(afterCancel.transfer).toMatchObject({ transferId, state: "cancelled" });
      expect(afterCancel.waitingCloudComputer).toBeUndefined();
    });

    it("keeps a Cloud Computer waiting when a cancelled move's late not-holding report arrives after a newer move to it began", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const booted = await bootable((await getDesired(bought.id))!);
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;
      const begin = async () => {
        const begun = await http({
          method: "POST",
          url: hostTransfersPath,
          headers: { authorization: bearer(macCredential) },
          payload: {
            deploymentId: macHost.deploymentId,
            hostInstanceId: macHost.hostInstanceId,
            epoch: 1,
            target: { kind: "cloud-computer", computerId: bought.id },
          },
        });
        expect(begun.statusCode).toBe(200);
        return (begun.json() as { transferId: string }).transferId;
      };
      const cancel = async (transferId: string) =>
        expect(
          (
            await http({
              method: "DELETE",
              url: hostTransferPath(transferId),
              headers: { authorization: bearer(macCredential) },
            })
          ).statusCode,
        ).toBe(200);
      const notHolding = (
        transferId: string,
        reason: "cancelled" | "claim-replaced" = "cancelled",
      ) =>
        http({
          method: "POST",
          url: cloudComputerTransferNotHoldingPath(bought.id),
          headers: { authorization: oidcAuth },
          payload: { transferId, reason },
        });

      // The person took authority away: the source cancelled A and began B for the same computer.
      const first = await begin();
      await cancel(first);
      const second = await begin();
      const late = await notHolding(first);
      expect(late.statusCode).toBe(200);
      expect(late.json()).toEqual({ recorded: true, waiting: true });
      expect(
        await database
          .selectFrom("cloudComputers")
          .select(["adoptDeploymentId", "claimError"])
          .where("id", "=", bought.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ adoptDeploymentId: macHost.deploymentId, claimError: null });
      expect((await cloud.show(bought.id, account.id)).adoptsDeploymentId).toBe(
        macHost.deploymentId,
      );

      // A report whose reason is out of date (it recorded "claim-replaced", and the transfer was
      // cancelled since) is still sent back to waiting while a newer move is open, never refused.
      const stale = await notHolding(first, "claim-replaced");
      expect(stale.statusCode).toBe(200);
      expect(stale.json()).toEqual({ recorded: true, waiting: true });

      // Once no newer move is open, a report of the last one ends the wait as before, whatever
      // reason it recorded: what the transfer is now decides.
      await cancel(second);
      const final = await notHolding(second, "claim-replaced");
      expect(final.statusCode).toBe(200);
      expect(final.json()).toEqual({ recorded: true });
      expect((await cloud.show(bought.id, account.id)).adoptsDeploymentId).toBeUndefined();
    });

    it("cancels an open move when Stripe suspends the target Cloud Computer and refuses completion onto a suspended or stale-generation VM", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "hostname", "stripeSubscriptionId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const desired = (await getDesired(bought.id))!;
      const booted = await bootable(desired);
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;

      // Mac opens a move, uploads a quiesced backup, attaches it, and the VM claims it.
      const beginReadyMove = async () => {
        const begun = await http({
          method: "POST",
          url: hostTransfersPath,
          headers: { authorization: bearer(macCredential) },
          payload: {
            deploymentId: macHost.deploymentId,
            hostInstanceId: macHost.hostInstanceId,
            epoch: 1,
            target: { kind: "cloud-computer", computerId: bought.id },
          },
        });
        expect(begun.statusCode).toBe(200);
        const { transferId } = begun.json() as { transferId: string };
        now = new Date(now.getTime() + 1_000);
        const archiveId = randomUUID();
        const backupBegun = await http({
          method: "POST",
          url: hostBackupsPath,
          headers: { authorization: bearer(macCredential) },
          payload: {
            deploymentId: macHost.deploymentId,
            hostInstanceId: macHost.hostInstanceId,
            epoch: 1,
            archiveId,
            quiesced: true,
          },
        });
        expect(backupBegun.statusCode).toBe(200);
        const { backupId } = backupBegun.json() as { backupId: string };
        const partResp = await http({
          method: "POST",
          url: hostBackupPartsPath(backupId),
          headers: { authorization: bearer(macCredential) },
          payload: { partNumber: 1 },
        });
        const bytes = randomBytes(48);
        const etag = backupStorage.put((partResp.json() as { url: string }).url, bytes);
        expect(
          (
            await http({
              method: "POST",
              url: hostBackupCompletePath(backupId),
              headers: { authorization: bearer(macCredential) },
              payload: {
                parts: [{ partNumber: 1, etag }],
                sizeBytes: bytes.byteLength,
                manifest: {
                  archiveId,
                  createdAt: now.toISOString(),
                  quiesced: true,
                  sourceEpoch: 1,
                  hostVersion: "1.0.0",
                  postgresMajor: 17,
                  latestMigration: "0001_baseline",
                },
              },
            })
          ).statusCode,
        ).toBe(200);
        expect(
          (
            await http({
              method: "POST",
              url: hostTransferArchivePath(transferId),
              headers: { authorization: bearer(macCredential) },
              payload: { backupId },
            })
          ).statusCode,
        ).toBe(200);
        const claimedResp = await http({
          method: "POST",
          url: cloudComputerTransferClaimPath(bought.id),
          headers: { authorization: oidcAuth },
        });
        expect(claimedResp.statusCode).toBe(200);
        const { claim } = claimedResp.json() as {
          claim: Parameters<typeof completionRequest>[0];
        };
        expect(claim).toMatchObject({ transferId });
        return { transferId, claim };
      };

      const first = await beginReadyMove();
      // Stripe cancels the subscription before completion arrives: the move is cancelled so the Mac
      // unseals, and completion is refused.
      subscriptions.set(bought.stripeSubscriptionId, {
        ...subscriptions.get(bought.stripeSubscriptionId)!,
        status: "canceled",
      });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(
        await database
          .selectFrom("deploymentTransfers")
          .select(["state", "cancelledAt"])
          .where("id", "=", first.transferId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "cancelled", cancelledAt: expect.any(Date) });
      const cloudHost = testHost(macHost.deploymentId, `https://${bought.hostname}`);
      const refusedCancelled = await http({
        method: "POST",
        url: hostTransferCompletePath(first.transferId),
        payload: {
          ...completionRequest(first.claim, cloudHost, { issuedAt: now }),
          mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
        },
      });
      expect(refusedCancelled.statusCode).toBe(409);

      // Even if a completion somehow races a suspension (transfer still ready), placement/flip under
      // the target row lock refuses a suspended/unpaid VM and leaves the Mac as main computer.
      await database
        .updateTable("deploymentTransfers")
        .set({ state: "ready", cancelledAt: null })
        .where("id", "=", first.transferId)
        .execute();
      const refusedSuspended = await http({
        method: "POST",
        url: hostTransferCompletePath(first.transferId),
        payload: {
          ...completionRequest(first.claim, cloudHost, { issuedAt: now }),
          mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
        },
      });
      expect(refusedSuspended.statusCode).toBe(409);
      expect(refusedSuspended.json()).toMatchObject({
        error: { reason: "main-computer-target-unavailable" },
      });

      // Re-activate billing and bump the Cloud Computer to generation 2: a stale generation-1
      // completion token must still be refused under the target row lock.
      subscriptions.set(bought.stripeSubscriptionId, {
        ...subscriptions.get(bought.stripeSubscriptionId)!,
        status: "active",
      });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      await cloud.mutate(bought.id, "reissue");
      await bootable((await getDesired(bought.id))!);
      const refusedStaleGen = await http({
        method: "POST",
        url: hostTransferCompletePath(first.transferId),
        payload: {
          ...completionRequest(first.claim, cloudHost, { issuedAt: now }),
          mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
        },
      });
      expect(refusedStaleGen.statusCode).toBe(409);
      expect(refusedStaleGen.json()).toMatchObject({
        error: { reason: "main-computer-target-unavailable" },
      });

      // The Mac is still epoch 1 main computer throughout.
      const lease = await http({
        method: "POST",
        url: hostLeasePath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
        },
      });
      expect(lease.statusCode).toBe(200);
      expect(lease.json()).toMatchObject({ status: "current", epoch: 1 });
    });

    it("keeps a billing-lapsed Cloud Computer for 30 days, then deletes it while preserving Deployment backups for restore", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id, stripeSubscriptionId } = await database
        .selectFrom("cloudComputers")
        .select(["id", "stripeSubscriptionId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      await claim(id);
      const computerRow = await database
        .selectFrom("cloudComputers")
        .select(["deploymentId"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const deploymentId = DeploymentIdSchema.parse(computerRow.deploymentId);
      const hostCredential = `osc_${randomBytes(32).toString("base64url")}`;
      const depRow = await database
        .selectFrom("deployments")
        .select(["activeHostInstanceId"])
        .where("id", "=", deploymentId)
        .executeTakeFirstOrThrow();
      await database
        .updateTable("deploymentCredentials")
        .set({ tokenHash: hashCredential(hostCredential) })
        .where("deploymentId", "=", deploymentId)
        .execute();
      const archiveId = randomUUID();
      const bStart = await http({
        method: "POST",
        url: hostBackupsPath,
        headers: { authorization: bearer(hostCredential) },
        payload: {
          deploymentId,
          hostInstanceId: depRow.activeHostInstanceId,
          epoch: 1,
          archiveId,
          quiesced: false,
        },
      });
      expect(bStart.statusCode).toBe(200);
      const { backupId } = bStart.json() as { backupId: string };
      const bPart = await http({
        method: "POST",
        url: hostBackupPartsPath(backupId),
        headers: { authorization: bearer(hostCredential) },
        payload: { partNumber: 1 },
      });
      const bytes = randomBytes(64);
      const etag = backupStorage.put((bPart.json() as { url: string }).url, bytes);
      expect(
        (
          await http({
            method: "POST",
            url: hostBackupCompletePath(backupId),
            headers: { authorization: bearer(hostCredential) },
            payload: {
              parts: [{ partNumber: 1, etag }],
              sizeBytes: bytes.byteLength,
              manifest: {
                archiveId,
                createdAt: now.toISOString(),
                quiesced: false,
                sourceEpoch: 1,
                hostVersion: "1.0.0",
                postgresMajor: 17,
                latestMigration: "0001_baseline",
              },
            },
          })
        ).statusCode,
      ).toBe(200);

      // Billing lapses: computer is suspended and exposes its 30-day keep-until date.
      const lapsedAt = now;
      subscriptions.set(stripeSubscriptionId, {
        ...subscriptions.get(stripeSubscriptionId)!,
        status: "past_due",
      });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      const expectedDelete = new Date(lapsedAt.getTime() + billingLapseKeptMilliseconds);
      expect(await cloud.listForAccount(account.id)).toEqual([
        expect.objectContaining({
          id,
          status: "suspended",
          reasonCode: "cloud-computer-billing-problem",
          lapseDeletesAt: expectedDelete.toISOString(),
        }),
      ]);

      // Day 29: still kept.
      now = new Date(lapsedAt.getTime() + billingLapseKeptMilliseconds - 24 * 60 * 60 * 1_000);
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(
        (
          await database
            .selectFrom("cloudComputers")
            .select("deletionRequestedAt")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).deletionRequestedAt,
      ).toBeNull();

      // Day 30: enters deletion flow and cancels Stripe, while Deployment + Deployment backup stay intact.
      now = expectedDelete;
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(stripe.cancel).toHaveBeenCalledWith(stripeSubscriptionId);
      const afterLapse = await database
        .selectFrom("cloudComputers")
        .select(["state", "deploymentId", "deletionRequestedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(afterLapse.state).toBe("deleted");
      expect(afterLapse.deploymentId).toBeNull();
      expect(afterLapse.deletionRequestedAt).not.toBeNull();
      expect(
        await database
          .selectFrom("deploymentBackups")
          .select("id")
          .where("id", "=", backupId)
          .executeTakeFirst(),
      ).toEqual({ id: backupId });

      // Owner can restore the Deployment onto a Mac from the preserved backup.
      const restoreResp = await requestAs(
        account,
        "POST",
        accountDeploymentRestorePath(deploymentId),
      );
      expect(restoreResp.statusCode).toBe(200);
      expect(restoreResp.json()).toMatchObject({
        status: "opened",
        backup: { backupId },
        transfer: { kind: "restore", state: "ready" },
      });
      const restoreTransferId = (restoreResp.json() as { transfer: { transferId: string } })
        .transfer.transferId;
      const claimResp = await requestAs(
        account,
        "POST",
        accountTransferClaimPath(restoreTransferId),
        { claimantKey: randomBytes(32).toString("base64url") },
      );
      expect(claimResp.statusCode).toBe(200);
      const macTarget = testHost(deploymentId as never);
      const restoreComplete = await http({
        method: "POST",
        url: hostTransferCompletePath(restoreTransferId),
        payload: completionRequest(
          claimResp.json() as Parameters<typeof completionRequest>[0],
          macTarget,
          { issuedAt: now },
        ),
      });
      expect(restoreComplete.statusCode).toBe(200);
      expect(restoreComplete.json()).toMatchObject({ epoch: 2 });
      // `claim(id)` uses the shared fixture `identity.deploymentId` and `#endLapse` cleared its
      // `oidcClientId`, so remove it here before `resetManagedCloudTables` runs for the next test.
      await database.deleteFrom("deployments").where("id", "=", deploymentId).execute();
    });

    it("clears billingLapsedAt on rebuy so a second lapse gets a fresh 30-day recovery window", async () => {
      const account = await createAccount();
      const first = purchase(account.id);
      expect((await startCheckout(account, first.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", first.session)).statusCode).toBe(200);
      const { id, stripeSubscriptionId: firstSub } = await database
        .selectFrom("cloudComputers")
        .select(["id", "stripeSubscriptionId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();

      // First lapse: canceled and kept for 10 days.
      const firstLapseAt = now;
      subscriptions.set(firstSub, { ...subscriptions.get(firstSub)!, status: "canceled" });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(
        (
          await database
            .selectFrom("cloudComputers")
            .select(["billingStatus", "billingLapsedAt"])
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).billingLapsedAt,
      ).toEqual(firstLapseAt);

      // Rebuy 10 days later: billingLapsedAt must clear immediately (and stay clear across reconcile).
      now = new Date(firstLapseAt.getTime() + 10 * 24 * 60 * 60 * 1_000);
      const second = purchase(account.id);
      expect((await startCheckout(account, second.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", second.session)).statusCode).toBe(200);
      const { stripeSubscriptionId: secondSub, billingLapsedAt: afterRebuy } = await database
        .selectFrom("cloudComputers")
        .select(["stripeSubscriptionId", "billingLapsedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(secondSub).not.toBe(firstSub);
      expect(afterRebuy).toBeNull();
      expect((await cloud.show(id, account.id)).lapseDeletesAt).toBeUndefined();

      // 25 days later (>30 days since firstLapseAt), subscription lapses a second time:
      // must NOT delete immediately and must start a fresh 30-day window from secondLapseAt.
      const secondLapseAt = new Date(now.getTime() + 25 * 24 * 60 * 60 * 1_000);
      now = secondLapseAt;
      subscriptions.set(secondSub, { ...subscriptions.get(secondSub)!, status: "past_due" });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      const afterSecondLapse = await database
        .selectFrom("cloudComputers")
        .select(["state", "billingStatus", "billingLapsedAt", "deletionRequestedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(afterSecondLapse).toEqual({
        state: "suspended",
        billingStatus: "past_due",
        billingLapsedAt: secondLapseAt,
        deletionRequestedAt: null,
      });
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "suspended",
        lapseDeletesAt: new Date(
          secondLapseAt.getTime() + billingLapseKeptMilliseconds,
        ).toISOString(),
      });
    });

    it("initialises billingLapsedAt when a Cloud Computer is first fulfilled with lapsed billing", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      subscriptions.set(order.subscription, {
        ...subscriptions.get(order.subscription)!,
        status: "past_due",
      });
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const fulfilled = await database
        .selectFrom("cloudComputers")
        .select(["state", "billingStatus", "billingLapsedAt"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(fulfilled).toEqual({
        state: "suspended",
        billingStatus: "past_due",
        billingLapsedAt: now,
      });
    });

    it("lets exactly one of a checkout and a Mac link win when they race", async () => {
      for (let round = 0; round < 4; round += 1) {
        const account = await createAccount();
        const order = purchase(account.id);
        const [bought, linked] = await Promise.allSettled([
          startCheckout(account, order.requestId),
          linkMac(account.id),
        ]);
        expect(bought.status).toBe("fulfilled");
        const checkedOut = bought.status === "fulfilled" && bought.value.statusCode === 200;
        expect(checkedOut).toBe(linked.status === "rejected");
        if (checkedOut) expect(linked).toMatchObject({ reason: macRefusal });
        else if (bought.status === "fulfilled")
          expect(bought.value.json()).toMatchObject({ error: cloudRefusal });
        expect(await slots(account.id)).toBe(1);
        await database
          .updateTable("cloudComputerCheckouts")
          .set({ status: "expired" })
          .where("accountId", "=", account.id)
          .execute();
        // Its checkout gives back the backup target it held, as an expiry does.
        await database
          .updateTable("cloudComputerBackupTargets")
          .set({ checkoutKey: null })
          .where("checkoutKey", "is not", null)
          .execute();
      }
    });

    it("adopts a Mac's Opensteer when the purchase started before the Mac linked and was paid after", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      // The Mac's Opensteer appears while the checkout is open, before Stripe pays.
      const mac = await ownedMac(account.id);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "adoptDeploymentId", "deploymentId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(bought.adoptDeploymentId).toBe(mac);
      expect(bought.deploymentId).toBeNull();
      const computer = (await getDesired(bought.id))!;
      const booted = await bootable(computer);
      expect(booted.adoptsDeploymentId).toBe(mac);
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: mac,
      });
      await expect(cloud.claimDue()).resolves.toBeUndefined();
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([{ id: mac }]);
      expect(await slots(account.id)).toBe(1);
    });

    it("reboots into a fresh adoption generation at recordClaim if an Opensteer appeared after payment and before claim", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const computer = (await getDesired(id))!;
      const booted = await bootable(computer);
      expect((await complete(computer)).statusCode).toBe(200);
      expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });

      // A Mac's Opensteer appears before the claim records its Deployment.
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const mac = macHost.deploymentId;
      expect(
        await claimer(fakeHome({ hostname: computer.hostname, boot: booted }).fetch).runOnce(),
      ).toBe(1);

      // The Account must bump to a fresh generation and NOT advertise waitingToAdopt /
      // waitingCloudComputer until the new VM boots into adoption mode.
      const updated = await database
        .selectFrom("cloudComputers")
        .select([
          "generation",
          "adoptDeploymentId",
          "deploymentId",
          "hostKeyFingerprint",
          "bootstrapReceiptAt",
          "oidcClientId",
          "sealedOidcClientSecret",
          "providerServerId",
          "previousProviderServerId",
          "phase",
        ])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(updated).toEqual({
        generation: computer.generation + 1,
        adoptDeploymentId: mac,
        deploymentId: null,
        hostKeyFingerprint: null,
        bootstrapReceiptAt: null,
        oidcClientId: null,
        sealedOidcClientSecret: null,
        providerServerId: null,
        previousProviderServerId: "7",
        phase: "provisioning",
      });
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "preparing",
        adoptsDeploymentId: mac,
      });
      const nextGen = (await getDesired(id))!;
      expect(nextGen).toMatchObject({
        generation: computer.generation + 1,
        previousProviderServerId: 7,
        bootCompleted: false,
      });
      expect(nextGen.bootstrapToken).toBeDefined();
      expect(nextGen.waitingToAdopt).toBeUndefined();
      // The Mac's lease renewal does not see waitingCloudComputer before generation 2 boots.
      const renew = async () =>
        (
          await http({
            method: "POST",
            url: hostLeasePath,
            headers: { authorization: bearer(macCredential) },
            payload: {
              deploymentId: mac,
              hostInstanceId: macHost.hostInstanceId,
              epoch: 1,
              mainComputer: { kind: "mac", name: "Mac" },
            },
          })
        ).json() as { waitingCloudComputer?: { computerId: string; name: string } };
      expect((await renew()).waitingCloudComputer).toBeUndefined();

      // Once generation 2 boots via /boot, it receives adoptsDeploymentId, waitingToAdopt flips
      // true, and the Mac sees the waiting Cloud Computer hint.
      const gen2Boot = await bootable(nextGen);
      expect(gen2Boot.adoptsDeploymentId).toBe(mac);
      expect((await getDesired(id))?.waitingToAdopt).toBe(true);
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: mac,
      });
      expect((await renew()).waitingCloudComputer).toEqual({
        computerId: id,
        name: "Cloud Computer",
      });
      // Generation 1's old OIDC credentials can no longer poll transfer/claim, while gen 2's can.
      const gen1Auth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;
      const gen2Auth = `Basic ${Buffer.from(
        `${gen2Boot.managedHome!.oidc.clientId}:${gen2Boot.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;
      expect(
        (
          await http({
            method: "POST",
            url: cloudComputerTransferClaimPath(id),
            headers: { authorization: gen1Auth },
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await http({
            method: "POST",
            url: cloudComputerTransferClaimPath(id),
            headers: { authorization: gen2Auth },
          })
        ).json(),
      ).toEqual({ claim: null });
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([{ id: mac }]);
      expect(await slots(account.id)).toBe(1);
      await expect(cloud.claimDue()).resolves.toBeUndefined();
    });

    /** Its Opensteer on the owner's own server: a Deployment that keeps no lease. */
    const selfHosted = async (accountId: ControlPlaneAccountId) => {
      const id = await ownedMac(accountId);
      await database
        .updateTable("deployments")
        .set({ mainComputerKind: null, mainComputerName: null, mainComputerSeenAt: null })
        .where("id", "=", id)
        .execute();
      return id;
    };
    const accountDeployments = (accountId: ControlPlaneAccountId) =>
      database
        .selectFrom("deployments")
        .select(["id", "mainComputerKind"])
        .where("ownerAccountId", "=", accountId)
        .execute();

    it("refunds a purchase rather than adopt an Opensteer that keeps no lease, appearing while payment was open", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      const home = await selfHosted(account.id);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      expect(stripe.refundCheckout).toHaveBeenCalledWith(order.session);
      await expect(
        database
          .selectFrom("cloudComputerCheckouts")
          .select("status")
          .where("accountId", "=", account.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ status: "refunded" });
      await expect(
        database
          .selectFrom("cloudComputers")
          .select("id")
          .where("accountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([]);
      await expect(accountDeployments(account.id)).resolves.toEqual([
        { id: home, mainComputerKind: null },
      ]);
    });

    it("refunds a re-subscription of a cancelled Cloud Computer rather than adopt an Opensteer that keeps no lease", async () => {
      const account = await createAccount();
      const first = purchase(account.id);
      expect((await startCheckout(account, first.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", first.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      await database
        .updateTable("cloudComputers")
        .set({ billingStatus: "canceled" })
        .where("id", "=", id)
        .execute();
      const again = purchase(account.id);
      expect((await startCheckout(account, again.requestId)).statusCode).toBe(200);
      const home = await selfHosted(account.id);
      expect((await webhook("checkout.session.completed", again.session)).statusCode).toBe(200);
      expect(stripe.refundCheckout).toHaveBeenCalledWith(again.session);
      await expect(
        database
          .selectFrom("cloudComputers")
          .select(["adoptDeploymentId", "deploymentId", "stripeSubscriptionId"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        adoptDeploymentId: null,
        deploymentId: null,
        stripeSubscriptionId: first.subscription,
      });
      await expect(accountDeployments(account.id)).resolves.toEqual([
        { id: home, mainComputerKind: null },
      ]);
    });

    it("stops a claim with a reason the person sees, rather than adopt an Opensteer that keeps no lease", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const computer = (await getDesired(id))!;
      const booted = await bootable(computer);
      expect((await complete(computer)).statusCode).toBe(200);
      expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });

      // An Opensteer on the owner's own server appears before the claim records its Deployment.
      const home = await selfHosted(account.id);
      expect(
        await claimer(fakeHome({ hostname: computer.hostname, boot: booted }).fetch).runOnce(),
      ).toBe(1);

      await expect(
        database
          .selectFrom("cloudComputers")
          .select(["generation", "adoptDeploymentId", "deploymentId", "bootstrapReceiptAt"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        generation: computer.generation,
        adoptDeploymentId: null,
        deploymentId: expect.stringMatching(/^dep_/u),
        bootstrapReceiptAt: null,
      });
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-claim-failed",
        reason:
          "Opensteer already runs on another computer of yours and stays there, unchanged. Delete this Cloud Computer, or contact support.",
      });
      await expect(accountDeployments(account.id)).resolves.toEqual([
        { id: home, mainComputerKind: null },
      ]);
      await expect(cloud.claimDue()).resolves.toBeUndefined();
    });

    it("refuses a Mac owner's checkout before Stripe when transfers are not configured", async () => {
      const noTransferStripe = {
        ...stripe,
        checkout: vi.fn(stripe.checkout),
      };
      const noTransfers = new CloudComputerStore(database, {
        backupKeyVault: { ...vault, destroy: eraseKey },
        purgeBackupStep: purge,
        onBillingAttention: billingAttention,
        config,
        accountOrigin: publicOrigin,
        portalOrigin,
        cipher,
        stripe: noTransferStripe,
        now: () => now,
      });
      await noTransfers.checkOffer();
      const account = await createAccount();
      await insertMacDeployment(database, account.id);

      await expect(noTransfers.checkout(account.id, randomUUID())).rejects.toMatchObject({
        code: "unavailable",
        reason: "cloud-computer-sales-not-open",
      });
      expect(noTransferStripe.checkout).not.toHaveBeenCalled();
      expect(
        await database
          .selectFrom("cloudComputerCheckouts")
          .select("requestId")
          .where("accountId", "=", account.id)
          .execute(),
      ).toEqual([]);
      expect(
        await database
          .selectFrom("cloudComputerBackupTargets")
          .select("checkoutKey")
          .where("checkoutKey", "is not", null)
          .execute(),
      ).toEqual([]);
    });

    it("never creates two Cloud Computers or two Opensteers when two purchases race", async () => {
      const account = await createAccount();
      const first = purchase(account.id);
      const second = purchase(account.id);
      const [firstStart, secondStart] = await Promise.all([
        startCheckout(account, first.requestId),
        startCheckout(account, second.requestId),
      ]);
      const statuses = [firstStart.statusCode, secondStart.statusCode].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
      const winner = firstStart.statusCode === 200 ? first : second;
      const loser = winner === first ? second : first;
      const [firstPaid, secondPaid] = await Promise.all([
        webhook("checkout.session.completed", winner.session),
        webhook("checkout.session.completed", loser.session),
      ]);
      expect(firstPaid.statusCode).toBe(200);
      expect(secondPaid.statusCode).toBe(200);
      const computers = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .execute();
      expect(computers).toHaveLength(1);
      await claim(computers[0]!.id);
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toHaveLength(1);
      expect(await slots(account.id)).toBe(1);
    });

    it("re-checks out its own claimed Cloud Computer after its subscription ended", async () => {
      const { account, order, id } = await buy();
      await claim(id);
      subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
      await cloud.reconcileBilling(() => {
        throw new Error("unexpected periodic billing failure");
      });
      expect(await cloud.show(id)).toMatchObject({ status: "suspended" });
      // Its own Deployment and Cloud Computer are not another Opensteer.
      const again = await buy(account);
      expect(again.id).toBe(id);
      // While it was canceled, a Mac could not take the slot its Deployment still held.
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);
    });

    it("keeps a waiting-to-adopt computer healthy past the readiness deadline, heals pre-existing deadline failures, and becomes ready once adopted", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "hostname"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();

      // Before /boot: desired() does NOT mark waitingToAdopt, and view is preparing.
      const beforeBoot = (await getDesired(bought.id, "google"))!;
      expect(beforeBoot.waitingToAdopt).toBeUndefined();
      expect(beforeBoot.bootCompleted).toBe(false);
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "preparing",
        adoptsDeploymentId: macHost.deploymentId,
      });

      // Set up a live provisioner Reconciler talking to this Account.
      let vm:
        | {
            id: number;
            generation: number;
            status: "running" | "off" | "transitioning";
            ipv4: string | null;
            ipv6: string | null;
          }
        | undefined;
      let discovered: { deploymentId: string; hostKeyFingerprint: string } | undefined;
      let describeOnce: "transitioning" | undefined;
      let dnsFailure: Error | undefined;
      const { accountClient } = await vi.importActual<{
        accountClient: (
          origin: URL,
          token: () => Promise<string>,
          http: { timeoutMs: number },
          holder: string,
          provider?: "google",
          poolNetwork?: string,
        ) => {
          acquire: (signal: AbortSignal) => Promise<void>;
          check: (
            id: CloudComputerId,
            check: CloudComputerCheck,
            signal: AbortSignal,
          ) => Promise<boolean>;
          desired: (signal: AbortSignal) => Promise<readonly CloudComputerDesired[]>;
          report: (report: CloudComputerReport, signal: AbortSignal) => Promise<boolean>;
        };
      }>("../../../home-provisioner/src/account.js");
      const { Reconciler } = await vi.importActual<{
        Reconciler: new (input: unknown) => { pass: (signal: AbortSignal) => Promise<void> };
      }>("../../../home-provisioner/src/reconcile.js");
      const { RemoteRequestError, ProviderWriteRejected } = await vi.importActual<{
        RemoteRequestError: new (service: string, status: number) => Error;
        ProviderWriteRejected: new (original: Error) => Error;
      }>("../../../home-provisioner/src/http.js");
      const client = accountClient(
        listener,
        async () => provisionerToken,
        { timeoutMs: 5000 },
        lease,
        undefined,
        "10.40.0.0/20",
      );
      const makeReconciler = () =>
        new Reconciler({
          account: client,
          provider: {
            ensureFirewall: async () => 1,
            ensureFirewallAttached: async () => true,
            listManaged: async () => (vm ? [{ id: bought.id, server: vm }] : []),
            find: async (targetId: CloudComputerId) => (vm && targetId === bought.id ? [vm] : []),
            create: async ({ generation }: { generation: number }) => {
              vm = { id: 42, generation, status: "off", ipv4: "192.0.2.42", ipv6: null };
              return vm;
            },
            describe: async () => {
              if (describeOnce && vm) {
                const status = describeOnce;
                describeOnce = undefined;
                return { ...vm, status };
              }
              return vm;
            },
            powerOn: async () => {
              if (vm) vm = { ...vm, status: "running" };
            },
            powerOff: async () => {
              if (vm) vm = { ...vm, status: "off" };
            },
            delete: async () => {
              vm = undefined;
            },
          },
          dns: {
            listManaged: async () => [],
            ensureRecords: async () => {
              if (dnsFailure) {
                const err = dnsFailure;
                dnsFailure = undefined;
                throw err;
              }
            },
            removeRecords: async () => {},
          },
          discover: async () => discovered,
          accountOrigin: publicOrigin,
          image: "image",
          defaultRegion: "us-central1-a",
          defaultServerType: "e2-standard-4",
          concurrency: 1,
          readinessTimeoutMs: 10 * 60_000,
          now: () => now.getTime(),
        });
      const reconciler = makeReconciler();
      const pass = () => reconciler.pass(new AbortController().signal);

      // First reconcile creates and starts the VM; VM hasn't called /boot yet.
      await pass();
      expect(vm?.status).toBe("running");
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "preparing",
        adoptsDeploymentId: macHost.deploymentId,
      });

      // VM calls /boot and receives its OIDC client; now desired() sets waitingToAdopt: true.
      const bootResponse = await boot(beforeBoot);
      expect(bootResponse.statusCode, bootResponse.body).toBe(200);
      const booted = CloudComputerBootResponseSchema.parse(bootResponse.json());
      expect(booted.adoptsDeploymentId).toBe(macHost.deploymentId);
      const waitingDesired = (await getDesired(bought.id, "google"))!;
      expect(waitingDesired.waitingToAdopt).toBe(true);
      expect(waitingDesired.bootCompleted).toBe(false);
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });

      // Hours later (way past the 10-minute readiness deadline and 20-minute bootstrap expiry):
      // reconciler keeps the computer healthy and view stays waiting-for-opensteer.
      now = new Date(now.getTime() + 6 * 60 * 60_000);
      await pass();
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });

      // Survives a VM reboot past the deadline (off -> transitioning -> running).
      vm = { ...vm!, status: "off" };
      describeOnce = "transitioning";
      now = new Date(now.getTime() + 60_000);
      await pass();
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });
      await pass();
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });

      // A stale deadline report while waiting (e.g. racing with /boot or from an older provisioner)
      // does not mark the computer failed.
      const staleDesired = (await getDesired(bought.id))!;
      const staleDeadlineResp = await report(staleDesired, {
        phase: "failed",
        observedIdentity: null,
        lastError: cloudComputerReadinessDeadline,
        judgedReadinessStartedAt: staleDesired.readinessStartedAt,
      });
      expect(staleDeadlineResp.statusCode).toBe(200);
      expect(staleDeadlineResp.json()).toEqual({ recorded: true });
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });

      // Pre-release DB healing: a waiting-to-adopt computer that was previously flipped to failed
      // with cloudComputerReadinessDeadline heals back to waiting-for-opensteer on the next reconcile.
      await database
        .updateTable("cloudComputers")
        .set({ phase: "failed", lastError: cloudComputerReadinessDeadline })
        .where("id", "=", bought.id)
        .execute();
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-provisioning-failed",
      });
      await makeReconciler().pass(new AbortController().signal);
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });

      // Real failures (e.g. DNS 400 refusal) still turn it into needs_attention, and recover once fixed.
      dnsFailure = new ProviderWriteRejected(new RemoteRequestError("Cloudflare", 400));
      await pass();
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-provisioning-failed",
      });
      await pass();
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });

      // Now complete adoption (transfer from Mac onto this Cloud Computer).
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;
      const begun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          target: { kind: "cloud-computer", computerId: bought.id },
        },
      });
      expect(begun.statusCode).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      const archiveId = randomUUID();
      const backupBegun = await http({
        method: "POST",
        url: hostBackupsPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          archiveId,
          quiesced: true,
        },
      });
      const { backupId } = backupBegun.json() as { backupId: string };
      const partResp = await http({
        method: "POST",
        url: hostBackupPartsPath(backupId),
        headers: { authorization: bearer(macCredential) },
        payload: { partNumber: 1 },
      });
      const bytes = randomBytes(32);
      const etag = backupStorage.put((partResp.json() as { url: string }).url, bytes);
      expect(
        (
          await http({
            method: "POST",
            url: hostBackupCompletePath(backupId),
            headers: { authorization: bearer(macCredential) },
            payload: {
              parts: [{ partNumber: 1, etag }],
              sizeBytes: bytes.byteLength,
              manifest: {
                archiveId,
                createdAt: now.toISOString(),
                quiesced: true,
                sourceEpoch: 1,
                hostVersion: "1.0.0",
                postgresMajor: 17,
                latestMigration: "0001_baseline",
              },
            },
          })
        ).statusCode,
      ).toBe(200);
      expect(
        (
          await http({
            method: "POST",
            url: hostTransferArchivePath(transferId),
            headers: { authorization: bearer(macCredential) },
            payload: { backupId },
          })
        ).statusCode,
      ).toBe(200);
      const claimedResp = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(bought.id),
        headers: { authorization: oidcAuth },
      });
      const { claim: claimed } = claimedResp.json() as {
        claim: Parameters<typeof completionRequest>[0];
      };
      const cloudHost = testHost(macHost.deploymentId, `https://${bought.hostname}`);
      expect(
        (
          await http({
            method: "POST",
            url: hostTransferCompletePath(transferId),
            payload: {
              ...completionRequest(claimed, cloudHost, { issuedAt: now }),
              mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
            },
          })
        ).statusCode,
      ).toBe(200);

      // After adoption: desired() clears waitingToAdopt, sets bootCompleted and observedIdentity.
      const adoptedDesired = (await getDesired(bought.id, "google"))!;
      expect(adoptedDesired.waitingToAdopt).toBeUndefined();
      expect(adoptedDesired.bootCompleted).toBe(true);
      expect(adoptedDesired.bootstrapReceiptRecorded).toBe(true);
      expect(adoptedDesired.observedIdentity).toEqual({
        deploymentId: macHost.deploymentId,
        hostKeyFingerprint: cloudHost.fingerprint,
      });
      expect(adoptedDesired.readinessStartedAt).toBe(now.toISOString());

      // Reconciler discovers the adopted Host and keeps it ready.
      discovered = {
        deploymentId: macHost.deploymentId,
        hostKeyFingerprint: cloudHost.fingerprint,
      };
      await pass();
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "ready",
        // The Opensteer's one address, the same before and after the move.
        address: `https://connect-${macHost.deploymentId.slice("dep_".length)}.connect.test.invalid`,
        deploymentId: macHost.deploymentId,
      });

      // After adoption, normal readiness rules apply again if the Host stops answering discovery.
      discovered = undefined;
      now = new Date(now.getTime() + 10 * 60_000);
      await pass(); // First deadline while ready begins an outage (phase -> booting, clock reset).
      expect(await cloud.show(bought.id, account.id)).toMatchObject({ status: "preparing" });
      now = new Date(now.getTime() + 10 * 60_000);
      await pass(); // Second deadline while down marks it failed.
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-provisioning-failed",
      });
    });

    it("still fails an adopting computer that never booted by its readiness deadline, while normal fresh computers are unchanged", async () => {
      // Case 1: Adopting computer that never called /boot.
      const adoptingAccount = await createAccount();
      const mac = await ownedMac(adoptingAccount.id);
      const adoptingOrder = purchase(adoptingAccount.id);
      expect((await startCheckout(adoptingAccount, adoptingOrder.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", adoptingOrder.session)).statusCode).toBe(
        200,
      );
      const adopting = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", adoptingAccount.id)
        .executeTakeFirstOrThrow();
      const adoptingDesired = (await getDesired(adopting.id))!;
      expect(adoptingDesired.waitingToAdopt).toBeUndefined();
      expect(adoptingDesired.bootCompleted).toBe(false);
      // Provisioner reports provisioning (sets server ID & starts clock), never boots, then hits deadline.
      expect(
        (await report(adoptingDesired, { phase: "provisioning", observedIdentity: null })).json(),
      ).toEqual({ recorded: true });
      const afterStart = (await getDesired(adopting.id))!;
      expect(afterStart.waitingToAdopt).toBeUndefined();
      expect(
        (
          await report(afterStart, {
            phase: "failed",
            observedIdentity: null,
            lastError: cloudComputerReadinessDeadline,
            judgedReadinessStartedAt: afterStart.readinessStartedAt,
          })
        ).json(),
      ).toEqual({ recorded: true });
      expect(await cloud.show(adopting.id, adoptingAccount.id)).toMatchObject({
        status: "needs_attention",
        adoptsDeploymentId: mac,
        reasonCode: "cloud-computer-provisioning-failed",
      });

      // Case 2: Normal fresh computer (no Mac Opensteer): desired() never sets waitingToAdopt,
      // and deadline failure still produces needs_attention.
      const fresh = await buy();
      const freshDesired = (await getDesired(fresh.id))!;
      expect(freshDesired.waitingToAdopt).toBeUndefined();
      expect(freshDesired.bootCompleted).toBe(false);
      await bootable(freshDesired);
      // Even after /boot (oidcClientId assigned), a normal fresh computer is NOT waitingToAdopt.
      expect((await getDesired(fresh.id))!.waitingToAdopt).toBeUndefined();
      const afterFreshBoot = (await getDesired(fresh.id))!;
      expect(
        (
          await report(afterFreshBoot, {
            phase: "failed",
            observedIdentity: null,
            lastError: cloudComputerReadinessDeadline,
            judgedReadinessStartedAt: afterFreshBoot.readinessStartedAt,
          })
        ).json(),
      ).toEqual({ recorded: true });
      expect(await cloud.show(fresh.id, fresh.account.id)).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-provisioning-failed",
      });
    });
  });

  describe("deleting a Cloud Computer, alone or with its Account", () => {
    const deleteAccount = (account: Awaited<ReturnType<typeof createAccount>>) =>
      requestAs(account, "DELETE", "/v1/account");
    const exists = async (id: ControlPlaneAccountId) =>
      Boolean(
        await database.selectFrom("users").select("id").where("id", "=", id).executeTakeFirst(),
      );
    const computer = (id: CloudComputerDesired["id"]) =>
      database
        .selectFrom("cloudComputers")
        .select(["accountId", "state", "deletionRequestedAt", "billingSettledAt", "cancelFailedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    // The billing pass the account service runs every minute.
    const billingPass = async () => {
      const errors: unknown[] = [];
      const ran = await cloud.reconcileBilling((error) => errors.push(error));
      return { ran, errors };
    };
    const settled = async (id: CloudComputerDesired["id"]) =>
      (await computer(id)).billingSettledAt !== null;
    // Open, for this computer, and unresolved at Stripe: the lookup finds no session.
    const openCheckout = (accountId: ControlPlaneAccountId, target: CloudComputerDesired["id"]) =>
      database
        .insertInto("cloudComputerCheckouts")
        .values({
          accountId,
          requestId: randomUUID(),
          expiresAt: new Date(now.getTime() + 3_600_000),
          createdAt: now,
          lastStripeAttemptAt: now,
          targetComputerId: target,
          stripeSessionId: null,
          url: null,
          stripePriceId: "price_1",
          currency: "usd",
          status: "open",
        })
        .execute();

    it("deletes the Account at once, then cancels once, deletes the customer and settles", async () => {
      const { id, account, order } = await buy();
      await bootable((await getDesired(id))!);
      stripe.cancel.mockClear();
      const deleted = await deleteAccount(account);
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(deleted.json()).toEqual({ deleted: true });
      expect(await exists(account.id)).toBe(false);
      // Nothing touched the computer before the Account's own transaction: the database
      // recorded its deletion request as the Account's row went, and the pass is asked now.
      expect(stripe.cancel).not.toHaveBeenCalled();
      expect(kickBilling).toHaveBeenCalledOnce();
      const row = await computer(id);
      expect(row).toMatchObject({ accountId: null, billingSettledAt: null });
      expect(row.state).not.toBe("deleted");
      expect(row.deletionRequestedAt).toBeInstanceOf(Date);
      // Two passes at once: the pass's own lock lets one run.
      const passes = await Promise.all([billingPass(), billingPass()]);
      expect(passes.map(({ ran }) => ran).sort()).toEqual([false, true]);
      expect(passes.flatMap(({ errors }) => errors)).toEqual([]);
      expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
      expect(stripe.deleteIdleCustomer).toHaveBeenCalledExactlyOnceWith(order.customer);
      expect(await computer(id)).toMatchObject({ state: "deleted", cancelFailedAt: null });
      expect(await settled(id)).toBe(true);
      // Settled once: later passes leave it alone, and the machine still goes as before.
      await billingPass();
      expect(stripe.deleteIdleCustomer).toHaveBeenCalledTimes(1);
      expect(stripe.cancel).toHaveBeenCalledTimes(1);
      const deleting = (await getDesired(id))!;
      expect(deleting.state).toBe("deleted");
      expect(
        (
          await report(deleting, {
            phase: "deleted",
            providerServerId: null,
            ipv4: null,
            observedIdentity: null,
          })
        ).json(),
      ).toEqual({ recorded: true });
    });

    it("keeps cancelling while Stripe fails, then reports how long it took and refunds nothing", async () => {
      const { id, account, order } = await buy();
      await bootable((await getDesired(id))!);
      stripe.cancel.mockClear();
      stripe.cancel.mockRejectedValueOnce(new Error("Stripe unavailable"));
      // The Cloud Computer's own Delete: the first attempt fails.
      const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(id), {
        confirmation: `DELETE:${id}`,
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect((await computer(id)).cancelFailedAt).toBeInstanceOf(Date);
      stripe.cancel.mockRejectedValueOnce(new Error("Stripe unavailable"));
      // Retried by the pass, which reports Stripe's failure as any billing failure.
      expect((await billingPass()).errors).toHaveLength(1);
      expect((await computer(id)).state).not.toBe("deleted");
      expect(stripe.deleteIdleCustomer).not.toHaveBeenCalled();
      // Ten minutes on, Stripe answers.
      now = new Date(now.getTime() + 10 * 60_000);
      const { errors } = await billingPass();
      expect(stripe.cancel).toHaveBeenCalledTimes(3);
      expect(stripe.cancel).toHaveBeenLastCalledWith(order.subscription);
      expect(errors).toEqual([
        expect.objectContaining({ name: "CloudComputerCancelledLate", computerId: id }),
      ]);
      const details = billingErrorDetails(errors[0]);
      expect(details).toMatchObject({ computerId: id });
      expect(details["waitedMs"]).toBeGreaterThanOrEqual(10 * 60_000);
      // Nothing is refunded on its own: a person looks for a renewal in that time.
      expect(stripe.refundCheckout).not.toHaveBeenCalled();
      expect(await settled(id)).toBe(true);
      expect(stripe.deleteIdleCustomer).toHaveBeenCalledExactlyOnceWith(order.customer);
    });

    it("cancels at once although a checkout for the same computer is open and unresolved", async () => {
      const { id, account, order } = await buy();
      await bootable((await getDesired(id))!);
      await openCheckout(account.id, id);
      stripe.cancel.mockClear();
      const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(id), {
        confirmation: `DELETE:${id}`,
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
      expect((await computer(id)).state).toBe("deleted");
      // The checkout keeps its own path (here Stripe has no session for it, so it stays open);
      // the computer's billing settles meanwhile.
      const { errors } = await billingPass();
      expect(errors).not.toContainEqual(
        expect.objectContaining({ name: "CloudComputerDeletionUnsettled" }),
      );
      expect(await settled(id)).toBe(true);
    });

    it("cancels a deleted Account's computer on the pass although its checkout is unresolved", async () => {
      const { id, account, order } = await buy();
      await bootable((await getDesired(id))!);
      await openCheckout(account.id, id);
      stripe.cancel.mockClear();
      expect((await deleteAccount(account)).statusCode).toBe(200);
      await billingPass();
      expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
      expect((await computer(id)).state).toBe("deleted");
    });

    it("compensates a checkout paid after the Account went, as before, and never fulfils it", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      const started = await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
        requestId: order.requestId,
      });
      expect(started.statusCode, started.body).toBe(200);
      expect((await deleteAccount(account)).statusCode).toBe(200);
      // The pass closes a gone Account's open checkout.
      stripe.findCheckout.mockResolvedValue({
        id: order.session.id,
        status: "open",
        url: checkoutUrl,
        payment: undefined,
      });
      stripe.expireCheckout.mockClear();
      await billingPass();
      expect(stripe.expireCheckout).toHaveBeenCalledWith(order.session.id);
      stripe.findCheckout.mockResolvedValue(undefined);
      // A payment that still lands is cancelled and refunded, and makes no computer.
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      expect(stripe.refundCheckout).toHaveBeenCalledWith(order.session);
      expect(
        await database
          .selectFrom("cloudComputers")
          .select("id")
          .where("stripeSubscriptionId", "=", order.subscription)
          .execute(),
      ).toEqual([]);
    });

    it("cancels once when Stripe cancelled but the reply was lost, and says so", async () => {
      const { id, account } = await buy();
      await bootable((await getDesired(id))!);
      stripe.cancel.mockClear();
      // Stripe cancels, then the answer never arrives: the row can't say so yet.
      stripe.cancel.mockImplementationOnce(async (subscription) => {
        subscriptions.set(subscription, {
          ...subscriptions.get(subscription)!,
          status: "canceled",
        });
        throw new Error("reply lost");
      });
      const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(id), {
        confirmation: `DELETE:${id}`,
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect((await computer(id)).state).not.toBe("deleted");
      const { errors } = await billingPass();
      // Stripe already says cancelled: the pass marks the row and never cancels again.
      expect(stripe.cancel).toHaveBeenCalledTimes(1);
      expect((await computer(id)).state).toBe("deleted");
      expect(errors).toEqual([expect.objectContaining({ name: "CloudComputerCancelledLate" })]);
      expect(await settled(id)).toBe(true);
    });

    it("reports a row unsettled an hour after its request, naming the step that blocks", async () => {
      const { id, account } = await buy();
      await bootable((await getDesired(id))!);
      expect((await deleteAccount(account)).statusCode).toBe(200);
      stripe.cancel.mockRejectedValue(new Error("Stripe unavailable"));
      try {
        expect((await billingPass()).errors).toHaveLength(1);
        now = new Date(now.getTime() + 61 * 60_000);
        const { errors } = await billingPass();
        expect(errors).toEqual([
          expect.objectContaining({
            name: "CloudComputerDeletionUnsettled",
            computerId: id,
            step: "cancel",
          }),
        ]);
        expect(billingErrorDetails(errors[0])).toMatchObject({ computerId: id, step: "cancel" });
      } finally {
        stripe.cancel.mockReset().mockImplementation(async (subscription) => {
          subscriptions.set(subscription, {
            ...subscriptions.get(subscription)!,
            status: "canceled",
          });
        });
      }
      // Cancelled at last; then the customer step blocks.
      stripe.deleteIdleCustomer.mockRejectedValueOnce(new Error("Stripe unavailable"));
      const later = await billingPass();
      expect(later.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "CloudComputerDeletionUnsettled", step: "customer" }),
        ]),
      );
      expect(await settled(id)).toBe(false);
    });

    it("never touches a computer deleted before this release", async () => {
      const { id, account } = await buy();
      await bootable((await getDesired(id))!);
      expect(
        (
          await requestAs(account, "DELETE", accountCloudComputerPath(id), {
            confirmation: `DELETE:${id}`,
          })
        ).statusCode,
      ).toBe(200);
      const live = await buy();
      // As the previous release left them: no settlement columns yet.
      await sql`alter table public.cloud_computers drop column billing_settled_at, drop column cancel_failed_at`.execute(
        database,
      );
      await cloudComputerBillingSettledMigration.up(database);
      expect(await settled(id)).toBe(true);
      expect(await settled(live.id)).toBe(false);
      stripe.deleteIdleCustomer.mockClear();
      stripe.subscription.mockClear();
      await billingPass();
      expect(stripe.deleteIdleCustomer).not.toHaveBeenCalled();
      expect(stripe.subscription).not.toHaveBeenCalledWith(
        (
          await database
            .selectFrom("cloudComputers")
            .select("stripeSubscriptionId")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).stripeSubscriptionId,
      );
    });

    it("deletes an Account with no Cloud Computer at once, as before", async () => {
      const account = await createAccount();
      stripe.cancel.mockClear();
      const deleted = await deleteAccount(account);
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(deleted.json()).toEqual({ deleted: true });
      expect(await exists(account.id)).toBe(false);
      expect(stripe.cancel).not.toHaveBeenCalled();
    });
  });

  it("rate limits boot attempts and admits only signed Stripe webhooks", async () => {
    const id = CloudComputerIdSchema.parse(`cc_${randomUUID()}`);
    const path = cloudComputerBootPath(id);
    for (let attempt = 0; attempt < 20; attempt++) {
      const response = await http({
        method: "POST",
        url: path,
        payload: { hostname: "unknown.example.test", bootstrapToken: "guessed" },
      });
      expect(response.statusCode).toBe(401);
      expect(response.body).not.toContain("guessed");
    }
    const limited = await http({
      method: "POST",
      url: path,
      payload: { hostname: "unknown.example.test", bootstrapToken: "guessed" },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("60");
    expect(logs.join("")).not.toContain("guessed");
    const forged = await http({
      method: "POST",
      url: cloudComputerStripeWebhookPath,
      payload: { id: "evt_forged", type: "invoice.paid", data: { object: {} } },
    });
    expect(forged.statusCode).toBe(401);
    expect(await database.selectFrom("cloudComputerStripeEvents").select("id").execute()).toEqual(
      [],
    );
  });

  it("lets a waiting Cloud Computer reconcile replaced or cancelled Restore claims and report not-holding", async () => {
    const setupWaitingComputer = async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const order = purchase(account.id);
      expect(
        (
          await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
            requestId: order.requestId,
          })
        ).statusCode,
      ).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "hostname"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(
        (
          await http({
            method: "POST",
            url: cloudComputerLeasePath,
            headers: leaseHeaders(),
            payload: { holder: lease, poolNetwork: "10.40.0.0/20" },
          })
        ).statusCode,
      ).toBe(200);
      const beforeBoot = (await getDesired(bought.id, "google"))!;
      const booted = await bootable(beforeBoot);
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;

      // Complete one backup so Restore can open once the Mac's lease lapses.
      const archiveId = randomUUID();
      const backupBegun = await http({
        method: "POST",
        url: hostBackupsPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          archiveId,
          quiesced: false,
        },
      });
      expect(backupBegun.statusCode).toBe(200);
      const { backupId } = backupBegun.json() as { backupId: string };
      const partResp = await http({
        method: "POST",
        url: hostBackupPartsPath(backupId),
        headers: { authorization: bearer(macCredential) },
        payload: { partNumber: 1 },
      });
      const bytes = randomBytes(32);
      const etag = backupStorage.put((partResp.json() as { url: string }).url, bytes);
      expect(
        (
          await http({
            method: "POST",
            url: hostBackupCompletePath(backupId),
            headers: { authorization: bearer(macCredential) },
            payload: {
              parts: [{ partNumber: 1, etag }],
              sizeBytes: bytes.byteLength,
              manifest: {
                archiveId,
                createdAt: now.toISOString(),
                quiesced: false,
                sourceEpoch: 1,
                hostVersion: "1.0.0",
                postgresMajor: 18,
                latestMigration: "0181_example",
              },
            },
          })
        ).statusCode,
      ).toBe(200);
      // Expire the Mac's lease and open a Restore.
      await database
        .updateTable("deployments")
        .set({ leaseExpiresAt: new Date(now.getTime() - 10 * 60_000) })
        .where("id", "=", macHost.deploymentId)
        .execute();
      const restored = await requestAs(
        account,
        "POST",
        accountDeploymentRestorePath(macHost.deploymentId),
      );
      expect(restored.statusCode).toBe(200);
      const { transfer } = restored.json() as { transfer: { transferId: string } };
      const claimedResp = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(bought.id),
        headers: { authorization: oidcAuth },
      });
      expect(claimedResp.statusCode).toBe(200);
      const { claim } = claimedResp.json() as {
        claim: Parameters<typeof completionRequest>[0];
      };
      return { account, macHost, bought, oidcAuth, transferId: transfer.transferId, claim };
    };

    // 1. Restore claim replaced and won by a Mac -> status reports completed-elsewhere ->
    //    not-holding moves Cloud Computer to needs_attention with actionable wording.
    {
      const { account, macHost, bought, oidcAuth, transferId, claim } =
        await setupWaitingComputer();
      const tokenSha256 = createHash("sha256").update(claim.completionToken).digest("base64url");
      const activeResp = await http({
        method: "POST",
        url: cloudComputerTransferStatusPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, completionTokenSha256: tokenSha256 },
      });
      expect(activeResp.statusCode).toBe(200);
      expect(activeResp.json()).toEqual({ status: "active" });

      // A report while this computer still holds the claim of the open Restore (it kept an
      // out-of-date token, or reported too soon) ends nothing: it is told to wait and claim again.
      const premature = await http({
        method: "POST",
        url: cloudComputerTransferNotHoldingPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, reason: "claim-replaced" },
      });
      expect(premature.statusCode).toBe(200);
      expect(premature.json()).toEqual({ recorded: true, waiting: true });
      expect((await cloud.show(bought.id, account.id)).adoptsDeploymentId).toBe(
        macHost.deploymentId,
      );

      // Claim expires, a Mac replaces the claim and completes the Restore.
      now = new Date(now.getTime() + 31 * 60_000);
      const macClaimResp = await requestAs(account, "POST", accountTransferClaimPath(transferId), {
        claimantKey: randomBytes(32).toString("base64url"),
      });
      expect(macClaimResp.statusCode).toBe(200);
      const macClaim = macClaimResp.json() as Parameters<typeof completionRequest>[0];

      const replacedResp = await http({
        method: "POST",
        url: cloudComputerTransferStatusPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, completionTokenSha256: tokenSha256 },
      });
      expect(replacedResp.statusCode).toBe(200);
      expect(replacedResp.json()).toEqual({ status: "claim-replaced" });

      const winningMac = testHost(macHost.deploymentId);
      const completeResp = await http({
        method: "POST",
        url: hostTransferCompletePath(transferId),
        payload: completionRequest(macClaim, winningMac, { issuedAt: now }),
      });
      expect(completeResp.statusCode).toBe(200);

      const elsewhereResp = await http({
        method: "POST",
        url: cloudComputerTransferStatusPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, completionTokenSha256: tokenSha256 },
      });
      expect(elsewhereResp.statusCode).toBe(200);
      expect(elsewhereResp.json()).toEqual({ status: "completed-elsewhere" });

      const notHoldingResp = await http({
        method: "POST",
        url: cloudComputerTransferNotHoldingPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, reason: "completed-elsewhere" },
      });
      expect(notHoldingResp.statusCode).toBe(200);
      expect(notHoldingResp.json()).toEqual({ recorded: true });

      const view = await cloud.show(bought.id, account.id);
      expect(view).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-claim-failed",
        reason:
          "Another computer took over Opensteer, so this Cloud Computer isn’t holding it. Delete this Cloud Computer, or contact support.",
      });
      expect(view.adoptsDeploymentId).toBeUndefined();
    }

    // 2. Restore transfer cancelled while Cloud Computer waits -> status reports cancelled ->
    //    not-holding moves Cloud Computer to needs_attention with cancellation wording.
    {
      const { account, bought, oidcAuth, transferId, claim } = await setupWaitingComputer();
      const tokenSha256 = createHash("sha256").update(claim.completionToken).digest("base64url");
      const cancelResp = await requestAs(account, "DELETE", `/v1/account/transfers/${transferId}`);
      expect(cancelResp.statusCode).toBe(200);

      const statusResp = await http({
        method: "POST",
        url: cloudComputerTransferStatusPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, completionTokenSha256: tokenSha256 },
      });
      expect(statusResp.statusCode).toBe(200);
      expect(statusResp.json()).toEqual({ status: "cancelled" });

      const notHoldingResp = await http({
        method: "POST",
        url: cloudComputerTransferNotHoldingPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, reason: "cancelled" },
      });
      expect(notHoldingResp.statusCode).toBe(200);
      expect(notHoldingResp.json()).toEqual({ recorded: true });

      const view = await cloud.show(bought.id, account.id);
      expect(view).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-claim-failed",
        reason:
          "Moving Opensteer to this Cloud Computer was cancelled, so it isn’t holding Opensteer. Delete this Cloud Computer, or contact support.",
      });
      expect(view.adoptsDeploymentId).toBeUndefined();
    }
  });
});

/**
 * Holds a transaction right after the first statement that counts `deployments` returns, so a
 * test can commit another transaction between that count and whatever the holder reads next.
 */
class PauseAfterFirstDeploymentCount implements KyselyPlugin {
  readonly reached: Promise<void>;
  #arrive!: () => void;
  #resume!: () => void;
  readonly #released = new Promise<void>((resolve) => (this.#resume = resolve));
  #target: PluginTransformQueryArgs["queryId"] | undefined;
  #done = false;

  constructor() {
    this.reached = new Promise<void>((resolve) => (this.#arrive = resolve));
  }

  release() {
    this.#resume();
  }

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    // A statement's subqueries are transformed before it, so the last match is the statement run.
    const shape = JSON.stringify(args.node);
    if (!this.#done && shape.includes('"deployments"') && shape.includes('"count"'))
      this.#target = args.queryId;
    return args.node;
  }

  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    if (!this.#done && args.queryId === this.#target) {
      this.#done = true;
      this.#arrive();
      await this.#released;
    }
    return args.result;
  }
}
