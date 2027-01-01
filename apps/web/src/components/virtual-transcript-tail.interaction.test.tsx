// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useVirtualTranscript } from "./virtual-transcript.js";

/**
 * A reply being written makes the last row taller many times a second. Following it, the reader
 * stays at its end; having scrolled up, they stay where they are; and rows left out of the page
 * keep the room they take, so the scrollbar and "back to the end" stay true. How often the list
 * draws itself for that is not a promise.
 */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const viewport = 400;
const heights = new Map<string, number>();
const resized = new Set<() => void>();
let root: Root | null = null;

beforeEach(() => {
  heights.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly #tell: () => void;
      constructor(callback: ResizeObserverCallback) {
        this.#tell = () => callback([], this as unknown as ResizeObserver);
        resized.add(this.#tell);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        resized.delete(this.#tell);
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    queueMicrotask(() => callback(performance.now()));
    return 1;
  });
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  resized.clear();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const heightOf = (element: HTMLElement) =>
  element.dataset.row === undefined
    ? parseFloat(element.style.height) || 0
    : (heights.get(element.dataset.row) ?? 0);

function open(keys: readonly string[]) {
  let width = 600;
  const scroller = document.createElement("div");
  document.body.append(scroller);
  const parts = () => [...scroller.querySelectorAll<HTMLElement>(".list > *")];
  const total = () => parts().reduce((sum, part) => sum + heightOf(part), 0);
  const topOf = (element: HTMLElement) => {
    let top = -scroller.scrollTop;
    for (const part of parts()) {
      if (part === element) return top;
      top += heightOf(part);
    }
    return 0;
  };
  Object.defineProperty(scroller, "clientHeight", { value: viewport });
  Object.defineProperty(scroller, "scrollHeight", { get: total });
  let scrollTop = 0;
  const clamp = (next: number) => Math.max(0, Math.min(next, total() - viewport));
  Object.defineProperty(scroller, "scrollTop", {
    get: () => {
      scrollTop = clamp(scrollTop);
      return scrollTop;
    },
    set: (next: number) => {
      scrollTop = clamp(next);
    },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const own = this === scroller;
    const top = own ? 0 : topOf(this);
    const height = own ? viewport : heightOf(this);
    return { top, bottom: top + height, left: 0, right: width, height, width } as DOMRect;
  });
  const getScroller = () => scroller;
  function List({ follow }: { readonly follow: boolean }) {
    const virtual = useVirtualTranscript({
      scroller: getScroller,
      keys,
      estimate: () => 90,
      pinnedKeys: [],
      followTail: follow,
    });
    return (
      <div className="list">
        {virtual.items.map((item, position) =>
          "spacer" in item ? (
            <div key={`spacer:${position}`} style={{ height: item.spacer }} />
          ) : (
            <div
              data-row={keys[item.index]}
              key={keys[item.index]}
              ref={(element) => virtual.observeRow(keys[item.index]!, element)}
            />
          ),
        )}
      </div>
    );
  }
  root = createRoot(scroller);
  const render = (follow: boolean) => act(async () => root!.render(<List follow={follow} />));
  const resize = async (
    nextWidth = width,
    order: "scroll-first" | "frame-first" | "rows-first" = "rows-first",
  ) => {
    width = nextWidth;
    const before = scrollTop;
    const clamped = scroller.scrollTop < before;
    const notify = () => scroller.dispatchEvent(new Event("scroll"));
    if (clamped && order === "frame-first")
      await act(async () => {
        notify();
      });
    await act(async () => {
      if (clamped && order === "scroll-first") notify();
      for (const tell of resized) tell();
      if (clamped && order === "rows-first") notify();
    });
  };
  return {
    scroller,
    render,
    resize,
    total,
    drawn: () => parts().flatMap((part) => part.dataset.row ?? []),
    top: (key: string) => topOf(parts().find((part) => part.dataset.row === key)!),
    async grow(key: string, height: number) {
      heights.set(key, height);
      await resize();
    },
    async scrollTo(top: number) {
      await act(async () => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll"));
      });
    },
  };
}

it.each([35, 85])(
  "keeps reply %i in place when the column narrows and widens again",
  async (at) => {
    const keys = Array.from({ length: 100 }, (_, index) => `wrap-${at}-${index}`);
    for (const key of keys) heights.set(key, 140);
    const list = open(keys);
    await list.render(true);
    await list.scrollTo(0);
    await list.render(false);
    // Read down from the start, so the rows above the reader have been measured and scrolled out.
    for (let row = 5; row <= at; row += 5) await list.scrollTo(row * 140 + 27);
    expect(list.drawn()).not.toContain(keys[0]);
    const reply = keys[at]!;
    expect(list.top(reply)).toBe(-27);

    // Unseen rows at the new width fall back to 90px. At row 85 the shorter list also clamps scrollTop.
    for (const key of keys) heights.set(key, 184);
    await list.resize(400);
    expect(list.drawn()).toContain(reply);
    expect(list.top(reply)).toBe(-27);
    for (const key of keys) heights.set(key, 140);
    await list.resize(600);
    expect(list.top(reply)).toBe(-27);
  },
);

it.each(["scroll-first", "frame-first", "rows-first"] as const)(
  "holds the reply when widening clamps the scroll position before measurement (%s)",
  async (order) => {
    const keys = Array.from({ length: 120 }, (_, index) => `clamp-${order}-${index}`);
    for (const key of keys) heights.set(key, 300);
    const list = open(keys);
    await list.render(false);
    for (let row = 0; row <= 115; row += 5) await list.scrollTo(row * 300 + 31);
    await list.scrollTo(116 * 300 + 31);
    const reply = keys[116]!;
    expect(list.top(reply)).toBe(-31);

    // The mounted rows alone shrink enough to force a scroll, before any spacer changes.
    const before = list.scroller.scrollTop;
    for (const key of keys) heights.set(key, 160);
    expect(list.total() - viewport).toBeLessThan(before);
    await list.resize(1200, order);
    expect(list.top(reply)).toBe(-31);
  },
);

it("keeps the reader at the end of a growing reply, and lets go of it when they scroll up", async () => {
  const keys = Array.from({ length: 80 }, (_, index) => `tail-${index}`);
  for (const key of keys) heights.set(key, 100);
  const last = keys.at(-1)!;
  const list = open(keys);
  await list.render(true);
  const atEnd = () => list.scroller.scrollTop + viewport;
  expect(atEnd()).toBe(list.total());
  for (let height = 122; height < 2_000; height += 22) {
    await list.grow(last, height);
    expect(atEnd(), `${height} px`).toBe(list.total());
    expect(list.drawn()).toContain(last);
  }

  // They look back: more of the reply arrives below and nothing in view moves.
  const above = list.scroller.scrollTop - 3_000;
  await list.scrollTo(above);
  await list.render(false);
  const inView = list.drawn().find((key) => list.top(key) >= 0)!;
  const where = list.top(inView);
  for (let height = 2_022; height < 3_000; height += 22) {
    await list.grow(last, height);
    expect(list.top(inView), `${height} px`).toBeCloseTo(where, 0);
  }

  // Back at the end, all of what was written meanwhile is there.
  await list.render(true);
  await list.scrollTo(Number.MAX_SAFE_INTEGER);
  await list.grow(last, 3_010);
  expect(list.drawn()).toContain(last);
  expect(atEnd()).toBe(list.total());
  expect(list.total()).toBeGreaterThanOrEqual(3_010 + 100);
});

it("gives a row that grew while it was followed its true height once it is out of the page", async () => {
  const keys = Array.from({ length: 80 }, (_, index) => `left-${index}`);
  for (const key of keys) heights.set(key, 100);
  const last = keys.at(-1)!;
  const list = open(keys);
  await list.render(true);
  for (let height = 150; height <= 5_000; height += 485) await list.grow(last, height);
  await list.grow(last, 5_000);
  const whole = list.total();
  await list.render(false);
  await list.scrollTo(0);
  expect(list.drawn()).not.toContain(last);
  // Rows never drawn stand at their estimate, so only what was seen can be exact.
  expect(Math.abs(list.total() - whole)).toBeLessThan(80 * 10 + 1);
});
