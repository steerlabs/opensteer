import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import Fastify from "fastify";
import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import { homeCookiePolicy } from "../server/browser-cookies.js";
import {
  createId,
  HostInstanceIdSchema,
  opensteerDesktopHostOAuthCallback,
  opensteerDesktopOAuthClientId,
  opensteerHostNativeOAuthClients,
  opensteerMobileHostOAuthCallback,
  opensteerMobileOAuthClientId,
} from "@opensteer/core";
import { createDatabase, requirePersonalOwner } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { IdentityService } from "@opensteer/identity";
import { rpcSuccess, type HostApiHandlers } from "@opensteer/protocol";
import { sql } from "kysely";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersonalRemoteAccessService } from "../access/personal-remote-access-service.js";
import { HostAuthenticator } from "./auth.js";
import { createIdentityRpcHandlers, registerIdentityRoutes } from "./identity-routes.js";
import { traceQueries } from "../runtime/trace-queries.test-support.js";
import { registerHostApi } from "../server/host-api-registration.js";
import { injectRpcRequest } from "../server/test-host-api-request.js";

interface EquivalenceRow {
  readonly id: string;
  readonly family: string;
  readonly credential: string;
  readonly scenario: string;
  readonly status: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly sqlCount: number;
}

const httpsOrigin = "https://home.example.test";
const httpsRoute = "https://route-a.connect.example.test";
const httpsRouteB = "https://route-b.connect.example.test";
const httpOrigin = "http://127.0.0.1:4310";
const secretA = "equivalence-home-a-signing-secret-at-least-thirty-two-bytes-long";
const secretB = "equivalence-home-b-signing-secret-at-least-thirty-two-bytes-long";

const matrixOutPath = process.env.FIX2_MATRIX_OUT;

function cookieHeader(setCookies: string | string[] | undefined, cookieName: string): string {
  const list = Array.isArray(setCookies) ? setCookies : setCookies ? [setCookies] : [];
  const found = list.find((value) => value.startsWith(`${cookieName}=`));
  if (!found) throw new Error(`Missing Set-Cookie for ${cookieName}`);
  return found.split(";", 1)[0]!;
}

async function createHomeHarness(options: {
  readonly origin: string;
  readonly routeOrigin: string;
  readonly secret: string;
  readonly enableRemote?: boolean;
  /** `false`: the authenticator is given no Personal remote support at all. */
  readonly remoteSupport?: boolean;
  readonly browserPolicy?: boolean;
  readonly accountGrantHolds?: () => Promise<boolean>;
}) {
  const cloned = await cloneTestDatabase("host");
  const database = createDatabase({
    applicationName: "fix2-equivalence",
    connectionString: cloned.url,
    maxConnections: 4,
  });
  const originUrl = new URL(options.origin);
  const https = originUrl.protocol === "https:";
  const identity = new IdentityService(database, {
    deployment: { kind: "personal", name: null },
    exposure: https ? "networked" : "loopback",
    ...(https
      ? {
          localPasswordEnabled: true,
          nativeOAuth: { clients: opensteerHostNativeOAuthClients },
          oidcProviders: [],
          signupPolicy: "open" as const,
        }
      : {
          localMachineOwner: {
            displayName: "Local Owner",
            email: "owner@example.test",
          },
          localPasswordEnabled: true,
          nativeOAuth: { clients: opensteerHostNativeOAuthClients },
          oidcProviders: [],
          signupPolicy: "open" as const,
        }),
    publicOrigin: originUrl,
    secret: options.secret,
    ...(options.accountGrantHolds ? { accountGrantHolds: options.accountGrantHolds } : {}),
  });
  await identity.initialize();

  const keys = generateKeyPairSync("ed25519");
  const authority = {
    canonicalOrigin: options.origin,
    deploymentId: createId("deployment"),
    deploymentShape: { kind: "personal" as const },
    hostInstanceId: HostInstanceIdSchema.parse(`hst_${crypto.randomUUID()}`),
    hostKey: { algorithm: "Ed25519" as const },
  };
  const personalRemote = new PersonalRemoteAccessService({
    authority,
    database,
    identity,
    keys,
    managed: https,
  });

  let routeActive = options.enableRemote !== false;
  let activeRouteOrigin: string | null = routeActive ? options.routeOrigin : null;
  if (routeActive) {
    await database
      .updateTable("personalRemoteAccess")
      .set({
        generation: 1,
        mode: "connect",
        routeOrigin: options.routeOrigin,
        updatedAt: new Date(),
      })
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();
  }

  const authenticator = new HostAuthenticator({
    homeOrigins: () => (activeRouteOrigin ? [options.origin, activeRouteOrigin] : [options.origin]),
    identity,
    personalRemote: options.remoteSupport === false ? undefined : personalRemote,
    publicUrl: originUrl,
  });

  let midHandlerHook: (() => Promise<void>) | undefined;
  const app = options.browserPolicy
    ? withBrowserCookies(
        Fastify(),
        homeCookiePolicy({
          discovery: { document: { canonicalOrigin: options.origin } },
          homeOrigins: () =>
            activeRouteOrigin ? [options.origin, activeRouteOrigin] : [options.origin],
          appRealOrigins: false,
        }),
      )
    : Fastify();
  registerIdentityRoutes(app, authenticator, {
    assertOwner: (id) => requirePersonalOwner(database, id),
  });
  const handlers = {
    ...createIdentityRpcHandlers(authenticator),
    "browser.hosted.open": (async () => {
      await midHandlerHook?.();
      return rpcSuccess({ url: "https://browser.example.test/unused-ticket" });
    }) satisfies HostApiHandlers["browser.hosted.open"],
    "sessions.list": (async (_input, context) => {
      if (midHandlerHook) {
        const hook = midHandlerHook;
        midHandlerHook = undefined;
        await hook();
      }
      return rpcSuccess({
        sessions: [
          {
            absoluteExpiresAt: context.session!.absoluteExpiresAt,
            createdAt: context.session!.createdAt,
            current: true,
            deviceId: null,
            deviceLabel: "Probe",
            expiresAt: context.session!.expiresAt,
            form: null,
            id: context.session!.id,
            lastSeenAt: context.session!.createdAt,
          },
        ],
      });
    }) satisfies HostApiHandlers["sessions.list"],
  } as unknown as HostApiHandlers;

  registerHostApi(app, authenticator, handlers, {
    guardResponse: () => ({ current: () => true, release: () => undefined }),
    // As apps/host/src/server.ts does.
    revalidateResponse: (context, authenticated) =>
      authenticator.revalidateSession(context.headers, authenticated),
  });

  // Sign up the owner so both canonical, remote, and native OAuth credentials can be issued.
  const credentials = { email: "owner@example.test", password: "correct horse battery staple" };
  const signup = await injectRpcRequest(app, "auth.password.signUp", credentials, {
    origin: options.origin,
  });
  expect(signup.statusCode, signup.body).toBe(200);
  const canonicalCookieName = https ? "__Host-opensteer.session" : "opensteer.session";
  const canonicalCookie = cookieHeader(signup.headers["set-cookie"], canonicalCookieName);
  const ownerSession = signup.json<{ data: { session: { id: string; user: { id: string } } } }>()
    .data.session;

  /** A session as the Home stores one, signed as Better Auth signs it. */
  const issueSession = async (
    facts: {
      readonly absoluteExpiresAt?: Date;
      readonly expiresAt?: Date;
      readonly id?: string;
      readonly lastSeenAt?: Date;
      readonly userId?: string;
    } = {},
  ) => {
    const now = new Date();
    // Before `now`, so that a renewal is seen to move it.
    const made = new Date(now.getTime() - 60_000);
    const sessionId = createId("authSession");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000);
    const absoluteExpiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1_000);
    await database
      .insertInto("authSessions")
      .values({
        absoluteExpiresAt,
        createdAt: made,
        deviceLabel: "Remote Probe",
        expiresAt,
        id: sessionId,
        ipAddress: null,
        lastSeenAt: now,
        token,
        updatedAt: made,
        userAgent: "Probe/1.0",
        userId: ownerSession.user.id,
        ...facts,
      } as never)
      .executeTakeFirstOrThrow();
    const credential = `${token}.${createHmac("sha256", options.secret).update(token).digest("base64")}`;
    return { credential, sessionId: facts.id ?? sessionId, token };
  };

  const issueRemote = async (
    delivery: "cookie" | "header",
    generation = 1,
    routeOrigin = options.routeOrigin,
    accountGrantId: string | null = null,
    facts: Parameters<typeof issueSession>[0] = {},
  ) => {
    const now = new Date();
    const { credential, sessionId, token } = await issueSession(facts);
    await database
      .insertInto("personalRemoteSessions")
      .values({
        authSessionId: sessionId as never,
        createdAt: now,
        delivery,
        routeGeneration: generation,
        routeKind: "connect",
        routeOrigin,
        ...(accountGrantId ? { accountGrantId, accountGrantConfirmedAt: now } : {}),
      })
      .executeTakeFirstOrThrow();
    return {
      cookie: `__Host-opensteer.session=${encodeURIComponent(credential)}`,
      credential,
      sessionId,
      token,
    };
  };

  const issueNativeOAuth = async (clientId: string, callbackUri: string) => {
    const verifier = `${clientId}-equivalence-verifier-with-more-than-forty-three-chars-0123`;
    const authorize = new URL("/v1/auth/native/oauth2/authorize", options.origin);
    authorize.searchParams.set("client_id", clientId);
    authorize.searchParams.set(
      "code_challenge",
      createHash("sha256").update(verifier).digest("base64url"),
    );
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("redirect_uri", callbackUri);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("scope", "openid profile email offline_access host:access");
    authorize.searchParams.set("state", createId("authSession"));
    const prompt = await app.inject({
      headers: { accept: "application/json" },
      method: "GET",
      url: `${authorize.pathname}${authorize.search}`,
    });
    expect(prompt.statusCode, prompt.body).toBe(200);
    const signIn = await injectRpcRequest(
      app,
      "auth.password.signIn",
      {
        ...credentials,
        oauthQuery: new URL(prompt.json<{ url: string }>().url, options.origin).search.slice(1),
      },
      { origin: options.origin },
    );
    expect(signIn.statusCode, signIn.body).toBe(200);
    const redirectUrl = signIn.json<{ data: { redirectUrl: string } }>().data.redirectUrl;
    const consent = await injectRpcRequest(
      app,
      "auth.native.complete",
      { accept: true, oauthQuery: new URL(redirectUrl).search.slice(1) },
      {
        cookie: cookieHeader(signIn.headers["set-cookie"], canonicalCookieName),
        origin: options.origin,
      },
    );
    expect(consent.statusCode, consent.body).toBe(200);
    const callback = new URL(consent.json<{ data: { url: string } }>().data.url);
    const tokenRes = await app.inject({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
      payload: new URLSearchParams({
        client_id: clientId,
        code: callback.searchParams.get("code") ?? "",
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: callbackUri,
        resource: options.origin,
      }).toString(),
      url: "/v1/auth/native/oauth2/token",
    });
    expect(tokenRes.statusCode, tokenRes.body).toBe(200);
    const payload = tokenRes.json<{ access_token: string }>();
    const claims = await identity.authenticateNativeAccessToken(payload.access_token);
    return {
      accessToken: payload.access_token,
      clientId,
      sessionId: claims.sessionId,
    };
  };

  return {
    app,
    authenticator,
    canonicalCookie,
    canonicalCookieName,
    close: async () => {
      try {
        await app.close();
      } finally {
        try {
          await database.destroy();
        } finally {
          await cloned.drop();
        }
      }
    },
    credentials,
    database,
    identity,
    issueNativeOAuth,
    issueRemote,
    issueSession,
    ownerId: ownerSession.user.id,
    ownerSessionId: ownerSession.id,
    setActiveRouteOrigin: (next: string | null) => {
      activeRouteOrigin = next;
      routeActive = next !== null;
    },
    setMidHandlerHook: (hook: () => Promise<void>) => {
      midHandlerHook = hook;
    },
  };
}

