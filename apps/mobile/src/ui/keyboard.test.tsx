// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Listener = (event?: { readonly endCoordinates?: { readonly height: number } }) => void;

const state = {
  listeners: new Map<string, Set<Listener>>(),
  visible: false,
  metrics: undefined as { readonly height: number } | undefined,
};

function emit(
  name: string,
  event?: { readonly endCoordinates?: { readonly height: number } },
): void {
  for (const listener of state.listeners.get(name) ?? []) listener(event);
}

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Keyboard: {
    isVisible: () => state.visible,
    metrics: () => state.metrics,
    addListener: (name: string, listener: Listener) => {
      const bucket = state.listeners.get(name) ?? new Set<Listener>();
      bucket.add(listener);
      state.listeners.set(name, bucket);
      return {
        remove: () => {
          bucket.delete(listener);
        },
      };
    },
  },
}));

const { useKeyboardVisible } = await import("./keyboard.js");

function Probe() {
  return <span>{String(useKeyboardVisible())}</span>;
}

afterEach(() => {
  state.listeners.clear();
  state.visible = false;
  state.metrics = undefined;
});

it("ignores zero-height keyboard show events and tracks real show/hide transitions", () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<Probe />));
    expect(host.textContent).toBe("false");

    act(() => emit("keyboardWillShow", { endCoordinates: { height: 0 } }));
    expect(host.textContent).toBe("false");

    act(() => emit("keyboardWillShow", { endCoordinates: { height: 324 } }));
    expect(host.textContent).toBe("true");

    act(() => emit("keyboardWillHide"));
    expect(host.textContent).toBe("false");

    act(() => emit("keyboardWillShow"));
    expect(host.textContent).toBe("true");
  } finally {
    act(() => root.unmount());
  }
});

it("treats an initial zero-height keyboard snapshot as hidden", () => {
  state.visible = true;
  state.metrics = { height: 0 };
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<Probe />));
    expect(host.textContent).toBe("false");
  } finally {
    act(() => root.unmount());
  }
});

it("does not stay up for a screen that starts listening while the keyboard is on its way out", () => {
  // Until the keyboard has gone, React Native still counts it as shown.
  state.visible = true;
  state.metrics = { height: 304 };
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() => root.render(<Probe />));
    expect(host.textContent).toBe("true");
    state.visible = false;
    act(() => emit("keyboardDidHide"));
    expect(host.textContent).toBe("false");
  } finally {
    act(() => root.unmount());
  }
});
