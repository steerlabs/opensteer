import { describe, expect, it, vi } from "vitest";
vi.mock("react-native", () => ({ Platform: { OS: "ios", Version: "26" } }));

import type { ReservedRegion } from "react-native-reserved-regions";
import {
  androidReadingMaxWidth,
  chatContentMaxWidth,
  deriveCenteredColumnMargin,
  deriveCenteredContentHorizontalPadding,
  deriveLayout,
  derivePagePair,
  deriveShell,
  noInsets,
  occlusionClearance,
  sidebarBottom,
  sidebarTop,
  tapFloor,
  type PagePair,
  type PairInput,
  type ShellInput,
  type SidebarArrangement,
} from "./layout.js";

/*
 * Where window geometry decides the app's arrangement. What can go wrong:
 * - a fold is guessed at half the width, or the first division reported wins;
 * - a pane straddles a division, or a pane is drawn under one;
 * - geometry not yet measured is trusted, so an unmeasured fold is straddled;
 * - a region outside the surface (frames are not clipped) moves a pane;
 * - a short division (a camera island, not a fold) splits the content;
 * - larger text is squeezed into a second column instead of keeping one;
 * - a width hovering on a threshold flips the arrangement every frame;
 * - an interior occlusion sits over controls nobody moved out of its way;
 * - right-to-left puts the sidebar or page on the trailing side of a fold;
 * - a page in front keeps the docked sidebar, so it and its Thread make three panes;
 * - a keyboard under tabletop leaves the conversation no room to type in;
 * - a division no pane is split at is ignored, so a single pane, a hidden
 *   sidebar drawer or large text puts content across a fold, or under an occluding one;
 * - of several divisions only the one used for a split is honoured;
 * - a fit is judged on the surface's raw width, so a pane passes that the
 *   safe area (a notch, the vertical bar) then leaves too narrow;
 * - text scale is capped, so the largest sizes are squeezed into two columns.
 */

const division = (
  x: number,
  y: number,
  width: number,
  height: number,
  occludesContent = false,
): ReservedRegion => ({
  frame: { height, width, x, y },
  kind: "division",
  occludesContent,
});
const occlusion = (x: number, y: number, width: number, height: number): ReservedRegion => ({
  frame: { height, width, x, y },
  kind: "occlusion",
});

const drawer: SidebarArrangement = { mode: "drawer" };

function shell(overrides: Partial<ShellInput>) {
  return deriveShell({
    bounds: { height: 1000, width: 1000 },
    fontScale: 1,
    insets: noInsets,
    previous: drawer,
    ready: true,
    regions: [],
    rtl: false,
    page: false,
    ...overrides,
  });
}

function arrange(
  overrides: Partial<PairInput> & {
    readonly bounds: { readonly height: number; readonly width: number };
  },
) {
  return derivePagePair({
    fontScale: 1,
    insets: noInsets,
    previous: { mode: "stacked" },
    ready: true,
    regions: [],
    rtl: false,
    ...overrides,
  });
}
const pair = (overrides: Parameters<typeof arrange>[0]): PagePair => arrange(overrides).pair;

