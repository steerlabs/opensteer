import { ofNoCompany } from "./company.test-support.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareTaskPlace,
  createId,
  HarnessIdSchema,
  ModelSelectionSchema,
  taskOrderKeyAt,
  taskOrderKeyAtSql,
  taskOrderKeyMaxLength,
  type ThreadId,
} from "@opensteer/core";
import { CompiledQuery, sql } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { createDatabase } from "./connection.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import type { PersonalMutationTransaction } from "./personal-mutation.js";
import {
  decodeTaskCursor,
  encodeTaskCursor,
  readPersonalTaskPage,
  taskWindowQuery,
  type TaskBoundary,
} from "./personal-task-store.js";
import { listQuietTasks, threadIsQuiet } from "./quiet-tasks.js";
import { threadPathLinks } from "./store-primitives.js";
import { setThreadDone } from "./task-done.js";
import { sectionTasks } from "./task-list-order.js";
import { placeThread } from "./task-placement.js";
import { cloneTestDatabase } from "./test-database.test-support.js";
import { createThread } from "./thread-store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-task-placement-")));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const clone = await cloneTestDatabase("host");
  cleanups.push(clone.drop);
  const database = ofNoCompany(createDatabase({ connectionString: clone.url, maxConnections: 4 }));
  cleanups.push(() => database.destroy());
  const personal = await seedPersonalFixture(database, directory);
  const harnessInstanceId = createId("harnessInstance");
  await database
    .insertInto("harnessInstances")
    .values({
      id: harnessInstanceId,
      environmentId: personal.environmentId,
      driverKind: HarnessIdSchema.parse("codex"),
      sourceId: "codex",
      name: "Fixture",
      config: {},
      runtimeRevision: 1,
      enabled: true,
      isDefault: true,
      stateKind: "ambient",
      removedAt: null,
    })
    .execute();
  const modelSelection = ModelSelectionSchema.parse({
    providerId: "openai",
    modelId: "gpt-5.6-sol",
    options: {},
  });
  const ids = new Map<string, ThreadId>();
  const titles = new Map<ThreadId, string>();
  let lastMade = 0;
  /** Makes tasks in turn, each in a later millisecond than the last, so each lands above it. */
  const make = async (...names: string[]) => {
    for (const title of names) {
      await vi.waitUntil(() => Date.now() > lastMade, { interval: 1 });
      const { thread } = await createThread(database, {
        environmentId: personal.environmentId,
        harnessInstanceId,
        modelSelection,
        createdBy: personal.userId,
        idempotencyKey: `task:${title}`,
        title,
      });
      lastMade = Date.parse(thread.createdAt);
      ids.set(title, thread.id);
      titles.set(thread.id, title);
    }
  };
  const id = (title: string) => {
    const found = ids.get(title);
    if (!found) throw new Error(`No task ${title}`);
    return found;
  };
  let placements = 0;
  const place = (
    title: string,
    to: { readonly pinned?: boolean; readonly after: string | null },
    idempotencyKey = `place:${++placements}`,
  ) =>
    placeThread(database, {
      requestedBy: personal.userId,
      idempotencyKey,
      threadId: id(title),
      pinned: to.pinned ?? false,
      after: to.after === null ? null : id(to.after),
    });
  const rows = () =>
    database
      .selectFrom("threads")
      .select(["id", "pinned", "orderKey", "updatedAt", "doneAt"])
      .where("createdBy", "=", personal.userId)
      .where("purpose", "=", "task")
      .where("parentThreadId", "is", null)
      .where("removedAt", "is", null)
      .execute();
  /** The person's open list as the Home orders it, by title. */
  const list = async () => {
    const open = await database
      .selectFrom("threads")
      .select(["id", "pinned"])
      .where("createdBy", "=", personal.userId)
      .where("purpose", "=", "task")
      .where("parentThreadId", "is", null)
      .where("removedAt", "is", null)
      .where("doneAt", "is", null)
      .orderBy("pinned", "desc")
      .orderBy("orderKey")
      .orderBy("id")
      .execute();
    return {
      pinned: open.filter((row) => row.pinned).map((row) => titles.get(row.id)),
      open: open.filter((row) => !row.pinned).map((row) => titles.get(row.id)),
    };
  };
  const keys = async () => new Map((await rows()).map((row) => [titles.get(row.id), row.orderKey]));
  const setKey = (title: string, orderKey: string) =>
    database.updateTable("threads").set({ orderKey }).where("id", "=", id(title)).execute();
  const sequence = async () =>
    BigInt(
      (await database.selectFrom("clientSyncState").select("sequence").executeTakeFirstOrThrow())
        .sequence,
    );
  /** The task rows the shell published after `since`, newest last. */
  const published = (since: bigint) =>
    database
      .selectFrom("clientChanges")
      .select(["entityId", "sequence", "payload"])
      .where("scopeKey", "=", "shell")
      .where("entityKind", "=", "task")
      .where("sequence", ">", since.toString())
      .orderBy("sequence")
      .execute();
  const done = (title: string, isDone: boolean, idempotencyKey: string) =>
    setThreadDone(database, threadPathLinks, {
      threadId: id(title),
      requestedBy: personal.userId,
      idempotencyKey,
      done: isDone,
    });
  return {
    ...personal,
    database,
    make,
    id,
    titles,
    place,
    rows,
    list,
    keys,
    setKey,
    sequence,
    published,
    done,
  };
}

