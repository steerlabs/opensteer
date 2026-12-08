import {
  loadCloudComputerConfig,
  withManagedHomeConfigFiles,
  type CloudComputerConfig,
} from "./cloud-computers/config.js";
import { validateCloudComputerAppsDomain } from "@opensteer/control-plane-protocol/app-host-domain";
import {
  HostedOAuthProviderRegistrySchema,
  type HostedOAuthProviderApplication,
} from "./auth/hosted-oauth-provider-registry.js";
import type { AppleSignInConfig } from "./auth/apple-sign-in.js";
import type { AppReviewSignInConfig } from "./auth/app-review-sign-in.js";
import {
  isBareOrigin,
  isSecureOrLoopbackOrigin,
  NativeOAuthClientSetSchema,
  opensteerAccountNativeOAuthClients,
  type NativeOAuthClient,
} from "@opensteer/core";
import { createPrivateKey, type KeyObject } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GoogleKmsKeyNameSchema } from "./main-computer/keyring.js";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const BareOriginSchema = z.url().transform((value, context) => {
  const url = new URL(value);
  if (!isBareOrigin(url)) {
    context.addIssue({ code: "custom", message: "Expected a bare public origin" });
    return z.NEVER;
  }
  if (!isSecureOrLoopbackOrigin(url)) {
    context.addIssue({ code: "custom", message: "Expected HTTPS or HTTP loopback" });
    return z.NEVER;
  }
  return url;
});

const DeploymentDomainSchema = z
  .string()
  .trim()
  .superRefine((value, context) => {
    const domain = value.replace(/\.$/u, "");
    let url: URL;
    try {
      url = new URL(`https://${domain}`);
    } catch {
      context.addIssue({ code: "custom", message: "Expected a DNS domain" });
      return;
    }
    if (!domain || domain.length > 253 || url.hostname !== domain || url.port || value !== domain) {
      context.addIssue({ code: "custom", message: "Expected a normalized DNS domain" });
    }
  });

const CloudflareIdentifierSchema = z.string().regex(/^[a-f0-9]{32}$/u);
const Base64UrlKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/u)
  .refine((value) => {
    const key = Buffer.from(value, "base64url");
    return key.byteLength === 32 && key.toString("base64url") === value;
  }, "Expected canonical base64url for a 32-byte key");
/**
 * A private key is checked by importing it, not by recognising its header.
 *
 * A key that parses at startup is one the delivery worker can sign with; a
 * malformed or wrong-algorithm key that only fails at send time is a
 * notification nobody gets and nobody is told about. `createPrivateKey` is the
 * same parser `jose` reaches for, and it is synchronous, so the check belongs
 * in configuration rather than in the first push of the day.
 */
function assertPrivateKey(
  value: string,
  expected: { readonly curve?: string; readonly type: "ec" | "rsa" },
  context: z.RefinementCtx,
  label: string,
): void {
  let key: KeyObject;
  try {
    key = createPrivateKey(value);
  } catch {
    context.addIssue({ code: "custom", message: `${label} is not a readable PEM private key` });
    return;
  }
  if (key.asymmetricKeyType !== expected.type) {
    context.addIssue({
      code: "custom",
      message: `${label} must be ${expected.type === "ec" ? "an EC" : "an RSA"} private key`,
    });
    return;
  }
  if (expected.curve && key.asymmetricKeyDetails?.namedCurve !== expected.curve) {
    context.addIssue({ code: "custom", message: `${label} must use the P-256 curve for ES256` });
  }
  if (
    expected.type === "rsa" &&
    (key.asymmetricKeyDetails?.modulusLength ?? 0) < minimumRsaModulusLength
  ) {
    context.addIssue({
      code: "custom",
      message: `${label} must be at least ${minimumRsaModulusLength} bits`,
    });
  }
}

const minimumRsaModulusLength = 2_048;

/** Apple issues one ES256 key shape for APNs provider tokens and Sign in with Apple. */
const applePrivateKeySchema = (label: string) =>
  z
    .string()
    .min(100)
    .max(8_192)
    .superRefine((value, context) =>
      assertPrivateKey(value, { curve: "prime256v1", type: "ec" }, context, label),
    );
const ApnsPrivateKeySchema = applePrivateKeySchema("OPENSTEER_APNS_PRIVATE_KEY");

/**
 * The Google service account FCM v1 authenticates with. The project id comes
 * from the document rather than a second variable, so the two can never
 * disagree about which Firebase project the phone was registered against.
 */