describe("the shell's sidebar", () => {
  it("stays a drawer until the surface has been measured, even with room and a fold", () => {
    expect(shell({ ready: false }).sidebar).toEqual(drawer);
    expect(shell({ ready: false, regions: [division(400, 0, 20, 1000)] }).sidebar).toEqual(drawer);
  });

  it("is a column beside the conversation when a measured surface has room for both", () => {
    // An iPad mini in portrait, with no reserved regions.
    expect(shell({ bounds: { height: 1133, width: 744 } }).sidebar).toEqual({
      gap: 0,
      mode: "column",
      width: 320,
    });
    // A phone in portrait never has room for two.
    expect(shell({ bounds: { height: 844, width: 390 } }).sidebar).toEqual(drawer);
    // A phone on its side is too short to read a list beside a conversation.
    expect(shell({ bounds: { height: 430, width: 932 } }).sidebar).toEqual(drawer);
  });

  it("ends the column exactly at a measured fold and leaves the fold's own width empty", () => {
    const fold = division(470, 0, 24, 1000);
    expect(shell({ bounds: { height: 1000, width: 980 }, regions: [fold] }).sidebar).toEqual({
      gap: 24,
      mode: "column",
      width: 470,
    });
  });

  it("never guesses a fold at half the width, and never trusts list order among folds", () => {
    // A fold far from the middle still decides where the column ends.
    expect(
      shell({ bounds: { height: 1000, width: 1000 }, regions: [division(300, 0, 10, 1000)] })
        .sidebar,
    ).toEqual({ gap: 10, mode: "column", width: 300 });
    // Of two folds, the one leaving the larger smaller pane is used, in either order.
    const near = division(150, 0, 10, 1000);
    const balanced = division(420, 0, 10, 1000);
    const forward = shell({ bounds: { height: 1000, width: 1000 }, regions: [near, balanced] });
    const backward = shell({ bounds: { height: 1000, width: 1000 }, regions: [balanced, near] });
    // The list sits between the two folds and the conversation after the second;
    // nothing crosses either, and the sliver before the first is left empty.
    expect(forward.sidebar).toEqual({ gap: 10, mode: "column", width: 260 });
    expect(forward.sidebarRect).toEqual({ height: 1000, width: 260, x: 160, y: 0 });
    expect(forward.content).toEqual({ height: 1000, width: 570, x: 430, y: 0 });
    expect(backward).toEqual(forward);
  });

  it("keeps a drawer rather than putting the list or the conversation across a fold that does not fit them", () => {
    // The leading side is too narrow for a list.
    expect(
      shell({ bounds: { height: 1000, width: 1000 }, regions: [division(200, 0, 10, 1000)] })
        .sidebar,
    ).toEqual(drawer);
    // The trailing side is too narrow for a conversation.
    expect(
      shell({ bounds: { height: 1000, width: 900 }, regions: [division(560, 0, 10, 1000)] })
        .sidebar,
    ).toEqual(drawer);
  });

  it("ignores regions outside the surface and treats a short division as an obstruction, not a fold", () => {
    const outside = division(1200, 0, 20, 1000);
    expect(shell({ bounds: { height: 1133, width: 744 }, regions: [outside] }).sidebar).toEqual({
      gap: 0,
      mode: "column",
      width: 320,
    });
    // A division only 100 points tall is not a split of the surface.
    const island = division(360, 0, 40, 100);
    const result = shell({ bounds: { height: 1133, width: 744 }, regions: [island] });
    expect(result.sidebar).toEqual({ gap: 0, mode: "column", width: 320 });
    // It sits over the content column's top edge, so that edge is cleared.
    expect(result.contentClearance.top).toBe(100);
  });

  it("keeps one column for larger text rather than squeezing two", () => {
    expect(shell({ bounds: { height: 1133, width: 744 }, fontScale: 1.6 }).sidebar).toEqual(drawer);
  });

  it("does not flip back and forth for a width hovering on its threshold", () => {
    // 320 + 360 is the least room for both; entering needs 32 more.
    expect(shell({ bounds: { height: 1000, width: 700 } }).sidebar).toEqual(drawer);
    const column: SidebarArrangement = { gap: 0, mode: "column", width: 320 };
    expect(shell({ bounds: { height: 1000, width: 712 } }).sidebar).toEqual(column);
    expect(shell({ bounds: { height: 1000, width: 700 }, previous: column }).sidebar).toEqual(
      column,
    );
    expect(shell({ bounds: { height: 1000, width: 679 }, previous: column }).sidebar).toEqual(
      drawer,
    );
  });

  it("gives a page in front the sidebar's room, however much there is", () => {
    for (const bounds of [
      { height: 1133, width: 744 },
      { height: 900, width: 1200 },
    ]) {
      const result = shell({ bounds, page: true });
      expect(result.sidebar).toEqual(drawer);
      expect(result.sidebarRect).toBeNull();
      expect(result.content).toEqual({ ...bounds, x: 0, y: 0 });
    }
  });

  it("puts the column on the leading side of a fold in right-to-left", () => {
    // Physical frames: the fold is at x 600; right-to-left leads from the right.
    const fold = division(600, 0, 20, 1000);
    expect(
      shell({ bounds: { height: 1000, width: 1000 }, regions: [fold], rtl: true }).sidebar,
    ).toEqual({ gap: 20, mode: "column", width: 380 });
  });

  it("clears an interior occlusion from the pane it covers, by its nearest edge", () => {
    // A camera island inside the content column, near its trailing edge.
    const camera = occlusion(900, 400, 40, 40);
    const result = shell({ bounds: { height: 1000, width: 1000 }, regions: [camera] });
    expect(result.sidebar).toEqual({ gap: 0, mode: "column", width: 320 });
    expect(result.contentClearance).toEqual({ bottom: 0, left: 0, right: 100, top: 0 });
    expect(result.sidebarClearance).toEqual({ bottom: 0, left: 0, right: 0, top: 0 });
  });

  it("returns the previous arrangement for an unusable measurement", () => {
    const column: SidebarArrangement = { gap: 0, mode: "column", width: 320 };
    expect(shell({ bounds: { height: 0, width: 0 }, previous: column }).sidebar).toEqual(column);
    expect(shell({ bounds: { height: Number.NaN, width: 900 } }).sidebar).toEqual(drawer);
  });
});

