// @vitest-environment happy-dom

import type { NativeStackNavigationOptions as Header } from "@react-navigation/native-stack";
import { bindLocalTabs } from "../browser/local-tabs.js";
import { setup as phoneSetup } from "../phone-browser/manager.test-support.js";
import { MockHostClient } from "@opensteer/client/mock";
import {
  BrowserProfileIdSchema,
  pinnedTabsFullWords,
  pinnedTabsMax,
  TabIdSchema,
  type TabId,
} from "@opensteer/core";
import {
  createContext,
  act,
  useImperativeHandle,
  useLayoutEffect,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import {
  emitKeyboardEvent,
  pressHardwareBack,
  typeInto,
} from "../../test-support/tab-screen-mocks.js";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The one tab switcher on a phone, driven the way a person drives it: cards,
 * the menu holding one opens, a group's card and what it opens onto, the scope, the search and
 * the floating bar, over the mock Host's seeded tabs (a group mixing a page, a
 * Mac window, an Android phone's screen and an app; pages; a closed window; a stopped app).
 *
 * What can go wrong:
 * - a kind is sorted into its own section, left out, or drawn outside its group;
 * - a group is drawn as anything but one card in its place, or opens onto
 *   other tabs than its own;
 * - a search or the scope keeps tabs it should not, or loses a grouped tab;
 * - the tab this phone showed last is not the one ringed, or a card wears a ring for anything else;
 * - a close cannot be undone, or Undo brings back another tab;
 * - an agent is marked working because its task runs, not because the Host
 *   reports it acting in that very tab;
 * - an agent's mark looks like a control but opens nothing, or opens the row's
 *   tab rather than that agent's task;
 * - a row opens something other than exactly its tabId, or opens while a move
 *   is being placed;
 * - a move, group, ungroup or close sends a different layout change than the
 *   Host's organize rules expect, or a failure is swallowed;
 * - an unavailable tab hides why;
 * - a pin is drawn twice, or is lost to a search, a filter, an open group or an empty grid;
 * - pinning or unpinning cannot be undone to exactly where the tab was, its group included;
 * - a pin has no way to its agents, its place or its close, or a move lands on the wrong side;
 * - the page's tab sheet replaces the page with anything but the chosen tab, or
 *   narrows to another conversation's tabs than the one the tab was opened from;
 * - the Tabs root offers a Done with nowhere to go, goes untitled beside the
 *   vertical bar where Home's bar has no row, or keeps no room for the
 *   tab dock, or the sheet loses its Done or takes the dock's room.
 */

const harness = vi.hoisted(() => ({
  client: null as import("@opensteer/client/host").HostClient | null,
  dispatch: [] as { type: string; payload?: unknown; source?: string }[],
  goBack: 0,
  /** What the screen did to the stack, in order, while a test reads it. */
  order: null as string[] | null,
  canGoBack: true,
  focused: true,
  blurListeners: new Set<() => void>(),
  /** What asked the dock for a way back to the foot. */
  dockScroll: null as null | (() => void),
  /** Whether Search tabs last asked the dock to step aside. */
  dockYield: false,
  /** This phone's machine id, when a test wants Guest opens to place on it. */
  hereId: null as string | null,
  /** iPhone Duo's vertical bar, beside which Home has no row. */
  verticalBar: false,
  scrollOffsets: [] as number[],
  listLayout: null as
    ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void) | null,
  viewRows: null as ((first: number, last: number) => void) | null,
  listDrag: null as (() => void) | null,
  setOptions: undefined as ((options: Header | null) => void) | undefined,
  animatedStyleByElement: new WeakMap<
    Element,
    { readonly base: Record<string, unknown>; readonly evaluate: () => Record<string, unknown> }
  >(),
  state: { index: 0, routes: [{ key: "page", name: "WorkspaceBrowser" }] } as {
    index: number;
    routes: { key: string; name: string }[];
  },
}));
vi.mock("react-native", async () => {
  const base = (await import("../../test-support/tab-screen-mocks.js")).reactNative;
  return {
    ...base,
    FlatList: <T,>(
      props: Parameters<typeof base.FlatList<T>>[0] & {
        readonly onLayout?: (event: {
          nativeEvent: { layout: { width: number; height: number } };
        }) => void;
        readonly onScrollBeginDrag?: () => void;
        readonly onViewableItemsChanged?: (args: {
          viewableItems: { item: T; index: number }[];
        }) => void;
        readonly ref?: Ref<{
          scrollToOffset: (params: { animated?: boolean; offset: number }) => void;
          scrollToEnd: (params?: { animated?: boolean }) => void;
        }>;
      },
    ) => {
      if (props.testID === "tabs-grid") {
        harness.listLayout = props.onLayout ?? null;
        harness.listDrag = props.onScrollBeginDrag ?? null;
        harness.viewRows = (first, last) =>
          props.onViewableItemsChanged?.({
            viewableItems: props.data
              .map((item, index) => ({ item, index }))
              .slice(first, last + 1),
          });
      }
      useLayoutEffect(() => {
        if (props.testID === "tabs-grid") harness.viewRows?.(0, props.data.length - 1);
      }, [props.data, props.testID]);
      useImperativeHandle(props.ref, () => ({
        scrollToOffset: ({ offset }) => {
          harness.scrollOffsets.push(offset);
        },
        scrollToEnd: () => undefined,
      }));
      return base.FlatList(props);
    },
    View: (props: {
      readonly accessibilityElementsHidden?: boolean;
      readonly accessibilityLabel?: string;
      readonly accessibilityRole?: string;
      readonly accessibilityViewIsModal?: boolean;
      readonly children?: ReactNode;
      readonly collapsable?: boolean;
      readonly importantForAccessibility?: string;
      readonly testID?: string;
    }) => (
      <div
        aria-hidden={props.accessibilityElementsHidden || undefined}
        aria-label={props.accessibilityLabel}
        aria-modal={props.accessibilityViewIsModal || undefined}
        data-collapsable={props.collapsable}
        data-important-for-accessibility={props.importantForAccessibility}
        data-role={props.accessibilityRole}
        data-testid={props.testID}
      >
        {props.children}
      </div>
    ),
  };
});
vi.mock("../ui/bar-title.js", () => ({
  barGlassInset: 8,
  barItemWidth: 44,
  useBarTitleWidth: () => 200,
}));
vi.mock("../theme.js", async () => (await import("../../test-support/tab-screen-mocks.js")).theme);
vi.mock(
  "../ui/primitives.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).primitives,
);
vi.mock(
  "../thread/composer-menu.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).composerMenu,
);
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).actionLine,
);
vi.mock(
  "../ui/connection-gate.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).connectionGate,
);
vi.mock(
  "../ui/route-gate.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).routeGate,
);
vi.mock(
  "../ui/placeholder.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).placeholder,
);
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/icon-glyph.js", () => ({ IconGlyph: () => null }));
vi.mock(
  "@expo/ui/community/menu",
  async () => (await import("../../test-support/tab-screen-mocks.js")).communityMenu,
);
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  notificationAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (run: () => void) => run() }));
vi.mock(
  "react-native-keyboard-controller",
  async () => (await import("../../test-support/tab-screen-mocks.js")).keyboardController,
);
vi.mock(
  "../ui/keyboard.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).keyboard,
);
vi.mock("react-native-reanimated", async () => {
  const base = (await import("../../test-support/tab-screen-mocks.js")).reanimated;
  const animatedMarker = Symbol("animated-style");
  return {
    ...base,
    default: {
      View: ({
        accessibilityElementsHidden,
        children,
        style,
        testID,
      }: {
        readonly accessibilityElementsHidden?: boolean;
        readonly children?: ReactNode;
        readonly style?: unknown;
        readonly testID?: string;
      }) => {
        const parts = (Array.isArray(style) ? style : [style]).filter(
          (part): part is Record<PropertyKey, unknown> => typeof part === "object" && part !== null,
        );
        const dynamic = parts.find(
          (part): part is { [animatedMarker]: () => Record<string, unknown> } =>
            animatedMarker in part,
        );
        const staticBase = Object.assign(
          {},
          ...parts.filter((part) => !(animatedMarker in part)),
        ) as Record<string, unknown>;
        return (
          <div
            aria-hidden={accessibilityElementsHidden || undefined}
            data-animated-view=""
            data-testid={testID}
            ref={(node) => {
              if (node && dynamic) {
                harness.animatedStyleByElement.set(node, {
                  base: staticBase,
                  evaluate: dynamic[animatedMarker],
                });
              }
            }}
          >
            {children}
          </div>
        );
      },
    },
    useAnimatedStyle: (evaluate: () => Record<string, unknown>) => ({
      [animatedMarker]: evaluate,
    }),
  };
});
vi.mock(
  "../ui/motion.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).motion,
);
vi.mock(
  "../ui/glass.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).glass,
);
vi.mock(
  "expo-image",
  async () => (await import("../../test-support/tab-screen-mocks.js")).expoImage,
);
vi.mock(
  "../thread/shelf/place-mark.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).placeMark,
);
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => harness.hereId }));
vi.mock("../shell/bottom-bar.js", () => ({
  bottomBarHeight: 48,
  bottomBarRim: 0,
  useBottomBar: () => ({
    bottom: 8,
    column: {},
    gap: 8,
    height: 48,
    left: 8,
    margin: 0,
    right: 8,
    width: 374,
  }),
}));
vi.mock("../shell/tab-dock-room.js", () => ({
  TabDockRoomContext: createContext({
    height: 48,
    placement: "bar",
    presence: { value: 1 },
    reserve: 100,
    reserved: { value: 1 },
    width: 92,
  }),
  useTabDockScroll: (_destination: string, scrollToStart: (() => void) | null) => {
    harness.dockScroll = scrollToStart;
  },
  useTabDockYield: (active: boolean) => {
    harness.dockYield = active;
  },
}));
vi.mock("../ui/sheet-bar.js", () => import("../../test-support/sheet-bar-mock.js"));
vi.mock("../browser/acting-dot.js", () => ({
  ActingDot: () => null,
  agentWorkingLabel: "Agent working",
}));
vi.mock("../browser/agent-marks.js", () => ({
  AgentMarks: (props: {
    readonly agents: readonly { readonly title: string; readonly acting: boolean }[];
  }) => (
    <i
      data-acting={props.agents.map(({ acting }) => String(acting)).join(",")}
      data-agents={props.agents.map(({ title }) => title).join(",")}
    />
  ),
}));
vi.mock("../computers/app-mark.js", () => ({
  MacAppIcon: (props: { readonly app: { readonly bundleId: string } }) => (
    <i data-app-icon={props.app.bundleId} />
  ),
}));
vi.mock("../client/mobile-client.js", () => ({
  operationDetail: (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback,
}));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { readonly children?: ReactNode }) => <main>{children}</main>,
  useListContentInsets: () => ({}),
  useReadingColumn: () => ({}),
}));
vi.mock("../ui/pane.js", () => ({
  useTopBand: () => ({ under: 24 }),
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 24 }),
}));
vi.mock("../ui/vertical-bar.js", () => ({ useVerticalBar: () => harness.verticalBar }));
vi.mock("../ui/mobile-client-context.js", () => {
  const snapshot = () => ({
    selection: {
      deploymentId: harness.client?.getSnapshot().deploymentId ?? deploymentId,
      hostClient: harness.client,
    },
  });
  return {
    useMobileSelector: (select: (value: unknown) => unknown) => select(snapshot()),
    useMobileState: snapshot,
  };
});
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => null,
  useAttachedHost: () => harness.client,
}));
// Entering a root is `openTopLevel`'s own business (top-level.test.ts): here, what the sheet asks.
vi.mock("../top-level.js", () => ({
  enterTopLevel: (
    navigation: { dispatch: (action: object) => void },
    target: { name: string; params: object },
  ) => {
    navigation.dispatch({ payload: target, type: "ENTER" });
    return true;
  },
}));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { setParams: (params: object) => ({ payload: { params }, type: "SET_PARAMS" }) },
  StackActions: {
    push: (name: string, params?: object) => ({ payload: { name, params }, type: "PUSH" }),
  },
  useIsFocused: () => harness.focused,
  useNavigation: () => ({
    setOptions: harness.setOptions,
    addListener: (event: string, listener: () => void) => {
      if (event === "blur") harness.blurListeners.add(listener);
      return () => {
        if (event === "blur") harness.blurListeners.delete(listener);
      };
    },
    dispatch: (action: { type: string; payload?: { name?: string } }) => {
      harness.order?.push(`${action.type}${action.payload?.name ? ` ${action.payload.name}` : ""}`);
      harness.dispatch.push(action);
    },
    canGoBack: () => harness.canGoBack,
    getState: () => harness.state,
    goBack: () => {
      harness.order?.push("goBack");
      harness.goBack += 1;
    },
    isFocused: () => harness.focused,
  }),
}));

