import { ofNoCompany } from "./company.test-support.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareOrderKeys,
  createId,
  HarnessIdSchema,
  ModelSelectionSchema,
  taskGroupLimit,
  taskOrderKeyAt,
  taskOrderKeyMaxLength,
  type TaskGroupId,
  type ThreadId,
} from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import { createDatabase } from "./connection.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { readPersonalSettings } from "./personal-settings-store.js";
import { readPersonalShellSnapshot } from "./snapshot-store.js";
import { decodeTaskCursor, encodeTaskCursor, readPersonalTaskPage } from "./personal-task-store.js";
import { listQuietTasks } from "./quiet-tasks.js";
import { threadPathLinks } from "./store-primitives.js";
import { setThreadDone } from "./task-done.js";
import {
  createTaskGroup,
  deleteTaskGroup,
  moveTaskGroup,
  readTaskGroups,
  renameTaskGroup,
} from "./task-groups.js";
import { placeThread } from "./task-placement.js";
import { cloneTestDatabase } from "./test-database.test-support.js";
import { createThread, setThreadGroup } from "./thread-store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-task-groups-")));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const clone = await cloneTestDatabase("host");
  cleanups.push(clone.drop);
  const database = ofNoCompany(createDatabase({ connectionString: clone.url, maxConnections: 4 }));
  cleanups.push(() => database.destroy());
  const { environmentId, userId } = await seedPersonalFixture(database, directory);
  const harnessInstanceId = createId("harnessInstance");
  await database
    .insertInto("harnessInstances")
    .values({
      id: harnessInstanceId,
      environmentId,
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
  const titles = new Map<ThreadId, string>();
  let lastMade = 0;
  /** Makes a task in a later millisecond than the last, so it lands above it. */
  const make = async (
    title: string,
    extra: { readonly groupId?: TaskGroupId; readonly parentThreadId?: ThreadId } = {},
  ) => {
    await vi.waitUntil(() => Date.now() > lastMade, { interval: 1 });
    const { thread } = await createThread(database, {
      environmentId,
      harnessInstanceId,
      modelSelection: ModelSelectionSchema.parse({
        providerId: "openai",
        modelId: "gpt-5.6-sol",
        options: {},
      }),
      createdBy: userId,
      idempotencyKey: `task:${title}`,
      title,
      ...extra,
    });
    lastMade = Date.parse(thread.createdAt);
    titles.set(thread.id, title);
    return thread.id;
  };
  const group = async (name: string, threadId?: ThreadId) =>
    (await createTaskGroup(database, { ownerId: userId, name, threadId })).group.id;
  const move = (groupId: TaskGroupId, after: ThreadId | TaskGroupId | null, pinned = false) =>
    moveTaskGroup(database, { ownerId: userId, groupId, pinned, after });
  const names = async () => (await readTaskGroups(database, userId)).map(({ name }) => name);
  let commands = 0;
  const key = () => `command:${++commands}`;
  const file = (threadId: ThreadId, groupId: TaskGroupId | null, idempotencyKey = key()) =>
    setThreadGroup(database, { requestedBy: userId, idempotencyKey, threadId, groupId });
  const place = (
    threadId: ThreadId,
    to: {
      readonly pinned?: boolean;
      readonly after?: ThreadId | TaskGroupId | null;
      readonly groupId?: TaskGroupId | null;
    },
  ) =>
    placeThread(database, {
      requestedBy: userId,
      idempotencyKey: key(),
      threadId,
      pinned: to.pinned ?? false,
      after: to.after ?? null,
      ...(to.groupId === undefined ? {} : { groupId: to.groupId }),
    });
  /** One section of the person's open list, as a client draws it. */
  const section = async (groupId: TaskGroupId | null) => {
    const page = await readPersonalTaskPage(database, { viewerId: userId, window: "recent" });
    return page.tasks
      .filter((task) => !task.pinned && task.groupId === groupId)
      .map(({ id }) => titles.get(id));
  };
  /** Pinned, or the rest, as a client draws it: `Sales[c a]` is a group and its tasks. */
  const drawn = async (pinned: boolean) => {
    const { tasks } = await readPersonalTaskPage(database, { viewerId: userId, window: "recent" });
    const groups = (await readTaskGroups(database, userId))
      .filter((group) => group.pinned === pinned)
      .map(({ id, name, orderKey }) => {
        const held = tasks.filter((task) => !task.pinned && task.groupId === id);
        const shown = `${name}[${held.map((task) => titles.get(task.id)).join(" ")}]`;
        return { id, orderKey: orderKey!, shown };
      });
    const loose = tasks
      .filter((task) => task.pinned === pinned && (pinned || task.groupId === null))
      .map(({ id, orderKey }) => ({ id, orderKey, shown: titles.get(id) }));
    return [...loose, ...groups].toSorted(compareOrderKeys).map(({ shown }) => shown);
  };
  const list = () => drawn(false);
  const pins = () => drawn(true);
  const groupOf = async (threadId: ThreadId) =>
    (
      await database
        .selectFrom("threads")
        .select("groupId")
        .where("id", "=", threadId)
        .executeTakeFirstOrThrow()
    ).groupId;
  const sequence = async () =>
    (await database.selectFrom("clientSyncState").select("sequence").executeTakeFirstOrThrow())
      .sequence;
  const settingsRevision = async () =>
    (
      await database
        .selectFrom("clientSyncState")
        .select("resourceRevisions")
        .executeTakeFirstOrThrow()
    ).resourceRevisions.settings ?? "0";
  const published = async (since: string) =>
    (
      await database
        .selectFrom("clientChanges")
        .select(["entityKind", "entityId"])
        .where("scopeKey", "=", "shell")
        .where("sequence", ">", since)
        .orderBy("sequence")
        .execute()
    ).map(
      ({ entityKind, entityId }) => `${entityKind}:${titles.get(entityId as ThreadId) ?? entityId}`,
    );
  return {
    database,
    file,
    group,
    groupOf,
    key,
    list,
    make,
    move,
    names,
    pins,
    place,
    published,
    section,
    sequence,
    settingsRevision,
    userId,
  };
}

it("pages just the group members past the Home's first settled tasks", async () => {
  const { database, userId, make, group, file } = await fixture();
  const sales = await group("Sales");
  const first = await make("Older");
  const second = await make("Newer");
  for (let i = 0; i < 28; i++) await make(`Loose ${i}`);
  const shell = async () => {
    const cut = await readPersonalShellSnapshot(database, { viewerId: userId });
    if (cut.kind !== "snapshot") throw new Error("Expected a shell snapshot");
    return cut.snapshot;
  };
  expect((await shell()).groupedNextBefore).toBeNull();
  await file(first, sales);
  await file(second, sales);
  const cut = await shell();
  expect(cut.nextBefore).not.toBeNull();
  const page = (cursor: string) =>
    readPersonalTaskPage(database, {
      viewerId: userId,
      window: "recent",
      limit: 1,
      before: decodeTaskCursor(cursor, "recent"),
    });
  let loose = await page(cut.ungroupedNextBefore!);
  const rest = loose.tasks.map((t) => t.id);
  while (loose.nextBefore) {
    loose = await page(encodeTaskCursor(loose.nextBefore));
    rest.push(...loose.tasks.map((t) => t.id));
  }
  expect(rest).not.toContain(first);
  expect(rest).not.toContain(second);
  expect(rest.length).toBeGreaterThan(0);
  const a = await page(cut.groupedNextBefore!);
  expect(a.tasks.map(({ id }) => id)).toEqual([second]);
  const b = await page(encodeTaskCursor(a.nextBefore!));
  expect(b.tasks.map(({ id }) => id)).toEqual([first]);
  expect(b.hasMore).toBe(false);
  expect((await page(cut.nextBefore!)).tasks[0]?.groupId).toBeNull();
});

it("keeps a person's groups in their order, one to a name", async () => {
  const { database, group, move, names, userId } = await fixture();
  const product = await group("Product");
  const hiring = await group("  Hiring \u00a0 plans ");
  const sales = await group("Sales");
  // Each is made at the top, as a task is.
  expect(await names()).toEqual(["Sales", "Hiring plans", "Product"]);
  // Asking for a name they already have is asking for that group.
  expect(await group("SALES")).toBe(sales);
  expect(await names()).toEqual(["Sales", "Hiring plans", "Product"]);

  expect((await move(product, null)).taskGroups.map(({ id }) => id)).toEqual([
    product,
    sales,
    hiring,
  ]);
  await move(product, sales);
  expect(await names()).toEqual(["Sales", "Product", "Hiring plans"]);
  await expect(move(product, createId("taskGroup"))).rejects.toMatchObject({
    code: "conflict",
    message: "Your list changed: that group is no longer in your list.",
    retryable: true,
  });
  await expect(move(createId("taskGroup"), null)).rejects.toMatchObject({ code: "not_found" });
  await expect(move(product, product)).rejects.toMatchObject({ code: "bad_request" });

  const rename = (groupId: TaskGroupId, name: string) =>
    renameTaskGroup(database, { ownerId: userId, groupId, name });
  await expect(rename(product, "sales")).rejects.toMatchObject({
    code: "conflict",
    message: "You already have a group called Sales.",
  });
  // Its own name in another case is a rename like any other.
  expect((await rename(sales, "sales")).taskGroups[0]).toMatchObject({ id: sales, name: "sales" });
  await expect(rename(sales, "   ")).rejects.toThrow("A group needs a name.");
  await expect(rename(createId("taskGroup"), "Ops")).rejects.toMatchObject({ code: "not_found" });
  expect((await readPersonalSettings(database, userId)).taskGroups).toMatchObject([
    { id: sales, name: "sales" },
    { id: product, name: "Product" },
    { id: hiring, name: "Hiring plans" },
  ]);
});

it("stops at the most groups a person can have", async () => {
  const { database, group, userId } = await fixture();
  await database
    .insertInto("taskGroups")
    .values(
      Array.from({ length: taskGroupLimit }, (_, index) => ({
        id: createId("taskGroup"),
        ownerId: userId,
        name: `Group ${index}`,
        orderKey: taskOrderKeyAt(index),
      })),
    )
    .execute();
  await expect(group("One more")).rejects.toMatchObject({ code: "conflict" });
  await group("group 7");
});

it("files a task in a group without moving it in the person's order", async () => {
  const { file, group, groupOf, key, make, place, published, section, sequence } = await fixture();
  const sales = await group("Sales");
  const [a, b, c] = [await make("a"), await make("b"), await make("c")];
  await file(a, sales);
  const before = await sequence();
  const again = key();
  const { thread } = await file(c, sales, again);
  expect(thread.groupId).toBe(sales);
  expect(await published(before)).toEqual(["task:c"]);
  expect(await section(sales)).toEqual(["c", "a"]);
  expect(await section(null)).toEqual(["b"]);

  // A replay, or asking for the group it is in, publishes nothing.
  const filed = await sequence();
  expect((await file(c, sales, again)).thread.groupId).toBe(sales);
  await file(c, sales);
  expect(await published(filed)).toEqual([]);
  await expect(file(c, null, again)).rejects.toMatchObject({ code: "conflict" });
  await expect(file(b, createId("taskGroup"))).rejects.toMatchObject({ code: "not_found" });

  // Pinned is above every group, and the task goes back to its own.
  await place(c, { pinned: true });
  expect(await groupOf(c)).toBe(sales);
  expect(await section(sales)).toEqual(["a"]);
  await place(c, { pinned: false });
  expect(await section(sales)).toEqual(["c", "a"]);
  await file(c, null);
  expect(await section(null)).toEqual(["c", "b"]);
});

it("keeps a Done task's group for when it is reopened", async () => {
  const { database, file, group, groupOf, key, make, section, userId } = await fixture();
  const sales = await group("Sales");
  const task = await make("a", { groupId: sales });
  expect(await section(sales)).toEqual(["a"]);
  const done = (isDone: boolean) =>
    setThreadDone(database, threadPathLinks, {
      threadId: task,
      requestedBy: userId,
      idempotencyKey: key(),
      done: isDone,
    });
  await done(true);
  expect(await section(sales)).toEqual([]);
  expect(await groupOf(task)).toBe(sales);
  const ops = await group("Ops");
  await file(task, ops);
  await done(false);
  expect(await section(ops)).toEqual(["a"]);
});

it("places a task in a group where its person puts it", async () => {
  const { group, make, place, section } = await fixture();
  const sales = await group("Sales");
  const [a, b, c, d] = [await make("a"), await make("b"), await make("c"), await make("d")];
  await place(a, { groupId: sales });
  await place(d, { after: a, groupId: sales });
  await place(c, { after: a, groupId: sales });
  expect(await section(sales)).toEqual(["a", "c", "d"]);
  expect(await section(null)).toEqual(["b"]);
  // The place it goes below is in the group it goes in, so a stale list is refused.
  await expect(place(b, { after: a, groupId: null })).rejects.toMatchObject({
    code: "conflict",
    retryable: true,
  });
  await expect(place(a, { after: b, groupId: sales })).rejects.toMatchObject({ code: "conflict" });
  // An app from before groups names none, and the task keeps its own.
  await place(d, { after: null });
  expect(await section(sales)).toEqual(["d", "a", "c"]);
  // Leaving a group for where it already stands in the order writes only the group.
  const { thread } = await place(d, { after: null, groupId: null });
  expect(thread.groupId).toBeNull();
  expect(await section(null)).toEqual(["d", "b"]);
});

it("starts a task in a group, and refuses one for work inside a task", async () => {
  const { file, group, groupOf, make } = await fixture();
  const sales = await group("Sales");
  const task = await make("a", { groupId: sales });
  expect(await groupOf(task)).toBe(sales);
  const refused = { code: "bad_request" };
  await expect(make("b", { groupId: sales, parentThreadId: task })).rejects.toMatchObject(refused);
  const nested = await make("c", { parentThreadId: task });
  await expect(file(nested, sales)).rejects.toMatchObject(refused);
  await expect(make("d", { groupId: createId("taskGroup") })).rejects.toMatchObject({
    code: "not_found",
  });
});

it("stands a group in the person's list among their tasks, and moves it with the tasks it holds", async () => {
  const { group, list, make, move, place, published, sequence } = await fixture();
  const [a, b] = [await make("a"), await make("b")];
  const sales = await group("Sales");
  const [c, d] = [await make("c"), await make("d", { groupId: sales })];
  // A task made later lands above it; one made in it lands inside.
  expect(await list()).toEqual(["c", "Sales[d]", "b", "a"]);

  const before = await sequence();
  await move(sales, b);
  expect(await list()).toEqual(["c", "b", "Sales[d]", "a"]);
  // It moves alone: its tasks stand inside it, so none of them is written.
  expect(await published(before)).toEqual([]);
  await move(sales, null);
  expect(await list()).toEqual(["Sales[d]", "c", "b", "a"]);

  // A task goes directly below a group, among the others, or into it.
  await place(a, { after: sales, groupId: null });
  expect(await list()).toEqual(["Sales[d]", "a", "c", "b"]);
  await place(c, { after: d, groupId: sales });
  expect(await list()).toEqual(["Sales[d c]", "a", "b"]);
  await place(d, { after: sales, groupId: null });
  expect(await list()).toEqual(["Sales[c]", "d", "a", "b"]);
  // Only a row of the list itself is one a group can go below.
  await expect(move(sales, c)).rejects.toMatchObject({
    code: "conflict",
    message: "Your list changed: that task is no longer in your list.",
  });
  await place(b, { pinned: true });
  await expect(move(sales, b)).rejects.toMatchObject({ code: "conflict" });
  await expect(place(a, { after: sales, groupId: sales })).rejects.toMatchObject({
    code: "conflict",
  });
});

it("makes a group where the task it is made from stands, holding it", async () => {
  const fixed = await fixture();
  const { database, group, groupOf, key, list, make, pins, place, published, userId } = fixed;
  const { sequence } = fixed;
  const [a, b, c, d] = [await make("a"), await make("b"), await make("c"), await make("d")];
  const before = await sequence();
  const sales = await group("Sales", b);
  expect(await list()).toEqual(["d", "c", "Sales[b]", "a"]);
  expect(await published(before)).toEqual(["task:b"]);
  // A retry whose answer was lost finds it made, and the task in it.
  const made = await sequence();
  expect(await group("sales", b)).toBe(sales);
  expect(await published(made)).toEqual([]);

  // From a task in a group: directly below that group, as groups hold tasks only.
  // The task takes its group's key, so an app that hears of it first draws it there.
  const keyed = async (threadId: ThreadId, groupId: TaskGroupId) => {
    const task = await database
      .selectFrom("threads")
      .select("orderKey")
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    const made = await database
      .selectFrom("taskGroups")
      .select("orderKey")
      .where("id", "=", groupId)
      .executeTakeFirstOrThrow();
    return task.orderKey === made.orderKey;
  };
  expect(await keyed(b, sales)).toBe(true);
  await place(c, { after: b, groupId: sales });
  const hiring = await group("Hiring", b);
  expect(await list()).toEqual(["d", "Sales[c]", "Hiring[b]", "a"]);
  expect(await keyed(b, hiring)).toBe(true);
  // From a Pinned task: its place in Pinned, whatever group it keeps for when it is unpinned.
  await place(a, { pinned: true, groupId: sales });
  const p = await make("p");
  await place(p, { pinned: true });
  expect(await pins()).toEqual(["p", "a"]);
  const ops = await group("Ops", a);
  expect(await keyed(a, ops)).toBe(true);
  expect(await pins()).toEqual(["p", "Ops[a]"]);
  expect(await list()).toEqual(["d", "Sales[c]", "Hiring[b]"]);
  // From a task in a pinned group: directly below that group, in Pinned too.
  await place(p, { groupId: ops, after: a });
  await group("Legal", p);
  expect(await pins()).toEqual(["Ops[a]", "Legal[p]"]);
  // A name already theirs is that group, and the task goes to its top.
  await group("SALES", d);
  expect(await list()).toEqual(["Sales[d c]", "Hiring[b]"]);

  await setThreadDone(database, threadPathLinks, {
    threadId: d,
    requestedBy: userId,
    idempotencyKey: key(),
    done: true,
  });
  await expect(group("Later", d)).rejects.toMatchObject({ code: "conflict" });
  await expect(group("Later", createId("thread"))).rejects.toMatchObject({ code: "not_found" });
  expect(await groupOf(d)).toBe(sales);
  expect(await list()).toEqual(["Sales[c]", "Hiring[b]"]);
});

it("pins a group among the pinned tasks, in one order, and takes it out to the top of the rest", async () => {
  const fixed = await fixture();
  const { database, file, group, groupOf, list, make, move, names, pins, place } = fixed;
  const { published, sequence, settingsRevision, userId } = fixed;
  const [a, b, c, p, q] = [
    await make("a"),
    await make("b"),
    await make("c"),
    await make("p"),
    await make("q"),
  ];
  const [sales, ops] = [await group("Sales"), await group("Ops")];
  await file(a, sales);
  await place(q, { pinned: true });
  await place(p, { pinned: true });
  expect(await pins()).toEqual(["p", "q"]);

  // It goes above, between or below the tasks pinned there, and writes no task: pinning a group
  // pins none of what it holds.
  const before = await sequence();
  const { taskGroups } = await move(sales, p, true);
  expect(taskGroups.map(({ name, pinned }) => [name, pinned])).toEqual([
    ["Sales", true],
    ["Ops", false],
  ]);
  expect(await pins()).toEqual(["p", "Sales[a]", "q"]);
  expect(await list()).toEqual(["Ops[]", "c", "b"]);
  expect(await published(before)).toEqual([]);
  expect(BigInt(await settingsRevision())).toBeGreaterThan(BigInt(before));
  await move(ops, sales, true);
  expect(await pins()).toEqual(["p", "Sales[a]", "Ops[]", "q"]);
  await move(sales, null, true);
  expect(await pins()).toEqual(["Sales[a]", "p", "Ops[]", "q"]);
  expect(await names()).toEqual(["Sales", "Ops"]);

  // A task goes in it, or beside it: pinned itself there, as nothing else is.
  await place(c, { groupId: sales, after: a });
  await place(b, { pinned: true, after: sales });
  expect(await pins()).toEqual(["Sales[a c]", "b", "p", "Ops[]", "q"]);
  const fresh = await make("fresh", { groupId: sales });
  expect(await pins()).toEqual(["Sales[fresh a c]", "b", "p", "Ops[]", "q"]);
  // A task pinned out of it keeps it as its group, and stands above it until unpinned.
  await place(a, { pinned: true });
  expect(await pins()).toEqual(["a", "Sales[fresh c]", "b", "p", "Ops[]", "q"]);
  expect(await groupOf(a)).toBe(sales);
  await place(a, { pinned: false });
  expect(await pins()).toEqual(["Sales[a fresh c]", "b", "p", "Ops[]", "q"]);

  // What it goes below is in the section it goes to, so a stale list is refused.
  await expect(move(ops, sales)).rejects.toMatchObject({
    code: "conflict",
    message: "Your list changed: that group is no longer in your list.",
    retryable: true,
  });
  await expect(move(ops, fresh, true)).rejects.toMatchObject({
    code: "conflict",
    message: "Your list changed: that task is no longer pinned.",
  });
  await expect(place(q, { after: sales, groupId: null })).rejects.toMatchObject({
    code: "conflict",
  });

  // Out of Pinned it stands above everything else there, as an unpinned task does.
  await place(q, { groupId: null });
  await move(sales, null);
  expect(await pins()).toEqual(["b", "p", "Ops[]"]);
  expect(await list()).toEqual(["Sales[a fresh c]", "q"]);
  // Where it already stands, it keeps its key.
  const standing = async () => (await readTaskGroups(database, userId))[0]!.orderKey;
  const key = await standing();
  await move(ops, p, true);
  expect(await standing()).toBe(key);
});

it("counts a pinned group's tasks as quiet like any group's", async () => {
  const { database, file, group, make, move, place } = await fixture();
  await database.updateTable("personalSettings").set({ quietTaskDays: 1 }).execute();
  const sales = await group("Sales");
  const [inside, pinned] = [await make("in"), await make("p")];
  await file(inside, sales);
  await move(sales, null, true);
  await place(pinned, { pinned: true });
  const quiet = await listQuietTasks(database, {
    now: new Date(Date.now() + 3 * 86_400_000),
    limit: 10,
  });
  expect(quiet.map(({ threadId }) => threadId)).toEqual([inside]);
});

it("gives tasks and groups fresh keys together when a place has none left", async () => {
  const { database, group, list, make, move, place, sequence, published, settingsRevision } =
    await fixture();
  const [a, b] = [await make("a"), await make("b")];
  const [sales, ops] = [await group("Sales"), await group("Ops")];
  const inside = await make("in", { groupId: sales });
  await move(sales, b);
  // A task and a group whose keys many placements into one gap have grown to the longest stored.
  const long = (last: string) => `1${"0".repeat(taskOrderKeyMaxLength - 2)}${last}`;
  await database
    .updateTable("threads")
    .set({ orderKey: long("1") })
    .where("id", "=", b)
    .execute();
  await database
    .updateTable("taskGroups")
    .set({ orderKey: long("2") })
    .where("id", "=", sales)
    .execute();
  expect(await list()).toEqual(["b", "Sales[in]", "Ops[]", "a"]);
  const before = await sequence();
  await place(a, { after: b, groupId: null });
  expect(await list()).toEqual(["b", "a", "Sales[in]", "Ops[]"]);
  // The groups it wrote reach clients with the settings; a group's own tasks have their own order.
  expect(await published(before)).not.toContain("task:in");
  expect(BigInt(await settingsRevision())).toBeGreaterThan(BigInt(before));
  await move(ops, b);
  expect(await list()).toEqual(["b", "Ops[]", "a", "Sales[in]"]);
  expect(inside).toBeDefined();
});

it("deletes a group and leaves its open tasks where it stood, in their order", async () => {
  const fixed = await fixture();
  const { database, file, group, groupOf, list, make, move, names, pins, place } = fixed;
  const { published, sequence, settingsRevision, userId } = fixed;
  const [a, b, c, d, e] = [
    await make("a"),
    await make("b"),
    await make("c"),
    await make("d"),
    await make("e"),
  ];
  const sales = await group("Sales");
  await group("Ops");
  for (const task of [a, c, e]) await file(task, sales);
  await place(a, { after: e, groupId: sales });
  await move(sales, d);
  const pinned = await make("p", { groupId: sales });
  await place(pinned, { pinned: true });
  expect(await list()).toEqual(["Ops[]", "d", "Sales[e a c]", "b"]);
  const before = await sequence();
  const remove = () => deleteTaskGroup(database, { ownerId: userId, groupId: sales });
  const answer = await remove();
  expect(answer.taskGroups.map(({ name }) => name)).toEqual(["Ops"]);
  expect(await list()).toEqual(["Ops[]", "d", "e", "a", "c", "b"]);
  // Pinned stands elsewhere, so nothing about its row changes.
  expect((await published(before)).toSorted()).toEqual(["task:a", "task:c", "task:e"]);
  expect(await groupOf(pinned)).toBeNull();
  // The answer says which settings it is, so a client can tell it from a read before or after it.
  expect(answer.asOfSequence).toBe(await settingsRevision());
  expect(BigInt(answer.asOfSequence)).toBeGreaterThan(BigInt(before));
  // Pinned, it leaves them at the top of the rest: its person pinned the group, not its tasks.
  const ops = (await readTaskGroups(database, userId))[0]!.id;
  for (const task of [a, c, e]) await place(task, { groupId: ops });
  await move(ops, pinned, true);
  expect(await pins()).toEqual(["p", "Ops[e c a]"]);
  expect(await list()).toEqual(["d", "b"]);
  await deleteTaskGroup(database, { ownerId: userId, groupId: ops });
  expect(await pins()).toEqual(["p"]);
  expect(await list()).toEqual(["e", "c", "a", "d", "b"]);
  // A task made after still lands above them.
  await make("new");
  expect(await list()).toEqual(["new", "e", "c", "a", "d", "b"]);
  // A retry whose answer was lost finds it gone.
  const gone = await sequence();
  await remove();
  expect(await names()).toEqual([]);
  expect(await published(gone)).toEqual([]);
  expect(b).toBeDefined();
});

it("deletes a pinned group cleanly in lock order even when ungrouping respaces another group", async () => {
  const { database, file, group, list, make, move, pins, userId } = await fixture();
  const a = await make("a");
  await make("b");
  const [first, second] = [await group("First"), await group("Second")].toSorted() as [
    TaskGroupId,
    TaskGroupId,
  ];
  const label = async (id: TaskGroupId) =>
    (
      await database
        .selectFrom("taskGroups")
        .select("name")
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).name;
  const [firstName, secondName] = [await label(first), await label(second)];
  // `first` has the lower primary key and is deleted while `second` is respaced in the same
  // transaction; lock order requires locking `task_groups` rows in ascending primary-key order.
  await file(a, first);
  await move(first, null, true);
  const minKey = `${"0".repeat(taskOrderKeyMaxLength - 1)}1`;
  await database
    .updateTable("taskGroups")
    .set({ orderKey: minKey })
    .where("id", "=", second)
    .execute();
  expect(await pins()).toEqual([`${firstName}[a]`]);

  await deleteTaskGroup(database, { ownerId: userId, groupId: first });

  expect((await readTaskGroups(database, userId)).map(({ id }) => id)).toEqual([second]);
  expect(await pins()).toEqual([]);
  expect(await list()).toEqual(["a", `${secondName}[]`, "b"]);
});
