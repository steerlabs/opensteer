// @vitest-environment happy-dom
import { act, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SidebarDrawerMethods } from "./sidebar-drawer.js";

/*
 * Whether the drawer covers the screen, as the shell hears it and as its touches go. What can go
 * wrong:
 * - a drag or a settle ends some way its end is never heard (cancelled by the system, cut short,
 *   its handler reconfigured), so a clear drawer still counts as shown and keeps the screen's
 *   touches, or a drawn one lets them through;
 * - a new width (a rotation, a fold) lands the drawer somewhere other than where it was heading;
 * - a close of a drawer already closing restarts the animation and stalls the slide;
 * - opened where the glass is not yet made, it frosts from nothing, or a close in that frame is
 *   overtaken by the open;
 * - the list does not move with the finger, so the drawer looks set off rather than pulled;
 * - a pull past open runs away with the list, or stops it dead;
 * - a slow pull let go short of half way opens it anyway, or a throw is ignored.
 */

type Finished = (finished: boolean) => void;
interface Pan {
  readonly enabled: boolean;
  readonly onActivate: (event: { translationX: number }) => void;
  readonly onUpdate: (event: { translationX: number }) => void;
  readonly onDeactivate: (event: { canceled: boolean; velocityX: number }) => void;
  readonly onFinalize: (event: { canceled: boolean }) => void;
}
interface Reaction {
  readonly prepare: () => unknown;
  readonly react: (current: unknown, previous: unknown) => void;
  last: unknown;
}

const harness = vi.hoisted(() => ({
  // The animations still running, by the value each drives, with what they report at their end.
  running: new Map<object, { readonly to: number; readonly done?: Finished }>(),
  // The drawer's pan, as Gesture Handler was given it.
  pan: null as Pan | null,
  // What the UI thread reacts to, run after every write as it would be each frame.
  reactions: new Set<Reaction>(),
  // Each view's style as last drawn, by test ID; animated parts read their values when asked.
  styles: new Map<string, unknown>(),
  // The frames asked for and not yet drawn.
  frames: [] as (() => void)[],
}));

vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Soft: "soft" },
  impactAsync: async () => undefined,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: (props: { onPress?: () => void; pointerEvents?: string; testID?: string }) => (
    <button
      data-pointer-events={props.pointerEvents}
      data-testid={props.testID}
      onClick={props.onPress}
    />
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
  scheduleOnUI: (fn: (...args: unknown[]) => void, ...args: unknown[]) => fn(...args),
}));
vi.mock("react-native-reanimated", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  const react = () => {
    for (const reaction of harness.reactions) {
      const current = reaction.prepare();
      if (current === reaction.last) continue;
      const previous = reaction.last;
      reaction.last = current;
      reaction.react(current, previous);
    }
  };
  // A shared value: a write of an animation starts it, a plain write cancels whatever ran.
  function shared<T>(initial: T) {
    let current = initial;
    const value = {
      // A frame of whatever animation drives it: it moves on, and the animation runs on.
      advance(to: T) {
        current = to;
        react();
      },
      get value(): T {
        return current;
      },
      set value(next: T | { readonly to: number; readonly done?: Finished }) {
        const cut = harness.running.get(value);
        harness.running.delete(value);
        cut?.done?.(false);
        if (typeof next === "object" && next !== null && "to" in next)
          harness.running.set(value, next);
        else current = next as T;
        react();
      },
    };
    return value;
  }
  const animation = (to: number, _config: unknown, done?: Finished) => ({ done, to });
  return {
    default: {
      View: (props: {
        accessibilityElementsHidden?: boolean;
        children?: ReactNode;
        collapsable?: boolean;
        importantForAccessibility?: string;
        pointerEvents?: string;
        style?: unknown;
        testID?: string;
      }) => {
        if (props.testID !== undefined) harness.styles.set(props.testID, props.style);
        return (
          <div
            data-accessibility-hidden={
              props.accessibilityElementsHidden === undefined
                ? undefined
                : String(props.accessibilityElementsHidden)
            }
            data-collapsable={
              props.collapsable === undefined ? undefined : String(props.collapsable)
            }
            data-important-for-accessibility={props.importantForAccessibility}
            data-pointer-events={props.pointerEvents}
            data-testid={props.testID}
          >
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
    ReduceMotion: { System: "system" },
    useAnimatedReaction: (
      prepare: () => unknown,
      reactTo: (current: unknown, previous: unknown) => void,
    ) => {
      const reaction = React.useRef<Reaction | null>(null);
      reaction.current ??= { last: null, prepare, react: reactTo };
      Object.assign(reaction.current, { prepare, react: reactTo });
      React.useEffect(() => {
        const current = reaction.current!;
        harness.reactions.add(current);
        react();
        return () => {
          harness.reactions.delete(current);
        };
      }, []);
    },
    // Read on the UI thread each frame: here, whenever a test asks.
    useAnimatedStyle: (worklet: () => object) => ({ animated: worklet }),
    useDerivedValue: (worklet: () => number) => ({
      get value() {
        return worklet();
      },
    }),
    useSharedValue: <T,>(initial: T) => React.useState(() => shared(initial))[0],
    withTiming: animation,
  };
});
vi.mock("./backdrop.js", () => ({
  SidebarBackdrop: (props: { ready: boolean }) => (
    <div data-ready={String(props.ready)} data-testid="sidebar-backdrop" />
  ),
  useSidebarStageStyle: () => ({}),
}));

const { SidebarDrawer } = await import("./sidebar-drawer.js");
const { drawerTravel } = await import("./sidebar-motion.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLElement;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  vi.stubGlobal("requestAnimationFrame", (draw: () => void) => harness.frames.push(draw));
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => {
    harness.frames[frame - 1] = () => undefined;
  });
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
  harness.running.clear();
  harness.reactions.clear();
  harness.styles.clear();
  harness.frames.length = 0;
  harness.pan = null;
});

