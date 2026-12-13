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
 * Where a held seam stands against its pane's limits: inside them (`free`), caught at a detent
 * (`detent`), pulled past one (`strain`), far enough under the least that letting go hides the
 * pane (`hide`), or far enough past the sheet beside's floor that letting go hides that sheet
 * (`hide-beside`).
 */
export type PaneEdge = "free" | "detent" | "strain" | "hide" | "hide-beside";

/** Within this many pixels of a detent, a pane holds at the detent. */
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

/** The detent nearest `size` within reach of it, if any. */
function detentNear(detents: readonly number[], size: number): number | null {
  let caught: number | null = null;
  for (const detent of detents) {
    const distance = Math.abs(size - detent);
    if (distance < detentReach && (caught === null || distance < Math.abs(size - caught)))
      caught = detent;
  }
  return caught;
}

/** The size a held seam shows for the size the pointer asks for, and where that stands. */
export function paneDrag({
  detents,
  hides,
  hidesBeside = false,
  max,
  min,
  requested,
}: {
  /** The sizes that catch a pane passing near them: its default, and any its owner adds. */
  detents: readonly number[];
  /** Whether pulling far under the least offers to hide the pane. */
  hides: boolean;
  /** Whether pulling far past the maximum offers to hide the sheet beside the pane. */
  hidesBeside?: boolean;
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
      edge: hidesBeside && requested > max + paneHideReach ? "hide-beside" : "strain",
      size: Math.round(max + rubberBand(requested - max)),
    };
  const caught = detentNear(detents, requested);
  if (caught !== null) return { edge: "detent", size: caught };
  return { edge: "free", size: Math.round(requested) };
}

