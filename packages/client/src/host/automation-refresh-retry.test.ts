import { ThreadIdSchema } from "@opensteer/core";
import { expect, it, vi } from "vitest";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { HttpHostClient, unwrapRpcResult } from "./host-session-client.js";
import { taskFamily } from "./task-family.js";

it("shows a newly added automation after a transient refresh failure on an open task", async () => {
  const host = new MockPersonalHost();
  const threadId = ThreadIdSchema.parse(
    host.client.getSnapshot().threads.find(({ listed }) => listed)!.id,
  );
  const seed = unwrapRpcResult(await host.client.rpc["triggers.list"]({})).triggers[0]!;
  const automation = { ...seed, anchorThreadId: threadId, status: "active" as const };
  vi.useFakeTimers();
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: host.fetch,
    webSocketFactory: () => host.connect(),
  });
  const list = vi
    .fn<(typeof client.rpc)["triggers.list"]>()
    .mockResolvedValueOnce({ ok: true, data: { triggers: [] } })
    .mockResolvedValueOnce({
      ok: false,
      error: { code: "internal", message: "Try again", retryable: true },
    })
    .mockResolvedValue({ ok: true, data: { triggers: [automation] } });
  Object.defineProperty(client.rpc, "triggers.list", { value: list });
  try {
    client.activateThread(threadId);
    const initial = client.load();
    await vi.advanceTimersByTimeAsync(0);
    await initial;
    await vi.waitFor(() => expect(client.getSnapshot().threadAutomations[threadId]).toEqual([]));
    expect(list).toHaveBeenCalledTimes(1);
    for (const socket of host.sockets) socket.deliver({ type: "host.triggers-changed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    const family = taskFamily(client.getSnapshot(), threadId);
    expect(family.automations.map(({ id }) => id)).toEqual([seed.id]);
  } finally {
    client.dispose();
    host.dispose();
    vi.useRealTimers();
  }
});

it("retries immediately when a fresh triggers-changed notice arrives during retry backoff", async () => {
  const host = new MockPersonalHost();
  const threadId = ThreadIdSchema.parse(
    host.client.getSnapshot().threads.find(({ listed }) => listed)!.id,
  );
  const seed = unwrapRpcResult(await host.client.rpc["triggers.list"]({})).triggers[0]!;
  const automation = { ...seed, anchorThreadId: threadId, status: "active" as const };
  vi.useFakeTimers();
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    capabilities: [],
    fetch: host.fetch,
    webSocketFactory: () => host.connect(),
  });
  const list = vi
    .fn<(typeof client.rpc)["triggers.list"]>()
    .mockResolvedValueOnce({ ok: true, data: { triggers: [] } })
    .mockResolvedValueOnce({
      ok: false,
      error: { code: "internal", message: "Try again", retryable: true },
    })
    .mockResolvedValue({ ok: true, data: { triggers: [automation] } });
  Object.defineProperty(client.rpc, "triggers.list", { value: list });
  try {
    client.activateThread(threadId);
    const initial = client.load();
    await vi.advanceTimersByTimeAsync(0);
    await initial;
    await vi.waitFor(() => expect(client.getSnapshot().threadAutomations[threadId]).toEqual([]));
    for (const socket of host.sockets) socket.deliver({ type: "host.triggers-changed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(2);
    // A second notice arrives before the 1s backoff elapses and triggers an immediate refresh.
    for (const socket of host.sockets) socket.deliver({ type: "host.triggers-changed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(list).toHaveBeenCalledTimes(3);
    expect(taskFamily(client.getSnapshot(), threadId).automations.map(({ id }) => id)).toEqual([
      seed.id,
    ]);
  } finally {
    client.dispose();
    host.dispose();
    vi.useRealTimers();
  }
});
