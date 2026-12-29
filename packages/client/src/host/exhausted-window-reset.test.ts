import type { HarnessObservedConnection } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import {
  currentConnectionUsage,
  describeConnectionReset,
  describeConnectionUsage,
} from "./connection-usage.js";

const now = new Date("2026-09-05T00:00:00.000Z").getTime();

function connection(
  label: string,
  windows: NonNullable<HarnessObservedConnection["usage"]>["windows"],
): HarnessObservedConnection {
  return {
    accountLabel: "work@example.test",
    connectionSlot: "primary",
    label,
    status: "connected",
    usage: {
      limitReached: true,
      observedAt: "2026-09-05T00:00:00.000Z",
      windows,
    },
  };
}

describe("connection usage when multiple windows are exhausted", () => {
  it("reports the latest reset when both 5h and weekly windows are at 100%", () => {
    const exhaustedBoth = connection("Claude", [
      { label: "5h", resetsAt: "2026-09-05T04:00:00.000Z", usedPercent: 100 },
      { label: "weekly", resetsAt: "2026-09-09T00:00:00.000Z", usedPercent: 100 },
    ]);

    expect(currentConnectionUsage(exhaustedBoth, now)?.constrainingWindow?.label).toBe("weekly");
    expect(currentConnectionUsage(exhaustedBoth, now)?.constrainingWindow?.resetsAt).toBe(
      "2026-09-09T00:00:00.000Z",
    );
    expect(describeConnectionUsage(exhaustedBoth, now)).toBe("Limit reached · resets Wed 12:00 AM");
  });

  it("omits a reset time when an exhausted spend limit has no reset timer", () => {
    const spendBlocked = connection("Codex", [
      { label: "5h", resetsAt: "2026-09-05T04:00:00.000Z", usedPercent: 100 },
      { label: "Spend limit", resetsAt: null, usedPercent: 100 },
    ]);

    expect(describeConnectionReset(spendBlocked, now)).toBeNull();
    expect(describeConnectionUsage(spendBlocked, now)).toBe("Limit reached");
  });

  it("keeps an exhausted plan window ahead of a spent informational extra-usage bucket", () => {
    const planThenSpend = connection("Claude", [
      { label: "5h", resetsAt: "2026-09-05T04:00:00.000Z", usedPercent: 100 },
      { label: "Monthly spend", providerIds: [], resetsAt: null, usedPercent: 100 },
    ]);
    const spendThenPlan = connection("Claude", [
      { label: "Monthly spend", providerIds: [], resetsAt: null, usedPercent: 100 },
      { label: "5h", resetsAt: "2026-09-05T04:00:00.000Z", usedPercent: 100 },
    ]);

    for (const sample of [planThenSpend, spendThenPlan]) {
      expect(currentConnectionUsage(sample, now)?.constrainingWindow?.label).toBe("5h");
      expect(describeConnectionUsage(sample, now)).toBe("Limit reached · resets Sat 4:00 AM");
    }
  });
});
