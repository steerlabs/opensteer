import { afterEach, expect, it, vi } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import { MockPersonalHost } from "../mock/mock-personal-host.js";
import { requestDecision } from "./client.js";
import type { ScopedClientMessage } from "@opensteer/protocol/personal-sync";
import { memoryCheckpointStorage } from "../test-support/memory-checkpoint-storage.js";
import type { HostSnapshot } from "./client.js";
import { HttpHostClient } from "./host-session-client.js";
import { createHostSelection, hostSnapshotStore } from "./host-snapshot-store.js";
import { createPersonalStreamCache } from "./personal-stream-cache.js";
import { taskList } from "./task-list.js";
import { accountGettingReady } from "./thread-placement.js";

/*
 * The real client over the scoped wire: every value comes from protocol frames and Host reads,
 * never from the mock's own model, so a HostSnapshot field nothing fills shows up here.
 */

const open: { client: HttpHostClient; host: MockPersonalHost }[] = [];
afterEach(() => {
  for (const { client, host } of open.splice(0)) {
    client.dispose();
    host.dispose();
  }
});

async function connect(seed = new MockHostClient({ latencyMs: 0 })) {
  const host = new MockPersonalHost(seed);
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: host.fetch,
    webSocketFactory: host.connect,
    capabilities: [],
  });
  open.push({ client, host });
  await client.load();
  return { client, host };
}

it("lists the Requests this person answers, and drops one once it is answered", async () => {
  const { client, host } = await connect();
  const pending = host.client.getSnapshot().waitingRequests;
  expect(pending.length).toBeGreaterThan(0);
  await vi.waitFor(() =>
    expect(
      client
        .getSnapshot()
        .waitingRequests.map(({ request }) => request.id)
        .sort(),
    ).toEqual(pending.map(({ request }) => request.id).sort()),
  );
  const answered = client
    .getSnapshot()
    .waitingRequests.find(({ request }) => request.kind === "plugin.approval")!;
  const command = {
    type: "request.respond",
    idempotencyKey: "answer-approval",
    ...requestDecision(answered.request),
    response: { kind: "external", value: { decision: "declined" } },
  } as const;
  await expect(
    client.dispatch({
      ...command,
      idempotencyKey: "stale-approval",
      expectedRevision: String(BigInt(command.expectedRevision) + 1n),
    }),
  ).rejects.toMatchObject({ code: "conflict", reason: "request-changed" });
  expect(
    host.client
      .getSnapshot()
      .waitingRequests.some(({ request }) => request.id === answered.request.id),
  ).toBe(true);
  await client.dispatch(command);
  await vi.waitFor(() =>
    expect(
      client
        .getSnapshot()
        .waitingRequests.some(({ request }) => request.id === answered.request.id),
    ).toBe(false),
  );
});

