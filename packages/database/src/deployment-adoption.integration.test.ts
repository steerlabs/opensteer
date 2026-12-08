import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  createId,
  runTerminationUnprovenCode,
  type AuthSessionId,
  type EnvironmentId,
  type RunnerId,
} from "@opensteer/core";
import { createDeviceSessionBindingSignature } from "@opensteer/runner-auth";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { BrowserSourceStore } from "./browser-source-store.js";
import { createDatabase } from "./connection.js";
import {
  completeDeploymentAdoption,
  deploymentTokenDerivationSalt,
} from "./deployment-adoption.js";
import {
  ensureMainComputerRow,
  recordBackupCompleted,
  writePendingBackup,
} from "./main-computer-store.js";
import { personalComputerGrant } from "./runner-store.js";
import { testRunnerDescriptor } from "./runner-fixture.test-support.js";
import { jsonValue, threadPathLinks } from "./store-primitives.js";
import {
  describeStore,
  testMessagingRunnerId,
  type StoreFixture,
} from "./store.integration.test-support.js";

/**
 * Adopts the fixture's own database as if it had just been restored from an archive made at
 * `archiveCreatedAt`: the marker an adoption begins with, then the adoption itself.
 */
async function adopt(
  f: StoreFixture,
  kind: "change" | "restore",
  options: {
    readonly archiveCreatedAt?: Date;
    readonly now?: Date;
    /** The Change is aimed at a device of this Opensteer, whose environment the target keeps. */
    readonly promote?: { readonly runnerId: RunnerId; readonly environmentId: EnvironmentId };
    readonly completion?: { readonly fromEpoch: number };
  } = {},
) {
  await sql`create table deployment_adoption_in_progress (archive_id text not null, started_at timestamptz not null default now())`.execute(
    f.database,
  );
  await sql`insert into deployment_adoption_in_progress (archive_id) values (${`arc_${randomUUID()}`})`.execute(
    f.database,
  );
  const deployment = await f.database
    .selectFrom("deployments")
    .selectAll()
    .executeTakeFirstOrThrow();
  // The adoption runs in its own process, on a connection with none of a Host's hooks.
  const database = createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 });
  try {
    return await completeDeploymentAdoption(
      database,
      {
        deploymentId: deployment.id,
        archiveCreatedAt: options.archiveCreatedAt ?? new Date(),
        kind,
        source: {
          hostInstanceId: deployment.activeHostInstanceId,
          epoch: deployment.epoch,
          verificationKeys: [{ algorithm: "Ed25519", spki: "AAAA" }],
        },
        target: {
          hostInstanceId: createId("hostInstance"),
          canonicalOrigin: "http://target.example.invalid:4310",
          deploymentShape: { kind: "personal" },
          environmentId: options.promote?.environmentId ?? createId("environment"),
        },
        ...(options.promote ? { promoteRunnerId: options.promote.runnerId } : {}),
        ...(options.completion
          ? {
              completion: {
                transferId: `dtr_${randomUUID()}`,
                completionToken: `otc_${"t".repeat(43)}`,
                ...options.completion,
              },
            }
          : {}),
        links: threadPathLinks,
      },
      options.now ?? new Date(),
    );
  } finally {
    await database.destroy();
  }
}

async function stop(f: StoreFixture, threadId: string, userId: string) {
  const input = {
    type: "thread.stop",
    idempotencyKey: `stop-${threadId}`,
    threadId,
    requestedBy: userId,
    subject: { kind: "person" },
    authoritySource: { kind: "user-session", userId },
  } as const;
  const scope = await f.store.taskStopScope(input as never);
  return f.store.stopTask(input as never, new Set(scope.threadIds));
}

async function session(f: StoreFixture, userId: string) {
  const id = createId("authSession");
  await f.database
    .insertInto("authSessions")
    .values({
      id,
      userId: userId as never,
      token: randomUUID(),
      deviceLabel: "Test",
      userAgent: null,
      ipAddress: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSeenAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
      absoluteExpiresAt: new Date(Date.now() + 1_200_000),
    })
    .execute();
  return id;
}

