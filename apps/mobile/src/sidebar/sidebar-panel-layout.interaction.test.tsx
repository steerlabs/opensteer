// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import { managerWords, taskList } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { layoutTextSizes } from "../../test-support/layout-phones.js";
import { touchTarget } from "../theme.js";
import { plainTaskTextInset } from "../threads/task-row.js";
import {
  inside,
  layout,
  layoutWindow,
  overlaps,
  textElement,
  textFaults,
  type Rect,
} from "../../test-support/yoga-frames.js";

/*
 * The drawer laid out by React Native's own layout engine, across the whole window of a 4.7-, 6.1-
 * and 6.7-inch phone and over iPhone Duo's screen beside its vertical bar, and docked as a column
 * at its narrowest and widest, at the default and the largest text size. What can go wrong: New
 * task or a place's large label is cut or breaks inside a word; Close covers New task or a place;
 * New task's glyph, the places' glyphs, "Tasks" and the rows start on different lines; Close and
 * the capsule end on different lines; New task sits below Tabs or overlaps it; controls shrink
 * below a touch target or sit in the home indicator's zone; beside the vertical bar the floating
 * controls leave its column or the list runs into it.
 */

const geometry = vi.hoisted(() => ({
  away: null as number | null,
  collapsed: new Set<string>(),
  band: null as {
    readonly inBand: boolean;
    readonly left: number;
    readonly right: number;
    readonly rowTop: number;
    readonly under: number;
  } | null,
  clearance: { bottom: 0, left: 0, right: 0, top: 0 },
  host: null as unknown,
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
}));

vi.mock("../ui/pop-up.js", () => ({
  usePopUps: () => ({}),
  useReportFailure: () => () => () => undefined,
}));
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  const native = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    ...native,
    AccessibilityInfo: { ...native.AccessibilityInfo, sendAccessibilityEvent: () => undefined },
    RefreshControl: () => createElement("div"),
  };
});
vi.mock("react-native-reanimated", async () => ({
  ...(await import("../../test-support/yoga-frames.js")).layoutReanimated,
  Extrapolation: { CLAMP: "clamp" },
  interpolate: () => 1,
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Light: "light" },
  impactAsync: async () => undefined,
  selectionAsync: async () => undefined,
}));
vi.mock(
  "../../modules/context-menu/index.js",
  () => import("../../test-support/context-menu-mock.js"),
);
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock("../ui/symbol.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { name: string; size?: number }) => (
      <View
        style={{ height: props.size ?? 17, width: props.size ?? 17 }}
        testID={`symbol:${props.name}`}
      />
    ),
  };
});
vi.mock("../ui/glass.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    GlassSurface: (props: { children?: ReactNode; style?: unknown }) => (
      <View style={props.style} testID="glass">
        {props.children}
      </View>
    ),
  };
});
vi.mock("../account/person-avatar.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    PersonAvatar: (props: { size: number }) => (
      <View style={{ height: props.size, width: props.size }} />
    ),
  };
});
vi.mock("../ui/agent-orb.js", () => ({ AgentOrb: () => null }));
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => null }));
vi.mock("../ui/mark-picker.js", () => ({ TaskIconPicker: () => null }));
vi.mock("../ui/task-mark.js", async () => {
  const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    ContactAvatar: ({ size }: { size: number }) => (
      <View style={{ height: size, width: size }} testID="contact" />
    ),
    TaskMark: () => null,
  };
});
vi.mock("../screens/external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null, RowSubtitle: () => null }));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => geometry.insets,
  usePaneClearance: () => geometry.clearance,
  useTopBand: () =>
    geometry.band ?? {
      inBand: false,
      left: geometry.insets.left,
      right: geometry.insets.right,
      rowTop: geometry.insets.top,
      under: geometry.insets.top,
    },
}));
vi.mock("../ui/retained-scroll.js", () => ({
  useRetainedScroll: () => ({ onContentSizeChange: () => undefined, ref: null }),
}));
// Scrolled past the chats when a test says so: nothing scrolls here.
vi.mock("./stay-in-view.js", async (load) => {
  const real = await load<typeof import("./stay-in-view.js")>();
  return {
    ...real,
    useStayInView: (...input: Parameters<typeof real.useStayInView>) => ({
      ...real.useStayInView(...input),
      away: geometry.away,
    }),
  };
});
vi.mock("../threads/use-task-origins.js", () => ({ useTaskOrigins: () => new Map() }));
vi.mock("../ui/mobile-client-context.js", () => {
  const rows = [
    {
      deploymentId: "dep_1",
      kindLabel: "Computer",
      name: "Studio Mac",
      signIn: null,
      status: "connected",
    },
  ];
  const quiet = { getSnapshot: () => null, subscribe: () => () => undefined };
  const client = {
    drafts: {
      readDraftSummary: () => ({ threadIds: new Set() }),
      subscribeSummary: () => () => undefined,
      getSummaryVersion: () => 0,
    },
    collapsedTaskGroups: { ...quiet, getSnapshot: () => geometry.collapsed },
    quietSeen: quiet,
  };
  return {
    useHostUserId: () => "usr_1",
    useMobileClient: () => client,
    useMobileSelector: (select: (snapshot: unknown) => unknown) =>
      select({
        account: { account: null },
        rows,
        selection: { deploymentId: "dep_1", hostClient: geometry.host },
      }),
    useSelectedHostClient: () => null,
  };
});
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  useConnectedAgentsNow: () => [{ state: "asking" }],
  useAgentSignIns: () => [],
  useTabStrip: () => ({ ordered: ["tab_a", "tab_b", "tab_c"] }),
  useTabsSyncing: () => false,
}));
vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  placeByKey: () => ({ occupants: [{ acting: true, threadId: "thr_a" }] }),
}));

