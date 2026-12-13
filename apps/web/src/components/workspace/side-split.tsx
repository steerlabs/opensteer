import { useCallback, useEffect, useRef, useState } from "react";
import {
  clearSeamBox,
  followSeamPointer,
  measureSeamBox,
  SeamGrip,
} from "../pane-resize-handle.js";

const tabsHeightKey = "opensteer.sidebar-tabs-height";

/**
 * Tabs' height in pixels, as this device keeps it, and the commit that keeps a
 * new one. Null until the person moves the line: Tabs then fits its rows, up to
 * the stylesheet's default. Tabs owns its height, so neither its rows nor what
 * shows above it (Tasks, Done) move it.
 */
export function useTabsHeight() {
  const [height, setHeight] = useState(readTabsHeight);
  const commit = useCallback((next: number | null) => {
    setHeight(next);
    try {
      if (next === null) localStorage.removeItem(tabsHeightKey);
      else localStorage.setItem(tabsHeightKey, String(next));
    } catch {
      // A preference only: the height still applies for this window.
    }
  }, []);
  return [height, commit] as const;
}

function readTabsHeight(): number | null {
  try {
    const stored = Number(localStorage.getItem(tabsHeightKey));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch {
    return null;
  }
}

/** How far the line can move, read from the layout as it stands. */
interface Bounds {
  /** The sections' container, which carries `--side-tabs-height`. */
  readonly lists: HTMLElement;
  /** Where the line stands: Tabs' height. */
  readonly start: number;
  /** Tabs' least height, its floor, and its most: what the pane above's floor leaves. */
  readonly least: number;
  readonly most: number;
  readonly aboveFloor: number;
  readonly room: number;
}

interface Reach extends Bounds {
  /** One tab row and the gap after it: a key's step. */
  readonly row: number;
}

/**
 * The line along Tabs' top. It follows the pointer between Tabs' floor and
 * the pane above's, however many rows Tabs has; a row in part at Tabs' foot
 * says there is more. While it moves it writes Tabs' height straight to the
 * sections' container, so the sidebar renders only at the release.
 */
export function SideSplit({ onCommit }: { readonly onCommit: (height: number | null) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const observedRoom = useRef<number | null>(null);
  const commit = useRef(onCommit);
  commit.current = onCommit;

  // A release, a cancel or the line going away mid-drag keeps where it got to.
  const finish = useCallback(() => {
    const current = drag.current;
    drag.current = null;
    if (ref.current) {
      ref.current.removeAttribute("data-resizing");
      clearSeamBox(ref.current);
    }
    document.documentElement.classList.remove("is-resizing-split");
    if (!current) return;
    cancelAnimationFrame(current.frame);
    if (ref.current) follow(ref.current, current, observedRoom.current);
    ref.current?.removeAttribute("data-edge");
    // Once it has moved Tabs, what it shows is kept, even back where it started: a window
    // that holds Tabs under the height kept is no start to return to.
    if (current.moved) commit.current(current.latest);
  }, []);
  useEffect(() => finish, [finish]);
  // Its value follows Tabs and the pane above as they are laid out, however they change.
  useEffect(() => {
    const divider = ref.current;
    const above = divider?.previousElementSibling;
    const tabs = divider?.nextElementSibling;
    if (!divider || !(above instanceof HTMLElement) || !(tabs instanceof HTMLElement)) return;
    let aboveHeight = above.getBoundingClientRect().height;
    let tabsHeight = tabs.getBoundingClientRect().height;
    let lastPercent = -1;
    const describe = () => {
      const room = aboveHeight + tabsHeight;
      observedRoom.current = room > 0 ? room : null;
      const percent = room > 0 ? Math.round((tabsHeight / room) * 100) : 0;
      if (percent === lastPercent) return;
      lastPercent = percent;
      divider.setAttribute("aria-valuenow", String(percent));
      divider.setAttribute("aria-valuetext", `Tabs ${percent}%`);
    };
    describe();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const blockSize = entry.borderBoxSize?.[0]?.blockSize;
        const height =
          blockSize !== undefined && blockSize > 0
            ? blockSize
            : entry.contentRect.height > 0
              ? entry.contentRect.height
              : (entry.target as HTMLElement).getBoundingClientRect().height;
        if (entry.target === above) aboveHeight = height;
        else if (entry.target === tabs) tabsHeight = height;
      }
      describe();
    });
    resize.observe(above);
    resize.observe(tabs);
    return () => {
      resize.disconnect();
      observedRoom.current = null;
    };
  }, []);
  // Reached for, it says whether it can move; a line that cannot never lights.
  const probe = (divider: HTMLDivElement) =>
    divider.toggleAttribute("data-fixed", boundsOf(divider) === null);

  return (
    <div
      aria-label="Resize Tabs"
      aria-orientation="horizontal"
      aria-valuemax={100}
      aria-valuemin={0}
      className="seam side-split"
      onDoubleClick={() => onCommit(null)}
      onFocus={(event) => probe(event.currentTarget)}
      onKeyDown={(event) => {
        const reach = reachOf(event.currentTarget);
        const height = reach ? keyedHeight(reach, event.key) : null;
        if (!reach || height === null) return;
        event.preventDefault();
        place(reach.lists, height);
        onCommit(height);
      }}
      onLostPointerCapture={finish}
      onPointerCancel={finish}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        const bounds = boundsOf(event.currentTarget);
        if (!bounds) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        event.currentTarget.setAttribute("data-resizing", "");
        measureSeamBox(event.currentTarget, "x");
        followSeamPointer(event.currentTarget, event, "x");
        document.documentElement.classList.add("is-resizing-split");
        drag.current = {
          aboveFloor: bounds.aboveFloor,
          anchor: bounds.start + event.clientY,
          clientX: event.clientX,
          frame: 0,
          latest: bounds.start,
          least: bounds.least,
          lists: bounds.lists,
          moved: false,
          pointerId: event.pointerId,
          room: bounds.room,
          strained: false,
          y: event.clientY,
        };
      }}
      onPointerEnter={(event) => {
        probe(event.currentTarget);
        measureSeamBox(event.currentTarget, "x");
        followSeamPointer(event.currentTarget, event, "x");
      }}
      onPointerLeave={(event) => {
        if (!drag.current) clearSeamBox(event.currentTarget);
      }}
      onPointerMove={(event) => {
        const current = drag.current;
        if (current?.pointerId !== event.pointerId) {
          followSeamPointer(event.currentTarget, event, "x");
          return;
        }
        current.clientX = event.clientX;
        current.y = event.clientY;
        // The lists and seam pill follow the pointer at most once a frame.
        const divider = event.currentTarget;
        if (current.frame === 0)
          current.frame = requestAnimationFrame(() => {
            current.frame = 0;
            if (drag.current !== current) return;
            followSeamPointer(divider, { clientX: current.clientX, clientY: 0 }, "x");
            follow(divider, current, observedRoom.current);
          });
      }}
      onPointerUp={(event) => {
        if (drag.current?.pointerId === event.pointerId) finish();
      }}
      ref={ref}
      role="separator"
      tabIndex={0}
      title="Drag to resize. Double-click to reset."
    >
      <SeamGrip />
    </div>
  );
}

