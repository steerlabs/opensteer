// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { placeList } from "@opensteer/client/host";
import { workspaceItemLimit, type WorkspaceTarget } from "@opensteer/protocol";
import { createId, ThreadIdSchema } from "@opensteer/core";
import { AppScreen, type ScreenPort } from "@opensteer/client/screen";
import { VoiceProvider } from "./context.js";
import { useWorkspaceItems, WorkspaceRoute } from "./workspace-items.js";

const state = vi.hoisted(() => ({
  input: null as ScreenPort | null,
  host: null as MockHostClient | null,
  appState: "active",
  keyboard: false,
  draft: null as { text: string } | null,
  route: undefined as { key: string; name: string; params?: object } | undefined,
  routes: [] as { key: string; name: string; params?: object }[],
  dispatch: vi.fn(),
  unsubscribeNavigation: vi.fn(),
  removeAppState: vi.fn(),
}));
vi.mock("@opensteer/client/screen", async (load) => {
  const actual = await load<typeof import("@opensteer/client/screen")>();
  return {
    ...actual,
    AppScreen: class extends actual.AppScreen {
      constructor(...input: ConstructorParameters<typeof actual.AppScreen>) {
        super(...input);
        state.input = input[0];
      }
    },
  };
});
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return state.appState;
    },
    addEventListener: () => ({ remove: state.removeAppState }),
  },
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params: object) => ({ type: "PUSH", payload: { name, params } }),
    pop: (count: number) => ({ type: "POP", payload: { count } }),
    popTo: (name: string, params: object) => ({ type: "POP_TO", payload: { name, params } }),
  },
}));
vi.mock("../navigation-ref.js", () => ({
  navigationRef: {
    isReady: () => true,
    getCurrentRoute: () => state.route,
    getRootState: () => ({ routes: state.routes, index: state.routes.length - 1 }),
    getState: () => ({ routes: state.routes, index: state.routes.length - 1 }),
    dispatch: state.dispatch,
    addListener: () => state.unsubscribeNavigation,
  },
}));
const mobile = {
  getSnapshot: () => ({
    selection: { deploymentId: state.host?.getSnapshot().deploymentId, hostClient: state.host },
  }),
  drafts: { readDraft: () => state.draft },
};
const dictation = { getSnapshot: () => ({ owner: null }) };
vi.mock("../ui/mobile-client-context.js", () => ({
  useSelectedHostClient: () => state.host,
  useMobileClient: () => mobile,
}));
vi.mock("../dictation/context.js", () => ({ useDictation: () => dictation }));
vi.mock("../ui/keyboard.js", () => ({ softKeyboardUp: () => state.keyboard }));
vi.mock("../platform/voice.js", () => ({ voiceMediaPort: null }));
vi.mock("expo-crypto", () => ({ randomUUID: () => crypto.randomUUID() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  state.host?.dispose();
  state.host = null;
  state.input = null;
  state.route = undefined;
  state.routes = [];
  state.appState = "active";
  state.keyboard = false;
  state.draft = null;
  vi.clearAllMocks();
  document.body.replaceChildren();
});

async function mount() {
  state.host = new MockHostClient({ latencyMs: 0 });
  const snapshot = state.host.getSnapshot();
  const source = snapshot.threads[0]!;
  const target = snapshot.threads.find((thread) => thread.id !== source.id)!;
  state.route = {
    key: "task",
    name: "Thread",
    params: { deploymentId: snapshot.deploymentId, threadId: source.id },
  };
  state.routes = [
    { key: "home", name: "Home", params: { deploymentId: snapshot.deploymentId } },
    state.route,
  ];
  state.dispatch.mockImplementation(({ type, payload }) => {
    if (type === "PUSH")
      state.routes = [
        ...state.routes,
        { key: `${payload.name}-${state.routes.length}`, ...payload },
      ];
    else if (type === "POP") state.routes = state.routes.slice(0, -payload.count);
    state.route = state.routes.at(-1);
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <VoiceProvider>
        <span>App</span>
      </VoiceProvider>,
    ),
  );
  const { host } = state;
  /** What an agent gets from this phone. */
  const ask = async (target?: WorkspaceTarget) => {
    let reply!: ReturnType<typeof host.askScreen>;
    await act(async () => {
      reply = host.askScreen(target);
      await reply;
    });
    return reply;
  };
  return { host, snapshot, source, target, ask };
}

it("uses the foreground stack, rechecking the host and visibility at dispatch", async () => {
  const { snapshot, source, host } = await mount();
  state.routes = [
    { name: "Home", key: "home", params: { deploymentId: snapshot.deploymentId } },
    state.route!,
  ];
  const { currentView, navigate } = state.input!;
  const settings = { kind: "action" as const, action: "settings/devices" };
  expect(currentView!()).toMatchObject({ screen: "task", threadId: source.id, foreground: true });
  expect(navigate!(settings)).toBe(true);
  expect(state.dispatch).toHaveBeenCalledWith({
    type: "PUSH",
    payload: { name: "SettingsDevices", params: { deploymentId: snapshot.deploymentId } },
  });
  state.appState = "inactive";
  expect(currentView!().foreground).toBe(false);
  expect(navigate!(settings)).toBe(false);
  state.appState = "active";
  state.host = null;
  expect(navigate!(settings)).toBe(false);
  state.host = host;
  expect(state.dispatch).toHaveBeenCalledOnce();
});

it("keeps a native list's last visible rows across pane changes and retires it on unmount", async () => {
  const { snapshot } = await mount();
  state.routes = [
    { name: "Home", key: "home", params: { deploymentId: snapshot.deploymentId } },
    state.route!,
  ];
  const read = () => state.input!.currentView!().visibleIds;
  let report!: ReturnType<typeof useWorkspaceItems>;
  function List({ visible }: { visible: boolean }) {
    report = useWorkspaceItems(undefined, visible);
    return null;
  }
  const draw = (visible: boolean | null) =>
    act(() =>
      root!.render(
        <VoiceProvider>
          <WorkspaceRoute value="task">
            {visible === null ? null : <List visible={visible} />}
          </WorkspaceRoute>
        </VoiceProvider>,
      ),
    );
  await draw(true);
  const first = report;
  const ids = Array.from({ length: workspaceItemLimit + 1 }, () => createId("message"));
  const refresh = vi.spyOn(AppScreen.prototype, "refresh");
  first(ids);
  first(ids.slice(0, workspaceItemLimit));
  expect(read()).toEqual(ids.slice(0, workspaceItemLimit));
  expect(refresh).toHaveBeenCalledOnce();
  await draw(false);
  first(ids.slice(1));
  expect(read()).toBeUndefined();
  await draw(true);
  expect(report).toBe(first);
  expect(read()).toEqual(ids.slice(1));
  await draw(null);
  first(ids);
  expect(read()).toBeUndefined();
  refresh.mockRestore();
});

const pageTab = (f: Awaited<ReturnType<typeof mount>>) =>
  placeList(f.snapshot).find((place) => place.kind === "page")!.destination.tabId;
const pushed = (name: string, params: object) => ({ type: "PUSH", payload: { name, params } });

it("shows an agent's tab over whatever is there, by its tabId alone, and Back returns to it", async () => {
  const f = await mount();
  const { deploymentId } = f.snapshot;
  const tabId = pageTab(f);
  // Another task than any the agent has a hand in, a list, and Settings: it is all the same.
  for (const name of ["Thread", "Tabs", "Settings"]) {
    const under = { key: name, name, params: { deploymentId, threadId: f.target.id } };
    state.dispatch.mockClear();
    state.route = under;
    state.routes = [state.routes[0]!, under];
    expect(await f.ask({ tabId })).toMatchObject({ status: "changed", view: { tabId } });
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(
      pushed("WorkspaceBrowser", { deploymentId, tabId }),
    );
    expect(state.routes.at(-2)).toBe(under);
  }
  expect(await f.ask({ tabId })).toMatchObject({ status: "already-visible" });
});

it("returns through a task's Tabs grid to the conversation the person left", async () => {
  const f = await mount();
  const { deploymentId } = f.snapshot;
  const taskId = ThreadIdSchema.parse(f.source.id);
  const original = state.routes;
  state.dispatch(pushed("ThreadTabs", { deploymentId, originThreadId: taskId }));
  const tabId = pageTab(f);
  const opened = await f.ask({ tabId });
  expect.soft(opened).toMatchObject({ status: "changed", view: { screen: "tab", tabId, taskId } });
  expect(await f.ask({ taskId })).toMatchObject({
    status: "changed",
    view: { screen: "task", taskId },
  });
  expect(state.routes).toEqual(original);
});

it("keeps the tab in Back history when asked for a different task from All apps", async () => {
  const f = await mount();
  state.dispatch(pushed("Apps", { deploymentId: f.snapshot.deploymentId }));
  const tabId = pageTab(f);
  expect.soft(await f.ask({ tabId })).toMatchObject({ view: { tabId, taskId: f.source.id } });
  const tab = state.route;
  const taskId = ThreadIdSchema.parse(f.target.id);
  expect(await f.ask({ taskId })).toMatchObject({ status: "changed", view: { taskId } });
  expect(state.routes.at(-2)).toBe(tab);
});

it("leaves the person at the message they are typing, and tells the agent", async () => {
  const f = await mount();
  const tabId = pageTab(f);
  state.keyboard = true;
  state.draft = { text: "half a thought" };
  expect(await f.ask({ tabId })).toMatchObject({
    status: "unavailable",
    view: { taskId: f.source.id, draft: true },
  });
  expect(state.dispatch).not.toHaveBeenCalled();
  state.keyboard = false;
  expect(await f.ask({ tabId })).toMatchObject({ status: "changed" });
});

it("opens a task, one no list here holds too", async () => {
  const f = await mount();
  const threadId = ThreadIdSchema.parse(createId("thread"));
  expect(await f.ask({ taskId: threadId })).toMatchObject({
    status: "changed",
    view: { taskId: threadId },
  });
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(
    pushed("Thread", { deploymentId: f.snapshot.deploymentId, threadId }),
  );
});

it("does not take a list about a task for the task", async () => {
  const f = await mount();
  const { deploymentId } = f.snapshot;
  const taskId = ThreadIdSchema.parse(f.target.id);
  const schedules = { key: "s", name: "Schedules", params: { deploymentId, threadId: taskId } };
  state.route = schedules;
  state.routes = [...state.routes, schedules];
  expect(await f.ask({ taskId })).toMatchObject({ status: "changed", view: { screen: "task" } });
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(
    pushed("Thread", { deploymentId, threadId: taskId }),
  );
});

it("shows nothing for a tab the complete list no longer has, and never a sibling", async () => {
  const f = await mount();
  const tabId = pageTab(f);
  await act(async () => void (await f.host.closeTabs([tabId])));
  expect(f.host.getSnapshot().tabs.get(tabId)).toBeUndefined();
  expect(f.host.getSnapshot().tabs.complete).toBe(true);
  expect(await f.ask({ tabId })).toMatchObject({ status: "unavailable" });
  expect(state.dispatch).not.toHaveBeenCalled();
});

it("says so when it cannot show: not in front, a sheet or a search in the way, another Home, gone", async () => {
  const f = await mount();
  const tabId = pageTab(f);
  const [home, task] = state.routes as [(typeof state.routes)[0], (typeof state.routes)[0]];
  const declined = async () => {
    expect((await f.ask({ tabId })).status).toBe("unavailable");
    expect(state.dispatch).not.toHaveBeenCalled();
  };
  for (const appState of ["background", "inactive"]) {
    state.appState = appState;
    await declined();
  }
  state.appState = "active";
  const over = (route: (typeof state.routes)[0]) => {
    state.route = route;
    state.routes = [home, task, route];
  };
  const { deploymentId } = f.snapshot;
  for (const name of ["RequestSheet", "BrowserSearch"]) {
    over({ key: name, name, params: { deploymentId } });
    await declined();
  }
  state.routes = [{ ...home, params: { deploymentId: "another-deployment" } }, task];
  await declined();
  state.routes = [home, task];
  state.route = task;
  expect((await f.ask({ tabId })).status).toBe("changed");
  await act(async () => root!.unmount());
  root = null;
  expect(state.unsubscribeNavigation).toHaveBeenCalledOnce();
  expect(state.removeAppState).toHaveBeenCalledOnce();
  state.dispatch.mockClear();
  await declined();
});

vi.mock("../ui/ai-sharing.js", () => import("../../test-support/ai-sharing.js"));
