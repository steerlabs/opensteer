import { beforePluginCutover } from "./migration-replay.test-support.js";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { migrateToLatest, migrationProvider } from "./migrations.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";
import { unifiedPhonesMigrationName } from "./unified-phones-migration.js";

let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
let owner: string;
let deployment: string;

/** A Home as the release before one phone was one device left it. */
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = createDatabase({ connectionString: clone.url });
  await sql`drop schema public cascade; create schema public`.execute(db);
  await migrateToLatest(db, {
    getMigrations: async () =>
      Object.fromEntries(
        Object.entries(await migrationProvider().getMigrations()).filter(
          ([name]) => name < unifiedPhonesMigrationName,
        ),
      ),
  });
  owner = (await seedPersonalFixture(db, "/tmp/unified-phones-upgrade")).userId;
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
  rules: {
    preset: "allow",
    apps: "allow",
    kept: { browser: true, runTasks: true, forwarding: true },
  },
};
async function phone(id: string, kind: string, platform: string, policy: object = on) {
  await sql`insert into devices(id,deployment_id,owner_kind,owner_user_id,name,kind,platform,form,access_policy,access_policy_revision)
    values(${id},${deployment},'user',${owner},${id},${kind},${platform},'phone',${JSON.stringify(policy)}::jsonb,4)`.execute(
    db,
  );
}
async function runner(id: string, role: "self" | "screen", deviceId: string, generation = 1) {
  await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,
      enrollment_token_hash,capabilities,allowed_modules,module_descriptors,connection_generation)
    values(${id},'user',${owner},${id},'local',${`${id}-key`},${`${id}-fingerprint`},${`${id}-enrollment`},
      '[]','["browser","integrations"]','{}',1)
    on conflict (id) do nothing`.execute(db);
  await sql`insert into device_drivers(device_id,role,runner_id,generation,created_at,updated_at)
    values(${deviceId},${role},${id},${generation},now(),now())`.execute(db);
}
async function screenApproval(definitionId: string, runnerId: string, deviceId: string | null) {
  const [installation, server, id] = ["iin_", "isv_", "con_"].map((kind) => kind + randomUUID());
  await sql`insert into integration_installations(id,name,title,description,source_kind,trust,manifest,provenance,status,revision)
    values(${installation},${`approval-${randomUUID()}`},'Screen','','built-in','built-in','{}','{}','active',1)`.execute(
    db,
  );
  await sql`insert into integration_servers(id,installation_id,name,transport,connection_requirement,status,tool_generation)
    values(${server},${installation},'device','{"type":"computer"}','{"kind":"computer"}','active',1)`.execute(
    db,
  );
  await sql`insert into integration_connections(id,owner_user_id,runner_id,device_id,connection_kind,computer_access,
      provider,integration_definition_id,display_name,status,connection_method,capabilities,integration_server_id)
    values(${id},${owner},${runnerId},${deviceId},'computer','read-write',${definitionId},${definitionId},'Screen',
      'connected','computer','[]',${server})`.execute(db);
  return id!;
}
const row = async (id: string) =>
  await db
    .selectFrom("devices")
    .select(["kind", "platform", "form", "accessPolicy", "accessPolicyRevision"])
    .where("id", "=", id as never)
    .executeTakeFirstOrThrow();
const slots = async (id: string) =>
  await db
    .selectFrom("deviceDrivers as s")
    .innerJoin("runners as r", "r.id", "s.runnerId")
    .select([
      "s.role",
      "s.runnerId",
      sql<number>`s.generation::int`.as("generation"),
      "r.deviceProfile",
    ])
    .where("s.deviceId", "=", id as never)
    .orderBy("s.role")
    .execute();
const approval = async (id: string) =>
  await db
    .withTables<import("./schema.js").PrePluginTables>()
    .selectFrom("integrationConnections")
    .select(["runnerId", "deviceId", "status"])
    .where("id", "=", id as never)
    .executeTakeFirstOrThrow();

it("makes the Android screen helper's own row a phone it drives as its screen", async () => {
  // The helper was its row's `self` driver; the row's id is the helper's.
  await phone("rnr_helper", "agent-phone", "android");
  await runner("rnr_helper", "self", "rnr_helper", 3);
  const androidScreen = await screenApproval("android-phone", "rnr_helper", null);
  const grant = {
    scope: "selected",
    resources: [
      { kind: "device", deviceId: "rnr_helper" },
      {
        kind: "computer-app",
        approvalId: androidScreen,
        deviceId: "rnr_helper",
        app: { kind: "phone-screen", definitionId: "android-phone" },
      },
    ],
  };
  const agent = `con_${randomUUID()}`;
  await sql`insert into agent_connections(id,user_id,label,client_name,access_mode,credential,resource,created_at,
      expires_at,"grant",consent_version)
    values(${agent},${owner},'Agent','agent','approval-required','oauth','https://example.test/mcp',now(),
      now() + interval '1 day',${JSON.stringify(grant)}::jsonb,2)`.execute(db);

  await migrateToLatest(db, beforePluginCutover);

  const migrated = await row("rnr_helper");
  expect(migrated).toMatchObject({ kind: "phone", platform: "android", form: "phone" });
  // Same runner, same generation: its fence and its live socket keep working.
  expect(await slots("rnr_helper")).toEqual([
    { role: "screen", runnerId: "rnr_helper", generation: 3, deviceProfile: "android-screen" },
  ]);
  // The screen approval is the phone's, not the runner's.
  expect(await approval(androidScreen)).toEqual({
    runnerId: null,
    deviceId: "rnr_helper",
    status: "connected",
  });
  // A phone without its app holds no browser, files, commands or shares; use and apps stay.
  expect(migrated.accessPolicy).toEqual({
    use: true,
    browser: false,
    apps: true,
    agents: false,
    reach: "nobody",
    commands: false,
    forwarding: false,
    shares: [],
    rules: {
      preset: "allow",
      apps: "allow",
      files: "ask",
      kept: { browser: false, runTasks: false, forwarding: false },
    },
  });
  expect(Number(migrated.accessPolicyRevision)).toBe(5);
  // What agents were given still names the same phone and approval.
  expect(
    (
      await sql<{
        grant: unknown;
      }>`select "grant" from agent_connections where id=${agent}`.execute(db)
    ).rows[0]!.grant,
  ).toEqual(grant);
});

it("gives an iPhone's screen approval to the phone and leaves a phone with its app as it was", async () => {
  // The iPhone app's own row; its id is the app's.
  await phone("rnr_iphone", "phone", "ios");
  await runner("rnr_iphone", "self", "rnr_iphone");
  await runner("rnr_mac", "screen", "rnr_iphone");
  const iphoneScreen = await screenApproval("iphone-screen", "rnr_iphone", "rnr_iphone");
  // A computer app of the app's own stays the runner's.
  const calendar = await screenApproval("apple-calendar", "rnr_iphone", "rnr_iphone");

  await migrateToLatest(db, beforePluginCutover);

  const iphone = await row("rnr_iphone");
  expect(iphone).toMatchObject({ kind: "phone", platform: "ios", accessPolicy: on });
  expect(Number(iphone.accessPolicyRevision)).toBe(4);
  expect(await slots("rnr_iphone")).toEqual([
    { role: "screen", runnerId: "rnr_mac", generation: 1, deviceProfile: null },
    { role: "self", runnerId: "rnr_iphone", generation: 1, deviceProfile: null },
  ]);
  expect(await approval(iphoneScreen)).toMatchObject({ runnerId: null, deviceId: "rnr_iphone" });
  expect(await approval(calendar)).toMatchObject({
    runnerId: "rnr_iphone",
    deviceId: "rnr_iphone",
  });
});

it("lets an enrollment set up a phone's screen", async () => {
  await migrateToLatest(db, beforePluginCutover);
  await sql`insert into runner_enrollments(id,token_hash,idempotency_key,request_fingerprint,name,runner_kind,
      allowed_modules,created_by,owner_kind,owner_user_id,expires_at,device_profile,screen_setup)
    values('ren_screen','screen-token','screen-key','screen-fingerprint','Pixel screen','local',
      '["browser","integrations"]',${owner},'user',${owner},now() + interval '1 hour','android-screen',
      '{"deviceId":null,"access":"read-write","identityHash":null}'::jsonb)`.execute(db);
  await expect(
    sql`update runner_enrollments set device_profile = 'android' where id = 'ren_screen'`.execute(
      db,
    ),
  ).rejects.toThrow(/device_profile_check/u);
});
