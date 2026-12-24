import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createId,
  OpensteerError,
  parseReferenceHref,
  ThreadIdSchema,
  type AgentEventView,
  type ReferenceId,
} from "@opensteer/core";
import type {
  AvailableReference,
  ReferenceResolveInput,
  ReferenceResolveResult,
} from "@opensteer/protocol";
import type { TranscriptFixtureSnapshot } from "../host/client.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { ReferenceStore } from "./store.js";
import { localReference } from "./local.js";
import { refTarget } from "./destination.js";

const fixture = new MockHostClient({ latencyMs: 0 });
const base = fixture.getSnapshot();
fixture.dispose();
const stores: ReferenceStore[] = [];
afterEach(() => {
  for (const store of stores) store.dispose();
  stores.length = 0;
  vi.useRealTimers();
});
function setup() {
  vi.useFakeTimers({ toFake: ["Date"] });
  let snapshot: TranscriptFixtureSnapshot = {
    ...base,
    session: "authenticated",
    connection: "connected",
    threads: [],
    activeTasks: [],
    tasks: null,
    doneTasks: {},
    transcripts: {},
    requests: {},
    waitingRequests: [],
    inputQueues: {},
    threadAutomations: {},
    machines: [],
  };
  let changed = () => {};
  const calls: {
    input: ReferenceResolveInput;
    signal: AbortSignal | undefined;
    answer: ReturnType<typeof Promise.withResolvers<ReferenceResolveResult>>;
  }[] = [];
  const read = vi.fn((input: ReferenceResolveInput, signal?: AbortSignal) => {
    const answer = Promise.withResolvers<ReferenceResolveResult>();
    calls.push({ input, signal, answer });
    return answer.promise;
  });
  const store = new ReferenceStore({
    resolveReferences: read,
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      changed = listener;
      return () => {
        changed = () => {};
      };
    },
  });
  stores.push(store);
  return {
    store,
    read,
    calls,
    snapshot: () => snapshot,
    update: (patch: Partial<TranscriptFixtureSnapshot>) => {
      snapshot = { ...snapshot, ...patch };
      changed();
    },
  };
}
const task = (id: ReferenceId, title = "Resolved"): AvailableReference => ({
  status: "available",
  kind: "task",
  id: ThreadIdSchema.parse(id),
  title,
});
async function called(calls: readonly unknown[], count: number) {
  await vi.waitFor(() => expect(calls).toHaveLength(count), { timeout: 1000 });
}
function threadEvent(threadId: string, type: "thread.state-changed"): AgentEventView {
  return {
    type,
    threadId,
    data: { title: "Renamed", status: "completed", inputQueuePaused: false, pendingRequests: 0 },
  } as unknown as AgentEventView;
}
it("uses genuinely held metadata without RPC, including hidden chips, and keeps snapshots stable", async () => {
  const { store, read, update } = setup();
  const thread = { ...base.threads[0]!, id: createId("thread"), title: "Held **title**" };
  update({ threads: [thread] });
  const ref = parseReferenceHref(`opensteer:${thread.id}`)!;
  const first = store.read(ref.id);
  store.subscribe(ref.id, () => {}, { enabled: false });
  store.subscribe(ref.id, () => {});
  await Promise.resolve();
  expect(first).toMatchObject({ state: "available", value: { title: "Held title" } });
  expect(store.read(ref.id)).toBe(first);
  expect(read).not.toHaveBeenCalled();
  expect(
    localReference(
      { ...base, transcripts: {}, inputQueues: {} },
      { kind: "run", id: createId("run") },
    ),
  ).toBeNull();
});
it("shares a microtask batch across consumers, deduplicates IDs and splits 65 with only one flight", async () => {
  const { store, calls } = setup();
  const ids = Array.from({ length: 65 }, () => createId("thread"));
  for (const id of ids) store.subscribe(id, () => {});
  store.subscribe(ids[0]!, () => {});
  expect(calls).toHaveLength(0);
  await called(calls, 1);
  expect(calls[0]!.input.ids).toEqual(ids.slice(0, 64));
  const extra = createId("thread");
  store.subscribe(extra, () => {});
  await Promise.resolve();
  expect(calls).toHaveLength(1);
  calls[0]!.answer.resolve({ results: ids.slice(0, 64).map((id) => task(id)) });
  await called(calls, 2);
  expect(calls[1]!.input.ids).toEqual([ids[64], extra]);
  calls[1]!.answer.resolve({ results: [task(ids[64]!), task(extra)] });
  await vi.waitFor(() => expect(store.read(extra).state).toBe("available"), { timeout: 1000 });
});
it("does no work for hidden or released chips and resolves on visibility retention", async () => {
  const { store, calls } = setup();
  const id = createId("thread");
  store.subscribe(id, () => {}, { enabled: false });
  const release = store.subscribe(id, () => {});
  release();
  await Promise.resolve();
  expect(calls).toHaveLength(0);
  store.subscribe(id, () => {});
  await called(calls, 1);
  calls[0]!.answer.resolve({ results: [task(id)] });
});
it.each([new Error("offline"), new OpensteerError({ code: "unauthorized", message: "Sign in" })])(
  "keeps failed lookups clickable and retries only on open/recovery: %s",
  async (error) => {
    const { store, calls } = setup();
    const id = createId("thread");
    store.subscribe(id, () => {});
    await called(calls, 1);
    calls[0]!.answer.reject(error);
    await vi.waitFor(() => expect(store.read(id).state).toBe("failed"), { timeout: 1000 });
    store.read(id);
    store.subscribe(id, () => {});
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    const retry = store.resolve(id);
    await called(calls, 2);
    calls[1]!.answer.resolve({ results: [task(id)] });
    expect(await retry).toMatchObject({ status: "available" });
  },
);
it.each(["available", "unavailable"] as const)(
  "revalidates cached %s after 30 seconds only on mount/open",
  async (status) => {
    const { store, calls } = setup();
    const id = createId("thread");
    const first = store.resolve(id);
    await called(calls, 1);
    calls[0]!.answer.resolve({ results: [status === "available" ? task(id) : { status, id }] });
    await first;
    const release = store.subscribe(id, () => {});
    vi.setSystemTime(Date.now() + 30_001);
    store.read(id);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    release();
    store.subscribe(id, () => {});
    await called(calls, 2);
    calls[1]!.answer.resolve({ results: [task(id, "New")] });
  },
);
it("tracks held renames without unrelated redraws", async () => {
  const { store, update } = setup();
  const id = createId("thread");
  const thread = { ...base.threads[0]!, id, title: "Old" };
  update({ threads: [thread] });
  const listener = vi.fn();
  store.subscribe(id, listener);
  update({ revision: 1000 });
  expect(listener).not.toHaveBeenCalled();
  update({ threads: [{ ...thread, title: "Renamed" }] });
  expect(store.read(id)).toMatchObject({ value: { title: "Renamed" } });
  expect(listener).toHaveBeenCalledTimes(1);
});
it("invalidates dependent titles and merges the next batch", async () => {
  const { store, calls } = setup();
  const threadId = createId("thread"),
    id = createId("message");
  const first = store.resolve(id);
  await called(calls, 1);
  calls[0]!.answer.resolve({
    results: [
      {
        status: "available",
        kind: "message",
        id,
        threadId,
        location: "transcript",
        title: "Message · Old",
      },
    ],
  });
  await first;
  store.subscribe(id, () => {});
  store.accept(threadEvent(threadId, "thread.state-changed"));
  await called(calls, 2);
});
it("refreshes visible remote entries on reconnect and out-of-band revisions", async () => {
  const { store, calls, update } = setup();
  const id = createId("thread");
  const promise = store.resolve(id);
  await called(calls, 1);
  calls[0]!.answer.resolve({ results: [task(id)] });
  await promise;
  store.subscribe(id, () => {});
  update({ connection: "offline" });
  update({ connection: "connected" });
  await called(calls, 2);
  calls[1]!.answer.resolve({ results: [task(id)] });
  const machine = createId("runner");
  store.subscribe(machine, () => {}, { enabled: false });
  update({ machineRevision: 100 });
  expect(calls).toHaveLength(2);
});
it.each(["sessionId", "deploymentId", "user"] as const)(
  "resets the owner generation on %s change and rejects late work",
  async (field) => {
    const { store, calls, update, snapshot } = setup();
    const id = createId("thread");
    const first = store.resolve(id);
    const rejected = expect(first).rejects.toThrow();
    await called(calls, 1);
    update(
      field === "user"
        ? { user: { ...snapshot().user!, id: createId("user") } }
        : { [field]: "other" },
    );
    expect(calls[0]!.signal?.aborted).toBe(true);
    calls[0]!.answer.resolve({ results: [task(id, "Private old title")] });
    await rejected;
    expect(store.read(id)).toEqual({ state: "unresolved" });
  },
);
it("tells a reader that reads back at once, whatever changes about the session", () => {
  const thread = base.threads[0]!;
  const id = ThreadIdSchema.parse(thread.id);
  const held = { threads: [thread], user: base.user };
  for (const change of [
    { session: "checking" },
    { sessionId: createId("authSession") },
    { user: { ...base.user!, id: createId("user") } },
  ] as Partial<TranscriptFixtureSnapshot>[]) {
    const { store, update } = setup();
    update(held);
    // As `useSyncExternalStore` does: what is told reads the store before the telling returns.
    let reads = 0;
    const read = () => {
      if (++reads > 100) throw new Error("The store told its reader again for every read.");
      store.read(id);
    };
    store.subscribe(id, read);
    update(change);
    expect(store.read(id)).toMatchObject({ state: "available" });
  }
});

