import { ShellSessionIdSchema } from "@opensteer/protocol";
import { endShellSession, reserveShellSession } from "./machine-store.js";
import { expect } from "vitest";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { withDatabaseOperationSignal } from "./operation-budget.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";
import { createDatabase } from "./connection.js";
import { ownTestDatabaseProducer } from "./test-database.test-support.js";
import { sql } from "kysely";
import { createHash, randomUUID } from "node:crypto";
import {
  everythingAgentGrant,
  AgentConnectionIdSchema,
  AgentGrantSchema,
  createId,
  personalNoticeLifetimeMs,
  type AgentGrant,
} from "@opensteer/core";
import {
  admitAgentOperation,
  decideAgentOperation,
  handOffAgentOperation,
  settleAgentOperation,
  openAgentWork,
  reserveAgentDeviceHold,
  settleAgentDeviceHold,
  resumeAgent,
  stopAgent,
} from "./agent-work-store.js";
import {
  beginCommandAttempt,
  recoverCommandAttempts,
  settleCommandAttempt,
} from "./command-attempts.js";
import { connectionAttempts, requestExpiredCleanups } from "./connection-disconnect.js";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import { getSelfDeviceId } from "./device-inventory-store.js";
import { seedDevice } from "./device-approvals.test-support.js";
import { liveAgentConnection } from "./resource-access.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const day = 24 * 60 * 60_000;

