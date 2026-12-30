import { createId, type UserId } from "@opensteer/core";
import { HomeWorkWaiting } from "@opensteer/database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OwnBrowserDoor } from "./own-browser-door.js";

const day = 24 * 60 * 60_000;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

function door(owner: UserId | null = createId("user")) {
  const open = vi.fn(async (_owner: UserId) => ({ living: false }));
  const onError = vi.fn();
  const facts = { owner };
  return {
    facts,
    onError,
    open,
    door: new OwnBrowserDoor({ owner: async () => facts.owner, open, onError }),
  };
}

it("opens again by itself after a failure that passes", async () => {
  const f = door();
  f.open.mockRejectedValueOnce(new Error("the database was busy"));
  f.door.wake();
  await f.door.idle();
  expect(f.onError).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.open).toHaveBeenCalledTimes(2);
  expect(f.onError).toHaveBeenCalledOnce();
  await f.door.close();
});

it("opens again each day while nobody has come in, and rests once the browser has", async () => {
  const f = door();
  f.door.wake();
  await f.door.idle();
  // An enrollment holds seven days. It is never let run out.
  await vi.advanceTimersByTimeAsync(8 * day);
  expect(f.open).toHaveBeenCalledTimes(9);
  f.open.mockResolvedValue({ living: true });
  await vi.advanceTimersByTimeAsync(day);
  expect(f.open).toHaveBeenCalledTimes(10);
  await vi.advanceTimersByTimeAsync(30 * day);
  expect(f.open).toHaveBeenCalledTimes(10);
  await f.door.close();
});

it("waits without a word while the Home rests, and for nothing more once it moved away", async () => {
  const f = door();
  f.open.mockRejectedValueOnce(new HomeWorkWaiting("waiting-to-confirm"));
  f.door.wake();
  await f.door.idle();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.open).toHaveBeenCalledTimes(2);
  f.open.mockRejectedValue(new HomeWorkWaiting("moved"));
  await vi.advanceTimersByTimeAsync(day);
  expect(f.open).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(30 * day);
  expect(f.open).toHaveBeenCalledTimes(3);
  expect(f.onError).not.toHaveBeenCalled();
  await f.door.close();
});

it("waits for the owner, and opens at the claim", async () => {
  const f = door(null);
  f.door.wake();
  await f.door.idle();
  expect(f.open).not.toHaveBeenCalled();
  f.facts.owner = createId("user");
  f.door.wake();
  await f.door.idle();
  expect(f.open).toHaveBeenCalledExactlyOnceWith(f.facts.owner);
  await f.door.close();
  await vi.advanceTimersByTimeAsync(2 * day);
  expect(f.open).toHaveBeenCalledOnce();
});

it("bounds the startup notice from the owner's claim independently of enrollment retries", async () => {
  const f = door(null);
  f.door.wake();
  await f.door.idle();
  await vi.advanceTimersByTimeAsync(day);
  expect(f.door.starting).toBe(false);
  f.facts.owner = createId("user");
  f.door.wake();
  expect(f.door.starting).toBe(true);
  await f.door.idle();
  expect(f.door.starting).toBe(true);
  await vi.advanceTimersByTimeAsync(180_000);
  expect(f.door.starting).toBe(false);
  await f.door.close();
});

it("ends the startup notice when the Home has moved", async () => {
  const f = door();
  f.open.mockRejectedValueOnce(new HomeWorkWaiting("moved"));
  f.door.wake();
  expect(f.door.starting).toBe(true);
  await f.door.idle();
  expect(f.door.starting).toBe(false);
  await f.door.close();
});
