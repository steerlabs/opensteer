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
vi.mock("./place-bar.js", () => ({ usePlaceAnswer: () => () => undefined }));
vi.mock("../voice/controls.js", () => ({ VoiceDock: () => null }));
vi.mock("../voice/use-voice-value.js", () => ({ useVoiceValue: () => false }));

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
    {
      acting: true,
      lastActiveAt: "2026-10-13T00:00:00.000Z",
      mark: null,
      standing: "acting",
      threadId: "thread-a",
      title: task,
    },
    {
      acting: false,
      lastActiveAt: "2026-10-13T00:00:00.000Z",
      mark: null,
      standing: "holding",
      threadId: "thread-b",
      title: "Tokyo trip",
    },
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
 * The page's bar as a phone draws it: Back and Menu, the address, Ask, Tabs and More, with Tabs
 * in More where the bar has no room for it (`ToolbarTabs`).
 */
function PageBar(props: { readonly width: number }): ReactNode {
  const noop = () => undefined;
  return (
    <Toolbar edge="bottom" testID="bar">
      <ToolbarButton label="Back" onPress={noop} symbol="chevron.left" />
      <ToolbarButton label="Menu" onPress={noop} symbol="line.3.horizontal" />
      <AddressCapsule
        acting
        back={null}
        favicon={null}
        forward={null}
        loading={false}
        onEdit={noop}
        onSwitch={null}
        place={place}
        secure
        site="x.ai"
      />
      <ToolbarButton label="Ask" onPress={noop} />
      {props.width < toolbarRoom(5) ? null : (
        <ToolbarButton count={3} label="Tabs, 3" onPress={noop} />
      )}
      <ToolbarButton label="More" onPress={noop} symbol="ellipsis" />
    </Toolbar>
  );
}

describe("the address capsule and the agent leading the tab", () => {
  for (const phone of layoutPhones)
    for (const fontScale of layoutTextSizes)
      it(`keeps the bar's height and its neighbours clear on ${phone.name} at text size ${fontScale}`, async () => {
        layoutWindow.fontScale = fontScale;
        state.reduced = true;
        const width = phone.window.width - phone.insets.left - phone.insets.right;
        const alone = await draw(<PageBar width={width} />, phone);
        const barAlone = alone.frames.frame(alone.container.querySelector('[data-testid="bar"]')!);
        for (const root of roots.splice(0)) act(() => root.unmount());
        document.body.replaceChildren();

        state.ranked = leading;
        const { container, frames } = await draw(<PageBar width={width} />, phone);
        const bar = frames.frame(container.querySelector('[data-testid="bar"]')!);
        // The line comes and goes inside the capsule: the bar is exactly as tall either way.
        expect(bar.height).toBe(barAlone.height);
        const address = container.querySelector('[aria-label="Address, x.ai"]')!;
        const capsule = frames.frame(address);
        const line = container.querySelector('[data-testid="place-agent-line"]')!;
        expect(inside(frames.frame(line), capsule), "the agent's line leaves its capsule").toBe(
          true,
        );
        // The host's own line, as it is drawn: not the copies it measures itself with.
        const site = container.querySelector('[aria-label="x.ai"]')!;
        expect(inside(frames.frame(site), capsule), "the address leaves its capsule").toBe(true);
        expect(overlaps(frames.frame(site), frames.frame(line)), "the lines overlap").toBe(false);
        // The others holding the tab are never cut away with the task's name.
        const others = textElement(container, "+1");
        expect(frames.cut(others)).toBe(false);
        expect(inside(frames.frame(others), capsule)).toBe(true);
        for (const control of container.querySelectorAll('[role="button"]')) {
          if (control === address) continue;
          const label = control.getAttribute("aria-label");
          expect(overlaps(frames.frame(control), capsule), `${label} covers the capsule`).toBe(
            false,
          );
        }
        // Only the task's name gives up its end to fit, on its one line.
        expect(
          textFaults(frames, { column: readingColumn(phone) }).filter(
            (fault) => !fault.includes(task),
          ),
        ).toEqual([]);
      });

  for (const phone of layoutPhones)
    it(`says who came to lead the tab in the same room on ${phone.name}`, async () => {
      layoutWindow.fontScale = layoutTextSizes.at(-1)!;
      state.reduced = false;
      state.ranked = leading;
      const width = phone.window.width - phone.insets.left - phone.insets.right;
      const { container, frames } = await draw(<PageBar width={width} />, phone);
      const capsule = frames.frame(container.querySelector('[aria-label="Address, x.ai"]')!);
      const said = textElement(container, `${task} is working here`);
      expect(inside(frames.frame(said), capsule), "the sentence leaves its capsule").toBe(true);
      // A long sentence gives up its end rather than growing the capsule.
      expect(capsule.height).toBe(44);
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
        const words = textElement(container, `${task} needs you`);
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