/** Evaluates every static and animated style part on a view by testID. */
function resolvedStyle(testID: string): Record<string, unknown> {
  const parts = [harness.styles.get(testID)].flat(Infinity);
  const out: Record<string, unknown> = {};
  for (const part of parts) {
    if (part == null || typeof part !== "object") continue;
    const animated = (part as { animated?: () => Record<string, unknown> }).animated;
    Object.assign(out, animated ? animated() : (part as Record<string, unknown>));
  }
  return out;
}

/** Where the list stands across, in points from where it rests open. */
function listAt(): number {
  const transform = resolvedStyle("sidebar-drawer-panel")["transform"] as
    { translateX?: number }[] | undefined;
  const shift = transform?.find((step) => "translateX" in step)?.translateX;
  if (shift !== undefined) return shift;
  throw new Error("The list draws no slide");
}

/** A finger on the drawer: it takes hold, moves `points` across, and lets go at `speed`. */
function pull(points: number, speed?: number) {
  const pan = harness.pan!;
  act(() => pan.onActivate({ translationX: 16 }));
  act(() => pan.onUpdate({ translationX: 16 + points }));
  if (speed === undefined) return;
  act(() => pan.onDeactivate({ canceled: false, velocityX: speed }));
  act(() => pan.onFinalize({ canceled: false }));
}