/** A held line and the height it keeps now. */
interface Drag {
  readonly pointerId: number;
  readonly lists: HTMLElement;
  readonly least: number;
  readonly aboveFloor: number;
  readonly room: number;
  /** Tabs' height where the line was pressed, plus the pointer's height then. */
  readonly anchor: number;
  clientX: number;
  frame: number;
  latest: number;
  /** Whether it has moved Tabs. */
  moved: boolean;
  strained: boolean;
  y: number;
}

/** Gives Tabs the height the pointer asks for, within its reach (which the window may change). */
function follow(divider: HTMLElement, drag: Drag, liveRoom: number | null): void {
  const room = liveRoom !== null && liveRoom > 0 ? liveRoom : drag.room;
  const least = drag.least;
  const most = Math.max(least, room - drag.aboveFloor);
  if (most - least < 1) return;
  const asked = drag.anchor - drag.y;
  // Pulled past where Tabs can go, the pill strains: the floors hold, so nothing gives.
  const strained = asked < least - 1 || asked > most + 1;
  if (strained !== drag.strained) {
    drag.strained = strained;
    if (strained) divider.setAttribute("data-edge", "strain");
    else divider.removeAttribute("data-edge");
  }
  const height = Math.min(most, Math.max(least, asked));
  if (height === drag.latest) return;
  place(drag.lists, height);
  drag.latest = height;
  drag.moved = true;
}

function place(lists: HTMLElement, height: number): void {
  lists.style.setProperty("--side-tabs-height", `${height}px`);
}

function within({ least, most }: Bounds, height: number): number {
  return Math.min(most, Math.max(least, height));
}

/** A row up or down, or as far as Tabs goes; up grows Tabs. */
function keyedHeight(reach: Reach, key: string): number | null {
  switch (key) {
    case "ArrowUp":
      return within(reach, reach.start + reach.row);
    case "ArrowDown":
      return within(reach, reach.start - reach.row);
    case "Home":
      return within(reach, reach.most);
    case "End":
      return within(reach, reach.least);
    default:
      return null;
  }
}

/** Null when Tabs can neither grow nor shrink: the two floors take all the room. */
function boundsOf(divider: HTMLElement): Bounds | null {
  const lists = divider.parentElement;
  const above = divider.previousElementSibling;
  const tabs = divider.nextElementSibling;
  if (!lists || !(above instanceof HTMLElement) || !(tabs instanceof HTMLElement)) return null;
  const start = tabs.getBoundingClientRect().height;
  const room = above.getBoundingClientRect().height + start;
  const least = floorOf(tabs);
  const aboveFloor = floorOf(above);
  const most = Math.max(least, room - aboveFloor);
  if (most - least < 1) return null;
  return { lists, start, least, most, aboveFloor, room };
}

/** Bounds plus keyboard row step; only read on keyboard navigation. */
function reachOf(divider: HTMLElement): Reach | null {
  const bounds = boundsOf(divider);
  if (!bounds) return null;
  const tabs = divider.nextElementSibling;
  const list = tabs instanceof HTMLElement ? tabs.querySelector<HTMLElement>(".side-list") : null;
  if (!list) return null;
  return { ...bounds, row: rowOf(list) };
}

/** The first drawn row's height and the gap after it. */
function rowOf(list: HTMLElement): number {
  const row = [...list.children].find(
    (child) => !child.classList.contains("side-list__spacer") && child.clientHeight >= 2,
  );
  const gap = parseFloat(getComputedStyle(list).rowGap) || 0;
  return (
    (row?.getBoundingClientRect().height ??
      parseFloat(getComputedStyle(list).getPropertyValue("--side-pitch"))) + gap
  );
}

function floorOf(section: HTMLElement): number {
  return parseFloat(getComputedStyle(section).minHeight) || 0;
}
