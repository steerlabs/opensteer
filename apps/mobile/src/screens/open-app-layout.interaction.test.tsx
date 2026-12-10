// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginItemKey } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import {
  layoutPanes,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import { layout, layoutWindow, type Frames, type Rect } from "../../test-support/yoga-frames.js";

/*
 * New tab, laid out by React Native's own layout engine on the common phones, beside iPhone
 * Duo's vertical bar, unfolded and in a tablet's pane, at the default and the largest text size.
 * What can go wrong:
 * - the headings, the first shelf name, the profile line, the field's words and a row's first
 *   icon start on different edges, so the sheet reads as pieces rather than one column;
 * - a full row of icons doesn't end where it started, mirrored;
 * - a row holds other than as many tiles as stand at least twice their body apart with room for
 *   each name, so a wide pane stretches its gaps rather than taking more tiles;
 * - a tile, its picture now small, is smaller than a finger;
 * - a Mac app's icon, which carries its own margin, reads larger or smaller than the others;
 * - a one-line name and a two-line name put their tiles' second lines at different heights;
 * - a name breaks inside a word, or runs into its neighbour's;
 * - a shelf name is cut, or a tab is smaller than a finger.
 */

const geometry = vi.hoisted(() => ({
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  host: null as unknown,
}));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReanimated;
  return {
    ...base,
    withDelay: (_delay: number, value: unknown) => value,
    withSpring: (value: unknown) => value,
  };
});
vi.mock("react-native-keyboard-controller", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    KeyboardAvoidingView: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style}>{props.children}</View>
    ),
  };
});
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: () => ({}) },
  useNavigation: () => ({
    dispatch: () => undefined,
    goBack: () => undefined,
    isFocused: () => true,
  }),
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId: "deployment", hostClient: geometry.host } }),
}));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => geometry.insets }));
vi.mock("../ui/keyboard.js", () => ({ useKeyboardVisible: () => false }));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock("../computers/app-mark.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    AppMark: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 32, width: props.size ?? 32 }} />
    ),
  };
});
// Every Mac has lent its apps' icons, so each is drawn as its own artwork.
vi.mock("@opensteer/client/react", async (actual) => ({
  ...(await actual<typeof import("@opensteer/client/react")>()),
  useAppIcon: () => "iVBORw0KGgo=",
}));
vi.mock("../thread/shelf/place-mark.js", () => ({ PlaceMark: () => null }));
vi.mock("../thread/composer-menu.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    NativeMenu: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style}>{props.children}</View>
    ),
  };
});
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: { readonly children?: ReactNode }) => props.children,
}));
vi.mock("../ui/glass.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    GlassSurface: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style} testID="glass">
        {props.children}
      </View>
    ),
    useLiquidGlass: () => false,
  };
});
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  notificationAsync: async () => undefined,
}));

