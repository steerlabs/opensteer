import {
  createId,
  HarnessIdSchema,
  ModelSelectionSchema,
  PendingRequestSchema,
  type Request,
  type RequestId,
  type ThreadId,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { expect, it } from "vitest";
import { ofNoCompany } from "./company.test-support.js";
import { createDatabase } from "./connection.js";
import { memoryPassesEndMigrationName } from "./memory-passes-end-migration.js";
import {
  migrateToLatest,
  migrationProvider,
  retainedChangeBytesMigrationName,
} from "./migrations.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { refreshRequestState, requestInsert } from "./request-persistence.js";
import { emptyPublicSchema } from "./released-home.test-support.js";
import { createRunFinishDrain } from "./run-finalization.js";
import { threadPathLinks } from "./store-primitives.js";
import { cloneTestDatabase } from "./test-database.test-support.js";
import { createThread, enqueueThreadInput } from "./thread-store.js";
import { TriggerStore } from "./trigger-store.js";

/** The schema of the Home just before memory passes ended, with the column today's commits write. */
const before = {
  async getMigrations() {
    return Object.fromEntries(
      Object.entries(await migrationProvider().getMigrations()).filter(
        ([name]) =>
          name < memoryPassesEndMigrationName || name === retainedChangeBytesMigrationName,
      ),
    );
  },
};

it("ends the memory passes of a Home, whatever they were doing, and keeps the rest of it", async () => {
  const clone = await cloneTestDatabase("host");
  const db = ofNoCompany(createDatabase({ connectionString: clone.url }));
  try {
    await sql.raw(emptyPublicSchema()).execute(db);
    await migrateToLatest(db, before);
    const { userId, environmentId } = await seedPersonalFixture(db, "/tmp/memory-passes-end");
    const harnessInstanceId = createId("harnessInstance");
    await db
      .insertInto("harnessInstances")
      .values({
        id: harnessInstanceId,
        environmentId,
        driverKind: HarnessIdSchema.parse("codex"),
        sourceId: "codex",
        name: "Fixture",
        config: {},
        runtimeRevision: 1,
        enabled: true,
        isDefault: true,
        stateKind: "ambient",
        removedAt: null,
      })
      .execute();
    const triggers = new TriggerStore(db);
    const automation = async (title: string, systemRole: string | null) => {
      const { thread } = await createThread(db, {
        environmentId,
        harnessInstanceId,
        modelSelection: ModelSelectionSchema.parse({
          providerId: "openai",
          modelId: "gpt-6.1-terra",
          options: {},
        }),
        createdBy: userId,
        idempotencyKey: title,
        title,
      });
      const { trigger } = await triggers.create({
        actorThreadId: null,
        anchorThreadId: thread.id,
        createdBy: userId,
        idempotencyKey: title,
        name: title,
        script: { interpreter: null, text: "console.log('ok')" },
        source: {
          kind: "schedule",
          schedule: { kind: "cron", expression: "*/30 * * * *", timezone: "UTC" },
        },
      });
      await sql`update triggers set system_role = ${systemRole}, waiting_reason = ${
        systemRole && "Waiting for an AI account"
      } where id = ${trigger.id}`.execute(db);
      return { threadId: thread.id, triggerId: trigger.id };
    };
    const fire = (triggerId: typeof light.triggerId) =>
      triggers.enqueueManual({ actorThreadId: null, ownerId: userId, triggerId });
    const say = (
      threadId: ThreadId,
      key: string,
      source: Parameters<typeof enqueueThreadInput>[1]["source"],
    ) =>
      enqueueThreadInput(db, {
        threadId,
        requestedBy: userId,
        source,
        policy: "queue",
        content: [{ type: "text", text: key }],
        idempotencyKey: key,
      });

    // The first passes ran in ordinary tasks, listed like any other. The person wrote in one.
    const light = await automation("Memory light pass", "memory-light");
    const nightly = await automation("Memory nightly pass", "memory-nightly");
    const own = await automation("Morning briefing", null);
    const { run: underWay } = await say(nightly.threadId, "What do you know of me?", {
      kind: "human",
    });
    await db
      .updateTable("runs")
      .set({ status: "waiting" })
      .where("id", "=", underWay!.id)
      .execute();

    // One wake became a Run that never started, and another waits behind it.
    const woken = await fire(light.triggerId);
    await sql`update trigger_occurrences set status = 'running' where id = ${woken.id}`.execute(db);
    const queued = await say(light.threadId, "first wake", {
      kind: "trigger",
      occurrenceId: woken.id,
    });
    const waiting = await say(light.threadId, "second wake", {
      kind: "trigger",
      occurrenceId: woken.id,
    });
    expect(queued.run).toMatchObject({ status: "queued" });
    expect(waiting.run).toBeNull();
    await sql`update trigger_occurrences set status = 'succeeded', completed_at = now()
      where id = ${woken.id}`.execute(db);
    const ask = async (
      threadId: ThreadId,
      origin: Pick<Request, "originatingRunId" | "originatingOccurrenceId" | "mode">,
    ) => {
      const request = PendingRequestSchema.parse({
        ...origin,
        callId: createId("message"),
        cancellationReason: null,
        createdAt: new Date().toISOString(),
        id: createId("request"),
        kind: origin.mode === "live" ? "harness.approval" : "person.question",
        originatingThreadId: threadId,
        payload: { kind: origin.mode === "live" ? "harness.approval" : "person.question" },
        presentation: {
          kind: "choice",
          options: [{ hint: "allow-once", id: "allow", label: "Allow" }],
          title: "May I read this?",
        },
        requestedBy: userId,
        requiredActor: "owner",
        resolvedAt: null,
        resolvedBy: null,
        response: null,
        status: "pending",
      });
      await commitPersonalMutation(db, async (tx) => {
        await tx.insertInto("requests").values(requestInsert(request)).execute();
        await refreshRequestState(tx, request.id);
      });
      return request.id;
    };
    const asked = await ask(light.threadId, {
      mode: "durable",
      originatingOccurrenceId: woken.id,
      originatingRunId: null,
    });
    const waitedOn = await ask(nightly.threadId, {
      mode: "live",
      originatingOccurrenceId: null,
      originatingRunId: underWay!.id,
    });
    const unsent = await fire(nightly.triggerId);
    const ownUnsent = await fire(own.triggerId);
    await sql`update threads set latest_run_completed_at = now() where id in
      (${light.threadId}, ${own.threadId})`.execute(db);

    // An update from far back writes a pass's row in the transaction that then ends it (0201).
    const fromFarBack = {
      getMigrations: async () => ({
        ...(await migrationProvider().getMigrations()),
        "0266_writes_passes": {
          up: async (tx: Kysely<unknown>) => {
            await sql`update triggers set name = name`.execute(tx);
          },
        },
      }),
    };
    expect((await migrateToLatest(db, fromFarBack)).error).toBeUndefined();
    await createRunFinishDrain(db, threadPathLinks, {
      now: Date.now,
      onError: (error) => {
        throw error;
      },
    })();

    const trigger = (id: string) =>
      db
        .selectFrom("triggers")
        .selectAll()
        .where("id", "=", id as never)
        .executeTakeFirstOrThrow();
    const thread = (id: string) =>
      db
        .selectFrom("threads")
        .selectAll()
        .where("id", "=", id as never)
        .executeTakeFirstOrThrow();
    for (const pass of [light, nightly]) {
      expect(await trigger(pass.triggerId)).toMatchObject({ status: "archived", nextFireAt: null });
      expect(await trigger(pass.triggerId)).not.toHaveProperty("systemRole");
      expect(await thread(pass.threadId)).toMatchObject({
        doneAt: expect.any(Date),
        doneBy: "quiet",
        removedAt: null,
      });
    }
    // Nobody's listed task, but for the one the person wrote in: they find it among their Done ones.
    expect(await thread(light.threadId)).toMatchObject({
      purpose: "background-job",
      pendingRequestCount: 0,
      status: "idle",
    });
    expect(await thread(nightly.threadId)).toMatchObject({
      purpose: "task",
      pendingRequestCount: 1,
    });
    // What a pass asked is closed, but for what a Run under way still waits on.
    const request = (id: RequestId) =>
      db
        .selectFrom("requests")
        .select(["status", "cancellationReason"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    expect(await request(asked)).toEqual({
      status: "cancelled",
      cancellationReason: "thread-archived",
    });
    expect(await request(waitedOn)).toEqual({ status: "pending", cancellationReason: null });
    expect(await trigger(own.triggerId)).toMatchObject({
      status: "active",
      nextFireAt: expect.any(Date),
    });
    expect(await thread(own.threadId)).toMatchObject({ purpose: "task", doneAt: null });

    const occurrence = (id: string) =>
      db
        .selectFrom("triggerOccurrences")
        .innerJoin("commands", "commands.id", "triggerOccurrences.commandId")
        .select(["triggerOccurrences.status", "commands.status as command"])
        .where("triggerOccurrences.id", "=", id as never)
        .executeTakeFirstOrThrow();
    expect(await occurrence(unsent.id)).toEqual({ status: "canceled", command: "failed" });
    expect(await occurrence(ownUnsent.id)).toEqual({ status: "pending", command: "pending" });
    // Nothing of a pass is left to send, and what it said stays in its worker.
    expect(
      await db
        .selectFrom("commands")
        .select("id")
        .where("threadId", "=", light.threadId)
        .where("type", "=", "run.execute")
        .where("status", "in", ["pending", "dispatched"])
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom("runs")
        .select(["status", "finishIntent"])
        .where("threadId", "=", light.threadId)
        .execute(),
    ).toEqual([{ status: "interrupted", finishIntent: null }]);
    expect(
      await db
        .selectFrom("threadInputs")
        .select("state")
        .where("threadId", "=", light.threadId)
        .execute(),
    ).toEqual([{ state: "cancelled" }, { state: "cancelled" }]);
    expect(
      await db
        .selectFrom("messages")
        .select(({ fn }) => fn.countAll<string>().as("count"))
        .where("threadId", "=", light.threadId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ count: "2" });
    // Only the person's own task counts as unread, and only what still waits as asked.
    expect(
      await db
        .selectFrom("clientSyncState")
        .select(["unreadTaskCount", "pendingRequestCount"])
        .executeTakeFirstOrThrow(),
    ).toEqual({ unreadTaskCount: 1, pendingRequestCount: 1 });
    expect(await triggers.listForOwner({ ownerId: userId })).toMatchObject([{ id: own.triggerId }]);
  } finally {
    await db.destroy();
    await clone.drop();
  }
});