const FcmServiceAccountSchema = z
  .string()
  .transform((value, context) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      context.addIssue({
        code: "custom",
        message: "OPENSTEER_FCM_SERVICE_ACCOUNT_JSON must be a service-account JSON document",
      });
      return z.NEVER;
    }
  })
  .pipe(
    z.object({
      client_email: z.email(),
      private_key: z
        .string()
        .min(100)
        .max(8_192)
        .superRefine((value, context) =>
          assertPrivateKey(
            value,
            { type: "rsa" },
            context,
            "OPENSTEER_FCM_SERVICE_ACCOUNT_JSON private_key",
          ),
        ),
      project_id: z.string().regex(/^[a-z][a-z0-9-]{4,29}$/u),
      token_uri: z.url().optional(),
    }),
  );

const ControlPlaneDatabaseUrlSchema = z
  .url()
  .refine((value) => ["postgres:", "postgresql:"].includes(new URL(value).protocol), {
    message: "Expected a PostgreSQL URL",
  });

const CommonEnvironmentShape = {
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  OPENSTEER_CONTROL_PLANE_DATABASE_URL: ControlPlaneDatabaseUrlSchema,
  OPENSTEER_CONTROL_PLANE_PUBLIC_URL: BareOriginSchema,
  OPENSTEER_CONTROL_PLANE_AUTH_SECRET: z.string().min(32),
  OPENSTEER_PORTAL_ORIGIN: BareOriginSchema,
} as const;

const MigrationEnvironmentSchema = z
  .object({ OPENSTEER_CONTROL_PLANE_DATABASE_URL: ControlPlaneDatabaseUrlSchema })
  .passthrough();

