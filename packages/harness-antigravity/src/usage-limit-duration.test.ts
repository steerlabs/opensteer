import { harnessUsageLimitFailureCode } from "@opensteer/core";
import { runFailedEvent } from "@opensteer/harness";
import { describe, expect, it, vi } from "vitest";
import { classifyAntigravityErrorText } from "./turn-outcome.js";

describe("Antigravity usage limits", () => {
  it("keeps both hours and minutes in the published reset", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z"));
      const failure = classifyAntigravityErrorText(
        "RESOURCE_EXHAUSTED (code 429): Quota exceeded. Resets in 2h15m",
      );
      expect(failure).toMatchObject({
        code: harnessUsageLimitFailureCode,
        details: { usageLimitResetAt: "2026-12-19T14:15:00.000Z" },
      });
      const event = runFailedEvent({
        code: failure!.code,
        message: failure!.message,
        retryable: failure!.retryable,
      });
      expect(event).toMatchObject({
        type: "run.failed",
        data: { usageLimitResetAt: "2026-12-19T14:15:00.000Z" },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
