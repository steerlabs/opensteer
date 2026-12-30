import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { registerCloudComputerRoutes } from "../apps/control-plane/src/cloud-computers/routes.ts";
import { ControlPlaneError } from "../apps/control-plane/src/server/errors.ts";
import {
  CloudComputerBootCompleteRequestSchema,
  CloudComputerBootRequestSchema,
  CloudComputerBootReleaseSchema,
  CloudComputerBootResponseSchema,
  CloudComputerSnapshotBootSchema,
} from "../packages/control-plane-protocol/src/cloud-computers.ts";

const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const Fastify = createRequire(resolve(root, "apps/control-plane/package.json"))("fastify");
const id = "cc_9f04810f-1a2b-48d6-8e66-9698269adee3";
const hostname = "home.example.test";
const bootstrapToken = "a".repeat(43);
const identity = {
  deploymentId: "dep_9f04810f-1a2b-48d6-8e66-9698269adee3",
  hostKeyFingerprint: `sha256:${"d".repeat(43)}`,
};

function write(path, data, mode = 0o600) {
  writeFileSync(path, data, { mode });
}

await test("managed exchange uses the real Account routes, validates HTTPS, and replays completion", async (t) => {
  const temp = mkdtempSync(resolve(tmpdir(), "home-boot-contract-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cert = resolve(temp, "cert.pem");
  const key = resolve(temp, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost",
    ],
    { stdio: "ignore" },
  );
  const app = Fastify({ https: { key: readFileSync(key), cert: readFileSync(cert) } });
  t.after(() => app.close());
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof ControlPlaneError)) throw error;
    return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
  });
  let payload;
  let rawResponse;
  let completed;
  const oidc = { clientId: `occ_${id.slice(3)}`, clientSecret: `ocs_${"a".repeat(43)}` };
  let exchanges = 0;
  let acknowledgements = 0;
  registerCloudComputerRoutes(app, {
    store: {
      async boot(computerId, input) {
        assert.equal(computerId, id);
        assert.deepEqual(CloudComputerBootRequestSchema.parse(input), { hostname, bootstrapToken });
        if (completed) throw new ControlPlaneError("unauthorized", "Expired bootstrap token");
        exchanges++;
        return payload;
      },
      async bootComplete(computerId, input) {
        assert.equal(computerId, id);
        assert.deepEqual(CloudComputerBootCompleteRequestSchema.parse(input), {
          hostname,
          bootstrapToken,
          identity,
        });
        if (completed) assert.deepEqual(completed, input.identity);
        completed = input.identity;
        acknowledgements++;
        if (acknowledgements === 1)
          throw new ControlPlaneError("unavailable", "Lost acknowledgement");
      },
    },
    authenticator: {},
    verifyProvisioner: async () => {
      throw new Error("Unexpected provisioner request");
    },
    stripeWebhookSecret: "fixture",
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const transport = Fastify({ https: { key: readFileSync(key), cert: readFileSync(cert) } });
  t.after(() => transport.close());
  transport.all("/*", async (request, reply) => {
    if (rawResponse !== undefined) return rawResponse;
    const response = await app.inject({
      method: request.method,
      url: request.url,
      headers: request.headers,
      payload: request.body,
    });
    return reply.code(response.statusCode).type("application/json").send(response.body);
  });
  await transport.listen({ host: "127.0.0.1", port: 0 });
  const accountOrigin = `https://localhost:${transport.server.address().port}`;
  const version = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
  const images = Object.fromEntries(
    ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
      (name) => [name, `registry.example.test/home-${name}@sha256:${"b".repeat(64)}`],
    ),
  );
  payload = CloudComputerBootResponseSchema.parse({
    hostname,
    accountOrigin,
    setupCodeDigest: "a".repeat(64),
    release: { version, images },
    managedHome: {
      cloudComputerId: id,
      generation: 2,
      oidc,
    },
    backup: {
      endpoint: "https://storage.example.test",
      bucket: "homes",
      prefix: id,
      repository: `s3:https://storage.example.test/homes/${id}`,
      accessKeyId: "home-key",
      secretAccessKey: "fixture-storage",
      password: "fixture-backup",
    },
  });
  const spec = resolve(temp, "boot.json");
  const tokenPath = resolve(temp, "token");
  const output = resolve(temp, "output.json");
  write(
    spec,
    JSON.stringify({
      cloudComputerId: id,
      hostname,
      accountOrigin,
      installerUrl: "https://release.example.test/install.sh",
      installerSha256: "c".repeat(64),
    }),
  );
  write(tokenPath, `${bootstrapToken}\n`);
  // Emulate Linux's root-owned file metadata for this unprivileged test.
  write(
    resolve(temp, "stat"),
    `#!/bin/bash
[[ "$1" == -c && "$2" == '%u:%a' && -f "$3" ]] || exit 1
case $(uname -s) in
  Darwin) mode=$(/usr/bin/stat -f %Lp "$3") ;;
  Linux) mode=$(/usr/bin/stat -c %a "$3") ;;
  *) exit 1 ;;
esac
printf '0:%s\\n' "$mode"
`,
    0o700,
  );
  const env = { ...process.env, PATH: `${temp}:${process.env.PATH}`, CURL_CA_BUNDLE: cert };
  const run = (action, destination, overrides = {}) =>
    exec(
      "bash",
      [resolve(root, "deploy/home/managed-boot.sh"), action, spec, tokenPath, destination],
      { env: { ...env, ...overrides }, timeout: 35_000 },
    );
  await assert.rejects(
    run("boot", output, { CURL_CA_BUNDLE: resolve(temp, "missing-ca") }),
    /Account boot request failed/u,
  );
  assert.equal(exchanges, 0);
  await run("boot", output);
  assert.deepEqual(JSON.parse(readFileSync(output)), payload);
  payload = CloudComputerBootResponseSchema.parse({
    ...payload,
    portalOrigin: "https://portal.example.test",
  });
  await run("boot", output);
  assert.deepEqual(JSON.parse(readFileSync(output)), payload);
  assert.equal(exchanges, 2);
  const accepted = payload;
  const parseLocal = (source, ...args) =>
    exec("bash", ["-c", `source deploy/home/common.sh; ${source}`, "proof", ...args], {
      cwd: root,
    });
  // Current Homes boot without an object-storage account. A saved boot answer must never mix
  // storage modes.
  const { backup, ...base } = accepted;
  const snapshot = CloudComputerSnapshotBootSchema.parse({
    ...base,
    storage: "disk-snapshots",
  });
  payload = snapshot;
  await run("boot", output);
  assert.deepEqual(JSON.parse(readFileSync(output)), snapshot);
  await parseLocal('usable_boot_answer "$1"', output);
  for (const bad of [
    { ...snapshot, backup },
    { ...snapshot, egress: {} },
    { ...snapshot, storage: "unknown" },
  ]) {
    assert.equal(CloudComputerSnapshotBootSchema.safeParse(bad).success, false);
    rawResponse = bad;
    await assert.rejects(run("boot", output), /invalid Home boot configuration/u);
    assert.deepEqual(JSON.parse(readFileSync(output)), snapshot);
  }
  // A browser of its own comes only with agents on a computer of their own, and as a plain yes.
  const homes = (managedHome) => ({
    ...snapshot,
    managedHome: { ...snapshot.managedHome, ...managedHome },
  });
  rawResponse = undefined;
  payload = CloudComputerSnapshotBootSchema.parse(homes({ personalLinux: true, ownBrowser: true }));
  await run("boot", output);
  assert.deepEqual(JSON.parse(readFileSync(output)), payload);
  await parseLocal('usable_boot_answer "$1"', output);
  for (const bad of [{ ownBrowser: true }, { personalLinux: true, ownBrowser: "true" }]) {
    rawResponse = homes(bad);
    await assert.rejects(run("boot", output), /invalid Home boot configuration/u);
  }
  payload = snapshot;
  rawResponse = undefined;
  await run("boot", output);
  // No Home restores itself from an object-storage snapshot at boot: that needs its Account's fence.
  for (const answer of [snapshot, accepted]) {
    rawResponse = { ...answer, restoreSnapshot: "f".repeat(64) };
    await assert.rejects(run("boot", output), /invalid Home boot configuration/u);
    const savedAnswer = resolve(temp, "saved-answer.json");
    write(savedAnswer, JSON.stringify(rawResponse));
    await assert.rejects(parseLocal('usable_boot_answer "$1"', savedAnswer));
  }
  rawResponse = undefined;
  payload = accepted;
  await run("boot", output);
  await parseLocal('usable_boot_answer "$1"', output);
  // The install writes the account's portal into config.env from the boot answer it accepted.
  assert.equal(
    (await parseLocal('account_portal "$1"', output)).stdout,
    "https://portal.example.test\n",
  );
  for (const portalOrigin of [
    "http://portal.example.test",
    "https://portal.example.test/home",
    "https://portal.example.test\n",
  ]) {
    // The Account's schema never sends these (it trims the last to the bare origin); the Home
    // refuses each one as it arrives.
    const parsed = CloudComputerBootResponseSchema.safeParse({ ...accepted, portalOrigin });
    assert.ok(!parsed.success || parsed.data.portalOrigin === "https://portal.example.test");
    rawResponse = { ...accepted, portalOrigin };
    await assert.rejects(run("boot", output), /invalid Home boot configuration/u);
    assert.deepEqual(JSON.parse(readFileSync(output)), accepted);
  }
  rawResponse = undefined;
  const releasePath = resolve(temp, "release.json");
  const imagesEnv = resolve(temp, "images.env");
  for (const release of [
    { ...accepted.release, version: "canary" },
    { ...accepted.release, images: { ...images, host: "registry.example.test/host:latest" } },
    { ...accepted.release, images: { ...images, host: `${images.host}\n` } },
  ]) {
    assert.equal(CloudComputerBootReleaseSchema.safeParse(release).success, false);
    rawResponse = { ...accepted, release };
    write(releasePath, JSON.stringify(release));
    await assert.rejects(run("boot", output), /invalid Home boot configuration/u);
    await assert.rejects(parseLocal('release_to_env "$1" "$2" true', releasePath, imagesEnv));
    assert.deepEqual(JSON.parse(readFileSync(output)), accepted);
  }
  rawResponse = undefined;
  const identityArgument = JSON.stringify(identity);
  await assert.rejects(run("boot-complete", identityArgument), { code: 1 });
  await run("boot-complete", identityArgument);
  assert.equal(acknowledgements, 2);
  await assert.rejects(run("boot", output), (error) => {
    assert.equal(error.code, 78);
    assert.match(error.stderr, /invalid, spent, or expired/u);
    assert.doesNotMatch(error.stderr, new RegExp(bootstrapToken, "u"));
    return true;
  });
  const alias = await app.inject({ method: "POST", url: `/v1/cloud-computers/${id}/bootstrap` });
  assert.equal(alias.statusCode, 404);
  const secrets = resolve(temp, "secrets");
  mkdirSync(secrets, { mode: 0o700 });

  write(
    resolve(temp, "config.env"),
    `OPENSTEER_HOME_ACCOUNT_ORIGIN='${accountOrigin}'
OPENSTEER_HOME_MANAGED_ID='${id}'
OPENSTEER_HOME_OIDC_CLIENT_ID='${oidc.clientId}'
`,
  );
  const snapshotId = "f".repeat(64);
  const runBackup = (action) =>
    exec(
      "bash",
      [
        "-c",
        `source deploy/home/common.sh
source deploy/home/backup.sh
staging="$home_dir/staged-backup"
identity_secrets="$home_dir/secrets"
mkdir -p "$staging"
touch "$identity_secrets/auth_secret" "$identity_secrets/environment_id"
compose() { :; }
postgres_tool() { printf 'database'; }
volume_mounts() { :; }
restic_container() {
  if [[ $1 == create ]]; then echo "${"c".repeat(64)}"; fi
}
docker() {
  if [[ $1 == wait ]]; then echo 0; fi
  if [[ $1 == start ]]; then echo '{"message_type":"summary","snapshot_id":"${snapshotId}"}'; fi
}
start_pod() { :; }
action=$1
hostname=home.example.test
backup_home`,
        "proof",
        action,
      ],
      { cwd: root, env: { ...env, OPENSTEER_HOME_DIR: temp } },
    );
  const result = await runBackup("scheduled-backup");
  assert.match(result.stdout, new RegExp(`snapshot ${snapshotId} saved`, "u"));
  // A self-hosted backup does not depend on a managed Account route.
  assert.doesNotMatch(result.stdout + result.stderr, /ocs_/u);
  await runBackup("backup");
  write(releasePath, JSON.stringify(payload.release));
  execFileSync(
    "bash",
    [
      "-c",
      'source deploy/home/common.sh; release_to_env "$1" "$2" true',
      "test",
      releasePath,
      imagesEnv,
    ],
    { cwd: root },
  );
  assert.match(
    readFileSync(imagesEnv, "utf8"),
    /OPENSTEER_HOME_HOST_IMAGE=registry\.example\.test\/home-host@sha256:/u,
  );
});