const AccountEnvironmentSchema = z
  .object({
    ...CommonEnvironmentShape,
    OPENSTEER_ADOPTION_OPERATION_KEY: Base64UrlKeySchema,
    OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY: Base64UrlKeySchema,
    OPENSTEER_GOOGLE_CLIENT_ID: z.string().min(1),
    OPENSTEER_GOOGLE_CLIENT_SECRET: z.string().min(1),
    OPENSTEER_APP_REVIEW_EMAIL: z
      .string()
      .transform((value) => value.normalize("NFKC").trim().toLowerCase())
      .pipe(z.email().max(320))
      .optional(),
    OPENSTEER_APP_REVIEW_PASSWORD: z.string().min(24).max(4_096).optional(),
    /**
     * The synthetic purchase's own Account (scripts/synthetic-cloud-computer.mjs), signed in the
     * same way as App Review but never the same account. Set it only on a stack that sells in
     * Stripe test mode.
     */
    OPENSTEER_SYNTHETIC_SIGN_IN_EMAIL: z
      .string()
      .transform((value) => value.normalize("NFKC").trim().toLowerCase())
      .pipe(z.email().max(320))
      .optional(),
    OPENSTEER_SYNTHETIC_SIGN_IN_PASSWORD: z.string().min(24).max(4_096).optional(),
    OPENSTEER_APPLE_SIGN_IN_CLIENT_ID: z.string().min(1).optional(),
    OPENSTEER_APPLE_SIGN_IN_KEY_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/u)
      .optional(),
    OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY: applePrivateKeySchema(
      "OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY",
    ).optional(),
    OPENSTEER_APPLE_SIGN_IN_TEAM_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/u)
      .optional(),
    OPENSTEER_HOSTED_OAUTH_STATE_KEY: Base64UrlKeySchema.optional(),
    OPENSTEER_HOSTED_OAUTH_ENCRYPTION_KEY: z.string().min(80).max(512).optional(),
    OPENSTEER_HOSTED_OAUTH_PROVIDERS: z.string().max(262_144).optional(),
    OPENSTEER_DESKTOP_DOWNLOAD_URL: z.url().optional(),
    OPENSTEER_IOS_APP_URL: z.url().optional(),
    /** The Opensteer website, the one page origin allowed to read the public Cloud Computer offer. */
    OPENSTEER_WEBSITE_ORIGIN: BareOriginSchema.default(new URL("https://opensteer.com")),
    OPENSTEER_ANDROID_APP_URL: z.url().optional(),
    OPENSTEER_CONNECT_DOMAIN: DeploymentDomainSchema,
    OPENSTEER_CONNECT_LEGACY_DOMAINS: z.string().trim().max(4_096).optional(),
    OPENSTEER_CONNECT_CLOUDFLARE_ACCOUNT_ID: CloudflareIdentifierSchema,
    OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN: z.string().trim().min(20).max(2_048),
    OPENSTEER_CONNECT_CLOUDFLARE_ZONE_ID: CloudflareIdentifierSchema,
    OPENSTEER_CONNECT_CLOUDFLARE_WORKERS_ROUTE_BYPASS: z.enum(["off", "on"]).default("off"),
    OPENSTEER_CONNECT_CREDENTIAL_DERIVATION_SECRET: z.string().min(32).max(4_096),
    OPENSTEER_APNS_KEY_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/u)
      .optional(),
    OPENSTEER_APNS_TEAM_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/u)
      .optional(),
    OPENSTEER_APNS_PRIVATE_KEY: ApnsPrivateKeySchema.optional(),
    OPENSTEER_APNS_TOPIC: z
      .string()
      .regex(/^[a-z][a-z0-9]*(?:\.[a-z0-9][a-z0-9-]*)+$/u)
      .optional(),
    OPENSTEER_FCM_SERVICE_ACCOUNT_JSON: FcmServiceAccountSchema.optional(),
    OPENSTEER_TELEMETRY_POSTHOG_API_KEY: z.string().trim().min(1).max(256).optional(),
    OPENSTEER_TELEMETRY_POSTHOG_HOST: BareOriginSchema.optional(),
    OPENSTEER_HOSTED_APPS_PUBLISH_URL: BareOriginSchema.optional(),
    OPENSTEER_HOSTED_APPS_DOMAIN: DeploymentDomainSchema.optional(),
    OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL: z.enum(["0", "1"]).optional(),
    OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY: z.string().trim().min(1).max(16_384).optional(),
    OPENSTEER_HOSTED_APPS_INTERNAL_TOKEN: z.string().trim().min(16).max(2_048).optional(),
    OPENSTEER_HOSTED_APPS_MAX_PER_ACCOUNT: z.coerce.number().int().min(1).max(500).optional(),
    /** Backups of each Opensteer: a Google Cloud KMS key, or a local key outside production. */
    OPENSTEER_DEPLOYMENT_BACKUP_KMS_KEY: z.string().trim().min(1).max(512).optional(),
    OPENSTEER_DEPLOYMENT_BACKUP_LOCAL_KEY: Base64UrlKeySchema.optional(),
    OPENSTEER_DEPLOYMENT_BACKUP_S3_ENDPOINT: BareOriginSchema.optional(),
    OPENSTEER_DEPLOYMENT_BACKUP_S3_REGION: z.string().trim().min(1).max(64).optional(),
    OPENSTEER_DEPLOYMENT_BACKUP_S3_BUCKET: z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u)
      .optional(),
    OPENSTEER_DEPLOYMENT_BACKUP_S3_PREFIX: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/u)
      .default("deployment-backups"),
    OPENSTEER_DEPLOYMENT_BACKUP_S3_ACCESS_KEY_ID: z.string().trim().min(1).max(256).optional(),
    OPENSTEER_DEPLOYMENT_BACKUP_S3_SECRET_ACCESS_KEY: z.string().trim().min(1).max(512).optional(),
    OPENSTEER_CONTROL_PLANE_HOST: z.string().min(1).default("127.0.0.1"),
    OPENSTEER_CONTROL_PLANE_PORT: z.coerce.number().int().min(1).max(65_535).default(4142),
  })
  .passthrough();

