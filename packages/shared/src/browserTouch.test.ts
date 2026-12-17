import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowserTouchGesture } from "./browserTouch.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
function setup(platform: "ios" | "android" = "ios", frameMs = 16) {
  const wheel = vi.fn<(point: string, dx: number, dy: number) => boolean>(() => true);
  const pointer = vi.fn<
    (point: string, action: "down" | "move" | "up", button: "left" | "right" | "none") => boolean
  >(() => true);
  const cancelPointer = vi.fn();
  const contact = vi.fn();
  const onTap = vi.fn();
  const onDragEnd = vi.fn();
  const onTravel = vi.fn<(dy: number) => void>();
  let usable = true;
  const gesture = createBrowserTouchGesture({
    platform,
    usable: () => usable,
    wheel,
    pointer,
    cancelPointer,
    contact,
    onTap,
    onDragEnd,
    onTravel,
    schedule: (callback) => {
      const id = setTimeout(callback, frameMs);
      return () => clearTimeout(id);
    },
  });
  const start = (drag = false) => gesture.start({ point: "page", x: 50, y: 150, scale: 2, drag });
  const scroll = () => {
    start();
    vi.advanceTimersByTime(16);
    gesture.move({ point: "page", x: 50, y: 130 });
    vi.advanceTimersByTime(16);
    gesture.move({ point: "page", x: 50, y: 110 });
    gesture.release();
  };
  return {
    gesture,
    start,
    scroll,
    wheel,
    pointer,
    cancelPointer,
    contact,
    onTap,
    onDragEnd,
    onTravel,
    disconnect: () => {
      usable = false;
    },
  };
}
describe("streamed finger input", () => {
  it("acknowledges contact locally, defers a tap, and consumes a stationary long press", () => {
    const { gesture, start, pointer, contact, onTap } = setup();
    start();
    expect(contact).toHaveBeenLastCalledWith({ x: 50, y: 150 });
    expect(pointer).not.toHaveBeenCalled();
    gesture.release();
    expect(pointer.mock.calls).toEqual([
      ["page", "down", "left"],
      ["page", "up", "left"],
    ]);
    expect(onTap).toHaveBeenCalledOnce();
    pointer.mockClear();
    start();
    vi.advanceTimersByTime(500);
    gesture.move({ point: "page", x: 50, y: 80 });
    gesture.release();
    expect(pointer.mock.calls).toEqual([
      ["page", "down", "right"],
      ["page", "up", "right"],
    ]);
    expect(onTap).toHaveBeenCalledOnce();
    expect(contact).toHaveBeenLastCalledWith(null);
  });
  it("measures cumulative slop and cancels long press as soon as scrolling wins", () => {
    const { gesture, start, wheel, pointer } = setup();
    start();
    for (let dy = 2; dy <= 10; dy += 2) {
      vi.advanceTimersByTime(16);
      gesture.move({ point: "page", x: 50, y: 150 - dy });
    }
    vi.advanceTimersByTime(600);
    gesture.release();
    expect(wheel).toHaveBeenCalled();
    expect(wheel.mock.calls[0]).toEqual(["page", 0, 20]);
    expect(pointer).not.toHaveBeenCalled();
  });
  it.each(["ios", "android"] as const)("decays a bounded %s fling by elapsed time", (platform) => {
    const { scroll, wheel, pointer } = setup(platform);
    scroll();
    wheel.mockClear();
    vi.advanceTimersByTime(16);
    const first = wheel.mock.calls[0]![2];
    vi.advanceTimersByTime(16);
    expect(wheel.mock.calls[1]![2]).toBeLessThan(first);
    expect(first).toBeGreaterThan(0);
    vi.advanceTimersByTime(1300);
    const count = wheel.mock.calls.length;
    expect(count).toBeLessThanOrEqual(75);
    vi.advanceTimersByTime(5000);
    expect(wheel).toHaveBeenCalledTimes(count);
    expect(pointer).not.toHaveBeenCalled();
  });
  it("reports the person's travel in screen points through the drag and its fling", () => {
    const { scroll, wheel, onTravel } = setup();
    scroll();
    // Two 20-point samples up the screen read 20 points down the page each, at any page scale.
    expect(onTravel.mock.calls).toEqual([[20], [20]]);
    wheel.mockClear();
    onTravel.mockClear();
    vi.advanceTimersByTime(1300);
    const glide = wheel.mock.calls.reduce((sum, call) => sum + call[2], 0);
    const travelled = onTravel.mock.calls.reduce((sum, call) => sum + call[0], 0);
    expect(onTravel).toHaveBeenCalledTimes(wheel.mock.calls.length);
    expect(travelled).toBeGreaterThan(0);
    // The page moved twice as far as the screen: `start` maps 2 page pixels to each point.
    expect(travelled).toBeCloseTo(glide / 2, 5);
  });
  it("reports no travel for a tap, a long press, a precision drag or a refused scroll", () => {
    const { gesture, start, wheel, onTravel } = setup();
    start();
    gesture.move({ point: "page", x: 50, y: 145 });
    gesture.release();
    start();
    vi.advanceTimersByTime(500);
    gesture.move({ point: "page", x: 50, y: 80 });
    gesture.release();
    start(true);
    gesture.move({ point: "page", x: 50, y: 80 });
    gesture.release();
    wheel.mockReturnValue(false);
    start();
    gesture.move({ point: "page", x: 50, y: 100 });
    gesture.release();
    vi.advanceTimersByTime(1300);
    expect(onTravel).not.toHaveBeenCalled();
  });
  it.each(["refused", "cancelled", "accepted"])(
    "reports paced drag samples only once their wheel is accepted (%s)",
    (outcome) => {
      const { gesture, start, wheel, onTravel } = setup("ios", 8);
      start();
      gesture.move({ point: "page", x: 50, y: 140 });
      vi.advanceTimersByTime(4);
      gesture.move({ point: "page", x: 50, y: 130 });
      vi.advanceTimersByTime(4);
      gesture.move({ point: "page", x: 50, y: 114 });
      expect(wheel).toHaveBeenCalledOnce();
      expect(onTravel.mock.calls).toEqual([[10]]);
      if (outcome === "cancelled") gesture.cancel();
      if (outcome === "refused") wheel.mockReturnValue(false);
      vi.advanceTimersByTime(8);
      expect(wheel).toHaveBeenCalledTimes(outcome === "cancelled" ? 1 : 2);
      expect(onTravel.mock.calls).toEqual(outcome === "accepted" ? [[10], [10], [16]] : [[10]]);
    },
  );
  it("integrates the same distance at different display cadences and decelerates faster on Android", () => {
    const total = (platform: "ios" | "android", frameMs: number) => {
      const { scroll, wheel } = setup(platform, frameMs);
      scroll();
      wheel.mockClear();
      vi.advanceTimersByTime(1200);
      return wheel.mock.calls.reduce((sum, call) => sum + call[2], 0);
    };
    expect(total("ios", 16)).toBeCloseTo(total("ios", 24), 5);
    expect(total("android", 16)).toBeLessThan(total("ios", 16));
  });
  it("bounds release velocity and does not fling after a stationary finish", () => {
    const { gesture, start, wheel } = setup();
    start();
    vi.advanceTimersByTime(1);
    gesture.move({ point: "page", x: 50, y: -10000 });
    gesture.release();
    wheel.mockClear();
    vi.advanceTimersByTime(16);
    expect(wheel.mock.calls[0]![2]).toBeLessThanOrEqual(6 * 16);
    gesture.cancel();
    start();
    vi.advanceTimersByTime(16);
    gesture.move({ point: "page", x: 50, y: 100 });
    vi.advanceTimersByTime(100);
    gesture.release();
    wheel.mockClear();
    vi.advanceTimersByTime(1000);
    expect(wheel).not.toHaveBeenCalled();
  });
  it("never catches up after suspension", () => {
    const { scroll, wheel } = setup("ios", 200);
    scroll();
    wheel.mockClear();
    vi.advanceTimersByTime(2000);
    expect(wheel).not.toHaveBeenCalled();
  });
  it.each(["cancel", "contact", "pinch", "disconnect", "rejection"])(
    "stops inertia on %s",
    (reason) => {
      const { gesture, start, scroll, wheel, disconnect } = setup();
      scroll();
      if (reason === "cancel") gesture.cancel();
      if (reason === "contact") start();
      if (reason === "pinch") gesture.contacts(2);
      if (reason === "disconnect") disconnect();
      if (reason === "rejection") wheel.mockReturnValue(false);
      wheel.mockClear();
      vi.advanceTimersByTime(2000);
      expect(wheel).toHaveBeenCalledTimes(reason === "rejection" ? 1 : 0);
    },
  );
  it("holds a precision drag without scroll arbitration and cancels it before pinch; all fingers must lift", () => {
    const { gesture, start, pointer, cancelPointer, wheel, onDragEnd } = setup();
    start(true);
    vi.advanceTimersByTime(600);
    gesture.move({ point: "end", x: 90, y: 110 });
    expect(pointer.mock.calls).toEqual([
      ["page", "down", "left"],
      ["end", "move", "none"],
    ]);
    gesture.contacts(2);
    expect(cancelPointer).toHaveBeenCalledExactlyOnceWith("end");
    expect(onDragEnd).toHaveBeenCalledOnce();
    gesture.contacts(1);
    start();
    gesture.release();
    expect(pointer).toHaveBeenCalledTimes(2);
    gesture.contacts(0);
    start(true);
    gesture.release();
    expect(pointer.mock.calls.slice(-2)).toEqual([
      ["page", "down", "left"],
      ["page", "up", "left"],
    ]);
    expect(wheel).not.toHaveBeenCalled();
  });
  it("cleans up refused drag moves and releases without replay", () => {
    const { gesture, start, pointer, cancelPointer, onDragEnd } = setup();
    start(true);
    pointer.mockReturnValue(false);
    gesture.move({ point: "end", x: 90, y: 110 });
    gesture.release();
    expect(cancelPointer).toHaveBeenCalledExactlyOnceWith("end");
    expect(onDragEnd).toHaveBeenCalledOnce();
  });
  it("sends leading scroll immediately and flushes only compatible trailing samples together", () => {
    const { gesture, start, wheel } = setup();
    start();
    const move = (y: number) => gesture.move({ point: "page", x: 50, y });
    move(140);
    move(130);
    move(120);
    expect(wheel.mock.calls).toEqual([["page", 0, 20]]);
    vi.advanceTimersByTime(16);
    expect(wheel.mock.calls).toEqual([
      ["page", 0, 20],
      ["page", 0, 40],
    ]);
    move(115);
    move(110);
    expect(wheel).toHaveBeenCalledTimes(2);
    move(125);
    expect(wheel).toHaveBeenLastCalledWith("page", 0, 20);
    gesture.release();
    expect(wheel).toHaveBeenLastCalledWith("page", 0, -30);
  });
  it.each(["scroll", "drag"])(
    "sends one %s update per frame throughout continuous motion",
    (mode) => {
      const { gesture, start, wheel, pointer } = setup();
      start(mode === "drag");
      pointer.mockClear();
      const updates = mode === "drag" ? pointer : wheel;
      const move = (y: number) => gesture.move({ point: String(y), x: 50, y });
      move(140);
      expect(updates).toHaveBeenCalledOnce();
      for (let frame = 1; frame <= 4; frame++) {
        const y = 140 - frame * 10;
        move(y + 5);
        vi.advanceTimersByTime(8);
        move(y);
        expect(updates).toHaveBeenCalledTimes(frame);
        vi.advanceTimersByTime(8);
        expect(updates).toHaveBeenCalledTimes(frame + 1);
        if (mode === "drag") expect(pointer).toHaveBeenLastCalledWith(String(y), "move", "none");
        else expect(wheel).toHaveBeenLastCalledWith("page", 0, 20);
      }
      vi.advanceTimersByTime(16);
      move(90);
      expect(updates).toHaveBeenCalledTimes(6);
      gesture.cancel();
    },
  );
  it("revalidates eligibility on release before flushing or flinging", () => {
    const { gesture, start, wheel, disconnect } = setup();
    start();
    gesture.move({ point: "page", x: 50, y: 135 });
    gesture.move({ point: "page", x: 50, y: 110 });
    disconnect();
    gesture.release();
    vi.advanceTimersByTime(1500);
    expect(wheel).toHaveBeenCalledExactlyOnceWith("page", 0, 30);
  });
  it("uses event timestamps even when JS receives the whole gesture together", () => {
    const { gesture, wheel } = setup();
    gesture.start({ point: "page", x: 50, y: 150, scale: 1, drag: false, timeStamp: 4000 });
    gesture.move({ point: "page", x: 50, y: 130, timeStamp: 4020 });
    gesture.release();
    vi.advanceTimersByTime(16);
    expect(wheel.mock.calls[1]?.[2]).toBeCloseTo(500 * (1 - Math.exp(-16 / 500)));
  });
  it.each([NaN, Infinity, -Infinity])(
    "stays on receipt time after an invalid start (%s)",
    (timeStamp) => {
      const { gesture, wheel } = setup();
      gesture.start({ point: "page", x: 50, y: 150, scale: 1, drag: false, timeStamp });
      vi.advanceTimersByTime(20);
      gesture.move({ point: "page", x: 50, y: 130, timeStamp: 4000 });
      gesture.release();
      vi.advanceTimersByTime(16);
      expect(wheel.mock.calls[1]?.[2]).toBeCloseTo(500 * (1 - Math.exp(-16 / 500)));
    },
  );
  it.each([NaN, Infinity, -Infinity, undefined])(
    "ignores a missing or invalid event time (%s) without switching clocks",
    (timeStamp) => {
      const { gesture, wheel } = setup();
      gesture.start({ point: "page", x: 50, y: 150, scale: 1, drag: false, timeStamp: 4000 });
      gesture.move({ point: "page", x: 50, y: 130, ...(timeStamp !== undefined && { timeStamp }) });
      gesture.move({ point: "page", x: 50, y: 110, timeStamp: 4020 });
      gesture.release();
      vi.advanceTimersByTime(16);
      expect(wheel.mock.calls[2]?.[2]).toBeCloseTo(500 * (1 - Math.exp(-16 / 500)));
    },
  );
  it.each([4005, 4101, NaN, Infinity])(
    "discards stale velocity on a bad final interval ending at %s",
    (timeStamp) => {
      const { gesture, wheel } = setup();
      gesture.start({ point: "page", x: 50, y: 150, scale: 1, drag: false, timeStamp: 4000 });
      gesture.move({ point: "page", x: 50, y: 130, timeStamp: 4020 });
      gesture.move({ point: "page", x: 50, y: 110, timeStamp });
      gesture.release();
      vi.advanceTimersByTime(100);
      expect(wheel.mock.calls).toEqual([
        ["page", 0, 20],
        ["page", 0, 20],
      ]);
    },
  );
  it.each([NaN, Infinity])("never forwards non-finite motion (%s) as a wheel delta", (x) => {
    const { gesture, start, wheel } = setup();
    start();
    gesture.move({ point: "page", x, y: 130 });
    gesture.release();
    vi.advanceTimersByTime(100);
    expect(wheel).not.toHaveBeenCalled();
  });
  it("does not fling when a finite interval overflows velocity", () => {
    const { gesture, wheel } = setup();
    gesture.start({ point: "page", x: 50, y: 150, scale: 1, drag: false, timeStamp: 0 });
    gesture.move({ point: "page", x: 50, y: 130, timeStamp: Number.MIN_VALUE });
    gesture.release();
    vi.advanceTimersByTime(100);
    expect(wheel).toHaveBeenCalledExactlyOnceWith("page", 0, 20);
  });
  it("sends the leading drag, then only the newest move before up", () => {
    const { gesture, start, pointer } = setup();
    start(true);
    for (const point of ["first", "skip", "last"]) gesture.move({ point, x: 50, y: 110 });
    expect(pointer).toHaveBeenCalledTimes(2);
    gesture.release();
    vi.advanceTimersByTime(16);
    expect(pointer.mock.calls.slice(1)).toEqual([
      ["first", "move", "none"],
      ["last", "move", "none"],
      ["last", "up", "left"],
    ]);
  });

  it("coalesces minor horizontal finger wobble during vertical scrolling without extra flushes", () => {
    const { gesture, start, wheel } = setup();
    start();
    // Leading move breaks slop and flushes immediately.
    gesture.move({ point: "page", x: 50, y: 140 });
    expect(wheel).toHaveBeenCalledTimes(1);
    // Within one frame, minor +/-1 px horizontal tremor during vertical drag stays coalesced.
    gesture.move({ point: "page", x: 49.5, y: 130 });
    gesture.move({ point: "page", x: 50, y: 120 });
    gesture.move({ point: "page", x: 50.5, y: 110 });
    expect(wheel).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(16);
    expect(wheel).toHaveBeenCalledTimes(2);
    expect(wheel).toHaveBeenLastCalledWith("page", -1, 60);
    gesture.cancel();
  });

  it("smooths fling velocity across the trailing touch window when the final lift sample slows", () => {
    const { gesture, wheel } = setup();
    gesture.start({ point: "page", x: 50, y: 300, scale: 1, drag: false, timeStamp: 1_000 });
    gesture.move({ point: "page", x: 50, y: 260, timeStamp: 1_016 }); // dy=40, v=2.5
    gesture.move({ point: "page", x: 50, y: 220, timeStamp: 1_032 }); // dy=40, v=2.5
    gesture.move({ point: "page", x: 50, y: 218, timeStamp: 1_048 }); // dy=2 (finger lift slow-down)
    gesture.release();
    wheel.mockClear();
    vi.advanceTimersByTime(16);
    // Rolling window average velocity is 82 / 48 ~= 1.71 px/ms instead of collapsed 2/16 = 0.125.
    expect(wheel.mock.calls[0]?.[2]).toBeGreaterThan(20);
  });

  it("paces 120 Hz ProMotion touch and fling wheel events to ~60 Hz with identical fling distance", () => {
    const runFling = (frameMs: number) => {
      const { scroll, wheel } = setup("ios", frameMs);
      scroll();
      wheel.mockClear();
      vi.advanceTimersByTime(1200);
      return {
        calls: wheel.mock.calls.length,
        distance: wheel.mock.calls.reduce((sum, call) => sum + call[2], 0),
      };
    };
    const hz60 = runFling(16);
    const hz120 = runFling(8);
    expect(hz120.distance).toBeCloseTo(hz60.distance, 5);
    expect(hz120.calls).toBeLessThanOrEqual(75);

    // Active drag on a 120 Hz screen also coalesces sub-10ms ticks into ~60 Hz messages.
    const { gesture, start, wheel } = setup("ios", 8);
    start();
    gesture.move({ point: "page", x: 50, y: 140 });
    expect(wheel).toHaveBeenCalledTimes(1);
    let y = 140;
    for (let tick = 1; tick <= 12; tick++) {
      y -= 5;
      vi.advanceTimersByTime(8);
      gesture.move({ point: "page", x: 50, y });
    }
    vi.advanceTimersByTime(16);
    // 12 ticks at 8 ms = 96 ms (~6 frames at 60 Hz) + leading = ~7 calls, never 13.
    expect(wheel.mock.calls.length).toBeLessThanOrEqual(8);
    const totalDy = wheel.mock.calls.reduce((sum, call) => sum + call[2], 0);
    expect(totalDy).toBe((150 - y) * 2);
    gesture.cancel();

    // 90 Hz screens (11 ms frames) are never dropped to 45 Hz.
    const hz90 = setup("android", 11);
    hz90.start();
    hz90.gesture.move({ point: "page", x: 50, y: 140 });
    for (let tick = 1; tick <= 4; tick++) {
      vi.advanceTimersByTime(11);
      hz90.gesture.move({ point: "page", x: 50, y: 140 - tick * 5 });
    }
    vi.advanceTimersByTime(11);
    expect(hz90.wheel.mock.calls.length).toBe(5);
    hz90.gesture.cancel();
  });

  it("ignores zero-delta scroll moves without flushing pending wheel deltas early", () => {
    const { gesture, start, wheel } = setup();
    start();
    gesture.move({ point: "page", x: 50, y: 140 }); // leading flush
    expect(wheel).toHaveBeenCalledTimes(1);
    gesture.move({ point: "page", x: 50, y: 130 }); // queued dy = 20
    gesture.move({ point: "page", x: 50, y: 130 }); // zero-delta: must NOT flush early or send (0,0)
    gesture.move({ point: "page", x: 50, y: 120 }); // merges into queued dy = 40
    expect(wheel).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(16);
    expect(wheel).toHaveBeenCalledTimes(2);
    expect(wheel).toHaveBeenLastCalledWith("page", 0, 40);
    gesture.cancel();
  });

  it("clears old velocity when a zero-delta pause is followed by a direction reversal", () => {
    const { gesture, wheel } = setup();
    gesture.start({ point: "page", x: 50, y: 300, scale: 1, drag: false, timeStamp: 1_000 });
    gesture.move({ point: "page", x: 50, y: 260, timeStamp: 1_016 }); // dy = +40
    gesture.move({ point: "page", x: 50, y: 260, timeStamp: 1_032 }); // dy = 0 (brief pause)
    gesture.move({ point: "page", x: 50, y: 270, timeStamp: 1_048 }); // dy = -10 (reversal)
    gesture.release();
    wheel.mockClear();
    vi.advanceTimersByTime(16);
    // Fling must follow the final reversed direction (negative dy), never the stale +40 direction.
    expect(wheel.mock.calls[0]?.[2]).toBeLessThan(0);
  });
});
