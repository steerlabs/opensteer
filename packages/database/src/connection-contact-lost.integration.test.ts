import { randomUUID } from "node:crypto";
import { createId, DeviceIdSchema } from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { listBrowserStandardCdpLeases } from "./browser-standard-cdp-lease.js";
import { endGrantResource, lockGrantHolders } from "./grant-end.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createBrowserSessionId } from "@opensteer/protocol";
import { personalComputerGrant } from "./runner-store.js";
import { describeStore, enrollTestRunner } from "./store.integration.test-support.js";

/**
 * The enforced lock order reports only what a run happens to execute: this fault needs two or
 * more connection-started attempts still live on one boot at the instant its Runner goes away,
 * which an ordinary integration run rarely has at teardown. This test makes that moment.
 */
describeStore("a Runner that goes away mid-work", (it) => {
  it("marks every connection's live attempt on that boot contact-lost, rows taken in order", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const first = await storeFixture.startRunFixture(`lost-${randomUUID().slice(0, 8)}`);
    const second = await storeFixture.startRunFixture(`lost-${randomUUID().slice(0, 8)}`);
    const connections = new AgentConnectionStore(database);
    const connection = await connections.create({
      userId: first.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
    // Two Runs started by the connection, both still working on the same boot of one Runner.
    const bootId = `boot-${randomUUID()}`;
    const runIds = [first.run.id, second.run.id];
    // Each Run's current attempt, as dispatch makes it.
    for (const runId of [first.run.id, second.run.id])
      if (
        !(await database
          .selectFrom("runAttempts")
          .select("id")
          .where("runId", "=", runId)
          .executeTakeFirst())
      )
        await database
          .insertInto("runAttempts")
          .values({
            id: createId("runAttempt"),
            ordinal: 1,
            reason: "initial",
            runId,
            status: "current",
          })
          .execute();
    await database
      .updateTable("runAttempts")
      .set({
        connectionId: connection.id,
        runnerId: first.runnerId,
        runnerBootId: bootId,
        terminalEvidenceAt: null,
        contactLostAt: null,
      })
      .where("runId", "in", runIds)
      .execute();
    expect(
      await database.selectFrom("runAttempts").select("id").where("runId", "in", runIds).execute(),
    ).toHaveLength(2);
    await store.markConnectionAttemptsContactLost({
      runnerId: first.runnerId,
      runnerBootId: bootId,
    });
    const marked = await database
      .selectFrom("runAttempts")
      .select("contactLostAt")
      .where("runId", "in", runIds)
      .execute();
    expect(marked.map((row) => row.contactLostAt !== null)).toEqual([true, true]);
  });

  it("counts a direct connection as ended whose computer says nothing, and nothing else", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const { userId, runnerId, run } = await storeFixture.startRunFixture(
      `silent-${randomUUID().slice(0, 8)}`,
    );
    const connections = new AgentConnectionStore(database);
    const agent = async (label: string) => {
      const { id } = await connections.create({
        userId,
        label,
        clientName: label,
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant: { scope: "everything" },
      });
      await connections.connect(id, { accessHash: `hash-${randomUUID()}` });
      return id;
    };
    const direct = await agent("Direct");
    const worker = await agent("Worker");
    const profile = await store.createBrowserProfile({
      name: `Silent ${randomUUID().slice(0, 4)}`,
      ownerId: userId,
      homeRunnerId: await storeFixture.enrollBrowserRunner(userId, "Silent"),
      idempotencyKey: randomUUID(),
    });
    const sessionId = createBrowserSessionId();
    await store.createBrowserSession({
      id: sessionId,
      runnerId,
      profileId: null,
      origin: "agent",
      ownerId: userId,
      runtimeId: "browser",
      placementKey: `runner:${runnerId}`,
    });
    await store.transitionBrowserSession({ sessionId, state: "ready" });
    await store.connectionCdpAttempts().open(sessionId, "last-command", {
      connectionId: direct,
      grantRevision: 1,
      mode: "full-access",
      threadId: null,
    });
    // It holds the whole profile there, as only the computer itself can give it back.
    await database
      .updateTable("browserSessions")
      .set({
        profileId: profile.id,
        standardCdpAttempts: sql`standard_cdp_attempts || '{"7": {"exclusiveGeneration": 7}}'::jsonb`,
      })
      .where("id", "=", sessionId)
      .execute();
    // The other one's Run is at work on the same computer, which is just as silent.
    await database
      .updateTable("runs")
      .set({ connectionId: worker })
      .where("id", "=", run.id)
      .execute();
    await database
      .insertInto("runAttempts")
      .values({
        id: createId("runAttempt"),
        ordinal: 2,
        reason: "initial",
        runId: run.id,
        status: "current",
        connectionId: worker,
        runnerId,
        runnerBootId: `boot-${randomUUID()}`,
      } as never)
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    for (const id of [direct, worker]) await connections.revoke(userId, id);
    const stopper = { stop: async () => undefined };
    const states = async () =>
      Object.fromEntries(
        (await connections.list(userId, { includeRevoked: true })).map((row) => [row.id, row]),
      );
    expect((await store.driveConnectionCleanups({ stopper })).settled).toEqual([]);
    const due = await connections.nextMaintenance(new Date(Date.now() + 60_000));
    expect(due!.getTime() - Date.now()).toBeLessThanOrEqual(35_000);
    await database
      .updateTable("agentConnections")
      .set({ cleanupRequestedAt: new Date(Date.now() - 36_000) })
      .where("id", "in", [direct, worker])
      .execute();
    // A Home that has just started has heard no computer yet.
    expect(
      (await store.driveConnectionCleanups({ stopper, listeningSince: Date.now() })).settled,
    ).toEqual([]);
    expect((await store.driveConnectionCleanups({ stopper })).settled).toEqual([direct]);
    const shown = await states();
    expect(shown[direct]).toMatchObject({
      state: "stopped",
      lastActionUncertain: true,
      lastActionUncertainDetail: {
        reason: "Its computer didn’t answer in time. It may finish once that computer is back.",
      },
    });
    expect(shown[worker]).toMatchObject({ state: "stopping" });
    expect(await listBrowserStandardCdpLeases(database, runnerId)).toEqual([
      expect.objectContaining({ profileId: profile.id, generation: 7 }),
    ]);
  });

  it("gives what a further narrowing ends its own time, beside one that still waits", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const { userId } = await storeFixture.startRunFixture(`twice-${randomUUID().slice(0, 8)}`);
    const { id } = await new AgentConnectionStore(database).create({
      userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    const calendar = {
      kind: "device-thing",
      deviceId: DeviceIdSchema.parse(createId("device")),
      thing: "calendar",
    } as const;
    const old = new Date(Date.now() - 60_000);
    await database
      .updateTable("agentConnections")
      .set({
        grant: JSON.stringify({ scope: "selected", tasks: true, resources: [calendar] }),
        cleanupReason: "narrowed",
        cleanupRequestedAt: old,
        cleanupMinimumGrantRevision: 1,
      } as never)
      .where("id", "=", id)
      .execute();
    await database.transaction().execute(async (tx) => {
      await lockGrantHolders(tx, userId);
      await endGrantResource(tx, userId, calendar);
    });
    const row = await database
      .selectFrom("agentConnections")
      .select(["cleanupRequestedAt", "cleanupMinimumGrantRevision"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.cleanupMinimumGrantRevision).toBe(2);
    expect(row.cleanupRequestedAt!.getTime()).toBeGreaterThan(old.getTime() + 30_000);
  });

  it.for(["before", "after"])(
    "Disconnect ends with a computer that was removed %s it, and says what is not known",
    async (when, { storeFixture }) => {
      const { database, store } = storeFixture;
      const { userId } = await storeFixture.startRunFixture(`gone-${randomUUID().slice(0, 8)}`);
      await storeFixture.enablePersonalRemoteAccess();
      const runnerId = createId("runner");
      await enrollTestRunner(store, {
        createdBy: userId,
        environmentId: createId("environment"),
        runnerId,
        runnerKind: "local",
        name: runnerId,
        tokenSuffix: runnerId,
        allowedModules: personalComputerGrant,
        modules: { browser: { runtimeId: "browser", wireVersion: 2 } },
      });
      const connections = new AgentConnectionStore(database);
      const connection = await connections.create({
        userId,
        label: "Agent",
        clientName: "Agent",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant: { scope: "everything" },
      });
      await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
      const sessionId = createBrowserSessionId();
      await store.createBrowserSession({
        id: sessionId,
        runnerId,
        profileId: null,
        origin: "agent",
        ownerId: userId,
        runtimeId: "browser",
        placementKey: `runner:${runnerId}`,
      });
      await store.transitionBrowserSession({ sessionId, state: "ready" });
      await store.connectionCdpAttempts().open(sessionId, "last-command", {
        connectionId: connection.id,
        grantRevision: 1,
        mode: "full-access",
        threadId: null,
      });
      if (when === "before") await store.revokeRunner(runnerId, userId);
      await connections.revoke(userId, connection.id);
      if (when === "after") {
        expect((await store.driveConnectionCleanups()).settled).not.toContain(connection.id);
        await store.revokeRunner(runnerId, userId);
      }
      expect((await store.driveConnectionCleanups()).settled).toContain(connection.id);
      expect(await connections.list(userId, { includeRevoked: true })).toContainEqual(
        expect.objectContaining({ id: connection.id, state: "stopped", lastActionUncertain: true }),
      );
    },
  );

  it("marks standard CDP attempts on both sessions contact-lost at startup", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const f = await storeFixture.startRunFixture(`cdp-${randomUUID().slice(0, 8)}`);
    const runner = await storeFixture.enrollBrowserRunner(
      f.userId,
      `Browser ${randomUUID().slice(0, 4)}`,
    );
    const sessions: string[] = [];
    for (const name of ["One", "Two"]) {
      const profile = await store.createBrowserProfile({
        name: `${name} ${randomUUID().slice(0, 4)}`,
        ownerId: f.userId,
        homeRunnerId: runner,
        idempotencyKey: randomUUID(),
      });
      const id = `bsn_${randomUUID()}`;
      await database
        .insertInto("browserSessions")
        .values({
          id,
          tabGroupId: id,
          origin: "agent",
          profileId: profile.id,
          placementKey: id,
          runnerId: f.runnerId,
          runtimeId: "runtime",
          state: "ready",
          standardCdpAttempts: JSON.stringify({
            [`cdp-${name}`]: { connectionId: "conn_parity" },
          }),
          createdAt: new Date(),
          updatedAt: new Date(),
        } as never)
        .execute();
      sessions.push(id);
    }
    await store.recoverConnectionCdpAttempts();
    const rows = await database
      .selectFrom("browserSessions")
      .select("standardCdpAttempts")
      .where("id", "in", sessions as never)
      .execute();
    expect(rows).toHaveLength(2);
    for (const row of rows)
      for (const witness of Object.values(row.standardCdpAttempts as Record<string, object>))
        expect(witness).toHaveProperty("contactLostAt");
  });
});