export interface ControlPlaneConfig {
  readonly environment: "development" | "test" | "production";
  readonly databaseUrl: string;
  readonly publicOrigin: URL;
  readonly authSecret: string;
  readonly adoptionOperationKey: string;
  readonly personalAccountLinkOperationKey: string;
  readonly googleClientId: string;
  readonly googleClientSecret: string;
  readonly appReview?: AppReviewSignInConfig;
  /** The synthetic purchase's own Account; see `OPENSTEER_SYNTHETIC_SIGN_IN_EMAIL`. */
  readonly syntheticSignIn?: AppReviewSignInConfig;
  readonly appleSignIn?: AppleSignInConfig;
  readonly hostedOAuth?: {
    readonly encryptionPrivateKey: string;
    readonly attemptContextEncryptionKey: string;
    readonly applications: readonly HostedOAuthProviderApplication[];
  };
  readonly portalOrigin: URL;
  readonly connectDomain: string;
  readonly legacyManagedConnectDomains?: readonly {
    readonly domain: string;
    readonly zoneId: string;
  }[];
  /**
   * Where the portal sends someone who wants a private, on-their-computer
   * Opensteer. Purely navigational: without it the portal simply offers no
   * Desktop app row.
   */
  readonly desktopDownloadUrl?: string;
  readonly iosAppUrl?: string;
  /** The Opensteer website's origin: it reads the public Cloud Computer offer from its pages. */
  readonly websiteOrigin?: URL;
  readonly androidAppUrl?: string;
  readonly connectCloudflare: {
    readonly accountId: string;
    readonly apiToken: string;
    readonly credentialDerivationSecret: string;
    readonly workersRouteBypass: boolean;
    readonly zoneId: string;
  };
  readonly nativeOAuthClients: readonly NativeOAuthClient[];
  /** Each provider can be enabled independently. */
  readonly push?: {
    readonly apns?: {
      readonly keyId: string;
      readonly privateKeyPem: string;
      readonly teamId: string;
      readonly topic: string;
    };
    readonly fcm?: {
      readonly clientEmail: string;
      readonly privateKeyPem: string;
      readonly projectId: string;
      readonly tokenUri: string;
    };
  };
  readonly cloudComputers?: CloudComputerConfig;
  /** Where each Opensteer's backups are kept and how their keys are wrapped; off when absent. */
  readonly deploymentBackups?: DeploymentBackupConfig;
  /** Thin bridge to the standalone `apps/hosted-apps` service (Ed25519 JWT minting + account deletion hook). */
  readonly hostedApps?: {
    readonly publishApiUrl: string;
    readonly domain: string;
    readonly domainTrial: boolean;
    readonly tokenSigningKeyPem: string;
    readonly internalToken: string;
    readonly maxAppsPerAccount: number;
  };
  /** Optional PostHog sink for validated, IP-stripped desktop telemetry batches. */
  readonly telemetryPosthog?: {
    readonly apiKey: string;
    readonly host: URL;
  };
  readonly listenHost: string;
  readonly listenPort: number;
}

export interface DeploymentBackupConfig {
  readonly keyring:
    | { readonly kind: "google-kms"; readonly keyName: string }
    | { readonly kind: "local"; readonly key: string };
  readonly storage: {
    readonly endpoint: string;
    readonly region: string;
    readonly bucket: string;
    readonly prefix: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
  };
}

interface ControlPlaneMigrationConfig {
  readonly databaseUrl: string;
}

export function loadControlPlaneMigrationConfig(
  environment: NodeJS.ProcessEnv = process.env,
): ControlPlaneMigrationConfig {
  const parsed = MigrationEnvironmentSchema.parse(environment);
  return { databaseUrl: parsed.OPENSTEER_CONTROL_PLANE_DATABASE_URL };
}

