// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutPhones, type LayoutPhone } from "../../test-support/layout-phones.js";
import { layout, layoutWindow, textElement } from "../../test-support/yoga-frames.js";

/*
 * A scrolling sheet in the platform's own sheet bar (`sheet-chrome.ios.tsx`). The bar stands over
 * the content: if the list were set below an opaque bar instead, React Native would still lay it
 * out as tall as the sheet, and its end would hang below the sheet's edge where no scrolling
 * reaches it (as it did on iPhone Duo's smaller screen). So the list is exactly the sheet's
 * size, and its content starts under the bar by the bar's height.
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
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("./pane.js", () => ({ useContentInsets: () => geometry.insets }));
vi.mock("./screen.js", () => ({
  useCenteredContentInsets: (options?: { left?: number; right?: number }) => ({
    paddingLeft: (options?.left ?? 16) + geometry.insets.left,
    paddingRight: (options?.right ?? 16) + geometry.insets.right,
  }),
  useGutter: () => 16,
  useReadingColumn: () => ({ alignSelf: "center", width: "100%" }),
}));
vi.mock("./glass.js", () => ({ GlassSurface: () => null, useLiquidGlass: () => false }));
vi.mock("./symbol.js", () => ({ Symbol: () => null }));

const { SheetBar } = await import("./sheet-bar.js");
const { SheetScroll } = await import("./sheet-scroll.js");
const { SheetChromeContext } = await import("./sheet-chrome-context.js");
const { Text, View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

/** The native bar's height over the sheet's content, as `useHeaderHeight` reports it. */
const barHeight = 56;

async function draw(phone: LayoutPhone, chrome: boolean) {
  geometry.insets = { ...phone.insets, top: 0 };
  Object.assign(layoutWindow, phone.window, { fontScale: 1 });
  const sheet = { height: Math.round(phone.window.height * 0.6), width: phone.window.width };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const scroll = (
    <SheetScroll bar={<SheetBar onClose={() => undefined} title="AI" />}>
      <Text>First row</Text>
      {Array.from({ length: 30 }, (_, index) => (
        <Text key={index}>{`Row ${index}`}</Text>
      ))}
      <Text>Last row</Text>
    </SheetScroll>
  );
  await act(async () =>
    root.render(
      <View style={sheet} testID="sheet">
        {chrome ? (
          <SheetChromeContext value={{ setOptions: () => undefined, top: barHeight }}>
            {scroll}
          </SheetChromeContext>
        ) : (
          scroll
        )}
      </View>,
    ),
  );
  const frames = await layout(container, phone.window);
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  return { container, frames, sheet };
}

describe("a scrolling sheet in the platform's sheet bar", () => {
  for (const phone of layoutPhones)
    it(`is the sheet's own size and starts under the bar on ${phone.name}`, async () => {
      const { container, frames, sheet } = await draw(phone, true);
      const list = frames.frame(container.querySelector('[data-rn="ScrollView"]')!);
      // As tall as the sheet and no taller: the end of the list is the end of the scrolling.
      expect(list.y).toBeCloseTo(0, 0);
      expect(list.height).toBeCloseTo(sheet.height, 0);
      // Nothing of the content is drawn under the bar, and the bar draws nothing in it.
      expect(container.querySelector('[aria-label="Close"]')).toBeNull();
      expect(frames.frame(textElement(container, "First row")).y).toBeGreaterThanOrEqual(barHeight);
    });

  it("draws its own bar at the top of the content where the sheet has none", async () => {
    const { container, frames } = await draw(layoutPhones[0]!, false);
    const closes = container.querySelectorAll('[aria-label="Close"]');
    expect(closes).toHaveLength(1);
    // The content starts just under the drawn bar, not under room kept for a native one.
    const close = frames.frame(closes[0]!);
    const first = frames.frame(textElement(container, "First row")).y;
    expect(first).toBeGreaterThanOrEqual(close.y + close.height);
    expect(first - (close.y + close.height)).toBeLessThan(16);
  });
});