it("computes the top's key in SQL exactly as clients do", async () => {
  const { database } = await fixture();
  const times: readonly (readonly [string, number])[] = [
    ["1970-01-01T00:00:00.001Z", 1],
    ["2001-09-09T01:46:40Z", Date.parse("2001-09-09T01:46:40Z")],
    // Postgres keeps microseconds, which the key drops as a client's clock never has them.
    ["2026-12-14T10:00:00.123456Z", Date.parse("2026-12-14T10:00:00.123Z")],
    ["2026-12-14T10:00:00.999999Z", Date.parse("2026-12-14T10:00:00.999Z")],
    ["2099-02-28T23:59:59.5Z", Date.parse("2099-02-28T23:59:59.5Z")],
  ];
  for (const [at, ms] of times) {
    const { rows } = await sql<{ key: string }>`select ${sql.raw(
      taskOrderKeyAtSql(`'${at}'::timestamptz`),
    )} as key`.execute(database);
    expect(rows[0]?.key, at).toBe(taskOrderKeyAt(ms));
  }
  // The column orders keys as clients compare them, code unit by code unit.
  const sample = ["8", "18", "1", "f", "0f", "e8", "ff", "08", "a", "a1"];
  const { rows } = await sql<{ key: string }>`select key from unnest(${sample}::text[]) key
    order by key collate "C"`.execute(database);
  expect(rows.map(({ key }) => key)).toEqual(sample.toSorted());
});

it("puts a new task at the top, and a placed one exactly where it was put, writing its key alone", async () => {
  const f = await fixture();
  await f.make("a", "b", "c");
  expect(await f.list()).toEqual({ pinned: [], open: ["c", "b", "a"] });
  const before = await f.keys();

  const since = await f.sequence();
  const below = await f.place("a", { after: "c" });
  expect(await f.list()).toEqual({ pinned: [], open: ["c", "a", "b"] });
  const after = await f.keys();
  expect(after.get("b")).toBe(before.get("b"));
  expect(after.get("c")).toBe(before.get("c"));
  expect(below.thread.orderKey).toBe(after.get("a"));
  expect(below.wasDuplicate).toBe(false);
  // Clients learn the place from the task's row, published by the sequence the reply names.
  const changes = await f.published(since);
  expect(changes.map(({ entityId }) => entityId)).toEqual([f.id("a")]);
  expect(BigInt(changes[0]!.sequence)).toBeLessThanOrEqual(BigInt(below.asOfSequence));
  expect(changes[0]!.payload).toMatchObject({ pinned: false, orderKey: after.get("a") });

  await f.place("c", { after: "b" });
  expect(await f.list()).toEqual({ pinned: [], open: ["a", "b", "c"] });
  await f.place("b", { after: null });
  expect(await f.list()).toEqual({ pinned: [], open: ["b", "a", "c"] });
  // Placing at the top again and again never lengthens a key past a new task's.
  for (const title of ["a", "c", "b", "a", "c"]) await f.place(title, { after: null });
  expect(await f.list()).toEqual({ pinned: [], open: ["c", "a", "b"] });
  for (const key of (await f.keys()).values()) expect(key.length).toBeLessThanOrEqual(13);
});

