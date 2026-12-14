import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parseHostedAppsConfig } from "../apps/hosted-apps/src/config.js";
import { validateCloudComputerAppsDomain } from "../packages/control-plane-protocol/src/app-host-domain.js";

/**
 * The Account and the hosted-apps service deploy from different places (GKE and Fly.io), but they
 * must agree on where apps live and who issues tokens. Those values are not secrets, so both read
 * them from this repository, and this test keeps the two sides equal.
 */

const root = new URL("../", import.meta.url);

function accountEnv(): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(new URL("deploy/account/account.env", root), "utf8").split(
    "\n",
  )) {
    const match = /^(?:# )?([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line);
    if (match) values[match[1]!] = match[2]!;
  }
  return values;
}

/** The `[env]` table of a Fly config, whose lines are all `NAME = "value"`. */
function flyEnv(name: "edge" | "publisher"): Record<string, string> {
  const text = readFileSync(new URL(`deploy/hosted-apps/${name}.toml`, root), "utf8");
  const table = /^\[env\]\n((?:[^[\n].*\n?)*)/mu.exec(text)?.[1];
  if (!table) throw new Error(`${name}.toml has no [env] table`);
  const values: Record<string, string> = {};
  for (const line of table.split("\n").map((entry) => entry.trim())) {
    if (!line) continue;
    const match = /^(?:# )?([A-Z][A-Z0-9_]*) = "([^"\\]*)"$/u.exec(line);
    if (!match) throw new Error(`${name}.toml [env] has a line this test cannot read: ${line}`);
    values[match[1]!] = match[2]!;
  }
  return values;
}

it("serves apps where the Account says they are, and trusts only the Account that issues", () => {
  const account = accountEnv();
  const publisher = flyEnv("publisher");
  const edge = flyEnv("edge");

  expect(publisher.HOSTED_APPS_DOMAIN).toBe(account.OPENSTEER_HOSTED_APPS_DOMAIN);
  expect(edge.HOSTED_APPS_DOMAIN).toBe(account.OPENSTEER_HOSTED_APPS_DOMAIN);
  expect(new URL(account.OPENSTEER_HOSTED_APPS_PUBLISH_URL!).origin).toBe(
    `https://${publisher.HOSTED_APPS_PUBLISH_HOST}`,
  );
  expect(publisher.HOSTED_APPS_ACCOUNT_ISSUER).toBe(
    new URL(account.OPENSTEER_CONTROL_PLANE_PUBLIC_URL!).origin,
  );
  // The Account checks the domain the same way when it starts.
  expect(() =>
    validateCloudComputerAppsDomain({
      appsDomain: account.OPENSTEER_HOSTED_APPS_DOMAIN!,
      otherDomains: [
        new URL(account.OPENSTEER_CONTROL_PLANE_PUBLIC_URL!).hostname,
        new URL(account.OPENSTEER_PORTAL_ORIGIN!).hostname,
        account.OPENSTEER_CONNECT_DOMAIN!,
      ],
      trial: true, // Exercise the optional example even before private suffix registration.
      envName: "OPENSTEER_HOSTED_APPS_DOMAIN",
      trialEnvName: "OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL",
    }),
  ).not.toThrow();
});

it.each([undefined, "0", "1", "yes"])(
  "checks the domain offline with Account trial flag %s",
  (trial) => {
    const result = spawnSync("bash", [".github/scripts/deploy-hosted-apps.sh", "--preflight"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL: trial },
    });
    const { isTrial } = validateCloudComputerAppsDomain({
      appsDomain: flyEnv("edge").HOSTED_APPS_DOMAIN!,
      otherDomains: [new URL(flyEnv("publisher").HOSTED_APPS_ACCOUNT_ISSUER!).hostname],
      trial: true,
      envName: "HOSTED_APPS_DOMAIN",
      trialEnvName: "OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL",
    });
    if (trial === "yes") {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("must be 0 or 1");
    } else if (isTrial && trial !== "1") {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Public Suffix List");
    } else {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr.includes("share a browser site")).toBe(isTrial);
    }
  },
);

it("starts each role from its Fly config and the secrets its deploy guide names", () => {
  // Fly secrets: present in production, placeholders here.
  const secrets = {
    HOSTED_APPS_DATABASE_URL: "postgresql://hosted-apps.flycast/hosted_apps",
    HOSTED_APPS_EDGE_SECRET_KEY: "e".repeat(43),
    HOSTED_APPS_R2_ENDPOINT: "https://account.r2.cloudflarestorage.com",
    HOSTED_APPS_R2_STATIC_BUCKET: "opensteer-apps-static",
    HOSTED_APPS_R2_ACCESS_KEY_ID: "access-key",
    HOSTED_APPS_R2_SECRET_ACCESS_KEY: "secret-key",
  };
  const publisherSecrets = {
    ...secrets,
    HOSTED_APPS_ENV_SECRET_KEY: "v".repeat(43),
    HOSTED_APPS_R2_ARCHIVE_BUCKET: "opensteer-apps-archives",
    HOSTED_APPS_FLY_API_TOKEN: "fly-token",
    HOSTED_APPS_FLY_ORG: "opensteer-apps",
  };
  expect(parseHostedAppsConfig({ ...flyEnv("edge"), ...secrets }).HOSTED_APPS_ROLE).toBe("edge");
  expect(
    parseHostedAppsConfig({ ...flyEnv("publisher"), ...publisherSecrets }).HOSTED_APPS_ROLE,
  ).toBe("publisher");
});
