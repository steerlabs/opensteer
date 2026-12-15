import { describe, expect, it } from "vitest";
import { admitWithin } from "./sign-in-admission.js";

describe("sliding-window admission", () => {
  it("bounds active keys and retains recently used budgets under sustained churn", () => {
    const ledger = new Map<string, number[]>();
    const admit = (key: string, now: number) => admitWithin(ledger, now, 60_000, [[key, 2]]);
    for (let i = 0; i < 10_000; i++) admit(String(i), i);
    expect(ledger.size).toBe(10_000);
    expect(admit("0", 10_000)).toBe(true);
    expect(admit("new", 10_001)).toBe(true);
    expect(ledger.has("1")).toBe(false);
    expect(ledger.has("2")).toBe(true);
    expect(admit("0", 10_002)).toBe(false);

    let peak = ledger.size;
    for (let i = 10_003; i < 25_000; i++) {
      admit(String(i), i);
      peak = Math.max(peak, ledger.size);
    }
    expect(peak).toBe(10_000);
    expect(ledger.size).toBe(10_000);
    expect(ledger.has("24999")).toBe(true);
  });

  it("expires calls at the window boundary and charges all keys atomically at capacity", () => {
    const ledger = new Map<string, number[]>();
    for (let i = 0; i < 10_000; i++) {
      admitWithin(ledger, i, 10_000, [[String(i), 1]]);
    }
    const limits = [
      ["new", 1],
      ["9999", 1],
    ] as const;
    expect(admitWithin(ledger, 10_000, 10_000, limits)).toBe(false);
    expect(ledger.has("new")).toBe(false);
    expect(ledger.has("0")).toBe(true);

    expect(
      admitWithin(ledger, 10_000, 10_000, [
        ["a", 1],
        ["b", 1],
      ]),
    ).toBe(true);
    expect(ledger.size).toBe(10_000);
    expect(ledger.has("0")).toBe(false);
    expect(ledger.has("1")).toBe(false);
    expect(ledger.has("2")).toBe(true);
    expect(admitWithin(ledger, 19_999, 10_000, limits)).toBe(true);
    expect(ledger.get("9999")).toEqual([19_999]);
    expect(ledger.size).toBe(10_000);
  });
});
