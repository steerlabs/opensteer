import { createPrivateKey, X509Certificate } from "node:crypto";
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
  /** For rolling migration from the original Account only. Shared internal bearer secret used by AccountDeletionService (`DELETE /internal/accounts/:id`). */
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
  HOSTED_APPS_BUILDKIT_HOST: z.string().trim().min(1).optional(),
  /** Inline PEMs for the publisher's private BuildKit connection. */
  HOSTED_APPS_BUILDKIT_TLS_CA_CERT: z.string().trim().min(1).optional(),
  HOSTED_APPS_BUILDKIT_TLS_CERT: z.string().trim().min(1).optional(),
  HOSTED_APPS_BUILDKIT_TLS_KEY: z.string().trim().min(1).optional(),
  HOSTED_APPS_BUILDKIT_TLS_SERVER_NAME: z.string().trim().min(1).optional(),
  /** Configurable lifecycle policies & concurrency. */
  HOSTED_APPS_MAX_CONCURRENT_BUILDS: z.coerce.number().int().min(1).max(32).default(4),
  HOSTED_APPS_UNSHARED_GRACE_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  HOSTED_APPS_RECONCILE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(10_000)
    .default(15 * 60 * 1_000),
});

export interface BuildkitTlsConfig {
  readonly caCert: string;
  readonly cert: string;
  readonly key: string;
  readonly serverName?: string;
}

export type HostedAppsConfig = ReturnType<typeof parseHostedAppsConfig>;

export function parseHostedAppsConfig(env: Readonly<Record<string, string | undefined>>) {
  const {
    HOSTED_APPS_BUILDKIT_TLS_CA_CERT: caCert,
    HOSTED_APPS_BUILDKIT_TLS_CERT: cert,
    HOSTED_APPS_BUILDKIT_TLS_KEY: key,
    HOSTED_APPS_BUILDKIT_TLS_SERVER_NAME: serverName,
    ...cfg
  } = EnvSchema.parse(env);
  let buildkitTls: BuildkitTlsConfig | undefined;
  if (caCert || cert || key || serverName) {
    if (!caCert || !cert || !key) {
      throw new Error(
        "BuildKit TLS requires the CA certificate, client certificate and client key together",
      );
    }
    let parsedHost: URL;
    try {
      parsedHost = new URL(cfg.HOSTED_APPS_BUILDKIT_HOST ?? "");
    } catch {
      throw new Error("BuildKit TLS requires a valid tcp:// BuildKit host URL");
    }
    const port = Number(parsedHost.port);
    if (
      parsedHost.protocol !== "tcp:" ||
      !parsedHost.hostname ||
      !parsedHost.port ||
      !/^\d+$/u.test(parsedHost.port) ||
      port < 1 ||
      port > 65535 ||
      parsedHost.username !== "" ||
      parsedHost.password !== "" ||
      parsedHost.pathname !== "" ||
      parsedHost.search !== "" ||
      parsedHost.hash !== ""
    ) {
      throw new Error("BuildKit TLS requires a tcp://host:port BuildKit host");
    }
    let clientCert: X509Certificate;
    let clientKey: ReturnType<typeof createPrivateKey>;
    try {
      new X509Certificate(caCert);
      clientCert = new X509Certificate(cert);
      clientKey = createPrivateKey(key);
    } catch {
      throw new Error("BuildKit TLS credentials must be valid PEM certificates and private key");
    }
    if (!clientCert.checkPrivateKey(clientKey)) {
      throw new Error("BuildKit TLS client certificate does not match client private key");
    }
    buildkitTls = { caCert, cert, key, ...(serverName ? { serverName } : {}) };
  }
  if (
    cfg.NODE_ENV === "production" &&
    (cfg.HOSTED_APPS_ROLE === "all" || cfg.HOSTED_APPS_SCHEME !== "https")
  ) {
    throw new Error("Hosted apps production requires isolated edge and publisher roles with HTTPS");
  }
  if (cfg.HOSTED_APPS_ROLE !== "edge") {
    if (
      !cfg.HOSTED_APPS_ACCOUNT_ISSUER ||
      !cfg.HOSTED_APPS_PUBLISH_HOST ||
      !cfg.HOSTED_APPS_ENV_SECRET_KEY ||
      !cfg.HOSTED_APPS_R2_ARCHIVE_BUCKET ||
      !cfg.HOSTED_APPS_FLY_API_TOKEN ||
      !cfg.HOSTED_APPS_FLY_ORG ||
      !cfg.HOSTED_APPS_BUILDKIT_HOST
    ) {
      throw new Error(
        "The hosted apps publisher requires Account authorization, an archive bucket, and the isolated Fly and BuildKit configuration",
      );
    }
    if (
      cfg.NODE_ENV === "production" &&
      new URL(cfg.HOSTED_APPS_ACCOUNT_ISSUER).protocol !== "https:"
    ) {
      throw new Error("The production Account issuer must use HTTPS");
    }
    if (cfg.HOSTED_APPS_R2_ARCHIVE_BUCKET === cfg.HOSTED_APPS_R2_STATIC_BUCKET) {
      throw new Error("Static files and source archives must use separate buckets");
    }
  }
  return { ...cfg, buildkitTls };
}
