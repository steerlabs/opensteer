// @vitest-environment happy-dom

import { act, useImperativeHandle, useRef, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * A tab opening out of its card: the destination is pushed immediately underneath the growing
 * card overlay so activation, media subscription, and first frame overlap with the 300 ms grow
 * transition; the overlay releases once both the grow animation has finished and the page has
 * arrived (or the fallback timer fires).
 *
 * What can go wrong:
 * - pushing waits for the 300 ms grow animation instead of overlapping with it;
 * - the overlay releases before the grow finishes or before the destination arrives;
 * - the page is pushed twice, or a second card opens while one grows;
 * - the card stays over a page that never arrives, or stays after cancelling on back navigation;
 * - where the shell turns the zoom off, under Reduce Motion, or before the pane can be measured,
 *   the tab does not open at all;
 * - Android's Back during the grow leaves the grid behind while the overlay stays stuck.
 */

const harness = vi.hoisted(() => ({
  /** Each animation's end, called as a test lets it finish. */
  ends: [] as (() => void)[],
  /** Android's Back listeners, newest last. */
  back: [] as (() => boolean)[],
  decoded: true,
  measured: true,
  reduceMotion: false,
}));

vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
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
vi.mock("../screens/tab-picture.js", async () => {
  const { useLayoutEffect } = await import("react");
  return {
    TabPicture: ({ onDisplay }: { onDisplay: () => void }) => {
      useLayoutEffect(() => {
        if (harness.decoded) onDisplay();
      }, [onDisplay]);
      return <i data-picture="" />;
    },
  };
});
vi.mock("../theme.js", () => ({ color: {}, radius: { lg: 16 } }));
vi.mock("../ui/motion.js", () => ({ duration: { enter: 220 } }));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => ({ top: 47 }) }));

