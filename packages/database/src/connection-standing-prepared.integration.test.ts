import { ofNoCompany } from "./company.test-support.js";
import type { AgentGrant, UserId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { Client, Pool } from "pg";
import { expect, vi } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createDatabase, withDatabaseTransaction } from "./connection.js";
import { assertActiveGrant } from "./execution-authority.js";
import { bindingAgentConnectionId, liveAgentConnection } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";
import { readTaskWork } from "./task-work.js";
import { ownTestDatabaseProducer } from "./test-database.test-support.js";

const grant: AgentGrant = {
  scope: "selected",
  tasks: false,
  resources: [
    {
      kind: "plugin",
      target: { kind: "installed", pluginId: "calendar" },
      access: "read-write",
    },
  ],
};

async function connected(storeFixture: StoreFixture, userId: UserId, label: string) {
  const connections = new AgentConnectionStore(storeFixture.database);
  const connection = await connections.create({
    userId,
    label,
    clientName: label,
    accessMode: "full-access",
    resource: "http://localhost/mcp",
    expiresAt: new Date(Date.now() + 10 * 60_000),
    grant,
  });
  await connections.connect(connection.id, { accessHash: `hash-${connection.id}` });
  return { connections, id: connection.id };
}

/** A Home's database with one server connection, so every read below is the same session's. */
async function oneSession(storeFixture: StoreFixture) {
  return ownTestDatabaseProducer(storeFixture.databaseUrl, async () => {
    const pool = new Pool({ connectionString: storeFixture.databaseUrl, max: 1 });
    const database = ofNoCompany(
      createDatabase({ connectionString: storeFixture.databaseUrl }, pool),
    );
    return { database, close: () => database.destroy() };
  });
}

/** What the session holds prepared, and how often each ran. */
async function prepared(database: Kysely<DatabaseSchema>, marker = "agent_connections") {
  const { rows } = await sql<{ runs: number }>`
    select (generic_plans + custom_plans)::int as runs from pg_prepared_statements
    where statement like ${`%${marker}%`} and statement not like '%pg_prepared_statements%'
    order by runs desc
  `.execute(database);
  return rows.map(({ runs }) => runs);
}

const backend = async (database: Kysely<DatabaseSchema>) =>
  (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(database)).rows[0]!.pid;

describeStore("where a connection stands, as a prepared statement", (it) => {
  it("is parsed once for every connection and read again on each ask", async ({ storeFixture }) => {
    const { userId } = await storeFixture.createRunFixture("standing-prepared");
    const first = await connected(storeFixture, userId, "First");
    const second = await connected(storeFixture, userId, "Second");
    const { database } = await oneSession(storeFixture);
    const standing = (id: string) => liveAgentConnection(database, userId, id, { acting: false });

    for (let read = 0; read < 8; read++)
      for (const { id } of [first, second])
        expect(await standing(id)).toMatchObject({ agentConnectionId: id, grant });
    expect(await prepared(database)).toEqual([16]);

    // Past the runs that may share one plan: a change is in the very next read.
    const narrowed = { ...grant, resources: [{ ...grant.resources[0]!, access: "read" as const }] };
    await first.connections.update(userId, {
      connectionId: first.id,
      expectedRevision: 1,
      grant: narrowed,
    });
    expect(await standing(first.id)).toMatchObject({ grant: narrowed });
    await first.connections.revoke(userId, first.id);
    await expect(standing(first.id)).rejects.toMatchObject({ code: "forbidden" });
    expect(await standing(second.id)).toMatchObject({ grant });
  });

  it("reaches the driver under its name, and every other statement as plain text", async ({
    storeFixture,
  }) => {
    const { userId } = await storeFixture.createRunFixture("standing-named");
    const { id } = await connected(storeFixture, userId, "Agent");
    const { database } = await oneSession(storeFixture);
    const sent = vi.spyOn(Client.prototype, "query");
    try {
      await liveAgentConnection(database, userId, id, { acting: false });
      await sql`select ${1}::int`.execute(database);
      expect(sent.mock.calls).toEqual([
        [
          {
            name: expect.stringMatching(/^prepared_[0-9a-f]{54}$/),
            text: expect.stringContaining('from "agent_connections"'),
            values: expect.arrayContaining([id]),
          },
        ],
        ["select $1::int", [1]],
      ]);
    } finally {
      sent.mockRestore();
    }
  });

  it("is prepared again on a new server connection, and after a first run that failed", async ({
    storeFixture,
  }) => {
    const { userId } = await storeFixture.createRunFixture("standing-recycled");
    const { id } = await connected(storeFixture, userId, "Agent");
    const { database } = await oneSession(storeFixture);
    const standing = (on: Kysely<DatabaseSchema> = database) =>
      liveAgentConnection(on, userId, id, { acting: false });

    // Its first run falls in a transaction that has already failed: the server refuses to parse it.
    await expect(
      withDatabaseTransaction(database, async (transaction) => {
        await sql`select 1 / 0`.execute(transaction).catch(() => undefined);
        return standing(transaction);
      }),
    ).rejects.toMatchObject({ code: "25P02" });
    expect(await prepared(database)).toEqual([]);
    await standing();
    await standing();
    expect(await prepared(database)).toEqual([2]);

    // The server ends the session: the next one has nothing prepared.
    const ended = await backend(database);
    await sql`select pg_terminate_backend(${ended})`.execute(storeFixture.database);
    await expect
      .poll(() => backend(database).catch(() => ended), { timeout: 5_000 })
      .not.toBe(ended);
    expect(await prepared(database)).toEqual([]);
    await expect(standing()).resolves.toMatchObject({ agentConnectionId: id });
    expect(await prepared(database)).toEqual([1]);
  });

  it("is joined by what every tool call asks: each is planned once, and read on each ask", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("asked-by-every-call");
    const { database } = await oneSession(storeFixture);
    const authority = { ...f, requestedBy: f.userId, runId: f.run.id, threadId: f.thread.id };
    for (let ask = 0; ask < 8; ask++) {
      expect(await assertActiveGrant(database, authority)).toMatchObject({
        agentConnectionId: null,
      });
      expect(await bindingAgentConnectionId(database, `run:${f.run.id}`)).toBeNull();
      await withDatabaseTransaction(database, async (tx) => {
        expect((await readTaskWork(tx, [f.thread.id])).size).toBe(1);
      });
    }
    for (const marker of ["has_active_grant", "task_mode", "roots(id)"])
      expect([marker, await prepared(database, marker)]).toEqual([marker, [8]]);

    // A Run whose authority has ended is refused by the very next ask.
    await storeFixture.database
      .updateTable("grants")
      .set({ status: "revoked" })
      .where("runId", "=", f.run.id)
      .execute();
    await expect(assertActiveGrant(database, authority)).rejects.toMatchObject({
      code: "forbidden",
    });
  });
});
