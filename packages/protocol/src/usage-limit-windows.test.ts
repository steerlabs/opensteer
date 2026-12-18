import type { ModelSelection } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import { usageLimitLiftsAt, usageLimitResumesAt, usageResetGraceMs } from "./runner.js";

const model = { modelId: "gpt-test", providerId: "openai", options: {} } as ModelSelection;
const at = (iso: string) => Date.parse(iso);
const failedAt = at("2026-12-16T12:00:00.000Z");

function reading(
  windows: readonly {
    readonly resetsAt: string | null;
    readonly usedPercent: number;
    readonly scope?: { kind: "model"; modelId: string; providerId: string };
    readonly providerIds?: string[];
  }[],
  observedAt = "2026-12-16T12:00:05.000Z",
) {
  return {
    limitReached: windows.some((window) => window.usedPercent >= 100),
    observedAt,
    windows: windows.map((window, index) => ({ label: `w${index}`, ...window })),
  };
}

describe("usageLimitLiftsAt", () => {
  it("waits for the latest exhausted window that constrains the model, never a healthy one", () => {
    expect(
      usageLimitLiftsAt(
        reading([
          { resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 },
          { resetsAt: "2026-12-20T00:00:00.000Z", usedPercent: 40 },
        ]),
        model,
      ),
    ).toBe(at("2026-12-16T15:00:00.000Z"));
    expect(
      usageLimitLiftsAt(
        reading([
          { resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 },
          { resetsAt: "2026-12-20T00:00:00.000Z", usedPercent: 100 },
        ]),
        model,
      ),
    ).toBe(at("2026-12-20T00:00:00.000Z"));
  });

  it("ignores a window for another model or provider pool", () => {
    expect(
      usageLimitLiftsAt(
        reading([
          {
            resetsAt: "2026-12-16T15:00:00.000Z",
            usedPercent: 100,
            scope: { kind: "model", modelId: "other", providerId: "openai" },
          },
          { resetsAt: "2026-12-16T16:00:00.000Z", usedPercent: 100, providerIds: ["google"] },
        ]),
        model,
      ),
    ).toBeNull();
  });

  it("never dates an account blocked as a whole that no account-wide window dates", () => {
    const modelWindow = {
      resetsAt: "2026-12-16T15:00:00.000Z",
      usedPercent: 100,
      scope: { kind: "model" as const, modelId: model.modelId, providerId: model.providerId },
    };
    expect(usageLimitLiftsAt({ ...reading([modelWindow]), limitReached: true }, model)).toBeNull();
    expect(usageLimitLiftsAt({ ...reading([modelWindow]), limitReached: false }, model)).toBe(
      at("2026-12-16T15:00:00.000Z"),
    );
  });

  it("never dates a limit with an exhausted window that has no reset", () => {
    expect(
      usageLimitLiftsAt(
        reading([
          { resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 },
          { resetsAt: null, usedPercent: 100 },
        ]),
        model,
      ),
    ).toBeNull();
  });

  it("reads windows at the reading's own time, so the answer stays put as they pass", () => {
    const usage = reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-17T00:00:00.000Z"));
      expect(usageLimitLiftsAt(usage, model)).toBe(at("2026-12-16T15:00:00.000Z"));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("usageLimitResumesAt", () => {
  it("adds grace after a reset that follows the pause", () => {
    const usage = reading([{ resetsAt: "2026-12-16T15:00:00.000Z", usedPercent: 100 }]);
    expect(usageLimitResumesAt(usage, model, failedAt)).toBe(
      at("2026-12-16T15:00:00.000Z") + usageResetGraceMs,
    );
  });

  it("ignores resets at or before the pause", () => {
    const stale = reading([{ resetsAt: "2026-12-16T11:59:00.000Z", usedPercent: 100 }]);
    expect(usageLimitResumesAt(stale, model, failedAt)).toBeNull();
  });

  it("dates a short limit that reset after dispatch even when read immediately", () => {
    const refusal = reading(
      [{ resetsAt: "2026-12-16T12:00:00.600Z", usedPercent: 100 }],
      "2026-12-16T12:00:00.000Z",
    );
    expect(usageLimitResumesAt(refusal, model, failedAt)).toBe(
      at("2026-12-16T12:00:00.600Z") + usageResetGraceMs,
    );
  });
});
