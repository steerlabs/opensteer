import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { OAuthBrokerPublicMetadataSchema } from "@opensteer/control-plane-protocol";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { providerScenario } from "./hosted-oauth-broker-provider.test-support.js";
import { registerHostedOAuthBrokerRoutes } from "./hosted-oauth-broker-routes.js";
import {
  googleCalendarMcpProvider,
  HostedOAuthProviderRegistrySchema,
  type HostedOAuthProviderApplication,
} from "./hosted-oauth-provider-registry.js";

const calendarScope = "https://www.googleapis.com/auth/calendar.events";
const legacyScope = "https://www.googleapis.com/auth/calendar";
const calendarHost = "calendarmcp.googleapis.com";
const tokenUrl = "https://oauth2.googleapis.com/token";
const revocationUrl = "https://oauth2.googleapis.com/revoke";

function template(name: string) {
  return JSON.parse(
    readFileSync(new URL(`../../../../deploy/account/${name}`, import.meta.url), "utf8"),
  );
}

function application(entry: Omit<HostedOAuthProviderApplication, "clientId" | "clientSecret">) {
  return {
    ...entry,
    clientId: `${entry.provider}-client`,
    clientSecret: `${entry.provider}-secret`,
  };
}

const calendar = application(template("oauth-google-calendar-mcp.json"));
const drive = application(template("oauth-google-drive-mcp.json"));
const gmail = application(template("oauth-google-gmail-mcp.json"));
const legacy = application(
  template("oauth-providers.json").find(
    (entry: { provider: string }) => entry.provider === "google",
  ),
);
const applications = [legacy, calendar, drive, gmail];
const rolloutTemplate = template("oauth-google-rollout.json") as {
  oauth: HostedOAuthProviderApplication["oauth"];
  groups: Record<
    string,
    Omit<HostedOAuthProviderApplication, "oauth" | "clientId" | "clientSecret">[]
  >;
};
const rollout = Object.entries(rolloutTemplate.groups).flatMap(([tier, providers]) =>
  providers.map((entry) => ({
    ...entry,
    oauth: rolloutTemplate.oauth,
    clientId: `${tier}-client`,
    clientSecret: `${tier}-secret`,
  })),
);

const newProviders = [
  {
    provider: "google-drive-mcp",
    app: drive,
    host: "drivemcp.googleapis.com",
    scope: "https://www.googleapis.com/auth/drive.file",
  },
  {
    provider: "google-gmail-mcp",
    app: gmail,
    host: "gmailmcp.googleapis.com",
    scope: "https://www.googleapis.com/auth/gmail.send",
  },
];

