// @vitest-environment happy-dom

import { bindLocalTabs } from "../browser/local-tabs.js";
import { setup as phoneSetup } from "../phone-browser/manager.test-support.js";
import { MockHostClient } from "@opensteer/client/mock";
import { TabIdSchema, type TabId } from "@opensteer/core";
import { act, useImperativeHandle, type ReactNode, type Ref } from "react";
import { typeInto } from "../../test-support/tab-screen-mocks.js";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The one tab switcher on a phone, driven the way a person drives it: cards,
 * the menu holding one opens, a group's card and what it opens onto, the scope, the search and
 * the floating bar, over the mock Host's seeded tabs (a group mixing a page, a
 * Mac window, the Agent Phone and an app; pages; a closed window; a stopped app).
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
  /** What asked the dock for room and for a way back to the foot. */
  dockRoom: [] as boolean[],
  dockScroll: null as null | (() => void),
  /** Whether Search tabs last asked the dock to step aside. */
  dockYield: false,
  /** iPhone Duo's vertical bar, beside which Home has no row. */
  verticalBar: false,
  scrollOffsets: [] as number[],
  listLayout: null as
    ((event: { nativeEvent: { layout: { width: number; height: number } } }) => void) | null,
  listDrag: null as (() => void) | null,
  segmentLayouts: new Map<
    string,
    (event: { nativeEvent: { layout: { x: number; width: number } } }) => void
  >(),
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
        readonly ref?: Ref<{
          scrollToOffset: (params: { animated?: boolean; offset: number }) => void;
          scrollToEnd: (params?: { animated?: boolean }) => void;
        }>;
      },
    ) => {
      harness.listLayout = props.onLayout ?? null;
      harness.listDrag = props.onScrollBeginDrag ?? null;
      useImperativeHandle(props.ref, () => ({
        scrollToOffset: ({ offset }) => {
          harness.scrollOffsets.push(offset);
        },
        scrollToEnd: () => undefined,
      }));
      return base.FlatList(props);
    },
    Pressable: (
      props: Parameters<typeof base.Pressable>[0] & {
        readonly accessibilityRole?: string;
        readonly onLayout?: (event: {
          nativeEvent: { layout: { x: number; width: number } };
        }) => void;
      },
    ) => {
      if (props.accessibilityRole === "tab" && props.accessibilityLabel && props.onLayout) {
        harness.segmentLayouts.set(props.accessibilityLabel, props.onLayout);
      }
      return base.Pressable(props);
    },
    View: (props: { readonly accessibilityRole?: string; readonly children?: ReactNode }) => (
      <div data-role={props.accessibilityRole}>{props.children}</div>
    ),
  };
});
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
vi.mock(
  "@expo/ui/community/menu",
  async () => (await import("../../test-support/tab-screen-mocks.js")).communityMenu,
);
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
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
        children,
        style,
        testID,
      }: {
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
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));
vi.mock("../shell/bottom-bar.js", () => ({
  bottomBarHeight: 48,
  bottomBarRim: 0,
  useBottomBar: () => ({ bottom: 8, column: {}, gap: 8, height: 48, left: 8, margin: 0, right: 8 }),
}));
vi.mock("../shell/tab-dock-room.js", () => ({
  useTabDockReserve: (active: boolean) => {
    harness.dockRoom.push(active);
    return {};
  },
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
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => ({ bottom: 0, top: 24 }) }));
vi.mock("../ui/vertical-bar.js", () => ({ useVerticalBar: () => harness.verticalBar }));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileState: () => ({ selection: { deploymentId, hostClient: harness.client } }),
}));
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
  useIsFocused: () => true,
  useNavigation: () => ({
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
  }),
}));

const { TabsPlace, ThreadTabsScreen } = await import("./tabs.js");
const { rememberShownTab } = await import("../tabs/last-tab.js");
const { BrowserTabsScreen } = await import("./browser-tabs.js");

const deploymentId = "dep_0192f4a1-1111-4000-8000-000000000001";
const roots: Root[] = [];
const hosts: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  harness.dispatch = [];
  harness.goBack = 0;
  harness.order = null;
  harness.canGoBack = true;
  harness.dockRoom = [];
  harness.dockYield = false;
  harness.dockScroll = null;
  harness.verticalBar = false;
  harness.scrollOffsets = [];
  harness.listLayout = null;
  harness.listDrag = null;
  harness.segmentLayouts.clear();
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

