import { harnessUsageLimitFailureCode } from "@opensteer/core";
import { runFailedEvent } from "@opensteer/harness";
import { describe, expect, it, vi } from "vitest";
import { classifyAntigravityErrorText } from "./turn-outcome.js";

describe("Antigravity usage limits", () => {
  it.each([
    ["RESOURCE_EXHAUSTED (code 429): Quota exceeded. Resets in 2h15m", "2026-12-19T14:15:00.000Z"],
    [
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 98h28m30s.",
      "2026-12-23T14:28:30.000Z",
    ],
  ])("keeps every part of the published reset: %s", (message, usageLimitResetAt) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-19T12:00:00.000Z"));
      const failure = classifyAntigravityErrorText(message);
      expect(failure).toMatchObject({
        code: harnessUsageLimitFailureCode,
        details: { usageLimitResetAt },
      });
      const event = runFailedEvent({
        code: failure!.code,
        message: failure!.message,
        retryable: failure!.retryable,
      });
      expect(event).toMatchObject({
        type: "run.failed",
        data: { usageLimitResetAt },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
