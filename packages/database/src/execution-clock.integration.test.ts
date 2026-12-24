import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { everythingAgentGrant, createId, runBackgroundMaxMs } from "@opensteer/core";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import pg from "pg";
import { expect, vi } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { OpensteerStore } from "./store.js";
import { describeStore, pendingEvent } from "./store.integration.test-support.js";

// Classification remains held back: expiry itself must refuse renewal, events
// and tools. An ordinary refused event must not consume its Runner ordinal;
// the explicit lease-lost report must remain admissible for classification.
describeStore("execution lease clock", (it) => {
  it("refuses tool authority for a generation with terminal evidence before grant cleanup", async ({
    storeFixture: { startRunFixture, store, database },
  }) => {
    const f = await startRunFixture("terminal-evidence-authority");
    const authority = {
      bindingGeneration: f.bindingGeneration,
      environmentId: f.environmentId,
      requestedBy: f.userId,
      runId: f.run.id,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      threadId: f.threadId,
    };
    await expect(store.assertActiveGrant(authority)).resolves.toMatchObject({
      agentConnectionId: null,
    });
    const attempt = await database
      .updateTable("runAttempts")
      .set({ terminalEvidenceAt: new Date() })
      .where("runId", "=", f.run.id)
      .where("bindingGeneration", "=", f.bindingGeneration)
      .executeTakeFirst();
    expect(attempt.numUpdatedRows).toBe(1n);
    expect(
      await database
        .selectFrom("grants")
        .select("status")
        .where("runId", "=", f.run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "active" });
    await expect(store.assertActiveGrant(authority)).rejects.toMatchObject({
      code: "forbidden",
      message: "Run tool authority has ended",
    });
  });

  it("refuses expired authority before classification without consuming the ordinal", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const f = await startRunFixture("clock-expired-authority");
    const clock = new ManualClock();
    const store = new OpensteerStore(database, {
      executionClock: clock,
    });
    const binding = await database
      .selectFrom("providerSessions")
      .select(["leaseExpiresAt", "leaseTokenHash"])
      .where("id", "=", f.run.providerSessionId)
      .executeTakeFirstOrThrow();
    clock.advanceBy(binding.leaseExpiresAt!.getTime() - clock.now());
    const authority = {
      bindingGeneration: f.bindingGeneration,
      environmentId: f.environmentId,
      requestedBy: f.userId,
      runId: f.run.id,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      threadId: f.thread.id,
    };
    const single = await store.renewExecutionBinding({
      ...authority,
      leaseExpiresAt: new Date(clock.now() + 60_000),
      leaseTokenHash: binding.leaseTokenHash!,
    });
    const multiple = await store.renewActiveExecutionBindings({
      activeRunIds: [f.run.id],
      leaseExpiresAt: new Date(clock.now() + 60_000),
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    expect(single).toBe(false);
    expect(multiple).toEqual([]);
    // Renewal is > now; sweep remains < now. Equality must not be normalized.
    expect((await store.recoverRunsWithExpiredExecutionBindings()).terminatedRuns).toEqual([]);
    clock.advanceBy(1);
    await expect(store.assertActiveGrant(authority)).rejects.toMatchObject({
      code: "forbidden",
    });
    const eventContext = {
      bindingGeneration: f.bindingGeneration,
      environmentId: f.environmentId,
      runId: f.run.id,
      threadId: f.thread.id,
    };
    const ordinary = {
      environmentId: f.environmentId,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      event: pendingEvent({
        ...eventContext,
        data: {
          content: [
            {
              type: "text",
              text: "Too late",
            },
          ],
          messageId: createId("message"),
        },
        ordinal: 1,
        type: "assistant.message",
      }),
    };
    await expect(store.commitRunnerEvent(ordinary)).rejects.toMatchObject({
      code: "forbidden",
    });
    // What the Host does next with a refused report: it must leave the outcome to classification.
    await store.failRunForRefusedRunnerEvent({
      bindingGeneration: f.bindingGeneration,
      message: "Execution capability came from a stale or invalid binding",
      runId: f.run.id,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    });
    const beforeClassification = await database
      .selectFrom("runs")
      .select(["status", "nextRunnerOrdinal"])
      .where("id", "=", f.run.id)
      .executeTakeFirstOrThrow();
    expect(beforeClassification).toEqual({
      status: "running",
      nextRunnerOrdinal: 1,
    });
    const admitted = await store.commitRunnerEvent({
      ...ordinary,
      event: pendingEvent({
        ...eventContext,
        data: {
          status: "interrupted",
          cause: "lease-lost",
        },
        ordinal: 1,
        type: "run.interrupted",
      }),
    });
    expect(admitted.replayed).toBe(false);
    const directory = await mkdtemp(join(tmpdir(), "opensteer-execution-clock-"));
    await writeFile(
      join(directory, "authority.json"),
      JSON.stringify(
        {
          domainNow: clock.now(),
          originalLeaseExpiresAt: binding.leaseExpiresAt,
          singleRenewal: single,
          renewedRuns: multiple,
          beforeClassification,
          leaseLostAdmitted: true,
        },
        null,
        2,
      ) + "\n",
    );
    console.info(`Expired execution authority evidence: ${directory}`);
  });

  it("checks native personal Run authority in one statement and enforces grant, owner, runner, delegation and connection refusals", async ({
    storeFixture: { startRunFixture, store, database },
  }) => {
    const f = await startRunFixture("single-statement-grant-authority");
    const grant = await database
      .selectFrom("grants")
      .select("id")
      .where("runId", "=", f.run.id)
      .executeTakeFirstOrThrow();
    const authority = {
      bindingGeneration: f.bindingGeneration,
      environmentId: f.environmentId,
      grantId: grant.id,
      requestedBy: f.userId,
      runId: f.run.id,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
      threadId: f.threadId,
    };

    const sqlStatements: string[] = [];
    const prototype: { query(...args: unknown[]): unknown } = pg.Client.prototype;
    const originalQuery = prototype.query;
    const spy = vi.spyOn(prototype, "query").mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      const first = args[0];
      sqlStatements.push(
        typeof first === "string"
          ? first
          : first && typeof first === "object" && "text" in first && typeof first.text === "string"
            ? first.text
            : "<unknown>",
      );
      return Reflect.apply(originalQuery, this, args);
    });
    try {
      await expect(store.assertActiveGrant(authority)).resolves.toEqual({
        agentConnectionId: null,
        taskOriginConnectionId: null,
      });
    } finally {
      spy.mockRestore();
    }
    expect(sqlStatements).toHaveLength(1);

    // Wrong grantId and revoked grant both refuse with "Run tool authority has ended".
    await expect(
      store.assertActiveGrant({ ...authority, grantId: createId("grant") }),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: "Run tool authority has ended",
    });
    await database
      .updateTable("grants")
      .set({ status: "revoked" })
      .where("id", "=", grant.id)
      .execute();
    await expect(store.assertActiveGrant(authority)).rejects.toMatchObject({
      code: "forbidden",
      message: "Run tool authority has ended",
    });
    await database
      .updateTable("grants")
      .set({ status: "active" })
      .where("id", "=", grant.id)
      .execute();

    // Ambiguous active grants sharing the same Run and binding generation refuse when grantId is omitted.
    const { grantId: _omittedGrantId, ...withoutGrantId } = authority;
    await expect(store.assertActiveGrant(withoutGrantId)).resolves.toEqual({
      agentConnectionId: null,
      taskOriginConnectionId: null,
    });
    const duplicateGrantId = createId("grant");
    const existingGrant = await database
      .selectFrom("grants")
      .select(["attemptId"])
      .where("id", "=", grant.id)
      .executeTakeFirstOrThrow();
    await database
      .insertInto("grants")
      .values({
        id: duplicateGrantId,
        runId: f.run.id,
        attemptId: existingGrant.attemptId,
        bindingGeneration: authority.bindingGeneration,
        runnerId: f.runnerId,
        runnerBootId: `rbt_${crypto.randomUUID()}`,
        status: "active",
      })
      .execute();
    await expect(store.assertActiveGrant(withoutGrantId)).rejects.toMatchObject({
      code: "forbidden",
      message: "Run tool authority has ended",
    });
    await database.deleteFrom("grants").where("id", "=", duplicateGrantId).execute();

    // Disabled owner refuses binding.
    await database
      .updateTable("users")
      .set({ disabledAt: new Date() })
      .where("id", "=", f.userId)
      .execute();
    await expect(store.assertActiveGrant(authority)).rejects.toMatchObject({
      code: "forbidden",
      message: "Execution capability came from a stale or invalid binding",
    });
    await database
      .updateTable("users")
      .set({ disabledAt: null })
      .where("id", "=", f.userId)
      .execute();

    // Revoked runner refuses binding.
    await database
      .updateTable("runners")
      .set({ revokedAt: new Date() })
      .where("id", "=", f.runnerId)
      .execute();
    await expect(store.assertActiveGrant(authority)).rejects.toMatchObject({
      code: "forbidden",
      message: "Execution capability came from a stale or invalid binding",
    });
    await database
      .updateTable("runners")
      .set({ revokedAt: null })
      .where("id", "=", f.runnerId)
      .execute();

    // Cancelled delegation ancestor refuses tool authority.
    const assignmentId = createId("delegation");
    const parent = await startRunFixture("single-statement-grant-parent");
    await database
      .insertInto("delegations")
      .values({
        id: assignmentId,
        childRunId: f.run.id,
        childThreadId: f.threadId,
        initialInputMessageId: f.turn.message.id,
        objective: "Delegated work",
        origin: "run",
        parentAssignmentId: null,
        parentRunId: parent.run.id,
        parentThreadId: parent.threadId,
        parentOccurrenceId: null,
        parentWatchActivationId: null,
        status: "cancelled",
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
    await database.updateTable("runs").set({ assignmentId }).where("id", "=", f.run.id).execute();
    await expect(store.assertActiveGrant(authority)).rejects.toMatchObject({
      code: "forbidden",
      message: "Run tool authority has ended",
    });
    await database
      .updateTable("runs")
      .set({ assignmentId: null })
      .where("id", "=", f.run.id)
      .execute();

    // Connected-agent Run enforces live connection and grant revision / mode.
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Connected Agent",
      clientName: "Connected Agent",
      accessMode: "auto",
      grant: everythingAgentGrant,
      resource: "https://example.test/mcp",
      expiresAt: new Date(Date.now() + 60 * 60 * 1_000),
    });
    await database
      .updateTable("agentConnections")
      .set({ connectedAt: new Date() })
      .where("id", "=", connection.id)
      .execute();
    await database
      .updateTable("runs")
      .set({
        connectionId: connection.id,
        admittedGrantRevision: connection.grantRevision,
        admittedAccessMode: "auto",
      })
      .where("id", "=", f.run.id)
      .execute();
    await expect(store.assertActiveGrant(authority)).resolves.toEqual({
      agentConnectionId: connection.id,
      taskOriginConnectionId: null,
    });
    await database
      .updateTable("agentConnections")
      .set({ cleanupMinimumGrantRevision: (connection.grantRevision ?? 1) + 1 })
      .where("id", "=", connection.id)
      .execute();
    await expect(store.assertActiveGrant(authority)).rejects.toMatchObject({
      code: "forbidden",
      message: "Execution capability came from a stale or invalid binding",
    });
    await database
      .updateTable("agentConnections")
      .set({ cleanupMinimumGrantRevision: null, revokedAt: new Date() })
      .where("id", "=", connection.id)
      .execute();
    await expect(store.assertActiveGrant(authority)).rejects.toMatchObject({
      code: "forbidden",
      message:
        "This connected agent's access ended. The person can reconnect it from Connected agents.",
    });
    await database
      .updateTable("runs")
      .set({ connectionId: null, admittedGrantRevision: null, admittedAccessMode: null })
      .where("id", "=", f.run.id)
      .execute();
  });

  it("resets backgroundDeadlineAt on durable progress, clears it on foreground turns, and stops after silence", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const f = await startRunFixture("background-liveness-pin");
    const clock = new ManualClock();
    const store = new OpensteerStore(database, {
      executionClock: clock,
    });
    const binding = await database
      .selectFrom("providerSessions")
      .select(["leaseTokenHash"])
      .where("id", "=", f.run.providerSessionId)
      .executeTakeFirstOrThrow();
    const renewLease = async () => {
      const ok = await store.renewExecutionBinding({
        bindingGeneration: f.bindingGeneration,
        leaseExpiresAt: new Date(clock.now() + 24 * 60 * 60 * 1_000),
        leaseTokenHash: binding.leaseTokenHash!,
        runId: f.run.id,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        threadId: f.thread.id,
      });
      expect(ok).toBe(true);
    };
    const readBackgroundState = () =>
      database
        .selectFrom("runs")
        .select(["phase", "backgroundDeadlineAt", "status"])
        .where("id", "=", f.run.id)
        .executeTakeFirstOrThrow();

    let ordinal = 1;
    const emit = (
      type: Parameters<typeof pendingEvent>[0]["type"],
      data: Parameters<typeof pendingEvent>[0]["data"],
    ) =>
      store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          data,
          emittedAt: new Date(clock.now()).toISOString(),
          environmentId: f.environmentId,
          ordinal: ordinal++,
          runId: f.run.id,
          threadId: f.thread.id,
          type,
        } as Parameters<typeof pendingEvent>[0]),
      });

    await renewLease();
    // 1. Entering background sets a fresh inactivity deadline.
    await emit("run.phase", { phase: "background" });
    const firstDeadline = clock.now() + runBackgroundMaxMs;
    expect(await readBackgroundState()).toEqual({
      phase: "background",
      backgroundDeadlineAt: new Date(firstDeadline),
      status: "running",
    });

    // 2. Durable progress events while in background push the deadline forward so an
    // active Run past 4h total wall-clock time is NOT stopped.
    const hourMs = 60 * 60 * 1_000;
    const nodeId = createId("executionNode");
    clock.advanceBy(3 * hourMs);
    await renewLease();
    await emit("node.started", {
      kind: "subagent",
      model: null,
      nativeRef: "bg-child-1",
      nodeId,
      originCallId: null,
      parentNodeId: null,
      prompt: "Long research",
      sessionRef: null,
      title: "Researcher",
    });
    expect((await readBackgroundState()).backgroundDeadlineAt).toEqual(
      new Date(clock.now() + runBackgroundMaxMs),
    );

    // Total elapsed is now 5h (> runBackgroundMaxMs), but only 2h since last progress.
    clock.advanceBy(2 * hourMs);
    await renewLease();
    const stopsWhileActive: unknown[] = [];
    expect(
      await store.stopRunsPastBackgroundDeadline(
        (stopped) => stopsWhileActive.push(stopped),
        new Date(clock.now()),
      ),
    ).toBe(0);
    expect(stopsWhileActive).toEqual([]);

    // Exercise additional durable progress event types while in background.
    clock.advanceBy(hourMs);
    await renewLease();
    await emit("node.updated", { nodeId, title: "Researcher (phase 2)" });
    expect((await readBackgroundState()).backgroundDeadlineAt).toEqual(
      new Date(clock.now() + runBackgroundMaxMs),
    );

    clock.advanceBy(hourMs);
    await renewLease();
    await emit("tool.started", {
      arguments: { cmd: "echo hi" },
      callId: "bg-call-1",
      nodeId,
      tool: { name: "bash", namespace: "native" },
    });
    expect((await readBackgroundState()).backgroundDeadlineAt).toEqual(
      new Date(clock.now() + runBackgroundMaxMs),
    );

    clock.advanceBy(hourMs);
    await renewLease();
    await emit("tool.completed", {
      callId: "bg-call-1",
      isError: false,
      nodeId,
      output: { text: "hi" },
    });
    expect((await readBackgroundState()).backgroundDeadlineAt).toEqual(
      new Date(clock.now() + runBackgroundMaxMs),
    );

    clock.advanceBy(hourMs);
    await renewLease();
    await emit("run.retry", {
      attempt: 1,
      message: "Retrying transient provider error",
      status: "retrying",
    });
    expect((await readBackgroundState()).backgroundDeadlineAt).toEqual(
      new Date(clock.now() + runBackgroundMaxMs),
    );

    clock.advanceBy(hourMs);
    await renewLease();
    await emit("node.completed", {
      nodeId,
      result: "Done",
      status: "completed",
      usage: null,
    });
    expect((await readBackgroundState()).backgroundDeadlineAt).toEqual(
      new Date(clock.now() + runBackgroundMaxMs),
    );

    // 3. Returning to foreground (`turn`) clears backgroundDeadlineAt completely.
    clock.advanceBy(hourMs);
    await renewLease();
    await emit("run.phase", { phase: "turn" });
    expect(await readBackgroundState()).toEqual({
      phase: "turn",
      backgroundDeadlineAt: null,
      status: "running",
    });

    // Even after >4h of foreground work with no background deadline, the sweep stops nothing.
    clock.advanceBy(runBackgroundMaxMs + hourMs);
    await renewLease();
    expect(
      await store.stopRunsPastBackgroundDeadline(
        (stopped) => stopsWhileActive.push(stopped),
        new Date(clock.now()),
      ),
    ).toBe(0);

    // 4. Re-entering background sets a fresh deadline from the current clock.
    await emit("run.phase", { phase: "background" });
    const reenteredDeadline = clock.now() + runBackgroundMaxMs;
    expect(await readBackgroundState()).toEqual({
      phase: "background",
      backgroundDeadlineAt: new Date(reenteredDeadline),
      status: "running",
    });

    // 5. A genuinely silent background Run with no progress for >4h IS stopped cleanly.
    clock.advanceBy(runBackgroundMaxMs + 1);
    await renewLease();
    const stopsAfterSilence: unknown[] = [];
    expect(
      await store.stopRunsPastBackgroundDeadline(
        (stopped) => stopsAfterSilence.push(stopped),
        new Date(clock.now()),
      ),
    ).toBe(1);
    expect(stopsAfterSilence).toHaveLength(1);
  });

  it("handles repeated run.phase background checkpoints idempotently without duplicate replies or phase-change churn", async ({
    storeFixture,
  }) => {
    const { database, createChannelDeliveryFixture, startRunFixture, reactions } = storeFixture;
    const { conversationId } = await createChannelDeliveryFixture("bg-phase-checkpoint");
    const f = await startRunFixture("bg-phase-checkpoint");
    const clock = new ManualClock();
    const store = new OpensteerStore(database, {
      executionClock: clock,
    });
    await database
      .updateTable("runs")
      .set({
        replyTarget: {
          conversationId,
          kind: "channel",
        },
      })
      .where("id", "=", f.run.id)
      .execute();
    const binding = await database
      .selectFrom("providerSessions")
      .select(["leaseTokenHash"])
      .where("id", "=", f.run.providerSessionId)
      .executeTakeFirstOrThrow();
    const renewLease = async () => {
      const ok = await store.renewExecutionBinding({
        bindingGeneration: f.bindingGeneration,
        leaseExpiresAt: new Date(clock.now() + 24 * 60 * 60 * 1_000),
        leaseTokenHash: binding.leaseTokenHash!,
        runId: f.run.id,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        threadId: f.thread.id,
      });
      expect(ok).toBe(true);
    };
    const readRun = () =>
      database
        .selectFrom("runs")
        .select(["phase", "backgroundDeadlineAt", "turnReplyMessageId", "revision"])
        .where("id", "=", f.run.id)
        .executeTakeFirstOrThrow();
    const listDeliveries = () =>
      database
        .selectFrom("bridgeDeliveries")
        .select(["id", "messageId", "kind"])
        .where("conversationId", "=", conversationId)
        .orderBy("id")
        .execute();
    const phaseReactions = () =>
      reactions.filter(
        (reaction) =>
          reaction.type === "runChanged" &&
          reaction.runId === f.run.id &&
          (reaction.transition === "background" || reaction.transition === "foreground"),
      );

    let ordinal = 1;
    const emit = (
      type: Parameters<typeof pendingEvent>[0]["type"],
      data: Parameters<typeof pendingEvent>[0]["data"],
    ) =>
      store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerBootId: f.runnerBootId,
        runnerId: f.runnerId,
        event: pendingEvent({
          bindingGeneration: f.bindingGeneration,
          data,
          emittedAt: new Date(clock.now()).toISOString(),
          environmentId: f.environmentId,
          ordinal: ordinal++,
          runId: f.run.id,
          threadId: f.thread.id,
          type,
        } as Parameters<typeof pendingEvent>[0]),
      });

    const replyMessageId = createId("message");
    await renewLease();
    await emit("assistant.message", {
      content: [{ type: "text", text: "Working on it in the background." }],
      messageId: replyMessageId,
    });

    // First transition into background delivers the reply once and emits one `background` transition.
    await emit("run.phase", { phase: "background" });
    const afterEnter = await readRun();
    expect(afterEnter).toEqual({
      phase: "background",
      backgroundDeadlineAt: new Date(clock.now() + runBackgroundMaxMs),
      turnReplyMessageId: replyMessageId,
      revision: expect.any(String),
    });
    expect(await listDeliveries()).toEqual([
      expect.objectContaining({ messageId: replyMessageId, kind: "reply" }),
    ]);
    expect(phaseReactions()).toEqual([
      expect.objectContaining({ type: "runChanged", runId: f.run.id, transition: "background" }),
    ]);

    // Repeated coalesced `run.phase: "background"` checkpoints advance `backgroundDeadlineAt`
    // without enqueueing duplicate channel replies or emitting spurious phase transitions.
    const hourMs = 60 * 60 * 1_000;
    clock.advanceBy(3 * hourMs);
    await renewLease();
    await emit("run.phase", { phase: "background" });
    const afterFirstCheckpoint = await readRun();
    expect(afterFirstCheckpoint).toEqual({
      phase: "background",
      backgroundDeadlineAt: new Date(clock.now() + runBackgroundMaxMs),
      turnReplyMessageId: replyMessageId,
      revision: afterEnter.revision,
    });
    expect(await listDeliveries()).toHaveLength(1);
    expect(phaseReactions()).toHaveLength(1);

    // Past the initial 4h wall-clock mark (5h total elapsed, 2h since checkpoint), the Run stays live.
    clock.advanceBy(2 * hourMs);
    await renewLease();
    expect(await store.stopRunsPastBackgroundDeadline(() => {}, new Date(clock.now()))).toBe(0);

    // A second coalesced checkpoint advances the deadline again cleanly.
    await emit("run.phase", { phase: "background" });
    expect(await readRun()).toEqual({
      phase: "background",
      backgroundDeadlineAt: new Date(clock.now() + runBackgroundMaxMs),
      turnReplyMessageId: replyMessageId,
      revision: afterEnter.revision,
    });
    expect(await listDeliveries()).toHaveLength(1);
    expect(phaseReactions()).toHaveLength(1);

    // Returning to foreground emits one `foreground` transition; a duplicate `turn` emits none.
    await emit("run.phase", { phase: "turn" });
    const afterForeground = await readRun();
    expect(afterForeground.phase).toBe("turn");
    expect(afterForeground.backgroundDeadlineAt).toBeNull();
    expect(phaseReactions()).toHaveLength(2);
    expect(phaseReactions()[1]).toMatchObject({ transition: "foreground" });

    await emit("run.phase", { phase: "turn" });
    expect((await readRun()).revision).toBe(afterForeground.revision);
    expect(phaseReactions()).toHaveLength(2);
  });
});