export function loadControlPlaneConfig(
  environment: NodeJS.ProcessEnv = process.env,
): ControlPlaneConfig {
  const effectiveEnvironment = withHostedAppsConfigFiles(environment);
  const parsed = AccountEnvironmentSchema.parse(effectiveEnvironment);
  if (
    parsed.NODE_ENV === "production" &&
    parsed.OPENSTEER_CONTROL_PLANE_PUBLIC_URL.protocol !== "https:"
  ) {
    throw new Error("OPENSTEER_CONTROL_PLANE_PUBLIC_URL must use HTTPS in production");
  }
  if (
    new Set([
      parsed.OPENSTEER_ADOPTION_OPERATION_KEY,
      parsed.OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY,
    ]).size !== 2
  ) {
    throw new Error("Adoption and Personal Account-link keys must be different");
  }
  if (parsed.NODE_ENV !== "development" && parsed.OPENSTEER_PORTAL_ORIGIN.protocol !== "https:") {
    throw new Error("OPENSTEER_PORTAL_ORIGIN must use HTTPS outside development");
  }
  if (parsed.OPENSTEER_PORTAL_ORIGIN.origin === parsed.OPENSTEER_CONTROL_PLANE_PUBLIC_URL.origin) {
    throw new Error("Account and portal origins must differ");
  }
  const managedHomeEnvironment = withManagedHomeConfigFiles(environment);
  const cloudComputers = loadCloudComputerConfig(managedHomeEnvironment);
  // The synthetic purchase's door opens only on a stack that says it is a test stack: one whose
  // Stripe secret key is present and in test mode, whether or not anything else is configured.
  if (
    (parsed.OPENSTEER_SYNTHETIC_SIGN_IN_EMAIL || parsed.OPENSTEER_SYNTHETIC_SIGN_IN_PASSWORD) &&
    !(cloudComputers?.stripeKey ?? "").startsWith("sk_test_")
  )
    throw new Error(
      "The synthetic purchase's sign-in needs a test-mode Stripe secret key (sk_test_) beside it",
    );
  if (cloudComputers && parsed.OPENSTEER_CONTROL_PLANE_PUBLIC_URL.protocol !== "https:") {
    throw new Error("Cloud Computers require an HTTPS Account origin");
  }
  if (cloudComputers?.appsDomain) {
    const checked = validateCloudComputerAppsDomain({
      appsDomain: cloudComputers.appsDomain,
      otherDomains: [
        parsed.OPENSTEER_CONTROL_PLANE_PUBLIC_URL.hostname,
        parsed.OPENSTEER_PORTAL_ORIGIN.hostname,
        parsed.OPENSTEER_WEBSITE_ORIGIN.hostname,
        parsed.OPENSTEER_CONNECT_DOMAIN,
        cloudComputers.domain,
      ],
      trial: cloudComputers.appsDomainTrial,
      envName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN",
      trialEnvName: "OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL",
    });
    cloudComputers.appsDomainTrial = checked.isTrial;
  }
  const hostedApps = hostedAppsConfig(parsed, cloudComputers);
  const deploymentBackups = deploymentBackupConfig(parsed);
  if (cloudComputers && !deploymentBackups) {
    throw new Error(
      "Cloud Computers need deployment backups: set OPENSTEER_DEPLOYMENT_BACKUP_KMS_KEY (or _LOCAL_KEY) and OPENSTEER_DEPLOYMENT_BACKUP_S3_*",
    );
  }
  const legacyConnectDomains = legacyManagedConnectDomainsConfig(
    parsed.OPENSTEER_CONNECT_LEGACY_DOMAINS,
    parsed.OPENSTEER_CONNECT_DOMAIN,
  );
  const config = {
    ...(cloudComputers ? { cloudComputers } : {}),
    ...(hostedApps ? { hostedApps } : {}),
    ...(deploymentBackups ? { deploymentBackups } : {}),
    environment: parsed.NODE_ENV,
    databaseUrl: parsed.OPENSTEER_CONTROL_PLANE_DATABASE_URL,
    publicOrigin: parsed.OPENSTEER_CONTROL_PLANE_PUBLIC_URL,
    authSecret: parsed.OPENSTEER_CONTROL_PLANE_AUTH_SECRET,
    adoptionOperationKey: parsed.OPENSTEER_ADOPTION_OPERATION_KEY,
    personalAccountLinkOperationKey: parsed.OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY,
    googleClientId: parsed.OPENSTEER_GOOGLE_CLIENT_ID,
    googleClientSecret: parsed.OPENSTEER_GOOGLE_CLIENT_SECRET,
    ...(parsed.OPENSTEER_APP_REVIEW_EMAIL && parsed.OPENSTEER_APP_REVIEW_PASSWORD
      ? {
          appReview: {
            email: parsed.OPENSTEER_APP_REVIEW_EMAIL,
            password: parsed.OPENSTEER_APP_REVIEW_PASSWORD,
          },
        }
      : {}),
    ...(syntheticSignInConfig(parsed) ? { syntheticSignIn: syntheticSignInConfig(parsed)! } : {}),
    ...(appleSignInConfig(parsed) ? { appleSignIn: appleSignInConfig(parsed)! } : {}),
    ...(hostedOAuthConfig(parsed) ? { hostedOAuth: hostedOAuthConfig(parsed)! } : {}),
    portalOrigin: parsed.OPENSTEER_PORTAL_ORIGIN,
    connectDomain: parsed.OPENSTEER_CONNECT_DOMAIN,
    ...(legacyConnectDomains.length > 0
      ? { legacyManagedConnectDomains: legacyConnectDomains }
      : {}),
    ...(parsed.OPENSTEER_DESKTOP_DOWNLOAD_URL
      ? { desktopDownloadUrl: parsed.OPENSTEER_DESKTOP_DOWNLOAD_URL }
      : {}),
    ...(parsed.OPENSTEER_IOS_APP_URL ? { iosAppUrl: parsed.OPENSTEER_IOS_APP_URL } : {}),
    websiteOrigin: parsed.OPENSTEER_WEBSITE_ORIGIN,
    ...(parsed.OPENSTEER_ANDROID_APP_URL
      ? { androidAppUrl: parsed.OPENSTEER_ANDROID_APP_URL }
      : {}),
    connectCloudflare: {
      accountId: parsed.OPENSTEER_CONNECT_CLOUDFLARE_ACCOUNT_ID,
      apiToken: parsed.OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN,
      credentialDerivationSecret: parsed.OPENSTEER_CONNECT_CREDENTIAL_DERIVATION_SECRET,
      workersRouteBypass: parsed.OPENSTEER_CONNECT_CLOUDFLARE_WORKERS_ROUTE_BYPASS === "on",
      zoneId: parsed.OPENSTEER_CONNECT_CLOUDFLARE_ZONE_ID,
    },
    nativeOAuthClients: opensteerAccountNativeOAuthClients,
    ...(pushConfig(parsed) ? { push: pushConfig(parsed)! } : {}),
    ...(telemetryPosthogConfig(parsed)
      ? { telemetryPosthog: telemetryPosthogConfig(parsed)! }
      : {}),
    listenHost: parsed.OPENSTEER_CONTROL_PLANE_HOST,
    listenPort: parsed.OPENSTEER_CONTROL_PLANE_PORT,
  } satisfies ControlPlaneConfig;
  assertNativeOAuthConfig(config);
  return config;
}

