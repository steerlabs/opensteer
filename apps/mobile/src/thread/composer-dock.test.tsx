// @vitest-environment happy-dom

/**
 * What the content under the dock does as a keyboard comes and goes: it rises with this screen's
 * own, and holds still for one a sheet over it raised.
 */
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { KeyboardHandler } from "react-native-keyboard-controller";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  focused: true,
  /** The keyboard's height as the controller reports it, below zero while it is up. */
  keyboard: { value: 0 },
  handler: null as KeyboardHandler | null,
  freeze: null as { readonly value: boolean } | null,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ScrollView: () => null,
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {} },
  View: (props: { children?: ReactNode }) => props.children,
}));
vi.mock("react-native-reanimated", async () => {
  const { useRef } = await import("react");
  return {
    default: { View: (props: { children?: ReactNode }) => props.children },
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => useRef({ value }).current,
  };
});
vi.mock("react-native-worklets", () => ({ scheduleOnUI: (run: () => void) => run() }));
vi.mock("react-native-keyboard-controller", () => ({
  KeyboardChatScrollView: (props: { freeze: { readonly value: boolean } }) => {
    state.freeze = props.freeze;
    return null;
  },
  useKeyboardContext: () => ({
    reanimated: { height: state.keyboard, progress: { value: 0 } },
  }),
  useKeyboardHandler: (handler: KeyboardHandler) => {
    state.handler = handler;
  },
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => state.focused }));
vi.mock("../shell/bottom-bar.js", () => ({
  bottomBarHeight: 50,
  useBottomBar: () => ({ bottom: 8, left: 0, right: 0, column: {} }),
}));
vi.mock("../shell/tab-dock-room.js", () => ({ useTabDockReserve: () => ({}) }));
vi.mock("../ui/field-tap-away.js", () => ({
  FieldTapAway: (props: { children?: ReactNode }) => props.children,
}));
vi.mock("../ui/native-field-focus.js", () => ({ focusedNativeField: () => null }));
vi.mock("./composer-camera.js", () => ({
  ComposerCameraLayer: (props: { children?: ReactNode }) => props.children,
}));

const { ComposerDockLayout, DockScrollView } = await import("./composer-dock.js");

let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(state, { focused: true, handler: null, freeze: null });
  state.keyboard.value = 0;
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

const show = (focused: boolean) => {
  state.focused = focused;
  act(() =>
    root.render(
      <ComposerDockLayout avoidKeyboard dock={null}>
        {() => <DockScrollView />}
      </ComposerDockLayout>,
    ),
  );
};
const keyboard = (height: number) => {
  const frame = { duration: 250, height, progress: height ? 1 : 0, target: 1 };
  state.handler?.onStart?.(frame);
  state.keyboard.value = height ? -height : 0;
  state.handler?.onEnd?.(frame);
};
const still = () => state.freeze?.value;

it("holds still for a keyboard a sheet over it raised, until that one has gone", () => {
  show(true);
  expect(still()).toBe(false);
  show(false);
  expect(still()).toBe(true);
  keyboard(300);
  expect(still()).toBe(true);
  // The sheet gives focus back before its keyboard has finished closing.
  show(true);
  expect(still()).toBe(true);
  keyboard(0);
  expect(still()).toBe(false);
});

it("still comes down with its own keyboard as a sheet opens, then holds still for the sheet's", () => {
  show(true);
  keyboard(300);
  show(false);
  expect(still()).toBe(false);
  keyboard(0);
  expect(still()).toBe(true);
  show(true);
  expect(still()).toBe(false);
});