/** A Mac of the owner's, enrolled with a key this test holds. */
async function ownersDevice(f: StoreFixture, userId: string) {
  const keys = generateKeyPairSync("ed25519");
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const id = `ren_${randomUUID()}`;
  await f.store.createRunnerEnrollment({
    allowedModules: personalComputerGrant,
    createdBy: userId as never,
    expiresAt: new Date(Date.now() + 600_000),
    id,
    idempotencyKey: id,
    name: "Laptop",
    requestFingerprint: id,
    runnerKind: "local",
    tokenHash: `sha256:${id}`,
    preparedIdentity: { runnerId, publicKeyPem },
  });
  const descriptor = testRunnerDescriptor({
    environmentId,
    name: "Laptop",
    runnerId,
    runnerKind: "local",
  });
  await f.store.enrollRunnerConnection({
    descriptor,
    enrollmentTokenHash: `sha256:${id}`,
    publicKeyPem,
    publicKeyFingerprint: `sha256:${createHash("sha256").update(publicKeyPem).digest("base64url")}`,
  });
  const deploymentId = (
    await f.database.selectFrom("deployments").select("id").executeTakeFirstOrThrow()
  ).id;
  return {
    runnerId,
    environmentId,
    descriptor,
    /** Signed with the device's own key, or with `key` when it no longer has that one. */
    bind: (sessionId: AuthSessionId, key = keys.privateKey) => {
      const issuedAt = new Date().toISOString();
      return f.store.bindDeviceSession({
        machineId: runnerId,
        sessionId,
        userId: userId as never,
        proof: {
          issuedAt,
          signature: createDeviceSessionBindingSignature(key, {
            deploymentId,
            runnerId,
            sessionId,
            issuedAt,
          }),
        },
      });
    },
  };
}

/**
 * The fixture's main computer, holding the grant and a key the way a Mac's Home enrolls its own
 * Runner (the fixture seeds it with the agents module and a placeholder key).
 */
async function mainComputer(f: StoreFixture) {
  const runner = await f.database
    .selectFrom("runners")
    .select("id")
    .where("kind", "=", "main")
    .where("ownerKind", "=", "deployment")
    .executeTakeFirstOrThrow();
  const publicKeyPem = generateKeyPairSync("ed25519")
    .publicKey.export({ format: "pem", type: "spki" })
    .toString();
  await f.database
    .updateTable("runners")
    .set({ allowedModules: jsonValue(personalComputerGrant), publicKeyPem })
    .where("id", "=", runner.id)
    .execute();
  const environment = await f.database
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", runner.id)
    .executeTakeFirstOrThrow();
  return { runnerId: runner.id, environmentId: environment.id, publicKeyPem };
}

/** The Runner's own device row: its id, owner, switches and allowed list. */
function selfDevice(f: StoreFixture, runnerId: RunnerId) {
  return f.database
    .selectFrom("devices")
    .innerJoin("deviceDrivers", "deviceDrivers.deviceId", "devices.id")
    .select([
      "devices.id",
      "devices.kind",
      "devices.ownerKind",
      "devices.ownerUserId",
      "devices.accessPolicy",
      "devices.removedAt",
    ])
    .where("deviceDrivers.runnerId", "=", runnerId)
    .where("deviceDrivers.role", "=", "self")
    .executeTakeFirstOrThrow();
}

