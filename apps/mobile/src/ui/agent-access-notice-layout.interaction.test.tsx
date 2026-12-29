// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { layoutPhones, layoutTextSizes } from "../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  reachable,
  textElement,
} from "../../test-support/yoga-frames.js";

type KeyboardChange = (event: { endCoordinates: { height: number; screenY: number } }) => void;
const keyboard = vi.hoisted(() => ({ height: 0, listeners: new Map<string, KeyboardChange>() }));
vi.mock("react-native", async () => {
  const { layoutReactNative } = await import("../../test-support/yoga-frames.js");
  return {
    ...layoutReactNative,
    Keyboard: {
      metrics: () =>
        keyboard.height
          ? { height: keyboard.height, screenY: phone.window.height - keyboard.height }
          : undefined,
      addListener: (name: string, handle: KeyboardChange) => {
        keyboard.listeners.set(name, handle);
        return { remove: () => keyboard.listeners.delete(name) };
      },
    },
  };
});
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => phone.insets,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("./foreground.js", () => ({ useAppForeground: () => true }));
vi.mock("./motion.js", () => ({ descend: null, exit: null, move: null }));
vi.mock("./symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return { Symbol: ({ size }: { size: number }) => <View style={{ height: size, width: size }} /> };
});

const { PopUpProvider, useStandingPopUp } = await import("./pop-up.js");
const { touchTarget } = await import("../theme.js");
const phone = layoutPhones[0]!;
const title =
  "“West Coast Operations and…” can now use its own browser and “Customer Support Workspace”, and run tasks with files and commands on “West Coast Office Computer”";
function Notice({ access }: { access: boolean }) {
  useStandingPopUp("notice", {
    ...(access ? { layout: "agent-access" as const } : {}),
    title,
    onOpen: () => undefined,
    action: { label: "Disconnect", run: () => undefined },
  });
  return null;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  keyboard.height = 0;
});

async function show(access: boolean, fontScale: number) {
  Object.assign(layoutWindow, phone.window, { fontScale });
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <PopUpProvider>
        <Notice access={access} />
      </PopUpProvider>,
    ),
  );
  const frames = await layout(container, phone.window);
  const words = textElement(container, title);
  const disconnect = container.querySelector('[aria-label="Disconnect"]')!;
  const close = container.querySelector('[aria-label="Close"]')!;
  return { frames, words, disconnect, close, container };
}

it.each(layoutTextSizes)(
  "keeps every line of an access notice reachable at text scale %s",
  async (fontScale) => {
    const { frames, words, disconnect, close } = await show(true, fontScale);
    const screen = { ...phone.window, x: 0, y: 0 };
    const visible = frames.visible(words)!;
    const button = frames.frame(disconnect);
    const cross = frames.frame(close);
    expect(frames.cut(words)).toBe(false);
    expect(reachable(frames, words, phone.window)).toBe(true);
    expect(inside(button, screen)).toBe(true);
    expect(inside(cross, screen)).toBe(true);
    expect(button.height).toBeGreaterThanOrEqual(touchTarget);
    expect(button.y).toBeGreaterThanOrEqual(visible.y + visible.height - 0.5);
    expect(cross.y).toBeLessThanOrEqual(visible.y);
    expect(overlaps(visible, cross)).toBe(false);
    expect(overlaps(button, cross)).toBe(false);
    if (fontScale === 1) expect(inside(frames.frame(words), visible)).toBe(true);
  },
);

it.each(layoutTextSizes)(
  "keeps both controls above the open keyboard at text scale %s",
  async (fontScale) => {
    keyboard.height = 300;
    const { frames, words, disconnect, close } = await show(true, fontScale);
    const above = { ...phone.window, height: phone.window.height - keyboard.height, x: 0, y: 0 };
    expect(inside(frames.frame(disconnect), above)).toBe(true);
    expect(inside(frames.frame(close), above)).toBe(true);
    expect(frames.cut(words)).toBe(false);
    expect(reachable(frames, words, above)).toBe(true);
    expect(overlaps(frames.visible(words)!, frames.frame(disconnect))).toBe(false);
  },
);

it("resizes the sentence while the keyboard opens and closes", async () => {
  const { container, disconnect, frames } = await show(true, layoutTextSizes[1]);
  const height = 300;
  const screenY = phone.window.height - height;
  const event = { endCoordinates: { height, screenY } };
  act(() => keyboard.listeners.get("keyboardDidShow")!(event));
  const open = await layout(container, phone.window);
  const button = open.frame(disconnect);
  expect(button.y + button.height).toBeLessThanOrEqual(screenY);
  act(() => keyboard.listeners.get("keyboardDidHide")!(event));
  const closed = await layout(container, phone.window);
  expect(closed.frame(disconnect)).toEqual(frames.frame(disconnect));
});

it("keeps other notices at three lines with the action beside the title", async () => {
  const { frames, words, disconnect } = await show(false, 1);
  expect(frames.cut(words)).toBe(true);
  expect(frames.frame(disconnect).x).toBeGreaterThan(
    frames.frame(words).x + frames.frame(words).width - 0.5,
  );
});
