import type { FillTone, PlanLimit } from "@opensteer/client/host";

/** How full something is, as a bar a glance can read before the words beside it are. */
export function UsageMeter({
  percent,
  tone,
}: {
  readonly percent: number;
  readonly tone: FillTone;
}) {
  return (
    <span
      aria-hidden
      className={tone === "ok" ? "usage-meter" : `usage-meter usage-meter--${tone}`}
    >
      <span className="usage-meter__fill" style={{ width: `${percent}%` }} />
    </span>
  );
}

/** Every limit of an account's plan: how full, and until when. */
export function PlanLimits({ limits }: { readonly limits: readonly PlanLimit[] }) {
  return (
    <dl className="ai-usage">
      {limits.map(({ label, percent, resets, tone }, index) => (
        <div className="ai-usage__window" key={`${label}:${index}`}>
          <dt>{label}</dt>
          <dd>
            <UsageMeter percent={percent} tone={tone} />
            <span className="ai-usage__words">
              {percent}%<span className="visually-hidden"> used</span>
              {resets ? ` · resets ${resets}` : null}
            </span>
          </dd>
        </div>
      ))}
    </dl>
  );
}
