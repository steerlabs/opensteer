import { expectExactRetainedTotals } from "./personal-state.test-support.js";
import { ofNoCompany } from "./company.test-support.js";
import { deviceAccessRulesMigrationName } from "./device-access-rules-migration.js";
import {
  beforePluginCutover,
  historicalPluginSchema,
  initializePluginHistory,
} from "./migration-replay.test-support.js";
import { iphoneDeviceKindMigrationName } from "./iphone-device-kind-migration.js";
import { deviceUseSwitchMigrationName } from "./device-use-switch-migration.js";
import { requestFromRow } from "./request-persistence.js";
import { DeviceIdSchema } from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { RunnerAgentInstructionsReportSchema } from "@opensteer/protocol";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import {
  AgentEventSchema,
  AgentEventViewSchema,
  AgentGrantSchema,
  AgentOperationViewSchema,
  RequestSchema,
  createId,
  createToolOutput,
  parseReferenceHref,
  PlaceEnteredEventViewSchema,
  runBackgroundMaxMs,
  TabIdSchema,
  tabReferenceHref,
  taskOrderKeyAt,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { Migrator } from "kysely/migration";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { jsonValue } from "./store-primitives.js";
import {
  appUnifiedHostedPublishingMigrationName,
  assignmentCancellationMigrationName,
  pluginServerAdmissionMigrationName,
  tabPreviewsMigrationName,
  tabsAndAppsMigrationName,
  agentHomeSettingsMigrationName,
  browserSourceReconnectMigrationName,
  dropSpecialistsMigrationName,
  onePluginPerOwnerNameMigrationName,
  pluginPackageFormatMigrationName,
  pluginFinalCutoverMigrationName,
  hostedBrowserTabsMigrationName,
  MigrationLineageError,
  migrateToLatest,
  migrationProvider,
  personalTeamBaselineName,
  personalCurrentStateMigrationName,
  uiBuildConnectionsMigrationName,
  uiUpdatesMigrationName,
  phoneLayoutsMigrationName,
  taskArrangementMigrationName,
  taskGroupOrderMigrationName,
  taskGroupPinsMigrationName,
  harnessAuthRefusalMigrationName,
  interruptedRunsNotNewsMigrationName,
  mainComputerStatusFeedMigrationName,
  runStartProofMigrationName,
  waitingCountContractMigrationName,
  onePluginMigrationName,
  retainedChangeBytesMigrationName,
  waitingInputEditsMigrationName,
} from "./migrations.js";
import type { DatabaseSchema } from "./schema.js";
import { templateDatabasePool } from "./test-database-admin.test-support.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";
import { seedPersonalFixture, writeAgentHomeSettings } from "./personal-fixture.test-support.js";
import { readAgentHomeSettings } from "./agent-home-settings-store.js";
import {
  readAgentHomeInstructions,
  reportAgentHomeInstructions,
} from "./agent-home-instructions-store.js";
import { mainComputerStatus, readMainComputer } from "./main-computer-store.js";
import { TriggerStore } from "./trigger-store.js";
import { agentGrantsMigrationName } from "./agent-grants-migration.js";
import { agentSessionsMigrationName } from "./agent-sessions-migration.js";
import { toolStepsMigrationName } from "./tool-steps-migration.js";
import { runsWithoutACountMigrationName } from "./runs-without-a-count-migration.js";
import { causalChainsWithoutBudgetsMigrationName } from "./causal-chains-without-budgets-migration.js";
import { sidebarTaskMigrationName } from "./sidebar-task-migration.js";
import { taskWorkMigrationName } from "./task-work-migration.js";
import { agentHomeInstructionsMigrationName } from "./agent-home-instructions-migration.js";
import {
  RETIRED_HARNESS_CONFIG_SQL,
  retiredHarnessConfigKeys,
  retiredHarnessConfigMigrationName,
} from "./retired-harness-config-migration.js";
import { resolvePersonalReferences } from "./reference-store.js";
import {
  claimConnectionCleanup,
  completeCleanupIfSettled,
  connectionAttempts,
  outstandingAttempts,
} from "./connection-disconnect.js";
import {
  listAgentOperations,
  operationAllow,
  operationDecisionFieldId,
  operationDeny,
} from "./agent-work-store.js";
import { BrowserSourceStore } from "./browser-source-store.js";
import { RequestStore } from "./request-store.js";
import { removeChromeTabsMigrationName } from "./remove-chrome-tabs-migration.js";
import { removePersonalPairingCodesMigrationName } from "./remove-personal-pairing-codes-migration.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { readTaskGroups } from "./task-groups.js";
import { createPersonalRunFixturePort } from "./personal-run-fixture.test-support.js";
import { testContinuationIdentity } from "./store.integration.test-support.js";
import { OpensteerStore } from "./store.js";

// Shared empty, milestone, and fresh-latest snapshots built once per file so each case clones the
// nearest starting point instead of dropping the schema and replaying all migrations from scratch.
const milestoneNames = [
  agentHomeSettingsMigrationName,
  agentGrantsMigrationName,
  toolStepsMigrationName,
  tabPreviewsMigrationName,
] as const;

let emptySnapshot: TestDatabase;
let atLatest: TestDatabase;
const milestones: { readonly before: string; readonly snapshot: TestDatabase }[] = [];
let freshMigrationNames: readonly string[];
let freshCatalog: Awaited<ReturnType<typeof catalog>>;
let freshPublicSchema: Awaited<ReturnType<typeof publicSchema>>;

let clone: TestDatabase | undefined;
let database: Kysely<DatabaseSchema>;

async function withTemplateDatabase<T>(
  snapshot: TestDatabase,
  run: (db: Kysely<DatabaseSchema>) => Promise<T>,
): Promise<T> {
  const template = templateDatabasePool(snapshot.url);
  const db = ofNoCompany(createDatabase({ connectionString: snapshot.url }, template.pool));
  try {
    return await run(db);
  } finally {
    await template.close(() => db.destroy());
  }
}

async function useSnapshot(snapshot: TestDatabase): Promise<void> {
  if (clone) throw new Error("Snapshot already active for this test");
  clone = await cloneTestDatabase("host", { fromSnapshotOf: snapshot });
  database = ofNoCompany(createDatabase({ connectionString: clone.url }));
}

async function startBefore(name: string): Promise<void> {
  const milestone = milestones.findLast((entry) => entry.before <= name);
  await useSnapshot(milestone?.snapshot ?? emptySnapshot);
  if (milestone?.before === name) return;
  await migrateToLatest(database, migrationsBefore(name));
}

beforeAll(async () => {
  emptySnapshot = await cloneTestDatabase("host");
  await withTemplateDatabase(emptySnapshot, async (db) => {
    await sql`drop schema public cascade; create schema public`.execute(db);
  });

  // One full fresh migration pass from an empty schema for latest-schema tests and convergence
  // comparisons (`catalog()` / `publicSchema()`).
  atLatest = await cloneTestDatabase("host", { fromSnapshotOf: emptySnapshot });
  await withTemplateDatabase(atLatest, async (db) => {
    const fresh = await migrateToLatest(db);
    freshMigrationNames = fresh.results?.map(({ migrationName }) => migrationName) ?? [];
    freshCatalog = await catalog(db);
    freshPublicSchema = await publicSchema(db);
  });

  // Forward milestone chain: each snapshot advances from the previous one so 0002..0147 run once.
  let previous = emptySnapshot;
  for (const name of milestoneNames) {
    const snapshot = await cloneTestDatabase("host", { fromSnapshotOf: previous });
    milestones.push({ before: name, snapshot });
    await withTemplateDatabase(snapshot, async (db) => {
      await migrateToLatest(db, migrationsBefore(name));
    });
    previous = snapshot;
  }
});

afterAll(async () => {
  for (const snapshot of [
    ...milestones.map((entry) => entry.snapshot).reverse(),
    atLatest,
    emptySnapshot,
  ]) {
    await snapshot?.drop();
  }
});

afterEach(async () => {
  const currentDatabase = database;
  const currentClone = clone;
  database = undefined!;
  clone = undefined;
  try {
    await currentDatabase?.destroy();
  } finally {
    await currentClone?.drop();
  }
});

async function catalog(db: Kysely<DatabaseSchema> = database) {
  return (
    await sql<{ name: string; kind: string; definition: string | null }>`
    select c.relname as name,c.relkind as kind,case when c.relkind='i' then pg_get_indexdef(c.oid) else null end as definition
    from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' order by c.relname
  `.execute(db)
  ).rows;
}

async function publicSchema(db: Kysely<DatabaseSchema> = database) {
  return (
    await sql<{ kind: string; relation: string; name: string; definition: string | null }>`
      with relations as (
        select c.oid, c.relname, c.relkind
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
      ), objects as (
        select 'relation' as kind, '' as relation, relname::text as name, relkind::text as definition
        from relations where relkind in ('r', 'p', 'S', 'f', 'v', 'm')
        union all
        select 'column', r.relname, a.attname,
          jsonb_build_object(
            'type', format_type(a.atttypid, a.atttypmod),
            'nullable', not a.attnotnull,
            'default', pg_get_expr(d.adbin, d.adrelid),
            'identity', a.attidentity,
            'generated', a.attgenerated
          )::text
        from relations r
        join pg_attribute a on a.attrelid = r.oid and a.attnum > 0 and not a.attisdropped
        left join pg_attrdef d on d.adrelid = r.oid and d.adnum = a.attnum
        where r.relkind in ('r', 'p', 'f', 'v', 'm')
        union all
        select 'constraint', coalesce(r.relname, t.typname, ''), c.conname,
          jsonb_build_object(
            'sql', pg_get_constraintdef(c.oid), 'validated', c.convalidated
          )::text
        from pg_constraint c join pg_namespace n on n.oid = c.connamespace
        left join relations r on r.oid = c.conrelid
        left join pg_type t on t.oid = c.contypid
        where n.nspname = 'public'
        union all
        select 'index', r.relname, i.relname, pg_get_indexdef(i.oid)
        from relations r join pg_index x on x.indrelid = r.oid
        join relations i on i.oid = x.indexrelid
        union all
        select 'trigger', r.relname, t.tgname,
          jsonb_build_object('sql', pg_get_triggerdef(t.oid), 'enabled', t.tgenabled)::text
        from relations r join pg_trigger t on t.tgrelid = r.oid
        -- PostgreSQL numbers its internal referential triggers. Their rules are in the constraints.
        where not t.tgisinternal
        union all
        select 'function', '', p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
          pg_get_functiondef(p.oid)
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prokind <> 'a'
        union all
        select 'enum', '', t.typname, jsonb_agg(e.enumlabel order by e.enumsortorder)::text
        from pg_type t join pg_namespace n on n.oid = t.typnamespace
        join pg_enum e on e.enumtypid = t.oid
        where n.nspname = 'public'
        group by t.typname
        union all
        select 'view', '', relname, pg_get_viewdef(oid)
        from relations where relkind in ('v', 'm')
      )
      select kind, relation, name, definition from objects order by kind, relation, name, definition
    `.execute(db)
  ).rows;
}
async function createOwner() {
  await sql`insert into deployments(id,singleton_key,active_host_instance_id,canonical_origin,lifecycle,deployment_shape)
    values(${createId("deployment")},'primary',${createId("hostInstance")},'https://home.example.invalid','active','{"kind":"personal"}')
    on conflict(singleton_key) do nothing`.execute(database);
  const id = createId("user");
  await sql`insert into users(id,display_name,email,email_verified,created_at,updated_at) values(${id},'Maya','maya@example.invalid',true,now(),now());
  `.execute(database);
  return id;
}

/** Every migration that sorts before `name`, as a database last migrated by an older build has. */
function migrationsBefore(name: string, options?: Parameters<typeof migrationProvider>[0]) {
  return {
    async getMigrations() {
      const all = await migrationProvider(options).getMigrations();
      return Object.fromEntries(Object.entries(all).filter(([key]) => key < name));
    },
  };
}

async function legacyTask(
  owner: Awaited<ReturnType<typeof seedPersonalFixture>>,
  title: string,
  origin?: { teamId: string; channelId: string; threadRootId: string },
) {
  const id = createId("thread");
  const harnessInstanceId = createId("harnessInstance");
  const model = { providerId: "openai", modelId: "fixture", options: {} };
  await sql`insert into harness_instances (id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values (${harnessInstanceId},${owner.environmentId},'codex','Codex','{}',1,'ready',true,true,'native')`.execute(
    database,
  );
  await sql`insert into threads (id,lineage_root_thread_id,purpose,listed,title,icon_source,color,environment_id,
    harness_instance_id,model_selection,created_by,created_by_principal_id,team_id,channel_id,thread_root_id)
    select ${id},${id},'task',true,${title},'default','blue',${owner.environmentId},${harnessInstanceId},${JSON.stringify(model)}::jsonb,
      ${owner.userId},id,${origin?.teamId ?? null},${origin?.channelId ?? null},${origin?.threadRootId ?? null}::bigint
    from principals where user_id=${owner.userId}`.execute(database);
  return { id };
}

/**
 * A task a connected agent's session worked in, as a Home before 0201_agent_entity_contract made one: an
 * external worker's task in the connection's lineage, on the Home's reserved engine.
 */
async function legacySessionTask(
  owner: Awaited<ReturnType<typeof seedPersonalFixture>>,
  connectionId: string,
  title: string,
) {
  const id = createId("thread");
  const harnessInstanceId = createId("harnessInstance");
  await sql`insert into harness_instances (id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id,removed_at)
    values (${harnessInstanceId},${owner.environmentId},'external-agent','Connected agent','{}',1,'isolated',false,false,'external-agent',now())`.execute(
    database,
  );
  await sql`insert into threads (id,lineage_root_thread_id,purpose,title,icon_source,color,environment_id,
    harness_instance_id,model_selection,created_by,created_by_principal_id,origin_connection_id,worker)
    select ${id},${id},'task',${title},'default','blue',${owner.environmentId},${harnessInstanceId},
      '{"providerId":"external","modelId":"external","options":{}}'::jsonb,${owner.userId},id,${connectionId},'external'
    from principals where user_id=${owner.userId}`.execute(database);
  return id;
}

async function legacyQueuedInput(input: {
  readonly threadId: string;
  readonly requestedBy: string;
  readonly idempotencyKey: string;
  readonly content: readonly unknown[];
}) {
  const messageId = createId("message");
  const chainId = createId("causalChain");
  const thread = await database
    .selectFrom("threads")
    .selectAll()
    .where("id", "=", input.threadId as import("@opensteer/core").ThreadId)
    .executeTakeFirstOrThrow();
  const sequence = thread.nextMessageSequence;
  const author = {
    kind: "human",
    displayName: "Alex",
    principalId: thread.createdByPrincipalId,
    userId: input.requestedBy,
  };
  await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs) values(${chainId},100,100,0,0)`.execute(
    database,
  );
  await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content) values(${messageId},${thread.id},${sequence},'input',${thread.createdByPrincipalId},${JSON.stringify(author)}::jsonb,${JSON.stringify(input.content)}::jsonb)`.execute(
    database,
  );
  await sql`insert into thread_inputs(message_id,thread_id,actor_principal_id,authority_source,causal_chain_id,idempotency_key,policy,queue_rank,request_fingerprint,requested_by,state) values(${messageId},${thread.id},${thread.createdByPrincipalId},'{}',${chainId},${input.idempotencyKey},'queue',${sequence},'fixture',${input.requestedBy},'pending')`.execute(
    database,
  );
  const existing = await database
    .selectFrom("runs")
    .select("id")
    .where("threadId", "=", thread.id)
    .executeTakeFirst();
  const runId = existing ? null : createId("run");
  if (runId)
    await sql`insert into runs(id,thread_id,environment_id,harness_instance_id,model_selection,access_mode,activation_input_id,seed_input_id,causal_chain_id,requested_by,actor_principal_id,authority_source,run_ordinal,status) values(${runId},${thread.id},${thread.environmentId},${thread.harnessInstanceId},${JSON.stringify(thread.modelSelection)}::jsonb,${thread.accessMode},${messageId},${messageId},${chainId},${input.requestedBy},${thread.createdByPrincipalId},'{}',0,'queued')`.execute(
      database,
    );
  await sql`update threads set next_message_sequence=next_message_sequence+1 where id=${thread.id}`.execute(
    database,
  );
  await sql`insert into deployment_events(deployment_id,sequence,event_id,thread_id,type,data)
    select deployment_id,sequence+1,${createId("event")},${thread.id},'message.created',${JSON.stringify({ message: { id: messageId, content: input.content }, input: { messageId, replyTarget: null } })}::jsonb from deployment_event_state`.execute(
    database,
  );
  await sql`update deployment_event_state set sequence=sequence+1`.execute(database);
  return { message: { id: messageId }, run: runId ? { id: runId } : null };
}

async function seedForkUpgradeData() {
  const owner = await seedPersonalFixture(database, "/tmp/opensteer-fork-upgrade");
  const settings = { taskTitleInstructions: "Use sentence case." };
  await writeAgentHomeSettings(database, settings);
  const harnessId = createId("harnessInstance");
  const config = { provider: "openai-compatible", baseUrl: "https://models.example.invalid/v1" };
  const oldConfig = { ...config, maxTurns: 20, startupTimeoutMs: 5_000 };
  await sql`
    insert into harness_instances(id, environment_id, driver_kind, name, config, runtime_revision,
      state_kind, enabled, is_default, source_id)
    values (${harnessId}, ${owner.environmentId}, 'codex', 'Codex', ${JSON.stringify(oldConfig)}::jsonb,
      1, 'isolated', true, true, 'native')
  `.execute(database);

  const chainId = createId("causalChain");
  await sql`
    insert into causal_chains(id, max_delegations, max_autonomous_runs, used_delegations, used_autonomous_runs)
    values (${chainId}, 100, 100, 0, 0)
  `.execute(database);
  const taskIds = () => ({
    threadId: createId("thread"),
    runId: createId("run"),
    messageId: createId("message"),
  });
  const parent = taskIds();
  const child = taskIds();
  const grandchild = taskIds();
  const leaf = taskIds();
  const expired = new Date("2000-01-01T00:00:00Z");
  for (const task of [parent, child, grandchild, leaf]) {
    const background = task === parent;
    await sql`
      insert into threads(id, lineage_root_thread_id, purpose, title, icon_source, color,
        environment_id, harness_instance_id, model_selection, created_by, created_by_principal_id)
      select ${task.threadId}, ${parent.threadId}, 'task', 'Existing work', 'provisional', 'blue',
        ${owner.environmentId}, ${harnessId}, '{}', ${owner.userId}, id
      from principals where user_id = ${owner.userId}
    `.execute(database);
    await sql`
      insert into messages(id, thread_id, sequence, kind, actor_principal_id, author, content)
      select ${task.messageId}, id, 1, 'input', created_by_principal_id,
        '{"kind":"human","displayName":"Alex"}', '[]'
      from threads where id = ${task.threadId}
    `.execute(database);
    await sql`
      insert into runs(id, thread_id, environment_id, harness_instance_id, model_selection, access_mode,
        activation_input_id, seed_input_id, causal_chain_id, requested_by, actor_principal_id,
        authority_source, run_ordinal, status, phase, background_deadline_at)
      select ${task.runId}, id, environment_id, harness_instance_id, model_selection, access_mode,
        ${task.messageId}, ${task.messageId}, ${chainId}, created_by, created_by_principal_id, '{}', 0,
        ${background ? "running" : "queued"}, ${background ? "background" : "turn"},
        ${background ? expired : null}
      from threads where id = ${task.threadId}
    `.execute(database);
  }
  const attemptId = createId("runAttempt");
  const nodeId = createId("executionNode");
  await sql`
    insert into run_attempts(id, run_id, ordinal, reason, status)
    values (${attemptId}, ${parent.runId}, 0, 'initial', 'current')
  `.execute(database);
  await sql`
    insert into execution_nodes(id, run_id, attempt_id, kind, phases, title, native_ref, status)
    values (${nodeId}, ${parent.runId}, ${attemptId}, 'task', '[]', 'Existing command', 'shell-1', 'running')
  `.execute(database);
  const root = createId("delegation");
  const branch = createId("delegation");
  const tip = createId("delegation");
  await sql`
    insert into delegations(id, initial_input_message_id, objective, origin, status, child_run_id,
      child_thread_id, parent_run_id, parent_thread_id, parent_assignment_id, result_status,
      cancellation_root_id)
    values
      (${root}, ${child.messageId}, 'Cancelled work', 'run', 'cancelled', ${child.runId},
        ${child.threadId}, ${parent.runId}, ${parent.threadId}, null, 'pending', ${root}),
      (${branch}, ${grandchild.messageId}, 'Open child', 'run', 'open', ${grandchild.runId},
        ${grandchild.threadId}, ${child.runId}, ${child.threadId}, ${root}, 'pending', null),
      (${tip}, ${leaf.messageId}, 'Open grandchild', 'run', 'open', ${leaf.runId},
        ${leaf.threadId}, ${grandchild.runId}, ${grandchild.threadId}, ${branch}, 'pending', null)
  `.execute(database);
  const report = RunnerAgentInstructionsReportSchema.parse({
    type: "runner.agent-instructions.report",
    runnerId: owner.runnerId,
    environmentId: owner.environmentId,
    connectionGeneration: 1,
    bootId: `rbt_${randomUUID()}`,
    connectionId: `rcn_${randomUUID()}`,
    connectionLeaseId: `rls_${randomUUID()}`,
    readSequence: 1,
    readAt: new Date().toISOString(),
    result: { status: "present", text: "# Keep the Agent home instructions\n" },
  });

  return {
    readInstructions: () => readAgentHomeInstructions(database, owner.userId, owner.runnerId),
    writeInstructions: () => reportAgentHomeInstructions(database, report, report),
    instructions: report.result,
    async assertMigrated(deadlineFloor: number) {
      expect(await readAgentHomeSettings(database, owner.userId)).toEqual({
        settings,
        file: { status: "valid" },
      });
      expect(
        await database
          .selectFrom("harnessInstances")
          .select("config")
          .where("id", "=", harnessId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ config });
      const run = await database
        .selectFrom("runs")
        .select(["phase", "status", "backgroundHoldsCompletion", "backgroundDeadlineAt"])
        .where("id", "=", parent.runId)
        .executeTakeFirstOrThrow();
      expect(run).toEqual({
        phase: "background",
        status: "running",
        backgroundHoldsCompletion: true,
        backgroundDeadlineAt: expect.any(Date),
      });
      expect(run.backgroundDeadlineAt?.getTime()).toBeGreaterThanOrEqual(deadlineFloor);
      expect(
        await database
          .selectFrom("executionNodes")
          .select(["status", "awaited"])
          .where("id", "=", nodeId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "running", awaited: false });
      const delegations = await database
        .selectFrom("delegations")
        .select(["id", "cancellationRootId", "status"])
        .execute();
      expect(new Map(delegations.map(({ id, ...state }) => [id, state]))).toEqual(
        new Map([
          [root, { cancellationRootId: root, status: "cancelled" }],
          [branch, { cancellationRootId: root, status: "open" }],
          [tip, { cancellationRootId: root, status: "open" }],
        ]),
      );
    },
  };
}

