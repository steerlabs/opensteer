// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The tab dock, pressed and read the way a person does. What can go wrong:
 * - it stays over a task, a tab or anything else drilled into, or over the keyboard;
 * - it stays in view and touchable under a sheet or modal over a root (Android draws the sheet
 *   inside the stack's view, so the dock would stand over it and take its taps), or the field
 *   beneath reflows as a sheet comes and goes;
 * - it shows beside a docked sidebar, whose rows already switch between the two;
 * - pressing the other place does not switch, or pressing the current one switches again
 *   instead of going back to the start of the list;
 * - the pill and glyphs wait for the other root to be built before they answer a press, or the
 *   switch starts in the frame the press is drawn in, or a mark pressed outlives a switch that
 *   did not happen or a later move of the stack's own;
 * - a screen reader hears two buttons rather than two tabs of one bar, or not which is current;
 * - something asking, or an agent at work in a tab, is drawn but not said, or said as a label
 *   on screen;
 * - the field beside it keeps room for a dock that is away;
 * - it stays beside a field being written in until an on-screen keyboard shows, which a hardware
 *   keyboard never does;
 * - a dot sits on the place in front, which already shows what the dot says.
 */

const harness = vi.hoisted(() => ({
  asking: 0,
  keyboard: false,
  selection: vi.fn(async () => undefined),
  working: 0,
}));

type Props = Record<string, unknown> & { readonly children?: ReactNode };

function host(tag: "div" | "button", props: Props) {
  const Tag = tag;
  const state = props["accessibilityState"] as { selected?: boolean } | undefined;
  const style = [props["style"]].flat(3).filter(Boolean) as Record<string, unknown>[];
  return (
    <Tag
      aria-hidden={props["accessibilityElementsHidden"] === true ? true : undefined}
      aria-label={props["accessibilityLabel"] as string | undefined}
      aria-selected={state?.selected}
      data-pointer-events={props["pointerEvents"] as string | undefined}
      data-style={JSON.stringify(Object.assign({}, ...style))}
      data-testid={props["testID"] as string | undefined}
      onClick={props["onPress"] as (() => void) | undefined}
      role={props["accessibilityRole"] as string | undefined}
    >
      {props.children}
    </Tag>
  );
}

vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
  Platform: {
    OS: "ios",
    select: (options: { ios?: unknown; default?: unknown }) => options.ios ?? options.default,
  },
  Pressable: (props: Props) =>
    host("button", {
      ...props,
      style:
        typeof props["style"] === "function" ? props["style"]({ pressed: false }) : props["style"],
    }),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 / 3 },
  View: (props: Props) => host("div", props),
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: Props) => host("div", props) },
  Easing: { cubic: (value: number) => value, out: (easing: unknown) => easing },
  useAnimatedStyle: (run: () => object) => run(),
  useSharedValue: (value: unknown) => ({ value }),
  withSpring: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));
vi.mock("expo-haptics", () => ({ selectionAsync: harness.selection }));
vi.mock("../ui/motion.js", () => ({ duration: { enter: 220, exit: 150 } }));
vi.mock("../ui/glass.js", () => ({ GlassSurface: (props: Props) => host("div", props) }));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string; tint: string }) => (
    <i data-symbol={props.name} data-tint={props.tint} />
  ),
}));
vi.mock("../navigation-header.js", () => ({ useMenuAttention: () => harness.asking }));
vi.mock("../ui/mobile-client-context.js", () => ({ useSelectedHostClient: () => ({}) }));
vi.mock("../tabs/use-tabs-at-work.js", () => ({
  useTabsGlance: () => ({ open: 3, working: harness.working }),
}));
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => harness.keyboard }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 34, left: 0, right: 0, top: 59 }),
}));
vi.mock("./bottom-bar.js", () => ({
  bottomBarRim: 0,
  useBottomBar: () => ({
    bottom: 34,
    column: {},
    gap: 8,
    height: 48,
    left: 8,
    margin: 0,
    right: 8,
  }),
}));

