import {
  AppAccessIdSchema,
  AppHostedEnvKeySchema,
  AppHostedEnvPatchSchema,
  AppHostedFailureSchema,
  AppHostedKindSchema,
  AppHostedLiveSchema,
  AppHostedOperationSchema,
  AppHostedStatusSchema,
  AppIdSchema,
  AppNameSchema,
  DeploymentIdSchema,
  hostedAppMaxEnvVars,
} from "@opensteer/core";
import { z } from "zod";
import { ControlPlaneAccountIdSchema, prefixedIdSchema } from "./account-id.js";

export const HostedAppIdSchema = prefixedIdSchema("had").brand<"HostedAppId">();
export type HostedAppId = z.infer<typeof HostedAppIdSchema>;

export const HostedAppDeployIdSchema = prefixedIdSchema("hdp").brand<"HostedAppDeployId">();
export type HostedAppDeployId = z.infer<typeof HostedAppDeployIdSchema>;

export const HostedAppKeySchema = z
  .string()
  .regex(/^[a-z0-9]{16,48}$/u)
  .brand<"HostedAppKey">();
export type HostedAppKey = z.infer<typeof HostedAppKeySchema>;

export const hostedAppMaxArchiveBytes = 50 * 1_024 * 1_024;
export const hostedAppMaxDeployMetaBytes = 128 * 1_024;
export const hostedAppDefaultMaxAppsPerAccount = 20;
export const hostedAppShareQueryParam = "opensteer-share";
export const hostedAppUploadLifetimeSeconds = 5 * 60;
export const hostedAppPublishTokenAudience = "opensteer-hosted-apps";
export const hostedAppPublishTokenLifetimeSeconds = 15 * 60;

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

/** Control Plane endpoint that mints a short-lived Ed25519 JWT for the standalone publishing service. */
export const hostPublishTokenPath = "/v1/host/publish-token";

export const HostPublishTokenClaimsSchema = z.strictObject({
  tokenUse: z.literal(hostedAppPublishTokenAudience),
  iss: z.url().max(512),
  aud: z.literal(hostedAppPublishTokenAudience),
  sub: ControlPlaneAccountIdSchema,
  deploymentId: DeploymentIdSchema,
  maxApps: z.number().int().positive().max(1_000),
  iat: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  exp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type HostPublishTokenClaims = z.infer<typeof HostPublishTokenClaimsSchema>;

export const HostPublishTokenResponseSchema = z.discriminatedUnion("enabled", [
  z.object({
    enabled: z.literal(true),
    publishApiUrl: z.url().max(512),
    hostedAppsDomain: z.string().min(1).max(253),
    token: z
      .string()
      .min(32)
      .max(8_192)
      .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u),
    expiresAt: IsoDateTimeSchema,
    maxAppsPerAccount: z.number().int().positive(),
    maxArchiveBytes: z.number().int().positive(),
  }),
  z.object({
    enabled: z.literal(false),
  }),
]);
export type HostPublishTokenResponse = z.infer<typeof HostPublishTokenResponseSchema>;

/** Standalone Hosted Apps service routes (`publish.opensteerapp.com`). */
export const hostedAppCapabilitiesPath = "/v1/capabilities";
export const hostedAppsListPath = "/v1/apps";

export function hostedAppByAppIdPath(appId: string): string {
  return `/v1/apps/${encodeURIComponent(appId)}`;
}

export function hostedAppDeployPath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/deploy`;
}

export function hostedAppUploadPath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/upload`;
}

export function hostedAppCancelPath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/cancel`;
}

export function hostedAppLogsPath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/logs`;
}

export function hostedAppAccessGrantPath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/access`;
}

export function hostedAppAccessRevokePath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/access/revoke`;
}

export function hostedAppInternalAccountDeletePath(accountId: string): string {
  return `/internal/accounts/${encodeURIComponent(accountId)}`;
}

export function hostedAppShareLink(origin: string, accessId: string, mac: string): string {
  const url = new URL("/", origin);
  url.searchParams.set(hostedAppShareQueryParam, `${accessId}.${mac}`);
  return url.toString();
}

