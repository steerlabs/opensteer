import { createHmac, randomUUID } from "node:crypto";
import {
  CloudComputerIdSchema,
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import { opensteerAccountNativeOAuthClients, type AccountSignInProvider } from "@opensteer/core";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import {
  ControlPlaneAuthenticator,
  createControlPlaneAuth,
  freshAccountSessionMilliseconds,
} from "../auth/auth.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { portalCallbackUri, portalOAuthClientId, portalOAuthScopes } from "../portal/portal.js";
import { PortalSessionStore } from "../portal/portal-sessions.js";
import { createControlPlaneServer } from "../server/server.js";
import { testBackupVault } from "./backup-erasure.test-support.js";
import { ensureBrowserApps } from "./browser-app.js";
import { computerApp } from "./browser-app.test-support.js";
import type { ControllerRequest } from "./cloud-browser.js";
import { loadCloudComputerConfig } from "./config.js";
import { resetManagedCloudTables } from "./reset.test-support.js";
import { CloudComputerSecretCipher } from "./secret-cipher.js";
import { CloudComputerStore } from "./store.js";
import type { StripeBilling } from "./stripe.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// Only the integration runner supplies the isolated PostgreSQL database.
const integration = databaseUrl ? describe : describe.skip;

const publicOrigin = new URL("https://accounts.browser-stop.example.test");
const portalOrigin = new URL("https://app.browser-stop.example.test");
const authSecret = "test-auth-secret-for-browser-stop-page-32";
const webhookSecret = "whsec_browserstoptest123";
const digest = "a".repeat(64);
const pageUrl = "https://r1.h1.browsers.example/source/slot-1/?door=example";
const terms = "2026-12-28";
const portalCookieName = "__Host-opensteer.portal";
const ownerAccountId = ControlPlaneAccountIdSchema.parse(
  "acct_11111111-1111-4111-8111-111111111111",
);
const ownerProviderSub = "108234567890123456789";

function cloudEnv(stopBy?: string): NodeJS.ProcessEnv {
  return {
    OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL: "home@example.iam.gserviceaccount.com",
    OPENSTEER_CLOUD_COMPUTER_DOMAIN: "home.example.test",
    OPENSTEER_CLOUD_COMPUTER_REGION: "us-central1-a",
    OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE: "e2-standard-4",
    OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON: JSON.stringify({
      version: "1.2.3",
      installerUrl: "https://releases.example.test/install.sh",
      installerSha256: digest,
      images: Object.fromEntries(
        ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
          (service) => [service, `example.test/${service}@sha256:${digest}`],
        ),
      ),
    }),
    OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY: "sk_test_abcdefghijklmno",
    OPENSTEER_CLOUD_COMPUTER_STRIPE_WEBHOOK_SECRET: webhookSecret,
    OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: "price_1",
    OPENSTEER_CLOUD_COMPUTER_STRIPE_PORTAL_CONFIGURATION_ID: "bpc_cloud",
    OPENSTEER_CLOUD_COMPUTER_SALES: "open",
    OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Cloud Computer",
    OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
    OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2900",
    ...(stopBy === undefined ? {} : { OPENSTEER_CLOUD_COMPUTER_BROWSER_STOP_BY: stopBy }),
  };
}

/** Extracts hidden confirmation token from the stop confirmation HTML page. */
function confirmIn(html: string): string {
  return /name="confirm" value="([^"]+)"/u.exec(html)?.[1] ?? "";
}

/** Strips volatile headers (date, content-length, connection, keep-alive) for exact 404 comparison. */
function stableHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of headers.entries()) {
    if (["date", "content-length", "connection", "keep-alive"].includes(key.toLowerCase()))
      continue;
    result[key.toLowerCase()] = value;
  }
  return result;
}

