import type { SDKControlGetUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import {
  harnessObservedUsageLabelMaxLength,
  harnessObservedUsageMaxWindows,
  type HarnessModelDescriptor,
  type HarnessObservedUsage,
  type HarnessObservedUsageWindow,
} from "@opensteer/harness";

export type ClaudePlanUsage = Pick<
  SDKControlGetUsageResponse,
  "rate_limits" | "rate_limits_available"
>;

interface PlanWindow {
  readonly utilization: number | null;
  readonly resets_at: string | null;
}

/** A plan's session, weekly, per-model and spend windows; undefined when no plan limits apply. */
export function claudePlanUsage(
  usage: ClaudePlanUsage | undefined,
  models: readonly HarnessModelDescriptor[],
  observedAt: string,
): HarnessObservedUsage | undefined {
  const limits = usage?.rate_limits_available ? usage.rate_limits : null;
  if (!limits) return undefined;
  const account = [
    ...planWindow("5h", limits.five_hour),
    ...planWindow("weekly", limits.seven_day),
  ];
  const extra = limits.extra_usage;
  const spendPercent =
    extra?.is_enabled !== true
      ? undefined
      : extra.monthly_limit && extra.used_credits !== null
        ? (extra.used_credits / extra.monthly_limit) * 100
        : (extra.utilization ?? undefined);
  const windows = [
    ...account,
    ...(limits.model_scoped ?? []).flatMap((entry) =>
      planWindow(entry.display_name, entry, modelMembership(entry.display_name, models)),
    ),
    // Spend beyond the plan is no model's limit, and a spent budget stops nothing the plan allows.
    ...planWindow(
      "Monthly spend",
      { utilization: spendPercent ?? null, resets_at: null },
      { providerIds: [] },
    ),
  ].slice(0, harnessObservedUsageMaxWindows);
  if (windows.length === 0) return undefined;
  const spendLeft = spendPercent !== undefined && spendPercent < 100;
  return {
    limitReached: !spendLeft && account.some((window) => window.usedPercent >= 100),
    observedAt,
    windows,
  };
}

function planWindow(
  label: string,
  window: PlanWindow | null | undefined,
  membership: Pick<HarnessObservedUsageWindow, "providerIds" | "scope"> = {},
): readonly HarnessObservedUsageWindow[] {
  if (!window || typeof window.utilization !== "number" || !Number.isFinite(window.utilization))
    return [];
  const reset = window.resets_at === null ? Number.NaN : Date.parse(window.resets_at);
  return [
    {
      label: label.trim().slice(0, harnessObservedUsageLabelMaxLength) || "limit",
      ...membership,
      resetsAt: Number.isNaN(reset) ? null : new Date(reset).toISOString(),
      usedPercent: Math.min(100, Math.max(0, window.utilization)),
    },
  ];
}

/**
 * Claude names a model's window by its family ("Fable"). It limits that model
 * when the catalog has exactly one of the family; otherwise it is shown and
 * constrains none, because which versions share it is not stated.
 */
function modelMembership(
  displayName: string,
  models: readonly HarnessModelDescriptor[],
): Pick<HarnessObservedUsageWindow, "providerIds" | "scope"> {
  const family = displayName.trim().toLowerCase();
  const members = models.filter(
    (model) =>
      family !== "" &&
      (model.displayName.toLowerCase().includes(family) || model.modelId.includes(family)),
  );
  const only = members.length === 1 ? members[0] : undefined;
  return only
    ? { scope: { kind: "model", modelId: only.modelId, providerId: only.providerId } }
    : { providerIds: [] };
}
