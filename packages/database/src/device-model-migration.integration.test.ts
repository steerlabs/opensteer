import { beforePluginCutover } from "./migration-replay.test-support.js";
import { createId, type RunnerId, DeviceIdSchema } from "@opensteer/core";
import { createIntegrationId } from "@opensteer/integration-core";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";
import {
  deviceDriversMigrationName,
  migrateToLatest,
  migrationProvider,
  RetiredTeamServerDatabaseError,
} from "./migrations.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import type { PrePluginTables } from "./schema.js";
import { OpensteerStore } from "./store.js";
let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = createDatabase({ connectionString: clone.url });
  await sql`drop schema public cascade; create schema public`.execute(db);
});
afterEach(async () => {
  try {
    await db?.destroy();
  } finally {
    await clone?.drop();
  }
});
async function previous() {
  const all = await migrationProvider().getMigrations();
  await migrateToLatest(db, {
    getMigrations: async () =>
      Object.fromEntries(Object.entries(all).filter(([name]) => name < deviceDriversMigrationName)),
  });
}
async function catalog() {
  return (
    await sql`select c.relname,c.relkind,case when c.relkind='i' then pg_get_indexdef(c.oid) end from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' order by c.relname`.execute(
      db,
    )
  ).rows;
}
it("backfills visible active and revoked identities exactly, splits targets and agrees with fresh schema", async () => {
  await previous();
  const fixture = await seedPrivatePublisher(db);
  const cases = [
    {
      kind: "local",
      owner: "user",
      modules: ["browser", "integrations"],
      device: { platform: "android", form: "phone" },
      // The Android screen helper's own row: later (0217) a phone it drives as its screen, its
      // policy trimmed to what a phone without its app holds.
      expected: "phone",
      role: "screen",
      revision: 9,
      revoked: false,
    },
    {
      kind: "local",
      owner: "user",
      modules: ["browser"],
      device: { platform: "android", form: "phone", app: "opensteer" },
      expected: "computer",
      revoked: false,
    },
    {
      kind: "local",
      owner: "user",
      modules: ["browser", "integrations"],
      device: { platform: "ios", form: "phone", app: "opensteer" },
      expected: "phone",
      revoked: true,
    },
    {
      kind: "managed",
      owner: "user",
      modules: ["browser"],
      device: { platform: "linux", form: "server" },
      expected: "server",
      revoked: false,
    },
    {
      kind: "local",
      owner: "user",
      modules: ["integrations"],
      device: null,
      expected: "unknown",
      revoked: false,
    },
    {
      kind: "managed",
      owner: "deployment",
      modules: ["messaging", "integrations"],
      device: null,
      expected: null,
      revoked: false,
    },
    {
      kind: "managed",
      owner: "deployment",
      modules: ["browser"],
      device: null,
      expected: null,
      revoked: true,
    },
  ];
  const ids: RunnerId[] = [];
  for (const entry of cases) {
    const id = createId("runner");
    ids.push(id);
    await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,capabilities,allowed_modules,module_descriptors,access_policy,access_policy_revision,connection_generation,device,revoked_at) values(${id},${entry.owner},${entry.owner === "user" ? fixture.userId : null},'Preserved',${entry.kind},${id},${id},${id},'[]',${JSON.stringify(entry.modules)}::jsonb,'{}','{"reach":"nobody","commands":false,"forwarding":false,"shares":[],"browser":false,"apps":false}',7,0,${entry.device ? JSON.stringify(entry.device) : null}::jsonb,${entry.revoked ? new Date() : null})`.execute(
      db,
    );
  }
  await sql`insert into computer_use_policies(deployment_id,runner_id,owner_user_id,app_approval,revision) values(${fixture.deploymentId},${ids[0]},${fixture.userId},'automatic',5)`.execute(
    db,
  );
  await sql`insert into computer_use_stops(run_id,runner_id) values(${fixture.runId},${ids[0]})`.execute(
    db,
  );
  await sql`insert into auth_sessions(id,user_id,token,expires_at,absolute_expires_at,device_label,last_seen_at,device_id) values(${createId("authSession")},${fixture.userId},'session',now()+interval '1 hour',now()+interval '2 hours','Test',now(),${ids[0]})`.execute(
    db,
  );
  const computerConnection = createIntegrationId("connection");
  const channelConnection = createIntegrationId("connection");
  for (const [id, kind, runnerId] of [
    [computerConnection, "computer", ids[0]],
    [channelConnection, "channel", fixture.runnerId],
  ] as const)
    await sql`insert into integration_connections(id,owner_user_id,connection_kind,provider,connection_method,status,display_name,capabilities,integration_definition_id,runner_id)
      values(${id},${fixture.userId},${kind},'test','computer','connected','Preserved','[]','android-phone',${runnerId})`.execute(
      db,
    );
  const setupRequestId = crypto.randomUUID();
  await sql`insert into computer_app_setup_requests(id,kind,deployment_id,owner_user_id,runner_id,definition_id,definition_digest,access)
    values(${setupRequestId},'app',${fixture.deploymentId},${fixture.userId},${ids[0]},'android-phone','unchanged-digest','read')`.execute(
    db,
  );
  const tabId = createId("tab");
  await sql`insert into personal_tabs(id,owner_id,kind,computer_id,title,opened_by) values(${tabId},${fixture.userId},'phone',${ids[2]},'Retained tombstone','"person"')`.execute(
    db,
  );
  await migrateToLatest(db, beforePluginCutover);
  const devices = await db.selectFrom("devices").selectAll().execute();
  expect(devices.find((d) => d.id === DeviceIdSchema.parse(fixture.runnerId))?.kind).toBe("home");
  for (const [index, entry] of cases.entries()) {
    const device = devices.find((d) => d.id === DeviceIdSchema.parse(ids[index]));
    if (!entry.expected) {
      expect(device).toBeUndefined();
      continue;
    }
    expect(device).toMatchObject({
      kind: entry.expected,
      accessPolicyRevision: "revision" in entry ? entry.revision : 8,
      accessPolicy: { browser: false, apps: true, rules: { preset: "ask" } },
    });
    expect(Boolean(device?.removedAt)).toBe(entry.revoked);
    const driver = await db
      .selectFrom("deviceDrivers")
      .selectAll()
      .where("deviceId", "=", device!.id)
      .executeTakeFirstOrThrow();
    expect(driver.runnerId).toBe(ids[index]);
    expect(driver.role).toBe("role" in entry ? entry.role : "self");
    expect(driver.generation).toBe("1");
    expect(Boolean(driver.detachedAt)).toBe(entry.revoked);
  }
  expect((await db.selectFrom("computerUseStops").selectAll().execute())[0]?.runnerId).toBe(ids[0]);
  const connections = await db
    .withTables<import("./schema.js").PrePluginTables>()
    .selectFrom("integrationConnections")
    .select(["id", "deviceId", "runnerId"])
    .where("id", "in", [computerConnection, channelConnection])
    .execute();
  expect(connections).toEqual(
    expect.arrayContaining([
      // A phone's screen approval is the phone's (0217).
      { id: computerConnection, deviceId: ids[0], runnerId: null },
      { id: channelConnection, deviceId: null, runnerId: fixture.runnerId },
    ]),
  );
  expect(
    await db
      .withTables<PrePluginTables>()
      .selectFrom("computerAppSetupRequests")
      .select(["runnerId as deviceId", "definitionDigest"])
      .where("id", "=", setupRequestId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ deviceId: ids[0], definitionDigest: "unchanged-digest" });
  expect(
    (
      await db
        .selectFrom("personalTabs")
        .select("computerId")
        .where("id", "=", tabId)
        .executeTakeFirstOrThrow()
    ).computerId,
  ).toBe(ids[2]);
  expect(
    (
      await db
        .selectFrom("authSessions")
        .select("deviceId")
        .where("token", "=", "session")
        .executeTakeFirstOrThrow()
    ).deviceId,
  ).toBe(ids[0]);
  const upgraded = await catalog();
  await sql`drop schema public cascade; create schema public`.execute(db);
  await migrateToLatest(db, beforePluginCutover);
  expect(await catalog()).toEqual(upgraded);
}, 60_000); // 18 s on GitHub's machines when all is well
/** Each table's row count and a digest of its rows, and the migration ledger. */
async function everyTable() {
  const tables = (
    await sql<{
      name: string;
    }>`select tablename as name from pg_tables where schemaname='public' order by tablename`.execute(
      db,
    )
  ).rows.map(({ name }) => name);
  const state: Record<string, { rows: number; digest: string | null }> = {};
  for (const name of tables) {
    const { rows } = await sql<{ rows: number; digest: string | null }>`
      select count(*)::integer as rows, md5(string_agg(t::text, '|' order by t::text)) as digest
      from ${sql.table(name)} t`.execute(db);
    state[name] = rows[0]!;
  }
  return state;
}

it("refuses a team server's database before any migration or conversion touches it", async () => {
  await previous();
  const deployment = createId("deployment");
  await sql`insert into deployments(id,singleton_key,active_host_instance_id,canonical_origin,lifecycle,deployment_shape) values(${deployment},'primary',${createId("hostInstance")},'https://team.invalid','active','{"kind":"team"}')`.execute(
    db,
  );
  await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,capabilities,allowed_modules,module_descriptors,access_policy,access_policy_revision,connection_generation) values(${createId("runner")},'deployment',null,'Team','main','key','fp','token','[]','["agents"]','{}','{"reach":"nobody","commands":false,"forwarding":false,"shares":[]}',1,0)`.execute(
    db,
  );
  const before = await everyTable();
  expect(before["devices"]).toBeUndefined(); // the device model is a later migration
  const refused = migrateToLatest(db);
  await expect(refused).rejects.toBeInstanceOf(RetiredTeamServerDatabaseError);
  await expect(refused).rejects.toThrow(
    "This database is a team server's. Team servers were removed in this release of Opensteer; the previous release still opens this database.",
  );
  expect(await everyTable()).toEqual(before);
});

