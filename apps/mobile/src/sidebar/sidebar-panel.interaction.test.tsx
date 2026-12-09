// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";

/*
 * What the sidebar holds besides its tasks. What can go wrong:
 * - Tabs comes back as a list of tabs, or the places that moved to the Home's
 *   page (Automations, Apps) come back as rows of their own;
 * - the Tabs row counts what is not open, says agents are working where none
 *   acts, or is not marked while Tabs or a tab alone is in front;
 * - the Home's row at the foot opens Settings instead of the Home's own page,
 *   or is not marked while that page is in front;
 * - the Needs-you pill says it opens a task while it opens the list.
 */

const harness = vi.hoisted(() => ({
  /** The tabs open, in the Host's order. */
  order: [] as string[],
  /** The tabs an agent is acting in right now. */
  acting: new Set<string>(),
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
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: { sendAccessibilityEvent: () => undefined },
  ActivityIndicator: () => <span>Loading</span>,
  Platform: { OS: "ios", select: () => ({}) },
  Pressable: (props: {
    accessibilityHint?: string;
    accessibilityLabel?: string;
    accessibilityState?: { selected?: boolean };
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
    onPress?: () => void;
  }) => (
    <button
      aria-label={props.accessibilityLabel}
      aria-selected={props.accessibilityState?.selected}
      data-hint={props.accessibilityHint}
      onClick={props.onPress}
    >
      {typeof props.children === "function" ? props.children({ pressed: false }) : props.children}
    </button>
  ),
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => <div>{children}</div> },
}));
vi.mock("../ui/motion.js", () => ({ move: undefined }));
vi.mock("../ui/primitives.js", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  StatusDot: () => null,
}));
vi.mock("../ui/symbol.js", () => ({
  Symbol: (props: { name: string }) => <i data-symbol={props.name} />,
}));
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => null }));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);
vi.mock("../ui/sheet.js", () => ({ Sheet: () => null }));
vi.mock("../screens/external-agent-mark.js", () => ({ ExternalAgentMark: () => null }));
vi.mock("../ui/task-mark.js", () => ({ TaskMark: () => null }));
vi.mock("../ui/pane.js", () => ({
  useContentInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock("../ui/retained-scroll.js", () => ({ useRetainedScroll: () => ({ ref: null }) }));
vi.mock("./saved-tasks.js", () => ({ SavedTasks: () => null }));
vi.mock("../threads/use-task-origins.js", () => ({ useTaskOrigins: () => new Map() }));
vi.mock("../account/person-avatar.js", () => ({
  PersonAvatar: (props: { person: { initials: string; image: string | null } }) => (
    <span data-avatar={props.person.image ?? props.person.initials} />
  ),
}));
vi.mock("../ui/agent-orb.js", () => ({
  AgentOrb: () => <span data-opensteer-mark />,
}));
vi.mock("../layout.js", () => ({ sidebarBottom: () => 0, sidebarTop: () => 0 }));
vi.mock("../threads/task-row.js", () => ({
  setTaskDone: () => undefined,
  taskTextInset: 44,
  TaskRowView: (props: { row: { title: string } }) => <span data-task>{props.row.title}</span>,
}));
vi.mock("../ui/mobile-client-context.js", () => {
  const quiet = { getSnapshot: () => null, subscribe: () => () => undefined };
  const client = {
    drafts: {
      readDraftSummary: () => ({ threadIds: new Set() }),
      subscribeSummary: () => () => undefined,
      getSummaryVersion: () => 0,
    },
    getSnapshot: () => ({ rows: harness.rows }),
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
        selection: { deploymentId: "dep_1", hostClient: harness.host },
      }),
    useSavedSurface: () => ({ source: "live" }),
  };
});
vi.mock("@opensteer/client/react", async (load) => ({
  ...(await load<typeof import("@opensteer/client/react")>()),
  useTabStrip: () => ({ ordered: harness.order }),
  useTabsSyncing: () => false,
}));
// Each tab's occupants, as its acting dot reads them.
vi.mock("@opensteer/client/host", async (load) => ({
  ...(await load<typeof import("@opensteer/client/host")>()),
  placeByKey: (_snapshot: unknown, key: string) =>
    harness.order.includes(key)
      ? { occupants: [{ acting: harness.acting.has(key), threadId: `thr_${key}` }] }
      : undefined,
}));

const { SidebarPanel } = await import("./sidebar-panel.js");
type Actions = Parameters<typeof SidebarPanel>[0]["actions"];

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  harness.order = [];
  harness.acting = new Set();
});

