import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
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
  writeMainComputerChange,
  type DatabaseSchema,
} from "../packages/database/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { createStoreFixture } from "../packages/database/src/store.integration.test-support.js";
import {
  CredentialService,
  loadOrCreateCredentialKey,
} from "../apps/host/src/identity/credential-service.js";
import { loadOrCreateHostKeys } from "../apps/host/src/identity/host-keys.js";
import {
  newTransferArchiveSecrets,
  registerTransferArchiveDownload,
  servedTransferArchive,
  writeTransferArchive,
} from "../apps/host/src/main-computer/transfer-archive.js";
import { privateMachineHostConfig } from "../apps/host/src/runtime/private-machine-host.test-support.js";
import { ensureArchivedHostTrees } from "../apps/host/src/transfer/archived-trees.js";
import { exportDeployment } from "../apps/host/src/transfer/deployment-transfer.js";

const root = resolve(import.meta.dirname, "..");
const adoptScript = join(root, "deploy/home/managed-adopt.py");
const transferCli = join(root, "apps/host/dist/deployment-transfer.js");

const postgresImage =
  "postgres:18-alpine@sha256:160c9d77c84f677c94b26bd4756374f9e5a482a2d225b727776e4d8ad864bf58";

const activeServers: https.Server[] = [];
const activeApps: FastifyInstance[] = [];
const scratchDirs: string[] = [];

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const app of activeApps.splice(0)) await app.close();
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
  const sourceMemory = join(source.config.personal!.agentHome, "MEMORY.md");
  await writeFile(sourceMemory, "cloud-computer-adopted-memory\n", { mode: 0o640 });
  // The transfer must preserve the actual mode even under a service umask of 0077.
  await chmod(sourceMemory, 0o640);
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

  // The source writes the move's archive as its Change does: sealed with a key it made, to its
  // private file, recorded on its main computer row, which its download route serves from.
  const secrets = newTransferArchiveSecrets();
  await writeMainComputerChange(fixture.database, {
    step: "backing-up",
    target: { kind: "cloud-computer", computerId: "cc_9f04810f-1a2b-48d6-8e66-9698269adee3" },
    transferId: "dtr_cloud_e2e",
    transferRecordedAt: now.toISOString(),
    ...secrets,
    fraction: 0,
    startedAt: now.toISOString(),
  });
  const written = await writeTransferArchive({
    dataDirectory: source.config.dataDirectory,
    transferId: "dtr_cloud_e2e",
    deploymentId: run.deploymentId,
    archiveId: secrets.archiveId,
    dataKey: Buffer.from(secrets.dataKey, "base64"),
    exportArchive: (output, options) =>
      exportDeployment(source.config, output, {
        ...options,
        agentHome: source.config.personal!.agentHome,
      }),
  });
  const sourceChange = (await readMainComputer(fixture.database))!.change as Record<
    string,
    unknown
  >;
  await writeMainComputerChange(fixture.database, {
    ...sourceChange,
    step: "waiting",
    sizeBytes: written.sizeBytes,
    manifest: written.manifest,
    fraction: 1,
  });

  // Prepare target empty database and target Host folders.
  const targetDb = await emptyDatabase();
  const target = await computer("target", targetDb.url, bin);

  // Start a fake HTTPS Account serving /transfer/claim; the source's real Host route serves the
  // archive.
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
        res.writeHead(404);
        res.end();
      });
    },
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  activeServers.push(server);
  const port = (server.address() as { port: number }).port;
  const origin = `https://127.0.0.1:${port}`;

  // The source's Host, at the Deployment's own address, answers the real download route.
  const sourceHost = Fastify({ https: { cert: readFileSync(cert), key: readFileSync(key) } });
  activeApps.push(sourceHost as unknown as FastifyInstance);
  const downloads: { readonly authorization?: string; readonly range?: string }[] = [];
  sourceHost.addHook("onRequest", async (request) => {
    downloads.push({
      ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
      ...(request.headers.range ? { range: request.headers.range } : {}),
    });
  });
  registerTransferArchiveDownload(sourceHost as unknown as FastifyInstance, async (transferId) =>
    servedTransferArchive(
      await readMainComputer(fixture.database),
      source.config.dataDirectory,
      transferId,
    ),
  );
  const sourceOrigin = new URL(await sourceHost.listen({ host: "127.0.0.1", port: 0 })).origin;

  claim = {
    transferId: "dtr_cloud_e2e",
    deploymentId: run.deploymentId,
    kind: "change",
    fromEpoch: written.manifest.sourceEpoch,
    archive: {
      sizeBytes: written.sizeBytes,
      manifest: written.manifest,
      dataKey: secrets.dataKey,
      url: `${sourceOrigin}/maintenance/v1/transfers/dtr_cloud_e2e/archive`,
      downloadToken: secrets.downloadToken,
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
    archive=$2 data_key=$3 token=$4 transfer_id=$5 from_epoch=$6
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
  expect(runResult.stderr).not.toContain(secrets.dataKey);
  expect(runResult.stderr).not.toContain(secrets.downloadToken);
  // The archive came from the source, fetched with the claim's download token alone.
  expect(downloads.length).toBeGreaterThan(0);
  expect(downloads.every((d) => d.authorization === `Bearer ${secrets.downloadToken}`)).toBe(true);

  // Target database holds the adopted Deployment with durable pending completion ready for Host boot.
  const mc = await readMainComputer(targetDb.database);
  expect(mc?.pendingCompletionTransferId).toBe("dtr_cloud_e2e");
  expect(mc?.pendingCompletionToken).toBe(completionToken);
  expect(mainComputerStanding(mc, new Date())).toBe("waiting-to-confirm");
  // The source's move, its key and token among it, does not come along.
  expect(mc?.change).toBeNull();
  expect(mc?.sealedTransferId).toBeNull();

  // Target Agent home received the source's MEMORY.md file.
  const memoryPath = join(target.config.personal!.agentHome, "MEMORY.md");
  expect(await readFile(memoryPath, "utf8")).toBe("cloud-computer-adopted-memory\n");
  expect(statSync(memoryPath).mode & 0o777).toBe(0o640);

  // Downloaded archive and secrets were removed after Host reported ok.
  for (const removed of [
    "completion.token",
    "data.key",
    "download.token",
    "archive.sealed",
    "claim.json",
  ]) {
    expect(existsSync(join(homeDir, "boot/adopt", removed)), removed).toBe(false);
  }
}, 240_000);