function syntheticSignInConfig(
  parsed: z.infer<typeof AccountEnvironmentSchema>,
): AppReviewSignInConfig | undefined {
  const email = parsed.OPENSTEER_SYNTHETIC_SIGN_IN_EMAIL;
  const password = parsed.OPENSTEER_SYNTHETIC_SIGN_IN_PASSWORD;
  if (!email && !password) return undefined;
  if (!email || !password)
    throw new Error("The synthetic purchase's sign-in needs its email and password together");
  if (email === parsed.OPENSTEER_APP_REVIEW_EMAIL)
    throw new Error("The synthetic purchase's account must not be the App Review account");
  return { email, password };
}

function appleSignInConfig(
  parsed: z.infer<typeof AccountEnvironmentSchema>,
): AppleSignInConfig | undefined {
  const clientId = parsed.OPENSTEER_APPLE_SIGN_IN_CLIENT_ID;
  const keyId = parsed.OPENSTEER_APPLE_SIGN_IN_KEY_ID;
  const privateKeyPem = parsed.OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY;
  const teamId = parsed.OPENSTEER_APPLE_SIGN_IN_TEAM_ID;
  if (clientId && keyId && privateKeyPem && teamId)
    return { clientId, keyId, privateKeyPem, teamId };
  if (clientId || keyId || privateKeyPem || teamId) {
    throw new Error(
      "Sign in with Apple requires the client ID, key ID, private key and team ID together",
    );
  }
  return undefined;
}

function pushConfig(parsed: z.infer<typeof AccountEnvironmentSchema>) {
  const values = [
    parsed.OPENSTEER_APNS_KEY_ID,
    parsed.OPENSTEER_APNS_TEAM_ID,
    parsed.OPENSTEER_APNS_PRIVATE_KEY,
    parsed.OPENSTEER_APNS_TOPIC,
  ];
  const hasApns = values.some((value) => value !== undefined);
  const serviceAccount = parsed.OPENSTEER_FCM_SERVICE_ACCOUNT_JSON;
  if (!hasApns && !serviceAccount) return undefined;
  if (hasApns && values.some((value) => value === undefined)) {
    throw new Error(
      "Push delivery requires the APNs key ID, team ID, private key and topic together",
    );
  }
  return {
    ...(hasApns
      ? {
          apns: {
            keyId: parsed.OPENSTEER_APNS_KEY_ID!,
            privateKeyPem: parsed.OPENSTEER_APNS_PRIVATE_KEY!,
            teamId: parsed.OPENSTEER_APNS_TEAM_ID!,
            topic: parsed.OPENSTEER_APNS_TOPIC!,
          },
        }
      : {}),
    ...(serviceAccount
      ? {
          fcm: {
            clientEmail: serviceAccount.client_email,
            privateKeyPem: serviceAccount.private_key,
            projectId: serviceAccount.project_id,
            tokenUri: serviceAccount.token_uri ?? "https://oauth2.googleapis.com/token",
          },
        }
      : {}),
  };
}

function hostedOAuthConfig(parsed: z.infer<typeof AccountEnvironmentSchema>) {
  let applications: HostedOAuthProviderApplication[] = [];
  if (parsed.OPENSTEER_HOSTED_OAUTH_PROVIDERS !== undefined) {
    let registry: unknown;
    try {
      registry = JSON.parse(parsed.OPENSTEER_HOSTED_OAUTH_PROVIDERS);
    } catch {
      throw new Error("Hosted OAuth provider registry must be JSON");
    }
    const validated = HostedOAuthProviderRegistrySchema.safeParse(registry);
    if (!validated.success) throw new Error("Hosted OAuth provider registry is invalid");
    applications = validated.data;
  }
  const brokerKeys = [
    parsed.OPENSTEER_HOSTED_OAUTH_STATE_KEY,
    parsed.OPENSTEER_HOSTED_OAUTH_ENCRYPTION_KEY,
  ];
  if (applications.length === 0 && brokerKeys.every((value) => value === undefined))
    return undefined;
  if (brokerKeys.some((value) => value === undefined)) {
    throw new Error("Hosted OAuth providers require attempt-context and result-encryption keys");
  }
  return {
    applications,
    encryptionPrivateKey: parsed.OPENSTEER_HOSTED_OAUTH_ENCRYPTION_KEY!,
    attemptContextEncryptionKey: parsed.OPENSTEER_HOSTED_OAUTH_STATE_KEY!,
  };
}

