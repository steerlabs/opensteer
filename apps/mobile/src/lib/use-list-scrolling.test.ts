// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { flushQuietNow, whenQuiet } from "../platform/scroll-activity.js";
import { useListScrolling } from "./use-list-scrolling.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test("retains ownership throughout a ten-second drag and releases on cancel, end or unmount", () => {
  vi.useFakeTimers();
  flushQuietNow();
  const root = createRoot(document.createElement("div"));
  let events: ReturnType<typeof useListScrolling> | undefined;
  function List() {
    events = useListScrolling();
    return null;
  }
  act(() => root.render(createElement(List)));
  const list = events!;
  let elapsed = 0;
  const flush = vi.fn(() => elapsed);
  try {
    list.onScrollBeginDrag();
    whenQuiet(flush);
    for (elapsed = 100; elapsed <= 10_000; elapsed += 100) {
      vi.advanceTimersByTime(100);
      list.onScroll();
      expect(list.dragging.current).toBe(true);
    }
    expect(flush.mock.results).toEqual([{ type: "return", value: 5_000 }]);
    list.onTouchCancel();
    expect(list.dragging.current).toBe(false);
    list.onScrollBeginDrag();
    list.onScrollEndDrag();
    expect(list.dragging.current).toBe(false);
    list.onScrollBeginDrag();
  } finally {
    act(() => root.unmount());
    flushQuietNow();
    vi.useRealTimers();
  }
  expect(list.dragging.current).toBe(false);
});
