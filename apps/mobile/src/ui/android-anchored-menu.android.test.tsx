// @vitest-environment happy-dom
import type { MenuComponentRef } from "@expo/ui/community/menu";
import { act, createContext, createRef, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AndroidAnchoredMenu, resolveMenuPath } from "./android-anchored-menu.android.js";
import type { AnchoredMenuAction } from "./menu-popup.android.js";
import {
  createOverlayPortalLayer,
  OverlayPortalProvider,
  type OverlayPortalLayer,
} from "./overlay-portal.js";

/** The keyboard and window the menu reads, as a test sets them. */
const device = vi.hoisted(() => {
  const state = {
    keyboardHeight: 0,
    keyboardScreenY: undefined as number | undefined,
    keyboardListeners: new Map<string, Set<(event: unknown) => void>>(),
    overlayFrame: { x: 0, y: 0, width: 400, height: 800 },
    triggerFrame: { x: 12, y: 300, width: 48, height: 48 },
    window: { width: 400, height: 800 },
    windowListeners: new Set<() => void>(),
    /** A turn of the phone, or a split screen resized. */
    resize(width: number, height: number) {
      state.window = { width, height };
      for (const listener of state.windowListeners) listener();
    },
  };
  return state;
});

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaInsetsContext: createContext({ top: 0, right: 0, bottom: 0, left: 0 }),
}));