it("pins above the rest in the person's own order, unpins to the top of the rest, and lists new tasks below Pinned", async () => {
  const f = await fixture();
  await f.make("a", "b", "c", "d");
  await f.place("b", { pinned: true, after: null });
  await f.place("d", { pinned: true, after: "b" });
  await f.place("a", { pinned: true, after: null });
  expect(await f.list()).toEqual({ pinned: ["a", "b", "d"], open: ["c"] });
  await f.place("b", { pinned: true, after: "d" });
  expect(await f.list()).toEqual({ pinned: ["a", "d", "b"], open: ["c"] });

  await f.place("d", { after: null });
  expect(await f.list()).toEqual({ pinned: ["a", "b"], open: ["d", "c"] });
  await f.make("e");
  expect(await f.list()).toEqual({ pinned: ["a", "b"], open: ["e", "d", "c"] });
  // Into Pinned from below the rest, directly where it was put.
  await f.place("c", { pinned: true, after: "a" });
  expect(await f.list()).toEqual({ pinned: ["a", "c", "b"], open: ["e", "d"] });
});

it("writes nothing when a task is placed where it already stands", async () => {
  const f = await fixture();
  await f.make("a", "b", "c");
  const before = new Map((await f.rows()).map((row) => [row.id, row]));
  const since = await f.sequence();
  await f.place("b", { after: "c" });
  await f.place("c", { after: null });
  await f.place("a", { after: "b" });
  const after = new Map((await f.rows()).map((row) => [row.id, row]));
  expect(after).toEqual(before);
  expect(await f.published(since)).toEqual([]);
  expect(await f.list()).toEqual({ pinned: [], open: ["c", "b", "a"] });
});

it("answers a repeated placement once, and refuses its key for another", async () => {
  const f = await fixture();
  await f.make("a", "b", "c");
  const first = await f.place("a", { after: "c" }, "same");
  // The list moved on since; the repeat answers without placing again.
  await f.place("b", { after: null });
  const repeat = await f.place("a", { after: "c" }, "same");
  expect(repeat).toMatchObject({ wasDuplicate: true });
  expect(repeat.thread.orderKey).toBe(first.thread.orderKey);
  expect(await f.list()).toEqual({ pinned: [], open: ["b", "c", "a"] });
  await expect(f.place("b", { after: null }, "same")).rejects.toMatchObject({ code: "conflict" });
  await expect(f.place("a", { pinned: true, after: null }, "same")).rejects.toMatchObject({
    code: "conflict",
  });
});

it("refuses a place it cannot make, and leaves the list as it was", async () => {
  const f = await fixture();
  await f.make("a", "b", "c", "gone");
  await f.place("b", { pinned: true, after: null });
  await f.done("gone", true, "gone-done");
  const before = await f.keys();

  await expect(f.place("a", { after: "a" })).rejects.toMatchObject({ code: "bad_request" });
  // Below a task that is in the other section, or no longer in the list: the client's list was
  // older than the Home's, and it may try again from the new one.
  await expect(f.place("a", { after: "b" })).rejects.toMatchObject({
    code: "conflict",
    retryable: true,
  });
  await expect(f.place("a", { pinned: true, after: "c" })).rejects.toMatchObject({
    code: "conflict",
    retryable: true,
  });
  await expect(f.place("a", { after: "gone" })).rejects.toMatchObject({
    code: "conflict",
    retryable: true,
  });
  await expect(f.place("gone", { after: null })).rejects.toMatchObject({ code: "conflict" });
  await expect(
    placeThread(f.database, {
      requestedBy: f.userId,
      idempotencyKey: "missing",
      threadId: createId("thread"),
      pinned: false,
      after: null,
    }),
  ).rejects.toMatchObject({ code: "not_found" });
  expect(await f.keys()).toEqual(before);
  expect(await f.list()).toEqual({ pinned: ["b"], open: ["c", "a"] });
});

