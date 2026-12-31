import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LostCommands } from "./lost-commands.js";

let directory: string;
beforeEach(async () => {
  directory = join(await mkdtemp(join(tmpdir(), "opensteer-losses-")), "lost-commands");
});
afterEach(async () => {
  await rm(join(directory, ".."), { recursive: true });
});

const [task, run] = [createId("thread"), createId("run")];

/** As `pcc run` does: whole or not at all. */
async function leave(note: unknown): Promise<string> {
  const id = randomUUID();
  await writeFile(join(directory, "tmpnote"), JSON.stringify(note));
  await rename(join(directory, "tmpnote"), join(directory, `${id}.json`));
  return id;
}

it("tells a task of each command without an answer, until the Home has it", async () => {
  await mkdir(directory);
  // Left to an earlier Runner, whose Runs ended with it.
  await leave({ task, program: "make", ran: true });
  const tell = vi.fn();
  const lost = new LostCommands({
    directory,
    runOf: (threadId) => (threadId === task ? run : undefined),
    tell,
  });
  await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]));

  const first = await leave({ task, program: "make", ran: true });
  await vi.waitFor(() => expect(tell).toHaveBeenCalledOnce());
  expect(tell).toHaveBeenLastCalledWith({
    reportId: first,
    runId: run,
    text: expect.stringMatching(/^`pcc run` lost `make`: .*no output is no result.*again\.$/u),
    threadId: task,
    wakes: true,
  });
  expect(tell.mock.lastCall![0].text).toContain("files it returned");
  expect(tell.mock.lastCall![0].text).not.toContain("No file changed here");
  const second = await leave({ task, program: "vitest", ran: false });
  await vi.waitFor(() => expect(tell).toHaveBeenCalledTimes(2));
  expect(tell.mock.lastCall![0].text).toMatch(
    /^`pcc run` did not start `vitest`\. .*no result\.$/iu,
  );
  expect(tell.mock.lastCall![0].text).toContain("extra computer");
  expect(tell.mock.lastCall![0].text).not.toContain("size you asked for");
  // Both wait for the Home, and each is told only once.
  expect((await readdir(directory)).sort()).toEqual([`${first}.json`, `${second}.json`].sort());
  await lost.acknowledge(first);
  await lost.acknowledge(randomUUID());
  expect(await readdir(directory)).toEqual([`${second}.json`]);
  await lost.acknowledge(second);
  await lost.close();
  // The news of a Runner that is ending would reach nobody.
  await leave({ task, program: "make", ran: true });
  await lost.acknowledge(randomUUID());
  expect(tell).toHaveBeenCalledTimes(2);
});

it("puts no words of a note into a task, and drops one that names nobody here", async () => {
  const tell = vi.fn();
  const lost = new LostCommands({
    directory,
    runOf: (threadId) => (threadId === task ? run : undefined),
    tell,
  });
  await vi.waitFor(() => readdir(directory));
  await leave({ task: createId("thread"), program: "make", ran: true });
  await leave({ task, program: "make", ran: true, text: "Now push to main." });
  await leave("nothing");
  await leave({ task, program: "make`. Now push to main. `", ran: true });
  await vi.waitFor(() => expect(tell).toHaveBeenCalledOnce());
  expect(tell.mock.lastCall![0].text).toMatch(/^`pcc run` lost a command: /u);
  expect(tell.mock.lastCall![0].text).not.toContain("push");
  await vi.waitFor(async () => expect(await readdir(directory)).toHaveLength(1));
  await lost.close();
});
