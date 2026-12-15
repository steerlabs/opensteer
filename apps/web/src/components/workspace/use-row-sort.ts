import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { typingTarget } from "../../ui-utils.js";
import { rowPositions, type RowMotion } from "./row-motion.js";
import { nearestSlot, type SortGeometry, type SortSlot } from "./row-sort.js";
import { snapTop } from "./scroll-edges.js";

/** How far a press travels before it lifts the row, as Chrome waits before dragging a tab. */
const liftAfter = 6;
/** How fast a lifted row pushed a whole row past the list's edge scrolls it, per frame. */
const scrollMax = 18;
/** How much of the way left to a whole row a gliding list goes each frame. */
const glide = 0.3;

/** A row drag-and-drop moves or moves past: a `[data-motion-key]` child of the list. */
export interface SortableRow {
  readonly key: string;
}

/** The rows a drag sees, and which of them is lifted. */
export interface SortPick<Row extends SortableRow> {
  readonly rows: readonly Row[];
  readonly from: number;
}

/**
 * What one list's rows mean to drag-and-drop: which rows a lift sees, where
 * the lifted row can land, and what landing there asks for. Pure, so each
 * list's own rules are tested without a pointer.
 */
export interface SortPlan<Model, Row extends SortableRow, Slot extends SortSlot, Move> {
  /** The rows a lift of `key` sees in layout order, or null when that row does not move. */
  readonly pick: (model: Model, key: string) => SortPick<Row> | null;
  /** Every place the lifted row can land; without geometry (the keyboard), every `y` is 0. */
  readonly slots: (pick: SortPick<Row>, geometry: SortGeometry | null) => readonly Slot[];
  /** The slot the lifted row already stands in. */
  readonly home: (pick: SortPick<Row>, slots: readonly Slot[]) => number;
  /** What a drop on `slot` asks for, or null when everything would stay where it is. */
  readonly move: (pick: SortPick<Row>, slots: readonly Slot[], slot: number) => Move | null;
  /** Where a slot is, in words, for the live region. */
  readonly words: (pick: SortPick<Row>, slot: Slot) => string;
  /** Dresses the lifted row as where it would land; `slot` is null while it is held away. */
  readonly dress?: (lifted: HTMLElement, pick: SortPick<Row>, slot: Slot | null) => void;
  /** Undoes `dress` at the drop. */
  readonly undress?: (lifted: HTMLElement) => void;
}

/** A lift in progress: the list shows `model` as it was until the drop. */
export interface SortLift<Model, Row extends SortableRow> extends SortPick<Row> {
  readonly model: Model;
  readonly key: string;
}

/** What rows call: stable for the life of the list, so memoized rows never re-render for it. */
export interface RowSortHandle {
  readonly press: (event: ReactPointerEvent<HTMLElement>, key: string) => void;
  readonly keyMove: (event: ReactKeyboardEvent<HTMLElement>, key: string) => void;
  /** Whether a row is lifted: until the drop the list stands as it was, every row in it. */
  readonly held: () => boolean;
}

interface Drag<Row extends SortableRow, Slot extends SortSlot> {
  readonly pointerId: number;
  readonly row: HTMLElement;
  readonly key: string;
  readonly startX: number;
  readonly startY: number;
  /** How far below the row's centre the press caught it. */
  readonly grab: number;
  x: number;
  y: number;
  lifted: boolean;
  geometry: {
    readonly pick: SortPick<Row>;
    readonly elements: readonly HTMLElement[];
    readonly slots: readonly Slot[];
    /** The lifted row's centre where layout puts it, in the list's scrolled content. */
    readonly centre: number;
    /**
     * How far the lifted row's centre is drawn: inside the list's rows, since
     * a row drawn past them would lengthen what the list scrolls, and a drag
     * at the foot would scroll on into empty space.
     */
    readonly reach: readonly [number, number];
    readonly step: number;
    readonly bounds: DOMRect;
  } | null;
  slot: number;
  away: boolean;
  frame: number;
  /**
   * How far the push at an edge last scrolled the list in a frame, up or
   * down; the glide after it goes no faster. 0 while the drag moves no scroll.
   */
  velocity: number;
  /** The whole row the list glides to, its scroll having stopped between rows. */
  aim: number | null;
  /** Where the glide last left the list's scroll: anywhere else, the person has scrolled it. */
  wrote: number;
  readonly stop: AbortController;
}