it("fills every snapshot field the UI reads while a task works, asks and queues", async () => {
  const { client, host } = await connect(new MockHostClient({ latencyMs: 0, places: "absent" }));
  // No watches: the guard reads through the same selection path every screen's hooks use, and
  // reading a resource-backed field is what asks for it.
  const screen = createHostSelection(
    hostSnapshotStore(client),
    (snapshot: HostSnapshot) => snapshot,
  );
  const releases: (() => void)[] = [screen.subscribe(() => undefined)];
  const handedOut = Object.values(host.client.getSnapshot().assignments)[0]!;
  const thread = host.client
    .getSnapshot()
    .threads.find(({ id }) => id === handedOut.parentThreadId)!;
  const [toolThreadId] = Object.entries(host.client.getSnapshot().transcripts).find(([, entries]) =>
    entries.some((entry) => entry.kind === "tool"),
  )!;
  releases.push(client.observeThread(thread.id), client.observeThread(toolThreadId));
  await client.dispatch({
    type: "thread.sendMessage",
    threadId: thread.id,
    idempotencyKey: "queued-follow-up",
    content: [{ type: "text", text: "Also check Android" }],
    delivery: "queue",
  });
  try {
    await vi.waitFor(() => {
      const snapshot = screen.getSnapshot();
      const view = client.getThreadTranscript(thread.id)!.getSnapshot();
      expect({
        connection: snapshot.connection,
        user: snapshot.user !== null,
        thread: snapshot.threads.some(({ id }) => id === thread.id),
        listed: snapshot.tasks?.entries.some((entry) => entry.thread.id === thread.id),
        active: snapshot.activeTasks.some((entry) => entry.thread.id === thread.id),
        waitingRequests: snapshot.waitingRequests.length > 0,
        attention: (snapshot.attentionSummaries?.length ?? 0) > 0,
        needsYouCount: (snapshot.needsYouCount ?? 0) > 0,
        settings: snapshot.personalSettings !== null,
        identity: snapshot.identityConfig !== null,
        machines: snapshot.machines.length > 0,
        environments: snapshot.environments.length > 0,
        harnesses: snapshot.harnesses.length > 0,
        ownerProfile:
          JSON.stringify(snapshot.ownerProfile) ===
          JSON.stringify(host.client.getSnapshot().ownerProfile),
        tabs: snapshot.tabs.complete,
        subagents: view.entries.some((entry) => entry.kind === "node"),
        assignment: snapshot.assignments[handedOut.id] !== undefined,
        tool: client
          .getThreadTranscript(toolThreadId)!
          .getSnapshot()
          .entries.some((entry) => entry.kind === "tool"),
        requests: view.requests.length > 0,
        runs: view.runQueue.some((run) => run.threadId === thread.id),
        queued: view.inputQueue?.items.some((item) =>
          JSON.stringify(item).includes("Also check Android"),
        ),
      }).toEqual({
        connection: "connected",
        user: true,
        thread: true,
        listed: true,
        active: true,
        waitingRequests: true,
        attention: true,
        needsYouCount: true,
        settings: true,
        identity: true,
        machines: true,
        environments: true,
        harnesses: true,
        ownerProfile: true,
        tabs: true,
        subagents: true,
        assignment: true,
        tool: true,
        requests: true,
        runs: true,
        queued: true,
      });
    });
    const view = () => client.getThreadTranscript(thread.id)!.getSnapshot();
    const run = view().runQueue.find((entry) => entry.threadId === thread.id)!;
    await client.dispatch({
      type: "run.interrupt",
      threadId: thread.id,
      runId: run.id,
      idempotencyKey: "finish",
    });
    await vi.waitFor(() => {
      expect(view().runQueue.some(({ id }) => id === run.id)).toBe(false);
      expect(client.getSnapshot().activeTasks.some((entry) => entry.thread.id === thread.id)).toBe(
        false,
      );
    });
  } finally {
    for (const release of releases) release();
  }
});

it("reads watched resources beside the socket's attach on a cold start, and once", async () => {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const reads: string[] = [];
  let readsAtAttach: string[] | undefined;
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/resources.detail.get"))
        reads.push(JSON.parse(url.searchParams.get("input")!).kind);
      return host.fetch(input, init);
    },
    webSocketFactory: () => {
      const socket = host.connect();
      const send = socket.send.bind(socket);
      socket.send = (data: string) => {
        if (JSON.parse(data).type === "client.attach") readsAtAttach ??= [...reads];
        send(data);
      };
      return socket;
    },
    capabilities: [],
  });
  open.push({ client, host });
  // A screen mounted before the socket opens reads these; reading is what asks for them.
  const kinds = ["environment", "harness-catalog", "identity", "settings"] as const;
  const mounted = client.getSnapshot();
  void [mounted.environments, mounted.identityConfig, mounted.personalSettings];
  await client.load();
  // Main painted these from the same read as the shell; they must not wait for the push.
  expect(readsAtAttach?.sort()).toEqual([...kinds]);
  await vi.waitFor(() => {
    const shown = client.getSnapshot();
    expect(shown.personalSettings).not.toBeNull();
    expect(shown.identityConfig).not.toBeNull();
    expect(shown.environments.length).toBeGreaterThan(0);
  });
  // The Host's revision push matches what was read, so nothing is read twice.
  await client.refresh();
  expect(reads.sort()).toEqual([...kinds]);
});

it("moves only the published plugin's view version, so an open plugin page rereads", async () => {
  const { client, host } = await connect();
  const published = "app_00000000-0000-4000-8000-000000000001";
  const other = "app_00000000-0000-4000-8000-000000000002";
  const before = client.getSnapshot().pluginViewVersions ?? {};
  const [socket] = host.sockets;
  socket!.deliver({
    type: "host.plugins-changed",
    pluginIds: [published],
    viewPluginIds: [published],
  } as never);
  await vi.waitFor(() =>
    expect(client.getSnapshot().pluginViewVersions?.[published]).toBe((before[published] ?? 0) + 1),
  );
  expect(client.getSnapshot().pluginViewVersions?.[other]).toBeUndefined();
});

