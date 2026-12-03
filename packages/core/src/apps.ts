import { ComputerFolderSchema } from "./personal.js";
import { z } from "zod";
import { RunnerIdSchema, ThreadIdSchema } from "./ids.js";

export const appMaxBytes = 5 * 1_024 * 1_024;
export const AppIdSchema = z.string().regex(/^app_[0-9a-f-]{36}$/u);
export const AppHostedDeploymentIdSchema = z.string().regex(/^had_[0-9a-f-]{36}$/u);
export type AppHostedDeploymentId = z.infer<typeof AppHostedDeploymentIdSchema>;
export const AppHostedStateSchema = z.enum(["deploying", "running", "stopped", "failed"]);
export type AppHostedState = z.infer<typeof AppHostedStateSchema>;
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
export const AppHostedViewSchema = z.object({
  deploymentId: AppHostedDeploymentIdSchema,
  state: AppHostedStateSchema,
  url: z.url().max(1_024),
  sourceVersion: z.number().int().positive(),
  persistentData: z.boolean(),
  envKeys: z.array(AppHostedEnvKeySchema).max(hostedAppMaxEnvVars),
  lastError: z.string().max(2_000).nullable(),
  deployedAt: z.iso.datetime({ offset: true }).nullable(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type AppHostedView = z.infer<typeof AppHostedViewSchema>;

export const AppServerSpecSchema = z.strictObject({
  folder: ComputerFolderSchema,
  command: z.string().min(1).max(16_384),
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
    .describe("HTML file or server folder relative to Agent home, without traversal."),
  name: AppNameSchema,
  appId: AppIdSchema.optional().describe("App ID from app_list or app_publish."),
  start: z
    .string()
    .trim()
    .min(1)
    .max(16384)
    .optional()
    .describe("Hosting-computer shell command; the server reads PORT from its environment."),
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
 * Who other than the person may open an app, for the person's own session: whether this Home has
 * an address other people can reach, and the live entries.
 */
export const AppAccessViewSchema = z.object({
  available: z.boolean(),
  /** Whether this Home can host server apps in Opensteer's cloud to share them. */
  hostedAvailable: z.boolean().optional(),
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
export const AppListItemSchema = AppSchema.omit({ server: true, createdAt: true, access: true });
export type AppListItem = z.infer<typeof AppListItemSchema>;