describe("a page beside its conversation", () => {
  it("stays stacked until measured", () => {
    expect(pair({ bounds: { height: 1000, width: 1000 }, ready: false })).toEqual({
      mode: "stacked",
    });
  });

  it("goes side by side when a measured surface has room for both, with the page leading", () => {
    expect(pair({ bounds: { height: 1000, width: 744 } })).toEqual({
      gap: 0,
      mode: "side",
      pageWidth: 384,
    });
    expect(pair({ bounds: { height: 760, width: 390 } })).toEqual({ mode: "stacked" });
  });

  it("aligns the two panes to a vertical fold, in either direction", () => {
    const fold = division(480, 0, 20, 900);
    expect(pair({ bounds: { height: 900, width: 1000 }, regions: [fold] })).toEqual({
      gap: 20,
      mode: "side",
      pageWidth: 480,
    });
    expect(pair({ bounds: { height: 900, width: 1000 }, regions: [fold], rtl: true })).toEqual({
      gap: 20,
      mode: "side",
      pageWidth: 500,
    });
  });

  it("shows tabletop only when a horizontal fold leaves both halves useful", () => {
    const fold = division(0, 420, 900, 20);
    expect(pair({ bounds: { height: 900, width: 900 }, regions: [fold] })).toEqual({
      gap: 20,
      mode: "tabletop",
      pageHeight: 420,
    });
    // Too little conversation below the fold for its composer and some of the transcript.
    const low = division(0, 700, 900, 20);
    expect(pair({ bounds: { height: 900, width: 900 }, regions: [low] })).not.toMatchObject({
      mode: "tabletop",
    });
  });

  it("keeps a single column for larger text", () => {
    expect(pair({ bounds: { height: 1000, width: 744 }, fontScale: 1.6 })).toEqual({
      mode: "stacked",
    });
  });

  it("holds side by side across a small resize at its threshold", () => {
    const side = pair({ bounds: { height: 1000, width: 712 } });
    expect(side.mode).toBe("side");
    expect(pair({ bounds: { height: 1000, width: 700 } })).toEqual({ mode: "stacked" });
    expect(pair({ bounds: { height: 1000, width: 700 }, previous: side }).mode).toBe("side");
  });
});

describe("occlusion clearance", () => {
  it("clears each occlusion by the shortest way out of the pane, and ignores one elsewhere", () => {
    const pane = { height: 600, width: 400, x: 100, y: 0 };
    expect(
      occlusionClearance(pane, [
        { height: 30, width: 60, x: 270, y: 0 },
        { height: 50, width: 50, x: 0, y: 300 },
      ]),
    ).toEqual({ bottom: 0, left: 0, right: 0, top: 30 });
    expect(occlusionClearance(pane, [{ height: 40, width: 40, x: 460, y: 280 }])).toEqual({
      bottom: 0,
      left: 0,
      right: 40,
      top: 0,
    });
  });
});

describe("the sidebar's ends", () => {
  it("stays under any status bar, and rises only into iPhone Duo's top band", () => {
    // iPhone 17 Pro and iPhone Air: out of band, clock stands over the sidebar.
    expect(sidebarTop({ inBand: false, rowTop: 62 }, 0)).toBe(62);
    expect(sidebarTop({ inBand: false, rowTop: 68 }, 0)).toBe(68);
    // iPhone Duo's inner screen: in band, level with UIKit's band row.
    expect(sidebarTop({ inBand: true, rowTop: 28 }, 0)).toBe(28);
    // Its cover, whose status bar stands aside: only the screen's corner is left.
    expect(sidebarTop({ inBand: false, rowTop: 0 }, 0)).toBe(8);
    // An Android status bar is always out of band, however tall its cutout.
    expect(sidebarTop({ inBand: false, rowTop: 82 }, 0)).toBe(82);
  });

  it("drops below a reported obstruction out of the band, and keeps the band's row in it", () => {
    expect(sidebarTop({ inBand: false, rowTop: 28 }, 60)).toBe(60);
    // In band the band already stands clear of what is reserved inside it, beside the status
    // items: dropping the row under it while keeping the band's sides strands the head's controls.
    expect(sidebarTop({ inBand: true, rowTop: 28 }, 60)).toBe(28);
  });

  it("gives back only the empty part of iOS's indicator zone, and none of Android's bar", () => {
    expect(tapFloor(34, true)).toBe(20);
    expect(tapFloor(14, true)).toBe(14);
    expect(tapFloor(48, false)).toBe(48);
    expect(sidebarBottom(34, 0, true)).toBe(20);
    expect(sidebarBottom(20, 0, true)).toBe(20);
    expect(sidebarBottom(0, 0, true)).toBe(8);
    expect(sidebarBottom(48, 0, false)).toBe(48);
    expect(sidebarBottom(0, 0, false)).toBe(8);
  });

  it("never gives back room a reported obstruction needs", () => {
    expect(sidebarBottom(40, 40, true)).toBe(40);
  });
});

