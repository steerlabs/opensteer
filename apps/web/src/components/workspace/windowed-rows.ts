import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";

/** A row the list draws, or a spacer standing in for the rows between two it draws. */
export type WindowItem = { readonly index: number } | { readonly spacer: number };

/** How far beyond its view, above and below, a list draws rows. */
const overscan = 400;

/**
 * The rows a list draws for its view, by each row's size (its top margin, its
 * height and the list's gap after it), the pinned rows wherever they stand,
 * and a spacer for each run between. A spacer keeps one gap of its own, so the
 * list is exactly as tall as it would be with every row drawn.
 */
export function windowPlan(input: {
  readonly sizes: readonly number[];
  readonly gap: number;
  readonly top: number;
  readonly height: number;
  readonly overscan: number;
  readonly pinned: readonly number[];
}): WindowItem[] {
  const { sizes, gap } = input;
  const from = input.top - input.overscan;
  const to = input.top + input.height + input.overscan;
  const drawn = new Set<number>();
  let start = 0;
  for (let index = 0; index < sizes.length; index++) {
    const end = start + sizes[index]!;
    if (end > from && start < to) drawn.add(index);
    else if (start >= to) break;
    start = end;
  }
  for (const index of input.pinned) if (index >= 0 && index < sizes.length) drawn.add(index);
  const plan: WindowItem[] = [];
  let run = 0;
  let skipped = 0;
  for (let index = 0; index < sizes.length; index++) {
    if (drawn.has(index)) {
      if (skipped > 0) plan.push({ spacer: run - gap });
      run = 0;
      skipped = 0;
      plan.push({ index });
    } else {
      run += sizes[index]!;
      skipped++;
    }
  }
  if (skipped > 0) plan.push({ spacer: run - gap });
  return plan;
}

interface Measured {
  readonly height: number;
  readonly marginTop: number;
}

/**
 * Windowed rendering for a list whose rows are its `[data-motion-key]`
 * children, keyed as `keys`: it draws the rows in view and `pinned` (the
 * active and focused rows, so neither is ever unmounted under the person),
 * or every row while `all` (a drag measures them all). Rows are measured as
 * they are drawn. Unseen rows use the sample's height when available.
 * A list that scrolls one element and holds its rows in another names
 * the inner element `rows`.
 */
export function useWindowedRows(input: {
  readonly list: RefObject<HTMLElement | null>;
  readonly rows?: RefObject<HTMLElement | null>;
  readonly keys: readonly string[];
  /** A representative row outside the scrolling list, if one is always present. */
  readonly sample?: RefObject<HTMLElement | null>;
  /** Initial row height, excluding the list gap. */
  readonly estimatedHeight: number;
  readonly pinned: readonly string[];
  readonly all: boolean;
}): readonly WindowItem[] {
  const { all, keys, list, pinned: pinnedKeys, sample } = input;
  const rows = input.rows ?? list;
  const [rowHeight, setRowHeight] = useState(input.estimatedHeight);
  // A layout change also invalidates measurements of rows currently offscreen.
  const measured = useMemo(() => new Map<string, Measured>(), [rowHeight]);
  // Where the list stands; a scroll or resize that keeps the same rows drawn renders nothing.
  const scroll = useRef({ top: 0, height: 0 });
  const [view, setView] = useState({ gap: 0, version: 0 });
  const at = useMemo(() => {
    const map = new Map<string, number>();
    for (let index = 0; index < keys.length; index++) map.set(keys[index]!, index);
    // Drop measurements for closed rows so the map never grows unbounded over a long session.
    if (measured.size > map.size) {
      for (const key of measured.keys()) {
        if (!map.has(key)) measured.delete(key);
      }
    }
    return map;
  }, [keys, measured]);
  const sizes = useMemo(
    () =>
      keys.map((key) => {
        const held = measured.get(key);
        return (held ? held.height + held.marginTop : rowHeight) + view.gap;
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [keys, measured, rowHeight, view.gap, view.version],
  );
  const pinned = useMemo(() => {
    const out: number[] = [];
    for (const key of pinnedKeys) {
      const index = at.get(key);
      if (index !== undefined) out.push(index);
    }
    return out;
  }, [at, pinnedKeys]);
  const plan: readonly WindowItem[] = useMemo(
    () =>
      all
        ? keys.map((_, index) => ({ index }))
        : windowPlan({
            sizes,
            gap: view.gap,
            top: scroll.current.top,
            // Before the list is measured, a window as tall as the screen.
            height: scroll.current.height || window.innerHeight,
            overscan,
            pinned,
          }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [all, keys, pinned, sizes, view.gap, view.version],
  );
  const latest = useRef({ plan, sizes, gap: view.gap });
  latest.current = { plan, sizes, gap: view.gap };

  useLayoutEffect(() => {
    const node = rows.current;
    if (!node) return;
    const gap = parseFloat(getComputedStyle(node).rowGap) || 0;
    let changed = false;
    for (const row of node.children) {
      if (!(row instanceof HTMLElement)) continue;
      const key = row.dataset.motionKey;
      if (key === undefined) continue;
      const height = row.offsetHeight;
      const marginTop = parseFloat(getComputedStyle(row).marginTop) || 0;
      const held = measured.get(key);
      if (held && held.height === height && held.marginTop === marginTop) continue;
      measured.set(key, { height, marginTop });
      if (!held || Math.abs(held.height + held.marginTop - (height + marginTop)) > 0.5)
        changed = true;
    }
    if (changed || gap !== view.gap) setView((current) => ({ gap, version: current.version + 1 }));
  }, [all, keys, measured, plan, rows, view.gap]);

  // After commit, not in layout: a parent list's ref is attached after its children's layout effects.
  useEffect(() => {
    const node = list.current;
    if (!node) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const inner = rows.current;
      const top = node.scrollTop - (inner && inner !== node ? inner.offsetTop : 0);
      const height = node.clientHeight;
      const before = scroll.current;
      scroll.current = { top, height };
      if (before.height === height && Math.abs(before.top - top) < 1) return;
      const { plan: drawn, sizes: held, gap } = latest.current;
      const next = windowPlan({ sizes: held, gap, top, height, overscan, pinned: [] });
      // The first visible layout needs its real rows and gap, even when the
      // initial screen-sized window already covers the whole list viewport.
      if (before.height === 0 || !covers(drawn, next))
        setView((current) => ({ ...current, version: current.version + 1 }));
    };
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(read);
    };
    read();
    node.addEventListener("scroll", schedule, { passive: true });
    const sampleRow = sample?.current;
    const resize =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver((entries) => {
            for (const entry of entries) {
              if (entry.target === sampleRow && sampleRow.offsetHeight > 0)
                setRowHeight(sampleRow.offsetHeight);
            }
            schedule();
          });
    resize?.observe(node);
    if (sampleRow) resize?.observe(sampleRow, { box: "border-box" });
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      node.removeEventListener("scroll", schedule);
      resize?.disconnect();
    };
  }, [list, rows, sample]);
  return plan;
}

/** Whether every row a view needs is among the rows drawn now, so it can wait. */
function covers(drawn: readonly WindowItem[], next: readonly WindowItem[]): boolean {
  const indices = new Set(drawn.flatMap((item) => ("index" in item ? [item.index] : [])));
  return next.every((item) => !("index" in item) || indices.has(item.index));
}