async function mount(screen: "tabs" | "sheet" | "thread" = "tabs", threadId: string | null = null) {
  const host = new MockHostClient({
    automations: "absent",
    latencyMs: 0,
  });
  hosts.push(host);
  await host.load();
  // The world holds still: an agent acts in a tab only when this test says so.
  const places = host.scriptPlaces();
  harness.client = host;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      screen === "tabs" ? (
        <TabsPlace deploymentId={deploymentId} />
      ) : screen === "thread" ? (
        <ThreadTabsScreen route={{ params: { deploymentId, originThreadId: threadId! } }} />
      ) : (
        <BrowserTabsScreen
          route={
            {
              params: {
                deploymentId,
                tabId: idOf(host, "Your reading list"),
                ...(threadId === null ? {} : { threadId }),
              },
            } as never
          }
        />
      ),
    ),
  );
  return { container, host, places };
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
/** One choice of the scope's switch, by its name whatever it counts. */
function scope(container: HTMLElement, name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll<HTMLButtonElement>("button")].find((each) => {
    const label = each.getAttribute("aria-label");
    return label === name || label?.startsWith(`${name}, `) === true;
  });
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
async function search(container: HTMLElement, text: string): Promise<void> {
  await act(async () => typeInto(container, "Search tabs", text));
}

