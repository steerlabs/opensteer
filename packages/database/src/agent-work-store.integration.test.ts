import { randomUUID } from "node:crypto";
import {
  AgentConnectionIdSchema,
  createId,
  requestOrigin,
  type AgentConnectionId,
  type RequestId,
} from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { pauseAfterLock } from "./lock-race.test-support.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import {
  admitAgentOperation,
  askForAgentOperation,
  closeAgentWork,
  closeObsoleteAgentOperationRequests,
  decideAgentOperation,
  handOffAgentOperation,
  latestAgentOperations,
  openAgentWork,
  reserveAgentDeviceHold,
  resumeAgent,
  respondToAgentOperation,
  settleAgentDeviceHold,
  settleAgentOperation,
  settleOrphanedAgentDeviceHolds,
  stopAgent,
  type AgentOperationRow,
  type OpenedAgentWork,
} from "./agent-work-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { NotificationStore } from "./notification-store.js";
import { configurePluginSchedule, admitPluginSchedule } from "./plugin-schedule-store.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { resolvePersonalReferences } from "./reference-store.js";
import { cancelPending } from "./request-cancellation.js";
import {
  admitExecution,
  AgentStopped,
  assertSendEligible,
  connectionTaskReadScope,
  liveAgentConnection,
  readConnectionRowStanding,
} from "./resource-access.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";

