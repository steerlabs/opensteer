import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDatabase } from "./connection.js";
import { PluginAgentStore } from "./plugin-agent-store.js";
import { seedPrivatePublisher } from "./private-publisher.test-support.js";
import { cloneTestDatabase, type TestDatabase } from "./test-database.test-support.js";

// What widens asks the person present (`widens`), decided under the row the change writes;
// what narrows never calls it.
let clone: TestDatabase;
let db: ReturnType<typeof createDatabase>;
let owner: Awaited<ReturnType<typeof seedPrivatePublisher>>["userId"];
beforeEach(async () => {
  clone = await cloneTestDatabase("host");
  db = createDatabase({ connectionString: clone.url });
  owner = (await seedPrivatePublisher(db)).userId;
});
afterEach(async () => {
  await db.destroy();
  await clone.drop();
});

it("raising what agents may do with a plugin asks; lowering it never does", async () => {
  const settings = new PluginAgentStore(db);
  const widens = vi.fn(async () => undefined);
  // No setting reads `all`: setting it again widens nothing.
  await settings.setAccess(owner, "gmail", "all", widens);
  expect(widens).not.toHaveBeenCalled();
  await settings.setAccess(owner, "gmail", "off", widens);
  expect(widens).not.toHaveBeenCalled();
  await settings.setAccess(owner, "gmail", "all", widens);
  expect(widens).toHaveBeenCalledTimes(1);
  await settings.setAccess(owner, "gmail", "all", widens);
  expect(widens).toHaveBeenCalledTimes(1);

  // A refusal to confirm writes nothing.
  await settings.setAccess(owner, "gmail", "off", widens);
  const refuse = vi.fn(async () => {
    throw new Error("Confirm it’s you to continue.");
  });
  await expect(settings.setAccess(owner, "gmail", "all", refuse)).rejects.toThrow("Confirm");
  expect(await settings.settings(owner)).toEqual([
    expect.objectContaining({ pluginId: "gmail", access: "off" }),
  ]);
});