describe("fresh personal/team lineage", () => {
  it("keeps existing profiles local and refuses the old registry after adding hosted tabs", async () => {
    const name = hostedBrowserTabsMigrationName;
    await startBefore(name);
    const { userId } = await seedPersonalFixture(database, "/tmp/opensteer-browser-upgrade");
    const id = createId("browserProfile");
    await sql`insert into browser_profiles (id, owner_id, name)
      values (${id}, ${userId}, 'Personal')`.execute(database);

    const upgrade = await migrateToLatest(database);
    expect(upgrade.error).toBeUndefined();
    expect(upgrade.results?.map((step) => step.migrationName)).toContain(name);
    const profile = await database
      .selectFrom("browserProfiles")
      .select(["ownerId", "name", "hostedBrowserId"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(profile).toEqual({ ownerId: userId, name: "Personal", hostedBrowserId: null });
    for (const table of [
      "hostedBrowserTabs",
      "hostedBrowserVisits",
      "hostedBrowserSessions",
    ] as const) {
      expect(await database.selectFrom(table).selectAll().execute()).toEqual([]);
    }

    await expect(migrateToLatest(database, migrationsBefore(name))).rejects.toMatchObject({
      name: "NewerDatabaseError",
      unknownMigrations: expect.arrayContaining([name]),
    });
    expect((await migrateToLatest(database)).results).toEqual([]);
  });

  it("preserves existing background runs and commands when adding awaited work", async () => {
    await startBefore(taskWorkMigrationName);
    const owner = await seedPersonalFixture(database, "/tmp/opensteer-task-work-upgrade");
    const threadId = createId("thread");
    const harnessId = createId("harnessInstance");
    await sql`
      insert into harness_instances(id, environment_id, driver_kind, name, config, runtime_revision,
        state_kind, enabled, is_default, source_id)
        values (${harnessId}, ${owner.environmentId}, 'codex', 'Codex', '{}', 1, 'isolated', true, true, 'codex')
    `.execute(database);
    await sql`
      insert into threads(id, lineage_root_thread_id, purpose, title, icon_source, color,
        environment_id, harness_instance_id, model_selection, created_by, created_by_principal_id)
        select ${threadId}, ${threadId}, 'task', 'Existing background task', 'provisional', 'blue',
          ${owner.environmentId}, ${harnessId}, '{}', ${owner.userId}, id
        from principals where user_id = ${owner.userId}
    `.execute(database);
    const runId = createId("run");
    const messageId = createId("message");
    const chainId = createId("causalChain");
    const attemptId = createId("runAttempt");
    const nodeId = createId("executionNode");
    const deadline = new Date("2026-12-06T12:00:00Z");
    await sql`
      insert into causal_chains(id, max_delegations, max_autonomous_runs, used_delegations, used_autonomous_runs)
        values (${chainId}, 100, 100, 0, 0);
    `.execute(database);
    await sql`
      insert into messages(id, thread_id, sequence, kind, actor_principal_id, author, content)
        select ${messageId}, id, 1, 'input', created_by_principal_id,
          '{"kind":"human","displayName":"Maya"}', '[]'
        from threads where id = ${threadId}
    `.execute(database);
    await sql`
      insert into runs(id, thread_id, environment_id, harness_instance_id, model_selection,
        access_mode, activation_input_id, seed_input_id, causal_chain_id, requested_by,
        actor_principal_id, authority_source, run_ordinal, status, phase, background_deadline_at)
        select ${runId}, id, environment_id, harness_instance_id, model_selection, access_mode,
          ${messageId}, ${messageId}, ${chainId}, created_by, created_by_principal_id, '{}',
          0, 'running', 'background', ${deadline}
        from threads where id = ${threadId}
    `.execute(database);
    await sql`
      insert into run_attempts(id, run_id, ordinal, reason, status, runner_id)
        values (${attemptId}, ${runId}, 0, 'initial', 'current', ${owner.runnerId})
    `.execute(database);
    await sql`
      insert into execution_nodes(id, run_id, attempt_id, kind, phases, title, native_ref, status)
        values (${nodeId}, ${runId}, ${attemptId}, 'task', '[]', 'Existing command', 'shell-1', 'running')
    `.execute(database);

    await migrateToLatest(database);
    expect(
      await database
        .selectFrom("runAttempts")
        .select("agentHomePath")
        .where("id", "=", attemptId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ agentHomePath: owner.agentHome.path });
    expect(
      await database
        .selectFrom("runs")
        .select(["phase", "status", "backgroundDeadlineAt", "backgroundHoldsCompletion"])
        .where("id", "=", runId)
        .executeTakeFirstOrThrow(),
    ).toEqual({
      phase: "background",
      status: "running",
      backgroundDeadlineAt: deadline,
      backgroundHoldsCompletion: true,
    });
    expect(
      await database
        .selectFrom("executionNodes")
        .select(["runId", "attemptId", "title", "status", "awaited"])
        .where("id", "=", nodeId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ runId, attemptId, title: "Existing command", status: "running", awaited: false });
  });

  it("upgrades waiting edits without touching their messages or leases", async () => {
    await startBefore(waitingInputEditsMigrationName);
    const ownerFixture = await seedPersonalFixture(database, "/tmp/opensteer-waiting-upgrade");
    const { userId } = ownerFixture;
    const thread = await legacyTask(ownerFixture, "waiting-upgrade");
    const input = await legacyQueuedInput({
      threadId: thread.id,
      requestedBy: userId,
      idempotencyKey: "waiting-upgrade",
      content: [{ type: "text", text: "Original" }],
    });
    await migrateToLatest(database);
    expect(
      await database
        .selectFrom("messages")
        .select(["revision", "editedAt"])
        .where("id", "=", input.message.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ revision: 0, editedAt: null });
    expect(await database.selectFrom("messageRevisions").selectAll().execute()).toEqual([]);
    expect(
      await database
        .selectFrom("threadWorkInputs")
        .select(["editLeaseId", "editLeaseSessionId", "editLeaseExpiresAt"])
        .execute(),
    ).toEqual([{ editLeaseId: null, editLeaseSessionId: null, editLeaseExpiresAt: null }]);
  });
  it("drops stored background model choices from databases made before settings.json held them", async () => {
    await startBefore(agentHomeSettingsMigrationName);
    await seedPersonalFixture(database, "/tmp/fixture-agent-home");
    await sql`alter table personal_settings add column background_model_preferences jsonb not null default '{"roles":{},"excludedAccounts":[]}'`.execute(
      database,
    );
    await migrateToLatest(database);
    expect(
      (
        await sql`select column_name from information_schema.columns where table_name='personal_settings' and column_name='background_model_preferences'`.execute(
          database,
        )
      ).rows,
    ).toEqual([]);
    expect(await database.selectFrom("agentHomeSettings").selectAll().execute()).toEqual([]);
  });
  it("gives existing connections their old authority, backfills connection-written inputs, and exposes lineage through the work view", async () => {
    await startBefore(agentGrantsMigrationName);
    const owner = await seedPersonalFixture(database, "/tmp/fixture-agent-home");
    const connectionId = `mcn_${crypto.randomUUID()}`;
    await sql`insert into agent_connections (id,user_id,label,client_name,access_mode,resource,token_hash,expires_at)
      values (${connectionId},${owner.userId},'Agent','Agent','auto','https://h.example/internal/v1/mcp','hash',now() + interval '1 day')`.execute(
      database,
    );
    const delegated = await legacyTask(owner, "Delegated");
    const own = { id: createId("thread") };
    await sql`insert into threads (id,lineage_root_thread_id,purpose,listed,title,icon_source,color,environment_id,
        harness_instance_id,model_selection,created_by,created_by_principal_id)
      select ${own.id},${own.id},purpose,listed,'Own',icon_source,color,environment_id,harness_instance_id,
        model_selection,created_by,created_by_principal_id
      from threads where id = ${delegated.id}`.execute(database);
    // Rows as a Host before 0100_agent_grants wrote them: the connection is named only in the input's source.
    const queued = async (threadId: string, key: string, source: object) => {
      const messageId = createId("message");
      const chainId = createId("causalChain");
      const runId = createId("run");
      await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs) values(${chainId},100,100,0,0)`.execute(
        database,
      );
      await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content)
        select ${messageId},id,next_message_sequence,'input',created_by_principal_id,'{"kind":"human","displayName":"A"}'::jsonb,'[]'::jsonb
        from threads where id=${threadId}`.execute(database);
      await sql`insert into thread_inputs(message_id,thread_id,actor_principal_id,authority_source,causal_chain_id,idempotency_key,policy,queue_rank,request_fingerprint,requested_by,state)
        select ${messageId},id,created_by_principal_id,${JSON.stringify(source)}::jsonb,${chainId},${key},'queue',next_message_sequence,'fixture',created_by,'pending'
        from threads where id=${threadId}`.execute(database);
      await sql`insert into runs(id,thread_id,environment_id,harness_instance_id,model_selection,access_mode,activation_input_id,seed_input_id,causal_chain_id,requested_by,actor_principal_id,authority_source,run_ordinal,status)
        select ${runId},id,environment_id,harness_instance_id,model_selection,access_mode,${messageId},${messageId},${chainId},created_by,created_by_principal_id,'{}',0,'queued'
        from threads where id=${threadId}`.execute(database);
      return { message: { id: messageId }, run: { id: runId } };
    };
    const sent = await queued(delegated.id, "connection-sent", {
      kind: "connection",
      connectionId,
      userId: owner.userId,
    });
    const typed = await queued(own.id, "person-typed", {
      kind: "user-session",
      userId: owner.userId,
    });
    await sql`insert into plugin_executions (id,owner_user_id,thread_id,run_id,caller,mode,state)
      values ('legacy-connected',${owner.userId},${delegated.id},${sent.run.id},'delegated','automatic','running'),
             ('legacy-personal',${owner.userId},${own.id},${typed.run.id},'personal','automatic','running')`.execute(
      database,
    );
    await migrateToLatest(database);
    expect(
      await database
        .selectFrom("agentConnections")
        .select(["grant", "grantRevision", "consentVersion", "clientFingerprint", "removedAt"])
        .executeTakeFirstOrThrow(),
    ).toEqual({
      grant: { scope: "everything" },
      grantRevision: 1,
      consentVersion: 1,
      clientFingerprint: null,
      removedAt: null,
    });
    expect(
      await database
        .selectFrom("threads")
        .select(["id", "originConnectionId"])
        .where("id", "in", [delegated.id, own.id] as never)
        .orderBy("title")
        .execute(),
    ).toEqual([
      // Existing tasks stay the person's: a mutable queue order never proves lineage.
      { id: delegated.id, originConnectionId: null },
      { id: own.id, originConnectionId: null },
    ]);
    expect(
      await database
        .selectFrom("threadInputs")
        .select(["messageId", "connectionId"])
        .where("threadId", "in", [delegated.id, own.id] as never)
        .orderBy("idempotencyKey")
        .execute(),
    ).toEqual([
      { messageId: sent.message.id, connectionId },
      { messageId: typed.message.id, connectionId: null },
    ]);
    expect(
      await database
        .selectFrom("runs")
        .select(["id", "connectionId"])
        .orderBy("connectionId")
        .execute(),
    ).toEqual([
      // A Run still queued from a connection's input works for that connection, not the person.
      { id: sent.run.id, connectionId },
      { id: typed.run.id, connectionId: null },
    ]);
    // Dequeue reads inputs through `thread_work_inputs`, so the view must carry the new column.
    expect(
      await database
        .selectFrom("threadWorkInputs")
        .select(["messageId", "connectionId"])
        .where("threadId", "in", [delegated.id, own.id] as never)
        .orderBy("idempotencyKey")
        .execute(),
    ).toEqual([
      { messageId: sent.message.id, connectionId },
      { messageId: typed.message.id, connectionId: null },
    ]);
    expect(await database.selectFrom("triggers").select("originConnectionId").execute()).toEqual(
      [],
    );
    expect(
      await database
        .selectFrom("pluginExecutions")
        .select(["id", "connectionId", "engineProcess"])
        .orderBy("id")
        .execute(),
    ).toEqual([
      { id: "legacy-connected", connectionId, engineProcess: null },
      { id: "legacy-personal", connectionId: null, engineProcess: null },
    ]);
    const connections = new AgentConnectionStore(database);
    await connections.revoke(owner.userId, connectionId);
    const pluginAttempts = async () =>
      outstandingAttempts(await connectionAttempts(database, connectionId))
        .filter(({ kind }) => kind === "plugin")
        .map(({ id }) => id);
    expect(await pluginAttempts()).toEqual(["legacy-connected"]);
    for (const state of ["interrupted", "cancelled"] as const) {
      await database
        .updateTable("pluginExecutions")
        .set({ state })
        .where("id", "=", "legacy-connected")
        .execute();
      expect(await pluginAttempts()).toEqual(["legacy-connected"]);
    }
    expect((await connections.list(owner.userId, { includeRevoked: true }))[0]?.state).toBe(
      "stopping",
    );
    await database
      .updateTable("pluginExecutions")
      .set({ terminalEvidenceAt: new Date() })
      .where("id", "=", "legacy-connected")
      .execute();
    expect(await pluginAttempts()).toEqual([]);
  });
  it("added agent sessions without touching existing tasks, and 0201_agent_entity_contract took them away", async () => {
    await startBefore(agentSessionsMigrationName);
    const owner = await seedPersonalFixture(database, "/tmp/fixture-agent-home");
    const existing = await legacyTask(owner, "Existing");
    await migrateToLatest(database, migrationsBefore("0102_chrome_live_tabs_source"));
    expect(
      (await sql`select worker from threads where id = ${existing.id}`.execute(database)).rows,
    ).toEqual([{ worker: "native" }]);
    // A task worked by an external agent always belonged to a connection's lineage.
    await expect(
      sql`update threads set worker = 'external' where id = ${existing.id}`.execute(database),
    ).rejects.toMatchObject({ constraint: "threads_external_worker_lineage" });
    const reserved = async () =>
      sql`insert into harness_instances (id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id,removed_at)
        select ${createId("harnessInstance")},environment_id,'external-agent','Connected agent','{}',1,'isolated',false,false,'external-agent',now()
        from threads where id = ${existing.id}`.execute(database);
    await reserved();
    await expect(reserved()).rejects.toMatchObject({
      constraint: "harness_instances_external_agent",
    });
    await migrateToLatest(database);
    // An agent works with no task now: no worker, and no engine reserved for one.
    expect(
      (
        await sql`select column_name from information_schema.columns
          where table_schema = 'public' and table_name = 'threads' and column_name = 'worker'`.execute(
          database,
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await sql`select id from harness_instances where driver_kind = 'external-agent'`.execute(
          database,
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await sql`select id from threads where id = ${existing.id}`.execute(database)).rows,
    ).toEqual([{ id: existing.id }]);
    const profile = createId("browserProfile");
    await sql`insert into browser_profiles (id,owner_id,name) values (${profile},${owner.userId},'Work')`.execute(
      database,
    );
    expect(
      await database.selectFrom("browserProfiles").select("purpose").executeTakeFirstOrThrow(),
    ).toEqual({ purpose: "person" });
    await expect(
      sql`update browser_profiles set purpose = 'shared' where id = ${profile}`.execute(database),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps every plugin a person registered under one name, each later one under a free name", async () => {
    await startBefore(onePluginPerOwnerNameMigrationName);
    const { userId } = await seedPersonalFixture(database, "/tmp/fixture-agent-home");
    const plugin = (id: string, name: string, createdAt: string) => ({
      id,
      name,
      scope: "deployment" as const,
      source: jsonValue({}),
      installedBy: userId,
      currentVersionId: null,
      createdAt: new Date(createdAt),
      updatedAt: new Date(createdAt),
    });
    await historicalPluginSchema(database)
      .insertInto("plugins")
      .values([
        plugin("iin_00000000-0000-4000-8000-0000000000aa", "office-light", "2026-11-01T00:00:00Z"),
        plugin("iin_00000000-0000-4000-8000-0000000000bb", "office-light", "2026-11-01T00:00:01Z"),
        // Already holds the name the duplicate above would first be given.
        plugin(
          "iin_00000000-0000-4000-8000-0000000000cc",
          "office-light-000000bb",
          "2026-11-01T00:00:02Z",
        ),
        // Ends like the second, so its first two choices are taken, one by this migration.
        plugin("iin_00000000-0000-4000-8000-1000000000bb", "office-light", "2026-11-01T00:00:03Z"),
      ])
      .execute();
    await migrateToLatest(database, migrationsBefore(personalCurrentStateMigrationName));
    expect(
      await historicalPluginSchema(database)
        .selectFrom("plugins")
        .select(["id", "name"])
        .orderBy("id")
        .execute(),
    ).toEqual([
      { id: "iin_00000000-0000-4000-8000-0000000000aa", name: "office-light" },
      { id: "iin_00000000-0000-4000-8000-0000000000bb", name: "office-light-000000bb-2" },
      { id: "iin_00000000-0000-4000-8000-0000000000cc", name: "office-light-000000bb" },
      { id: "iin_00000000-0000-4000-8000-1000000000bb", name: "office-light-000000bb-3" },
    ]);
    await expect(
      historicalPluginSchema(database)
        .insertInto("plugins")
        .values(
          plugin(
            "iin_00000000-0000-4000-8000-0000000000dd",
            "office-light",
            "2026-11-02T00:00:00Z",
          ),
        )
        .execute(),
    ).rejects.toThrow(/plugins_owner_name/u);
    await migrateToLatest(database);
    expect(await database.selectFrom("plugins").select("name").orderBy("name").execute()).toEqual(
      [
        "office-light",
        "office-light-000000bb",
        "office-light-000000bb-2",
        "office-light-000000bb-3",
      ].map((name) => ({ name })),
    );
    const upgraded = await catalog();
    expect(freshCatalog).toEqual(upgraded);
  });
  it("records no package format for a plugin version stored before formats were recorded", async () => {
    await startBefore(pluginPackageFormatMigrationName);
    const { userId } = await seedPersonalFixture(database, "/tmp/fixture-agent-home");
    await sql`insert into plugins(id, name, scope, source, installed_by, current_version_id)
      values ('iin_00000000-0000-4000-8000-0000000000aa', 'office-light', 'deployment', '{}',
        ${userId}, 'version-before')`.execute(database);
    await sql`insert into plugin_versions(id, plugin_id, digest, manifest)
      values ('version-before', 'iin_00000000-0000-4000-8000-0000000000aa', ${"a".repeat(64)},
        '{"name":"office-light"}')`.execute(database);
    await migrateToLatest(database);
    expect(
      await database
        .selectFrom("pluginVersions")
        .select(["version", "packageDigest", "packageFormat"])
        .execute(),
    ).toEqual([{ version: 1, packageDigest: "a".repeat(64), packageFormat: null }]);
  });
  it("drops specialist storage and settings from databases made before specialists were removed", async () => {
    await startBefore(dropSpecialistsMigrationName);
    const { userId } = await seedPersonalFixture(database, "/tmp/fixture-agent-home");
    await sql`create table specialists (id text primary key);
      alter table threads add column specialist_id text;
      alter table plugin_versions add column specialist_manifest jsonb`.execute(database);
    const skill = { kind: "skill", fullName: "notes" };
    const specialist = { kind: "specialist", pluginId: "p", ownerUserId: userId };
    await sql`insert into plugin_owner_settings (owner_user_id, target_key, target, enabled, revision)
      values (${userId}, 'specialist', ${JSON.stringify(specialist)}::jsonb, false, 1),
        (${userId}, 'skill', ${JSON.stringify(skill)}::jsonb, false, 1)`.execute(database);
    await migrateToLatest(database);
    expect(
      (
        await sql`select table_name, column_name from information_schema.columns where table_schema='public' and (table_name='specialists' or column_name in ('specialist_id','specialist_manifest'))`.execute(
          database,
        )
      ).rows,
    ).toEqual([]);
    expect(await database.selectFrom("pluginOwnerSettings").select("target").execute()).toEqual([
      { target: skill },
    ]);
  });
  it("drops service integrations and keeps device, messaging and local-server rows", async () => {
    await startBefore(dropSpecialistsMigrationName);
    const person = await seedPersonalFixture(database, "/tmp/fixture-agent-home");
    const { userId, runnerId } = person;
    // The storage only databases made before this migration have.
    await sql`create table integration_provider_applications (id text primary key);
      create table mcp_oauth_credentials (connection_id text primary key);
      create table integration_application_source_defaults (provider text primary key);
      alter table integration_connections add column provider_application_id text,
        add column application_source jsonb, add column auth_method_id text,
        add column authorization_digest text, add column granted_scopes jsonb;
      alter table integration_installations add column adapter_snapshot jsonb;
      alter table integration_auth_attempts add column result_connection_id text;
      alter table integration_connections drop constraint integration_connections_connection_kind_check;
      alter table integration_installations drop constraint integration_installations_source_kind_check`.execute(
      database,
    );
    const installation = (id: string, sourceKind: string, pluginId: string | null) =>
      sql`insert into integration_installations
        (id, name, title, description, plugin_id, source_kind, trust, manifest, provenance, status, revision)
        values (${id}, ${id}, ${id}, '', ${pluginId}, ${sourceKind}, 'built-in', '{}', '{}', 'active', 1)`.execute(
        database,
      );
    const server = (id: string, installationId: string, transport: object, requirement: object) =>
      sql`insert into integration_servers
        (id, installation_id, name, transport, connection_requirement, status, tool_generation)
        values (${id}, ${installationId}, 'default', ${JSON.stringify(transport)}::jsonb,
          ${JSON.stringify(requirement)}::jsonb, 'active', 1)`.execute(database);
    const connection = (id: string, kind: string, serverId: string | null) =>
      sql`insert into integration_connections
        (id, owner_user_id, connection_kind, provider, connection_method, status, display_name,
          capabilities, integration_server_id, granted_scopes, runner_id, device_id, integration_definition_id)
        values (${id}, ${userId}, ${kind}, ${kind}, 'computer', 'connected', ${id}, '[]',
          ${serverId}, '[]', ${kind === "computer" ? runnerId : null}, ${kind === "computer" ? runnerId : null},
          ${kind === "computer" ? "apple-calendar" : null})`.execute(database);
    const grant = (id: string, installationId: string, connectionId: string | null) =>
      sql`insert into integration_grants
        (access, id, owner_user_id, installation_id, connection_id, alias, is_default, created_by, status)
        values ('read', ${id}, ${userId}, ${installationId}, ${connectionId}, ${id}, false, ${userId},
          'active')`.execute(database);
    await installation("device", "built-in", null);
    await server(
      "device-server",
      "device",
      { type: "computer", definitionId: "apple-calendar" },
      {
        kind: "computer",
        definitionId: "apple-calendar",
      },
    );
    await installation("local", "plugin", "local-plugin");
    await server(
      "local-server",
      "local",
      { type: "runner", runnerId: null, launch: { type: "stdio", command: "./tv" } },
      { kind: "none" },
    );
    await installation("gmail", "built-in", null);
    await server(
      "gmail-server",
      "gmail",
      { type: "adapter", adapter: "openapi", definitionId: "gmail" },
      {
        kind: "provider",
        definitionId: "gmail",
        provider: "google",
        providerApplicationRequired: true,
      },
    );
    await installation("remote", "remote-mcp", null);
    await server(
      "remote-server",
      "remote",
      { type: "streamable-http", url: "https://mcp.example.test", headers: {} },
      { kind: "mcp-oauth" },
    );
    await connection("computer-connection", "computer", "device-server");
    await connection("channel-connection", "channel", null);
    await connection("google-account", "provider-account", null);
    await connection("mcp-account", "mcp-oauth", "remote-server");
    await sql`insert into mcp_oauth_credentials values ('mcp-account');
      insert into integration_provider_applications values ('google-app')`.execute(database);
    const channelCredential = createId("credential");
    const serviceCredential = createId("credential");
    for (const [id, connectionId] of [
      [channelCredential, "channel-connection"],
      [serviceCredential, "google-account"],
    ] as const) {
      await sql`insert into credentials(id,owner_id,name,provider,encrypted_payload,encryption_key_version,metadata)
        values(${id},${userId},${connectionId},'fixture',${Buffer.from("sealed-fixture")},1,'{}')`.execute(
        database,
      );
      await sql`update integration_connections set credential_id=${id} where id=${connectionId}`.execute(
        database,
      );
      await sql`insert into credential_access_audit(id,actor_id,credential_id,connection_id,purpose)
        values(${connectionId},${userId},${id},${connectionId},'channel-transport')`.execute(
        database,
      );
    }
    await grant("device-grant", "device", "computer-connection");
    await grant("local-grant", "local", null);
    await grant("gmail-grant", "gmail", "google-account");
    await grant("remote-grant", "remote", "mcp-account");
    await sql`insert into plugin_owner_settings (owner_user_id, target_key, target, enabled, revision)
      values (${userId}, '["service","gmail"]', '{"kind":"service","definitionId":"gmail"}', false, 1),
        (${userId}, '["device-app","apple-calendar"]', '{"kind":"device-app","definitionId":"apple-calendar"}', false, 1),
        (${userId}, '["plugin","local-plugin"]', '{"kind":"plugin","pluginId":"local-plugin"}', false, 2)`.execute(
      database,
    );

    await sql`create unique index if not exists integration_connections_definition_identity_unique
      on integration_connections(integration_definition_id, external_tenant_id, external_identity_id)
      nulls not distinct where connection_kind='provider-account' and external_identity_id is not null and status<>'revoked'`.execute(
      database,
    );
    const task = await legacyTask(person, "Existing task");
    const input = await legacyQueuedInput({
      threadId: task.id,
      requestedBy: userId,
      idempotencyKey: "service-upgrade-input",
      content: [{ type: "text", text: "Existing task" }],
    });
    const run = { id: input.run!.id, environmentId: person.environmentId };
    await sql`update runs set status='completed', completed_at=now() where id=${run.id}`.execute(
      database,
    );
    const seedTrigger = async (
      name: string,
      source: object,
      kind: "schedule" | "watch",
      program: string,
    ) => {
      const triggerId = createId("trigger");
      const revisionId = createId("triggerRevision");
      await database.transaction().execute(async (tx) => {
        await sql`insert into triggers(id,anchor_thread_id,created_by,idempotency_key,request_fingerprint,
          name,kind,status,current_revision_id,consecutive_failures)
          values(${triggerId},${task.id},${userId},${name},${name},${name},${kind},'active',${revisionId},0)`.execute(
          tx,
        );
        await sql`insert into trigger_revisions(id,trigger_id,ordinal,source,program,created_by)
          values(${revisionId},${triggerId},1,${JSON.stringify(source)}::jsonb,
            ${JSON.stringify({ language: "javascript", source: program, toolContractVersion: 4 })}::jsonb,${userId})`.execute(
          tx,
        );
        if (kind === "watch")
          await sql`insert into trigger_watch_activations(id,trigger_id,revision_id,environment_id,
            anchor_thread_id,created_by,desired,observed,execution_generation,restart_count,
            consecutive_failures,stdout_tail,stderr_tail)
            values(${createId("triggerWatchActivation")},${triggerId},${revisionId},${person.environmentId},
              ${task.id},${userId},'active','starting',1,0,0,'','')`.execute(tx);
      });
      return {
        trigger: { id: triggerId },
        revision: {
          id: revisionId,
          program: { language: "javascript", source: program, toolContractVersion: 5 },
        },
      };
    };
    const schedule = {
      kind: "schedule",
      schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
    };
    const savedSchedule = await seedTrigger(
      "Saved schedule",
      schedule,
      "schedule",
      'export default async ({opensteer}) => opensteer.callTool("opensteer_task_list", {})',
    );
    const savedWatch = await seedTrigger(
      "Saved watch",
      { kind: "watch" },
      "watch",
      'export default async ({opensteer}) => { await opensteer.callTool("opensteer_task_list", {}); await new Promise(() => setInterval(() => {}, 1000)); }',
    );
    const retiredSchedule = await seedTrigger(
      "Schedule using a retired tool",
      schedule,
      "schedule",
      'export default async ({opensteer}) => opensteer.callTool("integration_call", {})',
    );
    const removedRequests: string[] = [];
    const keptRequests: string[] = [];
    for (const [kind, installationId, manifest] of [
      ["integration.install", "gmail", null],
      ["integration.input", "remote", null],
      ["integration.access", "gmail", null],
      [
        "integration.access",
        null,
        { kind: "catalog", definition: { id: "gmail", adapter: "openapi" } },
      ],
      ["integration.access", "device", null],
      ["integration.access", "local", null],
    ] as const) {
      const id = createId("request");
      const keep = installationId === "device" || installationId === "local";
      (keep ? keptRequests : removedRequests).push(id);
      const payload = {
        kind,
        access: "read",
        installationId,
        manifest,
        reason: "Existing request",
        requestedConnectionId: null,
        requestedServerId: null,
      };
      await sql`insert into requests (id,kind,mode,status,originating_thread_id,originating_run_id,call_id,requested_by,required_actor,presentation,payload)
        values (${id},${kind},'durable','pending',${task.id},${run.id},${id},${userId},'requester',
        '{"kind":"external","title":"Existing request","subject":{"kind":"integration.access","id":"app"}}',${JSON.stringify(payload)}::jsonb)`.execute(
        database,
      );
      await sql`insert into integration_request_details(request_id,access,installation_id,manifest) values(${id},'read',${installationId},${JSON.stringify(manifest)}::jsonb)`.execute(
        database,
      );
      await sql`insert into request_continuations(request_id,status) values(${id},'waiting')`.execute(
        database,
      );
      const row = await database
        .selectFrom("requests")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const request = keep ? requestFromRow(row) : { id, kind, payload };
      for (const type of [
        "request.opened",
        "request.updated",
        "request.resolved",
        "request.cancelled",
      ]) {
        await sql`update deployment_event_state set sequence=sequence+1`.execute(database);
        await sql`insert into deployment_events(deployment_id,sequence,event_id,thread_id,run_id,environment_id,type,data)
          select deployment_id,sequence,${createId("event")},${task.id},${run.id},${run.environmentId},${type},
          ${JSON.stringify(type === "request.cancelled" ? { requestId: id, reason: "resource-deleted" } : { request: type === "request.resolved" ? { ...request, status: "declined", resolvedAt: new Date().toISOString(), resolvedBy: userId, response: { kind: "external", value: { decision: "declined" } } } : request })}::jsonb from deployment_event_state`.execute(
          database,
        );
      }
    }
    for (const [kind, payload] of [
      ["integration.install", {}],
      ["integration.input", {}],
      ["integration.access", { installationId: "gmail", manifest: null }],
      [
        "integration.access",
        { installationId: null, manifest: { kind: "catalog", definition: { adapter: "openapi" } } },
      ],
    ] as const) {
      const id = createId("request");
      for (const [type, data] of [
        ["request.opened", { request: { id, kind, payload } }],
        ["request.cancelled", { requestId: id, reason: "resource-deleted" }],
      ] as const) {
        await sql`update deployment_event_state set sequence=sequence+1`.execute(database);
        await sql`insert into deployment_events(deployment_id,sequence,event_id,thread_id,run_id,environment_id,type,data)
          select deployment_id,sequence,${createId("event")},${task.id},${run.id},${run.environmentId},${type},
          ${JSON.stringify(data)}::jsonb from deployment_event_state`.execute(database);
      }
    }
    await sql`create schema plugin_engine; create table plugin_engine.kept_data(id text primary key);
      insert into plugin_engine.kept_data values('engine-data')`.execute(database);
    const toolEventId = createId("event");
    await sql`update deployment_event_state set sequence=sequence+1`.execute(database);
    await sql`insert into deployment_events(deployment_id,sequence,event_id,thread_id,run_id,environment_id,type,data)
      select deployment_id,sequence,${toolEventId},${task.id},${run.id},${run.environmentId},'tool.started',
      '{"callId":"old-call","tool":{"name":"integration_call","namespace":"opensteer"},"arguments":{},"integration":{"integration":"Gmail"}}' from deployment_event_state`.execute(
      database,
    );
    await migrateToLatest(
      database,
      migrationsBefore(pluginFinalCutoverMigrationName, { personalCurrentState: false }),
    );

    expect(
      (
        await sql<{
          indexname: string;
        }>`select indexname from pg_indexes where schemaname = 'public'
        and indexname in ('messages_created_at', 'thread_inputs_updated_at') order by indexname`.execute(
          database,
        )
      ).rows,
    ).toEqual([{ indexname: "messages_created_at" }, { indexname: "thread_inputs_updated_at" }]);
    expect(
      (await database.selectFrom("requests").select("id").execute()).map(({ id }) => id).sort(),
    ).toEqual(keptRequests.sort());
    expect(
      (
        await database
          .withTables<import("./schema.js").PrePluginTables>()
          .selectFrom("integrationRequestDetails")
          .select("requestId")
          .execute()
      )
        .map(({ requestId }) => requestId)
        .sort(),
    ).toEqual(keptRequests.sort());
    const historical = await sql<{ data: { request?: { id: string }; requestId?: string } }>`
      select data from deployment_events where type like 'request.%'`.execute(database);
    expect(historical.rows.map(({ data }) => data.request?.id ?? data.requestId).sort()).toEqual(
      keptRequests.flatMap((id) => Array<string>(4).fill(id)).sort(),
    );
    const oldTool = (
      await sql<{
        data: unknown;
      }>`select data from deployment_events where event_id=${toolEventId}`.execute(database)
    ).rows[0]!;
    expect(oldTool.data).toMatchObject({ tool: { name: "retired_service", namespace: "history" } });
    expect(oldTool.data).not.toHaveProperty("integration");
    expect((await sql`select * from plugin_engine.kept_data`.execute(database)).rows).toEqual([
      { id: "engine-data" },
    ]);
    await sql`drop schema plugin_engine cascade`.execute(database);
    const ids = async (table: string) =>
      (
        await sql<{ id: string }>`select id from ${sql.table(table)} order by id`.execute(database)
      ).rows.map(({ id }) => id);
    expect(await ids("integration_installations")).toEqual(["device", "local"]);
    expect(await ids("integration_servers")).toEqual(["device-server", "local-server"]);
    expect(await ids("integration_connections")).toEqual([
      "channel-connection",
      "computer-connection",
    ]);
    expect(await ids("integration_grants")).toEqual(["device-grant", "local-grant"]);
    expect(await ids("credentials")).toEqual([channelCredential]);
    expect(
      (
        await sql<{
          name: string | null;
        }>`select to_regclass('public.integration_connections_definition_identity_unique')::text as name`.execute(
          database,
        )
      ).rows,
    ).toEqual([{ name: null }]);
    expect(await ids("credential_access_audit")).toEqual(["channel-connection"]);
    expect(await database.selectFrom("pluginOwnerSettings").select("targetKey").execute()).toEqual(
      [],
    );
    expect(
      await database
        .selectFrom("pluginAgentSettings")
        .select(["pluginId", sql<string>`access`.as("access")])
        .orderBy("pluginId")
        .execute(),
    ).toEqual([
      { pluginId: "app_device_computer-connection", access: "off" },
      { pluginId: "app_server_local-server", access: "off" },
    ]);
    // Before 0057 drops the legacy program column, verify 0034 upgraded v4 -> v5 on clean rows only.
    for (const saved of [savedSchedule, savedWatch]) {
      expect(
        (
          await sql<{
            program: unknown;
          }>`select program from trigger_revisions where id = ${saved.revision.id}`.execute(
            database,
          )
        ).rows[0],
      ).toMatchObject({ program: saved.revision.program });
    }
    expect(
      (
        await sql<{
          program: unknown;
        }>`select program from trigger_revisions where id = ${retiredSchedule.revision.id}`.execute(
          database,
        )
      ).rows[0],
    ).toMatchObject({ program: { toolContractVersion: 4 } });
    await migrateToLatest(database, beforePluginCutover);
    await expect(
      sql`insert into integration_connections
        (id, owner_user_id, connection_kind, provider, connection_method, status, display_name, capabilities)
        values ('late-account', ${userId}, 'provider-account', 'google', 'computer', 'connected',
          'Late', '[]')`.execute(database),
    ).rejects.toThrow("integration_connections_connection_kind_check");
    await migrateToLatest(database);
    const triggers = new TriggerStore(database);
    for (const saved of [savedSchedule, savedWatch]) {
      const detail = await triggers.getForOwner(saved.trigger.id, userId, 1);
      expect(detail?.revision.script).toBeNull();
      expect(detail?.revision.legacySource).toBe(saved.revision.program.source);
      expect(detail?.trigger.status).toBe("paused");
    }
    const retiredDetail = await triggers.getForOwner(retiredSchedule.trigger.id, userId, 1);
    expect(retiredDetail?.revision.script).toBeNull();
    expect(retiredDetail?.revision.legacySource).toBe(retiredSchedule.revision.program.source);
    expect(
      (await triggers.getForOwner(savedWatch.trigger.id, userId, 1))?.activation,
    ).toMatchObject({
      desired: "stopped",
    });
    expect(
      (
        await sql`select table_name, column_name from information_schema.columns where table_schema='public'
          and (table_name in ('integration_provider_applications', 'mcp_oauth_credentials', 'integration_application_source_defaults')
            or column_name in ('provider_application_id', 'application_source', 'auth_method_id', 'authorization_digest', 'granted_scopes', 'adapter_snapshot', 'result_connection_id'))`.execute(
          database,
        )
      ).rows,
    ).toEqual([]);
    expect(
      (await database.selectFrom("requests").select("id").execute()).map(({ id }) => id).sort(),
    ).toEqual(keptRequests.sort());
    expect(
      await database
        .selectFrom("toolCalls")
        .select("tool")
        .where("callId", "=", "old-call")
        .executeTakeFirst(),
    ).toMatchObject({ tool: { name: "retired_service", namespace: "history" } });
  });
  it("upgrades existing queued inputs with fresh context disabled in the table and work view", async () => {
    await startBefore("0005_thread_input_fresh_context");
    const ownerFixture = await seedPersonalFixture(database, "/tmp/fixture-agent-home");
    const { userId } = ownerFixture;
    const thread = await legacyTask(ownerFixture, "before-fresh-context");
    const input = await legacyQueuedInput({
      content: [{ type: "text", text: "Already queued" }],
      idempotencyKey: "before-upgrade",
      requestedBy: userId,
      threadId: thread.id,
    });
    await migrateToLatest(database);
    for (const table of ["threadInputs", "threadWorkInputs"] as const) {
      expect(
        await database.selectFrom(table).select(["messageId", "freshContext"]).execute(),
      ).toEqual([{ messageId: input.message.id, freshContext: false }]);
    }
  });
  it("keeps no Account directory: no projection queue, provider row or trigger feeding them", async () => {
    await useSnapshot(atLatest);
    const left = await sql<{ name: string }>`
      select table_name as name from information_schema.tables
        where table_schema = 'public' and table_name like 'account_directory%'
      union all
      select tgname::text from pg_trigger where tgname like '%account_directory%'
      union all
      select proname::text from pg_proc where proname like '%account_directory%'
    `.execute(database);
    expect(left.rows).toEqual([]);
  });
  it("preserves personal operation journals and production upsert identities", async () => {
    await useSnapshot(atLatest);
    const operation = (
      await sql<{
        dataType: string;
      }>`select data_type from information_schema.columns where table_schema='public' and table_name='personal_remote_account_link' and column_name='account_operation'`.execute(
        database,
      )
    ).rows;
    expect(operation).toEqual([{ dataType: "jsonb" }]);
    const revision = (
      await sql<{
        columnDefault: string;
      }>`select column_default from information_schema.columns where table_schema='public' and table_name='delegations' and column_name='revision'`.execute(
        database,
      )
    ).rows;
    expect(revision).toEqual([{ columnDefault: "1" }]);
    expect(
      (
        await sql`select table_name,column_name,data_type,is_nullable from information_schema.columns where table_schema='public' and ((table_name='plugin_owner_settings' and column_name='revision') or (table_name='personal_desktop_update' and column_name='detail')) order by table_name`.execute(
          database,
        )
      ).rows,
    ).toEqual([
      {
        tableName: "personal_desktop_update",
        columnName: "detail",
        dataType: "text",
        isNullable: "YES",
      },
      {
        tableName: "plugin_owner_settings",
        columnName: "revision",
        dataType: "integer",
        isNullable: "NO",
      },
    ]);
    const constraints = (
      await sql<{
        name: string;
        definition: string;
      }>`select conname as name,pg_get_constraintdef(oid) as definition from pg_constraint where conrelid = 'browser_session_uses'::regclass and contype='u' order by conname`.execute(
        database,
      )
    ).rows;
    expect(constraints).toEqual([
      {
        name: "browser_session_uses_identity",
        definition:
          "UNIQUE NULLS NOT DISTINCT (session_id, thread_id, connection_id, run_id, tab_id)",
      },
    ]);
    const indexes = await catalog();
    expect(indexes.find(({ name }) => name === "delegations_result_message")?.definition).toMatch(
      /^CREATE INDEX .*\(result_message_id\)/u,
    );
    expect(
      indexes.find(({ name }) => name === "automation_failure_notices_occurrence_id_key")
        ?.definition,
    ).toContain("UNIQUE INDEX");
    expect(indexes.find(({ name }) => name === "threads_creator_created")?.definition).toContain(
      "created_by, created_at DESC, id DESC",
    );
  });
  it("keeps a device's switches in one record: the device's, never a copy on its Runner", async () => {
    await useSnapshot(atLatest);
    // A Runner row once held its computer's switches. The Device holds them now, and
    // a second copy is how a decision would one day read the wrong one.
    const columns = await sql<{ name: string }>`
      select column_name as name from information_schema.columns
      where table_schema = 'public' and table_name = 'runners'
        and column_name in ('access_policy', 'access_policy_revision')
    `.execute(database);
    expect(columns.rows).toEqual([]);
  });

  it("migrates existing device policies without widening shell access or binding sessions", async () => {
    await startBefore("0008_devices");
    const fixture = await seedPersonalFixture(database, "/tmp/pre-devices-home");
    const original = { reach: "nobody", commands: false, forwarding: true, shares: [] };
    await sql`update runners set access_policy = ${JSON.stringify(original)}::jsonb`.execute(
      database,
    );
    const policy = async () =>
      (
        await database
          .selectFrom("devices")
          .select("accessPolicy")
          .where("id", "=", DeviceIdSchema.parse(fixture.runnerId))
          .executeTakeFirstOrThrow()
      ).accessPolicy;
    const intermediate = await new Migrator({
      db: database,
      provider: migrationsBefore("0143_tasks_on_every_computer"),
    }).migrateToLatest();
    expect(intermediate.error).toBeUndefined();
    expect(await policy()).toEqual({ ...original, browser: true, apps: true });
    // Only then, on purpose: the Home's own computer is reachable from the person's own Runs on
    // their other computers, with its Agent home shared (a selected grant still holds no shell).
    await migrateToLatest(database, migrationsBefore(deviceAccessRulesMigrationName));
    expect(await policy()).toEqual({
      ...original,
      // The main computer is always in use (0155).
      use: true,
      browser: true,
      apps: true,
      reach: "owner",
      commands: true,
      forwarding: true,
      shares: [{ mode: "read-write", path: "/tmp/pre-devices-home" }],
    });
    const columns = await sql<{
      name: string;
    }>`select column_name as name from information_schema.columns where table_name='auth_sessions' and column_name='device_id'`.execute(
      database,
    );
    expect(columns.rows).toEqual([{ name: "device_id" }]);
  });
  it("applies both kinds' tables once and survives restart", async () => {
    await useSnapshot(emptySnapshot);
    await migrateToLatest(database);
    const before = await catalog();
    expect(
      (
        await sql`select relname from pg_class
          where relnamespace = 'public'::regnamespace and starts_with(relname, 'plugin_registry_')
          union all select conname from pg_constraint
          where connamespace = 'public'::regnamespace and starts_with(conname, 'plugin_registry_')
          union all select tgname from pg_trigger
          where starts_with(tgname, 'plugin_registry_') or tgname = 'registry_recheck_runner_placement'
          union all select proname from pg_proc where pronamespace = 'public'::regnamespace
            and proname = 'registry_recheck_runner_placement'`.execute(database)
      ).rows,
    ).toEqual([]);
    expect(before.map((row) => row.name)).toEqual(
      expect.arrayContaining([
        "personal_settings",
        "threads",
        "client_sync_state",
        "transcript_items",
        "plugins",
        "plugin_versions",
        "plugins_pkey",
        "plugin_versions_pkey",
        "plugin_versions_sandbox_deployment",
        "team_messages",
        "team_agent_requests",
        "personal_team_requests",
        "team_topics",
        "team_topic_grants",
        "team_notes",
        "team_note_versions",
      ]),
    );
    expect(
      before.filter((row) =>
        /workspace|project_runtime|effective_membership|team_run_tickets|team_channel_changes|team_reactions|team_command_receipts|team_message_search|knowledge/.test(
          row.name,
        ),
      ),
    ).toEqual([]);
    await database.destroy();
    database = ofNoCompany(createDatabase({ connectionString: clone!.url }));
    await migrateToLatest(database);
    expect(await catalog()).toEqual(before);
    expect(
      (
        await sql<{ name: string }>`select name from kysely_migration order by name`.execute(
          database,
        )
      ).rows,
    ).toEqual(Object.keys(await migrationProvider().getMigrations()).map((name) => ({ name })));
  });
  it.each(["main", "thin"])(
    "upgrades and reopens a database from the %s migration history",
    async (parent) => {
      const all = await migrationProvider().getMigrations();
      const main = new Set([
        tabPreviewsMigrationName,
        retiredHarnessConfigMigrationName,
        agentHomeInstructionsMigrationName,
        taskWorkMigrationName,
        assignmentCancellationMigrationName,
      ]);
      const initial = Object.fromEntries(
        Object.entries(all).filter(
          ([name]) =>
            name <= appUnifiedHostedPublishingMigrationName ||
            (parent === "main"
              ? main.has(name)
              : !main.has(name) && name <= uiBuildConnectionsMigrationName),
        ),
      );
      const parentProvider = { getMigrations: async () => initial };
      if (parent === "main") {
        await startBefore(tabPreviewsMigrationName);
      } else {
        await startBefore(tabPreviewsMigrationName);
        await migrateToLatest(database, parentProvider);
      }
      const fixture = await seedForkUpgradeData();
      const deadlineFloor = Date.now() + runBackgroundMaxMs;
      if (parent === "main") {
        await migrateToLatest(database, parentProvider);
        await fixture.assertMigrated(deadlineFloor);
        expect(await fixture.readInstructions()).toBeNull();
        expect(await fixture.writeInstructions()).toBe(true);
      }
      const ledger = () =>
        sql<{ name: string; timestamp: string }>`
      select name, timestamp from kysely_migration order by name
    `.execute(database);
      const before = (await ledger()).rows;
      // An interface build published before interface updates (interface builds are thin's).
      if (parent === "thin")
        await sql`
          insert into ui_builds (build_id, platform, created_at, host_api_version, files, size_bytes, author, active)
          values ('uib_existing', 'web', now(), 77, '[]'::jsonb, 0, '{"kind":"person"}'::jsonb, true)
        `.execute(database);
      const upgrade = await migrateToLatest(database);
      expect(upgrade.results?.map(({ migrationName }) => migrationName)).toEqual(
        Object.keys(all).filter((name) => !Object.hasOwn(initial, name)),
      );
      await fixture.assertMigrated(deadlineFloor);
      if (parent === "thin") {
        expect(await fixture.readInstructions()).toBeNull();
        expect(await fixture.writeInstructions()).toBe(true);
      }
      const after = (await ledger()).rows;
      expect(after.map(({ name }) => name)).toEqual(Object.keys(all));
      expect(after.filter(({ name }) => Object.hasOwn(initial, name))).toEqual(before);
      // 0160 comes after both parents: either one upgrades into the interface update record.
      expect(before.map(({ name }) => name)).not.toContain(uiUpdatesMigrationName);
      expect(
        (
          await sql<{
            table: string | null;
          }>`select to_regclass('public.ui_updates')::text as table`.execute(database)
        ).rows,
      ).toEqual([{ table: null }]);
      // It was made in the first interface epoch, from a source revision nobody recorded, with no
      // connection behind it beyond its publisher and activator.
      expect(
        (
          await sql<{
            epoch: number;
            sourceRevision: string | null;
            carriedConnectionIds: string[];
          }>`select epoch, source_revision, carried_connection_ids from ui_builds`.execute(database)
        ).rows,
      ).toEqual(
        parent === "thin" ? [{ epoch: 1, sourceRevision: null, carriedConnectionIds: [] }] : [],
      );
      await migrateToLatest(database);
      expect((await ledger()).rows).toEqual(after);
      expect(await fixture.readInstructions()).toEqual(fixture.instructions);

      const upgradedSchema = await publicSchema();
      expect(freshMigrationNames).toEqual(Object.keys(all));
      expect(upgradedSchema).toEqual(freshPublicSchema);
    },
  );
  it("keeps the active build and stored proposals without screenshots", async () => {
    await startBefore("0253_ui_selection_contract");
    await sql`insert into ui_builds (build_id, platform, created_at, host_api_version, files, size_bytes, author, active, epoch, review)
      values ('original','web',now(),77,'[]',0,'{"kind":"person"}',true,1,null),
        ('next','web',now(),77,'[{"path":"opensteer-preview.png","sizeBytes":2}]',2,'{"kind":"run"}',false,1,
          '{"replaces":"original","customRevision":"custom"}')`.execute(database);
    await migrateToLatest(database);
    expect(
      (
        await sql`select build_id, active, replaces, custom_revision, files, size_bytes from ui_builds order by active desc`.execute(
          database,
        )
      ).rows,
    ).toEqual([
      {
        buildId: "original",
        active: true,
        replaces: null,
        customRevision: null,
        files: [],
        sizeBytes: 0,
      },
      {
        buildId: "next",
        active: false,
        replaces: "original",
        customRevision: "custom",
        files: [],
        sizeBytes: 0,
      },
    ]);
  });
  it("retires phone builds and updates and keeps the web selection", async () => {
    await startBefore(phoneLayoutsMigrationName);
    // A Home that published an Expo export for the phone, and had an update of each platform.
    await sql`
      insert into ui_builds (build_id, platform, created_at, host_api_version, files, size_bytes, author,
        runtime_versions, active, epoch)
      values
        ('uib_web', 'web', now(), 77, '[]'::jsonb, 0, '{"kind":"person"}'::jsonb, null, true, 1),
        ('uib_phone', 'mobile', now(), 77, '[]'::jsonb, 0, '{"kind":"person"}'::jsonb,
          '["exposdk:55.0.0"]'::jsonb, true, 1);
      insert into ui_updates (id, platform, cause, build_id, created_at)
      values
        ('uiu_web', 'web', '{"kind":"source"}'::jsonb, 'uib_web', now()),
        ('uiu_phone', 'mobile', '{"kind":"runtime"}'::jsonb, 'uib_phone', now());
    `.execute(database);
    await migrateToLatest(database);
    expect(
      (
        await sql<{
          buildId: string;
          active: boolean;
          layout: unknown;
          screens: unknown;
        }>`select build_id, active, layout, screens from ui_builds`.execute(database)
      ).rows,
    ).toEqual([{ buildId: "uib_web", active: true, layout: null, screens: null }]);
    expect(
      (
        await sql<{ name: string }>`
          select column_name as name from information_schema.columns
          where table_schema = 'public' and table_name = 'ui_builds' and column_name = 'runtime_versions'
        `.execute(database)
      ).rows,
    ).toEqual([]);
    await expect(
      sql`insert into ui_builds (build_id, platform, created_at, host_api_version, files, size_bytes, author, epoch)
        values ('uib_bare', 'mobile', now(), 78, '[]'::jsonb, 0, '{"kind":"person"}'::jsonb, 1)`.execute(
        database,
      ),
    ).rejects.toThrow(/ui_builds_layout_platform/);
  });
  it("upgrades a thin database that already ran the server admission migration", async () => {
    await startBefore(tabPreviewsMigrationName);
    // Recreate thin through server admission (0158 on 5e21c765b, now 0194), without
    // main's five migrations or any later migrations that depend on them.
    const all = await migrationProvider().getMigrations();
    const main = [
      tabPreviewsMigrationName,
      retiredHarnessConfigMigrationName,
      agentHomeInstructionsMigrationName,
      taskWorkMigrationName,
      assignmentCancellationMigrationName,
    ];
    const thin = Object.fromEntries(
      Object.entries(all).filter(
        ([name]) => name <= pluginServerAdmissionMigrationName && !main.includes(name),
      ),
    );
    await migrateToLatest(database, { getMigrations: async () => thin });
    const upgrade = await migrateToLatest(database);
    expect(upgrade.results?.map(({ migrationName }) => migrationName)).toEqual([
      ...main,
      ...Object.keys(all)
        .filter((name) => name > pluginServerAdmissionMigrationName)
        .sort(),
    ]);
  });
  it("accepts a newly registered earlier migration after the merged tip and converges", async () => {
    await useSnapshot(atLatest);
    const name = "0157_z_merged_upgrade_fixture";
    const all = await migrationProvider().getMigrations();
    const provider = {
      getMigrations: async () => ({
        ...all,
        [name]: {
          up: async (db: Kysely<unknown>) => {
            await sql`create table merge_upgrade_fixture (id integer primary key)`.execute(db);
          },
        },
      }),
    };
    const upgraded = await migrateToLatest(database, provider);
    expect(upgraded.results?.map(({ migrationName }) => migrationName)).toEqual([name]);
    const schema = await publicSchema();
    expect((await migrateToLatest(database, provider)).results).toEqual([]);

    await sql`drop schema public cascade; create schema public`.execute(database);
    const fresh = await migrateToLatest(database, provider);
    expect(fresh.results?.map(({ migrationName }) => migrationName)).toEqual(
      [...Object.keys(all), name].sort(),
    );
    expect(await publicSchema()).toEqual(schema);
  });
  it.each([
    ["plugin_versions", "pages", "jsonb", "NO"],
    ["device_rules", "app", "jsonb", "NO"],
    ["plugin_owner_settings", "revision", "integer", "NO"],
    ["delegations", "revision", "integer", "NO"],
    ["tab_layouts", "items", "jsonb", "NO"],
    ["machine_access_events", "id", "bigint", "YES"],
  ])("preserves the private storage contract for %s.%s", async (table, column, type, identity) => {
    await useSnapshot(atLatest);
    const result = await sql<{ dataType: string; isIdentity: string }>`
      select data_type, is_identity from information_schema.columns
      where table_schema='public' and table_name=${table} and column_name=${column}
    `.execute(database);
    expect(result.rows).toEqual([{ dataType: type, isIdentity: identity }]);
  });
  it("starts credentials at a positive generation and keys browser attachments by session and binding", async () => {
    await useSnapshot(atLatest);
    const generation = await sql<{ columnDefault: string }>`
      select column_default from information_schema.columns
      where table_schema='public' and table_name='channel_connections' and column_name='credential_generation'
    `.execute(database);
    expect(generation.rows).toEqual([{ columnDefault: "1" }]);
    const key = await sql<{ columns: string[] }>`
      select array_agg(a.attname::text order by k.ordinality) as columns
      from pg_constraint c cross join lateral unnest(c.conkey) with ordinality k(attnum, ordinality)
      join pg_attribute a on a.attrelid=c.conrelid and a.attnum=k.attnum
      where c.conrelid='browser_session_attachments'::regclass and c.contype='p'
    `.execute(database);
    expect(key.rows[0]?.columns).toEqual(["session_id", "agent_binding_id"]);
  });
  it("publishes one authority generation per owner at commit and rolls invalidations back", async () => {
    await startBefore(onePluginMigrationName);
    const owner = await createOwner();
    await using other = ofNoCompany(createDatabase({ connectionString: clone!.url }));
    const generation = () =>
      other
        .withTables<import("./schema.js").PrePluginTables>()
        .selectFrom("integrationAuthorityGenerations")
        .select("generation")
        .where("ownerUserId", "=", owner)
        .executeTakeFirst();
    await database.transaction().execute(async (tx) => {
      await sql`insert into integration_connections
        (id, owner_user_id, connection_kind, provider, connection_method, status, display_name, capabilities)
        values ('connection', ${owner}, 'channel', 'fixture', 'computer', 'connected', 'Initial', '[]')`.execute(
        tx,
      );
      await sql`update integration_connections set display_name = 'Changed' where id = 'connection'`.execute(
        tx,
      );
      expect(await generation()).toBeUndefined();
      expect(
        await tx
          .withTables<import("./schema.js").PrePluginTables>()
          .selectFrom("integrationAuthorityPending")
          .select("ownerUserId")
          .execute(),
      ).toEqual([{ ownerUserId: owner }]);
    });
    expect(await generation()).toEqual({ generation: 1 });
    const rejection = new Error("rejected mutation");
    await expect(
      database.transaction().execute(async (tx) => {
        await sql`update integration_connections set display_name = 'Rolled back' where id = 'connection'`.execute(
          tx,
        );
        throw rejection;
      }),
    ).rejects.toBe(rejection);
    expect(await generation()).toEqual({ generation: 1 });
    expect(
      await database
        .withTables<import("./schema.js").PrePluginTables>()
        .selectFrom("integrationAuthorityPending")
        .selectAll()
        .execute(),
    ).toEqual([]);
  });
  it("rejects a legacy ledger before changing its schema or data", async () => {
    await useSnapshot(emptySnapshot);
    await sql`create table kysely_migration(name varchar(255) primary key,timestamp varchar(255) not null); insert into kysely_migration values('0001_baseline','old'); create table retained(value text); insert into retained values('untouched')`.execute(
      database,
    );
    const before = await catalog();
    await expect(migrateToLatest(database)).rejects.toBeInstanceOf(MigrationLineageError);
    expect(await catalog()).toEqual(before);
    expect((await sql`select * from retained`.execute(database)).rows).toEqual([
      { value: "untouched" },
    ]);
    expect((await sql`select * from kysely_migration`.execute(database)).rows).toEqual([
      { name: "0001_baseline", timestamp: "old" },
    ]);
  });
  it.each([false, true])(
    "refuses unversioned data with an empty ledger present: %s",
    async (emptyLedger) => {
      await useSnapshot(emptySnapshot);
      await sql`create table retained(value text)`.execute(database);
      if (emptyLedger)
        await sql`create table kysely_migration(name varchar(255) primary key,timestamp varchar(255) not null)`.execute(
          database,
        );
      const before = await catalog();
      await expect(migrateToLatest(database)).rejects.toBeInstanceOf(MigrationLineageError);
      expect(await catalog()).toEqual(before);
    },
  );
  it("says a newer release updated the database, before writing, and keeps a mixed lineage apart", async () => {
    await useSnapshot(atLatest);
    await sql`insert into kysely_migration values('9999_future','future')`.execute(database);
    const before = await catalog();
    await expect(migrateToLatest(database)).rejects.toMatchObject({ name: "NewerDatabaseError" });
    expect(await catalog()).toEqual(before);
    await sql`delete from kysely_migration where name = (
      select max(name) from kysely_migration where name <> '9999_future')`.execute(database);
    await expect(migrateToLatest(database)).rejects.toMatchObject({
      name: "MigrationLineageError",
    });
    expect(await catalog()).toEqual(before);
  });
});

it("migrates baseline read positions, including the declared message-only and newer-active exceptions", async () => {
  await useSnapshot(emptySnapshot);
  const { migrationProvider } = await import("./migrations.js");
  const migrations = await migrationProvider().getMigrations();
  await migrateToLatest(database, {
    getMigrations: async () => ({
      [personalTeamBaselineName]: migrations[personalTeamBaselineName]!,
    }),
  });
  const person = await seedPersonalFixture(database, "/tmp/opensteer-visit-migration");
  const principal = await database
    .selectFrom("principals")
    .select("id")
    .where("userId", "=", person.userId)
    .executeTakeFirstOrThrow();
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id) values('harness',${person.environmentId},'codex','Codex','{}',1,'isolated',true,true,'codex')`.execute(
    database,
  );
  await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs) values('chain',100,100,0,0)`.execute(
    database,
  );
  const completedAt = new Date("2026-01-02T00:00:00.000Z");
  const updatedAt = new Date("2026-01-03T00:00:00.000Z");
  const cases = [
    { name: "missing-marker", status: "completed", unread: true },
    { name: "read", status: "completed", marker: 1, unread: false },
    { name: "unread-failed", status: "failed", marker: 0, unread: true },
    { name: "interrupted", status: "interrupted", unread: false },
    { name: "newer-active", status: "completed", active: true, unread: false },
    { name: "blank-only", blank: true, unread: false },
    { name: "message-after-completion", status: "completed", afterCompletion: true, unread: false },
    { name: "blank-completion", status: "completed", blank: true, unread: true },
    { name: "voice", status: "completed", voice: true, unread: true },
    { name: "future-read", status: "completed", marker: 1, future: true, unread: false },
    {
      name: "microsecond-unread",
      status: "completed",
      marker: 0,
      messageAt: "2026-01-02T00:00:00.000500Z",
      completedAt: "2026-01-02T00:00:00.000900Z",
      unread: true,
    },
  ];
  for (const item of cases) {
    const id = `thr_${item.name}`;
    await sql`insert into threads(id,lineage_root_thread_id,purpose,listed,title,icon_source,color,environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id)
      values(${id},${id},${item.voice ? "voice" : "task"},${!item.voice},${item.name},'provisional','blue',${person.environmentId},'harness','{}',${person.userId},${principal.id})`.execute(
      database,
    );
    await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content,created_at)
      values(${`msg_${item.name}`},${id},1,'assistant',${principal.id},'{"kind":"agent"}',${JSON.stringify([{ type: "text", text: item.blank ? "" : "Reply" }])},${item.messageAt ?? (item.future ? new Date("2099-01-01") : item.afterCompletion ? updatedAt : completedAt)})`.execute(
      database,
    );
    if (item.status) {
      await sql`insert into runs(id,thread_id,environment_id,harness_instance_id,model_selection,requested_by,actor_principal_id,authority_source,run_ordinal,seed_input_id,activation_input_id,causal_chain_id,access_mode,status,completed_at)
        values(${`run_${item.name}`},${id},${person.environmentId},'harness','{}',${person.userId},${principal.id},'{}',0,${`msg_${item.name}`},${`msg_${item.name}`},'chain','full-access',${item.status},${item.completedAt ?? (item.future ? new Date("2099-01-01") : completedAt)})`.execute(
        database,
      );
    }
    if (item.active)
      await sql`insert into runs(id,thread_id,environment_id,harness_instance_id,model_selection,requested_by,actor_principal_id,authority_source,run_ordinal,seed_input_id,activation_input_id,causal_chain_id,access_mode,status)
      select 'run_active',thread_id,environment_id,harness_instance_id,model_selection,requested_by,actor_principal_id,authority_source,1,seed_input_id,activation_input_id,causal_chain_id,access_mode,'running' from runs where id = ${`run_${item.name}`}`.execute(
        database,
      );
    if (item.marker !== undefined)
      await sql`insert into thread_read_markers(thread_id,user_id,sequence,updated_at) values(${id},${person.userId},${item.marker},${updatedAt})`.execute(
        database,
      );
  }
  await migrateToLatest(database, migrationProvider({ personalCurrentState: false }));
  const { threadUnreadPredicate, latestRunCompletion } = await import("./thread-visits.js");
  const rows = (
    await sql<{
      id: string;
      unread: boolean;
      lastVisitedAt: Date;
      updatedAt: Date;
    }>`select thread.id, visit.last_visited_at, visit.updated_at,
    ${threadUnreadPredicate(latestRunCompletion(sql`thread.id`), sql`visit.last_visited_at`)} as unread
    from threads thread join thread_visits visit on visit.thread_id = thread.id order by thread.id`.execute(
      database,
    )
  ).rows;
  for (const item of cases) {
    const row = rows.find((row) => row.id === `thr_${item.name}`)!;
    expect(row.unread, item.name).toBe(item.unread);
    if (item.marker !== undefined) expect(row.updatedAt).toEqual(updatedAt);
    if (item.status && !item.active && !item.future)
      expect(row.lastVisitedAt).toEqual(
        new Date(completedAt.getTime() - (item.unread || item.status === "interrupted" ? 1 : 0)),
      );
  }
  expect(
    (
      await sql<{
        present: boolean;
      }>`select to_regclass('thread_read_markers') is not null as present`.execute(database)
    ).rows[0]?.present,
  ).toBe(false);
  expect(
    (
      await sql<{
        future: boolean;
      }>`select exists(select 1 from runs where completed_at > now()) as future`.execute(database)
    ).rows[0]?.future,
  ).toBe(false);
  // Message history is never rewritten; readers compare its millisecond truncation.
  expect(
    (
      await sql<{
        id: string;
        createdAt: string;
      }>`select id, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') as created_at
        from messages where id in ('msg_future-read', 'msg_microsecond-unread') order by id`.execute(
        database,
      )
    ).rows,
  ).toEqual([
    { id: "msg_future-read", createdAt: "2099-01-01 00:00:00.000000" },
    { id: "msg_microsecond-unread", createdAt: "2026-01-02 00:00:00.000500" },
  ]);
});

it("keeps pre-tabs/apps history and recent places readable without live tabs", async () => {
  await startBefore(tabsAndAppsMigrationName);
  const publisher = await seedPrivatePublisher(database);
  const browser = {
    kind: "browser",
    sessionId: `bsn_${crypto.randomUUID()}`,
    surfaceId: "legacy/page:1",
  };
  const app = { kind: "app", machineId: publisher.runnerId, appKey: "com.apple.Notes" };
  const phone = { kind: "phone", machineId: publisher.runnerId, display: "main" };
  const places = [browser, app, phone, browser, app, phone];
  const nativeWindow = { id: 42, title: "Notes" };
  const unchanged = [
    {
      type: "app.published",
      data: { appId: `app_${crypto.randomUUID()}`, version: 1, title: "Existing app" },
    },
    {
      type: "tool.started",
      data: {
        callId: "computer:legacy",
        tool: { namespace: "integrations", name: "computer.bind" },
        arguments: { window: nativeWindow.id },
      },
    },
    {
      type: "tool.completed",
      data: {
        callId: "computer:legacy",
        isError: false,
        output: createToolOutput(JSON.stringify({ window: nativeWindow })),
      },
    },
    { type: "place.entered", data: { tabId: "already-current", title: "Current", site: null } },
  ];
  const fixtures = [
    ...places.map((place, index) => ({
      type: "place.entered",
      data: {
        place,
        title: `Historical ${index}`,
        site: place.kind === "browser" ? "https://example.com" : null,
      },
    })),
    ...unchanged,
  ];
  for (const fixture of fixtures)
    await sql`with next as (update deployment_event_state set sequence=sequence+1 returning *)
      insert into deployment_events(deployment_id,sequence,event_id,thread_id,run_id,environment_id,type,data)
      select deployment_id,sequence,${createId("event")},${publisher.threadId},${publisher.runId},${publisher.environmentId},${fixture.type},${JSON.stringify(fixture.data)}::jsonb from next`.execute(
      database,
    );
  const legacyRows = async () =>
    (
      await sql<{ sequence: string; createdAt: Date; data: unknown }>`
    select * from deployment_events order by sequence
  `.execute(database)
    ).rows;
  const parseLegacy = (row: Awaited<ReturnType<typeof legacyRows>>[number]) =>
    AgentEventSchema.parse({ ...row, createdAt: row.createdAt.toISOString() });
  const before = await legacyRows();
  expect(() => parseLegacy(before[0]!)).toThrow();
  await migrateToLatest(database, migrationsBefore(personalCurrentStateMigrationName));
  const after = await legacyRows();
  expect(after.map(({ data: _data, ...row }) => row)).toEqual(
    before.map(({ data: _data, ...row }) => row),
  );
  expect(after.slice(places.length)).toEqual(before.slice(places.length));
  // `app.published` is no event of today's: the personal-state upgrade reads it as legacy activity.
  const events = after
    .filter((row) => (row as { type?: string }).type !== "app.published")
    .map(parseLegacy);
  for (const event of events) expect(AgentEventViewSchema.parse(event)).toEqual(event);
  const migrated = events.slice(0, places.length).map((event, index) => {
    const place = PlaceEnteredEventViewSchema.parse(event);
    expect(place.data).toEqual({
      tabId: place.data.tabId,
      title: `Historical ${index}`,
      site: places[index]!.kind === "browser" ? "https://example.com" : null,
    });
    return place;
  });
  const ids = migrated.map((event) => TabIdSchema.parse(event.data.tabId));
  expect(ids.slice(0, 3)).toEqual(ids.slice(3));
  expect(new Set(ids).size).toBe(3);
  expect(ids[0]).toBe(browser.surfaceId);
  for (const id of [ids[1], ids[2]])
    expect(id).toMatch(/^tab_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
  for (const id of ids)
    expect(parseReferenceHref(tabReferenceHref(id))).toEqual({ kind: "tab", id });
  expect(await resolvePersonalReferences(database, { ownerId: publisher.userId, ids })).toEqual(
    [...new Set(ids)].map((id) => ({ id, status: "unavailable" })),
  );
  await migrateToLatest(database, migrationsBefore(personalCurrentStateMigrationName));
  expect(await legacyRows()).toEqual(after);
  await migrateToLatest(database);
  expect(
    (
      await sql<{
        ledger: string | null;
      }>`select to_regclass('deployment_events') as ledger`.execute(database)
    ).rows,
  ).toEqual([{ ledger: null }]);
  expect(
    await database
      .selectFrom("toolCalls")
      .select(["callId", "status"])
      .where("runId", "=", publisher.runId)
      .execute(),
  ).toEqual([expect.objectContaining({ status: "completed" })]);
});

it("reaches the same tabs/apps schema fresh and after preserving existing publications", async () => {
  await startBefore(tabsAndAppsMigrationName);
  const publisher = await seedPrivatePublisher(database);
  const html = `app_${crypto.randomUUID()}`;
  const server = `app_${crypto.randomUUID()}`;
  const secondServer = `app_${crypto.randomUUID()}`;
  for (const appId of [html, server, secondServer]) {
    await sql`insert into apps(id,thread_id,run_id,title,latest_version) values(${appId},${publisher.threadId},${publisher.runId},'Preserved',1)`.execute(
      database,
    );
    const serverSpec =
      appId === server || appId === secondServer
        ? JSON.stringify({
            folder: { computerId: publisher.runnerId, path: "/tmp/migrated-server" },
            command: "node server.mjs",
          })
        : null;
    await sql`insert into app_versions(app_id,version,sha256,size_bytes,server,created_by_run,publish_key) values(${appId},1,${serverSpec ? null : "a".repeat(64)},${serverSpec ? null : 10},${serverSpec}::jsonb,${publisher.runId},${appId})`.execute(
      database,
    );
  }
  await migrateToLatest(database);
  const rows = (
    await sql<{
      id: string;
      ownerId: string;
      computerId: string;
      name: string;
      threadId: string | null;
      runId: string | null;
    }>`select plugin.id, plugin.owner_id, coalesce(placement.computer_id, home.agent_home_computer_id) as computer_id,
      plugin.name, plugin.thread_id, plugin.run_id from plugins plugin
      left join plugin_servers placement on placement.plugin_id = plugin.id
      join personal_settings home on home.owner_id = plugin.owner_id order by plugin.id`.execute(
      database,
    )
  ).rows;
  expect(rows).toHaveLength(3);
  for (const row of rows)
    expect(row).toMatchObject({
      ownerId: publisher.userId,
      computerId: publisher.runnerId,
      name: "Preserved",
      threadId: publisher.threadId,
      runId: publisher.runId,
    });
  const ports = (
    await sql<{
      appId: string;
      port: number;
      desiredState: string;
    }>`select plugin_id as app_id,port,desired_state from plugin_servers order by plugin_id`.execute(
      database,
    )
  ).rows;
  expect(ports).toHaveLength(2);
  expect(new Set(ports.map((row) => row.port)).size).toBe(2);
  for (const row of ports) {
    expect(row.port).toBeGreaterThanOrEqual(49152);
    expect(row.port).toBeLessThanOrEqual(65535);
    expect(row.desiredState).toBe("running");
  }
  await sql`delete from runs where id=${publisher.runId}`.execute(database);
  expect((await sql`select run_id from plugins`.execute(database)).rows).toEqual(
    Array.from({ length: 3 }, () => ({ runId: null })),
  );
  await sql`update causal_chains set root_message_id=null where id=${publisher.causalChainId}`.execute(
    database,
  );
  await sql`delete from threads where id=${publisher.threadId}`.execute(database);
  expect((await sql`select thread_id from plugins`.execute(database)).rows).toEqual(
    Array.from({ length: 3 }, () => ({ threadId: null })),
  );
  expect((await sql`select * from plugin_versions`.execute(database)).rows).toHaveLength(3);
  await migrateToLatest(database);
  expect(
    (
      await sql`select plugin_id as app_id,port,desired_state from plugin_servers order by plugin_id`.execute(
        database,
      )
    ).rows,
  ).toEqual(ports);
  const upgraded = await catalog();
  expect(freshCatalog).toEqual(upgraded);
});

it("enforces generic tab identity, descriptor shape, and fixed server ports on a fresh database", async () => {
  await useSnapshot(atLatest);
  const person = await seedPersonalFixture(database, "/tmp/tabs-contract-migration");
  const tab = (id: string) =>
    sql`insert into personal_tabs(id,owner_id,kind,computer_id,title,opened_by) values(${id},${person.userId},'phone',${person.runnerId},'Phone','"person"')`.execute(
      database,
    );
  await tab("first");
  await expect(tab("second")).rejects.toThrow(/unique/u);
  await sql`update personal_tabs set closed_at=now() where id='first'`.execute(database);
  await expect(tab("second")).rejects.toThrow(/unique/u);
  await expect(
    sql`insert into personal_tabs(id,owner_id,kind,computer_id,title,opened_by) values('page',${person.userId},'page',${person.runnerId},'Missing URL','"person"')`.execute(
      database,
    ),
  ).rejects.toThrow(/check constraint/u);
  const columns = (
    await sql<{
      tableName: string;
      columnName: string;
    }>`select table_name,column_name from information_schema.columns where table_schema='public' and table_name in ('apps','personal_tabs','runners','tab_layouts')`.execute(
      database,
    )
  ).rows;
  expect(columns.filter((row) => row.columnName === "tab_opened_at")).toEqual([]);
  expect(
    (
      await sql`select to_regclass('browser_tab_layouts') as old_layout,to_regclass('browser_tab_groups') as old_groups,to_regclass('browser_tab_group_members') as old_members`.execute(
        database,
      )
    ).rows,
  ).toEqual([{ oldLayout: null, oldGroups: null, oldMembers: null }]);
});

it("keeps a server's recorded home when the publishing computer can no longer be derived", async () => {
  await startBefore(tabsAndAppsMigrationName);
  const publisher = await seedPrivatePublisher(database);
  const html = `app_${crypto.randomUUID()}`,
    server = `app_${crypto.randomUUID()}`;
  for (const appId of [html, server]) {
    await sql`insert into apps(id,thread_id,run_id,title,latest_version) values(${appId},${publisher.threadId},${publisher.runId},'Existing',1)`.execute(
      database,
    );
    const spec =
      appId === server
        ? JSON.stringify({
            folder: { computerId: publisher.runnerId, path: "/tmp/saved-app" },
            command: "node server.mjs",
          })
        : null;
    await sql`insert into app_versions(app_id,version,sha256,size_bytes,server,created_by_run,publish_key) values(${appId},1,${spec ? null : "a".repeat(64)},${spec ? null : 10},${spec}::jsonb,${publisher.runId},${appId})`.execute(
      database,
    );
  }
  await sql`update execution_environments set runner_id=null where id=${publisher.environmentId}`.execute(
    database,
  );
  await migrateToLatest(database);
  expect(
    (await sql`select plugin_id as id,computer_id from plugin_servers`.execute(database)).rows,
  ).toEqual([{ id: server, computerId: publisher.runnerId }]);
  expect(
    (await sql`select plugin_id as app_id from plugin_versions`.execute(database)).rows,
  ).toEqual([{ appId: server }]);
});

it("applies 0113_automations_contract in one migration from pre-script state and matches a fresh catalog", async () => {
  await startBefore("0113_automations_contract");
  const fixture = await seedPersonalFixture(database, "/tmp/automations-contract-migration");
  const task = await legacyTask(fixture, "Automations contract anchor");
  const principalId =
    (await sql<{ id: string }>`select id from principals limit 1`.execute(database)).rows[0]?.id ??
    `usr:${fixture.userId}`;

  const legacyScheduleId = `trg_${crypto.randomUUID()}`;
  const legacyScheduleRevId = `trv_${crypto.randomUUID()}`;
  const legacyWebhookId = `trg_${crypto.randomUUID()}`;
  const legacyWebhookRevId = `trv_${crypto.randomUUID()}`;
  const legacyWatchId = `trg_${crypto.randomUUID()}`;
  const legacyWatchRevId = `trv_${crypto.randomUUID()}`;
  const legacyWatchActId = `twa_${crypto.randomUUID()}`;
  const memoryPassId = `trg_${crypto.randomUUID()}`;
  const memoryPassRevId = `trv_${crypto.randomUUID()}`;
  const archivedLegacyId = `trg_${crypto.randomUUID()}`;
  const archivedLegacyRevId = `trv_${crypto.randomUUID()}`;
  const inFlightCmdId = `cmd_${crypto.randomUUID()}`;
  const inFlightOccId = `toc_${crypto.randomUUID()}`;
  const pendingLegacyCmdId = `cmd_${crypto.randomUUID()}`;
  const pendingLegacyOccId = `toc_${crypto.randomUUID()}`;
  const futureFireAt = new Date(Date.now() + 3_600_000);
  const legacyProgram = {
    language: "javascript",
    source: "export default async function () { return { legacy: true }; }",
    toolContractVersion: 5,
  };
  const scheduleSource = {
    kind: "schedule",
    schedule: { kind: "cron", expression: "0 9 * * *", timezone: "UTC" },
  };

  await database.transaction().execute(async (tx) => {
    await sql`insert into triggers(
      id, anchor_thread_id, created_by, idempotency_key, request_fingerprint, name, kind, status,
      current_revision_id, consecutive_failures, next_fire_at
    ) values
      (${legacyScheduleId}, ${task.id}, ${fixture.userId}, 'leg-sched', 'fp-1', ${"Legacy\u202E\n\tschedule\u200D"}, 'schedule', 'active', ${legacyScheduleRevId}, 2, ${futureFireAt}),
      (${legacyWebhookId}, ${task.id}, ${fixture.userId}, 'leg-hook', 'fp-2', ${"\u202E\u200D\n "}, 'webhook', 'active', ${legacyWebhookRevId}, 0, null),
      (${legacyWatchId}, ${task.id}, ${fixture.userId}, 'leg-watch', 'fp-3', 'Legacy watch', 'watch', 'active', ${legacyWatchRevId}, 1, null),
      (${archivedLegacyId}, ${task.id}, ${fixture.userId}, 'arch-leg', 'fp-6', 'Archived legacy', 'schedule', 'archived', ${archivedLegacyRevId}, 0, null)
    `.execute(tx);
    await sql`insert into triggers(
      id, anchor_thread_id, created_by, idempotency_key, request_fingerprint, name, kind, status,
      current_revision_id, consecutive_failures, next_fire_at, system_role
    ) values (
      ${memoryPassId}, ${task.id}, ${fixture.userId}, 'mem-pass', 'fp-5', 'Memory light pass',
      'schedule', 'active', ${memoryPassRevId}, 0, ${futureFireAt}, 'memory-light'
    )`.execute(tx);
    await sql`insert into trigger_revisions(id, trigger_id, ordinal, source, program, created_by) values
      (${legacyScheduleRevId}, ${legacyScheduleId}, 1, ${JSON.stringify(scheduleSource)}::jsonb, ${JSON.stringify(legacyProgram)}::jsonb, ${fixture.userId}),
      (${legacyWebhookRevId}, ${legacyWebhookId}, 1, '{"kind":"webhook"}'::jsonb, ${JSON.stringify(legacyProgram)}::jsonb, ${fixture.userId}),
      (${legacyWatchRevId}, ${legacyWatchId}, 1, '{"kind":"watch"}'::jsonb, ${JSON.stringify(legacyProgram)}::jsonb, ${fixture.userId}),
      (${memoryPassRevId}, ${memoryPassId}, 1, ${JSON.stringify(scheduleSource)}::jsonb, ${JSON.stringify(legacyProgram)}::jsonb, ${fixture.userId}),
      (${archivedLegacyRevId}, ${archivedLegacyId}, 1, ${JSON.stringify(scheduleSource)}::jsonb, ${JSON.stringify(legacyProgram)}::jsonb, ${fixture.userId})
    `.execute(tx);
    await sql`insert into trigger_watch_activations(
      id, trigger_id, revision_id, anchor_thread_id, environment_id, created_by,
      desired, observed, execution_generation, restart_count, consecutive_failures, stdout_tail, stderr_tail
    ) values (
      ${legacyWatchActId}, ${legacyWatchId}, ${legacyWatchRevId}, ${task.id}, ${fixture.environmentId}, ${fixture.userId},
      'active', 'running', 1, 0, 0, '', ''
    )`.execute(tx);
    // AA3(a): an in-flight v5 firing dispatched before 0113 must get frame_sent_at backfilled so
    // it settles to unknown after upgrade rather than returning to pending and failing.
    await sql`insert into commands(
      id, environment_id, thread_id, requested_by, actor_principal_id, authority_source,
      idempotency_key, type, payload, status
    ) values (
      ${inFlightCmdId}, ${fixture.environmentId}, ${task.id}, ${fixture.userId}, ${principalId},
      '{"kind":"person"}'::jsonb, 'in-flight-pre-0113', 'trigger.execute', '{}'::jsonb, 'dispatched'
    )`.execute(tx);
    await sql`insert into trigger_occurrences(
      id, trigger_id, revision_id, command_id, environment_id, source_key, event, status, stdout, stderr
    ) values (
      ${inFlightOccId}, ${legacyScheduleId}, ${legacyScheduleRevId}, ${inFlightCmdId}, ${fixture.environmentId},
      'schedule:in-flight', '{}'::jsonb, 'running', '', ''
    )`.execute(tx);
    // AB7: a pending firing queued for a legacy automation paused by 0113 must be canceled in place.
    await sql`insert into commands(
      id, environment_id, thread_id, requested_by, actor_principal_id, authority_source,
      idempotency_key, type, payload, status
    ) values (
      ${pendingLegacyCmdId}, ${fixture.environmentId}, ${task.id}, ${fixture.userId}, ${principalId},
      '{"kind":"person"}'::jsonb, 'pending-legacy-pre-0113', 'trigger.execute', '{}'::jsonb, 'pending'
    )`.execute(tx);
    await sql`insert into trigger_occurrences(
      id, trigger_id, revision_id, command_id, environment_id, source_key, event, status, stdout, stderr
    ) values (
      ${pendingLegacyOccId}, ${legacyScheduleId}, ${legacyScheduleRevId}, ${pendingLegacyCmdId}, ${fixture.environmentId},
      'schedule:pending-legacy', '{}'::jsonb, 'pending', '', ''
    )`.execute(tx);
  });

  await migrateToLatest(database);

  const backfilled = (
    await sql<{ frameSentAt: Date | null }>`
      select frame_sent_at as "frameSentAt" from commands where id = ${inFlightCmdId}
    `.execute(database)
  ).rows[0];
  expect(backfilled?.frameSentAt).not.toBeNull();

  const canceledLegacyOcc = (
    await sql<{ status: string; completedAt: Date | null }>`
      select status, completed_at as "completedAt" from trigger_occurrences where id = ${pendingLegacyOccId}
    `.execute(database)
  ).rows[0];
  expect(canceledLegacyOcc?.status).toBe("canceled");
  expect(canceledLegacyOcc?.completedAt).not.toBeNull();
  const canceledLegacyCmd = (
    await sql<{ status: string }>`
      select status from commands where id = ${pendingLegacyCmdId}
    `.execute(database)
  ).rows[0];
  expect(canceledLegacyCmd?.status).toBe("failed");

  const triggers = new Map(
    (
      await sql<{
        id: string;
        name: string;
        status: string;
        nextFireAt: Date | null;
        pauseReason: string | null;
        pausedBy: string | null;
        pausedAt: Date | null;
        webhookRouteKey: string | null;
      }>`select id, name, status, next_fire_at, pause_reason, paused_by, paused_at, webhook_route_key from triggers`.execute(
        database,
      )
    ).rows.map((row) => [row.id, row]),
  );

  expect(triggers.get(legacyScheduleId)?.name).toBe("Legacy schedule");
  expect(triggers.get(legacyWebhookId)?.name).toBe("Automation");

  for (const id of [legacyScheduleId, legacyWatchId]) {
    const row = triggers.get(id);
    expect(row?.status).toBe("paused");
    expect(row?.nextFireAt).toBeNull();
    expect(row?.pauseReason).toBe("Needs an update: ask your agent");
    expect(row?.pausedBy).toBe("system");
    expect(row?.pausedAt).not.toBeNull();
    expect(row?.webhookRouteKey).toBeNull();
  }
  const migratedWebhook = triggers.get(legacyWebhookId);
  expect(migratedWebhook?.status).toBe("paused");
  expect(migratedWebhook?.nextFireAt).toBeNull();
  expect(migratedWebhook?.pauseReason).toBe(
    "Needs an update: ask your agent. Its webhook address was replaced, so update anything that calls it with the new address.",
  );
  expect(migratedWebhook?.pausedBy).toBe("system");
  expect(migratedWebhook?.pausedAt).not.toBeNull();
  expect(migratedWebhook?.webhookRouteKey).toMatch(/^whk_[A-Za-z0-9_-]{43}$/u);
  const watchAct = (
    await sql<{
      desired: string;
    }>`select desired from trigger_watch_activations where id = ${legacyWatchActId}`.execute(
      database,
    )
  ).rows[0];
  expect(watchAct?.desired).toBe("stopped");

  const legacyRev = (
    await sql<{
      script: unknown;
      legacyLanguage: string | null;
      legacySource: string | null;
      legacyToolContractVersion: number | null;
    }>`select script, legacy_language, legacy_source, legacy_tool_contract_version from trigger_revisions where id = ${legacyScheduleRevId}`.execute(
      database,
    )
  ).rows[0];
  expect(legacyRev).toEqual({
    legacyLanguage: legacyProgram.language,
    legacySource: legacyProgram.source,
    legacyToolContractVersion: legacyProgram.toolContractVersion,
    script: null,
  });

  // 0267 ended the memory pass; the archived legacy automation stays untouched.
  expect(triggers.get(memoryPassId)?.status).toBe("archived");
  expect(triggers.get(archivedLegacyId)?.status).toBe("archived");
  expect(triggers.get(archivedLegacyId)?.pauseReason).toBeNull();

  // Status allows 'unknown' directly and rejects invalid statuses; webhook_body stores raw bytes.
  await sql`update trigger_occurrences set status = 'unknown', webhook_body = ${Buffer.from("raw-bytes")} where id = ${inFlightOccId}`.execute(
    database,
  );
  await expect(
    sql`update trigger_occurrences set status = 'bogus' where id = ${inFlightOccId}`.execute(
      database,
    ),
  ).rejects.toThrow(/check constraint/u);

  // Secrets envelope constraint enforces paired encrypted_secrets and secrets_key_version.
  await expect(
    sql`update triggers set encrypted_secrets = ${Buffer.from("cipher")}, secrets_key_version = null where id = ${legacyScheduleId}`.execute(
      database,
    ),
  ).rejects.toThrow(/check constraint/u);

  // Notice reasons allow the new set and reject removed wake-limit-reached.
  await sql`insert into automation_failure_notices(id, trigger_id, reason, detail)
    values (${crypto.randomUUID()}, ${legacyScheduleId}, 'started-failing', 'exited 1')`.execute(
    database,
  );
  await sql`insert into automation_failure_notices(id, trigger_id, reason, detail)
    values (${crypto.randomUUID()}, ${legacyScheduleId}, 'outcome-unknown', 'computer rebooted')`.execute(
    database,
  );
  await expect(
    sql`insert into automation_failure_notices(id, trigger_id, reason, detail)
      values (${crypto.randomUUID()}, ${legacyScheduleId}, 'wake-limit-reached', 'nope')`.execute(
      database,
    ),
  ).rejects.toThrow(/check constraint/u);

  // Retired tables and columns are absent.
  const retiredTables = (
    await sql<{ name: string }>`
      select tablename as name from pg_tables
      where schemaname = 'public'
        and tablename in ('trigger_revision_scripts', 'automation_wakes', 'watch_control_requests')
    `.execute(database)
  ).rows;
  expect(retiredTables).toEqual([]);
  const removedColumns = (
    await sql<{ tableName: string; columnName: string }>`
      select table_name, column_name from information_schema.columns
      where table_schema = 'public'
        and ((table_name = 'trigger_revisions' and column_name = 'program')
          or (table_name = 'trigger_occurrences' and column_name = 'outcome')
          or (table_name = 'triggers' and column_name in ('wake_limit_per_hour', 'webhook_secret_hash', 'consecutive_failures'))
          or (table_name = 'execution_environments' and column_name = 'max_active_watches'))
    `.execute(database)
  ).rows;
  expect(removedColumns).toEqual([]);

  // Fresh catalog matches upgraded catalog byte-for-byte.
  const upgraded = await catalog();
  expect(freshCatalog).toEqual(upgraded);
});

it("gives every recorded tool call its step and writes its card again (0136)", async () => {
  await startBefore(toolStepsMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-tool-steps-migration");
  const principal = await database
    .selectFrom("principals")
    .select("id")
    .where("userId", "=", person.userId)
    .executeTakeFirstOrThrow();
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values('harness',${person.environmentId},'codex','Codex','{}',1,'isolated',true,true,'codex')`.execute(
    database,
  );
  await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs)
    values('chain',100,100,0,0)`.execute(database);
  await sql`insert into threads(id,lineage_root_thread_id,purpose,listed,title,icon_source,color,environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id)
    values('thr_steps','thr_steps','task',true,'Steps','provisional','blue',${person.environmentId},'harness','{}',${person.userId},${principal.id})`.execute(
    database,
  );
  await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content)
    values('msg_steps','thr_steps',1,'assistant',${principal.id},'{"kind":"agent"}','[{"type":"text","text":"Done"}]')`.execute(
    database,
  );
  await sql`insert into runs(id,thread_id,environment_id,harness_instance_id,model_selection,requested_by,actor_principal_id,authority_source,run_ordinal,seed_input_id,activation_input_id,causal_chain_id,access_mode,status,completed_at)
    values('run_steps','thr_steps',${person.environmentId},'harness','{}',${person.userId},${principal.id},'{}',0,'msg_steps','msg_steps','chain','full-access','completed',now())`.execute(
    database,
  );
  const site = "https://brex.com";
  const at = new Date("2026-11-30T10:00:00.000Z");
  const calls = [
    {
      id: "call_read",
      tool: { namespace: "codex", name: "shell" },
      integration: null,
      arguments: {
        command: "/bin/zsh -lc 'cat docs/a.md'",
        commandActions: [
          { type: "read", command: "cat docs/a.md", name: "a.md", path: "docs/a.md" },
        ],
      },
      outcome: { output: { text: "# A" }, isError: false },
    },
    {
      id: "call_login",
      tool: { namespace: "opensteer", name: "saved_login_request" },
      integration: null,
      arguments: { site },
      outcome: {
        output: {
          text: JSON.stringify({
            status: "ready",
            site,
            account: "ops@brex.com",
            loginRef: "lgr_never-on-a-card",
          }),
        },
        isError: false,
      },
    },
    {
      id: "call_open",
      tool: { namespace: "claude", name: "Bash" },
      integration: null,
      arguments: { command: "pnpm test", description: "Run the tests" },
      outcome: null,
    },
    {
      // An earlier Home's shapes: an identity without its namespace, a subject without its effect.
      id: "call_legacy",
      tool: { name: "computer" },
      integration: {
        kind: "computer-app",
        computerApp: { app: "Notes", bundleId: "com.apple.Notes" },
      },
      arguments: {},
      outcome: null,
    },
  ];
  for (const [index, call] of calls.entries()) {
    await sql`insert into tool_calls(id,thread_id,run_id,call_id,origin,tool,integration,arguments,status,output,is_error,started_at,completed_at,completion_order)
      values(${call.id},'thr_steps','run_steps',${call.id},'host-harness',${JSON.stringify(call.tool)}::jsonb,
        ${call.integration === null ? null : JSON.stringify(call.integration)}::jsonb,${JSON.stringify(call.arguments)}::jsonb,
        ${call.outcome ? "completed" : "open"},${call.outcome ? JSON.stringify(call.outcome.output) : null}::jsonb,
        ${call.outcome?.isError ?? null},${at},${call.outcome ? at : null},${call.outcome ? index + 1 : null})`.execute(
      database,
    );
    await sql`insert into transcript_items(id,thread_id,run_id,kind,position,visible,is_turn_start,created_at,tool_call_id,view)
      values(${`tool:${call.id}`},'thr_steps','run_steps','tool',${index + 2},true,false,${at},${call.id},
        ${JSON.stringify({ title: call.tool.name, status: call.outcome ? "done" : "running", tool: call.tool })}::jsonb)`.execute(
      database,
    );
  }
  const epoch = async () =>
    (await sql<{ epoch: string }>`select epoch::text from client_sync_state`.execute(database))
      .rows;
  const before = await epoch();
  expect(before.length).toBeGreaterThan(0);

  await migrateToLatest(database);

  const steps = Object.fromEntries(
    (await database.selectFrom("toolCalls").select(["id", "step"]).execute()).map((row) => [
      row.id,
      row.step,
    ]),
  );
  expect(steps).toEqual({
    call_read: {
      kind: "read",
      effect: "read",
      action: "command",
      paths: ["docs/a.md"],
      target: "cat docs/a.md",
      subject: "a.md",
    },
    call_login: {
      kind: "home",
      effect: "write",
      name: "saved_login_request",
      subject: site,
      result: {
        access: { credential: "login", result: { status: "ready", site, account: "ops@brex.com" } },
      },
    },
    call_open: {
      kind: "command",
      effect: "write",
      target: "pnpm test",
      description: "Run the tests",
    },
    call_legacy: { kind: "other", effect: "write" },
  });
  const views = Object.fromEntries(
    (
      await database
        .selectFrom("transcriptItems")
        .select(["toolCallId", "view"])
        .where("kind", "=", "tool")
        .execute()
    ).map((row) => [row.toolCallId, row.view]),
  );
  for (const call of calls) expect(views[call.id]?.step, call.id).toEqual(steps[call.id]);
  expect(views.call_read).toMatchObject({ status: "done", tool: { name: "shell" } });
  expect(views.call_open).toMatchObject({ status: "running" });
  // A shape no Home writes any more is not drawn.
  expect(views.call_legacy).not.toHaveProperty("integration");
  expect(views.call_legacy).toMatchObject({ tool: null });
  expect(JSON.stringify(views)).not.toContain("lgr_never-on-a-card");
  expect(
    (
      await sql<{ notNull: boolean }>`select attnotnull as "notNull" from pg_attribute
        where attrelid = 'tool_calls'::regclass and attname = 'step'`.execute(database)
    ).rows[0]?.notNull,
  ).toBe(true);
  const after = await epoch();
  expect(after).toHaveLength(before.length);
  for (const [index, row] of after.entries()) expect(row.epoch).not.toBe(before[index]?.epoch);
});

it("releases every Run and task held as waiting-for-run and drops the Run count (0139)", async () => {
  await startBefore(runsWithoutACountMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-runs-without-a-count");
  const principal = await database
    .selectFrom("principals")
    .select("id")
    .where("userId", "=", person.userId)
    .executeTakeFirstOrThrow();
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values('harness',${person.environmentId},'codex','Codex','{}',1,'isolated',true,true,'codex')`.execute(
    database,
  );
  await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs)
    values('chain',100,100,0,0)`.execute(database);
  await sql`insert into threads(id,lineage_root_thread_id,purpose,listed,title,icon_source,color,environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id,run_start_hold_reason)
    values('thr_held','thr_held','task',true,'Held','provisional','blue',${person.environmentId},'harness','{}',${person.userId},${principal.id},'waiting-for-run')`.execute(
    database,
  );
  await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content)
    values('msg_held','thr_held',1,'user',${principal.id},'{"kind":"user"}','[{"type":"text","text":"Go"}]')`.execute(
    database,
  );
  await sql`insert into runs(id,thread_id,environment_id,harness_instance_id,model_selection,requested_by,actor_principal_id,authority_source,run_ordinal,seed_input_id,activation_input_id,causal_chain_id,access_mode,status,start_hold_reason)
    values('run_held','thr_held',${person.environmentId},'harness','{}',${person.userId},${principal.id},'{}',0,'msg_held','msg_held','chain','full-access','queued','waiting-for-run')`.execute(
    database,
  );
  const epoch = async () =>
    (await sql<{ epoch: string }>`select epoch::text from client_sync_state`.execute(database))
      .rows;
  const before = await epoch();
  expect(before.length).toBeGreaterThan(0);
  const runnerColumn = async () =>
    (
      await sql<{ name: string }>`select attname as name from pg_attribute
        where attrelid = 'runners'::regclass and attname = 'max_concurrent_runs' and not attisdropped`.execute(
        database,
      )
    ).rows;
  expect(await runnerColumn()).toHaveLength(1);

  await migrateToLatest(database);

  // Released, not failed: the Home offers the Run again at once.
  expect(
    await database
      .selectFrom("runs")
      .innerJoin("threads", "threads.id", "runs.threadId")
      .select(["runs.status", "runs.startHoldReason", "threads.runStartHoldReason"])
      .where("runs.id", "=", "run_held" as never)
      .executeTakeFirstOrThrow(),
  ).toEqual({ runStartHoldReason: null, startHoldReason: null, status: "queued" });
  // The hold no longer exists; the one hold that remains, and none, are still accepted.
  await expect(
    sql`update runs set start_hold_reason = 'waiting-for-run' where id = 'run_held'`.execute(
      database,
    ),
  ).rejects.toThrow(/runs_start_hold_reason_check/u);
  await expect(
    sql`update threads set run_start_hold_reason = 'waiting-for-run' where id = 'thr_held'`.execute(
      database,
    ),
  ).rejects.toThrow(/threads_run_start_hold_reason_check/u);
  for (const reason of ["previous-stop-unconfirmed", null]) {
    await sql`update runs set start_hold_reason = ${reason} where id = 'run_held'`.execute(
      database,
    );
    await sql`update threads set run_start_hold_reason = ${reason} where id = 'thr_held'`.execute(
      database,
    );
  }
  expect(await runnerColumn()).toEqual([]);
  // Clients that cached the hold read again.
  const after = await epoch();
  expect(after).toHaveLength(before.length);
  for (const [index, row] of after.entries()) expect(row.epoch).not.toBe(before[index]?.epoch);
});

it("moves a listed task inside another to the top and drops `listed` for the parentless rule (0146)", async () => {
  await startBefore(sidebarTaskMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-sidebar-task");
  const principal = await database
    .selectFrom("principals")
    .select("id")
    .where("userId", "=", person.userId)
    .executeTakeFirstOrThrow();
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values('harness',${person.environmentId},'codex','Codex','{}',1,'isolated',true,true,'codex')`.execute(
    database,
  );
  // Rows as the last release wrote them: Voice, a task it delegated that was listed under it, a
  // task a delegation promoted while it stayed inside its delegator, one still inside, a task.
  const thread = (
    id: string,
    purpose: string,
    parent: string | null,
    root: string,
    listed: boolean,
  ) =>
    sql`insert into threads(id,lineage_root_thread_id,parent_thread_id,purpose,listed,title,icon_source,color,environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id)
      values(${id},${root},${parent},${purpose},${listed},${id},'provisional','blue',${person.environmentId},'harness','{}',${person.userId},${principal.id})`.execute(
      database,
    );
  await thread("thr_voice", "voice", null, "thr_voice", false);
  await thread("thr_voice_child", "task", "thr_voice", "thr_voice", true);
  await thread("thr_task", "task", null, "thr_task", true);
  await thread("thr_promoted", "task", "thr_task", "thr_task", true);
  await thread("thr_inside", "task", "thr_promoted", "thr_task", false);
  const epoch = async () =>
    (await sql<{ epoch: string }>`select epoch::text from client_sync_state`.execute(database))
      .rows;
  const before = await epoch();
  expect(before.length).toBeGreaterThan(0);

  await migrateToLatest(database);

  expect(
    await database
      .selectFrom("threads")
      .select(["id", "parentThreadId", "lineageRootThreadId"])
      .where("id", "like", "thr_%" as never)
      .orderBy("id")
      .execute(),
  ).toEqual([
    { id: "thr_inside", parentThreadId: "thr_promoted", lineageRootThreadId: "thr_task" },
    { id: "thr_promoted", parentThreadId: null, lineageRootThreadId: "thr_task" },
    { id: "thr_task", parentThreadId: null, lineageRootThreadId: "thr_task" },
    { id: "thr_voice", parentThreadId: null, lineageRootThreadId: "thr_voice" },
    { id: "thr_voice_child", parentThreadId: null, lineageRootThreadId: "thr_voice" },
  ]);
  expect(
    (
      await sql<{ name: string }>`select attname as name from pg_attribute
        where attrelid = 'threads'::regclass and attname = 'listed' and not attisdropped`.execute(
        database,
      )
    ).rows,
  ).toEqual([]);
  // The task windows' partial indexes read the new rule, under their own names.
  const indexes = (
    await sql<{ name: string; definition: string }>`select indexname as name, indexdef as definition
      from pg_indexes where tablename = 'threads' and indexname like 'threads_current_%'
      order by indexname`.execute(database)
  ).rows;
  expect(indexes.map(({ name }) => name)).toEqual([
    "threads_current_active",
    "threads_current_done",
    "threads_current_open",
  ]);
  for (const { definition } of indexes) {
    expect(definition).toContain("(purpose = 'task'::text)");
    expect(definition).toContain("(parent_thread_id IS NULL)");
  }
  expect(
    (
      await sql<{ count: number }>`select count(*)::int as count from pg_indexes
        where tablename = 'threads' and indexdef like '%listed%'`.execute(database)
    ).rows,
  ).toEqual([{ count: 0 }]);
  // Clients that cached a Thread with its old parent read again.
  const after = await epoch();
  expect(after).toHaveLength(before.length);
  for (const [index, row] of after.entries()) expect(row.epoch).not.toBe(before[index]?.epoch);
});

it("strips retired harness config keys while preserving account configuration (0149)", async () => {
  await startBefore(retiredHarnessConfigMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-retired-harness-config");
  const accountConfig = {
    provider: "openai-compatible",
    baseUrl: "https://models.example.invalid/v1",
    gcpProject: "example-project",
    gcpLocation: "us-central1",
    systemPrompt: "Keep this prompt.",
    models: [{ id: "model-a", label: "Model A" }],
  };
  const retiredValues = Object.fromEntries(
    retiredHarnessConfigKeys.map((key, index) => [key, index + 1]),
  );
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values
      ('harness_mixed', ${person.environmentId}, 'codex', 'Mixed', ${JSON.stringify({ ...accountConfig, ...retiredValues })}::jsonb, 3, 'isolated', true, true, 'openai'),
      ('harness_clean', ${person.environmentId}, 'claude', 'Clean', ${JSON.stringify({ provider: "anthropic", systemPrompt: "Untouched" })}::jsonb, 2, 'isolated', true, false, 'anthropic'),
      ('harness_only_retired', ${person.environmentId}, 'pi', 'Retired Only', ${JSON.stringify({ maxTurns: 100, startupTimeoutMs: 15_000, maxBudgetUsd: 5 })}::jsonb, 1, 'isolated', true, false, 'pi')`.execute(
    database,
  );

  await migrateToLatest(database);

  const readConfigs = async () =>
    database
      .selectFrom("harnessInstances")
      .select(["id", "config", "runtimeRevision"])
      .where("id", "in", ["harness_mixed", "harness_clean", "harness_only_retired"] as never[])
      .orderBy("id")
      .execute();

  expect(await readConfigs()).toEqual([
    {
      id: "harness_clean",
      config: { provider: "anthropic", systemPrompt: "Untouched" },
      runtimeRevision: 2,
    },
    {
      id: "harness_mixed",
      config: accountConfig,
      runtimeRevision: 3,
    },
    {
      id: "harness_only_retired",
      config: {},
      runtimeRevision: 1,
    },
  ]);

  // Re-running the SQL directly is a clean no-op.
  await sql.raw(RETIRED_HARNESS_CONFIG_SQL).execute(database);
  expect(await readConfigs()).toEqual([
    {
      id: "harness_clean",
      config: { provider: "anthropic", systemPrompt: "Untouched" },
      runtimeRevision: 2,
    },
    {
      id: "harness_mixed",
      config: accountConfig,
      runtimeRevision: 3,
    },
    {
      id: "harness_only_retired",
      config: {},
      runtimeRevision: 1,
    },
  ]);
});

it("normalizes nonterminal runs.background_deadline_at on upgrade while leaving terminal runs untouched (0149)", async () => {
  await startBefore(retiredHarnessConfigMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-bg-deadline-upgrade");
  const principal = await database
    .selectFrom("principals")
    .select("id")
    .where("userId", "=", person.userId)
    .executeTakeFirstOrThrow();
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values('harness_bg',${person.environmentId},'codex','Codex','{}',1,'isolated',true,true,'codex')`.execute(
    database,
  );
  await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs)
    values('chain_bg',100,100,0,0)`.execute(database);

  const pastDeadline = new Date(Date.now() - 2 * 60 * 60 * 1_000);
  const soonDeadline = new Date(Date.now() + 10 * 60 * 1_000);
  const farFutureDeadline = new Date(Date.now() + 8 * 60 * 60 * 1_000);

  const seedRun = async (input: {
    readonly id: string;
    readonly status: string;
    readonly phase: "turn" | "background";
    readonly backgroundDeadlineAt: Date | null;
  }) => {
    const threadId = `thr_${input.id}`;
    const messageId = `msg_${input.id}`;
    await sql`insert into threads(id,lineage_root_thread_id,purpose,title,icon_source,color,environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id)
      values(${threadId},${threadId},'task',${input.id},'provisional','blue',${person.environmentId},'harness_bg','{}',${person.userId},${principal.id})`.execute(
      database,
    );
    await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content)
      values(${messageId},${threadId},1,'input',${principal.id},'{"kind":"human","displayName":"Maya"}','[{"type":"text","text":"Go"}]')`.execute(
      database,
    );
    await sql`insert into runs(id,thread_id,environment_id,harness_instance_id,model_selection,requested_by,actor_principal_id,authority_source,run_ordinal,seed_input_id,activation_input_id,causal_chain_id,access_mode,status,phase,background_deadline_at)
      values(${input.id},${threadId},${person.environmentId},'harness_bg','{}',${person.userId},${principal.id},'{}',0,${messageId},${messageId},'chain_bg','full-access',${input.status},${input.phase},${input.backgroundDeadlineAt})`.execute(
      database,
    );
  };

  await seedRun({
    id: "run_fg_running_stale",
    status: "running",
    phase: "turn",
    backgroundDeadlineAt: pastDeadline,
  });
  await seedRun({
    id: "run_fg_waiting_stale",
    status: "waiting",
    phase: "turn",
    backgroundDeadlineAt: soonDeadline,
  });
  await seedRun({
    id: "run_bg_running_expired",
    status: "running",
    phase: "background",
    backgroundDeadlineAt: pastDeadline,
  });
  await seedRun({
    id: "run_bg_queued_null",
    status: "queued",
    phase: "background",
    backgroundDeadlineAt: null,
  });
  await seedRun({
    id: "run_bg_starting_future",
    status: "starting",
    phase: "background",
    backgroundDeadlineAt: farFutureDeadline,
  });
  await seedRun({
    id: "run_term_fg_interrupted",
    status: "interrupted",
    phase: "turn",
    backgroundDeadlineAt: pastDeadline,
  });
  await seedRun({
    id: "run_term_bg_completed",
    status: "completed",
    phase: "background",
    backgroundDeadlineAt: pastDeadline,
  });

  const beforeUpgradeMs = Date.now();
  await migrateToLatest(database);
  const afterUpgradeMs = Date.now();

  const rows = new Map(
    (
      await database
        .selectFrom("runs")
        .select(["id", "status", "phase", "backgroundDeadlineAt"])
        .where("id", "like", "run_%" as never)
        .execute()
    ).map((row) => [row.id, row]),
  );

  // Foreground nonterminal runs have stale deadlines cleared to NULL.
  expect(rows.get("run_fg_running_stale" as never)?.backgroundDeadlineAt).toBeNull();
  expect(rows.get("run_fg_waiting_stale" as never)?.backgroundDeadlineAt).toBeNull();

  // Active background runs with expired or missing deadlines receive a fresh 4h window.
  for (const id of ["run_bg_running_expired", "run_bg_queued_null"] as const) {
    const deadline = rows.get(id as never)?.backgroundDeadlineAt;
    expect(deadline).toBeInstanceOf(Date);
    expect(deadline!.getTime()).toBeGreaterThanOrEqual(
      beforeUpgradeMs + runBackgroundMaxMs - 1_000,
    );
    expect(deadline!.getTime()).toBeLessThanOrEqual(afterUpgradeMs + runBackgroundMaxMs + 5_000);
  }

  // A background run whose deadline is already farther out keeps its later deadline.
  expect(rows.get("run_bg_starting_future" as never)?.backgroundDeadlineAt).toEqual(
    farFutureDeadline,
  );

  // Terminal runs are untouched in both phases.
  expect(rows.get("run_term_fg_interrupted" as never)?.backgroundDeadlineAt).toEqual(pastDeadline);
  expect(rows.get("run_term_bg_completed" as never)?.backgroundDeadlineAt).toEqual(pastDeadline);
});

it("migrates Chrome tab sharing data and preserves sign-ins and remaining authority", async () => {
  await startBefore(removeChromeTabsMigrationName);
  const owner = await seedPersonalFixture(database, "/fixture/agent-home");
  const { userId, deploymentId } = owner;
  const sources = new BrowserSourceStore(database);
  const requests = new RequestStore(database);
  const origin = "http://127.0.0.1:4315";
  const liveSource = createId("browserSource");
  const signInSource = createId("browserSource");
  const alreadyDisconnected = createId("browserSource");
  const deviceId = createId("device");
  const profileId = createId("browserProfile");
  const profile = { kind: "browser-profile", profileId } as const;
  const chrome = { kind: "chrome-tabs", sourceId: liveSource };
  const selected = { scope: "selected", tasks: true, resources: [chrome, profile] };
  const chromeOnly = { scope: "selected", tasks: false, resources: [chrome] };
  // These connections predate access notices. Seed them in the schema that still has shared tabs.
  const connection = async (label: string) => {
    const id = createId("agentConnection");
    await sql`insert into agent_connections
      (id, user_id, label, client_name, access_mode, credential, resource, connected_at, expires_at, "grant", consent_version)
      values (${id}, ${userId}, ${label}, ${label}, 'full-access', 'token', 'opensteer:mcp/any',
        now(), now() + interval '90 days', '{"scope":"everything"}', 2)`.execute(database);
    await sql`insert into agent_connection_tokens (token_hash, connection_id, kind, created_at)
      values (${crypto.randomUUID()}, ${id}, 'direct', now())`.execute(database);
    return { id, label };
  };
  const mixed = await connection("Mixed grant");
  const stopping = await connection("Stopping Chrome");
  const confirmed = await connection("Already detached");
  const acknowledged = await connection("Already checked");
  const unrelated = await connection("All access");

  const threadId = await legacySessionTask(owner, mixed.id, "Mixed grant");
  const session = { id: `ags_${crypto.randomUUID()}`, threadId };
  await sql`insert into agent_sessions (id, connection_id, user_id, thread_id, status)
    values (${session.id}, ${mixed.id}, ${userId}, ${threadId}, 'active')`.execute(database);
  const { grantRevision } = await database
    .selectFrom("agentConnections")
    .select("grantRevision")
    .where("id", "=", mixed.id)
    .executeTakeFirstOrThrow();
  const operationTarget = { grant: profile, name: "Work browser", device: null };
  const operation = async (key: string) => {
    const id = createId("agentOperation");
    await sql`insert into agent_operations
      (id, session_id, connection_id, user_id, operation_key, tool, argument_digest, target,
       grant_revision, mode, effect, state, calls)
      values (${id}, ${session.id}, ${mixed.id}, ${userId}, ${key}, 'browser_use',
        ${crypto.randomUUID()}, ${JSON.stringify(operationTarget)}::jsonb, ${grantRevision},
        'full-access', 'write', 'admitted', 'print(1)')`.execute(database);
    return { id };
  };
  const pending = await operation("pending");
  const requestId = createId("request");
  const operationAsk = {
    kind: "form",
    title: "Run a script?",
    detail: "Run a script in Chrome",
    detailFormat: "plain",
    fields: [
      {
        id: operationDecisionFieldId,
        prompt: "Allow this once?",
        choices: [
          { label: "Allow once", value: operationAllow },
          { label: "Don't allow", value: operationDeny },
        ],
        custom: false,
        multiSelect: false,
        secret: false,
      },
    ],
  };
  const operationCopy = {
    operationId: pending.id,
    connectionId: mixed.id,
    summary: "Run a script in Chrome",
    calls: "print(1)",
    agentReason: null,
    target: operationTarget,
    decisionFieldId: operationDecisionFieldId,
  };
  await sql`insert into requests
    (id, kind, status, mode, originating_thread_id, originating_agent_session_id, call_id,
     requested_by, required_actor, presentation, payload, agent_operation)
    values (${requestId}, 'person.question', 'pending', 'durable', ${session.threadId}, ${session.id},
      ${`operation:${pending.id}:${crypto.randomUUID()}`}, ${userId}, 'requester',
      ${JSON.stringify(operationAsk)}::jsonb, '{"kind":"person.question"}',
      ${JSON.stringify(operationCopy)}::jsonb)`.execute(database);
  await database
    .updateTable("agentOperations")
    .set({ state: "pending", requestId })
    .where("id", "=", pending.id)
    .execute();
  const handedOff = await operation("handed-off");
  const remaining = await operation("remaining");
  const proposal = { request: { id: createId("request") } };
  const proposalAsk = {
    kind: "form",
    title: "Update access?",
    detail: "",
    fields: [
      {
        id: "decision",
        prompt: "Update access?",
        choices: [{ label: "Decline", value: "decline" }],
        custom: false,
        multiSelect: false,
        secret: false,
      },
    ],
  };
  await sql`insert into requests
    (id, kind, status, mode, originating_thread_id, originating_agent_session_id, call_id,
     requested_by, required_actor, presentation, payload)
    values (${proposal.request.id}, 'person.question', 'pending', 'durable', ${session.threadId},
      ${session.id}, 'legacy-proposal', ${userId}, 'owner', ${JSON.stringify(proposalAsk)}::jsonb,
      '{"kind":"person.question"}')`.execute(database);
  const retainedTarget = { grant: chrome, name: "Browser on Work Mac", device: null };
  const attemptId = crypto.randomUUID();
  const confirmedAt = "2026-01-01T00:00:00.000Z";
  const attachment = { threadId: session.threadId, sourceId: liveSource, grantRevision: 1 };
  const signInPairing = crypto.randomUUID();
  const retiredPairing = crypto.randomUUID();

  const seed = async (statement: ReturnType<typeof sql>) => statement.execute(database);
  await seed(sql`insert into browser_sources (id, owner_id, name, token_hash, paired_origin, pairing_id, device_id, live_tabs_only)
    values
      (${liveSource}, ${userId}, 'Live source', 'old-token', ${origin}, ${retiredPairing}, ${deviceId}, true),
      (${signInSource}, ${userId}, 'Sign-in source', 'sign-in-token', ${origin}, ${signInPairing}, null, false)`);
  await seed(sql`insert into browser_sources (id, owner_id, name, token_hash, revoked_at)
    values (${alreadyDisconnected}, ${userId}, 'Disconnected earlier', 'disconnected-token', now())`);
  await seed(sql`insert into browser_source_pairings
    (code_hash, owner_id, expires_at, consumed_at, canonical_origin, pairing_id, device_id, replace_source_id)
    values
      ('live', ${userId}, now() + interval '1 minute', now(), ${origin}, ${retiredPairing}, ${deviceId}, null),
      ('replace-live', ${userId}, now() + interval '1 minute', null, ${origin}, null, ${deviceId}, ${liveSource}),
      ('sign-in', ${userId}, now() + interval '1 minute', now(), ${origin}, ${signInPairing}, ${deviceId}, null),
      ('new', ${userId}, now() + interval '1 minute', null, ${origin}, null, ${deviceId}, null),
      ('no-device', ${userId}, now() + interval '1 minute', null, ${origin}, null, null, null)`);
  await seed(sql`insert into browser_site_grants (id, owner_id, deployment_id, site, preferred_source_id)
    values
      (${crypto.randomUUID()}, ${userId}, ${deploymentId}, 'https://retired.example', ${liveSource}),
      (${crypto.randomUUID()}, ${userId}, ${deploymentId}, 'https://kept.example', ${signInSource})`);
  await seed(sql`insert into browser_sign_ins (id, owner_id, site, source_id, source_name, session_id, actor)
    values
      ('retired-receipt', ${userId}, 'https://retired.example', ${liveSource}, 'Live source', 'browser', 'owner'),
      ('sign-in-receipt', ${userId}, 'https://kept.example', ${signInSource}, 'Sign-in source', 'browser', 'owner')`);
  await seed(
    sql`update agent_connections set "grant" = ${JSON.stringify(selected)}::jsonb where id = ${mixed.id}`,
  );
  await seed(sql`update agent_connections set "grant" = ${JSON.stringify(chromeOnly)}::jsonb,
    revoked_at = now(), cleanup_reason = 'revoked', cleanup_requested_at = now(),
    cleanup_claim_token = ${crypto.randomUUID()}::uuid, cleanup_claim_expires_at = now() + interval '1 hour',
    shared_chrome_attempts = ${JSON.stringify({ [attemptId]: attachment })}::jsonb
    where id = ${stopping.id}`);
  await seed(sql`update agent_connections set shared_chrome_attempts =
    ${JSON.stringify({ detached: { ...attachment, terminalEvidenceAt: confirmedAt } })}::jsonb
    where id = ${confirmed.id}`);
  await seed(sql`update agent_connections set acknowledged_uncertainty_at = ${confirmedAt}::timestamptz,
    shared_chrome_attempts = ${JSON.stringify({ acknowledged: { ...attachment, contactLostAt: confirmedAt } })}::jsonb
    where id = ${acknowledged.id}`);
  await seed(sql`update agent_operations set target = ${JSON.stringify(retainedTarget)}::jsonb
    where id in (${pending.id}, ${handedOff.id})`);
  await seed(sql`update agent_operations set state = 'handed-off', handed_off_at = now()
    where id = ${handedOff.id}`);
  await seed(sql`update requests set agent_operation = jsonb_set(agent_operation, '{target}', ${JSON.stringify(retainedTarget)}::jsonb)
    where id = ${requestId}`);
  const proposedCommand = {
    type: "connection.update",
    connectionId: mixed.id,
    expectedRevision: grantRevision,
    grant: chromeOnly,
  };
  const proposalPart = {
    type: proposedCommand.type,
    family: "connections",
    face: "widen-other",
    summary: "Update access",
    gives: null,
    command: proposedCommand,
    secretPaths: [],
    governs: { kind: "connection", id: mixed.id },
    askKey: "a".repeat(64),
    argumentsDigest: "b".repeat(64),
    proposer: { kind: "connection", key: mixed.id, name: mixed.label, taskTitle: null },
    agentReason: null,
    editor: null,
  };
  await seed(
    sql`update requests set command = ${JSON.stringify(proposalPart)}::jsonb where id = ${proposal.request.id}`,
  );
  // The same proposal from outside any connected agent's lineage: its asker waits to hear how
  // the question ended.
  const ownProposalId = createId("request");
  await seed(sql`insert into requests
    select (jsonb_populate_record(null::requests, to_jsonb(r) || jsonb_build_object(
      'id', ${ownProposalId}::text, 'call_id', 'own-proposal',
      'originating_agent_session_id', null, 'originating_home_key', 'legacy-own-proposal',
      'command', r.command || jsonb_build_object('askKey', repeat('c', 64))))).*
    from requests r where r.id = ${proposal.request.id}`);
  const commandId = createId("command");
  const recorded = {
    request: { decision: { kind: "approve", grant: selected } },
    result: { connection: { grant: chromeOnly } },
    output: { connection: { grant: selected } },
  };
  await seed(sql`insert into commands
    (id, requested_by, actor_principal_id, authority_source, idempotency_key, type, payload, status)
    select ${commandId}, ${userId}, id, '{"kind":"person"}'::jsonb, 'approve-chrome', 'connection.authorize',
      ${JSON.stringify(recorded)}::jsonb, 'succeeded'
    from principals where user_id = ${userId}`);
  await seed(sql`insert into command_attempts
    (id, requested_by, caller_key, type, idempotency_key, state, settled_at, outcome)
    values ('legacy-attempt', ${userId}, 'person', 'connection.authorize', 'approve-chrome', 'done', now(),
      ${JSON.stringify({ status: "done", result: recorded.result })}::jsonb)`);

  // Run the fix in a later startup, as on a Home that already installed Devices.
  await migrateToLatest(database, migrationsBefore(browserSourceReconnectMigrationName));
  await migrateToLatest(database);
  expect(await sources.retiredWithoutDevice(signInSource, "sign-in-token")).toBe(true);
  expect(await sources.retiredWithoutDevice(alreadyDisconnected, "disconnected-token")).toBe(false);
  expect(await sources.retiredWithoutDevice(alreadyDisconnected, "sign-in-token")).toBe(false);

  const rows = await database.selectFrom("agentConnections").selectAll().execute();
  const view = (id: string) => rows.find((row) => row.id === id)!;
  for (const row of rows) AgentGrantSchema.parse(row.grant);
  expect(view(mixed.id).grant).toEqual({ ...selected, resources: [profile] });
  expect(view(stopping.id).grant).toEqual({ ...chromeOnly, resources: [] });
  expect(view(unrelated.id).grant).toEqual({ scope: "everything" });
  expect(view(confirmed.id).lastActionUncertainAt).toBeNull();
  expect(view(acknowledged.id).lastActionUncertainAt).toBeNull();
  expect(view(mixed.id).lastActionUncertain).toMatchObject({
    attemptId: handedOff.id,
    generation: grantRevision,
    ending: "contact-lost",
  });
  expect(view(stopping.id)).toMatchObject({
    cleanupCompletedAt: null,
    cleanupClaimToken: null,
    lastActionUncertainAt: expect.any(Date),
    lastActionUncertain: { attemptId },
  });
  // The session's task is gone with the session: what was uncertain no longer names it.
  expect(view(stopping.id).lastActionUncertain).not.toHaveProperty("taskId");
  const claim = await claimConnectionCleanup(database, stopping.id);
  expect(await completeCleanupIfSettled(database, claim!)).toBe(true);
  const stopped = await database
    .selectFrom("agentConnections")
    .select(["cleanupCompletedAt", "lastActionUncertainAt"])
    .where("id", "=", stopping.id)
    .executeTakeFirstOrThrow();
  expect(stopped.cleanupCompletedAt).toBeInstanceOf(Date);
  expect(stopped.lastActionUncertainAt).toBeInstanceOf(Date);

  const savedRequest = RequestSchema.parse(await requests.get(requestId));
  expect(savedRequest).toMatchObject({
    status: "cancelled",
    cancellationReason: "resource-deleted",
  });
  expect(savedRequest.agentOperation).toBeUndefined();
  const savedProposal = RequestSchema.parse(await requests.get(proposal.request.id));
  expect(savedProposal).toMatchObject({
    status: "cancelled",
    command: { command: { grant: { ...chromeOnly, resources: [] } } },
  });
  expect(RequestSchema.parse(await requests.get(ownProposalId))).toMatchObject({
    status: "cancelled",
    cancellationReason: "resource-deleted",
  });
  // Only an asker outside a connected agent's lineage is told; that lineage gets no continuation.
  const continuations = await database
    .selectFrom("requestContinuations")
    .select(["requestId", "status"])
    .where("requestId", "in", [proposal.request.id, ownProposalId])
    .execute();
  expect(continuations).toEqual([{ requestId: ownProposalId, status: "waiting" }]);
  const activity = await listAgentOperations(database, {
    userId,
    connectionId: mixed.id,
    limit: 20,
  });
  expect(activity.operations.map((item) => AgentOperationViewSchema.parse(item).id)).toEqual([
    remaining.id,
  ]);
  const receipt = await database
    .selectFrom("commands")
    .select("payload")
    .where("id", "=", commandId)
    .executeTakeFirstOrThrow();
  expect(receipt.payload).toEqual({
    request: { decision: { kind: "approve", grant: { ...selected, resources: [profile] } } },
    result: { connection: { grant: { ...chromeOnly, resources: [] } } },
    output: { connection: { grant: { ...selected, resources: [profile] } } },
  });
  const commandAttempt = await database
    .selectFrom("commandAttempts")
    .select("outcome")
    .where("id", "=", "legacy-attempt")
    .executeTakeFirstOrThrow();
  expect(commandAttempt.outcome).toMatchObject({
    status: "done",
    result: { connection: { grant: { ...chromeOnly, resources: [] } } },
  });

  // A connection made before connections belonged to a device belongs to none, so no device's
  // removal or switch could govern it: it ends, and Chrome connects again through its Mac.
  // Its sites, its preference and what it signed in stay.
  expect(await sources.list(userId)).toEqual([]);
  expect(
    await database
      .selectFrom("browserSources")
      .select("revokedAt")
      .where("id", "=", signInSource)
      .executeTakeFirstOrThrow(),
  ).toEqual({ revokedAt: expect.any(Date) });
  await expect(
    sources.getSignIn({ ownerId: userId, invocationId: "retired-receipt" }),
  ).resolves.toBe(null);
  await expect(
    sources.getSignIn({ ownerId: userId, invocationId: "sign-in-receipt" }),
  ).resolves.toMatchObject({ sourceId: signInSource });
  expect(
    await database
      .selectFrom("browserSourcePairings")
      .select(["codeHash", "deviceId"])
      .orderBy("codeHash")
      .execute(),
  ).toEqual([
    { codeHash: "new", deviceId },
    { codeHash: "sign-in", deviceId },
  ]);
  expect(await sources.listGrants(userId)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ preferredSourceId: signInSource }),
      expect.objectContaining({ preferredSourceId: null }),
    ]),
  );
  // From here on, nothing is connected, or can be, without a device.
  await expect(
    sql`update browser_sources set revoked_at = null where id = ${signInSource}`.execute(database),
  ).rejects.toMatchObject({ code: "23514" });
  await expect(
    sql`insert into browser_source_pairings (code_hash, owner_id, expires_at, canonical_origin)
      values ('late-no-device', ${userId}, now() + interval '1 minute', ${origin})`.execute(
      database,
    ),
  ).rejects.toMatchObject({ code: "23514" });
  // A connection made for a device joins that device, so removing the device removes it.
  await sql`insert into devices (id, deployment_id, owner_kind, owner_user_id, name, kind, access_policy)
    select ${deviceId}, id, 'user', ${userId}, 'Mac', 'computer', '{}'::jsonb from deployments`.execute(
    database,
  );
  await expect(
    sources.consumePairing({
      codeHash: "new",
      tokenHash: "new-sign-in-token",
      name: "New sign-in source",
      origin,
      routeGeneration: null,
      replaces: { sourceId: signInSource, tokenHash: "sign-in-token" },
    }),
  ).resolves.toMatchObject({ deviceId });
  expect(await sources.retiredWithoutDevice(signInSource, "sign-in-token")).toBe(false);
  expect(
    (
      await sql`select column_name from information_schema.columns
      where table_schema='public' and column_name in ('live_tabs_only', 'shared_chrome_attempts')`.execute(
        database,
      )
    ).rows,
  ).toEqual([]);
});

