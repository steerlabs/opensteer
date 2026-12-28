import { ofNoCompany } from "./company.test-support.js";
import { randomUUID } from "node:crypto";
import { AgentConnectionIdSchema, createId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { withAgentAccessNotices } from "./migration-replay.test-support.js";
import { listAgentOperations } from "./agent-work-store.js";
import { createDatabase } from "./connection.js";
import { ensureMainComputerRow, recordLeaseRenewed } from "./main-computer-store.js";
import { agentEntityMigrationName, migrateToLatest, migrationProvider } from "./migrations.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { TriggerStore } from "./trigger-store.js";
import { emptyPublicSchema } from "./released-home.test-support.js";
import type { DatabaseSchema } from "./schema.js";
import { templateDatabasePool } from "./test-database-admin.test-support.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

// A Home as the release before 0201_agent_entity_contract left it, migrated once per file; each
// test seeds its own copy in the old shape and runs the update.
let beforeAgentEntity: TestDatabase;
let clone: TestDatabase | undefined;
let database: Kysely<DatabaseSchema>;

beforeAll(async () => {
  beforeAgentEntity = await cloneTestDatabase("host");
  const template = templateDatabasePool(beforeAgentEntity.url);
  const db = ofNoCompany(
    createDatabase({ connectionString: beforeAgentEntity.url }, template.pool),
  );
  try {
    await sql.raw(emptyPublicSchema()).execute(db);
    await migrateToLatest(db, {
      async getMigrations() {
        return Object.fromEntries(
          Object.entries(await migrationProvider().getMigrations()).filter(
            ([name]) => name < agentEntityMigrationName,
          ),
        );
      },
    });
  } finally {
    await template.close(() => db.destroy());
  }
});

afterAll(async () => {
  await beforeAgentEntity?.drop();
});

beforeEach(async () => {
  clone = await cloneTestDatabase("host", { fromSnapshotOf: beforeAgentEntity });
  database = ofNoCompany(createDatabase({ connectionString: clone.url }));
});

afterEach(async () => {
  const current = clone;
  clone = undefined;
  try {
    await database.destroy();
  } finally {
    await current?.drop();
  }
});

const minutes = (count: number) => new Date(Date.UTC(2026, 10, 2, 9, count));
const profileTarget = {
  grant: { kind: "browser-profile", profileId: createId("browserProfile") },
  name: "Work browser",
  device: null,
};
const question = {
  kind: "form",
  title: "Which flight?",
  detail: "",
  fields: [
    {
      id: "answer",
      prompt: "Which flight?",
      choices: [],
      custom: true,
      multiSelect: false,
      secret: false,
    },
  ],
};

/** A Home before 0200, with its connected agents' sessions each anchored to a task of its own. */
async function legacyHome() {
  const owner = await seedPersonalFixture(database, "/fixture/agent-entity");
  const { userId, environmentId } = owner;
  const store = new AgentConnectionStore(database);
  const connect = async (label: string) => {
    const { connection } = await withAgentAccessNotices(database, () =>
      store.createToken({
        connectionId: `mcn_${randomUUID()}`,
        tokenHash: randomUUID(),
        userId,
        label,
        grant: { scope: "everything" },
        accessMode: "full-access",
      }),
    );
    return AgentConnectionIdSchema.parse(connection.id);
  };
  // The Home's reserved engine for connected agents' tasks, and the one its own tasks run on.
  const reserved = createId("harnessInstance");
  const native = createId("harnessInstance");
  await sql`insert into harness_instances (id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id,removed_at)
    values (${reserved},${environmentId},'external-agent','Connected agent','{}',1,'isolated',false,false,'external-agent',now()),
      (${native},${environmentId},'codex','Codex','{}',1,'ready',true,true,'native',null)`.execute(
    database,
  );
  const task = async (input: {
    readonly title: string;
    readonly connectionId?: string;
    readonly parent?: string;
  }) => {
    const id = createId("thread");
    const external = input.connectionId !== undefined && input.parent === undefined;
    await sql`insert into threads (id,lineage_root_thread_id,parent_thread_id,purpose,title,icon_source,color,
      environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id,origin_connection_id,worker)
      select ${id},${input.parent ?? id},${input.parent ?? null},'task',${input.title},'default','blue',${environmentId},
        ${external ? reserved : native},'{"providerId":"external","modelId":"external","options":{}}'::jsonb,
        ${userId},id,${input.connectionId ?? null},${external ? "external" : "native"}
      from principals where user_id=${userId}`.execute(database);
    return id;
  };
  const session = async (
    connectionId: string,
    title: string,
    ended?: { readonly reason: "idle" | "stopped"; readonly notice?: boolean },
  ) => {
    const id = `ags_${randomUUID()}`;
    const threadId = await task({ title, connectionId });
    await sql`insert into agent_sessions (id,connection_id,user_id,thread_id,status,ended_at,end_reason,stop_notice_delivered_at)
      values (${id},${connectionId},${userId},${threadId},${ended ? "ended" : "active"},
        ${ended ? minutes(50) : null},${ended?.reason ?? null},${ended?.notice ? minutes(51) : null})`.execute(
      database,
    );
    return { id, threadId };
  };
  const operation = async (input: {
    readonly session: { readonly id: string };
    readonly connectionId: string;
    readonly at: number;
    readonly state: string;
    readonly tool?: string;
    readonly outcome?: string;
    readonly ending?: string;
    readonly requestId?: string;
  }) => {
    const id = createId("agentOperation");
    await sql`insert into agent_operations (id,session_id,connection_id,user_id,operation_key,tool,argument_digest,
      target,grant_revision,mode,effect,state,calls,outcome,completed_at,ending,request_id,created_at,updated_at)
      values (${id},${input.session.id},${input.connectionId},${userId},${`key-${input.at}`},
        ${input.tool ?? "browser_use"},${randomUUID()},${JSON.stringify(profileTarget)}::jsonb,1,'full-access',
        'write',${input.state},'print(1)',${input.outcome ?? null},${input.outcome ? minutes(input.at) : null},
        ${input.ending ?? null},${input.requestId ?? null},${minutes(input.at)},${minutes(input.at)})`.execute(
      database,
    );
    return id;
  };
  const request = async (input: {
    readonly threadId: string;
    readonly session?: { readonly id: string };
    readonly homeKey?: string;
    readonly callId?: string;
    readonly at: number;
    readonly kind?: string;
    readonly status?: "pending" | "fulfilled";
    readonly agentOperation?: object;
    readonly command?: object;
    /** The person's answer, still on its way. */
    readonly responseCommandId?: string;
  }) => {
    const id = createId("request");
    const answered = input.status === "fulfilled";
    const kind = input.kind ?? "person.question";
    await sql`insert into requests (id,kind,mode,status,originating_thread_id,originating_agent_session_id,
      originating_home_key,call_id,requested_by,required_actor,presentation,payload,response,resolved_at,
      resolved_by,agent_operation,command,response_command_id,created_at)
      values (${id},${kind},'durable',${input.status ?? "pending"},${input.threadId},
        ${input.session?.id ?? null},${input.homeKey ?? null},${input.callId ?? randomUUID()},${userId},'owner',
        ${JSON.stringify(question)}::jsonb,${JSON.stringify({ kind })}::jsonb,
        ${answered ? '{"answer":"The early one"}' : null}::jsonb,${answered ? minutes(input.at + 1) : null},
        ${answered ? userId : null},${input.agentOperation ? JSON.stringify(input.agentOperation) : null}::jsonb,
        ${input.command ? JSON.stringify(input.command) : null}::jsonb,${input.responseCommandId ?? null},
        ${minutes(input.at)})`.execute(database);
    if (!answered)
      await sql`insert into personal_attention (id,kind,request_id,thread_id,sort_at)
        values (${randomUUID()},'request',${id},${input.threadId},${minutes(input.at)})`.execute(
        database,
      );
    return id;
  };
  /** A command the person sent in a task: an answer on its way, unless another type is given. */
  const command = async (threadId: string, type = "request.respond") => {
    const id = createId("command");
    await sql`insert into commands (id,requested_by,actor_principal_id,authority_source,idempotency_key,
        type,payload,status,thread_id,environment_id)
      select ${id},${userId},id,${JSON.stringify({ kind: "user-session", userId })}::jsonb,${id},${type},
        '{}'::jsonb,'dispatched',${threadId},${environmentId}
      from principals where user_id=${userId}`.execute(database);
    return id;
  };
  return { owner, connect, task, session, operation, request, command };
}

it("moves every connected agent's session onto its connection and takes the session tasks away", async () => {
  const home = await legacyHome();
  const { userId, deploymentId, runnerId } = home.owner;
  const first = await home.connect("Laptop agent");
  const second = await home.connect("Phone agent");

  // The person's own work: a task, an engine sign-in it asked, and what it used.
  const own = await home.task({ title: "Plan the trip" });
  const signIn = await home.request({ threadId: own, homeKey: "engine-sign-in", at: 1 });

  // The first agent: a session that went quiet (with a task it started below it), and one live.
  const quiet = await home.session(first, "Laptop agent", { reason: "idle" });
  const live = await home.session(first, "Laptop agent");
  const below = await home.task({ title: "Book it", connectionId: first, parent: quiet.threadId });
  // The second: two the person stopped, one told so and one never told.
  const told = await home.session(second, "Phone agent", { reason: "stopped", notice: true });
  const untold = await home.session(second, "Phone agent", { reason: "stopped" });
  // A plugin schedule's approval that had to name a task: one made for it in the agent's lineage.
  const anchor = await home.task({ title: "Opensteer", connectionId: second });

  const completed = await home.operation({
    session: quiet,
    connectionId: first,
    at: 2,
    state: "completed",
    outcome: "completed",
  });
  const refused = await home.operation({
    session: quiet,
    connectionId: first,
    at: 3,
    state: "refused",
    outcome: "refused",
  });
  const doneEnded = await home.operation({
    session: quiet,
    connectionId: first,
    at: 4,
    state: "unknown",
    outcome: "unknown",
    ending: "task-done",
  });
  const admitted = await home.operation({
    session: live,
    connectionId: first,
    at: 5,
    state: "admitted",
  });
  const asking = await home.operation({
    session: live,
    connectionId: first,
    at: 6,
    state: "admitted",
  });
  const operationAsk = await home.request({
    threadId: live.threadId,
    session: live,
    at: 6,
    callId: `operation:${asking}`,
    agentOperation: { operationId: asking, connectionId: first },
  });
  await sql`update agent_operations set state = 'pending', request_id = ${operationAsk} where id = ${asking}`.execute(
    database,
  );
  const approved = await home.operation({
    session: live,
    connectionId: first,
    at: 7,
    state: "approved",
  });
  const asked = await home.request({ threadId: live.threadId, session: live, at: 8 });
  const askPerson = await home.operation({
    session: live,
    connectionId: first,
    at: 8,
    state: "pending",
    tool: "ask_person",
    requestId: asked,
  });
  const handedOff = await home.operation({
    session: live,
    connectionId: first,
    at: 9,
    state: "handed-off",
  });
  const failed = await home.operation({
    session: told,
    connectionId: second,
    at: 10,
    state: "failed",
    outcome: "failed",
  });
  const answeredAsk = await home.request({
    threadId: untold.threadId,
    session: untold,
    at: 11,
    status: "fulfilled",
  });
  const answeredAskPerson = await home.operation({
    session: untold,
    connectionId: second,
    at: 11,
    state: "approved",
    tool: "ask_person",
    requestId: answeredAsk,
  });
  const proposal = await home.request({
    threadId: told.threadId,
    session: told,
    at: 12,
    command: { type: "connection.update", connectionId: second },
  });
  // One call id the first agent used in both of its sessions, and the second in one of its own.
  const earlierCall = await home.request({
    threadId: quiet.threadId,
    session: quiet,
    callId: "call-1",
    at: 13,
    status: "fulfilled",
  });
  const laterCall = await home.request({
    threadId: live.threadId,
    session: live,
    callId: "call-1",
    at: 14,
    status: "fulfilled",
  });
  const otherCall = await home.request({
    threadId: told.threadId,
    session: told,
    callId: "call-1",
    at: 15,
    status: "fulfilled",
  });
  const schedule = await home.request({ threadId: anchor, homeKey: "plugin-schedule", at: 16 });
  // Asks only a session could still use: a sign-in its call needed, a plugin's approval and input.
  const signInAsk = await home.request({
    threadId: live.threadId,
    session: live,
    at: 17,
    kind: "browser.password-sign-in",
  });
  const pluginApproval = await home.request({
    threadId: live.threadId,
    session: live,
    at: 18,
    kind: "plugin.approval",
  });
  const pluginInput = await home.request({
    threadId: told.threadId,
    session: told,
    at: 19,
    kind: "plugin.input",
  });
  // The person's answers on their way: to a proposal in a task that goes, and one in a task that
  // stays.
  const goneAnswer = await home.command(told.threadId);
  await sql`update requests set response_command_id = ${goneAnswer} where id = ${proposal}`.execute(
    database,
  );
  // An automation's firing names a command a session task holds, so the task stays for it.
  const fired = await home.session(second, "Phone agent", { reason: "idle" });
  const keptAnswer = await home.command(fired.threadId);
  const quietProposal = await home.request({
    threadId: fired.threadId,
    session: fired,
    at: 20,
    command: { type: "connection.update", connectionId: second },
    responseCommandId: keptAnswer,
  });
  const firing = await home.command(fired.threadId, "trigger.execute");
  const trigger = createId("trigger");
  const revision = createId("triggerRevision");
  await database.transaction().execute(async (tx) => {
    await sql`insert into triggers (id,anchor_thread_id,created_by,idempotency_key,request_fingerprint,
        name,kind,status,current_revision_id)
      values (${trigger},${own},${userId},'fired','fp','Morning notes','schedule','active',${revision})`.execute(
      tx,
    );
    await sql`insert into trigger_revisions (id,trigger_id,ordinal,source,script,created_by)
      values (${revision},${trigger},1,
        '{"kind":"schedule","schedule":{"kind":"cron","expression":"0 9 * * *","timezone":"UTC"}}',
        '{"interpreter":null,"text":"echo"}',${userId})`.execute(tx);
  });
  await sql`insert into trigger_occurrences (id,trigger_id,revision_id,command_id,environment_id,
      source_key,event,status,stdout,stderr)
    values (${createId("triggerOccurrence")},${trigger},${revision},${firing},${home.owner.environmentId},
      'fire-1','{}','succeeded','','')`.execute(database);
  // What a transcript showed of an agent's ask in a task that stays, and of the person's own ask.
  await sql`insert into transcript_items (id,thread_id,kind,position,visible,is_turn_start,created_at,
      view,request_id)
    values (${`request:${earlierCall}`},${quiet.threadId},'request',1,true,false,${minutes(14)},'{}',
        ${earlierCall}),
      (${`request:${signIn}`},${own},'request',null,false,false,${minutes(1)},'{}',${signIn})`.execute(
    database,
  );
  // A teammate's ask shown in a session task, and one shown in the person's own.
  const team = `dep_${randomUUID()}`;
  await sql`insert into personal_team_links (id,team_deployment_id,team_host_instance_id,
      host_key_fingerprint,approved_origin,authority_envelope,state)
    values (${randomUUID()},${team},'host','fingerprint','https://team.example','{}','active')`.execute(
    database,
  );
  for (const [ask, threadId] of [
    ["team-ask-1", told.threadId],
    ["team-ask-2", own],
  ] as const) {
    await sql`insert into personal_team_requests (team_deployment_id,request_id,trigger_message_id,
        publication_state,source,kind,presentation,consent_expires_at)
      values (${team},${ask},1,'accepted','{}','ask','{}',now() + interval '1 day')`.execute(
      database,
    );
    await sql`insert into personal_attention (id,kind,team_deployment_id,team_request_id,thread_id,sort_at)
      values (${ask},'failed-ask',${team},${ask},${threadId},${minutes(21)})`.execute(database);
  }
  // Counts that drifted from what waits.
  await sql`update client_sync_state set pending_request_count = 9, needs_you_count = 9
    where deployment_id = ${deploymentId}`.execute(database);
  await sql`update threads set pending_request_count = 1 where id = ${own}`.execute(database);

  await sql`insert into agent_session_device_holds (id,session_id,device_name,home_process_id)
    values ('hold-1',${live.id},'Work Mac',${randomUUID()})`.execute(database);
  await sql`update agent_connections set last_action_uncertain = ${JSON.stringify({
    attemptId: "attempt-1",
    generation: 1,
    taskId: live.threadId,
    tool: "browser_use",
    ending: "task-done",
  })}::jsonb where id = ${first}`.execute(database);
  await sql`update agent_connections set last_action_uncertain = ${JSON.stringify({
    attemptId: "attempt-2",
    generation: 1,
    taskId: own,
    tool: "browser_use",
    ending: "stopped",
  })}::jsonb where id = ${second}`.execute(database);

  await sql`insert into plugin_executions (id,owner_user_id,thread_id,agent_session_id,caller,mode,state,request_id)
    values ('agent-waiting',${userId},${live.threadId},${live.id},'connection','ask','waiting',${pluginApproval}),
      ('agent-done',${userId},${told.threadId},${told.id},'connection','automatic','completed',null)`.execute(
    database,
  );
  await sql`insert into plugin_executions (id,owner_user_id,thread_id,caller,mode,state,owner_call_digest,owner_call_version)
    values ('person-call',${userId},${quiet.threadId},'personal','automatic','completed','digest',1)`.execute(
    database,
  );

  // One browser both sessions of the first agent used in the same tab, and the person's task.
  const browser = `bsn_${randomUUID()}`;
  const ownBrowser = `bsn_${randomUUID()}`;
  await sql`insert into browser_sessions (id,tab_group_id,origin,placement_key,runner_id,runtime_id,state,opener)
    values (${browser},${browser},'agent','agent-browser',${runnerId},'runtime-1','ready',
        ${JSON.stringify({ kind: "task", threadId: quiet.threadId })}::jsonb),
      (${ownBrowser},${ownBrowser},'agent','own-browser',${runnerId},'runtime-2','ready',
        ${JSON.stringify({ kind: "task", threadId: own })}::jsonb)`.execute(database);
  await sql`insert into browser_session_uses (id,session_id,thread_id,tab_id,page_title,first_used_at,last_used_at)
    values ('use-quiet',${browser},${quiet.threadId},'tab-1','Flights',${minutes(20)},${minutes(25)}),
      ('use-live',${browser},${live.threadId},'tab-1','Fares',${minutes(30)},${minutes(35)}),
      ('use-own',${ownBrowser},${own},'tab-2','Hotels',${minutes(21)},${minutes(22)})`.execute(
    database,
  );
  await sql`insert into browser_session_attachments (agent_binding_id,owner_id,session_id)
    values (${`session:${live.id}`},${userId},${browser}),
      (${`run:${createId("run")}`},${userId},${ownBrowser})`.execute(database);
  const agentTab = createId("tab");
  const ownTab = createId("tab");
  await sql`insert into personal_tabs (id,owner_id,kind,computer_id,title,url,opened_by)
    values (${agentTab},${userId},'page',${runnerId},'Agent tab','https://fares.example/',
        ${JSON.stringify({ taskId: live.threadId })}::jsonb),
      (${ownTab},${userId},'page',${runnerId},'Own tab','https://hotels.example/',
        ${JSON.stringify({ taskId: own })}::jsonb)`.execute(database);

  const nativeTasks = async () =>
    (
      await sql<
        Record<string, unknown>
      >`select id, title, status, removed_at, pending_request_count,
        parent_thread_id, lineage_root_thread_id, origin_connection_id, revision, updated_at
        from threads where id in (${own}, ${below}) order by id`.execute(database)
    ).rows;
  const nativeBefore = await nativeTasks();

  await migrateToLatest(database);

  // No task is a connected agent's any more: the one something names stays, removed.
  expect(
    (
      await sql<{ column_name: string }>`select column_name from information_schema.columns
        where table_name = 'threads' and column_name = 'worker'`.execute(database)
    ).rows,
  ).toEqual([]);
  expect(
    await database
      .selectFrom("threads")
      .select(["id", "removedAt", "status", "pendingRequestCount"])
      .where("id", "in", [
        quiet.threadId,
        live.threadId,
        told.threadId,
        untold.threadId,
        anchor,
        fired.threadId,
      ])
      .orderBy("id")
      .execute(),
  ).toEqual(
    // The quiet one went: the task below it moved out, and nothing else named it.
    [fired.threadId].map((id) => ({
      id,
      removedAt: expect.any(Date),
      status: "idle",
      pendingRequestCount: 0,
    })),
  );
  // The person's own task is untouched; the one the agent started below its session task stands
  // on its own, listed, as one it starts now does.
  expect(await nativeTasks()).toEqual(
    nativeBefore.map((row) =>
      row["id"] === below ? { ...row, parentThreadId: null, lineageRootThreadId: below } : row,
    ),
  );
  // The reserved engine stays while the kept task names it.
  expect(
    (
      await sql`select id from harness_instances where driver_kind = 'external-agent'`.execute(
        database,
      )
    ).rows,
  ).toHaveLength(1);
  for (const table of ["agent_sessions", "agent_session_device_holds"])
    expect(
      (await sql`select to_regclass(${table}::text) as present`.execute(database)).rows,
    ).toEqual([{ present: null }]);

  // Each agent worked: its work is closed, generation 0, and nothing stops it.
  expect(
    await database
      .selectFrom("agentWork")
      .select(["connectionId", "generation", "activeAt"])
      .orderBy("connectionId")
      .execute(),
  ).toEqual(
    [first, second].sort().map((connectionId) => ({ connectionId, generation: 0, activeAt: null })),
  );
  expect(
    await database
      .selectFrom("agentConnections")
      .select(["id", "stoppedAt", "lastActionUncertain"])
      .orderBy("label")
      .execute(),
  ).toEqual([
    {
      id: first,
      stoppedAt: null,
      lastActionUncertain: {
        attemptId: "attempt-1",
        generation: 1,
        tool: "browser_use",
        ending: "stopped",
      },
    },
    {
      id: second,
      stoppedAt: null,
      lastActionUncertain: {
        attemptId: "attempt-2",
        generation: 1,
        taskId: own,
        tool: "browser_use",
        ending: "stopped",
      },
    },
  ]);
  expect(
    await database
      .selectFrom("agentDeviceHolds")
      .select(["id", "connectionId", "generation", "deviceName"])
      .execute(),
  ).toEqual([{ id: "hold-1", connectionId: first, generation: 0, deviceName: "Work Mac" }]);

  // Every operation is still listed under its connection, newest first. What never left is
  // refused, a question to the person too: its work is closed, so no answer could reach the agent.
  const history = async (connectionId: typeof first) =>
    (await listAgentOperations(database, { userId, connectionId, limit: 50 })).operations.map(
      ({ id, state, outcome, ending }) => ({ id, state, outcome, ending }),
    );
  const refusedNow = { state: "refused", outcome: "refused", ending: null };
  expect(await history(first)).toEqual([
    { id: handedOff, state: "handed-off", outcome: null, ending: null },
    { id: askPerson, ...refusedNow },
    { id: approved, ...refusedNow },
    { id: asking, ...refusedNow },
    { id: admitted, ...refusedNow },
    { id: doneEnded, state: "unknown", outcome: "unknown", ending: "stopped" },
    { id: refused, ...refusedNow },
    { id: completed, state: "completed", outcome: "completed", ending: null },
  ]);
  expect(await history(second)).toEqual([
    { id: answeredAskPerson, ...refusedNow },
    { id: failed, state: "failed", outcome: "failed", ending: null },
  ]);
  expect(
    await database
      .selectFrom("agentOperations")
      .select("decision")
      .where("id", "=", admitted)
      .executeTakeFirstOrThrow(),
  ).toEqual({
    decision: {
      by: "refused",
      reason: "authority",
      message: "Opensteer was updated while this was waiting. Send it again.",
    },
  });
  expect(
    (await database.selectFrom("agentOperations").select("generation").distinct().execute()).map(
      ({ generation }) => generation,
    ),
  ).toEqual([0]);

  // Asks name the connection, never a task; an operation's ask closed with it.
  const requests = new Map(
    (
      await database
        .selectFrom("requests")
        .select([
          "id",
          "status",
          "cancellationReason",
          "originatingThreadId",
          "originatingConnectionId",
          "originatingHomeKey",
          "callId",
          "responseCommandId",
        ])
        .execute()
    ).map((row) => [row.id, row]),
  );
  const asks = (connectionId: string | null, status = "pending") => ({
    status,
    originatingThreadId: null,
    originatingConnectionId: connectionId,
  });
  expect(requests.get(operationAsk)).toMatchObject({
    ...asks(first, "cancelled"),
    cancellationReason: "authority-revoked",
  });
  expect(requests.get(asked)).toMatchObject({
    ...asks(first, "cancelled"),
    cancellationReason: "authority-revoked",
  });
  expect(requests.get(proposal)).toMatchObject(asks(second));
  expect(requests.get(answeredAsk)).toMatchObject(asks(second, "fulfilled"));
  // Nothing else a session asked can be answered now.
  for (const [ended, connectionId] of [
    [signInAsk, first],
    [pluginApproval, first],
    [pluginInput, second],
  ] as const)
    expect(requests.get(ended)).toMatchObject({
      ...asks(connectionId, "cancelled"),
      cancellationReason: "authority-revoked",
    });
  // An answer on its way ended with its session: the proposal waits for another, and the command
  // fails where its task stays.
  expect(requests.get(proposal)).toMatchObject({ responseCommandId: null });
  expect(requests.get(quietProposal)).toMatchObject({ ...asks(second), responseCommandId: null });
  expect(
    await database
      .selectFrom("commands")
      .select(["id", "status", "lastError"])
      .where("id", "in", [goneAnswer, keptAnswer, firing] as never)
      .orderBy("id")
      .execute(),
  ).toEqual(
    [
      {
        id: keptAnswer,
        status: "failed",
        lastError: { message: "Opensteer was updated before this response completed" },
      },
      { id: firing, status: "dispatched", lastError: null },
    ].sort((left, right) => (left.id < right.id ? -1 : 1)),
  );
  expect(requests.get(schedule)).toMatchObject({
    ...asks(null),
    originatingHomeKey: "plugin-schedule",
  });
  expect(requests.get(signIn)).toMatchObject({
    status: "pending",
    originatingThreadId: own,
    originatingConnectionId: null,
  });
  // A call id is the connection's own now: the earlier ask that shared one names its session.
  expect([earlierCall, laterCall, otherCall].map((id) => requests.get(id)?.callId)).toEqual([
    `agent-session:${quiet.id}:call-1`,
    "call-1",
    "call-1",
  ]);

  // The Home counts what is still pending, at each ask's own place.
  expect(
    await database
      .selectFrom("personalAttention")
      .innerJoin("requests", "requests.id", "personalAttention.requestId")
      .select(["personalAttention.requestId", "personalAttention.threadId", "requests.status"])
      .orderBy("personalAttention.requestId")
      .execute(),
  ).toEqual(
    [
      { requestId: signIn, threadId: own, status: "pending" },
      { requestId: proposal, threadId: null, status: "pending" },
      { requestId: schedule, threadId: null, status: "pending" },
      { requestId: quietProposal, threadId: null, status: "pending" },
    ].sort((left, right) => left.requestId.localeCompare(right.requestId)),
  );
  // A teammate's ask shown in a task that went is shown nowhere.
  expect(
    await database
      .selectFrom("personalAttention")
      .select(["id", "threadId"])
      .where("kind", "!=", "request")
      .execute(),
  ).toEqual([{ id: "team-ask-2", threadId: own }]);
  // An ask with no task is in no transcript.
  expect(
    await database
      .selectFrom("transcriptItems")
      .select("id")
      .where("kind", "=", "request")
      .execute(),
  ).toEqual([{ id: `request:${signIn}` }]);
  expect(
    await database
      .selectFrom("clientSyncState")
      .select(["pendingRequestCount"])
      .executeTakeFirstOrThrow(),
  ).toEqual({ pendingRequestCount: 4 });
  expect(
    await database
      .selectFrom("threads")
      .select("pendingRequestCount")
      .where("id", "=", own)
      .executeTakeFirstOrThrow(),
  ).toEqual({ pendingRequestCount: 1 });

  // Plugin runs are the connection's; a person's call that ran in a session task had no task.
  expect(
    await database
      .selectFrom("pluginExecutions")
      .select(["id", "threadId", "originatingConnectionId", "state"])
      .orderBy("id")
      .execute(),
  ).toEqual([
    { id: "agent-done", threadId: null, originatingConnectionId: second, state: "completed" },
    // Interrupted by the Home's plugin recovery at its next start, as after any restart.
    { id: "agent-waiting", threadId: null, originatingConnectionId: first, state: "waiting" },
    { id: "person-call", threadId: null, originatingConnectionId: null, state: "completed" },
  ]);

  // Two sessions in one tab are one use, from the first to the latest.
  expect(
    await database
      .selectFrom("browserSessionUses")
      .select(["id", "sessionId", "threadId", "connectionId", "tabId", "firstUsedAt", "lastUsedAt"])
      .orderBy("id")
      .execute(),
  ).toEqual([
    {
      id: "use-live",
      sessionId: browser,
      threadId: null,
      connectionId: first,
      tabId: "tab-1",
      firstUsedAt: minutes(20),
      lastUsedAt: minutes(35),
    },
    {
      id: "use-own",
      sessionId: ownBrowser,
      threadId: own,
      connectionId: null,
      tabId: "tab-2",
      firstUsedAt: minutes(21),
      lastUsedAt: minutes(22),
    },
  ]);
  expect(
    await database
      .selectFrom("browserSessions")
      .select(["id", "opener"])
      .where("id", "in", [browser, ownBrowser] as never)
      .orderBy("placementKey")
      .execute(),
  ).toEqual([
    { id: browser, opener: { kind: "agent", connectionId: first } },
    { id: ownBrowser, opener: { kind: "task", threadId: own } },
  ]);
  expect(
    await database.selectFrom("personalTabs").select(["id", "openedBy"]).orderBy("title").execute(),
  ).toEqual([
    { id: agentTab, openedBy: { connectionId: first } },
    { id: ownTab, openedBy: { taskId: own } },
  ]);
  // A session's attachment ended with it; a Run's stays.
  expect(
    (await database.selectFrom("browserSessionAttachments").select("agentBindingId").execute()).map(
      ({ agentBindingId }) => agentBindingId.split(":")[0],
    ),
  ).toEqual(["run"]);
});

it("pauses an automation anchored on a session task that stays, saying why, and leaves the rest", async () => {
  const home = await legacyHome();
  const { userId } = home.owner;
  const connectionId = await home.connect("Laptop agent");
  const session = await home.session(connectionId, "Laptop agent", { reason: "idle" });
  // A task the agent started that the person removed.
  const removed = await home.task({ title: "Old trip" });
  await sql`update threads set origin_connection_id = ${connectionId}, removed_at = ${minutes(30)}
    where id = ${removed}`.execute(database);
  // The agent's schedule on each, due a minute ago.
  const due = new Date(Date.now() - 60_000);
  const schedule = async (anchor: string) => {
    const id = createId("trigger");
    const revision = createId("triggerRevision");
    await database.transaction().execute(async (tx) => {
      await sql`insert into triggers (id,anchor_thread_id,created_by,origin_connection_id,
          idempotency_key,request_fingerprint,name,kind,status,current_revision_id,next_fire_at)
        values (${id},${anchor},${userId},${connectionId},${id},'fp','Check fares','schedule',
          'active',${revision},${due})`.execute(tx);
      await sql`insert into trigger_revisions (id,trigger_id,ordinal,source,script,created_by)
        values (${revision},${id},1,
          '{"kind":"schedule","schedule":{"kind":"cron","expression":"0 9 * * *","timezone":"UTC"}}',
          '{"interpreter":null,"text":"echo"}',${userId})`.execute(tx);
    });
    return id;
  };
  const onSession = await schedule(session.threadId);
  const onRemoved = await schedule(removed);

  await migrateToLatest(database);

  expect(
    await database
      .selectFrom("threads")
      .select(["id", "removedAt"])
      .where("id", "=", session.threadId)
      .executeTakeFirstOrThrow(),
  ).toEqual({ id: session.threadId, removedAt: expect.any(Date) });
  const standing = (id: string) =>
    database
      .selectFrom("triggers")
      .select(["status", "pausedBy", "pauseReason", "pausedAt", "nextFireAt"])
      .where("id", "=", id as never)
      .executeTakeFirstOrThrow();
  // The one in the session task has no task to run in: Opensteer paused it, and says why.
  expect(await standing(onSession)).toEqual({
    status: "paused",
    pausedBy: "system",
    pauseReason:
      "Paused when Opensteer changed how connected agents work: the task it ran in is gone. Set it up again in a task.",
    pausedAt: expect.any(Date),
    nextFireAt: null,
  });
  expect(await standing(onRemoved)).toEqual({
    status: "active",
    pausedBy: null,
    pauseReason: null,
    pausedAt: null,
    nextFireAt: due,
  });
  // The Home holds its lease, so its schedules are due: only the one still active fires.
  await ensureMainComputerRow(database);
  await recordLeaseRenewed(database, {
    leaseUntil: new Date(Date.now() + 60_000),
    renewedAt: new Date(),
  });
  const claimed = await new TriggerStore(database).claimDueSchedules(new Date());
  expect(claimed.failures).toEqual([]);
  expect(claimed.occurrences.map(({ triggerId }) => triggerId)).toEqual([onRemoved]);
});

it("takes away a session task nothing else names, and the reserved engine with the last one", async () => {
  const home = await legacyHome();
  const connectionId = await home.connect("Laptop agent");
  const own = await home.task({ title: "Plan the trip" });
  const ended = await home.session(connectionId, "Laptop agent", { reason: "idle" });
  await home.operation({
    session: ended,
    connectionId,
    at: 1,
    state: "completed",
    outcome: "completed",
  });

  await migrateToLatest(database);

  expect(await database.selectFrom("threads").select("id").execute()).toEqual([{ id: own }]);
  expect(
    await database
      .selectFrom("harnessInstances")
      .select("driverKind")
      .orderBy("driverKind")
      .execute(),
  ).toEqual([{ driverKind: "codex" }]);
  expect(
    (await listAgentOperations(database, { userId: home.owner.userId, connectionId, limit: 5 }))
      .operations,
  ).toHaveLength(1);
});

it("migrates 50,000 operations within 30 seconds", async () => {
  const home = await legacyHome();
  const connectionId = await home.connect("Busy agent");
  const sessions = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      home.session(connectionId, "Busy agent", index ? { reason: "idle" } : undefined),
    ),
  );
  await sql`insert into agent_operations (id,session_id,connection_id,user_id,operation_key,tool,argument_digest,
      target,grant_revision,mode,effect,state,calls,outcome,completed_at,ending,created_at,updated_at)
    select 'aop_' || gen_random_uuid(), (${sessions.map(({ id }) => id)}::text[])[1 + n % 10],
      ${connectionId}, ${home.owner.userId}, 'key-' || n, 'browser_use', md5(n::text),
      ${JSON.stringify(profileTarget)}::jsonb, 1, 'full-access', 'write',
      (array['completed','admitted','failed','unknown'])[1 + n % 4],
      'print(1)',
      (array['completed',null,'failed','unknown'])[1 + n % 4],
      case when n % 4 = 1 then null else now() end,
      case when n % 4 = 3 then 'task-done' end,
      now() - n * interval '1 second', now()
    from generate_series(1, 50000) n`.execute(database);

  const started = performance.now();
  await migrateToLatest(database);
  expect(performance.now() - started).toBeLessThan(30_000);

  expect(
    await database
      .selectFrom("agentOperations")
      .select(({ fn }) => ["state", fn.countAll<string>().as("count")])
      .groupBy("state")
      .orderBy("state")
      .execute(),
  ).toEqual([
    { state: "completed", count: "12500" },
    { state: "failed", count: "12500" },
    { state: "refused", count: "12500" },
    { state: "unknown", count: "12500" },
  ]);
  expect(
    await database
      .selectFrom("agentOperations")
      .select("id")
      .where("ending", "=", "task-done" as never)
      .execute(),
  ).toEqual([]);
});