const { TabsPlace, ThreadTabsScreen } = await import("./tabs.js");
const { rememberShownTab } = await import("../tabs/last-tab.js");
const { BrowserTabsScreen } = await import("./browser-tabs.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
const roots: Root[] = [];
const hosts: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  harness.dispatch = [];
  harness.goBack = 0;
  harness.order = null;
  harness.canGoBack = true;
  harness.focused = true;
  harness.blurListeners.clear();
  harness.dockYield = false;
  harness.dockScroll = null;
  harness.hereId = null;
  harness.verticalBar = false;
  harness.scrollOffsets = [];
  harness.listLayout = null;
  harness.listDrag = null;
  harness.setOptions = undefined;
  harness.state = { index: 0, routes: [{ key: "page", name: "WorkspaceBrowser" }] };
  document.body.replaceChildren();
});

/** The seeded tabs in the Host's one order: the Launch prep group first, then the rest. */
const launchPrep = ["Your reading list", "Launch plan", "Pixel 7", "Ferry tracker"];
const outside = [
  "Le Petit Jardin",
  "Confirm your reservation",
  "Friday dinner",
  "storage documentation",
  "Launch brief",
  "Coffee shortlist",
  "Flight award alerts",
  "Q4 roadmap – Linear",
  "Running shoes – Allbirds",
  "Old draft",
  "Inventory sync",
];

function Stack({ deploymentId, threadId }: { deploymentId: string; threadId: string | null }) {
  const [header, setHeader] = useState<Header | null>(null);
  harness.setOptions = setHeader;
  return (
    <>
      <div data-stack-bar>
        {typeof header?.headerTitle === "function"
          ? header.headerTitle({ children: "Tabs" })
          : null}
        {header?.headerRight?.({})}
      </div>
      {threadId === null ? (
        <TabsPlace
          deploymentId={deploymentId}
          onHeaderChange={harness.verticalBar ? undefined : setHeader}
        />
      ) : (
        <ThreadTabsScreen route={{ params: { deploymentId, originThreadId: threadId } }} />
      )}
    </>
  );
}

async function mount(
  screen: "tabs" | "sheet" | "thread" = "tabs",
  threadId: string | null = null,
  /** What differs in this Home before anything is drawn from it. */
  differ: (host: MockHostClient) => void = () => undefined,
) {
  const host = new MockHostClient({
    automations: "absent",
    latencyMs: 0,
  });
  hosts.push(host);
  await host.load();
  const actualDeploymentId = host.getSnapshot().deploymentId!;
  // The world holds still: an agent acts in a tab only when this test says so.
  const places = host.scriptPlaces();
  differ(host);
  harness.client = host;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      screen !== "sheet" ? (
        <Stack deploymentId={actualDeploymentId} threadId={screen === "thread" ? threadId : null} />
      ) : (
        <BrowserTabsScreen
          route={
            {
              params: {
                deploymentId: actualDeploymentId,
                tabId: idOf(host, "Your reading list"),
                ...(threadId === null ? {} : { threadId }),
              },
            } as never
          }
        />
      ),
    ),
  );
  return { container, deploymentId: actualDeploymentId, host, places };
}

function idOf(host: MockHostClient, title: string): TabId {
  const tab = [...host.getSnapshot().tabs.rows.values()].find((row) => row.title === title);
  if (!tab) throw new Error(`No seeded tab ${title}`);
  return tab.tabId;
}
function groupOf(host: MockHostClient, name: string) {
  const item = host
    .getSnapshot()
    .tabs.layout.items.find((entry) => entry.kind === "group" && entry.group.name === name);
  if (item?.kind !== "group") throw new Error(`No group ${name}`);
  return item.group;
}
/** The rows in the order drawn, by title. */
function rowTitles(container: HTMLElement): string[] {
  return [...container.querySelectorAll<HTMLButtonElement>('button[data-testid^="tab:"]')].map(
    (button) => button.getAttribute("aria-label")!.split(", ")[0]!,
  );
}
function row(container: HTMLElement, title: string): HTMLButtonElement {
  const found = [
    ...container.querySelectorAll<HTMLButtonElement>('button[data-testid^="tab:"]'),
  ].find((button) => button.getAttribute("aria-label")?.startsWith(`${title}, `));
  if (!found) throw new Error(`No row for ${title}: ${rowTitles(container).join(" | ")}`);
  return found;
}
/** A tab's card face: its picture's press, with its close and who is in the tab over it. */
function card(container: HTMLElement, title: string): HTMLElement {
  return row(container, title).parentElement!;
}
function menuChoice(container: HTMLElement, menu: string, label: string): HTMLButtonElement {
  const found = [
    ...(container.querySelector(`[aria-label="${menu}"]`)?.querySelectorAll("button") ?? []),
  ].find((button) => button.textContent === label);
  if (!found) throw new Error(`No ${label} in ${menu}`);
  return found;
}
function button(container: HTMLElement, label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find(
    (candidate) =>
      candidate.textContent === label || candidate.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`No button ${label}`);
  return found;
}
async function press(target: HTMLElement): Promise<void> {
  await act(async () => target.click());
}
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  await vi.waitFor(
    () => {
      if (!condition()) throw new Error(`Never happened: ${what}`);
    },
    { timeout: 2_000 },
  );
}
function pushes(): unknown[] {
  return harness.dispatch.filter(({ type }) => type === "PUSH").map(({ payload }) => payload);
}
/** The cards in the order drawn: each tab by its title, each group as `[name]`. */
function cardLabels(container: HTMLElement): string[] {
  return [
    ...container.querySelectorAll<HTMLButtonElement>(
      'button[data-testid^="tab:"], button[data-testid="group-card"]',
    ),
  ].map((each) =>
    each.dataset["testid"] === "group-card"
      ? `[${each.getAttribute("aria-label")!.split(", ")[0]!}]`
      : each.getAttribute("aria-label")!.split(", ")[0]!,
  );
}
function scope(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [
    ...container.querySelectorAll<HTMLButtonElement>(
      '[data-menu][aria-label^="Filter tabs"] button',
    ),
  ].find((each) => each.textContent === name || each.textContent?.startsWith(`${name} (`));
  if (!found) throw new Error(`No scope ${name}`);
  return found;
}
async function openGroup(container: HTMLElement, name: string): Promise<void> {
  const found = [
    ...container.querySelectorAll<HTMLButtonElement>('button[data-testid="group-card"]'),
  ].find((each) => each.getAttribute("aria-label")?.startsWith(`${name}, `));
  if (!found) throw new Error(`No group card ${name}`);
  await press(found);
}
const omniboxLabel = "Search tabs, websites and apps";
function omniboxInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${omniboxLabel}"]`);
  if (!input) throw new Error(`No field ${omniboxLabel}`);
  return input;
}
async function search(container: HTMLElement, text: string): Promise<void> {
  await act(async () => {
    omniboxInput(container).focus();
    typeInto(container, omniboxLabel, text);
  });
}
async function submitSearch(container: HTMLElement): Promise<void> {
  await act(async () => {
    omniboxInput(container).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }),
    );
  });
}
function omniboxRows(container: HTMLElement): HTMLButtonElement[] {
  const list = container.querySelector('[data-testid="tabs-omnibox-results"]');
  return list
    ? [...list.querySelectorAll<HTMLButtonElement>('button[data-testid^="omnibox-row:"]')]
    : [];
}

