// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  announced: [] as string[],
  haptics: 0,
  liquidGlass: false,
}));

vi.mock("react-native", async () => {
  const base = (await import("../../test-support/tab-screen-mocks.js")).reactNative;
  return {
    ...base,
    AccessibilityInfo: {
      announceForAccessibility: (message: string) => {
        mocks.announced.push(message);
      },
    },
    StyleSheet: {
      create: <T,>(styles: T) => styles,
      hairlineWidth: 1,
    },
    View: (props: {
      readonly children?: ReactNode;
      readonly pointerEvents?: string;
      readonly style?: unknown;
      readonly testID?: string;
    }) => (
      <div
        data-pointer-events={props.pointerEvents}
        data-style={JSON.stringify(props.style)}
        data-testid={props.testID}
      >
        {props.children}
      </div>
    ),
  };
});
vi.mock("expo-haptics", () => ({
  selectionAsync: async () => {
    mocks.haptics += 1;
  },
}));
vi.mock("react-native-reanimated", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).reanimated,
}));
vi.mock("./motion.js", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).motion,
}));
vi.mock("./glass.js", () => ({
  GlassSurface: (props: {
    readonly children?: ReactNode;
    readonly interactive?: boolean;
    readonly shape?: string;
    readonly tint?: string;
  }) => (
    <div
      data-glass-interactive={String(props.interactive ?? false)}
      data-glass-shape={props.shape}
      data-glass-tint={props.tint}
    >
      {props.children}
    </div>
  ),
  useLiquidGlass: () => mocks.liquidGlass,
}));
vi.mock("./pane.js", () => ({
  useContentInsets: () => ({ bottom: 34, left: 0, right: 0, top: 59 }),
}));
vi.mock("./screen.js", () => ({
  useReadingColumn: () => ({ alignSelf: "center", width: "100%" }),
}));
vi.mock("./primitives.js", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).primitives,
}));

const { FloatingToast } = await import("./toast.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  mocks.announced.length = 0;
  mocks.haptics = 0;
  mocks.liquidGlass = false;
});

function render(node: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(node));
  return container;
}

describe("FloatingToast", () => {
  it("anchors absolutely with box-none pass-through and announces each distinct key once", () => {
    const onUndo = vi.fn();
    const notice = {
      action: { accessibilityLabel: "Undo closing Docs", label: "Undo", onPress: onUndo },
      key: "close-1",
      message: "Closed “Docs”",
    };
    const container = render(<FloatingToast bottom={68} notice={notice} testID="toast" />);

    const anchor = container.firstElementChild as HTMLElement;
    expect(anchor.dataset.pointerEvents).toBe("box-none");
    expect(anchor.dataset.style).toContain('"position":"absolute"');
    expect(anchor.dataset.style).toContain('"bottom":68');
    expect(container.querySelector('[data-testid="toast"]')).not.toBeNull();
    expect(container.querySelector('[data-glass-shape="capsule"]')).not.toBeNull();
    expect(container.querySelector('[data-glass-interactive="true"]')).not.toBeNull();
    expect(mocks.announced).toEqual(["Closed “Docs”"]);

    // Re-rendering with the same key does not announce a second time.
    act(() => root!.render(<FloatingToast bottom={68} notice={{ ...notice }} testID="toast" />));
    expect(mocks.announced).toEqual(["Closed “Docs”"]);

    // Pressing the action fires selection haptics and calls the handler.
    const button = container.querySelector<HTMLButtonElement>('[aria-label="Undo closing Docs"]')!;
    act(() => button.click());
    expect(onUndo).toHaveBeenCalledOnce();
    expect(mocks.haptics).toBe(1);

    // Replacing with a new key announces the new message.
    act(() =>
      root!.render(
        <FloatingToast
          bottom={68}
          notice={{ key: "close-2", message: "Closed “Notes”" }}
          testID="toast"
        />,
      ),
    );
    expect(mocks.announced).toEqual(["Closed “Docs”", "Closed “Notes”"]);
    expect(container.querySelector('[data-glass-interactive="false"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="toast-action"]')).toBeNull();

    // Clearing notice unmounts the pill while keeping the box-none anchor for exit animations.
    act(() => root!.render(<FloatingToast bottom={68} notice={null} testID="toast" />));
    expect(container.querySelector('[data-testid="toast"]')).toBeNull();
    expect((container.firstElementChild as HTMLElement).dataset.pointerEvents).toBe("box-none");
  });
});
