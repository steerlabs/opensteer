// @vitest-environment happy-dom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HostSnapshot, WaitingRequestView } from "@opensteer/client/host";
import {
  MockHostClient,
  mockAgentOperationRequestId,
  mockAgentWorkAgents,
  mockConnectedAgents,
} from "@opensteer/client/mock";
import { RequestIdSchema } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  dispatch: vi.fn(),
  host: null as unknown,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
  View: (props: { children?: ReactNode; testID?: string }) => (
    <div data-testid={props.testID}>{props.children}</div>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    pop: () => ({ type: "POP" }),
    replace: (name: string, params?: object) => ({ payload: { name, params }, type: "REPLACE" }),
  },
  useNavigation: () => ({ dispatch: state.dispatch }),
}));
vi.mock("@react-navigation/elements", () => ({ useHeaderHeight: () => 0 }));
vi.mock("./deployment-gate.js", () => ({
  DeploymentGate: () => <p>Connecting</p>,
  useAttachedHost: () => state.host,
}));
vi.mock("../ui/placeholder.js", () => ({ PlaceholderRows: () => <i data-placeholder /> }));
vi.mock("../ui/screen.js", () => ({
  Screen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}));

const { NeedsYouScreen } = await import("./needs-you.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
const mocks: MockHostClient[] = [];
afterEach(() => {
  act(() => root?.unmount());
  for (const mock of mocks.splice(0)) mock.dispose();
  document.body.replaceChildren();
  state.host = null;
  vi.clearAllMocks();
});

/**
 * A Home whose waiting asks and task list the test sets: the mock's snapshot with only
 * `waitingRequests` (and, until it is read, `tasks`) replaced.
 */
function home() {
  const mock = new MockHostClient({
    latencyMs: 0,
    connections: mockConnectedAgents("seeded").connections,
  });
  mock.mockAgentWork();
  mocks.push(mock);
  const base = mock.getSnapshot();
  const listeners = new Set<() => void>();
  let snapshot: HostSnapshot = base;
  const host = {
    rpc: mock.rpc,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const all = base.waitingRequests;
  const agentAsk = all.find(({ request }) => request.id === mockAgentOperationRequestId)!;
  const taskAsk = all.find(({ request }) => request.originatingThreadId !== null);
  const homeAsk: WaitingRequestView = {
    ...agentAsk,
    request: {
      ...agentAsk.request,
      id: RequestIdSchema.parse("req_00000000-0000-4000-8000-0000000000d1"),
      originatingConnectionId: null,
      originatingThreadId: null,
    },
  };
  return {
    agentAsk,
    homeAsk,
    host,
    taskAsk,
    set(patch: Partial<HostSnapshot>) {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    },
  };
}

async function open(host: unknown, requestId?: string) {
  state.host = host;
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root!.render(
      <NeedsYouScreen
        route={
          {
            key: "needs-you",
            name: "NeedsYou",
            params: { deploymentId: "deployment-a", ...(requestId ? { requestId } : {}) },
          } as never
        }
      />,
    ),
  );
}

describe("Needs you, opened from a link or a notification", () => {
  it("opens the task that asks, at its ask", async () => {
    const scene = home();
    expect(scene.taskAsk).toBeDefined();
    scene.set({ waitingRequests: [scene.taskAsk!, scene.agentAsk] });
    await open(scene.host);
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "REPLACE",
      payload: {
        name: "Thread",
        params: expect.objectContaining({
          deploymentId: "deployment-a",
          requestId: scene.taskAsk!.request.id,
        }),
      },
    });
  });

  it("opens a connected agent's view at its ask when only an agent asks", async () => {
    const scene = home();
    scene.set({ waitingRequests: [scene.agentAsk] });
    await open(scene.host);
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "REPLACE",
      payload: {
        name: "AgentView",
        params: {
          deploymentId: "deployment-a",
          connectionId: mockAgentWorkAgents.waiting,
          requestId: mockAgentOperationRequestId,
        },
      },
    });
  });

  it("opens the agent the link names, though a task asks too", async () => {
    const scene = home();
    scene.set({ waitingRequests: [scene.taskAsk!, scene.agentAsk] });
    await open(scene.host, mockAgentOperationRequestId);
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          name: "AgentView",
          params: expect.objectContaining({ connectionId: mockAgentWorkAgents.waiting }),
        }),
      }),
    );
  });

  it("opens the Home's own ask in its sheet over Home", async () => {
    const scene = home();
    scene.set({ waitingRequests: [scene.homeAsk] });
    await open(scene.host);
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "REPLACE",
      payload: {
        name: "RequestSheet",
        params: { deploymentId: "deployment-a", requestId: scene.homeAsk.request.id },
      },
    });
  });

  it("goes back to Home when nothing waits any more", async () => {
    const scene = home();
    scene.set({ waitingRequests: [] });
    await open(scene.host);
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "POP" });
  });

  it("opens where a named ask was asked once it is answered, never another ask", async () => {
    const scene = home();
    // The agent's ask was answered after the notification went out; a task still asks.
    scene.set({ waitingRequests: [scene.taskAsk!] });
    await open(scene.host, mockAgentOperationRequestId);
    await vi.waitFor(() => expect(state.dispatch).toHaveBeenCalledOnce());
    expect(state.dispatch).toHaveBeenCalledWith({
      type: "REPLACE",
      payload: {
        name: "AgentView",
        params: {
          deploymentId: "deployment-a",
          connectionId: mockAgentWorkAgents.waiting,
          requestId: mockAgentOperationRequestId,
        },
      },
    });
  });

  it("goes back to Home when the ask a link names is gone", async () => {
    const scene = home();
    scene.set({ waitingRequests: [scene.taskAsk!] });
    await open(scene.host, "req_00000000-0000-4000-8000-0000000000ee");
    await vi.waitFor(() => expect(state.dispatch).toHaveBeenCalledOnce());
    expect(state.dispatch).toHaveBeenCalledWith({ type: "POP" });
  });

  it("waits for the task list before it chooses, then goes once", async () => {
    const scene = home();
    const tasks = scene.host.getSnapshot().tasks;
    expect(tasks).not.toBeNull();
    scene.set({ tasks: null, waitingRequests: [scene.taskAsk!, scene.agentAsk] });
    await open(scene.host);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="needs-you-waiting"]')).not.toBeNull();
    await act(async () => scene.set({ tasks }));
    expect(state.dispatch).toHaveBeenCalledOnce();
    expect(state.dispatch.mock.calls[0]![0]).toMatchObject({ payload: { name: "Thread" } });
    await act(async () => scene.set({ waitingRequests: [scene.agentAsk] }));
    expect(state.dispatch).toHaveBeenCalledOnce();
  });

  it("waits for the asks when tasks are read first, as on a cold start from a notification", async () => {
    const scene = home();
    // Tasks arrive with the shell; the asks are read after it, so none is held yet.
    scene.set({ waitingRequests: [], waitingRequestsCurrent: false });
    await open(scene.host, mockAgentOperationRequestId);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="needs-you-waiting"]')).not.toBeNull();
    await act(async () =>
      scene.set({
        waitingRequests: [scene.taskAsk!, scene.agentAsk],
        waitingRequestsCurrent: true,
      }),
    );
    // The ask the notification named, not whatever waits first, and not Home for lack of asks.
    expect(state.dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "REPLACE",
      payload: {
        name: "AgentView",
        params: {
          deploymentId: "deployment-a",
          connectionId: mockAgentWorkAgents.waiting,
          requestId: mockAgentOperationRequestId,
        },
      },
    });
  });
});
