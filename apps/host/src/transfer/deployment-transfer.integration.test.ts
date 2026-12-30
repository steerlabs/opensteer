import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import { ofNoCompany } from "@opensteer/database/test-support/company";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { sql, type Kysely } from "kysely";
import { expect, it, vi } from "vitest";
import {
  createId,
  type DeploymentId,
  type EnvironmentId,
  type HostInstanceId,
} from "@opensteer/core";
import type { HostConfig } from "@opensteer/config";
import {
  HostTransferCopyRequestSchema,
  hostTransferCopyPath,
  transferCopyDownloadPath,
  type HostTransferCopyRequest,
  type TransferCopyName,
} from "@opensteer/control-plane-protocol/main-computer";
import { transferCopySecrets } from "@opensteer/control-plane-protocol/transfer-copy-secrets";
import {
  acquireDeploymentAuthorityLease,
  AgentConnectionStore,
  AutomationFailureStore,
  beginDeploymentAdoption,
  buildMessageSearchIndex,
  databaseIsEmpty,
  deploymentAdoptionUnfinished,
  deploymentPredecessorPublicOrigins,
  deploymentPredecessorVerificationKeys,
  messageSearchIndexName,
  DeploymentAdoptionUnfinishedError,
  ensureDeployment,
  ensureMainComputerRow,
  mainComputerStanding,
  OpensteerStore,
  personalComputerGrant,
  readMainComputer,
  recordLeaseRenewed,
  sealMainComputer,
  TriggerStore,
  type DatabaseSchema,
} from "@opensteer/database";
import { createDatabase } from "@opensteer/database/connection";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { seedPersonalOwnerResources } from "@opensteer/database/test-support/personal";
import { createStoreFixture, enrollTestRunner } from "@opensteer/database/test-support/store";
import {
  agentHomeArrival,
  archiveTreeRoots,
  arriveAgentHome,
  packArchive,
  sealArchive,
  unpackArchive,
  type ArchiveManifest,
} from "@opensteer/deployment-archive";
import { personalCredentialKeySource } from "@opensteer/shared/processSecrets";
import { testHome } from "../company/company-home.test-support.js";
import { copiedCompanyServer } from "../company/company-server.test-support.js";
import { CompanyService } from "../company/company-service.js";
import { CredentialService, loadOrCreateCredentialKey } from "../identity/credential-service.js";
import { loadOrCreateHostKeys } from "../identity/host-keys.js";
import { PluginHosting } from "../plugins/plugin-hosting.js";
import { PluginPublisher } from "../plugins/plugin-publisher.js";
import { PluginService } from "../plugins/plugin-service.js";
import { PluginUpdater } from "../plugins/plugin-updater.js";
import { ServerPart } from "../plugins/parts/server-part.js";
import { UsageLimitRecoveryService } from "../agents/usage-limit-recovery-service.js";
import { FollowingWork } from "../main-computer/following-work.js";
import { UiBuildService } from "../ui/ui-build-service.js";
import { createHostRuntime } from "../runtime/runtime.js";
import { MainComputerLeaseKeeper } from "../main-computer/lease-keeper.js";
import * as power from "../main-computer/spare-network.js";
import { archivedTreeDeletions } from "./archived-tree-deletions.js";
import { ensureArchivedHostTrees } from "./archived-trees.js";
import { receiveHostCopy } from "./arrived-copies.js";
import {
  claimPrivateMachineOwner,
  freePort,
  privateMachineHostConfig,
} from "../runtime/private-machine-host.test-support.js";
import {
  DeploymentArchiveNeedsUpdateError,
  adoptDeployment,
  exportDeployment,
  prepareRestoredDeployment,
} from "./deployment-transfer.js";
import { postgresTools } from "./postgres-tools.test-support.js";
import { deploymentTransferMain } from "./deployment-transfer-main.js";

/** pg_dump, pg_restore and the migrations of a whole Home take longer than one ordinary test. */
const wholeLoopMs = 180_000;