export const HostedAppAccessSummarySchema = z.object({
  accessId: AppAccessIdSchema,
  link: z.url().max(1_024),
  createdAt: IsoDateTimeSchema,
  lastUsedAt: IsoDateTimeSchema.nullable(),
  expiresAt: IsoDateTimeSchema.nullable(),
});
export type HostedAppAccessSummary = z.infer<typeof HostedAppAccessSummarySchema>;

export const HostedAppSummarySchema = z.object({
  hostedAppId: HostedAppIdSchema,
  appId: AppIdSchema,
  name: AppNameSchema,
  appKey: HostedAppKeySchema,
  kind: AppHostedKindSchema,
  status: AppHostedStatusSchema,
  url: z.url().max(1_024),
  /** What links serve. Changes only once a new version answered a request (or static files landed in R2). */
  live: AppHostedLiveSchema.nullable(),
  /** A deploy still running; the publishing service owns it, so the Host only follows it. */
  operation: AppHostedOperationSchema.nullable(),
  /** The last deploy that did not go live, until the next one starts. */
  failure: AppHostedFailureSchema.nullable(),
  persistentData: z.boolean(),
  envKeys: z.array(AppHostedEnvKeySchema).max(hostedAppMaxEnvVars),
  unsharedAt: IsoDateTimeSchema.nullable(),
  cleanupAt: IsoDateTimeSchema.nullable(),
  archivedAt: IsoDateTimeSchema.nullable(),
  updatedAt: IsoDateTimeSchema,
  access: z.array(HostedAppAccessSummarySchema).max(50),
});
export type HostedAppSummary = z.infer<typeof HostedAppSummarySchema>;

export const HostedAppCapabilitiesResponseSchema = z.object({
  enabled: z.boolean(),
  hostedAppsDomain: z.string().max(253).nullable(),
  maxAppsPerAccount: z.number().int().positive(),
  maxArchiveBytes: z.number().int().positive(),
  unsharedGraceDays: z.number().int().positive().optional(),
  idleArchiveDays: z.number().int().positive().optional(),
});
export type HostedAppCapabilitiesResponse = z.infer<typeof HostedAppCapabilitiesResponseSchema>;

export const DeployHostedAppMetadataSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("static"),
    appId: AppIdSchema,
    expectedHostedAppId: HostedAppIdSchema.optional(),
    name: AppNameSchema,
    sourceVersion: z.number().int().positive(),
    sourceSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  }),
  z.strictObject({
    kind: z.literal("server"),
    appId: AppIdSchema,
    expectedHostedAppId: HostedAppIdSchema.optional(),
    name: AppNameSchema,
    sourceVersion: z.number().int().positive(),
    sourceSha256: z.string().regex(/^[0-9a-f]{64}$/u),
    startCommand: z.string().trim().min(1).max(16_384),
    persistentData: z.boolean().optional(),
    env: AppHostedEnvPatchSchema.optional(),
  }),
]);
export type DeployHostedAppMetadata = z.infer<typeof DeployHostedAppMetadataSchema>;

export const HostedAppUploadRequestSchema = z.strictObject({
  hostedAppId: HostedAppIdSchema,
  sizeBytes: z.number().int().positive().max(hostedAppMaxArchiveBytes),
});
export const HostedAppUploadResponseSchema = z.strictObject({
  uploadId: z.uuid(),
  url: z.url(),
});
export const HostedAppDeployRequestSchema = z.strictObject({
  metadata: DeployHostedAppMetadataSchema,
  uploadId: z.uuid(),
});

export const RegisterHostedAppRequestSchema = z.strictObject({
  name: AppNameSchema,
  kind: AppHostedKindSchema,
});
export type RegisterHostedAppRequest = z.infer<typeof RegisterHostedAppRequestSchema>;

export const CancelHostedAppRequestSchema = z.strictObject({
  /** When true and nothing has ever gone live, remove the cloud record immediately upon cancel. */
  removeIfNeverLive: z.boolean().optional(),
});
export type CancelHostedAppRequest = z.infer<typeof CancelHostedAppRequestSchema>;