it("bounds idle metadata to 1024, keeps retained entries, and settles disposal", async () => {
  const { store, calls } = setup();
  const id = createId("thread");
  const pending = store.resolve(id);
  const rejected = expect(pending).rejects.toThrow();
  await called(calls, 1);
  store.dispose();
  await rejected;
  calls[0]!.answer.resolve({ results: [task(id)] });
  expect(store.read(id)).toEqual({ state: "unresolved" });
  const snapshot: TranscriptFixtureSnapshot = {
    ...base,
    session: "authenticated",
    connection: "connected",
    threads: [],
    activeTasks: [],
    tasks: null,
    doneTasks: {},
  };
  const bounded = new ReferenceStore({
    getSnapshot: () => snapshot,
    resolveReferences: async ({ ids }) => ({ results: ids.map((id) => task(id)) }),
  });
  stores.push(bounded);
  const retained = createId("thread");
  bounded.subscribe(retained, () => {});
  const ids = Array.from({ length: 1025 }, () => createId("thread"));
  await Promise.all(ids.map((id) => bounded.resolve(id)));
  expect(bounded.read(retained).state).toBe("available");
  expect(bounded.read(ids[0]!).state).toBe("unresolved");
  expect(bounded.read(ids.at(-1)!).state).toBe("available");
});
describe("destinations", () => {
  it("preserves each resource's navigation context", () => {
    const threadId = createId("thread"),
      anchorMessageId = createId("message");
    const runId = createId("run"),
      requestId = createId("request"),
      attachmentId = createId("attachment");
    expect(refTarget(task(threadId))).toEqual({ kind: "task", threadId });
    expect(
      refTarget({
        status: "available",
        kind: "run",
        id: runId,
        title: "Run",
        threadId,
        anchorMessageId,
      }),
    ).toEqual({ kind: "run", runId, threadId, anchorMessageId });
    expect(
      refTarget({
        status: "available",
        kind: "request",
        id: requestId,
        title: "Approval",
        threadId,
        requestStatus: "fulfilled",
      }),
    ).toEqual({ kind: "request", threadId, requestId, status: "fulfilled" });
    // A connected agent's own ask, or the Home's, is in no task.
    expect(
      refTarget({
        status: "available",
        kind: "request",
        id: requestId,
        title: "Approval",
        threadId: null,
        requestStatus: "pending",
      }),
    ).toEqual({ kind: "request", threadId: null, requestId, status: "pending" });
    expect(
      refTarget({
        status: "available",
        kind: "message",
        id: anchorMessageId,
        title: "Message",
        threadId,
        location: "input-queue",
      }),
    ).toEqual({ kind: "message", threadId, messageId: anchorMessageId, location: "input-queue" });
    expect(
      refTarget({
        status: "available",
        kind: "attachment",
        id: attachmentId,
        title: "File",
        threadId: null,
        messageId: null,
      }),
    ).toEqual({ kind: "attachment", attachmentId });
    const triggerId = createId("trigger"),
      runnerId = createId("runner");
    expect(
      refTarget({ status: "available", kind: "automation", id: triggerId, title: "Daily" }),
    ).toEqual({ kind: "automation", triggerId });
    expect(
      refTarget({ status: "available", kind: "computer", id: runnerId, title: "Mac" }),
    ).toEqual({ kind: "computer", runnerId });
  });
});