const { TabDockLayer } = await import("./tab-dock.js");
const { useTabDockReserve, useTabDockScroll, useTabDockYield } = await import("./tab-dock-room.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
/** Frames asked for and not yet drawn; `frame()` draws the next. */
const frames: FrameRequestCallback[] = [];
Object.assign(globalThis, {
  cancelAnimationFrame: (id: number) => {
    frames[id - 1] = () => undefined;
  },
  requestAnimationFrame: (run: FrameRequestCallback) => frames.push(run),
});
function frame(): void {
  const due = frames.splice(0);
  act(() => {
    for (const run of due) run(0);
  });
  frames.length = 0;
}
afterEach(() => {
  frames.length = 0;
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  Object.assign(harness, { asking: 0, keyboard: false, working: 0 });
  harness.selection.mockClear();
});

/** A root's bottom field: the room it keeps at its end for the dock, and whether it is in use. */
function Field(props: { readonly inUse?: boolean; readonly onTop?: () => void }): ReactNode {
  const reserve = useTabDockReserve(true) as unknown as { marginEnd: number };
  useTabDockScroll("Home", props.onTop ?? null);
  useTabDockYield(props.inUse === true);
  return <output data-room={reserve.marginEnd} />;
}

function mount(props: {
  readonly covered?: boolean;
  readonly current: "Home" | "Tabs" | null;
  readonly inUse?: boolean;
  readonly placement?: "bar" | "rail" | null;
  readonly onSelect?: (destination: "Home" | "Tabs") => boolean;
  readonly onTop?: () => void;
}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <TabDockLayer
        covered={props.covered === true}
        current={props.current}
        onSelect={props.onSelect ?? (() => true)}
        placement={props.placement === undefined ? "bar" : props.placement}
      >
        <Field
          inUse={props.inUse === true}
          {...(props.onTop === undefined ? {} : { onTop: props.onTop })}
        />
      </TabDockLayer>,
    ),
  );
  let current = props.current;
  const draw = (inUse: boolean, covered: boolean) =>
    act(() =>
      root.render(
        <TabDockLayer
          covered={covered}
          current={current}
          onSelect={props.onSelect ?? (() => true)}
          placement={props.placement === undefined ? "bar" : props.placement}
        >
          <Field inUse={inUse} />
        </TabDockLayer>,
      ),
    );
  return Object.assign(container, {
    /** The same layer once the stack has moved to `to`. */
    arrive: (to: "Home" | "Tabs" | null) => {
      current = to;
      draw(props.inUse === true, props.covered === true);
    },
    /** The same layer with a sheet or modal presented over its root, or closed again. */
    cover: (covered: boolean) => draw(props.inUse === true, covered),
    /** The same layer with its field taken up or let go, as a focus or a blur does. */
    use: (inUse: boolean) => draw(inUse, props.covered === true),
  });
}

const dock = (container: HTMLElement) =>
  container.querySelector<HTMLElement>('[data-testid="tab-dock"]');
const tab = (container: HTMLElement, id: "home" | "tabs") =>
  container.querySelector<HTMLElement>(`[data-testid="tab-dock-${id}"]`)!;
const room = (container: HTMLElement) =>
  Number(container.querySelector("output")!.getAttribute("data-room"));
const shown = (container: HTMLElement) => {
  const style = JSON.parse(dock(container)!.dataset["style"] ?? "{}") as { opacity?: number };
  return (
    style.opacity === 1 &&
    dock(container)!.dataset["pointerEvents"] !== "none" &&
    dock(container)!.getAttribute("aria-hidden") === null
  );
};

