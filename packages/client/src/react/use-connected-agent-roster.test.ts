// @vitest-environment happy-dom
import {
  AgentConnectionIdSchema,
  type AgentLive,
  type AgentOperationId,
  type AgentOperationTarget,
  type AgentOperationView,
} from "@opensteer/core";
import { rpcSuccess, type AgentConnectionListing } from "@opensteer/protocol";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostClient } from "../host/client.js";
import type { ConnectedAgentRosterLine } from "../host/connected-agent-roster.js";
import { mockAgentLiveEpoch } from "../mock/mock-agent-work.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useConnectedAgentRoster } from "./use-connected-agent-roster.js";

type ListResult = Awaited<ReturnType<HostClient["rpc"]["connections.list"]>>;

const browserTarget: AgentOperationTarget = {
  grant: { kind: "browser-profile", profileId: "prf_1" },
  name: "Personal",
  device: { id: "rnr_1", name: "Studio Mac" },
} as AgentOperationTarget;

const connectionId = (index: number) =>
  AgentConnectionIdSchema.parse(`mcn_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
const otherEpoch = "0f1c2a4e-3b5d-4c7e-9f80-1a2b3c4d5e6f";

function makeConnection(
  index: number,
  latestOperation: AgentOperationView | null = makeOperation(index),
): AgentConnectionListing {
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
    stoppedAt: null,
    latestOperation,
  } as AgentConnectionListing;
}

/** What the Home says of an agent with nothing running: it rereads when `activity` moves. */
function makeLive(index: number, activity = 1, epoch = mockAgentLiveEpoch): AgentLive {
  return {
    connectionId: connectionId(index),
    activity,
    epoch,
    acting: false,
    operations: [],
    connections: 0,
    place: null,
  };
}

function makeOperation(
  index: number,
  patch: Partial<Omit<AgentOperationView, "id">> & { readonly id?: string } = {},
): AgentOperationView {
  const at = "2026-12-09T11:48:00.000Z";
  return {
    id: (patch.id ?? `aop_${index}`) as AgentOperationId,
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

const failed = (index: number, id = `aop_${index}_fail`) =>
  makeOperation(index, { id, outcome: "failed", state: "failed" });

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
  initialConnections: readonly AgentConnectionListing[],
  initialLive: readonly AgentLive[],
) {
  const host = new MockHostClient({ latencyMs: 0 });
  clients.push(host);
  await host.load();
  const byAgent = (records: readonly AgentLive[]) =>
    Object.fromEntries(records.map((record) => [record.connectionId, record]));
  let snapshot = { ...host.getSnapshot(), agentLive: byAgent(initialLive) };
  const listeners = new Set<() => void>();
  vi.spyOn(host, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(host, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });
  const setLive = (next: readonly AgentLive[]) => {
    snapshot = { ...snapshot, agentLive: byAgent(next) };
    for (const listener of listeners) listener();
  };

  let connections = [...initialConnections];
  const rpc = host.rpc;
  const listConnections = vi.fn<(typeof rpc)["connections.list"]>(async () =>
    rpcSuccess({ connections: [...connections], endedConnections: [] }),
  );
  const readActivity = vi.fn<(typeof rpc)["connections.activity"]>();
  Object.defineProperty(host, "rpc", {
    value: new Proxy(rpc, {
      get: (target, name) => {
        if (name === "connections.list") return listConnections;
        if (name === "connections.activity") return readActivity;
        return Reflect.get(target, name);
      },
    }),
  });
  /** What the Home lists next, each agent with its newest step. */
  const setConnections = (next: readonly AgentConnectionListing[]) => {
    connections = [...next];
  };
  return { host, setLive, setConnections, listConnections, readActivity };
}

const state = (index: number) =>
  result?.find((line) => line.connectionId === connectionId(index))?.state;

describe("useConnectedAgentRoster", () => {
  it("takes each agent's latest step from the one list, and reads no agent's history", async () => {
    const connections = Array.from({ length: 10 }, (_, index) =>
      index === 3 ? makeConnection(4, failed(4)) : makeConnection(index + 1),
    );
    const live = Array.from({ length: 10 }, (_, index) => makeLive(index + 1, 1));
    const { host, listConnections, readActivity } = await createRosterClient(connections, live);

    await render(host);
    expect(listConnections).toHaveBeenCalledTimes(1);
    expect(readActivity).not.toHaveBeenCalled();
    expect(result).toHaveLength(10);
    expect(state(4)).toBe("failed");
    expect(state(1)).toBe("quiet");
  });

  it("reads the list again when an agent's history moves, never for acting alone", async () => {
    const connections = Array.from({ length: 10 }, (_, index) => makeConnection(index + 1));
    const live = Array.from({ length: 10 }, (_, index) => makeLive(index + 1, 1));
    const { host, setLive, setConnections, listConnections } = await createRosterClient(
      connections,
      live,
    );
    await render(host);
    listConnections.mockClear();

    // Agent 4 did more, and it failed: one read of the list shows it.
    setConnections(
      connections.map((row, index) => (index === 3 ? makeConnection(4, failed(4)) : row)),
    );
    await act(async () => {
      setLive(live.map((record, index) => (index === 3 ? makeLive(4, 2) : record)));
    });
    expect(listConnections).toHaveBeenCalledTimes(1);
    expect(state(4)).toBe("failed");

    listConnections.mockClear();
    // Acting or quiet with the same activity is not new history: nothing is read.
    await act(async () => {
      setLive(
        live.map((record, index) => (index === 3 ? { ...makeLive(4, 2), acting: true } : record)),
      );
    });
    expect(listConnections).not.toHaveBeenCalled();
  });

  it("reads again for a new Home process, never for a record that went and came back unchanged", async () => {
    const { host, setLive, listConnections } = await createRosterClient(
      [makeConnection(1)],
      [makeLive(1, 3)],
    );
    await render(host);
    expect(listConnections).toHaveBeenCalledTimes(1);
    listConnections.mockClear();
    // The socket reattached: the record is gone, then said again as it was.
    await act(async () => setLive([]));
    await act(async () => setLive([makeLive(1, 3)]));
    expect(listConnections).not.toHaveBeenCalled();
    // A restarted Home counts from its own start: whatever `activity` says, it is new.
    await act(async () => setLive([makeLive(1, 3, otherEpoch)]));
    expect(listConnections).toHaveBeenCalledTimes(1);
  });

  it("reads when an agent the Home had said nothing of starts work", async () => {
    const { host, setLive, setConnections, listConnections } = await createRosterClient(
      [makeConnection(1, null)],
      [],
    );
    await render(host);
    expect(state(1)).toBe("quiet");
    listConnections.mockClear();
    setConnections([makeConnection(1, failed(1))]);
    await act(async () => setLive([makeLive(1, 1)]));
    expect(listConnections).toHaveBeenCalledTimes(1);
    expect(state(1)).toBe("failed");
  });

  it("lands a slow read while agents keep moving, then reads once more", async () => {
    const { host, setLive, setConnections, listConnections } = await createRosterClient(
      [makeConnection(1)],
      [makeLive(1, 1)],
    );
    await render(host);
    listConnections.mockClear();
    const slow = Promise.withResolvers<ListResult>();
    const next = Promise.withResolvers<ListResult>();
    listConnections.mockReturnValueOnce(slow.promise).mockReturnValueOnce(next.promise);

    // The agent did more, again and again, before the read answered: that read keeps flying,
    // so a busy agent's line is never starved, and no second read starts beside it.
    await act(async () => setLive([makeLive(1, 2)]));
    const firstSignal = listConnections.mock.calls[0]?.[1]?.signal;
    await act(async () => setLive([makeLive(1, 3)]));
    await act(async () => setLive([makeLive(1, 4)]));
    expect(firstSignal?.aborted).toBe(false);
    expect(listConnections).toHaveBeenCalledTimes(1);

    // It lands and shows; one more read covers everything that came meanwhile.
    await act(async () =>
      slow.resolve(
        rpcSuccess({ connections: [makeConnection(1, failed(1))], endedConnections: [] }),
      ),
    );
    expect(state(1)).toBe("failed");
    expect(listConnections).toHaveBeenCalledTimes(2);
    setConnections([makeConnection(1)]);
    await act(async () =>
      next.resolve(rpcSuccess({ connections: [makeConnection(1)], endedConnections: [] })),
    );
    expect(state(1)).toBe("quiet");
    expect(listConnections).toHaveBeenCalledTimes(2);
  });
});
