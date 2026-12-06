import { OAuthMethodConfigSchema } from "./provider-oauth-config.js";
import { describe, expect, it, vi } from "vitest";
import {
  assertSupportedOAuthEndpointUrl,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  oauthAuthorizationFailure,
  OAuth2Error,
  oauthAuthorizationResponseState,
  oauthFailureKind,
  oauthUserDeniedAuthorization,
  refreshAccessToken,
  shouldRefreshToken,
  validateOAuthAuthorizationResponse,
} from "./provider-oauth.js";
import {
  buildDeclarativeAuthorizationUrl,
  exchangeDeclarativeAuthorizationToken,
  missingRequiredScopes,
  refreshDeclarativeCredential,
  revokeDeclarativeCredential,
} from "./provider-oauth-flow.js";

const oauthConfig = OAuthMethodConfigSchema.parse({
  authorizationUrl: "https://identity.example/authorize",
  clientAuth: "none",
  tokenUrl: "https://identity.example/token",
  usesPkce: true,
  scopeSeparator: " ",
  extraAuthorizeParams: { audience: "api", prompt: "consent" },
  scopes: ["openid", "profile", "contacts.read"],
});

describe("Dropbox token revocation", () => {
  const revocationUrl = "https://api.dropboxapi.com/2/auth/token/revoke";
  const tokenUrl = "https://api.dropboxapi.com/oauth2/token";
  const config = OAuthMethodConfigSchema.parse({
    authorizationUrl: "https://www.dropbox.com/oauth2/authorize",
    tokenUrl,
    clientAuth: "body",
    usesPkce: false,
    scopes: ["files.metadata.read"],
    revocation: { method: "post-bearer", url: revocationUrl },
  });

  it("refreshes an expired credential and revokes the resulting grant by bearer header", async () => {
    const providerFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: { ".tag": "expired_access_token" } }, { status: 401 }),
      )
      .mockResolvedValueOnce(Response.json({ access_token: "renewed", token_type: "bearer" }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));

    await revokeDeclarativeCredential({
      accessToken: "expired",
      clientId: "dropbox-client",
      clientSecret: "dropbox-secret",
      config,
      fetch: providerFetch,
      refreshToken: "refresh",
    });

    expect(providerFetch.mock.calls.map(([url]) => url)).toEqual([
      revocationUrl,
      tokenUrl,
      revocationUrl,
    ]);
    const firstRequest = providerFetch.mock.calls[0]?.[1];
    const lastRequest = providerFetch.mock.calls[2]?.[1];
    expect(firstRequest).toMatchObject({
      method: "POST",
      redirect: "manual",
      headers: { authorization: "Bearer expired" },
    });
    expect(firstRequest?.body).toBeUndefined();
    expect(lastRequest?.headers).toEqual({ authorization: "Bearer renewed" });
    expect(lastRequest?.body).toBeUndefined();
  });

  it("treats already-revoked Dropbox access or refresh grants as revoked", async () => {
    const revokedAccessFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: { ".tag": "invalid_access_token" } }, { status: 401 }),
      );
    await expect(
      revokeDeclarativeCredential({
        accessToken: "already-revoked",
        clientId: "dropbox-client",
        clientSecret: "dropbox-secret",
        config,
        fetch: revokedAccessFetch,
        refreshToken: "refresh",
      }),
    ).resolves.toBeUndefined();
    expect(revokedAccessFetch).toHaveBeenCalledTimes(1);

    const revokedRefreshFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: { ".tag": "expired_access_token" } }, { status: 401 }),
      )
      .mockResolvedValueOnce(
        Response.json(
          { error: "invalid_grant", error_description: "refresh token is invalid or revoked" },
          { status: 400 },
        ),
      );
    await expect(
      revokeDeclarativeCredential({
        accessToken: "expired",
        clientId: "dropbox-client",
        clientSecret: "dropbox-secret",
        config,
        fetch: revokedRefreshFetch,
        refreshToken: "revoked-refresh",
      }),
    ).resolves.toBeUndefined();
    expect(revokedRefreshFetch.mock.calls.map(([url]) => url)).toEqual([revocationUrl, tokenUrl]);
  });

  it("keeps an unconfirmed revocation failed without refreshing or following a redirect", async () => {
    const providerFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.redirect("https://other.example/revoke", 307));

    await expect(
      revokeDeclarativeCredential({
        accessToken: "current",
        clientId: "dropbox-client",
        config,
        fetch: providerFetch,
        refreshToken: "refresh",
      }),
    ).rejects.toThrow("HTTP 307");
    expect(providerFetch).toHaveBeenCalledTimes(1);
  });
});