it("drops personal_remote_pairing_codes while preserving sessions created earlier by a pairing code", async () => {
  await startBefore(removePersonalPairingCodesMigrationName);
  const owner = await seedPersonalFixture(database, "/tmp/opensteer-remove-pairing-codes");
  const sessionId = createId("authSession");
  const expiresAt = new Date("2027-01-01T00:00:00Z");
  await sql`
    insert into auth_sessions(id, user_id, token, device_label, expires_at, created_at, updated_at)
    values (${sessionId}, ${owner.userId}, ${`tok_${sessionId}`}, 'Paired Mac', ${expiresAt}, now(), now())
  `.execute(database);
  await sql`
    insert into personal_remote_sessions(auth_session_id, delivery, route_generation, route_kind, route_origin, created_at)
    values (${sessionId}, 'header', 1, 'private', 'https://mac.tailnet.example', now())
  `.execute(database);
  await sql`
    insert into personal_remote_pairing_codes(id, credential_hash, generation, issued_by_session_id, expires_at, created_at)
    values ('prp_1', 'hash_1', 1, ${sessionId}, ${expiresAt}, now())
  `.execute(database);

  await migrateToLatest(database);

  const table = await sql<{ exists: string | null }>`
    select to_regclass('public.personal_remote_pairing_codes') as exists
  `.execute(database);
  expect(table.rows[0]?.exists).toBeNull();
  const keptSession = await database
    .selectFrom("personalRemoteSessions")
    .select(["authSessionId", "routeKind", "routeOrigin"])
    .where("authSessionId", "=", sessionId)
    .executeTakeFirst();
  expect(keptSession).toEqual({
    authSessionId: sessionId,
    routeKind: "private",
    routeOrigin: "https://mac.tailnet.example",
  });
});

