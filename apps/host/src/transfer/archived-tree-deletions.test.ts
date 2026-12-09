import { expect, it } from "vitest";
import { ArchivedTreeDeletions } from "./archived-tree-deletions.js";

const settled = () => new Promise((resolve) => setImmediate(resolve));

it("deletes at once when no export is running", async () => {
  const deletions = new ArchivedTreeDeletions();
  await expect(deletions.delete(async () => "gone")).resolves.toBe("gone");
});

it("defers a deletion until every running export has finished", async () => {
  const deletions = new ArchivedTreeDeletions();
  const first = deletions.hold();
  const second = deletions.hold();
  let deleted = false;
  const deleting = deletions.delete(async () => {
    deleted = true;
  });
  await settled();
  expect(deleted).toBe(false);
  first();
  first();
  await settled();
  expect(deleted).toBe(false);
  second();
  await deleting;
  expect(deleted).toBe(true);
});

it("holds a deletion again for an export that starts before it runs", async () => {
  const deletions = new ArchivedTreeDeletions();
  const release = deletions.hold();
  let deleted = false;
  const deleting = deletions.delete(async () => {
    deleted = true;
  });
  release();
  const again = deletions.hold();
  await settled();
  expect(deleted).toBe(false);
  again();
  await deleting;
  expect(deleted).toBe(true);
});