describeStore("connected agent authentication lifecycle", (it) => {
  it("expires several access notices together and keeps the newer ones", async ({
    storeFixture,
  }) => {
    const { userId } = await storeFixture.createRunFixture("access-notice-expiry");
    const { database } = storeFixture;
    let now = Date.now();
    const connections = new AgentConnectionStore(database, () => new Date(now));
    const add = async () =>
      (
        await connections.createToken({
          userId,
          connectionId: createId("agentConnection"),
          label: "Helper",
          accessMode: "auto",
          grant: everythingAgentGrant,
          tokenHash: hash(randomUUID()),
        })
      ).connection.id;
    await add();
    await add();
    now += personalNoticeLifetimeMs - 1;
    const kept = await add();
    const read = () =>
      database.selectFrom("agentAccessNotices").select("agentConnectionId").execute();
    expect(await read()).toHaveLength(3);
    now++;
    const newest = await add();
    expect((await read()).map((row) => row.agentConnectionId).sort()).toEqual(
      [kept, newest].sort(),
    );
  });

  it("connects with a browser of its own once an earlier notice has expired", async ({
    storeFixture,
  }) => {
    const { userId } = await storeFixture.createRunFixture("access-notice-browser");
    const { database } = storeFixture;
    const homeRunnerId = await storeFixture.enrollBrowserRunner(userId, "Mac");
    let now = Date.now();
    const connections = new AgentConnectionStore(database, () => new Date(now));
    const common = {
      userId,
      label: "Helper",
      accessMode: "auto",
      grant: AgentGrantSchema.parse({ scope: "selected", tasks: false, resources: [] }),
      newBrowser: { homeRunnerId },
    } as const;
    const token = async () =>
      (
        await connections.createToken({
          ...common,
          connectionId: createId("agentConnection"),
          tokenHash: hash(randomUUID()),
        })
      ).connection.id;
    const notices = async () =>
      (await database.selectFrom("agentAccessNotices").select("agentConnectionId").execute()).map(
        (row) => row.agentConnectionId,
      );
    await token();
    now += personalNoticeLifetimeMs;
    const second = await token();
    expect(await notices()).toEqual([second]);
    now += personalNoticeLifetimeMs;
    const third = await connections.create({
      ...common,
      clientName: "Helper",
      resource: "http://localhost/mcp",
    });
    expect(await notices()).toEqual([third.id]);
  });

  it.for([
    {
      label: "OpenCode",
      shown: "OpenCode",
      first: "OpenCode’s browser",
      numbered: "OpenCode’s browser",
    },
    {
      label: '  J\u200B"ames  ',
      shown: "J'ames",
      first: 'J"ames’s browser',
      numbered: 'J"ames’s browser',
    },
    {
      label: "x".repeat(109) + "🦊",
      shown: "x".repeat(25) + "…",
      first: "x".repeat(109) + "’s browser",
      numbered: "x".repeat(108) + "’s browser",
    },
  ])(
    "names simultaneous dedicated browsers for $label",
    async ({ label, shown, first, numbered }, { storeFixture }) => {
      const names = [first, numbered + " 2"];
      const { userId } = await storeFixture.createRunFixture("agent-browser-names");
      const homeRunnerId = await storeFixture.enrollBrowserRunner(userId, "Mac");
      const connections = new AgentConnectionStore(storeFixture.database);
      const make = () =>
        connections.createToken({
          userId,
          label,
          connectionId: createId("agentConnection"),
          tokenHash: hash(randomUUID()),
          accessMode: "auto",
          grant: { scope: "selected", tasks: false, resources: [] },
          newBrowser: { homeRunnerId },
        });
      await Promise.all([make(), make()]);
      const list = () => storeFixture.store.listBrowserProfiles(userId);
      expect((await list()).map((profile) => profile.name).sort()).toEqual(names);
      const notices = await storeFixture.database
        .selectFrom("agentAccessNotices")
        .select("body")
        .execute();
      const body = `“${shown}” can now use its own browser`;
      expect(notices.map((notice) => notice.body)).toEqual([body, body]);
      const personal = await storeFixture.store.createBrowserProfile({
        ownerId: userId,
        homeRunnerId,
        name: numbered + " 3",
        idempotencyKey: randomUUID(),
      });
      await make();
      const profiles = await list();
      expect(profiles.find(({ id }) => id === personal.id)?.name).toBe(personal.name);
      expect(profiles.map((profile) => profile.name).sort()).toEqual(
        [...names, personal.name, numbered + " 4"].sort(),
      );
    },
  );

  it("keeps no connection that does not say what it was given", async ({ storeFixture }) => {
    const { userId } = await storeFixture.createRunFixture("connection-no-grant");
    await expect(
      sql`insert into agent_connections (id, user_id, label, client_name, access_mode, resource, expires_at)
        values (${`mcn_${randomUUID()}`}, ${userId}, 'Agent', 'Agent', 'auto', 'opensteer:mcp/any', now())`.execute(
        storeFixture.database,
      ),
    ).rejects.toThrow(/null value in column "grant"/u);
  });

  it("saves a grant as it is sent: a list left out means what a grant says by that", async ({
    storeFixture,
  }) => {
    const { userId } = await storeFixture.createRunFixture("connection-grant");
    const { database } = storeFixture;
    const mac = createId("device");
    await seedDevice(database, { id: mac, ownerUserId: userId, name: "Mac" });
    const connections = new AgentConnectionStore(database);
    const calendar = { kind: "plugin", target: { kind: "installed", pluginId: "calendar" } };
    const grant = (terms: object, files?: string[]): AgentGrant =>
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: true,
        resources: [{ ...calendar, ...terms }],
        ...(files ? { files } : {}),
      });
    const account = { accountId: "acc_private", access: "read", tools: ["list"] };
    const limited = { access: "read", tools: ["list", "save"], accounts: [account] };
    const created = await connections.create({
      userId,
      label: "Calendar",
      clientName: "Calendar",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: grant(limited, [mac]),
    });
    await connections.connect(created.id, { accessHash: `hash-${created.id}` });
    let revision = 1;
    const save = async (sent: AgentGrant) => {
      const { connection, narrowed } = await connections.update(userId, {
        connectionId: created.id,
        expectedRevision: revision,
        grant: sent,
      });
      revision = connection.grantRevision!;
      const [stored] = await connections.list(userId, { ids: [created.id] });
      expect(stored!.grant).toEqual(sent);
      return narrowed;
    };
    // The last computer's files taken away.
    expect(await save(grant(limited))).toBe(true);
    // Read-only with chosen tools, then wider with the same ones.
    expect(await save(grant({ ...limited, access: "read-write", accounts: undefined }))).toBe(
      false,
    );
    // All tools again.
    expect(await save(grant({ access: "read-write" }))).toBe(false);
    // Limited anew, and from there every account and every tool at once.
    expect(await save(grant({ ...limited, access: "read-write" }))).toBe(true);
    expect(await save(grant({ access: "read-write" }))).toBe(false);
  });
  it("cancels a blocked last-used update and returns its database checkout", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.createRunFixture("connection-auth-cancel");
    const { database } = await ownTestDatabaseProducer(storeFixture.databaseUrl, async () => {
      const database = createDatabase({
        connectionString: storeFixture.databaseUrl,
        maxConnections: 1,
      });
      return { database, close: () => database.destroy() };
    });
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: f.userId,
      label: "Cancellation test",
      clientName: "Test",
      accessMode: "approval-required",
      grant: everythingAgentGrant,
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await connections.connect(connection.id, { accessHash: "test-hash" });
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const blocker = storeFixture.database.transaction().execute(async (tx) => {
      await tx
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", connection.id)
        .forUpdate()
        .execute();
      locked.resolve();
      await withTimeout(release.promise, 3000, {
        timeoutError: () => new Error("Authentication blocker was not released"),
      });
    });
    void blocker.catch(locked.reject);
    let authenticating: Promise<unknown> | undefined;
    try {
      await withTimeout(locked.promise, 1000, {
        timeoutError: () => new Error("Connection row was not locked"),
      });
      authenticating = withDatabaseOperationSignal(AbortSignal.timeout(100), Date.now() + 100, () =>
        connections.authenticate("test-hash"),
      );
      await expect(
        withTimeout(authenticating, 1000, {
          timeoutError: () =>
            new Error("Authentication ignored cancellation while its row was locked"),
        }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(
        (
          await withTimeout(sql`select 1 as alive`.execute(database), 500, {
            timeoutError: () => new Error("Cancelled authentication retained the only checkout"),
          })
        ).rows,
      ).toEqual([{ alive: 1 }]);
    } finally {
      release.resolve();
      await withTimeout(Promise.all([blocker, authenticating?.catch(() => undefined)]), 1000, {
        timeoutError: () => new Error("Authentication did not release its database checkout"),
      });
    }
    await expect(
      withTimeout(connections.authenticate("test-hash"), 1000, {
        timeoutError: () => new Error("Authentication did not recover after cancellation"),
      }),
    ).resolves.toMatchObject({
      id: connection.id,
    });
  });

  async function signedIn(storeFixture: StoreFixture) {
    const f = await storeFixture.createRunFixture(`tokens-${crypto.randomUUID()}`);
    let now = Date.now();
    const connections = new AgentConnectionStore(storeFixture.database, () => new Date(now));
    const connection = await connections.create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "approval-required",
      grant: everythingAgentGrant,
      resource: "http://localhost/mcp",
      clientFingerprint: hash("client"),
    });
    return {
      ...f,
      connections,
      connection,
      database: storeFixture.database,
      advance: (milliseconds: number) => {
        now += milliseconds;
      },
      now: () => new Date(now),
      refresh: (presented: string, successor: string) =>
        connections.refresh({
          presentedHash: hash(presented),
          clientFingerprint: hash("client"),
          resource: "http://localhost/mcp",
          successor: { accessHash: hash(`a:${successor}`), refreshHash: hash(`r:${successor}`) },
        }),
    };
  }

  async function stoppedWork(storeFixture: StoreFixture) {
    const { database, userId, connection, connections, advance } = await signedIn(storeFixture);
    await connections.connect(connection.id, { accessHash: hash(randomUUID()) });
    const owner = { userId, connectionId: connection.id };
    const begin = async (connectionId: string = connection.id) => {
      const attempt = await beginCommandAttempt(database, {
        requestedBy: userId,
        callerKey: `connection:${connectionId}`,
        connectionId,
        type: "machine.revoke",
        idempotencyKey: randomUUID(),
      });
      if (attempt.kind !== "begun") throw new Error("Expected a new command");
      return attempt.id;
    };
    const stop = async () => {
      const { stoppedAt } = await stopAgent(database, owner);
      if (!stoppedAt) throw new Error("Expected a Stop");
      return stoppedAt;
    };
    const read = async () => (await connections.list(userId, { ids: [connection.id] }))[0]!;
    return {
      ...owner,
      database,
      begin,
      stop,
      read,
      advance,
      connections,
      resume: () => resumeAgent(database, owner),
      end: (id: string) => settleCommandAttempt(database, id, "done"),
    };
  }

  it("keeps the ordinary Disconnect statement independent of a person's Stop", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    const statements: string[] = [];
    const recorded = f.database.withPlugin({
      transformQuery({ node, queryId }) {
        statements.push(f.database.getExecutor().compileQuery(node, queryId).sql);
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    await f.begin();
    expect(await connectionAttempts(recorded, f.connectionId)).toEqual([]);
    const stoppedAt = await f.stop();
    expect(await connectionAttempts(recorded, f.connectionId)).toEqual([]);

    expect(statements).toHaveLength(2);
    expect(statements[1]).toBe(statements[0]);
    // Identical statements could still filter on the stored Stop in both reads.
    expect(statements[1]).not.toMatch(/\bstopped_at\b/iu);

    // The running command counts for Stop while no Disconnect cleanup is due.
    expect(await connectionAttempts(f.database, f.connectionId, { stoppedAt })).toMatchObject([
      { terminalEvidenceAt: null },
    ]);
  });

  it("waits for terminal evidence through a change of clock and a Home restart", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    await f.begin();
    const stoppedAt = await f.stop();
    expect(await f.read()).toMatchObject({
      state: "active",
      stoppedAt: stoppedAt.toISOString(),
      stopPending: true,
    });
    f.advance(10 * day);
    expect((await f.read()).stopPending).toBe(true);
    const restarted = new AgentConnectionStore(f.database);
    const notices: string[] = [];
    await restarted.watchStop(f.userId, f.connectionId, stoppedAt);
    await restarted.publishFinishedStops((user) => notices.push(user));
    expect(notices).toEqual([]);
    expect(await recoverCommandAttempts(f.database)).toEqual({ recovered: 1 });
    await restarted.publishFinishedStops((user) => notices.push(user));
    await restarted.publishFinishedStops((user) => notices.push(user));
    expect(notices).toEqual([f.userId]);
    expect((await f.read()).stopPending).toBe(false);
  });

  it("ignores a personal message waiting in a stopped agent's task", async ({ storeFixture }) => {
    const f = await stoppedWork(storeFixture);
    const { threadId } = await storeFixture.createRunFixture("queued-message");
    await f.database
      .updateTable("threads")
      .set({ originConnectionId: f.connectionId })
      .where("id", "=", threadId)
      .execute();
    await f.stop();
    const queued = await storeFixture.store.enqueueThreadInput({
      threadId,
      requestedBy: f.userId,
      policy: "queue",
      source: { kind: "human" },
      content: [{ type: "text", text: "Continue" }],
      idempotencyKey: randomUUID(),
    });
    expect(queued.run).toBeNull();
    expect((await f.read()).stopPending).toBe(false);
  });

  async function personalTurn(storeFixture: StoreFixture) {
    const f = await stoppedWork(storeFixture);
    const task = await storeFixture.startRunFixture("personal-turn");
    const { runId, threadId } = task;
    await f.database
      .updateTable("threads")
      .set({ originConnectionId: f.connectionId })
      .where("id", "=", threadId)
      .execute();
    const startedAt = new Date(Date.now() - 8 * day);
    await f.database
      .updateTable("runs")
      .set({ createdAt: startedAt })
      .where("id", "=", runId)
      .execute();
    await f.database
      .updateTable("runAttempts")
      .set({ startedAt, firstEventAt: startedAt })
      .where("runId", "=", runId)
      .execute();
    const finish = async (endedAt: Date, confirmed = false) => {
      await f.database
        .updateTable("runs")
        .set({ status: "completed", completedAt: endedAt })
        .where("id", "=", runId)
        .execute();
      await f.database
        .updateTable("runAttempts")
        .set({
          endedAt,
          outcome: "completed",
          terminalEvidenceAt: confirmed ? endedAt : null,
        })
        .where("runId", "=", runId)
        .execute();
    };
    const shell = async (at: Date) => {
      const sessionId = ShellSessionIdSchema.parse(`shs_${randomUUID()}`);
      await reserveShellSession(f.database, {
        sessionId,
        callerMachineName: "Desk",
        callerRunnerId: task.runnerId,
        policyRevision: 1,
        requestedBy: f.userId,
        runId,
        runnerId: task.runnerId,
        startedAt: at,
        threadId,
        threadTitle: task.thread.title,
      });
      return sessionId;
    };
    return { ...f, runId, threadId, finish, shell };
  }

  it("waits for an earlier Run handed to the Runner between Stop and the task sweep", async ({
    storeFixture,
  }) => {
    const f = await personalTurn(storeFixture);
    const stop = await f.stop();
    const handedOff = new Date(stop.getTime() + 100);
    await f.database
      .updateTable("runAttempts")
      .set({
        startedAt: handedOff,
        firstEventAt: handedOff,
      })
      .where("runId", "=", f.runId)
      .execute();
    expect((await f.read()).stopPending).toBe(true);
    await f.finish(new Date(handedOff.getTime() + 100), true);
    expect((await f.read()).stopPending).toBe(false);
  });

  it("counts the end of last week's personal Run in an agent-created task", async ({
    storeFixture,
  }) => {
    const f = await personalTurn(storeFixture);
    await f.finish(new Date(Date.now() - 7 * day));
    await f.stop();
    expect((await f.read()).stopPending).toBe(false);
  });

  it("waits on an unconfirmed personal Run and on lost contact until terminal proof", async ({
    storeFixture,
  }) => {
    const f = await personalTurn(storeFixture);
    await f.finish(new Date());
    await f.database
      .updateTable("threads")
      .set({ unconfirmedStopRunId: f.runId })
      .where("id", "=", f.threadId)
      .execute();
    await f.stop();
    expect((await f.read()).stopPending).toBe(true);
    await f.database
      .updateTable("threads")
      .set({ unconfirmedStopRunId: null })
      .where("id", "=", f.threadId)
      .execute();
    await f.database
      .updateTable("runAttempts")
      .set({ contactLostAt: new Date() })
      .where("runId", "=", f.runId)
      .execute();
    expect((await f.read()).stopPending).toBe(true);
    await f.database
      .updateTable("runAttempts")
      .set({ terminalEvidenceAt: new Date() })
      .where("runId", "=", f.runId)
      .execute();
    expect((await f.read()).stopPending).toBe(false);
  });

  it("waits for a personal shell opened by an earlier Run until the Home ends it", async ({
    storeFixture,
  }) => {
    const f = await personalTurn(storeFixture);
    const stop = await f.stop();
    const sessionId = await f.shell(new Date(stop.getTime() + 100));
    await f.finish(new Date(stop.getTime() + 200), true);
    expect((await f.read()).stopPending).toBe(true);
    await endShellSession(f.database, {
      sessionId,
      reason: "run-ended",
      endedAt: new Date(stop.getTime() + 300),
    });
    expect((await f.read()).stopPending).toBe(false);
  });

  it("waits for terminal evidence even when the Home has closed a connected shell", async ({
    storeFixture,
  }) => {
    const f = await personalTurn(storeFixture);
    await f.database
      .updateTable("runs")
      .set({ connectionId: f.connectionId })
      .where("id", "=", f.runId)
      .execute();
    const sessionId = await f.shell(new Date());
    await f.stop();
    await f.finish(new Date(), true);
    await endShellSession(f.database, { sessionId, reason: "run-ended" });
    expect((await f.read()).stopPending).toBe(true);
    await f.database
      .updateTable("machineAccessSessions")
      .set({ terminalEvidenceAt: new Date() })
      .where("id", "=", sessionId)
      .execute();
    expect((await f.read()).stopPending).toBe(false);
  });

  it("waits for a plugin that outlives the person's Run in an agent-created task", async ({
    storeFixture,
  }) => {
    const f = await personalTurn(storeFixture);
    const id = randomUUID();
    await f.database
      .insertInto("pluginExecutions")
      .values({
        id,
        ownerUserId: f.userId,
        threadId: f.threadId,
        runId: f.runId,
        occurrenceId: null,
        watchActivationId: null,
        caller: "run",
        mode: "automatic",
        state: "running",
        requestId: null,
        interactionId: null,
        handoff: false,
        result: null,
        reason: null,
      })
      .execute();
    await f.stop();
    await f.finish(new Date(), true);
    expect((await f.read()).stopPending).toBe(true);
    await f.database
      .updateTable("pluginExecutions")
      .set({ terminalEvidenceAt: new Date() })
      .where("id", "=", id)
      .execute();
    expect((await f.read()).stopPending).toBe(false);
  });

  for (const parent of ["firing", "watch"] as const) {
    it(`waits for a plugin after its stopped ${parent} has ended`, async ({ storeFixture }) => {
      const f = await stoppedWork(storeFixture);
      const task = await storeFixture.startRunFixture("stopping-" + parent);
      const { database, connectionId } = f;
      const { threadId, runnerId, runnerBootId } = task;
      const witness = {
        connectionId,
        admittedGrantRevision: 1,
        admittedAccessMode: "auto" as const,
      };
      const firing =
        parent === "firing" ? await storeFixture.startTriggerOccurrence(task, "stopping") : null;
      const triggerId =
        firing?.triggerId ??
        (
          await storeFixture.triggers.create({
            actorThreadId: null,
            anchorThreadId: threadId,
            createdBy: f.userId,
            idempotencyKey: "watch",
            name: "Watch",
            source: { kind: "watch" },
            script: { interpreter: null, text: "void 0" },
          })
        ).trigger.id;
      await database
        .updateTable("triggers")
        .set({ originConnectionId: connectionId })
        .where("id", "=", triggerId)
        .execute();
      const watch = firing
        ? null
        : await database
            .updateTable("triggerWatchActivations")
            .set({ ...witness, runnerId, runnerBootId, observed: "running" })
            .where("triggerId", "=", triggerId)
            .returning("id")
            .executeTakeFirstOrThrow();
      if (firing)
        await database
          .updateTable("triggerOccurrences")
          .set(witness)
          .where("id", "=", firing.id)
          .execute();
      const id = randomUUID();
      await database
        .insertInto("pluginExecutions")
        .values({
          id,
          ownerUserId: f.userId,
          threadId,
          runId: null,
          occurrenceId: firing?.id ?? null,
          watchActivationId: watch?.id ?? null,
          caller: parent,
          mode: "automatic",
          state: "running",
          requestId: null,
          interactionId: null,
          handoff: false,
          result: null,
          reason: null,
        })
        .execute();
      await f.stop();
      if (firing)
        await database
          .updateTable("triggerOccurrences")
          .set({ status: "succeeded", terminalEvidenceAt: new Date(), error: null })
          .where("id", "=", firing.id)
          .execute();
      if (watch)
        await database
          .updateTable("triggerWatchActivations")
          .set({ observed: "stopped", terminalEvidenceAt: new Date() })
          .where("id", "=", watch.id)
          .execute();
      expect((await f.read()).stopPending).toBe(true);
      await database
        .updateTable("pluginExecutions")
        .set({ terminalEvidenceAt: new Date() })
        .where("id", "=", id)
        .execute();
      expect((await f.read()).stopPending).toBe(false);
    });
  }

  it("keeps a lost Run pending until there is terminal evidence for that attempt", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    const task = await storeFixture.startRunFixture("lost-attempt");
    await f.database
      .updateTable("runs")
      .set({ connectionId: f.connectionId })
      .where("id", "=", task.runId)
      .execute();
    await f.database
      .updateTable("runAttempts")
      .set({ connectionId: f.connectionId, admittedGrantRevision: 1, contactLostAt: new Date() })
      .where("runId", "=", task.runId)
      .execute();
    await f.stop();
    expect((await f.read()).stopPending).toBe(true);
    await f.database
      .updateTable("runAttempts")
      .set({ terminalEvidenceAt: new Date() })
      .where("runId", "=", task.runId)
      .execute();
    expect((await f.read()).stopPending).toBe(false);
  });

  it("waits for a device hold until the Home releases it or records its loss", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    const work = await openAgentWork(f.database, f);
    const id = `${f.connectionId}:hold`;
    await reserveAgentDeviceHold(f.database, {
      id,
      userId: f.userId,
      connectionId: f.connectionId,
      generation: work.generation,
      deviceName: "Desk",
      homeProcessId: randomUUID(),
    });
    await f.stop();
    expect((await f.read()).stopPending).toBe(true);
    await settleAgentDeviceHold(f.database, id, "unknown");
    expect((await f.read()).stopPending).toBe(false);
  });

  it("leaves a scheduled plugin waiting for approval out of the work that is ending", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    const id = randomUUID();
    await f.database
      .insertInto("pluginExecutions")
      .values({
        id,
        ownerUserId: f.userId,
        connectionId: f.connectionId,
        scheduledRunId: randomUUID(),
        scheduledVersion: 1,
        threadId: null,
        runId: null,
        occurrenceId: null,
        watchActivationId: null,
        caller: "schedule",
        mode: "ask",
        state: "waiting",
        requestId: null,
        interactionId: "permission",
        handoff: false,
        engineUnsent: true,
        result: null,
        reason: null,
      })
      .execute();
    await f.stop();
    expect((await f.read()).stopPending).toBe(false);
  });

  it("checks an hour of pending work quickly at first and then twice a minute", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    await f.begin();
    const stoppedAt = await f.stop();
    const start = stoppedAt.getTime();
    let now = start;
    const restart = async () => {
      const store = new AgentConnectionStore(f.database, () => new Date(now));
      await store.watchStop(f.userId, f.connectionId, stoppedAt);
      return store;
    };
    let store = await restart();
    let checks = 0;
    while (now < start + 3_600_000) {
      const next = await store.nextMaintenance(new Date(now + 30_000));
      const step = now < start + 30_000 ? 1000 : 30_000;
      expect(next?.getTime()).toBe(now + step);
      now += step;
      await store.publishFinishedStops(() => {
        throw new Error("Still awaiting the command");
      });
      checks++;
      if (now === start + 60_000) store = await restart();
    }
    expect(checks).toBe(149);
    expect((await f.read()).stopPending).toBe(true);
  });

  it("counts a plugin stopped with its parent, leaving an independent Stop alone", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    const { pluginId } = await publishTestPlugin(f.database, {
      ownerId: f.userId,
      name: "Helper",
      originConnectionId: f.connectionId,
      publishKey: randomUUID(),
      pages: { sha256: "a".repeat(64), sizeBytes: 12 },
      pageSource: "pages",
    });
    await f.connections.bindPlugin({
      userId: f.userId,
      pluginId,
      subject: { kind: "connection", agentConnectionId: f.connectionId },
      connection: { grant: everythingAgentGrant, accessMode: "approval-required" },
      widening: "parent-delegation",
    });
    const child = await f.database
      .selectFrom("agentConnections")
      .select("id")
      .where("pluginId", "=", pluginId)
      .where("parentConnectionId", "=", f.connectionId)
      .executeTakeFirstOrThrow();
    const command = await f.begin(child.id);
    await f.stop();
    expect((await f.read()).stopPending).toBe(true);
    await f.resume();
    await stopAgent(f.database, {
      userId: f.userId,
      connectionId: AgentConnectionIdSchema.parse(child.id),
    });
    await f.stop();
    expect((await f.read()).stopPending).toBe(false);
    await f.end(command);
  });

  it("announces one finish when two commands end together and none for an idle Stop", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    const notices: string[] = [];
    const check = () => f.connections.publishFinishedStops((user) => notices.push(user));
    const watch = async () => f.connections.watchStop(f.userId, f.connectionId, await f.stop());
    await watch();
    expect((await f.read()).stopPending).toBe(false);
    await check();
    expect(notices).toEqual([]);
    await f.resume();
    const commands = await Promise.all([f.begin(), f.begin(), f.begin()]);
    await watch();
    await f.end(commands[0]!);
    await check();
    expect(notices).toEqual([]);
    await Promise.all(commands.slice(1).map(f.end));
    await Promise.all([check(), check()]);
    await check();
    expect(notices).toEqual([f.userId]);
    expect((await f.read()).stopPending).toBe(false);
  });

  it("drops a resumed Stop and waits only for work begun before the next Stop", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    const notices: string[] = [];
    const check = () => f.connections.publishFinishedStops((user) => notices.push(user));
    const previous = await f.begin();
    await f.connections.watchStop(f.userId, f.connectionId, await f.stop());
    expect((await f.read()).stopPending).toBe(true);
    await expect(openAgentWork(f.database, f)).rejects.toMatchObject({ reason: "agent-stopped" });
    expect(await f.resume()).toEqual({ resumed: true });
    const fresh = await openAgentWork(f.database, f);
    expect(fresh.connectionId).toBe(f.connectionId);
    const current = await f.begin();
    await f.end(previous);
    const prior = await f.database
      .selectFrom("commandAttempts")
      .select("state")
      .where("id", "=", previous)
      .executeTakeFirstOrThrow();
    expect(prior.state).toBe("done");
    await check();
    expect(notices).toEqual([]);
    expect((await f.read()).stoppedAt).toBeNull();
    const second = await f.stop();
    await f.connections.watchStop(f.userId, f.connectionId, second);
    expect((await f.read()).stopPending).toBe(true);
    // A later row in the ledger is outside this Stop.
    const later = await f.begin();
    await f.database
      .updateTable("commandAttempts")
      .set({ startedAt: new Date(second.getTime() + 1000) })
      .where("id", "=", later)
      .execute();
    await f.end(current);
    await check();
    expect((await f.read()).stopPending).toBe(false);
    expect(notices).toEqual([f.userId]);
  });

  it("leaves the person's own turn alone but waits for a Run in an agent-created task", async ({
    storeFixture,
  }) => {
    const f = await stoppedWork(storeFixture);
    const personal = await storeFixture.startRunFixture("personal-message");
    await f.stop();
    expect((await f.read()).stopPending).toBe(false);
    await f.resume();
    await f.database
      .updateTable("threads")
      .set({ originConnectionId: f.connectionId })
      .where("id", "=", personal.threadId)
      .execute();
    await f.stop();
    expect((await f.read()).stopPending).toBe(true);
  });

  it("never lists or admits an approval the agent did not finish, and leaves no entry after its window", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    expect(await t.connections.list(t.userId)).toEqual([]);
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toEqual([]);
    await expect(
      liveAgentConnection(t.database, t.userId, t.connection.id, { acting: false }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    // Its sign-in window passes: maintenance ends it with no entry for the person.
    t.advance(10 * 60_000 + 1);
    expect(await t.connections.connect(t.connection.id, { accessHash: hash("late") })).toBe(false);
    await requestExpiredCleanups(t.database, t.now());
    expect(
      await t.database
        .selectFrom("agentConnections")
        .select(["removedAt", "cleanupReason", "connectedAt"])
        .where("id", "=", t.connection.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ removedAt: t.now(), cleanupReason: "expired", connectedAt: null });
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toEqual([]);
  });

  it("connects once, rotates its refresh token, and gives a retry the same successor for 30 seconds", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    expect(
      await t.connections.connect(t.connection.id, {
        accessHash: hash("a:0"),
        refreshHash: hash("r:0"),
      }),
    ).toBe(true);
    expect(await t.connections.connect(t.connection.id, { accessHash: hash("again") })).toBe(false);
    expect(await t.connections.list(t.userId)).toMatchObject([
      { id: t.connection.id, state: "active", connectedAt: t.now().toISOString() },
    ]);
    // The access token lasts an hour; the connection does not end with it.
    t.advance(60 * 60_000 + 1);
    expect(await t.connections.authenticate(hash("a:0"))).toBeNull();
    await expect(
      liveAgentConnection(t.database, t.userId, t.connection.id, { acting: false }),
    ).resolves.toMatchObject({ agentConnectionId: t.connection.id });
    expect(await t.refresh("r:0", "1")).toEqual({ kind: "rotated" });
    expect(await t.connections.authenticate(hash("a:1"))).toMatchObject({ id: t.connection.id });
    // The agent lost the answer and asks again: the same successor, nothing revoked.
    t.advance(29_000);
    expect(await t.refresh("r:0", "1")).toEqual({ kind: "retried" });
    expect(await t.connections.authenticate(hash("a:1"))).toMatchObject({ id: t.connection.id });
    // Its successor used, the old token is reuse no matter how soon.
    expect(await t.refresh("r:1", "2")).toEqual({ kind: "rotated" });
    expect(await t.refresh("r:1", "2")).toEqual({ kind: "retried" });
    expect(await t.connections.authenticate(hash("a:2"))).toMatchObject({ id: t.connection.id });
    expect(await t.refresh("r:0", "1")).toEqual({
      kind: "reused",
      userId: t.userId,
      connectionId: t.connection.id,
    });
    // An unknown token, or a known one from another client, refreshes nothing.
    expect(await t.refresh("r:never", "x")).toEqual({ kind: "invalid" });
  });

  it("revokes on a reused refresh token exactly as the person's Disconnect does, with its record", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    await t.connections.connect(t.connection.id, {
      accessHash: hash("a:0"),
      refreshHash: hash("r:0"),
    });
    expect(await t.refresh("r:0", "1")).toEqual({ kind: "rotated" });
    const before = await t.database
      .selectFrom("agentConnections")
      .select("grantRevision")
      .where("id", "=", t.connection.id)
      .executeTakeFirstOrThrow();
    // Outside the retry window, the token just exchanged is reuse even before its successor is.
    t.advance(30_001);
    expect(await t.refresh("r:0", "1")).toMatchObject({ kind: "reused" });
    expect(
      await t.database
        .selectFrom("agentConnections")
        .select([
          "revokedAt",
          "revokedCause",
          "grantRevision",
          "cleanupReason",
          "cleanupRequestedAt",
          "cleanupCompletedAt",
          "bridgeEndedBy",
        ])
        .where("id", "=", t.connection.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      revokedAt: t.now(),
      revokedCause: "token-reuse",
      grantRevision: before.grantRevision + 1,
      cleanupReason: "revoked",
      cleanupRequestedAt: t.now(),
      cleanupCompletedAt: null,
      bridgeEndedBy: null,
    });
    // No token of it is kept, and none works.
    expect(
      await t.database
        .selectFrom("agentConnectionTokens")
        .select("tokenHash")
        .where("connectionId", "=", t.connection.id)
        .execute(),
    ).toEqual([]);
    expect(await t.connections.authenticate(hash("a:1"))).toBeNull();
    expect(await t.refresh("r:1", "2")).toEqual({ kind: "invalid" });
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toMatchObject([
      { id: t.connection.id, state: "stopped", revokedCause: "token-reuse" },
    ]);
    // The person's own Disconnect of another connection records its cause as theirs.
    const other = await t.connections.create({
      userId: t.userId,
      label: "Other",
      clientName: "Other",
      accessMode: "approval-required",
      grant: everythingAgentGrant,
      resource: "http://localhost/mcp",
    });
    await t.connections.connect(other.id, { accessHash: hash("other") });
    expect(await t.connections.revoke(t.userId, other.id)).toBe(true);
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toContainEqual(
      expect.objectContaining({ id: other.id, revokedCause: "person" }),
    );
  });

  it("moves its idle deadline on use at most every five minutes, and ends it after 90 days unused", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    await t.connections.connect(t.connection.id, {
      accessHash: hash("a:0"),
      refreshHash: hash("r:0"),
    });
    const row = () =>
      t.database
        .selectFrom("agentConnections")
        .select(["lastUsedAt", "expiresAt"])
        .where("id", "=", t.connection.id)
        .executeTakeFirstOrThrow();
    const connectedAt = t.now();
    expect(await row()).toEqual({
      lastUsedAt: null,
      expiresAt: new Date(connectedAt.getTime() + 90 * day),
    });
    await t.connections.authenticate(hash("a:0"));
    const first = t.now();
    expect(await row()).toEqual({
      lastUsedAt: first,
      expiresAt: new Date(first.getTime() + 90 * day),
    });
    // Within five minutes a use writes nothing.
    t.advance(4 * 60_000);
    await t.connections.authenticate(hash("a:0"));
    expect(await row()).toEqual({
      lastUsedAt: first,
      expiresAt: new Date(first.getTime() + 90 * day),
    });
    t.advance(60_000);
    await t.connections.authenticate(hash("a:0"));
    expect(await row()).toEqual({
      lastUsedAt: t.now(),
      expiresAt: new Date(t.now().getTime() + 90 * day),
    });
    // Unused for 90 days: it ends, and its refresh token with it.
    t.advance(90 * day + 1);
    expect(await t.refresh("r:0", "1")).toEqual({ kind: "invalid" });
    expect(await t.connections.list(t.userId)).toEqual([]);
    await requestExpiredCleanups(t.database, t.now());
    expect(await t.connections.list(t.userId, { includeRevoked: true })).toMatchObject([
      { id: t.connection.id, state: "stopped" },
    ]);
    expect(
      await t.database
        .selectFrom("agentConnectionTokens")
        .select("tokenHash")
        .where("connectionId", "=", t.connection.id)
        .execute(),
    ).toEqual([]);
  });

  it("reports firstUse once across simultaneous first authentications and never again after the write window", async ({
    storeFixture,
  }) => {
    const t = await signedIn(storeFixture);
    await t.connections.connect(t.connection.id, {
      accessHash: hash("a:0"),
      refreshHash: hash("r:0"),
    });
    const [first, second] = await Promise.all([
      t.connections.authenticate(hash("a:0")),
      t.connections.authenticate(hash("a:0")),
    ]);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect([first?.firstUse === true, second?.firstUse === true].filter(Boolean)).toHaveLength(1);

    // Within the five-minute write window: never reports firstUse again.
    t.advance(4 * 60_000);
    expect((await t.connections.authenticate(hash("a:0")))?.firstUse).toBeUndefined();

    // After the five-minute write window (when lastUsedAt writes again): still never firstUse.
    t.advance(60_000);
    const refreshed = await t.connections.authenticate(hash("a:0"));
    expect(refreshed?.lastUsedAt).toBe(t.now().toISOString());
    expect(refreshed?.firstUse).toBeUndefined();
  });
});