it("gives a section fresh keys in its order when two tasks share the key a place needs", async () => {
  const f = await fixture();
  await f.make("a", "b", "c", "d", "p");
  await f.place("p", { pinned: true, after: null });
  // Two tasks an older Home wrote in the same millisecond.
  const shared = (await f.keys()).get("c")!;
  await f.setKey("b", shared);
  const [upper, lower] = [f.id("b"), f.id("c")].toSorted() as [ThreadId, ThreadId];
  const name = (id: ThreadId) => f.titles.get(id)!;
  expect(await f.list()).toEqual({ pinned: ["p"], open: ["d", name(upper), name(lower), "a"] });
  const pinnedKey = (await f.keys()).get("p");

  const since = await f.sequence();
  const placed = await f.place("a", { after: name(upper) });
  expect(await f.list()).toEqual({ pinned: ["p"], open: ["d", name(upper), "a", name(lower)] });
  const after = await f.keys();
  const open = ["d", name(upper), "a", name(lower)].map((title) => after.get(title)!);
  expect(new Set(open).size).toBe(open.length);
  for (const key of open) expect(key.length).toBeLessThanOrEqual(taskOrderKeyMaxLength);
  // Only that section is respaced; every row it rekeyed reached clients by the reply's sequence.
  expect(after.get("p")).toBe(pinnedKey);
  const changes = await f.published(since);
  for (const change of changes)
    expect(BigInt(change.sequence)).toBeLessThanOrEqual(BigInt(placed.asOfSequence));
  const changed = new Map(changes.map((change) => [change.entityId, change.payload]));
  for (const title of ["d", name(upper), "a", name(lower)])
    if (changed.has(f.id(title)))
      expect(changed.get(f.id(title))).toMatchObject({ orderKey: after.get(title) });
  expect(changed.has(f.id("a"))).toBe(true);
  // A task made afterwards still lands at the top.
  await f.make("e");
  expect(await f.list()).toEqual({
    pinned: ["p"],
    open: ["e", "d", name(upper), "a", name(lower)],
  });
});

it("respaces rather than store a key longer than the Home keeps", async () => {
  const f = await fixture();
  await f.make("a", "b", "c");
  // Neighbours whose keys many placements into one gap have grown to the longest stored.
  await f.setKey("c", `1${"0".repeat(62)}1`);
  await f.setKey("b", `1${"0".repeat(62)}2`);
  expect(await f.list()).toEqual({ pinned: [], open: ["c", "b", "a"] });

  await f.place("a", { after: "c" });
  expect(await f.list()).toEqual({ pinned: [], open: ["c", "a", "b"] });
  for (const key of (await f.keys()).values()) expect(key).toHaveLength(13);
  await f.make("d");
  expect(await f.list()).toEqual({ pinned: [], open: ["d", "c", "a", "b"] });
});

it("keeps every key short and in order through many placements into one gap", async () => {
  const f = await fixture();
  await f.make("a", "b", "c", "d");
  // Keys already grown long by placements into one gap, a few short of the longest stored.
  await f.setKey("d", `1${"0".repeat(55)}1`);
  await f.setKey("c", `1${"0".repeat(55)}2`);
  // Each placement goes directly below "d", into the gap the last one narrowed, past a respace.
  const order = ["d", "c", "b", "a"];
  for (let turn = 0; turn < 60; turn++) {
    const moving = order.at(-1)!;
    await f.place(moving, { after: "d" });
    order.splice(order.indexOf(moving), 1);
    order.splice(1, 0, moving);
  }
  expect((await f.list()).open).toEqual(order);
  for (const key of (await f.keys()).values())
    expect(key.length).toBeLessThanOrEqual(taskOrderKeyMaxLength);
});

