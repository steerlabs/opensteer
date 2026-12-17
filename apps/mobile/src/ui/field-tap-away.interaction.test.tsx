// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FieldTapAway } from "./field-tap-away.js";
import {
  focusedNativeField,
  nativeFieldBlurred,
  nativeFieldFocused,
  type NativeField,
} from "./native-field-focus.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface LayerProps {
  readonly children?: ReactNode;
  readonly onStartShouldSetResponder?: (event: Touch) => boolean;
  readonly onTouchCancel?: (event: Touch) => void;
  readonly onTouchEnd?: (event: Touch) => void;
  readonly onTouchMove?: (event: Touch) => void;
}

interface Touch {
  readonly target: unknown;
  readonly nativeEvent: {
    readonly pageX: number;
    readonly pageY: number;
    readonly timestamp: number;
    readonly touches: readonly unknown[];
  };
}

const device = vi.hoisted(() => ({
  os: "android" as "android" | "ios",
  keyboard: true,
  height: 300 as number | undefined,
  layer: null as LayerProps | null,
}));

vi.mock("react-native", () => ({
  Keyboard: {
    isVisible: () => device.keyboard,
    metrics: () => (device.height === undefined ? undefined : { height: device.height }),
  },
  Platform: {
    get OS() {
      return device.os;
    },
  },
  StyleSheet: { create: <T,>(styles: T) => styles },
  View: (props: LayerProps) => {
    if (props.onStartShouldSetResponder) device.layer = props;
    return <div>{props.children}</div>;
  },
}));

const field = (host: unknown) => {
  const release = vi.fn<() => void>();
  return { owns: (target: unknown) => target === host, release } satisfies NativeField;
};

const row = { kind: "row" };
const composer = { kind: "composer" };

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  device.keyboard = true;
  device.height = 300;
  device.layer = null;
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  const held = focusedNativeField();
  if (held !== null) nativeFieldBlurred(held);
});

function render(): LayerProps {
  act(() =>
    root.render(
      <FieldTapAway>
        <p>Transcript</p>
      </FieldTapAway>,
    ),
  );
  expect(device.layer).not.toBeNull();
  return device.layer!;
}

const touch = (
  x: number,
  y: number,
  timestamp: number,
  options: { readonly target?: unknown; readonly touches?: number } = {},
): Touch => ({
  target: options.target ?? row,
  nativeEvent: {
    pageX: x,
    pageY: y,
    timestamp,
    touches: Array.from({ length: options.touches ?? 0 }, () => ({})),
  },
});

/** A touch nothing below the layer took: React Native asks the layer, which declines. */
function tap(
  layer: LayerProps,
  from: Touch,
  to: Touch = touch(from.nativeEvent.pageX, from.nativeEvent.pageY, 1_100),
): void {
  expect(layer.onStartShouldSetResponder?.(from)).toBe(false);
  layer.onTouchEnd?.(to);
}

