// @vitest-environment happy-dom

import { act, useEffect, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReservedRegion } from "react-native-reserved-regions";

/*
 * The shell around the one native stack, as the window changes shape. What
 * can go wrong:
 * - unfolding or folding the sidebar remounts the stack, so a draft,
 *   a scroll position, a composition in progress or a stream is lost;
 * - a geometry change navigates, so the reader is moved without asking;
 * - a sidebar docked beside the conversation counts as covering it, so read
 *   markers stop and alerts about what is on screen interrupt;
 * - an unmeasured fold is straddled because the column showed before the
 *   regions arrived;
 * - choosing a task, Tabs or the Home's page from the sidebar piles screens
 *   up behind Back, or rebuilds Home instead of returning to the mounted one;
 * - the row for the place the stack is opened into is not marked, a drill-in
 *   is marked, or Home — a new task — marks a row;
 * - the swipe opens the drawer over a drill-in, taking its swipe back, or
 *   leaves a task's to a Back that lands on an empty new task, or
 *   stays locked on Home or Tabs;
 * - the tab dock shows over a task or a tab, beside a docked sidebar, or is
 *   drawn by the screens rather than once over the stack's pane;
 * - the tab dock stays in view under a sheet or modal over a root, where on
 *   Android it stands over the sheet and takes its taps, or does not come back
 *   when the sheet closes;
 * - a page in front keeps the docked sidebar, so the page and its agent's
 *   Thread make three panes;
 * - a page is handed different folds depending on how it was reached, so one
 *   from Tabs cannot use tabletop that the same page from its Thread can;
 * - Tabs or the Home's page opened over a task carries the conversation that
 *   happened to be in front;
 * - docking dismisses the keyboard or moves focus;
 * - the docked sidebar steals screen-reader focus on every fold;
 * - the drawer is sized wrong for the window or crosses a fold nearer than its
 *   far side;
 * - a docked column is handed a drawer to fill;
 * - its Close does not close it;
 * - beside iPhone Duo's vertical bar its controls are not told to stand in
 *   that bar's column.
 */

const harness = vi.hoisted(() => ({
  bounds: { height: 844, width: 390 },
  ready: true,
  regions: [] as ReservedRegion[],
  fontScale: 1,
  dismiss: vi.fn(),
  sendAccessibilityEvent: vi.fn(),
  dispatch: vi.fn(),
  drafts: {
    readDraft: vi.fn((): { text: string } | null => null),
    readTaskStart: vi.fn(() => null),
  },
  panels: [] as {
    destination: string | null;
    docked: boolean;
    progress?: unknown;
    rail?: boolean;
    width: number;
    selectedThreadId: string | null;
    openThreadId: string | null;
    viewed: { readonly current: string | null };
    /** What `viewed` said as the panel was drawn. */
    inView?: string | null;
    sides: { side: string; recent: string | null };
    onSide: (side: string) => void;
    visible: boolean;
    actions: {
      close: () => void;
      onDeployment: () => void;
      onSettings: () => void;
      onSearch: () => void;
      onOpenTask: (deploymentId: string, threadId: string) => void;
      onTabs: () => void;
      onHome: () => void;
      onNewTaskInGroup: (id: string) => void;
    };
    scroll: { offset: number };
    shelves: { list: unknown };
  }[],
  /** The drawer's progress, as the drawer hands it to the sidebar panel. */
  progress: { value: 0 },
  drawer: {
    panel: null as ReactNode,
    side: "",
    swipeOpen: false,
    width: 0,
    onShown: null as null | ((shown: boolean) => void),
  },
  i18n: { isRTL: false },
  verticalBar: false,
  dock: null as null | {
    readonly covered: boolean;
    readonly current: string | null;
    readonly onOpenTab: (tabId: string) => void;
    readonly onSelect: (destination: "NewTask" | "Tabs" | "Thread" | "ThreadTabs") => void;
    readonly placement: string | null;
  },
  /** The screen the raised pins belong to: another in front puts them away. */
  pinsScreen: null as string | null,
  openDrawer: vi.fn(),
  closeDrawer: vi.fn(),
}));

