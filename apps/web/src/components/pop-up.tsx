import {
  feedbackActions,
  popUpsInView,
  PopUpStore,
  type PopUp as SharedPopUp,
  type PopUpCard as SharedPopUpCard,
  type PopUps as SharedPopUps,
  type PopUpTone,
} from "@opensteer/client/feedback";
import { useStandingPopUpIn } from "@opensteer/client/react";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefCallback,
} from "react";
import { useWindowInForeground } from "../ui-utils.js";
import { Icon, type IconName } from "./icon.js";
import { WindowLayer } from "./window-layer.js";

export { popUpHintMs, type PopUpAction } from "@opensteer/client/feedback";
export type PopUp = SharedPopUp<IconName>;
export type PopUps = SharedPopUps<IconName>;
type Card = SharedPopUpCard<IconName>;

/** The window's pop-ups: what they are for is in the shared store (`PopUpStore`). */
const PopUpContext = createContext<PopUps | null>(null);
interface PopUpPlacement {
  readonly element: HTMLElement;
  /**
   * The end of it away from its message box, or `toolbar`: over a page's own bar, where a native
   * page cannot cover it, one row high.
   */
  readonly at: "head" | "foot" | "toolbar";
}
const PopUpPlacementContext = createContext<((placement: PopUpPlacement | null) => void) | null>(
  null,
);
export const PopUpToolbarContext = createContext<RefCallback<HTMLElement> | undefined>(undefined);
export function usePopUpPlacement() {
  return useContext(PopUpPlacementContext);
}
export function usePopUpToolbar() {
  return useContext(PopUpToolbarContext);
}

/**
 * Mounts the pop-up layer. Nesting is a no-op — the outermost provider owns the
 * layer — so both app roots can mount one without stacking two.
 */
export function PopUpProvider({ children }: { readonly children: ReactNode }) {
  const existing = useContext(PopUpContext);
  if (existing) return <>{children}</>;
  return <PopUpLayer>{children}</PopUpLayer>;
}

function PopUpLayer({ children }: { readonly children: ReactNode }) {
  const [store] = useState(() => new PopUpStore<IconName>());
  const cards = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [placement, setPlacement] = useState<PopUpPlacement | null>(null);
  return (
    <PopUpContext.Provider value={store}>
      <PopUpPlacementContext.Provider value={setPlacement}>
        {children}
      </PopUpPlacementContext.Provider>
      {cards.length > 0 ? <PopUpCards cards={cards} placement={placement} store={store} /> : null}
    </PopUpContext.Provider>
  );
}

