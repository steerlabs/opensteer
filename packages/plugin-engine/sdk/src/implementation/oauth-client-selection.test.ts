import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { FirstPartyOAuthClient, OAuthTokenServer } from "../contracts/oauth.ts";
import { selectFirstPartyOAuthClient } from "./oauth-client-selection.ts";

const authorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth";
const tokenUrl = "https://oauth2.googleapis.com/token";
const server = Schema.decodeUnknownSync(OAuthTokenServer)({
  issuer: "https://accounts.google.com",
  authorization_endpoint: authorizationUrl,
  token_endpoint: tokenUrl,
});
const scope = (name: string) => `https://www.googleapis.com/auth/${name}`;
const calendar = scope("calendar.events");
const drive = scope("drive.file");
const gmail = scope("gmail.send");

function hosted(id: string, hosts: string[], allowedScopes: string[], explicit = false) {
  return Schema.decodeUnknownSync(FirstPartyOAuthClient)({
    id,
    label: "Opensteer",
    server: { authorizationUrl, tokenUrl },
    defaultScopes: [],
    allowedScopes,
    placement: { hosts },
    ...(explicit ? { requiresExplicitSelection: true } : {}),
    broker: {
      provider: id,
      revision: 1,
      redirectUri: `https://accounts.example.test/callback/${id}`,
    },
  });
}

const clients = [
  hosted("google", ["www.googleapis.com", "gmail.googleapis.com"], [calendar, drive, gmail]),
  hosted("google-calendar-mcp", ["calendarmcp.googleapis.com"], [calendar]),
  hosted("google-drive-mcp", ["drivemcp.googleapis.com"], [drive]),
  hosted("google-gmail-mcp", ["gmailmcp.googleapis.com"], [gmail]),
];
const select = (hosts: string[], scopes: string[], candidates = clients) =>
  selectFirstPartyOAuthClient(
    candidates,
    { grant: "authorization_code", server, scopes },
    hosts,
    true,
  );

describe("hosted OAuth client selection", () => {
  it.each([
    ["google-calendar-mcp", ["calendarmcp.googleapis.com"], [calendar]],
    ["google-drive-mcp", ["drivemcp.googleapis.com"], [drive]],
    ["google-gmail-mcp", ["gmailmcp.googleapis.com"], [gmail]],
    ["google", ["www.googleapis.com", "gmail.googleapis.com"], [calendar, drive, gmail]],
  ] as const)("selects %s without depending on metadata order", (id, hosts, scopes) => {
    for (const candidates of [clients, [...clients].reverse()])
      expect(select([...hosts], [...scopes], candidates)).toMatchObject({ client: { id }, scopes });
  });

  it("requires every declared host and every requested scope to match", () => {
    expect(
      select(["calendarmcp.googleapis.com", "www.googleapis.com"], [calendar]),
    ).toBeUndefined();
    expect(select(["calendarmcp.googleapis.com"], [drive])).toBeUndefined();
    expect(select(["calendarmcp.googleapis.com"], [calendar, drive])).toBeUndefined();
    expect(select([], [calendar])).toBeUndefined();
    expect(select(["calendarmcp.googleapis.com:8443"], [calendar])).toBeUndefined();
    expect(select(["*.googleapis.com"], [calendar])).toBeUndefined();
  });

  it("disambiguates clients on the same host by scope and fails closed on a tie", () => {
    const other = hosted(
      "google-calendar-readonly",
      ["calendarmcp.googleapis.com"],
      [scope("calendar.events.readonly")],
    );
    expect(select(["calendarmcp.googleapis.com"], [calendar], [other, ...clients])?.client.id).toBe(
      "google-calendar-mcp",
    );
    const duplicate = hosted("google-calendar-second", ["*.googleapis.com"], [calendar]);
    for (const candidates of [
      [duplicate, ...clients],
      [...clients, duplicate],
    ])
      expect(select(["calendarmcp.googleapis.com"], [calendar], candidates)).toBeUndefined();
  });

  it("retains advertised-scope narrowing and requires both OAuth endpoints", () => {
    const discovered = {
      grant: "authorization_code",
      server,
      scopes: [calendar, drive],
      scopesAdvertised: true as const,
    };
    const hosts = ["calendarmcp.googleapis.com"];
    expect(selectFirstPartyOAuthClient(clients, discovered, hosts, true)?.scopes).toEqual([
      calendar,
    ]);
    expect(selectFirstPartyOAuthClient(clients, discovered, hosts, false)).toBeUndefined();
    const wrongServer = { ...server, token_endpoint: server.issuer };
    expect(
      selectFirstPartyOAuthClient(clients, { ...discovered, server: wrongServer }, hosts, true),
    ).toBeUndefined();
  });

  it("binds a declaration to its hosted provider even when hosts and scopes overlap", () => {
    const host = "googleads.googleapis.com";
    const scopes = [scope("adwords")];
    const discovered = { grant: "authorization_code", server, scopes };
    const legacy = hosted("google", [host], scopes);
    const ads = hosted("google-ads-rest", [host], scopes, true);
    const select = (managedProvider?: string) =>
      selectFirstPartyOAuthClient(
        [legacy, ads],
        discovered,
        [host],
        true,
        undefined,
        managedProvider,
      );
    expect(select()?.client).toEqual(legacy);
    expect(select("google-ads-rest")?.client).toEqual(ads);
    expect(select("absent-provider")).toBeUndefined();
    expect(
      selectFirstPartyOAuthClient([legacy], discovered, [host], true, undefined, "google-ads-rest"),
    ).toBeUndefined();
    expect(
      selectFirstPartyOAuthClient([ads], discovered, [host], false, undefined, "google-ads-rest"),
    ).toBeUndefined();
    expect(
      selectFirstPartyOAuthClient(
        [ads],
        discovered,
        ["www.googleapis.com"],
        true,
        undefined,
        "google-ads-rest",
      ),
    ).toBeUndefined();
    expect(
      selectFirstPartyOAuthClient(
        [ads],
        { ...discovered, scopesAdvertised: true, scopes: [...scopes, scope("cloud-platform")] },
        [host],
        true,
        undefined,
        "google-ads-rest",
      ),
    ).toBeUndefined();
  });
});
