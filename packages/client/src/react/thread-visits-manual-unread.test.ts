// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostClient, TranscriptFixtureSnapshot } from "../host/client.js";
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
  const visitThread = vi.fn(async (): Promise<void> => undefined);
  const client = {
    getSnapshot: () => snapshot,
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
  return { id, thread, client, change, visitThread, snapshot: () => snapshot };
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
