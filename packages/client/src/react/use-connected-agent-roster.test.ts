// @vitest-environment happy-dom
import type { AgentOperationId, AgentOperationTarget, AgentOperationView } from "@opensteer/core";
import { rpcSuccess, type AgentConnection } from "@opensteer/protocol";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostClient, ThreadSummary } from "../host/client.js";
import type { ConnectedAgentRosterLine } from "../host/connected-agent-roster.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useConnectedAgentRoster } from "./use-connected-agent-roster.js";

type ActivityResult = Awaited<ReturnType<HostClient["rpc"]["threads.activity"]>>;

const browserTarget: AgentOperationTarget = {
  grant: { kind: "browser-profile", profileId: "prf_1" },
  name: "Personal",
  device: { id: "rnr_1", name: "Studio Mac" },
} as AgentOperationTarget;

const threadId = (index: number) =>
  `thr_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const connectionId = (index: number) =>
  `mcn_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const sessionId = (index: number) => `ags_${index}`;

function makeConnection(index: number): AgentConnection {
  return {
    id: connectionId(index),
    userId: "usr_mock",
    label: `Agent ${index}`,
    clientName: `Agent ${index}`,
    accessMode: "auto",
    grant: { scope: "everything" },
    grantRevision: 1,
    state: "active",
    createdAt: `2026-12-01T09:${String(index).padStart(2, "0")}:00.000Z`,
    lastUsedAt: `2026-12-09T10:${String(index).padStart(2, "0")}:00.000Z`,
    expiresAt: null,
  } as AgentConnection;
}

function makeTask(index: number, revision = 1): ThreadSummary {
  return {
    id: threadId(index),
    title: `Task ${index}`,
    status: "idle",
    revision,
    updatedAt: `2026-12-09T11:${String(index).padStart(2, "0")}:00.000Z`,
    externalWork: {
      sessionId: sessionId(index),
      status: "ended",
      endReason: "idle",
      connection: {
        id: connectionId(index),
        label: `Agent ${index}`,
        clientName: `Agent ${index}`,
      },
    },
  } as unknown as ThreadSummary;
}

function makeOperation(
  index: number,
  patch: Partial<Omit<AgentOperationView, "id">> & { readonly id?: string } = {},
): AgentOperationView {
  const at = "2026-12-09T11:48:00.000Z";
  return {
    id: (patch.id ?? `aop_${index}`) as AgentOperationId,
    sessionId: sessionId(index),
    taskId: threadId(index),
    tool: "browser_use",
    target: browserTarget,
    mode: "auto",
    effect: "write",
    state: "completed",
    decision: null,
    outcome: "completed",
    requestId: null,
    createdAt: at,
    handedOffAt: at,
    completedAt: at,
    ...patch,
  } as AgentOperationView;
}

function activityPage(operations: readonly AgentOperationView[]): ActivityResult {
  return rpcSuccess({ operations: [...operations], commands: [], nextBefore: null });
}

let root: ReturnType<typeof createRoot>;
let result: readonly ConnectedAgentRosterLine[] | null;
let clients: MockHostClient[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  result = null;
  clients = [];
});

afterEach(() => {
  act(() => root.unmount());
  for (const client of clients) client.dispose();
  vi.unstubAllGlobals();
});

function Reader({ client }: { readonly client: HostClient }) {
  result = useConnectedAgentRoster(client);
  return null;
}

function render(client: HostClient) {
  return act(async () => root.render(createElement(Reader, { client })));
}

async function createRosterClient(
  connections: readonly AgentConnection[],
  initialThreads: readonly ThreadSummary[],
) {
  const host = new MockHostClient({ latencyMs: 0 });
  clients.push(host);
  await host.load();
  const base = host.getSnapshot();
  let snapshot = {
    ...base,
    threads: [...initialThreads],
    tasks: null,
    activeTasks: [] as typeof base.activeTasks,
    doneTasks: {},
  };
  const listeners = new Set<() => void>();
  vi.spyOn(host, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(host, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const setThreads = (next: readonly ThreadSummary[]) => {
    snapshot = { ...snapshot, threads: [...next] };
    for (const listener of listeners) listener();
  };

  const rpc = host.rpc;
  const listConnections = vi.fn(async () =>
    rpcSuccess({ connections: [...connections], grantsAvailable: true }),
  );
  const readActivity = vi.fn<(typeof rpc)["threads.activity"]>(async ({ threadId: id }) => {
    const index = Number(id.slice(-12));
    return activityPage([makeOperation(index)]);
  });
  Object.defineProperty(host, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => {
        if (name === "connections.list") return listConnections;
        if (name === "threads.activity") return readActivity;
        return Reflect.get(target, name);
      },
    }),
  });
  return { host, setThreads, readActivity };
}

