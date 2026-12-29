import { useFileWakeNotice } from "./use-workspace-wake.js";
import type { ContentPart, MessageView } from "@opensteer/core";
import {
  createContext,
  useLayoutEffect,
  useMemo,
  useContext,
  useRef,
  useSyncExternalStore,
} from "react";
import type { HostClient, MessageEntry, RunEntry, ThreadSummary } from "../host/client.js";
import { clientIssue, presentClientIssue, type FailureWords } from "../feedback/index.js";
import { clientScopeKey } from "../connections/connection-controller.js";
import { unrefTimer } from "../connections/operation-error.js";
import { mutationIdempotencyKey } from "../host/rpc-result.js";

export const TaskHistoryContext = createContext<{
  /** Null where the task isn't the person's alone: a chat's or another agent's can't be copied. */
  fork: ((messageId: string, reply?: boolean) => void) | null;
  opening?: string | null;
  source?: { messageId: string; title: string; open: () => void } | undefined;
  edit: (message: MessageEntry) => void;
} | null>(null);

export function useMessageHistory(message: MessageEntry) {
  const actions = useContext(TaskHistoryContext);
  return !message.localDelivery &&
    !message.queuePending &&
    !message.streaming &&
    message.published !== false &&
    message.messageKind !== "continuation"
    ? actions
    : null;
}

// Keep ordinary Fork on every eligible message. Only a confirmed final reply
// or its linked copy can ask for files.
export function useReplyHistory(
  message: MessageEntry,
  run?: Pick<RunEntry, "status" | "replyMessageId"> | null,
) {
  const history = useMessageHistory(message);
  const source = history?.source?.messageId === message.id ? history.source : undefined;
  const withFiles =
    message.runId === null
      ? !!source
      : run?.status === "completed" && run.replyMessageId === message.id;
  const fork = history?.fork;
  return { source, withFiles, onFork: fork ? () => fork(message.id, withFiles) : undefined };
}

function refused(error: unknown, action: string): FailureWords | null {
  const issue = clientIssue(error, { operation: "action", label: action });
  if (!issue) return null;
  const { detail, title } = presentClientIssue(issue);
  return { detail, title };
}

export function forkNotice(
  thread: Pick<ThreadSummary, "forkedFrom" | "latestRunStatus" | "runQueued" | "providerSessionId">,
) {
  if (
    !thread.forkedFrom?.copyMessageId ||
    thread.latestRunStatus ||
    thread.runQueued ||
    thread.providerSessionId
  )
    return null;
  return (
    thread.forkedFrom.chatOnly ??
    "This copies the conversation and folder without copying servers or undoing mail or pushes, and ports, caches and absolute paths may still be shared."
  );
}

export const rewindQuestion = "Edit from here?";
export const rewindDescription =
  "This message returns to the message box and everything after it leaves the chat. Changed files stay as they are.";
export const rewindAction = "Edit";

// A reply fork can outlive the page that asked for it while the computer wakes.
// Share only in-flight operations, scoped to the signed-in person and reply.
const openingReplies = new Map<string, ReturnType<HostClient["dispatch"]>>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function openOnce(key: string, start: () => ReturnType<HostClient["dispatch"]>) {
  const pending = openingReplies.get(key);
  if (pending) return pending;
  const request = start().finally(() => {
    openingReplies.delete(key);
    for (const update of listeners) update();
  });
  openingReplies.set(key, request);
  for (const update of listeners) update();
  return request;
}

/** Whether somebody else is signed in than at `scope`. Unknown while no Home is reached. */
const signedInElse = (client: HostClient, scope: string | null) => {
  const now = client.connection.getSnapshot().scope;
  return now !== null && clientScopeKey(now) !== scope;
};

/** Resolves after a pause, once the Home is reached again or it is clear that it won't be. */
function homeAnswers(client: HostClient, scope: string | null, pauseMs: number): Promise<void> {
  return new Promise((resolve) => {
    let stop: (() => void) | undefined;
    const settled = () => {
      const { network, phase } = client.connection.getSnapshot();
      if (
        phase !== "blocked" &&
        (phase !== "ready" || network === "offline") &&
        !signedInElse(client, scope)
      )
        return false;
      stop?.();
      resolve();
      return true;
    };
    unrefTimer(
      setTimeout(() => {
        if (!settled()) stop = client.connection.subscribe(() => void settled());
      }, pauseMs),
    );
  });
}

/** The pauses before an edit whose answer was lost is asked for again, with the same key. */
const askAgainMs = [100, 500, 2_000];

/** A row may be a clipped preview, even of an input edited while it waited in the queue. */
async function readRewindSource(client: HostClient, threadId: string, message: MessageEntry) {
  const itemId = message.itemId ?? message.id;
  const source = await client.readTranscriptItem(threadId, itemId);
  if (!source || source.truncated || source.threadId !== threadId || source.nodeId !== null)
    return null;
  const { item, body } = source;
  if (
    item.kind !== "message" ||
    item.id !== itemId ||
    item.messageId !== message.id ||
    item.view.published === false ||
    (message.itemRevision !== undefined && item.revision !== message.itemRevision) ||
    body?.kind !== "message"
  )
    return null;
  const input = body.message;
  return input.kind === "input" &&
    input.id === message.id &&
    input.threadId === threadId &&
    input.published !== false &&
    input.edit?.revision === message.edit?.revision
    ? input
    : null;
}