describe("one mixed grid", () => {
  // A list it had shown went under the connecting gate when the connection dropped: the Host's
  // client keeps the rows and marks the inventory no longer known complete (`syncing`), and the
  // screen took "syncing and not ready" for "never listed".
  it("keeps the tabs it holds in view while the connection comes back", async () => {
    const { container, host } = await mount();
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
    // Inspect the disconnect before the mock's reconnect timer can fire.
    act(() => {
      host.goOffline();
      // What the Host's client does when its tab reads fall behind: rows stay, not complete.
      host.getSnapshot().tabs.markInventoryStale();
    });
    expect(host.getSnapshot().tabs.syncing).toBe(true);
    expect(host.connection.getSnapshot().phase).not.toBe("ready");
    expect(container.querySelector('[data-gate="connection"]')).toBeNull();
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
  });

  it("draws a group as one card in its place, which opens onto its own tabs in their order", async () => {
    const { container } = await mount();
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
    expect(container.textContent).not.toContain("Other tabs");
    await openGroup(container, "Launch prep");
    expect(cardLabels(container)).toEqual(launchPrep);
    expect(container.querySelector('[aria-label="Launch prep actions"]')).not.toBeNull();
    expect(container.querySelector('[data-role="header"]')?.getAttribute("aria-label")).toBe(
      "Launch prep, 4 tabs",
    );
    await press(button(container, "Tabs"));
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
  });

  it("says why a tab can't open, and draws a window's app icon where it has no picture", async () => {
    const { container } = await mount();
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
    expect(button(container, "Launch prep, group of 4 tabs")).toBeDefined();
    expect(row(container, "Inventory sync").getAttribute("aria-label")).toContain(
      "This plugin's server is stopped.",
    );
    expect(row(container, "Old draft").getAttribute("aria-label")).toContain("Window closed");
    expect(row(container, "Old draft").querySelector("[data-app-icon]")).toMatchObject({
      dataset: { appIcon: "com.apple.iWork.Pages" },
    });
    // Its close stands on the card's corner, and nothing else does.
    expect(
      card(container, "Old draft").querySelector('[aria-label="Close Old draft"]'),
    ).not.toBeNull();
    expect(card(container, "Old draft").querySelectorAll("button")).toHaveLength(2);
  });

  it("marks an agent working only while the Host reports it acting in that very tab", async () => {
    const { container, host, places } = await mount();
    // Build the new architecture is running and uses both pages; it acts in neither yet.
    const marks = (title: string) =>
      row(container, title).parentElement!.querySelector("i[data-agents]");
    expect(marks("Le Petit Jardin")).toMatchObject({
      dataset: { acting: "false", agents: "Build the new architecture" },
    });
    expect(marks("Confirm your reservation")).toMatchObject({ dataset: { acting: "false" } });
    const run = host
      .getSnapshot()
      .runQueue.find(
        ({ status, threadId }) =>
          status === "running" && threadId === "thr_00000000-0000-4000-8000-000000000001",
      )!;
    const now = Date.now();
    await act(async () =>
      places.apply({
        activity: {
          at: now,
          expiresAt: now + 15_000,
          generation: 1,
          geometryRevision: 1,
          order: 1,
          pointer: null,
          runId: run.id,
          seq: 1,
          tabId: idOf(host, "Confirm your reservation"),
          threadId: run.threadId,
        },
        type: "host.place-activity",
      }),
    );
    expect(marks("Confirm your reservation")).toMatchObject({ dataset: { acting: "true" } });
    expect(marks("Le Petit Jardin")).toMatchObject({ dataset: { acting: "false" } });
  });

  // Build the new architecture's question waits on the person, so its mark says so.
  it("opens an agent's task from its mark, named by its task and state, and the card its tab", async () => {
    const { container, host } = await mount();
    const line = card(container, "Le Petit Jardin");
    const mark = [...line.querySelectorAll("button")].find(
      (each) => each.getAttribute("aria-label") === "Build the new architecture, Asking",
    );
    expect(mark).toBeDefined();
    // The mark is its own control over the picture, not inside the press, and says what it waits for.
    expect(row(container, "Le Petit Jardin").contains(mark!)).toBe(false);
    expect(mark!.textContent).toBe("Needs you");
    // Everything else the tab can do is in the menu holding its card opens.
    expect(container.querySelector('[aria-label="Le Petit Jardin actions"]')).not.toBeNull();
    await press(mark!);
    await press(row(container, "Le Petit Jardin"));
    expect(pushes()).toEqual([
      {
        name: "Thread",
        params: { deploymentId, threadId: "thr_00000000-0000-4000-8000-000000000001" },
      },
      {
        name: "WorkspaceBrowser",
        params: { deploymentId, tabId: idOf(host, "Le Petit Jardin") },
      },
    ]);
  });

  it("opens exactly the tab chosen, by its tabId, whatever its kind", async () => {
    const { container, host } = await mount();
    await openGroup(container, "Launch prep");
    await press(row(container, "Pixel 7"));
    await press(row(container, "Launch plan"));
    await press(row(container, "Ferry tracker"));
    expect(pushes()).toEqual(
      ["Pixel 7", "Launch plan", "Ferry tracker"].map((title) => ({
        name: "WorkspaceBrowser",
        params: { deploymentId, tabId: idOf(host, title) },
      })),
    );
  });

  it("offers scope and computer in a single menu, counts actual tabs and keeps checked choices", async () => {
    const { container } = await mount();
    const withAgents = [
      "Launch plan",
      "Pixel 7",
      "Le Petit Jardin",
      "Confirm your reservation",
      "Friday dinner",
      "storage documentation",
      "Launch brief",
      "Flight award alerts",
    ];
    expect(scope(container, "Agents").textContent).toBe("Agents");
    expect(scope(container, "All tabs").getAttribute("aria-selected")).toBe("true");
    await press(scope(container, "Agents"));
    // Narrowed, a grouped tab is its own card, so what matches is never hidden in a group.
    await waitFor(() => !rowTitles(container).includes("Ferry tracker"), "the grid narrowed");
    expect(cardLabels(container)).toEqual(withAgents);
    expect(scope(container, "Agents").getAttribute("aria-selected")).toBe("true");
    await press(scope(container, "All tabs"));
    await press(scope(container, "Alex's iPhone"));
    await waitFor(() => rowTitles(container).length === 1, "the grid narrowed to one computer");
    expect(rowTitles(container)).toEqual(["Running shoes – Allbirds"]);
    await press(scope(container, "All computers"));
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
  });

  it.each(["new tab", "swipe"])(
    "reveals a destination outside the open group after a %s",
    async (path) => {
      const { container, host } = await mount();
      await openGroup(container, "Launch prep");
      if (path === "new tab") await press(button(container, "New tab"));
      else {
        await press(row(container, "Your reading list"));
        await act(async () => rememberShownTab(host, idOf(host, "Your reading list")));
        expect(cardLabels(container)).toEqual(launchPrep);
      }
      await act(async () => rememberShownTab(host, idOf(host, "Coffee shortlist")));
      expect(cardLabels(container)).toContain("Coffee shortlist");
      expect(row(container, "Coffee shortlist").getAttribute("aria-selected")).toBe("true");
    },
  );

  it("keeps the chosen filter until a new selection falls outside it", async () => {
    const { container, host } = await mount();
    await act(async () => rememberShownTab(host, idOf(host, "Coffee shortlist")));
    await press(scope(container, "Agents"));
    expect(cardLabels(container)).not.toContain("Coffee shortlist");
    await act(async () => rememberShownTab(host, idOf(host, "Launch brief")));
    expect(scope(container, "Agents").getAttribute("aria-selected")).toBe("true");
    await act(async () => rememberShownTab(host, idOf(host, "Coffee shortlist")));
    expect(cardLabels(container)).toContain("Coffee shortlist");
    expect(scope(container, "Agents").getAttribute("aria-selected")).toBe("false");
  });

  it("rings the tab this phone showed last, and no other", async () => {
    const { container, host } = await mount();
    const selected = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button[data-testid^="tab:"]')]
        .filter((each) => each.getAttribute("aria-selected") === "true")
        .map((each) => each.getAttribute("aria-label")!.split(", ")[0]!);
    expect(selected()).toEqual([]);
    await act(async () => rememberShownTab(host, idOf(host, "Coffee shortlist")));
    expect(selected()).toEqual(["Coffee shortlist"]);
    await act(async () => rememberShownTab(host, idOf(host, "Launch brief")));
    expect(selected()).toEqual(["Launch brief"]);
  });
});

