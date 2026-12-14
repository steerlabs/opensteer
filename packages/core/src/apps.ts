import { ComputerFolderSchema } from "./personal.js";
import { z } from "zod";
import { RunnerIdSchema, ThreadIdSchema } from "./ids.js";

export const appMaxBytes = 5 * 1_024 * 1_024;
export const appBundleMaxBytes = 20 * 1_024 * 1_024;
export const appBundleMaxFiles = 500;
export const appBundleMaxFileBytes = 5 * 1_024 * 1_024;
export const appKvMaxKeysPerApp = 200;
export const appKvMaxValueBytes = 32 * 1_024;
export const appKvMaxBytesPerApp = 2 * 1_024 * 1_024;
export const appKvMaxBytesPerOwner = 25 * 1_024 * 1_024;
export const AppKvKeySchema = z.string().regex(/^[A-Za-z0-9._:/-]{1,200}$/u);
export const AppIdSchema = z.string().regex(/^app_[0-9a-f-]{36}$/u);
export const AppHostedDeploymentIdSchema = z.string().regex(/^had_[0-9a-f-]{36}$/u);
export type AppHostedDeploymentId = z.infer<typeof AppHostedDeploymentIdSchema>;
export const AppHostedKindSchema = z.enum(["static", "server"]);
export type AppHostedKind = z.infer<typeof AppHostedKindSchema>;
export const AppHostedStatusSchema = z.enum(["draft", "live", "unshared", "archived"]);
export type AppHostedStatus = z.infer<typeof AppHostedStatusSchema>;
/**
 * Where a cloud deploy is. The Host packages and uploads the app; Opensteer's cloud then
 * builds (for server apps), starts, and checks that it answers a request before it is live.
 */
export const AppHostedStageSchema = z.enum([
  "packaging",
  "uploading",
  "building",
  "starting",
  "checking",
]);
export type AppHostedStage = z.infer<typeof AppHostedStageSchema>;
export const hostedAppMaxFailureMessageBytes = 4_000;
export const hostedAppMaxEnvVars = 64;
export const hostedAppMaxEnvValueBytes = 16_384;
export const hostedAppMaxEnvTotalBytes = 65_536;
export const AppHostedEnvKeySchema = z
  .string()
  .regex(/^[A-Z_][A-Z0-9_]{0,127}$/u, "Use uppercase letters, digits, and underscores")
  .refine((key) => !isReservedHostedAppEnvKey(key), {
    message: "Environment variable name is reserved by the hosted app runtime",
  });
const reservedHostedAppEnvKeys = new Set([
  "PORT",
  "HOST",
  "DATA_DIR",
  "PATH",
  "HOME",
  "OPENSTEER_EDGE_SECRET",
  "OPENSTEER_PUBLIC_PORT",
  "OPENSTEER_PUBLIC_BIND",
  "OPENSTEER_APP_PORT",
  "OPENSTEER_APP_COMMAND",
  "OPENSTEER_DATA_DIR",
]);
export function isReservedHostedAppEnvKey(key: string): boolean {
  return reservedHostedAppEnvKeys.has(key);
}
export const AppHostedEnvSchema = z
  .record(AppHostedEnvKeySchema, z.string().max(hostedAppMaxEnvValueBytes))
  .refine((env) => Object.keys(env).length <= hostedAppMaxEnvVars, {
    message: `At most ${hostedAppMaxEnvVars} environment variables are allowed`,
  })
  .refine(
    (env) => {
      let total = 0;
      for (const [key, value] of Object.entries(env)) {
        total += key.length + value.length;
        if (total > hostedAppMaxEnvTotalBytes) return false;
      }
      return true;
    },
    { message: "Hosted app environment exceeds 64 KiB limit" },
  );
export type AppHostedEnv = z.infer<typeof AppHostedEnvSchema>;
/** The version a cloud copy serves to its links: it changes only once a new one answered. */
export const AppHostedLiveSchema = z.object({
  sourceVersion: z.number().int().positive(),
  deployedAt: z.iso.datetime({ offset: true }),
});
export type AppHostedLive = z.infer<typeof AppHostedLiveSchema>;
/** A deploy that has not finished. Whatever is live keeps serving meanwhile. */
export const AppHostedOperationSchema = z.object({
  stage: AppHostedStageSchema,
  sourceVersion: z.number().int().positive(),
  startedAt: z.iso.datetime({ offset: true }),
  cancelling: z.boolean().optional(),
});
export type AppHostedOperation = z.infer<typeof AppHostedOperationSchema>;
/** The last deploy that did not go live, until another one starts. */
export const AppHostedFailureSchema = z.object({
  stage: AppHostedStageSchema,
  sourceVersion: z.number().int().positive(),
  message: z.string().max(hostedAppMaxFailureMessageBytes),
  at: z.iso.datetime({ offset: true }),
});
export type AppHostedFailure = z.infer<typeof AppHostedFailureSchema>;
/** Changes to a cloud copy's environment: a value sets a key, null removes it, others stay. */
export const AppHostedEnvPatchSchema = z
  .record(AppHostedEnvKeySchema, z.string().max(hostedAppMaxEnvValueBytes).nullable())
  .refine((env) => Object.keys(env).length <= hostedAppMaxEnvVars, {
    message: `At most ${hostedAppMaxEnvVars} environment variables are allowed`,
  });
