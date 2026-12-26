import { Component, type ReactNode, type RefObject } from "react";
import { placeInView, showFromHead, snapTop } from "./scroll-edges.js";

/** Where each keyed row of a list stands on screen, from the list's top left corner. */
export type RowPositions = ReadonlyMap<string, { readonly x: number; readonly y: number }>;

/** A slide's starting points, and the row it must land in view. */
interface Held {
  readonly positions: RowPositions;
  readonly keep: string | null;
}

/** Where a slide starts: its rows, the list's height on screen, and whether it turned to others. */
interface Before extends Held {
  readonly height: number;
  readonly turned: boolean;
}

const easing = "cubic-bezier(0.22, 1, 0.36, 1)";
const slide = 240;
const enter = 200;
// `fill: "backwards"` below: the browser may start an animation a moment after the frame that made
// it. Without it a row stands where it is going for that frame, then slides there from the start.

/**
 * Slides a list's rows (`[data-motion-key]`) from where they stood to where a
 * new order puts them, however the order changed: a drop, a keyboard move,
 * another device, a tab opening or closing. Rows are read only when the
 * `signature` (the order) changes, just before React moves them, so the
 * slide starts from where each row really was on screen — mid-slide or
 * mid-drag included. A row that arrives fades in; one that leaves is simply
 * gone.
 *
 * A list that snaps (`snap`, the default) snaps its rows to its top edge. From just before React moves its
 * rows until they stand still on a row top it is `data-moving`, so it does
 * not snap (a snapped list follows its row through the new order and the
 * slide), and nothing measures its rows. It lands on a row top before the
 * slide reads where rows end, so the landing is part of the slide; a person's
 * scroll during the slide glides it back onto a row top before it snaps again. While a row is
 * `lifted` its drag owns the list's scroll, and its drop lands the list.
 *
 * A list that fits its rows changes height with them: a list growing shorter
 * eases down to its new height, so it never cuts off a row still sliding.
 *
 * A list that turns to other rows (`showing` changes) shows them from the first (`showFromHead`)
 * and fades them all in where they stand, however many they are; the rows it keeps slide.
 *
 * `tiles` is the same for a grid, whose tiles slide sideways too. It eases to a
 * taller height as well, so what stands under it moves down with it.
 */
