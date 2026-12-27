import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { KeptUnits } from "./kept-units.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "opensteer-kept-units-"));
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(directory, { recursive: true });
});

const [first, second] = [createId("thread"), createId("thread")];
const run = createId("run");
type Units = { name: string; threadId: typeof first }[];

function runner(machineBootId: string, running: { units: Units | undefined }) {
  const tell = vi.fn();
  const list = vi.fn(async () => running.units);
  const kept = new KeptUnits({
    file: join(directory, "kept-units.json"),
    background: { tell },
    machineBootId,
    list,
  });
  return { kept, list, tell };
}

it("tells each task what a restart of the computer ended, until the Home has it", async () => {
  const running: { units: Units | undefined } = {
    units: [
      { name: "build.service", threadId: first },
      { name: "sync.service", threadId: first },
      { name: "of-nobody-here.service", threadId: second },
    ],
  };
  const before = runner("one", running);
  // Many Runs can end at once. One look answers them all.
  for (let runs = 0; runs < 50; runs++) before.kept.look(first, run);
  await before.kept.close();
  expect(before.list).toHaveBeenCalledOnce();
  expect(before.tell).not.toHaveBeenCalled();

  // Only the Runner starts again: they still run.
  const updated = runner("one", running);
  updated.kept.look(second, createId("run"));
  await updated.kept.close();
  expect(updated.tell).not.toHaveBeenCalled();

  const restarted = runner("two", { units: [] });
  await restarted.kept.close();
  expect(restarted.tell).toHaveBeenCalledTimes(2);
  expect(restarted.tell).toHaveBeenCalledWith(
    {
      reportId: expect.any(String),
      runId: run,
      threadId: first,
      text: "This computer was started again. No longer running:\n- build.service\n- sync.service",
      wakes: false,
    },
    true,
  );

  // Not acknowledged, both are told again, as the same reports. Then one is.
  const again = runner("two", { units: [] });
  await again.kept.close();
  expect(again.tell.mock.calls).toEqual(restarted.tell.mock.calls);
  await again.kept.acknowledge(again.tell.mock.calls[0]![0].reportId);
  const last = runner("three", { units: [] });
  await last.kept.close();
  expect(last.tell.mock.calls).toEqual([restarted.tell.mock.calls[1]]);
});

it("forgets a unit only after two looks without it, and none for a look without an answer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const running: { units: Units | undefined } = {
    units: [{ name: "build.service", threadId: first }],
  };
  const { kept } = runner("one", running);
  kept.look(first, run);
  await vi.advanceTimersByTimeAsync(2_000);
  const noted = async () =>
    JSON.parse(await readFile(join(directory, "kept-units.json"), "utf8")).units;
  await vi.waitFor(async () => expect(await noted()).toHaveLength(1));
  running.units = undefined;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await noted()).toEqual([{ name: "build.service", runId: run, threadId: first }]);
  // The computer goes down: the unit has ended, and this Runner looks once more.
  running.units = [];
  kept.look(first, run);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(await noted()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(async () => expect(await noted()).toEqual([]));
  // Nothing is left to look after.
  expect(vi.getTimerCount()).toBe(0);
  await kept.close();

  const restarted = runner("two", { units: [] });
  await restarted.kept.close();
  expect(restarted.tell).not.toHaveBeenCalled();
});

it("looks again after a first look without an answer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const running: { units: Units | undefined } = { units: undefined };
  const { kept, list } = runner("one", running);
  kept.look(first, run);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
  running.units = [{ name: "build.service", threadId: first }];
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
  await vi.advanceTimersByTimeAsync(60_000);
  const noted = async () =>
    JSON.parse(await readFile(join(directory, "kept-units.json"), "utf8")).units;
  await vi.waitFor(async () =>
    expect(await noted()).toEqual([{ name: "build.service", runId: run, threadId: first }]),
  );
  await kept.close();
});

it("tells a loss that it cannot note, and the next Runner tells the same", async () => {
  const before = runner("one", { units: [{ name: "build.service", threadId: first }] });
  before.kept.look(first, run);
  await before.kept.close();
  // Nothing can be written there now.
  await mkdir(join(directory, "kept-units.json.new"));
  const restarted = runner("two", { units: [] });
  await restarted.kept.close();
  const again = runner("two", { units: [] });
  await again.kept.close();
  expect(restarted.tell).toHaveBeenCalledOnce();
  expect(z.uuid().safeParse(restarted.tell.mock.calls[0]![0].reportId).success).toBe(true);
  expect(again.tell.mock.calls).toEqual(restarted.tell.mock.calls);
});

it("starts empty after a note it cannot read", async () => {
  await writeFile(join(directory, "kept-units.json"), "{");
  const { kept, tell } = runner("one", { units: [{ name: "build.service", threadId: first }] });
  kept.look(first, run);
  await kept.close();
  expect(tell).not.toHaveBeenCalled();
});
