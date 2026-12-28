// @vitest-environment happy-dom
import { act, useState, type ReactNode, type Ref } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient, mockAgentWorkAgents, mockConnectedAgents } from "@opensteer/client/mock";
import { createId } from "@opensteer/core";
import {
  createMessageOutboxStorage,
  HostClientRequestError,
  initializeMessageOutbox,
  listItemRows,
  managerWords,
  startsManager,
  taskGroupDeletion,
  taskList,
} from "@opensteer/client/host";

/*
 * What the sidebar holds besides its tasks. What can go wrong:
 * - the places to go (Tabs, Connected agents) lose their order, open the wrong
 *   place, or the one in front is not marked; a Tasks place comes back beside
 *   New task, though Home is a new task and the tasks are this list;
 * - Done or Scheduled go missing from the end of Tasks, now that Home has no
 *   links of its own to them;
 * - Tabs comes back as a list of tabs, or the places that moved to the Home's
 *   page (Automations, Apps) come back as rows of their own;
 * - the Tabs row counts what is not open, says agents are working where none
 *   acts, or is not marked while Tabs or a tab alone is in front;
 * - Connected agents says something while nothing works or asks, or says nothing
 *   while one asks or a sign-in waits;
 * - a strip or a count of what waits comes back;
 * - the person at the foot, Settings or Search open the wrong place, the
 *   person's name or a status word is drawn, or a screen reader meets them out
 *   of order;
 * - the drawer cannot be closed from its Close; over the whole window beside
 *   the vertical bar, with no screen left showing to tap, a tap on its empty
 *   ground does nothing, or that tap takes a row's press; elsewhere, or docked,
 *   the ground closes anything at all.
 */

const harness = vi.hoisted(() => ({
  talk: null as (() => void) | null,
  alert: vi.fn(),
  scrollTo: vi.fn(),
  /** Where the sidebar's scroll view stands on screen; its rows stand at 0 here. */
  viewport: { top: -100, bottom: 5000 },
  window: { fontScale: 1, height: 852, width: 393 },
  /** Scrolls the list to there, as a finger would. */
  scroll: (_y: number): void => undefined,
  /** The chats' place in the list was laid out again. */
  layout: (): void => undefined,
  /** The tabs open, in the Host's order. */
  order: [] as string[],
  /** How many of them an agent is acting in right now. */
  acting: 0,
  /** Each task marked Done: the client, the task, Done or not, and what moves the reader on. */
  done: [] as unknown[][],
  account: {
    available: true,
    detail: null,
    identity: {
      email: "tim@example.com",
      issuer: "https://accounts.example.com",
      subject: "acct_1",
    },
    status: "signed-in",
  } as {
    available: boolean;
    detail: string | null;
    identity: { email?: string; issuer: string; subject: string } | null;
    status: string;
  },
  rows: [] as {
    deploymentId: string;
    kindLabel: string;
    name: string;
    signIn: null;
    status: string;
  }[],
  host: null as unknown,
  retry: vi.fn(),
  retrySelection: vi.fn(async () => undefined),
  /** What each connected agent's open session is doing. */
  agents: [] as { state: "working" | "asking" | "quiet" }[],
  /** Sign-ins waiting for the reader's answer. */
  signIns: [] as unknown[],
}));

vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("react-native", () => ({
  Alert: { alert: harness.alert },
  AccessibilityInfo: {
    announceForAccessibility: () => undefined,
    sendAccessibilityEvent: () => undefined,
  },
  ActivityIndicator: () => <span>Loading</span>,
  I18nManager: { isRTL: false },
  Platform: { OS: "ios", select: () => ({}) },
  Pressable: (props: {
    accessible?: boolean;
    accessibilityHint?: string;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean; checked?: boolean; expanded?: boolean };
    onLongPress?: () => void;
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    disabled?: boolean;
    onPress?: () => void;
    ref?: Ref<HTMLDivElement>;
  }) => {
    const children =
      typeof props.children === "function" ? props.children({ pressed: false }) : props.children;
    // A press that is not a control's own, as the drawer's ground: as React Native's responder
    // does, a control inside it takes its own press, and anything else is the ground's.
    if (props.accessible === false)
      return (
        <div
          data-ground
          ref={props.ref}
          onClick={(event) => {
            if (props.disabled !== true && (event.target as Element).closest("button") === null)
              props.onPress?.();
          }}
        >
          {children}
        </div>
      );
    return (
      <button
        aria-label={props.accessibilityLabel}
        aria-selected={props.accessibilityState?.selected}
        aria-expanded={props.accessibilityState?.expanded}
        aria-checked={props.accessibilityState?.checked}
        onContextMenu={props.onLongPress}
        data-hint={props.accessibilityHint}
        onClick={props.onPress}
      >
        {children}
      </button>
    );
  },
  ScrollView: (props: {
    children?: ReactNode;
    onScroll?: (event: { nativeEvent: { contentOffset: { y: number } } }) => void;
  }) => {
    harness.scroll = (y) => props.onScroll?.({ nativeEvent: { contentOffset: { y } } });
    return <div data-list>{props.children}</div>;
  },
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: (props: { accessibilityRole?: string; children?: ReactNode }) => (
    <span role={props.accessibilityRole === "header" ? "heading" : undefined}>
      {props.children}
    </span>
  ),
  View: (props: {
    children?: ReactNode;
    onLayout?: () => void;
    ref?: Ref<HTMLDivElement>;
    style?: { height?: number } | false;
  }) => {
    if (props.ref) harness.layout = () => props.onLayout?.();
    return (
      <div
        data-height={(props.style || undefined)?.height}
        data-measured={props.ref ? true : undefined}
        ref={props.ref}
      >
        {props.children}
      </div>
    );
  },
  useWindowDimensions: () => harness.window,
}));
vi.mock("../voice/use-voice-action.js", () => ({
  useVoiceAction: () =>
    harness.talk === null
      ? null
      : { icon: "waveform", label: "Talk to Opensteer", onPress: harness.talk },
}));
vi.mock("../ui/glass.js", () => ({
  GlassSurface: ({ children }: { children?: ReactNode }) => <div data-glass>{children}</div>,
}));
vi.mock("../ui/edge-fade.js", () => ({ EdgeFade: () => null }));
vi.mock("../ui/pop-up.js", () => ({
  usePopUps: () => ({ done: () => undefined }),
  useReportFailure: () => () => () => undefined,
}));
vi.mock("react-native-reanimated", () => ({
  // A group's view is measured to bring it into view, so its ref reaches the drawn element.
  default: {
    View: ({ children, ref }: { children?: ReactNode; ref?: Ref<HTMLDivElement> }) => (
      <div ref={ref}>{children}</div>
    ),
  },
  Extrapolation: { CLAMP: "clamp" },
  interpolate: () => 1,
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: unknown) => ({ value }),
}));
vi.mock("../ui/native-layout.js", () => ({
  deriveComposerBottomInset: () => 0,
  useDuoBottomBarInset: () => null,
}));
vi.mock("../ui/motion.js", () => ({ move: undefined }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  PrimaryButton: (props: { label: string; disabled: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
  Field: ({
    input,
  }: {
    input: { value: string; maxLength: number; onChangeText: (text: string) => void };
  }) => (
    <input
      value={input.value}
      maxLength={input.maxLength}
      onInput={(e) => input.onChangeText(e.currentTarget.value)}
    />
  ),
  StatusDot: (props: { tone: string }) => <span data-status-dot={props.tone} />,
}));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => null }));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../ui/sheet.js", () => ({
  Sheet: ({ children }: { children: ReactNode }) => <section>{children}</section>,
}));
vi.mock(
  "../../modules/context-menu/index.js",
  () => import("../../test-support/context-menu-mock.js"),
);
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: (props: {
    children?: ReactNode;
    actions: { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    shouldOpenOnLongPress: boolean;
  }) => {
    const [open, setOpen] = useState(false);
    return (
      <div onContextMenu={() => setOpen(props.shouldOpenOnLongPress)}>
        {props.children}
        {open &&
          props.actions.map(({ id, title }) => (
            <button
              data-choice={id}
              key={id}
              onClick={() => {
                setOpen(false);
                props.onPressAction({ nativeEvent: { event: id } });
              }}
            >
              {title}
            </button>
          ))}
      </div>
    );
  },
}));
// The platform's menu: opened by its trigger, and gone with a choice.
vi.mock("../thread/composer-menu.js", () => ({
  NativeMenu: (props: {
    accessibilityLabel: string;
    children?: ReactNode;
    options: readonly unknown[];
  }) => {
    const [open, setOpen] = useState(false);
    const options = props.options.flat() as { id: string; label: string; onPress: () => void }[];
    return (
      <>
        <button aria-label={props.accessibilityLabel} onClick={() => setOpen(!open)}>
          {props.children}
        </button>
        {open
          ? options.map(({ id, label, onPress }) => (
              <button
                data-choice={id}
                key={id}
                onClick={() => {
                  setOpen(false);
                  onPress();
                }}
              >
                {label}
              </button>
            ))
          : null}
      </>
    );
  },
}));
vi.mock("../screens/external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
  usePaneClearance: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
  useTopBand: () => ({ inBand: false, left: 0, right: 0, rowTop: 0, under: 0 }),
}));
vi.mock("../ui/retained-scroll.js", () => ({
  useRetainedScroll: () => ({
    onContentSizeChange: () => undefined,
    ref: {
      current: {
        scrollTo: harness.scrollTo,
        getBoundingClientRect: () => ({ ...harness.viewport, left: 0, right: 320 }),
      },
    },
  }),
}));
vi.mock("../threads/use-task-origins.js", () => ({ useTaskOrigins: () => new Map() }));
vi.mock("../account/person-avatar.js", () => ({
  PersonAvatar: (props: { person: { initials: string; image: string | null } }) => (
    <span data-avatar={props.person.image ?? props.person.initials} />
  ),
}));
vi.mock("../ui/agent-orb.js", () => ({
  AgentOrb: () => <span data-opensteer-mark />,
}));
vi.mock("../layout.js", () => ({
  sidebarBottom: () => 0,
  sidebarTop: () => 0,
  verticalBarHead: 172,
}));
vi.mock("../threads/task-row.js", () => ({
  AskingDot: () => <i data-mark="asking" />,
  ContactLine: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  PlainMark: ({ row }: { row: { tone: string } }) => (
    <i data-mark={row.tone === "working" ? "working" : "unread"} />
  ),
  plainTaskTextInset: 24,
  TaskGroupStem: () => null,
  plainRowSize: { minHeight: 52, paddingVertical: 8 },
  setTaskDone: (...args: unknown[]) => harness.done.push(args),
  TaskRowView: (props: {
    menu?: readonly { title: string; onPress: () => void }[];
    onOpen: (threadId: string) => void;
    onSetDone: (row: object, done: boolean) => void;
    plain?: boolean;
    branch?: { active: boolean; last: boolean };
    row: { threadId: string; title: string };
  }) => (
    <>
      <button
        aria-label={props.row.title}
        data-menu={props.menu?.map((item) => item.title).join(",")}
        data-plain={props.plain === true}
        data-branch={props.branch ? (props.branch.last ? "last" : "middle") : undefined}
        data-active-group={props.branch?.active}
        data-task
        data-thread={props.row.threadId}
        onClick={() => props.onOpen(props.row.threadId)}
        // The row's swipe, which marks it Done.
        onDoubleClick={() => props.onSetDone(props.row, true)}
      >
        {props.row.title}
      </button>
      {props.menu?.map((item) => (
        <button
          aria-label={`${props.row.title}: ${item.title}`}
          key={item.title}
          onClick={item.onPress}
        />
      ))}
    </>
  ),
}));
vi.mock("../ui/mobile-client-context.js", async () => {
  const { createCollapsedTaskGroups } = await import("../client/collapsed-task-groups.js");
  const { MemoryPrivateFilesystem } = await import("@opensteer/client/test-support");
  const quiet = { getSnapshot: () => null, subscribe: () => () => undefined };
  const client = {
    drafts: {
      readDraftSummary: () => ({ threadIds: new Set() }),
      subscribeSummary: () => () => undefined,
      getSummaryVersion: () => 0,
    },
    getSnapshot: () => ({ rows: harness.rows }),
    retrySelection: harness.retrySelection,
    collapsedTaskGroups: createCollapsedTaskGroups(new MemoryPrivateFilesystem(), "/groups.json"),
    quietSeen: quiet,
    subscribe: () => () => undefined,
  };
  return {
    useHostUserId: () => "usr_1",
    useMobileClient: () => client,
    useMobileSelector: (select: (snapshot: unknown) => unknown) =>
      select({
        account: { account: harness.account },
        rows: harness.rows,
        selection: {
          deploymentId: "dep_1",
          hostClient: harness.host,
          row: harness.rows[0],
          session:
            harness.rows[0]?.status === "connecting"
              ? null
              : {
                  connection: {
                    subscribe: () => () => undefined,
                    getSnapshot: () => ({
                      network: "offline",
                      issue: { code: "connection", reason: "offline" },
                      showInterruption: true,
                      target: "computer",
                    }),
                    retry: harness.retry,
                  },
                },
        },
      }),
  };
});
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  useConnectedAgentsNow: () => harness.agents,
  useAgentSignIns: () => harness.signIns,
  useTabStrip: () => ({ ordered: harness.order }),
  useTabsSyncing: () => false,
  useActingTabCount: () => harness.acting,
}));

