import { ofNoCompany } from "./company.test-support.js";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  createId,
  DeviceIdSchema,
  runTerminationUnprovenCode,
  tabLayoutIds,
  TabIdSchema,
  threadReportBatchMaxEntries,
  threadReportMaxPendingEntries,
  type AuthSessionId,
  type BrowserProfileId,
  type EnvironmentId,
  type RunnerId,
  type ThreadId,
} from "@opensteer/core";
import { createBrowserSessionId, homeBrowserEnrollmentPrefix } from "@opensteer/protocol";
import { createDeviceSessionBindingSignature } from "@opensteer/runner-auth";
import { sql } from "kysely";
import { expect } from "vitest";
import { assertHomeOwner, assertPersonalOwner } from "./private-resource-owner.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { AttachmentStore } from "./attachment-store.js";
import { createDatabase, withDatabaseTransaction } from "./connection.js";
import {
  completeDeploymentAdoption,
  clearRestoredMainComputer,
  holdAfterRestore,
  installRestoreFence,
  leftCloudComputers,
  type RestoreFence,
  settleRestoredWork,
  settleSealedHomeWork,
  resumeAfterRestore,
  deploymentTokenDerivationSalt,
} from "./deployment-adoption.js";
import {
  ensureMainComputerRow,
  sealMainComputer,
  unsealMainComputer,
  mainComputerStanding,
  mainComputerStatus,
  readMainComputer,
  recordLeaseRenewed,
  writeMainComputerChange,
} from "./main-computer-store.js";
import { environmentAgentsOff } from "./device-store.js";
import {
  livingHomeBrowsers,
  managedWorkspaceEnrollmentPrefix,
  personalComputerGrant,
  revokeRunner,
} from "./runner-store.js";
import { ownBrowserRunner } from "./browser-home-store.js";
import { TabStore } from "./tab-store.js";
import { testRunnerDescriptor } from "./runner-fixture.test-support.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { beginPersonalRunFinish } from "./personal-run-state.js";
import { recoverLostRunTransaction } from "./run-recovery.js";
import { jsonValue, threadPathLinks } from "./store-primitives.js";
import {
  describeStore,
  enrollTestRunner,
  testMessagingRunnerId,
  type StoreFixture,
} from "./store.integration.test-support.js";

/**
 * Adopts the fixture's own database as if it had just been restored from an archive: the
 * marker an adoption begins with, then the adoption itself.
 */
