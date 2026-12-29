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
 * same-named one, then, only when there is something to say, one line under it: what it does or
 * did, with where it works now beside the name unless the line says it; or where it works, when that
 * is all there is. The caller draws the row's own control around it and what stands at its end.
 */
export function AgentRowContent({
  distinction,
  end,
  identity,
  line,
  markSize = 36,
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
  readonly markSize?: 26 | 36;
  readonly nameParts: readonly SentencePart[];
  readonly placeParts: readonly SentencePart[];
  /**
   * An agent not yet connected (a sign-in waiting) is only what it says it is, so its name keeps
   * its quotation marks; one in the person's own list does not.
   */
  readonly quoteName?: boolean;
  readonly working: boolean;
}) {
  const under =
    line ??
    (placeParts.length > 0
      ? { parts: placeParts, tone: "quiet" as const, quoteNames: false }
      : null);
  const names = (parts: readonly SentencePart[]) =>
    parts.flatMap((part) => (typeof part !== "string" && "name" in part ? [part.name] : []));
  const [place] = names(placeParts);
  const placed = place !== undefined && line !== null && !names(line.parts).includes(place);
  return (
    <>
      <span className="agent-row__mark">
        <AgentMark identity={identity} size={markSize} />
        {working ? <WorkingRing /> : null}
      </span>
      <span className="agent-row__text">
        <span className="agent-row__head">
          <span className="agent-row__name">
            <SentenceText parts={nameParts} quoteNames={quoteName} />
          </span>
          {distinction ? <span className="agent-row__distinction">{distinction}</span> : null}
          {placed ? (
            <span className="agent-row__place">
              <SentenceText parts={placeParts} quoteNames={false} />
            </span>
          ) : null}
        </span>
        {under ? (
          <span className={`agent-row__line agent-row__line--${under.tone}`}>
            <SentenceText
              parts={under.parts}
              {...(under.quoteNames === undefined ? {} : { quoteNames: under.quoteNames })}
            />
          </span>
        ) : null}
      </span>
      <span className="agent-row__end">{end}</span>
    </>
  );
}

/**
 * At the row's end: a dot while it works (green) or asks (amber), else when it was last used, but
 * for one the person stopped: that it is stopped is what there is to say.
 */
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
  return time && tone !== "stopped" ? <span className="agent-row__time">{time}</span> : null;
}
