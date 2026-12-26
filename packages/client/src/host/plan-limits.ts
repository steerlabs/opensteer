import type { HarnessObservedConnection } from "@opensteer/protocol";
import {
  currentConnectionUsage,
  describeConnectionReset,
  type UsageModelScope,
} from "./connection-usage.js";

/** How close to full: `low` is worth planning around, `out` is about to stop the work. */
export type FillTone = "low" | "ok" | "out";
const fillTone = (percent: number): FillTone =>
  percent >= 90 ? "out" : percent >= 80 ? "low" : "ok";

/** One limit of an account's plan: the session's, the week's, or one model's. */
export interface PlanLimit {
  readonly label: string;
  readonly percent: number;
  /** "Wed 1:35 AM", or null when the provider did not say. */
  readonly resets: string | null;
  readonly tone: FillTone;
}

/** Every limit the account's plan reported that has not reset since. */
export function planLimits(
  connection: HarnessObservedConnection | null,
  now: number = Date.now(),
  model?: UsageModelScope,
): readonly PlanLimit[] {
  if (!connection) return [];
  return (currentConnectionUsage(connection, now, model)?.windows ?? []).map((window) => {
    const percent = Math.round(window.usedPercent);
    return {
      label: window.label.charAt(0).toUpperCase() + window.label.slice(1),
      percent,
      resets: describeConnectionReset(
        { ...connection, usage: { ...connection.usage!, windows: [window] } },
        now,
      ),
      tone: fillTone(percent),
    };
  });
}
