import { describe, expect, it } from "vitest";
import {
  compareTaskPlace,
  TaskOrderKeySchema,
  taskOrderKeyAt,
  taskOrderKeyBetween,
  taskOrderKeyFirst,
  taskOrderKeyMaxLength,
  taskOrderKeysBetween,
  taskOrderKeysRespaced,
  taskPlaceOf,
} from "./task-order.js";

const now = Date.parse("2026-12-14T12:00:00.000Z");

/** A small deterministic generator, so a failure names the same case every run. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

describe("taskOrderKeyAt", () => {
  it("is a stored key, and a later time sorts above an earlier one", () => {
    const earlier = taskOrderKeyAt(now - 1);
    const later = taskOrderKeyAt(now);
    expect(TaskOrderKeySchema.parse(later)).toBe(later);
    expect(later).toHaveLength(13);
    expect(later < earlier).toBe(true);
    expect(taskOrderKeyAt(new Date(now))).toBe(later);
  });

  it("holds its width at both ends of time", () => {
    expect(taskOrderKeyAt(-5)).toBe("ffffffffffff8");
    expect(taskOrderKeyAt(Number.MAX_SAFE_INTEGER)).toBe("0000000000008");
  });
});

describe("taskOrderKeyBetween", () => {
  it("places strictly between two keys and at either open end", () => {
    const above = taskOrderKeyAt(now);
    const below = taskOrderKeyAt(now - 60_000);
    const middle = taskOrderKeyBetween(above, below);
    expect(above < middle && middle < below).toBe(true);
    expect(taskOrderKeyBetween(null, above) < above).toBe(true);
    expect(taskOrderKeyBetween(below, null) > below).toBe(true);
    expect(TaskOrderKeySchema.safeParse(taskOrderKeyBetween(null, null)).success).toBe(true);
  });

  it("refuses bounds out of order and keys it never makes", () => {
    const key = taskOrderKeyAt(now);
    expect(() => taskOrderKeyBetween(key, key)).toThrow(/out of order/u);
    expect(() => taskOrderKeyBetween("b8", "a8")).toThrow(/out of order/u);
    expect(() => taskOrderKeyBetween("a0", null)).toThrow(/Not a task order key/u);
    expect(() => taskOrderKeyBetween(null, "A8")).toThrow(/Not a task order key/u);
  });

  it("spreads several keys evenly, in order, strictly between two", () => {
    const [above, below] = [taskOrderKeyAt(2_000), taskOrderKeyAt(1_000)];
    for (const [low, high] of [
      [above, below],
      [above, null],
      [null, below],
    ] as const) {
      const keys = taskOrderKeysBetween(low, high, 200);
      expect(keys).toHaveLength(200);
      const order = [...(low === null ? [] : [low]), ...keys, ...(high === null ? [] : [high])];
      expect(order).toEqual(order.toSorted());
      expect(new Set(order).size).toBe(order.length);
      // Halving the gap each time costs a digit or so per halving, not one per key.
      for (const key of keys) expect(key.length).toBeLessThanOrEqual(24);
    }
    expect(taskOrderKeysBetween(above, below, 1)).toEqual([taskOrderKeyBetween(above, below)]);
    expect(taskOrderKeysBetween(above, below, 0)).toEqual([]);
  });

  it("keeps every key in order through thousands of random placements", () => {
    const next = random(7);
    const keys: string[] = [taskOrderKeyAt(now)];
    for (let index = 0; index < 4_000; index++) {
      const at = Math.floor(next() * (keys.length + 1));
      const key = taskOrderKeyBetween(keys[at - 1] ?? null, keys[at] ?? null);
      expect(key.endsWith("0")).toBe(false);
      keys.splice(at, 0, key);
    }
    for (let index = 1; index < keys.length; index++)
      expect(keys[index - 1]! < keys[index]!).toBe(true);
  });

  it("grows a key by about one digit per four placements into the same gap", () => {
    const above = taskOrderKeyAt(now);
    let below = taskOrderKeyAt(now - 1);
    for (let index = 0; index < 200; index++) below = taskOrderKeyBetween(above, below);
    expect(below.length).toBeLessThanOrEqual(13 + 200 / 4 + 2);
  });
});

describe("taskOrderKeyFirst", () => {
  it("puts a section's first task below its top, so a newer task still lands above it", () => {
    const first = taskOrderKeyAt(now - 3_600_000);
    const placed = taskOrderKeyFirst(first, now);
    expect(placed < first).toBe(true);
    expect(taskOrderKeyAt(now) < placed).toBe(true);
    expect(taskOrderKeyAt(now + 1) < placed).toBe(true);
    expect(taskOrderKeyAt(now) < taskOrderKeyFirst(null, now)).toBe(true);
  });

  it("never lengthens a key, however often a task is placed at the top", () => {
    let first: string | null = null;
    for (let index = 0; index < 1_000; index++) {
      const placed = taskOrderKeyFirst(first, now + index);
      if (first !== null) expect(placed < first).toBe(true);
      expect(placed.length).toBeLessThanOrEqual(14);
      first = placed;
    }
  });

  it("goes just above a first task dated after now, not above every task to come", () => {
    const first = taskOrderKeyAt(now + 60_000);
    const placed = taskOrderKeyFirst(first, now);
    expect(placed < first).toBe(true);
    expect(taskOrderKeyAt(now + 60_001) < placed).toBe(true);
  });

  it("goes just above a short first key dated after now, made by placements between times", () => {
    // Placing between two time keys can leave a key shorter than one, still dated after now.
    for (const digits of [4, 8, 10, 12]) {
      const first = taskOrderKeyAt(now + 60_000)
        .slice(0, digits)
        .replace(/0+$/u, "");
      const placed = taskOrderKeyFirst(first, now);
      expect(placed < first, first).toBe(true);
      expect(TaskOrderKeySchema.safeParse(placed).success).toBe(true);
      // Tasks made once the clock passes that time still land above it.
      expect(taskOrderKeyAt(now + 3_600_000 * 24 * 365) < placed, first).toBe(true);
    }
  });

  it("still places first above a key with no time in it", () => {
    for (const first of ["1", "08", "0000000000001", "00000000000008"]) {
      const placed = taskOrderKeyFirst(first, now);
      expect(placed < first).toBe(true);
      expect(TaskOrderKeySchema.safeParse(placed).success).toBe(true);
    }
  });
});

describe("taskOrderKeysRespaced", () => {
  it("gives a list short ascending keys below anything placed at the top from now on", () => {
    const keys = taskOrderKeysRespaced(500, now);
    for (const key of keys) expect(key.length).toBeLessThan(taskOrderKeyMaxLength);
    for (let index = 1; index < keys.length; index++)
      expect(keys[index - 1]! < keys[index]!).toBe(true);
    expect(taskOrderKeyAt(now) < keys[0]!).toBe(true);
  });
});

describe("taskPlaceOf", () => {
  it("reads an older Home's task as unpinned, newest asked first", () => {
    const askedAt = new Date(now).toISOString();
    expect(taskPlaceOf({ id: "a", askedAt })).toEqual({
      id: "a",
      pinned: false,
      orderKey: taskOrderKeyAt(now),
    });
    expect(taskPlaceOf({ id: "a", askedAt, pinned: true, orderKey: "8" })).toEqual({
      id: "a",
      pinned: true,
      orderKey: "8",
    });
    expect(
      TaskOrderKeySchema.safeParse(taskPlaceOf({ id: "a", askedAt: "" }).orderKey).success,
    ).toBe(true);
  });
});

describe("compareTaskPlace", () => {
  it("lists pinned tasks first, then by key, then by id in code-unit order", () => {
    const rows = [
      { id: "b", pinned: false, orderKey: "8" },
      { id: "a", pinned: false, orderKey: "8" },
      { id: "Z", pinned: false, orderKey: "8" },
      { id: "c", pinned: true, orderKey: "f" },
      { id: "d", pinned: false, orderKey: "4" },
    ];
    expect([...rows].sort(compareTaskPlace).map(({ id }) => id)).toEqual(["c", "d", "Z", "a", "b"]);
  });
});
