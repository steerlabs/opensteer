import { digestSecret } from "@opensteer/shared/secretDigest";
import { delay } from "@opensteer/shared/delay";
import { createHash, createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { SignJWT, exportJWK } from "jose";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createId,
  NativeOAuthRegistrationMetadataSchema,
  opensteerHostNativeOAuthClients,
  type AuthenticatedSession,
  type NativeOAuthClient,
} from "@opensteer/core";
import { createDatabase, migrateToLatest } from "@opensteer/database";
import { sql, type Transaction } from "kysely";
import type { DatabaseSchema } from "@opensteer/database";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { IdentityService } from "./identity-service.js";
import { issueLocalAdministratorPasswordRecovery } from "./operator-password-reset.js";

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const database = createDatabase({
  applicationName: "opensteer-identity-integration-test",
  connectionString: databaseUrl ?? "postgres://unconfigured",
  maxConnections: 4,
});
const hostKeyFingerprint = `sha256:${"A".repeat(43)}`;
const accountIssuer = "https://accounts.example.test";

/** What the Home's claim route adds to a managed claim: the Account link, committed with its owner. */
function accountLinked(subject: string, issuer = accountIssuer, cloudComputerId = "cc_1") {
  return {
    cloudComputerId,
    issuer,
    subject,
    commit: async (transaction: Transaction<DatabaseSchema>, existing: boolean) => {
      if (existing) return;
      const now = new Date();
      await transaction
        .insertInto("personalRemoteAccountLink")
        .values({
          challengeId: cloudComputerId,
          grantId: "grant",
          hostCredential: "credential",
          issuer,
          linkGeneration: "1",
          linkedAt: now,
          singletonKey: "opensteer-account",
          state: "active",
          subject,
          updatedAt: now,
        })
        .executeTakeFirstOrThrow();
    },
  };
}

