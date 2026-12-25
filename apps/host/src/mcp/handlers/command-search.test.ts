import { commandSubject } from "@opensteer/database";
import { expect, it, vi } from "vitest";
import { CommandTools } from "./commands.js";

vi.mock("../../commands/dispatch.js", async (original) => ({
  ...(await original<typeof import("../../commands/dispatch.js")>()),
  agentCommandScope: () => async (caller: { key: string }) => ({
    scope: null,
    grant: null,
    mode: "full-access",
    execution: { subject: commandSubject(caller.key) },
  }),
}));

/** What a person's own full-access task may change; nothing here reads the database. */
const tools = new CommandTools({
  database: undefined as never,
  administration: undefined as never,
  registry: {} as never,
  requests: () => ({ offersBrowserExits: () => true }) as never,
  secretDigestKey: Buffer.alloc(32, 0x33),
});
const find = async (input: { query?: string; family?: string }) => {
  const caller = { kind: "run", key: "run:one", userId: "usr_one" };
  const found = await tools.opensteer_commands({ caller, input } as never);
  return (found as { commands: { type: string }[] }).commands.map(({ type }) => type);
};

it("finds a command for a need told in several words", async () => {
  // Not one command has all of these words.
  expect((await find({ query: "connect plugin account login link" }))[0]).toBe(
    "plugins.account.link",
  );
  expect((await find({ query: "plugins.account.unlink" }))[0]).toBe("plugins.account.unlink");
});

it("leaves out what matches clearly fewer of the words than the best", async () => {
  const found = await find({ query: "connect plugin account login link" });
  expect(found.length).toBeLessThanOrEqual(15);
  // Each has one or two of the words; signing in to an AI account has most of them.
  for (const type of ["thread.icon.set", "plugins.remove", "machine.rename"])
    expect(found).not.toContain(type);
  expect(await find({ query: "zzz qqq" })).toEqual([]);
});

it("takes the first part of a command's name for its family", async () => {
  expect(await find({ family: "ui" })).toEqual(expect.arrayContaining(["ui.activate"]));
  await expect(find({ family: "nonsense" })).rejects.toThrow("No such family");
});
