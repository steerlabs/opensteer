// @vitest-environment happy-dom
import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useWindowedRows, windowPlan } from "./windowed-rows.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

const rows = (count: number, size = 33) => Array.from({ length: count }, () => size);

describe("windowPlan", () => {
  it("draws only the rows in view and its overscan, standing spacers in for the rest", () => {
    const plan = windowPlan({
      sizes: rows(2_000),
      gap: 1,
      top: 33 * 1_000,
      height: 330,
      overscan: 66,
      pinned: [],
    });
    const drawn = plan.flatMap((item) => ("index" in item ? [item.index] : []));
    expect(drawn[0]).toBe(998);
    expect(drawn.at(-1)).toBe(1_011);
    // Each spacer stands for its rows' sizes less the one gap the spacer keeps itself.
    expect(plan[0]).toEqual({ spacer: 33 * 998 - 1 });
    expect(plan.at(-1)).toEqual({ spacer: 33 * (2_000 - 1_012) - 1 });
  });

  it("keeps the whole list's height, so the scrollbar never jumps as the window moves", () => {
    const sizes = [37, 33, 33, 41, 33, 33, 33, 37, 33, 33];
    const gap = 1;
    const full = sizes.reduce((sum, size) => sum + size, 0) - gap;
    for (const top of [0, 50, 120, 200, 300]) {
      const plan = windowPlan({ sizes, gap, top, height: 70, overscan: 0, pinned: [] });
      // The list's flex gap stands between every two children it draws.
      const drawn = plan.reduce(
        (sum, item) => sum + ("index" in item ? sizes[item.index]! - gap : item.spacer),
        0,
      );
      expect(drawn + gap * (plan.length - 1)).toBe(full);
    }
  });

  it("draws a pinned row where it stands, however far from the view", () => {
    const plan = windowPlan({
      sizes: rows(500),
      gap: 1,
      top: 0,
      height: 99,
      overscan: 0,
      pinned: [400],
    });
    expect(plan.map((item) => ("index" in item ? item.index : "spacer"))).toEqual([
      0,
      1,
      2,
      "spacer",
      400,
      "spacer",
    ]);
    expect(plan[3]).toEqual({ spacer: 33 * (400 - 3) - 1 });
  });

  it("draws everything for a list shorter than its view", () => {
    const plan = windowPlan({
      sizes: rows(4),
      gap: 1,
      top: 0,
      height: 600,
      overscan: 0,
      pinned: [],
    });
    expect(plan).toEqual([{ index: 0 }, { index: 1 }, { index: 2 }, { index: 3 }]);
  });
});

describe("useWindowedRows", () => {
  it("recalculates spacer sizes when rowGap or marginTop changes even if offsetHeight is unchanged", () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      rafQueue.push(callback);
      return rafQueue.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});

    let rowGap = "2px";
    const margins = new Map<string, string>();
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element) => {
      const style = originalGetComputedStyle(element);
      if (element instanceof HTMLElement && element.tagName === "UL") {
        return new Proxy(style, {
          get: (target, prop, receiver) =>
            prop === "rowGap" ? rowGap : Reflect.get(target, prop, receiver),
        });
      }
      if (element instanceof HTMLElement && element.dataset.motionKey !== undefined) {
        const key = element.dataset.motionKey;
        return new Proxy(style, {
          get: (target, prop, receiver) =>
            prop === "marginTop"
              ? (margins.get(key) ?? "0px")
              : Reflect.get(target, prop, receiver),
        });
      }
      return style;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);

    const keys = Array.from({ length: 40 }, (_, index) => `row-${index}`);
    const estimate = () => 32;
    let latestPlan: ReturnType<typeof useWindowedRows> = [];

    function Harness({
      all,
      pinned = [],
    }: {
      readonly all: boolean;
      readonly pinned?: readonly string[];
    }) {
      const listRef = useRef<HTMLUListElement | null>(null);
      const plan = useWindowedRows({
        list: listRef,
        keys,
        estimate,
        pinned,
        all,
      });
      latestPlan = plan;
      return createElement(
        "ul",
        { ref: listRef },
        plan.map((item, order) =>
          "index" in item
            ? createElement("li", { "data-motion-key": keys[item.index], key: keys[item.index] })
            : createElement("li", { key: `spacer:${order}`, style: { height: item.spacer } }),
        ),
      );
    }

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const listNode = () => container.querySelector("ul")!;
    const flushScroll = (top: number) => {
      listNode().scrollTop = top;
      act(() => {
        listNode().dispatchEvent(new Event("scroll"));
        while (rafQueue.length > 0) rafQueue.shift()!(0);
      });
    };

    // Measure every row initially with height=30, marginTop=0, rowGap=2 (size=32).
    act(() => root!.render(createElement(Harness, { all: true })));
    Object.defineProperty(listNode(), "clientHeight", { configurable: true, value: 60 });
    Object.defineProperty(listNode(), "scrollTop", {
      configurable: true,
      writable: true,
      value: 0,
    });
    act(() => root!.render(createElement(Harness, { all: false })));
    flushScroll(900);
    // from=500, size=32 -> rows 0..14 end at 480, row 15 ends at 512 (drawn) -> spacer = 15*32 - 2 = 478.
    expect(latestPlan[0]).toEqual({ spacer: 15 * 32 - 2 });

    // 1. Change rowGap from 2px -> 8px while offsetHeight stays 30px -> size becomes 38px.
    rowGap = "8px";
    act(() => root!.render(createElement(Harness, { all: false, pinned: ["row-39"] })));
    // from=500, size=38 -> rows 0..12 end at 494, row 13 ends at 532 (drawn) -> spacer = 13*38 - 8 = 486.
    expect(latestPlan[0]).toEqual({ spacer: 13 * 38 - 8 });

    // 2. Change row-0's marginTop from 0px -> 10px while offsetHeight stays 30px -> row-0 size becomes 48px.
    margins.set("row-0", "10px");
    act(() => root!.render(createElement(Harness, { all: true })));
    act(() => root!.render(createElement(Harness, { all: false })));
    // from=500 -> row-0 (48) + rows 1..11 (11*38=418) = 466 <= 500, row 12 ends at 504 (drawn) -> spacer = 466 - 8 = 458.
    expect(latestPlan[0]).toEqual({ spacer: 48 + 11 * 38 - 8 });
  });
});
