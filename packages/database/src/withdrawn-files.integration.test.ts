import {
  createId,
  type ArtifactContentPart,
  type ContentPart,
  type MessageId,
} from "@opensteer/core";
import { PostgresQueryCompiler, sql, type Kysely } from "kysely";
import { expect } from "vitest";
import { AttachmentStore } from "./attachment-store.js";
import { refuseSteer } from "./command-store.js";
import { ofNoCompany } from "./company.test-support.js";
import { createDatabase } from "./connection.js";
import { settleRestoredWork } from "./deployment-adoption.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import type { DatabaseSchema } from "./schema.js";
import { describeStore, type StoreFixture } from "./store.integration.test-support.js";
import { TriggerStore } from "./trigger-store.js";

const collect = (attachments: AttachmentStore) => attachments.expireWithdrawn();

/** A task whose agent works, and what a person does with messages waiting behind it. */
async function waitingTask(f: StoreFixture) {
  const task = await f.startRunFixture("withdrawn files");
  const attachments = new AttachmentStore(f.database);
  const { threadId, userId } = task;
  let count = 0;
  const next = () => `withdrawn-${++count}`;
  async function upload(): Promise<ArtifactContentPart> {
    const metadata = { mediaType: "text/plain", name: "note.txt", sizeBytes: 5 };
    const { id } = await attachments.reserve({
      ...metadata,
      idempotencyKey: next(),
      uploaderId: userId,
    });
    await attachments.complete({
      attachmentId: id,
      install: async () => undefined,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      uploaderId: userId,
    });
    return { ...metadata, type: "artifact", artifactId: id };
  }
  async function send(content: readonly ContentPart[], idempotencyKey = next()) {
    const sent = await f.store.enqueueThreadInput({
      threadId,
      requestedBy: userId,
      source: { kind: "human" },
      policy: "queue",
      idempotencyKey,
      content,
    });
    return sent.message.id;
  }
  const withdraw = (messageId: MessageId) =>
    f.store.cancelThreadInput({ idempotencyKey: next(), messageId, requestedBy: userId, threadId });
  /** Sends the file alone and takes the message back. */
  async function takeBack(file: ArtifactContentPart) {
    const messageId = await send([file]);
    await withdraw(messageId);
    return messageId;
  }
  /** Lets this many days go by. */
  async function wait(days: number) {
    await sql`update thread_inputs set updated_at = updated_at - ${days} * interval '1 day'`.execute(
      f.database,
    );
    await sql`update attachments set expires_at = expires_at - ${days} * interval '1 day'`.execute(
      f.database,
    );
  }
  const editor = (messageId: MessageId) => ({
    threadId,
    messageId,
    requestedBy: userId,
    sessionId: createId("authSession"),
    deviceLabel: "Phone",
    leaseId: next(),
  });
  const stateOf = async (file: ArtifactContentPart) =>
    (await attachments.get(file.artifactId))?.state;
  return {
    ...task,
    attachments,
    editor,
    next,
    send,
    stateOf,
    takeBack,
    upload,
    wait,
    withdraw,
  };
}

const link = (file: ArtifactContentPart) => `[the note](opensteer:${file.artifactId})`;
const words = (text: string) => ({ type: "text" as const, text });

/** Resolves once another session waits for a lock, as `work` does. */
async function untilBlocked(database: Kysely<DatabaseSchema>) {
  await expect
    .poll(
      async () =>
        (
          await sql<{ waiting: string }>`select count(*) as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`.execute(database)
        ).rows[0]!.waiting,
      { timeout: 10_000 },
    )
    .not.toBe("0");
}

/** Holds a table against every reader until `release`. */
async function closeTable(f: StoreFixture, table: string) {
  const held = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const done = f.database.transaction().execute(async (tx) => {
    await sql`lock table ${sql.table(table)} in access exclusive mode`.execute(tx);
    held.resolve();
    await released.promise;
  });
  await held.promise;
  return async () => {
    released.resolve();
    await done;
  };
}

/** The statements of the count, by what only they say. */
const countStatements = {
  count: /count\(\*\)/u,
  list: /^select "attachments"\."id" .* order by /su,
  search: /with wanted as/u,
};
type CountStatement = keyof typeof countStatements;

