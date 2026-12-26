// @vitest-environment happy-dom
import { createId } from "@opensteer/core";
import type { ScopedClientMessage } from "@opensteer/protocol/personal-sync";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { mainDoneTasks } from "../host/client.js";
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

const empty = {
  asOfSequence: "1",
  tasks: [],
  window: { nextBefore: null, hasMore: false, totalItems: 0, byteCount: 0, itemCount: 0 },
};
const page = () => Response.json({ ok: true, data: empty });
const unreadable = () =>
  Response.json(
    { ok: false, error: { code: "not_found", message: "Unavailable", retryable: false } },
    { status: 404 },
  );

/** A client started from a saved list, and every read of Done it makes. */
async function savedStart(reply: () => Response) {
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

  const done = vi.fn((_connection: string) => reply());
  const attached = Promise.withResolvers<Attach>();
  let socket!: MockPersonalSocket;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    cacheDeploymentId: deploymentId,
    capabilities: [],
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname.endsWith("/tasks.page") &&
        JSON.parse(url.searchParams.get("input") ?? String(init?.body)).done
        ? done(client.getSnapshot().connection)
        : unreadable();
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
  await vi.waitFor(() => expect(client.getSnapshot().session).toBe("authenticated"));
  return {
    client,
    done,
    /** As many screens as show Done. */
    show: (screens: number) =>
      act(async () =>
        root.render(Array.from({ length: screens }, (_, key) => createElement(Tasks, { key }))),
      ),
    /** The Home, back with another history. */
    restore: async () => {
      const attach = await attached.promise;
      await act(async () => {
        for (const message of cut(attach, crypto.randomUUID())) socket.deliver(message);
      });
    },
    end() {
      act(() => root.unmount());
      client.dispose();
      vi.unstubAllGlobals();
    },
  };
}

it("reads Done once the Home is here after a saved start, and again for a restored Home", async () => {
  const f = await savedStart(unreadable);
  try {
    await f.show(1);
    const ready = f.client.load();
    expect(f.done).not.toHaveBeenCalled();
    // The Home came back with another history while the app was closed, and again while it is open.
    await f.restore();
    await ready;
    expect(f.done.mock.calls).toEqual([["connected"]]);
    await f.restore();
    expect(f.done).toHaveBeenCalledTimes(2);
  } finally {
    f.end();
  }
});

it("reads Done once for two screens that show it, and keeps the page that came", async () => {
  const f = await savedStart(page);
  try {
    const ready = f.client.load();
    await f.show(1);
    await f.restore();
    await ready;
    await f.show(2);
    f.done.mockClear();
    // Only one answer is to be had: a second question would lose it.
    f.done.mockImplementation(unreadable).mockImplementationOnce(page);
    await f.restore();
    expect(f.done).toHaveBeenCalledOnce();
    expect(f.client.getSnapshot().doneTasks[mainDoneTasks]).toBeDefined();
    // Opened later, it is read again.
    await act(async () => f.client.loadDoneTasks().catch(() => undefined));
    expect(f.done).toHaveBeenCalledTimes(2);
  } finally {
    f.end();
  }
});
