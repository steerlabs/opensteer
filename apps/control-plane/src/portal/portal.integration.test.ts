import { activeGrant, recordBrowserGrant } from "../cloud-computers/cloud-browser-grant.js";
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import {
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  DeploymentIdSchema,
  HostInstanceIdSchema,
  HostKeyFingerprintSchema,
  opensteerAccountNativeOAuthClients,
  opensteerAccountOAuthScopes,
  opensteerDesktopClient,
  type DeploymentId,
} from "@opensteer/core";
import {
  HostDiscoveryEnvelopeSchema,
  hostDiscoverySigningBytes,
} from "@opensteer/deployment-authority";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
  type TestDatabase,
} from "@opensteer/database/test-support/database";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ControlPlaneAuthenticator,
  createControlPlaneAuth,
  freshAccountSessionMilliseconds,
  type ControlPlaneAuth,
} from "../auth/auth.js";
import { appAnswer } from "../auth/app-answer.test-support.js";
import type { ControlPlaneConfig } from "../config.js";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { PersonalAccountLinkOperationCipher } from "../account/personal-account-link-operation-crypto.js";
import { PersonalRemoteAccountService } from "../account/personal-remote-account.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import {
  portalAccountPath,
  portalCallbackUri,
  portalDeleteAccountPath,
  portalOAuthClientId,
  portalOAuthScopes,
  portalSignInPath,
  portalSignOutPath,
} from "./portal.js";
import { PortalSessionStore } from "./portal-sessions.js";
import { createControlPlaneServer } from "../server/server.js";
import { ControlPlaneStore } from "../database/store.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://accounts.portal.test.invalid");
const testDomain = "portal.test.invalid";
const accountHost = publicOrigin.host;
const portalSessionCookieName = "__Host-opensteer.portal";
const legacyFlowCookie = "__Host-opensteer.portal-flow";
const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
const config: ControlPlaneConfig = {
  adoptionOperationKey: "A".repeat(43),
  personalAccountLinkOperationKey: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
  authSecret: "test-control-plane-secret-with-at-least-32-bytes",
  connectDomain: "connect.portal.test.invalid",
  connectCloudflare: {
    accountId: "a".repeat(32),
    apiToken: "test-cloudflare-api-token",
    credentialDerivationSecret: "d".repeat(32),
    workersRouteBypass: false,
    zoneId: "b".repeat(32),
  },
  databaseUrl: databaseUrl ?? "postgresql://unconfigured",
  environment: "test",
  googleClientId: "test-google-client",
  googleClientSecret: "test-google-secret",
  listenHost: "127.0.0.1",
  listenPort: 41_142,
  portalOrigin: new URL(`https://${testDomain}`),
  nativeOAuthClients: opensteerAccountNativeOAuthClients,
  publicOrigin,
};