vi.mock(
  "@expo/ui/jetpack-compose",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).compose,
);
vi.mock(
  "@expo/ui/jetpack-compose/modifiers",
  async () => (await import("../../test-support/jetpack-compose-mock.js")).composeModifiers,
);
vi.mock("expo-symbols", () => ({
  SymbolView: ({ name }: { readonly name: { readonly android?: string } }) => (
    <i data-symbol={name.android} />
  ),
}));
vi.mock("../theme.js", () => ({
  color: new Proxy({}, { get: () => "#000000" }),
  radius: { xs: 6 },
}));
vi.mock("./keyboard.js", () => ({ useKeyboardVisible: () => device.keyboardHeight > 0 }));
vi.mock("react-native", async () => {
  const { useEffect, useRef, useSyncExternalStore } = await import("react");
  const View = (props: {
    readonly accessibilityViewIsModal?: boolean;
    readonly children?: ReactNode;
    readonly importantForAccessibility?: string;
    readonly onLayout?: () => void;
    readonly ref?: Ref<HTMLDivElement>;
    readonly style?: unknown;
    readonly testID?: string;
  }) => {
    // Laid out once, as React Native reports a view's first layout.
    const onLayout = useRef(props.onLayout);
    useEffect(() => onLayout.current?.(), []);
    const flat = (Array.isArray(props.style) ? props.style : [props.style]).reduce<
      Record<string, unknown>
    >((acc, item) => (item && typeof item === "object" ? { ...acc, ...item } : acc), {});
    return (
      <div
        aria-modal={props.accessibilityViewIsModal}
        data-bottom={typeof flat.bottom === "number" ? String(flat.bottom) : undefined}
        data-important={props.importantForAccessibility}
        data-max-height={typeof flat.maxHeight === "number" ? String(flat.maxHeight) : undefined}
        data-testid={props.testID}
        data-top={typeof flat.top === "number" ? String(flat.top) : undefined}
        ref={props.ref}
      >
        {props.children}
      </div>
    );
  };
  return {
    BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
    Dimensions: { get: () => device.window },
    Keyboard: {
      addListener(event: string, listener: (event: unknown) => void) {
        const listeners = device.keyboardListeners.get(event) ?? new Set();
        listeners.add(listener);
        device.keyboardListeners.set(event, listeners);
        return { remove: () => listeners.delete(listener) };
      },
      isVisible: () => device.keyboardHeight > 0,
      metrics: () =>
        device.keyboardHeight > 0
          ? {
              height: device.keyboardHeight,
              ...(device.keyboardScreenY === undefined ? {} : { screenY: device.keyboardScreenY }),
            }
          : undefined,
    },
    Pressable: (props: {
      readonly children?: ReactNode;
      readonly onLongPress?: () => void;
      readonly onPress?: () => void;
    }) => (
      <div data-trigger onClick={props.onPress ?? props.onLongPress}>
        {props.children}
      </div>
    ),
    ScrollView: View,
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    StyleSheet: {
      absoluteFill: {},
      create: <T,>(styles: T) => styles,
      hairlineWidth: 1,
    },
    useWindowDimensions: () =>
      useSyncExternalStore(
        (listener: () => void) => {
          device.windowListeners.add(listener);
          return () => device.windowListeners.delete(listener);
        },
        () => device.window,
      ),
    View,
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let element: HTMLDivElement;
let root: Root;

beforeEach(() => {
  device.keyboardHeight = 0;
  device.keyboardScreenY = undefined;
  device.keyboardListeners.clear();
  device.overlayFrame = { x: 0, y: 0, width: 400, height: 800 };
  device.triggerFrame = { x: 12, y: 300, width: 48, height: 48 };
  device.window = { width: 400, height: 800 };
  // React Native's `measureInWindow`, which the DOM has no counterpart for.
  Object.assign(HTMLElement.prototype, {
    measureInWindow(
      this: HTMLElement,
      callback: (x: number, y: number, width: number, height: number) => void,
    ) {
      const frame =
        this.getAttribute("aria-modal") === "true" ? device.overlayFrame : device.triggerFrame;
      callback(frame.x, frame.y, frame.width, frame.height);
    },
  });
  element = document.createElement("div");
  document.body.append(element);
  root = createRoot(element);
});

afterEach(() => {
  act(() => root.unmount());
  element.remove();
});

const actions: AnchoredMenuAction[] = [
  { id: "rename", title: "Rename", image: "pencil" },
  { id: "pin", title: "Pinned", state: "on" },
  {
    id: "move",
    title: "Move to",
    subactions: [
      { id: "move:work", title: "Work" },
      { id: "move:home", title: "Home", subtitle: "3 tabs" },
    ],
  },
  { id: "close", title: "Close", attributes: { destructive: true } },
];

function render(props: {
  readonly actions?: readonly AnchoredMenuAction[];
  readonly layer?: OverlayPortalLayer;
  readonly onCloseMenu?: () => void;
  readonly onPressAction?: (event: { nativeEvent: { event: string } }) => void;
}): React.RefObject<MenuComponentRef | null> {
  const menu = createRef<MenuComponentRef>();
  const { actions: shown = actions, layer, ...rest } = props;
  const anchored = (
    <AndroidAnchoredMenu actions={shown} ref={menu} title="Work tab" {...rest}>
      <span>Card</span>
    </AndroidAnchoredMenu>
  );
  act(() =>
    root.render(
      layer === undefined ? (
        anchored
      ) : (
        <OverlayPortalProvider layer={layer}>{anchored}</OverlayPortalProvider>
      ),
    ),
  );
  return menu;
}

/** Opens the menu over the keyboard, in `layer`, as from a field being typed in. */
function openInline(props: Omit<Parameters<typeof render>[0], "layer"> = {}): {
  readonly layer: OverlayPortalLayer;
  readonly menu: React.RefObject<MenuComponentRef | null>;
} {
  device.keyboardHeight = 300;
  const layer = createOverlayPortalLayer();
  const menu = render({ ...props, layer });
  act(() => menu.current?.show());
  return { layer, menu };
}

function emitKeyboard(event: string, height: number) {
  act(() => {
    for (const listener of device.keyboardListeners.get(event) ?? []) {
      listener({ endCoordinates: { height } });
    }
  });
}

function item(title: string): HTMLButtonElement {
  const found = [...element.querySelectorAll("button")].find((button) =>
    button.textContent?.includes(title),
  );
  if (found === undefined) throw new Error(`No menu item "${title}"`);
  return found;
}

it("keeps a profile's mark and selection together", () => {
  openInline({
    actions: [{ id: "work", title: "Work", state: "on", mark: { initial: "W", tint: "#CC3355" } }],
  });
  expect(item("Work").textContent).toContain("WWork");
  expect(item("Work").querySelector('[data-symbol="check"]')).not.toBeNull();
});

it("mounts no Compose menu for a trigger until the menu opens", () => {
  const menu = render({});
  expect(element.querySelector("[data-menu]")).toBeNull();
  expect(element.textContent).toBe("Card");

  act(() => menu.current?.show());

  expect(element.querySelector("[data-menu]")).not.toBeNull();
  expect(element.textContent).toContain("Work tab");
  expect(element.querySelector('[data-symbol="edit"]')).not.toBeNull();
  // The choice in force wears a check; a submenu, a chevron.
  expect(item("Pinned").querySelector('[data-symbol="check"]')).not.toBeNull();
  expect(item("Move to").querySelector('[data-symbol="chevron_right"]')).not.toBeNull();
});

it("opens from a tap on the trigger", () => {
  render({});
  act(() => (element.querySelector("[data-trigger]") as HTMLElement).click());
  expect(element.querySelector("[data-menu]")).not.toBeNull();
});

it("runs a choice by its id and closes", () => {
  const onPressAction = vi.fn();
  const onCloseMenu = vi.fn();
  const menu = render({ onCloseMenu, onPressAction });
  act(() => menu.current?.show());

  act(() => item("Rename").click());

  expect(onPressAction).toHaveBeenCalledWith({ nativeEvent: { event: "rename" } });
  expect(onCloseMenu).toHaveBeenCalledTimes(1);
  expect(element.querySelector("[data-menu]")).toBeNull();
});

it("drills into a submenu with a back row, and back out", () => {
  const onPressAction = vi.fn();
  const menu = render({ onPressAction });
  act(() => menu.current?.show());

  act(() => item("Move to").click());
  expect(onPressAction).not.toHaveBeenCalled();
  expect(element.querySelector('[data-symbol="arrow_back"]')).not.toBeNull();
  expect(element.textContent).toContain("3 tabs");
  expect(element.textContent).not.toContain("Rename");

  act(() => item("Move to").click());
  expect(element.textContent).toContain("Rename");

  act(() => item("Move to").click());
  act(() => item("Home").click());
  expect(onPressAction).toHaveBeenCalledWith({ nativeEvent: { event: "move:home" } });
});

it("marks a checked choice selected for TalkBack, and leaves an unchecked one unselected", () => {
  const menu = render({});
  act(() => menu.current?.show());
  expect(item("Pinned").getAttribute("aria-selected")).toBe("true");
  expect(item("Rename").hasAttribute("aria-selected")).toBe(false);
});

it("draws a menu opened over the keyboard in its window's layer, as a modal for a screen reader", () => {
  const { layer } = openInline();
  // One menu, in the layer: not also as a popup window beside the trigger.
  expect(element.querySelectorAll("[data-menu]")).toHaveLength(0);
  expect(element.textContent).toContain("Rename");
  const overlay = element.querySelector('[aria-modal="true"]');
  expect(overlay).not.toBeNull();
  expect(overlay?.getAttribute("data-important")).toBe("yes");
  // It holds its window's Back while open.
  act(() => expect(layer.dismissTop()).toBe(true));
  expect(element.textContent).not.toContain("Rename");
});

it("steps out of a submenu on Back, then closes, before the window's own Back", () => {
  const onCloseMenu = vi.fn();
  const { layer } = openInline({ onCloseMenu });
  act(() => item("Move to").click());
  expect(element.textContent).toContain("3 tabs");

  act(() => expect(layer.dismissTop()).toBe(true));
  expect(element.textContent).toContain("Rename");
  expect(onCloseMenu).not.toHaveBeenCalled();

  act(() => expect(layer.dismissTop()).toBe(true));
  expect(onCloseMenu).toHaveBeenCalledTimes(1);
  expect(element.textContent).not.toContain("Rename");

  // Nothing open: the window's own Back (a sheet's close) goes on.
  expect(layer.dismissTop()).toBe(false);
});

it("closes a menu over the keyboard when the window it was placed in changes", () => {
  const onCloseMenu = vi.fn();
  openInline({ onCloseMenu });
  expect(element.textContent).toContain("Rename");

  act(() => device.resize(800, 400));

  expect(onCloseMenu).toHaveBeenCalledTimes(1);
  expect(element.textContent).not.toContain("Rename");
});

it("closes a menu over the keyboard when the keyboard's height changes, not when it holds", () => {
  const onCloseMenu = vi.fn();
  openInline({ onCloseMenu });

  emitKeyboard("keyboardDidShow", 300);
  expect(onCloseMenu).not.toHaveBeenCalled();

  emitKeyboard("keyboardDidShow", 348);
  expect(onCloseMenu).toHaveBeenCalledTimes(1);
  expect(element.textContent).not.toContain("Rename");
});

it("reads a submenu drilled into from the current choices, and leaves it once it is gone", () => {
  const menu = render({});
  act(() => menu.current?.show());
  act(() => item("Move to").click());
  expect(element.textContent).toContain("3 tabs");

  // The submenu's choices change while it is open: it shows the new ones.
  const renamed = actions.map((action) =>
    action.id === "move"
      ? { ...action, subactions: [{ id: "move:play", title: "Play", subtitle: "1 tab" }] }
      : action,
  );
  render({ actions: renamed });
  act(() => menu.current?.show());
  expect(element.textContent).toContain("1 tab");
  expect(element.textContent).not.toContain("3 tabs");

  // The submenu goes away: the menu is back at its top level.
  render({ actions: actions.filter((action) => action.id !== "move") });
  expect(element.textContent).toContain("Rename");
  expect(element.querySelector('[data-symbol="arrow_back"]')).toBeNull();
});

it("keeps full height inside an ADJUST_RESIZE modal overlay instead of subtracting keyboard height twice", () => {
  device.window = { width: 400, height: 640 };
  device.overlayFrame = { x: 0, y: 0, width: 400, height: 320 };
  device.triggerFrame = { x: 12, y: 260, width: 48, height: 48 };
  device.keyboardHeight = 320;
  device.keyboardScreenY = 320;
  const layer = createOverlayPortalLayer();
  const menu = render({ layer });
  act(() => menu.current?.show());

  const card = element.querySelector("[data-max-height]");
  expect(card).not.toBeNull();
  expect(Number(card?.getAttribute("data-max-height"))).toBe(242);
});

it("subtracts the keyboard overlap on an edge-to-edge full-screen overlay", () => {
  device.window = { width: 400, height: 800 };
  device.overlayFrame = { x: 0, y: 0, width: 400, height: 800 };
  device.triggerFrame = { x: 12, y: 420, width: 48, height: 48 };
  device.keyboardHeight = 320;
  device.keyboardScreenY = 480;
  const layer = createOverlayPortalLayer();
  const menu = render({ layer });
  act(() => menu.current?.show());

  const card = element.querySelector("[data-max-height]");
  expect(card).not.toBeNull();
  expect(Number(card?.getAttribute("data-max-height"))).toBe(402);
  expect(Number(card?.getAttribute("data-bottom"))).toBe(386);
});

it("resolves a path of choice keys against the current choices", () => {
  expect(resolveMenuPath(actions, ["move"]).map((action) => action.id)).toEqual(["move"]);
  expect(resolveMenuPath(actions, ["move", "move:work"])).toHaveLength(1);
  expect(resolveMenuPath(actions, ["gone", "move"])).toEqual([]);
  expect(resolveMenuPath(actions, ["rename"])).toEqual([]);
});