function withHostedAppsConfigFiles(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const directory = environment.OPENSTEER_MANAGED_HOME_CONFIG_DIRECTORY;
  const resolved: NodeJS.ProcessEnv = { ...environment };
  if (directory !== undefined) {
    for (const file of readdirSync(directory, { withFileTypes: true })) {
      if (
        !file.isFile() ||
        !/^OPENSTEER_HOSTED_APPS_[A-Z0-9_]+$/u.test(file.name) ||
        file.name.endsWith("_FILE")
      ) {
        continue;
      }
      const fileVar = `${file.name}_FILE`;
      if (resolved[file.name] === undefined && resolved[fileVar] === undefined) {
        resolved[fileVar] = join(directory, file.name);
      }
    }
  }
  for (const [key, path] of Object.entries(resolved)) {
    if (!key.startsWith("OPENSTEER_HOSTED_APPS_") || !key.endsWith("_FILE") || !path) continue;
    const variable = key.slice(0, -"_FILE".length);
    if (resolved[variable] !== undefined) {
      throw new Error(`Configure one of ${variable} and ${key}`);
    }
    try {
      resolved[variable] = readFileSync(path, "utf8").trimEnd();
    } catch {
      throw new Error(`Could not read ${key}`);
    }
    delete resolved[key];
  }
  return resolved;
}

function hostedAppsConfig(
  parsed: z.infer<typeof AccountEnvironmentSchema>,
  cloudComputers: CloudComputerConfig | undefined,
): ControlPlaneConfig["hostedApps"] {
  const publishUrl = parsed.OPENSTEER_HOSTED_APPS_PUBLISH_URL;
  const domain = parsed.OPENSTEER_HOSTED_APPS_DOMAIN;
  const tokenSigningKeyPem = parsed.OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY;
  const internalToken = parsed.OPENSTEER_HOSTED_APPS_INTERNAL_TOKEN;
  const anySet = Boolean(publishUrl || domain || tokenSigningKeyPem || internalToken);
  if (!anySet) return undefined;
  if (!publishUrl || !domain || !tokenSigningKeyPem || !internalToken) {
    throw new Error(
      "Hosted app publishing requires OPENSTEER_HOSTED_APPS_PUBLISH_URL, OPENSTEER_HOSTED_APPS_DOMAIN, OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY, and OPENSTEER_HOSTED_APPS_INTERNAL_TOKEN together",
    );
  }
  const checked = validateCloudComputerAppsDomain({
    appsDomain: domain,
    otherDomains: [
      parsed.OPENSTEER_CONTROL_PLANE_PUBLIC_URL.hostname,
      parsed.OPENSTEER_PORTAL_ORIGIN.hostname,
      parsed.OPENSTEER_WEBSITE_ORIGIN.hostname,
      parsed.OPENSTEER_CONNECT_DOMAIN,
      ...(cloudComputers ? [cloudComputers.domain] : []),
    ],
    trial: parsed.OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL === "1",
    envName: "OPENSTEER_HOSTED_APPS_DOMAIN",
    trialEnvName: "OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL",
  });
  return {
    publishApiUrl: publishUrl.origin,
    domain,
    domainTrial: checked.isTrial,
    tokenSigningKeyPem,
    internalToken,
    maxAppsPerAccount: parsed.OPENSTEER_HOSTED_APPS_MAX_PER_ACCOUNT ?? 20,
  };
}