describe("unified omnibox", () => {
  it("keeps the same focused field in a permanent native parent as results appear and disappear", async () => {
    const { container } = await mount();
    const field = omniboxInput(container);
    await act(async () => field.focus());
    // The DOM doesn't model Fabric flattening. Verify that the modal boundary already owns
    // a native view before the first character, as well as after clearing the last one.
    const parent = field.closest('[data-collapsable="false"]');
    expect(parent).not.toBeNull();
    for (const query of ["c", "co", "", " ", " coffee"]) {
      await act(async () => typeInto(container, omniboxLabel, query));
      expect(omniboxInput(container)).toBe(field);
      expect(document.activeElement).toBe(field);
      expect(field.value).toBe(query);
      expect(field.closest('[data-collapsable="false"]')).toBe(parent);
      expect(parent?.hasAttribute("aria-modal")).toBe(query.trim() !== "");
    }
  });

  it("finds tabs by title, site and group best first, and switches with arrival: new-tab", async () => {
    const { container, host } = await mount();
    await search(container, "coffee");
    const rows = omniboxRows(container);
    expect(rows[0]!.getAttribute("aria-label")).toContain("Coffee shortlist");
    expect(rows[0]!.getAttribute("aria-label")).toContain("Switch to tab");
    expect(rows[1]!.getAttribute("aria-label")).toContain("Search the web");
    await press(rows[0]!);
    expect(pushes()).toEqual([
      {
        name: "WorkspaceBrowser",
        params: { arrival: "new-tab", deploymentId, tabId: idOf(host, "Coffee shortlist") },
      },
    ]);
    // Bar resets immediately after switching.
    expect(omniboxInput(container).value).toBe("");
    expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).toBeNull();

    // Finds grouped tabs by group name.
    await search(container, "launch prep");
    const groupRows = omniboxRows(container).map((each) => each.getAttribute("aria-label")!);
    expect(groupRows[0]).toContain("Launch plan");
    expect(groupRows.some((label) => label.includes("Pixel 7"))).toBe(true);
  });

  it("keeps a Guest search in the grid until a required computer is chosen", async () => {
    const { container, host } = await mount();
    host.browserPreferences.pickBrowser({ kind: "guest" });
    const studio = host.getSnapshot().machines.find((machine) => machine.name === "Studio Mac")!;
    const open = vi.spyOn(host, "openTab");
    await search(container, "weather in tokyo");
    await submitSearch(container);
    expect(omniboxInput(container).value).toBe("weather in tokyo");
    expect(pushes()).toEqual([]);
    await press(button(container, "Open as Guest on Studio Mac"));
    await waitFor(() => pushes().length === 1, "Guest search opened");
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls.at(-1)).toEqual([
      {
        computerId: studio.id,
        guest: true,
        kind: "page",
        url: "https://www.google.com/search?q=weather%20in%20tokyo",
        viewport: { width: 390, height: 820 },
      },
    ]);
    expect(omniboxInput(container).value).toBe("");
    expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).toBeNull();
  });

  it("opens typed addresses and web searches on Return, and opens Mac and Opensteer apps", async () => {
    const { container, host } = await mount();
    host.browserPreferences.pickBrowser({ kind: "guest" });
    const phone = host.getSnapshot().machines.find((machine) => machine.name === "Alex's iPhone")!;
    harness.hereId = phone.id;
    const open = vi.spyOn(host, "openTab");
    await search(container, "stripe.com");
    await submitSearch(container);
    await waitFor(() => pushes().length === 1, "stripe.com opened");
    expect(open.mock.calls.at(-1)).toEqual([
      {
        computerId: phone.id,
        guest: true,
        kind: "page",
        url: "https://stripe.com/",
        viewport: { width: 390, height: 820 },
      },
      { typed: true },
    ]);
    expect(pushes().at(-1)).toMatchObject({
      name: "WorkspaceBrowser",
      params: { arrival: "new-tab", deploymentId },
    });

    await search(container, "weather in tokyo");
    await submitSearch(container);
    await waitFor(() => pushes().length === 2, "search opened");
    expect(open.mock.calls.at(-1)).toEqual([
      {
        computerId: phone.id,
        guest: true,
        kind: "page",
        url: "https://www.google.com/search?q=weather%20in%20tokyo",
        viewport: { width: 390, height: 820 },
      },
    ]);

    // Mac app row (Calendar has no open tab, so it leads on Return).
    await search(container, "calendar");
    await waitFor(
      () => omniboxRows(container)[0]?.getAttribute("aria-label")?.startsWith("Calendar") === true,
      "Calendar app loaded",
    );
    await submitSearch(container);
    await waitFor(() => pushes().length === 3, "Calendar opened");
    expect(open.mock.calls.at(-1)![0]).toMatchObject({
      bundleId: "com.apple.iCal",
      kind: "window",
    });

    // Opensteer app row (Trip budget leads when typing its prefix; "trip bud" avoids matching stripe.com).
    await search(container, "trip bud");
    await waitFor(
      () =>
        omniboxRows(container)[0]?.getAttribute("aria-label")?.startsWith("Trip budget") === true,
      "Trip budget loaded",
    );
    await submitSearch(container);
    await waitFor(() => pushes().length === 4, "Trip budget opened");
    expect(open.mock.calls.at(-1)![0]).toMatchObject({ kind: "plugin" });
  });

  it("makes no omnibox reads while mounting, scrolling or receiving tab updates at rest", async () => {
    const host = new MockHostClient({ automations: "absent", latencyMs: 0 });
    hosts.push(host);
    await host.load();
    const listApps = vi.spyOn(host, "listApprovedComputerApps");
    const readPlugins = host.rpc["plugins.installed.list"];
    const listPlugins = vi.fn(readPlugins);
    Object.defineProperty(host.rpc, "plugins.installed.list", { value: listPlugins });
    const loadHistory = vi.spyOn(host.browserHistory, "load");
    const listWindows = vi.spyOn(host, "listComputerAppWindows");
    harness.client = host;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () =>
      root.render(<TabsPlace deploymentId={host.getSnapshot().deploymentId!} />),
    );
    harness.listDrag?.();
    await act(async () => {
      const work = host.getSnapshot().browserProfiles.find((profile) => profile.name === "Work")!;
      await host.openTab({
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(work.id),
        url: "https://idle.example/",
      });
      host.browserHistory.changed(work.id);
    });
    expect(listApps).not.toHaveBeenCalled();
    expect(listPlugins).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(listWindows).not.toHaveBeenCalled();
  });

  it("shows Browse with only while typing with multiple profiles and uses the chosen profile", async () => {
    const { container, host } = await mount();
    host.browserPreferences.pickBrowser({ kind: "guest" });
    const open = vi.spyOn(host, "openTab");
    const work = host.getSnapshot().browserProfiles.find((profile) => profile.name === "Work")!;
    expect(container.querySelector('[aria-label^="Browse with "]')).toBeNull();
    await act(async () => omniboxInput(container).focus());
    expect(container.querySelector('[aria-label^="Browse with "]')).toBeNull();
    await search(container, "stripe.com");
    expect(container.querySelector('[aria-label="Browse with Guest"]')).not.toBeNull();
    await press(button(container, "Work · Mac mini"));
    expect(host.browserPreferences.browserChoice).toEqual({
      kind: "profile",
      profileId: work.id,
    });
    expect(container.querySelector('[aria-label="Browse with Work"]')).not.toBeNull();
    await submitSearch(container);
    await waitFor(() => pushes().length === 1, "stripe.com opened with Work");
    expect(open.mock.calls.at(-1)).toEqual([
      {
        kind: "page",
        profileId: work.id,
        url: "https://stripe.com/",
        viewport: { width: 390, height: 820 },
      },
      { typed: true },
    ]);
  });

  it("cancels and restores the dock from Cancel or tapping the scrim", async () => {
    const { container } = await mount();
    await search(container, "coffee");
    expect(harness.dockYield).toBe(true);
    expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).not.toBeNull();
    await press(button(container, "Cancel"));
    expect(omniboxInput(container).value).toBe("");
    expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).toBeNull();
    expect(harness.dockYield).toBe(false);

    await search(container, "coffee");
    await press(container.querySelector<HTMLButtonElement>('[data-testid="tabs-omnibox-scrim"]')!);
    expect(omniboxInput(container).value).toBe("");
    expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).toBeNull();
    expect(harness.dockYield).toBe(false);
  });

  it("keeps results after Android Back #1 and cancels without leaving on Android Back #2", async () => {
    const { Platform } = await import("react-native");
    const os = Platform.OS;
    Object.assign(Platform, { OS: "android" });
    try {
      const { container } = await mount();
      await search(container, "coffee");
      // Back #1 hides keyboard (fires keyboardDidHide -> blurs field), results stay open.
      await act(async () => emitKeyboardEvent("keyboardDidHide"));
      expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).not.toBeNull();
      expect(harness.dockYield).toBe(true);
      // Back #2 cancels the omnibox and consumes the event so the screen stays put.
      let handled = false;
      await act(async () => {
        handled = pressHardwareBack();
      });
      expect(handled).toBe(true);
      expect(harness.goBack).toBe(0);
      expect(omniboxInput(container).value).toBe("");
      expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).toBeNull();
      expect(harness.dockYield).toBe(false);
      // Back #3 is released so normal navigation handles it.
      let handledAfter = true;
      await act(async () => {
        handledAfter = pressHardwareBack();
      });
      expect(handledAfter).toBe(false);

      // Long-press `+` menu at rest gets first refusal on Android Back, then releases it.
      const plus = container.querySelector<HTMLButtonElement>('[data-testid="tabs-new-tab"]')!;
      await act(async () => {
        plus.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      });
      expect(container.querySelector('[data-testid="tabs-plus-menu"]')).not.toBeNull();
      let handledMenu = false;
      await act(async () => {
        handledMenu = pressHardwareBack();
      });
      expect(handledMenu).toBe(true);
      expect(container.querySelector('[data-testid="tabs-plus-menu"]')).toBeNull();
      let handledAfterMenu = true;
      await act(async () => {
        handledAfterMenu = pressHardwareBack();
      });
      expect(handledAfterMenu).toBe(false);
    } finally {
      Object.assign(Platform, { OS: os });
    }
  });

  it("opens a typed site in the sheet's underlying tab via SET_PARAMS + goBack, and yields Done to Cancel", async () => {
    harness.state = {
      index: 1,
      routes: [
        { key: "page", name: "WorkspaceBrowser" },
        { key: "sheet", name: "BrowserTabs" },
      ],
    };
    const { container, host } = await mount("sheet");
    const phone = host.getSnapshot().machines.find((machine) => machine.name === "Alex's iPhone")!;
    harness.hereId = phone.id;
    expect(
      container.querySelector('[data-testid="tabs-done-slot"]')?.getAttribute("aria-hidden"),
    ).toBeNull();
    await search(container, "stripe.com");
    expect(
      container.querySelector('[data-testid="tabs-done-slot"]')?.getAttribute("aria-hidden"),
    ).toBe("true");
    expect(
      container.querySelector('[data-testid="tabs-cancel-slot"]')?.getAttribute("aria-hidden"),
    ).toBeNull();
    const order: string[] = [];
    harness.order = order;
    await submitSearch(container);
    await waitFor(() => harness.goBack === 1, "sheet closed after opening site");
    expect(pushes()).toEqual([]);
    expect(order).toEqual(["SET_PARAMS", "goBack"]);
    const created = [...host.getSnapshot().tabs.rows.values()].find(
      (tab) => tab.url === "https://stripe.com/",
    )!;
    expect(harness.dispatch).toEqual([
      {
        payload: {
          params: {
            editAddress: false,
            popup: false,
            selectedFromTabs: true,
            tabId: created.tabId,
          },
        },
        source: "page",
        type: "SET_PARAMS",
      },
    ]);
  });

  it("widens ThreadTabs scope to All when the omnibox opens a tab outside the task", async () => {
    const id = "thr_00000000-0000-4000-8000-000000000001";
    const { container, host } = await mount("thread", id);
    expect(scope(container, "This task").getAttribute("aria-selected")).toBe("true");
    await search(container, "coffee");
    await press(omniboxRows(container)[0]!);
    expect(scope(container, "All tabs").getAttribute("aria-selected")).toBe("true");
    expect(pushes()).toEqual([
      {
        name: "WorkspaceBrowser",
        params: { arrival: "new-tab", deploymentId, tabId: idOf(host, "Coffee shortlist") },
      },
    ]);
  });

  it("shows a refusal line and keeps the results when opening fails", async () => {
    const { container, host } = await mount();
    vi.spyOn(host, "openTab").mockRejectedValueOnce(new Error("Host busy"));
    await search(container, "stripe.com");
    await submitSearch(container);
    await waitFor(() => container.querySelector('[role="status"]') !== null, "refusal line shown");
    expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).not.toBeNull();
    expect(pushes()).toEqual([]);
  });

  it("canceling or leaving an in-flight open on root Tabs or BrowserTabs never navigates or clears a newer query", async () => {
    // 1. Root Tabs: delay openTab, press Cancel, then resolve -> zero navigation.
    const rootView = await mount();
    const firstOpen = Promise.withResolvers<Awaited<ReturnType<typeof rootView.host.openTab>>>();
    const openSpy = vi.spyOn(rootView.host, "openTab").mockReturnValueOnce(firstOpen.promise);
    await search(rootView.container, "stripe.com");
    await submitSearch(rootView.container);
    await waitFor(() => openSpy.mock.calls.length === 1, "openTab called");
    await press(button(rootView.container, "Cancel"));
    // User starts a new query before the cancelled open finishes.
    await search(rootView.container, "linear");
    await act(async () => {
      firstOpen.resolve({ tabId: idOf(rootView.host, "Coffee shortlist") } as never);
    });
    expect(pushes()).toEqual([]);
    expect(omniboxInput(rootView.container).value).toBe("linear");

    // 2. BrowserTabs sheet: delay openTab, press Cancel, then resolve -> zero SET_PARAMS / goBack.
    harness.state = {
      index: 1,
      routes: [
        { key: "page", name: "WorkspaceBrowser" },
        { key: "sheet", name: "BrowserTabs" },
      ],
    };
    const sheetView = await mount("sheet");
    const sheetOpen = Promise.withResolvers<Awaited<ReturnType<typeof sheetView.host.openTab>>>();
    const sheetSpy = vi.spyOn(sheetView.host, "openTab").mockReturnValueOnce(sheetOpen.promise);
    await search(sheetView.container, "stripe.com");
    await submitSearch(sheetView.container);
    await waitFor(() => sheetSpy.mock.calls.length === 1, "sheet openTab called");
    await press(button(sheetView.container, "Cancel"));
    await act(async () => {
      sheetOpen.resolve({ tabId: idOf(sheetView.host, "Coffee shortlist") } as never);
    });
    expect(harness.dispatch).toEqual([]);
    expect(harness.goBack).toBe(0);
  });

  it("preserves an unsaved group rename draft across search/Cancel without reclaiming autoFocus, and hides/restores grid accessibility", async () => {
    const { container } = await mount();
    // Open Rename on "Launch prep" and type an unsaved draft.
    await openGroup(container, "Launch prep");
    await press(menuChoice(container, "Launch prep actions", "Rename"));
    const renameField = () =>
      container.querySelector<HTMLInputElement>('input[aria-label="Group name"]')!;
    expect(renameField().dataset.autofocus).toBe("true");
    await act(async () => typeInto(container, "Group name", "Keep my rename"));
    expect(renameField().value).toBe("Keep my rename");

    // Search in the omnibox: grid hides from screen readers on both platforms, results are modal.
    await search(container, "coffee");
    const gridWrapper = container.querySelector('[data-testid="tabs-grid"]')?.parentElement
      ?.parentElement;
    expect(gridWrapper?.getAttribute("aria-hidden")).toBe("true");
    expect(gridWrapper?.getAttribute("data-important-for-accessibility")).toBe(
      "no-hide-descendants",
    );
    const modalWrapper = container
      .querySelector('[data-testid="tabs-omnibox-results"]')
      ?.closest('[aria-modal="true"]');
    expect(modalWrapper).not.toBeNull();

    // Cancel search: rename draft survives intact, autoFocus stays false, grid accessibility restores.
    await press(button(container, "Cancel"));
    expect(renameField().value).toBe("Keep my rename");
    expect(renameField().dataset.autofocus).toBe("false");
    expect(gridWrapper?.getAttribute("aria-hidden")).toBeNull();
    expect(gridWrapper?.getAttribute("data-important-for-accessibility")).toBe("auto");
  });
});

