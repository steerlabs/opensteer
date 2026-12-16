// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layout, layoutWindow, overlaps } from "../../test-support/yoga-frames.js";
import type { NativeLayoutMetrics } from "../../modules/native-layout/index.js";

/*
 * Top-band placement on iPhone Duo unfolded (704×1000, safe.top=82, topBar={top:28, right:122}),
 * laid out by Yoga. Verifies that the browser toolbar, address editor + full-width suggestions,
 * AppTab paired row, and FileViewer header all sit in the 82pt band beside the status cluster
 * and start page content cleanly at y=82.
 */

const duoUnfolded = {
  insets: { bottom: 20, left: 0, right: 0, top: 82 },
  metrics: {
    bottomBarInset: 14,
    hasHinge: true,
    height: 1000,
    horizontalSizeClass: "regular",
    reservedRegions: [],
    safeArea: { bottom: 20, left: 0, right: 0, top: 82 },
    topBarInsets: { bottom: 0, left: 0, right: 122, top: 28 },
    verticalBarEdge: "none",
    width: 704,
  } satisfies NativeLayoutMetrics,
  window: { height: 1000, width: 704 },
};

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock("react-native-reanimated", async () => ({
  ...(await import("../../test-support/yoga-frames.js")).layoutReanimated,
  useReducedMotion: () => true,
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: (props: { children?: ReactNode }) => props.children,
  usePanGesture: () => ({}),
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: () => undefined }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../ui/favicon-image.js", () => ({ FaviconImage: () => null }));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: (props: { children?: ReactNode }) => props.children,
  useSafeAreaFrame: () => ({ ...duoUnfolded.window, x: 0, y: 0 }),
  useSafeAreaInsets: () => duoUnfolded.insets,
}));
vi.mock("../ui/native-layout.js", () => ({
  deriveComposerBottomInset: (safeBottom: number, duo: number | null) =>
    Math.max(duo ?? safeBottom, 8),
  useDuoBottomBarInset: () => duoUnfolded.metrics.bottomBarInset,
  useNativeLayoutMetrics: () => duoUnfolded.metrics,
}));
vi.mock("../ui/glass.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    GlassSurface: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style}>{props.children}</View>
    ),
  };
});
vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock("../thread/composer-menu.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    NativeMenu: (props: { accessibilityLabel: string; children?: ReactNode; style?: unknown }) => (
      <View accessibilityLabel={props.accessibilityLabel} style={props.style}>
        {props.children}
      </View>
    ),
  };
});
vi.mock("./place-agents.js", async (load) => ({
  ...(await load<typeof import("./place-agents.js")>()),
  useRankedPlaceAgents: () => ({ agents: [], unnamedActing: false }),
}));
vi.mock("./place-bar.js", () => ({
  usePlaceAction: () => ({ onAsk: () => undefined, onShowAgents: () => undefined }),
}));

const { useTabSwipe } = await import("./tab-swipe.js");
const { AddressCapsule, AddressField, OpenTabSuggestions } = await import("./address-bar.js");
const { headBarGap } = await import("./toolbar-model.js");
const { Toolbar, ToolbarButton } = await import("./toolbar.js");
const { TopBandRow, useTopBand } = await import("../ui/pane.js");
const { AppText } = await import("../ui/primitives.js");
const { color, space, touchTarget } = await import("../theme.js");
const { I18nManager, View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  Object.assign(duoUnfolded.window, { height: 1000, width: 704 });
  Object.assign(duoUnfolded.metrics, duoUnfolded.window);
});

async function draw(node: ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <View style={{ height: duoUnfolded.window.height, width: duoUnfolded.window.width }}>
        {node}
      </View>,
    ),
  );
  const frames = await layout(container, duoUnfolded.window);
  expect(frames.settled).toBe(true);
  return { container, frames };
}

const noop = () => undefined;
const place = { hostClient: {} as never, tabId: "tab-1" };

function StreamedDuoPage(props: { readonly editing?: boolean }): ReactNode {
  const band = useTopBand();
  const suggestions = [
    { favicon: null, id: "tab-2", site: "github.com", title: "Pull requests" },
    { favicon: null, id: "tab-3", site: "linear.app", title: "Roadmap" },
  ];
  const swipe = useTabSwipe(undefined, undefined, duoUnfolded.window.width, noop);
  return (
    <View style={{ flex: 1 }}>
      <TopBandRow band={band} gap={headBarGap} testID="page-head">
        {props.editing === true ? (
          <AddressField draft="" editable inTopRow onCancel={noop} onChange={noop} onGo={noop} />
        ) : (
          <Toolbar edge="top" testID="page-toolbar">
            <ToolbarButton label="Back" onPress={noop} symbol="chevron.left" />
            <AddressCapsule
              acting={false}
              back={{ enabled: true, onPress: noop }}
              favicon={null}
              forward={{ enabled: false, onPress: noop }}
              loading={false}
              onEdit={noop}
              swipe={swipe}
              place={place}
              secure
              site="x.com"
              wide
            />
            <ToolbarButton count={3} label="Tabs" onPress={noop} />
            <ToolbarButton label="More" onPress={noop} symbol="ellipsis" />
          </Toolbar>
        )}
      </TopBandRow>
      <View style={{ flex: 1 }} testID="page-stage" />
      {props.editing === true ? (
        <View
          style={{
            left: space[12],
            position: "absolute",
            right: space[12],
            top: band.under + space[8],
          }}
          testID="address-suggestions-overlay"
        >
          <OpenTabSuggestions draft="" onSwitch={noop} tabs={suggestions} />
        </View>
      ) : null}
    </View>
  );
}