const { SidebarPanel } = await import("./sidebar-panel.js");
const { I18nManager, View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  geometry.away = null;
  layoutWindow.fontScale = 1;
  I18nManager.isRTL = false;
});

interface Stage {
  readonly name: string;
  readonly docked: boolean;
  /** Beside iPhone Duo's vertical bar. */
  readonly rail?: boolean;
  readonly rtl?: boolean;
  readonly window: { readonly height: number; readonly width: number };
  /** The panel's width, as the shell gives it. */
  readonly width: number;
  readonly insets: { bottom: number; left: number; right: number; top: number };
}

/*
 * The shell gives the drawer the whole window; over iPhone Duo's screen the vertical bar's column
 * is the drawer's own right or left edge, 84 points of it.
 */
const stages: readonly Stage[] = [
  {
    name: "the drawer on the smallest phone",
    docked: false,
    window: { height: 568, width: 320 },
    width: 320,
    insets: { bottom: 0, left: 0, right: 0, top: 20 },
  },
  {
    name: "the drawer on a 4.7-inch phone",
    docked: false,
    window: { height: 667, width: 375 },
    width: 375,
    insets: { bottom: 0, left: 0, right: 0, top: 20 },
  },
  {
    name: "the drawer on a 6.1-inch phone",
    docked: false,
    window: { height: 852, width: 393 },
    width: 393,
    insets: { bottom: 34, left: 0, right: 0, top: 59 },
  },
  {
    name: "the drawer on a 6.1-inch phone in RTL",
    docked: false,
    rtl: true,
    window: { height: 852, width: 393 },
    width: 393,
    insets: { bottom: 34, left: 0, right: 0, top: 59 },
  },
  {
    name: "the drawer on a 6.7-inch phone",
    docked: false,
    window: { height: 932, width: 430 },
    width: 430,
    insets: { bottom: 34, left: 0, right: 0, top: 59 },
  },
  {
    name: "the drawer in landscape with side safe-area insets",
    docked: false,
    window: { height: 393, width: 852 },
    width: 852,
    insets: { bottom: 21, left: 59, right: 59, top: 0 },
  },
  {
    name: "the drawer over iPhone Duo's screen",
    docked: false,
    rail: true,
    window: { height: 678, width: 466 },
    width: 466,
    insets: { bottom: 20, left: 0, right: 84, top: 0 },
  },
  {
    name: "the drawer over iPhone Duo's screen with its vertical bar on the left",
    docked: false,
    rail: true,
    window: { height: 678, width: 466 },
    width: 466,
    insets: { bottom: 20, left: 84, right: 0, top: 0 },
  },
  {
    name: "the narrowest docked column",
    docked: true,
    window: { height: 744, width: 1133 },
    width: 260,
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
  },
  {
    name: "the widest docked column",
    docked: true,
    window: { height: 744, width: 1133 },
    width: 320,
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
  },
];

