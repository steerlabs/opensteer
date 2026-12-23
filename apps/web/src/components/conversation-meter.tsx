import {
  conversationMeterName,
  type ConversationMeter as ConversationMeterModel,
} from "@opensteer/client/host";
import { useRef, useState } from "react";
import { Popover } from "./popover.js";
import { PlanLimits, UsageMeter } from "./usage-meter.js";

/** The ring's radius that makes its length 100, so a percentage is its dash. */
const ringRadius = 100 / (2 * Math.PI);

/**
 * How full the conversation is, as a ring beside the AI it runs on, with the plan limit that is
 * near in words. It opens onto the numbers, every limit of the plan, and the way to make room.
 */
export function ConversationMeter({
  meter,
  onCompact,
}: {
  readonly meter: ConversationMeterModel;
  /** Asks the engine to summarize the conversation. */
  readonly onCompact: () => void;
}) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const { compacts, context, limits, near } = meter;
  const percent = context?.percent ?? null;
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={conversationMeterName(meter)}
        className="context-meter"
        onClick={() => setOpen(!open)}
        ref={anchor}
        title={conversationMeterName(meter)}
        type="button"
      >
        {context ? (
          <svg aria-hidden className={`context-meter__ring is-${context.tone}`} viewBox="0 0 40 40">
            <circle cx="20" cy="20" r={ringRadius} />
            <circle
              className="context-meter__fill"
              cx="20"
              cy="20"
              r={ringRadius}
              strokeDasharray={`${percent ?? 0} 100`}
            />
          </svg>
        ) : null}
        {near ? (
          <span className={`context-meter__near is-${near.tone}`}>
            {near.label} {near.percent}%
          </span>
        ) : null}
      </button>
      {open && anchor.current ? (
        <Popover
          anchor={anchor.current}
          label="Conversation and plan"
          onClose={() => setOpen(false)}
          role="dialog"
        >
          <div className="context-meter__panel">
            {context ? (
              <section aria-label="Conversation">
                <div className="context-meter__row">
                  <span>Conversation</span>
                  <span className="ai-usage__words">
                    {context.words}
                    {percent === null ? null : ` · ${percent}%`}
                  </span>
                </div>
                {percent === null ? null : <UsageMeter percent={percent} tone={context.tone} />}
                {compacts ? (
                  <button
                    className="btn btn--small"
                    onClick={() => {
                      setOpen(false);
                      onCompact();
                    }}
                    title="Summarizes earlier messages to make room"
                    type="button"
                  >
                    Compact
                  </button>
                ) : null}
              </section>
            ) : null}
            {limits.length > 0 ? (
              <section aria-label="Plan limits">
                <PlanLimits limits={limits} />
              </section>
            ) : null}
          </div>
        </Popover>
      ) : null}
    </>
  );
}