const { SidebarPanel } = await import("./sidebar-panel.js");
type Actions = Parameters<typeof SidebarPanel>[0]["actions"];

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  harness.order = [];
  harness.acting = 0;
  harness.done = [];
  harness.agents = [];
  harness.signIns = [];
  harness.viewport = { top: -100, bottom: 5000 };
});

function hostWaiting(
  pending: number,
  ownerName: string | null = "Tim Jang",
  agentWork = false,
  history: boolean | "multiple" = false,
  pinned = false,
): MockHostClient {
  const client = new MockHostClient({
    latencyMs: 0,
    ...(agentWork ? { connections: mockConnectedAgents("seeded").connections } : {}),
  });
  if (agentWork) {
    client.mockAgentWork();
    client.mockStartedTask(mockAgentWorkAgents.working, "Summarize my notes");
  }
  const held = client.getSnapshot();
  // With `pinned`, the list's first open task is in the person's Pinned.
  const first = pinned ? taskList(held).open.find((row) => !row.done)?.threadId : undefined;
  const base =
    first === undefined || held.tasks === null
      ? held
      : {
          ...held,
          threads: held.threads.map((thread) =>
            thread.id === first ? { ...thread, pinned: true } : thread,
          ),
          activeTasks: held.activeTasks.map((entry) =>
            entry.thread.id === first
              ? { ...entry, thread: { ...entry.thread, pinned: true } }
              : entry,
          ),
          tasks: {
            ...held.tasks,
            entries: held.tasks.entries.map((entry) =>
              entry.thread.id === first
                ? { ...entry, thread: { ...entry.thread, pinned: true } }
                : entry,
            ),
          },
        };
  const voiceThreadId = history ? createId("thread") : null;
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...base,
    voiceThreadId,
    personalSettings:
      history === "multiple" && voiceThreadId
        ? {
            ...base.personalSettings!,
            voiceThreadId,
            voiceHistories: [
              { id: voiceThreadId, createdAt: "2026-10-09T10:00:00Z", removed: false },
              { id: createId("thread"), createdAt: "2026-10-08T10:00:00Z", removed: true },
            ],
          }
        : base.personalSettings,
    ownerProfile:
      ownerName === null ? null : { accountBacked: true, name: ownerName, version: "1" },
    session: "authenticated",
    user: {
      disabledAt: null,
      displayName: "Timothy",
      email: "tim@example.com",
      emailVerified: true,
      id: "usr_00000000-0000-4000-8000-000000000001" as never,
      image: null,
    },
    pendingRequestCount: pending,
  });
  vi.spyOn(client, "placeActivity").mockReturnValue([]);
  return client;
}

function actions(): Actions {
  return {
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
}

async function panel(
  options: {
    readonly host?: MockHostClient | null;
    readonly selected?: string;
    readonly agentWork?: boolean;
    readonly history?: boolean | "multiple";
    readonly deploymentId?: string | null;
    readonly destination?: "Deployment" | "Tabs" | null;
    readonly docked?: boolean;
    readonly pending?: number;
    readonly ownerName?: string | null;
    readonly pinned?: boolean;
    readonly status?: string;
    readonly viewed?: { current: string | null };
    readonly visible?: boolean;
    readonly width?: number;
  } = {},
) {
  harness.rows = [
    {
      deploymentId: "dep_1",
      kindLabel: "Computer",
      name: "Studio Mac",
      signIn: null,
      status: options.status ?? "connected",
    },
  ];
  harness.host =
    options.host === null
      ? null
      : (options.host ??
        hostWaiting(
          options.pending ?? 0,
          options.ownerName,
          options.agentWork,
          options.history,
          options.pinned,
        ));
  const chosen = actions();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const scroll = { offset: 0 };
  const shelves = { list: null };
  const draw = (visible: boolean) =>
    act(async () =>
      root.render(
        <SidebarPanel
          actions={chosen}
          deploymentId={options.deploymentId === undefined ? "dep_1" : options.deploymentId}
          destination={options.destination ?? null}
          docked={options.docked ?? false}
          scroll={scroll}
          selectedThreadId={options.selected ?? null}
          shelves={shelves}
          viewed={options.viewed ?? { current: null }}
          viewedThreadId={null}
          visible={visible}
          width={options.width ?? 340}
        />,
      ),
    );
  await draw(options.visible ?? true);
  return { actions: chosen, container, draw };
}

const controlName = (button: HTMLButtonElement) =>
  button.getAttribute("aria-label") ?? button.textContent ?? "";
const controls = (container: HTMLElement) =>
  [...container.querySelectorAll("button")].map(controlName);

function control(container: HTMLElement, label: RegExp): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].filter((button) =>
    label.test(controlName(button)),
  );
  if (found.length !== 1) throw new Error(`${found.length} controls named ${label}`);
  return found[0]!;
}

