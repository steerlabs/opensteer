import { createId, type RunId, type ThreadId } from "@opensteer/core";
import type { KeptService } from "@opensteer/protocol";
import { sql } from "kysely";
import { expect } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { stopBackgroundWork } from "./background-work-store.js";
import { withDatabaseTransaction } from "./connection.js";
import { holdAfterRestore, settleRestoredWork } from "./deployment-adoption.js";
import {
  forgetServices,
  keepServices,
  keptServices,
  servicesToStop,
} from "./kept-service-store.js";
import { keptServicesMigrationName } from "./kept-services-migration.js";
import { replayMigrations } from "./migration-replay.test-support.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { finalizeRunTransaction } from "./run-finalization.js";
import { threadPathLinks } from "./store-primitives.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";

/** A computer, and a task whose reply has ended there. */
async function computer(fixture: StoreFixture, name: string) {
  const { database, store, startRunFixture } = fixture;
  const { thread, userId, environmentId, runnerId, run } = await startRunFixture(name);
  await commitPersonalMutation(database, (tx) =>
    finalizeRunTransaction(tx, {
      runId: run.id,
      status: "completed",
      source: "runner",
      links: threadPathLinks,
      queuedInputCancellation: "seed-input",
      completedAt: new Date(),
    }),
  );
  await database
    .updateTable("runAttempts")
    .set({ terminalEvidenceAt: new Date() })
    .where("runId", "=", run.id)
    .execute();
  const agents = new AgentConnectionStore(database);
  const service = (serviceName: string, from: { threadId?: ThreadId; runId?: RunId } = {}) => ({
    name: serviceName,
    label: `node in ~/${serviceName}`,
    threadId: thread.id,
    runId: run.id,
    ...from,
  });
  return {
    environmentId,
    runnerId,
    userId,
    thread,
    run,
    agents,
    service,
    list: (services: readonly KeptService[], environmentIds = [environmentId]) =>
      keepServices(database, environmentIds, { environmentId, services }),
    shown: async () =>
      (await keptServices(database, userId)).map((row) => [row.name, row.title, row.stopping]),
    connect: async () =>
      (
        await agents.createToken({
          userId,
          connectionId: `mcn_${crypto.randomUUID()}`,
          label: "Service agent",
          accessMode: "full-access",
          grant: { scope: "everything" },
          tokenHash: crypto.randomUUID(),
        })
      ).connection,
    works: (connectionId: string) =>
      database.updateTable("runs").set({ connectionId }).where("id", "=", run.id).execute(),
    /** The person writes in the same task, `later` than all before. */
    laterRun: async () => {
      const id = createId("run");
      await sql`insert into runs select (jsonb_populate_record(null::runs, to_jsonb(r) ||
        jsonb_build_object('id', ${id}::text, 'run_ordinal', r.run_ordinal + 100,
          'connection_id', null, 'created_at', now() + interval '1 hour'))).*
        from runs r where r.id = ${run.id}`.execute(database);
      return id;
    },
    settled: async (connectionId: string) => {
      expect(await store.driveConnectionCleanups()).toMatchObject({ failures: [] });
      const { cleanupCompletedAt } = await database
        .selectFrom("agentConnections")
        .select("cleanupCompletedAt")
        .where("id", "=", connectionId)
        .executeTakeFirstOrThrow();
      return cleanupCompletedAt !== null;
    },
  };
}