it("keeps the previous Host's writes readable after expanding the device model", async () => {
  await previous();
  const fixture = await seedPrivatePublisher(db);
  await migrateToLatest(db, migrationProvider({ personalCurrentState: false }));
  const deviceId = DeviceIdSchema.parse(fixture.runnerId);
  const store = new OpensteerStore(db);

  await sql`select access_policy,access_policy_revision from runners where id=${fixture.runnerId}`.execute(
    db,
  );
  await sql`update runners set access_policy_revision=access_policy_revision+1 where id=${fixture.runnerId}`.execute(
    db,
  );
  await sql`insert into computer_use_policies(deployment_id,runner_id,owner_user_id,app_approval,revision)
    values(${fixture.deploymentId},${fixture.runnerId},${fixture.userId},'automatic',2)`.execute(
    db,
  );
  expect(
    (
      await sql`select app_approval from computer_use_policies where runner_id=${deviceId}`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ appApproval: "automatic" }]);
  await sql`insert into computer_use_stops(run_id,runner_id) values(${fixture.runId},${fixture.runnerId})`.execute(
    db,
  );
  expect(await store.activeComputerUseStops()).toEqual([{ runId: fixture.runId, deviceId }]);
  const setupRequestId = crypto.randomUUID();
  await sql`insert into computer_app_setup_requests(id,kind,deployment_id,owner_user_id,runner_id,definition_id,definition_digest,access,expires_at)
    values(${setupRequestId},'app',${fixture.deploymentId},${fixture.userId},${fixture.runnerId},'android-phone','old-image','read',now()+interval '1 hour')`.execute(
    db,
  );
  expect(
    await db
      .withTables<PrePluginTables>()
      .selectFrom("computerAppSetupRequests")
      .select(["runnerId", "definitionDigest"])
      .where("id", "=", setupRequestId)
      .executeTakeFirst(),
  ).toMatchObject({ runnerId: deviceId, definitionDigest: "old-image" });
  const connectionId = createIntegrationId("connection");
  await sql`insert into integration_connections(id,owner_user_id,connection_kind,provider,connection_method,status,display_name,capabilities,integration_definition_id,runner_id,computer_access)
    values(${connectionId},${fixture.userId},'computer','test','computer','connected','Previous Host','[]','android-phone',${fixture.runnerId},'read')`.execute(
    db,
  );
  expect(
    await db
      .withTables<import("./schema.js").PrePluginTables>()
      .selectFrom("integrationConnections")
      .select([sql`coalesce(device_id,runner_id)`.as("deviceId"), "computerAccess"])
      .where("id", "=", connectionId)
      .executeTakeFirst(),
  ).toMatchObject({ deviceId, computerAccess: "read" });
  await expect(
    sql`insert into integration_connections(id,owner_user_id,connection_kind,provider,connection_method,status,display_name,capabilities,integration_definition_id,device_id,computer_access)
    values(${createIntegrationId("connection")},${fixture.userId},'computer','test','computer','connected','New Host','[]','android-phone',${deviceId},'read')`.execute(
      db,
    ),
  ).rejects.toMatchObject({ code: "23505" });
  expect(
    (
      await sql<{
        target: string;
      }>`select confrelid::regclass::text as target from pg_constraint where conname='auth_sessions_device_id_fkey'`.execute(
        db,
      )
    ).rows,
  ).toEqual([{ target: "runners" }]);
  expect(
    (
      await sql`select indexname from pg_indexes where indexname='integration_connections_computer_live_unique'`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(1);
});

it("discards disposable orphan targets and authority rows before adding constraints", async () => {
  await previous();
  const fixture = await seedPrivatePublisher(db);
  const missing = createId("runner");
  await sql`insert into computer_use_stops(run_id,runner_id) values(${createId("run")},${fixture.runnerId}),(${fixture.runId},${missing})`.execute(
    db,
  );
  await sql`insert into computer_use_policies(deployment_id,runner_id,owner_user_id,app_approval,revision) values(${createId("deployment")},${fixture.runnerId},${fixture.userId},'automatic',1),(${fixture.deploymentId},${missing},${createId("user")},'automatic',1)`.execute(
    db,
  );
  await sql`insert into computer_app_setup_requests(id,kind,deployment_id,owner_user_id,runner_id,definition_id,definition_digest,access) values(${crypto.randomUUID()},'app',${createId("deployment")},${fixture.userId},${fixture.runnerId},'android-phone','digest','read'),(${crypto.randomUUID()},'app',${fixture.deploymentId},${createId("user")},${missing},'android-phone','digest','read')`.execute(
    db,
  );
  await sql`insert into personal_tabs(id,owner_id,kind,computer_id,title,opened_by) values(${createId("tab")},${fixture.userId},'phone',${missing},'Orphan','"person"')`.execute(
    db,
  );
  await migrateToLatest(db, beforePluginCutover);
  for (const table of ["computerUseStops", "computerAppSetupRequests", "personalTabs"] as const)
    expect(await db.withTables<PrePluginTables>().selectFrom(table).selectAll().execute()).toEqual(
      [],
    );
});

it("upgrades the last switch-based Home without granting any new device authority", async () => {
  const all = await migrationProvider().getMigrations();
  await migrateToLatest(db, {
    getMigrations: async () =>
      Object.fromEntries(Object.entries(all).filter(([name]) => name < "0211")),
  });
  const { userId, deploymentId } = await seedPrivatePublisher(db);
  const cases = [
    ["automatic", "allow", "connected", "read-write"],
    ["device-off", "allow", "paused", "read-write"],
    ["apps-off", "ask", "paused", "read-write"],
    ["blocked", "refuse", "paused", "read-write"],
    ["plugin-off", "refuse", "paused", "read-write"],
    ["ungranted", "ask", "paused", "read-write"],
    ["read-grant", "allow", "connected", "read"],
    ["read-device", "allow", "connected", "read"],
    ["revoked", null, "revoked", "read-write"],
  ] as const;
  const check = [];
  for (const [name, rule, status, access] of cases) {
    const deviceId = DeviceIdSchema.parse(createId("runner"));
    const connection = createIntegrationId("connection");
    const installation = createIntegrationId("installation");
    const server = createIntegrationId("server");
    const grant = createIntegrationId("grant");
    const automatic = name === "automatic" || name === "apps-off";
    const folders = name === "read-grant";
    const shares = folders ? [{ path: "/shared", mode: "read" }] : [];
    const policy = {
      use: name !== "device-off",
      apps: name !== "apps-off",
      agents: true,
      browser: false,
      commands: automatic,
      reach: automatic || folders ? "owner" : "nobody",
      forwarding: true,
      shares,
    };
    await sql`insert into devices(id,deployment_id,owner_kind,owner_user_id,name,kind,platform,form,access_policy,access_policy_revision)
      values(${deviceId},${deploymentId},'user',${userId},${name},'computer','macos','laptop',${JSON.stringify(policy)}::jsonb,3)`.execute(
      db,
    );
    if (automatic)
      await sql`insert into computer_use_policies(deployment_id,runner_id,owner_user_id,app_approval,revision) values(${deploymentId},${deviceId},${userId},'automatic',1)`.execute(
        db,
      );
    await sql`insert into integration_installations (id,name,title,description,source_kind,trust,manifest,provenance,status,revision)
      values (${installation},${name},'Calendar','','built-in','built-in','{}','{}','active',1)`.execute(
      db,
    );
    await sql`insert into integration_servers(id,installation_id,name,transport,connection_requirement,status,tool_generation)
      values (${server},${installation},'device','{}','{}','active',1)`.execute(db);
    await sql`insert into integration_connections(id,owner_user_id,connection_kind,provider,connection_method,status,display_name,capabilities,integration_definition_id,device_id,integration_server_id,computer_access,computer_blocked_at)
      values(${connection},${userId},'computer','apple-calendar','computer',${name === "revoked" ? "revoked" : "connected"},'Calendar','[]','apple-calendar',${deviceId},${server},${name === "read-device" ? "read" : "read-write"},${name === "blocked" ? new Date() : null})`.execute(
      db,
    );
    if (name === "plugin-off")
      await sql`insert into plugin_agent_settings(owner_user_id,plugin_id,access,author) values(${userId},${"app_device_" + connection},'off','catalog')`.execute(
        db,
      );
    if (name !== "ungranted" && name !== "revoked")
      await sql`insert into integration_grants(id,owner_user_id,installation_id,connection_id,access,alias,is_default,created_by,status)
      values(${grant},${userId},${installation},${connection},${name === "read-grant" ? "read" : "read-write"},'Mine',true,${userId},'active')`.execute(
        db,
      );
    check.push(async () => {
      const d = await db
        .selectFrom("devices")
        .selectAll()
        .where("id", "=", deviceId)
        .executeTakeFirstOrThrow();
      expect(d.accessPolicy).toMatchObject({
        use: policy.use,
        shares,
        agents: automatic,
        commands: automatic,
        forwarding: automatic,
        rules: { preset: "ask", kept: { runTasks: true, browser: false, forwarding: true } },
      });
      expect(d.accessPolicy.rules?.apps).toBe(name === "automatic" ? "allow" : undefined);
      expect(d.accessPolicy.rules?.files).toBe(
        automatic ? "allow" : folders ? "selected" : undefined,
      );
      expect(
        await db
          .withTables<import("./schema.js").PrePluginTables>()
          .selectFrom("integrationConnections")
          .selectAll()
          .where("id", "=", connection)
          .executeTakeFirst(),
      ).toMatchObject({ computerRule: rule, status, computerAccess: access });
      const g = await db
        .withTables<import("./schema.js").PrePluginTables>()
        .selectFrom("integrationGrants")
        .selectAll()
        .where("connectionId", "=", connection)
        .executeTakeFirst();
      if (name === "revoked") expect(g).toBeUndefined();
      else
        expect(g).toMatchObject({
          access,
          status: status === "connected" ? "active" : "paused",
          ...(name === "ungranted" ? {} : { id: grant, alias: "Mine", isDefault: true }),
        });
    });
  }
  await migrateToLatest(db, beforePluginCutover);
  for (const verify of check) await verify();
  expect(
    await db
      .selectFrom("pluginAgentSettings")
      .select("pluginId")
      .where("pluginId", "like", "app_device_%")
      .execute(),
  ).toEqual([]);
});