function host(
  groupName?: string,
  collapsed = false,
  populated = false,
  texts = false,
): MockHostClient {
  const client = new MockHostClient({ latencyMs: 0 });
  const base = client.getSnapshot();
  const id = createId("taskGroup");
  const members = new Set(
    populated
      ? taskList(base)
          .open.slice(0, 2)
          .map((row) => row.threadId)
      : [],
  );
  // Whoever they text is called what the offer says, so both are found and measured alike.
  const chat = texts
    ? taskList(base).open.findLast(({ tone }) => tone === "finished")!.threadId
    : null;
  const place = (entry: (typeof base.activeTasks)[number]) =>
    members.has(entry.thread.id)
      ? { ...entry, thread: { ...entry.thread, groupId: id } }
      : entry.thread.id === chat
        ? { ...entry, thread: { ...entry.thread, chat: true, title: managerWords.name } }
        : entry;
  geometry.collapsed = new Set(collapsed ? [id] : []);
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...base,
    activeTasks: base.activeTasks.map(place),
    threads: base.threads.map((thread) =>
      thread.id === chat ? { ...thread, chat: true, title: managerWords.name } : thread,
    ),
    tasks: base.tasks ? { ...base.tasks, entries: base.tasks.entries.map(place) } : null,
    taskGroups: groupName ? [{ id, name: groupName, orderKey: "8".repeat(32) }] : [],
    ownerProfile: { accountBacked: true, name: "Alexandra Montgomery-Whitfield", version: "1" },
    session: "authenticated",
  });
  vi.spyOn(client, "placeActivity").mockReturnValue([]);
  return client;
}

async function draw(
  stage: Stage,
  fontScale: number,
  options: {
    readonly deploymentId?: string | null;
    readonly groupName?: string;
    readonly collapsed?: boolean;
    readonly populated?: boolean;
    readonly texts?: boolean;
  } = {},
) {
  geometry.insets = stage.insets;
  geometry.host =
    options.deploymentId === null
      ? null
      : host(options.groupName, options.collapsed, options.populated, options.texts);
  I18nManager.isRTL = stage.rtl === true;
  Object.assign(layoutWindow, stage.window, { fontScale });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const noop = () => undefined;
  await act(async () =>
    root.render(
      <View style={{ height: stage.window.height, width: stage.width }}>
        <SidebarPanel
          actions={{
            close: noop,
            onAgents: noop,
            onDeployment: noop,
            onHome: noop,
            onNewTaskInGroup: noop,
            onOpenDone: noop,
            onOpenLayoutPage: noop,
            onOpenScheduled: noop,
            onOpenQuietlyMoved: noop,
            onArrangeTasks: noop,
            onOpenTask: noop,
            onSearch: noop,
            onSetUpManager: noop,
            onSettings: noop,
            onTabs: noop,
          }}
          deploymentId={options.deploymentId === undefined ? "dep_1" : options.deploymentId}
          destination="Tabs"
          docked={stage.docked}
          rail={stage.rail === true}
          scroll={{ offset: 0 }}
          selectedThreadId={null}
          shelves={{ list: null }}
          viewed={{ current: null }}
          viewedThreadId={null}
          visible
          width={stage.width}
        />
      </View>,
    ),
  );
  const frames = await layout(container, stage.window);
  expect(frames.settled, "the layout never comes to rest").toBe(true);
  return { container, frames };
}

function labelled(container: Element, pattern: RegExp): Element {
  const found = [...container.querySelectorAll("[aria-label]")].filter((element) =>
    pattern.test(element.getAttribute("aria-label") ?? ""),
  );
  if (found.length !== 1) throw new Error(`${found.length} elements named ${pattern}`);
  return found[0]!;
}

