import {
  ControlPlaneAccountIdSchema,
  HostedOAuthAttemptIdSchema,
  oauthBrokerLegacyMetadataVersion,
  oauthBrokerMetadataVersion,
} from "@opensteer/control-plane-protocol";
import Fastify from "fastify";
import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import { accountCookiePolicy } from "../server/browser-cookies.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostedOAuthBrokerRefusal } from "./hosted-oauth-broker-service.js";
import { ControlPlaneError } from "../server/errors.js";
import {
  hostedOAuthLaunchReturnTo,
  registerHostedOAuthBrokerRoutes,
} from "./hosted-oauth-broker-routes.js";
import { createControlPlaneServer } from "../server/server.js";

const publicOrigin = new URL("https://accounts.opensteer.test");
const brokerServer = () =>
  withBrowserCookies(
    Fastify(),
    accountCookiePolicy({
      accountCookieStage: "only-new",
      publicOrigin,
      portalOrigin: new URL("https://managed.opensteer.test"),
      auth: {} as never,
    }),
  );
const attemptId = HostedOAuthAttemptIdSchema.parse("hoa_00000000-0000-4000-8000-000000000001");
const launchTicket = "T".repeat(43);
const launchPath = `/v1/oauth-broker/launch/${attemptId}?ticket=${launchTicket}`;

describe("hosted OAuth metadata", () => {
  it.each([oauthBrokerLegacyMetadataVersion, oauthBrokerMetadataVersion])(
    "publishes managed metadata through plugin protocol %s",
    async (version) => {
      const metadata = vi.fn(() => ({
        installationUrls: { github: "https://github.com/apps/opensteer/installations/new" },
        encryptionPublicKey: "A".repeat(43),
        issuer: publicOrigin.toString(),
      }));
      const server = Fastify();
      registerHostedOAuthBrokerRoutes(server, {
        authenticator: {} as never,
        broker: { metadata } as never,
        store: {} as never,
      });
      const current = await server.inject({
        method: "GET",
        url: `/v1/oauth-broker/metadata?version=${version}`,
      });
      await server.close();

      expect(current.json()).toHaveProperty(
        "installationUrls.github",
        "https://github.com/apps/opensteer/installations/new",
      );
      expect(metadata).toHaveBeenCalledExactlyOnceWith(version);
    },
  );
});

it("applies security headers to both vhosts and keeps callback material out of headers and logs", async () => {
  const portalOrigin = new URL("https://portal.opensteer.test");
  const canaries = ["private-code", "private-state", "private-cookie", "private-bearer"];
  const [code, state, cookie, bearer] = canaries;
  const query = `?code=${code}&state=${state}`;
  const completeAuthorization = vi.fn(async () => ({
    status: "sealed",
    returnUrl: "https://home.test/connected",
  }));
  const lines: string[] = [];
  const server = await createControlPlaneServer(
    {
      auth: {
        handler: async () => {
          throw new Error(canaries.join(" "));
        },
      } as never,
      authenticator: {} as never,
      connectLifecycle: {} as never,
      portalOrigin,
      portalSessions: {} as never,
      publicOrigin,
      store: {} as never,
      hostedOAuthBroker: { completeAuthorization } as never,
    },
    { logger: { stream: { write: (line: string) => lines.push(line) } } },
  );
  try {
    // A route that chose a stricter referrer policy keeps it; everything else is same-origin.
    for (const [host, url, status, referrerPolicy] of [
      [publicOrigin.host, "/healthz", 200, "same-origin"],
      [portalOrigin.host, "/open", 200, "same-origin"],
      [portalOrigin.host, "/mac", 302, "same-origin"],
      [portalOrigin.host, `/auth/callback${query}`, 400, "same-origin"],
      [
        publicOrigin.host,
        `/v1/oauth-broker/callback/google-calendar-mcp${query}`,
        303,
        "no-referrer",
      ],
      [publicOrigin.host, `/v1/unknown${query}`, 404, "same-origin"],
      [publicOrigin.host, `/api/auth/callback/google${query}`, 500, "same-origin"],
    ] as const) {
      const response = await server.inject({
        url,
        headers: {
          host,
          cookie: `__Host-opensteer.oauth.${attemptId}=${cookie}`,
          authorization: `Bearer ${bearer}`,
        },
      });
      expect(response.statusCode, response.body).toBe(status);
      expect(response.headers).toMatchObject({
        "strict-transport-security": "max-age=31536000; includeSubDomains",
        "referrer-policy": referrerPolicy,
        "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "content-security-policy": expect.stringContaining("frame-ancestors 'none'"),
      });
      for (const value of canaries) {
        expect(JSON.stringify(response.headers)).not.toContain(value);
        expect(response.body).not.toContain(value);
      }
    }
    expect(completeAuthorization).toHaveBeenCalledWith(
      expect.objectContaining({
        parameters: new URLSearchParams(query),
        cookieHeader: `__Secure-opensteer.oauth.${attemptId}=${cookie}`,
      }),
    );
    expect(lines.join("")).toContain("request failed");
    for (const value of canaries) expect(lines.join("")).not.toContain(value);
  } finally {
    await server.close();
  }
});

