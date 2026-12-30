import { createHmac } from "node:crypto";
import { once } from "node:events";
import { connect, type Socket } from "node:net";
import {
  ConnectOperationIdSchema,
  ControlPlaneErrorResponseSchema,
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  opensteerAccountNativeOAuthClients,
  DeploymentIdSchema,
  HostInstanceIdSchema,
} from "@opensteer/core";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ControlPlaneAuthenticator,
  createControlPlaneAuth,
  type ControlPlaneAuth,
} from "../auth/auth.js";
import type { ControlPlaneConfig } from "../config.js";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { PortalSessionStore } from "../portal/portal-sessions.js";
import { createControlPlaneServer } from "./server.js";
import { ControlPlaneStore } from "../database/store.js";
import { ControlPlaneError } from "./errors.js";
import { resetAccountSigningKeys } from "../auth/signing-keys.test-support.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const publicOrigin = new URL("https://beta.front-door.test.invalid");
const testDomain = "managed.front-door.test.invalid";
const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
const config: ControlPlaneConfig = {
  adoptionOperationKey: "A".repeat(43),
  personalAccountLinkOperationKey: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
  authSecret: "test-control-plane-secret-with-at-least-32-bytes",
  connectDomain: "connect.front-door.test.invalid",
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

integration("Opensteer Account host", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 4,
  });
  const store = new ControlPlaneStore(database, publicOrigin, {
    portalOrigin: new URL(`https://${testDomain}`),
  });
  const portalSessions = new PortalSessionStore(database);
  const connectLifecycle = new ConnectLifecycleService(database, {
    delete: async () => undefined,
    ensure: async () => Promise.reject(new Error("Connect is not used by this test")),
    readConnectorToken: async () => Promise.reject(new Error("Connect is not used by this test")),
    rotateConnectorToken: async () => Promise.reject(new Error("Connect is not used by this test")),
  });
  let auth: ControlPlaneAuth;
  let server: Awaited<ReturnType<typeof createControlPlaneServer>>;

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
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
    await resetAccountSigningKeys(database);
    await sql`truncate table users cascade`.execute(database);
    const now = new Date();
    await database
      .insertInto("users")
      .values({
        id: accountId,
        displayName: "Front Door Owner",
        email: "front-door-owner@example.test",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      })
      .executeTakeFirstOrThrow();
  });

  afterAll(async () => {
    await server.close();
    await database.destroy();
  });

  it("names only a known public source without changing the health body", async () => {
    const sha = "a".repeat(40);
    try {
      for (const revision of [sha, undefined, "unknown", sha + "-private"]) {
        vi.stubEnv("OPENSTEER_SOURCE_REVISION", revision);
        const response = await server.inject({ method: "GET", url: "/healthz" });
        expect(response.statusCode).toBe(200);
        expect(response.body).toBe('{"ok":true}');
        expect(response.headers["opensteer-source-revision"]).toBe(
          revision === sha ? sha : undefined,
        );
        expect(response.headers["cache-control"]).toBe("no-store");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe("Sign in with Apple", () => {
    const appleServer = async () => {
      const appleAuth = createControlPlaneAuth(database, {
        ...config,
        apple: { clientId: "com.opensteer.account", clientSecret: "minted-client-secret" },
      });
      return createControlPlaneServer({
        appleSignIn: {
          clientId: "com.opensteer.account",
          keyId: "ABCDE12345",
          privateKeyPem: "unused-until-deletion",
          teamId: "TEAM123456",
        },
        auth: appleAuth,
        authenticator: new ControlPlaneAuthenticator(appleAuth, database, publicOrigin),
        connectLifecycle,
        portalOrigin: new URL(`https://${testDomain}`),
        portalSessions,
        publicOrigin,
        store,
      });
    };

    it("starts Apple's form-post flow only where it is configured", async () => {
      const enabled = await appleServer();
      try {
        const page = await enabled.inject({ method: "GET", url: "/sign-in" });
        expect(page.body).toContain('action="/sign-in/apple"');
        expect(page.headers["referrer-policy"]).toBe("same-origin");
        const started = await enabled.inject({
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: publicOrigin.origin,
          },
          method: "POST",
          payload: "",
          url: "/sign-in/apple",
        });
        expect(started.statusCode, started.body).toBe(302);
        expect(started.headers["set-cookie"]).toEqual(
          expect.arrayContaining([expect.stringMatching(/state=.*SameSite=Lax/u)]),
        );
        const authorization = new URL(started.headers.location as string);
        expect(authorization.origin).toBe("https://appleid.apple.com");
        expect(authorization.searchParams.get("client_id")).toBe("com.opensteer.account");
        expect(authorization.searchParams.get("response_mode")).toBe("form_post");
        expect(authorization.searchParams.get("scope")?.split(" ").sort()).toEqual([
          "email",
          "name",
        ]);
        expect(authorization.searchParams.has("include_granted_scopes")).toBe(false);
      } finally {
        await enabled.close();
      }
      const page = await server.inject({ method: "GET", url: "/sign-in" });
      expect(page.body).not.toContain("/sign-in/apple");
      const refused = await server.inject({
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: publicOrigin.origin,
        },
        method: "POST",
        payload: "",
        url: "/sign-in/apple",
      });
      expect(refused.statusCode).toBe(404);
    });

    it("applies a valid login_hint to order buttons and ignores unknown hints", async () => {
      const enabled = await appleServer();
      try {
        const googleFirst = await enabled.inject({
          method: "GET",
          url: "/sign-in?login_hint=google",
        });
        expect(googleFirst.statusCode).toBe(200);
        expect(googleFirst.body).toContain("Continue with Google, like last time.");
        expect(googleFirst.body.indexOf('action="/sign-in/google"')).toBeLessThan(
          googleFirst.body.indexOf('action="/sign-in/apple"'),
        );

        const appleFirst = await enabled.inject({
          method: "GET",
          url: "/sign-in?login_hint=apple",
        });
        expect(appleFirst.statusCode).toBe(200);
        expect(appleFirst.body).toContain("Continue with Apple, like last time.");
        expect(appleFirst.body.indexOf('action="/sign-in/apple"')).toBeLessThan(
          appleFirst.body.indexOf('action="/sign-in/google"'),
        );

        const invalid = await enabled.inject({
          method: "GET",
          url: "/sign-in?login_hint=unknown",
        });
        expect(invalid.statusCode).toBe(200);
        expect(invalid.body).not.toContain("like last time");
        expect(invalid.body.indexOf('action="/sign-in/apple"')).toBeLessThan(
          invalid.body.indexOf('action="/sign-in/google"'),
        );
      } finally {
        await enabled.close();
      }
    });

    it("leaves the sign-in page for the provider chosen in the app, offered or not", async () => {
      const enabled = await appleServer();
      try {
        for (const provider of ["google", "apple"] as const) {
          const chosen = await enabled.inject({
            method: "GET",
            url: `/sign-in?client_id=c&state=s&provider=${provider}`,
          });
          // No page of choices; this request isn't signed, so its authorization starts again.
          expect(chosen.statusCode, chosen.body).toBe(303);
          expect(chosen.headers.location).toBe(
            `/api/auth/oauth2/authorize?client_id=c&state=s&provider=${provider}`,
          );
        }
        // A remembered hint only orders the buttons; it never leaves the page by itself.
        const hinted = await enabled.inject({ method: "GET", url: "/sign-in?login_hint=google" });
        expect(hinted.statusCode).toBe(200);
        expect(hinted.body).toContain('action="/sign-in/google"');
        // Its only script is the one every page has, and that goes nowhere.
        expect(hinted.body.match(/<script[^>]*>[^<]*/gu)).toEqual([
          '<script>addEventListener("unload",()=>{})',
        ]);
      } finally {
        await enabled.close();
      }
      // Apple chosen where Apple isn't offered: the page, with the providers there are.
      const googleOnly = await server.inject({
        method: "GET",
        url: "/sign-in?client_id=c&state=s&provider=apple",
      });
      expect(googleOnly.statusCode).toBe(200);
      expect(googleOnly.body).toContain('action="/sign-in/google"');
      expect(googleOnly.body).not.toContain('action="/sign-in/apple"');
    });

    it("accepts Apple's cross-site post even when the edge set a cookie on this host", async () => {
      const enabled = await appleServer();
      try {
        const answered = await enabled.inject({
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            cookie: "__cf_bm=edge-cookie",
            origin: "https://appleid.apple.com",
            "sec-fetch-mode": "navigate",
            "sec-fetch-site": "cross-site",
          },
          method: "POST",
          payload: "code=apple-code&state=apple-state",
          url: "/api/auth/callback/apple",
        });
        expect(answered.statusCode, answered.body).toBe(200);
        expect(answered.headers.location).toBeUndefined();
        expect(answered.headers["cache-control"]).toBe("no-store");
        expect(answered.headers["referrer-policy"]).toBe("same-origin");
        expect(answered.body).toContain('method="post" action="/api/auth/callback/apple"');
        expect(answered.body).toContain('name="code" value="apple-code"');
        const resumed = await enabled.inject({
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: publicOrigin.origin,
          },
          method: "POST",
          payload: "code=apple-code&state=apple-state",
          url: "/api/auth/callback/apple",
        });
        expect(resumed.statusCode, resumed.body).toBe(302);
        const callback = new URL(resumed.headers.location as string);
        expect(callback.pathname).toBe("/sign-in/failed");
        expect(callback.searchParams.has("code")).toBe(false);
        expect(callback.searchParams.has("state")).toBe(false);
        // Apple's own word for a person who pressed Cancel.
        const cancelled = await enabled.inject({
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: "https://appleid.apple.com",
          },
          method: "POST",
          payload: "error=user_cancelled_authorize&state=apple-state",
          url: "/api/auth/callback/apple",
        });
        expect(cancelled.statusCode, cancelled.body).toBe(200);
        expect(cancelled.body).toContain('name="error" value="access_denied"');
      } finally {
        await enabled.close();
      }
    });
  });

  it("loads a page when it is opened, never ahead of that", async () => {
    const url = "/sign-in";
    for (const purpose of ["prefetch", "prefetch;prerender"]) {
      const ahead = await server.inject({ url, headers: { "sec-purpose": purpose } });
      expect(ahead.statusCode, purpose).toBe(503);
      expect(ahead.headers["cache-control"], purpose).toBe("no-store");
    }
    expect((await server.inject({ url })).statusCode).not.toBe(503);
  });

  it("sends the front door to the portal instead of serving one", async () => {
    const signedOut = await server.inject({ method: "GET", url: "/" });
    expect(signedOut.statusCode).toBe(302);
    expect(signedOut.headers.location).toBe(`https://${testDomain}/`);

    const signedIn = await server.inject({
      headers: { cookie: await signedSessionCookie(auth, accountId) },
      method: "GET",
      url: "/",
    });
    expect(signedIn.statusCode).toBe(302);
    expect(signedIn.headers.location).toBe(`https://${testDomain}/`);
    expect(signedIn.headers["cache-control"]).toBe("no-store");
    expect(signedIn.headers["strict-transport-security"]).toBe(
      "max-age=31536000; includeSubDomains",
    );
  });

  it("rejects a missing or invalid consent transaction before rendering consent controls", async () => {
    const missing = await server.inject({ method: "GET", url: "/consent" });
    expect(missing.statusCode).toBe(400);
    expect(missing.headers["content-type"]).toContain("text/html");
    expect(missing.body).toContain("This sign-in page expired");
    expect(missing.body).not.toContain('name="decision"');

    const invalidPost = await server.inject({
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: publicOrigin.origin,
      },
      method: "POST",
      payload: new URLSearchParams({ decision: "accept", oauth_query: "invalid" }).toString(),
      url: "/consent",
    });
    expect(invalidPost.statusCode).toBe(400);
    expect(invalidPost.headers["content-type"]).toContain("text/html");
    expect(invalidPost.body).toContain("This sign-in page expired");
  });

  it("answers what is already on its way when it stops, and has the connection closed", async () => {
    const leaving = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle,
      portalOrigin: new URL(`https://${testDomain}`),
      portalSessions,
      publicOrigin,
      store,
    });
    const { hostname, port } = new URL(await leaving.listen({ host: "127.0.0.1", port: 0 }));
    const kept = once(leaving.server, "connection") as Promise<[Socket]>;
    const router = connect({ host: hostname, port: Number(port) });
    const [connection] = await kept;
    let answers = "";
    router.setEncoding("utf8").on("data", (text: string) => (answers += text));
    const request = `GET /healthz HTTP/1.1\r\nhost: ${publicOrigin.host}\r\n`;
    router.write(`${request}\r\n`);
    await vi.waitFor(() => expect(answers).toContain('{"ok":true}'));
    expect(answers).not.toMatch(/connection: close/iu);

    // The router sends the next one on the connection it kept, just as the release stops this one.
    answers = "";
    const before = connection.bytesRead;
    router.write(request);
    // A connection counts as idle, and is closed, until its next request has begun to arrive.
    await vi.waitFor(() => expect(connection.bytesRead).toBe(before + request.length));
    const stopped = leaving.close();
    router.write("\r\n");
    await once(router, "close");
    await stopped;
    expect(answers).toMatch(/^HTTP\/1\.1 200 /u);
    expect(answers).toMatch(/connection: close/iu);
    expect(answers).toContain('{"ok":true}');
  });

  it("answers a browser with a page and an API client with JSON when a request fails", async () => {
    const page = await server.inject({
      headers: { "sec-fetch-mode": "navigate" },
      method: "GET",
      url: "/no-such-page",
    });
    expect(page.statusCode).toBe(404);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.body).toContain("Nothing here");
    // An Account-host failure still offers a way on, to the portal.
    expect(page.body).toContain(`href="https://${testDomain}/"`);
    expect(page.headers["content-security-policy"]).toContain("default-src 'none'");

    const api = await server.inject({ method: "GET", url: "/no-such-page" });
    expect(api.statusCode).toBe(404);
    expect(api.json()).toMatchObject({ error: "Not Found", statusCode: 404 });

    const font = page.body.match(/href="(\/fonts\/sans-[0-9a-f]{16}\.woff2)"/u)?.[1];
    if (!font) throw new Error("The page does not preload its font");
    const served = await server.inject({ method: "GET", url: font });
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("font/woff2");
    expect(served.headers["cache-control"]).toContain("immutable");
    expect(served.rawPayload.subarray(0, 4).toString("latin1")).toBe("wOF2");
    const unknown = await server.inject({ method: "GET", url: "/fonts/sans-0.woff2" });
    expect(unknown.statusCode).toBe(404);
  });

  it.each([
    ["an empty body", "application/json", "", 400],
    ["half a body", "application/json", '{"a":', 400],
    ["a kind of body nobody reads", "application/x-nothing", "a", 415],
    ["too large a body", "application/json", JSON.stringify("a".repeat(2_000_000)), 413],
  ] as const)("tells the sender of %s that the request is wrong", async (_, type, body, status) => {
    const response = await server.inject({
      method: "DELETE",
      url: "/v1/account",
      headers: { "content-type": type },
      payload: body,
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({
      error: { code: "bad_request", message: "Request is invalid" },
    });
  });

  it("forwards sign-out cookies and redirects to the front door", async () => {
    const response = await server.inject({
      headers: {
        cookie: await signedSessionCookie(auth, accountId),
        origin: publicOrigin.origin,
      },
      method: "POST",
      url: "/sign-out",
    });

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("/");
    expect(response.headers["set-cookie"]).toBeTruthy();
  });

  it("preserves the typed completed-operation result in the Account HTTP error", async () => {
    const authority = {
      credentialHash: "credential-hash",
      deploymentId: DeploymentIdSchema.parse(`dep_${crypto.randomUUID()}`),
      hostInstanceId: HostInstanceIdSchema.parse(`hst_${crypto.randomUUID()}`),
    };
    const completedOperation = {
      operationId: ConnectOperationIdSchema.parse(`cop_${crypto.randomUUID()}`),
      operationKind: "revoke" as const,
      generation: 7,
    };
    const authenticate = vi
      .spyOn(store, "authenticateHostCredential")
      .mockResolvedValueOnce(authority);
    const revoke = vi.spyOn(connectLifecycle, "revokeForHost").mockRejectedValueOnce(
      new ControlPlaneError("conflict", "Completed Connect operation was superseded", {
        reason: "connect-operation-completed-superseded",
        completedOperation,
      }),
    );
    try {
      const response = await server.inject({
        method: "DELETE",
        url: "/v1/host/connect",
        headers: { authorization: `Bearer osc_${"a".repeat(43)}` },
        payload: {
          hostInstanceId: authority.hostInstanceId,
          operationId: completedOperation.operationId,
        },
      });
      expect(response.statusCode).toBe(409);
      expect(ControlPlaneErrorResponseSchema.parse(response.json())).toEqual({
        error: {
          code: "conflict",
          message: "Completed Connect operation was superseded",
          reason: "connect-operation-completed-superseded",
          completedOperation,
        },
      });
    } finally {
      authenticate.mockRestore();
      revoke.mockRestore();
    }
  });
});

async function signedSessionCookie(
  auth: ControlPlaneAuth,
  ownerAccountId: ControlPlaneAccountId,
): Promise<string> {
  const context = await auth.$context;
  const session = await context.internalAdapter.createSession(ownerAccountId);
  const signature = createHmac("sha256", config.authSecret).update(session.token).digest("base64");
  return `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${session.token}.${signature}`)}`;
}