function mount(options: { swipeOpen?: boolean; side?: "left" | "right" } = {}) {
  let progress: { readonly value: number };
  const heard: boolean[] = [];
  const ref = createRef<SidebarDrawerMethods>();
  const draw = (
    width: number,
    onShownChanged = (shown: boolean) => {
      heard.push(shown);
    },
  ) =>
    act(() =>
      root!.render(
        <SidebarDrawer
          onShownChanged={onShownChanged}
          ref={ref}
          renderPanel={(value) => {
            progress = value;
            return null;
          }}
          side={options.side ?? "left"}
          swipeOpen={options.swipeOpen ?? true}
          width={width}
        >
          <span data-testid="stage-child" />
        </SidebarDrawer>,
      ),
    );
  root = createRoot(container);
  draw(390);
  const touches = (testID: string) =>
    container.querySelector(`[data-testid="${testID}"]`)?.getAttribute("data-pointer-events");
  // Runs every animation to its end, as the UI thread would.
  const finish = () =>
    act(() => {
      for (const [value, run] of harness.running) {
        harness.running.delete(value);
        (value as { value: number }).value = run.to;
        run.done?.(true);
      }
    });
  // Draws the frames asked for.
  const frame = () =>
    act(() => {
      for (const draw of harness.frames.splice(0)) draw();
    });
  return {
    draw,
    finish,
    frame,
    glass: () =>
      container.querySelector('[data-testid="sidebar-backdrop"]')?.getAttribute("data-ready"),
    heard,
    panel: () => touches("sidebar-drawer-panel"),
    progress: () => progress.value,
    ref,
    scrim: () => touches("sidebar-drawer-scrim"),
    shown: () => heard.at(-1) ?? false,
  };
}

/** Whether the list is drawn anywhere at all: closed at rest, it stands a whole reach away. */
function drawn(width = 390): boolean {
  return listAt() > -drawerTravel(width) + 0.001;
}

describe("the sidebar drawer covering the screen", () => {
  it("lets go of the screen when a drag ends without deactivating, as a cancelled one may", () => {
    const drawer = mount();
    pull(60);
    expect(drawer.shown()).toBe(true);
    expect(drawer.scrim()).toBe("auto");
    // The system took the touch: the gesture ends with no release of its own.
    act(() => harness.pan!.onFinalize({ canceled: true }));
    drawer.finish();
    expect(drawer.shown()).toBe(false);
    expect(drawer.scrim()).toBe("none");
    expect(drawer.panel()).toBe("none");
    expect(drawn()).toBe(false);
  });

  it("lets go once per hold, though both ends of a gesture arrive", () => {
    const drawer = mount();
    pull(200);
    act(() => harness.pan!.onDeactivate({ canceled: false, velocityX: 0 }));
    expect(harness.running.size).toBe(1);
    // Its finalize finds nothing held, and leaves the settle to run on.
    act(() => harness.pan!.onFinalize({ canceled: false }));
    expect(harness.running.size).toBe(1);
    drawer.finish();
    expect(drawer.shown()).toBe(true);
    expect(listAt()).toBe(0);
  });

  it("ignores a finger's updates once it has let go", () => {
    const drawer = mount();
    pull(60, 0);
    act(() => harness.pan!.onUpdate({ translationX: 300 }));
    drawer.finish();
    expect(drawer.shown()).toBe(false);
  });

  it("is told to the shell only when it starts or stops covering the screen", () => {
    const drawer = mount();
    expect(drawer.heard).toEqual([false]);
    act(() => drawer.ref.current!.open());
    act(() => drawer.ref.current!.open());
    drawer.finish();
    expect(drawer.heard).toEqual([false, true]);
    act(() => drawer.ref.current!.close());
    expect(drawer.heard).toEqual([false, true]);
    drawer.finish();
    expect(drawer.heard).toEqual([false, true, false]);
  });

  it("takes the screen's touches exactly while it covers it, however it got there", () => {
    // Every way in and out, in one order and another: whatever happened, once it rests, the
    // drawer takes the screen's touches if and only if it is drawn over it.
    const steps: Record<string, (drawer: ReturnType<typeof mount>) => void> = {
      open: (drawer) => act(() => drawer.ref.current!.open()),
      close: (drawer) => act(() => drawer.ref.current!.close()),
      tap: () =>
        act(() =>
          container
            .querySelector<HTMLButtonElement>('[data-testid="sidebar-drawer-scrim"]')!
            .click(),
        ),
      pullOpen: () => pull(250, 0),
      pullShut: () => pull(-250, 0),
      throwOpen: () => pull(20, 1400),
      throwShut: () => pull(-20, -1400),
      cancel: () => {
        pull(120);
        act(() => harness.pan!.onFinalize({ canceled: true }));
      },
      grab: () => pull(30),
      // The UI thread part way through whatever is running when the next thing comes.
      midway: () =>
        act(() => {
          for (const [value, run] of harness.running) {
            const moving = value as { advance: (to: number) => void; value: number };
            moving.advance((moving.value + run.to) / 2);
          }
        }),
      finish: (drawer) => drawer.finish(),
      wider: (drawer) => drawer.draw(700),
      narrower: (drawer) => drawer.draw(390),
    };
    const names = Object.keys(steps);
    // A fixed walk through them, so a failure reads the same each run.
    let seed = 7;
    const next = () => {
      seed = (seed * 48271) % 2147483647;
      return names[seed % names.length]!;
    };
    for (let run = 0; run < 40; run += 1) {
      const drawer = mount();
      const walk = Array.from({ length: 8 }, next);
      for (const name of walk) steps[name]!(drawer);
      // Whatever finger is still down lets go, and everything comes to rest.
      act(() => harness.pan!.onFinalize({ canceled: false }));
      drawer.finish();
      const width = walk.lastIndexOf("wider") > walk.lastIndexOf("narrower") ? 700 : 390;
      const covering = drawn(width);
      expect({ walk, shown: drawer.shown() }).toEqual({ walk, shown: covering });
      expect(drawer.scrim()).toBe(covering ? "auto" : "none");
      expect(drawer.panel()).toBe(covering ? "auto" : "none");
      act(() => root?.unmount());
      root = null;
      harness.running.clear();
      harness.reactions.clear();
    }
  });
});