async function setup(storeFixture: StoreFixture) {
  const f = await storeFixture.createRunFixture(`agent-${randomUUID().slice(0, 8)}`);
  const { database, store } = storeFixture;
  const connections = new AgentConnectionStore(database);
  const connect = async (label = "Laptop agent") => {
    const connection = await connections.create({
      userId: f.userId,
      label,
      clientName: label,
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    return connection.id;
  };
  const admit = (work: OpenedAgentWork, operationKey: string, grantRevision = 1) =>
    admitAgentOperation(database, {
      userId: f.userId,
      agentConnectionId: work.connectionId,
      generation: work.generation,
      operationKey,
      tool: "browser_use",
      argumentDigest: operationKey,
      target: {
        grant: { kind: "browser-profile", profileId: createId("browserProfile") },
        name: "Work browser",
        device: null,
      },
      targetGeneration: null,
      grantRevision,
      mode: "full-access",
      effect: "write",
      calls: "print(1)",
      agentReason: null,
    });
  const ask = (
    origin:
      | { readonly originatingConnectionId: AgentConnectionId }
      | { readonly originatingHomeKey: string },
    title: string,
  ) =>
    store.requests.create({
      callId: `ask-${randomUUID()}`,
      kind: "person.question",
      mode: "durable",
      ...origin,
      originatingThreadId: null,
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title,
        fields: [{ id: "a", prompt: title, custom: true, multiSelect: false, secret: false }],
      },
      requestedBy: f.userId,
      requiredActor: "requester",
    } as Parameters<typeof store.requests.create>[0]);
  const waiting = async () =>
    (await store.requests.waitingOnUserPage({ userId: f.userId, limit: 100 })).requests.map(
      ({ request }) => ({ requestId: request.id, origin: requestOrigin(request) }),
    );
  /** The person's Request for an operation, as the Home opens one for its review. */
  const askFor = (work: OpenedAgentWork, operation: AgentOperationRow) =>
    askForAgentOperation(database, store.requests, {
      operation,
      generation: work.generation,
      copy: () => ({ title: "Run a script?", summary: "Run a script in the Work browser" }),
    });
  const operationState = (id: AgentOperationRow["id"]) =>
    database
      .selectFrom("agentOperations")
      .select(["state", "decision"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const pendingCount = async () =>
    (
      await database
        .selectFrom("clientSyncState")
        .select(["pendingRequestCount"])
        .executeTakeFirstOrThrow()
    ).pendingRequestCount;
  return {
    f,
    database,
    store,
    connections,
    connect,
    admit,
    askFor,
    operationState,
    ask,
    waiting,
    pendingCount,
  };
}

describeStore("a connected agent's work, and the person's Stop", (it) => {
  it("refuses every call from Stop until Resume, which opens the next generation", async ({
    storeFixture,
  }) => {
    const { f, database, connect, admit } = await setup(storeFixture);
    const connectionId = await connect();
    const owner = { userId: f.userId, connectionId };
    const first = await openAgentWork(database, owner);
    expect(first).toEqual({
      connectionId,
      generation: 1,
      bindingId: `agent:${connectionId}:1`,
      opened: true,
    });
    expect(await openAgentWork(database, owner)).toEqual({ ...first, opened: false });
    const waiting = (await admit(first, "before-stop")).operation;

    expect(await stopAgent(database, owner)).toEqual({
      stopped: true,
      stoppedAt: expect.any(Date),
      connectionIds: [connectionId],
      closed: [{ connectionId, generation: 1, bindingId: first.bindingId }],
      changed: [connectionId],
    });
    // A second Stop changes nothing.
    expect(await stopAgent(database, owner)).toEqual({
      stopped: false,
      stoppedAt: expect.any(Date),
      connectionIds: [connectionId],
      closed: [],
      changed: [],
    });
    expect(
      await database
        .selectFrom("agentOperations")
        .select(["state", "decision"])
        .where("id", "=", waiting.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      state: "refused",
      decision: { by: "refused", reason: "stopped", message: "The person stopped this work." },
    });
    await expect(openAgentWork(database, owner)).rejects.toBeInstanceOf(AgentStopped);
    await expect(admit(first, "after-stop")).rejects.toBeInstanceOf(AgentStopped);
    // Even a replay of what it already sent is refused while stopped.
    await expect(admit(first, "before-stop")).rejects.toBeInstanceOf(AgentStopped);

    expect(await resumeAgent(database, owner)).toEqual({ resumed: true });
    expect(await resumeAgent(database, owner)).toEqual({ resumed: false });
    const next = await openAgentWork(database, owner);
    expect(next).toEqual({
      connectionId,
      generation: 2,
      bindingId: `agent:${connectionId}:2`,
      opened: true,
    });
    // What the ended generation sends is refused; the new one is admitted.
    await expect(admit(first, "late")).rejects.toMatchObject({ reason: "agent-work-closed" });
    expect((await admit(next, "after-resume")).operation).toMatchObject({
      state: "admitted",
      generation: 2,
    });
  });

  it("refuses a pending approval while stopped and does not bring it back on Resume", async ({
    storeFixture,
  }) => {
    const { f, database, store, connect, admit, askFor, operationState } =
      await setup(storeFixture);
    const owner = { userId: f.userId, connectionId: await connect() };
    const work = await openAgentWork(database, owner);
    const waiting = await askFor(work, (await admit(work, "approval")).operation);
    const requestId = waiting.requestId!;
    const expectedRevision = (await store.requests.revision(requestId))!;
    const approve = () =>
      respondToAgentOperation(database, {
        requestId,
        expectedRevision,
        resolvedBy: f.userId,
        response: { kind: "form", answers: { decision: ["allow"] } },
      });
    await stopAgent(database, owner);
    await expect(approve()).rejects.toBeInstanceOf(AgentStopped);
    await resumeAgent(database, owner);
    await expect(approve()).rejects.toMatchObject({ code: "conflict" });
    expect(await operationState(waiting.id)).toMatchObject({
      state: "refused",
      decision: { reason: "stopped" },
    });
  });

  it("leaves waiting inputs to Disconnect when it wins after the Stop commit", async ({
    storeFixture,
  }) => {
    const { f, database, store, connections, connect } = await setup(storeFixture);
    const connectionId = await connect();
    const owner = { userId: f.userId, connectionId };
    await store.enqueueThreadInput({
      threadId: f.threadId,
      requestedBy: f.userId,
      source: { kind: "human" },
      policy: "queue",
      content: [{ type: "text", text: "First" }],
      idempotencyKey: randomUUID(),
    });
    const input = await store.enqueueThreadInput({
      threadId: f.threadId,
      requestedBy: f.userId,
      source: { kind: "connection", connectionId },
      policy: "queue",
      content: [{ type: "text", text: "Next" }],
      idempotencyKey: randomUUID(),
    });
    const barrier = pauseAfterLock(
      database,
      (node) => node.includes("thread_inputs") && node.includes("authority_source"),
    );
    const stop = stopAgent(barrier.database, owner);
    try {
      await Promise.race([
        barrier.reached,
        stop.then(() => {
          throw new Error("Missed the queue read");
        }),
      ]);
      await connections.revoke(f.userId, connectionId);
    } finally {
      barrier.release();
      await stop;
    }
    await store.driveConnectionCleanups({ stopper: { stop: async () => undefined } });
    expect(
      await database
        .selectFrom("threadInputs")
        .select("cancelReason")
        .where("messageId", "=", input.message.id)
        .executeTakeFirst(),
    ).toEqual({ cancelReason: "authority-revoked" });
    expect(await stopAgent(database, owner)).toMatchObject({ stopped: false, stoppedAt: null });
  });

  it("answers Stop and Resume only to the connection's owner", async ({ storeFixture }) => {
    const { f, database, connect } = await setup(storeFixture);
    const connectionId = await connect();
    const stranger = { userId: createId("user"), connectionId };
    await expect(stopAgent(database, stranger)).rejects.toMatchObject({ code: "not_found" });
    await expect(resumeAgent(database, stranger)).rejects.toMatchObject({ code: "not_found" });
    const unknown = {
      userId: f.userId,
      connectionId: AgentConnectionIdSchema.parse(`mcn_${randomUUID()}`),
    };
    await expect(stopAgent(database, unknown)).rejects.toMatchObject({ code: "not_found" });
    expect(
      await database
        .selectFrom("agentConnections")
        .select("stoppedAt")
        .where("id", "=", connectionId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ stoppedAt: null });
  });

  it("reads each agent's newest operation, and only for its owner", async ({ storeFixture }) => {
    const { f, database, connect, admit } = await setup(storeFixture);
    const busy = await connect("Busy agent");
    const idle = await connect("Idle agent");
    const work = await openAgentWork(database, { userId: f.userId, connectionId: busy });
    const { operation: older } = await admit(work, "older");
    const { operation: newest } = await admit(work, "newest");
    await database
      .updateTable("agentOperations")
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where("id", "=", older.id)
      .execute();
    const read = (userId = f.userId, connectionIds: AgentConnectionId[] = [busy, idle]) =>
      latestAgentOperations(database, { userId, connectionIds });
    const latest = await read();
    // One row per agent that has one: the newest. An agent with none is absent.
    expect([...latest.keys()]).toEqual([busy]);
    expect(latest.get(busy)).not.toHaveProperty("canReadCalls");
    expect(latest.get(busy)).not.toHaveProperty("agentReason");
    expect(latest.get(busy)).toMatchObject({ id: newest.id, tool: "browser_use" });
    expect((await read(createId("user"))).size).toBe(0);
    expect((await read(f.userId, [])).size).toBe(0);
  });

  it("opens one generation for 20 simultaneous calls, closed or open", async ({ storeFixture }) => {
    const { f, database, connect } = await setup(storeFixture);
    const connectionId = await connect();
    const owner = { userId: f.userId, connectionId };
    const together = () =>
      Promise.all(Array.from({ length: 20 }, () => openAgentWork(database, owner)));
    for (const generation of [1, 2]) {
      const calls = await together();
      expect(new Set(calls.map((call) => call.generation))).toEqual(new Set([generation]));
      expect(calls.filter((call) => call.opened)).toHaveLength(1);
      // Open work is continued, not reopened.
      expect((await together()).filter((call) => call.opened)).toEqual([]);
      await closeAgentWork(database, { connectionIds: [connectionId], reason: "idle" });
      await closeAgentWork(database, { connectionIds: [connectionId], reason: "narrowed" });
    }
  });

  it("never leaves an operation admitted after a Stop that raced it, in 100 rounds", async ({
    storeFixture,
  }) => {
    const { f, database, connect, admit } = await setup(storeFixture);
    const connectionId = await connect();
    const owner = { userId: f.userId, connectionId };
    const seen = new Set<string>();
    for (let round = 0; round < 100; round++) {
      await resumeAgent(database, owner);
      const work = await openAgentWork(database, owner);
      const starts = Array.from(
        { length: 2 },
        (_, index) => () =>
          admit(work, `race-${round}-${index}`).then(
            () => "admitted",
            (error: unknown) => (error instanceof AgentStopped ? "stopped" : Promise.reject(error)),
          ),
      );
      // The Stop starts before the calls, between them or after them: a different place each round.
      starts.splice(round % 3, 0, () => stopAgent(database, owner).then(() => "stop"));
      for (const outcome of await Promise.all(starts.map((start) => start()))) seen.add(outcome);
    }
    // Admitted before the Stop and refused by it, or refused at admission: none is left to send.
    expect(
      await database
        .selectFrom("agentOperations")
        .select("id")
        .where("connectionId", "=", connectionId)
        .where("state", "!=", "refused")
        .execute(),
    ).toEqual([]);
    // Both orders were run.
    expect(seen).toEqual(new Set(["admitted", "stopped", "stop"]));
  }, 120_000);

  it("keeps quiet work open while an operation it handed off runs", async ({ storeFixture }) => {
    const { f, database, connect, admit } = await setup(storeFixture);
    const connectionId = await connect();
    const work = await openAgentWork(database, { userId: f.userId, connectionId });
    const { operation } = await admit(work, "long-call");
    const approved = await decideAgentOperation(database, operation, { by: "full-access" });
    const running = await handOffAgentOperation(database, {
      userId: f.userId,
      agentConnectionId: connectionId,
      generation: work.generation,
      reviewed: approved,
    });
    expect(running).toMatchObject({ state: "handed-off" });
    const idle = (minutes: number) =>
      closeAgentWork(database, {
        connectionIds: [connectionId],
        reason: "idle",
        idleAt: new Date(Date.now() + minutes * 60_000),
      });
    expect(await idle(60)).toEqual({ closed: [], changed: [] });
    // Its quiet time counts from the moment the call ended.
    await settleAgentOperation(database, running!.id, "completed", null);
    expect((await idle(10)).closed).toEqual([]);
    expect((await idle(60)).closed).toEqual([
      { connectionId, generation: work.generation, bindingId: work.bindingId },
    ]);
  });

  it("keeps a settled operation's summary while its connection has the access it ran under, and its end always", async ({
    storeFixture,
  }) => {
    const { f, database, connections, connect, admit } = await setup(storeFixture);
    const connectionId = await connect();
    const work = await openAgentWork(database, { userId: f.userId, connectionId });
    const run = async (operationKey: string) => {
      const { operation } = await admit(work, operationKey);
      const running = await handOffAgentOperation(database, {
        userId: f.userId,
        agentConnectionId: connectionId,
        generation: work.generation,
        reviewed: await decideAgentOperation(database, operation, { by: "full-access" }),
      });
      return running!.id;
    };
    const settled = async (id: AgentOperationRow["id"]) => {
      await settleAgentOperation(database, id, "completed", { lines: 1 });
      return database
        .selectFrom("agentOperations")
        .select(["state", "resultSummary", "terminalEvidenceAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    };
    const [before, lowered, ended] = [
      await run("before"),
      await run("lowered"),
      await run("ended"),
    ];
    const end = { state: "completed", terminalEvidenceAt: expect.any(Date) };
    expect(await settled(before)).toEqual({ ...end, resultSummary: { lines: 1 } });
    await connections.update(f.userId, {
      connectionId,
      expectedRevision: 1,
      accessMode: "approval-required",
    });
    expect(await settled(lowered)).toEqual({ ...end, resultSummary: null });
    await connections.revoke(f.userId, connectionId);
    expect(await settled(ended)).toEqual({ ...end, resultSummary: null });
  });

  it("ends quiet work's operation waiting on the person as its ask expired, the rest as quiet", async ({
    storeFixture,
  }) => {
    const { f, database, store, connect, admit, askFor, operationState } =
      await setup(storeFixture);
    const connectionId = await connect();
    const work = await openAgentWork(database, { userId: f.userId, connectionId });
    const waiting = await askFor(work, (await admit(work, "needs-person")).operation);
    const unsent = (await admit(work, "never-sent")).operation;
    const closing = await closeAgentWork(database, {
      connectionIds: [connectionId],
      reason: "idle",
      idleAt: new Date(Date.now() + 25 * 60 * 60_000),
    });
    expect(closing).toEqual({
      closed: [{ connectionId, generation: work.generation, bindingId: work.bindingId }],
      changed: [connectionId],
    });
    expect(await operationState(waiting.id)).toEqual({
      state: "refused",
      decision: {
        by: "refused",
        reason: "authority",
        message: "The Request expired before the person answered.",
      },
    });
    expect(await operationState(unsent.id)).toEqual({
      state: "refused",
      decision: {
        by: "refused",
        reason: "authority",
        message: "The work ended after it went quiet.",
      },
    });
    expect(await store.requests.get(waiting.requestId!)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
      agentOperation: { operationId: waiting.id, expired: true },
    });
  });

  it("closes the operation asks reviewed under a grant the connection has since changed", async ({
    storeFixture,
  }) => {
    const { f, database, store, connect, admit, askFor, operationState } =
      await setup(storeFixture);
    const connectionId = await connect();
    const work = await openAgentWork(database, { userId: f.userId, connectionId });
    const earlier = await askFor(work, (await admit(work, "earlier")).operation);
    await database
      .updateTable("agentConnections")
      .set({ grantRevision: 2 })
      .where("id", "=", connectionId)
      .execute();
    const current = await askFor(work, (await admit(work, "current", 2)).operation);
    const closed = await commitPersonalMutation(database, (tx) =>
      closeObsoleteAgentOperationRequests(tx, [connectionId], new Date()),
    );
    expect(closed.map(({ id }) => id)).toEqual([earlier.id]);
    expect(await operationState(earlier.id)).toEqual({
      state: "refused",
      decision: {
        by: "refused",
        reason: "authority",
        message: "The connected agent's access changed or ended.",
      },
    });
    expect(await store.requests.get(earlier.requestId!)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
    // The ask reviewed under the grant as it is now still waits for the person.
    expect(await operationState(current.id)).toMatchObject({ state: "pending" });
    expect(await store.requests.get(current.requestId!)).toMatchObject({ status: "pending" });
  });

  it("holds a device only for open work, and lets go of it as the Home saw it end", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const connectionId = await connect();
    const owner = { userId: f.userId, connectionId };
    const work = await openAgentWork(database, owner);
    // This start of the Home, and the one before it.
    const thisStart = randomUUID();
    const earlierStart = randomUUID();
    const hold = (id: string, homeProcessId = thisStart, generation = work.generation) =>
      reserveAgentDeviceHold(database, {
        id: `${connectionId}:${id}`,
        userId: f.userId,
        connectionId,
        generation,
        deviceName: "Work Mac",
        homeProcessId,
      });
    const holds = () =>
      database
        .selectFrom("agentDeviceHolds")
        .select(["id", "unconfirmedAt"])
        .where("connectionId", "=", connectionId)
        .orderBy("id")
        .execute();
    await hold("ended");
    await hold("unknown");
    await hold("earlier-start", earlierStart);
    await settleAgentDeviceHold(database, `${connectionId}:ended`, "ended");
    await settleAgentDeviceHold(database, `${connectionId}:unknown`, "unknown");
    // A hold another start of the Home opened can no longer be reached: unconfirmed.
    await settleOrphanedAgentDeviceHolds(database, connectionId, thisStart);
    const unconfirmed = [
      { id: `${connectionId}:earlier-start`, unconfirmedAt: expect.any(Date) },
      { id: `${connectionId}:unknown`, unconfirmedAt: expect.any(Date) },
    ];
    expect(await holds()).toEqual(unconfirmed);
    // What is unconfirmed stays so: an end heard later does not confirm it.
    await settleAgentDeviceHold(database, `${connectionId}:unknown`, "ended");
    expect(await holds()).toEqual(unconfirmed);

    await expect(hold("ended-work", thisStart, work.generation + 1)).rejects.toMatchObject({
      reason: "agent-work-closed",
    });
    await stopAgent(database, owner);
    await expect(hold("stopped")).rejects.toBeInstanceOf(AgentStopped);
    expect(await holds()).toEqual(unconfirmed);
  });

  it("admits an agent's own work only while its generation is open and the agent not stopped", async ({
    storeFixture,
  }) => {
    const { f, database, connect } = await setup(storeFixture);
    const connectionId = await connect();
    const work = await openAgentWork(database, { userId: f.userId, connectionId });
    const admitWork = () =>
      admitExecution(database, {
        ownerUserId: f.userId,
        subject: { kind: "binding", bindingId: work.bindingId },
      });
    expect(await admitWork()).toMatchObject({
      actor: "agent",
      agentConnection: { agentConnectionId: connectionId },
    });
    // Stopped with its work still open (as a Stop's own transaction sees it): not live.
    await database
      .updateTable("agentConnections")
      .set({ stoppedAt: new Date() })
      .where("id", "=", connectionId)
      .execute();
    await expect(admitWork()).rejects.toBeInstanceOf(AgentStopped);
    await database
      .updateTable("agentConnections")
      .set({ stoppedAt: null })
      .where("id", "=", connectionId)
      .execute();
    expect(await admitWork()).toMatchObject({ actor: "agent" });
    // Closed: the generation is not active, though the agent may open the next.
    await closeAgentWork(database, { connectionIds: [connectionId], reason: "narrowed" });
    await expect(admitWork()).rejects.toMatchObject({
      code: "forbidden",
      message: "Task authority is no longer available",
    });
  });
});

describeStore("a stopped agent's standing", (it) => {
  it("refuses every direct call until Resume", async ({ storeFixture }) => {
    const { f, database, connect } = await setup(storeFixture);
    const connectionId = await connect();
    const owner = { userId: f.userId, connectionId };
    await stopAgent(database, owner);
    // The agent itself: every way it acts is refused in Stop's words.
    const acting = { acting: true } as const;
    await expect(
      readConnectionRowStanding(database, f.userId, connectionId, false, acting),
    ).rejects.toBeInstanceOf(AgentStopped);
    await expect(
      liveAgentConnection(database, f.userId, connectionId, acting),
    ).rejects.toBeInstanceOf(AgentStopped);
    await expect(
      assertSendEligible(database, f.userId, null, connectionId, acting),
    ).rejects.toBeInstanceOf(AgentStopped);
    await expect(
      connectionTaskReadScope(database, {
        userId: f.userId,
        connectionId,
        accessMode: "full-access",
      }),
    ).rejects.toBeInstanceOf(AgentStopped);
    // Resumed, the agent stands again for itself.
    await resumeAgent(database, owner);
    await expect(
      liveAgentConnection(database, f.userId, connectionId, acting),
    ).resolves.toMatchObject({ agentConnectionId: connectionId });
  });
});

describeStore("asks with no task: an agent's own, and the Home's", (it) => {
  it("lists, notifies, answers and cancels a connected agent's ask under the agent", async ({
    storeFixture,
  }) => {
    const { f, database, store, connect, ask, waiting, pendingCount } = await setup(storeFixture);
    const connectionId = await connect("Laptop agent");
    const owner = { userId: f.userId, connectionId };
    await openAgentWork(database, owner);
    const created = await ask({ originatingConnectionId: connectionId }, "Which flight?");
    expect(created.request).toMatchObject({
      status: "pending",
      originatingThreadId: null,
      originatingConnectionId: connectionId,
    });
    expect(await waiting()).toEqual([
      { requestId: created.request.id, origin: { kind: "agent", connectionId } },
    ]);
    expect(await pendingCount()).toBe(1);
    expect(
      (
        await new NotificationStore(database).decide({
          type: "requestChanged",
          requestId: created.request.id,
          kind: "person.question",
          status: "pending",
          opened: true,
          threadId: null,
          runId: null,
        })
      ).map(({ view }) => ({ kind: view.kind, threadId: view.threadId, title: view.title })),
    ).toEqual([{ kind: "request-opened", threadId: null, title: "Laptop agent" }]);

    // Answered: it no longer waits, and nothing else held it.
    await store.requests.answerPersonQuestion({
      requestId: created.request.id,
      expectedRevision: (await store.requests.revision(created.request.id))!,
      resolvedBy: f.userId,
      response: { kind: "form", answers: { a: ["The early one"] } },
    });
    expect(await store.requests.get(created.request.id)).toMatchObject({ status: "fulfilled" });
    expect(await waiting()).toEqual([]);
    expect(await pendingCount()).toBe(0);

    // An ask holds quiet work open for a day; past that the work closes and the ask expires.
    const quiet = await ask({ originatingConnectionId: connectionId }, "Which seat?");
    const idle = (hours: number) =>
      closeAgentWork(database, {
        connectionIds: [connectionId],
        reason: "idle",
        idleAt: new Date(Date.now() + hours * 60 * 60_000),
      });
    expect((await idle(1)).closed).toEqual([]);
    expect((await idle(25)).closed).toHaveLength(1);
    expect(await store.requests.get(quiet.request.id)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
    // The person's Stop cancels what it asks in its next work.
    await openAgentWork(database, owner);
    const stopped = await ask({ originatingConnectionId: connectionId }, "Which bag?");
    await stopAgent(database, owner);
    expect(await store.requests.get(stopped.request.id)).toMatchObject({
      status: "cancelled",
      cancellationReason: "run-ended",
    });
    expect(await waiting()).toEqual([]);
    expect(await pendingCount()).toBe(0);
  });

  it("lets quiet work close while a command its agent proposed waits on the connection", async ({
    storeFixture,
  }) => {
    const { f, database, connect, ask } = await setup(storeFixture);
    const connectionId = await connect();
    await openAgentWork(database, { userId: f.userId, connectionId });
    const { request } = await ask({ originatingConnectionId: connectionId }, "Update access?");
    // What the Home records for a proposal: the command the person is asked to run.
    await sql`update requests set command = ${JSON.stringify({ type: "connection.update" })}::jsonb
      where id = ${request.id}`.execute(database);
    const closed = await closeAgentWork(database, {
      connectionIds: [connectionId],
      reason: "idle",
      idleAt: new Date(Date.now() + 60 * 60_000),
    });
    // Its held tabs and apps go after the quiet time, not a day later; the proposal still waits.
    expect(closed.closed).toHaveLength(1);
    expect(
      (
        await sql<{ status: string }>`select status from requests where id = ${request.id}`.execute(
          database,
        )
      ).rows,
    ).toEqual([{ status: "pending" }]);
  });

  it("reads an agent's ask, in no task, back for the person it asked only", async ({
    storeFixture,
  }) => {
    const { f, database, store, connect, ask } = await setup(storeFixture);
    const connectionId = await connect();
    await openAgentWork(database, { userId: f.userId, connectionId });
    const { request } = await ask({ originatingConnectionId: connectionId }, "Which flight?");
    const requestId = request.id;
    expect(await store.requests.referenceForOwner({ ownerId: f.userId, requestId })).toMatchObject({
      request: { id: requestId, originatingThreadId: null, originatingConnectionId: connectionId },
    });
    // No task holds it, so no task's read finds it.
    expect(
      await store.requests.referenceForOwner({
        ownerId: f.userId,
        threadId: f.threadId,
        requestId,
      }),
    ).toBeNull();
    expect(
      await resolvePersonalReferences(database, { ownerId: f.userId, ids: [requestId] }),
    ).toEqual([
      expect.objectContaining({
        status: "available",
        kind: "request",
        id: requestId,
        threadId: null,
      }),
    ]);
    // Asked of another person, it is not the owner's to read.
    const other = createId("user");
    await database
      .insertInto("users")
      .values({
        id: other,
        displayName: "Other",
        email: `other-${randomUUID()}@invalid.test`,
        emailVerified: true,
      })
      .execute();
    await database
      .updateTable("requests")
      .set({ requestedBy: other })
      .where("id", "=", requestId)
      .execute();
    expect(await store.requests.referenceForOwner({ ownerId: f.userId, requestId })).toBeNull();
    expect(
      await resolvePersonalReferences(database, { ownerId: f.userId, ids: [requestId] }),
    ).toEqual([{ id: requestId, status: "unavailable" }]);
    // And the Home reads for its owner alone.
    await expect(
      store.requests.referenceForOwner({ ownerId: other, requestId }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("closes an agent's asks when its access ends", async ({ storeFixture }) => {
    const { f, database, store, connect, ask, waiting, pendingCount } = await setup(storeFixture);
    const connectionId = await connect();
    await openAgentWork(database, { userId: f.userId, connectionId });
    const asked = await ask({ originatingConnectionId: connectionId }, "Which hotel?");
    await closeAgentWork(database, { connectionIds: [connectionId], reason: "expired" });
    expect(await store.requests.get(asked.request.id)).toMatchObject({
      status: "cancelled",
      cancellationReason: "authority-revoked",
    });
    expect(await waiting()).toEqual([]);
    expect(await pendingCount()).toBe(0);
  });

  it("lists, notifies, answers and cancels the Home's own ask with no task", async ({
    storeFixture,
  }) => {
    const { f, database, store, ask, waiting, pendingCount } = await setup(storeFixture);
    const created = await ask({ originatingHomeKey: `home-${randomUUID()}` }, "Allow the backup?");
    expect(created.request).toMatchObject({ status: "pending", originatingThreadId: null });
    expect(await waiting()).toEqual([{ requestId: created.request.id, origin: { kind: "home" } }]);
    expect(await pendingCount()).toBe(1);
    expect(
      (
        await new NotificationStore(database).decide({
          type: "requestChanged",
          requestId: created.request.id,
          kind: "person.question",
          status: "pending",
          opened: true,
          threadId: null,
          runId: null,
        })
      ).map(({ view }) => ({ threadId: view.threadId, title: view.title })),
    ).toEqual([{ threadId: null, title: "Opensteer" }]);
    await store.requests.answerPersonQuestion({
      requestId: created.request.id,
      expectedRevision: (await store.requests.revision(created.request.id))!,
      resolvedBy: f.userId,
      response: { kind: "external", value: { decision: "declined" } },
    });
    expect(await waiting()).toEqual([]);

    const cancelled = await ask({ originatingHomeKey: `home-${randomUUID()}` }, "Allow again?");
    expect(
      await commitPersonalMutation(database, (tx) =>
        cancelPending(tx, {
          requestIds: [cancelled.request.id],
          reason: "resource-deleted",
          resolvedAt: new Date(),
        }),
      ),
    ).toEqual([cancelled.request.id]);
    expect(await store.requests.get(cancelled.request.id)).toMatchObject({
      status: "cancelled",
      originatingThreadId: null,
    });
    expect(await waiting()).toEqual([]);
    expect(await pendingCount()).toBe(0);
  });

  it("asks the Home's owner, with no task, when a schedule they enabled needs approval", async ({
    storeFixture,
  }) => {
    const { f, database, store, waiting, pendingCount } = await setup(storeFixture);
    const deploymentId = `dep-${randomUUID()}`;
    const { pluginId } = await publishTestPlugin(database, {
      ownerId: f.userId,
      threadId: null,
      runId: null,
      name: "Reports",
      publishKey: `reports-${randomUUID()}`,
      pageSource: null,
      sandbox: {
        deploymentId,
        buildId: `build-${deploymentId}`,
        sourceCommit: "0".repeat(40),
        sourceRef: `deployments/${deploymentId}/source.json`,
        hasPage: false,
      },
    });
    await configurePluginSchedule(database, f.userId, { kind: "person" }, pluginId, "daily", true);
    // A schedule carried over from approval-required browser schedules: each firing asks first.
    await database
      .updateTable("pluginScheduleAuthority")
      .set({ modeCeiling: "approval-required" })
      .where("pluginId", "=", pluginId)
      .execute();
    const firing = (id: string) => ({
      id,
      pluginId,
      schedule: "daily",
      deploymentId,
      tool: "report",
      input: {},
    });

    expect(await admitPluginSchedule(database, f.userId, firing("run-1"))).toBe("wait");
    const execution = await database
      .selectFrom("pluginExecutions")
      .select(["threadId", "requestId", "state"])
      .where("id", "=", "schedule:run-1")
      .executeTakeFirstOrThrow();
    expect(execution).toMatchObject({ threadId: null, state: "waiting" });
    const requestId = execution.requestId as RequestId;
    expect(await store.requests.get(requestId)).toMatchObject({
      kind: "plugin.approval",
      status: "pending",
      originatingThreadId: null,
      originatingHomeKey: "schedule:run-1",
    });
    expect(await waiting()).toEqual([{ requestId, origin: { kind: "home" } }]);
    expect(await admitPluginSchedule(database, f.userId, firing("run-1"))).toBe("wait");

    await store.requests.settlePluginRequest({
      requestId,
      resolvedBy: f.userId,
      decision: "fulfilled",
    });
    expect(await admitPluginSchedule(database, f.userId, firing("run-1"))).toBe("run");
    expect(
      await database
        .selectFrom("pluginExecutions")
        .select(["threadId", "state"])
        .where("id", "=", "schedule:run-1")
        .executeTakeFirstOrThrow(),
    ).toEqual({ threadId: null, state: "running" });
    expect(await waiting()).toEqual([]);
    expect(await pendingCount()).toBe(0);
  });
});
