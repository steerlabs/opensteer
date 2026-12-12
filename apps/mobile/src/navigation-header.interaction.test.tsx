// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { VoiceContext } from "@opensteer/client/react";
import { idleVoiceSnapshot, type VoiceControls, type VoiceSnapshot } from "@opensteer/client/voice";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * The Menu in a root's bar (a place: Home, a task, Tabs). What can go wrong:
 * - a docked sidebar offers a control that hides it, so a person can lose the
 *   one place to switch between tasks and tabs;
 * - with the sidebar a drawer, the Menu is missing, so it can be opened only
 *   by a swipe nobody knows about;
 * - a drill-in loses Back when Menu is added, or a presented flow loses its controls;
 * - it is a drawn view rather than a native bar item, so it is not in the
 *   vertical bar, has no label for VoiceOver, and is not a keyboard target;
 * - questions waiting are not said in its name, or are counted on it in a badge that repeats
 *   what Tasks already lists first.
 */

const harness = vi.hoisted(() => ({
  attention: 0,
  options: {} as Record<string, unknown>,
  open: vi.fn(),
  routeKey: "home",
  routes: null as readonly { key: string; name: string }[] | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: ({
    accessibilityLabel,
    children,
    onPress,
    style,
  }: {
    accessibilityLabel?: string;
    children?: ReactNode;
    onPress?: () => void;
    style?: (state: { pressed: boolean }) => unknown;
  }) => (
    <button
      aria-label={accessibilityLabel}
      data-style={JSON.stringify(style?.({ pressed: false }))}
      onClick={onPress}
    >
      {children}
    </button>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => {
  const navigation = {
    setOptions: (options: Record<string, unknown>) => {
      harness.options = { ...harness.options, ...options };
    },
  };
  // Home with Tabs in front, and a tab opened from it.
  const state = {
    index: 1,
    routes: [
      {
        key: "home",
        name: "Home",
        state: {
          index: 1,
          routes: [
            { key: "new-task", name: "NewTask" },
            { key: "tabs", name: "Tabs" },
          ],
        },
      },
      { key: "page", name: "WorkspaceBrowser" },
    ],
  };
  return {
    useNavigation: () => navigation,
    useNavigationState: (select: (value: typeof state) => unknown) =>
      select(
        harness.routes !== null
          ? { index: harness.routes.length - 1, routes: [...harness.routes] }
          : state,
      ),
    useRoute: () => ({ key: harness.routeKey }),
  };
});
vi.mock("./ui/mobile-client-context.js", () => ({
  useHostValue: () => harness.attention,
  useSelectedHostClient: () => null,
}));
vi.mock("./ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("./ui/symbol.js", () => ({
  Symbol: ({ name, tint }: { name: string; tint: string }) => (
    <span data-symbol={name} data-tint={tint} />
  ),
}));

import { TopLevelMenu } from "./navigation-header.js";
import { SidebarControlContext, SidebarDockedContext } from "./sidebar/sidebar-context.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  harness.attention = 0;
  harness.options = {};
  harness.open.mockReset();
  harness.routeKey = "home";
  harness.routes = null;
});

function mount(docked: boolean, voice: VoiceControls | null = null) {
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  const render = (next: boolean) =>
    act(() =>
      root.render(
        <SidebarControlContext.Provider value={{ close: vi.fn(), open: harness.open }}>
          <SidebarDockedContext.Provider value={next}>
            <VoiceContext value={voice}>
              <TopLevelMenu />
            </VoiceContext>
          </SidebarDockedContext.Provider>
        </SidebarControlContext.Provider>,
      ),
    );
  render(docked);
  return render;
}

interface NativeItem {
  readonly accessibilityLabel: string;
  readonly badge?: { readonly value: string };
  readonly icon?: { readonly name: string; readonly type: string };
  readonly label: string;
  readonly onPress: () => void;
  readonly type: string;
}