// The drawer closes and marks the next place a moment late, and Done can be answered in between.
it("moves on from a task marked Done only while it is still the one in view", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  const viewed = { current: null as string | null };
  const { actions, container } = await panel({ host, viewed });
  const task = container.querySelector<HTMLButtonElement>("[data-task]")!;
  const markDone = () => {
    viewed.current = task.dataset["thread"]!;
    act(() => void task.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    const [, threadId, done, advance] = harness.done.at(-1)!;
    expect([threadId, done]).toEqual([task.dataset["thread"], true]);
    return advance as (next: string | null) => void;
  };
  const answered = markDone();
  viewed.current = "thread-gone-to-since";
  act(() => answered("thread-next"));
  expect(actions.onOpenTask).not.toHaveBeenCalled();
  const stillThere = markDone();
  act(() => stillThere("thread-next"));
  expect(actions.onOpenTask).toHaveBeenCalledExactlyOnceWith("dep_1", "thread-next", undefined);
});

it("opens a task from the real tree while the client shows an offline shell", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  host.goOffline();
  const { actions, container } = await panel({ host, status: "offline" });
  const task = container.querySelector<HTMLButtonElement>("[data-task]")!;
  expect(host.getSnapshot().connection).toBe("offline");
  expect(task).not.toBeNull();
  await act(async () => task.click());
  expect(actions.onOpenTask).toHaveBeenCalledWith("dep_1", task.dataset.thread, undefined);
  host.dispose();
});

const managerOffer = `${managerWords.name}, ${managerWords.sayHi}`;

/** The list's last open tasks, as people the person texts. */
function textWith(host: MockHostClient, count: number): readonly string[] {
  const held = host.getSnapshot();
  const ids = taskList(held)
    .open.filter((row) => !row.done)
    .slice(-count)
    .map((row) => row.threadId);
  const chat = <T extends { readonly id: string }>(thread: T): T =>
    ids.includes(thread.id) ? { ...thread, chat: true, groupId: null } : thread;
  const entry = <T extends { readonly thread: { readonly id: string } }>(held: T): T => ({
    ...held,
    thread: chat(held.thread),
  });
  vi.spyOn(host, "getSnapshot").mockReturnValue({
    ...held,
    activeTasks: held.activeTasks.map(entry),
    tasks: { ...held.tasks!, entries: held.tasks!.entries.map(entry) },
    threads: held.threads.map(chat),
  });
  return taskList(host.getSnapshot()).chats.map((row) => row.threadId);
}

it("offers a personal manager until there is a chat, which then stands above the tasks", async () => {
  const host = hostWaiting(0);
  const { actions, container } = await panel({ host });
  await act(async () => control(container, /^Personal manager, Say hi/u).click());
  expect(actions.onSetUpManager).toHaveBeenCalledExactlyOnceWith("dep_1");

  const [threadId] = textWith(host, 1);
  const withChat = await panel({ host });
  expect(controls(withChat.container)).not.toContain(managerOffer);
  const rows = [...withChat.container.querySelectorAll<HTMLElement>("[data-task]")];
  expect(rows[0]?.dataset.thread).toBe(threadId);
  expect(rows.filter((row) => row.dataset.thread === threadId)).toHaveLength(1);
  // It has no place among the tasks to change.
  expect(rows[0]?.dataset.menu).toBeUndefined();
  await act(async () => rows[0]!.click());
  expect(withChat.actions.onOpenTask).toHaveBeenCalledWith("dep_1", threadId, undefined);
});

it("hides the offer and brings it back as this phone's suggestion is switched", async () => {
  const host = hostWaiting(0);
  const { container } = await panel({ host });
  expect(controls(container)).toContain(managerOffer);
  await act(async () => void (host.browserPreferences.suggestsManager = false));
  expect(controls(container)).not.toContain(managerOffer);
  await act(async () => void (host.browserPreferences.suggestsManager = true));
  expect(controls(container)).toContain(managerOffer);
});

it("stands for the one this phone is still sending, which it never offers again", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  const records = new Map<string, string>();
  const outbox = initializeMessageOutbox(host, {
    storage: createMessageOutboxStorage({
      read: async (key) => records.get(key) ?? null,
      write: async (key, value) => void records.set(key, value),
      remove: async (key) => void records.delete(key),
    }),
    drafts: { restore: async () => "restored" },
  });
  let refuse = (_error: unknown): void => undefined;
  vi.spyOn(host, "dispatch").mockImplementation(
    () => new Promise((_resolve, reject) => (refuse = reject)),
  );
  const { actions, container } = await panel({ host });
  expect(controls(container)).toContain(managerOffer);
  const { harnesses, environments } = host.getSnapshot();
  await act(
    async () =>
      void (await outbox.enqueue({
        type: "thread.start",
        ...startsManager([]),
        environmentId: environments[0]!.id,
        execution: {
          accessMode: "approval-required",
          harnessInstanceId: harnesses[0]!.id,
          modelSelection: { modelId: "gpt-6", options: {}, providerId: "openai" },
        },
        idempotencyKey: "start:1",
      })),
  );
  expect(controls(container)).not.toContain(managerOffer);
  await act(async () => control(container, /^Personal manager, Sending/u).click());
  // What was sent is on the page it was set up on.
  expect(actions.onSetUpManager).toHaveBeenCalledExactlyOnceWith("dep_1");
  await vi.waitFor(() => expect(host.dispatch).toHaveBeenCalled());
  await act(async () =>
    refuse(new HostClientRequestError({ code: "forbidden", message: "No.", status: 403 })),
  );
  await vi.waitFor(() =>
    expect(controls(container)).toContain(`${managerWords.name}, ${managerWords.notSent}`),
  );
  host.dispose();
});

it("doesn't offer one again once the last one ended, on this phone or anywhere", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  const { container } = await panel({ host });
  expect(controls(container)).toContain(managerOffer);
  const { threadId } = taskList(host.getSnapshot()).open.find((row) => !row.done)!;
  await act(async () => {
    await host.dispatch({
      type: "thread.chat.set",
      threadId,
      chat: true,
      idempotencyKey: "chat:1",
    });
  });
  expect(taskList(host.getSnapshot()).chats).toHaveLength(1);
  expect(controls(container)).not.toContain(managerOffer);
  await act(async () => void (await host.setTaskDone(threadId, true)));
  expect(taskList(host.getSnapshot()).chats).toHaveLength(0);
  expect(controls(container)).not.toContain(managerOffer);
  host.dispose();
});

it("offers no manager where the Home can't have one", async () => {
  const host = hostWaiting(0);
  vi.spyOn(host, "getSnapshot").mockReturnValue({
    ...host.getSnapshot(),
    chatTasksAvailable: false,
  });
  const { container } = await panel({ host });
  expect(controls(container)).not.toContain(managerOffer);
});

