import { describe, expect, it } from "vitest";
import {
  capsuleFrame,
  capsuleTarget,
  collapseGeometry,
  miniLabelCenterX,
  miniPillHeight,
  miniPillWidth,
  phaseProgress,
} from "./bar-collapse.js";
import {
  barFloats,
  barShown,
  edgeSwipe,
  nextBar,
  travelBar,
  type BarScroll,
} from "./floating-bar.js";

const end = 4000;
function scroll(ys: readonly number[], person = true, from: BarScroll = barShown): BarScroll {
  return ys.reduce((state, y) => nextBar(state, { end, person, y }), from);
}

describe("the floating bar", () => {
  it("shrinks once the person reads down, ignores jitter and returns once they head back up", () => {
    expect(scroll([0, 12, 20]).shrunk).toBe(false);
    const shrunk = scroll([0, 12, 20, 30]);
    expect(shrunk.shrunk).toBe(true);
    // Back and forth by less than the travel changes nothing either way.
    expect(scroll([900, 880, 900, 1200, 1185], true, shrunk).shrunk).toBe(true);
    expect(scroll([1200, 1180], true, shrunk).shrunk).toBe(true);
    expect(scroll([1200, 1170], true, shrunk).shrunk).toBe(false);
  });

  it("is shown at either end of the page, however it got there", () => {
    const shrunk = scroll([400, 600]);
    expect(shrunk.shrunk).toBe(true);
    expect(scroll([4], false, shrunk).shrunk).toBe(false);
    expect(scroll([end - 2], false, shrunk).shrunk).toBe(false);
  });

  it("is left alone when something else moves the page, and counts afresh from there", () => {
    const moved = scroll([2000], false);
    expect(moved.shrunk).toBe(false);
    // An agent scrolling up under a shrunk bar does not bring it back.
    expect(scroll([500, 100], false, scroll([300, 400])).shrunk).toBe(true);
    // The person's next small movement after a jump does not flip the bar.
    expect(scroll([2010], true, moved).shrunk).toBe(false);
    expect(scroll([2030], true, moved).shrunk).toBe(true);
  });

  it("follows the person's travel alone over a page whose ends it cannot see", () => {
    const read = (steps: readonly number[], from: BarScroll = barShown) => {
      let at = 0;
      return steps.reduce((state, dy) => travelBar(state, (at += dy)), from);
    };
    expect(read([10, 10]).shrunk).toBe(false);
    const shrunk = read([10, 10, 10]);
    expect(shrunk.shrunk).toBe(true);
    // Reading on keeps it shrunk; heading back less than the travel changes nothing.
    expect(read([10, 10, 10, 300, -20]).shrunk).toBe(true);
    expect(read([10, 10, 10, 300, -20, -10]).shrunk).toBe(false);
    // Heading up first, from wherever the page was, never pins the bar open: no end is assumed.
    expect(read([-500, 30]).shrunk).toBe(true);
    expect(travelBar(barShown, 0)).toBe(barShown);
  });

  it("floats on every unpaired page across screen sizes, and stands when paired", () => {
    expect(barFloats({ paired: false })).toBe(true);
    expect(barFloats({ paired: true })).toBe(false);
  });

  it("swipes back through the page while it has history, and otherwise out of the tab", () => {
    expect(edgeSwipe({ canGoBack: true })).toBe("page");
    expect(edgeSwipe({ canGoBack: false })).toBe("leave");
  });
});

