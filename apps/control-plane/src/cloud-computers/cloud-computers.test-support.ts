import { resetManagedCloudTables } from "./reset.test-support.js";
import { testBackupVault } from "./backup-erasure.test-support.js";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomUUID,
  sign,
  type KeyObject,
} from "node:crypto";
import {
  accountCloudComputerCheckoutPath,
  CloudComputerBootResponseSchema,
  CloudComputerDesiredResponseSchema,
  type CloudComputerId,
  CloudComputerIdentitySchema,
  cloudComputerBootPath,
  cloudComputerBootCompletePath,
  cloudComputerClaimPath,
  cloudComputerClaimReceiptPath,
  CloudComputerClaimResponseSchema,
  cloudComputerLeasePath,
  cloudComputerLeaseHeader,
  cloudComputerStatusPath,
  cloudComputerStripeWebhookPath,
  cloudComputersDesiredPath,
  ControlPlaneAccountIdSchema,
  ManagedHomeClaimClaimsSchema,
  ManagedHomeClaimReceiptDocumentSchema,
  ManagedHomeClaimReceiptSchema,
  managedHomeClaimReceiptSigningBytes,
  type CloudComputerNegotiatedBoot,
  type CloudComputerDesired,
  type CloudComputerReport,
  type ControlPlaneAccountId,
  type ManagedHomeClaimReceipt,
  type ManagedHomeClaimRequest,
} from "@opensteer/control-plane-protocol";
import {
  HostDiscoveryDocumentSchema,
  hostDiscoverySigningBytes,
  hostKeyFingerprint,
} from "@opensteer/deployment-authority";
import { digestSecret } from "@opensteer/shared/secretDigest";
import { createLocalJWKSet, exportJWK, jwtVerify, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { connectHostname, ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { publishConnectRoute } from "../main-computer/main-computer.test-support.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { DeploymentIdSchema } from "@opensteer/core";
import { ControlPlaneAuthenticator, createControlPlaneAuth } from "../auth/auth.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { googleServiceAccountVerifier } from "./provisioner-verifier.js";
import { CloudComputerSecretCipher } from "./secret-cipher.js";
import { createControlPlaneServer } from "../server/server.js";
import type { BrowserControllerPort } from "./cloud-browser.js";
import { cloudDepartureClosed } from "./arrivals.js";
import { CloudComputerClaims } from "./claim.js";
import { PersonalRemoteAccountService } from "../account/personal-remote-account.js";
import { PersonalAccountLinkOperationCipher } from "../account/personal-account-link-operation-crypto.js";
import { PortalSessionStore } from "../portal/portal-sessions.js";
import { loadCloudComputerConfig, type CloudComputerConfig } from "./config.js";
import { fixturePlans, SinglePlanStore as CloudComputerStore } from "./purchase.test-support.js";
import { cloudComputerTransfers } from "../main-computer/cloud-computer-transfers.js";
import { MainComputerLeaseStore } from "../main-computer/lease.js";
import { DeploymentTransferService, leaseTransfer } from "../main-computer/transfers.js";
import type { StripeBilling, StripeSubscription } from "./stripe.js";

const url = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
export function integration(name: string, suite: () => void): void {
  // Only the integration launcher supplies the disposable PostgreSQL Account database.
  (url ? describe : describe.skip)(name, suite);
}
const publicOrigin = new URL("https://account.cloud-computers.example.test");
const portalOrigin = new URL("https://portal.cloud-computers.example.test");
const authSecret = "test-auth-secret-for-cloud-computers-32";
const provisionerEmail = "home@example.iam.gserviceaccount.com";
const webhookSecret = "whsec_abcdefghijklmno";
const checkoutUrl = "https://checkout.stripe.example.test/pay";
const portalUrl = "https://billing.stripe.example.test/session";
const digest = "a".repeat(64);
const services = [
  "host",
  "runner",
  "browser-runtime",
  "browser-egress",
  "channel-runtime",
  "gateway",
];
const defaultConfig = loadCloudComputerConfig({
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
  OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY: "sk_test_abcdefghijklmno",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_WEBHOOK_SECRET: webhookSecret,
  OPENSTEER_CLOUD_COMPUTER_PLANS_JSON: fixturePlans,
  OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: "price_1",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_PORTAL_CONFIGURATION_ID: "bpc_cloud",
  OPENSTEER_CLOUD_COMPUTER_SALES: "open",
  OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Cloud Computer",
  OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
  OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2900",
})!;
// The Home's own signing key: the fingerprint Account pins is the one its discovery proves.
export const homeKeys = generateKeyPairSync("ed25519");
const homeSpki = homeKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const identity = CloudComputerIdentitySchema.parse({
  deploymentId: "dep_00000000-0000-4000-8000-000000000010",
  hostKeyFingerprint: hostKeyFingerprint(homeSpki),
});

/** The one customer of an Account at the Stripe that stands in. */
const customerOf = (accountId: string) => `cus_${accountId.replaceAll("-", "")}`;

export function cloudComputerFixture(
  options: {
    arrivalsFrom?: Date;
    departuresFrom?: Date;
    preview?: NonNullable<CloudComputerConfig["preview"]>;
    snapshotCapacity?: number;
    personalLinux?: true;
    ownBrowser?: true;
    maxConnections?: number;
    browserWaitingLimit?: number;
    sales?: "invited" | "closed";
    withoutProvider?: boolean;
    billing?: CloudComputerConfig["billing"];
    workspaces?: import("./workspace-provider.js").WorkspaceProvider;
    browserApps?: readonly import("./browser-app.js").BrowserApp[];
  } = {},
) {
  const config = { ...defaultConfig, ...options };
  const database = createControlPlaneDatabase({
    connectionString: url!,
    maxConnections: options.maxConnections ?? 4,
  });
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
    previewPlan: vi.fn<NonNullable<StripeBilling["previewPlan"]>>(async () => ({
      due: 600,
      credit: 0,
    })),
    planInvoices: vi.fn<NonNullable<StripeBilling["planInvoices"]>>(async () => []),
    voidPlanInvoice: vi.fn<NonNullable<StripeBilling["voidPlanInvoice"]>>(async () => {}),
    refundPlanInvoice: vi.fn<NonNullable<StripeBilling["refundPlanInvoice"]>>(async () => true),
    changePlan: vi.fn<NonNullable<StripeBilling["changePlan"]>>(async () => {}),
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
    deleteIdleCustomer: vi.fn<StripeBilling["deleteIdleCustomer"]>(async () => true),
    createCustomer: vi.fn<StripeBilling["createCustomer"]>(async ({ accountId }) =>
      customerOf(accountId),
    ),
    keepCustomer: vi.fn<StripeBilling["keepCustomer"]>(async () => true),
    findCustomers: vi.fn<StripeBilling["findCustomers"]>(async () => []),
    findCheckout: vi.fn<StripeBilling["findCheckout"]>(async () => undefined),
    cancel: vi.fn<StripeBilling["cancel"]>(async (id) => {
      subscriptions.set(id, { ...subscriptions.get(id)!, status: "canceled" });
    }),
  } satisfies StripeBilling;
  const logs: string[] = [];
  const billingAttention = vi.fn<(message: string) => void>();
  let now = new Date();
  let app: Awaited<ReturnType<typeof createControlPlaneServer>>;
  let auth: ReturnType<typeof createControlPlaneAuth>;
  const cipher = new CloudComputerSecretCipher(Buffer.alloc(32, 5).toString("base64url"));
  const vault = testBackupVault();
  const eraseKey = vi.fn(vault.destroy);
  const purge = vi.fn<import("./backup-purge.js").BackupPurgeStep>(async () => true);
  /** What the browser service says of an exit. Asked before a login, so no test counts it as a call. */
  const readEndpoint = vi.fn(async (_endpointId: string): Promise<unknown> => ({
    endpoint: { requiresCleartextAuth: false, allowCleartextAuth: false },
  }));
  const controller = options.workspaces?.browserController;
  const second = options.workspaces?.secondBrowserController;
  const asksEndpoint =
    (port: BrowserControllerPort): BrowserControllerPort =>
    async (request, signal) =>
      request.path === "/endpoint/read"
        ? readEndpoint(request.body.endpointId)
        : port(request, signal);
  const workspaces: typeof options.workspaces =
    options.workspaces && controller
      ? {
          ...options.workspaces,
          browserController: asksEndpoint(controller),
          ...(second ? { secondBrowserController: asksEndpoint(second) } : {}),
        }
      : options.workspaces;
  const cloudOptions: ConstructorParameters<typeof CloudComputerStore>[1] = {
    ...(options.snapshotCapacity === undefined
      ? { backupKeyVault: { ...vault, destroy: eraseKey } }
      : {}),
    purgeBackupStep: purge,
    onBillingAttention: billingAttention,
    config,
    accountOrigin: publicOrigin,
    ...(options.withoutProvider
      ? {}
      : {
          workspaces: {
            views: async () => new Map(),
            change: async () => {},
            setComputerPlan: async () => true,
            computerUsage: async () => undefined,
            ...workspaces,
          },
        }),
    portalOrigin,
    cipher,
    stripe,
    now: () => now,
    deletesLapsed: true,
  };
  const cloud = new CloudComputerStore(database, cloudOptions);
  const connectProvider = new MemoryConnectProvider();
  const connectLifecycle = new ConnectLifecycleService(database, connectProvider, {
    managedConnectDomain: "connect.test.invalid",
  });
  const kickBilling = vi.fn<() => void>();
  const claims = new CloudComputerClaims({
    store: cloud,
    issuer: publicOrigin,
    sign: async (claims) => (await auth.api.signJWT({ body: { payload: claims } })).token,
    now: () => now.getTime(),
  });
  const portalSessions = new PortalSessionStore(database);
  const directory = new ControlPlaneStore(database, publicOrigin, { portalOrigin });

  /**
   * A booted Home that asks for its owner, making the same checks the real Host makes (pinned in
   * apps/host managed-home.integration.test.ts): the Account's EdDSA assertion against its live
   * JWKS, every binding, the setup code against the digest it booted with, one owner, replay.
   */
  function fakeHome(input: {
    readonly hostname: string;
    readonly boot: CloudComputerNegotiatedBoot;
    readonly deploymentId?: string;
    readonly hostInstanceId?: string;
    readonly privateKey?: KeyObject;
    readonly spki?: string;
    /** Claimed, but its Connect route is not up yet. */
    readonly silent?: true;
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
    /** The Home's own answer to a claim: its receipt, or undefined where it refuses. */
    const take = async (
      request: ManagedHomeClaimRequest,
    ): Promise<ManagedHomeClaimReceipt | undefined> => {
      state.claims += 1;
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
        return undefined;
      }
      if (
        claims.authority.deploymentId !== document.deploymentId ||
        claims.authority.hostKeyFingerprint !== hostKeyFingerprint(spki) ||
        claims.authority.canonicalOrigin !== origin ||
        claims.link.hostCredentialSha256 !==
          createHash("sha256").update(request.hostCredential).digest("base64url") ||
        digestSecret(request.setupCode) !== input.boot.setupCodeDigest
      )
        return undefined;
      if (
        claims.claim.cloudComputerId !== input.boot.managedHome?.cloudComputerId ||
        claims.claim.generation !== input.boot.managedHome.generation
      )
        return undefined;
      if (state.receipt) return state.owner === claims.sub ? state.receipt : undefined;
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
      return state.receipt;
    };
    const post = (url: string, payload: object) => {
      const oidc = input.boot.managedHome!.oidc;
      return http({
        method: "POST",
        url,
        headers: {
          authorization: `Basic ${Buffer.from(`${oidc.clientId}:${oidc.clientSecret}`).toString("base64")}`,
        },
        payload,
      });
    };
    const id = input.boot.managedHome!.cloudComputerId;
    const ask = () => post(cloudComputerClaimPath(id), { authorityEnvelope: authority });
    const send = (receipt: ManagedHomeClaimReceipt) =>
      post(cloudComputerClaimReceiptPath(id), { authorityEnvelope: authority, receipt });
    /** One whole exchange, as the Host makes it. Whether Account recorded the receipt. */
    const claim = async (): Promise<boolean> => {
      const offered = await ask();
      if (offered.statusCode !== 200) return false;
      const { claim: request } = CloudComputerClaimResponseSchema.parse(offered.json());
      const receipt = request && (await take(request));
      const recorded = receipt ? (await send(receipt)).statusCode === 200 : false;
      if (recorded && !input.silent) await heard(document.deploymentId, privateKey);
      return recorded;
    };
    return { ask, authority, claim, send, take, state };
  }
  /** The Home is up: it holds its lease, with nothing else holding its work, and is heard now. */
  const heard = async (deploymentId: string, signingKey = homeKeys.privateKey) => {
    const id = DeploymentIdSchema.parse(deploymentId);
    const origin = `https://${connectHostname(id, "connect.test.invalid")}`;
    await publishConnectRoute(database, id, origin, now, signingKey);
    await database
      .updateTable("deployments")
      .set((eb) => ({
        leaseExpiresAt: new Date(+now + 24 * 60 * 60_000),
        mainComputerWorkReadyEpoch: eb.ref("epoch"),
      }))
      .where("id", "=", id)
      .execute();
  };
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

  let transfers: DeploymentTransferService;
  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
    auth = createControlPlaneAuth(database, {
      publicOrigin,
      authSecret,
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
      ...(options.browserApps ? { browserApps: options.browserApps } : {}),
    });
    const keys = createLocalJWKSet({
      keys: [{ ...(await exportJWK(google.publicKey)), kid: "gke", alg: "RS256" }],
    });
    transfers = new DeploymentTransferService(database, {
      operationKey: Buffer.alloc(32, 9).toString("base64url"),
      issuer: publicOrigin,
      now: () => now,
      cloudComputers: cloudComputerTransfers(
        () => kickBilling(),
        cipher,
        (id) => cloud.prepareCopies(id),
        config.arrivalsFrom,
        config.departuresFrom,
      ),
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
            arrivalsFrom: config.arrivalsFrom,
            openTransfer: leaseTransfer,
          }),
          transfers,
        },
        cloudComputers: {
          store: cloud,
          claims,
          kickBilling,
          ...(options.browserApps ? { browserApps: { apps: options.browserApps, database } } : {}),
          stripeWebhookSecret: webhookSecret,
          verifyProvisioner: googleServiceAccountVerifier({
            audience: publicOrigin.origin,
            email: provisionerEmail,
            keys,
          }),
        },
        portalOrigin,
        ...(options.preview || options.departuresFrom || options.browserWaitingLimit !== undefined
          ? {
              portalSessions,
              personalRemoteAccount: new PersonalRemoteAccountService({
                auth,
                database,
                issuer: publicOrigin,
                operationCipher: new PersonalAccountLinkOperationCipher(
                  Buffer.alloc(32, 11).toString("base64url"),
                ),
                mayOpen: cloud.requireAgreed.bind(cloud),
                departureClosed: (tx, id) => cloudDepartureClosed(tx, config.departuresFrom, id),
              }),
            }
          : {}),
        publicOrigin,
        store: new ControlPlaneStore(database, publicOrigin, { portalOrigin }),
      },
      { logger: { level: "error", stream: { write: (line: string) => logs.push(line) } } },
    );
    provisionerToken = await workloadToken(provisionerEmail);
    listener = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  });

  beforeEach(async () => {
    await cloud.browsers.shutdown();
    await resetManagedCloudTables(database);
    await database
      .deleteFrom("deployments")
      .where("id", "=", DeploymentIdSchema.parse(identity.deploymentId))
      .execute();
    // This suite reuses one synthetic deployment ID across unrelated Accounts.
    const fixtureDeployment = DeploymentIdSchema.parse(identity.deploymentId);
    await database
      .deleteFrom("deploymentAddressOwners")
      .where("deploymentId", "=", fixtureDeployment)
      .execute();
    await database
      .deleteFrom("deploymentConnectOrphans")
      .where("deploymentId", "=", fixtureDeployment)
      .execute();
    checkout.mockClear();
    stripe.previewPlan.mockReset();
    stripe.changePlan.mockReset();
    stripe.planInvoices.mockReset();
    stripe.voidPlanInvoice.mockReset();
    stripe.refundPlanInvoice.mockReset();
    eraseKey.mockReset().mockImplementation(vault.destroy);
    purge.mockReset().mockResolvedValue(true);
    stripe.subscription.mockClear();
    stripe.portal.mockClear();
    stripe.cancel.mockClear();
    stripe.validatePortal.mockReset().mockResolvedValue(undefined);
    stripe.expireCheckout.mockClear();
    stripe.refundCheckout.mockReset().mockResolvedValue(true);
    stripe.deleteIdleCustomer.mockReset().mockResolvedValue(true);
    billingAttention.mockClear();
    stripe.findCheckout.mockReset().mockResolvedValue(undefined);
    stripe.validateOffer.mockReset().mockResolvedValue(undefined);
    kickBilling.mockClear();
    logs.length = 0;
    now = new Date();
    await cloud.checkOffer();
    if (options.snapshotCapacity === undefined) {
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
    }
    expect(
      (
        await http({
          method: "POST",
          url: cloudComputerLeasePath,
          headers: leaseHeaders(),
          payload: { holder: lease },
        })
      ).statusCode,
    ).toBe(200);
  });

  afterAll(async () => {
    await app?.close();
    await cloud.browsers.shutdown();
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
    const customer = customerOf(accountId);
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
      payload: {
        requestId: order.requestId,
        ...(options.personalLinux ? { personalLinux: true } : {}),
      },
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

  async function getDesired(id: CloudComputerDesired["id"], provider?: "google" | "shared-v1") {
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
      headers: { "opensteer-home-storage": "disk-snapshots" },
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

  return {
    readEndpoint,
    publicOrigin,
    portalOrigin,
    portalSessions,
    checkoutUrl,
    portalUrl,
    digest,
    config,
    identity,
    database,
    other,
    subscriptions,
    checkout,
    stripe,
    logs,
    billingAttention,
    get now() {
      return now;
    },
    set now(value: typeof now) {
      now = value;
    },
    get app() {
      return app;
    },
    get auth() {
      return auth;
    },
    cipher,
    vault,
    eraseKey,
    purge,
    cloudOptions,
    createBillingStore: () => new CloudComputerStore(other, cloudOptions),
    cloud,
    get transfers() {
      return transfers;
    },
    connectProvider,
    connectLifecycle,
    kickBilling,
    directory,
    fakeHome,
    heard,
    get provisionerToken() {
      return provisionerToken;
    },
    get listener() {
      return listener;
    },
    lease,
    leaseHeaders,
    http,
    workloadToken,
    createAccount,
    async browserGrant(account: Awaited<ReturnType<typeof createAccount>>) {
      const session = await database
        .selectFrom("authSessions")
        .where("userId", "=", account.id)
        .select("id")
        .executeTakeFirstOrThrow();
      const grantId = "ahs_" + randomUUID();
      await database
        .insertInto("cloudBrowserGrants")
        .values({
          grantId,
          deploymentId: identity.deploymentId,
          sessionId: session.id,
          authorizationCodeId: null,
        })
        .execute();
      return grantId;
    },
    webhook,
    purchase,
    buy,
    getDesired,
    report,
    boot,
    complete,
    bootable,
    requestAs,
  };
}
