import { ofNoCompany, putCompanyInForce } from "./company.test-support.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { agentTasks, agentStops } from "./execution-authority.js";
import { stopAgent, resumeAgent } from "./agent-work-store.js";
import { scheduleRanLateAfterMs, triggerChatIsWaiting } from "./trigger-store.js";
import { personalFixtureOwner } from "./personal-run-fixture.test-support.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import { installPersonalMutationHooks } from "./personal-mutation.js";

import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
  recordTestDatabaseSetup,
} from "./test-database.test-support.js";
import { pauseAfterLock } from "./lock-race.test-support.js";
import { randomUUID } from "node:crypto";
import {
  AgentConnectionIdSchema,
  everythingAgentGrant,
  HarnessIdSchema,
  ModelSelectionSchema,
  ThreadAccessModeSchema,
  createId,
  type TriggerId,
} from "@opensteer/core";
import type { RunnerDescriptor } from "@opensteer/protocol";
import type { TriggerOccurrence } from "@opensteer/triggers";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql } from "kysely";
import { describe, expect, it as baseIt, vi } from "vitest";
import {
  AgentConnectionStore,
  OpensteerStore,
  TriggerStore,
  admitWatchControlRequest,
  commandAdmission,
  commandSubject,
  createDatabase,
  triggerAnchorStopIsHeld,
} from "./index.js";
import "./connection.js";
import { automationLineageStands } from "./command-proposal-reach.js";
import { issueRunGrant } from "./run-grants.js";
import { jsonValue } from "./store-primitives.js";
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL of the database tests.
const integration = databaseUrl ? describe : describe.skip;
const modelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});
integration.sequential("Trigger failure auto-pause", () => {
  async function createTestFixture() {
    const clone = await cloneTestDatabase("host");
    const databaseUrl = clone.url;
    const { database } = await ownTestDatabaseProducer(databaseUrl, async () => {
      const database = ofNoCompany(
        createDatabase({
          applicationName: "opensteer-trigger-failure-integration-test",
          connectionString: databaseUrl,
          maxConnections: 4,
        }),
      );
      return {
        database,
        close: () => database.destroy(),
      };
    });
    const store = new OpensteerStore(database);
    const triggers = new TriggerStore(database);
    async function stagedTriggerEdge(
      firstTable:
        "trigger_occurrences" | "triggers" | "execution_environments" | "runs" | "threads",
      firstId: string,
      secondTable: "triggers" | "trigger_watch_activations" | "trigger_occurrences",
      secondId: string,
      mutate: () => Promise<unknown>,
    ) {
      const barrier = pauseAfterLock(database, (node) => node.includes(firstTable));
      const peer = barrier.database.transaction().execute(async (transaction) => {
        await sql`select id from ${sql.table(firstTable)} where id=${firstId} for no key update`.execute(
          transaction,
        );
        await sql`select id from ${sql.table(secondTable)} where id=${secondId} for no key update`.execute(
          transaction,
        );
      });
      void peer.catch(() => undefined);
      let mutation: Promise<unknown> | undefined;
      try {
        await barrier.reached;
        mutation = mutate();
        void mutation.catch(() => undefined);
        await expect
          .poll(async () =>
            (
              await sql<{
                query: string;
              }>`
        select query from pg_stat_activity where datname=current_database()
        and application_name='opensteer-trigger-failure-integration-test' and wait_event_type='Lock'
      `.execute(database)
            ).rows.some(({ query }) => query.includes(firstTable)),
          )
          .toBe(true);
        barrier.release();
        const results = await Promise.allSettled([peer, mutation]);
        expect(barrier.conflicts).toEqual([]);
        expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
      } finally {
        barrier.release();
        await Promise.allSettled([peer, mutation]);
      }
    }
    async function markRunning(
      fixture: {
        readonly runnerId: ReturnType<typeof createId<"runner">>;
      },
      runId: ReturnType<typeof createId<"run">>,
      set: {
        readonly createdAt?: Date;
      } = {},
    ) {
      // Bound as a dispatch binds it: the Run's session names the Runner holding it.
      const run = await database
        .updateTable("runs")
        .set({
          ...set,
          bindingGeneration: 1,
          status: "running",
        })
        .where("id", "=", runId)
        .returning("providerSessionId")
        .executeTakeFirstOrThrow();
      await database
        .updateTable("providerSessions")
        .set({
          bindingGeneration: 1,
          leaseExpiresAt: new Date(Date.now() + 60_000),
          leaseTokenHash: `lease-${runId}`,
          runnerBootId: "test-boot",
          runnerId: fixture.runnerId,
          status: "running",
        })
        .where("id", "=", run.providerSessionId!)
        .executeTakeFirstOrThrow();
      await withPersonalTransaction(database, (transaction) =>
        issueRunGrant(transaction, {
          bindingGeneration: 1,
          modelSelection,
          runId,
          runnerBootId: "test-boot",
          runnerId: fixture.runnerId,
        }),
      );
    }
    async function createFixture(suffix: string) {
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
        title: `Thread ${suffix}`,
      });
      return {
        environmentId,
        harnessInstanceId: harness.id,
        runnerId,
        threadId: thread.id,
        userId,
      };
    }
    async function enrollRunner(input: {
      readonly environmentId: ReturnType<typeof createId<"environment">>;
      readonly runnerId: ReturnType<typeof createId<"runner">>;
      readonly suffix: string;
      readonly userId: ReturnType<typeof createId<"user">>;
    }) {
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
        name: "Trigger test Runner",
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
    function createScheduleTrigger(
      fixture: Awaited<ReturnType<typeof createFixture>>,
      suffix: string,
      expression = "0 9 * * *",
    ) {
      return triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: `schedule-${suffix}`,
        name: `Schedule ${suffix}`,
        script: {
          interpreter: null,

          text: "console.log('ok')",
        },
        source: {
          kind: "schedule",
          schedule: {
            expression,
            kind: "cron",
            timezone: "UTC",
          },
        },
      });
    }
    function createWatchTrigger(
      fixture: Awaited<ReturnType<typeof createFixture>>,
      suffix: string,
    ) {
      return triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: `watch-${suffix}`,
        name: `Watch ${suffix}`,
        script: {
          interpreter: null,
          text: "setInterval(() => {}, 1000);",
        },
        source: {
          kind: "watch",
        },
      });
    }
    async function detail(triggerId: TriggerId, userId: ReturnType<typeof createId<"user">>) {
      const value = await triggers.getForOwner(triggerId, userId, 25);
      if (!value) throw new Error("Expected Trigger detail");
      return value;
    }
    async function failManual(
      fixture: Awaited<ReturnType<typeof createFixture>>,
      triggerId: TriggerId,
      suffix: string,
    ) {
      const occurrence = await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId,
      });
      return complete(fixture, occurrence, "failed", suffix);
    }
    async function succeedManual(
      fixture: Awaited<ReturnType<typeof createFixture>>,
      triggerId: TriggerId,
      suffix: string,
    ) {
      const occurrence = await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId,
      });
      return complete(fixture, occurrence, "succeeded", suffix);
    }
    async function complete(
      fixture: Awaited<ReturnType<typeof createFixture>>,
      occurrence: TriggerOccurrence,
      status: "failed" | "succeeded",
      suffix: string,
    ) {
      const runnerBootId = `boot-${suffix}-${randomUUID()}`;
      const claimed = await store.claimCommand(occurrence.commandId, `dispatcher-${suffix}`);
      if (!claimed) throw new Error("Expected Trigger command claim");
      const started = await triggers.startExecution({
        commandId: occurrence.commandId,
        runnerBootId,
        runnerId: fixture.runnerId,
      });
      return triggers.completeExecution({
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
    }
    return Object.freeze({
      database,
      store,
      triggers,
      stagedTriggerEdge,
      markRunning,
      createFixture,
      enrollRunner,
      createScheduleTrigger,
      createWatchTrigger,
      detail,
      failManual,
      succeedManual,
      complete,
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

  it("creates an automation's own linked task with its Trigger, once per receipt", async ({
    storeFixture,
  }) => {
    const { database, triggers, createFixture, detail } = storeFixture;
    const f = await createFixture("own-task");
    await database
      .updateTable("threads")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.threadId)
      .execute();
    const input = {
      actorThreadId: f.threadId,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: "own-task-monitor",
      name: "Price monitor",
      ownTask: true,
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { expression: "*/30 * * * *", kind: "cron", timezone: "UTC" },
      },
    } as const;
    const children = () =>
      database.selectFrom("threads").selectAll().where("parentThreadId", "=", f.threadId).execute();
    const created = await Promise.all([triggers.create(input), triggers.create(input)]);
    expect(created.map(({ wasDuplicate }) => wasDuplicate).sort()).toEqual([false, true]);
    const [child, ...extra] = await children();
    expect(extra).toEqual([]);
    expect(created.map(({ trigger }) => trigger.anchorThreadId)).toEqual([child!.id, child!.id]);
    expect(child).toMatchObject({
      accessMode: "full-access",
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstanceId,
      lineageRootThreadId: f.threadId,
      modelSelection,
      purpose: "task",
      title: "Price monitor",
    });
    const createdRevision = created.find(({ wasDuplicate }) => !wasDuplicate)!.revision;
    expect(await detail(created[0]!.trigger.id, f.userId)).toMatchObject({
      trigger: { id: created[0]!.trigger.id, anchorThreadId: child!.id },
      revision: createdRevision,
    });
    expect(
      await database
        .selectFrom("delegations")
        .select("id")
        .where("childThreadId", "=", child!.id)
        .execute(),
    ).toEqual([]);
    const replay = await triggers.create(input);
    expect(replay).toMatchObject({ wasDuplicate: true, trigger: { anchorThreadId: child!.id } });
    await expect(triggers.create({ ...input, name: "Another monitor" })).rejects.toMatchObject({
      code: "conflict",
    });
    // The receipt is the caller's intent: the same key without ownTask is another command.
    await expect(
      triggers.create({ ...input, ownTask: undefined } as unknown as Parameters<
        typeof triggers.create
      >[0]),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(await children()).toHaveLength(1);
  });
  it("creates nothing when the caller may not define it or the anchor is Done", async ({
    storeFixture,
  }) => {
    const { database, store, triggers, createFixture } = storeFixture;
    const f = await createFixture("own-task-refused");
    const { thread: lower } = await store.createThread({
      accessMode: "auto",
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstanceId,
      idempotencyKey: "own-task-lower-caller",
      modelSelection,
      title: "Lower caller",
    });
    const { run: lowerRun } = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Lower caller work" }],
      idempotencyKey: "own-task-lower-run",
      policy: "queue",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: lower.id,
    });
    const input = {
      actorThreadId: lower.id,
      anchorThreadId: f.threadId,
      commandIdentity: commandAdmission({
        ownerUserId: f.userId,
        subject: commandSubject(`run:${lowerRun!.id}`),
        command: {
          type: "trigger.create",
          idempotencyKey: "own-task-refused",
          input: {
            anchorThreadId: f.threadId,
            name: "Refused monitor",
            script: { interpreter: null, text: "console.log('ok')" },
            source: { kind: "watch" },
          },
        },
      }),
      createdBy: f.userId,
      idempotencyKey: "own-task-refused",
      name: "Refused monitor",
      ownTask: true,
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: { kind: "watch" },
    } as const;
    const counts = async () => ({
      threads: (await database.selectFrom("threads").select("id").execute()).length,
      triggers: (await database.selectFrom("triggers").select("id").execute()).length,
    });
    const before = await counts();
    await expect(triggers.create(input)).rejects.toMatchObject({ code: "forbidden" });
    expect(await counts()).toEqual(before);
    await database
      .updateTable("threads")
      .set({ doneAt: new Date() })
      .where("id", "=", f.threadId)
      .execute();
    const { commandIdentity: _commandIdentity, ...personInput } = input;
    await expect(
      triggers.create({
        ...personInput,
        actorThreadId: null,
        idempotencyKey: "own-task-done",
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(await counts()).toEqual(before);
  });
  it("pages all automations without losing ties at a page boundary", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, database } = storeFixture;
    const fixture = await createFixture("page-automations");
    const ids = [];
    for (const name of ["a", "b", "c"])
      ids.push((await createScheduleTrigger(fixture, name)).trigger.id);
    await database
      .updateTable("triggers")
      .set({ updatedAt: sql<Date>`now()` })
      .where("id", "in", ids)
      .execute();
    const input = { ownerId: fixture.userId, limit: 2 };
    const first = await triggers.listForOwner(input);
    const last = first.at(-1)!;
    const second = await triggers.listForOwner({
      ...input,
      after: { id: last.id, updatedAt: last.updatedAt, archived: false },
    });
    expect([...first, ...second].map((t) => t.id)).toEqual(ids.sort().reverse());
  });
  it("shows a script still running ahead of a newer waiting firing", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, store, database } = storeFixture;
    const fixture = await createFixture("running-first");
    const { trigger } = await createScheduleTrigger(fixture, "running-first");
    const first = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: trigger.id,
    });
    expect(
      (await triggers.listForOwner({ ownerId: fixture.userId }))[0]?.latestOccurrence,
    ).toMatchObject({ environmentId: first.environmentId, status: "pending", sent: false });
    await store.claimCommand(first.commandId, "running-first");
    await triggers.startExecution({
      commandId: first.commandId,
      runnerBootId: "boot-running-first",
      runnerId: fixture.runnerId,
    });
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 1000) })
      .where("id", "=", trigger.id)
      .execute();
    const due = await triggers.claimDueSchedules(new Date());
    expect(due.occurrences).toHaveLength(1);
    expect(
      (await triggers.listForOwner({ ownerId: fixture.userId }))[0]?.latestOccurrence?.id,
    ).toBe(first.id);
    expect((await triggers.getForOwner(trigger.id, fixture.userId, 1))?.occurrences[0]?.id).toBe(
      first.id,
    );
  });
  it("reads only the selected family when opening a task among thousands", async ({
    storeFixture,
  }) => {
    const { database, triggers, createFixture } = storeFixture;
    const { threadId, userId } = await createFixture("many tasks");
    const other = await sql<{ id: typeof threadId }>`
      with copies as materialized (select 'thr_' || gen_random_uuid() as id from generate_series(1, 1999))
      insert into threads
      select (jsonb_populate_record(null::threads, to_jsonb(t) || jsonb_build_object(
        'id', copies.id, 'lineage_root_thread_id', copies.id))).*
      from threads t cross join copies where t.id = ${threadId}
      returning id`.execute(database);
    for (const anchor of [threadId, ...other.rows.slice(0, 29).map(({ id }) => id)]) {
      await triggers.create({
        actorThreadId: null,
        anchorThreadId: anchor,
        createdBy: userId,
        idempotencyKey: anchor,
        name: "Daily check",
        script: { interpreter: null, text: "console.log('ok')" },
        source: {
          kind: "schedule",
          schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
        },
      });
    }
    await sql`analyze threads, triggers`.execute(database);
    // Count this read in isolation, without relying on timing or an exact plan.
    await database.transaction().execute(async (tx) => {
      const tasksRead = async () =>
        (
          await sql<{ tasks: number }>`
          select (seq_tup_read + idx_tup_fetch)::int as tasks from pg_stat_xact_user_tables
          where relid = 'threads'::regclass`.execute(tx)
        ).rows[0]!.tasks;
      const before = await tasksRead();
      const rows = await new TriggerStore(tx).listForOwner({
        ownerId: userId,
        anchorThreadId: threadId,
      });
      expect(rows).toHaveLength(1);
      expect((await tasksRead()) - before).toBeLessThan(30);
    });
  });

  it("lists a conversation's family: its live automations, then its own tasks' ones, ended last", async ({
    storeFixture,
  }) => {
    const { database, store, triggers, createFixture } = storeFixture;
    const f = await createFixture("family");
    const script = { interpreter: null, text: "console.log('ok')" } as const;
    const create = (name: string, anchorThreadId = f.threadId, ownTask?: true) =>
      triggers.create({
        actorThreadId: null,
        anchorThreadId,
        createdBy: f.userId,
        idempotencyKey: `family-${name}`,
        name,
        ...(ownTask ? { ownTask } : {}),
        script,
        source: { kind: "webhook" },
        webhookRouteKey: `wh_${randomUUID().replaceAll("-", "")}`,
      });
    const archive = (triggerId: TriggerId) =>
      triggers.setStatus({ actorThreadId: null, ownerId: f.userId, status: "archived", triggerId });
    const own = await create("Own live");
    await archive((await create("Own archived")).trigger.id);
    const monitor = await create("Monitor", f.threadId, true);
    const ended = await create("Ended", f.threadId, true);
    await archive(ended.trigger.id);
    // A worker handed work has its own family; its automations stay there.
    const { thread: worker } = await store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstanceId,
      idempotencyKey: "family-worker",
      modelSelection,
      parentThreadId: f.threadId,
      title: "Worker",
    });
    const handed = await store.enqueueThreadInput({
      content: [{ text: "Work", type: "text" }],
      idempotencyKey: "family-worker-input",
      policy: "queue",
      requestedBy: f.userId,
      source: { kind: "human" },
      threadId: worker.id,
    });
    await database
      .insertInto("delegations")
      .values({
        id: createId("delegation"),
        childRunId: handed.run!.id,
        childThreadId: worker.id,
        initialInputMessageId: handed.message.id,
        objective: "Work",
        origin: "run",
        parentAssignmentId: null,
        parentRunId: null,
        parentThreadId: f.threadId,
        parentOccurrenceId: null,
        parentWatchActivationId: null,
        status: "open",
        revision: 1,
        resultStatus: "pending",
        resultText: null,
        finishedAt: null,
        completedAt: null,
        replyTarget: null,
        resultAttemptedAt: null,
        resultMessageId: null,
        resultReason: null,
      })
      .execute();
    await create("Worker's", worker.id);
    const family = await triggers.listForOwner({
      anchorThreadId: f.threadId,
      ownerId: f.userId,
    });
    expect(family.map(({ name, status }) => [name, status])).toEqual([
      ["Monitor", "active"],
      ["Own live", "active"],
      ["Ended", "archived"],
    ]);
    expect(family[0]).toMatchObject({
      anchorThreadId: monitor.trigger.anchorThreadId,
      anchorThreadTitle: "Monitor",
    });
    // Ended ones never crowd out a live one.
    expect(
      (
        await triggers.listForOwner({
          anchorThreadId: f.threadId,
          limit: 2,
          ownerId: f.userId,
        })
      ).map(({ id }) => id),
    ).toEqual([monitor.trigger.id, own.trigger.id]);
  });
  it("orders occurrence completion before its Trigger fence", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, store, stagedTriggerEdge, detail } =
      storeFixture;
    const fixture = await createFixture("occurrence-trigger-order");
    const created = await createScheduleTrigger(fixture, "occurrence-trigger-order");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await store.claimCommand(occurrence.commandId, "occurrence-trigger-order");
    const runnerBootId = "occurrence-trigger-order";
    const started = await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId,
      runnerId: fixture.runnerId,
    });
    await stagedTriggerEdge(
      "trigger_occurrences",
      occurrence.id,
      "triggers",
      created.trigger.id,
      () =>
        triggers.completeExecution({
          executionGeneration: started.executionGeneration,
          runnerBootId,
          runnerId: fixture.runnerId,
          output: {
            completedAt: new Date().toISOString(),
            error: null,
            exitCode: 0,
            occurrenceId: occurrence.id,
            result: {
              ok: true,
            },
            status: "succeeded",
            stderr: "",
            stdout: "",
          },
        }),
    );
    expect((await detail(created.trigger.id, fixture.userId)).occurrences[0]).toMatchObject({
      status: "succeeded",
    });
  });
  it("does not treat an earlier Trigger generation's proof as proof for a retry", async ({
    storeFixture,
  }) => {
    const { createFixture, database, store, triggers } = storeFixture;
    const fixture = await createFixture("occurrence-retry-proof");
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: fixture.userId,
      label: "Connected agent",
      clientName: "Connected agent",
      accessMode: "full-access",
      grant: everythingAgentGrant,
      resource: "https://home.example.test/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await connections.connect(connection.id, { accessHash: randomUUID() })).toBe(true);
    const { trigger } = await triggers.create({
      actorThreadId: null,
      actorConnectionId: connection.id,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "occurrence-retry-proof",
      name: "Retry proof",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "schedule",
        schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
      },
    });
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: trigger.id,
    });
    const read = () =>
      database
        .selectFrom("triggerOccurrences")
        .selectAll()
        .where("id", "=", occurrence.id)
        .executeTakeFirstOrThrow();
    const runnerBootId = "same-boot";
    const runnerId = fixture.runnerId;
    const dispatch = { commandId: occurrence.commandId, runnerBootId, runnerId };
    expect(await store.claimCommand(occurrence.commandId, "first-dispatch")).not.toBeNull();
    const first = await triggers.startExecution(dispatch);
    await triggers.recordOccurrenceNotAdmitted(occurrence.id, first.executionGeneration);
    expect(await read()).toMatchObject({
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: null,
    });
    await store.retryCommand(occurrence.commandId, new Error("Not sent"));
    expect(
      await database
        .selectFrom("triggerOccurrenceAttempts")
        .select("occurrenceId")
        .where("occurrenceId", "=", occurrence.id)
        .execute(),
    ).toEqual([]);
    expect(await store.claimCommand(occurrence.commandId, "retry-dispatch")).not.toBeNull();
    const second = await triggers.startExecution(dispatch);
    expect(second.executionGeneration).toBe(first.executionGeneration + 1);
    const running = {
      status: "running",
      executionGeneration: second.executionGeneration,
      terminalEvidenceAt: null,
      contactLostAt: null,
    };
    expect(await read()).toMatchObject(running);
    const output = {
      occurrenceId: occurrence.id,
      completedAt: new Date().toISOString(),
      status: "succeeded" as const,
      result: null,
      error: null,
      exitCode: 0,
      stdout: "",
      stderr: "",
    };
    await expect(
      triggers.completeExecution({
        executionGeneration: first.executionGeneration,
        runnerBootId,
        runnerId,
        verifiedContainment: true,
        output,
      }),
    ).rejects.toThrow("Trigger result binding is stale");
    await triggers.recordOccurrenceNotAdmitted(occurrence.id, first.executionGeneration);
    expect(await read()).toMatchObject(running);
    await triggers.completeExecution({
      executionGeneration: second.executionGeneration,
      runnerBootId,
      runnerId,
      verifiedContainment: true,
      output,
    });
    expect(await read()).toMatchObject({
      ...running,
      status: "succeeded",
      terminalEvidenceAt: expect.any(Date),
    });
  });

  it("fences the target Run before an Occurrence input source", async ({ storeFixture }) => {
    const {
      createFixture,
      store,
      markRunning,
      createScheduleTrigger,
      triggers,
      stagedTriggerEdge,
    } = storeFixture;
    const fixture = await createFixture("input-occurrence-order");
    const queued = await store.enqueueThreadInput({
      content: [
        {
          text: "Existing work",
          type: "text",
        },
      ],
      idempotencyKey: "input-occurrence-work",
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: fixture.threadId,
    });
    if (!queued.run) throw new Error("Expected Run");
    await markRunning(fixture, queued.run.id);
    const created = await createScheduleTrigger(fixture, "input-occurrence-order");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await store.claimCommand(occurrence.commandId, "input-occurrence-order");
    await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "input-occurrence-order",
      runnerId: fixture.runnerId,
    });
    await stagedTriggerEdge("runs", queued.run.id, "trigger_occurrences", occurrence.id, () =>
      store.enqueueThreadInput({
        content: [
          {
            text: "Observed change",
            type: "text",
          },
        ],
        idempotencyKey: "input-occurrence-observation",
        policy: "steer",
        requestedBy: fixture.userId,
        source: {
          kind: "trigger",
          occurrenceId: occurrence.id,
        },
        threadId: fixture.threadId,
      }),
    );
  });
  it("fences the anchor task before an admitted Watch input source", async ({ storeFixture }) => {
    const { createFixture, createWatchTrigger, triggers, stagedTriggerEdge, store } = storeFixture;
    const fixture = await createFixture("input-watch-order");
    const created = await createWatchTrigger(fixture, "input-watch-order");
    const snapshot = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60000),
      runnerBootId: "input-watch-order",
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    const activation = snapshot.activations[0]!.activation;
    await stagedTriggerEdge(
      "threads",
      fixture.threadId,
      "trigger_watch_activations",
      activation.id,
      () =>
        store.enqueueAdmittedThreadInput({
          admission: {
            kind: "watch",
            request: {
              action: "thread.message",
              activationId: activation.id,
              anchorThreadId: fixture.threadId,
              createdBy: fixture.userId,
              environmentId: fixture.environmentId,
              executionGeneration: activation.executionGeneration,
              requestFingerprint: "a".repeat(64),
              requestId: "input-watch",
              revisionId: created.revision.id,
              triggerId: created.trigger.id,
            },
          },
          input: {
            content: [
              {
                text: "Watch observation",
                type: "text",
              },
            ],
            idempotencyKey: "input-watch",
            policy: "queue",
            requestedBy: fixture.userId,
            source: {
              activationId: activation.id,
              kind: "watch",
              observationId: "input-watch",
              revisionId: created.revision.id,
              triggerId: created.trigger.id,
            },
            threadId: fixture.threadId,
          },
        }),
    );
  });

  it("orders cancellation occurrences before their Trigger fence", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, stagedTriggerEdge, detail } =
      storeFixture;
    const fixture = await createFixture("cancel-occurrence-order");
    const created = await createScheduleTrigger(fixture, "cancel-occurrence-order");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await stagedTriggerEdge(
      "trigger_occurrences",
      occurrence.id,
      "triggers",
      created.trigger.id,
      () =>
        triggers.cancelPendingOccurrences(fixture.userId, {
          actorThreadId: null,
          triggerId: created.trigger.id,
        }),
    );
    expect((await detail(created.trigger.id, fixture.userId)).occurrences[0]).toMatchObject({
      status: "canceled",
    });
  });
  it("orders watch status after its Trigger fence", async ({ storeFixture }) => {
    const { createFixture, createWatchTrigger, triggers, stagedTriggerEdge, detail } = storeFixture;
    const fixture = await createFixture("watch-trigger-order");
    const created = await createWatchTrigger(fixture, "watch-trigger-order");
    const runnerBootId = "watch-trigger-order";
    const snapshot = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60000),
      runnerBootId,
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    const activation = snapshot.activations[0]!.activation;
    await stagedTriggerEdge(
      "triggers",
      created.trigger.id,
      "trigger_watch_activations",
      activation.id,
      () =>
        triggers.applyWatchStatus({
          activationId: activation.id,
          executionGeneration: activation.executionGeneration,
          healthySince: null,
          lastError: "restart",
          lastExitCode: 1,
          observed: "backoff",
          restartCount: 1,
          runnerBootId,
          runnerConnectionGeneration: 1,
          runnerId: fixture.runnerId,
          stderrTail: "",
          stdoutTail: "",
        }),
    );
    expect((await detail(created.trigger.id, fixture.userId)).activation).toMatchObject({
      restartCount: 1,
    });
  });
  it("orders watch revision capacity before Trigger and activation fences", async ({
    storeFixture,
  }) => {
    const { createFixture, createWatchTrigger, stagedTriggerEdge, triggers, detail } = storeFixture;
    const fixture = await createFixture("watch-capacity-order");
    const created = await createWatchTrigger(fixture, "watch-capacity-order");
    await stagedTriggerEdge(
      "execution_environments",
      fixture.environmentId,
      "triggers",
      created.trigger.id,
      () =>
        triggers.update({
          actorThreadId: null,
          expectedRevisionId: created.revision.id,
          ownerId: fixture.userId,
          triggerId: created.trigger.id,
          script: {
            interpreter: null,
            text: "await new Promise(() => {});",
          },
        }),
    );
    expect((await detail(created.trigger.id, fixture.userId)).trigger.currentRevisionId).not.toBe(
      created.revision.id,
    );
  });
  it("keeps an active schedule running across repeated failures and records failing_since (T9)", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, failManual, detail, database } = storeFixture;
    const fixture = await createFixture("three-failures");
    const created = await createScheduleTrigger(fixture, "three-failures");
    await failManual(fixture, created.trigger.id, "first");
    await failManual(fixture, created.trigger.id, "second");
    await failManual(fixture, created.trigger.id, "third");
    const afterThird = await detail(created.trigger.id, fixture.userId);
    expect(afterThird.trigger).toMatchObject({
      pauseReason: null,
      status: "active",
    });
    expect(afterThird.trigger.nextFireAt).not.toBeNull();
    const row = await database
      .selectFrom("triggers")
      .select(["failingSince", "failureNotifiedAt"])
      .where("id", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(row.failingSince).not.toBeNull();
    expect(row.failureNotifiedAt).not.toBeNull();
  });
  it("clears failingSince when a success interrupts failures", async ({ storeFixture }) => {
    const {
      createFixture,
      createScheduleTrigger,
      failManual,
      triggers,
      detail,
      succeedManual,
      database,
    } = storeFixture;
    const fixture = await createFixture("success-reset");
    const created = await createScheduleTrigger(fixture, "success-reset");
    await failManual(fixture, created.trigger.id, "first");
    const canceled = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await triggers.cancelPendingOccurrences(fixture.userId, {
      actorThreadId: null,
      occurrenceId: canceled.id,
      triggerId: created.trigger.id,
    });
    const readFailing = async () =>
      (
        await database
          .selectFrom("triggers")
          .select(["failingSince", "failureNotifiedAt"])
          .where("id", "=", created.trigger.id)
          .executeTakeFirstOrThrow()
      ).failingSince;
    expect(await readFailing()).not.toBeNull();
    await succeedManual(fixture, created.trigger.id, "success");
    expect(await readFailing()).toBeNull();
    await failManual(fixture, created.trigger.id, "second-series-1");
    await failManual(fixture, created.trigger.id, "second-series-2");
    expect(await readFailing()).not.toBeNull();
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      status: "active",
    });
  });
  it("does not mark failing for a failed occurrence pinned to a stale Revision", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, complete, detail, database } =
      storeFixture;
    const fixture = await createFixture("stale-revision");
    const created = await createScheduleTrigger(fixture, "stale-revision");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await triggers.update({
      actorThreadId: null,
      expectedRevisionId: created.revision.id,
      ownerId: fixture.userId,
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      triggerId: created.trigger.id,
    });
    await complete(fixture, occurrence, "failed", "stale-failure");
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      status: "active",
    });
    expect(
      (
        await database
          .selectFrom("triggers")
          .select("failingSince")
          .where("id", "=", created.trigger.id)
          .executeTakeFirstOrThrow()
      ).failingSince,
    ).toBeNull();
  });

  it("allows a manual run while paused and clears failingSince after success", async ({
    storeFixture,
  }) => {
    const {
      createFixture,
      createScheduleTrigger,
      failManual,
      succeedManual,
      triggers,
      detail,
      database,
    } = storeFixture;
    const fixture = await createFixture("paused-manual");
    const created = await createScheduleTrigger(fixture, "paused-manual");
    await failManual(fixture, created.trigger.id, "first");
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    await succeedManual(fixture, created.trigger.id, "repair-check");
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      pauseReason: null,
      status: "paused",
    });
    expect(
      (
        await database
          .selectFrom("triggers")
          .select("failingSince")
          .where("id", "=", created.trigger.id)
          .executeTakeFirstOrThrow()
      ).failingSince,
    ).toBeNull();
  });
  it("revokes a run started after Pause on another Pause or Stop, even after Resume", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store } = storeFixture;
    const fixture = await createFixture("after-pause");
    const ownerId = fixture.userId;
    const runner = { runnerBootId: "after-pause", runnerId: fixture.runnerId };
    for (const action of ["pause", "resume-pause", "stop"]) {
      const { trigger } = await createScheduleTrigger(fixture, action);
      const target = { actorThreadId: null, triggerId: trigger.id, ownerId };
      await triggers.setStatus({ ...target, status: "paused" });
      await expect(
        triggers.enqueueManual({ ...target, actorThreadId: fixture.threadId }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const run = await triggers.enqueueManual({ ...target, idempotencyKey: action });
      expect(await store.claimCommand(run.commandId, "after-pause")).not.toBeNull();
      const started = await triggers.startExecution({ ...runner, commandId: run.commandId });
      const scope = {
        ...runner,
        occurrenceId: run.id,
        executionGeneration: started.executionGeneration,
      };
      const binding = await triggers.activeFiringCapabilityScope(scope);
      expect(binding).not.toBeNull();
      await triggers.assertActiveExecutionBinding(binding!);
      if (action === "stop") {
        await triggers.cancelPendingOccurrences(ownerId, {
          actorThreadId: null,
          triggerId: trigger.id,
          occurrenceId: run.id,
          stopRunning: true,
        });
      } else {
        if (action === "resume-pause") {
          await triggers.setStatus({ ...target, status: "active" });
          const retry = await triggers.enqueueManual({ ...target, idempotencyKey: action });
          expect(retry.id).toBe(run.id);
        }
        await triggers.setStatus({ ...target, status: "paused" });
      }
      expect(await triggers.activeFiringCapabilityScope(scope)).toBeNull();
      await expect(triggers.assertActiveExecutionBinding(binding!)).rejects.toMatchObject({
        code: "forbidden",
      });
      await triggers.setStatus({ ...target, status: "active" });
      expect(await triggers.activeFiringCapabilityScope(scope)).toBeNull();
    }
  });

  it("keeps a disconnected run revoked across Pause and Resume", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, store, detail } = storeFixture;
    const fixture = await createFixture("offline-pause");
    const { trigger } = await createScheduleTrigger(fixture, "offline-pause");
    const target = { actorThreadId: null, triggerId: trigger.id, ownerId: fixture.userId };
    await triggers.setStatus({ ...target, status: "paused" });
    const run = await triggers.enqueueManual(target);
    const runner = { runnerBootId: "offline-pause", runnerId: fixture.runnerId };
    await store.claimCommand(run.commandId, "offline-pause");
    const started = await triggers.startExecution({ ...runner, commandId: run.commandId });
    await store.markCommandFrameSent(run.commandId);
    await triggers.attachRunnerFirings({ ...runner, dispatchingOccurrenceIds: [], firings: [] });
    expect((await detail(trigger.id, fixture.userId)).occurrences[0]?.status).toBe("unknown");
    await triggers.setStatus({ ...target, status: "paused" });
    await triggers.setStatus({ ...target, status: "active" });
    const reconnect = await triggers.attachRunnerFirings({
      ...runner,
      dispatchingOccurrenceIds: [],
      firings: [
        {
          occurrenceId: run.id,
          executionGeneration: started.executionGeneration,
          environmentId: fixture.environmentId,
          terminal: false,
        },
      ],
    });
    expect(reconnect.results).toMatchObject([{ status: "revoked" }]);
  });

  it("cancels a claimed run before its computer can start it on a second Pause", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store } = storeFixture;
    const fixture = await createFixture("claimed-pause");
    const { trigger } = await createScheduleTrigger(fixture, "claimed-pause");
    const target = { actorThreadId: null, triggerId: trigger.id, ownerId: fixture.userId };
    await triggers.setStatus({ ...target, status: "paused" });
    const run = await triggers.enqueueManual(target);
    expect(await store.claimCommand(run.commandId, "claimed-pause")).not.toBeNull();
    const result = await triggers.setStatusWithEffects({ ...target, status: "paused" });
    expect(result.canceledOccurrenceIds).toEqual([run.id]);
    await triggers.setStatus({ ...target, status: "active" });
    await expect(
      triggers.startExecution({
        commandId: run.commandId,
        runnerBootId: "claimed-pause",
        runnerId: fixture.runnerId,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  it("allows a single manual run during a deliberate pause and refuses a system pause", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store, database, detail } =
      storeFixture;
    const fixture = await createFixture("run-once");
    const { trigger } = await createScheduleTrigger(fixture, "run-once");
    const request = { actorThreadId: null, ownerId: fixture.userId, triggerId: trigger.id };
    await triggers.setStatus({ ...request, status: "paused" });
    const run = await triggers.enqueueManual({ ...request, idempotencyKey: "one" });
    expect((await triggers.enqueueManual({ ...request, idempotencyKey: "one" })).id).toBe(run.id);
    await expect(
      triggers.enqueueManual({ ...request, idempotencyKey: "two" }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await store.claimCommand(run.commandId, "manual")).not.toBeNull();
    const runner = { runnerBootId: "manual", runnerId: fixture.runnerId };
    const started = await triggers.startExecution({ commandId: run.commandId, ...runner });
    const scope = {
      ...runner,
      executionGeneration: started.executionGeneration,
      occurrenceId: run.id,
    };
    expect(await triggers.activeFiringCapabilityScope(scope)).not.toBeNull();
    expect((await detail(trigger.id, fixture.userId)).trigger).toMatchObject({
      nextFireAt: null,
      status: "paused",
    });
    await database
      .updateTable("triggers")
      .set({
        pausedBy: "system",
        pauseReason: "The computer was removed.",
      })
      .where("id", "=", trigger.id)
      .execute();
    expect(await triggers.activeFiringCapabilityScope(scope)).toBeNull();
    expect(await triggers.listPausedRunningFirings()).toMatchObject([{ occurrenceId: run.id }]);
    const blocked = await createScheduleTrigger(fixture, "system-paused");
    await database
      .updateTable("triggers")
      .set({
        status: "paused",
        pausedBy: "system",
        nextFireAt: null,
        pauseReason: "The computer was removed.",
      })
      .where("id", "=", blocked.trigger.id)
      .execute();
    await expect(
      triggers.enqueueManual({ ...request, triggerId: blocked.trigger.id }),
    ).rejects.toThrow("The computer was removed.");
    expect((await detail(blocked.trigger.id, fixture.userId)).occurrences).toHaveLength(0);
  });

  it("interrupts only the selected manual run and remembers Stop until its computer answers", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store, database } = storeFixture;
    const fixture = await createFixture("manual-stop");
    const { trigger } = await createScheduleTrigger(fixture, "manual-stop");
    const request = { actorThreadId: null, ownerId: fixture.userId, triggerId: trigger.id };
    const run = await triggers.enqueueManual(request);
    expect((await storeFixture.detail(trigger.id, fixture.userId)).occurrences[0]?.canStop).toBe(
      true,
    );
    await store.claimCommand(run.commandId, "manual-stop");
    const runner = { runnerBootId: "manual-stop", runnerId: fixture.runnerId };
    const started = await triggers.startExecution({ commandId: run.commandId, ...runner });
    const scope = {
      ...runner,
      executionGeneration: started.executionGeneration,
      occurrenceId: run.id,
    };
    const target = { actorThreadId: null, triggerId: trigger.id, occurrenceId: run.id };
    await triggers.cancelPendingOccurrences(fixture.userId, target);
    expect(await triggers.activeFiringCapabilityScope(scope)).not.toBeNull();
    const stop = await triggers.cancelPendingOccurrences(fixture.userId, {
      ...target,
      stopRunning: true,
    });
    expect(stop.stopping).toMatchObject(scope);
    expect(await automationLineageStands(database, { originatingOccurrenceId: run.id })).toBe(
      false,
    );
    expect(await triggers.listPausedRunningFirings()).toEqual([stop.stopping]);
    expect(await triggers.activeFiringCapabilityScope(scope)).toBeNull();
    await expect(triggers.enqueueManual(request)).rejects.toMatchObject({ code: "conflict" });
    const attach = (terminal: boolean) =>
      triggers.attachRunnerFirings({
        ...runner,
        dispatchingOccurrenceIds: [],
        firings: [
          {
            occurrenceId: run.id,
            executionGeneration: scope.executionGeneration,
            environmentId: fixture.environmentId,
            terminal,
          },
        ],
      });
    expect((await attach(false)).results).toMatchObject([{ status: "revoked" }]);
    expect((await attach(true)).results).toMatchObject([{ status: "attached" }]);
    await triggers.completeExecution({
      ...runner,
      executionGeneration: started.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        occurrenceId: run.id,
        status: "unknown",
        exitCode: null,
        error: "Lost contact",
        result: null,
        stderr: "",
        stdout: "",
      },
    });
    expect((await attach(false)).results).toMatchObject([{ status: "revoked" }]);
    expect((await attach(true)).results).toMatchObject([{ status: "attached" }]);
  });

  it("accepts the earlier computer’s receipt without replacing a newer run", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store, detail } = storeFixture;
    const fixture = await createFixture("manual-replace");
    const { trigger } = await createScheduleTrigger(fixture, "manual-replace");
    const target = { actorThreadId: null, triggerId: trigger.id, ownerId: fixture.userId };
    const first = await triggers.enqueueManual(target);
    const runner = { runnerBootId: "first", runnerId: fixture.runnerId };
    await store.claimCommand(first.commandId, "first");
    const started = await triggers.startExecution({ commandId: first.commandId, ...runner });
    await store.markCommandFrameSent(first.commandId);
    await triggers.attachRunnerFirings({ ...runner, dispatchingOccurrenceIds: [], firings: [] });
    expect((await detail(trigger.id, fixture.userId)).occurrences[0]?.status).toBe("unknown");
    const replacement = await triggers.enqueueManual(target);
    const receipt = {
      occurrenceId: first.id,
      environmentId: fixture.environmentId,
      executionGeneration: started.executionGeneration,
    };
    const rejoin = (terminal: boolean) =>
      triggers.attachRunnerFirings({
        ...runner,
        dispatchingOccurrenceIds: [],
        firings: [{ ...receipt, terminal }],
      });
    expect((await rejoin(false)).results).toMatchObject([{ status: "revoked" }]);
    expect((await rejoin(true)).results).toMatchObject([{ status: "attached" }]);
    expect((await detail(trigger.id, fixture.userId)).occurrences).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.id, status: "unknown" }),
        expect.objectContaining({ id: replacement.id, status: "pending" }),
      ]),
    );
  });

  it("rechecks a connected agent’s grant on a manual run during a pause", async ({
    storeFixture,
  }) => {
    const { createFixture, database, store, triggers } = storeFixture;
    const fixture = await createFixture("manual-agent");
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      accessMode: "full-access",
      clientName: "Reports",
      label: "Reports",
      expiresAt: new Date(Date.now() + 3_600_000),
      grant: { scope: "everything" },
      resource: "https://opensteer.test/mcp",
      userId: fixture.userId,
    });
    await connections.connect(connection.id, { accessHash: "manual-agent" });
    await database
      .updateTable("threads")
      .set({ originConnectionId: connection.id })
      .where("id", "=", fixture.threadId)
      .execute();
    const actor = { actorConnectionId: connection.id, actorThreadId: null };
    const { trigger } = await triggers.create({
      ...actor,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "reports",
      name: "Reports",
      source: { kind: "webhook" },
      webhookRouteKey: "whk_" + randomUUID().replaceAll("-", ""),
      script: { interpreter: null, text: "console.log('ready')" },
    });
    const target = { ...actor, ownerId: fixture.userId, triggerId: trigger.id };
    await triggers.setStatus({ ...target, status: "paused" });
    await expect(triggers.enqueueManual(target)).rejects.toMatchObject({ code: "forbidden" });
    const run = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: trigger.id,
    });
    expect(await store.claimCommand(run.commandId, "reports")).not.toBeNull();
    const runner = { runnerId: fixture.runnerId, runnerBootId: "reports" };
    const started = await triggers.startExecution({ ...runner, commandId: run.commandId });
    const scope = {
      ...runner,
      occurrenceId: run.id,
      executionGeneration: started.executionGeneration,
    };
    expect(await triggers.activeFiringCapabilityScope(scope)).not.toBeNull();
    await connections.revoke(fixture.userId, connection.id);
    expect(await triggers.activeFiringCapabilityScope(scope)).toBeNull();
  });

  it("keeps Cancel available for a selected manual run of a one-time reminder", async ({
    storeFixture,
  }) => {
    const { createFixture, triggers, store, detail } = storeFixture;
    const f = await createFixture("manual-reminder");
    const { trigger } = await triggers.create({
      actorThreadId: null,
      anchorThreadId: f.threadId,
      createdBy: f.userId,
      idempotencyKey: "manual-reminder",
      name: "Single reminder",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { kind: "at", at: new Date(Date.now() + 86400000).toISOString() },
      },
    });
    const request = { triggerId: trigger.id, ownerId: f.userId, actorThreadId: null };
    const waiting = await triggers.enqueueManual(request);
    const first = (await detail(trigger.id, f.userId)).occurrences[0]!;
    expect(first.canStop).not.toBe(true);
    const canceled = await triggers.cancelPendingOccurrences(f.userId, {
      actorThreadId: null,
      triggerId: trigger.id,
      occurrenceId: waiting.id,
    });
    expect(canceled.canceledOccurrenceIds).toEqual([waiting.id]);
    const second = await triggers.enqueueManual(request);
    await store.claimCommand(second.commandId, "single");
    await triggers.startExecution({
      commandId: second.commandId,
      runnerBootId: "single",
      runnerId: f.runnerId,
    });
    expect((await detail(trigger.id, f.userId)).occurrences[0]?.canStop).not.toBe(true);
    expect(
      (
        await triggers.cancelPendingOccurrences(f.userId, {
          actorThreadId: null,
          triggerId: trigger.id,
          occurrenceId: second.id,
          stopRunning: true,
        })
      ).stopping,
    ).toBeUndefined();
  });

  it("stops a claimed manual command before handoff and never starts it on retry", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store, detail } = storeFixture;
    const fixture = await createFixture("manual-race");
    const { trigger } = await createScheduleTrigger(fixture, "manual-race");
    const target = { actorThreadId: null, triggerId: trigger.id };
    const ownerId = fixture.userId;
    await expect(
      triggers.cancelPendingOccurrences(ownerId, { ...target, stopRunning: true }),
    ).rejects.toMatchObject({ code: "bad_request" });
    const runner = { runnerBootId: "manual-race", runnerId: fixture.runnerId };
    for (const phase of ["claimed", "unsent", "sent"]) {
      const task = await triggers.enqueueManual({ ...target, ownerId });
      const commandId = task.commandId;
      expect(await store.claimCommand(commandId, "manual-race")).not.toBeNull();
      if (phase !== "claimed") {
        const started = await triggers.startExecution({ ...runner, commandId });
        const authority = await triggers.activeFiringCapabilityScope({
          ...runner,
          occurrenceId: task.id,
          executionGeneration: started.executionGeneration,
        });
        await triggers.assertActiveExecutionBinding(authority!);
      }
      if (phase === "sent") await store.markCommandFrameSent(commandId);
      const result = await triggers.cancelPendingOccurrences(ownerId, {
        ...target,
        occurrenceId: task.id,
        stopRunning: true,
      });
      if (phase === "claimed") {
        expect(result.canceledOccurrenceIds).toEqual([task.id]);
        await expect(triggers.startExecution({ ...runner, commandId })).rejects.toMatchObject({
          code: "conflict",
        });
      } else {
        if (phase === "unsent") {
          await expect(store.markCommandFrameSent(commandId)).rejects.toMatchObject({
            code: "conflict",
          });
          expect((await detail(trigger.id, ownerId)).occurrences[0]?.sent).toBe(false);
        }
        if (phase === "sent") {
          await expect(store.retryCommand(commandId, new Error("sent"))).rejects.toMatchObject({
            code: "conflict",
          });
          expect((await detail(trigger.id, ownerId)).occurrences[0]?.status).toBe("running");
        }
        await store.retryCommand(commandId, new Error("not started"), {
          provenNotStarted: phase === "sent",
        });
      }
      expect((await detail(trigger.id, ownerId)).occurrences[0]?.status).toBe("canceled");
      expect(await store.claimCommand(commandId, "manual-race")).toBeNull();
    }
  });

  it("leaves a paused webhook closed to events while allowing its owner one run", async ({
    storeFixture,
  }) => {
    const { createFixture, triggers, store, detail } = storeFixture;
    const fixture = await createFixture("manual-webhook");
    const routeKey = "whk_manual_12345678901234567890123456789012";
    const { trigger } = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "manual-webhook",
      name: "Notify the desk",
      source: { kind: "webhook" },
      webhookRouteKey: routeKey,
      script: { interpreter: null, text: "console.log('ready')" },
    });
    const target = { actorThreadId: null, triggerId: trigger.id, ownerId: fixture.userId };
    await triggers.setStatus({ ...target, status: "paused" });
    await expect(
      triggers.enqueueWebhook({ headers: {}, method: "POST", routeKey }),
    ).rejects.toMatchObject({ code: "not_found" });
    const task = await triggers.enqueueManual(target);
    await store.claimCommand(task.commandId, "webhook");
    const runner = { runnerBootId: "webhook", runnerId: fixture.runnerId };
    const run = await triggers.startExecution({ commandId: task.commandId, ...runner });
    expect(
      await triggers.activeFiringCapabilityScope({
        ...runner,
        occurrenceId: task.id,
        executionGeneration: run.executionGeneration,
      }),
    ).not.toBeNull();
    expect((await detail(trigger.id, fixture.userId)).trigger.status).toBe("paused");
  });

  it("asks for five fields when setting a repeating schedule", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers } = storeFixture;
    const fixture = await createFixture("cron-fields");
    const refusal = {
      code: "bad_request",
      message:
        "Use five fields (minute, hour, day, month and weekday), for example 0 9 * * MON-FRI.",
    };
    for (const expression of ["MON", "* MON", "* * MON", "9  *\t* *"]) {
      await expect(createScheduleTrigger(fixture, "short", expression)).rejects.toMatchObject(
        refusal,
      );
    }
    const { trigger, revision } = await createScheduleTrigger(fixture, "daily", "@daily");
    await expect(
      triggers.update({
        actorThreadId: null,
        expectedRevisionId: revision.id,
        ownerId: fixture.userId,
        source: {
          kind: "schedule",
          schedule: { expression: "9 * * *", kind: "cron", timezone: "UTC" },
        },
        triggerId: trigger.id,
      }),
    ).rejects.toMatchObject(refusal);
    await createScheduleTrigger(fixture, "weekdays", "@weekdays");
    await createScheduleTrigger(fixture, "seconds", "15 * * * * *");
  });

  it("keeps the time when renaming a saved short schedule", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, database, detail } = storeFixture;
    const fixture = await createFixture("cron-name");
    const { trigger, revision } = await createScheduleTrigger(fixture, "cron-name");
    await database
      .updateTable("triggerRevisions")
      .set({ source: sql`jsonb_set(source, '{schedule,expression}', '"9 * * *"')` })
      .where("id", "=", revision.id)
      .execute();
    const nextFireAt = new Date(Date.now() + 90_000).toISOString();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(nextFireAt) })
      .where("id", "=", trigger.id)
      .execute();
    const target = { actorThreadId: null, ownerId: fixture.userId, triggerId: trigger.id };
    const { source } = (await detail(trigger.id, fixture.userId)).revision;
    expect(source).toMatchObject({ schedule: { expression: "9 * * *" } });
    const renamed = await triggers.update({
      ...target,
      expectedRevisionId: revision.id,
      name: "Nine",
    });
    expect(renamed.trigger.nextFireAt).toBe(nextFireAt);
    const echoed = await triggers.update({
      ...target,
      expectedRevisionId: renamed.revision.id,
      name: "Nine daily",
      source,
    });
    expect(echoed.revision.source).toEqual(source);
    expect(echoed.trigger.nextFireAt).toBe(nextFireAt);
    await expect(
      triggers.update({
        ...target,
        expectedRevisionId: echoed.revision.id,
        source: {
          kind: "schedule",
          schedule: { expression: "9 * * *", kind: "cron", timezone: "Europe/Berlin" },
        },
      }),
    ).rejects.toMatchObject({ code: "bad_request" });
  });

  it("a Home ready again before 07:00 claims the saved instant exactly once", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers } = storeFixture;
    const fixture = await createFixture("home-resume");
    const { trigger } = await createScheduleTrigger(fixture, "seven", "0 7 * * *");
    const due = Date.parse(trigger.nextFireAt!);
    expect(new Date(due).toISOString()).toContain("T07:00:00.000Z");
    expect((await triggers.claimDueSchedules(new Date(due - 1))).occurrences).toHaveLength(0);
    const claim = () => triggers.claimDueSchedules(new Date(due));
    const results = await Promise.all([claim(), claim()]);
    expect(results.flatMap((r) => r.occurrences).map((o) => o.event.source)).toEqual([
      { kind: "schedule", scheduledFor: trigger.nextFireAt },
    ]);
  });

  it.for([0, 30])(
    "keeps one run for a saved hour when the Home wakes %i seconds later",
    async (seconds, { storeFixture }) => {
      const { createFixture, createScheduleTrigger, triggers, database, detail, complete } =
        storeFixture;
      const fixture = await createFixture("saved-hour");
      const { trigger, revision } = await createScheduleTrigger(fixture, "saved-hour");
      await database
        .updateTable("triggerRevisions")
        .set({ source: sql`jsonb_set(source, '{schedule,expression}', '"9 * * *"')` })
        .where("id", "=", revision.id)
        .execute();
      const due = Date.parse(trigger.nextFireAt!);
      const pass = await triggers.claimDueSchedules(new Date(due + seconds * 1_000));
      expect(pass.failures).toEqual([]);
      expect(pass.occurrences).toHaveLength(1);
      const run = pass.occurrences[0]!;
      expect(run.event.source).toEqual({ kind: "schedule", scheduledFor: trigger.nextFireAt });
      await complete(fixture, run, "succeeded", "saved-hour");
      expect(await triggers.claimDueSchedules(new Date(due + 59_000))).toMatchObject({
        changed: false,
        occurrences: [],
        failures: [],
      });
      const saved = await detail(trigger.id, fixture.userId);
      expect(saved.occurrences).toHaveLength(1);
      expect(saved.revision.source).toMatchObject({ schedule: { expression: "9 * * *" } });
      expect(saved.trigger).toMatchObject({
        status: "active",
        nextFireAt: new Date(due + 86_400_000).toISOString(),
      });
      await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: trigger.id,
      });
      expect((await detail(trigger.id, fixture.userId)).occurrences).toHaveLength(2);
    },
  );

  it("replaces an overlong schedule with a one-time reminder", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, database } = storeFixture;
    const fixture = await createFixture("cron-repair");
    const { trigger, revision } = await createScheduleTrigger(fixture, "cron-repair");
    const expression = "0".repeat(248) + " 9 * * *";
    await database
      .updateTable("triggerRevisions")
      .set({ source: sql`jsonb_set(source, '{schedule,expression}', ${jsonValue(expression)})` })
      .where("id", "=", revision.id)
      .execute();

    const at = new Date(Date.now() + 3_600_000).toISOString();
    const updated = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: revision.id,
      ownerId: fixture.userId,
      source: { kind: "schedule", schedule: { kind: "at", at } },
      triggerId: trigger.id,
    });
    expect(updated.trigger.nextFireAt).toBe(at);
    expect(updated.revision.source).toMatchObject({ schedule: { kind: "at", at } });
  });

  it.for(["fields", "length"])(
    "pauses only the schedule over the %s bound and fires all ten others in one pass",
    async (bound, { storeFixture }) => {
      const expression = bound === "length" ? "0".repeat(248) + " 9 * * *" : "*,*,*,*,* 9 * * *";
      const { createFixture, createScheduleTrigger, triggers, database, detail, store } =
        storeFixture;
      const fixture = await createFixture("cron-bound");
      const now = new Date();
      const ids: TriggerId[] = [];
      for (let i = 0; i < 11; i++) {
        const { trigger } = await createScheduleTrigger(fixture, `cron-bound-${i}`);
        ids.push(trigger.id);
        await database
          .updateTable("triggers")
          .set({ nextFireAt: new Date(+now - 11 + i) })
          .where("id", "=", trigger.id)
          .execute();
      }
      const id = ids[5]!;
      const running = await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: id,
      });
      await store.claimCommand(running.commandId, "cron-bound");
      await triggers.startExecution({
        commandId: running.commandId,
        runnerBootId: "cron-bound",
        runnerId: fixture.runnerId,
      });
      await database
        .updateTable("triggerRevisions")
        .set({ source: sql`jsonb_set(source, '{schedule,expression}', ${jsonValue(expression)})` })
        .where("triggerId", "=", id)
        .execute();

      const pass = await triggers.claimDueSchedules(now);
      expect(pass.failures).toEqual([]);
      expect(pass.occurrences.map((run) => run.triggerId)).toEqual(ids.filter((key) => key !== id));
      expect(pass.runningFirings).toMatchObject([{ occurrenceId: running.id }]);
      const { trigger, revision } = await detail(id, fixture.userId);
      expect(trigger).toMatchObject({
        status: "paused",
        nextFireAt: null,
        pauseReason: `Invalid cron expression: ${expression}`,
      });
      const rows = await triggers.listForOwner({ ownerId: fixture.userId });
      expect(rows.filter((row) => row.status === "active")).toHaveLength(10);
      const shown = bound === "length" ? `${expression.slice(0, 254)}…` : expression;
      expect(revision.source).toMatchObject({ schedule: { expression: shown } });
      expect(rows.find((row) => row.id === id)?.source).toEqual(revision.source);
      const target = { actorThreadId: null, ownerId: fixture.userId, triggerId: id };
      await expect(
        triggers.update({
          ...target,
          expectedRevisionId: revision.id,
          name: "Renamed",
          source: revision.source,
        }),
      ).rejects.toMatchObject({
        code: "bad_request",
        message: `Invalid cron expression: ${shown}`,
      });
      await expect(triggers.setStatus({ ...target, status: "active" })).rejects.toMatchObject({
        code: "bad_request",
        message: `Invalid cron expression: ${expression}`,
      });
      expect(
        await database
          .selectFrom("triggerRevisions")
          .select("source")
          .where("triggerId", "=", id)
          .execute(),
      ).toMatchObject([{ source: { schedule: { expression } } }]);
      expect(await triggers.claimDueSchedules(now)).toMatchObject({ changed: false, failures: [] });
    },
  );

  it("records a due schedule on a removed task without authorizing dispatch", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, database } = storeFixture;
    const fixture = await createFixture("removed-anchor");
    const { trigger } = await createScheduleTrigger(fixture, "removed-anchor");
    await database
      .updateTable("threads")
      .set({ removedAt: new Date() })
      .where("id", "=", fixture.threadId)
      .execute();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 1000) })
      .where("id", "=", trigger.id)
      .execute();
    const { occurrences } = await triggers.claimDueSchedules(new Date());
    expect(occurrences.map((run) => run.triggerId)).toEqual([trigger.id]);
    await expect(triggers.loadDispatchContext(occurrences[0]!.commandId)).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("cancels a scheduled occurrence still in the queue on Pause", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, database } = storeFixture;
    const fixture = await createFixture("pause-schedule");
    const { trigger } = await createScheduleTrigger(fixture, "pause-schedule");
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 1000) })
      .where("id", "=", trigger.id)
      .execute();
    const [due] = (await triggers.claimDueSchedules(new Date())).occurrences;
    const wrong = await triggers.cancelPendingOccurrences(fixture.userId, {
      actorThreadId: null,
      triggerId: trigger.id,
      occurrenceId: due!.id,
      stopRunning: true,
    });
    expect(wrong.canceledOccurrenceIds).toEqual([]);
    const paused = await triggers.setStatusWithEffects({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: trigger.id,
      status: "paused",
    });
    expect(paused.canceledOccurrenceIds).toEqual([due!.id]);
  });

  it("counts an in-flight failure without changing an already paused Trigger, and cancels pending firings on pause (Y12)", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store, detail } = storeFixture;
    const fixture = await createFixture("already-paused");
    const created = await createScheduleTrigger(fixture, "already-paused");
    const pendingOcc = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const pausedWithPending = await triggers.setStatusWithEffects({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    expect(pausedWithPending.canceledOccurrenceIds).toEqual([pendingOcc.id]);
    expect(pausedWithPending.runningFirings).toEqual([]);

    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    const runningOcc = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await store.claimCommand(runningOcc.commandId, "pause-test");
    const started = await triggers.startExecution({
      commandId: runningOcc.commandId,
      runnerBootId: "boot-already-paused",
      runnerId: fixture.runnerId,
    });
    const pausedWithRunning = await triggers.setStatusWithEffects({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    expect(pausedWithRunning.runningFirings).toEqual([
      {
        commandId: runningOcc.commandId,
        environmentId: fixture.environmentId,
        executionGeneration: started.executionGeneration,
        occurrenceId: runningOcc.id,
        runnerBootId: "boot-already-paused",
        runnerId: fixture.runnerId,
      },
    ]);
    await triggers.completeExecution({
      executionGeneration: started.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: "Program failed",
        exitCode: 1,
        occurrenceId: runningOcc.id,
        result: null,
        status: "failed",
        stderr: "failure\n",
        stdout: "",
      },
      runnerBootId: "boot-already-paused",
      runnerId: fixture.runnerId,
    });
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      pauseReason: null,
      status: "paused",
    });

    const archived = await createScheduleTrigger(fixture, "already-archived");
    const archivedOccurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: archived.trigger.id,
    });
    await store.claimCommand(archivedOccurrence.commandId, "archive-test");
    const archivedStarted = await triggers.startExecution({
      commandId: archivedOccurrence.commandId,
      runnerBootId: "boot-already-archived",
      runnerId: fixture.runnerId,
    });
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "archived",
      triggerId: archived.trigger.id,
    });
    await triggers.completeExecution({
      executionGeneration: archivedStarted.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: "Program failed",
        exitCode: 1,
        occurrenceId: archivedOccurrence.id,
        result: null,
        status: "failed",
        stderr: "failure\n",
        stdout: "",
      },
      runnerBootId: "boot-already-archived",
      runnerId: fixture.runnerId,
    });
    expect((await detail(archived.trigger.id, fixture.userId)).trigger).toMatchObject({
      pauseReason: null,
      status: "archived",
    });
  });
  it("clears failures and recomputes a schedule when resumed after manual pause", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, failManual, triggers } = storeFixture;
    const fixture = await createFixture("resume");
    const created = await createScheduleTrigger(fixture, "resume");
    await failManual(fixture, created.trigger.id, "first");
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    const resumed = await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    expect(resumed).toMatchObject({
      pauseReason: null,
      status: "active",
    });
    expect(Date.parse(resumed.nextFireAt ?? "")).toBeGreaterThan(Date.now());
    const pausedManually = await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    expect(pausedManually.pauseReason).toBeNull();
    const archived = await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "archived",
      triggerId: created.trigger.id,
    });
    expect(archived.pauseReason).toBeNull();
  });
  it("wakes the scheduler when a program repair makes a waiting schedule runnable", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, database, triggers } = storeFixture;
    const fixture = await createFixture("program-repair-wake");
    const created = await createScheduleTrigger(fixture, "program-repair-wake");
    // A legacy non-script revision: the schedule keeps its future time but cannot run.
    await sql`update trigger_revisions set script = null, legacy_source = 'export default () => null;'
      where id = ${created.revision.id}`.execute(database);
    expect(await triggers.nextScheduleAt()).toBeNull();
    const reactions: string[] = [];
    const unhook = installPersonalMutationHooks(database, {
      wake() {},
      react: (reaction) => {
        reactions.push(reaction.type);
      },
      onFailure(error) {
        throw error;
      },
    });
    try {
      await triggers.update({
        actorThreadId: null,
        expectedRevisionId: created.revision.id,
        ownerId: fixture.userId,
        script: {
          interpreter: null,

          text: "console.log('ok')",
        },
        triggerId: created.trigger.id,
      });
    } finally {
      unhook();
    }
    expect(await triggers.nextScheduleAt()).toEqual(expect.any(Date));
    expect(reactions).toContain("triggerSchedulesChanged");
  });
  it("keeps failingSince on a name-only update and preserves revision history on updates", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, failManual, triggers, database } = storeFixture;
    const fixture = await createFixture("revision-reset");
    const created = await createScheduleTrigger(fixture, "revision-reset");
    await failManual(fixture, created.trigger.id, "first");
    const renamed = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: created.revision.id,
      name: "Renamed only",
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    expect(renamed.trigger.name).toBe("Renamed only");
    expect(
      (
        await database
          .selectFrom("triggers")
          .select("failingSince")
          .where("id", "=", created.trigger.id)
          .executeTakeFirstOrThrow()
      ).failingSince,
    ).not.toBeNull();
    const repaired = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: renamed.revision.id,
      ownerId: fixture.userId,
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      triggerId: created.trigger.id,
    });
    expect(repaired.revision.ordinal).toBe(3);
    await failManual(fixture, created.trigger.id, "after-program-update");
    const rescheduled = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: repaired.revision.id,
      ownerId: fixture.userId,
      source: {
        kind: "schedule",
        schedule: {
          expression: "30 9 * * *",
          kind: "cron",
          timezone: "UTC",
        },
      },
      triggerId: created.trigger.id,
    });
    expect(rescheduled.revision.ordinal).toBe(4);
  });
  it("keeps accepting webhooks across repeated failures and refuses them once paused (T9)", async ({
    storeFixture,
  }) => {
    const { createFixture, triggers, failManual } = storeFixture;
    const fixture = await createFixture("paused-webhook");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "paused-webhook",
      name: "Paused webhook",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: {
        kind: "webhook",
      },
      webhookRouteKey: "wh_paused_webhook_123456789012345678",
    });
    await failManual(fixture, created.trigger.id, "first");
    await failManual(fixture, created.trigger.id, "second");
    await failManual(fixture, created.trigger.id, "third");
    const stillAccepted = await triggers.enqueueWebhook({
      headers: {},
      method: "POST",
      payload: null,
      routeKey: created.trigger.webhookRouteKey ?? "",
    });
    expect(stillAccepted.occurrence.status).toBe("pending");
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    await expect(
      triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        payload: null,
        routeKey: created.trigger.webhookRouteKey ?? "",
      }),
    ).rejects.toMatchObject({
      code: "not_found",
      message: "Webhook not found",
    });
  });
  it("does not reset the count when a stale-Revision occurrence succeeds", async ({
    storeFixture,
  }) => {
    const { createFixture, triggers, complete, detail } = storeFixture;
    const fixture = await createFixture("stale-success");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "stale-success-wh",
      name: "Stale success",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: { kind: "webhook" },
      webhookRouteKey: "wh_stale_success_1234567890123456789",
    });
    const stale = (
      await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        routeKey: created.trigger.webhookRouteKey!,
      })
    ).occurrence;
    await storeFixture.store.claimCommand(stale.commandId, "stale-success-dispatcher");
    const staleStarted = await triggers.startExecution({
      commandId: stale.commandId,
      runnerBootId: "boot-stale-1",
      runnerId: fixture.runnerId,
    });
    // Mark the frame sent so restart settles it to unknown (rather than resetting unsent to pending, Z5).
    await storeFixture.database
      .updateTable("commands")
      .set({ frameSentAt: new Date() })
      .where("id", "=", stale.commandId)
      .execute();
    // Mark the stale firing unknown when the Runner restarts without it, unblocking later firings.
    await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [],
      firings: [],
      runnerBootId: "boot-stale-2",
      runnerId: fixture.runnerId,
    });
    await triggers.update({
      actorThreadId: null,
      expectedRevisionId: created.revision.id,
      ownerId: fixture.userId,
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      triggerId: created.trigger.id,
    });
    const first = (
      await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        routeKey: created.trigger.webhookRouteKey!,
      })
    ).occurrence;
    const second = (
      await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        routeKey: created.trigger.webhookRouteKey!,
      })
    ).occurrence;
    await complete(fixture, first, "failed", "first");
    await complete(fixture, second, "failed", "second");
    // Late proof settles the stale-Revision occurrence to succeeded without clearing failingSince.
    await triggers.completeExecution({
      executionGeneration: staleStarted.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: stale.id,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
      runnerBootId: "boot-stale-1",
      runnerId: fixture.runnerId,
    });
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      status: "active",
    });
    expect(
      (
        await storeFixture.database
          .selectFrom("triggers")
          .select("failingSince")
          .where("id", "=", created.trigger.id)
          .executeTakeFirstOrThrow()
      ).failingSince,
    ).not.toBeNull();
  });
  it("treats a repeated status as a no-op that keeps the reason and failing state", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, failManual, triggers, database } = storeFixture;
    const fixture = await createFixture("repeat-status");
    const created = await createScheduleTrigger(fixture, "repeat-status");
    await failManual(fixture, created.trigger.id, "first");
    const stillActive = await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    expect(stillActive.status).toBe("active");
    expect(
      (
        await database
          .selectFrom("triggers")
          .select("failingSince")
          .where("id", "=", created.trigger.id)
          .executeTakeFirstOrThrow()
      ).failingSince,
    ).not.toBeNull();
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    await database
      .updateTable("triggers")
      .set({ pauseReason: "Paused because its task was marked done." })
      .where("id", "=", created.trigger.id)
      .execute();
    const stillPaused = await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    expect(stillPaused).toMatchObject({
      pauseReason: "Paused because its task was marked done.",
      status: "paused",
    });
  });
  it("rejects an update that changes nothing", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, triggers, detail } = storeFixture;
    const fixture = await createFixture("empty-update");
    const created = await createScheduleTrigger(fixture, "empty-update");
    await expect(
      triggers.update({
        actorThreadId: null,
        expectedRevisionId: created.revision.id,
        ownerId: fixture.userId,
        triggerId: created.trigger.id,
      }),
    ).rejects.toMatchObject({
      code: "bad_request",
    });
    expect((await detail(created.trigger.id, fixture.userId)).revision.id).toBe(
      created.revision.id,
    );
  });
  it("refuses overlapping manual runs (Y11) and counts sequential failures without auto-pausing (T9)", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, complete, detail } = storeFixture;
    const fixture = await createFixture("concurrent");
    const created = await createScheduleTrigger(fixture, "concurrent");
    const first = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await expect(
      triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: created.trigger.id,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await complete(fixture, first, "failed", "seq-0");
    const second = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await complete(fixture, second, "failed", "seq-1");
    const third = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await complete(fixture, third, "failed", "seq-2");
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      pauseReason: null,
      status: "active",
    });
  });
  it("tracks failures independently for each Trigger", async ({ storeFixture }) => {
    const { createFixture, createScheduleTrigger, failManual, detail, database } = storeFixture;
    const fixture = await createFixture("per-trigger");
    const failing = await createScheduleTrigger(fixture, "per-trigger-failing");
    const unaffected = await createScheduleTrigger(fixture, "per-trigger-unaffected");
    await failManual(fixture, failing.trigger.id, "first");
    await failManual(fixture, failing.trigger.id, "second");
    await failManual(fixture, failing.trigger.id, "third");
    expect((await detail(failing.trigger.id, fixture.userId)).trigger).toMatchObject({
      status: "active",
    });
    expect((await detail(unaffected.trigger.id, fixture.userId)).trigger).toMatchObject({
      pauseReason: null,
      status: "active",
    });
    const rows = await database
      .selectFrom("triggers")
      .select(["id", "failingSince"])
      .where("id", "in", [failing.trigger.id, unaffected.trigger.id])
      .execute();
    expect(rows.find((r) => r.id === failing.trigger.id)?.failingSince).not.toBeNull();
    expect(rows.find((r) => r.id === unaffected.trigger.id)?.failingSince).toBeNull();
  });
  it("reads downstream Runs separately from the Trigger program outcome", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store, detail } = storeFixture;
    const fixture = await createFixture("downstream-runs");
    const created = await createScheduleTrigger(fixture, "downstream-runs");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const runnerBootId = `boot-downstream-${randomUUID()}`;
    const claimed = await store.claimCommand(occurrence.commandId, "downstream-dispatcher");
    if (!claimed) throw new Error("Expected Trigger command claim");
    const started = await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId,
      runnerId: fixture.runnerId,
    });
    const first = await store.enqueueThreadInput({
      content: [
        {
          text: "Summarize the inbox",
          type: "text",
        },
      ],
      idempotencyKey: "downstream-first",
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "trigger",
        occurrenceId: occurrence.id,
      },
      threadId: fixture.threadId,
    });
    const second = await store.enqueueThreadInput({
      content: [
        {
          text: "Check the calendar",
          type: "text",
        },
      ],
      idempotencyKey: "downstream-second",
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "trigger",
        occurrenceId: occurrence.id,
      },
      threadId: fixture.threadId,
    });
    if (!first.run) throw new Error("Expected the first downstream Run");
    expect(second.run).toBeNull();
    await triggers.completeExecution({
      executionGeneration: started.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: occurrence.id,
        result: {
          queued: true,
        },
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
      runnerBootId,
      runnerId: fixture.runnerId,
    });
    const value = await detail(created.trigger.id, fixture.userId);
    expect(value.occurrences[0]?.status).toBe("succeeded");
    expect(value.downstreamRunsTruncated).toBe(false);
    expect(value.downstreamRuns).toEqual([
      expect.objectContaining({
        occurrenceId: occurrence.id,
        run: expect.objectContaining({
          id: first.run.id,
          status: "queued",
        }),
        threadTitle: "Thread downstream-runs",
      }),
    ]);
  });
  it("wakes a task that can't start once, however often its schedule came due meanwhile", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, database, markRunning, store, triggers } =
      storeFixture;
    const fixture = await createFixture("waiting-schedule");
    const { trigger } = await createScheduleTrigger(fixture, "waiting-schedule");
    const wakes = async (text: string, by: "manual" | "schedule" = "schedule") => {
      await database
        .updateTable("triggers")
        .set({ nextFireAt: new Date(Date.now() - 1_000) })
        .where("id", "=", trigger.id)
        .execute();
      const occurrence =
        by === "manual"
          ? await triggers.enqueueManual({
              actorThreadId: null,
              ownerId: fixture.userId,
              triggerId: trigger.id,
            })
          : (await triggers.claimDueSchedules(new Date())).occurrences[0]!;
      await store.claimCommand(occurrence.commandId, "waiting-schedule");
      const runner = { runnerBootId: "boot-waiting-schedule", runnerId: fixture.runnerId };
      const { executionGeneration } = await triggers.startExecution({
        commandId: occurrence.commandId,
        ...runner,
      });
      const woken = await store.enqueueThreadInput({
        content: [{ type: "text", text }],
        idempotencyKey: `wake-${occurrence.id}`,
        policy: "queue",
        requestedBy: fixture.userId,
        source: { kind: "trigger", occurrenceId: occurrence.id },
        threadId: fixture.threadId,
      });
      await triggers.completeExecution({
        executionGeneration,
        output: {
          completedAt: new Date().toISOString(),
          error: null,
          exitCode: 0,
          occurrenceId: occurrence.id,
          result: null,
          status: "succeeded",
          stderr: "",
          stdout: "",
        },
        ...runner,
      });
      return woken;
    };
    const first = await wakes("Write the brief");
    expect((await wakes("Write the brief")).message.id).toBe(first.message.id);
    // What it found is news each time, and a person who starts it by hand means it.
    const found = await wakes("Two new letters");
    const byHand = await wakes("Write the brief", "manual");
    const waiting = () =>
      database
        .selectFrom("threadInputs")
        .select("messageId")
        .where("threadId", "=", fixture.threadId)
        .where("state", "=", "pending")
        .orderBy("queueRank")
        .execute();
    expect(await waiting()).toEqual(
      [first, found, byHand].map(({ message }) => ({ messageId: message.id })),
    );
    // Once it went out, the next time it comes due is a wake of its own.
    await markRunning(fixture, first.run!.id);
    await database
      .updateTable("threadInputs")
      .set({ state: "claimed", runId: first.run!.id })
      .where("messageId", "=", first.message.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({ state: "cancelled", cancelReason: "withdrawn" })
      .where("messageId", "=", byHand.message.id)
      .execute();
    const next = await wakes("Write the brief");
    expect([first.message.id, byHand.message.id]).not.toContain(next.message.id);
  });
  it("replays a merged wake whose answer was lost even after the first message went out", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, database, markRunning, store, triggers } =
      storeFixture;
    const fixture = await createFixture("lost-answer");
    const { trigger } = await createScheduleTrigger(fixture, "lost-answer");
    const runner = { runnerBootId: "boot-lost-answer", runnerId: fixture.runnerId };
    const fires = async () => {
      await database
        .updateTable("triggers")
        .set({ nextFireAt: new Date(Date.now() - 1_000) })
        .where("id", "=", trigger.id)
        .execute();
      const { id, commandId } = (await triggers.claimDueSchedules(new Date())).occurrences[0]!;
      await store.claimCommand(commandId, "lost-answer");
      const { executionGeneration } = await triggers.startExecution({ commandId, ...runner });
      const send = () =>
        store.enqueueThreadInput({
          content: [{ type: "text", text: "Write the brief" }],
          idempotencyKey: `wake-${id}`,
          policy: "queue",
          requestedBy: fixture.userId,
          source: { kind: "trigger", occurrenceId: id },
          threadId: fixture.threadId,
        });
      const ends = () =>
        triggers.completeExecution({
          executionGeneration,
          output: {
            completedAt: new Date().toISOString(),
            error: null,
            exitCode: 0,
            occurrenceId: id,
            result: null,
            status: "succeeded",
            stderr: "",
            stdout: "",
          },
          ...runner,
        });
      return { ends, send };
    };
    const first = await fires();
    const one = await first.send();
    await first.ends();
    const second = await fires();
    expect((await second.send()).message.id).toBe(one.message.id);
    await markRunning(fixture, one.run!.id);
    await database
      .updateTable("threadInputs")
      .set({ state: "claimed", runId: one.run!.id })
      .where("messageId", "=", one.message.id)
      .execute();
    expect((await second.send()).message.id).toBe(one.message.id);
    expect(
      await database
        .selectFrom("threadInputs")
        .select("messageId")
        .where("threadId", "=", fixture.threadId)
        .where("state", "=", "pending")
        .execute(),
    ).toEqual([]);
    await second.ends();
  });
  it("associates a Trigger message that steers a Run from another causal chain", async ({
    storeFixture,
  }) => {
    const { createFixture, store, markRunning, database, createScheduleTrigger, triggers, detail } =
      storeFixture;
    const fixture = await createFixture("steered-downstream-run");
    const older = await store.enqueueThreadInput({
      content: [
        {
          text: "Start older existing work",
          type: "text",
        },
      ],
      idempotencyKey: "steered-downstream-older",
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: fixture.threadId,
    });
    if (!older.run) throw new Error("Expected the older existing Run");
    const newerThread = await store.createThread({
      createdBy: fixture.userId,
      environmentId: fixture.environmentId,
      harnessInstanceId: fixture.harnessInstanceId,
      idempotencyKey: "steered-downstream-newer-thread",
      modelSelection,
      title: "Newer target Thread",
    });
    const newer = await store.enqueueThreadInput({
      content: [
        {
          text: "Start newer existing work",
          type: "text",
        },
      ],
      idempotencyKey: "steered-downstream-newer",
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: newerThread.thread.id,
    });
    if (!newer.run) throw new Error("Expected the newer existing Run");
    await markRunning(fixture, older.run.id, {
      createdAt: new Date("2020-01-01T00:00:00.000Z"),
    });
    await markRunning(fixture, newer.run.id);
    await database
      .updateTable("threadInputs")
      .set({
        runId: older.run.id,
        state: "claimed",
      })
      .where("messageId", "=", older.message.id)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("threadInputs")
      .set({
        runId: newer.run.id,
        state: "claimed",
      })
      .where("messageId", "=", newer.message.id)
      .executeTakeFirstOrThrow();
    const created = await createScheduleTrigger(fixture, "steered-downstream-run");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const runnerBootId = `boot-steered-downstream-${randomUUID()}`;
    const claimed = await store.claimCommand(occurrence.commandId, "steered-trigger-dispatcher");
    if (!claimed) throw new Error("Expected Trigger command claim");
    await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId,
      runnerId: fixture.runnerId,
    });
    const olderSteer = await store.enqueueThreadInput({
      content: [
        {
          text: "One update for the older Run",
          type: "text",
        },
      ],
      idempotencyKey: "steered-downstream-older-input",
      policy: "steer",
      requestedBy: fixture.userId,
      source: {
        kind: "trigger",
        occurrenceId: occurrence.id,
      },
      threadId: fixture.threadId,
    });
    await database
      .updateTable("threadInputs")
      .set({
        deliveredAt: new Date(),
        runId: older.run.id,
        state: "delivered",
      })
      .where("messageId", "=", olderSteer.message.id)
      .executeTakeFirstOrThrow();
    const steered = await store.enqueueThreadInput({
      content: [
        {
          text: "Trigger update",
          type: "text",
        },
      ],
      idempotencyKey: "steered-downstream-input-0",
      policy: "steer",
      requestedBy: fixture.userId,
      source: {
        kind: "trigger",
        occurrenceId: occurrence.id,
      },
      threadId: newerThread.thread.id,
    });
    const occurrenceChainId = steered.input.causalChainId;
    expect(olderSteer.input.causalChainId).toBe(occurrenceChainId);
    const { approvalSort: _approvalSort, ...templateInput } = await database
      .updateTable("threadInputs")
      .set({
        deliveredAt: new Date(),
        runId: newer.run.id,
        state: "delivered",
      })
      .where("messageId", "=", steered.message.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    const templateMessage = await database
      .selectFrom("messages")
      .selectAll()
      .where("id", "=", steered.message.id)
      .executeTakeFirstOrThrow();
    // Exercise distinct-Run pagination with 105 receipts, without repeating
    // admission: both target Runs already received a real Trigger steer.
    const extra = Array.from(
      {
        length: 104,
      },
      (_, index) => ({
        messageId: createId("message"),
        sequence: (BigInt(templateMessage.sequence) + BigInt(index) + 1n).toString(),
      }),
    );
    await database.transaction().execute(async (transaction) => {
      await transaction
        .updateTable("threads")
        .set({
          nextMessageSequence: (BigInt(templateMessage.sequence) + 105n).toString(),
        })
        .where("id", "=", newerThread.thread.id)
        .execute();
      await transaction
        .insertInto("messages")
        .values(
          extra.map(({ messageId, sequence }) => ({
            ...templateMessage,
            content: jsonValue(templateMessage.content),
            id: messageId,
            sequence,
          })),
        )
        .execute();
      await transaction
        .insertInto("threadInputs")
        .values(
          extra.map(({ messageId, sequence }, index) => ({
            ...templateInput,
            idempotencyKey: `steered-downstream-input-${index + 1}`,
            messageId,
            queueRank: sequence,
            steerCommandId: null,
          })),
        )
        .execute();
    });
    const receipts = await database
      .selectFrom("threadInputs")
      .select(["causalChainId", "runId", "state"])
      .where("threadId", "=", newerThread.thread.id)
      .where("policy", "=", "steer")
      .execute();
    expect(receipts).toHaveLength(105);
    for (const receipt of receipts) {
      expect(receipt.causalChainId).toBe(occurrenceChainId);
      expect(receipt.runId).toBe(newer.run.id);
      expect(receipt.state).toBe("delivered");
    }
    expect(occurrenceChainId).not.toBe(newer.run.causalChainId);
    const value = await detail(created.trigger.id, fixture.userId);
    expect(value.downstreamRuns.map(({ run }) => run.id)).toEqual([newer.run.id, older.run.id]);
    expect(value.downstreamRunsTruncated).toBe(false);
  });
  it("caps more than 100 distinct downstream Runs and reports truncation", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store, database, detail } =
      storeFixture;
    const fixture = await createFixture("downstream-run-cap");
    const created = await createScheduleTrigger(fixture, "downstream-run-cap");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const runnerBootId = `boot-downstream-cap-${randomUUID()}`;
    const claimed = await store.claimCommand(occurrence.commandId, "downstream-cap-dispatcher");
    if (!claimed) throw new Error("Expected Trigger command claim");
    await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId,
      runnerId: fixture.runnerId,
    });
    const existing = await store.enqueueThreadInput({
      content: [
        {
          text: "Existing work 0",
          type: "text",
        },
      ],
      idempotencyKey: "downstream-cap-existing-0",
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "human",
      },
      threadId: fixture.threadId,
    });
    if (!existing.run) throw new Error("Expected a distinct existing Run");
    const runIds = [existing.run.id];
    const steered = await store.enqueueThreadInput({
      content: [
        {
          text: "Trigger update 0",
          type: "text",
        },
      ],
      idempotencyKey: "downstream-cap-steer-0",
      policy: "queue",
      requestedBy: fixture.userId,
      source: {
        kind: "trigger",
        occurrenceId: occurrence.id,
      },
      threadId: fixture.threadId,
    });
    await database
      .updateTable("threadInputs")
      .set({
        deliveredAt: new Date(),
        policy: "steer",
        runId: existing.run.id,
        state: "delivered",
      })
      .where("messageId", "=", steered.message.id)
      .execute();
    await database
      .updateTable("threadInputs")
      .set({
        deliveredAt: new Date(),
        runId: existing.run.id,
        state: "delivered",
      })
      .where("messageId", "=", existing.message.id)
      .execute();
    await database
      .updateTable("runs")
      .set({
        completedAt: new Date(),
        status: "completed",
      })
      .where("id", "=", existing.run.id)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("threads")
      .set({
        status: "idle",
      })
      .where("id", "=", fixture.threadId)
      .executeTakeFirstOrThrow();
    const templateRun = await database
      .selectFrom("runs")
      .selectAll()
      .where("id", "=", runIds[0]!)
      .executeTakeFirstOrThrow();
    const templateInputs = await database
      .selectFrom("threadInputs")
      .selectAll()
      .where("runId", "=", templateRun.id)
      .execute();
    const { approvalSort: _humanSort, ...humanInput } = templateInputs.find(
      (input) => input.policy === "queue",
    )!;
    const { approvalSort: _triggerSort, ...triggerInput } = templateInputs.find(
      (input) => input.policy === "steer",
    )!;
    const templateMessages = await database
      .selectFrom("messages")
      .selectAll()
      .where(
        "id",
        "in",
        templateInputs.map(({ messageId }) => messageId),
      )
      .execute();
    const humanMessage = templateMessages.find(({ id }) => id === humanInput.messageId)!;
    const triggerMessage = templateMessages.find(({ id }) => id === triggerInput.messageId)!;
    const templateChain = await database
      .selectFrom("causalChains")
      .selectAll()
      .where("id", "=", templateRun.causalChainId)
      .executeTakeFirstOrThrow();
    // This boundary is the detail query's distinct-Run cap, not 202 admissions.
    // Keep real admitted rows as templates and grow the relational fixture in bulk.
    const extra = Array.from(
      {
        length: 100,
      },
      (_, index) => ({
        createdAt: new Date(templateRun.createdAt.getTime() + index + 1),
        runOrdinal: templateRun.runOrdinal + index + 1,
        causalChainId: createId("causalChain"),
        runId: createId("run"),
        humanId: createId("message"),
        triggerId: createId("message"),
        humanSequence: (BigInt(triggerMessage.sequence) + BigInt(index * 2) + 1n).toString(),
        triggerSequence: (BigInt(triggerMessage.sequence) + BigInt(index * 2) + 2n).toString(),
      }),
    );
    await database.transaction().execute(async (transaction) => {
      await transaction
        .updateTable("threads")
        .set({
          nextMessageSequence: (BigInt(triggerMessage.sequence) + 201n).toString(),
        })
        .where("id", "=", fixture.threadId)
        .execute();
      await transaction
        .insertInto("causalChains")
        .values(
          extra.map((row) => ({
            ...templateChain,
            id: row.causalChainId,
            rootMessageId: row.humanId,
          })),
        )
        .execute();
      await transaction
        .insertInto("messages")
        .values(
          extra.flatMap((row) => [
            {
              ...humanMessage,
              content: jsonValue(humanMessage.content),
              id: row.humanId,
              sequence: row.humanSequence,
            },
            {
              ...triggerMessage,
              content: jsonValue(triggerMessage.content),
              id: row.triggerId,
              sequence: row.triggerSequence,
            },
          ]),
        )
        .execute();
      await transaction
        .insertInto("threadInputs")
        .values(
          extra.flatMap((row) => [
            {
              ...humanInput,
              messageId: row.humanId,
              runId: null,
              state: "pending" as const,
              deliveredAt: null,
              causalChainId: row.causalChainId,
              idempotencyKey: `downstream-cap-existing-${row.runId}`,
              queueRank: row.humanSequence,
            },
            {
              ...triggerInput,
              messageId: row.triggerId,
              runId: null,
              state: "pending" as const,
              deliveredAt: null,
              idempotencyKey: `downstream-cap-steer-${row.runId}`,
              queueRank: row.triggerSequence,
            },
          ]),
        )
        .execute();
      await transaction
        .insertInto("runs")
        .values(
          extra.map((row) => ({
            ...templateRun,
            createdAt: row.createdAt,
            runOrdinal: row.runOrdinal,
            id: row.runId,
            causalChainId: row.causalChainId,
            seedInputId: row.humanId,
            activationInputId: row.humanId,
            inputTokens: null,
            outputTokens: null,
            cachedInputTokens: null,
            cacheWriteTokens: null,
            reasoningTokens: null,
            costUsd: null,
          })),
        )
        .execute();
      await sql`update thread_inputs set run_id = fixture."runId", state = 'delivered', delivered_at = now()
        from jsonb_to_recordset(${jsonValue(extra)}) as fixture("runId" text, "humanId" text, "triggerId" text)
        where message_id in (fixture."humanId", fixture."triggerId")`.execute(transaction);
    });
    runIds.push(...extra.map(({ runId }) => runId));
    const value = await detail(created.trigger.id, fixture.userId);
    expect(value.downstreamRuns).toHaveLength(100);
    expect(new Set(value.downstreamRuns.map(({ run }) => run.id)).size).toBe(100);
    expect(value.downstreamRuns.map(({ run }) => run.id)).toEqual(
      extra.map(({ runId }) => runId).reverse(),
    );
    expect(value.downstreamRuns.every(({ occurrenceId }) => occurrenceId === occurrence.id)).toBe(
      true,
    );
    expect(value.downstreamRunsTruncated).toBe(true);
    expect(runIds).toHaveLength(101);
  });
  it("reconciles watch desired state without creating an Occurrence or command", async ({
    storeFixture,
  }) => {
    const { createFixture, database, createWatchTrigger, detail, triggers } = storeFixture;
    const fixture = await createFixture("watch-reconcile");
    const commandsBefore = await database
      .selectFrom("commands")
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .executeTakeFirstOrThrow();
    const created = await createWatchTrigger(fixture, "watch-reconcile");
    const initial = await detail(created.trigger.id, fixture.userId);
    expect(initial.occurrences).toEqual([]);
    expect(initial.activation).toMatchObject({
      desired: "active",
      executionGeneration: 0,
    });
    expect(
      await database
        .selectFrom("triggerOccurrences")
        .select(({ fn }) => fn.countAll<string>().as("count"))
        .where("triggerId", "=", created.trigger.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      count: "0",
    });
    expect(
      await database
        .selectFrom("commands")
        .select(({ fn }) => fn.countAll<string>().as("count"))
        .executeTakeFirstOrThrow(),
    ).toEqual(commandsBefore);
    const bootOne = `watch-boot-one-${randomUUID()}`;
    const first = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: bootOne,
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    expect(first.activations).toHaveLength(1);
    expect(first.activations[0]?.activation).toMatchObject({
      executionGeneration: 1,
      runnerConnectionGeneration: 1,
    });
    const renewed = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 120_000),
      runnerBootId: bootOne,
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    expect(renewed.activations[0]?.activation.executionGeneration).toBe(1);
    expect(renewed.reconcileGeneration).toBeGreaterThan(first.reconcileGeneration);
    const reconnected = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 120_000),
      runnerBootId: bootOne,
      runnerConnectionGeneration: 2,
      runnerId: fixture.runnerId,
    });
    expect(reconnected.activations[0]?.activation.runnerConnectionGeneration).toBe(2);
    await expect(
      triggers.applyWatchStatus({
        activationId: reconnected.activations[0]!.activation.id,
        executionGeneration: 1,
        healthySince: null,
        lastError: "stale connection",
        lastExitCode: 1,
        observed: "backoff",
        restartCount: 1,
        runnerBootId: bootOne,
        runnerConnectionGeneration: 1,
        runnerId: fixture.runnerId,
        stderrTail: "stale\n",
        stdoutTail: "",
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      triggers.applyWatchStatus({
        activationId: reconnected.activations[0]!.activation.id,
        executionGeneration: 1,
        runnerBootId: bootOne,
        runnerConnectionGeneration: 3,
        runnerId: fixture.runnerId,
        observed: "stopped",
        healthySince: null,
        lastError: null,
        lastExitCode: null,
        restartCount: 0,
        stderrTail: "",
        stdoutTail: "",
      }),
    ).resolves.toMatchObject({ activation: { desired: "active", observed: "stopped" } });
    const restarted = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 120_000),
      runnerBootId: `watch-boot-two-${randomUUID()}`,
      runnerConnectionGeneration: 3,
      runnerId: fixture.runnerId,
    });
    expect(restarted.activations[0]?.activation).toMatchObject({
      executionGeneration: 2,
      observed: "starting",
      restartCount: 0,
    });
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    await expect(
      triggers.assertActiveWatchBinding({
        activationId: restarted.activations[0]!.activation.id,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        environmentId: fixture.environmentId,
        executionGeneration: 2,
        revisionId: created.revision.id,
        triggerId: created.trigger.id,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
  });
  it("stops old watch activations for revision, pause, archive, and resume transitions", async ({
    storeFixture,
  }) => {
    const { createFixture, createWatchTrigger, detail, triggers, database } = storeFixture;
    const fixture = await createFixture("watch-transitions");
    expect(await triggers.watchOwnerForWake(fixture.environmentId)).toBeUndefined();
    const created = await createWatchTrigger(fixture, "watch-transitions");
    expect(await triggers.watchOwnerForWake(fixture.environmentId)).toBe(fixture.userId);
    const firstActivation = (await detail(created.trigger.id, fixture.userId)).activation!;
    const revised = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: created.revision.id,
      ownerId: fixture.userId,
      script: {
        interpreter: null,
        text: "setInterval(() => {}, 1000);",
      },
      triggerId: created.trigger.id,
    });
    const secondActivation = (await detail(created.trigger.id, fixture.userId)).activation!;
    expect(secondActivation.id).not.toBe(firstActivation.id);
    expect(secondActivation.revisionId).toBe(revised.revision.id);
    expect(
      await database
        .selectFrom("triggerWatchActivations")
        .select(["desired", "observed"])
        .where("id", "=", firstActivation.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      desired: "stopped",
      observed: "stopped",
    });
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    expect((await detail(created.trigger.id, fixture.userId)).activation?.desired).toBe("stopped");
    expect(await triggers.watchOwnerForWake(fixture.environmentId)).toBeUndefined();
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    const resumed = (await detail(created.trigger.id, fixture.userId)).activation!;
    expect(resumed.id).not.toBe(secondActivation.id);
    expect(await triggers.watchOwnerForWake(fixture.environmentId)).toBe(fixture.userId);
    expect(resumed.desired).toBe("active");
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "archived",
      triggerId: created.trigger.id,
    });
    expect((await detail(created.trigger.id, fixture.userId)).activation?.desired).toBe("stopped");
    expect(await triggers.watchOwnerForWake(fixture.environmentId)).toBeUndefined();
  });
  it("records an incompatible renewal without moving an already sent Watch's witness", async ({
    storeFixture,
  }) => {
    const { createFixture, createWatchTrigger, triggers, detail } = storeFixture;
    const fixture = await createFixture("watch-renewal-unavailable");
    const created = await createWatchTrigger(fixture, "watch-renewal-unavailable");
    const binding = {
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: `watch-boot-${randomUUID()}`,
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    };
    const snapshot = await triggers.reconcileWatchesForRunner(binding);
    const activation = snapshot.activations[0]!.activation;
    const renewal = await triggers.reconcileWatchesForRunner({
      ...binding,
      runnerConnectionGeneration: 2,
      unavailableReason: "The Runner cannot renew the Watch",
    });
    expect(renewal).toMatchObject({ activations: [], unavailable: true });
    expect((await detail(created.trigger.id, fixture.userId)).activation).toMatchObject({
      id: activation.id,
      executionGeneration: activation.executionGeneration,
      runnerId: binding.runnerId,
      runnerBootId: binding.runnerBootId,
      runnerConnectionGeneration: binding.runnerConnectionGeneration,
      healthySince: null,
      lastError: "The Runner cannot renew the Watch",
      leaseExpiresAt: null,
      observed: "backoff",
    });
  });
  it("resets a healthy watch failure window and keeps crash-looping watches active with backoff (Y10)", async ({
    storeFixture,
  }) => {
    const { createFixture, createWatchTrigger, triggers, detail, database } = storeFixture;
    const fixture = await createFixture("watch-crash-loop");
    const created = await createWatchTrigger(fixture, "watch-crash-loop");
    const bootId = `watch-boot-${randomUUID()}`;
    const snapshot = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: bootId,
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    const activation = snapshot.activations[0]!.activation;
    const report = (
      restartCount: number,
      healthySince: Date | null,
      observed: "backoff" | "running" | "stopped",
    ) =>
      triggers.applyWatchStatus({
        activationId: activation.id,
        executionGeneration: activation.executionGeneration,
        healthySince,
        lastError: observed === "backoff" ? "program exited" : null,
        lastExitCode: observed === "backoff" ? 1 : null,
        observed,
        restartCount,
        runnerBootId: bootId,
        runnerConnectionGeneration: 1,
        runnerId: fixture.runnerId,
        stderrTail: "failed\n",
        stdoutTail: "",
      });
    await report(2, null, "backoff");
    const healthy = await report(2, new Date(Date.now() - 11 * 60_000), "running");
    expect(healthy.activation.consecutiveFailures).toBe(0);
    expect((await report(3, null, "backoff")).activation.desired).toBe("active");
    expect((await report(4, null, "backoff")).activation.desired).toBe("active");
    expect((await report(5, null, "backoff")).activation.desired).toBe("active");
    expect((await detail(created.trigger.id, fixture.userId)).trigger).toMatchObject({
      pauseReason: null,
      status: "active",
    });
    const keptActive = await report(6, null, "backoff");
    expect(keptActive.activation).toMatchObject({
      consecutiveFailures: 4,
      desired: "active",
      observed: "backoff",
    });
    const row = await database
      .selectFrom("triggers")
      .select(["watchCrashNotifiedAt", "failingSince"])
      .where("id", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(row.watchCrashNotifiedAt).not.toBeNull();
    expect(row.failingSince).not.toBeNull();
  });
  it("enforces FIFO one-firing-at-a-time for webhooks, schedule overruns, 100-firing output pruning, and runner removal pause (T8/T10/Y6/Y11)", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, triggers, store, database, complete } =
      storeFixture;
    const fixture = await createFixture("commit5-fuses");

    // 1. Webhooks queue FIFO and only the head firing appears in listPendingCommands (Y11)
    const hook = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "fifo-hook",
      name: "FIFO hook",
      script: {
        interpreter: null,

        text: "console.log('ok')",
      },
      source: { kind: "webhook" },
      webhookRouteKey: "wh_fifo_hook_123456789012345678901234",
    });
    const wh1 = (
      await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        rawBody: Buffer.from("one", "utf8"),
        routeKey: hook.trigger.webhookRouteKey!,
      })
    ).occurrence;
    const wh2 = (
      await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        rawBody: Buffer.from("two", "utf8"),
        routeKey: hook.trigger.webhookRouteKey!,
      })
    ).occurrence;
    // AA2: One-firing-at-a-time and FIFO order are enforced at trigger claim, not listPendingCommands.
    expect(await store.claimCommand(wh2.commandId, "fifo-dispatcher")).toBeNull();
    expect(await store.claimCommand(wh1.commandId, "fifo-dispatcher")).not.toBeNull();
    const wh1Started = await triggers.startExecution({
      commandId: wh1.commandId,
      runnerBootId: "boot-fifo",
      runnerId: fixture.runnerId,
    });
    expect(await store.claimCommand(wh2.commandId, "fifo-dispatcher")).toBeNull();

    await triggers.completeExecution({
      executionGeneration: wh1Started.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: wh1.id,
        result: { ok: 1 },
        status: "succeeded",
        stderr: "",
        stdout: "one",
      },
      runnerBootId: "boot-fifo",
      runnerId: fixture.runnerId,
    });
    const wh2Claimed = await store.claimCommand(wh2.commandId, "fifo-dispatcher");
    expect(wh2Claimed).not.toBeNull();
    const wh2Started = await triggers.startExecution({
      commandId: wh2.commandId,
      runnerBootId: "boot-fifo",
      runnerId: fixture.runnerId,
    });
    await triggers.completeExecution({
      executionGeneration: wh2Started.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: wh2.id,
        result: { ok: 2 },
        status: "succeeded",
        stderr: "",
        stdout: "two",
      },
      runnerBootId: "boot-fifo",
      runnerId: fixture.runnerId,
    });

    // 2. Schedule overrun while running enqueues ONE waiting firing, collapses further ticks,
    // blocks the waiting firing until the running one ends, and emits one 'overran-schedule' notice (T10 / AA8)
    // once the running one has gone on for long: a run a few seconds late is no news.
    const sched = await createScheduleTrigger(fixture, "overrun-sched");
    const firstTick = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: sched.trigger.id,
    });
    await store.claimCommand(firstTick.commandId, "overrun-dispatcher");
    const firstStarted = await triggers.startExecution({
      commandId: firstTick.commandId,
      runnerBootId: "boot-overrun",
      runnerId: fixture.runnerId,
    });
    const pastFire = new Date(Date.now() - 60_000);
    await database
      .updateTable("triggers")
      .set({ nextFireAt: pastFire })
      .where("id", "=", sched.trigger.id)
      .execute();
    const overrun1 = await triggers.claimDueSchedules(new Date());
    const waiting = overrun1.occurrences.filter((o) => o.triggerId === sched.trigger.id);
    expect(waiting).toHaveLength(1);
    const waitingOccurrence = waiting[0]!;
    // Waiting firing cannot be claimed while firstTick is still running (AA2 / AA8).
    expect(await store.claimCommand(waitingOccurrence.commandId, "overrun-dispatcher")).toBeNull();
    const overrunNotices = () =>
      database
        .selectFrom("automationFailureNotices")
        .select(["reason"])
        .where("triggerId", "=", sched.trigger.id)
        .execute();
    expect(await overrunNotices()).toEqual([]);
    const dueAgain = async () => {
      await database
        .updateTable("triggers")
        .set({ nextFireAt: new Date(Date.now() - 30_000) })
        .where("id", "=", sched.trigger.id)
        .execute();
      const { occurrences } = await triggers.claimDueSchedules(new Date());
      // It collapses into the single waiting firing.
      expect(occurrences.filter((o) => o.triggerId === sched.trigger.id)).toEqual([]);
    };
    await dueAgain();
    expect(await overrunNotices()).toEqual([]);
    await database
      .updateTable("triggerOccurrences")
      .set({ startedAt: new Date(Date.now() - scheduleRanLateAfterMs - 1_000) })
      .where("id", "=", firstTick.id)
      .execute();
    await dueAgain();
    expect(await overrunNotices()).toEqual([{ reason: "overran-schedule" }]);
    await dueAgain();
    expect(await overrunNotices()).toHaveLength(1);
    await triggers.completeExecution({
      executionGeneration: firstStarted.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: firstTick.id,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
      runnerBootId: "boot-overrun",
      runnerId: fixture.runnerId,
    });
    // Once the running firing finishes, the single waiting firing can now be claimed and completed.
    await complete(fixture, waitingOccurrence, "succeeded", "overrun-waiting");

    // 3. 100-firing output pruning (T10): keep 100 most recent outputs, prune older without deleting rows
    const principal = await database
      .selectFrom("principals")
      .select("id")
      .where("userId", "=", fixture.userId)
      .executeTakeFirstOrThrow();
    const pruneBase = new Date(Date.now() - 200_000);
    for (let i = 0; i < 101; i += 1) {
      const cmdId = createId("command");
      const occId = createId("triggerOccurrence");
      const at = new Date(pruneBase.getTime() + i * 1_000);
      await database
        .insertInto("commands")
        .values({
          actorPrincipalId: principal.id,
          authoritySource: { kind: "user-session", userId: fixture.userId },
          createdAt: at,
          dispatcherId: null,
          environmentId: fixture.environmentId,
          id: cmdId,
          idempotencyKey: `prune-cmd-${i}-${randomUUID()}`,
          lastError: null,
          payload: { occurrenceId: occId, type: "trigger.execute" },
          requestedBy: fixture.userId,
          runId: null,
          status: "succeeded",
          threadId: fixture.threadId,
          type: "trigger.execute",
          updatedAt: at,
        })
        .execute();
      await database
        .insertInto("triggerOccurrences")
        .values({
          commandId: cmdId,
          completedAt: at,
          createdAt: at,
          environmentId: fixture.environmentId,
          error: null,
          event: {
            id: occId,
            payload: null,
            receivedAt: at.toISOString(),
            source: { kind: "manual" },
            trigger: {
              anchorThreadId: fixture.threadId,
              id: hook.trigger.id,
              revisionId: hook.revision.id,
            },
          },
          executionGeneration: 1,
          exitCode: 0,
          id: occId,
          result: { i },
          revisionId: hook.revision.id,
          runnerBootId: "boot-prune",
          runnerId: fixture.runnerId,
          sourceKey: `prune:${i}`,
          startedAt: at,
          status: "succeeded",
          stderr: `err-${i}`,
          stdout: `out-${i}`,
          triggerId: hook.trigger.id,
          updatedAt: at,
          webhookBody: Buffer.from(`body-${i}`, "utf8"),
        })
        .execute();
    }
    const trigger102 = (
      await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        rawBody: Buffer.from("latest-body", "utf8"),
        routeKey: hook.trigger.webhookRouteKey!,
      })
    ).occurrence;
    await complete(fixture, trigger102, "succeeded", "prune-102");
    const hookOccurrences = await database
      .selectFrom("triggerOccurrences")
      .select(["id", "stdout", "stderr", "result", "webhookBody", "outputPrunedAt"])
      .where("triggerId", "=", hook.trigger.id)
      .orderBy("createdAt", "desc")
      .orderBy("id", "desc")
      .execute();
    expect(hookOccurrences).toHaveLength(104); // 2 from step 1 + 101 seeded + 1 latest
    const pruned = hookOccurrences.filter((row) => row.outputPrunedAt !== null);
    const retained = hookOccurrences.filter((row) => row.outputPrunedAt === null);
    expect(retained).toHaveLength(100);
    expect(pruned).toHaveLength(4);
    for (const row of pruned) {
      expect(row.stdout).toBe("");
      expect(row.stderr).toBe("");
      expect(row.result).toBeNull();
      expect(row.webhookBody).toBeNull();
    }
    const retainedDetail = await triggers.getForOwner(hook.trigger.id, fixture.userId, 100);
    expect(retainedDetail?.occurrences).toHaveLength(100);
    for (const occ of retainedDetail!.occurrences) {
      expect(occ.outputPrunedAt).toBeNull();
    }
    await database
      .deleteFrom("triggerOccurrences")
      .where(
        "id",
        "in",
        retained.map(({ id }) => id),
      )
      .execute();
    const prunedDetail = await triggers.getForOwner(hook.trigger.id, fixture.userId, 100);
    expect(prunedDetail?.occurrences).toHaveLength(4);
    for (const occ of prunedDetail!.occurrences) {
      expect(occ.status).toBe("succeeded");
      expect(occ.stdout).toBe("");
      expect(occ.stderr).toBe("");
      expect(occ.result).toBeNull();
      expect(occ.outputPrunedAt).toEqual(expect.any(String));
    }

    // 4. Removing a computer pauses its automations and settles running firings to unknown (Y6)
    await database
      .updateTable("runners")
      .set({ kind: "local", ownerKind: "user", ownerUserId: fixture.userId })
      .where("id", "=", fixture.runnerId)
      .execute();
    const runningBeforeRemove = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: sched.trigger.id,
    });
    await store.claimCommand(runningBeforeRemove.commandId, "remove-dispatcher");
    await triggers.startExecution({
      commandId: runningBeforeRemove.commandId,
      runnerBootId: "boot-before-remove",
      runnerId: fixture.runnerId,
    });
    await store.markCommandFrameSent(runningBeforeRemove.commandId);
    await store.revokeRunner(fixture.runnerId, fixture.userId);
    const pausedByRemove = await database
      .selectFrom("triggers")
      .select(["status", "pauseReason", "pausedBy", "nextFireAt"])
      .where("id", "=", sched.trigger.id)
      .executeTakeFirstOrThrow();
    expect(pausedByRemove).toEqual({
      nextFireAt: null,
      pauseReason: "Paused because its computer was removed.",
      pausedBy: "system",
      status: "paused",
    });
    const settledRunning = await database
      .selectFrom("triggerOccurrences")
      .select(["status", "contactLostAt"])
      .where("id", "=", runningBeforeRemove.id)
      .executeTakeFirstOrThrow();
    expect(settledRunning.status).toBe("unknown");
    expect(settledRunning.contactLostAt).not.toBeNull();
  });
  it("admits live watch tool calls and deduplicates retries by idempotencyKey without an observation ledger (AA7)", async ({
    storeFixture,
  }) => {
    const { createFixture, createWatchTrigger, triggers, store, database } = storeFixture;
    const fixture = await createFixture("watch-admission");
    const first = await createWatchTrigger(fixture, "watch-admission-first");
    const second = await createWatchTrigger(fixture, "watch-admission-second");
    const snapshot = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: `watch-boot-${randomUUID()}`,
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    const activations = new Map(
      snapshot.activations.map(({ activation }) => [activation.triggerId, activation]),
    );
    const firstActivation = activations.get(first.trigger.id)!;
    const request = (activation: typeof firstActivation, requestId: string) => ({
      action: "thread.message" as const,
      activationId: activation.id,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      environmentId: fixture.environmentId,
      executionGeneration: activation.executionGeneration,
      requestFingerprint: "a".repeat(64),
      requestId,
      revisionId: activation.revisionId,
      triggerId: activation.triggerId,
    });
    const firstRequest = request(firstActivation, "request-1");
    const firstInput = await store.enqueueAdmittedThreadInput({
      admission: {
        kind: "watch",
        request: firstRequest,
      },
      input: {
        content: [
          {
            text: "One filesystem observation",
            type: "text",
          },
        ],
        idempotencyKey: `watch:${firstActivation.id}:op-1:message`,
        policy: "queue",
        requestedBy: fixture.userId,
        source: {
          activationId: firstActivation.id,
          kind: "watch",
          observationId: "op-1",
          revisionId: firstActivation.revisionId,
          triggerId: firstActivation.triggerId,
        },
        threadId: fixture.threadId,
      },
    });
    const duplicateInput = await store.enqueueAdmittedThreadInput({
      admission: {
        kind: "watch",
        request: {
          ...firstRequest,
          requestId: "request-2",
        },
      },
      input: {
        content: [
          {
            text: "One filesystem observation",
            type: "text",
          },
        ],
        idempotencyKey: `watch:${firstActivation.id}:op-1:message`,
        policy: "queue",
        requestedBy: fixture.userId,
        source: {
          activationId: firstActivation.id,
          kind: "watch",
          observationId: "op-1",
          revisionId: firstActivation.revisionId,
          triggerId: firstActivation.triggerId,
        },
        threadId: fixture.threadId,
      },
    });
    expect(duplicateInput.message.id).toBe(firstInput.message.id);
    expect(duplicateInput.input.causalChainId).toBe(firstInput.input.causalChainId);
    const secondActivation = activations.get(second.trigger.id)!;
    await expect(
      admitWatchControlRequest(database, request(secondActivation, "other-watch")),
    ).resolves.toEqual({
      wasDuplicate: false,
    });
  });

  it("serializes concurrent updateEncryptedSecrets under a row lock and returns identical not_found for missing vs out-of-reach (AA9)", async ({
    storeFixture,
  }) => {
    const { createFixture, triggers } = storeFixture;
    const fixture = await createFixture("secrets-atomic");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "secrets-atomic",
      name: "Secrets hook",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: "whk_secrets_atomic_12345678901234567890123",
    });

    const mergeJson = (current: Buffer | null, key: string, value: string) => {
      const parsed = current
        ? (JSON.parse(current.toString("utf8")) as Record<string, string>)
        : {};
      parsed[key] = value;
      const names = Object.keys(parsed).sort();
      return {
        changed: true,
        names,
        result: names,
        sealed: { envelope: Buffer.from(JSON.stringify(parsed), "utf8"), keyVersion: 1 },
      };
    };

    let releaseFirst!: () => void;
    let enteredFirstLock!: () => void;
    const firstLocked = new Promise<void>((resolve) => {
      enteredFirstLock = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = triggers.updateEncryptedSecrets({
      actorThreadId: null,
      ownerId: fixture.userId,
      transform: async (current) => {
        enteredFirstLock();
        await withTimeout(gate, 5_000, {
          timeoutError: () => new Error("First secret patch never released"),
        });
        return mergeJson(current, "FIRST", "one");
      },
      triggerId: created.trigger.id,
    });
    await withTimeout(firstLocked, 5_000, {
      timeoutError: () => new Error("First secret patch never acquired row lock"),
    });
    const p2 = triggers.updateEncryptedSecrets({
      actorThreadId: null,
      ownerId: fixture.userId,
      transform: async (current) => mergeJson(current, "SECOND", "two"),
      triggerId: created.trigger.id,
    });
    // Wait until p2 is blocked on the FOR NO KEY UPDATE lock behind p1 before releasing p1.
    await vi.waitFor(
      async () => {
        const waiting = await sql<{ pid: number }>`
          select pid from pg_locks where not granted
        `.execute(storeFixture.database);
        expect(waiting.rows.length).toBeGreaterThan(0);
      },
      { timeout: 5_000 },
    );
    releaseFirst();

    await Promise.all([p1, p2]);
    const finalEnvelope = await triggers.getEncryptedSecrets(fixture.userId, created.trigger.id);
    expect(JSON.parse(finalEnvelope!.toString("utf8"))).toEqual({
      FIRST: "one",
      SECOND: "two",
    });

    // Rule 5: missing automation and another owner's automation produce identical not_found errors.
    const foreignOwnerId = createId("user");
    const missingErr = await triggers
      .updateEncryptedSecrets({
        actorThreadId: null,
        ownerId: foreignOwnerId,
        transform: async (current) => mergeJson(current, "X", "1"),
        triggerId: createId("trigger"),
      })
      .catch((error: unknown) => error);
    const foreignErr = await triggers
      .updateEncryptedSecrets({
        actorThreadId: null,
        ownerId: foreignOwnerId,
        transform: async (current) => mergeJson(current, "X", "1"),
        triggerId: created.trigger.id,
      })
      .catch((error: unknown) => error);
    expect(missingErr).toMatchObject({ code: "not_found", message: "Trigger not found" });
    expect(foreignErr).toMatchObject({ code: "not_found", message: "Trigger not found" });
    expect((foreignErr as Error).message).toBe((missingErr as Error).message);
  });

  it("records true pausedBy for person, agent, connected agent, and authority-loss pauses (AA6)", async ({
    storeFixture,
  }) => {
    const { createFixture, database, triggers } = storeFixture;
    const fixture = await createFixture("paused-by-truth");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "paused-by-truth",
      name: "Paused by truth",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "*/5 * * * *", kind: "cron", timezone: "UTC" },
      },
    });
    const readPaused = () =>
      database
        .selectFrom("triggers")
        .select(["pausedBy", "pausedByConnectionId", "pausedByThreadId", "pausedAt"])
        .where("id", "=", created.trigger.id)
        .executeTakeFirstOrThrow();

    // 1. Person pause
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    expect(await readPaused()).toMatchObject({
      pausedAt: expect.any(Date),
      pausedBy: "person",
      pausedByConnectionId: null,
      pausedByThreadId: null,
    });

    // 2. Agent pause
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    await triggers.setStatus({
      actorThreadId: fixture.threadId,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    expect(await readPaused()).toMatchObject({
      pausedAt: expect.any(Date),
      pausedBy: "agent",
      pausedByConnectionId: null,
      pausedByThreadId: fixture.threadId,
    });

    // 3. Connected agent pause (never recorded as "person"!)
    const connectionId = `mcn_${randomUUID()}`;
    const now = new Date();
    await database
      .insertInto("agentConnections")
      .values({
        accessMode: "full-access",
        clientName: "External Agent",
        createdAt: now,
        credential: "oauth",
        expiresAt: new Date(now.getTime() + 60 * 60 * 1_000),
        grant: { scope: "everything" },
        grantRevision: 1,
        id: connectionId,
        label: "External Agent",
        lastUsedAt: null,
        resource: "https://opensteer.test/mcp",
        revokedAt: null,
        connectedAt: new Date(),
        userId: fixture.userId,
      })
      .execute();
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    await triggers.setStatus({
      actorConnectionId: connectionId,
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: created.trigger.id,
    });
    expect(await readPaused()).toMatchObject({
      pausedAt: expect.any(Date),
      pausedBy: "connection",
      pausedByConnectionId: connectionId,
      pausedByThreadId: null,
    });

    // 4. Authority-loss pause in claimDueSchedules sets pausedBy: "system" + pausedAt
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "active",
      triggerId: created.trigger.id,
    });
    await database
      .updateTable("runners")
      .set({ revokedAt: new Date() })
      .where("id", "=", fixture.runnerId)
      .execute();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 1_000) })
      .where("id", "=", created.trigger.id)
      .execute();
    await triggers.claimDueSchedules(new Date());
    expect(await readPaused()).toMatchObject({
      pausedAt: expect.any(Date),
      pausedBy: "system",
      pausedByConnectionId: null,
      pausedByThreadId: null,
    });
  });

  it("lets a person settle a contact-lost personal firing to unknown so later firings can proceed (AA12)", async ({
    storeFixture,
  }) => {
    const { createFixture, database, store, triggers } = storeFixture;
    const fixture = await createFixture("contact-lost-personal");
    const routeKey = "whk_contact_lost_personal_123456789012345678";
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "contact-lost-personal",
      name: "Contact-lost personal webhook",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: routeKey,
    });
    const first = (
      await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        routeKey,
      })
    ).occurrence;
    const second = (
      await triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        routeKey,
      })
    ).occurrence;
    await store.claimCommand(first.commandId, "lost-dispatcher");
    const { executionGeneration } = await triggers.startExecution({
      commandId: first.commandId,
      runnerBootId: "boot-lost-forever",
      runnerId: fixture.runnerId,
    });

    // Computer disconnects and never comes back: personal firing gets contactLostAt stamped.
    await store.markConnectionAttemptsContactLost({
      runnerBootId: "boot-lost-forever",
      runnerId: fixture.runnerId,
    });
    const lost = await database
      .selectFrom("triggerOccurrences")
      .select(["status", "contactLostAt"])
      .where("id", "=", first.id)
      .executeTakeFirstOrThrow();
    expect(lost.status).toBe("running");
    expect(lost.contactLostAt).not.toBeNull();
    // Second firing is blocked while first is still running.
    expect(await store.claimCommand(second.commandId, "lost-dispatcher")).toBeNull();

    // Ending the stuck contact-lost firing settles it to unknown and unblocks the second firing.
    const ended = await triggers.cancelPendingOccurrences(fixture.userId, {
      actorThreadId: null,
      occurrenceId: first.id,
      triggerId: created.trigger.id,
    });
    expect(ended.canceledOccurrenceIds).toEqual([first.id]);
    const settled = await database
      .selectFrom("triggerOccurrences")
      .select(["status", "completedAt"])
      .where("id", "=", first.id)
      .executeTakeFirstOrThrow();
    expect(settled.status).toBe("unknown");
    expect(settled.completedAt).not.toBeNull();
    expect(await store.claimCommand(second.commandId, "lost-dispatcher")).not.toBeNull();
    const returned = await triggers.attachRunnerFirings({
      dispatchingOccurrenceIds: [],
      runnerBootId: "boot-lost-forever",
      runnerId: fixture.runnerId,
      firings: [
        {
          occurrenceId: first.id,
          executionGeneration,
          environmentId: fixture.environmentId,
          terminal: false,
        },
      ],
    });
    expect(returned.results).toMatchObject([{ status: "revoked" }]);
  });

  it("returns identical 404 from enqueueWebhook when the anchor task loses authority (AA14.3)", async ({
    storeFixture,
  }) => {
    const { createFixture, database, triggers } = storeFixture;
    const fixture = await createFixture("webhook-lost-authority");
    const routeKey = "whk_lost_authority_123456789012345678901234";
    await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "webhook-lost-authority",
      name: "Lost authority webhook",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: routeKey,
    });
    // Revoke the anchor task's hosting runner so execution authority no longer holds.
    await database
      .updateTable("runners")
      .set({ revokedAt: new Date() })
      .where("id", "=", fixture.runnerId)
      .execute();

    await expect(
      triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        routeKey,
      }),
    ).rejects.toMatchObject({
      code: "not_found",
      message: "Webhook not found",
    });
  });

  it("enforces trigger_occurrences_sent_evidence_check in PostgreSQL after frame_sent_at is stamped (AB5)", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, database, store, triggers } = storeFixture;
    const fixture = await createFixture("ab5-check");
    const created = await createScheduleTrigger(fixture, "ab5-check");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await store.claimCommand(occurrence.commandId, "ab5-dispatcher");
    const started = await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "ab5-boot",
      runnerId: fixture.runnerId,
    });
    await store.markCommandFrameSent(occurrence.commandId);

    // Without runner_reported_at or proven_not_started_at, PostgreSQL refuses failed/succeeded/pending/canceled.
    await expect(
      database
        .updateTable("triggerOccurrences")
        .set({ status: "failed" })
        .where("id", "=", occurrence.id)
        .execute(),
    ).rejects.toThrow(/trigger_occurrences_sent_evidence_check/u);
    await expect(
      database
        .updateTable("triggerOccurrences")
        .set({ status: "succeeded" })
        .where("id", "=", occurrence.id)
        .execute(),
    ).rejects.toThrow(/trigger_occurrences_sent_evidence_check/u);
    await expect(
      database
        .updateTable("triggerOccurrences")
        .set({ status: "pending" })
        .where("id", "=", occurrence.id)
        .execute(),
    ).rejects.toThrow(/trigger_occurrences_sent_evidence_check/u);
    await expect(
      database
        .updateTable("triggerOccurrences")
        .set({ status: "canceled" })
        .where("id", "=", occurrence.id)
        .execute(),
    ).rejects.toThrow(/trigger_occurrences_sent_evidence_check/u);

    // failCommand without provenNotStarted is also refused by PostgreSQL once frame_sent_at is stamped.
    await expect(store.failCommand(occurrence.commandId, "Late failure")).rejects.toThrow(
      /trigger_occurrences_sent_evidence_check/u,
    );

    // Settling via completeExecution stamps runner_reported_at and passes the CHECK.
    const completed = await triggers.completeExecution({
      executionGeneration: started.executionGeneration,
      output: {
        completedAt: new Date().toISOString(),
        error: null,
        exitCode: 0,
        occurrenceId: occurrence.id,
        result: null,
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
      runnerBootId: "ab5-boot",
      runnerId: fixture.runnerId,
    });
    expect(completed?.status).toBe("succeeded");

    // Requeuing a sent firing WITH provenNotStarted: true stamps proven_not_started_at and passes.
    const second = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    await store.claimCommand(second.commandId, "ab5-dispatcher-2");
    await triggers.startExecution({
      commandId: second.commandId,
      runnerBootId: "ab5-boot",
      runnerId: fixture.runnerId,
    });
    await store.markCommandFrameSent(second.commandId);
    await store.retryCommand(second.commandId, new Error("rejected before start"), {
      provenNotStarted: true,
    });
    const requeued = await database
      .selectFrom("triggerOccurrences")
      .select(["provenNotStartedAt", "status"])
      .where("id", "=", second.id)
      .executeTakeFirstOrThrow();
    expect(requeued.status).toBe("pending");
    expect(requeued.provenNotStartedAt).not.toBeNull();
  });

  it("halts a watch instead of spawning a second copy when a new boot lacks earlier-boots-contained-v1 (AB8)", async ({
    storeFixture,
  }) => {
    const { createFixture, database, triggers } = storeFixture;
    const fixture = await createFixture("ab8-uncontained-watch");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: `ab8-watch-${randomUUID()}`,
      name: "Uncontained boot watch",
      script: { interpreter: null, text: "setInterval(() => {}, 1000);" },
      source: { kind: "watch" },
    });

    const firstBoot = await triggers.reconcileWatchesForRunner({
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: "boot-1",
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    expect(firstBoot.activations).toHaveLength(1);
    const activation = firstBoot.activations[0]!.activation;
    await triggers.applyWatchStatus({
      activationId: activation.id,
      executionGeneration: activation.executionGeneration,
      healthySince: new Date(),
      lastError: null,
      lastExitCode: null,
      observed: "running",
      restartCount: 0,
      runnerBootId: "boot-1",
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
      stderrTail: "",
      stdoutTail: "",
      verifiedContainment: true,
    });

    // Boot 2 connects without earlier-boots-contained-v1: must halt instead of spawning a duplicate.
    const secondBoot = await triggers.reconcileWatchesForRunner({
      earlierBootsContained: false,
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: "boot-2",
      runnerConnectionGeneration: 2,
      runnerId: fixture.runnerId,
    });
    expect(secondBoot.activations).toEqual([]);
    expect(secondBoot.halted).toBe(true);

    const row = await database
      .selectFrom("triggerWatchActivations")
      .select(["lastError", "observed"])
      .where("id", "=", activation.id)
      .executeTakeFirstOrThrow();
    expect(row.observed).toBe("halted");
    expect(row.lastError).toContain("earlier-boot process containment");

    const notice = await database
      .selectFrom("automationFailureNotices")
      .select(["reason", "detail"])
      .where("triggerId", "=", created.trigger.id)
      .executeTakeFirst();
    expect(notice?.reason).toBe("watch-halted");
    expect(await triggers.watchOwnerForWake(fixture.environmentId)).toBeUndefined();

    // Reconnecting again (even with earlierBootsContained: true) must NOT auto-restart a halted watch.
    const thirdBoot = await triggers.reconcileWatchesForRunner({
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: "boot-3",
      runnerConnectionGeneration: 3,
      runnerId: fixture.runnerId,
    });
    expect(thirdBoot.activations).toEqual([]);
  });

  it("marks a person's own active watch contact-lost on disconnect, exposes it on list/get, and clears it on reconnect (AB8)", async ({
    storeFixture,
  }) => {
    const { createFixture, store, triggers } = storeFixture;
    const fixture = await createFixture("ab8-personal-watch-contact-lost");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: `ab8-personal-watch-${randomUUID()}`,
      name: "Personal file watch",
      script: { interpreter: null, text: "setInterval(() => {}, 1000);" },
      source: { kind: "watch" },
    });

    const reconciled = await triggers.reconcileWatchesForRunner({
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: "personal-boot-1",
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    const activation = reconciled.activations[0]!.activation;
    await triggers.applyWatchStatus({
      activationId: activation.id,
      executionGeneration: activation.executionGeneration,
      healthySince: new Date(),
      lastError: null,
      lastExitCode: null,
      observed: "running",
      restartCount: 0,
      runnerBootId: "personal-boot-1",
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
      stderrTail: "",
      stdoutTail: "",
      verifiedContainment: true,
    });

    await store.markConnectionAttemptsContactLost({
      runnerBootId: "personal-boot-1",
      runnerId: fixture.runnerId,
    });

    const listed = await triggers.listForOwner({
      ownerId: fixture.userId,
    });
    const summary = listed.find((item) => item.id === created.trigger.id);
    expect(summary?.watch?.observed).toBe("running");
    expect(summary?.watch?.contactLostAt).toEqual(expect.any(String));

    const detail = await triggers.getForOwner(created.trigger.id, fixture.userId, 5);
    expect(detail?.activation?.contactLostAt).toEqual(expect.any(String));

    // Reconnecting on the same boot clears contactLostAt so it returns to healthy Watching.
    await triggers.reconcileWatchesForRunner({
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: "personal-boot-1",
      runnerConnectionGeneration: 2,
      runnerId: fixture.runnerId,
    });
    const afterReconnect = await triggers.getForOwner(created.trigger.id, fixture.userId, 5);
    expect(afterReconnect?.activation?.contactLostAt).toBeNull();
  });

  it("cleans automation names from outside at TriggerStore.create and update via outsideName", async ({
    storeFixture,
  }) => {
    const { createFixture, triggers } = storeFixture;
    const fixture = await createFixture("outside-name-automation");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: `outside-name-${randomUUID()}`,
      name: "Helper\u202E\nDisconnected\tWork\u200DOps",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: `whk_${randomUUID().replaceAll("-", "")}`,
    });
    expect(created.trigger.name).toBe("Helper Disconnected WorkOps");

    const updated = await triggers.update({
      actorThreadId: null,
      expectedRevisionId: created.trigger.currentRevisionId,
      name: "x".repeat(5_000),
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    expect(updated.trigger.name).toHaveLength(160);

    const blankFallback = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: `outside-name-blank-${randomUUID()}`,
      name: "\u202E\u200D\n\t",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: `whk_${randomUUID().replaceAll("-", "")}`,
    });
    expect(blankFallback.trigger.name).toBe("Automation");
  });

  it("does not hand off an automation while its anchor has an unconfirmed Stop", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, database, store, triggers } = storeFixture;
    const fixture = await createFixture("automation-held-stop");
    const created = await createScheduleTrigger(fixture, "automation-held-stop");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const input = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Fixture for the unconfirmed Run" }],
      idempotencyKey: "automation-held-stop-input",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { kind: "human" },
      threadId: fixture.threadId,
    });
    if (!input.run) throw new Error("Expected the fixture Run");

    // Claim BEFORE the hold arrives (forced order: hold arrives between claim and hand-off).
    expect(await store.claimCommand(occurrence.commandId, "held-stop-test")).toBeTruthy();
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true, unconfirmedStopRunId: input.run.id })
      .where("id", "=", fixture.threadId)
      .executeTakeFirstOrThrow();

    let failure: unknown;
    try {
      await triggers.startExecution({
        commandId: occurrence.commandId,
        runnerBootId: "held-stop-test",
        runnerId: fixture.runnerId,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/stop|hold/i);
    expect(triggerAnchorStopIsHeld(failure)).toBe(true);

    // Occurrence stays pending (not dropped, not failed) and the person sees the waiting sentence.
    const row = await database
      .selectFrom("triggerOccurrences")
      .select(["status", "executionGeneration"])
      .where("id", "=", occurrence.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: "pending", executionGeneration: 0 });
    const detail = await triggers.getForOwner(created.trigger.id, fixture.userId, 5);
    expect(detail?.trigger.waitingReason).toBe(
      "Waiting until Opensteer confirms its task stopped on that device.",
    );
    const listed = await triggers.listForOwner({
      ownerId: fixture.userId,
    });
    expect(listed.find((item) => item.id === created.trigger.id)?.waitingReason).toBe(
      "Waiting until Opensteer confirms its task stopped on that device.",
    );

    // Returning the held command leaves it pending and unlisted/unclaimable while the hold stands.
    await store.retryCommand(occurrence.commandId, failure, { provenNotStarted: true });
    expect(
      (await store.listPendingCommands()).some((command) => command.id === occurrence.commandId),
    ).toBe(false);
    expect(await store.claimCommand(occurrence.commandId, "held-stop-test")).toBeNull();
  });

  it("A2: lifts a held firing and Watch exactly once when Stop proof arrives, keeping FIFO order across two held firings", async ({
    storeFixture,
  }) => {
    const { createFixture, database, store, triggers } = storeFixture;
    const fixture = await createFixture("automation-held-lift");
    const routeKey = `whk_${randomUUID().replaceAll("-", "")}`;
    const webhook = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "a2-lift-webhook",
      name: "Held webhook",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: routeKey,
    });
    const watch = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "a2-lift-watch",
      name: "Held watch",
      script: { interpreter: null, text: "console.log('watch')" },
      source: { kind: "watch" },
    });
    const input = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Unproven stop run" }],
      idempotencyKey: "a2-lift-run-input",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { kind: "human" },
      threadId: fixture.threadId,
    });
    if (!input.run) throw new Error("Expected fixture Run");
    await database
      .updateTable("runs")
      .set({
        status: "failed",
        failure: jsonValue({
          code: "execution_termination_unproven",
          message: "Stopping could not be confirmed.",
          retryable: false,
          status: "failed",
        }),
      })
      .where("id", "=", input.run.id)
      .execute();
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true, unconfirmedStopRunId: input.run.id })
      .where("id", "=", fixture.threadId)
      .execute();

    // Two webhook firings arrive while anchor is held: neither is dropped nor failed.
    const first = (
      await triggers.enqueueWebhook({ headers: {}, method: "POST", payload: { n: 1 }, routeKey })
    ).occurrence;
    const second = (
      await triggers.enqueueWebhook({ headers: {}, method: "POST", payload: { n: 2 }, routeKey })
    ).occurrence;
    expect(await store.claimCommand(first.commandId, "a2-lift")).toBeNull();
    expect(await store.claimCommand(second.commandId, "a2-lift")).toBeNull();

    // Watch activation is omitted while held, yet desired stays "active" in the database.
    expect(await triggers.watchOwnerForWake(fixture.environmentId)).toBeUndefined();
    const heldWatches = await triggers.reconcileWatchesForRunner({
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: "rbt_a2_1",
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    expect(heldWatches.activations).toEqual([]);
    const watchRowWhileHeld = await database
      .selectFrom("triggerWatchActivations")
      .select("desired")
      .where("triggerId", "=", watch.trigger.id)
      .executeTakeFirstOrThrow();
    expect(watchRowWhileHeld.desired).toBe("active");

    // Proof arrives: confirmThreadUnconfirmedStop clears the hold and wakes commands, schedules & watches.
    const reactions: string[] = [];
    const unsubscribe = installPersonalMutationHooks(database, {
      wake() {},
      react: (reaction) => {
        reactions.push(reaction.type);
      },
      onFailure(error) {
        throw error;
      },
    });
    try {
      expect(await store.confirmThreadUnconfirmedStop(fixture.threadId, input.run.id)).toBe(true);
    } finally {
      unsubscribe();
    }
    expect(reactions).toContain("executionCommandsChanged");
    expect(reactions).toContain("triggerSchedulesChanged");
    expect(reactions).toContain("watchesChanged");

    // Waiting sentence clears.
    const detailAfter = await triggers.getForOwner(webhook.trigger.id, fixture.userId, 5);
    expect(detailAfter?.trigger.waitingReason).toBeNull();

    // Second firing is still blocked behind first (FIFO order kept).
    expect(
      await store.claimCommand(second.commandId, "a2-lift", { includeBlocked: true }),
    ).toMatchObject({ blocked: "firing-ahead", triggerId: webhook.trigger.id });
    expect(await store.claimCommand(first.commandId, "a2-lift")).toBeTruthy();
    const startedFirst = await triggers.startExecution({
      commandId: first.commandId,
      runnerBootId: "rbt_a2_1",
      runnerId: fixture.runnerId,
    });
    expect(startedFirst.executionGeneration).toBe(1);
    const completedAt = new Date().toISOString();
    await triggers.completeExecution({
      executionGeneration: 1,
      output: {
        completedAt,
        error: null,
        exitCode: 0,
        occurrenceId: first.id,
        result: { ok: 1 },
        status: "succeeded",
        stderr: "",
        stdout: "",
      },
      runnerBootId: "rbt_a2_1",
      runnerId: fixture.runnerId,
    });

    // After first finishes, second goes once; first cannot be claimed again.
    expect(await store.claimCommand(first.commandId, "a2-lift")).toBeNull();
    expect(await store.claimCommand(second.commandId, "a2-lift")).toBeTruthy();
    const startedSecond = await triggers.startExecution({
      commandId: second.commandId,
      runnerBootId: "rbt_a2_1",
      runnerId: fixture.runnerId,
    });
    expect(startedSecond.executionGeneration).toBe(1);

    // Watch is now admitted and activated.
    expect(await triggers.watchOwnerForWake(fixture.environmentId)).toBe(fixture.userId);
    const liftedWatches = await triggers.reconcileWatchesForRunner({
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: "rbt_a2_1",
      runnerConnectionGeneration: 2,
      runnerId: fixture.runnerId,
    });
    expect(liftedWatches.activations.map((item) => item.activation.triggerId)).toEqual([
      watch.trigger.id,
    ]);
  });

  it("A2: Disconnect of an automation's connection while its anchor is held ends the firing and never runs it", async ({
    storeFixture,
  }) => {
    const { createFixture, database, store, triggers } = storeFixture;
    const fixture = await createFixture("automation-held-disconnect");
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      accessMode: "full-access",
      clientName: "Connected Automation Agent",
      expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
      grant: { scope: "everything" },
      label: "Connected Automation Agent",
      resource: "https://opensteer.test/mcp",
      userId: fixture.userId,
    });
    await connections.connect(connection.id, { accessHash: "a2-disconnect-token" });
    await database
      .updateTable("threads")
      .set({ originConnectionId: connection.id })
      .where("id", "=", fixture.threadId)
      .execute();

    const created = await triggers.create({
      actorConnectionId: connection.id,
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "a2-disconnect-trigger",
      name: "Connected automation",
      script: { interpreter: null, text: "console.log('ok')" },
      source: { kind: "webhook" },
      webhookRouteKey: `whk_${randomUUID().replaceAll("-", "")}`,
    });
    const occurrence = await triggers.enqueueManual({
      actorConnectionId: connection.id,
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    const input = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Unproven stop run" }],
      idempotencyKey: "a2-disconnect-run",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { kind: "human" },
      threadId: fixture.threadId,
    });
    if (!input.run) throw new Error("Expected fixture Run");
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true, unconfirmedStopRunId: input.run.id })
      .where("id", "=", fixture.threadId)
      .execute();

    // While connected and held, firing is held (not listed, not claimable).
    expect(await store.claimCommand(occurrence.commandId, "a2-disconnect")).toBeNull();

    // Disconnect revokes the connection while the anchor is still held.
    await connections.revoke(fixture.userId, connection.id);
    // Ended connection MUST win over anchor hold: listed and claimed with terminalFailure, never held.
    expect(
      (await store.listPendingCommands()).some((command) => command.id === occurrence.commandId),
    ).toBe(true);
    const claimed = await store.claimCommand(occurrence.commandId, "a2-disconnect");
    expect(claimed?.terminalFailure).toMatch(/no longer active/i);
    // startExecution also refuses as forbidden (not held).
    let handoffError: unknown;
    try {
      await triggers.startExecution({
        commandId: occurrence.commandId,
        runnerBootId: "rbt_a2_disc",
        runnerId: fixture.runnerId,
      });
    } catch (error) {
      handoffError = error;
    }
    expect(triggerAnchorStopIsHeld(handoffError)).toBe(false);
    expect((handoffError as Error).message).toMatch(/no longer active/i);

    // Coordinator settles the terminal failure; lifting the anchor hold afterward NEVER runs it.
    await store.failCommand(occurrence.commandId, claimed!.terminalFailure!);
    await store.confirmThreadUnconfirmedStop(fixture.threadId, input.run.id);
    expect(await store.claimCommand(occurrence.commandId, "a2-disconnect")).toBeNull();
    const finalRow = await database
      .selectFrom("triggerOccurrences")
      .select(["status", "executionGeneration"])
      .where("id", "=", occurrence.id)
      .executeTakeFirstOrThrow();
    expect(finalRow).toEqual({ status: "failed", executionGeneration: 0 });
  });

  it("A2: allows an automation to run normally when its anchor was stopped by the person and is not held", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, database, store, triggers } = storeFixture;
    const fixture = await createFixture("automation-stopped-not-held");
    const created = await createScheduleTrigger(fixture, "automation-stopped-not-held");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    // Anchor stopped cleanly by the person: queue is paused, no unconfirmed Stop hold.
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true, unconfirmedStopRunId: null })
      .where("id", "=", fixture.threadId)
      .execute();
    expect(await store.claimCommand(occurrence.commandId, "stopped-clean")).toBeTruthy();
    const started = await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "rbt_clean",
      runnerId: fixture.runnerId,
    });
    expect(started.executionGeneration).toBe(1);
  });

  it("V1 (A2): a firing the Runner refused as Stop-held after its frame was sent stays fenced without provenNotStarted and returns to pending with provenNotStarted", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, database, store, triggers } = storeFixture;
    const fixture = await createFixture("review-r1-runner-held");
    const created = await createScheduleTrigger(fixture, "review-r1-runner-held");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    expect(await store.claimCommand(occurrence.commandId, "review-r1")).toBeTruthy();
    await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "review-r1-boot",
      runnerId: fixture.runnerId,
    });
    await store.markCommandFrameSent(occurrence.commandId);
    const heldError = Object.assign(new Error("Automation is held"), {
      disposition: "held",
      provenNotStarted: true,
    });
    // Without provenNotStarted: true, Z4 still refuses to retry after frame_sent_at.
    await expect(store.retryCommand(occurrence.commandId, heldError)).rejects.toThrow(
      "Cannot retry an automation firing after its dispatch frame was sent.",
    );
    // With provenNotStarted: true (passed by ExecutionCoordinator for both retry and held
    // when the Runner refused before starting), the firing returns to pending.
    await store.retryCommand(occurrence.commandId, heldError, { provenNotStarted: true });
    const row = await database
      .selectFrom("triggerOccurrences")
      .innerJoin("commands", "commands.id", "triggerOccurrences.commandId")
      .select(["triggerOccurrences.status as occurrenceStatus", "commands.status as commandStatus"])
      .where("triggerOccurrences.id", "=", occurrence.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      occurrenceStatus: "pending",
      commandStatus: "pending",
    });
  });

  it("W1: a held anchor skips due schedule ticks without advancing nextFireAt, fires once for the first missed tick after lift, and holds on afterDueRead race", async ({
    storeFixture,
  }) => {
    const { createFixture, database, store, triggers } = storeFixture;
    const fixture = await createFixture("w1-schedule-hold");
    const created = await triggers.create({
      actorThreadId: null,
      anchorThreadId: fixture.threadId,
      createdBy: fixture.userId,
      idempotencyKey: "w1-schedule-hold",
      name: "Schedule w1-schedule-hold",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "* * * * *", kind: "cron", timezone: "UTC" },
      },
    });
    const firstDue = new Date("2026-06-01T10:00:00.000Z");
    await database
      .updateTable("triggers")
      .set({ nextFireAt: firstDue })
      .where("id", "=", created.trigger.id)
      .execute();
    const input = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Unproven stop for schedule hold" }],
      idempotencyKey: "w1-schedule-run",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { kind: "human" },
      threadId: fixture.threadId,
    });
    if (!input.run) throw new Error("Expected fixture Run");
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true, unconfirmedStopRunId: input.run.id })
      .where("id", "=", fixture.threadId)
      .execute();

    // 5 due ticks pass while anchor is held: zero occurrences, nextScheduleAt null, nextFireAt unchanged.
    for (let minute = 0; minute < 5; minute++) {
      const now = new Date(firstDue.getTime() + minute * 60_000);
      const claimed = await triggers.claimDueSchedules(now);
      expect(claimed.occurrences).toEqual([]);
      expect(await triggers.nextScheduleAt()).toBeNull();
    }
    const stillHeld = await database
      .selectFrom("triggers")
      .select(["nextFireAt", "status"])
      .where("id", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(stillHeld.status).toBe("active");
    expect(stillHeld.nextFireAt?.toISOString()).toBe(firstDue.toISOString());

    // Lift the hold: nextScheduleAt returns firstDue, and one claim creates exactly one firing
    // for the first missed tick rather than five catch-up firings.
    await store.confirmThreadUnconfirmedStop(fixture.threadId, input.run.id);
    expect((await triggers.nextScheduleAt())?.toISOString()).toBe(firstDue.toISOString());
    const afterLiftNow = new Date(firstDue.getTime() + 5 * 60_000);
    const afterLift = await triggers.claimDueSchedules(afterLiftNow);
    expect(afterLift.occurrences).toHaveLength(1);
    expect(afterLift.occurrences[0]?.event.source).toEqual({
      kind: "schedule",
      scheduledFor: firstDue.toISOString(),
    });
    const advanced = await database
      .selectFrom("triggers")
      .select("nextFireAt")
      .where("id", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(advanced.nextFireAt!.getTime()).toBeGreaterThan(afterLiftNow.getTime());

    // Race: anchor becomes held in seam.afterDueRead -> claimDueSchedules holds without firing or pausing.
    const secondDue = advanced.nextFireAt!;
    await using other = ofNoCompany(createDatabase({ connectionString: storeFixture.databaseUrl }));
    const raceClaim = await triggers.claimDueSchedules(new Date(secondDue.getTime() + 1_000), 64, {
      afterDueRead: async () => {
        await other
          .updateTable("threads")
          .set({ unconfirmedStopRunId: input.run!.id })
          .where("id", "=", fixture.threadId)
          .execute();
      },
    });
    expect(raceClaim.occurrences).toEqual([]);
    const afterRace = await database
      .selectFrom("triggers")
      .select(["nextFireAt", "status"])
      .where("id", "=", created.trigger.id)
      .executeTakeFirstOrThrow();
    expect(afterRace.status).toBe("active");
    expect(afterRace.nextFireAt?.toISOString()).toBe(secondDue.toISOString());
  });

  it("W6: already-running automation firings and Watches keep their tool bindings when their anchor becomes Stop-held while new hand-offs are rejected", async ({
    storeFixture,
  }) => {
    const { createFixture, createScheduleTrigger, createWatchTrigger, database, store, triggers } =
      storeFixture;
    const fixture = await createFixture("w6-running-keeps-tools");
    const created = await createScheduleTrigger(fixture, "w6-running-keeps-tools");
    const occurrence = await triggers.enqueueManual({
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: created.trigger.id,
    });
    expect(await store.claimCommand(occurrence.commandId, "w6-running")).toBeTruthy();
    const started = await triggers.startExecution({
      commandId: occurrence.commandId,
      runnerBootId: "w6-boot",
      runnerId: fixture.runnerId,
    });
    const watch = await createWatchTrigger(fixture, "w6-watch");
    const snapshot = await triggers.reconcileWatchesForRunner({
      environmentId: fixture.environmentId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
      runnerBootId: "w6-boot",
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    const activation = snapshot.activations.find(
      (item) => item.activation.triggerId === watch.trigger.id,
    )?.activation;
    if (!activation) throw new Error("Expected desired watch activation");

    // Anchor becomes Stop-held while the firing and Watch are already running.
    const input = await store.enqueueThreadInput({
      content: [{ type: "text", text: "Unproven stop while firing runs" }],
      idempotencyKey: "w6-run",
      policy: "queue",
      requestedBy: fixture.userId,
      source: { kind: "human" },
      threadId: fixture.threadId,
    });
    if (!input.run) throw new Error("Expected fixture Run");
    await database
      .updateTable("threads")
      .set({ inputQueuePaused: true, unconfirmedStopRunId: input.run.id })
      .where("id", "=", fixture.threadId)
      .execute();

    // Tool-call binding checks (without rejectHeldAnchor) STILL SUCCEED for already-running programs.
    await expect(
      triggers.assertActiveExecutionBinding({
        environmentId: fixture.environmentId,
        executionGeneration: started.executionGeneration,
        occurrenceId: occurrence.id,
        requestedBy: fixture.userId,
        runnerBootId: "w6-boot",
        runnerId: fixture.runnerId,
        threadId: fixture.threadId,
      }),
    ).resolves.toBeUndefined();
    await expect(
      triggers.assertActiveWatchBinding({
        activationId: activation.id,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        environmentId: fixture.environmentId,
        executionGeneration: activation.executionGeneration,
        revisionId: activation.revisionId,
        triggerId: activation.triggerId,
      }),
    ).resolves.toBeUndefined();

    // New dispatch / reconcile hand-off checks (rejectHeldAnchor: true) STILL REJECT.
    await expect(
      triggers.assertActiveExecutionBinding({
        environmentId: fixture.environmentId,
        executionGeneration: started.executionGeneration,
        occurrenceId: occurrence.id,
        rejectHeldAnchor: true,
        requestedBy: fixture.userId,
        runnerBootId: "w6-boot",
        runnerId: fixture.runnerId,
        threadId: fixture.threadId,
      }),
    ).rejects.toSatisfy((error: unknown) => triggerAnchorStopIsHeld(error));
    await expect(
      triggers.assertActiveWatchBinding({
        activationId: activation.id,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        environmentId: fixture.environmentId,
        executionGeneration: activation.executionGeneration,
        rejectHeldAnchor: true,
        revisionId: activation.revisionId,
        triggerId: activation.triggerId,
      }),
    ).rejects.toThrow("Watch activation is no longer active");
  });

  const noProgram =
    "Acme wants you asked before every command, and an automation runs with nobody there to ask. So none runs here until that limit goes.";
  /** A Home whose company sets this access, and one automation of the person's for each way to run. */
  async function limitedHome(storeFixture: StoreFixture, suffix: string) {
    const { createFixture, database, store, triggers } = storeFixture;
    const fixture = await createFixture(suffix);
    const create = (name: string, source: Parameters<typeof triggers.create>[0]["source"]) =>
      triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: name,
        name,
        script: { interpreter: null, text: "console.log('ok')" },
        source,
        ...(source.kind === "webhook" ? { webhookRouteKey: `whk_${randomUUID()}` } : {}),
      });
    return {
      fixture,
      create,
      limit: (access: string | null) =>
        putCompanyInForce(database, { name: "Acme", ...(access ? { limits: { access } } : {}) }),
      /** What the automation's page and the list of them say. */
      said: async (id: Awaited<ReturnType<typeof create>>["trigger"]["id"]) => {
        const detail = await triggers.getForOwner(id, fixture.userId, 25);
        const listed = await triggers.listForOwner({
          ownerId: fixture.userId,
        });
        const row = listed.find((trigger) => trigger.id === id);
        expect(row?.waitingReason).toBe(detail!.trigger.waitingReason);
        expect(detail!.trigger.status).toBe("active");
        return detail!.trigger.waitingReason;
      },
      pending: async () =>
        (await store.listPendingCommands()).filter(({ type }) => type === "trigger.execute").length,
    };
  }

  it("runs none below Auto, says why, and runs them again when the limit goes", async ({
    storeFixture,
  }) => {
    const { database, store, triggers } = storeFixture;
    const { create, fixture, limit, pending, said } = await limitedHome(
      storeFixture,
      "programs-held",
    );
    const schedule = await create("Every minute", {
      kind: "schedule",
      schedule: { expression: "* * * * *", kind: "cron", timezone: "UTC" },
    });
    const webhook = await create("From outside", { kind: "webhook" });
    const due = new Date("2026-06-01T10:00:00.000Z");
    const nextFireAt = async () =>
      (
        await database
          .selectFrom("triggers")
          .select("nextFireAt")
          .where("id", "=", schedule.trigger.id)
          .executeTakeFirstOrThrow()
      ).nextFireAt?.toISOString();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: due })
      .where("id", "=", schedule.trigger.id)
      .execute();
    const manual = (key: string, { trigger } = webhook) =>
      triggers.enqueueManual({
        actorThreadId: null,
        idempotencyKey: key,
        ownerId: fixture.userId,
        payload: null,
        triggerId: trigger.id,
      });
    const send = () =>
      triggers.enqueueWebhook({
        headers: {},
        method: "POST",
        payload: null,
        routeKey: webhook.trigger.webhookRouteKey!,
      });
    // One that waited for its computer as the limit came.
    const occurrence = await manual("before the limit");
    expect(await pending()).toBe(1);

    for (const access of ["approval-required", "auto-accept-edits"]) {
      limit(access);
      for (const { trigger } of [schedule, webhook]) expect(await said(trigger.id)).toBe(noProgram);
      // No program reaches a computer, whatever starts it.
      expect(await pending()).toBe(0);
      expect(await triggers.nextScheduleAt()).toBeNull();
      expect(
        (await triggers.claimDueSchedules(new Date(due.getTime() + 60_000))).occurrences,
      ).toEqual([]);
      await expect(manual(`under ${access}`, schedule)).rejects.toMatchObject({
        message: noProgram,
      });
      // Whoever sends a webhook tries again later, and hears nothing of the company.
      await expect(send()).rejects.toMatchObject({
        code: "resource_exhausted",
        message: "This webhook takes nothing right now",
      });
      // One listed in the moment the limit came is not handed out either, and not lost.
      expect(await store.claimCommand(occurrence.commandId, access)).toBeNull();
      // A new one may be made, and says it at once.
      expect((await create(`Made under ${access}`, { kind: "webhook" })).trigger).toMatchObject({
        status: "active",
        waitingReason: noProgram,
      });
    }

    // Under Auto, and without a limit, everything is as it always was.
    for (const access of ["auto", null]) {
      limit(access);
      expect(await said(schedule.trigger.id)).toBeNull();
      expect(await said(webhook.trigger.id)).toBeNull();
    }
    expect(await nextFireAt()).toBe(due.toISOString());
    expect(await pending()).toBe(1);
    expect((await send()).occurrence.status).toBe("pending");
    const { occurrences } = await triggers.claimDueSchedules(new Date(due.getTime() + 60_000));
    expect(occurrences.map(({ triggerId }) => triggerId)).toEqual([schedule.trigger.id]);
    await store.claimCommand(occurrence.commandId, "after");
    expect(
      await triggers.startExecution({
        commandId: occurrence.commandId,
        runnerBootId: "boot",
        runnerId: fixture.runnerId,
      }),
    ).toBeTruthy();
  });

  it("stops a watch while it may not run, and starts it again after", async ({ storeFixture }) => {
    const { createWatchTrigger, detail, triggers } = storeFixture;
    const { fixture, limit, said } = await limitedHome(storeFixture, "programs-watch");
    const { trigger } = await createWatchTrigger(fixture, "programs-watch");
    const running = async () => {
      const { activations } = await triggers.reconcileWatchesForRunner({
        environmentId: fixture.environmentId,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        runnerBootId: "watch-boot",
        runnerConnectionGeneration: 1,
        runnerId: fixture.runnerId,
      });
      return activations.length;
    };
    expect(await running()).toBe(1);
    limit("auto-accept-edits");
    // Its computer ends what it is not told of; the person's choice stays.
    expect(await running()).toBe(0);
    expect(await said(trigger.id)).toBe(noProgram);
    expect((await detail(trigger.id, fixture.userId)).activation).toMatchObject({
      desired: "active",
    });
    limit(null);
    expect(await running()).toBe(1);
  });

  async function connectedPrograms(storeFixture: StoreFixture) {
    const { createFixture, database, triggers } = storeFixture;
    const fixture = await createFixture("connected-programs");
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: fixture.userId,
      label: "Outside agent",
      clientName: "Outside agent",
      accessMode: "full-access",
      resource: "http://127.0.0.1/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: everythingAgentGrant,
    });
    await connections.connect(connection.id, { accessHash: "outside-programs" });
    await database
      .updateTable("threads")
      .set({ originConnectionId: connection.id })
      .where("id", "=", fixture.threadId)
      .execute();
    const create = (
      name: string,
      source: Parameters<typeof triggers.create>[0]["source"],
      actorConnectionId: string | null = connection.id,
      ownTask = false,
    ) =>
      triggers.create({
        ...(actorConnectionId ? { actorConnectionId } : {}),
        ...(ownTask ? { ownTask: true } : {}),
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: name,
        name,
        script: { interpreter: null, text: "console.log('ok')" },
        source,
        ...(source.kind === "webhook" ? { webhookRouteKey: `whk_${randomUUID()}` } : {}),
      });
    const watches = async () => {
      const { activations } = await triggers.reconcileWatchesForRunner({
        environmentId: fixture.environmentId,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        runnerBootId: "company-boot",
        runnerConnectionGeneration: 1,
        runnerId: fixture.runnerId,
      });
      return activations.map(({ activation }) => activation);
    };

    const agent = {
      connectionId: AgentConnectionIdSchema.parse(connection.id),
      userId: fixture.userId,
    };
    return {
      fixture,
      create,
      watches,
      connections,
      agent,
      stop: () => stopAgent(database, agent),
      resume: () => resumeAgent(database, agent),
    };
  }

  function locksChildrenInOrder(node: string) {
    return (
      node.includes("agent_connections") &&
      node.includes("OrderByNode") &&
      node.includes("ForNoKeyUpdate")
    );
  }

  it("serializes Stop with both handoff and the first watch activation", async ({
    storeFixture,
  }) => {
    const { database, triggers, store } = storeFixture;
    const { fixture, agent, create, watches } = await connectedPrograms(storeFixture);
    await create("Watch", { kind: "watch" });
    const { trigger } = await create("Program", { kind: "webhook" });
    const { commandId } = await triggers.enqueueManual({
      triggerId: trigger.id,
      actorThreadId: null,
      ownerId: fixture.userId,
    });
    await store.claimCommand(commandId, "handoff");
    // Hold Stop after locking the family, before it changes what either reader sees.
    const barrier = pauseAfterLock(database, locksChildrenInOrder);
    const stopping = stopAgent(barrier.database, agent);
    try {
      await Promise.race([
        barrier.reached,
        stopping.then(() => {
          throw new Error("Stop did not lock the family first");
        }),
      ]);
      const handoff = triggers
        .startExecution({ commandId, runnerId: fixture.runnerId, runnerBootId: "boot" })
        .catch(triggerChatIsWaiting);
      const starting = watches();
      await expect
        .poll(
          async () =>
            (
              await sql`select pid from pg_stat_activity where datname=current_database()
        and wait_event_type='Lock' and query like '%client_sync_state%'`.execute(database)
            ).rows.length,
        )
        .toBe(2);
      barrier.release();
      await stopping;
      expect(await handoff).toBe(true);
      expect(await agentStops(database, fixture.userId, [agent.connectionId]).execute()).toEqual([
        { id: agent.connectionId, tasks: 0, automations: true },
      ]);
      expect(await starting).toEqual([]);
      expect(barrier.conflicts).toEqual([]);
    } finally {
      barrier.release();
      await stopping;
    }
  });

  it("does not describe an expired or disconnected agent as waiting for Resume", async ({
    storeFixture,
  }) => {
    const { database, triggers } = storeFixture;
    const { fixture, agent, create, stop, connections } = await connectedPrograms(storeFixture);
    const { trigger } = await create("Schedule", {
      kind: "schedule",
      schedule: { kind: "cron", expression: "* * * * *", timezone: "UTC" },
    });
    await stop();
    const ended = async () => {
      expect(
        (await triggers.getForOwner(trigger.id, fixture.userId, 1))?.trigger.waitingReason,
      ).toBeNull();
      expect(
        (await triggers.listForOwner({ ownerId: fixture.userId }))[0]?.waitingReason,
      ).toBeNull();
    };
    const expires = (expiresAt: Date) =>
      database
        .updateTable("agentConnections")
        .set({ expiresAt })
        .where("id", "=", agent.connectionId)
        .execute();
    await expires(new Date(Date.now() - 1000));
    await ended();
    await expires(new Date(Date.now() + 60000));
    await connections.revoke(fixture.userId, agent.connectionId);
    await ended();
    await storeFixture.store.driveConnectionCleanups({ stopper: { stop: async () => "ended" } });
    await connections.remove(fixture.userId, agent.connectionId);
    await ended();
  });

  it("resumes an agent with a missed schedule over the bound", async ({ storeFixture }) => {
    const { database, detail } = storeFixture;
    const { fixture, create, stop, resume } = await connectedPrograms(storeFixture);
    const { trigger } = await create("Morning", {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
    });
    await stop();
    const expression = "*,*,*,*,* 9 * * *";
    await database
      .updateTable("triggerRevisions")
      .set({ source: sql`jsonb_set(source, '{schedule,expression}', ${jsonValue(expression)})` })
      .where("triggerId", "=", trigger.id)
      .execute();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(Date.now() - 60_000) })
      .where("id", "=", trigger.id)
      .execute();
    await resume();
    expect((await detail(trigger.id, fixture.userId)).trigger).toMatchObject({
      status: "paused",
      nextFireAt: null,
      pauseReason: `Invalid cron expression: ${expression}`,
    });
  });

  it("holds schedules, queued work and watches across a restart, keeping personal and paused automations as they were", async ({
    storeFixture,
  }) => {
    const { database, triggers, store, createWatchTrigger } = storeFixture;
    const { fixture, create, watches, stop, resume } = await connectedPrograms(storeFixture);
    const { trigger: schedule } = await create("Every minute", {
      kind: "schedule",
      schedule: { kind: "cron", expression: "* * * * *", timezone: "UTC" },
    });
    const { trigger: webhook } = await create("From outside", { kind: "webhook" });
    const { trigger: paused } = await create("Already paused", { kind: "webhook" });
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: paused.id,
    });
    const { trigger: watch } = await create("Watch", { kind: "watch" });
    const [first] = await watches();
    expect(first?.triggerId).toBe(watch.id);
    const own = await create("Personal", { kind: "webhook" }, null, true);
    expect(
      await database
        .selectFrom("threads")
        .select("originConnectionId")
        .where("id", "=", own.trigger.anchorThreadId)
        .executeTakeFirst(),
    ).toEqual({ originConnectionId: null });
    const personal = await createWatchTrigger(fixture, "personal-watch");
    const manual = (triggerId: TriggerId) =>
      triggers.enqueueManual({ actorThreadId: null, ownerId: fixture.userId, triggerId });
    const before = await manual(webhook.id);
    const due = new Date(Date.now() - 2 * 86400000);
    await database
      .updateTable("triggers")
      .set({ nextFireAt: due })
      .where("id", "=", schedule.id)
      .execute();
    await stop();
    const restarted = new TriggerStore(database);
    const listed = async () => restarted.listForOwner({ ownerId: fixture.userId });
    const rows = await listed();
    expect(rows.find((row) => row.id === schedule.id)).toMatchObject({
      status: "active",
      waitingReason: "Rests while Outside agent is stopped",
      nextFireAt: due.toISOString(),
    });
    expect((await restarted.getForOwner(watch.id, fixture.userId, 10))?.trigger.waitingReason).toBe(
      "Rests while Outside agent is stopped",
    );
    expect(rows.find((row) => row.id === paused.id)).toMatchObject({
      status: "paused",
      waitingReason: null,
    });
    expect(await restarted.nextScheduleAt()).toBeNull();
    const later = new Date(+due + 9 * 60_000);
    expect((await restarted.claimDueSchedules(later)).occurrences).toEqual([]);
    expect((await store.listPendingCommands()).some((row) => row.id === before.commandId)).toBe(
      false,
    );
    expect(await store.claimCommand(before.commandId, "held")).toBeNull();
    await expect(manual(schedule.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      restarted.enqueueWebhook({ headers: {}, method: "POST", routeKey: webhook.webhookRouteKey! }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect((await watches()).map((row) => row.triggerId)).toEqual([personal.trigger.id]);
    const resuming = Date.now();
    await resume();
    expect((await listed()).find((row) => row.id === paused.id)?.status).toBe("paused");
    expect((await listed()).find((row) => row.id === schedule.id)?.waitingReason).toBeNull();
    expect(await restarted.claimDueSchedules(new Date(resuming))).toMatchObject({
      changed: false,
      occurrences: [],
    });
    const nextAt = await restarted.nextScheduleAt();
    expect(nextAt!.getTime()).toBeGreaterThan(resuming);
    expect(
      (await restarted.claimDueSchedules(nextAt!)).occurrences.map((row) => row.triggerId),
    ).toEqual([schedule.id]);
    expect(await store.claimCommand(before.commandId, "back")).not.toBeNull();
    const next = (await watches()).find((row) => row.triggerId === watch.id);
    expect(next).toBeDefined();
    expect(next?.id).not.toBe(first?.id);
  });

  it("holds the plugin's own program with its parent and leaves a personal one the agent edited alone", async ({
    storeFixture,
  }) => {
    const { database, triggers, createScheduleTrigger } = storeFixture;
    const { fixture, agent, connections, create, stop } = await connectedPrograms(storeFixture);
    const ownerId = fixture.userId;
    const bind = async (name: string) => {
      const { pluginId } = await publishTestPlugin(database, {
        ownerId,
        name,
        originConnectionId: agent.connectionId,
        publishKey: randomUUID(),
        pages: { sha256: "a".repeat(64), sizeBytes: 12 },
        pageSource: "pages",
      });
      await connections.bindPlugin({
        userId: ownerId,
        pluginId,
        subject: { kind: "connection", agentConnectionId: agent.connectionId },
        connection: { grant: everythingAgentGrant, accessMode: "full-access" },
        widening: "parent-delegation",
      });
      return database
        .selectFrom("agentConnections")
        .select("id")
        .where("pluginId", "=", pluginId)
        .where("parentConnectionId", "=", agent.connectionId)
        .executeTakeFirstOrThrow();
    };
    const child = await bind("Helper");
    const other = await bind("Second helper");
    await database
      .updateTable("threads")
      .set({ originConnectionId: null })
      .where("id", "=", fixture.threadId)
      .execute();
    const personal = await createScheduleTrigger(fixture, "personal");
    await triggers.update({
      actorThreadId: null,
      actorConnectionId: agent.connectionId,
      ownerId,
      triggerId: personal.trigger.id,
      expectedRevisionId: personal.revision.id,
      name: "Edited",
    });
    const { trigger } = await create(
      "Plugin program",
      { kind: "schedule", schedule: { kind: "cron", expression: "* * * * *", timezone: "UTC" } },
      child.id,
      true,
    );
    // A task the plugin started is on the parent's list as well as its own.
    await database
      .updateTable("threads")
      .set({ backgroundWork: sql`'{"items":[{"id":"work"}]}'::jsonb` })
      .where("id", "=", trigger.anchorThreadId)
      .execute();
    for (const connectionId of [agent.connectionId, child.id]) {
      expect(await agentTasks(database, ownerId, [connectionId]).execute()).toMatchObject([
        { id: trigger.anchorThreadId, connectionId },
      ]);
    }
    const manual = (triggerId: TriggerId) =>
      triggers.enqueueManual({ ownerId, actorThreadId: null, triggerId });
    await stop();
    expect((await triggers.getForOwner(trigger.id, ownerId, 1))?.trigger.waitingReason).toBe(
      "Rests while Outside agent is stopped",
    );
    await expect(manual(trigger.id)).rejects.toMatchObject({ code: "forbidden" });
    // A binding made during the Stop has no timestamp of its own.
    await database
      .updateTable("agentConnections")
      .set({ stoppedAt: null })
      .where("id", "=", child.id)
      .execute();
    await expect(manual(trigger.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(manual(personal.trigger.id)).resolves.toMatchObject({ status: "pending" });
    const target = { threadId: trigger.anchorThreadId, requestedBy: ownerId };
    const { store } = storeFixture;
    const sent = await store.enqueueThreadInput({
      ...target,
      source: { kind: "human" },
      content: [{ type: "text", text: "Continue" }],
      policy: "queue",
      idempotencyKey: "continue-plugin",
    });
    expect(sent.run).toBeNull();
    expect((await store.getThreadInputQueue(target)).items[0]?.input.waitingReason).toBe(
      "Resume Outside agent to go on.",
    );
    const beforeResume = Date.now();
    await database
      .updateTable("triggers")
      .set({ nextFireAt: new Date(beforeResume - 2 * 86400000) })
      .where("id", "=", trigger.id)
      .execute();
    const barrier = pauseAfterLock(database, locksChildrenInOrder);
    const resuming = resumeAgent(barrier.database, agent);
    try {
      await Promise.race([
        barrier.reached,
        resuming.then(() => {
          throw new Error("Resume did not lock the family first");
        }),
      ]);
    } finally {
      barrier.release();
      await resuming;
    }
    expect(
      await database
        .selectFrom("runs")
        .select("connectionId")
        .where("threadId", "=", target.threadId)
        .execute(),
    ).toEqual([{ connectionId: child.id }]);
    expect(
      (
        await database
          .selectFrom("agentConnections")
          .select("stoppedAt")
          .where("id", "=", other.id)
          .executeTakeFirstOrThrow()
      ).stoppedAt,
    ).toBeNull();
    const next = (await triggers.getForOwner(trigger.id, ownerId, 1))?.trigger.nextFireAt;
    expect(Date.parse(next!)).toBeGreaterThan(beforeResume);
    await expect(manual(trigger.id)).resolves.toMatchObject({ status: "pending" });
  });

  it("interrupts work already sent, and retries an unsent handoff with a fresh generation even after a quick Resume", async ({
    storeFixture,
  }) => {
    const { database, triggers, store } = storeFixture;
    const { fixture, create, stop, resume } = await connectedPrograms(storeFixture);
    const begin = async (name: string) => {
      const { trigger } = await create(name, { kind: "webhook" });
      const occurrence = await triggers.enqueueManual({
        actorThreadId: null,
        ownerId: fixture.userId,
        triggerId: trigger.id,
      });
      const dispatch = {
        commandId: occurrence.commandId,
        runnerBootId: "test-boot",
        runnerId: fixture.runnerId,
      };
      expect(await store.claimCommand(dispatch.commandId, "first")).not.toBeNull();
      const { executionGeneration } = await triggers.startExecution(dispatch);
      const binding = {
        environmentId: fixture.environmentId,
        executionGeneration,
        occurrenceId: occurrence.id,
        requestedBy: fixture.userId,
        runnerBootId: dispatch.runnerBootId,
        runnerId: fixture.runnerId,
        threadId: fixture.threadId,
      };
      return { dispatch, binding };
    };
    const sent = await begin("Sent");
    await store.markCommandFrameSent(sent.dispatch.commandId);
    const unsent = await begin("Handing off");
    await stop();
    await resume();
    expect((await triggers.listPausedRunningFirings()).map((row) => row.occurrenceId)).toContain(
      sent.binding.occurrenceId,
    );
    await expect(triggers.assertActiveExecutionBinding(sent.binding)).rejects.toMatchObject({
      code: "forbidden",
    });
    const restarted = new TriggerStore(database);
    await restarted.completeExecution({
      ...sent.dispatch,
      executionGeneration: sent.binding.executionGeneration,
      output: {
        occurrenceId: sent.binding.occurrenceId,
        completedAt: new Date().toISOString(),
        error: "Lost contact",
        exitCode: null,
        result: null,
        status: "unknown",
        stderr: "",
        stdout: "",
      },
    });
    expect(
      (
        await restarted.attachRunnerFirings({
          ...sent.dispatch,
          dispatchingOccurrenceIds: [unsent.binding.occurrenceId],
          firings: [{ ...sent.binding, terminal: false }],
        })
      ).results,
    ).toMatchObject([{ status: "revoked" }]);
    expect(
      await triggers
        .assertActiveExecutionBinding({ ...unsent.binding, rejectHeldAnchor: true })
        .catch(triggerChatIsWaiting),
    ).toBe(true);
    expect(
      await store.markCommandFrameSent(unsent.dispatch.commandId).catch(triggerChatIsWaiting),
    ).toBe(true);
    await triggers.recordOccurrenceNotAdmitted(
      unsent.binding.occurrenceId,
      unsent.binding.executionGeneration,
    );
    await store.retryCommand(unsent.dispatch.commandId, new Error("Not sent"), {
      provenNotStarted: true,
    });
    expect(await store.claimCommand(unsent.dispatch.commandId, "again")).not.toBeNull();
    const next = await triggers.startExecution(unsent.dispatch);
    expect(next.executionGeneration).toBe(unsent.binding.executionGeneration + 1);
    await store.markCommandFrameSent(unsent.dispatch.commandId);
    await triggers.assertActiveExecutionBinding({
      ...unsent.binding,
      executionGeneration: next.executionGeneration,
    });
  });

  it("ends another agent's program and watch as the company allows none, and starts the watch again after", async ({
    storeFixture,
  }) => {
    const { database, store, triggers } = storeFixture;
    const { fixture, connections, agent, create, watches } = await connectedPrograms(storeFixture);
    const watch = await create("A watch", { kind: "watch" });
    const program = await create("A program", { kind: "webhook" });
    const [running] = await watches();
    expect(running?.triggerId).toBe(watch.trigger.id);
    const firing = await triggers.enqueueManual({
      actorConnectionId: agent.connectionId,
      actorThreadId: null,
      ownerId: fixture.userId,
      triggerId: program.trigger.id,
    });
    await store.claimCommand(firing.commandId, "company-agent-programs");
    await triggers.startExecution({
      commandId: firing.commandId,
      runnerBootId: "company-boot",
      runnerId: fixture.runnerId,
    });

    const stopped: string[] = [];
    const cleanUp = () =>
      store.driveConnectionCleanups({
        stopper: {
          stop: async (attempt) => {
            stopped.push(`${attempt.kind} ${attempt.id}`);
            return "ended";
          },
        },
      });
    putCompanyInForce(database, { name: "Acme", limits: { companyOnly: ["agents"] } });
    await connections.endAllWork();
    expect((await cleanUp()).failures).toEqual([]);
    expect(stopped.toSorted()).toEqual([`occurrence ${firing.id}`, `watch ${running!.id}`]);
    expect(await watches()).toEqual([]);
    // The agent's automations are as they were, and its connection stands.
    expect((await connections.list(fixture.userId)).map(({ id }) => id)).toEqual([
      agent.connectionId,
    ]);

    // Whichever comes first with the limit gone, the cleanup or the watch, it runs again.
    putCompanyInForce(database, null);
    await cleanUp();
    const [again] = await watches();
    expect(again).toMatchObject({ desired: "active", triggerId: watch.trigger.id });
    expect(again?.id).not.toBe(running!.id);
    stopped.length = 0;
    await cleanUp();
    expect(stopped).toEqual([]);
    expect((await watches()).map(({ id }) => id)).toEqual([again!.id]);
  });

  it("settles prior-boot watches while agents are stopped, confirms pause, and resumes active watches afterwards", async ({
    storeFixture,
  }) => {
    const { createFixture, database, triggers } = storeFixture;
    const fixture = await createFixture("watch-agents-stopped");
    const createWatch = (name: string) =>
      triggers.create({
        actorThreadId: null,
        anchorThreadId: fixture.threadId,
        createdBy: fixture.userId,
        idempotencyKey: name,
        name,
        script: { interpreter: null, text: "console.log('ok')" },
        source: { kind: "watch" },
      });
    const stayedActive = await createWatch("Active watch");
    const paused = await createWatch("Paused watch");
    const leaseExpiresAt = new Date(Date.now() + 60_000);

    const first = await triggers.reconcileWatchesForRunner({
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt,
      runnerBootId: "boot-before-stop",
      runnerConnectionGeneration: 1,
      runnerId: fixture.runnerId,
    });
    expect(first.activations.map(({ activation }) => activation.triggerId).sort()).toEqual(
      [stayedActive.trigger.id, paused.trigger.id].sort(),
    );

    // Pausing before the stopped boot registers leaves an unconfirmed prior-boot watch.
    await triggers.setStatus({
      actorThreadId: null,
      ownerId: fixture.userId,
      status: "paused",
      triggerId: paused.trigger.id,
    });

    const whileStopped = await triggers.reconcileWatchesForRunner({
      agentsStopped: true,
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt,
      runnerBootId: "boot-while-stopped",
      runnerConnectionGeneration: 2,
      runnerId: fixture.runnerId,
    });
    expect(whileStopped.activations).toEqual([]);
    expect(whileStopped.stopped).toBe(true);

    const readRow = (triggerId: typeof stayedActive.trigger.id) =>
      database
        .selectFrom("triggerWatchActivations")
        .select([
          "desired",
          "observed",
          "terminalEvidenceAt",
          "leaseExpiresAt",
          "executionGeneration",
        ])
        .where("triggerId", "=", triggerId)
        .executeTakeFirstOrThrow();

    const activeRowWhileStopped = await readRow(stayedActive.trigger.id);
    expect(activeRowWhileStopped.desired).toBe("active");
    expect(activeRowWhileStopped.observed).toBe("stopped");
    expect(activeRowWhileStopped.terminalEvidenceAt).not.toBeNull();
    expect(activeRowWhileStopped.leaseExpiresAt).toBeNull();

    const pausedRowWhileStopped = await readRow(paused.trigger.id);
    expect(pausedRowWhileStopped.desired).toBe("stopped");
    expect(pausedRowWhileStopped.observed).toBe("stopped");
    expect(pausedRowWhileStopped.terminalEvidenceAt).not.toBeNull();

    // Resuming restarts only the watch that stayed active, with a fresh generation.
    const resumed = await triggers.reconcileWatchesForRunner({
      earlierBootsContained: true,
      environmentId: fixture.environmentId,
      leaseExpiresAt,
      runnerBootId: "boot-after-resume",
      runnerConnectionGeneration: 3,
      runnerId: fixture.runnerId,
    });
    expect(resumed.activations.map(({ activation }) => activation.triggerId)).toEqual([
      stayedActive.trigger.id,
    ]);
    const resumedRow = await readRow(stayedActive.trigger.id);
    expect(resumedRow.observed).toBe("starting");
    expect(resumedRow.terminalEvidenceAt).toBeNull();
    expect(Number(resumedRow.executionGeneration)).toBe(
      Number(activeRowWhileStopped.executionGeneration) + 1,
    );
  });

  /**
   * Marks a Run running without dispatching it, with the grant a dispatched
   * Run holds: only a Run whose authority stands takes a steer.
   */
});
