import { MachineAccessPolicyViewSchema } from "@opensteer/protocol";
import { createHash, randomUUID } from "node:crypto";
import {
  createId,
  DeviceIdSchema,
  HarnessIdSchema,
  type AgentGrant,
  type EnvironmentId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { deviceAccess, machineAccessPolicyDefault } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { connectionAttempts } from "./connection-disconnect.js";
import { assertThreadCaller } from "./thread-caller.js";
import { admitLineageExecution, lineageExecutionStanding } from "./execution-authority.js";
import { startPersonalQueuedRunFixture } from "./personal-run-fixture.test-support.js";
import {
  admitCommand,
  admitExecution,
  admitExecutionComputer,
  assertSendEligible,
  authorizeTarget,
  commandSubject,
  connectionIsWaiting,
  delegatingConnectionStanding,
  liveDelegatingConnection,
  readConnectionRowStanding,
} from "./resource-access.js";
import { personalComputerGrant } from "./runner-store.js";
import {
  describeStore,
  enrollTestRunner,
  testContinuationIdentity,
  testModelSelection,
  testReadyHarnessCatalog,
  type StoreFixture,
} from "./store.integration.test-support.js";
import { TASKS_ON_EVERY_COMPUTER_SQL } from "./tasks-on-every-computer-migration.js";
import { voiceHistories } from "./voice-store.js";

describeStore("a task runs on its own environment's computer", (it) => {
  /** The Home's fixture, and one more computer of the person's that runs tasks. */
  async function laptop(storeFixture: StoreFixture, suffix = randomUUID().slice(0, 8)) {
    const { store, database, enablePersonalRemoteAccess } = storeFixture;
    const home = await storeFixture.createRunFixture(`home-${suffix}`);
    await enablePersonalRemoteAccess();
    const runnerId = createId("runner");
    const environmentId = createId("environment");
    await enrollTestRunner(store, {
      allowedModules: personalComputerGrant,
      createdBy: home.userId,
      environmentId,
      name: `Laptop ${suffix}`,
      runnerId,
      runnerKind: "local",
      tokenSuffix: `laptop-${suffix}`,
    });
    const harness = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId,
      name: `Laptop engine ${suffix}`,
      stateKind: "isolated",
    });
    await store.recordHarnessCatalogs({
      environmentId,
      catalogs: [testReadyHarnessCatalog(harness.id)],
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    const deviceId = DeviceIdSchema.parse(
      (
        await database
          .selectFrom("deviceDrivers")
          .select("deviceId")
          .where("runnerId", "=", runnerId)
          .where("role", "=", "self")
          .executeTakeFirstOrThrow()
      ).deviceId,
    );
    // A new device starts off with nothing allowed: the person turns it on to run tasks there.
    const added = await database
      .selectFrom("devices")
      .select(["accessPolicy", "accessPolicyRevision"])
      .where("id", "=", deviceId)
      .executeTakeFirstOrThrow();
    await store.updateDeviceAccessPolicy({
      allowDeployment: true,
      deviceId,
      expectedRevision: added.accessPolicyRevision,
      ownerId: home.userId,
      policy: {
        ...MachineAccessPolicyViewSchema.parse(added.accessPolicy),
        use: true,
        reach: "owner",
        commands: true,
        agents: true,
      },
    });
    const createTask = (key: string, createdBy: UserId = home.userId) =>
      store.createThread({
        createdBy,
        environmentId,
        harnessInstanceId: harness.id,
        modelSelection: testModelSelection,
        idempotencyKey: `laptop-task-${key}`,
        title: `Laptop task ${key}`,
      });
    const queue = async (threadId: Awaited<ReturnType<typeof createTask>>["thread"]["id"]) => {
      const queued = await store.enqueueThreadInput({
        requestedBy: home.userId,
        threadId,
        content: [{ type: "text", text: "Work here" }],
        source: { kind: "human" },
        policy: "queue",
        idempotencyKey: `laptop-input-${threadId}`,
      });
      if (!queued.run || !queued.command) throw new Error("Expected a queued Run");
      return { run: queued.run, command: queued.command };
    };
    return { home, runnerId, environmentId, deviceId, harness, createTask, queue };
  }

  async function pending(storeFixture: StoreFixture, commandId: string) {
    return (await storeFixture.store.listPendingCommands()).some(
      (command) => command.id === commandId,
    );
  }

  it("binds and runs a task on a connected computer that holds agents", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const computer = await laptop(storeFixture);
    // Listed with the Home as a place tasks run, with its engine accounts.
    const places = await store.listEnvironmentsForUser(computer.home.userId);
    expect(places.map(({ id }) => id).sort()).toEqual(
      [computer.home.environmentId, computer.environmentId].sort(),
    );
    expect(places.find(({ id }) => id === computer.environmentId)?.agentsOn).toBe(true);
    expect(
      (
        await store.listAgentHarnessInstancesForUser(computer.home.userId, {
          environmentId: computer.environmentId,
        })
      ).map(({ id }) => id),
    ).toEqual([computer.harness.id]);

    const { thread } = await computer.createTask("runs");
    expect(thread.environmentId).toBe(computer.environmentId);
    const { run } = await computer.queue(thread.id);
    const started = await startPersonalQueuedRunFixture(store, run.id, "laptop-boot");
    expect(started.run.status).toBe("running");
    const session = await database
      .selectFrom("runs")
      .innerJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
      .select(["runs.environmentId", "providerSessions.runnerId"])
      .where("runs.id", "=", run.id)
      .executeTakeFirstOrThrow();
    expect(session).toEqual({
      environmentId: computer.environmentId,
      runnerId: computer.runnerId,
    });
    // The Run's tools are fenced to the runner it is bound to, on any computer.
    const grant = {
      bindingGeneration: started.bindingGeneration,
      environmentId: computer.environmentId,
      requestedBy: computer.home.userId,
      runId: run.id,
      runnerBootId: "laptop-boot",
      runnerId: computer.runnerId,
      threadId: thread.id,
    };
    await expect(store.assertActiveGrant(grant)).resolves.toBeDefined();
    await expect(
      store.assertActiveGrant({ ...grant, runnerId: computer.home.runnerId }),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("starts fresh Voice history only when the owner replaces a permanently removed computer", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const computer = await laptop(storeFixture);
    const { home } = computer;
    const ownerId = home.userId;
    const previous = {
      ownerId,
      environmentId: computer.environmentId,
      harnessInstanceId: computer.harness.id,
      accessMode: "full-access" as const,
    };
    const first = await store.openVoiceThread(previous);
    await computer.queue(first.threadId);
    const target = {
      ownerId,
      environmentId: home.environmentId,
      harnessInstanceId: home.harnessInstance.id,
      execution: {
        accessModes: ["approval-required"] as const,
        models: testReadyHarnessCatalog(home.harnessInstance.id).models,
      },
    };
    const replace = { ...target, replaceThreadId: first.threadId };
    const refused = { code: "conflict", reason: "voice-configuration-unavailable" };
    const settingsRevision = async () =>
      (
        await database
          .selectFrom("clientSyncState")
          .select("resourceRevisions")
          .executeTakeFirstOrThrow()
      ).resourceRevisions.settings;
    const history = { id: first.threadId, removed: false, createdAt: expect.any(Date) };
    // Even a direct create must roll back if a conversation already holds the owner's slot.
    await expect(
      store.createThread({
        createdBy: ownerId,
        environmentId: computer.environmentId,
        harnessInstanceId: computer.harness.id,
        modelSelection: testModelSelection,
        idempotencyKey: "duplicate-voice",
        purpose: "voice",
        title: "Duplicate",
      }),
    ).rejects.toMatchObject(refused);
    expect(await voiceHistories(database, ownerId)).toEqual([history]);
    expect(await voiceHistories(database, ownerId, true)).toEqual([
      { ...history, environmentId: computer.environmentId },
    ]);
    expect(await voiceHistories(database, createId("user"), true)).toEqual([]);
    expect(await voiceHistories(database, createId("user"))).toEqual([]);
    await expect(store.openVoiceThread(replace)).rejects.toMatchObject(refused);
    const beforeRemoval = await settingsRevision();
    await store.removeDevice(computer.deviceId, ownerId);
    const removedRevision = await settingsRevision();
    expect(removedRevision).not.toBe(beforeRemoval);
    expect(await voiceHistories(database, ownerId)).toEqual([{ ...history, removed: true }]);
    const readMessages = (threadId: typeof first.threadId) =>
      database
        .selectFrom("messages")
        .select(["id", "content"])
        .where("threadId", "=", threadId)
        .orderBy("sequence")
        .execute();
    const saved = await readMessages(first.threadId);
    expect(saved.length).toBeGreaterThan(0);

    // A regular open or a redial cannot move the conversation, even with a stale client.
    await expect(store.openVoiceThread(target)).resolves.toEqual(first);
    await expect(
      store.startVoiceCall({ ...replace, sessionId: randomUUID() }),
    ).rejects.toMatchObject({
      reason: "voice-account-unavailable",
    });
    await expect(
      store.openVoiceThread({ ...replace, ownerId: createId("user") }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      store.openVoiceThread({ ...replace, replaceThreadId: home.threadId }),
    ).rejects.toMatchObject(refused);
    await expect(
      store.openVoiceThread({ ...replace, accessMode: "full-access" }),
    ).rejects.toMatchObject(refused);
    await expect(
      store.openVoiceThread({
        ...replace,
        execution: { ...target.execution, accessModes: ["full-access"] },
      }),
    ).rejects.toMatchObject(refused);
    expect(await settingsRevision()).toBe(removedRevision);

    const attempts = await Promise.allSettled([
      store.openVoiceThread(replace),
      store.openVoiceThread(replace),
    ]);
    expect(attempts.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const fresh = await store.openVoiceThread(target);
    expect(fresh.threadId).not.toBe(first.threadId);
    expect(await settingsRevision()).not.toBe(removedRevision);
    await expect(store.openVoiceThread(replace)).rejects.toMatchObject(refused);
    expect(await voiceHistories(database, ownerId)).toEqual([
      { id: fresh.threadId, removed: false, createdAt: expect.any(Date) },
      { ...history, removed: true },
    ]);
    const selected = await store.getThreadForOwner(fresh.threadId, ownerId);
    expect(selected).toMatchObject({
      accessMode: "approval-required",
      purpose: "voice",
      environmentId: target.environmentId,
      harnessInstanceId: target.harnessInstanceId,
      lineageRootThreadId: fresh.threadId,
      parentThreadId: null,
    });
    const original = await store.getThreadForOwner(first.threadId, ownerId);
    expect(original).toMatchObject({
      accessMode: "full-access",
      environmentId: previous.environmentId,
    });
    expect(selected?.providerSessionId).not.toBe(original?.providerSessionId);
    expect(await readMessages(fresh.threadId)).toEqual([]);
    expect(await readMessages(first.threadId)).toEqual(saved);
    await expect(
      store.startVoiceCall({ ...target, sessionId: randomUUID() }),
    ).resolves.toMatchObject({
      busy: false,
      threadId: fresh.threadId,
    });
  });

  it("refuses a binding from any runner but the task's own computer", async ({ storeFixture }) => {
    const { store } = storeFixture;
    const computer = await laptop(storeFixture);
    const { thread } = await computer.createTask("foreign-binding");
    const { run, command } = await computer.queue(thread.id);
    await store.claimCommand(command.id, "foreign-binding");
    const bind = (runnerId: RunnerId) =>
      store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: computer.harness.id,
        leaseTokenHash: randomUUID(),
        runnerBootId: "foreign-boot",
        runnerId,
        runId: run.id,
        threadId: thread.id,
      });
    // The Home's own computer is not this task's computer.
    await expect(bind(computer.home.runnerId)).rejects.toMatchObject({ code: "conflict" });
    await expect(bind(computer.runnerId)).resolves.toMatchObject({ bindingGeneration: 1 });
  });

  it("refuses a revoked computer and one that is not the person's", async ({ storeFixture }) => {
    const { store } = storeFixture;
    const computer = await laptop(storeFixture);
    // Another person's computer is never one of this person's places.
    const stranger = await store.createUser("Stranger");
    const strangerRunner = createId("runner");
    const strangerEnvironment = createId("environment");
    await enrollTestRunner(store, {
      allowedModules: personalComputerGrant,
      createdBy: stranger,
      environmentId: strangerEnvironment,
      name: "Stranger's laptop",
      runnerId: strangerRunner,
      runnerKind: "local",
      tokenSuffix: `stranger-${randomUUID()}`,
    });
    await expect(
      store.environmentIsAvailableToUser(strangerEnvironment, computer.home.userId),
    ).resolves.toBe(false);
    expect(
      (await store.listEnvironmentsForUser(computer.home.userId)).map(({ id }) => id),
    ).not.toContain(strangerEnvironment);

    const { thread } = await computer.createTask("before-revoke");
    await store.revokeRunner(computer.runnerId, computer.home.userId);
    await expect(
      store.environmentIsAvailableToUser(computer.environmentId, computer.home.userId),
    ).resolves.toBe(false);
    expect((await store.listEnvironmentsForUser(computer.home.userId)).map(({ id }) => id)).toEqual(
      [computer.home.environmentId],
    );
    await expect(computer.createTask("after-revoke")).rejects.toMatchObject({
      code: "forbidden",
    });
    // A message to its task there starts no Run, and says why: its computer was removed.
    await expect(
      store.enqueueThreadInput({
        requestedBy: computer.home.userId,
        threadId: thread.id,
        content: [{ type: "text", text: "After revoke" }],
        source: { kind: "human" },
        policy: "queue",
        idempotencyKey: `after-revoke-${thread.id}`,
      }),
    ).resolves.toMatchObject({
      command: null,
      run: null,
      disposition: "cancelled",
      input: { state: "cancelled", cancelReason: "computer-removed" },
    });
  });

  it("holds a Run and refuses a new task on a computer whose Agents switch is off", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const computer = await laptop(storeFixture);
    const { thread } = await computer.createTask("switch");
    const { run, command } = await computer.queue(thread.id);
    expect(await pending(storeFixture, command.id)).toBe(true);
    const policy = async () =>
      database
        .selectFrom("devices")
        .select(["accessPolicy", "accessPolicyRevision"])
        .where("id", "=", computer.deviceId)
        .executeTakeFirstOrThrow();
    const set = async (agents: boolean) => {
      const current = await policy();
      return store.updateDeviceAccessPolicy({
        allowDeployment: true,
        deviceId: computer.deviceId,
        expectedRevision: current.accessPolicyRevision,
        ownerId: computer.home.userId,
        policy: { ...MachineAccessPolicyViewSchema.parse(current.accessPolicy), agents },
      });
    };
    await expect(set(false)).resolves.toMatchObject({
      outcome: "updated",
      changed: { agents: true },
    });
    expect(deviceAccess((await policy()).accessPolicy).agents).toBe(false);
    // Not offered, and a new task there is refused.
    expect(
      (await store.listEnvironmentsForUser(computer.home.userId)).find(
        ({ id }) => id === computer.environmentId,
      )?.agentsOn,
    ).toBe(false);
    await expect(computer.createTask("switched-off")).rejects.toMatchObject({
      code: "forbidden",
      reason: "device-access-off",
    });
    // The queued Run is held there, not failed.
    expect(await pending(storeFixture, command.id)).toBe(false);
    expect(
      (
        await database
          .selectFrom("runs")
          .select("status")
          .where("id", "=", run.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("queued");
    await set(true);
    expect(await pending(storeFixture, command.id)).toBe(true);
    await expect(computer.createTask("switched-on")).resolves.toBeDefined();
  });

  it("lets a connected agent start work on another computer only where it holds a shell", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const computer = await laptop(storeFixture);
    const connections = new AgentConnectionStore(database);
    const connect = async (grant: AgentGrant) => {
      const connection = await connections.create({
        userId: computer.home.userId,
        label: "Agent",
        clientName: "Agent",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
      });
      await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
      return connection;
    };
    const tasksOnly = await connect({ scope: "selected", tasks: true, resources: [] });
    const laptopShell = await connect({
      scope: "selected",
      tasks: true,
      resources: [{ kind: "device", deviceId: computer.deviceId }],
    });
    const everything = await connect({ scope: "everything" });
    const create = (environmentId: EnvironmentId, harnessInstanceId: string) => ({
      type: "thread.start" as const,
      content: [{ type: "text" as const, text: "Start task" }],
      execution: { harnessInstanceId, modelSelection: testModelSelection },
      environmentId,
      title: "From an agent",
      idempotencyKey: randomUUID(),
    });
    const answer = async (subject: Parameters<typeof admitCommand>[1]["subject"], command: never) =>
      (
        await admitCommand(database, {
          ownerUserId: computer.home.userId,
          subject,
          command,
        })
      ).answer;
    const onLaptop = create(computer.environmentId, computer.harness.id) as never;
    const onHome = create(computer.home.environmentId, computer.home.harnessInstance.id) as never;
    // A selected grant with Tasks starts tasks on the Home's computer only.
    expect(await answer(commandSubject(`connection:${tasksOnly.id}`), onHome)).toBe("now");
    expect(await answer(commandSubject(`connection:${tasksOnly.id}`), onLaptop)).toBe("not_found");
    expect(
      await answer(
        commandSubject(`connection:${tasksOnly.id}`),
        create(createId("environment"), computer.harness.id) as never,
      ),
    ).toBe("not_found");
    // Holding that computer whole, or everything, starts tasks there too; so does the person.
    expect(await answer(commandSubject(`connection:${laptopShell.id}`), onLaptop)).toBe("now");
    expect(await answer(commandSubject(`connection:${everything.id}`), onLaptop)).toBe("now");
    expect(await answer({ kind: "person" }, onLaptop)).toBe("now");

    // Its own task there, made while it held that computer whole: once it no longer does, a
    // message it queues there reads the same way.
    const { thread } = await computer.createTask("agent-message");
    await database
      .updateTable("threads")
      .set({ originConnectionId: tasksOnly.id })
      .where("id", "=", thread.id)
      .execute();
    const message = {
      type: "thread.sendMessage" as const,
      threadId: thread.id,
      content: [{ type: "text" as const, text: "Go" }],
      delivery: "queue" as const,
      idempotencyKey: randomUUID(),
    } as never;
    expect(await answer(commandSubject(`connection:${tasksOnly.id}`), message)).toBe("not_found");
    const persons = (await computer.createTask("person-message")).thread;
    expect(
      await answer(commandSubject(`connection:${everything.id}`), {
        ...(message as object),
        threadId: persons.id,
      } as never),
    ).toBe("now");

    // A message the person queues there for it is cancelled, never run for it there.
    await expect(computer.queue(thread.id)).rejects.toThrow("Expected a queued Run");
    // A Run of its lineage already queued there is refused at its claim, as it stands now.
    const queuedFirst = (await computer.createTask("agent-queued")).thread;
    const { run, command } = await computer.queue(queuedFirst.id);
    await database
      .updateTable("threads")
      .set({ originConnectionId: tasksOnly.id })
      .where("id", "=", queuedFirst.id)
      .execute();
    await database
      .updateTable("runs")
      .set({ connectionId: tasksOnly.id })
      .where("id", "=", run.id)
      .execute();
    expect(await store.claimCommand(command.id, "agent-claim")).toMatchObject({
      terminalFailure: "The connected agent's access ended before this work could be delivered.",
      terminalFailureInput: "seed-input",
    });
    // The same work of a connection that holds that computer starts.
    const held = (await computer.createTask("agent-held")).thread;
    await database
      .updateTable("threads")
      .set({ originConnectionId: laptopShell.id })
      .where("id", "=", held.id)
      .execute();
    const heldRun = await computer.queue(held.id);
    await database
      .updateTable("runs")
      .set({ connectionId: laptopShell.id })
      .where("id", "=", heldRun.run.id)
      .execute();
    const claimed = await store.claimCommand(heldRun.command.id, "agent-claim-held");
    expect(claimed).not.toBeNull();
    expect(claimed).not.toHaveProperty("terminalFailure");

    // The one function, directly.
    const execution = (connectionId: string) =>
      admitExecution(database, {
        ownerUserId: computer.home.userId,
        subject: { kind: "connection", agentConnectionId: connectionId },
      });
    await expect(
      admitExecutionComputer(database, await execution(tasksOnly.id), computer.environmentId),
    ).resolves.toBe(false);
    await expect(
      admitExecutionComputer(database, await execution(tasksOnly.id), computer.home.environmentId),
    ).resolves.toBe(true);
    await expect(
      admitExecutionComputer(database, await execution(laptopShell.id), computer.environmentId),
    ).resolves.toBe(true);
  });

  it("delegates onto another computer only where the work's lineage holds a shell there", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const computer = await laptop(storeFixture);
    const source = await storeFixture.startRunFixture(`delegating-${randomUUID().slice(0, 8)}`);
    const connections = new AgentConnectionStore(database);
    const connect = async (grant: AgentGrant) => {
      const connection = await connections.create({
        userId: source.userId,
        label: "Agent",
        clientName: "Agent",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant,
      });
      await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
      return connection;
    };
    const tasksOnly = await connect({ scope: "selected", tasks: true, resources: [] });
    const everything = await connect({ scope: "everything" });
    const lineage = async (connectionId: string | null) => {
      await database
        .updateTable("threads")
        .set({ originConnectionId: connectionId })
        .where("id", "=", source.thread.id)
        .execute();
      await database
        .updateTable("runs")
        .set({ connectionId })
        .where("id", "=", source.run.id)
        .execute();
    };
    const requestFingerprint = (label: string) => createHash("sha256").update(label).digest("hex");
    const admittedDelegate = (key: string) => {
      const requestId = randomUUID();
      return store.delegateAdmittedThread({
        admission: {
          kind: "agent",
          request: {
            accessMode: "full-access",
            action: "thread.delegate",
            bindingGeneration: source.bindingGeneration,
            environmentId: source.environmentId,
            requestedBy: source.userId,
            requestFingerprint: requestFingerprint(`delegate:${key}`),
            requestId,
            runId: source.run.id,
            runnerBootId: source.runnerBootId,
            runnerId: source.runnerId,
            sourceThreadId: source.thread.id,
          },
        },
        input: {
          accessMode: "full-access",
          createdBy: source.userId,
          environmentId: computer.environmentId,
          harnessInstanceId: computer.harness.id,
          idempotencyKey: `agent:${source.run.id}:${requestId}:delegate`,
          modelSelection: testModelSelection,
          origin: { kind: "run", parentRunId: source.run.id, parentThreadId: source.thread.id },
          task: [{ text: `Child ${key}`, type: "text" }],
          title: `Child ${key}`,
        },
      });
    };
    await lineage(tasksOnly.id);
    await expect(admittedDelegate("selected")).rejects.toMatchObject({
      code: "not_found",
      message: "That item is unavailable.",
    });
    // An `everything` lineage holds that computer, and delegates + messages through full Run
    // admission while preserving declared lock order (including when target has an active Run).
    await lineage(everything.id);
    const admitted = await admitExecution(database, {
      ownerUserId: source.userId,
      subject: { kind: "binding", bindingId: `run:${source.run.id}` },
    });
    await expect(admitExecutionComputer(database, admitted, computer.environmentId)).resolves.toBe(
      true,
    );
    const delegated = await admittedDelegate("everything");
    expect(delegated.wasDuplicate).toBe(false);
    expect(delegated.thread.environmentId).toBe(computer.environmentId);
    // Start the delegated child Run so both threads have active Runs, then message in both
    // directions (guaranteeing sourceRunId > targetRunId in one direction) plus rename and done
    // under connected-agent admission to enforce declared lock order (108 -> 113 -> 120 -> 189 -> 219).
    const childStarted = await startPersonalQueuedRunFixture(
      store,
      delegated.run.id,
      "laptop-child-boot",
    );
    const sendBetween = (
      from: {
        readonly bindingGeneration: number;
        readonly environmentId: EnvironmentId;
        readonly runId: typeof source.run.id;
        readonly runnerBootId: string;
        readonly runnerId: RunnerId;
        readonly threadId: typeof source.thread.id;
      },
      toThreadId: typeof source.thread.id,
      label: string,
    ) => {
      const requestId = randomUUID();
      return store.enqueueAdmittedThreadInput({
        admission: {
          kind: "agent",
          request: {
            accessMode: "full-access",
            action: "thread.message",
            bindingGeneration: from.bindingGeneration,
            environmentId: from.environmentId,
            requestedBy: source.userId,
            requestFingerprint: requestFingerprint(`send:${label}:${requestId}`),
            requestId,
            runId: from.runId,
            runnerBootId: from.runnerBootId,
            runnerId: from.runnerId,
            sourceThreadId: from.threadId,
            targetThreadIds: [toThreadId],
          },
        },
        input: {
          content: [{ text: `Message ${label}`, type: "text" }],
          idempotencyKey: `agent:${from.runId}:${requestId}:message`,
          policy: "queue",
          requestedBy: source.userId,
          source: { kind: "agent", runId: from.runId },
          threadId: toThreadId,
        },
      });
    };
    const parentToChild = await sendBetween(
      {
        bindingGeneration: source.bindingGeneration,
        environmentId: source.environmentId,
        runId: source.run.id,
        runnerBootId: source.runnerBootId,
        runnerId: source.runnerId,
        threadId: source.thread.id,
      },
      delegated.thread.id,
      "parent-to-child",
    );
    expect(parentToChild.wasDuplicate).toBe(false);
    const childToParent = await sendBetween(
      {
        bindingGeneration: childStarted.bindingGeneration,
        environmentId: computer.environmentId,
        runId: delegated.run.id,
        runnerBootId: "laptop-child-boot",
        runnerId: computer.runnerId,
        threadId: delegated.thread.id,
      },
      source.thread.id,
      "child-to-parent",
    );
    expect(childToParent.wasDuplicate).toBe(false);

    const renameRequestId = randomUUID();
    await expect(
      store.renameThread({
        actorRunId: source.run.id,
        admission: {
          accessMode: "full-access",
          action: "thread.write",
          bindingGeneration: source.bindingGeneration,
          environmentId: source.environmentId,
          requestedBy: source.userId,
          requestFingerprint: requestFingerprint(`rename:${renameRequestId}`),
          requestId: renameRequestId,
          runId: source.run.id,
          runnerBootId: source.runnerBootId,
          runnerId: source.runnerId,
          sourceThreadId: source.thread.id,
          targetThreadIds: [delegated.thread.id],
        },
        idempotencyKey: `agent:${source.run.id}:${renameRequestId}:rename`,
        requestedBy: source.userId,
        threadId: delegated.thread.id,
        title: "Renamed by connected agent",
      }),
    ).resolves.toMatchObject({ thread: { title: "Renamed by connected agent" } });

    const doneRequestId = randomUUID();
    await expect(
      store.setThreadDone({
        actorRunId: source.run.id,
        admission: {
          accessMode: "full-access",
          action: "thread.write",
          bindingGeneration: source.bindingGeneration,
          environmentId: source.environmentId,
          requestedBy: source.userId,
          requestFingerprint: requestFingerprint(`done:${doneRequestId}`),
          requestId: doneRequestId,
          runId: source.run.id,
          runnerBootId: source.runnerBootId,
          runnerId: source.runnerId,
          sourceThreadId: source.thread.id,
          targetThreadIds: [delegated.thread.id],
        },
        done: true,
        idempotencyKey: `agent:${source.run.id}:${doneRequestId}:done`,
        requestedBy: source.userId,
        threadId: delegated.thread.id,
      }),
    ).resolves.toMatchObject({ thread: { id: delegated.thread.id } });

    await lineage(null);
    await expect(admittedDelegate("own")).resolves.toMatchObject({ wasDuplicate: false });
  });

  /**
   * A connection that held the laptop whole made a task there; then the person narrowed its grant
   * to Tasks alone. Every path its work could take there must read the narrowed grant.
   */
  async function narrowed(storeFixture: StoreFixture) {
    const { database } = storeFixture;
    const computer = await laptop(storeFixture);
    const connections = new AgentConnectionStore(database);
    const created = await connections.create({
      userId: computer.home.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "device", deviceId: computer.deviceId }],
      },
    });
    await connections.connect(created.id, { accessHash: `hash-${randomUUID()}` });
    const { thread } = await computer.createTask(`narrowed-${randomUUID().slice(0, 8)}`);
    await database
      .updateTable("threads")
      .set({ originConnectionId: created.id })
      .where("id", "=", thread.id)
      .execute();
    const narrow = async () => {
      const row = await database
        .selectFrom("agentConnections")
        .select("grantRevision")
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow();
      const result = await connections.update(computer.home.userId, {
        connectionId: created.id,
        expectedRevision: row.grantRevision,
        grant: { scope: "selected", tasks: true, resources: [] },
      });
      expect(result.narrowed).toBe(true);
    };
    /** A Run queued in the task as the connection's own work. */
    const queuedRun = async () => {
      const queued = await computer.queue(thread.id);
      await database
        .updateTable("runs")
        .set({ connectionId: created.id })
        .where("id", "=", queued.run.id)
        .execute();
      return queued;
    };
    return { ...computer, connectionId: created.id, thread, narrow, queuedRun };
  }

  it("loses an automation's, a watch's and a recovered Run's standing once the computer is narrowed away", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await narrowed(storeFixture);
    const lineage = {
      threadId: f.thread.id,
      userId: f.home.userId,
      agentConnectionId: f.connectionId,
    };
    await expect(lineageExecutionStanding(database, lineage)).resolves.toMatchObject({
      kind: "admitted",
    });
    await expect(admitLineageExecution(database, lineage)).resolves.not.toBeNull();
    await f.narrow();
    // The one standing read every automation tick, webhook, watch and recovery goes through.
    await expect(lineageExecutionStanding(database, lineage)).resolves.toEqual({ kind: "lost" });
    await expect(admitLineageExecution(database, lineage)).resolves.toBeNull();
  });

  it("answers the narrowed connection's automation and steering commands there like nothing", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await narrowed(storeFixture);
    const created = await storeFixture.triggers.create({
      actorThreadId: null,
      anchorThreadId: f.thread.id,
      createdBy: f.home.userId,
      idempotencyKey: `narrowed-automation-${randomUUID()}`,
      name: "On the laptop",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    } as never);
    const triggerId = (created as { trigger: { id: string } }).trigger.id;
    await database
      .updateTable("triggers")
      .set({ originConnectionId: f.connectionId })
      .where("id", "=", triggerId as never)
      .execute();
    const answer = async (command: Record<string, unknown>) =>
      (
        await admitCommand(database, {
          ownerUserId: f.home.userId,
          subject: commandSubject(`connection:${f.connectionId}`),
          command: { idempotencyKey: randomUUID(), ...command } as never,
        })
      ).answer;
    const run = { type: "trigger.run", triggerId };
    const resume = { type: "trigger.status.set", triggerId, status: "active" };
    const steer = {
      type: "thread.sendMessage",
      threadId: f.thread.id,
      content: [{ type: "text", text: "Now" }],
      delivery: "steer",
    };
    const reopen = { type: "thread.done.set", threadId: f.thread.id, done: false };
    for (const command of [run, resume, steer, reopen])
      expect([command.type, await answer(command)]).not.toEqual([command.type, "not_found"]);
    await f.narrow();
    for (const command of [run, resume, steer, reopen])
      expect([command.type, await answer(command)]).toEqual([command.type, "not_found"]);
    // What only takes authority away is never refused by it.
    expect(await answer({ type: "trigger.status.set", triggerId, status: "paused" })).not.toBe(
      "not_found",
    );
  });

  it("refuses the binding of a Run claimed before its computer was narrowed away", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    const f = await narrowed(storeFixture);
    const { run, command } = await f.queuedRun();
    const claimed = await store.claimCommand(command.id, "narrowed-claim");
    expect(claimed).not.toHaveProperty("terminalFailure");
    await f.narrow();
    await expect(
      store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: f.harness.id,
        leaseTokenHash: randomUUID(),
        runnerBootId: "narrowed-boot",
        runnerId: f.runnerId,
        runId: run.id,
        threadId: f.thread.id,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: "Run execution authority is no longer active",
    });
  });

  it("cancels the narrowed connection's queued work there instead of starting it, and stops it", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const f = await narrowed(storeFixture);
    const queued = await f.queuedRun();
    await f.narrow();
    // The Disconnect set takes the queued Run there.
    expect(
      (await connectionAttempts(database, f.connectionId)).some(
        (attempt) => attempt.kind === "run" && attempt.id === queued.run.id,
      ),
    ).toBe(true);
    // Its claim fails it rather than starting it.
    expect(await store.claimCommand(queued.command.id, "narrowed-queued")).toMatchObject({
      terminalFailure: "The connected agent's access ended before this work could be delivered.",
    });
    // A later message in its task is not promoted into a Run for it there.
    await database
      .updateTable("runs")
      .set({ status: "failed", completedAt: new Date() })
      .where("id", "=", queued.run.id)
      .execute();
    const next = await store.enqueueThreadInput({
      requestedBy: f.home.userId,
      threadId: f.thread.id,
      content: [{ type: "text", text: "Again" }],
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey: `narrowed-next-${f.thread.id}`,
    });
    expect(next.run).toBeNull();
  });

  it("refuses the narrowed connection's secrets, request answers and activating task calls there", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const f = await narrowed(storeFixture);
    const created = await storeFixture.triggers.create({
      actorThreadId: null,
      anchorThreadId: f.thread.id,
      createdBy: f.home.userId,
      idempotencyKey: `narrowed-secrets-${randomUUID()}`,
      name: "Secrets on the laptop",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    } as never);
    const triggerId = (created as { trigger: { id: string } }).trigger.id as never;
    await database
      .updateTable("triggers")
      .set({ originConnectionId: f.connectionId })
      .where("id", "=", triggerId)
      .execute();
    // A question its Run on the laptop asked, made while the person's own (then handed to it).
    const asking = (await f.createTask(`narrowed-question-${randomUUID().slice(0, 8)}`)).thread;
    const { run } = await f.queue(asking.id);
    await startPersonalQueuedRunFixture(store, run.id, "narrowed-question-boot");
    const question = await store.requests.create({
      callId: `narrowed-question-${randomUUID()}`,
      kind: "person.question",
      mode: "durable",
      originatingRunId: run.id,
      originatingThreadId: asking.id,
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "Which one?",
        fields: [
          {
            id: "answer",
            prompt: "Which one?",
            choices: [{ label: "This", value: "this" }],
            custom: false,
            multiSelect: false,
            secret: false,
          },
        ],
      },
      requestedBy: f.home.userId,
      requiredActor: "requester",
    } as never);
    await database
      .updateTable("threads")
      .set({ originConnectionId: f.connectionId })
      .where("id", "=", asking.id)
      .execute();
    const answer = async (command: Record<string, unknown>) =>
      (
        await admitCommand(database, {
          ownerUserId: f.home.userId,
          subject: commandSubject(`connection:${f.connectionId}`),
          command: { idempotencyKey: randomUUID(), ...command } as never,
        })
      ).answer;
    const secrets = { type: "trigger.secrets.set", triggerId, set: { TOKEN: "x" } };
    const answered = {
      type: "request.respond",
      requestId: question.request.id,
      response: { kind: "form", values: {} },
    };
    const declined = {
      type: "request.respond",
      requestId: question.request.id,
      response: { kind: "external", value: { decision: "declined" } },
    };
    const setSecret = () =>
      storeFixture.triggers.updateEncryptedSecrets({
        actorConnectionId: f.connectionId,
        actorThreadId: null,
        ownerId: f.home.userId,
        triggerId,
        transform: async () => ({
          changed: true,
          names: ["TOKEN"],
          result: null,
          sealed: { envelope: Buffer.from("sealed"), keyVersion: 1 },
        }),
      });
    const caller = {
      kind: "connection" as const,
      connectionId: f.connectionId,
      userId: f.home.userId,
      accessMode: "full-access" as const,
    };
    const call = (activate: boolean) =>
      database
        .transaction()
        .execute((tx) => assertThreadCaller(tx, caller, { threadId: f.thread.id, activate }));
    for (const command of [secrets, answered, declined])
      expect([command.type, await answer(command)]).not.toEqual([command.type, "not_found"]);
    await expect(setSecret()).resolves.toMatchObject({ changed: true });
    await expect(call(true)).resolves.toBeUndefined();
    const declinedBefore = await answer(declined);

    await f.narrow();
    expect(await answer(secrets)).toBe("not_found");
    expect(await answer(answered)).toBe("not_found");
    // A decline only narrows: it is answered as before.
    expect(await answer(declined)).toBe(declinedBefore);
    // The store's own readmission, for a direct call with the actor connection, reads the same.
    await expect(setSecret()).rejects.toMatchObject({ code: "not_found" });
    // Activating work in its task there is refused; reading it is not.
    await expect(call(true)).rejects.toMatchObject({ code: "not_found" });
    await expect(call(false)).resolves.toBeUndefined();
  });

  it("cancels the person's input waiting in the narrowed connection's task on the dropped computer, and nothing it still holds", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const f = await narrowed(storeFixture);
    // Its task on the Home's computer, which the narrowing leaves it.
    const { thread: atHome } = await store.createThread({
      createdBy: f.home.userId,
      environmentId: f.home.environmentId,
      harnessInstanceId: f.home.harnessInstance.id,
      modelSelection: testModelSelection,
      idempotencyKey: `narrowed-home-${randomUUID()}`,
      title: "At home",
    });
    // The person's message waits behind a Run already queued there.
    const waiting = async (threadId: typeof atHome.id) => {
      await database
        .updateTable("threads")
        .set({ originConnectionId: f.connectionId })
        .where("id", "=", threadId)
        .execute();
      await f.queue(threadId);
      const queued = await store.enqueueThreadInput({
        requestedBy: f.home.userId,
        threadId,
        content: [{ type: "text", text: "Later" }],
        source: { kind: "human" },
        policy: "queue",
        idempotencyKey: `narrowed-waiting-${threadId}`,
      });
      return queued.message.id;
    };
    // A person's input in a connection's task carries that connection (its execution lineage),
    // so the narrowing's own set (`eligible_threads`, by computer) takes it.
    const onLaptop = await waiting(f.thread.id);
    const home = await waiting(atHome.id);
    const inputs = async () =>
      (await connectionAttempts(database, f.connectionId))
        .filter((attempt) => attempt.kind === "input")
        .map((attempt) => attempt.id);
    expect(await inputs()).toEqual([]);
    await f.narrow();
    expect(await inputs()).toEqual([onLaptop]);
    expect(await inputs()).not.toContain(home);
  });

  it("ends a Run's tool authority and lease where its computer no longer runs tasks", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const computer = await laptop(storeFixture);
    const { thread } = await computer.createTask("enrollment-changed");
    const { run } = await computer.queue(thread.id);
    const started = await startPersonalQueuedRunFixture(store, run.id, "enrolled-boot");
    const grant = {
      bindingGeneration: started.bindingGeneration,
      environmentId: computer.environmentId,
      requestedBy: computer.home.userId,
      runId: run.id,
      runnerBootId: "enrolled-boot",
      runnerId: computer.runnerId,
      threadId: thread.id,
    };
    const renew = () =>
      store.renewActiveExecutionBindings({
        activeRunIds: [run.id],
        leaseExpiresAt: new Date(Date.now() + 120_000),
        runnerBootId: "enrolled-boot",
        runnerId: computer.runnerId,
      });
    await expect(store.assertActiveGrant(grant)).resolves.toBeDefined();
    await expect(renew()).resolves.toEqual([run.id]);
    // Its grant no longer holds agents (a restored backup, say): no longer a place tasks run.
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["browser","integrations","messaging","shell"]'::jsonb` })
      .where("id", "=", computer.runnerId)
      .execute();
    await expect(store.assertActiveGrant(grant)).rejects.toMatchObject({ code: "forbidden" });
    await expect(renew()).resolves.toEqual([]);
  });

  it("names the tasks with a Run executing on a computer, which its switch going off stops", async ({
    storeFixture,
  }) => {
    const { store } = storeFixture;
    const computer = await laptop(storeFixture);
    const { thread } = await computer.createTask("executing");
    const { run } = await computer.queue(thread.id);
    const { thread: waiting } = await computer.createTask("queued-only");
    await computer.queue(waiting.id);
    // Queued is held, never stopped: only the Run started there is executing.
    expect(await store.threadsExecutingOnRunner(computer.runnerId)).toEqual([]);
    await startPersonalQueuedRunFixture(store, run.id, "executing-boot");
    expect(await store.threadsExecutingOnRunner(computer.runnerId)).toEqual([
      { threadId: thread.id, requestedBy: computer.home.userId },
    ]);
  });

  it("leaves a Run queued when its computer's Agents switch goes off between listing and claim", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const computer = await laptop(storeFixture);
    const { thread } = await computer.createTask("switch-at-claim");
    const { run, command } = await computer.queue(thread.id);
    expect(await pending(storeFixture, command.id)).toBe(true);
    const current = await database
      .selectFrom("devices")
      .select(["accessPolicy", "accessPolicyRevision"])
      .where("id", "=", computer.deviceId)
      .executeTakeFirstOrThrow();
    await store.updateDeviceAccessPolicy({
      allowDeployment: true,
      deviceId: computer.deviceId,
      expectedRevision: current.accessPolicyRevision,
      ownerId: computer.home.userId,
      policy: { ...MachineAccessPolicyViewSchema.parse(current.accessPolicy), agents: false },
    });
    expect(await store.claimCommand(command.id, "switched-off-claim")).toBeNull();
    expect(await store.claimNextCommand(computer.environmentId, "switched-off-next")).toBeNull();
    expect(
      await database
        .selectFrom("runs")
        .innerJoin("commands", "commands.runId", "runs.id")
        .select(["runs.status", "commands.status as commandStatus"])
        .where("runs.id", "=", run.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "queued", commandStatus: "pending" });
  });

  it("holds an automation's program and its watch on a computer whose Agents switch is off, and runs them once it is on", async ({
    storeFixture,
  }) => {
    const { store, database, triggers } = storeFixture;
    const computer = await laptop(storeFixture);
    const { thread } = await computer.createTask("automation-switch");
    const set = async (agents: boolean) => {
      const current = await database
        .selectFrom("devices")
        .select(["accessPolicy", "accessPolicyRevision"])
        .where("id", "=", computer.deviceId)
        .executeTakeFirstOrThrow();
      await store.updateDeviceAccessPolicy({
        allowDeployment: true,
        deviceId: computer.deviceId,
        expectedRevision: current.accessPolicyRevision,
        ownerId: computer.home.userId,
        policy: { ...MachineAccessPolicyViewSchema.parse(current.accessPolicy), agents },
      });
    };
    await triggers.create({
      actorThreadId: null,
      anchorThreadId: thread.id,
      createdBy: computer.home.userId,
      idempotencyKey: `automation-switch-${randomUUID()}`,
      name: "On the laptop",
      script: { interpreter: null, text: "console.log('ok')" },
      source: {
        kind: "schedule",
        schedule: { at: new Date(Date.now() - 1_000).toISOString(), kind: "at", payload: {} },
      },
    });
    await triggers.create({
      actorThreadId: null,
      anchorThreadId: thread.id,
      createdBy: computer.home.userId,
      idempotencyKey: `watch-switch-${randomUUID()}`,
      name: "Watching on the laptop",
      script: { interpreter: null, text: "setInterval(() => {}, 1000);" },
      source: { kind: "watch" },
    });
    const watches = async () =>
      (
        await triggers.reconcileWatchesForRunner({
          environmentId: computer.environmentId,
          leaseExpiresAt: new Date(Date.now() + 60_000),
          runnerBootId: "automation-switch-boot",
          runnerConnectionGeneration: 1,
          runnerId: computer.runnerId,
        })
      ).activations;
    await set(false);
    // It fires while the switch is off: its program is queued there, held, not failed.
    const [occurrence] = (await triggers.claimDueSchedules(new Date())).occurrences;
    if (!occurrence) throw new Error("Expected the automation to fire");
    expect(await pending(storeFixture, occurrence.commandId)).toBe(false);
    expect(await store.claimCommand(occurrence.commandId, "switched-off-automation")).toBeNull();
    expect(
      await store.claimNextCommand(computer.environmentId, "switched-off-automation-next"),
    ).toBeNull();
    expect(
      await database
        .selectFrom("commands")
        .select("status")
        .where("id", "=", occurrence.commandId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending" });
    // Its watch is still wanted but not run there.
    expect(await watches()).toEqual([]);
    expect(
      await database
        .selectFrom("triggerWatchActivations")
        .select("desired")
        .where("environmentId", "=", computer.environmentId)
        .execute(),
    ).toEqual([{ desired: "active" }]);
    // On again: both run there.
    await set(true);
    expect(await pending(storeFixture, occurrence.commandId)).toBe(true);
    expect(
      (await store.claimCommand(occurrence.commandId, "switched-on-automation"))?.command.type,
    ).toBe("trigger.execute");
    expect(await watches()).toHaveLength(1);
  });

  it("reaches the Home's computer over SSH from a Run on another computer, never on a selected grant", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const computer = await laptop(storeFixture);
    // The Home's own Runner offers a shell, as a real Home does.
    const homeRunner = await database
      .selectFrom("runners")
      .select("moduleDescriptors")
      .where("id", "=", computer.home.runnerId)
      .executeTakeFirstOrThrow();
    await database
      .updateTable("runners")
      .set({
        allowedModules: sql`'["agents","browser","integrations","messaging","shell"]'::jsonb`,
        moduleDescriptors: {
          ...homeRunner.moduleDescriptors,
          shell: {
            hostPublicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHome",
            platform: "linux",
          },
        } as never,
      })
      .where("id", "=", computer.home.runnerId)
      .execute();
    const home = await database
      .selectFrom("devices")
      .select(["id", "accessPolicy"])
      .where("kind", "=", "home")
      .executeTakeFirstOrThrow();
    // Established with the Agent home: owner reach, commands, forwarding, the folder shared.
    expect(home.accessPolicy).toMatchObject({
      reach: "owner",
      commands: true,
      forwarding: true,
      shares: [{ mode: "read-write", path: computer.home.agentHome.path }],
    });
    const reachable = await store.listReachableMachines(computer.home.userId, computer.runnerId);
    expect(reachable.map(({ runnerId }) => runnerId)).toContain(computer.home.runnerId);

    // A selected grant naming the Home's computer whole still holds no shell there.
    const connections = new AgentConnectionStore(database);
    const selected = await connections.create({
      userId: computer.home.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: {
        scope: "selected",
        tasks: true,
        resources: [{ kind: "device", deviceId: DeviceIdSchema.parse(home.id) }],
      },
    });
    await connections.connect(selected.id, { accessHash: `hash-${randomUUID()}` });
    const execution = await admitExecution(database, {
      ownerUserId: computer.home.userId,
      subject: { kind: "connection", agentConnectionId: selected.id },
    });
    expect(authorizeTarget(execution, { kind: "shell", deviceId: home.id })).toBeNull();
  });

  it("moves an existing Home forward: connected computers run tasks and the Home is reachable", async ({
    storeFixture,
  }) => {
    const { store, database, enablePersonalRemoteAccess } = storeFixture;
    const home = await storeFixture.createRunFixture(`migrate-${randomUUID().slice(0, 8)}`);
    await enablePersonalRemoteAccess();
    const runnerId = createId("runner");
    await enrollTestRunner(store, {
      allowedModules: personalComputerGrant,
      createdBy: home.userId,
      environmentId: createId("environment"),
      name: "Old laptop",
      runnerId,
      runnerKind: "local",
      tokenSuffix: `old-laptop-${randomUUID()}`,
    });
    // As a release before this one left them: no agents, and the Home unreachable.
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["browser","integrations","messaging","shell"]'::jsonb` })
      .where("id", "=", runnerId)
      .execute();
    const pendingEnrollment = `ren_${randomUUID()}`;
    await database
      .insertInto("runnerEnrollments")
      .values({
        id: pendingEnrollment,
        name: "Pending laptop",
        tokenHash: `sha256:${randomUUID()}`,
        allowedModules: sql`'["browser","integrations","messaging","shell"]'::jsonb` as never,
        createdBy: home.userId,
        ownerKind: "user",
        ownerUserId: home.userId,
        idempotencyKey: randomUUID(),
        requestFingerprint: `sha256:${randomUUID()}`,
        runnerKind: "local",
        expiresAt: new Date(Date.now() + 60_000),
      } as never)
      .execute();
    const customShare = { mode: "read" as const, path: "/Users/person/Projects" };
    await database
      .updateTable("devices")
      .set({
        accessPolicy: { ...machineAccessPolicyDefault, shares: [customShare] } as never,
      })
      .where("kind", "=", "home")
      .execute();

    await sql.raw(TASKS_ON_EVERY_COMPUTER_SQL).execute(database);

    const modules = async (table: "runners" | "runnerEnrollments", id: string) =>
      [
        ...(
          await database
            .selectFrom(table)
            .select("allowedModules")
            .where("id", "=", id as never)
            .executeTakeFirstOrThrow()
        ).allowedModules,
      ].sort();
    expect(await modules("runners", runnerId)).toEqual([...personalComputerGrant].sort());
    expect(await modules("runnerEnrollments", pendingEnrollment)).toEqual(
      [...personalComputerGrant].sort(),
    );
    // The Home's own Runner keeps its grant.
    expect(await modules("runners", home.runnerId)).toEqual(["agents"]);
    // Existing custom Home shares are preserved alongside the Agent home share.
    expect(
      (
        await database
          .selectFrom("devices")
          .select("accessPolicy")
          .where("kind", "=", "home")
          .executeTakeFirstOrThrow()
      ).accessPolicy,
    ).toMatchObject({
      reach: "owner",
      commands: true,
      forwarding: true,
      shares: [customShare, { mode: "read-write", path: home.agentHome.path }],
    });
    // Again: a Home already open is left as it is, without a new revision.
    const revision = async () =>
      (
        await database
          .selectFrom("devices")
          .select("accessPolicyRevision")
          .where("kind", "=", "home")
          .executeTakeFirstOrThrow()
      ).accessPolicyRevision;
    const before = await revision();
    await sql.raw(TASKS_ON_EVERY_COMPUTER_SQL).execute(database);
    expect(await revision()).toBe(before);
    // A non-POSIX Agent home path never wipes existing custom shares on the Home device.
    await database
      .updateTable("personalSettings")
      .set({ agentHomePath: "C:\\Users\\person\\Opensteer" })
      .where("singletonKey", "=", "personal")
      .execute();
    await database
      .updateTable("devices")
      .set({
        accessPolicy: { ...machineAccessPolicyDefault, shares: [customShare] } as never,
      })
      .where("kind", "=", "home")
      .execute();
    await sql.raw(TASKS_ON_EVERY_COMPUTER_SQL).execute(database);
    expect(
      (
        await database
          .selectFrom("devices")
          .select("accessPolicy")
          .where("kind", "=", "home")
          .executeTakeFirstOrThrow()
      ).accessPolicy,
    ).toMatchObject({
      reach: "owner",
      commands: true,
      forwarding: true,
      shares: [customShare],
    });
    // A command for a task on a computer other than the Home's is insertable now.
    const { rows } = await sql<{ source: string }>`
      select prosrc as source from pg_proc where proname = 'opensteer_enforce_command_execution_authority'
    `.execute(database);
    expect(rows[0]?.source).not.toContain("agent_home_computer_id");
  });

  it("reads a paused chat as waiting whichever computer it is asked about, held or not", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const away = await laptop(storeFixture);
    const chat = await storeFixture.createBridgeFixture(`paused-${randomUUID().slice(0, 8)}`);
    const userId = chat.fixture.userId;
    const connectionId = chat.bridge.id;
    // The Home's own computer, which a chat holds with Tasks; and another of the person's
    // computers, which a chat's grant of tasks alone does not hold.
    const home = { environmentId: chat.fixture.environmentId };
    const elsewhere = { environmentId: away.environmentId };
    const onLaptop = await away.createTask(`paused-${connectionId}`);
    const standing = (computer: typeof home) =>
      readConnectionRowStanding(database, userId, connectionId, false, { acting: false, computer });
    // Live, the computer term decides: held on the Home's computer, not found elsewhere.
    await expect(standing(home)).resolves.toMatchObject({ waiting: false, chat: true });
    await expect(standing(elsewhere)).rejects.toMatchObject({ code: "not_found" });
    await expect(
      delegatingConnectionStanding(database, userId, connectionId, elsewhere),
    ).resolves.toBe("ended");
    await database
      .updateTable("channelAccounts")
      .set({ status: "paused" })
      .where("id", "=", chat.configured.account.id)
      .execute();
    // Paused, it waits, whatever computer it is asked about: never not found, never ended.
    const waits = (refusal: Promise<unknown>) =>
      refusal.then(
        () => false,
        (error: unknown) => connectionIsWaiting(error),
      );
    for (const computer of [home, elsewhere]) {
      await expect(standing(computer)).resolves.toEqual({
        row: undefined,
        waiting: true,
        chat: true,
      });
      await expect(
        delegatingConnectionStanding(database, userId, connectionId, computer),
      ).resolves.toBe("waiting");
      expect(
        await waits(liveDelegatingConnection(database, userId, connectionId, { computer })),
      ).toBe(true);
      expect(
        await waits(
          assertSendEligible(database, userId, connectionId, connectionId, {
            acting: true,
            computer,
          }),
        ),
      ).toBe(true);
      expect(
        await waits(
          admitExecution(database, {
            ownerUserId: userId,
            subject: commandSubject(`connection:${connectionId}`),
            computer,
          }),
        ),
      ).toBe(true);
    }
    for (const threadId of [chat.fixture.threadId, onLaptop.thread.id])
      await expect(
        lineageExecutionStanding(database, { threadId, userId, agentConnectionId: connectionId }),
      ).resolves.toEqual({ kind: "waiting" });
  });
});
