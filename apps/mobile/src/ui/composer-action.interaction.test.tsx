// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  // As React Native has it: a long press takes the release only while the button still has one.
  Pressable: (props: {
    readonly accessibilityLabel: string;
    readonly children: (state: { pressed: boolean }) => ReactNode;
    readonly onLongPress?: () => void;
    readonly onPress: () => void;
    readonly onPressIn: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      onClick={props.onPress}
      onContextMenu={props.onLongPress}
      onMouseDown={props.onPressIn}
    >
      {props.children({ pressed: false })}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: (props: { readonly children?: ReactNode; readonly pointerEvents?: string }) => (
    <div data-pointer-events={props.pointerEvents}>{props.children}</div>
  ),
}));
vi.mock("../theme.js", () => ({
  color: {},
  material: { accent: {}, accentPressed: {}, destructive: {}, platePressed: {} },
  radius: {},
  touchTarget: 44,
}));

import { ComposerAction } from "./composer-action.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const container = document.createElement("div");
let root: Root;
const stop = vi.fn();
const sent = vi.fn();
/** Send, by a tap or a hold, empties the box, and Stop stands in the same button. */
function draw(kind: "send" | "stop") {
  const send = () => {
    sent();
    draw("stop");
  };
  root.render(
    <ComposerAction
      busy={false}
      disabled={false}
      kind={kind}
      label={kind}
      {...(kind === "send" ? { longPress: { label: "Queue message", onPress: send } } : {})}
      onPress={kind === "send" ? send : stop}
    />,
  );
}
const on = (...types: readonly string[]) =>
  act(() => {
    for (const type of types)
      container.querySelector("button")!.dispatchEvent(new MouseEvent(type, { bubbles: true }));
  });
const label = () => container.querySelector("button")!.getAttribute("aria-label");

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
  vi.clearAllMocks();
  root = createRoot(container);
  act(() => draw("send"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("lets a double tap on Send go by as Stop takes its place, and stops on a tap of its own", () => {
  on("mousedown", "click");
  expect(sent).toHaveBeenCalledOnce();
  expect(label()).toBe("stop");
  vi.setSystemTime(340);
  on("mousedown", "click");
  expect(stop).not.toHaveBeenCalled();
  vi.setSystemTime(1_000);
  on("mousedown", "click");
  expect(stop).toHaveBeenCalledOnce();
});

it("lets go of a held Send without stopping, however long it was held, and takes the next tap", () => {
  // A finger rests on the button, not on the arrow that Stop's square replaces under it.
  expect(container.querySelector("button > div")!.getAttribute("data-pointer-events")).toBe("none");
  on("mousedown");
  on("contextmenu");
  expect(sent).toHaveBeenCalledOnce();
  expect(label()).toBe("stop");
  vi.setSystemTime(5_000);
  on("click");
  expect(stop).not.toHaveBeenCalled();
  on("mousedown", "click");
  expect(stop).toHaveBeenCalledOnce();
});

it("stops on an assistive tap, which has no press before it", () => {
  act(() => draw("stop"));
  vi.setSystemTime(1_000);
  on("click");
  expect(stop).toHaveBeenCalledOnce();
});