function leadingItems(): readonly NativeItem[] {
  const items = harness.options["unstable_headerLeftItems"];
  return typeof items === "function" ? (items as () => NativeItem[])() : [];
}

describe("the Menu in a root's bar", () => {
  it.each([
    ["home", false, ["Menu", "Talk to Opensteer"]],
    ["home", true, ["Talk to Opensteer"]],
    ["page", false, ["Talk to Opensteer"]],
  ] as const)(
    "starts voice in place at %s (docked %s) and retires the button during calls",
    (route, docked, labels) => {
      harness.routeKey = route;
      let snapshot: VoiceSnapshot = { ...idleVoiceSnapshot, available: true };
      const voice: VoiceControls = {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        subscribeLevel: () => () => {},
        start: vi.fn(async () => {}),
        openThread: vi.fn(async () => null),
        stop: vi.fn(),
        setMuted: vi.fn(),
        dismissNotice: vi.fn(),
      };
      const rerender = mount(docked, voice);
      expect(leadingItems().map((item) => item.label)).toEqual(labels);
      const button = leadingItems().at(-1)!;
      expect(button.icon).toEqual({ name: "waveform", type: "sfSymbol" });
      act(() => button.onPress());
      expect(voice.start).toHaveBeenCalledOnce();
      expect(voice.openThread).not.toHaveBeenCalled();
      expect(harness.open).not.toHaveBeenCalled();
      snapshot = { ...snapshot, phase: "connecting" };
      rerender(docked);
      expect(leadingItems().map((item) => item.label)).toEqual(labels.slice(0, -1));
      expect(harness.options.headerBackVisible).toBe(route === "page");
    },
  );

  it("is a native bar item that opens the drawer, and says the questions waiting with no badge", () => {
    harness.attention = 2;
    mount(false);
    expect(leadingItems()).toEqual([
      expect.objectContaining({
        accessibilityLabel: "Menu, 2 waiting for your answer",
        icon: { name: "line.3.horizontal", type: "sfSymbol" },
        label: "Menu",
        type: "button",
      }),
    ]);
    expect(leadingItems()[0]!.badge).toBeUndefined();
    act(() => leadingItems()[0]!.onPress());
    expect(harness.open).toHaveBeenCalledOnce();
  });

  it("is absent beside a docked sidebar, which has no control to hide it, and returns as the window narrows", () => {
    const render = mount(true);
    expect(leadingItems()).toEqual([]);
    expect((harness.options["headerLeft"] as () => ReactNode)()).toBeNull();
    render(false);
    expect(leadingItems().map((item) => item.label)).toEqual(["Menu"]);
  });

  it("leaves a drill-in its native Back alone, with no Menu beside it", () => {
    harness.routeKey = "page";
    const render = mount(false);
    expect(harness.options).toEqual({});
    render(true);
    expect(harness.options).toEqual({});
  });

  it("leads a task opened over Home with the Menu, as a root beside it, and a task deeper with Back", () => {
    harness.routes = [
      { key: "home", name: "Home" },
      { key: "thread-a", name: "Thread" },
    ];
    harness.routeKey = "thread-a";
    mount(false);
    expect(leadingItems().map((item) => item.label)).toEqual(["Menu"]);
    // A worker's task over the task that handed it out is drilled into.
    harness.routes = [...harness.routes, { key: "thread-w", name: "Thread" }];
    harness.routeKey = "thread-w";
    harness.options = {};
    mount(false);
    expect(harness.options).toEqual({});
  });

  it("leaves a presented flow's own controls in charge", () => {
    harness.routes = [
      { key: "home", name: "Home" },
      { key: "authorize", name: "AgentAuthorization" },
    ];
    harness.routeKey = "authorize";
    mount(false);
    expect(harness.options).toEqual({});
  });

  it("leaves Your Opensteers' own Settings gear in charge when no Home is open", () => {
    harness.routes = [{ key: "deployments", name: "Deployments" }];
    harness.routeKey = "deployments";
    mount(false);
    expect(harness.options).toEqual({});
  });
});