export class RowMotion extends Component<{
  readonly list: RefObject<HTMLElement | null>;
  readonly signature: string;
  /** What the list shows, where it can turn from one kind of rows to another. */
  readonly showing?: string;
  readonly lifted: boolean;
  readonly snap?: boolean;
  readonly nested?: boolean;
  readonly tiles?: boolean;
  readonly children: ReactNode;
}> {
  #held: Held | null = null;
  #expiry = 0;

  /**
   * Takes the next slide's starting points now (a drop clears its own
   * transforms before React renders), and the row it must land in view.
   *
   * A move (`keep`) slides when its new order renders, which a store may
   * publish a few microtasks after the drop's own render. Until then the old
   * order draws without a slide; a move whose order has not come by the next
   * frame (refused, or not sent) slides back from where it was dropped.
   */
  hold(positions: RowPositions, keep: string | null): void {
    const held = { positions, keep };
    this.#held = held;
    cancelAnimationFrame(this.#expiry);
    if (keep === null) return;
    this.#expiry = requestAnimationFrame(() => {
      const list = this.props.list.current;
      if (this.#held !== held || !list) return;
      this.#held = null;
      list.setAttribute("data-moving", "");
      slideRows(
        list,
        { ...held, height: list.getBoundingClientRect().height, turned: false },
        () => this.props.lifted,
        this.props.snap !== false,
        this.props.nested,
      );
    });
  }

  override componentWillUnmount(): void {
    cancelAnimationFrame(this.#expiry);
  }

  override getSnapshotBeforeUpdate(previous: {
    readonly signature: string;
    readonly showing?: string;
  }): Before | null {
    const held = this.#held;
    // A move's slide waits for its new order.
    if (held !== null && held.keep !== null && previous.signature === this.props.signature)
      return null;
    this.#held = null;
    const list = this.props.list.current;
    if (!list) return null;
    const turned = previous.showing !== this.props.showing;
    const rows =
      held ??
      (turned || previous.signature !== this.props.signature
        ? { positions: rowPositions(list, this.props.nested), keep: null }
        : null);
    if (!rows) return null;
    const height = list.getBoundingClientRect().height;
    list.setAttribute("data-moving", "");
    return { ...rows, height, turned };
  }

  override componentDidUpdate(_props: unknown, _state: unknown, before: Before | null): void {
    const list = this.props.list.current;
    if (list && before)
      slideRows(
        list,
        before,
        () => this.props.lifted,
        this.props.snap !== false && !this.props.tiles,
        this.props.nested,
        this.props.tiles,
      );
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

export function rowPositions(list: HTMLElement, nested = false): RowPositions {
  const origin = list.getBoundingClientRect();
  const positions = new Map<string, { x: number; y: number }>();
  for (const row of list.querySelectorAll<HTMLElement>(
    nested ? "[data-motion-key]" : ":scope > [data-motion-key]",
  )) {
    const box = row.getBoundingClientRect();
    positions.set(row.dataset.motionKey!, { x: box.left - origin.left, y: box.top - origin.top });
  }
  return positions;
}

const slides = new WeakMap<HTMLElement, object>();

/**
 * Lands the list on a row top with `keep` in view, then animates every keyed
 * row from its position in `before` to where it stands now, and the list's
 * height with them. The list stays `data-moving` until they stand
 * still on a row top: what measures rows on screen waits until then.
 */
function slideRows(
  list: HTMLElement,
  { positions: before, keep, height, turned }: Before,
  lifted: () => boolean,
  snap: boolean,
  nested = false,
  tiles = false,
): void {
  const rows = [
    ...list.querySelectorAll<HTMLElement>(
      nested ? "[data-motion-key]" : ":scope > [data-motion-key]",
    ),
  ];
  for (const element of [...rows, list])
    for (const animation of element.getAnimations())
      if (animation.id === "row-motion") animation.cancel();
  // A reorder lands with `keep` in view at once (in a snapping list, on a row top); while a row
  // is lifted, its drag owns the scroll.
  if (!lifted()) {
    const kept = rows.find((row) => row.dataset.motionKey === keep) ?? null;
    if (snap) {
      const top = snapTop(list, kept);
      if (Math.abs(list.scrollTop - top) > 0.5) list.scrollTop = top;
    } else if (kept) placeInView(list, kept);
    if (turned) showFromHead(list);
  }
  const still = () => {
    slides.delete(list);
    list.removeAttribute("data-moving");
  };
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return still();
  const after = rowPositions(list, nested);
  const started: Animation[] = [];
  const arrivals = rows.filter((row) => !before.has(row.dataset.motionKey!));
  // A whole list arriving at once (a sign-in, a reload) appears; a few rows fade in.
  const appears = arrivals.length > 3 && !turned;
  // Shorter, the list keeps its height until its rows have slid up into it: it eases down with them.
  const now = list.getBoundingClientRect().height;
  if (tiles ? Math.abs(height - now) > 0.5 : height - now > 0.5)
    started.push(
      list.animate([{ height: `${height}px` }, { height: `${now}px` }], {
        duration: slide,
        easing,
        fill: "backwards",
        id: "row-motion",
      }),
    );
  for (const row of rows) {
    const from = before.get(row.dataset.motionKey!);
    if (from === undefined) {
      if (appears) continue;
      started.push(
        row.animate(
          [
            { opacity: 0, transform: turned ? "none" : "translateY(-4px)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: enter, easing, fill: "backwards", id: "row-motion" },
        ),
      );
      continue;
    }
    const to = after.get(row.dataset.motionKey!)!;
    // A row that kept its element still stands at its old indent, which eases in its styles. One
    // React put elsewhere in the list has lost that, and slides sideways too.
    const dx = from.x - to.x;
    const dy = from.y - to.y;
    if (Math.hypot(dx, dy) < 0.5) continue;
    started.push(
      row.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
        duration: slide,
        easing,
        fill: "backwards",
        id: "row-motion",
      }),
    );
  }
  if (!started.length) return still();
  const token = {};
  slides.set(list, token);
  // Unsnapped while rows slide, a person's scroll can end between rows.
  let scrolling = false;
  const scrolled = () => (scrolling = true);
  const ended = () => (scrolling = false);
  list.addEventListener("scroll", scrolled);
  list.addEventListener("scrollend", ended);
  const land = () => {
    if (slides.get(list) !== token) return stop();
    const top = snapTop(list);
    if (!snap || lifted() || Math.abs(top - list.scrollTop) <= 0.5) {
      stop();
      return still();
    }
    // It glides onto a row top as a snap would, once the person's scroll has ended.
    list.addEventListener("scrollend", land, { once: true });
    if (!scrolling) list.scrollTo({ top, behavior: "smooth" });
  };
  const stop = () => {
    list.removeEventListener("scroll", scrolled);
    list.removeEventListener("scrollend", ended);
  };
  void Promise.allSettled(started.map((animation) => animation.finished)).then(land);
}
