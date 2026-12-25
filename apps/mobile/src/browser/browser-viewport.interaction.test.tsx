// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pageViewport,
  placeTopInset,
  restedBrowserViewport,
  useBrowserViewportFollow,
  useDesktopSite,
  withOpeningViewport,
} from "./browser-viewport.js";
import { openingViewport } from "./opening-viewport.js";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: () => undefined },
  StyleSheet: { hairlineWidth: 1 / 3 },
}));
vi.mock("../ui/pane.js", () => ({}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
});

type FollowProps = Parameters<typeof useBrowserViewportFollow>[0];

function Harness({
  onClaim,
  ...props
}: FollowProps & { onClaim: (claim: ReturnType<typeof useBrowserViewportFollow>) => void }) {
  onClaim(useBrowserViewportFollow(props));
  return null;
}

function setup() {
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
  const follow = vi.fn(() => true);
  let noteClaim: ReturnType<typeof useBrowserViewportFollow>;
  let props: FollowProps = {
    enabled: true,
    pageWidth: 600,
    size: restedBrowserViewport({ width: 599.8, height: 801.4 }),
    sizeOwner: "none",
    agentInControl: false,
    follow,
  };
  const render = (patch: Partial<FollowProps> = {}) => {
    props = { ...props, ...patch };
    act(() =>
      root?.render(
        <Harness
          {...props}
          onClaim={(next) => {
            noteClaim = next;
          }}
        />,
      ),
    );
  };
  const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  return {
    advance,
    follow,
    render,
    claim: (size: Parameters<typeof noteClaim>[0]) => noteClaim(size),
  };
}

it("seeds only new page targets with the usable screen, including a Duo rail on either side", () => {
  const target = { kind: "page", url: "https://example.org/", guest: true } as const;
  // The bar floats over the page, which reaches the screen's foot beside the rail.
  const viewport = { width: 382, height: 678 };
  for (const left of [0, 84]) {
    const size = openingViewport(
      { width: 466, height: 678 },
      { bottom: 34, left, right: 84 - left, top: 0 },
      { inBand: false, left, right: 84 - left, rowTop: 0, under: 0 },
    );
    expect(withOpeningViewport(target, size)).toEqual({ ...target, viewport });
  }
  const sized = { ...target, viewport };
  expect(withOpeningViewport(sized, { width: 390, height: 800 })).toBe(sized);
  expect(withOpeningViewport(target, { width: 0, height: 0 })).toBe(target);
  expect(withOpeningViewport(target, { width: 7680, height: 4320 })).toBe(target);
});

it.each(["left", "right"] as const)(
  "keeps the full height beside a %s rail and respects real obstructions",
  (side) => {
    const frame = { x: 0, y: 0, width: 466, height: 678 };
    const window = {
      width: 466,
      height: 678,
      horizontalSizeClass: "compact",
      hasHinge: true,
      verticalBarEdge: side,
      reservedRegions: [],
      safeArea: { top: 0, bottom: 34, left: 0, right: 0, [side]: 84 },
    } as const;
    expect(placeTopInset(frame, 24, 0, window)).toBe(0);
    expect(placeTopInset(frame, 24, 14, window)).toBe(14);
    expect(
      placeTopInset(frame, 24, 0, { ...window, safeArea: { ...window.safeArea, top: 18 } }),
    ).toBe(18);
    // The keyboard shortens the pane from its foot, and is seen to lift it for a frame as it
    // comes up: its top stands where it stood.
    expect(placeTopInset({ ...frame, height: 374 }, 24, 0, window)).toBe(0);
    expect(placeTopInset({ ...frame, height: 374, y: -152 }, 24, 0, window)).toBe(0);
    expect(placeTopInset({ ...frame, width: 320 }, 24, 0, window)).toBe(24);
    expect(placeTopInset({ ...frame, y: 8 }, 24, 0, window)).toBe(24);
    expect(placeTopInset(frame, 24, 0, { ...window, verticalBarEdge: "none" })).toBe(24);
    expect(placeTopInset(frame, 24, 0, null)).toBe(24);
  },
);

