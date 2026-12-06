import { z } from "zod";

export const OAuthClientAuthSchema = z.enum(["basic", "body", "none"]);

/**
 * A closed set of token-endpoint response contracts that differ from the
 * OAuth bearer-token response. Profiles are deliberately named semantics,
 * not field-mapping instructions: each one is reviewed and implemented by the
 * shared OAuth engine.
 */
export const OAuthTokenResponseProfileSchema = z.enum(["standard", "slack-bot"]);
export type OAuthTokenResponseProfile = z.infer<typeof OAuthTokenResponseProfileSchema>;
export const OAuthIdTokenValidationSchema = z.enum(["issuer", "ignore"]);
export type OAuthIdTokenValidation = z.infer<typeof OAuthIdTokenValidationSchema>;

const revocationResponseFields = {
  errorPath: z.string().min(1).max(256).optional(),
  ignoredErrors: z.array(z.string().min(1).max(256)).max(8).optional(),
  successPath: z.string().min(1).max(256).optional(),
  url: z.string().min(1).max(2_048),
};

export const OAuthRevocationConfigSchema = z.discriminatedUnion("method", [
  z.strictObject({
    ...revocationResponseFields,
    clientAuth: OAuthClientAuthSchema,
    method: z.enum(["delete-json", "post-form"]),
    tokenField: z.string().min(1).max(128),
    tokenSource: z.enum(["access-token", "refresh-token-preferred"]),
  }),
  z.strictObject({
    method: z.literal("post-bearer"),
    url: z.literal("https://api.dropboxapi.com/2/auth/token/revoke"),
  }),
]);

/**
 * The broker registry owns provider request settings and response profiles.
 */
export const OAuthMethodConfigSchema = z.strictObject({
  authorizationUrl: z.url(),
  clientAuth: OAuthClientAuthSchema,
  extraAuthorizeParams: z.record(z.string().max(64), z.string().max(512)).optional(),
  idTokenValidation: OAuthIdTokenValidationSchema.optional(),
  issuer: z.url().optional(),
  revocation: OAuthRevocationConfigSchema.optional(),
  /** Provider aliases for equivalent returned scopes, keyed by canonical scope. */
  scopeAliases: z
    .record(z.string().min(1).max(256), z.array(z.string().min(1).max(256)))
    .optional(),
  scopeSeparator: z.string().min(1).max(4).default(" "),
  /** The complete fixed consent set requested by this OAuth method. */
  scopes: z.array(z.string().min(1).max(256)).max(256),
  tokenUrl: z.url(),
  tokenResponseProfile: OAuthTokenResponseProfileSchema.optional(),
  usesPkce: z.boolean(),
});
export type OAuthMethodConfig = z.infer<typeof OAuthMethodConfigSchema>;
