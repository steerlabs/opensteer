import { describe, expect, it, vi } from "vitest";
import type { BrowserFrameView } from "@opensteer/client/host";
import { browserFrameContentRect } from "@opensteer/shared/browserPresentation";
import {
  browserTargetViewport,
  browserViewportSize,
  canMergeQueuedWheel,
  createBrowserViewportAnnouncer,
  normalizedBrowserFramePoint,
  mappedBrowserBox,
  mappedBrowserCaret,
} from "./browser-viewport.js";

describe("browserFrameContentRect", () => {
  it("keeps a stable browser frame at the top, centred across, preserving its aspect ratio", () => {
    expect(
      browserFrameContentRect({ height: 650, left: 10, top: 20, width: 430 }, 1_280, 720),
    ).toEqual({
      height: 241.875,
      left: 10,
      top: 20,
      width: 430,
    });
    const horizontalLetterbox = browserFrameContentRect(
      { height: 300, left: 0, top: 0, width: 960 },
      1_280,
      720,
    );
    expect(horizontalLetterbox?.height).toBe(300);
    expect(horizontalLetterbox?.left).toBeCloseTo(213.333_333);
    expect(horizontalLetterbox?.top).toBe(0);
    expect(horizontalLetterbox?.width).toBeCloseTo(533.333_333);
  });

  it("fits a native region once and never enlarges its DIPs", () => {
    const capture = { width: 800, height: 600 };
    expect(
      browserFrameContentRect({ left: 10, top: 20, width: 400, height: 250 }, 1600, 1200, capture),
    ).toEqual({
      left: 10 + (400 - 800 * (250 / 600)) / 2,
      top: 20,
      width: 800 * (250 / 600),
      height: 250,
    });
    expect(
      browserFrameContentRect({ left: 0, top: 0, width: 1200, height: 900 }, 1600, 1200, capture),
    ).toEqual({
      left: 200,
      top: 0,
      width: 800,
      height: 600,
    });
  });

  it("allows a preview to enlarge a small native region without changing main-view fitting", () => {
    const stage = { left: 0, top: 0, width: 400, height: 300 };
    const capture = { width: 200, height: 100 };
    expect(browserFrameContentRect(stage, 400, 200, capture, "top", true)).toEqual({
      left: 0,
      top: 0,
      width: 400,
      height: 200,
    });
    expect(browserFrameContentRect(stage, 400, 200, capture)).toEqual({
      left: 100,
      top: 0,
      width: 200,
      height: 100,
    });
  });

  it("rejects missing container or frame geometry", () => {
    expect(
      browserFrameContentRect({ height: 0, left: 0, top: 0, width: 430 }, 1_280, 720),
    ).toBeNull();
    expect(
      browserFrameContentRect({ height: 650, left: 0, top: 0, width: 430 }, 0, 720),
    ).toBeNull();
  });
});

describe("explicit browser Fit geometry", () => {
  it("rounds the panel's content box to integer CSS pixels", () => {
    expect(browserViewportSize({ height: 719.51, width: 1_279.49 })).toEqual({
      height: 720,
      width: 1_279,
    });
    expect(browserViewportSize({ height: 0, width: 800 })).toBeNull();
    expect(browserViewportSize({ height: Number.NaN, width: 800 })).toBeNull();
    expect(browserViewportSize({ height: 5_000, width: 8_000 })).toBeNull();
  });
});