function PopUpCards({
  cards,
  placement,
  store,
}: {
  readonly cards: readonly Card[];
  readonly placement: PopUpPlacement | null;
  readonly store: PopUpStore<IconName>;
}) {
  const [layer, setLayer] = useState<HTMLElement | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const looking = useWindowInForeground();
  // The address being typed lies under the pop-ups of a page's own bar: they wait, unseen.
  const [covered, setCovered] = useState(
    () => document.activeElement?.closest(".browser-address") != null,
  );

  const at = placement?.at ?? "head";
  const toolbar = at === "toolbar";
  const shown = useMemo(
    () =>
      popUpsInView(
        cards,
        // Beside a task, a second one would reach the notices above its message box.
        at === "head" ? "one" : toolbar ? { staying: 1, passing: 1 } : { staying: 3, passing: 2 },
      ),
    [at, cards, toolbar],
  );
  const paused =
    focused || !looking || (toolbar && covered) || shown.some(({ key }) => key === hovered);
  const passing = shown
    .filter(({ stays }) => !stays)
    .map(({ key }) => key)
    .join("\n");
  // Time counts only while it is in view and nobody is reading it. One said again starts over:
  // `cards` changes with it.
  useEffect(() => {
    return paused || !passing ? undefined : store.run(passing.split("\n"));
  }, [cards, passing, paused, store]);

  // One that leaves takes the focus in it along without a word.
  useEffect(() => {
    if (!layer?.contains(layer.ownerDocument.activeElement)) setFocused(false);
  }, [cards, layer]);

  // A passing confirmation can briefly take the standing notice’s place.
  // Keep the measured space until the last standing notice leaves.
  const keepRoom = at === "head" && cards.some((card) => card.stays);
  useLayoutEffect(() => {
    if (!layer || !keepRoom) return;
    return () => {
      layer.ownerDocument.documentElement.style.removeProperty("--standing-pop-up-bottom");
    };
  }, [keepRoom, layer]);

  const standing = at === "head" && shown.find((card) => card.stays);
  useLayoutEffect(() => {
    if (!layer) return;
    const root = layer.ownerDocument.documentElement;
    let frame = 0;
    const position = () => {
      const bounds = placement?.element.getBoundingClientRect();
      if (!bounds?.width) {
        for (const side of ["left", "right", "top", "bottom"]) layer.style.removeProperty(side);
        return;
      }
      layer.style.left = `${bounds.left}px`;
      layer.style.right = `${window.innerWidth - bounds.right}px`;
      layer.style.top =
        at === "foot"
          ? "auto"
          : toolbar
            ? `${bounds.top}px`
            : `calc(${bounds.top}px + var(--pop-ups-top))`;
      layer.style.bottom =
        at === "foot"
          ? `calc(${window.innerHeight - bounds.bottom}px + var(--pop-ups-bottom))`
          : "auto";
      layer.style.setProperty("--pop-up-row-height", `${bounds.height}px`);
    };
    // Narrow Settings leaves room for a standing notice. Its edge can move even when
    // the words still fit on the same lines.
    const layout = () => {
      frame = 0;
      position();
      if (standing) {
        const bottom = layer.getBoundingClientRect().bottom;
        root.style.setProperty("--standing-pop-up-bottom", `${bottom}px`);
      }
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(layout);
    };
    layout();
    const observed = placement ? [placement.element] : [];
    if (standing) observed.push(layer);
    const stopResize = observeResize(observed, schedule);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      stopResize();
      window.removeEventListener("resize", schedule);
    };
  }, [at, layer, placement, standing, toolbar]);

  useEffect(() => {
    const address = (event: FocusEvent) =>
      setCovered(
        event.type === "focusin" &&
          event.target instanceof Element &&
          event.target.closest(".browser-address") !== null,
      );
    document.addEventListener("focusin", address);
    document.addEventListener("focusout", address);
    return () => {
      document.removeEventListener("focusin", address);
      document.removeEventListener("focusout", address);
    };
  }, []);

  // The layer is last in the page, a long way by Tab: F6 goes to it and back.
  const from = useRef<HTMLElement | null>(null);
  const back = useCallback(() => {
    const target = from.current;
    from.current = null;
    if (target?.isConnected) target.focus();
  }, []);
  useEffect(() => {
    if (!layer) return;
    const { ownerDocument } = layer;
    const go = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.key !== "F6" ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return;
      event.preventDefault();
      if (layer.contains(ownerDocument.activeElement)) return back();
      const active = ownerDocument.activeElement;
      from.current = active instanceof HTMLElement && active !== ownerDocument.body ? active : null;
      layer.querySelector<HTMLElement>("button")?.focus();
    };
    ownerDocument.addEventListener("keydown", go);
    return () => ownerDocument.removeEventListener("keydown", go);
  }, [back, layer]);
  const close = useCallback(
    (card: Card) => {
      const inside = layer?.contains(layer.ownerDocument.activeElement) ?? false;
      store.close(card.key);
      // Closed from the keyboard, focus goes to the next one, or back to where it came from.
      if (inside)
        queueMicrotask(() => {
          const next = layer?.isConnected ? layer.querySelector<HTMLElement>("button") : null;
          if (next) next.focus();
          else back();
        });
    },
    [back, layer, store],
  );

  return (
    <WindowLayer>
      <section
        aria-label="Pop-ups"
        className={toolbar ? "pop-ups pop-ups--toolbar" : "pop-ups"}
        data-standing={standing ? "" : undefined}
        hidden={toolbar && covered}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}
        onFocus={() => setFocused(true)}
        ref={setLayer}
      >
        {shown.map((card) => (
          <PopUpCard
            card={card}
            key={card.key}
            onAct={() => store.act(card.key)}
            onClose={() => close(card)}
            onHover={(over) => setHovered(over ? card.key : null)}
          />
        ))}
      </section>
    </WindowLayer>
  );
}

const toneIcons: Readonly<Record<PopUpTone, IconName>> = {
  asking: "help-circle",
  done: "check",
  failed: "alert-circle",
  said: "message",
};

function PopUpCard({
  card,
  onAct,
  onClose,
  onHover,
}: {
  readonly card: Card;
  readonly onAct: () => void;
  readonly onClose: () => void;
  readonly onHover: (over: boolean) => void;
}) {
  const { action, detail, icon, title, tone } = card;
  const failed = tone === "failed";
  return (
    <div
      aria-atomic="true"
      className={failed ? "pop-up pop-up--failed" : `pop-up pop-up--${tone}`}
      data-layout={card.layout}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onClose();
      }}
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
      role={failed ? "alert" : "status"}
    >
      <Icon name={icon ?? toneIcons[tone]} />
      <div className="pop-up__words">
        {card.onOpen ? (
          <button className="pop-up__title" type="button" onClick={card.onOpen}>
            {title}
          </button>
        ) : (
          <p className="pop-up__title">{title}</p>
        )}
        {detail ? <p className="pop-up__detail">{detail}</p> : null}
      </div>
      {action ? (
        <button className="pop-up__action" disabled={action.busy} onClick={onAct} type="button">
          {action.label}
        </button>
      ) : null}
      <button
        aria-label={feedbackActions.close}
        className="icon-btn pop-up__close"
        onClick={onClose}
        title={feedbackActions.close}
        type="button"
      >
        <Icon name="close" />
      </button>
    </div>
  );
}

/** `useStandingPopUpIn` this window. */
export function useStandingPopUp(key: string, popUp: PopUp | null): void {
  useStandingPopUpIn(usePopUps(), key, popUp);
}

/**
 * The pop-up API. Safe to call outside a provider — feedback simply goes
 * nowhere rather than throwing in a surface that has no layer mounted.
 */
export function usePopUps(): PopUps {
  return useContext(PopUpContext) ?? noPopUps;
}

const noPopUps: PopUps = {
  done: () => {},
  failed: () => {},
  hint: () => () => {},
  show: () => () => {},
};
