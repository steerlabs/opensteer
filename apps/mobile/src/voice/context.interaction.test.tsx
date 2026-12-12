// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "@opensteer/client/mock";
import { placeList } from "@opensteer/client/host";
import { PersonShowMessageSchema, workspaceItemLimit } from "@opensteer/protocol";
import { createId } from "@opensteer/core";
import { VoiceController, type VoiceControllerInput } from "@opensteer/client/voice";
import { VoiceProvider } from "./context.js";
import { useWorkspaceItems, WorkspaceRoute } from "./workspace-items.js";

const state = vi.hoisted(() => ({
  input: null as VoiceControllerInput | null,
  host: null as MockHostClient | null,
  appState: "active",
  route: undefined as { key: string; name: string; params?: object } | undefined,
  routes: [] as { key: string; name: string; params?: object }[],
  dispatch: vi.fn(),
  unsubscribeNavigation: vi.fn(),
  removeAppState: vi.fn(),
}));
vi.mock("@opensteer/client/voice", async (load) => {
  const actual = await load<typeof import("@opensteer/client/voice")>();
  return {
    ...actual,
    VoiceController: class extends actual.VoiceController {
      constructor(input: VoiceControllerInput) {
        super(input);
        state.input = input;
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
    popTo: (name: string, params: object) => ({ type: "POP_TO", payload: { name, params } }),
  },
}));
vi.mock("../navigation-ref.js", () => ({
  navigationRef: {
    isReady: () => true,
    getCurrentRoute: () => state.route,
    getRootState: () => ({ routes: state.routes, index: state.routes.length - 1 }),
    dispatch: state.dispatch,
    addListener: () => state.unsubscribeNavigation,
  },
}));
const mobile = {
  getSnapshot: () => ({
    selection: { deploymentId: state.host?.getSnapshot().deploymentId, hostClient: state.host },
  }),
  drafts: { readDraft: () => null },
};
const dictation = { getSnapshot: () => ({ owner: null }) };
vi.mock("../ui/mobile-client-context.js", () => ({
  useSelectedHostClient: () => state.host,
  useMobileClient: () => mobile,
}));
vi.mock("../dictation/context.js", () => ({ useDictation: () => dictation }));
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
  const message = PersonShowMessageSchema.parse({
    type: "host.show",
    runId: createId("run"),
    threadId: source.id,
    target: { taskId: target.id },
  });
  return { host: state.host, snapshot, source, target, message };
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
  const refresh = vi.spyOn(VoiceController.prototype, "refreshContext");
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

it("routes an authorized unloaded Thread through the existing Thread screen", async () => {
  const f = await mount();
  const threadId = createId("thread");
  await act(async () => f.host.receivePersonShow({ ...f.message, target: { taskId: threadId } }));
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "PUSH",
    payload: {
      name: "Thread",
      params: { deploymentId: f.snapshot.deploymentId, threadId },
    },
  });
});

async function showPage(f: Awaited<ReturnType<typeof mount>>, close = false) {
  state.route = {
    key: "Thread",
    name: "Thread",
    params: { deploymentId: f.snapshot.deploymentId, threadId: f.target.id },
  };
  const { tabId } = placeList(f.snapshot).find((place) => place.kind === "page")!.destination;
  if (close) await act(async () => void (await f.host.closeTabs([tabId])));
  await act(async () =>
    f.host.receivePersonShow(
      PersonShowMessageSchema.parse({
        ...f.message,
        threadId: f.target.id,
        target: { tabId },
      }),
    ),
  );
  return tabId;
}

it("opens the exact requested tab from the active Thread, by its tabId alone", async () => {
  const f = await mount();
  const tabId = await showPage(f);
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "PUSH",
    payload: { name: "WorkspaceBrowser", params: { deploymentId: f.snapshot.deploymentId, tabId } },
  });
});

it("shows nothing for a tab the complete list no longer has, and never a sibling", async () => {
  const f = await mount();
  const tabId = await showPage(f, true);
  expect(f.host.getSnapshot().tabs.get(tabId)).toBeUndefined();
  expect(f.host.getSnapshot().tabs.complete).toBe(true);
  expect(state.dispatch).not.toHaveBeenCalled();
});