it("keeps open plugin views untouched on metadata-only host.plugins-changed notices", async () => {
  const { client, host } = await connect();
  const pluginId = "app_00000000-0000-4000-8000-000000000001";
  const otherId = "app_00000000-0000-4000-8000-000000000002";
  const [socket] = host.sockets;
  const seen: unknown[] = [];
  const stop = client.subscribePluginsChanged((notice) => seen.push(notice));
  const before = client.getSnapshot();

  // Hosted deploy progress / share-link updates carry viewPluginIds: [].
  socket!.deliver({
    type: "host.plugins-changed",
    pluginIds: [pluginId],
    viewPluginIds: [],
  } as never);
  await vi.waitFor(() =>
    expect(client.getSnapshot().pluginRecordVersions?.[pluginId]).toBe(
      (before.pluginRecordVersions?.[pluginId] ?? 0) + 1,
    ),
  );
  const afterMetadata = client.getSnapshot();
  expect(afterMetadata.pluginsRevision).toBe(before.pluginsRevision + 1);
  expect(afterMetadata.pluginsResyncRevision).toBe(before.pluginsResyncRevision);
  expect(afterMetadata.pluginRecordVersions?.[otherId]).toBeUndefined();
  expect(afterMetadata.pluginViewVersions?.[pluginId]).toBe(before.pluginViewVersions?.[pluginId]);
  expect(seen.at(-1)).toMatchObject({
    type: "host.plugins-changed",
    pluginIds: [pluginId],
    viewPluginIds: [],
  });

  // Omitting viewPluginIds also updates only the named plugin record, never its open view.
  socket!.deliver({
    type: "host.plugins-changed",
    pluginIds: [pluginId],
  } as never);
  await vi.waitFor(() =>
    expect(client.getSnapshot().pluginRecordVersions?.[pluginId]).toBe(
      (afterMetadata.pluginRecordVersions?.[pluginId] ?? 0) + 1,
    ),
  );
  const afterRecordOnly = client.getSnapshot();
  expect(afterRecordOnly.pluginsResyncRevision).toBe(afterMetadata.pluginsResyncRevision);
  expect(afterRecordOnly.pluginViewVersions?.[pluginId]).toBe(
    before.pluginViewVersions?.[pluginId],
  );

  // Content/runtime updates name the plugin in viewPluginIds and bump its view version.
  socket!.deliver({
    type: "host.plugins-changed",
    pluginIds: [pluginId],
    viewPluginIds: [pluginId],
  } as never);
  await vi.waitFor(() =>
    expect(client.getSnapshot().pluginViewVersions?.[pluginId]).toBe(
      (before.pluginViewVersions?.[pluginId] ?? 0) + 1,
    ),
  );
  const afterView = client.getSnapshot();
  expect(afterView.pluginRecordVersions?.[pluginId]).toBe(
    (afterRecordOnly.pluginRecordVersions?.[pluginId] ?? 0) + 1,
  );
  expect(afterView.pluginViewVersions?.[otherId]).toBeUndefined();

  // Omitting pluginIds resyncs every mounted record without reloading open views.
  socket!.deliver({ type: "host.plugins-changed" } as never);
  await vi.waitFor(() =>
    expect(client.getSnapshot().pluginsResyncRevision).toBe(
      (afterView.pluginsResyncRevision ?? 0) + 1,
    ),
  );
  const afterBroad = client.getSnapshot();
  expect(afterBroad.pluginsRevision).toBe(afterView.pluginsRevision + 1);
  expect(afterBroad.pluginViewVersions?.[pluginId]).toBe(afterView.pluginViewVersions?.[pluginId]);

  // Reconnect after a notice gap resyncs the plugin list and open reads.
  const beforeReconnect = client.getSnapshot();
  socket!.close();
  await vi.waitFor(() =>
    expect(client.getSnapshot().pluginsResyncRevision).toBe(
      (beforeReconnect.pluginsResyncRevision ?? 0) + 1,
    ),
  );
  const afterReconnect = client.getSnapshot();
  expect(afterReconnect.pluginsRevision).toBeGreaterThan(beforeReconnect.pluginsRevision);
  stop();
});