describe("the Tabs root", () => {
  it("has no Done, keeps room in its bar for the tab dock, and goes back to its foot from it", async () => {
    const { container } = await mount();
    expect(container.querySelector('[aria-label="Done"]')).toBeNull();
    expect(container.querySelector('[aria-label="New tab"]')).not.toBeNull();
    expect(container.querySelector(`input[aria-label="${omniboxLabel}"]`)).not.toBeNull();
    const slot = container.querySelector('[data-testid="tabs-search-slot"]')!;
    expect(harness.animatedStyleByElement.get(slot)?.evaluate()).toEqual({ marginEnd: 100 });
    expect(harness.dockScroll).toEqual(expect.any(Function));
  });

  it("names itself over the grid beside the vertical bar, where Home's bar has no row to", async () => {
    const regular = (await mount()).container;
    expect(regular.querySelector('[data-testid="tabs-heading"]')).toBeNull();
    expect(regular.querySelector('[data-stack-bar] [aria-label="Filter tabs"]')).not.toBeNull();
    harness.verticalBar = true;
    const cover = (await mount()).container;
    expect(cover.querySelector("[data-stack-bar]")?.textContent).toBe("");
    expect(
      cover.querySelector('[data-testid="tabs-heading"] [aria-label="Filter tabs"]'),
    ).not.toBeNull();
  });

  it("asks the dock to step aside while the omnibox is in use, with or without a keyboard", async () => {
    const { container } = await mount();
    const field = omniboxInput(container);
    expect(harness.dockYield).toBe(false);
    await act(async () => field.focus());
    expect(harness.dockYield).toBe(true);
    await act(async () => field.blur());
    expect(harness.dockYield).toBe(false);
  });

  it("empties the omnibox from a clear control at its end on Android, where the field draws none", async () => {
    const { Platform } = await import("react-native");
    const os = Platform.OS;
    Object.assign(Platform, { OS: "android" });
    try {
      const { container } = await mount();
      expect(container.querySelector('[aria-label="Clear search"]')).toBeNull();
      await search(container, "coffee");
      expect(omniboxRows(container)[0]!.getAttribute("aria-label")).toContain("Coffee shortlist");
      await press(button(container, "Clear search"));
      expect(omniboxInput(container).value).toBe("");
      expect(container.querySelector('[data-testid="tabs-omnibox-results"]')).toBeNull();
      expect(container.querySelector('[aria-label="Clear search"]')).toBeNull();
    } finally {
      Object.assign(Platform, { OS: os });
    }
  });

  it("leaves clearing the omnibox to the field's own clear button on iOS", async () => {
    const { container } = await mount();
    await search(container, "coffee");
    expect(container.querySelector('[aria-label="Clear search"]')).toBeNull();
  });

  it("leaves the tab sheet its Done and no dock reserve", async () => {
    const { container } = await mount("sheet");
    expect(container.querySelector('[aria-label="Done"]')).not.toBeNull();
    const slot = container.querySelector('[data-testid="tabs-search-slot"]')!;
    expect(harness.animatedStyleByElement.get(slot)?.evaluate().marginEnd).toBeLessThan(100);
    expect(harness.dockScroll).toBeNull();
  });
});

