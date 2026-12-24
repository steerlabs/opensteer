import { beforePluginCutover } from "./migration-replay.test-support.js";
import { randomUUID } from "node:crypto";
import { MachineAccessPolicyViewSchema } from "@opensteer/protocol";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { compileDeviceAccess } from "./device-access-compiler.js";
import { deviceAccessRulesMigrationName } from "./device-access-rules-migration.js";
import { migrateToLatest, migrationProvider } from "./migrations.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
let owner: string;
let deployment: string;

/** A Home as the release before access rules left it. */
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = createDatabase({ connectionString: clone.url });
  await sql`drop schema public cascade; create schema public`.execute(db);
  await migrateToLatest(db, {
    getMigrations: async () =>
      Object.fromEntries(
        Object.entries(await migrationProvider().getMigrations()).filter(
          ([name]) => name < deviceAccessRulesMigrationName,
        ),
      ),
  });
  owner = (await seedPersonalFixture(db, "/tmp/access-rules-upgrade")).userId;
  deployment = (await sql<{ id: string }>`select id from deployments`.execute(db)).rows[0]!.id;
}, 120_000);
afterEach(async () => {
  await db.destroy();
  await clone.drop();
});

const on = {
  use: true,
  browser: true,
  apps: true,
  agents: true,
  reach: "owner",
  commands: true,
  forwarding: true,
  shares: [],
};
async function device(id: string, policy: object, platform = "macos", automatic = false) {
  await sql`insert into devices(id,deployment_id,owner_kind,owner_user_id,name,kind,platform,access_policy,access_policy_revision)
    values(${id},${deployment},'user',${owner},${id},'computer',${platform},${JSON.stringify(policy)}::jsonb,1)`.execute(
    db,
  );
  if (automatic)
    await sql`insert into computer_use_policies(deployment_id,runner_id,owner_user_id,app_approval,revision)
      values(${deployment},${id},${owner},'automatic',1)`.execute(db);
}
async function approval(
  deviceId: string,
  name: string,
  options: {
    access?: "read" | "read-write";
    blocked?: boolean;
    grant?: "read" | "read-write";
    status?: string;
    off?: boolean;
  } = {},
) {
  const [installation, server, id] = ["iin_", "isv_", "con_"].map((kind) => kind + randomUUID());
  await sql`insert into integration_installations(id,name,title,description,source_kind,trust,manifest,provenance,status,revision)
    values(${installation},${`approval-${randomUUID()}`},${name},'','built-in','built-in','{}','{}','active',1)`.execute(
    db,
  );
  await sql`insert into integration_servers(id,installation_id,name,transport,connection_requirement,status,tool_generation)
    values(${server},${installation},'device','{"type":"computer"}','{"kind":"computer"}','active',1)`.execute(
    db,
  );
  await sql`insert into integration_connections(id,owner_user_id,device_id,connection_kind,computer_access,computer_app,
      computer_app_key,provider,integration_definition_id,display_name,status,connection_method,capabilities,
      integration_server_id,computer_blocked_at)
    values(${id},${owner},${deviceId},'computer',${options.access ?? "read-write"},
      ${JSON.stringify({ bundleId: `com.example.${name}`, displayName: name, teamId: null })}::jsonb,
      ${`com.example.${name}`.toLowerCase()},'macos-app','macos-app',${name},${options.status ?? "connected"},'computer','[]',
      ${server},${options.blocked ? new Date() : null})`.execute(db);
  if (options.grant)
    await sql`insert into integration_grants(id,access,connection_id,owner_user_id,installation_id,alias,is_default,created_by,status)
      values(${`igr_${randomUUID()}`},${options.grant},${id},${owner},${installation},${name},false,${owner},'active')`.execute(
      db,
    );
  if (options.off)
    await sql`insert into plugin_agent_settings(owner_user_id,plugin_id,access,author)
      values(${owner},${`app_device_${id}`},'off','agent')`.execute(db);
  return id!;
}
const policyOf = async (id: string) =>
  (
    await db
      .selectFrom("devices")
      .select("accessPolicy")
      .where("id", "=", id as never)
      .executeTakeFirstOrThrow()
  ).accessPolicy;