describe("useConnectedAgentRoster", () => {
  it("rereads only the task whose activity key changed among ten listed agents", async () => {
    const connections = Array.from({ length: 10 }, (_, index) => makeConnection(index + 1));
    const tasks = Array.from({ length: 10 }, (_, index) => makeTask(index + 1, 1));
    const { host, setThreads, readActivity } = await createRosterClient(connections, tasks);

    await render(host);
    expect(readActivity).toHaveBeenCalledTimes(10);
    expect(result).toHaveLength(10);

    readActivity.mockClear();
    // Only agent 4's task advances its revision; the other nine remain unchanged.
    await act(async () => {
      setThreads(tasks.map((task, index) => (index === 3 ? makeTask(4, 2) : task)));
    });
    expect(readActivity).toHaveBeenCalledTimes(1);
    expect(readActivity.mock.calls[0]?.[0]).toEqual({ threadId: threadId(4) });
  });

  it("drops a removed agent's cached entry and reads fresh if it returns later", async () => {
    const connections = [makeConnection(1), makeConnection(2)];
    const tasks = [makeTask(1, 1), makeTask(2, 1)];
    const { host, setThreads, readActivity } = await createRosterClient(connections, tasks);
    readActivity.mockImplementation(async ({ threadId: id }) => {
      if (id === threadId(2)) {
        return activityPage([makeOperation(2, { id: "aop_2_fail", outcome: "failed" })]);
      }
      return activityPage([makeOperation(1)]);
    });

    await render(host);
    expect(result?.find((line) => line.connection.id === connectionId(2))?.state).toBe("failed");

    readActivity.mockClear();
    // Agent 2's task leaves the list: no reread for agent 1, and agent 2's cached failure drops.
    await act(async () => setThreads([tasks[0]!]));
    expect(readActivity).not.toHaveBeenCalled();
    expect(result?.find((line) => line.connection.id === connectionId(2))?.state).toBe("quiet");

    // If agent 2's task returns even at the same key, its dropped cache forces a fresh read.
    readActivity.mockResolvedValueOnce(
      activityPage([makeOperation(2, { id: "aop_2_ok", outcome: "completed" })]),
    );
    await act(async () => setThreads(tasks));
    expect(readActivity).toHaveBeenCalledTimes(1);
    expect(readActivity.mock.calls[0]?.[0]).toEqual({ threadId: threadId(2) });
    expect(result?.find((line) => line.connection.id === connectionId(2))?.state).toBe("quiet");
  });

  it("ignores a slow older response after a newer response has already landed", async () => {
    const connections = [makeConnection(1)];
    const { host, setThreads, readActivity } = await createRosterClient(connections, [
      makeTask(1, 1),
    ]);
    const slowOlder = Promise.withResolvers<ActivityResult>();
    const fastNewer = Promise.withResolvers<ActivityResult>();
    readActivity.mockReturnValueOnce(slowOlder.promise).mockReturnValueOnce(fastNewer.promise);

    await render(host);
    const firstSignal = readActivity.mock.calls[0]?.[1]?.signal;
    expect(firstSignal?.aborted).toBe(false);

    // Task advances before the first read answers: first read is aborted, second starts.
    await act(async () => setThreads([makeTask(1, 2)]));
    expect(firstSignal?.aborted).toBe(true);
    expect(readActivity).toHaveBeenCalledTimes(2);

    // The newer read finishes first with a completed operation.
    await act(async () =>
      fastNewer.resolve(activityPage([makeOperation(1, { id: "aop_new", outcome: "completed" })])),
    );
    expect(result?.[0]?.state).toBe("quiet");

    // Even if the older transport ignores AbortSignal and resolves later with a failure, it is ignored.
    await act(async () =>
      slowOlder.resolve(activityPage([makeOperation(1, { id: "aop_old", outcome: "failed" })])),
    );
    expect(result?.[0]?.state).toBe("quiet");
  });

  it("aborts in-flight reads and clears cached state on client change and unmount", async () => {
    const first = await createRosterClient([makeConnection(1)], [makeTask(1, 1)]);
    const second = await createRosterClient([makeConnection(1)], [makeTask(1, 1)]);
    const firstPending = Promise.withResolvers<ActivityResult>();
    const secondPending = Promise.withResolvers<ActivityResult>();
    first.readActivity.mockReturnValueOnce(firstPending.promise);
    second.readActivity.mockReturnValueOnce(secondPending.promise);

    await render(first.host);
    const firstSignal = first.readActivity.mock.calls[0]?.[1]?.signal;
    expect(firstSignal?.aborted).toBe(false);

    await render(second.host);
    expect(firstSignal?.aborted).toBe(true);
    const secondSignal = second.readActivity.mock.calls[0]?.[1]?.signal;
    expect(secondSignal?.aborted).toBe(false);

    // Stale resolution from the old client cannot pollute the new client's state.
    await act(async () =>
      firstPending.resolve(
        activityPage([makeOperation(1, { id: "aop_stale_client", outcome: "failed" })]),
      ),
    );
    expect(result?.[0]?.state).toBe("quiet");

    act(() => root.unmount());
    expect(secondSignal?.aborted).toBe(true);
  });
});