describe("retired Host OAuth protocol", () => {
  it.each([
    "attempts",
    "callback-relays",
    "refreshes",
    "revocations",
    "metadata",
    "metadata?version=2",
    "metadata?version=3",
  ])("refuses %s with an update instruction before invoking the broker", async (endpoint) => {
    const createAuthorizationAttempt = vi.fn();
    const createCallbackRelay = vi.fn();
    const refresh = vi.fn();
    const revoke = vi.fn();
    const metadata = vi.fn();
    const server = await createControlPlaneServer({
      auth: {} as never,
      authenticator: {} as never,
      connectLifecycle: {} as never,
      portalOrigin: new URL("https://portal.example.test"),
      publicOrigin,
      store: {
        authenticateHostCredential: vi.fn(async () => ({ deploymentId: "dep_fixture" })),
      } as never,
      hostedOAuthBroker: {
        createAuthorizationAttempt,
        createCallbackRelay,
        refresh,
        revoke,
        metadata,
      } as never,
    });
    try {
      const response = await server.inject({
        method: endpoint.startsWith("metadata") ? "GET" : "POST",
        url: endpoint.startsWith("metadata")
          ? `/v1/oauth-broker/${endpoint}`
          : `/v1/host/oauth-broker/${endpoint}`,
        headers: { authorization: "Bearer osc_synthetic" },
        ...(endpoint.startsWith("metadata")
          ? {}
          : {
              payload: {
                accountSubject: {
                  issuer: publicOrigin.origin,
                  subject: `acct_${crypto.randomUUID()}`,
                },
                attemptId,
                authorizationDigest: "d".repeat(43),
                definitionId: "google-gmail",
                deploymentAuthorityDigest: "d".repeat(43),
                expiresAt: "2030-01-01T00:00:00.000Z",
                hostPublicKey: "h".repeat(43),
                provider: "google",
                providerApplicationRevision: 1,
                ...(endpoint === "callback-relays"
                  ? {
                      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
                      clientId: "old-client",
                      providerApplicationId: `ipa_${crypto.randomUUID()}`,
                    }
                  : {}),
                ...(["refreshes", "revocations"].includes(endpoint)
                  ? {
                      transactionId: `${endpoint === "refreshes" ? "hor" : "hov"}_${crypto.randomUUID()}`,
                      brokerSealedCredential: {
                        ciphertext: "c2VhbGVk",
                        ephemeralPublicKey: "k".repeat(43),
                        nonce: "n".repeat(16),
                        tag: "t".repeat(22),
                        version: 1,
                      },
                      ...(endpoint === "refreshes" ? { grantedScopes: ["openid"] } : {}),
                    }
                  : {}),
              },
            }),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({
        error: {
          code: "bad_request",
          message:
            "This Account broker accepts plugin sign-in requests only. Update Opensteer and start sign-in again.",
        },
      });
      for (const method of [
        createAuthorizationAttempt,
        createCallbackRelay,
        refresh,
        revoke,
        metadata,
      ])
        expect(method).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});

describe("hosted OAuth browser launch", () => {
  const servers: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  it("sends a signed-out browser through Account sign-in with only the exact launch URL", async () => {
    const authenticate = vi.fn(async () => {
      throw new ControlPlaneError("unauthorized", "Sign in is required");
    });
    const launchAuthorization = vi.fn();
    const server = Fastify();
    servers.push(server);
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: { authenticate } as never,
      broker: {
        inspectLaunch: vi.fn(async () => ({ status: "ready" })),
        launchAuthorization,
      } as never,
      store: {} as never,
    });

    const response = await server.inject({ method: "GET", url: launchPath });

    expect(response.statusCode).toBe(302);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    const signIn = new URL(response.headers.location ?? "", publicOrigin);
    expect(signIn.pathname).toBe("/sign-in");
    expect(signIn.searchParams.get("return_to")).toBe(launchPath);
    expect(launchAuthorization).not.toHaveBeenCalled();
  });

  it("launches the provider only after the browser has the matching Account session", async () => {
    const accountId = ControlPlaneAccountIdSchema.parse(
      "acct_00000000-0000-4000-8000-000000000001",
    );
    const launchAuthorization = vi.fn(async () => "https://provider.test/authorize");
    const server = brokerServer();
    servers.push(server);
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: {
        authenticate: vi.fn(async () => ({ accountId, kind: "session" as const })),
      } as never,
      broker: {
        inspectLaunch: vi.fn(async () => ({ status: "ready" })),
        launchAuthorization,
      } as never,
      store: {} as never,
    });

    const response = await server.inject({ method: "GET", url: launchPath });

    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe("https://provider.test/authorize");
    expect(response.headers["set-cookie"]).toEqual([
      expect.stringContaining(`__Host-opensteer.oauth.${attemptId}=${launchTicket}; Path=/;`),
    ]);
    expect(launchAuthorization).toHaveBeenCalledWith(accountId, attemptId, launchTicket);
  });

  it("launches an app-finish attempt without authenticating the browser", async () => {
    const authenticate = vi.fn();
    const launchAuthorization = vi.fn(async () => "https://provider.test/authorize");
    const server = brokerServer();
    servers.push(server);
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: { authenticate } as never,
      broker: {
        inspectLaunch: vi.fn(async () => ({ status: "ready", finish: "app" })),
        launchAuthorization,
      } as never,
      store: {} as never,
    });
    const response = await server.inject({ method: "GET", url: launchPath });
    expect(response.statusCode).toBe(303);
    expect(authenticate).not.toHaveBeenCalled();
    expect(launchAuthorization).toHaveBeenCalledWith(null, attemptId, launchTicket);
  });

  it.each(["expired", "used", "invalid"] as const)(
    "explains a %s link before authentication",
    async (status) => {
      const authenticate = vi.fn();
      const server = Fastify();
      servers.push(server);
      registerHostedOAuthBrokerRoutes(server, {
        authenticator: { authenticate } as never,
        broker: { inspectLaunch: vi.fn(async () => ({ status })) } as never,
        store: {} as never,
      });
      const response = await server.inject({ method: "GET", url: launchPath });
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain(status === "used" ? "already used" : "expired");
      expect(authenticate).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "limits account switches on mismatch (Google %s)",
    async (googleSignIn) => {
      const browserAccount = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
      const launchAuthorization = vi.fn(async () => {
        throw new HostedOAuthBrokerRefusal(attemptId, "account-mismatch");
      });
      const log = vi.fn();
      const server = Fastify({ disableRequestLogging: true });
      servers.push(server);
      server.addHook("onRequest", async (request) => {
        request.log.warn = log;
      });
      registerHostedOAuthBrokerRoutes(server, {
        googleSignIn,
        appReviewSignIn: true,
        authenticator: {
          authenticate: vi.fn(async () => ({ accountId: browserAccount, kind: "session" })),
        } as never,
        auth: {
          api: { getSession: vi.fn(async () => ({ user: { email: "browser@example.test" } })) },
        } as never,
        broker: {
          inspectLaunch: vi.fn(async () => ({ status: "ready" })),
          launchAuthorization,
        } as never,
        store: {} as never,
      });
      const response = await server.inject({ method: "GET", url: launchPath });
      expect(response.statusCode).toBe(403);
      expect(response.body).toContain("browser@example.test");
      expect(response.body).toContain("Switch to the account Opensteer uses");
      expect(response.body).not.toContain("Home");
      expect(response.headers["referrer-policy"]).toBe("same-origin");
      if (googleSignIn) {
        expect(response.body).toContain('action="/sign-in/google"');
        expect(response.body).not.toContain("/sign-in/app-review");
      } else {
        expect(response.body).not.toContain("/sign-in/google");
        expect(response.body).toContain('action="/sign-in/app-review"');
      }
      expect(response.body).toContain(`name="return_to" value="${launchPath}"`);
      expect(response.body).toContain('name="switch_account"');
      expect(response.body).not.toContain("loginHint");
      expect(log.mock.calls).toEqual([
        [{ attemptId, reason: "account-mismatch" }, "Hosted OAuth launch refused"],
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(launchTicket);
      expect(JSON.stringify(log.mock.calls)).not.toContain("browser@example.test");
    },
  );

  it("switches accounts through an exact-origin POST with a preserved ticket and Google chooser", async () => {
    const authHandler = vi.fn(async (request: Request) =>
      new URL(request.url).pathname.endsWith("/sign-out")
        ? new Response(null, {
            headers: {
              "set-cookie": "__Secure-__Host-opensteer.account=; Max-Age=0; Path=/; Secure",
            },
          })
        : Response.json(
            { url: "https://google.test/chooser" },
            { headers: { "set-cookie": "__Secure-better-auth.state=synthetic; Path=/; Secure" } },
          ),
    );
    const inspectLaunch = vi.fn<() => Promise<{ status: string }>>(async () => ({
      status: "ready",
    }));
    const signedInAs = `acct_${crypto.randomUUID()}`;
    const revokeAccountSession = vi.fn(async () => {
      // The session ends before Better Auth clears the cookie.
      expect(authHandler).not.toHaveBeenCalled();
      return true;
    });
    const server = await createControlPlaneServer({
      accountCookieStage: "only-new",
      auth: {
        $context: Promise.resolve({
          authCookies: { sessionToken: { name: "__Secure-__Host-opensteer.account" } },
        }),
        api: {
          getSession: async () => ({ session: { id: "session-old" }, user: { id: signedInAs } }),
        },
        handler: authHandler,
        options: { socialProviders: { google: {} } },
      } as never,
      authenticator: {} as never,
      connectLifecycle: {} as never,
      hostedOAuthBroker: { inspectLaunch } as never,
      portalOrigin: new URL("https://managed.opensteer.test"),
      publicOrigin,
      store: { revokeAccountSession } as never,
    });
    servers.push(server);
    const payload = new URLSearchParams({ return_to: launchPath, switch_account: "1" }).toString();
    const post = (origin: string) =>
      server.inject({
        method: "POST",
        url: "/sign-in/google",
        payload,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: "__Host-opensteer.account=old-session",
          origin,
        },
      });
    expect((await post("https://attacker.test")).statusCode).toBe(403);
    expect(authHandler).not.toHaveBeenCalled();
    const response = await post(publicOrigin.origin);
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("https://google.test/chooser");
    expect(response.headers["set-cookie"]).toEqual([
      "__Host-opensteer.account=; Max-Age=0; Path=/; Secure",
      "__Host-opensteer.state=synthetic; Path=/; Secure",
    ]);
    expect(revokeAccountSession).toHaveBeenCalledExactlyOnceWith(signedInAs, "session-old");
    const [signOut, signIn] = authHandler.mock.calls.map((call) => call[0]);
    expect(new URL(signOut!.url).pathname).toBe("/api/auth/sign-out");
    expect(signOut!.headers.get("cookie")).toBe("__Secure-__Host-opensteer.account=old-session");
    expect(signIn!.headers.has("cookie")).toBe(false);
    expect(await signIn!.json()).toEqual({
      provider: "google",
      callbackURL: `${publicOrigin.origin}${launchPath}`,
      additionalParams: { prompt: "select_account" },
    });
    expect(inspectLaunch).toHaveBeenCalledWith(attemptId, launchTicket);
    inspectLaunch.mockResolvedValueOnce({ status: "expired" });
    expect((await post(publicOrigin.origin)).statusCode).toBe(400);
    expect(authHandler).toHaveBeenCalledTimes(2);
  });

  it("returns to the exact broker launch after Account sign-in", async () => {
    const authHandler = vi.fn(async (_request: Request) =>
      Response.json({ url: "https://google.test/account-sign-in" }),
    );
    const server = await createControlPlaneServer({
      auth: {
        $context: Promise.resolve({
          authCookies: { sessionToken: { name: "__Secure-__Host-opensteer.account" } },
        }),
        handler: authHandler,
        options: { socialProviders: { google: {} } },
      } as never,
      authenticator: {} as never,
      connectLifecycle: {} as never,
      portalOrigin: new URL("https://managed.opensteer.test"),
      publicOrigin,
      store: {} as never,
    });
    servers.push(server);
    const signInPath = `/sign-in?return_to=${encodeURIComponent(launchPath)}`;

    const page = await server.inject({ method: "GET", url: signInPath });

    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('name="return_to"');
    expect(page.body).not.toContain('name="oauth_query"');
    expect(page.body).toContain("Sign in with the account you use in Opensteer.");
    expect(page.body).not.toContain("loginHint");

    const response = await server.inject({
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: publicOrigin.origin,
      },
      method: "POST",
      payload: new URLSearchParams({ return_to: launchPath }).toString(),
      url: "/sign-in/google",
    });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe("https://google.test/account-sign-in");
    const authRequest = authHandler.mock.calls.at(-1)?.[0];
    expect(authRequest).toBeInstanceOf(Request);
    expect(new URL((authRequest as Request).url).pathname).toBe("/api/auth/sign-in/social");
    expect(await (authRequest as Request).json()).toEqual({
      callbackURL: `${publicOrigin.origin}${launchPath}`,
      provider: "google",
    });
  });
});