vi.mock("../ui/composer-editor.js", () => ({ dismissKeyboard: harness.dismiss }));
vi.mock("../ui/vertical-bar.js", () => ({ useVerticalBar: () => harness.verticalBar }));
// The dock itself is drawn and measured in its own tests; here, what the shell hands it.
// The zoom a tab opens out of its card with is its own business (tab-zoom.interaction.test.tsx).
vi.mock("../shell/tab-zoom.js", () => ({
  TabZoomLayer: ({ children }: { readonly children?: ReactNode }) => children,
}));
// Raising the pinned tabs is its own business too (pins-layer.interaction.test.tsx).
vi.mock("../shell/pins-layer.js", () => ({
  PinsLayer: ({ children, screen }: { readonly children?: ReactNode; screen: string | null }) => {
    harness.pinsScreen = screen;
    return children;
  },
}));
vi.mock("../shell/tab-dock.js", () => ({
  TabDockLayer: (props: {
    children?: ReactNode;
    covered: boolean;
    current: string | null;
    onOpenTab: (tabId: string) => void;
    onSelect: (destination: "NewTask" | "Tabs" | "Thread" | "ThreadTabs") => void;
    placement: string | null;
  }) => {
    harness.dock = {
      covered: props.covered,
      current: props.current,
      onOpenTab: props.onOpenTab,
      onSelect: props.onSelect,
      placement: props.placement,
    };
    return (
      <div data-dock={props.placement ?? "none"} data-dock-current={props.current ?? "none"}>
        {props.children}
      </div>
    );
  },
}));
vi.mock("react-native", () => ({
  AccessibilityInfo: { sendAccessibilityEvent: harness.sendAccessibilityEvent },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
  I18nManager: harness.i18n,
  Keyboard: { dismiss: harness.dismiss },
  Platform: { OS: "ios" },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  useWindowDimensions: () => ({
    fontScale: harness.fontScale,
    height: harness.bounds.height,
    width: harness.bounds.width,
  }),
}));
vi.mock("@react-navigation/native", () => ({
  CommonActions: {
    reset: (payload: object) => ({ payload, type: "RESET" }),
  },
  StackActions: {
    pop: (count: number) => ({ payload: { count }, type: "POP" }),
    popToTop: () => ({ type: "POP_TO_TOP" }),
    push: (name: string, params?: object) => ({ payload: { name, params }, type: "PUSH" }),
    replace: (name: string, params?: object) => ({ payload: { name, params }, type: "REPLACE" }),
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
  useSharedValue: (value: unknown) => ({ value }),
}));
vi.mock("../ui/motion.js", () => ({ appear: {}, exit: {}, move: undefined }));
vi.mock("react-native-reserved-regions", () => ({
  ReservedRegionsProvider: (props: {
    children?: ReactNode;
    onLayout?: (event: { nativeEvent: { layout: typeof harness.bounds } }) => void;
  }) => {
    const { height, width } = harness.bounds;
    const { onLayout } = props;
    useEffect(() => {
      onLayout?.({ nativeEvent: { layout: { height, width } } });
    }, [height, onLayout, width]);
    return <div data-surface="shell">{props.children}</div>;
  },
  useReservedRegions: () => harness.regions,
  useReservedRegionsReady: () => harness.ready,
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: ({
    children,
    style,
    testID,
  }: {
    children?: ReactNode;
    style?: unknown;
    testID?: string;
  }) => (
    <div data-pane data-style={JSON.stringify(flatten(style))} data-testid={testID}>
      {children}
    </div>
  ),
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));

/** Style arrays as React Native merges them, so a test can read the result. */
function flatten(style: unknown): Record<string, unknown> {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flatten));
  return typeof style === "object" && style !== null ? (style as Record<string, unknown>) : {};
}
// The drawer's gesture and settle run on the UI thread and are its own; here, what the shell hands
// it, and its open and close as the shell asks for them.
vi.mock("./sidebar-drawer.js", () => ({
  SidebarDrawer: (props: {
    children: ReactNode;
    onShownChanged: (shown: boolean) => void;
    ref?: { current: unknown } | ((value: unknown) => void);
    renderPanel: (progress: unknown) => ReactNode;
    side: string;
    swipeOpen: boolean;
    width: number;
  }) => {
    const methods = { close: harness.closeDrawer, open: harness.openDrawer };
    if (typeof props.ref === "function") props.ref(methods);
    else if (props.ref) props.ref.current = methods;
    harness.drawer.side = props.side;
    harness.drawer.swipeOpen = props.swipeOpen;
    harness.drawer.width = props.width;
    harness.drawer.onShown = props.onShownChanged;
    const panel = props.renderPanel(harness.progress);
    harness.drawer.panel = panel;
    return (
      <div>
        <aside>{panel}</aside>
        {props.children}
      </div>
    );
  },
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useHostUserId: () => "user-a",
  useMobileClient: () => ({ drafts: harness.drafts }),
  useSelectedHostClient: () => null,
}));
vi.mock("./sidebar-panel.js", () => ({
  SidebarPanel: (props: (typeof harness.panels)[number]) => {
    harness.panels.push({ ...props, inView: props.viewed.current });
    return (
      <nav data-docked={props.docked} data-visible={props.visible}>
        <button onClick={props.actions.close}>Close</button>
        <button onClick={() => props.actions.onOpenTask("deployment-a", "thread-b")}>Task B</button>
        <button onClick={props.actions.onTabs}>Tabs</button>
        <button onClick={props.actions.onDeployment}>Home page</button>
        <button onClick={props.actions.onSettings}>Settings</button>
        <button onClick={props.actions.onSearch}>Search tasks</button>
        <button onClick={() => props.actions.onNewTaskInGroup("sales")}>In Sales</button>
        <button onClick={props.actions.onHome}>Home</button>
      </nav>
    );
  },
}));

import { sideMemory } from "../side-memory.js";
import { SidebarShell } from "./sidebar-shell.js";
import {
  sidebarRef,
  useSidebarControl,
  useSidebarDocked,
  useSidebarVisible,
} from "./sidebar-context.js";

const tabB = "tab_b";
/** Tab B as a route names it: by its tabId alone, never a session or a viewing lease. */
const tabBRoute = { deploymentId: "deployment-a", tabId: tabB };

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  sideMemory.clear();
  harness.bounds = { height: 844, width: 390 };
  harness.ready = true;
  harness.regions = [];
  harness.fontScale = 1;
  harness.panels = [];
  harness.dismiss.mockReset();
  harness.sendAccessibilityEvent.mockReset();
  harness.dispatch.mockReset();
  harness.openDrawer.mockReset();
  harness.closeDrawer.mockReset();
  harness.i18n.isRTL = false;
  harness.verticalBar = false;
  harness.dock = null;
  harness.pinsScreen = null;
});

