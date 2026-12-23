import type { HarnessObservedConnection } from "@opensteer/protocol";
import { currentConnectionUsage, planLimits } from "@opensteer/client/host";
import { PlanLimits, UsageMeter } from "../../usage-meter.js";
import { StatusWord } from "./ai-engine-version.js";

/** The limit closest to running out, which is the one to plan around. */
export function UsageSummary({ connection }: { readonly connection: HarnessObservedConnection }) {
  if (currentConnectionUsage(connection)?.limitReached)
    return <StatusWord label="Limit reached" tone="bad" />;
  const fullest = planLimits(connection).toSorted((a, b) => b.percent - a.percent)[0];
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
  const limits = planLimits(connection);
  if (limits.length > 0) return <PlanLimits limits={limits} />;
  return currentConnectionUsage(connection)?.limitReached ? (
    <p className="ai-usage__out">Limit reached</p>
  ) : null;
}
