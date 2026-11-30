// @vitest-environment happy-dom
import { changeRunPageView, type HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  layoutPhones,
  layoutTextSizes,
  type LayoutPhone,
} from "../../test-support/layout-phones.js";
import { layout, layoutWindow, overlaps, textElement } from "../../test-support/yoga-frames.js";

/*
 * The strip of a conversation's places, laid out by React Native's own layout engine under the
 * bar with the Run's page absent, folded into the bar, and open above the conversation, on the
 * smallest phone and on iPhone Duo, at the default and the largest text size. It stands just
 * under the bar or the page, never over them; its chips stay one row a finger can press, however
 * large the reader's text; and the transcript starts below it, so no word is under it.
 */

vi.mock(
  "react-native",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReactNative,
);
vi.mock(
  "react-native-reanimated",
  async () => (await import("../../test-support/yoga-frames.js")).layoutReanimated,
);
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
  useSafeAreaFrame: () => ({ height: layoutWindow.height, width: layoutWindow.width, x: 0, y: 0 }),
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock("../computers/app-mark.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    AppMark: (props: { size: number }) => (
      <View style={{ height: props.size, width: props.size }} />
    ),
  };
});
vi.mock("@react-navigation/native", () => ({
  useNavigationState: () => null,
}));

const { SurfaceStrip, conversationPlaces } = await import("./surface-strip.js");
const { View, Text } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const threadId = "thr_00000000-0000-4000-8000-000000000001";
/** The Run's page open above the conversation: its picture and handle, under the bar. */
const openPage = 220;

/** The mock Host, its Run in the conversation's first place. */
async function host(): Promise<{ client: HostClient; titles: readonly string[] }> {
  const loaded = new MockHostClient({ latencyMs: 0 });
  clients.push(loaded);
  await loaded.load();
  const places = conversationPlaces(loaded.getSnapshot(), threadId);
  const client = new Proxy(loaded, {
    get: (target, key) => {
      if (key === "runPlace")
        return (runId: string) => ({ runId, data: { tabId: places[0]!.key } });
      if (key === "subscribeRunPlace") return () => () => undefined;
      if (key === "placeActivity") return () => [];
      if (key === "subscribePlaceActivity") return () => () => undefined;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as HostClient;
  return { client, titles: places.map(({ title }) => title) };
}

/**
 * The conversation as its pane stacks it: the transcript told how far down it starts, the Run's
 * page under the bar when open, and the strip under that.
 */
function Pane(props: {
  readonly client: HostClient;
  readonly header: number;
  readonly page: number;
}) {
  const [inset, setInset] = useState(0);
  return (
    <View style={{ height: layoutWindow.height, width: layoutWindow.width }}>
      <View style={{ paddingTop: props.header + props.page + inset }} testID="transcript">
        <Text style={{ fontSize: 17 }}>The first words of the conversation</Text>
      </View>
      <View
        style={{ height: props.header, left: 0, position: "absolute", right: 0, top: 0 }}
        testID="bar"
      />
      {props.page === 0 ? null : (
        <View
          style={{ height: props.page, left: 0, position: "absolute", right: 0, top: props.header }}
          testID="page"
        />
      )}
      <SurfaceStrip
        beside={false}
        hostClient={props.client}
        onInset={setInset}
        onOpen={() => undefined}
        runId="run_live"
        threadId={threadId}
        top={props.header}
      />
    </View>
  );
}

async function laidOut(phone: LayoutPhone, fontScale: number, shown: "none" | "folded" | "page") {
  Object.assign(layoutWindow, phone.window, { fontScale });
  const { client, titles: all } = await host();
  // The Run's place is pictured when folded, and so not listed; when open, the strip hides.
  const titles = shown === "none" ? all : shown === "folded" ? all.slice(1) : [];
  if (shown !== "none")
    changeRunPageView(client, threadId, (view) => ({ ...view, runId: "run_live", shown }));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <Pane client={client} header={phone.header} page={shown === "page" ? openPage : 0} />,
    ),
  );
  const frames = await layout(container, phone.window);
  const strip = container.querySelector('[data-testid="surface-strip"]');
  return { container, frames, strip, titles };
}

const cases = layoutPhones.flatMap((phone) =>
  layoutTextSizes.flatMap((fontScale) =>
    (["none", "folded", "page"] as const).map((shown) => ({ fontScale, phone, shown })),
  ),
);

describe("the strip of a conversation's places, laid out", () => {
  it.each(cases)(
    "stands cleanly under the bar (or hides under an open page) on $phone.name at text size $fontScale with the Run page $shown",
    async ({ fontScale, phone, shown }) => {
      const { container, frames, strip, titles } = await laidOut(phone, fontScale, shown);
      expect(frames.settled).toBe(true);
      if (shown === "page") {
        // Hidden while the top-half preview is open so nothing stacks under the grabber.
        expect(strip).toBeNull();
        const page = container.querySelector('[data-testid="page"]')!;
        const words = textElement(container, "The first words of the conversation");
        expect(frames.frame(words).y).toBeGreaterThanOrEqual(
          frames.frame(page).y + frames.frame(page).height - 0.5,
        );
        return;
      }
      expect(strip).not.toBeNull();
      const box = frames.frame(strip!);
      // Directly under the bar, across the window.
      expect(box.y).toBeCloseTo(phone.header, 1);
      expect(box.x).toBeCloseTo(0, 1);
      expect(box.width).toBeCloseTo(phone.window.width, 1);
      const bar = container.querySelector('[data-testid="bar"]')!;
      expect(overlaps(frames.frame(bar), box)).toBe(false);
      // A finger's height, however large the words.
      expect(box.height).toBeGreaterThanOrEqual(44);
      // One row: every chip on the same line, none cut from the top or bottom.
      const chips = [...strip!.querySelectorAll("[aria-label]")].filter((element) =>
        titles.some((title) => element.getAttribute("aria-label")?.startsWith(title)),
      );
      expect(chips).toHaveLength(titles.length);
      const tops = new Set(chips.map((chip) => Math.round(frames.frame(chip).y)));
      expect(tops.size).toBe(1);
      for (const chip of chips) {
        const frame = frames.frame(chip);
        expect(frame.y).toBeGreaterThanOrEqual(box.y);
        expect(frame.y + frame.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
      }
      // The transcript starts below it.
      const words = textElement(container, "The first words of the conversation");
      expect(frames.frame(words).y).toBeGreaterThanOrEqual(box.y + box.height - 0.5);
    },
  );
});
