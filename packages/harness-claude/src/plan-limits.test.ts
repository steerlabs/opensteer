import { ModelIdSchema, ModelProviderIdSchema } from "@opensteer/core";
import { HarnessObservedUsageSchema, type HarnessModelDescriptor } from "@opensteer/harness";
import { describe, expect, it } from "vitest";
import { claudePlanUsage, type ClaudePlanUsage } from "./plan-limits.js";

const observedAt = "2026-12-22T19:00:00.000Z";
const model = (modelId: string, displayName: string): HarnessModelDescriptor => ({
  displayName,
  isDefault: false,
  modelId: ModelIdSchema.parse(modelId),
  options: [],
  providerId: ModelProviderIdSchema.parse("anthropic"),
});
const window = (utilization: number | null, resets_at: string | null = null) => ({
  resets_at,
  utilization,
});
const plan = (rate_limits: ClaudePlanUsage["rate_limits"]): ClaudePlanUsage => ({
  rate_limits,
  rate_limits_available: true,
});

describe("Claude plan limits", () => {
  it("reads the session, weekly and per-model windows with their resets", () => {
    // As Claude Code 2.1.353 answered for a Max plan.
    const usage = claudePlanUsage(
      plan({
        five_hour: window(4, "2026-12-23T00:00:00+00:00"),
        seven_day: window(85, "2026-12-27T05:00:00+00:00"),
        seven_day_opus: null,
        model_scoped: [{ display_name: "Fable", ...window(52, "2026-12-27T05:00:00+00:00") }],
      }),
      [model("claude-fable-5-2", "Fable"), model("claude-opus-5-5", "Opus")],
      observedAt,
    );
    expect(HarnessObservedUsageSchema.parse(usage)).toEqual({
      limitReached: false,
      observedAt,
      windows: [
        { label: "5h", resetsAt: "2026-12-23T00:00:00.000Z", usedPercent: 4 },
        { label: "weekly", resetsAt: "2026-12-27T05:00:00.000Z", usedPercent: 85 },
        {
          label: "Fable",
          resetsAt: "2026-12-27T05:00:00.000Z",
          scope: { kind: "model", modelId: "claude-fable-5-2", providerId: "anthropic" },
          usedPercent: 52,
        },
      ],
    });
  });

  it("shows a window several models may share without limiting any of them", () => {
    const usage = claudePlanUsage(
      plan({ model_scoped: [{ display_name: "Opus", ...window(100) }] }),
      [model("claude-opus-5-5", "Opus 5.5"), model("claude-opus-5", "Opus 5")],
      observedAt,
    );
    expect(usage).toEqual({
      limitReached: false,
      observedAt,
      windows: [{ label: "Opus", providerIds: [], resetsAt: null, usedPercent: 100 }],
    });
  });

  it("is out only when a window of the account is spent and no credit is left", () => {
    const spent = { five_hour: window(100, "2026-12-23T00:00:00Z") };
    const extra = (used_credits: number) => ({
      is_enabled: true,
      monthly_limit: 200,
      used_credits,
      utilization: null,
    });
    const read = (limits: ClaudePlanUsage["rate_limits"]) =>
      claudePlanUsage(plan(limits), [], observedAt);
    expect(read(spent)?.limitReached).toBe(true);
    expect(read({ ...spent, extra_usage: extra(50) })?.limitReached).toBe(false);
    expect(read({ ...spent, extra_usage: extra(50) })?.windows.at(-1)).toEqual({
      label: "Monthly spend",
      providerIds: [],
      resetsAt: null,
      usedPercent: 25,
    });
    expect(read({ ...spent, extra_usage: extra(200) })?.limitReached).toBe(true);
  });

  it("says nothing for an account with no plan, and nothing it was not told", () => {
    expect(claudePlanUsage(undefined, [], observedAt)).toBeUndefined();
    expect(
      claudePlanUsage({ rate_limits: null, rate_limits_available: false }, [], observedAt),
    ).toBeUndefined();
    expect(claudePlanUsage(plan({ five_hour: window(null) }), [], observedAt)).toBeUndefined();
  });
});
