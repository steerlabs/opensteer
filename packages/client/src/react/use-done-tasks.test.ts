// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import type { ScopedClientMessage } from "@opensteer/protocol/personal-sync";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { HttpHostClient } from "../host/host-session-client.js";
import { createPersonalStreamCache } from "../host/personal-stream-cache.js";
import { ScopedPersonalStream } from "../host/scoped-personal-stream.js";
import { MockPersonalSocket } from "../mock/mock-personal-host.js";
import { memoryCheckpointStorage } from "../test-support/memory-checkpoint-storage.js";
import { useDoneTasks } from "./use-done-tasks.js";

type Attach = Extract<ScopedClientMessage, { type: "client.attach" }>;

const deploymentId = createId("deployment");
const viewerId = createId("user");
const sessionId = createId("authSession");
const shell = (epoch: string) => ({
  deploymentId,
  viewerId,
  epoch,
  session: {
    sessionId,
    sessionSurface: "canonical" as const,
    user: {
      id: viewerId,
      displayName: "Owner",
      email: "owner@example.test",
      image: null,
      emailVerified: true,
      disabledAt: null,
    },
    can: { createTasks: true, useVoice: true, manageComputers: true, managePrivateResources: true },
  },
  tasks: [],
  attention: [],
  attentionHasMore: false,
  visits: [],
  counts: {
    pendingRequestCount: 0,
    pendingRequestsRevision: "0",
    needsYouCount: 0,
    unreadTaskCount: 0,
  },
  activeTaskIds: [],
  activeNextBefore: null,
  recentTaskIds: [],
  nextBefore: null,
  taskCounts: { active: 0, open: 0 },
});

function cut({ generation }: { readonly generation: number }, epoch: string) {
  const address = {
    subscriptionId: "shell" as const,
    scope: { kind: "shell" } as const,
    generation,
    throughSequence: "1",
  };
  return [
    { ...address, type: "host.snapshot" as const, snapshot: shell(epoch) },
    { ...address, type: "host.synchronized" as const },
  ];
}

it("reads Done once the Home is here after a saved start, and again for a restored Home", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = memoryCheckpointStorage();
  const streamCache = createPersonalStreamCache(storage);
  const before = new ScopedPersonalStream(streamCache);
  before.attach((frame) => {
    if (frame.type !== "client.attach") return;
    queueMicrotask(() => {
      for (const message of cut(frame, crypto.randomUUID())) before.receive(message);
      before.flushCheckpoints();
    });
  });
  await vi.waitFor(() => expect(storage.values.size).toBe(1));
  before.clear(false);

  const done = vi.fn();
  const attached = Promise.withResolvers<Attach>();
  let socket!: MockPersonalSocket;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    cacheDeploymentId: deploymentId,
    capabilities: [],
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (
        url.pathname.endsWith("/tasks.page") &&
        JSON.parse(url.searchParams.get("input") ?? String(init?.body)).done
      )
        done(client.getSnapshot().connection);
      return Response.json(
        { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
        { status: 404 },
      );
    },
    savedStart: "immediate",
    streamCache,
    webSocketFactory: () =>
      (socket = new MockPersonalSocket((raw) => {
        const message = JSON.parse(raw) as ScopedClientMessage;
        if (message.type === "client.attach") attached.resolve(message);
      })),
  });
  const root = createRoot(document.createElement("div"));
  function Tasks() {
    useDoneTasks(client);
    return null;
  }
  try {
    await vi.waitFor(() => expect(client.getSnapshot().session).toBe("authenticated"));
    await act(async () => root.render(createElement(Tasks)));
    const ready = client.load();
    const attach = await attached.promise;
    expect(done).not.toHaveBeenCalled();
    // The Home came back with another history while the app was closed, and again while it is open.
    const restore = () =>
      act(async () => {
        for (const message of cut(attach, crypto.randomUUID())) socket.deliver(message);
      });
    await restore();
    await ready;
    expect(done.mock.calls).toEqual([["connected"]]);
    await restore();
    expect(done).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    client.dispose();
    vi.unstubAllGlobals();
  }
});
