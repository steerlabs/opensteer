import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "./config.js";

const provisionerKey = generateKeyPairSync("ed25519")
  .privateKey.export({ format: "der", type: "pkcs8" })
  .toString("base64");

const google = {
  OPENSTEER_ACCOUNT_URL: "https://account.test",
  OPENSTEER_HOME_CLOUDFLARE_TOKEN: "cloudflare_token_for_tests",
  OPENSTEER_HOME_CLOUDFLARE_ZONE_ID: "0".repeat(32),
  OPENSTEER_HOME_CLOUD_COMPUTER_DOMAIN: "computers.example.test",
  OPENSTEER_HOME_GCP_PROJECT: "test-project",
  OPENSTEER_HOME_GCP_ZONE: "us-central1-a",
  OPENSTEER_HOME_GCP_NETWORK: "home-net",
  OPENSTEER_HOME_GCP_SUBNET: "home-subnet",
  OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE: "home-snapshots",
};
const pool = {
  OPENSTEER_POOL_PROVISIONER_KEY: provisionerKey,
  OPENSTEER_POOL_HOME_CIDR: "10.40.0.0/20",
  OPENSTEER_POOL_PROVISIONER_CIDR: "10.50.0.0/24",
};

it("refuses to start without the browser pool, since every Cloud Computer's browser runs there", () => {
  expect(() => loadConfig(google)).toThrow(
    "Cloud Computers need the browser pool: set OPENSTEER_POOL_PROVISIONER_KEY",
  );
  // The key alone is not the pool: its two address ranges are required with it.
  expect(() => loadConfig({ ...google, OPENSTEER_POOL_PROVISIONER_KEY: provisionerKey })).toThrow(
    "OPENSTEER_POOL_HOME_CIDR",
  );
  // The Homes' subnet is the one network each Home's firewall opens: never a public or wider one.
  for (const cidr of ["0.0.0.0/0", "8.8.8.0/24", "10.128.0.1/20"])
    expect(() => loadConfig({ ...google, ...pool, OPENSTEER_POOL_HOME_CIDR: cidr })).toThrow(
      "OPENSTEER_POOL_HOME_CIDR",
    );
  expect(loadConfig({ ...google, ...pool }).pool).toMatchObject({
    homeCidr: "10.40.0.0/20",
    provisionerCidr: "10.50.0.0/24",
  });
});

it("gives a Cloud Computer a 4 GB e2-medium by default, its browser being in the pool", () => {
  expect(loadConfig({ ...google, ...pool })).toMatchObject({
    region: "us-central1-a",
    serverType: "e2-medium",
    diskType: "pd-balanced",
    diskSizeGb: 30,
  });
  expect(
    loadConfig({ ...google, ...pool, OPENSTEER_HOME_GCP_MACHINE_TYPE: "e2-standard-8" }).serverType,
  ).toBe("e2-standard-8");
  const { OPENSTEER_HOME_CLOUD_COMPUTER_DOMAIN: _required, ...withoutDomain } = google;
  expect(() => loadConfig({ ...withoutDomain, ...pool })).toThrow(
    "OPENSTEER_HOME_CLOUD_COMPUTER_DOMAIN",
  );
  // A Home's disk is its only copy: no Home is created without its snapshot schedule.
  expect(loadConfig({ ...google, ...pool }).snapshotSchedule).toBe("home-snapshots");
  const { OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE: _schedule, ...withoutSchedule } = google;
  expect(() => loadConfig({ ...withoutSchedule, ...pool })).toThrow(
    "OPENSTEER_HOME_GCP_SNAPSHOT_SCHEDULE",
  );
});