/** An empty database on the test server: a fresh clone with nothing left in it. */
async function emptyDatabase(): Promise<{ url: string; database: Kysely<DatabaseSchema> }> {
  const clone = await cloneTestDatabase("host");
  const { database } = await ownTestDatabaseProducer(clone.url, async () => {
    const database = ofNoCompany(
      createDatabase({
        connectionString: clone.url,
        applicationName: "opensteer-transfer-test",
        maxConnections: 2,
      }),
    );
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

/** The data key the Opensteer account makes for an archive; each test makes its own. */
const dataKey = randomBytes(32);

/** Exports a Home sealed, as every archive the product adopts is. */
async function exportSealed(
  config: HostConfig,
  path: string,
  deploymentId: DeploymentId,
  options: { readonly quiesced: boolean; readonly agentHome: string },
) {
  const archiveId = `arc_${randomUUID()}` as const;
  const sealing = sealArchive(dataKey, { archiveId, deploymentId }, { chunkBytes: 64 * 1024 });
  const written = pipeline(sealing, createWriteStream(path, { flags: "wx" }));
  const result = await exportDeployment(config, sealing, { ...options, archiveId });
  await written;
  return result;
}

function sealedFile(path: string) {
  return { sealed: createReadStream(path), dataKey };
}

async function seedSource(bin: string, name: string) {
  const fixture = await createStoreFixture();
  const run = await fixture.startRunFixture(name);
  const occurrence = await fixture.startTriggerOccurrence(run, name);
  const source = await computer("source", fixture.databaseUrl, bin);
  await mkdir(source.config.dataDirectory, { recursive: true });
  await writeFile(
    join(source.config.dataDirectory, "host-instance.json"),
    `${JSON.stringify({ hostInstanceId: run.hostInstanceId, schemaVersion: 1 })}\n`,
    { mode: 0o600 },
  );
  await ensureArchivedHostTrees(source.config.dataDirectory);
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
      const { fixture, run, occurrence, source, credentialKey, hostKeys } = await seedSource(
        bin,
        "change",
      );
      await buildMessageSearchIndex(fixture.store.database).done;
      const interfaceFile = "a".repeat(64);
      await mkdir(join(source.config.dataDirectory, "ui-builds"));
      await writeFile(
        join(source.config.dataDirectory, "ui-builds", interfaceFile),
        "<title>Mine</title>\n",
      );
      const sourceHome = source.config.personal!.agentHome;
      await mkdir(join(sourceHome, "skills"));
      await symlink("../MEMORY.md", join(sourceHome, "skills", "notes"));
      await symlink("/nowhere/on/this/computer", join(sourceHome, "elsewhere"));
      const archivePath = join(scratch, "home.osarchive");
      // Deletions in the trees wait while the export runs, and go on once it has finished.
      const hold = archivedTreeDeletions.hold.bind(archivedTreeDeletions);
      let deleted = false;
      let deletedWhileHeld: boolean | undefined;
      let deleting: Promise<void> | undefined;
      const spy = vi.spyOn(archivedTreeDeletions, "hold").mockImplementation(() => {
        const release = hold();
        deleting = archivedTreeDeletions.delete(async () => {
          deleted = true;
        });
        return () => {
          deletedWhileHeld = deleted;
          release();
        };
      });
      const exported = await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: source.config.personal!.agentHome,
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(deletedWhileHeld).toBe(false);
      await deleting;
      expect(deleted).toBe(true);
      spy.mockRestore();
      expect(exported.manifest).toMatchObject({
        deploymentId: run.deploymentId,
        quiesced: true,
        source: { hostInstanceId: run.hostInstanceId, epoch: 1 },
      });

      const target = await emptyDatabase();
      const destination = await computer("destination", target.url, bin);
      const adopted = await adoptDeployment(destination.config, sealedFile(archivePath), {});
      expect(adopted.adoption).toMatchObject({
        epoch: 2,
        formerMainRunnerIds: [run.runnerId],
        promotedRunnerId: null,
        runsSettledUnknown: 1,
        occurrencesSettledUnknown: 1,
      });
      const movedHome = destination.config.personal!.agentHome;
      expect(await readlink(join(movedHome, "skills", "notes"))).toBe("../MEMORY.md");
      expect(await readFile(join(movedHome, "skills", "notes"), "utf8")).toBe("remember\n");
      expect(await readlink(join(movedHome, "elsewhere"))).toBe("/nowhere/on/this/computer");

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

      // A running Home builds both message search indexes.
      const indexes = (database: Kysely<DatabaseSchema>) =>
        sql<{ definition: string }>`
          select indexdef as definition from pg_indexes where schemaname = 'public' order by 1
        `
          .execute(database)
          .then(({ rows }) => rows.map((row) => row.definition));
      const before = await indexes(fixture.store.database);
      const search = before.filter((definition) => definition.includes(messageSearchIndexName));
      expect(search).toHaveLength(2);
      expect(await indexes(target.database)).toEqual(
        before.filter((definition) => !search.includes(definition)),
      );
      await buildMessageSearchIndex(target.database).done;
      expect(await indexes(target.database)).toEqual(before);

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
        await readFile(join(destination.config.dataDirectory, "ui-builds", interfaceFile), "utf8"),
      ).toBe("<title>Mine</title>\n");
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
      await expect(adoptDeployment(again.config, sealedFile(archivePath), {})).rejects.toThrow(
        /database is not empty/u,
      );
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
  "moves a Home onto a computer already one of its devices: a schedule due before is still due there",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-onto-device-")));
    try {
      const bin = await postgresTools(scratch);
      const { fixture, run, occurrence, source } = await seedSource(bin, "onto-device");
      // Both schedules are overdue. Only the one started by seedSource has a
      // script in flight, so only that one needs the person's check before Resume.
      const { trigger: idle } = await fixture.triggers.create({
        actorThreadId: null,
        anchorThreadId: run.threadId,
        createdBy: run.userId,
        idempotencyKey: "onto-device-idle",
        name: "Morning report",
        script: { interpreter: null, text: "console.log('ok')" },
        source: {
          kind: "schedule",
          schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
        },
      });
      const overdue = new Date(Date.now() - 3 * 86_400_000);
      await fixture.database
        .updateTable("triggers")
        .set({ nextFireAt: overdue })
        .where("id", "in", [occurrence.triggerId, idle.id])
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
      const archivePath = join(scratch, "home.osarchive");
      const exported = await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: source.config.personal!.agentHome,
      });
      // Without a custom interface the archive is one that earlier releases read, and make.
      expect(exported.manifest.trees).toEqual(
        archiveTreeRoots.filter((root) => root !== "host/ui-builds"),
      );

      const target = await emptyDatabase();
      const destination = await computer("studio", target.url, bin, deviceEnvironmentId);
      const now = new Date();
      const adopted = await adoptDeployment(destination.config, sealedFile(archivePath), {
        promoteRunnerId: deviceRunnerId,
        now: () => now,
      });
      expect(adopted.adoption).toMatchObject({
        epoch: 2,
        formerMainRunnerIds: [run.runnerId],
        promotedRunnerId: deviceRunnerId,
        occurrencesSettledUnknown: 1,
      });
      expect(await readdir(join(destination.config.dataDirectory, "ui-builds"))).toEqual([]);
      const triggers = new TriggerStore(target.database);
      const active = await triggers.getForOwner(idle.id, run.userId, 1);
      expect(active?.trigger.status).toBe("active");
      // It was only due, and nothing of it had begun: it runs here, once.
      expect(active!.trigger.nextFireAt).toBe(overdue.toISOString());
      const paused = await triggers.getForOwner(occurrence.triggerId, run.userId, 1);
      expect(paused?.trigger).toMatchObject({
        status: "paused",
        nextFireAt: null,
        pauseReason: expect.stringContaining("still be running on the old computer"),
      });
      const notices = await new AutomationFailureStore(target.database).listDue();
      expect(notices).toMatchObject([
        {
          destinationThreadId: run.threadId,
          reason: "started-unknown",
          triggerId: occurrence.triggerId,
        },
      ]);

      const beforeResume = Date.now();
      const resumed = await triggers.setStatus({
        actorThreadId: null,
        ownerId: run.userId,
        status: "active",
        triggerId: occurrence.triggerId,
      });
      expect(resumed.status).toBe("active");
      expect(Date.parse(resumed.nextFireAt!)).toBeGreaterThan(beforeResume);
      expect(
        (await triggers.getForOwner(occurrence.triggerId, run.userId, 2))?.occurrences,
      ).toMatchObject([{ id: occurrence.id, status: "unknown" }]);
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

it(
  "exports and adopts only the credential key that opens the Home's secrets",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-key-")));
    try {
      const bin = await postgresTools(scratch);
      const { source, credentialKey } = await seedSource(bin, "change");
      const keyPath = join(source.config.dataDirectory, "keys", "credential-v1.key");
      const options = { quiesced: true, agentHome: source.config.personal!.agentHome };
      const exportTo = (name: string) =>
        exportDeployment(
          source.config,
          createWriteStream(join(scratch, name), { flags: "wx" }),
          options,
        );

      // A missing key is not made up for the export.
      await rm(keyPath);
      await expect(exportTo("no-key.osarchive")).rejects.toThrow(/credential encryption key/u);
      await expect(readFile(keyPath)).rejects.toMatchObject({ code: "ENOENT" });
      // Nor does another key pass.
      await writeFile(keyPath, `${randomBytes(32).toString("base64url")}\n`, { mode: 0o600 });
      await expect(exportTo("other-key.osarchive")).rejects.toThrow(
        /does not open this Home's secrets/u,
      );

      // An archive carrying another key is refused before the adoption completes.
      await writeFile(keyPath, `${credentialKey.toString("base64url")}\n`, { mode: 0o600 });
      await exportTo("home.osarchive");
      const plain = gunzipSync(await readFile(join(scratch, "home.osarchive")));
      // The key entry's 32 bytes come just before its padding and the two end blocks.
      randomBytes(32).copy(plain, plain.length - 1024 - 512);
      const altered = join(scratch, "altered.osarchive");
      await writeFile(altered, gzipSync(plain));
      const target = await emptyDatabase();
      const destination = await computer("wrong-key", target.url, bin);
      await expect(
        adoptDeployment(
          destination.config,
          { unauthenticatedPlain: createReadStream(altered) },
          {},
        ),
      ).rejects.toThrow(/does not open this Home's secrets/u);
      expect(await deploymentAdoptionUnfinished(target.database)).toBe(true);
      await destination.close();
      await source.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

it(
  "refuses restored verification keys that would stop the next Host start",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-keys-")));
    try {
      const bin = await postgresTools(scratch);
      const { fixture, run, source } = await seedSource(bin, "change");
      // An earlier Host's row, carrying a key that is not an Ed25519 public key.
      await fixture.database
        .insertInto("deploymentPredecessors")
        .values({
          hostInstanceId: createId("hostInstance"),
          epoch: 1,
          verificationKeys: sql<
            readonly { readonly algorithm: "Ed25519"; readonly spki: string }[]
          >`${JSON.stringify([{ algorithm: "Ed25519", spki: "MCowBQYDK2VwAyEA" }])}::jsonb`,
          supersededAt: new Date(),
        })
        .execute();
      const archivePath = join(scratch, "home.osarchive");
      await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: source.config.personal!.agentHome,
      });
      const target = await emptyDatabase();
      const destination = await computer("bad-keys", target.url, bin);
      await expect(
        adoptDeployment(destination.config, sealedFile(archivePath), {}),
      ).rejects.toThrow(/not an Ed25519 public key/u);
      // The marker stays: no Host starts on what this adoption left.
      expect(await deploymentAdoptionUnfinished(target.database)).toBe(true);
      await destination.close();
      await source.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

it(
  "starts an interrupted adoption over with the same archive, and refuses another one meanwhile",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-resume-")));
    try {
      const bin = await postgresTools(scratch);
      const { run, source, credentialKey } = await seedSource(bin, "change");
      // Enough that the archive is many chunks, so a cut leaves its manifest.
      await writeFile(
        join(source.config.personal!.agentHome, "noise.bin"),
        randomBytes(512 * 1024),
      );
      await symlink("MEMORY.md", join(source.config.personal!.agentHome, "CLAUDE.md"));
      const options = { quiesced: true, agentHome: source.config.personal!.agentHome };
      const first = join(scratch, "first.osarchive");
      const second = join(scratch, "second.osarchive");
      await exportSealed(source.config, first, run.deploymentId, options);
      await exportSealed(source.config, second, run.deploymentId, options);
      const whole = await readFile(first);
      const cut = join(scratch, "cut.osarchive");
      await writeFile(cut, whole.subarray(0, sealedFrames(whole).frames.at(-1)!.start));

      const target = await emptyDatabase();
      const destination = await computer("resume", target.url, bin);
      const memory = join(destination.config.personal!.agentHome, "MEMORY.md");
      const keyPath = join(destination.config.dataDirectory, "keys", "credential-v1.key");

      // Interrupted before anything was restored.
      await expect(adoptDeployment(destination.config, sealedFile(cut), {})).rejects.toThrow();
      expect(await deploymentAdoptionUnfinished(target.database)).toBe(true);
      // Another archive over it is refused, saying what to do.
      await expect(adoptDeployment(destination.config, sealedFile(second), {})).rejects.toThrow(
        /Adopt that archive again, or move this computer's database/u,
      );

      // Interrupted after the database, the trees and the key were all in place.
      await expect(
        adoptDeployment(destination.config, sealedFile(first), {
          promoteRunnerId: createId("runner"),
        }),
      ).rejects.toThrow(/not one of the owner's computers/u);
      expect(await deploymentAdoptionUnfinished(target.database)).toBe(true);
      expect(await readFile(memory, "utf8")).toBe("remember\n");
      await expect(readFile(keyPath)).resolves.toBeDefined();
      await expect(adoptDeployment(destination.config, sealedFile(second), {})).rejects.toThrow(
        /did not finish/u,
      );
      // A link placed before is kept as one of the archive's; one the person changed stops it.
      const placedLink = join(destination.config.personal!.agentHome, "CLAUDE.md");
      expect(await readlink(placedLink)).toBe("MEMORY.md");
      await rm(placedLink);
      await symlink("mine.md", placedLink);
      await expect(adoptDeployment(destination.config, sealedFile(first), {})).rejects.toThrow(
        /Opensteer didn't put .+CLAUDE\.md there/u,
      );
      expect(await readlink(placedLink)).toBe("mine.md");
      await rm(placedLink);
      await symlink("MEMORY.md", placedLink);

      // The same archive again discards all of that and completes. An extension stays, views and all.
      await sql`create extension pg_stat_statements`.execute(target.database);
      const adopted = await adoptDeployment(destination.config, sealedFile(first), {});
      expect(adopted.adoption).toMatchObject({ epoch: 2, formerMainRunnerIds: [run.runnerId] });
      expect(await deploymentAdoptionUnfinished(target.database)).toBe(false);
      expect(await readFile(memory, "utf8")).toBe("remember\n");
      expect(await readlink(placedLink)).toBe("MEMORY.md");
      expect(
        (
          await loadOrCreateCredentialKey({ dataDirectory: destination.config.dataDirectory })
        ).equals(credentialKey),
      ).toBe(true);
      expect(
        (await readdir(destination.config.dataDirectory)).filter((name) => name.startsWith(".")),
      ).toEqual([]);
      await destination.close();
      await source.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs * 2,
);

it(
  "adopts into an Agent home it can only fill, never replace (a Cloud Computer's volume), and takes back only its contents",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-mounted-")));
    // Its parent cannot be written and so the folder cannot be renamed, removed or given a
    // sibling, as with a mount point. (Root ignores the mode; elsewhere this is the proof.)
    const parent = join(scratch, "volume-parent");
    try {
      const bin = await postgresTools(scratch);
      const { run, source } = await seedSource(bin, "change");
      const archivePath = join(scratch, "home.osarchive");
      await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: source.config.personal!.agentHome,
      });
      const whole = await readFile(archivePath);
      const cut = join(scratch, "cut.osarchive");
      await writeFile(cut, whole.subarray(0, sealedFrames(whole).frames.at(-1)!.start));
      const agentHome = join(parent, "workspaces");
      await mkdir(agentHome, { recursive: true, mode: 0o700 });
      const folder = (await stat(agentHome)).ino;
      await chmod(parent, 0o555);

      const target = await emptyDatabase();
      const destination = await computer("mounted", target.url, bin);
      await expect(
        adoptDeployment(destination.config, sealedFile(cut), { agentHome }),
      ).rejects.toThrow();
      expect(await readdir(agentHome)).toEqual([]);

      // Interrupted after everything was placed: a retry empties the folder and starts over.
      await expect(
        adoptDeployment(destination.config, sealedFile(archivePath), {
          agentHome,
          promoteRunnerId: createId("runner"),
        }),
      ).rejects.toThrow(/not one of the owner's computers/u);
      expect(await readdir(agentHome)).toEqual(["MEMORY.md"]);
      await adoptDeployment(destination.config, sealedFile(archivePath), {
        agentHome,
      });
      expect(await readdir(agentHome)).toEqual(["MEMORY.md"]);
      expect(await readFile(join(agentHome, "MEMORY.md"), "utf8")).toBe("remember\n");
      expect((await stat(agentHome)).ino).toBe(folder);
      await destination.close();
      await source.close();
    } finally {
      await chmod(parent, 0o700).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs * 2,
);

it(
  "never removes what the person put in a folder it adopts into, and says what to move",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-theirs-")));
    try {
      const bin = await postgresTools(scratch);
      const { run, source } = await seedSource(bin, "change");
      // Enough that the archive is many chunks, so its manifest arrives before its last one.
      await writeFile(
        join(source.config.personal!.agentHome, "noise.bin"),
        randomBytes(512 * 1024),
      );
      const archivePath = join(scratch, "home.osarchive");
      await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: source.config.personal!.agentHome,
      });
      const target = await emptyDatabase();
      const destination = await computer("theirs", target.url, bin);
      const agentHome = destination.config.personal!.agentHome;
      const theirs = join(agentHome, "notes.txt");
      const memory = join(agentHome, "MEMORY.md");
      const ownFile =
        /Opensteer didn't put .+ there\. Move it to another folder, then try again\./u;

      // The person saves a file while the archive downloads: nothing is placed beside it, and the
      // adoption (which would also have failed after placing) stops naming it.
      const whileDownloading = {
        sealed: Readable.from(
          (async function* () {
            const whole = await readFile(archivePath);
            const last = sealedFrames(whole).frames.at(-1)!.start;
            yield whole.subarray(0, last);
            // Once the adoption checked the folder and is staging into it, before it ends.
            await vi.waitFor(
              async () =>
                expect(
                  (await readdir(agentHome)).some((name) => name.startsWith(".adopting-")),
                ).toBe(true),
              { timeout: 120_000, interval: 50 },
            );
            await writeFile(theirs, "mine\n");
            yield whole.subarray(last);
          })(),
        ),
        dataKey,
      };
      await expect(
        adoptDeployment(destination.config, whileDownloading, {
          promoteRunnerId: createId("runner"),
        }),
      ).rejects.toThrow(ownFile);
      expect(await readFile(theirs, "utf8")).toBe("mine\n");
      // A retry takes back only what it placed, and the person's file still stops it.
      await expect(
        adoptDeployment(destination.config, sealedFile(archivePath), {}),
      ).rejects.toThrow(ownFile);
      expect(await readFile(theirs, "utf8")).toBe("mine\n");
      await rm(theirs);

      // Interrupted after everything was placed, then the person saves a file and replaces one
      // the adoption placed: the retry removes neither, nor anything else.
      await expect(
        adoptDeployment(destination.config, sealedFile(archivePath), {
          promoteRunnerId: createId("runner"),
        }),
      ).rejects.toThrow(/not one of the owner's computers/u);
      await writeFile(theirs, "mine\n");
      // Written beside it first, so it is a different file, never the placed one's inode reused.
      await writeFile(`${memory}.new`, "my own memory\n");
      await rename(`${memory}.new`, memory);
      await expect(
        adoptDeployment(destination.config, sealedFile(archivePath), {}),
      ).rejects.toThrow(ownFile);
      expect(await readFile(theirs, "utf8")).toBe("mine\n");
      expect(await readFile(memory, "utf8")).toBe("my own memory\n");
      await rm(memory);
      await expect(
        adoptDeployment(destination.config, sealedFile(archivePath), {}),
      ).rejects.toThrow(ownFile);
      expect(await readFile(theirs, "utf8")).toBe("mine\n");

      // Once the person moved their file away, the same archive completes.
      await rm(theirs);
      await adoptDeployment(destination.config, sealedFile(archivePath), {});
      expect(await readFile(memory, "utf8")).toBe("remember\n");
      await destination.close();
      await source.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs * 2,
);

it(
  "preserves files added inside placed directories, sibling files beside failed staging ancestors, and concurrent destination files, then completes once moved",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-safe-placement-")));
    try {
      const bin = await postgresTools(scratch);
      const { run, source } = await seedSource(bin, "change");
      const sourceAgentHome = source.config.personal!.agentHome;
      await mkdir(join(sourceAgentHome, "projects"), { recursive: true });
      await writeFile(join(sourceAgentHome, "projects", "plan.md"), "archived-plan\n");
      await writeFile(join(sourceAgentHome, "noise.bin"), randomBytes(512 * 1024));
      const archivePath = join(scratch, "home.osarchive");
      await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: sourceAgentHome,
      });
      const ownFile =
        /Opensteer didn't put .+ there\. Move it to another folder, then try again\./u;

      // 1. A document added inside a placed directory survives retry; once moved, retry completes.
      {
        const target = await emptyDatabase();
        const destination = await computer("inside-dir", target.url, bin);
        const agentHome = destination.config.personal!.agentHome;
        await expect(
          adoptDeployment(destination.config, sealedFile(archivePath), {
            promoteRunnerId: createId("runner"),
          }),
        ).rejects.toThrow(/not one of the owner's computers/u);
        const addedInside = join(agentHome, "projects", "my-draft.md");
        await writeFile(addedInside, "keep-me\n");
        await expect(
          adoptDeployment(destination.config, sealedFile(archivePath), {}),
        ).rejects.toThrow(ownFile);
        expect(await readFile(addedInside, "utf8")).toBe("keep-me\n");
        expect(await readFile(join(agentHome, "projects", "plan.md"), "utf8")).toBe(
          "archived-plan\n",
        );
        await rm(addedInside);
        await adoptDeployment(destination.config, sealedFile(archivePath), {});
        expect((await readdir(join(agentHome, "projects"))).sort()).toEqual(["plan.md"]);
        expect(await readFile(join(agentHome, "projects", "plan.md"), "utf8")).toBe(
          "archived-plan\n",
        );
        expect(await readFile(join(agentHome, "MEMORY.md"), "utf8")).toBe("remember\n");
        await destination.close();
      }

      // 2. A sibling file created beside a newly-created staging ancestor survives a failed unpack.
      {
        const target = await emptyDatabase();
        const destination = await computer("ancestor-sibling", target.url, bin);
        const ancestor = join(destination.directory, "fresh-parent");
        const nestedAgentHome = join(ancestor, "nested", "agent-home");
        const sibling = join(ancestor, "sibling.txt");
        const whole = await readFile(archivePath);
        const last = sealedFrames(whole).frames.at(-1)!.start;
        const cutWithSibling = {
          sealed: Readable.from(
            (async function* () {
              yield whole.subarray(0, last);
              await vi.waitFor(
                async () =>
                  expect(
                    (await readdir(nestedAgentHome).catch(() => [])).some((name) =>
                      name.startsWith(".adopting-"),
                    ),
                  ).toBe(true),
                { timeout: 120_000, interval: 50 },
              );
              await writeFile(sibling, "sibling-must-survive\n");
              // Truncate so unpack fails before authentication finishes.
            })(),
          ),
          dataKey,
        };
        await expect(
          adoptDeployment(destination.config, cutWithSibling, {
            agentHome: nestedAgentHome,
          }),
        ).rejects.toThrow();
        expect(await readFile(sibling, "utf8")).toBe("sibling-must-survive\n");
        // Retry with the complete archive succeeds while the sibling outside agent-home stays put.
        await adoptDeployment(destination.config, sealedFile(archivePath), {
          agentHome: nestedAgentHome,
        });
        expect(await readFile(sibling, "utf8")).toBe("sibling-must-survive\n");
        expect(await readFile(join(nestedAgentHome, "MEMORY.md"), "utf8")).toBe("remember\n");
        expect(await readFile(join(nestedAgentHome, "projects", "plan.md"), "utf8")).toBe(
          "archived-plan\n",
        );
        await destination.close();
      }

      // 3. A regular file created at a destination between the absence check and placement is not
      //    overwritten; moving it away lets the retry complete with every archived file once.
      {
        const target = await emptyDatabase();
        const racingBin = join(scratch, "racing-bin");
        await mkdir(racingBin);
        const destination = await computer("race-file", target.url, racingBin);
        const agentHome = destination.config.personal!.agentHome;
        const racedMemory = join(agentHome, "MEMORY.md");
        const injectFlag = join(scratch, "inject-race-once");
        await writeFile(injectFlag, "1");
        await writeFile(
          join(racingBin, "pg_dump"),
          `#!/bin/sh\nexec "${join(bin, "pg_dump")}" "$@"\n`,
          { mode: 0o700 },
        );
        // Inject the conflicting file during pg_restore: strictly after verifyTargetTree and
        // strictly before placeTree links files into place.
        await writeFile(
          join(racingBin, "pg_restore"),
          `#!/bin/sh\nif [ -f "${injectFlag}" ]; then rm -f "${injectFlag}"; printf 'concurrent-user-file\\n' > "${racedMemory}"; fi\nexec "${join(bin, "pg_restore")}" "$@"\n`,
          { mode: 0o700 },
        );
        await expect(
          adoptDeployment(destination.config, sealedFile(archivePath), {}),
        ).rejects.toThrow(ownFile);
        expect(await readFile(racedMemory, "utf8")).toBe("concurrent-user-file\n");
        // Retrying before the person moves the file still refuses without touching it.
        await expect(
          adoptDeployment(destination.config, sealedFile(archivePath), {}),
        ).rejects.toThrow(ownFile);
        expect(await readFile(racedMemory, "utf8")).toBe("concurrent-user-file\n");
        // Once moved away, retry completes with every archived file present once.
        await rm(racedMemory);
        await adoptDeployment(destination.config, sealedFile(archivePath), {});
        expect(await readFile(racedMemory, "utf8")).toBe("remember\n");
        expect((await readdir(agentHome)).sort()).toEqual(["MEMORY.md", "noise.bin", "projects"]);
        expect((await readdir(join(agentHome, "projects"))).sort()).toEqual(["plan.md"]);
        await destination.close();
      }

      await source.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs * 3,
);

it(
  "adopts an archive with a read-only Agent home root and nested read-only directories",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-ro-root-")));
    const restoreWritable: string[] = [];
    try {
      const bin = await postgresTools(scratch);
      const { run, source } = await seedSource(bin, "change");
      const sourceAgentHome = source.config.personal!.agentHome;
      const readonlyDir = join(sourceAgentHome, "readonly");
      const nestedDir = join(readonlyDir, "nested");
      await mkdir(nestedDir, { recursive: true });
      // A private service umask can narrow writeFile's mode to 0400.
      await writeFile(join(readonlyDir, "top.txt"), "top\n");
      await writeFile(join(nestedDir, "deep.txt"), "deep\n");
      await chmod(join(readonlyDir, "top.txt"), 0o444);
      await chmod(join(nestedDir, "deep.txt"), 0o444);
      await chmod(nestedDir, 0o555);
      await chmod(readonlyDir, 0o555);
      await chmod(sourceAgentHome, 0o555);
      restoreWritable.push(sourceAgentHome, readonlyDir, nestedDir);

      const archivePath = join(scratch, "readonly.osarchive");
      await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: sourceAgentHome,
      });

      const target = await emptyDatabase();
      const destination = await computer("ro-target", target.url, bin);
      const targetAgentHome = destination.config.personal!.agentHome;
      restoreWritable.push(
        targetAgentHome,
        join(targetAgentHome, "readonly"),
        join(targetAgentHome, "readonly", "nested"),
      );

      const adopted = await adoptDeployment(destination.config, sealedFile(archivePath), {});
      expect(adopted.adoption.epoch).toBe(2);
      expect(await readFile(join(targetAgentHome, "MEMORY.md"), "utf8")).toBe("remember\n");
      expect(await readFile(join(targetAgentHome, "readonly", "top.txt"), "utf8")).toBe("top\n");
      expect(await readFile(join(targetAgentHome, "readonly", "nested", "deep.txt"), "utf8")).toBe(
        "deep\n",
      );
      expect((await stat(targetAgentHome)).mode & 0o777).toBe(0o555);
      expect((await stat(join(targetAgentHome, "readonly"))).mode & 0o777).toBe(0o555);
      expect((await stat(join(targetAgentHome, "readonly", "nested"))).mode & 0o777).toBe(0o555);
      expect(
        (await stat(join(targetAgentHome, "readonly", "nested", "deep.txt"))).mode & 0o777,
      ).toBe(0o444);

      for (const dir of restoreWritable) await chmod(dir, 0o700).catch(() => undefined);
      await destination.close();
      await source.close();
    } finally {
      for (const dir of restoreWritable) await chmod(dir, 0o700).catch(() => undefined);
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

/** The same tools, with a pg_restore that leaves a mark each time it starts. */
async function watchedTools(bin: string, directory: string) {
  const watched = join(directory, "watched-bin");
  const mark = join(directory, "pg_restore-ran");
  await mkdir(watched);
  await writeFile(join(watched, "pg_dump"), `#!/bin/sh\nexec "${join(bin, "pg_dump")}" "$@"\n`);
  await writeFile(
    join(watched, "pg_restore"),
    `#!/bin/sh\necho ran >> "${mark}"\nexec "${join(bin, "pg_restore")}" "$@"\n`,
  );
  await chmod(join(watched, "pg_dump"), 0o700);
  await chmod(join(watched, "pg_restore"), 0o700);
  return {
    bin: watched,
    ran: () =>
      readFile(mark, "utf8").then(
        () => true,
        () => false,
      ),
  };
}

/** Each chunk frame of a sealed archive, after its header. */
function sealedFrames(sealed: Buffer) {
  let offset = 8 + 1 + 4 + 32;
  for (let field = 0; field < 2; field += 1) offset += 2 + sealed.readUInt16BE(offset);
  const headerEnd = offset;
  const frames: { start: number; end: number }[] = [];
  while (offset < sealed.length) {
    const end = offset + 5 + sealed.readUInt32BE(offset + 1) + 16;
    frames.push({ start: offset, end });
    offset = end;
  }
  return { headerEnd, frames };
}

it(
  "refuses an altered, cut or reordered sealed archive before pg_restore runs, placing nothing",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-tamper-")));
    try {
      const tools = await watchedTools(await postgresTools(scratch), scratch);
      const { run, source } = await seedSource(tools.bin, "change");
      // Enough that the archive is many chunks.
      await writeFile(
        join(source.config.personal!.agentHome, "noise.bin"),
        randomBytes(512 * 1024),
      );
      const archivePath = join(scratch, "home.osarchive");
      await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: source.config.personal!.agentHome,
      });
      const whole = await readFile(archivePath);
      const { headerEnd, frames } = sealedFrames(whole);
      expect(frames.length).toBeGreaterThanOrEqual(4);
      const flip = (offset: number) => {
        const copy = Buffer.from(whole);
        copy[offset]! ^= 0x01;
        return copy;
      };
      const middle = frames[Math.floor(frames.length / 2)]!;
      const last = frames.at(-1)!;
      const variants: [string, Buffer][] = [
        ["a header bit", flip(20)],
        // The manifest is the first bytes of the first chunk.
        ["a manifest bit", flip(frames[0]!.start + 5 + 100)],
        ["a middle chunk bit", flip(middle.start + 5 + 10)],
        ["a last chunk bit", flip(last.end - 20)],
        ["a cut at a chunk boundary", whole.subarray(0, last.start)],
        ["a cut inside the last chunk", whole.subarray(0, last.end - 1)],
        [
          "two chunks swapped",
          Buffer.concat([
            whole.subarray(0, frames[1]!.start),
            whole.subarray(frames[2]!.start, frames[2]!.end),
            whole.subarray(frames[1]!.start, frames[1]!.end),
            whole.subarray(frames[3]!.start),
          ]),
        ],
      ];
      expect(headerEnd).toBe(frames[0]!.start);
      for (const [name, bytes] of variants) {
        const target = await emptyDatabase();
        const destination = await computer("tampered", target.url, tools.bin);
        const path = join(scratch, `${name.replaceAll(" ", "-")}.osarchive`);
        await writeFile(path, bytes);
        await expect(
          adoptDeployment(destination.config, sealedFile(path), {}),
          name,
        ).rejects.toThrow();
        expect(await tools.ran(), name).toBe(false);
        expect(await readdir(destination.config.dataDirectory).catch(() => []), name).toEqual([
          "host-instance.json",
        ]);
        await expect(readdir(destination.config.personal!.agentHome), name).rejects.toThrow(
          /ENOENT/u,
        );
        expect((await readdir(destination.directory)).sort(), name).toEqual(["data"]);
        await destination.close();
      }

      // The same archive, untouched, goes through.
      const target = await emptyDatabase();
      const destination = await computer("intact", target.url, tools.bin);
      await adoptDeployment(destination.config, sealedFile(archivePath), {});
      expect(await tools.ran()).toBe(true);
      await destination.close();
      await source.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs * 2,
);

/** A made-up manifest for an archive that is refused before its database is read. */
async function plainManifest(database: Kysely<DatabaseSchema>): Promise<ArchiveManifest> {
  // Match the receiving server so the archive reaches the refusal each test exercises.
  const result = await sql<{
    major: number;
  }>`select current_setting('server_version_num')::int / 10000 as major`.execute(database);
  return {
    format: 1,
    deploymentId: createId("deployment"),
    archiveId: `arc_${randomUUID()}`,
    createdAt: new Date().toISOString(),
    quiesced: true,
    source: {
      hostInstanceId: createId("hostInstance"),
      epoch: 1,
      shape: { kind: "personal" },
      hostVersion: "99.0.0",
      verificationKeys: [
        {
          algorithm: "Ed25519",
          spki: generateKeyPairSync("ed25519")
            .publicKey.export({ format: "der", type: "spki" })
            .toString("base64url"),
        },
      ],
    },
    trees: [],
    database: {
      postgresMajor: result.rows[0]!.major,
      latestMigration: "0003_browser_source_binding",
    },
  };
}

function plainArchiveInput(dump: string, spool: string) {
  return {
    databaseDumpPath: dump,
    trees: [],
    credentialKey: Buffer.alloc(32, 1),
    spoolDirectory: spool,
  };
}

it.each([
  ["an earlier version wrote as one list", (lines: string[]) => `[${lines.join(",")}]`],
  ["a power cut left without its end", (lines: string[]) => `${lines.join("\n")}\n{"kind":"fi`],
] as const)(
  "goes on after a journal that %s",
  async (_journal, written) => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-journal-")));
    try {
      const bin = await postgresTools(scratch);
      const { run, source } = await seedSource(bin, "change");
      const home = source.config.personal!.agentHome;
      await mkdir(join(home, "many", "deep"), { recursive: true });
      for (let at = 0; at < 30; at += 1)
        await writeFile(join(home, "many", at % 2 ? "deep" : "", `${at}`), `${at}\n`);
      await symlink("many/deep", join(home, "short"));
      const archivePath = join(scratch, "home.osarchive");
      const { manifest } = await exportSealed(source.config, archivePath, run.deploymentId, {
        quiesced: true,
        agentHome: home,
      });
      const target = await emptyDatabase();
      const destination = await computer("journal", target.url, bin);
      // Everything is in its place already when this one fails.
      await expect(
        adoptDeployment(destination.config, sealedFile(archivePath), {
          promoteRunnerId: createId("runner"),
        }),
      ).rejects.toThrow(/not one of the owner's computers/u);
      const journal = join(
        destination.config.dataDirectory,
        `.adoption-${manifest.archiveId}`,
        "placed.json",
      );
      const lines = (await readFile(journal, "utf8")).split("\n").filter((line) => line !== "");
      expect(lines.length).toBeGreaterThan(30);
      await writeFile(journal, written(lines), { mode: 0o600 });
      // One had been written down and was not placed yet.
      const moved = destination.config.personal!.agentHome;
      await rm(join(moved, "many", "deep", "7"));
      await adoptDeployment(destination.config, sealedFile(archivePath), {});
      for (let at = 0; at < 30; at += 1)
        expect(await readFile(join(moved, "many", at % 2 ? "deep" : "", `${at}`), "utf8")).toBe(
          `${at}\n`,
        );
      expect(await readlink(join(moved, "short"))).toBe("many/deep");
      expect((await readdir(moved)).some((name) => name.startsWith(".adopting-"))).toBe(false);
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
    const current = await plainManifest(target.database);
    const manifest: ArchiveManifest = {
      ...current,
      database: { ...current.database, latestMigration: "9999_from_the_future" },
    };
    const archivePath = join(scratch, "newer.osarchive");
    await packArchive(
      { ...plainArchiveInput(dump, scratch), manifest },
      createWriteStream(archivePath, { flags: "wx" }),
    );
    const error = await adoptDeployment(
      destination.config,
      { unauthenticatedPlain: createReadStream(archivePath) },
      {},
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DeploymentArchiveNeedsUpdateError);
    expect((error as Error).message).toMatch(/^Update Opensteer on this computer\./u);
    expect(await databaseIsEmpty(target.database)).toBe(true);
    await destination.close();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

it("refuses an archive made while Opensteer was running, writing nothing", async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-live-")));
  try {
    const target = await emptyDatabase();
    const destination = await computer("live", target.url, scratch);
    const dump = join(scratch, "database.dump");
    await writeFile(dump, "not read");
    const archivePath = join(scratch, "live.osarchive");
    await packArchive(
      {
        ...plainArchiveInput(dump, scratch),
        manifest: { ...(await plainManifest(target.database)), quiesced: false },
      },
      createWriteStream(archivePath, { flags: "wx" }),
    );
    await expect(
      adoptDeployment(
        destination.config,
        { unauthenticatedPlain: createReadStream(archivePath) },
        {},
      ),
    ).rejects.toThrow(/can't be used to move Opensteer/u);
    expect(await databaseIsEmpty(target.database)).toBe(true);
    await destination.close();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

it("refuses a work folder it did not make on a fresh attempt, and deletes nothing in it", async () => {
  for (const leftover of ["notes.txt", "database.dump"]) {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-work-")));
    try {
      const target = await emptyDatabase();
      const destination = await computer("work", target.url, scratch);
      const dump = join(scratch, "database.dump");
      await writeFile(dump, "not read");
      const trees = [];
      for (const root of archiveTreeRoots) {
        const directory = join(scratch, "trees", root);
        await mkdir(directory, { recursive: true });
        trees.push({ root, directory });
      }
      const manifest: ArchiveManifest = {
        ...(await plainManifest(target.database)),
        trees: [...archiveTreeRoots],
      };
      const archivePath = join(scratch, "work.osarchive");
      await packArchive(
        { ...plainArchiveInput(dump, scratch), manifest, trees },
        createWriteStream(archivePath, { flags: "wx" }),
      );
      // Another attempt's, or anyone's, folder where this attempt keeps its work.
      const work = join(destination.config.dataDirectory, `.adoption-${manifest.archiveId}`);
      await mkdir(work, { recursive: true });
      await writeFile(join(work, leftover), "someone else's\n");
      await writeFile(join(work, "placed.json"), "[]\n");
      const error = await adoptDeployment(
        destination.config,
        { unauthenticatedPlain: createReadStream(archivePath) },
        {},
      ).catch((caught: unknown) => caught);
      expect((error as Error).message).toBe(
        `Opensteer didn't put ${work} there. Move it to another folder, then try again.`,
      );
      expect(await readFile(join(work, leftover), "utf8")).toBe("someone else's\n");
      expect(await readFile(join(work, "placed.json"), "utf8")).toBe("[]\n");
      // Nor named as started, so no later attempt resumes into it.
      expect(await deploymentAdoptionUnfinished(target.database)).toBe(false);
      expect(await databaseIsEmpty(target.database)).toBe(true);
      await destination.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

it("holds the lock a Host takes to start, from its first check until it ends", async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-authority-")));
  try {
    const target = await emptyDatabase();
    const destination = await computer("authority", target.url, scratch);
    // A Host already owns this database: adoption refuses before it checks anything.
    const host = await acquireDeploymentAuthorityLease(target.database);
    await expect(
      adoptDeployment(destination.config, { unauthenticatedPlain: Readable.from([]) }, {}),
    ).rejects.toThrow(/Another Host process already owns/u);
    await host.close();

    // While an adoption is reading its archive, a Host cannot start on the database.
    const archive = new PassThrough();
    // The adoption may not be reading yet when the archive stops; its own refusal is asserted.
    archive.on("error", () => undefined);
    const adopting = adoptDeployment(
      destination.config,
      { unauthenticatedPlain: archive },
      {},
    ).catch((error: unknown) => error);
    // Wait, without taking it, until the adoption holds the lock; then a Host start is refused.
    await vi.waitFor(
      async () => {
        const held = await sql<{ count: string }>`
          select count(*)::text as count from pg_locks
          where locktype = 'advisory' and granted and database = (
            select oid from pg_database where datname = current_database())
        `.execute(target.database);
        expect(held.rows[0]?.count).not.toBe("0");
      },
      { timeout: 60_000, interval: 50 },
    );
    await expect(acquireDeploymentAuthorityLease(target.database)).rejects.toThrow(
      /Another Host process already owns/u,
    );
    archive.destroy(new Error("the archive stopped"));
    expect(await adopting).toBeInstanceOf(Error);
    // Once the adoption ends, the lock is free again.
    await (await acquireDeploymentAuthorityLease(target.database)).close();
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
      const address = { mode: "connect" as const, routeOrigin: "https://connect.example" };
      await fixture.database
        .updateTable("personalRemoteAccess")
        .set({ ...address, generation: 4 })
        .execute();

      const archivePath = join(scratch, "sealed.osarchive");
      await exportDeployment(source.config, createWriteStream(archivePath, { flags: "wx" }), {
        quiesced: true,
        agentHome: source.config.personal!.agentHome,
      });

      const tokenSecret = "tok_never_log_me_12345";
      const looseTokenFile = join(scratch, "loose.token");
      await writeFile(looseTokenFile, `${tokenSecret}\n`, { mode: 0o600 });
      // Even under umask 0077 this fixture must be too broad to accept.
      await chmod(looseTokenFile, 0o644);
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
            "--unauthenticated-plain-archive",
            "--transfer-id",
            "trf_source",
            "--completion-token-file",
            looseTokenFile,
            "--from-epoch",
            "1",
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
            "--unauthenticated-plain-archive",
            "--transfer-id",
            "trf_source",
            "--completion-token-file",
            privateTokenFile,
            "--from-epoch",
            "1",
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
      // The Account ended the source's route under its number: the same address needs the next one.
      expect(
        await target.database
          .selectFrom("personalRemoteAccess")
          .select(["mode", "routeOrigin", "generation"])
          .executeTakeFirstOrThrow(),
      ).toEqual({ ...address, generation: "5" });

      await source.close();
      await destination.close();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

it(
  "writes a move's archive and the owner's download on a running Mac Host whose credential key the desktop handed over",
  async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "opensteer-mac-key-export-")));
    try {
      const bin = await postgresTools(scratch);
      const clone = await cloneTestDatabase("host");
      const dataDirectory = join(scratch, "data");
      const agentHome = join(scratch, "agent-home");
      await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
      await mkdir(agentHome, { recursive: true, mode: 0o700 });
      await writeFile(join(agentHome, "NOTE.md"), "mac note\n");

      const credentialKey = randomBytes(32);
      const port = await freePort();
      const base = privateMachineHostConfig(port, dataDirectory, clone.url);
      const config: HostConfig = {
        ...base,
        credentialKey: credentialKey.toString("base64url"),
        credentialKeyPath: personalCredentialKeySource,
        mainComputer: "mac",
        postgresBinDirectory: bin,
        personal: { ...base.personal!, agentHome },
      };

      // Seed an active Account link so the runtime's lease keeper runs and a move can begin.
      const setupDb = ofNoCompany(
        createDatabase({
          connectionString: clone.url,
          applicationName: "opensteer-mac-key-export-setup",
          maxConnections: 1,
        }),
      );
      try {
        const now = new Date();
        await setupDb
          .insertInto("personalRemoteAccountLink")
          .values({
            singletonKey: "opensteer-account",
            challengeId: "chl_mac",
            grantId: "grt_mac",
            issuer: "https://account.example",
            hostCredential: "cred_mac_host",
            linkGeneration: "1",
            state: "active",
            subject: "acc_owner",
            linkedAt: now,
            updatedAt: now,
          })
          .execute();
      } finally {
        await setupDb.destroy();
      }

      const transferId = "dtr_mac_1";
      let purchased = false;
      let begun: unknown = null;
      let offered: HostTransferCopyRequest | null = null;
      let ready: {
        readonly dataKey: string;
        readonly downloadToken: string;
        readonly sizeBytes: number;
        readonly manifest: { readonly archiveId: string; readonly quiesced: boolean };
      } | null = null;
      const accountControlFetch: typeof globalThis.fetch = async (input, init) => {
        const url = new URL(
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        );
        const answer = (body: unknown) =>
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        if (url.pathname === "/v1/host/lease") {
          return answer({
            status: "current",
            epoch: 1,
            leaseSeconds: 3600,
            leaseGeneration: 1,
            ...(!begun
              ? {
                  waitingCloudComputer: {
                    computerId: "cc_1",
                    name: "Cloud Computer",
                    ...(purchased ? { copyAhead: true } : {}),
                  },
                }
              : {}),
            transfer: begun
              ? {
                  transferId,
                  kind: "change",
                  state: ready ? "ready" : "preparing",
                  target: { kind: "cloud-computer", computerId: "cc_1" },
                }
              : null,
          });
        }
        if (url.pathname === "/v1/host/transfers" && init?.method === "POST") {
          begun = JSON.parse(String(init.body));
          return answer({ transferId, state: "preparing" });
        }
        if (url.pathname === hostTransferCopyPath(transferId) && init?.method === "POST") {
          offered = HostTransferCopyRequestSchema.parse(JSON.parse(String(init.body)));
          return new Response(null, { status: 204 });
        }
        if (
          url.pathname === `/v1/host/transfers/${transferId}/archive` &&
          init?.method === "POST"
        ) {
          ready = JSON.parse(String(init.body)) as NonNullable<typeof ready>;
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ error: "unexpected" }), { status: 404 });
      };

      // Do not depend on whether the Mac running this test is plugged in.
      const start = vi.spyOn(MainComputerLeaseKeeper.prototype, "start");
      const monitor = vi.spyOn(power, "copyPauseMonitor").mockReturnValue(async () => null);
      let lease: MainComputerLeaseKeeper;
      const runtime = await createHostRuntime(config, { accountControlFetch }).finally(() => {
        lease = start.mock.contexts[0] as MainComputerLeaseKeeper;
        start.mockRestore();
        monitor.mockRestore();
      });
      try {
        // 1. Owner archive download (POST /maintenance/v1/archive) exports with the in-memory key.
        const ownerHeaders = await claimPrivateMachineOwner(runtime, config);
        const owner = await runtime.store.database
          .selectFrom("users")
          .select("id")
          .executeTakeFirstOrThrow();
        const { id: deploymentId } = await runtime.store.database
          .selectFrom("deployments")
          .select("id")
          .executeTakeFirstOrThrow();
        await seedPersonalOwnerResources(runtime.store.database, {
          deploymentId,
          userId: owner.id,
          path: agentHome,
        });
        const move = {
          type: "mainComputer.change.start",
          idempotencyKey: "move-to-cloud",
          target: { kind: "cloud-computer", computerId: "cc_1" },
        };
        const token = {
          type: "connection.token.create",
          idempotencyKey: "direct-access",
          label: "Test agent",
          accessMode: "approval-required",
          grant: { scope: "everything" },
        };
        const created = await runtime.app.inject({
          method: "POST",
          url: "/v1/rpc/commands.dispatch",
          headers: ownerHeaders,
          payload: token,
        });
        expect(created.statusCode).toBe(200);
        expect(created.json().data.type).toBe("connection.token.create");
        const { cookie, origin, ...version } = ownerHeaders;
        for (const payload of [undefined, move, token]) {
          for (const headers of [
            { ...version, origin },
            { ...version, origin, authorization: `Bearer ${created.json().data.token}` },
            { ...version, cookie },
            { ...version, cookie, origin: "https://other.invalid" },
          ]) {
            const denied = await runtime.app.inject({
              method: "POST",
              headers,
              ...(payload
                ? { url: "/v1/rpc/commands.dispatch", payload }
                : { url: "/maintenance/v1/archive" }),
            });
            expect([401, 403]).toContain(denied.statusCode);
          }
        }
        expect(begun).toBeNull();
        const download = await runtime.app.inject({
          method: "POST",
          url: "/maintenance/v1/archive",
          headers: ownerHeaders,
        });
        expect(download.statusCode).toBe(200);
        const downloadStage = join(scratch, "download-stage");
        await mkdir(downloadStage, { recursive: true });
        const unpackedDownload = await unpackArchive(
          { unauthenticatedPlain: Readable.from([download.rawPayload]) },
          async () => ({
            databaseDumpPath: join(downloadStage, "database.dump"),
            trees: {
              "host/plugins": join(downloadStage, "plugins"),
              "host/attachments": join(downloadStage, "attachments"),
              "host/apps": join(downloadStage, "apps"),
              "host/media-blobs": join(downloadStage, "media-blobs"),
              "host/output-images": join(downloadStage, "output-images"),
              "host/ui-builds": join(downloadStage, "ui-builds"),
              "agent-home": join(downloadStage, "agent-home"),
            },
          }),
        );
        expect(unpackedDownload.credentialKey.equals(credentialKey)).toBe(true);

        // 2. A move offers its files first, for the two computers it moves to; then it writes its
        // sealed archive here, with the same key, and serves it to the one that takes the Home:
        // only with the download token it told the Account.
        await runtime.app.listen({ host: "127.0.0.1", port });
        // A waiting computer and even a full owner export are not consent to upload anything.
        expect(begun).toBeNull();
        expect((await readMainComputer(runtime.store.database))?.waitingCloudComputerId).toBe(
          "cc_1",
        );
        purchased = true;
        await lease!.renewNow();
        await vi.waitFor(() => expect(offered).not.toBeNull(), { timeout: 10_000 });
        expect((await readMainComputer(runtime.store.database))?.sealedAt).toBeNull();
        const { archiveId, dataKey, downloadToken } = offered!;
        const copy = (name: TransferCopyName) => ({
          name,
          url: `http://127.0.0.1:${port}${transferCopyDownloadPath(transferId, name)}`,
          ...transferCopySecrets({ dataKey, downloadToken }, name),
        });
        const offer = { transferId, deploymentId, archiveId };
        const linuxHome = join(scratch, "linux", "Opensteer");
        const fetchBoth = () =>
          Promise.all([
            receiveHostCopy(join(scratch, "arrived"), { ...offer, copies: [copy("host")] }),
            arriveAgentHome(linuxHome, { ...offer, ...copy("agent-home") }),
          ]);
        // Both receivers go away when the first copy rests. No handover or installation.
        await expect(fetchBoth()).resolves.toEqual([8, 8]);
        await expect(stat(join(scratch, "arrived", archiveId, "host-database"))).rejects.toThrow(
          "ENOENT",
        );
        expect(offered).toMatchObject({ resting: true });
        expect(ready).toBeNull();
        expect((await readMainComputer(runtime.store.database))?.sealedAt).toBeNull();
        const there = agentHomeArrival(linuxHome, archiveId).directories["agent-home"];
        expect(await readFile(join(there, "NOTE.md"), "utf8")).toBe("mac note\n");
        await writeFile(join(agentHome, "NOTE.md"), "changed after the first copy\n");

        const started = await runtime.app.inject({
          method: "POST",
          url: "/v1/rpc/commands.dispatch",
          headers: { ...ownerHeaders, "content-type": "application/json" },
          payload: move,
        });
        expect(started.statusCode, started.body).toBe(200);
        await vi.waitFor(() => expect(offered).not.toHaveProperty("resting"), { timeout: 60_000 });
        expect(ready).toBeNull();
        await expect(fetchBoth()).resolves.toEqual([0, 0]);
        expect(await readFile(join(there, "NOTE.md"), "utf8")).toBe(
          "changed after the first copy\n",
        );
        await vi.waitFor(() => expect(ready).not.toBeNull(), { timeout: 60_000 });
        expect(begun).toMatchObject({ archive: "source" });
        const moved = ready!;
        expect(moved.manifest.quiesced).toBe(true);
        const file = join(dataDirectory, "main-computer-transfers", transferId, "archive");
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect((await stat(join(file, ".."))).mode & 0o777).toBe(0o700);
        const path = `/maintenance/v1/transfers/${transferId}/archive`;
        const fetched = await runtime.app.inject({
          method: "GET",
          url: path,
          headers: { authorization: `Bearer ${moved.downloadToken}` },
        });
        expect(fetched.statusCode).toBe(200);
        expect(fetched.rawPayload.byteLength).toBe(moved.sizeBytes);
        const resumed = await runtime.app.inject({
          method: "GET",
          url: path,
          headers: { authorization: `Bearer ${moved.downloadToken}`, range: "bytes=100-" },
        });
        expect(resumed.statusCode).toBe(206);
        expect(resumed.rawPayload.equals(fetched.rawPayload.subarray(100))).toBe(true);
        const refused = await runtime.app.inject({
          method: "GET",
          url: path,
          headers: { authorization: `Bearer otd_${"x".repeat(43)}` },
        });
        expect(refused.statusCode).toBe(404);
        const moveStage = join(scratch, "move-stage");
        await mkdir(moveStage, { recursive: true });
        const unpackedMove = await unpackArchive(
          {
            sealed: Readable.from([fetched.rawPayload]),
            dataKey: Buffer.from(moved.dataKey, "base64"),
          },
          async () => ({
            databaseDumpPath: join(moveStage, "database.dump"),
            trees: {
              "host/plugins": join(moveStage, "plugins"),
              "host/attachments": join(moveStage, "attachments"),
              "host/apps": join(moveStage, "apps"),
              "host/media-blobs": join(moveStage, "media-blobs"),
              "host/output-images": join(moveStage, "output-images"),
              "host/ui-builds": join(moveStage, "ui-builds"),
              "agent-home": join(moveStage, "agent-home"),
            },
          }),
        );
        expect(unpackedMove.manifest.archiveId).toBe(moved.manifest.archiveId);
        // Its database went with the files, once the move was started and not before.
        const { looks } = unpackedMove.manifest.database;
        expect(looks?.last).toBeGreaterThanOrEqual(1);
        await expect(stat(join(moveStage, "database.dump"))).rejects.toThrow("ENOENT");
        expect(
          (await readdir(join(scratch, "arrived", archiveId, "host-database"))).map(Number).sort(),
        ).toEqual(Array.from({ length: looks!.last + 1 }, (_, look) => look));
        expect(unpackedMove.credentialKey.equals(credentialKey)).toBe(true);
      } finally {
        await runtime.close();
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

it(
  "prepares a backup offline and refuses the database of a running Host",
  async () => {
    const fixture = await createStoreFixture();
    await fixture.createRunFixture("backup-offline");
    const source = await computer("backup", fixture.databaseUrl, "/unused");
    try {
      const env: NodeJS.ProcessEnv = {
        OPENSTEER_AUTH_SECRET: "identity-secret-that-is-at-least-thirty-two-bytes",
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_BIND_ADDRESS: "127.0.0.1",
        OPENSTEER_PORT: "4310",
        OPENSTEER_CANONICAL_ORIGIN: "http://127.0.0.1:4310",
        OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: "a".repeat(32),
        OPENSTEER_HOST_DATA_DIR: source.config.dataDirectory,
        OPENSTEER_DATABASE_URL: fixture.databaseUrl,

        OPENSTEER_AGENT_HOME: source.config.personal!.agentHome,
        OPENSTEER_HOSTING_ENVIRONMENT_ID: source.config.personal!.environmentId,
      };
      const prepare = () => deploymentTransferMain(["restored"], env);
      const authority = await acquireDeploymentAuthorityLease(fixture.database);
      try {
        await expect(prepare()).rejects.toThrow();
      } finally {
        await authority.close();
      }
      expect(await readMainComputer(fixture.database)).toBeUndefined();
      // A fence is a Cloud Computer's, whole, and never given to a server of the person's own.
      const credential = join(source.config.dataDirectory, "../host.credential");
      await writeFile(credential, `osc_${"c".repeat(43)}\n`, { mode: 0o600 });
      const fenced = ["restored", "--epoch", "2", "--host-credential-file", credential];
      await expect(deploymentTransferMain(fenced, env)).rejects.toThrow(/Account's fence/u);
      expect(await deploymentTransferMain(fenced.slice(0, 3), env)).toBe(2);
      const copyTime = ["--snapshot-created-at", "2026-12-24T11:54:45-08:00"];
      expect(await deploymentTransferMain(["restored", ...copyTime], env)).toBe(2);
      expect(await deploymentTransferMain([...fenced, "--snapshot-created-at", "bad"], env)).toBe(
        2,
      );
      await expect(deploymentTransferMain([...fenced, ...copyTime], env)).rejects.toThrow(
        /Account's fence/u,
      );
      expect(await readMainComputer(fixture.database)).toBeUndefined();
      expect(await prepare()).toBe(0);
      expect((await readMainComputer(fixture.database))?.restoreId).toBeTruthy();
    } finally {
      await source.close();
    }
  },
  wholeLoopMs,
);

it.each(["connect", "off"] as const)(
  "readies the copy a Mac kept of a Home that moved away: the next instance, waiting for the Account and the owner (reached by %s)",
  async (mode) => {
    const fixture = await createStoreFixture();
    const { userId, threadId } = await fixture.createRunFixture("kept-home");
    const source = await computer("kept", fixture.databaseUrl, "/unused");
    try {
      const { database } = fixture;
      // An agent had made this task, and what it left there still runs.
      const { connection: agent } = await new AgentConnectionStore(database).createToken({
        userId,
        connectionId: `mcn_${randomUUID()}`,
        label: "Kept agent",
        accessMode: "full-access",
        grant: { scope: "everything" },
        tokenHash: randomUUID(),
      });
      const running = {
        runnerBootId: "kept-boot",
        sequence: 1,
        items: [{ id: "one", kind: "command", label: "npm run dev" }],
        since: new Date().toISOString(),
      };
      await sql`update threads set origin_connection_id = ${agent.id},
        background_work = ${JSON.stringify(running)}::jsonb where id = ${threadId}`.execute(
        database,
      );
      const before = await database.selectFrom("deployments").selectAll().executeTakeFirstOrThrow();
      // As the move left it: sealed, and told that another computer took over.
      const left = {
        sealedTransferId: "dtr_away",
        sealedAt: new Date(),
        supersededAt: new Date(),
        supersededEpoch: before.epoch + 1,
      };
      await database
        .insertInto("mainComputer")
        .values({ singletonKey: "primary", change: null, ...left })
        .onConflict((conflict) => conflict.column("singletonKey").doUpdateSet(left))
        .execute();
      const token = join(source.config.dataDirectory, "../completion.token");
      const completionToken = `otc_${"k".repeat(43)}`;
      await writeFile(token, `${completionToken}\n`, { mode: 0o600 });
      const hostInstanceId = createId("hostInstance") as HostInstanceId;
      const config = {
        ...source.config,
        deploymentIdentity: { deploymentId: before.id, hostInstanceId },
      } as HostConfig;
      const reclaim = (fromEpoch: number) =>
        prepareRestoredDeployment(config, undefined, {
          transferId: "dtr_back",
          completionToken,
          fromEpoch,
          connectGeneration: 9,
        });
      const route = {
        generation: 4,
        mode,
        routeOrigin: mode === "connect" ? "https://kept.connect.test.invalid" : null,
        updatedAt: new Date(),
      };
      await database
        .insertInto("personalRemoteAccess")
        .values({ singletonKey: "personal", ...route })
        .onConflict((conflict) => conflict.column("singletonKey").doUpdateSet(route))
        .execute();
      // Not a copy of a Home that moved away: the Account is still where this one was.
      await expect(reclaim(before.epoch)).rejects.toThrow("not a copy");
      await reclaim(before.epoch + 1);
      await expect(
        database.selectFrom("deployments").selectAll().executeTakeFirstOrThrow(),
      ).resolves.toMatchObject({
        id: before.id,
        activeHostInstanceId: hostInstanceId,
        epoch: before.epoch + 2,
        canonicalOrigin: before.canonicalOrigin,
      });
      const main = await readMainComputer(database);
      expect(main).toMatchObject({
        pendingCompletionTransferId: "dtr_back",
        pendingCompletionToken: completionToken,
        sealedAt: null,
        supersededEpoch: null,
      });
      expect(main?.restoreId).toBeTruthy();
      // After every route the Opensteer had since, not only after the copy's own.
      await expect(
        database
          .selectFrom("personalRemoteAccess")
          .select(["generation", "mode"])
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ generation: "10", mode });
      await expect(
        database
          .selectFrom("deploymentPredecessors")
          .select(["hostInstanceId", "epoch"])
          .orderBy("epoch", "desc")
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ hostInstanceId: before.activeHostInstanceId, epoch: before.epoch });
      // Every agent has to sign in again. The clean-up of the next start ends nothing they left.
      await expect(fixture.store.driveConnectionCleanups()).resolves.toMatchObject({
        failures: [],
      });
      await expect(
        database
          .selectFrom("threads")
          .select("backgroundWork")
          .where("id", "=", threadId)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ backgroundWork: running });
    } finally {
      await source.close();
    }
  },
  wholeLoopMs,
);

it(
  "waits for the owner before asking the company and starting plugins, their updates and removals, hosted jobs, usage-limit recovery, following tasks and interface updates",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "restore-background-"));
    const clone = await cloneTestDatabase("host");
    const config = privateMachineHostConfig(await freePort(), directory, clone.url);
    try {
      await mkdir(config.personal!.agentHome, { recursive: true });
      const original = await createHostRuntime(config, { logger: false });
      try {
        await claimPrivateMachineOwner(original, config);
      } finally {
        await original.close();
      }
      await prepareRestoredDeployment(config);
      const starts = [
        vi.spyOn(CompanyService.prototype, "start"),
        vi.spyOn(PluginService.prototype, "start"),
        vi.spyOn(PluginHosting.prototype, "resume"),
        vi.spyOn(PluginPublisher.prototype, "finishRemovals"),
        vi.spyOn(ServerPart.prototype, "resume"),
        vi.spyOn(UsageLimitRecoveryService.prototype, "start"),
      ];
      // Whatever a Host that may work does first, and what a computer that joins wakes.
      const updates = [
        vi.spyOn(PluginUpdater.prototype, "check").mockReturnValue(),
        vi.spyOn(PluginUpdater.prototype, "wake").mockReturnValue(),
      ];
      const wakes = [
        vi.spyOn(FollowingWork.prototype, "wake"),
        vi.spyOn(UiBuildService.prototype, "wake"),
      ];
      try {
        const runtime = await createHostRuntime(config, {
          logger: false,
          pluginCatalog: { defaults: [] },
        });
        try {
          const headers = await claimPrivateMachineOwner(runtime, config);
          const restoreId = (await readMainComputer(runtime.store.database))?.restoreId;
          expect(restoreId).toBeTruthy();
          for (const start of [...starts, ...updates, ...wakes])
            expect(start).not.toHaveBeenCalled();
          const response = await runtime.app.inject({
            method: "POST",
            url: "/v1/rpc/commands.dispatch",
            headers,
            payload: {
              type: "mainComputer.restore.resume",
              restoreId,
              idempotencyKey: randomUUID(),
            },
          });
          expect(response.statusCode, response.body).toBe(200);
          await vi.waitFor(
            () => {
              for (const start of starts) expect(start).toHaveBeenCalledOnce();
              for (const started of [updates[0], ...wakes]) expect(started).toHaveBeenCalled();
            },
            { timeout: 10000 },
          );
        } finally {
          await runtime.close();
        }
      } finally {
        for (const spy of [...starts, ...updates, ...wakes]) spy.mockRestore();
      }
    } finally {
      await clone.drop();
      await rm(directory, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);

it(
  "restores a company's Home that asks the company nothing before Resume, and once after it",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "restore-company-"));
    const clone = await cloneTestDatabase("host");
    const company = await copiedCompanyServer();
    const config = privateMachineHostConfig(await freePort(), directory, clone.url);
    try {
      await mkdir(config.personal!.agentHome, { recursive: true });
      const original = await createHostRuntime(config, { logger: false });
      try {
        await claimPrivateMachineOwner(original, config);
        const { database } = original.store;
        const owner = await database.selectFrom("users").select("id").executeTakeFirstOrThrow();
        const deployment = await database
          .selectFrom("deployments")
          .select("activeHostInstanceId")
          .executeTakeFirstOrThrow();
        const key = await loadOrCreateCredentialKey({ dataDirectory: directory });
        const home = testHome({
          database,
          owner: owner.id,
          vault: new AesGcmSecretVault(new StaticEncryptionKeyProvider(new Map([[1, key]]), 1)),
        });
        home.instance = deployment.activeHostInstanceId;
        home.clock.pass(Date.now() - home.clock.wall());
        await company.rules({ name: "Acme" });
        await home.start();
        try {
          expect(await home.join(company)).toMatchObject({ joined: true });
        } finally {
          await home.service.close();
        }
      } finally {
        await original.close();
      }
      await prepareRestoredDeployment(config);
      // No lease, neither a copied nor a later one, makes it the main computer before Resume.
      const copy = createDatabase({ connectionString: config.databaseUrl });
      await expect(
        copy
          .updateTable("mainComputer")
          .set({ leaseUntil: new Date(Date.now() + 60 * 60_000), pausedAt: null })
          .execute()
          .finally(() => copy.destroy()),
      ).rejects.toMatchObject({ constraint: "main_computer_check3" });
      const before = company.seen.length;
      const asked = () => company.seen.slice(before).map(({ path }) => path);
      const load = vi.spyOn(CompanyService.prototype, "load");
      const accounts = vi.spyOn(CompanyService.prototype, "reportAccounts");
      try {
        const runtime = await createHostRuntime(config, {
          logger: false,
          company: { folder: { read: async () => ({ kind: "none" }) } },
        });
        try {
          const headers = await claimPrivateMachineOwner(runtime, config);
          const restoreId = (await readMainComputer(runtime.store.database))?.restoreId;
          expect(restoreId).toBeTruthy();
          const service = load.mock.instances[0] as CompanyService;
          await service.settled();
          expect(service.state()).toMatchObject({ name: "Acme" });
          expect(asked()).toEqual([]);
          // Nor does a pass over the company's AI accounts run.
          expect(accounts).not.toHaveBeenCalled();
          const response = await runtime.app.inject({
            method: "POST",
            url: "/v1/rpc/commands.dispatch",
            headers,
            payload: {
              type: "mainComputer.restore.resume",
              restoreId,
              idempotencyKey: randomUUID(),
            },
          });
          expect(response.statusCode, response.body).toBe(200);
          await vi.waitFor(() => expect(asked()).toEqual(["POST /check-in"]), { timeout: 10_000 });
          await vi.waitFor(() => expect(accounts).toHaveBeenCalled(), { timeout: 10_000 });
          await service.settled();
          expect(asked()).toEqual(["POST /check-in"]);
          expect(service.state()).toMatchObject({ status: "active", problem: null });
        } finally {
          await runtime.close();
        }
      } finally {
        load.mockRestore();
        accounts.mockRestore();
      }
    } finally {
      await company.close();
      await clone.drop();
      await rm(directory, { recursive: true, force: true });
    }
  },
  wholeLoopMs,
);
