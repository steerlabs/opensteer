import { createHash } from "node:crypto";
import { everythingAgentGrant } from "@opensteer/core";
import { agentConnectionResource } from "@opensteer/protocol";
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

it("backfills credential kind, rewrites resources to route kinds, allows direct tokens, and keeps bridges null", async () => {
  const clone = await cloneTestDatabase("host");
  const database = createDatabase({ connectionString: clone.url });
  owned.push({ clone, database });
  await loadReleasedHome(clone.url);
  const home = await seedReleasedHomeTask(database, "Connected agent credentials migration");
  const end = new Date(Date.now() + 5 * 24 * 60 * 60_000);
  const localId = `mcn_${crypto.randomUUID()}`;
  const remoteId = `mcn_${crypto.randomUUID()}`;
  await sql`insert into agent_connections
    (id, user_id, label, client_name, access_mode, resource, token_hash, created_at, expires_at)
    values
      (${localId}, ${home.userId}, 'Local Agent', 'Local Agent', 'approval-required',
       'http://127.0.0.1:4310/internal/v1/mcp', ${hash("local")}, now() - interval '1 day', ${end}),
      (${remoteId}, ${home.userId}, 'Remote Agent', 'Remote Agent', 'approval-required',
       'https://connect-123.opensteerapp.com/internal/v1/mcp', ${hash("remote")}, now() - interval '1 day', ${end})`.execute(
    database,
  );

  await sql`insert into personal_remote_access (singleton_key, generation, mode, route_origin)
    values ('personal', 1, 'connect', 'https://home.connect.opensteer.test')
    on conflict (singleton_key) do nothing`.execute(database);

  await migrateToLatest(database);

  const rows = await database
    .selectFrom("agentConnections")
    .select(["id", "credential", "resource"])
    .where("id", "in", [localId, remoteId])
    .execute();
  expect(rows.find((row) => row.id === localId)).toEqual({
    id: localId,
    credential: "oauth",
    resource: agentConnectionResource.local,
  });
  expect(rows.find((row) => row.id === remoteId)).toEqual({
    id: remoteId,
    credential: "oauth",
    resource: agentConnectionResource.remote,
  });

  const store = new AgentConnectionStore(database);
  // Local OAuth token authenticates on local route, never on remote.
  await expect(store.authenticate(hash("local"), "local")).resolves.toMatchObject({ id: localId });
  await expect(store.authenticate(hash("local"), "remote")).resolves.toBeNull();
  // Remote OAuth token authenticates on remote route, never on local.
  await expect(store.authenticate(hash("remote"), "remote")).resolves.toMatchObject({
    id: remoteId,
  });
  await expect(store.authenticate(hash("remote"), "local")).resolves.toBeNull();

  // Direct token authenticates on both routes and extends idle deadline.
  const directId = `mcn_${crypto.randomUUID()}`;
  const created = await store.createToken({
    userId: home.userId,
    connectionId: directId,
    label: "T3 Code",
    accessMode: "approval-required",
    grant: everythingAgentGrant,
    tokenHash: hash("direct-secret"),
  });
  expect(created.created).toBe(true);
  expect(created.connection.credential).toBe("token");
  await expect(store.authenticate(hash("direct-secret"), "local")).resolves.toMatchObject({
    id: directId,
    credential: "token",
  });
  await expect(store.authenticate(hash("direct-secret"), "remote")).resolves.toMatchObject({
    id: directId,
    credential: "token",
  });

  // Ended pre-update chat rows (bridge_account_id is null, bridge_senders = 'anyone') keep
  // credential = null and resource = 'opensteer:bridge'.
  const retiredChatId = `mcn_${crypto.randomUUID()}`;
  await sql`insert into agent_connections
    (id, user_id, label, client_name, access_mode, resource, created_at, expires_at, revoked_at,
     "grant", grant_revision, consent_version, cleanup_reason, cleanup_requested_at, bridge_senders)
    values (${retiredChatId}, ${home.userId}, 'Chats from before the update', 'Messaging',
      'approval-required', 'opensteer:bridge', now(), now(), now(),
      '{"scope":"selected","tasks":true,"resources":[]}'::jsonb, 2, 2, 'revoked', now(), 'anyone')`.execute(
    database,
  );
  const retiredChat = await database
    .selectFrom("agentConnections")
    .select(["credential", "resource"])
    .where("id", "=", retiredChatId)
    .executeTakeFirstOrThrow();
  expect(retiredChat).toEqual({ credential: null, resource: "opensteer:bridge" });

  // personal_remote_access legacy_route_origins (jsonb), expiry, and pending_rehome_origin round-trip against PostgreSQL.
  const initialAccess = await database
    .selectFrom("personalRemoteAccess")
    .select(["legacyRouteOrigins", "legacyRouteOriginsExpiresAt", "pendingRehomeOrigin"])
    .where("singletonKey", "=", "personal")
    .executeTakeFirstOrThrow();
  expect(initialAccess).toEqual({
    legacyRouteOrigins: [],
    legacyRouteOriginsExpiresAt: null,
    pendingRehomeOrigin: null,
  });

  const legacyExpiry = new Date("2027-01-03T12:00:00.000Z");
  await database
    .updateTable("personalRemoteAccess")
    .set({
      legacyRouteOrigins: JSON.stringify(["https://legacy.opensteerapp.test"]),
      legacyRouteOriginsExpiresAt: legacyExpiry,
      pendingRehomeOrigin: "https://new.opensteerconnect.test",
    })
    .where("singletonKey", "=", "personal")
    .executeTakeFirstOrThrow();
  const storedAccess = await database
    .selectFrom("personalRemoteAccess")
    .select(["legacyRouteOrigins", "legacyRouteOriginsExpiresAt", "pendingRehomeOrigin"])
    .where("singletonKey", "=", "personal")
    .executeTakeFirstOrThrow();
  expect(storedAccess.legacyRouteOrigins).toEqual(["https://legacy.opensteerapp.test"]);
  expect(storedAccess.legacyRouteOriginsExpiresAt?.toISOString()).toBe(legacyExpiry.toISOString());
  expect(storedAccess.pendingRehomeOrigin).toBe("https://new.opensteerconnect.test");
});
