// @vitest-environment happy-dom
import { act, useImperativeHandle, useLayoutEffect, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doneTime, doneTaskList, taskList, type HostClient } from "@opensteer/client/host";
import { MockHostClient, mockElsewherePluginId, mockPhoneLayout } from "@opensteer/client/mock";
import { phoneScreensAppId, type PluginCallResult } from "@opensteer/protocol";
import { useWorkspaceRow } from "../voice/workspace-items.js";
import { WorkspaceSidebarContext, type WorkspaceSidebar } from "../voice/workspace-sidebar.js";

/*
 * The sidebar drawn from a phone interface's tree. What can go wrong:
 * - an element draws nothing, or something its tree did not say, or presses do nothing;
 * - Tasks hides more or less than its tree excludes; a task the drawer holds is drawn as a plain
 *   row, or one it does not hold is dropped;
 * - an action opens the wrong thing, calls another plugin, calls twice while one call runs, or
 *   says nothing when its tool refused, failed or may have run;
 * - a form calls its tool without the person's answers, or calls it when they cancelled;
 * - a tree that can't be read leaves the person without their tasks, or says nothing of why;
 * - the standard interface calls a plugin at all;
 * - the tree is not read again when its plugin says so, on a pull, or once it is stale.
 */

const harness = vi.hoisted(() => ({
  host: null as unknown,
  openURL: vi.fn(async () => undefined),
  os: "ios" as "ios" | "android",
  /** The native menus opened by a hold, by their first item. */
  shown: [] as string[],
  /** The latest native menu's press handler, as a menu still open would call it. */
  menuPress: null as ((event: { nativeEvent: { event: string } }) => void) | null,
  /** How many times a row's status dot has drawn. */
  dots: 0,
}));

/** A style as React Native would flatten it, as JSON. */
function flat(style: unknown): string {
  const merge = (value: unknown): Record<string, unknown> =>
    Array.isArray(value)
      ? Object.assign({}, ...value.map(merge))
      : typeof value === "object" && value !== null
        ? (value as Record<string, unknown>)
        : {};
  return JSON.stringify(merge(style));
}

type Press = { pressed: boolean };
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("react-native", () => ({
  AccessibilityInfo: {
    announceForAccessibility: () => undefined,
    sendAccessibilityEvent: () => {},
  },
  ActivityIndicator: () => <i data-spinner />,
  I18nManager: { isRTL: false },
  Linking: { openURL: harness.openURL },
  Platform: {
    get OS() {
      return harness.os;
    },
    select: () => ({}),
  },
  Pressable: (props: {
    ref?: Ref<HTMLButtonElement>;
    accessible?: boolean;
    accessibilityActions?: readonly { name: string; label: string }[];
    accessibilityLabel?: string;
    accessibilityRole?: string;
    accessibilityState?: { busy?: boolean };
    children?: ReactNode | ((state: Press) => ReactNode);
    disabled?: boolean;
    onAccessibilityAction?: (event: { nativeEvent: { actionName: string } }) => void;
    onLongPress?: () => void;
    onPress?: () => void;
    style?: unknown;
  }) =>
    // The drawer's ground: a control inside it takes its own press, and anything else is the
    // ground's.
    props.accessible === false ? (
      <div
        onClick={(event) => {
          if (props.disabled !== true && (event.target as Element).closest("button") === null)
            props.onPress?.();
        }}
      >
        {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
      </div>
    ) : (
      <>
        <button
          ref={props.ref}
          aria-busy={props.accessibilityState?.busy}
          aria-label={props.accessibilityLabel}
          data-role={props.accessibilityRole}
          data-style={flat(
            typeof props.style === "function" ? props.style({ pressed: false }) : props.style,
          )}
          disabled={props.disabled}
          onClick={props.onPress}
          onContextMenu={props.onLongPress}
        >
          {typeof props.children === "function"
            ? props.children({ pressed: false })
            : props.children}
        </button>
        {props.accessibilityActions?.map((action) => (
          <button
            key={action.name}
            aria-label={`Action ${action.label}`}
            onClick={() =>
              props.onAccessibilityAction?.({ nativeEvent: { actionName: action.name } })
            }
          />
        ))}
      </>
    ),
  RefreshControl: (props: { onRefresh: () => void }) => (
    <button aria-label="Pull to refresh" onClick={props.onRefresh} />
  ),
  ScrollView: (props: {
    children?: ReactNode;
    refreshControl?: ReactNode;
    ref?: Ref<HTMLDivElement>;
  }) => (
    <div data-scroll ref={props.ref}>
      {props.refreshControl}
      {props.children}
    </div>
  ),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: (props: {
    accessibilityState?: { busy?: boolean };
    children?: ReactNode;
    onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void;
    style?: unknown;
  }) => {
    useLayoutEffect(() => props.onLayout?.({ nativeEvent: { layout: { width: 300 } } }), []);
    return (
      <div
        aria-busy={props.accessibilityState?.busy}
        data-measured={props.onLayout === undefined ? undefined : true}
        data-style={flat(props.style)}
      >
        {props.children}
      </div>
    );
  },
  useWindowDimensions: () => ({ fontScale: 1, height: 852, width: 393 }),
}));
vi.mock(
  "../../modules/context-menu/index.js",
  () => import("../../test-support/context-menu-mock.js"),
);
// Metro picks a platform's own file; here the test's platform does.
vi.mock("../ui/platform-menu.android.js", () => import("@expo/ui/community/menu"));
vi.mock("../ui/hold-menu.js", async (load) => {
  const ios = await load<typeof import("../ui/hold-menu.js")>();
  const android = await import("../ui/hold-menu.android.js");
  const { Platform } = await import("react-native");
  return {
    ...ios,
    HoldMenu: (props: Parameters<typeof ios.HoldMenu>[0]) =>
      Platform.OS === "android" ? <android.HoldMenu {...props} /> : <ios.HoldMenu {...props} />,
  };
});
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: {
    actions: readonly { id: string; title: string; attributes?: { destructive?: boolean } }[];
    children?: ReactNode;
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    ref?: Ref<{ show: () => void }>;
  }) => {
    useImperativeHandle(props.ref, () => ({
      show: () => harness.shown.push(props.actions[0]?.title ?? ""),
    }));
    harness.menuPress = props.onPressAction;
    return (
      <div data-menu>
        {props.children}
        {props.actions.map((action) => (
          <button
            key={action.id}
            aria-label={`Menu ${action.title}`}
            data-destructive={action.attributes?.destructive === true}
            data-id={action.id}
            onClick={() => props.onPressAction({ nativeEvent: { event: action.id } })}
          />
        ))}
      </div>
    );
  },
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
  Extrapolation: { CLAMP: "clamp" },
  interpolate: () => 1,
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: unknown) => ({ value }),
}));
vi.mock("../ui/glass.js", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../ui/edge-fade.js", () => ({ EdgeFade: () => null }));
vi.mock("../ui/pop-up.js", () => ({
  usePopUps: () => ({ done: () => undefined }),
  useReportFailure: () => () => () => undefined,
}));
vi.mock("../ui/native-layout.js", () => ({
  deriveComposerBottomInset: () => 0,
  useDuoBottomBarInset: () => null,
}));
vi.mock("../ui/motion.js", () => ({ move: undefined }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode; role?: string; style?: unknown }) => (
    <span data-role={props.role} data-style={flat(props.style)}>
      {props.children}
    </span>
  ),
  Field: (props: {
    label: string;
    input: {
      multiline?: boolean;
      placeholder?: string;
      value: string;
      onChangeText: (text: string) => void;
    };
  }) => (
    <input
      aria-label={props.label}
      data-multiline={props.input.multiline === true}
      onChange={(event) => props.input.onChangeText(event.currentTarget.value)}
      placeholder={props.input.placeholder}
      value={props.input.value}
    />
  ),
  PrimaryButton: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
  SecondaryButton: (props: { label: string; onPress: () => void }) => (
    <button onClick={props.onPress}>{props.label}</button>
  ),
  StatusDot: (props: { tone: string }) => {
    harness.dots += 1;
    return <i data-dot={props.tone} />;
  },
}));
vi.mock("../ui/sheet.js", () => ({
  Sheet: (props: {
    children?: ReactNode;
    footer?: ReactNode;
    onClose: () => void;
    open: boolean;
    title: string;
  }) =>
    props.open ? (
      <div aria-label={props.title} role="dialog">
        <button aria-label="Close sheet" onClick={props.onClose} />
        {props.children}
        {props.footer}
      </div>
    ) : null,
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string; size?: number; tint?: string }) => (
    <i data-size={props.size} data-symbol={props.name} data-tint={props.tint} />
  ),
}));
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => null }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
  usePaneClearance: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
  useTopBand: () => ({ inBand: false, left: 0, right: 0, rowTop: 0, under: 0 }),
}));
vi.mock("../threads/use-task-origins.js", () => ({ useTaskOrigins: () => new Map() }));
vi.mock("../account/person-avatar.js", () => ({ PersonAvatar: () => null }));
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => null }));
vi.mock("../layout.js", () => ({
  sidebarBottom: () => 0,
  sidebarTop: () => 0,
  verticalBarHead: 172,
}));
vi.mock("../threads/task-row.js", () => ({
  ContactLine: () => null,
  setTaskDone: () => undefined,
  plainTaskTextInset: 24,
  // The drawer's own live row: its title, its press, and the items its menu holds.
  TaskRowView: (props: {
    menu?: readonly { title: string; onPress: () => void }[];
    onOpen: (threadId: string) => void;
    row: { threadId: string; title: string };
    rowWidth?: number | undefined;
    shelf: string;
    time: string | null;
  }) => (
    <div
      ref={useWorkspaceRow(props.row.threadId)}
      data-row-width={props.rowWidth === undefined ? "" : String(props.rowWidth)}
      data-shelf={props.shelf}
      data-task={props.row.threadId}
      data-time={props.time ?? ""}
    >
      <button
        aria-label={`Task ${props.row.title}`}
        onClick={() => props.onOpen(props.row.threadId)}
      />
      {props.menu?.map((item) => (
        <button key={item.title} aria-label={`Task menu ${item.title}`} onClick={item.onPress} />
      ))}
    </div>
  ),
}));
vi.mock("../ui/mobile-client-context.js", () => {
  const empty = new Set();
  const quiet = { getSnapshot: () => null, subscribe: () => () => undefined };
  const rows = [{ deploymentId: "dep_1", signIn: null, status: "connected" }];
  const client = {
    drafts: {
      readDraftSummary: () => ({ threadIds: new Set() }),
      subscribeSummary: () => () => undefined,
      getSummaryVersion: () => 0,
    },
    getSnapshot: () => ({ rows }),
    collapsedTaskGroups: { ...quiet, getSnapshot: () => empty },
    quietSeen: quiet,
    subscribe: () => () => undefined,
  };
  return {
    useHostUserId: () => "usr_1",
    useMobileClient: () => client,
    useMobileSelector: (select: (snapshot: unknown) => unknown) =>
      select({
        account: { account: null },
        rows,
        selection: { deploymentId: "dep_1", hostClient: harness.host },
      }),
  };
});
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  useTabStrip: () => ({ ordered: [] }),
  useTabsSyncing: () => false,
}));

