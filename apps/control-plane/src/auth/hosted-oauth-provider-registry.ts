import { z } from "zod";
import { sameStringSet } from "@opensteer/core";
import { OAuthMethodConfigSchema, type OAuthMethodConfig } from "./provider-oauth-config.js";
import {
  OAuthBrokerProviderSchema,
  OAuthBrokerManagedPlacementSchema,
} from "@opensteer/control-plane-protocol";

const HttpsEndpointSchema = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.hash;
}, "Expected an HTTPS provider endpoint");
const ScopeSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/u);

export const googleCalendarMcpProvider = "google-calendar-mcp";
const googleScopePrefix = "https://www.googleapis.com/auth/";
const calendarMcpScope = `${googleScopePrefix}calendar.events`;
const preexistingGoogleMcpProviders = new Set([
  googleCalendarMcpProvider,
  "google-drive-mcp",
  "google-gmail-mcp",
]);
const scopedProductivityProviders = new Set(["dropbox-files", "zoom-meetings"]);

const googleProviderPolicies = new Map<
  string,
  { tier: string; hosts: readonly string[]; scopes: readonly string[] }
>([
  [
    googleCalendarMcpProvider,
    { tier: "calendar", hosts: ["calendarmcp.googleapis.com"], scopes: ["calendar.events"] },
  ],
  [
    "google-gmail-mcp",
    { tier: "apps-mcp", hosts: ["gmailmcp.googleapis.com"], scopes: ["gmail.send"] },
  ],
  [
    "google-drive-mcp",
    { tier: "apps-mcp", hosts: ["drivemcp.googleapis.com"], scopes: ["drive.file"] },
  ],
  [
    "google-docs-mcp",
    {
      tier: "apps-mcp",
      hosts: ["docsmcp.googleapis.com"],
      scopes: ["documents.readonly", "documents"],
    },
  ],
  [
    "google-sheets-mcp",
    {
      tier: "apps-mcp",
      hosts: ["sheetsmcp.googleapis.com"],
      scopes: ["spreadsheets.readonly", "spreadsheets"],
    },
  ],
  [
    "google-slides-mcp",
    {
      tier: "apps-mcp",
      hosts: ["slidesmcp.googleapis.com"],
      scopes: ["presentations.readonly", "presentations"],
    },
  ],
  [
    "google-tasks-mcp",
    { tier: "apps-mcp", hosts: ["tasksmcp.googleapis.com"], scopes: ["tasks.readonly", "tasks"] },
  ],
  [
    "google-people-mcp",
    {
      tier: "apps-mcp",
      hosts: ["people.googleapis.com"],
      scopes: ["contacts.readonly", "directory.readonly", "userinfo.profile"],
    },
  ],
  [
    "google-chat-mcp",
    {
      tier: "apps-mcp",
      hosts: ["chatmcp.googleapis.com"],
      scopes: ["chat.spaces.readonly", "chat.messages.create", "chat.memberships.readonly"],
    },
  ],
  [
    "google-photos-picker",
    {
      tier: "apps-rest",
      hosts: ["photospicker.googleapis.com"],
      scopes: ["photospicker.mediaitems.readonly"],
    },
  ],
  [
    "google-search-console-rest",
    {
      tier: "apps-rest",
      hosts: ["www.googleapis.com", "searchconsole.googleapis.com"],
      scopes: ["webmasters.readonly", "webmasters"],
    },
  ],
  [
    "google-analytics-rest",
    {
      tier: "apps-rest",
      hosts: ["analyticsadmin.googleapis.com", "analyticsdata.googleapis.com"],
      scopes: ["analytics.readonly"],
    },
  ],
  [
    "google-bigquery-rest",
    {
      tier: "apps-rest",
      hosts: ["bigquery.googleapis.com"],
      // jobs.insert requires the full BigQuery scope even for dry runs.
      scopes: ["bigquery.readonly", "bigquery"],
    },
  ],
  [
    "google-ads-rest",
    { tier: "apps-rest", hosts: ["googleads.googleapis.com"], scopes: ["adwords"] },
  ],
  [
    "google-youtube-rest",
    {
      tier: "apps-rest",
      hosts: ["youtube.googleapis.com"],
      scopes: ["youtube.readonly", "youtube"],
    },
  ],
  [
    "google-photos-library",
    {
      tier: "apps-rest",
      hosts: ["photoslibrary.googleapis.com"],
      scopes: [
        "photoslibrary.appendonly",
        "photoslibrary.readonly.appcreateddata",
        "photoslibrary.edit.appcreateddata",
      ],
    },
  ],
  [
    "google-gmail-restricted-mcp",
    {
      tier: "workspace-restricted",
      hosts: ["gmailmcp.googleapis.com"],
      scopes: ["gmail.readonly", "gmail.modify", "gmail.settings.basic"],
    },
  ],
  [
    "google-drive-restricted-read-mcp",
    {
      tier: "workspace-restricted",
      hosts: ["drivemcp.googleapis.com"],
      scopes: ["drive.readonly"],
    },
  ],
  [
    "google-drive-restricted-write-mcp",
    { tier: "workspace-restricted", hosts: ["drivemcp.googleapis.com"], scopes: ["drive"] },
  ],
  [
    "google-chat-restricted-mcp",
    {
      tier: "workspace-restricted",
      hosts: ["chatmcp.googleapis.com"],
      scopes: ["chat.messages.readonly", "chat.spaces.readonly"],
    },
  ],
]);