describe("closing", () => {
  it("removes a local Guest immediately with no Host close or Undo", async () => {
    const { container, host } = await mount();
    const f = await phoneSetup();
    const close = vi.spyOn(host, "closeTabs");
    const localClose = vi.spyOn(f.manager, "closeLocalTab");
    const guest = await f.manager.openLocalTab({
      identity: { kind: "guest" },
      url: "https://krillion.com/",
    });
    const tabId = TabIdSchema.parse(guest.surfaceId);
    const invalidate = vi.spyOn(host, "markLocalClosed");
    const sync = vi
      .spyOn(host, "syncLocalTabs")
      .mockResolvedValue({ tabs: [], layout: { revision: 1, items: [] }, closeTabIds: [] });
    let detach: () => void = () => {};
    try {
      // Set up the offline case in one turn, before the first scheduled sync.
      act(() => {
        detach = bindLocalTabs(host, f.deploymentId, f.manager);
        host.goOffline();
        host.getSnapshot().tabs.markInventoryStale();
      });
      act(() => {
        button(container, "Close krillion.com").click();
      });
      expect(host.getSnapshot().connection).not.toBe("connected");
      expect(sync).not.toHaveBeenCalled();
      // The Home never listed it, so there is nothing to tell it.
      expect(localClose).toHaveBeenCalledWith(tabId, false);
      expect(invalidate).toHaveBeenCalledWith(tabId);
      expect(host.getSnapshot().tabs.get(tabId)).toBeUndefined();
      expect(f.manager.getTabPresentation(tabId)).toBeNull();
      expect(close).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Undo");
      await act(async () => host.load());
      await waitFor(
        () => sync.mock.calls.some(([input]) => input.closedTabIds?.includes(tabId)),
        "Guest close synced",
      );
    } finally {
      detach();
    }
  });

  it("offers Undo for a saved phone profile only after the Host records the close", async () => {
    const { container, host } = await mount();
    const f = await phoneSetup();
    const tabId = idOf(host, "Le Petit Jardin");
    await f.manager.openLocalTab({
      tabId,
      identity: { kind: "profile", profileId: f.binding.profileId },
      url: "https://saved.example/",
    });
    const receipt = Promise.withResolvers<Awaited<ReturnType<typeof host.syncLocalTabs>>>();
    const sync = vi.spyOn(host, "syncLocalTabs").mockReturnValue(receipt.promise);
    const reopen = vi
      .spyOn(host, "reopenTab")
      .mockResolvedValue(host.getSnapshot().tabs.get(tabId)!);
    let detach: () => void = () => {};
    try {
      act(() => {
        detach = bindLocalTabs(host, f.deploymentId, f.manager);
        button(container, "Close Le Petit Jardin").click();
      });
      expect(host.getSnapshot().tabs.get(tabId)).toBeUndefined();
      expect(f.manager.getTabPresentation(tabId)).toBeNull();
      expect(container.textContent).not.toContain("Undo");
      await waitFor(
        () => sync.mock.calls.some(([input]) => input.closedTabIds?.includes(tabId)),
        "saved close sent",
      );
      await act(async () =>
        receipt.resolve({ tabs: [], layout: { revision: 1, items: [] }, closeTabIds: [] }),
      );
      await press(button(container, "Undo closing Le Petit Jardin"));
      expect(reopen).toHaveBeenCalledExactlyOnceWith(tabId);
    } finally {
      detach();
    }
  });

  it("closes a tab from its ×, and Undo reopens exactly that tab", async () => {
    const { container, host } = await mount();
    const close = vi.spyOn(host, "closeTabs");
    const reopen = vi.spyOn(host, "reopenTab");
    const dinner = idOf(host, "Le Petit Jardin");
    await press(button(container, "Close Le Petit Jardin"));
    expect(close.mock.calls).toEqual([[[dinner]]]);
    await waitFor(() => !rowTitles(container).includes("Le Petit Jardin"), "the tab closed");
    await waitFor(
      () => container.textContent?.includes("Closed “Le Petit Jardin”") === true,
      "the undo was offered",
    );
    await press(button(container, "Undo closing Le Petit Jardin"));
    expect(reopen.mock.calls).toEqual([[dinner]]);
    await waitFor(() => rowTitles(container).includes("Le Petit Jardin"), "the tab came back");
    expect(container.textContent).not.toContain("Closed “Le Petit Jardin”");
  });

  it("does not offer Undo after closing a remote Guest page", async () => {
    const { container, host } = await mount();
    const tabId = idOf(host, "Coffee shortlist");
    expect(host.getSnapshot().tabs.get(tabId)).toMatchObject({ kind: "page", profile: null });
    await press(button(container, "Close Coffee shortlist"));
    await waitFor(() => !rowTitles(container).includes("Coffee shortlist"), "the Guest tab closed");
    expect(container.textContent).not.toContain("Closed “Coffee shortlist”");
    expect(container.querySelector('[aria-label="Undo closing Coffee shortlist"]')).toBeNull();
  });

  it("updates the closed toast when a second tab closes and reopens the newer tab on Undo", async () => {
    const { container, host } = await mount();
    const reopen = vi.spyOn(host, "reopenTab");
    const second = idOf(host, "Le Petit Jardin");
    await press(button(container, "Close Friday dinner"));
    await waitFor(
      () => container.textContent?.includes("Closed “Friday dinner”") === true,
      "first undo offered",
    );
    await press(button(container, "Close Le Petit Jardin"));
    await waitFor(
      () => container.textContent?.includes("Closed “Le Petit Jardin”") === true,
      "second undo replaced the first",
    );
    expect(container.textContent).not.toContain("Closed “Friday dinner”");
    await press(button(container, "Undo closing Le Petit Jardin"));
    expect(reopen.mock.calls).toEqual([[second]]);
    await waitFor(() => rowTitles(container).includes("Le Petit Jardin"), "second tab came back");
    expect(container.textContent).not.toContain("Closed “Le Petit Jardin”");
  });

  it("dismisses the closed toast when focusing the omnibox or starting a move", async () => {
    const { container } = await mount();
    await press(button(container, "Close Friday dinner"));
    await waitFor(
      () => container.textContent?.includes("Closed “Friday dinner”") === true,
      "undo toast shown",
    );
    await act(async () => omniboxInput(container).focus());
    expect(container.textContent).not.toContain("Closed “Friday dinner”");
    await press(button(container, "Cancel"));

    await press(button(container, "Close Le Petit Jardin"));
    await waitFor(
      () => container.textContent?.includes("Closed “Le Petit Jardin”") === true,
      "second undo toast shown",
    );
    await press(menuChoice(container, "Launch brief actions", "Move…"));
    expect(container.textContent).not.toContain("Closed “Le Petit Jardin”");
    expect(container.textContent).toContain("Tap a tab to move “Launch brief” before it");
  });
});

describe("moving and grouping without dragging", () => {
  it("moves a tab before another inside a group, and opens nothing while placing it", async () => {
    const { container, host } = await mount();
    const organize = vi.spyOn(host, "organizeTabs");
    await press(menuChoice(container, "Le Petit Jardin actions", "Move…"));
    expect(container.textContent).toContain("Tap a tab to move “Le Petit Jardin” before it");
    // While a move is being placed a card offers nothing else: its menu stays, its choices dimmed.
    expect(menuChoice(container, "Launch brief actions", "Close tab").disabled).toBe(true);
    expect(container.querySelector('[aria-label="Close Launch brief"]')).toBeNull();
    // A tab being moved steps into a group to be placed among its tabs.
    await openGroup(container, "Launch prep");
    await press(row(container, "Pixel 7"));
    expect(pushes()).toEqual([]);
    expect(organize.mock.calls).toEqual([
      [
        {
          beforeTabId: idOf(host, "Pixel 7"),
          group: { groupId: groupOf(host, "Launch prep").groupId },
          tabIds: [idOf(host, "Le Petit Jardin")],
        },
      ],
    ]);
    await waitFor(() => rowTitles(container)[2] === "Le Petit Jardin", "the move applied");
    expect(rowTitles(container)).toEqual([
      "Your reading list",
      "Launch plan",
      "Le Petit Jardin",
      "Pixel 7",
      "Ferry tracker",
    ]);
  });

  it("moves a whole group before an outside tab as one block", async () => {
    const { container, host } = await mount();
    const organize = vi.spyOn(host, "organizeTabs");
    await press(menuChoice(container, "Launch prep actions", "Move group…"));
    await press(row(container, "Coffee shortlist"));
    expect(organize.mock.calls).toEqual([
      [
        {
          beforeTabId: idOf(host, "Coffee shortlist"),
          group: { groupId: groupOf(host, "Launch prep").groupId },
          tabIds: launchPrep.map((title) => idOf(host, title)),
        },
      ],
    ]);
    await waitFor(() => cardLabels(container)[0] === "Le Petit Jardin", "the group moved");
    expect(cardLabels(container)).toEqual([
      ...outside.slice(0, 5),
      "[Launch prep]",
      ...outside.slice(5),
    ]);
  });

  it("puts any kind in a new named group, takes one out again, and renames a group", async () => {
    const { container, host } = await mount();
    const organize = vi.spyOn(host, "organizeTabs");
    const update = vi.spyOn(host, "updateTabGroup");
    const launch = groupOf(host, "Launch prep").groupId;
    await press(menuChoice(container, "Inventory sync actions", "New group…"));
    await act(async () => typeInto(container, "New group name", "Money"));
    await press(button(container, "Save"));
    // The first tint no group has yet: Launch prep is cyan.
    expect(organize.mock.calls.at(-1)).toEqual([
      { group: { color: "grey", name: "Money" }, tabIds: [idOf(host, "Inventory sync")] },
    ]);
    await waitFor(
      () => container.querySelector('[aria-label="Money, group of 1 tab"]') !== null,
      "the new group was drawn",
    );
    await openGroup(container, "Launch prep");
    await press(menuChoice(container, "Pixel 7 actions", "Remove from group"));
    expect(organize.mock.calls.at(-1)).toEqual([{ group: null, tabIds: [idOf(host, "Pixel 7")] }]);
    await waitFor(() => !rowTitles(container).includes("Pixel 7"), "the tab left the group");
    await press(menuChoice(container, "Launch prep actions", "Rename"));
    await act(async () => typeInto(container, "Group name", "Launch"));
    await press(button(container, "Save"));
    expect(update.mock.calls.at(-1)).toEqual([{ groupId: launch, name: "Launch" }]);
  });

  it("closes a group's tabs from its menu and steps back out of it", async () => {
    const { container, host } = await mount();
    const closeGroup = vi.spyOn(host, "closeTabGroup");
    const group = groupOf(host, "Launch prep");
    await openGroup(container, "Launch prep");
    await press(menuChoice(container, "Launch prep actions", "Close tabs in group"));
    expect(closeGroup.mock.calls).toEqual([[group.groupId]]);
    await waitFor(() => cardLabels(container).join() === outside.join(), "the group closed");
  });

  it("says when a change fails, and leaves the grid as the Host has it", async () => {
    const { container, host } = await mount();
    vi.spyOn(host, "organizeTabs").mockRejectedValueOnce(
      new Error("That group was removed on another device."),
    );
    await press(menuChoice(container, "Le Petit Jardin actions", "Move…"));
    await press(row(container, "Launch brief"));
    await waitFor(
      // On the moved tab's own card.
      () => container.textContent?.includes("Couldn't confirm this tab moved.") === true,
      "the failure was shown",
    );
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
  });
});

describe("holding a card", () => {
  it("offers where it goes, its group and closing it, and each of several agents in it", async () => {
    const { container } = await mount();
    const choices = (title: string) =>
      [...container.querySelectorAll(`[aria-label="${title} actions"] > button`)].map(
        (each) => each.textContent,
      );
    // Launch prep is the one group, so it is where an ungrouped tab can be added. A Guest tab
    // keeps nothing once closed, so it has no Pin.
    expect(choices("Coffee shortlist")).toEqual([
      "Move…",
      "Launch prep",
      "New group…",
      "Close tab",
    ]);
    await openGroup(container, "Launch prep");
    // Inside its group there is no other to move to: a new one, or out of it.
    expect(choices("Ferry tracker")).toEqual([
      "Pin tab",
      "Move…",
      "New group…",
      "Remove from group",
      "Close tab",
    ]);
  });

  // Android's menu opens from the press that was held; a press with no hold of its own took the
  // hold as a tap, so holding a card by its × closed the tab.
  it("opens its menu from a hold on any part of it on Android, its × included", async () => {
    const { Platform } = await import("react-native");
    const { communityMenu } = await import("../../test-support/tab-screen-mocks.js");
    const os = Platform.OS;
    Object.assign(Platform, { OS: "android" });
    communityMenu.shown.length = 0;
    try {
      const { container, host } = await mount();
      const close = vi.spyOn(host, "closeTabs");
      const hold = (target: HTMLElement) =>
        act(async () => {
          target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
        });
      await hold(row(container, "Coffee shortlist"));
      await hold(button(container, "Close Coffee shortlist"));
      expect(communityMenu.shown).toEqual(["Coffee shortlist", "Coffee shortlist"]);
      expect(close).not.toHaveBeenCalled();
      expect(pushes()).toEqual([]);
    } finally {
      Object.assign(Platform, { OS: os });
    }
  });
});

