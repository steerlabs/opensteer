import { createHash } from "node:crypto";
import {
  opensteerAccountNativeOAuthClients,
  opensteerAccountOAuthScopes,
  opensteerDesktopClient,
  opensteerMobileClient,
} from "@opensteer/core";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import type { ControlPlaneConfig } from "../config.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { PortalSessionStore } from "../portal/portal-sessions.js";
import { portalCallbackUri, portalOAuthClientId, portalOAuthScopes } from "../portal/portal.js";
import { createControlPlaneServer } from "../server/server.js";
import { appAnswer } from "./app-answer.test-support.js";
import { ControlPlaneAuthenticator, createControlPlaneAuth } from "./auth.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// It needs the Account's PostgreSQL, which only pnpm test:integration provides.
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://accounts.endings.test.invalid");
const portalOrigin = new URL("https://app.endings.test.invalid");
const email = "sam@example.test";
const reviewer = { email: "reviewer@example.test", password: "test-only-reviewer-password" };
const day = 24 * 60 * 60_000;
const computer = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143 Edg/143";
const phone = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15";

/**
 * Where a browser is left when a sign-in ends, however it ends. Each test walks the pages a
 * browser would, with Google's own answers stubbed, against the real server and database.
 */
integration("How a browser sign-in ends", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  });
  const store = new ControlPlaneStore(database, publicOrigin, { portalOrigin });
  const connectLifecycle = new ConnectLifecycleService(database, {
    delete: async () => undefined,
    ensure: async () => Promise.reject(new Error("Connect is not used by this test")),
    readConnectorToken: async () => Promise.reject(new Error("Connect is not used by this test")),
    rotateConnectorToken: async () => Promise.reject(new Error("Connect is not used by this test")),
  });
  let server: Awaited<ReturnType<typeof createControlPlaneServer>>;

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
    const auth = createControlPlaneAuth(database, {
      appReview: reviewer,
      authSecret: "test-control-plane-secret-with-at-least-32-bytes",
      googleClientId: "test-google-client",
      googleClientSecret: "test-google-secret",
      publicOrigin,
    } satisfies Partial<ControlPlaneConfig>);
    server = await createControlPlaneServer({
      appReviewSignIn: true,
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin,
      portalSessions: new PortalSessionStore(database),
      publicOrigin,
      store,
    });
  });

  beforeEach(async () => {
    await sql`
      truncate table
        oauth_consents, oauth_access_tokens, oauth_refresh_token, oauth_clients,
        auth_jwks, auth_rate_limits, auth_verifications, auth_sessions, auth_accounts, users
      cascade
    `.execute(database);
    await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    await store.ensureOfficialPortalClient({
      clientId: portalOAuthClientId,
      redirectUri: portalCallbackUri(portalOrigin),
      scopes: portalOAuthScopes,
    });
    vi.stubGlobal("fetch", (input: string | URL | Request) => answerAsGoogle(input));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await server.close();
    await database.destroy();
  });

  it("ends a desktop sign-in on Opensteer's own page, which opens the app", async () => {
    const browser = new TestBrowser();
    await browser.signIn(desktopRequest().url);
    const app = desktopRequest();
    const ended = await browser.open(await browser.throughGoogle(app.url));

    // Never a bare redirect: a browser hands that to the app and keeps showing Google's page.
    expect(ended.statusCode, ended.body).toBe(200);
    expect(ended.headers.location).toBeUndefined();
    expect(ended.headers["content-type"]).toContain("text/html");
    expect(ended.headers["cache-control"]).toBe("no-store");
    expect(ended.headers["referrer-policy"]).toBe("no-referrer");
    expect(ended.body).toContain("You’re signed in");
    expect(ended.body).toContain(">Open desktop app</a>");

    const answer = appAnswer(ended);
    expect(`${answer.protocol}${answer.pathname}`).toBe(opensteerDesktopClient.accountCallback);
    expect([...answer.searchParams.keys()].sort()).toEqual(["code", "iss", "state"]);
    expect(answer.searchParams.get("state")).toBe(app.state);
    expect(answer.searchParams.get("iss")).toBe(publicOrigin.origin);
    // The address on the page is the whole answer: the app exchanges it as it always has.
    const token = await exchange(opensteerDesktopClient, app.verifier, answer);
    expect(token.statusCode, token.body).toBe(200);
    expect(token.json()).toMatchObject({ refresh_token: expect.any(String) });
  });

  it("keeps no ID token of a provider, and leaves one kept before as it was", async () => {
    const browser = new TestBrowser();
    await browser.signIn(desktopRequest().url);
    const kept = () => database.selectFrom("authAccounts").select(["idToken", "providerId"]);
    await expect(kept().execute()).resolves.toEqual([{ idToken: null, providerId: "google" }]);

    await database.updateTable("authAccounts").set({ idToken: "from before" }).execute();
    await browser.signIn(desktopRequest().url);
    await expect(kept().execute()).resolves.toEqual([
      { idToken: "from before", providerId: "google" },
    ]);
  });

  it("ends a first sign-in, which asks whether to continue, on the same page", async () => {
    const browser = new TestBrowser();
    const app = desktopRequest();
    const asked = await browser.open(await browser.throughGoogle(app.url));
    expect(asked.statusCode, asked.body).toBe(302);
    const consent = new URL(String(asked.headers.location), publicOrigin);
    expect(consent.pathname).toBe("/consent");
    const ended = await browser.accept(consent);
    expect(ended.statusCode, ended.body).toBe(200);
    expect(ended.headers["referrer-policy"]).toBe("no-referrer");
    expect(ended.body).toContain("You’re signed in");
    const answer = appAnswer(ended);
    expect(answer.searchParams.get("state")).toBe(app.state);
    const token = await exchange(opensteerDesktopClient, app.verifier, answer);
    expect(token.statusCode, token.body).toBe(200);
  });

  it("opens an Account that is already there only to an address Google says is proved", async () => {
    const ahead = `acct_${crypto.randomUUID()}`;
    await sql`insert into public.users (id, display_name, email, email_verified)
      values (${ahead}, 'Sam', ${email}, true)`.execute(database);
    const linked = () =>
      database.selectFrom("authAccounts").select(["userId", "providerId"]).execute();

    vi.stubGlobal("fetch", (input: string | URL | Request) =>
      answerAsGoogle(input, { email_verified: false }),
    );
    const refusal = async () => {
      const stranger = new TestBrowser();
      const refused = await stranger.open(await stranger.throughGoogle(desktopRequest().url));
      const failed = new URL(String(refused.headers.location), publicOrigin);
      const page = await stranger.open(failed);
      expect(page.body).toContain("Sign-in didn’t finish");
      return [refused.statusCode, failed.pathname, failed.searchParams.get("error")];
    };
    const known = await refusal();
    await expect(linked()).resolves.toEqual([]);
    // Nothing tells a stranger which addresses have an Account.
    await sql`update public.users set email = 'somebody@example.test'`.execute(database);
    await expect(refusal()).resolves.toEqual(known);
    await expect(database.selectFrom("users").select("id").execute()).resolves.toHaveLength(1);
    await sql`update public.users set email = ${email}`.execute(database);

    vi.stubGlobal("fetch", (input: string | URL | Request) => answerAsGoogle(input));
    const ended = await new TestBrowser().signIn(desktopRequest().url);
    expect(ended.body).toContain("You’re signed in");
    await expect(linked()).resolves.toEqual([{ userId: ahead, providerId: "google" }]);
    await expect(database.selectFrom("users").select("id").execute()).resolves.toEqual([
      { id: ahead },
    ]);
  });

  it("ends a sign-in with email the same way, the first time and every time after", async () => {
    const browser = new TestBrowser();
    for (let time = 0; time < 2; time += 1) {
      const app = desktopRequest();
      app.url.searchParams.delete("provider");
      const asked = await browser.open(app.url);
      const page = new URL(String(asked.headers.location), publicOrigin);
      expect(page.pathname).toBe("/sign-in");
      const answered = await browser.post("/sign-in/app-review", {
        ...reviewer,
        oauth_query: page.search.slice(1),
      });
      const consent = new URL(String(answered.headers.location ?? ""), publicOrigin);
      expect(consent.pathname).toBe(time === 0 ? "/consent" : "/");
      const ended = time === 0 ? await browser.accept(consent) : answered;
      expect(ended.statusCode, ended.body).toBe(200);
      expect(ended.headers.location).toBeUndefined();
      expect(ended.body).toContain("You’re signed in");
      expect(appAnswer(ended).searchParams.get("state")).toBe(app.state);
    }
  });

  it("sends a phone straight back, whose sign-in sheet closes on its own address", async () => {
    const browser = new TestBrowser(phone);
    // The first time after the question whether to continue, and straight from Google after that.
    for (let time = 0; time < 2; time += 1) {
      const app = appRequest(opensteerMobileClient);
      const ended = await browser.signIn(app.url);
      expect(ended.statusCode, ended.body).toBe(302);
      const answer = new URL(String(ended.headers.location));
      expect(`${answer.protocol}${answer.pathname}`).toBe(opensteerMobileClient.accountCallback);
      const token = await exchange(opensteerMobileClient, app.verifier, answer);
      expect(token.statusCode, token.body).toBe(200);
    }
  });

  it.each([
    ["a computer", computer, true],
    ["a phone", phone, false],
  ] as const)("says a used provider page expired on %s", async (_name, agent, desktop) => {
    const browser = new TestBrowser(agent);
    const callback = await browser.throughGoogle(desktopRequest().url);
    await browser.open(callback);

    // The same Google page picked a second time, as it can be when a tab is left on it.
    const failed = await browser.open(callback);
    expect(failed.statusCode).toBe(302);
    const ended = await browser.open(new URL(String(failed.headers.location), publicOrigin));
    expect(ended.statusCode, ended.body).toBe(400);
    expect(ended.headers.location).toBeUndefined();
    expect(ended.body).toContain("This sign-in page expired");
    expect(ended.body).not.toContain("state_mismatch");
    // It carries on in the browser only when the person says so.
    expect(ended.body).toContain('href="/">Continue in browser</a>');
    expect(ended.body.includes('href="com.opensteer.opensteer:/">Open desktop app</a>')).toBe(
      desktop,
    );
    expect(ended.body).not.toContain("http-equiv");
  });

  it("says so when a sign-in took longer at the provider than its request lasts", async () => {
    const browser = new TestBrowser();
    const callback = await browser.throughGoogle(desktopRequest().url);
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });
    try {
      const failed = await browser.open(callback);
      const ended = await browser.open(new URL(String(failed.headers.location), publicOrigin));
      expect(ended.statusCode, ended.body).toBe(400);
      expect(ended.body).toContain("This sign-in page expired");
    } finally {
      vi.useRealTimers();
    }
  });

  async function refusedByGoogle(browser: TestBrowser, url: URL, error: string) {
    const callback = await browser.throughGoogle(url);
    callback.searchParams.delete("code");
    callback.searchParams.set("error", error);
    const failed = await browser.open(callback);
    expect(failed.statusCode, failed.body).toBe(302);
    return browser.open(new URL(String(failed.headers.location), publicOrigin));
  }

  it("doesn't say the person declined when the provider itself failed", async () => {
    const app = desktopRequest();
    const page = await refusedByGoogle(new TestBrowser(), app.url, "temporarily_unavailable");
    expect(page.statusCode, page.body).toBe(200);
    expect(page.body).toContain("Sign-in didn’t finish");
    expect(page.body).not.toContain("temporarily_unavailable");
    expect(Object.fromEntries(appAnswer(page).searchParams)).toEqual({
      error: "server_error",
      iss: publicOrigin.origin,
      state: app.state,
    });
  });

  it("tells the app that asked when the person declines at the provider", async () => {
    const declined = (browser: TestBrowser, url: URL) =>
      refusedByGoogle(browser, url, "access_denied");

    const desktop = desktopRequest();
    const page = await declined(new TestBrowser(), desktop.url);
    expect(page.statusCode, page.body).toBe(200);
    expect(page.body).toContain("Sign-in was declined");
    expect(Object.fromEntries(appAnswer(page).searchParams)).toEqual({
      error: "access_denied",
      iss: publicOrigin.origin,
      state: desktop.state,
    });

    const mobile = appRequest(opensteerMobileClient);
    const sheet = await declined(new TestBrowser(phone), mobile.url);
    expect(sheet.statusCode, sheet.body).toBe(302);
    const answer = new URL(String(sheet.headers.location));
    expect(`${answer.protocol}${answer.pathname}`).toBe(opensteerMobileClient.accountCallback);
    expect(answer.searchParams.get("error")).toBe("access_denied");
    expect(answer.searchParams.get("state")).toBe(mobile.state);

    // The website's own sign-in goes back to the website, which starts over at its front door.
    const website = new TestBrowser();
    const started = await website.open(new URL("/auth/sign-in?provider=google", portalOrigin));
    const back = await declined(website, new URL(String(started.headers.location)));
    expect(back.statusCode, back.body).toBe(302);
    const callback = new URL(String(back.headers.location));
    expect(callback.origin).toBe(portalOrigin.origin);
    expect(callback.searchParams.get("error")).toBe("access_denied");
    const home = await website.open(callback);
    expect(home.statusCode, home.body).toBe(303);
    expect(home.headers.location).toBe("/");
  });

  it("answers an app only for a request this server signed", async () => {
    const browser = new TestBrowser();
    const request = new URLSearchParams({
      client_id: opensteerDesktopClient.clientId,
      redirect_uri: "https://elsewhere.example/steal",
      state: "s".repeat(43),
      exp: String(Math.floor(Date.now() / 1_000) + 300),
      sig: "forged",
    });
    for (const forged of [request.toString(), "", "sig=forged&exp=1"]) {
      const url = new URL("/sign-in/failed", publicOrigin);
      url.searchParams.set("request", forged);
      url.searchParams.set("error", "<script>provider_sign_in_failed");
      const ended = await browser.open(url);
      expect(ended.statusCode, ended.body).toBe(400);
      expect(ended.headers.location).toBeUndefined();
      expect(ended.body).not.toContain("elsewhere.example");
      expect(ended.body).not.toContain("<script");
    }
  });

  it.each([0, 0.9, 1.8, 10])(
    "asks who is signing in however old this browser's own sign-in is (%s days)",
    async (days) => {
      const browser = new TestBrowser();
      await browser.signIn(desktopRequest().url);
      const started = new Date(Date.now() - days * day);
      // As a session that old really is: last renewed a day after it was last used.
      await database
        .updateTable("authSessions")
        .set({
          createdAt: started,
          updatedAt: started,
          expiresAt: new Date(started.getTime() + 30 * day),
        })
        .execute();

      const app = desktopRequest();
      const asked = await browser.open(app.url);
      expect(asked.statusCode, asked.body).toBe(302);
      const page = new URL(String(asked.headers.location), publicOrigin);
      expect(page.origin).toBe(publicOrigin.origin);
      expect(page.pathname).toBe("/sign-in");

      // Signing in there still finishes: the fresh sign-in is the one that counts.
      const ended = await browser.signIn(app.url);
      expect(ended.statusCode, ended.body).toBe(200);
      expect(appAnswer(ended).searchParams.get("state")).toBe(app.state);
    },
  );

  /** One browser: it keeps cookies per site and asks for pages the way a browser does. */
  class TestBrowser {
    readonly #cookies = new Map<string, Map<string, string>>();
    readonly #agent: string;

    constructor(agent: string = computer) {
      this.#agent = agent;
    }

    async open(url: URL) {
      return this.#request(url, { method: "GET" });
    }

    /** Presses Continue on the page that asks whether to. */
    async accept(consent: URL) {
      return this.post("/consent", { decision: "accept", oauth_query: consent.search.slice(1) });
    }

    /** Sends a form from one of the Account's own pages. */
    async post(path: string, fields: Record<string, string>) {
      return this.#request(new URL(path, publicOrigin), {
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: publicOrigin.origin,
        },
        method: "POST",
        payload: new URLSearchParams(fields).toString(),
      });
    }

    /** An app's whole sign-in with Google: what the browser is answered at its end. */
    async signIn(authorize: URL) {
      const answered = await this.open(await this.throughGoogle(authorize));
      const next = new URL(String(answered.headers.location ?? ""), publicOrigin);
      return next.pathname === "/consent" ? this.accept(next) : answered;
    }

    /** From an app's request to Google and back: the address Google sends this browser to. */
    async throughGoogle(authorize: URL): Promise<URL> {
      const signIn = await this.open(authorize);
      expect(signIn.statusCode, signIn.body).toBe(302);
      const google = await this.open(new URL(String(signIn.headers.location), publicOrigin));
      expect(google.statusCode, google.body).toBe(302);
      const provider = new URL(String(google.headers.location));
      expect(provider.origin).toBe("https://accounts.google.com");
      const callback = new URL(provider.searchParams.get("redirect_uri") ?? "");
      callback.searchParams.set("state", provider.searchParams.get("state") ?? "");
      callback.searchParams.set("code", crypto.randomUUID());
      return callback;
    }

    async #request(
      url: URL,
      request: { method: "GET" | "POST"; headers?: Record<string, string>; payload?: string },
    ) {
      const jar = this.#cookies.get(url.host) ?? new Map<string, string>();
      this.#cookies.set(url.host, jar);
      const response = await server.inject({
        ...request,
        headers: {
          accept: "text/html,application/xhtml+xml",
          cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
          host: url.host,
          "sec-fetch-mode": "navigate",
          "user-agent": this.#agent,
          ...request.headers,
        },
        url: url.pathname + url.search,
      });
      for (const cookie of [response.headers["set-cookie"] ?? []].flat()) {
        const [pair = "", ...attributes] = cookie.split(";");
        const name = pair.slice(0, pair.indexOf("="));
        if (attributes.some((attribute) => /^\s*max-age=0$/iu.test(attribute))) jar.delete(name);
        else jar.set(name, pair.slice(pair.indexOf("=") + 1));
      }
      return response;
    }
  }

  function exchange(client: typeof opensteerDesktopClient, verifier: string, answer: URL) {
    return server.inject({
      headers: { "content-type": "application/x-www-form-urlencoded", host: publicOrigin.host },
      method: "POST",
      payload: new URLSearchParams({
        client_id: client.clientId,
        code: answer.searchParams.get("code") ?? "",
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: client.accountCallback,
        resource: publicOrigin.origin,
      }).toString(),
      url: "/api/auth/oauth2/token",
    });
  }
});