/** Where a key moves the pane: a step, which stops at a detent it would pass, or a limit. */
export function paneSizeFromKey({
  detents = [],
  key,
  max,
  min,
  side,
  step,
  value,
}: {
  detents?: readonly number[];
  key: string;
  max: number;
  min: number;
  side: PaneSide;
  step: number;
  value: number;
}): number | null {
  if (key === "Home") return min;
  if (key === "End") return max;
  // An arrow toward the pane's anchored edge narrows it.
  const toward = side === "left" ? "ArrowLeft" : "ArrowRight";
  const away = side === "left" ? "ArrowRight" : "ArrowLeft";
  const direction = key === away ? 1 : key === toward ? -1 : 0;
  if (direction === 0) return null;
  const next = clampPaneSize(value + direction * step, min, max);
  const passed = detents.filter(
    (detent) => (detent - value) * direction > 0 && (next - detent) * direction > 0,
  );
  return passed.length === 0
    ? next
    : passed.reduce((near, detent) =>
        Math.abs(detent - value) < Math.abs(near - value) ? detent : near,
      );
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

interface SeamBox {
  readonly start: number;
  readonly length: number;
}

const seamBoxes = new WeakMap<HTMLElement, SeamBox>();

/** Caches a seam's axis bounds once (on hover/press) so high-frequency pointer moves avoid forced layout. */
export function measureSeamBox(seam: HTMLElement, axis: "x" | "y"): SeamBox {
  const box = seam.getBoundingClientRect();
  const measured: SeamBox = {
    start: axis === "y" ? box.top : box.left,
    length: axis === "y" ? box.height : box.width,
  };
  seamBoxes.set(seam, measured);
  return measured;
}

export function clearSeamBox(seam: HTMLElement): void {
  seamBoxes.delete(seam);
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
  const box = seamBoxes.get(seam) ?? measureSeamBox(seam, axis);
  const offset = (axis === "y" ? event.clientY : event.clientX) - box.start;
  // The pill keeps whole inside the seam, clear of the sheets' rounded corners.
  const inset = Math.min(28, box.length / 2);
  const next = `${Math.min(box.length - inset, Math.max(inset, offset))}px`;
  if (seam.style.getPropertyValue("--seam-at") !== next) {
    seam.style.setProperty("--seam-at", next);
  }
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
  /**
   * Letting go now would hide the sheet, or no longer would. Once it has hidden the sheet, the
   * seam says nothing more: the owner, whose layout changes, clears it.
   */
  readonly onReach: (reached: boolean) => void;
  readonly onHide: () => void;
}

interface Gesture {
  readonly pointerId: number;
  readonly startSize: number;
  readonly startX: number;
  clientY: number;
  edge: PaneEdge;
  size: number;
  /** Whether the pane's size has changed: a press let go without moving it catches at no detent. */
  moved: boolean;
  frame: number | null;
}

/**
 * The gap between a pane and the sheet beside it, which sizes the pane. Held, the pane follows
 * the pointer a frame at a time through `show`, which writes the size straight to the layout so
 * nothing renders while it moves; past a limit it gives a little and springs back on release; it
 * catches at its detents; and, for a pane that can hide, pulled far enough under its least it
 * offers to hide it, as it does the sheet beside, pulled far enough past that sheet's floor.
 * Only a change is committed: the size it lands at, with the detent it chose there. Let go where
 * it was grabbed, caught at no detent, or stepped by a key against a limit, it changes nothing.
 */
export function PaneResizeHandle<Detent extends string = never>({
  ariaControls,
  ariaLabel,
  beside,
  detents,
  max,
  min,
  onCommit,
  onHide,
  onMovingChange,
  range,
  show,
  shownSize,
  side,
  value,
}: {
  ariaControls: string;
  ariaLabel: string;
  /** The sheet across the seam, when pulling the pane far into it hides it. */
  beside?: SeamBeside | undefined;
  /**
   * Named sizes besides the default that catch the pane as it passes and stop a key's step, such
   * as an even split with the sheet beside. Each within the limits.
   */
  detents?: Readonly<Record<Detent, number>> | undefined;
  max: number;
  min: number;
  /**
   * The width a gesture changed the pane to (a release, a key, a double-click) and the detent it
   * chose there: one of `detents`, the default (a double-click, or caught at it), or none.
   */
  onCommit: (value: number, detent: Detent | "default" | null) => void;
  /** Hides the pane when it is let go far enough under its least. Without it, the pane only resists. */
  onHide?: (() => void) | undefined;
  /** The pane's size began or stopped moving (held, or settling), for what follows it to slow down. */
  onMovingChange?: ((moving: boolean) => void) | undefined;
  range: PaneSizeRange;
  /** Shows a size while it moves, without rendering: the owner writes it to its layout. */
  show: (value: number) => void;
  /**
   * The size the pane shows now, for an owner that also moves it without rendering (as the room
   * around it changes): a gesture, a key or a double-click starts from there.
   */
  shownSize?: (() => number) | undefined;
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
  // What the spring in flight commits as it lands: the detent chosen there, if any. Null at rest,
  // and for a spring that only takes the pane back to where it was.
  const committing = useRef<{ readonly detent: Detent | "default" | null } | null>(null);
  // The default catches the pane too, within the limits as they stand, and first: where a named
  // detent stands at the same size, the default is the one chosen.
  const catches = [
    { at: "default" as const, size: clampPaneSize(range.defaultValue, min, max) },
    ...(Object.entries(detents ?? {}) as [Detent, number][]).map(([at, size]) => ({ at, size })),
  ];
  const catchSizes = catches.map((each) => each.size);
  const detentAt = (size: number) => catches.find((each) => each.size === size)?.at ?? null;
  const latest = useRef({
    beside,
    detentAt,
    max,
    min,
    onCommit,
    onHide,
    onMovingChange,
    show,
    shownSize,
    value,
  });
  latest.current = {
    beside,
    detentAt,
    max,
    min,
    onCommit,
    onHide,
    onMovingChange,
    show,
    shownSize,
    value,
  };

  useLayoutEffect(() => {
    if (gesture.current || settling.current) return;
    shown.current = value;
    resting.current = value;
  }, [value]);

  const showSize = useCallback((size: number) => {
    shown.current = size;
    latest.current.show(size);
  }, []);

  // At rest, the pane stands where its owner shows it, which may have moved it since.
  const standAsShown = useCallback(() => {
    const size = latest.current.shownSize?.();
    if (size === undefined || gesture.current || settling.current) return;
    shown.current = size;
    resting.current = size;
  }, []);

  /**
   * What a gesture chose: the size it lands at, with the detent it was caught at once the pane
   * moved. Let go where it was grabbed and caught at none, it chose nothing.
   */
  const chosen = useCallback((current: Gesture) => {
    const { detentAt, max, min } = latest.current;
    const size = clampPaneSize(current.size, min, max);
    const detent = current.moved && current.edge === "detent" ? detentAt(current.size) : null;
    return size === current.startSize && detent === null ? null : { detent, size };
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

  /**
   * Moves the pane to `to` on a spring, then keeps it there, committing it with the detent chosen
   * there; or, without `commit`, only taking it back to where it was.
   */
  const settleAt = useCallback(
    (to: number, commit: { readonly detent: Detent | "default" | null } | null) => {
      settling.current?.cancel();
      settling.current = null;
      resting.current = to;
      committing.current = commit;
      setMoving(true);
      let landed = false;
      const run = springPaneSize(shown.current, to, showSize, () => {
        landed = true;
        settling.current = null;
        committing.current = null;
        if (commit) latest.current.onCommit(to, commit.detent);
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
    if (to !== resting.current) settleAt(to, committing.current);
  }, [max, min, settleAt]);

  const release = useCallback(
    (letGo: boolean) => {
      const current = gesture.current;
      gesture.current = null;
      if (handleRef.current) {
        handleRef.current.removeAttribute("data-resizing");
        clearSeamBox(handleRef.current);
      }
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
        committing.current = null;
        setMoving(false);
        hide();
        return;
      }
      if (current.edge === "hide-beside") beside?.onReach(false);
      const chose = chosen(current);
      // Choosing nothing, it changes nothing: the pane goes back to where it was coming to rest,
      // and a spring the press caught lands as it would have.
      if (chose) settleAt(chose.size, chose);
      else settleAt(clampPaneSize(resting.current, min, max), committing.current);
    },
    [chosen, markEdge, setMoving, settleAt],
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
      const chose = current ? chosen(current) : null;
      if (chose) onCommit(chose.size, chose.detent);
      else if (committing.current)
        onCommit(clampPaneSize(resting.current, min, max), committing.current.detent);
      committing.current = null;
      setMoving(false);
    },
    [chosen, setMoving],
  );

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    // At rest, the pane is held from where its owner shows it; caught while it settles, from
    // where it stands.
    standAsShown();
    settling.current?.cancel();
    settling.current = null;
    gesture.current = {
      // Held at a detent, it is caught there already: it pulses on catching at another size.
      clientY: event.clientY,
      edge: paneDrag({ detents: catchSizes, hides: false, max, min, requested: shown.current })
        .edge,
      frame: null,
      moved: false,
      pointerId: event.pointerId,
      size: shown.current,
      startSize: shown.current,
      startX: event.clientX,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.setAttribute("data-resizing", "true");
    measureSeamBox(event.currentTarget, "y");
    followSeamPointer(event.currentTarget, event, "y");
    setMoving(true);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const handle = event.currentTarget;
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) {
      followSeamPointer(handle, event, "y");
      return;
    }
    current.clientY = event.clientY;
    const next = paneDrag({
      detents: catchSizes,
      hides: onHide !== undefined,
      hidesBeside: beside !== undefined,
      max,
      min,
      requested: paneSizeFromPointer({
        clientX: event.clientX,
        side,
        startSize: current.startSize,
        startX: current.startX,
      }),
    });
    // It pulses as it catches at a detent, even straight from another.
    if (next.edge === "detent" && (current.edge !== "detent" || next.size !== current.size))
      pulseSeam(handle);
    if (next.edge !== current.edge) {
      markEdge(next.edge === "free" || next.edge === "detent" ? null : next.edge);
      if ((next.edge === "hide-beside") !== (current.edge === "hide-beside"))
        beside?.onReach(next.edge === "hide-beside");
      current.edge = next.edge;
    }
    current.size = next.size;
    if (next.size !== current.startSize) current.moved = true;
    // The pane and its pill follow the pointer at most once a frame.
    if (current.frame !== null) return;
    current.frame = requestAnimationFrame(() => {
      current.frame = null;
      if (gesture.current !== current) return;
      followSeamPointer(handle, { clientX: 0, clientY: current.clientY }, "y");
      showSize(current.size);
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

  // A key moves the pane at once, a step from where it was coming to rest, and chooses the
  // detent it lands at. Against a limit it changes nothing, and a spring in flight lands.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (gesture.current) return;
    standAsShown();
    const next = paneSizeFromKey({
      detents: catchSizes,
      key: event.key,
      max,
      min,
      side,
      step: range.step,
      value: resting.current,
    });
    if (next === null) return;
    event.preventDefault();
    if (next === resting.current) return;
    settling.current?.cancel();
    settling.current = null;
    resting.current = next;
    committing.current = null;
    showSize(next);
    setMoving(false);
    onCommit(next, detentAt(next));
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
      onDoubleClick={() => {
        // A reset is chosen even where the pane stands at the default already.
        standAsShown();
        settleAt(clampPaneSize(range.defaultValue, min, max), { detent: "default" });
      }}
      onKeyDown={handleKeyDown}
      onLostPointerCapture={() => release(false)}
      onPointerCancel={handlePointerEnd}
      onPointerDown={handlePointerDown}
      onPointerEnter={(event) => {
        measureSeamBox(event.currentTarget, "y");
        followSeamPointer(event.currentTarget, event, "y");
      }}
      onPointerLeave={(event) => {
        if (!gesture.current) clearSeamBox(event.currentTarget);
      }}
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
