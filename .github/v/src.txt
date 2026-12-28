import {
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { typingTarget } from "../../ui-utils.js";
import { rowPositions, type RowMotion } from "./row-motion.js";
import { nearestSlot, nearestTile, type SortGeometry, type SortSlot } from "./row-sort.js";
import { headCover, restingTop, snapTop } from "./scroll-edges.js";

/** How far a press travels before it lifts the row, as Chrome waits before dragging a tab. */
const liftAfter = 6;
/** How fast a lifted row pushed a whole row past the list's edge scrolls it, per frame. */
const scrollMax = 18;
/** How much of the way left to a whole row a gliding list goes each frame. */
const glide = 0.3;
/** How far outside the sidebar a lifted row is let go of rather than moved. */
const awayAfter = 32;
/** How long rows settle after one joins or leaves the shelf: until then the list moves under it. */
const settling = 300;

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

/**
 * Tiles above the list, which a row can be dragged into, out of and among
 * (⌘←/⌘→ from the keyboard): Tabs' pins. A row held over them is drawn and
 * dragged as the tile it would become, and a tile held over the list as a row.
 */
export interface SortShelf<Model, Row extends SortableRow, Slot extends SortSlot, Move> {
  readonly grid: RefObject<HTMLElement | null>;
  readonly motion: RefObject<RowMotion | null>;
  /** What stands between the tiles and the list: a row held past it changes sides. */
  readonly divider: RefObject<HTMLElement | null>;
  /** What holds both: it keeps its height during a drag, so nothing moves under the pointer. */
  readonly section: RefObject<HTMLElement | null>;
  /** The tiles' keys, in order. */
  readonly tiles: (model: Model) => readonly string[];
  /** Whether this kind of row is ever a tile. */
  readonly takes: (row: Row) => boolean;
  /** Why this row cannot be a tile now, in words for the person, or null when it can. */
  readonly refusal: (key: string) => string | null;
  /** Says it, when the row is dropped on the tiles all the same. */
  readonly refused: (words: string) => void;
  /** The model with the row on the other side, or the same model where it cannot go. */
  readonly cross: (model: Model, key: string, to: SortZone) => Model;
  /** What making `key` the tile at `index`, counted once it is one, asks for. */
  readonly move: (tiles: readonly string[], key: string, index: number) => Move;
  readonly words: (index: number, count: number) => string;
  /** What dropping a tile in the list asks for, every slot being a new place for it, and its words. */
  readonly leave: (pick: SortPick<Row>, slot: Slot) => Move;
  readonly leaveWords: (pick: SortPick<Row>, slot: Slot) => string;
}

/** The two places a row can be held over and dropped in. */
export type SortZone = "list" | "shelf";

/**
 * A lift in progress: the list shows `model` as it was until the drop, but for
 * a row held on the other side of the shelf's divider, which stands there. On
 * the shelf it has no row in the list, so `rows` is empty.
 */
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

/** The list's rows as they stand at rest, the lifted one among them. */
interface Geometry<Row extends SortableRow, Slot extends SortSlot> {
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
}

/** The shelf's tiles as they stand at rest, the lifted one among them. */
interface Tiles {
  readonly keys: readonly string[];
  readonly from: number;
  readonly elements: readonly HTMLElement[];
  /** Each tile's centre, from the grid's top left corner. */
  readonly cells: readonly { readonly x: number; readonly y: number }[];
  readonly step: number;
  readonly bounds: DOMRect;
  /** Where the section starts: a tile pulled far above it is let go of. */
  readonly top: number;
}

interface Drag<Model, Row extends SortableRow, Slot extends SortSlot> {
  readonly pointerId: number;
  /** The row or tile pressed. */
  readonly row: HTMLElement;
  /** What holds the pointer while it is lifted: the list, as the pressed row may change sides. */
  captor: HTMLElement | null;
  readonly key: string;
  readonly startX: number;
  readonly startY: number;
  /** How far right of and below its centre the press caught it; nothing once it changes shape. */
  grabX: number;
  grab: number;
  x: number;
  y: number;
  lifted: boolean;
  /** The model as the row lifted, where it stood then, and where it is held now. */
  model: Model;
  home: SortZone;
  zone: SortZone;
  /** Until when the list may still be moving on its own under the lifted row. */
  chase: number;
  /** The shelf while the row is held on it, as `geometry` is the list while it is there. */
  tiles: Tiles | null;
  geometry: Geometry<Row, Slot> | null;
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
 *
 * With a `shelf`, crossing over is the one other render of a drag: the model it
 * shows then has the row on the other side.
 */
export function useRowSort<Model, Row extends SortableRow, Slot extends SortSlot, Move>(input: {
  /** The order the list shows now. */
  readonly model: Model;
  readonly plan: SortPlan<Model, Row, Slot, Move>;
  readonly movable: boolean;
  /** The part of a row a press lifts it by, and that keeps the focus through a keyboard move. */
  readonly grip: string;
  /** Only an explicit handle with touch-action: none may take over a swipe. */
  readonly touchGrip?: boolean;
  /** Whether the list snaps its rows to its top edge. */
  readonly snap: boolean;
  readonly list: RefObject<HTMLElement | null>;
  readonly motion: RefObject<RowMotion | null>;
  /** The tiles above the list, where it has them and a row may join them now. */
  readonly shelf?: SortShelf<Model, Row, Slot, Move> | null;
  /** Applies a move: the list shows it from the render this call is made in. */
  readonly send: (move: Move, direction?: -1 | 1) => void;
  readonly announce: (words: string) => void;
}): {
  readonly lift: SortLift<Model, Row> | null;
  readonly handle: RowSortHandle;
} {
  const [lift, setLift] = useState<SortLift<Model, Row> | null>(null);
  const latest = useRef({ ...input, lift });
  latest.current = { ...input, lift };
  const drag = useRef<Drag<Model, Row, Slot> | null>(null);
  const refocus = useRef<string | null>(null);

  const finish = (commit: boolean) => {
    // The release point decides, even when no frame has painted it yet: which side first.
    if (commit) cross();
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    current.stop.abort();
    cancelAnimationFrame(current.frame);
    if (current.captor?.hasPointerCapture(current.pointerId))
      current.captor.releasePointerCapture(current.pointerId);
    document.documentElement.removeAttribute("data-row-sorting");
    const { geometry, tiles } = current;
    const { list: listRef, motion, plan, shelf = null } = latest.current;
    const list = listRef.current;
    const grid = shelf?.grid.current ?? null;
    if (!current.lifted) return;
    // The click that ends a drag is not a click on the row.
    const swallow = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
    if (commit && geometry && list) follow(current, geometry, list);
    if (commit && tiles && grid) followTile(current, tiles, grid);
    const refusal = commit ? refusedBy(current, shelf) : null;
    const chosen =
      commit && !current.away && refusal === null ? chosenMove(current, plan, shelf) : null;
    if (list) {
      const positions = rowPositions(list);
      // Released while its scroll moves, the list lands where that scroll was taking it,
      // in the drop's slide; still unsnapped, so it lands exactly there.
      giveWay(current, list);
      const aim =
        current.aim ??
        (current.velocity && latest.current.snap ? landing(list, current.velocity) : null);
      if (aim !== null) list.scrollTop = aim;
      motion.current?.hold(positions, chosen !== null && geometry ? current.key : null);
      list.style.minHeight = "";
    }
    if (grid) shelf?.motion.current?.hold(rowPositions(grid), null);
    settle(current, list, grid, plan);
    const section = shelf?.section.current;
    if (section) section.style.minHeight = section.style.maxHeight = "";
    if (chosen !== null) latest.current.announce(dropWords(current, plan, shelf));
    if (refusal !== null) shelf?.refused(refusal);
    setLift(null);
    if (chosen !== null) latest.current.send(chosen);
  };

  /**
   * Draws the row on the side of the shelf's divider it is now held: a row past
   * it becomes a tile, and a tile past it a row. The divider's own height
   * apart, so it never flickers between the two. True when it has changed
   * sides, with everything placed for the new one.
   */
  const cross = (): boolean => {
    const current = drag.current;
    const { list, motion, plan, shelf } = latest.current;
    const bar = shelf?.divider.current?.getBoundingClientRect();
    if (!current || !shelf || !bar || !list.current) return false;
    const shown = current.tiles ?? current.geometry;
    if (!shown || beside(current, shown.bounds)) return false;
    const { geometry } = current;
    if (geometry && !shelf.takes(geometry.pick.rows[geometry.pick.from]!)) return false;
    // With no tiles yet, all of the divider but its foot is where the first one is dropped.
    const first = shelf.tiles(current.model).length === 0;
    const zone: SortZone =
      current.zone === "shelf"
        ? current.y > bar.bottom
          ? "list"
          : "shelf"
        : current.y < (first ? bar.bottom - bar.height / 4 : bar.top + bar.height / 2)
          ? "shelf"
          : "list";
    if (zone === current.zone) return false;
    if (zone === "shelf" && shelf.refusal(current.key) !== null) return false;
    const model =
      zone === current.home ? current.model : shelf.cross(current.model, current.key, zone);
    if (zone !== current.home && model === current.model) return false;
    const pick = zone === "list" ? plan.pick(model, current.key) : { rows: [], from: -1 };
    if (!pick) return false;
    const grid = shelf.grid.current;
    motion.current?.hold(rowPositions(list.current), null);
    if (grid) shelf.motion.current?.hold(rowPositions(grid), null);
    settle(current, list.current, grid, plan);
    list.current.style.minHeight = "";
    current.zone = zone;
    current.tiles = null;
    current.geometry = null;
    current.slot = -1;
    current.away = false;
    current.velocity = 0;
    current.aim = null;
    current.grab = 0;
    current.grabX = 0;
    current.chase = performance.now() + settling;
    // Committed at once, so no frame shows the row on neither side.
    flushSync(() => setLift({ ...pick, model, key: current.key }));
    return true;
  };

  const paint = () => {
    if (drag.current) drag.current.frame = 0;
    if (!cross()) draw();
  };

  /** Puts the lifted row, and all that makes way for it, where the pointer has them now. */
  const draw = () => {
    const current = drag.current;
    if (!current) return;
    const { geometry, tiles } = current;
    const list = latest.current.list.current;
    const grid = latest.current.shelf?.grid.current;
    const chasing = performance.now() < current.chase;
    if (tiles && grid) {
      followTile(current, tiles, grid);
      if (chasing) schedule();
      return;
    }
    if (!geometry || !list) return;
    // A lifted row pushed past the list's edge scrolls it, faster the further it is
    // pushed (as Chrome's vertical tabs do); a row grabbed at the edge does not. The heading
    // stands at the edge it covers: what is under it is out of sight.
    const box = list.getBoundingClientRect();
    const cover = headCover(list);
    const top = box.top + cover.top;
    const bottom = box.bottom - cover.bottom;
    const centre = current.y - current.grab;
    const reach = geometry.step / 2;
    const past = Math.max(top - (centre - reach), centre + reach - bottom, 0);
    const speed = Math.ceil(scrollMax * Math.min(1, past / geometry.step) ** 2);
    const from = list.scrollTop;
    if (speed) {
      list.scrollTop += top > centre - reach ? -speed : speed;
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
    if (moving || chasing) schedule();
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
    current: Drag<Model, Row, Slot>,
    geometry: Geometry<Row, Slot>,
    list: HTMLElement,
  ) => {
    const origin = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
    const centre = current.y - current.grab - origin;
    const [first, last] = geometry.reach;
    const dy = Math.min(Math.max(centre, first), last) - geometry.centre;
    geometry.elements[geometry.pick.from]!.style.translate = `0 ${dy}px`;
    const away = beside(current, geometry.bounds);
    const plan = latest.current.plan;
    const slot = away
      ? plan.home(geometry.pick, geometry.slots)
      : nearestSlot(geometry.slots, current.slot, centre, geometry.step);
    if (slot === current.slot && away === current.away) return;
    current.slot = slot;
    current.away = away;
    arrange(geometry, slot, away, plan);
  };

  /** The same for a tile on the shelf: under the pointer both ways, the others closing up. */
  const followTile = (current: Drag<Model, Row, Slot>, tiles: Tiles, grid: HTMLElement) => {
    const box = grid.getBoundingClientRect();
    const x = current.x - current.grabX - box.left;
    const y = current.y - current.grab - box.top;
    const rest = tiles.cells[tiles.from]!;
    tiles.elements[tiles.from]!.style.translate = `${x - rest.x}px ${y - rest.y}px`;
    const away = beside(current, tiles.bounds) || current.y < tiles.top - awayAfter;
    const slot = away
      ? tiles.from
      : nearestTile(tiles.cells, Math.max(current.slot, 0), x, y, tiles.step);
    if (slot === current.slot && away === current.away) return;
    current.slot = slot;
    current.away = away;
    arrangeTiles(tiles, slot, away);
  };

  const schedule = () => {
    const current = drag.current;
    if (current && (current.geometry || current.tiles) && current.frame === 0)
      current.frame = requestAnimationFrame(paint);
  };

  const begin = (current: Drag<Model, Row, Slot>) => {
    const { model, plan, shelf } = latest.current;
    const list = latest.current.list.current;
    const pick = plan.pick(model, current.key);
    const tiled = !pick && shelf?.tiles(model).includes(current.key) === true;
    if (!list || !(pick || tiled)) {
      finish(false);
      return;
    }
    current.lifted = true;
    current.model = model;
    current.home = current.zone = tiled ? "shelf" : "list";
    current.captor = list;
    list.setPointerCapture(current.pointerId);
    // A row still sliding from the last reorder lands now, so it sits exactly under the pointer.
    for (const animation of current.row.getAnimations())
      if (animation.id === "row-motion") animation.finish();
    // The list keeps its height while a row is lifted: rows folding away never
    // shorten it, so nothing below moves and the list has nothing to scroll. Its
    // exact height: a rounded one would resize it, and refit its window under the pointer.
    list.style.minHeight = `${list.getBoundingClientRect().height}px`;
    // What holds the shelf keeps its own too, so a row changing sides moves nothing around it.
    const section = shelf?.section.current;
    if (section)
      section.style.minHeight =
        section.style.maxHeight = `${section.getBoundingClientRect().height}px`;
    const { signal } = current.stop;
    // However the list scrolls, the row stays under the pointer, and a snapping list lands on whole rows.
    list.addEventListener("scroll", schedule, { signal });
    list.addEventListener("scrollend", rested, { signal });
    list.addEventListener(
      "lostpointercapture",
      (event) => {
        // Touch transfers implicit capture from the handle to the list on lift.
        if (event.target === list && drag.current === current) finish(false);
      },
      { signal },
    );
    // A drag moves a row, never selects the text it passes.
    window.getSelection()?.removeAllRanges();
    document.documentElement.setAttribute("data-row-sorting", "");
    setLift({ ...(pick ?? { rows: [], from: -1 }), model, key: current.key });
  };

  // Measured once the lift has rendered (rows it folds away gone), before it paints.
  useLayoutEffect(() => {
    const current = drag.current;
    const list = input.list.current;
    if (!lift || !current || current.geometry || current.tiles || !list) return;
    if (current.zone === "shelf") {
      const { shelf } = latest.current;
      const grid = shelf?.grid.current;
      const tiles =
        shelf && grid
          ? tilesOf(grid, shelf.tiles(lift.model), lift.key, list, shelf.section.current ?? grid)
          : null;
      if (!grid || !tiles) return finish(false);
      current.tiles = tiles;
      current.slot = tiles.from;
      grid.setAttribute("data-sorting", "");
      arrangeTiles(tiles, tiles.from, false);
      draw();
      return;
    }
    const elements = lift.rows.map((row) =>
      list.querySelector<HTMLElement>(`:scope > [data-motion-key="${CSS.escape(row.key)}"]`),
    );
    if (elements.some((element) => element === null)) {
      finish(false);
      return;
    }
    const present = elements as HTMLElement[];
    const boxes = present.map((element) => ({
      top: restingTop(element),
      height: element.offsetHeight,
    }));
    const rowGap = parseFloat(getComputedStyle(list).rowGap) || 0;
    const { plan } = latest.current;
    const slots = plan.slots(lift, { boxes, rowGap });
    const from = lift.from;
    // Where layout ends the rows: rows still sliding (a moving group's tabs folding
    // away) would overstate it. The lifted row is among them, so there is a last one.
    const foot = boxes[boxes.length - 1]!;
    const centre = boxes[from]!.top + boxes[from]!.height / 2;
    current.geometry = {
      pick: lift,
      elements: present,
      slots,
      centre,
      // Up to the highest place it can land: a heading above that is never covered.
      reach: [
        Math.max(boxes[from]!.height / 2, Math.min(centre, ...slots.map(({ y }) => y))),
        foot.top + foot.height - boxes[from]!.height / 2,
      ],
      step: boxes[from]!.height + rowGap,
      bounds: (list.closest("nav") ?? list).getBoundingClientRect(),
    };
    current.slot = plan.home(lift, slots);
    list.setAttribute("data-sorting", "");
    present[from]!.setAttribute("data-sort", "lifted");
    arrange(current.geometry, current.slot, false, plan);
    draw();
  }, [lift, input.list]);

  // A keyboard move keeps the moved row focused (the list re-sorted it under the focus);
  // its slide has brought it into view.
  useLayoutEffect(() => {
    const key = refocus.current;
    const list = input.list.current;
    if (!key || !list) return;
    refocus.current = null;
    const at = `:scope > [data-motion-key="${CSS.escape(key)}"]`;
    const row =
      list.querySelector<HTMLElement>(at) ??
      input.shelf?.grid.current?.querySelector<HTMLElement>(at);
    const target = row?.querySelector<HTMLElement>(latest.current.grip);
    if (target && document.activeElement !== target) target.focus({ preventScroll: true });
  });

  const handle = useRef<RowSortHandle>({
    press: (event, key) => {
      if (!latest.current.movable || drag.current) return;
      if (event.button !== 0 || (event.pointerType === "touch" && !latest.current.touchGrip))
        return;
      if (!(event.target as Element).closest(latest.current.grip)) return;
      const stop = new AbortController();
      const box = event.currentTarget.getBoundingClientRect();
      const current: Drag<Model, Row, Slot> = {
        pointerId: event.pointerId,
        row: event.currentTarget,
        captor: null,
        key,
        startX: event.clientX,
        startY: event.clientY,
        grabX: event.clientX - (box.left + box.width / 2),
        grab: event.clientY - (box.top + box.height / 2),
        x: event.clientX,
        y: event.clientY,
        lifted: false,
        model: latest.current.model,
        home: "list",
        zone: "list",
        chase: 0,
        tiles: null,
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
      // A finger resting on a handle can still start a drag. Android may
      // send contextmenu before the lift threshold. A tap uses click.
      if (event.pointerType === "touch") {
        event.currentTarget.addEventListener(
          "contextmenu",
          (menu) => {
            menu.preventDefault();
            menu.stopPropagation();
          },
          options,
        );
      }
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
    },
    keyMove: (event, key) => {
      if (!latest.current.movable || drag.current || typingTarget(event.target)) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      const { model, plan, shelf } = latest.current;
      const tiles = shelf?.tiles(model) ?? [];
      const tile = tiles.indexOf(key);
      // Tiles run across, so their own keys do too.
      const keys = tile < 0 ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
      if (!keys.includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (shelf && tile >= 0) {
        const to = tile + (event.key === "ArrowLeft" ? -1 : 1);
        if (to < 0 || to >= tiles.length) return;
        refocus.current = key;
        const grid = shelf.grid.current;
        if (grid) shelf.motion.current?.hold(rowPositions(grid), null);
        latest.current.announce(shelf.words(to, tiles.length));
        latest.current.send(shelf.move(tiles, key, to));
        return;
      }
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
      latest.current.send(chosen, direction);
    },
    held: () => drag.current?.lifted === true,
  }).current;

  return { lift, handle };
}

/** The tiles as they stand, with the lifted one among them, or null when one is not drawn. */
function tilesOf(
  grid: HTMLElement,
  keys: readonly string[],
  lifted: string,
  list: HTMLElement,
  section: HTMLElement,
): Tiles | null {
  const elements = keys.flatMap((key) => {
    const tile = grid.querySelector<HTMLElement>(`:scope > [data-motion-key="${CSS.escape(key)}"]`);
    return tile ? [tile] : [];
  });
  const from = keys.indexOf(lifted);
  if (from < 0 || elements.length !== keys.length) return null;
  return {
    keys,
    from,
    elements,
    cells: elements.map((tile) => ({
      x: tile.offsetLeft + tile.offsetWidth / 2,
      y: tile.offsetTop + tile.offsetHeight / 2,
    })),
    step: elements[from]!.offsetWidth,
    bounds: (list.closest("nav") ?? section).getBoundingClientRect(),
    top: section.getBoundingClientRect().top,
  };
}

/** Whether the pointer is off to the side of the sidebar, where a drop moves nothing. */
function beside(current: { readonly x: number }, bounds: DOMRect): boolean {
  return current.x < bounds.left - awayAfter || current.x > bounds.right + awayAfter;
}

/** What the drop asks for, or null when the row would stay where it was. */
function chosenMove<Model, Row extends SortableRow, Slot extends SortSlot, Move>(
  { geometry, home, key, slot, tiles }: Drag<Model, Row, Slot>,
  plan: SortPlan<Model, Row, Slot, Move>,
  shelf: SortShelf<Model, Row, Slot, Move> | null,
): Move | null {
  if (tiles)
    return !shelf || (home === "shelf" && slot === tiles.from)
      ? null
      : shelf.move(tiles.keys, key, slot);
  if (!geometry) return null;
  if (home === "list" || !shelf) return plan.move(geometry.pick, geometry.slots, slot);
  return shelf.leave(geometry.pick, geometry.slots[slot]!);
}

/** Why a row dropped on the shelf is no tile, or null when it was not dropped there. */
function refusedBy<Model, Row extends SortableRow, Slot extends SortSlot, Move>(
  { away, geometry, key, y }: Drag<Model, Row, Slot>,
  shelf: SortShelf<Model, Row, Slot, Move> | null,
): string | null {
  const bar = shelf?.divider.current?.getBoundingClientRect();
  if (!shelf || !bar || !geometry || away || y >= bar.top) return null;
  return shelf.takes(geometry.pick.rows[geometry.pick.from]!) ? shelf.refusal(key) : null;
}

/** Where the row was dropped, in words, for the live region. */
function dropWords<Model, Row extends SortableRow, Slot extends SortSlot, Move>(
  { geometry, home, slot, tiles }: Drag<Model, Row, Slot>,
  plan: SortPlan<Model, Row, Slot, Move>,
  shelf: SortShelf<Model, Row, Slot, Move> | null,
): string {
  if (tiles) return shelf?.words(slot, tiles.keys.length) ?? "";
  if (!geometry) return "";
  const at = geometry.slots[slot]!;
  return home === "shelf" && shelf
    ? shelf.leaveWords(geometry.pick, at)
    : plan.words(geometry.pick, at);
}

/** Takes the drag's looks and shifts off everything it moved, and ends both sides' sorting. */
function settle<Model, Row extends SortableRow, Slot extends SortSlot, Move>(
  { geometry, tiles }: Drag<Model, Row, Slot>,
  list: HTMLElement | null,
  grid: HTMLElement | null,
  plan: SortPlan<Model, Row, Slot, Move>,
): void {
  list?.removeAttribute("data-sorting");
  grid?.removeAttribute("data-sorting");
  for (const element of (tiles ?? geometry)?.elements ?? []) {
    shiftRow(element, 0);
    element.removeAttribute("data-sort");
  }
  if (geometry) plan.undress?.(geometry.elements[geometry.pick.from]!);
}

/** Stands every tile where the lifted one at `slot` puts it, reading order kept. */
function arrangeTiles({ cells, elements, from }: Tiles, slot: number, away: boolean): void {
  const gap = away ? from : slot;
  for (const [index, element] of elements.entries()) {
    if (index === from) continue;
    const rest = index > from ? index - 1 : index;
    const to = cells[rest >= gap ? rest + 1 : rest]!;
    const at = cells[index]!;
    const [x, y] = [to.x - at.x, to.y - at.y];
    element.style.translate = x || y ? `${x}px ${y}px` : "";
  }
  elements[from]!.dataset.sort = away ? "away" : "lifted";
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
function giveWay(
  current: { aim: number | null; velocity: number; readonly wrote: number },
  list: HTMLElement,
): void {
  if (current.aim === null || Math.abs(list.scrollTop - current.wrote) <= 0.5) return;
  current.aim = null;
  current.velocity = 0;
}

/**
 * Draws a row `by` pixels from where layout puts it. The list's heading moves its resting place
 * instead (`--sort-shift`), so at an edge it stays there rather than sliding out of view.
 */
function shiftRow(row: HTMLElement, by: number): void {
  if (!row.hasAttribute("data-list-head")) row.style.translate = by ? `0 ${by}px` : "";
  else if (by) row.style.setProperty("--sort-shift", `${by}px`);
  else row.style.removeProperty("--sort-shift");
}

/**
 * Stands every row where `slot` puts it: the rows between the lifted row's
 * place and its slot shift by one row, the lifted row wears the look of where
 * it would land, and a row it would drop onto lights up.
 */
function arrange<Model, Row extends SortableRow, Slot extends SortSlot, Move>(
  geometry: Geometry<Row, Slot>,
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
    shiftRow(element, shift);
    const onto = target.onto === element.dataset.motionKey && !away;
    element.toggleAttribute("data-sort", onto);
    if (onto) element.dataset.sort = "target";
  }
  const lifted = geometry.elements[from]!;
  lifted.dataset.sort = away ? "away" : "lifted";
  plan.dress?.(lifted, geometry.pick, away ? null : target);
}
