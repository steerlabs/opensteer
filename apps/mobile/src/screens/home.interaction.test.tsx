// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SetTabHeader } from "../tabs/tab-heading.js";

/*
 * Home is a new task's composer, never a list — the tasks are in the sidebar —
 * and a task can't start before the computer has answered. A first launch with
 * no connection showed the composer under the pill on iOS while the web showed
 * the gate. A saved view keeps the composer: on a cold offline launch, before
 * any Host client exists, and as the saved list hands over to the live one.
 * The composer shares its row with the tab dock throughout.
 *
 * Its bar has a row for its Menu and Search, and the stack lays it out below
 * it, so nothing in it clears the bar again. Beside iPhone Duo's vertical bar,
 * where the Menu stands in that bar, it has no row and clears only the status
 * bar.
 *
 * Home's other place is Tabs, under the same bar: the bar follows the place in
 * front, and Tabs keeps none of the new task's Search or connection title.
 */

const harness = vi.hoisted(() => ({
  attached: true,
  focused: true,
  interact: undefined as (() => void) | undefined,
  phoneSetup: vi.fn(() => false),
  notificationsIntro: vi.fn(),
  options: [] as object[],
  tabHeader: undefined as SetTabHeader | undefined,
  readyRevision: 0,
  saved: "pending" as "pending" | "saved" | "live",
  top: 0,
  verticalBar: false,
  dispatched: [] as { name: string; params: object; type?: string }[],
  root: null as null | { scrollRef: unknown },
  /** Every prop NewTaskPane was last drawn with, to show it is handed no list. */
  pane: null as null | Record<string, unknown>,
  dockScroll: null as null | (() => void),
  /** Home's route in the stack's state, its places' state with it once it has one. */
  home: null as null | object,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: { push: (name: string, params: object) => ({ name, params }) },
  useIsFocused: () => harness.focused,
  useNavigation: () => ({
    dispatch: (action: { name: string; params: object }) => harness.dispatched.push(action),
    getState: () => ({ index: 0, routes: [{ key: "home", name: "Home" }] }),
    isFocused: () => true,
    setOptions: (options: object) => harness.options.push(options),
  }),
  useRoute: () => ({ key: "home" }),
  // The stack's state, with Home as it is drawn.
  useNavigationState: (select: (state: object) => unknown) =>
    select({ index: 0, routes: [harness.home] }),
}));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({
    bottom: 0,
    left: 0,
    right: harness.verticalBar ? 84 : 0,
    top: harness.top,
  }),
}));
vi.mock("../ui/vertical-bar.js", () => ({ useVerticalBar: () => harness.verticalBar }));
vi.mock("../ui/composer-editor.js", () => ({ dismissKeyboard: () => undefined }));
vi.mock("../ui/connection-title.js", () => ({ ConnectionTitle: () => null }));
vi.mock("../ui/connection-gate.js", () => ({
  Gated: (props: { children: unknown; gate: unknown }) => props.gate ?? props.children,
}));
vi.mock("../ui/screen.js", () => ({
  Screen: (props: { children: unknown; onInteractionStart?: () => void }) => {
    harness.interact = props.onInteractionStart;
    return props.children;
  },
}));
// Entering a root is `openTopLevel`'s own business (top-level.test.ts): here, what Home asks.
vi.mock("../top-level.js", () => ({
  homePlace: (route: { state?: { index: number; routes: { name: string }[] } }) =>
    route.state?.routes[route.state.index]?.name === "Tabs" ? "Tabs" : "NewTask",
  enterTopLevel: (
    navigation: { dispatch: (action: object) => void },
    target: { name: string; params: object },
  ) => {
    navigation.dispatch(target);
    return true;
  },
  openSearch: (deploymentId: string) => ({
    name: "TaskSearch",
    params: { deploymentId },
    type: "NAVIGATE",
  }),
}));
vi.mock("../navigation-header.js", () => ({
  searchHeaderOptions: (onPress: () => void) => ({
    headerRight: onPress,
    unstable_headerRightItems: () => [{ onPress }],
  }),
}));
// Home's own navigator, which keeps its places mounted, is drawn in its own tests: here each
// place is drawn as Home hands it over.
vi.mock("../shell/home-places.js", () => ({
  createHomePlacesNavigator: () => ({
    Navigator: (props: { children: unknown }) => props.children,
    Screen: (props: { children: () => unknown; name: string }) => props.children(),
  }),
}));
vi.mock("../theme.js", () => ({ color: { background: "page" } }));
vi.mock("./tabs.js", () => ({
  TabsPlace: ({ onHeaderChange }: { onHeaderChange?: SetTabHeader }) => {
    harness.tabHeader = onHeaderChange;
    return "";
  },
}));
vi.mock("../shell/tab-dock-room.js", () => ({
  useTabDockScroll: (_destination: string, scrollToStart: () => void) => {
    harness.dockScroll = scrollToStart;
  },
}));
vi.mock("../ui/mobile-client-context.js", () => ({
  useMobileSelector: (select: (snapshot: unknown) => unknown) =>
    select({
      rows: [{ deploymentId: "dep_1", name: "Mac mini", signIn: null }],
      selection: { deploymentId: "dep_1", session: null },
    }),
  useSavedSurface: () =>
    harness.saved === "saved" ? { source: "saved", userId: "usr_1" } : { source: harness.saved },
}));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => "gate",
  useAttachedHostOf: () =>
    harness.attached
      ? {
          watchPersonalResource: () => () => undefined,
          connection: {
            getSnapshot: () => ({ readyRevision: harness.readyRevision }),
            subscribe: () => () => undefined,
          },
        }
      : null,
}));
vi.mock("./new-task.js", () => ({
  NewTaskPane: (props: {
    root?: typeof harness.root;
    topInset?: number;
    hostClient: unknown;
    savedUserId?: string | null;
  }) => {
    harness.root = props.root ?? null;
    harness.pane = props as Record<string, unknown>;
    if (props.hostClient === null && props.savedUserId === "usr_1" && props.root)
      return "saved root composer";
    return `${props.root ? "root " : ""}composer${props.topInset ? ` below ${props.topInset}` : ""}`;
  },
}));
vi.mock("./notifications-intro.js", () => ({ useNotificationsIntro: harness.notificationsIntro }));
vi.mock("./setup-ai.js", () => ({ useAiSetup: () => false }));
vi.mock("../phone-setup/use-phone-setup.js", () => ({ usePhoneSetup: harness.phoneSetup }));

