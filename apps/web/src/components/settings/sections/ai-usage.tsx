import type { HarnessObservedConnection } from "@opensteer/protocol";
import { currentConnectionUsage, describeConnectionReset } from "@opensteer/client/host";
import { StatusWord } from "./ai-engine-version.js";

function UsageMeter({ percent }: { readonly percent: number }) {
  const tone = percent >= 95 ? " usage-meter--out" : percent >= 75 ? " usage-meter--low" : "";
  return (
    <span aria-hidden className={`usage-meter${tone}`}>
      <span className="usage-meter__fill" style={{ width: `${percent}%` }} />
    </span>
  );
}

/** The limit closest to running out, which is the one to plan around. */
export function UsageSummary({ connection }: { readonly connection: HarnessObservedConnection }) {
  const usage = currentConnectionUsage(connection);
  if (usage?.limitReached) return <StatusWord label="Limit reached" tone="bad" />;
  if (!usage?.constrainingWindow) return null;
  const percent = Math.round(usage.constrainingWindow.usedPercent);
  return (
    <span className="ai-row__usage" title={`${usage.constrainingWindow.label}: ${percent}% used`}>
      <UsageMeter percent={percent} />
      {percent}%<span className="visually-hidden"> used</span>
    </span>
  );
}

/** Every limit the account's plan reported that has not reset since: how full, and until when. */
export function UsageWindows({ connection }: { readonly connection: HarnessObservedConnection }) {
  const usage = currentConnectionUsage(connection);
  if (!usage) return null;
  if (usage.windows.length === 0)
    return usage.limitReached ? <p className="ai-usage__out">Limit reached</p> : null;
  return (
    <dl className="ai-usage">
      {usage.windows.map((window, index) => {
        const percent = Math.round(window.usedPercent);
        const resets = describeConnectionReset({
          ...connection,
          usage: { ...connection.usage!, windows: [window] },
        });
        return (
          <div className="ai-usage__window" key={`${window.label}:${index}`}>
            <dt>{window.label}</dt>
            <dd>
              <UsageMeter percent={percent} />
              <span className="ai-usage__words">
                {percent}%<span className="visually-hidden"> used</span>
                {resets ? ` · resets ${resets}` : null}
              </span>
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
