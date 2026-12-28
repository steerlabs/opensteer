import { createHash } from "node:crypto";
import { sql, type Kysely } from "kysely";
import { afterEach, expect, it } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { createDatabase } from "./connection.js";
import { migrateToLatest } from "./migrations.js";
import { loadReleasedHome, seedReleasedHomeTask } from "./released-home.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

const owned: { clone: TestDatabase; database: Kysely<DatabaseSchema> }[] = [];
afterEach(async () => {
  for (const { clone, database } of owned.splice(0)) {
    try {
      await database.destroy();
    } finally {
      await clone.drop();
    }
  }
});

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

it("moves each connected agent's bearer in as an access token that keeps its end, and leaves bridges without one", async () => {
  const clone = await cloneTestDatabase("host");
  const database = createDatabase({ connectionString: clone.url });
  owned.push({ clone, database });
  await loadReleasedHome(clone.url);
  const home = await seedReleasedHomeTask(database, "Connected agents before refresh tokens");
  const end = new Date(Date.now() + 5 * 24 * 60 * 60_000);
  end.setMilliseconds(0);
  const insert = (
    id: string,
    token: string | null,
    values: { used?: boolean; revoked?: boolean },
  ) =>
    sql`insert into agent_connections
      (id, user_id, label, client_name, access_mode, resource, token_hash, created_at, expires_at,
        last_used_at, revoked_at)
      values (${id}, ${home.userId}, 'Agent', 'Agent', 'approval-required', 'http://home/mcp',
        ${token}, now() - interval '1 day', ${end}, ${values.used ? sql`now()` : null},
        ${values.revoked ? sql`now()` : null})`.execute(database);
  const live = `mcn_${crypto.randomUUID()}`;
  const unfinished = `mcn_${crypto.randomUUID()}`;
  const revoked = `mcn_${crypto.randomUUID()}`;
  await insert(live, hash("bearer"), { used: true });
  await insert(unfinished, null, {});
  await insert(revoked, null, { used: true, revoked: true });

  await migrateToLatest(database);

  const rows = await database
    .selectFrom("agentConnections")
    .select(["id", "connectedAt", "expiresAt", "revokedCause"])
    .where("id", "in", [live, unfinished, revoked])
    .execute();
  const row = (id: string) => rows.find((entry) => entry.id === id);
  expect(row(live)).toMatchObject({ connectedAt: expect.any(Date), expiresAt: end });
  // It ended before causes were kept: a later step gives it the one that ends nothing it left.
  expect(row(revoked)).toMatchObject({ connectedAt: expect.any(Date), revokedCause: "restored" });
  expect(row(unfinished)).toMatchObject({ connectedAt: null });
  expect(await database.selectFrom("agentConnectionTokens").selectAll().execute()).toEqual([
    {
      tokenHash: hash("bearer"),
      connectionId: live,
      kind: "access",
      createdAt: expect.any(Date),
      expiresAt: end,
      retiredAt: null,
    },
  ]);

  // Today's connected agent keeps working with the bearer it holds, until its old end.
  let now = new Date();
  const store = new AgentConnectionStore(database, () => now);
  await expect(store.authenticate(hash("bearer"))).resolves.toMatchObject({ id: live });
  // It cannot refresh, so its use never moves that end.
  now = new Date(Date.now() + 60 * 60_000);
  await store.authenticate(hash("bearer"));
  expect(
    (
      await database
        .selectFrom("agentConnections")
        .select("expiresAt")
        .where("id", "=", live)
        .executeTakeFirstOrThrow()
    ).expiresAt,
  ).toEqual(end);
  now = new Date(end.getTime() + 1);
  await expect(store.authenticate(hash("bearer"))).resolves.toBeNull();

  // A bridge keeps its rule, and never connects.
  const { rows: rule } = await sql<{ definition: string }>`
    select pg_get_constraintdef(oid) as definition from pg_constraint
    where conname = 'agent_connections_bridge'`.execute(database);
  expect(rule[0]?.definition).toContain("(bridge_account_id IS NULL) OR (connected_at IS NULL)");
  expect(rule[0]?.definition).toContain("bridge_senders");
  expect(rule[0]?.definition).not.toContain("token_hash");
  const { rows: columns } = await sql<{ name: string }>`
    select column_name as name from information_schema.columns
    where table_name = 'agent_connections' and column_name = 'token_hash'`.execute(database);
  expect(columns).toEqual([]);
});