it("gives every device its use switch, on where anything was on, and keeps what was allowed (0155)", async () => {
  await startBefore(deviceUseSwitchMigrationName);
  await seedPersonalFixture(database, "/tmp/opensteer-device-use-switch");
  const { id: deploymentId } = await database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();
  const nothingOn = { browser: false, apps: false, agents: false, reach: "nobody" };
  const shell = { commands: true, forwarding: true, shares: [] };
  const seed = async (id: string, kind: string, policy: Record<string, unknown>) =>
    await sql`insert into devices(id, deployment_id, owner_kind, name, kind, access_policy, access_policy_revision)
      values (${id}, ${deploymentId}, 'deployment', ${id}, ${kind}, ${JSON.stringify(policy)}::jsonb, 1)`.execute(
      database,
    );
  const off = { ...nothingOn, ...shell };
  await seed("dev_off", "computer", off);
  await seed("dev_files", "computer", { ...off, reach: "owner" });
  await seed("dev_legacy", "computer", { reach: "nobody", ...shell });
  await seed("dev_main", "home", off);
  // A phone attached only through a Mac's screen: it never ran tasks, so its omitted Run tasks
  // was nothing it could provide.
  await seed("dev_screen_phone", "phone", {
    browser: false,
    apps: false,
    reach: "nobody",
    commands: false,
    forwarding: false,
    shares: [],
  });
  // A Mac being added: its issuance input is replayed with the same key and must still match.
  const initialAccess = { browser: true, apps: false, files: false };
  await database
    .insertInto("runnerEnrollments")
    .values({
      id: "enr_pending",
      name: "Pending Mac",
      tokenHash: "pending-token-hash",
      allowedModules: jsonValue(["shell"]),
      createdBy: null,
      ownerKind: "deployment",
      ownerUserId: null,
      idempotencyKey: "pending-mac",
      requestFingerprint: "pending-fingerprint",
      runnerKind: "local",
      expiresAt: new Date(Date.now() + 600_000),
      consumedAt: null,
      runnerId: null,
      initialAccess: jsonValue(initialAccess),
    } as never)
    .execute();

  await migrateToLatest(database, migrationsBefore(deviceAccessRulesMigrationName));
  expect(
    (
      await database
        .selectFrom("runnerEnrollments")
        .select("initialAccess")
        .where("id", "=", "enr_pending")
        .executeTakeFirstOrThrow()
    ).initialAccess,
  ).toEqual(initialAccess);

  const policies = Object.fromEntries(
    (
      await database
        .selectFrom("devices")
        .select(["id", "accessPolicy"])
        .where("id", "in", [
          "dev_off",
          "dev_files",
          "dev_legacy",
          "dev_main",
          "dev_screen_phone",
        ] as never[])
        .execute()
    ).map(({ id, accessPolicy }) => [id, accessPolicy]),
  );
  expect(policies).toEqual({
    dev_off: { ...off, use: false },
    // What was on stays allowed, and the device stays in use.
    dev_files: { ...off, reach: "owner", use: true },
    // An omitted switch read as on, so this device was in use.
    dev_legacy: { reach: "nobody", ...shell, use: true },
    // The main computer is always in use.
    dev_main: { ...off, use: true },
    dev_screen_phone: {
      browser: false,
      apps: false,
      reach: "nobody",
      commands: false,
      forwarding: false,
      shares: [],
      use: false,
    },
  });
});

