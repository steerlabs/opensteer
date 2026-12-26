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
  Object.defineProperty(scroller, "scrollTop", {
    get: () => scrollTop,
    set: (next: number) => {
      scrollTop = Math.max(0, Math.min(next, total() - viewport));
    },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    const own = this === scroller;
    const top = own ? 0 : topOf(this);
    const height = own ? viewport : heightOf(this);
    return { top, bottom: top + height, left: 0, right: 600, height, width: 600 } as DOMRect;
  });
  function List({ follow }: { readonly follow: boolean }) {
    const virtual = useVirtualTranscript({
      scroller: () => scroller,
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
  return {
    scroller,
    render,
    total,
    drawn: () => parts().flatMap((part) => part.dataset.row ?? []),
    top: (key: string) => topOf(parts().find((part) => part.dataset.row === key)!),
    async grow(key: string, height: number) {
      heights.set(key, height);
      await act(async () => {
        for (const tell of resized) tell();
      });
    },
    async scrollTo(top: number) {
      await act(async () => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll"));
      });
    },
  };
}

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
