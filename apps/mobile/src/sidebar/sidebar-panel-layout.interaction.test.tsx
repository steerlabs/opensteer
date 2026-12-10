// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { layoutTextSizes } from "../../test-support/layout-phones.js";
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
 * at its narrowest and widest, at the default and the largest text size. What can go wrong: a
 * place's large label is cut or breaks inside a word; Close covers a place; the places' glyphs,
 * "Recent" and the rows start on different lines; Close and the capsule end on different lines;
 * New task and the capsule cover each other, shrink below a touch target or sit in the home
 * indicator's zone; beside the vertical bar the controls leave its column or the list runs into
 * it.
 */

const geometry = vi.hoisted(() => ({
  host: null as unknown,
  insets: { bottom: 0, left: 0, right: 0, top: 0 },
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
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
vi.mock("../screens/external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("../ui/action-line.js", () => ({ ActionLine: () => null, RowSubtitle: () => null }));
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../ui/pane.js", () => ({ useContentInsets: () => geometry.insets }));
vi.mock("../ui/retained-scroll.js", () => ({ useRetainedScroll: () => ({ ref: null }) }));
vi.mock("./saved-tasks.js", () => ({ SavedTasks: () => null }));
vi.mock("../threads/use-task-origins.js", () => ({ useTaskOrigins: () => new Map() }));
vi.mock("../ui/mobile-client-context.js", () => {
  const rows = [
    {
      deploymentId: "dep_1",
      kindLabel: "Mac",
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
    useSavedSurface: () => ({ source: "live" }),
    useSelectedHostClient: () => null,
  };
});
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  useActiveConnectedAgentSessions: () => ({ view: { agents: [{ state: "needs-you" }] } }),
  useAgentSignIns: () => [],
  useTabStrip: () => ({ ordered: ["tab_a", "tab_b", "tab_c"] }),
  useTabsSyncing: () => false,
}));
vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  placeByKey: () => ({ occupants: [{ acting: true, threadId: "thr_a" }] }),
}));

const { SidebarPanel } = await import("./sidebar-panel.js");
const { View } = (await import("../../test-support/yoga-frames.js")).layoutReactNative;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

interface Stage {
  readonly name: string;
  readonly docked: boolean;
  /** Beside iPhone Duo's vertical bar. */
  readonly rail?: boolean;
  readonly window: { readonly height: number; readonly width: number };
  /** The panel's width, as the shell gives it. */
  readonly width: number;
  readonly insets: { bottom: number; left: number; right: number; top: number };
}

/*
 * The shell gives the drawer the whole window; over iPhone Duo's screen the vertical bar's column
 * is the drawer's own right edge, 84 points of it.
 */
const stages: readonly Stage[] = [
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
    name: "the drawer on a 6.7-inch phone",
    docked: false,
    window: { height: 932, width: 430 },
    width: 430,
    insets: { bottom: 34, left: 0, right: 0, top: 59 },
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

function host(): MockHostClient {
  const client = new MockHostClient({ latencyMs: 0 });
  const base = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...base,
    ownerProfile: { accountBacked: true, name: "Alexandra Montgomery-Whitfield", version: "1" },
    session: "authenticated",
  });
  vi.spyOn(client, "placeActivity").mockReturnValue([]);
  return client;
}

async function draw(stage: Stage, fontScale: number) {
  geometry.insets = stage.insets;
  geometry.host = host();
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
            onOpenDone: noop,
            onOpenLayoutPage: noop,
            onOpenScheduled: noop,
            onOpenQuietlyMoved: noop,
            onOpenTask: noop,
            onSearch: noop,
            onSettings: noop,
            onTabs: noop,
          }}
          clearanceBottom={0}
          clearanceTop={0}
          deploymentId="dep_1"
          destination="Tabs"
          docked={stage.docked}
          rail={stage.rail === true}
          scroll={{ offset: 0 }}
          selectedThreadId={null}
          shelves={{ list: null }}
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
    (glass) => glass.querySelector('[aria-label="Search tasks"]') !== null,
  );
  if (found.length !== 1) throw new Error(`${found.length} capsules`);
  return found[0]!;
}

describe("the drawer's layout", () => {
  for (const stage of stages)
    for (const fontScale of layoutTextSizes)
      it(`keeps its places whole, its edges aligned and its controls clear on ${stage.name} at text size ${fontScale}`, async () => {
        const { container, frames } = await draw(stage, fontScale);
        const panel: Rect = { height: stage.window.height, width: stage.width, x: 0, y: 0 };
        const rail = stage.rail === true;
        const listEnd = stage.width - (rail ? stage.insets.right : 0);
        const places = ["Tabs", "External agents"].map((words) => textElement(container, words));
        // A place's label is whole: it may take a second line between its words, never inside one.
        const placeWords = new Set(places.map((place) => place.textContent));
        expect(
          textFaults(frames, { column: stage.width }).filter((fault) =>
            [...placeWords].some(
              (words) => fault.endsWith(`in "${words}"`) || fault.startsWith(`"${words}" is cut`),
            ),
          ),
        ).toEqual([]);
        for (const place of places) {
          expect(frames.cut(place), place.textContent ?? "").toBe(false);
          expect(frames.frame(place).x + frames.frame(place).width).toBeLessThanOrEqual(
            listEnd + 0.5,
          );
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
          expect(frame.x + frame.width).toBeLessThanOrEqual(listEnd + 0.5);
        }
        // One leading edge: the places' glyphs, "Recent" and where a row's own content starts.
        const edge = frames.frame(glyph(places[0]!)).x;
        for (const place of places) expect(frames.frame(glyph(place)).x).toBeCloseTo(edge, 0);
        expect(frames.frame(textElement(container, "Recent")).x).toBeCloseTo(edge, 0);
        expect(frames.frame(tasks[0]!).x + plainTaskTextInset).toBeCloseTo(edge, 0);

        const newTask = labelled(container, /^New task$/u);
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
        expect(overlaps(frames.frame(newTask), capsule), "New task covers the capsule").toBe(false);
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
        for (const place of places)
          expect(overlaps(close, frames.frame(place)), "Close covers a place").toBe(false);
        if (rail) {
          // Close and New task at the head of the bar's column, the capsule at its foot.
          const column: Rect = {
            height: stage.window.height,
            width: stage.insets.right,
            x: stage.width - stage.insets.right,
            y: 0,
          };
          for (const frame of [close, frames.frame(newTask), capsule])
            expect(inside(frame, column), "a control left the bar's column").toBe(true);
          expect(close.y + close.height).toBeLessThanOrEqual(frames.frame(newTask).y + 0.5);
          expect(frames.frame(newTask).y).toBeLessThan(stage.window.height / 2);
          expect(capsule.y).toBeGreaterThan(stage.window.height / 2);
          expect(close.x + close.width / 2).toBeCloseTo(capsule.x + capsule.width / 2, 0);
          return;
        }
        // One trailing edge: Close and the capsule. Close stands level with the first place.
        expect(close.x + close.width).toBeCloseTo(capsule.x + capsule.width, 0);
        const first = frames.frame(places[0]!.closest('[role="button"]')!);
        expect(close.y + close.height / 2).toBeCloseTo(first.y + first.height / 2, -1);
        expect(capsule.height).toBe(48);
        // New task's glyph stands on the places' leading edge.
        const pencil = frames.frame(
          newTask.querySelector('[data-testid="symbol:square.and.pencil"]')!,
        );
        expect(pencil.x).toBeCloseTo(edge, 0);
      });
});