describe("the sidebar drawer asked to open and close", () => {
  it("closes from a tap on its empty ground", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    drawer.finish();
    act(() =>
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-drawer-scrim"]')!.click(),
    );
    drawer.finish();
    expect(drawer.shown()).toBe(false);
    expect(drawer.scrim()).toBe("none");
  });

  it.each([true, false])(
    "releases touches and reopens during the last invisible frames (swipeOpen=%s)",
    (swipeOpen) => {
      const drawer = mount({ swipeOpen });
      act(() => drawer.ref.current!.open());
      drawer.frame();
      drawer.finish();
      act(() => drawer.ref.current!.close());
      const moving = [...harness.running.keys()][0] as { advance: (to: number) => void };
      act(() => moving.advance(30));
      expect(drawer.scrim()).toBe("auto");
      act(() => moving.advance(1));
      expect(drawer.scrim()).toBe("none");
      expect(drawer.panel()).toBe("none");
      expect(drawer.shown()).toBe(false);
      // Reopening during the transparent tail takes the screen back at once.
      act(() => drawer.ref.current!.open());
      expect(drawer.scrim()).toBe("auto");
      drawer.frame();
      drawer.finish();
      expect(drawer.progress()).toBe(1);
    },
  );

  it("leaves a close already on its way alone, so the slide does not stall", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    drawer.finish();
    act(() => drawer.ref.current!.close());
    const settling = [...harness.running.values()][0];
    act(() => drawer.ref.current!.close());
    expect([...harness.running.values()][0]).toBe(settling);
    // Closed and at rest, a close has nothing to do.
    drawer.finish();
    act(() => drawer.ref.current!.close());
    expect(harness.running.size).toBe(0);
  });

  it("turns back from a close when opened again on the way", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    drawer.finish();
    act(() => drawer.ref.current!.close());
    act(() => drawer.ref.current!.open());
    drawer.finish();
    expect(drawer.shown()).toBe(true);
    expect(listAt()).toBe(0);
  });

  it("leaves a drawer a finger holds to the finger when asked to open", () => {
    const drawer = mount();
    pull(250);
    act(() => drawer.ref.current!.open());
    expect(harness.running.size).toBe(0);
    expect(listAt()).toBeCloseTo(250 - drawerTravel(390));
  });

  it("takes the drawer from a finger when closed, so letting go past half way opens nothing", () => {
    // The shell closes it as what lies under it changes mid-drag, the sidebar docking beside it:
    // a release that opened it then would leave an empty drawer over the screen.
    const drawer = mount();
    pull(300);
    act(() => drawer.ref.current!.close());
    expect(harness.running.size).toBe(1);
    // The finger moves on and lets go well past half way, quickly toward open.
    act(() => harness.pan!.onUpdate({ translationX: 16 + 350 }));
    act(() => harness.pan!.onDeactivate({ canceled: false, velocityX: 2000 }));
    act(() => harness.pan!.onFinalize({ canceled: false }));
    drawer.finish();
    expect(drawer.shown()).toBe(false);
    expect(listAt()).toBeCloseTo(-drawerTravel(390));
  });

  it("where no glass is held, covers the screen first and unfolds the frame after it is made", () => {
    const drawer = mount({ swipeOpen: false });
    expect(drawer.glass()).toBe("false");
    act(() => drawer.ref.current!.open());
    expect(drawer.shown()).toBe(true);
    expect(drawer.glass()).toBe("true");
    expect(harness.running.size).toBe(0);
    drawer.frame();
    expect(harness.running.size).toBe(1);
    drawer.finish();
    expect(listAt()).toBe(0);
  });

  it("where no glass is held, a close before the glass is made leaves nothing to unfold", () => {
    const drawer = mount({ swipeOpen: false });
    act(() => drawer.ref.current!.open());
    act(() => drawer.ref.current!.close());
    drawer.frame();
    drawer.finish();
    expect(drawer.shown()).toBe(false);
    expect(drawer.scrim()).toBe("none");
    expect(drawn()).toBe(false);
  });

  it("where a swipe could open it, unfolds at once", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    expect(harness.running.size).toBe(1);
  });

  it("can be swiped closed from a screen that does not swipe it open", () => {
    const drawer = mount({ swipeOpen: false });
    expect(harness.pan!.enabled).toBe(false);
    act(() => drawer.ref.current!.open());
    expect(harness.pan!.enabled).toBe(true);
  });
});

