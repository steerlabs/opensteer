import { z } from "zod";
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
const calendarMcpScope = "https://www.googleapis.com/auth/calendar.events";
const googleWorkspaceMcpProviders = new Map([
  [
    googleCalendarMcpProvider,
    {
      host: "calendarmcp.googleapis.com",
      scope: calendarMcpScope,
    },
  ],
  [
    "google-drive-mcp",
    { host: "drivemcp.googleapis.com", scope: "https://www.googleapis.com/auth/drive.file" },
  ],
  [
    "google-gmail-mcp",
    { host: "gmailmcp.googleapis.com", scope: "https://www.googleapis.com/auth/gmail.send" },
  ],
]);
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
  const workspaceMcp = googleWorkspaceMcpProviders.get(application.provider);
  if (workspaceMcp) {
    const hosts = application.placement?.hosts;
    if (
      application.allowedScopes.length !== 1 ||
      application.allowedScopes[0] !== workspaceMcp.scope ||
      hosts?.length !== 1 ||
      hosts[0] !== workspaceMcp.host
    ) {
      context.addIssue({
        code: "custom",
        message: `${application.provider} requires scope ${workspaceMcp.scope} and host ${workspaceMcp.host}`,
      });
    }
    if (
      config.authorizationUrl !== googleAuthorizationUrl ||
      config.tokenUrl !== googleTokenUrl ||
      config.clientAuth !== "body" ||
      !config.usesPkce ||
      config.scopeSeparator !== " " ||
      config.extraAuthorizeParams?.include_granted_scopes !== "false" ||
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
  .max(32)
  .superRefine((entries, context) => {
    if (new Set(entries.map((entry) => entry.provider)).size !== entries.length) {
      context.addIssue({
        code: "custom",
        message: "Hosted OAuth provider applications must be unique by provider",
      });
    }
    for (const workspaceMcp of entries) {
      const dedicated = googleWorkspaceMcpProviders.get(workspaceMcp.provider);
      if (!dedicated) continue;
      if (
        entries.some(
          (entry) =>
            entry !== workspaceMcp &&
            (entry.clientId === workspaceMcp.clientId ||
              entry.clientSecret === workspaceMcp.clientSecret),
        )
      ) {
        context.addIssue({
          code: "custom",
          message: `${workspaceMcp.provider} requires its own OAuth client credentials`,
        });
      }
      // Existing Hosts can match a managed client by endpoints and scopes alone.
      if (
        workspaceMcp.provider !== googleCalendarMcpProvider &&
        entries.some(
          (entry) =>
            entry !== workspaceMcp &&
            usesGoogleOAuthEndpoints(entry.oauth) &&
            entry.allowedScopes.includes(dedicated.scope),
        )
      ) {
        context.addIssue({
          code: "custom",
          message: `${dedicated.scope} is reserved while ${workspaceMcp.provider} is configured`,
        });
      }
    }
  });

export function registryOAuthConfig(
  application: HostedOAuthProviderApplication,
  scopes: readonly string[],
): OAuthMethodConfig {
  const workspaceMcp = googleWorkspaceMcpProviders.get(application.provider);
  if (
    scopes.some((scope) => !application.allowedScopes.includes(scope)) ||
    (workspaceMcp && !scopes.includes(workspaceMcp.scope))
  ) {
    throw new TypeError("Requested OAuth scopes exceed the provider registry");
  }
  return { ...application.oauth, scopes: [...scopes] };
}