const { SidebarPanel } = await import("./sidebar-panel.js");
const { sidebarLines, surfaceStaleMs, surfaceTimeoutMs } =
  await import("../layout/phone-interface.js");
type Actions = Parameters<typeof SidebarPanel>[0]["actions"];

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  harness.openURL.mockClear();
  harness.os = "ios";
  harness.shown = [];
  harness.menuPress = null;
});

/** A Home holding the sample interface (or the standard one), signed in and ready. */
async function home(layout = true): Promise<MockHostClient> {
  const host = new MockHostClient({
    latencyMs: 0,
    ...(layout ? { phoneLayout: "elsewhere" } : {}),
  });
  host.connection.start();
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"), {
    timeout: 2000,
  });
  return host;
}

type Answer = PluginCallResult | Promise<PluginCallResult> | "gone";
interface Call {
  readonly pluginId: string;
  readonly tool: string;
  readonly input: unknown;
  readonly readOnly?: true | undefined;
  readonly idempotencyKey: string;
}

/**
 * The Home's `plugins.call` from here on: each call recorded, and a tool named in `answers`
 * answered with what it gives (a sidebar's tree runs through the phone's own reader).
 */
function serve(
  host: MockHostClient,
  answers: Record<string, (input: unknown, pluginId: string) => Answer> = {},
) {
  const call = host.rpc["plugins.call"];
  const calls: Call[] = [];
  Object.defineProperty(host.rpc, "plugins.call", {
    value: async (...args: Parameters<typeof call>) => {
      const [input] = args;
      calls.push(input);
      const answer = answers[input.tool];
      if (!answer) return call(...args);
      const result = await answer(input.input, input.pluginId);
      if (result === "gone")
        return {
          ok: false as const,
          error: { code: "not_found" as const, message: "Unavailable.", retryable: false },
        };
      return { ok: true as const, data: { version: 1, result } };
    },
    configurable: true,
  });
  return {
    calls,
    reads: () => calls.filter((entry) => entry.tool === "sidebar").length,
  };
}

type Json = Extract<PluginCallResult, { status: "completed" }>["value"];
const tree = (value: Json): PluginCallResult => ({ status: "completed", value: { tree: value } });

