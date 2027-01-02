import { BillingOfferSchema } from "../billing/plans.js";
import { includedWindow } from "./included-ai.js";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { heartbeatUrl } from "@opensteer/shared/heartbeat";
import {
  CloudComputerHostnameSchema,
  CloudComputerIdSchema,
  CloudComputerLocationSchema,
  CloudComputerPlanSchema,
  CloudComputerRegionSchema,
  ControlPlaneAccountIdSchema,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import { aiPlanMakers, IncludedEndpoint } from "@opensteer/core";
import { AccountSignInProviderSchema, type AccountSignInProvider } from "@opensteer/core";
import { z } from "zod";
import {
  beyondRestore,
  HomeReleaseSchema,
  newerVersion,
  RestoreReadSchema,
} from "./home-releases.js";

/** One owner sign-in permitted to use `/stop`: Account, session provider and provider subject. */
export interface BrowserStopActor {
  readonly accountId: ControlPlaneAccountId;
  readonly provider: AccountSignInProvider;
  readonly providerAccountId: string;
}

const providerSubjectSchema = z.string().regex(/^[A-Za-z0-9._-]{1,255}$/u);

const BrowserStopBySchema = z.string().transform((raw, ctx): readonly BrowserStopActor[] => {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const seen = new Set<string>();
  const actors: BrowserStopActor[] = [];
  for (const part of trimmed.split(",")) {
    const item = part.trim();
    if (!item) {
      ctx.addIssue({ code: "custom", message: "Empty entry" });
      return z.NEVER;
    }
    const segments = item.split(":");
    if (segments.length !== 3) {
      ctx.addIssue({ code: "custom", message: "Expected accountId:provider:subject" });
      return z.NEVER;
    }
    const accountId = ControlPlaneAccountIdSchema.safeParse(segments[0]);
    const provider = AccountSignInProviderSchema.safeParse(segments[1]);
    const providerAccountId = providerSubjectSchema.safeParse(segments[2]);
    if (!accountId.success || !provider.success || !providerAccountId.success) {
      ctx.addIssue({ code: "custom", message: "Invalid entry" });
      return z.NEVER;
    }
    const key = `${accountId.data}:${provider.data}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: "custom", message: "Duplicate account and provider" });
      return z.NEVER;
    }
    seen.add(key);
    actors.push({
      accountId: accountId.data,
      provider: provider.data,
      providerAccountId: providerAccountId.data,
    });
  }
  return actors;
});

const prefix = "OPENSTEER_CLOUD_COMPUTER_";
/** The machines with room for a browser beside the Home. */
export const ownBrowserMachines = new Set(["e2-standard-2", "n2d-standard-2", "n2-standard-2"]);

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

  const json = z.string().transform((text, ctx) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "Invalid JSON" });
      return z.NEVER;
    }
  });
  const release = read("RELEASE_JSON", json.pipe(HomeReleaseSchema));
  const has = (key: string) =>
    env[`${prefix}${key}`] !== undefined || env[`${prefix}${key}_FILE`] !== undefined;
  // A separate restore reading for pinned updates must not switch on following the public list.
  const firstRelease = has("FIRST_RELEASE_JSON")
    ? read(
        "FIRST_RELEASE_JSON",
        json.pipe(
          z
            .strictObject({
              computerIds: z
                .array(CloudComputerIdSchema)
                .nonempty()
                .refine((ids) => new Set(ids).size === ids.length),
              release: HomeReleaseSchema,
              restore: RestoreReadSchema,
            })
            .refine((first) => newerVersion(first.release.version, release.version)),
        ),
      )
    : undefined;
  if (firstRelease) {
    if (has("RESTORE_READ_JSON"))
      throw new Error("Configure FIRST_RELEASE_JSON only with following off");
    const readThrough = read("PINNED_RESTORE_READ_JSON", json.pipe(RestoreReadSchema));
    const why = beyondRestore(firstRelease.restore, readThrough);
    if (why) throw new Error(`Invalid FIRST_RELEASE_JSON: ${why}`);
  }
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
  const billing = has("PLANS_JSON")
    ? read("PLANS_JSON", json.pipe(BillingOfferSchema))
    : { tax: false as const, plans: [] };
  if (has("PLANS_JSON") && !payments)
    throw new Error(`${prefix}PLANS_JSON needs the ${prefix}STRIPE settings`);
  // Set: a Cloud Computer costs its person nothing until that day, optionally with a daily
  // amount for extra computers, and people can get in line for one.
  const preview = has("PREVIEW_JSON")
    ? read(
        "PREVIEW_JSON",
        json.pipe(
          z.strictObject({
            /** Computers made before this day are none of it, and say nothing of it. */
            from: z.iso.date(),
            freeUntil: z.iso.date(),
            extraUsdADay: z.number().int().positive().max(1_000).optional(),
            /** Where people write to: {CONTACT} in the text they agree to. */
            contact: z.email(),
          }),
        ),
      )
    : undefined;
  const arrivalsOff = has("ARRIVALS_OFF") && read("ARRIVALS_OFF", z.enum(["", "0", "1"])) === "1";
  if (arrivalsOff && !preview)
    throw new Error(`${prefix}ARRIVALS_OFF needs ${prefix}PREVIEW_JSON for its day`);
  // Set: an Opensteer stays on the Cloud Computers this covers (`cloudDepartureClosed`). It neither
  // moves to a computer of its person's own nor is left for a new one, except for the Accounts that
  // `arrivals <account> on` allows.
  const departuresOff =
    has("DEPARTURES_OFF") && read("DEPARTURES_OFF", z.enum(["", "0", "1"])) === "1";
  if (departuresOff && !preview)
    throw new Error(`${prefix}DEPARTURES_OFF needs ${prefix}PREVIEW_JSON for its day`);
  // The makers whose plan nobody can newly sign in to on a Cloud Computer made since `from` above,
  // by their names with commas. Homes hear of a change with their next lease, within five minutes.
  // It needs that day, so it can't outlive it in silence: without the day the Account won't start.
  const aiPlansOff = has("AI_PLANS_OFF")
    ? read(
        "AI_PLANS_OFF",
        z
          .string()
          .transform((value) =>
            value
              .split(",")
              .map((maker) => maker.trim())
              .filter(Boolean),
          )
          .pipe(z.array(z.enum(aiPlanMakers))),
      )
    : [];
  if (aiPlansOff.length && !preview)
    throw new Error(`${prefix}AI_PLANS_OFF needs ${prefix}PREVIEW_JSON for its day`);
  const setTo = (key: string) => has(key) && read(key, z.enum(["true", "false"])) === "true";
  const personalLinux = setTo("PERSONAL_LINUX");
  const ownBrowser = setTo("OWN_BROWSER");
  // Beside a Runner there is no room for it on the Home's machine.
  if (ownBrowser && !personalLinux)
    throw new Error(`${prefix}OWN_BROWSER needs ${prefix}PERSONAL_LINUX`);
  const serverType = read("SERVER_TYPE", CloudComputerLocationSchema);
  // Everybody who is given one agrees to a text that names their browser.
  if (ownBrowser && preview && !ownBrowserMachines.has(serverType))
    throw new Error(
      `${prefix}OWN_BROWSER needs a ${prefix}SERVER_TYPE with room for it: ${[...ownBrowserMachines].join(", ")}`,
    );
  const relay = has("INCLUDED_AI_JSON")
    ? read(
        "INCLUDED_AI_JSON",
        z.union([
          z.literal(""),
          json.pipe(
            IncludedEndpoint.extend({
              signingSecret: z.string().regex(/^[0-9a-f]{64}$/u),
            }),
          ),
        ]),
      )
    : undefined;
  if (relay && !preview) throw new Error("Included AI needs preview dates");
  if (relay && !personalLinux) throw new Error("Included AI needs personal Linux computers");
  const region = read("REGION", CloudComputerLocationSchema);
  const domain = read("DOMAIN", CloudComputerHostnameSchema.max(214));
  const appsDomain = has("APPS_DOMAIN")
    ? read("APPS_DOMAIN", CloudComputerHostnameSchema.max(186))
    : undefined;
  const appsDomainTrial = has("APPS_DOMAIN_TRIAL")
    ? read("APPS_DOMAIN_TRIAL", z.enum(["0", "1"])) === "1"
    : false;
  const browserStopBy = has("BROWSER_STOP_BY")
    ? read("BROWSER_STOP_BY", BrowserStopBySchema)
    : undefined;
  // Until checkout offers a choice it uses the first computer on sale. Keep the old
  // settings for installations that only list browser plans, and for a rolling upgrade.
  const computers = billing.plans.filter((one) => one.product === "computer");
  const computer = computers.find((one) => one.onSale) ?? computers[0];
  // The list response still needs a plan even when only browsers are sold. Never
  // offer or charge that price for a computer.
  const browserOnly = !computer && billing.plans.length > 0 && !has("STRIPE_PRICE_ID");
  const defaults = computer ?? (browserOnly ? billing.plans[0] : undefined);
  const stripePriceId = browserOnly
    ? "unset"
    : computer && !has("STRIPE_PRICE_ID")
      ? computer.priceId
      : stripe("STRIPE_PRICE_ID", z.string().regex(/^price_[A-Za-z0-9]{1,128}$/u), "unset");
  const plan = {
    name:
      defaults && !has("PLAN_NAME")
        ? defaults.name
        : read("PLAN_NAME", CloudComputerPlanSchema.shape.name),
    currency:
      defaults && !has("CURRENCY")
        ? defaults.currency
        : read("CURRENCY", CloudComputerPlanSchema.shape.currency),
    amountMinor:
      defaults && !has("PRICE_MINOR")
        ? defaults.amountMinor
        : read(
            "PRICE_MINOR",
            z
              .string()
              .regex(/^\d+$/u)
              .transform(Number)
              .pipe(CloudComputerPlanSchema.shape.amountMinor),
          ),
  };
  const interval = has("PRICE_INTERVAL")
    ? read("PRICE_INTERVAL", z.enum(["day", "week", "month", "year"]))
    : (computer?.interval ?? "month");
  if (
    billing.plans.some(
      (one) =>
        one.currency !== plan.currency ||
        (one.product === "browser" && one.priceId === stripePriceId),
    ) ||
    (computer &&
      (computer.priceId !== stripePriceId ||
        computer.name !== plan.name ||
        computer.amountMinor !== plan.amountMinor ||
        computer.interval !== interval ||
        (!computer.onSale && sales !== "closed" && has("STRIPE_PRICE_ID"))))
  )
    throw new Error(
      `${prefix}PLANS_JSON contradicts ${prefix}STRIPE_PRICE_ID, PLAN_NAME, CURRENCY, PRICE_MINOR or PRICE_INTERVAL`,
    );
  return {
    provisionerEmail: read(
      "PROVISIONER_EMAIL",
      z.email().refine((value) => value.endsWith(".iam.gserviceaccount.com")),
    ),
    domain,
    ...(appsDomain !== undefined ? { appsDomain } : {}),
    ...(arrivalsOff && preview ? { arrivalsFrom: new Date(preview.from) } : {}),
    ...(departuresOff && preview ? { departuresFrom: new Date(preview.from) } : {}),
    appsDomainTrial: appsDomain !== undefined && appsDomainTrial,
    region,
    ...(has("REGION_LABEL")
      ? { regionLabel: read("REGION_LABEL", CloudComputerRegionSchema.shape.label) }
      : {}),
    serverType,
    // This is an Account product contract. The deployment provider, cluster,
    // image allowlist and network policies stay outside the client tree.
    ...(personalLinux ? { personalLinux: true as const } : {}),
    // A computer that first starts while this is set runs its own browser and gets none at the
    // hosted browser service. One that has a browser there keeps it. One given in the preview gets
    // none there either way: without this it has no browser.
    ...(ownBrowser ? { ownBrowser: true as const } : {}),
    // Setting zero drains new purchases. Omitting the setting keeps legacy operators on
    // their reserved repository pool. A paid checkout always keeps its recorded mode.
    ...(has("SNAPSHOT_CAPACITY")
      ? { snapshotCapacity: read("SNAPSHOT_CAPACITY", integer(0, 1_000_000)) }
      : {}),
    release,
    ...(has("RELEASE_HOLDERS_JSON")
      ? { releaseHolders: read("RELEASE_HOLDERS_JSON", json.pipe(z.array(CloudComputerIdSchema))) }
      : {}),
    ...(firstRelease ? { firstRelease } : {}),
    // Set: this Account follows the public list of Betas by itself, up to what this says.
    ...(has("RESTORE_READ_JSON")
      ? { restoreRead: read("RESTORE_READ_JSON", json.pipe(RestoreReadSchema)) }
      : {}),
    ...(has("BACKUP_KEY_PROJECT")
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
    stripePriceId,
    plan,
    sales: browserOnly || (computer && !computer.onSale) ? ("closed" as const) : sales,
    // Defaults for a new gift. Existing computers keep their own browser setting.
    ...(preview
      ? {
          preview: {
            ...preview,
            ...(relay ? { includedAi: true } : {}),
            ...(ownBrowser ? { ownBrowser: true } : {}),
          },
        }
      : {}),
    ...(relay && preview
      ? {
          includedAi: {
            ...relay,
            ...includedWindow(preview),
          },
        }
      : {}),
    ...(aiPlansOff.length && preview
      ? { aiPlansOff: { makers: aiPlansOff, from: new Date(preview.from) } }
      : {}),
    browserWaitingLimit: has("BROWSER_WAITING_LIMIT")
      ? read("BROWSER_WAITING_LIMIT", integer(0, 1_000_000))
      : undefined,
    /** What can be paid for, what it costs and what is in it. */
    billing,
    /** Whether Stripe is set up. */
    payments,
    /**
     * A person who paid and has no ready Cloud Computer this many minutes after its readiness
     * began is a page. At least 15, and keep it above the provisioner's own readiness deadline
     * (10 minutes), inside which a first set-up and a restore finish or are reported failed.
     */
    notReadyAfterMinutes: has("NOT_READY_MINUTES")
      ? read("NOT_READY_MINUTES", integer(15, 1_440))
      : 30,
    /** Sent a GET after each clean billing pass, so a monitor knows the pass still runs. */
    heartbeatUrl: has("HEARTBEAT_URL")
      ? read(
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
        )
      : undefined,
    interval,
    ...(browserStopBy && browserStopBy.length > 0 ? { browserStopBy } : {}),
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