it("lists the iPhone app's own device as a phone (0162)", async () => {
  await startBefore(iphoneDeviceKindMigrationName);
  await seedPersonalFixture(database, "/tmp/opensteer-iphone-device-kind");
  const { id: deploymentId } = await database
    .selectFrom("deployments")
    .select("id")
    .executeTakeFirstOrThrow();
  const seed = async (id: string, kind: string, platform: string | null, form: string | null) =>
    await sql`insert into devices(id, deployment_id, owner_kind, name, kind, platform, form, access_policy, access_policy_revision)
      values (${id}, ${deploymentId}, 'deployment', ${id}, ${kind}, ${platform}, ${form}, '{}'::jsonb, 1)`.execute(
      database,
    );
  await seed("dev_iphone_app", "unknown", "ios", "phone");
  await seed("dev_linux", "unknown", "linux", null);
  await seed("dev_agent_phone", "agent-phone", "android", "phone");

  await migrateToLatest(database);

  const kinds = Object.fromEntries(
    (
      await database
        .selectFrom("devices")
        .select(["id", "kind"])
        .where("id", "in", ["dev_iphone_app", "dev_linux", "dev_agent_phone"] as never[])
        .execute()
    ).map(({ id, kind }) => [id, kind]),
  );
  expect(kinds).toEqual({
    dev_iphone_app: "phone",
    dev_linux: "unknown",
    dev_agent_phone: "phone",
  });
});