/** The same database, where these statements take so many seconds longer, in PostgreSQL itself. */
function slowed(
  database: Kysely<DatabaseSchema>,
  seconds: Partial<Record<CountStatement, number>>,
): { readonly database: Kysely<DatabaseSchema>; readonly ran: CountStatement[] } {
  const ran: CountStatement[] = [];
  return {
    ran,
    database: database.withPlugin({
      transformQuery({ node, queryId }) {
        const text = new PostgresQueryCompiler().compileQuery(node, queryId).sql;
        const names = Object.keys(countStatements) as CountStatement[];
        const name = names.find((key) => countStatements[key].test(text));
        if (!name) return node;
        ran.push(name);
        const slow = sql`select it.* from pg_sleep(${sql.lit(seconds[name] ?? 0)}) nap
          left join (${{ toOperationNode: () => node }}) it on true`;
        // Kysely takes only the kind of statement back that it gave.
        return node.kind === "RawNode"
          ? slow.toOperationNode()
          : database
              .selectFrom(sql`(${slow})`.as("slow"))
              .selectAll()
              .toOperationNode();
      },
      transformResult: async ({ result }) => result,
    }),
  };
}

describeStore("files of withdrawn messages", (it) => {
  it("go a month after the message was withdrawn, and give their space back", async ({
    storeFixture: f,
  }) => {
    const task = await waitingTask(f);
    const [first, second] = [await task.upload(), await task.upload()];
    const key = "sent-once";
    const messageId = await task.send([words("Look at these"), first, second], key);
    await task.withdraw(messageId);
    const waiting = await task.upload();
    await task.send([waiting]);
    await sql`update attachments set size_bytes = 1073741824
      where id in (${first.artifactId}, ${second.artifactId})`.execute(f.database);
    await expect(task.upload()).rejects.toMatchObject({
      message: "Attachment storage quota exceeded",
    });

    await task.wait(29);
    expect(await collect(task.attachments)).toEqual([]);
    await task.wait(2);
    const gone = (await collect(task.attachments)).map(({ id }) => id);
    expect(gone.toSorted()).toEqual([first.artifactId, second.artifactId].toSorted());
    for (const id of gone) await task.attachments.removeDeleting(id);
    await expect(task.upload()).resolves.toBeDefined();
    expect(await task.stateOf(waiting)).toBe("ready");
    expect(await collect(task.attachments)).toEqual([]);
    // The app that sent it may ask again what became of it.
    expect(await task.send([words("Look at these"), first, second], key)).toBe(messageId);
  });

  it("are counted from the day they were withdrawn, without any change to them", async ({
    storeFixture: f,
  }) => {
    const task = await waitingTask(f);
    const { attachments } = task;
    expect(await attachments.countWithdrawn()).toEqual({
      files: 0,
      sizeBytes: 0,
      firstDue: null,
      searched: 0,
      named: 0,
      searchMs: expect.any(Number),
      totalMs: expect.any(Number),
    });
    const oldest = await task.upload();
    await task.takeBack(oldest);
    await task.wait(10);
    await task.takeBack(await task.upload());
    await task.takeBack(await task.upload());
    // Of no concern here: one that waits, and one sent again.
    await task.send([await task.upload()]);
    const again = await task.upload();
    await task.takeBack(again);
    await task.send([again, words(link(oldest))]);
    const rows = () => f.database.selectFrom("attachments").selectAll().orderBy("id").execute();
    const before = await rows();

    const count = await attachments.countWithdrawn();
    expect(count).toMatchObject({ files: 3, sizeBytes: 15, searched: 3, named: 1 });
    const days = (count.firstDue!.getTime() - Date.now()) / (24 * 60 * 60 * 1_000);
    expect(days).toBeGreaterThan(19.9);
    expect(days).toBeLessThan(20.1);
    // The number is of all of them; the search takes the first due.
    expect(await attachments.countWithdrawn({ limit: 1 })).toMatchObject({
      files: 3,
      searched: 1,
      named: 1,
    });
    const open = await closeTable(f, "message_revisions");
    try {
      expect(await attachments.countWithdrawn({ searchTimeoutMs: 2_000 })).toMatchObject({
        files: 3,
        searched: 3,
        named: null,
      });
    } finally {
      await open();
    }
    expect(await rows()).toEqual(before);
  });

  /** Two of them, one named elsewhere, counted with a limit of 2 s for everything. */
  async function countSlowly(f: StoreFixture, seconds: Parameters<typeof slowed>[1]) {
    const task = await waitingTask(f);
    const named = await task.upload();
    await task.takeBack(named);
    await task.takeBack(await task.upload());
    await task.send([words(link(named))]);
    const { database, ran } = slowed(f.database, seconds);
    const started = performance.now();
    const count = await new AttachmentStore(database).countWithdrawn({ searchTimeoutMs: 2_000 });
    return { count, ran, ms: performance.now() - started };
  }

  it("are counted as ever when no statement is slow for long", async ({ storeFixture: f }) => {
    const { count, ran } = await countSlowly(f, { count: 0.1, list: 0.1, search: 0.1 });
    expect(ran).toEqual(["count", "list", "search"]);
    expect(count).toMatchObject({
      files: 2,
      sizeBytes: 10,
      firstDue: expect.any(Date),
      searched: 2,
      named: 1,
    });
  });

  it("are not known, and not none, when counting them takes too long", async ({
    storeFixture: f,
  }) => {
    const { count, ran, ms } = await countSlowly(f, { count: 6 });
    expect(count).toMatchObject({
      files: null,
      sizeBytes: null,
      firstDue: null,
      searched: null,
      named: null,
    });
    expect(ran).toEqual(["count"]);
    expect(ms).toBeLessThan(3_000);
  });

  it("are counted, but not looked for, when finding the first due takes too long", async ({
    storeFixture: f,
  }) => {
    const { count, ran, ms } = await countSlowly(f, { count: 0.9, list: 6 });
    expect(count).toMatchObject({
      files: 2,
      sizeBytes: 10,
      firstDue: expect.any(Date),
      searched: null,
      named: null,
    });
    expect(ran).toEqual(["count", "list"]);
    // What the count took is gone from the 2 s; with 2 s for each it would be 2.9.
    expect(ms).toBeLessThan(2_700);
  });

  it("are counted within one limit for all statements, whichever takes the time", async ({
    storeFixture: f,
  }) => {
    const { count, ran, ms } = await countSlowly(f, { count: 0.8, list: 0.8, search: 6 });
    expect(count).toMatchObject({
      files: 2,
      sizeBytes: 10,
      firstDue: expect.any(Date),
      searched: 2,
      named: null,
    });
    expect(ran).toEqual(["count", "list", "search"]);
    // With 2 s for each it would be 3.6.
    expect(ms).toBeLessThan(3_000);
  });

  it("stay when an editor had them, also after it gave them back", async ({ storeFixture: f }) => {
    const task = await waitingTask(f);
    const [opened, saved, added] = [await task.upload(), await task.upload(), await task.upload()];
    const messageId = await task.send([opened]);
    const editor = task.editor(messageId);
    await f.store.takeThreadInputLease({ ...editor, takeOver: false });
    await f.store.releaseThreadInputLease(editor);
    await task.withdraw(messageId);
    // Without a lease, as the API allows.
    const { leaseId: _, ...edit } = task.editor(await task.send([saved]));
    await f.store.editThreadInput({
      ...edit,
      expectedRevision: 0,
      idempotencyKey: task.next(),
      content: [added],
    });
    await task.withdraw(edit.messageId);
    await task.wait(60);
    expect(await collect(task.attachments)).toEqual([]);
    for (const file of [opened, saved, added]) expect(await task.stateOf(file)).toBe("ready");
  });

  it("stay when they were sent again, whatever became of that message", async ({
    storeFixture: f,
  }) => {
    const task = await waitingTask(f);
    const [again, twice] = [await task.upload(), await task.upload()];
    await task.takeBack(again);
    await task.send([again]);
    await task.takeBack(twice);
    await task.takeBack(twice);
    await task.wait(60);
    expect(await collect(task.attachments)).toEqual([]);
  });

  it("stay when a Run once had the message", async ({ storeFixture: f }) => {
    const task = await waitingTask(f);
    const file = await task.upload();
    const messageId = await task.send([file]);
    const steered = await f.store.steerThreadInput({
      expectedRunId: task.run.id,
      idempotencyKey: task.next(),
      messageId,
      requestedBy: task.userId,
      threadId: task.threadId,
    });
    await refuseSteer(f.database, steered.command!.id, "Not now");
    await task.withdraw(messageId);
    await task.wait(60);
    expect(await collect(task.attachments)).toEqual([]);
  });

  it("stay on a Home restored from a backup, whose devices may know more than it does", async ({
    storeFixture: f,
  }) => {
    const task = await waitingTask(f);
    const file = await task.upload();
    const messageId = await task.send([file]);
    // After this backup a phone opened the message and kept its file in a draft. The backup can't
    // say so.
    const db = ofNoCompany(createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 }));
    try {
      await settleRestoredWork(db, new Date());
    } finally {
      await db.destroy();
    }
    await task.withdraw(messageId);
    // What is uploaded from then on, the Home knows all about.
    const later = await task.upload();
    await task.takeBack(later);
    await task.wait(60);
    expect((await collect(task.attachments)).map(({ id }) => id)).toEqual([later.artifactId]);
    expect(await task.stateOf(file)).toBe("ready");
  });

  it("stay when any text links to them, and are not looked for again", async ({
    storeFixture: f,
  }) => {
    const task = await waitingTask(f);
    const names = [
      "said",
      "escaped",
      "shouted",
      "waiting",
      "revised",
      "routine",
      "asked",
      "plugin",
      "key",
      "result",
      "instructions",
      "unnamed",
    ];
    const files = new Map<string, ArtifactContentPart>();
    for (const name of names) {
      files.set(name, await task.upload());
      await task.takeBack(files.get(name)!);
    }
    const file = (name: string) => files.get(name)!;
    await task.send([words(`Use ${link(file("said"))}`)]);
    await task.send([words(link(file("escaped")).replace("att_", "att\\_"))]);
    await task.send([words(link(file("shouted")).toUpperCase())]);
    await task.withdraw(await task.send([words(link(file("waiting")))]));
    const { leaseId: _, ...edit } = task.editor(await task.send([words(link(file("revised")))]));
    await f.store.editThreadInput({
      ...edit,
      expectedRevision: 0,
      idempotencyKey: task.next(),
      content: [words("Never mind")],
    });
    await new TriggerStore(f.database).create({
      actorThreadId: null,
      anchorThreadId: task.threadId,
      createdBy: task.userId,
      idempotencyKey: task.next(),
      name: "Every morning",
      script: { interpreter: null, text: `# ${link(file("routine"))}\necho ok` },
      source: {
        kind: "schedule",
        schedule: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
      },
    });
    await f.store.requests.create({
      callId: "about-the-note",
      kind: "person.question",
      mode: "durable",
      originatingRunId: task.run.id,
      originatingThreadId: task.threadId,
      requestedBy: task.userId,
      requiredActor: "requester",
      payload: { kind: "person.question" },
      presentation: {
        kind: "form",
        title: "The note",
        fields: [
          {
            custom: true,
            id: "which",
            multiSelect: false,
            prompt: `Is ${link(file("asked"))} the right one?`,
            secret: false,
          },
        ],
      },
    });
    await f.database.transaction().execute(async (tx) => {
      // Only the value matters here, not whose plugin it is.
      await sql`set local session_replication_role = replica`.execute(tx);
      await sql`insert into plugin_kv (plugin_id, key, value, size_bytes, updated_at)
        values ('a-plugin', 'draft', ${JSON.stringify({ files: [file("plugin").artifactId] })}::jsonb,
            60, now() - interval '60 days'),
          ('a-plugin', ${`file:${file("key").artifactId}`}, '1'::jsonb, 1,
            now() - interval '60 days')`.execute(tx);
      await sql`insert into plugin_executions
        (id, owner_user_id, thread_id, run_id, caller, mode, state, result, updated_at)
        values ('an-execution', ${task.userId}, ${task.threadId}, ${task.run.id}, 'fixture',
          'automatic', 'completed', ${JSON.stringify({ text: link(file("result")) })}::jsonb,
          now() - interval '60 days')`.execute(tx);
      await sql`insert into agent_home_instructions
        (computer_id, environment_id, boot_id, connection_generation, connection_id,
          connection_lease_id, read_sequence, read_at, file_status, file_text)
        values (${task.runnerId}, ${task.environmentId}, 'boot', 1, 'connection', 'lease', 1,
          now() - interval '60 days', 'present',
          ${Buffer.from(`# Für alle Aufgaben\n${link(file("instructions"))}`, "utf8")})
        on conflict (computer_id) do update
          set file_status = excluded.file_status, file_text = excluded.file_text,
            file_error = null`.execute(tx);
    });
    await task.wait(60);
    // All of it long ago, so that only the search through everything finds it.
    for (const table of ["messages", "message_revisions", "trigger_revisions"])
      await sql`update ${sql.table(table)} set created_at = created_at - interval '60 days'`.execute(
        f.database,
      );
    expect((await collect(task.attachments)).map(({ id }) => id)).toEqual([
      file("unnamed").artifactId,
    ]);
    for (const name of names)
      expect(await task.stateOf(file(name)), name).toBe(name === "unnamed" ? "deleting" : "ready");

    // The mark is lost for good: nothing reads all messages again on every later round.
    const open = await closeTable(f, "message_revisions");
    try {
      await expect(
        Promise.race([
          collect(task.attachments),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("still searching")), 5_000).unref(),
          ),
        ]),
      ).resolves.toEqual([]);
    } finally {
      await open();
    }
  });

  it("are looked for beside all other work", async ({ storeFixture: f }) => {
    const task = await waitingTask(f);
    const file = await task.upload();
    await task.takeBack(file);
    await task.wait(60);
    const open = await closeTable(f, "message_revisions");
    const collected = collect(task.attachments);
    try {
      await untilBlocked(f.database);
      // The search stands still. A person's write does not.
      await expect(
        withPersonalTransaction(f.database, async (tx) => {
          await sql`select 1`.execute(tx);
          return "written";
        }).then(
          (written) => written,
          (error: unknown) => error,
        ),
      ).resolves.toBe("written");
    } finally {
      await open();
    }
    expect((await collected).map(({ id }) => id)).toEqual([file.artifactId]);
  }, 30_000);

  /** Collects while another write has the turn. After the long search: `beside` it, then `within` it. */
  async function collectBehind(
    f: StoreFixture,
    steps: {
      readonly beside?: () => Promise<unknown>;
      readonly within?: (tx: Kysely<DatabaseSchema>) => Promise<unknown>;
    },
  ) {
    // The collector and the look at it have connections of their own, as another Home process would.
    const beside = ofNoCompany(
      createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 }),
    );
    try {
      const searched = Promise.withResolvers<void>();
      const locked = Promise.withResolvers<void>();
      const writing = withPersonalTransaction(f.database, async (tx) => {
        locked.resolve();
        await searched.promise;
        await steps.within?.(tx);
      });
      await locked.promise;
      const collected = collect(new AttachmentStore(beside));
      try {
        await untilBlocked(beside);
        await steps.beside?.();
      } finally {
        searched.resolve();
      }
      await writing;
      return await collected;
    } finally {
      await beside.destroy();
    }
  }

  it("stay when they are named while the search runs", async ({ storeFixture: f }) => {
    const task = await waitingTask(f);
    const file = await task.upload();
    await task.takeBack(file);
    const other = await task.send([words("Something else")]);
    await task.wait(60);
    const collected = await collectBehind(f, {
      within: (tx) =>
        sql`insert into messages
          (id, thread_id, sequence, author, actor_principal_id, kind, content, published)
          select ${createId("message")}, thread_id, sequence + 1000, author, actor_principal_id,
            kind, ${JSON.stringify([words(link(file))])}::jsonb, false
          from messages where id = ${other}`.execute(tx),
    });
    expect(collected).toEqual([]);
    expect(await task.stateOf(file)).toBe("ready");
  }, 30_000);

  it("stay for good when the look at what was written meanwhile takes too long", async ({
    storeFixture: f,
  }) => {
    const task = await waitingTask(f);
    const file = await task.upload();
    await task.takeBack(file);
    await task.wait(60);
    let open: (() => Promise<void>) | undefined;
    try {
      const collected = await collectBehind(f, {
        beside: async () => {
          open = await closeTable(f, "message_revisions");
        },
      });
      // It gave up by itself: the table is still closed.
      expect(collected).toEqual([]);
    } finally {
      await open?.();
    }
    expect(await collect(task.attachments)).toEqual([]);
    expect(await task.stateOf(file)).toBe("ready");
  }, 30_000);

  it("stay for good when there is too much to search", async ({ storeFixture: f }) => {
    const task = await waitingTask(f);
    const file = await task.upload();
    await task.takeBack(file);
    await task.wait(60);
    const open = await closeTable(f, "message_revisions");
    try {
      expect(await task.attachments.expireWithdrawn({ searchTimeoutMs: 200 })).toEqual([]);
    } finally {
      await open();
    }
    expect(await collect(task.attachments)).toEqual([]);
    expect(await task.stateOf(file)).toBe("ready");
  });

  it("stay when they were already here before the Home watched their uses", async ({
    storeFixture: f,
  }) => {
    const task = await waitingTask(f);
    const file = await task.upload();
    await sql`alter table attachments drop column sole_use`.execute(f.database);
    const { applyWithdrawnFiles } = await import("./withdrawn-files-migration.js");
    await applyWithdrawnFiles(f.database as unknown as Kysely<unknown>);
    await task.takeBack(file);
    await task.wait(60);
    expect(await collect(task.attachments)).toEqual([]);
  });
});