/** What an Opensteer app opens in the browser for "Continue with Google". */
function appRequest(client: typeof opensteerDesktopClient) {
  const verifier = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const state = createHash("sha256").update(verifier).update("state").digest("base64url");
  const url = new URL("/api/auth/oauth2/authorize", publicOrigin);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    login_hint: "google",
    prompt: "login",
    provider: "google",
    redirect_uri: client.accountCallback,
    resource: publicOrigin.origin,
    response_type: "code",
    scope: opensteerAccountOAuthScopes.join(" "),
    state,
  }).toString();
  return { state, url, verifier };
}

function desktopRequest() {
  return appRequest(opensteerDesktopClient);
}

/** Google's token endpoint, signing in one person; nothing else is reachable. */
async function answerAsGoogle(
  input: string | URL | Request,
  says: { readonly email_verified?: boolean } = {},
): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  expect(`${url.origin}${url.pathname}`).toBe("https://oauth2.googleapis.com/token");
  const now = Math.floor(Date.now() / 1_000);
  const claims = {
    aud: "test-google-client",
    email,
    email_verified: true,
    exp: now + 3_600,
    iat: now,
    iss: "https://accounts.google.com",
    name: "Sam Example",
    sub: "google-sam",
    ...says,
  };
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return Response.json({
    access_token: "google-access-token",
    expires_in: 3_600,
    id_token: `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.signature`,
    scope: "openid email profile",
    token_type: "Bearer",
  });
}