integration("IdentityService", () => {
  beforeAll(async () => {
    await migrateToLatest(database);
  });

  beforeEach(async () => {
    await sql`
      truncate table
        personal_remote_session_grant_uses,
        personal_remote_sessions,
        personal_remote_account_link,
        host_account_adoption_proofs,
        host_oauth_consents,
        host_oauth_access_tokens,
        host_oauth_refresh_tokens,
        host_oauth_clients,
        auth_jwks,
        auth_rate_limits,
        auth_verifications,
        auth_admissions,
        auth_sso_providers,
        owner_enrollments,
        security_audit,
        auth_accounts,
        auth_sessions,
        users,
        deployment_predecessors,
        deployments
      restart identity cascade
    `.execute(database);
    await database
      .insertInto("personalRemoteAccess")
      .values({
        singletonKey: "personal",
        generation: 0,
        mode: "off",
        routeOrigin: null,
        updatedAt: new Date(),
      })
      .onConflict((c) => c.column("singletonKey").doNothing())
      .execute();
    await database
      .updateTable("personalRemoteAccess")
      .set({ generation: 0, mode: "off", routeOrigin: null, updatedAt: new Date() })
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();
    await sql`
      insert into principals(id, kind, user_id, display_name)
      values ('pri_00000000-0000-4000-8000-000000000001', 'system', null, 'Opensteer')
      on conflict (id) do nothing
    `.execute(database);
  });

  afterAll(async () => {
    await database.destroy();
  });

  it("creates a token-free password session with idle and absolute policy", async () => {
    const identity = new IdentityService(database, {
      deployment: { kind: "personal", name: null },
      localPasswordEnabled: true,
      oidcProviders: [],
      publicOrigin: new URL("http://127.0.0.1:4310"),
      secret: "identity-test-secret-that-is-at-least-thirty-two-bytes",
      exposure: "networked",
      signupPolicy: "open",
    });
    const requestHeaders = new Headers({
      origin: "http://127.0.0.1:4310",
      "user-agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
    });
    const result = await identity.signUpPassword(
      {
        displayName: "Alice",
        email: "ALICE@example.com",
        password: "correct horse battery staple",
      },
      requestHeaders,
    );

    expect(result.data.session.user.email).toBe("alice@example.com");
    expect(JSON.stringify(result.data)).not.toMatch(/token/i);
    const setCookie = result.headers
      .getSetCookie()
      .find((value) => value.includes("opensteer.session"));
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");

    for (const email of ["alice@example.com", "missing@example.com"]) {
      await expect(
        identity.signInPassword({ email, password: "definitely not the password" }, requestHeaders),
      ).rejects.toMatchObject({
        code: "unauthorized",
        message: "Email or password is incorrect",
      });
    }

    const cookieHeaders = new Headers(requestHeaders);
    cookieHeaders.set("cookie", setCookie!.split(";", 1)[0]!);
    const authenticated = await identity.authenticate(cookieHeaders);
    expect(authenticated?.user.id).toBe(result.data.session.user.id);

    const stored = await database
      .selectFrom("authSessions")
      .selectAll()
      .where("id", "=", result.data.session.id)
      .executeTakeFirstOrThrow();
    expect(stored.absoluteExpiresAt.getTime() - stored.createdAt.getTime()).toBe(
      30 * 24 * 60 * 60 * 1_000,
    );
    // Frozen 1.6 cookie format: URL-encoded token + base64 HMAC-SHA256.
    const signature = createHmac("sha256", "identity-test-secret-that-is-at-least-thirty-two-bytes")
      .update(stored.token)
      .digest("base64");
    const upgraded = identityService({ publicOrigin: new URL("https://host.example.com") });
    await expect(
      upgraded.authenticate(
        new Headers({
          cookie: `__Host-opensteer.session=${encodeURIComponent(`${stored.token}.${signature}`)}`,
          origin: "https://host.example.com",
        }),
      ),
    ).resolves.toMatchObject({ id: stored.id, user: { id: stored.userId } });
    // The stored label is what a person would call the device, not the header.
    expect(stored.deviceLabel).toBe("Chrome on Mac");
    expect(stored).toMatchObject({
      accountIssuer: null,
      accountSubject: null,
      createdVia: null,
      grantId: null,
    });

    expect(await identity.listSessions(result.data.session)).toEqual([
      expect.objectContaining({
        current: true,
        deviceLabel: "Chrome on Mac",
        form: "computer",
        id: result.data.session.id,
      }),
    ]);
  });

  it("lets the local operator issue one-use browser recovery and revokes every session", async () => {
    const endedSessions: string[] = [];
    const identity = new IdentityService(database, {
      deployment: { kind: "personal", name: null },
      localPasswordEnabled: true,
      onSessionEnded: (sessionId) => endedSessions.push(sessionId),
      oidcProviders: [],
      publicOrigin: new URL("http://127.0.0.1:4310"),
      secret: "identity-test-secret-that-is-at-least-thirty-two-bytes",
      exposure: "loopback",
      signupPolicy: "open",
    });
    const requestHeaders = new Headers({
      origin: "http://127.0.0.1:4310",
      "user-agent": "Opensteer recovery integration test",
    });
    const first = await identity.signUpPassword(
      {
        displayName: "Local Owner",
        email: "owner@example.com",
        password: "forgotten local password",
      },
      requestHeaders,
    );
    await database
      .updateTable("users")
      .set({ updatedAt: new Date() })
      .where("id", "=", first.data.session.user.id)
      .executeTakeFirstOrThrow();
    const second = await identity.signInPassword(
      { email: "owner@example.com", password: "forgotten local password" },
      requestHeaders,
    );

    const recovery = await issueLocalAdministratorPasswordRecovery(database, {
      publicOrigin: new URL("http://127.0.0.1:4310"),
    });
    expect(recovery).toMatchObject({ email: "owner@example.com" });
    expect(recovery.url.pathname).toBe("/recover");
    expect(recovery.url.search).toBe("");
    const token = new URLSearchParams(recovery.url.hash.slice(1)).get("token");
    expect(token).toMatch(/^olpr_[A-Za-z0-9_-]{43}$/u);

    await identity.resetPasswordWithOperatorRecovery(token!, "replacement local password");
    expect(new Set(endedSessions)).toEqual(
      new Set([first.data.session.id, second.data.session.id]),
    );
    await expect(
      identity.signInPassword(
        { email: "owner@example.com", password: "forgotten local password" },
        requestHeaders,
      ),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      identity.signInPassword(
        { email: "owner@example.com", password: "replacement local password" },
        requestHeaders,
      ),
    ).resolves.toMatchObject({ data: { session: { user: { email: "owner@example.com" } } } });
    await expect(
      database
        .selectFrom("authSessions")
        .select("id")
        .where("id", "in", [first.data.session.id, second.data.session.id])
        .execute(),
    ).resolves.toEqual([]);
    await expect(
      identity.resetPasswordWithOperatorRecovery(token!, "another replacement password"),
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      database
        .selectFrom("securityAudit")
        .select("action")
        .where("targetId", "=", first.data.session.user.id)
        .where("action", "in", [
          "auth.password-recovery-issued-by-local-operator",
          "auth.password-reset-by-local-operator",
        ])
        .orderBy("createdAt", "asc")
        .execute(),
    ).resolves.toEqual([
      { action: "auth.password-recovery-issued-by-local-operator" },
      { action: "auth.password-reset-by-local-operator" },
    ]);
  });

  it("requires a browser-bound admission when signup is invite-only", async () => {
    const identity = new IdentityService(database, {
      deployment: { kind: "personal", name: null },
      localPasswordEnabled: true,
      oidcProviders: [],
      publicOrigin: new URL("http://127.0.0.1:4310"),
      secret: "identity-test-secret-that-is-at-least-thirty-two-bytes",
      exposure: "networked",
      signupPolicy: "invite-only",
    });
    await expect(
      identity.signUpPassword(
        {
          displayName: "Mallory",
          email: "mallory@example.com",
          password: "correct horse battery staple",
        },
        new Headers({ origin: "http://127.0.0.1:4310" }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await database.selectFrom("users").select("id").execute()).toEqual([]);
  });

  it.each(["personal"] as const)(
    "completes %s OIDC discovery, PKCE and sign-in with the appropriate provider-token custody",
    async (kind) => {
      const accessToken = "fixture-access-token-that-must-not-be-stored-in-plaintext";
      let expectedCodeChallenge: string | null = null;
      let tokenRequest:
        | {
            readonly authorization: string | undefined;
            readonly body: URLSearchParams;
          }
        | undefined;
      let userinfoAuthorization: string | undefined;
      const handleIssuerRequest = async (
        request: IncomingMessage,
        response: ServerResponse,
      ): Promise<void> => {
        const origin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
        if (request.method === "GET" && request.url === "/.well-known/openid-configuration") {
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              authorization_endpoint: `${origin}/authorize`,
              issuer: origin,
              jwks_uri: `${origin}/jwks`,
              token_endpoint: `${origin}/token`,
              userinfo_endpoint: `${origin}/userinfo`,
            }),
          );
          return;
        }
        if (request.method === "POST" && request.url === "/token") {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          tokenRequest = { authorization: request.headers.authorization, body };
          const challenge = createHash("sha256")
            .update(body.get("code_verifier") ?? "")
            .digest("base64url");
          if (
            expectedCodeChallenge === null ||
            challenge !== expectedCodeChallenge ||
            body.get("code") !== "fixture-code"
          ) {
            response.statusCode = 400;
            response.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              access_token: accessToken,
              expires_in: 3_600,
              token_type: "Bearer",
            }),
          );
          return;
        }
        if (request.method === "GET" && request.url === "/userinfo") {
          userinfoAuthorization = request.headers.authorization;
          response.setHeader("content-type", "application/json");
          response.end(
            JSON.stringify({
              email: "oidc-user@example.com",
              email_verified: true,
              name: "OIDC User",
              sub: "fixture-oidc-subject",
            }),
          );
          return;
        }
        response.statusCode = 404;
        response.end();
      };
      const issuer = createServer((request, response) => {
        void handleIssuerRequest(request, response).catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error("OIDC issuer failed")),
        );
      });
      await new Promise<void>((resolve, reject) => {
        issuer.once("error", reject);
        issuer.listen(0, "127.0.0.1", resolve);
      });
      try {
        const issuerOrigin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
        const publicOrigin = "http://127.0.0.1:4310";
        const configuredIssuerIdentity = identityService({
          localPasswordEnabled: false,
          oidcProviders: [
            {
              allowPrivateNetwork: false,
              clientId: "opensteer-test-client",
              clientSecret: "opensteer-test-client-secret",
              issuer: issuerOrigin,
              label: "Configured private SSO",
              providerId: "configured",
              trustedOrigins: [],
            },
          ],
          exposure: "networked",
          signupPolicy: "open",
        });
        const configuredIssuer = await configuredIssuerIdentity.beginOidcSignIn({
          headers: new Headers({ origin: publicOrigin }),
          providerId: "configured",
          returnPath: "/",
        });
        expect(configuredIssuer.status).toBe(200);
        expect(new URL(configuredIssuer.data.redirectUrl).origin).toBe(issuerOrigin);

        const logicalProviderId = "enterprise";
        const configuredProviderId = `oidc.${logicalProviderId}.${createHash("sha256")
          .update(issuerOrigin)
          .digest("base64url")
          .slice(0, 22)}`;
        const identity = identityService({
          localPasswordEnabled: false,
          oidcProviders: [
            {
              allowPrivateNetwork: true,
              clientId: "opensteer-test-client",
              clientSecret: "opensteer-test-client-secret",
              issuer: issuerOrigin,
              label: "Company SSO",
              providerId: logicalProviderId,
              trustedOrigins: [],
            },
          ],
          nativeOAuth: {
            clients: [
              nativeClient({
                clientId: "opensteer-desktop",
                redirectUris: ["com.opensteer.opensteer:/oauth/host-callback"],
              }),
            ],
          },
          exposure: "networked",
          signupPolicy: "invite-only",
        });
        if (kind === "personal") {
          const userId = await createUser("OIDC User");
          await database
            .updateTable("users")
            .set({ email: "oidc-user@example.com", emailVerified: true, updatedAt: new Date() })
            .where("id", "=", userId)
            .execute();
          await database
            .insertInto("authAccounts")
            .values({
              id: createId("authAccount"),
              userId,
              accountId: "fixture-oidc-subject",
              providerId: configuredProviderId,
              createdAt: new Date(),
              updatedAt: new Date(),
            })
            .execute();
        }
        await identity.initialize();
        const nativeAuthorization = new URL("/v1/auth/native/oauth2/authorize", publicOrigin);
        nativeAuthorization.searchParams.set("client_id", "opensteer-desktop");
        nativeAuthorization.searchParams.set(
          "code_challenge",
          createHash("sha256")
            .update("oidc-native-pkce-verifier-with-at-least-forty-three-characters")
            .digest("base64url"),
        );
        nativeAuthorization.searchParams.set("code_challenge_method", "S256");
        nativeAuthorization.searchParams.set(
          "redirect_uri",
          "com.opensteer.opensteer:/oauth/host-callback",
        );
        nativeAuthorization.searchParams.set("response_type", "code");
        nativeAuthorization.searchParams.set(
          "scope",
          "openid profile email offline_access host:access",
        );
        nativeAuthorization.searchParams.set("state", "oidc-native-state");
        const nativePrompt = await identity.handleNativeOAuthRequest(
          new Request(nativeAuthorization, { headers: { accept: "application/json" } }),
        );
        expect(nativePrompt.status).toBe(200);
        const nativePromptBody = (await nativePrompt.json()) as { url?: unknown };
        const nativeLoginUrl = new URL(String(nativePromptBody.url), publicOrigin);
        expect(nativeLoginUrl.pathname).toBe("/");
        const nativeOAuthQuery = nativeLoginUrl.search.slice(1);
        expect(nativeOAuthQuery).toContain("sig=");
        const admissionCookie = "";
        const started = await identity.beginOidcSignIn({
          headers: new Headers({ origin: publicOrigin, "user-agent": "OIDC integration test" }),
          oauthQuery: nativeOAuthQuery,
          providerId: logicalProviderId,
          returnPath: "/",
        });
        const authorizationUrl = new URL(started.data.redirectUrl);
        expect(authorizationUrl.origin).toBe(issuerOrigin);
        expect(authorizationUrl.pathname).toBe("/authorize");
        expect(authorizationUrl.searchParams.get("client_id")).toBe("opensteer-test-client");
        expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
        expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
          `${publicOrigin}/v1/auth/oidc/callback`,
        );
        expectedCodeChallenge = authorizationUrl.searchParams.get("code_challenge");
        const state = authorizationUrl.searchParams.get("state");
        expect(expectedCodeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/u);
        expect(state).toBeTruthy();

        const callback = await identity.handleOidcCallback(
          new Request(
            `${publicOrigin}/v1/auth/oidc/callback?code=fixture-code&state=${encodeURIComponent(state ?? "")}`,
            {
              headers: {
                accept: "text/html",
                cookie: [admissionCookie, cookieHeader(started.headers)].filter(Boolean).join("; "),
                "sec-fetch-mode": "navigate",
                "user-agent": "OIDC integration test",
              },
            },
          ),
        );
        expect(callback.status).toBe(302);
        const nativeConsentUrl = new URL(callback.headers.get("location") ?? "");
        expect(nativeConsentUrl.origin).toBe(publicOrigin);
        expect(nativeConsentUrl.pathname).toBe("/");
        expect(nativeConsentUrl.searchParams.get("sig")).toBeTruthy();
        expect(nativeConsentUrl.searchParams.get("client_id")).toBe("opensteer-desktop");
        expect(tokenRequest?.authorization).toBe(
          `Basic ${Buffer.from("opensteer-test-client:opensteer-test-client-secret").toString("base64")}`,
        );
        expect(tokenRequest?.body.get("grant_type")).toBe("authorization_code");
        expect(tokenRequest?.body.get("redirect_uri")).toBe(
          `${publicOrigin}/v1/auth/oidc/callback`,
        );
        expect(userinfoAuthorization).toBe(`Bearer ${accessToken}`);

        const authenticated = await identity.authenticate(
          new Headers({ cookie: sessionCookieHeader(callback.headers) }),
        );
        expect(authenticated).toMatchObject({
          user: {
            displayName: "OIDC User",
            email: "oidc-user@example.com",
          },
        });
        const account = await database
          .selectFrom("authAccounts")
          .select(["accessToken", "accountId", "providerId", "refreshToken"])
          .executeTakeFirstOrThrow();
        expect(account).toMatchObject({
          accountId: "fixture-oidc-subject",
          providerId: configuredProviderId,
          refreshToken: null,
        });
        expect(account.accessToken).toMatch(/^(?:\$ba\$|[a-f0-9]{96,})/u);
        expect(account.accessToken).not.toContain(accessToken);
      } finally {
        await new Promise<void>((resolve, reject) => {
          issuer.close((error) => (error ? reject(error) : resolve()));
        });
      }
    },
  );

  it("claims a managed Home once for its Account subject, and never by a setup link", async () => {
    const setupCode = "managed-home-setup-code-with-plenty-of-entropy";
    const managed = (overrides: Partial<ConstructorParameters<typeof IdentityService>[1]> = {}) =>
      identityService({
        initialOwnerEnrollment: {
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenDigest: digestSecret(setupCode),
        },
        localPasswordEnabled: false,
        managedOwner: { providerId: "opensteer-account" },
        oidcProviders: [accountProvider("https://accounts.example.test")],
        signupPolicy: "closed",
        ...overrides,
      });
    const identity = managed();
    await identity.initialize();
    const owner = {
      displayName: "Pat Owner",
      email: "pat@example.test",
      emailVerified: true,
    };
    const claim = (subject: string, claimKey = `cc_1:1:${subject}`, code = setupCode) =>
      identity.claimManagedOwner({
        ...accountLinked(subject),
        claimKey,
        owner,
        receipt: { claimKey, subject },
        setupCode: code,
      });

    // The password and setup-link doors stay shut on a managed Home.
    await expect(identity.exchangeInitialOwnerEnrollment(setupCode)).rejects.toMatchObject({
      reason: "managed-home-setup-link-refused",
    });
    await expect(
      identity.claimInitialOwner(
        { email: "intruder@example.test", password: "a-password-long-enough" },
        new Headers({ origin: "http://127.0.0.1:4310" }),
      ),
    ).rejects.toMatchObject({ reason: "managed-home-setup-link-refused" });
    await expect(
      claim("acct_subject_a", "k", "wrong-setup-code-with-plenty-of-entropy"),
    ).rejects.toMatchObject({ reason: "managed-home-setup-code-invalid" });

    // Two claims race for the same code: exactly one becomes the owner.
    const raced = await Promise.allSettled([claim("acct_subject_a"), claim("acct_subject_b")]);
    const won = raced.filter((result) => result.status === "fulfilled");
    expect(won).toHaveLength(1);
    const winner = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof claim>>>).value;
    expect(winner.replayed).toBe(false);
    const subject = (winner.receipt as { subject: string }).subject;
    const loser = subject === "acct_subject_a" ? "acct_subject_b" : "acct_subject_a";
    expect(raced.find((result) => result.status === "rejected")).toMatchObject({
      reason: { reason: "managed-home-owned" },
    });
    const users = await database.selectFrom("users").select(["id", "email"]).execute();
    expect(users).toEqual([{ id: expect.any(String), email: "pat@example.test" }]);
    await expect(
      database.selectFrom("authAccounts").select(["accountId", "userId"]).execute(),
    ).resolves.toEqual([{ accountId: subject, userId: users[0]!.id }]);

    // The same claim again answers the first receipt; nothing else gets in.
    await expect(claim(subject)).resolves.toEqual({ receipt: winner.receipt, replayed: true });
    await expect(claim(loser)).rejects.toMatchObject({ reason: "managed-home-owned" });
    // A replacement restored from this Home's backup is claimed again under a new key: the same
    // Account, Cloud Computer and issuer are confirmed as the owner, and nobody new is created.
    await expect(claim(subject, "another-claim")).resolves.toEqual({
      receipt: { claimKey: "another-claim", subject },
      replayed: false,
    });
    await expect(claim(loser, "another-claim")).rejects.toMatchObject({
      reason: "managed-home-owned",
    });
    await expect(
      identity.claimManagedOwner({
        ...accountLinked(subject, accountIssuer, "cc_2"),
        claimKey: "a-different-cloud-computer",
        owner,
        receipt: {},
        setupCode,
      }),
    ).rejects.toMatchObject({ reason: "managed-home-owned" });
    await expect(database.selectFrom("users").select("id").execute()).resolves.toHaveLength(1);

    // A bring-your-own Home has no Account-bound claim.
    const byo = identityService({
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        tokenDigest: digestSecret(setupCode),
      },
    });
    await expect(
      byo.claimManagedOwner({
        ...accountLinked("acct_subject_a"),
        claimKey: "k",
        owner,
        receipt: {},
        setupCode,
      }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a restored managed Home claim from a different Account issuer", async () => {
    const setupCode = "managed-home-setup-code-with-plenty-of-entropy";
    const identity = identityService({
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        tokenDigest: digestSecret(setupCode),
      },
      localPasswordEnabled: false,
      managedOwner: { providerId: "opensteer-account" },
      oidcProviders: [accountProvider(accountIssuer)],
      signupPolicy: "closed",
    });
    await identity.initialize();
    const subject = "acct_subject";
    const owner = { displayName: "Pat Owner", email: "pat@example.test", emailVerified: true };
    await identity.claimManagedOwner({
      ...accountLinked(subject),
      claimKey: "cc_1:1:acct_subject",
      owner,
      receipt: {},
      setupCode,
    });
    const commit = async () => {
      throw new Error("A claim from a different issuer must not reach commit");
    };
    await expect(
      identity.claimManagedOwner({
        ...accountLinked(subject, "https://other-account.example.test"),
        claimKey: "cc_1:2:acct_subject",
        owner,
        receipt: {},
        setupCode,
        commit,
      }),
    ).rejects.toMatchObject({ reason: "managed-home-owned" });
  });

  it("refuses an expired managed Home setup code", async () => {
    const setupCode = "expired-managed-home-setup-code-with-entropy";
    const identity = identityService({
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() - 1_000),
        tokenDigest: digestSecret(setupCode),
      },
      localPasswordEnabled: false,
      managedOwner: { providerId: "opensteer-account" },
      oidcProviders: [accountProvider("https://accounts.example.test")],
      signupPolicy: "closed",
    });
    await identity.initialize();
    await expect(
      identity.claimManagedOwner({
        ...accountLinked("acct_subject_a"),
        claimKey: "k",
        owner: { displayName: "Pat", email: "pat@example.test", emailVerified: true },
        receipt: {},
        setupCode,
      }),
    ).rejects.toMatchObject({ reason: "managed-home-setup-code-invalid" });
    expect(await database.selectFrom("users").select("id").execute()).toEqual([]);
  });

  it("signs a managed Home's owner in with their Account, and nobody else", async () => {
    let subject = "acct_bound_subject";
    let expectedCodeChallenge: string | null = null;
    // The Account's signing key, and when it says the person last authenticated there.
    const signing = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const authenticatedAt = new Date(Math.floor(Date.now() / 1_000 - 90) * 1_000);
    const issuer = createServer((request, response) => {
      void (async () => {
        const origin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
        response.setHeader("content-type", "application/json");
        if (request.url === "/.well-known/openid-configuration") {
          response.end(
            JSON.stringify({
              authorization_endpoint: `${origin}/authorize`,
              issuer: origin,
              jwks_uri: `${origin}/jwks`,
              token_endpoint: `${origin}/token`,
              userinfo_endpoint: `${origin}/userinfo`,
            }),
          );
          return;
        }
        if (request.method === "POST" && request.url === "/token") {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          const challenge = createHash("sha256")
            .update(body.get("code_verifier") ?? "")
            .digest("base64url");
          if (challenge !== expectedCodeChallenge) {
            response.statusCode = 400;
            response.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          const idToken = await new SignJWT({ auth_time: authenticatedAt.getTime() / 1_000 })
            .setProtectedHeader({ alg: "ES256", kid: "account-key" })
            .setIssuer(origin)
            .setAudience(accountProvider(origin).clientId)
            .setSubject(subject)
            .setIssuedAt()
            .setExpirationTime("10m")
            .sign(signing.privateKey);
          response.end(
            JSON.stringify({
              access_token: "account-access",
              expires_in: 600,
              id_token: idToken,
              token_type: "Bearer",
            }),
          );
          return;
        }
        if (request.url === "/jwks") {
          response.end(
            JSON.stringify({
              keys: [
                {
                  ...(await exportJWK(signing.publicKey)),
                  alg: "ES256",
                  kid: "account-key",
                  use: "sig",
                },
              ],
            }),
          );
          return;
        }
        if (request.url === "/userinfo") {
          response.end(
            JSON.stringify({
              email: `${subject}@example.test`,
              email_verified: true,
              name: "Account Person",
              sub: subject,
            }),
          );
          return;
        }
        response.statusCode = 404;
        response.end();
      })().catch((error: unknown) =>
        response.destroy(error instanceof Error ? error : new Error("Issuer failed")),
      );
    });
    await new Promise<void>((resolve) => issuer.listen(0, "127.0.0.1", resolve));
    try {
      const issuerOrigin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
      const publicOrigin = "http://127.0.0.1:4310";
      const setupCode = "managed-home-sign-in-setup-code-with-entropy";
      const identity = identityService({
        initialOwnerEnrollment: {
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenDigest: digestSecret(setupCode),
        },
        localPasswordEnabled: false,
        managedOwner: { providerId: "opensteer-account" },
        oidcProviders: [{ ...accountProvider(issuerOrigin), allowPrivateNetwork: true }],
        signupPolicy: "closed",
      });
      await identity.initialize();
      await identity.claimManagedOwner({
        ...accountLinked("acct_bound_subject", issuerOrigin),
        claimKey: "k",
        owner: { displayName: "Pat Owner", email: "pat@example.test", emailVerified: true },
        receipt: {},
        setupCode,
      });
      const signIn = async () => {
        const begun = await identity.beginOidcSignIn({
          headers: new Headers({ origin: publicOrigin }),
          providerId: "opensteer-account",
          returnPath: "/",
        });
        const authorization = new URL(begun.data.redirectUrl);
        expectedCodeChallenge = authorization.searchParams.get("code_challenge");
        const callback = await identity.handleOidcCallback(
          new Request(
            `${publicOrigin}/v1/auth/oidc/callback?code=fixture-code&state=${encodeURIComponent(authorization.searchParams.get("state") ?? "")}`,
            {
              headers: {
                accept: "text/html",
                cookie: cookieHeader(begun.headers),
                "sec-fetch-mode": "navigate",
              },
            },
          ),
        );
        const session = callback.headers
          .getSetCookie()
          .map((value) => value.split(";", 1)[0])
          .find((value) => /(?:^|\s)(?:__Host-)?opensteer\.session=.+/u.test(value ?? ""));
        return session ? identity.authenticate(new Headers({ cookie: session })) : null;
      };

      // The bound subject is the owner, even under an Account email the Home never saw.
      const owner = await signIn();
      expect(owner).toMatchObject({ user: { email: "pat@example.test" } });
      // The session carries when the Account says the person authenticated.
      expect(
        (
          await database
            .selectFrom("authSessions")
            .select("signedInAt")
            .where("id", "=", owner!.id)
            .executeTakeFirstOrThrow()
        ).signedInAt,
      ).toEqual(authenticatedAt);

      // Anyone else the Account vouches for is not admitted, and no account is created.
      subject = "acct_someone_else";
      await expect(signIn().catch(() => null)).resolves.toBeNull();
      expect(await database.selectFrom("users").select("email").execute()).toEqual([
        { email: "pat@example.test" },
      ]);
    } finally {
      await new Promise<void>((resolve, reject) =>
        issuer.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("keeps an HTTPS Home's sign-in cookies `__Host-`, so an app beside it can neither plant nor shadow one", async () => {
    let expectedCodeChallenge: string | null = null;
    const issuer = createServer((request, response) => {
      void (async () => {
        const origin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
        response.setHeader("content-type", "application/json");
        if (request.url === "/.well-known/openid-configuration") {
          response.end(
            JSON.stringify({
              authorization_endpoint: `${origin}/authorize`,
              issuer: origin,
              jwks_uri: `${origin}/jwks`,
              token_endpoint: `${origin}/token`,
              userinfo_endpoint: `${origin}/userinfo`,
            }),
          );
          return;
        }
        if (request.method === "POST" && request.url === "/token") {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          const challenge = createHash("sha256")
            .update(body.get("code_verifier") ?? "")
            .digest("base64url");
          if (challenge !== expectedCodeChallenge) {
            response.statusCode = 400;
            response.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          response.end(
            JSON.stringify({
              access_token: "account-access",
              expires_in: 600,
              token_type: "Bearer",
            }),
          );
          return;
        }
        if (request.url === "/userinfo") {
          response.end(
            JSON.stringify({
              email: "acct_bound_subject@example.test",
              email_verified: true,
              name: "Account Person",
              sub: "acct_bound_subject",
            }),
          );
          return;
        }
        response.statusCode = 404;
        response.end();
      })().catch((error: unknown) =>
        response.destroy(error instanceof Error ? error : new Error("Issuer failed")),
      );
    });
    await new Promise<void>((resolve) => issuer.listen(0, "127.0.0.1", resolve));
    try {
      const issuerOrigin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
      const publicOrigin = "https://cc-1234.home-trial.example.test";
      const setupCode = "managed-home-https-sign-in-setup-code-with-entropy";
      const identity = identityService({
        initialOwnerEnrollment: {
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenDigest: digestSecret(setupCode),
        },
        localPasswordEnabled: false,
        managedOwner: { providerId: "opensteer-account" },
        oidcProviders: [{ ...accountProvider(issuerOrigin), allowPrivateNetwork: true }],
        publicOrigin: new URL(publicOrigin),
        signupPolicy: "closed",
      });
      await identity.initialize();
      await identity.claimManagedOwner({
        ...accountLinked("acct_bound_subject", issuerOrigin),
        claimKey: "k",
        owner: { displayName: "Pat Owner", email: "pat@example.test", emailVerified: true },
        receipt: {},
        setupCode,
      });
      const begin = async () => {
        const begun = await identity.beginOidcSignIn({
          headers: new Headers({ origin: publicOrigin }),
          providerId: "opensteer-account",
          returnPath: "/",
        });
        const authorization = new URL(begun.data.redirectUrl);
        expectedCodeChallenge = authorization.searchParams.get("code_challenge");
        return { begun, state: authorization.searchParams.get("state") ?? "" };
      };
      const callback = (state: string, cookie: string) =>
        identity.handleOidcCallback(
          new Request(
            `${publicOrigin}/v1/auth/oidc/callback?code=fixture-code&state=${encodeURIComponent(state)}`,
            { headers: { accept: "text/html", cookie, "sec-fetch-mode": "navigate" } },
          ),
        );
      const sessionOf = (response: Response) =>
        response.headers
          .getSetCookie()
          .map((value) => value.split(";", 1)[0]!)
          .find((value) => value.startsWith("__Host-opensteer.session="));

      // Every cookie the sign-in sets is `__Host-`: Secure, Path=/, and no Domain.
      const first = await begin();
      const issued = first.begun.headers.getSetCookie();
      expect(issued.length).toBeGreaterThan(0);
      for (const cookie of issued) {
        expect(cookie).toMatch(/^__Host-opensteer\./u);
        expect(cookie).toMatch(/;\s*Secure/iu);
        expect(cookie).toMatch(/;\s*Path=\/(?:;|$)/iu);
        expect(cookie).not.toMatch(/;\s*Domain=/iu);
      }
      // The same state under a name an app could set for the Home's parent name is not read: the
      // callback finishes no sign-in from it.
      const planted = cookieHeader(first.begun.headers).replaceAll("__Host-opensteer.", "");
      const plantedAs = [
        planted.replace(/(^|; )/gu, "$1better-auth."),
        planted.replace(/(^|; )/gu, "$1opensteer."),
      ];
      for (const cookie of plantedAs) {
        const refused = await callback(first.state, cookie).catch(() => null);
        expect(refused === null || sessionOf(refused) === undefined).toBe(true);
      }
      // Its own `__Host-` state finishes it, with a `__Host-` session.
      const second = await begin();
      const finished = await callback(second.state, cookieHeader(second.begun.headers));
      const session = sessionOf(finished);
      expect(session).toBeDefined();
      await expect(identity.authenticate(new Headers({ cookie: session! }))).resolves.toMatchObject(
        { user: { email: "pat@example.test" } },
      );
      // A cookie an app planted beside it under the unprefixed name is never the session.
      await expect(
        identity.authenticate(
          new Headers({ cookie: `opensteer.session=${session!.split("=")[1]}` }),
        ),
      ).resolves.toBeNull();
    } finally {
      await new Promise<void>((resolve, reject) =>
        issuer.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("starts a Home sign-in whose state lapsed again once, and ends every other failure on the Home's own page", async () => {
    let expectedCodeChallenge: string | null = null;
    const issuer = createServer((request, response) => {
      void (async () => {
        const origin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
        response.setHeader("content-type", "application/json");
        if (request.url === "/.well-known/openid-configuration") {
          response.end(
            JSON.stringify({
              authorization_endpoint: `${origin}/authorize`,
              issuer: origin,
              jwks_uri: `${origin}/jwks`,
              token_endpoint: `${origin}/token`,
              userinfo_endpoint: `${origin}/userinfo`,
            }),
          );
          return;
        }
        if (request.method === "POST" && request.url === "/token") {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          const challenge = createHash("sha256")
            .update(body.get("code_verifier") ?? "")
            .digest("base64url");
          if (challenge !== expectedCodeChallenge) {
            response.statusCode = 400;
            response.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          response.end(
            JSON.stringify({
              access_token: "account-access",
              expires_in: 600,
              token_type: "Bearer",
            }),
          );
          return;
        }
        if (request.url === "/userinfo") {
          response.end(
            JSON.stringify({
              email: "acct_bound_subject@example.test",
              email_verified: true,
              name: "Account Person",
              sub: "acct_bound_subject",
            }),
          );
          return;
        }
        response.statusCode = 404;
        response.end();
      })().catch((error: unknown) =>
        response.destroy(error instanceof Error ? error : new Error("Issuer failed")),
      );
    });
    await new Promise<void>((resolve) => issuer.listen(0, "127.0.0.1", resolve));
    try {
      const issuerOrigin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
      const publicOrigin = "http://127.0.0.1:4310";
      const setupCode = "managed-home-restart-setup-code-with-entropy";
      const identity = identityService({
        initialOwnerEnrollment: {
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenDigest: digestSecret(setupCode),
        },
        localPasswordEnabled: false,
        managedOwner: { providerId: "opensteer-account" },
        oidcProviders: [{ ...accountProvider(issuerOrigin), allowPrivateNetwork: true }],
        signupPolicy: "closed",
      });
      await identity.initialize();
      await identity.claimManagedOwner({
        ...accountLinked("acct_bound_subject", issuerOrigin),
        claimKey: "k",
        owner: { displayName: "Pat Owner", email: "pat@example.test", emailVerified: true },
        receipt: {},
        setupCode,
      });
      const callback = (query: string, cookie?: string) =>
        identity.handleOidcCallback(
          new Request(`${publicOrigin}/v1/auth/oidc/callback?${query}`, {
            headers: {
              accept: "text/html",
              ...(cookie ? { cookie } : {}),
              "sec-fetch-mode": "navigate",
            },
          }),
        );
      const errorPage = (response: Response) => {
        expect(response.status).toBeGreaterThanOrEqual(300);
        expect(response.status).toBeLessThan(400);
        const location = new URL(response.headers.get("location") ?? "", publicOrigin);
        expect(location.origin).toBe(publicOrigin);
        expect(location.pathname).toBe("/auth/error");
        return location.searchParams;
      };
      const begun = await identity.beginOidcSignIn({
        headers: new Headers({ origin: publicOrigin }),
        providerId: "opensteer-account",
        returnPath: "/",
      });
      const first = new URL(begun.data.redirectUrl);

      // The Home's state cookie lapsed while the person signed in at the Account: no cookie
      // comes back. The Home starts the sign-in again, once, with a fresh state of its own.
      const lapsed = await callback(
        `code=fixture-code&state=${encodeURIComponent(first.searchParams.get("state") ?? "")}`,
      );
      expect(lapsed.status).toBeGreaterThanOrEqual(300);
      expect(lapsed.status).toBeLessThan(400);
      const restarted = new URL(lapsed.headers.get("location") ?? "");
      expect(restarted.origin).toBe(issuerOrigin);
      expect(restarted.pathname).toBe("/authorize");
      expect(restarted.searchParams.get("state")).not.toBe(first.searchParams.get("state"));
      expectedCodeChallenge = restarted.searchParams.get("code_challenge");
      const signedIn = await callback(
        `code=fixture-code&state=${encodeURIComponent(restarted.searchParams.get("state") ?? "")}`,
        cookieHeader(lapsed.headers),
      );
      const session = signedIn.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .find((value) => /(?:^|\s)(?:__Host-)?opensteer\.session=.+/u.test(value ?? ""));
      await expect(
        session ? identity.authenticate(new Headers({ cookie: session })) : null,
      ).resolves.toMatchObject({ user: { email: "pat@example.test" } });

      // The restarted attempt lapses too (this browser keeps no cookie): the Home's own page
      // says so, and nothing starts again.
      const again = await identity.beginOidcSignIn({
        headers: new Headers({ origin: publicOrigin }),
        providerId: "opensteer-account",
        returnPath: "/",
      });
      const lapsedOnce = await callback(
        `code=fixture-code&state=${encodeURIComponent(new URL(again.data.redirectUrl).searchParams.get("state") ?? "")}`,
      );
      const restartedOnce = new URL(lapsedOnce.headers.get("location") ?? "");
      const lapsedTwice = await callback(
        `code=fixture-code&state=${encodeURIComponent(restartedOnce.searchParams.get("state") ?? "")}`,
      );
      expect(errorPage(lapsedTwice).get("error")).toBe("state_mismatch");

      // The person declined at the Account: the Home's own page, never its internal path.
      const declined = await identity.beginOidcSignIn({
        headers: new Headers({ origin: publicOrigin }),
        providerId: "opensteer-account",
        returnPath: "/",
      });
      const refused = await callback(
        `error=access_denied&state=${encodeURIComponent(new URL(declined.data.redirectUrl).searchParams.get("state") ?? "")}`,
        cookieHeader(declined.headers),
      );
      expect(errorPage(refused).get("error")).toBe("access_denied");
    } finally {
      await new Promise<void>((resolve, reject) =>
        issuer.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("ends a sign-in by another Opensteer account on the Home's page, saying whose Home it is", async () => {
    let expectedCodeChallenge: string | null = null;
    const issuer = createServer((request, response) => {
      void (async () => {
        const origin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
        response.setHeader("content-type", "application/json");
        if (request.url === "/.well-known/openid-configuration") {
          response.end(
            JSON.stringify({
              authorization_endpoint: `${origin}/authorize`,
              issuer: origin,
              jwks_uri: `${origin}/jwks`,
              token_endpoint: `${origin}/token`,
              userinfo_endpoint: `${origin}/userinfo`,
            }),
          );
          return;
        }
        if (request.method === "POST" && request.url === "/token") {
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const body = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
          const challenge = createHash("sha256")
            .update(body.get("code_verifier") ?? "")
            .digest("base64url");
          if (challenge !== expectedCodeChallenge) {
            response.statusCode = 400;
            response.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          response.end(
            JSON.stringify({
              access_token: "account-access",
              expires_in: 600,
              token_type: "Bearer",
            }),
          );
          return;
        }
        if (request.url === "/userinfo") {
          // The browser still holds another Opensteer account's session.
          response.end(
            JSON.stringify({
              email: "someone-else@example.test",
              email_verified: true,
              name: "Someone Else",
              sub: "acct_other_subject",
            }),
          );
          return;
        }
        response.statusCode = 404;
        response.end();
      })().catch((error: unknown) =>
        response.destroy(error instanceof Error ? error : new Error("Issuer failed")),
      );
    });
    await new Promise<void>((resolve) => issuer.listen(0, "127.0.0.1", resolve));
    try {
      const issuerOrigin = `http://127.0.0.1:${(issuer.address() as AddressInfo).port}`;
      const publicOrigin = "http://127.0.0.1:4310";
      const setupCode = "managed-home-other-account-setup-code-with-entropy";
      const identity = identityService({
        initialOwnerEnrollment: {
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenDigest: digestSecret(setupCode),
        },
        localPasswordEnabled: false,
        managedOwner: { providerId: "opensteer-account" },
        oidcProviders: [{ ...accountProvider(issuerOrigin), allowPrivateNetwork: true }],
        signupPolicy: "closed",
      });
      await identity.initialize();
      await identity.claimManagedOwner({
        ...accountLinked("acct_bound_subject", issuerOrigin),
        claimKey: "k",
        owner: { displayName: "Pat Owner", email: "pat@example.test", emailVerified: true },
        receipt: {},
        setupCode,
      });
      const begun = await identity.beginOidcSignIn({
        headers: new Headers({ origin: publicOrigin }),
        providerId: "opensteer-account",
        returnPath: "/",
      });
      const authorize = new URL(begun.data.redirectUrl);
      expectedCodeChallenge = authorize.searchParams.get("code_challenge");
      const refused = await identity.handleOidcCallback(
        new Request(
          `${publicOrigin}/v1/auth/oidc/callback?code=fixture-code&state=${encodeURIComponent(authorize.searchParams.get("state") ?? "")}`,
          {
            headers: {
              accept: "text/html",
              cookie: cookieHeader(begun.headers),
              "sec-fetch-mode": "navigate",
            },
          },
        ),
      );
      expect(refused.status).toBeGreaterThanOrEqual(300);
      expect(refused.status).toBeLessThan(400);
      const location = new URL(refused.headers.get("location") ?? "", publicOrigin);
      expect(location.origin).toBe(publicOrigin);
      expect(location.pathname).toBe("/auth/error");
      expect(location.searchParams.get("error")).toBe("another_account");

      // Signing in as its owner asks the Account who is signing in, whatever session it holds.
      const asOwner = new URL(
        (
          await identity.beginOidcSignIn({
            chooseAccount: true,
            headers: new Headers({ origin: publicOrigin }),
            providerId: "opensteer-account",
            returnPath: "/",
          })
        ).data.redirectUrl,
      );
      expect(asOwner.searchParams.get("prompt")).toBe("login");
      expect(asOwner.searchParams.get("max_age")).toBe("0");
      expect(authorize.searchParams.has("prompt")).toBe(false);
      expect(
        refused.headers.getSetCookie().some((cookie) => /opensteer\.session=[^;]/u.test(cookie)),
      ).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) =>
        issuer.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("declares a machine owner only for a seeded owner nobody can sign in as", async () => {
    await expect(identityService().configuration()).resolves.toMatchObject({
      machineOwner: false,
    });
    const localMachineOwner = {
      displayName: "You",
      email: "owner@personal.opensteer.invalid",
    } as const;
    await expect(
      identityService({
        exposure: "loopback",
        localMachineOwner,
        localPasswordEnabled: false,
      }).configuration(),
    ).resolves.toMatchObject({ machineOwner: true });
    // Password sign-in turns the seeded owner into an account a person holds,
    // so the Deployment has a real identity to name again.
    await expect(
      identityService({
        exposure: "loopback",
        localMachineOwner,
        localPasswordEnabled: true,
      }).configuration(),
    ).resolves.toMatchObject({ machineOwner: false });
  });

  it("publishes the apex portal origin only when the Deployment declares one", async () => {
    await expect(identityService().configuration()).resolves.toMatchObject({
      deployment: { kind: "personal", name: null },
      portalOrigin: null,
    });
    await expect(
      identityService({ portalOrigin: new URL("https://beta.opensteer.com") }).configuration(),
    ).resolves.toMatchObject({ portalOrigin: "https://beta.opensteer.com" });
  });

  it("issues and consumes one Account adoption proof bound to live Host authority", async () => {
    const origin = "http://127.0.0.1:4310";
    const deployment = await ensureDeployment({
      canonicalOrigin: origin,
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      deploymentShape: {
        kind: "personal" as const,
      },
    });
    const identity = identityService({ signupPolicy: "open" });
    const signedUp = await identity.signUpPassword(
      {
        displayName: "Local Administrator",
        email: "local-admin@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin }),
    );
    await database
      .updateTable("users")
      .set({ updatedAt: new Date() })
      .where("id", "=", signedUp.data.session.user.id)
      .executeTakeFirstOrThrow();
    const headers = new Headers({ cookie: cookieHeader(signedUp.headers), origin });
    const session = await identity.requireSession(headers);
    const account = {
      issuer: "https://account.opensteer.example",
      subject: "acct_00000000-0000-4000-8000-000000000001",
    };

    const issued = await identity.issueAccountAdoptionProof(session, account);
    expect(issued).toMatchObject({
      account,
      deployment: {
        canonicalOrigin: origin,
        deploymentId: deployment.id,
        hostInstanceId: deployment.hostInstanceId,
      },
    });
    expect(issued.proofId).toMatch(/^hap_/u);
    expect(issued.proofCredential).toMatch(/^oap_/u);
    const stored = await database
      .selectFrom("hostAccountAdoptionProofs")
      .select(["credentialHash", "expectedIssuer", "expectedSubject"])
      .where("id", "=", issued.proofId)
      .executeTakeFirstOrThrow();
    expect(stored.credentialHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(stored.credentialHash).not.toContain(issued.proofCredential);
    expect(stored).toMatchObject({
      expectedIssuer: account.issuer,
      expectedSubject: account.subject,
    });

    const expectedDeployment = issued.deployment;
    await expect(
      identity.consumeAccountAdoptionProof({
        expectedAccount: { ...account, subject: "acct_00000000-0000-4000-8000-000000000002" },
        expectedDeployment,
        proofCredential: issued.proofCredential,
        proofId: issued.proofId,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
    const consumed = await identity.consumeAccountAdoptionProof({
      expectedAccount: account,
      expectedDeployment,
      proofCredential: issued.proofCredential,
      proofId: issued.proofId,
    });
    expect(consumed).toMatchObject({
      account,
      authorizedBy: { sessionId: session.id, userId: session.user.id },
      deployment: expectedDeployment,
      proofId: issued.proofId,
    });
    await expect(
      identity.consumeAccountAdoptionProof({
        expectedAccount: account,
        expectedDeployment,
        proofCredential: issued.proofCredential,
        proofId: issued.proofId,
      }),
    ).resolves.toEqual(consumed);
    await expect(
      identity.consumeAccountAdoptionProof({
        expectedAccount: account,
        expectedDeployment: {
          ...expectedDeployment,
          hostInstanceId: createId("hostInstance"),
        },
        proofCredential: issued.proofCredential,
        proofId: issued.proofId,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });

    const stale = await identity.issueAccountAdoptionProof(session, account);
    await database
      .updateTable("deployments")
      .set({ activeHostInstanceId: createId("hostInstance") })
      .where("id", "=", deployment.id)
      .executeTakeFirstOrThrow();
    await expect(
      identity.consumeAccountAdoptionProof({
        expectedAccount: account,
        expectedDeployment: stale.deployment,
        proofCredential: stale.proofCredential,
        proofId: stale.proofId,
      }),
    ).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("replaces stale browser session cookies when signing in again", async () => {
    const identity = new IdentityService(database, {
      deployment: { kind: "personal", name: null },
      localPasswordEnabled: true,
      oidcProviders: [],
      publicOrigin: new URL("http://127.0.0.1:4310"),
      secret: "identity-test-secret-that-is-at-least-thirty-two-bytes",
      exposure: "networked",
      signupPolicy: "open",
    });
    const requestHeaders = new Headers({
      origin: "http://127.0.0.1:4310",
      "user-agent": "Opensteer identity integration test",
    });
    await identity.signUpPassword(
      {
        displayName: "Alice",
        email: "alice@example.com",
        password: "correct horse battery staple",
      },
      requestHeaders,
    );
    const staleCookieHeaders = new Headers(requestHeaders);
    staleCookieHeaders.set(
      "cookie",
      "opensteer.session=invalid.stale.token%3D; opensteer.admission=old.admission",
    );
    const signedIn = await identity.signInPassword(
      { email: "alice@example.com", password: "correct horse battery staple" },
      staleCookieHeaders,
    );
    expect(signedIn.data.session.user.email).toBe("alice@example.com");
  });

  it("reports the exact browser session after sign-out commits", async () => {
    const endedSessions: string[] = [];
    const identity = identityService({
      onSessionEnded: (sessionId) => endedSessions.push(sessionId),
      signupPolicy: "open",
    });
    const signedUp = await identity.signUpPassword(
      {
        displayName: "Signed Out User",
        email: "signed-out@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin: "http://127.0.0.1:4310" }),
    );

    await identity.signOut(new Headers({ cookie: cookieHeader(signedUp.headers) }));

    expect(endedSessions).toEqual([signedUp.data.session.id]);
  });

  it("completes native authorization-code login with S256 PKCE and session-bound tokens", async () => {
    const origin = "http://127.0.0.1:4310";
    const clientId = "opensteer-desktop-test";
    const redirectUri = "com.opensteer.opensteer:/oauth/callback";
    const endedSessions: string[] = [];
    const identity = identityService({
      nativeOAuth: { clients: [nativeClient({ clientId, redirectUris: [redirectUri] })] },
      onSessionEnded: (sessionId) => endedSessions.push(sessionId),
      signupPolicy: "open",
    });
    await identity.initialize();
    await identity.signUpPassword(
      {
        displayName: "Native User",
        email: "native@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin }),
    );

    for (const metadata of [
      identity.nativeOpenIdConfiguration(),
      identity.nativeOAuthAuthorizationServerMetadata(),
    ]) {
      expect(metadata).not.toBeNull();
      const response = await metadata!(new Request(`${origin}/.well-known/openid-configuration`));
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.issuer).toBe(origin);
      expect(body.authorization_endpoint).toBe(`${origin}/v1/auth/native/oauth2/authorize`);
      expect(body.token_endpoint).toBe(`${origin}/v1/auth/native/oauth2/token`);
      expect(body.jwks_uri).toBe(`${origin}/v1/auth/native/jwks`);
      expect(JSON.stringify(body)).not.toContain("/internal/better-auth");
    }

    const login = await nativeOAuthLogin(identity, {
      clientId,
      email: "native@example.com",
      origin,
      redirectUri,
      state: "native-state",
    });
    expect(login.consentPage.origin).toBe(origin);
    expect(login.callback.origin).toBe("null");
    expect(login.callback.protocol).toBe("com.opensteer.opensteer:");
    expect(login.callback.searchParams.get("state")).toBe("native-state");
    expect(login.tokens.token_type).toBe("Bearer");
    expect(login.tokens.refresh_token).toEqual(expect.any(String));
    await expect(
      identity.authenticateNativeAccessToken(login.tokens.access_token),
    ).resolves.toMatchObject({
      application: "desktop",
      clientId,
      sessionId: login.session.id,
      subject: login.session.user.id,
    });

    // A 1.6 refresh row has no resource/code binding or rotation metadata.
    const legacyRefreshToken = "legacy-refresh-token-created-before-upgrade";
    await database
      .updateTable("hostOAuthRefreshTokens")
      .set({
        token: createHash("sha256").update(legacyRefreshToken).digest("base64url"),
        resources: null,
        authorizationCodeId: null,
        requestedUserInfoClaims: null,
      })
      .where("sessionId", "=", login.session.id)
      .execute();
    const refreshed = await identity.handleNativeOAuthRequest(
      new Request(`${origin}/v1/auth/native/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          grant_type: "refresh_token",
          refresh_token: legacyRefreshToken,
          resource: origin,
          scope: "openid profile email offline_access host:access",
        }),
      }),
    );
    expect(refreshed.status, await refreshed.clone().text()).toBe(200);
    const refreshedTokens = (await refreshed.json()) as {
      access_token: string;
      refresh_token: string;
      id_token: string;
    };
    await expect(
      identity.authenticateNativeAccessToken(refreshedTokens.access_token),
    ).resolves.toMatchObject({ sessionId: login.session.id });
    const claims = JSON.parse(
      Buffer.from(refreshedTokens.id_token.split(".")[1]!, "base64url").toString(),
    );
    expect(claims).toMatchObject({
      sub: login.session.user.id,
      sid: login.session.id,
      aud: clientId,
    });
    expect(claims).not.toHaveProperty("email");
    expect(claims).not.toHaveProperty("name");
    const userinfo = await identity.handleNativeOAuthRequest(
      new Request(`${origin}/v1/auth/native/oauth2/userinfo`, {
        headers: { authorization: `Bearer ${refreshedTokens.access_token}` },
      }),
    );
    expect(userinfo.status, await userinfo.clone().text()).toBe(200);
    expect(await userinfo.json()).toMatchObject({
      sub: login.session.user.id,
      email: "native@example.com",
      name: "Native User",
    });
    const revokeJwt = await identity.handleNativeOAuthRequest(
      new Request(`${origin}/v1/auth/native/oauth2/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: clientId,
          token: refreshedTokens.access_token,
          token_type_hint: "access_token",
        }),
      }),
    );
    expect(revokeJwt.status).toBe(400);
    expect(await revokeJwt.json()).toMatchObject({ error: "unsupported_token_type" });
    await expect(
      identity.authenticateNativeAccessToken(refreshedTokens.access_token),
    ).resolves.toMatchObject({ sessionId: login.session.id });

    await identity.revokeSession(login.session, login.session.id);
    expect(endedSessions).toEqual([login.session.id]);
    await expect(
      identity.authenticateNativeAccessToken(login.tokens.access_token),
    ).rejects.toMatchObject({
      code: "unauthorized",
    });
    await expect(
      database.selectFrom("hostOAuthRefreshTokens").select("id").execute(),
    ).resolves.toHaveLength(0);
  });

  it("registers every configured application and names the one a token belongs to", async () => {
    const origin = "http://127.0.0.1:4310";
    const identity = identityService({
      nativeOAuth: { clients: opensteerHostNativeOAuthClients },
      signupPolicy: "open",
    });
    await identity.initialize();
    await expect(
      database
        .selectFrom("hostOAuthClients")
        .select(["clientId", "disabled", "name", "redirectUris", "referenceId", "softwareId"])
        .orderBy("clientId")
        .execute(),
    ).resolves.toEqual(
      [...opensteerHostNativeOAuthClients]
        .sort((left, right) => left.clientId.localeCompare(right.clientId))
        .map((client) => ({
          clientId: client.clientId,
          disabled: false,
          name: client.displayName,
          redirectUris: client.redirectUris,
          referenceId: `opensteer-native-client:${client.clientId}`,
          softwareId: client.softwareId,
        })),
    );

    await identity.signUpPassword(
      {
        displayName: "Phone User",
        email: "phone@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin }),
    );
    const mobile = opensteerHostNativeOAuthClients.find(
      (client) => client.application === "mobile",
    )!;
    const login = await nativeOAuthLogin(identity, {
      clientId: mobile.clientId,
      email: "phone@example.com",
      origin,
      redirectUri: mobile.redirectUris[0]!,
      state: "mobile-state",
    });
    await expect(
      identity.authenticateNativeAccessToken(login.tokens.access_token),
    ).resolves.toMatchObject({ application: "mobile", clientId: mobile.clientId });
  });

  it("adds an application on restart without disturbing the registration already in use", async () => {
    const origin = "http://127.0.0.1:4310";
    const desktop = opensteerHostNativeOAuthClients.find(
      (client) => client.application === "desktop",
    )!;
    const before = identityService({ nativeOAuth: { clients: [desktop] }, signupPolicy: "open" });
    await before.initialize();
    await before.signUpPassword(
      {
        displayName: "Desk User",
        email: "desk@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin }),
    );
    const login = await nativeOAuthLogin(before, {
      clientId: desktop.clientId,
      email: "desk@example.com",
      origin,
      redirectUri: desktop.redirectUris[0]!,
      state: "desktop-state",
    });
    const registration = await database
      .selectFrom("hostOAuthClients")
      .select(["id", "createdAt"])
      .where("clientId", "=", desktop.clientId)
      .executeTakeFirstOrThrow();
    const grants = await database
      .selectFrom("hostOAuthRefreshTokens")
      .select(["id", "clientId"])
      .execute();
    expect(grants).toHaveLength(1);

    const after = identityService({
      nativeOAuth: { clients: opensteerHostNativeOAuthClients },
      signupPolicy: "open",
    });
    await after.initialize();

    await expect(
      database
        .selectFrom("hostOAuthClients")
        .select(["clientId", "createdAt", "disabled", "id"])
        .where("clientId", "=", desktop.clientId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      clientId: desktop.clientId,
      createdAt: registration.createdAt,
      disabled: false,
      id: registration.id,
    });
    await expect(
      database.selectFrom("hostOAuthRefreshTokens").select(["id", "clientId"]).execute(),
    ).resolves.toEqual(grants);
    await expect(
      after.authenticateNativeAccessToken(login.tokens.access_token),
    ).resolves.toMatchObject({
      application: "desktop",
      clientId: desktop.clientId,
      sessionId: login.session.id,
    });
  });

  it("keeps the desktop registration active across the mobile registry upgrade", async () => {
    const origin = "http://127.0.0.1:4310";
    const desktop: NativeOAuthClient = {
      application: "desktop",
      clientId: "opensteer-desktop",
      displayName: "Opensteer",
      redirectUris: ["com.opensteer.opensteer:/oauth/host-callback"],
      softwareId: "opensteer-native",
    };
    const before = identityService({ nativeOAuth: { clients: [desktop] }, signupPolicy: "open" });
    await before.initialize();
    await before.signUpPassword(
      {
        displayName: "Desktop User",
        email: "desktop@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin }),
    );
    const login = await nativeOAuthLogin(before, {
      clientId: desktop.clientId,
      email: "desktop@example.com",
      origin,
      redirectUri: desktop.redirectUris[0]!,
      state: "desktop-state",
    });

    const after = identityService({
      nativeOAuth: { clients: opensteerHostNativeOAuthClients },
      signupPolicy: "open",
    });
    await after.initialize();

    await expect(
      after.authenticateNativeAccessToken(login.tokens.access_token),
    ).resolves.toMatchObject({ application: "desktop", clientId: desktop.clientId });
    await expect(
      database
        .selectFrom("hostOAuthClients")
        .select(["clientId", "disabled"])
        .where("clientId", "=", desktop.clientId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ clientId: desktop.clientId, disabled: false });
  });

  it("retires an application that leaves configuration and revokes what it still holds", async () => {
    const origin = "http://127.0.0.1:4310";
    const desktop = opensteerHostNativeOAuthClients.find(
      (client) => client.application === "desktop",
    )!;
    const mobile = opensteerHostNativeOAuthClients.find(
      (client) => client.application === "mobile",
    )!;
    const before = identityService({
      nativeOAuth: { clients: opensteerHostNativeOAuthClients },
      signupPolicy: "open",
    });
    await before.initialize();
    await before.signUpPassword(
      {
        displayName: "Retired Phone",
        email: "retired@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin }),
    );
    const login = await nativeOAuthLogin(before, {
      clientId: mobile.clientId,
      email: "retired@example.com",
      origin,
      redirectUri: mobile.redirectUris[0]!,
      state: "retired-state",
    });
    await expect(
      before.authenticateNativeAccessToken(login.tokens.access_token),
    ).resolves.toMatchObject({ application: "mobile" });

    const after = identityService({ nativeOAuth: { clients: [desktop] }, signupPolicy: "open" });
    await after.initialize();

    await expect(
      database
        .selectFrom("hostOAuthClients")
        .select(["clientId", "disabled"])
        .orderBy("clientId")
        .execute(),
    ).resolves.toEqual([
      { clientId: desktop.clientId, disabled: false },
      { clientId: mobile.clientId, disabled: true },
    ]);
    await expect(
      database.selectFrom("hostOAuthAccessTokens").select("id").execute(),
    ).resolves.toEqual([]);
    await expect(
      database.selectFrom("hostOAuthRefreshTokens").select("revoked").execute(),
    ).resolves.toEqual([{ revoked: expect.any(Date) }]);
    await expect(database.selectFrom("hostOAuthConsents").select("id").execute()).resolves.toEqual(
      [],
    );
    await expect(
      after.authenticateNativeAccessToken(login.tokens.access_token),
    ).rejects.toMatchObject({ code: "unauthorized" });
    // The person is still signed in; only the application they retired lost
    // its credential.
    await expect(
      database.selectFrom("authSessions").select("id").where("id", "=", login.session.id).execute(),
    ).resolves.toEqual([{ id: login.session.id }]);
  });

  it("does not resurrect a retired application's tokens when it is registered again", async () => {
    const origin = "http://127.0.0.1:4310";
    const desktop = opensteerHostNativeOAuthClients.find(
      (client) => client.application === "desktop",
    )!;
    const mobile = opensteerHostNativeOAuthClients.find(
      (client) => client.application === "mobile",
    )!;
    const before = identityService({
      nativeOAuth: { clients: opensteerHostNativeOAuthClients },
      signupPolicy: "open",
    });
    await before.initialize();
    await before.signUpPassword(
      {
        displayName: "Lost Phone",
        email: "lost@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin }),
    );
    const retired = await nativeOAuthLogin(before, {
      clientId: mobile.clientId,
      email: "lost@example.com",
      origin,
      redirectUri: mobile.redirectUris[0]!,
      state: "lost-state",
    });

    await identityService({
      nativeOAuth: { clients: [desktop] },
      signupPolicy: "open",
    }).initialize();
    const readded = identityService({
      nativeOAuth: { clients: opensteerHostNativeOAuthClients },
      signupPolicy: "open",
    });
    await readded.initialize();

    // The registration is live again, so nothing but the durable revocation
    // line separates the token minted before retirement from a fresh one.
    await expect(
      database
        .selectFrom("hostOAuthClients")
        .select("disabled")
        .where("clientId", "=", mobile.clientId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ disabled: false });
    await expect(
      readded.authenticateNativeAccessToken(retired.tokens.access_token),
    ).rejects.toMatchObject({ code: "unauthorized", message: "Native access token is revoked" });

    await waitPastRevocationLine(mobile.clientId);
    const fresh = await nativeOAuthLogin(readded, {
      clientId: mobile.clientId,
      email: "lost@example.com",
      origin,
      redirectUri: mobile.redirectUris[0]!,
      state: "regained-state",
    });
    await expect(
      readded.authenticateNativeAccessToken(fresh.tokens.access_token),
    ).resolves.toMatchObject({ application: "mobile", clientId: mobile.clientId });
  });

  it("binds a client ID to the application it was registered as", async () => {
    const desktop = opensteerHostNativeOAuthClients.find(
      (client) => client.application === "desktop",
    )!;
    await identityService({ nativeOAuth: { clients: [desktop] } }).initialize();
    await expect(
      database
        .selectFrom("hostOAuthClients")
        .select("metadata")
        .where("clientId", "=", desktop.clientId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ metadata: { application: "desktop" } });

    await expect(
      identityService({
        nativeOAuth: {
          clients: [
            {
              ...desktop,
              application: "mobile",
              redirectUris: ["com.opensteer.mobile:/oauth/host-callback"],
            },
          ],
        },
      }).initialize(),
    ).rejects.toThrow(/registered to the desktop application/u);
  });

  it("reads a pre-allowlist registration as the desktop client it was", async () => {
    const origin = "http://127.0.0.1:4310";
    const desktop = opensteerHostNativeOAuthClients.find(
      (client) => client.application === "desktop",
    )!;
    const identity = identityService({
      nativeOAuth: { clients: [desktop] },
      signupPolicy: "open",
    });
    await identity.initialize();
    // The shape a Host wrote before applications were distinguished: the bare
    // managed reference and no binding of its own.
    await database
      .updateTable("hostOAuthClients")
      .set({ metadata: null, referenceId: "opensteer-native-client" })
      .where("clientId", "=", desktop.clientId)
      .executeTakeFirstOrThrow();

    const migrated = identityService({
      nativeOAuth: { clients: opensteerHostNativeOAuthClients },
      signupPolicy: "open",
    });
    await migrated.initialize();
    await migrated.signUpPassword(
      {
        displayName: "Legacy Desk",
        email: "legacy@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ origin }),
    );
    const login = await nativeOAuthLogin(migrated, {
      clientId: desktop.clientId,
      email: "legacy@example.com",
      origin,
      redirectUri: desktop.redirectUris[0]!,
      state: "legacy-state",
    });
    await expect(
      migrated.authenticateNativeAccessToken(login.tokens.access_token),
    ).resolves.toMatchObject({ application: "desktop", clientId: desktop.clientId });
  });

  it("disables a native OAuth client removed from the release registry", async () => {
    const retiredIdentity = identityService({
      nativeOAuth: {
        clients: [
          nativeClient({
            clientId: "retired-desktop",
            redirectUris: ["com.example.retired:/oauth/host-callback"],
          }),
        ],
      },
      signupPolicy: "open",
    });
    await retiredIdentity.initialize();

    const redirectUri = "com.opensteer.opensteer:/oauth/host-callback";
    const currentIdentity = identityService({
      nativeOAuth: {
        clients: [nativeClient({ clientId: "opensteer-desktop", redirectUris: [redirectUri] })],
      },
      signupPolicy: "open",
    });
    await currentIdentity.initialize();

    await expect(
      database
        .selectFrom("hostOAuthClients")
        .select(["clientId", "disabled", "redirectUris", "referenceId"])
        .where("clientId", "in", ["opensteer-desktop", "retired-desktop"])
        .orderBy("clientId")
        .execute(),
    ).resolves.toEqual([
      expect.objectContaining({
        clientId: "opensteer-desktop",
        disabled: false,
        redirectUris: [redirectUri],
        referenceId: "opensteer-native-client:opensteer-desktop",
      }),
      expect.objectContaining({ clientId: "retired-desktop", disabled: true }),
    ]);
  });

  it("binds an HTTPS Home's setup admission to a `__Host-` cookie, which no app beside it can plant", async () => {
    const token = "https-admission-owner-token-with-entropy";
    const publicOrigin = "https://cc-1234.home-trial.example.test";
    const identity = identityService({
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        tokenDigest: digestSecret(token),
      },
      publicOrigin: new URL(publicOrigin),
    });
    await identity.initialize();
    const admitted = await identity.exchangeInitialOwnerEnrollment(token);
    const [cookie] = admitted.headers.getSetCookie();
    expect(cookie).toMatch(
      /^__Host-opensteer\.admission=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/u,
    );
    const value = cookie!.split(";", 1)[0]!.split("=")[1]!;
    const claim = (planted: string) =>
      identity.claimInitialOwner(
        { email: "owner@example.test", password: "owner-password-123" },
        new Headers({ cookie: planted, origin: publicOrigin }),
      );
    // The same admission under the name an app could set for the Home's parent name admits nothing.
    await expect(claim(`opensteer.admission=${value}`)).rejects.toBeDefined();
    await expect(database.selectFrom("users").select("id").execute()).resolves.toEqual([]);
    const claimed = await claim(`__Host-opensteer.admission=${value}`);
    expect(claimed.headers.getSetCookie().join("\n")).toMatch(/^__Host-opensteer\.admission=;/mu);
  });

  it("creates a Home's owner only in the claim's own transaction, and never by sign-up", async () => {
    const token = "one-admission-one-owner-token-with-entropy";
    const identity = identityService({
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        tokenDigest: digestSecret(token),
      },
    });
    await identity.initialize();
    const admitted = await identity.exchangeInitialOwnerEnrollment(token);
    const headers = () =>
      new Headers({ cookie: cookieHeader(admitted.headers), origin: "http://127.0.0.1:4310" });

    // The setup admission admits no generic sign-up.
    await expect(
      identity.signUpPassword(
        { email: "side-door@example.test", password: "side-door-password-123" },
        headers(),
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(database.selectFrom("users").select("id").execute()).resolves.toEqual([]);

    // The proof lapses between admission and claim: nothing at all is created,
    // where the claim used to sign the person up before checking it.
    await database
      .updateTable("ownerEnrollments")
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .execute();
    await expect(
      identity.claimInitialOwner(
        { email: "owner@example.test", password: "owner-password-123" },
        headers(),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(database.selectFrom("users").select("id").execute()).resolves.toEqual([]);
    await expect(database.selectFrom("authSessions").select("id").execute()).resolves.toEqual([]);

    // Two claims race on one admission: one owner, and the admission is spent by them.
    await database
      .updateTable("ownerEnrollments")
      .set({ expiresAt: new Date(Date.now() + 3_600_000) })
      .execute();
    const raced = await Promise.allSettled(
      ["first@example.test", "second@example.test"].map((email) =>
        identity.claimInitialOwner({ email, password: "owner-password-123" }, headers()),
      ),
    );
    expect(raced.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const users = await database.selectFrom("users").select("id").execute();
    expect(users).toHaveLength(1);
    await expect(
      database.selectFrom("authAdmissions").select("consumedBy").execute(),
    ).resolves.toEqual([{ consumedBy: users[0]!.id }]);
    await expect(
      database.selectFrom("ownerEnrollments").select("consumedBy").execute(),
    ).resolves.toEqual([{ consumedBy: users[0]!.id }]);
  });

  it("keeps an operator's setup code fixed across restarts and re-issues it while unclaimed", async () => {
    const originalToken = "original-owner-token-with-entropy";
    const originalExpiry = new Date(Date.now() + 3_600_000);
    const original = identityService({
      initialOwnerEnrollment: {
        expiresAt: originalExpiry,
        tokenDigest: digestSecret(originalToken),
      },
    });
    await original.initialize();
    const first = await database
      .selectFrom("ownerEnrollments")
      .selectAll()
      .executeTakeFirstOrThrow();

    await identityService({
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 7_200_000),
        tokenDigest: digestSecret(originalToken),
      },
    }).initialize();
    const replay = await database
      .selectFrom("ownerEnrollments")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(replay.expiresAt).toEqual(first.expiresAt);
    expect(replay.tokenHash).toBe(first.tokenHash);

    // A browser is mid-claim on the old link when the operator re-issues it.
    const inFlight = await original.exchangeInitialOwnerEnrollment(originalToken);
    const rotatedToken = "rotated-owner-token-with-enough-entropy";
    const rotatedExpiry = new Date(Date.now() + 3_600_000);
    const rotatedIdentity = identityService({
      initialOwnerEnrollment: { expiresAt: rotatedExpiry, tokenDigest: digestSecret(rotatedToken) },
    });
    await rotatedIdentity.initialize();
    const rotated = await database
      .selectFrom("ownerEnrollments")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(rotated.id).toBe(first.id);
    expect(rotated.expiresAt).toEqual(rotatedExpiry);
    expect(rotated.tokenHash).toBe(createHash("sha256").update(rotatedToken).digest("hex"));
    await expect(
      database
        .selectFrom("securityAudit")
        .select("action")
        .where("action", "=", "instance.initial-owner-enrollment-rotated")
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ action: "instance.initial-owner-enrollment-rotated" });
    await expect(
      rotatedIdentity.exchangeInitialOwnerEnrollment(originalToken),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      rotatedIdentity.claimInitialOwner(
        { email: "late@example.test", password: "old-link-password-123" },
        new Headers({ cookie: cookieHeader(inFlight.headers), origin: "http://127.0.0.1:4310" }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(database.selectFrom("users").select("id").execute()).resolves.toEqual([]);

    const admitted = await rotatedIdentity.exchangeInitialOwnerEnrollment(rotatedToken);
    const claimed = await rotatedIdentity.claimInitialOwner(
      { email: "owner@example.test", password: "new-link-password-123" },
      new Headers({ cookie: cookieHeader(admitted.headers), origin: "http://127.0.0.1:4310" }),
    );
    expect(claimed.data.session.user.email).toBe("owner@example.test");

    // Once owned, a code still configured, or a new one, is ignored rather than fatal.
    for (const token of [rotatedToken, "post-claim-owner-token-with-entropy"]) {
      const configured = identityService({
        initialOwnerEnrollment: {
          expiresAt: new Date(Date.now() + 3_600_000),
          tokenDigest: digestSecret(token),
        },
      });
      await expect(configured.initialize()).resolves.toBeUndefined();
      await expect(configured.exchangeInitialOwnerEnrollment(token)).rejects.toMatchObject({
        code: "forbidden",
        message: expect.stringContaining("incorrect or expired"),
      });
    }
  });

  it("refuses a different live loopback setup code, and rotates it only after expiry", async () => {
    const loopback = (token: string, expiresAt: Date) =>
      identityService({
        exposure: "loopback",
        initialOwnerEnrollment: { expiresAt, renewable: true, tokenDigest: digestSecret(token) },
      });
    await loopback(
      "original-loopback-token-with-entropy",
      new Date(Date.now() + 3_600_000),
    ).initialize();
    await expect(
      loopback(
        "different-live-loopback-token-with-entropy",
        new Date(Date.now() + 7_200_000),
      ).initialize(),
    ).rejects.toThrow("does not match durable Host state");

    await database
      .updateTable("ownerEnrollments")
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .executeTakeFirstOrThrow();
    const rotatedToken = "rotated-loopback-token-with-entropy";
    const rotatedExpiry = new Date(Date.now() + 3_600_000);
    await loopback(rotatedToken, rotatedExpiry).initialize();
    const rotated = await database
      .selectFrom("ownerEnrollments")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(rotated.expiresAt).toEqual(rotatedExpiry);
    expect(rotated.tokenHash).toBe(createHash("sha256").update(rotatedToken).digest("hex"));
  });

  it("creates and restores one passwordless loopback machine owner", async () => {
    const origin = "http://127.0.0.1:4310";
    const token = "local-machine-owner-token-with-enough-entropy";
    const identity = identityService({
      exposure: "loopback",
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        renewable: true,
        tokenDigest: digestSecret(token),
      },
      localMachineOwner: {
        displayName: "You",
        email: "owner@personal.opensteer.invalid",
      },
      localPasswordEnabled: false,
    });
    await identity.initialize();
    await expect(identity.configuration()).resolves.toMatchObject({
      localPasswordEnabled: false,
      // Nobody can sign in as this owner, so it is a machine, not a person.
      machineOwner: true,
      setupState: "required",
    });

    const enrollmentBeforeClaim = await database
      .selectFrom("ownerEnrollments")
      .selectAll()
      .executeTakeFirstOrThrow();
    await expect(
      identity.claimLocalMachineOwner(
        "wrong-local-machine-owner-token-with-entropy",
        new Headers({ origin }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(database.selectFrom("users").select("id").execute()).resolves.toEqual([]);
    await expect(
      database.selectFrom("ownerEnrollments").selectAll().executeTakeFirstOrThrow(),
    ).resolves.toEqual(enrollmentBeforeClaim);

    const first = await identity.claimLocalMachineOwner(
      token,
      new Headers({ origin, "user-agent": "Opensteer Desktop" }),
    );
    expect(first.data.session.user).toMatchObject({
      displayName: "You",
      email: "owner@personal.opensteer.invalid",
    });
    await expect(identity.configuration()).resolves.toMatchObject({ setupState: "complete" });
    // The cookie outlives the idle deadline the Host renews on use, so a week of steady use
    // never loses it and never gives the open window another session.
    const lasting = `; Max-Age=${30 * 24 * 60 * 60};`;
    expect(first.headers.getSetCookie().filter((cookie) => cookie.includes(lasting))).toEqual([
      expect.stringMatching(/^opensteer\.session=[^;]+;/u),
    ]);
    // Automatic machine-owner claims leave the sign-in timestamp empty.
    await expect(
      database
        .selectFrom("authSessions")
        .select("signedInAt")
        .where("id", "=", first.data.session.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ signedInAt: null });
    await expect(
      identity.signInPassword(
        { email: "owner@personal.opensteer.invalid", password: "not exposed" },
        new Headers({ origin }),
      ),
    ).rejects.toMatchObject({ code: "not_found" });

    const enrollmentBeforeRecovery = await database
      .selectFrom("ownerEnrollments")
      .selectAll()
      .executeTakeFirstOrThrow();
    // The desktop claims again on every Host start; the session it still holds is kept.
    const restarted = await identity.claimLocalMachineOwner(
      token,
      new Headers({ cookie: cookieHeader(first.headers), origin }),
    );
    expect(restarted.data.session.id).toBe(first.data.session.id);
    // It comes back with its cookie, which one given by an older Home would have outlived.
    expect(sessionCookieHeader(restarted.headers)).toBe(sessionCookieHeader(first.headers));
    expect(
      Number(/Max-Age=(\d+)/u.exec(restarted.headers.getSetCookie()[0]!)?.[1]),
    ).toBeGreaterThan(30 * 24 * 60 * 60 - 120);
    await expect(
      database
        .selectFrom("authSessions")
        .select("signedInAt")
        .where("id", "=", first.data.session.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ signedInAt: null });
    await expect(database.selectFrom("authSessions").select("id").execute()).resolves.toEqual([
      { id: first.data.session.id },
    ]);

    const restored = await identity.claimLocalMachineOwner(token, new Headers({ origin }));
    expect(restored.data.session.user.id).toBe(first.data.session.user.id);
    expect(restored.data.session.id).not.toBe(first.data.session.id);
    // Without a password it is another way in, and its cookie lasts all the same.
    expect(restored.headers.getSetCookie().filter((cookie) => cookie.includes(lasting))).toEqual([
      expect.stringMatching(/^opensteer\.session=[^;]+;/u),
    ]);
    await expect(database.selectFrom("users").select("id").execute()).resolves.toHaveLength(1);
    await expect(
      database.selectFrom("ownerEnrollments").selectAll().executeTakeFirstOrThrow(),
    ).resolves.toEqual(enrollmentBeforeRecovery);
  });

  it("lets this computer in as the owner of a Home that moved to it, and leaves their password", async () => {
    const origin = "http://127.0.0.1:4310";
    const token = "local-machine-owner-token-with-enough-entropy";
    const person = { email: "person@example.com", password: "a password they chose themselves" };
    // Where it was before, a server, its owner signed in with an email and password of their own.
    const server = identityService({ signupPolicy: "open" });
    const { user: owner } = (
      await server.signUpPassword({ displayName: "Person", ...person }, new Headers({ origin }))
    ).data.session;
    const here = identityService({
      exposure: "loopback",
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        renewable: true,
        tokenDigest: digestSecret(token),
      },
      localMachineOwner: { displayName: "You", email: "owner@personal.opensteer.invalid" },
      localPasswordEnabled: false,
      secret: "the secret of the computer it moved to, long enough",
    });
    await here.initialize();
    await expect(
      here.claimLocalMachineOwner(
        "wrong-local-machine-owner-token-with-entropy",
        new Headers({ origin }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    const accounts = () => database.selectFrom("authAccounts").selectAll().execute();
    const before = await accounts();
    const claimed = await here.claimLocalMachineOwner(
      token,
      new Headers({ origin, "user-agent": "Opensteer Desktop" }),
    );
    expect(claimed.data.session.user).toMatchObject({ email: person.email, id: owner.id });
    // The session it was given is one to come back with.
    const cookie = cookieHeader(claimed.headers);
    await expect(here.requireSession(new Headers({ cookie, origin }))).resolves.toMatchObject({
      id: claimed.data.session.id,
    });
    await expect(accounts()).resolves.toEqual(before);

    // Someone else in the Home is never taken for its owner, even while the owner is disabled.
    const now = new Date();
    await database
      .insertInto("users")
      .values({
        createdAt: new Date(now.getTime() + 1_000),
        disabledAt: null,
        displayName: "Another",
        email: "another@example.com",
        emailVerified: true,
        id: createId("user"),
        image: null,
        updatedAt: now,
      })
      .execute();
    const again = await here.claimLocalMachineOwner(token, new Headers({ origin }));
    expect(again.data.session.user.id).toBe(owner.id);
    await database
      .updateTable("users")
      .set({ disabledAt: now })
      .where("id", "=", owner.id)
      .execute();
    await expect(here.claimLocalMachineOwner(token, new Headers({ origin }))).rejects.toMatchObject(
      { code: "conflict" },
    );
    await database
      .updateTable("users")
      .set({ disabledAt: null })
      .where("id", "=", owner.id)
      .execute();

    // Back on a server, their password still opens it.
    await expect(server.signInPassword(person, new Headers({ origin }))).resolves.toMatchObject({
      data: { session: { user: { id: owner.id } } },
    });
  });

  it("issues a Secure Host-only Personal remote cookie and fences it to the signed route generation", async () => {
    const localOrigin = "http://127.0.0.1:4310";
    const routeOrigin = "https://personal-route.example.test";
    const token = "local-machine-owner-token-with-enough-entropy";
    const identity = identityService({
      exposure: "loopback",
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        renewable: true,
        tokenDigest: digestSecret(token),
      },
      localMachineOwner: {
        displayName: "You",
        email: "owner@personal.opensteer.invalid",
      },
      localPasswordEnabled: false,
    });
    await identity.initialize();
    await identity.claimLocalMachineOwner(token, new Headers({ origin: localOrigin }));
    const now = new Date();
    await database
      .updateTable("personalRemoteAccess")
      .set({ generation: 7, mode: "connect", routeOrigin, updatedAt: now })
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();

    const issued = await database.transaction().execute((transaction) =>
      identity.issuePersonalRemoteSession(transaction, {
        delivery: "cookie",
        now,
        routeGeneration: 7,
        routeKind: "connect",
        routeOrigin,
        userAgent: null,
      }),
    );
    const setCookie = issued.headers
      .getSetCookie()
      .find((value) => value.startsWith("__Host-opensteer.session="));
    expect(setCookie).toBeDefined();
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).not.toContain("Domain=");
    // The cookie outlives the idle deadline the Host renews on use, and ends
    // with the session's absolute deadline.
    expect(setCookie).toContain(`Max-Age=${30 * 24 * 60 * 60}`);

    const cookie = setCookie!.split(";", 1)[0]!;
    await expect(
      identity.authenticatePersonalRemoteSession(new Headers({ cookie, origin: routeOrigin }), {
        mutation: true,
      }),
    ).resolves.toMatchObject({ id: issued.data.session.id });

    // An Origin the request did not send is a refusal, not a fence violation:
    // the legitimate client still holds a session fenced to the live route.
    await expect(
      identity.authenticatePersonalRemoteSession(
        new Headers({ cookie, origin: "https://elsewhere.example.test" }),
        { mutation: true },
      ),
    ).resolves.toBeNull();
    await expect(
      identity.authenticatePersonalRemoteSession(new Headers({ cookie, origin: routeOrigin })),
    ).resolves.toMatchObject({ id: issued.data.session.id });

    const cookieCredential = decodeURIComponent(cookie.split("=", 2)[1]!);
    // A cookie session is not a header credential, whatever it is presented as.
    await expect(
      identity.authenticatePersonalRemoteCredential(cookieCredential),
    ).resolves.toBeNull();
    // Nor is it this Deployment's own canonical session. The remote row is the
    // fence, so renaming the cookie cannot turn a routed session into one that
    // passes the origin check and the canonical-surface check.
    await expect(
      identity.authenticate(
        new Headers({
          cookie: `opensteer.session=${encodeURIComponent(cookieCredential)}`,
          origin: localOrigin,
        }),
      ),
    ).resolves.toBeNull();

    await database
      .updateTable("personalRemoteAccess")
      .set({ generation: 8, updatedAt: new Date(now.getTime() + 1) })
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();
    await expect(
      identity.authenticatePersonalRemoteSession(new Headers({ cookie, origin: routeOrigin })),
    ).resolves.toBeNull();
    await expect(
      database
        .selectFrom("authSessions")
        .select("id")
        .where("id", "=", issued.data.session.id)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
  });

  it("delivers a Personal remote session in a header without ever setting a cookie", async () => {
    const localOrigin = "http://127.0.0.1:4310";
    const routeOrigin = "https://personal-route.example.test";
    const token = "local-machine-owner-token-with-enough-entropy";
    const identity = identityService({
      exposure: "loopback",
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        renewable: true,
        tokenDigest: digestSecret(token),
      },
      localMachineOwner: {
        displayName: "You",
        email: "owner@personal.opensteer.invalid",
      },
      localPasswordEnabled: false,
    });
    await identity.initialize();
    const owner = await identity.claimLocalMachineOwner(
      token,
      new Headers({ origin: localOrigin }),
    );
    const now = new Date();
    await database
      .updateTable("personalRemoteAccess")
      .set({ generation: 3, mode: "connect", routeOrigin, updatedAt: now })
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();

    const issued = await database.transaction().execute((transaction) =>
      identity.issuePersonalRemoteSession(transaction, {
        delivery: "header",
        now,
        routeGeneration: 3,
        routeKind: "connect",
        routeOrigin,
        userAgent: "Opensteer/42 CFNetwork/1568.100.1 Darwin/24.0.0",
      }),
    );
    // The phone is named from its own request, and the owner's session on
    // this computer is marked as this computer's rather than listed as a device.
    expect(await identity.listSessions(owner.data.session)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ current: true }),
        expect.objectContaining({
          current: false,
          deviceLabel: "Opensteer app on iOS",
          form: "mobile",
          id: issued.data.session.id,
        }),
      ]),
    );
    expect(issued.headers.getSetCookie()).toEqual([]);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    if (issued.data.delivery !== "header") throw new Error("Expected header delivery");
    const credential = issued.data.credential.token;

    // No ambient credential, so no Origin is demanded of a mutation either.
    await expect(identity.authenticatePersonalRemoteCredential(credential)).resolves.toMatchObject({
      id: issued.data.session.id,
    });

    // The same token offered as a cookie is not this session — under the remote
    // cookie name, where the delivery fence refuses it, and under the canonical
    // one, where being a remote session at all refuses it.
    await expect(
      identity.authenticatePersonalRemoteSession(
        new Headers({
          cookie: `__Host-opensteer.session=${encodeURIComponent(credential)}`,
          origin: routeOrigin,
        }),
      ),
    ).resolves.toBeNull();
    for (const name of ["opensteer.session", "__Host-opensteer.session"]) {
      await expect(
        identity.authenticate(
          new Headers({
            cookie: `${name}=${encodeURIComponent(credential)}`,
            origin: localOrigin,
          }),
        ),
      ).resolves.toBeNull();
    }
    // Refusing a presentation never ends the session it named.
    await expect(identity.authenticatePersonalRemoteCredential(credential)).resolves.toMatchObject({
      id: issued.data.session.id,
    });

    // Being an administrator never permits deleting another person's session.
    const otherIdentity = identityService({ signupPolicy: "open" });
    const other = await otherIdentity.signUpPassword(
      { email: "other-person@example.test", password: "another-person-password" },
      new Headers({ origin: localOrigin }),
    );
    await expect(
      identity.revokeSession(issued.data.session, other.data.session.id),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(
      await otherIdentity.requireSession(new Headers({ cookie: cookieHeader(other.headers) })),
    ).toMatchObject({ id: other.data.session.id });
    const deferred: (() => void)[] = [];
    const closingIdentity = identityService({
      onSessionEnded: (id) =>
        deferred.push(() => {
          expect(id).toBe(issued.data.session.id);
        }),
    });
    const afterResponse: (() => void)[] = [];
    await closingIdentity.revokeSession(issued.data.session, issued.data.session.id, (effect) =>
      afterResponse.push(effect),
    );
    await expect(identity.authenticatePersonalRemoteCredential(credential)).resolves.toBeNull();
    expect(deferred).toEqual([]);
    expect(afterResponse).toHaveLength(1);
    afterResponse[0]!();
    expect(deferred).toHaveLength(1);
  });

  describe("a sign-in from before Opensteer switched computers", () => {
    const routeOrigin = "https://personal-route.example.test";
    const localOrigin = "http://127.0.0.1:4310";
    const token = "local-machine-owner-token-with-enough-entropy";
    /** The same Opensteer on two computers, each with a key of its own, and one row of data. */
    const computer = (secret: string) =>
      identityService({
        exposure: "loopback",
        initialOwnerEnrollment: {
          expiresAt: new Date(Date.now() + 3_600_000),
          renewable: true,
          tokenDigest: digestSecret(token),
        },
        localMachineOwner: { displayName: "You", email: "owner@personal.opensteer.invalid" },
        localPasswordEnabled: false,
        secret,
      });
    const minutes = (count: number) => new Date(Date.now() + count * 60_000);
    const signedIn = async (delivery: "cookie" | "header") => {
      const before = computer("the-key-of-the-former-computer-of-32-bytes-at-least");
      const now = computer("the-key-of-the-computer-it-runs-on-now-32-bytes-too");
      await before.initialize();
      const owner = await before.claimLocalMachineOwner(
        token,
        new Headers({ origin: localOrigin }),
      );
      await database
        .updateTable("personalRemoteAccess")
        .set({ generation: 3, mode: "connect", routeOrigin, updatedAt: new Date() })
        .where("singletonKey", "=", "personal")
        .executeTakeFirstOrThrow();
      const signIn = async (at: IdentityService, app = false) => {
        const issued = await database.transaction().execute((transaction) =>
          at.issuePersonalRemoteSession(transaction, {
            ...(delivery === "cookie" && !app ? { accountGrantId: randomUUID() } : {}),
            delivery,
            now: new Date(),
            routeGeneration: 3,
            routeKind: "connect",
            routeOrigin,
            userAgent: null,
          }),
        );
        return {
          id: issued.data.session.id,
          headers: new Headers(
            issued.data.delivery === "header"
              ? { authorization: `PersonalRemote ${issued.data.credential.token}` }
              : { cookie: sessionCookieHeader(issued.headers) },
          ),
        };
      };
      const device = await signIn(before);
      return {
        before,
        device,
        now,
        owner: owner.data.session,
        signIn,
        switchComputers: () =>
          database
            .insertInto("deploymentPredecessors")
            .values({
              hostInstanceId: createId("hostInstance"),
              epoch: 1,
              verificationKeys: JSON.stringify([]) as never,
              supersededAt: new Date(Date.now() + 1),
              publicOrigin: null,
            })
            .execute(),
        ends: async () =>
          (
            await database
              .selectFrom("authSessions")
              .select("expiresAt")
              .where("id", "=", device.id)
              .executeTakeFirst()
          )?.expiresAt,
      };
    };

    for (const delivery of ["cookie", "header"] as const)
      it(`stands at the new computer, which can't admit it, and soon gives way to the next (${delivery})`, async () => {
        const { before, device, ends, now, owner, signIn, switchComputers } =
          await signedIn(delivery);
        const app = await signIn(before, true);
        const listed = async (at: IdentityService, leftBehind?: true) =>
          (await at.listUserSessions(owner.user.id))
            .filter((session) => session.leftBehind === leftBehind)
            .map(({ id }) => id)
            .sort();
        expect(await listed(before)).toEqual([app.id, device.id, owner.id].sort());
        expect(await listed(before, true)).toEqual([]);
        expect(await before.signInStands(device.headers)).toBe(true);
        // A key that isn't this computer's proves nothing before there was another one.
        expect(await now.signInStands(device.headers)).toBe(false);
        await switchComputers();
        // The person sees it, and can end it, while that device is away. The former computer's own
        // window can't come back with its sign-in, nor does an app need to.
        expect(await listed(now)).toEqual(
          (delivery === "cookie" ? [device.id] : [app.id, device.id]).sort(),
        );
        // They are still told of: what somebody wrote under them goes on (`withMessagesBeforeMove`).
        expect(await listed(now, true)).toEqual(
          (delivery === "cookie" ? [app.id, owner.id] : [owner.id]).sort(),
        );
        // What the person can't see, and so can't end, brings nobody back.
        expect(await now.signInStands(app.headers)).toBe(delivery === "header");
        expect(await now.signInStands(device.headers)).toBe(true);
        const until = (await ends())!;
        expect(until.getTime()).toBeLessThan(minutes(3).getTime());
        // Another tab asks a moment later. That doesn't lengthen it.
        expect(await now.signInStands(device.headers)).toBe(true);
        expect(await ends()).toEqual(until);
        await database
          .updateTable("authSessions")
          .set({ expiresAt: minutes(-1) })
          .where("id", "=", device.id)
          .execute();
        expect(await now.signInStands(device.headers)).toBe(false);
      });

    it("doesn't once the person signed that device out, before the switch or after it", async () => {
      for (const after of [false, true]) {
        await sql`truncate table deployment_predecessors, auth_sessions, users, owner_enrollments, auth_admissions restart identity cascade`.execute(
          database,
        );
        const { before, device, now, owner, switchComputers } = await signedIn("header");
        if (after) await switchComputers();
        await (after ? now : before).revokeSession(owner, device.id);
        if (!after) await switchComputers();
        expect(await now.signInStands(device.headers)).toBe(false);
      }
    });

    it("doesn't once it ran out, was turned off with the address, or is offered in another way", async () => {
      const { device, now, switchComputers } = await signedIn("cookie");
      await switchComputers();
      const credential = decodeURIComponent(device.headers.get("cookie")!.split("=", 2)[1]!);
      for (const headers of [
        new Headers(),
        new Headers({ cookie: "__Host-opensteer.session=made-up" }),
        new Headers({
          cookie: `__Host-opensteer.session=${encodeURIComponent(`${"a".repeat(43)}.${"b".repeat(43)}=`)}`,
        }),
        new Headers({ authorization: `PersonalRemote ${credential}` }),
        new Headers({ authorization: `Bearer ${credential}` }),
      ])
        expect(await now.signInStands(headers)).toBe(false);
      await database
        .updateTable("authSessions")
        .set({ absoluteExpiresAt: minutes(-1) })
        .where("id", "=", device.id)
        .execute();
      expect(await now.signInStands(device.headers)).toBe(false);
    });

    it("says of one made at the new computer what admits it there", async () => {
      const { now, owner, signIn, switchComputers } = await signedIn("header");
      await switchComputers();
      const device = await signIn(now);
      expect(await now.signInStands(device.headers)).toBe(true);
      await now.revokeSession(owner, device.id);
      expect(await now.signInStands(device.headers)).toBe(false);
    });
  });

  it("revokes a header-delivered session when the signed route generation moves", async () => {
    const localOrigin = "http://127.0.0.1:4310";
    const routeOrigin = "https://personal-route.example.test";
    const token = "local-machine-owner-token-with-enough-entropy";
    const identity = identityService({
      exposure: "loopback",
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        renewable: true,
        tokenDigest: digestSecret(token),
      },
      localMachineOwner: {
        displayName: "You",
        email: "owner@personal.opensteer.invalid",
      },
      localPasswordEnabled: false,
    });
    await identity.initialize();
    await identity.claimLocalMachineOwner(token, new Headers({ origin: localOrigin }));
    const now = new Date();
    await database
      .updateTable("personalRemoteAccess")
      .set({ generation: 4, mode: "connect", routeOrigin, updatedAt: now })
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();
    const issued = await database.transaction().execute((transaction) =>
      identity.issuePersonalRemoteSession(transaction, {
        delivery: "header",
        now,
        routeGeneration: 4,
        routeKind: "connect",
        routeOrigin,
        userAgent: null,
      }),
    );
    if (issued.data.delivery !== "header") throw new Error("Expected header delivery");

    await database
      .updateTable("personalRemoteAccess")
      .set({ generation: 5, updatedAt: new Date(now.getTime() + 1) })
      .where("singletonKey", "=", "personal")
      .executeTakeFirstOrThrow();

    await expect(
      identity.authenticatePersonalRemoteCredential(issued.data.credential.token),
    ).resolves.toBeNull();
    await expect(
      database
        .selectFrom("authSessions")
        .select("id")
        .where("id", "=", issued.data.session.id)
        .executeTakeFirst(),
    ).resolves.toBeUndefined();
  });

  it("re-seeds initial owner enrollment after durable rows were truncated", async () => {
    const token = "reseed-owner-token-with-enough-entropy";
    const identity = identityService({
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        tokenDigest: digestSecret(token),
      },
    });
    await identity.initialize();
    await sql`truncate table owner_enrollments restart identity cascade`.execute(database);
    await expect(identity.exchangeInitialOwnerEnrollment(token)).resolves.toMatchObject({
      data: { admitted: true },
    });
  });

  it("rotates an unfinished setup admission instead of locking out a valid setup retry", async () => {
    const origin = "http://127.0.0.1:4310";
    const token = "initial-owner-token-with-enough-entropy";
    const identity = identityService({
      initialOwnerEnrollment: {
        expiresAt: new Date(Date.now() + 3_600_000),
        tokenDigest: digestSecret(token),
      },
    });
    await identity.initialize();

    const firstExchange = await identity.exchangeInitialOwnerEnrollment(`  ${token}\n`);
    const firstAdmissionCookie = cookieHeader(firstExchange.headers);

    // Invalid credentials are refused before anything is created or spent.
    await expect(
      identity.claimInitialOwner(
        { email: "owner@example.com", password: "short" },
        new Headers({ cookie: firstAdmissionCookie, origin }),
      ),
    ).rejects.toMatchObject({ code: "bad_request" });
    const firstAdmission = await database
      .selectFrom("authAdmissions")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(firstAdmission.consumedAt).toBeNull();

    // The browser lost its admission: exchanging the code again rotates it.
    const secondExchange = await identity.exchangeInitialOwnerEnrollment(token);
    const secondAdmissionCookie = cookieHeader(secondExchange.headers);
    expect(secondAdmissionCookie).not.toBe(firstAdmissionCookie);

    const admissions = await database.selectFrom("authAdmissions").selectAll().execute();
    expect(admissions).toHaveLength(1);
    expect(admissions[0]).toMatchObject({ consumedAt: null, purpose: "setup" });
    expect(admissions[0]?.id).not.toBe(firstAdmission.id);

    await expect(
      identity.claimInitialOwner(
        {
          email: "stale-owner@example.com",
          password: "correct horse battery staple",
        },
        new Headers({ cookie: firstAdmissionCookie, origin }),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    const claimed = await identity.claimInitialOwner(
      {
        email: "owner@example.com",
        password: "correct horse battery staple",
      },
      new Headers({ cookie: secondAdmissionCookie, origin }),
    );
    await expect(identity.configuration()).resolves.toMatchObject({ setupState: "complete" });
    await expect(database.selectFrom("users").select("id").execute()).resolves.toEqual([
      { id: claimed.data.session.user.id },
    ]);
    // Setup and the next password sign-in both record when the person authenticated.
    const signedIn = await identity.signInPassword(
      { email: "owner@example.com", password: "correct horse battery staple" },
      new Headers({ origin }),
    );
    for (const id of [claimed.data.session.id, signedIn.data.session.id]) {
      const { signedInAt } = await database
        .selectFrom("authSessions")
        .select("signedInAt")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(Date.now() - signedInAt!.getTime()).toBeLessThan(60_000);
    }
  });
});

/**
 * A retired registration's revocation line is second-granular, so a token the
 * test mints immediately after re-registration would land on the wrong side of
 * it. Waiting for the clock to pass the line is what a real client's next
 * sign-in does on its own.
 */
async function waitPastRevocationLine(clientId: string): Promise<void> {
  const registration = await database
    .selectFrom("hostOAuthClients")
    .select("metadata")
    .where("clientId", "=", clientId)
    .executeTakeFirstOrThrow();
  const notBefore = NativeOAuthRegistrationMetadataSchema.parse(
    registration.metadata,
  ).credentialsNotBefore;
  if (!notBefore) throw new Error("The registration has no revocation line to wait for");
  const line = Math.floor(new Date(notBefore).getTime() / 1_000);
  while (Math.floor(Date.now() / 1_000) <= line) await delay(25);
}

/**
 * Drives one native client all the way from the authorization request to a
 * redeemed token, so a test can say which application signed in rather than
 * restating the PKCE exchange.
 */
async function nativeOAuthLogin(
  identity: IdentityService,
  input: {
    readonly clientId: string;
    readonly email: string;
    readonly origin: string;
    readonly redirectUri: string;
    readonly state: string;
  },
): Promise<{
  readonly callback: URL;
  readonly consentPage: URL;
  readonly session: AuthenticatedSession;
  readonly tokens: {
    readonly access_token: string;
    readonly refresh_token: string;
    readonly token_type: string;
  };
}> {
  const verifier = "native-pkce-verifier-with-at-least-forty-three-characters-0123456789";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const authorization = new URL(`${input.origin}/v1/auth/native/oauth2/authorize`);
  authorization.searchParams.set("client_id", input.clientId);
  authorization.searchParams.set("code_challenge", challenge);
  authorization.searchParams.set("code_challenge_method", "S256");
  authorization.searchParams.set("redirect_uri", input.redirectUri);
  authorization.searchParams.set("response_type", "code");
  authorization.searchParams.set("scope", "openid profile email offline_access host:access");
  authorization.searchParams.set("state", input.state);
  const loginPrompt = await identity.handleNativeOAuthRequest(
    new Request(authorization, { headers: { accept: "application/json" } }),
  );
  expect(loginPrompt.status).toBe(200);
  const promptBody = (await loginPrompt.json()) as { redirect?: unknown; url?: unknown };
  expect(promptBody.redirect).toBe(true);
  const loginUrl = new URL(String(promptBody.url), input.origin);
  expect(loginUrl.pathname).toBe("/");
  expect(loginUrl.searchParams.get("sig")).toBeTruthy();

  const signedIn = await identity.signInPassword(
    { email: input.email, password: "correct horse battery staple" },
    new Headers({ origin: input.origin }),
    loginUrl.search.slice(1),
  );
  const consentPage = new URL(signedIn.data.redirectUrl ?? "");
  const consentResponse = await identity.handleNativeOAuthRequest(
    new Request(`${input.origin}/v1/auth/native/oauth2/consent`, {
      body: JSON.stringify({ accept: true, oauth_query: consentPage.search.slice(1) }),
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader(signedIn.headers),
        origin: input.origin,
      },
      method: "POST",
    }),
  );
  expect(consentResponse.status).toBe(200);
  const consent = (await consentResponse.json()) as { redirect?: unknown; url?: unknown };
  expect(consent).toMatchObject({ redirect: true, url: expect.any(String) });
  const callback = new URL(String(consent.url));
  const code = callback.searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenResponse = await identity.handleNativeOAuthRequest(
    new Request(`${input.origin}/v1/auth/native/oauth2/token`, {
      body: new URLSearchParams({
        client_id: input.clientId,
        code: code ?? "",
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: input.redirectUri,
        resource: input.origin,
      }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    }),
  );
  expect(tokenResponse.status).toBe(200);
  const tokens = (await tokenResponse.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    token_type?: unknown;
  };
  expect(tokens.access_token).toEqual(expect.any(String));
  return {
    callback,
    consentPage,
    session: signedIn.data.session,
    tokens: {
      access_token: String(tokens.access_token),
      refresh_token: String(tokens.refresh_token),
      token_type: String(tokens.token_type),
    },
  };
}

/**
 * A native client registration with everything but its identity defaulted, so
 * a test says only the part it is about.
 */
function nativeClient(
  overrides: Partial<NativeOAuthClient> & Pick<NativeOAuthClient, "clientId" | "redirectUris">,
): NativeOAuthClient {
  return {
    application: "desktop",
    displayName: "Opensteer Desktop",
    softwareId: "opensteer-desktop",
    ...overrides,
  };
}

function identityService(
  overrides: Partial<ConstructorParameters<typeof IdentityService>[1]> = {},
): IdentityService {
  return new IdentityService(database, {
    deployment: { kind: "personal", name: null },
    hostKeyFingerprint,
    localPasswordEnabled: true,
    oidcProviders: [],
    publicOrigin: new URL("http://127.0.0.1:4310"),
    secret: "identity-test-secret-that-is-at-least-thirty-two-bytes",
    exposure: "networked",
    signupPolicy: "invite-only",
    ...overrides,
  });
}

function accountProvider(issuer: string) {
  return {
    allowPrivateNetwork: false,
    clientId: "occ_0192f4a1-1111-4000-8000-000000000001",
    clientSecret: `ocs_${"s".repeat(43)}`,
    issuer,
    label: "Opensteer",
    providerId: "opensteer-account",
    trustedOrigins: [],
  };
}

function cookieHeader(headers: Headers): string {
  const cookies = headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .filter((value): value is string => Boolean(value));
  if (cookies.length === 0) throw new Error("Identity response did not include a cookie");
  return cookies.join("; ");
}

function sessionCookieHeader(headers: Headers): string {
  const cookie = headers
    .getSetCookie()
    .map((value) => value.split(";", 1)[0])
    .find((value) => /(?:^|\s)(?:__Host-)?opensteer\.session=.+/u.test(value ?? ""));
  if (!cookie) throw new Error("OIDC callback did not include a session cookie");
  return cookie;
}

async function createUser(displayName: string) {
  const id = createId("user");
  await database
    .insertInto("users")
    .values({
      id,
      displayName,
      email: `${id}@example.invalid`,
      emailVerified: false,
      image: null,
      disabledAt: null,
    })
    .execute();
  return id;
}
async function ensureDeployment(input: {
  canonicalOrigin: string;
  deploymentId: ReturnType<typeof createId<"deployment">>;
  hostInstanceId: ReturnType<typeof createId<"hostInstance">>;
  deploymentShape: { kind: "personal" };
}) {
  await database
    .insertInto("deployments")
    .values({
      id: input.deploymentId,
      singletonKey: "primary",
      activeHostInstanceId: input.hostInstanceId,
      canonicalOrigin: input.canonicalOrigin,
      lifecycle: "active",
      deploymentShape: sql`${JSON.stringify(input.deploymentShape)}::jsonb`,
    })
    .execute();
  return { ...input, id: input.deploymentId };
}
