// @vitest-environment happy-dom
import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import {
  BrowserProfileIdSchema,
  pinnedTabsFullWords,
  pinnedTabsMax,
  type TabId,
} from "@opensteer/core";
import { act, useImperativeHandle, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pressHardwareBack } from "../../test-support/tab-screen-mocks.js";
import { pinPlate, pinPlatePlace, pinTilePlace } from "../tabs/pin-plate.js";

/*
 * Holding Tabs, as a finger does it, over the mock Host's tabs. What can go wrong:
 * - the hold raises nothing, raises an empty glass, or takes the press that opens Tabs;
 * - sliding names or opens another pin than the one under the finger;
 * - letting go off the glass opens something, or letting go on the button puts the pins away
 *   before one can be tapped;
 * - a touch the system takes away, another screen, or Back leaves the pins up;
 * - the tab in front is opened again, or is offered a pin it has or cannot take;
 * - pinning from it says nothing, fails in silence, or goes past the limit;
 * - what it says covers the question, or the call, standing on that screen's bar;
 * - a screen reader has no way to the pins.
 */

const anchor = { height: 48, width: 56, x: 326, y: 762 };
const pane = { height: 844, width: 390, x: 0, y: 0 };
const insets = { bottom: 34, left: 0, right: 0, top: 59 };

interface Gesture {
  readonly activateAfterLongPress: number;
  readonly enabled: boolean;
  readonly onActivate: (event: { x: number; y: number }) => void;
  readonly onDeactivate: (event: { canceled: boolean; x: number; y: number }) => void;
  readonly onUpdate: (event: { x: number; y: number }) => void;
}
const harness = vi.hoisted(() => ({
  client: null as HostClient | null,
  gesture: null as null | Gesture,
  /** What watches the finger on the UI thread, run by the test as a frame would. */
  reactions: new Set<() => void>(),
  ticks: 0,
}));

vi.mock("react-native", async () => {
  const base = (await import("../../test-support/tab-screen-mocks.js")).reactNative;
  return {
    ...base,
    StyleSheet: { ...base.StyleSheet, absoluteFill: {} },
    View: (
      props: Parameters<typeof base.View>[0] & {
        readonly onLayout?: unknown;
        readonly ref?: Ref<{ measureInWindow: (said: (...box: number[]) => void) => void }>;
      },
    ) => {
      const box = props.onLayout === undefined ? anchor : pane;
      useImperativeHandle(props.ref, () => ({
        measureInWindow: (said) => said(box.x, box.y, box.width, box.height),
      }));
      return base.View(props);
    },
  };
});
vi.mock("react-native-gesture-handler", () => ({
  GestureDetector: ({ children }: { readonly children?: ReactNode }) => children,
  usePanGesture: (gesture: Gesture) => (harness.gesture = gesture),
}));
vi.mock("react-native-worklets", () => ({
  scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args),
}));
vi.mock("react-native-reanimated", async () => {
  const { useEffect, useRef, useState } = await import("react");
  const base = (await import("../../test-support/tab-screen-mocks.js")).reanimated;
  return {
    ...base,
    useAnimatedReaction: (
      read: () => unknown,
      react: (now: unknown, before: unknown) => void,
    ): void => {
      const latest = useRef({ react, read });
      latest.current = { react, read };
      const before = useRef<unknown>(null);
      useEffect(() => {
        const run = () => {
          const now = latest.current.read();
          latest.current.react(now, before.current);
          before.current = now;
        };
        run();
        harness.reactions.add(run);
        return () => void harness.reactions.delete(run);
      }, []);
    },
    useSharedValue: <T,>(value: T) => useState(() => ({ value }))[0],
  };
});
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Medium: "medium" },
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  impactAsync: async () => undefined,
  notificationAsync: async () => undefined,
  selectionAsync: async () => void harness.ticks++,
}));
vi.mock("../ui/motion.js", async () => ({
  ...(await import("../../test-support/tab-screen-mocks.js")).motion,
  bubblePop: {},
}));
vi.mock(
  "../ui/glass.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).glass,
);
vi.mock(
  "../ui/primitives.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).primitives,
);
vi.mock(
  "../thread/shelf/place-mark.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).placeMark,
);
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../browser/acting-dot.js", () => ({ agentWorkingLabel: "Agent working" }));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => insets }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useSelectedHostClient: () => harness.client,
}));
vi.mock("./bottom-bar.js", () => ({
  bottomBarRim: 0,
  useBottomBar: () => ({ bottom: 34, column: {}, height: 48, left: 8, right: 8, width: 374 }),
}));
vi.mock("../ui/toast.js", () => ({
  FloatingToast: (props: {
    readonly bottom: number;
    readonly notice: { readonly message: string } | null;
  }) =>
    props.notice === null ? null : (
      <p data-bottom={props.bottom} role="status">
        {props.notice.message}
      </p>
    ),
  toastGap: 8,
}));

