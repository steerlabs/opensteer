import { createId, type NotificationView } from "@opensteer/core";
import { expect, it } from "vitest";
import { MockHostClient } from "../mock/mock-host-client.js";
import type { HostSnapshot } from "./client.js";
import { taskList } from "./task-list.js";
import { taskNews } from "./task-news.js";

const at = "2026-12-22T10:00:00.000Z";

function world() {
  const client = new MockHostClient();
  const snapshot = client.getSnapshot();
  const row = taskList(snapshot).open.find(({ tone }) => tone === "asking")!;
  const ask = snapshot.waitingRequests.find(
    ({ request }) => request.originatingThreadId === row.threadId,
  )!;
  const news = (kind: NotificationView["kind"], extra: Partial<NotificationView> = {}) =>
    ({
      id: createId("notification"),
      kind,
      title: row.title,
      body: "Send the reply?",
      threadId: row.threadId,
      requestId: null,
      runId: null,
      messageId: null,
      connectionId: null,
      occurredAt: at,
      ...extra,
    }) as NotificationView;
  return { ask, news, row, snapshot };
}
const visited = (snapshot: HostSnapshot, threadId: string, when: string): HostSnapshot => ({
  ...snapshot,
  threadVisits: { ...snapshot.threadVisits, [threadId]: when },
});

it("says what another task asks until it is answered, here or anywhere", () => {
  const { ask, news, row, snapshot } = world();
  const asked = taskNews(news("request-opened", { requestId: ask.request.id }), snapshot)!;
  expect(asked).toMatchObject({
    key: `task:${row.threadId}`,
    title: "Input needed",
    detail: `${row.title}: Send the reply?`,
    tone: "asking",
  });
  expect(asked.over(snapshot)).toBe(false);
  const without = {
    ...snapshot,
    waitingRequests: snapshot.waitingRequests.filter((entry) => entry !== ask),
  };
  expect(asked.over(without)).toBe(true);
  // The notification can arrive before the list of what waits is read again.
  const early = taskNews(news("request-opened", { requestId: ask.request.id }), without)!;
  expect(early.over(without)).toBe(false);
  expect(early.over(snapshot)).toBe(false);
  expect(early.over(without)).toBe(true);
});

it("says a task finished, sent a message or failed until it is read", () => {
  const { news, row, snapshot } = world();
  const before = visited(snapshot, row.threadId, "2026-12-22T09:59:00.000Z");
  const finished = taskNews(news("reply-published", { runId: createId("run") }), before)!;
  expect(finished).toMatchObject({ title: "Finished", tone: "done" });
  expect(taskNews(news("reply-published"), before)).toMatchObject({ title: "New message" });
  const failed = taskNews(news("run-failed"), before)!;
  expect(failed.tone).toBe("failed");
  for (const { over } of [finished, failed]) {
    expect(over(before)).toBe(false);
    expect(over(visited(snapshot, row.threadId, at))).toBe(true);
  }
});

it("says what a chat said as whoever texts does", () => {
  const { news, row, snapshot } = world();
  const chat = {
    ...snapshot,
    threads: snapshot.threads.map((thread) =>
      thread.id === row.threadId ? { ...thread, chat: true } : thread,
    ),
  };
  for (const runId of [null, createId("run")])
    expect(
      taskNews(news("reply-published", { body: "Gate 12.", runId, title: "Ada" }), chat),
    ).toMatchObject({ title: "Ada", detail: "Gate 12.", tone: "said", chat: true });
  // Whatever it is about, what opens it calls it no task.
  expect(taskNews(news("run-failed"), chat)).toMatchObject({ tone: "failed", chat: true });
  expect(taskNews(news("run-failed"), snapshot)).toMatchObject({ chat: false });
});

it("leaves to its own pop-up what no row of the list carries, and a device that connected", () => {
  const { ask, news, snapshot } = world();
  const elsewhere = createId("thread");
  expect(
    taskNews(news("request-opened", { requestId: ask.request.id, threadId: elsewhere }), snapshot),
  ).toBeNull();
  expect(taskNews(news("request-opened", { threadId: null }), snapshot)).toBeNull();
  expect(taskNews(news("device-connected", { threadId: null }), snapshot)).toBeNull();
});