const { TabZoomLayer, cardFrame, cardPictureScale, useTabZoom } = await import("./tab-zoom.js");
type TabZoom = NonNullable<ReturnType<typeof useTabZoom>>;

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  harness.ends = [];
  harness.back = [];
  harness.decoded = true;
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
  it("pushes immediately underneath the expanding card and releases once both grow and arrival finish", async () => {
    const { container, zoom } = await mount();
    const push = vi.fn();
    await act(async () => zoom.open(card, push));
    // Destination mounts immediately without waiting 300 ms for the grow animation.
    expect(push.mock.calls).toEqual([["card"]]);
    expect(growing(container)).toBe(true);
    // Grow finishes before destination arrives: overlay holds until arrival.
    await finish();
    expect(growing(container)).toBe(true);
    expect(push).toHaveBeenCalledOnce();
    await act(async () => zoom.arrived());
    await finish();
    expect(growing(container)).toBe(false);
    expect(push).toHaveBeenCalledOnce();
  });

  it("holds the expanding overlay until the grow finishes even when the destination arrives early", async () => {
    const { container, zoom } = await mount();
    const push = vi.fn();
    await act(async () => zoom.open(card, push));
    expect(push.mock.calls).toEqual([["card"]]);
    expect(growing(container)).toBe(true);
    // Destination arrives while the 300 ms grow is still running.
    await act(async () => zoom.arrived());
    expect(growing(container)).toBe(true);
    // Grow completes -> fade starts -> fade completes -> overlay released.
    await finish();
    expect(growing(container)).toBe(true);
    await finish();
    expect(growing(container)).toBe(false);
  });

  it("cancels an in-flight zoom cleanly on back navigation without affecting a newer zoom", async () => {
    const { container, zoom } = await mount();
    const first = vi.fn();
    const second = vi.fn();
    await act(async () => zoom.open(card, first));
    const firstId = zoom.activeId?.() ?? null;
    expect(firstId).not.toBeNull();
    expect(growing(container)).toBe(true);

    // Mismatched ID does nothing.
    await act(async () => zoom.cancel?.((firstId ?? 0) + 99));
    expect(growing(container)).toBe(true);

    // Matching ID releases the overlay immediately and unlocks the next open.
    await act(async () => zoom.cancel?.(firstId!));
    expect(growing(container)).toBe(false);
    expect(zoom.activeId?.() ?? null).toBeNull();
    expect(harness.back).toEqual([]);

    await act(async () => zoom.open(card, second));
    expect(second.mock.calls).toEqual([["card"]]);
    expect(growing(container)).toBe(true);
  });

  it("returns to the current measured card and never animates into a different or missing preview", async () => {
    const { container, zoom } = await mount();
    const origin = { ...card, page: true, tabId: "one" };
    const grid = { current: () => ({ ...card, page: true, tabId: "two" }) };
    const pop = vi.fn(() => {
      // The overlay must already be committed before the native screen disappears.
      expect(growing(container)).toBe(true);
    });
    await act(async () => zoom.open(origin, vi.fn(), grid));
    const id = zoom.activeId("one");
    if (id === null) throw new Error("No active card");
    expect(zoom.waitsForPicture(id)).toBe(true);
    expect(zoom.activeId?.("two")).toBeNull();
    await act(async () => zoom.stage("one", { height: 575, width: 306, x: 0, y: 24 }));
    await act(async () => zoom.arrived(id));
    await finish();
    await finish();
    expect(zoom.back("one", pop)).toBe(false);
    expect(pop).not.toHaveBeenCalled();
    await act(async () => {
      expect(zoom.back("two", pop)).toBe(true);
      expect(pop).not.toHaveBeenCalled();
    });
    expect(pop).toHaveBeenCalledOnce();
    expect(growing(container)).toBe(true);
    await act(async () => zoom.cancel(id));
    expect(growing(container)).toBe(true);
    await finish();
    // A slow pop must never expose the page behind its own shrinking card.
    expect(growing(container)).toBe(true);
    await act(async () => zoom.revealed({ current: null }));
    await finish();
    expect(growing(container)).toBe(true);
    await act(async () => zoom.revealed(grid));
    await finish();
    expect(growing(container)).toBe(false);
    expect(zoom.back("two", pop)).toBe(false);
  });

  it("uses native navigation both ways for a card without a picture", async () => {
    const { container, zoom } = await mount();
    const push = vi.fn();
    const grid = { current: () => ({ ...card, tabId: "one" }) };
    await act(async () => zoom.open({ ...card, picture: null, tabId: "one" }, push, grid));
    expect(push.mock.calls).toEqual([[]]);
    expect(growing(container)).toBe(false);
    expect(zoom.activeId?.()).toBeNull();
    expect(zoom.back("one", vi.fn())).toBe(false);
  });

  it("starts from the same physical card on a pane with a left rail", () => {
    const page = { width: 382, height: 575, left: 84, top: 24 };
    const rect = { ...card, x: 100 };
    expect(cardFrame(0, rect, page)).toMatchObject({ translateX: 16, translateY: 176 });
    expect(cardFrame(1, rect, page)).toMatchObject({
      translateX: 0,
      translateY: 0,
      scaleX: 1,
      scaleY: 1,
    });
  });

  it("opens normally if the card image cannot be decoded, without waiting for the grow", async () => {
    vi.useFakeTimers();
    harness.decoded = false;
    const { container, zoom } = await mount();
    const push = vi.fn();
    await act(async () => zoom.open(card, push));
    expect(push).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(120));
    expect(push.mock.calls).toEqual([[]]);
    expect(growing(container)).toBe(false);
    expect(harness.back).toEqual([]);
  });

  it.each([true, false])(
    "hands off once if the pane splits mid-open (image decoded = %s)",
    async (decoded) => {
      vi.useFakeTimers();
      harness.decoded = decoded;
      const { container, zoom } = await mount();
      const push = vi.fn();
      await act(async () => zoom.open(card, push));
      const root = roots.at(-1)!;
      await act(async () => root.render(<TabZoomLayer enabled={false}>{null}</TabZoomLayer>));
      await act(async () => vi.advanceTimersByTime(1000));
      expect(push.mock.calls).toEqual(decoded ? [["card"]] : [[]]);
      expect(growing(container)).toBe(false);
      expect(zoom.activeId()).toBeNull();
    },
  );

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
    expect(first.mock.calls).toEqual([["card"]]);
    expect(second).not.toHaveBeenCalled();
    expect(harness.back.at(-1)?.()).toBe(true);
    await finish();
    await act(async () => zoom.arrived());
    await finish();
    // Gone, the card gives Back back, and the next card opens.
    expect(harness.back).toEqual([]);
    await act(async () => zoom.open(card, second));
    expect(second.mock.calls).toEqual([["card"]]);
    await finish();
  });

  it("keeps TabZoom context identity stable across enabled and reduceMotion flips after zoom completion", async () => {
    const seenZooms: TabZoom[] = [];
    function Observer(): ReactNode {
      const zoom = useTabZoom();
      if (zoom !== null) seenZooms.push(zoom);
      return null;
    }
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    await act(async () =>
      root.render(
        <TabZoomLayer enabled>
          <Observer />
        </TabZoomLayer>,
      ),
    );
    const initialZoom = seenZooms.at(-1)!;

    // Complete an initial zoom.
    await act(async () => initialZoom.open(card, () => undefined));
    const firstId = initialZoom.activeId?.() ?? undefined;
    expect(firstId).toBeDefined();
    await finish();
    await act(async () => initialZoom.arrived(firstId));
    await finish();
    expect(growing(container)).toBe(false);

    // Flip `enabled` and `reduceMotion`: context object identity MUST stay identical so mounted
    // screens never re-run arrival effects or emit `cancel(undefined)`.
    harness.reduceMotion = true;
    await act(async () =>
      root.render(
        <TabZoomLayer enabled={false}>
          <Observer />
        </TabZoomLayer>,
      ),
    );
    expect(seenZooms.at(-1)).toBe(initialZoom);

    harness.reduceMotion = false;
    await act(async () =>
      root.render(
        <TabZoomLayer enabled>
          <Observer />
        </TabZoomLayer>,
      ),
    );
    expect(seenZooms.at(-1)).toBe(initialZoom);

    // Subsequent open still works cleanly and reads the updated refs.
    const push = vi.fn();
    await act(async () => initialZoom.open(card, push));
    expect(push.mock.calls).toEqual([["card"]]);
    expect(growing(container)).toBe(true);
  });

  it("ignores stale arrived(firstId) callbacks from a cancelled zoom after a second card opens", async () => {
    const { container, zoom } = await mount();
    const first = vi.fn();
    const second = vi.fn();

    await act(async () => zoom.open(card, first));
    const firstId = zoom.activeId?.() ?? undefined;
    expect(firstId).toBeDefined();
    expect(growing(container)).toBe(true);

    // Rapid cancel of card 1 + immediate tap of card 2 before card 1's rAF fires.
    await act(async () => zoom.cancel(firstId));
    expect(growing(container)).toBe(false);

    await act(async () => zoom.open({ ...card, x: 203 }, second));
    const secondId = zoom.activeId?.() ?? undefined;
    expect(secondId).toBeDefined();
    expect(secondId).not.toBe(firstId);
    expect(growing(container)).toBe(true);

    // Card 1's late rAF arrives with firstId, then card 2 finishes growing:
    // card 2 MUST stay up until its own `arrived(secondId)` fires.
    await act(async () => zoom.arrived(firstId));
    await finish();
    expect(growing(container)).toBe(true);
    expect(harness.ends).toEqual([]);

    // Card 2 arrives with its own ID -> fade starts and overlay releases cleanly.
    await act(async () => zoom.arrived(secondId));
    await finish();
    expect(growing(container)).toBe(false);
  });
});

