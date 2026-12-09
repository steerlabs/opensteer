import { createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { openSync, closeSync, fstatSync, readFileSync, constants } from "node:fs";
import { isBareOrigin, refused } from "@opensteer/core";
import {
  BrowserPoolNetworkCidrSchema,
  CloudComputerHostnameSchema,
  defaultBrowserPoolAdminPort,
} from "@opensteer/control-plane-protocol";
import { validateCloudComputerAppsDomain } from "@opensteer/control-plane-protocol/app-host-domain";
import { heartbeatUrl } from "@opensteer/shared/heartbeat";
import { z } from "zod";

const zoneIdSchema = z.string().regex(/^[a-f0-9]{32}$/u);

const envSchema = z.object({
  OPENSTEER_ACCOUNT_URL: z.url({ protocol: /^https$/u }).refine(isBareOrigin),
  OPENSTEER_HOME_CLOUDFLARE_ZONE_ID: zoneIdSchema,
  // Account's OPENSTEER_CLOUD_COMPUTER_DOMAIN: the only names in the zone this provisioner touches.
  OPENSTEER_HOME_CLOUD_COMPUTER_DOMAIN: CloudComputerHostnameSchema.max(214),
  // Optional separate base domain and zone for wildcard app records (*.<home-label>.<domain>).
  OPENSTEER_HOME_APPS_DOMAIN: CloudComputerHostnameSchema.max(186).optional(),
  OPENSTEER_HOME_APPS_DOMAIN_TRIAL: z.enum(["0", "1"]).default("0"),
  OPENSTEER_HOME_APPS_CLOUDFLARE_ZONE_ID: zoneIdSchema.optional(),
  // Optional old apps domain and zone kept in the managed sweep during a domain cutover.
  OPENSTEER_HOME_RETIRING_APPS_DOMAIN: CloudComputerHostnameSchema.max(186).optional(),
  OPENSTEER_HOME_RETIRING_APPS_CLOUDFLARE_ZONE_ID: zoneIdSchema.optional(),
  OPENSTEER_HOME_INTERVAL_MS: integer(1_000, 300_000).default(10_000),
  OPENSTEER_HOME_REQUEST_TIMEOUT_MS: integer(100, 60_000).default(15_000),
  OPENSTEER_HOME_ACTION_TIMEOUT_MS: integer(1_000, 600_000).default(90_000),
  OPENSTEER_HOME_READINESS_TIMEOUT_MS: integer(1_000, 3_600_000).default(600_000),
  OPENSTEER_HOME_PROVISIONER_REPLICAS: z.literal("1").default("1"),
  OPENSTEER_HOME_ORPHAN_GRACE_MS: integer(60_000, 86_400_000).default(300_000),
  OPENSTEER_HOME_CONCURRENCY: integer(1, 16).default(4),
});

const googleProject = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u;
const googleName = z.string().regex(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u);
const googleSchema = z.object({
  OPENSTEER_HOME_GCP_PROJECT: z.string().regex(googleProject),
  OPENSTEER_HOME_GCP_ZONE: z
    .string()
    .regex(/^[a-z]+(?:-[a-z]+)*[0-9]+-[a-z]$/u)
    .max(63),
  OPENSTEER_HOME_GCP_NETWORK: googleName,
  OPENSTEER_HOME_GCP_SUBNET: googleName,
  // 4 GiB: the Home's own VM, its browser being in the browser pool (deploy/home sizes from it).
  OPENSTEER_HOME_GCP_MACHINE_TYPE: googleName.default("e2-medium"),
  OPENSTEER_HOME_GCP_IMAGE: z
    .string()
    .regex(
      /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/global\/images\/(?:family\/)?[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u,
    )
    .default("projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64"),
  OPENSTEER_HOME_GCP_DISK_TYPE: z
    .enum(["pd-balanced", "pd-standard", "pd-ssd"])
    .default("pd-balanced"),
  OPENSTEER_HOME_GCP_DISK_SIZE_GB: integer(10, 65_536).default(30),
  // The snapshot schedule (a resource policy in the zone's region) on every Home's boot disk:
  // a Home's only copy is its disk (deploy/home-provisioner/google-compute.md).
  OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE: googleName,
});

const ipv4Cidr = z.string().regex(/^(?:\d{1,3}\.){3}\d{1,3}\/(?:[0-9]|[12][0-9]|3[0-2])$/u);

const poolDiskType = z.enum(["hyperdisk-balanced", "pd-ssd", "pd-balanced", "pd-standard"]);
export type PoolDiskType = z.infer<typeof poolDiskType>;

const poolSchema = z.object({
  // Each Home's firewall opens exactly this network (on the pool's two ports): private only.
  OPENSTEER_POOL_HOME_CIDR: BrowserPoolNetworkCidrSchema,
  OPENSTEER_POOL_PROVISIONER_CIDR: ipv4Cidr,
  // For a machine type that brings no Local SSD of its own (one named `…lssd` brings its own).
  OPENSTEER_POOL_LOCAL_SSD_COUNT: integer(1, 24).default(1),
  OPENSTEER_POOL_BOOT_DISK_SIZE_GB: integer(20, 65_536).default(40),
  // A pool host's disks are of a type its machine series takes: C4 takes Hyperdisk only, N2
  // Persistent Disk only. The defaults fit the default pool machine type (Account's).
  OPENSTEER_POOL_BOOT_DISK_TYPE: poolDiskType.default("hyperdisk-balanced"),
  OPENSTEER_POOL_PROFILE_DISK_TYPE: poolDiskType.default("hyperdisk-balanced"),
  OPENSTEER_POOL_ADMIN_PORT: integer(1, 65_535).default(defaultBrowserPoolAdminPort),
});

export interface PoolProvisionerConfig {
  readonly provisionerPrivateKey: KeyObject;
  readonly provisionerPublicKeySpki: string;
  readonly homeCidr: string;
  readonly provisionerCidr: string;
  readonly localSsdCount: number;
  readonly bootDiskSizeGb: number;
  readonly bootDiskType: PoolDiskType;
  readonly profileDiskType: PoolDiskType;
  readonly adminPort: number;
}

function integer(min: number, max: number) {
  return z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().min(min).max(max));
}

function readConfig<T>(schema: z.ZodType<T>, env: NodeJS.ProcessEnv) {
  const result = schema.safeParse(env);
  if (!result.success) {
    const names = result.error.issues.map((issue) => issue.path.join("."));
    throw refused("bad_request", `Missing or invalid configuration: ${names.join(", ")}`);
  }
  return result.data;
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  const google = readConfig(envSchema.extend(googleSchema.shape), env);
  const pool = loadPoolConfig(env);
  return {
    ...sharedConfig(google, env),
    project: google.OPENSTEER_HOME_GCP_PROJECT,
    zone: google.OPENSTEER_HOME_GCP_ZONE,
    network: google.OPENSTEER_HOME_GCP_NETWORK,
    subnet: google.OPENSTEER_HOME_GCP_SUBNET,
    diskType: google.OPENSTEER_HOME_GCP_DISK_TYPE,
    diskSizeGb: google.OPENSTEER_HOME_GCP_DISK_SIZE_GB,
    snapshotSchedule: google.OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE,
    region: google.OPENSTEER_HOME_GCP_ZONE,
    serverType: google.OPENSTEER_HOME_GCP_MACHINE_TYPE,
    image: google.OPENSTEER_HOME_GCP_IMAGE,
    pool,
  };
}

function sharedConfig(parsed: z.infer<typeof envSchema>, env: NodeJS.ProcessEnv) {
  if (parsed.OPENSTEER_HOME_APPS_CLOUDFLARE_ZONE_ID && !parsed.OPENSTEER_HOME_APPS_DOMAIN) {
    throw refused(
      "bad_request",
      "OPENSTEER_HOME_APPS_CLOUDFLARE_ZONE_ID requires OPENSTEER_HOME_APPS_DOMAIN",
    );
  }
  if (
    parsed.OPENSTEER_HOME_RETIRING_APPS_CLOUDFLARE_ZONE_ID &&
    !parsed.OPENSTEER_HOME_RETIRING_APPS_DOMAIN
  ) {
    throw refused(
      "bad_request",
      "OPENSTEER_HOME_RETIRING_APPS_CLOUDFLARE_ZONE_ID requires OPENSTEER_HOME_RETIRING_APPS_DOMAIN",
    );
  }
  const accountOrigin = new URL(parsed.OPENSTEER_ACCOUNT_URL);
  let appsDomainTrial = false;
  if (parsed.OPENSTEER_HOME_APPS_DOMAIN) {
    try {
      const checked = validateCloudComputerAppsDomain({
        appsDomain: parsed.OPENSTEER_HOME_APPS_DOMAIN,
        otherDomains: [accountOrigin.hostname, parsed.OPENSTEER_HOME_CLOUD_COMPUTER_DOMAIN],
        trial: parsed.OPENSTEER_HOME_APPS_DOMAIN_TRIAL === "1",
        envName: "OPENSTEER_HOME_APPS_DOMAIN",
        trialEnvName: "OPENSTEER_HOME_APPS_DOMAIN_TRIAL",
      });
      appsDomainTrial = checked.isTrial;
    } catch (error) {
      throw refused(
        "bad_request",
        error instanceof Error ? error.message : "Invalid OPENSTEER_HOME_APPS_DOMAIN",
      );
    }
  }
  const appsZone = parsed.OPENSTEER_HOME_APPS_DOMAIN
    ? {
        domain: parsed.OPENSTEER_HOME_APPS_DOMAIN,
        zoneId:
          parsed.OPENSTEER_HOME_APPS_CLOUDFLARE_ZONE_ID ?? parsed.OPENSTEER_HOME_CLOUDFLARE_ZONE_ID,
      }
    : undefined;
  const retiringAppsZone = parsed.OPENSTEER_HOME_RETIRING_APPS_DOMAIN
    ? {
        domain: parsed.OPENSTEER_HOME_RETIRING_APPS_DOMAIN,
        zoneId:
          parsed.OPENSTEER_HOME_RETIRING_APPS_CLOUDFLARE_ZONE_ID ??
          parsed.OPENSTEER_HOME_CLOUDFLARE_ZONE_ID,
      }
    : undefined;
  if (retiringAppsZone && appsZone && retiringAppsZone.domain === appsZone.domain) {
    throw refused(
      "bad_request",
      "OPENSTEER_HOME_RETIRING_APPS_DOMAIN must differ from OPENSTEER_HOME_APPS_DOMAIN",
    );
  }
  return {
    accountOrigin,
    cloudflareToken: readSecret(env, "OPENSTEER_HOME_CLOUDFLARE_TOKEN"),
    zoneId: parsed.OPENSTEER_HOME_CLOUDFLARE_ZONE_ID,
    domain: parsed.OPENSTEER_HOME_CLOUD_COMPUTER_DOMAIN,
    ...(appsZone ? { appsZone } : {}),
    appsDomainTrial,
    ...(retiringAppsZone ? { retiringAppsZone } : {}),
    intervalMs: parsed.OPENSTEER_HOME_INTERVAL_MS,
    timeoutMs: parsed.OPENSTEER_HOME_REQUEST_TIMEOUT_MS,
    actionTimeoutMs: parsed.OPENSTEER_HOME_ACTION_TIMEOUT_MS,
    readinessTimeoutMs: parsed.OPENSTEER_HOME_READINESS_TIMEOUT_MS,
    concurrency: parsed.OPENSTEER_HOME_CONCURRENCY,
    orphanGraceMs: parsed.OPENSTEER_HOME_ORPHAN_GRACE_MS,
    /** Sent a GET after each tick in which nothing failed (deploy/monitoring). */
    heartbeatUrl:
      env.OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL === undefined &&
      env.OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL_FILE === undefined
        ? undefined
        : provisionerHeartbeatUrl(readRawSecret(env, "OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL")),
  };
}

function provisionerHeartbeatUrl(value: string): URL | undefined {
  try {
    return heartbeatUrl(value);
  } catch {
    throw refused("bad_request", "Invalid OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL");
  }
}

function readRawSecret(env: NodeJS.ProcessEnv, name: string): string {
  const file = env[`${name}_FILE`];
  const value = env[name];
  if (file !== undefined && value !== undefined) {
    throw refused("bad_request", `Configure exactly one of ${name} or ${name}_FILE`);
  }
  let secret = value;
  if (file !== undefined) {
    try {
      const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > 4096) throw refused("bad_request", "Invalid secret file");
        secret = readFileSync(fd, "utf8");
      } finally {
        closeSync(fd);
      }
    } catch {
      throw refused("bad_request", `Could not read ${name}_FILE as a regular secret file`);
    }
  }
  return secret?.trim() ?? "";
}