integration("Opensteer web portal", () => {
  let clone: TestDatabase | undefined;
  let database: ReturnType<typeof createControlPlaneDatabase>;
  let store: ControlPlaneStore;
  let portalSessions: PortalSessionStore;
  let auth: ControlPlaneAuth;
  let server: Awaited<ReturnType<typeof createControlPlaneServer>>;
  let connectLifecycle: ConnectLifecycleService;

  beforeAll(async () => {
    clone = await cloneTestDatabase("controlPlane");
    const connectionString = clone.url;
    ({ database } = await ownTestDatabaseProducer(connectionString, async () => {
      const database = createControlPlaneDatabase({ connectionString, maxConnections: 4 });
      return { database, close: () => database.destroy() };
    }));
    await migrateControlPlaneToLatest(database);
    store = new ControlPlaneStore(database, publicOrigin, { portalOrigin: config.portalOrigin });
    portalSessions = new PortalSessionStore(database);
    connectLifecycle = new ConnectLifecycleService(database, {
      delete: async () => undefined,
      ensure: async () => Promise.reject(new Error("Connect is not used by this test")),
      readConnectorToken: async () => Promise.reject(new Error("Connect is not used by this test")),
      rotateConnectorToken: async () =>
        Promise.reject(new Error("Connect is not used by this test")),
    });
    auth = createControlPlaneAuth(database, config);
    server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      portalSessions,
      publicOrigin,
      store,
    });
  });

  beforeEach(async () => {
    // Truncating accounts cascades into every account-referencing table,
    // including the OAuth clients, so the portal client is seeded per test the
    // same way the runtime seeds it at startup.
    await sql`truncate table users cascade`.execute(database);
    await store.ensureOfficialPortalClient({
      clientId: portalOAuthClientId,
      redirectUri: portalCallbackUri(new URL(`https://${testDomain}`)),
      scopes: portalOAuthScopes,
    });
    const now = new Date();
    await database
      .insertInto("users")
      .values({
        id: accountId,
        displayName: "Portal Owner",
        email: "portal-owner@example.test",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      })
      .executeTakeFirstOrThrow();
  });

  afterAll(async () => {
    try {
      await server?.close();
    } finally {
      await clone?.drop();
    }
  });

  it("updates the official portal callback and presentation on startup", async () => {
    await database
      .updateTable("oauthClients")
      .set({
        redirectUris: JSON.stringify(["https://old.test/auth/callback"]),
        uri: "https://old.test",
      })
      .where("clientId", "=", portalOAuthClientId)
      .execute();
    const store = new ControlPlaneStore(database, publicOrigin, {
      portalOrigin: config.portalOrigin,
    });
    await store.ensureOfficialPortalClient({
      clientId: portalOAuthClientId,
      redirectUri: portalCallbackUri(config.portalOrigin),
      scopes: portalOAuthScopes,
    });
    const client = await database
      .selectFrom("oauthClients")
      .select(["uri", "redirectUris"])
      .where("clientId", "=", portalOAuthClientId)
      .executeTakeFirstOrThrow();
    expect(client.uri).toBe(config.portalOrigin.origin);
    expect(client.redirectUris).toEqual([portalCallbackUri(config.portalOrigin)]);
  });

  it("renders the signed-out portal immediately, with no redirect and no cookie", async () => {
    const response = await server.inject({ headers: portalHeaders(), method: "GET", url: "/" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("Sign in");
    expect(response.body).toContain(`<link rel="preconnect" href="${publicOrigin.origin}">`);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["strict-transport-security"]).toBe(
      "max-age=31536000; includeSubDomains",
    );
  });

  it("sends the Account root to the portal and keeps its auth moments off the apex", async () => {
    const accountRoot = await server.inject({
      headers: { host: accountHost },
      method: "GET",
      url: "/",
    });
    expect(accountRoot.statusCode).toBe(302);
    expect(accountRoot.headers.location).toBe(`https://${testDomain}/`);

    const signInOnApex = await server.inject({
      headers: portalHeaders(),
      method: "GET",
      url: "/sign-in",
    });
    expect(signInOnApex.statusCode).toBe(404);
    const authOnApex = await server.inject({
      headers: portalHeaders(),
      method: "GET",
      url: "/.well-known/openid-configuration",
    });
    expect(authOnApex.statusCode).toBe(404);
    const portalPathOnAccountHost = await server.inject({
      headers: { host: accountHost },
      method: "GET",
      url: portalSignInPath,
    });
    expect(portalPathOnAccountHost.statusCode).toBe(404);
  });

  it("signs in through the explicit portal OAuth flow", async () => {
    const flow = await runSignInFlow(await signedSessionCookie(accountId));
    expect(location(flow.signIn)).toContain("prompt=none");
    expect(flow.callback.statusCode).toBe(303);
    expect(flow.callback.headers.location).toBe("/");
    expect(cookieFor(flow.callback, flowCookieName(flow.signIn))).toContain("Max-Age=0");

    const portal = await server.inject({
      headers: portalHeaders({ cookie: sessionCookiePair(flow.callback) }),
      method: "GET",
      url: "/",
    });
    expect(portal.statusCode, portal.body).toBe(200);
    expect(portal.body).toContain("Where should your agents run?");
    expect(portal.body).toContain("portal-owner@example.test");
    expect(portal.body).toContain(`action="${portalSignOutPath}"`);

    // The portal keeps no OAuth token from the exchange it just completed.
    const tokens = await database
      .selectFrom("oauthRefreshToken")
      .select((expression) => expression.fn.countAll().as("count"))
      .where("clientId", "=", portalOAuthClientId)
      .executeTakeFirstOrThrow();
    expect(Number(tokens.count)).toBe(0);
  });

  function portalBrowser() {
    const cookies = new Map<string, string>();
    const visit = async (url: string, sent = cookies) => {
      const page = await server.inject({
        headers: portalHeaders(),
        cookies: Object.fromEntries(sent),
        url,
      });
      for (const { name, value, maxAge } of page.cookies) {
        if (maxAge === 0) cookies.delete(name);
        else cookies.set(name, value);
      }
      return page;
    };

    return { cookies, visit };
  }

  it.each([2, 5, 20])("finishes silent sign-in in all %i tabs of one browser", async (count) => {
    const account = await signedSessionCookie(accountId);
    const { cookies, visit } = portalBrowser();
    // Every tab leaves before any returns. The first callback sees the cookies of every tab,
    // and any cookie it clears is gone for the rest of the browser too.
    const returns: string[] = [];
    for (let tab = 0; tab < count; tab++) {
      const start = await visit(`${portalSignInPath}?silent=1`);
      expect(location(start)).toContain("prompt=none");
      const { callbackUrl } = await authorizePortal(start, account);
      returns.push(`${callbackUrl.pathname}${callbackUrl.search}`);
    }

    // Each redirect leaves immediately with the cookies the browser holds then, but its
    // GET / may reach the portal only after the next tab has finished signing in.
    const landings: Map<string, string>[] = [];
    for (const url of returns) {
      const callback = await visit(url);
      expect(callback.statusCode).toBe(303);
      expect(callback.headers.location).toBe("/");
      landings.push(new Map(cookies));
    }
    expect([...cookies.keys()]).toEqual([portalSessionCookieName]);
    for (const sent of landings) {
      const home = await visit("/", sent);
      expect(
        home.cookies.some(({ name, maxAge }) => name === portalSessionCookieName && maxAge === 0),
      ).toBe(false);
      expect(home.body).toContain("Where should your agents run?");
    }
  });

  it("replaces an expired portal sign-in even on the same Account session", async () => {
    const session = { accountId, accountSessionId: await accountSession(accountId) };
    const first = await portalSessions.signIn({ ...session, now: new Date(0) });
    const next = await portalSessions.signIn({ ...session, replacing: first.token });
    expect(next.token === first.token).toBe(false);
    expect(await portalSessions.read(first.token)).toBeUndefined();
    expect((await portalSessions.read(next.token))?.accountId).toBe(accountId);
  });

  it("finishes a pre-update sign-in even when a newer tab returns an error", async () => {
    const { cookies, visit } = portalBrowser();
    const start = await visit(portalSignInPath);
    const { callbackUrl } = await authorizePortal(start, await signedSessionCookie(accountId));
    // The previous release stored the same value under one fixed name.
    cookies.set(legacyFlowCookie, cookies.get(flowCookieName(start))!);
    cookies.delete(flowCookieName(start));

    const other = await visit(portalSignInPath);
    const state = new URL(location(other)).searchParams.get("state");
    expect((await visit("/auth/callback?error=access_denied")).statusCode).toBe(400);
    expect(cookies.size).toBe(2);
    const unknown = "x".repeat(43);
    expect((await visit(`/auth/callback?state=${unknown}&error=access_denied`)).statusCode).toBe(
      400,
    );
    expect(cookies.size).toBe(2);
    expect((await visit(`/auth/callback?state=${state}&error=access_denied`)).statusCode).toBe(303);
    expect([...cookies.keys()]).toEqual([legacyFlowCookie]);
    expect((await visit(`${callbackUrl.pathname}${callbackUrl.search}`)).statusCode).toBe(303);
    expect([...cookies.keys()]).toEqual([portalSessionCookieName]);
  });

  it("keeps abandoned sign-ins within the cookie budget and retains the latest one", async () => {
    const { cookies, visit } = portalBrowser();
    const url = `${portalSignInPath}?return=/${"a".repeat(500)}`;
    for (let i = 0; i < 12; i++) await visit(url);
    const last = await visit(url);
    expect(cookies.has(flowCookieName(last))).toBe(true);
    expect(cookies.size).toBeGreaterThan(1);
    expect(
      [...cookies].map(([key, value]) => `${key}=${value}`).join("; ").length,
    ).toBeLessThanOrEqual(6144);
  });

  it("signs in many people at once, each from their own place, and still counts one who never stops", async () => {
    const cookie = await signedSessionCookie(accountId);
    const limits = () => database.deleteFrom("authRateLimits").execute();
    await limits();
    try {
      // More than one place may ask for in a minute, and none of them asks twice.
      for (let person = 1; person <= 40; person += 1) {
        const from = { "x-forwarded-for": `198.51.100.${person}` };
        const { callback } = await runSignInFlow(cookie, portalSignInPath, undefined, from);
        expect(callback.headers.location, `person ${person}`).toBe("/");
      }
      // One place is stopped after its share. Nobody else notices.
      const signIn = await server.inject({ headers: portalHeaders(), url: portalSignInPath });
      const { pathname, search } = new URL(location(signIn));
      const asks = (from: string) =>
        server.inject({
          headers: { cookie, host: accountHost, "x-forwarded-for": from },
          url: `${pathname}${search}`,
        });
      const answers: number[] = [];
      for (let again = 1; again <= 70; again += 1)
        answers.push((await asks("203.0.113.7")).statusCode);
      expect(answers.filter((status) => status === 429)).toHaveLength(10);
      expect((await asks("198.51.100.200")).statusCode).not.toBe(429);
    } finally {
      await limits();
    }
  });

  it("ends this browser's earlier sign-in when it signs in again, keeping its tabs only for the same person", async () => {
    // The account page says who is signed in; the home would open the computer instead.
    const signedInAs = async (cookie: string) =>
      (
        await server.inject({
          headers: portalHeaders({ cookie }),
          method: "GET",
          url: portalAccountPath,
        })
      ).body;
    const otherAccountId = await otherAccount();
    const computer = await openComputer();

    // Signing in again on the same Account session changes nothing the person can see.
    const browser = await signedSessionCookie(accountId);
    const first = sessionCookiePair((await runSignInFlow(browser)).callback);
    const [firstAccountSession] = await accountSessions(accountId);
    const tab = await computer.openTab(firstAccountSession ?? "", true);
    expect(await computer.cloudState(tab)).toEqual({ allowed: true, ending: false });
    const same = await runSignInFlow(browser, undefined, first);
    expect(same.callback.statusCode, same.callback.body).toBe(303);
    expect(await accountSessions(accountId)).toEqual([firstAccountSession]);
    expect(await computer.ended([tab])).toEqual([]);
    expect(await computer.cloudState(tab)).toEqual({ allowed: true, ending: false });

    // A new Account session for the same person: the earlier one ends, and the tab it opened
    // stays open under the one that replaced it.
    const second = sessionCookiePair(same.callback);
    const again = await runSignInFlow(await signedSessionCookie(accountId), undefined, second);
    expect(again.callback.statusCode, again.callback.body).toBe(303);
    const [secondAccountSession] = await accountSessions(accountId);
    expect(await accountSessions(accountId)).toEqual([secondAccountSession]);
    expect(secondAccountSession).not.toBe(firstAccountSession);
    expect(await computer.ended([tab])).toEqual([]);
    expect(await computer.cloudState(tab)).toEqual({ allowed: true, ending: false });
    expect(await signedInAs(second)).not.toContain("portal-owner@example.test");
    const third = sessionCookiePair(again.callback);
    expect(await signedInAs(third)).toContain("portal-owner@example.test");

    // Another account: every sign-in of the first in this browser ends, and with it the tabs
    // it opened on its computers.
    const other = await runSignInFlow(await signedSessionCookie(otherAccountId), undefined, third);
    expect(other.callback.statusCode, other.callback.body).toBe(303);
    expect(await accountSessions(accountId)).toEqual([]);
    expect(await computer.ended([tab])).toEqual([tab]);
    expect(await computer.cloudState(tab)).toEqual({ allowed: false, ending: true });
    expect(await signedInAs(third)).not.toContain("portal-owner@example.test");
    expect(await signedInAs(sessionCookiePair(other.callback))).toContain(
      "other-account@example.test",
    );
  });

  it("closes the tabs a browser opened before it signed in again when it signs out", async () => {
    const computer = await openComputer();
    const first = await portalSessionCookie();
    const [firstAccountSession] = await accountSessions(accountId);
    const tab = await computer.openTab(firstAccountSession ?? "", true);
    expect(await computer.cloudState(tab)).toEqual({ allowed: true, ending: false });
    const again = await runSignInFlow(await signedSessionCookie(accountId), undefined, first);
    expect(again.callback.statusCode, again.callback.body).toBe(303);
    expect(await computer.ended([tab])).toEqual([]);
    expect(await computer.cloudState(tab)).toEqual({ allowed: true, ending: false });

    const signedOut = await server.inject({
      headers: portalHeaders({
        cookie: sessionCookiePair(again.callback),
        origin: `https://${testDomain}`,
      }),
      method: "POST",
      url: portalSignOutPath,
    });
    expect(signedOut.statusCode).toBe(303);
    expect(await accountSessions(accountId)).toEqual([]);
    expect(await computer.ended([tab])).toEqual([tab]);
    expect(await computer.cloudState(tab)).toEqual({ allowed: false, ending: true });
  });

  it.each([
    ["the same person signs in again", "same"],
    ["someone else signs in", "other"],
  ] as const)(
    "changes everything or nothing when %s, whichever statement fails",
    async (_, who) => {
      const computer = await openComputer();
      const earlierSession = await accountSession(accountId);
      const earlier = await portalSessions.signIn({ accountId, accountSessionId: earlierSession });
      const tab = await computer.openTab(earlierSession);
      const signedInAs = who === "same" ? accountId : await otherAccount();
      const laterSession = await accountSession(signedInAs);
      const signIn = (sessions: PortalSessionStore) =>
        sessions.signIn({
          accountId: signedInAs,
          accountSessionId: laterSession,
          replacing: earlier.token,
        });

      // A process that dies before any one statement leaves the browser's sign-in as it was, so
      // its next attempt finds it again.
      let failures = 0;
      while (
        await signIn(new PortalSessionStore(failingAt(failures + 1))).then(
          () => false,
          () => true,
        )
      ) {
        failures += 1;
        expect((await portalSessions.read(earlier.token))?.accountSessionId).toBe(earlierSession);
        expect(await accountSessions(accountId)).toContain(earlierSession);
        expect(await computer.holder(tab)).toBe(earlierSession);
      }
      expect(failures).toBeGreaterThanOrEqual(5);

      expect(await portalSessions.read(earlier.token)).toBeUndefined();
      expect(await accountSessions(accountId)).not.toContain(earlierSession);
      if (who === "same") {
        expect(await computer.holder(tab)).toBe(laterSession);
        expect(await computer.ended([tab])).toEqual([]);
      } else expect(await computer.ended([tab])).toEqual([tab]);
    },
  );

  it("signs this browser out in one step, whichever moment it fails", async () => {
    const computer = await openComputer();
    const session = await accountSession(accountId);
    const signedIn = await portalSessions.signIn({ accountId, accountSessionId: session });
    const tab = await computer.openTab(session);

    let failures = 0;
    while (
      await new PortalSessionStore(failingAt(failures + 1)).signOut(signedIn.token).then(
        () => false,
        () => true,
      )
    ) {
      failures += 1;
      expect((await portalSessions.read(signedIn.token))?.accountSessionId).toBe(session);
      expect(await computer.ended([tab])).toEqual([]);
    }
    expect(failures).toBe(1);
    expect(await portalSessions.read(signedIn.token)).toBeUndefined();
    expect(await accountSessions(accountId)).toEqual([]);
    expect(await computer.ended([tab])).toEqual([tab]);
  });

  it("keeps this browser signed in to the Account when ending its session fails", async () => {
    const cookie = await signedSessionCookie(accountId);
    const [session] = await accountSessions(accountId);
    const computer = await openComputer();
    const tab = await computer.openTab(session ?? "");
    const signOut = (target: Awaited<ReturnType<typeof createControlPlaneServer>>) =>
      target.inject({
        headers: { cookie, host: accountHost, origin: publicOrigin.origin },
        method: "POST",
        url: "/sign-out",
      });
    // Better Auth's own sign-out would clear the cookie and leave the session standing, so it
    // isn't offered.
    const raw = await server.inject({
      headers: { cookie, host: accountHost, origin: publicOrigin.origin },
      method: "POST",
      url: "/api/auth/sign-out",
    });
    expect(raw.statusCode).toBe(404);
    expect(await accountSessions(accountId)).toEqual([session]);
    const failing = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      portalSessions,
      publicOrigin,
      store: Object.assign(Object.create(store) as ControlPlaneStore, {
        revokeAccountSession: () => Promise.reject(new Error("The database went away")),
      }),
    });
    try {
      const refused = await signOut(failing);
      expect(refused.statusCode).toBe(500);
      expect(String(refused.headers["set-cookie"] ?? "")).not.toContain("Max-Age=0");
      expect(await accountSessions(accountId)).toEqual([session]);
      expect(await computer.ended([tab])).toEqual([]);
    } finally {
      await failing.close();
    }
    const signedOut = await signOut(server);
    expect(signedOut.statusCode, signedOut.body).toBe(303);
    expect(await accountSessions(accountId)).toEqual([]);
    expect(await computer.ended([tab])).toEqual([tab]);
  });

  it("renders the signed-out portal when no Account session answers", async () => {
    const flow = await runSignInFlow();

    expect(flow.authorize.statusCode).toBe(302);
    expect(new URL(location(flow.authorize)).searchParams.get("error")).toBe("login_required");
    expect(flow.callback.statusCode).toBe(200);
    expect(flow.callback.body).toContain("Sign in");

    // With the hint gone the next visit renders instead of looping.
    const next = await server.inject({ headers: portalHeaders(), method: "GET", url: "/" });
    expect(next.statusCode).toBe(200);
  });

  it("renders sign-in for a stale portal session", async () => {
    const response = await server.inject({
      headers: portalHeaders({ cookie: `${portalSessionCookieName}=ops_stale` }),
      method: "GET",
      url: "/",
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("Sign in");
    expect(cookieFor(response, portalSessionCookieName)).toContain("Max-Age=0");
  });

  it("restarts sign-in when the callback state is missing, stale, or forged", async () => {
    const signIn = await server.inject({
      headers: portalHeaders(),
      method: "GET",
      url: portalSignInPath,
    });
    const flowCookie = cookiePair(signIn, flowCookieName(signIn));
    const state = new URL(location(signIn)).searchParams.get("state");
    expect(state).toBeTruthy();

    const withoutFlow = await server.inject({
      headers: portalHeaders(),
      method: "GET",
      url: `/auth/callback?code=abc&state=${state}`,
    });
    expect(withoutFlow.statusCode).toBe(400);
    expect(withoutFlow.body).toContain("Start sign-in again");

    const mismatched = await server.inject({
      headers: portalHeaders({ cookie: flowCookie }),
      method: "GET",
      url: "/auth/callback?code=abc&state=someone-elses-state",
    });
    expect(mismatched.statusCode).toBe(400);
    expect(mismatched.body).toContain("Start sign-in again");

    const foreignIssuer = await server.inject({
      headers: portalHeaders({ cookie: flowCookie }),
      method: "GET",
      url: `/auth/callback?code=abc&state=${state}&iss=https%3A%2F%2Fevil.example`,
    });
    expect(foreignIssuer.statusCode).toBe(400);
    expect(foreignIssuer.body).toContain("Start sign-in again");

    const spentCode = await server.inject({
      headers: portalHeaders({ cookie: flowCookie }),
      method: "GET",
      url: `/auth/callback?code=never-issued&state=${state}`,
    });
    expect(spentCode.statusCode).toBe(400);
    expect(spentCode.body).toContain("Start sign-in again");
  });

  it("returns to a validated same-origin path and refuses anything else", async () => {
    const cookie = await signedSessionCookie(accountId);
    const deepLink = await runSignInFlow(
      cookie,
      `${portalSignInPath}?return=${encodeURIComponent("/deployments")}`,
    );
    expect(deepLink.callback.statusCode).toBe(303);
    expect(deepLink.callback.headers.location).toBe("/deployments");

    const offSite = await runSignInFlow(
      cookie,
      `${portalSignInPath}?return=${encodeURIComponent("//evil.example/steal")}`,
    );
    expect(offSite.callback.statusCode).toBe(303);
    expect(offSite.callback.headers.location).toBe("/");
  });

  it("opens the account's one Opensteer, and lists more only to choose one", async () => {
    const cookie = await portalSessionCookie();
    const empty = await server.inject({
      headers: portalHeaders({ cookie }),
      method: "GET",
      url: "/",
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.body).toContain("Where should your agents run?");
    expect(empty.body).toContain("While that computer is awake");

    await registerDeployment("First <Server>", "first-server");
    const one = await server.inject({
      headers: portalHeaders({ cookie }),
      method: "GET",
      url: "/",
    });
    expect(one.statusCode).toBe(303);
    expect(one.headers.location).toBe(`https://first-server.${testDomain}`);
    const state = await server.inject({
      headers: portalHeaders({ cookie }),
      method: "GET",
      url: "/state",
    });
    expect(state.json()).toEqual({ ready: true });

    // An account from before one Opensteer each chooses; directory presence is no health.
    await registerDeployment("Second Server", "second-server");
    const listed = await server.inject({
      headers: portalHeaders({ cookie }),
      method: "GET",
      url: "/",
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body).toContain("Choose which Opensteer to open");
    expect(listed.body).toContain("First &lt;Server&gt;");
    expect(listed.body).not.toContain("First <Server>");
    expect(listed.body).toContain(`https://second-server.${testDomain}`);
    expect(listed.body).not.toContain("Where should your agents run?");

    const account = await server.inject({
      headers: portalHeaders({ cookie }),
      method: "GET",
      url: "/account",
    });
    expect(account.statusCode).toBe(200);
    expect(account.body).toContain("portal-owner@example.test");
    expect(account.body).toContain("Sign out of this website");
  });

  it("goes straight to the provider the website's welcome chose", async () => {
    const signIn = await server.inject({
      headers: portalHeaders(),
      method: "GET",
      url: `${portalSignInPath}?provider=google&return=${encodeURIComponent("/account")}`,
    });
    expect(signIn.statusCode).toBe(302);
    const authorizeUrl = new URL(location(signIn));
    expect(authorizeUrl.searchParams.get("provider")).toBe("google");
    expect(authorizeUrl.searchParams.get("prompt")).toBe("login");
    // Nobody is signed in on the Account host: its sign-in page goes on to Google, not a choice.
    const authorize = await server.inject({
      headers: { host: accountHost },
      method: "GET",
      url: `${authorizeUrl.pathname}${authorizeUrl.search}`,
    });
    const login = new URL(location(authorize), publicOrigin);
    expect(login.pathname).toBe("/sign-in");
    const provider = await server.inject({
      headers: { host: accountHost },
      method: "GET",
      url: `${login.pathname}${login.search}`,
    });
    expect(provider.statusCode, provider.body).toBe(302);
    expect(new URL(location(provider)).origin).toBe("https://accounts.google.com");
  });

  it("signs out of the portal and of the Account session that proved it", async () => {
    const flow = await runSignInFlow(await signedSessionCookie(accountId));
    const cookie = sessionCookiePair(flow.callback);

    const crossOrigin = await server.inject({
      headers: portalHeaders({ cookie, origin: publicOrigin.origin }),
      method: "POST",
      url: portalSignOutPath,
    });
    expect(crossOrigin.statusCode).toBe(403);

    const signedOut = await server.inject({
      headers: portalHeaders({ cookie, origin: `https://${testDomain}` }),
      method: "POST",
      url: portalSignOutPath,
    });
    expect(signedOut.statusCode).toBe(303);
    expect(signedOut.headers.location).toBe("/");
    expect(cookieFor(signedOut, portalSessionCookieName)).toContain("Max-Age=0");

    const sessions = await database
      .selectFrom("authSessions")
      .select((expression) => expression.fn.countAll().as("count"))
      .executeTakeFirstOrThrow();
    expect(Number(sessions.count)).toBe(0);
    const portalRows = await database
      .selectFrom("portalSessions")
      .select((expression) => expression.fn.countAll().as("count"))
      .executeTakeFirstOrThrow();
    expect(Number(portalRows.count)).toBe(0);

    // The Account session is gone, so the next silent attempt is refused.
    const retry = await runSignInFlow();
    expect(new URL(location(retry.authorize)).searchParams.get("error")).toBe("login_required");
  });

  it("signs this browser out without signing out the app that signed in through it", async () => {
    await store.ensureOfficialNativeClients({ clients: config.nativeOAuthClients });
    // The desktop app signs in through the person's browser, which keeps that Account session...
    const browser = await signedSessionCookie(accountId);
    const desktop = await signInNativeApp(browser);
    // ...and the same browser then opens the website, which signs in silently on that session.
    const flow = await runSignInFlow(browser);
    const signedOut = await server.inject({
      headers: portalHeaders({
        cookie: sessionCookiePair(flow.callback),
        origin: `https://${testDomain}`,
      }),
      method: "POST",
      url: portalSignOutPath,
    });
    expect(signedOut.statusCode).toBe(303);

    // The browser is signed out: the next silent attempt is refused...
    const retry = await runSignInFlow(browser);
    expect(new URL(location(retry.authorize)).searchParams.get("error")).toBe("login_required");
    // ...and the app keeps working, with the token it holds and the ones it renews.
    expect((await accountDirectory(desktop.accessToken)).statusCode).toBe(200);
    const renewed = await renewNativeApp(desktop.refreshToken);
    expect(renewed.statusCode, renewed.body).toBe(200);
    const renewedAccess = String(renewed.json<{ access_token?: unknown }>().access_token);
    expect((await accountDirectory(renewedAccess)).statusCode).toBe(200);
  });

  it("signs this browser out from Opensteer at its own address, in one step on this site", async () => {
    const flow = await runSignInFlow(await signedSessionCookie(accountId));
    const cookie = sessionCookiePair(flow.callback);
    const deploymentId = await registerDeployment("Sam’s Mac mini", "sams-mac-mini");
    const hostname = `connect-${deploymentId.slice("dep_".length)}.connect.opensteer.invalid`;
    const routeOrigin = `https://${hostname}`;
    const now = new Date();
    await database
      .insertInto("deploymentConnectResources")
      .values({
        createdAt: now,
        credentialGeneration: 1,
        deploymentId,
        dnsRecordId: "e".repeat(32),
        hostname,
        lastCompletedOperationId: null,
        lastCompletedOperationKind: null,
        localOrigin: "http://127.0.0.1:4310",
        operationExpiresAt: null,
        operationId: null,
        operationKind: null,
        provider: "cloudflare",
        state: "ready",
        tunnelId: "11111111-1111-4111-8111-111111111111",
        tunnelName: "opensteer-sams-mac-mini",
        updatedAt: now,
      })
      .execute();

    // A post from another site leaves this site's cookie behind: the page posts again from here,
    // naming the address it came from.
    const bounce = await server.inject({
      headers: portalHeaders({ origin: routeOrigin }),
      method: "POST",
      url: portalSignOutPath,
    });
    expect(bounce.statusCode).toBe(200);
    expect(bounce.body).toContain(`action="${portalSignOutPath}"`);
    expect(bounce.body).toContain(`name="route" value="${routeOrigin}"`);
    expect(bounce.headers["content-security-policy"]).toContain("form-action 'self'");

    // Anywhere else that isn't a registered Opensteer's address is refused.
    for (const origin of [
      "https://evil.example",
      "https://connect-not-an-id.connect.opensteer.invalid",
      `https://connect-${crypto.randomUUID()}.connect.opensteer.invalid`,
      `${routeOrigin}:8443`,
    ]) {
      const refused = await server.inject({
        headers: portalHeaders({ origin }),
        method: "POST",
        url: portalSignOutPath,
      });
      expect(refused.statusCode, origin).toBe(403);
    }

    const signedOut = await server.inject({
      headers: {
        ...portalHeaders({ cookie, origin: `https://${testDomain}` }),
        "content-type": "application/x-www-form-urlencoded",
      },
      method: "POST",
      payload: new URLSearchParams({ route: routeOrigin }).toString(),
      url: portalSignOutPath,
    });
    expect(signedOut.statusCode).toBe(303);
    expect(signedOut.headers.location).toBe("/");
    const welcome = await server.inject({
      headers: portalHeaders({ cookie }),
      method: "GET",
      url: "/",
    });
    expect(welcome.body).toContain("Welcome to Opensteer");
  });

  it("asks an app's sign-in only to continue as this account, or to use another", async () => {
    await store.ensureOfficialNativeClients({ clients: config.nativeOAuthClients });
    const browser = await signedSessionCookie(accountId);
    const authorization = new URL("/api/auth/oauth2/authorize", publicOrigin);
    authorization.search = new URLSearchParams({
      client_id: opensteerDesktopClient.clientId,
      code_challenge: createHash("sha256").update(crypto.randomUUID()).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "consent",
      provider: "google",
      redirect_uri: opensteerDesktopClient.accountCallback,
      resource: publicOrigin.origin,
      response_type: "code",
      scope: opensteerAccountOAuthScopes.join(" "),
      state: crypto.randomUUID(),
    }).toString();
    const asked = await server.inject({
      headers: { accept: "application/json", cookie: browser, host: accountHost },
      method: "GET",
      url: authorization.pathname + authorization.search,
    });
    const consentUrl = new URL(String(asked.json<{ url?: unknown }>().url), publicOrigin);
    const page = await server.inject({
      headers: {
        cookie: browser,
        host: accountHost,
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      },
      method: "GET",
      url: consentUrl.pathname + consentUrl.search,
    });
    expect(page.statusCode, page.body).toBe(200);
    expect(page.body).toContain("Continue as portal-owner@example.test?");
    expect(page.body).toContain("Opensteer on this PC signs in with this account.");
    expect(page.body).toContain('value="switch">Use another account</button>');
    expect(page.body).not.toContain('value="deny"');

    // Someone else: this browser signs out, and the app's request starts again at the choice.
    const switched = await server.inject({
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie: browser,
        host: accountHost,
        origin: publicOrigin.origin,
      },
      method: "POST",
      payload: new URLSearchParams({
        decision: "switch",
        oauth_query: consentUrl.search.slice(1),
      }).toString(),
      url: "/consent",
    });
    expect(switched.statusCode, switched.body).toBe(303);
    const restarted = new URL(location(switched), publicOrigin);
    expect(restarted.pathname).toBe("/api/auth/oauth2/authorize");
    expect(restarted.searchParams.get("client_id")).toBe(opensteerDesktopClient.clientId);
    expect(restarted.searchParams.has("provider")).toBe(false);
    expect(restarted.searchParams.has("sig")).toBe(false);
    const sessions = await database
      .selectFrom("authSessions")
      .select("id")
      .where("userId", "=", accountId)
      .execute();
    expect(sessions).toEqual([]);
    const choice = await server.inject({
      headers: { host: accountHost },
      method: "GET",
      url: restarted.pathname + restarted.search,
    });
    expect(new URL(location(choice), publicOrigin).pathname).toBe("/sign-in");
  });

  it("keeps Account sign-out cookies host scoped", async () => {
    const response = await server.inject({
      headers: {
        cookie: await signedSessionCookie(accountId),
        host: accountHost,
        origin: publicOrigin.origin,
      },
      method: "POST",
      url: "/sign-out",
    });

    expect(response.statusCode).toBe(303);
  });

  describe("Account deletion", () => {
    const secondAccountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    const accountExists = async (id: ControlPlaneAccountId) =>
      (await database.selectFrom("users").select("id").where("id", "=", id).executeTakeFirst()) !==
      undefined;
    const age = () =>
      database
        .updateTable("authSessions")
        .set({ createdAt: new Date(Date.now() - freshAccountSessionMilliseconds - 60_000) })
        .where("userId", "=", accountId)
        .execute();
    const confirmIn = (page: string) => /name="confirm" value="([^"]+)"/u.exec(page)?.[1] ?? "";
    /** What the confirmation page shown to this sign-in carries, if it is shown. */
    const confirmation = async (cookie: string) =>
      confirmIn(
        (
          await server.inject({
            headers: portalHeaders({ cookie }),
            method: "GET",
            url: portalDeleteAccountPath,
          })
        ).body,
      );
    const post = async (cookie: string, origin = `https://${testDomain}`, confirm?: string) =>
      server.inject({
        headers: {
          ...portalHeaders({ cookie, origin }),
          "content-type": "application/x-www-form-urlencoded",
        },
        method: "POST",
        payload: new URLSearchParams({
          confirm: confirm ?? (await confirmation(cookie)),
        }).toString(),
        url: portalDeleteAccountPath,
      });
    /** Signs in as `signedInAs`, through a forced login, from the flow this page started. */
    const proveIdentity = async (cookie: string, signedInAs: ControlPlaneAccountId) => {
      const start = await server.inject({
        headers: portalHeaders({ cookie }),
        method: "GET",
        url: portalDeleteAccountPath,
      });
      expect(start.statusCode, start.body).toBe(303);
      const signIn = await server.inject({
        headers: portalHeaders({ cookie }),
        method: "GET",
        url: location(start),
      });
      expect(signIn.statusCode, signIn.body).toBe(302);
      const authorizeUrl = new URL(location(signIn));
      expect(authorizeUrl.searchParams.get("prompt")).toBe("login");
      expect(authorizeUrl.searchParams.get("max_age")).toBe("0");
      const forced = await server.inject({
        headers: { host: accountHost, cookie: await signedSessionCookie(accountId) },
        method: "GET",
        url: `${authorizeUrl.pathname}${authorizeUrl.search}`,
      });
      expect(new URL(location(forced), publicOrigin).pathname).toBe("/sign-in");
      // After that login the provider resumes this same request for whoever signed in.
      authorizeUrl.searchParams.delete("prompt");
      authorizeUrl.searchParams.delete("max_age");
      const authorized = await server.inject({
        headers: { host: accountHost, cookie: await signedSessionCookie(signedInAs) },
        method: "GET",
        url: `${authorizeUrl.pathname}${authorizeUrl.search}`,
      });
      const callbackUrl = new URL(location(authorized));
      expect(callbackUrl.origin).toBe(`https://${testDomain}`);
      return server.inject({
        headers: portalHeaders({
          cookie: `${cookie}; ${cookiePair(signIn, flowCookieName(signIn))}`,
        }),
        method: "GET",
        url: `${callbackUrl.pathname}${callbackUrl.search}`,
      });
    };

    beforeEach(async () => {
      const now = new Date();
      await database
        .insertInto("users")
        .values({
          id: secondAccountId,
          displayName: "Second Account",
          email: "second-account@example.test",
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        })
        .executeTakeFirstOrThrow();
    });

    it("names what it removes, then deletes the Account and ends the session", async () => {
      const cookie = await portalSessionCookie();
      await registerDeployment("Design server", "design-server");
      const page = await server.inject({
        headers: portalHeaders({ cookie }),
        method: "GET",
        url: portalDeleteAccountPath,
      });
      expect(page.statusCode, page.body).toBe(200);
      expect(page.body).toContain("portal-owner@example.test");
      expect(page.body).toContain("Design server");

      const forged = await post(cookie, publicOrigin.origin);
      expect(forged.statusCode).toBe(403);
      expect(await accountExists(accountId)).toBe(true);

      const deleted = await post(cookie);
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(cookieFor(deleted, portalSessionCookieName)).toContain("Max-Age=0");
      expect(await accountExists(accountId)).toBe(false);
      expect(await database.selectFrom("deployments").selectAll().execute()).toEqual([]);
      expect(await accountExists(secondAccountId)).toBe(true);
    });

    it("deletes nothing from a page shown before this browser signed in again", async () => {
      const shown = await confirmation(await portalSessionCookie());
      expect(shown).not.toBe("");
      // Another tab signs this browser in as another account; the first tab's page stays open.
      const other = await portalSessionCookie(secondAccountId);
      const stale = await post(other, undefined, shown);
      expect(stale.statusCode, stale.body).toBe(409);
      expect(stale.body).toContain("Nothing was deleted.");
      expect(stale.body).toContain("second-account@example.test");
      expect(await accountExists(accountId)).toBe(true);
      expect(await accountExists(secondAccountId)).toBe(true);
      // Nor does a page shown to an earlier sign-in of the same account, or none at all.
      const again = await portalSessionCookie();
      expect((await post(again, undefined, shown)).statusCode).toBe(409);
      expect((await post(again, undefined, "")).statusCode).toBe(409);
      expect(await accountExists(accountId)).toBe(true);
      // The page it shows instead deletes the account signed in now.
      const deleted = await post(other, undefined, confirmIn(stale.body));
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(await accountExists(secondAccountId)).toBe(false);
      expect(await accountExists(accountId)).toBe(true);
    });

    it("asks a person who signed in long ago to prove it first", async () => {
      const cookie = await portalSessionCookie();
      await age();
      const refused = await post(cookie);
      expect(refused.statusCode).toBe(303);
      expect(await accountExists(accountId)).toBe(true);

      const proven = await proveIdentity(cookie, accountId);
      expect(proven.statusCode, proven.body).toBe(303);
      expect(location(proven)).toBe(portalDeleteAccountPath);
      const freshCookie = sessionCookiePair(proven);
      const deleted = await post(freshCookie);
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(await accountExists(accountId)).toBe(false);
    });

    it("never moves the session to a different Account while proving identity", async () => {
      const cookie = await portalSessionCookie();
      await age();
      const proven = await proveIdentity(cookie, secondAccountId);
      expect(proven.statusCode, proven.body).toBe(409);
      expect(proven.headers["set-cookie"]?.toString() ?? "").not.toContain(
        `${portalSessionCookieName}=ops_`,
      );
      expect(await accountExists(accountId)).toBe(true);
      expect(await accountExists(secondAccountId)).toBe(true);
    });
  });

  async function authorizePortal(
    signIn: { readonly headers: Record<string, unknown> },
    accountCookie?: string,
    from: Readonly<Record<string, string>> = {},
  ) {
    const authorizeUrl = new URL(location(signIn));
    expect(authorizeUrl.origin).toBe(publicOrigin.origin);
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(
      `https://${testDomain}/auth/callback`,
    );
    expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");

    const authorize = await server.inject({
      headers: {
        ...from,
        host: accountHost,
        ...(accountCookie === undefined ? {} : { cookie: accountCookie }),
      },
      method: "GET",
      url: `${authorizeUrl.pathname}${authorizeUrl.search}`,
    });
    const callbackUrl = new URL(location(authorize));
    expect(callbackUrl.origin).toBe(`https://${testDomain}`);
    return { authorize, callbackUrl };
  }

  async function runSignInFlow(
    accountCookie?: string,
    signInUrl = `${portalSignInPath}?silent=1`,
    /** The portal sign-in this browser already holds. */
    portalCookie?: string,
    /** What the router says of where this browser is. */
    from: Readonly<Record<string, string>> = {},
  ) {
    const signIn = await server.inject({
      headers: { ...from, ...portalHeaders() },
      method: "GET",
      url: signInUrl,
    });
    expect(signIn.statusCode).toBe(302);
    const flowCookie = cookiePair(signIn, flowCookieName(signIn));
    const { authorize, callbackUrl } = await authorizePortal(signIn, accountCookie, from);
    const callback = await server.inject({
      headers: {
        ...from,
        ...portalHeaders({
          cookie: portalCookie ? `${portalCookie}; ${flowCookie}` : flowCookie,
        }),
      },
      method: "GET",
      url: `${callbackUrl.pathname}${callbackUrl.search}`,
    });
    return { authorize, callback, signIn };
  }

  /** Opensteer's desktop app signing in through this browser's Account session. */
  async function signInNativeApp(cookie: string) {
    const verifier = `desktop-pkce-${crypto.randomUUID()}-${crypto.randomUUID()}`;
    const authorization = new URL("/api/auth/oauth2/authorize", publicOrigin);
    authorization.search = new URLSearchParams({
      client_id: opensteerDesktopClient.clientId,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "consent",
      redirect_uri: opensteerDesktopClient.accountCallback,
      resource: publicOrigin.origin,
      response_type: "code",
      scope: opensteerAccountOAuthScopes.join(" "),
      state: crypto.randomUUID(),
    }).toString();
    const consentPage = await server.inject({
      headers: { accept: "application/json", cookie, host: accountHost },
      method: "GET",
      url: authorization.pathname + authorization.search,
    });
    expect(consentPage.statusCode, consentPage.body).toBe(200);
    const page = new URL(String(consentPage.json<{ url?: unknown }>().url), publicOrigin);
    const consent = await server.inject({
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        cookie,
        host: accountHost,
        origin: publicOrigin.origin,
      },
      method: "POST",
      payload: new URLSearchParams({
        decision: "accept",
        oauth_query: page.search.slice(1),
      }).toString(),
      url: "/consent",
    });
    const code = appAnswer(consent).searchParams.get("code") ?? "";
    const token = await server.inject({
      headers: { "content-type": "application/x-www-form-urlencoded", host: accountHost },
      method: "POST",
      payload: new URLSearchParams({
        client_id: opensteerDesktopClient.clientId,
        code,
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: opensteerDesktopClient.accountCallback,
        resource: publicOrigin.origin,
      }).toString(),
      url: "/api/auth/oauth2/token",
    });
    expect(token.statusCode, token.body).toBe(200);
    const body = token.json<{ access_token: string; refresh_token: string }>();
    return { accessToken: body.access_token, refreshToken: body.refresh_token };
  }

  function renewNativeApp(refreshToken: string) {
    return server.inject({
      headers: { "content-type": "application/x-www-form-urlencoded", host: accountHost },
      method: "POST",
      payload: new URLSearchParams({
        client_id: opensteerDesktopClient.clientId,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        resource: publicOrigin.origin,
      }).toString(),
      url: "/api/auth/oauth2/token",
    });
  }

  function accountDirectory(accessToken: string) {
    return server.inject({
      headers: { authorization: `Bearer ${accessToken}`, host: accountHost },
      method: "GET",
      url: "/v1/account/deployments",
    });
  }

  /** A new Account session for this account, as signing in on the Account would make one. */
  async function accountSession(owner: ControlPlaneAccountId): Promise<string> {
    return (await (await auth.$context).internalAdapter.createSession(owner)).id;
  }

  async function otherAccount(): Promise<ControlPlaneAccountId> {
    const id = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    const now = new Date();
    await database
      .insertInto("users")
      .values({
        createdAt: now,
        displayName: "Other Account",
        email: "other-account@example.test",
        emailVerified: true,
        id,
        image: null,
        updatedAt: now,
      })
      .execute();
    return id;
  }

  /** The database, failing its `n`th statement from here on as a process that died there would. */
  function failingAt(n: number): typeof database {
    let seen = 0;
    return database.withPlugin({
      transformQuery: ({ node }) => {
        seen += 1;
        if (seen === n) throw new Error(`Statement ${n} failed`);
        return node;
      },
      transformResult: async ({ result }) => result,
    });
  }

  async function accountSessions(owner: ControlPlaneAccountId): Promise<string[]> {
    const rows = await database
      .selectFrom("authSessions")
      .select("id")
      .where("userId", "=", owner)
      .execute();
    return rows.map(({ id }) => id);
  }

  /** One of the account's computers, the tabs this browser opens on it, and which have ended. */
  async function openComputer() {
    const deploymentId = await registerDeployment("Sam’s Mac mini", "sams-mac-mini");
    const browserSessions = new PersonalRemoteAccountService({
      auth,
      database,
      issuer: publicOrigin,
      operationCipher: new PersonalAccountLinkOperationCipher(
        config.personalAccountLinkOperationKey,
      ),
    });
    return {
      ended: (grantIds: readonly string[]) =>
        browserSessions.endedBrowserSessions({ deploymentId }, grantIds),
      /** The Account session a tab stands on. */
      async holder(grantId: string): Promise<string | undefined> {
        const row = await database
          .selectFrom("accountHostBrowserGrants")
          .select("accountSessionId")
          .where("grantId", "=", grantId)
          .executeTakeFirst();
        return row?.accountSessionId;
      },
      async cloudState(grantId: string) {
        const { rows } = await sql<{ allowed: boolean; ending: boolean }>`
          select ${activeGrant} as allowed,
                 s.revoked_at is not null and s.end_due_at is not null as ending
            from cloud_browser_sign_ins s join cloud_computer_browsers b on s.browser=b.browser
            join cloud_computers c on c.id=b.computer_id where s.grant_id=${grantId}
        `.execute(database);
        return rows[0];
      },
      async openTab(accountSessionId: string, hosted = false): Promise<string> {
        const grantId = `ahs_${crypto.randomUUID()}`;
        if (hosted) {
          const id = crypto.randomUUID();
          await sql`insert into cloud_computers(id,account_id,generation,state,hostname,region,server_type,release,
            readiness_started_at,phase,deployment_id,boot_completed_at,stripe_checkout_id,
            stripe_customer_id,stripe_subscription_id,stripe_price_id,billing_currency,billing_status,created_at,updated_at)
          values (${id},${accountId},1,'active',${id},'us','test','{}',now(),'ready',${deploymentId},now(),
            ${id},${id},${id},'test','usd','active',now(),now())`.execute(database);
          await sql`insert into cloud_computer_browsers(browser,allocation,computer_id,deployment_id,state)
            values(${id},gen_random_uuid(),${id},${deploymentId},'open')`.execute(database);
          await sql`insert into cloud_browser_sign_ins(browser,who,grant_id,expires_at)
            values(${id},'person',${grantId},now()+interval '1 hour')`.execute(database);
        }
        await recordBrowserGrant(database, accountId, deploymentId, grantId, {
          kind: "portal",
          sessionId: accountSessionId,
          createdAt: new Date(),
        });
        return grantId;
      },
    };
  }

  async function portalSessionCookie(
    signedInAs: ControlPlaneAccountId = accountId,
  ): Promise<string> {
    const context = await auth.$context;
    const session = await context.internalAdapter.createSession(signedInAs);
    const created = await portalSessions.signIn({
      accountId: signedInAs,
      accountSessionId: session.id,
    });
    return `${portalSessionCookieName}=${encodeURIComponent(created.token)}`;
  }

  async function signedSessionCookie(ownerAccountId: ControlPlaneAccountId): Promise<string> {
    const context = await auth.$context;
    const session = await context.internalAdapter.createSession(ownerAccountId);
    const signature = createHmac("sha256", config.authSecret)
      .update(session.token)
      .digest("base64");
    return `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
  }

  async function registerDeployment(name: string, slug: string): Promise<DeploymentId> {
    const deploymentId = DeploymentIdSchema.parse(`dep_${crypto.randomUUID()}`);
    const hostInstanceId = HostInstanceIdSchema.parse(`hst_${crypto.randomUUID()}`);
    const hostKeys = generateKeyPairSync("ed25519");
    const hostSpki = hostKeys.publicKey.export({ format: "der", type: "spki" });
    const hostKeyFingerprint = HostKeyFingerprintSchema.parse(
      `sha256:${createHash("sha256").update(hostSpki).digest("base64url")}`,
    );
    const canonicalOrigin = `https://${slug}.${testDomain}`;
    const authority = {
      canonicalOrigin,
      deploymentId,
      hostInstanceId,
      hostKey: { algorithm: "Ed25519" as const },
      deploymentShape: {
        kind: "personal" as const,
      },
    };
    const authorityEnvelope = HostDiscoveryEnvelopeSchema.parse({
      document: authority,
      publicKey: { algorithm: "Ed25519", spki: hostSpki.toString("base64url") },
      signature: sign(null, hostDiscoverySigningBytes(authority), hostKeys.privateKey).toString(
        "base64url",
      ),
    });
    const now = new Date();
    await database
      .insertInto("deployments")
      .values({
        id: deploymentId,
        ownerAccountId: accountId,
        canonicalOrigin,
        name,
        activeHostInstanceId: hostInstanceId,
        hostKeyFingerprint,
        reachability: "canonical",
        lifecycle: "active",
        oidcClientId: null,
        authorityEnvelope,
        directoryGeneration: 1,
        accountLink: null,
        createdAt: now,
        updatedAt: now,
      })
      .executeTakeFirstOrThrow();
    await database
      .insertInto("deploymentConnect")
      .values({
        deploymentId,
        generation: 0,
        observedAt: null,
        origin: null,
        state: "disabled",
        updatedAt: now,
      })
      .executeTakeFirstOrThrow();
    return deploymentId;
  }
});