// One rule on every platform: React Native's own tap-away never reaches the native composer
// on either, and iOS's interactive dismissal needs a drag, not a tap.
describe.each(["android", "ios"] as const)("on %s", (os) => {
  beforeEach(() => {
    device.os = os;
  });

  it("lets the focused composer go for a tap on content nothing takes, without taking the touch", () => {
    const editor = field(composer);
    nativeFieldFocused(editor);
    const layer = render();

    tap(layer, touch(100, 200, 1_000, { touches: 1 }));

    expect(editor.release).toHaveBeenCalledTimes(1);
  });

  it("keeps focus for a tap a row or button takes", () => {
    const editor = field(composer);
    nativeFieldFocused(editor);
    const layer = render();

    // A press below claimed the touch, so React Native never asked the layer.
    layer.onTouchEnd?.(touch(100, 200, 1_050));

    expect(editor.release).not.toHaveBeenCalled();
  });

  it("keeps focus for a tap on the field itself", () => {
    const editor = field(composer);
    nativeFieldFocused(editor);
    const layer = render();

    tap(layer, touch(100, 700, 1_000, { target: composer, touches: 1 }));

    expect(editor.release).not.toHaveBeenCalled();
  });

  it("keeps focus through a scroll, a drag, a long press and a second finger", () => {
    const editor = field(composer);
    nativeFieldFocused(editor);
    const layer = render();

    // The scroll view took the touch back as it started to scroll.
    expect(layer.onStartShouldSetResponder?.(touch(100, 200, 1_000, { touches: 1 }))).toBe(false);
    layer.onTouchCancel?.(touch(100, 260, 1_080));
    layer.onTouchEnd?.(touch(100, 400, 1_200));

    // Moved past the slop without a scroll view taking it.
    tap(layer, touch(100, 200, 2_000, { touches: 1 }), touch(100, 240, 2_100));

    // Held long enough to select text.
    tap(layer, touch(100, 200, 3_000, { touches: 1 }), touch(100, 200, 3_600));

    // A pinch.
    tap(layer, touch(100, 200, 4_000, { touches: 2 }), touch(100, 200, 4_100, { touches: 1 }));

    expect(editor.release).not.toHaveBeenCalled();
  });

  it("keeps focus for a drag that comes back where it started, on content that does not scroll", () => {
    const editor = field(composer);
    nativeFieldFocused(editor);
    const layer = render();

    expect(layer.onStartShouldSetResponder?.(touch(100, 200, 1_000, { touches: 1 }))).toBe(false);
    layer.onTouchMove?.(touch(100, 260, 1_050, { touches: 1 }));
    layer.onTouchMove?.(touch(100, 202, 1_100, { touches: 1 }));
    layer.onTouchEnd?.(touch(100, 202, 1_150));

    // A second finger joins and lifts first, leaving the first to end alone.
    expect(layer.onStartShouldSetResponder?.(touch(100, 200, 2_000, { touches: 1 }))).toBe(false);
    layer.onTouchMove?.(touch(100, 200, 2_050, { touches: 2 }));
    layer.onTouchEnd?.(touch(100, 200, 2_100));

    // A finger that wavers within the slop still taps.
    expect(layer.onStartShouldSetResponder?.(touch(100, 200, 3_000, { touches: 1 }))).toBe(false);
    layer.onTouchMove?.(touch(104, 206, 3_050, { touches: 1 }));
    layer.onTouchEnd?.(touch(103, 204, 3_100));

    expect(editor.release).toHaveBeenCalledTimes(1);
  });

  it("does nothing without a software keyboard or a focused native field", () => {
    const editor = field(composer);
    const layer = render();

    // A React Native TextInput, or nothing, holds focus: its scroll view's own rules apply.
    tap(layer, touch(100, 200, 1_000, { touches: 1 }));

    nativeFieldFocused(editor);
    device.keyboard = false;
    tap(layer, touch(100, 200, 2_000, { touches: 1 }));

    // A hardware keyboard, or one floating free of the window, covers nothing.
    device.keyboard = true;
    device.height = 0;
    tap(layer, touch(100, 200, 3_000, { touches: 1 }));

    expect(editor.release).not.toHaveBeenCalled();
  });

  it("leaves a field alone once focus has moved on during the tap", () => {
    const editor = field(composer);
    const next = field({ kind: "other composer" });
    nativeFieldFocused(editor);
    const layer = render();

    expect(layer.onStartShouldSetResponder?.(touch(100, 200, 1_000, { touches: 1 }))).toBe(false);
    nativeFieldFocused(next);
    nativeFieldBlurred(editor);
    layer.onTouchEnd?.(touch(100, 200, 1_100));

    expect(editor.release).not.toHaveBeenCalled();
    expect(next.release).not.toHaveBeenCalled();
  });
});

it("keeps the field that focus moved to when the one it left reports late", () => {
  const first = field(composer);
  const second = field({ kind: "edit in place" });
  nativeFieldFocused(first);
  // Two fields' focus reports can reach JavaScript in either order.
  nativeFieldFocused(second);
  nativeFieldBlurred(first);

  expect(focusedNativeField()).toBe(second);
});
