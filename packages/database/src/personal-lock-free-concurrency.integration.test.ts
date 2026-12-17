import { createId, HarnessIdSchema, type RunId, type ThreadId } from "@opensteer/core";
import { expect, it } from "vitest";
import { AgentToolActivityStore, interruptOpenHostTools } from "./agent-tool-activity-store.js";
import { ComputerOperationStore } from "./computer-operation-store.js";
import { createDatabase } from "./connection.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { OpensteerStore } from "./store.js";
import {
  pendingEvent,
  testContinuationIdentity,
  testModelSelection,
  testReadyHarnessCatalog,
} from "./store.integration.test-support.js";
import { cloneTestDatabase, ownTestDatabaseProducer } from "./test-database.test-support.js";

it("keeps exact end state when freed transactions race sendMessage, claim, interrupt, finish, and runner reconnect (>1,200 concurrent ops)", async () => {
  const clone = await cloneTestDatabase("host");
  try {
    const { database, store } = await ownTestDatabaseProducer(clone.url, async () => {
      const database = createDatabase({ connectionString: clone.url, maxConnections: 12 });
      const store = new OpensteerStore(database, {});
      return { database, store, close: () => database.destroy() };
    });
    const personal = await seedPersonalFixture(database, "/tmp/l1b-stress");
    const envRow = await database
      .selectFrom("executionEnvironments")
      .select(["id", "runnerId"])
      .where("runnerId", "=", (eb) =>
        eb.selectFrom("personalSettings").select("agentHomeComputerId"),
      )
      .executeTakeFirstOrThrow();
    const environmentId = envRow.id;
    const runnerId = envRow.runnerId!;
    const harnessInstance = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Stress Harness",
      stateKind: "isolated",
    });
    await store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harnessInstance.id)],
      expectedRevisions: new Map([[harnessInstance.id, harnessInstance.runtimeRevision]]),
    });

    const threadCount = 8;
    const roundsPerThread = 10; // 8 * 10 = 80 full lifecycles (~1,280+ concurrent operations)
    const threads: ThreadId[] = [];
    for (let i = 0; i < threadCount; i += 1) {
      const { thread } = await store.createThread({
        createdBy: personal.userId,
        environmentId,
        harnessInstanceId: harnessInstance.id,
        modelSelection: testModelSelection,
        idempotencyKey: `stress-thread-${i}`,
        title: `Stress Task ${i}`,
      });
      threads.push(thread.id);
    }

    const toolActivity = new AgentToolActivityStore(database);
    const computerOps = new ComputerOperationStore(database);

    let totalOps = 0;
    let renewCount = 0;
    let bindCount = 0;
    let succeedCount = 0;
    let usageCommitted = 0;
    let interruptRounds = 0;
    let reconnectRounds = 0;
    const expectedUsageByRun = new Map<RunId, { input: number; output: number }>();
    const expectedRefByThread = new Map<ThreadId, string>();
    const allRunIds: RunId[] = [];

    const isExpectedRaceError = (error: unknown): boolean => {
      if (!(error instanceof Error)) return false;
      const code = (error as { code?: unknown }).code;
      return code === "conflict" || code === "forbidden" || code === "not_found";
    };

    const runThreadWorker = async (workerIndex: number) => {
      const threadId = threads[workerIndex]!;
      const sessionRef = `stress-native-session-${workerIndex}`;
      let bootId = `boot-${workerIndex}-0`;

      for (let round = 0; round < roundsPerThread; round += 1) {
        const shouldInterrupt = round % 5 === 2;
        const shouldReconnect = round % 4 === 3;
        if (shouldReconnect) {
          bootId = `boot-${workerIndex}-${round + 1}`;
          reconnectRounds += 1;
        }

        // 1. sendMessage (fenced on client_sync_state)
        const queued = await store.enqueueThreadInput({
          requestedBy: personal.userId,
          threadId,
          content: [{ type: "text", text: `worker ${workerIndex} round ${round}` }],
          source: { kind: "human" },
          policy: "queue",
          idempotencyKey: `stress-msg-${workerIndex}-${round}`,
        });
        totalOps += 1;
        expect(queued.run).toBeTruthy();
        expect(queued.command).toBeTruthy();
        const runId = queued.run!.id;
        const commandId = queued.command!.id;
        allRunIds.push(runId);

        // 2. claimCommand (fenced) raced with a harmless renewActiveExecutionBindings (freed)
        const [claimed] = await Promise.all([
          store.claimCommand(commandId, `stress-dispatcher-${workerIndex}`),
          store
            .renewActiveExecutionBindings({
              activeRunIds: [runId],
              leaseExpiresAt: new Date(Date.now() + 60_000),
              runnerBootId: bootId,
              runnerId,
            })
            .then(() => {
              totalOps += 1;
            }),
        ]);
        totalOps += 1;
        expect(claimed).toBeTruthy();

        // 3. acquireExecutionBinding (fenced) + reconnect lease restart when reconnecting
        if (shouldReconnect) {
          await store.restartExecutionLeases(new Date(Date.now() + 60_000));
          totalOps += 1;
        }
        const binding = await store.acquireExecutionBinding({
          bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
          continuationIdentity: testContinuationIdentity,
          harnessInstanceId: harnessInstance.id,
          leaseTokenHash: createId("command"),
          runnerBootId: bootId,
          runnerId,
          runId,
          threadId,
        });
        totalOps += 1;

        // 4. Race FREED bindProviderSession + FREED renewActiveExecutionBindings + FREED succeedCommand
        //    against FENCED run.started!
        const bindRefPromise = store
          .bindProviderSession({
            bindingGeneration: binding.bindingGeneration,
            engineStart: round === 0 ? "cold" : "warm",
            harnessInstanceId: harnessInstance.id,
            providerSessionId: binding.providerSessionId,
            providerSessionReference: sessionRef,
            runId,
            runnerBootId: bootId,
            runnerId,
            threadId,
          })
          .then(() => {
            bindCount += 1;
            expectedRefByThread.set(threadId, sessionRef);
          });
        const renewPromise = store
          .renewActiveExecutionBindings({
            activeRunIds: [runId],
            leaseExpiresAt: new Date(Date.now() + 90_000),
            runnerBootId: bootId,
            runnerId,
          })
          .then((renewed) => {
            renewCount += renewed.length;
          });
        const succeedPromise = store.succeedCommand(commandId).then(() => {
          succeedCount += 1;
        });
        const startedPromise = store.commitRunnerEvent({
          environmentId,
          runnerId,
          runnerBootId: bootId,
          event: pendingEvent({
            type: "run.started",
            environmentId,
            bindingGeneration: binding.bindingGeneration,
            ordinal: 0,
            runId,
            threadId,
            data: { status: "running" },
          }),
        });
        await Promise.all([bindRefPromise, renewPromise, succeedPromise, startedPromise]);
        totalOps += 4;

        // 5. Commit assistant.message (ordinal 1, fenced), then race FREED run.usage (ordinal 2),
        //    FREED duplicate run.usage (ordinal 2), FREED renew, FREED bindProviderSession,
        //    and optionally FENCED run.interrupt!
        await store.commitRunnerEvent({
          environmentId,
          runnerId,
          runnerBootId: bootId,
          event: pendingEvent({
            type: "assistant.message",
            environmentId,
            bindingGeneration: binding.bindingGeneration,
            ordinal: 1,
            runId,
            threadId,
            data: {
              messageId: createId("message"),
              content: [{ type: "text", text: `reply ${workerIndex}-${round}` }],
            },
          }),
        });
        totalOps += 1;

        const inputTokens = 100 + workerIndex * 10 + round;
        const outputTokens = 50 + round;
        const usageEvent = pendingEvent({
          type: "run.usage",
          environmentId,
          bindingGeneration: binding.bindingGeneration,
          ordinal: 2,
          runId,
          threadId,
          data: {
            inputTokens,
            outputTokens,
            cachedInputTokens: 20,
            reasoningTokens: 5,
            costUsd: 0.01,
          },
        });

        const raceTasks: Promise<unknown>[] = [
          store
            .commitRunnerEvent({
              environmentId,
              runnerId,
              runnerBootId: bootId,
              event: usageEvent,
            })
            .then(() => {
              usageCommitted += 1;
              expectedUsageByRun.set(runId, { input: inputTokens, output: outputTokens });
            }),
          // Concurrent exact replay of the same run.usage ordinal (must either replay or conflict cleanly)
          store
            .commitRunnerEvent({
              environmentId,
              runnerId,
              runnerBootId: bootId,
              event: usageEvent,
            })
            .catch((error: unknown) => {
              if (!isExpectedRaceError(error)) throw error;
            }),
          store
            .renewActiveExecutionBindings({
              activeRunIds: [runId],
              leaseExpiresAt: new Date(Date.now() + 120_000),
              runnerBootId: bootId,
              runnerId,
            })
            .catch((error: unknown) => {
              if (!isExpectedRaceError(error)) throw error;
            }),
          store
            .bindProviderSession({
              bindingGeneration: binding.bindingGeneration,
              harnessInstanceId: harnessInstance.id,
              providerSessionId: binding.providerSessionId,
              providerSessionReference: sessionRef,
              runId,
              runnerBootId: bootId,
              runnerId,
              threadId,
            })
            .catch((error: unknown) => {
              if (!isExpectedRaceError(error)) throw error;
            }),
        ];
        if (shouldInterrupt) {
          interruptRounds += 1;
          raceTasks.push(
            store
              .enqueueRunnerControl({
                idempotencyKey: `stress-interrupt-${workerIndex}-${round}`,
                requestedBy: personal.userId,
                runId,
                threadId,
                type: "run.interrupt",
              })
              .catch((error: unknown) => {
                if (!isExpectedRaceError(error)) throw error;
              }),
          );
        }
        await Promise.all(raceTasks);
        totalOps += raceTasks.length;

        // 6. Finish the Run (ordinal 3, fenced) raced with FREED renew + FREED bindProviderSession
        //    (which must either succeed before finish or reject cleanly after finish)
        const finishEvent = shouldInterrupt
          ? pendingEvent({
              type: "run.interrupted",
              environmentId,
              bindingGeneration: binding.bindingGeneration,
              ordinal: 3,
              runId,
              threadId,
              data: { status: "interrupted" },
            })
          : pendingEvent({
              type: "run.completed",
              environmentId,
              bindingGeneration: binding.bindingGeneration,
              ordinal: 3,
              runId,
              threadId,
              data: { status: "completed" },
            });
        await Promise.all([
          store.commitRunnerEvent({
            environmentId,
            runnerId,
            runnerBootId: bootId,
            event: finishEvent,
          }),
          store
            .renewActiveExecutionBindings({
              activeRunIds: [runId],
              leaseExpiresAt: new Date(Date.now() + 150_000),
              runnerBootId: bootId,
              runnerId,
            })
            .catch((error: unknown) => {
              if (!isExpectedRaceError(error)) throw error;
            }),
          store
            .bindProviderSession({
              bindingGeneration: binding.bindingGeneration,
              harnessInstanceId: harnessInstance.id,
              providerSessionId: binding.providerSessionId,
              providerSessionReference: sessionRef,
              runId,
              runnerBootId: bootId,
              runnerId,
              threadId,
            })
            .catch((error: unknown) => {
              if (!isExpectedRaceError(error)) throw error;
            }),
        ]);
        totalOps += 3;

        // 7. Race FREED interruptOpenHostTools (host-harness & host-computer) with terminal start()
        //    attempts (which MUST be refused on a terminal run)
        await Promise.all([
          toolActivity.finalize(runId),
          computerOps.finalize(runId),
          toolActivity
            .start(
              {
                runId,
                threadId,
                environmentId,
                bindingGeneration: binding.bindingGeneration,
              },
              `harness:${runId}:${binding.bindingGeneration}:late`,
              "late_tool",
              {},
            )
            .then(() => {
              throw new Error("Expected terminal host-harness start to be refused");
            })
            .catch((error: unknown) => {
              if (!isExpectedRaceError(error)) throw error;
            }),
        ]);
        totalOps += 3;
      }
    };

    await Promise.all(Array.from({ length: threadCount }, (_, i) => runThreadWorker(i)));

    // Sanity check volume: over 1,200 concurrent operations exercised.
    expect(totalOps).toBeGreaterThanOrEqual(1_200);
    expect(allRunIds.length).toBe(threadCount * roundsPerThread);
    expect(renewCount).toBeGreaterThan(0);
    expect(bindCount).toBe(threadCount * roundsPerThread);
    expect(succeedCount).toBe(threadCount * roundsPerThread);
    expect(usageCommitted).toBe(threadCount * roundsPerThread);
    expect(interruptRounds).toBeGreaterThan(0);
    expect(reconnectRounds).toBeGreaterThan(0);

    // END-STATE VERIFICATION (not just absence of errors!)
    const runs = await database
      .selectFrom("runs")
      .select([
        "id",
        "threadId",
        "status",
        "completedAt",
        "nextRunnerOrdinal",
        "inputTokens",
        "outputTokens",
      ])
      .where("id", "in", allRunIds)
      .execute();
    expect(runs).toHaveLength(allRunIds.length);
    for (const run of runs) {
      expect(["completed", "interrupted"]).toContain(run.status);
      expect(run.completedAt).not.toBeNull();
      expect(run.nextRunnerOrdinal).toBe(4);
      const expected = expectedUsageByRun.get(run.id);
      expect(expected).toBeTruthy();
      expect(Number(run.inputTokens)).toBe(expected!.input);
      expect(Number(run.outputTokens)).toBe(expected!.output);
    }

    // Zero leftover receipts on terminal runs
    const leftoverReceipts = await database
      .selectFrom("runnerEventReceipts")
      .select("runId")
      .where("runId", "in", allRunIds)
      .execute();
    expect(leftoverReceipts).toEqual([]);

    // Every run.execute command settled to succeeded
    const execCommands = await database
      .selectFrom("commands")
      .select(["id", "status"])
      .where("runId", "in", allRunIds)
      .where("type", "=", "run.execute")
      .execute();
    expect(execCommands).toHaveLength(allRunIds.length);
    for (const cmd of execCommands) {
      expect(cmd.status).toBe("succeeded");
    }

    // Every thread has exactly 1 active provider session with expected native reference and idle status
    const threadRows = await database
      .selectFrom("threads")
      .select(["id", "status", "nextRunOrdinal"])
      .where("id", "in", threads)
      .execute();
    expect(threadRows).toHaveLength(threadCount);
    for (const row of threadRows) {
      expect(row.status).toBe("idle");
      expect(Number(row.nextRunOrdinal)).toBe(roundsPerThread);
    }
    const activeSessions = await database
      .selectFrom("providerSessions")
      .select(["threadId", "providerSessionReference", "active"])
      .where("threadId", "in", threads)
      .where("active", "=", true)
      .execute();
    expect(activeSessions).toHaveLength(threadCount);
    for (const session of activeSessions) {
      expect(session.providerSessionReference).toBe(expectedRefByThread.get(session.threadId));
    }

    // Zero open host tool calls left behind
    const openHostTools = await database
      .selectFrom("toolCalls")
      .select("id")
      .where("runId", "in", allRunIds)
      .where("status", "=", "open")
      .execute();
    expect(openHostTools).toEqual([]);

    // client_sync_state head matches client_changes max sequence
    const syncState = await database
      .selectFrom("clientSyncState")
      .select(["sequence", "retainedChangeCount"])
      .executeTakeFirstOrThrow();
    const changeStats = await database
      .selectFrom("clientChanges")
      .select(({ fn }) => [
        fn.max<string>("sequence").as("maxSeq"),
        fn.count<string>("sequence").as("rowCount"),
      ])
      .executeTakeFirstOrThrow();
    expect(changeStats.maxSeq).toBe(syncState.sequence);
    expect(Number(changeStats.rowCount)).toBe(Number(syncState.retainedChangeCount));
  } finally {
    await clone.drop();
  }
}, 120_000);

