// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  layoutPhones,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  textElement,
  type Rect,
} from "../../test-support/yoga-frames.js";

/*
 * The one bar every route sheet draws, laid out by React Native's own layout engine on the
 * narrowest phone and beside iPhone Duo's vertical bar, at the default and the largest text
 * size. What can go wrong: the title pushes Close (or Back) below its touch target or off the
 * sheet's side; the title runs under a control or onto a second line; something in the bar lies
 * under iOS's grabber; the vertical bar covers Close.
 */

const geometry = vi.hoisted(() => ({ insets: { bottom: 0, left: 0, right: 0, top: 0 } }));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => geometry.insets }));
vi.mock("./pane.js", () => ({ useContentInsets: () => geometry.insets }));
vi.mock("./glass.js", () => ({ GlassSurface: () => null, useLiquidGlass: () => false }));
vi.mock("./symbol.js", () => ({ Symbol: () => null }));

const { SheetBar } = await import("./sheet-bar.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

async function draw(
  phone: LayoutPhone,
  fontScale: number,
  bar: { readonly back?: boolean; readonly detail?: string; readonly title: string },
) {
  // A sheet's safe area: its sides are the window's, its top is its own.
  geometry.insets = { ...phone.insets, top: 0 };
  Object.assign(layoutWindow, phone.window, { fontScale });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={{ width: phone.window.width }}>
        <SheetBar
          {...(bar.back === true ? { back: { hint: "Shows every AI", onPress: () => {} } } : {})}
          detail={bar.detail ?? null}
          onClose={() => undefined}
          title={bar.title}
        />
      </View>,
    ),
  );
  const frames = await layout(container, phone.window);
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  return { container, frames };
}

/** iOS's grabber: 36 by 5 points, 5 points below the sheet's top, in its middle. */
function grabber(phone: LayoutPhone): Rect {
  return { height: 5, width: 36, x: (phone.window.width - 36) / 2, y: 5 };
}

describe("the sheets' one bar", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      for (const variant of [
        { title: "Running now" },
        { title: "Moved to Done for you while you were away", detail: "No activity in 7 days" },
        { back: true, title: "This conversation" },
      ])
        it(`holds ${variant.back ? "Back, " : ""}${variant.detail ? "a line under " : ""}"${variant.title.slice(0, 20)}" and one Close on ${phone.name} at text size ${fontScale}`, async () => {
          const { container, frames } = await draw(phone, fontScale, variant);
          const side = {
            height: phone.window.height,
            width: phone.window.width - phone.insets.left - phone.insets.right,
            x: phone.insets.left,
            y: 0,
          };
          const closes = container.querySelectorAll('[aria-label="Close"]');
          expect(closes).toHaveLength(1);
          const controls = [closes[0]!];
          const back = container.querySelector('[aria-label="Back"]');
          if (variant.back) controls.push(back!);
          else expect(back).toBeNull();
          const title = textElement(container, variant.title);
          // One line, cut short rather than wrapped or broken; a short one is whole.
          expect(frames.broken(title)).toEqual([]);
          if (variant.title === "Running now") expect(frames.cut(title), "cut").toBe(false);
          const words = [
            title,
            ...(variant.detail ? [textElement(container, variant.detail)] : []),
          ];
          for (const control of controls) {
            const frame = frames.frame(control);
            // Never shrunk below the touch target, and clear of the sides' safe area.
            expect(Math.min(frame.width, frame.height)).toBeGreaterThanOrEqual(44);
            expect(inside(frame, side), "a control is past the sheet's side").toBe(true);
            for (const text of words)
              expect(overlaps(frame, frames.frame(text)), "a control covers the words").toBe(false);
          }
          // Close stands at the trailing edge, the title before it.
          expect(frames.frame(closes[0]!).x).toBeGreaterThan(frames.frame(title).x);
          for (const element of [...controls, ...words])
            expect(overlaps(frames.frame(element), grabber(phone)), "under the grabber").toBe(
              false,
            );
        });

  it("closes from Close and steps back from Back, each doing only that", async () => {
    const close = vi.fn();
    const back = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(
        <SheetBar back={{ hint: "Shows every AI", onPress: back }} onClose={close} title="AI" />,
      ),
    );
    const closeControl = container.querySelector<HTMLElement>('[aria-label="Close"]')!;
    const backControl = container.querySelector<HTMLElement>('[aria-label="Back"]')!;
    expect(closeControl.getAttribute("role")).toBe("button");
    expect(backControl.getAttribute("role")).toBe("button");
    act(() => closeControl.click());
    expect(close).toHaveBeenCalledOnce();
    expect(back).not.toHaveBeenCalled();
    act(() => backControl.click());
    expect(back).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});