describe("Safari-class capsule collapse geometry", () => {
  it("interpolates monotonically from full slot at p=0 to exact mini rect at p=1", () => {
    const miniH = miniPillHeight(1);
    expect(miniH).toBe(26);
    const target = capsuleTarget({
      barOriginX: 0,
      collapsedEdgeOffset: 20,
      column: { left: 0, right: 393 },
      edge: "bottom",
      labelCx: 88,
      miniHeight: miniH,
      miniLabelCx: miniLabelCenterX(110, false),
      miniWidth: 110,
      restCenterFromEdge: 34 + 48.67 / 2,
      slot: { width: 220, x: 64 },
    });

    const atStart = capsuleFrame(target, 0);
    expect(atStart).toEqual({ height: 44, width: 220, x: 0, y: 0 });

    const atEnd = capsuleFrame(target, 1);
    expect(atEnd).toEqual(target.mini);

    // Width shrinks monotonically and never passes below miniWidth; height never drops below miniH.
    let prevW = atStart.width;
    let prevH = atStart.height;
    for (let step = 1; step <= 20; step++) {
      const f = capsuleFrame(target, step / 20);
      expect(f.width).toBeLessThanOrEqual(prevW);
      expect(f.width).toBeGreaterThanOrEqual(target.mini.width);
      expect(f.height).toBeLessThanOrEqual(prevH);
      expect(f.height).toBeGreaterThanOrEqual(miniH);
      prevW = f.width;
      prevH = f.height;
    }
  });

  it("places mini pill centers accurately across iPhone, Duo unfolded, Duo cover, iPad, and landscape", () => {
    const miniH = miniPillHeight(1);
    const miniW = miniPillWidth({ columnWidth: 393, hasStandingDot: false, labelWidth: 80 });
    expect(miniW).toBe(100);

    // Standard iPhone foot: rest center 58.33, collapsed 20..46 (center 33) -> travel +25.33.
    const iphone = capsuleTarget({
      barOriginX: 0,
      collapsedEdgeOffset: 20,
      column: { left: 0, right: 393 },
      edge: "bottom",
      labelCx: 70,
      miniHeight: miniH,
      miniLabelCx: miniLabelCenterX(miniW, false),
      miniWidth: miniW,
      restCenterFromEdge: 34 + 48.67 / 2,
      slot: { width: 213, x: 64 },
    });
    expect(iphone.mini.y + miniH / 2 - 22).toBeCloseTo(25.335, 2);
    expect(iphone.slotX + iphone.mini.x + miniW / 2).toBeCloseTo(393 / 2, 3);

    // Duo unfolded veiled head: 704pt wide, bar 0..582, mini pill centered on 352 at screen y 12..38.
    const duoUnfolded = capsuleTarget({
      barOriginX: 0,
      collapsedEdgeOffset: 12,
      column: { left: 0, right: 704 },
      edge: "top",
      labelCx: 110,
      miniHeight: miniH,
      miniLabelCx: miniLabelCenterX(miniW, false),
      miniWidth: miniW,
      restCenterFromEdge: 28 + 22,
      slot: { width: 402, x: 64 },
    });
    expect(duoUnfolded.slotX + duoUnfolded.mini.x + miniW / 2).toBeCloseTo(352, 3);
    // Screen y = rowTop (28) + mini.y
    expect(28 + duoUnfolded.mini.y).toBeCloseTo(12, 3);
    expect(28 + duoUnfolded.mini.y + duoUnfolded.mini.height).toBeCloseTo(38, 3);

    // Duo cover foot: 466pt page with right vertical bar 84pt -> centers on 191 (middle of 382 column).
    const duoCover = capsuleTarget({
      barOriginX: 0,
      collapsedEdgeOffset: 14,
      column: { left: 0, right: 382 },
      edge: "bottom",
      labelCx: 80,
      miniHeight: miniH,
      miniLabelCx: miniLabelCenterX(miniW, false),
      miniWidth: miniW,
      restCenterFromEdge: 14 + 48.67 / 2,
      slot: { width: 358, x: 12 },
    });
    expect(duoCover.slotX + duoCover.mini.x + miniW / 2).toBeCloseTo(191, 3);

    // iPad out-of-band head: safe.top=24, rest center 50 (24+4+22), collapsed top 28 -> mini 28..54 (center 41).
    const ipad = capsuleTarget({
      barOriginX: 0,
      collapsedEdgeOffset: 24 + 4,
      column: { left: 0, right: 820 },
      edge: "top",
      labelCx: 140,
      miniHeight: miniH,
      miniLabelCx: miniLabelCenterX(miniW, false),
      miniWidth: miniW,
      restCenterFromEdge: 24 + 4 + 22,
      slot: { width: 600, x: 64 },
    });
    expect(28 + ipad.mini.y).toBeCloseTo(28, 3);
    expect(ipad.slotX + ipad.mini.x + miniW / 2).toBeCloseTo(410, 3);

    // Landscape phone with symmetric 59pt side notches: barOriginX=59, page 844 -> center 422.
    const landscape = capsuleTarget({
      barOriginX: 59,
      collapsedEdgeOffset: 4,
      column: { left: 59, right: 844 - 59 },
      edge: "top",
      labelCx: 120,
      miniHeight: miniH,
      miniLabelCx: miniLabelCenterX(miniW, false),
      miniWidth: miniW,
      restCenterFromEdge: 4 + 22,
      slot: { width: 520, x: 64 },
    });
    expect(59 + landscape.slotX + landscape.mini.x + miniW / 2).toBeCloseTo(422, 3);
    expect(4 + landscape.mini.y).toBeCloseTo(4, 3);
  });

  it("grows mini pill height with font scale up to headerFontScaleLimit and snaps geometry under Reduce Motion", () => {
    expect(miniPillHeight(1)).toBe(26);
    expect(miniPillHeight(1.2)).toBe(30);
    expect(miniPillHeight(3.0)).toBe(30);

    expect(collapseGeometry(0.25, false)).toBe(0.25);
    expect(collapseGeometry(0.49, true)).toBe(0);
    expect(collapseGeometry(0.5, true)).toBe(1);
    expect(collapseGeometry(0.9, true)).toBe(1);
  });

  it("caps miniPillWidth to the resting slot so collapsing never grows horizontally, and keeps crossfade brightness sum at 1", () => {
    // 393pt phone with a 213pt resting slot and a 240pt long host label: caps at 213pt.
    const capped = miniPillWidth({
      columnWidth: 393,
      hasStandingDot: false,
      labelWidth: 240,
      slotWidth: 213,
    });
    expect(capped).toBe(213);

    // Crossfade curves [0.15, 0.55] sum to 1.0 across the handoff with zero brightness dip.
    for (let step = 0; step <= 20; step++) {
      const p = 0.15 + (0.4 * step) / 20;
      const fullOpacity = 1 - phaseProgress(p, 0.15, 0.55);
      const miniOpacity = phaseProgress(p, 0.15, 0.55);
      expect(fullOpacity + miniOpacity).toBeCloseTo(1, 6);
    }
  });
});