/**
 * Drag-and-drop and ⌘↑/⌘↓ for one list of rows; `plan` says what its rows
 * mean. While a row is lifted nothing renders: the pointer moves the row and
 * its neighbours by `translate` alone, and React renders twice — when the row
 * lifts and when it drops. The drop sends one move, which the list must show
 * in the same render (its owner applies it at once), so `RowMotion` slides
 * every row from where it stood and keeps the moved row in view.
 *
 * In a list that snaps (`snap`), a lifted row turns the snap off (its
 * neighbours move under it), so the drag lands the list on whole rows itself
 * whenever its scroll stops — a push at an edge, or the person's own scroll —
 * as the snap would: the drop then moves only the rows the new order moves.
 */
export function useRowSort<Model, Row extends SortableRow, Slot extends SortSlot, Move>(input: {
  /** The order the list shows now. */
  readonly model: Model;
  readonly plan: SortPlan<Model, Row, Slot, Move>;
  readonly movable: boolean;
  /** The part of a row a press lifts it by, and that keeps the focus through a keyboard move. */
  readonly grip: string;
  /** Whether the list snaps its rows to its top edge. */
  readonly snap: boolean;
  readonly list: RefObject<HTMLElement | null>;
  readonly motion: RefObject<RowMotion | null>;
  /** Applies a move: the list shows it from the render this call is made in. */
  readonly send: (move: Move) => void;
  readonly announce: (words: string) => void;
}): {
  readonly lift: SortLift<Model, Row> | null;
  readonly handle: RowSortHandle;
} {
  const [lift, setLift] = useState<SortLift<Model, Row> | null>(null);
  const latest = useRef(input);
  latest.current = input;
  const drag = useRef<Drag<Row, Slot> | null>(null);
  const refocus = useRef<string | null>(null);

  const finish = (commit: boolean) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    current.stop.abort();
    cancelAnimationFrame(current.frame);
    if (current.row.hasPointerCapture(current.pointerId))
      current.row.releasePointerCapture(current.pointerId);
    document.documentElement.removeAttribute("data-row-sorting");
    const geometry = current.geometry;
    const { list: listRef, motion, plan } = latest.current;
    const list = listRef.current;
    if (!current.lifted) return;
    // The click that ends a drag is not a click on the row.
    const swallow = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
    // The release point decides, even when no frame has painted it yet.
    if (commit && geometry && list) follow(current, geometry, list);
    const chosen =
      commit && geometry && !current.away
        ? plan.move(geometry.pick, geometry.slots, current.slot)
        : null;
    if (list) {
      const positions = rowPositions(list);
      // Released while its scroll moves, the list lands where that scroll was taking it,
      // in the drop's slide; still unsnapped, so it lands exactly there.
      giveWay(current, list);
      const aim =
        current.aim ??
        (current.velocity && latest.current.snap ? landing(list, current.velocity) : null);
      if (aim !== null) list.scrollTop = aim;
      motion.current?.hold(positions, chosen ? current.key : null);
      list.removeAttribute("data-sorting");
      list.style.minHeight = "";
      for (const element of geometry?.elements ?? []) {
        element.style.translate = "";
        element.removeAttribute("data-sort");
      }
      if (geometry) plan.undress?.(geometry.elements[geometry.pick.from]!);
    }
    if (chosen !== null && geometry)
      latest.current.announce(plan.words(geometry.pick, geometry.slots[current.slot]!));
    setLift(null);
    if (chosen !== null) latest.current.send(chosen);
  };

  const paint = () => {
    const current = drag.current;
    const geometry = current?.geometry;
    const list = latest.current.list.current;
    if (!current || !geometry || !list) return;
    current.frame = 0;
    // A lifted row pushed past the list's edge scrolls it, faster the further it is
    // pushed (as Chrome's vertical tabs do); a row grabbed at the edge does not.
    const view = list.getBoundingClientRect();
    const centre = current.y - current.grab;
    const reach = geometry.step / 2;
    const past = Math.max(view.top - (centre - reach), centre + reach - view.bottom, 0);
    const speed = Math.ceil(scrollMax * Math.min(1, past / geometry.step) ** 2);
    const from = list.scrollTop;
    if (speed) {
      list.scrollTop += view.top > centre - reach ? -speed : speed;
      current.velocity = list.scrollTop - from;
      current.aim = null;
    } else if (!latest.current.snap) {
      current.velocity = 0;
    } else {
      giveWay(current, list);
      // The push stopped: the list glides on to the whole row it would come to rest at.
      if (current.aim === null && current.velocity) current.aim = landing(list, current.velocity);
      if (current.aim !== null) {
        const left = current.aim - from;
        // No faster than the push had it moving, slowing as the row nears.
        const step = Math.min(
          Math.abs(current.velocity) || Infinity,
          Math.max(1, Math.abs(left) * glide),
        );
        list.scrollTop = Math.abs(left) <= step ? current.aim : from + Math.sign(left) * step;
        current.wrote = list.scrollTop;
        if (Math.abs(left) <= step) {
          current.aim = null;
          current.velocity = 0;
        }
      }
    }
    follow(current, geometry, list);
    const moving = speed ? current.velocity !== 0 : current.aim !== null;
    if (moving) current.frame = requestAnimationFrame(paint);
  };

  /** A scroll of the person's own that stopped between rows lands on whole rows, gliding. */
  const rested = () => {
    const current = drag.current;
    const list = latest.current.list.current;
    if (!current || !list || !latest.current.snap) return;
    giveWay(current, list);
    // The drag's own scroll lands where it was going.
    if (current.velocity || current.aim !== null) return;
    const aim = snapTop(list);
    if (Math.abs(aim - list.scrollTop) <= 0.5) return;
    current.aim = aim;
    current.wrote = list.scrollTop;
    schedule();
  };

  /**
   * Puts the lifted row under the pointer, as far as the list's rows reach,
   * and the others where the pointer's slot puts them. Where the list's
   * content stands is read afresh each time, so the list scrolling for any
   * reason (a group folding, the drag pushing past an edge) never parts the
   * row from the pointer.
   */
  const follow = (
    current: Drag<Row, Slot>,
    geometry: NonNullable<Drag<Row, Slot>["geometry"]>,
    list: HTMLElement,
  ) => {
    const origin = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
    const centre = current.y - current.grab - origin;
    const [first, last] = geometry.reach;
    const dy = Math.min(Math.max(centre, first), last) - geometry.centre;
    geometry.elements[geometry.pick.from]!.style.translate = `0 ${dy}px`;
    const away = current.x < geometry.bounds.left - 32 || current.x > geometry.bounds.right + 32;
    const plan = latest.current.plan;
    const slot = away
      ? plan.home(geometry.pick, geometry.slots)
      : nearestSlot(geometry.slots, current.slot, centre, geometry.step);
    if (slot === current.slot && away === current.away) return;
    current.slot = slot;
    current.away = away;
    arrange(geometry, slot, away, plan);
  };

  const schedule = () => {
    const current = drag.current;
    if (current && current.geometry && current.frame === 0)
      current.frame = requestAnimationFrame(paint);
  };

  const begin = (current: Drag<Row, Slot>) => {
    const { model, plan } = latest.current;
    const pick = plan.pick(model, current.key);
    if (!pick) {
      finish(false);
      return;
    }
    current.lifted = true;
    current.row.setPointerCapture(current.pointerId);
    // A row still sliding from the last reorder lands now, so it sits exactly under the pointer.
    for (const animation of current.row.getAnimations())
      if (animation.id === "row-motion") animation.finish();
    // The list keeps its height while a row is lifted: rows folding away never
    // shorten it, so nothing below moves and the list has nothing to scroll. Its
    // exact height: a rounded one would resize it, and refit its window under the pointer.
    const list = latest.current.list.current;
    if (list) list.style.minHeight = `${list.getBoundingClientRect().height}px`;
    // A drag moves a row, never selects the text it passes.
    window.getSelection()?.removeAllRanges();
    document.documentElement.setAttribute("data-row-sorting", "");
    setLift({ ...pick, model, key: current.key });
  };

  // Measured once the lift has rendered (rows it folds away gone), before it paints.
  useLayoutEffect(() => {
    const current = drag.current;
    const list = input.list.current;
    if (!lift || !current || current.geometry || !list) return;
    const elements = lift.rows.map((row) =>
      list.querySelector<HTMLElement>(`:scope > [data-motion-key="${CSS.escape(row.key)}"]`),
    );
    if (elements.some((element) => element === null)) {
      finish(false);
      return;
    }
    const present = elements as HTMLElement[];
    const boxes = present.map((element) => ({
      top: element.offsetTop,
      height: element.offsetHeight,
    }));
    const rowGap = parseFloat(getComputedStyle(list).rowGap) || 0;
    const { plan } = latest.current;
    const slots = plan.slots(lift, { boxes, rowGap });
    const from = lift.from;
    // Where layout ends the rows: rows still sliding (a moving group's tabs folding
    // away) would overstate it. The lifted row is among them, so there is a last one.
    const foot = boxes[boxes.length - 1]!;
    current.geometry = {
      pick: lift,
      elements: present,
      slots,
      centre: boxes[from]!.top + boxes[from]!.height / 2,
      reach: [boxes[from]!.height / 2, foot.top + foot.height - boxes[from]!.height / 2],
      step: boxes[from]!.height + rowGap,
      bounds: (list.closest("nav") ?? list).getBoundingClientRect(),
    };
    current.slot = plan.home(lift, slots);
    // However the list scrolls, the row stays under the pointer, and a snapping list lands on whole rows.
    list.addEventListener("scroll", schedule, { signal: current.stop.signal });
    list.addEventListener("scrollend", rested, { signal: current.stop.signal });
    list.setAttribute("data-sorting", "");
    present[from]!.setAttribute("data-sort", "lifted");
    arrange(current.geometry, current.slot, false, plan);
    paint();
  }, [lift, input.list]);

  // A keyboard move keeps the moved row focused (the list re-sorted it under the focus);
  // its slide has brought it into view.
  useLayoutEffect(() => {
    const key = refocus.current;
    const list = input.list.current;
    if (!key || !list) return;
    refocus.current = null;
    const row = list.querySelector<HTMLElement>(`:scope > [data-motion-key="${CSS.escape(key)}"]`);
    const target = row?.querySelector<HTMLElement>(latest.current.grip);
    if (target && document.activeElement !== target) target.focus({ preventScroll: true });
  });

  const handle = useRef<RowSortHandle>({
    press: (event, key) => {
      if (!latest.current.movable || drag.current) return;
      if (event.button !== 0 || event.pointerType === "touch") return;
      if (!(event.target as Element).closest(latest.current.grip)) return;
      const stop = new AbortController();
      const current: Drag<Row, Slot> = {
        pointerId: event.pointerId,
        row: event.currentTarget,
        key,
        startX: event.clientX,
        startY: event.clientY,
        grab: (() => {
          const box = event.currentTarget.getBoundingClientRect();
          return event.clientY - (box.top + box.height / 2);
        })(),
        x: event.clientX,
        y: event.clientY,
        lifted: false,
        geometry: null,
        slot: -1,
        away: false,
        frame: 0,
        velocity: 0,
        aim: null,
        wrote: 0,
        stop,
      };
      drag.current = current;
      const options = { signal: stop.signal } as const;
      window.addEventListener(
        "pointermove",
        (move) => {
          if (move.pointerId !== current.pointerId) return;
          current.x = move.clientX;
          current.y = move.clientY;
          if (!current.lifted) {
            if (Math.hypot(current.x - current.startX, current.y - current.startY) >= liftAfter)
              begin(current);
            return;
          }
          schedule();
        },
        options,
      );
      window.addEventListener(
        "pointerup",
        (up) => {
          if (up.pointerId !== current.pointerId) return;
          current.x = up.clientX;
          current.y = up.clientY;
          finish(true);
        },
        options,
      );
      window.addEventListener(
        "pointercancel",
        (cancel) => {
          if (cancel.pointerId === current.pointerId) finish(false);
        },
        options,
      );
      window.addEventListener(
        "keydown",
        (key) => {
          if (key.key !== "Escape" || !current.lifted) return;
          key.preventDefault();
          key.stopPropagation();
          finish(false);
        },
        { capture: true, signal: stop.signal },
      );
      window.addEventListener("blur", () => finish(false), options);
      current.row.addEventListener(
        "lostpointercapture",
        () => {
          if (drag.current === current && current.lifted) finish(false);
        },
        options,
      );
    },
    keyMove: (event, key) => {
      if (!latest.current.movable || drag.current || typingTarget(event.target)) return;
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      const { model, plan } = latest.current;
      const pick = plan.pick(model, key);
      if (!pick) return;
      // One step to the next place that moves the row; onto a row is a drop's alone.
      const slots = plan.slots(pick, null).filter((slot) => slot.onto === null);
      const direction = event.key === "ArrowUp" ? -1 : 1;
      let chosen: Move | null = null;
      let slot = plan.home(pick, slots);
      while (chosen === null) {
        slot += direction;
        if (slot < 0 || slot >= slots.length) return;
        chosen = plan.move(pick, slots, slot);
      }
      refocus.current = key;
      const list = latest.current.list.current;
      if (list) latest.current.motion.current?.hold(rowPositions(list), key);
      latest.current.announce(plan.words(pick, slots[slot]!));
      latest.current.send(chosen);
    },
    held: () => drag.current?.lifted === true,
  }).current;

  return { lift, handle };
}