async function panel(host: HostClient, visible = true) {
  harness.host = host;
  const actions: Actions = {
    close: vi.fn(),
    onDeployment: vi.fn(),
    onHome: vi.fn(),
    onNewTaskInGroup: vi.fn(),
    onOpenDone: vi.fn(),
    onOpenScheduled: vi.fn(),
    onAgents: vi.fn(),
    onOpenQuietlyMoved: vi.fn(),
    onArrangeTasks: vi.fn(),
    onOpenTask: vi.fn(),
    onOpenLayoutPage: vi.fn(),
    onSearch: vi.fn(),
    onSetUpManager: vi.fn(),
    onSettings: vi.fn(),
    onTabs: vi.fn(),
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const scroll = { offset: 0 };
  const shelves = { list: null };
  const sidebar = { current: null as WorkspaceSidebar | null };
  const register = (next: WorkspaceSidebar) => {
    sidebar.current = next;
    return () => {
      sidebar.current = null;
    };
  };
  // A new width draws the panel again, past its memo, as the shell would.
  const draw = (shown: boolean, width = 340) =>
    act(async () =>
      root.render(
        <WorkspaceSidebarContext value={register}>
          <SidebarPanel
            actions={actions}
            deploymentId="dep_1"
            destination={null}
            docked={false}
            scroll={scroll}
            selectedThreadId={null}
            shelves={shelves}
            viewed={{ current: null }}
            viewedThreadId={null}
            visible={shown}
            width={width}
          />
        </WorkspaceSidebarContext>,
      ),
    );
  await draw(visible);
  return { actions, container, draw, root, sidebar };
}

function control(container: HTMLElement, label: string | RegExp): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].filter((button) => {
    const name = button.getAttribute("aria-label") ?? button.textContent ?? "";
    return typeof label === "string" ? name === label : label.test(name);
  });
  if (found.length !== 1) throw new Error(`${found.length} controls named ${String(label)}`);
  return found[0]!;
}
const has = (container: HTMLElement, label: string | RegExp) => {
  try {
    control(container, label);
    return true;
  } catch {
    return false;
  }
};

/** The open tasks the drawer shows, in order. */
const taskIds = (container: HTMLElement) =>
  [...container.querySelectorAll("[data-task]")].map((row) => row.getAttribute("data-task"));

/** Everything the standard sidebar draws for this Home, in its order. */
async function standardDrawn(container: HTMLElement, host: MockHostClient) {
  const list = taskList(host.getSnapshot());
  await vi.waitFor(() =>
    expect(taskIds(container)).toEqual(list.open.map(({ threadId }) => threadId)),
  );
  expect(has(container, /^Tabs\b/u)).toBe(true);
  expect(container.textContent).toContain("Tasks");
}

const [firstOpen, secondOpen] = (() => {
  const list = taskList(new MockHostClient({ latencyMs: 0 }).getSnapshot());
  return [list.open[0]!, list.open[1]!];
})();

