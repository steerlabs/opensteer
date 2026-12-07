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

});
