import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";

export interface PaneSizeRange {
  defaultValue: number;
  max: number;
  min: number;
  step: number;
}

export type PaneSide = "left" | "right";

/**
 * Where a held seam stands against its pane's limits: inside them (`free`), caught at the
 * default (`detent`), pulled past one (`strain`), far enough under the least that letting go
 * hides the pane (`hide`), or far enough past the sheet beside's floor that letting go hides
 * that sheet (`hide-beside`).
 */
export type PaneEdge = "free" | "detent" | "strain" | "hide" | "hide-beside";

/** Within this many pixels of its default, a pane holds at the default. */
const detentReach = 7;
/** Pulled this far under its least, a pane that can hide offers to; the sheet beside, likewise. */
export const paneHideReach = 72;

export function clampPaneSize(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Where the pointer asks the pane to stand, before its limits: `paneDrag` applies them. */
export function paneSizeFromPointer({
  clientX,
  side,
  startSize,
  startX,
}: {
  clientX: number;
  side: PaneSide;
  startSize: number;
  startX: number;
}): number {
  const direction = side === "left" ? 1 : -1;
  return startSize + (clientX - startX) * direction;
}

/**
 * How far past a limit a pane gives when pulled `overshoot` pixels beyond it: less for each
 * pixel more, and never as far as `reach`.
 */
export function rubberBand(overshoot: number, reach = 40): number {
  return overshoot <= 0 ? 0 : reach * (1 - 1 / ((overshoot * 0.55) / reach + 1));
}

/** The size a held seam shows for the size the pointer asks for, and where that stands. */
export function paneDrag({
  besideMost = null,
  detent,
  hides,
  max,
  min,
  requested,
}: {
  /**
   * The pane's size that leaves the sheet beside at its floor, when pulling the pane far past it
   * offers to hide that sheet; null when it cannot hide.
   */
  besideMost?: number | null;
  /** The default, which catches a pane passing near it. */
  detent: number;
  /** Whether pulling far under the least offers to hide the pane. */
  hides: boolean;
  max: number;
  min: number;
  requested: number;
}): { readonly edge: PaneEdge; readonly size: number } {
  if (requested < min) {
    return {
      edge: hides && requested < min - paneHideReach ? "hide" : "strain",
      size: Math.round(min - rubberBand(min - requested)),
    };
  }
  if (requested > max)
    return {
      edge:
        besideMost !== null && requested > Math.max(max, besideMost) + paneHideReach
          ? "hide-beside"
          : "strain",
      size: Math.round(max + rubberBand(requested - max)),
    };
  if (Math.abs(requested - detent) < detentReach) return { edge: "detent", size: detent };
  return { edge: "free", size: Math.round(requested) };
}

export function paneSizeFromKey({
  key,
  max,
  min,
  side,
  step,
  value,
}: {
  key: string;
  max: number;
  min: number;
  side: PaneSide;
  step: number;
  value: number;
}): number | null {
  if (key === "Home") return min;
  if (key === "End") return max;
  if (key === "ArrowLeft") {
    return clampPaneSize(value + (side === "right" ? step : -step), min, max);
  }
  if (key === "ArrowRight") {
    return clampPaneSize(value + (side === "left" ? step : -step), min, max);
  }
  return null;
}

export function readPersistedPaneSize(
  key: string,
  range: PaneSizeRange,
  storage: Pick<Storage, "getItem"> = localStorage,
): number {
  const stored = Number(storage.getItem(key));
  return Number.isFinite(stored) && stored > 0
    ? clampPaneSize(stored, range.min, range.max)
    : range.defaultValue;
}

/** A pane's width as this device keeps it, and the commit that keeps a new one. */
export function usePersistedPaneSize(key: string, range: PaneSizeRange) {
  const [value, setValue] = useState(() => readPersistedPaneSize(key, range));
  const commit = useCallback(
    (nextValue: number) => {
      const next = clampPaneSize(nextValue, range.min, range.max);
      setValue(next);
      try {
        localStorage.setItem(key, String(next));
      } catch {
        // A preference only: the width still applies for this window.
      }
    },
    [key, range.max, range.min],
  );
  return [value, commit] as const;
}

export interface SpringRun {
  /** Stops where it stands, without finishing. */
  readonly cancel: () => void;
}

/**
 * Eases `from` to `to` on a stiff spring that barely overshoots, showing each whole-pixel step
 * through `show`, then calls `done`. Reduced motion lands at once.
 */
export function springPaneSize(
  from: number,
  to: number,
  show: (size: number) => void,
  done: () => void,
): SpringRun {
  const still = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? true;
  if (from === to || still || typeof requestAnimationFrame !== "function") {
    show(to);
    done();
    return { cancel: () => undefined };
  }
  const stiffness = 420;
  const damping = 34;
  let position = from;
  let velocity = 0;
  let last: number | null = null;
  let frame = requestAnimationFrame(function step(now) {
    // The first frame only sets the clock, so a late first frame never jumps.
    const elapsed = last === null ? 0 : Math.min(32, now - last) / 1000;
    last = now;
    velocity += (-stiffness * (position - to) - damping * velocity) * elapsed;
    position += velocity * elapsed;
    if (Math.abs(position - to) < 0.5 && Math.abs(velocity) < 10) {
      show(to);
      done();
      return;
    }
    show(Math.round(position));
    frame = requestAnimationFrame(step);
  });
  return { cancel: () => cancelAnimationFrame(frame) };
}

/**
 * Follows the pointer along a seam: writes where it is, in pixels from the seam's start, to
 * `--seam-at`, which the pill and its light are drawn at. Kept off React: a style write a move.
 */
export function followSeamPointer(
  seam: HTMLElement,
  event: { clientX: number; clientY: number },
  axis: "x" | "y",
): void {
  const box = seam.getBoundingClientRect();
  const length = axis === "y" ? box.height : box.width;
  const offset = axis === "y" ? event.clientY - box.top : event.clientX - box.left;
  // The pill keeps whole inside the seam, clear of the sheets' rounded corners.
  const inset = Math.min(28, length / 2);
  seam.style.setProperty("--seam-at", `${Math.min(length - inset, Math.max(inset, offset))}px`);
}

/**
 * A seam's pill, the light around it, and what letting go would do: `hint` over the pane,
 * `besideHint` over the sheet beside. Drawn only by CSS.
 */
export function SeamGrip({
  besideHint,
  hint,
}: {
  readonly besideHint?: string | undefined;
  readonly hint?: string | undefined;
}) {
  return (
    <>
      <span aria-hidden className="seam__light" />
      <span aria-hidden className="seam__pill" />
      {hint ? (
        <span aria-hidden className="seam__hint">
          {hint}
        </span>
      ) : null}
      {besideHint ? (
        <span aria-hidden className="seam__hint seam__hint--beside">
          {besideHint}
        </span>
      ) : null}
    </>
  );
}

/** The pill's one pulse as a held seam catches the default. */
export function pulseSeam(seam: HTMLElement): void {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  seam
    .querySelector(".seam__pill")
    ?.animate?.(
      [
        { boxShadow: "0 0 0 0 color-mix(in srgb, var(--ember) 0%, transparent)" },
        { boxShadow: "0 0 0 5px color-mix(in srgb, var(--ember) 24%, transparent)", offset: 0.4 },
        { boxShadow: "0 0 0 0 color-mix(in srgb, var(--ember) 0%, transparent)" },
      ],
      { duration: 240, easing: "ease-out", composite: "add" },
    );
}

/**
 * How many seams are held or settling on this page. While any is, the page's own width
 * transitions and text selection stand aside: one seam coming to rest never lifts that from
 * another still moving.
 */
let seamsMoving = 0;

/** The sheet across the seam from a pane, which a pull far past that sheet's floor hides. */
export interface SeamBeside {
  /** What letting go there does, said over the sheet. */
  readonly hint: string;
  /** The pane's size that leaves the sheet at its floor, read as a gesture begins. */
  readonly most: () => number;
  /**
   * Letting go now would hide the sheet, or no longer would. Once it has hidden the sheet, the
   * seam says nothing more: the owner, whose layout changes, clears it.
   */
  readonly onReach: (reached: boolean) => void;
  readonly onHide: () => void;
}

interface Gesture {
  readonly pointerId: number;
  /** The sheet beside's `most` as the gesture began, or null when it cannot hide. */
  readonly besideMost: number | null;
  readonly startSize: number;
  readonly startX: number;
  edge: PaneEdge;
  size: number;
  frame: number | null;
}

/**
 * The gap between a pane and the sheet beside it, which sizes the pane. Held, the pane follows
 * the pointer a frame at a time through `show`, which writes the size straight to the layout so
 * nothing renders while it moves; past a limit it gives a little and springs back on release; it
 * catches at the default; and, for a pane that can hide, pulled far enough under its least it
 * offers to hide it, as it does the sheet beside, pulled far enough past that sheet's floor.
 * Only the size it lands at is committed.
 */
export function PaneResizeHandle({
  ariaControls,
  ariaLabel,
  beside,
  max,
  min,
  onCommit,
  onHide,
  onMovingChange,
  range,
  show,
  side,
  value,
}: {
  ariaControls: string;
  ariaLabel: string;
  /** The sheet across the seam, when pulling the pane far into it hides it. */
  beside?: SeamBeside | undefined;
  max: number;
  min: number;
  /** The width a gesture ended at: a release, a key, a double-click. */
  onCommit: (value: number) => void;
  /** Hides the pane when it is let go far enough under its least. Without it, the pane only resists. */
  onHide?: (() => void) | undefined;
  /** The pane's size began or stopped moving (held, or settling), for what follows it to slow down. */
  onMovingChange?: ((moving: boolean) => void) | undefined;
  range: PaneSizeRange;
  /** Shows a size while it moves, without rendering: the owner writes it to its layout. */
  show: (value: number) => void;
  side: PaneSide;
  value: number;
}) {
  const handleRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const settling = useRef<SpringRun | null>(null);
  const moving = useRef(false);
  // The size the layout shows now, which leads `value` while the pane moves.
  const shown = useRef(value);
  // Where the pane comes to rest: `value` once the spring in flight commits.
  const resting = useRef(value);
  const latest = useRef({ beside, max, min, onCommit, onHide, onMovingChange, show, value });
  latest.current = { beside, max, min, onCommit, onHide, onMovingChange, show, value };

  useLayoutEffect(() => {
    if (gesture.current || settling.current) return;
    shown.current = value;
    resting.current = value;
  }, [value]);

  const showSize = useCallback((size: number) => {
    shown.current = size;
    latest.current.show(size);
  }, []);

  // Held or settling, the pane's size moves a frame at a time: the page's own width
  // transitions and text selection stand aside until it rests.
  const setMoving = useCallback((next: boolean) => {
    if (moving.current === next) return;
    moving.current = next;
    seamsMoving += next ? 1 : -1;
    document.documentElement.classList.toggle("is-resizing-pane", seamsMoving > 0);
    latest.current.onMovingChange?.(next);
  }, []);

  const markEdge = useCallback((edge: PaneEdge | null) => {
    const handle = handleRef.current;
    if (!handle) return;
    if (edge === null) handle.removeAttribute("data-edge");
    else handle.setAttribute("data-edge", edge);
  }, []);

  /** Moves the pane to `to` on a spring from where it stands, then keeps it there. */
  const settleAt = useCallback(
    (to: number) => {
      settling.current?.cancel();
      settling.current = null;
      resting.current = to;
      setMoving(true);
      let landed = false;
      const run = springPaneSize(shown.current, to, showSize, () => {
        landed = true;
        settling.current = null;
        latest.current.onCommit(to);
        setMoving(false);
      });
      // A spring that lands at once (reduced motion, nowhere to go) is already done.
      if (!landed) settling.current = run;
    },
    [setMoving, showSize],
  );

  /**
   * Ends the gesture. Let go past the hide point (`letGo`), the pane hides; a gesture the
   * pointer did not end (a cancel, a lost capture) keeps the pane, settling within its limits.
   */
  // Limits that change while the pane springs (a window narrowing) bring it to rest within them.
  useLayoutEffect(() => {
    if (!settling.current) return;
    const to = clampPaneSize(resting.current, min, max);
    if (to !== resting.current) settleAt(to);
  }, [max, min, settleAt]);

  const release = useCallback(
    (letGo: boolean) => {
      const current = gesture.current;
      gesture.current = null;
      handleRef.current?.removeAttribute("data-resizing");
      markEdge(null);
      if (!current) return;
      if (current.frame !== null) cancelAnimationFrame(current.frame);
      const { beside, max, min, onHide, value } = latest.current;
      const hide =
        current.edge === "hide" ? onHide : current.edge === "hide-beside" ? beside?.onHide : null;
      if (letGo && hide) {
        // The pane hides, or the sheet beside does, at the size it was held; its owner shows the
        // size it keeps next time.
        shown.current = value;
        resting.current = value;
        setMoving(false);
        hide();
        return;
      }
      if (current.edge === "hide-beside") beside?.onReach(false);
      settleAt(clampPaneSize(current.size, min, max));
    },
    [markEdge, setMoving, settleAt],
  );

  useEffect(
    () => () => {
      // Taken away mid-gesture or mid-spring, the pane keeps where it was going.
      const current = gesture.current;
      gesture.current = null;
      if (current?.frame != null) cancelAnimationFrame(current.frame);
      settling.current?.cancel();
      settling.current = null;
      const { beside, max, min, onCommit } = latest.current;
      if (current?.edge === "hide-beside") beside?.onReach(false);
      if (current) onCommit(clampPaneSize(current.size, min, max));
      else if (moving.current) onCommit(resting.current);
      setMoving(false);
    },
    [setMoving],
  );

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // Caught while it settles, the pane is held from where it stands.
    settling.current?.cancel();
    settling.current = null;
    const detent = clampPaneSize(range.defaultValue, min, max);
    gesture.current = {
      besideMost: beside ? beside.most() : null,
      // Held at the default, it is already caught there: no pulse for the first move.
      edge: paneDrag({ detent, hides: false, max, min, requested: shown.current }).edge,
      frame: null,
      pointerId: event.pointerId,
      size: shown.current,
      startSize: shown.current,
      startX: event.clientX,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.setAttribute("data-resizing", "true");
    followSeamPointer(event.currentTarget, event, "y");
    setMoving(true);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const handle = event.currentTarget;
    followSeamPointer(handle, event, "y");
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const next = paneDrag({
      besideMost: current.besideMost,
      detent: clampPaneSize(range.defaultValue, min, max),
      hides: onHide !== undefined,
      max,
      min,
      requested: paneSizeFromPointer({
        clientX: event.clientX,
        side,
        startSize: current.startSize,
        startX: current.startX,
      }),
    });
    if (next.edge !== current.edge) {
      if (next.edge === "detent") pulseSeam(handle);
      markEdge(next.edge === "free" || next.edge === "detent" ? null : next.edge);
      if ((next.edge === "hide-beside") !== (current.edge === "hide-beside"))
        beside?.onReach(next.edge === "hide-beside");
      current.edge = next.edge;
    }
    current.size = next.size;
    // The pane follows the pointer at most once a frame.
    if (current.frame !== null) return;
    current.frame = requestAnimationFrame(() => {
      current.frame = null;
      if (gesture.current === current) showSize(current.size);
    });
  };

  const handlePointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (gesture.current?.pointerId !== event.pointerId) return;
    // Ended first, so the capture's loss that follows finds nothing left to end.
    release(event.type === "pointerup");
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  // A key moves the pane at once, a step from where it was coming to rest.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (gesture.current) return;
    const next = paneSizeFromKey({
      key: event.key,
      max,
      min,
      side,
      step: range.step,
      value: resting.current,
    });
    if (next === null) return;
    event.preventDefault();
    settling.current?.cancel();
    settling.current = null;
    resting.current = next;
    showSize(next);
    setMoving(false);
    onCommit(next);
  };

  return (
    <div
      aria-controls={ariaControls}
      aria-label={ariaLabel}
      aria-orientation="vertical"
      aria-valuemax={max}
      aria-valuemin={min}
      aria-valuenow={value}
      aria-valuetext={`${value} pixels`}
      className="seam pane-resize-handle"
      data-pane-side={side}
      onDoubleClick={() => settleAt(clampPaneSize(range.defaultValue, min, max))}
      onKeyDown={handleKeyDown}
      onLostPointerCapture={() => release(false)}
      onPointerCancel={handlePointerEnd}
      onPointerDown={handlePointerDown}
      onPointerEnter={(event) => followSeamPointer(event.currentTarget, event, "y")}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerEnd}
      ref={handleRef}
      role="separator"
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
    >
      <SeamGrip besideHint={beside?.hint} hint={onHide ? "Release to hide" : undefined} />
    </div>
  );
}
