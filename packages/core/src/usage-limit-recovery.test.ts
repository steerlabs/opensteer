import { describe, expect, it } from "vitest";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  classifyChatGptUsageLimit,
  parseUsageLimitResetAt,
  recoveryNoteCauses,
  usageLimitContinuationCause,
} from "./usage-limit-recovery.js";

describe("parseUsageLimitResetAt", () => {
  const ref = Date.parse("2026-12-18T12:00:00.000Z");

  it("parses Codex natural-language date with ordinal suffix", () => {
    const parsed = parseUsageLimitResetAt(
      "You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 21st, 2026 5:28 PM.",
      ref,
    );
    expect(parsed).not.toBeNull();
    const date = new Date(parsed!);
    expect(date.getFullYear()).toBe(2026);
    expect(date.getMonth()).toBe(11);
    expect(date.getDate()).toBe(21);
    expect(date.getHours()).toBe(17);
    expect(date.getMinutes()).toBe(28);
  });

  it("parses ISO-8601 timestamps", () => {
    expect(parseUsageLimitResetAt("Usage limit reached; resets at 2026-12-21T22:28:00Z", ref)).toBe(
      "2026-12-21T22:28:00.000Z",
    );
  });

  it("parses relative reset durations", () => {
    expect(
      parseUsageLimitResetAt("Rate limit reached. Please try again in 2 hours 15 minutes.", ref),
    ).toBe("2026-12-18T14:15:00.000Z");
    expect(parseUsageLimitResetAt("Try again in 45m", ref)).toBe("2026-12-18T12:45:00.000Z");
  });

  it("rolls a date without a year, and a bare time, forward to the next one", () => {
    expect(parseUsageLimitResetAt("Resets Dec 21, 5:28 PM UTC", ref)).toBe(
      "2026-12-21T17:28:00.000Z",
    );
    expect(parseUsageLimitResetAt("Resets Jan 2, 9 AM UTC", ref)).toBe("2027-01-02T09:00:00.000Z");
    expect(parseUsageLimitResetAt("Try again at 3 PM UTC", ref)).toBe("2026-12-18T15:00:00.000Z");
    expect(parseUsageLimitResetAt("Try again at 3 AM UTC", ref)).toBe("2026-12-19T03:00:00.000Z");
  });

  it("returns null when no reset time is present", () => {
    expect(parseUsageLimitResetAt("Rate limit exceeded.", ref)).toBeNull();
  });
});

describe("recoveryNoteCauses", () => {
  it("covers the messages that only say a task goes on", () => {
    expect([...recoveryNoteCauses]).toEqual([
      "run-recovery",
      "manual-continuation",
      usageLimitContinuationCause,
    ]);
  });
});

describe("classifyChatGptUsageLimit", () => {
  it("classifies workspace and personal limits from providerCode and message", () => {
    expect(
      classifyChatGptUsageLimit({
        driverKind: "codex",
        providerCode: CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
      }),
    ).toBe("workspace");
    expect(
      classifyChatGptUsageLimit({
        driverKind: "codex",
        providerCode: CHATGPT_USAGE_LIMIT_CODE,
      }),
    ).toBe("personal");
    expect(
      classifyChatGptUsageLimit({
        driverKind: "codex",
        message: "You've reached your workspace's limit for using your ChatGPT plan in other apps.",
      }),
    ).toBe("workspace");
    expect(
      classifyChatGptUsageLimit({
        driverKind: "codex",
        message: "Visit https://chatgpt.com/settings/usage to purchase more credits.",
      }),
    ).toBe("personal");
    expect(
      classifyChatGptUsageLimit({
        driverKind: "claude",
        message: "Claude usage limit reached.",
      }),
    ).toBeNull();
  });
});