describe("every reserved division, whichever arrangement is chosen", () => {
  const surface = { height: 900, width: 720 };
  const hinge = division(350, 0, 20, 900, true);

  it("keeps a single pane to one side of a fold it is not split at", () => {
    // Too narrow for two panes beside this fold: the conversation takes one side whole.
    const result = shell({ bounds: surface, regions: [hinge] });
    expect(result.sidebar).toEqual(drawer);
    expect(result.content).toEqual({ height: 900, width: 350, x: 0, y: 0 });
    expect(arrange({ bounds: surface, regions: [hinge] })).toEqual({
      alone: { height: 900, width: 350, x: 0, y: 0 },
      pair: { mode: "stacked" },
      region: { height: 900, width: 350, x: 0, y: 0 },
    });
  });

  it("honours the fold for text too large for two columns", () => {
    const fold = division(470, 0, 24, 1000);
    const result = shell({ bounds: { height: 1000, width: 1000 }, fontScale: 3, regions: [fold] });
    expect(result.sidebar).toEqual(drawer);
    expect(result.content).toEqual({ height: 1000, width: 506, x: 494, y: 0 });
  });

  it("keeps the sidebar and the conversation off a horizontal fold they are not split at", () => {
    const fold = division(0, 400, 1000, 20);
    const result = shell({ bounds: { height: 1000, width: 1000 }, regions: [fold] });
    expect(result.sidebarRect).toEqual({ height: 580, width: 320, x: 0, y: 420 });
    expect(result.content).toEqual({ height: 580, width: 680, x: 320, y: 420 });
  });

  it("keeps a right-to-left single pane off the fold too", () => {
    const fold = division(600, 0, 20, 1000);
    const result = shell({
      bounds: { height: 1000, width: 1000 },
      regions: [fold],
      fontScale: 3,
      rtl: true,
    });
    expect(result.sidebar).toEqual(drawer);
    expect(result.content).toEqual({ height: 1000, width: 600, x: 0, y: 0 });
  });

  it("keeps side-by-side panes off a horizontal fold too short for tabletop", () => {
    const low = division(0, 700, 900, 20);
    expect(arrange({ bounds: { height: 900, width: 900 }, regions: [low] })).toEqual({
      alone: { height: 700, width: 900, x: 0, y: 0 },
      pair: { gap: 0, mode: "side", pageWidth: 540 },
      region: { height: 700, width: 900, x: 0, y: 0 },
    });
  });

  it("keeps a page with nothing beside it off the hinge a pair would be split at", () => {
    const occluding = division(480, 0, 20, 900, true);
    expect(arrange({ bounds: { height: 900, width: 1000 }, regions: [occluding] })).toEqual({
      alone: { height: 900, width: 500, x: 500, y: 0 },
      pair: { gap: 20, mode: "side", pageWidth: 480 },
      region: { height: 900, width: 1000, x: 0, y: 0 },
    });
  });

  it("keeps tabletop to one side of a vertical fold it is not split at", () => {
    const vertical = division(480, 0, 20, 900);
    const horizontal = division(0, 420, 1000, 20);
    expect(
      arrange({ bounds: { height: 900, width: 1000 }, regions: [vertical, horizontal] }),
    ).toEqual({
      alone: { height: 460, width: 500, x: 500, y: 440 },
      pair: { gap: 20, mode: "tabletop", pageHeight: 420 },
      region: { height: 900, width: 500, x: 500, y: 0 },
    });
  });
});

