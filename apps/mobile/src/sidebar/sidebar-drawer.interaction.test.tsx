// @vitest-environment happy-dom
import { act, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SidebarDrawerMethods, SidebarDrawerState } from "./sidebar-drawer.js";

/*
 * The drawer's own rest, as the shell hears it. What can go wrong:
 * - a new width (a rotation, a fold) cuts a moving drawer short and its end is never reported,
 *   so a closed drawer still counts as shown and its clear panel keeps the screen's touches;
 * - the new width lands the drawer somewhere other than where it was heading;
 * - something other than the width cuts a moving drawer short;
 * - the list does not move with the finger, so the drawer looks set off rather than pulled;
 * - a pull past open runs away with the list, or stops it dead;
 * - a slow pull let go short of half way opens it anyway, or a throw is ignored.
 */

type Finished = (finished: boolean) => void;
interface Pan {
  readonly onActivate: (event: { translationX: number }) => void;
  readonly onUpdate: (event: { translationX: number }) => void;
  readonly onDeactivate: (event: { velocityX: number }) => void;
}

const harness = vi.hoisted(() => ({
  // The animations still running, by the value each drives, with what they report at their end.
  running: new Map<object, { readonly to: number; readonly done?: Finished }>(),
  // The drawer's pan, as Gesture Handler was given it.
  pan: null as Pan | null,
  // Each view's style as last drawn, by test ID; animated parts read their values when asked.
  styles: new Map<string, unknown>(),
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Soft: "soft" },
  impactAsync: async () => undefined,
}));
vi.mock("react-native", () => ({
  Pressable: (props: { pointerEvents?: string; testID?: string }) => (
    <div data-pointer-events={props.pointerEvents} data-testid={props.testID} />
  ),
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles },
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: (props: { children?: ReactNode }) => props.children,
  usePanGesture: (pan: Pan) => {
    harness.pan = pan;
    return {};
  },
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
  scheduleOnUI: (fn: () => void) => fn(),
}));
vi.mock("react-native-reanimated", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  // A shared value: a write of an animation starts it, a plain write cancels whatever ran.
  function shared(initial: number) {
    let current = initial;
    const value = {
      get value(): number {
        return current;
      },
      set value(next: number | { readonly to: number; readonly done?: Finished }) {
        const cut = harness.running.get(value);
        harness.running.delete(value);
        cut?.done?.(false);
        if (typeof next === "number") current = next;
        else harness.running.set(value, next);
      },
    };
    return value;
  }
  const animation = (to: number, _config: unknown, done?: Finished) => ({ done, to });
  return {
    default: {
      View: (props: {
        children?: ReactNode;
        pointerEvents?: string;
        style?: unknown;
        testID?: string;
      }) => {
        if (props.testID !== undefined) harness.styles.set(props.testID, props.style);
        return (
          <div data-pointer-events={props.pointerEvents} data-testid={props.testID}>
            {props.children}
          </div>
        );
      },
    },
    cancelAnimation: (value: object) => {
      const cut = harness.running.get(value);
      harness.running.delete(value);
      cut?.done?.(false);
    },
    Easing: { bezier: () => (t: number) => t },
    Extrapolation: { CLAMP: "clamp" },
    interpolate: (value: number, input: number[], output: number[]) => {
      const [from, to] = input as [number, number];
      const [low, high] = output as [number, number];
      return low + (high - low) * Math.min(1, Math.max(0, (value - from) / (to - from)));
    },
    ReduceMotion: { System: "system" },
    // Read on the UI thread each frame: here, whenever a test asks.
    useAnimatedStyle: (worklet: () => object) => ({ animated: worklet }),
    useDerivedValue: (worklet: () => number) => ({
      get value() {
        return worklet();
      },
    }),
    useSharedValue: (initial: number) => React.useState(() => shared(initial))[0],
    withSpring: animation,
    withTiming: animation,
  };
});
vi.mock("./backdrop.js", () => ({
  SidebarBackdrop: () => null,
  useSidebarStageStyle: () => ({}),
}));

const { SidebarDrawer } = await import("./sidebar-drawer.js");

let root: Root | null = null;
let container: HTMLElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  harness.running.clear();
  harness.styles.clear();
  harness.pan = null;
});

/** Where the list stands across, in points from where it rests open. */
function listAt(): number {
  const parts = [harness.styles.get("sidebar-drawer-panel")].flat(Infinity);
  for (const part of parts) {
    const animated = (part as { animated?: () => { transform?: { translateX?: number }[] } })
      ?.animated;
    const shift = animated?.().transform?.find((step) => "translateX" in step)?.translateX;
    if (shift !== undefined) return shift;
  }
  throw new Error("The list draws no slide");
}

/** A finger on the drawer: it takes hold, moves `points` across, and lets go at `speed`. */
function pull(points: number, speed?: number) {
  const pan = harness.pan!;
  act(() => pan.onActivate({ translationX: 16 }));
  act(() => pan.onUpdate({ translationX: 16 + points }));
  if (speed !== undefined) act(() => pan.onDeactivate({ velocityX: speed }));
}

