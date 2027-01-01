import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAllDocuments } from "yaml";

const root = fileURLToPath(new URL("../../", import.meta.url));
const script = path.join(root, ".github/scripts/account-oauth-registry.ts");
const tsx = path.join(root, "node_modules/.bin/tsx");
const manifest = readFileSync(path.join(root, "deploy/account/account.yaml"), "utf8");
const template = JSON.parse(
  readFileSync(path.join(root, "deploy/account/oauth-providers.json"), "utf8"),
);
const project = "example-account-project";
const version = "12";

// Made-up values: the keys the Account init container requires, plus the managed provider registry.
const runtime = {
  OPENSTEER_ADOPTION_OPERATION_KEY: "fake-adoption-key-0001",
  OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY: "fake-link-key-0002",
  OPENSTEER_GOOGLE_CLIENT_ID: "fake-account-google-id-0003",
  OPENSTEER_GOOGLE_CLIENT_SECRET: "fake-account-google-secret-0004",
  OPENSTEER_HOSTED_OAUTH_STATE_KEY: "fake-state-key-0005",
  OPENSTEER_HOSTED_OAUTH_ENCRYPTION_KEY: "fake-encryption-key-0006",
  OPENSTEER_CONNECT_CLOUDFLARE_ACCOUNT_ID: "fake-cloudflare-account-0007",
  OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN: "fake-cloudflare-token-0008",
  OPENSTEER_CONNECT_CLOUDFLARE_ZONE_ID: "fake-cloudflare-zone-0009",
  OPENSTEER_CONNECT_CREDENTIAL_DERIVATION_SECRET: "fake-derivation-secret-0010",
  OPENSTEER_APNS_PRIVATE_KEY:
    "-----BEGIN PRIVATE KEY-----\nfake-apns-0011\n-----END PRIVATE KEY-----\n",
  OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY: 'fake-apple-key-0012 "quoted" ünïcode',
};
const registryKey = "OPENSTEER_HOSTED_OAUTH_PROVIDERS";
const registry = template.map((entry, index) => ({
  ...entry,
  clientId: `fake-${entry.provider}-id-${index}`,
  clientSecret: `fake-${entry.provider}-secret-${index}`,
  ...(entry.provider === "github"
    ? { installationUrl: "https://github.com/apps/test-app/installations/new" }
    : {}),
}));
const legacyEntry = (entry) => ({
  ...entry,
  oauth: {
    ...entry.oauth,
    identity: {
      source: "userinfo",
      userinfoUrl: "https://provider.example.test/userinfo",
      identityPath: "sub",
    },
  },
});
const legacyDocument = (entries) => ({
  ...runtime,
  [registryKey]: JSON.stringify(entries.map(legacyEntry)),
});