describe("OAuth primitives", () => {
  it("accepts provider callback extensions and validates the issuer", () => {
    const parameters = new URLSearchParams({
      authuser: "0",
      code: "authorization-code",
      future_google_parameter: "future-value",
      iss: "https://accounts.google.com",
      prompt: "consent",
      scope: "openid email",
      state: "S".repeat(43),
    });
    expect(oauthAuthorizationResponseState(parameters)).toBe("S".repeat(43));
    expect(
      validateOAuthAuthorizationResponse({
        clientId: "google-client",
        issuer: "https://accounts.google.com",
        parameters,
      }),
    ).toEqual({ code: "authorization-code", kind: "success", state: "S".repeat(43) });
  });

  it("returns a provider denial only after state and issuer validation", () => {
    expect(
      validateOAuthAuthorizationResponse({
        clientId: "client",
        issuer: "https://identity.example",
        parameters: new URLSearchParams({
          error: "access_denied",
          error_description: "The user declined",
          iss: "https://identity.example",
          state: "S".repeat(43),
        }),
      }),
    ).toEqual({
      error: "access_denied",
      errorDescription: "The user declined",
      kind: "error",
      state: "S".repeat(43),
    });
  });

  it.each([
    new URLSearchParams({ code: "code", state: "not-a-state" }),
    new URLSearchParams(`code=one&code=two&state=${"S".repeat(43)}`),
    new URLSearchParams(`code=code&state=${"S".repeat(43)}&state=${"T".repeat(43)}`),
    new URLSearchParams({
      code: "code",
      iss: "https://attacker.example",
      state: "S".repeat(43),
    }),
    new URLSearchParams(
      `code=code&iss=https://identity.example&iss=https://attacker.example&state=${"S".repeat(43)}`,
    ),
    new URLSearchParams({ code: "code", error: "access_denied", state: "S".repeat(43) }),
  ])("rejects an ambiguous or unbound authorization response", (parameters) => {
    expect(() =>
      validateOAuthAuthorizationResponse({
        clientId: "client",
        issuer: "https://identity.example",
        parameters,
      }),
    ).toThrow();
  });

  it("accepts an opaque relay state only when it matches the exact pinned state", () => {
    const state = "plugin:" + "S".repeat(43);
    const input = {
      clientId: "client",
      issuer: "https://identity.example",
      expectedState: state,
      parameters: new URLSearchParams({ code: "code", state }),
    };
    expect(validateOAuthAuthorizationResponse(input)).toEqual({
      code: "code",
      kind: "success",
      state,
    });
    expect(() =>
      validateOAuthAuthorizationResponse({ ...input, expectedState: "plugin:" + "T".repeat(43) }),
    ).toThrow();
    const repeated = new URLSearchParams(input.parameters);
    repeated.append("state", state);
    expect(() => validateOAuthAuthorizationResponse({ ...input, parameters: repeated })).toThrow();
    expect(() =>
      validateOAuthAuthorizationResponse({
        ...input,
        expectedState: "",
        parameters: new URLSearchParams({ code: "code", state: "" }),
      }),
    ).toThrow();
  });

  it("skips issuer equality when no issuer is configured but still rejects a duplicate iss", () => {
    expect(
      validateOAuthAuthorizationResponse({
        clientId: "client",
        issuer: null,
        parameters: new URLSearchParams({
          code: "authorization-code",
          iss: "https://login.microsoftonline.com/tenant-id/v2.0",
          state: "S".repeat(43),
        }),
      }),
    ).toEqual({ code: "authorization-code", kind: "success", state: "S".repeat(43) });
    expect(() =>
      validateOAuthAuthorizationResponse({
        clientId: "client",
        issuer: null,
        parameters: new URLSearchParams(
          `code=code&iss=https://one.example&iss=https://two.example&state=${"S".repeat(43)}`,
        ),
      }),
    ).toThrow();
  });

  it.each([
    ["access_denied", true],
    ["consent_required", true],
    ["server_error", false],
    ["temporarily_unavailable", false],
    ["invalid_scope", false],
    ["invalid_client", false],
  ])("classifies %s as a user denial: %s", (error, denied) => {
    expect(oauthUserDeniedAuthorization(error)).toBe(denied);
  });

  it("builds an authorization URL with scopes, PKCE, resource, and extras", () => {
    const url = new URL(
      buildAuthorizationUrl({
        authorizationUrl: "https://identity.example/authorize?existing=yes",
        clientId: "client",
        redirectUrl: "https://app.example/callback",
        scopes: ["one", "two"],
        state: "state",
        codeChallenge: "challenge",
        resource: "https://api.example/mcp",
        extraParams: { prompt: "consent" },
      }),
    );
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "client",
      redirect_uri: "https://app.example/callback",
      response_type: "code",
      scope: "one two",
      state: "state",
      code_challenge: "challenge",
      code_challenge_method: "S256",
      resource: "https://api.example/mcp",
      prompt: "consent",
      existing: "yes",
    });
  });

  it("rejects unsafe endpoint schemes while allowing loopback HTTP", () => {
    expect(() => assertSupportedOAuthEndpointUrl("http://identity.example/token")).toThrow(
      "https: or loopback",
    );
    expect(() => assertSupportedOAuthEndpointUrl("file:///tmp/token")).toThrow();
    expect(assertSupportedOAuthEndpointUrl("http://127.0.0.1:4312/token")).toBe(
      "http://127.0.0.1:4312/token",
    );
  });

  it("uses a 60-second refresh skew and leaves unknown expiry reactive", () => {
    expect(shouldRefreshToken({ expiresAt: 160_000, now: 100_000 })).toBe(true);
    expect(shouldRefreshToken({ expiresAt: 160_001, now: 100_000 })).toBe(false);
    expect(shouldRefreshToken({ expiresAt: null, now: 100_000 })).toBe(false);
  });

  it("classifies token errors by the recovery each one demands", () => {
    expect(oauthFailureKind("invalid_grant")).toBe("grant-rejected");
    expect(oauthFailureKind("bad_refresh_token")).toBe("grant-rejected");
    expect(oauthFailureKind("invalid_client")).toBe("client-rejected");
    expect(oauthFailureKind("incorrect_client_credentials")).toBe("client-rejected");
    expect(oauthFailureKind("unauthorized_client")).toBe("client-rejected");
    expect(oauthFailureKind("invalid_scope")).toBe("unknown");
    expect(oauthFailureKind("temporarily_unavailable")).toBe("unknown");
    expect(oauthFailureKind(undefined)).toBe("unknown");
  });

  it("carries the provider error code out of a rejected refresh", async () => {
    const fetch_ = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        }),
    );
    const rejected = await refreshAccessToken({
      clientId: "client",
      clientSecret: "secret",
      fetch: fetch_ as typeof fetch,
      refreshToken: "revoked",
      tokenUrl: "https://identity.example/token",
    }).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(OAuth2Error);
    expect((rejected as OAuth2Error).error).toBe("invalid_grant");
    expect(oauthFailureKind((rejected as OAuth2Error).error)).toBe("grant-rejected");
  });

  it("classifies bounded provider errors separately from invalid responses", async () => {
    const rejected = await refreshAccessToken({
      clientId: "client",
      fetch: (async () =>
        Response.json(
          { error: "invalid_grant" },
          { status: 400, headers: { "cache-control": "no-store" } },
        )) as typeof fetch,
      refreshToken: "revoked",
      tokenUrl: "https://identity.example/token",
    }).catch((error: unknown) => error);
    expect(oauthAuthorizationFailure(rejected)).toEqual({
      failureCode: "grant-rejected",
      providerError: "invalid_grant",
    });
    expect(
      oauthAuthorizationFailure(
        new OAuth2Error("malformed response", { failureKind: "invalid-response" }),
      ),
    ).toEqual({ failureCode: "invalid-provider-response", providerError: null });
  });

  it("does not expose provider descriptions and rejects bound tokens used with Bearer placements", async () => {
    const providerFailure = await exchangeAuthorizationCode({
      clientId: "client",
      code: "code",
      fetch: (async () =>
        Response.json(
          { error: "invalid_grant", error_description: "secret provider diagnostic" },
          { status: 400, headers: { "cache-control": "no-store" } },
        )) as typeof fetch,
      redirectUrl: "https://app.example/callback",
      tokenUrl: "https://identity.example/token",
    }).catch((error: unknown) => error);
    expect(providerFailure).toBeInstanceOf(OAuth2Error);
    expect((providerFailure as Error).message).not.toContain("secret provider diagnostic");

    const boundToken = await exchangeAuthorizationCode({
      clientId: "client",
      code: "code",
      fetch: (async () =>
        Response.json(
          { access_token: "bound", token_type: "DPoP" },
          { headers: { "cache-control": "no-store" } },
        )) as typeof fetch,
      redirectUrl: "https://app.example/callback",
      tokenUrl: "https://identity.example/token",
    }).catch((error: unknown) => error);
    expect(oauthAuthorizationFailure(boundToken)).toEqual({
      failureCode: "invalid-provider-response",
      providerError: null,
    });
  });

  it("classifies standard token endpoint 5xx responses as transport failures", async () => {
    for (const response of [
      new Response("upstream trace", { status: 503 }),
      Response.json(
        { error: "temporarily_unavailable", error_description: "internal provider detail" },
        { status: 502 },
      ),
    ]) {
      const rejected = await exchangeAuthorizationCode({
        clientId: "client",
        code: "code",
        fetch: (async () => response.clone()) as typeof fetch,
        redirectUrl: "https://app.example/callback",
        tokenUrl: "https://identity.example/token",
      }).catch((error: unknown) => error);
      expect(oauthAuthorizationFailure(rejected)).toEqual({
        failureCode: "provider-exchange-failed",
        providerError: null,
      });
      expect((rejected as Error).message).not.toContain("provider detail");
      expect("cause" in (rejected as object)).toBe(false);
    }
  });

  it.each([
    {
      name: "Google",
      response: {
        access_token: "google-access",
        expires_in: 3_600,
        refresh_token: "google-refresh",
        scope: "openid email profile",
        token_type: "Bearer",
      },
    },
    {
      name: "GitHub",
      response: { access_token: "github-access", scope: "", token_type: "bearer" },
    },
    {
      name: "Discord",
      response: {
        access_token: "discord-access",
        expires_in: 604_800,
        refresh_token: "discord-refresh",
        scope: "identify email guilds",
        token_type: "Bearer",
      },
    },
    {
      name: "Microsoft",
      response: {
        access_token: "microsoft-access",
        expires_in: 3_599,
        refresh_token: "microsoft-refresh",
        scope: "openid profile email User.Read",
        token_type: "Bearer",
      },
    },
  ])("accepts a representative $name token response", async ({ response }) => {
    await expect(
      exchangeAuthorizationCode({
        clientId: "client",
        code: "code",
        fetch: (async () =>
          Response.json(response, { headers: { "cache-control": "no-store" } })) as typeof fetch,
        redirectUrl: "https://app.example/callback",
        tokenUrl: "https://identity.example/token",
      }),
    ).resolves.toMatchObject({ access_token: response.access_token, token_type: "bearer" });
  });

  it("accepts Slack's bot token response without identity fields", async () => {
    const slackConfig = OAuthMethodConfigSchema.parse({
      authorizationUrl: "https://slack.com/oauth/v2/authorize",
      clientAuth: "body",
      scopeSeparator: ",",
      scopes: ["chat:write"],
      tokenResponseProfile: "slack-bot",
      tokenUrl: "https://slack.com/api/oauth.v2.access",
      usesPkce: false,
    });
    const result = await exchangeDeclarativeAuthorizationToken({
      clientId: "client",
      clientSecret: "secret",
      code: "code",
      config: slackConfig,
      fetch: (async () =>
        Response.json(
          {
            access_token: "xoxb-access",
            ok: true,
            scope: "chat:write",
            token_type: "bot",
          },
          { headers: { "cache-control": "no-store" } },
        )) as typeof fetch,
      redirectUrl: "https://app.example/callback",
    });
    expect(result).toMatchObject({
      access_token: "xoxb-access",
      token_type: "bearer",
    });
  });

  it("explicitly ignores incidental ID tokens during token exchange and renewal", async () => {
    const config = OAuthMethodConfigSchema.parse({
      ...oauthConfig,
      idTokenValidation: "ignore",
    });
    const tokenFetch = vi.fn(async () =>
      Response.json(
        {
          access_token: "microsoft-access",
          id_token: "tenant-specific.jwt.is-not-identity",
          token_type: "Bearer",
        },
        { headers: { "cache-control": "no-store" } },
      ),
    );
    const exchanged = await exchangeDeclarativeAuthorizationToken({
      clientId: "client",
      clientSecret: "secret",
      code: "code",
      config,
      fetch: tokenFetch as typeof fetch,
      redirectUrl: "https://app.example/callback",
    });
    expect(exchanged).toMatchObject({
      access_token: "microsoft-access",
      token_type: "bearer",
    });
    expect(exchanged).not.toHaveProperty("id_token");

    await expect(
      refreshDeclarativeCredential({
        clientId: "client",
        clientSecret: "secret",
        config,
        fetch: tokenFetch as typeof fetch,
        grantedScopes: config.scopes,
        refreshToken: "refresh",
      }),
    ).resolves.toMatchObject({ accessToken: "microsoft-access" });
  });

  it("turns Slack's HTTP-200 error envelope into a bounded provider error", async () => {
    const rejected = await exchangeAuthorizationCode({
      clientId: "client",
      code: "code",
      fetch: (async () =>
        Response.json(
          { error: "invalid_code", ok: false },
          { headers: { "cache-control": "no-store" } },
        )) as typeof fetch,
      redirectUrl: "https://app.example/callback",
      tokenResponseProfile: "slack-bot",
      tokenUrl: "https://slack.com/api/oauth.v2.access",
    }).catch((error: unknown) => error);
    expect(oauthAuthorizationFailure(rejected)).toEqual({
      failureCode: "provider-exchange-failed",
      providerError: "invalid_code",
    });
  });

  it("distinguishes Slack transport failures from malformed success responses", async () => {
    const attempt = async (response: Response) =>
      exchangeAuthorizationCode({
        clientId: "client",
        code: "code",
        fetch: (async () => response) as typeof fetch,
        redirectUrl: "https://app.example/callback",
        tokenResponseProfile: "slack-bot",
        tokenUrl: "https://slack.com/api/oauth.v2.access",
      }).catch((error: unknown) => error);

    const outage = await attempt(new Response("upstream trace", { status: 503 }));
    expect(oauthAuthorizationFailure(outage)).toEqual({
      failureCode: "provider-exchange-failed",
      providerError: null,
    });
    expect((outage as Error).message).not.toContain("upstream trace");

    const malformed = await attempt(new Response("not json", { status: 200 }));
    expect(oauthAuthorizationFailure(malformed)).toEqual({
      failureCode: "invalid-provider-response",
      providerError: null,
    });
  });

  it.each(["bad_verification_code", "bad_refresh_token"])(
    "preserves GitHub's bounded HTTP-200 %s error",
    async (error) => {
      const rejected = await exchangeAuthorizationCode({
        clientId: "client",
        code: "code",
        fetch: (async () =>
          Response.json(
            { error, error_description: "raw provider detail" },
            { headers: { "cache-control": "no-store" } },
          )) as typeof fetch,
        redirectUrl: "https://app.example/callback",
        tokenUrl: "https://github.com/login/oauth/access_token",
      }).catch((cause: unknown) => cause);
      expect(oauthAuthorizationFailure(rejected)).toEqual({
        failureCode: "grant-rejected",
        providerError: error,
      });
      expect((rejected as Error).message).not.toContain("raw provider detail");
      expect("cause" in (rejected as object)).toBe(false);
    },
  );

  it("classifies one proper Basic invalid_client challenge without retaining it", async () => {
    const rejected = await exchangeAuthorizationCode({
      clientId: "client",
      clientSecret: "wrong",
      code: "code",
      fetch: (async () =>
        new Response(null, {
          status: 401,
          headers: { "www-authenticate": 'Basic realm="oauth", error="invalid_client"' },
        })) as typeof fetch,
      redirectUrl: "https://app.example/callback",
      tokenUrl: "https://identity.example/token",
    }).catch((error: unknown) => error);
    expect(oauthAuthorizationFailure(rejected)).toEqual({
      failureCode: "client-rejected",
      providerError: "invalid_client",
    });
    expect("cause" in (rejected as object)).toBe(false);
  });

  it.each([
    {
      name: "Google",
      profile: undefined,
      response: { access_token: "google-next", expires_in: 3_600, token_type: "Bearer" },
    },
    {
      name: "GitHub",
      profile: undefined,
      response: {
        access_token: "github-next",
        expires_in: 28_800,
        refresh_token: "github-refresh-next",
        token_type: "bearer",
      },
    },
    {
      name: "Discord",
      profile: undefined,
      response: {
        access_token: "discord-next",
        expires_in: 604_800,
        refresh_token: "discord-refresh-next",
        scope: "identify email guilds",
        token_type: "Bearer",
      },
    },
    {
      name: "Microsoft",
      profile: undefined,
      response: {
        access_token: "microsoft-next",
        expires_in: 3_599,
        refresh_token: "microsoft-refresh-next",
        scope: "openid profile email User.Read",
        token_type: "Bearer",
      },
    },
    {
      name: "Slack",
      profile: "slack-bot" as const,
      response: {
        access_token: "xoxe.xoxb-next",
        expires_in: 43_200,
        ok: true,
        refresh_token: "xoxe-refresh-next",
        scope: "chat:write",
        token_type: "bot",
      },
    },
  ])("accepts a representative $name refresh response", async ({ profile, response }) => {
    await expect(
      refreshAccessToken({
        clientId: "client",
        fetch: (async () =>
          Response.json(response, { headers: { "cache-control": "no-store" } })) as typeof fetch,
        refreshToken: "refresh",
        ...(profile ? { tokenResponseProfile: profile } : {}),
        tokenUrl: "https://identity.example/token",
      }),
    ).resolves.toMatchObject({ access_token: response.access_token, token_type: "bearer" });
  });

  it("validates an ID token against an explicit issuer when it differs from the token origin", async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1_000);
    const idToken = `${encode({ alg: "RS256" })}.${encode({
      aud: "client",
      exp: now + 3_600,
      iat: now,
      iss: "https://accounts.google.com",
      sub: "google-user",
    })}.c2ln`;
    const fetch_ = vi.fn(async () =>
      Response.json(
        { access_token: "access", id_token: idToken, token_type: "Bearer" },
        { headers: { "cache-control": "no-store" } },
      ),
    );

    await expect(
      exchangeAuthorizationCode({
        clientId: "client",
        code: "code",
        fetch: fetch_ as typeof fetch,
        issuer: "https://accounts.google.com",
        redirectUrl: "https://app.example/callback",
        tokenUrl: "https://oauth2.googleapis.com/token",
      }),
    ).resolves.toMatchObject({ access_token: "access", id_token: idToken });
    const wrongIssuer = await exchangeAuthorizationCode({
      clientId: "client",
      code: "code",
      fetch: fetch_ as typeof fetch,
      redirectUrl: "https://app.example/callback",
      tokenUrl: "https://oauth2.googleapis.com/token",
    }).catch((error: unknown) => error);
    expect(oauthAuthorizationFailure(wrongIssuer)).toEqual({
      failureCode: "invalid-provider-response",
      providerError: null,
    });
  });
});