it("preserves only the last outstanding provider refusal per account on upgrade (0210)", async () => {
  await startBefore(harnessAuthRefusalMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-auth-refusal");
  const [account, other] = [createId("harnessInstance"), createId("harnessInstance")];
  const run = createId("run");
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values(${account},${person.environmentId},'codex','One','{}',1,'isolated',true,true,'codex'),
          (${other},${person.environmentId},'codex','Two','{}',1,'isolated',true,false,'codex')`.execute(
    database,
  );
  const refused = "2026-11-02T00:00:00.000Z";
  for (const [id, reason, status, created, sourceRunId] of [
    [account, "signed-out", "pending", "2026-11-01T00:00:00.000Z", createId("run")],
    [account, "signed-out", "pending", refused, run],
    [account, "usage-limit", "pending", "2026-11-03T00:00:00.000Z", createId("run")],
    [other, "signed-out", "declined", refused, createId("run")],
    [other, "usage-limit", "pending", refused, createId("run")],
  ] as const) {
    const settlement = {
      mode: "account-link",
      subjectKind: "home-auth",
      harnessInstanceId: id,
      authReason: reason,
      sourceRunId,
    };
    await sql`insert into requests (id,kind,mode,status,originating_home_key,call_id,requested_by,required_actor,presentation,payload,settlement,created_at)
      values (${createId("request")},'person.question','durable',${status},${"auth:" + id},${"home-auth:" + sourceRunId},
        ${person.userId},'owner','{}','{"kind":"person.question"}',${JSON.stringify(settlement)}::jsonb,${created}::timestamptz)`.execute(
      database,
    );
  }
  await migrateToLatest(database);
  const read = (id: typeof account) =>
    database
      .selectFrom("harnessInstances")
      .select(["authRefusedAt", "authRefusedRunId"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  expect(await read(account)).toEqual({ authRefusedAt: new Date(refused), authRefusedRunId: run });
  expect(await read(other)).toEqual({ authRefusedAt: null, authRefusedRunId: null });
});

it("stands each group where it showed, last and in its order, as a task stands (0220)", async () => {
  await startBefore(taskGroupOrderMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-task-group-order");
  const groups = [
    [createId("taskGroup"), "Sales", 2],
    [createId("taskGroup"), "Hiring", 0],
    [createId("taskGroup"), "Product", 1],
  ] as const;
  for (const [id, name, position] of groups)
    await sql`insert into task_groups(id,owner_id,name,position)
      values(${id},${person.userId},${name},${position})`.execute(database);
  const epoch = async () =>
    (await sql<{ epoch: string }>`select epoch::text from client_sync_state`.execute(database))
      .rows[0]?.epoch;
  const before = await epoch();

  await migrateToLatest(database);

  const rows = await database
    .selectFrom("taskGroups")
    .select(["name", "orderKey"])
    .orderBy("orderKey")
    .execute();
  expect(rows.map(({ name }) => name)).toEqual(["Hiring", "Product", "Sales"]);
  // Below any task there can be, the oldest included.
  for (const { orderKey } of rows)
    expect(orderKey > taskOrderKeyAt(Date.parse("2020-01-01T00:00:00Z"))).toBe(true);
  await expect(
    sql`update task_groups set order_key = '80' where name = 'Sales'`.execute(database),
  ).rejects.toThrow(/task_groups_order_key_check/u);
  // A group an older release makes still running takes the top, as its task would.
  await sql`insert into task_groups(id,owner_id,name,position)
    values(${createId("taskGroup")},${person.userId},'Older release',3)`.execute(database);
  expect((await readTaskGroups(database, person.userId)).map(({ name }) => name)).toEqual([
    "Older release",
    "Hiring",
    "Product",
    "Sales",
  ]);
  // Clients that cached groups without a place read again.
  expect(await epoch()).not.toBe(before);
});

it("pins none of the groups a person has, and keeps each where it stands (0223)", async () => {
  await startBefore(taskGroupPinsMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-task-group-pins");
  const sales = createId("taskGroup");
  await sql`insert into task_groups(id,owner_id,name,order_key)
    values(${sales},${person.userId},'Sales','8')`.execute(database);

  await migrateToLatest(database);

  expect(await readTaskGroups(database, person.userId)).toEqual([
    { id: sales, name: "Sales", pinned: false, orderKey: "8" },
  ]);
});

it("lists every task where it showed, newest asked first, and orders the open list by place (0209)", async () => {
  await startBefore(taskArrangementMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-task-arrangement");
  const principal = await database
    .selectFrom("principals")
    .select("id")
    .where("userId", "=", person.userId)
    .executeTakeFirstOrThrow();
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values('harness',${person.environmentId},'codex','Codex','{}',1,'isolated',true,true,'codex')`.execute(
    database,
  );
  // Rows as the last release wrote them, each asked for work at its own time; one is Done.
  const asked = {
    thr_old: ["2025-12-31T23:59:59.999Z", null],
    thr_mid: ["2026-03-04T05:06:07.890123Z", null],
    thr_new: ["2026-06-01T00:00:00Z", null],
    thr_done: ["2026-02-01T00:00:00Z", "2026-02-02T00:00:00Z"],
  } as const;
  for (const [id, [askedAt, doneAt]] of Object.entries(asked))
    await sql`insert into threads(id,lineage_root_thread_id,purpose,title,icon_source,color,environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id,asked_at,done_at)
      values(${id},${id},'task',${id},'provisional','blue',${person.environmentId},'harness','{}',${person.userId},${principal.id},${askedAt}::timestamptz,${doneAt}::timestamptz)`.execute(
      database,
    );
  const epoch = async () =>
    (await sql<{ epoch: string }>`select epoch::text from client_sync_state`.execute(database))
      .rows;
  const before = await epoch();
  expect(before.length).toBeGreaterThan(0);

  await migrateToLatest(database);

  const rows = await database
    .selectFrom("threads")
    .select(["id", "pinned", "orderKey"])
    .where("id", "like", "thr_%" as never)
    .orderBy("pinned", "desc")
    .orderBy("orderKey")
    .orderBy("id")
    .execute();
  // Microseconds drop, as a client's clock has none.
  const at = (iso: string) =>
    taskOrderKeyAt(Math.floor(Date.parse(iso.replace(/(\.\d{3})\d+/u, "$1"))));
  expect(rows).toEqual([
    { id: "thr_new", pinned: false, orderKey: at(asked.thr_new[0]) },
    { id: "thr_mid", pinned: false, orderKey: at(asked.thr_mid[0]) },
    { id: "thr_done", pinned: false, orderKey: at(asked.thr_done[0]) },
    { id: "thr_old", pinned: false, orderKey: at(asked.thr_old[0]) },
  ]);
  // A row an older release writes takes the top's key as of its write, by the database's clock.
  const written = await sql<{
    key: string;
    ms: string;
  }>`insert into threads(id,lineage_root_thread_id,purpose,title,icon_source,color,environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id)
    values('thr_older_release','thr_older_release','task','Older release','provisional','blue',${person.environmentId},'harness','{}',${person.userId},${principal.id})
    returning order_key as key, floor(extract(epoch from now()) * 1000)::bigint::text as ms`.execute(
    database,
  );
  expect(written.rows[0]?.key).toBe(taskOrderKeyAt(Number(written.rows[0]?.ms)));
  // The Home stores keys only in the form clients compare.
  for (const bad of ["", "80", "A8", "8g", `${"1".repeat(65)}`])
    await expect(
      sql`update threads set order_key = ${bad} where id = 'thr_old'`.execute(database),
    ).rejects.toThrow(/threads_order_key_check/u);
  await sql`update threads set order_key = ${"1".repeat(64)} where id = 'thr_old'`.execute(
    database,
  );
  // The open list's index orders tasks as clients draw them, in place of the newest-asked one.
  const indexes = (
    await sql<{ name: string; definition: string }>`select indexname as name, indexdef as definition
      from pg_indexes where tablename = 'threads' and indexname like 'threads_current_%'
      order by indexname`.execute(database)
  ).rows;
  expect(indexes.map(({ name }) => name)).toEqual([
    "threads_current_active",
    "threads_current_done",
    "threads_current_open",
  ]);
  const open = indexes.find(({ name }) => name === "threads_current_open")!.definition;
  expect(open).toContain("(created_by, pinned DESC, order_key, id)");
  for (const clause of [
    "(purpose = 'task'::text)",
    "(parent_thread_id IS NULL)",
    "(removed_at IS NULL)",
    "(done_at IS NULL)",
    "(status <> 'archived'::text)",
  ])
    expect(open).toContain(clause);
  // Clients that cached task rows without a place read again.
  const after = await epoch();
  expect(after).toHaveLength(before.length);
  for (const [index, row] of after.entries()) expect(row.epoch).not.toBe(before[index]?.epoch);
});

it("clears stored completion news on interrupted and unproven runs while keeping genuine failures and direct messages (0224)", async () => {
  await startBefore(interruptedRunsNotNewsMigrationName);
  const person = await seedPersonalFixture(database, "/tmp/opensteer-interrupted-not-news");
  const principal = await database
    .selectFrom("principals")
    .select("id")
    .where("userId", "=", person.userId)
    .executeTakeFirstOrThrow();
  await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
    values('harness_0223',${person.environmentId},'codex','Codex','{}',1,'isolated',true,true,'codex')`.execute(
    database,
  );
  await sql`insert into causal_chains(id,max_delegations,max_autonomous_runs,used_delegations,used_autonomous_runs)
    values('chain_0223',100,100,0,0)`.execute(database);

  const completedAt = new Date("2026-11-10T12:00:00.000Z");
  const directMessageAt = new Date("2026-11-10T12:05:00.000Z");
  const cases = [
    {
      id: "thr_0223_interrupted",
      runStatus: "interrupted",
      failure: null,
      directMessageAt: null,
    },
    {
      id: "thr_0223_unproven",
      runStatus: "failed",
      failure: {
        code: "execution_termination_unproven",
        message: "Stopping could not be confirmed.",
        retryable: false,
        status: "failed",
      },
      directMessageAt: null,
    },
    {
      id: "thr_0223_genuine_failure",
      runStatus: "failed",
      failure: {
        code: "provider_error",
        message: "Provider failed.",
        retryable: false,
        status: "failed",
      },
      directMessageAt: null,
    },
    {
      id: "thr_0223_interrupted_with_dm",
      runStatus: "interrupted",
      failure: null,
      directMessageAt,
    },
  ] as const;

  for (const item of cases) {
    const msgId = `msg_${item.id}`;
    await sql`insert into threads(
        id,lineage_root_thread_id,purpose,title,icon_source,color,environment_id,
        harness_instance_id,model_selection,created_by,created_by_principal_id,
        latest_run_completed_at,latest_direct_message_at
      )
      values(
        ${item.id},${item.id},'task',${item.id},'provisional','blue',${person.environmentId},
        'harness_0223','{}',${person.userId},${principal.id},
        ${completedAt},${item.directMessageAt}
      )`.execute(database);
    await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content,created_at)
      values(${msgId},${item.id},1,'user',${principal.id},'{"kind":"human"}','[{"type":"text","text":"Hi"}]',${completedAt})`.execute(
      database,
    );
    await sql`insert into runs(
        id,thread_id,environment_id,harness_instance_id,model_selection,requested_by,
        actor_principal_id,authority_source,run_ordinal,seed_input_id,activation_input_id,
        causal_chain_id,access_mode,status,failure,completed_at
      )
      values(
        ${`run_${item.id}`},${item.id},${person.environmentId},'harness_0223','{}',${person.userId},
        ${principal.id},'{}',0,${msgId},${msgId},
        'chain_0223','full-access',${item.runStatus},${item.failure ? JSON.stringify(item.failure) : null}::jsonb,${completedAt}
      )`.execute(database);
  }
  await sql`update client_sync_state set unread_task_count = 4`.execute(database);
  const beforeSync = await database
    .selectFrom("clientSyncState")
    .select(["epoch", "unreadTaskCount"])
    .executeTakeFirstOrThrow();

  await migrateToLatest(database);

  // Even without a catalog, the Run is proof this Home already used AI.
  expect(
    (
      await database
        .selectFrom("personalSettings")
        .select("aiSetupDoneAt")
        .executeTakeFirstOrThrow()
    ).aiSetupDoneAt,
  ).not.toBeNull();
  const threads = await database
    .selectFrom("threads")
    .select(["id", "latestRunCompletedAt", "latestDirectMessageAt"])
    .where("id", "in", cases.map((item) => item.id) as never)
    .orderBy("id")
    .execute();
  expect(threads).toEqual([
    {
      id: "thr_0223_genuine_failure",
      latestRunCompletedAt: completedAt,
      latestDirectMessageAt: null,
    },
    {
      id: "thr_0223_interrupted",
      latestRunCompletedAt: null,
      latestDirectMessageAt: null,
    },
    {
      id: "thr_0223_interrupted_with_dm",
      latestRunCompletedAt: null,
      latestDirectMessageAt: directMessageAt,
    },
    {
      id: "thr_0223_unproven",
      latestRunCompletedAt: null,
      latestDirectMessageAt: null,
    },
  ]);

  const afterSync = await database
    .selectFrom("clientSyncState")
    .select(["epoch", "unreadTaskCount"])
    .executeTakeFirstOrThrow();
  expect(afterSync.unreadTaskCount).toBe(2);
  expect(afterSync.epoch).not.toBe(beforeSync.epoch);
});

