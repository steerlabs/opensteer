import { createId, runBackgroundMaxMs } from "@opensteer/core";
import { backgroundWorkMaxItems, type RunnerOperationalReport } from "@opensteer/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { BackgroundWork } from "./background-work.js";

function setup(connection = { online: true }) {
  vi.useFakeTimers();
  const binding = { threadId: createId("thread"), runId: createId("run") };
  const sent: RunnerOperationalReport[] = [];
  const tracker = new BackgroundWork((report) => {
    if (!connection.online) return undefined;
    sent.push(report);
    return Promise.resolve();
  });
  const publish = tracker.bind("scope", binding, (text) => text.replaceAll("private", "hidden"));
  const running = { id: "one", kind: "command", type: "running", label: "serve private" } as const;
  publish(running);
  const lists = () => sent.filter((message) => message.type === "runner.background-work");
  const reports = () => sent.filter((message) => message.type === "runner.background-report");
  return { tracker, sent, lists, reports, publish, running, binding };
}

afterEach(() => vi.useRealTimers());

it("lists what runs, keeps its output here and replays the list to a restarted Home", () => {
  const { tracker, lists, publish, running, binding } = setup();
  expect(lists()).toEqual([
    {
      type: "runner.background-work",
      threadId: binding.threadId,
      sequence: 1,
      items: [{ id: "one", kind: "command", label: "serve hidden" }],
    },
  ]);
  publish({ ...running, output: "private" });
  publish({ ...running, output: "🐱".repeat(2000) });
  publish(running);
  expect(lists()).toHaveLength(1);
  expect(tracker.read(binding.threadId)).toEqual([{ id: "one", text: "🐱".repeat(1024) }]);
  expect(tracker.read(createId("thread"))).toEqual([]);
  vi.advanceTimersByTime(12 * 3_600_000);
  tracker.replay();
  expect(lists()[1]).toEqual(lists()[0]);
  publish({ ...running, label: "serve again" });
  expect(lists().at(-1)).toMatchObject({ sequence: 2, items: [{ label: "serve again" }] });
  tracker.close();
});

it("wakes its task once, until the Home has it", () => {
  const { tracker, lists, reports, publish, binding } = setup();
  const end = { type: "ended", id: "one", outcome: "completed", wake: "done private" } as const;
  publish(end);
  publish(end);
  expect(lists().at(-1)).toMatchObject({ items: [] });
  expect(reports()).toMatchObject([{ ...binding, text: "done hidden", wakes: true }]);
  vi.advanceTimersByTime(5000);
  expect(reports()[1]).toEqual(reports()[0]);
  tracker.acknowledge(reports()[0]!.reportId);
  vi.advanceTimersByTime(10_000);
  expect(reports()).toHaveLength(2);
  tracker.close();
});

it("takes back the news a Stop makes unwanted, and names no Run that would hear more", () => {
  const settled: string[] = [];
  const tracker = new BackgroundWork(
    () => Promise.resolve(),
    (reportId) => settled.push(reportId),
  );
  const { threadId, runId } = { threadId: createId("thread"), runId: createId("run") };
  tracker.bind("scope", { threadId, runId }, String);
  tracker.tell({ reportId: "lost", runId, text: "", threadId, wakes: true });
  tracker.tell({ reportId: "ended", runId, text: "", threadId, wakes: false });
  tracker.stop(threadId);
  expect(settled).toEqual(["lost"]);
  expect(tracker.runOf(threadId)).toBeUndefined();
  tracker.acknowledge("ended");
  expect(settled).toEqual(["lost", "ended"]);
  tracker.close();
});

it("says nothing more of a stopped task but what the stop ended", () => {
  const { tracker, sent, reports, publish, running, binding } = setup();
  publish({ ...running, id: "two", label: "build" });
  publish({ type: "ended", id: "one", outcome: "completed", wake: "done" });
  tracker.stop(binding.threadId);
  sent.length = 0;
  publish({ type: "ended", id: "two", outcome: "completed", wake: "late" });
  tracker.retire("scope", true, "unused");
  expect(reports()).toMatchObject([{ ...binding, text: "Stopped.\n- build", wakes: false }]);
  tracker.close();
});