function readSecret(env: NodeJS.ProcessEnv, name: string): string {
  const secret = readRawSecret(env, name);
  if (!/^[A-Za-z0-9_-]{20,2048}$/u.test(secret)) {
    throw refused("bad_request", `Missing or invalid ${name} or ${name}_FILE`);
  }
  return secret;
}

/** Every Cloud Computer's browser runs in the browser pool: this provisioner always serves it. */
function loadPoolConfig(env: NodeJS.ProcessEnv): PoolProvisionerConfig {
  const keyName = "OPENSTEER_POOL_PROVISIONER_KEY";
  if (env[keyName] === undefined && env[`${keyName}_FILE`] === undefined)
    throw refused(
      "bad_request",
      `Cloud Computers need the browser pool: set ${keyName} (or ${keyName}_FILE)`,
    );
  const parsed = readConfig(poolSchema, env);
  const rawKey = readKeySecret(env, keyName);
  const provisionerPrivateKey = parseEd25519PrivateKey(rawKey);
  const provisionerPublicKeySpki = createPublicKey(provisionerPrivateKey)
    .export({ format: "der", type: "spki" })
    .toString("base64");
  return {
    provisionerPrivateKey,
    provisionerPublicKeySpki,
    homeCidr: parsed.OPENSTEER_POOL_HOME_CIDR,
    provisionerCidr: parsed.OPENSTEER_POOL_PROVISIONER_CIDR,
    localSsdCount: parsed.OPENSTEER_POOL_LOCAL_SSD_COUNT,
    bootDiskSizeGb: parsed.OPENSTEER_POOL_BOOT_DISK_SIZE_GB,
    bootDiskType: parsed.OPENSTEER_POOL_BOOT_DISK_TYPE,
    profileDiskType: parsed.OPENSTEER_POOL_PROFILE_DISK_TYPE,
    adminPort: parsed.OPENSTEER_POOL_ADMIN_PORT,
  };
}

function readKeySecret(env: NodeJS.ProcessEnv, name: string): string {
  const trimmed = readRawSecret(env, name);
  if (!trimmed) throw refused("bad_request", `Missing or invalid ${name} or ${name}_FILE`);
  return trimmed;
}

function parseEd25519PrivateKey(raw: string): KeyObject {
  try {
    const key = raw.includes("-----BEGIN")
      ? createPrivateKey({ key: raw, format: "pem" })
      : createPrivateKey({ key: Buffer.from(raw, "base64"), format: "der", type: "pkcs8" });
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("Expected Ed25519 private key");
    }
    return key;
  } catch {
    throw refused("bad_request", "Invalid OPENSTEER_POOL_PROVISIONER_KEY Ed25519 private key");
  }
}
