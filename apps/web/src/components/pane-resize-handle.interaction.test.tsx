// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PaneResizeHandle,
  paneHideReach,
  type PaneSizeRange,
  type SeamBeside,
} from "./pane-resize-handle.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const range: PaneSizeRange = { defaultValue: 248, max: 360, min: 224, step: 8 };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  // Reduced motion: a release lands at once, so each gesture's end is synchronous.
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  Object.assign(HTMLElement.prototype, {
    hasPointerCapture: () => true,
    releasePointerCapture: () => undefined,
    setPointerCapture: () => undefined,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function mount(
  props: {
    value?: number;
    hides?: boolean;
    beside?: boolean;
    detents?: Record<string, number>;
    shownSize?: () => number;
  } = {},
) {
  const shown: number[] = [];
  const onCommit = vi.fn();
  const onHide = vi.fn();
  const beside = {
    hint: "Release to hide sheet",
    onHide: vi.fn(),
    onReach: vi.fn(),
  } satisfies SeamBeside;
  const onMovingChange = vi.fn();
  const show = (size: number) => void shown.push(size);
  /** Renders the handle with these callbacks, within limits that may change. */
  const render = (max: number) =>
    act(() =>
      root.render(
        <PaneResizeHandle
          ariaControls="pane"
          ariaLabel="Resize pane"
          beside={props.beside ? beside : undefined}
          detents={props.detents}
          max={max}
          min={range.min}
          onCommit={onCommit}
          onHide={props.hides ? onHide : undefined}
          onMovingChange={onMovingChange}
          range={range}
          show={show}
          shownSize={props.shownSize}
          side="left"
          value={props.value ?? 260}
        />,
      ),
    );
  render(range.max);
  const handle = container.querySelector<HTMLElement>('[role="separator"]')!;
  return { beside, handle, onCommit, onHide, onMovingChange, render, shown };
}

function pointer(target: HTMLElement, type: string, clientX: number) {
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, button: 0, clientX, clientY: 300, pointerId: 1 }),
  );
}

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));

/** Presses at 500, moves through each x (a frame apiece), and lets go at the last. */
async function drag(handle: HTMLElement, ...xs: number[]) {
  act(() => pointer(handle, "pointerdown", 500));
  for (const x of xs) {
    act(() => pointer(handle, "pointermove", x));
    await act(frame);
  }
  act(() => pointer(handle, "pointerup", xs.at(-1)!));
}

