import { BrowserHistoryStore } from "./browser-history-store.js";
import { readAgentRequest } from "./request-agent-response.js";
import { createId, AllowedModelsSchema, HarnessIdSchema, ModelIdSchema } from "@opensteer/core";
import { HarnessInstanceCatalogSchema } from "@opensteer/protocol";
import { CompiledQuery, sql, type Transaction } from "kysely";
import { expect } from "vitest";
import type { DatabaseSchema } from "./schema.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";
import {
  agentThreadPageForOwner,
  getAssignmentForOwner,
  listThreadAssignmentsForOwner,
  ownerThreadPageForOwner,
  readThreadForOwner,
  getThreadInputQueue,
  findThreadCreationByIdempotency,
} from "./thread-store.js";
import { readAgentThreadActivity, readAgentThreadRecent } from "./agent-thread-history.js";
import { readThreadWaitSnapshot } from "./thread-wait.js";
import { RequestStore } from "./request-store.js";
import { assertActiveExecutionBinding, assertActiveGrant } from "./execution-store.js";
import { NotificationStore } from "./notification-store.js";
import { readHarnessCatalogModelPage } from "./harness-store.js";
import { testReadyHarnessCatalog } from "./store.integration.test-support.js";

type Fixture = Awaited<ReturnType<StoreFixture["startRunFixture"]>>;
const readers: Record<string, (tx: Transaction<DatabaseSchema>, f: Fixture) => Promise<unknown>> = {
  "agent request": async (tx, f) => {
    await expect(
      readAgentRequest(
        tx,
        {
          kind: "run",
          userId: f.userId,
          accessMode: "full-access",
          scope: { ...f, requestedBy: f.userId, runId: f.run.id, threadId: f.thread.id },
        },
        createId("request"),
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  },
  "durable Passwords authority": (tx, f) =>
    new RequestStore(tx).hasDurablePasswordSignInRequestAuthority({
      ownerId: f.userId,
      requestId: createId("request"),
    }),
  "live Passwords authority": async (tx, f) => {
    expect(
      await new RequestStore(tx).hasActiveRunPasswordSignInAuthority({
        requestedBy: f.userId,
        originatingRunId: f.run.id,
        originatingThreadId: f.thread.id,
      }),
    ).toBe(true);
  },
  "owner task page": (tx, f) => ownerThreadPageForOwner(tx, { ownerId: f.userId }),
  "agent task page": (tx, f) =>
    agentThreadPageForOwner(tx, {
      ownerId: f.userId,
      scope: { kind: "personal" },
      scopeId: f.userId,
    }),
  "assignment lookup": (tx, f) =>
    getAssignmentForOwner(tx, {
      ownerId: f.userId,
      assignmentId: createId("delegation"),
    }),
  "assignment page": (tx, f) =>
    listThreadAssignmentsForOwner(tx, { ownerId: f.userId, threadId: f.thread.id }),
  "task messages": (tx, f) => readThreadForOwner(tx, f.thread.id, f.userId),
  "agent recent runs": (tx, f) =>
    readAgentThreadRecent(tx, { ownerId: f.userId, threadId: f.thread.id, runLimit: 5 }),
  "agent activity": (tx, f) =>
    readAgentThreadActivity(tx, { ownerId: f.userId, threadId: f.thread.id, limit: 5 }),
  "wait snapshot": (tx, f) =>
    readThreadWaitSnapshot(tx, { userId: f.userId, threadId: f.thread.id }),
  "waiting requests": (tx, f) =>
    new RequestStore(tx).waitingOnUserPage({ userId: f.userId, limit: 5 }),
  "visible requests": (tx, f) =>
    new RequestStore(tx).visiblePage({ originatingThreadId: f.thread.id, limit: 5 }),
  "input queue": (tx, f) =>
    getThreadInputQueue(tx, { requestedBy: f.userId, threadId: f.thread.id }),
  "create receipt": (tx, f) =>
    findThreadCreationByIdempotency(tx, {
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      idempotencyKey: "not-created",
      title: "Receipt lookup",
      modelSelection: f.thread.modelSelection,
    }),
  "execution binding": (tx, f) =>
    assertActiveExecutionBinding(tx, {
      ...f,
      requestedBy: f.userId,
      runId: f.run.id,
      threadId: f.thread.id,
    }),
  "active grant": (tx, f) =>
    assertActiveGrant(tx, { ...f, requestedBy: f.userId, runId: f.run.id, threadId: f.thread.id }),
  "notification account subjects": (tx, f) => new NotificationStore(tx).accountSubjects(f.userId),
};

describeStore("Personal readers", (it) => {
  it("looks up assignments only for the tasks on the agent's page", async ({ storeFixture }) => {
    const { database, createRunFixture } = storeFixture;
    const f = await createRunFixture("assignments");
    await sql`
      insert into threads (id, lineage_root_thread_id, purpose, title, icon_source, color,
        environment_id, harness_instance_id, model_selection, created_by, created_by_principal_id)
      select task.id, task.id, 'task', 'Settled task', icon_source, color,
        environment_id, harness_instance_id, model_selection, created_by, created_by_principal_id
      from threads cross join (select 'thr_' || gen_random_uuid() as id from generate_series(1, 1999)) task
      where threads.id = ${f.threadId}
    `.execute(database);
    await sql`analyze threads, delegations`.execute(database);
    await database.transaction().execute(async (tx) => {
      const probes = async () =>
        (
          await sql<{ calls: number }>`
          select (seq_scan + coalesce(idx_scan, 0))::int as calls from pg_stat_xact_user_tables
          where relid = 'delegations'::regclass`.execute(tx)
        ).rows[0]!.calls;
      const before = await probes();
      const page = await agentThreadPageForOwner(tx, {
        ownerId: f.userId,
        scope: { kind: "personal" },
        scopeId: f.userId,
        maxItems: 25,
        omitTotal: true,
      });
      expect(page.threads).toHaveLength(25);
      expect(page.window.hasMore).toBe(true);
      expect(page.window.totalItems).toBeUndefined();
      expect((await probes()) - before).toBeLessThanOrEqual(30);
    });
  });
  it("searches tasks by words through the message index, never by reading every message", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const f = await startRunFixture("task-search-plan");
    // PostgreSQL's own choice on a Home in use: many tasks, each with some messages.
    const columns = (
      await sql<{ name: string }>`select column_name as name from information_schema.columns
        where table_name='threads' and table_schema=current_schema() and is_generated='NEVER'`.execute(
        database,
      )
    ).rows.map(({ name }) => name);
    const task = (n: string) => sql.raw(`'thr_90000000-0000-4000-8000-'||lpad(${n}::text,12,'0')`);
    await sql`insert into threads(${sql.join(columns.map((name) => sql.ref(name)))})
      select ${sql.join(
        columns.map((name) =>
          name === "id" || name === "lineage_root_thread_id"
            ? task("n")
            : name === "last_reply_message_id"
              ? sql.raw("null")
              : name === "status"
                ? sql.raw("'idle'")
                : sql.ref(`source.${name}`),
        ),
      )} from threads source cross join generate_series(1,200) n
      where source.id=${f.thread.id}`.execute(database);
    await sql`insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content,created_at,published)
      select 'msg_90000000-0000-4000-8000-'||lpad((task*100+n)::text,12,'0'),${task("task")},n,'assistant',actor_principal_id,author,
        jsonb_build_array(jsonb_build_object('type','text','text','Update '||n||' about order '||(task*20+n)%50)),created_at,true
      from (select * from messages where thread_id=${f.thread.id} limit 1) sent
        cross join generate_series(1,200) task cross join generate_series(1,20) n`.execute(
      database,
    );
    await sql`analyze messages, threads`.execute(database);
    const statements: CompiledQuery[] = [];
    const recorded = database.withPlugin({
      transformQuery({ node, queryId }) {
        statements.push(database.getExecutor().compileQuery(node, queryId));
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    await agentThreadPageForOwner(recorded, {
      ownerId: f.userId,
      scope: { kind: "personal" },
      scopeId: f.userId,
      query: "invoice",
    });
    // The page and its count each search.
    const searches = statements.filter(({ sql }) => sql.includes("plainto_tsquery"));
    expect(searches).toHaveLength(2);
    for (const { sql: text, parameters } of searches) {
      const { rows } = await database.executeQuery(
        CompiledQuery.raw(`explain ${text}`, [...parameters]),
      );
      const plan = JSON.stringify(rows);
      expect(plan).toContain("messages_conversation_search");
      expect(plan).not.toContain("Seq Scan on messages");
    }
  });
  it("seeks consecutive model rows within one authorized harness catalog", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture } = storeFixture;
    const f = await createRunFixture("catalog-model-page");
    const ready = testReadyHarnessCatalog(f.harnessInstance.id);
    const models = ["zulu", "alpha", "beta"].map((modelId) => ({
      ...ready.models[0]!,
      modelId: ModelIdSchema.parse(modelId),
    }));
    await store.recordHarnessCatalogs({
      environmentId: f.environmentId,
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          ...ready,
          commands: [{ kind: "command", name: "compact" }],
          models,
        }),
      ],
      expectedRevisions: new Map([[f.harnessInstance.id, f.harnessInstance.runtimeRevision]]),
    });
    const first = await readHarnessCatalogModelPage(database, f.userId, { accounts: 2, limit: 2 });
    const last = first.at(-1)!;
    expect(first.map(({ ordinal, catalog }) => [ordinal, catalog.models])).toEqual([
      [1, [models[0]]],
      [2, [models[1]]],
    ]);
    // The commands travel once, with the first model, however many models there are.
    expect(
      first.map(({ catalog }) => ("commands" in catalog ? catalog.commands : undefined)),
    ).toEqual([[{ kind: "command", name: "compact" }], undefined]);
    const next = await readHarnessCatalogModelPage(database, f.userId, {
      after: [last.environmentId, last.harnessInstanceId, last.ordinal],
      accounts: 2,
      limit: 2,
    });
    expect(next.map(({ ordinal, catalog }) => [ordinal, catalog.models])).toEqual([
      [3, [models[2]]],
    ]);
    expect(
      await readHarnessCatalogModelPage(database, createId("user"), { accounts: 2, limit: 2 }),
    ).toEqual([]);
  });
  it("reads a person's model rules once a page, and what an account says of itself once", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture } = storeFixture;
    const f = await createRunFixture("catalog-model-rules");
    const other = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId: f.environmentId,
      name: "Other",
      stateKind: "isolated",
    });
    const accounts = [f.harnessInstance, other].toSorted((a, b) => (a.id < b.id ? -1 : 1));
    for (const account of accounts) {
      const ready = testReadyHarnessCatalog(account.id);
      await store.recordHarnessCatalogs({
        environmentId: f.environmentId,
        catalogs: [
          HarnessInstanceCatalogSchema.parse({
            ...ready,
            detail: `Account ${account.id}`,
            models: ["one", "two", "three"].map((modelId) => ({ ...ready.models[0]!, modelId })),
          }),
        ],
        expectedRevisions: new Map([[account.id, account.runtimeRevision]]),
      });
    }
    const { providerId } = testReadyHarnessCatalog(other.id).models[0]!;
    await store.rememberExecutionChoice(f.userId, {
      allowedModels: AllowedModelsSchema.parse(
        ["two", ...Array.from({ length: 49 }, (_, index) => `rule-${index}`)].map((modelId) => ({
          providerId,
          modelId,
        })),
      ),
    });
    let answer = "";
    const watched = database.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        answer = JSON.stringify(result.rows);
        return result;
      },
    });
    const times = (text: string) => answer.split(text).length - 1;
    const own = await Promise.all(
      accounts.map(async ({ id }) => (await store.getHarnessCatalog(f.environmentId, id))!),
    );
    const whole = own.flatMap((catalog) =>
      catalog.models.map((model) => ({ ...catalog, models: [model] })),
    );
    expect(whole.map(({ models }) => Boolean(models[0]?.unavailableReason))).toEqual([
      true,
      false,
      true,
      true,
      false,
      true,
    ]);
    // From the start, within an account, and where one ended: every row is as its account's own read.
    for (const from of [0, 1, 3, 4]) {
      const last = accounts[from <= 3 ? 0 : 1]!;
      const page = await readHarnessCatalogModelPage(watched, f.userId, {
        ...(from ? { after: [f.environmentId, last.id, from <= 3 ? from : from - 3] } : {}),
        accounts: 2,
        limit: 10,
      });
      expect(page.map(({ catalog }) => catalog)).toEqual(whole.slice(from));
      expect(times('"rule-48"')).toBe(1);
      for (const [index, { id }] of accounts.entries())
        expect(times(`Account ${id}`)).toBe(from < 3 || index === 1 ? 1 : 0);
    }
  });
  it("lists a person's extra models after the engine's own, on every read, until they are removed", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture } = storeFixture;
    const f = await createRunFixture("extra-models");
    const id = f.harnessInstance.id;
    const ready = testReadyHarnessCatalog(id);
    const named = (modelId: string) => ({
      ...ready.models[0]!,
      isDefault: false,
      modelId: ModelIdSchema.parse(modelId),
    });
    const models = [ready.models[0]!, named("listed")];
    const record = () =>
      store.recordHarnessCatalogs({
        environmentId: f.environmentId,
        catalogs: [{ ...ready, models }],
        expectedRevisions: new Map([[id, f.harnessInstance.runtimeRevision]]),
      });
    await record();
    const read = async () => {
      const pages = await readHarnessCatalogModelPage(database, f.userId, {
        accounts: 2,
        limit: 10,
      });
      const own = (await store.getHarnessCatalog(f.environmentId, id))!.models;
      const all = (await store.listHarnessCatalogs([f.environmentId]))[0]!.catalog.models;
      expect(all).toEqual(own);
      expect(pages.map(({ ordinal }) => ordinal)).toEqual(own.map((_, index) => index + 1));
      expect(pages.flatMap(({ catalog }) => catalog.models)).toEqual(own);
      return own.map(({ modelId }) => modelId);
    };
    const updated = await store.updateHarnessInstance({
      id,
      extraModels: [named("listed"), named("mine"), named("another")],
    });
    // Only what the picker lists changed: the account's own work goes on as it is.
    expect(updated.runtimeRevision).toBe(f.harnessInstance.runtimeRevision);
    expect(await read()).toEqual([models[0]!.modelId, "listed", "mine", "another"]);
    // A later answer from the engine keeps them, and one the engine now lists is listed once.
    models.push(named("mine"));
    await record();
    expect(await read()).toEqual([models[0]!.modelId, "listed", "mine", "another"]);
    await store.rememberExecutionChoice(f.userId, {
      allowedModels: [{ providerId: models[0]!.providerId, modelId: models[0]!.modelId }],
    });
    expect(
      (await store.getHarnessCatalog(f.environmentId, id))!.models.at(-1)?.unavailableReason,
    ).toBe("This model is disabled in AI settings.");
    await store.rememberExecutionChoice(f.userId, { allowedModels: null });
    await store.updateHarnessInstance({ id, extraModels: [] });
    expect(await read()).toEqual([models[0]!.modelId, "listed", "mine"]);
  });
  it("reads profile history and icon bytes in a read-only transaction", async ({
    storeFixture,
  }) => {
    const f = await storeFixture.startRunFixture("history-read-only");
    await storeFixture.database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", f.runnerId)
      .execute();
    const profile = await storeFixture.store.createBrowserProfile({
      ownerId: f.userId,
      name: "History",
      idempotencyKey: "history-profile",
    });
    const favicon =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7i8AAAAASUVORK5CYII=";
    await storeFixture.store.browserHistory.recordVisit({
      profileId: profile.id,
      ownerId: f.userId,
      url: "https://example.com/",
      title: "Example",
      typed: false,
      favicon,
    });
    await storeFixture.database
      .transaction()
      .setIsolationLevel("repeatable read")
      .execute(async (tx) => {
        await sql`set transaction read only`.execute(tx);
        const history = new BrowserHistoryStore(tx);
        const page = await history.list({ profileId: profile.id, ownerId: f.userId });
        expect(page.entries).toMatchObject([{ url: "https://example.com/" }]);
        expect(
          await history.icons(
            profile.id,
            f.userId,
            page.icons.map(({ iconRef }) => iconRef),
          ),
        ).toEqual({ icons: [{ iconRef: page.icons[0]!.iconRef, favicon }] });
      });
  });
  it("lists both parent and child assignments newest-first with exact counts across pages", async ({
    storeFixture,
  }) => {
    const { store, startRunFixture } = storeFixture;
    const root = await startRunFixture("assignment-root");
    const middle = await store.delegateThread({
      accessMode: "full-access",
      createdBy: root.userId,
      environmentId: root.environmentId,
      harnessInstanceId: root.harnessInstance.id,
      idempotencyKey: "assignment-middle",
      modelSelection: root.thread.modelSelection,
      origin: { kind: "run", parentRunId: root.run.id, parentThreadId: root.thread.id },
      task: [{ type: "text", text: "Middle task" }],
      title: "Middle",
    });
    await storeFixture.database
      .updateTable("runs")
      .set({ status: "running" })
      .where("id", "=", middle.run.id)
      .execute();
    const childOne = await store.delegateThread({
      accessMode: "full-access",
      createdBy: root.userId,
      environmentId: root.environmentId,
      harnessInstanceId: root.harnessInstance.id,
      idempotencyKey: "assignment-child-1",
      modelSelection: root.thread.modelSelection,
      origin: { kind: "run", parentRunId: middle.run.id, parentThreadId: middle.thread.id },
      task: [{ type: "text", text: "Child 1" }],
      title: "Child 1",
    });
    const childTwo = await store.delegateThread({
      accessMode: "full-access",
      createdBy: root.userId,
      environmentId: root.environmentId,
      harnessInstanceId: root.harnessInstance.id,
      idempotencyKey: "assignment-child-2",
      modelSelection: root.thread.modelSelection,
      origin: { kind: "run", parentRunId: middle.run.id, parentThreadId: middle.thread.id },
      task: [{ type: "text", text: "Child 2" }],
      title: "Child 2",
    });
    const all = await store.listThreadAssignmentsForOwner({
      ownerId: root.userId,
      threadId: middle.thread.id,
      maxItems: 10,
    });
    expect(all?.window.hasMore).toBe(false);
    expect(all?.window.totalItems).toBe(3);
    expect(all?.assignments.map(({ id }) => id)).toEqual([
      childTwo.assignment.id,
      childOne.assignment.id,
      middle.assignment.id,
    ]);
    const page1 = await store.listThreadAssignmentsForOwner({
      ownerId: root.userId,
      threadId: middle.thread.id,
      maxItems: 2,
    });
    expect(page1?.window.hasMore).toBe(true);
    expect(page1?.window.totalItems).toBe(3);
    expect(page1?.assignments.map(({ id }) => id)).toEqual([
      childTwo.assignment.id,
      childOne.assignment.id,
    ]);
    const page2 = await store.listThreadAssignmentsForOwner({
      ownerId: root.userId,
      threadId: middle.thread.id,
      maxItems: 2,
      before: page1!.window.nextBefore!,
    });
    expect(page2?.window.hasMore).toBe(false);
    expect(page2?.window.totalItems).toBe(3);
    expect(page2?.assignments.map(({ id }) => id)).toEqual([middle.assignment.id]);
  });
  for (const [name, read] of Object.entries(readers)) {
    it(`reads ${name} without taking a mutation lock`, async ({ storeFixture }) => {
      const f = await storeFixture.startRunFixture("read-only");
      await storeFixture.database
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (tx) => {
          await sql`set transaction read only`.execute(tx);
          await read(tx, f);
          expect(
            (await sql<{ transactionReadOnly: string }>`show transaction_read_only`.execute(tx))
              .rows,
          ).toEqual([{ transactionReadOnly: "on" }]);
        });
    });
  }
});
