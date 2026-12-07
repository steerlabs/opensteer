// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import {
  publishNativeLifecycle,
  resetNativeLifecycle,
  useAppForeground,
  useAppLifecyclePhase,
  useAppNotBackground,
} from "./foreground.js";
import { useScreenPresence } from "./page-presence.js";

const state = vi.hoisted(() => ({
  currentState: "active",
  listeners: new Set<(state: string) => void>(),
  focused: true,
  navigation: {
    index: 0,
    routes: [{ key: "browser", name: "Browser" }],
  },
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: {
    get currentState() {
      return state.currentState;
    },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      state.listeners.add(listener);
      return { remove: () => state.listeners.delete(listener) };
    },
  },
}));
vi.mock("@react-navigation/native", () => ({
  useIsFocused: () => state.focused,
  useRoute: () => ({ key: "browser" }),
  useNavigationState: (select: (navigation: typeof state.navigation) => unknown) =>
    select(state.navigation),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

test("foreground and page presence follow native lifecycle with an AppState fallback", () => {
  const root = createRoot(document.createElement("div"));
  let current: unknown;
  function Screen() {
    current = {
      phase: useAppLifecyclePhase(),
      foreground: useAppForeground(),
      notBackground: useAppNotBackground(),
      ...useScreenPresence(),
    };
    return null;
  }

  const appState = (value: string) =>
    act(() => {
      state.currentState = value;
      for (const listener of state.listeners) listener(value);
    });
  const active = {
    phase: "active",
    foreground: true,
    notBackground: true,
    interactive: true,
    shown: true,
    held: true,
  };
  const interrupted = {
    ...active,
    phase: "interrupted",
    foreground: false,
    interactive: false,
  };
  const background = {
    phase: "background",
    foreground: false,
    notBackground: false,
    interactive: false,
    shown: false,
    held: false,
  };

  try {
    act(() => root.render(createElement(Screen)));
    expect(current).toEqual(active);
    appState("inactive");
    expect(current).toEqual(interrupted);

    act(() => publishNativeLifecycle({ phase: "active", seq: 8 }));
    expect(current).toEqual(active);
    appState("background");
    expect(current).toEqual(active);
    act(() => publishNativeLifecycle({ phase: "interrupted", seq: 9 }));
    expect(current).toEqual(interrupted);
    act(() => publishNativeLifecycle({ phase: "background", seq: 7 }));
    expect(current).toEqual(interrupted);

    state.focused = false;
    state.navigation = {
      index: 1,
      routes: [
        { key: "browser", name: "Browser" },
        { key: "tabs", name: "BrowserTabs" },
      ],
    };
    act(() => root.render(createElement(Screen)));
    expect(current).toEqual(interrupted);
    act(() => publishNativeLifecycle({ phase: "background", seq: 10 }));
    expect(current).toEqual(background);

    appState("inactive");
    expect(current).toEqual(background);
    act(resetNativeLifecycle);
    expect(current).toEqual(interrupted);
  } finally {
    act(() => root.unmount());
    resetNativeLifecycle();
  }
  expect(state.listeners.size).toBe(0);
});
