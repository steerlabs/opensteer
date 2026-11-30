import { afterEach, expect, it, vi } from "vitest";
import { AgentOperationIdSchema, DeviceIdSchema, type AgentLiveWork } from "@opensteer/core";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { readTaskActivity } from "./agent-work.js";
import { HttpHostClient } from "./host-session-client.js";

/*
 * What a connected agent does now, and where, reaches the client by one notice only, on the socket
 * it arrives on: each notice is the session's whole state, a reattach drops what the client held,
 * and no read can bring an older value back.
 */

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
});

const threadId = "thr_00000000-0000-4000-8000-000000000001";
const sessionId = "ags_00000000-0000-4000-8000-000000000001";
const at = "2026-11-29T19:00:00.000Z";

async function harness(reconnectBaseDelayMs = 0) {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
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
  const tell = (
    tabId: string | null,
    state: Partial<Omit<AgentLiveWork, "threadId" | "tabId">> = {},
  ) => {
    for (const socket of host.sockets)
      socket.deliver({
        type: "host.agent-working-in",
        threadId,
        sessionId,
        tabId,
        acting: true,
        operations: [],
        connections: 0,
        lastActivityAt: at,
        ...state,
      } as never);
  };
  const record = () => client.getSnapshot().agentLiveWork?.[threadId];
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

it("drops what an agent was doing as the client attaches again, before anything is said on the new socket", async () => {
  const { tell, record, reattach } = await harness();
  tell("tab_a");
  await vi.waitFor(() => expect(record()?.tabId).toBe("tab_a"));
  await reattach();
  expect(record()).toBeUndefined();
  // The Home says it again on the new socket, as it attaches.
  tell("tab_b");
  await vi.waitFor(() => expect(record()?.tabId).toBe("tab_b"));
});

it("replaces the whole record with each notice: quiet is quiet, whatever was running before", async () => {
  const { tell, record } = await harness();
  const target = { grant: { kind: "device" as const }, name: "Helium", device: null };
  tell("tab_a", {
    operations: [
      {
        id: AgentOperationIdSchema.parse("aop_00000000-0000-4000-8000-000000000001"),
        tool: "browser_use",
        target,
        since: at,
      },
    ],
    lastTarget: target,
  });
  await vi.waitFor(() => expect(record()?.operations).toHaveLength(1));
  tell("tab_a", { acting: false, lastTarget: target });
  await vi.waitFor(() => expect(record()?.acting).toBe(false));
  expect(record()).toMatchObject({ operations: [], tabId: "tab_a", lastTarget: target });
});

it("keeps a session that names no place, and removes it only at its own end", async () => {
  const { client, tell, record } = await harness();
  tell("tab_a");
  await vi.waitFor(() => expect(record()?.tabId).toBe("tab_a"));
  const late = readTaskActivity(client, threadId);
  // The tab closed: still at work, no place; no activity read, however late, names the tab again.
  tell(null);
  await vi.waitFor(() => expect(record()?.tabId).toBeNull());
  const operations = await late.catch(() => []);
  expect(JSON.stringify(operations)).not.toContain("tab_a");
  expect(record()).toMatchObject({ tabId: null, acting: true });
  // Another session's end leaves this one (the notice after it lands on the same record); its own
  // end removes it.
  tell(null, { ended: true, sessionId: "ags_00000000-0000-4000-8000-000000000009" as never });
  tell(null, { acting: false });
  await vi.waitFor(() => expect(record()?.acting).toBe(false));
  tell(null, { ended: true, acting: false });
  await vi.waitFor(() => expect(record()).toBeUndefined());
});

it("keeps the current record when the socket repeats the same state", async () => {
  const { client, tell, reattach } = await harness();
  const computerId = DeviceIdSchema.parse("rnr_00000000-0000-4000-8000-000000000001");
  const target = { grant: { kind: "device" as const }, name: "Studio Mac", device: null };
  const place = () => client.getSnapshot().agentLiveWork?.[threadId];
  await reattach();
  tell(null, { computerId, target });
  await vi.waitFor(() => expect(place()?.target).toEqual(target));
  const first = place();
  tell(null, { computerId, target: structuredClone(target) });
  expect(place()).toBe(first);
  tell(null, { computerId, target: { ...target, name: "Notes" } });
  expect(place()?.target?.name).toBe("Notes");
});

it("shows nothing at work once the socket that said so is gone, keeping the place for Watch", async () => {
  // Reconnection held off: a phone that went offline while an agent's work ran.
  const { host, tell, record } = await harness(60_000);
  const target = { grant: { kind: "device" as const }, name: "Helium", device: null };
  tell("tab_a", {
    operations: [
      {
        id: AgentOperationIdSchema.parse("aop_00000000-0000-4000-8000-000000000002"),
        tool: "browser_use",
        target,
        since: at,
      },
    ],
    connections: 1,
    lastTarget: target,
  });
  await vi.waitFor(() => expect(record()?.operations).toHaveLength(1));
  for (const socket of host.sockets) socket.close();
  await vi.waitFor(() => expect(record()?.acting).toBe(false));
  expect(record()).toMatchObject({
    tabId: "tab_a",
    operations: [],
    connections: 0,
    lastTarget: target,
  });
});
