import { afterEach, describe, expect, it, vi } from "vitest";
import {
  paneDrag,
  paneHideReach,
  paneSizeFromKey,
  paneSizeFromPointer,
  readPersistedPaneSize,
  rubberBand,
  springPaneSize,
  type PaneSizeRange,
} from "./pane-resize-handle.js";

const range: PaneSizeRange = { defaultValue: 288, max: 440, min: 224, step: 16 };
const limits = { detents: [range.defaultValue], hides: false, max: range.max, min: range.min };

describe("PaneResizeHandle", () => {
  it("resizes panes in the direction of their anchored edge", () => {
    expect(paneSizeFromPointer({ clientX: 360, side: "left", startSize: 288, startX: 300 })).toBe(
      348,
    );
    expect(paneSizeFromPointer({ clientX: 240, side: "right", startSize: 430, startX: 300 })).toBe(
      490,
    );
  });

  it("follows the pointer freely inside the range and catches at the default", () => {
    expect(paneDrag({ ...limits, requested: 340.4 })).toEqual({ edge: "free", size: 340 });
    expect(paneDrag({ ...limits, requested: 293 })).toEqual({ edge: "detent", size: 288 });
    expect(paneDrag({ ...limits, requested: 283 })).toEqual({ edge: "detent", size: 288 });
    expect(paneDrag({ ...limits, requested: 296 })).toEqual({ edge: "free", size: 296 });
  });

  it("catches at each detent, the nearest where two reach", () => {
    const detents = [range.defaultValue, 360, 300];
    expect(paneDrag({ ...limits, detents, requested: 355 })).toEqual({ edge: "detent", size: 360 });
    expect(paneDrag({ ...limits, detents, requested: 330 })).toEqual({ edge: "free", size: 330 });
    // 294 is 6 from the default and 6 from 300: the first named wins a tie.
    expect(paneDrag({ ...limits, detents, requested: 294 }).size).toBe(range.defaultValue);
    expect(paneDrag({ ...limits, detents, requested: 295 }).size).toBe(300);
  });

  it("gives less past a limit the further it is pulled, never as far as its reach", () => {
    expect(rubberBand(0)).toBe(0);
    expect(rubberBand(-12)).toBe(0);
    const near = rubberBand(20);
    const far = rubberBand(200);
    expect(near).toBeGreaterThan(0);
    expect(far).toBeGreaterThan(near);
    expect(far - near).toBeLessThan(200 - 20);
    expect(rubberBand(1e9)).toBeLessThan(40);

    const over = paneDrag({ ...limits, requested: range.max + 100 });
    expect(over.edge).toBe("strain");
    expect(over.size).toBeGreaterThan(range.max);
    expect(over.size).toBeLessThan(range.max + 40);
    const under = paneDrag({ ...limits, requested: range.min - 100 });
    expect(under.edge).toBe("strain");
    expect(under.size).toBeLessThan(range.min);
    expect(under.size).toBeGreaterThan(range.min - 40);
  });

  it("offers to hide only a pane that can, and only pulled far under its least", () => {
    const deep = range.min - paneHideReach - 1;
    expect(paneDrag({ ...limits, hides: true, requested: range.min - 10 }).edge).toBe("strain");
    expect(paneDrag({ ...limits, hides: true, requested: deep }).edge).toBe("hide");
    expect(paneDrag({ ...limits, hides: false, requested: deep }).edge).toBe("strain");
  });

  it("offers to hide the sheet beside only past the maximum plus the hide distance", () => {
    const past = range.max + paneHideReach;
    expect(paneDrag({ ...limits, hidesBeside: true, requested: past }).edge).toBe("strain");
    const hiding = paneDrag({ ...limits, hidesBeside: true, requested: past + 1 });
    expect(hiding.edge).toBe("hide-beside");
    expect(hiding.size).toBeLessThan(range.max + 40);
    expect(paneDrag({ ...limits, requested: past + 1 }).edge).toBe("strain");
  });

  it("clamps keyboard resizing to the active range", () => {
    expect(
      paneSizeFromKey({ key: "Home", max: 960, min: 320, side: "right", step: 24, value: 430 }),
    ).toBe(320);
    expect(
      paneSizeFromKey({
        key: "ArrowLeft",
        max: 960,
        min: 320,
        side: "right",
        step: 24,
        value: 430,
      }),
    ).toBe(454);
    expect(
      paneSizeFromKey({ key: "Escape", max: 960, min: 320, side: "right", step: 24, value: 430 }),
    ).toBeNull();
  });

  it("stops a key's step at a detent it would pass, and steps on from it", () => {
    const keyed = (key: string, value: number, side: "left" | "right" = "right") =>
      paneSizeFromKey({ detents: [400, 563], key, max: 960, min: 340, side, step: 20, value });
    expect(keyed("ArrowLeft", 560)).toBe(563);
    expect(keyed("ArrowLeft", 563)).toBe(583);
    expect(keyed("ArrowRight", 583)).toBe(563);
    // Landing on a detent, or short of one, is an ordinary step.
    expect(keyed("ArrowLeft", 380)).toBe(400);
    expect(keyed("ArrowLeft", 520)).toBe(540);
    // A left pane grows to the right.
    expect(keyed("ArrowRight", 390, "left")).toBe(400);
    expect(keyed("ArrowLeft", 410, "left")).toBe(400);
    // The limits are not steps: Home and End go all the way.
    expect(keyed("End", 400)).toBe(960);
  });

  it("loads only finite positive persisted widths", () => {
    expect(readPersistedPaneSize("pane", range, { getItem: () => "372" })).toBe(372);
    expect(readPersistedPaneSize("pane", range, { getItem: () => "999" })).toBe(range.max);
    expect(readPersistedPaneSize("pane", range, { getItem: () => "not-a-number" })).toBe(
      range.defaultValue,
    );
  });
});

describe("springPaneSize", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A frame clock the test advances, 16ms a frame. */
  function frames() {
    const pending = new Map<number, FrameRequestCallback>();
    let next = 0;
    let now = 0;
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      pending.set(++next, callback);
      return next;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => pending.delete(id));
    return {
      run(count: number) {
        for (let index = 0; index < count; index++) {
          const first = pending.entries().next();
          if (first.done) return;
          const [id, callback] = first.value;
          pending.delete(id);
          now += 16;
          callback(now);
        }
      },
    };
  }

  it("eases to its target in whole pixels and finishes once", () => {
    const clock = frames();
    const shown: number[] = [];
    const done = vi.fn();
    springPaneSize(200, 300, (size) => shown.push(size), done);
    clock.run(200);
    expect(done).toHaveBeenCalledTimes(1);
    expect(shown.at(-1)).toBe(300);
    expect(shown.every(Number.isInteger)).toBe(true);
    // Stiff and well damped: it barely passes its target.
    expect(Math.max(...shown)).toBeLessThanOrEqual(303);
    expect(shown.length).toBeLessThan(40);
  });

  it("stops where it stands when cancelled", () => {
    const clock = frames();
    const shown: number[] = [];
    const done = vi.fn();
    const run = springPaneSize(200, 300, (size) => shown.push(size), done);
    clock.run(4);
    run.cancel();
    const stoppedAt = shown.length;
    clock.run(100);
    expect(done).not.toHaveBeenCalled();
    expect(shown.length).toBe(stoppedAt);
  });

  it("lands at once for reduced motion", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const show = vi.fn();
    const done = vi.fn();
    springPaneSize(200, 300, show, done);
    expect(show).toHaveBeenCalledExactlyOnceWith(300);
    expect(done).toHaveBeenCalledTimes(1);
  });
});
