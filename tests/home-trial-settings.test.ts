import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { parseHostConfig } from "../packages/config/src/index.js";
import { createId } from "../packages/core/src/index.js";

const read = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");

/** What the trial before a Cloud Home release writes into its Home's `config.env`. */
function trialSettings(): Record<string, string> {
  const written = /<<'CONFIG'\n(.*?)\nCONFIG\n/su.exec(read(".github/scripts/home-guard.sh"));
  const lines = [...(written?.[1] ?? "").matchAll(/^(\w+)='(.*)'$/gmu)];
  return Object.fromEntries(lines.map(([, name, value]) => [name!, value!]));
}

/** What a Home makes itself and hands its Host as files. */
const secrets: Record<string, string> = {
  OPENSTEER_AUTH_SECRET_FILE: "a".repeat(43),
  OPENSTEER_DATABASE_URL_FILE: "postgres://postgres/opensteer",
  OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN_DIGEST_FILE: "b".repeat(64),
  OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET_FILE: `ocs_${"s".repeat(43)}`,
};

/** The Host's configuration as Compose fills it in for a Cloud Computer with these settings. */
function hostConfig(settings: Record<string, string>) {
  const known: Record<string, string> = {
    OPENSTEER_HOME_HOSTNAME: "trial.invalid",
    // `home_limits` in common.sh works these out from the machine.
    OPENSTEER_HOME_HEAP_HOST: "1024",
    OPENSTEER_HOME_HEAP_PLUGIN_ENGINE: "512",
    ...settings,
  };
  const environment: Record<string, string> = {};
  for (const file of ["compose.yaml", "compose.managed.yaml", "compose.personal-linux.yaml"]) {
    const { services } = parse(read(`deploy/home/${file}`), { merge: true }) as {
      services: { host: { environment: Record<string, string> } };
    };
    for (const [name, value] of Object.entries(services.host.environment))
      environment[name] = value.replace(
        /\$\{(\w+):([-?])([^}]*)\}/gu,
        (_all, variable: string, kind: string, otherwise: string) => {
          if (known[variable]) return known[variable];
          if (kind === "?") throw new Error(`${variable}: ${otherwise}`);
          return otherwise;
        },
      );
  }
  const directory = mkdtempSync(join(tmpdir(), "opensteer-home-trial-"));
  try {
    for (const name of Object.keys(environment).filter((name) => name.endsWith("_FILE"))) {
      delete environment[name];
      if (!secrets[name]) continue;
      environment[name] = join(directory, name);
      writeFileSync(environment[name], secrets[name], { mode: 0o600 });
    }
    return parseHostConfig({
      ...environment,
      OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
      // The Host's image names these itself (deploy/container/Containerfile).
      OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: "/usr/local/share/opensteer/web",
      OPENSTEER_WEB_DISTRIBUTION_MANIFEST: "/usr/local/share/opensteer/web/opensteer-web.json",
      OPENSTEER_HOST_RELEASE_VERSION: "1.2.3",
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("gives the Home of a release's trial every setting a Cloud Computer's Host needs", () => {
  const settings = trialSettings();
  expect(hostConfig(settings)).toMatchObject({
    managedHome: { cloudComputerId: settings.OPENSTEER_HOME_MANAGED_ID, personalLinux: true },
  });
  // The trial names nothing it could do without, so a setting that is missing shows here.
  for (const name of Object.keys(settings)) {
    const { [name]: _without, ...others } = settings;
    expect(() => hostConfig(others), name).toThrow();
  }
});