export function requiresExplicitOAuthProviderSelection(provider: string): boolean {
  return (
    scopedProductivityProviders.has(provider) ||
    (googleProviderPolicies.has(provider) && !preexistingGoogleMcpProviders.has(provider))
  );
}

const googleAuthorizationUrl = "https://accounts.google.com/o/oauth2/v2/auth";
const googleTokenUrl = "https://oauth2.googleapis.com/token";

function usesGoogleOAuthEndpoints(oauth: OAuthMethodConfig): boolean {
  return (
    URL.parse(oauth.authorizationUrl)?.href === googleAuthorizationUrl &&
    URL.parse(oauth.tokenUrl)?.href === googleTokenUrl
  );
}

const ProviderFieldsSchema = z.strictObject({
  provider: OAuthBrokerProviderSchema,
  revision: z.number().int().positive(),
  installationUrl: z.url().optional(),
  allowedScopes: z.array(ScopeSchema).max(512),
  oauth: OAuthMethodConfigSchema,
  placement: OAuthBrokerManagedPlacementSchema.optional(),
});

function validateProvider(
  application: z.infer<typeof ProviderFieldsSchema>,
  context: z.RefinementCtx,
) {
  const config = application.oauth;
  const endpoints = [
    config.authorizationUrl,
    config.tokenUrl,
    config.issuer,
    config.revocation?.url,
  ].filter((value) => value !== undefined);
  if (endpoints.some((value) => !HttpsEndpointSchema.safeParse(value).success)) {
    context.addIssue({ code: "custom", message: "Provider endpoints must use HTTPS" });
  }
  if (
    Object.keys(config.extraAuthorizeParams ?? {}).some((name) =>
      [
        "client_id",
        "redirect_uri",
        "response_type",
        "scope",
        "state",
        "code_challenge",
        "code_challenge_method",
      ].includes(name),
    )
  ) {
    context.addIssue({
      code: "custom",
      message: "Provider authorization parameters cannot replace protocol bindings",
    });
  }
  if (
    new Set(application.allowedScopes).size !== application.allowedScopes.length ||
    application.allowedScopes.some((scope) => scope.includes(config.scopeSeparator)) ||
    config.scopes.some((scope) => !application.allowedScopes.includes(scope))
  ) {
    context.addIssue({
      code: "custom",
      message: "Provider scopes must be unique and within the allowed set",
    });
  }
  if (
    application.provider === "github" &&
    (!application.installationUrl ||
      !/^https:\/\/github\.com\/apps\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/installations\/new$/u.test(
        application.installationUrl,
      ))
  ) {
    context.addIssue({
      code: "custom",
      message: "Hosted OAuth GitHub requires its exact installation URL",
    });
  }
  if (
    application.provider === "slack" &&
    (config.tokenResponseProfile !== "slack-bot" ||
      config.usesPkce ||
      config.clientAuth !== "body" ||
      config.scopeSeparator !== ",")
  ) {
    context.addIssue({ code: "custom", message: "Slack requires a confidential bot grant" });
  }
  if (
    application.provider === "microsoft" &&
    (config.revocation || application.allowedScopes.some((scope) => scope.endsWith(".default")))
  ) {
    context.addIssue({
      code: "custom",
      message: "Microsoft requires explicit delegated scopes and has no token revocation endpoint",
    });
  }
  const googlePolicy = googleProviderPolicies.get(application.provider);
  if (googlePolicy) {
    const hosts = application.placement?.hosts ?? [];
    const scopes = googlePolicy.scopes.map((scope) => googleScopePrefix + scope);
    if (
      !sameStringSet(application.allowedScopes, scopes) ||
      hosts.length !== googlePolicy.hosts.length ||
      !sameStringSet(hosts, googlePolicy.hosts)
    ) {
      context.addIssue({
        code: "custom",
        message: `${application.provider} requires its registered Google scopes and hosts`,
      });
    }
    if (
      config.authorizationUrl !== googleAuthorizationUrl ||
      config.tokenUrl !== googleTokenUrl ||
      config.clientAuth !== "body" ||
      !config.usesPkce ||
      config.scopeSeparator !== " " ||
      config.extraAuthorizeParams?.include_granted_scopes !== "false" ||
      (application.provider !== googleCalendarMcpProvider &&
        (config.issuer !== "https://accounts.google.com" ||
          config.extraAuthorizeParams.access_type !== "offline" ||
          config.extraAuthorizeParams.prompt !== "consent" ||
          Object.keys(config.extraAuthorizeParams).length !== 3 ||
          (config.tokenResponseProfile ?? "standard") !== "standard" ||
          config.scopeAliases !== undefined ||
          application.placement?.header !== undefined ||
          application.placement?.scheme !== undefined)) ||
      config.revocation?.url !== "https://oauth2.googleapis.com/revoke" ||
      config.revocation.method !== "post-form" ||
      config.revocation.clientAuth !== "none" ||
      config.revocation.tokenField !== "token" ||
      config.revocation.tokenSource !== "refresh-token-preferred"
    ) {
      context.addIssue({
        code: "custom",
        message: `${application.provider} requires Google's dedicated code exchange and revocation settings`,
      });
    }
  } else if (
    usesGoogleOAuthEndpoints(config) &&
    application.allowedScopes.includes(calendarMcpScope)
  ) {
    context.addIssue({
      code: "custom",
      message: "The Google Calendar events scope is reserved for Calendar MCP",
    });
  }
}