export type AppHostedEnvPatch = z.infer<typeof AppHostedEnvPatchSchema>;
/** Applies an environment patch, refusing a result over the limits. */
export function applyHostedAppEnvPatch(
  current: Readonly<Record<string, string>>,
  patch: AppHostedEnvPatch | undefined,
): AppHostedEnv {
  const next: Record<string, string> = { ...current };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return AppHostedEnvSchema.parse(next);
}
export const AppReleaseIdSchema = z.string().regex(/^hdp_[0-9a-f-]{36}$/u);
export const AppReleaseSchema = z.object({
  id: AppReleaseIdSchema,
  sourceVersion: z.number().int().positive(),
  kind: AppHostedKindSchema,
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  persistentData: z.boolean(),
});
/** One bounded command on the exact release the maintainer inspected. */
export const AppHostedCommandSchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((s) => !s.includes("\0"));
export const AppHostedExecSchema = z.strictObject({
  expectedReleaseId: AppReleaseIdSchema,
  command: AppHostedCommandSchema.describe(
    "Shell command on the live server. Can access app data and secrets. Never include credentials.",
  ),
  timeoutSeconds: z.number().int().min(1).max(30).optional(),
});
export const AppHostedExecResultSchema = z.object({
  releaseId: AppReleaseIdSchema,
  exitCode: z.number().int(),
  stdout: z.string().max(8192),
  stderr: z.string().max(8192),
  truncated: z.boolean(),
});