it("tells apps of the main computer in the shell's feed, and has each read its shell once more (0233)", async () => {
  await startBefore(mainComputerStatusFeedMigrationName);
  await seedPersonalFixture(database, "/tmp/opensteer-main-computer-status-feed");
  await sql`insert into main_computer(singleton_key) values ('primary')`.execute(database);
  const row = (entityKind: string, sequence: number) =>
    sql`insert into client_changes(deployment_id,sequence,ordinal,scope_key,entity_kind,entity_id,operation,payload,created_at)
      select deployment_id,${sequence},0,'shell',${entityKind},'primary','upsert','{}',now() from client_sync_state`.execute(
      database,
    );
  const kept = () =>
    database.selectFrom("clientChanges").select(["sequence", "entityKind"]).orderBy("sequence");
  await row("attention", 1);
  await expect(row("main-computer", 2)).rejects.toThrow(/check constraint/u);
  const epoch = () =>
    database.selectFrom("clientSyncState").select("epoch").executeTakeFirstOrThrow();
  const rows = await kept().execute();
  const before = await epoch();

  await migrateToLatest(database);

  expect(await epoch()).not.toEqual(before);
  expect(await kept().execute()).toEqual(rows);
  await row("main-computer", 2);
  await expect(row("anything-else", 3)).rejects.toThrow(/check constraint/u);
  // A lease that ran out before the upgrade is no pause: the Host asks as it starts.
  expect(mainComputerStatus(await readMainComputer(database))?.state).toBe("ok");
});