async function adopt(
  f: StoreFixture,
  options: {
    readonly now?: Date;
    /** The Change is aimed at a device of this Opensteer, whose environment the target keeps. */
    readonly promote?: { readonly runnerId: RunnerId; readonly environmentId: EnvironmentId };
    /** To a Cloud Computer, whose agents run on a Linux machine of its own. */
    readonly linuxMain?: true;
    readonly completion?: { readonly fromEpoch: number };
    readonly environmentId?: EnvironmentId;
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
  const database = ofNoCompany(
    createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 }),
  );
  try {
    return await completeDeploymentAdoption(
      database,
      {
        deploymentId: deployment.id,
        source: {
          hostInstanceId: deployment.activeHostInstanceId,
          epoch: deployment.epoch,
          verificationKeys: [{ algorithm: "Ed25519", spki: "AAAA" }],
        },
        target: {
          hostInstanceId: createId("hostInstance"),
          canonicalOrigin: "http://target.example.invalid:4310",
          deploymentShape: { kind: "personal" },
          environmentId:
            options.promote?.environmentId ?? options.environmentId ?? createId("environment"),
        },
        ...(options.promote ? { promoteRunnerId: options.promote.runnerId } : {}),
        ...(options.linuxMain ? { linuxMain: true } : {}),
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

/** The browser beside a Home, as it is installed with `token` and dials with a key of its own. */
function homeBrowser(f: StoreFixture, userId: string, token: string) {
  const keys = generateKeyPairSync("ed25519");
  const publicKeyPem = keys.publicKey.export({ format: "pem", type: "spki" }).toString();
  const runnerId = createId("runner");
  const descriptor = {
    ...testRunnerDescriptor({
      environmentId: createId("environment"),
      name: "Cloud Browser",
      runnerId,
      runnerKind: "local",
      modules: { browser: { runtimeId: "browser-main", wireVersion: 2 } },
    }),
    capabilities: [],
  };
  const tokenHash = `sha256:${token}`;
  const idempotencyKey = `${homeBrowserEnrollmentPrefix}${tokenHash}`;
  return {
    runnerId,
    descriptor,
    /** What the Home does at each start. */
    start: (now = Date.now()) =>
      f.store.ensureHomeBrowserEnrollment({
        createdBy: userId as never,
        expiresAt: new Date(now + 600_000),
        id: `ren_${randomUUID()}`,
        idempotencyKey,
        name: "Cloud Browser",
        requestFingerprint: idempotencyKey,
        tokenHash,
      }),
    enroll: () =>
      f.store.enrollRunnerConnection({
        descriptor,
        enrollmentTokenHash: tokenHash,
        publicKeyPem,
        publicKeyFingerprint: `sha256:${createHash("sha256").update(publicKeyPem).digest("base64url")}`,
      }),
    connect: () => f.store.authenticateRunnerConnection(descriptor),
  };
}

/** The enrollments of a browser beside the Home that somebody could still use. */
async function openHomeBrowserEnrollments(f: StoreFixture) {
  const rows = await f.database
    .selectFrom("runnerEnrollments")
    .select("tokenHash")
    .where("idempotencyKey", "like", `${homeBrowserEnrollmentPrefix}%`)
    .where("consumedAt", "is", null)
    .where("expiresAt", ">", new Date())
    .execute();
  return rows.map(({ tokenHash }) => tokenHash);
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

describeStore("the browser beside a Home and its token", (test) => {
  test("leaves nothing open while one lives, and lets one in again that never came in time", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("home-browser-token");
    await f.enablePersonalRemoteAccess();
    const first = homeBrowser(f, userId, "first");
    await first.start();
    expect(await openHomeBrowserEnrollments(f)).toEqual(["sha256:first"]);
    // Opened again while it stands open, it holds from then on.
    const until = async () =>
      (
        await f.database
          .selectFrom("runnerEnrollments")
          .select("expiresAt")
          .where("tokenHash", "=", "sha256:first")
          .executeTakeFirstOrThrow()
      ).expiresAt.getTime();
    const before = await until();
    expect(await first.start(Date.now() + 86_400_000)).toEqual({ living: false });
    expect(await until()).toBeGreaterThan(before + 86_000_000);
    // It ran out before the browser ever started. The next start of the Home counts anew.
    await f.database
      .updateTable("runnerEnrollments")
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where("tokenHash", "=", "sha256:first")
      .execute();
    await expect(first.enroll()).rejects.toMatchObject({ reason: "runner-enrollment-expired" });
    await first.start();
    await expect(first.enroll()).resolves.toMatchObject({ allowedModules: ["browser"] });

    // The Home is installed again beside the same disk: another token, the same living browser.
    const second = homeBrowser(f, userId, "second");
    expect(await second.start()).toEqual({ living: true });
    expect(await openHomeBrowserEnrollments(f)).toEqual([]);
    await expect(second.enroll()).rejects.toMatchObject({ code: "forbidden" });
    await expect(first.connect()).resolves.toMatchObject({ runnerId: first.runnerId });

    // A person cannot remove it. One retired with its computer stays away with its token, and a
    // new installation brings a new one.
    await expect(f.store.revokeRunner(first.runnerId, userId)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(first.connect()).resolves.toMatchObject({ runnerId: first.runnerId });
    await revokeRunner(f.database, threadPathLinks, first.runnerId, userId, {
      allowDeployment: true,
      allowDeploymentBrowserRetirement: true,
    });
    await first.start();
    expect(await openHomeBrowserEnrollments(f)).toEqual([]);
    await expect(first.connect()).rejects.toMatchObject({ reason: "runner-identity-revoked" });
    await second.start();
    await expect(second.enroll()).resolves.toMatchObject({ runnerId: second.runnerId });
  });

  test("ends the open enrollment of a token that is configured no more", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("home-browser-other-token");
    await homeBrowser(f, userId, "before").start();
    await homeBrowser(f, userId, "now").start();
    expect(await openHomeBrowserEnrollments(f)).toEqual(["sha256:now"]);
  });
});

describeStore("adopting a Deployment", (test) => {
  test("settles a Run in flight as unknown, keeps its dispatched execute unknown, and holds its task even when it was stopped", async ({
    storeFixture: f,
  }) => {
    const running = await f.startRunFixture("adopt-running");
    const stopped = await f.startRunFixture("adopt-stopped");
    await stop(f, stopped.threadId, stopped.userId);

    await adopt(f);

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

  for (const source of ["seal", "older seal", "adoption"] as const)
    test(`holds the next firing when a move cannot confirm the last one stopped (${source})`, async ({
      storeFixture: f,
    }) => {
      const task = await f.createRunFixture("move-script");
      const routeKey = "wh_move1234567890123456789012345678";
      const { trigger } = await f.triggers.create({
        actorThreadId: null,
        anchorThreadId: task.threadId,
        createdBy: task.userId,
        idempotencyKey: "move-script",
        name: "Send receipts",
        script: { interpreter: null, text: "console.log('ok')" },
        source: { kind: "webhook" },
        webhookRouteKey: routeKey,
      });
      const deliver = async (id: string) =>
        (
          await f.triggers.enqueueWebhook({
            headers: {},
            method: "POST",
            payload: { id },
            routeKey,
          })
        ).occurrence;
      const first = await deliver("first");
      await f.store.claimCommand(first.commandId, "moving");
      if (source !== "adoption")
        await f.triggers.startExecution({
          commandId: first.commandId,
          runnerBootId: "boot-move",
          runnerId: task.runnerId,
        });
      const next = await deliver("next");
      await ensureMainComputerRow(f.database);
      await sealMainComputer(f.database, { transferId: "move-script", at: new Date() });
      if (source === "seal") {
        await settleSealedHomeWork(f.database, {
          links: threadPathLinks,
          liveOperationIds: new Set(),
        });
      } else {
        if (source === "older seal") {
          // Older sources settled a firing as unknown but left its automation active.
          const now = new Date();
          await f.database
            .updateTable("triggerOccurrences")
            .set({ status: "unknown", contactLostAt: now, completedAt: now })
            .where("id", "=", first.id)
            .execute();
          await f.database
            .updateTable("commands")
            .set({ status: "unknown" })
            .where("id", "=", first.commandId)
            .execute();
        }
        await adopt(f);
      }
      const current = await f.database
        .selectFrom("triggers")
        .select(["status", "pauseReason"])
        .where("id", "=", trigger.id)
        .executeTakeFirstOrThrow();
      expect(current).toMatchObject({
        status: "paused",
        pauseReason: expect.stringContaining("still be running"),
      });
      const state = (id: typeof first.id) =>
        f.database
          .selectFrom("triggerOccurrences")
          .select("status")
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
      expect(await state(first.id)).toEqual({ status: "unknown" });
      expect(await state(next.id)).toEqual({ status: "pending" });
      if (source === "seal") {
        await unsealMainComputer(f.database, "move-script");
        await recordLeaseRenewed(f.database, {
          renewedAt: new Date(),
          leaseUntil: new Date(Date.now() + 60_000),
        });
        expect(await f.store.claimCommand(next.commandId, "after")).toBeNull();
        await f.triggers.setStatus({
          actorThreadId: null,
          ownerId: task.userId,
          status: "active",
          triggerId: trigger.id,
        });
        expect(await f.store.claimCommand(next.commandId, "resumed")).not.toBeNull();
        expect(await state(first.id)).toEqual({ status: "unknown" });
      }
    });

  test("a change keeps a question whose answer acts", async ({ storeFixture: f }) => {
    const run = await f.startRunFixture("adopt-question-change");
    const created = await f.store.requests.create({
      callId: "question-change",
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

    await adopt(f);

    expect(
      await f.database
        .selectFrom("requests")
        .select(["status", "cancellationReason"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending", cancellationReason: null });
  });

  test("a change takes the epoch after the one the Account moves from, not after the archive's", async ({
    storeFixture: f,
  }) => {
    // The archive is from epoch 1; the Account names epoch 2 as the one it moves from.
    await f.createRunFixture("adopt-epoch-from-claim");
    const report = await adopt(f, { completion: { fromEpoch: 2 } });
    expect(report.epoch).toBe(3);
    const deployment = await f.database
      .selectFrom("deployments")
      .select("epoch")
      .executeTakeFirstOrThrow();
    expect(deployment.epoch).toBe(3);
  });

  for (const completion of [undefined, { fromEpoch: 1 }])
    test(`takes no open Remote access change along, ${completion ? "moved by the Account" : "without the Account"}`, async ({
      storeFixture: f,
    }) => {
      await askForRemoteAccessChanges(f);
      await adopt(f, completion ? { completion } : {});
      await expect(remoteAccessChanges(f)).resolves.toEqual([{ state: "succeeded" }]);
    });

  test("no app resumes on the new computer from a place it reached on the old one", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("adopt-feed-epoch");
    const feed = () =>
      f.database.selectFrom("clientSyncState").select("epoch").executeTakeFirstOrThrow();
    const before = await feed();
    await adopt(f);
    expect((await feed()).epoch).not.toBe(before.epoch);
  });

  test("adopting clears the backup marks an earlier release left on the source", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("adopt-pending-backup");
    await ensureMainComputerRow(f.database);
    await f.database
      .updateTable("mainComputer")
      .set({
        backupStartedAt: new Date(),
        pendingBackups: jsonValue({ scheduled: { archiveId: "arc_source_daily" } }),
      })
      .execute();
    await adopt(f, { completion: { fromEpoch: 1 } });
    const row = await f.database
      .selectFrom("mainComputer")
      .select(["pendingBackups", "backupStartedAt"])
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ pendingBackups: {}, backupStartedAt: null });
  });

  test("refuses a transfer from an epoch before the archive's own", async ({ storeFixture: f }) => {
    await f.createRunFixture("adopt-epoch-behind");
    await f.database.updateTable("deployments").set({ epoch: 2 }).execute();
    await expect(adopt(f, { completion: { fromEpoch: 1 } })).rejects.toThrow("later epoch");
  });

  test("a change runs a queued Run on the new computer", async ({ storeFixture: f }) => {
    const task = await f.createRunFixture("adopt-queued-change");
    const queued = await f.enqueueHumanTrigger({
      requestedBy: task.userId,
      threadId: task.threadId,
      content: [{ type: "text", text: "Queued" }],
      idempotencyKey: "adopt-queued-change",
    });
    await adopt(f);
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

  test("settles a chat's outgoing messages", async ({ storeFixture: f }) => {
    const { configured, conversationId } = await f.createChannelDeliveryFixture("adopt-change");
    const delivery = (status: "pending" | "leased" | "attempt-started" | "retryable-failed") =>
      f.insertChannelDelivery({ accountId: configured.account.id, conversationId, status });
    const ids = {
      pending: await delivery("pending"),
      leased: await delivery("leased"),
      started: await delivery("attempt-started"),
      retrying: await delivery("retryable-failed"),
    };

    await adopt(f);

    const rows = new Map(
      (
        await f.database
          .selectFrom("bridgeDeliveries")
          .select(["id", "status", "claimOwner", "claimTokenHash", "claimExpiresAt"])
          .execute()
      ).map((row) => [row.id, row]),
    );
    const unclaimed = { claimOwner: null, claimTokenHash: null, claimExpiresAt: null };
    expect(rows.get(ids.pending)).toMatchObject({ status: "pending" });
    expect(rows.get(ids.retrying)).toMatchObject({ status: "retryable-failed" });
    // A lease precedes the attempt: the sealed source never started it.
    expect(rows.get(ids.leased)).toMatchObject({ status: "pending", ...unclaimed });
    expect(rows.get(ids.started)).toMatchObject({ status: "unknown", ...unclaimed });
  });

  test("a change fires on the new computer, once, what came due while the source rested", async ({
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
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 60_000) })
      .where("id", "=", created.trigger.id)
      .execute();
    const now = new Date();

    await adopt(f, { now });

    // It fires here, once, and nobody is told that it was skipped.
    expect((await f.triggers.claimDueSchedules()).occurrences).toMatchObject([
      { triggerId: created.trigger.id },
    ]);
    expect((await f.triggers.claimDueSchedules()).occurrences).toHaveLength(0);
    expect(
      await f.database.selectFrom("automationFailureNotices").select("reason").execute(),
    ).toEqual([]);
  });

  test("after a change, what signs in from outside keeps working", async ({ storeFixture: f }) => {
    const task = await f.createRunFixture("adopt-sign-in-change");
    await f.enablePersonalRemoteAccess();
    const connections = new AgentConnectionStore(f.database);
    const tokenHash = "sha256:agent-change";
    await connections.createToken({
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

    await adopt(f);

    expect(await connections.authenticate(tokenHash)).not.toBeNull();
    expect(
      await f.database
        .selectFrom("authSessions")
        .select("id")
        .where("id", "=", personSession)
        .execute(),
    ).toHaveLength(1);
    await expect(f.store.authenticateRunnerConnection(device.descriptor)).resolves.toBeDefined();
  });

  test("after a change, the old main computer connects as the same device, with its own key, switches and allowed list", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-former-main");
    const main = await mainComputer(f);
    const before = await selfDevice(f, main.runnerId);

    const report = await adopt(f);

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

  test("after a change, knows the computer it left in the cloud, and never a computer of the person's", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-left-cloud");
    const main = await mainComputer(f);
    const left = async () => [...(await leftCloudComputers(f.database, task.userId))];
    const now = new Date();
    await f.database
      .insertInto("runnerEnrollments")
      .values({
        id: `ren_${randomUUID()}`,
        name: "Cloud Computer",
        tokenHash: randomUUID(),
        allowedModules: jsonValue(personalComputerGrant),
        createdBy: task.userId,
        ownerKind: "deployment",
        ownerUserId: null,
        idempotencyKey: `${managedWorkspaceEnrollmentPrefix}cc_1`,
        requestFingerprint: randomUUID(),
        runnerKind: "main",
        expiresAt: now,
        consumedAt: now,
        runnerId: main.runnerId,
        createdAt: now,
      })
      .execute();
    // Opensteer still runs on it.
    expect(await left()).toEqual([]);
    await adopt(f);
    expect(await left()).toEqual([main.runnerId]);
    // One of the person's own enrolls under a key of its own.
    await f.database.updateTable("runnerEnrollments").set({ idempotencyKey: "a-mac" }).execute();
    expect(await left()).toEqual([]);
  });

  for (const [files, tasks] of [
    ["allow", true],
    [undefined, false],
  ] as const)
    test(`after a change, the old main computer ${tasks ? "still runs tasks and Opensteer's browser" : "runs tasks only where agents may use its files"}`, async ({
      storeFixture: f,
    }) => {
      await f.createRunFixture("adopt-former-main-access");
      const main = await mainComputer(f);
      // As a main computer is first saved: its fixed switches on, and off in the rules beneath.
      const rules = {
        preset: "ask",
        ...(files ? { files } : {}),
        kept: { browser: false, runTasks: false, forwarding: true },
      };
      const access = files
        ? { reach: "owner", commands: true, forwarding: true }
        : { reach: "nobody", commands: false, forwarding: false };
      await f.database
        .updateTable("devices")
        .set({
          accessPolicy: sql`access_policy || ${JSON.stringify({ ...access, use: true, apps: true, browser: true, agents: true, rules })}::jsonb`,
        })
        .where("id", "=", (await selfDevice(f, main.runnerId)).id)
        .execute();
      const { accessPolicy: before } = await selfDevice(f, main.runnerId);

      await adopt(f);

      const { accessPolicy: after } = await selfDevice(f, main.runnerId);
      expect(after).toEqual({
        ...before,
        agents: tasks,
        rules: { ...rules, kept: { ...rules.kept, browser: true, runTasks: true } },
      });
      expect(
        await f.database
          .selectNoFrom(environmentAgentsOff(main.environmentId).as("off"))
          .executeTakeFirstOrThrow(),
      ).toEqual({ off: !tasks });
    });

  test("after a change, new tasks start on the new main computer, on the AI the person chose", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-choices");
    await f.enablePersonalRemoteAccess();
    const main = await mainComputer(f);
    const device = await ownersDevice(f, task.userId);
    const choice = (environmentId: EnvironmentId) => ({
      environmentId,
      harnessInstanceId: createId("harnessInstance"),
      modelSelection: { providerId: "native", modelId: "test-model", options: {} },
    });
    const onDevice = choice(device.environmentId);
    const onMain = choice(main.environmentId);
    const defaultModel = { driverKind: "native", modelSelection: onMain.modelSelection };
    const { executionPreferences: before } = await f.database
      .selectFrom("personalSettings")
      .select("executionPreferences")
      .executeTakeFirstOrThrow();
    await f.database
      .updateTable("personalSettings")
      .set({
        executionPreferences: jsonValue({
          ...before,
          defaultModel,
          history: [onMain, onDevice],
        } as never),
      })
      .execute();

    const environmentId = createId("environment");
    await adopt(f, { environmentId });

    expect(await f.store.getExecutionPreferences(task.userId)).toEqual({
      ...before,
      defaultModel,
      history: [{ ...onMain, environmentId }, onDevice],
    });
  });

  test("after a change, what needs the new main computer waits for it instead of refusing the owner", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-waits");
    await f.enablePersonalRemoteAccess();
    await mainComputer(f);
    await adopt(f);
    await expect(assertPersonalOwner(f.database, task.userId)).rejects.toMatchObject({
      code: "conflict",
      retryable: true,
    });
    await assertHomeOwner(f.database, task.userId);
    await expect(assertHomeOwner(f.database, createId("user"))).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  for (const [to, came] of [
    ["another Cloud Computer", true],
    ["a Mac", true],
    ["a Mac, before that browser ever came in", false],
  ] as const)
    test(`a change to ${to} leaves nothing of the browser beside the old Home`, async ({
      storeFixture: f,
    }) => {
      const { deploymentId, userId } = await f.createRunFixture("adopt-home-browser");
      await f.enablePersonalRemoteAccess();
      await mainComputer(f);
      const mac = await ownersDevice(f, userId);
      const old = homeBrowser(f, userId, "old");
      await old.start();
      if (came) await old.enroll();
      const cloud = to === "another Cloud Computer";
      const seed = () => f.store.seedPersonalBrowserProfile("Personal", undefined, true);
      if (came) expect(await seed()).toBe("settled");
      // Pages open in both browsers: in a saved profile, and in the old one as a Guest's too.
      const tabs = new TabStore(f.database);
      const page = async (runnerId: RunnerId, profile?: { readonly id: BrowserProfileId }) => {
        const sessionId = createBrowserSessionId();
        const profileId = profile?.id ?? null;
        // As at a profile's first open: it is bound to the computer whose disk holds it.
        if (profile)
          await f.store.bindBrowserProfile({
            version: 1,
            deploymentId,
            runnerId,
            profileId: profile.id,
            storageInstanceId: randomUUID(),
            bindingId: randomUUID(),
            engine: "chromium",
          });
        await f.store.createBrowserSession({
          id: sessionId,
          runnerId,
          origin: "agent",
          ownerId: userId,
          profileId,
          placementKey: `runner:${runnerId}`,
          runtimeId: "browser",
        });
        const id = TabIdSchema.parse(`${sessionId}-tab`);
        await tabs.recordPage({
          id,
          ownerId: userId,
          computerId: DeviceIdSchema.parse(runnerId),
          kind: "page",
          title: "Open",
          url: "https://example.test/",
          profileId,
          profileName: profile ? "Personal" : null,
          openedBy: "person",
          pageBinding: { lineageId: sessionId, sessionId, surfaceId: id },
        });
        return id;
      };
      const kept = await page(mac.runnerId);
      if (came) {
        await page(old.runnerId);
        await page(old.runnerId, (await f.store.listBrowserProfiles(userId))[0]!);
      }

      await adopt(f, cloud ? { linuxMain: true } : { promote: mac });

      // Neither its key nor its token opens anything, wherever they are now.
      if (came)
        await expect(old.connect()).rejects.toMatchObject({ reason: "runner-identity-revoked" });
      await expect(old.enroll()).rejects.toMatchObject({ code: "forbidden" });
      expect(await openHomeBrowserEnrollments(f)).toEqual([]);
      expect(await livingHomeBrowsers(f.database).execute()).toEqual([]);
      // Its pages are closed, not left dead. What is open elsewhere stays.
      const rows = await f.database.selectFrom("personalTabs").select("id").execute();
      expect(rows).toEqual([{ id: kept }]);
      expect(tabLayoutIds((await tabs.snapshot(userId)).layout)).toEqual([kept]);
      const profiles = async () =>
        (await f.store.listBrowserProfiles(userId)).map(({ homeRunnerId, name }) => ({
          homeRunnerId,
          name,
        }));
      expect(await profiles()).toEqual([]);
      if (!cloud) return;

      // The new Home's browser is the only one there is to choose, with a profile of its own.
      const next = homeBrowser(f, userId, "next");
      await next.start();
      await next.enroll();
      expect(await livingHomeBrowsers(f.database).execute()).toEqual([{ id: next.runnerId }]);
      expect(await ownBrowserRunner(f.database, userId)).toBe(next.runnerId);
      // It is there before the Linux machine its agents run on, and waits for that one.
      expect(await seed()).toBe("waiting");
      expect(await profiles()).toEqual([]);
      await enrollTestRunner(f.store, {
        createdBy: null,
        environmentId: createId("environment"),
        name: "Cloud Computer",
        runnerId: createId("runner"),
        tokenSuffix: "next-main",
      });
      expect(await seed()).toBe("settled");
      expect(await profiles()).toEqual([{ homeRunnerId: next.runnerId, name: "Personal" }]);
      expect(await seed()).toBe("settled");
      expect(await profiles()).toHaveLength(1);
    });

  test("a change onto a device leaves that Mac once, as the main computer", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-promote");
    await f.enablePersonalRemoteAccess();
    const device = await ownersDevice(f, task.userId);
    const deviceRow = await selfDevice(f, device.runnerId);

    const report = await adopt(f, {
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
        accessPolicy: sql`jsonb_set(access_policy, '{rules,apps}', '"refuse"') || '{"use": false, "browser": false, "agents": false, "apps": false}'::jsonb`,
      })
      .where("id", "=", (await selfDevice(f, device.runnerId)).id)
      .returning(["accessPolicyRevision"])
      .executeTakeFirstOrThrow();

    await adopt(f, {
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

  for (const beforeMain of [false, true]) {
    test(`the new computer issues its own messaging service and retires old grants (before main ${beforeMain})`, async ({
      storeFixture: f,
    }) => {
      if (beforeMain) {
        const id = createId("deployment");
        const owner = createId("user");
        await sql`insert into deployments(id,singleton_key,active_host_instance_id,canonical_origin,lifecycle,deployment_shape) values(${id},'primary',${createId("hostInstance")},'https://previous.example.com','active','{"kind":"personal"}')`.execute(
          f.database,
        );
        await sql`insert into users(id,display_name,email,email_verified) values(${owner},'Alex','alex@example.invalid',true)`.execute(
          f.database,
        );
        await f.database
          .insertInto("clientSyncState")
          .values({ deploymentId: id, ready: true })
          .execute();
        await f.store.createRunnerEnrollment({
          allowedModules: ["agents", "shell"],
          createdBy: owner,
          expiresAt: new Date(Date.now() + 600_000),
          id: `ren_${randomUUID()}`,
          idempotencyKey: "approved-first-main",
          name: "Main computer",
          requestFingerprint: "sha256:unconsumed",
          runnerKind: "main",
          mainEnrollmentPurpose: "initial",
          tokenHash: "sha256:unconsumed",
        });
      } else await f.createRunFixture("adopt-messaging");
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

      await adopt(f);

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
      expect(
        await f.database
          .selectFrom("runnerEnrollments")
          .select("id")
          .where("idempotencyKey", "=", "approved-first-main")
          .execute(),
      ).toHaveLength(0);
    });
  }

  test("a change carries the token derivation salt an earlier restore set", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("adopt-token-salt");
    expect(await deploymentTokenDerivationSalt(f.database)).toBeNull();

    await adopt(f);
    expect(await deploymentTokenDerivationSalt(f.database)).toBeNull();

    const salt = "s".repeat(43);
    await f.database.updateTable("deployments").set({ tokenDerivationSalt: salt }).execute();
    await adopt(f);
    expect(await deploymentTokenDerivationSalt(f.database)).toBe(salt);
  });

  test("takes no file for unused that a device may keep since the archive was written", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("adopt-withdrawn-files");
    const attachments = new AttachmentStore(f.database);
    const upload = (key: string) =>
      attachments.reserve({
        uploaderId: userId,
        name: "note.txt",
        mediaType: "text/plain",
        sizeBytes: 5,
        idempotencyKey: key,
      });
    const { id } = await upload("before");
    expect(await attachments.get(id)).toMatchObject({ soleUse: true });
    await adopt(f);
    expect(await attachments.get(id)).toMatchObject({ soleUse: false });
    expect(await upload("after")).toMatchObject({ soleUse: true });
  });
});

const remoteAccessChanges = (f: StoreFixture) =>
  f.database.selectFrom("personalRemoteAdministration").select("state").execute();

/**
 * Failure mode: a sign-out was cut short, or had failed, when the database was copied. The new
 * computer's app carried it out there, or offered to try it again.
 */
async function askForRemoteAccessChanges(f: StoreFixture): Promise<void> {
  const task = await f.createRunFixture("adopt-remote-access-change");
  const intent = jsonValue({ action: "unlink" as const });
  for (const state of ["succeeded", "failed", "pending", "running"] as const) {
    const id = randomUUID();
    await f.database
      .insertInto("personalRemoteAdministration")
      .values({
        id,
        executionId: id,
        requestedIntent: intent,
        requestedBy: task.userId,
        idempotencyKey: id,
        intent,
        state,
        detail: null,
      })
      .execute();
  }
}

describeStore("restoring a backup", (test) => {
  async function restore(f: StoreFixture, personalLinux = false, fence?: RestoreFence) {
    const db = ofNoCompany(createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 }));
    const now = new Date();
    try {
      if (fence) await clearRestoredMainComputer(db, now);
      await settleRestoredWork(db, now);
      await withDatabaseTransaction(db, (tx) =>
        holdAfterRestore(
          tx,
          now,
          fence && ((held) => installRestoreFence(held, fence, now)),
          personalLinux,
          fence?.snapshotCreatedAt,
        ),
      );
    } finally {
      await db.destroy();
    }
    return (await readMainComputer(f.database))!.restoreId!;
  }
  test("takes no open Remote access change along", async ({ storeFixture: f }) => {
    await askForRemoteAccessChanges(f);
    await restore(f);
    await expect(remoteAccessChanges(f)).resolves.toEqual([{ state: "succeeded" }]);
  });
  test("restoring a copy in progress forgets the preparation and never resumes it as a move", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("restore-preparation");
    await ensureMainComputerRow(f.database);
    const target = { kind: "cloud-computer", computerId: "cc_1" };
    await writeMainComputerChange(f.database, { step: "copying", ahead: "copying", target });
    await expect(restore(f)).rejects.toThrow(/Home in a move/u);
    await writeMainComputerChange(f.database, { step: "waiting", ahead: "copying", target });
    const id = await restore(f);
    expect(await readMainComputer(f.database)).toMatchObject({ change: null, restoreId: id });
    await resumeAfterRestore(f.database, id);
    expect((await readMainComputer(f.database))!.change).toBeNull();
  });
  test("takes a backup made after a move that ended by itself, and none of an open move", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("adopt-stayed");
    await ensureMainComputerRow(f.database);
    await writeMainComputerChange(f.database, { step: "beginning" });
    await expect(restore(f)).rejects.toThrow(/Home in a move/u);
    const stayed = { reason: "disk-full", at: new Date().toISOString() } as const;
    await writeMainComputerChange(f.database, null, stayed);
    // Nothing but the sentence is left of the move, for every reader of the row.
    const ended = await readMainComputer(f.database);
    expect(ended).toMatchObject({ change: null, stayed });
    expect(mainComputerStatus(ended)).toMatchObject({ state: "ok", change: null, stayed });
    await restore(f);
    // It was about the computer the backup is from.
    expect(mainComputerStatus(await readMainComputer(f.database))?.stayed).toBeUndefined();
  });
  test("takes its Account's fence, waits for a lease, and refuses an older fence", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-fenced");
    const queued = await f.enqueueHumanTrigger({
      requestedBy: task.userId,
      threadId: task.threadId,
      content: [{ type: "text", text: "Queued" }],
      idempotencyKey: "adopt-fenced",
    });
    const credential = (digit: string) => `osc_${digit.repeat(43)}`;
    const fence = (epoch: number, digit: string) => ({ epoch, hostCredential: credential(digit) });
    // Not a Home of an Account: there is nothing to fence.
    await expect(restore(f, true, fence(2, "b"))).rejects.toThrow(/not linked/u);
    const now = new Date();
    await f.database
      .insertInto("personalRemoteAccountLink")
      .values({
        singletonKey: "opensteer-account",
        challengeId: `phc_${randomUUID()}`,
        grantId: `phg_${randomUUID()}`,
        issuer: "https://account.example.test",
        hostCredential: credential("a"),
        linkGeneration: "g".repeat(43),
        state: "active",
        subject: `acct_${randomUUID()}`,
        linkedAt: now,
        updatedAt: now,
      })
      .execute();
    // The snapshot was started once without its fence: its Account told it that it is superseded.
    const backup = new Date("2026-12-24T19:52:45.000Z");
    const superseded = { supersededEpoch: 2, supersededAt: now, leaseRenewedAt: backup };
    await f.database
      .insertInto("mainComputer")
      .values({ singletonKey: "primary", change: null, ...superseded })
      .onConflict((one) => one.column("singletonKey").doUpdateSet(superseded))
      .execute();
    const held = async () => {
      const { epoch } = await f.database
        .selectFrom("deployments")
        .select("epoch")
        .executeTakeFirstOrThrow();
      const { hostCredential } = await f.database
        .selectFrom("personalRemoteAccountLink")
        .select("hostCredential")
        .executeTakeFirstOrThrow();
      return { epoch, hostCredential };
    };

    // The second fence, after the first was lost on the way; and the same step again.
    await restore(f, true, fence(3, "c"));
    // Older handoffs only have the lease renewal as an estimate, here two minutes early.
    expect(mainComputerStatus(await readMainComputer(f.database))?.restoredFrom).toBe(
      backup.toISOString(),
    );
    const snapshotCreatedAt = new Date("2026-12-24T11:54:45-08:00");
    const handoff = { ...fence(3, "c"), snapshotCreatedAt };
    const last = await restore(f, true, handoff);
    expect(await held()).toEqual(fence(3, "c"));
    const row = await readMainComputer(f.database);
    expect(row).toMatchObject({
      leaseUntil: null,
      supersededEpoch: null,
      restoreStandalone: false,
    });
    expect(mainComputerStatus(row)?.restoredFrom).toBe(snapshotCreatedAt.toISOString());
    for (const stale of [fence(2, "b"), fence(3, "d"), fence(4, "c")])
      await expect(restore(f, true, stale)).rejects.toThrow(/not the newest fence/u);
    expect(await held()).toEqual(fence(3, "c"));

    // Resume alone starts nothing: work waits for the lease only this machine can take.
    expect(mainComputerStatus(await readMainComputer(f.database))?.restoredFrom).toBe(
      snapshotCreatedAt.toISOString(),
    );
    await resumeAfterRestore(f.database, last);
    expect(mainComputerStanding(await readMainComputer(f.database), new Date())).toBe(
      "waiting-to-confirm",
    );
    expect(await f.store.claimCommand(queued.command.id, "held")).toBeNull();
    const renewed = await recordLeaseRenewed(f.database, {
      leaseUntil: new Date(Date.now() + 60_000),
      renewedAt: new Date(),
    });
    expect(mainComputerStatus(renewed)).toMatchObject({
      state: "ok",
      restoredFrom: snapshotCreatedAt.toISOString(),
    });
    expect(mainComputerStatus(renewed)).not.toHaveProperty("restoreId");
    expect(await f.store.claimCommand(queued.command.id, "leased")).not.toBeNull();
  });
  test("resumes a restored Home with a missed schedule over the bound", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("restore-cron-bound");
    const { trigger } = await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: task.threadId,
      createdBy: task.userId,
      idempotencyKey: "restore-cron-bound",
      name: "Morning",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    const expression = "*,*,*,*,* 9 * * *";
    await f.database
      .updateTable("triggerRevisions")
      .set({ source: sql`jsonb_set(source, '{schedule,expression}', ${jsonValue(expression)})` })
      .where("triggerId", "=", trigger.id)
      .execute();
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 60_000) })
      .where("id", "=", trigger.id)
      .execute();
    await resumeAfterRestore(f.database, await restore(f));
    expect(await readMainComputer(f.database)).toBeUndefined();
    expect(
      await f.database
        .selectFrom("triggers")
        .select(["status", "pausedBy", "nextFireAt", "pauseReason"])
        .where("id", "=", trigger.id)
        .executeTakeFirst(),
    ).toEqual({
      status: "paused",
      pausedBy: "system",
      nextFireAt: null,
      pauseReason: `Invalid cron expression: ${expression}`,
    });
  });
  test("holds a queued Run, skips missed schedules and starts at the next regular time", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-queued-change");
    const queued = await f.enqueueHumanTrigger({
      requestedBy: task.userId,
      threadId: task.threadId,
      content: [{ type: "text", text: "Queued" }],
      idempotencyKey: "adopt-queued-change",
    });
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
    await f.database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 60_000) })
      .where("id", "=", created.trigger.id)
      .execute();
    const now = new Date();

    const old = await restore(f);
    const salt = await deploymentTokenDerivationSalt(f.database);
    expect(salt).toBeTruthy();
    const id = await restore(f);
    expect(await deploymentTokenDerivationSalt(f.database)).not.toBe(salt);
    await expect(resumeAfterRestore(f.database, old)).rejects.toThrow(/no longer/);
    expect((await f.triggers.claimDueSchedules()).occurrences).toHaveLength(0);
    expect(await f.store.claimCommand(queued.command.id, "held")).toBeNull();
    expect(
      await f.database
        .selectFrom("runs")
        .select("status")
        .where("id", "=", queued.run.id)
        .executeTakeFirst(),
    ).toEqual({ status: "queued" });
    await resumeAfterRestore(f.database, id);
    expect(await readMainComputer(f.database)).toBeUndefined();
    expect((await f.triggers.claimDueSchedules()).occurrences).toHaveLength(0);
    const trigger = await f.database
      .selectFrom("triggers")
      .select("nextFireAt")
      .where("id", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(trigger.nextFireAt!.getTime()).toBeGreaterThan(now.getTime());
    expect((await f.triggers.claimDueSchedules(trigger.nextFireAt!)).occurrences).toHaveLength(1);
    expect(await f.store.claimCommand(queued.command.id, "resumed")).not.toBeNull();
  });
  test("repeats no firing the backup still had open", async ({ storeFixture: f }) => {
    const task = await f.createRunFixture("restore-open-work");
    await f.triggers.create({
      actorThreadId: null,
      anchorThreadId: task.threadId,
      createdBy: task.userId,
      idempotencyKey: "restore-open-work-hook",
      name: "Hook",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: "wh_restore1234567890123456789012345",
    });
    const deliver = async (id: string) =>
      (
        await f.triggers.enqueueWebhook({
          headers: {},
          method: "POST",
          payload: { id },
          routeKey: "wh_restore1234567890123456789012345",
        })
      ).occurrence;
    const claimed = await deliver("claimed");
    const waiting = await deliver("waiting");
    await f.store.claimCommand(claimed.commandId, "before-the-backup");

    await restore(f);
    await resumeAfterRestore(f.database, await restore(f));

    const firings = await f.database
      .selectFrom("triggerOccurrences")
      .innerJoin("commands", "commands.id", "triggerOccurrences.commandId")
      .select(["triggerOccurrences.status", "commands.status as command"])
      .where("triggerOccurrences.id", "in", [claimed.id, waiting.id])
      .execute();
    expect(firings).toEqual([
      { status: "unknown", command: "unknown" },
      { status: "unknown", command: "unknown" },
    ]);
  });
  test("a message that was waiting runs only after its agent read that it may have done it before", async ({
    storeFixture: f,
  }) => {
    const waitingTask = async (label: string, reports = 0) => {
      const task = await f.createRunFixture(label);
      const send = (text: string, policy: "queue" | "report") =>
        f.store.enqueueThreadInput({
          content: [{ type: "text", text }],
          idempotencyKey: `${label}-${policy}`,
          policy,
          requestedBy: task.userId,
          source: { kind: "human" },
          threadId: task.threadId,
        });
      await send("Send the mail", "queue");
      if (reports > 0) {
        const { message: first } = await send("A report", "report");
        const message = await f.database
          .selectFrom("messages")
          .selectAll()
          .where("id", "=", first.id)
          .executeTakeFirstOrThrow();
        const { approvalSort: _, ...input } = await f.database
          .selectFrom("threadInputs")
          .selectAll()
          .where("messageId", "=", first.id)
          .executeTakeFirstOrThrow();
        const copies = Array.from({ length: reports - 1 }, (_copy, index) => ({
          id: createId("message"),
          rank: 1_000 + index,
        }));
        await f.database
          .insertInto("messages")
          .values(
            copies.map(({ id, rank }) => ({
              ...message,
              id,
              sequence: rank,
              author: jsonValue(message.author),
              content: jsonValue(message.content),
            })),
          )
          .execute();
        await f.database
          .insertInto("threadInputs")
          .values(
            copies.map(({ id, rank }) => ({
              ...input,
              messageId: id,
              queueRank: rank * 1_000_000,
              idempotencyKey: `${label}-${rank}`,
              authoritySource: jsonValue(input.authoritySource),
              replyTarget: null,
            })),
          )
          .execute();
        await f.database
          .updateTable("threads")
          .set({ nextMessageSequence: "5000" })
          .where("id", "=", task.threadId)
          .execute();
      }
      return task;
    };
    const idle = await waitingTask("restore-waiting-idle");
    const removed = await waitingTask("restore-waiting-removed");
    // The note would come after more reports than a Run reads.
    const crowded = await waitingTask("restore-waiting-crowded", threadReportBatchMaxEntries);
    // No room for one more report.
    const full = await waitingTask("restore-waiting-full", threadReportMaxPendingEntries);
    // A message behind a Run that was at work has no Run of its own yet.
    const behind = await f.startRunFixture("restore-waiting-behind");
    await f.store.enqueueThreadInput({
      content: [{ type: "text", text: "And the second mail" }],
      idempotencyKey: "restore-waiting-behind-next",
      policy: "queue",
      requestedBy: behind.userId,
      source: { kind: "human" },
      threadId: behind.thread.id,
    });
    await f.database
      .updateTable("threads")
      .set({ removedAt: new Date() })
      .where("id", "=", removed.threadId)
      .execute();

    await restore(f);
    // The same restore once more, at another time.
    await f.database
      .updateTable("mainComputer")
      // It held a lease, so its row is its own and outlives Resume.
      .set({ leaseRenewedAt: new Date("2026-12-24T19:52:45.000Z"), restoreStandalone: false })
      .execute();
    await resumeAfterRestore(f.database, await restore(f));
    // An older handoff doesn't say when the copy was made: the estimate outlives Resume.
    const renewed = await recordLeaseRenewed(f.database, {
      leaseUntil: new Date(Date.now() + 60_000),
      renewedAt: new Date(),
    });
    expect(mainComputerStatus(renewed)).toMatchObject({ restoredFrom: "2026-12-24T19:52:45.000Z" });

    const outcome = async (threadId: ThreadId) => {
      // Its computer proved the stop of the Run that was at work.
      const { inputQueuePaused } = await f.database
        .updateTable("threads")
        .set({ unconfirmedStopRunId: null })
        .where("id", "=", threadId)
        .returning("inputQueuePaused")
        .executeTakeFirstOrThrow();
      const run = await f.database
        .selectFrom("runs")
        .innerJoin("commands", "commands.runId", "runs.id")
        .select(["runs.id", "commands.id as commandId"])
        .where("runs.threadId", "=", threadId)
        .where("runs.status", "=", "queued")
        .where("commands.type", "=", "run.execute")
        .where("commands.status", "=", "pending")
        .executeTakeFirstOrThrow();
      const claimed = await f.store.claimCommand(run.commandId, "resumed");
      expect(claimed === null).toBe(inputQueuePaused);
      const notes = await f.database
        .selectFrom("threadInputs")
        .innerJoin("messages", "messages.id", "threadInputs.messageId")
        .select("messages.content")
        .where("threadInputs.runId", "=", run.id)
        .where(sql<boolean>`messages.author->>'cause' in ('restored-from-backup', 'run-recovery')`)
        .execute();
      return { inputQueuePaused, notes: notes.map(({ content }) => JSON.stringify(content)) };
    };
    const warned = {
      inputQueuePaused: false,
      notes: [expect.stringMatching(/brought back to its state of.*as you judge best/u)],
    };
    const held = { inputQueuePaused: true, notes: [] };
    expect(await outcome(idle.threadId)).toEqual(warned);
    expect(await outcome(behind.thread.id)).toEqual(warned);
    expect(await outcome(crowded.threadId)).toEqual(held);
    expect(await outcome(full.threadId)).toEqual(held);
  });
  test("a restore settles what it cut off to the end, and repeats no number a Runner has seen", async ({
    storeFixture: f,
  }) => {
    // More open steps than one batch of a Run's end takes, and a message waiting behind them.
    const large = await f.startRunFixture("restore-large");
    await sql`insert into tool_calls(id,thread_id,run_id,call_id,origin,tool,step,arguments,status,started_at)
      select 'large-'||n,${large.threadId},${large.run.id},'harness:large-'||n,'host-harness',
        '{"name":"read","namespace":"harness"}','{"kind":"other","effect":"write","name":"read"}',
        '{}','open',clock_timestamp()
      from generate_series(1,145) n
    `.execute(f.database);
    await f.store.enqueueThreadInput({
      content: [{ type: "text", text: "And the second mail" }],
      idempotencyKey: "restore-large-next",
      policy: "queue",
      requestedBy: large.userId,
      source: { kind: "human" },
      threadId: large.threadId,
    });
    // The Host knew this one's end and was writing it down.
    const ending = await f.startRunFixture("restore-ending");
    await commitPersonalMutation(f.database, (tx, mutation) =>
      beginPersonalRunFinish(tx, mutation, {
        runId: ending.run.id,
        intent: {
          mode: "host",
          attemptId: null,
          bindingGeneration: ending.bindingGeneration,
          outcome: "completed",
          completedAt: new Date().toISOString(),
          replyMessageId: null,
        },
      }),
    );
    // This one was about to go on after a crash, and the next had just been handed out again. Their
    // notes say nothing of the restore.
    const crash = async (label: string) => {
      const task = await f.startRunFixture(label);
      await commitPersonalMutation(f.database, (tx) =>
        recoverLostRunTransaction(tx, {
          failure: {
            code: "runner_restarted",
            message: "Runner restarted",
            retryable: false,
            status: "failed",
          },
          links: threadPathLinks,
          mayStillRun: true,
          now: new Date(),
          runId: task.run.id,
        }),
      );
      return task;
    };
    const crashed = await crash("restore-crashed");
    const handedOut = await crash("restore-handed-out");
    const { id: commandId } = await f.database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", handedOut.run.id)
      .where("status", "=", "pending")
      .executeTakeFirstOrThrow();
    expect(await f.store.claimCommand(commandId, "before-the-backup")).not.toBeNull();
    await f.bindAgentControlRun(handedOut, handedOut.run.id, handedOut.runnerBootId);
    // This one had not begun. Its number may have been used up since.
    const queued = await f.createRunFixture("restore-queued");
    await f.store.enqueueThreadInput({
      content: [{ type: "text", text: "Send the mail" }],
      idempotencyKey: "restore-queued",
      policy: "queue",
      requestedBy: queued.userId,
      source: { kind: "human" },
      threadId: queued.threadId,
    });
    const tasks = async () =>
      new Map(
        (
          await f.database
            .selectFrom("runs")
            .innerJoin("threads", "threads.id", "runs.threadId")
            .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
            .select(["runs.threadId", "runs.status", "threads.inputQueuePaused"])
            .select(["runs.finishIntent", "providerSessions.bindingGeneration"])
            .execute()
        ).map(({ threadId, ...task }) => [threadId, task]),
      );
    const before = await tasks();

    await restore(f);
    await resumeAfterRestore(f.database, await restore(f));

    const after = await tasks();
    const settled = ({ threadId }: { readonly threadId: ThreadId }) => {
      const { bindingGeneration, ...task } = after.get(threadId)!;
      // Far beyond what the lost time can have counted to.
      return { ...task, unseen: bindingGeneration > before.get(threadId)!.bindingGeneration + 500 };
    };
    const goesOn = { status: "queued", finishIntent: null, inputQueuePaused: false, unseen: true };
    expect({
      large: settled(large),
      queued: settled(queued),
      ending: settled(ending),
      crashed: settled(crashed),
      handedOut: settled(handedOut),
    }).toEqual({
      large: goesOn,
      queued: goesOn,
      ending: { ...goesOn, status: "completed" },
      crashed: { ...goesOn, inputQueuePaused: true },
      handedOut: goesOn,
    });
  });
  test("only a colocated main Runner keeps its key across a restore", async ({
    storeFixture: f,
  }) => {
    await f.createRunFixture("restore-main");
    const main = await mainComputer(f);
    const connect = () =>
      f.store.authenticateRunnerConnection(
        testRunnerDescriptor({
          environmentId: main.environmentId,
          name: "Main computer",
          runnerId: main.runnerId,
          runnerKind: "main",
        }),
      );
    await resumeAfterRestore(f.database, await restore(f));
    await expect(connect()).resolves.toMatchObject({ publicKeyPem: main.publicKeyPem });
    const id = await restore(f, true);
    await expect(connect()).rejects.toMatchObject({ code: "forbidden" });
    await resumeAfterRestore(f.database, id);
    await expect(connect()).rejects.toMatchObject({ code: "forbidden" });
    expect(
      (
        await f.database
          .selectFrom("executionEnvironments")
          .select("runnerId")
          .where("id", "=", main.environmentId)
          .executeTakeFirstOrThrow()
      ).runnerId,
    ).toBe(main.runnerId);
  });
  test("the browser beside a Cloud Computer's Home comes back with its disk, and any other device signs in again", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("restore-own-browser");
    await f.enablePersonalRemoteAccess();
    const laptop = await ownersDevice(f, userId);
    const own = homeBrowser(f, userId, "own");
    await own.start();
    await own.enroll();
    await resumeAfterRestore(f.database, await restore(f, true));
    await own.start();
    await expect(own.connect()).resolves.toMatchObject({ runnerId: own.runnerId });
    await expect(f.store.authenticateRunnerConnection(laptop.descriptor)).rejects.toMatchObject({
      reason: "runner-sign-in-required",
    });
    // Restored with another token, no spare enrollment stands open beside it.
    await homeBrowser(f, userId, "installed-anew").start();
    expect(await openHomeBrowserEnrollments(f)).toEqual([]);
    // No other Home has one beside it, so there its key is a device's like any other.
    await resumeAfterRestore(f.database, await restore(f));
    await expect(own.connect()).rejects.toMatchObject({ reason: "runner-sign-in-required" });
  });
  test("a removed browser of the Home stays removed through a restore, its token too", async ({
    storeFixture: f,
  }) => {
    const { userId } = await f.createRunFixture("restore-removed-browser");
    await f.enablePersonalRemoteAccess();
    const own = homeBrowser(f, userId, "own");
    await own.start();
    await own.enroll();
    await revokeRunner(f.database, threadPathLinks, own.runnerId, userId, {
      allowDeployment: true,
      allowDeploymentBrowserRetirement: true,
    });
    await resumeAfterRestore(f.database, await restore(f, true));
    await own.start();
    await expect(own.connect()).rejects.toMatchObject({ reason: "runner-identity-revoked" });
    await expect(own.enroll()).rejects.toMatchObject({ code: "forbidden" });
    expect(await openHomeBrowserEnrollments(f)).toEqual([]);
  });
  test("a copy from before the Home's browser came in lets it in", async ({ storeFixture: f }) => {
    const { userId } = await f.createRunFixture("restore-before-browser");
    await f.enablePersonalRemoteAccess();
    const own = homeBrowser(f, userId, "own");
    await own.start();
    const restoreId = await restore(f, true);
    // The restore ends what stood open, and nothing opens it before its person's word.
    await expect(own.start()).rejects.toMatchObject({ standing: "waiting-to-confirm" });
    expect(await openHomeBrowserEnrollments(f)).toEqual([]);
    await resumeAfterRestore(f.database, restoreId);
    await own.start();
    await expect(own.enroll()).resolves.toMatchObject({ runnerId: own.runnerId });
  });
  test("a lease cannot resume work and Resume cannot sign agents or devices back in", async ({
    storeFixture: f,
  }) => {
    const task = await f.createRunFixture("adopt-sign-in-change");
    await f.enablePersonalRemoteAccess();
    const connections = new AgentConnectionStore(f.database);
    const tokenHash = "sha256:agent-change";
    const { connection } = await connections.createToken({
      userId: task.userId,
      connectionId: `mcn_${randomUUID()}`,
      label: "Script",
      accessMode: "approval-required",
      grant: { scope: "selected", tasks: false, resources: [] },
      tokenHash,
    });
    await connections.update(task.userId, {
      connectionId: connection.id,
      expectedRevision: 1,
      grant: { scope: "everything" },
    });
    expect(await connections.authenticate(tokenHash)).not.toBeNull();
    const index =
      await sql`select indexname from pg_indexes where tablename = 'agent_access_notices'
      and indexdef like '%(agent_connection_id)%'`.execute(f.database);
    expect(index.rows).toHaveLength(1);
    const notices = () => f.database.selectFrom("agentAccessNotices").select("id").execute();
    expect(await notices()).toHaveLength(2);
    const personSession = await session(f, task.userId);
    const device = await ownersDevice(f, task.userId);

    await ensureMainComputerRow(f.database);
    const renew = () =>
      recordLeaseRenewed(f.database, {
        leaseUntil: new Date(Date.now() + 60000),
        renewedAt: new Date(),
      });
    await renew();
    const id = await restore(f);
    expect(await renew()).toBeUndefined();
    expect(await notices()).toEqual([]);
    expect(await connections.authenticate(tokenHash)).toBeNull();
    expect(
      await f.database
        .selectFrom("authSessions")
        .select("id")
        .where("id", "=", personSession)
        .execute(),
    ).toHaveLength(0);
    await resumeAfterRestore(f.database, id);
    expect((await renew())?.leaseUntil).toBeTruthy();
    expect(await connections.authenticate(tokenHash)).toBeNull();
    await expect(f.store.authenticateRunnerConnection(device.descriptor)).rejects.toMatchObject({
      code: "forbidden",
    });
    await device.bind(await session(f, task.userId));
    await expect(f.store.authenticateRunnerConnection(device.descriptor)).resolves.toBeDefined();
  });
  test("does not resend messages, and lets what it was running go on with the gap named", async ({
    storeFixture: f,
  }) => {
    const running = await f.startRunFixture("restore-running");
    const backup = { leaseRenewedAt: new Date("2026-12-24T19:52:45.000Z") };
    await f.database
      .insertInto("mainComputer")
      .values({ singletonKey: "primary", change: null, ...backup })
      .onConflict((one) => one.column("singletonKey").doUpdateSet(backup))
      .execute();
    const { configured, conversationId } = await f.createChannelDeliveryFixture("adopt-change");
    const delivery = (status: "pending" | "leased" | "attempt-started" | "retryable-failed") =>
      f.insertChannelDelivery({ accountId: configured.account.id, conversationId, status });
    const ids = {
      pending: await delivery("pending"),
      leased: await delivery("leased"),
      started: await delivery("attempt-started"),
      retrying: await delivery("retryable-failed"),
    };

    const id = await restore(f);
    const [waiting] = await f.database
      .selectFrom("commands")
      .select("id")
      .where("runId", "=", running.run.id)
      .where("status", "=", "pending")
      .execute();
    expect(await f.store.claimCommand(waiting!.id, "before-resume")).toBeNull();
    await resumeAfterRestore(f.database, id);
    const rows = await f.database
      .selectFrom("bridgeDeliveries")
      .select(["status", "claimOwner"])
      .where("id", "in", Object.values(ids))
      .execute();
    expect(rows).toEqual(Array(4).fill({ status: "unknown", claimOwner: null }));
    const run = await f.database
      .selectFrom("runs")
      .innerJoin("commands", "commands.runId", "runs.id")
      .innerJoin("messages", "messages.runId", "runs.id")
      .select(["runs.status", "commands.id as commandId", "messages.content"])
      .where("runs.id", "=", running.run.id)
      .where("commands.status", "=", "pending")
      .where(sql<boolean>`messages.author->>'cause' = 'run-recovery'`)
      .executeTakeFirstOrThrow();
    expect(run.status).toBe("queued");
    expect(JSON.stringify(run.content)).toMatch(
      /state of about 2026-12-24 19:52 UTC.*mails you may have sent.*as you judge best/u,
    );
    await f.database
      .updateTable("mainComputer")
      .set({ leaseUntil: new Date(Date.now() + 60_000) })
      .execute();
    expect(await f.store.claimCommand(run.commandId, "resumed")).not.toBeNull();
  });
});
