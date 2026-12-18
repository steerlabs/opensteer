// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeLayoutMetrics } from "../../modules/native-layout/index.js";
import type { TabsHoldProps } from "../tabs/pins.js";

/*
 * The tab dock, pressed and read the way a person does. What can go wrong:
 * - it stays over a browser page, an unrelated screen or the keyboard;
 * - it stays in view and touchable under a sheet or modal over a root (Android draws the sheet
 *   inside the stack's view, so the dock would stand over it and take its taps), or the field
 *   beneath reflows as a sheet comes and goes;
 * - it shows beside a docked sidebar, whose rows already switch between the two;
 * - pressing the other place does not switch, or pressing the current one switches again
 *   instead of going back to the start of the list;
 * - the mark says where a press asked to go rather than where Home is, so a switch that did
 *   not happen, or a later move of the stack's own, leaves the dock and the screen disagreeing;
 * - a screen reader hears two buttons rather than two tabs of one bar, or not which is current;
 * - something asking, or an agent at work in a tab, is drawn but not said, or said as a label
 *   on screen;
 * - the field beside it keeps room for a dock that is away;
 * - it stays beside a field being written in until an on-screen keyboard shows, which a hardware
 *   keyboard never does;
 * - a dot sits on the place in front, which already shows what the dot says;
 * - Tabs cannot be held for the pinned tabs from a chat, or can be over Tabs itself, or beside the
 *   screen's side bar raises them over that bar.
 */

const harness = vi.hoisted(() => ({
  asking: 0,
  insets: { bottom: 34, left: 0, right: 0, top: 59 },
  keyboard: false,
  metrics: null as NativeLayoutMetrics | null,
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
  useContentInsets: () => harness.insets,
}));
vi.mock("../ui/native-layout.js", () => ({
  useNativeLayoutMetrics: () => harness.metrics,
}));
vi.mock("./bottom-bar.js", async () => {
  const metrics = await import("./bottom-bar-metrics.js");
  return {
    ...metrics,
    useBottomBar: () => ({
      bottom: 34,
      column: {},
      gap: 8,
      height: metrics.bottomBarHeight,
      left: 8,
      margin: 0,
      right: 8,
      width: 390,
    }),
  };
});

const { tabDockLength } = await import("./tab-dock-room.js");
const { PinsContext } = await import("../tabs/pins.js");
const { TabDockLayer } = await import("./tab-dock.js");
const { useTabDockReserve, useTabDockScroll, useTabDockYield } = await import("./tab-dock-room.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  Object.assign(harness, {
    asking: 0,
    insets: { bottom: 34, left: 0, right: 0, top: 59 },
    keyboard: false,
    metrics: null,
    working: 0,
  });
  harness.selection.mockClear();
});

function setDuoCoverRail(): void {
  harness.insets = { bottom: 20, left: 0, right: 84, top: 0 };
  harness.metrics = {
    bottomBarInset: 14,
    hasHinge: true,
    height: 678,
    horizontalSizeClass: "compact",
    reservedRegions: [],
    safeArea: harness.insets,
    verticalBarEdge: "right",
    verticalBarInset: 24,
    width: 466,
  };
}

/** A place's bottom field: the room it keeps at its end for the dock, and whether it is in use. */
function Field(props: { readonly inUse?: boolean; readonly onTop?: () => void }): ReactNode {
  const reserve = useTabDockReserve(true) as unknown as { marginEnd: number };
  useTabDockScroll("NewTask", props.onTop ?? null);
  useTabDockYield(props.inUse === true);
  return <output data-room={reserve.marginEnd} />;
}

function mount(props: {
  readonly covered?: boolean;
  readonly current: "NewTask" | "Tabs" | "Thread" | "ThreadTabs" | null;
  readonly inUse?: boolean;
  readonly placement?: "bar" | "rail" | null;
  readonly onSelect?: (destination: "NewTask" | "Tabs" | "Thread" | "ThreadTabs") => void;
  readonly onTop?: () => void;
}) {
  if (props.placement === "rail") setDuoCoverRail();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <TabDockLayer
        covered={props.covered === true}
        current={props.current}
        onOpenTab={() => undefined}
        onSelect={props.onSelect ?? (() => undefined)}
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
          onOpenTab={() => undefined}
          onSelect={props.onSelect ?? (() => undefined)}
          placement={props.placement === undefined ? "bar" : props.placement}
        >
          <Field inUse={inUse} />
        </TabDockLayer>,
      ),
    );
  return Object.assign(container, {
    /** The same layer once Home has moved to the place `to`, or another screen is in front. */
    arrive: (to: "NewTask" | "Tabs" | "Thread" | "ThreadTabs" | null) => {
      current = to;
      draw(props.inUse === true, props.covered === true);
    },
    /** The same layer with a sheet or modal presented over Home, or closed again. */
    cover: (covered: boolean) => draw(props.inUse === true, covered),
    /** The same layer with its field taken up or let go, as a focus or a blur does. */
    use: (inUse: boolean) => draw(inUse, props.covered === true),
  });
}