function hostWaiting(needsYou: number, ownerName: string | null = "Tim Jang"): MockHostClient {
  const client = new MockHostClient({ latencyMs: 0 });
  const base = client.getSnapshot();
  vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...base,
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
    needsYou: {
      count: needsYou,
      entries: [],
      window: { byteCount: 0, hasMore: false, itemCount: 0, nextBefore: null, totalItems: 0 },
    } as never,
  });
  vi.spyOn(client, "placeActivity").mockReturnValue([]);
  return client;
}

function actions(): Actions {
  return {
    close: vi.fn(),
    onDeployment: vi.fn(),
    onHome: vi.fn(),
    onOpenDone: vi.fn(),
    onOpenNeedsYou: vi.fn(),
    onAgents: vi.fn(),
    onOpenQuietlyMoved: vi.fn(),
    onOpenTask: vi.fn(),
    onOpenLayoutPage: vi.fn(),
    onSearch: vi.fn(),
    onSettings: vi.fn(),
    onTabs: vi.fn(),
  };
}

async function panel(
  options: {
    readonly deploymentId?: string | null;
    readonly destination?: "Deployment" | "Tabs" | null;
    readonly docked?: boolean;
    readonly needsYou?: number;
    readonly ownerName?: string | null;
    readonly status?: string;
    readonly visible?: boolean;
  } = {},
) {
  harness.rows = [
    {
      deploymentId: "dep_1",
      kindLabel: "Mac",
      name: "Studio Mac",
      signIn: null,
      status: options.status ?? "connected",
    },
  ];
  harness.host = hostWaiting(options.needsYou ?? 0, options.ownerName);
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
          clearanceBottom={0}
          clearanceTop={0}
          deploymentId={options.deploymentId === undefined ? "dep_1" : options.deploymentId}
          destination={options.destination ?? null}
          docked={options.docked ?? false}
          scroll={scroll}
          selectedThreadId={null}
          shelves={shelves}
          viewedThreadId={null}
          visible={visible}
          width={340}
        />,
      ),
    );
  await draw(options.visible ?? true);
  return { actions: chosen, container, draw };
}

function control(container: HTMLElement, label: RegExp): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].filter((button) =>
    label.test(button.getAttribute("aria-label") ?? button.textContent ?? ""),
  );
  if (found.length !== 1) throw new Error(`${found.length} controls named ${label}`);
  return found[0]!;
}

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

describe("the Tabs row", () => {
  it("counts the open tabs and opens Tabs, saying nothing of agents while none acts", async () => {
    harness.order = ["tab_a", "tab_b", "tab_c"];
    const { actions: chosen, container } = await panel();
    const row = control(container, /^Tabs\b/u);
    expect(row.getAttribute("aria-label")).toBe("Tabs, 3 open");
    expect(row.dataset["hint"]).toBe("Opens Tabs");
    expect(row.textContent).toContain("3");
    expect(row.textContent).not.toContain("working");
    expect(row.querySelector('[data-symbol="chevron.right"]')).not.toBeNull();
    act(() => row.click());
    expect(chosen.onTabs).toHaveBeenCalledOnce();
  });

  it("says how many open tabs an agent is acting in right now", async () => {
    harness.order = ["tab_a", "tab_b", "tab_c"];
    harness.acting = new Set(["tab_a", "tab_c", "tab_gone"]);
    const { container } = await panel();
    const row = control(container, /^Tabs\b/u);
    expect(row.textContent).toContain("2 with agents working");
    expect(row.getAttribute("aria-label")).toBe("Tabs, 3 open, 2 with agents working");
  });

  it("is marked while Tabs is in front, and only then", async () => {
    const shown = await panel({ destination: "Tabs" });
    expect(control(shown.container, /^Tabs\b/u).getAttribute("aria-selected")).toBe("true");
    const elsewhere = await panel({ destination: "Deployment" });
    expect(control(elsewhere.container, /^Tabs\b/u).getAttribute("aria-selected")).toBe("false");
  });

  it("is the one way to tabs: no tab rows, and no Automations or Apps", async () => {
    harness.order = ["tab_a", "tab_b"];
    const { container } = await panel();
    const words = container.textContent ?? "";
    for (const gone of ["All tabs", "Automations", "Apps"]) expect(words).not.toContain(gone);
    expect(container.querySelectorAll('[data-symbol="rectangle.on.rectangle"]')).toHaveLength(1);
  });

  it("works the same docked beside the screens", async () => {
    harness.order = ["tab_a"];
    harness.acting = new Set(["tab_a"]);
    const { actions: chosen, container } = await panel({ destination: "Tabs", docked: true });
    const row = control(container, /^Tabs\b/u);
    expect(row.getAttribute("aria-label")).toBe("Tabs, 1 open, 1 with agents working");
    expect(row.getAttribute("aria-selected")).toBe("true");
    act(() => row.click());
    expect(chosen.onTabs).toHaveBeenCalledOnce();
  });
});