integration("owner /stop page for cloud browsers", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl!,
    maxConnections: 8,
  });
  const other = createControlPlaneDatabase({ connectionString: databaseUrl!, maxConnections: 2 });
  const logs: string[] = [];
  let now = new Date();

  const controller = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
    if (call.path === "/endpoint/read")
      return { endpoint: { requiresCleartextAuth: false, allowCleartextAuth: false } };
    if (call.path === "/exit") return { exit: call.body.exit, applies: "next-start", version: 1 };
    if (call.path === "/end") return { ended: true };
    if (call.path === "/close") return { closed: true, ms: 1 };
    if (call.path === "/stop")
      return call.body.stopped
        ? { stopped: true, sessionsEndedMs: 1, handedBackMs: 2 }
        : { stopped: false };
    return { url: pageUrl, ...("proof" in call.body && call.body.proof ? { bound: true } : {}) };
  });

  const stripe = {
    checkout: vi.fn<StripeBilling["checkout"]>(async (input) => ({
      id: `cs_test_${input.requestId.replaceAll("-", "")}`,
      url: "https://checkout.stripe.example.test/pay",
    })),
    portal: vi.fn<StripeBilling["portal"]>(async () => ({
      url: "https://billing.stripe.example.test/session",
    })),
    subscription: vi.fn<StripeBilling["subscription"]>(async () => {
      throw new Error("not used");
    }),
    validateOffer: vi.fn<StripeBilling["validateOffer"]>(async () => {}),
    validatePortal: vi.fn<StripeBilling["validatePortal"]>(async () => {}),
    expireCheckout: vi.fn<StripeBilling["expireCheckout"]>(async (id) => ({
      id,
      status: "expired",
      url: null,
      payment: undefined,
    })),
    refundInvoice: vi.fn<StripeBilling["refundInvoice"]>(async () => true),
    refundCheckout: vi.fn<StripeBilling["refundCheckout"]>(async () => true),
    deleteIdleCustomer: vi.fn<StripeBilling["deleteIdleCustomer"]>(async () => true),
    createCustomer: vi.fn<StripeBilling["createCustomer"]>(
      async ({ accountId }) => `cus_${accountId.replaceAll("-", "")}`,
    ),
    keepCustomer: vi.fn<StripeBilling["keepCustomer"]>(async () => true),
    findCustomers: vi.fn<StripeBilling["findCustomers"]>(async () => []),
    findCheckout: vi.fn<StripeBilling["findCheckout"]>(async () => undefined),
    cancelAtPeriodEnd: vi.fn<StripeBilling["cancelAtPeriodEnd"]>(async () => {}),
    invoice: vi.fn<StripeBilling["invoice"]>(async () => {
      throw new Error("Unexpected invoice");
    }),
    voidInvoice: vi.fn<StripeBilling["voidInvoice"]>(async () => "void" as const),
    voidOpenInvoices: vi.fn<StripeBilling["voidOpenInvoices"]>(async () => {}),
    cancel: vi.fn<StripeBilling["cancel"]>(async () => {}),
  } satisfies StripeBilling;

  let auth: ReturnType<typeof createControlPlaneAuth>;
  const cipher = new CloudComputerSecretCipher(Buffer.alloc(32, 7).toString("base64url"));
  const cloudConfig = loadCloudComputerConfig(
    cloudEnv(`${ownerAccountId}:google:${ownerProviderSub}`),
  )!;
  const cloud = new CloudComputerStore(database, {
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: controller,
      secondBrowserController: controller,
      deviceExit: true,
    },
    backupKeyVault: testBackupVault(),
    purgeBackupStep: async () => true,
    config: cloudConfig,
    accountOrigin: publicOrigin,
    portalOrigin,
    cipher,
    stripe,
    now: () => now,
  });
  const portalSessions = new PortalSessionStore(database);
  const store = new ControlPlaneStore(database, publicOrigin, { portalOrigin });
  const connectLifecycle = new ConnectLifecycleService(database, new MemoryConnectProvider(), {
    managedConnectDomain: "connect.test.invalid",
  });
  let server: Awaited<ReturnType<typeof createControlPlaneServer>>;

  const parsedEvents = () =>
    logs
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter(
        (entry): entry is Record<string, unknown> =>
          entry !== null && typeof entry.event === "string",
      );

  async function request(input: {
    method?: "GET" | "POST" | "HEAD";
    path: string;
    host?: string;
    cookie?: string;
    origin?: string | null;
    accept?: string;
    secFetchMode?: string;
    form?: Record<string, string>;
  }) {
    const headers = new Headers();
    headers.set("host", input.host ?? portalOrigin.host);
    if (input.cookie) headers.set("cookie", input.cookie);
    if (input.origin !== null && input.origin !== undefined) headers.set("origin", input.origin);
    if (input.accept !== undefined) headers.set("accept", input.accept);
    if (input.secFetchMode !== undefined) headers.set("sec-fetch-mode", input.secFetchMode);
    let body: string | undefined;
    if (input.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(input.form).toString();
    }
    // Node fetch replaces Host with the listener address. Exercise the portal virtual host.
    const response = await server.inject({
      method: input.method ?? "GET",
      url: input.path,
      headers: Object.fromEntries(headers),
      ...(body === undefined ? {} : { payload: body }),
    });
    const responseHeaders = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (value !== undefined)
        for (const part of Array.isArray(value) ? value : [value])
          responseHeaders.append(name, String(part));
    }
    return {
      status: response.statusCode,
      headers: responseHeaders,
      setCookies: responseHeaders.getSetCookie(),
      body: response.body,
    };
  }

  async function createUser(
    input: {
      id?: ControlPlaneAccountId;
      email?: string;
      provider?: AccountSignInProvider | null;
      providerSub?: string;
    } = {},
  ) {
    const id = input.id ?? ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`);
    const email = input.email ?? `${id}@example.test`;
    await database
      .insertInto("users")
      .values({
        id,
        displayName: "Test Person",
        email,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    if (input.provider) {
      await database
        .insertInto("authAccounts")
        .values({
          id: `aca_${randomUUID()}`,
          accountId: input.providerSub ?? `sub_${randomUUID()}`,
          providerId: input.provider,
          userId: id,
          accessToken: null,
          refreshToken: null,
          idToken: null,
          accessTokenExpiresAt: null,
          refreshTokenExpiresAt: null,
          scope: null,
          password: null,
          createdAt: now,
          updatedAt: now,
        })
        .execute();
    }
    return { id, email };
  }

  async function portalCookieFor(
    accountId: ControlPlaneAccountId,
    options: {
      provider: AccountSignInProvider | null;
      ageMs?: number;
    },
  ) {
    const sessionId = `acs_${randomUUID()}`;
    const createdAt = new Date(now.getTime() - (options.ageMs ?? 0));
    await database
      .insertInto("authSessions")
      .values({
        id: sessionId,
        userId: accountId,
        token: `tok_${randomUUID()}`,
        expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
        ipAddress: null,
        userAgent: null,
        signInProvider: options.provider,
        createdAt,
        updatedAt: createdAt,
      })
      .execute();
    const issued = await portalSessions.signIn({
      accountId,
      accountSessionId: sessionId,
      now,
    });
    return {
      sessionId,
      cookie: `${portalCookieName}=${encodeURIComponent(issued.token)}`,
    };
  }

  async function seedOwner(
    options: {
      providerSub?: string;
      ageMs?: number;
      sessionProvider?: AccountSignInProvider | null;
    } = {},
  ) {
    const user = await createUser({
      id: ownerAccountId,
      email: "owner@example.test",
      provider: "google",
      providerSub: options.providerSub ?? ownerProviderSub,
    });
    const session = await portalCookieFor(ownerAccountId, {
      provider: options.sessionProvider === undefined ? "google" : options.sessionProvider,
      ...(options.ageMs === undefined ? {} : { ageMs: options.ageMs }),
    });
    return { ...user, ...session };
  }

  async function addExit() {
    await cloud.secondEgress.import({
      endpointId: randomUUID(),
      username: "example",
      password: randomUUID(),
      country: "US",
      requiresCleartextAuth: false,
    });
  }

  async function makeResident(email?: string, id?: ControlPlaneAccountId) {
    now = new Date(+now + 1000);
    const user =
      id &&
      (await database.selectFrom("users").select("id").where("id", "=", id).executeTakeFirst())
        ? {
            id,
            email: (
              await database
                .selectFrom("users")
                .select("email")
                .where("id", "=", id)
                .executeTakeFirstOrThrow()
            ).email,
          }
        : await createUser({
            ...(id ? { id } : {}),
            ...(email ? { email } : {}),
            provider: "google",
          });
    await addExit();
    await cloud.browserOnly.terms(terms);
    await cloud.browserOnly.set(100, 1, 56);
    await cloud.browserOnly.invite([user.email], 14);
    expect(await cloud.browserOnly.enter(user.id, terms)).toMatchObject({ access: "ready" });
    const computer = await database
      .selectFrom("cloudComputers")
      .selectAll()
      .where("accountId", "=", user.id)
      .where("browserOnly", "=", true)
      .where("deletionRequestedAt", "is", null)
      .executeTakeFirstOrThrow();
    // Open the browser so it has an active sign-in and startAttempted=true.
    const opened = await cloud.browsers.open(computer.deploymentId!, {
      proof: "p".repeat(43),
      deviceSessionId: `dev_${randomUUID()}`,
      grantId: null,
      signedInAt: now.toISOString(),
      expiresAt: new Date(+now + 3_600_000).toISOString(),
    });
    expect(opened).toEqual({ url: pageUrl });
    return { ...user, computer };
  }

  async function drainBrowsers() {
    const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(database);
    now = new Date(Math.max(+now, +rows[0]!.now) + 2000);
    await cloud.browsers.drain();
  }

  async function stopViaPage(
    cookie: string,
    targetId: ControlPlaneAccountId,
    typedAddress: string,
    overrides?: { confirm?: string; origin?: string | null; formAccountId?: string },
  ) {
    let confirm = overrides?.confirm;
    if (confirm === undefined) {
      const page = await request({
        path: `/stop/${targetId}`,
        cookie,
        accept: "text/html",
      });
      confirm = confirmIn(page.body);
    }
    return request({
      method: "POST",
      path: "/stop",
      cookie,
      origin: overrides?.origin === undefined ? portalOrigin.origin : overrides.origin,
      accept: "text/html",
      form: {
        accountId: overrides?.formAccountId ?? targetId,
        confirm,
        address: typedAddress,
      },
    });
  }

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
    auth = createControlPlaneAuth(database, {
      publicOrigin,
      authSecret,
      googleClientId: "test-google-client",
      googleClientSecret: "test-google-secret",
      browserApps: [computerApp],
    });
    server = await createControlPlaneServer(
      {
        auth,
        authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
        connectLifecycle,
        cloudComputers: {
          store: cloud,
          browserApps: { apps: [computerApp], database },
          stripeWebhookSecret: webhookSecret,
          verifyProvisioner: async () => {
            throw new Error("not used");
          },
        },
        portalOrigin,
        portalSessions,
        publicOrigin,
        store,
      },
      { logger: { level: "info", stream: { write: (line: string) => logs.push(line) } } },
    );
    await server.ready();
  });

  beforeEach(async () => {
    await cloud.browsers.shutdown();
    await resetManagedCloudTables(database);
    await sql`truncate table users cascade`.execute(database);
    await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    await store.ensureOfficialPortalClient({
      clientId: portalOAuthClientId,
      redirectUri: portalCallbackUri(portalOrigin),
      scopes: portalOAuthScopes,
    });
    await ensureBrowserApps(database, publicOrigin, [computerApp]);
    controller.mockClear();
    logs.length = 0;
    now = new Date();
  });

  afterAll(async () => {
    await server?.close();
    await cloud.browsers.shutdown();
    await Promise.all([database.destroy(), other.destroy()]);
  });

  it("answers byte-for-byte identical 404 (headers, cookies, HTML and JSON) for everyone not authorized", async () => {
    const owner = await seedOwner();
    const stranger = await createUser({ email: "stranger@example.test", provider: "google" });
    const strangerSession = await portalCookieFor(stranger.id, { provider: "google" });
    // Link Apple onto the owner's own account and sign in with Apple.
    await database
      .insertInto("authAccounts")
      .values({
        id: `aca_${randomUUID()}`,
        accountId: "apple-sub-owner",
        providerId: "apple",
        userId: ownerAccountId,
        accessToken: null,
        refreshToken: null,
        idToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
        scope: null,
        password: null,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    const ownerApple = await portalCookieFor(ownerAccountId, { provider: "apple" });
    // Session without a recorded sign_in_provider (even if the account only had google).
    const ownerNoProvider = await portalCookieFor(ownerAccountId, { provider: null });
    const expiredCookie = `${portalCookieName}=ops_not-a-real-session`;

    // Sanity check: the real owner DOES get 200 (proves /stop is live, not missing).
    const ok = await request({ path: "/stop", cookie: owner.cookie, accept: "text/html" });
    expect(ok.status, ok.body).toBe(200);

    const compare404 = async (
      label: string,
      opts: Omit<Parameters<typeof request>[0], "path">,
      stopPath: string,
      unknownPath: string,
    ) => {
      const [actual, baseline] = await Promise.all([
        request({ ...opts, path: stopPath }),
        request({ ...opts, path: unknownPath }),
      ]);
      expect(actual.status, label).toBe(404);
      expect(baseline.status, label).toBe(404);
      expect(actual.body, `${label} body`).toBe(baseline.body);
      expect(actual.setCookies, `${label} set-cookie`).toEqual([]);
      expect(actual.setCookies, `${label} set-cookie vs unknown`).toEqual(baseline.setCookies);
      expect(stableHeaders(actual.headers), `${label} headers`).toEqual(
        stableHeaders(baseline.headers),
      );
    };

    const cases: readonly [string, Omit<Parameters<typeof request>[0], "path">, string][] = [
      ["signed-out HTML", { accept: "text/html", secFetchMode: "navigate" }, "/stop"],
      ["signed-out JSON", { accept: "application/json" }, "/stop"],
      ["expired cookie HTML", { cookie: expiredCookie, accept: "text/html" }, "/stop"],
      ["expired cookie JSON", { cookie: expiredCookie, accept: "application/json" }, "/stop"],
      ["other account HTML", { cookie: strangerSession.cookie, accept: "text/html" }, "/stop"],
      [
        "other account JSON",
        { cookie: strangerSession.cookie, accept: "application/json" },
        "/stop",
      ],
      [
        "right account, Apple provider HTML",
        { cookie: ownerApple.cookie, accept: "text/html" },
        "/stop",
      ],
      [
        "right account, Apple provider JSON",
        { cookie: ownerApple.cookie, accept: "application/json" },
        "/stop",
      ],
      [
        "right account, null session provider HTML",
        { cookie: ownerNoProvider.cookie, accept: "text/html" },
        "/stop",
      ],
      [
        "right account, null session provider JSON",
        { cookie: ownerNoProvider.cookie, accept: "application/json" },
        "/stop",
      ],
      [
        "wrong host HTML",
        { host: publicOrigin.host, cookie: owner.cookie, accept: "text/html" },
        "/stop",
      ],
      [
        "wrong host JSON",
        { host: publicOrigin.host, cookie: owner.cookie, accept: "application/json" },
        "/stop",
      ],
      [
        "detail path stranger HTML",
        { cookie: strangerSession.cookie, accept: "text/html" },
        `/stop/${stranger.id}`,
      ],
      [
        "detail path stranger JSON",
        { cookie: strangerSession.cookie, accept: "application/json" },
        `/stop/${stranger.id}`,
      ],
      [
        "POST stranger foreign origin HTML",
        {
          method: "POST",
          cookie: strangerSession.cookie,
          origin: "https://evil.example",
          accept: "text/html",
          form: { accountId: stranger.id },
        },
        "/stop",
      ],
      [
        "POST stranger foreign origin JSON",
        {
          method: "POST",
          cookie: strangerSession.cookie,
          origin: "https://evil.example",
          accept: "application/json",
          form: { accountId: stranger.id },
        },
        "/stop",
      ],
      [
        "POST signed-out no origin JSON",
        {
          method: "POST",
          origin: null,
          accept: "application/json",
          form: { accountId: stranger.id },
        },
        "/stop",
      ],
    ];
    for (const [label, opts, path] of cases) {
      await compare404(label, opts, path, path.replace("/stop", "/definitely-unknown-path"));
    }

    // Even when authAccounts has ONLY the configured Google row (so resolveSessionSignInProvider
    // would infer "google"), a session with null signInProvider MUST still 404.
    await database
      .deleteFrom("authAccounts")
      .where("userId", "=", ownerAccountId)
      .where("providerId", "=", "apple")
      .execute();
    await compare404(
      "sole google authAccount with null session provider",
      { cookie: ownerNoProvider.cookie, accept: "application/json" },
      "/stop",
      "/definitely-unknown-path",
    );

    // Second Google authAccount row linked to same owner (different sub) -> 404 even with owner's session!
    await database
      .insertInto("authAccounts")
      .values({
        id: `aca_${randomUUID()}`,
        accountId: "999999999999999999999",
        providerId: "google",
        userId: ownerAccountId,
        accessToken: null,
        refreshToken: null,
        idToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
        scope: null,
        password: null,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    await compare404(
      "second google authAccount row",
      { cookie: owner.cookie, accept: "application/json" },
      "/stop",
      "/definitely-unknown-path",
    );

    // Single google row with a DIFFERENT providerSub -> 404!
    await database
      .deleteFrom("authAccounts")
      .where("userId", "=", ownerAccountId)
      .where("accountId", "=", ownerProviderSub)
      .execute();
    await compare404(
      "wrong google providerSub",
      { cookie: owner.cookie, accept: "text/html" },
      "/stop",
      "/definitely-unknown-path",
    );

    // Zero browser_stop events may be emitted for any 404!
    expect(parsedEvents().filter((e) => String(e.event).includes("browser_stop"))).toEqual([]);
  });

  it("does not expose /stop when setting is empty or missing", async () => {
    const emptyCloud = new CloudComputerStore(database, {
      config: loadCloudComputerConfig(cloudEnv(""))!,
      accountOrigin: publicOrigin,
      portalOrigin,
      cipher,
      stripe,
      now: () => now,
    });
    const emptyServer = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      cloudComputers: {
        store: emptyCloud,
        stripeWebhookSecret: webhookSecret,
        verifyProvisioner: async () => {
          throw new Error("not used");
        },
      },
      portalOrigin,
      portalSessions,
      publicOrigin,
      store,
    });
    try {
      const owner = await seedOwner();
      const [stopRes, unknownRes] = await Promise.all([
        emptyServer.inject({
          method: "GET",
          url: "/stop",
          headers: { host: portalOrigin.host, cookie: owner.cookie, accept: "application/json" },
        }),
        emptyServer.inject({
          method: "GET",
          url: "/unknown-path",
          headers: { host: portalOrigin.host, cookie: owner.cookie, accept: "application/json" },
        }),
      ]);
      expect(stopRes.statusCode).toBe(404);
      expect(stopRes.body).toBe(unknownRes.body);
      expect(stopRes.headers["set-cookie"]).toBeUndefined();
    } finally {
      await emptyServer.close();
    }
  });

  it("requires a sign-in within 15 minutes and redirects with provider= to reauthenticate", async () => {
    const owner = await seedOwner({ ageMs: freshAccountSessionMilliseconds + 60_000 });
    const target = await makeResident("stale-target@example.test");

    const getList = await request({ path: "/stop", cookie: owner.cookie, accept: "text/html" });
    expect(getList.status).toBe(303);
    const listLoc = new URL(getList.headers.get("location")!, portalOrigin);
    expect(listLoc.pathname).toBe("/auth/sign-in");
    expect(listLoc.searchParams.get("reauthenticate")).toBe("1");
    expect(listLoc.searchParams.get("provider")).toBe("google");
    expect(listLoc.searchParams.get("return")).toBe("/stop");

    // Follow /auth/sign-in -> /api/auth/oauth2/authorize -> /sign-in -> Google!
    const signIn = await request({
      path: `${listLoc.pathname}${listLoc.search}`,
      cookie: owner.cookie,
    });
    expect(signIn.status).toBe(302);
    const authorizeUrl = new URL(signIn.headers.get("location")!);
    expect(authorizeUrl.searchParams.get("provider")).toBe("google");
    expect(authorizeUrl.searchParams.get("max_age")).toBe("0");
    expect(authorizeUrl.searchParams.get("prompt")).toBe("login");

    // Stale session on GET /stop/:id and POST /stop also redirects with provider=google and stops nothing.
    const getDetail = await request({
      path: `/stop/${target.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    expect(getDetail.status).toBe(303);
    expect(
      new URL(getDetail.headers.get("location")!, portalOrigin).searchParams.get("provider"),
    ).toBe("google");
    expect(
      new URL(getDetail.headers.get("location")!, portalOrigin).searchParams.get("return"),
    ).toBe(`/stop/${target.id}`);

    const postStale = await request({
      method: "POST",
      path: "/stop",
      cookie: owner.cookie,
      origin: portalOrigin.origin,
      accept: "text/html",
      form: { accountId: target.id, confirm: "anything", address: target.email },
    });
    expect(postStale.status).toBe(303);
    expect(await cloud.browserOnly.isStopped(target.id)).toBe(false);
  });

  it("rejects wrong origin, no origin, wrong confirmation, other session, and post-sign-in replay", async () => {
    const owner = await seedOwner();
    const [targetA, targetB] = [
      await makeResident("alpha@example.test"),
      await makeResident("beta@example.test"),
    ];

    const pageA = await request({
      path: `/stop/${targetA.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const pageB = await request({
      path: `/stop/${targetB.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    expect(pageA.status).toBe(200);
    expect(pageB.status).toBe(200);
    const confirmA = confirmIn(pageA.body);
    const confirmB = confirmIn(pageB.body);
    expect(confirmA).not.toBe("");
    expect(confirmB).not.toBe("");
    expect(confirmA).not.toBe(confirmB);

    // Other origin and no origin (from allowlisted owner) -> 403, nothing stopped.
    const otherOrigin = await stopViaPage(owner.cookie, targetA.id, targetA.email, {
      confirm: confirmA,
      origin: "https://evil.example",
    });
    expect(otherOrigin.status).toBe(403);
    const noOrigin = await stopViaPage(owner.cookie, targetA.id, targetA.email, {
      confirm: confirmA,
      origin: null,
    });
    expect(noOrigin.status).toBe(403);

    // Confirmation of target B posted for target A -> 409, nothing stopped.
    const wrongPerson = await stopViaPage(owner.cookie, targetA.id, targetA.email, {
      confirm: confirmB,
    });
    expect(wrongPerson.status).toBe(409);

    // Confirmation from another session of the owner -> 409, nothing stopped.
    const secondSession = await portalCookieFor(ownerAccountId, { provider: "google" });
    const wrongSession = await stopViaPage(secondSession.cookie, targetA.id, targetA.email, {
      confirm: confirmA,
    });
    expect(wrongSession.status).toBe(409);

    // Used after a new sign-in (replacing the session) -> 409, nothing stopped.
    const renewedSession = await portalCookieFor(ownerAccountId, { provider: "google" });
    const afterSignIn = await stopViaPage(renewedSession.cookie, targetA.id, targetA.email, {
      confirm: confirmA,
    });
    expect(afterSignIn.status).toBe(409);

    expect(await cloud.browserOnly.isStopped(targetA.id)).toBe(false);
    expect(await cloud.browserOnly.isStopped(targetB.id)).toBe(false);
  });

  it("checks typed address strictly (no dot or plus folding) and catches an address change in between", async () => {
    const owner = await seedOwner();
    const target = await makeResident("first.last@gmail.com");

    const detail = await request({
      path: `/stop/${target.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    expect(detail.status).toBe(200);
    expect(detail.body).toContain("first.last@gmail.com");
    expect(detail.body).toContain(target.id.slice(0, 13));
    const confirm = confirmIn(detail.body);

    for (const wrong of [
      "wrong@gmail.com",
      "firstlast@gmail.com", // dot removed — must NOT fold
      "first.last+tag@gmail.com", // +word — must NOT fold
      "",
    ]) {
      const res = await stopViaPage(owner.cookie, target.id, wrong, { confirm });
      expect(res.status, wrong).toBe(400);
      expect(await cloud.browserOnly.isStopped(target.id)).toBe(false);
    }

    // Address changed in DB between GET and POST -> old address rejected, new address shown.
    await database
      .updateTable("users")
      .set({ email: "renamed.person@gmail.com" })
      .where("id", "=", target.id)
      .execute();
    const staleEmail = await stopViaPage(owner.cookie, target.id, "first.last@gmail.com", {
      confirm,
    });
    expect(staleEmail.status).toBe(400);
    expect(staleEmail.body).toContain("renamed.person@gmail.com");
    expect(await cloud.browserOnly.isStopped(target.id)).toBe(false);

    // Exact match (case-insensitive) stops by account ID!
    const stopped = await stopViaPage(owner.cookie, target.id, "RENAMED.PERSON@GMAIL.COM", {
      confirm: confirmIn(staleEmail.body),
    });
    expect(stopped.status, stopped.body).toBe(200);
    expect(stopped.body).toContain("Stopped");
    expect(await cloud.browserOnly.isStopped(target.id)).toBe(true);

    // No email address in ANY log line!
    const allLogs = logs.join("\n").toLowerCase();
    expect(allLogs).not.toContain("first.last@gmail.com");
    expect(allLogs).not.toContain("renamed.person@gmail.com");
    expect(allLogs).not.toContain("owner@example.test");
  });

  it("handles already stopped, just being deleted, never in, Cloud Computer, and self-stop", async () => {
    const owner = await seedOwner();
    const alreadyTarget = await makeResident("already@example.test");
    const deletingBrowserTarget = await makeResident("deleting-browser@example.test");
    const deletingAccountTarget = await makeResident("deleting-account@example.test");
    const neverIn = await createUser({ email: "never-in@example.test", provider: "google" });
    const ccUser = await createUser({ email: "cloud-comp@example.test", provider: "google" });
    await database
      .insertInto("cloudComputers")
      .values({
        id: CloudComputerIdSchema.parse(`cc_${randomUUID()}`),
        accountId: ccUser.id,
        browserOnly: false,
        state: "active",
        phase: "ready",
        generation: 1,
        hostname: "cc-real.home.example.test",
        region: "us-central1-a",
        serverType: "e2-standard-4",
        release: "{}",
        billingStatus: "active",
        billingCurrency: "usd",
        stripeCheckoutId: "cs_real",
        stripePriceId: "price_real",
        stripeCustomerId: "cus_real",
        stripeSubscriptionId: "sub_real",
        readinessStartedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .execute();

    // Never-in and Cloud Computer: NOT on list, GET /stop/:id returns 404 with no email.
    const list = await request({ path: "/stop", cookie: owner.cookie, accept: "text/html" });
    expect(list.status).toBe(200);
    expect(list.body).not.toContain("never-in@example.test");
    expect(list.body).not.toContain("cloud-comp@example.test");

    for (const outsider of [neverIn, ccUser]) {
      const detail = await request({
        path: `/stop/${outsider.id}`,
        cookie: owner.cookie,
        accept: "text/html",
      });
      expect(detail.status).toBe(404);
      expect(detail.body).not.toContain(outsider.email);
    }

    // Direct POST for never-in and Cloud Computer using a crafted/valid confirmation for that target:
    // First test already-stopped: grab confirmation before stopping, stop once, then stop again.
    const detailAlready = await request({
      path: `/stop/${alreadyTarget.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const confirmAlready = confirmIn(detailAlready.body);
    const firstStop = await stopViaPage(owner.cookie, alreadyTarget.id, alreadyTarget.email, {
      confirm: confirmAlready,
    });
    expect(firstStop.status).toBe(200);
    await drainBrowsers();
    const secondStop = await stopViaPage(owner.cookie, alreadyTarget.id, alreadyTarget.email, {
      confirm: confirmAlready,
    });
    expect(secondStop.status).toBe(200);
    expect(secondStop.body).toContain("Already stopped");
    expect(secondStop.body).toContain("Their browser: has ended");
    // Only ONE applied event, and only ONE row in stopped_people!
    const appliedEvents = parsedEvents().filter((e) => e.event === "account.browser_stop.applied");
    expect(appliedEvents).toHaveLength(1);
    expect(appliedEvents[0]).toMatchObject({
      actorAccountId: ownerAccountId,
      accountId: alreadyTarget.id,
    });

    // Browser just being deleted (state = 'closing'): still records stopped_people so they can't return.
    const detailDelBrowser = await request({
      path: `/stop/${deletingBrowserTarget.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const confirmDelBrowser = confirmIn(detailDelBrowser.body);
    expect(await cloud.browserOnly.delete(deletingBrowserTarget.id)).toMatchObject({
      access: "deleting",
    });
    const stoppedDelBrowser = await stopViaPage(
      owner.cookie,
      deletingBrowserTarget.id,
      deletingBrowserTarget.email,
      { confirm: confirmDelBrowser },
    );
    expect(stoppedDelBrowser.status).toBe(200);
    expect(stoppedDelBrowser.body).toContain("Deletion is in progress.");
    expect(stoppedDelBrowser.body).not.toContain("Nothing was deleted.");
    expect(await cloud.browserOnly.isStopped(deletingBrowserTarget.id)).toBe(true);

    // Account just being deleted (fenced): still stops and keeps stopped_people.
    const detailDelAcct = await request({
      path: `/stop/${deletingAccountTarget.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const confirmDelAcct = confirmIn(detailDelAcct.body);
    await store.beginAccountDeletion(deletingAccountTarget.id);
    const stoppedDelAcct = await stopViaPage(
      owner.cookie,
      deletingAccountTarget.id,
      deletingAccountTarget.email,
      { confirm: confirmDelAcct },
    );
    expect(stoppedDelAcct.status).toBe(200);
    expect(await cloud.browserOnly.isStopped(deletingAccountTarget.id)).toBe(true);

    // Direct store-level AND HTTP POST checks for never_in and cloud_computer (using valid HMAC).
    const ownerPortalRow = await database
      .selectFrom("portalSessions")
      .select(["id", "accountSessionId"])
      .where("accountId", "=", ownerAccountId)
      .orderBy("createdAt", "desc")
      .executeTakeFirstOrThrow();
    const hmacFor = (targetId: ControlPlaneAccountId) =>
      createHmac("sha256", authSecret)
        .update(
          `opensteer-browser-stop\0${ownerAccountId}\0${ownerPortalRow.id}\0${ownerPortalRow.accountSessionId}\0${targetId}`,
        )
        .digest("base64url");
    const postNeverIn = await stopViaPage(owner.cookie, neverIn.id, neverIn.email, {
      confirm: hmacFor(neverIn.id),
    });
    expect(postNeverIn.status).toBe(404);
    expect(postNeverIn.body).not.toContain(neverIn.email);
    const postCc = await stopViaPage(owner.cookie, ccUser.id, ccUser.email, {
      confirm: hmacFor(ccUser.id),
    });
    expect(postCc.status).toBe(409);
    expect(postCc.body).not.toContain(ccUser.email);
    expect(await cloud.browserOnly.isStopped(neverIn.id)).toBe(false);
    expect(await cloud.browserOnly.isStopped(ccUser.id)).toBe(false);

    expect(postCc.body).toContain("has a Cloud Computer");
    const missing = await request({
      path: `/stop/${ccUser.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    expect(missing.body).toContain("doesn’t have a browser of its own");
    const both = await makeResident("both@example.test");
    const before = await request({
      path: `/stop/${both.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const confirmBoth = confirmIn(before.body);
    await database
      .updateTable("cloudComputers")
      .set({ accountId: both.id })
      .where("accountId", "=", ccUser.id)
      .execute();
    const detailBoth = await request({
      path: `/stop/${both.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    expect(detailBoth.status).toBe(409);
    expect(detailBoth.body).toContain("has a Cloud Computer");
    expect(detailBoth.body).not.toContain("stop-address");
    const postBoth = await stopViaPage(owner.cookie, both.id, both.email, { confirm: confirmBoth });
    expect(postBoth.status).toBe(409);
    expect(postBoth.body).toContain("has a Cloud Computer");
    expect(await cloud.browserOnly.isStopped(both.id)).toBe(false);
    expect((await cloud.browserOnly.access(both.id)).access).toBe("ready");

    // Advance past 1 hour so rate limit resets, then test owner stopping THEIR OWN browser!
    now = new Date(+now + 61 * 60_000);
    const freshOwner = await portalCookieFor(ownerAccountId, { provider: "google" });
    await makeResident(undefined, ownerAccountId);
    const selfStop = await stopViaPage(freshOwner.cookie, ownerAccountId, "owner@example.test");
    expect(selfStop.status, selfStop.body).toBe(200);
    expect(await cloud.browserOnly.isStopped(ownerAccountId)).toBe(true);
    // Owner is NOT locked out of Account or /stop!
    const stillIn = await request({
      path: "/stop",
      cookie: freshOwner.cookie,
      accept: "text/html",
    });
    expect(stillIn.status).toBe(200);
    expect(stillIn.body).toContain("owner@example.test");
    expect(stillIn.body).toContain("Stopped");
  });

  it("enforces at most 3 different people per hour, including two parallel stops at 2 of 3", async () => {
    const owner = await seedOwner();
    const residents = [
      await makeResident("p1@example.test"),
      await makeResident("p2@example.test"),
      await makeResident("p3@example.test"),
      await makeResident("p4@example.test"),
    ];
    // Grab confirmation tokens for p3 and p4 up front.
    const [r1, r2] = [
      await stopViaPage(owner.cookie, residents[0]!.id, residents[0]!.email),
      await stopViaPage(owner.cookie, residents[1]!.id, residents[1]!.email),
    ];
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const [page3, page4] = await Promise.all([
      request({ path: `/stop/${residents[2]!.id}`, cookie: owner.cookie, accept: "text/html" }),
      request({ path: `/stop/${residents[3]!.id}`, cookie: owner.cookie, accept: "text/html" }),
    ]);
    // Fire p3 and p4 IN PARALLEL at 2 of 3!
    const [r3, r4] = await Promise.all([
      stopViaPage(owner.cookie, residents[2]!.id, residents[2]!.email, {
        confirm: confirmIn(page3.body),
      }),
      stopViaPage(owner.cookie, residents[3]!.id, residents[3]!.email, {
        confirm: confirmIn(page4.body),
      }),
    ]);
    const statuses = [r3.status, r4.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 429]);
    const rows = await database.selectFrom("stoppedPeople").select("accountId").execute();
    expect(rows).toHaveLength(3);

    // 4th attempt sequentially is also 429.
    const survivor = r3.status === 429 ? residents[2]! : residents[3]!;
    const fourth = await stopViaPage(owner.cookie, survivor.id, survivor.email);
    expect(fourth.status).toBe(429);
    expect(await cloud.browserOnly.isStopped(survivor.id)).toBe(false);

    // After 1 hour passes (with fresh sign-in), survivor can be stopped.
    now = new Date(+now + 61 * 60_000);
    const fresh = await portalCookieFor(ownerAccountId, { provider: "google" });
    const afterHour = await stopViaPage(fresh.cookie, survivor.id, survivor.email);
    expect(afterHour.status).toBe(200);
    expect(await cloud.browserOnly.isStopped(survivor.id)).toBe(true);
  });

  it("shows honest browser state when region is silent and once the region answers", async () => {
    const owner = await seedOwner();
    const target = await makeResident("silent@example.test");
    const usual = controller.getMockImplementation()!;
    try {
      controller.mockImplementation(async (call) =>
        call.path === "/end" ? { ended: true } : call.path === "/stop" ? undefined : usual(call),
      );
      const stopped = await stopViaPage(owner.cookie, target.id, target.email);
      expect(stopped.status).toBe(200);
      expect(stopped.body).toContain("Their windows may still be open.");
      expect(stopped.body).not.toContain("Their windows are closed");
      expect(stopped.body).toContain("still running, we keep asking");

      await drainBrowsers();
      // Still silent -> still running!
      const listSilent = await request({
        path: "/stop",
        cookie: owner.cookie,
        accept: "text/html",
      });
      expect(listSilent.body).toContain("Their browser is still running");
      const detailSilent = await request({
        path: `/stop/${target.id}`,
        cookie: owner.cookie,
        accept: "text/html",
      });
      expect(detailSilent.body).toContain("still running, we keep asking");

      // Region answers -> handedBackMs set -> page says "has ended"!
      controller.mockImplementation(usual);
      await drainBrowsers();
      const detailEnded = await request({
        path: `/stop/${target.id}`,
        cookie: owner.cookie,
        accept: "text/html",
      });
      expect(detailEnded.body).toContain("Their browser: has ended");
      expect(detailEnded.body).toContain("Their windows are closed. Nothing was deleted.");
      const listEnded = await request({ path: "/stop", cookie: owner.cookie, accept: "text/html" });
      expect(listEnded.body).not.toContain("Their browser is still running");
    } finally {
      controller.mockImplementation(usual);
    }
  });

  it("throttles account.browser_stop.refused to once per 10 minutes with a count without drowning applied", async () => {
    // Start in a clean 10-minute window independent of earlier tests' clock advances.
    now = new Date(+now - 60 * 60_000);
    const owner = await seedOwner();
    const target = await makeResident("flood@example.test");
    const detail = await request({
      path: `/stop/${target.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const confirm = confirmIn(detail.body);

    // 5 refusals within 10 minutes -> only 1 refused log emitted (count: 1).
    for (let i = 0; i < 5; i += 1) {
      const res = await stopViaPage(owner.cookie, target.id, "wrong@example.test", { confirm });
      expect(res.status).toBe(400);
    }
    const refusedBefore = parsedEvents().filter((e) => e.event === "account.browser_stop.refused");
    expect(refusedBefore).toHaveLength(1);
    expect(refusedBefore[0]).toMatchObject({
      actorAccountId: ownerAccountId,
      accountId: target.id,
      count: 1,
    });

    // An actual stop STILL emits account.browser_stop.applied immediately (never drowned!).
    const applied = await stopViaPage(owner.cookie, target.id, target.email, { confirm });
    expect(applied.status).toBe(200);
    const appliedEvents = parsedEvents().filter((e) => e.event === "account.browser_stop.applied");
    expect(appliedEvents).toHaveLength(1);

    // Advance 11 minutes -> next refusal emits with accumulated count (4 suppressed + 1 new = 5)!
    now = new Date(+now + 11 * 60_000);
    const fresh = await portalCookieFor(ownerAccountId, { provider: "google" });
    const another = await makeResident("flood2@example.test");
    const detail2 = await request({
      path: `/stop/${another.id}`,
      cookie: fresh.cookie,
      accept: "text/html",
    });
    await stopViaPage(fresh.cookie, another.id, "nope@example.test", {
      confirm: confirmIn(detail2.body),
    });
    const refusedAfter = parsedEvents().filter((e) => e.event === "account.browser_stop.refused");
    expect(refusedAfter).toHaveLength(2);
    expect(refusedAfter[1]).toMatchObject({
      actorAccountId: ownerAccountId,
      count: 5,
    });
  });

  it("never shows anything outside the allowed table (no waiting list, invitations, computerId, browserId, or extra controls)", async () => {
    const owner = await seedOwner();
    const active = await makeResident("resident-visible@example.test");
    const waiter = await createUser({ email: "secret-waiter@example.test", provider: "google" });
    await cloud.browserOnly.wait(waiter.id, true);
    const invitee = await createUser({ email: "secret-invitee@example.test", provider: "google" });
    await cloud.browserOnly.invite([invitee.email], 14);
    const [browserRow] = await database
      .selectFrom("cloudComputerBrowsers")
      .select("browser")
      .where("computerId", "=", active.computer.id)
      .execute();

    const list = await request({ path: "/stop", cookie: owner.cookie, accept: "text/html" });
    expect(list.status).toBe(200);
    expect(list.body).toContain("resident-visible@example.test");
    const detail = await request({
      path: `/stop/${active.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    expect(detail.status).toBe(200);

    for (const html of [list.body, detail.body]) {
      expect(html).not.toContain("secret-waiter@example.test");
      expect(html).not.toContain("secret-invitee@example.test");
      expect(html).not.toContain(active.computer.id);
      expect(html).not.toContain(browserRow!.browser);
      expect(html).not.toMatch(/\b(?:Resume|Invite|Pause everybody|Waiting list)\b/iu);
    }
  });

  it("races cleanly with enter, pause, delete, account deletion, and a rush of joins under enforced lock order", async () => {
    const owner = await seedOwner();
    const [tEnter, tPause, tDelete, tAcctDel, tRush] = [
      await makeResident("race-enter@example.test"),
      await makeResident("race-pause@example.test"),
      await makeResident("race-delete@example.test"),
      await makeResident("race-acct-del@example.test"),
      await makeResident("race-rush@example.test"),
    ];
    const newcomer = await createUser({ email: "race-newcomer@example.test", provider: "google" });
    await cloud.browserOnly.invite([newcomer.email], 14);
    await addExit();

    // 1. Concurrent stop + enter
    const detailEnter = await request({
      path: `/stop/${tEnter.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const [stopEnterRes, enterRes] = await Promise.all([
      stopViaPage(owner.cookie, tEnter.id, tEnter.email, { confirm: confirmIn(detailEnter.body) }),
      cloud.browserOnly.enter(newcomer.id, terms),
    ]);
    expect(stopEnterRes.status).toBe(200);
    expect(enterRes).toMatchObject({ access: "ready" });
    expect(await cloud.browserOnly.isStopped(tEnter.id)).toBe(true);

    // 2. Concurrent stop + pause + unpause (target stays stopped after unpause!)
    const detailPause = await request({
      path: `/stop/${tPause.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const [stopPauseRes] = await Promise.all([
      stopViaPage(owner.cookie, tPause.id, tPause.email, { confirm: confirmIn(detailPause.body) }),
      cloud.browserOnly.pause(true),
    ]);
    expect(stopPauseRes.status).toBe(200);
    await cloud.browserOnly.pause(false);
    expect(await cloud.browserOnly.isStopped(tPause.id)).toBe(true);

    // 3. Concurrent stop + user browser delete
    const detailDel = await request({
      path: `/stop/${tDelete.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const [stopDelRes] = await Promise.all([
      stopViaPage(owner.cookie, tDelete.id, tDelete.email, { confirm: confirmIn(detailDel.body) }),
      cloud.browserOnly.delete(tDelete.id),
    ]);
    expect(stopDelRes.status).toBe(200);
    expect(await cloud.browserOnly.isStopped(tDelete.id)).toBe(true);

    // Advance 1 hour for the next two race tests.
    now = new Date(+now + 61 * 60_000);
    const fresh = await portalCookieFor(ownerAccountId, { provider: "google" });

    // 4. Concurrent stop + Account deletion (while deleteAccount holds users FOR UPDATE)
    const detailAcctDel = await request({
      path: `/stop/${tAcctDel.id}`,
      cookie: fresh.cookie,
      accept: "text/html",
    });
    const confirmAcctDel = confirmIn(detailAcctDel.body);
    await store.beginAccountDeletion(tAcctDel.id);
    let stopWhileDeleting: Promise<Awaited<ReturnType<typeof stopViaPage>>> | undefined;
    await other.transaction().execute(async (tx) => {
      await tx
        .selectFrom("users")
        .select("id")
        .where("id", "=", tAcctDel.id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      stopWhileDeleting = stopViaPage(fresh.cookie, tAcctDel.id, tAcctDel.email, {
        confirm: confirmAcctDel,
      });
      await vi.waitFor(
        async () => {
          const { rows } = await sql`select 1 from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`.execute(database);
          expect(rows.length).toBeGreaterThanOrEqual(1);
        },
        { interval: 20, timeout: 10_000 },
      );
      await tx.deleteFrom("users").where("id", "=", tAcctDel.id).execute();
    });
    const acctDelRes = await stopWhileDeleting!;
    expect(acctDelRes.status).toBe(200);
    // Even though the Account was deleted underneath, stoppedPeople still holds their knownBy!
    const reRegistered = await createUser({ email: tAcctDel.email, provider: "google" });
    expect(await cloud.browserOnly.isStopped(reRegistered.id)).toBe(true);

    // 5. Stop during a rush of concurrent waiting-list joins!
    const joiners = await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        createUser({ email: `rush-${idx}@example.test`, provider: "google" }),
      ),
    );
    const detailRush = await request({
      path: `/stop/${tRush.id}`,
      cookie: fresh.cookie,
      accept: "text/html",
    });
    const [stopRushRes, ...joinResults] = await Promise.all([
      stopViaPage(fresh.cookie, tRush.id, tRush.email, { confirm: confirmIn(detailRush.body) }),
      ...joiners.map((u) => cloud.browserOnly.wait(u.id, true)),
    ]);
    expect(stopRushRes.status).toBe(200);
    expect(await cloud.browserOnly.isStopped(tRush.id)).toBe(true);
    expect(joinResults.every((r) => r.waiting)).toBe(true);
  });

  it("returns 503 'Not stopped yet' on lock timeout instead of hanging, and succeeds on retry", async () => {
    const owner = await seedOwner();
    const target = await makeResident("locked-target@example.test");
    const detail = await request({
      path: `/stop/${target.id}`,
      cookie: owner.cookie,
      accept: "text/html",
    });
    const confirm = confirmIn(detail.body);

    // Hold admission_settings on another connection until POST /stop times out cleanly.
    let timedOut: Awaited<ReturnType<typeof stopViaPage>> | undefined;
    await other.transaction().execute(async (tx) => {
      await sql`select from admission_settings where what = 'browser' for update`.execute(tx);
      const started = Date.now();
      timedOut = await stopViaPage(owner.cookie, target.id, target.email, { confirm });
      expect(Date.now() - started).toBeLessThan(8_000);
    });
    expect(timedOut!.status).toBe(503);
    expect(timedOut!.body).toContain("Not stopped yet");
    expect(timedOut!.body).toMatch(/press.*again/iu);
    expect(await cloud.browserOnly.isStopped(target.id)).toBe(false);

    // Once the lock clears, pressing Stop again succeeds!
    const retried = await stopViaPage(owner.cookie, target.id, target.email, {
      confirm: confirmIn(timedOut!.body) || confirm,
    });
    expect(retried.status).toBe(200);
    expect(await cloud.browserOnly.isStopped(target.id)).toBe(true);
  });
});
