import { describe, expect, it } from "vitest";
import { parseUsageLimitResetAt } from "./usage-limit-recovery.js";

describe("usage limits with 24-hour clocks and compact durations", () => {
  it("uses the next occurrence of a 24-hour UTC reset time", () => {
    const ref = Date.parse("2026-12-31T12:00:00.000Z");
    expect(parseUsageLimitResetAt("Usage limit reached. Resets at 14:00 UTC", ref)).toBe(
      "2026-12-31T14:00:00.000Z",
    );
    expect(parseUsageLimitResetAt("Resets at 01:15 UTC", ref)).toBe("2027-01-01T01:15:00.000Z");
    expect(parseUsageLimitResetAt("Retry 3 times. Resets at 14:00 UTC", ref)).toBe(
      "2026-12-31T14:00:00.000Z",
    );
    expect(parseUsageLimitResetAt("Retry 3 times", ref)).toBeNull();
  });

  it("reads every unit of compact relative reset durations", () => {
    const ref = Date.parse("2026-12-19T12:00:00.000Z");
    expect(parseUsageLimitResetAt("Quota exceeded. Resets in 2h15m", ref)).toBe(
      "2026-12-19T14:15:00.000Z",
    );
    expect(parseUsageLimitResetAt("Try again in 1d2h3m4s", ref)).toBe("2026-12-20T14:03:04.000Z");
  });
});
