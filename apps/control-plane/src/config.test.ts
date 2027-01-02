import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brokerProviderFixture } from "./auth/hosted-oauth-broker.test-support.js";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  opensteerAccountNativeOAuthClients,
  opensteerDesktopClient,
  opensteerMobileClient,
} from "@opensteer/core";
import { beforeAll, describe, expect, it } from "vitest";
import { loadCloudComputerConfig } from "./cloud-computers/config.js";
import {
  assertNativeOAuthConfig,
  loadControlPlaneConfig,
  loadControlPlaneMigrationConfig,
} from "./config.js";

const hostedAppsSigningKey = generateKeyPairSync("ed25519")
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();

const validEnvironment = {
  NODE_ENV: "production",
  OPENSTEER_CONTROL_PLANE_DATABASE_URL: "postgresql://db.example/opensteer",
  OPENSTEER_CONTROL_PLANE_PUBLIC_URL: "https://accounts.opensteer.com",
  OPENSTEER_CONTROL_PLANE_AUTH_SECRET: "a".repeat(32),
  OPENSTEER_ADOPTION_OPERATION_KEY: "A".repeat(43),
  OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY: "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM",
  OPENSTEER_GOOGLE_CLIENT_ID: "google-client",
  OPENSTEER_GOOGLE_CLIENT_SECRET: "google-secret",
  OPENSTEER_PORTAL_ORIGIN: "https://app.opensteer.com",
  OPENSTEER_CONNECT_DOMAIN: "connect-route.opensteer.com",
  OPENSTEER_CONNECT_CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN: "cloudflare-api-token-secret",
  OPENSTEER_CONNECT_CLOUDFLARE_ZONE_ID: "b".repeat(32),
  OPENSTEER_CONNECT_CLOUDFLARE_WORKERS_ROUTE_BYPASS: "on",
  OPENSTEER_CONNECT_CREDENTIAL_DERIVATION_SECRET: "d".repeat(32),
  OPENSTEER_HOSTED_APPS_PUBLISH_URL: "https://publish.example-apps.com",
  OPENSTEER_HOSTED_APPS_DOMAIN: "example-apps.com",
  OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL: "1",
  OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY: hostedAppsSigningKey,
} satisfies NodeJS.ProcessEnv;

const hostedAppsKeys = [
  "OPENSTEER_HOSTED_APPS_PUBLISH_URL",
  "OPENSTEER_HOSTED_APPS_DOMAIN",
  "OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL",
  "OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY",
] as const;

function withoutHostedApps(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const rest = { ...environment };
  for (const key of hostedAppsKeys) delete rest[key];
  return rest;
}

it("keeps publishing optional and checks its settings as a group", () => {
  expect(
    loadControlPlaneConfig({
      ...validEnvironment,
      OPENSTEER_HOSTED_APPS_BETA_ONLY: "1",
      OPENSTEER_HOSTED_APPS_MAX_PER_ACCOUNT: "2",
    }).hostedApps,
  ).toMatchObject({ betaOnly: true, maxAppsPerAccount: 2 });
  expect(loadControlPlaneConfig(validEnvironment).hostedApps).toMatchObject({
    betaOnly: false,
    publishApiUrl: "https://publish.example-apps.com",
    domain: "example-apps.com",
  });
  expect(loadControlPlaneConfig(withoutHostedApps(validEnvironment)).hostedApps).toBeUndefined();
  expect(() =>
    loadControlPlaneConfig({
      ...validEnvironment,
      OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY: undefined,
    }),
  ).toThrow(/OPENSTEER_HOSTED_APPS_TOKEN_SIGNING_KEY/u);
  expect(
    loadControlPlaneConfig({ ...withoutHostedApps(validEnvironment), NODE_ENV: "test" }).hostedApps,
  ).toBeUndefined();
});

