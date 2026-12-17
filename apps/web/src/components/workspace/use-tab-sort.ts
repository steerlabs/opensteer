import { useMemo, useRef, useState, type RefObject } from "react";
import type { TabStrip } from "@opensteer/client/host";
import type { RowMotion } from "./row-motion.js";
import {
  homeSlot,
  listHeadMove,
  movedStrip,
  moveTo,
  pinMove,
  slotMove,
  slotWords,
  sortSlots,
  type SortRow,
  type SortSlot,
  type TabMove,
} from "./tab-sort.js";
import { useRowSort, type RowSortHandle, type SortPlan, type SortShelf } from "./use-row-sort.js";

/**
 * A lift in progress: the strip shows as it was until the drop, but for the
 * lifted tab, which stands where it is held: a row in the list, a tile among
 * the pins.
 */
export interface TabSortLift {
  readonly strip: TabStrip;
  readonly key: string;
  /** The group being moved; its tabs fold under its header while it moves. */
  readonly groupId: string | null;
}

/** The pins above the list, as a drag meets them. */
export type TabSortPins = Pick<
  SortShelf<TabStrip, SortRow, SortSlot, TabMove>,
  "divider" | "grid" | "motion" | "refusal" | "refused" | "section"
>;

/**
 * Drag-and-drop and ⌘↑/⌘↓ for the tab list, on `useRowSort`, and with `pins`
 * a tab's way into them, out of them and among them. The drop shows
 * its move over the Host's order at once, in the same render, until the Host
 * answers; then the Host's order alone, which is the move, or, refused or
 * unanswered, the order as it was, with the person told.
 */
export function useTabSort(input: {
  /** The Host's order, as this list draws it. */
  readonly strip: TabStrip;
  /** The rows drag-and-drop sees in a strip. */
  readonly rowsOf: (strip: TabStrip) => readonly SortRow[];
  readonly movable: boolean;
  readonly list: RefObject<HTMLElement | null>;
  readonly motion: RefObject<RowMotion | null>;
  /** The pins, where this person's tabs can be pinned; null where they cannot. */
  readonly pins?: TabSortPins | null;
  /** Sends a move; settles once the Host has answered it, or null when nothing was sent. */
  readonly move: (move: TabMove) => Promise<unknown> | null;
  readonly announce: (words: string) => void;
  readonly title: (row: SortRow) => string;
}): {
  readonly lift: TabSortLift | null;
  /** The order the list shows: the Host's, with the moves it has not answered yet. */
  readonly strip: TabStrip;
  readonly handle: RowSortHandle;
} {
  const [sent, setSent] = useState<readonly TabMove[]>([]);
  const strip = useMemo(() => sent.reduce(movedStrip, input.strip), [sent, input.strip]);
  const latest = useRef(input);
  latest.current = input;
  // Reads the latest inputs when called, so the plan stays one object for the list's life.
  const plan = useRef<SortPlan<TabStrip, SortRow, SortSlot, TabMove>>({
    pick: (shown, key) => {
      const rows = latest.current.rowsOf(shown);
      const lifted = rows.find((row) => row.key === key);
      if (!lifted) return null;
      // A moving group's tabs fold under its header for the whole move.
      const folded =
        lifted.kind === "group"
          ? rows.filter((row) => row.kind !== "tab" || row.group?.id !== lifted.groupId)
          : rows;
      return { rows: folded, from: folded.indexOf(lifted) };
    },
    slots: ({ rows, from }, geometry) => sortSlots(rows, from, geometry),
    home: ({ rows, from }, slots) => homeSlot(rows, from, slots),
    move: ({ rows, from }, slots, slot) => slotMove(rows, from, slots, slot),
    words: ({ rows, from }, slot) => slotWords(rows, from, slot, latest.current.title),
    dress: (lifted, { rows, from }, slot) => {
      if (rows[from]!.kind !== "tab") return;
      // A tab eases into the indent of the group it would join, in its colour.
      const inside = slot !== null && slot.onto === null && slot.group !== null;
      lifted.dataset.sortPlace = inside ? "group" : "root";
      if (inside)
        lifted.style.setProperty("--sort-group-color", `var(--tab-group-${slot.group!.color})`);
    },
    undress: (lifted) => {
      lifted.removeAttribute("data-sort-place");
      lifted.style.removeProperty("--sort-group-color");
    },
  }).current;
  const pins = input.pins ?? null;
  const shelf = useMemo(
    (): SortShelf<TabStrip, SortRow, SortSlot, TabMove> | null =>
      pins && {
        ...pins,
        tiles: ({ pinned }) => pinned,
        takes: ({ kind }) => kind === "tab",
        cross: (shown, key, to) =>
          movedStrip(
            shown,
            to === "shelf"
              ? pinMove(shown.pinned, key, shown.pinned.length)
              : listHeadMove(shown, key),
          ),
        move: pinMove,
        words: (index, count) => `Pinned, ${index + 1} of ${count}`,
        leave: ({ rows, from }, slot) => moveTo(rows[from]!, slot),
        leaveWords: ({ rows, from }, slot) =>
          `Unpinned. ${slotWords(rows, from, slot, latest.current.title)}`,
      },
    [pins],
  );
  const sort = useRowSort({
    model: strip,
    plan,
    movable: input.movable,
    grip: ".side-tab__main",
    snap: true,
    list: input.list,
    motion: input.motion,
    shelf,
    // Shows the move from this render on, until the Host's answer to it has landed.
    send: (move) => {
      const answered = latest.current.move(move);
      if (!answered) return;
      setSent((moves) => [...moves, move]);
      const landed = () => setSent((moves) => moves.filter((entry) => entry !== move));
      void answered.then(landed, landed);
    },
    announce: input.announce,
  });
  const lifted = sort.lift;
  const lift = useMemo((): TabSortLift | null => {
    if (!lifted) return null;
    const row = lifted.rows[lifted.from];
    return {
      strip: lifted.model,
      key: lifted.key,
      groupId: row?.kind === "group" ? row.groupId : null,
    };
  }, [lifted]);
  return { lift, strip, handle: sort.handle };
}