it("ends only what was in the list a late Stop saw", () => {
  const { tracker, publish, running, reports, binding } = setup();
  publish({ ...running, id: "later", label: "later" });
  publish({ type: "ended", id: "one", outcome: "completed" });
  expect(tracker.stop(binding.threadId, 1)).toBe(false);
  publish({ type: "ended", id: "later", outcome: "completed", wake: "still heard" });
  expect(reports()).toMatchObject([{ text: "still heard" }]);
  publish({ ...running, label: "again" });
  expect(tracker.stop(binding.threadId, 5)).toBe(true);
  tracker.close();
});

it("tells the task what ended without it, and never claims an unproven end", () => {
  for (const [proven, text] of [
    [true, "Stopped to free memory on this computer.\n- serve hidden"],
    [false, expect.stringMatching(/could not be confirmed.*\n- serve hidden/u)],
  ] as const) {
    const { tracker, lists, reports, publish, binding } = setup();
    tracker.retiring("scope");
    publish({ type: "ended", id: "one", outcome: "cancelled" });
    tracker.retire("scope", proven, "Stopped to free memory on this computer.");
    expect(reports()).toMatchObject([{ text, wakes: false }]);
    // It stays in the list, and so with whoever waits for its end, until that is proven.
    expect(lists().at(-1)).toMatchObject({ items: proven ? [] : [{ label: "serve hidden" }] });
    tracker.ended(binding.threadId);
    expect(lists().at(-1)).toMatchObject({ items: [] });
    expect(reports()).toHaveLength(1);
    tracker.close();
  }
});

it("lists what the agent detached, stays for none of it, and tells the task when it is ended", async () => {
  const { tracker, lists, reports, publish } = setup();
  publish({ type: "ended", id: "one", outcome: "completed" });
  const build = { id: "a", program: "build private" };
  const look = vi
    .fn<() => Promise<{ id: string; program: string }[] | undefined>>()
    .mockResolvedValue([build])
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce([build, { id: "b", program: "tmux" }])
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("ps took too long"));
  // No answer at first, as while a build starts: it looks again.
  await tracker.follow("scope", look);
  await vi.advanceTimersByTimeAsync(30_000);
  const both = [
    { id: "a", kind: "command", label: "build hidden" },
    { id: "b", kind: "command", label: "tmux" },
  ];
  expect(lists().at(-1)).toMatchObject({ items: both });
  expect(tracker.running("scope")).toBe(false);
  expect(tracker.keepsEngine("scope")).toBe(true);
  expect(tracker.holdsComputer()).toBe(false);
  expect(tracker.canRestart()).toBe(true);

  // Two looks without an answer change nothing. The next one finds that one has ended by itself.
  await vi.advanceTimersByTimeAsync(60_000);
  expect(lists().at(-1)).toMatchObject({ items: both });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(lists().at(-1)).toMatchObject({ items: [both[0]] });
  expect(reports()).toEqual([]);

  tracker.retire("scope", true, "Stopped to make room for another engine.");
  expect(reports()).toMatchObject([
    { text: "Stopped to make room for another engine.\n- build hidden", wakes: false },
  ]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(look).toHaveBeenCalledTimes(5);
  tracker.close();
});

it("tells of all that ran when its engine began to end, whatever a late look finds", async () => {
  const { tracker, lists, reports, publish } = setup();
  publish({ type: "ended", id: "one", outcome: "completed" });
  const build = { id: "a", program: "build" };
  const look = vi.fn(async () => [build]);
  await tracker.follow("scope", look);
  // One look is on its way as the engine begins to end, and the next one is due soon after.
  const late = Promise.withResolvers<never[]>();
  const looking = tracker.follow("scope", () => late.promise);
  tracker.retiring("scope");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(look).toHaveBeenCalledOnce();
  late.resolve([]);
  await looking;
  await tracker.follow("scope", async () => []);
  expect(lists().at(-1)).toMatchObject({ items: [{ id: "a" }] });
  tracker.retire("scope", true, "Stopped to make room for another engine.");
  expect(reports()).toMatchObject([
    { text: "Stopped to make room for another engine.\n- build", wakes: false },
  ]);
  tracker.close();
});

