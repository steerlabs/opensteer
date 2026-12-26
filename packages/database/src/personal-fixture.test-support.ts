import { upsertSelfDeviceInTransaction } from "./device-inventory-store.js";
import { createId, type DeploymentId, type ComputerFolder, type UserId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import { testRunnerDescriptor } from "./runner-fixture.test-support.js";
import { initializePersonalSettings, insertPersonalSettings } from "./personal-settings-store.js";

export async function seedPersonalFixture(database: Kysely<DatabaseSchema>, path: string) {
  const deploymentId = createId("deployment");
  const hostInstanceId = createId("hostInstance");
  const userId = createId("user");
  await database.transaction().execute(async (transaction) => {
    await sql`insert into deployments(id,singleton_key,active_host_instance_id,canonical_origin,lifecycle,deployment_shape) values(${deploymentId},'primary',${hostInstanceId},'http://127.0.0.1:4310','active','{"kind":"personal"}')`.execute(
      transaction,
    );
    await sql`insert into users(id,display_name,email,email_verified) values(${userId},'Alex','alex@example.invalid',true)`.execute(
      transaction,
    );
    const sync = await sql<{
      present: boolean;
    }>`select to_regclass('client_sync_state') is not null as present`.execute(transaction);
    if (sync.rows[0]?.present)
      await transaction
        .insertInto("clientSyncState")
        .values({ deploymentId, ready: true })
        .execute();
    else
      await sql`insert into deployment_event_state(deployment_id,sequence) values(${deploymentId},0)`.execute(
        transaction,
      );
    await seedPersonalOwnerResources(transaction, { deploymentId, userId, path });
  });
  const settings = await database
    .selectFrom("personalSettings")
    .selectAll()
    .executeTakeFirstOrThrow();
  const environment = await database
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", settings.agentHomeComputerId)
    .executeTakeFirstOrThrow();
  return {
    deploymentId,
    hostInstanceId,
    userId,
    runnerId: settings.agentHomeComputerId,
    environmentId: environment.id,
    agentHome: { computerId: settings.agentHomeComputerId, path } satisfies ComputerFolder,
  };
}

export async function seedPersonalOwnerResources(
  database: Kysely<DatabaseSchema>,
  input: { readonly deploymentId: DeploymentId; readonly userId: UserId; readonly path: string },
) {
  const runnerId = createId("runner");
  const environmentId = createId("environment");
  const agentHome: ComputerFolder = { computerId: runnerId, path: input.path };
  const descriptor = testRunnerDescriptor({
    runnerId,
    environmentId,
    name: "Hosting computer",
    runnerKind: "main",
  });
  const devices = await sql<{
    present: boolean;
  }>`select to_regclass('devices') is not null as present`.execute(database);
  const hasDevices = devices.rows[0]?.present === true;
  await sql`insert into runners(id,owner_kind,owner_user_id,name,kind,public_key_pem,public_key_fingerprint,enrollment_token_hash,capabilities,allowed_modules,module_descriptors,${sql.raw(hasDevices ? "" : "access_policy,access_policy_revision,")}connection_generation) values(${runnerId},'deployment',null,'Hosting computer','main','test-public-key','test-fingerprint','test-enrollment',${JSON.stringify(descriptor.capabilities)},'["agents"]',${JSON.stringify(descriptor.modules)},${sql.raw(hasDevices ? "" : `'{"reach":"nobody","commands":false,"forwarding":false,"shares":[]}',0,`)}1)`.execute(
    database,
  );
  if (hasDevices)
    await upsertSelfDeviceInTransaction(database, runnerId, {
      reach: "nobody",
      commands: false,
      forwarding: false,
      shares: [],
    });
  await sql`insert into execution_environments(id,name,kind,runner_id,capabilities) values(${environmentId},'Hosting computer','main',${runnerId},'[]')`.execute(
    database,
  );
  // This schema alone: a released Home's fixture stands beside today's.
  const { rows } = await sql<{ current: boolean }>`select exists (
    select from information_schema.columns where table_schema = current_schema()
      and table_name = 'device_rules' and column_name = 'thing') as current`.execute(database);
  if (rows[0]?.current) await initializePersonalSettings(database, input.userId, agentHome);
  else await insertPersonalSettings(database, input.userId, agentHome);
  return { runnerId, environmentId, agentHome };
}

/** Stands in for the hosting Runner's report of settings.json in Agent home. */
export async function writeAgentHomeSettings(
  database: Kysely<DatabaseSchema>,
  settings: import("@opensteer/core").AgentHomeSettings,
  file: import("@opensteer/protocol").AgentHomeSettingsFileView = { status: "valid" },
) {
  await sql`insert into agent_home_settings(computer_id,environment_id,boot_id,connection_generation,connection_id,connection_lease_id,read_sequence,read_at,file_status,file_error,settings)
    select p.agent_home_computer_id,e.id,'fixture',0,'fixture','fixture',1,now(),${file.status},${file.error ? JSON.stringify(file.error) : null}::jsonb,${JSON.stringify(settings)}::jsonb
    from personal_settings p join execution_environments e on e.runner_id=p.agent_home_computer_id
    on conflict(computer_id) do update set file_status=excluded.file_status,file_error=excluded.file_error,settings=excluded.settings`.execute(
    database,
  );
}
