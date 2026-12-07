import { createReadStream, createWriteStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import { expect, it } from "vitest";
import { createId, type EnvironmentId } from "@opensteer/core";
import type { HostConfig } from "@opensteer/config";
import {
  beginDeploymentAdoption,
  databaseIsEmpty,
  deploymentPredecessorPublicOrigins,
  deploymentPredecessorVerificationKeys,
  DeploymentAdoptionUnfinishedError,
  ensureDeployment,
  ensureMainComputerRow,
  mainComputerStanding,
  OpensteerStore,
  personalComputerGrant,
  readMainComputer,
  recordLeaseRenewed,
  sealMainComputer,
  type DatabaseSchema,
} from "@opensteer/database";
import { createDatabase } from "@opensteer/database/connection";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { createStoreFixture, enrollTestRunner } from "@opensteer/database/test-support/store";
import { packArchive, type ArchiveManifest } from "@opensteer/deployment-archive";
import { CredentialService, loadOrCreateCredentialKey } from "../identity/credential-service.js";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";
import { privateMachineHostConfig } from "../runtime/private-machine-host.test-support.js";
import {
  DeploymentArchiveNeedsUpdateError,
  adoptDeployment,
  exportDeployment,
} from "./deployment-transfer.js";
import { deploymentTransferMain } from "./deployment-transfer-main.js";

/** pg_dump, pg_restore and the migrations of a whole Home take longer than one ordinary test. */
const wholeLoopMs = 180_000;

const postgresImage =
  "postgres:18-alpine@sha256:9a8afca54e7861fd90fab5fdf4c42477a6b1cb7d293595148e674e0a3181de15";

/**
 * pg_dump and pg_restore of the test server's own major version. A test run names them with
 * OPENSTEER_TEST_POSTGRES_BIN_DIR; otherwise they run from the server's image, streaming over
 * standard input and output.
 */
async function postgresTools(directory: string): Promise<string> {
  const configured = process.env.OPENSTEER_TEST_POSTGRES_BIN_DIR;
  if (configured) return configured;
  const bin = join(directory, "postgres-bin");
  await mkdir(bin);
  // On Linux the container shares the host's network; elsewhere it reaches the host by name.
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

/** An empty database on the test server: a fresh clone with nothing left in it. */
async function emptyDatabase(): Promise<{ url: string; database: Kysely<DatabaseSchema> }> {
  const clone = await cloneTestDatabase("host");
  const { database } = await ownTestDatabaseProducer(clone.url, async () => {
    const database = createDatabase({
      connectionString: clone.url,
      applicationName: "opensteer-transfer-test",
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
  const directory = await realpath(await mkdtemp(join(tmpdir(), `opensteer-${name}-`)));
  const base = privateMachineHostConfig(4_000, join(directory, "data"), databaseUrl);
  const config: HostConfig = {
    ...base,
    canonicalOrigin: new URL(`http://${name}.example.invalid:4310`),
    postgresBinDirectory: bin,
    personal: { ...base.personal!, environmentId, agentHome: join(directory, "agent-home") },
  };
  return { directory, config, close: () => rm(directory, { recursive: true, force: true }) };
}

async function seedSource(bin: string, kind: "change" | "restore") {
  const fixture = await createStoreFixture();
  const run = await fixture.startRunFixture(kind);
  const occurrence = await fixture.startTriggerOccurrence(run, kind);
  const source = await computer("source", fixture.databaseUrl, bin);
  await mkdir(source.config.dataDirectory, { recursive: true });
  await writeFile(
    join(source.config.dataDirectory, "host-instance.json"),
    `${JSON.stringify({ hostInstanceId: run.hostInstanceId, schemaVersion: 1 })}\n`,
    { mode: 0o600 },
  );
  await mkdir(join(source.config.dataDirectory, "plugins", "notes"), { recursive: true });
  await writeFile(join(source.config.dataDirectory, "plugins", "notes", "plugin.json"), "{}\n");
  await mkdir(join(source.config.dataDirectory, "host-keys-not-travelling"), { recursive: true });
  await mkdir(source.config.personal!.agentHome, { recursive: true });
  await writeFile(join(source.config.personal!.agentHome, "MEMORY.md"), "remember\n", {
    mode: 0o640,
  });
  const credentialKey = await loadOrCreateCredentialKey({
    dataDirectory: source.config.dataDirectory,
  });
  await new CredentialService({ key: credentialKey, store: fixture.store }).initialize();
  const hostKeys = await loadOrCreateHostKeys({ dataDirectory: source.config.dataDirectory });
  return { fixture, run, occurrence, source, credentialKey, hostKeys };
}

it(
  "moves a Home to another computer: its brain travels, its in-flight work settles unknown, and the Host there starts",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-transfer-")));
    try {
      const bin = await postgresTools(scratch);
      const { run, occurrence, source, credentialKey, hostKeys } = await seedSource(bin, "change");
      const archivePath = join(scratch, "home.osarchive");
      const exported = await exportDeployment(
        source.config,
        createWriteStream(archivePath, { flags: "wx" }),
        { quiesced: true, agentHome: source.config.personal!.agentHome },
      );
      expect(exported.manifest).toMatchObject({
        deploymentId: run.deploymentId,
        quiesced: true,
        source: { hostInstanceId: run.hostInstanceId, epoch: 1 },
      });

      const target = await emptyDatabase();
      const destination = await computer("destination", target.url, bin);
      const adopted = await adoptDeployment(destination.config, createReadStream(archivePath), {
        kind: "change",
      });
      expect(adopted.adoption).toMatchObject({
        epoch: 2,
        formerMainRunnerIds: [run.runnerId],
        promotedRunnerId: null,
        runsSettledUnknown: 1,
        occurrencesSettledUnknown: 1,
        occurrencesCanceled: 0,
        automationsSkipped: [],
      });

      const deployment = await target.database
        .selectFrom("deployments")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(deployment).toMatchObject({
        id: run.deploymentId,
        epoch: 2,
        canonicalOrigin: "http://destination.example.invalid:4310",
        lifecycle: "active",
      });
      expect(deployment.activeHostInstanceId).not.toBe(run.hostInstanceId);
      // The Host there starts on it as the Deployment's own Host instance.
      await expect(
        ensureDeployment(target.database, {
          canonicalOrigin: deployment.canonicalOrigin,
          deploymentId: run.deploymentId,
          hostInstanceId: deployment.activeHostInstanceId,
          deploymentShape: destination.config.deploymentShape,
        }),
      ).resolves.toMatchObject({ id: run.deploymentId });

      // Credentials signed by the Host it moved from keep verifying; its private key never moved.
      expect(await deploymentPredecessorVerificationKeys(target.database)).toEqual([
        {
          algorithm: "Ed25519",
          spki: hostKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
        },
      ]);
      // And so do MCP clients registered where it was reached.
      expect(await deploymentPredecessorPublicOrigins(target.database)).toEqual([
        "http://127.0.0.1:4310",
      ]);
      await expect(
        readFile(join(destination.config.dataDirectory, "keys", "host-private.pem")),
      ).rejects.toMatchObject({ code: "ENOENT" });

      // The Run that was running on the old computer may still be running there: unknown, never
      // failed or completed, and its task holds it until its stop is confirmed.
      const settledRun = await target.database
        .selectFrom("runs")
        .select(["status", "stopConfirmedAt"])
        .where("id", "=", run.run.id)
        .executeTakeFirstOrThrow();
      expect(settledRun).toEqual({ status: "failed", stopConfirmedAt: null });
      expect(
        await target.database
          .selectFrom("threads")
          .select("unconfirmedStopRunId")
          .where("id", "=", run.threadId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ unconfirmedStopRunId: run.run.id });
      expect(
        await target.database
          .selectFrom("triggerOccurrences")
          .select("status")
          .where("commandId", "=", occurrence.commandId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "unknown" });

      // The old main computer is an ordinary device now; this computer's Runner enrolls as main.
      expect(
        await target.database
          .selectFrom("runners")
          .select(["kind", "ownerKind", "ownerUserId"])
          .where("id", "=", run.runnerId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ kind: "local", ownerKind: "user", ownerUserId: run.userId });
      expect(
        await target.database
          .selectFrom("runners")
          .select("id")
          .where("kind", "=", "main")
          .execute(),
      ).toEqual([]);
      expect(
        await target.database
          .selectFrom("personalSettings")
          .select("agentHomeRebind")
          .executeTakeFirstOrThrow(),
      ).toEqual({ agentHomeRebind: true });
      await enrollTestRunner(new OpensteerStore(target.database), {
        createdBy: null,
        environmentId: destination.config.personal!.environmentId,
        name: "New main computer",
        runnerId: createId("runner"),
        tokenSuffix: `destination-${run.runnerId}`,
      });
      expect(
        await target.database
          .selectFrom("runners")
          .select("id")
          .where("kind", "=", "main")
          .where("revokedAt", "is", null)
          .execute(),
      ).toHaveLength(1);

      // The brain's files and credential key travelled.
      expect(
        await readFile(
          join(destination.config.dataDirectory, "plugins", "notes", "plugin.json"),
          "utf8",
        ),
      ).toBe("{}\n");
      expect(
        await readFile(join(destination.config.personal!.agentHome, "MEMORY.md"), "utf8"),
      ).toBe("remember\n");
      const travelledKey = await loadOrCreateCredentialKey({
        dataDirectory: destination.config.dataDirectory,
      });
      expect(travelledKey.equals(credentialKey)).toBe(true);
      await new CredentialService({
        key: travelledKey,
        store: new OpensteerStore(target.database),
      }).initialize();

      // A second adoption into what is now a Home is refused before anything is written.
      const again = await computer("again", target.url, bin);
      await expect(
        adoptDeployment(again.config, createReadStream(archivePath), { kind: "change" }),
      ).rejects.toThrow(/database is not empty/u);
      await again.close();
      await destination.close();
      await source.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

it(
  "restores a Home from its backup onto a computer already one of its devices: schedules do not catch up",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-restore-")));
    try {
      const bin = await postgresTools(scratch);
      const { fixture, run, occurrence, source } = await seedSource(bin, "restore");
      const overdue = new Date(Date.now() - 3 * 86_400_000);
      await fixture.database
        .updateTable("triggers")
        .set({ nextFireAt: overdue })
        .where("id", "=", occurrence.triggerId)
        .execute();
      const remoteAccess = {
        generation: 1,
        mode: "private" as const,
        routeOrigin: "https://personal.test.invalid",
        updatedAt: new Date(),
      };
      await fixture.database
        .insertInto("personalRemoteAccess")
        .values({ singletonKey: "personal", ...remoteAccess })
        .onConflict((c) => c.column("singletonKey").doUpdateSet(remoteAccess))
        .execute();
      const deviceRunnerId = createId("runner");
      const deviceEnvironmentId = createId("environment");
      await enrollTestRunner(fixture.store, {
        allowedModules: personalComputerGrant,
        createdBy: run.userId,
        environmentId: deviceEnvironmentId,
        name: "Studio Mac",
        runnerId: deviceRunnerId,
        runnerKind: "local",
        tokenSuffix: `device-${deviceRunnerId}`,
      });
      const archivePath = join(scratch, "backup.osarchive");
      await exportDeployment(source.config, createWriteStream(archivePath, { flags: "wx" }), {
        quiesced: false,
        agentHome: source.config.personal!.agentHome,
      });

      const target = await emptyDatabase();
      const destination = await computer("studio", target.url, bin, deviceEnvironmentId);
      const now = new Date();
      const adopted = await adoptDeployment(destination.config, createReadStream(archivePath), {
        kind: "restore",
        promoteRunnerId: deviceRunnerId,
        now: () => now,
      });
      expect(adopted.adoption).toMatchObject({
        epoch: 2,
        formerMainRunnerIds: [run.runnerId],
        promotedRunnerId: deviceRunnerId,
        occurrencesSettledUnknown: 1,
        automationsSkipped: [occurrence.triggerId],
      });
      const trigger = await target.database
        .selectFrom("triggers")
        .select("nextFireAt")
        .where("id", "=", occurrence.triggerId)
        .executeTakeFirstOrThrow();
      expect(trigger.nextFireAt!.getTime()).toBeGreaterThan(now.getTime());
      expect(
        await target.database
          .selectFrom("automationFailureNotices")
          .select("reason")
          .where("triggerId", "=", occurrence.triggerId)
          .where("reason", "=", "skipped-after-restore")
          .execute(),
      ).toHaveLength(1);
      expect(
        await target.database
          .selectFrom("runners")
          .select(["id", "ownerKind"])
          .where("kind", "=", "main")
          .execute(),
      ).toEqual([{ id: deviceRunnerId, ownerKind: "deployment" }]);
      expect(
        await target.database
          .selectFrom("executionEnvironments")
          .select("kind")
          .where("id", "=", deviceEnvironmentId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ kind: "main" });
      await destination.close();
      await source.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

it("refuses an archive a newer Opensteer made, writing nothing", async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-newer-")));
  try {
    const target = await emptyDatabase();
    const destination = await computer("newer", target.url, scratch);
    const dump = join(scratch, "database.dump");
    await writeFile(dump, "not read");
    const manifest: ArchiveManifest = {
      format: 1,
      deploymentId: createId("deployment"),
      archiveId: `arc_${crypto.randomUUID()}`,
      createdAt: new Date().toISOString(),
      quiesced: true,
      source: {
        hostInstanceId: createId("hostInstance"),
        epoch: 1,
        shape: { kind: "personal" },
        hostVersion: "99.0.0",
        verificationKeys: [{ algorithm: "Ed25519", spki: "AAAA" }],
      },
      database: { postgresMajor: 18, latestMigration: "9999_from_the_future" },
    };
    const { stream } = packArchive({
      manifest,
      databaseDumpPath: dump,
      trees: [],
      credentialKey: Buffer.alloc(32, 1),
      spoolDirectory: scratch,
    });
    const error = await adoptDeployment(destination.config, stream, { kind: "change" }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DeploymentArchiveNeedsUpdateError);
    expect((error as Error).message).toMatch(/^Update Opensteer on this computer\./u);
    expect(await databaseIsEmpty(target.database)).toBe(true);
    await destination.close();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

it("starts no Host on a database whose adoption did not finish", async () => {
  const target = await emptyDatabase();
  await beginDeploymentAdoption(target.database, `arc_${crypto.randomUUID()}`);
  await sql`create table placeholder_restored (id int)`.execute(target.database);
  await expect(
    ensureDeployment(target.database, {
      canonicalOrigin: "http://127.0.0.1:4310",
      hostInstanceId: createId("hostInstance"),
      deploymentShape: { kind: "personal" },
    }),
  ).rejects.toBeInstanceOf(DeploymentAdoptionUnfinishedError);
});

it(
  "adopts an account-managed sealed archive with a 0600 completion token file, clearing source state and credential",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-transfer-complete-")));
    try {
      const bin = await postgresTools(scratch);
      const { fixture, source } = await seedSource(bin, "change");
      const now = new Date();
      await ensureMainComputerRow(fixture.database);
      await recordLeaseRenewed(fixture.database, {
        leaseUntil: new Date(now.getTime() + 60 * 60_000),
        renewedAt: now,
      });
      await sealMainComputer(fixture.database, { transferId: "trf_source", at: now });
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

      const archivePath = join(scratch, "sealed.osarchive");
      await exportDeployment(source.config, createWriteStream(archivePath, { flags: "wx" }), {
        quiesced: true,
        agentHome: source.config.personal!.agentHome,
      });

      const tokenSecret = "tok_never_log_me_12345";
      const looseTokenFile = join(scratch, "loose.token");
      await writeFile(looseTokenFile, `${tokenSecret}\n`, { mode: 0o644 });
      const privateTokenFile = join(scratch, "private.token");
      await writeFile(privateTokenFile, `${tokenSecret}\n`, { mode: 0o600 });

      const target = await emptyDatabase();
      const destination = await computer("target-complete", target.url, bin);
      const env: NodeJS.ProcessEnv = {
        OPENSTEER_AUTH_SECRET: "identity-secret-that-is-at-least-thirty-two-bytes",
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_BIND_ADDRESS: "127.0.0.1",
        OPENSTEER_PORT: "4310",
        OPENSTEER_CANONICAL_ORIGIN: "http://127.0.0.1:4310",
        OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "a".repeat(32),
        OPENSTEER_HOST_DATA_DIR: destination.config.dataDirectory,
        OPENSTEER_DATABASE_URL: target.url,
        OPENSTEER_POSTGRES_BIN_DIR: bin,
        OPENSTEER_AGENT_HOME: destination.config.personal!.agentHome,
        OPENSTEER_HOSTING_ENVIRONMENT_ID: destination.config.personal!.environmentId,
      };
      // Rejects a world-readable token file before touching the database.
      await expect(
        deploymentTransferMain(
          [
            "adopt",
            "--input",
            archivePath,
            "--kind",
            "change",
            "--transfer-id",
            "trf_source",
            "--completion-token-file",
            looseTokenFile,
          ],
          env,
        ),
      ).rejects.toMatchObject({ code: "bad_request" });
      expect(await databaseIsEmpty(target.database)).toBe(true);

      let stderr = "";
      const originalWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      }) as typeof process.stderr.write;
      try {
        const exitCode = await deploymentTransferMain(
          [
            "adopt",
            "--input",
            archivePath,
            "--kind",
            "change",
            "--transfer-id",
            "trf_source",
            "--completion-token-file",
            privateTokenFile,
          ],
          env,
        );
        expect(exitCode).toBe(0);
      } finally {
        process.stderr.write = originalWrite;
      }
      expect(stderr).not.toContain(tokenSecret);

      const mc = await readMainComputer(target.database);
      expect(mc?.sealedAt).toBeNull();
      expect(mc?.sealedTransferId).toBeNull();
      expect(mc?.leaseUntil).toBeNull();
      expect(mc?.pendingCompletionTransferId).toBe("trf_source");
      expect(mc?.pendingCompletionToken).toBe(tokenSecret);
      expect(mainComputerStanding(mc, new Date())).toBe("waiting-to-confirm");

      const link = await target.database
        .selectFrom("personalRemoteAccountLink")
        .select(["hostCredential", "state", "issuer", "subject"])
        .where("singletonKey", "=", "opensteer-account")
        .executeTakeFirstOrThrow();
      expect(link).toEqual({
        hostCredential: "",
        state: "activating",
        issuer: "https://account.example",
        subject: "acc_owner",
      });

      await source.close();
      await destination.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);
