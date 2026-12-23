// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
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
  reachable,
  textElement,
} from "../../test-support/yoga-frames.js";

/*
 * The sheets that size to what they hold, with the sheets' one bar among it, laid out by React
 * Native's own layout engine on the narrowest phone and beside iPhone Duo's vertical bar, at the
 * default and the largest text size. What can go wrong: the bar is measured apart from the
 * contents, so the sheet runs past the screen's top or its one thing to do is pushed past its
 * edge; the bar covers what it holds; Close is cut below its touch target.
 */

const geometry = vi.hoisted(() => ({
  frame: { height: 0, width: 0 },
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
}));
const navigation = vi.hoisted(() => ({ goBack: vi.fn(), open: vi.fn() }));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-safe-area-context", async () => {
  const { createContext } = await import("react");
  return {
    SafeAreaInsetsContext: createContext(null),
    useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
    useSafeAreaInsets: () => geometry.insets,
  };
});
vi.mock("../ui/vertical-bar.js", () => ({ useVerticalBar: () => false }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: navigation.goBack, isFocused: () => true }),
}));
vi.mock("../ui/glass.js", () => ({ GlassSurface: () => null, useLiquidGlass: () => false }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => geometry.insets }));
vi.mock("../ui/screen.js", () => ({ useGutter: () => 16 }));
vi.mock("../markdown/markdown.js", async () => {
  const { Text } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return { Markdown: (props: { text: string }) => <Text>{props.text}</Text> };
});
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => history),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId: "dep", hostClient: history } }),
}));

vi.mock("../tabs/viewer-open.js", () => ({ useOpenPlace: () => navigation.open }));
vi.mock("../thread/tab-source.js", () => ({
  useTabSource: () => ({ browserProfiles: [], tabs: new Map(openTabs.map((id) => [id, {}])) }),
}));
vi.mock("../thread/place-tile.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    PlaceTile: (props: { size: number }) => (
      <View style={{ height: props.size, width: props.size }} testID="tile" />
    ),
  };
});
const openTabs = ["tab-0", "tab-1", "tab-2", "tab-4", "tab-5", "tab-6", "tab-7"];
const usedPages = Array.from({ length: 8 }, (_, index) => ({
  destination: { kind: "tab", tabId: `tab-${index}` },
  icon: { kind: "site", ref: null, tabId: `tab-${index}`, url: null },
  key: `tab-${index}`,
  site: `console${index}.cloud.google.com`,
  title: `Page ${index} – Opensteer Review Demo – Google Cloud console`,
}));

const versions = [
  "Book the ferry for Saturday morning and send me the times",
  "Book the ferry for Saturday and send me the times",
  "Book the ferry",
];
const { heldConnection } = await import("../../test-support/gate-mocks.js");
const history = {
  connection: heldConnection(),
  getSnapshot: () => ({ user: { id: "usr" } }),
  listMessageRevisions: async () => ({
    hasMore: false,
    revisions: versions.map((text, index) => ({
      author: { kind: "person", name: "Alex", userId: "usr" },
      content: [{ text, type: "text" }],
      createdAt: "2026-11-14T12:00:00.000Z",
      deviceLabel: index === 0 ? null : "Alex's iPhone",
      revision: versions.length - 1 - index,
    })),
  }),
};

const { MessageHistoryScreen } = await import("./message-history.js");
const { ReplyPlacesScreen } = await import("./reply-places.js");
const { ConnectionDetails } = await import("../ui/connection-details.js");
const { SheetBar } = await import("../ui/sheet-bar.js");
const { SheetWindow } = await import("../ui/fit-sheet.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  navigation.goBack.mockReset();
  navigation.open.mockReset();
});

/**
 * The sheet as iOS draws a form sheet that fits its contents at its largest: below the status
 * bar and a 10 pt gap, its content's top inset zero, clipping what it holds.
 */
async function draw(phone: LayoutPhone, fontScale: number, sheet: ReactNode) {
  geometry.insets = { ...phone.insets, top: 0 };
  Object.assign(layoutWindow, phone.window, { fontScale });
  const top = phone.insets.top + 10;
  geometry.frame = { height: phone.window.height - top, width: phone.window.width };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={phone.window}>
        <View
          style={{
            marginTop: top,
            maxHeight: phone.window.height - top,
            overflow: "hidden",
            width: phone.window.width,
          }}
          testID="sheet"
        >
          <SheetWindow.Provider value={{ bottom: 0, top: phone.insets.top }}>
            {sheet}
          </SheetWindow.Provider>
        </View>
      </View>,
    ),
  );
  const frames = await layout(container, phone.window);
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  const closes = container.querySelectorAll('[aria-label="Close"]');
  expect(closes).toHaveLength(1);
  const close = frames.frame(closes[0]!);
  const frame = frames.frame(container.querySelector('[data-testid="sheet"]')!);
  // Close whole, at full size, inside the sheet and clear of the sides' safe area.
  expect(Math.min(close.width, close.height)).toBeGreaterThanOrEqual(44);
  expect(inside(close, frame), "Close is past the sheet's edge").toBe(true);
  expect(close.x + close.width).toBeLessThanOrEqual(phone.window.width - phone.insets.right + 0.5);
  return { close, container, frames, frame };
}