describe("normalizedBrowserFramePoint", () => {
  const frame: BrowserFrameView = {
    header: {
      geometryRevision: 4,
      rasterHeight: 720,
      rasterWidth: 1_280,
      surfaceId: "surface-1" as BrowserFrameView["header"]["surfaceId"],
      viewportHeight: 900,
      viewportWidth: 1_600,
    },
  };

  it("maps through the painted frame and carries its authoritative viewport geometry", () => {
    expect(
      normalizedBrowserFramePoint(
        { height: 360, left: 100, top: 50, width: 640 },
        frame,
        420,
        230,
        false,
      ),
    ).toEqual({
      geometryRevision: 4,
      surfaceId: "surface-1",
      viewportHeight: 900,
      viewportWidth: 1_600,
      x: 0.5,
      y: 0.5,
    });
  });

  it("drops a point outside the painted frame unless a drag asks it to be clamped", () => {
    const outside = { height: 360, left: 100, top: 50, width: 640 } as const;
    expect(normalizedBrowserFramePoint(outside, frame, 20, 230, false)).toBeNull();
    expect(normalizedBrowserFramePoint(outside, frame, 20, 230, true)).toMatchObject({
      x: 0,
      y: 0.5,
    });
    expect(normalizedBrowserFramePoint(outside, null, 420, 230, true)).toBeNull();
  });

  it("keeps the capture fence when an uncropped frame fills the stage", () => {
    const header = {
      ...frame.header,
      viewportWidth: 400,
      viewportHeight: 300,
      capture: { width: 400, height: 300, revision: 7 },
    };
    const stage = { left: 20, top: 50, width: 800, height: 600 };
    expect(normalizedBrowserFramePoint(stage, { header }, 620, 500, false)).toMatchObject({
      captureRevision: 7,
      geometryRevision: 4,
      viewportWidth: 400,
      viewportHeight: 300,
      x: 0.75,
      y: 0.75,
    });
    expect(
      normalizedBrowserFramePoint(
        stage,
        { header: { ...header, viewportWidth: 800 } },
        620,
        500,
        false,
      ),
    ).toBeNull();
  });
});

describe("remote caret through the presented frame", () => {
  it("maps viewport coordinates through the actual crop and rejects off-crop carets", () => {
    const picture: BrowserFrameView = {
      header: {
        geometryRevision: 1,
        surfaceId:
          "srf_00000000-0000-4000-8000-000000000001" as BrowserFrameView["header"]["surfaceId"],
        rasterWidth: 400,
        rasterHeight: 300,
        viewportWidth: 800,
        viewportHeight: 600,
        capture: { width: 400, height: 300, revision: 1 },
      },
    };
    const rect = { left: 0, top: 0, width: 800, height: 600 };
    expect(mappedBrowserCaret(rect, picture, { x: 0.25, y: 0.25, height: 0.02 })).toEqual({
      left: 400,
      top: 150,
      height: 12,
    });
    expect(mappedBrowserCaret(rect, picture, { x: 0.75, y: 0.25, height: 0.02 })).toBeNull();
    // An autofill field's box takes the same path, its size scaled with it.
    expect(mappedBrowserBox(rect, picture, { x: 0.25, y: 0.25, width: 0.2, height: 0.05 })).toEqual(
      { left: 400, top: 150, width: 160, height: 30 },
    );
    expect(
      mappedBrowserBox(rect, picture, { x: 0.75, y: 0.25, width: 0.2, height: 0.05 }),
    ).toBeNull();
  });

  it("maps the caret and field box through the enlarged full-viewport capture", () => {
    const picture: BrowserFrameView = {
      header: {
        geometryRevision: 1,
        surfaceId: "surface-1" as BrowserFrameView["header"]["surfaceId"],
        rasterWidth: 800,
        rasterHeight: 600,
        viewportWidth: 400,
        viewportHeight: 300,
        capture: { width: 400, height: 300, revision: 9 },
      },
    };
    const stage = { left: 20, top: 50, width: 800, height: 600 };
    const caret = { x: 0.75, y: 0.5, height: 0.05 };
    expect(mappedBrowserCaret(stage, picture, caret)).toEqual({
      left: 620,
      top: 350,
      height: 30,
    });
    expect(mappedBrowserBox(stage, picture, { ...caret, width: 0.125 })).toEqual({
      left: 620,
      top: 350,
      width: 100,
      height: 30,
    });
  });

  it("places a field's box in a letterboxed picture", () => {
    const picture: BrowserFrameView = {
      header: {
        geometryRevision: 1,
        surfaceId:
          "srf_00000000-0000-4000-8000-000000000001" as BrowserFrameView["header"]["surfaceId"],
        rasterWidth: 400,
        rasterHeight: 300,
        viewportWidth: 800,
        viewportHeight: 600,
      },
    };
    expect(
      mappedBrowserBox({ left: 0, top: 0, width: 800, height: 300 }, picture, {
        x: 0.25,
        y: 0.5,
        width: 0.5,
        height: 0.05,
      }),
    ).toEqual({ left: 300, top: 150, width: 200, height: 15 });
  });
});

