import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icon.js";
import { Popover } from "./popover.js";

/** What the pill says about one connection while it is interrupted. */
export interface ConnectionPillNotice {
  /** Keys the cross-fade when the interruption changes. */
  readonly key: string;
  readonly label: string;
  readonly tone: "muted" | "amber";
  /** An attempt is in flight: the dot breathes only then. */
  readonly trying: boolean;
  readonly action: {
    readonly label: string;
    readonly accessibilityLabel?: string;
    readonly onPress: () => void;
    readonly busy?: boolean;
  } | null;
}

export interface ConnectionDetailsSession {
  readonly key: string;
  readonly name: string;
  readonly state: string;
  readonly onPress: () => void;
}

export interface ConnectionDetailsProps {
  /** The place's mark, drawn beside its name. */
  readonly mark: ReactNode;
  readonly name: string;
  readonly state: string;
  readonly explanation: string;
  readonly action: {
    readonly label: string;
    readonly onPress: () => void;
    readonly busy?: boolean;
  } | null;
  /** "Last connected 9:41 · on your network"; null when nothing is known. */
  readonly meta: string | null;
  /** Other places with trouble, listed after this one. */
  readonly others: readonly ConnectionDetailsSession[];
}

interface ConnectionAnnouncementProps {
  readonly notice: ConnectionPillNotice | null;
  /** The notice also disappears while Home is still reconnecting quietly. */
  readonly ready: boolean;
  /** Which connection it speaks for; the pill stays mounted as the route changes it. */
  readonly source?: string;
  /** A gate is explaining instead: the pill steps aside without announcing a recovery. */
  readonly gated?: boolean;
  readonly recoveredLabel?: string;
}

/**
 * Where an interrupted connection is said, once, over the main column (never
 * the sidebar). Its words are a button that opens the details; its action is
 * a button of its own. Screen readers hear a change of meaning once, and
 * "Connected" only after an interruption was heard.
 */
export const ConnectionPill = memo(function ConnectionPill({
  announce = true,
  details = null,
  detailsHint = "Opens connection details.",
  gated = false,
  notice,
  ready,
  recoveredLabel = "Connected",
  source = "",
}: ConnectionAnnouncementProps & {
  /** False where the caller draws `ConnectionAnnouncement` itself, outside a pill it moves. */
  readonly announce?: boolean;
  readonly details?: ConnectionDetailsProps | null;
  readonly detailsHint?: string;
}) {
  const current = gated ? null : notice;
  // The last notice stays drawn while it leaves.
  const [drawn, setDrawn] = useState(current);
  if (current !== null && current !== drawn) setDrawn(current);
  const leaving = current === null && drawn !== null;
  useLayoutEffect(() => {
    if (!leaving) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setDrawn(null);
      return;
    }
    // A cancelled 150ms fade won't fire animationend.
    const timeout = window.setTimeout(() => setDrawn(null), 250);
    return () => window.clearTimeout(timeout);
  }, [leaving]);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  if (open && (current === null || details === null)) setOpen(false);
  const shown = current ?? drawn;
  // Once in, the capsule and its words don't enter again when the shell moves them to another column.
  const [settled, setSettled] = useState<string | null>(null);
  if (shown === null && settled !== null) setSettled(null);
  return (
    <>
      {announce ? (
        <ConnectionAnnouncement
          gated={gated}
          notice={notice}
          ready={ready}
          recoveredLabel={recoveredLabel}
          source={source}
        />
      ) : null}
      {shown === null ? null : (
        <div
          className={
            leaving
              ? "connection-pill connection-pill--leaving"
              : settled === null
                ? "connection-pill"
                : "connection-pill connection-pill--settled"
          }
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) {
              if (leaving) setDrawn(null);
              else setSettled((value) => value ?? "");
            } else if (event.target instanceof HTMLElement && event.target.dataset["label"])
              setSettled(event.target.dataset["label"]);
          }}
        >
          <button
            aria-description={details === null ? undefined : detailsHint}
            aria-expanded={details === null ? undefined : open}
            className="connection-pill__words"
            disabled={details === null || leaving}
            onClick={() => setOpen((value) => !value)}
            ref={setAnchor}
            type="button"
          >
            <span
              className={[
                "connection-pill__dot",
                shown.tone === "amber" ? "connection-pill__dot--amber" : "",
                shown.trying ? "connection-pill__dot--trying" : "",
              ]
                .filter(Boolean)
                .join(" ")}
            />
            <span
              className={
                settled === shown.key
                  ? "connection-pill__label connection-pill__label--settled"
                  : "connection-pill__label"
              }
              data-label={shown.key}
              key={shown.key}
            >
              {shown.label}
            </span>
          </button>
          {shown.action === null ? null : (
            <button
              aria-busy={shown.action.busy === true ? true : undefined}
              aria-label={shown.action.accessibilityLabel ?? shown.action.label}
              className="connection-pill__action"
              disabled={leaving || shown.action.busy === true}
              onClick={shown.action.busy === true ? undefined : shown.action.onPress}
              type="button"
            >
              {shown.action.label}
            </button>
          )}
        </div>
      )}
      {open && anchor !== null && details !== null ? (
        <Popover
          anchor={anchor}
          below
          className="popover--surface connection-details"
          label={details.name}
          onClose={() => setOpen(false)}
          role="dialog"
        >
          <ConnectionDetails {...details} />
        </Popover>
      ) : null}
    </>
  );
});

/** What screen readers hear of the pill's connection. */
export function ConnectionAnnouncement({
  gated = false,
  notice,
  ready,
  recoveredLabel = "Connected",
  source = "",
}: ConnectionAnnouncementProps) {
  const [spoken, setSpoken] = useState("");
  const announced = useRef<string | null>(null);
  const label = notice?.label ?? null;
  useEffect(() => {
    if (gated) return;
    if (label !== null) {
      announced.current = source;
      setSpoken(label);
      return;
    }
    // A tab switch restarts the quiet period. Remember the interruption until
    // this Home is ready, but never carry it over to another connection.
    const heard = announced.current === source;
    setSpoken(heard && ready ? recoveredLabel : "");
    if (ready || !heard) announced.current = null;
  }, [gated, label, ready, recoveredLabel, source]);
  return (
    <span aria-live="polite" className="visually-hidden">
      {spoken}
    </span>
  );
}

/** The pill's details: which connection, what is going on, and the one thing to do. */
export const ConnectionDetails = memo(function ConnectionDetails(props: ConnectionDetailsProps) {
  return (
    <div className="connection-details__body">
      <div className="connection-details__head">
        {props.mark}
        <span className="connection-details__name">{props.name}</span>
      </div>
      <p className="connection-details__state">{props.state}</p>
      <p className="connection-details__explanation">{props.explanation}</p>
      {props.action === null ? null : (
        <button
          aria-busy={props.action.busy === true}
          className="btn btn--primary btn--small"
          disabled={props.action.busy === true}
          onClick={props.action.onPress}
          type="button"
        >
          {props.action.label}
        </button>
      )}
      {props.meta === null ? null : <p className="connection-details__meta">{props.meta}</p>}
      {props.others.length === 0 ? null : (
        <ul className="connection-details__others">
          {props.others.map((session) => (
            <li key={session.key}>
              <button className="connection-details__other" onClick={session.onPress} type="button">
                <span className="connection-details__other-name">{session.name}</span>
                <span className="connection-details__other-state">{session.state}</span>
                <Icon name="chevron-right" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
});
