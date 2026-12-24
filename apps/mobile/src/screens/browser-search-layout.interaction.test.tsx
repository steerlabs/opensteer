// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  approvedAppItemKey,
  computerPlaceKey,
  phonesPlaceKey,
  pluginItemKey,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { deriveCenteredColumnMargin, deriveLayout } from "../layout.js";
import {
  layoutPanes,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import {
  layout,
  layoutWindow,
  readingColumn,
  textFaults,
  type Frames,
  type Rect,
} from "../../test-support/yoga-frames.js";

/*
 * Search, laid out by React Native's own layout engine on the common phones, beside iPhone Duo's
 * vertical bar, unfolded and in a tablet's pane, at the default and the largest text size.
 * What can go wrong:
 * - the field and Close leave the window, touch, or stop short of iPhone Duo's own width;
 * - what was typed is not the first row, or results run under the time and battery;
 * - the headings, the first place's chip, the chosen place's name and a row's first icon start on
 *   different edges, so the start page reads as pieces rather than one column;
 * - the line of places stops short of the sheet's sides, so chips scrolled aside cut off midway;
 * - a full row of icons doesn't end where it started, mirrored;
 * - a row holds other than as many tiles as stand at least twice their body apart with room for
 *   each name, so a wide pane stretches its gaps rather than taking more tiles;
 * - a tile, its picture now small, is smaller than a finger;
 * - a Mac app's icon, which carries its own margin, reads larger or smaller than the others;
 * - a one-line name and a two-line name put their tiles' second lines at different heights;
 * - a name breaks inside a word, or runs into its neighbour's;
 * - a section name is cut, or a tab or the place's own action is smaller than a finger.
 */

const geometry = vi.hoisted(() => ({
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  host: null as unknown,
  change: null as ((text: string) => void) | null,
}));

vi.mock("react-native", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    ...base,
    TextInput: (props: Record<string, unknown>) => {
      geometry.change = props["onChangeText"] as (text: string) => void;
      return base.TextInput(props);
    },
  };
});
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/yoga-frames.js")).layoutReanimated;
  return {
    ...base,
    // Read as the UI thread would: the styles of this frame.
    useAnimatedStyle: (run: () => object) => run(),
    withDelay: (_delay: number, value: unknown) => value,
    withSpring: (value: unknown) => value,
  };
});
vi.mock("react-native-keyboard-controller", () => ({
  useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaFrame: () => ({ ...layoutWindow, x: 0, y: 0 }),
}));
vi.mock("../ui/native-layout.js", () => ({
  deriveComposerBottomInset: (safe: number) => Math.max(safe, 8),
  useDuoBottomBarInset: () => null,
}));
vi.mock("../ui/vertical-bar.js", () => ({
  useVerticalBar: () => geometry.insets.left !== geometry.insets.right,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: () => ({}) },
  useIsFocused: () => true,
  useNavigation: () => ({
    dispatch: () => undefined,
    goBack: () => undefined,
    isFocused: () => true,
  }),
}));
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => geometry.host),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId: "deployment", hostClient: geometry.host } }),
}));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => geometry.insets,
  useTopBand: () => ({ inBand: false, rowTop: geometry.insets.top, under: geometry.insets.top }),
}));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock(
  "expo-image",
  async () => (await import("../../test-support/tab-screen-mocks.js")).expoImage,
);
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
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
  selectionAsync: async () => undefined,
}));

vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null }));
vi.mock("../computers/phone-display-native.js", () => ({
  macWindowVideoSupported: () => true,
  nativeMediaSurfaceView: () => null,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("react-native-webview", () => ({ WebView: () => null }));

const { BrowserSearchScreen } = await import("./browser-search.js");
const { bottomBarHeight } = await import("../shell/bottom-bar-metrics.js");
const { layoutReactNative } = await import("../../test-support/yoga-frames.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
let live: MockHostClient | null = null;
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  live?.dispose();
  live = null;
  document.body.replaceChildren();
  geometry.change = null;
  layoutWindow.fontScale = 1;
  layoutReactNative.I18nManager.isRTL = false;
});

const largePhone: LayoutPhone = {
  name: "a 6.9-inch phone",
  window: { height: 932, width: 430 },
  header: 0,
  insets: { bottom: 34, left: 0, right: 0, top: 0 },
};
const panes: readonly LayoutPhone[] = [...layoutPanes, largePhone];
const pane = (name: string) => panes.find((each) => each.name === name)!;

/**
 * Search over a pane, below the pane's top inset. It opens on the person's own apps, or on `place`
 * (a name: "Mac mini", "Phones") as if chosen last time.
 */
async function newTab(
  phone: LayoutPhone,
  fontScale: number,
  place?: string,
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
  host.browserPreferences.lastStartPagePlace =
    place === undefined
      ? null
      : place === "Phones"
        ? phonesPlaceKey
        : computerPlaceKey(real.machines.find((machine) => machine.name === place)!.id);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  await act(async () =>
    root.render(
      <View style={{ height: phone.window.height, width: phone.window.width }}>
        <BrowserSearchScreen route={{ params: { deploymentId: "deployment" } }} />
      </View>,
    ),
  );
  // The apps and the person's own apps arrive, and the chosen place shows what it holds, or why
  // it can't.
  await vi.waitFor(
    () => {
      if (
        !container.querySelector(
          '[data-testid="new-tab-place-panel"] :is([data-testid="new-tab-grid"], [data-testid="new-tab-place-notice"])',
        )
      )
        throw new Error("No place's apps yet");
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
const bottom = (rect: Rect): number => rect.y + rect.height;
/** The column results stand in: a pane's own width, centred once it is wider than reads well. */
function column(phone: LayoutPhone): { readonly left: number; readonly right: number } {
  const { height, width } = phone.window;
  const usable = width - phone.insets.left - phone.insets.right;
  const { readingWidth } = deriveLayout(width, height, { insets: phone.insets });
  const margin = deriveCenteredColumnMargin({
    maxContentWidth: readingWidth,
    viewportWidth: usable,
  });
  return { left: phone.insets.left + margin, right: width - phone.insets.right - margin };
}

/** The icons of a grid's first row, in order. */
function firstRow(frames: Frames, grid: Element): Rect[] {
  const icons = all(grid, '[data-testid="new-tab-tile-icon"]').map((icon) => frames.frame(icon));
  return icons.filter((icon) => Math.abs(icon.y - icons[0]!.y) < 0.5);
}

/** The chosen place's own grid. */
const placeGrid = (container: Element): Element =>
  one(container, '[data-testid="new-tab-place-panel"] [data-testid="new-tab-grid"]');

const phones = ["a 4.7-inch phone", "a 6.1-inch phone", "a 6.9-inch phone"];

describe("the start page's one edge", () => {
  for (const name of [...phones, "iPhone Duo beside its vertical bar", "iPhone Duo unfolded"])
    for (const fontScale of layoutTextSizes)
      it(`starts every section's name and its first icon on one edge, and ends the profile and a full row mirrored, on ${name} at text size ${fontScale}`, async () => {
        const phone = pane(name);
        const { container, frames } = await newTab(phone, fontScale);
        expect(frames.settled, "the layout never comes to rest").toBe(true);
        const { left: sheetLeft, right: sheetRight } = column(phone);
        const edge = sheetLeft + 28;
        // Pinned, Recent, and the places, one under the next.
        const headings = all(container, '[data-testid="new-tab-heading"]');
        expect(headings.map((heading) => heading.textContent)).toEqual([
          "Favorites",
          "Recent",
          "Apps and devices",
        ]);
        for (const heading of headings)
          expect(frames.frame(firstText(heading)).x).toBeCloseTo(edge, 1);
        // The places' line reaches the screen's sides, so a chip scrolled aside slides out of
        // sight there; its first chip starts on the edge.
        const line = frames.frame(one(container, '[data-testid="new-tab-place-line"]'));
        expect(line.x).toBeCloseTo(sheetLeft, 1);
        expect(right(line)).toBeCloseTo(sheetRight, 1);
        const chips = all(container, '[data-testid^="new-tab-place:"]').map((chip) =>
          frames.frame(chip),
        );
        expect(chips[0]!.x).toBeCloseTo(edge, 1);
        for (const chip of chips) expect(chip.y).toBeCloseTo(chips[0]!.y, 1);
        // How many the chosen place holds on the edge too, and its way on ending where a full row
        // does.
        const panel = one(container, '[data-testid="new-tab-place-panel"]');
        expect(frames.frame(firstText(panel)).x).toBeCloseTo(edge, 1);
        const action = one(panel, '[data-testid="new-tab-place-action"]');
        expect(right(frames.frame(firstText(action)))).toBeLessThanOrEqual(sheetRight - 28 + 0.5);
        expect(right(frames.frame(action))).toBeLessThanOrEqual(sheetRight - 16 + 0.5);
        // The profile stands at the end of the first heading's own line.
        const profile = frames.frame(one(container, '[data-testid="search-browse-with"]'));
        const first = frames.frame(headings[0]!);
        expect(right(profile)).toBeCloseTo(sheetRight - 28, 1);
        expect(profile.height).toBeGreaterThanOrEqual(44);
        expect(right(first)).toBeLessThanOrEqual(profile.x);
        expect(
          Math.abs(first.y + first.height / 2 - (profile.y + profile.height / 2)),
        ).toBeLessThanOrEqual(1);
        for (const grid of all(container, '[data-testid="new-tab-grid"]'))
          expect(firstRow(frames, grid)[0]!.x).toBeCloseTo(edge, 1);
        // A full row ends on the edge mirrored: the person's own apps fill one on a phone.
        const apps = placeGrid(container);
        const row = firstRow(frames, apps);
        expect(row.length).toBeGreaterThanOrEqual(3);
        const full = all(apps, '[data-testid="new-tab-tile-icon"]').length > row.length;
        if (full) expect(right(row.at(-1)!)).toBeCloseTo(sheetRight - 28, 0);
      });
});

describe("the start page's tiles", () => {
  for (const [name, across] of [
    ["the smallest phone", 3],
    ["a 4.7-inch phone", 4],
    ["a 6.1-inch phone", 4],
    ["a 6.3-inch phone", 4],
    ["a 6.9-inch phone", 4],
    ["iPhone Duo beside its vertical bar", 4],
    ["iPhone Duo unfolded", 8],
    ["a tablet's pane beside its sidebar", 10],
  ] as const)
    it(`stands ${across} across, with room for larger icons and labels, each a finger's size, on ${name}`, async () => {
      const phone = pane(name);
      const { container, frames } = await newTab(phone, 1);
      const grid = placeGrid(container);
      const row = firstRow(frames, grid);
      const body = row[0]!.width;
      expect(body).toBe(48);
      const pitch = row[1]!.x - row[0]!.x;
      // How many bodies fit between the shared edges at that pitch.
      const inner = column(phone).right - column(phone).left - 2 * 28;
      expect(Math.round((inner - body) / pitch) + 1).toBe(across);
      expect(pitch / body).toBeGreaterThanOrEqual(1.75 - 0.01);
      expect(pitch / body).toBeLessThanOrEqual(2.3);
      // However small the picture, each tile is at least 44 points each way, and so is the
      // chosen place's way on.
      for (const tile of all(grid, '[data-testid^="new-tab-tile:"]')) {
        const frame = frames.frame(tile);
        expect(frame.width).toBeGreaterThanOrEqual(44);
        expect(frame.height).toBeGreaterThanOrEqual(44);
      }
      const head = one(container, '[data-testid="new-tab-place-action"]').parentElement!;
      expect(frames.frame(head).height).toBeGreaterThanOrEqual(44);
    });

  it("centres a Mac app's larger canvas on the same body as an Opensteer app's cover", async () => {
    const phone = pane("a 6.1-inch phone");
    const { container, frames } = await newTab(phone, 1, "Mac mini");
    const canvas = one(placeGrid(container), '[data-testid="new-tab-mac-canvas"]');
    const macBody = canvas.closest('[data-testid="new-tab-tile-icon"]')!;
    const canvasFrame = frames.frame(canvas);
    const macFrame = frames.frame(macBody);
    expect(canvasFrame.width).toBe(58);
    expect(macFrame.width).toBe(48);
    expect(macFrame.height).toBe(48);
    // Reaching past the body evenly on every side.
    expect(canvasFrame.x + canvasFrame.width / 2).toBeCloseTo(macFrame.x + macFrame.width / 2, 1);
    expect(canvasFrame.y + canvasFrame.height / 2).toBeCloseTo(macFrame.y + macFrame.height / 2, 1);
    // An Opensteer app's cover is that body exactly, on the same edge.
    const cover = frames.frame(
      one(one(container, '[data-testid="new-tab-pinned"]'), '[data-testid="new-tab-tile-icon"]'),
    );
    expect(cover.width).toBe(48);
    expect(cover.height).toBe(48);
    expect(cover.x).toBeCloseTo(macFrame.x, 1);
  });

  for (const name of [...phones, "the smallest phone"])
    for (const fontScale of layoutTextSizes)
      it(`keeps names within two lines, level across each row and clear of the next, on ${name} at text size ${fontScale}`, async () => {
        const phone = pane(name);
        const { container, frames } = await newTab(phone, fontScale, "Phones");
        const line = 16 * Math.min(fontScale, 1.35);
        for (const grid of all(container, '[data-testid="new-tab-grid"]')) {
          const tiles = all(grid, '[data-testid^="new-tab-tile:"]');
          if (tiles.length === 0) continue;
          const rowY = frames.frame(tiles[0]!).y;
          const sameRow = tiles.filter((tile) => Math.abs(frames.frame(tile).y - rowY) < 0.5);
          const names = sameRow.map((tile) => all(tile, '[data-rn="Text"]')[0]!);
          for (const each of names) {
            expect(frames.frame(each).height).toBeLessThanOrEqual(2 * line + 1);
            expect(frames.frame(each).y).toBeCloseTo(frames.frame(names[0]!).y, 1);
          }
          // Each name's room stays clear of the next one's.
          const rooms = names.map((each) => frames.frame(each.parentElement!.parentElement!));
          for (let at = 1; at < rooms.length; at += 1)
            expect(rooms[at]!.x - right(rooms[at - 1]!)).toBeGreaterThanOrEqual(6 - 1);
        }
        // A short name is whole at every text size.
        const pixel = all(container, '[data-testid^="new-tab-tile:"]').find(
          (tile) => all(tile, '[data-rn="Text"]')[0]?.textContent === "Pixel 7",
        )!;
        expect(frames.cut(all(pixel, '[data-rn="Text"]')[0]!)).toBe(false);
      });

  it("uses the second line for long app names on a four-column phone", async () => {
    const { container, frames } = await newTab(pane("a 4.7-inch phone"), 1);
    const name = all(placeGrid(container), '[data-rn="Text"]').find(
      (node) => node.textContent === "Inventory sync",
    )!;
    expect(frames.frame(name).height).toBeGreaterThan(16);
    expect(frames.cut(name)).toBe(false);
  });

  it("keeps a line for where things live only in a row where something says it", async () => {
    // A 4.7-inch phone stands four across: a row of the person's own apps, which live here, and
    // a row with a Mac app, which says its computer.
    const phone = pane("a 4.7-inch phone");
    const { container } = await newTab(phone, 1);
    const own = all(placeGrid(container), '[data-testid^="new-tab-tile:"]').map((tile) =>
      tile.getAttribute("data-testid")!.slice("new-tab-tile:".length),
    );
    const mac = (await live!.listApprovedComputerApps()).find((app) => app.target.kind === "app")!;
    expect(own.length).toBeGreaterThanOrEqual(4);
    await act(async () => {
      live!.browserPreferences.pinnedItems = [...own.slice(0, 4), approvedAppItemKey(mac)];
    });
    const frames = await layout(container, phone.window);
    const pinned = all(
      one(container, '[data-testid="new-tab-pinned"]'),
      '[data-testid^="new-tab-tile:"]',
    );
    expect(pinned).toHaveLength(5);
    // Its words only: an app without a picture draws its initials inside its icon.
    const says = (tile: Element) =>
      all(tile, '[data-rn="Text"]').filter(
        (text) => !text.closest('[data-testid="new-tab-tile-icon"]'),
      ).length > 1;
    const [first, second] = [pinned.slice(0, 4), pinned.slice(4)];
    // Four in the first row, none saying where; the Mac app alone in the next, saying it.
    for (const tile of first) {
      expect(frames.frame(tile).y).toBeCloseTo(frames.frame(first[0]!).y, 1);
      expect(says(tile)).toBe(false);
    }
    expect(frames.frame(second[0]!).y).toBeGreaterThan(frames.frame(first[0]!).y);
    expect(says(second[0]!)).toBe(true);
    expect(frames.frame(second[0]!).height).toBeGreaterThan(frames.frame(first[0]!).height);
  });
});

describe("a computer that can't show its apps", () => {
  for (const name of [...phones, "the smallest phone"])
    for (const fontScale of layoutTextSizes)
      it(`says why in one card on the gutters, its sign on the chips' edge and its words whole, on ${name} at text size ${fontScale}`, async () => {
        const phone = pane(name);
        const { container, frames } = await newTab(phone, fontScale, "Alex's MacBook Pro");
        const gutter = phone.insets.left + 16;
        const edge = gutter + 12;
        const sheetRight = phone.window.width - phone.insets.right;
        const notice = one(container, '[data-testid="new-tab-place-notice"]');
        const card = frames.frame(notice);
        // A card on the screen's gutters, a finger tall at least.
        expect(card.x).toBeCloseTo(gutter, 1);
        expect(card.x + card.width).toBeCloseTo(sheetRight - 16, 1);
        expect(card.height).toBeGreaterThanOrEqual(44);
        // Its sign on the chips' own edge, where the tiles' icons stand.
        const sign = frames.frame(one(notice, '[data-testid="new-tab-notice-sign"]'));
        expect(sign.x).toBeCloseTo(edge, 1);
        const chip = frames.frame(one(container, '[data-testid^="new-tab-place:"]'));
        expect(card.y).toBeGreaterThanOrEqual(chip.y + chip.height);
        const words = one(notice, '[data-testid="new-tab-notice-words"]');
        const box = frames.frame(words);
        expect(words.textContent).toBe(
          "Needs permissionAllow Accessibility on Alex's MacBook Pro to see its apps.",
        );
        expect(box.x + box.width).toBeLessThanOrEqual(sheetRight - 28 + 0.5);
        if (fontScale < 2) {
          // Its sign before its words, both centred on the card.
          expect(sign.x + sign.width).toBeLessThan(box.x);
          expect(
            Math.abs(sign.y + sign.height / 2 - (card.y + card.height / 2)),
          ).toBeLessThanOrEqual(1);
        } else {
          // Its sign on a line of its own, its words the reading column's width under it.
          expect(sign.y + sign.height).toBeLessThanOrEqual(box.y);
          expect(box.x).toBeCloseTo(edge, 1);
        }
        // Every word whole: none cut, none broken that would have fitted.
        const faults = textFaults(frames, { column: readingColumn(phone) }).filter((fault) =>
          [...words.querySelectorAll('[data-rn="Text"]')].some((text) =>
            fault.includes(text.textContent ?? ""),
          ),
        );
        expect(faults).toEqual([]);
        // No count and no Add app while it can't show its apps.
        expect(container.querySelector('[data-testid="new-tab-place-action"]')).toBeNull();
      });
});

describe("the start page's section names and end", () => {
  for (const name of [...phones, "the smallest phone", "iPhone Duo beside its vertical bar"])
    for (const fontScale of layoutTextSizes)
      it(`keeps every section name whole and its last tile clear of the field, on ${name} at text size ${fontScale}`, async () => {
        const phone = pane(name);
        const { container, frames } = await newTab(phone, fontScale);
        for (const heading of all(container, '[data-testid="new-tab-heading"]'))
          expect(frames.cut(firstText(heading))).toBe(false);
        // Each place's name is in its chip; how many the chosen one holds is whole over its apps.
        for (const chip of all(container, '[data-testid^="new-tab-place:"]'))
          expect(chip.textContent).not.toBe("");
        expect(frames.cut(firstText(one(container, '[data-testid="new-tab-place-panel"]')))).toBe(
          false,
        );
        // Scrolled to its end, the last tile stands above the field, never under it.
        const field = frames.frame(one(container, '[data-testid="search-field"]').parentElement!);
        const content = frames.frame(one(container, '[data-rn="ScrollContent"]'));
        const tiles = all(container, '[data-testid="new-tab-grid"]').at(-1)!;
        const last = frames.frame(tiles.children[tiles.children.length - 1]!);
        expect(bottom(content) - bottom(last)).toBeGreaterThan(phone.window.height - field.y);
      });
});

describe("what was typed", () => {
  for (const phone of panes)
    for (const scale of layoutTextSizes)
      it(`stands first under its heading, with the field and Close in the window's foot, on ${phone.name} at text size ${scale}`, async () => {
        const { container } = await newTab(phone, scale);
        await act(async () => geometry.change!("launch"));
        const frames = await layout(container, phone.window);
        const { left, right: end } = column(phone);
        const typed = frames.frame(one(container, '[data-testid="search-typed"]').parentElement!);
        const heading = frames.frame(
          one(container, '[data-testid="search-section:Google Suggestions"]').children[0]!,
        );
        expect(typed.y).toBeCloseTo(bottom(heading), 0);
        // Clear of the time and battery beside iPhone Duo's vertical bar.
        expect(typed.x).toBeCloseTo(left + 12, 1);
        expect(right(typed)).toBeCloseTo(end - 12, 1);
        const rows = all(container, '[data-testid^="search-row:"]').map((row) => frames.frame(row));
        expect(rows.length).toBeGreaterThan(1);
        let above = typed;
        for (const row of rows) {
          expect(row.y).toBeGreaterThanOrEqual(bottom(above) - 0.5);
          expect(row.height).toBeGreaterThanOrEqual(44);
          above = row;
        }
        const field = frames.frame(one(container, '[data-testid="search-field"]').parentElement!);
        const close = frames.frame(one(container, '[data-testid="search-close"]').parentElement!);
        const duo = phone.insets.left !== phone.insets.right;
        expect(field.x).toBeCloseTo(duo ? 24 : left + 16, 1);
        expect(right(close)).toBeCloseTo(duo ? phone.window.width - 24 : end - 16, 1);
        expect(close.x - right(field)).toBeCloseTo(8, 1);
        for (const each of [field, close]) {
          expect(each.height).toBeCloseTo(bottomBarHeight, 0);
          expect(bottom(each)).toBeCloseTo(
            phone.window.height - Math.max(phone.insets.bottom, 8),
            1,
          );
        }
      });

  it("keeps clear of iPhone Duo's physical right rail in RTL", async () => {
    const duoCover = pane("iPhone Duo beside its vertical bar");
    const railLeft = duoCover.window.width - duoCover.insets.right;
    layoutReactNative.I18nManager.isRTL = true;
    const { container } = await newTab(duoCover, 1);
    await act(async () => geometry.change!("launch"));
    const frames = await layout(container, duoCover.window);
    const typed = frames.frame(one(container, '[data-testid="search-typed"]').parentElement!);
    expect(right(typed)).toBeLessThanOrEqual(railLeft - 12 + 0.5);
    expect(typed.x).toBeCloseTo(12, 1);
  });
});
