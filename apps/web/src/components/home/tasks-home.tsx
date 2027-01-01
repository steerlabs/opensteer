import { taskMark, type TaskStarter } from "@opensteer/client/host";
import { observeResize } from "@opensteer/shared/resizeObserver";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { visualViewportKeyboardInset } from "../visual-viewport-keyboard.js";
import { ContactAvatar } from "../workspace/task-mark.js";

/**
 * Home: what should your agent do, and the composer that starts it. Tasks are
 * in the sidebar until Done.
 */
export function TasksHome({
  composer,
  contact = null,
  firstRun,
  header,
  needsAccount = false,
  onConnectAccount,
  onDismiss,
  onSuggestion,
  sheet = null,
  starters,
  startersHidden = false,
  title = "What do you want to get done?",
}: {
  readonly composer: ReactNode;
  /** Whoever the first words go to, when they start a chat: the page is that chat, still empty. */
  readonly contact?: {
    readonly name: string;
    readonly intro: string;
    readonly note: string;
  } | null;
  readonly firstRun: boolean;
  readonly header?: ReactNode;
  /** No AI account is connected yet. */
  readonly needsAccount?: boolean;
  readonly onConnectAccount?: (() => void) | undefined;
  readonly onDismiss?: ((id: string) => void) | undefined;
  readonly onSuggestion: (starter: TaskStarter) => void;
  /** On a phone with a place open, Home is the sheet under it, as a conversation is. */
  readonly sheet?: "open" | "closed" | null;
  readonly starters: readonly TaskStarter[];
  /** The draft holds something of the person's own: no starters, and the held ones come back. */
  readonly startersHidden?: boolean;
  readonly title?: string;
}) {
  const innerRef = useRef<HTMLDivElement>(null);
  const [focusedInside, setFocusedInside] = useState(false);
  // The keyboard shortens Home's scrollport, and each new line can push Start task
  // past its foot. Move only Home, and only while the person is writing.
  useEffect(() => {
    const inner = innerRef.current;
    const scroll = inner?.parentElement;
    if (!focusedInside || !inner || !scroll || typeof ResizeObserver === "undefined") return;
    return observeResize([scroll, inner], () => {
      const field = document.activeElement;
      if (!field?.matches("[data-composer-input]") || !inner.contains(field)) return;
      if (!visualViewportKeyboardInset(window)) return;
      const composer = field.closest(".composer");
      if (!composer) return;
      const hidden =
        composer.getBoundingClientRect().bottom - scroll.getBoundingClientRect().bottom;
      if (hidden > 0) scroll.scrollTop += Math.ceil(hidden);
    });
  }, [focusedInside]);

  // While focus is inside Home its cards hold still: new ones wait until focus leaves, and the
  // person's dismissals go at once. Cards first arriving are held; none at all clears the hold.
  const [held, setHeld] = useState<readonly TaskStarter[] | null>(null);
  const holding = focusedInside && starters.length > 0;
  if (!holding && held !== null) setHeld(null);
  else if (holding && held === null) setHeld(starters);
  const shown = startersHidden ? [] : holding ? (held ?? starters) : starters;
  return (
    <div
      className={[
        "thread tasks-home",
        contact ? "tasks-home--contact" : firstRun ? "tasks-home--first" : "",
        sheet ? `thread--sheet thread--sheet-${sheet}` : "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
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
            {contact ? (
              <>
                <ContactAvatar size={72} mark={taskMark({ icon: null })} name={contact.name} />
                <h1 className="hero__title">{contact.name}</h1>
                <p className="hero__subtitle">{contact.intro}</p>
                <p className="hero__subtitle tasks-home__note">{contact.note}</p>
              </>
            ) : (
              <h1 className="hero__title">{title}</h1>
            )}
            {firstRun && needsAccount ? (
              <p className="hero__subtitle">
                <button className="tasks-home__link" onClick={onConnectAccount} type="button">
                  Connect an AI account
                </button>{" "}
                to start.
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