function deploymentBackupConfig(
  parsed: z.infer<typeof AccountEnvironmentSchema>,
): DeploymentBackupConfig | undefined {
  const kmsKey = parsed.OPENSTEER_DEPLOYMENT_BACKUP_KMS_KEY;
  const localKey = parsed.OPENSTEER_DEPLOYMENT_BACKUP_LOCAL_KEY;
  const endpoint = parsed.OPENSTEER_DEPLOYMENT_BACKUP_S3_ENDPOINT;
  const region = parsed.OPENSTEER_DEPLOYMENT_BACKUP_S3_REGION;
  const bucket = parsed.OPENSTEER_DEPLOYMENT_BACKUP_S3_BUCKET;
  const accessKeyId = parsed.OPENSTEER_DEPLOYMENT_BACKUP_S3_ACCESS_KEY_ID;
  const secretAccessKey = parsed.OPENSTEER_DEPLOYMENT_BACKUP_S3_SECRET_ACCESS_KEY;
  const storageParts = [endpoint, region, bucket, accessKeyId, secretAccessKey];
  if (!kmsKey && !localKey && storageParts.every((part) => part === undefined)) return undefined;
  if (kmsKey && localKey)
    throw new Error(
      "Configure one of OPENSTEER_DEPLOYMENT_BACKUP_KMS_KEY and OPENSTEER_DEPLOYMENT_BACKUP_LOCAL_KEY",
    );
  if (localKey && parsed.NODE_ENV === "production")
    throw new Error("OPENSTEER_DEPLOYMENT_BACKUP_LOCAL_KEY is refused in production");
  if (kmsKey && !GoogleKmsKeyNameSchema.safeParse(kmsKey).success)
    throw new Error("OPENSTEER_DEPLOYMENT_BACKUP_KMS_KEY must name a Cloud KMS crypto key");
  if (!(kmsKey || localKey) || !endpoint || !region || !bucket || !accessKeyId || !secretAccessKey)
    throw new Error(
      "Deployment backups need a key (OPENSTEER_DEPLOYMENT_BACKUP_KMS_KEY or _LOCAL_KEY) and every OPENSTEER_DEPLOYMENT_BACKUP_S3_* setting together",
    );
  return {
    keyring: kmsKey ? { kind: "google-kms", keyName: kmsKey } : { kind: "local", key: localKey! },
    storage: {
      endpoint: endpoint.origin,
      region,
      bucket,
      prefix: parsed.OPENSTEER_DEPLOYMENT_BACKUP_S3_PREFIX,
      accessKeyId,
      secretAccessKey,
    },
  };
}

function telemetryPosthogConfig(parsed: z.infer<typeof AccountEnvironmentSchema>) {
  const apiKey = parsed.OPENSTEER_TELEMETRY_POSTHOG_API_KEY;
  const host = parsed.OPENSTEER_TELEMETRY_POSTHOG_HOST;
  if (!apiKey && !host) return undefined;
  if (!apiKey) {
    throw new Error(
      "OPENSTEER_TELEMETRY_POSTHOG_HOST requires OPENSTEER_TELEMETRY_POSTHOG_API_KEY",
    );
  }
  const resolvedHost = host ?? new URL("https://us.i.posthog.com");
  if (parsed.NODE_ENV === "production" && resolvedHost.protocol !== "https:") {
    throw new Error("OPENSTEER_TELEMETRY_POSTHOG_HOST must use HTTPS in production");
  }
  return { apiKey, host: resolvedHost };
}

function legacyManagedConnectDomainsConfig(
  raw: string | undefined,
  currentConnectDomain: string,
): readonly { readonly domain: string; readonly zoneId: string }[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const entries: { readonly domain: string; readonly zoneId: string }[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0 || colon !== trimmed.lastIndexOf(":")) {
      throw new Error(
        "OPENSTEER_CONNECT_LEGACY_DOMAINS entries must use domain:zoneId separated by commas",
      );
    }
    const domain = DeploymentDomainSchema.parse(trimmed.slice(0, colon));
    const zoneId = CloudflareIdentifierSchema.parse(trimmed.slice(colon + 1).trim());
    if (
      domain === currentConnectDomain ||
      domain.endsWith(`.${currentConnectDomain}`) ||
      currentConnectDomain.endsWith(`.${domain}`)
    ) {
      throw new Error("OPENSTEER_CONNECT_LEGACY_DOMAINS must not overlap OPENSTEER_CONNECT_DOMAIN");
    }
    for (const existing of seen) {
      if (
        domain === existing ||
        domain.endsWith(`.${existing}`) ||
        existing.endsWith(`.${domain}`)
      ) {
        throw new Error(`OPENSTEER_CONNECT_LEGACY_DOMAINS overlaps domain ${domain}`);
      }
    }
    seen.add(domain);
    entries.push({ domain, zoneId });
  }
  return entries;
}

/** Prevents direct runtime construction from drifting from the signed registry. */
export function assertNativeOAuthConfig(config: ControlPlaneConfig): void {
  NativeOAuthClientSetSchema.parse(config.nativeOAuthClients);
  if (!isDeepStrictEqual(config.nativeOAuthClients, opensteerAccountNativeOAuthClients)) {
    throw new Error("nativeOAuthClients must equal the signed first-party Account registry");
  }
}