describe("PaneResizeHandle gestures", () => {
  it("follows the pointer a frame at a time and commits once, where it lands", async () => {
    const { handle, onCommit, onMovingChange, shown } = mount();
    await drag(handle, 520, 560);
    expect(shown).toContain(280);
    expect(shown.at(-1)).toBe(320);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(320, null);
    expect(onMovingChange.mock.calls).toEqual([[true], [false]]);
    expect(handle.hasAttribute("data-resizing")).toBe(false);
    expect(document.documentElement.classList.contains("is-resizing-pane")).toBe(false);
  });

  it("gives past its most while held, then settles back to it", async () => {
    const { handle, onCommit, shown } = mount();
    act(() => pointer(handle, "pointerdown", 500));
    act(() => pointer(handle, "pointermove", 700));
    await act(frame);
    expect(handle.getAttribute("data-edge")).toBe("strain");
    expect(shown.at(-1)).toBeGreaterThan(range.max);
    act(() => pointer(handle, "pointerup", 700));
    expect(shown.at(-1)).toBe(range.max);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.max, null);
    expect(handle.hasAttribute("data-edge")).toBe(false);
  });

  it("catches at the default as it passes", async () => {
    const { handle, onCommit } = mount({ value: 300 });
    await drag(handle, 450);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.defaultValue, "default");
  });

  it("catches at a detent its owner adds, and stops a key's step there", async () => {
    const { handle, onCommit } = mount({ detents: { snap: 323 }, value: 260 });
    await drag(handle, 557);
    expect(onCommit).toHaveBeenLastCalledWith(323, "snap");
    // Each drag is pressed at 500, from where the pane stands.
    await drag(handle, 527);
    expect(onCommit).toHaveBeenLastCalledWith(350, null);
    const narrow = () =>
      act(
        () =>
          void handle.dispatchEvent(
            new KeyboardEvent("keydown", { bubbles: true, key: "ArrowLeft" }),
          ),
      );
    narrow();
    narrow();
    narrow();
    expect(onCommit).toHaveBeenLastCalledWith(326, null);
    narrow();
    expect(onCommit).toHaveBeenLastCalledWith(323, "snap");
    narrow();
    expect(onCommit).toHaveBeenLastCalledWith(315, null);
  });

  it("changes nothing for a press let go without moving, where its owner has moved the pane", () => {
    const { handle, onCommit, shown } = mount({
      detents: { snap: 300 },
      shownSize: () => 300,
      value: 260,
    });
    act(() => pointer(handle, "pointerdown", 500));
    act(() => pointer(handle, "pointerup", 500));
    expect(onCommit).not.toHaveBeenCalled();
    expect(shown.filter((size) => size !== 300)).toEqual([]);
  });

  it("changes nothing let go where it was grabbed, or stepped against a limit", async () => {
    const { handle, onCommit, shown } = mount({ value: range.max });
    await drag(handle, 560);
    await drag(handle, 400, 500);
    for (const key of ["End", "ArrowRight"])
      act(() => void handle.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key })));
    expect(onCommit).not.toHaveBeenCalled();
    expect(shown.at(-1)).toBe(range.max);
  });

  it("where a named detent stands at the default, chooses the default", async () => {
    const { handle, onCommit } = mount({ detents: { snap: range.defaultValue }, value: 300 });
    await drag(handle, 450);
    expect(onCommit).toHaveBeenLastCalledWith(range.defaultValue, "default");
  });

  it("starts from where its owner shows the pane, which it may have moved", async () => {
    const { handle, onCommit } = mount({ shownSize: () => 300, value: 260 });
    await drag(handle, 520);
    expect(onCommit).toHaveBeenLastCalledWith(320, null);
  });

  it("hides a pane that can when let go far under its least, without keeping a width", async () => {
    const { handle, onCommit, onHide } = mount({ hides: true });
    act(() => pointer(handle, "pointerdown", 500));
    act(() => pointer(handle, "pointermove", 500 - (260 - range.min) - paneHideReach - 10));
    await act(frame);
    expect(handle.getAttribute("data-edge")).toBe("hide");
    expect(handle.querySelector(".seam__hint")?.textContent).toBe("Release to hide");
    act(() => pointer(handle, "pointerup", 100));
    expect(onHide).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("hides the sheet beside when let go far past its floor, and only then", async () => {
    const { beside, handle, onCommit } = mount({ beside: true });
    expect(handle.querySelector(".seam__hint--beside")?.textContent).toBe("Release to hide sheet");
    const far = 500 + (range.max - 260) + paneHideReach + 10;
    act(() => pointer(handle, "pointerdown", 500));
    act(() => pointer(handle, "pointermove", far - 10));
    await act(frame);
    expect(handle.getAttribute("data-edge")).toBe("strain");
    act(() => pointer(handle, "pointermove", far));
    await act(frame);
    expect(handle.getAttribute("data-edge")).toBe("hide-beside");
    expect(beside.onReach.mock.calls).toEqual([[true]]);
    act(() => pointer(handle, "pointerup", far));
    expect(beside.onHide).toHaveBeenCalledTimes(1);
    // The owner, whose layout changes, clears the reach; the pane keeps its width.
    expect(beside.onReach.mock.calls).toEqual([[true]]);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("brought back from hiding the sheet beside, keeps it and settles at the most", async () => {
    const { beside, handle, onCommit } = mount({ beside: true });
    const far = 500 + (range.max - 260) + paneHideReach + 10;
    act(() => pointer(handle, "pointerdown", 500));
    act(() => pointer(handle, "pointermove", far));
    await act(frame);
    act(() => pointer(handle, "pointermove", far - 10));
    await act(frame);
    expect(beside.onReach.mock.calls).toEqual([[true], [false]]);
    act(() => pointer(handle, "pointermove", far));
    await act(frame);
    act(() => pointer(handle, "pointercancel", far));
    expect(beside.onReach.mock.calls).toEqual([[true], [false], [true], [false]]);
    expect(beside.onHide).not.toHaveBeenCalled();
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.max, null);
  });

  it("only resists for a pane that cannot hide", async () => {
    const { handle, onCommit } = mount();
    expect(handle.querySelector(".seam__hint")).toBeNull();
    await drag(handle, 100);
    expect(handle.hasAttribute("data-edge")).toBe(false);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.min, null);
  });

  it("returns to the default on a double-click and steps by key", () => {
    const { handle, onCommit } = mount({ value: 320 });
    act(() => void handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(onCommit).toHaveBeenLastCalledWith(range.defaultValue, "default");
    act(
      () => void handle.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "End" })),
    );
    expect(onCommit).toHaveBeenLastCalledWith(range.max, null);
  });

  it("keeps a pane whose gesture the pointer did not end, even past the hide point", async () => {
    const { handle, onCommit, onHide } = mount({ hides: true });
    act(() => pointer(handle, "pointerdown", 500));
    act(() => pointer(handle, "pointermove", 100));
    await act(frame);
    expect(handle.getAttribute("data-edge")).toBe("hide");
    act(() => pointer(handle, "pointercancel", 100));
    expect(onHide).not.toHaveBeenCalled();
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.min, null);
  });

  it("taken away mid-gesture, keeps the width held and never hides", async () => {
    const { handle, onCommit, onHide, onMovingChange } = mount({ hides: true });
    act(() => pointer(handle, "pointerdown", 500));
    act(() => pointer(handle, "pointermove", 100));
    await act(frame);
    act(() => root.render(<></>));
    expect(onHide).not.toHaveBeenCalled();
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.min, null);
    expect(onMovingChange.mock.calls).toEqual([[true], [false]]);
    expect(document.documentElement.classList.contains("is-resizing-pane")).toBe(false);
  });

  describe("with motion", () => {
    beforeEach(() => vi.stubGlobal("matchMedia", () => ({ matches: false })));

    /** Runs frames on a clock stepped 16ms at a time: the spring runs on frames' timestamps. */
    function steppedFrames() {
      const waiting = new Map<number, FrameRequestCallback>();
      let next = 0;
      let now = 0;
      vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
        waiting.set(++next, callback);
        return next;
      });
      vi.stubGlobal("cancelAnimationFrame", (id: number) => waiting.delete(id));
      return () =>
        act(() => {
          now += 16;
          const due = [...waiting.values()];
          waiting.clear();
          for (const callback of due) callback(now);
        });
    }

    it("steps by key from where a spring was taking the pane, and shows it at once", async () => {
      const { handle, onCommit, shown } = mount({ value: 320 });
      act(() => void handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      await act(frame);
      await act(frame);
      expect(onCommit).not.toHaveBeenCalled();
      act(
        () =>
          void handle.dispatchEvent(
            new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }),
          ),
      );
      expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.defaultValue + range.step, null);
      expect(shown.at(-1)).toBe(range.defaultValue + range.step);
      await act(frame);
      expect(shown.at(-1)).toBe(range.defaultValue + range.step);
    });

    it("comes to rest within limits that narrow while it springs", () => {
      const tick = steppedFrames();
      const { handle, onCommit, render, shown } = mount({ value: 320 });
      act(() => void handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      tick();
      tick();
      render(240);
      for (let i = 0; i < 200 && !onCommit.mock.calls.length; i++) tick();
      // The default it was springing to, within the narrower limits.
      expect(onCommit).toHaveBeenCalledExactlyOnceWith(240, "default");
      expect(shown.at(-1)).toBe(240);
    });

    it("lets a spring a press caught land, the press let go without moving", () => {
      const tick = steppedFrames();
      const { handle, onCommit, shown } = mount({ value: 320 });
      act(() => void handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      tick();
      tick();
      act(() => pointer(handle, "pointerdown", 500));
      act(() => pointer(handle, "pointerup", 500));
      expect(onCommit).not.toHaveBeenCalled();
      for (let i = 0; i < 200 && !onCommit.mock.calls.length; i++) tick();
      expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.defaultValue, "default");
      expect(shown.at(-1)).toBe(range.defaultValue);
    });

    it("taken away mid-spring, keeps where the spring was going", async () => {
      const { handle, onCommit } = mount({ value: 320 });
      act(() => void handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      await act(frame);
      await act(frame);
      act(() => root.render(<></>));
      expect(onCommit).toHaveBeenCalledExactlyOnceWith(range.defaultValue, "default");
    });

    it("one seam coming to rest leaves the page resizing while another moves", async () => {
      const first = mount({ value: 320 });
      const second = document.createElement("div");
      document.body.append(second);
      const other = createRoot(second);
      act(() =>
        other.render(
          <PaneResizeHandle
            ariaControls="other"
            ariaLabel="Resize other"
            max={range.max}
            min={range.min}
            onCommit={() => undefined}
            range={range}
            show={() => undefined}
            side="right"
            value={300}
          />,
        ),
      );
      const otherHandle = second.querySelector<HTMLElement>('[role="separator"]')!;
      act(() => pointer(otherHandle, "pointerdown", 500));
      act(() => void first.handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      act(
        () =>
          void first.handle.dispatchEvent(
            new KeyboardEvent("keydown", { bubbles: true, key: "End" }),
          ),
      );
      expect(document.documentElement.classList.contains("is-resizing-pane")).toBe(true);
      act(() => pointer(otherHandle, "pointerup", 500));
      await act(frame);
      for (
        let i = 0;
        i < 60 && document.documentElement.classList.contains("is-resizing-pane");
        i++
      )
        await act(frame);
      expect(document.documentElement.classList.contains("is-resizing-pane")).toBe(false);
      act(() => other.unmount());
      second.remove();
    });
  });

  it("writes where the pointer is along it, for the pill", () => {
    const { handle } = mount();
    handle.getBoundingClientRect = () => new DOMRect(500, 0, 7, 800);
    act(() => pointer(handle, "pointermove", 503));
    expect(handle.style.getPropertyValue("--seam-at")).toBe("300px");
    handle.dispatchEvent(
      new PointerEvent("pointermove", { bubbles: true, clientX: 503, clientY: 2, pointerId: 1 }),
    );
    // Clear of the sheets' rounded corners.
    expect(handle.style.getPropertyValue("--seam-at")).toBe("28px");
  });
});