export const AppHostedHealthSchema = z.enum([
  "ready",
  "sleeping",
  "starting",
  "unhealthy",
  "unknown",
]);
export type AppHostedHealth = z.infer<typeof AppHostedHealthSchema>;
export const AppHostedReleasesSchema = z.object({
  preview: z
    .object({
      operationId: z.uuid(),
      sourceVersion: z.number().int().positive(),
      state: z.enum(["checking", "verified", "failed"]),
    })
    .optional(),
  current: AppReleaseSchema.nullable(),
  previous: AppReleaseSchema.nullable(),
  hasVolume: z.boolean(),
});
export const AppReuseReleaseSchema = z.strictObject({
  id: AppReleaseIdSchema,
  expectedCurrentId: AppReleaseIdSchema,
});
export const AppHostedViewSchema = z.object({
  releases: AppHostedReleasesSchema.optional(),
  deploymentId: AppHostedDeploymentIdSchema,
  kind: AppHostedKindSchema.optional(),
  status: AppHostedStatusSchema.optional(),
  url: z.url().max(1_024),
  live: AppHostedLiveSchema.nullable(),
  operation: AppHostedOperationSchema.nullable(),
  failure: AppHostedFailureSchema.nullable(),
  persistentData: z.boolean(),
  envKeys: z.array(AppHostedEnvKeySchema).max(hostedAppMaxEnvVars),
  unsharedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  cleanupAt: z.iso.datetime({ offset: true }).nullable().optional(),
  archivedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type AppHostedView = z.infer<typeof AppHostedViewSchema>;

export const AppBundleFileSchema = z.strictObject({
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  sizeBytes: z.number().int().nonnegative().max(appBundleMaxFileBytes),
  contentType: z.string().min(1).max(160),
});
export type AppBundleFile = z.infer<typeof AppBundleFileSchema>;
export const AppBundleManifestSchema = z.record(z.string().min(1).max(512), AppBundleFileSchema);
export type AppBundleManifest = z.infer<typeof AppBundleManifestSchema>;

export const AppVersionSummarySchema = z.object({
  version: z.number().int().positive(),
  kind: z.enum(["html", "server"]),
  fileCount: z.number().int().positive().optional(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  active: z.boolean(),
});
export type AppVersionSummary = z.infer<typeof AppVersionSummarySchema>;

export const AppServerPrepareSchema = z.string().trim().min(1).max(16_384);
export const AppMcpPathSchema = z
  .string()
  .max(4096)
  .regex(/^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/u)
  .refine((path) => !path.split("/").some((part) => part === "." || part === ".."));

export const AppServerSpecSchema = z.strictObject({
  folder: ComputerFolderSchema,
  command: z.string().min(1).max(16_384),
  prepare: AppServerPrepareSchema.optional(),
  mcpPath: AppMcpPathSchema.optional(),
  page: z.literal(false).optional(),
  pageSource: z.literal("pages").optional(),
  snapshotDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  sourceOnTarget: z.literal(true).optional(),
  persistentData: z.boolean().optional(),
});
export type AppServerSpec = z.infer<typeof AppServerSpecSchema>;

export function appFolderSegments(folder: string): string[] {
  const normalized = folder.replace(/^\.\//u, "");
  if (normalized === ".") return [];
  const segments = normalized.split("/");
  if (
    segments.some(
      (part) =>
        !part || part === "." || part === ".." || part.includes("\\") || part.includes("\0"),
    )
  )
    throw new Error("Use a folder-relative path without traversal");
  return segments;
}

export const AppNameSchema = z.string().trim().min(1).max(160);
export type AppId = z.infer<typeof AppIdSchema>;
export const AppPublishInputSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(4096)
    .describe("HTML file, static bundle folder or server folder, relative to Agent home."),
  name: AppNameSchema,
  appId: AppIdSchema.optional(),
  static: z
    .boolean()
    .optional()
    .describe("A static folder with index.html; no server, not combinable with start."),
  start: z
    .string()
    .trim()
    .min(1)
    .max(16384)
    .optional()
    .describe("Shell command on the hosting computer. The server reads PORT from its environment."),
  persistentData: z
    .boolean()
    .optional()
    .describe("Set true to keep the hosted server's ./data on a persistent volume."),
});
export type AppPublishInput = z.infer<typeof AppPublishInputSchema>;
/** One entry of an app's access list. */
export const AppAccessIdSchema = z.uuid();
/** The most live entries one app's access list holds. */
export const appAccessLimit = 50;
/** Who granted an entry, as the person reads it. */
export const AppAccessGrantorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("person") }),
  z.object({ kind: z.literal("your-own-agent") }),
  z.object({ kind: z.literal("automation") }),
]);
export type AppAccessGrantor = z.infer<typeof AppAccessGrantorSchema>;
/** One live entry of an app's access list, with its link: the person's alone to read. */
export const AppAccessEntrySchema = z.object({
  accessId: AppAccessIdSchema,
  kind: z.literal("link"),
  link: z.url().max(1_024),
  createdAt: z.iso.datetime({ offset: true }),
  grantedBy: AppAccessGrantorSchema,
  lastUsedAt: z.iso.datetime({ offset: true }).nullable(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});
export type AppAccessEntry = z.infer<typeof AppAccessEntrySchema>;
/**
 * What keeps a Home from publishing to Opensteer's cloud: the Home is not signed in to an
 * Opensteer Account (or the Account no longer accepts it), or Opensteer's cloud is off or out of
 * reach.
 */
export const AppHostedBlockerSchema = z.enum(["signed-out", "unavailable"]);
export type AppHostedBlocker = z.infer<typeof AppHostedBlockerSchema>;
/**
 * Who other than the person may open an app, for the person's own session: whether this Home has
 * an address other people can reach, and the live entries.
 */
export const AppAccessViewSchema = z.object({
  available: z.boolean(),
  /** Whether this Home can host server apps in Opensteer's cloud to share them. */
  hostedAvailable: z.boolean().optional(),
  /** Why `hostedAvailable` is false; absent when it is true. */
  hostedBlocker: AppHostedBlockerSchema.optional(),
  entries: z.array(AppAccessEntrySchema).max(appAccessLimit),
});
export type AppAccessView = z.infer<typeof AppAccessViewSchema>;
export const AppStateSchema = z.enum(["running", "stopped", "failed", "offline"]);
export const AppServerSchema = z.strictObject({
  desiredState: z.enum(["running", "stopped"]),
  state: AppStateSchema,
  port: z.number().int().min(49152).max(65535),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  lastError: z.string().max(2000).nullable(),
  persistentData: z.boolean().optional(),
});
export type AppServer = z.infer<typeof AppServerSchema>;
export const AppSchema = z.strictObject({
  appId: AppIdSchema,
  name: AppNameSchema,
  kind: z.enum(["html", "server"]),
  state: AppStateSchema,
  localUrl: z.string().optional(),
  folder: z.string().max(4096).optional(),
  start: z.string().max(16384).optional(),
  computerId: RunnerIdSchema,
  taskId: ThreadIdSchema.nullable(),
  version: z.number().int().positive(),
  /** Highest published version when active version was rolled back; omitted otherwise. */
  latestVersion: z.number().int().positive().optional(),
  /** Number of files in a static bundle version; omitted for single-file HTML and servers. */
  bundleFileCount: z.number().int().positive().optional(),
  server: AppServerSchema.nullable(),
  /** Cloud-hosted deployment of a server app, when deployed to Opensteer's cloud. */
  hosted: AppHostedViewSchema.nullable().optional(),
  /**
   * Whether anyone other than the person may open it now (a live entry of its access list). Every
   * Home that knows sharing says it; one from before says nothing.
   */
  shared: z.boolean().optional(),
  /** Only in the person's own reads (`apps.get`, `apps.view`, `apps.list`). */
  access: AppAccessViewSchema.optional(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type App = z.infer<typeof AppSchema>;
export const AppListItemSchema = AppSchema.omit({
  server: true,
  createdAt: true,
  access: true,
});
export type AppListItem = z.infer<typeof AppListItemSchema>;
