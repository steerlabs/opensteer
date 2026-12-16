/**
 * One accessible tab pattern for every switcher on the page: roving tabindex, arrow keys with
 * automatic activation, Home and End, and a sliding indicator positioned from the selected tab.
 */
export interface Tabs {
  readonly tabs: HTMLButtonElement[];
  readonly index: () => number;
  readonly select: (index: number, focus?: boolean) => void;
  /** Moves the indicator to the selected tab. Resizes call it automatically. */
  readonly place: () => void;
}

export function mountTabs(list: HTMLElement, onSelect: (index: number) => void): Tabs {
  const tabs = [...list.querySelectorAll<HTMLButtonElement>("[role=tab]")];
  const indicator = list.querySelector<HTMLElement>(".ink, .thumb");
  let current = Math.max(
    0,
    tabs.findIndex((tab) => tab.getAttribute("aria-selected") === "true"),
  );

  const place = () => {
    const tab = tabs[current];
    if (!indicator || !tab) return;
    // Set on the indicator itself: Chromium does not reliably restart a child's transition
    // when only an inherited custom property on the parent changes.
    indicator.style.width = `${tab.offsetWidth}px`;
    indicator.style.translate = `${tab.offsetLeft}px 0`;
  };

  const select = (index: number, focus = false) => {
    const next = (index + tabs.length) % tabs.length;
    const changed = next !== current;
    current = next;
    tabs.forEach((tab, i) => {
      tab.setAttribute("aria-selected", String(i === current));
      tab.tabIndex = i === current ? 0 : -1;
    });
    if (focus) tabs[current]!.focus();
    place();
    if (changed) onSelect(current);
  };

  tabs.forEach((tab, i) => {
    tab.tabIndex = i === current ? 0 : -1;
    tab.addEventListener("click", () => select(i));
  });
  list.addEventListener("keydown", (event) => {
    const keys: Record<string, number> = {
      ArrowRight: current + 1,
      ArrowDown: current + 1,
      ArrowLeft: current - 1,
      ArrowUp: current - 1,
      Home: 0,
      End: tabs.length - 1,
    };
    const target = keys[event.key];
    if (target === undefined) return;
    event.preventDefault();
    select(target, true);
  });

  // Placed now so the indicator starts in place instead of sliding in from zero. Tabs change size
  // when fonts load and at breakpoints; the observer re-places it after layout, once per frame.
  place();
  if (typeof ResizeObserver === "function") {
    const resized = new ResizeObserver(place);
    for (const el of [list, ...tabs]) resized.observe(el);
  }
  list.dataset["ready"] = "";
  return { tabs, index: () => current, select, place };
}