// A fake gcloud that serves one secret version and records what it was asked and given.
function fixture(document) {
  const dir = mkdtempSync(path.join(tmpdir(), "account-oauth-registry-"));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(dir, "secret.json"), JSON.stringify(document, null, 2));
  writeFileSync(
    path.join(bin, "gcloud"),
    `#!/usr/bin/env bash
set -eu
echo "$*" >> "$FAKE_DIR/calls"
case "$*" in
  "secrets versions access "*) cat "$FAKE_DIR/secret.json" ;;
  "secrets versions add "*)
    cat > "$FAKE_DIR/added"
    echo "projects/123456/secrets/opensteer-account-runtime/versions/$((${version} + 1))" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const file = (name) =>
    existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf8") : "";
  const runWithEnv = (extraEnv, ...args) => {
    const finalArgs = args.some(
      (arg) => arg.startsWith("--project=") || arg.startsWith("--manifest="),
    )
      ? args
      : [`--project=${project}`, `--version=${version}`, ...args];
    const result = spawnSync(tsx, [script, ...finalArgs], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, ...extraEnv, FAKE_DIR: dir, PATH: `${bin}:${process.env.PATH}` },
    });
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      calls: file("calls"),
      added: file("added"),
    };
  };
  const run = (...args) => runWithEnv({}, ...args);
  return { dir, run, runWithEnv, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function assertNoSecrets(result, document) {
  const values = Object.values(document).filter((value) => value.length > 1);
  // A plain value can leak even if the full registry string does not.
  values.push(...(document[registryKey]?.match(/fake-[a-z-]+-(?:id|secret)-[0-9]+/gu) ?? []));
  for (const value of values) {
    assert.ok(!result.stdout.includes(value), "stdout carries a secret value");
    assert.ok(!result.stderr.includes(value), "stderr carries a secret value");
  }
}

// The init container's own script, run against a document as the CSI driver would mount it.
function expandRuntimeSecrets(dir, added) {
  const deployment = parseAllDocuments(manifest)
    .map((document) => document.toJS())
    .find((document) => document?.kind === "Deployment");
  const init = deployment.spec.template.spec.initContainers.find(
    ({ name }) => name === "expand-runtime-secrets",
  );
  const raw = path.join(dir, "raw");
  const out = path.join(dir, "runtime");
  mkdirSync(raw);
  writeFileSync(path.join(raw, "account-runtime.json"), added);
  writeFileSync(path.join(raw, "account-auth"), "fake-auth");
  writeFileSync(path.join(raw, "account-app-review"), "fake-review");
  const source = init.args[0]
    .replaceAll("/var/run/opensteer-raw", raw)
    .replaceAll("/var/run/opensteer-runtime", out)
    .replaceAll("/var/run/opensteer-oauth", path.join(root, "deploy/account"));
  const result = spawnSync(init.command[0], [...init.command.slice(1), source], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return (key) => readFileSync(path.join(out, "secrets", key), "utf8");
}

test("rebuilds the registry from the template with the held credentials and preserves other settings", () => {
  const document = legacyDocument(registry);
  const f = fixture(document);
  try {
    const result = f.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      `Included: ${registry.map(({ provider }) => provider).join(", ")}\n` +
        "Skipped, no credentials: none\n" +
        `Added opensteer-account-runtime version ${Number(version) + 1}\n`,
    );
    assert.equal(
      result.calls,
      `secrets versions access ${version} --secret=opensteer-account-runtime --project=${project}\n` +
        `secrets versions add opensteer-account-runtime --project=${project} --data-file=- --format=value(name)\n`,
    );
    assertNoSecrets(result, document);

    const added = JSON.parse(result.added);
    const { [registryKey]: updated, ...rest } = added;
    assert.deepEqual(Object.entries(rest), Object.entries(runtime));
    assert.deepEqual(JSON.parse(updated), registry);

    const expanded = expandRuntimeSecrets(f.dir, result.added);
    assert.equal(expanded(registryKey), updated);
    assert.equal(
      expanded("OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY"),
      runtime.OPENSTEER_APPLE_SIGN_IN_PRIVATE_KEY,
    );
  } finally {
    f.cleanup();
  }
});

test("a dry run names the included and skipped providers and adds nothing", () => {
  const document = legacyDocument(registry.slice(0, 1));
  const f = fixture(document);
  try {
    const result = f.run("--dry-run");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      "Included: google\n" +
        `Skipped, no credentials: ${registry
          .slice(1)
          .map(({ provider }) => provider)
          .join(", ")}\n` +
        "Dry run: no version added\n",
    );
    assert.doesNotMatch(result.calls, /versions add/);
    assert.equal(result.added, "");
    assertNoSecrets(result, document);
  } finally {
    f.cleanup();
  }
});

test("the Account init expands only complete Google credential groups", () => {
  const pairs = Object.fromEntries(
    ["CALENDAR_MCP", "DRIVE_MCP", "APPS_MCP", "APPS_REST", "WORKSPACE_RESTRICTED"].flatMap(
      (group) => [
        [`OPENSTEER_GOOGLE_${group}_CLIENT_ID`, `fixture-${group}-id`],
        [`OPENSTEER_GOOGLE_${group}_CLIENT_SECRET`, `fixture-${group}-secret`],
      ],
    ),
  );
  const document = { ...runtime, [registryKey]: JSON.stringify(registry) };
  const expand = (fields) => {
    const dir = mkdtempSync(path.join(tmpdir(), "account-oauth-expansion-"));
    try {
      return JSON.parse(expandRuntimeSecrets(dir, JSON.stringify(fields))(registryKey));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const credentialFor = (entries, provider) =>
    entries.find((entry) => entry.provider === provider)?.clientId;
  const calendar = Object.fromEntries(
    Object.entries(pairs).filter(([key]) => key.includes("CALENDAR")),
  );
  const pinned = expand({ ...document, ...calendar });
  assert.deepEqual(
    pinned.map(({ provider }) => provider),
    [...registry.map(({ provider }) => provider), "google-calendar-mcp"],
  );

  const sharedMcp = Object.fromEntries(
    Object.entries(pairs).filter(([key]) => key.includes("APPS_MCP")),
  );
  const mcpOnly = expand({ ...document, ...sharedMcp });
  assert.equal(credentialFor(mcpOnly, "google-drive-mcp"), "fixture-APPS_MCP-id");
  assert.equal(credentialFor(mcpOnly, "google-gmail-mcp"), "fixture-APPS_MCP-id");
  assert.equal(credentialFor(mcpOnly, "google-bigquery-rest"), undefined);
  assert.equal(credentialFor(mcpOnly, "google-analytics-rest"), undefined);
  assert.equal(credentialFor(mcpOnly, "google-drive-restricted-read-mcp"), undefined);

  const enabled = expand({ ...document, ...pairs });
  assert.equal(enabled.length, registry.length + 16);
  assert.equal(credentialFor(enabled, "google-calendar-mcp"), "fixture-CALENDAR_MCP-id");
  assert.equal(credentialFor(enabled, "google-drive-mcp"), "fixture-DRIVE_MCP-id");
  assert.equal(credentialFor(enabled, "google-photos-picker"), "fixture-APPS_REST-id");
  const bigquery = enabled.find(({ provider }) => provider === "google-bigquery-rest");
  assert.equal(bigquery?.clientId, "fixture-APPS_REST-id");
  assert.deepEqual(bigquery.allowedScopes, ["https://www.googleapis.com/auth/bigquery.readonly"]);
  assert.equal(
    credentialFor(enabled, "google-drive-restricted-read-mcp"),
    "fixture-WORKSPACE_RESTRICTED-id",
  );
  assert.throws(
    () => expand({ ...document, OPENSTEER_GOOGLE_APPS_REST_CLIENT_ID: "fixture-id" }),
    /Set both OPENSTEER_GOOGLE_APPS_REST_CLIENT_ID and OPENSTEER_GOOGLE_APPS_REST_CLIENT_SECRET/,
  );
});

function mounted(fields) {
  const dir = mkdtempSync(path.join(tmpdir(), "account-browser-apps-"));
  try {
    const read = expandRuntimeSecrets(dir, JSON.stringify(fields));
    const secrets = path.join(dir, "runtime", "secrets");
    return Object.fromEntries(readdirSync(secrets).map((name) => [name, read(name)]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("mounts only the optional browser service files, preserving multiline values", () => {
  const document = { ...runtime, [registryKey]: JSON.stringify(registry) };
  const without = mounted(document);
  const settings = {
    OPENSTEER_PUBLIC_BROWSER_CONTROLLER_URL: "https://controller.example.test:8443",
    OPENSTEER_PUBLIC_BROWSER_CONTROLLER_CA: "first\nsecond\n",
    OPENSTEER_PUBLIC_BROWSER_CONTROLLER_CERT: "client\ncertificate\n",
    OPENSTEER_PUBLIC_BROWSER_CONTROLLER_KEY: "client\nkey\n",
    OPENSTEER_PUBLIC_BROWSER_DOMAIN: "pages.example.test",
    OPENSTEER_PUBLIC_BROWSER_DOOR: "door.example.test",
  };
  assert.deepEqual(mounted({ ...document, ...settings }), { ...without, ...settings });
  assert.deepEqual(
    mounted({
      ...document,
      OPENSTEER_PUBLIC_BROWSER_CONTROLLER_URL: "",
      OPENSTEER_PUBLIC_BROWSER_CONTROLLER_CERT: null,
      OPENSTEER_PUBLIC_BROWSER_CONTROLLER_CA: 42,
      OPENSTEER_PUBLIC_BROWSER_CONTROLLER_KEY: "   ",
      OPENSTEER_PUBLIC_BROWSER_CONTROLLER_KEY_FILE: "ignored",
      OPENSTEER_PUBLIC_BROWSER_UNKNOWN: "ignored",
    }),
    without,
  );
});

test("the Account init mounts the owner's native browser apps only where the secret has them", () => {
  const key = "OPENSTEER_ACCOUNT_BROWSER_APPS";
  const apps = JSON.stringify([{ clientId: "example-browser" }]);
  const document = { ...runtime, [registryKey]: JSON.stringify(registry) };
  const without = mounted(document);
  assert.equal(key in without, false);
  assert.deepEqual(mounted({ ...document, [key]: apps }), { ...without, [key]: apps });
  // Nothing else of the secret gets in by a name like it.
  assert.deepEqual(mounted({ ...document, [`${key}_FILE`]: "x", [`${key}_OLD`]: "x" }), without);
});

test("refuses a registry the service would reject, without adding or printing a value", () => {
  // A GitHub App without its installation URL fails the service's own registry schema.
  const { installationUrl: _installationUrl, ...github } = registry.find(
    ({ provider }) => provider === "github",
  );
  const document = legacyDocument([github]);
  const f = fixture(document);
  try {
    const result = f.run();
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(
      result.stderr,
      /The registry is invalid:\n {2}entry 1: Hosted OAuth GitHub requires its exact installation URL/,
    );
    assert.doesNotMatch(result.calls, /versions add/);
    assertNoSecrets(result, document);
  } finally {
    f.cleanup();
  }
});

test("refuses a missing, malformed, incomplete or unknown source registry", () => {
  const { clientSecret: _clientSecret, ...incomplete } = registry[0];
  for (const [document, message] of [
    [runtime, /missing OPENSTEER_HOSTED_OAUTH_PROVIDERS/],
    [{ ...runtime, [registryKey]: "broken JSON" }, /is not JSON/],
    [{ ...runtime, [registryKey]: "[]" }, /No provider in the template has credentials/],
    [legacyDocument([incomplete]), /is not a provider registry/],
    [
      legacyDocument([{ ...registry[0], provider: "elsewhere" }]),
      /The template has no entry for: elsewhere/,
    ],
  ]) {
    const f = fixture(document);
    try {
      const result = f.run();
      assert.equal(result.status, 1);
      assert.match(result.stderr, message);
      assert.doesNotMatch(result.calls, /versions add/);
      assertNoSecrets(result, document);
    } finally {
      f.cleanup();
    }
  }
});

test("explicit --manifest overrides environment defaults and refuses conflicting CLI flags", () => {
  const document = legacyDocument(registry.slice(0, 1));
  const f = fixture(document);
  try {
    const manifestFile = path.join(f.dir, "prod-account.yaml");
    writeFileSync(
      manifestFile,
      'resourceName: "projects/example-prod-project/secrets/opensteer-account-runtime/versions/42"\n',
    );
    const result = f.runWithEnv(
      {
        ACCOUNT_GCP_PROJECT: "example-staging-project",
        ACCOUNT_RUNTIME_SECRET_VERSION: "7",
      },
      `--manifest=${manifestFile}`,
      "--dry-run",
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.calls,
      /^secrets versions access 42 --secret=opensteer-account-runtime --project=example-prod-project$/m,
    );

    const conflict = f.run(
      `--manifest=${manifestFile}`,
      "--project=example-staging-project",
      "--version=7",
      "--dry-run",
    );
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /not both/);
  } finally {
    f.cleanup();
  }
});