const mounts = { count: 0, unmounts: 0 };

/** Stands in for the navigator: it counts its own lifetime and holds local state. */
function Stack(): ReactNode {
  const [draft, setDraft] = useState("");
  const covered = useSidebarVisible();
  const control = useSidebarControl();
  const docked = useSidebarDocked();
  useEffect(() => {
    mounts.count += 1;
    return () => {
      mounts.unmounts += 1;
    };
  }, []);
  return (
    <main data-covered={covered} data-docked={docked}>
      <input aria-label="Draft" onChange={(event) => setDraft(event.target.value)} value={draft} />
      <button onClick={() => control?.open()}>Menu</button>
    </main>
  );
}

const home = { key: "home-key", name: "Home", params: { deploymentId: "deployment-a" } };
/** Home's places as its own navigator keeps them, with the place at `index` in front. */
const places = (index: 0 | 1) => ({
  index,
  routes: [
    { key: "new-task-key", name: "NewTask" },
    { key: "tabs-key", name: "Tabs" },
  ],
});
/** Home with Tabs in front. */
const onTabs = { ...home, state: places(1) };
/** The reset that brings `from` forward with the place at `index` in front, its places kept. */
const showing = (from: Route, index: 0 | 1) => ({
  type: "RESET",
  payload: {
    index: 0,
    routes: [
      {
        ...from,
        state: {
          index,
          routes: from.state?.routes ?? [{ name: "NewTask" }, { name: "Tabs" }],
          stale: true,
        },
      },
    ],
  },
});
const threadA = {
  key: "thread-a-key",
  name: "Thread",
  params: { deploymentId: "deployment-a", threadId: "thread-a" },
};

type Route = {
  readonly key: string;
  readonly name: string;
  readonly params?: object;
  readonly state?: {
    readonly index: number;
    readonly routes: readonly { readonly key: string; readonly name: string }[];
  };
};

async function mount(routes: readonly Route[] = [home]) {
  mounts.count = 0;
  mounts.unmounts = 0;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  let state = { index: routes.length - 1, routes };
  const getState = vi.fn(() => state);
  /** Draws the shell again, over a different stack when one is given. */
  const render = async (next: readonly Route[] = state.routes) => {
    state = { index: next.length - 1, routes: next };
    await act(async () =>
      root.render(
        <SidebarShell navigation={{ dispatch: harness.dispatch, getState }} state={state}>
          <Stack />
        </SidebarShell>,
      ),
    );
    await act(async () => undefined);
  };
  await render();
  return { container, getState, render };
}

function main(container: HTMLElement): HTMLElement {
  const found = container.querySelector("main");
  if (found === null) throw new Error("The stack is not mounted.");
  return found;
}

function press(container: HTMLElement, label: string) {
  const target = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  );
  if (!target) throw new Error(`No control named ${label}`);
  act(() => target.click());
}