describe("fit, judged on the room a pane can use", () => {
  it("does not dock beside a conversation that the safe area would leave too narrow", () => {
    const bounds = { height: 900, width: 712 };
    expect(shell({ bounds }).sidebar.mode).toBe("column");
    // A trailing inset of 80 leaves 312 of the 392 the conversation needs to enter.
    expect(shell({ bounds, insets: { ...noInsets, right: 80 } }).sidebar).toEqual(drawer);
    expect(
      pair({ bounds: { height: 1000, width: 712 }, insets: { ...noInsets, right: 80 } }),
    ).toEqual({ mode: "stacked" });
  });

  it("gives a conversation beside a page its share clear of the vertical bar at its edge", () => {
    // iPhone Duo's inner screen: 364 of the 910 left of the bar, and the bar's 90 on top.
    const duo = { bounds: { height: 700, width: 1000 }, insets: { ...noInsets, right: 90 } };
    expect(pair(duo)).toEqual({ gap: 0, mode: "side", pageWidth: 546 });
    expect(pair({ ...duo, insets: { ...noInsets, left: 90 }, rtl: true })).toEqual({
      gap: 0,
      mode: "side",
      pageWidth: 546,
    });
  });

  it("follows the reader's text size all the way up", () => {
    const landscape = { height: 744, width: 1133 };
    expect(shell({ bounds: landscape, fontScale: 2 }).sidebar.mode).toBe("column");
    expect(shell({ bounds: landscape, fontScale: 3 }).sidebar).toEqual(drawer);
  });
});

/*
 * The shell and the page pair are nested surfaces: the pair's provider reports
 * the same physical folds in its own coordinates, offset by where the shell put
 * the stack and not clipped. What can go wrong: the shell keeps the stack off a
 * fold the page pair was going to use, so the pair never sees it and cannot
 * arrange tabletop or side by side at it.
 */
describe("the shell and the page pair together", () => {
  /** Regions as a nested provider at `origin` reports them: its own coordinates, unclipped. */
  const seenFrom = (
    origin: { readonly x: number; readonly y: number },
    regions: ReservedRegion[],
  ) =>
    regions.map((region) => ({
      ...region,
      frame: { ...region.frame, x: region.frame.x - origin.x, y: region.frame.y - origin.y },
    }));

  function watch(bounds: { height: number; width: number }, regions: ReservedRegion[]) {
    const outer = shell({ bounds, page: true, regions });
    const inner = arrange({
      bounds: { height: outer.content.height, width: outer.content.width },
      regions: seenFrom(outer.content, regions),
    });
    return { inner, outer };
  }

  it("lets a watched page use a horizontal fold for tabletop", () => {
    const { inner, outer } = watch({ height: 900, width: 900 }, [division(0, 420, 900, 20)]);
    expect(outer.sidebar).toEqual(drawer);
    expect(outer.content).toEqual({ height: 900, width: 900, x: 0, y: 0 });
    expect(inner).toEqual({
      alone: { height: 460, width: 900, x: 0, y: 440 },
      pair: { gap: 20, mode: "tabletop", pageHeight: 420 },
      region: { height: 900, width: 900, x: 0, y: 0 },
    });
  });

  it("splits a page and its conversation at a vertical fold the sidebar would have docked at", () => {
    const { inner, outer } = watch({ height: 900, width: 1000 }, [division(480, 0, 20, 900)]);
    expect(outer.sidebar).toEqual(drawer);
    expect(outer.content).toEqual({ height: 900, width: 1000, x: 0, y: 0 });
    expect(inner).toEqual({
      alone: { height: 900, width: 500, x: 500, y: 0 },
      pair: { gap: 20, mode: "side", pageWidth: 480 },
      region: { height: 900, width: 1000, x: 0, y: 0 },
    });
  });

  it("still keeps the pair off a fold it cannot use, on the larger side", () => {
    const hinge = division(350, 0, 20, 900, true);
    const { inner } = watch({ height: 900, width: 720 }, [hinge]);
    expect(inner).toEqual({
      alone: { height: 900, width: 350, x: 0, y: 0 },
      pair: { mode: "stacked" },
      region: { height: 900, width: 350, x: 0, y: 0 },
    });
  });

  it("keeps a screen with nothing to arrange off the fold, as before", () => {
    const result = shell({
      bounds: { height: 900, width: 900 },
      regions: [division(0, 420, 900, 20)],
    });
    expect(result.content).toEqual({ height: 460, width: 900, x: 0, y: 440 });
  });
});

