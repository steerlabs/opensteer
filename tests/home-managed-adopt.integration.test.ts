import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { sql, type Kysely } from "kysely";
import { afterEach, expect, it } from "vitest";
import type { HostConfig } from "../packages/config/src/index.js";
import { createId, type EnvironmentId } from "../packages/core/src/index.js";
import {
  CloudComputerTransferClaimResponseSchema,
  type TransferClaim,
} from "../packages/control-plane-protocol/src/main-computer-completion.js";
import {
  createDatabase,
  databaseIsEmpty,
  ensureMainComputerRow,
  mainComputerStanding,
  readMainComputer,
  recordLeaseRenewed,
  sealMainComputer,
  type DatabaseSchema,
} from "../packages/database/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { createStoreFixture } from "../packages/database/src/store.integration.test-support.js";
import { sealArchive } from "../packages/deployment-archive/src/index.js";
import {
  CredentialService,
  loadOrCreateCredentialKey,
} from "../apps/host/src/identity/credential-service.js";
import { loadOrCreateHostKeys } from "../apps/host/src/identity/host-keys.js";
import { privateMachineHostConfig } from "../apps/host/src/runtime/private-machine-host.test-support.js";
import { ensureArchivedHostTrees } from "../apps/host/src/transfer/archived-trees.js";
import { exportDeployment } from "../apps/host/src/transfer/deployment-transfer.js";

const root = resolve(import.meta.dirname, "..");
const adoptScript = join(root, "deploy/home/managed-adopt.py");
const transferCli = join(root, "apps/host/dist/deployment-transfer.js");

const postgresImage =
  "postgres:18-alpine@sha256:9a8afca54e7861fd90fab5fdf4c42477a6b1cb7d293595148e674e0a3181de15";

const activeServers: https.Server[] = [];
const scratchDirs: string[] = [];

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const dir of scratchDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function postgresTools(directory: string): Promise<string> {
  const configured = process.env.OPENSTEER_TEST_POSTGRES_BIN_DIR;
  if (configured) return configured;
  const bin = join(directory, "postgres-bin");
  await mkdir(bin);
  const [network, rewrite] =
    process.platform === "linux"
      ? ["--network host", ""]
      : [
          "",
          'for a; do shift; case "$a" in --host=127.0.0.1|--host=localhost) a=--host=host.docker.internal;; esac; set -- "$@" "$a"; done\n',
        ];
  for (const tool of ["pg_dump", "pg_restore"]) {
    const path = join(bin, tool);
    await writeFile(
      path,
      `#!/bin/sh\n${rewrite}exec docker run --rm -i -e PGPASSWORD -e PGCONNECT_TIMEOUT ${network} ${postgresImage} ${tool} "$@"\n`,
    );
    await chmod(path, 0o700);
  }
  return bin;
}

async function emptyDatabase(): Promise<{ url: string; database: Kysely<DatabaseSchema> }> {
  const clone = await cloneTestDatabase("host");
  const { database } = await ownTestDatabaseProducer(clone.url, async () => {
    const database = createDatabase({
      connectionString: clone.url,
      applicationName: "opensteer-managed-adopt-integration",
      maxConnections: 2,
    });
    return { database, close: () => database.destroy() };
  });
  await sql`drop schema public cascade; create schema public`.execute(database);
  expect(await databaseIsEmpty(database)).toBe(true);
  return { url: clone.url, database };
}

async function computer(
  name: string,
  databaseUrl: string,
  bin: string,
  environmentId: EnvironmentId = createId("environment"),
) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), `opensteer-adopt-${name}-`)));
  scratchDirs.push(directory);
  const base = privateMachineHostConfig(4_000, join(directory, "data"), databaseUrl);
  const config: HostConfig = {
    ...base,
    canonicalOrigin: new URL(`http://${name}.example.invalid:4310`),
    postgresBinDirectory: bin,
    personal: { ...base.personal!, environmentId, agentHome: join(directory, "agent-home") },
  };
  return { directory, config };
}