describe("what stays in view as the list scrolls", () => {
  const list = (container: HTMLElement) => container.querySelector("[data-list]")!;
  const threads = (within: Element) =>
    [...within.querySelectorAll<HTMLElement>("[data-task]")].map((row) => row.dataset.thread!);
  /** The rows standing at the head of the list, outside it. */
  const standing = (container: HTMLElement) =>
    threads(container).filter((id) => !threads(list(container)).includes(id));
  /** The room the chats have in the list: held open, or as much as the ones in it take. */
  const room = (container: HTMLElement) => {
    const slot = container.querySelector<HTMLElement>("[data-measured]")!;
    return Number(slot.dataset.height ?? threads(slot).length * 56);
  };
  /** Scrolls a list whose chats start 224 points down it. */
  const scroll = (y: number) => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.dataset.measured
        ? new DOMRect(0, 224 - y, 340, room(this.parentElement!))
        : new DOMRect(0, -y, 340, 5_000);
    });
    return act(async () => harness.scroll(y));
  };
  afterEach(() => {
    vi.restoreAllMocks();
    harness.window = { fontScale: 1, height: 852, width: 393 };
  });

  it("keeps a chat at the head of the list, drawn once wherever it stands", async () => {
    const host = hostWaiting(0);
    const [chat] = textWith(host, 1);
    const { actions, container } = await panel({ host });
    const all = threads(container);
    expect(standing(container)).toEqual([]);
    await scroll(224);
    expect(standing(container)).toEqual([]);
    await scroll(225);
    expect(standing(container)).toEqual([chat]);
    expect(threads(container).toSorted()).toEqual(all.toSorted());
    await act(async () => container.querySelector<HTMLElement>(`[data-thread="${chat}"]`)!.click());
    expect(actions.onOpenTask).toHaveBeenCalledWith("dep_1", chat, undefined);
    await scroll(0);
    expect(threads(list(container))).toEqual(all);
  });

  it("leaves no hole where one of them was, turned off as the list is scrolled", async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    const ids = taskList(host.getSnapshot())
      .open.filter((row) => row.canBeDone && !row.done)
      .slice(0, 2)
      .map((row) => row.threadId);
    for (const threadId of ids)
      await host.dispatch({
        type: "thread.chat.set",
        threadId,
        chat: true,
        idempotencyKey: `chat:${threadId}`,
      });
    const { container } = await panel({ host });
    await scroll(400);
    expect(standing(container)).toHaveLength(2);
    expect(room(container)).toBe(112);
    for (const left of [1, 0]) {
      await act(async () => void (await host.setTaskDone(ids[left]!, true)));
      await act(async () => harness.layout());
      expect(standing(container)).toHaveLength(left);
      expect(room(container)).toBe(left * 56);
    }
    host.dispose();
  });

  it("lets the offer of a manager go with the list", async () => {
    const { container } = await panel({ host: hostWaiting(0) });
    await scroll(400);
    expect(standing(container)).toEqual([]);
    const offers = (within: Element) =>
      controls(within as HTMLElement).filter((label) => label === managerOffer);
    expect(offers(list(container))).toHaveLength(1);
    expect(offers(container)).toHaveLength(1);
  });

  it.each([
    [852, 3],
    [393, 2],
    [320, 1],
  ])("lets the rest scroll with the list in a window %i points high", async (height, kept) => {
    harness.window = { fontScale: 1, height, width: 393 };
    const host = hostWaiting(0);
    const chats = textWith(host, 5);
    expect(chats).toHaveLength(5);
    const { container } = await panel({ host, width: 393 });
    await scroll(400);
    expect(standing(container)).toEqual(chats.slice(0, kept));
    expect(threads(list(container)).slice(0, 5 - kept)).toEqual(chats.slice(kept));
  });
});

it("shows the connection's offline wording and retries when there is no client", async () => {
  const { container } = await panel({ host: null, status: "offline" });
  expect(container.textContent).toContain("You're offline");
  expect(container.querySelector("[data-task]")).toBeNull();
  await act(async () => control(container, /^Try again$/u).click());
  expect(harness.retry).toHaveBeenCalledOnce();
});

it("offers Retry even before a connection controller exists", async () => {
  const { container } = await panel({ host: null, status: "connecting" });
  expect(container.textContent).toContain("This phone is opening the connection.");
  await act(async () => control(container, /^Try again$/u).click());
  expect(harness.retrySelection).toHaveBeenCalledOnce();
});

it("keeps task rows mounted when the drawer opens and closes", async () => {
  const { container, draw } = await panel({ visible: false });
  const tasks = () => [...container.querySelectorAll("[data-task]")];
  const held = tasks();
  expect(held.length).toBeGreaterThan(0);
  await draw(true);
  expect(tasks().every((row, index) => row === held[index])).toBe(true);
  await draw(false);
  expect(tasks()).toHaveLength(held.length);
  expect(tasks().every((row, index) => row === held[index])).toBe(true);
});

it("keeps task rows mounted without remounting when reordering across the stagger boundary", async () => {
  const client = hostWaiting(0);
  const base = client.getSnapshot();
  const templateEntry = base.tasks!.entries[0]!;
  const makeEntry = (index: number, updatedAt: string) => {
    const id = `thr_00000000-0000-4000-8000-0000000000${String(index + 10).padStart(2, "0")}`;
    return {
      ...templateEntry,
      thread: {
        ...templateEntry.thread,
        askedAt: updatedAt,
        id,
        title: `Task ${index}`,
        updatedAt,
        createdAt: updatedAt,
        status: "idle" as const,
        doneAt: null,
        listed: true,
      },
    };
  };
  const baseTime = Date.parse("2026-10-10T12:00:00Z");
  const initialEntries = Array.from({ length: 8 }, (_, index) =>
    makeEntry(index, new Date(baseTime - index * 60_000).toISOString()),
  );
  let snapshot = {
    ...base,
    activeTasks: [],
    runQueue: [],
    tasks: { ...base.tasks!, entries: initialEntries },
    threads: initialEntries.map((entry) => entry.thread),
  };
  vi.spyOn(client, "getSnapshot").mockImplementation(() => snapshot);
  const listeners = new Set<() => void>();
  vi.spyOn(client, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });

  harness.rows = [
    {
      deploymentId: "dep_1",
      kindLabel: "Computer",
      name: "Studio Mac",
      signIn: null,
      status: "connected",
    },
  ];
  harness.host = client;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const scroll = { offset: 0 };
  const shelves = { list: null };
  await act(async () =>
    root.render(
      <SidebarPanel
        actions={actions()}
        deploymentId="dep_1"
        destination={null}
        docked={false}
        scroll={scroll}
        selectedThreadId={null}
        shelves={shelves}
        viewed={{ current: null }}
        viewedThreadId={null}
        visible
        width={340}
      />,
    ),
  );

  const byThread = () =>
    new Map(
      [...container.querySelectorAll<HTMLElement>("[data-task]")].map((node) => [
        node.dataset["thread"]!,
        node,
      ]),
    );
  const order = () =>
    [...container.querySelectorAll<HTMLElement>("[data-task]")].map(
      (node) => node.textContent ?? "",
    );

  expect(order()).toEqual([
    "Task 0",
    "Task 1",
    "Task 2",
    "Task 3",
    "Task 4",
    "Task 5",
    "Task 6",
    "Task 7",
  ]);
  const before = byThread();
  const row3Id = initialEntries[3]!.thread.id;
  const row4Id = initialEntries[4]!.thread.id;
  const row5Id = initialEntries[5]!.thread.id;
  const row6Id = initialEntries[6]!.thread.id;
  // Every task row shares the exact same parent container (same React tree depth).
  const listParent = before.get(initialEntries[0]!.thread.id)!.parentElement!.parentElement;
  for (const node of before.values()) {
    expect(node.parentElement!.parentElement).toBe(listParent);
  }

  // Reorder across the stagger boundary (3 <-> 4, where rowArrive3 hands off to deepestArrive)
  // and within the shared deepest shelf (5 <-> 6).
  const swapped = [...initialEntries];
  swapped[3] = makeEntry(4, new Date(baseTime - 3 * 60_000).toISOString());
  swapped[4] = makeEntry(3, new Date(baseTime - 4 * 60_000).toISOString());
  swapped[5] = makeEntry(6, new Date(baseTime - 5 * 60_000).toISOString());
  swapped[6] = makeEntry(5, new Date(baseTime - 6 * 60_000).toISOString());
  snapshot = {
    ...snapshot,
    tasks: { ...snapshot.tasks!, entries: swapped },
    threads: swapped.map((entry) => entry.thread),
  };
  await act(async () => {
    for (const listener of listeners) listener();
  });

  expect(order()).toEqual([
    "Task 0",
    "Task 1",
    "Task 2",
    "Task 4",
    "Task 3",
    "Task 6",
    "Task 5",
    "Task 7",
  ]);
  const after = byThread();
  // Crossing the 3 <-> 4 stagger boundary and 5 <-> 6 must preserve the exact mounted instances.
  expect(after.get(row3Id)).toBe(before.get(row3Id));
  expect(after.get(row4Id)).toBe(before.get(row4Id));
  expect(after.get(row5Id)).toBe(before.get(row5Id));
  expect(after.get(row6Id)).toBe(before.get(row6Id));
  for (const [id, node] of before) {
    expect(after.get(id)).toBe(node);
  }
});

function labelOf(button: Element): string {
  return button.getAttribute("aria-label") ?? button.textContent ?? "";
}