function portalHeaders(
  extra: { readonly cookie?: string; readonly origin?: string } = {},
): Record<string, string> {
  return {
    host: testDomain,
    ...(extra.cookie === undefined ? {} : { cookie: extra.cookie }),
    ...(extra.origin === undefined ? {} : { origin: extra.origin }),
  };
}

function setCookies(response: { readonly headers: Record<string, unknown> }): readonly string[] {
  const header = response.headers["set-cookie"];
  if (header === undefined) return [];
  return Array.isArray(header) ? header.map(String) : [String(header)];
}

function cookieFor(response: { readonly headers: Record<string, unknown> }, name: string): string {
  const cookie = setCookies(response).find((entry) => entry.startsWith(`${name}=`));
  expect(cookie, `expected a ${name} cookie`).toBeTruthy();
  return cookie ?? "";
}

function flowCookieName(signIn: { readonly headers: Record<string, unknown> }): string {
  return `${legacyFlowCookie}.${new URL(location(signIn)).searchParams.get("state")}`;
}

function cookiePair(response: { readonly headers: Record<string, unknown> }, name: string): string {
  return cookieFor(response, name).split(";", 1)[0] ?? "";
}

function sessionCookiePair(response: { readonly headers: Record<string, unknown> }): string {
  return cookiePair(response, portalSessionCookieName);
}

function location(response: { readonly headers: Record<string, unknown> }): string {
  return String(response.headers.location ?? "");
}
