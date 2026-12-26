import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  AdoptExistingDeploymentRequestSchema,
  AdoptExistingDeploymentResponseSchema,
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  createId,
  opensteerAccountNativeOAuthClients,
  opensteerAccountDeleteOAuthScopes,
  opensteerDesktopOAuthClientId,
  opensteerDesktopClient,
  opensteerMobileClient,
  opensteerAccountOAuthScopes,
} from "@opensteer/core";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import { decodeJwt } from "jose";
import { sql, type KyselyPlugin } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControlPlaneAuthenticator,
  createControlPlaneAuth,
  freshAccountSessionMilliseconds,
  legacyGrantName,
  type ControlPlaneAuth,
} from "./auth.js";
import { AdoptionOperationCipher } from "../adoption/adoption-operation-crypto.js";
import { appAnswer } from "./app-answer.test-support.js";
import type { ControlPlaneConfig } from "../config.js";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { createControlPlaneServer } from "../server/server.js";
import { ControlPlaneStore } from "../database/store.js";
import { portalCallbackUri, portalOAuthClientId, portalOAuthScopes } from "../portal/portal.js";
import { PortalSessionStore } from "../portal/portal-sessions.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://accounts.auth.test.invalid");
const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
const config: ControlPlaneConfig = {
  adoptionOperationKey: "A".repeat(43),
  personalAccountLinkOperationKey: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
  authSecret: "test-control-plane-secret-with-at-least-32-bytes",
  connectDomain: "connect.auth.test.invalid",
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
  portalOrigin: new URL("https://connect.auth.test.invalid"),
  nativeOAuthClients: opensteerAccountNativeOAuthClients,
  publicOrigin,
};

