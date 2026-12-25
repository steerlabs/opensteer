import { personTaskReader } from "./task-reader.js";
import { personalFixtureOwner } from "./personal-run-fixture.test-support.js";
import { commitPersonalMutation, installPersonalMutationHooks } from "./personal-mutation.js";

import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
  recordTestDatabaseSetup,
} from "./test-database.test-support.js";
import { randomUUID } from "node:crypto";
import {
  HarnessIdSchema,
  MessageAuthorSchema,
  ModelSelectionSchema,
  ThreadAccessModeSchema,
  createId,
  type MessageId,
  type RunnerId,
  type ThreadId,
  type TriggerId,
  type UserId,
} from "@opensteer/core";
import type { RunnerDescriptor } from "@opensteer/protocol";
import type { TriggerOccurrence } from "@opensteer/triggers";
import { sql } from "kysely";
import { describe, expect, it as baseIt } from "vitest";
import { AutomationFailureStore, recordAutomationFailure } from "./automation-failure-store.js";
import { createDatabase } from "./connection.js";
import { NotificationStore } from "./notification-store.js";
import { jsonValue } from "./store-primitives.js";
import { OpensteerStore } from "./store.js";
import { TriggerStore } from "./trigger-store.js";
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
/**
 * Half a day from now. These tests fire what is due in the next two minutes, so at a fixed hour the
 * daily automations beside it would fire as well, once a day.
 */
const farHour = `0 ${(new Date().getUTCHours() + 12) % 24} * * *`;
const modelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});

/**
 * An automation that stops working must reach the Thread it is anchored to:
 * a one-shot schedule whose only run failed — by its program, a Host restart
 * or a Runner disconnect — and a schedule or watch the Host auto-paused. The
 * notice is written in the transaction that ended the automation, so it is
 * never lost between the failure and the message.
 */