/** What the dock's Tabs button asks to be held for, at `current`. */
function heldAt(current: "NewTask" | "Tabs" | "Thread", placement: "bar" | "rail" = "bar") {
  const held: TabsHoldProps[] = [];
  const opened: string[] = [];
  if (placement === "rail") setDuoCoverRail();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <PinsContext
        value={{
          Hold: (props) => {
            held.push(props);
            return props.children({});
          },
          holds: () => true,
          say: () => undefined,
          stands: () => () => undefined,
        }}
      >
        <TabDockLayer
          covered={false}
          current={current}
          onOpenTab={(tabId) => opened.push(tabId)}
          onSelect={() => undefined}
          placement={placement}
        >
          {null}
        </TabDockLayer>
      </PinsContext>,
    ),
  );
  return { container, opened, props: held.at(-1)! };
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
  it("lets Tabs be held for the pinned tabs anywhere but over Tabs, where they already are", () => {
    const { container, opened, props } = heldAt("Thread");
    expect(tab(container, "tabs").getAttribute("aria-label")).toBe("Tabs");
    expect(props).toMatchObject({ beside: false, enabled: true, front: null });
    props.onOpen("tab_pinned" as never);
    expect(opened).toEqual(["tab_pinned"]);
    expect(heldAt("NewTask").props.enabled).toBe(true);
    expect(heldAt("Tabs").props.enabled).toBe(false);
    expect(heldAt("Thread", "rail").props.beside).toBe(true);
  });

  it("is two tabs of one bar, with the current one selected and filled", () => {
    const container = mount({ current: "NewTask" });
    expect(container.querySelectorAll('[role="tablist"]')).toHaveLength(1);
    const home = tab(container, "home");
    const tabs = tab(container, "tabs");
    expect([home.getAttribute("role"), tabs.getAttribute("role")]).toEqual(["tab", "tab"]);
    expect(home.getAttribute("aria-label")).toBe("New task");
    expect(tabs.getAttribute("aria-label")).toBe("Tabs");
    expect(home.getAttribute("aria-selected")).toBe("true");
    expect(tabs.getAttribute("aria-selected")).toBe("false");
    expect(home.querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe(
      "bubble.left.fill",
    );
    expect(tabs.querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe(
      "square.on.square",
    );
    // No words on screen: the glyphs and their names for a screen reader say it.
    expect(dock(container)!.textContent).toBe("");
  });

  it("switches a conversation to its own grid and returns without opening a new task", () => {
    const onSelect = vi.fn();
    const onTop = vi.fn();
    const container = mount({ current: "Thread", onSelect, onTop });
    expect(shown(container)).toBe(true);
    expect(tab(container, "home").getAttribute("aria-label")).toBe("Current task");
    act(() => tab(container, "home").click());
    expect(onTop).not.toHaveBeenCalled();
    act(() => tab(container, "tabs").click());
    expect(onSelect).toHaveBeenLastCalledWith("ThreadTabs");
    container.arrive("ThreadTabs");
    expect(tab(container, "home").querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe(
      "bubble.left",
    );
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
    act(() => tab(container, "home").click());
    expect(onSelect).toHaveBeenLastCalledWith("Thread");
  });

  it("is in view on a root, with the field beside it keeping its room", () => {
    const container = mount({ current: "Tabs" });
    expect(shown(container)).toBe(true);
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
    // The dock's shared length (92 + 2 * rim) and the 8pt gap before it.
    expect(room(container)).toBe(tabDockLength + 8);
  });

  it("leaves a tab and other screens the whole screen", () => {
    const container = mount({ current: null });
    expect(shown(container)).toBe(false);
    expect(room(container)).toBe(0);
  });

  it("leaves while the keyboard is up, and the field takes back its room", () => {
    harness.keyboard = true;
    const container = mount({ current: "NewTask" });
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
    expect(room(container)).toBe(tabDockLength + 8);
    // A keyboard the sheet raises is the sheet's own: the field beneath keeps its room.
    harness.keyboard = true;
    container.cover(true);
    expect(room(container)).toBe(tabDockLength + 8);
    harness.keyboard = false;
    container.cover(false);
    expect(shown(container)).toBe(true);
    expect(room(container)).toBe(tabDockLength + 8);
  });

  it("is not there beside a docked sidebar, and the field keeps no room for it", () => {
    const container = mount({ current: "NewTask", placement: null });
    expect(dock(container)).toBeNull();
    expect(room(container)).toBe(0);
  });

  it("keeps no room in the field where it stands in the vertical bar's column", () => {
    const container = mount({ current: "NewTask", placement: "rail" });
    expect(shown(container)).toBe(true);
    expect(room(container)).toBe(0);
  });

  it("switches to the other place with a light tick, and takes the current one back to its start", () => {
    const onSelect = vi.fn();
    const onTop = vi.fn();
    const container = mount({ current: "NewTask", onSelect, onTop });
    act(() => tab(container, "home").click());
    expect(onTop).toHaveBeenCalledOnce();
    expect(onSelect).not.toHaveBeenCalled();
    expect(harness.selection).not.toHaveBeenCalled();
    act(() => tab(container, "tabs").click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Tabs");
    expect(harness.selection).toHaveBeenCalledOnce();
    container.arrive("Tabs");
    act(() => tab(container, "tabs").click());
    expect(onSelect).toHaveBeenCalledOnce();
    expect(harness.selection).toHaveBeenCalledOnce();
  });

  it("marks the place Home shows, never one it was only asked for", () => {
    const onSelect = vi.fn();
    const container = mount({ current: "NewTask", onSelect });
    act(() => tab(container, "tabs").click());
    expect(onSelect).toHaveBeenCalledExactlyOnceWith("Tabs");
    // Asked, not yet there: the mark stays with Home until Home's own state moves it.
    expect(tab(container, "home").getAttribute("aria-selected")).toBe("true");
    container.arrive("Tabs");
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
    expect(tab(container, "home").getAttribute("aria-selected")).toBe("false");
    expect(tab(container, "tabs").querySelector("[data-symbol]")?.getAttribute("data-symbol")).toBe(
      "square.fill.on.square.fill",
    );
    // A tab opened over Tabs sends the dock away with Tabs still marked beneath; the sidebar's
    // New task row then brings Home back with its new task in front, and the mark with it.
    container.arrive(null);
    expect(tab(container, "tabs").getAttribute("aria-selected")).toBe("true");
    container.arrive("NewTask");
    expect(tab(container, "home").getAttribute("aria-selected")).toBe("true");
  });

  it("steps aside the moment its root's field is in use, with no keyboard event, and comes back as it is let go", () => {
    const container = mount({ current: "NewTask" });
    expect(shown(container)).toBe(true);
    container.use(true);
    expect(shown(container)).toBe(false);
    expect(room(container)).toBe(0);
    container.use(false);
    expect(shown(container)).toBe(true);
    expect(room(container)).toBe(tabDockLength + 8);
  });

  it("marks only the place not in front: what asks on Home from Tabs, an agent at work in Tabs from Home", () => {
    harness.asking = 2;
    harness.working = 1;
    const container = mount({ current: "Tabs" });
    expect(tab(container, "home").getAttribute("aria-label")).toBe(
      "New task, 2 waiting for your answer",
    );
    expect(tab(container, "tabs").getAttribute("aria-label")).toBe("Tabs, an agent is working");
    expect(container.querySelector('[data-testid="tab-dock-home-mark"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="tab-dock-tabs-mark"]')).toBeNull();
    const onHome = mount({ current: "NewTask" });
    // Still said to a screen reader, never drawn on the place in front.
    expect(tab(onHome, "home").getAttribute("aria-label")).toBe(
      "New task, 2 waiting for your answer",
    );
    expect(onHome.querySelector('[data-testid="tab-dock-home-mark"]')).toBeNull();
    expect(onHome.querySelector('[data-testid="tab-dock-tabs-mark"]')).not.toBeNull();
    harness.asking = 0;
    harness.working = 0;
    const quiet = mount({ current: "Tabs" });
    expect(quiet.querySelector('[data-testid="tab-dock-home-mark"]')).toBeNull();
    expect(quiet.querySelector('[data-testid="tab-dock-tabs-mark"]')).toBeNull();
  });
});