integration("Account OAuth freshness PostgreSQL boundary", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  });
  const store = new ControlPlaneStore(database, publicOrigin, {
    portalOrigin: config.portalOrigin,
  });
  const connectLifecycle = new ConnectLifecycleService(database, {
    delete: async () => undefined,
    ensure: async () => Promise.reject(new Error("Connect is not used by this test")),
    readConnectorToken: async () => Promise.reject(new Error("Connect is not used by this test")),
    rotateConnectorToken: async () => Promise.reject(new Error("Connect is not used by this test")),
  });

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
  });

  beforeEach(async () => {
    await sql`
      truncate table
        oauth_consents,
        oauth_access_tokens,
        oauth_refresh_token,
        oauth_clients,
        auth_jwks,
        auth_rate_limits,
        auth_verifications,
        auth_sessions,
        auth_accounts,
        users
      cascade
    `.execute(database);
    const now = new Date();
    await database
      .insertInto("users")
      .values({
        createdAt: now,
        displayName: "Account Owner",
        email: `owner-${accountId}@example.test`,
        emailVerified: true,
        id: accountId,
        image: null,
        updatedAt: now,
      })
      .execute();
    await store.ensureOfficialNativeClients({ clients: config.nativeOAuthClients });
    await store.ensureOfficialPortalClient({
      clientId: portalOAuthClientId,
      redirectUri: portalCallbackUri(config.portalOrigin),
      scopes: portalOAuthScopes,
    });
  });

  afterAll(async () => {
    await database.destroy();
  });

  const review = {
    email: "rollout@opensteer.com",
    password: "only-a-synthetic-fixture-for-the-sign-in-page",
  };
  async function cookieReplicas() {
    const hosts = await Promise.all(
      (["prepare", "move", "only-new"] as const).map((accountCookieStage) => {
        const auth = createControlPlaneAuth(database, { ...config, appReview: review });
        return createControlPlaneServer({
          accountCookieStage,
          appReviewSignIn: true,
          auth,
          authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
          connectLifecycle,
          portalOrigin: config.portalOrigin,
          publicOrigin,
          store,
        });
      }),
    );
    const [prepare, move, only] = [hosts[0]!, hosts[1]!, hosts[2]!];
    return { hosts, prepare, move, only };
  }

  it("accepts form sign-ins on the next replica, including the original reader during preparation", async () => {
    const { hosts, prepare, move, only } = await cookieReplicas();
    const original = createControlPlaneAuth(database, config);
    try {
      for (const [writer, reader] of [
        [prepare, move],
        [move, prepare],
        [move, only],
        [only, move],
      ] as const) {
        const signed = await writer.inject({
          method: "POST",
          url: "/sign-in/app-review",
          headers: {
            host: publicOrigin.host,
            origin: publicOrigin.origin,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: new URLSearchParams(review).toString(),
        });
        expect(signed.statusCode).toBe(302);
        const field = [signed.headers["set-cookie"]]
          .flat()
          .find((value) => value?.includes("opensteer.account="))!;
        expect(
          field.startsWith(
            writer === prepare ? "__Secure-__Host-opensteer.account=" : "__Host-opensteer.account=",
          ),
        ).toBe(true);
        expect(field).toContain("Path=/");
        expect(field).toContain("Secure");
        expect(field).toContain("HttpOnly");
        expect(field).not.toContain("Domain=");
        const cookie = field.split(";")[0]!;
        if (writer === prepare)
          expect(
            (await original.api.getSession({ headers: new Headers({ cookie }) }))?.user.email,
          ).toBe(review.email);
        expect((await beginAuthorization(reader, cookie, "consent")).pathname).toBe("/consent");
      }
    } finally {
      for (const server of hosts) await server.close();
    }
  });

  it.each([opensteerDesktopClient, opensteerMobileClient])(
    "keeps $clientId consent and renewal through adjacent mixed replicas and rollback",
    async (client) => {
      const { hosts, prepare, move, only } = await cookieReplicas();
      const auth = createControlPlaneAuth(database, config);
      const legacy = await sessionCookie(auth, accountId);
      const visit = (app: typeof move, cookie: string) =>
        app.inject({ url: "/sign-in", headers: { host: publicOrigin.host, cookie } });
      try {
        const session = () =>
          database
            .selectFrom("authSessions")
            .select(["id", "expiresAt", "updatedAt"])
            .where("id", "=", legacy.sessionId)
            .executeTakeFirstOrThrow();
        const original = await session();
        // A signed-in browser can keep alternating between the previous release
        // and the default reader. No migration or extra sign-in in prepare.
        expect((await visit(prepare, legacy.cookie)).headers["set-cookie"]).toBeUndefined();
        expect((await beginAuthorization(prepare, legacy.cookie, "consent")).pathname).toBe(
          "/consent",
        );
        expect(await session()).toEqual(original);
        const first = await visit(move, legacy.cookie);
        const fields = [first.headers["set-cookie"]].flat();
        const migrated = fields.find((value) => value?.startsWith("__Host-opensteer.account="));
        expect(migrated).toContain("Expires=" + original.expiresAt.toUTCString());
        const cookie = migrated!.split(";")[0]!;
        expect(cookie).toBe(legacy.cookie.replace("__Secure-", ""));
        expect(await session()).toEqual(original);
        expect((await visit(move, cookie)).headers["set-cookie"]).toBeUndefined();
        expect((await visit(prepare, cookie)).headers["set-cookie"]).toBeUndefined();
        const tokenSets = [];
        for (const [entry, finish, binding] of [
          [prepare, move, legacy.cookie],
          [move, prepare, cookie],
          [prepare, prepare, cookie],
          [move, only, cookie],
          [only, move, cookie],
          [only, only, cookie],
        ] as const) {
          const page = await beginAuthorization(entry, binding, "consent", undefined, client);
          expect(page.pathname).toBe("/consent");
          tokenSets.push(await consentAndExchange(finish, binding, page, client));
        }
        const obsolete = await beginAuthorization(
          only,
          legacy.cookie,
          "consent",
          undefined,
          client,
        );
        expect(obsolete.pathname).toBe("/sign-in");
        // Native renewal travels without a browser cookie, even after the cutoff.
        for (const { refreshToken } of tokenSets) {
          const renewed = await requestRefresh(
            only,
            refreshToken,
            client,
            client === opensteerMobileClient ? randomBytes(32).toString("base64url") : undefined,
          );
          expect(renewed.statusCode).toBe(200);
        }
        const ended = await prepare.inject({
          method: "POST",
          url: "/sign-out",
          headers: { host: publicOrigin.host, origin: publicOrigin.origin, cookie },
        });
        expect(ended.statusCode).toBe(303);
        expect([ended.headers["set-cookie"]].flat()).toContainEqual(
          expect.stringMatching(/^__Host-opensteer\.account=;.*Max-Age=0/u),
        );
        expect(
          (await beginAuthorization(move, cookie, "consent", undefined, client)).pathname,
        ).toBe("/sign-in");
      } finally {
        for (const server of hosts) await server.close();
      }
    },
  );

  it("accepts real provider state on either adjacent reader and cuts off old callbacks", async () => {
    const { hosts, prepare, move, only } = await cookieReplicas();
    try {
      for (const [writer, reader, accepted] of [
        [prepare, prepare, true],
        [prepare, move, true],
        [move, prepare, true],
        [move, only, true],
        [only, move, true],
        [prepare, only, false],
      ] as const) {
        const start = await writer.inject({
          method: "POST",
          url: "/sign-in/google",
          headers: {
            host: publicOrigin.host,
            origin: publicOrigin.origin,
            "content-type": "application/x-www-form-urlencoded",
          },
          payload: "",
        });
        expect(start.statusCode).toBe(302);
        const state = new URL(start.headers.location!).searchParams.get("state")!;
        const cookie = [start.headers["set-cookie"]].flat().find((v) => v?.includes(".state="))!;
        expect(
          cookie.startsWith(
            writer === prepare ? "__Secure-better-auth.state=" : "__Host-opensteer.state=",
          ),
        ).toBe(true);
        expect(cookie).toContain("Path=/");
        expect(cookie).toContain("Secure");
        expect(cookie).not.toContain("Domain=");
        // The provider declines. Better Auth must consume its signed state
        // before reporting this outcome. No outbound code exchange is needed.
        const finish = await reader.inject({
          url:
            "/api/auth/callback/google?" + new URLSearchParams({ state, error: "access_denied" }),
          headers: { host: publicOrigin.host, cookie: cookie.split(";")[0]! },
        });
        const result = new URL(finish.headers.location!, publicOrigin);
        expect(result.searchParams.get("error")).toBe(
          accepted ? "access_denied" : "state_mismatch",
        );
      }
    } finally {
      for (const server of hosts) await server.close();
    }
  });

  it("signs the synthetic purchase in as its own Account only, beside App Review (S7)", async () => {
    const appReview = {
      email: "appreview-two@opensteer.com",
      password: "review-test-password-with-at-least-24-characters",
    };
    const syntheticSignIn = {
      email: "synthetic@opensteer.com",
      password: "synthetic-test-password-with-24-characters",
    };
    const auth = createControlPlaneAuth(database, { ...config, appReview, syntheticSignIn });
    const signIn = (body: Record<string, string>) =>
      auth.handler(
        new Request(new URL("/api/auth/sign-in/app-review", publicOrigin), {
          method: "POST",
          headers: { "content-type": "application/json", origin: publicOrigin.origin },
          body: JSON.stringify(body),
        }),
      );
    // Each password signs in only its own account.
    expect(
      (await signIn({ email: appReview.email, password: syntheticSignIn.password })).status,
    ).toBe(401);
    expect(
      (await signIn({ email: syntheticSignIn.email, password: appReview.password })).status,
    ).toBe(401);
    // A person who already has an Account under that email is never signed in by it (U6).
    const personId = `usr_${crypto.randomUUID()}`;
    await sql`insert into public.users (id, display_name, email, email_verified)
      values (${personId}, 'A person', ${syntheticSignIn.email}, true)`.execute(database);
    expect((await signIn(syntheticSignIn)).status).toBe(401);
    await database
      .deleteFrom("users")
      .where("id", "=", personId as never)
      .execute();
    // The Account it makes itself is marked, and only that one signs in again.
    expect((await signIn(syntheticSignIn)).status).toBe(200);
    expect((await signIn(syntheticSignIn)).status).toBe(200);
    const made = await database
      .selectFrom("users")
      .select(["email", "syntheticAt"])
      .where("email", "in", [appReview.email, syntheticSignIn.email])
      .execute();
    expect(made).toEqual([{ email: syntheticSignIn.email, syntheticAt: expect.any(Date) }]);
    // Nothing else is ever linked into it: a Google sign-in under that email adds no account (S4).
    const { id: syntheticId } = await database
      .selectFrom("users")
      .select("id")
      .where("email", "=", syntheticSignIn.email)
      .executeTakeFirstOrThrow();
    const context = await auth.$context;
    await context.internalAdapter
      .linkAccount({ userId: syntheticId, providerId: "google", accountId: "google-subject" })
      .catch(() => undefined);
    expect(
      await database
        .selectFrom("authAccounts")
        .select("id")
        .where("userId", "=", syntheticId)
        .execute(),
    ).toEqual([]);
    await database.deleteFrom("users").where("email", "=", syntheticSignIn.email).execute();
  });

  it("opens a session for the synthetic purchase's Account only through its own sign-in (V4)", async () => {
    const syntheticSignIn = {
      email: "synthetic-race@example.test",
      password: "synthetic-test-password-with-24-characters",
    };
    const appReview = {
      email: "appreview-marked@example.test",
      password: "review-test-password-with-at-least-24-characters",
    };
    const auth = createControlPlaneAuth(database, { ...config, appReview, syntheticSignIn });
    const context = await auth.$context;
    const signIn = (body: Record<string, string>) =>
      auth.handler(
        new Request(new URL("/api/auth/sign-in/app-review", publicOrigin), {
          method: "POST",
          headers: { "content-type": "application/json", origin: publicOrigin.origin },
          body: JSON.stringify(body),
        }),
      );
    // A Google sign-in under that email, as Better Auth's own callback runs it.
    const oauth = (accountId: string) =>
      handleOAuthUserInfo({ context, headers: new Headers() } as never, {
        userInfo: {
          id: accountId,
          email: syntheticSignIn.email,
          emailVerified: true,
          name: "Fixture",
        },
        account: { providerId: "google", accountId },
        callbackURL: publicOrigin.origin,
        disableSignUp: false,
      });
    // The fourth look's reproduction: a Google sign-in run at the moment the mark is written, once
    // the Account and its session were committed. There is no such moment now: the insert that
    // makes the Account marks it, and no later write of the mark is made.
    interface Write {
      set(values: Record<string, unknown>): Write;
      where(...args: unknown[]): Write;
      execute(): Promise<unknown>;
    }
    const update = database.updateTable.bind(database) as unknown as (table: string) => Write;
    let during: unknown;
    const pause = vi.spyOn(database, "updateTable").mockImplementation(((table: string) => {
      const query = update(table);
      if (table !== "users") return query;
      const set = query.set.bind(query);
      vi.spyOn(query, "set").mockImplementation((values) => {
        const write = set(values);
        if ("syntheticAt" in values) {
          const where = write.where.bind(write);
          vi.spyOn(write, "where").mockImplementation((...args) => {
            const target = where(...args);
            const execute = target.execute.bind(target);
            vi.spyOn(target, "execute").mockImplementation(async () => {
              during = await oauth("fixture-existing");
              return execute();
            });
            return target;
          });
        }
        return write;
      });
      return query;
    }) as never);
    try {
      expect((await signIn(syntheticSignIn)).status).toBe(200);
    } finally {
      pause.mockRestore();
    }
    expect(during).toBeUndefined();
    const user = await database
      .selectFrom("users")
      .select(["id", "syntheticAt"])
      .where("email", "=", syntheticSignIn.email)
      .executeTakeFirstOrThrow();
    expect(user.syntheticAt).toBeInstanceOf(Date);
    // A provider link to it, however it came to exist (made in that gap before this release, or by
    // hand), opens no session; nor does a new one, which is never linked.
    await sql`insert into public.auth_accounts
      (id, account_id, provider_id, user_id, created_at, updated_at)
      values (${`aca_${crypto.randomUUID()}`}, 'fixture-existing', 'google', ${user.id}, now(),
        now())`.execute(database);
    expect(await oauth("fixture-existing")).toMatchObject({ data: null });
    expect(await oauth("fixture-new")).toMatchObject({
      error: "unable to link account",
      data: null,
    });
    // Its own sign-in still opens one.
    expect((await signIn(syntheticSignIn)).status).toBe(200);
    // App Review's password never signs in a marked Account, should its address ever be one.
    await sql`insert into public.users (id, display_name, email, email_verified, synthetic_at)
      values (${`acct_${crypto.randomUUID()}`}, 'Synthetic purchase', ${appReview.email}, true,
        now())`.execute(database);
    expect((await signIn(appReview)).status).toBe(401);
    expect(
      await database
        .selectFrom("authSessions")
        .innerJoin("users", "users.id", "authSessions.userId")
        .select("users.email")
        .where("users.email", "=", appReview.email)
        .execute(),
    ).toEqual([]);
    await database
      .deleteFrom("users")
      .where("email", "in", [syntheticSignIn.email, appReview.email])
      .execute();
  });

  it("starts a sign-in page left open past its expiry again, for every provider, never showing JSON", async () => {
    const appReview = {
      email: "appreview@opensteer.com",
      password: "review-test-password-with-at-least-24-characters",
    };
    const auth = createControlPlaneAuth(database, {
      ...config,
      appReview,
      apple: { clientId: "com.opensteer.test.web", clientSecret: "unused" },
    });
    const server = await createControlPlaneServer({
      appReviewSignIn: true,
      appleSignIn: {
        clientId: "com.opensteer.test.web",
        keyId: "ABCDE12345",
        privateKeyPem: "unused before the provider is called",
        teamId: "TEAM123456",
      },
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    const post = (path: string, fields: Record<string, string>) =>
      server.inject({
        method: "POST",
        url: path,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: publicOrigin.origin,
        },
        payload: new URLSearchParams(fields).toString(),
      });
    try {
      const page = await beginAuthorization(server, "", "login consent");
      page.searchParams.delete("test_verifier");
      const signed = page.search.slice(1);
      const original = new URLSearchParams(signed);
      for (const name of ["sig", "exp", "ba_iat", "ba_pl", "ba_param"]) original.delete(name);
      // The page stays open past the five minutes its signed query lasts.
      vi.useFakeTimers({ now: Date.now() + 5 * 60_000 + 1_000, toFake: ["Date"] });
      for (const [path, fields] of [
        ["/sign-in/app-review", appReview],
        ["/sign-in/google", {}],
        ["/sign-in/apple", {}],
      ] as const) {
        const late = await post(path, { ...fields, oauth_query: signed });
        expect(late.statusCode, `${path}: ${late.body}`).toBe(303);
        expect(late.body).not.toContain("invalid_signature");
        const restart = new URL(String(late.headers.location), publicOrigin);
        expect(restart.pathname).toBe("/api/auth/oauth2/authorize");
        expect(restart.searchParams.toString()).toBe(original.toString());
        // Authorize takes the original request again and hands out a fresh sign-in.
        const again = await server.inject({
          headers: { accept: "application/json" },
          method: "GET",
          url: restart.pathname + restart.search,
        });
        expect(again.statusCode, again.body).toBe(200);
        const fresh = new URL(String(again.json<{ url?: unknown }>().url), publicOrigin);
        expect(fresh.pathname).toBe(page.pathname);
        expect(Number(fresh.searchParams.get("exp"))).toBeGreaterThan(Date.now() / 1000);
      }
      // A query with no request in it to start again: the page that says so.
      const unreadable = await post("/sign-in/google", { oauth_query: "sig=invalid&exp=1" });
      expect(unreadable.statusCode).toBe(400);
      expect(unreadable.headers["content-type"]).toContain("text/html");
      expect(unreadable.body).toContain("This sign-in page expired");
      expect(unreadable.body).not.toContain("invalid_signature");
    } finally {
      vi.useRealTimers();
      await server.close();
    }
  });

  it("sends the provider chosen in the app straight to its sign-in, drawing no page of choices", async () => {
    const auth = createControlPlaneAuth(database, {
      ...config,
      apple: { clientId: "com.opensteer.test.web", clientSecret: "minted-client-secret" },
    });
    const server = await createControlPlaneServer({
      appleSignIn: {
        clientId: "com.opensteer.test.web",
        keyId: "ABCDE12345",
        privateKeyPem: "unused before the provider is called",
        teamId: "TEAM123456",
      },
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      for (const [provider, origin, clientId] of [
        ["google", "https://accounts.google.com", "test-google-client"],
        ["apple", "https://appleid.apple.com", "com.opensteer.test.web"],
      ] as const) {
        const page = await beginAuthorization(server, "", "consent", undefined, undefined, {
          prompt: "login",
          provider,
        });
        page.searchParams.delete("test_verifier");
        expect(page.pathname).toBe("/sign-in");
        expect(page.searchParams.get("provider")).toBe(provider);
        const chosen = await server.inject({ method: "GET", url: page.pathname + page.search });
        expect(chosen.statusCode, chosen.body).toBe(302);
        expect(chosen.headers["cache-control"]).toBe("no-store");
        expect(chosen.headers["set-cookie"]).toBeTruthy();
        const signIn = new URL(String(chosen.headers.location));
        expect(signIn.origin).toBe(origin);
        expect(signIn.searchParams.get("client_id")).toBe(clientId);
      }
    } finally {
      await server.close();
    }
  });

  it("offers only email without Google and recovers a stale Google form without losing the return", async () => {
    const appReview = { email: "reviewer@example.test", password: "test-only-reviewer-password" };
    const auth = createControlPlaneAuth(database, {
      publicOrigin,
      authSecret: config.authSecret,
      appReview,
    });
    const server = await createControlPlaneServer({
      appReviewSignIn: true,
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      portalSessions: new PortalSessionStore(database),
      publicOrigin,
      store,
    });
    const returnTo = `${publicOrigin.origin}/v1/oauth-broker/launch/hoa_${crypto.randomUUID()}?ticket=${"t".repeat(43)}`;
    const headers = {
      origin: publicOrigin.origin,
      "content-type": "application/x-www-form-urlencoded",
    };
    try {
      const welcome = await server.inject({
        url: "/",
        headers: { host: config.portalOrigin.host },
      });
      expect(welcome.body).toContain('href="/auth/sign-in">Sign in with email');
      expect(welcome.body).not.toContain("provider=google");
      const page = await server.inject({ url: "/sign-in?login_hint=google" });
      expect(page.body).not.toContain("/sign-in/google");
      expect(page.body).not.toContain("Continue with Google");
      expect(page.body).toContain('action="/sign-in/app-review"');
      const choice = await server.inject({ url: "/sign-in?provider=google&state=preserved" });
      expect(choice.statusCode).toBe(200);
      expect(choice.headers.location).toBeUndefined();
      expect(choice.body).toContain(
        'name="oauth_query" value="provider=google&amp;state=preserved"',
      );
      expect(choice.body).toContain('action="/sign-in/app-review"');
      expect(choice.body).not.toContain("Google");
      for (const method of ["google", "apple"]) {
        const unavailable = await server.inject({ url: "/sign-in/" + method });
        expect(unavailable.statusCode).toBe(404);
        expect(unavailable.body).toContain("This sign-in method isn’t available");
        expect(unavailable.body).toContain('href="/sign-in">Back to sign in');
      }
      const stale = {
        method: "POST",
        url: "/sign-in/google",
        payload: new URLSearchParams({ return_to: returnTo, switch_account: "1" }).toString(),
      } as const;
      const refused = await server.inject({ ...stale, headers });
      expect(refused.statusCode).toBe(404);
      expect(refused.headers["content-type"]).toContain("text/html");
      expect(refused.headers["set-cookie"]).toBeUndefined();
      expect(refused.body).toContain("This sign-in method isn’t available");
      const back = refused.body.match(/href="(\/sign-in\?[^"]+)">Back to sign in/u)?.[1];
      expect(back).toBe("/sign-in?" + new URLSearchParams({ return_to: returnTo }));
      const again = await server.inject({ url: back! });
      expect(again.body).toContain(`name="return_to" value="${returnTo}"`);
      expect(again.body).not.toContain("/sign-in/google");
      const sibling = await server.inject({
        ...stale,
        headers: { ...headers, origin: "https://evil.browser.opensteer.com" },
      });
      expect(sibling.statusCode).toBe(403);
      const signedIn = await server.inject({
        method: "POST",
        url: "/sign-in/app-review",
        headers,
        payload: new URLSearchParams({ ...appReview, return_to: returnTo }).toString(),
      });
      expect(signedIn.statusCode).toBe(302);
      expect(signedIn.headers.location).toBe(returnTo);
    } finally {
      await server.close();
      await database.deleteFrom("users").where("email", "=", appReview.email).execute();
    }
  });

  it("admits only the configured App Review credentials into a normal Account session", async () => {
    const appReview = {
      email: "appreview@opensteer.com",
      password: "review-test-password-with-at-least-24-characters",
    };
    const auth = createControlPlaneAuth(database, { ...config, appReview });
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      appReviewSignIn: true,
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    const signIn = (
      fields: Record<string, string>,
      origin = publicOrigin.origin,
      navigate = false,
    ) =>
      server.inject({
        method: "POST",
        url: "/sign-in/app-review",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin,
          ...(navigate
            ? { accept: "text/html", "sec-fetch-mode": "navigate", "sec-fetch-site": "same-origin" }
            : {}),
        },
        payload: new URLSearchParams({ ...appReview, ...fields }).toString(),
      });
    try {
      // The sign-in page folds the reviewer's form under "Sign in with email", carrying the same
      // request, both to sign in and to confirm it's them (Delete Account asks for a fresh sign-in,
      // `max_age=0`). Every app sign-in sends `prompt=login`, a first one too: that alone signs in.
      for (const [prompt, title] of [
        ["", "Sign in to Opensteer"],
        ["&prompt=login", "Sign in to Opensteer"],
        ["&prompt=login&max_age=0", "Confirm it’s you"],
      ] as const) {
        const page = await server.inject({
          method: "GET",
          url: `/sign-in?client_id=c&state=s${prompt}`,
        });
        expect(page.statusCode).toBe(200);
        expect(page.body).toContain(title);
        expect(page.body).toMatch(
          /<details class="fold"><summary>.*Sign in with email<\/summary>/u,
        );
        expect(page.body).toContain(
          `<form class="form providers" method="post" action="/sign-in/app-review"><input type="hidden" name="oauth_query" value="client_id=c&amp;state=s${prompt.replaceAll("&", "&amp;")}">`,
        );
      }
      // The same form at its own address.
      const reviewer = await server.inject({
        method: "GET",
        url: "/sign-in/app-review?client_id=c&state=s",
      });
      expect(reviewer.statusCode).toBe(200);
      expect(reviewer.body).toContain('action="/sign-in/app-review"');
      expect(reviewer.body).toContain('value="client_id=c&amp;state=s"');
      expect(reviewer.body).not.toContain('action="/sign-in/google"');
      const wrongPassword = await signIn({ password: "wrong" });
      expect(wrongPassword.statusCode).toBe(401);
      expect(wrongPassword.body).toContain("Email or password is incorrect.");
      expect(wrongPassword.body).toContain('action="/sign-in/app-review"');
      expect((await signIn({ email: "another@example.test" })).statusCode).toBe(401);
      expect((await signIn({}, "https://attacker.test.invalid")).statusCode).toBe(403);
      const direct = await auth.handler(
        new Request(new URL("/api/auth/sign-in/app-review", publicOrigin), {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://attacker.test.invalid" },
          body: JSON.stringify({ ...appReview, callbackURL: publicOrigin.origin }),
        }),
      );
      expect(direct.status).toBe(403);
      // A query that does not verify starts authorization again, which refuses
      // what a fresh request with it would be refused.
      const forged = await signIn({ oauth_query: "client_id=forged&sig=invalid" });
      expect(forged.statusCode).toBe(303);
      const forgedRestart = new URL(String(forged.headers.location), publicOrigin);
      expect(forgedRestart.pathname).toBe("/api/auth/oauth2/authorize");
      expect(forgedRestart.searchParams.toString()).toBe("client_id=forged");
      expect(
        (await server.inject({ method: "GET", url: forgedRestart.pathname + forgedRestart.search }))
          .statusCode,
      ).toBe(400);
      expect(
        await database
          .selectFrom("users")
          .select("id")
          .where("email", "!=", `owner-${accountId}@example.test`)
          .execute(),
      ).toEqual([]);

      for (const path of ["/sign-in/email", "/sign-up/email"]) {
        const refused = await server.inject({
          method: "POST",
          url: `/api/auth${path}`,
          headers: { "content-type": "application/json", origin: publicOrigin.origin },
          payload: { ...appReview, name: "Unwanted signup" },
        });
        expect(refused.statusCode).toBe(404);
      }

      const authorization = await beginAuthorization(server, "", "login consent");
      const verifier = authorization.searchParams.get("test_verifier")!;
      authorization.searchParams.delete("test_verifier");
      const signedIn = await signIn({
        email: " APPREVIEW@OPENSTEER.COM ",
        oauth_query: authorization.search.slice(1),
      });
      expect(signedIn.statusCode, signedIn.body).toBe(302);
      const cookies = [signedIn.headers["set-cookie"]]
        .flat()
        .filter((value): value is string => typeof value === "string");
      const sessionCookie = cookies.find((cookie) =>
        cookie.startsWith("__Secure-__Host-opensteer.account="),
      );
      expect(sessionCookie).toBeTruthy();
      expect(sessionCookie).toContain("HttpOnly");
      expect(sessionCookie).toContain("Secure");
      expect(sessionCookie).toContain("SameSite=Lax");
      const cookie = sessionCookie!.split(";")[0]!;
      const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
      expect(session?.user).toMatchObject({ email: appReview.email, emailVerified: true });
      const reviewerId = ControlPlaneAccountIdSchema.parse(session!.user.id);
      await expect(
        authenticator.authenticate(new Headers({ cookie }), { fresh: true }),
      ).resolves.toMatchObject({ accountId: reviewerId, kind: "session" });
      const consent = new URL(String(signedIn.headers.location), publicOrigin);
      expect(consent.pathname).toBe("/consent");
      consent.searchParams.set("test_verifier", verifier);
      const tokens = await consentAndExchange(server, cookie, consent);
      await expect(
        authenticator.authenticate(new Headers({ authorization: `Bearer ${tokens.accessToken}` })),
      ).resolves.toMatchObject({ accountId: reviewerId, kind: "bearer" });

      const browserAuthorization = await beginAuthorization(server, "", "login consent");
      browserAuthorization.searchParams.delete("test_verifier");
      const browserSignIn = await signIn(
        { oauth_query: browserAuthorization.search.slice(1) },
        publicOrigin.origin,
        true,
      );
      expect(browserSignIn.statusCode, browserSignIn.body).toBe(302);
      expect(new URL(String(browserSignIn.headers.location), publicOrigin).pathname).toBe(
        "/consent",
      );

      const returnTo = `${publicOrigin.origin}/v1/oauth-broker/launch/hoa_${crypto.randomUUID()}?ticket=${"t".repeat(43)}`;
      const hosted = await signIn({ return_to: returnTo });
      expect(hosted.statusCode, hosted.body).toBe(302);
      expect(hosted.headers.location).toBe(returnTo);
      expect(
        await database
          .selectFrom("users")
          .select("id")
          .where("email", "=", appReview.email)
          .execute(),
      ).toHaveLength(1);

      // Resetting a stale counter also makes Better Auth prune the other expired counters.
      await database.updateTable("authRateLimits").set({ lastRequest: 0 }).execute();
      for (let attempt = 0; attempt < 30; attempt += 1) {
        expect((await signIn({ password: "wrong" })).statusCode).toBe(401);
      }
      expect((await signIn({})).statusCode).toBe(429);
      expect(
        await database
          .selectFrom("authRateLimits")
          .select("id")
          .where("lastRequest", "=", "0")
          .execute(),
      ).toEqual([]);
    } finally {
      await server.close();
    }

    await database.deleteFrom("users").where("email", "=", appReview.email).execute();
    const offAuth = createControlPlaneAuth(database, config);
    const off = await createControlPlaneServer({
      auth: offAuth,
      authenticator: new ControlPlaneAuthenticator(offAuth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      for (const url of ["/sign-in", "/sign-in?client_id=c&state=s&prompt=login"]) {
        const page = await off.inject({ method: "GET", url });
        expect(page.statusCode).toBe(200);
        expect(page.body).not.toContain("Sign in with email");
        expect(page.body).not.toContain("app-review");
      }
      expect((await off.inject({ method: "GET", url: "/sign-in/app-review" })).statusCode).toBe(
        404,
      );
      for (const url of ["/sign-in/app-review", "/api/auth/sign-in/app-review"]) {
        const refused = await off.inject({
          method: "POST",
          url,
          headers: { "content-type": "application/json", origin: publicOrigin.origin },
          payload: appReview,
        });
        expect(refused.statusCode).toBe(404);
      }
      expect(
        await database
          .selectFrom("users")
          .select("id")
          .where("email", "=", appReview.email)
          .execute(),
      ).toEqual([]);
    } finally {
      await off.close();
    }
  });

  it("persists authTime, requires prompt=login step-up, and preserves it across rotation", async () => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const staleSession = await sessionCookie(auth, accountId);
      const staleAuthenticationTime = new Date(
        Date.now() - freshAccountSessionMilliseconds - 60_000,
      );
      await database
        .updateTable("authSessions")
        .set({ createdAt: staleAuthenticationTime })
        .where("id", "=", staleSession.sessionId)
        .executeTakeFirstOrThrow();

      const stalePage = await beginAuthorization(server, staleSession.cookie, "consent", "900");
      expect(stalePage.pathname).toBe("/sign-in");
      const staleTokens = await authorizeAndExchange(server, staleSession.cookie, "consent");
      const staleRefresh = await database
        .selectFrom("oauthRefreshToken")
        .select(["authTime", "revoked", "sessionId"])
        .where("sessionId", "=", staleSession.sessionId)
        .executeTakeFirstOrThrow();
      expect(staleRefresh.authTime?.getTime()).toBe(staleAuthenticationTime.getTime());
      expect(staleRefresh.revoked).toBeNull();
      await expect(
        authenticator.authenticate(
          new Headers({ authorization: `Bearer ${staleTokens.accessToken}` }),
          { fresh: true, scope: "account:delete" },
        ),
      ).rejects.toMatchObject({ code: "recent_sign_in_required" });
      await expect(
        authenticator.authenticate(new Headers({ cookie: staleSession.cookie }), { fresh: true }),
      ).rejects.toMatchObject({ code: "recent_sign_in_required" });

      const stepUp = await beginAuthorization(server, staleSession.cookie, "login consent");
      expect(stepUp.pathname).toBe("/sign-in");
      expect(stepUp.searchParams.get("prompt")).toBe("login consent");

      const freshSession = await sessionCookie(auth, accountId);
      const freshTokens = await consentAndExchange(server, freshSession.cookie, stepUp);
      const freshRefresh = await database
        .selectFrom("oauthRefreshToken")
        .select(["authTime", "revoked", "sessionId"])
        .where("sessionId", "=", freshSession.sessionId)
        .executeTakeFirstOrThrow();
      expect(freshRefresh.authTime?.getTime()).toBe(freshSession.createdAt.getTime());
      expect(freshRefresh.revoked).toBeNull();
      await expect(
        authenticator.authenticate(
          new Headers({ authorization: `Bearer ${freshTokens.accessToken}` }),
          { fresh: true, scope: "account:delete" },
        ),
      ).resolves.toMatchObject({ accountId, kind: "bearer" });
      await expect(
        authenticator.authenticate(new Headers({ cookie: freshSession.cookie }), { fresh: true }),
      ).resolves.toMatchObject({ accountId, kind: "session" });

      const revoke = await server.inject({
        headers: { "content-type": "application/x-www-form-urlencoded" },
        method: "POST",
        payload: new URLSearchParams({
          client_id: opensteerDesktopOAuthClientId,
          resource: publicOrigin.origin,
          token: staleTokens.refreshToken,
          token_type_hint: "refresh_token",
        }).toString(),
        url: "/api/auth/oauth2/revoke",
      });
      expect(revoke.statusCode, revoke.body).toBe(200);
      const staleAfterStepUp = await database
        .selectFrom("oauthRefreshToken")
        .select(["authTime", "revoked"])
        .where("sessionId", "=", staleSession.sessionId)
        .executeTakeFirstOrThrow();
      expect(staleAfterStepUp.authTime?.getTime()).toBe(staleAuthenticationTime.getTime());
      expect(staleAfterStepUp.revoked).toBeInstanceOf(Date);

      const rotated = await refreshTokens(server, freshTokens.refreshToken);
      const activeFreshRefresh = await database
        .selectFrom("oauthRefreshToken")
        .select(["authTime", "revoked"])
        .where("sessionId", "=", freshSession.sessionId)
        .where("revoked", "is", null)
        .executeTakeFirstOrThrow();
      expect(activeFreshRefresh.authTime?.getTime()).toBe(freshSession.createdAt.getTime());
      await expect(
        authenticator.authenticate(
          new Headers({ authorization: `Bearer ${rotated.accessToken}` }),
          {
            fresh: true,
            scope: "account:delete",
          },
        ),
      ).resolves.toMatchObject({ accountId, kind: "bearer" });
    } finally {
      await server.close();
    }
  });

  it("returns a re-login redirect when consent cannot satisfy prompt=login", async () => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const session = await sessionCookie(auth, accountId);
      await database
        .updateTable("authSessions")
        .set({ createdAt: new Date(Date.now() - 901_000) })
        .where("id", "=", session.sessionId)
        .execute();
      const page = await beginAuthorization(server, session.cookie, "login consent");
      expect(page.pathname).toBe("/sign-in");
      page.searchParams.delete("test_verifier");
      const response = await server.inject({
        method: "POST",
        url: "/consent",
        headers: {
          cookie: session.cookie,
          origin: publicOrigin.origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams({
          decision: "accept",
          oauth_query: page.search.slice(1),
        }).toString(),
      });
      expect(response.statusCode, response.body).toBe(302);
      const redirect = new URL(String(response.headers.location));
      expect(redirect.origin).toBe(publicOrigin.origin);
      expect(redirect.pathname).toBe("/sign-in");
    } finally {
      await server.close();
    }
  });

  it.each([
    "brief",
    "suspended",
    "browser signed out",
    "different operation",
    "missing operation",
    "legacy grant without code",
    "unreadable result",
    "legacy",
    "expired",
    "concurrent",
    "write failure",
    "unrelated conflict",
    "repeated",
  ] as const)("handles an interrupted mobile renewal (%s)", async (scenario) => {
    // Signing may itself need the pool. Holding a transaction across signing
    // would starve a busy pool, which a single connection reproduces reliably.
    const single =
      scenario === "repeated"
        ? createControlPlaneDatabase({
            connectionString: databaseUrl!,
            maxConnections: 1,
            connectionTimeoutMs: 2_000,
          })
        : undefined;
    const auth = createControlPlaneAuth(single ?? database, config);
    const server = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const session = await sessionCookie(auth, accountId);
      const page = await beginAuthorization(
        server,
        session.cookie,
        "consent",
        undefined,
        opensteerMobileClient,
      );
      const initial = await consentAndExchange(server, session.cookie, page, opensteerMobileClient);
      const operation = scenario === "legacy" ? undefined : randomBytes(32).toString("base64url");
      const renew = (id: string | undefined) =>
        requestRefresh(server, initial.refreshToken, opensteerMobileClient, id);
      if (scenario === "repeated") {
        let current = initial.refreshToken;
        for (let i = 0; i < 12; i++) {
          const reply = await requestRefresh(
            server,
            current,
            opensteerMobileClient,
            randomBytes(32).toString("base64url"),
          );
          expect(reply.statusCode).toBe(200);
          current = reply.json().refresh_token;
        }
        const receipts = await database
          .selectFrom("oauthRefreshToken")
          .select(["revoked", "rotationReplayFor"])
          .where("rotationReplayResponse", "is not", null)
          .execute();
        expect(receipts).toEqual([{ revoked: null, rotationReplayFor: expect.any(String) }]);
        return;
      }
      if (scenario === "concurrent") {
        const replies = await Promise.all([renew(operation), renew(operation)]);
        // The second caller may be asked to retry, but must never be signed out.
        const statuses = replies.map((reply) => reply.statusCode);
        expect(statuses).toContain(200);
        expect(statuses.every((code) => code === 200 || code === 503)).toBe(true);
        expect((await renew(operation)).statusCode).toBe(200);
        return;
      }
      if (scenario === "write failure") {
        // A failed write of the result must also roll back the rotation.
        await sql`alter table oauth_refresh_token add constraint test_renewal_interruption
            check (rotation_replay_response is null)`.execute(database);
        try {
          const failed = await renew(operation);
          expect(failed.statusCode).toBeGreaterThanOrEqual(500);
        } finally {
          await sql`alter table oauth_refresh_token drop constraint test_renewal_interruption`.execute(
            database,
          );
        }
        expect((await renew(operation)).statusCode).toBe(200);
        return;
      }
      if (scenario === "unrelated conflict") {
        // Only a successor already written for this token asks the phone to retry. Any other
        // unique violation fails as itself, so it can be diagnosed.
        await sql`create unique index test_renewal_unrelated
            on oauth_refresh_token (client_id, user_id) where revoked is null`.execute(database);
        try {
          const failed = await renew(operation);
          expect(failed.statusCode, failed.body).toBe(500);
          expect(failed.body).not.toContain("temporarily_unavailable");
        } finally {
          await sql`drop index test_renewal_unrelated`.execute(database);
        }
        expect((await renew(operation)).statusCode).toBe(200);
        return;
      }
      if (scenario === "legacy grant without code")
        await database
          .updateTable("oauthRefreshToken")
          .set({ authorizationCodeId: null })
          .execute();
      // Simulate a completed renewal whose response never made it to the phone.
      const lost = await renew(operation);
      expect(lost.statusCode).toBe(200);
      if (scenario === "unreadable result")
        await database
          .updateTable("oauthRefreshToken")
          .set({ rotationReplayResponse: "damaged" })
          .where("rotationReplayFor", "is not", null)
          .execute();
      if (scenario === "expired") {
        expect(await store.purgeExpiredRenewals()).toBe(0);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
        expect(await store.purgeExpiredRenewals()).toBe(1);
      }
      // Signing the browser out leaves the phone's grant, so its renewal still recovers.
      if (scenario === "browser signed out") {
        const signOut = await server.inject({
          method: "POST",
          url: "/sign-out",
          headers: { cookie: session.cookie, origin: publicOrigin.origin },
        });
        expect(signOut.statusCode).toBe(303);
      }
      if (scenario === "suspended") {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 35 * 60_000);
      }
      // A refused recovery must retire its own login. A separate login on the
      // same account must keep working when the grant has a code identifier.
      const isolated =
        scenario === "different operation" ||
        scenario === "missing operation" ||
        scenario === "unreadable result";
      const other = isolated ? await sessionCookie(auth, accountId) : undefined;
      if (other) {
        const page = await beginAuthorization(
          server,
          other.cookie,
          "consent",
          undefined,
          opensteerMobileClient,
        );
        await consentAndExchange(server, other.cookie, page, opensteerMobileClient);
      }
      const retryId =
        scenario === "different operation" || scenario === "legacy grant without code"
          ? randomBytes(32).toString("base64url")
          : operation;
      const resumed = await renew(scenario === "missing operation" ? undefined : retryId);
      if (scenario !== "brief" && scenario !== "suspended" && scenario !== "browser signed out") {
        expect(resumed.statusCode).toBe(400);
        const live = await database
          .selectFrom("oauthRefreshToken")
          .select("sessionId")
          .where("revoked", "is", null)
          .execute();
        expect(live.length).toBe(other ? 1 : 0);
        if (other) expect(live[0]?.sessionId === other.sessionId).toBe(true);
        return;
      }
      expect(resumed.statusCode).toBe(200);
      const body = resumed.json<{ expires_in: number; refresh_token: string }>();
      expect(body.refresh_token === lost.json().refresh_token).toBe(true);
      if (scenario === "suspended") expect(body.expires_in).toBe(0);
      else expect(body.expires_in).toBeGreaterThan(0);
      const next = await requestRefresh(
        server,
        body.refresh_token,
        opensteerMobileClient,
        randomBytes(32).toString("base64url"),
      );
      expect(next.statusCode).toBe(200);
      expect(next.json().expires_in).toBeGreaterThan(0);
      expect((await renew(operation)).statusCode).toBe(400);
    } finally {
      vi.useRealTimers();
      await server.close();
      await single?.destroy();
    }
  });

  it("revokes exactly the native grant, including its JWTs before and after rotation", async () => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const first = await sessionCookie(auth, accountId);
      const other = await sessionCookie(auth, accountId);
      const original = await authorizeAndExchange(server, first.cookie, "consent");
      // Simulate the short-lived JWTs already in circulation during deployment.
      const legacy = await auth.api.signJWT({
        body: {
          payload: {
            iss: publicOrigin.origin,
            aud: publicOrigin.origin,
            azp: opensteerDesktopOAuthClientId,
            iat: Math.floor(Date.now() / 1_000),
            sid: first.sessionId,
            sub: accountId,
            scope: "deployments:read deployments:write",
          },
        },
      });
      const previous = { accessToken: legacy.token };
      const current = await refreshTokens(server, original.refreshToken);
      const replacement = await authorizeAndExchange(server, first.cookie, "consent");
      const second = await authorizeAndExchange(server, other.cookie, "consent");
      const headers = (token: string) => ({ authorization: `Bearer ${token}` });
      const directory = (token: string) =>
        server.inject({ method: "GET", url: "/v1/account/deployments", headers: headers(token) });
      const revoke = (
        token: string,
        clientId: string = opensteerDesktopOAuthClientId,
        secret?: string,
      ) =>
        server.inject({
          method: "POST",
          url: "/api/auth/oauth2/revoke",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          payload: new URLSearchParams({
            client_id: clientId,
            ...(secret ? { client_secret: secret } : {}),
            token,
            token_type_hint: "refresh_token",
          }).toString(),
        });
      // RFC 7009 success alone says nothing about token ownership.
      expect((await revoke(randomBytes(32).toString("base64url"))).statusCode).toBe(400);
      expect((await revoke(current.refreshToken, opensteerMobileClient.clientId)).statusCode).toBe(
        200,
      );
      expect([400, 401]).toContain((await revoke(current.refreshToken, "unregistered")).statusCode);
      expect([400, 401]).toContain(
        (await revoke(current.refreshToken, opensteerDesktopOAuthClientId, "invalid")).statusCode,
      );
      for (const { accessToken } of [original, current, replacement, second, previous]) {
        const response = await directory(accessToken);
        expect(response.statusCode, response.body).toBe(200);
        await expect(
          authenticator.authenticate(new Headers(headers(accessToken)), { signedInAt: true }),
        ).resolves.toMatchObject({ accountId, signedInAt: expect.any(Date) });
      }
      // Signing out with the pre-rotation refresh token (e.g. after a lost refresh
      // response) still revokes its live successor and JWTs without touching other logins.
      const revocations = await Promise.all([
        revoke(original.refreshToken),
        revoke(current.refreshToken),
      ]);
      expect(revocations.map((reply) => reply.statusCode)).toEqual([200, 200]);
      for (const { accessToken } of [original, current, previous]) {
        expect((await directory(accessToken)).statusCode).toBe(401);
        // Its browser session still stands, so only the app's revoked grant refuses it, and it
        // does however the token is sent.
        expect(await userInfoEveryWay(server, accessToken)).toEqual({
          bare: 401,
          bearer: 401,
          form: 401,
          lowercase: 401,
        });
        const dpop = await server.inject({
          headers: { authorization: `DPoP ${accessToken}` },
          method: "GET",
          url: "/api/auth/oauth2/userinfo",
        });
        expect(dpop.json()).toEqual({
          error: "invalid_token",
          error_description: "The access token is not valid",
        });
        const grant = await server.inject({
          method: "POST",
          url: `/v1/account/deployments/dep_${crypto.randomUUID()}/personal-session-grants`,
          headers: headers(accessToken),
          payload: {},
        });
        expect(grant.statusCode, grant.body).toBe(401);
        expect(grant.json()).toMatchObject({ error: { code: "unauthorized" } });
      }
      expect((await revoke(current.refreshToken)).statusCode).toBe(200);
      expect((await requestRefresh(server, current.refreshToken)).statusCode).toBe(400);
      for (const { accessToken, refreshToken } of [replacement, second]) {
        expect((await directory(accessToken)).statusCode).toBe(200);
        expect(await userInfoEveryWay(server, accessToken)).toEqual({
          bare: 200,
          bearer: 200,
          form: 200,
          lowercase: 200,
        });
        expect((await requestRefresh(server, refreshToken)).statusCode).toBe(200);
      }
      await database
        .updateTable("oauthRefreshToken")
        .set({ authTime: null })
        .where("sessionId", "=", other.sessionId)
        .execute();
      expect((await directory(second.accessToken)).statusCode).toBe(200);
      await expect(
        authenticator.authenticate(new Headers(headers(second.accessToken)), { signedInAt: true }),
      ).rejects.toMatchObject({ code: "unauthorized" });
      await database
        .updateTable("oauthRefreshToken")
        .set({ expiresAt: new Date(0) })
        .where("sessionId", "=", other.sessionId)
        .execute();
      expect((await directory(second.accessToken)).statusCode).toBe(401);
      for (const { cookie } of [first, other])
        await expect(authenticator.authenticate(new Headers({ cookie }))).resolves.toMatchObject({
          accountId,
          kind: "session",
        });
    } finally {
      await server.close();
    }
  });

  it("keeps Desktop rotation atomic and isolates concurrent refresh/sign-out from other logins", async () => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const desktopA = await sessionCookie(auth, accountId);
      const desktopB = await sessionCookie(auth, accountId);
      const loginA = await authorizeAndExchange(server, desktopA.cookie, "consent");
      const loginB = await authorizeAndExchange(server, desktopB.cookie, "consent");
      const directory = (token: string) =>
        server.inject({
          method: "GET",
          url: "/v1/account/deployments",
          headers: { authorization: `Bearer ${token}` },
        });
      const revoke = (token: string) =>
        server.inject({
          method: "POST",
          url: "/api/auth/oauth2/revoke",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          payload: new URLSearchParams({
            client_id: opensteerDesktopOAuthClientId,
            token,
            token_type_hint: "refresh_token",
          }).toString(),
        });

      // 1a. Signing failure during Desktop rotation never consumes the previous grant.
      const savedKeys = await database
        .selectFrom("authJwks")
        .select(["id", "privateKey"])
        .execute();
      expect(savedKeys.length).toBeGreaterThan(0);
      await database.updateTable("authJwks").set({ privateKey: "corrupted-key" }).execute();
      try {
        const failedSign = await requestRefresh(server, loginA.refreshToken);
        expect(failedSign.statusCode).toBeGreaterThanOrEqual(500);
      } finally {
        for (const row of savedKeys) {
          await database
            .updateTable("authJwks")
            .set({ privateKey: row.privateKey })
            .where("id", "=", row.id)
            .execute();
        }
      }
      expect((await directory(loginA.accessToken)).statusCode).toBe(200);

      // 1b. Failed successor insert rolls back Desktop rotation cleanly: the
      //     previous grant stays active and its access/refresh tokens still work.
      await sql`alter table oauth_refresh_token add constraint test_desktop_rotation_fail
        check (revoked is not null) not valid`.execute(database);
      try {
        const failed = await requestRefresh(server, loginA.refreshToken);
        expect(failed.statusCode).toBeGreaterThanOrEqual(500);
      } finally {
        await sql`alter table oauth_refresh_token drop constraint test_desktop_rotation_fail`.execute(
          database,
        );
      }
      expect((await directory(loginA.accessToken)).statusCode).toBe(200);

      // 2. Concurrent Account API reads during ordinary Desktop rotation never see a 401 gap.
      const [rotatedResponse, ...reads] = await Promise.all([
        requestRefresh(server, loginA.refreshToken),
        ...Array.from({ length: 8 }, () => directory(loginA.accessToken)),
      ]);
      expect(rotatedResponse.statusCode).toBe(200);
      expect(reads.map((reply) => reply.statusCode)).toEqual(Array(8).fill(200));
      const rotatedA = rotatedResponse.json<{ access_token: string; refresh_token: string }>();

      // 3. Concurrent refresh + explicit sign-out on Desktop A always succeeds
      //    for revocation and never invalidates Desktop B.
      const [concurrentRefresh, concurrentRevoke] = await Promise.all([
        requestRefresh(server, rotatedA.refresh_token),
        revoke(rotatedA.refresh_token),
      ]);
      expect([200, 400]).toContain(concurrentRefresh.statusCode);
      expect(concurrentRevoke.statusCode).toBe(200);
      // If rotation committed after revoke's transaction, a subsequent revoke using
      // either the pre-rotation or successor token still ends Desktop A cleanly.
      if (concurrentRefresh.statusCode === 200) {
        const winner = concurrentRefresh.json<{ refresh_token: string }>();
        expect((await revoke(rotatedA.refresh_token)).statusCode).toBe(200);
        expect((await requestRefresh(server, winner.refresh_token)).statusCode).toBe(400);
      } else {
        expect((await requestRefresh(server, rotatedA.refresh_token)).statusCode).toBe(400);
      }
      expect((await directory(rotatedA.access_token)).statusCode).toBe(401);
      expect((await directory(loginB.accessToken)).statusCode).toBe(200);
      expect((await requestRefresh(server, loginB.refreshToken)).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("keeps the apps a browser signed in when that browser signs out", async () => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const session = await sessionCookie(auth, accountId);
      const tokens = await authorizeAndExchange(server, session.cookie, "consent");
      const identity = () =>
        authenticator.authenticate(new Headers({ authorization: `Bearer ${tokens.accessToken}` }), {
          signedInAt: true,
        });
      const before = await identity();
      expect(before.nativeGrant).toEqual({
        clientId: opensteerDesktopOAuthClientId,
        authorizationCodeId: expect.any(String),
      });
      const signOut = await server.inject({
        method: "POST",
        url: "/sign-out",
        headers: { cookie: session.cookie, origin: publicOrigin.origin },
      });
      expect(signOut.statusCode, signOut.body).toBe(303);
      // The browser is signed out...
      await expect(
        authenticator.authenticate(new Headers({ cookie: session.cookie })),
      ).rejects.toMatchObject({ code: "unauthorized" });
      // ...and the app keeps its grant, no longer bound to that session.
      expect((await identity()).nativeGrant).toEqual(before.nativeGrant);
      await expect(
        authenticator.authenticate(new Headers({ authorization: `Bearer ${tokens.accessToken}` })),
      ).resolves.toMatchObject({ application: "desktop", kind: "bearer", sessionId: null });
      expect(
        await database
          .selectFrom("oauthRefreshToken")
          .select("sessionId")
          .where("userId", "=", accountId)
          .where("revoked", "is", null)
          .execute(),
      ).toEqual([{ sessionId: null }]);
      const renewed = await requestRefresh(server, tokens.refreshToken);
      expect(renewed.statusCode, renewed.body).toBe(200);
      const renewedAccess = String(renewed.json<{ access_token?: unknown }>().access_token);
      await expect(
        authenticator.authenticate(new Headers({ authorization: `Bearer ${renewedAccess}` })),
      ).resolves.toMatchObject({ application: "desktop", sessionId: null });
      expect((await userInfo(server, renewedAccess)).status).toBe(200);

      // Signing out everywhere ends the app's grant too, and its tokens learn nothing more.
      const everywhere = await server.inject({
        headers: { authorization: `Bearer ${renewedAccess}` },
        method: "DELETE",
        url: "/v1/account/sessions",
      });
      expect(everywhere.statusCode, everywhere.body).toBe(200);
      for (const accessToken of [tokens.accessToken, renewedAccess]) {
        await expect(
          authenticator.authenticate(new Headers({ authorization: `Bearer ${accessToken}` })),
        ).rejects.toMatchObject({ code: "unauthorized" });
        const answer = await userInfo(server, accessToken);
        expect(answer.status).toBe(401);
        expect(answer.body).not.toContain("example");
      }
    } finally {
      await server.close();
    }
  });

  describe("adopting a Home, which asks that Home before it writes", () => {
    const authority = {
      canonicalOrigin: "https://owned-self-host.example",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      hostKeyFingerprint: `sha256:${createHash("sha256").update("home").digest("base64url")}`,
    };
    async function adoptionServer() {
      const auth = createControlPlaneAuth(database, config);
      const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
      const adoptions = new ControlPlaneStore(database, publicOrigin, {
        adoptionCompletionGrantIssuer: { issue: async () => `${"a".repeat(64)}.b.c` as never },
        adoptionOperationCipher: new AdoptionOperationCipher(config.adoptionOperationKey),
        adoptionProofVerifier: {
          verify: async (input) => ({
            account: input.account,
            authority: input.authority,
            authorizedBy: { admissionId: createId("authAdmission") },
            consumedAt: new Date().toISOString(),
            proofId: input.proofId,
          }),
        },
        portalOrigin: config.portalOrigin,
      });
      const server = await createControlPlaneServer({
        auth,
        authenticator,
        connectLifecycle,
        portalOrigin: config.portalOrigin,
        publicOrigin,
        store: adoptions,
      });
      const adopt = (headers: Record<string, string>) =>
        server.inject({
          method: "POST",
          url: "/v1/account/deployment-adoptions",
          headers,
          payload: AdoptExistingDeploymentRequestSchema.parse({
            authority,
            name: "Own server",
            proof: {
              proofCredential: `oap_${crypto.randomUUID().replaceAll("-", "").padEnd(43, "A")}`,
              proofId: `hap_${crypto.randomUUID()}`,
            },
            reachability: "canonical",
          }),
        });
      const session = await sessionCookie(auth, accountId);
      const browser = { cookie: session.cookie, origin: publicOrigin.origin };
      return { adopt, adoptions, authenticator, browser, server, session };
    }
    const waitingForALock = async (backends: number) =>
      vi.waitFor(
        async () => {
          const { rows } = await sql<{ waiting: number }>`
            select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(database);
          expect(rows[0]?.waiting).toBe(backends);
        },
        { interval: 10, timeout: 5_000 },
      );
    /** Adopts again while the Home's row is held, so it stands between its check and its writes. */
    async function pausedAdoption<T>(
      adopt: () => Promise<T>,
      meanwhile: () => Promise<void>,
    ): Promise<T> {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holding = database.transaction().execute(async (transaction) => {
        await transaction
          .selectFrom("deployments")
          .select("id")
          .where("id", "=", authority.deploymentId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const adoption = adopt();
      try {
        await waitingForALock(1);
        await meanwhile();
      } finally {
        release.resolve();
        await holding;
      }
      return adoption;
    }
    const hostCredential = (response: { json: () => unknown }) =>
      `Bearer ${AdoptExistingDeploymentResponseSchema.parse(response.json()).provisioningBundle.hostCredential}`;

    it("lets an app from before 1.7 adopt while the browser that approved it is signed in", async () => {
      const { adopt, authenticator, server, session } = await adoptionServer();
      try {
        const granted = await authorizeAndExchange(server, session.cookie, "consent");
        // A grant approved before 1.7 has no name of its own until that browser signs out.
        await database
          .updateTable("oauthRefreshToken")
          .set({ authorizationCodeId: null })
          .where("userId", "=", accountId)
          .execute();
        const { accessToken } = await refreshTokens(server, granted.refreshToken);
        expect(decodeJwt(accessToken).grant_id).toBeNull();
        const app = { authorization: `Bearer ${accessToken}` };
        await expect(authenticator.authenticate(new Headers(app))).resolves.toMatchObject({
          application: "desktop",
        });
        const adopted = await adopt(app);
        expect(adopted.statusCode, adopted.body).toBe(201);
      } finally {
        await server.close();
      }
    });

    it.each(["the app signs out", "the person signs out everywhere"] as const)(
      "changes nothing when %s between its check and its writes",
      async (ending) => {
        const { adopt, adoptions, browser, server, session } = await adoptionServer();
        try {
          const first = await adopt(browser);
          expect(first.statusCode, first.body).toBe(201);
          const granted = await authorizeAndExchange(server, session.cookie, "consent");
          const again = await pausedAdoption(
            () => adopt({ authorization: `Bearer ${granted.accessToken}` }),
            async () => {
              // Nothing holds the app's grant yet, so its end is answered at once.
              if (ending === "the person signs out everywhere")
                return adoptions.revokeAccountSessions(accountId);
              const revoked = await server.inject({
                method: "POST",
                url: "/api/auth/oauth2/revoke",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                payload: new URLSearchParams({
                  client_id: opensteerDesktopOAuthClientId,
                  token: granted.refreshToken,
                  token_type_hint: "refresh_token",
                }).toString(),
              });
              expect(revoked.statusCode, revoked.body).toBe(200);
            },
          );
          expect(again.statusCode, again.body).toBe(401);
          // The Home keeps the credential it had: nobody was given another.
          await expect(
            adoptions.authenticateHostCredential(hostCredential(first)),
          ).resolves.toMatchObject({ deploymentId: authority.deploymentId });
          expect(
            await database.selectFrom("deploymentAdoptionOperations").select("proofId").execute(),
          ).toHaveLength(1);
        } finally {
          await server.close();
        }
      },
    );

    it("answers a browser's sign-out only after the adoption it came too late for", async () => {
      const { adopt, adoptions, authenticator, browser, server } = await adoptionServer();
      try {
        const first = await adopt(browser);
        expect(first.statusCode, first.body).toBe(201);
        let signOut: Promise<{ readonly statusCode: number }> | undefined;
        const again = await pausedAdoption(
          () => adopt(browser),
          async () => {
            signOut = server
              .inject({ method: "POST", url: "/sign-out", headers: browser })
              .then(({ statusCode }) => ({ statusCode }));
            // The adoption waits for the Home's row, and the sign-out for the adoption.
            await waitingForALock(2);
          },
        );
        expect(again.statusCode, again.body).toBe(201);
        expect((await signOut)?.statusCode).toBe(303);
        await expect(authenticator.authenticate(new Headers(browser))).rejects.toMatchObject({
          code: "unauthorized",
        });
        // Signing out ends sign-ins, never a Home: this one stays the person's, as one adopted a
        // minute earlier does.
        await expect(
          adoptions.authenticateHostCredential(hostCredential(again)),
        ).resolves.toMatchObject({ deploymentId: authority.deploymentId });
      } finally {
        await server.close();
      }
    });
  });

  it("keeps an app grant from before 1.7 when the browser that approved it signs out", async () => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    const bearer = (token: string) =>
      authenticator.authenticate(new Headers({ authorization: `Bearer ${token}` }));
    try {
      const session = await sessionCookie(auth, accountId);
      const granted = await authorizeAndExchange(server, session.cookie, "consent");
      // A grant approved before 1.7 has no name; its tokens carry `grant_id: null`.
      await database
        .updateTable("oauthRefreshToken")
        .set({ authorizationCodeId: null })
        .where("userId", "=", accountId)
        .execute();
      const legacy = await refreshTokens(server, granted.refreshToken);
      expect(decodeJwt(legacy.accessToken)).toMatchObject({
        grant_id: null,
        sid: session.sessionId,
      });
      await expect(bearer(legacy.accessToken)).resolves.toMatchObject({
        application: "desktop",
        sessionId: session.sessionId,
      });

      // Sign-out must lock both the original token and its replacement in order.
      expect(
        await database
          .selectFrom("oauthRefreshToken")
          .select("id")
          .where("sessionId", "=", session.sessionId)
          .execute(),
      ).toHaveLength(2);
      const signOut = await server.inject({
        method: "POST",
        url: "/sign-out",
        headers: { cookie: session.cookie, origin: publicOrigin.origin },
      });
      expect(signOut.statusCode, signOut.body).toBe(303);
      // The database names the grant as its session goes, and the app's token keeps working.
      expect(
        await database
          .selectFrom("oauthRefreshToken")
          .select(["authorizationCodeId", "sessionId"])
          .where("userId", "=", accountId)
          .where("revoked", "is", null)
          .execute(),
      ).toEqual([
        {
          authorizationCodeId: legacyGrantName(opensteerDesktopOAuthClientId, session.sessionId),
          sessionId: null,
        },
      ]);
      await expect(bearer(legacy.accessToken)).resolves.toMatchObject({
        application: "desktop",
        sessionId: null,
        nativeGrant: {
          clientId: opensteerDesktopOAuthClientId,
          authorizationCodeId: legacyGrantName(opensteerDesktopOAuthClientId, session.sessionId),
        },
      });
      // Renewing it mints tokens under that name, and renews again.
      const renewed = await refreshTokens(server, legacy.refreshToken);
      expect(decodeJwt(renewed.accessToken)).toMatchObject({
        grant_id: legacyGrantName(opensteerDesktopOAuthClientId, session.sessionId),
      });
      await expect(bearer(renewed.accessToken)).resolves.toMatchObject({ application: "desktop" });
      expect((await userInfo(server, renewed.accessToken)).status).toBe(200);
      const again = await refreshTokens(server, renewed.refreshToken);

      // The app signing out ends exactly that grant.
      const revoked = await server.inject({
        method: "POST",
        url: "/api/auth/oauth2/revoke",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        payload: new URLSearchParams({
          client_id: opensteerDesktopOAuthClientId,
          token: again.refreshToken,
          token_type_hint: "refresh_token",
        }).toString(),
      });
      expect(revoked.statusCode, revoked.body).toBe(200);
      for (const { accessToken } of [legacy, renewed, again]) {
        await expect(bearer(accessToken)).rejects.toMatchObject({ code: "unauthorized" });
        expect((await userInfo(server, accessToken)).status).toBe(401);
      }
      expect((await requestRefresh(server, again.refreshToken)).statusCode).toBe(400);
    } finally {
      await server.close();
    }
  });

  // The website signs a browser out by ending the Account session behind its portal sign-in;
  // the Account's own sign-out ends that session before better-auth clears the cookie. Both must
  // end what a web client got from that browser, and only that.
  it.each([
    [
      "the Account's own sign-out",
      async (
        server: Awaited<ReturnType<typeof createControlPlaneServer>>,
        session: Awaited<ReturnType<typeof sessionCookie>>,
      ) => {
        const signOut = await server.inject({
          method: "POST",
          url: "/sign-out",
          headers: { cookie: session.cookie, origin: publicOrigin.origin },
        });
        expect(signOut.statusCode, signOut.body).toBe(303);
      },
    ],
    [
      "the website's sign-out",
      async (
        _server: Awaited<ReturnType<typeof createControlPlaneServer>>,
        session: Awaited<ReturnType<typeof sessionCookie>>,
      ) => {
        const portalSessions = new PortalSessionStore(database);
        const signedIn = await portalSessions.signIn({
          accountId,
          accountSessionId: session.sessionId,
        });
        expect(await portalSessions.signOut(signedIn.token)).toBe(true);
      },
    ],
  ])("ends a web client's access with the browser, never the apps', on %s", async (_, signOut) => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const session = await sessionCookie(auth, accountId);
      const app = await authorizeAndExchange(server, session.cookie, "consent");
      const web = await signInWebClient(server, session.cookie);
      // A web client is never given a credential of its own that could outlive the browser.
      expect(web.refreshToken).toBeUndefined();
      expect(
        await database
          .selectFrom("oauthRefreshToken")
          .select("id")
          .where("clientId", "=", portalOAuthClientId)
          .execute(),
      ).toEqual([]);
      await expect(
        authenticator.authenticate(new Headers({ authorization: `Bearer ${web.accessToken}` })),
      ).resolves.toMatchObject({ accountId, sessionId: session.sessionId });
      expect((await userInfo(server, web.accessToken)).status).toBe(200);

      await signOut(server, session);

      await expect(
        authenticator.authenticate(new Headers({ authorization: `Bearer ${web.accessToken}` })),
      ).rejects.toMatchObject({ code: "unauthorized" });
      expect((await userInfo(server, web.accessToken)).status).toBe(401);
      await expect(
        authenticator.authenticate(new Headers({ authorization: `Bearer ${app.accessToken}` })),
      ).resolves.toMatchObject({ application: "desktop", sessionId: null });
      expect((await requestRefresh(server, app.refreshToken)).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it.each([
    [
      "signs out everywhere",
      async (
        server: Awaited<ReturnType<typeof createControlPlaneServer>>,
        desktopAccessToken: string,
      ) => {
        const response = await server.inject({
          headers: { authorization: `Bearer ${desktopAccessToken}` },
          method: "DELETE",
          url: "/v1/account/sessions",
        });
        expect(response.statusCode, response.body).toBe(200);
      },
    ],
    [
      "deletes the account",
      async () => {
        await store.deleteAccount(accountId, await store.beginAccountDeletion(accountId));
      },
    ],
  ])("ends every grant, the apps' included, when the person %s", async (_, end) => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const session = await sessionCookie(auth, accountId);
      const desktop = await authorizeAndExchange(server, session.cookie, "consent");
      const mobile = await consentAndExchange(
        server,
        session.cookie,
        await beginAuthorization(
          server,
          session.cookie,
          "consent",
          undefined,
          opensteerMobileClient,
        ),
        opensteerMobileClient,
      );
      const web = await signInWebClient(server, session.cookie);

      await end(server, desktop.accessToken);

      for (const accessToken of [desktop.accessToken, mobile.accessToken, web.accessToken]) {
        await expect(
          authenticator.authenticate(new Headers({ authorization: `Bearer ${accessToken}` })),
        ).rejects.toMatchObject({ code: "unauthorized" });
      }
      expect((await requestRefresh(server, desktop.refreshToken)).statusCode).not.toBe(200);
      expect(
        (await requestRefresh(server, mobile.refreshToken, opensteerMobileClient)).statusCode,
      ).not.toBe(200);
      await expect(
        authenticator.authenticate(new Headers({ cookie: session.cookie })),
      ).rejects.toMatchObject({ code: "unauthorized" });
    } finally {
      await server.close();
    }
  });

  it.each([
    { where: "everywhere", appKeepsItsGrant: false },
    { where: "of this browser on the website", appKeepsItsGrant: true },
  ])(
    "lets an app's renewal finish, then signs the person out $where",
    async ({ appKeepsItsGrant }) => {
      // The renewal stops once it holds its token. A renewal that took the token before the
      // session would deadlock here with a sign-out that holds the session and waits for the token.
      let armed = false;
      const paused = new Set<string>();
      let reached!: () => void;
      const renewing = new Promise<void>((resolve) => (reached = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const pause: KyselyPlugin = {
        transformQuery({ node, queryId }) {
          if (
            armed &&
            node.kind === "UpdateQueryNode" &&
            /oauth_?refresh_?token/iu.test(JSON.stringify(node.table))
          ) {
            armed = false;
            paused.add(queryId.queryId);
          }
          return node;
        },
        async transformResult({ queryId, result }) {
          if (paused.delete(queryId.queryId)) {
            reached();
            await released;
          }
          return result;
        },
      };
      const auth = createControlPlaneAuth(database.withPlugin(pause), config);
      const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
      const server = await createControlPlaneServer({
        auth,
        authenticator,
        connectLifecycle,
        portalOrigin: config.portalOrigin,
        publicOrigin,
        store,
      });
      try {
        const session = await sessionCookie(auth, accountId);
        const desktop = await authorizeAndExchange(server, session.cookie, "consent");
        const portalSessions = new PortalSessionStore(database);
        const website = await portalSessions.signIn({
          accountId,
          accountSessionId: session.sessionId,
        });
        armed = true;
        const renewal = requestRefresh(server, desktop.refreshToken);
        await withTimeout(renewing, 5_000, {
          timeoutError: () => new Error("The renewal never took its token"),
        });
        const signOut = appKeepsItsGrant
          ? portalSessions.signOut(website.token)
          : store.revokeAccountSessions(accountId);
        // The renewal goes on only once signing out waits for it.
        await vi.waitFor(
          async () => {
            const { rows } = await sql<{ waiting: number }>`
              select count(*)::int as waiting from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'
            `.execute(database);
            expect(rows[0]?.waiting).toBeGreaterThan(0);
          },
          { interval: 10, timeout: 5_000 },
        );
        release();
        const [renewed] = await Promise.all([renewal, signOut]);
        expect(renewed.statusCode, renewed.body).toBe(200);
        expect(await portalSessions.read(website.token)).toBeUndefined();
        await expect(
          authenticator.authenticate(new Headers({ cookie: session.cookie })),
        ).rejects.toMatchObject({ code: "unauthorized" });
        // The token the renewal wrote outlives this browser's sign-out, and not signing out
        // everywhere.
        const successor = renewed.json<{ refresh_token: string }>().refresh_token;
        expect((await requestRefresh(server, successor)).statusCode).toBe(
          appKeepsItsGrant ? 200 : 400,
        );
      } finally {
        release();
        await server.close();
      }
    },
  );

  it.each([
    { legacy: false, kind: "a named grant" },
    { legacy: true, kind: "a legacy grant without a code" },
  ])(
    "retires a racing renewal's successor when an older token is replayed ($kind)",
    async ({ legacy }) => {
      // The renewal pauses after inserting T2 and taking the row lock on T1, before commit.
      // A replay of T0 then blocks on T1 with a snapshot that cannot see uncommitted T2.
      let armed = false;
      const paused = new Set<string>();
      let reached!: () => void;
      const renewing = new Promise<void>((resolve) => (reached = resolve));
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const pause: KyselyPlugin = {
        transformQuery({ node, queryId }) {
          if (
            armed &&
            node.kind === "UpdateQueryNode" &&
            /oauth_?refresh_?token/iu.test(JSON.stringify(node.table))
          ) {
            armed = false;
            paused.add(queryId.queryId);
          }
          return node;
        },
        async transformResult({ queryId, result }) {
          if (paused.delete(queryId.queryId)) {
            reached();
            await released;
          }
          return result;
        },
      };
      const auth = createControlPlaneAuth(database.withPlugin(pause), config);
      const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
      const server = await createControlPlaneServer({
        auth,
        authenticator,
        connectLifecycle,
        portalOrigin: config.portalOrigin,
        publicOrigin,
        store,
      });
      try {
        const session = await sessionCookie(auth, accountId);
        const initial = await authorizeAndExchange(server, session.cookie, "consent");
        const mobile = await consentAndExchange(
          server,
          session.cookie,
          await beginAuthorization(
            server,
            session.cookie,
            "consent",
            undefined,
            opensteerMobileClient,
          ),
          opensteerMobileClient,
        );
        if (legacy)
          await database
            .updateTable("oauthRefreshToken")
            .set({ authorizationCodeId: null })
            .where("clientId", "=", opensteerDesktopOAuthClientId)
            .execute();
        const first = await refreshTokens(server, initial.refreshToken);

        armed = true;
        const renewal = requestRefresh(server, first.refreshToken);
        await withTimeout(renewing, 5_000, {
          timeoutError: () => new Error("The renewal never took T1"),
        });
        const replay = requestRefresh(server, initial.refreshToken);
        // The renewal commits only once the replay's locking read is blocked on T1.
        await vi.waitFor(
          async () => {
            const { rows } = await sql<{ waiting: number }>`
              select count(*)::int as waiting from pg_stat_activity
              where datname = current_database()
                and wait_event_type = 'Lock'
                and query ilike '%oauth_refresh_token%'
            `.execute(database);
            expect(rows[0]?.waiting).toBeGreaterThan(0);
          },
          { interval: 10, timeout: 5_000 },
        );
        release();
        const [renewed, replayed] = await Promise.all([renewal, replay]);
        expect(renewed.statusCode, renewed.body).toBe(200);
        expect(replayed.statusCode, replayed.body).toBe(400);

        const remaining = await database
          .selectFrom("oauthRefreshToken")
          .select("id")
          .where("clientId", "=", opensteerDesktopOAuthClientId)
          .execute();
        expect(remaining).toEqual([]);
        const successor = renewed.json<{ access_token: string; refresh_token: string }>();
        expect((await requestRefresh(server, successor.refresh_token)).statusCode).toBe(400);
        await expect(
          authenticator.authenticate(
            new Headers({ authorization: `Bearer ${successor.access_token}` }),
          ),
        ).rejects.toMatchObject({ code: "unauthorized" });

        // Another app's grant on the same account stays signed in.
        await expect(
          authenticator.authenticate(
            new Headers({ authorization: `Bearer ${mobile.accessToken}` }),
          ),
        ).resolves.toMatchObject({ accountId, application: "mobile" });
        expect(
          (await requestRefresh(server, mobile.refreshToken, opensteerMobileClient)).statusCode,
        ).toBe(200);
      } finally {
        release();
        await server.close();
      }
    },
  );

  it("keeps another app signed in across a normal renewal", async () => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const session = await sessionCookie(auth, accountId);
      const desktop = await authorizeAndExchange(server, session.cookie, "consent");
      const mobile = await consentAndExchange(
        server,
        session.cookie,
        await beginAuthorization(
          server,
          session.cookie,
          "consent",
          undefined,
          opensteerMobileClient,
        ),
        opensteerMobileClient,
      );

      const renewed = await refreshTokens(server, desktop.refreshToken);

      await expect(
        authenticator.authenticate(new Headers({ authorization: `Bearer ${renewed.accessToken}` })),
      ).resolves.toMatchObject({ accountId, application: "desktop" });
      await expect(
        authenticator.authenticate(new Headers({ authorization: `Bearer ${mobile.accessToken}` })),
      ).resolves.toMatchObject({ accountId, application: "mobile" });
      expect((await requestRefresh(server, renewed.refreshToken)).statusCode).toBe(200);
      expect(
        (await requestRefresh(server, mobile.refreshToken, opensteerMobileClient)).statusCode,
      ).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("rejects a retired native client's bearer and refresh tokens without ending the Account session", async () => {
    const auth = createControlPlaneAuth(database, config);
    const authenticator = new ControlPlaneAuthenticator(auth, database, publicOrigin);
    const server = await createControlPlaneServer({
      auth,
      authenticator,
      connectLifecycle,
      portalOrigin: config.portalOrigin,
      publicOrigin,
      store,
    });
    try {
      const session = await sessionCookie(auth, accountId);
      const tokens = await authorizeAndExchange(server, session.cookie, "consent");
      const bearer = new Headers({ authorization: `Bearer ${tokens.accessToken}` });
      await expect(authenticator.authenticate(bearer)).resolves.toMatchObject({ accountId });

      await store.ensureOfficialNativeClients({
        clients: config.nativeOAuthClients.filter(
          (client) => client.clientId !== opensteerDesktopOAuthClientId,
        ),
      });

      await expect(authenticator.authenticate(bearer)).rejects.toMatchObject({
        code: "unauthorized",
      });
      expect((await requestRefresh(server, tokens.refreshToken)).statusCode).not.toBe(200);
      await expect(
        authenticator.authenticate(new Headers({ cookie: session.cookie })),
      ).resolves.toMatchObject({ accountId, kind: "session" });
    } finally {
      await server.close();
    }
  });
});

async function authorizeAndExchange(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  cookie: string,
  prompt: "consent",
) {
  return consentAndExchange(server, cookie, await beginAuthorization(server, cookie, prompt));
}

async function beginAuthorization(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  cookie: string,
  prompt: "consent" | "login consent",
  maxAge?: string,
  client = opensteerDesktopClient,
  extra: Readonly<Record<string, string>> = {},
): Promise<URL> {
  const verifier = `desktop-pkce-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const authorization = new URL("/api/auth/oauth2/authorize", publicOrigin);
  authorization.searchParams.set("client_id", client.clientId);
  authorization.searchParams.set(
    "code_challenge",
    createHash("sha256").update(verifier).digest("base64url"),
  );
  authorization.searchParams.set("code_challenge_method", "S256");
  if (maxAge || prompt === "login consent") {
    authorization.searchParams.set("max_age", maxAge ?? "0");
  }
  authorization.searchParams.set("prompt", prompt);
  authorization.searchParams.set("redirect_uri", client.accountCallback);
  authorization.searchParams.set("resource", publicOrigin.origin);
  authorization.searchParams.set("response_type", "code");
  const scopes =
    client === opensteerMobileClient
      ? opensteerAccountOAuthScopes
      : opensteerAccountDeleteOAuthScopes;
  authorization.searchParams.set("scope", scopes.join(" "));
  authorization.searchParams.set("state", crypto.randomUUID());
  for (const [name, value] of Object.entries(extra)) authorization.searchParams.set(name, value);
  const response = await server.inject({
    headers: { host: publicOrigin.host, accept: "application/json", cookie },
    method: "GET",
    url: authorization.pathname + authorization.search,
  });
  expect(response.statusCode, response.body).toBe(200);
  const page = new URL(String(response.json<{ url?: unknown }>().url), publicOrigin);
  page.searchParams.set("test_verifier", verifier);
  return page;
}

async function consentAndExchange(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  cookie: string,
  authorizationPage: URL,
  client = opensteerDesktopClient,
) {
  const verifier = authorizationPage.searchParams.get("test_verifier");
  authorizationPage.searchParams.delete("test_verifier");
  expect(verifier).toBeTruthy();
  const consent = await server.inject({
    headers: {
      host: publicOrigin.host,
      "content-type": "application/x-www-form-urlencoded",
      cookie,
      origin: publicOrigin.origin,
    },
    method: "POST",
    payload: new URLSearchParams({
      decision: "accept",
      oauth_query: authorizationPage.search.slice(1),
    }).toString(),
    url: "/consent",
  });
  const callback = appAnswer(consent);
  expect(`${callback.protocol}${callback.pathname}`).toBe(client.accountCallback);
  expect(callback.searchParams.get("iss")).toBe(publicOrigin.origin);
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();
  const token = await server.inject({
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
    payload: new URLSearchParams({
      client_id: client.clientId,
      code: code ?? "",
      code_verifier: verifier ?? "",
      grant_type: "authorization_code",
      redirect_uri: client.accountCallback,
      resource: publicOrigin.origin,
    }).toString(),
    url: "/api/auth/oauth2/token",
  });
  expect(token.statusCode, token.body).toBe(200);
  const body = token.json<{ access_token?: unknown; refresh_token?: unknown }>();
  expect(body).toMatchObject({
    access_token: expect.any(String),
    refresh_token: expect.any(String),
  });
  return { accessToken: String(body.access_token), refreshToken: String(body.refresh_token) };
}

/**
 * A web client, here the website's own, which like every client but the apps
 * is allowed only the authorization-code grant.
 */
async function signInWebClient(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  cookie: string,
) {
  const redirectUri = portalCallbackUri(config.portalOrigin);
  const verifier = `web-pkce-${crypto.randomUUID()}-${crypto.randomUUID()}`;
  const authorize = (scope: string) => {
    const url = new URL("/api/auth/oauth2/authorize", publicOrigin);
    url.searchParams.set("client_id", portalOAuthClientId);
    url.searchParams.set(
      "code_challenge",
      createHash("sha256").update(verifier).digest("base64url"),
    );
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("resource", publicOrigin.origin);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", scope);
    url.searchParams.set("state", crypto.randomUUID());
    return server.inject({ headers: { cookie }, method: "GET", url: url.pathname + url.search });
  };
  // It cannot even ask for a credential that would outlive the browser.
  const offline = await authorize("openid deployments:read offline_access");
  expect(new URL(String(offline.headers.location)).searchParams.get("code")).toBeNull();

  const authorized = await authorize("openid deployments:read");
  expect(authorized.statusCode, authorized.body).toBe(302);
  const code = new URL(String(authorized.headers.location)).searchParams.get("code");
  expect(code).toBeTruthy();
  const token = await server.inject({
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
    payload: new URLSearchParams({
      client_id: portalOAuthClientId,
      code: code ?? "",
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      resource: publicOrigin.origin,
    }).toString(),
    url: "/api/auth/oauth2/token",
  });
  expect(token.statusCode, token.body).toBe(200);
  const body = token.json<{ access_token?: unknown; refresh_token?: unknown }>();
  return {
    accessToken: String(body.access_token),
    refreshToken: body.refresh_token,
  };
}

/** The Account's UserInfo, as a web client or a Host's sign-in asks it. */
async function userInfo(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  accessToken: string,
) {
  const response = await server.inject({
    headers: { authorization: `Bearer ${accessToken}` },
    method: "GET",
    url: "/api/auth/oauth2/userinfo",
  });
  return { body: response.body, status: response.statusCode };
}

/**
 * UserInfo's answer to one token sent every way it accepts one: the Authorization header with a
 * scheme in either case or none, and a posted form.
 */
async function userInfoEveryWay(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  accessToken: string,
): Promise<Record<string, number>> {
  const url = "/api/auth/oauth2/userinfo";
  const ways = {
    bare: { headers: { authorization: accessToken }, method: "GET", url },
    bearer: { headers: { authorization: `Bearer ${accessToken}` }, method: "GET", url },
    form: {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
      payload: new URLSearchParams({ access_token: accessToken }).toString(),
      url,
    },
    lowercase: { headers: { authorization: `bearer ${accessToken}` }, method: "GET", url },
  } as const;
  const answers = await Promise.all(
    Object.entries(ways).map(
      async ([way, request]) => [way, (await server.inject(request)).statusCode] as const,
    ),
  );
  return Object.fromEntries(answers);
}

async function refreshTokens(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  refreshToken: string,
) {
  const response = await requestRefresh(server, refreshToken);
  expect(response.statusCode, response.body).toBe(200);
  const body = response.json<{ access_token?: unknown; refresh_token?: unknown }>();
  expect(body).toMatchObject({
    access_token: expect.any(String),
    refresh_token: expect.any(String),
  });
  return { accessToken: String(body.access_token), refreshToken: String(body.refresh_token) };
}

function requestRefresh(
  server: Awaited<ReturnType<typeof createControlPlaneServer>>,
  refreshToken: string,
  client = opensteerDesktopClient,
  operation?: string,
) {
  return server.inject({
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      ...(operation ? { "x-opensteer-renewal": operation } : {}),
    },
    method: "POST",
    payload: new URLSearchParams({
      client_id: client.clientId,
      grant_type: "refresh_token",
      ...(client === opensteerMobileClient ? { scope: opensteerAccountOAuthScopes.join(" ") } : {}),
      refresh_token: refreshToken,
      resource: publicOrigin.origin,
    }).toString(),
    url: "/api/auth/oauth2/token",
  });
}

async function sessionCookie(auth: ControlPlaneAuth, userId: ControlPlaneAccountId) {
  const context = await auth.$context;
  const session = await context.internalAdapter.createSession(userId);
  const signature = createHmac("sha256", config.authSecret).update(session.token).digest("base64");
  return {
    cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`,
    createdAt: new Date(session.createdAt),
    sessionId: session.id,
  };
}
