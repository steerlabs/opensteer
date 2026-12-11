// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Home is a new task's composer, never a list — the tasks are in the sidebar —
 * and a task can't start before the computer has answered. A first launch with
 * no connection showed the composer under the pill on iOS while the web showed
 * the gate. A saved view keeps the composer: on a cold offline launch, before
 * any Host client exists, and as the saved list hands over to the live one.
 * The live composer is drawn as Home's root; both composers share their row
 * with the tab dock.
 *
 * Its bar has a row for its Menu and Search, and the stack lays it out below
 * it, so nothing in it clears the bar again. Beside iPhone Duo's vertical bar,
 * where the Menu stands in that bar, it has no row and clears only the status
 * bar.
 */

const harness = vi.hoisted(() => ({
  attached: true,
  focused: true,
  phoneSetup: vi.fn(() => false),
  notificationsIntro: vi.fn(),
  options: [] as object[],
  readyRevision: 0,
  saved: "pending" as "pending" | "saved" | "live",
  top: 0,
  verticalBar: false,
  dispatched: [] as { name: string; params: object }[],
  root: null as null | { scrollRef: unknown },
  /** Every prop NewTaskPane was last drawn with, to show it is handed no list. */
  pane: null as null | Record<string, unknown>,
  dockScroll: null as null | (() => void),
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
vi.mock("../ui/screen.js", () => ({ Screen: (props: { children: unknown }) => props.children }));
// Entering a root is `openTopLevel`'s own business (top-level.test.ts): here, what Home asks.
vi.mock("../top-level.js", () => ({
  enterTopLevel: (
    navigation: { dispatch: (action: object) => void },
    target: { name: string; params: object },
  ) => {
    navigation.dispatch(target);
    return true;
  },
}));
vi.mock("../navigation-header.js", () => ({
  searchHeaderOptions: (onPress: () => void) => ({ headerRight: onPress }),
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
  HeldNewTaskPane: (props: { tabDock?: boolean; topInset?: number }) =>
    `held composer${props.tabDock ? " beside the dock" : ""}${props.topInset ? ` below ${props.topInset}` : ""}`,
  NewTaskPane: (props: { root?: typeof harness.root; topInset?: number }) => {
    harness.root = props.root ?? null;
    harness.pane = props as Record<string, unknown>;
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
    options: [],
    pane: null,
    root: null,
    top: 0,
    verticalBar: false,
  });
});

function home(): string {
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  const route = { key: "home", name: "Home", params: { deploymentId: "dep_1" } } as never;
  act(() => root?.render(<HomeScreen route={route} />));
  return node.textContent ?? "";
}

describe("Home", () => {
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
    { attached: false, readyRevision: 0, saved: "saved", shows: "held composer beside the dock" },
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

  it("ends its bar with Search, which enters Search as the sidebar does", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live" });
    home();
    const options = harness.options.at(-1) as { headerRight: () => void };
    act(() => options.headerRight());
    expect(harness.dispatched).toEqual([{ name: "TaskSearch", params: { deploymentId: "dep_1" } }]);
  });

  it("keeps its row under the Menu and clears nothing the stack already cleared", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live", top: 62 });
    expect(home()).toBe("root composer");
    // Its row says the connection's own trying where a title would stand.
    expect(harness.options.at(-1)).toEqual({
      headerRight: expect.any(Function),
      headerTitle: expect.any(Function),
      headerTransparent: false,
    });
  });

  it("has no row beside the vertical bar, and clears only the status bar", () => {
    Object.assign(harness, { attached: true, readyRevision: 1, saved: "live", top: 24 });
    harness.verticalBar = true;
    expect(home()).toBe("root composer below 24");
    expect(harness.options.at(-1)).toEqual({
      headerRight: expect.any(Function),
      headerTitle: "",
      headerTransparent: true,
    });
  });
});