describe("the person row at the foot", () => {
  it("shows the person's avatar and name (not the computer's) with no status word when all is well", async () => {
    const { actions: chosen, container } = await panel({ destination: "Deployment" });
    const row = control(container, /^Tim Jang$/u);
    expect(row.getAttribute("aria-selected")).toBe("true");
    expect(row.dataset["hint"]).toBe("Opens Account");
    expect(row.querySelector('[data-avatar="TJ"]')).not.toBeNull();
    expect(row.textContent).not.toContain("Studio Mac");
    expect(row.textContent).not.toContain("Connected");
    expect(row.querySelector('[data-symbol="chevron.right"]')).not.toBeNull();
    act(() => row.click());
    expect(chosen.onDeployment).toHaveBeenCalledOnce();
    expect(chosen.onSettings).not.toHaveBeenCalled();

    const elsewhere = await panel();
    expect(control(elsewhere.container, /^Tim Jang$/u).getAttribute("aria-selected")).toBe("false");
  });

  it("shows a status word in the footer only when something is wrong", async () => {
    const asleep = await panel({ status: "unavailable" });
    const asleepRow = control(asleep.container, /^Tim Jang, Asleep$/u);
    expect(asleepRow.textContent).toContain("Asleep");

    const offline = await panel({ status: "offline" });
    expect(control(offline.container, /^Tim Jang, Offline$/u).textContent).toContain("Offline");

    const signInAgain = await panel({ status: "needs-sign-in" });
    expect(control(signInAgain.container, /^Tim Jang, Sign in again$/u).textContent).toContain(
      "Sign in again",
    );
  });

  it("opens Settings when no Opensteer is selected", async () => {
    const { actions: chosen, container } = await panel({ deploymentId: null });
    const row = control(container, /^Settings$/u);
    act(() => row.click());
    expect(chosen.onSettings).toHaveBeenCalledOnce();
    expect(chosen.onDeployment).not.toHaveBeenCalled();
  });
});

describe("the Needs-you row above Tasks", () => {
  it("says it opens everything that needs the reader, and opens that list", async () => {
    const { actions: chosen, container } = await panel({ needsYou: 3 });
    const row = control(container, /^3 need you$/u);
    expect(row.dataset["hint"]).toBe("Opens everything that needs you");
    act(() => row.click());
    expect(chosen.onOpenNeedsYou).toHaveBeenCalledWith("dep_1");
  });

  it("is not drawn while nothing needs the reader", async () => {
    const { container } = await panel({ needsYou: 0 });
    expect(
      [...container.querySelectorAll("button")].some((button) =>
        /need you/u.test(button.getAttribute("aria-label") ?? ""),
      ),
    ).toBe(false);
  });
});

describe("the Agents button", () => {
  it("opens this Home's connected agents from the drawer's head", async () => {
    const { actions: chosen, container } = await panel();
    act(() => control(container, /^Agents$/u).click());
    expect(chosen.onAgents).toHaveBeenCalledWith("dep_1");
  });
});
