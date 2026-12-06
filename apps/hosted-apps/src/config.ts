import { z } from "zod";

export const HostedAppsRoleSchema = z.enum(["all", "edge", "publisher"]);
export type HostedAppsRole = z.infer<typeof HostedAppsRoleSchema>;

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOSTED_APPS_ROLE: HostedAppsRoleSchema.default("all"),
  HOSTED_APPS_HOST: z.string().trim().min(1).default("0.0.0.0"),
  HOSTED_APPS_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  HOSTED_APPS_DATABASE_URL: z.string().trim().min(1),
  HOSTED_APPS_DATABASE_MAX_CONNECTIONS: z.coerce.number().int().min(1).max(50).default(10),
  HOSTED_APPS_DOMAIN: z.string().trim().min(1).max(253),
  HOSTED_APPS_SCHEME: z.enum(["https", "http"]).default("https"),
  HOSTED_APPS_PUBLISH_HOST: z.string().trim().min(1).max(253).optional(),
  /** AES-256-GCM key (32 bytes base64url) for edge-auth & share-link HMAC secrets. */
  HOSTED_APPS_EDGE_SECRET_KEY: z.string().trim().min(43),
  /** Separate AES-256-GCM key for user runtime env vars (omitted on `edge`-only replicas). */
  HOSTED_APPS_ENV_SECRET_KEY: z.string().trim().min(43).optional(),
  /** Account service public origin (JWT `iss`) + Ed25519 public key PEM for verifying Host publish tokens. */
  HOSTED_APPS_ACCOUNT_ISSUER: z.url().optional(),
  HOSTED_APPS_TOKEN_PUBLIC_KEY_PEM: z.string().trim().min(1).optional(),
  /** Shared internal bearer secret used by AccountDeletionService (`DELETE /internal/accounts/:id`). */
  HOSTED_APPS_INTERNAL_TOKEN: z.string().trim().min(16).optional(),
  /** Cloudflare R2 / S3 object storage for static bundles and server source archives. */
  HOSTED_APPS_R2_ENDPOINT: z.url(),
  HOSTED_APPS_R2_STATIC_BUCKET: z.string().trim().min(1),
  HOSTED_APPS_R2_ARCHIVE_BUCKET: z.string().trim().min(1).optional(),
  HOSTED_APPS_R2_REGION: z.string().trim().min(1).default("auto"),
  HOSTED_APPS_R2_ACCESS_KEY_ID: z.string().trim().min(1),
  HOSTED_APPS_R2_SECRET_ACCESS_KEY: z.string().trim().min(1),
  /** Fly.io tenant org + networking (required for the publisher). */
  HOSTED_APPS_FLY_API_TOKEN: z.string().trim().min(1).optional(),
  HOSTED_APPS_FLY_ORG: z.string().trim().min(1).optional(),
  HOSTED_APPS_FLY_REGION: z.string().trim().min(1).default("iad"),
  HOSTED_APPS_FLY_EDGE_NETWORK: z.string().trim().min(1).default("opensteer-edge"),
  HOSTED_APPS_REGISTRY_PREFIX: z.string().trim().min(1).default("registry.fly.io"),
  HOSTED_APPS_PROXY_IMAGE: z.string().trim().min(1).optional(),
  HOSTED_APPS_BUILDKIT_HOST: z.string().trim().min(1).optional(),
  /** Configurable lifecycle policies & concurrency. */
  HOSTED_APPS_MAX_CONCURRENT_BUILDS: z.coerce.number().int().min(1).max(32).default(4),
  HOSTED_APPS_UNSHARED_GRACE_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  HOSTED_APPS_IDLE_ARCHIVE_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  HOSTED_APPS_RECONCILE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .default(15 * 60 * 1_000),
});

export type HostedAppsConfig = z.infer<typeof EnvSchema>;

export function parseHostedAppsConfig(
  env: Readonly<Record<string, string | undefined>>,
): HostedAppsConfig {
  const cfg = EnvSchema.parse(env);
  if (
    cfg.NODE_ENV === "production" &&
    (cfg.HOSTED_APPS_ROLE === "all" || cfg.HOSTED_APPS_SCHEME !== "https")
  ) {
    throw new Error("Hosted apps production requires isolated edge and publisher roles with HTTPS");
  }
  if (cfg.HOSTED_APPS_ROLE !== "edge") {
    if (
      !cfg.HOSTED_APPS_ACCOUNT_ISSUER ||
      !cfg.HOSTED_APPS_TOKEN_PUBLIC_KEY_PEM ||
      !cfg.HOSTED_APPS_INTERNAL_TOKEN ||
      !cfg.HOSTED_APPS_PUBLISH_HOST ||
      !cfg.HOSTED_APPS_ENV_SECRET_KEY ||
      !cfg.HOSTED_APPS_R2_ARCHIVE_BUCKET ||
      !cfg.HOSTED_APPS_FLY_API_TOKEN ||
      !cfg.HOSTED_APPS_FLY_ORG ||
      !cfg.HOSTED_APPS_PROXY_IMAGE ||
      !cfg.HOSTED_APPS_BUILDKIT_HOST
    ) {
      throw new Error(
        "The hosted apps publisher requires Account authorization, an archive bucket, and the isolated Fly and BuildKit configuration",
      );
    }
    if (cfg.HOSTED_APPS_R2_ARCHIVE_BUCKET === cfg.HOSTED_APPS_R2_STATIC_BUCKET) {
      throw new Error("Static files and source archives must use separate buckets");
    }
  }
  return cfg;
}