describe("the places to go", () => {
  it("starts a call from the foot, beside Search, wherever this Opensteer takes calls", async () => {
    const none = await panel();
    expect(none.container.querySelector('[aria-label="Talk to Opensteer"]')).toBeNull();
    harness.talk = vi.fn();
    try {
      const { container } = await panel();
      const foot = [...container.querySelectorAll("button")].map(labelOf);
      expect(foot.indexOf("Talk to Opensteer")).toBe(foot.indexOf("Search tasks") - 1);
      act(() => control(container, /^Talk to Opensteer$/u).click());
      expect(harness.talk).toHaveBeenCalledOnce();
    } finally {
      harness.talk = null;
    }
  });
  it("offers voice history only after the first call and opens it explicitly", async () => {
    const first = await panel();
    expect(first.container.textContent).not.toContain("Voice history");
    const { actions: chosen, container } = await panel({ history: true });
    const threadId = (harness.host as MockHostClient).getSnapshot().voiceThreadId;
    expect(chosen.onOpenTask).not.toHaveBeenCalled();
    act(() => control(container, /^Voice history$/u).click());
    expect(chosen.onOpenTask).toHaveBeenCalledExactlyOnceWith("dep_1", threadId, undefined);
  });
  it("keeps previous calls accessible separately from the current Voice history", async () => {
    const { actions: chosen, container } = await panel({ history: "multiple" });
    const { voiceThreadId, personalSettings } = (harness.host as MockHostClient).getSnapshot();
    const previous = personalSettings!.voiceHistories![1]!;
    act(() => control(container, /^Calls from /u).click());
    expect(chosen.onOpenTask).toHaveBeenCalledExactlyOnceWith("dep_1", previous.id, undefined);
    act(() => control(container, /^Voice history$/u).click());
    expect(chosen.onOpenTask).toHaveBeenLastCalledWith("dep_1", voiceThreadId, undefined);
    expect(container.querySelector(`[data-thread="${previous.id}"]`)).toBeNull();
  });
  it("are Tabs and Connected agents, in that order, each opening its own place, with no Tasks beside New task", async () => {
    const { actions: chosen, container } = await panel();
    const places = [...container.querySelectorAll("button")]
      .map((button) => /^(Tasks|Tabs|Connected agents)\b/u.exec(labelOf(button))?.[1])
      .filter((label) => label !== undefined);
    expect(places).toEqual(["Tabs", "Connected agents"]);
    act(() => control(container, /^Tabs\b/u).click());
    expect(chosen.onTabs).toHaveBeenCalledOnce();
    act(() => control(container, /^Connected agents\b/u).click());
    expect(chosen.onAgents).toHaveBeenCalledWith("dep_1");
    // Home is a new task: New task is the way back to it.
    act(() => control(container, /^New task$/u).click());
    expect(chosen.onHome).toHaveBeenCalledOnce();
  });

  it("mark only Tabs while it is in front, nothing on Home, and carry no chevrons", async () => {
    // Connected agents is a sheet over whichever root it was opened from, never the place in front.
    for (const current of ["Tabs", null] as const) {
      const { container } = await panel({ destination: current });
      for (const place of ["Tabs", "Connected agents"])
        expect(
          control(container, new RegExp(`^${place}\\b`, "u")).getAttribute("aria-selected"),
        ).toBe(String(place === current));
    }
    const { container } = await panel();
    expect(container.querySelector('[data-symbol="chevron.right"]')).toBeNull();
  });

  it("are not drawn while no Opensteer is selected", async () => {
    const { container } = await panel({ deploymentId: null });
    expect(container.textContent).not.toMatch(/Tasks|Tabs|agents|New task/u);
  });
});

describe("the Tabs row", () => {
  it("counts the open tabs and opens Tabs, saying nothing of agents while none acts", async () => {
    harness.order = ["tab_a", "tab_b", "tab_c"];
    const { container } = await panel();
    const row = control(container, /^Tabs\b/u);
    expect(row.getAttribute("aria-label")).toBe("Tabs, 3 open");
    expect(row.dataset["hint"]).toBe("Opens Tabs");
    expect(row.textContent).toContain("3");
  });

  it("says how many open tabs an agent is acting in right now", async () => {
    harness.order = ["tab_a", "tab_b", "tab_c"];
    harness.acting = 2;
    const { container } = await panel();
    const row = control(container, /^Tabs\b/u);
    expect(row.getAttribute("aria-label")).toBe("Tabs, 3 open, 2 with agents working");
  });

  it("is the one way to tabs: no tab rows, and no Automations or Apps", async () => {
    harness.order = ["tab_a", "tab_b"];
    const { container } = await panel();
    const words = container.textContent ?? "";
    for (const gone of ["All tabs", "Automations", "Apps"]) expect(words).not.toContain(gone);
    expect(container.querySelectorAll('[data-symbol="square.on.square"]')).toHaveLength(1);
  });

  it("works the same docked beside the screens", async () => {
    harness.order = ["tab_a"];
    harness.acting = 1;
    const { actions: chosen, container } = await panel({
      destination: "Tabs",
      docked: true,
      width: 260,
    });
    const row = control(container, /^Tabs\b/u);
    expect(row.getAttribute("aria-label")).toBe("Tabs, 1 open, 1 with agents working");
    expect(row.getAttribute("aria-selected")).toBe("true");
    act(() => row.click());
    expect(chosen.onTabs).toHaveBeenCalledOnce();
  });
});

describe("the Connected agents row", () => {
  it("says nothing more while every connected agent is quiet", async () => {
    harness.agents = [{ state: "quiet" }, { state: "quiet" }];
    const { container } = await panel();
    const row = control(container, /^Connected agents\b/u);
    expect(row.getAttribute("aria-label")).toBe("Connected agents");
    expect(row.dataset["hint"]).toBe("Opens Connected agents");
    expect(row.querySelector('[data-symbol="agents"]')).not.toBeNull();
  });

  it("says one works while any does", async () => {
    harness.agents = [{ state: "quiet" }, { state: "working" }];
    const { container } = await panel();
    expect(control(container, /^Connected agents\b/u).getAttribute("aria-label")).toBe(
      "Connected agents, working",
    );
  });

  it("says one asks while one does or a sign-in waits, even while another works", async () => {
    harness.agents = [{ state: "working" }, { state: "asking" }];
    const asked = await panel();
    expect(control(asked.container, /^Connected agents\b/u).getAttribute("aria-label")).toBe(
      "Connected agents, asking you something",
    );
    harness.agents = [];
    harness.signIns = [{ id: "sign_1" }];
    const signIn = await panel();
    expect(control(signIn.container, /^Connected agents\b/u).getAttribute("aria-label")).toBe(
      "Connected agents, asking you something",
    );
  });
});