const ruleOf = async (id: string) =>
  db
    .withTables<import("./schema.js").PrePluginTables>()
    .selectFrom("integrationConnections as c")
    .leftJoin("integrationGrants as g", (join) =>
      join.onRef("g.connectionId", "=", "c.id").on("g.revokedAt", "is", null),
    )
    .select(["c.computerRule as rule", "c.computerAccess as access", "c.status", "g.status as own"])
    .where("c.id", "=", id as never)
    .executeTakeFirstOrThrow();

it("turns what each device allowed into rules that give no more", async () => {
  await device("dev_all", on, "macos", true);
  await device("dev_files", { ...on, commands: false });
  await device("dev_tasks_only", { ...on, reach: "nobody", commands: false });
  await device("dev_off", { ...on, use: false }, "macos", true);
  await device("dev_apps_off", { ...on, apps: false }, "macos", true);
  await device("dev_windows", on, "windows", true);
  await device("dev_old", { reach: "nobody", commands: false, forwarding: false, shares: [] });

  await migrateToLatest(db, beforePluginCutover);

  expect(await policyOf("dev_all")).toMatchObject({
    use: true,
    agents: true,
    commands: true,
    rules: { preset: "ask", apps: "allow", files: "allow" },
  });
  // Files without commands could reach only the folders shared, so tasks don't run there.
  expect(await policyOf("dev_files")).toMatchObject({
    reach: "owner",
    commands: false,
    agents: false,
    forwarding: false,
    rules: { files: "selected", kept: { runTasks: true, forwarding: true } },
  });
  const tasksOnly = await policyOf("dev_tasks_only");
  expect(tasksOnly).toMatchObject({ reach: "nobody", commands: false, agents: false });
  expect(tasksOnly.rules).not.toHaveProperty("files");
  // Off stays off, with its choices kept for later.
  expect(await policyOf("dev_off")).toMatchObject({ use: false, rules: { apps: "allow" } });
  // Automatic never outlives the switch above it, nor covers a computer that shares the pointer.
  for (const id of ["dev_apps_off", "dev_windows", "dev_old"])
    expect((await policyOf(id)).rules, id).not.toHaveProperty("apps");
});