describe("the edit history sheet", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`fits its bar and its versions on ${phone.name} at text size ${fontScale}`, async () => {
        const { close, container, frames, frame } = await draw(
          phone,
          fontScale,
          <MessageHistoryScreen
            route={{ params: { deploymentId: "dep", messageId: "msg", threadId: "thr" } } as never}
          />,
        );
        expect(container.textContent).toContain("3 versions");
        // The sheet is never taller than the screen below the status bar; the versions scroll.
        expect(frame.height).toBeLessThanOrEqual(phone.window.height - phone.insets.top - 10);
        for (const words of versions) {
          const text = textElement(container, words);
          expect(reachable(frames, text, phone.window), `"${words}" can't be reached`).toBe(true);
          expect(overlaps(frames.frame(text), close), "Close covers a version").toBe(false);
        }
        act(() => container.querySelector<HTMLElement>('[aria-label="Close"]')!.click());
        expect(navigation.goBack).toHaveBeenCalledOnce();
      });
});

describe("the sheet of what a reply used", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      for (const count of [2, 8])
        it(`keeps ${count} pages whole and in reach on ${phone.name} at text size ${fontScale}`, async () => {
          const places = usedPages.slice(0, count);
          const { close, container, frames, frame } = await draw(
            phone,
            fontScale,
            <ReplyPlacesScreen
              route={{ params: { deploymentId: "dep", places, threadId: "thr" } } as never}
            />,
          );
          expect(frame.height).toBeLessThanOrEqual(phone.window.height - phone.insets.top - 10);
          const rows = places.map(({ title }) =>
            container.querySelector<HTMLElement>(`[aria-label^="${title}"]`)!,
          );
          const tiles = [...container.querySelectorAll('[data-testid="tile"]')];
          for (const [index, row] of rows.entries()) {
            const { height, width, x } = frames.frame(row);
            expect(height).toBeGreaterThanOrEqual(44);
            expect(x + width).toBeLessThanOrEqual(phone.window.width - phone.insets.right + 0.5);
            expect(reachable(frames, row, phone.window), `row ${index} can't be reached`).toBe(
              true,
            );
            expect(inside(frames.frame(tiles[index]!), frames.frame(row))).toBe(true);
            // The bar's title and every icon stand on one edge.
            expect(frames.frame(tiles[index]!).x).toBeCloseTo(
              frames.frame(textElement(container, "Pages")).x,
              0,
            );
          }
          expect(overlaps(frames.frame(rows[0]!), close), "Close covers a page").toBe(false);
          act(() => rows[1]!.click());
          expect(navigation.open).toHaveBeenCalledExactlyOnceWith(places[1]!.destination);
          // The fourth has closed since: it stays, says so, and opens nothing.
          if (count === 8) {
            expect(rows[3]!.getAttribute("aria-label")).toMatch(/, closed$/u);
            act(() => rows[3]!.click());
            expect(navigation.open).toHaveBeenCalledOnce();
          }
        });
});

describe("the connection sheet", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`keeps its bar and its way on in the sheet on ${phone.name} at text size ${fontScale}`, async () => {
        const { close, container, frames, frame } = await draw(
          phone,
          fontScale,
          <ConnectionDetails
            action={{ label: "Reconnect", onPress: () => undefined }}
            bar={<SheetBar onClose={navigation.goBack} title="Connection" />}
            explanation="Your phone can’t reach Studio Mac mini. Messages you send wait here and go when it’s back."
            mark={<View style={{ height: 28, width: 28 }} />}
            meta="Last connected 9:41 · over the internet"
            name="Studio Mac mini"
            others={[
              { key: "a", name: "Office", onPress: () => undefined, state: "Reconnecting…" },
              { key: "b", name: "Cloud Computer", onPress: () => undefined, state: "Offline" },
            ]}
            state="Reconnecting…"
          />,
        );
        const reconnect = container.querySelector('[aria-label="Reconnect"]')!;
        // Measured with the bar: the one thing to do stays in the sheet, under the words.
        expect(inside(frames.frame(reconnect), frame), "Reconnect is past the sheet's edge").toBe(
          true,
        );
        expect(reachable(frames, reconnect, phone.window), "Reconnect").toBe(true);
        const name = textElement(container, "Studio Mac mini");
        expect(overlaps(frames.frame(name), close), "Close covers the name").toBe(false);
        expect(reachable(frames, name, phone.window)).toBe(true);
      });
});