describe("pinned tabs", () => {
  const pinsOf = (host: MockHostClient) =>
    host
      .getSnapshot()
      .tabs.layout.items.flatMap((item) => (item.kind === "tab" && item.pinned ? item.tabId : []));
  const shelf = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-testid="pinned-tabs"]');
  const pins = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLButtonElement>('button[data-testid^="pin:"]')].map(
      (each) => each.getAttribute("aria-label")!.split(", ")[0]!,
    );
  const pin = (container: HTMLElement, title: string) => {
    const found = [
      ...container.querySelectorAll<HTMLButtonElement>('button[data-testid^="pin:"]'),
    ].find((each) => each.getAttribute("aria-label")!.split(", ")[0] === title);
    if (!found) throw new Error(`No pin ${title}: ${pins(container).join(" | ")}`);
    return found;
  };
  const choices = (container: HTMLElement, title: string) =>
    [...container.querySelectorAll(`[aria-label="${title} actions"] > button`)].map(
      (each) => each.textContent,
    );
  async function pinned(...titles: string[]) {
    const world = await mount();
    await act(async () => {
      for (const title of titles)
        await world.host.organizeTabs({
          group: null,
          pinned: true,
          tabIds: [idOf(world.host, title)],
        });
    });
    return world;
  }

  it("takes a card out of the grid into the shelf, in order, and opens from there", async () => {
    const { container, host } = await mount();
    expect(shelf(container)).toBeNull();
    await press(menuChoice(container, "Q4 roadmap – Linear actions", "Pin tab"));
    await openGroup(container, "Launch prep");
    await press(menuChoice(container, "Ferry tracker actions", "Pin tab"));
    expect(pins(container)).toEqual(["Q4 roadmap – Linear", "Ferry tracker"]);
    expect(cardLabels(container)).toEqual(launchPrep.filter((title) => title !== "Ferry tracker"));
    await press(button(container, "Tabs"));
    expect(cardLabels(container)).toEqual([
      "[Launch prep]",
      ...outside.filter((title) => title !== "Q4 roadmap – Linear"),
    ]);
    await press(pin(container, "Ferry tracker"));
    expect(pushes()).toEqual([
      {
        name: "WorkspaceBrowser",
        params: expect.objectContaining({ tabId: idOf(host, "Ferry tracker") }),
      },
    ]);
  });

  it("puts a tab back exactly where it was with Undo, from either way", async () => {
    const { container, host } = await mount();
    const before = host.getSnapshot().tabs.layout.items;
    await openGroup(container, "Launch prep");
    await press(menuChoice(container, "Launch plan actions", "Pin tab"));
    expect(container.textContent).toContain("Pinned “Launch plan”");
    await press(button(container, "Undo pinning Launch plan"));
    expect(shelf(container)).toBeNull();
    expect(host.getSnapshot().tabs.layout.items).toEqual(before);
    await press(menuChoice(container, "Launch plan actions", "Pin tab"));
    await press(menuChoice(container, "Launch plan actions", "Unpin tab"));
    // At the grid's foot, nearest the hand, with the way back to its pin.
    expect(shelf(container)).toBeNull();
    await press(button(container, "Tabs"));
    expect(cardLabels(container).at(-1)).toBe("Launch plan");
    await press(button(container, "Undo unpinning Launch plan"));
    expect(pins(container)).toEqual(["Launch plan"]);
  });

  it("holds a pin for its agents, its place and its close, which Undo brings back pinned", async () => {
    const { container, host } = await pinned("Le Petit Jardin", "Pixel 7", "Q4 roadmap – Linear");
    const [agent, ...rest] = choices(container, "Le Petit Jardin");
    expect(agent).toMatch(/^Open ./u);
    expect(rest).toEqual(["Unpin tab", "Move…", "Close tab"]);
    expect(choices(container, "Q4 roadmap – Linear")).toEqual(["Unpin tab", "Move…", "Close tab"]);
    await press(menuChoice(container, "Le Petit Jardin actions", agent!));
    expect(pushes()).toHaveLength(1);
    await press(menuChoice(container, "Pixel 7 actions", "Close tab"));
    await waitFor(() => !pins(container).includes("Pixel 7"), "the pin closed");
    await press(button(container, "Undo closing Pixel 7"));
    await waitFor(() => pins(container).includes("Pixel 7"), "the pin came back");
    expect(pins(container)).toEqual(["Le Petit Jardin", "Pixel 7", "Q4 roadmap – Linear"]);
    expect(pinsOf(host)).toHaveLength(3);
  });

  it("moves among the pins, into them and out of them, as the place chosen stands", async () => {
    const { container, host } = await pinned("Le Petit Jardin", "Pixel 7");
    await press(menuChoice(container, "Pixel 7 actions", "Move…"));
    expect(pin(container, "Pixel 7").disabled).toBe(true);
    await press(pin(container, "Le Petit Jardin"));
    expect(pins(container)).toEqual(["Pixel 7", "Le Petit Jardin"]);
    await press(menuChoice(container, "Q4 roadmap – Linear actions", "Move…"));
    await press(pin(container, "Le Petit Jardin"));
    expect(pins(container)).toEqual(["Pixel 7", "Q4 roadmap – Linear", "Le Petit Jardin"]);
    await press(menuChoice(container, "Pixel 7 actions", "Move…"));
    await press(row(container, "Running shoes – Allbirds"));
    expect(pins(container)).toEqual(["Q4 roadmap – Linear", "Le Petit Jardin"]);
    const cards = cardLabels(container);
    expect(cards.indexOf("Pixel 7")).toBe(cards.indexOf("Running shoes – Allbirds") - 1);
    await press(menuChoice(container, "Q4 roadmap – Linear actions", "Move…"));
    await press(button(container, "Move to end"));
    expect(pins(container)).toEqual(["Le Petit Jardin", "Q4 roadmap – Linear"]);
    expect(pinsOf(host)).toHaveLength(2);
  });

  it("will not take a Guest tab among the pins, while it is being moved", async () => {
    const { container } = await pinned("Le Petit Jardin");
    expect(choices(container, "Coffee shortlist")).not.toContain("Pin tab");
    await press(menuChoice(container, "Coffee shortlist actions", "Move…"));
    expect(pin(container, "Le Petit Jardin").disabled).toBe(true);
    await press(button(container, "Cancel"));
    expect(pin(container, "Le Petit Jardin").disabled).toBe(false);
  });

  it("says why when every place is taken, and sends nothing", async () => {
    const { container, host } = await mount();
    const work = host.getSnapshot().browserProfiles.find((profile) => profile.name === "Work")!;
    await act(async () => {
      for (let at = 0; at < pinnedTabsMax; at++) {
        const { tabId } = await host.openTab({
          kind: "page",
          profileId: BrowserProfileIdSchema.parse(work.id),
          url: `https://pinned-${at}.example/`,
        });
        await host.organizeTabs({ group: null, pinned: true, tabIds: [tabId] });
      }
    });
    const organize = vi.spyOn(host, "organizeTabs");
    await press(menuChoice(container, "Le Petit Jardin actions", "Pin tab"));
    expect(container.textContent).toContain(pinnedTabsFullWords);
    expect(organize).not.toHaveBeenCalled();
    expect(pins(container)).toHaveLength(pinnedTabsMax);
  });

  it("keeps the pins under a filter that leaves them out, and gives way to a name being typed", async () => {
    const { container } = await pinned("Q4 roadmap – Linear");
    await press(scope(container, "Agents"));
    expect(pins(container)).toEqual(["Q4 roadmap – Linear"]);
    expect(rowTitles(container)).not.toContain("Q4 roadmap – Linear");
    await press(menuChoice(container, "Le Petit Jardin actions", "New group…"));
    expect(shelf(container)).toBeNull();
    await press(button(container, "Cancel"));
    expect(shelf(container)).not.toBeNull();
  });

  it("offers no pin where the Home keeps none", async () => {
    const { container } = await mount("tabs", null, (host) => {
      const before = { ...host.getSnapshot(), tabPinsAvailable: false };
      vi.spyOn(host, "getSnapshot").mockReturnValue(before);
    });
    expect(choices(container, "Q4 roadmap – Linear")).not.toContain("Pin tab");
  });
});

describe("the floating bar", () => {
  it("opens the new-tab page from +", async () => {
    const { container } = await mount();
    await press(button(container, "New tab"));
    expect(pushes()).toEqual([{ name: "OpenApp", params: { deploymentId } }]);
  });

  it("reopens the last closed tab from holding +", async () => {
    const { container, host } = await mount();
    const reopen = vi.spyOn(host, "reopenTab");
    await press(button(container, "Close Le Petit Jardin"));
    await waitFor(() => !rowTitles(container).includes("Le Petit Jardin"), "the tab closed");
    await act(async () =>
      button(container, "New tab").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
    );
    await press(button(container, "Reopen closed tab"));
    await waitFor(() => rowTitles(container).includes("Le Petit Jardin"), "the tab came back");
    expect(reopen.mock.calls).toEqual([[]]);
    expect(container.querySelector('[aria-label="Close menu"]')).toBeNull();
  });

  it("opens the new-tab page as Guest from holding +", async () => {
    const { container } = await mount();
    await act(async () =>
      button(container, "New tab").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })),
    );
    await press(button(container, "New Guest tab"));
    expect(pushes()).toEqual([{ name: "OpenApp", params: { deploymentId, guest: true } }]);
  });
});