const { HomeScreen } = await import("./home.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  harness.phoneSetup.mockClear();
  harness.notificationsIntro.mockClear();
  Object.assign(harness, {
    dispatched: [],
    dockScroll: null,
    focused: true,
    interact: undefined,
    options: [],
    tabHeader: undefined,
    pane: null,
    root: null,
    top: 0,
    verticalBar: false,
  });
});

/** Draws Home with `place` in front, as its navigator's state says once it has one. */
function home(place?: "NewTask" | "Tabs"): string {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const route = {
    key: "home",
    name: "Home",
    params: { deploymentId: "dep_1" },
    ...(place === undefined
      ? {}
      : {
          state: {
            index: place === "Tabs" ? 1 : 0,
            routes: [
              { key: "new-task", name: "NewTask" },
              { key: "tabs", name: "Tabs" },
            ],
          },
        }),
  } as never;
  harness.home = route;
  act(() => root?.render(<HomeScreen route={route} />));
  return node.textContent ?? "";
}

describe("Home", () => {
  it.each(["touch", "editor focus"])(
    "defers late setup sheets to the next visit after %s on saved Home",
    (event) => {
      Object.assign(harness, { attached: false, readyRevision: 0, saved: "saved" });
      expect(home()).toBe("saved root composer");
      const before = harness.pane;
      const touch = harness.interact!;
      const interact = event === "touch" ? touch : (harness.pane!.onEditorFocus as () => void);
      act(() => interact());
      expect(harness.interact).toBe(touch);
      expect(harness.pane).toBe(before);
      const redraw = () => act(() => root!.render(<HomeScreen route={harness.home as never} />));
      Object.assign(harness, { attached: true, readyRevision: 1, saved: "live" });
      redraw();
      expect(document.body.textContent).toBe("root composer");
      expect(harness.phoneSetup).not.toHaveBeenCalled();
      expect(harness.notificationsIntro).not.toHaveBeenCalled();
      harness.focused = false;
      redraw();
      harness.focused = true;
      redraw();
      expect(harness.phoneSetup).toHaveBeenCalledOnce();
      expect(harness.notificationsIntro).toHaveBeenCalledOnce();
    },
  );

  it("keeps the composer mounted without running the setup prompts behind another route", () => {
    Object.assign(harness, { attached: true, focused: false, readyRevision: 1, saved: "pending" });
    expect(home()).toContain("composer");
    expect(harness.phoneSetup).not.toHaveBeenCalled();
    expect(harness.notificationsIntro).not.toHaveBeenCalled();
  });

  it.each([
    { attached: true, readyRevision: 0, saved: "pending", shows: "gate" },
    { attached: true, readyRevision: 0, saved: "saved", shows: "root composer" },
    { attached: true, readyRevision: 0, saved: "live", shows: "root composer" },
    { attached: true, readyRevision: 1, saved: "pending", shows: "root composer" },
    { attached: false, readyRevision: 0, saved: "saved", shows: "saved root composer" },
    { attached: false, readyRevision: 0, saved: "pending", shows: "gate" },
  ] as const)(
    "shows the $shows when attached is $attached, ever ready is $readyRevision and the saved view is $saved",
    ({ attached, readyRevision, saved, shows }) => {
      harness.attached = attached;
      harness.readyRevision = readyRevision;
      harness.saved = saved;
      expect(home()).toBe(shows);
    },
  );

  it("is a new task with nothing to open from it but what it starts, the tasks being in the sidebar", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live" });
    home();
    // Drawn as the root, with what scrolls above its composer and nothing else.
    expect(harness.root).toEqual({ scrollRef: expect.anything() });
    expect(Object.keys(harness.pane ?? {})).not.toContain("tasks");
    expect(harness.dispatched).toEqual([]);
    // Home in the dock, pressed again here, has a way back to the top.
    expect(harness.dockScroll).toEqual(expect.any(Function));
  });

  it("ends its bar with Search, which opens over the new task as the sidebar's does", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live" });
    home();
    const options = harness.options.at(-1) as { headerRight: () => void };
    act(() => options.headerRight());
    // Over the new task, not in its place: Search's Cancel and Back return here.
    expect(harness.dispatched).toEqual([
      { name: "TaskSearch", params: { deploymentId: "dep_1" }, type: "NAVIGATE" },
    ]);
  });

  it("keeps its row under the Menu and clears nothing the stack already cleared", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live", top: 62 });
    expect(home()).toBe("root composer");
    // Its row says the connection's own trying where a title would stand.
    expect(harness.options.at(-1)).toEqual({
      headerRight: expect.any(Function),
      headerTitle: expect.any(Function),
      headerStyle: { backgroundColor: "page" },
      headerTransparent: false,
      title: "New task",
      unstable_headerRightItems: expect.any(Function),
    });
  });

  it("has no row beside the vertical bar, and clears only the status bar", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live", top: 24 });
    harness.verticalBar = true;
    expect(home()).toBe("root composer below 24");
    expect(harness.options.at(-1)).toEqual({
      headerRight: expect.any(Function),
      headerTitle: "",
      headerStyle: { backgroundColor: "transparent" },
      headerTransparent: true,
      title: "New task",
      unstable_headerRightItems: expect.any(Function),
    });
  });

  it("titles the bar Tabs while Tabs is in front, keeping none of the new task's Search", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live" });
    home("Tabs");
    const tabs = harness.options.at(-1) as Record<string, unknown>;
    expect(tabs).toEqual({
      headerRight: expect.any(Function),
      headerTitle: "Tabs",
      headerStyle: { backgroundColor: "page" },
      headerTransparent: false,
      title: "Tabs",
      unstable_headerRightItems: expect.any(Function),
    });
    expect((tabs["headerRight"] as () => unknown)()).toBeNull();
    expect((tabs["unstable_headerRightItems"] as () => unknown)()).toEqual([]);
    // Every option the new task's bar sets, Tabs' names too, so a switch leaves none behind.
    home("NewTask");
    expect(Object.keys(tabs).sort()).toEqual(Object.keys(harness.options.at(-1)!).sort());
  });

  it("puts the grid title and filter in the native bar only while Tabs is in front", () => {
    home("Tabs");
    const header = { headerTitle: () => "Tabs 3", headerRight: () => "Filter" };
    expect(harness.tabHeader).toBeTypeOf("function");
    act(() => harness.tabHeader!(header));
    expect(harness.options.at(-1)).toMatchObject(header);
    const switchTo = (index: number) => {
      const route = harness.home as { state: { index: number } };
      route.state.index = index;
      act(() => root!.render(<HomeScreen route={route as never} />));
    };
    switchTo(0);
    expect(harness.options.at(-1)).toMatchObject({ title: "New task" });
    expect(harness.options.at(-1)).not.toMatchObject(header);
    switchTo(1);
    expect(harness.options.at(-1)).toMatchObject(header);
    harness.verticalBar = true;
    switchTo(1);
    expect(harness.tabHeader).toBeUndefined();
    expect(harness.options.at(-1)).toMatchObject({ headerTitle: "", headerTransparent: true });
    harness.verticalBar = false;
    switchTo(1);
    act(() => harness.tabHeader!(null));
    expect(harness.options.at(-1)).toMatchObject({ headerTitle: "Tabs" });
  });

  it("keeps the same bar, with no row, for Tabs beside the vertical bar, so a switch moves nothing", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live", top: 24 });
    harness.verticalBar = true;
    home("Tabs");
    expect(harness.options.at(-1)).toMatchObject({
      headerTitle: "",
      headerTransparent: true,
      headerStyle: { backgroundColor: "transparent" },
    });
  });
});
