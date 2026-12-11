import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentOperationIdSchema, DeviceIdSchema, type AgentLive } from "@opensteer/core";
import { mockAgentLiveEpoch, mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { agentActing, agentActivityRevision, liveTargets } from "./agent-live.js";
import { HttpHostClient } from "./host-session-client.js";

/*
 * What a connected agent does now, and where, reaches the client by one notice only, on the socket
 * it arrives on: each notice is the agent's whole state, a reattach drops what the client held,
 * and no read can bring an older value back.
 */

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
});

const connectionId = mockAgentWorkAgents.working;
const at = "2026-11-29T19:00:00.000Z";
const target = { grant: { kind: "device" as const }, name: "Helium", device: null };
const running = (n: number) => ({
  id: AgentOperationIdSchema.parse(`aop_00000000-0000-4000-8000-00000000000${n}`),
  tool: "browser_use",
  target,
  since: at,
});

async function harness(reconnectBaseDelayMs = 0) {
  const host = new MockPersonalHost(
    new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") }),
  );
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    reconnectBaseDelayMs,
    fetch: (input, init) => host.fetch(input, init),
    webSocketFactory: host.connect,
  });
  disposals.push(() => {
    client.dispose();
    host.dispose();
  });
  await client.load();
  let activity = 0;
  const tell = (state: Partial<Omit<AgentLive, "connectionId">> = {}) => {
    activity += 1;
    for (const socket of host.sockets)
      socket.deliver({
        type: "host.agent-live",
        connectionId,
        activity,
        epoch: mockAgentLiveEpoch,
        acting: true,
        operations: [],
        connections: 0,
        lastActivityAt: at,
        place: null,
        ...state,
      });
  };
  const record = () => client.getSnapshot().agentLive?.[connectionId];
  const reattach = async () => {
    const before = [...host.sockets];
    for (const socket of host.sockets) socket.close();
    await vi.waitFor(() => {
      expect([...host.sockets].some((socket) => !before.includes(socket))).toBe(true);
      expect(client.getSnapshot().connection).toBe("connected");
    });
  };
  return { client, host, tell, record, reattach };
}

describe("an agent's live record on the socket", () => {
  it("drops what agents were doing as the client attaches again, before anything is said on the new socket", async () => {
    const { tell, record, reattach } = await harness();
    tell({ place: { kind: "tab", tabId: "tab_a" as never } });
    await vi.waitFor(() => expect(record()?.place).toEqual({ kind: "tab", tabId: "tab_a" }));
    await reattach();
    expect(record()).toBeUndefined();
    // The Home says it again on the new socket, as it attaches.
    tell({ place: { kind: "tab", tabId: "tab_b" as never } });
    await vi.waitFor(() => expect(record()?.place).toEqual({ kind: "tab", tabId: "tab_b" }));
  });

  it("replaces the whole record with each notice: quiet is quiet, whatever was running before", async () => {
    const { tell, record } = await harness();
    const place = { kind: "tab" as const, tabId: "tab_a" as never };
    tell({ operations: [running(1)], lastTarget: target, place });
    await vi.waitFor(() => expect(record()?.operations).toHaveLength(1));
    tell({ acting: false, lastTarget: target, place });
    await vi.waitFor(() => expect(record()?.acting).toBe(false));
    expect(record()).toMatchObject({ operations: [], place, lastTarget: target, activity: 2 });
  });

  it("keeps the current record when the socket repeats the same state", async () => {
    const { client, host } = await harness();
    const computerId = DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-000000000001");
    const notice = {
      type: "host.agent-live" as const,
      connectionId,
      activity: 4,
      epoch: mockAgentLiveEpoch,
      acting: true,
      operations: [],
      connections: 0,
      place: { kind: "computer" as const, computerId, target },
    };
    const record = () => client.getSnapshot().agentLive?.[connectionId];
    for (const socket of host.sockets) socket.deliver(notice);
    await vi.waitFor(() => expect(record()?.place).toMatchObject({ computerId }));
    const first = record();
    for (const socket of host.sockets) socket.deliver(structuredClone(notice));
    expect(record()).toBe(first);
    for (const socket of host.sockets)
      socket.deliver({
        ...notice,
        activity: 5,
        place: { ...notice.place, target: { ...target, name: "Notes" } },
      });
    expect(record()?.place).toMatchObject({ target: { name: "Notes" } });
  });

  it("shows nothing at work once the socket that said so is gone, keeping the place for Watch", async () => {
    // Reconnection held off: a phone that went offline while an agent's work ran.
    const { host, tell, record } = await harness(60_000);
    const place = { kind: "tab" as const, tabId: "tab_a" as never };
    tell({ operations: [running(2)], connections: 1, lastTarget: target, place });
    await vi.waitFor(() => expect(record()?.operations).toHaveLength(1));
    for (const socket of host.sockets) socket.close();
    await vi.waitFor(() => expect(record()?.acting).toBe(false));
    expect(record()).toMatchObject({ place, operations: [], connections: 0, lastTarget: target });
    expect(agentActing(record() ?? null)).toBe(false);
  });

  it("sends Stop and Resume as the person's commands, and the Home answers each once", async () => {
    const { client } = await harness();
    const stoppedAt = async () => {
      const listed = await client.rpc["connections.list"]({});
      if (!listed.ok) throw new Error(listed.error.message);
      return listed.data.connections.find(({ id }) => id === connectionId)?.stoppedAt;
    };
    await expect(client.agentStop(connectionId)).resolves.toBe(true);
    expect(await stoppedAt()).toBeTruthy();
    await expect(client.agentStop(connectionId)).resolves.toBe(false);
    await expect(client.agentResume(connectionId)).resolves.toBe(true);
    expect(await stoppedAt()).toBeNull();
    await expect(client.agentResume(connectionId)).resolves.toBe(false);
  });
});

describe("reading an agent's live record", () => {
  const live = (patch: Partial<AgentLive> = {}): AgentLive => ({
    connectionId,
    activity: 7,
    epoch: mockAgentLiveEpoch,
    acting: true,
    operations: [],
    connections: 0,
    place: null,
    ...patch,
  });

  it("says it works only when the Home says it acts", () => {
    expect(agentActing(live())).toBe(true);
    // Its work is open and something ran a moment ago, but the Home says nothing runs.
    expect(agentActing(live({ acting: false, operations: [running(1)], connections: 1 }))).toBe(
      false,
    );
    expect(agentActing(null)).toBe(false);
  });

  it("names its running work's places, else where it last worked", () => {
    const work = { ...target, name: "Work" };
    expect(liveTargets(live({ operations: [running(1)], lastTarget: work }))).toEqual([target]);
    expect(liveTargets(live({ lastTarget: work }))).toEqual([work]);
    expect(liveTargets(live())).toEqual([]);
    expect(liveTargets(null)).toEqual([]);
  });

  it("moves its revision with its activity and with a new Home process, and has none unsaid", () => {
    const first = agentActivityRevision(live());
    expect(agentActivityRevision(live())).toBe(first);
    expect(agentActivityRevision(live({ acting: false, place: null }))).toBe(first);
    expect(agentActivityRevision(live({ activity: 8 }))).not.toBe(first);
    expect(agentActivityRevision(live({ epoch: "0f1c2a4e-3b5d-4c7e-9f80-1a2b3c4d5e6f" }))).not.toBe(
      first,
    );
    expect(agentActivityRevision(null)).toBeNull();
  });
});
