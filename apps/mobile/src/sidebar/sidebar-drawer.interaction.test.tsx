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
 * - something other than the width cuts a moving drawer short.
 */

type Finished = (finished: boolean) => void;

const harness = vi.hoisted(() => ({
  // The animations still running, by the value each drives, with what they report at their end.
  running: new Map<object, { readonly to: number; readonly done?: Finished }>(),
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
  usePanGesture: () => ({}),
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
      View: (props: { children?: ReactNode; pointerEvents?: string; testID?: string }) => (
        <div data-pointer-events={props.pointerEvents} data-testid={props.testID}>
          {props.children}
        </div>
      ),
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
    useAnimatedStyle: (worklet: () => object) => worklet(),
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
});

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