describe("deriveLayout and centred reading columns", () => {
  it("keeps compact iOS phones unbounded and gives unfolded iPhone Duo 20pt gutters with a 960pt reading cap", () => {
    expect(deriveLayout(393, 852, { platform: "ios" })).toEqual({
      gutter: 16,
      kind: "compact",
      readingWidth: null,
    });
    expect(deriveLayout(466, 678, { insets: { left: 0, right: 84 }, platform: "ios" })).toEqual({
      gutter: 16,
      kind: "compact",
      readingWidth: null,
    });
    // iPhone Duo unfolded portrait (669x951 and 704x1000) and landscape detail pane beside sidebar.
    expect(deriveLayout(669, 951, { platform: "ios" })).toEqual({
      gutter: 20,
      kind: "medium",
      readingWidth: chatContentMaxWidth,
    });
    expect(deriveLayout(704, 1000, { platform: "ios" })).toEqual({
      gutter: 20,
      kind: "medium",
      readingWidth: chatContentMaxWidth,
    });
    expect(deriveLayout(631, 669, { platform: "ios" })).toEqual({
      gutter: 20,
      kind: "medium",
      readingWidth: chatContentMaxWidth,
    });
    // Wide tablets and full-width Duo landscape use split gutters with the same 960pt iOS cap.
    expect(deriveLayout(860, 820, { platform: "ios" })).toEqual({
      gutter: 24,
      kind: "split",
      readingWidth: chatContentMaxWidth,
    });
    expect(deriveLayout(1366, 1024, { platform: "ios" })).toEqual({
      gutter: 24,
      kind: "split",
      readingWidth: chatContentMaxWidth,
    });
    // Phone landscape stays compact when height is under 600pt.
    expect(deriveLayout(852, 393, { platform: "ios" })).toEqual({
      gutter: 16,
      kind: "compact",
      readingWidth: null,
    });
  });

  it("classifies width by usable width after horizontal safe-area insets", () => {
    expect(deriveLayout(640, 900, { insets: { left: 0, right: 84 }, platform: "ios" })).toEqual({
      gutter: 16,
      kind: "compact",
      readingWidth: null,
    });
  });

  it("caps Android reading width at 640pt across compact, medium and split panes", () => {
    expect(deriveLayout(393, 852, { platform: "android" })).toEqual({
      gutter: 16,
      kind: "compact",
      readingWidth: androidReadingMaxWidth,
    });
    expect(deriveLayout(704, 1000, { platform: "android" })).toEqual({
      gutter: 20,
      kind: "medium",
      readingWidth: androidReadingMaxWidth,
    });
    expect(deriveLayout(1200, 800, { platform: "android" })).toEqual({
      gutter: 24,
      kind: "split",
      readingWidth: androidReadingMaxWidth,
    });
  });

  it("pads edge-to-edge on unfolded iPhone Duo and centres only once usable width exceeds maxContentWidth", () => {
    // Unfolded iPhone Duo (669pt): zero centring margin -> 20pt gutters on each side (629pt text).
    expect(
      deriveCenteredColumnMargin({ maxContentWidth: chatContentMaxWidth, viewportWidth: 669 }),
    ).toBe(0);
    expect(
      deriveCenteredContentHorizontalPadding({
        maxContentWidth: chatContentMaxWidth,
        minimumPadding: 20,
        viewportWidth: 669,
      }),
    ).toBe(20);

    // 13" iPad full-screen (1366pt): 203pt centring margin + 24pt gutter each side.
    expect(
      deriveCenteredColumnMargin({ maxContentWidth: chatContentMaxWidth, viewportWidth: 1366 }),
    ).toBe(203);
    expect(
      deriveCenteredContentHorizontalPadding({
        maxContentWidth: chatContentMaxWidth,
        minimumPadding: 24,
        viewportWidth: 1366,
      }),
    ).toBe(227);

    // Android foldable (704dp): 32dp centring margin + 20dp gutter each side.
    expect(
      deriveCenteredContentHorizontalPadding({
        maxContentWidth: androidReadingMaxWidth,
        minimumPadding: 20,
        viewportWidth: 704,
      }),
    ).toBe(52);

    // Unbounded (null) and non-finite inputs stay at minimumPadding.
    expect(
      deriveCenteredContentHorizontalPadding({
        maxContentWidth: null,
        minimumPadding: 16,
        viewportWidth: 1200,
      }),
    ).toBe(16);
    expect(
      deriveCenteredContentHorizontalPadding({
        maxContentWidth: Number.NaN,
        minimumPadding: 16,
        viewportWidth: Number.NaN,
      }),
    ).toBe(16);
  });
});