describeStore("Services tasks set up on their computer", (it) => {
  it("keeps the newest list of a computer, and takes none for another", async ({
    storeFixture: fixture,
  }) => {
    const home = await computer(fixture, "services-list");
    await home.list([home.service("site"), home.service("bot")]);
    expect(await home.shown()).toEqual([
      ["bot", home.thread.title, null],
      ["site", home.thread.title, null],
    ]);
    await home.list([], [createId("environment")]);
    expect(await home.shown()).toHaveLength(2);
    // Where more run than a list holds, one that it leaves out may still run.
    const { environmentId } = home;
    const part = { environmentId, services: [home.service("site")], more: true as const };
    await keepServices(fixture.database, [environmentId], part);
    expect(await home.shown()).toHaveLength(2);
    await home.list([{ ...home.service("site"), label: "node in ~/new, port 3000" }]);
    expect(await keptServices(fixture.database, home.userId, home.environmentId)).toEqual([
      expect.objectContaining({ name: "site", label: "node in ~/new, port 3000" }),
    ]);
    expect(await servicesToStop(fixture.database)).toEqual([]);
  });

  it("goes on when its task is Done or what it left running is stopped, and after it is deleted", async ({
    storeFixture: fixture,
  }) => {
    const { database, store } = fixture;
    const home = await computer(fixture, "services-done");
    await home.list([home.service("site")]);
    await stopBackgroundWork(database, { requestedBy: home.userId, threadId: home.thread.id });
    await store.setThreadDone({
      done: true,
      idempotencyKey: "services-done",
      requestedBy: home.userId,
      threadId: home.thread.id,
    });
    expect(await home.shown()).toEqual([["site", home.thread.title, null]]);
    await database
      .updateTable("threads")
      .set({ removedAt: new Date() })
      .where("id", "=", home.thread.id)
      .execute();
    expect(await home.shown()).toEqual([["site", null, null]]);
    // The person still ends it. Its computer says when it has.
    const service = {
      environmentId: home.environmentId,
      threadId: home.thread.id,
      name: "site",
    };
    await store.stopKeptService({ requestedBy: home.userId, service });
    expect(await servicesToStop(database)).toEqual([service]);
    await home.list([home.service("site")]);
    expect(await home.shown()).toEqual([["site", null, "person"]]);
    await home.list([]);
    // Pressed once more, it is as asked.
    await store.stopKeptService({ requestedBy: home.userId, service });
    expect(await servicesToStop(database)).toEqual([]);
  });

  it("ends with the access of an agent that worked in its task, and leaves the person's own alone", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const home = await computer(fixture, "services-agent");
    // On the same computer, from a task no agent ever worked in.
    const own = (await computer(fixture, "services-own")).service("mine");
    const agent = await home.connect();
    await home.works(agent.id);
    const site = home.service("site");
    const after = home.service("after", { runId: await home.laterRun() });
    const order = (name: string) => [
      { environmentId: home.environmentId, threadId: home.thread.id, name },
    ];
    await home.list([site, after, own]);
    await home.agents.revoke(home.userId, agent.id);
    expect(await home.settled(agent.id)).toBe(false);
    expect(await servicesToStop(database)).toEqual(order("site"));
    // Its computer still lists it: the order did not end it.
    await home.list([site, after, own]);
    expect(await home.settled(agent.id)).toBe(false);
    expect(await servicesToStop(database)).toEqual(order("site"));
    // What the person set up there afterwards goes on, and so does what is theirs elsewhere.
    await home.list([after, own]);
    expect(await home.settled(agent.id)).toBe(true);
    const goOn = [
      ["after", "Task services-agent", null],
      ["mine", "Task services-own", null],
    ];
    expect(await home.shown()).toEqual(goOn);

    // Its computer tells of another one only now.
    await home.list([after, home.service("late"), own]);
    expect(await servicesToStop(database)).toEqual(order("late"));
    expect(await home.settled(agent.id)).toBe(false);
    await home.list([after, own]);
    expect(await home.settled(agent.id)).toBe(true);
    expect(await home.shown()).toEqual(goOn);
  });

  it("ends one whose Run nobody knows, whoever wrote in its task since", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const home = await computer(fixture, "services-unknown");
    const agent = await home.connect();
    await home.works(agent.id);
    await home.agents.revoke(home.userId, agent.id);
    expect(await home.settled(agent.id)).toBe(true);
    await home.laterRun();
    // Its computer lost its notes, and still names the task.
    const { runId: _, ...unknown } = home.service("old");
    const { environmentId } = home;
    await keepServices(database, [environmentId], { environmentId, services: [unknown] });
    expect(await home.shown()).toEqual([["old", home.thread.title, "agent-lost"]]);
    expect(await home.settled(agent.id)).toBe(false);
    await home.list([]);
    expect(await home.settled(agent.id)).toBe(true);
  });

  it("holds no agent for what a computer says of a task that never ran there", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const home = await computer(fixture, "services-here");
    const environmentId = createId("environment");
    await database
      .insertInto("executionEnvironments")
      .values({
        id: environmentId,
        name: "Elsewhere",
        kind: "local",
        runnerId: null,
        capabilities: sql`'[]'::jsonb`,
        createdAt: new Date(),
      })
      .execute();
    const agent = await home.connect();
    await home.works(agent.id);
    const claimed = [home.service("claimed")];
    await keepServices(database, [environmentId], { environmentId, services: claimed });
    await home.list([home.service("site")]);
    await home.agents.revoke(home.userId, agent.id);
    expect(await home.settled(agent.id)).toBe(false);
    expect((await servicesToStop(database)).map(({ name }) => name)).toEqual(["site"]);
    await home.list([]);
    expect(await home.settled(agent.id)).toBe(true);
    expect(await home.shown()).toEqual([["claimed", home.thread.title, null]]);
  });

  it("repeats no old order after a restore, and ends nothing of the agents it signs out", async ({
    storeFixture: fixture,
  }) => {
    const { database, store } = fixture;
    const home = await computer(fixture, "services-restored");
    const agent = await home.connect();
    await home.works(agent.id);
    await home.list([home.service("site"), home.service("bot")]);
    await store.stopKeptService({
      requestedBy: home.userId,
      service: { environmentId: home.environmentId, threadId: home.thread.id, name: "site" },
    });
    const now = new Date();
    await settleRestoredWork(database, now);
    await withDatabaseTransaction(database, (tx) => holdAfterRestore(tx, now));
    expect(await servicesToStop(database)).toEqual([]);
    const running = [home.service("site"), home.service("bot")];
    const goOn = [
      ["bot", home.thread.title, null],
      ["site", home.thread.title, null],
    ];
    // Its computer may be back before the Home clears up after the agents, or later.
    await home.list(running);
    expect(await home.settled(agent.id)).toBe(true);
    expect(await home.shown()).toEqual(goOn);
    await home.list([]);
    await home.list(running);
    expect(await home.settled(agent.id)).toBe(true);
    expect(await home.shown()).toEqual(goOn);
    expect(await servicesToStop(database)).toEqual([]);
    // A new agent's services end with it, as ever.
    const next = await home.connect();
    await home.works(next.id);
    await home.agents.revoke(home.userId, next.id);
    expect(await home.settled(next.id)).toBe(false);
    expect((await servicesToStop(database)).map(({ name }) => name)).toEqual(["bot", "site"]);
  });

  it("ends nothing of the agents an earlier version signed out as it restored a Home", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const home = await computer(fixture, "services-restored-earlier");
    const [signedOut, disconnected] = [await home.connect(), await home.connect()];
    await home.works(signedOut.id);
    await home.agents.revoke(home.userId, disconnected.id);
    await database
      .updateTable("agentConnections")
      .set({ revokedAt: new Date() })
      .where("id", "=", signedOut.id)
      .execute();
    await sql`drop table kept_services`.execute(database);
    await replayMigrations(database, keptServicesMigrationName);
    const causes = await database
      .selectFrom("agentConnections")
      .select(["id", "revokedCause"])
      .where("id", "in", [signedOut.id, disconnected.id])
      .execute();
    expect(new Map(causes.map(({ id, revokedCause }) => [id, revokedCause]))).toEqual(
      new Map([
        [signedOut.id, "restored"],
        [disconnected.id, "person"],
      ]),
    );
    await home.list([home.service("site")]);
    expect(await home.settled(signedOut.id)).toBe(true);
    expect(await home.shown()).toEqual([["site", home.thread.title, null]]);
    expect(await servicesToStop(database)).toEqual([]);
  });

  it("ends nothing the person set up after the copy, in a task an agent once worked in", async ({
    storeFixture: fixture,
  }) => {
    const { database } = fixture;
    const home = await computer(fixture, "services-newer");
    const agent = await home.connect();
    await home.works(agent.id);
    await home.agents.revoke(home.userId, agent.id);
    expect(await home.settled(agent.id)).toBe(true);
    // Here the copy is made. Afterwards the person's own Run set this up; the copy doesn't know it.
    const mine = {
      ...home.service("mine", { runId: createId("run") }),
      since: new Date(Date.now() + 60_000).toISOString(),
    };
    await settleRestoredWork(database, new Date());
    await home.list([mine]);
    expect(await home.shown()).toEqual([["mine", home.thread.title, null]]);
    expect(await servicesToStop(database)).toEqual([]);
    // One from before that agent's end, or whose computer names no time, is not spared.
    const old = { ...home.service("old", { runId: createId("run") }) };
    await home.list([
      mine,
      { ...old, since: "2026-01-01T00:00:00.000Z" },
      { ...old, name: "older" },
    ]);
    expect((await servicesToStop(database)).map(({ name }) => name)).toEqual(["old", "older"]);
  });

  it("forgets the services of a removed computer", async ({ storeFixture: fixture }) => {
    const home = await computer(fixture, "services-removed");
    const agent = await home.connect();
    await home.works(agent.id);
    await home.list([home.service("site")]);
    await home.agents.revoke(home.userId, agent.id);
    expect(await home.settled(agent.id)).toBe(false);
    await forgetServices(fixture.database, home.runnerId);
    expect(await home.shown()).toEqual([]);
    expect(await home.settled(agent.id)).toBe(true);
  });
});