integration.sequential("automation failure notices", () => {
  async function createTestFixture() {
    const clone = await cloneTestDatabase("host");
    const databaseUrl = clone.url;
    const { database } = await ownTestDatabaseProducer(databaseUrl, async () => {
      const database = createDatabase({
        applicationName: "opensteer-automation-failure-integration-test",
        connectionString: databaseUrl,
        maxConnections: 4,
      });
      return {
        database,
        close: () => database.destroy(),
      };
    });
    const store = new OpensteerStore(database);
    const triggers = new TriggerStore(database);
    const notices = new AutomationFailureStore(database);
    async function storedNotices() {
      return database
        .selectFrom("automationFailureNotices")
        .select(["activationId", "detail", "occurrenceId", "reason", "settledAt", "triggerId"])
        .orderBy("createdAt", "asc")
        .execute();
    }
    async function createFixture(suffix: string): Promise<Fixture> {
      const personal = await personalFixtureOwner(database, databaseUrl);
      const { userId, runnerId, environmentId } = personal;
      await enrollRunner({ environmentId, runnerId, suffix, userId: userId });
      const harness = await store.createHarnessInstance({
        config: {
          model: "test",
        },
        driverKind: HarnessIdSchema.parse("native"),
        environmentId,
        name: "Native",
        sourceId: "native",
        stateKind: "isolated",
      });
      const { thread } = await store.createThread({
        createdBy: userId,
        environmentId,
        harnessInstanceId: harness.id,
        idempotencyKey: `thread-${suffix}`,
        modelSelection,
        title: `Anchor ${suffix}`,
      });
      return {
        environmentId,
        runnerId,
        threadId: thread.id,
        userId,
      };
    }
    async function enrollRunner(input: {
      readonly environmentId: ReturnType<typeof createId<"environment">>;
      readonly runnerId: RunnerId;
      readonly suffix: string;
      readonly userId: UserId;
    }): Promise<void> {
      const descriptor: RunnerDescriptor = {
        bootId: `rbt_${randomUUID()}` as RunnerDescriptor["bootId"],
        capabilities: ["filesystem"],
        modules: {
          agents: {
            environmentIds: [input.environmentId],
            harnessDrivers: [
              {
                accessModes: ThreadAccessModeSchema.options,
                driverKind: HarnessIdSchema.parse("native"),
                readiness: "configured",
                steering: true,
                sources: [
                  {
                    fields: [],
                    kind: "first-party",
                    label: "Native",
                    quota: "none",
                    sourceId: "native",
                    stateKinds: ["isolated"],
                  },
                ],
              },
            ],
          },
        },
        name: "Automation test Runner",
        runnerId: input.runnerId,
        runnerKind: "main",
        runtimeVersion: "test",
      };
      await database
        .updateTable("runners")
        .set({
          capabilities: jsonValue(descriptor.capabilities),
          moduleDescriptors: descriptor.modules,
        })
        .where("id", "=", input.runnerId)
        .execute();
    }
    const script = {
      interpreter: null,
      text: "console.log('ok')",
    } as const;
    function createOneShotTrigger(fixture: Fixture, suffix: string) {
      return triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: `one-shot-${suffix}`,
        name: `Reminder ${suffix}`,
        script,
        source: {
          kind: "schedule",
          schedule: {
            at: new Date(Date.now() + 60_000).toISOString(),
            kind: "at",
          },
        },
      });
    }
    function createCronTrigger(fixture: Fixture, suffix: string) {
      return triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: `cron-${suffix}`,
        name: `Daily ${suffix}`,
        script,
        source: {
          kind: "schedule",
          schedule: {
            expression: farHour,
            kind: "cron",
            timezone: "UTC",
          },
        },
      });
    }
    async function fireOneShot(triggerId: TriggerId): Promise<TriggerOccurrence> {
      const due = (await triggers.claimDueSchedules(new Date(Date.now() + 120_000))).occurrences;
      const occurrence = due.find((candidate) => candidate.triggerId === triggerId);
      if (!occurrence) throw new Error("Expected the one-shot schedule to fire");
      return occurrence;
    }
    async function listed(fixture: Fixture) {
      return (
        await triggers.listForOwner({ reader: personTaskReader, ownerId: fixture.userId })
      ).map(({ id }) => id);
    }
    function fireManual(fixture: Fixture, triggerId: TriggerId) {
      return triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId,
      });
    }
    async function detail(triggerId: TriggerId, userId: UserId) {
      const value = await triggers.getForOwner(triggerId, userId, 25, personTaskReader);
      if (!value) throw new Error("Expected Trigger detail");
      return value;
    }
    async function start(
      fixture: Fixture,
      occurrence: TriggerOccurrence,
      runnerBootId: string,
      options?: { readonly sent?: boolean },
    ): Promise<
      TriggerOccurrence & {
        readonly executionGeneration: number;
      }
    > {
      const claimed = await store.claimCommand(occurrence.commandId, `dispatcher-${randomUUID()}`);
      if (!claimed) throw new Error("Expected Trigger command claim");
      const started = await triggers.startExecution({
        commandId: occurrence.commandId,
        runnerBootId,
        runnerId: fixture.runnerId,
      });
      if (options?.sent !== false) {
        await store.markCommandFrameSent(occurrence.commandId);
      }
      return {
        ...occurrence,
        executionGeneration: started.executionGeneration,
      };
    }
    async function complete(
      fixture: Fixture,
      occurrence: TriggerOccurrence,
      status: "failed" | "succeeded",
      suffix: string,
    ): Promise<TriggerOccurrence> {
      const runnerBootId = `boot-${suffix}-${randomUUID()}`;
      const started = await start(fixture, occurrence, runnerBootId);
      const completed = await triggers.completeExecution({
        executionGeneration: started.executionGeneration,
        output: {
          completedAt: new Date().toISOString(),
          error: status === "failed" ? "Program failed" : null,
          exitCode: status === "failed" ? 1 : 0,
          occurrenceId: occurrence.id,
          result:
            status === "succeeded"
              ? {
                  ok: true,
                }
              : null,
          status,
          stderr: status === "failed" ? "failure\n" : "",
          stdout: status === "succeeded" ? "success\n" : "",
        },
        runnerBootId,
        runnerId: fixture.runnerId,
      });
      if (!completed) throw new Error("Expected the current Trigger execution to complete");
      return completed;
    }
    async function failManual(fixture: Fixture, triggerId: TriggerId, suffix: string) {
      return complete(fixture, await fireManual(fixture, triggerId), "failed", suffix);
    }
    async function appendCompletedReply(
      fixture: Fixture,
      runId: ReturnType<typeof createId<"run">>,
      words: string,
    ) {
      const messageId = await database.transaction().execute(async (transaction) => {
        const context = await transaction
          .selectFrom("runs")
          .innerJoin("threads", "threads.id", "runs.threadId")
          .select(["runs.actorPrincipalId", "threads.nextMessageSequence"])
          .where("runs.id", "=", runId)
          .forNoKeyUpdate("threads")
          .executeTakeFirstOrThrow();
        const id = createId("message");
        await transaction
          .insertInto("messages")
          .values({
            actorPrincipalId: context.actorPrincipalId,
            author: jsonValue(
              MessageAuthorSchema.parse({
                displayName: "Opensteer",
                kind: "agent",
                runId,
                threadId: fixture.threadId,
              }),
            ),
            content: jsonValue([
              {
                text: words,
                type: "text",
              },
            ]),
            id,
            kind: "assistant",
            published: true,
            runId,
            sequence: context.nextMessageSequence,
            threadId: fixture.threadId,
          })
          .executeTakeFirstOrThrow();
        await transaction
          .updateTable("threads")
          .set({
            nextMessageSequence: sql`next_message_sequence + 1`,
            updatedAt: new Date(),
          })
          .where("id", "=", fixture.threadId)
          .executeTakeFirstOrThrow();
        return id;
      });
      await commitPersonalMutation(database, async (tx, mutation) => {
        await tx
          .updateTable("runs")
          .set({
            status: "completed",
            completedAt: new Date(),
            terminalReplyMessageId: messageId,
            revision: mutation.sequence,
          })
          .where("id", "=", runId)
          .execute();
        mutation.resetScope(`thread:${fixture.threadId}`);
      });
      return messageId;
    }
    return Object.freeze({
      database,
      store,
      triggers,
      notices,
      storedNotices,
      createFixture,
      enrollRunner,
      script,
      createOneShotTrigger,
      createCronTrigger,
      fireOneShot,
      listed,
      fireManual,
      detail,
      start,
      complete,
      failManual,
      appendCompletedReply,
      databaseUrl,
    });
  }
  type StoreFixture = Awaited<ReturnType<typeof createTestFixture>>;
  const it = baseIt.extend<{
    storeFixture: StoreFixture;
  }>({
    storeFixture: async ({ task }, use) => {
      const started = performance.now();
      const fixture = await createTestFixture();
      recordTestDatabaseSetup(task, started);
      await use(fixture);
    },
  });
  interface Fixture {
    readonly environmentId: ReturnType<typeof createId<"environment">>;
    readonly runnerId: RunnerId;
    readonly threadId: ThreadId;
    readonly userId: UserId;
  }
  it("records a notice when a one-shot schedule's only run fails", async ({ storeFixture }) => {
    const { createFixture, createOneShotTrigger, fireOneShot, complete, storedNotices, notices } =
      storeFixture;
    const fixture = await createFixture("one-shot-failed");
    const created = await createOneShotTrigger(fixture, "one-shot-failed");
    const occurrence = await fireOneShot(created.trigger.id);
    await complete(fixture, occurrence, "failed", "one-shot-failed");
    expect(await storedNotices()).toEqual([
      {
        activationId: null,
        detail: "Exit code 1: Program failed\nfailure",
        occurrenceId: occurrence.id,
        reason: "final-occurrence-failed",
        settledAt: null,
        triggerId: created.trigger.id,
      },
    ]);
    await expect(notices.listDue()).resolves.toEqual([
      {
        anchorThreadId: fixture.threadId,
        anchorThreadTitle: expect.any(String),
        destinationThreadId: fixture.threadId,
        attempts: 0,
        createdBy: fixture.userId,
        detail: "Exit code 1: Program failed\nfailure",
        id: expect.any(String),
        reason: "final-occurrence-failed",
        triggerId: created.trigger.id,
        triggerName: "Reminder one-shot-failed",
      },
    ]);
  });
  it("finishes a one-shot whose run succeeds: no notice, archived, and off its owner's list", async ({
    storeFixture,
  }) => {
    const {
      createFixture,
      createOneShotTrigger,
      fireOneShot,
      listed,
      complete,
      storedNotices,
      detail,
    } = storeFixture;
    const fixture = await createFixture("one-shot-succeeded");
    const created = await createOneShotTrigger(fixture, "one-shot-succeeded");
    const occurrence = await fireOneShot(created.trigger.id);
    await expect(listed(fixture)).resolves.toEqual([created.trigger.id]);
    await complete(fixture, occurrence, "succeeded", "one-shot-succeeded");
    expect(await storedNotices()).toEqual([]);
    const finished = await detail(created.trigger.id, fixture.userId);
    expect(finished.trigger).toMatchObject({
      nextFireAt: null,
      status: "archived",
    });
    expect(finished.occurrences.map(({ status }) => status)).toEqual(["succeeded"]);
    await expect(listed(fixture)).resolves.toEqual([]);
  });
  it("keeps a one-shot run early by hand: its own time is still to come", async ({
    storeFixture,
  }) => {
    const { createFixture, createOneShotTrigger, complete, fireManual, detail, listed } =
      storeFixture;
    const fixture = await createFixture("one-shot-early");
    const created = await createOneShotTrigger(fixture, "one-shot-early");
    await complete(fixture, await fireManual(fixture, created.trigger.id), "succeeded", "early");
    const kept = await detail(created.trigger.id, fixture.userId);
    expect(kept.trigger).toMatchObject({
      nextFireAt: created.trigger.nextFireAt,
      status: "active",
    });
    await expect(listed(fixture)).resolves.toEqual([created.trigger.id]);
  });
  it("keeps a failed one-shot listed until a run by hand succeeds, which finishes it", async ({
    storeFixture,
  }) => {
    const {
      createFixture,
      createOneShotTrigger,
      complete,
      fireOneShot,
      triggers,
      fireManual,
      detail,
      listed,
    } = storeFixture;
    const fixture = await createFixture("one-shot-retried");
    const created = await createOneShotTrigger(fixture, "one-shot-retried");
    await complete(fixture, await fireOneShot(created.trigger.id), "failed", "retried-first");
    const [failed] = await triggers.listForOwner({
      reader: personTaskReader,
      ownerId: fixture.userId,
    });
    expect(failed).toMatchObject({
      id: created.trigger.id,
      latestOccurrence: {
        error: "Program failed",
        source: "schedule",
        status: "failed",
      },
      nextFireAt: null,
      status: "active",
    });
    await complete(fixture, await fireManual(fixture, created.trigger.id), "succeeded", "retried");
    expect((await detail(created.trigger.id, fixture.userId)).trigger.status).toBe("archived");
    await expect(listed(fixture)).resolves.toEqual([]);
  });
  it("keeps a paused one-shot whose time has not come, even after a run by hand", async ({
    storeFixture,
  }) => {
    const { createFixture, createOneShotTrigger, triggers, complete, fireManual, detail, listed } =
      storeFixture;
    const fixture = await createFixture("one-shot-paused");
    const created = await createOneShotTrigger(fixture, "one-shot-paused");
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    await complete(fixture, await fireManual(fixture, created.trigger.id), "succeeded", "paused");
    expect((await detail(created.trigger.id, fixture.userId)).trigger.status).toBe("paused");
    await expect(listed(fixture)).resolves.toEqual([created.trigger.id]);
  });
  it("lists each Trigger with when it runs, how it last went and where it talks", async ({
    storeFixture,
  }) => {
    const { createFixture, triggers, script, createCronTrigger, complete, fireManual, detail } =
      storeFixture;
    const fixture = await createFixture("summary");
    const at = new Date(Date.now() + 60_000).toISOString();
    const once = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "summary-once",
      name: "Reminder summary",
      script,
      source: {
        kind: "schedule",
        schedule: {
          at,
          kind: "at",
          payload: {
            large: "x".repeat(64),
          },
        },
      },
    });
    const daily = await createCronTrigger(fixture, "summary");
    const ran = await complete(
      fixture,
      await fireManual(fixture, daily.trigger.id),
      "succeeded",
      "summary",
    );
    const summaries = await triggers.listForOwner({
      reader: personTaskReader,
      ownerId: fixture.userId,
    });
    const byId = Object.fromEntries(summaries.map((summary) => [summary.id, summary]));
    expect(byId[once.trigger.id]).toMatchObject({
      anchorThreadTitle: "Anchor summary",
      latestOccurrence: null,
      // The list says when; the payload a schedule carries is the detail's.
      source: {
        kind: "schedule",
        schedule: {
          at,
          kind: "at",
        },
      },
      watch: null,
    });
    expect(byId[once.trigger.id]?.source).toEqual({
      kind: "schedule",
      schedule: {
        at,
        kind: "at",
      },
    });
    expect(byId[daily.trigger.id]).toMatchObject({
      latestOccurrence: {
        completedAt: ran.completedAt,
        error: null,
        id: ran.id,
        source: "manual",
        status: "succeeded",
      },
      source: {
        kind: "schedule",
        schedule: {
          expression: farHour,
          kind: "cron",
          timezone: "UTC",
        },
      },
    });
    expect((await detail(once.trigger.id, fixture.userId)).anchorThreadTitle).toBe(
      "Anchor summary",
    );
  });
  it("records one started-failing notice without auto-pausing, and resets on recovery (T9)", async ({
    storeFixture,
  }) => {
    const {
      createFixture,
      createCronTrigger,
      failManual,
      fireManual,
      complete,
      storedNotices,
      detail,
    } = storeFixture;
    const fixture = await createFixture("recurring");
    const created = await createCronTrigger(fixture, "recurring");
    const first = await failManual(fixture, created.trigger.id, "first");
    expect(await storedNotices()).toEqual([
      {
        activationId: null,
        detail: "Exit code 1: Program failed\nfailure",
        occurrenceId: first.id,
        reason: "started-failing",
        settledAt: null,
        triggerId: created.trigger.id,
      },
    ]);
    await failManual(fixture, created.trigger.id, "second");
    await failManual(fixture, created.trigger.id, "third");
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      status: "active",
    });
    // Additional failures while already failing do not spam another notice.
    expect(await storedNotices()).toHaveLength(1);
    // Recovery clears failureNotifiedAt so a later failure notifies once again.
    await complete(fixture, await fireManual(fixture, created.trigger.id), "succeeded", "recover");
    const nextFail = await failManual(fixture, created.trigger.id, "after-recovery");
    expect(await storedNotices()).toHaveLength(2);
    expect((await storedNotices())[1]).toMatchObject({
      occurrenceId: nextFail.id,
      reason: "started-failing",
    });
  });
  it("marks unannounced firings unknown on attach for every lineage, notices one-shots, and lets a late proof settle unknown (T12)", async ({
    storeFixture,
  }) => {
    const {
      createFixture,
      createOneShotTrigger,
      createCronTrigger,
      database,
      start,
      fireOneShot,
      triggers,
      storedNotices,
    } = storeFixture;
    const fixture = await createFixture("lost-run");
    const oneShot = await createOneShotTrigger(fixture, "lost-one-shot");
    const recurring = await createCronTrigger(fixture, "lost-recurring");
    const lostOneShot = await start(fixture, await fireOneShot(oneShot.trigger.id), "boot-a");
    const lostRecurring = await start(
      fixture,
      await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: recurring.trigger.id,
      }),
      "boot-a",
    );
    // Also mark a connection-lineage firing on the same runner so Fault B is proved fixed:
    // connection-lineage firings must settle to unknown instead of staying 'running' forever.
    await database
      .updateTable("triggerOccurrences")
      .set({ connectionId: "acn_test_lineage" })
      .where("id", "=", lostRecurring.id)
      .execute();

    // New boot attaches without either firing: both personal and connection lineages settle to unknown.
    const attached = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [],
      firings: [],
      runnerBootId: "boot-b",
      runnerId: fixture.runnerId,
    });
    expect(attached.settledUnknownCount).toBe(2);
    expect(attached.results).toEqual([]);

    const rows = await database
      .selectFrom("triggerOccurrences")
      .select(["id", "status", "terminalEvidenceAt", "contactLostAt"])
      .where("id", "in", [lostOneShot.id, lostRecurring.id])
      .execute();
    for (const row of rows) {
      expect(row.status).toBe("unknown");
    }
    const connRow = rows.find((r) => r.id === lostRecurring.id)!;
    expect(connRow.terminalEvidenceAt).not.toBeNull();
    expect(connRow.contactLostAt).not.toBeNull();

    // The recurring Trigger runs again on its schedule; the one-shot gets an outcome-unknown notice.
    expect(await storedNotices()).toEqual([
      {
        activationId: null,
        detail: "Outcome unknown: the computer reconnected without this firing.",
        occurrenceId: lostOneShot.id,
        reason: "outcome-unknown",
        settledAt: null,
        triggerId: oneShot.trigger.id,
      },
    ]);

    // Late proof with the exact (runnerId, runnerBootId, executionGeneration) settles unknown
    // to its real exit code & outcome (Fault A fixed!).
    const lateSettled = await triggers.completeExecution({
      executionGeneration: lostOneShot.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: lostOneShot.id,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "finished before restart\n",
      },
      runnerBootId: "boot-a",
      runnerId: fixture.runnerId,
      verifiedContainment: true,
    });
    expect(lateSettled?.status).toBe("succeeded");
    expect(lateSettled?.exitCode).toBe(0);
    expect(lateSettled?.stdout).toBe("finished before restart\n");
    // Finding 9: late proof withdraws the undelivered outcome-unknown notice so the anchor is not
    // woken with a stale "it may not have finished" prompt.
    const noticesAfterLateProof = await storedNotices();
    expect(noticesAfterLateProof).toHaveLength(1);
    expect(noticesAfterLateProof[0]?.settledAt).not.toBeNull();
    expect(await storeFixture.notices.listDue()).toEqual([]);
  });

  it("resets unsent firings (frame_sent_at IS NULL) to pending on attach and restores active unknown firings (Z5 / Finding 12)", async ({
    storeFixture,
  }) => {
    const {
      createFixture,
      createOneShotTrigger,
      database,
      detail,
      fireOneShot,
      notices,
      start,
      storedNotices,
      triggers,
    } = storeFixture;
    const fixture = await createFixture("z5-unsent-and-restore");
    const unsentTrigger = await createOneShotTrigger(fixture, "z5-unsent");
    const unsent = await start(fixture, await fireOneShot(unsentTrigger.trigger.id), "boot-a", {
      sent: false,
    });

    // Home crashed after startExecution and before markCommandFrameSent: attach sees frame_sent_at IS NULL
    // and returns the firing to pending with zero notices and settledUnknownCount === 0.
    const attachedUnsent = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [],
      firings: [],
      runnerBootId: "boot-a",
      runnerId: fixture.runnerId,
    });
    expect(attachedUnsent.settledUnknownCount).toBe(0);
    expect(await storedNotices()).toEqual([]);
    const unsentRow = await database
      .selectFrom("triggerOccurrences")
      .select(["runnerBootId", "runnerId", "startedAt", "status"])
      .where("id", "=", unsent.id)
      .executeTakeFirstOrThrow();
    expect(unsentRow).toEqual({
      runnerBootId: null,
      runnerId: null,
      startedAt: null,
      status: "pending",
    });
    const unsentCommand = await database
      .selectFrom("commands")
      .select(["dispatcherId", "frameSentAt", "status"])
      .where("id", "=", unsent.commandId)
      .executeTakeFirstOrThrow();
    expect(unsentCommand).toEqual({
      dispatcherId: null,
      frameSentAt: null,
      status: "pending",
    });

    // Finding 12: if a sent firing was settled unknown, and the exact (runner, boot, generation)
    // later reattaches announcing it is still running (terminal: false), restore running and
    // withdraw the undelivered outcome-unknown notice so its tools and renewals work again.
    const lateTrigger = await createOneShotTrigger(fixture, "z5-restore");
    const sent = await start(fixture, await fireOneShot(lateTrigger.trigger.id), "boot-b", {
      sent: true,
    });
    const settledUnknown = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [],
      firings: [],
      runnerBootId: "boot-b",
      runnerId: fixture.runnerId,
    });
    expect(settledUnknown.settledUnknownCount).toBe(1);
    expect(await notices.listDue()).toHaveLength(1);

    const restored = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [],
      firings: [
        {
          environmentId: fixture.environmentId,
          executionGeneration: sent.executionGeneration,
          occurrenceId: sent.id,
          terminal: false,
        },
      ],
      runnerBootId: "boot-b",
      runnerId: fixture.runnerId,
    });
    expect(restored.results).toEqual([{ occurrenceId: sent.id, status: "attached" }]);
    expect((await detail(lateTrigger.trigger.id, fixture.userId)).occurrences[0]?.status).toBe(
      "running",
    );
    await expect(
      triggers.assertActiveExecutionBinding({
        environmentId: fixture.environmentId,
        executionGeneration: sent.executionGeneration,
        occurrenceId: sent.id,
        requestedBy: fixture.userId,
        runnerBootId: "boot-b",
        runnerId: fixture.runnerId,
        threadId: fixture.threadId,
      }),
    ).resolves.toBeUndefined();
    expect(await notices.listDue()).toEqual([]);
  });

  it("refuses token renewal, tool binding, and reattach when paused, removed, task stopped, disconnected, or grant narrowed mid-run (Z6)", async ({
    storeFixture,
  }) => {
    const { createFixture, createCronTrigger, database, start, triggers } = storeFixture;
    const fixture = await createFixture("z6-renewal-authority");
    const assertRefusedEverywhere = async (
      started: { readonly id: TriggerOccurrence["id"]; readonly executionGeneration: number },
      runnerBootId: string,
    ) => {
      expect(
        await triggers.activeFiringCapabilityScope({
          executionGeneration: started.executionGeneration,
          occurrenceId: started.id,
          runnerBootId,
          runnerId: fixture.runnerId,
        }),
      ).toBeNull();
      await expect(
        triggers.assertActiveExecutionBinding({
          environmentId: fixture.environmentId,
          executionGeneration: started.executionGeneration,
          occurrenceId: started.id,
          requestedBy: fixture.userId,
          runnerBootId,
          runnerId: fixture.runnerId,
          threadId: fixture.threadId,
        }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const attached = await triggers.attachRunnerFirings({
        dispatchingOccurrenceIds: [],
        firings: [
          {
            environmentId: fixture.environmentId,
            executionGeneration: started.executionGeneration,
            occurrenceId: started.id,
            terminal: false,
          },
        ],
        runnerBootId,
        runnerId: fixture.runnerId,
      });
      expect(attached.results).toEqual([
        expect.objectContaining({ occurrenceId: started.id, status: "revoked" }),
      ]);
      // Simulate the Runner stopping the revoked firing and reporting cancellation.
      await triggers.completeExecution({
        executionGeneration: started.executionGeneration,
        output: {
          completedAt: new Date().toISOString(),
          error: "Revoked on attach",
          exitCode: null,
          occurrenceId: started.id,
          result: null,
          status: "canceled",
          stderr: "",
          stdout: "",
        },
        runnerBootId,
        runnerId: fixture.runnerId,
        verifiedContainment: true,
      });
    };

    // 1. Paused mid-run
    const pausedTrigger = await createCronTrigger(fixture, "z6-paused");
    const pausedRun = await start(
      fixture,
      await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: pausedTrigger.trigger.id,
      }),
      "boot-z6-1",
    );
    expect(
      await triggers.activeFiringCapabilityScope({
        executionGeneration: pausedRun.executionGeneration,
        occurrenceId: pausedRun.id,
        runnerBootId: "boot-z6-1",
        runnerId: fixture.runnerId,
      }),
    ).not.toBeNull();
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: pausedTrigger.trigger.id,
    });
    await assertRefusedEverywhere(pausedRun, "boot-z6-1");

    // 2. Removed (archived) mid-run
    const archivedTrigger = await createCronTrigger(fixture, "z6-archived");
    const archivedRun = await start(
      fixture,
      await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: archivedTrigger.trigger.id,
      }),
      "boot-z6-2",
    );
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "archived",
      triggerId: archivedTrigger.trigger.id,
    });
    await assertRefusedEverywhere(archivedRun, "boot-z6-2");

    // 3. Connected agent disconnected mid-run
    const conn1 = `mcn_${randomUUID()}`;
    await database
      .insertInto("agentConnections")
      .values({
        accessMode: "full-access",
        clientFingerprint: null,
        clientName: "z6-agent-1",
        consentVersion: 2,
        createdAt: new Date(),
        credential: "oauth",
        expiresAt: new Date(Date.now() + 86_400_000),
        grant: jsonValue({ scope: "everything" }),
        id: conn1,
        label: "Z6 Agent 1",
        lastUsedAt: null,
        resource: "https://example.test/mcp",
        revokedAt: null,
        connectedAt: new Date(),
        userId: fixture.userId,
      })
      .execute();
    const conn1Trigger = await triggers.create({
      actorConnectionId: conn1,
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "z6-conn1",
      name: "Z6 Disconnected",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { expression: farHour, kind: "cron", timezone: "UTC" },
      },
    });
    const conn1Run = await start(
      fixture,
      await triggers.enqueueManual({
        actorConnectionId: conn1,
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: conn1Trigger.trigger.id,
      }),
      "boot-z6-3",
    );
    expect(
      await triggers.activeFiringCapabilityScope({
        executionGeneration: conn1Run.executionGeneration,
        occurrenceId: conn1Run.id,
        runnerBootId: "boot-z6-3",
        runnerId: fixture.runnerId,
      }),
    ).not.toBeNull();
    await database
      .updateTable("agentConnections")
      .set({ revokedAt: new Date() })
      .where("id", "=", conn1)
      .execute();
    await assertRefusedEverywhere(conn1Run, "boot-z6-3");

    // 4. Connected agent grant narrowed mid-run
    const conn2 = `mcn_${randomUUID()}`;
    await database
      .insertInto("agentConnections")
      .values({
        accessMode: "full-access",
        clientFingerprint: null,
        clientName: "z6-agent-2",
        consentVersion: 2,
        createdAt: new Date(),
        credential: "oauth",
        expiresAt: new Date(Date.now() + 86_400_000),
        grant: jsonValue({ scope: "everything" }),
        id: conn2,
        label: "Z6 Agent 2",
        lastUsedAt: null,
        resource: "https://example.test/mcp",
        revokedAt: null,
        connectedAt: new Date(),
        userId: fixture.userId,
      })
      .execute();
    const conn2Trigger = await triggers.create({
      actorConnectionId: conn2,
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "z6-conn2",
      name: "Z6 Narrowed",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { expression: farHour, kind: "cron", timezone: "UTC" },
      },
    });
    const conn2Run = await start(
      fixture,
      await triggers.enqueueManual({
        actorConnectionId: conn2,
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: conn2Trigger.trigger.id,
      }),
      "boot-z6-4",
    );
    await database
      .updateTable("agentConnections")
      .set({
        cleanupMinimumGrantRevision: 2,
        grant: jsonValue({ resources: [], scope: "selected", tasks: true }),
        grantRevision: 2,
      })
      .where("id", "=", conn2)
      .execute();
    await assertRefusedEverywhere(conn2Run, "boot-z6-4");

    // 5. Anchor task stopped (marked done) mid-run
    const doneTrigger = await createCronTrigger(fixture, "z6-task-done");
    const doneRun = await start(
      fixture,
      await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: doneTrigger.trigger.id,
      }),
      "boot-z6-5",
    );
    await database
      .updateTable("threads")
      .set({ doneAt: new Date() })
      .where("id", "=", fixture.threadId)
      .execute();
    await assertRefusedEverywhere(doneRun, "boot-z6-5");
  });

  it("locks mixed personal and connection firings in one ascending-id pass on attach (Z7)", async ({
    storeFixture,
  }) => {
    const { createFixture, createCronTrigger, database, start, triggers } = storeFixture;
    const fixture = await createFixture("z7-lock-order");
    const connId = `mcn_${randomUUID()}`;
    await database
      .insertInto("agentConnections")
      .values({
        accessMode: "full-access",
        clientFingerprint: null,
        clientName: "z7-agent",
        consentVersion: 2,
        createdAt: new Date(),
        credential: "oauth",
        expiresAt: new Date(Date.now() + 86_400_000),
        grant: jsonValue({ scope: "everything" }),
        id: connId,
        label: "Z7 Agent",
        lastUsedAt: null,
        resource: "https://example.test/mcp",
        revokedAt: null,
        connectedAt: new Date(),
        userId: fixture.userId,
      })
      .execute();
    const personalTrigger = await createCronTrigger(fixture, "z7-personal");
    const connTrigger = await triggers.create({
      actorConnectionId: connId,
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "z7-conn",
      name: "Z7 Connection",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { expression: farHour, kind: "cron", timezone: "UTC" },
      },
    });
    const first = await start(
      fixture,
      await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: personalTrigger.trigger.id,
      }),
      "boot-z7",
    );
    const second = await start(
      fixture,
      await triggers.enqueueManual({
        actorConnectionId: connId,
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: connTrigger.trigger.id,
      }),
      "boot-z7",
    );
    // Announce ONLY the higher-id occurrence so the unannounced occurrence has a strictly lower id.
    const [lower, higher] = [first, second].toSorted((a, b) => a.id.localeCompare(b.id)) as [
      typeof first,
      typeof second,
    ];
    expect(lower.id < higher.id).toBe(true);

    const attached = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [],
      firings: [
        {
          environmentId: fixture.environmentId,
          executionGeneration: higher.executionGeneration,
          occurrenceId: higher.id,
          terminal: false,
        },
      ],
      runnerBootId: "boot-z7",
      runnerId: fixture.runnerId,
    });
    expect(attached.results).toEqual([{ occurrenceId: higher.id, status: "attached" }]);
    expect(attached.settledUnknownCount).toBe(1);
    const rows = await database
      .selectFrom("triggerOccurrences")
      .select(["id", "status"])
      .where("id", "in", [lower.id, higher.id])
      .execute();
    expect(rows.find((row) => row.id === lower.id)).toEqual({
      id: lower.id,
      status: "unknown",
    });
    expect(rows.find((row) => row.id === higher.id)).toEqual({
      id: higher.id,
      status: "running",
    });
  });

  it("handles dispatch racing attach in both orders and isolates a week-gone computer's firing to its own automation", async ({
    storeFixture,
  }) => {
    const { createFixture, database, detail, start, store, triggers } = storeFixture;
    const fixture = await createFixture("dispatch-attach-race");
    const makeCron = (key: string, name: string) =>
      triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: key,
        name,
        script: {
          interpreter: null,
          text: "console.log('ok')",
        },
        source: {
          kind: "schedule",
          schedule: { expression: "0 * * * *", kind: "cron", timezone: "UTC" },
        },
      });
    const racingTrigger = await makeCron("race-trigger", "Racing trigger");
    const siblingTrigger = await makeCron("sibling-trigger", "Sibling trigger");

    const racingRun = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: racingTrigger.trigger.id,
    });
    const started = await start(fixture, racingRun, "boot-same");

    // Order A: dispatch is still in flight on the same boot when attach arrives without it.
    // The firing must NOT be settled unknown; when it finishes it commits succeeded.
    const sameBootAttach = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [started.id],
      firings: [],
      runnerBootId: "boot-same",
      runnerId: fixture.runnerId,
    });
    expect(sameBootAttach.settledUnknownCount).toBe(0);
    const stillRunning = await detail(racingTrigger.trigger.id, fixture.userId);
    expect(stillRunning.occurrences[0]?.status).toBe("running");

    // If the computer disconnects without returning, contactLostAt is stamped on the running firing
    // while leaving sibling automations on the same computer completely unblocked.
    await store.markConnectionAttemptsContactLost({
      runnerBootId: "boot-same",
      runnerId: fixture.runnerId,
    });
    const summaries = await triggers.listForOwner({
      ownerId: fixture.userId,
      reader: personTaskReader,
    });
    const racingSummary = summaries.find((item) => item.id === racingTrigger.trigger.id)!;
    expect(racingSummary.latestOccurrence?.status).toBe("running");
    expect(racingSummary.latestOccurrence?.contactLostAt).toBeTruthy();

    // Sibling automation is completely unaffected and can enqueue & run normally.
    const siblingRun = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: siblingTrigger.trigger.id,
    });
    expect(siblingRun.status).toBe("pending");

    // Reattaching on the same boot with the firing clears contactLostAt.
    const reattached = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [],
      firings: [
        {
          environmentId: fixture.environmentId,
          executionGeneration: started.executionGeneration,
          occurrenceId: started.id,
          terminal: false,
        },
      ],
      runnerBootId: "boot-same",
      runnerId: fixture.runnerId,
    });
    expect(reattached.results).toEqual([{ occurrenceId: started.id, status: "attached" }]);
    const clearedDetail = await detail(racingTrigger.trigger.id, fixture.userId);
    expect(clearedDetail.occurrences[0]?.contactLostAt).toBeNull();

    // Order B (opposite): Runner restarts with a new boot (even if an old dispatch was unwinding);
    // attach settles the old-boot firing to unknown, and a stale beforeSend authority check is refused.
    const newBootAttach = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [started.id],
      firings: [],
      runnerBootId: "boot-restarted",
      runnerId: fixture.runnerId,
    });
    expect(newBootAttach.settledUnknownCount).toBe(1);
    const settledDetail = await detail(racingTrigger.trigger.id, fixture.userId);
    expect(settledDetail.occurrences[0]?.status).toBe("unknown");
    await expect(
      triggers.assertActiveExecutionBinding({
        environmentId: fixture.environmentId,
        executionGeneration: started.executionGeneration,
        occurrenceId: started.id,
        requestedBy: fixture.userId,
        runnerBootId: "boot-same",
        runnerId: fixture.runnerId,
        threadId: fixture.threadId,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Confirm raw row status in DB is unknown.
    const raw = await database
      .selectFrom("triggerOccurrences")
      .select(["status"])
      .where("id", "=", started.id)
      .executeTakeFirstOrThrow();
    expect(raw.status).toBe("unknown");
  });

  it("transitions occurrence status cleanly across failCommand, cancelPendingOccurrences, and unsent Runner removal (Z3 / AA3)", async ({
    storeFixture,
  }) => {
    const { createFixture, createCronTrigger, database, detail, start, store, triggers } =
      storeFixture;
    const fixture = await createFixture("z3-single-writer");
    const created = await createCronTrigger(fixture, "z3-writer");

    // 1. startExecution -> failCommand must surface as "failed", never stale "running".
    const first = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const startedFirst = await start(fixture, first, "boot-z3");
    await store.failCommand(
      startedFirst.commandId,
      "program refused before send",
      undefined,
      undefined,
      { provenNotStarted: true },
    );
    const afterFail = await detail(created.trigger.id, fixture.userId);
    expect(afterFail.occurrences[0]?.status).toBe("failed");
    const listAfterFail = await triggers.listForOwner({
      ownerId: fixture.userId,
      reader: personTaskReader,
    });
    expect(
      listAfterFail.find((item) => item.id === created.trigger.id)?.latestOccurrence?.status,
    ).toBe("failed");

    // 2. startExecution -> retryCommand(provenNotStarted) -> cancelPendingOccurrences must surface as "canceled" with sent=false.
    const second = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const startedSecond = await start(fixture, second, "boot-z3");
    await store.retryCommand(startedSecond.commandId, "runner busy", { provenNotStarted: true });
    const canceled = await triggers.cancelPendingOccurrences(fixture.userId, {
      actorThreadId: null,
      occurrenceId: second.id,
      triggerId: created.trigger.id,
    });
    expect(canceled.canceledOccurrenceIds).toEqual([second.id]);
    const afterCancel = await detail(created.trigger.id, fixture.userId);
    expect(afterCancel.occurrences.find((o) => o.id === second.id)?.status).toBe("canceled");
    expect(afterCancel.occurrences.find((o) => o.id === second.id)?.sent).toBe(false);
    const listAfterCancel = await triggers.listForOwner({
      ownerId: fixture.userId,
      reader: personTaskReader,
    });
    expect(
      listAfterCancel.find((item) => item.id === created.trigger.id)?.latestOccurrence?.status,
    ).toBe("canceled");

    // 3. AA3(b) / Z5: a running firing that never left the Home (frame_sent_at IS NULL) becomes
    // "canceled" on computer removal, never "unknown".
    const unsentOnRemove = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await start(fixture, unsentOnRemove, "boot-z3");
    await database
      .updateTable("commands")
      .set({ frameSentAt: null })
      .where("id", "=", unsentOnRemove.commandId)
      .execute();
    await database
      .updateTable("triggerOccurrences")
      .set({ frameSentAt: null })
      .where("id", "=", unsentOnRemove.id)
      .execute();
    await database
      .updateTable("runners")
      .set({ kind: "local", ownerKind: "user", ownerUserId: fixture.userId })
      .where("id", "=", fixture.runnerId)
      .execute();
    await store.revokeRunner(fixture.runnerId, fixture.userId);
    const afterRemove = await detail(created.trigger.id, fixture.userId);
    const removedRow = afterRemove.occurrences.find((o) => o.id === unsentOnRemove.id);
    expect(removedRow?.status).toBe("canceled");
    expect(removedRow?.sent).toBe(false);
  });
  it("records one watch-crash-loop notice without auto-pausing (Y10)", async ({ storeFixture }) => {
    const { createFixture, triggers, storedNotices, detail } = storeFixture;
    const fixture = await createFixture("watch");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "watch-crash-loop",
      name: "Inbox watch",
      script: {
        interpreter: null,
        text: "setInterval(() => {}, 1000);",
      },
      source: {
        kind: "watch",
      },
    });
    const bootId = `watch-boot-${randomUUID()}`;
    const snapshot = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: bootId,
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    const activation = snapshot.activations[0]!.activation;
    const report = (restartCount: number) =>
      triggers.applyWatchStatus({
        activationId: activation.id,
        executionGeneration: activation.executionGeneration,
        healthySince: null,
        lastError: "program exited with code 1",
        lastExitCode: 1,
        observed: "backoff",
        restartCount,
        runnerBootId: bootId,
        runnerConnectionGeneration: 1,
        runnerId: fixture.runnerId,
        stderrTail: "failed\n",
        stdoutTail: "",
      });
    expect((await report(1)).activation.desired).toBe("active");
    expect((await report(2)).activation.desired).toBe("active");
    expect(await storedNotices()).toEqual([]);
    expect((await report(3)).activation.desired).toBe("active");
    await report(4);
    expect(await storedNotices()).toEqual([
      {
        activationId: activation.id,
        detail: "exit 1: program exited with code 1",
        occurrenceId: null,
        reason: "watch-crash-loop",
        settledAt: null,
        triggerId: created.trigger.id,
      },
    ]);
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      pauseReason: null,
      status: "active",
    });
  });
  it("records one notice per Occurrence, with a bounded detail", async ({ storeFixture }) => {
    const {
      createFixture,
      createOneShotTrigger,
      fireOneShot,
      database,
      fireManual,
      storedNotices,
      triggers,
    } = storeFixture;
    const fixture = await createFixture("bounded");
    const created = await createOneShotTrigger(fixture, "bounded");
    const occurrence = await fireOneShot(created.trigger.id);
    const reactions: string[] = [];
    const removeHooks = installPersonalMutationHooks(database, {
      wake() {},
      react: (reaction) => {
        if (reaction.type === "automationFailuresChanged") reactions.push(reaction.type);
      },
      onFailure: (error) => {
        throw error;
      },
    });
    try {
      await expect(
        commitPersonalMutation(database, async (tx) => {
          await recordAutomationFailure(tx, {
            detail: "This insert rolls back",
            occurrenceId: occurrence.id,
            reason: "final-occurrence-failed",
            triggerId: created.trigger.id,
          });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(reactions).toEqual([]);
      for (const detailText of ["x".repeat(3_000), "a second record of the same Occurrence"]) {
        await commitPersonalMutation(database, (transaction) =>
          recordAutomationFailure(transaction, {
            detail: detailText,
            occurrenceId: occurrence.id,
            reason: "final-occurrence-failed",
            triggerId: created.trigger.id,
          }),
        );
      }
      await triggers.cancelPendingOccurrences(fixture.userId, {
        actorThreadId: null,
        occurrenceId: occurrence.id,
        triggerId: created.trigger.id,
      });
      const manual = await fireManual(fixture, created.trigger.id);
      await commitPersonalMutation(database, (transaction) =>
        recordAutomationFailure(transaction, {
          detail: "   ",
          occurrenceId: manual.id,
          reason: "paused",
          triggerId: created.trigger.id,
        }),
      );
      expect(reactions).toEqual(["automationFailuresChanged", "automationFailuresChanged"]);
    } finally {
      removeHooks();
    }
    expect((await storedNotices()).map(({ detail: text }) => text)).toEqual([
      "x".repeat(2_000),
      "No error was reported.",
    ]);
  });
  it("lists due notices, backs a failed delivery off and settles each once", async ({
    storeFixture,
  }) => {
    const { createFixture, createOneShotTrigger, complete, fireOneShot, notices, database } =
      storeFixture;
    const fixture = await createFixture("drain");
    const created = await createOneShotTrigger(fixture, "drain");
    await complete(fixture, await fireOneShot(created.trigger.id), "failed", "drain");
    const [due] = await notices.listDue();
    await notices.retryLater({
      error: "Thread busy",
      id: due!.id,
    });
    await expect(notices.listDue()).resolves.toEqual([]);
    const backedOff = await database
      .selectFrom("automationFailureNotices")
      .select([
        "attempts",
        "lastError",
        "nextAttemptAt",
        sql<number>`extract(epoch from next_attempt_at - now())`.as("delaySeconds"),
      ])
      .where("id", "=", due!.id)
      .executeTakeFirstOrThrow();
    expect(backedOff).toMatchObject({
      attempts: 1,
      lastError: "Thread busy",
    });
    // The deadline is the database's remaining wait, measured on the Host's clock.
    const asked = Date.now();
    const deadline = (await notices.nextDeadline())!.getTime();
    const wait = Number(backedOff.delaySeconds) * 1000;
    expect(deadline).toBeLessThanOrEqual(Date.now() + wait);
    expect(deadline).toBeGreaterThan(asked + wait - 1_000);
    expect(Number(backedOff.delaySeconds)).toBeGreaterThan(0);
    expect(Number(backedOff.delaySeconds)).toBeLessThanOrEqual(3_600);
    await database
      .updateTable("automationFailureNotices")
      .set({
        nextAttemptAt: new Date(Date.now() - 1_000),
      })
      .where("id", "=", due!.id)
      .execute();
    await expect(notices.listDue()).resolves.toEqual([
      expect.objectContaining({
        attempts: 1,
        id: due!.id,
      }),
    ]);
    await notices.settle({
      id: due!.id,
      reason: null,
    });
    await notices.settle({
      id: due!.id,
      reason: "a later settle changes nothing",
    });
    await notices.retryLater({
      error: "too late",
      id: due!.id,
    });
    await expect(notices.listDue()).resolves.toEqual([]);
    await expect(notices.nextDeadline()).resolves.toBeNull();
    await expect(
      database
        .selectFrom("automationFailureNotices")
        .select(["attempts", "lastError"])
        .select((expression) => expression("settledAt", "is not", null).as("settled"))
        .where("id", "=", due!.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      attempts: 1,
      lastError: null,
      settled: true,
    });
  });
  it("wakes the anchor Thread with the notice, and that agent's reply alerts the owner", async ({
    storeFixture,
  }) => {
    const {
      createFixture,
      createOneShotTrigger,
      complete,
      fireOneShot,
      notices,
      store,
      database,
      appendCompletedReply,
    } = storeFixture;
    const fixture = await createFixture("wake-anchor");
    const created = await createOneShotTrigger(fixture, "wake-anchor");
    await complete(fixture, await fireOneShot(created.trigger.id), "failed", "wake-anchor");
    const [notice] = await notices.listDue();

    const colleague = await store.createUser("Colleague");

    await expect(
      store.enqueueThreadInput({
        content: [
          {
            text: "Forged",
            type: "text",
          },
        ],
        idempotencyKey: `automation-failure:forged:${notice!.id}`,
        policy: "queue",
        requestedBy: colleague,
        source: {
          kind: "automation",
          noticeId: notice!.id,
          triggerId: notice!.triggerId,
        },
        threadId: notice!.anchorThreadId,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: "The personal owner is required.",
    });
    const delivered = await store.enqueueThreadInput({
      content: [
        {
          text: `The automation "${notice!.triggerName}" failed.`,
          type: "text",
        },
      ],
      idempotencyKey: `automation-failure:${notice!.id}`,
      policy: "queue",
      requestedBy: notice!.createdBy,
      source: {
        kind: "automation",
        noticeId: notice!.id,
        triggerId: notice!.triggerId,
      },
      threadId: notice!.anchorThreadId,
    });
    expect(delivered.message.author).toMatchObject({
      cause: "automation-stopped",
      kind: "platform",
    });
    expect(delivered.message.kind).toBe("continuation");
    if (!delivered.run) throw new Error("Expected the notice to wake the anchor Thread");
    expect(delivered.run).toMatchObject({
      requestedBy: fixture.userId,
    });
    const notifications = new NotificationStore(database);
    const reply = await appendCompletedReply(fixture, delivered.run.id, "Your reminder failed.");
    const event = {
      type: "runFinished" as const,
      runId: delivered.run.id,
      threadId: delivered.run.threadId,
      attemptId: null,
      bindingGeneration: null,
      outcome: "completed" as const,
    };
    expect(await notifications.decide(event)).toEqual([
      expect.objectContaining({
        userId: fixture.userId,
        view: expect.objectContaining({
          body: "Your reminder failed.",
          kind: "reply-published",
          messageId: reply,
          runId: delivered.run.id,
          threadId: fixture.threadId,
        }),
      }),
    ]);
  });

  it("withdraws a notice that waited behind a busy task until the automation worked again", async ({
    storeFixture,
  }) => {
    const {
      createFixture,
      createCronTrigger,
      failManual,
      fireManual,
      complete,
      notices,
      store,
      database,
      appendCompletedReply,
    } = storeFixture;
    const fixture = await createFixture("stale");
    const say = (words: string) =>
      store.enqueueThreadInput({
        content: [{ text: words, type: "text" }],
        idempotencyKey: `say:${words}`,
        policy: "queue",
        requestedBy: fixture.userId,
        source: { kind: "human" },
        threadId: fixture.threadId,
      });
    const tell = async () => {
      const [notice] = await notices.listDue();
      const delivered = await store.enqueueThreadInput({
        content: [{ text: `The automation "${notice!.triggerName}" has news.`, type: "text" }],
        idempotencyKey: `automation-failure:${notice!.id}`,
        policy: "queue",
        requestedBy: notice!.createdBy,
        source: { kind: "automation", noticeId: notice!.id, triggerId: notice!.triggerId },
        threadId: notice!.destinationThreadId,
      });
      await notices.settle({ id: notice!.id, reason: null });
      expect(delivered.disposition).toBe("pending");
      return delivered.message.id;
    };
    const input = (messageId: MessageId) =>
      database
        .selectFrom("threadInputs")
        .select(["state", "cancelReason"])
        .where("messageId", "=", messageId)
        .executeTakeFirstOrThrow();

    const broken = (await createCronTrigger(fixture, "still-broken")).trigger.id;
    const mended = (await createCronTrigger(fixture, "mended")).trigger.id;
    const woken = (await createCronTrigger(fixture, "failed-wake")).trigger.id;
    const working = () =>
      database
        .selectFrom("runs")
        .select(["id", "seedInputId"])
        .where("threadId", "=", fixture.threadId)
        .where("status", "=", "queued")
        .executeTakeFirstOrThrow();
    /** Ends the Run at work; the next words make the task take up what waits. */
    const finish = async () => {
      const run = await working();
      await database
        .updateTable("threadInputs")
        .set({ deliveredAt: new Date(), runId: run.id, state: "delivered" })
        .where("messageId", "=", run.seedInputId)
        .execute();
      await appendCompletedReply(fixture, run.id, "Done.");
      await say(`After ${run.id}`);
    };

    await say("Work on this");
    await failManual(fixture, mended, "mended");
    const mendedNotice = await tell();
    await failManual(fixture, broken, "still-broken");
    const brokenNotice = await tell();
    // The agent an automation woke failed: its script worked, so the automation has no mark of it.
    await commitPersonalMutation(database, (transaction) =>
      recordAutomationFailure(transaction, {
        detail: "The agent it woke could not finish.",
        reason: "started-failing",
        triggerId: woken,
      }),
    );
    const wokenNotice = await tell();
    // A watch that crashed again and again, and one that has kept running since.
    const watchNotice = async (name: string, stillCrashing: boolean) => {
      const watch = (await createCronTrigger(fixture, name)).trigger.id;
      await commitPersonalMutation(database, async (transaction) => {
        await recordAutomationFailure(transaction, {
          detail: "The watch exited repeatedly.",
          reason: "watch-crash-loop",
          triggerId: watch,
        });
        await transaction
          .updateTable("triggers")
          .set({ watchCrashNotifiedAt: stillCrashing ? new Date() : null })
          .where("id", "=", watch)
          .execute();
      });
      return tell();
    };
    const steadyWatch = await watchNotice("steady-watch", false);
    const crashingWatch = await watchNotice("crashing-watch", true);
    await complete(fixture, await fireManual(fixture, mended), "succeeded", "works-again");
    await complete(fixture, await fireManual(fixture, broken), "succeeded", "works-for-once");
    await failManual(fixture, broken, "broken-again");
    const brokenAgain = await tell();

    const withdrawn = { cancelReason: "withdrawn", state: "cancelled" };
    await finish();
    expect(await input(mendedNotice)).toEqual(withdrawn);
    // Its trouble came back, and the later notice tells of that.
    expect(await input(brokenNotice)).toEqual(withdrawn);
    expect((await working()).seedInputId).toBe(wokenNotice);
    await finish();
    expect(await input(steadyWatch)).toEqual(withdrawn);
    expect((await working()).seedInputId).toBe(crashingWatch);
    await finish();
    expect((await working()).seedInputId).toBe(brokenAgain);
  });

  /** A reminder: one scheduled run a minute from now. */

  /** The one Occurrence a one-shot schedule makes, as the scheduler claims it when due. */

  /** The Triggers its owner's list shows, by id. */

  /**
   * The reply a Runner's `assistant.message` and `run.completed` commit, each
   * in its own transaction and canonical shape, so no Runner lease is needed.
   */
});
