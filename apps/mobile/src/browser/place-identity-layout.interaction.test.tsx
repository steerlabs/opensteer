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
 * short host, so what is read is the agent's line beside it, not how a long host fits a narrow
 * capsule (`host-line-layout`). What can go wrong:
 * the agent's line under the address makes the bar taller, or pushes the address out of its
 * capsule, or runs into Ask and Tabs beside it at a large text size; the "+N" saying others
 * hold the tab is cut away with the task's name; the banner's words are cut beside Answer.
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
vi.mock("./place-bar.js", () => ({
  usePlaceAction: () => ({ onAsk: () => undefined, onShowAgents: () => undefined }),
  usePlaceAnswer: () => () => undefined,
}));
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({ useVoiceValue: () => false }));

const { useTabSwipe } = await import("./tab-swipe.js");
const { AddressCapsule } = await import("./address-bar.js");
const { Toolbar, ToolbarButton, ToolbarGroup } = await import("./toolbar.js");
const { pageBarRoom } = await import("./toolbar-model.js");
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

/**
 * The page's bar as a phone or wide screen draws it, with what its room allows (`pageBarRoom`):
 * Back and Forward, the address capsule with its inline Ask / Agent pill and More, the way out
 * and Tabs.
 */
function PageBar(props: {
  readonly forward?: boolean;
  readonly site?: string;
  readonly wide?: boolean;
  readonly width: number;
}): ReactNode {
  const noop = () => undefined;
  const wide = props.wide === true;
  const swipe = useTabSwipe(undefined, undefined, props.width, noop);
  const { forward, pill } = pageBarRoom({
    agents: state.ranked.agents.length > 0,
    fontScale: layoutWindow.fontScale,
    forward: props.forward === true,
    width: props.width,
  });
  return (
    <Toolbar edge={wide ? "top" : "bottom"} testID="bar">
      <ToolbarGroup accessibilityLabel="Page history" axis="horizontal">
        <ToolbarButton label="Back" onPress={noop} symbol="chevron.left" />
        {forward ? <ToolbarButton label="Forward" onPress={noop} symbol="chevron.right" /> : null}
      </ToolbarGroup>
      <AddressCapsule
        acting
        loading={false}
        menu={<ToolbarButton label="More" onPress={noop} symbol="ellipsis" />}
        onEdit={noop}
        pill={pill}
        swipe={swipe}
        place={place}
        site={props.site ?? "x.ai"}
        wide={wide}
      />
      <ToolbarGroup accessibilityLabel="Conversation and tabs" axis="horizontal">
        <ToolbarButton label="New task" onPress={noop} symbol="bubble.left" />
        <ToolbarButton count={16} label="Tabs" onPress={noop} />
      </ToolbarGroup>
    </Toolbar>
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

describe("a toolbar's tab count", () => {
  it.each([16, 100, 999, 1017])(
    "keeps %i legible inside its button at large text sizes",
    async (count) => {
      layoutWindow.fontScale = 2;
      const { container, frames } = await draw(
        <Toolbar edge="bottom">
          <ToolbarButton count={count} label="Tabs" onPress={() => undefined} />
        </Toolbar>,
        layoutPhones[0]!,
      );
      const label = textElement(container, count > 999 ? "999+" : String(count));
      const button = container.querySelector(`[aria-label="Tabs, ${count}"]`)!;
      expect(frames.cut(label)).toBe(false);
      expect(inside(frames.frame(label), frames.frame(button))).toBe(true);
      expect(inside(frames.frame(label), frames.frame(label.parentElement!))).toBe(true);
    },
  );
});

describe("a page's bar at every iPhone width", () => {
  const widths = [320, 375, 390, 393, 402, 440];
  const cases = widths.flatMap((width) =>
    layoutTextSizes.flatMap((fontScale) =>
      [false, true].flatMap((forward) =>
        [false, true].map((agents) => ({ agents, fontScale, forward, width })),
      ),
    ),
  );
  it.each(cases)(
    "keeps every control a full target beside a readable address: $width points, text $fontScale, forward $forward, agents $agents",
    async ({ agents, fontScale, forward, width }) => {
      layoutWindow.fontScale = fontScale;
      if (agents) state.ranked = leading;
      const { container, frames } = await draw(
        <PageBar forward={forward} site="example.com" width={width} />,
        { ...layoutPhones[0]!, window: { height: 800, width } },
      );
      const bar = frames.frame(container.querySelector('[data-testid="bar"]')!);
      const controls = ["Back", "More", "New task", "Tabs, 16"].map((label) =>
        container.querySelector(`[aria-label="${label}"]`)!,
      );
      for (const control of controls) {
        const frame = frames.frame(control);
        expect(frame.width).toBeGreaterThanOrEqual(44);
        expect(frame.height).toBeGreaterThanOrEqual(44);
        expect(inside(frame, bar)).toBe(true);
      }
      // Forward gives way only on the narrowest screen, where More has it.
      expect(container.querySelector('[aria-label="Forward"]') !== null).toBe(
        forward && width > 320,
      );
      const site = container.querySelector('[aria-label="example.com"]')!;
      // Every phone but the narrowest reads "wikipedia.org" whole.
      expect(frames.frame(site).width).toBeGreaterThanOrEqual(width > 320 ? 94 : 90);
      const pill = container.querySelector(
        '[data-testid="place-ask-pill"], [data-testid="place-agent-pill"]',
      );
      if (pill) {
        expect(frames.frame(pill).width).toBeGreaterThanOrEqual(44);
        expect(overlaps(frames.frame(site), frames.frame(pill))).toBe(false);
      }
    },
  );
});

describe("the address capsule and its inline Ask / Agent pill", () => {
  for (const phone of barPhones)
    for (const fontScale of layoutTextSizes)
      it(`keeps the bar's height, site, and pill clear on ${phone.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        const width = phone.window.width - phone.insets.left - phone.insets.right;
        const wide = width >= 600;
        const heights = new Set<number>();
        const faults: string[] = [];
        for (const [ranked, words] of [
          // Idle tab: warm Ask pill inside the capsule.
          [{ agents: [], unnamedActing: false }, "Ask"],
          // Active tab: the task title and "+1" on a wide bar, how many agents on a phone.
          [leading, wide ? "+1" : "2 agents"],
          // Waiting tab: "Asking".
          [
            {
              agents: [{ ...leading.agents[0]!, standing: "needs-you" as const }],
              unnamedActing: false,
            },
            "Asking",
          ],
        ] as const) {
          state.ranked = ranked;
          const { container, frames } = await draw(<PageBar wide={wide} width={width} />, phone);
          heights.add(frames.frame(container.querySelector('[data-testid="bar"]')!).height);
          const site = frames.frame(container.querySelector('[aria-label="x.ai"]')!);
          const address = frames.frame(container.querySelector('[aria-label="Address, x.ai"]')!);
          // Android may ellipsize the last few letters at fractional density if the site
          // gets only its own rounded text width instead of the space left by the pill.
          expect(address.x + address.width - site.x - site.width).toBeCloseTo(2, 0);
          const pill = container.querySelector(
            '[data-testid="place-ask-pill"], [data-testid="place-agent-pill"]',
          );
          if (pill) {
            expect(overlaps(address, frames.frame(pill)), "address and pill overlap").toBe(false);
            // Its words are drawn whole, or not at all.
            if (pill.textContent) {
              const text = textElement(container, words);
              expect(frames.cut(text)).toBe(false);
              expect(inside(frames.frame(text), frames.frame(pill))).toBe(true);
            }
          }
          faults.push(...textFaults(frames, { column: readingColumn(phone) }));
          for (const root of roots.splice(0)) act(() => root.unmount());
          document.body.replaceChildren();
        }
        // Who is in the tab never changes the bar's height.
        expect(heights.size).toBe(1);
        // Only the truncated task title on wide bars may elide; everything else stays whole.
        expect(faults.filter((fault) => !fault.includes(task))).toEqual([]);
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