describe("hosted OAuth provider callback", () => {
  const servers: ReturnType<typeof Fastify>[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  it("passes the complete extensible Google response to the broker", async () => {
    const completeAuthorization = vi.fn(async (_input: unknown) => ({
      attemptId,
      status: "sealed" as const,
    }));
    const server = Fastify();
    servers.push(server);
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: {} as never,
      broker: { completeAuthorization } as never,
      store: {} as never,
    });
    const query = new URLSearchParams({
      authuser: "0",
      code: "authorization-code",
      future_google_parameter: "future-value",
      iss: "https://accounts.google.com",
      prompt: "consent",
      scope: "openid email",
      state: "S".repeat(43),
    });

    const response = await server.inject({
      method: "GET",
      url: `/v1/oauth-broker/callback/google?${query.toString()}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("You’re signed in");
    expect(response.body).not.toContain("Connection ready");
    const parameters = (
      completeAuthorization.mock.calls[0]![0] as {
        parameters: URLSearchParams;
      }
    ).parameters;
    expect(Object.fromEntries(parameters)).toMatchObject({
      authuser: "0",
      code: "authorization-code",
      future_google_parameter: "future-value",
      iss: "https://accounts.google.com",
      scope: "openid email",
      state: "S".repeat(43),
    });
  });

  it.each(["held", "denied", "failed"] as const)(
    "offers desktop app return for %s without releasing a redirect",
    async (status) => {
      const appReturn = `com.opensteer.opensteer:/oauth/integration-callback?deployment_id=dep_test&attempt_id=ioa_test${status === "held" ? `&return=${"P".repeat(43)}` : ""}`;
      const server = Fastify();
      servers.push(server);
      const log = vi.fn();
      server.addHook("onRequest", async (request) => {
        request.log.warn = log;
      });
      registerHostedOAuthBrokerRoutes(server, {
        authenticator: {} as never,
        store: {} as never,
        broker: {
          completeAuthorization: vi.fn(async () => ({
            attemptId,
            status,
            returnKind: "open-app",
            returnUrl: appReturn,
          })),
        } as never,
      });
      const response = await server.inject({
        method: "GET",
        url: "/v1/oauth-broker/callback/google?code=secret-code",
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers.location).toBeUndefined();
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
      expect(response.headers["content-security-policy"]).not.toContain("sandbox");
      expect(response.headers["content-security-policy"]).not.toContain("navigate-to");
      expect(response.body).toContain('http-equiv="refresh"');
      expect(response.body).toMatch(
        /class="btn btn--primary[^"]*" href="[^"]+">Open desktop app</u,
      );
      expect(response.body).toContain(
        status === "held"
          ? "Finishing in Opensteer"
          : status === "denied"
            ? "Sign-in was declined"
            : "Sign-in didn’t finish",
      );
      if (status !== "held") expect(response.body).not.toContain("return=");
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-code");
      expect(JSON.stringify(log.mock.calls)).not.toContain("P".repeat(43));
    },
  );

  describe("loopback handoff page", () => {
    const proof = "P".repeat(43);
    const appReturn = `opensteer:/oauth/integration-callback?deployment_id=dep&attempt_id=ioa&return=${proof}`;
    const handoffResponse = async () => {
      const server = Fastify();
      servers.push(server);
      registerHostedOAuthBrokerRoutes(server, {
        authenticator: {} as never,
        store: {} as never,
        broker: {
          completeAuthorization: vi.fn(async () => ({
            attemptId,
            status: "held",
            returnKind: "open-app",
            returnUrl: appReturn,
            returnHandoff: {
              action: "http://127.0.0.1:48203/oauth/integration-callback",
              fields: { attempt_id: "ioa", deployment_id: "dep", return: proof },
            },
          })),
        } as never,
      });
      return server.inject({ method: "GET", url: "/v1/oauth-broker/callback/google?code=c" });
    };

    it("submits the proof by form and leaves it in no address but the app button", async () => {
      const response = await handoffResponse();
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
      expect(response.body).not.toContain('http-equiv="refresh"');
      expect(response.body).toContain(
        '<form id="app-return" method="post" action="http://127.0.0.1:48203/oauth/integration-callback">',
      );
      expect(response.body).toContain(`name="return" value="${proof}"`);
      const addresses = [...response.body.matchAll(/\b(?:href|src|action|content)="([^"]*)"/gu)]
        .map((match) => match[1]!)
        .filter((value) => value.includes(proof));
      expect(addresses.map((value) => value.replaceAll("&amp;", "&"))).toEqual([appReturn]);
    });

    it("runs only its own submit script, and only to that listener", async () => {
      const response = await handoffResponse();
      const policy = String(response.headers["content-security-policy"]);
      const nonce = /script-src 'nonce-([^']+)'/u.exec(policy)?.[1];
      expect(nonce).toBeTruthy();
      expect(policy).toContain("form-action http://127.0.0.1:48203");
      expect(response.body).toContain(`<script nonce="${nonce}">`);
      expect((await handoffResponse()).headers["content-security-policy"]).not.toBe(policy);
    });

    it("keeps the app button for a browser with scripts off", async () => {
      const response = await handoffResponse();
      const withoutScript = response.body.replace(/<script[\s\S]*?<\/script>/gu, "");
      expect(withoutScript).toContain(`href="${appReturn.replaceAll("&", "&amp;")}"`);
      expect(withoutScript).toContain("Open desktop app");
    });
  });

  it("redirects the native auth session to its app return with a 303", async () => {
    const server = Fastify();
    servers.push(server);
    const returnUrl = `com.opensteer.mobile:/oauth/integration-callback?return=${"P".repeat(43)}`;
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: {} as never,
      store: {} as never,
      broker: {
        completeAuthorization: vi.fn(async () => ({ attemptId, status: "held", returnUrl })),
      } as never,
    });
    const response = await server.inject({
      method: "GET",
      url: "/v1/oauth-broker/callback/google",
    });
    expect(response.statusCode).toBe(303);
    expect(response.headers.location).toBe(returnUrl);
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("logs only the callback refusal code and correlated attempt", async () => {
    const server = Fastify();
    servers.push(server);
    const log = vi.fn();
    server.addHook("onRequest", async (request) => {
      request.log.warn = log;
    });
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: {} as never,
      store: {} as never,
      broker: {
        completeAuthorization: vi.fn(async () => {
          throw new HostedOAuthBrokerRefusal(attemptId, "callback-claim-refused");
        }),
      } as never,
    });
    await server.inject({
      method: "GET",
      url: `/v1/oauth-broker/callback/google?code=secret-code&state=${"S".repeat(43)}`,
      headers: { cookie: "binding=secret-cookie" },
    });
    expect(log.mock.calls).toEqual([
      [
        { attemptId, reason: "callback-claim-refused" },
        "Hosted OAuth authorization callback was rejected",
      ],
    ]);
  });

  it("renders a safe failure page when the broker rejects the callback", async () => {
    const server = Fastify({ logger: false });
    servers.push(server);
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: {} as never,
      broker: {
        completeAuthorization: vi.fn(async () => {
          throw new Error("provider response contained a secret marker");
        }),
      } as never,
      store: {} as never,
    });

    const response = await server.inject({
      method: "GET",
      url: `/v1/oauth-broker/callback/google?code=secret-code&state=${"S".repeat(43)}`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("Sign-in didn’t finish");
    expect(response.body).not.toContain("secret-code");
    expect(response.body).not.toContain("secret marker");
  });
});

describe("hosted OAuth app return", () => {
  it("requires Host credentials and matching path/body, and logs no proof", async () => {
    const log = vi.fn();
    const authority = { deploymentId: "dep_synthetic" };
    const authenticateHostCredential = vi.fn(async () => authority);
    const returnAttempt = vi.fn(async () => ({ attemptId, status: "sealed" }));
    const server = Fastify({ disableRequestLogging: true });
    server.setErrorHandler((error, _request, reply) =>
      reply
        .code(error instanceof ControlPlaneError ? error.status : 400)
        .send({ error: "refused" }),
    );
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: {} as never,
      broker: { returnAttempt } as never,
      store: { authenticateHostCredential } as never,
    });
    try {
      server.addHook("onRequest", async (request) => {
        request.log.warn = log;
      });
      const proof = "P".repeat(43);
      const send = (bodyAttempt = attemptId) =>
        server.inject({
          method: "POST",
          url: `/v1/host/oauth-broker/attempts/${attemptId}/return`,
          headers: { authorization: "Bearer osc_synthetic" },
          payload: { attemptId: bodyAttempt, returnProof: proof },
        });
      expect((await send()).json()).toEqual({ attemptId, status: "sealed" });
      expect(returnAttempt).toHaveBeenCalledWith(authority, attemptId, proof);
      expect(authenticateHostCredential).toHaveBeenCalledWith("Bearer osc_synthetic");
      expect(
        (await send(HostedOAuthAttemptIdSchema.parse(`hoa_${crypto.randomUUID()}`))).statusCode,
      ).toBe(400);
      returnAttempt.mockRejectedValueOnce(
        new HostedOAuthBrokerRefusal(attemptId, "return-proof-mismatch"),
      );
      expect((await send()).statusCode).toBe(403);
      expect(log.mock.calls.at(-1)).toEqual([
        { attemptId, reason: "return-proof-mismatch" },
        "Hosted OAuth return refused",
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain(proof);
      expect(JSON.stringify(log.mock.calls)).not.toContain("osc_synthetic");
      authenticateHostCredential.mockRejectedValueOnce(
        new ControlPlaneError("unauthorized", "Host credential required"),
      );
      expect((await send()).statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });
});

describe("hostedOAuthLaunchReturnTo", () => {
  it("accepts only a same-origin one-time broker launch", () => {
    expect(hostedOAuthLaunchReturnTo(launchPath, publicOrigin)?.toString()).toBe(
      `${publicOrigin.origin}${launchPath}`,
    );
    expect(
      hostedOAuthLaunchReturnTo(`${publicOrigin.origin}${launchPath}`, publicOrigin)?.toString(),
    ).toBe(`${publicOrigin.origin}${launchPath}`);
  });

  it.each([
    `https://attacker.test/v1/oauth-broker/launch/hoa_00000000-0000-4000-8000-000000000001?ticket=${launchTicket}`,
    `/v1/oauth-broker/launch/not-an-attempt?ticket=${launchTicket}`,
    `/v1/oauth-broker/launch/${attemptId}`,
    `/v1/oauth-broker/launch/${attemptId}?ticket=${launchTicket}&ticket=${launchTicket}`,
    `/v1/oauth-broker/launch/${attemptId}?ticket=${launchTicket}&next=https://attacker.test`,
    `/v1/oauth-broker/launch/${attemptId}?ticket=${launchTicket}#fragment`,
    "/",
  ])("rejects an unsafe sign-in return: %s", (value) => {
    expect(() => hostedOAuthLaunchReturnTo(value, publicOrigin)).toThrow();
  });
});
