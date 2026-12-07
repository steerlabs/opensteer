import { randomUUID } from "node:crypto";
import { createId, runTerminationUnprovenCode } from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { createDatabase } from "./connection.js";
import { completeDeploymentAdoption } from "./deployment-adoption.js";
import { threadPathLinks } from "./store-primitives.js";
import {
  describeStore,
  type StoreFixture,
} from "./store.integration.test-support.js";

/**
 * Adopts the fixture's own database as if it had just been restored from an archive made at
 * `archiveCreatedAt`: the marker an adoption begins with, then the adoption itself.
 */
async function adopt(
  f: StoreFixture,
  kind: "change" | "restore",
  options: { readonly archiveCreatedAt?: Date; readonly now?: Date } = {},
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
          environmentId: createId("environment"),
        },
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

});