it("takes a task out of Pinned when it is marked Done, and brings it back at the top when reopened", async () => {
  const f = await fixture();
  await f.make("a", "b", "c");
  await f.place("a", { pinned: true, after: null });
  expect(await f.list()).toEqual({ pinned: ["a"], open: ["c", "b"] });

  await f.done("a", true, "a-done");
  expect(await f.list()).toEqual({ pinned: [], open: ["c", "b"] });
  const row = (await f.rows()).find(({ id }) => id === f.id("a"))!;
  expect(row).toMatchObject({ pinned: false });
  expect(row.doneAt).not.toBeNull();
  await expect(f.place("a", { pinned: true, after: null })).rejects.toMatchObject({
    code: "conflict",
  });

  await f.done("a", false, "a-reopened");
  expect(await f.list()).toEqual({ pinned: [], open: ["a", "c", "b"] });
  // Marking an open task open again is no reopen: it stays where it is.
  await f.place("a", { after: "b" });
  await f.done("a", false, "a-still-open");
  expect(await f.list()).toEqual({ pinned: [], open: ["c", "b", "a"] });
});

it("leaves a pinned task out of the quiet ones the Host moves to Done", async () => {
  const f = await fixture();
  await f.make("a", "b");
  await f.place("a", { pinned: true, after: null });
  await f.database.updateTable("personalSettings").set({ quietTaskDays: 1 }).execute();
  const now = new Date();
  await f.database
    .updateTable("threads")
    .set({ updatedAt: new Date(now.getTime() - 3 * 86_400_000) })
    .where("id", "in", [f.id("a"), f.id("b")])
    .execute();

  expect(await threadIsQuiet(f.database, f.id("a"), now)).toBe(false);
  expect(await threadIsQuiet(f.database, f.id("b"), now)).toBe(true);
  expect(
    (await listQuietTasks(f.database, { now, limit: 10 })).map(({ threadId }) => threadId),
  ).toEqual([f.id("b")]);
  // Unpinned, the same task is quiet as soon as it is untouched again.
  await f.place("a", { after: null });
  await f.database
    .updateTable("threads")
    .set({ updatedAt: new Date(now.getTime() - 3 * 86_400_000) })
    .where("id", "=", f.id("a"))
    .execute();
  expect(await threadIsQuiet(f.database, f.id("a"), now)).toBe(true);
});

it("pages the open list in list order, Pinned first, going on from where each page ended", async () => {
  const f = await fixture();
  await f.make("a", "b", "c", "d", "e", "f", "g");
  await f.place("c", { pinned: true, after: null });
  await f.place("f", { pinned: true, after: "c" });
  await f.place("a", { after: null });
  await f.place("g", { after: "b" });
  const expected = await f.list();
  expect(expected).toEqual({ pinned: ["c", "f"], open: ["a", "e", "d", "b", "g"] });
  const order = [...expected.pinned, ...expected.open];
  // The Home's order is the one clients sort by.
  const places = (await f.rows()).map((row) => ({ ...row, id: row.id as string }));
  expect(places.toSorted(compareTaskPlace).map(({ id }) => f.titles.get(id as ThreadId))).toEqual(
    order,
  );

  for (const limit of [1, 2, 3]) {
    const seen: string[] = [];
    let before: TaskBoundary | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await readPersonalTaskPage(f.database, {
        viewerId: f.userId,
        window: "recent",
        limit,
        ...(before ? { before } : {}),
      });
      if (!before) expect(result.totalItems).toBe(order.length);
      seen.push(...result.tasks.map(({ id }) => f.titles.get(id)!));
      if (!result.nextBefore) break;
      // Clients hold the cursor as an opaque string and send it back.
      before = decodeTaskCursor(encodeTaskCursor(result.nextBefore), "recent");
      expect(before).toEqual(result.nextBefore);
    }
    expect(seen, `pages of ${limit}`).toEqual(order);
  }
});