it("enforces PSL site isolation and private-suffix/trial rules on optional apps domain and retiring sweep zone", () => {
  expect(loadConfig({ ...google, ...pool }).appsZone).toBeUndefined();
  expect(loadConfig({ ...google, ...pool }).retiringAppsZone).toBeUndefined();

  // M1: non-public-suffix apps domain is refused without OPENSTEER_HOME_APPS_DOMAIN_TRIAL=1.
  expect(() =>
    loadConfig({
      ...google,
      ...pool,
      OPENSTEER_HOME_APPS_DOMAIN: "apps.example-usercontent.com",
    }),
  ).toThrow(/OPENSTEER_HOME_APPS_DOMAIN_TRIAL/u);

  // M1: same registrable site as Home domain or Account origin is refused even with TRIAL=1.
  for (const sameSite of [
    "apps.example.test", // same site (example.test) as computers.example.test
    "computers.example.test",
    "sub.account.test", // same site (account.test) as https://account.test
    "co.uk", // ICANN public suffix is always refused
    "apps.test", // reserved TLD refused even under trial
    "apps.example", // reserved TLD refused even under trial
    "apps.example.net", // RFC 2606 reserved example domain refused even under trial
  ]) {
    expect(
      () =>
        loadConfig({
          ...google,
          ...pool,
          OPENSTEER_HOME_APPS_DOMAIN: sameSite,
          OPENSTEER_HOME_APPS_DOMAIN_TRIAL: "1",
        }),
      sameSite,
    ).toThrow();
  }

  // M1: a private public suffix (in the PSL private section) works without the trial flag.
  const privateSuffix = loadConfig({
    ...google,
    ...pool,
    OPENSTEER_HOME_APPS_DOMAIN: "pages.dev",
  });
  expect(privateSuffix.appsZone).toEqual({
    domain: "pages.dev",
    zoneId: google.OPENSTEER_HOME_CLOUDFLARE_ZONE_ID,
  });
  expect(privateSuffix.appsDomainTrial).toBe(false);

  // M1: trial opt-in accepts a disjoint non-public-suffix apps domain and marks appsDomainTrial=true.
  const separateZoneId = "1".repeat(32);
  const retiringZoneId = "2".repeat(32);
  const cutover = loadConfig({
    ...google,
    ...pool,
    OPENSTEER_HOME_APPS_DOMAIN: "apps.example-usercontent.com",
    OPENSTEER_HOME_APPS_DOMAIN_TRIAL: "1",
    OPENSTEER_HOME_APPS_CLOUDFLARE_ZONE_ID: separateZoneId,
    OPENSTEER_HOME_RETIRING_APPS_DOMAIN: "old-apps.example.net",
    OPENSTEER_HOME_RETIRING_APPS_CLOUDFLARE_ZONE_ID: retiringZoneId,
  });
  expect(cutover.appsZone).toEqual({
    domain: "apps.example-usercontent.com",
    zoneId: separateZoneId,
  });
  expect(cutover.appsDomainTrial).toBe(true);
  expect(cutover.retiringAppsZone).toEqual({
    domain: "old-apps.example.net",
    zoneId: retiringZoneId,
  });

  // Retiring domain cannot equal the active apps domain.
  expect(() =>
    loadConfig({
      ...google,
      ...pool,
      OPENSTEER_HOME_APPS_DOMAIN: "pages.dev",
      OPENSTEER_HOME_RETIRING_APPS_DOMAIN: "pages.dev",
    }),
  ).toThrow("OPENSTEER_HOME_RETIRING_APPS_DOMAIN");

  // Zone ID without its domain is rejected.
  expect(() =>
    loadConfig({ ...google, ...pool, OPENSTEER_HOME_APPS_CLOUDFLARE_ZONE_ID: separateZoneId }),
  ).toThrow("OPENSTEER_HOME_APPS_DOMAIN");
  expect(() =>
    loadConfig({
      ...google,
      ...pool,
      OPENSTEER_HOME_RETIRING_APPS_CLOUDFLARE_ZONE_ID: retiringZoneId,
    }),
  ).toThrow("OPENSTEER_HOME_RETIRING_APPS_DOMAIN");
});

it("loads optional heartbeat URL from env or _FILE and validates HTTPS", () => {
  expect(loadConfig({ ...google, ...pool }).heartbeatUrl).toBeUndefined();
  expect(
    loadConfig({ ...google, ...pool, OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL: "  " }).heartbeatUrl,
  ).toBeUndefined();

  const url = "https://hc.example.test/ping/provisioner-check";
  expect(
    loadConfig({
      ...google,
      ...pool,
      OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL: url,
    }).heartbeatUrl?.href,
  ).toBe(url);

  const dir = mkdtempSync(join(tmpdir(), "home-provisioner-config-"));
  try {
    const file = join(dir, "heartbeat-url");
    writeFileSync(file, `${url}\n`);
    expect(
      loadConfig({
        ...google,
        ...pool,
        OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL_FILE: file,
      }).heartbeatUrl?.href,
    ).toBe(url);

    expect(() =>
      loadConfig({
        ...google,
        ...pool,
        OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL: url,
        OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL_FILE: file,
      }),
    ).toThrow("Configure exactly one of OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  for (const invalid of ["http://hc.example.test/ping", "https://user:pass@hc.example.test/ping"]) {
    expect(() =>
      loadConfig({
        ...google,
        ...pool,
        OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL: invalid,
      }),
    ).toThrow("Invalid OPENSTEER_HOME_PROVISIONER_HEARTBEAT_URL");
  }
});
