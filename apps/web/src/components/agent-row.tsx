import type { ConnectedAgentIdentity, SentencePart } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { SentenceText } from "../ui/address-text.js";
import { AgentMark } from "./settings/agent-mark.js";
import { WorkingRing } from "./workspace/task-mark.js";

/**
 * How an agent's second line reads: the step under way, the ask, that it is stopped, a failure,
 * or what it last did.
 */
export type AgentRowLineTone = "working" | "asking" | "stopped" | "failed" | "quiet";

/**
 * One connected agent on one row, the same wherever agents are listed: who it is (its mark, in the
 * working ring tab rows wear while it works), its name with the quiet word that tells it from a
 * same-named one and where it works now, then, only when there is something to say, one line under
 * it. The caller draws the row's own control around it and what stands at its end.
 */
export function AgentRowContent({
  distinction,
  end,
  identity,
  line,
  nameParts,
  placeParts,
  quoteName = false,
  working,
}: {
  readonly distinction: string | null;
  readonly end: ReactNode;
  readonly identity: Pick<ConnectedAgentIdentity, "initial" | "providerId">;
  /**
   * Names in a step's line ("Used Helium") stand plain, as a trace's do (`quoteNames: false`); a
   * sentence of Opensteer's that names someone keeps them quoted (left unset).
   */
  readonly line: {
    readonly parts: readonly SentencePart[];
    readonly tone: AgentRowLineTone;
    readonly quoteNames?: boolean;
  } | null;
  readonly nameParts: readonly SentencePart[];
  readonly placeParts: readonly SentencePart[];
  /**
   * An agent not yet connected (a sign-in waiting) is only what it says it is, so its name keeps
   * its quotation marks; one in the person's own list does not.
   */
  readonly quoteName?: boolean;
  readonly working: boolean;
}) {
  return (
    <>
      <span className="agent-row__mark">
        <AgentMark identity={identity} size={36} />
        {working ? <WorkingRing /> : null}
      </span>
      <span className="agent-row__text">
        <span className="agent-row__head">
          <span className="agent-row__name">
            <SentenceText parts={nameParts} quoteNames={quoteName} />
          </span>
          {distinction ? <span className="agent-row__distinction">{distinction}</span> : null}
          {placeParts.length > 0 ? (
            <span className="agent-row__place">
              <SentenceText parts={placeParts} quoteNames={false} />
            </span>
          ) : null}
        </span>
        {line ? (
          <span className={`agent-row__line agent-row__line--${line.tone}`}>
            <SentenceText
              parts={line.parts}
              {...(line.quoteNames === undefined ? {} : { quoteNames: line.quoteNames })}
            />
          </span>
        ) : null}
      </span>
      <span className="agent-row__end">{end}</span>
    </>
  );
}

/** At the row's end: a dot while it works (green) or asks (amber), else when it was last used. */
export function AgentRowState({
  time,
  tone,
}: {
  /** "12m", "2h": already worded for the row. */
  readonly time: string | null;
  readonly tone: AgentRowLineTone;
}) {
  if (tone === "working" || tone === "asking")
    return <span aria-hidden className={`agent-row__dot agent-row__dot--${tone}`} />;
  return time ? <span className="agent-row__time">{time}</span> : null;
}
