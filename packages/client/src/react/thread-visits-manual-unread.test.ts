// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostClient, TranscriptFixtureSnapshot } from "../host/client.js";
import { emptyThreadView } from "../host/scoped-thread-reader.js";
import { isThreadUnread } from "../host/thread-unread.js";
import { withPublishedReplies } from "../host/thread-visits.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useThreadVisits } from "./use-thread-visits.js";

let root: Root;
const disposers: (() => void)[] = [];

function fixture() {
  vi.useFakeTimers();
  const mock = new MockHostClient({ latencyMs: 0 });
  disposers.push(() => mock.dispose());
  let snapshot = mock.getSnapshot();
  const thread = snapshot.threads[0]!;
  const id = thread.id;
  snapshot = {
    ...snapshot,
    threadVisits: {},
    publishedReplyAt: {},
    threads: [{ ...thread, latestRunCompletedAt: null, lastVisitedAt: null, markedUnreadAt: null }],
    transcripts: { [id]: [] },
  };
  const listeners = new Set<() => void>();
  const readers = new Set<() => void>();
  let transcript = { ...emptyThreadView, synchronized: true };
  const synchronize = (synchronized: boolean) => {
    transcript = { ...transcript, synchronized };
    for (const read of readers) read();
  };
  const visitThread = vi.fn<HostClient["visitThread"]>(async () => undefined);
  const client = {
    getSnapshot: () => snapshot,
    getThreadTranscript: () => ({
      getSnapshot: () => transcript,
      subscribe: (read: () => void) => {
        readers.add(read);
        return () => readers.delete(read);
      },
    }),
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    visitThread,
  } as unknown as HostClient;
  const change = (patch: Partial<TranscriptFixtureSnapshot>) => {
    snapshot = withPublishedReplies(snapshot, { ...snapshot, ...patch });
    for (const fn of listeners) fn();
  };
  return { id, thread, client, change, synchronize, visitThread, snapshot: () => snapshot };
}

function View(props: {
  readonly client: HostClient;
  readonly threadId: string;
  readonly presented: boolean;
}) {
  useThreadVisits(props.client, props.threadId, props.presented);
  return null;
}

const show = (client: HostClient, threadId: string, presented: boolean) =>
  act(async () => {
    root.render(
      createElement(StrictMode, null, createElement(View, { client, threadId, presented })),
    );
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps a task unread if the reader switches away before its new report loads", async () => {
  const f = fixture();
  const markedUnreadAt = "2026-02-01T00:00:00.000Z";
  const latestRunCompletedAt = "2026-02-01T01:00:00.000Z";
  const unread = () => isThreadUnread(f.snapshot().threads[0]);
  f.visitThread.mockImplementation(async (_id, lastVisitedAt) => {
    f.change({ threads: [{ ...f.snapshot().threads[0]!, lastVisitedAt }] });
  });
  await show(f.client, f.id, true);
  f.change({ threads: [{ ...f.snapshot().threads[0]!, markedUnreadAt }] });
  await show(f.client, "thr_other", true);
  f.change({ threads: [{ ...f.snapshot().threads[0]!, latestRunCompletedAt }] });
  expect(unread()).toBe(true);

  // The task list already has the new report. The conversation still shows the old one.
  await act(() => f.synchronize(false));
  await show(f.client, f.id, true);
  await vi.advanceTimersByTimeAsync(50);
  await show(f.client, "thr_other", true);
  await act(() => f.synchronize(true));
  await vi.advanceTimersByTimeAsync(50);
  expect(unread()).toBe(true);
  expect(f.visitThread).not.toHaveBeenCalled();

  await act(() => f.synchronize(false));
  await show(f.client, f.id, true);
  await act(() => f.synchronize(true));
  await vi.advanceTimersByTimeAsync(50);
  expect(f.visitThread).toHaveBeenCalledExactlyOnceWith(f.id, latestRunCompletedAt);
  expect(unread()).toBe(false);
});

it("keeps a manual mark made on screen while the conversation is catching up", async () => {
  const f = fixture();
  f.synchronize(false);
  await show(f.client, f.id, true);
  const markedUnreadAt = "2026-02-01T00:00:00.000Z";
  f.change({ threads: [{ ...f.snapshot().threads[0]!, markedUnreadAt }] });
  await act(() => f.synchronize(true));
  await vi.advanceTimersByTimeAsync(50);
  expect(f.visitThread).not.toHaveBeenCalled();
});

it("keeps a mark made from the list during the first load until the next visit", async () => {
  const f = fixture();
  const entry = { thread: f.snapshot().threads[0]!, lastReply: null, failure: null };
  f.change({ threads: [], tasks: null, activeTasks: [entry] });
  f.synchronize(false);
  await show(f.client, f.id, true);

  await show(f.client, f.id, false);
  const marked = { ...entry.thread, markedUnreadAt: "2026-02-01T00:00:00.000Z" };
  f.change({ activeTasks: [{ ...entry, thread: marked }] });
  await show(f.client, f.id, true);
  f.change({ threads: [marked] });
  await act(() => f.synchronize(true));
  await vi.advanceTimersByTimeAsync(50);
  expect(f.visitThread).not.toHaveBeenCalled();

  await show(f.client, "thr_other", true);
  await show(f.client, f.id, true);
  await vi.advanceTimersByTimeAsync(50);
  expect(f.visitThread).toHaveBeenCalledExactlyOnceWith(f.id, marked.markedUnreadAt);
});

it("keeps a manual unread mark when presentation pauses and resumes on the same task", async () => {
  const f = fixture();
  await show(f.client, f.id, true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).not.toHaveBeenCalled();

  await show(f.client, f.id, false);
  const at = "2026-02-01T00:00:00.000Z";
  await act(async () => {
    f.change({ threads: [{ ...f.snapshot().threads[0]!, markedUnreadAt: at }] });
  });

  await show(f.client, f.id, true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).not.toHaveBeenCalled();

  // A second pause and return also leaves the manual unread mark in place.
  await show(f.client, f.id, false);
  await show(f.client, f.id, true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).not.toHaveBeenCalled();

  // Leaving for another task and returning counts as a new visit and clears it.
  await show(f.client, "thr_other", true);
  await show(f.client, f.id, true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).toHaveBeenCalledExactlyOnceWith(f.id, at);
});

it("keeps a manual unread mark set while visible across a focus pause and still marks newer reports read", async () => {
  const f = fixture();
  await show(f.client, f.id, true);
  const markedAt = "2026-02-01T00:00:00.000Z";
  await act(async () => {
    f.change({ threads: [{ ...f.snapshot().threads[0]!, markedUnreadAt: markedAt }] });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).not.toHaveBeenCalled();

  await show(f.client, f.id, false);
  await show(f.client, f.id, true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).not.toHaveBeenCalled();

  const reportAt = "2026-02-01T01:00:00.000Z";
  await show(f.client, f.id, false);
  await act(async () => {
    f.change({
      threads: [
        { ...f.snapshot().threads[0]!, markedUnreadAt: markedAt, latestRunCompletedAt: reportAt },
      ],
    });
  });
  await show(f.client, f.id, true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).toHaveBeenCalledExactlyOnceWith(f.id, reportAt);
});

it("clears an existing manual unread mark when an unopened task first comes into view", async () => {
  const f = fixture();
  const at = "2026-02-01T00:00:00.000Z";
  f.change({ threads: [{ ...f.snapshot().threads[0]!, markedUnreadAt: at }] });

  await show(f.client, f.id, false);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).not.toHaveBeenCalled();

  await show(f.client, f.id, true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(f.visitThread).toHaveBeenCalledExactlyOnceWith(f.id, at);
});