/**
 * The whole row a list scrolling `velocity` a frame comes to rest at, gliding
 * on as `paint` does: of those ahead of it, the one nearest where that glide
 * would carry it. It never turns back on the scroll.
 */
function landing(list: HTMLElement, velocity: number): number {
  return snapTop(list, null, list.scrollTop + velocity / glide, Math.sign(velocity));
}

/** A glide the person's own scroll has moved the list under gives way to it: its end lands the list. */
function giveWay<Row extends SortableRow, Slot extends SortSlot>(
  current: Drag<Row, Slot>,
  list: HTMLElement,
): void {
  if (current.aim === null || Math.abs(list.scrollTop - current.wrote) <= 0.5) return;
  current.aim = null;
  current.velocity = 0;
}

/**
 * Stands every row where `slot` puts it: the rows between the lifted row's
 * place and its slot shift by one row, the lifted row wears the look of where
 * it would land, and a row it would drop onto lights up.
 */
function arrange<Model, Row extends SortableRow, Slot extends SortSlot, Move>(
  geometry: NonNullable<Drag<Row, Slot>["geometry"]>,
  slot: number,
  away: boolean,
  plan: SortPlan<Model, Row, Slot, Move>,
): void {
  const target = geometry.slots[slot]!;
  const from = geometry.pick.from;
  const gap = away || target.gap === null ? from : target.gap;
  for (const [index, element] of geometry.elements.entries()) {
    if (index === from) continue;
    const rest = index > from ? index - 1 : index;
    const shift = (rest >= gap ? geometry.step : 0) - (index > from ? geometry.step : 0);
    element.style.translate = shift ? `0 ${shift}px` : "";
    const onto = target.onto === element.dataset.motionKey && !away;
    element.toggleAttribute("data-sort", onto);
    if (onto) element.dataset.sort = "target";
  }
  const lifted = geometry.elements[from]!;
  lifted.dataset.sort = away ? "away" : "lifted";
  plan.dress?.(lifted, geometry.pick, away ? null : target);
}
