// @vitest-environment happy-dom
import type { PlaceAgent } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { layoutPhones, layoutTextSizes } from "../../test-support/layout-phones.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  readingColumn,
  textElement,
  textFaults,
} from "../../test-support/yoga-frames.js";
import type { RankedPlaceAgents } from "./place-agents.js";
import { standingTask } from "../../test-support/place-agent-fixtures.js";

/*
 * A tab's bar and its banner, laid out by React Native's own layout engine. The address is a
 * short host, so what is read is the controls around it, not how a long host fits a narrow
 * capsule (`host-line-layout`). What can go wrong: a control is smaller than a touch or leaves
 * the bar; the site is not in the middle of its capsule; an agent's word beside the bubble is
 * cut, or changes the bar's height; the banner's words are cut beside Answer.
 */

const state = vi.hoisted(() => ({
  /** Reduce Motion: the line is settled from the start, with no sentence said in full. */
  reduced: true,
  ranked: { agents: [], unnamedActing: false } as RankedPlaceAgents,
  waiting: null as PlaceAgent | null,
}));

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock("react-native-reanimated", async () => ({
  ...(await import("../../test-support/yoga-frames.js")).layoutReanimated,
  useReducedMotion: () => state.reduced,
}));
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: (props: { children?: ReactNode }) => props.children,
  usePanGesture: () => ({}),
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: () => undefined }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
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
// Marks are their size: what they draw inside is not what this reads.
vi.mock("./agent-marks.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    AgentMarks: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 20, width: props.size ?? 20 }} />
    ),
  };
});
vi.mock("./place-agents.js", async (load) => ({
  ...(await load<typeof import("./place-agents.js")>()),
  useNeedsYouAgent: () => state.waiting,
  useRankedPlaceAgents: () => state.ranked,
}));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("./place-bar.js", async (load) => ({
  ...(await load<typeof import("./place-bar.js")>()),
  usePlaceAnswer: () => () => undefined,
}));
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({ useVoiceValue: () => false }));

const { useTabSwipe } = await import("./tab-swipe.js");
const { AddressCapsule } = await import("./address-bar.js");
const { Toolbar, ToolbarButton, ToolbarGroup } = await import("./toolbar.js");
const { pageBarRoom } = await import("./toolbar-model.js");
const { PlaceBarProvider } = await import("./place-bar.js");
const { ToolbarDock } = await import("./place-dock.js");
const { usePlaceBanner } = await import("./place-foot.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
  state.ranked = { agents: [], unnamedActing: false };
  state.waiting = null;
  state.reduced = true;
});

const task = "Compare hotels near the conference centre in Lisbon";
const leading: RankedPlaceAgents = {
  agents: [
    standingTask("thread-a", task, "acting"),
    standingTask("thread-b", "Tokyo trip", "holding"),
  ],
  unnamedActing: false,
};
const place = { hostClient: {} as never, tabId: "page-1" };

async function draw(node: ReactNode, phone: (typeof layoutPhones)[number]) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const { insets, window } = phone;
  await act(async () =>
    root.render(
      <View
        style={{
          height: window.height,
          paddingLeft: insets.left,
          paddingRight: insets.right,
          width: window.width,
        }}
      >
        {node}
      </View>,
    ),
  );
  const frames = await layout(container, window);
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  return { container, frames };
}

/** The page's bar as a phone or a wide screen draws it. */
function PageBar(props: {
  readonly forward?: boolean;
  readonly site?: string;
  readonly wide?: boolean;
  readonly width: number;
}): ReactNode {
  const noop = () => undefined;
  const wide = props.wide === true;
  const swipe = useTabSwipe(undefined, undefined, props.width, noop);
  const room = pageBarRoom(props.width);
  return (
    <PlaceBarProvider
      chat={{ exit: "new-task", onAsk: noop, onLeave: noop, onShowAgents: noop }}
      onAnswer={null}
      tabs={<ToolbarButton label="Tabs, 16" onPress={noop} symbol="square.on.square" />}
      verticalBar={false}
    >
      <Toolbar edge={wide ? "top" : "bottom"} testID="bar">
        <ToolbarGroup accessibilityLabel="Page history" axis="horizontal">
          <ToolbarButton label="Back" onPress={noop} symbol="chevron.left" />
          {props.forward === true && room.forward ? (
            <ToolbarButton label="Forward" onPress={noop} symbol="chevron.right" />
          ) : null}
        </ToolbarGroup>
        <AddressCapsule
          acting
          loading={false}
          menu={<ToolbarButton label="More" onPress={noop} symbol="ellipsis" />}
          onEdit={noop}
          place={place}
          reload={
            room.reload ? (
              <ToolbarButton label="Reload" onPress={noop} symbol="arrow.clockwise" />
            ) : null
          }
          site={props.site ?? "x.ai"}
          standing={null}
          swipe={swipe}
        />
        <ToolbarDock axis="horizontal" here={state.ranked} wide={wide} />
      </Toolbar>
    </PlaceBarProvider>
  );
}