export const CancelHostedAppResponseSchema = z.object({
  cancelled: z.boolean(),
  removed: z.boolean(),
  hostedApp: HostedAppSummarySchema.nullable(),
});
export type CancelHostedAppResponse = z.infer<typeof CancelHostedAppResponseSchema>;

export const DeployHostedAppResponseSchema = z.object({
  hostedApp: HostedAppSummarySchema,
});
export type DeployHostedAppResponse = z.infer<typeof DeployHostedAppResponseSchema>;

export const ListHostedAppsResponseSchema = z.object({
  hostedApps: z.array(HostedAppSummarySchema).max(100),
});
export type ListHostedAppsResponse = z.infer<typeof ListHostedAppsResponseSchema>;

export const GetHostedAppResponseSchema = z.object({
  hostedApp: HostedAppSummarySchema,
});
export type GetHostedAppResponse = z.infer<typeof GetHostedAppResponseSchema>;

export const DeleteHostedAppResponseSchema = z.object({
  appId: AppIdSchema,
  deleted: z.literal(true),
});
export type DeleteHostedAppResponse = z.infer<typeof DeleteHostedAppResponseSchema>;

export const HostedAppLogsResponseSchema = z.object({
  hostedAppId: HostedAppIdSchema,
  appId: AppIdSchema,
  logs: z.string().max(128 * 1_024),
  truncated: z.boolean(),
});
export type HostedAppLogsResponse = z.infer<typeof HostedAppLogsResponseSchema>;

export const GrantHostedAppAccessRequestSchema = z.strictObject({
  accessId: AppAccessIdSchema,
  expiresAt: IsoDateTimeSchema.nullable().optional(),
});
export type GrantHostedAppAccessRequest = z.infer<typeof GrantHostedAppAccessRequestSchema>;

export const GrantHostedAppAccessResponseSchema = z.object({
  access: HostedAppAccessSummarySchema,
});
export type GrantHostedAppAccessResponse = z.infer<typeof GrantHostedAppAccessResponseSchema>;

export const RevokeHostedAppAccessRequestSchema = z.strictObject({
  accessId: AppAccessIdSchema.optional(),
});
export type RevokeHostedAppAccessRequest = z.infer<typeof RevokeHostedAppAccessRequestSchema>;

export const RevokeHostedAppAccessResponseSchema = z.object({
  revoked: z.number().int().min(0),
  hostedApp: HostedAppSummarySchema.nullable().optional(),
});
export type RevokeHostedAppAccessResponse = z.infer<typeof RevokeHostedAppAccessResponseSchema>;

const portableBinaries = new Set([
  "python",
  "python3",
  "node",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "bun",
  "deno",
  "uv",
  "ruby",
  "bundle",
  "go",
  "cargo",
  "java",
  "php",
  "uvicorn",
  "gunicorn",
  "flask",
  "streamlit",
]);

const localToolAbsolutePathPattern =
  /(^|[;&|]\s*|&&\s*|\|\|\s*)(?:\/opt\/homebrew\/bin|\/usr\/local\/bin|\/usr\/bin|\/Library\/Frameworks\/Python\.framework\/Versions\/[^/\s]+\/bin|\/Users\/[^/\s]+\/\.(?:pyenv|nvm|volta|local|asdf|mise|cargo|bun)\/[^\s]*?\/bin)\/([A-Za-z0-9._-]+)(?=\s|$)/gu;

/**
 * Rewrites macOS/developer-machine absolute interpreter paths (such as
 * `/opt/homebrew/bin/python3 -B server.py`) to portable PATH commands
 * (`python3 -B server.py`) when building a cloud Linux container.
 */
export function normalizePortableStartCommand(command: string): string {
  return command
    .trim()
    .replace(localToolAbsolutePathPattern, (match, prefix: string, bin: string) => {
      const normalizedBin = bin.replace(/^python3\.\d+$/u, "python3");
      if (!portableBinaries.has(normalizedBin)) {
        return match;
      }
      return `${prefix}${normalizedBin}`;
    });
}
