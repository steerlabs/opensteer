import type { PluginSignInService } from "@opensteer/protocol";
import { mockPlugin, type MockPlugin, type MockRequirement } from "./mock-plugins.js";

/** How a mock service signs in through the browser, as the Host prepares it. */
export interface MockSignIn {
  readonly service: PluginSignInService;
  /** `opensteer`: only Opensteer's app may sign in; `needed`: nobody's app is ready. */
  readonly app: "ready" | "needed" | "opensteer";
  readonly methods: readonly string[];
  readonly scopes: readonly string[];
}

const signIn = (
  name: string,
  app: MockSignIn["app"],
  rest: { appsUrl?: string; methods?: string[]; scopes?: string[] } = {},
): MockSignIn => ({
  service: { name, appsUrl: rest.appsUrl ?? null },
  app,
  methods: rest.methods ?? ["oauth"],
  scopes: rest.scopes ?? ["read", "write"],
});
const google = {
  appsUrl: "https://console.cloud.google.com/auth/clients",
  scopes: [
    "https://www.googleapis.com/auth/bigquery",
    "https://www.googleapis.com/auth/userinfo.email",
  ],
};
/** By provider; one not named signs in with Opensteer's app, except the few with only a key. */
const signIns: Readonly<Record<string, MockSignIn | null>> = {
  resend: null,
  datadog: null,
  machine: null,
  "google-bigquery": signIn("Google", "ready", google),
  "google-sheets": signIn("Google", "ready", google),
  "google-calendar": signIn("Google", "opensteer", google),
  spotify: signIn("Spotify", "needed", {
    appsUrl: "https://developer.spotify.com/dashboard",
    scopes: ["user-read-email", "user-library-read", "playlist-modify-private"],
  }),
  stripe: signIn("Stripe", "needed"),
  hubspot: signIn("HubSpot", "needed"),
  salesforce: signIn("Salesforce", "needed"),
  zoho: signIn("Zoho", "needed", {
    appsUrl: "https://api-console.zoho.com",
    methods: ["oauthUs", "oauthEu", "oauthIn", "oauthAu"],
  }),
};
/** Services that take no API key. */
const signInOnly = new Set([
  "google-bigquery",
  "google-sheets",
  "google-calendar",
  "spotify",
  "salesforce",
  "zoho",
  "machine",
]);

export const mockSignInOf = ({ provider, providerName }: MockRequirement): MockSignIn | null =>
  provider in signIns
    ? signIns[provider]!
    : signIn(providerName, "ready", provider === "github" ? { scopes: ["repo", "read:user"] } : {});
export const mockTakesKey = ({ provider }: MockRequirement) => !signInOnly.has(provider);

/**
 * `?mock-plugins=connect`: a plugin for each way connecting an account can go, so every screen of
 * the connect window can be opened.
 */
export function mockConnectPlugins(): MockPlugin[] {
  const plugin = (
    name: string,
    provider: string,
    site: string,
    rest: {
      readonly author?: "agent";
      readonly credential?: MockRequirement["credential"];
      readonly cardinality?: MockRequirement["cardinality"];
      readonly links?: readonly string[];
    } = {},
  ): MockPlugin => {
    const id = `plg_${provider.replace(/-/gu, "_")}`;
    const version = `ver_${provider}_1`;
    return mockPlugin({
      id,
      name,
      ...(rest.author
        ? {}
        : { origin: { kind: "catalog", catalogId: provider }, update: "current" as const }),
      activeVersion: version,
      versions: [
        { id: version, createdAt: "2026-11-14T08:00:00.000Z", author: rest.author ?? "catalog" },
      ],
      requirements: [
        {
          name: provider,
          scope: "user",
          provider,
          providerName: name,
          sites: [site],
          credential: rest.credential ?? "sealed",
          cardinality: rest.cardinality ?? "many",
        },
      ],
      links: (rest.links ?? []).map((account) => ({ requirement: provider, account })),
      tools: [{ name: "search", description: `Search ${name}.`, readOnly: true }],
    });
  };
  return [
    plugin("Google BigQuery", "google-bigquery", "https://bigquery.googleapis.com", {
      author: "agent",
    }),
    plugin("Google Sheets", "google-sheets", "https://sheets.googleapis.com"),
    plugin("Google Calendar", "google-calendar", "https://calendarmcp.googleapis.com"),
    plugin("Spotify", "spotify", "https://api.spotify.com"),
    plugin("Salesforce", "salesforce", "https://api.salesforce.com"),
    plugin("Zoho", "zoho", "https://www.zohoapis.com"),
    plugin("HubSpot", "hubspot", "https://api.hubapi.com"),
    plugin("Datadog", "datadog", "https://api.datadoghq.com", {
      author: "agent",
      credential: "value",
    }),
    plugin("Machine only", "machine", "https://api.machine.example"),
  ];
}
