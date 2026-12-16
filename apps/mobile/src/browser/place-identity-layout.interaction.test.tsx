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
const { Toolbar, ToolbarButton, toolbarRoom } = await import("./toolbar.js");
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
 * The page's bar as a phone or wide screen draws it: Back, the address capsule
 * (with its inline Ask / Agent pill), Tabs (when it fits beside the capsule),
 * and More.
 */
function PageBar(props: { readonly wide?: boolean; readonly width: number }): ReactNode {
  const noop = () => undefined;
  const wide = props.wide === true;
  const swipe = useTabSwipe(undefined, undefined, props.width, noop);
  return (
    <Toolbar edge={wide ? "top" : "bottom"} testID="bar">
      <ToolbarButton label="Back" onPress={noop} symbol="chevron.left" />
      <AddressCapsule
        acting
        back={wide ? { enabled: true, onPress: noop } : null}
        favicon={null}
        forward={wide ? { enabled: false, onPress: noop } : null}
        loading={false}
        onEdit={noop}
        swipe={swipe}
        place={place}
        secure
        site="x.ai"
        wide={wide}
      />
      {props.width < toolbarRoom(3) ? null : (
        <ToolbarButton count={3} label="Tabs, 3" onPress={noop} />
      )}
      <ToolbarButton label="More" onPress={noop} symbol="ellipsis" />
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

describe("the address capsule and its inline Ask / Agent pill", () => {
  for (const phone of barPhones)
    for (const fontScale of layoutTextSizes)
      it(`keeps the bar's height, site, and pill clear on ${phone.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        const width = phone.window.width - phone.insets.left - phone.insets.right;
        const wide = width >= 600;

        // Idle tab: warm Ask pill inside the capsule.
        state.ranked = { agents: [], unnamedActing: false };
        const idle = await draw(<PageBar wide={wide} width={width} />, phone);
        const barIdle = idle.frames.frame(idle.container.querySelector('[data-testid="bar"]')!);
        const askPill = idle.container.querySelector('[data-testid="place-ask-pill"]')!;
        const idleSite = idle.container.querySelector('[aria-label="x.ai"]')!;
        expect(overlaps(idle.frames.frame(idleSite), idle.frames.frame(askPill))).toBe(false);
        // Android may ellipsize the last few letters at fractional density if the site
        // gets only its own rounded text width instead of the space left by the pill.
        const idleAddress = idle.container.querySelector('[aria-label="Address, x.ai"]')!;
        const addressBox = idle.frames.frame(idleAddress);
        const siteBox = idle.frames.frame(idleSite);
        expect(addressBox.x + addressBox.width - siteBox.x - siteBox.width).toBeCloseTo(6, 0);
        expect(idle.frames.cut(textElement(idle.container, "Ask"))).toBe(false);
        for (const root of roots.splice(0)) act(() => root.unmount());
        document.body.replaceChildren();

        // Active tab: Agent pill inside the capsule (task title + "+1" on wide, "2 agents" on compact).
        state.ranked = leading;
        const { container, frames } = await draw(<PageBar wide={wide} width={width} />, phone);
        const bar = frames.frame(container.querySelector('[data-testid="bar"]')!);
        // Switching between Ask and Agent never changes the bar's height.
        expect(bar.height).toBe(barIdle.height);
        const address = container.querySelector('[aria-label="Address, x.ai"]')!;
        const pill = container.querySelector('[data-testid="place-agent-pill"]')!;
        const site = container.querySelector('[aria-label="x.ai"]')!;
        expect(overlaps(frames.frame(site), frames.frame(pill)), "site and pill overlap").toBe(
          false,
        );
        expect(
          overlaps(frames.frame(address), frames.frame(pill)),
          "address and pill overlap",
        ).toBe(false);
        if (wide) {
          // On wide bars, the "+1" count stays whole beside the truncated task title.
          const others = textElement(container, "+1");
          expect(frames.cut(others)).toBe(false);
          expect(inside(frames.frame(others), frames.frame(pill))).toBe(true);
        } else {
          // On compact phones, the concise count fits whole inside the pill.
          const label = textElement(container, "2 agents");
          expect(frames.cut(label)).toBe(false);
          expect(inside(frames.frame(label), frames.frame(pill))).toBe(true);
        }
        // Only the truncated task title on wide bars may elide; everything else stays whole.
        expect(
          textFaults(frames, { column: readingColumn(phone) }).filter(
            (fault) => !fault.includes(task),
          ),
        ).toEqual([]);
        for (const root of roots.splice(0)) act(() => root.unmount());
        document.body.replaceChildren();

        // Waiting tab: the "Asking" pill stays whole and clear of the site at every size.
        state.ranked = {
          agents: [{ ...leading.agents[0]!, standing: "needs-you" }],
          unnamedActing: false,
        };
        const waiting = await draw(<PageBar wide={wide} width={width} />, phone);
        const waitingBar = waiting.frames.frame(
          waiting.container.querySelector('[data-testid="bar"]')!,
        );
        expect(waitingBar.height).toBe(barIdle.height);
        const needsPill = waiting.container.querySelector('[data-testid="place-agent-pill"]')!;
        const waitingSite = waiting.container.querySelector('[aria-label="x.ai"]')!;
        expect(overlaps(waiting.frames.frame(waitingSite), waiting.frames.frame(needsPill))).toBe(
          false,
        );
        expect(waiting.frames.cut(textElement(waiting.container, "Asking"))).toBe(false);
        expect(textFaults(waiting.frames, { column: readingColumn(phone) })).toEqual([]);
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