const { PinsLayer } = await import("./pins-layer.js");
const { TabsHold, usePinChoice, useStandsAtFoot } = await import("../tabs/pins.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
const hosts: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  Object.assign(harness, { client: null, gesture: null, ticks: 0 });
  harness.reactions.clear();
  document.body.replaceChildren();
});

const reading = "Your reading list";
const pinnedTitles = ["Friday dinner", "Q4 roadmap – Linear", "Ferry tracker"];

/** A view at the foot of a tab's screen, its top edge there in the window. */
function Foot(props: { readonly height?: number; readonly tabId: TabId; readonly top: number }) {
  const { height = 48, tabId, top } = props;
  useImperativeHandle(
    useStandsAtFoot(tabId) as Ref<unknown>,
    () => ({
      measureInWindow: (said: (...box: number[]) => void) => said(0, top, pane.width, height),
    }),
    [height, top],
  );
  return null;
}

async function mount(
  options: {
    front?: string | null;
    holds?: boolean;
    pinned?: string[];
    /** Views at the foot of screens, by the title of the tab each shows. */
    standing?: readonly { height?: number; on: string; top: number }[];
  } = {},
) {
  const host = new MockHostClient({ automations: "absent", latencyMs: 0 });
  hosts.push(host);
  await host.load();
  harness.client = host;
  for (const title of options.pinned ?? pinnedTitles)
    await host.organizeTabs({ group: null, pinned: true, tabIds: [idOf(host, title)] });
  const front = options.front == null ? null : idOf(host, options.front);
  const opened: TabId[] = [];
  const pressed = vi.fn();
  function PinItem({ tabId }: { readonly tabId: TabId }) {
    const choice = usePinChoice(host, tabId);
    return choice === null ? null : <button onClick={choice.onPress}>{choice.label}</button>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const show = (screen: string) =>
    act(async () =>
      root.render(
        <PinsLayer screen={screen}>
          {options.holds === false ? null : (
            <TabsHold front={front} onOpen={(tabId) => opened.push(tabId)}>
              {(actions) => (
                <button
                  data-actions={actions.accessibilityActions?.map(({ label }) => label).join()}
                  onClick={pressed}
                  onFocus={() =>
                    actions.onAccessibilityAction?.({
                      nativeEvent: { actionName: "pins" },
                    } as never)
                  }
                >
                  Tabs
                </button>
              )}
            </TabsHold>
          )}
          {front === null ? null : <PinItem tabId={front} />}
          {options.standing?.map(({ on, ...foot }, index) => (
            <Foot key={index} tabId={idOf(host, on)} {...foot} />
          ))}
        </PinsLayer>,
      ),
    );
  await show("first");
  const find = (testID: string) =>
    container.querySelector<HTMLElement>(`[data-testid="${testID}"]`);
  const raised = () =>
    [...container.querySelectorAll<HTMLElement>('[data-testid^="raised-pin"][aria-label]')]
      .filter((each) => each.tagName === "BUTTON" && each.dataset["testid"] !== "raised-pins-scrim")
      .map((each) => each.getAttribute("aria-label")!.split(", ")[0]!);
  const plate = () => pinPlate(raised().length, pane.width - 16);
  /** The middle of a place on the raised glass, from the button's corner as a finger is told. */
  const over = (index: number) => {
    const at = pinPlatePlace({
      anchor,
      beside: false,
      edge: { left: 8, right: 8, top: 67 },
      pane,
      plate: plate(),
    });
    const tile = pinTilePlace(plate(), index);
    return {
      x: at.x + tile.start + plate().tile / 2 - anchor.x,
      y: at.y + tile.top + plate().tile / 2 - anchor.y,
    };
  };
  return {
    button: (label: string) => {
      const found = [...container.querySelectorAll("button")].find(
        (each) => each.textContent === label,
      );
      if (!found) throw new Error(`No button ${label}`);
      return found;
    },
    container,
    find,
    front,
    hold: () => act(async () => harness.gesture!.onActivate({ x: 28, y: 24 })),
    host,
    /** The name over the glass. */
    named: () => container.querySelector('[data-testid="raised-pins-label"]')?.textContent ?? null,
    letGo: (at: { x: number; y: number } | null) =>
      act(async () =>
        harness.gesture!.onDeactivate({ canceled: at === null, ...(at ?? { x: 0, y: 0 }) }),
      ),
    opened,
    over,
    pressed,
    raised,
    said: () => container.querySelector('[role="status"]')?.textContent ?? null,
    saidAt: () =>
      Number(container.querySelector<HTMLElement>('[role="status"]')!.dataset["bottom"]),
    show,
    slide: (at: { x: number; y: number }) =>
      act(async () => {
        harness.gesture!.onUpdate(at);
        for (const run of harness.reactions) run();
      }),
  };
}

function idOf(host: MockHostClient, title: string): TabId {
  const tab = [...host.getSnapshot().tabs.rows.values()].find((row) => row.title === title);
  if (!tab) throw new Error(`No seeded tab ${title}`);
  return tab.tabId;
}
const pinsOf = (host: MockHostClient) =>
  host
    .getSnapshot()
    .tabs.layout.items.flatMap((item) => (item.kind === "tab" && item.pinned ? [item.tabId] : []));

describe("holding Tabs", () => {
  it("raises the pins, names the one under the finger, and opens it as the finger lets go", async () => {
    const world = await mount();
    expect(harness.gesture).toMatchObject({ activateAfterLongPress: 350, enabled: true });
    expect(world.find("raised-pins")).toBeNull();
    await world.hold();
    expect(world.raised()).toEqual(pinnedTitles);
    expect(world.named()).toBe("Slide to a tab");
    await world.slide(world.over(2));
    expect(world.named()).toContain("Ferry tracker");
    await world.slide(world.over(1));
    expect(world.named()).toBe("Q4 roadmap – Linear, Work");
    // One tick for each tile passed onto.
    expect(harness.ticks).toBe(2);
    await world.letGo(world.over(1));
    expect(world.opened).toEqual([idOf(world.host, "Q4 roadmap – Linear")]);
    expect(world.find("raised-pins")).toBeNull();
    expect(world.pressed).not.toHaveBeenCalled();
  });

  it("opens nothing let go away from the glass, or when the touch is taken away", async () => {
    const world = await mount();
    await world.hold();
    await world.slide({ x: -200, y: -500 });
    await world.letGo({ x: -200, y: -500 });
    expect(world.find("raised-pins")).toBeNull();
    await world.hold();
    await world.slide(world.over(0));
    await world.letGo(null);
    expect(world.find("raised-pins")).toBeNull();
    expect(world.opened).toEqual([]);
  });

  it("stays up to be tapped when let go on the button, until a pin, the dim or Back", async () => {
    const world = await mount();
    const raise = async () => {
      await world.hold();
      await world.letGo({ x: 30, y: 20 });
    };
    await raise();
    expect(world.raised()).toEqual(pinnedTitles);
    // With no finger sliding there is nothing to name.
    expect(world.find("raised-pins-label")).toBeNull();
    const dinner = idOf(world.host, "Friday dinner");
    await act(async () => world.find(`raised-pin:${dinner}`)!.click());
    expect(world.opened).toEqual([dinner]);
    expect(world.find("raised-pins")).toBeNull();
    await raise();
    await act(async () => world.find("raised-pins-scrim")!.click());
    expect(world.find("raised-pins")).toBeNull();
    await raise();
    await act(async () => void expect(pressHardwareBack()).toBe(true));
    expect(world.find("raised-pins")).toBeNull();
    expect(pressHardwareBack()).toBe(false);
    expect(world.opened).toHaveLength(1);
  });

  it("goes away when another screen comes up", async () => {
    const world = await mount();
    await world.hold();
    await world.show("second");
    expect(world.find("raised-pins")).toBeNull();
    await world.letGo(world.over(0));
    expect(world.opened).toEqual([]);
  });

  it("leaves the button as it was where there is nothing to raise", async () => {
    const world = await mount({ pinned: [] });
    expect(harness.gesture!.enabled).toBe(false);
    expect(world.button("Tabs").dataset["actions"]).toBeUndefined();
    await act(async () => world.button("Tabs").click());
    expect(world.pressed).toHaveBeenCalledOnce();
  });

  it("gives a screen reader the pins as an action of the button", async () => {
    const world = await mount();
    expect(world.button("Tabs").dataset["actions"]).toBe("Show pinned tabs");
    await act(async () => world.button("Tabs").focus());
    expect(world.raised()).toEqual(pinnedTitles);
    expect(world.find("raised-pins")!.getAttribute("aria-modal")).toBe("true");
    expect(world.find("raised-pins-label")).toBeNull();
  });

  it("takes a pin away as another device unpins it, and itself with the last", async () => {
    const world = await mount({ pinned: ["Friday dinner"] });
    await world.hold();
    expect(world.raised()).toEqual(["Friday dinner"]);
    await act(async () => {
      await world.host.organizeTabs({
        group: null,
        pinned: false,
        tabIds: [idOf(world.host, "Friday dinner")],
      });
    });
    expect(world.find("raised-pins")).toBeNull();
  });
});

describe("over a tab", () => {
  it("offers to pin the one in front first, and says where it went", async () => {
    const world = await mount({ front: reading });
    await world.hold();
    expect(world.raised()).toEqual(["Pin this tab", ...pinnedTitles]);
    await world.slide(world.over(0));
    expect(world.named()).toBe("Pin this tab");
    await world.letGo(world.over(0));
    expect(pinsOf(world.host).at(-1)).toBe(world.front);
    expect(world.said()).toBe("Pinned. Hold Tabs to reach it.");
    expect(world.opened).toEqual([]);
  });

  it("does not open the pin already in front, nor offer to pin it", async () => {
    const world = await mount({ front: "Friday dinner" });
    await world.hold();
    expect(world.raised()).toEqual(pinnedTitles);
    await world.letGo(world.over(0));
    expect(world.opened).toEqual([]);
    expect(world.find("raised-pins")).toBeNull();
  });

  it("pins and unpins from its own menu, and tells where to find it when Tabs can't be held", async () => {
    const world = await mount({ front: reading, holds: false });
    await act(async () => world.button("Pin tab").click());
    expect(pinsOf(world.host)).toContain(world.front);
    expect(world.said()).toBe("Pinned. Find it on Tabs.");
    await act(async () => world.button("Unpin tab").click());
    expect(pinsOf(world.host)).not.toContain(world.front);
    expect(world.said()).toBe("Unpinned.");
  });

  it("says so over the bar, and over whatever stands on it on that tab's screen", async () => {
    // The bar is 48 tall and 34 up, and the words leave 8 over it.
    const alone = await mount({ front: reading });
    await act(async () => alone.button("Pin tab").click());
    expect(alone.saidAt()).toBe(34 + 48 + 8);
    const asked = await mount({
      front: reading,
      standing: [
        { on: reading, top: 762 },
        // A question on the bar; a call's dock with no call; a page under this one in the stack.
        { on: reading, top: 706 },
        { height: 0, on: reading, top: 400 },
        { on: "Friday dinner", top: 300 },
      ],
    });
    await act(async () => asked.button("Pin tab").click());
    expect(asked.said()).toBe("Pinned. Hold Tabs to reach it.");
    expect(asked.saidAt()).toBe(pane.height - 706 + 8);
  });

  it("says when a pin did not take", async () => {
    const world = await mount({ front: reading });
    vi.spyOn(world.host, "organizeTabs").mockRejectedValueOnce(new Error("Offline."));
    await act(async () => world.button("Pin tab").click());
    expect(world.said()).toMatch(/pin/u);
    expect(pinsOf(world.host)).not.toContain(world.front);
  });

  it("offers no further pin once every place is taken, and its menu says so", async () => {
    const world = await mount({ front: reading, pinned: [] });
    const work = world.host.getSnapshot().browserProfiles.find(({ name }) => name === "Work")!;
    await act(async () => {
      for (let at = 0; at < pinnedTabsMax; at++) {
        const { tabId } = await world.host.openTab({
          kind: "page",
          profileId: BrowserProfileIdSchema.parse(work.id),
          url: `https://pinned-${at}.example/`,
        });
        await world.host.organizeTabs({ group: null, pinned: true, tabIds: [tabId] });
      }
    });
    await world.hold();
    expect(world.raised()).toHaveLength(pinnedTabsMax);
    expect(world.raised()).not.toContain("Pin this tab");
    await world.letGo(null);
    const organize = vi.spyOn(world.host, "organizeTabs");
    await act(async () => world.button("Pin tab").click());
    expect(organize).not.toHaveBeenCalled();
    expect(world.said()).toBe(pinnedTabsFullWords);
  });
});