describe("hosted Google Workspace MCP metadata", () => {
  it("advertises overlapping profiles only to Hosts that can select them explicitly", async () => {
    const scenario = providerScenario(
      legacy,
      vi.fn(),
      [legacyScope],
      [calendar, drive, gmail, ...rollout],
    );
    const server = Fastify();
    registerHostedOAuthBrokerRoutes(server, {
      authenticator: {} as never,
      broker: scenario.broker,
      store: {} as never,
    });
    try {
      const v4 = await server.inject("/v1/oauth-broker/metadata?version=4");
      const v5 = await server.inject("/v1/oauth-broker/metadata?version=5");
      expect(v4.statusCode).toBe(200);
      expect(v5.statusCode).toBe(200);
      expect(Object.keys(v4.json().pluginProviders)).toEqual(
        applications.map(({ provider }) => provider),
      );
      const providers = OAuthBrokerPublicMetadataSchema.parse(v5.json()).pluginProviders;
      expect(Object.keys(providers)).toHaveLength(applications.length + rollout.length);
      for (const entry of rollout) {
        expect(providers[entry.provider]).toMatchObject({
          placement: entry.placement,
          allowedScopes: entry.allowedScopes,
          requiresExplicitSelection: true,
        });
        expect(v5.body).not.toContain(entry.clientSecret);
      }
      expect(v4.json()).not.toHaveProperty("drivePicker");
      expect(v5.json()).toHaveProperty("drivePicker", 1);
    } finally {
      await server.close();
    }
  });

  it("isolates each credential tier and accepts a shared Track 2 MCP client", () => {
    const docs = rollout.find(({ provider }) => provider === "google-docs-mcp")!;
    const rest = rollout.find(({ provider }) => provider === "google-bigquery-rest")!;
    const restricted = rollout.find(
      ({ provider }) => provider === "google-drive-restricted-read-mcp",
    )!;
    const shared = { clientId: docs.clientId, clientSecret: docs.clientSecret };
    expect(
      HostedOAuthProviderRegistrySchema.safeParse([
        calendar,
        legacy,
        { ...drive, ...shared },
        { ...gmail, ...shared },
        ...rollout,
      ]).success,
    ).toBe(true);
    for (const [left, right] of [
      [docs, rest],
      [docs, restricted],
      [rest, restricted],
      [docs, legacy],
      [rest, calendar],
      [restricted, calendar],
    ] as const) {
      for (const field of ["clientId", "clientSecret"] as const)
        expect(
          HostedOAuthProviderRegistrySchema.safeParse([left, { ...right, [field]: left[field] }])
            .success,
        ).toBe(false);
    }
  });

  it.each([false, true])(
    "publishes configured providers through v4 (MCP enabled: %s)",
    async (enabled) => {
      const scenario = providerScenario(
        legacy,
        vi.fn<typeof globalThis.fetch>(),
        [legacyScope],
        enabled ? [calendar, drive, gmail] : [],
      );
      const server = Fastify();
      registerHostedOAuthBrokerRoutes(server, {
        authenticator: {} as never,
        broker: scenario.broker,
        store: {} as never,
      });
      try {
        const response = await server.inject("/v1/oauth-broker/metadata?version=4");
        expect(response.statusCode).toBe(200);
        const metadata = OAuthBrokerPublicMetadataSchema.parse(response.json());
        expect(metadata.pluginProviders.google?.placement?.hosts).toContain("www.googleapis.com");
        const workspaceProviders = [
          {
            provider: googleCalendarMcpProvider,
            scope: calendarScope,
            host: calendarHost,
            app: calendar,
          },
          ...newProviders,
        ];
        for (const { provider, scope, host, app } of workspaceProviders) {
          expect(metadata.pluginProviders.google?.placement?.hosts).not.toContain(host);
          if (enabled) {
            expect(metadata.pluginProviders[provider]).toMatchObject({
              allowedScopes: [scope],
              placement: { hosts: [host] },
            });
            expect(response.body).not.toContain(app.clientSecret);
            expect(response.body).not.toContain(app.clientId);
          } else {
            expect(metadata.pluginProviders[provider]).toBeUndefined();
          }
        }
      } finally {
        await server.close();
      }
    },
  );
});