it("opens the page at its size under a floating bar: below only the status bar or the top band", () => {
  const insets = { bottom: 20, left: 0, right: 0, top: 24 };
  const band = { inBand: false, left: 0, right: 0, rowTop: 24, under: 24 };
  const frame = { width: 411, height: 883 };
  expect(restedBrowserViewport(openingViewport(frame, insets, band))).toEqual({
    width: 411,
    height: 859,
  });
  const wide = { width: 669, height: 951 };
  expect(openingViewport(wide, insets, band)).toEqual({ width: 669, height: 927 });
  expect(openingViewport(wide, insets, { ...band, inBand: true, rowTop: 28, under: 82 })).toEqual({
    width: 669,
    height: 869,
  });
});

describe("following the rested browser viewport", () => {
  it("follows at 600pt and deduplicates the size when ownership is confirmed", () => {
    const { advance, follow, render } = setup();
    render();
    advance(149);
    expect(follow).not.toHaveBeenCalled();
    advance(1);
    expect(follow).toHaveBeenCalledWith({ width: 600, height: 801 });
    render({ sizeOwner: "self", size: { width: 600, height: 801 } });
    advance(150);
    expect(follow).toHaveBeenCalledTimes(1);
  });

  it("does not repeat an explicit Fit that landed while a resize was settling", () => {
    const { advance, follow, render, claim } = setup();
    render();
    advance(40);
    claim({ width: 600, height: 801 });
    advance(150);
    expect(follow).not.toHaveBeenCalled();
  });

  it("coalesces stage resizes and cancels a pending follow if another viewer takes the size", () => {
    const { advance, follow, render } = setup();
    render();
    advance(100);
    render({ size: { width: 700, height: 801 } });
    advance(100);
    expect(follow).not.toHaveBeenCalled();
    advance(50);
    expect(follow).toHaveBeenCalledExactlyOnceWith({ width: 700, height: 801 });
    render({ size: { width: 720, height: 801 }, sizeOwner: "self" });
    advance(100);
    render({ sizeOwner: "other" });
    advance(150);
    expect(follow).toHaveBeenCalledTimes(1);
  });

  it.each<Partial<FollowProps>>([
    { pageWidth: 599 },
    { sizeOwner: "other" },
    { agentInControl: true },
    { enabled: false },
    { size: null },
  ])("skips ineligible views with %j", (patch) => {
    const { advance, follow, render } = setup();
    render(patch);
    advance(150);
    expect(follow).not.toHaveBeenCalled();
  });

  it("resends the same size after losing ownership or switching the target", () => {
    const { advance, follow, render } = setup();
    render({ sizeOwner: "self" });
    advance(150);
    render({ sizeOwner: "other" });
    advance(150);
    expect(follow).toHaveBeenCalledTimes(1);
    render({ sizeOwner: "none" });
    advance(150);
    expect(follow).toHaveBeenCalledTimes(2);
    const nextTarget = vi.fn(() => true);
    render({ follow: nextTarget });
    advance(150);
    expect(nextTarget).toHaveBeenCalledExactlyOnceWith({ width: 600, height: 801 });
  });

  it("re-follows the same size when another holder leaves before self was confirmed or after re-enabling", () => {
    const { advance, follow, render } = setup();
    render({ sizeOwner: "none" });
    advance(150);
    expect(follow).toHaveBeenCalledTimes(1);
    // Another viewer won the race before self was ever confirmed.
    render({ sizeOwner: "other" });
    advance(150);
    expect(follow).toHaveBeenCalledTimes(1);
    render({ sizeOwner: "none" });
    advance(150);
    expect(follow).toHaveBeenCalledTimes(2);
    // Becoming ineligible and eligible again also resets deduplication.
    render({ enabled: false });
    render({ enabled: true });
    advance(150);
    expect(follow).toHaveBeenCalledTimes(3);
  });
});