describe("the sidebar drawn from a phone interface's tree", () => {
  it("reads only the tasks visible between the drawer controls, in visual order after scrolling", async () => {
    const host = await home(false);
    const { container, draw, sidebar, actions } = await panel(host);
    await standardDrawn(container, host);
    const scroll = container.querySelector("[data-scroll]")!;
    const [first, second, third] = container.querySelectorAll("[data-task]");
    let offset = 0;
    const measure = vi
      .spyOn(scroll, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 20, 320, 180));
    for (const [index, element] of [first!, second!, third!].entries())
      vi.spyOn(element, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, 26 + index * 52 - offset, 320, 52),
      );
    expect(measure).not.toHaveBeenCalled();
    const ids = taskIds(container);
    expect(sidebar.current!.visibleTasks()).toEqual(ids.slice(0, 2));
    offset = 52;
    expect(sidebar.current!.visibleTasks()).toEqual(ids.slice(1, 3));
    sidebar.current!.openTask(sidebar.current!.visibleTasks()[1]!);
    expect(actions.onOpenTask).toHaveBeenCalledWith("dep_1", ids[2], undefined);
    await draw(false);
    expect(sidebar.current).toBeNull();
  });

  it("keeps a custom tree's actual rows, including links, and retires them on refresh", async () => {
    const host = await home();
    const unknown = "thr_00000000-0000-4000-8000-00000000abcd";
    let replaced = false;
    serve(host, {
      sidebar: () =>
        tree(
          replaced
            ? [{ type: "Text", children: "Replaced" }]
            : [
                { type: "Task", thread: secondOpen.threadId },
                { type: "Row", title: "Pinned", onPress: { task: firstOpen.threadId } },
                {
                  type: "Pressable",
                  accessibilityLabel: "Shortcut",
                  onPress: { task: unknown },
                  children: [{ type: "Text", children: "Shortcut" }],
                },
                { type: "Row", title: "Run", onPress: { tool: "change" } },
              ],
        ),
    });
    const { container, sidebar } = await panel(host);
    await vi.waitFor(() => control(container, "Pinned"));
    vi.spyOn(container.querySelector("[data-scroll]")!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 320, 450),
    );
    const rows = [
      control(container, "Pinned"),
      control(container, "Shortcut"),
      container.querySelector("[data-task]")!,
      control(container, "Run"),
    ];
    for (const [index, row] of rows.entries())
      vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, index * 60, 320, 52));
    expect(sidebar.current!.visibleTasks()).toEqual([
      firstOpen.threadId,
      unknown,
      secondOpen.threadId,
    ]);
    replaced = true;
    await act(async () => control(container, "Pull to refresh").click());
    await vi.waitFor(() => expect(container.textContent).toContain("Replaced"));
    expect(sidebar.current!.visibleTasks()).toEqual([]);
  });

  it("draws the sample interface: its section above the phone's own places, Tasks and Done", async () => {
    const host = await home();
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, /^Launch checklist,/u));
    expect(control(container, /^Launch checklist,/u).getAttribute("aria-label")).toBe(
      "Launch checklist, asking, Slack · #launch, 3, 4m",
    );
    const text = container.textContent ?? "";
    expect(text.indexOf("Tabs")).toBeLessThan(text.indexOf("Threads from elsewhere"));
    expect(text.indexOf("Threads from elsewhere")).toBeLessThan(text.indexOf("Tasks"));
    // Nothing asks from a strip of its own: an asking task leads Tasks instead.
    expect(text).not.toContain("Asking");
    expect(text).toContain("3 from Slack, Email and Notes");
    await standardDrawn(container, host);
    expect(has(container, "Start a thread")).toBe(true);
    // A row with no status wears its icon in the mark column instead.
    expect(container.querySelector('[data-symbol="arrow.clockwise"]')).not.toBeNull();
  });

  it("draws each element from the tool's value, with its own look and words", async () => {
    const host = await home();
    serve(host, {
      sidebar: () =>
        tree([
          {
            type: "View",
            style: { flexDirection: "row", gap: 6, backgroundColor: "surfaceRaised" },
            children: [
              { type: "Icon", name: "bolt", color: "amber", size: 12 },
              {
                type: "Text",
                role: "title",
                style: { color: "#ff0000", fontSize: 20 },
                children: ["Plain ", 2, " words"],
              },
              "Loose text",
            ],
          },
          {
            type: "Pressable",
            accessibilityLabel: "Open the link",
            onPress: { url: "https://example.com/a" },
            children: { type: "Text", children: "Link" },
          },
          {
            type: "Section",
            title: "Pinned",
            children: [
              { type: "Row", title: "Quiet row" },
              { type: "Row", title: "Done row", status: "done", badge: "9" },
              { type: "Row", title: "Asking row", status: "asking" },
            ],
          },
          { type: "Tabs" },
        ]),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => expect(container.textContent).toContain("Plain 2 words"));
    expect(container.textContent).toContain("Loose text");
    const icon = container.querySelector('[data-symbol="bolt"]')!;
    expect(icon.getAttribute("data-tint")).toBe("#dfb36b");
    expect(icon.getAttribute("data-size")).toBe("12");
    // Styles pass through with their colors painted from the phone's own palette.
    expect(JSON.parse(icon.parentElement!.dataset["style"]!)).toEqual({
      flexDirection: "row",
      gap: 6,
      backgroundColor: "#1d1d1d",
    });
    const words = [...container.querySelectorAll("span")].find(
      (span) => span.textContent === "Plain 2 words",
    )!;
    expect(words.dataset["role"]).toBe("title");
    expect(JSON.parse(words.dataset["style"]!)).toEqual({ color: "#ff0000", fontSize: 20 });
    const loose = [...container.querySelectorAll("span")].find(
      (span) => span.textContent === "Loose text",
    )!;
    expect(loose.dataset["role"]).toBe("secondary");
    expect(control(container, "Done row, done, 9").querySelector("[data-dot]")).toHaveProperty(
      "dataset.dot",
      "muted",
    );
    expect(
      control(container, "Asking row, asking").querySelector<HTMLElement>("[data-dot]")!.dataset[
        "dot"
      ],
    ).toBe("amber");
    expect(container.textContent).toContain("Pinned");
    // A row that opens nothing is no button.
    expect(control(container, "Quiet row").dataset["role"]).toBe("text");
    expect(control(container, "Quiet row").disabled).toBe(true);
    expect(control(container, "Done row, done, 9").textContent).toContain("9");
    expect(control(container, "Open the link").dataset["role"]).toBe("button");
    expect(has(container, /^Tabs\b/u)).toBe(true);
    // Only what the tree names: the places, with Tabs among them, but no Tasks and no Done.
    expect(taskIds(container)).toEqual([]);
    expect(container.textContent).not.toContain("Tasks");
  });

  it("leaves out exactly the tasks its Tasks excludes", async () => {
    const host = await home();
    serve(host, {
      sidebar: () => tree([{ type: "Tasks", exclude: [firstOpen.threadId, secondOpen.threadId] }]),
    });
    const { container } = await panel(host);
    const list = taskList(host.getSnapshot());
    const open = list.open.map(({ threadId }) => threadId);
    await vi.waitFor(() =>
      expect(taskIds(container)).toEqual(
        open.filter((id) => id !== firstOpen.threadId && id !== secondOpen.threadId),
      ),
    );
    // Even without a Tabs block, New task stays at the head ahead of the tree's first task.
    const newTask = control(container, /^New task$/u);
    const firstRow = container.querySelector("[data-task]")!;
    expect(
      newTask.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("draws a task the drawer holds as its live row, and one it does not as a plain row that opens it", async () => {
    const host = await home();
    const unknown = "thr_00000000-0000-4000-8000-00000000abcd";
    serve(host, {
      sidebar: () =>
        tree([
          {
            type: "Task",
            thread: firstOpen.threadId,
            title: "Renamed by the tree",
            menu: [{ title: "Pin", onPress: { url: "https://example.com/pin" } }],
          },
          { type: "Task", thread: unknown, title: "Elsewhere task" },
        ]),
    });
    const { actions, container } = await panel(host);
    await vi.waitFor(() => control(container, "Task Renamed by the tree"));
    expect(taskIds(container)).toEqual([firstOpen.threadId]);
    act(() => control(container, "Task menu Pin").click());
    expect(harness.openURL).toHaveBeenCalledWith("https://example.com/pin");
    act(() => control(container, "Task Renamed by the tree").click());
    expect(actions.onOpenTask).toHaveBeenLastCalledWith("dep_1", firstOpen.threadId, undefined);
    act(() => control(container, "Elsewhere task").click());
    expect(actions.onOpenTask).toHaveBeenLastCalledWith("dep_1", unknown, undefined);
  });
});

describe("a tree's actions", () => {
  it("opens a task, a screen, the plugin's own page and a link", async () => {
    const host = await home();
    const thread = "thr_00000000-0000-4000-8000-00000000abcd";
    serve(host, {
      sidebar: () =>
        tree([
          { type: "Row", title: "To task", onPress: { task: thread } },
          { type: "Row", title: "To screen", onPress: { screen: "/inbox?x=1" } },
          { type: "Row", title: "To page", onPress: { page: { path: "/threads/offsite" } } },
          { type: "Row", title: "To link", onPress: { url: "https://example.com/x" } },
        ]),
    });
    const { actions, container } = await panel(host);
    await vi.waitFor(() => control(container, "To link"));
    act(() => control(container, "To task").click());
    expect(actions.onOpenTask).toHaveBeenCalledWith("dep_1", thread, undefined);
    act(() => control(container, "To screen").click());
    const build = host.phoneInterface.view().active!;
    expect(actions.onOpenLayoutPage).toHaveBeenLastCalledWith(
      "dep_1",
      phoneScreensAppId(build.buildId),
      "/inbox?x=1",
      "To screen",
    );
    act(() => control(container, "To page").click());
    expect(actions.onOpenLayoutPage).toHaveBeenLastCalledWith(
      "dep_1",
      mockElsewherePluginId,
      "/threads/offsite",
      "To page",
    );
    act(() => control(container, "To link").click());
    expect(harness.openURL).toHaveBeenCalledWith("https://example.com/x");
  });

  it("makes a control that opens a screen no button while the interface has no screens", async () => {
    const host = await home();
    act(() => void host.phoneInterface.publish(mockPhoneLayout, { screens: false }));
    serve(host, {
      sidebar: () => tree([{ type: "Row", title: "To screen", onPress: { screen: "/inbox" } }]),
    });
    const { actions, container } = await panel(host);
    await vi.waitFor(() => control(container, "To screen"));
    expect(control(container, "To screen").dataset["role"]).toBe("text");
    act(() => control(container, "To screen").click());
    expect(actions.onOpenLayoutPage).not.toHaveBeenCalled();
  });

  it("calls the tree's own plugin's tool as the person, busy while it runs, then reads the tree again", async () => {
    const host = await home();
    let finish: (result: PluginCallResult) => void = () => undefined;
    const served = serve(host, {
      sidebar: () =>
        tree([
          {
            type: "Pressable",
            accessibilityLabel: "Pause",
            onPress: { tool: "pause", input: { all: true } },
            children: "Pause",
          },
        ]),
      pause: () => new Promise<PluginCallResult>((resolve) => (finish = resolve)),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Pause"));
    const reads = served.reads();
    act(() => control(container, "Pause").click());
    await vi.waitFor(() =>
      expect(control(container, "Pause").getAttribute("aria-busy")).toBe("true"),
    );
    const pauses = () => served.calls.filter((entry) => entry.tool === "pause");
    await vi.waitFor(() => expect(pauses()).toHaveLength(1));
    // Busy, it ignores presses: one call.
    act(() => control(container, "Pause").click());
    await act(async () => undefined);
    expect(pauses()).toHaveLength(1);
    expect(pauses()[0]).toMatchObject({
      pluginId: mockElsewherePluginId,
      tool: "pause",
      input: { all: true },
    });
    expect(pauses()[0]!.readOnly).toBeUndefined();
    await act(async () => finish({ status: "completed", value: {} }));
    await vi.waitFor(() => expect(served.reads()).toBe(reads + 1));
    expect(control(container, "Pause").getAttribute("aria-busy")).toBe("false");
    // Each press is its own call.
    act(() => control(container, "Pause").click());
    await vi.waitFor(() => expect(pauses()).toHaveLength(2));
    await act(async () => finish({ status: "completed", value: {} }));
    expect(new Set(pauses().map((entry) => entry.idempotencyKey)).size).toBe(2);
  });

  it("says why when the tool refused or failed, and that it may have happened when unknown", async () => {
    const host = await home();
    const served = serve(host, {
      sidebar: () =>
        tree(
          ["refuse", "fail", "unsure", "wait"].map((tool) => ({
            type: "Row",
            title: tool,
            onPress: { tool },
          })),
        ),
      refuse: () => ({ status: "refused", code: "nope", reason: "Not allowed today." }),
      fail: () => ({ status: "failed", reason: "The service is down." }),
      unsure: () => ({ status: "unknown", reason: "The service stopped answering." }),
      wait: () => ({ status: "pending", reason: "Waiting for you." }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "wait"));
    const lines = () =>
      [...container.querySelectorAll('[data-role="action-line"]')].map((line) => line.textContent);

    let reads = served.reads();
    await act(async () => control(container, "refuse").click());
    await vi.waitFor(() => expect(lines()).toEqual(["Not allowed today."]));
    await act(async () => control(container, "fail").click());
    await vi.waitFor(() => expect(lines()).toContain("The service is down."));
    expect(served.reads()).toBe(reads);

    await act(async () => control(container, "unsure").click());
    await vi.waitFor(() =>
      expect(lines()).toContain("It may have happened. The service stopped answering."),
    );
    await vi.waitFor(() => expect(served.reads()).toBe(reads + 1));

    reads = served.reads();
    const before = lines().length;
    await act(async () => control(container, "wait").click());
    await act(async () => undefined);
    expect(lines()).toHaveLength(before);
    expect(served.reads()).toBe(reads);
    // A line is dismissed by pressing it.
    await act(async () => control(container, "Not allowed today.").click());
    expect(lines()).not.toContain("Not allowed today.");
  });

  it("asks a form's fields first, merging the answers into the input; Cancel calls nothing", async () => {
    const host = await home();
    const served = serve(host, {
      sidebar: () =>
        tree({
          type: "Section",
          title: "Notes",
          action: {
            icon: "plus",
            label: "New note",
            onPress: {
              tool: "addNote",
              input: { folder: "inbox", title: "kept unless answered" },
              form: {
                title: "New note",
                submit: "Add",
                fields: [
                  { name: "title", label: "Title", value: "Untitled", placeholder: "Name it" },
                  { name: "body", label: "Body", multiline: true },
                ],
              },
            },
          },
        }),
      addNote: () => ({ status: "completed", value: {} }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "New note"));
    act(() => control(container, "New note").click());
    const sheet = () => container.querySelector<HTMLElement>('[role="dialog"]');
    expect(sheet()?.getAttribute("aria-label")).toBe("New note");
    const field = (label: string) =>
      sheet()!.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    expect(field("Title").value).toBe("Untitled");
    expect(field("Title").placeholder).toBe("Name it");
    expect(field("Body").dataset["multiline"]).toBe("true");
    act(() => control(container, "Cancel").click());
    expect(sheet()).toBeNull();
    expect(served.calls.some((entry) => entry.tool === "addNote")).toBe(false);

    act(() => control(container, "New note").click());
    act(() => control(container, "Close sheet").click());
    expect(sheet()).toBeNull();

    act(() => control(container, "New note").click());
    const type = (label: string, value: string) =>
      act(() => {
        const input = field(label);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          input,
          value,
        );
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    type("Body", "Remember the milk");
    await act(async () => control(container, "Add").click());
    expect(sheet()).toBeNull();
    await vi.waitFor(() =>
      expect(served.calls.find((entry) => entry.tool === "addNote")?.input).toEqual({
        folder: "inbox",
        title: "Untitled",
        body: "Remember the milk",
      }),
    );
  });

  it("runs each menu item's action, from the menu and from a screen reader's actions", async () => {
    const host = await home();
    const served = serve(host, {
      sidebar: () =>
        tree({
          type: "Row",
          title: "Held",
          menu: [
            {
              title: "Share",
              icon: "square.and.arrow.up",
              onPress: { url: "https://example.com/s" },
            },
            { title: "Remove", destructive: true, onPress: { tool: "remove", input: { id: 1 } } },
          ],
        }),
      remove: () => ({ status: "completed", value: {} }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Menu Share"));
    expect(control(container, "Menu Remove").dataset["destructive"]).toBe("true");
    act(() => control(container, "Menu Share").click());
    expect(harness.openURL).toHaveBeenCalledWith("https://example.com/s");
    await act(async () => control(container, "Action Remove").click());
    await vi.waitFor(() =>
      expect(served.calls.find((entry) => entry.tool === "remove")?.input).toEqual({ id: 1 }),
    );
  });
});

describe("when the tree can't be drawn", () => {
  const answers: readonly (readonly [keyof typeof sidebarLines, () => Answer])[] = [
    ["off", () => ({ status: "refused", code: "plugin_off", reason: "Off." })],
    ["toolOff", () => ({ status: "refused", code: "tool_off", reason: "Not allowed." })],
    ["notRead", () => ({ status: "refused", code: "not_read_only", reason: "Write." })],
    ["failed", () => ({ status: "failed", reason: "Broke." })],
    ["failed", () => ({ status: "unknown", reason: "Lost." })],
    ["invalid", () => ({ status: "completed", value: { rows: [] } })],
    ["gone", () => "gone"],
  ];
  it.each(answers)("draws the standard sidebar and says why (%s)", async (line, answer) => {
    const host = await home();
    serve(host, { sidebar: answer });
    const { container } = await panel(host);
    await vi.waitFor(() => expect(container.textContent).toContain(sidebarLines[line]));
    await standardDrawn(container, host);
    expect(container.textContent).not.toContain("Threads from elsewhere");
  });

  it("says it failed when the tool never answers, and draws the tree on the plugin's next notice", async () => {
    const host = await home();
    let hang = true;
    serve(host, {
      sidebar: () =>
        hang ? new Promise<never>(() => undefined) : tree({ type: "Text", children: "Back" }),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { container } = await panel(host);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(surfaceTimeoutMs - 1);
      });
      expect(container.textContent).not.toContain(sidebarLines.failed);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(container.textContent).toContain(sidebarLines.failed);
      hang = false;
      act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(container.textContent).toContain("Back"));
    expect(container.textContent).not.toContain(sidebarLines.failed);
  });

  it("keeps the last tree while the Home can't be reached", async () => {
    const host = await home();
    let away = false;
    const served = serve(host, {
      sidebar: () => {
        if (away) throw new Error("unreachable");
        return tree({ type: "Text", children: "Kept tree" });
      },
    });
    const { container } = await panel(host);
    await vi.waitFor(() => expect(container.textContent).toContain("Kept tree"));
    away = true;
    act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    await vi.waitFor(() => expect(served.reads()).toBe(2));
    await act(async () => undefined);
    expect(container.textContent).toContain("Kept tree");
    expect(taskIds(container)).toEqual([]);
  });

  it("draws the standard sidebar before the first tree arrives", async () => {
    const host = await home();
    let answer: (result: PluginCallResult) => void = () => undefined;
    serve(host, { sidebar: () => new Promise((resolve) => (answer = resolve)) });
    const { container } = await panel(host);
    await standardDrawn(container, host);
    expect(container.textContent).not.toContain(sidebarLines.failed);
    await act(async () => answer(tree({ type: "Text", children: "Now the tree" })));
    await vi.waitFor(() => expect(container.textContent).toContain("Now the tree"));
    expect(taskIds(container)).toEqual([]);
  });

  it("calls no plugin at all for the standard interface, and offers no pull", async () => {
    const host = await home(false);
    const served = serve(host);
    const { container } = await panel(host);
    await standardDrawn(container, host);
    await act(async () => undefined);
    expect(served.calls).toEqual([]);
    expect(has(container, "Pull to refresh")).toBe(false);
  });
});

describe("reading the tree", () => {
  it("reads again on the plugin's notice, on a record change and on a pull, keeping the tree", async () => {
    const host = await home();
    const served = serve(host);
    const { container } = await panel(host, false);
    await vi.waitFor(() => control(container, /^Launch checklist,/u));
    expect(served.reads()).toBe(1);
    act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    await vi.waitFor(() => expect(served.reads()).toBe(2));
    expect(has(container, /^Launch checklist,/u)).toBe(true);
    await act(async () => {
      await host.dispatch({
        type: "access.set",
        change: {
          kind: "plugin",
          pluginId: mockElsewherePluginId,
          source: { kind: "plugin" },
          rule: "refuse",
        },
        idempotencyKey: crypto.randomUUID(),
      });
    });
    await vi.waitFor(() => expect(container.textContent).toContain(sidebarLines.off));
    await standardDrawn(container, host);
    await act(async () => {
      await host.dispatch({
        type: "access.set",
        change: {
          kind: "plugin",
          pluginId: mockElsewherePluginId,
          source: { kind: "plugin" },
          rule: "allow",
        },
        idempotencyKey: crypto.randomUUID(),
      });
    });
    await vi.waitFor(() => control(container, /^Launch checklist,/u));
    const reads = served.reads();
    await act(async () => control(container, "Pull to refresh").click());
    await vi.waitFor(() => expect(served.reads()).toBe(reads + 1));
  });

  it("reads on show only when the tree is older than half a minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const host = await home();
      const served = serve(host);
      const { container, draw } = await panel(host);
      await vi.waitFor(() => control(container, /^Launch checklist,/u));
      expect(served.reads()).toBe(1);
      await draw(false);
      vi.setSystemTime(Date.now() + surfaceStaleMs - 1_000);
      await draw(true);
      await act(async () => undefined);
      expect(served.reads()).toBe(1);
      await draw(false);
      vi.setSystemTime(Date.now() + 2_000);
      await draw(true);
      expect(has(container, /^Launch checklist,/u)).toBe(true);
      await vi.waitFor(() => expect(served.reads()).toBe(2));
      vi.setSystemTime(Date.now() + 10 * surfaceStaleMs);
      await act(async () => undefined);
      expect(served.reads()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the sample interface against the mock Home", () => {
  it("archives a thread from its row's menu, and starts one through the section's form", async () => {
    const host = await home();
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, /^Pricing page copy,/u));
    // Each row holds its own Archive: archive Pricing page copy's.
    const pricing = control(container, /^Pricing page copy,/u).parentElement!;
    const archive = [...pricing.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Menu Archive",
    )!;
    await act(async () => archive.click());
    await vi.waitFor(() => expect(has(container, /^Pricing page copy,/u)).toBe(false));
    expect(has(container, /^Launch checklist,/u)).toBe(true);

    act(() => control(container, "Start a thread").click());
    const title = container.querySelector<HTMLInputElement>(
      '[role="dialog"] [aria-label="Title"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        title,
        "Plan the retro",
      );
      title.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => control(container, "Start").click());
    await vi.waitFor(() => control(container, /^Plan the retro, working, Started on the phone/u));
  });
});

/** Types into a field as a person would. */
function typeInto(input: HTMLInputElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const dialog = (container: HTMLElement) => container.querySelector<HTMLElement>('[role="dialog"]');
const lines = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-role="action-line"]')].map((line) => line.textContent);
const unknown = (reason: string): PluginCallResult => ({ status: "unknown", reason });

/** A tree with a tool that waits to be answered, and a form; answers the first one's call. */
function waiting(host: MockHostClient, sidebar: (input: unknown, pluginId: string) => Answer) {
  let finish: (result: PluginCallResult) => void = () => undefined;
  const served = serve(host, {
    sidebar,
    pause: () => new Promise<PluginCallResult>((resolve) => (finish = resolve)),
    ask: () => ({ status: "completed", value: {} }),
  });
  return { served, finish: (result: PluginCallResult) => finish(result) };
}
const pausing: Json[] = [
  { type: "Row", title: "Pause", onPress: { tool: "pause" } },
  {
    type: "Section",
    title: "Asks",
    action: {
      icon: "plus",
      label: "Ask",
      onPress: { tool: "ask", form: { title: "Ask", fields: [{ name: "q", label: "Question" }] } },
    },
  },
];

describe("a tree's actions belong to its own Home and plugin", () => {
  it("drops a call's answer, and the open form, when another Home is chosen", async () => {
    // The other Home's tree was read before, so it draws at once, where this one's was.
    const b = await home();
    const onB = serve(b, { sidebar: () => tree([{ type: "Row", title: "On B" }, ...pausing]) });
    const before = await panel(b);
    await vi.waitFor(() => control(before.container, "On B"));
    act(() => before.root.unmount());
    roots.splice(roots.indexOf(before.root), 1);
    before.container.remove();

    const a = await home();
    const { finish, served } = waiting(a, () => tree([...pausing]));
    const { container, draw } = await panel(a);
    await vi.waitFor(() => control(container, "Pause"));
    act(() => control(container, "Pause").click());
    await vi.waitFor(() => expect(served.calls.some((entry) => entry.tool === "pause")).toBe(true));
    act(() => control(container, "Ask").click());
    expect(dialog(container)).not.toBeNull();

    harness.host = b;
    await draw(true, 341);
    await vi.waitFor(() => control(container, "On B"));
    expect(dialog(container)).toBeNull();
    const reads = served.reads();
    await act(async () => finish(unknown("From A")));
    await act(async () => undefined);
    expect(served.reads()).toBe(reads);
    expect(lines(container)).toEqual([]);
    expect(onB.calls.every((entry) => entry.tool === "sidebar")).toBe(true);
  });

  it("drops a call's answer, and the open form, when the interface's plugin changes", async () => {
    const host = await home();
    // The other plugin's sidebar, answered as its own.
    const other = "plg_other";
    const { finish, served } = waiting(host, (_input, pluginId) =>
      pluginId === other ? tree({ type: "Row", title: "Other plugin" }) : tree([...pausing]),
    );
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Pause"));
    act(() => control(container, "Pause").click());
    await vi.waitFor(() => expect(served.calls.some((entry) => entry.tool === "pause")).toBe(true));
    act(() => control(container, "Ask").click());
    expect(dialog(container)).not.toBeNull();

    act(
      () =>
        void host.phoneInterface.publish({
          version: 2,
          sidebar: { plugin: other, tool: "sidebar" },
        }),
    );
    await vi.waitFor(() => control(container, "Other plugin"));
    expect(dialog(container)).toBeNull();
    const ownReads = () =>
      served.calls.filter((entry) => entry.tool === "sidebar" && entry.pluginId !== other).length;
    const reads = ownReads();
    expect(reads).toBeGreaterThan(0);
    await act(async () => finish(unknown("From the first plugin")));
    await act(async () => undefined);
    expect(ownReads()).toBe(reads);
    expect(lines(container)).toEqual([]);
  });

  it("reads nothing again for a call that settles after the drawer is gone", async () => {
    const host = await home();
    const { finish, served } = waiting(host, () => tree([...pausing]));
    const { container, root } = await panel(host);
    await vi.waitFor(() => control(container, "Pause"));
    act(() => control(container, "Pause").click());
    await vi.waitFor(() => expect(served.calls.some((entry) => entry.tool === "pause")).toBe(true));
    act(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    const reads = served.reads();
    await act(async () => finish({ status: "completed", value: {} }));
    await act(async () => undefined);
    expect(served.reads()).toBe(reads);
  });

  it("keeps an open form, and what was typed, through a new tree that moves its control", async () => {
    const host = await home();
    let moved = false;
    const served = serve(host, {
      sidebar: () =>
        tree(moved ? [{ type: "Text", children: "Moved down" }, ...pausing] : [...pausing]),
      ask: () => ({ status: "completed", value: {} }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Ask"));
    act(() => control(container, "Ask").click());
    typeInto(
      dialog(container)!.querySelector<HTMLInputElement>('[aria-label="Question"]')!,
      "Draft",
    );
    moved = true;
    act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    await vi.waitFor(() => expect(container.textContent).toContain("Moved down"));
    const field = dialog(container)!.querySelector<HTMLInputElement>('[aria-label="Question"]')!;
    expect(field.value).toBe("Draft");
    await act(async () => control(container, "Done").click());
    await vi.waitFor(() =>
      expect(served.calls.find((entry) => entry.tool === "ask")?.input).toEqual({ q: "Draft" }),
    );
  });

  it("calls a form's tool once however fast its submit is pressed", async () => {
    const host = await home();
    const { served } = waiting(host, () => tree([...pausing]));
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Ask"));
    act(() => control(container, "Ask").click());
    const submit = control(container, "Done");
    act(() => {
      submit.click();
      submit.click();
    });
    await vi.waitFor(() =>
      expect(served.calls.filter((entry) => entry.tool === "ask")).toHaveLength(1),
    );
    await act(async () => undefined);
    expect(served.calls.filter((entry) => entry.tool === "ask")).toHaveLength(1);
  });
});

describe("a tree's menus", () => {
  it("runs nothing for a press from a menu whose items have since changed", async () => {
    const host = await home();
    let swapped = false;
    const share = { title: "Share", onPress: { url: "https://example.com/share" } };
    const remove = { title: "Delete", destructive: true, onPress: { tool: "remove" } };
    const served = serve(host, {
      sidebar: () =>
        tree({ type: "Row", title: "Held", menu: swapped ? [remove, share] : [share, remove] }),
      remove: () => ({ status: "completed", value: {} }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Menu Share"));
    const shown = control(container, "Menu Share").dataset["id"]!;
    swapped = true;
    act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    await vi.waitFor(() =>
      expect(
        container.querySelector("[data-menu] button[data-id]")?.getAttribute("aria-label"),
      ).toBe("Menu Delete"),
    );
    await act(async () => harness.menuPress!({ nativeEvent: { event: shown } }));
    expect(harness.openURL).not.toHaveBeenCalled();
    expect(served.calls.some((entry) => entry.tool === "remove")).toBe(false);
    // The menu as it is now still runs its own items.
    act(() => control(container, "Menu Share").click());
    expect(harness.openURL).toHaveBeenCalledWith("https://example.com/share");
  });

  it("leaves out items that do nothing here, and a menu with none left", async () => {
    const host = await home();
    act(() => void host.phoneInterface.publish(mockPhoneLayout, { screens: false }));
    const toScreen = { title: "To screen", onPress: { screen: "/inbox" } };
    serve(host, {
      sidebar: () =>
        tree([
          {
            type: "Row",
            title: "Mixed",
            menu: [toScreen, { title: "Share", onPress: { url: "https://example.com/s" } }],
          },
          {
            type: "Row",
            title: "Screens only",
            onPress: { task: firstOpen.threadId },
            menu: [toScreen],
          },
        ]),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Menu Share"));
    expect(has(container, "Menu To screen")).toBe(false);
    expect(has(container, "Action To screen")).toBe(false);
    expect(has(container, "Action Share")).toBe(true);
    const only = control(container, "Screens only");
    expect(only.closest("[data-menu]")).toBeNull();
    expect(only.dataset["role"]).toBe("button");
  });

  it("opens a control's menu from a hold on Android", async () => {
    harness.os = "android";
    const host = await home();
    serve(host, {
      sidebar: () =>
        tree({
          type: "Row",
          title: "Held",
          menu: [{ title: "Share", onPress: { url: "https://example.com/s" } }],
        }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Held"));
    act(() => {
      control(container, "Held").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    expect(harness.shown).toEqual(["Share"]);
  });

  it("lays out a Pressable with a menu where the same Pressable without one sits", async () => {
    const host = await home();
    const style = {
      flex: 1,
      width: "50%",
      marginHorizontal: 8,
      padding: 4,
      backgroundColor: "#ff0000",
    };
    serve(host, {
      sidebar: () =>
        tree({
          type: "View",
          style: { flexDirection: "row" },
          children: [
            {
              type: "Pressable",
              accessibilityLabel: "Held",
              style,
              menu: [{ title: "Share", onPress: { url: "https://example.com/s" } }],
              children: "Held",
            },
            {
              type: "Pressable",
              accessibilityLabel: "Bare",
              style,
              onPress: { url: "https://example.com/b" },
              children: "Bare",
            },
          ],
        }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Held"));
    const held = control(container, "Held");
    const box = held.closest<HTMLElement>("[data-measured]")!;
    // Its place among its siblings (its share of the row, its width, its margins) is the box's.
    expect(JSON.parse(box.dataset["style"]!)).toEqual({
      flex: 1,
      width: "50%",
      marginHorizontal: 8,
    });
    // What it holds keeps its own looks, at the width the box was given.
    expect(JSON.parse(held.dataset["style"]!)).toEqual({
      padding: 4,
      backgroundColor: "#ff0000",
      width: 300,
    });
    expect(JSON.parse(control(container, "Bare").dataset["style"]!)).toEqual(style);
  });
});

describe("a tree's tasks", () => {
  it("draws a Done task as the Done page does, with Reopen and its Done time", async () => {
    const host = await home();
    const ready = taskList(host.getSnapshot()).open.find((row) => row.tone !== "working")!;
    await act(async () => host.setTaskDone(ready.threadId, true));
    serve(host, { sidebar: () => tree({ type: "Task", thread: ready.threadId }) });
    const { container } = await panel(host);
    await vi.waitFor(() =>
      expect(
        container.querySelector(`[data-task="${ready.threadId}"]`)?.getAttribute("data-shelf"),
      ).toBe("done"),
    );
    const row = doneTaskList(host.getSnapshot())!.rows.find(
      (entry) => entry.threadId === ready.threadId,
    )!;
    expect(
      container.querySelector(`[data-task="${ready.threadId}"]`)?.getAttribute("data-time"),
    ).toBe(doneTime(row, Date.now()) ?? "");
  });

  it("holds a live task row busy while a tool from its menu runs", async () => {
    const host = await home();
    let finish: (result: PluginCallResult) => void = () => undefined;
    const served = serve(host, {
      sidebar: () =>
        tree({
          type: "Task",
          thread: firstOpen.threadId,
          menu: [{ title: "Archive", onPress: { tool: "archive" } }],
        }),
      archive: () => new Promise<PluginCallResult>((resolve) => (finish = resolve)),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Task menu Archive"));
    // The tree's own wrapper around the row, whatever the row arrives in.
    const wrapper = () =>
      container.querySelector(`[data-task="${firstOpen.threadId}"]`)!.closest("[aria-busy]")!;
    act(() => control(container, "Task menu Archive").click());
    await vi.waitFor(() =>
      expect(served.calls.some((entry) => entry.tool === "archive")).toBe(true),
    );
    expect(wrapper().getAttribute("aria-busy")).toBe("true");
    await act(async () => finish({ status: "completed", value: {} }));
    await vi.waitFor(() => expect(wrapper().getAttribute("aria-busy")).toBe("false"));
  });

  it("says what an empty list says when Tasks excludes every open task", async () => {
    const host = await home();
    const list = taskList(host.getSnapshot());
    serve(host, {
      sidebar: () =>
        tree({
          type: "Tasks",
          exclude: list.open.map(({ threadId }) => threadId),
        }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() =>
      expect(container.textContent).toContain(
        "Ask your agent for something and it shows up here while it works.",
      ),
    );
    expect(taskIds(container)).toEqual([]);
  });

  it("draws nothing again when the tree read again is the same", async () => {
    const host = await home();
    const served = serve(host, {
      sidebar: () => tree({ type: "Row", title: "Steady", status: "working" }),
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Steady, working"));
    await act(async () => undefined);
    const drawn = harness.dots;
    act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    await vi.waitFor(() => expect(served.reads()).toBe(2));
    await act(async () => undefined);
    expect(harness.dots).toBe(drawn);
  });

  it("keeps busy state, duplicate-write guard and error on the right row when rows reorder", async () => {
    const host = await home();
    let reversed = false;
    let finishA: (result: PluginCallResult) => void = () => undefined;
    const rowA = { type: "Row", title: "Alpha", onPress: { tool: "write", input: { id: "a" } } };
    const rowB = { type: "Row", title: "Beta", onPress: { tool: "write", input: { id: "b" } } };
    const served = serve(host, {
      sidebar: () => tree(reversed ? [rowB, rowA] : [rowA, rowB]),
      write: (input) => {
        if ((input as { id?: string }).id === "a")
          return new Promise<PluginCallResult>((resolve) => (finishA = resolve));
        return { status: "completed", value: {} };
      },
    });
    const { container } = await panel(host);
    await vi.waitFor(() => control(container, "Alpha"));
    // Start Alpha's write.
    act(() => control(container, "Alpha").click());
    await vi.waitFor(() =>
      expect(served.calls.filter((entry) => entry.tool === "write")).toHaveLength(1),
    );
    expect(control(container, "Alpha").getAttribute("aria-busy")).toBe("true");
    expect(control(container, "Beta").getAttribute("aria-busy")).toBe("false");

    // Plugin notice reorders [Alpha, Beta] -> [Beta, Alpha] while Alpha's call is still in flight.
    reversed = true;
    act(() => host.pluginsChanged({ dataPluginIds: [mockElsewherePluginId] }));
    const order = () =>
      [...container.querySelectorAll("button")]
        .map((btn) => btn.getAttribute("aria-label") ?? "")
        .filter((label) => label === "Alpha" || label === "Beta");
    await vi.waitFor(() => expect(order()).toEqual(["Beta", "Alpha"]));

    // Alpha stays busy and ignores a repeat press; Beta is free and clickable.
    expect(control(container, "Beta").getAttribute("aria-busy")).toBe("false");
    expect(control(container, "Alpha").getAttribute("aria-busy")).toBe("true");
    expect(control(container, "Alpha").disabled).toBe(true);
    act(() => control(container, "Alpha").click());
    expect(served.calls.filter((entry) => entry.tool === "write")).toHaveLength(1);

    // Alpha's failure appears immediately after Alpha, not under Beta.
    await act(async () => finishA({ status: "failed", reason: "Alpha failed" }));
    await vi.waitFor(() => expect(container.textContent).toContain("Alpha failed"));
    expect(control(container, "Beta").nextElementSibling?.textContent ?? "").not.toContain(
      "Alpha failed",
    );
    expect(control(container, "Alpha").nextElementSibling?.textContent ?? "").toContain(
      "Alpha failed",
    );
  });

  it("omits sidebar rowWidth for Task and Tasks nested inside a View so they measure their own width", async () => {
    const host = await home();
    const open = taskList(host.getSnapshot()).open;
    const [topTask, nestedTask] = open;
    expect(topTask).toBeDefined();
    expect(nestedTask).toBeDefined();
    serve(host, {
      sidebar: () =>
        tree([
          {
            type: "Section",
            title: "Top",
            children: [{ type: "Task", thread: topTask!.threadId }],
          },
          {
            type: "View",
            style: { width: 200 },
            children: [{ type: "Task", thread: nestedTask!.threadId }],
          },
          {
            type: "View",
            style: { width: 180 },
            children: [{ type: "Tasks", exclude: [topTask!.threadId, nestedTask!.threadId] }],
          },
        ]),
    });
    const { container } = await panel(host);
    await vi.waitFor(() =>
      expect(container.querySelector(`[data-task="${topTask!.threadId}"]`)).not.toBeNull(),
    );
    // Top-level Section > Task keeps the sidebar's rowWidth.
    expect(
      Number(
        container
          .querySelector(`[data-task="${topTask!.threadId}"]`)
          ?.getAttribute("data-row-width"),
      ),
    ).toBeGreaterThan(0);
    // Task nested inside a narrower View omits rowWidth so TaskRowView measures its container.
    expect(
      container
        .querySelector(`[data-task="${nestedTask!.threadId}"]`)
        ?.getAttribute("data-row-width"),
    ).toBe("");
    // Tasks nested inside a narrower View also omit rowWidth.
    const rest = [...container.querySelectorAll("[data-task]")].filter(
      (el) =>
        el.getAttribute("data-task") !== topTask!.threadId &&
        el.getAttribute("data-task") !== nestedTask!.threadId,
    );
    expect(rest.length).toBeGreaterThan(0);
    for (const el of rest) expect(el.getAttribute("data-row-width")).toBe("");
  });
});
