import { expect, it, vi } from "vitest";
import { type BrowserClientMessage, BrowserSurfaceIdSchema } from "@opensteer/protocol";
import { BrowserInputLane, inputLaneCapacity } from "./input-lane.js";

const surfaceId = BrowserSurfaceIdSchema.parse("surface_pressure");
const producerId = "00000000-0000-4000-8000-000000000001";
const key = (sequence: number, action: "down" | "up" = "down") => ({
  type: "input.key" as const,
  surfaceId,
  producerId,
  inputGeneration: 0,
  inputSequence: sequence,
  action,
  key: "x",
  code: "KeyX",
  text: "x",
  modifiers: [],
});
const move = (sequence: number, x: number) => ({
  type: "input.pointer" as const,
  surfaceId,
  producerId,
  inputGeneration: 0,
  inputSequence: sequence,
  action: "move" as const,
  button: "none" as const,
  buttons: 0,
  x,
  y: 0.5,
  viewportWidth: 800,
  viewportHeight: 600,
  geometryRevision: 1,
  modifiers: [],
});
const click = (sequence: number, action: "down" | "up") => ({
  ...move(sequence, 0.5),
  action,
  button: "left" as const,
  buttons: action === "down" ? 1 : 0,
  clickCount: 1,
});

it("delays every key, click and text behind a slow page, in order, while moves merge", async () => {
  const held = Promise.withResolvers<void>();
  const execute = vi.fn(async (_message: BrowserClientMessage) => held.promise);
  const refused = vi.fn(async (_message: BrowserClientMessage, _reason: string) => undefined);
  const lane = new BrowserInputLane(inputLaneCapacity, execute, refused);
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const sent: BrowserClientMessage[] = [];
  const enqueue = (message: BrowserClientMessage) => {
    sent.push(message);
    return lane.enqueue(message);
  };
  const done: Promise<void>[] = [];
  let sequence = 0;
  try {
    // The page is stuck on the first key; the person types a whole sentence, moving and
    // clicking in between, over far longer than any age a refusal could have used.
    done.push(enqueue(key(++sequence)));
    for (let word = 0; word < 40; word++) {
      for (let letter = 0; letter < 6; letter++) {
        done.push(enqueue(key(++sequence, "down")), enqueue(key(++sequence, "up")));
        now += 40;
      }
      for (let step = 0; step < 10; step++) done.push(enqueue(move(++sequence, step / 10)));
      done.push(enqueue(click(++sequence, "down")), enqueue(click(++sequence, "up")));
      done.push(
        enqueue({
          type: "input.text",
          surfaceId,
          producerId,
          inputGeneration: 0,
          inputSequence: ++sequence,
          edit: { contextId: crypto.randomUUID(), before: "", after: "", text: " " },
        }),
      );
      now += 400;
    }
    expect(now).toBeGreaterThan(20_000);
    expect(refused).not.toHaveBeenCalled();
  } finally {
    held.resolve();
    await Promise.all(done);
    await lane.idle();
    clock.mockRestore();
  }
  expect(refused).not.toHaveBeenCalled();
  const ran = execute.mock.calls.map(([message]) => message);
  // Every discrete event ran exactly once, in the order it was sent.
  const discrete = (message: BrowserClientMessage) =>
    !(message.type === "input.pointer" && message.action === "move");
  expect(ran.filter(discrete)).toEqual(sent.filter(discrete));
  // Each run of ten moves became one move to where it ended, between the same neighbours.
  const moves = ran.filter((message) => !discrete(message));
  expect(moves).toHaveLength(40);
  for (const merged of moves)
    expect(merged).toMatchObject({ x: 0.9, inputSequenceStart: expect.any(Number) });
  const sequences = ran.map((message) => message.inputSequence!);
  expect(sequences).toEqual(sequences.toSorted((a, b) => a - b));
  expect(lane.diagnostics.some((entry) => entry.outcome === "rejected")).toBe(false);
});

