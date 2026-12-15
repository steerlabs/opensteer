import { describe, expect, it } from "vitest";
import { admitWithin } from "./sign-in-admission.js";

describe("sliding-window admission", () => {
  it("never drops live budgets at capacity and fails closed for new keys until entries expire", () => {
    const ledger = new Map<string, number[]>();
    const admit = (key: string, now: number) => admitWithin(ledger, now, 60_000, [[key, 2]]);
    for (let i = 0; i < 10_000; i++) expect(admit(String(i), i)).toBe(true);
    expect(ledger.size).toBe(10_000);
    // Existing live keys still enforce their exact budget without losing state.
    expect(admit("0", 10_000)).toBe(true);
    expect(admit("0", 10_001)).toBe(false);
    // All 10,000 entries are still live within 60s, so new keys fail closed rather
    // than evicting active rate-limit records (e.g. an IPv6 address flood).
    expect(admit("new", 10_002)).toBe(false);
    expect(ledger.has("new")).toBe(false);
    expect(ledger.has("1")).toBe(true);
    expect(ledger.size).toBe(10_000);

    // Once entry "1" (recorded at t=1) expires at t=60_001, it is pruned and a new
    // key is admitted while entry "2" (live at t=2) remains intact.
    expect(admit("new", 60_001)).toBe(true);
    expect(ledger.has("1")).toBe(false);
    expect(ledger.has("2")).toBe(true);
    expect(ledger.has("new")).toBe(true);
    expect(ledger.size).toBe(10_000);

    // Sustained churn across advancing windows keeps the ledger strictly bounded.
    let peak = ledger.size;
    for (let i = 10_003; i < 25_000; i++) {
      admit(String(i), 60_000 + i * 10);
      peak = Math.max(peak, ledger.size);
    }
    expect(peak).toBe(10_000);
    expect(ledger.size).toBe(10_000);
  });

  it("expires calls at the window boundary and charges all keys atomically at capacity", () => {
    const ledger = new Map<string, number[]>();
    for (let i = 0; i < 10_000; i++) {
      expect(admitWithin(ledger, i, 10_000, [[String(i), 1]])).toBe(true);
    }
    const limits = [
      ["new", 1],
      ["9999", 1],
    ] as const;
    // Key "9999" is still at limit (recorded at t=9999), so admission fails atomically.
    expect(admitWithin(ledger, 10_000, 10_000, limits)).toBe(false);
    expect(ledger.has("new")).toBe(false);
    expect(ledger.has("0")).toBe(true);

    // At t=10_000 only entry "0" has expired (1 slot), so a 2-new-key admission fails
    // closed without partially evicting or charging either key.
    expect(
      admitWithin(ledger, 10_000, 10_000, [
        ["a", 1],
        ["b", 1],
      ]),
    ).toBe(false);
    expect(ledger.has("a")).toBe(false);
    expect(ledger.has("b")).toBe(false);

    // At t=10_001 entries "0" and "1" are both expired (2 slots), so both keys succeed.
    expect(
      admitWithin(ledger, 10_001, 10_000, [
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
