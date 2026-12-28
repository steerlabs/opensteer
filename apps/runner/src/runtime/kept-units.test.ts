import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createId } from "@opensteer/core";
import { keptServicesMaxItems } from "@opensteer/protocol";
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

it("sends the Home the whole list whenever it changes, and all of it to a new connection", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const site = { name: "site.service", threadId: first, label: "node in ~/site, port 3000" };
  const running: { units: Units | undefined } = { units: [site] };
  const send = vi.fn();
  const kept = new KeptUnits({
    file: join(directory, "kept-units.json"),
    background: { tell: vi.fn() },
    machineBootId: "one",
    list: async () => running.units,
    send,
  });
  // Nobody has looked yet, and the Home may still hold what ran before this Runner.
  kept.replay();
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send).toHaveBeenLastCalledWith({ services: [site] });
  await kept.lookNow(first, run);
  expect(send).toHaveBeenLastCalledWith({ services: [{ ...site, runId: run }] });
  await vi.advanceTimersByTimeAsync(60_000);
  await kept.lookNow(first, run);
  expect(send).toHaveBeenCalledTimes(2);
  // A look without an answer says nothing about what runs.
  running.units = undefined;
  await kept.lookNow(first, run);
  expect(send).toHaveBeenCalledTimes(2);
  kept.replay();
  expect(send).toHaveBeenCalledTimes(3);
  running.units = [];
  await kept.lookNow(first, run);
  expect(send).toHaveBeenLastCalledWith({ services: [] });
  await kept.close();
});

it("ends the named service of that task alone, and calls it ended only once it is gone", async () => {
  const site = { name: "site.service", threadId: first, label: "node in ~/site" };
  const other = { name: "site.service", threadId: second };
  const running: { units: (typeof site | typeof other)[] | undefined } = { units: [site, other] };
  const send = vi.fn();
  const tell = vi.fn();
  const end = vi.fn(async (): Promise<unknown> => undefined);
  const options = {
    file: join(directory, "kept-units.json"),
    background: { tell },
    list: async () => running.units,
    end,
    send,
  };
  const kept = new KeptUnits({ ...options, machineBootId: "one" });
  await kept.lookNow(first, run);
  await kept.stop(first, "never-there.service");
  expect(end).not.toHaveBeenCalled();
  send.mockClear();

  // It would not end. The Home is not told so at once, or it would ask again without a pause.
  end.mockRejectedValueOnce(new Error("timeout"));
  await kept.stop(first, "site.service");
  expect(send).not.toHaveBeenCalled();
  expect(tell).not.toHaveBeenCalled();
  await kept.lookNow(first, run);
  expect(send).toHaveBeenCalledOnce();

  end.mockImplementationOnce(async () => {
    running.units = [other];
  });
  await kept.stop(first, "site.service");
  expect(end).toHaveBeenLastCalledWith("site.service", expect.any(AbortSignal));
  expect(send).toHaveBeenLastCalledWith({ services: [{ ...other, label: "site.service" }] });
  expect(tell).toHaveBeenCalledExactlyOnceWith({
    reportId: expect.any(String),
    runId: run,
    threadId: first,
    text: "Stopped.\n- node in ~/site",
    wakes: false,
  });
  await kept.close();

  // It ended on purpose, so a restart of the computer is not said to have ended it.
  const restarted = new KeptUnits({ ...options, list: async () => [], machineBootId: "two" });
  await restarted.close();
  expect(tell).toHaveBeenCalledOnce();
});

it("books a service on the Run that set it up, whenever it is found, and one set up anew on its own", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const [agents, persons] = [createId("run"), createId("run")];
  const running: { units: Units | undefined } = { units: [] };
  const send = vi.fn();
  const kept = new KeptUnits({
    file: join(directory, "kept-units.json"),
    background: { tell: vi.fn() },
    machineBootId: "one",
    list: async () => running.units,
    send,
  });
  const runs = () =>
    (send.mock.lastCall![0] as { services: { name: string; runId: string }[] }).services.map(
      ({ name, runId }) => [name, runId],
    );
  kept.began(first, agents);
  running.units = [{ name: "site.service", threadId: first }];
  kept.look(first, agents);
  // The person writes on, and has an answer, before anybody has looked. What is found then is still
  // the Run's before.
  kept.began(first, persons);
  kept.look(first, persons);
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(runs()).toEqual([["site.service", agents]]);
  // Another task's look finds what the person's Run has just set up, long before that Run ends.
  running.units = [...running.units, { name: "mine.service", threadId: first }];
  await kept.lookNow(second, createId("run"));
  expect(runs()).toEqual([
    ["site.service", agents],
    ["mine.service", persons],
  ]);
  // The first one ends, and the person sets up another one of its name.
  running.units = [{ name: "mine.service", threadId: first }];
  await kept.lookNow(first, persons);
  running.units = [{ name: "site.service", threadId: first }, ...running.units];
  await kept.lookNow(first, persons);
  expect(runs()).toEqual([
    ["site.service", persons],
    ["mine.service", persons],
  ]);
  await kept.close();
  // A later Runner still says when that Run began, for a Home restored from before it.
  const list = send.mock.lastCall![0] as { services: { since: string }[] };
  expect(z.iso.datetime().safeParse(list.services[0]!.since).success).toBe(true);
  const updated = new KeptUnits({
    file: join(directory, "kept-units.json"),
    background: { tell: vi.fn() },
    machineBootId: "one",
    list: async () => running.units,
    send,
  });
  send.mockClear();
  updated.replay();
  await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(list));
  await updated.close();
});

it("looks once for all Runs that end together, and once more for what ends meanwhile", async () => {
  const units: Units = [{ name: "site.service", threadId: first }];
  const { kept, list } = runner("one", { units });
  const looks = Array.from({ length: 50 }, () => kept.lookNow(first, run));
  await Promise.all(looks);
  expect(list).toHaveBeenCalledOnce();
  const slow = Promise.withResolvers<Units>();
  list.mockReturnValueOnce(slow.promise);
  const begun = kept.lookNow(first, run);
  await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  const after = [kept.lookNow(second, run), kept.lookNow(first, run)];
  slow.resolve(units);
  await Promise.all([begun, ...after]);
  expect(list).toHaveBeenCalledTimes(3);
  await kept.close();
});

it("says that there are more services than its list holds, and waits for none as it closes", async () => {
  const units = Array.from({ length: keptServicesMaxItems + 1 }, (_, n) => ({
    name: `job-${n}.service`,
    threadId: first,
  }));
  const send = vi.fn();
  const end = vi.fn(
    (_name: string, until: AbortSignal) =>
      new Promise((_, reject) => until.addEventListener("abort", () => reject(until.reason))),
  );
  const kept = new KeptUnits({
    file: join(directory, "kept-units.json"),
    background: { tell: vi.fn() },
    machineBootId: "one",
    list: async () => units,
    end,
    send,
  });
  await kept.lookNow(first, run);
  const list = send.mock.lastCall![0] as { services: unknown[]; more?: true };
  expect(list.services).toHaveLength(keptServicesMaxItems);
  expect(list.more).toBe(true);
  void kept.stop(first, "job-0.service");
  await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
  await kept.close();
});
