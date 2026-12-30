import { AccountSessionProfileSchema, accountProfilePath } from "@opensteer/control-plane-protocol";
import {
  opensteerAccountNativeOAuthClients,
  opensteerDesktopClient,
  opensteerMobileClient,
} from "@opensteer/core";
import type { LightMyRequestResponse } from "fastify";
import { sql } from "kysely";
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { appAnswer } from "../auth/app-answer.test-support.js";
import {
  ControlPlaneAuthenticator,
  createAccountProfiles,
  createControlPlaneAuth,
} from "../auth/auth.js";
import {
  appRequest,
  exchangeCode,
  googleTokenAnswer,
  TestBrowser,
} from "../auth/test-browser.test-support.js";
import { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { PortalSessionStore } from "../portal/portal-sessions.js";
import { portalCallbackUri, portalOAuthClientId, portalOAuthScopes } from "../portal/portal.js";
import { createControlPlaneServer } from "../server/server.js";
import { CompanyStore } from "./company-store.js";
import { answerLookups } from "./lookups.test-support.js";
import {
  otherTenant,
  ScriptedProvider,
  type ScriptedPerson,
} from "./scripted-provider.test-support.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// It needs the Account's PostgreSQL, which only pnpm test:integration provides.
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://accounts.firms.test.invalid");
const portalOrigin = new URL("https://app.firms.test.invalid");
const computer = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/143";
const synthetic = {
  email: "synthetic@acme.example",
  password: "synthetic-test-password-with-24-characters",
};
const ada: ScriptedPerson = { sub: "okta-ada", email: "Ada@Acme.example" };
const setUpNowhere = "Company sign-in isn’t set up for this email:";
const refusedTitle = "didn’t confirm a work account of that company";
const existsTitle = "You already have an Opensteer account";
const didNotFinish = "Account sign-in did not finish";

/**
 * Company sign-in end to end: a browser, the real server and database, and providers that answer
 * as Okta, Entra and Google do. No request leaves this process.
 */
integration("Company sign-in", () => {
  /** Every statement the Account sent since this was last emptied, as Kysely's own nodes. */
  const statements: string[] = [];
  const allowancesUsed: { company: string; accountId: string }[] = [];
  /** What the Account wrote to its log. */
  const logged: Record<string, unknown>[] = [];
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  }).withPlugin({
    transformQuery: ({ node }) => {
      statements.push(
        JSON.stringify(node, (_key, value: unknown) =>
          typeof value === "bigint" ? String(value) : value,
        ),
      );
      return node;
    },
    transformResult: async ({ result }) => result,
  });
  const secrets = new CloudComputerSecretCipher(randomBytes(32).toString("base64url"));
  const store = new ControlPlaneStore(database, publicOrigin, { portalOrigin });
  const dns = new Map<string, string>();
  const companies = new CompanyStore(database, {
    publicOrigin,
    secrets,
    resolveTxt: async (name) => {
      const value = dns.get(name);
      if (value === undefined) throw Object.assign(new Error("no record"), { code: "ENODATA" });
      return [["v=spf1 -all"], [value.slice(0, 10), value.slice(10)]];
    },
  });
  const unused = async () => Promise.reject(new Error("Connect is not used by this test"));
  const connectLifecycle = new ConnectLifecycleService(database, {
    delete: async () => undefined,
    ensure: unused,
    readConnectorToken: unused,
    rotateConnectorToken: unused,
  });
  let server: Awaited<ReturnType<typeof createControlPlaneServer>>;
  /** The Account as it is without company sign-in, over the same database. */
  let plainServer: typeof server;
  const names = new Map<string, readonly string[] | string>();
  let restoreLookups = (): void => undefined;
  let providers: ScriptedProvider[] = [];
  let google: Record<string, unknown> = {};

  beforeAll(async () => {
    restoreLookups = answerLookups(names);
    await migrateControlPlaneToLatest(database);
    server = await createServer(true);
    plainServer = await createServer(false);
  });

  function createServer(withCompanies: boolean) {
    const auth = createControlPlaneAuth(database, {
      authSecret: "test-control-plane-secret-with-at-least-32-bytes",
      ...(withCompanies
        ? { companySignIn: { secrets, onAllowanceUsed: (used) => allowancesUsed.push(used) } }
        : {}),
      googleClientId: "test-google-client",
      googleClientSecret: "test-google-secret",
      publicOrigin,
      syntheticSignIn: synthetic,
    });
    return createControlPlaneServer(
      {
        accountProfiles: createAccountProfiles(auth, database, publicOrigin),
        appReviewSignIn: true,
        auth,
        authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
        ...(withCompanies ? { companies } : {}),
        connectLifecycle,
        portalOrigin,
        portalSessions: new PortalSessionStore(database),
        publicOrigin,
        store,
      },
      {
        logger: {
          level: "warn",
          stream: { write: (line: string) => logged.push(JSON.parse(line)) },
        },
      },
    );
  }

  beforeEach(async () => {
    await sql`
      truncate table
        oauth_consents, oauth_access_tokens, oauth_refresh_token, oauth_clients, companies,
        auth_jwks, auth_rate_limits, auth_verifications, auth_sessions, auth_accounts, users
      cascade
    `.execute(database);
    await store.ensureOfficialNativeClients({ clients: opensteerAccountNativeOAuthClients });
    await store.ensureOfficialPortalClient({
      clientId: portalOAuthClientId,
      redirectUri: portalCallbackUri(portalOrigin),
      scopes: portalOAuthScopes,
    });
    providers = [];
    allowancesUsed.length = 0;
    logged.length = 0;
    names.clear();
    dns.clear();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      for (const provider of providers) {
        const answer = await provider.answer(request.clone());
        if (answer) return answer;
      }
      if (request.url === "https://oauth2.googleapis.com/token") return googleTokenAnswer(google);
      throw new Error(`Nothing answers ${request.url}`);
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    restoreLookups();
    await Promise.all([server.close(), plainServer.close()]);
    await database.destroy();
  });

  /** Registers a company as the operator does, and proves its domains by DNS. */
  async function register(
    id: string,
    provider: ScriptedProvider,
    domains: string[] = [`${id}.example`],
  ) {
    providers.push(provider);
    const company = await companies.add({
      id,
      name: id.replace(/^./u, (letter) => letter.toUpperCase()),
      domains,
      issuer: provider.shape.issuer,
      clientId: provider.clientId,
      clientSecret: provider.clientSecret,
    });
    for (const { record: txt } of company.domains) dns.set(txt.name, txt.value);
    await companies.check(id);
    return company;
  }
  const acme = async () => {
    const okta = new ScriptedProvider("okta", "login.acme.example");
    await register("acme", okta);
    return okta;
  };

  const browse = () => new TestBrowser(server, publicOrigin, computer);
  const desktop = (choice: Record<string, string> = { provider: "company" }) =>
    appRequest(publicOrigin, opensteerDesktopClient, choice);
  const location = (response: LightMyRequestResponse) => {
    expect(response.headers.location, response.body).toBeDefined();
    return new URL(String(response.headers.location), publicOrigin);
  };
  const hidden = (page: LightMyRequestResponse): Record<string, string> =>
    Object.fromEntries(
      [...page.body.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/gu)].map(
        ([, name = "", value = ""]) => [name, value.replaceAll("&amp;", "&")],
      ),
    );

  /** From an app's request to the company's provider: where the browser is sent. */
  async function toProvider(
    browser: TestBrowser,
    app: ReturnType<typeof desktop>,
    email = "ada@acme.example",
  ) {
    const page = await browser.open(location(await browser.open(app.url)));
    expect(page.body).toContain("Use your company sign-in");
    return location(await browser.post("/sign-in/company", { ...hidden(page), email }));
  }
  /** The whole sign-in with a company: what the browser is shown when it is back. */
  async function companySignIn(
    browser: TestBrowser,
    provider: ScriptedProvider,
    person: ScriptedPerson,
    app = desktop(),
    email = "ada@acme.example",
  ) {
    const back = provider.signIn(await toProvider(browser, app, email), person);
    return browser.open(location(await browser.open(back)));
  }
  /** The same up to the app's tokens; the consent page is answered with Continue. */
  async function companyTokens(
    browser: TestBrowser,
    provider: ScriptedProvider,
    person: ScriptedPerson,
  ) {
    const app = desktop();
    const back = provider.signIn(await toProvider(browser, app), person);
    return tokens(browser, app, await browser.open(back));
  }
  async function tokens(
    browser: TestBrowser,
    app: ReturnType<typeof desktop>,
    ended: LightMyRequestResponse,
  ) {
    const answered =
      ended.statusCode === 302 && location(ended).pathname === "/consent"
        ? await browser.accept(location(ended))
        : ended;
    const answer = appAnswer(answered);
    expect(answer.searchParams.get("state")).toBe(app.state);
    const response = await exchangeCode(
      server,
      publicOrigin,
      opensteerDesktopClient,
      app.verifier,
      answer,
    );
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ access_token: string; refresh_token: string }>();
  }
  /** Signs in with Google from an address that leads there: where Google's answer goes on to. */
  async function throughGoogle(browser: TestBrowser, toGoogle: LightMyRequestResponse) {
    const authorize = location(toGoogle);
    expect(authorize.origin).toBe("https://accounts.google.com");
    const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
    callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
    callback.searchParams.set("code", crypto.randomUUID());
    return browser.open(callback);
  }
  async function googleTokens(browser: TestBrowser, person: Record<string, unknown>) {
    google = person;
    const app = desktop({ provider: "google", login_hint: "google" });
    const signIn = location(await browser.open(app.url));
    return tokens(browser, app, await throughGoogle(browser, await browser.open(signIn)));
  }

  const ask = (path: string, token: string) =>
    server.inject({ url: path, headers: { authorization: `Bearer ${token}` } });
  /** The company whose sign-in opens this person's Account. */
  const companyOf = async (token: string) => {
    const account = (await rows()).users.find(({ id }) => id === subject(token));
    expect(account).toBeDefined();
    return account?.companyId;
  };
  const subject = (token: string) =>
    String(JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).sub);
  const rows = async () => ({
    users: await database
      .selectFrom("users")
      .select(["id", "email", "emailVerified", "companyId"])
      .orderBy("createdAt")
      .execute(),
    accounts: await database
      .selectFrom("authAccounts")
      .select(["accountId", "providerId", "userId"])
      .orderBy("createdAt")
      .execute(),
    sessions: await database.selectFrom("authSessions").select("id").execute(),
  });

  describe("signing in", () => {
    it.each([
      ["Okta", () => new ScriptedProvider("okta", "login.acme.example")],
      ["Entra", () => new ScriptedProvider("entra", "")],
      ["Google", () => new ScriptedProvider("google", "acme.example")],
    ])(
      "opens one Account for a person, from an app's request to its tokens (%s)",
      async (_name, make) => {
        const provider = make();
        await register("acme", provider);
        const browser = browse();
        const app = desktop();
        const authorize = await toProvider(browser, app, " ADA@acme.example ");
        expect(authorize.searchParams.get("login_hint")).toBe("ada@acme.example");
        expect(authorize.searchParams.get("scope")).toBe("openid email profile");
        expect(authorize.searchParams.get("redirect_uri")).toBe(
          `${publicOrigin.origin}/api/auth/sso/callback/company.acme`,
        );
        const back = await browser.open(provider.signIn(authorize, ada));
        const { access_token: token } = await tokens(browser, app, back);
        const credentials = () =>
          sql`
          select 1 from auth_accounts where provider_id = 'company.acme'
            and (id_token is not null or access_token is not null or access_token_expires_at is not null
              or refresh_token is not null or refresh_token_expires_at is not null)
        `.execute(database);
        expect((await credentials()).rows).toHaveLength(0);
        // Nobody asks the Account about companies.
        expect((await ask("/v1/account/company", token)).statusCode).toBe(404);
        expect(await rows()).toMatchObject({
          users: [{ email: "ada@acme.example", emailVerified: true, companyId: "company.acme" }],
          accounts: [{ accountId: ada.sub, providerId: "company.acme", userId: subject(token) }],
        });

        // Released apps read this strictly, and know no provider but `apple` and `google`.
        const profile = await ask(accountProfilePath, token);
        expect(profile.statusCode, profile.body).toBe(200);
        expect(Object.keys(profile.json()).sort()).toEqual(["name", "receipt", "revision"]);
        expect(AccountSessionProfileSchema.parse(profile.json()).name).toBe("Ada Lovelace");

        // The same person on another computer, and after their address changed, is the same one,
        // and their Account's email is the new one.
        const renamed = { ...ada, email: "Ada.King@acme.example" };
        const again = await companyTokens(browse(), provider, renamed);
        expect(subject(again.access_token)).toBe(subject(token));
        expect((await credentials()).rows).toHaveLength(0);
        expect((await rows()).users).toMatchObject([
          { email: "ada.king@acme.example", emailVerified: true, companyId: "company.acme" },
        ]);
      },
    );

    it("offers one quiet link, asks for the work email, and says nothing more about an unknown one", async () => {
      await acme();
      providers.push(new ScriptedProvider("okta", "login.unproven.example"));
      const [unproven] = providers.slice(-1);
      await companies.add({
        id: "unproven",
        name: "Unproven",
        domains: ["unproven.example"],
        issuer: unproven!.shape.issuer,
        clientId: unproven!.clientId,
        clientSecret: unproven!.clientSecret,
      });
      const browser = browse();
      const choices = await browser.open(location(await browser.open(desktop({}).url)));
      const href = /<a class="foot-link" href="([^"]+)">Use your company sign-in<\/a>/u.exec(
        choices.body,
      )?.[1];
      const page = await browser.open(new URL((href ?? "").replaceAll("&amp;", "&"), publicOrigin));
      expect(page.statusCode, page.body).toBe(200);
      const answers = new Set<string>();
      for (const email of [
        "ada@unknown.example",
        "ada@unproven.example",
        "ada@mail.acme.example",
        "ada@acme.example.evil.test",
        "ada@аcme.example",
        "acme.example",
        "ada@",
      ]) {
        const refused = await browser.post("/sign-in/company", { ...hidden(page), email });
        expect(refused.statusCode, email).toBe(400);
        expect(refused.body).toContain(setUpNowhere);
        answers.add(
          refused.body
            .replace(/value="[^"]*" required/u, "")
            .replace(/oauth_query" value="[^"]*"/u, ""),
        );
      }
      expect(answers.size).toBe(1);
      expect([...answers][0]).not.toMatch(/unproven/iu);

      // Its other link is the choice of sign-ins again, even when the app asked for this page.
      const asked = await browser.open(location(await browser.open(desktop().url)));
      const back = /href="([^"]+)">Sign in another way/u.exec(asked.body)?.[1] ?? "";
      const again = await browser.open(new URL(back.replaceAll("&amp;", "&"), publicOrigin));
      expect((await browser.open(location(again))).body).toContain("Continue with Google");
    });

    it("signs in from the website and goes back to a page that asked", async () => {
      const okta = await acme();
      const browser = browse();
      const welcome = await browser.open(new URL("/", portalOrigin));
      expect(welcome.body).toContain('href="/auth/sign-in?provider=company"');
      const page = await browser.open(
        location(
          await browser.open(
            location(await browser.open(new URL("/auth/sign-in?provider=company", portalOrigin))),
          ),
        ),
      );
      const form = { ...hidden(page), email: "ada@acme.example" };
      const authorize = location(await browser.post("/sign-in/company", form));
      const callback = location(await browser.open(okta.signIn(authorize, ada)));
      expect(callback.origin).toBe(portalOrigin.origin);
      expect((await browser.open(callback)).headers.location).toBe("/");

      const returnTo = `/v1/oauth-broker/launch/hoa_${crypto.randomUUID()}?ticket=${"t".repeat(43)}`;
      const asked = await browser.open(
        new URL(`/sign-in?${new URLSearchParams({ return_to: returnTo })}`, publicOrigin),
      );
      expect(asked.body).toContain("Use your company sign-in");
      const target = { return_to: returnTo, email: "ada@acme.example" };
      const second = location(await browser.post("/sign-in/company", target));
      expect(location(await browser.open(okta.signIn(second, ada))).href).toBe(
        new URL(returnTo, publicOrigin).href,
      );
    });

    it("starts a sign-in page left open past its expiry again, and tells the app when it is declined", async () => {
      await acme();
      const browser = browse();
      const page = await browser.open(location(await browser.open(desktop().url)));
      const stale = new URLSearchParams(hidden(page).oauth_query);
      stale.set("exp", String(Math.floor(Date.now() / 1_000) - 1));
      const restarted = await browser.post("/sign-in/company", {
        email: "ada@acme.example",
        oauth_query: stale.toString(),
      });
      expect(location(restarted).pathname).toBe("/api/auth/oauth2/authorize");

      const app = desktop();
      const declined = new URL(
        (await toProvider(browser, app)).searchParams.get("redirect_uri") ?? "",
      );
      const state = (await toProvider(browser, app)).searchParams.get("state") ?? "";
      declined.search = new URLSearchParams({
        error: "access_denied",
        error_description: "<b>no</b>",
        state,
      }).toString();
      const ended = await browser.open(location(await browser.open(declined)));
      expect(Object.fromEntries(appAnswer(ended).searchParams)).toEqual({
        error: "access_denied",
        iss: publicOrigin.origin,
        state: app.state,
      });
    });

    it("says whom to ask when the provider can't be reached from the internet any more", async () => {
      const okta = await acme();
      const words =
        "Opensteer can’t reach your company’s sign-in right now. Ask your company’s IT team.";
      const browser = browse();
      const started = await toProvider(browser, desktop());
      const page = await browser.open(location(await browser.open(desktop().url)));
      names.set("login.acme.example", ["10.1.2.3"]);

      // Before the person leaves for the provider, and when they come back from it.
      const form = { ...hidden(page), email: "ada@acme.example" };
      const refused = await browser.post("/sign-in/company", form);
      const returned = await browser.open(location(await browser.open(okta.signIn(started, ada))));
      expect(refused.statusCode).toBe(502);
      expect(returned.statusCode).toBe(200);
      for (const { body } of [refused, returned]) {
        expect(body).toContain(words);
        expect(body).not.toMatch(/10\.1\.2\.3|discovery_|token/iu);
      }
      expect(okta.codesSeen).toEqual([]);
      expect(await rows()).toEqual({ users: [], accounts: [], sessions: [] });

      names.clear();
      await companyTokens(browse(), okta, ada);
    });

    it("takes 300 sign-ins a minute from one address, an office's first day, and no more", async () => {
      const okta = await acme();
      const used = (count: number) =>
        database.updateTable("authRateLimits").set({ count }).execute();
      const guess = async () =>
        (await browse().post("/sign-in/company", { email: "a@guess.example" })).statusCode;
      const back = async () => {
        const browser = browse();
        const authorize = await toProvider(browser, desktop());
        return browser.open(okta.signIn(authorize, ada));
      };
      expect(await guess()).toBe(400);
      await used(299);
      expect(await guess()).toBe(400);
      expect(await guess()).toBe(429);

      await used(0);
      expect((await back()).statusCode).toBe(302);
      // Only what the provider sends back is used up now.
      const callbacks = (count: number) =>
        database
          .updateTable("authRateLimits")
          .set({ count })
          .where("key", "like", "%/sso/callback/%")
          .executeTakeFirstOrThrow();
      expect((await callbacks(299)).numUpdatedRows).toBe(1n);
      expect((await back()).statusCode).toBe(302);
      expect((await back()).statusCode).toBe(429);
    });

    it.each(["token", "keys", "userinfo"] as const)(
      "ends a sign-in whose provider answers without end (%s)",
      async (endless) => {
        const okta = await acme();
        okta.endless = endless;
        const ended = await companySignIn(browse(), okta, ada);
        expect(appAnswer(ended).searchParams.get("error")).toBe("server_error");
        expect(await rows()).toEqual({ users: [], accounts: [], sessions: [] });
      },
    );

    it("logs which company's provider refused and why, in words that name nobody", async () => {
      const okta = await acme();
      const { clientSecret } = okta;
      okta.clientSecret = "a-new-secret";
      okta.wrongSecret =
        "AADSTS7000222: The provided client secret keys for app '3f2504e0-4f89-41d3-9a0c-0305e82c3301' " +
        "are expired. ada@acme.example should visit https://example.test/keys?user=ada to create new ones.";
      expect(appAnswer(await companySignIn(browse(), okta, ada)).searchParams.get("error")).toBe(
        "server_error",
      );
      const detail = "aadsts7000222_the_provided_client_secret_keys_for_app_are_expire";
      expect(logged).toMatchObject([
        { company: "company.acme", reason: "invalid_provider", detail, msg: didNotFinish },
      ]);
      expect(detail).toHaveLength(64);

      // Our own refusals keep their one word, and a sign-in with Google its own line.
      logged.length = 0;
      okta.clientSecret = clientSecret;
      await companySignIn(browse(), okta, { ...ada, email: "ada@other.example" });
      const browser = browse();
      const failed = new URL("/sign-in/failed?error=access_denied", publicOrigin);
      failed.searchParams.set("error_description", "Not for the log");
      await browser.open(failed);
      expect(logged).toMatchObject([
        { company: "company.acme", reason: "company_refused", detail: "domain_not_proven" },
        { reason: "access_denied", msg: didNotFinish },
      ]);
      expect(Object.keys(logged[1]!).sort()).toEqual([
        "hostname",
        "level",
        "msg",
        "pid",
        "reason",
        "reqId",
        "time",
      ]);
    });
  });

  describe("who the provider vouches for", () => {
    const kinds = {
      okta: () => new ScriptedProvider("okta", "login.acme.example"),
      entra: () => new ScriptedProvider("entra", ""),
      google: () => new ScriptedProvider("google", "acme.example"),
    };
    const unverified = (value: unknown) => ({
      idToken: { email_verified: value },
      profile: { email_verified: value },
    });
    it.each<[string, keyof typeof kinds, Partial<ScriptedPerson>]>([
      ["an email outside the company's domains", "okta", { email: "ada@other.example" }],
      ["an email on a subdomain", "okta", { email: "ada@mail.acme.example" }],
      ["a look-alike domain", "okta", { email: "ada@аcme.example" }],
      [
        "a letter that only lower-cases into the domain",
        "okta",
        { email: "ada@ac\u212Ae.example" },
      ],
      ["a full-width address", "okta", { email: "ada@ａcme.example" }],
      ["two addresses in one", "okta", { email: "ada@other.example,ada@acme.example" }],
      ["an unverified email", "okta", unverified(false)],
      ["an unverified email, in words", "okta", unverified("false")],
      ["an email nobody says is verified", "okta", unverified(undefined)],
      ["an email only one answer calls verified", "okta", { profile: { email_verified: false } }],
      ["another Entra directory", "entra", { idToken: { tid: otherTenant } }],
      ["no Entra directory", "entra", { idToken: { tid: undefined } }],
      [
        "an Entra guest",
        "entra",
        { idToken: { idp: `https://sts.windows.net/${otherTenant}/`, acct: 1 } },
      ],
      ["an Entra guest known only by `idp`", "entra", { idToken: { idp: "live.com" } }],
      ["an Entra guest known only by `acct`", "entra", { idToken: { acct: 1 } }],
      ["a private Google account with a work address", "google", { idToken: { hd: undefined } }],
      ["a member of another Google Workspace", "google", { idToken: { hd: "other.example" } }],
    ])("refuses %s", async (_what, kind, twist) => {
      const provider = kinds[kind]();
      await register("acme", provider);
      const ended = await companySignIn(browse(), provider, {
        ...ada,
        email: "ada@acme.example",
        ...twist,
      });
      expect(ended.statusCode, ended.body).toBe(200);
      expect(ended.body).toContain(refusedTitle);
      expect(await rows()).toEqual({ users: [], accounts: [], sessions: [] });
    });

    it.each<[string, (provider: ScriptedProvider) => Partial<ScriptedPerson>]>([
      ["another issuer", () => ({ idToken: { iss: "https://login.other.example" } })],
      ["another client", () => ({ idToken: { aud: "someone-else" } })],
      ["another subject than its ID token", () => ({ profile: { sub: "okta-mallory" } })],
      [
        "a signature that is not the provider's",
        (provider) => {
          provider.forged = true;
          return {};
        },
      ],
    ])("tells the app the sign-in failed for %s", async (_what, twist) => {
      const okta = await acme();
      const ended = await companySignIn(browse(), okta, { ...ada, ...twist(okta) });
      expect(appAnswer(ended).searchParams.get("error")).toBe("server_error");
      expect(await rows()).toEqual({ users: [], accounts: [], sessions: [] });
    });

    it("signs nobody in on a domain that is unproven or lost", async () => {
      const okta = await acme();
      const { access_token: token } = await companyTokens(browse(), okta, ada);
      const browser = browse();
      const started = await toProvider(browser, desktop());
      const [[name, value] = ["", ""]] = [...dns];
      dns.delete(name);
      expect(await companies.check("acme")).toMatchObject([
        { domains: [{ domain: "acme.example", result: "not-found" }] },
      ]);

      const ended = await browser.open(location(await browser.open(okta.signIn(started, ada))));
      expect(ended.body).toContain(refusedTitle);
      const page = await browser.open(location(await browser.open(desktop().url)));
      const refused = await browser.post("/sign-in/company", {
        ...hidden(page),
        email: "ada@acme.example",
      });
      expect(refused.body).toContain(setUpNowhere);

      dns.set(name, value);
      await companies.check();
      const again = await companyTokens(browse(), okta, ada);
      expect(subject(again.access_token)).toBe(subject(token));
    });
  });

  describe("an Account that already exists", () => {
    const sam = { email: "ada@acme.example", name: "Ada", sub: "google-ada" };

    it("is never linked by its email; its owner signs in to it and connects the company", async () => {
      const okta = await acme();
      const before = await googleTokens(browse(), sam);
      expect(await companyOf(before.access_token)).toBeNull();

      const browser = browse();
      const app = desktop();
      const refused = await companySignIn(browser, okta, ada, app);
      expect(refused.statusCode, refused.body).toBe(200);
      expect(refused.body).toContain(existsTitle);
      // Under `no-referrer` a browser would post its forms as `Origin: null`.
      expect(refused.headers["referrer-policy"]).toBe("same-origin");
      expect(await rows()).toMatchObject({
        users: [{ companyId: null }],
        accounts: [{ providerId: "google" }],
      });
      expect((await rows()).sessions).toHaveLength(1);

      // The old way, once, then the question, then the company's own sign-in again.
      google = sam;
      const signedIn = await throughGoogle(
        browser,
        await browser.post("/sign-in/google", hidden(refused)),
      );
      expect(location(signedIn).pathname).toBe("/sign-in/company/connect");
      const question = await browser.open(location(signedIn));
      expect(question.body).toContain("Connect Acme?");
      expect(question.body).toContain("signed in as ada@acme.example");
      expect((await rows()).accounts).toHaveLength(1);
      const authorize = location(await browser.post("/sign-in/company/connect", hidden(question)));
      const { access_token: token } = await tokens(
        browser,
        app,
        await browser.open(okta.signIn(authorize, ada)),
      );
      expect(subject(token)).toBe(subject(before.access_token));
      expect(await companyOf(token)).toBe("company.acme");

      // From then on either sign-in opens it.
      const company = await companyTokens(browse(), okta, ada);
      const withGoogle = await googleTokens(browse(), sam);
      expect(new Set([company, withGoogle].map((each) => subject(each.access_token)))).toEqual(
        new Set([subject(token)]),
      );
      expect((await rows()).users).toHaveLength(1);
    });

    it("connects only what the person signed in to a moment ago, in this browser, by pressing Connect", async () => {
      const okta = await acme();
      await googleTokens(browse(), sam);
      const connected = async () =>
        (await rows()).accounts.some(({ providerId }) => providerId === "company.acme");

      // Signed in, but the company sign-in was started without Connect.
      const browser = browse();
      await googleTokens(browser, sam);
      expect((await companySignIn(browser, okta, ada)).body).toContain(existsTitle);

      // Not signed in at all, or not lately.
      const form = async (target: TestBrowser) =>
        hidden(await target.open(location(await target.open(desktop({}).url))));
      const stranger = browse();
      const asked = await stranger.post("/sign-in/company/connect", await form(stranger));
      expect(asked.body).toContain("Enter your work email");
      const signedIn = await form(browser);
      const old = new Date(Date.now() - 16 * 60_000);
      await database.updateTable("authSessions").set({ createdAt: old }).execute();
      const late = await browser.post("/sign-in/company/connect", signedIn);
      expect(late.body).toContain("Enter your work email");

      const connect = async (person: ScriptedPerson, meanwhile = async () => {}) => {
        const recent = browse();
        await googleTokens(recent, sam);
        const authorize = location(
          await recent.post("/sign-in/company/connect", await form(recent)),
        );
        await meanwhile();
        const back = await recent.open(okta.signIn(authorize, person));
        return recent.open(location(back));
      };
      // Somebody else signs in at the provider, or the person signed out meanwhile.
      const other = { sub: "okta-grace", email: "grace@acme.example" };
      expect((await connect(other)).body).toContain(refusedTitle);
      const signOut = async () => {
        await database.deleteFrom("authSessions").execute();
      };
      expect((await connect(ada, signOut)).body).toContain(refusedTitle);
      const age = async () => {
        await database.updateTable("authSessions").set({ createdAt: old }).execute();
      };
      expect((await connect(ada, age)).body).toContain(refusedTitle);
      expect(await connected()).toBe(false);
      expect((await rows()).users).toHaveLength(1);

      // Another site can neither press Connect nor hand over whose session to use.
      const crossSite = await server.inject({
        method: "POST",
        url: "/sign-in/company/connect",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          host: publicOrigin.host,
          origin: "https://evil.example",
        },
        payload: "",
      });
      expect(crossSite.statusCode).toBe(403);
    });

    it("of a company stays with its first owner when somebody new gets their address", async () => {
      const okta = await acme();
      const { access_token: token } = await companyTokens(browse(), okta, ada);
      const successor = { sub: "okta-new-ada", email: "ada@acme.example" };
      expect((await companySignIn(browse(), okta, successor)).body).toContain(refusedTitle);
      const { accounts } = await rows();
      expect(accounts).toEqual([
        { accountId: ada.sub, providerId: "company.acme", userId: subject(token) },
      ]);
    });

    it("of a company takes no Google sign-in with the same email either", async () => {
      const okta = await acme();
      const { access_token: token } = await companyTokens(browse(), okta, ada);
      google = sam;
      const browser = browse();
      const app = desktop({ provider: "google", login_hint: "google" });
      const signIn = await browser.open(location(await browser.open(app.url)));
      const ended = await browser.open(location(await throughGoogle(browser, signIn)));
      expect(ended.body).toContain("This account signs in with your company");
      expect(ended.body).toMatch(/href="\/sign-in\/company\?[^"]+client_id/u);
      expect(await rows()).toMatchObject({ accounts: [{ providerId: "company.acme" }] });
      expect((await rows()).accounts).toHaveLength(1);
      expect(await companyOf(token)).toBe("company.acme");
    });

    it("that is the synthetic purchase's is never opened or connected by a company", async () => {
      const okta = await acme();
      const browser = browse();
      const made = await browser.post("/sign-in/app-review", synthetic);
      expect(made.statusCode, made.body).toBe(302);
      const person = { sub: "okta-synthetic", email: synthetic.email };
      const refused = await companySignIn(browser, okta, person, desktop(), synthetic.email);
      expect(refused.body).toContain(existsTitle);
      const page = await browser.open(location(await browser.open(desktop({}).url)));
      const authorize = location(await browser.post("/sign-in/company/connect", hidden(page)));
      const ended = await browser.open(okta.signIn(authorize, person));
      expect(location(ended).pathname).toBe("/sign-in/failed");
      const left = await rows();
      expect(left.accounts).toEqual([]);
      expect(left.users).toMatchObject([{ companyId: null, email: synthetic.email }]);
    });
  });

  describe("a person whose email changes at the provider", () => {
    it("keeps the old one when another Account has the new one, or it is outside the company", async () => {
      const okta = await acme();
      const grace = { sub: "okta-grace", email: "grace@acme.example" };
      const { access_token: token } = await companyTokens(browse(), okta, ada);
      await companyTokens(browse(), okta, grace);
      const taken = await companyTokens(browse(), okta, { ...ada, email: grace.email });
      expect(subject(taken.access_token)).toBe(subject(token));
      const outside = await companySignIn(browse(), okta, { ...ada, email: "ada@other.example" });
      expect(outside.body).toContain(refusedTitle);
      expect((await rows()).users.map(({ email }) => email)).toEqual([
        "ada@acme.example",
        "grace@acme.example",
      ]);
    });

    it("frees the old one for somebody new, and keeps a connected Google sign-in", async () => {
      const okta = await acme();
      const atGoogle = { email: "ada@acme.example", name: "Ada", sub: "google-ada" };
      const before = await googleTokens(browse(), atGoogle);
      const browser = browse();
      const refused = await companySignIn(browser, okta, ada);
      const signedIn = await throughGoogle(
        browser,
        await browser.post("/sign-in/google", hidden(refused)),
      );
      const question = await browser.open(location(signedIn));
      const authorize = location(await browser.post("/sign-in/company/connect", hidden(question)));
      await browser.open(okta.signIn(authorize, ada));

      await companyTokens(browse(), okta, { ...ada, email: "ada.king@acme.example" });
      const after = await googleTokens(browse(), atGoogle);
      expect(subject(after.access_token)).toBe(subject(before.access_token));
      const successor = { sub: "okta-new-ada", email: "ada@acme.example" };
      const theirs = await companyTokens(browse(), okta, successor);
      expect(subject(theirs.access_token)).not.toBe(subject(before.access_token));
      expect((await rows()).users.map(({ email }) => email)).toEqual([
        "ada.king@acme.example",
        "ada@acme.example",
      ]);
    });
  });

  describe("an email the operator allows once", () => {
    const again = { sub: "okta-ada-again", email: "ada@acme.example" };

    it("opens the person's Account for whom the company's IT made anew, once", async () => {
      const okta = await acme();
      const before = await companyTokens(browse(), okta, ada);
      expect((await companySignIn(browse(), okta, again)).body).toContain(refusedTitle);

      const allowed = await companies.allow("acme", " Ada@Acme.example ");
      expect(allowed).toMatchObject({ email: "ada@acme.example", usedAt: null, otherSignIns: [] });
      const days = (allowed.until.getTime() - Date.now()) / (24 * 60 * 60_000);
      expect(days).toBeGreaterThan(6.9);
      expect(days).toBeLessThanOrEqual(7);
      // Whoever still had it open is signed out before somebody else can open it.
      expect((await ask(accountProfilePath, before.access_token)).statusCode).toBe(401);
      expect((await companies.list())[0]?.allowed).toMatchObject([
        { email: "ada@acme.example", usedAt: null },
      ]);

      // A sign-in that is refused uses nothing up, and nobody else's email is allowed.
      const unverified = { email_verified: false };
      await companySignIn(browse(), okta, { ...again, idToken: unverified, profile: unverified });
      await companyTokens(browse(), okta, { sub: "okta-grace", email: "grace@acme.example" });
      expect(allowancesUsed).toEqual([]);

      const after = await companyTokens(browse(), okta, again);
      expect(subject(after.access_token)).toBe(subject(before.access_token));
      expect(allowancesUsed).toEqual([
        { company: "acme", accountId: subject(before.access_token) },
      ]);
      expect((await companies.list())[0]?.allowed).toMatchObject([{ usedAt: expect.any(Date) }]);
      const bound = (await rows()).accounts.filter(
        ({ userId }) => userId === subject(before.access_token),
      );
      expect(bound).toMatchObject([{ accountId: again.sub, providerId: "company.acme" }]);

      // Used up: from now on it is this person's, and neither the old subject's nor a third's.
      await companyTokens(browse(), okta, again);
      for (const stranger of [ada, { ...again, sub: "okta-third" }])
        expect((await companySignIn(browse(), okta, stranger)).body).toContain(refusedTitle);
      expect(allowancesUsed).toHaveLength(1);
    });

    it("leaves nobody who opened the Account before beside whoever opens it next", async () => {
      const okta = await acme();
      const before = await companyTokens(browse(), okta, ada);
      await companies.allow("acme", ada.email);
      // The person so far, renamed by IT, gets an Account of their own and leaves the email alone.
      const renamed = await companyTokens(browse(), okta, {
        ...ada,
        email: "ada.old@acme.example",
      });
      expect(subject(renamed.access_token)).not.toBe(subject(before.access_token));
      expect(allowancesUsed).toEqual([]);
      const after = await companyTokens(browse(), okta, again);
      expect(subject(after.access_token)).toBe(subject(before.access_token));

      // Whoever is quicker uses it up. Allowed once more, the Account is the next one's alone.
      const third = { ...again, sub: "okta-third" };
      await companies.allow("acme", ada.email);
      const quicker = await companyTokens(browse(), okta, again);
      expect((await companySignIn(browse(), okta, third)).body).toContain(refusedTitle);
      await companies.allow("acme", ada.email);
      expect((await ask(accountProfilePath, quicker.access_token)).statusCode).toBe(401);
      await companyTokens(browse(), okta, third);
      expect((await companySignIn(browse(), okta, again)).body).toContain(refusedTitle);
      expect((await ask(accountProfilePath, quicker.access_token)).statusCode).toBe(401);
    });

    it("lapses after its seven days", async () => {
      const okta = await acme();
      await companyTokens(browse(), okta, ada);
      await companies.allow("acme", "ada@acme.example");
      await database
        .updateTable("companyAllowances")
        .set({ expiresAt: new Date(Date.now() - 1_000) })
        .execute();
      expect((await companySignIn(browse(), okta, again)).body).toContain(refusedTitle);
      await companies.allow("acme", "ada@acme.example");
      await companyTokens(browse(), okta, again);
    });

    it("brings people back after their company changed its provider", async () => {
      const okta = await acme();
      const before = await companyTokens(browse(), okta, ada);
      await companies.remove("acme");
      const entra = new ScriptedProvider("entra", "");
      await register("acme", entra);
      const moved = { sub: "entra-ada", email: "ada@acme.example" };
      expect((await companySignIn(browse(), entra, moved)).body).toContain(existsTitle);

      await companies.allow("acme", "ada@acme.example");
      const after = await companyTokens(browse(), entra, moved);
      expect(subject(after.access_token)).toBe(subject(before.access_token));
      expect(await companyOf(after.access_token)).toBe("company.acme");
      await companyTokens(browse(), entra, moved);
      expect((await rows()).accounts).toMatchObject([{ accountId: "entra-ada" }]);
    });

    it("is refused for an Account that never was the company's", async () => {
      const okta = await acme();
      const globex = new ScriptedProvider("okta", "login.globex.example");
      await register("globex", globex);
      await companyTokens(browse(), okta, ada);
      await googleTokens(browse(), { email: "sam@acme.example", name: "Sam", sub: "google-sam" });
      await browse().post("/sign-in/app-review", synthetic);
      for (const [company, email, message] of [
        ["acme", "sam@acme.example", "does not belong to company acme"],
        ["acme", synthetic.email, "does not belong to company acme"],
        ["acme", "nobody@acme.example", "No Account has the email"],
        ["acme", "sam@other.example", "other.example is not a proven domain of company acme"],
        ["globex", "ada@acme.example", "acme.example is not a proven domain of company globex"],
        ["nobody", "ada@acme.example", "Company nobody was not found"],
      ] as const)
        await expect(companies.allow(company, email), email).rejects.toThrow(message);

      // Nor may a second company take over what still is the first one's.
      await companies.change("acme", { domains: ["acme-old.example"] });
      const taken = await companies.change("globex", { domains: ["acme.example"] });
      for (const { record: txt } of taken.domains) dns.set(txt.name, txt.value);
      await companies.check("globex");
      await expect(companies.allow("globex", "ada@acme.example")).rejects.toThrow(
        "does not belong to company globex",
      );
      expect(await rows()).toMatchObject({ users: expect.any(Array) });
      expect((await companies.list()).flatMap(({ allowed }) => allowed)).toEqual([]);
    });

    it("is refused after a removal by which the company had already lost the domain", async () => {
      const okta = await acme();
      await companyTokens(browse(), okta, ada);
      dns.clear();
      await companies.check("acme");
      await companies.remove("acme");
      await register("acme", new ScriptedProvider("entra", ""));
      await expect(companies.allow("acme", "ada@acme.example")).rejects.toThrow(
        "does not belong to company acme",
      );
    });
  });

  describe("more than one company", () => {
    const globex = async () => {
      const okta = new ScriptedProvider("okta", "login.globex.example");
      await register("globex", okta);
      return okta;
    };

    it("keeps a person of two companies in two Accounts, and lets neither speak for the other", async () => {
      const [first, second] = [await acme(), await globex()];
      const one = await companyTokens(browse(), first, ada);
      const signIn = (person: ScriptedPerson) =>
        companySignIn(browse(), second, person, desktop(), "ada@globex.example");
      expect((await signIn({ ...ada })).body).toContain(refusedTitle);

      // The same subject at another issuer is somebody else.
      const browser = browse();
      const app = desktop();
      const authorize = await toProvider(browser, app, "ada@globex.example");
      const other = { sub: ada.sub, email: "ada@globex.example" };
      const two = await tokens(browser, app, await browser.open(second.signIn(authorize, other)));
      expect(subject(two.access_token)).not.toBe(subject(one.access_token));
      expect(await companyOf(one.access_token)).toBe("company.acme");
      expect(await companyOf(two.access_token)).toBe("company.globex");
    });

    it("lets one company hold a domain, and moves no Account when the domain changes hands", async () => {
      const [first, second] = [await acme(), await globex()];
      const { access_token: token } = await companyTokens(browse(), first, ada);
      await expect(
        companies.change("globex", { domains: ["globex.example", "ACME.example"] }),
      ).rejects.toThrow("acme.example belongs to company acme");
      expect((await companies.list())[1]?.domains).toHaveLength(1);

      await companies.change("acme", { domains: ["acme-old.example"] });
      const moved = await companies.change("globex", {
        domains: ["globex.example", "acme.example"],
      });
      for (const { record: txt } of moved.domains) dns.set(txt.name, txt.value);
      await companies.check("globex");
      const person = { sub: "globex-ada", email: "ada@acme.example" };
      expect((await companySignIn(browse(), second, person)).body).toContain(refusedTitle);
      expect(await companyOf(token)).toBe("company.acme");
    });

    it("never hands one provider's answer to another, or uses an answer twice", async () => {
      const [honest, rogue] = [await acme(), await globex()];
      // The rogue provider sends the browser on to the honest one, hoping for its code.
      const browser = browse();
      const started = await toProvider(browser, desktop(), "ada@globex.example");
      const lured = new URL(honest.shape.authorize);
      lured.search = new URLSearchParams({
        client_id: honest.clientId,
        code_challenge: started.searchParams.get("code_challenge") ?? "",
        redirect_uri: `${publicOrigin.origin}/api/auth/sso/callback/company.acme`,
        state: started.searchParams.get("state") ?? "",
      }).toString();
      const mixed = await browser.open(location(await browser.open(honest.signIn(lured, ada))));
      expect(mixed.statusCode).toBe(400);
      expect(mixed.body).toContain("This sign-in page expired");
      expect(rogue.codesSeen).toEqual([]);
      expect(honest.codesSeen).toEqual([]);

      // One answer, once, in the browser that asked.
      const back = honest.signIn(await toProvider(browser, desktop()), ada);
      const elsewhere = await browse().open(back);
      expect(location(elsewhere).searchParams.get("error")).toBe("state_mismatch");
      expect((await rows()).sessions).toEqual([]);
      const mine = honest.signIn(await toProvider(browser, desktop()), ada);
      expect(location(await browser.open(mine)).pathname).toBe("/consent");
      const replayed = await browser.open(location(await browser.open(mine)));
      expect(replayed.body).toContain("This sign-in page expired");
      expect(honest.codesSeen).toHaveLength(1);
      expect((await rows()).sessions).toHaveLength(1);
    });
  });

  it("signs a company's people out everywhere when it is removed, and leaves everyone else", async () => {
    const okta = await acme();
    const browser = browse();
    const company = await companyTokens(browser, okta, ada);
    const other = await googleTokens(browse(), {
      email: "sam@else.example",
      name: "Sam",
      sub: "google-sam",
    });
    const underWay = browse();
    const authorize = await toProvider(underWay, desktop());
    expect(await companies.remove("acme")).toEqual({ removed: "acme", signedOut: 1 });

    expect((await ask(accountProfilePath, company.access_token)).statusCode).toBe(401);
    const renewed = await server.inject({
      headers: { "content-type": "application/x-www-form-urlencoded", host: publicOrigin.host },
      method: "POST",
      payload: new URLSearchParams({
        client_id: opensteerDesktopClient.clientId,
        grant_type: "refresh_token",
        refresh_token: company.refresh_token,
      }).toString(),
      url: "/api/auth/oauth2/token",
    });
    expect(renewed.statusCode, renewed.body).toBe(400);
    expect(await companyOf(other.access_token)).toBeNull();
    const late = await underWay.open(location(await underWay.open(okta.signIn(authorize, ada))));
    expect(appAnswer(late).searchParams.get("error")).toBe("server_error");

    // It is an ordinary Account now: Google opens it for whoever has its email, the person or
    // somebody who gets the address later. That one was there first keeps nobody out.
    for (const sub of ["google-ada", "google-successor"]) {
      const back = await googleTokens(browse(), { email: "ada@acme.example", name: "Ada", sub });
      expect(subject(back.access_token)).toBe(subject(company.access_token));
      expect(await companyOf(back.access_token)).toBeNull();
    }
  });

  it("finishes a removal that broke off, and lets nobody of the company in meanwhile", async () => {
    const okta = await acme();
    const grace = { sub: "okta-grace", email: "grace@acme.example" };
    const tokensOf = [
      await companyTokens(browse(), okta, ada),
      await companyTokens(browse(), okta, grace),
    ].map(({ access_token }) => access_token);
    const underWay = browse();
    const authorize = await toProvider(underWay, desktop());
    // People are signed out one after another, by their Account's ID: the second one fails.
    const [first, second] = tokensOf.map(subject).sort();
    const tokenOf = (id = "") => tokensOf.find((token) => subject(token) === id) ?? "";
    await sql`create function public.refuse_sign_out() returns trigger language plpgsql as $$
      begin raise exception 'broken off'; end $$`.execute(database);
    await sql`create trigger refuse_sign_out before delete on public.auth_sessions
      for each row when (old.user_id = ${sql.lit(second ?? "")})
      execute function public.refuse_sign_out()`.execute(database);
    try {
      await expect(companies.remove("acme")).rejects.toThrow("broken off");
      expect((await ask(accountProfilePath, tokenOf(first))).statusCode).toBe(401);
      expect((await ask(accountProfilePath, tokenOf(second))).statusCode).toBe(200);
      expect((await companies.list()).map(({ people }) => people)).toEqual([1]);

      const late = await underWay.open(location(await underWay.open(okta.signIn(authorize, ada))));
      expect(late.body).toContain(refusedTitle);
      const again = await browse().post("/sign-in/company", { email: "ada@acme.example" });
      expect(again.body).toContain(setUpNowhere);
      for (const change of [{ domains: ["acme.example"] }, { name: "Acme Corp" }])
        await expect(companies.change("acme", change)).rejects.toThrow(
          "Company acme is being removed. Run remove again to finish that.",
        );
    } finally {
      await sql`drop function public.refuse_sign_out cascade`.execute(database);
    }
    expect(await companies.remove("acme")).toEqual({ removed: "acme", signedOut: 1 });
    expect((await ask(accountProfilePath, tokenOf(second))).statusCode).toBe(401);
    expect(await companies.list()).toEqual([]);
    expect((await rows()).accounts).toEqual([]);

    // Both still count as the company's own people when it comes back.
    await register("acme", new ScriptedProvider("entra", ""));
    for (const { email } of [ada, grace])
      expect(await companies.allow("acme", email)).toMatchObject({ usedAt: null });
  });

  it("leaves a company alone that was added again while an earlier removal had not ended", async () => {
    const okta = await acme();
    const before = await companyTokens(browse(), okta, ada);
    let after = before;
    const begin = database.transaction.bind(database);
    const transactions = vi.spyOn(database, "transaction");
    // Before the slow run signs out its first person, a second one does all of it.
    transactions.mockImplementationOnce(begin).mockImplementationOnce(() => {
      const next = begin();
      const execute = next.execute.bind(next);
      return Object.assign(next, {
        execute: async (work: Parameters<typeof execute>[0]) => {
          expect(await companies.remove("acme")).toEqual({ removed: "acme", signedOut: 1 });
          await register("acme", okta);
          await companies.allow("acme", ada.email);
          after = await companyTokens(browse(), okta, ada);
          return execute(work);
        },
      });
    });
    try {
      expect(await companies.remove("acme")).toEqual({ removed: "acme", signedOut: 0 });
    } finally {
      transactions.mockRestore();
    }
    expect(subject(after.access_token)).toBe(subject(before.access_token));
    expect((await ask(accountProfilePath, before.access_token)).statusCode).toBe(401);
    expect((await ask(accountProfilePath, after.access_token)).statusCode).toBe(200);
    expect(await companies.list()).toMatchObject([
      { id: "acme", people: 1, domains: [{ provenAt: expect.any(Date) }] },
    ]);
    await companyTokens(browse(), okta, ada);
  });

  it("asks the database nothing more for someone without a company, from sign-in to token", async () => {
    await acme();
    // The first request of each also reads the database's schema.
    await phoneSignIn(server, "first");
    await phoneSignIn(plainServer, "second");
    const [withCompanies, without] = [
      await phoneSignIn(server, "third"),
      await phoneSignIn(plainServer, "fourth"),
    ];
    expect(withCompanies.length).toBeGreaterThan(20);
    expect(withCompanies.length).toBe(without.length);
    expect(withCompanies.filter((statement) => /compan/iu.test(statement))).toEqual([]);
  });

  /** A phone's whole first sign-in with Google and its profile: the statements it took. */
  async function phoneSignIn(account: typeof server, person: string): Promise<string[]> {
    const phone = new TestBrowser(account, publicOrigin, "Mozilla/5.0 (iPhone)");
    statements.length = 0;
    google = { email: `${person}@else.example`, name: "Sam", sub: `google-${person}` };
    const app = appRequest(publicOrigin, opensteerMobileClient);
    const signIn = await phone.open(location(await phone.open(app.url)));
    const consent = location(await throughGoogle(phone, signIn));
    const answer = appAnswer(await phone.accept(consent));
    const exchanged = await exchangeCode(
      account,
      publicOrigin,
      opensteerMobileClient,
      app.verifier,
      answer,
    );
    const { access_token: token } = exchanged.json<{ access_token: string }>();
    const profile = await account.inject({
      url: accountProfilePath,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(profile.json()).toMatchObject({ name: "Sam", signInProvider: "google" });
    return [...statements];
  }

  it("keeps every other route of the plugin closed", async () => {
    await acme();
    const { access_token: token } = await googleTokens(browse(), {
      email: "sam@else.example",
      sub: "google-sam",
    });
    for (const [method, path] of [
      ["POST", "/sign-in/sso"],
      ["POST", "/sign-in/sso/"],
      ["POST", "/sso/register"],
      ["POST", "/sso/update-provider"],
      ["POST", "/sso/delete-provider"],
      ["GET", "/sso/providers"],
      ["GET", "//sso/providers"],
      ["GET", "/sso/get-provider?providerId=company.acme"],
      ["GET", "/sso/callback?code=a&state=b"],
      ["GET", "/sso/saml2/sp/metadata?providerId=company.acme"],
      ["POST", "/sso/saml2/sp/acs/company.acme"],
    ] as const) {
      const response = await server.inject({
        method,
        url: `/api/auth${path}`,
        headers: {
          authorization: `Bearer ${token}`,
          host: publicOrigin.host,
          origin: publicOrigin.origin,
          "content-type": "application/json",
        },
        ...(method === "POST" ? { payload: "{}" } : {}),
      });
      expect(response.statusCode, path).toBe(404);
    }
    const posted = await server.inject({
      method: "POST",
      url: "/api/auth/sso/callback/company.acme",
      headers: { host: publicOrigin.host, "content-type": "application/x-www-form-urlencoded" },
      payload: "code=a&state=b",
    });
    expect(posted.statusCode).toBe(400);
  });

  it("stores the client secret sealed, for that one client", async () => {
    const okta = await acme();
    const read = () =>
      database.selectFrom("companies").select("oidcConfig").executeTakeFirstOrThrow();
    const { oidcConfig } = await read();
    expect(oidcConfig).toContain(okta.clientId);
    expect(oidcConfig).not.toContain(okta.clientSecret);
    expect(JSON.stringify(await companies.list())).not.toContain("hts1.");

    // A new secret works at the next sign-in, and the old one is gone.
    okta.clientSecret = "a-new-secret";
    expect(appAnswer(await companySignIn(browse(), okta, ada)).searchParams.get("error")).toBe(
      "server_error",
    );
    await companies.change("acme", { clientSecret: "a-new-secret" });
    await companyTokens(browse(), okta, ada);

    // Copied beside another client, it does not open.
    const moved = (await read()).oidcConfig.replace(okta.clientId, "another-client");
    await database.updateTable("companies").set({ oidcConfig: moved }).execute();
    await expect(companies.list()).rejects.toThrow();
  });
});
