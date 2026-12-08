// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { restedBrowserViewport, useBrowserViewportFollow } from "./browser-viewport.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  vi.useRealTimers();
});

type FollowProps = Parameters<typeof useBrowserViewportFollow>[0];

function Harness(props: FollowProps) {
  useBrowserViewportFollow(props);
  return null;
}

function setup() {
  vi.useFakeTimers();
  root = createRoot(document.createElement("div"));
  const follow = vi.fn(() => true);
  let props: FollowProps = {
    enabled: true,
    pageWidth: 600,
    size: restedBrowserViewport({ width: 599.8, height: 801.4 }),
    sizeOwner: "none",
    sizedByAgent: false,
    follow,
  };
  const render = (patch: Partial<FollowProps> = {}) => {
    props = { ...props, ...patch };
    act(() => root?.render(<Harness {...props} />));
  };
  const advance = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
  return { advance, follow, render };
}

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
    { sizedByAgent: true },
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
