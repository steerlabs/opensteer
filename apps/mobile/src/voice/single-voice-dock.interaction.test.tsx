// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { VoiceContext } from "@opensteer/client/react";
import {
  idleVoiceSnapshot,
  type VoiceControls,
  type VoiceLevels,
  type VoiceSnapshot,
} from "@opensteer/client/voice";

vi.mock("react-native", () => {
  const view = (props: { readonly children?: ReactNode }) =>
    createElement("div", null, props.children);
  return {
    ActivityIndicator: () => null,
    Pressable: (props: {
      readonly accessibilityLabel?: string;
      readonly children?: ReactNode | ((state: object) => ReactNode);
    }) =>
      createElement(
        "button",
        props.accessibilityLabel ? { "aria-label": props.accessibilityLabel } : null,
        typeof props.children === "function" ? props.children({ pressed: false }) : props.children,
      ),
    Platform: { OS: "ios", Version: "27.0", select: () => undefined },
    StyleSheet: { absoluteFill: {}, create: (styles: object) => styles },
    View: view,
    useWindowDimensions: () => ({ width: 1024 }),
  };
});
vi.mock("react-native-reanimated", async () => {
  const { View } = await import("react-native");
  return {
    default: { View },
    Easing: { inOut: () => undefined, out: () => undefined, quad: undefined, sin: undefined },
    useAnimatedStyle: () => ({}),
    useReducedMotion: () => false,
    useSharedValue: (value: unknown) => ({ value }),
    withRepeat: (value: unknown) => value,
    withSequence: (value: unknown) => value,
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
  };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("expo-haptics", () => ({}));
vi.mock("../thread/composer-bar.js", () => ({ ComposerGlyph: () => null }));
vi.mock("../ui/activity-symbol.js", () => ({ activitySymbol: {} }));
vi.mock("../ui/motion.js", () => ({
  appear: undefined,
  duration: { enter: 0, exit: 0 },
  enter: undefined,
  exit: undefined,
}));
vi.mock("../ui/pane.js", () => ({ usePaneInView: () => true }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { readonly children?: ReactNode }) =>
    createElement("span", null, props.children),
}));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("./ask.js", () => ({ VoiceAsk: () => null }));
vi.mock("./call-timer.js", () => ({ CallTimer: () => null }));
vi.mock("./pill-mic.js", () => ({ PillMic: () => null }));
vi.mock("./keyboard-height.js", () => ({ useKeyboardHeight: () => ({ value: 0 }) }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.replaceChildren();
});

function fakeCall(start: Partial<VoiceSnapshot>) {
  const snapshot: VoiceSnapshot = { ...idleVoiceSnapshot, ...start };
  const listeners = new Set<() => void>();
  const levels = new Set<(levels: VoiceLevels) => void>();
  const controls: VoiceControls = {
    dismissNotice: () => {},
    getSnapshot: () => snapshot,
    openThread: async () => null,
    setMuted: () => {},
    start: async () => {},
    stop: () => {},
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeLevel: (listener) => {
      levels.add(listener);
      return () => levels.delete(listener);
    },
  };
  return { controls };
}

it("renders only one live voice bar when two focused docks stand before VoiceOverlay", async () => {
  const { VoiceDock, VoiceOverlay } = await import("./controls.js");
  const call = fakeCall({ phase: "listening", since: 1 });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () =>
    root!.render(
      <VoiceContext value={call.controls}>
        <div data-dock="page">
          <VoiceDock />
        </div>
        <div data-dock="thread">
          <VoiceDock />
        </div>
        <div data-dock="overlay">
          <VoiceOverlay />
        </div>
      </VoiceContext>,
    ),
  );

  expect(container.querySelectorAll('button[aria-label="End"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-dock="thread"] button[aria-label="End"]')).toHaveLength(
    1,
  );
  expect(container.querySelectorAll('[data-dock="page"] button[aria-label="End"]')).toHaveLength(0);
  expect(container.querySelectorAll('[data-dock="overlay"] button[aria-label="End"]')).toHaveLength(
    0,
  );

  await act(async () =>
    root!.render(
      <VoiceContext value={call.controls}>
        <div data-dock="page">
          <VoiceDock />
        </div>
        <div data-dock="overlay">
          <VoiceOverlay />
        </div>
      </VoiceContext>,
    ),
  );

  expect(container.querySelectorAll('button[aria-label="End"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-dock="page"] button[aria-label="End"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-dock="overlay"] button[aria-label="End"]')).toHaveLength(
    0,
  );

  await act(async () =>
    root!.render(
      <VoiceContext value={call.controls}>
        <div data-dock="overlay">
          <VoiceOverlay />
        </div>
      </VoiceContext>,
    ),
  );

  expect(container.querySelectorAll('button[aria-label="End"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-dock="overlay"] button[aria-label="End"]')).toHaveLength(
    1,
  );
});

it("renders only one live voice bar when VoiceOverlay stands before two focused docks", async () => {
  const { VoiceDock, VoiceOverlay } = await import("./controls.js");
  const call = fakeCall({ phase: "listening", since: 1 });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);

  await act(async () =>
    root!.render(
      <VoiceContext value={call.controls}>
        <div data-dock="overlay">
          <VoiceOverlay />
        </div>
        <div data-dock="page">
          <VoiceDock />
        </div>
        <div data-dock="thread">
          <VoiceDock />
        </div>
      </VoiceContext>,
    ),
  );

  expect(container.querySelectorAll('button[aria-label="End"]')).toHaveLength(1);
  expect(container.querySelectorAll('[data-dock="thread"] button[aria-label="End"]')).toHaveLength(
    1,
  );
  expect(container.querySelectorAll('[data-dock="overlay"] button[aria-label="End"]')).toHaveLength(
    0,
  );
});