it("a warm start from cache claims no resource it does not hold, reads each once beside the attach", async () => {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const storage = memoryCheckpointStorage();
  const kinds = ["environment", "harness-catalog", "identity", "settings"] as const;
  const start = () => {
    const reads: string[] = [];
    const attaches: Extract<ScopedClientMessage, { type: "client.attach" }>[] = [];
    let readsAtAttach: string[] | undefined;
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      streamCache: createPersonalStreamCache(storage),
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/resources.detail.get"))
          reads.push(JSON.parse(url.searchParams.get("input")!).kind);
        return host.fetch(input, init);
      },
      webSocketFactory: () => {
        const socket = host.connect();
        const send = socket.send.bind(socket);
        socket.send = (data: string) => {
          const frame = JSON.parse(data) as ScopedClientMessage;
          if (frame.type === "client.attach") {
            attaches.push(frame);
            readsAtAttach ??= [...reads];
          }
          send(data);
        };
        return socket;
      },
      capabilities: [],
    });
    open.push({ client, host });
    const mounted = client.getSnapshot();
    void [mounted.environments, mounted.identityConfig, mounted.personalSettings];
    return { client, reads, attaches, readsAtAttach: () => readsAtAttach };
  };
  const first = start();
  await first.client.load();
  await vi.waitFor(() => expect(first.client.getSnapshot().personalSettings).not.toBeNull());
  first.client.flushSavedState();
  await vi.waitFor(() =>
    expect([...storage.values.keys()].some((key) => key.includes("shell"))).toBe(true),
  );

  const warm = start();
  await warm.client.load();
  // The saved shell resumes; resources were never saved, so none is claimed or painted from disk.
  expect(warm.attaches[0]?.cursor).toBeDefined();
  expect(warm.attaches[0]?.installed).toEqual({});
  expect(warm.readsAtAttach()?.sort()).toEqual([...kinds]);
  await vi.waitFor(() => {
    const shown = warm.client.getSnapshot();
    expect(shown.personalSettings).toEqual(host.client.getSnapshot().personalSettings);
    expect(shown.identityConfig).not.toBeNull();
    expect(shown.environments.length).toBeGreaterThan(0);
  });
  await warm.client.refresh();
  expect(warm.reads.sort()).toEqual([...kinds]);
});

it("says a queued task's account is getting ready in the task list, from its shell row", async () => {
  const seed = new MockHostClient({ latencyMs: 0, places: "absent" });
  await seed.load();
  const base = seed.getSnapshot();
  const thread = base.threads.find(
    ({ id, listed, harnessInstanceId }) =>
      listed &&
      base.harnesses.some((harness) => harness.id === harnessInstanceId) &&
      !Object.values(base.assignments).some(({ parentThreadId }) => parentThreadId === id) &&
      !base.waitingRequests.some(({ request }) => request.originatingThreadId === id),
  )!;
  const harness = base.harnesses.find(({ id }) => id === thread.harnessInstanceId)!;
  const { client, host } = await connect(seed);
  host.client.mockAccountPreparing(thread.id);
  await vi.waitFor(() =>
    expect(
      taskList(client.getSnapshot()).working.find((row) => row.threadId === thread.id)?.line,
    ).toBe(accountGettingReady(harness.name)),
  );
});

it("says accounts are unknown, not absent, until the first accounts read lands", async () => {
  const host = new MockPersonalHost(new MockHostClient({ latencyMs: 0 }));
  const held = Promise.withResolvers<void>();
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (
        url.pathname.endsWith("/resources.detail.get") &&
        JSON.parse(url.searchParams.get("input")!).kind === "harness"
      )
        await held.promise;
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
    capabilities: [],
  });
  open.push({ client, host });
  await client.load();
  // Home reads the accounts as it mounts.
  expect(client.getSnapshot().harnesses).toEqual([]);
  expect(client.getSnapshot().loadedResources).not.toContain("harness");
  held.resolve();
  await vi.waitFor(() => expect(client.getSnapshot().loadedResources).toContain("harness"));
  expect(client.getSnapshot().harnesses.length).toBeGreaterThan(0);
});

it("lists waiting Requests from the Host's pending count when the bounded attention shows none, and retries a failed read", async () => {
  const seed = new MockHostClient({ latencyMs: 0 });
  await seed.load();
  const base = seed.getSnapshot();
  // The shell's attention prefix is full of other asks: no Request row, a positive count.
  vi.spyOn(seed, "getSnapshot").mockReturnValue({ ...base, needsYou: null });
  const host = new MockPersonalHost(seed);
  let failures = 1;
  const listCalls: string[] = [];
  const client = new HttpHostClient({
    baseUrl: "http://scoped-host",
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith("/requests.list")) listCalls.push(String(failures));
      if (url.pathname.endsWith("/requests.list") && failures-- > 0)
        return Response.json({
          ok: false,
          error: { code: "timeout", message: "Host busy", retryable: true },
        });
      return host.fetch(input, init);
    },
    webSocketFactory: host.connect,
    capabilities: [],
  });
  open.push({ client, host });
  await client.load();
  expect(client.getSnapshot().attentionSummaries ?? []).toEqual([]);
  await vi.waitFor(() => expect(failures).toBeLessThan(1), { timeout: 2_000 });
  await vi.waitFor(
    () =>
      expect(
        client
          .getSnapshot()
          .waitingRequests.map(({ request }) => request.id)
          .sort(),
      ).toEqual(base.waitingRequests.map(({ request }) => request.id).sort()),
    { timeout: 4_000 },
  );
  expect(listCalls).toEqual(["1", "0"]);
});
