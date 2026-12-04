import {
  AppAccessIdSchema,
  AppHostedEnvKeySchema,
  AppHostedEnvPatchSchema,
  AppHostedFailureSchema,
  AppHostedLiveSchema,
  AppHostedOperationSchema,
  AppIdSchema,
  AppNameSchema,
  hostedAppMaxEnvVars,
} from "@opensteer/core";
import { z } from "zod";
import { prefixedIdSchema } from "./account-id.js";

export const HostedAppIdSchema = prefixedIdSchema("had").brand<"HostedAppId">();
export type HostedAppId = z.infer<typeof HostedAppIdSchema>;

export const HostedAppKeySchema = z
  .string()
  .regex(/^[a-z0-9]{16,48}$/u)
  .brand<"HostedAppKey">();
export type HostedAppKey = z.infer<typeof HostedAppKeySchema>;

export const hostedAppMaxArchiveBytes = 50 * 1_024 * 1_024;
export const hostedAppMaxDeployMetaBytes = 128 * 1_024;
export const hostedAppDefaultMaxAppsPerAccount = 20;
export const hostedAppShareQueryParam = "opensteer-share";
export const hostedAppDeployContentType = "application/vnd.opensteer.hosted-app-deploy+bin";

const IsoDateTimeSchema = z.iso.datetime({ offset: true });

export const hostedAppCapabilitiesPath = "/v1/host/hosted-apps/capabilities";
/** Accepts a source archive and starts a deploy; it answers before the build does. */
export const hostedAppDeployPath = "/v1/host/hosted-apps/deploy";
export const hostedAppsListPath = "/v1/host/hosted-apps";

export function hostedAppByAppIdPath(appId: string): string {
  return `/v1/host/hosted-apps/${encodeURIComponent(appId)}`;
}

export function hostedAppLogsPath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/logs`;
}

export function hostedAppAccessGrantPath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/access/grant`;
}

export function hostedAppAccessRevokePath(appId: string): string {
  return `${hostedAppByAppIdPath(appId)}/access/revoke`;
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
  url: z.url().max(1_024),
  /** What links serve. Changes only once a new version answered a request. */
  live: AppHostedLiveSchema.nullable(),
  /** A deploy still running; the cloud owns it, so the Host only follows it. */
  operation: AppHostedOperationSchema.nullable(),
  /** The last deploy that did not go live, until the next one starts. */
  failure: AppHostedFailureSchema.nullable(),
  persistentData: z.boolean(),
  envKeys: z.array(AppHostedEnvKeySchema).max(hostedAppMaxEnvVars),
  updatedAt: IsoDateTimeSchema,
  access: z.array(HostedAppAccessSummarySchema).max(50),
});
export type HostedAppSummary = z.infer<typeof HostedAppSummarySchema>;

export const HostedAppCapabilitiesResponseSchema = z.object({
  enabled: z.boolean(),
  hostedAppsDomain: z.string().max(253).nullable(),
  maxAppsPerAccount: z.number().int().positive(),
  maxArchiveBytes: z.number().int().positive(),
});
export type HostedAppCapabilitiesResponse = z.infer<typeof HostedAppCapabilitiesResponseSchema>;

export const DeployHostedAppMetadataSchema = z.strictObject({
  appId: AppIdSchema,
  /** The registered cloud record this deploy expects to update; prevents resurrecting a deleted row. */
  expectedHostedAppId: HostedAppIdSchema.optional(),
  name: AppNameSchema,
  sourceVersion: z.number().int().positive(),
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  startCommand: z.string().trim().min(1).max(16_384),
  persistentData: z.boolean().optional(),
  /** Changes to the saved environment: a value sets a key, null removes it, others stay. */
  env: AppHostedEnvPatchSchema.optional(),
});
export type DeployHostedAppMetadata = z.infer<typeof DeployHostedAppMetadataSchema>;

/**
 * Gives an app its cloud record (its address and share-link secret) without deploying it, so a
 * link can be made at once while the first deploy is still on its way. `PUT` on the app's path.
 */
export const RegisterHostedAppRequestSchema = z.strictObject({
  name: AppNameSchema,
});
export type RegisterHostedAppRequest = z.infer<typeof RegisterHostedAppRequestSchema>;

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
});
export type RevokeHostedAppAccessResponse = z.infer<typeof RevokeHostedAppAccessResponseSchema>;

/**
 * Encodes a hosted-app deploy request as a length-prefixed binary envelope:
 * [4-byte big-endian uint32 metadata JSON byte length][UTF-8 metadata JSON][raw .tar.gz bytes].
 * Avoids 33% base64 bloat on source archives while keeping env secrets out of HTTP headers.
 */
export function encodeHostedAppDeployBody(
  metadataInput: DeployHostedAppMetadata,
  archive: Uint8Array,
): Uint8Array {
  const metadata = DeployHostedAppMetadataSchema.parse(metadataInput);
  const metaBytes = new TextEncoder().encode(JSON.stringify(metadata));
  if (metaBytes.byteLength > hostedAppMaxDeployMetaBytes) {
    throw new RangeError("Hosted app deploy metadata exceeds limit");
  }
  if (archive.byteLength === 0 || archive.byteLength > hostedAppMaxArchiveBytes) {
    throw new RangeError("Hosted app archive size is out of bounds");
  }
  const output = new Uint8Array(4 + metaBytes.byteLength + archive.byteLength);
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength);
  view.setUint32(0, metaBytes.byteLength, false);
  output.set(metaBytes, 4);
  output.set(archive, 4 + metaBytes.byteLength);
  return output;
}

export function decodeHostedAppDeployBody(payload: Uint8Array): {
  readonly metadata: DeployHostedAppMetadata;
  readonly archive: Uint8Array;
} {
  if (payload.byteLength < 5) {
    throw new Error("Hosted app deploy payload is truncated");
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const metaLength = view.getUint32(0, false);
  if (metaLength === 0 || metaLength > hostedAppMaxDeployMetaBytes) {
    throw new Error("Hosted app deploy metadata length is invalid");
  }
  const archiveOffset = 4 + metaLength;
  if (archiveOffset >= payload.byteLength) {
    throw new Error("Hosted app deploy payload is missing archive bytes");
  }
  const archive = payload.subarray(archiveOffset);
  if (archive.byteLength > hostedAppMaxArchiveBytes) {
    throw new Error("Hosted app archive exceeds size limit");
  }
  const metadataJson = new TextDecoder("utf-8", { fatal: true }).decode(
    payload.subarray(4, archiveOffset),
  );
  const metadata = DeployHostedAppMetadataSchema.parse(JSON.parse(metadataJson));
  return { metadata, archive };
}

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