describe("iPhone Duo unfolded top 82pt band layout", () => {
  it.each([
    { width: 704, height: 1000 },
    { width: 669, height: 951 },
  ])(
    "fits the toolbar beside the status cluster and starts the page at y=82, $width × $height (LTR & RTL)",
    async (size) => {
      Object.assign(duoUnfolded.window, size);
      Object.assign(duoUnfolded.metrics, size);
      for (const rtl of [false, true] as const) {
        I18nManager.isRTL = rtl;
        try {
          const { container, frames } = await draw(<StreamedDuoPage />);
          const head = frames.frame(container.querySelector('[data-testid="page-head"]')!);
          const toolbar = frames.frame(container.querySelector('[data-testid="page-toolbar"]')!);
          const stage = frames.frame(container.querySelector('[data-testid="page-stage"]')!);

          expect(head.y).toBe(0);
          expect(head.height).toBe(82);
          expect(toolbar.y).toBe(28);
          expect(toolbar.height).toBe(44);
          // Physical right 122pt clearance stays on the physical right edge in BOTH LTR and RTL!
          expect(toolbar.x).toBe(0);
          expect(toolbar.x + toolbar.width).toBeLessThanOrEqual(size.width - 122 + 0.5);
          expect(stage.width).toBe(size.width);
          expect(stage.y).toBe(82);
          expect(overlaps(toolbar, stage)).toBe(false);
        } finally {
          I18nManager.isRTL = false;
        }
      }
    },
  );

  it("keeps the address field inside the band while suggestions span full width below at y>=90", async () => {
    const { container, frames } = await draw(<StreamedDuoPage editing />);
    const field = frames.frame(container.querySelector('[data-testid="address-field"]')!);
    const overlay = frames.frame(
      container.querySelector('[data-testid="address-suggestions-overlay"]')!,
    );

    expect(field.y).toBe(28);
    expect(field.height).toBe(44);
    expect(field.x + field.width).toBeLessThanOrEqual(704 - 122 + 0.5);
    expect(overlay.y).toBeGreaterThanOrEqual(90);
    expect(overlay.x).toBe(12);
    expect(overlay.x + overlay.width).toBe(704 - 12);
    expect(overlaps(field, overlay)).toBe(false);
  });

  it("places AppTab paired row and FileViewer header inside the band with the hairline at y=82", async () => {
    const { container, frames } = await draw(
      <View style={{ flex: 1 }}>
        <TopBandRow
          gap={{ above: space[4], below: space[8] }}
          style={{ end: 0, position: "absolute", start: 0, top: 0 }}
          testID="app-pane-bar"
        >
          <View
            style={{ alignItems: "center", flexDirection: "row", paddingHorizontal: space[12] }}
            testID="app-pane-row"
          >
            <ToolbarButton label="Back" onPress={noop} symbol="chevron.left" />
            <View style={{ alignItems: "center", flex: 1 }}>
              <AppText role="secondaryMedium">Budget</AppText>
            </View>
            <View style={{ width: touchTarget }} />
          </View>
        </TopBandRow>
      </View>,
    );
    const appBand = frames.frame(container.querySelector('[data-testid="app-pane-bar"]')!);
    const appRow = frames.frame(container.querySelector('[data-testid="app-pane-row"]')!);
    expect(appBand.height).toBe(82);
    expect(appRow.y).toBe(28);
    expect(appRow.height).toBe(44);
    expect(appRow.x + appRow.width).toBeLessThanOrEqual(704 - 122 + 0.5);

    const fileDraw = await draw(
      <View style={{ flex: 1 }}>
        <TopBandRow
          gap={{ above: space[8], below: space[10] }}
          style={{ borderBottomColor: color.line, borderBottomWidth: 1 }}
          testID="file-viewer-header"
        >
          <View
            style={{
              alignItems: "center",
              flexDirection: "row",
              gap: space[10],
              paddingHorizontal: space[16],
            }}
            testID="file-viewer-row"
          >
            <AppText role="secondaryMedium">notes.md</AppText>
          </View>
        </TopBandRow>
        <View style={{ flex: 1 }} testID="file-body" />
      </View>,
    );
    const fileBand = fileDraw.frames.frame(
      fileDraw.container.querySelector('[data-testid="file-viewer-header"]')!,
    );
    const fileRow = fileDraw.frames.frame(
      fileDraw.container.querySelector('[data-testid="file-viewer-row"]')!,
    );
    const fileBody = fileDraw.frames.frame(
      fileDraw.container.querySelector('[data-testid="file-body"]')!,
    );
    expect(fileBand.height).toBe(82);
    expect(fileBody.y).toBe(82);
    expect(fileRow.y).toBeGreaterThanOrEqual(28);
    expect(fileRow.x + fileRow.width).toBeLessThanOrEqual(704 - 122 + 0.5);
  });
});