it("refuses only past its capacity, says each refusal, and runs what it held", async () => {
  const held = Promise.withResolvers<void>();
  const execute = vi.fn(async (_message: BrowserClientMessage) => held.promise);
  const refused = vi.fn(async (_message: BrowserClientMessage, _reason: string) => undefined);
  const lane = new BrowserInputLane(128, execute, refused);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const active = lane.enqueue(key(0));
  const pending = Array.from({ length: 150 }, (_, index) => lane.enqueue(key(index + 1)));
  try {
    expect(execute).toHaveBeenCalledTimes(1);
    expect(refused).toHaveBeenCalledTimes(22);
    expect(refused.mock.calls.map(([message, reason]) => [message, reason])).toEqual(
      Array.from({ length: 22 }, (_, index) => [key(index + 129), "browser-input-overload"]),
    );
  } finally {
    held.resolve();
    await Promise.all([active, ...pending]);
    await lane.idle();
    clock.mockRestore();
  }
  expect(execute).toHaveBeenCalledTimes(129);
  expect(execute.mock.calls.map(([message]) => message)).toEqual(
    Array.from({ length: 129 }, (_, index) => key(index)),
  );
  expect(lane.diagnostics.filter((entry) => entry.outcome === "completed")).toHaveLength(129);
});

it("holds a person's input far beyond any typing burst", () => {
  // Ten keys a second, pressed and released, for well over three minutes against a page that
  // answers nothing: still under capacity.
  expect(inputLaneCapacity).toBeGreaterThanOrEqual(10 * 2 * 200);
});

it("coalesces trackpad vertical wheel bursts across 0/+1/-1 horizontal wobble while preserving genuine reversals", async () => {
  const held = Promise.withResolvers<void>();
  let first = true;
  const execute = vi.fn(async (_message: BrowserClientMessage) => {
    if (first) {
      first = false;
      await held.promise;
    }
  });
  const refused = vi.fn(async () => undefined);
  const lane = new BrowserInputLane(128, execute, refused);
  const wheel = (
    seq: number,
    deltaX: number,
    deltaY: number,
    modifiers: ("alt" | "control" | "meta" | "shift")[] = [],
    captureRevision = 1,
    x = 0.5,
  ) => ({
    type: "input.wheel" as const,
    surfaceId,
    producerId,
    inputGeneration: 0,
    inputSequence: seq,
    x,
    y: 0.5,
    viewportWidth: 1440,
    viewportHeight: 900,
    geometryRevision: 1,
    captureRevision,
    deltaX,
    deltaY,
    modifiers,
  });
  const pending = [
    lane.enqueue(wheel(1, 0, 18)), // in flight
    lane.enqueue(wheel(2, 0, 18)), // queued start
    lane.enqueue(wheel(3, 1, 18)), // 0 -> +1 wobble: merges!
    lane.enqueue(wheel(4, 3, 25)), // accumulates +4 px horizontal over 61 px vertical (<= 15%): merges!
    lane.enqueue(wheel(5, -2, 25)), // slight horizontal wobble back while strongly vertical: merges!
    lane.enqueue(wheel(6, 0, 18)), // -1 -> 0: merges!
    lane.enqueue(wheel(7, 0, -18)), // genuine vertical reversal: splits!
    lane.enqueue(wheel(8, 18, 0)), // pure horizontal after pure vertical: perpendicular, splits!
    lane.enqueue(wheel(9, 0, 18, ["control"])), // ctrl-wheel pinch zoom: never merges!
    lane.enqueue(wheel(10, 0, 18, ["control"])), // second ctrl-wheel: stays separate!
    lane.enqueue(wheel(11, 0, 20, [], 1, 0.25)), // captureRevision 1
    lane.enqueue(wheel(12, 1, 20, [], 2, 0.75)), // captureRevision 2: must NOT merge across revisions!
  ];
  held.resolve();
  await Promise.all(pending);
  await lane.idle();
  expect(execute).toHaveBeenCalledTimes(8);
  expect(execute.mock.calls[1]![0]).toMatchObject({ deltaX: 2, deltaY: 104 });
  expect(execute.mock.calls[2]![0]).toMatchObject({ deltaX: 0, deltaY: -18 });
  expect(execute.mock.calls[3]![0]).toMatchObject({ deltaX: 18, deltaY: 0 });
  expect(execute.mock.calls[4]![0]).toMatchObject({
    deltaX: 0,
    deltaY: 18,
    modifiers: ["control"],
  });
  expect(execute.mock.calls[5]![0]).toMatchObject({
    deltaX: 0,
    deltaY: 18,
    modifiers: ["control"],
  });
  expect(execute.mock.calls[6]![0]).toMatchObject({
    deltaX: 0,
    deltaY: 20,
    captureRevision: 1,
    x: 0.25,
  });
  expect(execute.mock.calls[7]![0]).toMatchObject({
    deltaX: 1,
    deltaY: 20,
    captureRevision: 2,
    x: 0.75,
  });
});