function glyph(place: Element): Element {
  const row = place.closest('[role="button"]');
  const mark = row?.querySelector('[data-testid^="symbol:"]');
  if (!mark) throw new Error(`No glyph beside ${place.textContent ?? ""}`);
  return mark;
}

/** The glass capsule at the foot: the one that holds Search, or Settings without a Home. */
function capsuleOf(container: Element): Element {
  const found = [...container.querySelectorAll('[data-testid="glass"]')].filter(
    (glass) =>
      glass.querySelector('[aria-label="Search tasks"]') !== null ||
      glass.querySelector('[aria-label="Settings"]') !== null,
  );
  if (found.length !== 1) throw new Error(`${found.length} capsules`);
  return found[0]!;
}

describe("the drawer's layout", () => {
  for (const stage of stages)
    for (const scale of layoutTextSizes)
      it(`stands the offer of a manager among the places on ${stage.name} at text size ${scale}`, async () => {
        const { container, frames } = await draw(stage, scale);
        const edge = (element: Element) => {
          const box = frames.frame(element);
          return stage.rtl ? box.x + box.width : box.x;
        };
        const chat = labelled(container, /^Personal manager/);
        const tabs = textElement(container, "Tabs");
        expect(edge(chat.querySelector('[data-testid="contact"]')!)).toBe(edge(glyph(tabs)));
        expect(edge(textElement(chat, "Personal manager"))).toBe(edge(tabs));
        if (scale === 1) expect(frames.cut(textElement(chat, "Personal manager"))).toBe(false);
        expect(frames.frame(chat).height).toBeGreaterThanOrEqual(touchTarget);
      });

  for (const stage of stages)
    for (const scale of layoutTextSizes)
      it(`stands a chat at the head of a scrolled list, clear of Close, on ${stage.name} at text size ${scale}`, async () => {
        const rest = await draw(stage, scale, { texts: true });
        const newTask = rest.frames.frame(labelled(rest.container, /^New task$/));
        const tab = labelled(rest.container, /^Tabs/);
        geometry.away = rest.frames.frame(labelled(rest.container, /^Personal manager/)).height;
        const { container, frames } = await draw(stage, scale, { texts: true });
        const row = labelled(container, /^Personal manager/);
        const box = frames.frame(row);
        // In New task's place; the list keeps its place for it open.
        expect(box).toMatchObject({ width: newTask.width, x: newTask.x, y: newTask.y });
        // Beside Close, the largest text leaves the narrowest phones no room for all of its name.
        if (scale === 1) expect(frames.cut(textElement(row, "Personal manager"))).toBe(false);
        if (!stage.docked)
          expect(overlaps(box, frames.frame(labelled(container, /^Close$/)))).toBe(false);
        expect(frames.frame(labelled(container, /^Tabs/)).y).toBe(rest.frames.frame(tab).y);
        // Yoga rounds a fractional height at each edge when text is scaled.
        const tasks = rest.frames.frame(textElement(rest.container, "Tasks")).y;
        expect(
          Math.abs(frames.frame(textElement(container, "Tasks")).y - tasks),
        ).toBeLessThanOrEqual(1);
      });

  for (const stage of stages.filter((stage) => stage.rtl || stage.width <= 320 || stage.docked))
    for (const scale of layoutTextSizes)
      it(`lands each branch on the first line and ends at the last task on ${stage.name} at text size ${scale}`, async () => {
        const { container, frames } = await draw(stage, scale, {
          groupName: "Engineering",
          populated: true,
        });
        const heading = labelled(container, /^Engineering, 2 tasks/);
        const arrow = frames.frame(
          heading.querySelector(
            '[data-testid="symbol:chevron.right"], [data-testid="symbol:chevron.left"]',
          )!,
        );
        const elbows = [...container.querySelectorAll('[data-testid="task-branch-elbow"]')];
        expect(elbows).toHaveLength(2);
        for (const [at, elbow] of elbows.entries()) {
          const row = elbow.closest('[role="button"]')!;
          const title = frames.frame(row.querySelector('[data-rn="Text"]')!);
          const mark = frames.frame(row.querySelector('[data-testid="task-row-mark"]')!);
          const box = frames.frame(elbow);
          const lead = stage.rtl ? box.x + box.width : box.x;
          const tip = stage.rtl ? box.x : box.x + box.width;
          expect(Math.abs(lead - (arrow.x + arrow.width / 2))).toBeLessThanOrEqual(1);
          expect(Math.abs(tip - (mark.x + mark.width / 2))).toBeLessThanOrEqual(1);
          expect(Math.abs(box.y + box.height - (title.y + title.height / 2))).toBeLessThanOrEqual(
            1,
          );
          expect(frames.frame(row).height).toBeGreaterThanOrEqual(48);
          expect(row.querySelector('[data-testid="task-branch-rail"]') !== null).toBe(at === 0);
        }
      });

  for (const stage of stages.filter((stage) => stage.rail || stage.rtl || stage.width <= 320))
    for (const scale of layoutTextSizes)
      it(`fits a collapsed group into one task row on ${stage.name} at text size ${scale}`, async () => {
        const { container, frames } = await draw(stage, scale, {
          groupName: "sales",
          collapsed: true,
        });
        const heading = labelled(container, /^sales, 0 tasks$/u);
        const group = frames.frame(heading);
        expect(container.querySelector('[aria-label="More actions for sales"]')).toBeNull();
        const name = frames.frame(textElement(heading, "sales"));
        const tasks = [...container.querySelectorAll('[data-testid="task-row-mark"]')].map((mark) =>
          mark.closest('[role="button"]')!,
        );
        const task = frames.frame(tasks[0]!);
        const title = frames.frame(tasks[0]!.querySelector('[data-rn="Text"]')!);
        const singleLine = Math.min(...tasks.map((row) => frames.frame(row).height));
        const lead = (box: Rect) => (stage.rtl ? box.x + box.width : box.x);
        expect(lead(name)).toBeCloseTo(lead(title), 0);
        expect(group.width).toBeCloseTo(task.width, 0);
        // Yoga rounds fractional line heights at each edge when text is scaled.
        expect(Math.abs(name.height - title.height)).toBeLessThanOrEqual(1);
        expect(Math.abs(group.y + group.height - task.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(group.height - singleLine)).toBeLessThanOrEqual(1);
        const count = frames.frame(textElement(heading, "0"));
        expect(
          Math.abs(group.y + group.height / 2 - (count.y + count.height / 2)),
        ).toBeLessThanOrEqual(1);
      });

  for (const stage of [stages[0]!, stages.find((stage) => stage.docked)!])
    it.each([true, false])(
      `keeps a long group name clear of its menu on ${stage.name}, collapsed %s`,
      async (collapsed) => {
        const groupName = "Sales ".repeat(13).trim();
        const { container, frames } = await draw(stage, 2, { groupName, collapsed });
        const heading = labelled(container, /^Sales .*0 tasks$/u);
        const name = textElement(heading, groupName);
        const more = collapsed ? null : labelled(container, /^More actions for Sales/u);
        expect(frames.cut(name)).toBe(true);
        if (collapsed) {
          const total = textElement(heading, "0");
          expect(frames.cut(total)).toBe(false);
          expect(inside(frames.frame(total), frames.frame(heading))).toBe(true);
        } else expect(heading.textContent).not.toContain("0");
        if (more) expect(overlaps(frames.frame(heading), frames.frame(more))).toBe(false);
        for (const control of more ? [heading, more] : [heading]) {
          const box = frames.frame(control);
          expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
        }
      },
    );

  for (const stage of stages)
    for (const fontScale of layoutTextSizes)
      it(`keeps its places whole, its edges aligned and its controls clear on ${stage.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await draw(stage, fontScale);
        const panel: Rect = { height: stage.window.height, width: stage.width, x: 0, y: 0 };
        const rail = stage.rail === true;
        const rtl = stage.rtl === true;
        const barOnRight = stage.insets.right >= stage.insets.left;
        const listStart = rail && !barOnRight ? stage.insets.left : 0;
        const listEnd = stage.width - (rail && barOnRight ? stage.insets.right : 0);
        const lead = (frame: Rect) => (rtl ? frame.x + frame.width : frame.x);
        const trail = (frame: Rect) => (rtl ? frame.x : frame.x + frame.width);
        const newTaskWords = textElement(container, "New task");
        const places = ["Tabs", "Connected agents"].map((words) => textElement(container, words));
        // New task and every place's label stay whole: places may wrap between words, never inside one.
        const headWords = new Set([newTaskWords, ...places].map((node) => node.textContent));
        expect(
          textFaults(frames, { column: stage.width }).filter((fault) =>
            [...headWords].some(
              (words) => fault.endsWith(`in "${words}"`) || fault.startsWith(`"${words}" is cut`),
            ),
          ),
        ).toEqual([]);
        expect(frames.cut(newTaskWords), "New task").toBe(false);
        for (const place of places) {
          expect(frames.cut(place), place.textContent ?? "").toBe(false);
          const frame = frames.frame(place);
          expect(frame.x).toBeGreaterThanOrEqual(listStart - 0.5);
          expect(frame.x + frame.width).toBeLessThanOrEqual(listEnd + 0.5);
        }
        // Every task is a full row, inside the list's column.
        const tasks = [...container.querySelectorAll('[role="button"]')].filter((element) =>
          /, asks: |, working|, finished|, couldn|Waiting/u.test(
            element.getAttribute("aria-label") ?? "",
          ),
        );
        expect(tasks.length).toBeGreaterThan(0);
        for (const task of tasks) {
          const frame = frames.frame(task);
          expect(frame.height).toBeGreaterThanOrEqual(48);
          expect(frame.x).toBeGreaterThanOrEqual(listStart - 0.5);
          expect(frame.x + frame.width).toBeLessThanOrEqual(listEnd + 0.5);
        }
        // Every place is a full row too, as wide as a task's: a tap anywhere along it opens the
        // place, never the ground beside its words, which closes the drawer.
        const taskRow = frames.frame(tasks[0]!);
        for (const place of places) {
          const row = frames.frame(place.closest('[role="button"]')!);
          expect(row.x, place.textContent ?? "").toBeCloseTo(taskRow.x, 0);
          expect(row.width, place.textContent ?? "").toBeCloseTo(taskRow.width, 0);
        }
        // One leading edge: New task's glyph, the places' glyphs, "Tasks" and where a row's own
        // content starts.
        const edge = lead(frames.frame(glyph(places[0]!)));
        for (const place of places) expect(lead(frames.frame(glyph(place)))).toBeCloseTo(edge, 0);
        expect(lead(frames.frame(textElement(container, "Tasks")))).toBeCloseTo(edge, 0);
        const firstTask = frames.frame(tasks[0]!);
        expect(
          rtl
            ? firstTask.x + firstTask.width - plainTaskTextInset
            : firstTask.x + plainTaskTextInset,
        ).toBeCloseTo(edge, 0);

        const newTask = labelled(container, /^New task$/u);
        const newTaskFrame = frames.frame(newTask);
        const tabsRow = frames.frame(places[0]!.closest('[role="button"]')!);
        const pencil = frames.frame(
          newTask.querySelector('[data-testid="symbol:square.and.pencil"]')!,
        );
        // New task stands above Tabs, inside the list's column, with its glyph on the leading edge.
        expect(newTaskFrame.y + newTaskFrame.height).toBeLessThanOrEqual(tabsRow.y + 0.5);
        expect(newTaskFrame.x).toBeGreaterThanOrEqual(listStart - 0.5);
        expect(newTaskFrame.x + newTaskFrame.width).toBeLessThanOrEqual(listEnd + 0.5);
        expect(lead(pencil)).toBeCloseTo(edge, 0);
        // New task's row starts where the rows do and runs on past its words: the whole width
        // docked, and up to the room it leaves Close in the drawer.
        expect(lead(newTaskFrame)).toBeCloseTo(lead(taskRow), 0);
        if (stage.docked) expect(newTaskFrame.width).toBeCloseTo(taskRow.width, 0);
        else
          expect(newTaskFrame.width).toBeGreaterThan(
            frames.frame(newTaskWords).width + plainTaskTextInset + touchTarget,
          );

        const search = labelled(container, /^Search tasks$/u);
        const person = labelled(container, /^Alexandra/u);
        const capsule = frames.frame(capsuleOf(container));
        for (const control of [newTask, search, person]) {
          const frame = frames.frame(control);
          expect(Math.min(frame.width, frame.height)).toBeGreaterThanOrEqual(44);
          expect(inside(frame, panel), "a control is past the panel's side").toBe(true);
          for (const place of places)
            expect(overlaps(frame, frames.frame(place)), "a control covers a place").toBe(false);
        }
        expect(overlaps(newTaskFrame, capsule), "New task covers the capsule").toBe(false);
        // Every empty point is the ground that closes the drawer: from its top edge, across its
        // whole width, down past the last row into the room at its foot.
        const ground = frames.frame(container.querySelector('[data-testid="sidebar-ground"]')!);
        expect(ground.x).toBeCloseTo(0, 0);
        expect(ground.y).toBeCloseTo(0, 0);
        expect(ground.width).toBeCloseTo(stage.width, 0);
        expect(ground.y + ground.height).toBeGreaterThanOrEqual(capsule.y + capsule.height - 0.5);
        expect(inside(capsule, panel)).toBe(true);
        // Clear of the home indicator's zone.
        expect(capsule.y + capsule.height).toBeLessThanOrEqual(
          stage.window.height - Math.min(stage.insets.bottom, 20) + 0.5,
        );

        if (stage.docked) {
          expect(container.querySelector('[aria-label="Close"]')).toBeNull();
          expect(capsule.height).toBe(48);
          return;
        }
        const close = frames.frame(labelled(container, /^Close$/u));
        expect(Math.min(close.width, close.height)).toBe(44);
        expect(overlaps(close, newTaskFrame), "Close covers New task").toBe(false);
        for (const place of places)
          expect(overlaps(close, frames.frame(place)), "Close covers a place").toBe(false);
        if (rail) {
          // Close at the head of the bar's column, the capsule at its foot.
          const barWidth = Math.max(stage.insets.left, stage.insets.right);
          const column: Rect = {
            height: stage.window.height,
            width: barWidth,
            x: barOnRight ? stage.width - barWidth : 0,
            y: 0,
          };
          for (const frame of [close, capsule])
            expect(inside(frame, column), "a control left the bar's column").toBe(true);
          expect(close.y).toBeLessThan(stage.window.height / 2);
          expect(capsule.y).toBeGreaterThan(stage.window.height / 2);
          expect(close.x + close.width / 2).toBeCloseTo(capsule.x + capsule.width / 2, 0);
          return;
        }
        // One trailing edge: Close and the capsule. Close stands level with New task.
        expect(trail(close)).toBeCloseTo(trail(capsule), 0);
        expect(close.y + close.height / 2).toBeCloseTo(newTaskFrame.y + newTaskFrame.height / 2, 0);
        expect(capsule.height).toBe(48);
      });

  it("keeps Close and Settings aligned and clear when no Opensteer is selected", async () => {
    const phone = stages.find((stage) => stage.name === "the drawer on a 6.1-inch phone")!;
    const { container, frames } = await draw(phone, 1, { deploymentId: null });
    const panel: Rect = { height: phone.window.height, width: phone.width, x: 0, y: 0 };
    expect(container.querySelector('[aria-label="New task"]')).toBeNull();
    const close = frames.frame(labelled(container, /^Close$/u));
    const capsule = frames.frame(capsuleOf(container));
    expect(inside(close, panel)).toBe(true);
    expect(inside(capsule, panel)).toBe(true);
    expect(overlaps(close, capsule)).toBe(false);
    expect(close.x + close.width).toBeCloseTo(capsule.x + capsule.width, 0);
    expect(capsule.y + capsule.height).toBeLessThanOrEqual(
      phone.window.height - Math.min(phone.insets.bottom, 20) + 0.5,
    );
  });

  it("keeps Close and New task clear of iPhone Duo unfolded's top status cluster on either edge while footer keeps edge insets", async () => {
    const duoStage = {
      docked: false,
      insets: { bottom: 20, left: 0, right: 0, top: 82 },
      name: "iPhone Duo unfolded drawer",
      width: 704,
      window: { height: 1000, width: 704 },
    };
    for (const cluster of [
      { left: 0, name: "trailing", right: 122, zone: { height: 82, width: 122, x: 582, y: 0 } },
      { left: 122, name: "leading", right: 0, zone: { height: 82, width: 122, x: 0, y: 0 } },
    ]) {
      geometry.band = {
        inBand: true,
        left: cluster.left,
        right: cluster.right,
        rowTop: 28,
        under: 82,
      };
      try {
        const { container, frames } = await draw(duoStage, 1);
        const close = frames.frame(labelled(container, /^Close$/u));
        const newTask = frames.frame(labelled(container, /^New task$/u));
        const capsule = frames.frame(capsuleOf(container));

        expect(overlaps(close, cluster.zone), `Close overlaps ${cluster.name} status cluster`).toBe(
          false,
        );
        expect(
          overlaps(newTask, cluster.zone),
          `New task overlaps ${cluster.name} status cluster`,
        ).toBe(false);
        expect(overlaps(close, newTask), "Close covers New task").toBe(false);
        // Footer keeps ordinary edge inset (16pt from right edge), not pushed in by the top status cluster.
        expect(704 - (capsule.x + capsule.width)).toBeCloseTo(16, 0);
      } finally {
        geometry.band = null;
      }
    }
  });

  it("keeps the head in iPhone Duo's band beside the status cluster when the camera is reserved inside it", async () => {
    const duoStage = {
      docked: false,
      insets: { bottom: 20, left: 0, right: 0, top: 82 },
      name: "iPhone Duo unfolded drawer, camera reserved in the band",
      width: 704,
      window: { height: 1000, width: 704 },
    };
    const cluster = { height: 82, width: 122, x: 582, y: 0 };
    // The camera's island, inside the band, reported as the drawer's top clearance. The band was
    // derived with it and still holds, so the head stands in it and takes its sides: Close never
    // drops under the band while still stepping in to clear the cluster.
    geometry.band = { inBand: true, left: 0, right: 122, rowTop: 28, under: 82 };
    geometry.clearance = { bottom: 0, left: 0, right: 0, top: 60 };
    try {
      const { container, frames } = await draw(duoStage, 1);
      const close = frames.frame(labelled(container, /^Close$/u));
      const newTask = frames.frame(labelled(container, /^New task$/u));
      expect(close.y + close.height / 2, "Close stands in the band").toBeLessThan(82);
      expect(overlaps(close, cluster), "Close overlaps the status cluster").toBe(false);
      expect(newTask.y).toBeCloseTo(28, 0);
      expect(close.y + close.height / 2).toBeCloseTo(newTask.y + newTask.height / 2, 0);
    } finally {
      geometry.band = null;
      geometry.clearance = { bottom: 0, left: 0, right: 0, top: 0 };
    }
  });

  it("keeps New task on the places' leading edge when the band's start clears only the display's corner", async () => {
    const duoStage = {
      docked: false,
      insets: { bottom: 20, left: 0, right: 0, top: 82 },
      name: "iPhone Duo unfolded drawer, rounded corner at the band's start",
      width: 704,
      window: { height: 1000, width: 704 },
    };
    // On the device UIKit reports ~18pt at the band's start for the rounded corner, less than the
    // row's own inset, so the head has nothing to clear there.
    geometry.band = { inBand: true, left: 18, right: 122, rowTop: 28, under: 82 };
    try {
      const { container, frames } = await draw(duoStage, 1);
      const newTask = labelled(container, /^New task$/u);
      const pencil = frames.frame(
        newTask.querySelector('[data-testid="symbol:square.and.pencil"]')!,
      );
      const tabs = frames.frame(glyph(textElement(container, "Tabs")));
      const tabsRow = frames.frame(textElement(container, "Tabs").closest('[role="button"]')!);
      expect(frames.frame(newTask).y).toBeCloseTo(28, 0);
      expect(pencil.x).toBeCloseTo(tabs.x, 0);
      expect(frames.frame(newTask).x).toBeCloseTo(tabsRow.x, 0);
    } finally {
      geometry.band = null;
    }
  });
});
