// @vitest-environment happy-dom

import { act, useImperativeHandle, useRef, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * A tab opening out of its card: the card grows over the pane, its page is pushed under it only
 * once it fills the pane, and it lets go when the page says it is there.
 *
 * What can go wrong:
 * - the page is pushed while the card is still growing, so building it holds the card's frames;
 * - the page is never pushed, or is pushed twice, or a second card opens while one grows;
 * - the card stays over a page that is there, or over one that never says so;
 * - where a page takes more room than the grid (the shell turns the zoom off), under Reduce
 *   Motion, or before the pane can be measured, the tab does not open at all;
 * - Android's Back during the grow leaves the grid while the page is pushed anyway.
 */

const harness = vi.hoisted(() => ({
  /** Each animation's end, called as a test lets it finish. */
  ends: [] as (() => void)[],
  /** Android's Back listeners, newest last. */
  back: [] as (() => boolean)[],
  measured: true,
  reduceMotion: false,
}));

vi.mock("react-native", () => ({
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      harness.back.push(listener);
      return { remove: () => harness.back.splice(harness.back.indexOf(listener), 1) };
    },
  },
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  // A view that answers where it stands in the window at once, as the new architecture does.
  View: (props: {
    readonly children?: ReactNode;
    readonly ref?: Ref<{ measureInWindow: (done: (...frame: number[]) => void) => void }>;
  }) => {
    useImperativeHandle(props.ref, () => ({
      measureInWindow: (done) => {
        if (harness.measured) done(0, 0, 390, 844);
      },
    }));
    return <div>{props.children}</div>;
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { readonly children?: ReactNode }) => <div data-zoom="">{children}</div>,
  },
  Easing: { bezier: () => undefined },
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => harness.reduceMotion,
  // One value for the life of what holds it, as the real one is.
  useSharedValue: <T,>(value: T) => useRef({ value }).current,
  withDelay: <T,>(_delay: number, value: T) => value,
  withTiming: <T,>(value: T, _config: object, end?: () => void) => {
    if (end !== undefined) harness.ends.push(end);
    return value;
  },
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: <Args extends unknown[]>(run: (...args: Args) => void, ...args: Args) =>
    run(...args),
}));
vi.mock("../screens/tab-picture.js", () => ({ TabPicture: () => <i data-picture="" /> }));
vi.mock("../theme.js", () => ({ color: {}, radius: { lg: 16 } }));
vi.mock("../ui/motion.js", () => ({ duration: { enter: 220 } }));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => ({ top: 47 }) }));

const { TabZoomLayer, cardFrame, useTabZoom } = await import("./tab-zoom.js");
type TabZoom = NonNullable<ReturnType<typeof useTabZoom>>;

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  harness.ends = [];
  harness.back = [];
  harness.measured = true;
  harness.reduceMotion = false;
  vi.useRealTimers();
  document.body.replaceChildren();
});

const card = {
  height: 214,
  picture: { height: 900, uri: "still", width: 1440 },
  width: 171,
  x: 16,
  y: 200,
};

async function mount(
  enabled = true,
): Promise<{ readonly container: HTMLElement; readonly zoom: TabZoom }> {
  let zoom: TabZoom | null = null;
  function Grid(): ReactNode {
    zoom = useTabZoom();
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <TabZoomLayer enabled={enabled}>
        <Grid />
      </TabZoomLayer>,
    ),
  );
  if (zoom === null) throw new Error("No zoom");
  return { container, zoom };
}
/** Lets every animation under way finish, as the frames after it would. */
async function finish(): Promise<void> {
  await act(async () => {
    for (const end of harness.ends.splice(0)) end();
  });
}
const growing = (container: HTMLElement) => container.querySelector("[data-picture]") !== null;

describe("a tab opening out of its card", () => {
  it("grows the card alone, pushes its page once it fills the pane, and lets go when the page is there", async () => {
    const { container, zoom } = await mount();
    const push = vi.fn();
    await act(async () => zoom.open(card, push));
    expect(growing(container)).toBe(true);
    // Still growing: nothing is built under it yet.
    expect(push).not.toHaveBeenCalled();
    await finish();
    expect(push.mock.calls).toEqual([["card"]]);
    // The page is being built: the card holds its picture over it.
    expect(growing(container)).toBe(true);
    await act(async () => zoom.arrived());
    await finish();
    expect(growing(container)).toBe(false);
    expect(push).toHaveBeenCalledOnce();
  });

  it("lets go of a page that never says it is there", async () => {
    vi.useFakeTimers();
    const { container, zoom } = await mount();
    await act(async () => zoom.open(card, () => undefined));
    await finish();
    expect(growing(container)).toBe(true);
    await act(async () => vi.advanceTimersByTime(1_500));
    await finish();
    expect(growing(container)).toBe(false);
  });

  it("pushes the page at once where the shell turns it off, under Reduce Motion, or with no pane to grow into", async () => {
    for (const setup of [
      { enabled: false },
      { enabled: true, reduceMotion: true },
      { enabled: true, measured: false },
    ]) {
      harness.reduceMotion = setup.reduceMotion === true;
      harness.measured = setup.measured !== false;
      const { container, zoom } = await mount(setup.enabled);
      const push = vi.fn();
      await act(async () => zoom.open(card, push));
      expect(push.mock.calls).toEqual([[]]);
      expect(growing(container)).toBe(false);
    }
  });

  it("opens no second card while one grows, and keeps Android's Back while it does", async () => {
    const { zoom } = await mount();
    const first = vi.fn();
    const second = vi.fn();
    await act(async () => zoom.open(card, first));
    await act(async () => zoom.open({ ...card, x: 203 }, second));
    expect(harness.back.at(-1)?.()).toBe(true);
    await finish();
    expect(first.mock.calls).toEqual([["card"]]);
    expect(second).not.toHaveBeenCalled();
    await act(async () => zoom.arrived());
    await finish();
    // Gone, the card gives Back back, and the next card opens.
    expect(harness.back).toEqual([]);
    await act(async () => zoom.open(card, second));
    await finish();
    expect(second.mock.calls).toEqual([["card"]]);
  });
});

describe("where the growing card stands", () => {
  const page = { height: 797, top: 47, width: 390 };
  /** The rectangle on screen, in the pane: what the scale makes of what is laid out. */
  const onScreen = (t: number) => {
    const frame = cardFrame(t, card, page);
    return {
      height: frame.height * frame.scale,
      width: page.width * frame.scale,
      x: frame.translateX,
      y: page.top + frame.translateY,
    };
  };
  const near = (rect: ReturnType<typeof onScreen>) =>
    Object.fromEntries(Object.entries(rect).map(([key, value]) => [key, Math.round(value)]));

  // A portrait page scaled down to the card's width is far taller than the card: it covered the
  // caption and the cards under it as it began to grow.
  it("starts as the card's own rectangle and ends as the page's, never taller than its way between", () => {
    expect(near(onScreen(0))).toEqual({ height: 214, width: 171, x: 16, y: 200 });
    expect(near(onScreen(1))).toEqual({ height: 797, width: 390, x: 0, y: 47 });
    const middle = onScreen(0.5);
    expect(middle.height).toBeCloseTo((214 + 797) / 2);
    expect(middle.width).toBeCloseTo((171 + 390) / 2);
  });

  it("goes from the card's corner on screen to none", () => {
    const start = cardFrame(0, card, page);
    expect(start.radius * start.scale).toBeCloseTo(16);
    expect(cardFrame(1, card, page).radius).toBe(0);
  });
});
