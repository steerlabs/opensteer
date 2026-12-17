import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createId,
  HarnessIdSchema,
  ModelSelectionSchema,
  taskGroupLimit,
  type TaskGroupId,
  type ThreadId,
} from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import { createDatabase } from "./connection.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { readPersonalSettings } from "./personal-settings-store.js";
import { readPersonalTaskPage } from "./personal-task-store.js";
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
  const database = createDatabase({ connectionString: clone.url, maxConnections: 4 });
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
  const group = async (name: string) =>
    (await createTaskGroup(database, { ownerId: userId, name })).group.id;
  const names = async () => (await readTaskGroups(database, userId)).map(({ name }) => name);
  let commands = 0;
  const key = () => `command:${++commands}`;
  const file = (threadId: ThreadId, groupId: TaskGroupId | null, idempotencyKey = key()) =>
    setThreadGroup(database, { requestedBy: userId, idempotencyKey, threadId, groupId });
  const place = (
    threadId: ThreadId,
    to: {
      readonly pinned?: boolean;
      readonly after?: ThreadId | null;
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
    make,
    names,
    place,
    published,
    section,
    sequence,
    settingsRevision,
    userId,
  };
}

it("keeps a person's groups in their order, one to a name", async () => {
  const { database, group, names, userId } = await fixture();
  const sales = await group("Sales");
  const hiring = await group("  Hiring \u00a0 plans ");
  const product = await group("Product");
  expect(await names()).toEqual(["Sales", "Hiring plans", "Product"]);
  // Asking for a name they already have is asking for that group.
  expect(await group("SALES")).toBe(sales);
  expect(await names()).toEqual(["Sales", "Hiring plans", "Product"]);

  const move = (groupId: TaskGroupId, after: TaskGroupId | null) =>
    moveTaskGroup(database, { ownerId: userId, groupId, after });
  expect((await move(product, null)).taskGroups.map(({ id }) => id)).toEqual([
    product,
    sales,
    hiring,
  ]);
  await move(product, sales);
  expect(await names()).toEqual(["Sales", "Product", "Hiring plans"]);
  await expect(move(product, createId("taskGroup"))).rejects.toMatchObject({ code: "not_found" });

  const rename = (groupId: TaskGroupId, name: string) =>
    renameTaskGroup(database, { ownerId: userId, groupId, name });
  await expect(rename(product, "sales")).rejects.toMatchObject({
    code: "conflict",
    message: "You already have a group called Sales.",
  });
  // Its own name in another case is a rename like any other.
  expect((await rename(sales, "sales")).taskGroups[0]).toEqual({ id: sales, name: "sales" });
  await expect(rename(sales, "   ")).rejects.toThrow("A group needs a name.");
  await expect(rename(createId("taskGroup"), "Ops")).rejects.toMatchObject({ code: "not_found" });
  expect((await readPersonalSettings(database, userId)).taskGroups).toEqual([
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
      Array.from({ length: taskGroupLimit }, (_, position) => ({
        id: createId("taskGroup"),
        ownerId: userId,
        name: `Group ${position}`,
        position,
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

it("deletes a group and keeps its tasks where they stand, publishing only the groups", async () => {
  const fixed = await fixture();
  const { database, file, group, groupOf, make, names, published, section, userId } = fixed;
  const { sequence, settingsRevision } = fixed;
  const sales = await group("Sales");
  await group("Ops");
  const [a, b, c] = [await make("a"), await make("b"), await make("c")];
  await file(a, sales);
  await file(c, sales);
  const before = await sequence();
  const remove = () => deleteTaskGroup(database, { ownerId: userId, groupId: sales });
  const answer = await remove();
  expect(answer.taskGroups.map(({ name }) => name)).toEqual(["Ops"]);
  expect(await published(before)).toEqual([]);
  // The answer says which settings it is, so a client can tell it from a read before or after it.
  expect(answer.asOfSequence).toBe(await settingsRevision());
  expect(BigInt(answer.asOfSequence)).toBeGreaterThan(BigInt(before));
  expect(await groupOf(a)).toBeNull();
  expect(await groupOf(b)).toBeNull();
  expect(await section(null)).toEqual(["c", "b", "a"]);
  // A retry whose answer was lost finds it gone.
  await remove();
  expect(await names()).toEqual(["Ops"]);
});
