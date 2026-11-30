// @vitest-environment happy-dom
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The sheets' one bar in a sheet whose navigation bar is the platform's (`sheet-chrome.ios.tsx`):
 * it hands its title, Back and Close to that bar as UIKit's items — which iPhone Duo stands in its
 * vertical bar — and draws nothing in the content. Setting the bar redraws the chrome, which
 * redraws the bar, so it must set its options once per title, not once per render.
 */

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("./pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("./glass.js", () => ({ GlassSurface: () => null, useLiquidGlass: () => false }));
vi.mock("./symbol.js", () => ({ Symbol: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));

const { SheetBar } = await import("./sheet-bar.js");
const { SheetChromeContext } = await import("./sheet-chrome-context.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

type Options = Partial<NativeStackNavigationOptions>;
type Item = { readonly label: string; readonly onPress: () => void };

function mount() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  return { container, root };
}

function items(options: Options, side: "left" | "right"): readonly Item[] {
  const make =
    side === "left" ? options.unstable_headerLeftItems : options.unstable_headerRightItems;
  return (make?.({ canGoBack: false }) ?? []) as unknown as readonly Item[];
}

describe("the sheet bar in the platform's own sheet bar", () => {
  it("hands its title, Back and Close to the native bar and draws nothing", async () => {
    const set: Options[] = [];
    const close = vi.fn();
    const back = vi.fn();
    const { container, root } = mount();
    await act(async () =>
      root.render(
        <SheetChromeContext value={{ setOptions: (options) => void set.push(options), top: 56 }}>
          <SheetBar back={{ hint: "Shows every AI", onPress: back }} onClose={close} title="AI" />
        </SheetChromeContext>,
      ),
    );
    expect(container.textContent).toBe("");
    expect(set).toHaveLength(1);
    expect(set[0]!.title).toBe("AI");
    const [backItem] = items(set[0]!, "left");
    const [closeItem] = items(set[0]!, "right");
    expect(backItem?.label).toBe("Back");
    expect(closeItem?.label).toBe("Close");
    backItem!.onPress();
    closeItem!.onPress();
    expect(back).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("sets the bar once per title, and its controls call the latest handlers", async () => {
    const set: Options[] = [];
    const first = vi.fn();
    const latest = vi.fn();
    const chrome = { setOptions: (options: Options) => void set.push(options), top: 56 };
    const { root } = mount();
    const draw = (onClose: () => void, title: string) =>
      act(async () =>
        root.render(
          <SheetChromeContext value={chrome}>
            <SheetBar onClose={onClose} title={title} />
          </SheetChromeContext>,
        ),
      );
    await draw(first, "AI");
    // A new handler on every render, as a screen passes an inline one: no new options.
    await draw(latest, "AI");
    expect(set).toHaveLength(1);
    expect(items(set[0]!, "left")).toEqual([]);
    items(set[0]!, "right")[0]!.onPress();
    expect(latest).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    await draw(latest, "This conversation");
    expect(set.map((options) => options.title)).toEqual(["AI", "This conversation"]);
  });

  it("draws its own bar where the sheet has no native one", async () => {
    const { container, root } = mount();
    await act(async () => root.render(<SheetBar onClose={() => undefined} title="AI" />));
    expect(container.textContent).toBe("AI");
    expect(container.querySelectorAll('[aria-label="Close"]')).toHaveLength(1);
  });
});
