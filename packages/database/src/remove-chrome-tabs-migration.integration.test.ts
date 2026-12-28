import { randomUUID } from "node:crypto";
import { createId, type RequestId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { withAgentAccessNotices } from "./migration-replay.test-support.js";
import { createDatabase } from "./connection.js";
import { migrateToLatest, migrationProvider } from "./migrations.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { emptyPublicSchema } from "./released-home.test-support.js";
import { removeChromeTabsMigrationName } from "./remove-chrome-tabs-migration.js";
import type { DatabaseSchema } from "./schema.js";
import { templateDatabasePool } from "./test-database-admin.test-support.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

// A Home before 0153_remove_chrome_tabs_contract with Chrome tabs in its connected agents' asks,
// seeded once; each upgrade runs on its own copy.
let beforeChromeTabs: TestDatabase;
const clones: TestDatabase[] = [];
const databases: Kysely<DatabaseSchema>[] = [];
let seeded: Awaited<ReturnType<typeof seed>>;

/** This tree's migrations, those named `keep` only. */
const migrations = (keep: (name: string) => boolean) => ({
  async getMigrations() {
    return Object.fromEntries(
      Object.entries(await migrationProvider().getMigrations()).filter(([name]) => keep(name)),
    );
  },
});

beforeAll(async () => {
  beforeChromeTabs = await cloneTestDatabase("host");
  const template = templateDatabasePool(beforeChromeTabs.url);
  const db = createDatabase({ connectionString: beforeChromeTabs.url }, template.pool);
  try {
    await sql.raw(emptyPublicSchema()).execute(db);
    await migrateToLatest(
      db,
      migrations((name) => name < removeChromeTabsMigrationName),
    );
    seeded = await seed(db);
  } finally {
    await template.close(() => db.destroy());
  }
});

afterAll(async () => {
  await beforeChromeTabs?.drop();
});

afterEach(async () => {
  for (const database of databases.splice(0)) await database.destroy();
  for (const clone of clones.splice(0)) await clone.drop();
});

async function copy() {
  const clone = await cloneTestDatabase("host", { fromSnapshotOf: beforeChromeTabs });
  clones.push(clone);
  const database = createDatabase({ connectionString: clone.url });
  databases.push(database);
  return database;
}

/**
 * A connected agent's two sessions, the live one and one that went quiet, each with an ask to run
 * a script in Chrome, and the person's own ask to share Chrome tabs, all pending. The person's
 * answer to the live session is on its way, and its task holds a task of its own, so the task
 * stays when the session ends.
 */
async function seed(database: Kysely<DatabaseSchema>) {
  const owner = await seedPersonalFixture(database, "/fixture/chrome-tabs");
  const { userId, environmentId } = owner;
  const { connection } = await withAgentAccessNotices(database, () =>
    new AgentConnectionStore(database).createToken({
      connectionId: `mcn_${randomUUID()}`,
      tokenHash: randomUUID(),
      userId,
      label: "Laptop agent",
      grant: { scope: "everything" },
      accessMode: "full-access",
    }),
  );
  const connectionId = connection.id;
  const external = createId("harnessInstance");
  const native = createId("harnessInstance");
  await sql`insert into harness_instances (id,environment_id,driver_kind,name,config,runtime_revision,state_kind,enabled,is_default,source_id,removed_at)
    values (${external},${environmentId},'external-agent','Connected agent','{}',1,'isolated',false,false,'external-agent',now()),
      (${native},${environmentId},'codex','Codex','{}',1,'ready',true,true,'native',null)`.execute(
    database,
  );
  const task = async (input: { readonly agent?: boolean; readonly parent?: string }) => {
    const id = createId("thread");
    const session = input.agent && !input.parent;
    await sql`insert into threads (id,lineage_root_thread_id,parent_thread_id,purpose,title,icon_source,color,
      environment_id,harness_instance_id,model_selection,created_by,created_by_principal_id,origin_connection_id,
      worker)
      select ${id},${input.parent ?? id},${input.parent ?? null},'task','Flights','default','blue',${environmentId},
        ${session ? external : native},'{"providerId":"external","modelId":"external","options":{}}'::jsonb,
        ${userId},id,${input.agent ? connectionId : null},${session ? "external" : "native"}
      from principals where user_id=${userId}`.execute(database);
    return id;
  };
  const chrome = { kind: "chrome-tabs", sourceId: createId("browserSource") };
  const target = { grant: chrome, name: "Browser on Work Mac", device: null };
  const presentation = {
    kind: "form",
    title: "Run a script in Chrome?",
    detail: "",
    fields: [
      {
        id: "decision",
        prompt: "Allow this once?",
        choices: [{ label: "Allow once", value: "allow" }],
        custom: false,
        multiSelect: false,
        secret: false,
      },
    ],
  };
  const pending = async (input: {
    readonly threadId: string;
    readonly sessionId?: string;
    readonly homeKey?: string;
    readonly agentOperation?: object;
    readonly command?: object;
  }) => {
    const id = createId("request");
    await sql`insert into requests (id,kind,status,mode,originating_thread_id,originating_agent_session_id,
        originating_home_key,call_id,requested_by,required_actor,presentation,payload,agent_operation,command)
      values (${id},'person.question','pending','durable',${input.threadId},${input.sessionId ?? null},
        ${input.homeKey ?? null},${randomUUID()},${userId},'owner',${JSON.stringify(presentation)}::jsonb,
        '{"kind":"person.question"}',${input.agentOperation ? JSON.stringify(input.agentOperation) : null}::jsonb,
        ${input.command ? JSON.stringify(input.command) : null}::jsonb)`.execute(database);
    // As the Request store lists a pending Request (`refreshRequestAttention`).
    await sql`insert into personal_attention (id,kind,request_id,thread_id,sort_at)
      values (${`request:${id}`},'request',${id},${input.threadId},now())`.execute(database);
    return id as RequestId;
  };
  const sessionAsk = async (threadId: string, ended: boolean) => {
    const sessionId = `ags_${randomUUID()}`;
    await sql`insert into agent_sessions (id,connection_id,user_id,thread_id,status,ended_at,end_reason)
      values (${sessionId},${connectionId},${userId},${threadId},${ended ? "ended" : "active"},
        ${ended ? new Date() : null},${ended ? "idle" : null})`.execute(database);
    const operationId = createId("agentOperation");
    const id = await pending({
      threadId,
      sessionId,
      agentOperation: {
        operationId,
        connectionId,
        summary: "Run a script in Chrome",
        calls: "print(1)",
        agentReason: null,
        target,
        decisionFieldId: "decision",
      },
    });
    await sql`insert into agent_operations (id,session_id,connection_id,user_id,operation_key,tool,
        argument_digest,target,grant_revision,mode,effect,state,calls,request_id)
      values (${operationId},${sessionId},${connectionId},${userId},${randomUUID()},'browser_use',
        ${randomUUID()},${JSON.stringify(target)}::jsonb,1,'full-access','write','pending','print(1)',
        ${id})`.execute(database);
    return id;
  };

  const keptTask = await task({ agent: true });
  const below = await task({ agent: true, parent: keptTask });
  const kept = await sessionAsk(keptTask, false);
  const answer = createId("command");
  await sql`insert into commands (id,requested_by,actor_principal_id,authority_source,idempotency_key,
      type,payload,status,thread_id,environment_id)
    select ${answer},${userId},id,${JSON.stringify({ kind: "user-session", userId })}::jsonb,${answer},
      'request.respond','{}'::jsonb,'dispatched',${keptTask},${environmentId}
    from principals where user_id=${userId}`.execute(database);
  await sql`update requests set response_command_id = ${answer} where id = ${kept}`.execute(
    database,
  );
  const goneTask = await task({ agent: true });
  const gone = await sessionAsk(goneTask, true);
  // The person's own proposal, outside any connected agent's lineage.
  const ownTask = await task({});
  const grant = { scope: "selected", tasks: false, resources: [chrome] };
  const own = await pending({
    threadId: ownTask,
    homeKey: "own-proposal",
    command: {
      type: "connection.update",
      family: "connections",
      face: "widen-other",
      summary: "Update access",
      gives: null,
      command: { type: "connection.update", connectionId, expectedRevision: 1, grant },
      secretPaths: [],
      governs: { kind: "connection", id: connectionId },
      askKey: "a".repeat(64),
      argumentsDigest: "b".repeat(64),
      proposer: { kind: "connection", key: connectionId, name: "Laptop agent", taskTitle: null },
      agentReason: null,
      editor: null,
    },
  });
  await sql`update threads t set pending_request_count = (select count(*) from requests r
    where r.originating_thread_id = t.id and r.status = 'pending')`.execute(database);
  await sql`update client_sync_state set pending_request_count = 3, needs_you_count = 3`.execute(
    database,
  );
  return { kept, gone, own, answer, keptTask, goneTask, ownTask, below };
}

/** What an upgrade leaves of the asks: everything but the stamps of when it was written. */
async function outcome(database: Kysely<DatabaseSchema>) {
  const { kept, gone, own, answer, keptTask, goneTask, ownTask } = seeded;
  const asks = [kept, gone, own];
  return {
    requests: await database
      .selectFrom("requests")
      .select([
        "id",
        "status",
        "cancellationReason",
        "resolvedBy",
        "responseCommandId",
        "originatingThreadId",
        "agentOperation",
      ])
      .select(sql<boolean>`resolved_at is not null`.as("resolved"))
      .where("id", "in", asks)
      .orderBy("id")
      .execute(),
    answer: await database
      .selectFrom("commands")
      .select(["status", "lastError"])
      .where("id", "=", answer)
      .execute(),
    continuations: await database
      .selectFrom("requestContinuations")
      .select(["requestId", "status"])
      .where("requestId", "in", asks)
      .orderBy("requestId")
      .execute(),
    attention: await database
      .selectFrom("personalAttention")
      .select(["id", "kind", "requestId", "threadId"])
      .orderBy("id")
      .execute(),
    counts: await database.selectFrom("clientSyncState").select(["pendingRequestCount"]).execute(),
    tasks: await database
      .selectFrom("threads")
      .select(["id", "pendingRequestCount"])
      .select(sql<boolean>`removed_at is not null`.as("removed"))
      .where("id", "in", [keptTask, goneTask, ownTask])
      .orderBy("id")
      .execute(),
    receipts: await database
      .selectFrom("transcriptItems")
      .select(["id", "threadId", "requestId"])
      .where("requestId", "in", asks)
      .orderBy("id")
      .execute(),
  };
}

it("ends a connected agent's Chrome ask as the release of 0153 did, once 0200 has run", async () => {
  const { kept, gone, own, ownTask, below } = seeded;

  // As released, 0153 cancelled a session's ask through the Request store, which also projected
  // it (`refreshRequestState` and `refreshRequestAttention` at 0153): a receipt in the session's
  // task, no longer waiting, and counted out of its task and the Home. Applied by hand after this
  // tree's 0153, which projects it nowhere: the store as it is now cannot read a session's ask,
  // nor publish a connected agent's task on a schema as old as 0153's.
  const released = await copy();
  await migrateToLatest(
    released,
    migrations((name) => name <= removeChromeTabsMigrationName),
  );
  for (const id of [kept, gone].sort()) {
    await sql`with placed as (
        update threads t set next_transcript_position = next_transcript_position + 1
        from requests r where r.id = ${id} and t.id = r.originating_thread_id
        returning t.id, t.next_transcript_position)
      insert into transcript_items (id,thread_id,request_id,kind,position,visible,is_turn_start,view,created_at)
      select ${`request:${id}`},placed.id,${id},'request',placed.next_transcript_position,true,false,'{}',
        r.resolved_at
      from placed, requests r where r.id = ${id}`.execute(released);
    await sql`delete from personal_attention where id = ${`request:${id}`}`.execute(released);
    await sql`update client_sync_state set pending_request_count = pending_request_count - 1,
      needs_you_count = needs_you_count - 1`.execute(released);
    await sql`update threads t set pending_request_count = (select count(*) from requests r
        where r.originating_thread_id = t.id and r.status = 'pending')
      where t.id = (select originating_thread_id from requests where id = ${id})`.execute(released);
  }
  await migrateToLatest(released);

  const current = await copy();
  await migrateToLatest(current);

  const upgraded = await outcome(current);
  expect(upgraded).toEqual(await outcome(released));
  // Each ask ended for its deleted resource. The answer on its way failed with it, and only the
  // person's own ask told its asker. A session's ask is on its connection, in no task.
  expect(upgraded.requests).toEqual(
    expect.arrayContaining([
      {
        id: kept,
        status: "cancelled",
        cancellationReason: "resource-deleted",
        resolvedBy: null,
        responseCommandId: null,
        originatingThreadId: null,
        agentOperation: null,
        resolved: true,
      },
      expect.objectContaining({ id: gone, status: "cancelled", originatingThreadId: null }),
      expect.objectContaining({
        id: own,
        status: "cancelled",
        cancellationReason: "resource-deleted",
        originatingThreadId: ownTask,
      }),
    ]),
  );
  // The answer on its way went with the session task that held it: the task the agent started
  // below that one moved out to stand on its own, so nothing kept the session task.
  expect(upgraded.answer).toEqual([]);
  expect(upgraded.continuations).toEqual([{ requestId: own, status: "waiting" }]);
  expect(upgraded.attention).toEqual([]);
  expect(upgraded.counts).toEqual([{ pendingRequestCount: 0 }]);
  // Both session tasks go; the person's own task stays, and the agent's task below one is listed.
  expect(upgraded.tasks).toEqual([{ id: ownTask, pendingRequestCount: 0, removed: false }]);
  expect(
    await current
      .selectFrom("threads")
      .select(["parentThreadId", "lineageRootThreadId"])
      .where("id", "=", below)
      .execute(),
  ).toEqual([{ parentThreadId: null, lineageRootThreadId: below }]);
  expect(upgraded.receipts).toEqual([{ id: `request:${own}`, threadId: ownTask, requestId: own }]);
});
