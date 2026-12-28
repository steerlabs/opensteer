import type { NotificationView } from "@opensteer/core";
import type { HostSnapshot } from "./client.js";
import { threadInDirectory } from "./host-snapshot-selectors.js";
import { hasTaskRow } from "./task-list.js";
import { hasUnseenRunFailure } from "./thread-unread.js";

/** What a task that is not on screen has to say, in the words of the pop-up that says it. */
export interface TaskNews {
  /** One per task: what it says next takes the place of what it said. */
  readonly key: string;
  readonly title: string;
  /** Which task, and its question, its answer or why it stopped. */
  readonly detail: string;
  readonly tone: "asking" | "failed" | "done" | "said";
  /** It is someone the person texts, which nothing to them calls a task. */
  readonly chat: boolean;
  /** Whether it is no longer so: answered, running again, or read, here or on another device. */
  readonly over: (snapshot: HostSnapshot) => boolean;
}

/**
 * The pop-up for one notification of the Home's, which has already decided that it is news to this
 * person. Null for what a pop-up of its own already says: a question no task in the list carries
 * (`asksWithoutRow`), and a device that connected.
 */
export function taskNews(notification: NotificationView, snapshot: HostSnapshot): TaskNews | null {
  const { body, kind, occurredAt, requestId, threadId, title } = notification;
  if (threadId === null) return null;
  const read = (now: HostSnapshot) => (now.threadVisits[threadId] ?? "") >= occurredAt;
  const chat = threadInDirectory(threadId, snapshot)?.chat === true;
  const news = { key: `task:${threadId}`, detail: `${title}: ${body}`, chat };
  switch (kind) {
    case "request-opened": {
      if (!hasTaskRow(snapshot, threadId)) return null;
      const waiting = (now: HostSnapshot) =>
        now.waitingRequests.some(({ request }) => request.id === requestId);
      // The Home's list of what waits can be read after this arrives: gone means it was there.
      let seen = waiting(snapshot);
      return {
        ...news,
        title: "Input needed",
        tone: "asking",
        over: (now) => {
          const waits = waiting(now);
          seen ||= waits;
          return seen && !waits;
        },
      };
    }
    case "run-failed":
      return {
        ...news,
        title: "Couldn’t finish",
        tone: "failed",
        over: (now) => {
          const thread = now.threads.find(({ id }) => id === threadId);
          return read(now) || (thread?.status === "failed" && !hasUnseenRunFailure(thread));
        },
      };
    case "reply-published":
      // A chat says it as whoever texts does: their name, then their words.
      if (chat) return { ...news, title, detail: body, tone: "said", over: read };
      return {
        ...news,
        title: notification.runId === null ? "New message" : "Finished",
        tone: "done",
        over: read,
      };
    case "agent-access":
    case "device-connected":
      return null;
  }
}