describe("the sidebar drawer at a new width", () => {
  it("lands a close it cuts short closed, so it lets go of the screen", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    drawer.finish();
    act(() => drawer.ref.current!.close());
    expect(drawer.scrim()).toBe("auto");
    drawer.draw(700);
    expect(harness.running.size).toBe(0);
    expect(drawer.shown()).toBe(false);
    expect(drawer.scrim()).toBe("none");
  });

  it("lands an open it cuts short open, at the new reach", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    drawer.draw(700);
    expect(harness.running.size).toBe(0);
    expect(drawer.shown()).toBe(true);
    expect(listAt()).toBe(0);
  });

  it("leaves a moving drawer alone when only its listener changes", () => {
    const drawer = mount();
    act(() => drawer.ref.current!.open());
    drawer.draw(390, () => undefined);
    expect(harness.running.size).toBe(1);
  });

  it("leaves a drawer a finger holds where the finger has it", () => {
    const drawer = mount();
    pull(100);
    drawer.draw(700);
    expect(harness.running.size).toBe(0);
    // Still 100 points across, now of the wider reach.
    expect(listAt()).toBeCloseTo(100 - drawerTravel(700));
  });
});

describe("the sidebar drawer under a finger", () => {
  // On a 390-point phone the list follows the finger across 72% of it.
  const reach = drawerTravel(390);

  it("moves the list exactly as far as the finger, and gives only a little past open", () => {
    const drawer = mount();
    expect(drawer.panel()).toBe("none");
    pull(100);
    expect(drawer.shown()).toBe(true);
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

  it("stays where it is caught while settling back from past open", () => {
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

  it.each(["left", "right"] as const)(
    "stretches only the panel and reverses cleanly from the %s",
    (side) => {
      const sign = side === "left" ? 1 : -1;
      const drawer = mount({ side });
      pull(sign * (reach + 1));
      expect(drawer.progress()).toBe(1);
      expect(sign * listAt()).toBeGreaterThan(0);
      act(() => harness.pan!.onUpdate({ translationX: 16 + sign * (reach + 100) }));
      expect(drawer.progress()).toBe(1);
      expect(sign * listAt()).toBeLessThan(48);
      act(() => harness.pan!.onUpdate({ translationX: 16 + sign * (reach - 10) }));
      expect(sign * listAt()).toBeCloseTo(-10);
      act(() => harness.pan!.onDeactivate({ canceled: false, velocityX: -sign * 1400 }));
      drawer.finish();
      expect(drawer.progress()).toBe(0);
      expect(drawer.scrim()).toBe("none");
      expect(harness.running.size).toBe(0);
    },
  );

  it("ignores malformed samples and settles from the last valid position", () => {
    const drawer = mount();
    act(() => harness.pan!.onActivate({ translationX: NaN }));
    expect(drawer.shown()).toBe(false);
    pull(80);
    for (const translationX of [NaN, Infinity, -Infinity]) {
      act(() => harness.pan!.onUpdate({ translationX }));
      expect(listAt()).toBeCloseTo(80 - reach);
    }
    act(() => harness.pan!.onDeactivate({ canceled: false, velocityX: Infinity }));
    drawer.finish();
    expect(drawer.progress()).toBe(0);
    expect(drawer.shown()).toBe(false);
    pull(reach + 1, NaN);
    drawer.finish();
    expect(listAt()).toBe(0);
    act(() => drawer.ref.current!.close());
    drawer.finish();
    expect(drawer.scrim()).toBe("none");
  });

  it("goes back when a slow pull lets go short of half way, and on when past it", () => {
    const back = mount();
    pull(120, 0);
    back.finish();
    expect(back.shown()).toBe(false);
    act(() => root?.unmount());
    root = null;
    harness.running.clear();
    const on = mount();
    pull(160, 0);
    on.finish();
    expect(on.shown()).toBe(true);
    expect(listAt()).toBe(0);
  });

  it("carries a release on by its speed, and goes the way a throw is thrown", () => {
    const carried = mount();
    // Let go at 100 points moving 400 a second: it would coast past half way.
    pull(100, 400);
    carried.finish();
    expect(carried.shown()).toBe(true);
    act(() => root?.unmount());
    root = null;
    harness.running.clear();
    const gentle = mount();
    // A short pull let go moving gently stays short of half way, so it goes back.
    pull(40, 300);
    gentle.finish();
    expect(gentle.shown()).toBe(false);
    act(() => root?.unmount());
    root = null;
    harness.running.clear();
    const thrown = mount();
    pull(30, 1400);
    thrown.finish();
    expect(thrown.shown()).toBe(true);
  });

  it("keeps the screen stationary in one non-collapsing host across drags, overpull and closes", () => {
    const drawer = mount();
    const initialStage = container.querySelector<HTMLElement>(
      '[data-testid="sidebar-drawer-stage"]',
    )!;
    const initialChild = container.querySelector<HTMLElement>('[data-testid="stage-child"]')!;
    const expectStationary = (hidden: boolean) => {
      const stage = container.querySelector<HTMLElement>('[data-testid="sidebar-drawer-stage"]')!;
      const child = container.querySelector<HTMLElement>('[data-testid="stage-child"]')!;
      const style = resolvedStyle("sidebar-drawer-stage");
      expect(stage).toBe(initialStage);
      expect(child).toBe(initialChild);
      expect(style["transform"]).toBeUndefined();
      expect(style["borderRadius"]).toBeUndefined();
      expect(stage.dataset["collapsable"]).toBe("false");
      expect(stage.dataset["accessibilityHidden"]).toBe(String(hidden));
      expect(stage.dataset["importantForAccessibility"]).toBe(
        hidden ? "no-hide-descendants" : "auto",
      );
      expect(child.parentElement).toBe(stage);
    };

    expectStationary(false);
    pull(120);
    expectStationary(true);
    act(() => harness.pan!.onUpdate({ translationX: 16 + reach + 80 }));
    expectStationary(true);
    act(() => harness.pan!.onDeactivate({ canceled: false, velocityX: 0 }));
    drawer.finish();
    expectStationary(true);
    act(() => drawer.ref.current!.close());
    const closing = [...harness.running.keys()][0] as { advance: (to: number) => void };
    act(() => closing.advance(reach / 2));
    expectStationary(true);
    drawer.finish();
    expectStationary(false);
  });
});
