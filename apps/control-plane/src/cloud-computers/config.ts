import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { heartbeatUrl } from "@opensteer/shared/heartbeat";
import {
  CloudComputerBootReleaseSchema,
  CloudComputerHostnameSchema,
  CloudComputerLocationSchema,
  CloudComputerPlanSchema,
  CloudComputerRegionSchema,
  CloudComputerReleaseSchema,
} from "@opensteer/control-plane-protocol";
import { z } from "zod";
import { RestoreReadSchema } from "./home-releases.js";

const prefix = "OPENSTEER_CLOUD_COMPUTER_";

/** Resolve settings staged by the Account deployment's optional runtime secret mount. */
export function withManagedHomeConfigFiles(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const directory = env.OPENSTEER_MANAGED_HOME_CONFIG_DIRECTORY;
  if (directory === undefined) return env;
  const result = { ...env };
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (
      !file.isFile() ||
      !/^OPENSTEER_CLOUD_COMPUTER_[A-Z0-9_]+$/u.test(file.name) ||
      file.name.endsWith("_FILE")
    )
      continue;
    const variable = `${file.name}_FILE`;
    if (env[file.name] === undefined && env[variable] === undefined)
      result[variable] = join(directory, file.name);
  }
  return result;
}

export function loadCloudComputerConfig(env: NodeJS.ProcessEnv) {
  if (!Object.keys(env).some((key) => key.startsWith(prefix) && env[key] !== undefined)) return;
  function read<T>(key: string, schema: z.ZodType<T>): T {
    const name = prefix + key;
    const file = env[`${name}_FILE`];
    let value = env[name];
    if (file !== undefined && value !== undefined)
      throw new Error(`Configure one of ${name} and ${name}_FILE`);
    try {
      if (file !== undefined) value = readFileSync(file, "utf8").trimEnd();
    } catch {
      throw new Error(`Could not read ${name}_FILE`);
    }
    const result = schema.safeParse(value);
    if (!result.success) throw new Error(`Missing or invalid ${name}`);
    return result.data;
  }

  const release = read(
    "RELEASE_JSON",
    z
      .string()
      .transform((text, ctx) => {
        try {
          return JSON.parse(text) as unknown;
        } catch {
          ctx.addIssue({ code: "custom", message: "Invalid release JSON" });
          return z.NEVER;
        }
      })
      .pipe(CloudComputerReleaseSchema.merge(CloudComputerBootReleaseSchema)),
  );
  const has = (key: string) =>
    env[`${prefix}${key}`] !== undefined || env[`${prefix}${key}_FILE`] !== undefined;
  const integer = (min: number, max: number) =>
    z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().min(min).max(max));
  /** Whom checkout sells to: the people an operator invited, anybody, or nobody. */
  const sales = has("SALES")
    ? read("SALES", z.enum(["invited", "open", "closed"]))
    : ("invited" as const);
  // While nothing is for sale, Stripe's settings may be left out, all of them together. The
  // webhook then expects a secret nobody knows, so it refuses every event. The store refuses to
  // start so where somebody has paid (`requirePayments`).
  const payments = sales !== "closed" || has("STRIPE_SECRET_KEY");
  const stripe = (key: string, schema: z.ZodType<string>, unset: string) =>
    payments ? read(key, schema) : unset;
  const region = read("REGION", CloudComputerLocationSchema);
  const domain = read("DOMAIN", CloudComputerHostnameSchema.max(214));
  const appsDomain = has("APPS_DOMAIN")
    ? read("APPS_DOMAIN", CloudComputerHostnameSchema.max(186))
    : undefined;
  const appsDomainTrial = has("APPS_DOMAIN_TRIAL")
    ? read("APPS_DOMAIN_TRIAL", z.enum(["0", "1"])) === "1"
    : false;
  return {
    provisionerEmail: read(
      "PROVISIONER_EMAIL",
      z.email().refine((value) => value.endsWith(".iam.gserviceaccount.com")),
    ),
    domain,
    ...(appsDomain !== undefined ? { appsDomain } : {}),
    appsDomainTrial: appsDomain !== undefined && appsDomainTrial,
    region,
    ...(env[`${prefix}REGION_LABEL`] !== undefined ||
    env[`${prefix}REGION_LABEL_FILE`] !== undefined
      ? { regionLabel: read("REGION_LABEL", CloudComputerRegionSchema.shape.label) }
      : {}),
    serverType: read("SERVER_TYPE", CloudComputerLocationSchema),
    // This is an Account product contract. The deployment provider, cluster,
    // image allowlist and network policies stay outside the client tree.
    ...(has("PERSONAL_LINUX") && read("PERSONAL_LINUX", z.enum(["true", "false"])) === "true"
      ? { personalLinux: true as const }
      : {}),
    // Setting zero drains new purchases. Omitting the setting keeps legacy operators on
    // their reserved repository pool. A paid checkout always keeps its recorded mode.
    ...(has("SNAPSHOT_CAPACITY")
      ? { snapshotCapacity: read("SNAPSHOT_CAPACITY", integer(0, 1_000_000)) }
      : {}),
    release,
    // Set: this Account follows the public list of Betas by itself, up to what this says.
    ...(has("RESTORE_READ_JSON")
      ? {
          restoreRead: read(
            "RESTORE_READ_JSON",
            z
              .string()
              .transform((text, ctx) => {
                try {
                  return JSON.parse(text) as unknown;
                } catch {
                  ctx.addIssue({ code: "custom", message: "Invalid JSON" });
                  return z.NEVER;
                }
              })
              .pipe(RestoreReadSchema),
          ),
        }
      : {}),
    ...(env[`${prefix}BACKUP_KEY_PROJECT`] !== undefined ||
    env[`${prefix}BACKUP_KEY_PROJECT_FILE`] !== undefined
      ? {
          backupKeyProject: read(
            "BACKUP_KEY_PROJECT",
            z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u),
          ),
        }
      : {}),
    stripeKey: stripe(
      "STRIPE_SECRET_KEY",
      z.string().regex(/^(?:sk|rk)_(?:test|live)_[A-Za-z0-9]{8,}$/u),
      "unset",
    ),
    stripeWebhookSecret: stripe(
      "STRIPE_WEBHOOK_SECRET",
      z.string().regex(/^whsec_[A-Za-z0-9]{8,}$/u),
      `whsec_${randomBytes(32).toString("hex")}`,
    ),
    stripePortalConfigurationId: stripe(
      "STRIPE_PORTAL_CONFIGURATION_ID",
      z.string().regex(/^bpc_[A-Za-z0-9_]{1,128}$/u),
      "unset",
    ),
    stripePriceId: stripe(
      "STRIPE_PRICE_ID",
      z.string().regex(/^price_[A-Za-z0-9]{1,128}$/u),
      "unset",
    ),
    plan: {
      name: read("PLAN_NAME", CloudComputerPlanSchema.shape.name),
      currency: read("CURRENCY", CloudComputerPlanSchema.shape.currency),
      amountMinor: read(
        "PRICE_MINOR",
        z
          .string()
          .regex(/^\d+$/u)
          .transform(Number)
          .pipe(CloudComputerPlanSchema.shape.amountMinor),
      ),
    },
    sales,
    /** Whether Stripe is set up. */
    payments,
    /**
     * A person who paid and has no ready Cloud Computer this many minutes after its readiness
     * began is a page. At least 15, and keep it above the provisioner's own readiness deadline
     * (`OPENSTEER_HOME_READINESS_TIMEOUT_MS`, 10 minutes by default), inside which a first set-up
     * (a few minutes) and a restore before boot-complete finish or are reported failed.
     */
    notReadyAfterMinutes:
      env[`${prefix}NOT_READY_MINUTES`] === undefined &&
      env[`${prefix}NOT_READY_MINUTES_FILE`] === undefined
        ? 30
        : read(
            "NOT_READY_MINUTES",
            z.string().regex(/^\d+$/u).transform(Number).pipe(z.number().int().min(15).max(1_440)),
          ),
    /** Sent a GET after each clean billing pass, so a monitor knows the pass still runs. */
    heartbeatUrl:
      env[`${prefix}HEARTBEAT_URL`] === undefined &&
      env[`${prefix}HEARTBEAT_URL_FILE`] === undefined
        ? undefined
        : read(
            "HEARTBEAT_URL",
            z
              .string()
              .transform((value, ctx) => {
                try {
                  return heartbeatUrl(value);
                } catch {
                  ctx.addIssue({ code: "custom", message: "Invalid heartbeat address" });
                  return z.NEVER;
                }
              })
              .pipe(z.instanceof(URL)),
          ),
    interval:
      env[`${prefix}PRICE_INTERVAL`] === undefined &&
      env[`${prefix}PRICE_INTERVAL_FILE`] === undefined
        ? ("month" as const)
        : read("PRICE_INTERVAL", z.enum(["day", "week", "month", "year"])),
  };
}

export type CloudComputerConfig = NonNullable<ReturnType<typeof loadCloudComputerConfig>>;

const googleRegionLabels = new Map([
  ["us-central1", "Council Bluffs, IA"],
  ["us-east1", "Moncks Corner, SC"],
  ["us-east4", "Ashburn, VA"],
  ["us-west1", "The Dalles, OR"],
  ["us-west2", "Los Angeles, CA"],
  ["northamerica-northeast1", "Montréal"],
  ["europe-west1", "St. Ghislain"],
  ["europe-west2", "London"],
  ["europe-west3", "Frankfurt"],
  ["europe-west4", "Eemshaven"],
  ["asia-east1", "Taiwan"],
  ["asia-northeast1", "Tokyo"],
  ["asia-southeast1", "Singapore"],
  ["australia-southeast1", "Sydney"],
]);

export function cloudComputerRegion(
  id: string,
  config: Pick<CloudComputerConfig, "region" | "regionLabel">,
) {
  const label =
    (id === config.region ? config.regionLabel : undefined) ??
    googleRegionLabels.get(id.replace(/-[a-z]$/u, ""));
  return label ? { id, label } : undefined;
}
