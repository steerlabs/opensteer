import { expect, it } from "vitest";
import { startFailure } from "./start-failure.js";

it("says why a migration failed, not only which one", () => {
  const refused = new Error('missing FROM-clause entry for table "old"');
  const failure = new Error("Database migration failed at 0201_example", { cause: refused });

  const words = startFailure(failure);

  expect(words).toContain("Database migration failed at 0201_example");
  // Last, because the desktop shows a person the end of what the Host wrote.
  expect(words.split("\n").at(-1)).toBe(
    'Caused by: Error: missing FROM-clause entry for table "old"',
  );
});

it("ends at an error that names itself as its cause", () => {
  const failure = new Error("loop");
  failure.cause = failure;
  expect(startFailure(failure)).toBe(failure.stack);
});