describe("canMergeQueuedWheel", () => {
  const make = (
    deltaX: number,
    deltaY: number,
    modifiers: ("alt" | "control" | "meta" | "shift")[] = [],
    captureRevision = 1,
  ) => ({
    deltaMode: 0,
    modifiersKey: modifiers.join(","),
    command: {
      type: "input.wheel" as const,
      surfaceId:
        "srf_00000000-0000-4000-8000-000000000001" as BrowserFrameView["header"]["surfaceId"],
      geometryRevision: 1,
      captureRevision,
      viewportWidth: 1440,
      viewportHeight: 900,
      x: 0.5,
      y: 0.5,
      deltaX,
      deltaY,
      modifiers,
    },
  });

  it("merges trackpad vertical wobble while rejecting ctrl-wheel, perpendicular axes, reversals, and captureRevision changes", () => {
    expect(canMergeQueuedWheel(make(1, 18), make(-1, 18))).toBe(true);
    expect(canMergeQueuedWheel(make(0, 18, ["control"]), make(0, 18, ["control"]))).toBe(false);
    expect(canMergeQueuedWheel(make(18, 0), make(0, 18))).toBe(false);
    expect(canMergeQueuedWheel(make(0, 18), make(0, -18))).toBe(false);
    expect(canMergeQueuedWheel(make(0, 18, [], 1), make(0, 18, [], 2))).toBe(false);
  });
});