// Google revokes every grant the person gave the project, so revoking for one removed account would
// also disconnect their other connectors and Homes.
describe.each([...applications, ...rollout])("hosted $provider revocation", (app) => {
  it("is never sent to Google", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const scenario = providerScenario(app, fetch, [app.allowedScopes[0]!]);
    await expect(
      scenario.broker.revoke(scenario.authority, scenario.revocationRequest()),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

// Homes bind each saved sign-in to its provider's published settings. Changing any of them, even
// adding a scope, disconnects every linked account until the person signs in again.
const publishedSettings: Readonly<Record<string, string>> = {
  discord: "88429583c931fbb64bc31a557d191f753bd87afd5b0e7ef31f206069f9553f01",
  "dropbox-files": "a551932725d0b4b3101cb612cdcc95503c4966a55cd9ffd3ad35065bd83f2e1b",
  github: "98f2e56ab8a98625b189376df62beef14d9df74aed436440677ecae0f1569448",
  google: "fcc3c4a6f667a0b1bcb15c3ce8d3f7eb3f656f27886da281648a61ff654f94bb",
  "google-analytics-rest": "cc5cdf343e1dfcb4a4dd57a683d008b3063e675857f2946e4b74a8ac64c54fb5",
  "google-bigquery-rest": "9497b418ccbf441341017a8da6f257e751489935ff1e379dce5eef124e526f95",
  "google-calendar-mcp": "3c5a8a25015e8c4149f80faac79c2c1003fa18a2c80eb4a99cb224f17cc04f20",
  "google-chat-restricted-mcp": "e01b98c22ff48b48a17a514007b36eb24503fb1079d0ab2e069c7125dbb0fb87",
  "google-docs-mcp": "7fbad71700aeedc434a06e0e8ea56f2d3ebaddcd2dd1179dae118adfb1aa0a38",
  "google-drive-mcp": "2c210b13e5cb0b127694aed11a1e48dca5494ed87a0e88ac1d043f81b0d3e9c4",
  "google-drive-restricted-read-mcp":
    "b66cca1ec4bbc78099ca3c77b9328eb2003230a1728c66bda74672bab6595a25",
  "google-drive-restricted-write-mcp":
    "555dced48e44edbbc3089a723f6470f666660cdeee41821f7ee45ea4d4684e06",
  "google-gmail-mcp": "bd241bcc2d6c2ded0b4652ac73139e70b1b8f4ce45f7d60a8f2dd0a94fdc7520",
  "google-gmail-restricted-mcp": "dc91109c2549973db492c1a6b30c24531d562ebeb44f86f39c0761a7c20fc327",
  "google-people-mcp": "fd945cfcf8ae0f25a3cb06d6beccecb28f93fd2745b19b51a65067e7330bedad",
  "google-photos-picker": "9a575d7206bd2a749b1eb0c0a1e281ab90cc9ad840630e1bb3f4d03a2f2d544c",
  "google-search-console-rest": "2bd8cb263143ca99eaec9c2626e67ced868210826941f5cd4be833510cd03c3e",
  "google-sheets-mcp": "4fb6c5038fcfddcbfbd6af4291d5e11556d10cea78accd2055399bb94f15d246",
  "google-slides-mcp": "aa45a568b69022f7b8f085ffb700a8a222adc694ecf9d9e73a05d23512fdab48",
  "google-tasks-mcp": "33b13350ada0827244ca3368d25bf606cd8f7f5f967f9c0d1dc6623c3fe1155b",
  microsoft: "7c4e58149eacd71c1c485790b957bb6e11549afad4ae848aa216518ce88bd2ad",
  slack: "090ebddddd0d652c84aadfe8faf7139f06d723c60ec5b786d73ea455add3e6c5",
  "zoom-meetings": "2871da6781ca350fa2ff2ebcfa95b0b8116f896129ee23a6c79406f519e19d30",
};
const published = [
  ...(template("oauth-providers.json") as Parameters<typeof application>[0][]).map((entry) => ({
    ...application(entry),
    ...(entry.provider === "github"
      ? { installationUrl: "https://github.com/apps/opensteer/installations/new" }
      : {}),
  })),
  calendar,
  drive,
  gmail,
  ...rollout,
];

describe.each(published)("published $provider settings", (app) => {
  it("stay exactly as existing sign-ins were bound to", () => {
    const scenario = providerScenario(app, vi.fn(), app.allowedScopes.slice(0, 1));
    const settings = scenario.broker.metadata().pluginProviders[app.provider];
    const expected = publishedSettings[app.provider];
    expect(
      expected,
      `Pin published settings for ${app.provider} in publishedSettings once added; changing them later signs out every linked account.`,
    ).toBeDefined();
    expect(
      createHash("sha256").update(JSON.stringify(settings)).digest("hex"),
      `Published metadata for ${app.provider} changed. Homes hash this payload into clientDigest; changing it signs out every linked account on refresh. Add a new provider entry instead of mutating a live one, or update this digest only when intentionally forcing reconnects.`,
    ).toBe(expected);
  });
});

describe("hosted BigQuery REST OAuth", () => {
  const app = rollout.find(({ provider }) => provider === "google-bigquery-rest")!;

  it("authorizes read-only access", async () => {
    const requestedScope = "https://www.googleapis.com/auth/bigquery.readonly";
    const scenario = providerScenario(app, vi.fn(), [requestedScope]);
    const { url } = await scenario.begin();
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: "OPENSTEER_GOOGLE_APPS_REST-client",
      scope: requestedScope,
      include_granted_scopes: "false",
    });
  });

  it("rejects the full BigQuery scope", async () => {
    const scenario = providerScenario(app, vi.fn(), ["https://www.googleapis.com/auth/bigquery"]);
    await expect(scenario.begin()).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("hosted Drive Picker OAuth", () => {
  const scope = drive.allowedScopes[0]!;
  const setup = (allowMultiple = false) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ access_token: "test-picker-token", token_type: "Bearer", scope }),
    );
    const scenario = providerScenario(drive, fetch, [scope]);
    scenario.request.drivePicker = {
      trigger_onepick: "true",
      ...(allowMultiple ? { allow_multiple: "true" } : {}),
    };
    return { ...scenario, fetch };
  };

  it("seals the selected IDs alongside tokens for the authorized Host", async () => {
    const scenario = setup(true);
    const started = await scenario.begin();
    expect(Object.fromEntries(started.url.searchParams)).toMatchObject({
      scope,
      prompt: "consent",
      trigger_onepick: "true",
      allow_multiple: "true",
    });
    const callback = await started.complete({ picked_file_ids: "private_id-1,private_id-2" });
    expect(callback).toMatchObject({ status: "sealed" });
    expect(JSON.stringify(callback)).not.toContain("private_id");
    expect(scenario.authorizationBundle()).toMatchObject({
      pickedFileIds: ["private_id-1", "private_id-2"],
      grantedScopes: [scope],
    });
  });

  it.each(["one,two", "invalid/id", "", "x".repeat(257)])(
    "refuses malformed or unexpected single-selection callback data",
    async (picked_file_ids) => {
      const scenario = setup();
      const started = await scenario.begin();
      expect(await started.complete({ picked_file_ids })).toMatchObject({
        status: "failed",
        failureCode: "invalid-provider-response",
      });
      expect(scenario.fetch).not.toHaveBeenCalled();
    },
  );

  it("discards unsolicited file IDs and refuses Picker flags for Calendar", async () => {
    const scenario = setup();
    delete scenario.request.drivePicker;
    const started = await scenario.begin();
    expect(started.url.searchParams.has("trigger_onepick")).toBe(false);
    await started.complete({ picked_file_ids: "private_id" });
    expect(scenario.authorizationBundle()).not.toHaveProperty("pickedFileIds");

    const calendarScenario = providerScenario(calendar, vi.fn(), [calendarScope]);
    await expect(
      calendarScenario.broker.createAuthorizationAttempt(calendarScenario.authority, {
        ...calendarScenario.request,
        drivePicker: { trigger_onepick: "true" },
      }),
    ).rejects.toThrow();
    expect(calendarScenario.store.createAttempt).not.toHaveBeenCalled();
  });
});

describe.each(newProviders)("hosted $provider OAuth", ({ app, provider, scope, host }) => {
  it("binds authorization and token exchange to the dedicated client and callback", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        scope,
        token_type: "Bearer",
      }),
    );
    const scenario = providerScenario(
      app,
      fetch,
      [scope],
      applications.filter((other) => other !== app),
    );
    const started = await scenario.begin();
    expect(Object.fromEntries(started.url.searchParams)).toMatchObject({
      client_id: app.clientId,
      redirect_uri: `https://accounts.example.test/v1/oauth-broker/callback/${provider}`,
      scope,
      include_granted_scopes: "false",
    });
    expect(await started.complete()).toMatchObject({ status: "sealed" });
    const [input, init] = fetch.mock.calls[0]!;
    const request = new Request(input, init);
    expect(request.url).toBe(tokenUrl);
    expect(Object.fromEntries(new URLSearchParams(await request.text()))).toMatchObject({
      client_id: app.clientId,
      client_secret: app.clientSecret,
    });
  });

  it("requires the exact scope, exact MCP host and isolation from Calendar and legacy Google", async () => {
    for (const other of [legacy, calendar]) {
      for (const change of [{ clientId: other.clientId }, { clientSecret: other.clientSecret }]) {
        expect(
          HostedOAuthProviderRegistrySchema.safeParse([{ ...app, ...change }, other]).success,
        ).toBe(false);
      }
    }
    expect(
      HostedOAuthProviderRegistrySchema.safeParse([
        { ...app, placement: { hosts: [host, "www.googleapis.com"] } },
      ]).success,
    ).toBe(false);
    const overlappingLegacy = { ...legacy, allowedScopes: [...legacy.allowedScopes, scope] };
    expect(HostedOAuthProviderRegistrySchema.safeParse([overlappingLegacy, app]).success).toBe(
      false,
    );
    expect(HostedOAuthProviderRegistrySchema.safeParse([overlappingLegacy]).success).toBe(true);
    const scenario = providerScenario(app, vi.fn<typeof globalThis.fetch>(), [scope]);
    for (const requestedScopes of [[], [legacyScope], [scope, legacyScope]]) {
      await expect(
        scenario.broker.createAuthorizationAttempt(scenario.authority, {
          ...scenario.request,
          requestedScopes,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
  });
});

describe("hosted Google Calendar MCP OAuth", () => {
  it("exchanges and refreshes Calendar MCP grants with the dedicated credentials", async () => {
    const calls: Request[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json({
        access_token: "calendar-access",
        refresh_token: "calendar-refresh",
        scope: calendarScope,
        token_type: "Bearer",
      });
    });
    const scenario = providerScenario(calendar, fetch, [calendarScope], [legacy]);
    const metadata = scenario.broker.metadata();
    expect(metadata.pluginProviders[googleCalendarMcpProvider]).toEqual({
      revision: 1,
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl,
      revocationUrl,
      allowedScopes: [calendarScope],
      scopeSeparator: " ",
      placement: { hosts: [calendarHost] },
    });
    expect(metadata.pluginProviders.google?.placement?.hosts).toContain("www.googleapis.com");
    expect(metadata.pluginProviders.google?.placement?.hosts).not.toContain(calendarHost);
    expect(JSON.stringify(metadata)).not.toContain(calendar.clientSecret);

    const started = await scenario.begin();
    expect(started.url.origin + started.url.pathname).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(Object.fromEntries(started.url.searchParams)).toMatchObject({
      client_id: calendar.clientId,
      redirect_uri: "https://accounts.example.test/v1/oauth-broker/callback/google-calendar-mcp",
      scope: calendarScope,
      code_challenge_method: "S256",
      include_granted_scopes: "false",
    });
    expect(await started.complete()).toMatchObject({ status: "sealed" });
    const refresh = scenario.refreshRequest();
    expect(await scenario.broker.refresh(scenario.authority, refresh)).toMatchObject({
      status: "sealed",
    });
    expect(scenario.refreshBundle(refresh)).toMatchObject({ grantedScopes: [calendarScope] });
    expect(calls).toHaveLength(2);
    const [exchange, renewal] = calls;
    for (const request of [exchange!, renewal!]) {
      expect(request).toMatchObject({ url: tokenUrl, method: "POST" });
      expect(request.headers.has("authorization")).toBe(false);
      expect(Object.fromEntries(new URLSearchParams(await request.text()))).toMatchObject({
        client_id: calendar.clientId,
        client_secret: calendar.clientSecret,
        grant_type: request === exchange ? "authorization_code" : "refresh_token",
      });
    }
  });

  it("keeps legacy Google Calendar REST authorization on the legacy client", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const scenario = providerScenario(legacy, fetch, [legacyScope], [calendar]);
    const { url } = await scenario.begin();
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: legacy.clientId,
      redirect_uri: "https://accounts.example.test/v1/oauth-broker/callback/google",
      scope: legacyScope,
    });
  });

  it("rejects a crossed provider key, an absent registration and extra or missing scopes", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const scenario = providerScenario(calendar, fetch, [calendarScope], [legacy]);
    for (const requestedScopes of [[], [legacyScope], [calendarScope, legacyScope]]) {
      await expect(
        scenario.broker.createAuthorizationAttempt(scenario.authority, {
          ...scenario.request,
          requestedScopes,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
    const legacyRequest = {
      ...scenario.request,
      provider: "google",
      binding: { ...scenario.request.binding, redirectUrl: scenario.broker.callbackUrl("google") },
    };
    await expect(
      scenario.broker.createAuthorizationAttempt(scenario.authority, legacyRequest),
    ).rejects.toMatchObject({ code: "forbidden" });
    const legacyOnly = providerScenario(legacy, fetch);
    await expect(
      legacyOnly.broker.createAuthorizationAttempt(legacyOnly.authority, {
        ...legacyOnly.request,
        provider: googleCalendarMcpProvider,
        requestedScopes: [calendarScope],
        binding: {
          ...legacyOnly.request.binding,
          redirectUrl: legacyOnly.broker.callbackUrl(googleCalendarMcpProvider),
        },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(scenario.store.createAttempt).not.toHaveBeenCalled();
    expect(legacyOnly.store.createAttempt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { placement: undefined },
    { placement: { hosts: ["www.googleapis.com"] } },
    { placement: { hosts: [calendarHost, "www.googleapis.com"] } },
    { placement: { hosts: ["*.googleapis.com"] } },
    { clientId: legacy.clientId },
    { clientSecret: legacy.clientSecret },
    { allowedScopes: [calendarScope, legacyScope] },
  ])("rejects a broadened or shared client registration (%j)", (change) => {
    expect(
      HostedOAuthProviderRegistrySchema.safeParse([{ ...calendar, ...change }, legacy]).success,
    ).toBe(false);
  });

  it("reserves the Calendar events scope on the shared Google OAuth endpoints", () => {
    const overlapping = { ...legacy, allowedScopes: [...legacy.allowedScopes, calendarScope] };
    expect(HostedOAuthProviderRegistrySchema.safeParse([overlapping, calendar]).success).toBe(
      false,
    );
  });

  it("rejects a provider response carrying additional scopes", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({
        access_token: "calendar-access",
        scope: `${calendarScope} ${legacyScope}`,
        token_type: "Bearer",
      }),
    );
    const scenario = providerScenario(calendar, fetch, [calendarScope], [legacy]);
    expect(await (await scenario.begin()).complete()).toMatchObject({ status: "failed" });
    expect(scenario.store.failAttempt).toHaveBeenCalledWith(
      scenario.request.attemptId,
      "failed",
      "scope-escalation",
      expect.anything(),
    );
    expect(scenario.store.sealAttempt).not.toHaveBeenCalled();
  });
});
