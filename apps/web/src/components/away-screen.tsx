import { useId, useState, type ReactNode } from "react";
import type { AwayHelp, AwayHome } from "@opensteer/client/feedback";
import { Dialog } from "./dialog.js";
import { SetupFrame, type SetupProgress } from "./first-run/setup-frame.js";
import { Icon } from "./icon.js";

/**
 * When the computer the agents run on can't be reached: the whole window says so, with that
 * computer's name and when it was last seen, and the two things a person can do from here: try
 * again now, or find out what else helps. The caller gives the help, in the words every app
 * shares (`cantOpenText`), and says where it opens: in place in a browser, in a dialog in the
 * desktop app (`helpIn`). It never says "host" or "main computer"; the computer is named as its
 * owner named it.
 */
export function AwayScreen({
  detail,
  help,
  helpIn = "place",
  home = "computer",
  lastSeenAt,
  onRetry,
  progress = null,
  retrying = false,
  signedOut = false,
  suggestion,
  tips = null,
  title,
}: {
  readonly detail: string;
  /**
   * More ways on inside the help, such as starting new here; null for none. Given as a function,
   * it is told how to close the help, for a way on that opens its own dialog in its place.
   */
  readonly help?: ReactNode | ((closeHelp: () => void) => ReactNode);
  /** Where the help opens: in place under the moves, or in a dialog over the screen. */
  readonly helpIn?: "place" | "dialog";
  /** What the computer is, for its picture. */
  readonly home?: AwayHome;
  /** When this computer last heard from it, in milliseconds; null when it never did. */
  readonly lastSeenAt: number | null;
  readonly onRetry: () => void;
  readonly progress?: SetupProgress | null;
  readonly retrying?: boolean;
  /** It was signed out there, not asleep: only signing in there brings it back. */
  readonly signedOut?: boolean;
  /** One quiet line under the moves, such as an offer that only shows now and then. */
  readonly suggestion?: ReactNode;
  /** The help, under its own label, from `cantOpenText`; null offers none. */
  readonly tips?: AwayHelp | null;
  readonly title: string;
}) {
  const [helping, setHelping] = useState(false);
  const tipsId = useId();
  const seen = lastSeenWords(lastSeenAt, new Date());
  const closeHelp = () => setHelping(false);
  const more = (typeof help === "function" ? help(closeHelp) : help) ?? null;
  const asleep = home === "computer" && !signedOut;
  const inPlace = tips !== null && helpIn === "place";
  return (
    <SetupFrame
      art={<AwayArt home={home} signedOut={signedOut} />}
      description={detail}
      progress={progress}
      stepKey={home === "computer" ? (signedOut ? "signed-out" : "asleep") : home}
      title={title}
    >
      {seen ? (
        <p className="away__seen" role="status">
          {seen}
        </p>
      ) : null}
      <div className="away__moves">
        <button
          aria-busy={retrying}
          aria-disabled={retrying}
          className={inPlace ? "btn btn--primary away__retry" : "btn away__retry"}
          onClick={retrying ? undefined : onRetry}
          type="button"
        >
          {retrying ? "Trying…" : "Try again"}
        </button>
        {!tips ? null : inPlace ? (
          <button
            aria-controls={tipsId}
            aria-expanded={helping}
            className="away__help"
            onClick={() => setHelping(!helping)}
            type="button"
          >
            {tips.label}
            <Icon name="chevron-down" />
          </button>
        ) : (
          <button className="btn btn--ghost" onClick={() => setHelping(true)} type="button">
            {tips.label}
          </button>
        )}
      </div>
      {tips && inPlace ? (
        <div className="away__tips" hidden={!helping} id={tipsId}>
          <TipList tips={tips.tips} />
          {suggestion ?? null}
          {more}
        </div>
      ) : (
        <>
          {suggestion ?? null}
          {tips && helping ? (
            <HelpDialog asleep={asleep} help={tips} more={more} onClose={closeHelp} />
          ) : null}
        </>
      )}
    </SetupFrame>
  );
}

/**
 * The computer with a moon on it, or a pause while it is signed out; a server or a Cloud Computer
 * plain, since neither sleeps.
 */
function AwayArt({ home, signedOut }: { readonly home: AwayHome; readonly signedOut: boolean }) {
  if (home !== "computer")
    return (
      <span className="away-art">
        <Icon name={home === "cloud" ? "cloud" : "server"} />
      </span>
    );
  return (
    <span className="away-art">
      <Icon name="desktop" />
      <span className={signedOut ? "away-art__badge away-art__badge--paused" : "away-art__badge"}>
        <Icon name={signedOut ? "pause" : "moon"} />
      </span>
    </span>
  );
}

function TipList({ tips }: { readonly tips: readonly string[] }) {
  return (
    <ul className="away__tip-list">
      {tips.map((tip) => (
        <li key={tip}>{tip}</li>
      ))}
    </ul>
  );
}

/** The shared help in a dialog, under its own label, and whatever else the screen offers. */
function HelpDialog({
  asleep,
  help,
  more,
  onClose,
}: {
  readonly asleep: boolean;
  readonly help: AwayHelp;
  readonly more: ReactNode;
  readonly onClose: () => void;
}) {
  const titleId = useId();
  return (
    <Dialog
      footer={
        <button autoFocus className="btn btn--primary" onClick={onClose} type="button">
          OK
        </button>
      }
      labelledBy={titleId}
      onClose={onClose}
      question={asleep ? { icon: "moon", tone: "amber" } : { icon: "help-circle", tone: "neutral" }}
      title={<span id={titleId}>{help.label}</span>}
    >
      <TipList tips={help.tips} />
      {more}
    </Dialog>
  );
}

/** "Last seen 9:40 PM", "Last seen yesterday", "Last seen Monday", "Last seen March 3". */
export function lastSeenWords(at: number | null, now: Date): string | null {
  if (at === null || !Number.isFinite(at)) return null;
  const then = new Date(at);
  const day = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((day(now) - day(then)) / 86_400_000);
  if (days < 0) return null;
  const when =
    days === 0
      ? then.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
      : days === 1
        ? "yesterday"
        : days < 7
          ? then.toLocaleDateString(undefined, { weekday: "long" })
          : then.toLocaleDateString(undefined, { month: "long", day: "numeric" });
  return `Last seen ${when}`;
}