// The sheet's bar is `sheet-bar`'s to lay out; here it is a bar of its height.
vi.mock("../ui/sheet-bar.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return { SheetBar: () => <View style={{ height: 56 }} /> };
});
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null }));
vi.mock("../computers/phone-display-native.js", () => ({
  macWindowVideoSupported: () => true,
  nativeMediaSurfaceView: () => null,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("react-native-webview", () => ({ WebView: () => null }));

const { OpenAppScreen } = await import("./open-app.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
let live: MockHostClient | null = null;
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  live?.dispose();
  live = null;
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const largePhone: LayoutPhone = {
  name: "a 6.9-inch phone",
  window: { height: 932, width: 430 },
  header: 0,
  insets: { bottom: 34, left: 0, right: 0, top: 0 },
};
const panes: readonly LayoutPhone[] = [...layoutPanes, largePhone];
const pane = (name: string) => panes.find((each) => each.name === name)!;

/** New tab as a sheet over a pane: the pane's width, its own top under the sheet's grabber. */
async function newTab(
  phone: LayoutPhone,
  fontScale: number,
): Promise<{ readonly container: HTMLElement; readonly frames: Frames }> {
  geometry.insets = { ...phone.insets, top: 0 };
  Object.assign(layoutWindow, phone.window, { fontScale });
  const host = new MockHostClient({ latencyMs: 0 });
  live = host;
  geometry.host = host;
  await host.load();
  const real = host.getSnapshot();
  const snapshot = { ...real, deploymentId: "deployment" };
  vi.spyOn(host, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(host, "listComputerAppWindows").mockResolvedValue([]);
  const plugins = await host.rpc["plugins.installed.list"]({ hasPage: true });
  const trip = plugins.ok
    ? plugins.data.plugins?.find((plugin) => plugin.name === "Trip budget")
    : undefined;
  // One pin, so Pinned stands over the library.
  host.browserPreferences.pinnedItems = trip ? [pluginItemKey(trip.id)] : [];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  await act(async () =>
    root.render(
      <View style={{ height: phone.window.height, width: phone.window.width }}>
        <OpenAppScreen route={{ params: { deploymentId: "deployment" } }} />
      </View>,
    ),
  );
  // The apps and the person's own apps arrive.
  await vi.waitFor(
    () => {
      for (const shelf of ["apps", "computers"])
        if (!container.querySelector(`[data-testid="new-tab-shelf:${shelf}"]`))
          throw new Error(`No ${shelf} shelf yet`);
    },
    { timeout: 2_000 },
  );
  return { container, frames: await layout(container, phone.window) };
}

function all(container: Element, selector: string): Element[] {
  return [...container.querySelectorAll(selector)];
}
function one(container: Element, selector: string): Element {
  const found = container.querySelector(selector);
  if (!found) throw new Error(`No ${selector}: ${container.textContent ?? ""}`);
  return found;
}
const firstText = (element: Element): Element => one(element, '[data-rn="Text"]');
const right = (rect: Rect): number => rect.x + rect.width;

/** The icons of a grid's first row, in order. */
function firstRow(frames: Frames, grid: Element): Rect[] {
  const icons = all(grid, '[data-testid="new-tab-tile-icon"]').map((icon) => frames.frame(icon));
  return icons.filter((icon) => Math.abs(icon.y - icons[0]!.y) < 0.5);
}

const phones = ["a 4.7-inch phone", "a 6.1-inch phone", "a 6.9-inch phone"];

describe("New tab's one edge", () => {
  for (const name of [...phones, "iPhone Duo beside its vertical bar", "iPhone Duo unfolded"])
    for (const fontScale of layoutTextSizes)
      it(`starts the heading, the first shelf, the first icon, the profile line and the field's words on one edge, and ends a full row mirrored, on ${name} at text size ${fontScale}`, async () => {
        const phone = pane(name);
        const { container, frames } = await newTab(phone, fontScale);
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        const field = one(container, '[data-testid="new-tab-field"]');
        // The field's magnifier: the first thing in the field, where its words begin.
        const glass = field.parentElement!;
        const edge = frames.frame(glass.children[0]!).x;
        const sheetLeft = phone.insets.left;
        const sheetRight = phone.window.width - phone.insets.right;
        expect(edge).toBeCloseTo(sheetLeft + 28, 1);
        const pinned = one(container, '[data-testid="new-tab-pinned"]');
        expect(
          frames.frame(firstText(one(pinned, '[data-testid="new-tab-heading"]'))).x,
        ).toBeCloseTo(edge, 1);
        expect(
          frames.frame(firstText(one(container, '[data-testid^="new-tab-shelf:"]'))).x,
        ).toBeCloseTo(edge, 1);
        expect(
          frames.frame(firstText(one(container, '[data-testid="new-tab-browse-with"]'))).x,
        ).toBeCloseTo(edge, 1);
        // The library's grid: the Recent shelf, under the shelf names.
        const grids = all(container, '[data-testid="new-tab-grid"]');
        for (const grid of grids) {
          const row = firstRow(frames, grid);
          expect(row[0]!.x).toBeCloseTo(edge, 1);
        }
        // A full row ends where the field's words would end, mirrored. Apps is the shelf with
        // the most tiles: the person's own apps and All apps.
        await act(async () =>
          (one(container, '[data-testid="new-tab-shelf:apps"]') as HTMLElement).click(),
        );
        const settled = await layout(container, phone.window);
        const apps = all(container, '[data-testid="new-tab-grid"]').at(-1)!;
        const row = firstRow(settled, apps);
        expect(row.length).toBeGreaterThanOrEqual(3);
        const full = all(apps, '[data-testid="new-tab-tile-icon"]').length > row.length;
        if (full) expect(right(row.at(-1)!)).toBeCloseTo(sheetRight - 28, 0);
        expect(
          sheetRight - right(settled.frame(glass.children[glass.children.length - 1]!)),
        ).toBeGreaterThan(0);
      });
});

describe("New tab's tiles", () => {
  for (const [name, across] of [
    ["the smallest phone", 4],
    ["a 4.7-inch phone", 4],
    ["a 6.1-inch phone", 5],
    ["a 6.3-inch phone", 5],
    ["a 6.9-inch phone", 5],
    ["iPhone Duo beside its vertical bar", 5],
    ["iPhone Duo unfolded", 9],
    ["a tablet's pane beside its sidebar", 11],
  ] as const)
    it(`stands ${across} across, at least twice the body apart, each a finger's size, on ${name}`, async () => {
      const phone = pane(name);
      const { container } = await newTab(phone, 1);
      await act(async () =>
        (one(container, '[data-testid="new-tab-shelf:apps"]') as HTMLElement).click(),
      );
      const settled = await layout(container, phone.window);
      const grid = all(container, '[data-testid="new-tab-grid"]').at(-1)!;
      const row = firstRow(settled, grid);
      const body = row[0]!.width;
      expect(body).toBe(36);
      const pitch = row[1]!.x - row[0]!.x;
      // How many bodies fit between the shared edges at that pitch.
      const inner = phone.window.width - phone.insets.left - phone.insets.right - 2 * 28;
      expect(Math.round((inner - body) / pitch) + 1).toBe(across);
      expect(pitch / body).toBeGreaterThanOrEqual(2 - 0.01);
      expect(pitch / body).toBeLessThanOrEqual(2.7);
      // However small the picture, each tile is at least 44 points each way.
      for (const tile of all(
        grid,
        '[data-testid^="new-tab-tile:"], [data-testid^="new-tab-quiet:"]',
      )) {
        const frame = settled.frame(tile);
        expect(frame.width).toBeGreaterThanOrEqual(44);
        expect(frame.height).toBeGreaterThanOrEqual(44);
      }
    });

  it("centres a Mac app's larger canvas on the same body as an Opensteer app's cover", async () => {
    const phone = pane("a 6.1-inch phone");
    const { container } = await newTab(phone, 1);
    await act(async () =>
      (one(container, '[data-testid="new-tab-shelf:computers"]') as HTMLElement).click(),
    );
    let frames = await layout(container, phone.window);
    const canvas = one(container, '[data-testid="new-tab-mac-canvas"]');
    const macBody = canvas.closest('[data-testid="new-tab-tile-icon"]')!;
    const canvasFrame = frames.frame(canvas);
    const macFrame = frames.frame(macBody);
    expect(canvasFrame.width).toBe(44);
    expect(macFrame.width).toBe(36);
    expect(macFrame.height).toBe(36);
    // Reaching past the body evenly on every side.
    expect(canvasFrame.x + canvasFrame.width / 2).toBeCloseTo(macFrame.x + macFrame.width / 2, 1);
    expect(canvasFrame.y + canvasFrame.height / 2).toBeCloseTo(macFrame.y + macFrame.height / 2, 1);
    // An Opensteer app's cover is that body exactly, on the same edge.
    await act(async () =>
      (one(container, '[data-testid="new-tab-shelf:apps"]') as HTMLElement).click(),
    );
    frames = await layout(container, phone.window);
    const cover = frames.frame(
      one(
        all(container, '[data-testid="new-tab-grid"]').at(-1)!,
        '[data-testid="new-tab-tile-icon"]',
      ),
    );
    expect(cover.width).toBe(36);
    expect(cover.height).toBe(36);
    expect(cover.x).toBeCloseTo(macFrame.x, 1);
  });

  for (const name of [...phones, "the smallest phone"])
    for (const fontScale of layoutTextSizes)
      it(`keeps one- and two-line names level, whole, and clear of each other on ${name} at text size ${fontScale}`, async () => {
        const phone = pane(name);
        const { container, frames } = await newTab(phone, fontScale);
        // Recent mixes a one-line name (Pixel 7) with a two-line one (Inventory sync).
        const tiles = all(container, '[data-testid^="new-tab-tile:"]').filter(
          (tile) => !tile.closest('[data-testid="new-tab-pinned"]'),
        );
        expect(tiles.length).toBeGreaterThanOrEqual(3);
        const texts = tiles.map((tile) => all(tile, '[data-rn="Text"]'));
        const lines = texts.map(([name]) => Math.round(frames.frame(name!).height));
        // At the default size a row mixes a one-line name and a two-line one.
        if (fontScale === 1)
          expect(new Set(lines).size, "no row mixes one- and two-line names").toBeGreaterThan(1);
        const rowY = frames.frame(tiles[0]!).y;
        const sameRow = tiles.filter((tile) => Math.abs(frames.frame(tile).y - rowY) < 0.5);
        const second = sameRow.map((tile) => frames.frame(all(tile, '[data-rn="Text"]')[1]!).y);
        // Where each lives, on one line across the row whatever the name above it.
        for (const y of second) expect(y).toBeCloseTo(second[0]!, 1);
        for (const [name] of texts) {
          expect(frames.broken(name!), name!.textContent ?? "").toEqual([]);
          expect(frames.cut(name!), name!.textContent ?? "").toBe(false);
        }
        // Each name's room stays 12 points clear of the next one's, to the point.
        const rooms = sameRow.map((tile) =>
          frames.frame(all(tile, '[data-rn="Text"]')[0]!.parentElement!.parentElement!),
        );
        for (let at = 1; at < rooms.length; at += 1)
          expect(rooms[at]!.x - right(rooms[at - 1]!)).toBeGreaterThanOrEqual(12 - 1);
      });
});

describe("New tab's shelf names and foot", () => {
  for (const name of [...phones, "the smallest phone", "iPhone Duo beside its vertical bar"])
    for (const fontScale of layoutTextSizes)
      it(`keeps every shelf name whole and a finger tall, and the profile line over the field, on ${name} at text size ${fontScale}`, async () => {
        const phone = pane(name);
        const { container, frames } = await newTab(phone, fontScale);
        const tabs = all(container, '[data-testid^="new-tab-shelf:"]');
        expect(tabs.map((tab) => tab.getAttribute("aria-label"))).toEqual([
          "Recent",
          "Apps",
          "Computers",
          "Phones",
        ]);
        for (const tab of tabs) {
          expect(frames.frame(tab).height).toBeGreaterThanOrEqual(44 - 0.5);
          expect(frames.cut(firstText(tab))).toBe(false);
        }
        const withLine = frames.frame(one(container, '[data-testid="new-tab-browse-with"]'));
        const field = frames.frame(one(container, '[data-testid="new-tab-field"]').parentElement!);
        expect(withLine.y + withLine.height).toBeLessThanOrEqual(field.y + 0.5);
        expect(withLine.height).toBeGreaterThanOrEqual(44 - 0.5);
        expect(field.y + field.height).toBeLessThanOrEqual(phone.window.height);
        // The heading and the shelf names stand 20 over their tiles.
        const pinned = one(container, '[data-testid="new-tab-pinned"]');
        const heading = frames.frame(one(pinned, '[data-testid="new-tab-heading"]'));
        const pinnedIcon = frames.frame(one(pinned, '[data-testid="new-tab-tile-icon"]'));
        expect(pinnedIcon.y - (heading.y + heading.height)).toBeCloseTo(20, 1);
        const shelfRow = frames.frame(one(container, '[data-testid="new-tab-shelves"]'));
        const grid = all(container, '[data-testid="new-tab-grid"]').at(-1)!;
        const icon = frames.frame(one(grid, '[data-testid="new-tab-tile-icon"]'));
        expect(icon.y - (shelfRow.y + shelfRow.height)).toBeCloseTo(20, 1);
      });
});