it("prefers a newer resolve to old held data, and authoritative absence stays until a later held update", async () => {
  const { store, calls, update } = setup();
  const id = createId("thread");
  const thread = { ...base.threads[0]!, id, title: "Older held title" };
  update({ threads: [thread] });
  const fresh = store.resolve(id, { refresh: true });
  await called(calls, 1);
  calls[0]!.answer.resolve({ results: [task(id, "Newer Host title")] });
  await fresh;
  expect(store.read(id)).toMatchObject({ value: { title: "Newer Host title" } });
  const missing = store.resolve(id, { refresh: true });
  await called(calls, 2);
  calls[1]!.answer.resolve({ results: [{ status: "unavailable", id }] });
  await missing;
  update({ revision: 100 });
  expect(store.read(id)).toEqual({ state: "unavailable" });
  update({ threads: [{ ...thread, title: "Later authoritative title" }] });
  expect(store.read(id)).toMatchObject({ value: { title: "Later authoritative title" } });
});
it("does not re-resolve a remote message when a parent state event repeats its held title", async () => {
  const { store, calls, update } = setup();
  const threadId = createId("thread"),
    id = createId("message");
  update({ threads: [{ ...base.threads[0]!, id: threadId, title: "Renamed" }] });
  const resolved = store.resolve(id);
  await called(calls, 1);
  calls[0]!.answer.resolve({
    results: [
      {
        status: "available",
        kind: "message",
        id,
        threadId,
        title: "Message · Renamed",
        location: "transcript",
      },
    ],
  });
  await resolved;
  store.subscribe(id, () => {});
  store.accept(threadEvent(threadId, "thread.state-changed"));
  await Promise.resolve();
  expect(calls).toHaveLength(1);
});

it("holds automatic work while disconnected and sends one batch on connection recovery", async () => {
  const { store, calls, update } = setup();
  update({ connection: "offline" });
  const id = createId("thread");
  store.subscribe(id, () => {});
  await Promise.resolve();
  expect(calls).toHaveLength(0);
  store.reconnect();
  update({ connection: "connected" });
  await called(calls, 1);
  calls[0]!.answer.resolve({ results: [task(id)] });
});