it("adopts a real sealed deployment archive end to end through managed-adopt.py and deployment-transfer adopt", async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-vm-adopt-e2e-")));
  scratchDirs.push(scratch);

  const bin = await postgresTools(scratch);
  const fixture = await createStoreFixture();
  const run = await fixture.startRunFixture("change");
  const source = await computer("source", fixture.databaseUrl, bin);

  await mkdir(source.config.dataDirectory, { recursive: true });
  await writeFile(
    join(source.config.dataDirectory, "host-instance.json"),
    `${JSON.stringify({ hostInstanceId: run.hostInstanceId, schemaVersion: 1 })}\n`,
    { mode: 0o600 },
  );
  await ensureArchivedHostTrees(source.config.dataDirectory);
  await mkdir(source.config.personal!.agentHome, { recursive: true });
  await writeFile(
    join(source.config.personal!.agentHome, "MEMORY.md"),
    "cloud-computer-adopted-memory\n",
    { mode: 0o640 },
  );
  const credentialKey = await loadOrCreateCredentialKey({
    dataDirectory: source.config.dataDirectory,
  });
  await new CredentialService({ key: credentialKey, store: fixture.store }).initialize();
  await loadOrCreateHostKeys({ dataDirectory: source.config.dataDirectory });

  const now = new Date();
  await ensureMainComputerRow(fixture.database);
  await recordLeaseRenewed(fixture.database, {
    leaseUntil: new Date(now.getTime() + 60 * 60_000),
    renewedAt: now,
  });
  await sealMainComputer(fixture.database, { transferId: "dtr_cloud_e2e", at: now });
  await fixture.database
    .insertInto("personalRemoteAccountLink")
    .values({
      singletonKey: "opensteer-account",
      challengeId: "chl_src",
      grantId: "grt_src",
      issuer: "https://account.example",
      hostCredential: "cred_old_source",
      linkGeneration: "1",
      state: "active",
      subject: "acc_owner",
      linkedAt: now,
      updatedAt: now,
    })
    .execute();

  // Produce a real sealed deployment archive (exportDeployment -> sealArchive), exactly as backups.ts writes one.
  const dataKey = randomBytes(32);
  const archiveId = `arc_${randomUUID()}`;
  const sealedPath = join(scratch, "source.sealed");
  const seal = sealArchive(dataKey, { archiveId, deploymentId: run.deploymentId });
  const sink = createWriteStream(sealedPath, { flags: "wx", mode: 0o600 });
  const [exported] = await Promise.all([
    exportDeployment(source.config, seal, {
      quiesced: true,
      archiveId,
      agentHome: source.config.personal!.agentHome,
    }),
    pipeline(seal, sink),
  ]);
  const sealedBytes = await readFile(sealedPath);

  // Prepare target empty database and target Host folders.
  const targetDb = await emptyDatabase();
  const target = await computer("target", targetDb.url, bin);

  // Start a fake HTTPS Account serving /transfer/claim and the sealed archive.
  const cert = join(scratch, "cert.pem");
  const key = join(scratch, "key.pem");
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
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );

  const computerId = "cc_9f04810f-1a2b-48d6-8e66-9698269adee3";
  const oidcClientId = "occ_9f04810f-1a2b-48d6-8e66-9698269adee3";
  const oidcClientSecret = `ocs_${"E".repeat(43)}`;
  const completionToken = `otc_${"C".repeat(43)}`;
  let claim!: TransferClaim;
  let polls = 0;
  const notHolding: unknown[] = [];

  const server = https.createServer(
    { cert: readFileSync(cert), key: readFileSync(key) },
    (req, res) => {
      const url = new URL(req.url ?? "/", "https://localhost");
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        // A cancelled earlier attempt the controller is still reconciling: the person took
        // authority away mid-move, and the source began a newer transfer for this computer.
        if (
          req.method === "POST" &&
          url.pathname === `/v1/cloud-computers/${computerId}/transfer/status`
        ) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "cancelled" }));
          return;
        }
        if (
          req.method === "POST" &&
          url.pathname === `/v1/cloud-computers/${computerId}/transfer/not-holding`
        ) {
          notHolding.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ recorded: true, waiting: true }));
          return;
        }
        if (
          req.method === "POST" &&
          url.pathname === `/v1/cloud-computers/${computerId}/transfer/claim`
        ) {
          polls += 1;
          const body = polls === 1 ? { claim: null } : { claim };
          CloudComputerTransferClaimResponseSchema.parse(body);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
          return;
        }
        if (req.method === "GET" && url.pathname === "/archives/real") {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(sealedBytes.byteLength),
          });
          res.end(sealedBytes);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  activeServers.push(server);
  const port = (server.address() as { port: number }).port;
  const origin = `https://127.0.0.1:${port}`;

  claim = {
    transferId: "dtr_cloud_e2e",
    deploymentId: run.deploymentId,
    kind: "change",
    fromEpoch: exported.manifest.source.epoch,
    archive: {
      backupId: "bkp_e2e",
      sizeBytes: sealedBytes.byteLength,
      manifest: {
        archiveId: exported.manifest.archiveId,
        createdAt: exported.manifest.createdAt,
        quiesced: exported.manifest.quiesced,
        sourceEpoch: exported.manifest.source.epoch,
        hostVersion: exported.manifest.source.hostVersion,
        postgresMajor: exported.manifest.database.postgresMajor,
        latestMigration: exported.manifest.database.latestMigration,
      },
      dataKey: dataKey.toString("base64"),
      url: `${origin}/archives/real`,
      urlExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    },
    completionToken,
    claimExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  };

  // Ops wrapper that hands the downloaded sealed archive and its data key to the real
  // deployment-transfer CLI against the real empty PostgreSQL database.
  const opsCmd = join(scratch, "real-adopt-ops.sh");
  await writeFile(
    opsCmd,
    `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  adopt)
    archive=$2 data_key=$3 token=$4 transfer_id=$5 kind=$6 from_epoch=$7
    OPENSTEER_AUTH_SECRET="identity-secret-that-is-at-least-thirty-two-bytes" \\
    OPENSTEER_DEPLOYMENT_KIND="personal" \\
    OPENSTEER_BIND_ADDRESS="127.0.0.1" \\
    OPENSTEER_PORT="4310" \\
    OPENSTEER_CANONICAL_ORIGIN="http://127.0.0.1:4310" \\
    OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN="${"a".repeat(32)}" \\
    OPENSTEER_HOST_DATA_DIR="${target.config.dataDirectory}" \\
    OPENSTEER_DATABASE_URL="${targetDb.url}" \\
    OPENSTEER_POSTGRES_BIN_DIR="${bin}" \\
    OPENSTEER_AGENT_HOME="${target.config.personal!.agentHome}" \\
    OPENSTEER_HOSTING_ENVIRONMENT_ID="${target.config.personal!.environmentId}" \\
    "${process.execPath}" "${transferCli}" adopt \\
      --input - \\
      --data-key-file "$data_key" \\
      --kind "$kind" \\
      --transfer-id "$transfer_id" \\
      --completion-token-file "$token" \\
      --from-epoch "$from_epoch" \\
      < "$archive"
    touch "${scratch}/adopted"
    ;;
  start) exit 0 ;;
  host-status) if [[ -e "${scratch}/adopted" ]]; then echo ok; else echo waiting; fi ;;
  reset-attempt) exit 0 ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );

  const homeDir = join(scratch, "vm-home");
  await mkdir(join(homeDir, "secrets"), { recursive: true, mode: 0o700 });
  const secretFile = join(homeDir, "secrets", "oidc_client_secret");
  await writeFile(secretFile, `${oidcClientSecret}\n`, { mode: 0o600 });
  await mkdir(join(homeDir, "boot", "adopt"), { recursive: true, mode: 0o700 });
  await writeFile(
    join(homeDir, "boot", "adopt", "state.json"),
    `${JSON.stringify({ phase: "adopted", transferId: "dtr_cloud_cancelled" })}\n`,
    { mode: 0o600 },
  );

  const runResult = await new Promise<{ code: number | null; stderr: string }>((resolveRun) => {
    const child = spawn(
      "python3",
      [
        "-I",
        adoptScript,
        "--home-dir",
        homeDir,
        "--account-origin",
        origin,
        "--cloud-computer-id",
        computerId,
        "--oidc-client-id",
        oidcClientId,
        "--oidc-client-secret-file",
        secretFile,
        "--adopts-deployment-id",
        run.deploymentId,
        "--ops-cmd",
        opsCmd,
        "--poll-interval-seconds",
        "0.05",
        "--poll-jitter-seconds",
        "0.02",
        "--host-poll-interval-seconds",
        "0.05",
      ],
      {
        env: { ...process.env, CURL_CA_BUNDLE: cert },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => resolveRun({ code, stderr }));
  });

  expect(runResult.code, runResult.stderr).toBe(0);
  // The late report of the cancelled attempt sent it back to claiming, not to stopping for good.
  expect(notHolding).toEqual([{ transferId: "dtr_cloud_cancelled", reason: "cancelled" }]);
  expect(polls).toBe(2);
  expect(runResult.stderr).not.toContain(completionToken);
  expect(runResult.stderr).not.toContain(dataKey.toString("base64"));

  // Target database holds the adopted Deployment with durable pending completion ready for Host boot.
  const mc = await readMainComputer(targetDb.database);
  expect(mc?.pendingCompletionTransferId).toBe("dtr_cloud_e2e");
  expect(mc?.pendingCompletionToken).toBe(completionToken);
  expect(mainComputerStanding(mc, new Date())).toBe("waiting-to-confirm");

  // Target Agent home received the source's MEMORY.md file.
  const memoryPath = join(target.config.personal!.agentHome, "MEMORY.md");
  expect(await readFile(memoryPath, "utf8")).toBe("cloud-computer-adopted-memory\n");
  expect(statSync(memoryPath).mode & 0o777).toBe(0o640);

  // Downloaded archive and secrets were removed after Host reported ok.
  for (const removed of ["completion.token", "data.key", "archive.sealed", "claim.json"]) {
    expect(existsSync(join(homeDir, "boot/adopt", removed)), removed).toBe(false);
  }
}, 240_000);

it("forwards claim.fromEpoch on a Cloud Restore from a backup one epoch behind the claim", async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-vm-restore-epoch-")));
  scratchDirs.push(scratch);

  const bin = await postgresTools(scratch);
  const fixture = await createStoreFixture();
  const run = await fixture.startRunFixture("restore");
  const source = await computer("source-restore", fixture.databaseUrl, bin);

  await mkdir(source.config.dataDirectory, { recursive: true });
  await writeFile(
    join(source.config.dataDirectory, "host-instance.json"),
    `${JSON.stringify({ hostInstanceId: run.hostInstanceId, schemaVersion: 1 })}\n`,
    { mode: 0o600 },
  );
  await ensureArchivedHostTrees(source.config.dataDirectory);
  await mkdir(source.config.personal!.agentHome, { recursive: true });
  await writeFile(join(source.config.personal!.agentHome, "MEMORY.md"), "backup-epoch-4\n", {
    mode: 0o640,
  });
  const credentialKey = await loadOrCreateCredentialKey({
    dataDirectory: source.config.dataDirectory,
  });
  await new CredentialService({ key: credentialKey, store: fixture.store }).initialize();
  await loadOrCreateHostKeys({ dataDirectory: source.config.dataDirectory });
  // Simulate a backup taken at epoch 4 while the Account is now restoring from epoch 5.
  await fixture.database
    .updateTable("deployments")
    .set({ epoch: 4 })
    .where("singletonKey", "=", "primary")
    .execute();

  const dataKey = randomBytes(32);
  const archiveId = `arc_${randomUUID()}`;
  const sealedPath = join(scratch, "backup-epoch-4.sealed");
  const seal = sealArchive(dataKey, { archiveId, deploymentId: run.deploymentId });
  const sink = createWriteStream(sealedPath, { flags: "wx", mode: 0o600 });
  const [exported] = await Promise.all([
    exportDeployment(source.config, seal, {
      quiesced: false,
      archiveId,
      agentHome: source.config.personal!.agentHome,
    }),
    pipeline(seal, sink),
  ]);
  expect(exported.manifest.source.epoch).toBe(4);
  const sealedBytes = await readFile(sealedPath);

  const targetDb = await emptyDatabase();
  const target = await computer("target-restore", targetDb.url, bin);

  const cert = join(scratch, "cert.pem");
  const key = join(scratch, "key.pem");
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
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );

  const computerId = "cc_9f04810f-1a2b-48d6-8e66-9698269adee3";
  const oidcClientId = "occ_9f04810f-1a2b-48d6-8e66-9698269adee3";
  const oidcClientSecret = `ocs_${"R".repeat(43)}`;
  const completionToken = `otc_${"R".repeat(43)}`;
  let claim!: TransferClaim;

  const server = https.createServer(
    { cert: readFileSync(cert), key: readFileSync(key) },
    (req, res) => {
      const url = new URL(req.url ?? "/", "https://localhost");
      req.resume();
      req.on("end", () => {
        if (
          req.method === "POST" &&
          url.pathname === `/v1/cloud-computers/${computerId}/transfer/claim`
        ) {
          const body = { claim };
          CloudComputerTransferClaimResponseSchema.parse(body);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
          return;
        }
        if (req.method === "GET" && url.pathname === "/archives/restore") {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(sealedBytes.byteLength),
          });
          res.end(sealedBytes);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  activeServers.push(server);
  const port = (server.address() as { port: number }).port;
  const origin = `https://127.0.0.1:${port}`;

  claim = {
    transferId: "dtr_cloud_restore_epoch",
    deploymentId: run.deploymentId,
    kind: "restore",
    fromEpoch: 5,
    archive: {
      backupId: "bkp_epoch_4",
      sizeBytes: sealedBytes.byteLength,
      manifest: {
        archiveId: exported.manifest.archiveId,
        createdAt: exported.manifest.createdAt,
        quiesced: exported.manifest.quiesced,
        sourceEpoch: 4,
        hostVersion: exported.manifest.source.hostVersion,
        postgresMajor: exported.manifest.database.postgresMajor,
        latestMigration: exported.manifest.database.latestMigration,
      },
      dataKey: dataKey.toString("base64"),
      url: `${origin}/archives/restore`,
      urlExpiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    },
    completionToken,
    claimExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  };

  const opsCmd = join(scratch, "restore-adopt-ops.sh");
  await writeFile(
    opsCmd,
    `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  adopt)
    archive=$2 data_key=$3 token=$4 transfer_id=$5 kind=$6 from_epoch=$7
    OPENSTEER_AUTH_SECRET="identity-secret-that-is-at-least-thirty-two-bytes" \\
    OPENSTEER_DEPLOYMENT_KIND="personal" \\
    OPENSTEER_BIND_ADDRESS="127.0.0.1" \\
    OPENSTEER_PORT="4310" \\
    OPENSTEER_CANONICAL_ORIGIN="http://127.0.0.1:4310" \\
    OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN="${"a".repeat(32)}" \\
    OPENSTEER_HOST_DATA_DIR="${target.config.dataDirectory}" \\
    OPENSTEER_DATABASE_URL="${targetDb.url}" \\
    OPENSTEER_POSTGRES_BIN_DIR="${bin}" \\
    OPENSTEER_AGENT_HOME="${target.config.personal!.agentHome}" \\
    OPENSTEER_HOSTING_ENVIRONMENT_ID="${target.config.personal!.environmentId}" \\
    "${process.execPath}" "${transferCli}" adopt \\
      --input - \\
      --data-key-file "$data_key" \\
      --kind "$kind" \\
      --transfer-id "$transfer_id" \\
      --completion-token-file "$token" \\
      --from-epoch "$from_epoch" \\
      < "$archive"
    ;;
  start) exit 0 ;;
  host-status) echo ok ;;
  reset-attempt) exit 0 ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );

  const homeDir = join(scratch, "vm-home");
  await mkdir(join(homeDir, "secrets"), { recursive: true, mode: 0o700 });
  const secretFile = join(homeDir, "secrets", "oidc_client_secret");
  await writeFile(secretFile, `${oidcClientSecret}\n`, { mode: 0o600 });

  const runResult = await new Promise<{ code: number | null; stderr: string }>((resolveRun) => {
    const child = spawn(
      "python3",
      [
        "-I",
        adoptScript,
        "--home-dir",
        homeDir,
        "--account-origin",
        origin,
        "--cloud-computer-id",
        computerId,
        "--oidc-client-id",
        oidcClientId,
        "--oidc-client-secret-file",
        secretFile,
        "--adopts-deployment-id",
        run.deploymentId,
        "--ops-cmd",
        opsCmd,
        "--poll-interval-seconds",
        "0.05",
        "--poll-jitter-seconds",
        "0.02",
        "--host-poll-interval-seconds",
        "0.05",
      ],
      {
        env: { ...process.env, CURL_CA_BUNDLE: cert },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => resolveRun({ code, stderr }));
  });

  expect(runResult.code, runResult.stderr).toBe(0);
  // Adopted Home takes claim.fromEpoch + 1 = 6, not backup epoch + 1 = 5, so its proof matches.
  const adoptedDeployment = await targetDb.database
    .selectFrom("deployments")
    .select("epoch")
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  expect(adoptedDeployment.epoch).toBe(6);
}, 240_000);
