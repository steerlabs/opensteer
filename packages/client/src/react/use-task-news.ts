import type { NotificationView } from "@opensteer/core";
import { useCallback, useEffect, useRef } from "react";
import { feedbackActions, type PopUps } from "../feedback/index.js";
import { agentRequestQuestion, namedAgent } from "../host/agent-work.js";
import type { HostClient, HostSnapshot, WaitingRequestView } from "../host/client.js";
import {
  asksKnown,
  askTarget,
  asksWithoutRow,
  heldThread,
  type RequestTarget,
} from "../host/task-list.js";
import { taskNews, type TaskNews } from "../host/task-news.js";
import { useConnectedAgents } from "./use-connected-agents.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { useStandingPopUpIn } from "./use-standing-pop-up.js";

/**
 * What another task has to say, as a pop-up while the person is in the app: it asks, it is out of
 * usage, it failed, it finished. Returns what shows one; what arrives while the app is behind is
 * the system's to say, so a thing is said once.
 */
export function useTaskNewsIn<Icon extends string>(
  { show }: Pick<PopUps<Icon>, "show">,
  hostClient: HostClient,
  open: (notification: NotificationView) => void,
): (notification: NotificationView) => void {
  const opens = useRef(open);
  opens.current = open;
  const standing = useRef(
    new Map<
      string,
      { readonly news: TaskNews; readonly finished: boolean; readonly close: () => void }
    >(),
  );
  // Gone once it is no longer so: answered anywhere, or the task was opened, here or elsewhere.
  useEffect(
    () =>
      hostClient.subscribe(() => {
        const snapshot = hostClient.getSnapshot();
        for (const [key, { close, news }] of standing.current)
          if (news.over(snapshot)) {
            standing.current.delete(key);
            close();
          }
      }),
    [hostClient],
  );
  return useCallback(
    (notification) => {
      const news = taskNews(notification, hostClient.getSnapshot());
      if (!news) return;
      // Keep Open task pointing at the same conversation while someone reads it.
      // Other completions stay unread in the list, without queuing more pop-ups.
      const finished = news.tone === "done" && notification.runId !== null;
      if (finished) {
        for (const [key, card] of standing.current)
          if (card.finished && key !== news.key) {
            standing.current.get(news.key)?.close();
            return;
          }
      }
      const forget = () => standing.current.delete(news.key);
      const close = show(news.key, {
        title: news.title,
        detail: news.detail,
        tone: news.tone,
        stays: news.tone === "failed",
        action: {
          label: news.chat ? feedbackActions.open : feedbackActions.openTask,
          run: () => {
            forget();
            opens.current(notification);
          },
          lapse: forget,
        },
      });
      standing.current.set(news.key, { news, finished, close });
    },
    [hostClient, show],
  );
}

const noAsks: readonly WaitingRequestView[] = [];
const selectAsks = (snapshot: HostSnapshot) =>
  asksKnown(snapshot) ? asksWithoutRow(snapshot) : noAsks;
const sameAsks = (left: readonly WaitingRequestView[], right: readonly WaitingRequestView[]) =>
  left.length === right.length && left.every((ask, index) => ask === right[index]);

/** Every question no row of the task list carries (`asksWithoutRow`), once that is known. */
export function useAsksWithoutRow(hostClient: HostClient): readonly WaitingRequestView[] {
  return useHostSelector(hostClient, selectAsks, sameAsks);
}

/**
 * One of them as a pop-up that stays until it is answered: a connected agent's, an automation's
 * own, the Home's. It steps aside (`here`) where the question itself is on screen. Only the Home's
 * own question is the title: an agent's could pass for Opensteer's words, so it follows its name.
 */
export function useStandingAskIn<Icon extends string>(
  popUps: Pick<PopUps<Icon>, "show">,
  hostClient: HostClient,
  ask: WaitingRequestView,
  options: { readonly here: boolean; readonly onOpen: (target: RequestTarget) => void },
): void {
  const { request } = ask;
  const target = askTarget(request);
  const { connections } = useConnectedAgents(target.kind === "agent" ? hostClient : null);
  const threadId = target.kind === "task" ? target.threadId : null;
  const task = useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) =>
        threadId === null ? null : (heldThread(snapshot, threadId)?.title ?? null),
      [threadId],
    ),
  );
  const who =
    target.kind === "agent"
      ? namedAgent(connections?.find(({ id }) => id === target.connectionId) ?? null).name
      : target.kind === "task"
        ? (task ?? "A task")
        : null;
  const question = agentRequestQuestion(request);
  useStandingPopUpIn(
    popUps,
    `ask:${request.id}`,
    options.here
      ? null
      : {
          ...(who === null
            ? { title: question, detail: null }
            : { title: "Input needed", detail: `${who}: ${question}` }),
          tone: "asking",
          action: { label: feedbackActions.answer, run: () => options.onOpen(target) },
        },
  );
}
