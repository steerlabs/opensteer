import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { loadControlPlaneConfig } from "../apps/control-plane/src/config.js";
import { expandSecretFiles } from "../deploy/container/opensteer-entrypoint.mjs";

const deploy = join(import.meta.dirname, "../deploy/account");
const read = (name: string) => readFileSync(join(deploy, name), "utf8");

// What the deploy workflow's variables may hold, by placeholder. A new one needs a value here, and
// one in the GitHub `account` environment before it merges.
const variables: Readonly<Record<string, string>> = {
  ACCOUNT_APNS_KEY_ID: "ABCDE12345",
  ACCOUNT_APNS_TEAM_ID: "TEAM123456",
  ACCOUNT_APPLE_SIGN_IN_KEY_ID: "ABCDE12345",
  ACCOUNT_APPLE_SIGN_IN_TEAM_ID: "TEAM123456",
  ACCOUNT_APP_REVIEW_EMAIL: "review@account.test.invalid",
  ACCOUNT_DATABASE_URL: "postgresql://account@127.0.0.1:5432/account",
  ACCOUNT_GCP_PROJECT: "example-account-project",
  OPENSTEER_ACCOUNT_COOKIE_STAGE: "prepare",
};

const applePrivateKey = generateKeyPairSync("ec", { namedCurve: "P-256" })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
// The runtime secret as it is without anything optional.
const runtimeSecret = {
  OPENSTEER_ADOPTION_OPERATION_KEY: Buffer.alloc(32, 1).toString("base64url"),
  OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY: Buffer.alloc(32, 2).toString("base64url"),
  OPENSTEER_GOOGLE_CLIENT_ID: "google-client",
  OPENSTEER_GOOGLE_CLIENT_SECRET: "google-secret",
  OPENSTEER_HOSTED_OAUTH_STATE_KEY: Buffer.alloc(32, 3).toString("base64url"),
  OPENSTEER_HOSTED_OAUTH_ENCRYPTION_KEY: "E".repeat(80),
  OPENSTEER_CONNECT_CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
  OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN: "cloudflare-api-token-secret",
  OPENSTEER_CONNECT_CLOUDFLARE_ZONE_ID: "b".repeat(32),
  OPENSTEER_CONNECT_CREDENTIAL_DERIVATION_SECRET: "d".repeat(32),
  OPENSTEER_APNS_PRIVATE_KEY: applePrivateKey,
  OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY: applePrivateKey,
};

interface PodSpec {
  readonly initContainers: readonly {
    readonly name: string;
    readonly command: readonly string[];
    readonly args: readonly string[];
  }[];
  readonly containers: readonly {
    readonly name: string;
    readonly env: readonly { readonly name: string; readonly value: string }[];
  }[];
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

/** The environment the Account starts with: from deploy/account, through its image's start script. */
async function deployedEnvironment(
  secret: Readonly<Record<string, string>>,
): Promise<NodeJS.ProcessEnv> {
  const directory = mkdtempSync(join(tmpdir(), "account-deploy-settings-"));
  directories.push(directory);
  const inside = (text: string) =>
    text
      .replaceAll("/var/run/opensteer-raw", join(directory, "raw"))
      .replaceAll("/var/run/opensteer-runtime", join(directory, "runtime"))
      .replaceAll("/var/run/opensteer-oauth", deploy);
  const pod = parseAllDocuments(read("account.yaml"))
    .map((document) => document.toJS() as { kind: string; spec: { template: { spec: PodSpec } } })
    .find((document) => document.kind === "Deployment")!.spec.template.spec;
  const expand = pod.initContainers.find(({ name }) => name === "expand-runtime-secrets")!;
  mkdirSync(join(directory, "raw"));
  writeFileSync(join(directory, "raw/account-runtime.json"), JSON.stringify(secret));
  writeFileSync(join(directory, "raw/account-auth"), "a".repeat(32));
  writeFileSync(join(directory, "raw/account-app-review"), "r".repeat(24));
  const [node, ...options] = expand.command;
  const expanded = spawnSync(node!, [...options, inside(expand.args[0]!)], { encoding: "utf8" });
  expect(expanded.status).toBe(0);
  expect(expanded.stderr).toBe("");
  const settings = read("account.env")
    .split("\n")
    .filter((line) => line && !line.startsWith("#"))
    .map((line): [string, string] => {
      const at = line.indexOf("=");
      const value = line.slice(at + 1).replaceAll(/@([A-Z][A-Z0-9_]*)@/gu, (_, name: string) => {
        if (!variables[name]) throw new Error(`No value for @${name}@`);
        return variables[name];
      });
      return [line.slice(0, at), value];
    });
  const account = pod.containers.find(({ name }) => name === "account")!;
  const environment = {
    ...Object.fromEntries(settings),
    ...Object.fromEntries(account.env.map(({ name, value }) => [name, inside(value)])),
  };
  await expandSecretFiles(environment);
  return environment;
}

// The rollout is the first to start a new Account with the settings it is deployed with. One that
// cannot start there keeps every later release back.
it("starts with nothing but the settings deploy/account gives it", async () => {
  const config = loadControlPlaneConfig(await deployedEnvironment(runtimeSecret));
  expect(config).toMatchObject({
    environment: "production",
    // The portal's "Get the Mac app" and "Get the iPhone app" lead nowhere without these.
    desktopDownloadUrl: "https://opensteer.com/download",
    iosAppUrl: expect.stringContaining("https://apps.apple.com/"),
    appReview: { email: variables.ACCOUNT_APP_REVIEW_EMAIL },
    push: { apns: { topic: "com.opensteer.opensteer" }, fcm: { auth: "metadata" } },
  });
  expect(config.appleSignIn).toBeDefined();
});