it("keeps a temporary computer running the task it was added for", async () => {
  await device("dev_worker", { ...on, reach: "nobody", commands: false });
  await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,
      enrollment_token_hash,capabilities,allowed_modules,module_descriptors,connection_generation,ephemeral)
    values('rnr_worker','user',${owner},'Worker','local','worker-key','worker-fingerprint','worker-enrollment',
      '{}','["agents"]','{}',1,true)`.execute(db);
  await sql`insert into device_drivers(device_id,role,runner_id,generation,created_at,updated_at)
    values('dev_worker','self','rnr_worker',1,now(),now())`.execute(db);

  await migrateToLatest(db, beforePluginCutover);

  expect(await policyOf("dev_worker")).toMatchObject({
    agents: true,
    commands: true,
    rules: { files: "allow" },
  });
});

it("keeps blocked, read-only and never-enabled apps as strict as they were", async () => {
  await device("dev_mac", on);
  await device("dev_off", { ...on, use: false });
  await device("dev_apps_off", { ...on, apps: false });
  const allowed = await approval("dev_mac", "Allowed", { grant: "read-write" });
  const blocked = await approval("dev_mac", "Blocked", { blocked: true, grant: "read-write" });
  const readOnly = await approval("dev_mac", "ReadOnly", { access: "read", grant: "read-write" });
  const narrow = await approval("dev_mac", "Narrow", { grant: "read" });
  const unused = await approval("dev_mac", "Unused");
  const off = await approval("dev_mac", "Off", { grant: "read-write", off: true });
  const paused = await approval("dev_mac", "Paused", { grant: "read-write", status: "paused" });
  const revoked = await approval("dev_mac", "Revoked", { status: "revoked" });
  const deviceOff = await approval("dev_off", "DeviceOff", { grant: "read-write" });
  const appsOff = await approval("dev_apps_off", "AppsOff", { grant: "read-write" });

  await migrateToLatest(db, beforePluginCutover);

  expect(await ruleOf(allowed)).toEqual({
    rule: "allow",
    access: "read-write",
    status: "connected",
    own: "active",
  });
  for (const id of [blocked, off])
    expect(await ruleOf(id)).toMatchObject({ rule: "refuse", status: "paused", own: "paused" });
  for (const id of [readOnly, narrow])
    expect(await ruleOf(id)).toMatchObject({ rule: "allow", access: "read", own: "active" });
  for (const id of [unused, paused, appsOff])
    expect(await ruleOf(id)).toMatchObject({ rule: "ask", status: "paused", own: "paused" });
  // The choice is kept, and nothing is callable while the device is off.
  expect(await ruleOf(deviceOff)).toMatchObject({ rule: "allow", status: "paused", own: "paused" });
  expect(await ruleOf(revoked)).toMatchObject({ rule: null, status: "revoked" });
});

it("reads and reconnects a device whose stored folders were damaged", async () => {
  const { shares: _shares, ...without } = on;
  const damaged = {
    dev_missing: without,
    dev_null: { ...on, shares: null },
    dev_object: { ...on, shares: {} },
  };
  for (const [id, policy] of Object.entries(damaged)) await device(id, policy);

  // The Home that reads and reconnects them has every migration.
  await migrateToLatest(db);

  for (const id of Object.keys(damaged)) {
    expect(MachineAccessPolicyViewSchema.parse(await policyOf(id)).shares).toEqual([]);
    await commitPersonalMutation(db, (tx) => compileDeviceAccess(tx, id as never));
  }
});

it("keeps plugin switches and account limits, and treats a damaged list as no account", async () => {
  const account = (n: number) => `acc_${n}`;
  const setting = (id: string, access: "all" | "off", accounts: unknown = null) =>
    sql`insert into plugin_agent_settings(owner_user_id,plugin_id,access,author,account_access)
      values(${owner},${id},${access},'agent',${accounts === null ? null : JSON.stringify(accounts)}::jsonb)`.execute(
      db,
    );
  await setting("plg_all", "all");
  await setting("plg_off", "off", [{ accountId: account(1), access: "read" }]);
  await setting("plg_some", "all", [
    { accountId: account(1), access: "read" },
    { accountId: account(2), access: "read-write" },
  ]);
  await setting("plg_none", "all", []);
  await setting("plg_damaged", "all", [
    { accountId: account(1), access: "read-write" },
    { accountId: account(1), access: "read" },
  ]);

  await migrateToLatest(db, beforePluginCutover);

  const rows = Object.fromEntries(
    (
      await db
        .selectFrom("pluginAgentSettings")
        .select(["pluginId", "decision", "tools", "accountRules", "askUnlisted"])
        .where("ownerUserId", "=", owner as never)
        .execute()
    ).map(({ pluginId, ...row }) => [pluginId, row]),
  );
  const read = { accountId: account(1), decision: "allow", tools: { kind: "readOnly" } };
  expect(rows).toEqual({
    plg_all: { decision: "allow", tools: { kind: "all" }, accountRules: [], askUnlisted: false },
    plg_off: {
      decision: "refuse",
      tools: { kind: "all" },
      accountRules: [read],
      askUnlisted: true,
    },
    plg_some: {
      decision: "allow",
      tools: { kind: "all" },
      accountRules: [read, { accountId: account(2), decision: "allow", tools: { kind: "all" } }],
      askUnlisted: true,
    },
    plg_none: { decision: "allow", tools: { kind: "all" }, accountRules: [], askUnlisted: true },
    plg_damaged: { decision: "allow", tools: { kind: "all" }, accountRules: [], askUnlisted: true },
  });
});