describe("the tab sheet over a tab", () => {
  const overTab = () => {
    harness.state = {
      index: 1,
      routes: [
        { key: "page", name: "WorkspaceBrowser" },
        { key: "sheet", name: "BrowserTabs" },
      ],
    };
  };

  it("opens inside the group of the tab in front, marks it, and puts any chosen kind in its place", async () => {
    overTab();
    const { container, host } = await mount("sheet");
    expect(cardLabels(container)).toEqual(launchPrep);
    expect(row(container, "Your reading list").getAttribute("aria-selected")).toBe("true");
    await press(row(container, "Pixel 7"));
    expect(harness.dispatch).toEqual([
      {
        payload: {
          params: {
            editAddress: false,
            popup: false,
            selectedFromTabs: true,
            tabId: idOf(host, "Pixel 7"),
          },
        },
        source: "page",
        type: "SET_PARAMS",
      },
    ]);
    expect(harness.goBack).toBe(1);
  });

  it("hands an agent's mark back to the tab under it, which opens that task", async () => {
    overTab();
    const { container } = await mount("sheet");
    await press(button(container, "Tabs"));
    const line = row(container, "Le Petit Jardin").parentElement!;
    await press(
      [...line.querySelectorAll("button")].find(
        (each) => each.getAttribute("aria-label") === "Build the new architecture, Asking",
      )!,
    );
    expect(harness.dispatch).toEqual([
      {
        payload: {
          params: {
            chosen: {
              kind: "agent",
              owner: { kind: "task", threadId: "thr_00000000-0000-4000-8000-000000000001" },
            },
          },
        },
        source: "page",
        type: "SET_PARAMS",
      },
    ]);
    expect(harness.goBack).toBe(1);
  });

  it("starts a thread grid on its own tabs, and its agent mark returns to the mounted task", async () => {
    const id = "thr_00000000-0000-4000-8000-000000000001";
    const { container, host } = await mount("thread", id);
    const used = [...host.getSnapshot().tabs.rows.values()].filter((tab) =>
      tab.usedBy.some((use) => "taskId" in use && use.taskId === id),
    );
    expect(rowTitles(container).sort()).toEqual(used.map(({ title }) => title).sort());
    expect(scope(container, "This task").getAttribute("aria-selected")).toBe("true");
    await press(button(container, "Build the new architecture, Asking"));
    expect(harness.goBack).toBe(1);
    expect(pushes()).toEqual([]);
    await press(scope(container, "All tabs"));
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
  });

  it("opens all tabs when a thread is using none", async () => {
    const { container } = await mount("thread", "unused");
    expect(
      [...container.querySelectorAll("[data-menu] button")].find(
        (item) => item.textContent === "This task",
      ) ?? null,
    ).toBeNull();
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
  });

  it("starts on the tabs of the conversation the tab was opened from, and its scope shows every tab", async () => {
    const { container, host } = await mount("sheet", "thr_00000000-0000-4000-8000-000000000001");
    const used = [...host.getSnapshot().tabs.rows.values()].filter(
      (tab) =>
        tab.title === "Your reading list" ||
        tab.usedBy.some(
          (use) => "taskId" in use && use.taskId === "thr_00000000-0000-4000-8000-000000000001",
        ),
    );
    expect(rowTitles(container).sort()).toEqual(used.map(({ title }) => title).sort());
    expect(scope(container, "This task").getAttribute("aria-selected")).toBe("true");
    await press(scope(container, "All tabs"));
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
    await press(scope(container, "This task"));
    expect(rowTitles(container).sort()).toEqual(used.map(({ title }) => title).sort());
  });

  it("marks the page chosen from a conversation's sheet without replacing the conversation", async () => {
    harness.state = {
      index: 2,
      routes: [
        { key: "thread", name: "Thread" },
        { key: "page", name: "WorkspaceBrowser" },
        { key: "sheet", name: "BrowserTabs" },
      ],
    };
    const { container, host } = await mount("sheet", "thr_00000000-0000-4000-8000-000000000001");
    await press(scope(container, "All tabs"));
    await press(row(container, "Coffee shortlist"));
    expect(harness.dispatch).toMatchObject([
      {
        type: "SET_PARAMS",
        source: "page",
        payload: { params: { selectedFromTabs: true, tabId: idOf(host, "Coffee shortlist") } },
      },
    ]);
    expect(harness.goBack).toBe(1);
  });

  it("has no title or count of its own, and Done closes it", async () => {
    const { container, host } = await mount("sheet");
    expect(container.textContent).not.toContain(`${host.getSnapshot().tabs.rows.size} tabs`);
    await press(button(container, "Done"));
    expect(harness.goBack).toBe(1);
    expect(harness.dispatch).toEqual([]);
  });

  it("closes before the new-tab page, never presenting it over itself", async () => {
    const { container } = await mount("sheet");
    const order: string[] = [];
    harness.order = order;
    await press(button(container, "New tab"));
    expect(order).toEqual(["goBack", "PUSH OpenApp"]);
  });

  it("offers no conversation's tabs when no conversation opened the tab", async () => {
    const { container } = await mount("sheet");
    expect(
      [...container.querySelectorAll("[data-menu] button")].find(
        (item) => item.textContent === "This task",
      ) ?? null,
    ).toBeNull();
  });
});

describe("the grid's pictures", () => {
  it("draws pictures for pages and a calm mark for a tab with none, streaming nothing", async () => {
    const { container, host } = await mount();
    const watched = vi.spyOn(host, "retainBrowserWatch");
    const display = vi.spyOn(host, "connectComputerDisplay");
    await vi.waitFor(() =>
      expect(row(container, "Le Petit Jardin").querySelector("[data-picture]")).not.toBeNull(),
    );
    expect(row(container, "Old draft").querySelector("[data-picture]")).toBeNull();
    expect(row(container, "Old draft").querySelector("[data-app-icon]")).not.toBeNull();
    expect(row(container, "Old draft").textContent).toContain("Window closed");
    await openGroup(container, "Launch prep");
    await vi.waitFor(() =>
      expect(row(container, "Launch plan").querySelector("[data-picture]")).not.toBeNull(),
    );
    // A phone's screen is on the display socket, and the Home keeps no still of it.
    expect(row(container, "Pixel 7").querySelector("[data-picture]")).toBeNull();
    expect(watched).not.toHaveBeenCalled();
    expect(display).not.toHaveBeenCalled();
  });

  it("pictures each available tab that has a still", async () => {
    const { container, host } = await mount();
    const pictured = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button[data-testid^="tab:"]')]
        .filter((button) => button.querySelector("[data-picture]") !== null)
        .map((button) => button.getAttribute("aria-label")!.split(", ")[0]!);
    const grouped = new Set(launchPrep);
    // A Guest's picture, when available, is a still in the Home's memory only.
    const expected = [...host.getSnapshot().tabs.rows.values()]
      .filter(
        (tab) =>
          (tab.kind === "page" || tab.kind === "window") &&
          tab.state !== "unavailable" &&
          !grouped.has(tab.title),
      )
      .map((tab) => tab.title)
      .sort();
    await vi.waitFor(() => expect(pictured().sort()).toEqual(expected));
  });
});

describe("filter heading and group scroll anchoring", () => {
  it.each(["Show all tabs", "Clear filters"])(
    "shows the exact count including grouped tabs and resets empty results with %s",
    async (reset) => {
      const { container, host } = await mount();
      const header = () =>
        container.querySelector('[data-stack-bar] [data-role="header"]')?.textContent;
      const selected = () =>
        container
          .querySelector('[data-menu][aria-label^="Filter tabs"]')
          ?.getAttribute("aria-selected");
      expect(header()).toBe(`Tabs${host.getSnapshot().tabs.strip.ordered.length}`);
      expect(selected()).toBe("false");
      expect(container.querySelector('[data-role="tablist"]')).toBeNull();
      await press(scope(container, "Agents"));
      expect(header()).toBe(`Agents${rowTitles(container).length}`);
      expect(selected()).toBe("true");
      await press(scope(container, "Alex's iPhone"));
      expect(header()).toBe("Agents · Alex's iPhone0");
      expect(scope(container, "Alex's iPhone").getAttribute("aria-selected")).toBe("true");
      expect(container.textContent).toContain("No tabs match");
      await press(button(container, reset));
      expect(header()).toBe(`Tabs${host.getSnapshot().tabs.strip.ordered.length}`);
      expect(container.textContent).not.toContain("No tabs match");
      expect(selected()).toBe("false");
    },
  );

  it("re-anchors scroll immediately on entering and exiting a tab group, even when row counts match", async () => {
    const { container, host } = await mount();
    // Measure viewport (height 600) so maxOffset is computed directly from fixed row geometry.
    await act(async () => {
      harness.listLayout?.({ nativeEvent: { layout: { height: 600, width: 390 } } });
    });
    const rootInitialOffset = harness.scrollOffsets.at(-1)!;
    expect(rootInitialOffset).toBeGreaterThan(0);

    // User manually scrolls, then enters Launch prep (4 tabs = 2 rows, shorter than root's 6 rows).
    harness.listDrag?.();
    harness.scrollOffsets = [];
    await openGroup(container, "Launch prep");
    // Immediately anchors to the 2-row group's exact maxOffset (not the stale 6-row root offset).
    expect(harness.scrollOffsets).toHaveLength(1);
    expect(harness.scrollOffsets[0]).toBeLessThan(rootInitialOffset);

    // Exit back to root and close extra outside tabs so root also has 2 rows (matching group row count).
    await press(button(container, "Tabs"));
    const toClose = outside.slice(3).map((title) => idOf(host, title));
    await act(async () => {
      await host.closeTabs(toClose);
    });
    expect(cardLabels(container)).toHaveLength(4); // [Launch prep] + 3 outside tabs = 2 rows.

    // Manual scroll in root, then enter 2-row Launch prep (identical row count & selectedRow === -1).
    harness.listDrag?.();
    harness.scrollOffsets = [];
    await openGroup(container, "Launch prep");
    expect(harness.scrollOffsets).toHaveLength(1);

    // Manual scroll inside group, then exit back to 2-row root: must re-anchor instead of stranding.
    harness.listDrag?.();
    harness.scrollOffsets = [];
    await press(button(container, "Tabs"));
    expect(harness.scrollOffsets).toHaveLength(1);
  });

  it("cancels a late omnibox open when Tabs blurs before resolution, even after refocus", async () => {
    const { container, host } = await mount();
    const created = [...host.getSnapshot().tabs.rows.values()][0]!;
    const deferred = Promise.withResolvers<typeof created>();
    const openSpy = vi.spyOn(host, "openTab").mockImplementationOnce(() => deferred.promise);

    await search(container, "example.com");
    await submitSearch(container);
    expect(openSpy).toHaveBeenCalledTimes(1);

    // Blur fires synchronously before passive effects settle; even if focus returns before the
    // RPC resolves, the invalidated open must not push a stale route onto the stack.
    await act(async () => {
      harness.focused = false;
      for (const listener of harness.blurListeners) listener();
      harness.focused = true;
    });
    await act(async () => {
      deferred.resolve(created);
      await Promise.resolve();
    });

    expect(harness.dispatch).toEqual([]);
  });
});