function mount() {
  const heard: [SidebarDrawerState, boolean][] = [];
  const ref = createRef<SidebarDrawerMethods>();
  const draw = (
    width: number,
    onStateChanged = (state: SidebarDrawerState, show: boolean) => {
      heard.push([state, show]);
    },
  ) =>
    act(() =>
      root!.render(
        <SidebarDrawer
          onStateChanged={onStateChanged}
          recede
          ref={ref}
          renderPanel={() => null}
          side="left"
          swipeOpen
          width={width}
        >
          {() => null}
        </SidebarDrawer>,
      ),
    );
  root = createRoot(container);
  draw(390);
  const panel = () =>
    container
      .querySelector('[data-testid="sidebar-drawer-panel"]')
      ?.getAttribute("data-pointer-events");
  // Runs every animation to its end, as the UI thread would.
  const finish = () =>
    act(() => {
      for (const [value, run] of harness.running) {
        harness.running.delete(value);
        (value as { value: number }).value = run.to;
        run.done?.(true);
      }
    });
  return { draw, finish, heard, panel, ref };
}

describe("the sidebar drawer at a new width", () => {
  it("reports a close it cuts short as closed, so its clear panel lets go of the screen", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    drawer.finish();
    expect(drawer.heard.at(-1)).toEqual(["idle", true]);
    act(() => drawer.ref.current!.close());
    expect(drawer.heard.at(-1)).toEqual(["settling", false]);
    expect(drawer.panel()).toBe("auto");
    drawer.draw(700);
    expect(drawer.heard.at(-1)).toEqual(["idle", false]);
    expect(drawer.panel()).toBe("none");
    expect(harness.running.size).toBe(0);
    // Closed and at rest, a second close has nothing left to do.
    const told = drawer.heard.length;
    act(() => drawer.ref.current!.close());
    expect(drawer.heard).toHaveLength(told);
  });

  it("reports an open it cuts short as open, at the new reach", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    expect(drawer.heard.at(-1)).toEqual(["settling", true]);
    drawer.draw(700);
    expect(drawer.heard.at(-1)).toEqual(["idle", true]);
    expect(drawer.panel()).toBe("auto");
    expect(harness.running.size).toBe(0);
  });

  it("leaves a moving drawer alone when only its listener changes", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    const told = drawer.heard.length;
    drawer.draw(390, () => undefined);
    expect(drawer.heard).toHaveLength(told);
    expect(harness.running.size).toBe(1);
  });
});

describe("the sidebar drawer under a finger", () => {
  // On a 390-point phone the list follows the finger across 72% of it.
  const reach = 390 * 0.72;

  it("moves the list exactly as far as the finger, and gives only a little past open", () => {
    const drawer = mount();
    expect(drawer.panel()).toBe("none");
    pull(100);
    expect(drawer.heard.at(-1)).toEqual(["dragging", false]);
    expect(listAt()).toBeCloseTo(100 - reach);
    act(() => harness.pan!.onUpdate({ translationX: 16 + 200 }));
    expect(listAt()).toBeCloseTo(200 - reach);
    // Past open it gives less and less, and never runs away with the list.
    act(() => harness.pan!.onUpdate({ translationX: 16 + reach + 40 }));
    const over = listAt();
    expect(over).toBeGreaterThan(0);
    expect(over).toBeLessThan(40);
    act(() => harness.pan!.onUpdate({ translationX: 16 + reach + 400 }));
    expect(listAt()).toBeGreaterThan(over);
    expect(listAt()).toBeLessThan(48);
  });

  it("stays where it is caught while springing back from past open", () => {
    mount();
    pull(reach + 60, 0);
    const over = listAt();
    expect(over).toBeGreaterThan(0);
    // Caught on its way back: taking hold moves nothing, and the finger carries on from there.
    act(() => harness.pan!.onActivate({ translationX: 10 }));
    act(() => harness.pan!.onUpdate({ translationX: 10 }));
    expect(listAt()).toBeCloseTo(over);
    act(() => harness.pan!.onUpdate({ translationX: -20 }));
    expect(listAt()).toBeLessThan(over);
    act(() => harness.pan!.onUpdate({ translationX: 10 + 20 }));
    expect(listAt()).toBeGreaterThan(over);
  });

  it("goes back when a slow pull lets go short of half way, and on when past it", () => {
    const back = mount();
    pull(120, 0);
    expect(back.heard.at(-1)).toEqual(["settling", false]);
    act(() => root?.unmount());
    root = null;
    harness.running.clear();
    const on = mount();
    pull(160, 0);
    expect(on.heard.at(-1)).toEqual(["settling", true]);
    on.finish();
    expect(on.heard.at(-1)).toEqual(["idle", true]);
    expect(listAt()).toBe(0);
  });

  it("carries a release on by its speed, and goes the way a throw is thrown", () => {
    const carried = mount();
    // Let go at 100 points moving 400 a second: it would coast past half way.
    pull(100, 400);
    expect(carried.heard.at(-1)).toEqual(["settling", true]);
    act(() => root?.unmount());
    root = null;
    harness.running.clear();
    const gentle = mount();
    // A short pull let go moving gently stays short of half way, so it goes back.
    pull(40, 300);
    expect(gentle.heard.at(-1)).toEqual(["settling", false]);
    act(() => root?.unmount());
    root = null;
    harness.running.clear();
    const thrown = mount();
    pull(30, 1400);
    expect(thrown.heard.at(-1)).toEqual(["settling", true]);
  });
});