it("lets go of an engine once what its agent detached has ended", async () => {
  const { tracker, publish } = setup();
  publish({ type: "ended", id: "one", outcome: "completed" });
  const look = vi
    .fn<() => Promise<{ id: string; program: string }[] | undefined>>()
    .mockResolvedValue([])
    .mockResolvedValueOnce([{ id: "a", program: "build" }]);
  await tracker.follow("scope", look);
  expect(tracker.keepsEngine("scope")).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(tracker.keepsEngine("scope")).toBe(false);
  tracker.close();
});

it("lists what it could not check, where a Stop reaches it, and holds the engine for it only briefly", async () => {
  const { tracker, lists, publish, binding } = setup();
  publish({ type: "ended", id: "one", outcome: "completed" });
  const look = vi
    .fn<() => Promise<{ id: string; program: string }[] | undefined>>()
    .mockResolvedValue(undefined);
  // Nothing says that there is more than the engine, so nothing is made up.
  const before = lists().length;
  await tracker.follow("scope", look);
  expect(lists()).toHaveLength(before);
  expect(tracker.keepsEngine("scope")).toBe(false);
  await tracker.follow("scope", look, true);
  const shown = lists().at(-1)!;
  expect(shown.items).toMatchObject([{ label: "Programs that could not be checked" }]);
  expect(tracker.keepsEngine("scope")).toBe(true);
  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(tracker.keepsEngine("scope")).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(tracker.keepsEngine("scope")).toBe(false);
  // Its task lists it until the engine ends or a look finds an answer.
  expect(lists().at(-1)).toEqual(shown);
  expect(tracker.stop(binding.threadId, shown.sequence)).toBe(true);
  look.mockResolvedValue([]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(lists().at(-1)).toMatchObject({ items: [] });
  tracker.close();
});

it("tells nothing of an engine that ends without an answer about what ran beside it", async () => {
  const { tracker, reports, publish } = setup();
  publish({ type: "ended", id: "one", outcome: "completed" });
  await tracker.follow("scope", async () => undefined);
  tracker.retiring("scope");
  tracker.retire("scope", true, "Stopped because the engine was idle.");
  expect(reports()).toEqual([]);
  tracker.close();
});

it("asks the Home every ten minutes whether what still runs may go on", async () => {
  const { tracker, lists, publish } = setup();
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(lists()).toHaveLength(3);
  expect(lists()[2]).toEqual(lists()[0]);
  publish({ type: "ended", id: "one", outcome: "completed" });
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(lists()).toHaveLength(4);
  tracker.close();
});

it("lets this Runner restart while only news that is on disk waits for the Home", async () => {
  const { tracker, publish, binding } = setup();
  publish({ type: "ended", id: "one", outcome: "completed" });
  await vi.advanceTimersByTimeAsync(0);
  const report = { ...binding, text: "gone", wakes: false };
  tracker.tell({ ...report, reportId: "kept" }, true);
  tracker.tell({ ...report, reportId: "only here" });
  expect(tracker.canRestart()).toBe(false);
  tracker.acknowledge("only here");
  expect(tracker.canRestart()).toBe(true);
  tracker.close();
});

it("continues the Run that started the work while another Run has the session", () => {
  const { tracker, reports, binding } = setup();
  const later = createId("run");
  const publish = tracker.bind("scope", { ...binding, runId: later }, String);
  expect(tracker.runOf(binding.threadId)).toBe(later);
  expect(tracker.runOf(createId("thread"))).toBeUndefined();
  publish({ type: "running", id: "one", kind: "command", label: "still the first" });
  publish({ type: "ended", id: "one", outcome: "failed", wake: "build failed" });
  expect(reports()).toMatchObject([binding]);
  tracker.close();
});

it("keeps a server after its launching command exits, through a failed probe and sleep", async () => {
  const { tracker, binding, lists } = setup();
  const probe = vi
    .fn<() => Promise<number | undefined>>()
    .mockResolvedValueOnce(8000)
    .mockRejectedValueOnce(new Error("sleep"))
    .mockResolvedValueOnce(undefined);
  const publish = tracker.bind("scope", binding, String, probe);
  publish({ type: "ended", id: "one", outcome: "completed" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(tracker.running("scope")).toBe(true);
  expect(lists().at(-1)).toMatchObject({ items: [{ label: "Server listening on port 8000" }] });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(tracker.running("scope")).toBe(false);
  expect(lists().at(-1)).toMatchObject({ items: [] });
  tracker.close();
});

it("shows a server once: by its program where that is known, else by its port", async () => {
  const { tracker, publish, lists, reports } = setup();
  publish({ type: "ended", id: "one", outcome: "completed" });
  const site = { id: "a", program: "python3 in ~/site, port 8000" };
  await tracker.follow("scope", async () => [site]);
  tracker.listen("scope", 8000, async () => 8000);
  expect(tracker.running("scope")).toBe(true);
  expect(lists().at(-1)).toMatchObject({ items: [{ label: site.program }] });
  await tracker.follow("scope", async () => [{ id: "b", program: "worker in ~/site" }]);
  expect(lists().at(-1)).toMatchObject({
    items: [{ label: "Server listening on port 8000" }, { label: "worker in ~/site" }],
  });
  await tracker.follow("scope", async () => [site]);
  tracker.retire("scope", true, "Stopped because the AI session ended.");
  expect(reports()).toMatchObject([
    { text: "Stopped because the AI session ended.\n- python3 in ~/site, port 8000" },
  ]);
  tracker.close();
});

it("lets a silent server sleep or update after four hours without losing the session", () => {
  const { tracker } = setup();
  vi.advanceTimersByTime(runBackgroundMaxMs - 1);
  expect(tracker.holdsComputer()).toBe(true);
  vi.advanceTimersByTime(1);
  expect(tracker.holdsComputer()).toBe(false);
  expect(tracker.running("scope")).toBe(true);
  tracker.close();
});

it("keeps the computer awake while a long build keeps printing", () => {
  const { tracker, publish, running } = setup();
  for (let step = 1; step <= 4; step++) {
    vi.advanceTimersByTime(runBackgroundMaxMs - 1);
    expect(tracker.holdsComputer()).toBe(true);
    publish({ ...running, output: "step " + step });
  }
  vi.advanceTimersByTime(runBackgroundMaxMs);
  expect(tracker.holdsComputer()).toBe(false);
  tracker.close();
});

it("holds what happened offline until the Home hears it, and says an empty list again", async () => {
  const connection = { online: true };
  const { tracker, sent, lists, reports } = setup(connection);
  sent.length = 0;
  connection.online = false;
  tracker.retire("scope", true);
  connection.online = true;
  tracker.replay();
  await Promise.resolve();
  expect(lists()).toMatchObject([{ items: [] }]);
  expect(reports()).toHaveLength(1);
  tracker.acknowledge(reports()[0]!.reportId);
  tracker.replay();
  expect(sent).toHaveLength(3);
  expect(lists()).toMatchObject([{ items: [] }, { items: [] }]);
  tracker.close();
});

it("bounds the list to the newest items without losing older wakes", () => {
  const { tracker, publish, running, lists, reports } = setup();
  for (let n = 0; n < backgroundWorkMaxItems; n++) publish({ ...running, id: String(n) });
  expect(lists().at(-1)?.items).toHaveLength(backgroundWorkMaxItems);
  expect(lists().at(-1)?.items[0]?.id).toBe("0");
  publish({ type: "ended", id: "one", outcome: "completed", wake: "first done" });
  expect(reports()).toMatchObject([{ text: "first done" }]);
  tracker.close();
});

it("keeps a quiet program and the result it still owes through an update", async () => {
  const { tracker, reports, publish } = setup();
  vi.advanceTimersByTime(runBackgroundMaxMs + 1);
  expect(tracker.holdsComputer()).toBe(false);
  expect(tracker.canRestart()).toBe(false);
  // It runs on, so nothing of its end is owed.
  expect(tracker.owesEnds()).toBe(false);
  publish({ type: "ended", id: "one", outcome: "completed", wake: "done" });
  await Promise.resolve();
  expect(tracker.canRestart()).toBe(false);
  expect(tracker.owesEnds()).toBe(true);
  tracker.acknowledge(reports()[0]!.reportId);
  expect(tracker.canRestart()).toBe(true);
  expect(tracker.owesEnds()).toBe(false);
  tracker.close();
});

it("replays an empty list on a new connection when a command ended on a dead one", async () => {
  const binding = { threadId: createId("thread"), runId: createId("run") };
  let connection = { delivered: [] as RunnerOperationalReport[], dead: false };
  const tracker = new BackgroundWork((report) => {
    if (!connection.dead) connection.delivered.push(report);
    // A silently dropped socket still accepts writes until keepalive notices.
    return Promise.resolve();
  });
  const publish = tracker.bind("scope", binding, String);
  publish({ id: "one", kind: "command", type: "running", label: "npm test" });
  expect(connection.delivered).toEqual([
    {
      type: "runner.background-work",
      threadId: binding.threadId,
      sequence: 1,
      items: [{ id: "one", kind: "command", label: "npm test" }],
    },
  ]);

  connection.dead = true;
  publish({ type: "ended", id: "one", outcome: "completed" });
  await Promise.resolve();
  expect(connection.delivered).toHaveLength(1);

  connection = { delivered: [], dead: false };
  tracker.replay();
  expect(connection.delivered).toEqual([
    {
      type: "runner.background-work",
      threadId: binding.threadId,
      sequence: 2,
      items: [],
    },
  ]);
  tracker.close();
});

it.each(["retired after its work ended", "retired with its work", "proven ended later"] as const)(
  "says an empty list again when the session is gone by the new connection (%s)",
  async (how) => {
    const binding = { threadId: createId("thread"), runId: createId("run") };
    let connection = { delivered: [] as RunnerOperationalReport[], dead: false };
    const tracker = new BackgroundWork((report) => {
      if (!connection.dead) connection.delivered.push(report);
      return Promise.resolve();
    });
    const publish = tracker.bind("scope", binding, String);
    publish({ id: "one", kind: "command", type: "running", label: "npm test" });
    expect(connection.delivered).toMatchObject([{ items: [{ id: "one" }] }]);

    connection.dead = true;
    if (how === "retired after its work ended")
      publish({ type: "ended", id: "one", outcome: "completed" });
    await Promise.resolve();
    tracker.retire("scope", how !== "proven ended later");
    if (how === "proven ended later") tracker.ended(binding.threadId);
    await Promise.resolve();
    expect(connection.delivered).toHaveLength(1);

    connection = { delivered: [], dead: false };
    tracker.replay();
    expect(connection.delivered.filter(({ type }) => type === "runner.background-work")).toEqual([
      expect.objectContaining({ threadId: binding.threadId, items: [] }),
    ]);
    tracker.close();
  },
);
it("keeps command names, detached programs, and news well-formed after cuts", async () => {
  const { tracker, lists, reports, publish, running } = setup();
  const splitName = "x".repeat(499) + "🚀";
  publish({ ...running, label: splitName });
  const commandLabel = lists().at(-1)?.items[0]?.label;
  expect(commandLabel?.isWellFormed()).toBe(true);

  await tracker.follow("scope", async () => [{ id: "detached:1", program: splitName }]);
  const detachedLabel = lists()
    .at(-1)
    ?.items.find(({ id }) => id === "detached:1")?.label;
  expect(detachedLabel?.isWellFormed()).toBe(true);

  publish({ type: "ended", id: "one", outcome: "completed", wake: "\uDE80 done" });
  expect(reports().at(-1)?.text.isWellFormed()).toBe(true);

  publish({ ...running, id: "two", label: "build" });
  publish({ type: "ended", id: "two", outcome: "completed", wake: "x".repeat(15_999) + "🚀" });
  expect(reports().at(-1)?.text.isWellFormed()).toBe(true);
  tracker.close();
});

it("keeps a newer command's pending wake through an earlier Stop and drops the older one", () => {
  const { tracker, publish, running, binding, reports } = setup();
  try {
    publish({ type: "ended", id: "one", outcome: "completed", wake: "old done" });
    publish({ ...running, id: "two", label: "build" });
    publish({ type: "ended", id: "two", outcome: "completed", wake: "build done" });
    expect(reports()).toMatchObject([{ text: "old done" }, { text: "build done" }]);
    const [older, newer] = reports();

    // The Stop was issued for list 1, before the newer command was listed.
    expect(tracker.stop(binding.threadId, 1)).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(reports()).toEqual([older, newer, newer]);
  } finally {
    tracker.close();
  }
});
