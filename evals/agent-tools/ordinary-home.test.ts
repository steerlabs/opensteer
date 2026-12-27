import { expect, it } from "vitest";
import { type EvalCase } from "./cases.js";
import { OrdinaryHome } from "./ordinary-home.js";
import { type TabFixture } from "./tab-fixture.js";

const home = (tasks: unknown[]) =>
  new OrdinaryHome({ tasks } as EvalCase, "self", {} as TabFixture);
const read = (tasks: unknown[], args: Record<string, unknown>) =>
  home(tasks).call("opensteer_task_read", args) as {
    items: { itemId: string }[];
    nextCursor: string | null;
  };

it("reads around a message as the product does", () => {
  const item = (itemId: string, type = "message", status = "published") => ({
    itemId,
    type,
    status,
  });
  const items = [
    item("first"),
    item("edit", "tool", "completed"),
    item("second"),
    item("question", "request.resolved", "fulfilled"),
    item("third"),
  ].map((entry, minute) => ({ ...entry, createdAt: `2026-11-10T08:0${minute}:00Z` }));
  const tasks = [{ task: { id: "self" }, items }];
  const around = (args: Record<string, unknown>) =>
    read(tasks, args).items.map(({ itemId }) => itemId);
  const aroundMessageId = "second";
  expect(around({ aroundMessageId, limit: 3 })).toEqual(["third", "second", "first"]);
  expect(around({ aroundMessageId, limit: 3, view: "activity" })).toEqual([
    "question",
    "second",
    "edit",
  ]);
  expect(around({ aroundMessageId, limit: 1, view: "activity" })).toEqual(["second"]);
  // At either end of the history, the messages of the other side do not take the free places.
  const newest = read(tasks, { aroundMessageId: "third", limit: 3 });
  expect(newest).toMatchObject({ items: [{ itemId: "third" }, { itemId: "second" }] });
  expect(around({ cursor: newest.nextCursor })).toEqual(["first"]);
  expect(around({ aroundMessageId: "first", limit: 3 })).toEqual(["second", "first"]);
  // Nor does a settled question appear on the pages that follow.
  const alone = read(tasks, { aroundMessageId: "third", limit: 2 });
  expect(alone.items).toMatchObject([{ itemId: "third" }]);
  const next = read(tasks, { cursor: alone.nextCursor, limit: 1 });
  expect(next.items).toMatchObject([{ itemId: "second" }]);
  expect(around({ cursor: next.nextCursor })).toEqual(["first"]);
  expect(around({ limit: 2 })).toEqual(["third", "question"]);
  const { nextCursor: cursor } = read(tasks, { aroundMessageId, limit: 1 });
  expect(around({ cursor })).toEqual(["first"]);
  expect(read(tasks, { cursor, view: "activity" })).toMatchObject({ $code: "bad_request" });
  const older = read(tasks, { aroundMessageId, limit: 1, view: "activity" }).nextCursor;
  expect(around({ cursor: older, view: "activity" })).toEqual(["edit", "first"]);
  expect(read(tasks, { cursor: older })).toMatchObject({ $code: "bad_request" });
  for (const missing of ["edit", "nowhere"])
    expect(read(tasks, { aroundMessageId: missing, view: "activity" })).toMatchObject({
      $code: "not_found",
    });
  expect(read([], { aroundMessageId })).toMatchObject({ $code: "not_found" });
});