it("freed renewActiveExecutionBindings, bindProviderSession, and run.usage still refuse after owner disable or runner revocation", async () => {
  const clone = await cloneTestDatabase("host");
  try {
    const { database, store } = await ownTestDatabaseProducer(clone.url, async () => {
      const database = createDatabase({ connectionString: clone.url, maxConnections: 8 });
      const store = new OpensteerStore(database, {});
      return { database, store, close: () => database.destroy() };
    });
    const personal = await seedPersonalFixture(database, "/tmp/l1b-fence");
    const envRow = await database
      .selectFrom("executionEnvironments")
      .select(["id", "runnerId"])
      .where("runnerId", "=", (eb) =>
        eb.selectFrom("personalSettings").select("agentHomeComputerId"),
      )
      .executeTakeFirstOrThrow();
    const environmentId = envRow.id;
    const runnerId = envRow.runnerId!;
    const harnessInstance = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: "Fence Harness",
      stateKind: "isolated",
    });
    await store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harnessInstance.id)],
      expectedRevisions: new Map([[harnessInstance.id, harnessInstance.runtimeRevision]]),
    });
    const { thread } = await store.createThread({
      createdBy: personal.userId,
      environmentId,
      harnessInstanceId: harnessInstance.id,
      modelSelection: testModelSelection,
      idempotencyKey: "fence-thread",
      title: "Fence Task",
    });
    const queued = await store.enqueueThreadInput({
      requestedBy: personal.userId,
      threadId: thread.id,
      content: [{ type: "text", text: "fence check" }],
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: "fence-msg",
    });
    await store.claimCommand(queued.command!.id, "fence-dispatcher");
    const binding = await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: harnessInstance.id,
      leaseTokenHash: createId("command"),
      runnerBootId: "fence-boot",
      runnerId,
      runId: queued.run!.id,
      threadId: thread.id,
    });
    await store.commitRunnerEvent({
      environmentId,
      runnerId,
      runnerBootId: "fence-boot",
      event: pendingEvent({
        type: "run.started",
        environmentId,
        bindingGeneration: binding.bindingGeneration,
        ordinal: 0,
        runId: queued.run!.id,
        threadId: thread.id,
        data: { status: "running" },
      }),
    });

    // Disable the owner -> all three freed execution calls must refuse / return empty
    await database
      .updateTable("users")
      .set({ disabledAt: new Date() })
      .where("id", "=", personal.userId)
      .execute();

    expect(
      await store.renewActiveExecutionBindings({
        activeRunIds: [queued.run!.id],
        leaseExpiresAt: new Date(Date.now() + 120_000),
        runnerBootId: "fence-boot",
        runnerId,
      }),
    ).toEqual([]);
    await expect(
      store.bindProviderSession({
        bindingGeneration: binding.bindingGeneration,
        harnessInstanceId: harnessInstance.id,
        providerSessionId: binding.providerSessionId,
        providerSessionReference: "ref-while-disabled",
        runId: queued.run!.id,
        runnerBootId: "fence-boot",
        runnerId,
        threadId: thread.id,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      store.commitRunnerEvent({
        environmentId,
        runnerId,
        runnerBootId: "fence-boot",
        event: pendingEvent({
          type: "run.usage",
          environmentId,
          bindingGeneration: binding.bindingGeneration,
          ordinal: 1,
          runId: queued.run!.id,
          threadId: thread.id,
          data: { inputTokens: 10, outputTokens: 5 },
        }),
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Re-enable owner, revoke runner -> all three must still refuse
    await database
      .updateTable("users")
      .set({ disabledAt: null })
      .where("id", "=", personal.userId)
      .execute();
    await database
      .updateTable("runners")
      .set({ revokedAt: new Date() })
      .where("id", "=", runnerId)
      .execute();

    expect(
      await store.renewActiveExecutionBindings({
        activeRunIds: [queued.run!.id],
        leaseExpiresAt: new Date(Date.now() + 120_000),
        runnerBootId: "fence-boot",
        runnerId,
      }),
    ).toEqual([]);
    await expect(
      store.bindProviderSession({
        bindingGeneration: binding.bindingGeneration,
        harnessInstanceId: harnessInstance.id,
        providerSessionId: binding.providerSessionId,
        providerSessionReference: "ref-while-revoked",
        runId: queued.run!.id,
        runnerBootId: "fence-boot",
        runnerId,
        threadId: thread.id,
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      store.commitRunnerEvent({
        environmentId,
        runnerId,
        runnerBootId: "fence-boot",
        event: pendingEvent({
          type: "run.usage",
          environmentId,
          bindingGeneration: binding.bindingGeneration,
          ordinal: 1,
          runId: queued.run!.id,
          threadId: thread.id,
          data: { inputTokens: 10, outputTokens: 5 },
        }),
      }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // And interruptOpenHostTools with a genuine open host-harness tool call still interrupts it
    await database
      .updateTable("runners")
      .set({ revokedAt: null })
      .where("id", "=", runnerId)
      .execute();
    const activity = new AgentToolActivityStore(database);
    await activity.start(
      {
        runId: queued.run!.id,
        threadId: thread.id,
        environmentId,
        bindingGeneration: binding.bindingGeneration,
      },
      `harness:${queued.run!.id}:${binding.bindingGeneration}:open-1`,
      "open_tool",
      {},
    );
    await interruptOpenHostTools(database, "host-harness", queued.run!.id);
    const remaining = await database
      .selectFrom("toolCalls")
      .select("status")
      .where("runId", "=", queued.run!.id)
      .execute();
    expect(remaining).toEqual([{ status: "interrupted" }]);
  } finally {
    await clone.drop();
  }
}, 60_000);