it("ignores inactive apps, covered routes and different Threads or Deployments, without replaying Show", async () => {
  const f = await mount();
  const home = state.route!;
  const deliverIgnored = async () => {
    await act(async () => f.host.receivePersonShow(f.message));
    expect(state.dispatch).not.toHaveBeenCalled();
  };
  for (const appState of ["background", "inactive"]) {
    state.appState = appState;
    await deliverIgnored();
  }
  state.appState = "active";
  for (const name of ["WorkspaceBrowser", "Settings", "Tabs"]) {
    state.route = { ...home, name };
    await deliverIgnored();
  }
  state.route = {
    ...home,
    name: "Thread",
    params: { deploymentId: f.snapshot.deploymentId, threadId: f.target.id },
  };
  await deliverIgnored();
  state.route = { ...home, params: { deploymentId: "another-deployment" } };
  await deliverIgnored();
  state.route = undefined;
  await deliverIgnored();
  state.route = home;
  await act(async () => undefined);
  expect(state.dispatch).not.toHaveBeenCalled();
  await act(async () => f.host.receivePersonShow(f.message));
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "PUSH",
    payload: {
      name: "Thread",
      params: { deploymentId: f.snapshot.deploymentId, threadId: f.target.id },
    },
  });
  await act(async () => root!.unmount());
  root = null;
  expect(state.unsubscribeNavigation).toHaveBeenCalledOnce();
  expect(state.removeAppState).toHaveBeenCalledOnce();
  state.dispatch.mockClear();
  await act(async () => f.host.receivePersonShow(f.message));
  expect(state.dispatch).not.toHaveBeenCalled();
});

it("keeps following its Run from places opened over its conversation, and no other", async () => {
  const f = await mount();
  const home = state.route!;
  const place = { ...home, name: "WorkspaceBrowser" };
  state.route = place;
  state.routes = [
    {
      ...home,
      name: "Thread",
      params: { deploymentId: f.snapshot.deploymentId, threadId: f.target.id },
    },
    place,
  ];
  await act(async () => f.host.receivePersonShow(f.message));
  expect(state.dispatch).not.toHaveBeenCalled();
  state.routes = [home, place, { ...place, key: "next" }];
  await act(async () => f.host.receivePersonShow(f.message));
  expect(state.dispatch).toHaveBeenCalledOnce();
});

it("opens what the voice call's agent shows from any screen, and ignores a call it replaced", async () => {
  const f = await mount();
  const call = {
    threadId: createId("thread"),
    runId: createId("run"),
  };
  let current: typeof call | null = call;
  vi.spyOn(VoiceController.prototype, "call").mockImplementation(() => current);
  const showed = vi.spyOn(VoiceController.prototype, "showed");
  const message = PersonShowMessageSchema.parse({ ...f.message, ...call });
  // Settings names no conversation, and the call's own Thread is never on screen.
  state.route = { key: "settings", name: "Settings" };
  await act(async () => f.host.receivePersonShow(message));
  expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "PUSH",
    payload: {
      name: "Thread",
      params: { deploymentId: f.snapshot.deploymentId, threadId: f.target.id },
    },
  });
  expect(showed).toHaveBeenCalledOnce();
  for (const name of ["Chat", "WorkspaceBrowser", "Thread", "Settings"]) {
    state.dispatch.mockClear();
    state.route = { key: name, name };
    await act(async () => f.host.receivePersonShow(message));
    expect(state.dispatch).toHaveBeenCalledOnce();
  }
  expect(showed).toHaveBeenCalledTimes(5);
  state.dispatch.mockClear();
  state.appState = "background";
  await act(async () => f.host.receivePersonShow(message));
  state.appState = "active";
  current = { ...call, runId: createId("run") };
  await act(async () => f.host.receivePersonShow(message));
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(showed).toHaveBeenCalledTimes(5);
});

vi.mock("../ui/ai-sharing.js", () => import("../../test-support/ai-sharing.js"));