describe("responsive streamed pages", () => {
  const cover = { width: 382, height: 575 };
  it("follows the Duo cover, unfolded screen, split pane and cover again without sending intermediate layouts", () => {
    const { advance, follow, render } = setup();
    const show = (stage: typeof cover) =>
      render({
        pageWidth: stage.width,
        size: pageViewport(stage, true, false),
        sizeOwner: "self",
        supportsMobile: true,
      });
    show(cover);
    advance(150);
    show({ width: 572, height: 792 });
    advance(70);
    show({ width: 669, height: 849 });
    advance(150);
    show({ width: 326, height: 849 });
    advance(150);
    show(cover);
    advance(150);
    expect(follow.mock.calls).toEqual([
      [{ ...cover, mobile: true }],
      [{ width: 669, height: 849 }],
      [{ width: 326, height: 849, mobile: true }],
      [{ ...cover, mobile: true }],
    ]);
  });
  it("requests actual mobile layout for the measured stage and keeps desktop an explicit choice", () => {
    expect(pageViewport(cover, true, false)).toEqual({ ...cover, mobile: true });
    expect(pageViewport(cover, true, true)).toEqual({ width: 980, height: 1475 });
    expect(pageViewport(cover, false, false)).toEqual(cover);
    expect(pageViewport({ width: 600, height: 575 }, true, false)).toEqual({
      width: 600,
      height: 575,
    });
    expect(pageViewport({ width: 0, height: 0 }, true, false)).toBeNull();
  });
  it("coalesces phone and split-view resizes and changes mode even if dimensions stay the same", () => {
    const { advance, follow, render } = setup();
    render({ pageWidth: 382, supportsMobile: true, size: pageViewport(cover, true, false) });
    advance(80);
    render({ size: { ...cover, height: 580, mobile: true } });
    advance(150);
    expect(follow).toHaveBeenCalledExactlyOnceWith({ ...cover, height: 580, mobile: true });
    render({ size: { ...cover, height: 580 } });
    advance(150);
    expect(follow).toHaveBeenLastCalledWith({ ...cover, height: 580 });
    expect(follow).toHaveBeenCalledTimes(2);
  });
  it.each([{ agentInControl: true }, { sizeOwner: "other" as const }, { enabled: false }])(
    "leaves a reserved or hidden mobile viewport alone %j",
    (patch) => {
      const { advance, follow, render } = setup();
      render({
        pageWidth: 382,
        supportsMobile: true,
        size: pageViewport(cover, true, false),
        ...patch,
      });
      advance(200);
      expect(follow).not.toHaveBeenCalled();
    },
  );
});

it("returns to the latest site mode when the same tab was opened over itself", () => {
  vi.useFakeTimers();
  const client = { getSnapshot: () => ({ tabs: new Map([["A", {}]]) }) } as unknown as Parameters<
    typeof useDesktopSite
  >[0];
  const follow = vi.fn(() => true);
  const size = { width: 390, height: 744 };
  let choose!: (next: boolean) => void;
  function Page({ front, upper }: { front: boolean; upper?: boolean }) {
    const mode = useDesktopSite(client, "A");
    const claim = useBrowserViewportFollow({
      enabled: front,
      agentInControl: false,
      pageWidth: size.width,
      size: pageViewport(size, true, mode.desktop),
      supportsMobile: true,
      follow,
      sizeOwner: "self",
    });
    if (upper)
      choose = (next) => {
        mode.choose(next);
        claim(pageViewport(size, true, next)!);
      };
    return null;
  }
  root = createRoot(document.createElement("div"));
  const draw = (overlay: boolean) =>
    act(() =>
      root!.render(
        <>
          <Page front={!overlay} />
          {overlay && <Page front upper />}
        </>,
      ),
    );
  draw(false);
  act(() => void vi.advanceTimersByTime(150));
  expect(follow).toHaveBeenLastCalledWith({ ...size, mobile: true });
  for (const desktop of [true, false]) {
    draw(true);
    act(() => choose(desktop));
    follow.mockClear();
    draw(false);
    act(() => void vi.advanceTimersByTime(150));
    expect(follow).toHaveBeenCalledExactlyOnceWith(pageViewport(size, true, desktop));
  }
});