describe("where the growing card stands", () => {
  const page = { height: 797, top: 47, width: 390 };
  /** The rectangle on screen, in the pane: what the scale makes of what is laid out. */
  const onScreen = (t: number) => {
    const frame = cardFrame(t, card, page);
    return {
      height: page.height * frame.scaleY,
      width: page.width * frame.scaleX,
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
    expect(start.radius * start.scaleX).toBeCloseTo(16);
    expect(cardFrame(1, card, page).radius).toBe(0);
  });

  it.each([1120 / 780, 4 / 5, 382 / 575, 411 / 784, 288 / 640])(
    "keeps a preview of aspect %f covering the growing phone page without stretching",
    (shape) => {
      const crop = Math.max(1, (card.height * shape) / card.width);
      for (const t of [0, 0.2, 0.5, 0.75, 1]) {
        const frame = cardFrame(t, card, page);
        const { scaleX, scaleY } = cardPictureScale(
          frame,
          crop + (1 - crop) * t,
          (page.height * shape) / page.width,
        );
        expect(scaleX * frame.scaleX).toBeCloseTo(scaleY * frame.scaleY);
        expect(scaleX).toBeGreaterThanOrEqual(1);
        expect((page.width / shape) * scaleY).toBeGreaterThanOrEqual(page.height - 0.01);
      }
    },
  );
});