describe("the tab dock", () => {
  it("is two tabs of one bar, with the current one selected and filled", () => {
    const container = mount({ current: "Home" });
    expect(container.querySelectorAll('[role="tablist"]')).toHaveLength(1);
    const home = tab(container, "home");
    const tabs = tab(container, "tabs");
    expect([home.getAttribute("role"), tabs.getAttribute("role")]).toEqual(["tab", "tab"]);
    expect(home.getAttribute("aria-label")).toBe("Home");
    expect(tabs.getAttribute("aria-label")).toBe("Tabs");
    expect(home.getAttribute("aria-selected")).toBe("true");
    expect(tabs.getAttribute("aria-selected")).toBe("false");
    expect(home.querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe("house.fill");
    expect(tabs.querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe(
      "square.on.square",
    );
    // No words on screen: the glyphs and their names for a screen reader say it.
    expect(dock(container)!.textContent).toBe("");
  });

  it("is in view on a root, with the field beside it keeping its room", () => {
    const container = mount({ current: "Tabs" });
    expect(shown(container)).toBe(true);
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
    // The dock's 92 points and the 8 before it.
    expect(room(container)).toBe(92 + 8);
  });

  it("leaves a task, a tab and anything else drilled into the whole screen", () => {
    const container = mount({ current: null });
    expect(shown(container)).toBe(false);
    expect(room(container)).toBe(0);
  });

  it("leaves while the keyboard is up, and the field takes back its room", () => {
    harness.keyboard = true;
    const container = mount({ current: "Home" });
    expect(shown(container)).toBe(false);
    expect(room(container)).toBe(0);
  });

  it("is away and out of reach under a sheet over its root, keeping the field's room, and returns as it closes", () => {
    const onSelect = vi.fn();
    const container = mount({ current: "Tabs", onSelect });
    container.cover(true);
    // Not drawn, not touchable, not reached by a screen reader.
    expect(JSON.parse(dock(container)!.dataset["style"] ?? "{}")).toMatchObject({ opacity: 0 });
    expect(dock(container)!.dataset["pointerEvents"]).toBe("none");
    expect(dock(container)!.getAttribute("aria-hidden")).toBe("true");
    expect(shown(container)).toBe(false);
    // The root stays marked beneath, and its field rests unchanged under the sheet.
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
    expect(room(container)).toBe(92 + 8);
    // A keyboard the sheet raises is the sheet's own: the field beneath keeps its room.
    harness.keyboard = true;
    container.cover(true);
    expect(room(container)).toBe(92 + 8);
    harness.keyboard = false;
    container.cover(false);
    expect(shown(container)).toBe(true);
    expect(room(container)).toBe(92 + 8);
  });

  it("is not there beside a docked sidebar, and the field keeps no room for it", () => {
    const container = mount({ current: "Home", placement: null });
    expect(dock(container)).toBeNull();
    expect(room(container)).toBe(0);
  });

  it("keeps no room in the field where it stands in the vertical bar's column", () => {
    const container = mount({ current: "Home", placement: "rail" });
    expect(shown(container)).toBe(true);
    expect(room(container)).toBe(0);
  });

  it("switches to the other root with a light tick, and takes the current one back to its start", () => {
    const onSelect = vi.fn(() => true);
    const onTop = vi.fn();
    const container = mount({ current: "Home", onSelect, onTop });
    act(() => tab(container, "home").click());
    expect(onTop).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
    expect(harness.selection).not.toHaveBeenCalled();
    act(() => tab(container, "tabs").click());
    frame();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Tabs");
    expect(harness.selection).toHaveBeenCalledOnce();
    container.arrive("Tabs");
    act(() => tab(container, "tabs").click());
    frame();
    expect(onSelect).toHaveBeenCalledOnce();
    expect(harness.selection).toHaveBeenCalledOnce();
  });

  it("answers a press in its own frame and starts the switch on the next", () => {
    const onSelect = vi.fn(() => true);
    const container = mount({ current: "Home", onSelect });
    act(() => tab(container, "tabs").click());
    // Marked at once, before the stack has been asked to build anything.
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
    expect(tab(container, "home").getAttribute("aria-selected")).toBe("false");
    expect(tab(container, "tabs").querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe(
      "square.fill.on.square.fill",
    );
    expect(onSelect).not.toHaveBeenCalled();
    frame();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Tabs");
    // Still marked while the stack catches up, and after it does.
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
    container.arrive("Tabs");
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
  });

  it("goes only where the last press before the switch says, and not at all once pressed back", () => {
    const onSelect = vi.fn(() => true);
    const container = mount({ current: "Home", onSelect });
    act(() => tab(container, "tabs").click());
    act(() => tab(container, "home").click());
    expect(tab(container, "home").getAttribute("aria-selected")).toBe("true");
    frame();
    expect(onSelect).not.toHaveBeenCalled();
    // A second press on the place already marked waits for the switch under way.
    act(() => tab(container, "tabs").click());
    act(() => tab(container, "tabs").click());
    frame();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Tabs");
  });

  it("gives the mark back when the switch could not be made, and to the stack's own later moves", () => {
    const container = mount({ current: "Home", onSelect: () => false });
    act(() => tab(container, "tabs").click());
    frame();
    expect(tab(container, "home").getAttribute("aria-selected")).toBe("true");

    const moved = mount({ current: "Home" });
    act(() => tab(moved, "tabs").click());
    frame();
    moved.arrive("Tabs");
    // The sidebar's Tasks row takes it back to Home: the stack says so, not the earlier press.
    moved.arrive(null);
    moved.arrive("Home");
    expect(tab(moved, "home").getAttribute("aria-selected")).toBe("true");
  });

  it("steps aside the moment its root's field is in use, with no keyboard event, and comes back as it is let go", () => {
    const container = mount({ current: "Home" });
    expect(shown(container)).toBe(true);
    container.use(true);
    expect(shown(container)).toBe(false);
    expect(room(container)).toBe(0);
    container.use(false);
    expect(shown(container)).toBe(true);
    expect(room(container)).toBe(92 + 8);
  });

  it("marks only the place not in front: what asks on Home from Tabs, an agent at work in Tabs from Home", () => {
    harness.asking = 2;
    harness.working = 1;
    const container = mount({ current: "Tabs" });
    expect(tab(container, "home").getAttribute("aria-label")).toBe(
      "Home, 2 waiting for your answer",
    );
    expect(tab(container, "tabs").getAttribute("aria-label")).toBe("Tabs, an agent is working");
    expect(container.querySelector('[data-testid="tab-dock-home-mark"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="tab-dock-tabs-mark"]')).toBeNull();
    const onHome = mount({ current: "Home" });
    // Still said to a screen reader, never drawn on the place in front.
    expect(tab(onHome, "home").getAttribute("aria-label")).toBe("Home, 2 waiting for your answer");
    expect(onHome.querySelector('[data-testid="tab-dock-home-mark"]')).toBeNull();
    expect(onHome.querySelector('[data-testid="tab-dock-tabs-mark"]')).not.toBeNull();
    harness.asking = 0;
    harness.working = 0;
    const quiet = mount({ current: "Tabs" });
    expect(quiet.querySelector('[data-testid="tab-dock-home-mark"]')).toBeNull();
    expect(quiet.querySelector('[data-testid="tab-dock-tabs-mark"]')).toBeNull();
  });
});