describeStore("adopting a Deployment", (test) => {
  test("settles a Run in flight as unknown, keeps its dispatched execute unknown, and holds its task even when it was stopped", async ({
    storeFixture: f,
  }) => {
    const running = await f.startRunFixture("adopt-running");
    const stopped = await f.startRunFixture("adopt-stopped");
    await stop(f, stopped.threadId, stopped.userId);

    await adopt(f, "change");

    for (const fixture of [running, stopped]) {
      const run = await f.database
        .selectFrom("runs")
        .select(["status", "failure"])
        .where("id", "=", fixture.run.id)
        .executeTakeFirstOrThrow();
      expect(run.status).toBe("failed");
      expect(run.failure).toMatchObject({ code: runTerminationUnprovenCode });
      expect(
        await f.database
          .selectFrom("threads")
          .select("unconfirmedStopRunId")
          .where("id", "=", fixture.threadId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ unconfirmedStopRunId: fixture.run.id });
      // The execute the old Home sent was never answered: it may have run.
      expect(
        await f.database
          .selectFrom("commands")
          .select("status")
          .where("runId", "=", fixture.run.id)
          .where("type", "=", "run.execute")
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "unknown" });
    }
  });

  test("a restore settles a queued Run and its pending execute as unknown; a change leaves it queued", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-queued");
    const queued = await f.enqueueHumanTrigger({
      requestedBy: task.userId,
      threadId: task.threadId,
      content: [{ type: "text", text: "Queued" }],
      idempotencyKey: "adopt-queued",
    });
    expect(queued.run.status).toBe("queued");

    await adopt(f, "restore");

    expect(
      await f.database
        .selectFrom("runs")
        .select(["status", "failure"])
        .where("id", "=", queued.run.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ status: "failed", failure: { code: runTerminationUnprovenCode } });
    expect(
      await f.database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", queued.command.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "unknown" });
    // What it would have taken may have been taken: neither cancelled nor offered again.
    expect(
      await f.database
        .selectFrom("threadInputs")
        .select(["state", "cancelReason"])
        .where("messageId", "=", queued.run.seedInputId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ state: "unknown", cancelReason: null });
    // Nothing is left for a Runner to be sent.
    expect(
      await f.database
        .selectFrom("commands")
        .select("id")
        .where("status", "in", ["pending", "dispatched"])
        .execute(),
    ).toEqual([]);
  });

  for (const kind of ["restore", "change"] as const)
    test(`a ${kind} ${kind === "restore" ? "closes" : "keeps"} a question whose answer acts`, async ({
      storeFixture: f,
    }) => {
      const run = await f.startRunFixture(`adopt-question-${kind}`);
      const created = await f.store.requests.create({
        callId: `question-${kind}`,
        kind: "person.question",
        mode: "durable",
        originatingThreadId: run.thread.id,
        originatingRunId: run.run.id,
        payload: { kind: "person.question" },
        presentation: {
          kind: "form",
          title: "Which one?",
          fields: [{ id: "pick", prompt: "Pick", custom: true, multiSelect: false, secret: false }],
        },
        requestedBy: run.userId,
        requiredActor: "requester",
      });
      const id = created.request.id;

      await adopt(f, kind);

      expect(
        await f.database
          .selectFrom("requests")
          .select(["status", "cancellationReason"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow(),
      ).toEqual(
        kind === "restore"
          ? { status: "cancelled", cancellationReason: "process-lost" }
          : { status: "pending", cancellationReason: null },
      );
    });

  test("a restore takes the epoch after the one the Account moves from, not after the archive's", async ({
    storeFixture: f,
  }) => {
    // The archive is from epoch 1; the Opensteer moved on to epoch 2 before its new computer was
    // lost without a backup, so the Account restores it from epoch 2.
    await f.createRunFixture("adopt-epoch-from-claim");
    const report = await adopt(f, "restore", { completion: { fromEpoch: 2 } });
    expect(report.epoch).toBe(3);
    const deployment = await f.database
      .selectFrom("deployments")
      .select("epoch")
      .executeTakeFirstOrThrow();
    expect(deployment.epoch).toBe(3);
  });

  test("adopting clears the source's backup in flight and keeps its last backup time", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("adopt-pending-backup");
    const lastBackupAt = new Date("2026-12-06T12:00:00.000Z");
    await ensureMainComputerRow(f.database);
    await recordBackupCompleted(f.database, lastBackupAt);
    // The source's own daily backup, and the move's, were in flight when the archive was made.
    await writePendingBackup(f.database, "scheduled", { archiveId: "arc_source_daily" });
    await writePendingBackup(f.database, "transfer:trf_1", { archiveId: "arc_source_move" });
    await adopt(f, "change", { completion: { fromEpoch: 1 } });
    const row = await f.database
      .selectFrom("mainComputer")
      .select(["pendingBackups", "lastBackupAt"])
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ pendingBackups: {}, lastBackupAt });
  });

  test("refuses a transfer from an epoch before the archive's own", async ({ storeFixture: f }) => {
    await f.createRunFixture("adopt-epoch-behind");
    await f.database.updateTable("deployments").set({ epoch: 2 }).execute();
    await expect(adopt(f, "restore", { completion: { fromEpoch: 1 } })).rejects.toThrow(
      "later epoch",
    );
  });

  test("a change runs a queued Run on the new computer", async ({ storeFixture: f }) => {
    const task = await f.createRunFixture("adopt-queued-change");
    const queued = await f.enqueueHumanTrigger({
      requestedBy: task.userId,
      threadId: task.threadId,
      content: [{ type: "text", text: "Queued" }],
      idempotencyKey: "adopt-queued-change",
    });
    await adopt(f, "change");
    expect(
      await f.database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", queued.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "queued" });
    expect(
      await f.database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", queued.command.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending" });
  });

  for (const kind of ["restore", "change"] as const)
    test(`settles a chat's outgoing messages for a ${kind}`, async ({ storeFixture: f }) => {
      const { configured, conversationId } = await f.createChannelDeliveryFixture(`adopt-${kind}`);
      const delivery = (status: "pending" | "leased" | "attempt-started" | "retryable-failed") =>
        f.insertChannelDelivery({ accountId: configured.account.id, conversationId, status });
      const ids = {
        pending: await delivery("pending"),
        leased: await delivery("leased"),
        started: await delivery("attempt-started"),
        retrying: await delivery("retryable-failed"),
      };

      await adopt(f, kind);

      const rows = new Map(
        (
          await f.database
            .selectFrom("bridgeDeliveries")
            .select(["id", "status", "claimOwner", "claimTokenHash", "claimExpiresAt"])
            .execute()
        ).map((row) => [row.id, row]),
      );
      const unclaimed = { claimOwner: null, claimTokenHash: null, claimExpiresAt: null };
      if (kind === "restore")
        // Each may have been sent by the old computer after the backup.
        for (const id of Object.values(ids))
          expect(rows.get(id)).toMatchObject({ status: "unknown", ...unclaimed });
      else {
        expect(rows.get(ids.pending)).toMatchObject({ status: "pending" });
        expect(rows.get(ids.retrying)).toMatchObject({ status: "retryable-failed" });
        // A lease precedes the attempt: the sealed source never started it.
        expect(rows.get(ids.leased)).toMatchObject({ status: "pending", ...unclaimed });
        expect(rows.get(ids.started)).toMatchObject({ status: "unknown", ...unclaimed });
      }
    });

  test("a restore settles a waiting automation firing as unknown and its schedule goes on from its next time", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-occurrence");
    const created = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: task.threadId,
      createdBy: task.userId,
      idempotencyKey: "trigger-adopt-occurrence",
      name: "Morning",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    const occurrence = await f.triggers.enqueueManual({
      actorThreadId: null,
      ownerId: task.userId,
      triggerId: created.trigger.id,
    });
    const archiveCreatedAt = new Date(Date.now() - 3_600_000);
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(archiveCreatedAt.getTime() - 60_000) })
      .where("id", "=", created.trigger.id)
      .execute();
    const now = new Date();

    const report = await adopt(f, "restore", { archiveCreatedAt, now });

    expect(report.automationsSkipped).toEqual([created.trigger.id]);
    expect(
      await f.database
        .selectFrom("triggerOccurrences")
        .select("status")
        .where("id", "=", occurrence.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "unknown" });
    expect(
      await f.database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", occurrence.commandId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "unknown" });
    const trigger = await f.database
      .selectFrom("triggers")
      .select(["status", "nextFireAt"])
      .where("id", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(trigger.status).toBe("active");
    expect(trigger.nextFireAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(
      (
        await f.database
          .selectFrom("automationFailureNotices")
          .select("reason")
          .where("triggerId", "=", created.trigger.id)
          .orderBy("reason")
          .execute()
      ).map(({ reason }) => reason),
    ).toEqual(["skipped-after-restore", "started-unknown"]);
  });

  test("a change does not fire on the new computer what was due before the archive", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-due");
    const created = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: task.threadId,
      createdBy: task.userId,
      idempotencyKey: "trigger-adopt-due",
      name: "Morning",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    const archiveCreatedAt = new Date(Date.now() - 60_000);
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(archiveCreatedAt.getTime() - 60_000) })
      .where("id", "=", created.trigger.id)
      .execute();
    const now = new Date();

    const report = await adopt(f, "change", { archiveCreatedAt, now });

    expect(report.automationsSkipped).toEqual([created.trigger.id]);
    const trigger = await f.database
      .selectFrom("triggers")
      .select("nextFireAt")
      .where("id", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(trigger.nextFireAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(
      await f.database
        .selectFrom("automationFailureNotices")
        .select("reason")
        .where("triggerId", "=", created.trigger.id)
        .execute(),
    ).toEqual([{ reason: "skipped-after-move" }]);
  });

  for (const kind of ["change", "restore"] as const)
    test(`after a ${kind}, what signs in from outside ${kind === "restore" ? "signs in again" : "keeps working"}`, async ({
      storeFixture: f,
    }) => {
      const task = await f.createRunFixture(`adopt-sign-in-${kind}`);
      await f.enablePersonalRemoteAccess();
      const connections = new AgentConnectionStore(f.database);
      const tokenHash = `sha256:agent-${kind}`;
      const { connection } = await connections.createToken({
        userId: task.userId,
        connectionId: `mcn_${randomUUID()}`,
        label: "Script",
        accessMode: "approval-required",
        grant: { scope: "everything" },
        tokenHash,
      });
      expect(await connections.authenticate(tokenHash)).not.toBeNull();
      const personSession = await session(f, task.userId);
      const device = await ownersDevice(f, task.userId);

      await adopt(f, kind);

      if (kind === "change") {
        expect(await connections.authenticate(tokenHash)).not.toBeNull();
        expect(
          await f.database
            .selectFrom("authSessions")
            .select("id")
            .where("id", "=", personSession)
            .execute(),
        ).toHaveLength(1);
        await expect(
          f.store.authenticateRunnerConnection(device.descriptor),
        ).resolves.toBeDefined();
        return;
      }
      // The agent's tokens end; its connection, name and grant stay, needing a new sign-in.
      expect(await connections.authenticate(tokenHash)).toBeNull();
      expect(
        await f.database
          .selectFrom("agentConnections")
          .select(["label", "revokedAt", "cleanupReason", "grant"])
          .where("id", "=", connection.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        label: "Script",
        revokedAt: null,
        cleanupReason: "expired",
        grant: { scope: "everything" },
      });
      expect(
        await f.database.selectFrom("agentConnectionTokens").select("tokenHash").execute(),
      ).toEqual([]);
      // Every person signs in again.
      expect(await f.database.selectFrom("authSessions").select("id").execute()).toEqual([]);
      // The device stays, with its name and switches, but its Runner is refused until the
      // owner, signed in again, binds a new session to it with the device's own key.
      expect(
        await f.database
          .selectFrom("runners")
          .select(["name", "revokedAt"])
          .where("id", "=", device.runnerId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ name: "Laptop", revokedAt: null });
      expect(
        await f.database
          .selectFrom("devices")
          .innerJoin("deviceDrivers", "deviceDrivers.deviceId", "devices.id")
          .select("devices.removedAt")
          .where("deviceDrivers.runnerId", "=", device.runnerId)
          .where("deviceDrivers.role", "=", "self")
          .executeTakeFirstOrThrow(),
      ).toEqual({ removedAt: null });
      await expect(f.store.authenticateRunnerConnection(device.descriptor)).rejects.toMatchObject({
        reason: "runner-sign-in-required",
      });
      await device.bind(await session(f, task.userId));
      await expect(f.store.authenticateRunnerConnection(device.descriptor)).resolves.toBeDefined();
    });

  test("after a change, the old main computer connects as the same device, with its own key, switches and allowed list", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-former-main");
    const main = await mainComputer(f);
    const before = await selfDevice(f, main.runnerId);

    const report = await adopt(f, "change");

    expect(report.formerMainRunnerIds).toEqual([main.runnerId]);
    // The Mac app connects it as a device of this Opensteer with the identity it already has.
    await expect(
      f.store.authenticateRunnerConnection(
        testRunnerDescriptor({
          environmentId: main.environmentId,
          name: "Hosting computer",
          runnerId: main.runnerId,
          runnerKind: "local",
        }),
      ),
    ).resolves.toMatchObject({ runnerId: main.runnerId, publicKeyPem: main.publicKeyPem });
    expect(
      await f.database
        .selectFrom("runners")
        .select(["kind", "ownerKind", "ownerUserId", "revokedAt", "allowedModules"])
        .where("id", "=", main.runnerId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      kind: "local",
      ownerKind: "user",
      ownerUserId: task.userId,
      revokedAt: null,
      allowedModules: personalComputerGrant,
    });
    expect(await selfDevice(f, main.runnerId)).toEqual({
      ...before,
      ownerKind: "user",
      ownerUserId: task.userId,
      kind: expect.any(String),
    });
  });

  test("a change onto a device leaves that Mac once, as the main computer", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-promote");
    await f.enablePersonalRemoteAccess();
    const device = await ownersDevice(f, task.userId);
    const deviceRow = await selfDevice(f, device.runnerId);

    const report = await adopt(f, "change", {
      promote: { runnerId: device.runnerId, environmentId: device.environmentId },
    });

    expect(report.promotedRunnerId).toBe(device.runnerId);
    await expect(
      f.store.authenticateRunnerConnection({ ...device.descriptor, runnerKind: "main" }),
    ).resolves.toMatchObject({ runnerId: device.runnerId, runnerKind: "main" });
    // One Runner and one device for that Mac, with the same device id, and no second
    // main computer waiting to enroll.
    expect(
      await f.database
        .selectFrom("runners")
        .select("id")
        .where("kind", "=", "main")
        .where("revokedAt", "is", null)
        .execute(),
    ).toEqual([{ id: device.runnerId }]);
    expect(await selfDevice(f, device.runnerId)).toMatchObject({
      id: deviceRow.id,
      ownerKind: "deployment",
      removedAt: null,
    });
    expect(
      await f.database
        .selectFrom("runnerEnrollments")
        .select("id")
        .where("runnerKind", "=", "main")
        .where("consumedAt", "is", null)
        .where("expiresAt", ">", new Date())
        .execute(),
    ).toEqual([]);
  });

  test("a device made the main computer holds a main computer's policy at once", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-promote-policy");
    await f.enablePersonalRemoteAccess();
    const device = await ownersDevice(f, task.userId);
    // As a new device starts: agents may not use it, its Browser and Run tasks off.
    const before = await f.database
      .updateTable("devices")
      .set({
        accessPolicy: sql`access_policy || '{"use": false, "browser": false, "agents": false, "apps": false}'::jsonb`,
      })
      .where("id", "=", (await selfDevice(f, device.runnerId)).id)
      .returning(["accessPolicyRevision"])
      .executeTakeFirstOrThrow();

    await adopt(f, "change", {
      promote: { runnerId: device.runnerId, environmentId: device.environmentId },
    });

    const promoted = await f.database
      .selectFrom("devices")
      .select(["accessPolicy", "accessPolicyRevision"])
      .where("id", "=", (await selfDevice(f, device.runnerId)).id)
      .executeTakeFirstOrThrow();
    // Use, Browser and Run tasks on, as a main computer's must be; Screen & apps stays the person's.
    expect(promoted.accessPolicy).toMatchObject({
      use: true,
      browser: true,
      agents: true,
      apps: false,
    });
    expect(promoted.accessPolicyRevision).toBe(before.accessPolicyRevision + 1);
  });

  test("after a restore, a device removed after the backup cannot come back by itself", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-removed-device");
    await f.enablePersonalRemoteAccess();
    // Removed before the backup: the backup knows, and nothing brings it back.
    const removedBefore = await ownersDevice(f, task.userId);
    await f.store.revokeRunner(removedBefore.runnerId, task.userId as never);
    // Removed after the backup: the backup does not know, but removing it erased its key on
    // that Mac, so all it has is a new one.
    const removedAfter = await ownersDevice(f, task.userId);

    await adopt(f, "restore");

    const signedIn = await session(f, task.userId);
    await expect(removedBefore.bind(signedIn)).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      f.store.authenticateRunnerConnection(removedBefore.descriptor),
    ).rejects.toMatchObject({ reason: "runner-identity-revoked" });
    await expect(
      removedAfter.bind(signedIn, generateKeyPairSync("ed25519").privateKey),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      f.store.authenticateRunnerConnection(removedAfter.descriptor),
    ).rejects.toMatchObject({ reason: "runner-sign-in-required" });
    // What its owner's Devices list reads: it needs to sign in again.
    expect(
      await f.store.listRunners({
        ownerId: task.userId as never,
        ids: [removedAfter.runnerId],
        includeDeployment: false,
        limit: 1,
      }),
    ).toMatchObject({ runners: [{ signInRequiredAt: expect.any(Date) }] });
  });

  test("after a restore, a device's saved connection generation is never ahead of the Home's", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-restore-generation");
    await f.enablePersonalRemoteAccess();
    const device = await ownersDevice(f, task.userId);
    const backedUp = await f.store.authenticateRunnerConnection(device.descriptor);
    // After the backup, the device connected many more times and keeps the last generation.
    let seen = backedUp.connectionGeneration;
    for (let attempt = 0; attempt < 3; attempt += 1)
      seen = (await f.store.authenticateRunnerConnection(device.descriptor)).connectionGeneration;
    await f.database
      .updateTable("runners")
      .set({ connectionGeneration: backedUp.connectionGeneration })
      .where("id", "=", device.runnerId)
      .execute();

    await adopt(f, "restore");
    await device.bind(await session(f, task.userId));

    expect(
      (await f.store.authenticateRunnerConnection(device.descriptor)).connectionGeneration,
    ).toBeGreaterThan(seen);
  });

  test("the new computer issues its own messaging service: the old one and its enrollment retire", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("adopt-messaging");
    const enroll = async (token: string, runnerId: typeof testMessagingRunnerId) => {
      await f.store.createRunnerEnrollment({
        allowedModules: ["integrations", "messaging"],
        configuredInitial: true,
        createdBy: null,
        expiresAt: new Date(Date.now() + 600_000),
        id: `ren_${randomUUID()}`,
        idempotencyKey: "deployment-managed-messaging-runner",
        name: "Messaging service",
        requestFingerprint: `sha256:configured-${token}`,
        runnerKind: "managed",
        tokenHash: `sha256:${token}`,
      });
      return f.store.enrollRunnerConnection({
        descriptor: {
          bootId: `rbt_${randomUUID()}` as never,
          capabilities: [],
          modules: { messaging: { capabilities: [] } },
          name: "Messaging service",
          runnerId,
          runnerKind: "managed",
          runtimeVersion: "test",
        },
        enrollmentTokenHash: `sha256:${token}`,
        publicKeyFingerprint: `sha256:messaging-key-${runnerId}`,
        publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${runnerId}\n-----END PUBLIC KEY-----\n`,
      });
    };
    await enroll("source-messaging", testMessagingRunnerId);

    await adopt(f, "change");

    expect(
      await f.database
        .selectFrom("runners")
        .select("revokedAt")
        .where("id", "=", testMessagingRunnerId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revokedAt: expect.any(Date) });
    // The target's Host starts with its own token under the same configured key.
    const fresh = createId("runner");
    await expect(enroll("target-messaging", fresh)).resolves.toBeDefined();
    expect(
      await f.database
        .selectFrom("runners")
        .select("id")
        .where("kind", "=", "managed")
        .where("revokedAt", "is", null)
        .execute(),
    ).toEqual([{ id: fresh }]);
  });

  test("correcting a fast clock after Restore cannot revive unused browser pairings or runner enrollments", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-fast-clock-codes");
    await f.enablePersonalRemoteAccess();
    const browserSources = new BrowserSourceStore(f.database);
    const realNow = Date.now();
    // Two browser pairings and two runner enrollments: one set expiring in 30 minutes (BEFORE a
    // +2h fast clock) and one set expiring in 4 hours (AFTER a +2h fast clock). Both are still in
    // the future once the clock is corrected back to realNow.
    const pairingBeforeFastClock = `sha256:pair-before-${randomUUID()}`;
    const pairingAfterFastClock = `sha256:pair-after-${randomUUID()}`;
    await browserSources.createPairing({
      codeHash: pairingBeforeFastClock,
      ownerId: task.userId,
      expiresAt: new Date(realNow + 30 * 60_000),
      canonicalOrigin: "http://target.example.invalid:4310",
      caller: { sessionId: null, onThisMac: true },
      remoteOrigin: null,
      remoteGeneration: null,
    });
    await browserSources.createPairing({
      codeHash: pairingAfterFastClock,
      ownerId: task.userId,
      expiresAt: new Date(realNow + 4 * 60 * 60_000),
      canonicalOrigin: "http://target.example.invalid:4310",
      caller: { sessionId: null, onThisMac: true },
      remoteOrigin: null,
      remoteGeneration: null,
    });

    const enrollBeforeFastClock = `sha256:enroll-before-${randomUUID()}`;
    const enrollAfterFastClock = `sha256:enroll-after-${randomUUID()}`;
    await f.store.createRunnerEnrollment({
      allowedModules: personalComputerGrant,
      createdBy: task.userId,
      expiresAt: new Date(realNow + 30 * 60_000),
      id: `ren_${randomUUID()}`,
      idempotencyKey: `before-${randomUUID()}`,
      name: "Laptop before",
      requestFingerprint: `sha256:req-before-${randomUUID()}`,
      runnerKind: "local",
      tokenHash: enrollBeforeFastClock,
    });
    await f.store.createRunnerEnrollment({
      allowedModules: personalComputerGrant,
      createdBy: task.userId,
      expiresAt: new Date(realNow + 4 * 60 * 60_000),
      id: `ren_${randomUUID()}`,
      idempotencyKey: `after-${randomUUID()}`,
      name: "Laptop after",
      requestFingerprint: `sha256:req-after-${randomUUID()}`,
      runnerKind: "local",
      tokenHash: enrollAfterFastClock,
    });

    // Restore runs with a clock two hours ahead of real time.
    await adopt(f, "restore", { now: new Date(realNow + 2 * 60 * 60_000) });

    // Once the clock is corrected back to real time (new Date()), NONE of the outstanding codes
    // can be redeemed because Restore invalidated them by state (deleted), not by timestamp.
    for (const codeHash of [pairingBeforeFastClock, pairingAfterFastClock]) {
      await expect(
        browserSources.consumePairing({
          codeHash,
          tokenHash: `sha256:tok-${randomUUID()}`,
          name: "Chrome",
          origin: "http://target.example.invalid:4310",
          routeGeneration: null,
          replaces: null,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
    for (const tokenHash of [enrollBeforeFastClock, enrollAfterFastClock]) {
      const runnerId = createId("runner");
      await expect(
        f.store.enrollRunnerConnection({
          descriptor: testRunnerDescriptor({
            environmentId: createId("environment"),
            name: "Revived laptop",
            runnerId,
            runnerKind: "local",
          }),
          enrollmentTokenHash: tokenHash,
          publicKeyFingerprint: `sha256:key-${runnerId}`,
          publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${runnerId}\n-----END PUBLIC KEY-----\n`,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
    }
  });

  test("Restore rotates tokenDerivationSalt while Change carries it unchanged", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("adopt-token-salt");
    expect(await deploymentTokenDerivationSalt(f.database)).toBeNull();

    await adopt(f, "change");
    expect(await deploymentTokenDerivationSalt(f.database)).toBeNull();

    await adopt(f, "restore");
    const firstRestoreSalt = await deploymentTokenDerivationSalt(f.database);
    expect(firstRestoreSalt).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    // A Change after Restore preserves the Restore's salt so retries across a move still match.
    await adopt(f, "change");
    expect(await deploymentTokenDerivationSalt(f.database)).toBe(firstRestoreSalt);

    // A second Restore rotates to a fresh salt.
    await adopt(f, "restore");
    const secondRestoreSalt = await deploymentTokenDerivationSalt(f.database);
    expect(secondRestoreSalt).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(secondRestoreSalt).not.toBe(firstRestoreSalt);
  });
});
