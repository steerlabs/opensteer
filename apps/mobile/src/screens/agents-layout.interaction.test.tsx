// @vitest-environment happy-dom

import { MockHostClient, mockConnectedAgents } from "@opensteer/client/mock";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutPhones, layoutTextSizes } from "../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  readingColumn,
  textFaults,
  type Frames,
} from "../../test-support/yoga-frames.js";

/*
 * The list of agents, laid out by React Native's own layout engine on the smallest phone and
 * beside iPhone Duo's vertical bar, at the smallest and largest text sizes. Each row is a touch
 * tall and taller with its second line; the marks stand in one column and the dots and times in
 * another; nothing a person reads is cut or runs under the vertical bar: asserted by frames.
 */

const geometry = vi.hoisted(() => ({
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
  frame: { height: 568, width: 320 },
}));
const state = vi.hoisted(() => ({ host: null as unknown }));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => geometry.insets,
  useSafeAreaFrame: () => ({ ...geometry.frame, x: 0, y: 0 }),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: () => ({}) },
  useNavigation: () => ({ dispatch: () => undefined, goBack: () => undefined }),
}));
vi.mock("./deployment-gate.js", async () =>
  (await import("../../test-support/gate-mocks.js")).deploymentGate(() => state.host),
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/gate-mocks.js")).routeGate,
);
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId: "deployment-a", hostClient: state.host } }),
  useHostValue: (_host: unknown, _select: unknown, fallback: unknown) => fallback,
}));
vi.mock("./use-settings-host.js", () => ({ useSettingsHost: () => null }));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("./native-settings-page.js", () => ({ NativeSettingsPage: () => null }));
vi.mock("./external-agent-setup-sheet.js", () => ({ ConnectAgentSheet: () => null }));
// Marks are their size, ring included: what they draw inside is not what this reads.
vi.mock("./external-agent-mark.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    externalAgentMarkRing: 5,
    ExternalAgentMark: (props: { size: number }) => (
      <View style={{ height: props.size + 5, width: props.size + 5 }} testID="agent-row-mark" />
    ),
  };
});
vi.mock("expo-file-system", () => ({}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy", Light: "light", Medium: "medium" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("expo-glass-effect", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    GlassView: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style}>{props.children}</View>
    ),
    isGlassEffectAPIAvailable: () => false,
    isLiquidGlassAvailable: () => false,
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

const { AgentsScreen } = await import("./agents.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

async function draw(phone: (typeof layoutPhones)[number], fontScale: number) {
  geometry.insets = phone.insets;
  geometry.frame = phone.window;
  layoutWindow.fontScale = fontScale;
  layoutWindow.width = phone.window.width;
  layoutWindow.height = phone.window.height;
  host = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections,
  });
  host.mockAgentWork({ livePanel: "asking" });
  state.host = host;
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  await act(async () =>
    root!.render(
      <View style={{ height: phone.window.height, width: phone.window.width }}>
        <AgentsScreen
          route={
            { key: "agents", name: "Agents", params: { deploymentId: "deployment-a" } } as never
          }
        />
      </View>,
    ),
  );
  await vi.waitFor(() =>
    expect(container.querySelectorAll('[data-testid^="agent-row:"]').length).toBe(6),
  );
  const frames = await layout(container, phone.window);
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  return { container, frames };
}

const edges = (frames: Frames, elements: readonly Element[], edge: "left" | "right") =>
  new Set(
    elements.map((element) => {
      const frame = frames.frame(element);
      return Math.round(edge === "left" ? frame.x : frame.x + frame.width);
    }),
  );

describe("the list of agents", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`reads as one aligned list on ${phone.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await draw(phone, fontScale);
        // Every word is read whole: a line too long for its row wraps.
        expect(
          textFaults(frames, { column: readingColumn(phone) }),
          "a text a person reads is broken or cut",
        ).toEqual([]);
        const rows = [...container.querySelectorAll('[data-testid^="agent-row:"]')];
        for (const row of rows) {
          const lines = [...row.querySelectorAll('[data-rn="Text"]')].filter(
            (text) =>
              !text.parentElement?.closest('[data-rn="Text"]') &&
              !text.closest('[data-testid="agent-row-trailing"]'),
          );
          const second = lines.length > 1;
          expect(
            frames.frame(row).height,
            `a row is shorter than ${second ? "a two-line" : "a"} row should be`,
          ).toBeGreaterThanOrEqual(second ? 56 : 48);
          // Nothing runs under the vertical bar or off the screen.
          expect(
            inside(frames.frame(row), {
              height: Infinity,
              width: phone.window.width - phone.insets.right,
              x: 0,
              y: 0,
            }),
            "a row runs under the vertical bar",
          ).toBe(true);
        }
        // Marks in one column; dots and times end at one edge.
        const marks = [...container.querySelectorAll('[data-testid="agent-row-mark"]')];
        expect(edges(frames, marks, "left").size, "the marks stand out of line").toBe(1);
        const trailing = [...container.querySelectorAll('[data-testid="agent-row-trailing"]')];
        expect(edges(frames, trailing, "right").size, "the trailing column is ragged").toBe(1);
      });
});