const barPhones = [
  ...layoutPhones,
  {
    name: "an ordinary iPhone",
    window: { height: 852, width: 393 },
    header: 98,
    insets: { bottom: 34, left: 0, right: 0, top: 59 },
  },
  {
    name: "a wide screen",
    window: { height: 834, width: 760 },
    header: 72,
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
  },
] as const;

describe("a page's bar at every iPhone width", () => {
  const widths = [320, 375, 390, 393, 402, 440];
  const cases = widths.flatMap((width) =>
    layoutTextSizes.flatMap((fontScale) =>
      [false, true].map((forward) => ({ fontScale, forward, width })),
    ),
  );
  it.each(cases)(
    "keeps every control a full target beside a readable, centred site: $width points, text $fontScale, forward $forward",
    async ({ fontScale, forward, width }) => {
      layoutWindow.fontScale = fontScale;
      const { container, frames } = await draw(
        <PageBar forward={forward} site="example.com" width={width} />,
        { ...layoutPhones[0]!, window: { height: 800, width } },
      );
      const named = (label: string) =>
        frames.frame(container.querySelector(`[aria-label="${label}"]`)!);
      const bar = frames.frame(container.querySelector('[data-testid="bar"]')!);
      const reloads = width > 320;
      const shown = ["Back", "More", ...(reloads ? ["Reload"] : []), "Ask", "Tabs, 16"];
      for (const control of shown.map(named)) {
        expect(control.width).toBeGreaterThanOrEqual(44);
        expect(control.height).toBeGreaterThanOrEqual(44);
        expect(inside(control, bar)).toBe(true);
      }
      expect(container.querySelector('[aria-label="Forward"]') !== null).toBe(
        forward && width >= 402,
      );
      // The menu leads the capsule and Reload trails it, the site in the middle of the two.
      const [menu, site, address] = ["More", "example.com", "Address, example.com"].map(named);
      expect(address!.width).toBeGreaterThanOrEqual(94);
      expect(inside(site!, address!)).toBe(true);
      expect(overlaps(site!, menu!)).toBe(false);
      if (!reloads) return;
      const reload = named("Reload");
      const middle = (menu!.x + reload.x + reload.width) / 2;
      expect(Math.abs(site!.x + site!.width / 2 - middle)).toBeLessThanOrEqual(1);
    },
  );
});

describe("the chat button beside Tabs", () => {
  const asking: RankedPlaceAgents = {
    agents: [{ ...leading.agents[0]!, standing: "needs-you" }],
    unnamedActing: false,
  };
  for (const phone of barPhones)
    for (const fontScale of layoutTextSizes)
      it(`says its word whole on a wide bar and only on one, on ${phone.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        const width = phone.window.width - phone.insets.left - phone.insets.right;
        const wide = width >= 600;
        const heights = new Set<number>();
        for (const [ranked, word] of [
          [{ agents: [], unnamedActing: false }, "Ask"],
          [leading, "Working"],
          [asking, "Asking"],
        ] as const) {
          state.ranked = ranked;
          const { container, frames } = await draw(<PageBar wide={wide} width={width} />, phone);
          heights.add(frames.frame(container.querySelector('[data-testid="bar"]')!).height);
          const chat = container.querySelector('[data-testid="place-chat"]')!;
          expect(chat.textContent).toBe(wide ? word : "");
          if (wide) {
            const text = textElement(container, word);
            expect(frames.cut(text)).toBe(false);
            expect(inside(frames.frame(text), frames.frame(chat))).toBe(true);
          }
          expect(textFaults(frames, { column: readingColumn(phone) })).toEqual([]);
          for (const root of roots.splice(0)) act(() => root.unmount());
          document.body.replaceChildren();
        }
        // Who is in the tab never changes the bar's height.
        expect(heights.size).toBe(1);
      });
});

/** The foot of a place: its banner, which the place makes room for. */
function Foot(): ReactNode {
  return usePlaceBanner({} as never, "page-1", false).row;
}

describe("the banner while an agent waits on the person", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`stays whole beside Answer on ${phone.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        state.waiting = leading.agents[0]!;
        const { container, frames } = await draw(<Foot />, phone);
        const row = frames.frame(container.querySelector('[data-testid="place-banner"]')!);
        const words = textElement(container, `${task} is asking`);
        expect(frames.cut(words), "whose question it is is cut").toBe(false);
        expect(inside(frames.frame(words), row)).toBe(true);
        const answer = frames.frame(container.querySelector('[aria-label="Answer"]')!);
        expect(inside(answer, row), "Answer is outside its banner").toBe(true);
        expect(overlaps(answer, frames.frame(words)), "Answer covers the words").toBe(false);
        expect(answer.width, "Answer is smaller than a touch").toBeGreaterThanOrEqual(43.5);
        expect(textFaults(frames, { column: readingColumn(phone) })).toEqual([]);
      });

  it("takes no room while nobody waits", async () => {
    const { container } = await draw(<Foot />, layoutPhones[0]!);
    expect(container.querySelector('[data-testid="place-banner"]')).toBeNull();
  });
});
