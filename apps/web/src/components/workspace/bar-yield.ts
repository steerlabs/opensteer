import { useLayoutEffect, useState, type RefObject } from "react";

/** The least of a name a bar keeps before anything beside it gives way. */
const nameFloor = 64;

/**
 * A bar degrades by design, never by overflow. Its name truncates first, down
 * to a readable floor; past that, the items marked `data-yield="<rank>"` give
 * way in rank order, lowest first, until everything left fits inside the bar.
 * A yielded item carries `data-yielded` and is not drawn. Returns how many
 * ranks have yielded, so what yields can be offered somewhere else.
 */
export function useBarYield(barRef: RefObject<HTMLElement | null>, ranks: number): number {
  const [yielded, setYielded] = useState(0);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    let connected = true;
    let frame: number | null = null;
    let currentRank = 0;
    let yieldItems: HTMLElement[] = [];
    let nameEl: HTMLElement | null = null;

    const refreshTargets = () => {
      yieldItems = [...bar.querySelectorAll<HTMLElement>("[data-yield]")];
      nameEl = bar.querySelector<HTMLElement>("[data-yield-name]");
    };

    const fit = () => {
      if (!connected) return;
      const requiredNameWidth = nameEl ? measureNameMinWidth(nameEl) : null;
      let rank = Math.min(currentRank, ranks);
      yieldTo(yieldItems, rank);
      if (fits(bar, nameEl, requiredNameWidth)) {
        // Already fits at `rank`: try un-yielding one rank at a time until something overflows.
        while (rank > 0) {
          const candidate = rank - 1;
          yieldTo(yieldItems, candidate);
          if (fits(bar, nameEl, requiredNameWidth)) {
            rank = candidate;
          } else {
            yieldTo(yieldItems, rank);
            break;
          }
        }
      } else {
        while (rank < ranks && !fits(bar, nameEl, requiredNameWidth)) {
          rank += 1;
          yieldTo(yieldItems, rank);
        }
      }
      currentRank = rank;
      setYielded(rank);
    };

    const scheduleFit = () => {
      if (!connected || frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (connected) fit();
      });
    };

    const watched = new Set<Element>();
    const resizeObserver =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleFit);

    const syncObserved = () => {
      refreshTargets();
      if (!resizeObserver) return;
      const next = new Set<Element>([
        bar,
        ...bar.querySelectorAll(":scope > *, [data-yield-name]"),
      ]);
      for (const element of watched) {
        if (!next.has(element)) {
          resizeObserver.unobserve(element);
          watched.delete(element);
        }
      }
      for (const element of next) {
        if (!watched.has(element)) {
          resizeObserver.observe(element);
          watched.add(element);
        }
      }
    };

    syncObserved();
    fit();

    // A name, a count or a picture arriving changes what has to fit; what
    // changes inside a picture's fixed frame never does.
    const changes = new MutationObserver((records) => {
      let relevant = false;
      let structureChanged = false;
      for (const record of records) {
        if (insideFrame(record.target)) continue;
        relevant = true;
        if (record.type === "childList") structureChanged = true;
      }
      if (!relevant) return;
      if (structureChanged) syncObserved();
      fit();
    });
    changes.observe(bar, { characterData: true, childList: true, subtree: true });
    // A face arriving widens the name's text without resizing its box.
    document.fonts?.addEventListener("loadingdone", fit);
    return () => {
      connected = false;
      if (frame !== null) cancelAnimationFrame(frame);
      document.fonts?.removeEventListener("loadingdone", fit);
      changes.disconnect();
      resizeObserver?.disconnect();
      watched.clear();
    };
  }, [barRef, ranks]);
  return yielded;
}

function insideFrame(node: Node): boolean {
  return (
    (node instanceof Element ? node : node.parentElement)?.closest(".viewfinder__frame") != null
  );
}

function yieldTo(items: readonly HTMLElement[], rank: number) {
  for (const item of items) {
    const shouldYield = Number(item.dataset.yield) <= rank;
    if (item.hasAttribute("data-yielded") !== shouldYield) {
      item.toggleAttribute("data-yielded", shouldYield);
    }
  }
}

function measureNameMinWidth(name: HTMLElement): number {
  // Unrounded: a name short of its text by a fraction of a pixel already shows an ellipsis.
  const text = document.createRange();
  text.selectNodeContents(name);
  const whole = text.getBoundingClientRect().width;
  return Math.min(nameFloor, whole);
}

function fits(
  bar: HTMLElement,
  name: HTMLElement | null,
  requiredNameWidth: number | null,
): boolean {
  const end = bar.getBoundingClientRect().right;
  for (const child of bar.children)
    if (child.getBoundingClientRect().right > end + 0.5) return false;
  if (name === null || requiredNameWidth === null) return true;
  return name.getBoundingClientRect().width + 0.01 >= requiredNameWidth;
}