it("counts the bytes of the change feed a Home already keeps (0268)", async () => {
  await startBefore(retainedChangeBytesMigrationName);
  await seedPersonalFixture(database, "/tmp/opensteer-retained-change-bytes");
  await sql`insert into client_changes(deployment_id,sequence,ordinal,scope_key,entity_kind,entity_id,operation,payload,created_at)
    select deployment_id,sequence + n,0,'thread:kept','item','item-' || n,'upsert',
      jsonb_build_object('text', repeat('é', n * 100000)),now()
    from client_sync_state cross join generate_series(1, 2) n`.execute(database);
  await sql`update client_sync_state set sequence = sequence + 2,
    retained_change_count = (select count(*) from client_changes)`.execute(database);
  const { epoch } = await database
    .selectFrom("clientSyncState")
    .select("epoch")
    .executeTakeFirstOrThrow();

  await migrateToLatest(database);

  expect((await expectExactRetainedTotals(database)).retainedChangeBytes).toBeGreaterThan(600_000);
  // Nothing an app holds changed: it resumes from where it was.
  expect(
    await database.selectFrom("clientSyncState").select("epoch").executeTakeFirstOrThrow(),
  ).toEqual({ epoch });
});

it("lets a task that an unproven start had locked take its next message (0235)", async () => {
  await useSnapshot(emptySnapshot);
  await initializePluginHistory(database, runStartProofMigrationName);
  const { runnerId, userId } = await seedPersonalFixture(
    database,
    "/tmp/opensteer-run-start-proof",
  );
  const store = new OpensteerStore(database);
  const task = await createPersonalRunFixturePort(store).createTask({
    ownerId: userId,
    suffix: "locked",
  });
  const start = async (text: string) => {
    const { command, run } = await store.enqueueThreadInput({
      content: [{ text, type: "text" }],
      idempotencyKey: text,
      policy: "queue",
      requestedBy: userId,
      source: { kind: "human" },
      threadId: task.threadId,
    });
    await store.claimCommand(command!.id, "test");
    await store.acquireExecutionBinding({
      bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
      continuationIdentity: testContinuationIdentity,
      harnessInstanceId: task.harnessInstance.id,
      leaseTokenHash: "lease",
      runnerBootId: "boot",
      runnerId,
      runId: run!.id,
      threadId: task.threadId,
    });
    return { commandId: command!.id, runId: run!.id };
  };
  const lost = await start("Never sent");
  await store.failCommand(lost.commandId, "The AI engine could not be started.");
  // What an earlier build recorded of it, and refused every later message for.
  await sql`update runs set execute_claim_state='claimed' where id=${lost.runId}`.execute(database);

  await migrateToLatest(database);

  const columns = await sql<{ name: string }>`
    select column_name as name from information_schema.columns
    where table_name='runs' and column_name in ('runner_safety_terminal','execute_claim_state')
  `.execute(database);
  expect(columns.rows).toEqual([]);
  const indexes = await sql<{ name: string }>`
    select indexname as name from pg_indexes where indexname in ('runs_session_uncertain',
      'runs_thread_uncertain', 'runs_thread_started', 'provider_sessions_prior_reference')
  `.execute(database);
  expect(indexes.rows).toEqual([]);
  await expect(start("Next")).resolves.toBeDefined();
});

it("leaves one count of what waits, and has each app read its shell once more (0252)", async () => {
  await startBefore(waitingCountContractMigrationName);
  await seedPersonalFixture(database, "/tmp/opensteer-waiting-count");
  await sql`update client_sync_state set pending_request_count = 2, needs_you_count = 5`.execute(
    database,
  );
  const state = () =>
    sql<Record<string, unknown>>`select * from client_sync_state`
      .execute(database)
      .then(({ rows }) => rows[0]!);
  const before = await state();

  await migrateToLatest(database);

  const after = await state();
  expect(after["epoch"]).not.toEqual(before["epoch"]);
  expect(after["pendingRequestCount"]).toBe(2);
  expect(after).not.toHaveProperty("needsYouCount");
});

it.each(["never", "ready", "previously ready", "history"])(
  "backfills AI setup from %s (0257)",
  async (evidence) => {
    await startBefore("0259_ai_setup");
    const person = await seedPersonalFixture(database, "/tmp/opensteer-ai-setup");
    if (evidence === "history")
      await sql`update personal_settings set execution_preferences=jsonb_set(execution_preferences,'{history}','[{}]')`.execute(
        database,
      );
    if (evidence.includes("ready")) {
      await sql`insert into harness_instances(id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id)
      values('harness_0257',${person.environmentId},'codex','Codex','{}',1,'isolated',true,true,'codex')`.execute(
        database,
      );
      await sql`insert into harness_catalogs(environment_id,harness_instance_id,catalog,captured_at,last_ready_at,retained)
      values(${person.environmentId},'harness_0257',${JSON.stringify({ status: evidence === "ready" ? "ready" : "failed" })},now(),${evidence === "ready" ? null : new Date()},false)`.execute(
        database,
      );
    }
    await migrateToLatest(database);
    const row = await database
      .selectFrom("personalSettings")
      .select("aiSetupDoneAt")
      .executeTakeFirstOrThrow();
    expect(row.aiSetupDoneAt !== null).toBe(evidence !== "never");
  },
);

it("keeps every causal chain, its Runs and what its budget cancelled, and drops the budgets (0260)", async () => {
  await startBefore(causalChainsWithoutBudgetsMigrationName);
  const home = await seedPrivatePublisher(database);
  // A chain with nothing left, and the message its budget cancelled.
  await sql`update causal_chains set used_delegations = max_delegations,
    used_autonomous_runs = max_autonomous_runs where id = ${home.causalChainId}`.execute(database);
  await sql`insert into thread_inputs(message_id,thread_id,actor_principal_id,authority_source,causal_chain_id,idempotency_key,policy,queue_rank,request_fingerprint,requested_by,state,cancel_reason)
    values(${home.messageId},${home.threadId},${home.principalId},'{}',${home.causalChainId},'over-budget','queue',1,'fixture',${home.userId},'cancelled','causal-run-budget-exhausted')`.execute(
    database,
  );
  const chains = async () =>
    (await sql<Record<string, unknown>>`select * from causal_chains`.execute(database)).rows;
  const [before, ...others] = await chains();
  expect(others).toEqual([]);
  const { maxDelegations, maxAutonomousRuns, usedDelegations, usedAutonomousRuns, ...kept } =
    before!;
  expect([maxDelegations, maxAutonomousRuns, usedDelegations, usedAutonomousRuns]).toEqual([
    10, 10, 10, 10,
  ]);
  expect(kept).toMatchObject({ id: home.causalChainId, rootMessageId: home.messageId });

  await migrateToLatest(database);

  expect(await chains()).toEqual([kept]);
  expect(
    await database.selectFrom("runs").select(["id", "causalChainId", "status"]).execute(),
  ).toEqual([{ id: home.runId, causalChainId: home.causalChainId, status: "running" }]);
  expect(
    await database.selectFrom("threadInputs").select(["state", "cancelReason"]).execute(),
  ).toEqual([{ state: "cancelled", cancelReason: "causal-run-budget-exhausted" }]);
  // The release before this one refuses the database before writing, as after any migration.
  await expect(
    migrateToLatest(database, migrationsBefore(causalChainsWithoutBudgetsMigrationName)),
  ).rejects.toMatchObject({ name: "NewerDatabaseError" });
});
