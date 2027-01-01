import type { HarnessObservedConnection } from "@opensteer/protocol";
import { currentConnectionUsage, planLimits } from "@opensteer/client/host";
import { useEffect, useReducer } from "react";
import { usePageVisible } from "../../../ui-utils.js";
import { PlanLimits, UsageMeter } from "../../usage-meter.js";
import { StatusWord } from "./ai-engine-version.js";

/** A reading can lose a window without another reading arriving. Wake at the next reset. */
function usePlanUsage(connection: HarnessObservedConnection) {
  const visible = usePageVisible();
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const now = Date.now();
  const usage = currentConnectionUsage(connection, now);
  let nextReset = Infinity;
  for (const { resetsAt } of usage?.windows ?? []) {
    if (!resetsAt) continue;
    const reset = Date.parse(resetsAt);
    if (reset < nextReset) nextReset = reset;
  }

  useEffect(() => {
    if (!visible || !Number.isFinite(nextReset)) return;
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      clearTimeout(timer);
      const left = nextReset - Date.now();
      // A monthly window can outlast the browser's longest timeout.
      if (left > 0) timer = setTimeout(check, Math.min(left, 2_147_483_647));
      else redraw();
    };
    check();
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
    };
  }, [nextReset, visible]);

  return { limitReached: usage?.limitReached, now };
}

/** The limit closest to running out, which is the one to plan around. */
export function UsageSummary({ connection }: { readonly connection: HarnessObservedConnection }) {
  const { limitReached, now } = usePlanUsage(connection);
  if (limitReached) return <StatusWord label="Limit reached" tone="bad" />;
  const fullest = planLimits(connection, now).toSorted((a, b) => b.percent - a.percent)[0];
  if (!fullest) return null;
  return (
    <span className="ai-row__usage" title={`${fullest.label}: ${fullest.percent}% used`}>
      <UsageMeter percent={fullest.percent} tone={fullest.tone} />
      {fullest.percent}%<span className="visually-hidden"> used</span>
    </span>
  );
}

/** Every limit the account's plan reported that has not reset since. */
export function UsageWindows({ connection }: { readonly connection: HarnessObservedConnection }) {
  const { limitReached, now } = usePlanUsage(connection);
  const limits = planLimits(connection, now);
  if (limits.length > 0) return <PlanLimits limits={limits} />;
  return limitReached ? <p className="ai-usage__out">Limit reached</p> : null;
}