it("refuses a cursor of another window, or one it never wrote", () => {
  const recent = encodeTaskCursor({
    window: "recent",
    pinned: true,
    orderKey: taskOrderKeyAt(Date.now()),
    id: createId("thread"),
  });
  const done = encodeTaskCursor({
    window: "done",
    at: new Date().toISOString(),
    id: createId("thread"),
  });
  expect(decodeTaskCursor(recent, "recent")).toMatchObject({ window: "recent", pinned: true });
  expect(decodeTaskCursor(done, "done")).toMatchObject({ window: "done" });
  expect(() => decodeTaskCursor(recent, "done")).toThrow(/another window/u);
  expect(() => decodeTaskCursor(done, "recent")).toThrow(/another window/u);
  for (const cursor of [
    "garbage",
    Buffer.from(JSON.stringify(["recent", true, "ABC", createId("thread")])).toString("base64url"),
    Buffer.from(JSON.stringify(["recent", true, `${"1".repeat(65)}`, createId("thread")])).toString(
      "base64url",
    ),
  ])
    expect(() => decodeTaskCursor(cursor, "recent")).toThrow(/Invalid task page cursor/u);
});

it("reads the open list and a placement's neighbours from the open list's index, in order", async () => {
  const f = await fixture();
  await f.make("seed");
  // A long history: thousands of open tasks, some pinned, beside Done and archived ones.
  await sql`insert into threads(id,lineage_root_thread_id,purpose,title,icon_source,color,environment_id,
      harness_instance_id,model_selection,created_by,created_by_principal_id,order_key,pinned,done_at,status)
    select 'thr_bulk_'||n,'thr_bulk_'||n,purpose,'Bulk '||n,icon_source,color,environment_id,
      harness_instance_id,model_selection,created_by,created_by_principal_id,lpad(to_hex(n),8,'0')||'8',
      n % 97 = 0, case when n % 3 = 0 then now() end, case when n % 11 = 0 then 'archived' else 'idle' end
    from threads cross join generate_series(1,6000) n where id=${f.id("seed")}`.execute(f.database);
  await sql`analyze threads`.execute(f.database);
  const plan = async (query: CompiledQuery) =>
    JSON.stringify(
      (
        await f.database.executeQuery(
          CompiledQuery.raw(`explain (format json) ${query.sql}`, [...query.parameters]),
        )
      ).rows,
    );
  const tx = f.database as unknown as PersonalMutationTransaction;
  const firstPage = taskWindowQuery(tx, { viewerId: f.userId, window: "recent", limit: 26 });
  const nextPage = taskWindowQuery(tx, {
    viewerId: f.userId,
    window: "recent",
    limit: 26,
    before: { window: "recent", pinned: false, orderKey: "000008008", id: f.id("seed") },
  });
  for (const query of [firstPage, nextPage]) {
    const read = await plan(query.compile());
    expect(read).toContain("threads_current_open");
    // The index hands rows over in list order: nothing sorts them afterwards.
    expect(read).not.toContain('"Node Type": "Sort"');
  }
  // The task below a place, as a placement reads it: in Pinned, among those in no group, and in
  // the one flat section an app from before groups shows.
  for (const section of [
    { pinned: true },
    { pinned: false, groupId: null },
    { pinned: false },
  ] as const) {
    const below = sectionTasks(
      tx,
      { ownerId: f.userId, ...section },
      { without: f.id("seed"), below: { id: f.id("seed"), orderKey: "000008008" }, limit: 1 },
    );
    const read = await plan(below.compile());
    expect(read).toContain("threads_current_open");
    expect(read).not.toContain('"Node Type": "Sort"');
  }
});