describe("createBrowserViewportAnnouncer", () => {
  const surface =
    "srf_00000000-0000-4000-8000-000000000001" as BrowserFrameView["header"]["surfaceId"];

  it("announces initial size immediately, suppresses dragging spam and 768px-floor 1-2px jitter, and commits settled size once", () => {
    vi.useFakeTimers();
    try {
      const sent: Array<{ width: number; height: number }> = [];
      const announcer = createBrowserViewportAnnouncer(
        (_surfaceId, size) => {
          sent.push(size);
          return true;
        },
        () => false,
      );

      // Initial stage 756x825 -> 768x838 announces immediately (0 ms).
      const initial = browserTargetViewport({ width: 756, height: 825 }, false)!;
      expect(initial).toEqual({ width: 768, height: 838 });
      announcer.observe(surface, initial, true, "settled", "self");
      vi.advanceTimersByTime(0);
      expect(sent).toEqual([{ width: 768, height: 838 }]);

      // Transient 1-2 px jitter around the 768px floor is suppressed while bouncing,
      // while a genuine settled 1-2 px OS resize still commits exact integer dimensions after 600 ms.
      announcer.observe(
        surface,
        browserTargetViewport({ width: 755, height: 825 }, false),
        true,
        "settled",
        "self",
      );
      vi.advanceTimersByTime(200);
      // Bouncing back to the last sent size cancels the pending micro-jitter commit cleanly.
      announcer.observe(surface, initial, true, "settled", "self");
      vi.advanceTimersByTime(700);
      expect(sent).toEqual([{ width: 768, height: 838 }]);

      // A genuine settled 2 px change waits 600 ms and then commits exact size.
      announcer.observe(
        surface,
        browserTargetViewport({ width: 758, height: 825 }, false),
        true,
        "settled",
        "self",
      );
      vi.advanceTimersByTime(599);
      expect(sent).toEqual([{ width: 768, height: 838 }]);
      vi.advanceTimersByTime(1);
      expect(sent).toEqual([
        { width: 768, height: 838 },
        { width: 768, height: 836 },
      ]);

      // Divider drag emits zero intermediate updates, then commits exact final size immediately on settle.
      for (const width of [780, 800, 820, 848]) {
        announcer.observe(
          surface,
          browserTargetViewport({ width, height: 825 }, false),
          true,
          "dragging",
          "self",
        );
        vi.advanceTimersByTime(250);
      }
      expect(sent).toEqual([
        { width: 768, height: 838 },
        { width: 768, height: 836 },
      ]);
      announcer.observe(
        surface,
        browserTargetViewport({ width: 848, height: 825 }, false),
        true,
        "settled",
        "self",
      );
      vi.advanceTimersByTime(0);
      expect(sent).toEqual([
        { width: 768, height: 838 },
        { width: 768, height: 836 },
        { width: 848, height: 825 },
      ]);

      // Continuous OS window resize (always "settled") coalesces behind the trailing quiet window.
      announcer.observe(surface, { width: 900, height: 825 }, true, "settled", "self");
      vi.advanceTimersByTime(100);
      announcer.observe(surface, { width: 960, height: 825 }, true, "settled", "self");
      vi.advanceTimersByTime(100);
      announcer.observe(surface, { width: 1024, height: 825 }, true, "settled", "self");
      vi.advanceTimersByTime(179);
      expect(sent).toHaveLength(3);
      vi.advanceTimersByTime(1);
      expect(sent).toEqual([
        { width: 768, height: 838 },
        { width: 768, height: 836 },
        { width: 848, height: 825 },
        { width: 1024, height: 825 },
      ]);
      announcer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves exact post-drag commit across a pointer press deferral", () => {
    vi.useFakeTimers();
    try {
      let pointerHeld = true;
      const pendingTransitions: boolean[] = [];
      const sent: Array<{ width: number; height: number }> = [];
      const announcer = createBrowserViewportAnnouncer(
        (_surfaceId, size) => {
          sent.push(size);
          return true;
        },
        () => pointerHeld,
        (pending) => pendingTransitions.push(pending),
      );

      pointerHeld = false;
      announcer.observe(surface, { width: 1000, height: 800 }, true, "settled", "self");
      expect(pendingTransitions.at(-1)).toBe(true);
      vi.advanceTimersByTime(0);
      expect(sent).toEqual([{ width: 1000, height: 800 }]);
      expect(pendingTransitions.at(-1)).toBe(false);

      // Drag settles 2 px away while a pointer press holds delivery: pending stays true so Fit does not flash.
      pointerHeld = true;
      announcer.observe(surface, { width: 1002, height: 800 }, true, "dragging", "self");
      expect(pendingTransitions.at(-1)).toBe(true);
      announcer.observe(surface, { width: 1002, height: 800 }, true, "settled", "self");
      vi.advanceTimersByTime(0);
      expect(sent).toEqual([{ width: 1000, height: 800 }]);
      expect(pendingTransitions.at(-1)).toBe(true);

      // Releasing the pointer and re-observing commits the exact settled size immediately (0 ms) and clears pending.
      pointerHeld = false;
      announcer.observe(surface, { width: 1002, height: 800 }, true, "settled", "self");
      vi.advanceTimersByTime(0);
      expect(sent).toEqual([
        { width: 1000, height: 800 },
        { width: 1002, height: 800 },
      ]);
      expect(pendingTransitions.at(-1)).toBe(false);

      // A failed send must also clear pending so Fit is never suppressed indefinitely.
      let allowSend = false;
      const failPending: boolean[] = [];
      const failing = createBrowserViewportAnnouncer(
        () => allowSend,
        () => false,
        (pending) => failPending.push(pending),
      );
      allowSend = true;
      failing.observe(surface, { width: 1000, height: 800 }, true, "settled", "self");
      vi.advanceTimersByTime(0);
      expect(failPending.at(-1)).toBe(false);
      allowSend = false;
      failing.observe(surface, { width: 1002, height: 800 }, true, "settled", "self");
      expect(failPending.at(-1)).toBe(true);
      vi.advanceTimersByTime(600);
      expect(failPending.at(-1)).toBe(false);
      failing.dispose();
      announcer.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