describe("session authentication and post-handler revalidation equivalence matrix", () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (closers.length) await closers.pop()!();
  });

  it.each([false, true])(
    "withholds a pending browser address on sign-out (watch=%s)",
    async (watch) => {
      let holds = true;
      const home = await createHomeHarness({
        origin: httpsOrigin,
        routeOrigin: httpsRoute,
        secret: secretA,
        browserPolicy: true,
        accountGrantHolds: async () => holds,
      });
      closers.push(() => home.close());
      const browser = await home.issueRemote("cookie", 1, httpsRoute, "website-grant");
      const input = watch
        ? { browserId: "cloud", watch: true as const, tabId: "hbt:cloud:one" }
        : { browserId: "cloud", watch: false as const };
      const open = () =>
        injectRpcRequest(home.app, "browser.hosted.open", input, {
          host: new URL(httpsRoute).host,
          cookie: browser.cookie,
          origin: httpsRoute,
        });
      expect((await open()).statusCode).toBe(200);
      const held = vi.fn(async () => {
        holds = false;
      });
      home.setMidHandlerHook(held);
      const reply = await open();
      expect(held).toHaveBeenCalledOnce();
      expect(reply.statusCode, reply.body).toBe(401);
      expect(reply.body).not.toContain("unused-ticket");
    },
  );
  it("produces identical outcomes across every auth family, cookie name, revocation, expiry, slow handler, and multi-Home case", async () => {
    const rows: EquivalenceRow[] = [];
    let tracing: string[] | undefined;
    const spy = traceQueries((statement) => tracing?.push(statement));

    const runCase = async (
      home: Awaited<ReturnType<typeof createHomeHarness>>,
      spec: {
        readonly id: string;
        readonly family: string;
        readonly credential: string;
        readonly scenario: string;
        readonly headers: Record<string, string>;
        readonly expectedStatus: number;
        readonly expectedCode?: string;
        readonly expectedMessage?: string;
        readonly midHandler?: () => Promise<void>;
      },
    ) => {
      if (spec.midHandler) {
        home.setMidHandlerHook(async () => {
          // Pause query counting during the test's own mid-handler mutation so sqlCount reflects auth only.
          const saved = tracing;
          tracing = undefined;
          try {
            await spec.midHandler!();
          } finally {
            tracing = saved;
          }
        });
      }
      const queries: string[] = [];
      tracing = queries;
      const response = await injectRpcRequest(home.app, "sessions.list", {}, spec.headers);
      tracing = undefined;
      const body = response.json<{ ok: boolean; error?: { code?: string; message?: string } }>();
      const row: EquivalenceRow = {
        id: spec.id,
        family: spec.family,
        credential: spec.credential,
        scenario: spec.scenario,
        status: response.statusCode,
        errorCode: body.ok ? null : (body.error?.code ?? null),
        errorMessage: body.ok ? null : (body.error?.message ?? null),
        sqlCount: queries.length,
      };
      rows.push(row);
      expect(row.status, `${spec.id}: ${response.body}`).toBe(spec.expectedStatus);
      if (spec.expectedCode) expect(row.errorCode, spec.id).toBe(spec.expectedCode);
      if (spec.expectedMessage) expect(row.errorMessage, spec.id).toBe(spec.expectedMessage);
      return row;
    };

    try {
      const httpsHome = await createHomeHarness({
        origin: httpsOrigin,
        routeOrigin: httpsRoute,
        secret: secretA,
      });
      closers.push(() => httpsHome.close());

      const httpHome = await createHomeHarness({
        origin: httpOrigin,
        routeOrigin: httpsRoute,
        secret: secretA,
      });
      closers.push(() => httpHome.close());

      const remoteCookie = await httpsHome.issueRemote("cookie");
      const remoteHeader = await httpsHome.issueRemote("header");
      const httpRemoteCookie = await httpHome.issueRemote("cookie");
      const desktopOAuth = await httpsHome.issueNativeOAuth(
        opensteerDesktopOAuthClientId,
        opensteerDesktopHostOAuthCallback,
      );
      const mobileOAuth = await httpsHome.issueNativeOAuth(
        opensteerMobileOAuthClientId,
        opensteerMobileHostOAuthCallback,
      );

      // 1. Valid baseline across all credential families & both cookie names.
      const httpsValid = await runCase(httpsHome, {
        id: "valid-https-canonical-cookie",
        family: "valid",
        credential: "__Host-opensteer.session (canonical)",
        scenario: "HTTPS canonical cookie read + post-handler revalidation",
        headers: { cookie: httpsHome.canonicalCookie, "sec-fetch-site": "same-origin" },
        expectedStatus: 200,
      });
      const httpValid = await runCase(httpHome, {
        id: "valid-http-canonical-cookie",
        family: "valid",
        credential: "opensteer.session (canonical)",
        scenario: "HTTP loopback canonical cookie read + post-handler revalidation",
        headers: { cookie: httpHome.canonicalCookie, host: "127.0.0.1:4310" },
        expectedStatus: 200,
      });
      const remoteCookieValid = await runCase(httpsHome, {
        id: "valid-remote-cookie-https",
        family: "valid",
        credential: "__Host-opensteer.session (remote cookie)",
        scenario: "HTTPS Personal remote cookie read + post-handler revalidation",
        headers: {
          cookie: remoteCookie.cookie,
          origin: httpsRoute,
          "sec-fetch-site": "same-origin",
        },
        expectedStatus: 200,
      });
      const remoteHeaderValid = await runCase(httpsHome, {
        id: "valid-remote-header",
        family: "valid",
        credential: "PersonalRemote header",
        scenario: "Personal remote header read + post-handler revalidation",
        headers: { authorization: `PersonalRemote ${remoteHeader.credential}` },
        expectedStatus: 200,
      });
      const desktopValid = await runCase(httpsHome, {
        id: "valid-native-oauth-desktop",
        family: "valid",
        credential: "Desktop OAuth Bearer JWT",
        scenario: "Desktop native OAuth read + post-handler revalidation",
        headers: { authorization: `Bearer ${desktopOAuth.accessToken}` },
        expectedStatus: 200,
      });
      const mobileValid = await runCase(httpsHome, {
        id: "valid-native-oauth-mobile",
        family: "valid",
        credential: "Mobile OAuth Bearer JWT",
        scenario: "Mobile native OAuth read + post-handler revalidation",
        headers: { authorization: `Bearer ${mobileOAuth.accessToken}` },
        expectedStatus: 200,
      });

      // Each admission and its revalidation after the handler, in statements.
      expect(httpsValid.sqlCount).toBe(2);
      expect(httpValid.sqlCount).toBe(2);
      expect(remoteCookieValid.sqlCount).toBe(2);
      expect(remoteHeaderValid.sqlCount).toBe(2);
      expect(desktopValid.sqlCount).toBe(3);
      expect(mobileValid.sqlCount).toBe(3);

      // 2. Both cookie names & cross-surface / cross-delivery fences.
      await runCase(httpHome, {
        id: "cookie-name-host-prefix-with-canonical-on-http",
        family: "cookie-names",
        credential: "__Host-opensteer.session on HTTP Home",
        scenario: "Canonical token presented under __Host- name on HTTP loopback Home",
        headers: {
          cookie: `__Host-opensteer.session=${httpHome.canonicalCookie.slice("opensteer.session=".length)}`,
          host: "127.0.0.1:4310",
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await runCase(httpHome, {
        id: "cookie-name-local-with-remote-token-on-http",
        family: "cookie-names",
        credential: "opensteer.session with remote token",
        scenario: "Remote token presented under opensteer.session on HTTP loopback Home",
        headers: {
          cookie: `opensteer.session=${encodeURIComponent(httpRemoteCookie.credential)}`,
          host: "127.0.0.1:4310",
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await runCase(httpsHome, {
        id: "cookie-name-https-remote-at-canonical-origin",
        family: "cookie-names",
        credential: "__Host-opensteer.session (remote cookie)",
        scenario: "Remote cookie presented with canonical Origin on HTTPS Home",
        headers: { cookie: remoteCookie.cookie, origin: httpsOrigin },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await runCase(httpsHome, {
        id: "cookie-name-https-canonical-at-route-origin",
        family: "cookie-names",
        credential: "__Host-opensteer.session (canonical)",
        scenario: "Canonical cookie presented with remote route Origin on HTTPS Home",
        headers: { cookie: httpsHome.canonicalCookie, origin: httpsRoute },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await runCase(httpsHome, {
        id: "delivery-fence-header-cred-in-cookie",
        family: "remote-sessions",
        credential: "Header remote credential in cookie",
        scenario: "Header-delivery remote credential sent in __Host-opensteer.session cookie",
        headers: {
          cookie: `__Host-opensteer.session=${encodeURIComponent(remoteHeader.credential)}`,
          origin: httpsRoute,
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await runCase(httpsHome, {
        id: "delivery-fence-cookie-cred-in-header",
        family: "remote-sessions",
        credential: "Cookie remote credential in PersonalRemote header",
        scenario: "Cookie-delivery remote credential sent in Authorization: PersonalRemote",
        headers: { authorization: `PersonalRemote ${remoteCookie.credential}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Personal remote session credential is invalid",
      });

      // 3. Revoked sessions across all families.
      const toRevokeCookie = await injectRpcRequest(
        httpsHome.app,
        "auth.password.signIn",
        httpsHome.credentials,
        { origin: httpsOrigin },
      );
      const revokedCookie = cookieHeader(
        toRevokeCookie.headers["set-cookie"],
        httpsHome.canonicalCookieName,
      );
      const revokedCookieId = toRevokeCookie.json<{ data: { session: { id: string } } }>().data
        .session.id;
      await httpsHome.database
        .deleteFrom("authSessions")
        .where("id", "=", revokedCookieId as never)
        .execute();
      await runCase(httpsHome, {
        id: "revoked-https-cookie",
        family: "revoked",
        credential: "__Host-opensteer.session (canonical)",
        scenario: "Revoked canonical HTTPS cookie",
        headers: { cookie: revokedCookie, "sec-fetch-site": "same-origin" },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });

      const revokedRemoteCookie = await httpsHome.issueRemote("cookie");
      await httpsHome.database
        .deleteFrom("authSessions")
        .where("id", "=", revokedRemoteCookie.sessionId as never)
        .execute();
      await runCase(httpsHome, {
        id: "revoked-remote-cookie",
        family: "revoked",
        credential: "__Host-opensteer.session (remote cookie)",
        scenario: "Revoked Personal remote cookie",
        headers: { cookie: revokedRemoteCookie.cookie, origin: httpsRoute },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });

      const revokedRemoteHeader = await httpsHome.issueRemote("header");
      await httpsHome.database
        .deleteFrom("authSessions")
        .where("id", "=", revokedRemoteHeader.sessionId as never)
        .execute();
      await runCase(httpsHome, {
        id: "revoked-remote-header",
        family: "revoked",
        credential: "PersonalRemote header",
        scenario: "Revoked Personal remote header credential",
        headers: { authorization: `PersonalRemote ${revokedRemoteHeader.credential}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Personal remote session credential is invalid",
      });

      const revokedDesktop = await httpsHome.issueNativeOAuth(
        opensteerDesktopOAuthClientId,
        opensteerDesktopHostOAuthCallback,
      );
      await httpsHome.database
        .deleteFrom("authSessions")
        .where("id", "=", revokedDesktop.sessionId as never)
        .execute();
      await runCase(httpsHome, {
        id: "revoked-native-desktop",
        family: "revoked",
        credential: "Desktop OAuth Bearer JWT",
        scenario: "Desktop OAuth session deleted",
        headers: { authorization: `Bearer ${revokedDesktop.accessToken}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Native access token is invalid",
      });

      const revokedMobile = await httpsHome.issueNativeOAuth(
        opensteerMobileOAuthClientId,
        opensteerMobileHostOAuthCallback,
      );
      await httpsHome.database
        .deleteFrom("authSessions")
        .where("id", "=", revokedMobile.sessionId as never)
        .execute();
      await runCase(httpsHome, {
        id: "revoked-native-mobile",
        family: "revoked",
        credential: "Mobile OAuth Bearer JWT",
        scenario: "Mobile OAuth session deleted",
        headers: { authorization: `Bearer ${revokedMobile.accessToken}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Native access token is invalid",
      });

      // 4. Expired sessions (idle, absolute, remote header, native JWT exp).
      const idleExpSignIn = await injectRpcRequest(
        httpsHome.app,
        "auth.password.signIn",
        httpsHome.credentials,
        { origin: httpsOrigin },
      );
      const idleExpCookie = cookieHeader(
        idleExpSignIn.headers["set-cookie"],
        httpsHome.canonicalCookieName,
      );
      const idleExpId = idleExpSignIn.json<{ data: { session: { id: string } } }>().data.session.id;
      await httpsHome.database
        .updateTable("authSessions")
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where("id", "=", idleExpId as never)
        .execute();
      await runCase(httpsHome, {
        id: "expired-idle-https-cookie",
        family: "expired",
        credential: "__Host-opensteer.session (canonical)",
        scenario: "Idle-expired canonical HTTPS cookie (expiresAt <= now)",
        headers: { cookie: idleExpCookie, "sec-fetch-site": "same-origin" },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });

      const absExpSignIn = await injectRpcRequest(
        httpsHome.app,
        "auth.password.signIn",
        httpsHome.credentials,
        { origin: httpsOrigin },
      );
      const absExpCookie = cookieHeader(
        absExpSignIn.headers["set-cookie"],
        httpsHome.canonicalCookieName,
      );
      const absExpId = absExpSignIn.json<{ data: { session: { id: string } } }>().data.session.id;
      await httpsHome.database
        .updateTable("authSessions")
        .set({ absoluteExpiresAt: new Date(Date.now() - 60_000) })
        .where("id", "=", absExpId as never)
        .execute();
      await runCase(httpsHome, {
        id: "expired-absolute-https-cookie",
        family: "expired",
        credential: "__Host-opensteer.session (canonical)",
        scenario: "Absolute-expired canonical HTTPS cookie (absoluteExpiresAt <= now)",
        headers: { cookie: absExpCookie, "sec-fetch-site": "same-origin" },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });

      const expRemoteHeader = await httpsHome.issueRemote("header");
      await httpsHome.database
        .updateTable("authSessions")
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where("id", "=", expRemoteHeader.sessionId as never)
        .execute();
      await runCase(httpsHome, {
        id: "expired-remote-header",
        family: "expired",
        credential: "PersonalRemote header",
        scenario: "Idle-expired Personal remote header credential",
        headers: { authorization: `PersonalRemote ${expRemoteHeader.credential}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Personal remote session credential is invalid",
      });

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(Date.now() + 15 * 60_000));
      await runCase(httpsHome, {
        id: "expired-jwt-native-desktop",
        family: "expired",
        credential: "Desktop OAuth Bearer JWT",
        scenario: "Desktop JWT past 10m exp while auth_sessions row still unexpired",
        headers: { authorization: `Bearer ${desktopOAuth.accessToken}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Native access token is invalid",
      });
      vi.useRealTimers();

      // 5. Replaced session: new sign-in replaces/revokes old session; old fails, replacement works.
      const oldSignIn = await injectRpcRequest(
        httpsHome.app,
        "auth.password.signIn",
        httpsHome.credentials,
        { origin: httpsOrigin },
      );
      const oldCookie = cookieHeader(
        oldSignIn.headers["set-cookie"],
        httpsHome.canonicalCookieName,
      );
      const oldSessionId = oldSignIn.json<{ data: { session: { id: string } } }>().data.session.id;
      const replacementSignIn = await injectRpcRequest(
        httpsHome.app,
        "auth.password.signIn",
        httpsHome.credentials,
        { origin: httpsOrigin },
      );
      const replacementCookie = cookieHeader(
        replacementSignIn.headers["set-cookie"],
        httpsHome.canonicalCookieName,
      );
      await httpsHome.database
        .deleteFrom("authSessions")
        .where("id", "=", oldSessionId as never)
        .execute();
      await runCase(httpsHome, {
        id: "replaced-session-old-refused",
        family: "replaced",
        credential: "__Host-opensteer.session (old)",
        scenario: "Replaced session cookie after re-sign-in + old revocation",
        headers: { cookie: oldCookie, "sec-fetch-site": "same-origin" },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await runCase(httpsHome, {
        id: "replaced-session-new-accepted",
        family: "replaced",
        credential: "__Host-opensteer.session (replacement)",
        scenario: "Replacement session cookie accepted",
        headers: { cookie: replacementCookie, "sec-fetch-site": "same-origin" },
        expectedStatus: 200,
      });

      // 6. Remote session route fence failures (route off, rotated generation, origin changed).
      const routeOffCookie = await httpsHome.issueRemote("cookie");
      await httpsHome.database
        .updateTable("personalRemoteAccess")
        .set({ mode: "off", routeOrigin: null, updatedAt: new Date() })
        .where("singletonKey", "=", "personal")
        .execute();
      await runCase(httpsHome, {
        id: "remote-route-off",
        family: "remote-sessions",
        credential: "__Host-opensteer.session (remote cookie)",
        scenario: "Remote cookie rejected when personal_remote_access.mode = 'off'",
        headers: { cookie: routeOffCookie.cookie, "sec-fetch-site": "same-origin" },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      // Restore route at generation 2 (old generation 1 sessions must fail).
      await httpsHome.database
        .updateTable("personalRemoteAccess")
        .set({ generation: 2, mode: "connect", routeOrigin: httpsRoute, updatedAt: new Date() })
        .where("singletonKey", "=", "personal")
        .execute();
      await runCase(httpsHome, {
        id: "remote-route-rotated-cookie",
        family: "remote-sessions",
        credential: "__Host-opensteer.session (remote cookie gen 1)",
        scenario: "Remote cookie from generation 1 rejected after rotation to generation 2",
        headers: { cookie: remoteCookie.cookie, origin: httpsRoute },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await runCase(httpsHome, {
        id: "remote-route-rotated-header",
        family: "remote-sessions",
        credential: "PersonalRemote header (gen 1)",
        scenario: "Remote header from generation 1 rejected after rotation to generation 2",
        headers: { authorization: `PersonalRemote ${remoteHeader.credential}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Personal remote session credential is invalid",
      });
      const originChangedHeader = await httpsHome.issueRemote("header", 2, httpsRoute);
      await httpsHome.database
        .updateTable("personalRemoteAccess")
        .set({ routeOrigin: "https://moved.connect.example.test", updatedAt: new Date() })
        .where("singletonKey", "=", "personal")
        .execute();
      await runCase(httpsHome, {
        id: "remote-route-origin-changed",
        family: "remote-sessions",
        credential: "PersonalRemote header (old origin)",
        scenario: "Remote header rejected when routeOrigin changed",
        headers: { authorization: `PersonalRemote ${originChangedHeader.credential}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Personal remote session credential is invalid",
      });
      // Restore route at generation 2 + httpsRoute for slow-handler tests.
      await httpsHome.database
        .updateTable("personalRemoteAccess")
        .set({ generation: 2, mode: "connect", routeOrigin: httpsRoute, updatedAt: new Date() })
        .where("singletonKey", "=", "personal")
        .execute();

      // 7. Session revoked / expired / route rotated / OAuth client disabled / notBefore / JWT exp DURING slow handler.
      const slowHttpsSignIn = await injectRpcRequest(
        httpsHome.app,
        "auth.password.signIn",
        httpsHome.credentials,
        { origin: httpsOrigin },
      );
      const slowHttpsCookie = cookieHeader(
        slowHttpsSignIn.headers["set-cookie"],
        httpsHome.canonicalCookieName,
      );
      const slowHttpsId = slowHttpsSignIn.json<{ data: { session: { id: string } } }>().data.session
        .id;
      await runCase(httpsHome, {
        id: "slow-handler-revoked-https-cookie",
        family: "slow-handler",
        credential: "__Host-opensteer.session (canonical)",
        scenario: "Canonical HTTPS session deleted during slow handler",
        headers: { cookie: slowHttpsCookie, "sec-fetch-site": "same-origin" },
        midHandler: async () => {
          await httpsHome.database
            .deleteFrom("authSessions")
            .where("id", "=", slowHttpsId as never)
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });

      const slowHttpSignIn = await injectRpcRequest(
        httpHome.app,
        "auth.password.signIn",
        httpHome.credentials,
        { origin: httpOrigin },
      );
      const slowHttpCookie = cookieHeader(
        slowHttpSignIn.headers["set-cookie"],
        httpHome.canonicalCookieName,
      );
      const slowHttpId = slowHttpSignIn.json<{ data: { session: { id: string } } }>().data.session
        .id;
      await runCase(httpHome, {
        id: "slow-handler-revoked-http-cookie",
        family: "slow-handler",
        credential: "opensteer.session (canonical)",
        scenario: "Canonical HTTP loopback session deleted during slow handler",
        headers: { cookie: slowHttpCookie, host: "127.0.0.1:4310" },
        midHandler: async () => {
          await httpHome.database
            .deleteFrom("authSessions")
            .where("id", "=", slowHttpId as never)
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });

      const slowExpSignIn = await injectRpcRequest(
        httpsHome.app,
        "auth.password.signIn",
        httpsHome.credentials,
        { origin: httpsOrigin },
      );
      const slowExpCookie = cookieHeader(
        slowExpSignIn.headers["set-cookie"],
        httpsHome.canonicalCookieName,
      );
      const slowExpId = slowExpSignIn.json<{ data: { session: { id: string } } }>().data.session.id;
      await runCase(httpsHome, {
        id: "slow-handler-expired-https-cookie",
        family: "slow-handler",
        credential: "__Host-opensteer.session (canonical)",
        scenario: "Canonical HTTPS session expires during slow handler",
        headers: { cookie: slowExpCookie, "sec-fetch-site": "same-origin" },
        midHandler: async () => {
          await httpsHome.database
            .updateTable("authSessions")
            .set({ expiresAt: new Date(Date.now() - 1_000) })
            .where("id", "=", slowExpId as never)
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });

      const slowRemoteCookie = await httpsHome.issueRemote("cookie", 2, httpsRoute);
      await runCase(httpsHome, {
        id: "slow-handler-remote-cookie-route-rotated",
        family: "slow-handler",
        credential: "__Host-opensteer.session (remote cookie)",
        scenario: "Remote route rotated during slow handler",
        headers: { cookie: slowRemoteCookie.cookie, origin: httpsRoute },
        midHandler: async () => {
          await httpsHome.database
            .updateTable("personalRemoteAccess")
            .set({ generation: 3, updatedAt: new Date() })
            .where("singletonKey", "=", "personal")
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });

      const slowRemoteHeader = await httpsHome.issueRemote("header", 3, httpsRoute);
      await runCase(httpsHome, {
        id: "slow-handler-remote-header-revoked",
        family: "slow-handler",
        credential: "PersonalRemote header",
        scenario: "Remote header session revoked during slow handler",
        headers: { authorization: `PersonalRemote ${slowRemoteHeader.credential}` },
        midHandler: async () => {
          await httpsHome.database
            .deleteFrom("authSessions")
            .where("id", "=", slowRemoteHeader.sessionId as never)
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Personal remote session credential is invalid",
      });

      const slowDesktopOAuth = await httpsHome.issueNativeOAuth(
        opensteerDesktopOAuthClientId,
        opensteerDesktopHostOAuthCallback,
      );
      await runCase(httpsHome, {
        id: "slow-handler-native-desktop-session-revoked",
        family: "slow-handler",
        credential: "Desktop OAuth Bearer JWT",
        scenario: "Desktop OAuth session deleted during slow handler",
        headers: { authorization: `Bearer ${slowDesktopOAuth.accessToken}` },
        midHandler: async () => {
          await httpsHome.database
            .deleteFrom("authSessions")
            .where("id", "=", slowDesktopOAuth.sessionId as never)
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Native access token is invalid",
      });

      const slowDesktopClientDisabled = await httpsHome.issueNativeOAuth(
        opensteerDesktopOAuthClientId,
        opensteerDesktopHostOAuthCallback,
      );
      await runCase(httpsHome, {
        id: "slow-handler-native-desktop-client-disabled",
        family: "slow-handler",
        credential: "Desktop OAuth Bearer JWT",
        scenario: "Desktop OAuth client disabled during slow handler (session still live)",
        headers: { authorization: `Bearer ${slowDesktopClientDisabled.accessToken}` },
        midHandler: async () => {
          await httpsHome.database
            .updateTable("hostOAuthClients")
            .set({ disabled: true, updatedAt: new Date() })
            .where("clientId", "=", opensteerDesktopOAuthClientId)
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Native access token is invalid",
      });
      await httpsHome.database
        .updateTable("hostOAuthClients")
        .set({ disabled: false, updatedAt: new Date() })
        .where("clientId", "=", opensteerDesktopOAuthClientId)
        .execute();

      const slowMobileNotBefore = await httpsHome.issueNativeOAuth(
        opensteerMobileOAuthClientId,
        opensteerMobileHostOAuthCallback,
      );
      await runCase(httpsHome, {
        id: "slow-handler-native-mobile-not-before",
        family: "slow-handler",
        credential: "Mobile OAuth Bearer JWT",
        scenario:
          "Mobile OAuth credentialsNotBefore bumped during slow handler (session still live)",
        headers: { authorization: `Bearer ${slowMobileNotBefore.accessToken}` },
        midHandler: async () => {
          await httpsHome.database
            .updateTable("hostOAuthClients")
            .set({
              metadata: {
                application: "mobile",
                credentialsNotBefore: new Date(Date.now() + 5_000).toISOString(),
              } as never,
              updatedAt: new Date(),
            })
            .where("clientId", "=", opensteerMobileOAuthClientId)
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Native access token is revoked",
      });
      await httpsHome.database
        .updateTable("hostOAuthClients")
        .set({
          metadata: { application: "mobile" } as never,
          updatedAt: new Date(),
        })
        .where("clientId", "=", opensteerMobileOAuthClientId)
        .execute();

      const slowMobileJwtExp = await httpsHome.issueNativeOAuth(
        opensteerMobileOAuthClientId,
        opensteerMobileHostOAuthCallback,
      );
      vi.useFakeTimers({ toFake: ["Date"] });
      await runCase(httpsHome, {
        id: "slow-handler-native-mobile-jwt-expired",
        family: "slow-handler",
        credential: "Mobile OAuth Bearer JWT",
        scenario: "Mobile JWT exp passes during slow handler (auth_sessions row still live)",
        headers: { authorization: `Bearer ${slowMobileJwtExp.accessToken}` },
        midHandler: async () => {
          vi.setSystemTime(new Date(Date.now() + 15 * 60_000));
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Native access token is invalid",
      });
      vi.useRealTimers();

      const slowDisabledUserSignIn = await injectRpcRequest(
        httpsHome.app,
        "auth.password.signIn",
        httpsHome.credentials,
        { origin: httpsOrigin },
      );
      const slowDisabledUserCookie = cookieHeader(
        slowDisabledUserSignIn.headers["set-cookie"],
        httpsHome.canonicalCookieName,
      );
      await runCase(httpsHome, {
        id: "slow-handler-user-disabled",
        family: "slow-handler",
        credential: "__Host-opensteer.session (canonical)",
        scenario: "User disabled (users.disabled_at set) during slow handler",
        headers: { cookie: slowDisabledUserCookie, "sec-fetch-site": "same-origin" },
        midHandler: async () => {
          await httpsHome.database
            .updateTable("users")
            .set({ disabledAt: new Date() })
            .where("id", "=", httpsHome.ownerId as never)
            .execute();
        },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await httpsHome.database
        .updateTable("users")
        .set({ disabledAt: null })
        .where("id", "=", httpsHome.ownerId as never)
        .execute();

      // 8. Access removed for one Home of several (Home A vs Home B isolated).
      const homeA = await createHomeHarness({
        origin: "https://home-a.example.test",
        routeOrigin: httpsRoute,
        secret: secretA,
      });
      closers.push(() => homeA.close());
      const homeB = await createHomeHarness({
        origin: "https://home-b.example.test",
        routeOrigin: httpsRouteB,
        secret: secretB,
      });
      closers.push(() => homeB.close());

      const homeACookie = await homeA.issueRemote("cookie");
      const homeAHeader = await homeA.issueRemote("header");
      const homeBCookie = await homeB.issueRemote("cookie");
      const homeBHeader = await homeB.issueRemote("header");

      // Remove remote access on Home A only (mode=off + delete remote sessions).
      await homeA.database
        .deleteFrom("authSessions")
        .where("id", "in", [homeACookie.sessionId as never, homeAHeader.sessionId as never])
        .execute();
      await homeA.database
        .updateTable("personalRemoteAccess")
        .set({ mode: "off", routeOrigin: null, updatedAt: new Date() })
        .where("singletonKey", "=", "personal")
        .execute();
      homeA.setActiveRouteOrigin(null);

      await runCase(homeA, {
        id: "multi-home-A-removed-cookie",
        family: "multi-home",
        credential: "Home A remote cookie",
        scenario: "Access removed on Home A (remote cookie refused)",
        headers: { cookie: homeACookie.cookie, "sec-fetch-site": "same-origin" },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Authentication required",
      });
      await runCase(homeA, {
        id: "multi-home-A-removed-header",
        family: "multi-home",
        credential: "Home A remote header",
        scenario: "Access removed on Home A (remote header refused)",
        headers: { authorization: `PersonalRemote ${homeAHeader.credential}` },
        expectedStatus: 401,
        expectedCode: "unauthorized",
        expectedMessage: "Personal remote session credential is invalid",
      });
      await runCase(homeB, {
        id: "multi-home-B-still-active-cookie",
        family: "multi-home",
        credential: "Home B remote cookie",
        scenario: "Home B remote cookie remains active when Home A access removed",
        headers: { cookie: homeBCookie.cookie, origin: httpsRouteB },
        expectedStatus: 200,
      });
      await runCase(homeB, {
        id: "multi-home-B-still-active-header",
        family: "multi-home",
        credential: "Home B remote header",
        scenario: "Home B remote header remains active when Home A access removed",
        headers: { authorization: `PersonalRemote ${homeBHeader.credential}` },
        expectedStatus: 200,
      });

      if (matrixOutPath) {
        writeFileSync(matrixOutPath, JSON.stringify(rows, null, 2));
      }
      expect(rows.length).toBe(41);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  describe("a cookie of the Home's own, read once", () => {
    const minute = 60_000;
    const day = 24 * 60 * minute;
    const signed = (credential: string) => encodeURIComponent(credential);
    const refusal = "401 unauthorized Authentication required";
    type Home = Awaited<ReturnType<typeof createHomeHarness>>;

    const createHome = async (options: Partial<Parameters<typeof createHomeHarness>[0]> = {}) => {
      const home = await createHomeHarness({
        origin: httpOrigin,
        routeOrigin: httpsRoute,
        secret: secretA,
        ...options,
      });
      closers.push(() => home.close());
      return home;
    };
    const stored = (home: Home, token: string) =>
      home.database
        .selectFrom("authSessions")
        .selectAll()
        .where("token", "=", token)
        .executeTakeFirst();
    /**
     * One read with this Cookie header: its answer and headers, whether its handler ran, and what
     * it did to the session. The check after the handler refuses in the same words as the one
     * before it, so only `handled` tells a request that was let in from one that never was.
     */
    const ask = async (home: Home, cookie: string, token: string) => {
      const before = await stored(home, token);
      let handled = false;
      home.setMidHandlerHook(async () => {
        handled = true;
      });
      const statements: string[] = [];
      const spy = traceQueries((statement) => statements.push(statement));
      let response: Awaited<ReturnType<typeof injectRpcRequest>>;
      try {
        response = await injectRpcRequest(
          home.app,
          "sessions.list",
          {},
          { cookie, host: new URL(home.authenticator.publicOrigin).host, "sec-fetch-site": "none" },
        );
      } finally {
        spy.mockRestore();
      }
      const after = await stored(home, token);
      const body = response.json<{
        data?: { sessions: { expiresAt: string; id: string }[] };
        error?: { code: string; message: string };
      }>();
      const { "content-length": _length, date: _date, ...headers } = response.headers;
      return {
        statements: statements.length,
        outcome: {
          answer: body.error
            ? `${response.statusCode} ${body.error.code} ${body.error.message}`
            : body.data!.sessions[0],
          handled,
          headers,
          writes: statements.flatMap(
            (sql) => /^(?:insert into|update|delete from) "\w+"/iu.exec(sql)?.[0] ?? [],
          ),
          changed:
            before && !after
              ? "deleted"
              : Object.fromEntries(
                  Object.entries(after ?? {}).filter(
                    ([column, value]) =>
                      JSON.stringify(value) !==
                      JSON.stringify(before?.[column as keyof typeof before]),
                  ),
                ),
        },
      };
    };
    /** Sends a read, and returns once it sent its first write to a row another transaction holds. */
    const askUntilWrite = async (home: Home, cookie: string) => {
      const writes: string[] = [];
      let wrote!: () => void;
      const written = new Promise<void>((resolve) => (wrote = resolve));
      const spy = traceQueries((statement) => {
        const write = /^(?:insert into|update|delete from) "\w+"/iu.exec(statement)?.[0];
        if (!write) return;
        writes.push(write);
        wrote();
      });
      closers.push(async () => spy.mockRestore());
      const asked = injectRpcRequest(
        home.app,
        "sessions.list",
        {},
        { cookie, "sec-fetch-site": "none" },
      );
      await Promise.race([written, asked]);
      return { asked, writes };
    };
    const headers = {
      "cache-control": "no-store",
      connection: "keep-alive",
      "content-type": "application/json; charset=utf-8",
    };
    const updated = 'update "auth_sessions"';
    const deleted = 'delete from "auth_sessions"';

    it("admits it in one statement, and leaves renewal, clean-up and every refusal as they were", async () => {
      const home = await createHome();
      const now = new Date();
      vi.useFakeTimers({ toFake: ["Date"], now });
      const at = (milliseconds: number) => new Date(now.getTime() + milliseconds);
      const dontRemember = `better-auth.dont_remember=${signed(
        `true.${createHmac("sha256", secretA).update("true").digest("base64")}`,
      )}`;
      const disable = (userId: string, disabledAt: Date | null) =>
        home.database
          .updateTable("users")
          .set({ disabledAt })
          .where("id", "=", userId as never)
          .execute();
      const refused = {
        answer: refusal,
        handled: false,
        headers,
        writes: [] as string[],
        changed: {},
      };
      const refusedAndDeleted = { ...refused, writes: [deleted], changed: "deleted" };

      // Each session's facts, the cookies sent beside it, and what the read does.
      const cases: readonly {
        readonly name: string;
        readonly facts?: Parameters<Home["issueSession"]>[0];
        readonly remote?: "cookie" | "header";
        readonly cookies?: (credential: string) => string;
        readonly prepare?: (sessionId: string) => Promise<unknown>;
        readonly restore?: () => Promise<unknown>;
        readonly refused?: typeof refused | typeof refusedAndDeleted;
        readonly writes?: readonly string[];
        readonly changed?: Readonly<Record<string, Date>>;
        readonly statements?: number;
      }[] = [
        { name: "live", statements: 2 },
        { name: "seen just under 5 minutes ago", facts: { lastSeenAt: at(1 - 5 * minute) } },
        {
          name: "seen 5 minutes ago",
          facts: { lastSeenAt: at(-5 * minute) },
          writes: [updated],
          changed: { lastSeenAt: now },
          statements: 3,
        },
        {
          name: "a millisecond before renewal",
          facts: { expiresAt: at(6 * day + 1) },
          statements: 2,
        },
        {
          name: "due for renewal",
          facts: { expiresAt: at(6 * day) },
          writes: [updated],
          changed: { expiresAt: at(7 * day), updatedAt: now },
        },
        {
          name: "due for renewal, seen long ago",
          facts: { expiresAt: at(1), lastSeenAt: at(-6 * day) },
          writes: [updated, updated],
          changed: { expiresAt: at(7 * day), lastSeenAt: now, updatedAt: now },
        },
        {
          name: "due for renewal, not to be remembered",
          facts: { expiresAt: at(6 * day) },
          cookies: (credential) => `opensteer.session=${signed(credential)}; ${dontRemember}`,
          // Nothing renews it, so it stays due: the lookup and then the whole old path, each time.
          // No sign-in of the Home's makes such a session.
          statements: 6,
        },
        { name: "idle past its week", facts: { expiresAt: at(-1) }, refused: refusedAndDeleted },
        {
          name: "idle past its week, not to be remembered",
          facts: { expiresAt: at(-1) },
          cookies: (credential) => `${dontRemember}; opensteer.session=${signed(credential)}`,
          refused: refusedAndDeleted,
        },
        { name: "a millisecond before its month ends", facts: { absoluteExpiresAt: at(1) } },
        { name: "its month over", facts: { absoluteExpiresAt: now }, refused: refusedAndDeleted },
        {
          name: "its month over, due for renewal",
          facts: { absoluteExpiresAt: now, expiresAt: at(6 * day) },
          refused: { ...refusedAndDeleted, writes: [updated, deleted] },
        },
        {
          name: "its person disabled",
          prepare: () => disable(home.ownerId, now),
          restore: () => disable(home.ownerId, null),
          refused: refusedAndDeleted,
        },
        {
          name: "its person missing",
          prepare: async (sessionId) => {
            await sql`alter table auth_sessions drop constraint auth_sessions_user_id_fkey`.execute(
              home.database,
            );
            await home.database
              .updateTable("authSessions")
              .set({ userId: createId("user") })
              .where("id", "=", sessionId as never)
              .execute();
          },
          refused,
        },
        {
          name: "an ID this Home doesn't read, seen long ago",
          facts: { id: "session-from-before", lastSeenAt: at(-day) },
          refused,
        },
        {
          name: "a person's ID this Home doesn't read, seen long ago",
          facts: { lastSeenAt: at(-day), userId: "person-from-before" },
          refused,
        },
        {
          name: "a person's ID this Home doesn't read, disabled and seen long ago",
          facts: { lastSeenAt: at(-day), userId: "person-from-before" },
          prepare: () => disable("person-from-before", now),
          refused,
        },
        {
          name: "revoked",
          prepare: (sessionId) =>
            home.database
              .deleteFrom("authSessions")
              .where("id", "=", sessionId as never)
              .execute(),
          refused,
        },
        // A remote session's token under the Home's own cookie name never passes, though its
        // route is live, however it was delivered.
        { name: "a remote browser's", remote: "cookie", refused },
        { name: "a remote app's", remote: "header", refused },
        {
          name: "a remote browser's, seen long ago",
          remote: "cookie",
          facts: { lastSeenAt: at(-day) },
          refused: { ...refused, writes: [updated], changed: { lastSeenAt: now } },
        },
        {
          name: "a remote browser's, idle past its week",
          remote: "cookie",
          facts: { expiresAt: at(-1) },
          refused: refusedAndDeleted,
        },
        {
          name: "quoted",
          cookies: (credential) => `opensteer.session="${signed(credential)}"`,
          statements: 2,
        },
        {
          name: "not encoded",
          cookies: (credential) => `theme=dark;opensteer.session=${credential}`,
          statements: 2,
        },
        {
          name: "sent first of two",
          cookies: (credential) => `opensteer.session=${signed(credential)}; opensteer.session=x.y`,
          statements: 2,
        },
        {
          name: "sent second of two",
          cookies: (credential) => `opensteer.session=x.y; opensteer.session=${signed(credential)}`,
          refused,
          statements: 0,
        },
        {
          name: "beside itself under the route's name",
          cookies: (credential) =>
            `__Host-opensteer.session=${signed(credential)}; opensteer.session=${signed(credential)}`,
        },
        {
          name: "only under the route's name",
          cookies: (credential) => `__Host-opensteer.session=${signed(credential)}`,
          refused,
        },
        {
          name: "its signature another's",
          cookies: (credential) => `opensteer.session=${signed(`other${credential}`)}`,
          refused,
          statements: 0,
        },
        {
          // Base64 of 32 bytes leaves two spare bits, which only Better Auth's reading ignores.
          name: "its signature spelled another way",
          cookies: (credential) => {
            const digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            const spare = digits[digits.indexOf(credential.at(-2)!) + 1]!;
            return `opensteer.session=${signed(`${credential.slice(0, -2)}${spare}=`)}`;
          },
        },
      ];
      await home.database
        .insertInto("users")
        .values({
          createdAt: now,
          disabledAt: null,
          displayName: "Before",
          email: "before@example.test",
          emailVerified: true,
          id: "person-from-before" as never,
          image: null,
          updatedAt: now,
        })
        .execute();

      for (const spec of cases) {
        const issued = spec.remote
          ? await home.issueRemote(spec.remote, 1, httpsRoute, null, spec.facts)
          : await home.issueSession(spec.facts);
        await spec.prepare?.(issued.sessionId);
        const cookie = spec.cookies
          ? spec.cookies(issued.credential)
          : `opensteer.session=${signed(issued.credential)}`;
        const { outcome, statements } = await ask(home, cookie, issued.token);
        await spec.restore?.();
        expect(outcome, spec.name).toEqual(
          spec.refused ?? {
            answer: expect.objectContaining({
              expiresAt: (
                spec.changed?.["expiresAt"] ??
                spec.facts?.expiresAt ??
                at(7 * day)
              ).toISOString(),
              id: issued.sessionId,
            }),
            handled: true,
            headers,
            writes: spec.writes ?? [],
            changed: spec.changed ?? {},
          },
        );
        if (spec.statements !== undefined) expect(statements, spec.name).toBe(spec.statements);
      }
    }, 30_000);

    it("keeps a later sign of life another request wrote meanwhile", async () => {
      const home = await createHome();
      const issued = await home.issueSession({ lastSeenAt: new Date(Date.now() - 10 * minute) });
      const cookie = `opensteer.session=${signed(issued.credential)}`;
      const later = new Date(Date.now() + minute);
      const other = await home.database.startTransaction().execute();
      await other
        .updateTable("authSessions")
        .set({ lastSeenAt: later })
        .where("token", "=", issued.token)
        .execute();
      // The read sees the row as it was and its own update waits behind the other's.
      const { asked, writes } = await askUntilWrite(home, cookie);
      await other.commit().execute();
      expect((await asked).statusCode).toBe(200);
      expect(writes).toEqual([updated]);
      expect((await stored(home, issued.token))?.lastSeenAt).toEqual(later);

      await home.database
        .updateTable("authSessions")
        .set({ lastSeenAt: new Date(Date.now() - 10 * minute) })
        .where("token", "=", issued.token)
        .execute();
      const since = Date.now();
      const answers = await Promise.all(
        Array.from({ length: 8 }, () =>
          injectRpcRequest(home.app, "sessions.list", {}, { cookie, "sec-fetch-site": "none" }),
        ),
      );
      expect(answers.map((answer) => answer.statusCode)).toEqual(Array(8).fill(200));
      expect((await stored(home, issued.token))!.lastSeenAt.getTime()).toBeGreaterThanOrEqual(
        since,
      );
    }, 30_000);

    it("gives nothing to a session revoked while it renews", async () => {
      const home = await createHome();
      const issued = await home.issueSession({ expiresAt: new Date(Date.now() + day) });
      const other = await home.database.startTransaction().execute();
      await other.deleteFrom("authSessions").where("token", "=", issued.token).execute();
      const { asked, writes } = await askUntilWrite(
        home,
        `opensteer.session=${signed(issued.credential)}`,
      );
      await other.commit().execute();
      const answer = await asked;
      // The library throws when the session it renews is gone, and the Home has always answered
      // that as a fault of its own; the next request is the ordinary refusal.
      expect(answer.statusCode).toBe(500);
      expect(answer.json()).toEqual({
        ok: false,
        error: { code: "internal", message: "Internal server error", retryable: false },
      });
      const { "content-length": _length, date: _date, ...answered } = answer.headers;
      expect(answered).toEqual(headers);
      expect(writes).toEqual([updated]);
      expect(await stored(home, issued.token)).toBeUndefined();
    }, 30_000);

    it("never takes a route's session for the Home's own on an HTTPS Home without remote support", async () => {
      const home = await createHome({ origin: httpsOrigin, remoteSupport: false });
      const own = await home.issueSession();
      const admitted = await ask(
        home,
        `__Host-opensteer.session=${signed(own.credential)}`,
        own.token,
      );
      expect(admitted.outcome).toMatchObject({
        answer: { id: own.sessionId },
        writes: [],
        changed: {},
      });
      expect(admitted.statements).toBe(2);
      for (const delivery of ["cookie", "header"] as const) {
        const remote = await home.issueRemote(delivery);
        expect((await ask(home, remote.cookie, remote.token)).outcome, delivery).toEqual({
          answer: refusal,
          handled: false,
          headers,
          writes: [],
          changed: {},
        });
      }
    }, 30_000);

    it("admits a socket, which nothing checks afterwards, in one statement, and never for a route's session", async () => {
      const home = await createHome();
      const statements: string[] = [];
      const spy = traceQueries((statement) => statements.push(statement));
      try {
        await expect(
          home.authenticator.authenticateSessionContext({
            cookie: home.canonicalCookie,
            origin: httpOrigin,
          }),
        ).resolves.toMatchObject({
          credentialKind: "browser-cookie",
          session: { id: home.ownerSessionId },
          surface: "canonical",
        });
      } finally {
        spy.mockRestore();
      }
      expect(statements).toHaveLength(1);
      // A route's session, whose route is live, opens none as the Home's own.
      for (const delivery of ["cookie", "header"] as const) {
        const remote = await home.issueRemote(delivery);
        await expect(
          home.authenticator.authenticateSessionContext({
            cookie: `opensteer.session=${signed(remote.credential)}`,
            origin: httpOrigin,
          }),
          delivery,
        ).rejects.toMatchObject({ code: "unauthorized", message: "Authentication required" });
      }
    }, 30_000);
  });

  it.each([
    ["HTTPS", httpsOrigin],
    ["HTTP loopback", httpOrigin],
  ])(
    "refuses a browser over %s once the website sign-in behind its session ended, before the handler and after it",
    async (_name, origin) => {
      let holds = true;
      const home = await createHomeHarness({
        origin,
        routeOrigin: httpsRoute,
        secret: secretA,
        accountGrantHolds: async () => holds,
      });
      closers.push(() => home.close());
      const browser = await home.issueRemote("cookie", 1, httpsRoute, "website-grant");
      const app = await home.issueRemote("header");
      const list = (headers: Record<string, string>) =>
        injectRpcRequest(home.app, "sessions.list", {}, headers);
      const browserHeaders = { cookie: browser.cookie, origin: httpsRoute };
      const refused = { ok: false, error: { code: "unauthorized" } };

      expect((await list(browserHeaders)).statusCode).toBe(200);

      // The sign-in ends while the handler runs: the browser gets none of its data.
      home.setMidHandlerHook(async () => {
        holds = false;
      });
      const during = await list(browserHeaders);
      expect(during.statusCode, during.body).toBe(401);
      expect(during.json()).toMatchObject(refused);

      const after = await list(browserHeaders);
      expect(after.statusCode, after.body).toBe(401);
      expect(after.json()).toMatchObject(refused);
      // An app's session came from no website sign-in, so none is asked about.
      expect((await list({ authorization: `PersonalRemote ${app.credential}` })).statusCode).toBe(
        200,
      );
    },
    30_000,
  );

  it("ends a browser's plugin pages with the website sign-in behind its session", async () => {
    let holds = true;
    const home = await createHomeHarness({
      origin: httpsOrigin,
      routeOrigin: httpsRoute,
      secret: secretA,
      accountGrantHolds: async () => holds,
    });
    closers.push(() => home.close());
    const browser = await home.issueRemote("cookie", 1, httpsRoute, "website-grant");
    const app = await home.issueRemote("header");
    // What the plugin page gateway asks on every request of a page.
    const pageAdmits = (sessionId: string) =>
      home.identity.isSessionCurrent(sessionId as never, home.ownerId as never);
    expect(await pageAdmits(browser.sessionId)).toBe(true);
    expect(await pageAdmits(app.sessionId)).toBe(true);
    expect(await pageAdmits(home.ownerSessionId)).toBe(true);

    holds = false;
    expect(await pageAdmits(browser.sessionId)).toBe(false);
    // An app's session and the Home's own came from no website sign-in.
    expect(await pageAdmits(app.sessionId)).toBe(true);
    expect(await pageAdmits(home.ownerSessionId)).toBe(true);
  }, 30_000);

  it("verifies a Better-Auth-issued cookie on the fast path and preserves dont_remember during sliding refresh", async () => {
    const httpsHome = await createHomeHarness({
      origin: httpsOrigin,
      routeOrigin: httpsRoute,
      secret: secretA,
    });
    closers.push(() => httpsHome.close());
    const httpHome = await createHomeHarness({
      origin: httpOrigin,
      routeOrigin: httpsRoute,
      secret: secretB,
    });
    closers.push(() => httpHome.close());

    const signCookieValue = (value: string, secret: string) =>
      `${value}.${createHmac("sha256", secret).update(value).digest("base64")}`;

    // 1. Obtain a real session cookie issued directly by Better Auth's sign-in route.
    const signIn = await injectRpcRequest(
      httpsHome.app,
      "auth.password.signIn",
      httpsHome.credentials,
      {
        origin: httpsOrigin,
      },
    );
    expect(signIn.statusCode, signIn.body).toBe(200);
    const issuedCookie = cookieHeader(signIn.headers["set-cookie"], "__Host-opensteer.session");
    const issuedSessionId = signIn.json<{ data: { session: { id: string } } }>().data.session.id;

    // Fast path authenticates the Better-Auth-issued cookie in a single SQL query (no fallback).
    const queries: string[] = [];
    const spy = traceQueries((statement) => queries.push(statement));
    let authenticated: Awaited<ReturnType<typeof httpsHome.identity.authenticateCookieSession>>;
    try {
      authenticated = await httpsHome.identity.authenticateCookieSession(
        new Headers({ cookie: issuedCookie }),
      );
    } finally {
      spy.mockRestore();
    }
    expect(authenticated?.kind).toBe("browser-cookie");
    expect(authenticated?.session.id).toBe(issuedSessionId);
    expect(authenticated?.session.user.id).toBe(httpsHome.ownerId);
    expect(queries.length).toBe(1);

    // 2. Age expiresAt past the 24h updateAge threshold (remaining = 5d < 6d) so sliding refresh runs.
    const agedExpiresAt = new Date(Date.now() + 5 * 24 * 60 * 60 * 1_000);
    agedExpiresAt.setMilliseconds(0);
    await httpsHome.database
      .updateTable("authSessions")
      .set({ expiresAt: agedExpiresAt, lastSeenAt: new Date() })
      .where("id", "=", issuedSessionId as never)
      .execute();

    // With signed `__Host-opensteer.dont_remember=true`, Better Auth must NOT lengthen expiresAt.
    const httpsDontRemember = `__Host-opensteer.dont_remember=${encodeURIComponent(
      signCookieValue("true", secretA),
    )}`;
    const withDontRemember = await injectRpcRequest(
      httpsHome.app,
      "sessions.list",
      {},
      {
        cookie: `${issuedCookie}; ${httpsDontRemember}`,
        "sec-fetch-site": "same-origin",
      },
    );
    expect(withDontRemember.statusCode, withDontRemember.body).toBe(200);
    const afterDontRemember = await httpsHome.database
      .selectFrom("authSessions")
      .select("expiresAt")
      .where("id", "=", issuedSessionId as never)
      .executeTakeFirstOrThrow();
    expect(afterDontRemember.expiresAt.getTime()).toBe(agedExpiresAt.getTime());

    // Without `dont_remember`, Better Auth lengthens expiresAt (~7d from now).
    const withoutDontRemember = await injectRpcRequest(
      httpsHome.app,
      "sessions.list",
      {},
      {
        cookie: issuedCookie,
        "sec-fetch-site": "same-origin",
      },
    );
    expect(withoutDontRemember.statusCode, withoutDontRemember.body).toBe(200);
    const afterRefresh = await httpsHome.database
      .selectFrom("authSessions")
      .select("expiresAt")
      .where("id", "=", issuedSessionId as never)
      .executeTakeFirstOrThrow();
    expect(afterRefresh.expiresAt.getTime()).toBeGreaterThan(
      agedExpiresAt.getTime() + 24 * 60 * 60 * 1_000,
    );

    // 3. Local HTTP Home receiving a `__Host-opensteer.session` remote cookie must still preserve
    // `better-auth.dont_remember` when mapping the session cookie name to `opensteer.session`.
    const httpRemote = await httpHome.issueRemote("cookie");
    await httpHome.database
      .updateTable("authSessions")
      .set({ expiresAt: agedExpiresAt, lastSeenAt: new Date() })
      .where("id", "=", httpRemote.sessionId as never)
      .execute();
    const httpDontRemember = `better-auth.dont_remember=${encodeURIComponent(
      signCookieValue("true", secretB),
    )}`;
    const httpWithDontRemember = await httpHome.identity.authenticatePersonalRemoteSession(
      new Headers({ cookie: `${httpRemote.cookie}; ${httpDontRemember}` }),
    );
    expect(httpWithDontRemember?.id).toBe(httpRemote.sessionId);
    const httpRowAfterDontRemember = await httpHome.database
      .selectFrom("authSessions")
      .select("expiresAt")
      .where("id", "=", httpRemote.sessionId as never)
      .executeTakeFirstOrThrow();
    expect(httpRowAfterDontRemember.expiresAt.getTime()).toBe(agedExpiresAt.getTime());

    const httpWithoutDontRemember = await httpHome.identity.authenticatePersonalRemoteSession(
      new Headers({ cookie: httpRemote.cookie }),
    );
    expect(httpWithoutDontRemember?.id).toBe(httpRemote.sessionId);
    const httpRowAfterRefresh = await httpHome.database
      .selectFrom("authSessions")
      .select("expiresAt")
      .where("id", "=", httpRemote.sessionId as never)
      .executeTakeFirstOrThrow();
    expect(httpRowAfterRefresh.expiresAt.getTime()).toBeGreaterThan(
      agedExpiresAt.getTime() + 24 * 60 * 60 * 1_000,
    );

    // 4. Header-delivered PersonalRemote credential ignores ambient cookies (including `dont_remember`).
    const headerRemote = await httpsHome.issueRemote("header");
    await httpsHome.database
      .updateTable("authSessions")
      .set({ expiresAt: agedExpiresAt, lastSeenAt: new Date() })
      .where("id", "=", headerRemote.sessionId as never)
      .execute();
    const headerRes = await injectRpcRequest(
      httpsHome.app,
      "sessions.list",
      {},
      {
        authorization: `PersonalRemote ${headerRemote.credential}`,
        cookie: httpsDontRemember,
      },
    );
    expect(headerRes.statusCode, headerRes.body).toBe(200);
    const headerAfterRefresh = await httpsHome.database
      .selectFrom("authSessions")
      .select("expiresAt")
      .where("id", "=", headerRemote.sessionId as never)
      .executeTakeFirstOrThrow();
    expect(headerAfterRefresh.expiresAt.getTime()).toBeGreaterThan(
      agedExpiresAt.getTime() + 24 * 60 * 60 * 1_000,
    );
  }, 30_000);
});