export const HostedOAuthProviderApplicationSchema = ProviderFieldsSchema.extend({
  clientId: z.string().min(1).max(2_048),
  clientSecret: z.string().min(1).max(131_072),
}).superRefine(validateProvider);
export type HostedOAuthProviderApplication = z.infer<typeof HostedOAuthProviderApplicationSchema>;

export const HostedOAuthProviderRegistrySchema = z
  .array(HostedOAuthProviderApplicationSchema)
  .max(64)
  .superRefine((entries, context) => {
    if (new Set(entries.map((entry) => entry.provider)).size !== entries.length) {
      context.addIssue({
        code: "custom",
        message: "Hosted OAuth provider applications must be unique by provider",
      });
    }
    for (const provider of entries) {
      const policy = googleProviderPolicies.get(provider.provider);
      if (!policy) continue;
      if (
        entries.some(
          (entry) =>
            entry !== provider &&
            googleProviderPolicies.get(entry.provider)?.tier !== policy.tier &&
            (entry.clientId === provider.clientId || entry.clientSecret === provider.clientSecret),
        )
      ) {
        context.addIssue({
          code: "custom",
          message: `${provider.provider} requires its own OAuth client credentials outside its tier`,
        });
      }
      // Older Hosts can match the existing Drive and Gmail entries by endpoints and scopes alone.
      if (
        preexistingGoogleMcpProviders.has(provider.provider) &&
        provider.provider !== googleCalendarMcpProvider &&
        entries.some(
          (entry) =>
            entry !== provider &&
            !requiresExplicitOAuthProviderSelection(entry.provider) &&
            usesGoogleOAuthEndpoints(entry.oauth) &&
            entry.allowedScopes.includes(provider.allowedScopes[0]!),
        )
      ) {
        context.addIssue({
          code: "custom",
          message: `${provider.allowedScopes[0]} is reserved while ${provider.provider} is configured`,
        });
      }
    }
  });

export function registryOAuthConfig(
  application: HostedOAuthProviderApplication,
  scopes: readonly string[],
): OAuthMethodConfig {
  if (
    scopes.some((scope) => !application.allowedScopes.includes(scope)) ||
    ((googleProviderPolicies.has(application.provider) ||
      scopedProductivityProviders.has(application.provider)) &&
      scopes.length === 0)
  ) {
    throw new TypeError("Requested OAuth scopes exceed the provider registry");
  }
  return { ...application.oauth, scopes: [...scopes] };
}