describeStore("changing a grant with covering resources", (it) => {
  async function fixture(storeFixture: StoreFixture) {
    const f = await storeFixture.startRunFixture(`grant-change-${randomUUID().slice(0, 8)}`);
    const { database } = storeFixture;
    const mac = (await getSelfDeviceId(database, f.runnerId))!;
    const otherMac = createId("device");
    await seedDevice(database, { id: otherMac, ownerUserId: f.userId, name: "Other Mac" });
    const profile = (
      await database
        .insertInto("browserProfiles")
        .values({
          archivedAt: null,
          id: createId("browserProfile"),
          name: "Work",
          ownerId: f.userId,
          homeRunnerId: f.runnerId,
          purpose: "person",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const connections = new AgentConnectionStore(database);
    const grant = (...resources: readonly unknown[]) =>
      ({ scope: "selected", tasks: false, resources }) as AgentGrant;
    const created = await connections.create({
      userId: f.userId,
      label: "Covering",
      clientName: "Covering",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: grant({ kind: "device", deviceId: mac }),
    });
    await connections.connect(created.id, { accessHash: `hash-${created.id}` });
    const row = async () =>
      database
        .selectFrom("agentConnections")
        .select([
          "grantRevision",
          "cleanupReason",
          "cleanupMinimumGrantRevision",
          "cleanupMaximumMode",
        ])
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow();
    const update = async (next: AgentGrant) =>
      connections.update(f.userId, {
        connectionId: created.id,
        expectedRevision: (await row()).grantRevision,
        grant: next,
      });
    // One direct operation in the profile the Mac covers, admitted at the grant as it stood.
    const work = await openAgentWork(database, { userId: f.userId, connectionId: created.id });
    const target = { kind: "browser-profile", profileId: profile } as const;
    const { operation } = await admitAgentOperation(database, {
      userId: f.userId,
      agentConnectionId: created.id,
      generation: work.generation,
      operationKey: `op-${randomUUID()}`,
      tool: "browser_use",
      argumentDigest: "digest",
      target: { grant: target, name: "Work", device: null },
      grantTarget: target,
      targetGeneration: null,
      grantRevision: (await row()).grantRevision,
      mode: "full-access",
      effect: "write",
      calls: "await page.goto('https://example.com')",
      agentReason: null,
    });
    const attempts = async () =>
      (await connectionAttempts(database, created.id)).map(({ kind, id }) => `${kind}:${id}`);
    return {
      f,
      database,
      mac,
      otherMac,
      profile,
      grant,
      update,
      row,
      attempts,
      operation,
      id: created.id,
    };
  }

  it("waits for a handed-off direct operation until the executor settles it", async ({
    storeFixture,
  }) => {
    const { f, database, operation, id } = await fixture(storeFixture);
    const connections = new AgentConnectionStore(database);
    const reviewed = await decideAgentOperation(database, operation, { by: "full-access" });
    const running = await handOffAgentOperation(database, {
      userId: f.userId,
      agentConnectionId: id,
      generation: operation.generation,
      reviewed,
    });
    expect(running?.state).toBe("handed-off");
    const { stoppedAt } = await stopAgent(database, { userId: f.userId, connectionId: id });
    const options = { ids: [id] };
    expect((await connections.list(f.userId, options))[0]?.stopPending).toBe(true);
    // A plugin can settle its direct operation before the startup sweep reaches this Stop.
    await settleAgentOperation(database, operation.id, "unknown", null);
    const restarted = new AgentConnectionStore(database);
    await restarted.watchStop(f.userId, id, stoppedAt!);
    expect((await restarted.list(f.userId, options))[0]?.stopPending).toBe(false);
  });

  it("widening with a covering resource bumps the revision and stops nothing", async ({
    storeFixture,
  }) => {
    const { mac, otherMac, profile, grant, update, row, attempts } = await fixture(storeFixture);
    const before = await row();
    await expect(
      update(
        grant({ kind: "device", deviceId: mac }, { kind: "guest-browser", deviceId: otherMac }),
      ),
    ).resolves.toMatchObject({ narrowed: false });
    expect(await row()).toEqual({ ...before, grantRevision: before.grantRevision + 1 });
    expect(await attempts()).toEqual([]);
    // Named things replaced by the resource that covers them on that Mac: nothing withdrawn.
    await update(grant({ kind: "browser-profile", profileId: profile }));
    const named = await row();
    await expect(update(grant({ kind: "device", deviceId: mac }))).resolves.toMatchObject({
      narrowed: false,
    });
    expect((await row()).cleanupMinimumGrantRevision).toBe(named.cleanupMinimumGrantRevision);
  });

  it("removing a covering resource narrows: the floor moves, its work is in the Disconnect set, and what is named stays", async ({
    storeFixture,
  }) => {
    const { f, database, mac, otherMac, profile, grant, update, row, attempts, operation, id } =
      await fixture(storeFixture);
    // Another Mac's Guest browser goes; the Mac that covers the profile stays: the floor moves
    // and the operation admitted before it is in the set, but the work's profile is still
    // covered, so the agent's open work is not closed.
    await update(
      grant({ kind: "device", deviceId: mac }, { kind: "guest-browser", deviceId: otherMac }),
    );
    const widened = await row();
    await expect(update(grant({ kind: "device", deviceId: mac }))).resolves.toMatchObject({
      narrowed: true,
    });
    expect(await row()).toEqual({
      grantRevision: widened.grantRevision + 1,
      cleanupReason: "narrowed",
      cleanupMinimumGrantRevision: widened.grantRevision + 1,
      cleanupMaximumMode: "full-access",
    });
    expect(await attempts()).toEqual([`operation:${operation.id}`]);

    // The whole Mac replaced by the profile it covered, named: its apps, its Guest browser and
    // its shell go, so it narrows; the profile is named, so the open work stays out of the set.
    await update(grant({ kind: "browser-profile", profileId: profile }));
    expect((await row()).cleanupReason).toBe("narrowed");
    expect(await attempts()).toEqual([`operation:${operation.id}`]);
    const held = (await liveAgentConnection(database, f.userId, id, { acting: false })).grant;
    expect(held).toEqual(grant({ kind: "browser-profile", profileId: profile }));

    // And with nothing covering or naming the profile, the open work in it is closed too.
    await update(grant({ kind: "device-apps", deviceId: mac }));
    expect((await attempts()).sort()).toEqual(
      [`operation:${operation.id}`, `agent-work:${id}`].sort(),
    );
  });
});

describeStore("the modes a connection may hold", (it) => {
  const refused = {
    code: "bad_request",
    reason: "connection-mode-unavailable",
    message: "A connected agent can be Supervised, Auto or Full access.",
  };

  it("never gives a connected agent Auto-accept edits, at consent or on an edit", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.createRunFixture("connection-modes");
    const { database } = storeFixture;
    const connections = new AgentConnectionStore(database);
    const consent = {
      userId: f.userId,
      label: "Modes",
      clientName: "Modes",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    } as const;
    const count = async () =>
      (
        await database
          .selectFrom("agentConnections")
          .select(sql<number>`count(*)::integer`.as("count"))
          .where("userId", "=", f.userId)
          .executeTakeFirstOrThrow()
      ).count;
    const before = await count();
    await expect(
      connections.create({ ...consent, accessMode: "auto-accept-edits" }),
    ).rejects.toMatchObject(refused);
    expect(await count()).toBe(before);

    const created = await connections.create({ ...consent, accessMode: "approval-required" });
    await connections.connect(created.id, { accessHash: `hash-${created.id}` });
    const row = () =>
      database
        .selectFrom("agentConnections")
        .select(["accessMode", "grantRevision", "cleanupReason"])
        .where("id", "=", created.id)
        .executeTakeFirstOrThrow();
    const held = await row();
    await expect(
      connections.update(f.userId, {
        connectionId: created.id,
        expectedRevision: held.grantRevision,
        accessMode: "auto-accept-edits",
      }),
    ).rejects.toMatchObject(refused);
    expect(await row()).toEqual(held);
    // Each mode it may hold is still given.
    for (const accessMode of ["auto", "full-access", "approval-required"] as const) {
      await connections.update(f.userId, {
        connectionId: created.id,
        expectedRevision: (await row()).grantRevision,
        accessMode,
      });
      expect((await row()).accessMode).toBe(accessMode);
    }
  });

  it("lets a chat hold Auto-accept edits: the tasks it starts edit files without asking", async ({
    storeFixture,
  }) => {
    const { configured, fixture } = await storeFixture.createChannelDeliveryFixture("chat-modes", {
      bridge: false,
    });
    const connections = new AgentConnectionStore(storeFixture.database);
    const chat = await connections.createBridge({
      userId: fixture.userId,
      accountId: configured.account.id,
      senders: "owner",
      accessMode: "auto-accept-edits",
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    expect(chat.accessMode).toBe("auto-accept-edits");
    const edited = await connections.update(fixture.userId, {
      connectionId: chat.id,
      expectedRevision: chat.grantRevision!,
      accessMode: "auto",
    });
    expect(edited.connection.accessMode).toBe("auto");
    await expect(
      connections.update(fixture.userId, {
        connectionId: chat.id,
        expectedRevision: edited.connection.grantRevision!,
        accessMode: "auto-accept-edits",
      }),
    ).resolves.toMatchObject({ connection: { accessMode: "auto-accept-edits" } });
  });
});