describe("declarative OAuth flow", () => {
  it("uses the fixed scope set and builds PKCE authorization", async () => {
    const result = await buildDeclarativeAuthorizationUrl({
      config: oauthConfig,
      clientId: "client",
      redirectUrl: "https://app.example/callback",
      state: "state",
    });
    expect(result.codeVerifier).toBeTruthy();
    expect(new URL(result.authorizationUrl).searchParams.get("audience")).toBe("api");
  });
});

describe("OIDC access-token scope validation", () => {
  it("does not require offline_access to be echoed and still rejects missing data permissions", () => {
    const config = {
      ...oauthConfig,
      scopes: ["openid", "offline_access", "Mail.ReadWrite", "Mail.Send"],
      scopeAliases: { "Mail.ReadWrite": ["https://graph.microsoft.com/Mail.ReadWrite"] },
    };
    expect(
      missingRequiredScopes({
        config,
        requiredScopes: config.scopes,
        grantedScopes: ["openid", "https://graph.microsoft.com/Mail.ReadWrite", "Mail.Send"],
      }),
    ).toEqual([]);
    expect(
      missingRequiredScopes({
        config,
        requiredScopes: config.scopes,
        grantedScopes: ["openid", "https://graph.microsoft.com/Mail.ReadWrite"],
      }),
    ).toEqual(["Mail.Send"]);
  });
  it("does not exempt a same-named scope outside an OIDC method", () => {
    const config = { ...oauthConfig, scopes: ["offline_access", "data.read"] };
    expect(
      missingRequiredScopes({
        config,
        requiredScopes: config.scopes,
        grantedScopes: ["data.read"],
      }),
    ).toEqual(["offline_access"]);
  });
});