export function useTaskHistory(
  client: HostClient,
  threadId: string,
  /** What a Voice conversation said is neither edited nor copied: only a task's is. */
  thread:
    | Pick<ThreadSummary, "originConnectionId" | "purpose" | "revision" | "forkedFrom">
    | null
    | undefined,
  open: (id: string, messageId?: string) => void,
  /** Forking or editing did not happen, in the words that say why. */
  failed: (failure: FailureWords) => void,
  confirmEdit: (accept: () => void) => void,
  restore:
    | ((words: { text: string; parts: readonly ContentPart[] }) => Promise<boolean>)
    | { saveBeforeRewind: (source: MessageView) => Promise<boolean> },
) {
  const revision = thread?.revision;
  const from = thread?.forkedFrom;
  const task = thread?.purpose === "task";
  const forkable = !thread?.originConnectionId;
  const readScope = () => clientScopeKey(client.connection.getSnapshot().scope);
  const scope = useSyncExternalStore(client.connection.subscribe, readScope, readScope);
  const visit = useMemo(() => ({ client, threadId, scope }), [client, threadId, scope]);
  const pendingForks = useRef(new WeakMap<typeof visit, Set<string>>());
  const pendingEdit = useRef<typeof visit | null>(null);
  const key = JSON.stringify([scope, threadId]) + "\n";
  const waiting = () => [...openingReplies.keys()].some((id) => id.startsWith(key));
  const opening = useFileWakeNotice(
    client,
    threadId,
    useSyncExternalStore(subscribe, waiting, waiting),
    "The fork opens once it connects.",
  );
  // Menus stay mounted through live revisions. Read the last committed callbacks when
  // clicked, then hold that revision through confirmation so a stale edit is refused.
  const current = useRef({
    visit: visit as typeof visit | null,
    open,
    failed,
    revision,
    confirmEdit,
    restore,
  });
  useLayoutEffect(() => {
    current.current = { visit, open, failed, revision, confirmEdit, restore };
    return () => {
      current.current.visit = null;
    };
  });
  return useMemo(() => {
    if (!task) return null;
    const fork = async (messageId: string, reply = false) => {
      const { open, failed } = current.current;
      if (current.current.visit !== visit) return;
      const inFlight = pendingForks.current.get(visit) ?? new Set<string>();
      if (inFlight.has(messageId)) return;
      pendingForks.current.set(visit, inFlight);
      inFlight.add(messageId);
      const withFiles =
        reply &&
        (openingReplies.has(key + messageId) || client.getSnapshot().replyFoldersAvailable);
      try {
        const start = () =>
          client.dispatch({
            type: "thread.fork",
            ...(withFiles ? { withFiles: true as const } : {}),
            threadId,
            messageId,
            idempotencyKey: mutationIdempotencyKey("fork"),
          });
        const result = await (withFiles ? openOnce(key + messageId, start) : start());
        if (result.type === "thread.fork" && current.current.visit === visit) open(result.threadId);
      } catch (error) {
        const failure = refused(error, "fork this task");
        if (failure && current.current.visit === visit) failed(failure);
      } finally {
        inFlight.delete(messageId);
      }
    };
    function edit(message: MessageEntry) {
      const { revision, failed, confirmEdit, restore } = current.current;
      const messageId = message.id;
      if (!revision) {
        failed({ title: "This task is still loading.", detail: "Try again in a moment." });
        return;
      }
      const rewind = async () => {
        if (pendingEdit.current === visit || current.current.visit !== visit) return;
        pendingEdit.current = visit;
        try {
          const command = {
            type: "thread.rewind" as const,
            threadId,
            messageId,
            expectedRevision: revision,
            idempotencyKey: mutationIdempotencyKey("rewind"),
          };
          if (typeof restore !== "function") {
            const source = await readRewindSource(client, threadId, message);
            if (current.current.visit !== visit) return;
            if (!source || current.current.revision !== revision) {
              failed({
                title: "Couldn’t load the original message.",
                detail: "Refresh the task and try again.",
              });
              return;
            }
            const saved = await restore.saveBeforeRewind(source).catch(() => false);
            if (current.current.visit !== visit) return;
            if (!saved || current.current.revision !== revision) {
              failed({
                title: "The chat hasn’t been edited.",
                detail: "Check your draft and try again.",
              });
              return;
            }
            // The draft already holds the message. Never append the reply or repeat the cut.
            const result = await client.dispatch(command);
            if (result.type !== "thread.rewind") throw new Error("Unexpected response to edit.");
            return;
          }
          // The Home may have cut the chat and only its answer was lost. It gives the words
          // again to the same key, also when the person looks at another task by now.
          const ask = async (attempt = 0): Promise<Awaited<ReturnType<HostClient["dispatch"]>>> => {
            try {
              return await client.dispatch(command);
            } catch (error) {
              const issue = clientIssue(error, { operation: "action", label: "edit this message" });
              const pauseMs = askAgainMs[attempt];
              if (issue?.code !== "unconfirmed" || pauseMs === undefined) throw error;
              await homeAnswers(client, scope, pauseMs);
              if (signedInElse(client, scope)) throw error;
              return ask(attempt + 1);
            }
          };
          const result = await ask();
          if (signedInElse(client, scope)) return;
          if (result.type !== "thread.rewind") throw new Error("Unexpected response to edit.");
          const text = result.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n");
          // The chat is cut back by now: only its words are left to say something about.
          if (!(await restore({ text, parts: result.content }).catch(() => false)))
            failed({ title: "Couldn’t save the message to your draft.", detail: null });
        } catch (error) {
          const failure = refused(error, "edit this message");
          if (failure && !signedInElse(client, scope)) failed(failure);
        } finally {
          if (pendingEdit.current === visit) pendingEdit.current = null;
        }
      };
      confirmEdit(() => void rewind());
    }
    const source = from?.copyMessageId
      ? {
          messageId: from.copyMessageId,
          title: from.title,
          open: () => current.current.open(from.threadId, from.messageId),
        }
      : undefined;
    return { fork: forkable ? fork : null, edit, source, opening };
  }, [client, threadId, task, forkable, from, opening, key, visit]);
}
