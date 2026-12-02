// @vitest-environment happy-dom

import { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  changeRunPageView,
  type HostClient,
  type TabDestination,
  type TranscriptFixtureSnapshot,
} from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { tabStoreFixture } from "@opensteer/client/test-support";
import type { TabId } from "@opensteer/core";

/*
 * The strip of places under a conversation's bar. What can go wrong:
 * - it lists the place the Run page already pictures, open or folded, or
 *   beside a page the page in front, so one place shows twice;
 * - it misses a place the conversation's handed-out work holds, or an app it
 *   opened, or puts an idle place before one an agent works in;
 * - a chip opens a sibling of what it names, or opens it outside this
 *   conversation;
 * - it stands as an empty row, or leaves the transcript's inset behind when
 *   it goes;
 * - it starts a picture or a stream to say what it says.
 */

const deploymentId = "deployment";
/** The mock conversation whose pages, phone and handed-out task the strip names. */
const threadId = "thr_00000000-0000-4000-8000-000000000001";

const harness = vi.hoisted(() => ({
  dispatch: vi.fn(),
  height: 44,
  routes: [] as { name: string; params?: object }[],
}));

vi.mock("react-native", () => {
  type Props = {
    readonly accessibilityHint?: string;
    readonly accessibilityLabel?: string;
    readonly accessibilityRole?: string;
    readonly children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    readonly disabled?: boolean;
    readonly onLayout?: (event: { nativeEvent: { layout: { height: number } } }) => void;
    readonly onPress?: () => void;
    readonly testID?: string;
  };
  const contents = (props: Props) =>
    typeof props.children === "function" ? props.children({ pressed: false }) : props.children;
  const View = (props: Props) => {
    const { onLayout } = props;
    useLayoutEffect(() => onLayout?.({ nativeEvent: { layout: { height: harness.height } } }));
    return (
      <div aria-label={props.accessibilityLabel} data-testid={props.testID}>
        {contents(props)}
      </div>
    );
  };
  return {
    Image: (props: { readonly source: { readonly uri: string } }) => <img src={props.source.uri} />,
    Platform: { OS: "ios" },
    Pressable: (props: Props) => (
      <button
        aria-label={props.accessibilityLabel}
        disabled={props.disabled === true}
        role={props.accessibilityRole}
        title={props.accessibilityHint}
        onClick={props.onPress}
      >
        {contents(props)}
      </button>
    ),
    ScrollView: View,
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    View,
    useWindowDimensions: () => ({ fontScale: 1, height: 844, width: 390 }),
  };
});
vi.mock("react-native-reanimated", async () => {
  const { View } = await import("react-native");
  return { default: { View } };
});
vi.mock("../ui/motion.js", () => ({ descend: undefined, exit: undefined }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/screen.js", () => ({
  useGutter: () => 16,
  useLayout: () => ({ readingWidth: 358 }),
}));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/symbol.js", () => ({
  Symbol: ({ name }: { readonly name: string }) => <i data-symbol={name} />,
}));
vi.mock("../ui/address-text.js", () => ({ HostLine: () => null }));
vi.mock("../computers/app-mark.js", () => ({ AppMark: () => <i data-app-mark /> }));
vi.mock("../browser/acting-dot.js", () => ({
  ActingDot: () => <i data-acting />,
  agentWorkingLabel: "Agent working",
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ name, params, type: "PUSH" }) },
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => ({ index: harness.routes.length - 1, routes: harness.routes }),
  }),
  useNavigationState: <T,>(select: (state: object) => T) =>
    select({ index: harness.routes.length - 1, routes: harness.routes }),
}));

const { SurfaceStrip, conversationPlaces } = await import("./surface-strip.js");
const { useOpenPlace } = await import("../tabs/viewer-open.js");
const { tabRoute } = await import("../browser/surface-route.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
  harness.dispatch.mockReset();
  harness.height = 44;
  harness.routes = [];
});

