import type { TaskStarter } from "@opensteer/client/host";
import { useRef, useState, type ReactNode } from "react";

/**
 * Home: what should your agent do, and the composer that starts it. Tasks are
 * in the sidebar until Done.
 */
export function TasksHome({
  agentHome,
  computer = null,
  composer,
  firstRun,
  header,
  needsAccount = false,
  onConnectAccount,
  onDismiss,
  onSuggestion,
  starters,
  startersHidden = false,
}: {
  /** Agent home's path on the Home computer; null until the Host says. */
  readonly agentHome: string | null;
  /** The selected execution computer, when chosen in the composer. */
  readonly computer?: { readonly home: boolean; readonly name: string } | null;
  readonly composer: ReactNode;
  /** No task yet: a line about where the agent works. */
  readonly firstRun: boolean;
  readonly header?: ReactNode;
  /** No AI account is connected yet. */
  readonly needsAccount?: boolean;
  readonly onConnectAccount?: (() => void) | undefined;
  readonly onDismiss?: ((id: string) => void) | undefined;
  readonly onSuggestion: (starter: TaskStarter) => void;
  readonly starters: readonly TaskStarter[];
  /** The draft holds something of the person's own: no starters, and the held ones come back. */
  readonly startersHidden?: boolean;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [focusedInside, setFocusedInside] = useState(false);
  // While focus is inside Home its cards hold still: new ones wait until focus leaves, and the
  // person's dismissals go at once. Cards first arriving are held; none at all clears the hold.
  const [held, setHeld] = useState<readonly TaskStarter[] | null>(null);
  const holding = focusedInside && starters.length > 0;
  if (!holding && held !== null) setHeld(null);
  else if (holding && held === null) setHeld(starters);
  const shown = startersHidden ? [] : holding ? (held ?? starters) : starters;
  const locationLine =
    computer && !computer.home
      ? `Tasks start on ${computer.name}.`
      : agentHome === null
        ? "Tasks start on your main computer."
        : `Tasks start on your main computer, in ${agentHome}.`;
  return (
    <div className={firstRun ? "thread tasks-home tasks-home--first" : "thread tasks-home"}>
      {header}
      <div className="tasks-home__scroll">
        <div
          className="tasks-home__inner"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null))
              setFocusedInside(false);
          }}
          onFocus={() => setFocusedInside(true)}
          ref={innerRef}
          tabIndex={-1}
        >
          <div className="tasks-home__hero">
            <h1 className="hero__title">What do you want to get done?</h1>
            {firstRun ? (
              <p className="hero__subtitle">
                {locationLine}
                {needsAccount ? (
                  <>
                    {" "}
                    <button className="tasks-home__link" onClick={onConnectAccount} type="button">
                      Connect an AI account
                    </button>{" "}
                    to start.
                  </>
                ) : null}
              </p>
            ) : null}
          </div>
          {composer}
          {shown.length > 0 ? (
            <div className="hero__suggestions">
              {shown.map((starter) => {
                const { id } = starter;
                return (
                  <div className="hero__suggestion-row" key={id ?? starter.title}>
                    <button
                      className={
                        starter.featured
                          ? "hero__suggestion hero__suggestion--featured"
                          : "hero__suggestion"
                      }
                      onClick={() => onSuggestion(starter)}
                      title={starter.text}
                      type="button"
                    >
                      <span className="hero__suggestion-title">{starter.title}</span>
                      <span className="hero__suggestion-detail">{starter.detail}</span>
                    </button>
                    {onDismiss && id ? (
                      <button
                        aria-label={`Dismiss ${starter.title}`}
                        className="hero__suggestion-dismiss"
                        onClick={(event) => {
                          // Keep focus in Home when the focused dismiss button disappears.
                          if (event.currentTarget === document.activeElement) {
                            const row = event.currentTarget.parentElement;
                            const neighbor = row?.nextElementSibling ?? row?.previousElementSibling;
                            const target =
                              neighbor?.querySelector<HTMLElement>(".hero__suggestion") ??
                              innerRef.current?.querySelector<HTMLElement>(
                                "[data-composer-input]",
                              ) ??
                              innerRef.current;
                            target?.focus({ preventScroll: true });
                          }
                          setHeld((cards) => cards && cards.filter((card) => card.id !== id));
                          onDismiss(id);
                        }}
                        type="button"
                      >
                        ×
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