describe("the drawer's head and recent tasks", () => {
  it("has a heading for a screen reader and no count, however much waits", async () => {
    const { container } = await panel({ pending: 3 });
    expect(container.querySelector('[role="heading"]')?.textContent).toBe("Opensteer");
    expect(container.textContent).not.toMatch(/need/iu);
    for (const button of container.querySelectorAll("button"))
      expect(labelOf(button)).not.toMatch(/need you/iu);
  });

  it("starts a new task from its one accent control", async () => {
    const { actions: chosen, container } = await panel();
    act(() => control(container, /^New task$/u).click());
    expect(chosen.onHome).toHaveBeenCalledOnce();
  });

  it("lists the open tasks plainly under Tasks", async () => {
    const { container } = await panel();
    const rows = [...container.querySelectorAll<HTMLElement>("[data-task]")];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.dataset["plain"] === "true")).toBe(true);
    expect(container.textContent).toContain("Tasks");
  });

  it("lists the person's Pinned first, under its own heading, then Tasks", async () => {
    const { container } = await panel({ pinned: true });
    const list = taskList((harness.host as MockHostClient).getSnapshot());
    expect(list.pinned).toHaveLength(1);
    const ids = [...container.querySelectorAll<HTMLElement>("[data-task]")].map(
      (row) => row.dataset["thread"],
    );
    expect(ids).toEqual(list.open.map(({ threadId }) => threadId));
    const text = container.textContent ?? "";
    const [pinned] = listItemRows(list.pinned);
    expect(text.indexOf("Pinned")).toBeLessThan(text.indexOf(pinned!.title));
    expect(text.indexOf(pinned!.title)).toBeLessThan(text.indexOf("Tasks"));
    // Without a pinned task there is no Pinned heading at all.
    const plain = await panel();
    expect(plain.container.textContent).not.toContain("Pinned");
  });

  it("offers Pin or Unpin and Arrange Tasks on each open task, which pin it and open the sheet", async () => {
    const { actions: chosen, container } = await panel({ pinned: true });
    const host = harness.host as MockHostClient;
    const list = taskList(host.getSnapshot());
    const pinnedRow = listItemRows(list.pinned)[0]!;
    const openRow = listItemRows(list.items).find((row) => !row.done)!;
    const menuOf = (threadId: string) =>
      container.querySelector<HTMLElement>(`[data-thread="${threadId}"]`)!.dataset["menu"];
    expect(menuOf(pinnedRow.threadId)).toBe("Unpin,Add to group,Arrange Tasks…");
    expect(menuOf(openRow.threadId)).toBe("Pin,Add to group,Arrange Tasks…,Move down");
    const place = vi.spyOn(host, "placeTask").mockResolvedValue();
    await act(async () => control(container, new RegExp(`^${openRow.title}: Pin$`, "u")).click());
    await vi.waitFor(() =>
      expect(place).toHaveBeenCalledWith(openRow.threadId, { pinned: true, after: null }),
    );
    act(() => control(container, new RegExp(`^${openRow.title}: Arrange Tasks…$`, "u")).click());
    expect(chosen.onArrangeTasks).toHaveBeenCalledWith("dep_1");
  });

  it("lists no connected agent among its tasks, while a task an agent started is one", async () => {
    const { container } = await panel({ agentWork: true });
    const titles = [...container.querySelectorAll("[data-task]")].map(
      (row) => row.textContent ?? "",
    );
    expect(titles).toContain("Summarize my notes");
    const listed = new Set(
      (harness.host as MockHostClient).getSnapshot().threads.map(({ id }) => id),
    );
    // Every row is a task's thread; none is an agent, its ask or its work.
    expect(titles.length).toBeGreaterThan(1);
    for (const name of ["Claude", "Grok", "AgentPay", "ChatGPT", "Shop helper"])
      expect(titles.some((title) => title.includes(name))).toBe(false);
    expect(
      [...container.querySelectorAll<HTMLElement>("[data-task]")].every((row) =>
        listed.has(row.dataset["thread"] ?? ""),
      ),
    ).toBe(true);
  });

  it("keeps Done reachable without a count even before the first task is finished", async () => {
    const { actions: chosen, container } = await panel();
    const done = control(container, /^Done$/u);
    expect(done.textContent).toBe("Done");
    act(() => done.click());
    expect(chosen.onOpenDone).toHaveBeenCalledOnce();
  });

  it("ends Tasks with Scheduled, which opens the tasks set to run on their own", async () => {
    const { actions: chosen, container } = await panel();
    const scheduled = control(container, /^Scheduled$/u);
    const lastTask = [...container.querySelectorAll("[data-task]")].at(-1)!;
    // After the tasks, in the reading order a screen reader follows too.
    expect(
      lastTask.compareDocumentPosition(scheduled) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    act(() => scheduled.click());
    expect(chosen.onOpenScheduled).toHaveBeenCalledOnce();
  });

  it("is read in order: New task, the places and tasks, then the floating controls: Close, Search, the person", async () => {
    const { container } = await panel();
    const labels = [...container.querySelectorAll("button")].map(labelOf);
    const at = (pattern: RegExp) => labels.findIndex((label) => pattern.test(label));
    const firstTask = at(new RegExp(container.querySelector("[data-task]")!.textContent!, "u"));
    const order = [
      at(/^New task$/u),
      at(/^Tabs\b/u),
      at(/^Connected agents\b/u),
      firstTask,
      at(/^Close$/u),
      at(/^Search tasks$/u),
      at(/^Tim Jang$/u),
    ];
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("closing the drawer", () => {
  it("closes from its Close", async () => {
    const { actions: chosen, container } = await panel();
    act(() => control(container, /^Close$/u).click());
    expect(chosen.close).toHaveBeenCalledOnce();
  });

  it("closes from a tap on its empty ground, while a row's press still opens its task", async () => {
    const { actions: chosen, container } = await panel();
    const task = container.querySelector<HTMLElement>("[data-task]")!;
    act(() => task.click());
    expect(chosen.onOpenTask).toHaveBeenCalledWith("dep_1", expect.any(String), undefined);
    act(() => control(container, /^Tabs\b/u).click());
    expect(chosen.close).not.toHaveBeenCalled();
    const recent = [...container.querySelectorAll("span")].find(
      (span) => span.textContent === "Tasks",
    )!;
    act(() => recent.click());
    expect(chosen.close).toHaveBeenCalledOnce();
  });

  it("has nothing to close docked beside the screens", async () => {
    const { actions: chosen, container } = await panel({ docked: true, width: 260 });
    expect(container.querySelector('[aria-label="Close"]')).toBeNull();
    const recent = [...container.querySelectorAll("span")].find(
      (span) => span.textContent === "Tasks",
    )!;
    act(() => recent.click());
    expect(chosen.close).not.toHaveBeenCalled();
  });
});

describe("the foot", () => {
  it("shows the person as their face alone, opening Account", async () => {
    const { actions: chosen, container } = await panel({ destination: "Deployment" });
    const person = control(container, /^Tim Jang$/u);
    expect(person.getAttribute("aria-selected")).toBe("true");
    expect(person.dataset["hint"]).toBe("Opens Account");
    expect(person.querySelector('[data-avatar="TJ"]')).not.toBeNull();
    expect(person.querySelector("[data-status-dot]")).toBeNull();
    // No name, computer, status word or gear beside it.
    for (const words of ["Tim Jang", "Studio Mac", "Connected"])
      expect(container.textContent?.replace("Connected agents", "")).not.toContain(words);
    expect(container.querySelector('[data-symbol="gearshape"]')).toBeNull();
    act(() => person.click());
    expect(chosen.onDeployment).toHaveBeenCalledOnce();
    expect(chosen.onSettings).not.toHaveBeenCalled();

    const elsewhere = await panel();
    expect(control(elsewhere.container, /^Tim Jang$/u).getAttribute("aria-selected")).toBe("false");
  });

  it("marks the face only when something is wrong, and says what in words", async () => {
    for (const [status, words, tone] of [
      ["unavailable", "Asleep", "muted"],
      ["offline", "Offline", "muted"],
      ["needs-sign-in", "Sign in again", "amber"],
    ] as const) {
      const { container } = await panel({ status });
      const person = control(container, new RegExp(`^Tim Jang, ${words}$`, "u"));
      expect(person.querySelector("[data-status-dot]")?.getAttribute("data-status-dot")).toBe(tone);
      expect(container.textContent?.replace("Connected agents", "")).not.toContain(words);
    }
  });

  it("holds Search and the person in one glass capsule at the foot, and keeps New task labelled above Tabs", async () => {
    const { actions: chosen, container } = await panel();
    const capsule = [...container.querySelectorAll("[data-glass]")].find(
      (glass) => glass.querySelector('[aria-label="Search tasks"]') !== null,
    )!;
    expect([...capsule.querySelectorAll("button")].map(labelOf)).toEqual([
      "Search tasks",
      "Tim Jang",
    ]);
    expect(control(container, /^New task$/u).textContent).toBe("New task");
    act(() => control(container, /^Search tasks$/u).click());
    expect(chosen.onSearch).toHaveBeenCalledOnce();
    act(() => control(container, /^New task$/u).click());
    expect(chosen.onHome).toHaveBeenCalledOnce();
    // Above Tabs, New task has the row to itself and keeps its words even in a narrow column.
    const narrow = await panel({ docked: true, width: 260 });
    expect(control(narrow.container, /^New task$/u).textContent).toBe("New task");
  });

  it("opens Settings, and nothing else, when no Opensteer is selected", async () => {
    const { actions: chosen, container } = await panel({ deploymentId: null });
    act(() => control(container, /^Settings$/u).click());
    expect(chosen.onSettings).toHaveBeenCalledOnce();
    expect(chosen.onDeployment).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("Tim Jang");
    expect([...container.querySelectorAll("button")].map(labelOf)).toEqual(["Close", "Settings"]);
  });
});

describe("task groups", () => {
  const start = async () => {
    const host = new MockHostClient({ latencyMs: 0 });
    await host.load();
    return host;
  };
  const typeName = (node: HTMLElement, text: string) =>
    act(() => {
      const field = node.querySelector("input")!;
      expect(field.maxLength).toBe(80);
      field.value = text;
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const press = (node: HTMLElement, label: RegExp) =>
    act(async () => {
      control(node, label).click();
    });
  /** Opens a "…" menu and takes one of its choices. */
  const choose = async (node: HTMLElement, menu: RegExp, choice: string) => {
    await press(node, menu);
    await act(async () => node.querySelector<HTMLElement>(`[data-choice="${choice}"]`)!.click());
  };
  it("steps past groups as a unit and limits task actions to their own section", async () => {
    const host = await start();
    const [first, second, third] = taskList(host.getSnapshot()).open.filter((row) => !row.done);
    const id = await host.createTaskGroup("Sales", second!.threadId);
    await host.placeTask(third!.threadId, { pinned: false, groupId: id, after: second!.threadId });
    const { container } = await panel({ host });
    const menu = (row: { threadId: string }) =>
      container.querySelector<HTMLElement>(`[data-thread="${row.threadId}"]`)!;
    const click = async (row: { threadId: string }, label: string) => {
      const option = [...container.querySelectorAll("button")].find(
        (btn) => btn.getAttribute("aria-label") === menu(row).textContent + ": " + label,
      );
      expect(option).toBeDefined();
      await act(async () => option!.click());
    };
    expect(menu(second!).dataset["menu"]).not.toContain("Move up");
    expect(menu(third!).dataset["menu"]).not.toContain("Move down");
    await click(first!, "Move down");
    await act(async () =>
      vi.waitFor(() =>
        expect(
          taskList(host.getSnapshot())
            .items.slice(0, 2)
            .map((item) => item.id),
        ).toEqual([id, first!.threadId]),
      ),
    );
    await click(third!, "Move up");
    await act(async () =>
      vi.waitFor(() =>
        expect(taskList(host.getSnapshot()).groups[0]!.rows.map((row) => row.threadId)).toEqual([
          third!.threadId,
          second!.threadId,
        ]),
      ),
    );
    expect(menu(third!).dataset["menu"]).not.toContain("Move up");
  });

  it("makes the first group from Tasks, renames, starts in it, moves and confirms deletion", async () => {
    const host = await start();
    const { container, actions } = await panel({ host });
    await choose(container, /^Task list options$/, "create");
    typeName(container, "  ");
    expect(control(container, /^Create$/).disabled).toBe(true);
    typeName(container, "  Sales  ");
    await press(container, /^Create$/);
    await act(async () =>
      vi.waitFor(() => expect(host.getSnapshot().taskGroups?.[0]?.name).toBe("Sales")),
    );
    const id = host.getSnapshot().taskGroups![0]!.id;
    expect(container.textContent).toContain("No open tasks");
    await choose(container, /^More actions for Sales$/, "arrange");
    expect(actions.onArrangeTasks).toHaveBeenCalledWith("dep_1");
    await choose(container, /^More actions for Sales$/, "new");
    expect(actions.onNewTaskInGroup).toHaveBeenLastCalledWith(id);
    await choose(container, /^More actions for Sales$/, "rename");
    typeName(container, "Hiring");
    await press(container, /^Save$/);
    await act(async () =>
      vi.waitFor(() => expect(host.getSnapshot().taskGroups?.[0]?.name).toBe("Hiring")),
    );
    // Atop the list it goes no higher; a step down passes the task below it.
    await press(container, /^More actions for Hiring$/);
    expect(container.querySelector('[data-choice="up"]')).toBeNull();
    await press(container, /^Move down$/);
    await act(async () =>
      vi.waitFor(() =>
        expect(
          taskList(host.getSnapshot())
            .items.map((item) => item.kind)
            .slice(0, 2),
        ).toEqual(["task", "group"]),
      ),
    );
    // A new group goes atop the list, above it.
    await act(async () => {
      await host.createTaskGroup("Sales");
    });
    expect(taskList(host.getSnapshot()).items[0]).toMatchObject({ kind: "group" });
    expect(host.getSnapshot().taskGroups?.[1]?.id).toBe(id);
    const tasks = taskList(host.getSnapshot())
      .open.filter((row) => !row.done)
      .slice(0, 2);
    await act(async () => {
      for (const task of tasks)
        await host.placeTask(task.threadId, { pinned: false, groupId: id, after: null });
    });
    await choose(container, /^More actions for Hiring$/, "delete");
    expect(harness.alert).toHaveBeenCalledWith(
      "Delete “Hiring”?",
      taskGroupDeletion({ pinned: false }),
      expect.any(Array),
    );
    expect(host.getSnapshot().taskGroups).toHaveLength(2);
    const button = harness.alert.mock.calls.at(-1)![2][1];
    expect(button).toMatchObject({ text: "Delete group", style: "destructive" });
    await act(async () => {
      button.onPress();
      await vi.waitFor(() => expect(host.getSnapshot().taskGroups).toHaveLength(1));
    });
    expect(
      taskList(host.getSnapshot())
        .open.filter((row) => !row.groupId)
        .map((row) => row.threadId),
    ).toEqual(expect.arrayContaining(tasks.map((row) => row.threadId)));
  });

  it("pins a whole group among pinned tasks, and takes it and its tasks back to the top of Tasks", async () => {
    const host = await start();
    const [first, second, third] = taskList(host.getSnapshot()).open.filter((row) => !row.done);
    const id = await host.createTaskGroup("Sales", first!.threadId);
    await host.placeTask(second!.threadId, { pinned: false, groupId: id, after: first!.threadId });
    await host.placeTask(third!.threadId, { pinned: true, after: null });
    const { container } = await panel({ host });
    const place = (title: string) => container.textContent!.indexOf(title);
    const pinnedIds = () => taskList(host.getSnapshot()).pinned.map((item) => item.id);
    expect(place("Tasks")).toBeLessThan(place("Sales"));

    await choose(container, /^More actions for Sales$/, "pin");
    await act(async () => vi.waitFor(() => expect(pinnedIds()).toEqual([id, third!.threadId])));
    const drawn = ["Pinned", "Sales", first!.title, second!.title, third!.title, "Tasks"];
    expect(drawn.filter((words) => place(words) < 0)).toEqual([]);
    expect([...drawn].sort((a, b) => place(a) - place(b))).toEqual(drawn);
    expect(container.querySelector('[data-choice="pin"]')).toBeNull();
    // Its tasks are in it, not pinned: each is offered its own Pin.
    const menu = container.querySelector<HTMLElement>(`[data-thread="${first!.threadId}"]`)!;
    expect(menu.dataset["menu"]).toMatch(/^Pin,/);
    expect(menu.dataset["branch"]).toBe("middle");

    // It steps past the pinned task, and folds, where it stands.
    await choose(container, /^More actions for Sales$/, "down");
    await act(async () => vi.waitFor(() => expect(pinnedIds()).toEqual([third!.threadId, id])));
    await press(container, /^Sales, 2 tasks/);
    expect(place(first!.title)).toBe(-1);
    expect(place("Sales")).toBeLessThan(place("Tasks"));
    await press(container, /^Sales, 2 tasks/);

    // A task removed from it goes atop Tasks: its person pinned the group.
    await press(container, new RegExp(`^${second!.title}: Move to group$`));
    await press(container, /^Remove from group$/);
    await act(async () =>
      vi.waitFor(() => expect(taskList(host.getSnapshot()).items[0]!.id).toBe(second!.threadId)),
    );
    await choose(container, /^More actions for Sales$/, "delete");
    expect(harness.alert).toHaveBeenLastCalledWith(
      "Delete “Sales”?",
      taskGroupDeletion({ pinned: true }),
      expect.any(Array),
    );

    await choose(container, /^More actions for Sales$/, "unpin");
    await act(async () => vi.waitFor(() => expect(pinnedIds()).toEqual([third!.threadId])));
    expect(taskList(host.getSnapshot()).items[0]).toMatchObject({
      id,
      group: { pinned: false, rows: [{ threadId: first!.threadId }] },
    });
  });

  it("keeps every other task visible once when a collapsed group's tasks return to the root", async () => {
    const host = await start();
    const { container } = await panel({ host });
    const visible = () =>
      [...container.querySelectorAll<HTMLElement>("[data-task]")].map(
        (row) => row.dataset["thread"]!,
      );
    const original = visible();
    const [first, second, third] = taskList(host.getSnapshot()).open.filter((row) => !row.done);
    const sales = await act(async () => {
      const id = await host.createTaskGroup("Sales", first!.threadId);
      await host.placeTask(second!.threadId, { pinned: false, groupId: id, after: null });
      await host.placeTask(third!.threadId, { pinned: true, after: null });
      return id;
    });
    expect(visible()[0]).toBe(third!.threadId);
    expect(visible().sort()).toEqual([...original].sort());
    await press(container, /^Sales, 2 tasks/);
    const outside = original.filter((id) => id !== first!.threadId && id !== second!.threadId);
    expect(visible().sort()).toEqual(outside.sort());
    await act(async () => {
      await host.placeTask(first!.threadId, { pinned: false, groupId: null, after: null });
    });
    expect(visible().sort()).toEqual([...outside, first!.threadId].sort());
    await act(async () => {
      await host.deleteTaskGroup(sales);
    });
    expect(container.querySelector('[aria-label="More actions for Sales"]')).toBeNull();
    expect(visible().sort()).toEqual(original.sort());
  });

  it("moves from a task, checks its group, creates another group and moves back out", async () => {
    const host = await start();
    const sales = await host.createTaskGroup("Sales");
    const task = taskList(host.getSnapshot()).open.find((row) => !row.done)!;
    const { container } = await panel({ host });
    // Its menu's words follow the task in and out of a group, as what they offer does.
    const add = () => press(container, new RegExp(`^${task.title}: Add to group$`));
    const move = () => press(container, new RegExp(`^${task.title}: Move to group$`));
    const placed = async (name: string | null) =>
      act(async () =>
        vi.waitFor(() => {
          const row = taskList(host.getSnapshot()).open.find(
            (row) => row.threadId === task.threadId,
          )!;
          expect(
            host.getSnapshot().taskGroups?.find((group) => group.id === row.groupId)?.name ?? null,
          ).toBe(name);
          expect(host.getSnapshot().taskPlacements).toBeUndefined();
        }),
      );
    await add();
    expect(controls(container)).not.toContain("Remove from group");
    await press(container, /^Sales$/);
    await placed("Sales");
    await move();
    expect(control(container, /^Sales$/).getAttribute("aria-checked")).toBe("true");
    await press(container, /^New group…$/);
    typeName(container, "Hiring");
    await press(container, /^Create$/);
    await placed("Hiring");
    await move();
    await press(container, /^New group…$/);
    typeName(container, " sALes ");
    await press(container, /^Create$/);
    await placed("Sales");
    expect(host.getSnapshot().taskGroups?.[0]?.id).toBe(sales);
    expect(host.getSnapshot().taskGroups).toHaveLength(2);
    await move();
    await press(container, /^Remove from group$/);
    await placed(null);
    // A move that fails says so in the move list, and not on the name form after it.
    const failing = vi.spyOn(host, "placeTask").mockRejectedValueOnce(new Error("offline"));
    await add();
    await press(container, /^Sales$/);
    await act(async () =>
      vi.waitFor(() =>
        expect(container.textContent).toContain("Couldn't confirm this task moved."),
      ),
    );
    await press(container, /^New group…$/);
    expect(failing).toHaveBeenCalledOnce();
    expect(container.textContent).not.toContain("Couldn't confirm this task moved.");
  });

  it("offers no group for a task until the groups are read, which say whether it is in one", async () => {
    const host = await start();
    const task = taskList(host.getSnapshot()).open.find((row) => !row.done)!;
    await host.createTaskGroup("Sales", task.threadId);
    const read = host.getSnapshot.bind(host);
    const unread = { ...read(), taskGroups: null };
    const snapshot = vi.spyOn(host, "getSnapshot").mockReturnValue(unread);
    const { container } = await panel({ host });
    const offers = () => controls(container).filter((name) => name.endsWith(" to group"));
    expect(controls(container).some((name) => name.startsWith(task.title))).toBe(true);
    expect(offers()).toEqual([]);
    snapshot.mockRestore();
    await act(async () => host.createTaskGroup("Hiring"));
    expect(offers()).toContain(`${task.title}: Move to group`);
    await press(container, new RegExp(`^${task.title}: Move to group$`));
    expect(controls(container)).toContain("Remove from group");
  });

  it("keeps the move sheet's words while its move is made, though the list shows it at once", async () => {
    const host = await start();
    const [task, other] = taskList(host.getSnapshot()).open.filter((row) => !row.done);
    // First of several before and after, so nothing but its group changes in its row's menu.
    await host.createTaskGroup("Sales", other!.threadId);
    const { container } = await panel({ host });
    const place = host.placeTask.bind(host);
    let answer!: () => void;
    vi.spyOn(host, "placeTask").mockImplementationOnce(async (...input) => {
      await place(...input);
      await new Promise<void>((resolve) => (answer = resolve));
    });
    await press(container, new RegExp(`^${task!.title}: Add to group$`));
    await press(container, /^Sales$/);
    await act(async () => vi.waitFor(() => expect(answer).toBeDefined()));
    // The row behind it is in the group already; the sheet offers what it did.
    expect(controls(container)).toContain(`${task!.title}: Move to group`);
    expect(controls(container)).toContain("New group…");
    expect(controls(container)).not.toContain("Remove from group");
    await act(async () => answer());
    await act(async () =>
      vi.waitFor(() => expect(controls(container)).not.toContain("New group…")),
    );
  });

  it("brings a new group into view once the list has drawn it, and only when out of it", async () => {
    const host = await start();
    const { container } = await panel({ host });
    const drawn: { shown: boolean; y: number }[] = [];
    harness.scrollTo.mockReset().mockImplementation(({ y }: { y: number }) => {
      drawn.push({ shown: container.textContent!.includes("Sales"), y });
    });
    // Scrolled far down the list, the new group stands above what is shown.
    harness.viewport = { top: 1000, bottom: 1600 };
    await choose(container, /^Task list options$/, "create");
    typeName(container, "Sales");
    await press(container, /^Create$/);
    await act(async () => vi.waitFor(() => expect(drawn).toHaveLength(1)));
    expect(drawn[0]!.shown).toBe(true);
    expect(drawn[0]!.y).toBeLessThan(0);
    // In view, the list stays where it is.
    harness.viewport = { top: -100, bottom: 5000 };
    await choose(container, /^Task list options$/, "create");
    typeName(container, "Hiring");
    await press(container, /^Create$/);
    await act(async () => vi.waitFor(() => expect(container.textContent).toContain("Hiring")));
    expect(drawn).toHaveLength(1);
  });

  it("folds the entire group, marking the current task and reporting hidden activity", async () => {
    const host = await start();
    const id = await host.createTaskGroup("Sales");
    const tasks = taskList(host.getSnapshot())
      .open.filter((row) => !row.done)
      .slice(0, 2);
    for (const task of tasks)
      await host.placeTask(task.threadId, { groupId: id, pinned: false, after: null });
    const snapshot = host.getSnapshot();
    const ask = (entry: (typeof snapshot.activeTasks)[number]) =>
      entry.thread.id === tasks[1]!.threadId
        ? { ...entry, thread: { ...entry.thread, pendingRequests: 1 } }
        : entry;
    vi.spyOn(host, "getSnapshot").mockReturnValue({
      ...snapshot,
      activeTasks: snapshot.activeTasks.map(ask),
      tasks: {
        ...snapshot.tasks!,
        entries: snapshot.tasks!.entries.map(ask),
        window: { ...snapshot.tasks!.window, hasMore: true },
      },
    });
    const { container, actions } = await panel({ host, selected: tasks[0]!.threadId });
    const header = control(container, /^Sales, 2\+ tasks/);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    await press(container, /^Sales, 2\+ tasks/);
    const closed = control(container, /^Sales, 2\+ tasks/);
    expect(closed.getAttribute("aria-label")).toBe(
      "Sales, 2+ tasks, 2 asking, contains current task",
    );
    expect(container.querySelector('[aria-label="New task in Sales"]')).toBeNull();
    expect(container.querySelector('[aria-label="More actions for Sales"]')).toBeNull();
    expect(closed.textContent).toContain("2+");
    act(() => void closed.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    act(() => container.querySelector<HTMLButtonElement>('[data-choice="new"]')!.click());
    expect(actions.onNewTaskInGroup).toHaveBeenCalledWith(id);
    expect(closed.querySelector('[data-mark="asking"]')).not.toBeNull();
    expect(closed.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(`[data-thread="${tasks[0]!.threadId}"]`)).toBeNull();
    expect(container.querySelector(`[data-thread="${tasks[1]!.threadId}"]`)).toBeNull();
    await press(container, /^Sales, 2\+ tasks/);
    expect(container.querySelector('[aria-label="New task in Sales"]')).toBeNull();
    expect(container.querySelector(`[data-thread="${tasks[0]!.threadId}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-thread="${tasks[1]!.threadId}"]`)).not.toBeNull();
    expect(container.querySelector('[aria-label="More actions for Sales"]')).not.toBeNull();
    expect(
      [...container.querySelectorAll('[data-active-group="true"]')].map((row) =>
        row.getAttribute("data-branch"),
      ),
    ).toEqual(["middle", "last"]);
  });
});

it.each(["working", "unread"] as const)("shows the %s mark on a collapsed group", async (mark) => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  const groupId = await host.createTaskGroup("Sales");
  const first = taskList(host.getSnapshot()).open.find(
    (row) => row.tone === (mark === "working" ? "working" : "finished"),
  )!;
  await host.placeTask(first.threadId, { groupId, pinned: false, after: null });
  const snapshot = host.getSnapshot();
  const news = (entry: (typeof snapshot.activeTasks)[number]) =>
    entry.thread.id === first.threadId
      ? { ...entry, thread: { ...entry.thread, latestRunCompletedAt: "2099-01-01T00:00:00Z" } }
      : entry;
  vi.spyOn(host, "getSnapshot").mockReturnValue({
    ...snapshot,
    activeTasks: snapshot.activeTasks.map(news),
    tasks: { ...snapshot.tasks!, entries: snapshot.tasks!.entries.map(news) },
  });
  const { container } = await panel({ host });
  act(() => control(container, /^Sales, 1 task/).click());
  const closed = control(container, new RegExp(`^Sales, 1 task,.* ${mark}`));
  expect(closed.querySelector(`[data-mark="${mark}"]`)).not.toBeNull();
});