describe("one mixed grid", () => {
  // A list it had shown went under the connecting gate when the connection dropped: the Host's
  // client keeps the rows and marks the inventory no longer known complete (`syncing`), and the
  // screen took "syncing and not ready" for "never listed".
  it("keeps the tabs it holds in view while the connection comes back", async () => {
    const { container, host } = await mount();
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
    // Both stores publish synchronously. Read this frame before the mock's retry timer reconnects.
    act(() => {
      host.goOffline();
      // What the Host's client does when its tab reads fall behind: rows stay, not complete.
      host.getSnapshot().tabs.markInventoryStale();
    });
    expect(host.getSnapshot().tabs.syncing).toBe(true);
    expect(host.connection.getSnapshot().phase).toBe("recovering");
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
    expect(container.textContent).toContain("4 tabs");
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

  it("narrows to the tabs agents use, or to one computer, from the scope, and draws no counts", async () => {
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
    // How many is said to a screen reader, never drawn.
    expect(scope(container, "Agents").getAttribute("aria-label")).toBe(
      `Agents, ${withAgents.length}`,
    );
    expect(scope(container, "Agents").textContent).toBe("Agents");
    expect(scope(container, "All tabs").getAttribute("aria-selected")).toBe("true");
    await press(scope(container, "Agents"));
    // Narrowed, a grouped tab is its own card, so what matches is never hidden in a group.
    await waitFor(() => !rowTitles(container).includes("Ferry tracker"), "the grid narrowed");
    expect(cardLabels(container)).toEqual(withAgents);
    expect(scope(container, "Agents").getAttribute("aria-selected")).toBe("true");
    await press(scope(container, "All tabs"));
    await press(menuChoice(container, "All computers", "Alex's iPhone"));
    await waitFor(() => rowTitles(container).length === 1, "the grid narrowed to one computer");
    expect(rowTitles(container)).toEqual(["Running shoes – Allbirds"]);
    await press(menuChoice(container, "Only Alex's iPhone", "All computers"));
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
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

describe("searching", () => {
  it("finds tabs by title, site and group, grouped or not", async () => {
    const { container } = await mount();
    await search(container, "coffee");
    expect(cardLabels(container)).toEqual(["Coffee shortlist"]);
    await search(container, "launch prep");
    expect(cardLabels(container)).toEqual(launchPrep);
    await search(container, "zzzz nothing");
    expect(container.textContent).toContain("No tabs match");
    await press(button(container, "Show all tabs"));
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Search tabs"]')!.value,
    ).toBe("");
  });

  it("clears a search with the sheet's Done before Done closes it", async () => {
    const { container } = await mount("sheet");
    await search(container, "coffee");
    await press(button(container, "Done"));
    expect(
      container.querySelector<HTMLInputElement>('input[aria-label="Search tabs"]')!.value,
    ).toBe("");
    expect(harness.goBack).toBe(0);
    await press(button(container, "Done"));
    expect(harness.goBack).toBe(1);
  });
});

describe("the Tabs root", () => {
  it("has no Done, keeps room in its bar for the tab dock, and goes back to its foot from it", async () => {
    const { container } = await mount();
    expect(container.querySelector('[aria-label="Done"]')).toBeNull();
    expect(container.querySelector('[aria-label="New tab"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="Search tabs"]')).not.toBeNull();
    expect(harness.dockRoom.at(-1)).toBe(true);
    expect(harness.dockScroll).toEqual(expect.any(Function));
  });

  it("names itself over the grid beside the vertical bar, where Home's bar has no row to", async () => {
    const titled = (container: HTMLElement) =>
      [...container.querySelectorAll("span")].filter((span) => span.textContent === "Tabs").length;
    const withRow = titled((await mount()).container);
    harness.verticalBar = true;
    expect(titled((await mount()).container)).toBe(withRow + 1);
  });

  it("asks the dock to step aside while Search tabs is in use, with or without a keyboard", async () => {
    const { container } = await mount();
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search tabs"]')!;
    expect(harness.dockYield).toBe(false);
    await act(async () => search.focus());
    expect(harness.dockYield).toBe(true);
    await act(async () => search.blur());
    expect(harness.dockYield).toBe(false);
  });

  it("empties Search tabs from a clear control at its end on Android, where the field draws none", async () => {
    const { Platform } = await import("react-native");
    const os = Platform.OS;
    Object.assign(Platform, { OS: "android" });
    try {
      const { container } = await mount();
      expect(container.querySelector('[aria-label="Clear search"]')).toBeNull();
      await search(container, "coffee");
      expect(cardLabels(container)).toEqual(["Coffee shortlist"]);
      await press(button(container, "Clear search"));
      expect(
        container.querySelector<HTMLInputElement>('input[aria-label="Search tabs"]')!.value,
      ).toBe("");
      expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
      expect(container.querySelector('[aria-label="Clear search"]')).toBeNull();
    } finally {
      Object.assign(Platform, { OS: os });
    }
  });

  it("leaves clearing Search tabs to the field's own clear button on iOS", async () => {
    const { container } = await mount();
    await search(container, "coffee");
    expect(container.querySelector('[aria-label="Clear search"]')).toBeNull();
  });

  it("leaves the tab sheet its Done and the whole of its bar", async () => {
    const { container } = await mount("sheet");
    expect(container.querySelector('[aria-label="Done"]')).not.toBeNull();
    expect(harness.dockRoom.every((active) => !active)).toBe(true);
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
      await act(async () => {
        detach = bindLocalTabs(host, f.deploymentId, f.manager);
      });
      act(() => {
        host.goOffline();
        host.getSnapshot().tabs.markInventoryStale();
        button(container, "Close krillion.com").click();
      });
      expect(host.getSnapshot().connection).not.toBe("connected");
      expect(sync).not.toHaveBeenCalled();
      expect(localClose).toHaveBeenCalledWith(tabId);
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
    // Launch prep is the one group, so it is where an ungrouped tab can be added.
    expect(choices("Coffee shortlist")).toEqual([
      "Move…",
      "Launch prep",
      "New group…",
      "Close tab",
    ]);
    await openGroup(container, "Launch prep");
    // Inside its group there is no other to move to: a new one, or out of it.
    expect(choices("Ferry tracker")).toEqual([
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
        payload: { params: { editAddress: false, popup: false, tabId: idOf(host, "Pixel 7") } },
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
    expect(container.querySelector('[aria-label="This task"]')).toBeNull();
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
    expect(container.textContent).toContain(`${used.length} tabs`);
    expect(scope(container, "This task").getAttribute("aria-selected")).toBe("true");
    await press(scope(container, "All tabs"));
    expect(cardLabels(container)).toEqual(["[Launch prep]", ...outside]);
    await press(scope(container, "This task"));
    expect(rowTitles(container).sort()).toEqual(used.map(({ title }) => title).sort());
  });

  it("titles itself with its count, and Done closes it", async () => {
    const { container, host } = await mount("sheet");
    expect(container.textContent).toContain(`${host.getSnapshot().tabs.rows.size} tabs`);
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
    expect(container.querySelector('[aria-label="This task"]')).toBeNull();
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
    // Narrowed by a search every tab matches, each is its own card.
    await search(container, "");
    const pictured = () =>
      [...container.querySelectorAll<HTMLButtonElement>('button[data-testid^="tab:"]')]
        .filter((button) => button.querySelector("[data-picture]") !== null)
        .map((button) => button.getAttribute("aria-label")!.split(", ")[0]!);
    const grouped = new Set(launchPrep);
    // As the Home serves stills: a page's or a window's, never a phone's.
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

describe("segments pill and group scroll anchoring", () => {
  it("animates the segment indicator width and translateX without scaleX distortion", async () => {
    const { container } = await mount();
    const allLayout = harness.segmentLayouts.get("All tabs")!;
    const agentsKey = [...harness.segmentLayouts.keys()].find((key) => key.startsWith("Agents, "))!;
    const agentsLayout = harness.segmentLayouts.get(agentsKey)!;

    await act(async () => {
      allLayout({ nativeEvent: { layout: { width: 54, x: 3 } } });
      agentsLayout({ nativeEvent: { layout: { width: 82, x: 57 } } });
    });

    const tablist = container.querySelector('[data-role="tablist"]')!;
    const indicator = tablist.querySelector("[data-animated-view]")!;
    const initial = harness.animatedStyleByElement.get(indicator)!;
    expect(initial.base["width"]).toBeUndefined();
    expect(initial.evaluate()).toEqual({
      transform: [{ translateX: 3 }],
      width: 54,
    });

    await press(scope(container, "Agents"));
    const updated = harness.animatedStyleByElement.get(indicator)!.evaluate();
    expect(updated).toEqual({
      transform: [{ translateX: 57 }],
      width: 82,
    });
    const transformKeys = (updated["transform"] as Record<string, unknown>[]).flatMap((entry) =>
      Object.keys(entry),
    );
    expect(transformKeys).not.toContain("scaleX");
  });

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
});