function typeDraft(container: HTMLElement, words: string) {
  const field = container.querySelector<HTMLInputElement>('input[aria-label="Draft"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, words);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const lastPanel = () => harness.panels.at(-1)!;

function stackStyle(container: HTMLElement): Record<string, unknown> {
  const column = container.querySelector<HTMLElement>('[data-testid="stack-column"]');
  if (column === null) throw new Error("No stack column.");
  return JSON.parse(column.dataset["style"] ?? "{}") as Record<string, unknown>;
}

describe("the sidebar as the window changes shape", () => {
  it("lets a swipe open the drawer on a place and leaves a drill-in's to its Back", async () => {
    const { render } = await mount([home]);
    expect(harness.drawer.swipeOpen).toBe(true);
    await render([onTabs]);
    expect(harness.drawer.swipeOpen).toBe(true);
    // A task opened over Home is a place beside it, and is marked open: its swipe opens the
    // sidebar its siblings are in.
    await render([home, threadA]);
    expect(harness.drawer.swipeOpen).toBe(true);
    expect(lastPanel().selectedThreadId).toBe("thread-a");
    // Done is a place the sidebar opens too; a task opened from it is drilled into, back to Done.
    const done = { key: "done", name: "DoneTasks", params: { deploymentId: "deployment-a" } };
    await render([home, done]);
    expect(harness.drawer.swipeOpen).toBe(true);
    await render([home, done, threadA]);
    expect(harness.drawer.swipeOpen).toBe(false);
    // A subagent drilled into over a task leaves that task marked.
    await render([home, threadA, { key: "subagent", name: "Subagent" }]);
    expect(harness.drawer.swipeOpen).toBe(false);
    expect(lastPanel().selectedThreadId).toBe("thread-a");
    // A sheet over a root leaves it in charge.
    await render([onTabs, { key: "sheet", name: "NewThread" }]);
    expect(harness.drawer.swipeOpen).toBe(true);
    // Search is presented over whatever it was opened from, which stays in charge.
    await render([onTabs, { key: "search", name: "BrowserSearch" }]);
    expect(harness.drawer.swipeOpen).toBe(true);
    // An agent's task opened from its mark on a card is drilled into, though a task alone
    // over Home's new task is a root.
    await render([onTabs, { ...threadA, key: "from-tabs" }]);
    expect(harness.drawer.swipeOpen).toBe(false);
    // Phone setup over Home is a step to finish, not somewhere to be.
    await render([home, { key: "setup", name: "SetUpPhone" }]);
    expect(harness.drawer.swipeOpen).toBe(false);
    // A tab opened from Tabs is drilled into: its own swipe goes back to the grid.
    await render([onTabs, { key: "tab", name: "WorkspaceBrowser", params: tabBRoute }]);
    expect(harness.drawer.swipeOpen).toBe(false);
    await render([home]);
    expect(harness.drawer.swipeOpen).toBe(true);
    expect(mounts).toEqual({ count: 1, unmounts: 0 });
  });

  it("hands every close to the drawer, which alone knows whether anything is left to close", async () => {
    const { container, render } = await mount([home, threadA]);
    harness.closeDrawer.mockClear();
    // The shell keeps no copy of whether the drawer is closing, so none can go stale and turn a
    // close away: what the drawer shows is the drawer's to say.
    act(() => sidebarRef.current?.close());
    expect(harness.closeDrawer).toHaveBeenCalledOnce();

    act(() => harness.drawer.onShown?.(true));
    press(container, "Task B");
    expect(harness.closeDrawer).toHaveBeenCalledTimes(2);
    // The task chosen comes to front while the drawer is still sliding away, and asks again.
    await render([home, { ...threadA, key: "thread-b-key" }]);
    expect(harness.closeDrawer).toHaveBeenCalledTimes(3);
  });

  it("opens the drawer from the leading edge, which is the right in a right-to-left language", async () => {
    await mount([home, threadA]);
    expect(harness.drawer.side).toBe("left");
    harness.i18n.isRTL = true;
    await mount([home, threadA]);
    expect(harness.drawer.side).toBe("right");
  });

  it("carries the chosen group to the existing Home draft, even when already there", async () => {
    const { container } = await mount([home]);
    press(container, "In Sales");
    expect(harness.dispatch).toHaveBeenLastCalledWith({
      type: "RESET",
      payload: { index: 0, routes: [{ ...home, params: { ...home.params, groupId: "sales" } }] },
    });
  });

  it("opens a row's place over the same mounted Home, from wherever the reader is", async () => {
    const { container } = await mount([onTabs]);
    press(container, "Tabs");
    expect(harness.dispatch).not.toHaveBeenCalled();
    // Every other root stands over Home's new task, Tabs giving way to it beneath.
    press(container, "Home page");
    expect(harness.dispatch).toHaveBeenLastCalledWith({
      type: "RESET",
      payload: {
        index: 1,
        routes: [
          { ...onTabs, state: { ...places(0), stale: true } },
          { name: "Deployment", params: { deploymentId: "deployment-a" } },
        ],
      },
    });
    // New task brings the same Home's composer forward, its places kept.
    press(container, "Home");
    expect(harness.dispatch).toHaveBeenLastCalledWith(showing(onTabs, 0));
    // From a root over the new task, New task is Home beneath it.
    const task = await mount([home, threadA]);
    press(task.container, "Home");
    expect(harness.dispatch).toHaveBeenLastCalledWith({ type: "POP_TO_TOP" });
    // Automations, deep under the Home's page, is left for Tabs: nothing is kept behind it.
    const deep = await mount([
      home,
      { key: "page", name: "Deployment", params: { deploymentId: "deployment-a" } },
      { key: "automations", name: "Schedules", params: { deploymentId: "deployment-a" } },
      { key: "detail", name: "Schedule" },
    ]);
    press(deep.container, "Tabs");
    expect(harness.dispatch).toHaveBeenLastCalledWith(showing(home, 1));
    // A tab over Tabs gives way to the grid it was opened from.
    const tab = await mount([onTabs, { key: "tab", name: "WorkspaceBrowser", params: tabBRoute }]);
    press(tab.container, "Tabs");
    expect(harness.dispatch).toHaveBeenLastCalledWith({ type: "POP_TO_TOP" });
  });

  // Marking a place draws the panel's whole list again, which a press on the dock waited for with
  // the drawer closed and nobody looking at it.
  it("marks a new place after the switch is drawn while closed, and with it while open", async () => {
    const { render } = await mount([home]);
    const marksOf = async (routes: readonly Route[]) => {
      const before = harness.panels.length;
      await render(routes);
      return harness.panels.slice(before).map(({ destination }) => destination);
    };
    expect(await marksOf([onTabs])).toEqual([null, "Tabs"]);
    act(() => harness.drawer.onShown?.(true));
    expect((await marksOf([home]))[0]).toBeNull();
  });

  it("tells the closed panel which task is in view at once, however late it marks it", async () => {
    const { render } = await mount([home, threadA]);
    const before = harness.panels.length;
    await render([
      home,
      { ...threadA, key: "b", params: { ...threadA.params, threadId: "thread-b" } },
    ]);
    expect(
      harness.panels
        .slice(before)
        .map(({ inView, selectedThreadId }) => [selectedThreadId, inView]),
    ).toEqual([
      ["thread-a", "thread-b"],
      ["thread-b", "thread-b"],
    ]);
  });

  it("marks nothing on Home, Tabs on Tabs and the tabs over it, and the Home's row on its page", async () => {
    const { render } = await mount([home, threadA]);
    // A task is marked by its own row.
    expect(lastPanel()).toMatchObject({ destination: null, selectedThreadId: "thread-a" });
    await render([onTabs]);
    expect(lastPanel().destination).toBe("Tabs");
    await render([onTabs, { key: "tab-key", name: "WorkspaceBrowser", params: tabBRoute }]);
    expect(lastPanel()).toMatchObject({ destination: "Tabs", selectedThreadId: null });
    // An agent's task opened from its mark on a card is drilled into over Tabs: Tabs, the root,
    // is the one marked, and the task is only the one in view.
    await render([onTabs, { ...threadA, key: "from-tabs" }]);
    expect(lastPanel()).toMatchObject({
      destination: "Tabs",
      selectedThreadId: null,
      viewedThreadId: "thread-a",
    });
    // A page opened from its task is a drill-in: the task stays the one marked.
    await render([
      home,
      threadA,
      { key: "owned", name: "WorkspaceBrowser", params: { ...tabBRoute, threadId: "thread-a" } },
    ]);
    expect(lastPanel()).toMatchObject({ destination: null, selectedThreadId: "thread-a" });
    const page = { key: "page", name: "Deployment", params: { deploymentId: "deployment-a" } };
    await render([home, page]);
    expect(lastPanel().destination).toBe("Deployment");
    // Apps pushed from the Home's page leaves the Home's row marked.
    await render([
      home,
      page,
      { key: "apps", name: "Apps", params: { deploymentId: "deployment-a" } },
    ]);
    expect(lastPanel().destination).toBe("Deployment");
    // Home is a new task: New task is the way there, and no row is marked.
    await render([home]);
    expect(lastPanel()).toMatchObject({ destination: null, selectedThreadId: null });
  });

  it("draws the tab dock once over the stack's pane, marking the place in front and nothing else", async () => {
    const { container, render } = await mount([home]);
    const pane = container.querySelector('[data-testid="stack-column"]')!;
    expect(pane.querySelectorAll("[data-dock]")).toHaveLength(1);
    expect(pane.querySelector("[data-dock] main")).not.toBeNull();
    expect(harness.dock).toMatchObject({ covered: false, current: "NewTask", placement: "bar" });
    await render([onTabs]);
    expect(harness.dock).toMatchObject({ covered: false, current: "Tabs" });
    await render([{ ...home, state: places(0) }]);
    expect(harness.dock).toMatchObject({ covered: false, current: "NewTask" });
    // A sheet or modal over Home sends the dock away, the place kept marked beneath it, and
    // closing it brings the dock back.
    await render([onTabs, { key: "sheet", name: "NewThread" }]);
    expect(harness.dock).toMatchObject({ covered: true, current: "Tabs" });
    await render([onTabs]);
    expect(harness.dock).toMatchObject({ covered: false, current: "Tabs" });
    for (const name of [
      "Agents",
      "AgentAuthorization",
      "SetupAi",
      "NotificationsIntro",
      "QuietlyMoved",
    ]) {
      await render([home, { key: name, name }]);
      expect(harness.dock, name).toMatchObject({ covered: true, current: "NewTask" });
    }
    // A card pushed inside a sheet is still part of what is presented over the root.
    await render([home, { key: "sheet", name: "NewThread" }, { key: "inner", name: "Apps" }]);
    expect(harness.dock?.covered).toBe(true);
    await render([home]);
    expect(harness.dock).toMatchObject({ covered: false, current: "NewTask" });
    // Full-screen tasks share the switch, including tasks opened from the grid.
    await render([home, threadA]);
    expect(harness.dock?.current).toBe("Thread");
    await render([onTabs, { key: "tab", name: "WorkspaceBrowser", params: tabBRoute }]);
    expect(harness.dock?.current).toBeNull();
    await render([onTabs, { key: "search", name: "BrowserSearch" }]);
    expect(harness.dock).toMatchObject({ covered: true, current: "Tabs" });
    await render([onTabs, { ...threadA, key: "from-tabs" }]);
    expect(harness.dock?.current).toBe("Thread");
    await render([
      home,
      { key: "done", name: "DoneTasks", params: { deploymentId: "deployment-a" } },
    ]);
    expect(harness.dock?.current).toBeNull();
    // Beside iPhone Duo's vertical bar it stands in that bar's column.
    harness.verticalBar = true;
    await render([home]);
    expect(harness.dock?.placement).toBe("rail");
    // Docked, the column's rows go between the two and there is no dock.
    harness.verticalBar = false;
    harness.bounds = { height: 1133, width: 744 };
    await render([home]);
    expect(harness.dock?.placement).toBeNull();
    // Outside a Home there is nowhere to switch between.
    await render([{ key: "deployments", name: "Deployments" }]);
    expect(harness.dock).toMatchObject({ current: null, placement: null });
    expect(mounts).toEqual({ count: 1, unmounts: 0 });
  });

  it("switches places from the dock the way the sidebar's rows do, in the same Home", async () => {
    const { render } = await mount([home]);
    act(() => harness.dock?.onSelect("Tabs"));
    expect(harness.dispatch).toHaveBeenLastCalledWith(showing(home, 1));
    await render([onTabs]);
    act(() => harness.dock?.onSelect("NewTask"));
    expect(harness.dispatch).toHaveBeenLastCalledWith(showing(onTabs, 0));
    expect(harness.dispatch).toHaveBeenCalledTimes(2);
    expect(mounts).toEqual({ count: 1, unmounts: 0 });
  });

  it("opens a pinned tab chosen by holding Tabs over the screen it was chosen from", async () => {
    const { render } = await mount([home, threadA]);
    const screen = harness.pinsScreen;
    act(() => harness.dock?.onOpenTab(tabB));
    expect(harness.dispatch).toHaveBeenLastCalledWith({
      payload: { name: "WorkspaceBrowser", params: tabBRoute },
      type: "PUSH",
    });
    // The screen that comes up is another one, which puts the raised pins away.
    await render([home, threadA, { key: "page", name: "WorkspaceBrowser", params: tabBRoute }]);
    expect(harness.pinsScreen).not.toBe(screen);
  });

  it("keeps the exact thread under its grid, including a task opened from Search", async () => {
    const { getState, render } = await mount([home, threadA]);
    const grid = {
      name: "ThreadTabs",
      params: { deploymentId: "deployment-a", originThreadId: "thread-a" },
    };
    const route = { key: "grid", ...grid };
    const select = harness.dock!.onSelect;
    act(() => select("ThreadTabs"));
    expect(harness.dispatch).toHaveBeenLastCalledWith({ type: "PUSH", payload: grid });
    getState.mockReturnValueOnce({ index: 2, routes: [home, threadA, route] });
    act(() => select("ThreadTabs"));
    expect(harness.dispatch).toHaveBeenCalledTimes(1);
    await render([home, threadA, route]);
    expect(lastPanel().destination).toBe("Tabs");
    expect(harness.drawer.swipeOpen).toBe(true);
    expect(harness.dock?.current).toBe("ThreadTabs");
    act(() => select("ThreadTabs"));
    expect(harness.dispatch).toHaveBeenCalledTimes(1);
    await render([home, threadA, route, { name: "ThreadSettings", key: "sheet" }]);
    expect(harness.dock).toMatchObject({ current: "ThreadTabs", covered: true });
    act(() => select("Thread"));
    expect(harness.dispatch).toHaveBeenCalledTimes(1);
    const search = { key: "search", name: "TaskSearch" };
    await render([home, search, threadA]);
    expect(harness.dock?.current).toBe("Thread");
    expect(harness.drawer.swipeOpen).toBe(false);
    await render([home, search, threadA, route]);
    expect(harness.drawer.swipeOpen).toBe(false);
    act(() => select("Thread"));
    expect(harness.dispatch).toHaveBeenLastCalledWith({ type: "POP", payload: { count: 1 } });
  });

  it("keeps the stack mounted with its draft, and navigates nowhere, through unfold and fold", async () => {
    const { container, render } = await mount([home, threadA]);
    typeDraft(container, "half a thought");
    expect(main(container).dataset["docked"]).toBe("false");
    expect(lastPanel().docked).toBe(false);

    harness.bounds = { height: 1133, width: 744 };
    await render();
    expect(lastPanel().docked).toBe(true);
    expect(main(container).dataset["docked"]).toBe("true");

    harness.bounds = { height: 844, width: 390 };
    await render();
    expect(lastPanel().docked).toBe(false);

    harness.bounds = { height: 1000, width: 980 };
    harness.regions = [
      {
        frame: { height: 1000, width: 24, x: 470, y: 0 },
        kind: "division",
        occludesContent: false,
      },
    ];
    await render();
    expect(lastPanel().docked).toBe(true);

    expect(mounts).toEqual({ count: 1, unmounts: 0 });
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Draft"]')?.value).toBe(
      "half a thought",
    );
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("does not dock before the surface is measured, then docks without remounting", async () => {
    harness.bounds = { height: 1133, width: 744 };
    harness.ready = false;
    const { render } = await mount();
    expect(lastPanel().docked).toBe(false);
    harness.ready = true;
    await render();
    expect(lastPanel().docked).toBe(true);
    expect(mounts).toEqual({ count: 1, unmounts: 0 });
  });

  it("does not count a docked sidebar as covering the conversation, and reads tasks while it shows", async () => {
    harness.bounds = { height: 1133, width: 744 };
    const { container } = await mount([home, threadA]);
    expect(main(container).dataset["covered"]).toBe("false");
    expect(lastPanel()).toMatchObject({
      docked: true,
      selectedThreadId: "thread-a",
      visible: true,
    });
    // Docking is not opening: nothing takes screen-reader focus as it appears.
    expect(harness.sendAccessibilityEvent).not.toHaveBeenCalled();
    expect(harness.drawer.swipeOpen).toBe(false);
  });

  it("puts a task chosen from the docked sidebar over the same mounted Home, never behind another task", async () => {
    harness.bounds = { height: 1133, width: 744 };
    const { container } = await mount([home, threadA]);
    press(container, "Task B");
    expect(harness.dispatch).toHaveBeenCalledTimes(1);
    const action = harness.dispatch.mock.calls[0]![0] as {
      payload: { index: number; routes: { key?: string; name: string; params?: object }[] };
      type: string;
    };
    expect(action.type).toBe("RESET");
    expect(action.payload.index).toBe(1);
    expect(action.payload.routes[0]).toBe(home);
    expect(action.payload.routes[1]).toMatchObject({
      name: "Thread",
      params: { deploymentId: "deployment-a", threadId: "thread-b" },
    });
  });

  it("does nothing when the task chosen is the one already open", async () => {
    harness.bounds = { height: 1133, width: 744 };
    const { container } = await mount([
      home,
      { ...threadA, params: { deploymentId: "deployment-a", threadId: "thread-b" } },
    ]);
    press(container, "Task B");
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("leaves the docked sidebar where it is when the Menu is pressed, touching neither the keyboard nor the drawer", async () => {
    harness.bounds = { height: 1133, width: 744 };
    const { container, render } = await mount();
    press(container, "Menu");
    await render();
    expect(lastPanel().docked).toBe(true);
    expect(harness.dismiss).not.toHaveBeenCalled();
    expect(harness.openDrawer).not.toHaveBeenCalled();
  });

  it("opens the drawer from the Menu where there is no room to dock", async () => {
    const { container } = await mount();
    press(container, "Menu");
    expect(harness.openDrawer).toHaveBeenCalledTimes(1);
    expect(harness.dismiss).toHaveBeenCalledTimes(1);
  });

  it("gives a page in front the sidebar's room however it was reached, and docks it again behind", async () => {
    harness.bounds = { height: 900, width: 1200 };
    const { container, render } = await mount([home, threadA]);
    expect(lastPanel().docked).toBe(true);
    const sidebarColumn = () => container.querySelector('[data-testid="sidebar-column"]');
    // A share of the surface, so it is as wide as the window in the frame that turns.
    const whole = { marginBottom: 0, marginStart: 0, marginTop: 0, width: "100%" };
    // Room for the sidebar beside a page and its agent's Thread, but that is three panes.
    const fromThread = {
      key: "owned-key",
      name: "WorkspaceBrowser",
      params: { deploymentId: "deployment-a", tabId: "tab_t", threadId: "thread-a" },
    };
    await render([home, threadA, fromThread]);
    expect(lastPanel().docked).toBe(false);
    expect(sidebarColumn()).toBeNull();
    expect(main(container).dataset["docked"]).toBe("false");
    expect(stackStyle(container)).toMatchObject(whole);
    await render([home, threadA, fromThread, { key: "sheet", name: "BrowserTabs" }]);
    expect(lastPanel().docked).toBe(false);
    expect(sidebarColumn()).toBeNull();
    expect(stackStyle(container)).toMatchObject(whole);
    await render([
      home,
      threadA,
      fromThread,
      { key: "sheet", name: "BrowserTabs" },
      { key: "modal", name: "AgentAuthorization" },
    ]);
    expect(lastPanel().docked).toBe(false);
    expect(stackStyle(container)).toMatchObject(whole);
    await render([home, { key: "tab-key", name: "WorkspaceBrowser", params: tabBRoute }]);
    expect(lastPanel().docked).toBe(false);
    expect(stackStyle(container)).toMatchObject(whole);

    // Back from the page, the sidebar is where room left it: a width inside the
    // threshold's margin keeps it docked, as it would have without the page.
    await render([home, threadA]);
    expect(lastPanel().docked).toBe(true);
    harness.bounds = { height: 900, width: 700 };
    await render();
    expect(lastPanel().docked).toBe(true);
    await render([home, threadA, fromThread]);
    expect(lastPanel().docked).toBe(false);
    await render([home, threadA]);
    expect(lastPanel().docked).toBe(true);

    expect(mounts).toEqual({ count: 1, unmounts: 0 });
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("opens the Home's own page over a task in its place, carrying no conversation", async () => {
    harness.bounds = { height: 1133, width: 744 };
    const { container } = await mount([home, threadA]);
    press(container, "Home page");
    expect(harness.dispatch).toHaveBeenCalledTimes(1);
    const action = harness.dispatch.mock.calls[0]![0] as {
      payload: { index: number; routes: { name: string; params?: object }[] };
      type: string;
    };
    expect(action).toMatchObject({ payload: { index: 1 }, type: "RESET" });
    expect(action.payload.routes[0]).toBe(home);
    expect(action.payload.routes[1]).toEqual({
      name: "Deployment",
      params: { deploymentId: "deployment-a" },
    });
  });

  it("opens Search over the task in front, which its Cancel and Back return to", async () => {
    harness.bounds = { height: 1133, width: 744 };
    const { container } = await mount([home, threadA]);
    press(container, "Search tasks");
    // Over the task rather than in its place; what the stack does with it is in
    // navigation-state.test.ts.
    expect(harness.dispatch).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenCalledWith({
      payload: { name: "TaskSearch", params: { deploymentId: "deployment-a" } },
      type: "NAVIGATE",
    });
  });

  it("opens the Home's own Settings from Settings, over whatever is in front", async () => {
    harness.bounds = { height: 1133, width: 744 };
    const { container } = await mount([home, threadA]);
    press(container, "Settings");
    expect(harness.dispatch).toHaveBeenCalledWith({
      payload: { name: "Settings", params: { deploymentId: "deployment-a" } },
      type: "PUSH",
    });
  });

  it("opens Tabs over a task as the Deployment's tabs, carrying no conversation", async () => {
    harness.bounds = { height: 1133, width: 744 };
    const { container } = await mount([home, threadA]);
    press(container, "Tabs");
    expect(harness.dispatch).toHaveBeenCalledOnce();
    expect(harness.dispatch).toHaveBeenLastCalledWith(showing(home, 1));
  });
});

describe("the drawer over the screen", () => {
  it("comes in over the whole window, keeping the screen stationary beneath it, and counts any movement as covering it", async () => {
    const { container } = await mount([home]);
    expect(harness.drawer).toMatchObject({ width: 390 });
    const drawer = harness.panels.find((panel) => !panel.docked)!;
    expect(drawer).toMatchObject({ rail: false, visible: false, width: 390 });
    // The list arrives on the one progress the drawer reports, with the screen under it.
    expect(drawer.progress).toBe(harness.progress);
    // The stack's pane, its dock with it, is the screen the drawer covers; the sidebar is apart.
    const pane = container.querySelector('[data-testid="stack-column"]')!;
    expect(container.querySelector("aside")!.contains(pane)).toBe(false);
    expect(main(container).dataset["covered"]).toBe("false");
    // The drawer says when it covers the screen, a drag from its first point included.
    act(() => harness.drawer.onShown?.(true));
    expect(main(container).dataset["covered"]).toBe("true");
    expect(harness.dismiss).toHaveBeenCalled();
    act(() => harness.drawer.onShown?.(false));
    expect(main(container).dataset["covered"]).toBe("false");
    act(() => harness.drawer.onShown?.(true));
    expect(main(container).dataset["covered"]).toBe("true");
    expect(harness.panels.at(-1)?.visible).toBe(true);
  });

  it("spans the whole of a wide window that does not dock it", async () => {
    harness.bounds = { height: 900, width: 700 };
    harness.fontScale = 3;
    await mount([home]);
    expect(lastPanel().docked).toBe(false);
    expect(harness.drawer.width).toBe(700);
  });

  it("stops at a fold nearer than the far side rather than lying across it", async () => {
    harness.bounds = { height: 800, width: 640 };
    harness.regions = [
      { frame: { height: 800, width: 20, x: 300, y: 0 }, kind: "division", occludesContent: true },
    ];
    await mount([home, threadA]);
    expect(lastPanel().docked).toBe(false);
    expect(harness.drawer.width).toBe(300);
  });

  it("closes from its Close while it shows", async () => {
    const { container } = await mount([home]);
    harness.closeDrawer.mockClear();
    act(() => harness.drawer.onShown?.(true));
    press(container, "Close");
    expect(harness.closeDrawer).toHaveBeenCalledOnce();
  });

  it("comes in over the whole window beside iPhone Duo's vertical bar, its controls in that bar's column", async () => {
    harness.verticalBar = true;
    await mount([home]);
    expect(harness.panels.find((panel) => !panel.docked)?.rail).toBe(true);
    expect(harness.drawer).toMatchObject({ width: 390 });
  });

  it("hands the drawer nothing to fill beside a docked column, and no swipe to open it", async () => {
    harness.bounds = { height: 1133, width: 744 };
    await mount([home]);
    expect(lastPanel()).toMatchObject({ docked: true });
    expect(harness.drawer.panel).toBeNull();
    expect(harness.drawer.swipeOpen).toBe(false);
  });
});

describe("the shell around what the system reserves", () => {
  it("keeps the stack to one side of a fold the sidebar is not docked at, without remounting it", async () => {
    harness.bounds = { height: 900, width: 720 };
    harness.regions = [
      { frame: { height: 900, width: 20, x: 350, y: 0 }, kind: "division", occludesContent: true },
    ];
    const { container, render } = await mount([home, threadA]);
    expect(lastPanel().docked).toBe(false);
    expect(stackStyle(container)).toMatchObject({ marginStart: 0, marginTop: 0, width: 350 });

    // Unfolded: the sidebar docks on the leading side of the fold, the stack on the other.
    harness.bounds = { height: 1000, width: 1000 };
    harness.regions = [
      {
        frame: { height: 1000, width: 24, x: 470, y: 0 },
        kind: "division",
        occludesContent: false,
      },
    ];
    await render();
    expect(lastPanel().docked).toBe(true);
    expect(stackStyle(container)).toMatchObject({ marginStart: 24, width: 506 });
    expect(mounts).toEqual({ count: 1, unmounts: 0 });
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("hands a page every fold, the same whether it was reached from its Thread or from Tabs", async () => {
    harness.bounds = { height: 900, width: 900 };
    harness.regions = [
      { frame: { height: 20, width: 900, x: 0, y: 420 }, kind: "division", occludesContent: false },
    ];
    // A task keeps off the fold, on its larger side.
    const task = await mount([home, threadA]);
    expect(stackStyle(task.container)).toMatchObject({ marginBottom: 0, marginTop: 440 });
    // A page measures the fold itself, to arrange tabletop around it.
    const whole = { marginBottom: 0, marginStart: 0, marginTop: 0, width: "100%" };
    const fromThread = await mount([
      home,
      threadA,
      {
        key: "page-key",
        name: "WorkspaceBrowser",
        params: { deploymentId: "deployment-a", tabId: "tab_t", threadId: "thread-a" },
      },
    ]);
    expect(stackStyle(fromThread.container)).toMatchObject(whole);
    const fromTabs = await mount([
      onTabs,
      { key: "tab-key", name: "WorkspaceBrowser", params: tabBRoute },
    ]);
    expect(stackStyle(fromTabs.container)).toMatchObject(whole);
  });

  it("gives the drawer and the docked column one scroll position and one set of shelves, kept by the shell", async () => {
    const { render } = await mount();
    const drawerScroll = lastPanel().scroll;
    drawerScroll.offset = 480;
    // An unread Done task opened from Ready keeps its place through a fold.
    const shelves = lastPanel().shelves;
    const drawn = { ready: [{ threadId: "thread-a", done: true }] };
    shelves.list = drawn;
    harness.bounds = { height: 1133, width: 744 };
    await render();
    expect(lastPanel().docked).toBe(true);
    expect(lastPanel().scroll).toBe(drawerScroll);
    expect(lastPanel().shelves.list).toBe(drawn);
    harness.bounds = { height: 844, width: 390 };
    await render();
    expect(lastPanel().scroll).toBe(drawerScroll);
    expect(lastPanel().scroll.offset).toBe(480);
    expect(lastPanel().shelves.list).toBe(drawn);
  });
});