it("reads the owner's native browser apps from the Account runtime directory, and none without", () => {
  const directory = mkdtempSync(join(tmpdir(), "browser-apps-config-"));
  const environment = {
    ...validEnvironment,
    OPENSTEER_MANAGED_HOME_CONFIG_DIRECTORY: directory,
  };
  const name = "OPENSTEER_ACCOUNT_BROWSER_APPS";
  const apps = [
    {
      clientId: "example-browser",
      name: "Example Browser",
      redirectUri: "com.example.browser:/oauth/callback",
    },
  ];
  try {
    const without = loadControlPlaneConfig(environment);
    expect(without).not.toHaveProperty("browserApps");
    writeFileSync(join(directory, name), JSON.stringify(apps) + "\n", { mode: 0o600 });
    expect(loadControlPlaneConfig(environment)).toEqual({ ...without, browserApps: apps });
    // A file named by hand, and never both.
    const named = { ...validEnvironment, [`${name}_FILE`]: join(directory, name) };
    expect(loadControlPlaneConfig(named).browserApps).toEqual(apps);
    expect(() => loadControlPlaneConfig({ ...named, [name]: JSON.stringify(apps) })).toThrow(
      `Configure one of ${name} and ${name}_FILE`,
    );
    writeFileSync(join(directory, name), "private words that are no JSON");
    expect(() => loadControlPlaneConfig(environment)).toThrow(name);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

it("loads optional managed Home settings from the Account runtime directory", () => {
  const directory = mkdtempSync(join(tmpdir(), "managed-home-config-"));
  let environment: NodeJS.ProcessEnv = {
    ...validEnvironment,
    OPENSTEER_MANAGED_HOME_CONFIG_DIRECTORY: directory,
  };
  try {
    expect(loadControlPlaneConfig(environment).cloudComputers).toBeUndefined();
    const files = {
      OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL: "home@example.iam.gserviceaccount.com",
      OPENSTEER_CLOUD_COMPUTER_DOMAIN: "homes.example.com",
      OPENSTEER_CLOUD_COMPUTER_REGION: "us-central1-a",
      OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE: "e2-standard-4",
      OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON: JSON.stringify({
        version: "1.0.0",
        installerUrl: "https://releases.example.com/install",
        installerSha256: "a".repeat(64),
        images: Object.fromEntries(
          ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
            (name) => [name, `registry.example.com/${name}@sha256:${"b".repeat(64)}`],
          ),
        ),
      }),
      OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY: "sk_test_123456789",
      OPENSTEER_CLOUD_COMPUTER_STRIPE_WEBHOOK_SECRET: "whsec_123456789",
      OPENSTEER_CLOUD_COMPUTER_STRIPE_PORTAL_CONFIGURATION_ID: "bpc_personal",
      OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: "price_personal",
      OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Personal",
      OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
      OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2900",
    };
    for (const [name, value] of Object.entries(files)) {
      writeFileSync(join(directory, name), value + "\n", { mode: 0o600 });
    }
    const config = loadControlPlaneConfig({
      ...environment,
      OPENSTEER_CLOUD_COMPUTER_REGION: "europe-west3-a",
    });
    expect(config.cloudComputers).toMatchObject({
      stripeKey: files.OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY,
      stripeWebhookSecret: files.OPENSTEER_CLOUD_COMPUTER_STRIPE_WEBHOOK_SECRET,
      region: "europe-west3-a",
      // Selling to anybody is a choice somebody makes.
      sales: "invited",
      notReadyAfterMinutes: 30,
      browserWaitingLimit: undefined,
    });
    expect(config.cloudComputers?.arrivalsFrom).toBeUndefined();
    const arrivals = (flag: string, from?: string) =>
      loadControlPlaneConfig({
        ...environment,
        OPENSTEER_CLOUD_COMPUTER_ARRIVALS_OFF: flag,
        ...(from
          ? {
              OPENSTEER_CLOUD_COMPUTER_PREVIEW_JSON: JSON.stringify({
                from,
                contact: "help@example.com",
                freeUntil: "2030-03-07",
                extraUsdADay: 5,
              }),
            }
          : {}),
      }).cloudComputers?.arrivalsFrom;
    expect(arrivals("", "2030-01-08")).toBeUndefined();
    expect(arrivals("0")).toBeUndefined();
    expect(() => arrivals("1")).toThrow(/PREVIEW_JSON/u);
    expect(() => arrivals("1", "2030-02-30")).toThrow(/PREVIEW_JSON/u);
    expect(() => arrivals("yes")).toThrow(/ARRIVALS_OFF/u);
    expect(arrivals("1", "2030-01-08")).toEqual(new Date("2030-01-08T00:00:00Z"));
    expect(config.cloudComputers?.departuresFrom).toBeUndefined();
    const departures = (flag: string, from?: string) =>
      loadControlPlaneConfig({
        ...environment,
        OPENSTEER_CLOUD_COMPUTER_DEPARTURES_OFF: flag,
        ...(from
          ? {
              OPENSTEER_CLOUD_COMPUTER_PREVIEW_JSON: JSON.stringify({
                from,
                contact: "help@example.com",
                freeUntil: "2026-03-04",
              }),
            }
          : {}),
      }).cloudComputers;
    expect(departures("", "2026-01-05")?.departuresFrom).toBeUndefined();
    expect(departures("0")?.departuresFrom).toBeUndefined();
    expect(() => departures("1")).toThrow(/PREVIEW_JSON/u);
    expect(() => departures("yes")).toThrow(/DEPARTURES_OFF/u);
    expect(departures("1", "2026-01-05")).toMatchObject({
      departuresFrom: new Date("2026-01-05T00:00:00Z"),
    });
    // Neither setting turns the other on.
    expect(departures("1", "2026-01-05")?.arrivalsFrom).toBeUndefined();
    expect(config.cloudComputers?.heartbeatUrl).toBeUndefined();
    const restoreRead = {
      database: "0001_initial",
      postgres: `postgres:17@sha256:${"c".repeat(64)}`,
    };
    writeFileSync(
      join(directory, "OPENSTEER_CLOUD_COMPUTER_RESTORE_READ_JSON"),
      JSON.stringify(restoreRead),
    );
    const watched = loadControlPlaneConfig({
      ...environment,
      OPENSTEER_CLOUD_COMPUTER_SALES: "open",
      OPENSTEER_CLOUD_COMPUTER_NOT_READY_MINUTES: "45",
      OPENSTEER_CLOUD_COMPUTER_BROWSER_WAITING_LIMIT: "0",
      OPENSTEER_CLOUD_COMPUTER_HEARTBEAT_URL: "https://hc.example.com/ping/billing",
    }).cloudComputers;
    expect(watched?.restoreRead).toEqual(restoreRead);
    expect(watched?.sales).toBe("open");
    expect(watched?.notReadyAfterMinutes).toBe(45);
    expect(watched).toMatchObject({ browserWaitingLimit: 0 });
    expect(() =>
      loadControlPlaneConfig({
        ...environment,
        OPENSTEER_CLOUD_COMPUTER_BROWSER_WAITING_LIMIT: "-1",
      }),
    ).toThrow("OPENSTEER_CLOUD_COMPUTER_BROWSER_WAITING_LIMIT");
    expect(watched?.heartbeatUrl?.href).toBe("https://hc.example.com/ping/billing");
    // Off unless somebody turns it on, and only where agents have a computer of their own.
    expect(config.cloudComputers).not.toHaveProperty("ownBrowser");
    const own = (settings: Record<string, string>) =>
      loadCloudComputerConfig({
        ...files,
        OPENSTEER_CLOUD_COMPUTER_OWN_BROWSER: "true",
        ...settings,
      });
    expect(own({ OPENSTEER_CLOUD_COMPUTER_PERSONAL_LINUX: "true" })?.ownBrowser).toBe(true);
    expect(() => own({})).toThrow(/OWN_BROWSER needs OPENSTEER_CLOUD_COMPUTER_PERSONAL_LINUX/u);
    // With nothing for sale no Stripe setting is needed, and nobody can know the webhook's secret.
    const stripeless = () =>
      loadCloudComputerConfig({
        ...Object.fromEntries(Object.entries(files).filter(([name]) => !name.includes("_STRIPE_"))),
        OPENSTEER_CLOUD_COMPUTER_SALES: "closed",
      });
    expect(stripeless()).toMatchObject({ sales: "closed", stripePriceId: "unset" });
    expect(stripeless()?.stripeWebhookSecret).toMatch(/^whsec_[0-9a-f]{64}$/u);
    expect(stripeless()?.stripeWebhookSecret).not.toBe(stripeless()?.stripeWebhookSecret);
    expect(stripeless()?.payments).toBe(false);
    expect(stripeless()).not.toHaveProperty("preview");
    // Plans need Stripe, and tell what is wrong by the setting's name alone.
    expect(stripeless()?.billing).toEqual({ tax: false, plans: [] });
    const plans = {
      tax: "added",
      plans: [
        {
          product: "browser",
          id: "first",
          name: "First",
          priceId: "price_first",
          currency: "usd",
          amountMinor: 1200,
          interval: "month",
          onSale: true,
          includes: { trafficGb: 5 },
        },
      ],
    };
    const planned = (setting: object, settings: object = files) =>
      loadCloudComputerConfig({
        ...settings,
        OPENSTEER_CLOUD_COMPUTER_PLANS_JSON: JSON.stringify(setting),
      })?.billing;
    expect(planned(plans)).toEqual(plans);
    const computer = {
      product: "computer",
      id: "personal",
      name: "Personal",
      priceId: "price_personal",
      currency: "usd",
      amountMinor: 2900,
      interval: "month",
      onSale: true,
      includes: { memoryGiB: 8, diskGb: 50, sandboxCpuSeconds: 0, aloneSeconds: 0 },
    };
    const listed = { ...plans, plans: [...plans.plans, computer] };
    expect(planned(listed)).toEqual(listed);
    const onlyList = {
      ...files,
      OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: undefined,
      OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: undefined,
      OPENSTEER_CLOUD_COMPUTER_CURRENCY: undefined,
      OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: undefined,
      OPENSTEER_CLOUD_COMPUTER_PLANS_JSON: JSON.stringify(listed),
    };
    expect(
      loadCloudComputerConfig({
        ...onlyList,
        OPENSTEER_CLOUD_COMPUTER_PLANS_JSON: JSON.stringify(plans),
      }),
    ).toMatchObject({ sales: "closed", stripePriceId: "unset" });
    expect(loadCloudComputerConfig(onlyList)).toMatchObject({
      stripePriceId: computer.priceId,
      plan: { name: computer.name, currency: "usd", amountMinor: 2900 },
    });
    expect(
      loadCloudComputerConfig({
        ...onlyList,
        OPENSTEER_CLOUD_COMPUTER_SALES: "open",
        OPENSTEER_CLOUD_COMPUTER_PLANS_JSON: JSON.stringify({
          ...listed,
          plans: [{ ...computer, onSale: false }],
        }),
      }),
    ).toMatchObject({ sales: "open", stripePriceId: computer.priceId });
    for (const [key, value] of Object.entries({
      STRIPE_PRICE_ID: "price_other",
      PLAN_NAME: "Other",
      CURRENCY: "eur",
      PRICE_MINOR: "1200",
      PRICE_INTERVAL: "week",
    }))
      expect(() =>
        loadCloudComputerConfig({ ...onlyList, [`OPENSTEER_CLOUD_COMPUTER_${key}`]: value }),
      ).toThrow(/contradicts/u);
    expect(() => planned({ plans: plans.plans })).toThrow(/^Missing or invalid .*PLANS_JSON$/u);
    const like = (patch: object) => () =>
      planned({ ...plans, plans: [{ ...plans.plans[0], ...patch }] });
    expect(like({ currency: "eur" })).toThrow(/contradicts/u);
    // The price that is sold already can't be another product's, or off sale.
    expect(like({ priceId: files.OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID })).toThrow(
      /contradicts/u,
    );
    expect(() =>
      planned(plans, {
        ...Object.fromEntries(Object.entries(files).filter(([name]) => !name.includes("_STRIPE_"))),
        OPENSTEER_CLOUD_COMPUTER_SALES: "closed",
      }),
    ).toThrow(/PLANS_JSON needs/u);
    const given = (preview: object) =>
      loadCloudComputerConfig({
        ...files,
        OPENSTEER_CLOUD_COMPUTER_PREVIEW_JSON: JSON.stringify(preview),
      })?.preview;
    const preview = {
      contact: "help@example.com",
      extraUsdADay: 5,
      freeUntil: "2030-03-07",
      from: "2030-01-08",
    };
    const previewWithoutExtras = {
      contact: "help@example.com",
      freeUntil: "2030-03-07",
      from: "2030-01-08",
    };
    expect(given(preview)).toEqual(preview);
    expect(given(previewWithoutExtras)).toEqual(previewWithoutExtras);
    expect(given(previewWithoutExtras)?.extraUsdADay).toBeUndefined();
    expect(
      loadCloudComputerConfig({
        ...files,
        OPENSTEER_CLOUD_COMPUTER_PREVIEW_JSON: JSON.stringify(previewWithoutExtras),
      })?.aiPlansOff,
    ).toBeUndefined();
    expect(() => given({ ...preview, freeUntil: "March" })).toThrow(/PREVIEW_JSON/u);
    expect(() => given({ ...preview, extraUsdADay: 0 })).toThrow(/PREVIEW_JSON/u);
    expect(() => given({ ...preview, extraUsdADay: "five" })).toThrow(/PREVIEW_JSON/u);
    // Every maker's plan can be signed in to until it is named, for computers made since that day.
    const plansOff = (makers: string, since: object | null = preview) =>
      loadCloudComputerConfig({
        ...files,
        ...(since ? { OPENSTEER_CLOUD_COMPUTER_PREVIEW_JSON: JSON.stringify(since) } : {}),
        OPENSTEER_CLOUD_COMPUTER_AI_PLANS_OFF: makers,
      })?.aiPlansOff;
    expect(plansOff("")).toBeUndefined();
    expect(plansOff("", null)).toBeUndefined();
    expect(plansOff("claude, chatgpt,other")).toEqual({
      makers: ["claude", "chatgpt", "other"],
      from: new Date("2030-01-08T00:00:00.000Z"),
    });
    // A slip in a name, or no day to go by, stops the start instead of leaving sign-ins open.
    expect(() => plansOff("clause")).toThrow(/AI_PLANS_OFF/u);
    expect(() => plansOff("claude", null)).toThrow(/PREVIEW_JSON/u);
    // All of them or none: with a key the others must be there, for sale or not.
    for (const sales of ["invited", "open", "closed"])
      expect(() =>
        loadCloudComputerConfig({
          ...files,
          OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: undefined,
          OPENSTEER_CLOUD_COMPUTER_SALES: sales,
        }),
      ).toThrow(/OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID/u);
    expect(config.cloudComputers?.appsDomain).toBeUndefined();
    expect(config.cloudComputers?.appsDomainTrial).toBe(false);
    // M1: non-public-suffix apps domain is refused without OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL=1.
    expect(() =>
      loadControlPlaneConfig({
        ...environment,
        OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN: "apps.example-usercontent.com",
      }),
    ).toThrow(/OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL/u);
    // M1: trial opt-in accepts a disjoint non-public-suffix apps domain and marks appsDomainTrial=true.
    const trialConfig = loadControlPlaneConfig({
      ...environment,
      OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN: "apps.example-usercontent.com",
      OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL: "1",
    }).cloudComputers;
    expect(trialConfig?.appsDomain).toBe("apps.example-usercontent.com");
    expect(trialConfig?.appsDomainTrial).toBe(true);
    // M1: a private public suffix (in the PSL private section) works without the trial flag.
    const pslConfig = loadControlPlaneConfig({
      ...environment,
      OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN: "pages.dev",
    }).cloudComputers;
    expect(pslConfig?.appsDomain).toBe("pages.dev");
    expect(pslConfig?.appsDomainTrial).toBe(false);
    // Invalid trial flag values are rejected.
    expect(() =>
      loadControlPlaneConfig({
        ...environment,
        OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN: "apps.example-usercontent.com",
        OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL: "true",
      }),
    ).toThrow("OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL");
    for (const badAppsDomain of [
      "",
      "localhost",
      "apps.localhost",
      "apps.local",
      "apps.internal",
      "apps.home.arpa",
      "apps.arpa",
      "apps.invalid",
      "apps.test",
      "apps.example",
      "example.net",
      "apps.example.net",
      "apps.onion",
      "apps.alt",
      "apps.nonexistenttld",
      ".apps.example-usercontent.com",
      "https://apps.example-usercontent.com",
      "apps.example-usercontent.com:443",
      "Apps.Example.Com",
      `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(65)}.com`,
      // ICANN public suffixes are always refused, even with TRIAL=1.
      "com",
      "co.uk",
      // M1: same registrable domain (PSL site) as Account, portal, website, Connect, or Homes.
      "accounts.opensteer.com",
      "apps.accounts.opensteer.com",
      "app.opensteer.com",
      "apps.app.opensteer.com",
      "opensteer.com",
      "apps.opensteer.com",
      "connect-route.opensteer.com",
      "apps.connect-route.opensteer.com",
      // Same site as Homes' domain (computers.example.com -> example.com).
      "computers.example.com",
      "apps.example.com",
    ]) {
      expect(
        () =>
          loadControlPlaneConfig({
            ...environment,
            OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN: badAppsDomain,
            OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL: "1",
          }),
        badAppsDomain,
      ).toThrow();
    }
    // Same registrable site as an independent Connect or Website domain is also refused.
    for (const extra of [
      {
        OPENSTEER_CONNECT_DOMAIN: "opensteerapp.com",
        OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN: "cc-apps.opensteerapp.com",
      },
      {
        OPENSTEER_WEBSITE_ORIGIN: "https://www.opensteer-site.org",
        OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN: "apps.opensteer-site.org",
      },
      {
        OPENSTEER_PORTAL_ORIGIN: "https://portal.opensteer-portal.org",
        OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN: "apps.opensteer-portal.org",
      },
    ]) {
      expect(() =>
        loadControlPlaneConfig({
          ...environment,
          ...extra,
          OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN_TRIAL: "1",
        }),
      ).toThrow();
    }
    // M1: with no default app host suffix, OPENSTEER_CLOUD_COMPUTER_DOMAIN up to 214 chars works without an apps domain.
    const longDomain = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(10)}.com`;
    expect(longDomain.length).toBeGreaterThan(186);
    expect(longDomain.length).toBeLessThanOrEqual(214);
    expect(
      loadControlPlaneConfig({
        ...environment,
        OPENSTEER_CLOUD_COMPUTER_DOMAIN: longDomain,
      }).cloudComputers?.domain,
    ).toBe(longDomain);
    for (const [name, value] of [
      ["OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON", "{"],
      ["OPENSTEER_CLOUD_COMPUTER_RELEASE_HOLDERS_JSON", '["unknown"]'],
      ["OPENSTEER_CLOUD_COMPUTER_RESTORE_READ_JSON", "{"],
      ["OPENSTEER_CLOUD_COMPUTER_RESTORE_READ_JSON", "{}"],
      ["OPENSTEER_CLOUD_COMPUTER_NOT_READY_MINUTES", "2"],
      // Below the provisioner's own readiness deadline and a normal first set-up's margin.
      ["OPENSTEER_CLOUD_COMPUTER_NOT_READY_MINUTES", "14"],
      ["OPENSTEER_CLOUD_COMPUTER_HEARTBEAT_URL", "http://hc.example.com/ping/billing"],
    ] as const)
      expect(() => loadControlPlaneConfig({ ...environment, [name]: value })).toThrow(
        `Missing or invalid ${name}`,
      );
    // The synthetic purchase's sign-in opens only beside a test-mode Stripe secret key (U6, S4).
    const synthetic = {
      OPENSTEER_SYNTHETIC_SIGN_IN_EMAIL: "Synthetic@Example.com",
      OPENSTEER_SYNTHETIC_SIGN_IN_PASSWORD: "s".repeat(24),
    };
    expect(loadControlPlaneConfig({ ...environment, ...synthetic }).syntheticSignIn).toEqual({
      email: "synthetic@example.com",
      password: "s".repeat(24),
    });
    for (const key of ["sk_live_123456789", "rk_live_123456789", "rk_test_123456789"])
      expect(() =>
        loadControlPlaneConfig({
          ...environment,
          ...synthetic,
          OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY: key,
        }),
      ).toThrow("needs a test-mode Stripe secret key");
    expect(() =>
      loadControlPlaneConfig({
        ...environment,
        OPENSTEER_SYNTHETIC_SIGN_IN_EMAIL: "synthetic@example.com",
      }),
    ).toThrow("email and password together");
    expect(() =>
      loadControlPlaneConfig({
        ...environment,
        ...synthetic,
        OPENSTEER_APP_REVIEW_EMAIL: "synthetic@example.com",
        OPENSTEER_APP_REVIEW_PASSWORD: "r".repeat(24),
      }),
    ).toThrow("must not be the App Review account");
    // Native apps of the service's owner: private settings, and none unless they are there.
    const app = {
      clientId: "example-browser",
      name: "Example Browser",
      redirectUri: "com.example.browser:/oauth/callback",
    };
    const withApps = (apps: unknown) =>
      loadControlPlaneConfig({
        ...environment,
        OPENSTEER_ACCOUNT_BROWSER_APPS: typeof apps === "string" ? apps : JSON.stringify(apps),
      });
    expect(loadControlPlaneConfig(environment).browserApps).toBeUndefined();
    expect(withApps([app]).browserApps).toEqual([app]);
    expect(withApps([{ ...app, loopback: true }]).browserApps).toEqual([
      { ...app, loopback: true },
    ]);
    expect(withApps([{ ...app, ended: true }]).browserApps).toEqual([{ ...app, ended: true }]);
    // The Account does not start. It never goes on without the apps.
    for (const wrong of [
      "private words that are no JSON",
      "",
      "null",
      [{ ...app, ended: false }],
      [{ ...app, loopback: "http://127.0.0.1" }],
      [],
      [{ ...app, redirectUri: "https://example.com/callback" }],
      [{ ...app, scopes: ["deployments:write"] }],
      // One of Opensteer's own, by its ID and by its redirect scheme, and two apps sharing one.
      [{ ...app, clientId: opensteerDesktopClient.clientId }],
      [{ ...app, redirectUri: opensteerMobileClient.accountCallback }],
      [app, { ...app, clientId: "example-browser-phone" }],
    ])
      expect(() => withApps(wrong)).toThrow("OPENSTEER_ACCOUNT_BROWSER_APPS");
    expect(() => withApps("private words that are no JSON")).not.toThrow("private words");

    // Who may open /stop to switch off one cloud browser: accountId:provider:providerSub.
    const actorOne = "acct_00000000-0000-4000-8000-000000000001";
    const actorTwo = "acct_00000000-0000-4000-8000-000000000002";
    const stopByKey = "OPENSTEER_CLOUD_COMPUTER_BROWSER_STOP_BY";
    const withStopBy = (value: string | undefined) =>
      loadControlPlaneConfig({
        ...environment,
        ...(value === undefined ? {} : { [stopByKey]: value }),
      }).cloudComputers;
    expect(withStopBy(undefined)?.browserStopBy).toBeUndefined();
    expect(withStopBy("")?.browserStopBy).toBeUndefined();
    expect(withStopBy("   ")?.browserStopBy).toBeUndefined();
    expect(withStopBy(`${actorOne}:google:108234567890123456789`)?.browserStopBy).toEqual([
      { accountId: actorOne, provider: "google", providerAccountId: "108234567890123456789" },
    ]);
    expect(
      withStopBy(
        ` ${actorOne}:google:108234567890123456789 , ${actorTwo}:apple:001234.abcdef0123456789.1234 `,
      )?.browserStopBy,
    ).toEqual([
      { accountId: actorOne, provider: "google", providerAccountId: "108234567890123456789" },
      {
        accountId: actorTwo,
        provider: "apple",
        providerAccountId: "001234.abcdef0123456789.1234",
      },
    ]);
    // Loaded from the managed Home runtime directory as a file, and empty file disables it.
    writeFileSync(join(directory, stopByKey), "\n", { mode: 0o600 });
    expect(loadControlPlaneConfig(environment).cloudComputers?.browserStopBy).toBeUndefined();
    writeFileSync(join(directory, stopByKey), `${actorOne}:google:sub-file-1\n`, { mode: 0o600 });
    expect(loadControlPlaneConfig(environment).cloudComputers?.browserStopBy).toEqual([
      { accountId: actorOne, provider: "google", providerAccountId: "sub-file-1" },
    ]);
    expect(() =>
      loadControlPlaneConfig({
        ...environment,
        [stopByKey]: `${actorOne}:google:sub-env-1`,
        [`${stopByKey}_FILE`]: join(directory, stopByKey),
      }),
    ).toThrow(`Configure one of ${stopByKey} and ${stopByKey}_FILE`);
    rmSync(join(directory, stopByKey));
    // Every malformed setting refuses startup and never echoes the private value.
    for (const badStopBy of [
      "owner@example.com:google:123456",
      `${actorOne}:google`,
      `${actorOne}:google:`,
      `${actorOne}:github:123456`,
      `${actorOne}:company:123456`,
      `${actorOne}:GOOGLE:123456`,
      `${actorOne}:google:owner@gmail.com`,
      `${actorOne}:google:123:456`,
      `${actorOne}:google:has space`,
      `${actorOne}:google:123456,`,
      `,${actorOne}:google:123456`,
      `${actorOne}:google:123456,,${actorTwo}:apple:789`,
      `${actorOne}:google:123456,${actorOne}:google:999999`,
      "not-an-account:apple:123456",
    ]) {
      expect(() => withStopBy(badStopBy), badStopBy).toThrow(stopByKey);
      expect(() => withStopBy(badStopBy), badStopBy).not.toThrow("123456");
      expect(() => withStopBy(badStopBy), badStopBy).not.toThrow("owner@gmail.com");
    }
  } finally {
    rmSync(directory, { recursive: true });
  }
});

let apnsPrivateKey: string;
let fcmPrivateKey: string;
let weakRsaPrivateKey: string;
let wrongCurvePrivateKey: string;

function privateKeyPem(key: KeyObject): string {
  return key.export({ format: "pem", type: "pkcs8" }).toString();
}

describe("control-plane configuration", () => {
  beforeAll(() => {
    apnsPrivateKey = privateKeyPem(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
    wrongCurvePrivateKey = privateKeyPem(
      generateKeyPairSync("ec", { namedCurve: "P-384" }).privateKey,
    );
    fcmPrivateKey = privateKeyPem(generateKeyPairSync("rsa", { modulusLength: 2_048 }).privateKey);
    weakRsaPrivateKey = privateKeyPem(
      generateKeyPairSync("rsa", { modulusLength: 1_024 }).privateKey,
    );
  });

  it("loads a migration-only database configuration", () => {
    expect(
      loadControlPlaneMigrationConfig({
        OPENSTEER_CONTROL_PLANE_DATABASE_URL: "postgresql://db.example/opensteer",
      }),
    ).toEqual({ databaseUrl: "postgresql://db.example/opensteer" });
    expect(() =>
      loadControlPlaneMigrationConfig({
        OPENSTEER_CONTROL_PLANE_DATABASE_URL: "https://db.example/opensteer",
      }),
    ).toThrow(/PostgreSQL/u);
  });

  it("prepares both cookie readers by default and rejects unknown cookie stages", () => {
    expect(loadControlPlaneConfig(validEnvironment).accountCookieStage).toBe("prepare");
    for (const stage of ["prepare", "move", "only-new"])
      expect(
        loadControlPlaneConfig({ ...validEnvironment, OPENSTEER_ACCOUNT_COOKIE_STAGE: stage })
          .accountCookieStage,
      ).toBe(stage);
    expect(() =>
      loadControlPlaneConfig({ ...validEnvironment, OPENSTEER_ACCOUNT_COOKIE_STAGE: "on" }),
    ).toThrow();
  });
  it("opens the synthetic purchase's sign-in on no stack that does not say it is a test stack (S4)", () => {
    expect(loadControlPlaneConfig(validEnvironment).syntheticSignIn).toBeUndefined();
    // No Cloud Computer setting at all, so no test-mode key: refused.
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_SYNTHETIC_SIGN_IN_EMAIL: "synthetic@example.com",
        OPENSTEER_SYNTHETIC_SIGN_IN_PASSWORD: "s".repeat(24),
      }),
    ).toThrow("needs a test-mode Stripe secret key");
  });

  it("enables App Review sign-in only with a valid email and a long password together", () => {
    const review = {
      OPENSTEER_APP_REVIEW_EMAIL: " APPREVIEW@OPENSTEER.COM ",
      OPENSTEER_APP_REVIEW_PASSWORD: "r".repeat(24),
    };
    expect(loadControlPlaneConfig(validEnvironment).appReview).toBeUndefined();
    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_APP_REVIEW_EMAIL: review.OPENSTEER_APP_REVIEW_EMAIL,
      }).appReview,
    ).toBeUndefined();
    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_APP_REVIEW_PASSWORD: review.OPENSTEER_APP_REVIEW_PASSWORD,
      }).appReview,
    ).toBeUndefined();
    expect(loadControlPlaneConfig({ ...validEnvironment, ...review }).appReview).toEqual({
      email: "appreview@opensteer.com",
      password: review.OPENSTEER_APP_REVIEW_PASSWORD,
    });
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...review,
        OPENSTEER_APP_REVIEW_EMAIL: "invalid",
      }),
    ).toThrow();
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...review,
        OPENSTEER_APP_REVIEW_PASSWORD: "r".repeat(23),
      }),
    ).toThrow();
  });

  it("requires server-side Cloudflare credentials and a separate derivation secret", () => {
    const missingToken: NodeJS.ProcessEnv = { ...validEnvironment };
    delete missingToken.OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN;
    expect(() => loadControlPlaneConfig(missingToken)).toThrow();

    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_CONNECT_CREDENTIAL_DERIVATION_SECRET: "too-short",
      }),
    ).toThrow();
  });

  it("keeps the Connect route domain independent from the portal origin", () => {
    const config = loadControlPlaneConfig(validEnvironment);
    expect(config.portalOrigin.origin).toBe("https://app.opensteer.com");
    expect(config.connectDomain).toBe("connect-route.opensteer.com");
    expect(config.connectCloudflare.workersRouteBypass).toBe(true);

    const missingDomain: NodeJS.ProcessEnv = { ...validEnvironment };
    delete missingDomain.OPENSTEER_CONNECT_DOMAIN;
    expect(() => loadControlPlaneConfig(missingDomain)).toThrow();
  });

  it("requires an independent Personal Account-link operation key", () => {
    const missingKey: NodeJS.ProcessEnv = { ...validEnvironment };
    delete missingKey.OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY;
    expect(() => loadControlPlaneConfig(missingKey)).toThrow();
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY:
          validEnvironment.OPENSTEER_ADOPTION_OPERATION_KEY,
      }),
    ).toThrow(/different/u);
  });

  it("requires an HTTPS production origin", () => {
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_CONTROL_PLANE_PUBLIC_URL: "http://127.0.0.1:4142",
      }),
    ).toThrow(/HTTPS/u);
  });

  it("allows loopback only outside production", () => {
    const config = loadControlPlaneConfig({
      ...validEnvironment,
      NODE_ENV: "development",
      OPENSTEER_CONTROL_PLANE_PUBLIC_URL: "http://127.0.0.1:4142",
    });
    expect(config.publicOrigin.origin).toBe("http://127.0.0.1:4142");
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        NODE_ENV: "development",
        OPENSTEER_CONTROL_PLANE_PUBLIC_URL: "http://accounts.internal:4142",
      }),
    ).toThrow(/loopback/u);
  });

  it("uses the closed Account registry and rejects direct runtime drift", () => {
    const config = loadControlPlaneConfig({
      ...validEnvironment,
      OPENSTEER_NATIVE_OAUTH_CLIENT_ID: "operator-client",
      OPENSTEER_NATIVE_OAUTH_REDIRECT_URIS: "com.operator.client:/callback",
    });
    expect(config.nativeOAuthClients).toEqual(opensteerAccountNativeOAuthClients);
    expect(() => assertNativeOAuthConfig({ ...config, nativeOAuthClients: [] })).toThrow();
    expect(() =>
      assertNativeOAuthConfig({
        ...config,
        nativeOAuthClients: [
          { ...opensteerAccountNativeOAuthClients[0]!, clientId: "operator-client" },
        ],
      }),
    ).toThrow(/signed first-party Account registry/u);
  });

  it("loads and validates the broker's provider registry without exposing configuration in errors", () => {
    const broker = {
      OPENSTEER_HOSTED_OAUTH_STATE_KEY: Buffer.alloc(32, 11).toString("base64url"),
      OPENSTEER_HOSTED_OAUTH_ENCRYPTION_KEY: "E".repeat(80),
    } satisfies NodeJS.ProcessEnv;
    expect(loadControlPlaneConfig({ ...validEnvironment, ...broker }).hostedOAuth).toMatchObject({
      applications: [],
    });
    const provider = {
      ...brokerProviderFixture("google"),
      provider: "google",
      clientId: "client",
      clientSecret: "secret",
      revision: 7,
    };
    const configured = {
      ...validEnvironment,
      ...broker,
      OPENSTEER_HOSTED_OAUTH_PROVIDERS: JSON.stringify([provider]),
    };
    expect(loadControlPlaneConfig(configured).hostedOAuth?.applications).toEqual([provider]);
    expect(() =>
      loadControlPlaneConfig({ ...configured, OPENSTEER_HOSTED_OAUTH_PROVIDERS: "{" }),
    ).toThrow("must be JSON");
    expect(() =>
      loadControlPlaneConfig({
        ...configured,
        OPENSTEER_HOSTED_OAUTH_PROVIDERS: JSON.stringify([{ ...provider, clientSecret: "" }]),
      }),
    ).toThrow("registry is invalid");
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_HOSTED_OAUTH_PROVIDERS: JSON.stringify([provider]),
      }),
    ).toThrow("require attempt-context");
  });

  it("enables Sign in with Apple only when completely configured with a usable key", () => {
    const apple = {
      OPENSTEER_APPLE_SIGN_IN_CLIENT_ID: "com.opensteer.account",
      OPENSTEER_APPLE_SIGN_IN_KEY_ID: "ABCDE12345",
      OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY: apnsPrivateKey,
      OPENSTEER_APPLE_SIGN_IN_TEAM_ID: "TEAM123456",
    };
    expect(loadControlPlaneConfig(validEnvironment).appleSignIn).toBeUndefined();
    expect(loadControlPlaneConfig({ ...validEnvironment, ...apple }).appleSignIn).toEqual({
      clientId: apple.OPENSTEER_APPLE_SIGN_IN_CLIENT_ID,
      keyId: apple.OPENSTEER_APPLE_SIGN_IN_KEY_ID,
      privateKeyPem: apnsPrivateKey,
      teamId: apple.OPENSTEER_APPLE_SIGN_IN_TEAM_ID,
    });
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_APPLE_SIGN_IN_CLIENT_ID: apple.OPENSTEER_APPLE_SIGN_IN_CLIENT_ID,
      }),
    ).toThrow("Sign in with Apple requires");
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...apple,
        OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY: wrongCurvePrivateKey,
      }),
    ).toThrow("OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY");
  });

  it("enables either push provider independently with usable keys", () => {
    expect(loadControlPlaneConfig(validEnvironment).push).toBeUndefined();

    const push = {
      OPENSTEER_APNS_KEY_ID: "ABCDE12345",
      OPENSTEER_APNS_PRIVATE_KEY: apnsPrivateKey,
      OPENSTEER_APNS_TEAM_ID: "TEAM123456",
      OPENSTEER_APNS_TOPIC: "com.opensteer.mobile",
      OPENSTEER_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
        client_email: "push@example-project.iam.gserviceaccount.com",
        private_key: fcmPrivateKey,
        project_id: "example-project",
      }),
    } satisfies NodeJS.ProcessEnv;

    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_APNS_KEY_ID: push.OPENSTEER_APNS_KEY_ID,
      }),
    ).toThrow(/Push delivery requires/u);
    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        ...push,
        OPENSTEER_FCM_SERVICE_ACCOUNT_JSON: undefined,
      }).push,
    ).toMatchObject({ apns: { topic: "com.opensteer.mobile" } });
    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_FCM_SERVICE_ACCOUNT_JSON: push.OPENSTEER_FCM_SERVICE_ACCOUNT_JSON,
      }).push,
    ).toMatchObject({ fcm: { projectId: "example-project" } });
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...push,
        OPENSTEER_FCM_SERVICE_ACCOUNT_JSON: "{",
      }),
    ).toThrow(/service-account JSON document/u);

    expect(loadControlPlaneConfig({ ...validEnvironment, ...push }).push).toEqual({
      apns: {
        keyId: "ABCDE12345",
        privateKeyPem: apnsPrivateKey,
        teamId: "TEAM123456",
        topic: "com.opensteer.mobile",
      },
      fcm: {
        clientEmail: "push@example-project.iam.gserviceaccount.com",
        privateKeyPem: fcmPrivateKey,
        projectId: "example-project",
        tokenUri: "https://oauth2.googleapis.com/token",
      },
    });

    // A key that only fails when the first push is sent is a notification
    // nobody gets and nobody is told about, so every refusal below is a
    // startup error rather than a delivery-time one.
    const fabricated = `-----BEGIN PRIVATE KEY-----\n${"k".repeat(120)}\n-----END PRIVATE KEY-----\n`;
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...push,
        OPENSTEER_APNS_PRIVATE_KEY: fabricated,
      }),
    ).toThrow();
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...push,
        OPENSTEER_APNS_PRIVATE_KEY: wrongCurvePrivateKey,
      }),
    ).toThrow();
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...push,
        OPENSTEER_APNS_PRIVATE_KEY: fcmPrivateKey,
      }),
    ).toThrow();
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...push,
        OPENSTEER_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
          client_email: "push@example-project.iam.gserviceaccount.com",
          private_key: fabricated,
          project_id: "example-project",
        }),
      }),
    ).toThrow();
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        ...push,
        OPENSTEER_FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({
          client_email: "push@example-project.iam.gserviceaccount.com",
          private_key: weakRsaPrivateKey,
          project_id: "example-project",
        }),
      }),
    ).toThrow();
    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_FCM_PROJECT_ID: "example-project",
      }).push,
    ).toEqual({
      fcm: {
        auth: "metadata",
        projectId: "example-project",
      },
    });
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_FCM_PROJECT_ID: "BAD_PROJECT",
      }),
    ).toThrow();
    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_FCM_PROJECT_ID: "example-project",
        OPENSTEER_FCM_SERVICE_ACCOUNT_JSON: push.OPENSTEER_FCM_SERVICE_ACCOUNT_JSON,
      }),
    ).toThrow(/not both/u);
  });

  it("requires an explicit bare secure portal origin", () => {
    for (const value of [
      undefined,
      "https://app.opensteer.com/path",
      "https://app.opensteer.com?x=1",
      "https://user@app.opensteer.com",
      "http://app.opensteer.com",
      "http://localhost:4143",
      validEnvironment.OPENSTEER_CONTROL_PLANE_PUBLIC_URL,
    ]) {
      expect(() =>
        loadControlPlaneConfig({ ...validEnvironment, OPENSTEER_PORTAL_ORIGIN: value }),
      ).toThrow();
    }
    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        NODE_ENV: "development",
        OPENSTEER_PORTAL_ORIGIN: "http://localhost:4143",
      }).portalOrigin.origin,
    ).toBe("http://localhost:4143");
  });

  it("validates optional PostHog telemetry forwarding configuration", () => {
    expect(loadControlPlaneConfig(validEnvironment).telemetryPosthog).toBeUndefined();

    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_TELEMETRY_POSTHOG_API_KEY: "phc_test_key",
      }).telemetryPosthog,
    ).toEqual({
      apiKey: "phc_test_key",
      host: new URL("https://us.i.posthog.com"),
    });

    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_TELEMETRY_POSTHOG_API_KEY: "phc_test_key",
        OPENSTEER_TELEMETRY_POSTHOG_HOST: "https://eu.i.posthog.com",
      }).telemetryPosthog,
    ).toEqual({
      apiKey: "phc_test_key",
      host: new URL("https://eu.i.posthog.com"),
    });

    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_TELEMETRY_POSTHOG_HOST: "https://eu.i.posthog.com",
      }),
    ).toThrow(/OPENSTEER_TELEMETRY_POSTHOG_API_KEY/);

    expect(() =>
      loadControlPlaneConfig({
        ...validEnvironment,
        NODE_ENV: "production",
        OPENSTEER_TELEMETRY_POSTHOG_API_KEY: "phc_test_key",
        OPENSTEER_TELEMETRY_POSTHOG_HOST: "http://127.0.0.1:8123",
      }),
    ).toThrow(/HTTPS in production/);
  });

  it("validates optional OPENSTEER_CONNECT_LEGACY_DOMAINS entries", () => {
    expect(loadControlPlaneConfig(validEnvironment).legacyManagedConnectDomains).toBeUndefined();
    const zone1 = "c".repeat(32);
    const zone2 = "e".repeat(32);
    expect(
      loadControlPlaneConfig({
        ...validEnvironment,
        OPENSTEER_CONNECT_LEGACY_DOMAINS: `connect.opensteerapp.com:${zone1}, legacy.opensteer.test:${zone2}`,
      }).legacyManagedConnectDomains,
    ).toEqual([
      { domain: "connect.opensteerapp.com", zoneId: zone1 },
      { domain: "legacy.opensteer.test", zoneId: zone2 },
    ]);
    for (const invalid of [
      "connect.opensteerapp.com",
      `connect.opensteerapp.com:not-a-zone-id`,
      `${validEnvironment.OPENSTEER_CONNECT_DOMAIN}:${zone1}`,
      `opensteer.com:${zone1}`,
      `sub.${validEnvironment.OPENSTEER_CONNECT_DOMAIN}:${zone1}`,
      `connect.opensteerapp.com:${zone1},connect.opensteerapp.com:${zone2}`,
      `opensteerapp.com:${zone1},connect.opensteerapp.com:${zone2}`,
    ]) {
      expect(
        () =>
          loadControlPlaneConfig({
            ...validEnvironment,
            OPENSTEER_CONNECT_LEGACY_DOMAINS: invalid,
          }),
        invalid,
      ).toThrow();
    }
  });
});