/** The mock Host, with who acts in which tab and which tab each Run is in set by the test. */
async function world() {
  const loaded = new MockHostClient({ latencyMs: 0 });
  clients.push(loaded);
  await loaded.load();
  let current: TranscriptFixtureSnapshot = loaded.getSnapshot();
  const listeners = new Set<() => void>();
  const activity = new Map<string, readonly { readonly threadId: string }[]>();
  const activityListeners = new Map<string, Set<() => void>>();
  const runPlaces = new Map<string, string>();
  const runPlaceListeners = new Map<string, Set<() => void>>();
  const own: Partial<HostClient> = {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    placeActivity: (tabId: string) => (activity.get(tabId) ?? []) as never,
    subscribePlaceActivity: (tabId: string, listener: () => void) => {
      const held = activityListeners.get(tabId) ?? new Set();
      activityListeners.set(tabId, held.add(listener));
      return () => held.delete(listener);
    },
    runPlace: (runId: string) => {
      const tabId = runPlaces.get(runId);
      return (tabId === undefined ? null : { runId, data: { tabId } }) as never;
    },
    subscribeRunPlace: (runId: string, listener: () => void) => {
      const held = runPlaceListeners.get(runId) ?? new Set();
      runPlaceListeners.set(runId, held.add(listener));
      return () => held.delete(listener);
    },
    // Nothing the strip says needs a picture or a stream.
    activateTab: vi.fn(),
    observeThread: vi.fn(() => () => undefined),
    retainBrowserWatch: vi.fn(),
  };
  const client = new Proxy(loaded, {
    get: (target, key) => {
      if (key in own) return own[key as keyof HostClient];
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as HostClient;
  return {
    client,
    own,
    acting(tabId: string, threadIds: readonly string[]) {
      act(() => {
        activity.set(
          tabId,
          threadIds.map((id) => ({ threadId: id })),
        );
        activityListeners.get(tabId)?.forEach((listener) => listener());
      });
    },
    /** The Run `runId` is in the tab `tabId` now. */
    runIn(runId: string, tabId: string) {
      act(() => {
        runPlaces.set(runId, tabId);
        runPlaceListeners.get(runId)?.forEach((listener) => listener());
      });
    },
    /** The Run page shows `runId`'s place as `shown`. */
    page(shown: "none" | "folded" | "row" | "page", runId: string | null) {
      act(() => changeRunPageView(client, threadId, (view) => ({ ...view, runId, shown })));
    },
    move(next: TranscriptFixtureSnapshot) {
      act(() => {
        current = next;
        listeners.forEach((listener) => listener());
      });
    },
    snapshot: () => current,
  };
}

function Opened(props: {
  readonly beside?: boolean;
  readonly client: HostClient;
  readonly onInset: (inset: number) => void;
  readonly runId?: string | null;
}): ReactNode {
  // As the conversation opens a place: that exact tab, from this conversation.
  const open: (destination: TabDestination) => void = useOpenPlace(deploymentId, threadId);
  return (
    <SurfaceStrip
      beside={props.beside === true}
      hostClient={props.client}
      onInset={props.onInset}
      onOpen={open}
      runId={props.runId ?? null}
      threadId={threadId}
      top={100}
    />
  );
}

function render(node: ReactNode): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(node));
  return container;
}

/** The chips' names, in the order the strip draws them. */
function chips(container: HTMLElement): string[] {
  return [
    ...container.querySelectorAll<HTMLButtonElement>('[data-testid="surface-strip"] button'),
  ].map((chip) => chip.getAttribute("aria-label")!);
}

describe("the strip of a conversation's places", () => {
  it("lists every place the conversation and its handed-out work hold, working ones first, while no Run page shows", async () => {
    const w = await world();
    const places = conversationPlaces(w.snapshot(), threadId);
    // Its own pages and the phone the task it handed out works on.
    expect(places.length).toBeGreaterThan(2);
    const onInset = vi.fn();
    const container = render(<Opened client={w.client} onInset={onInset} />);
    expect(chips(container)).toEqual(places.map(({ title }) => title));
    expect(onInset).toHaveBeenLastCalledWith(44);
    const last = places.at(-1)!;
    w.acting(last.key, [threadId]);
    expect(chips(container)[0]).toBe(`${last.title}, agent working`);
    expect(container.querySelectorAll("[data-acting]")).toHaveLength(1);
    // Another conversation's agent acting there is not this one's.
    w.acting(last.key, ["thr_00000000-0000-4000-8000-000000000002"]);
    expect(chips(container)).toEqual(places.map(({ title }) => title));
    expect(w.own.activateTab).not.toHaveBeenCalled();
    expect(w.own.observeThread).not.toHaveBeenCalled();
    expect(w.own.retainBrowserWatch).not.toHaveBeenCalled();
  });

  it.each(["page", "row"] as const)(
    "stays hidden and clears its inset while the Run page is open above the pane as a %s",
    async (shown) => {
      const w = await world();
      const places = conversationPlaces(w.snapshot(), threadId);
      const onInset = vi.fn();
      w.runIn("run_live", places[0]!.key);
      const container = render(<Opened client={w.client} onInset={onInset} />);
      expect(chips(container)).toEqual(places.map(({ title }) => title));
      w.page(shown, "run_live");
      expect(container.querySelector('[data-testid="surface-strip"]')).toBeNull();
      expect(onInset).toHaveBeenLastCalledWith(0);
      // Once folded into the header or ended, the strip returns cleanly.
      w.page("folded", "run_live");
      expect(chips(container)).toEqual(places.slice(1).map(({ title }) => title));
      w.page("none", null);
      expect(chips(container)).toEqual(places.map(({ title }) => title));
    },
  );

  it("leaves out the place the folded Run page already pictures in the header", async () => {
    const w = await world();
    const places = conversationPlaces(w.snapshot(), threadId);
    const pictured = places[0]!;
    w.runIn("run_live", pictured.key);
    const container = render(<Opened client={w.client} onInset={() => undefined} />);
    w.page("folded", "run_live");
    expect(chips(container)).toEqual(places.slice(1).map(({ title }) => title));
    // The Run moves on to another tab: that one is pictured, and the first is listed again.
    w.runIn("run_live", places[1]!.key);
    expect(chips(container)).toEqual(
      places.filter((_, index) => index !== 1).map(({ title }) => title),
    );
    w.page("none", null);
    expect(chips(container)).toEqual(places.map(({ title }) => title));
  });

  it("beside a page, leaves out the page in front and the place the Run is in", async () => {
    const w = await world();
    const places = conversationPlaces(w.snapshot(), threadId);
    w.runIn("run_live", places[0]!.key);
    harness.routes = [
      { name: "Home" },
      { name: "WorkspaceBrowser", params: tabRoute(deploymentId, places[1]!.key as TabId) },
    ];
    const container = render(
      <Opened beside client={w.client} onInset={() => undefined} runId="run_live" />,
    );
    expect(chips(container)).toEqual(places.slice(2).map(({ title }) => title));
  });

  it("opens exactly the tab a chip names, from this conversation", async () => {
    const w = await world();
    const places = conversationPlaces(w.snapshot(), threadId);
    const container = render(<Opened client={w.client} onInset={() => undefined} />);
    const chip = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === places[1]!.title,
    )!;
    expect(chip.title).toMatch(/^Opens this /u);
    act(() => chip.click());
    expect(harness.dispatch).toHaveBeenCalledExactlyOnceWith({
      name: "WorkspaceBrowser",
      params: tabRoute(deploymentId, places[1]!.destination.tabId, threadId),
      type: "PUSH",
    });
  });

  it("is not drawn, and takes back its inset, once the conversation holds no place", async () => {
    const w = await world();
    const onInset = vi.fn();
    const container = render(<Opened client={w.client} onInset={onInset} />);
    expect(chips(container).length).toBeGreaterThan(0);
    w.move({ ...w.snapshot(), tabs: tabStoreFixture([]) });
    expect(container.querySelector('[data-testid="surface-strip"]')).toBeNull();
    expect(onInset).toHaveBeenLastCalledWith(0);
  });
});
