import { useFileWakeNotice } from "./use-workspace-wake.js";
import type { ContentPart } from "@opensteer/core";
import { createContext, useLayoutEffect, useMemo, useContext, useRef, useState } from "react";
import type { HostClient, MessageEntry, RunEntry, ThreadSummary } from "../host/client.js";
import { clientIssue, presentClientIssue, type FailureWords } from "../feedback/index.js";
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

// The last visible trace entry can be a progress note. Only the Run can
// confirm its reply. A copied reply has no Run of its own.
export function useReplyHistory(
  message: MessageEntry,
  run?: Pick<RunEntry, "status" | "replyMessageId"> | null,
) {
  const history = useMessageHistory(message);
  const source = history?.source?.messageId === message.id ? history.source : undefined;
  const settled = message.runId
    ? run?.status === "completed" && run.replyMessageId === message.id
    : !!source;
  const fork = settled ? history?.fork : null;
  return { source, onFork: fork ? () => fork(message.id, true) : undefined };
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
  restore: (words: { text: string; parts: readonly ContentPart[] }) => Promise<boolean>,
) {
  const revision = thread?.revision;
  const from = thread?.forkedFrom;
  const task = thread?.purpose === "task";
  const forkable = !thread?.originConnectionId;
  const pending = useRef(false);
  const [openingFor, setOpeningFor] = useState<string | null>(null);
  const opening = useFileWakeNotice(
    client,
    threadId,
    openingFor === threadId,
    "The fork opens once it connects.",
  );
  // Menus stay mounted through live revisions. Read the last committed callbacks when
  // clicked, then hold that revision through confirmation so a stale edit is refused.
  const current = useRef({ threadId, open, failed, revision, confirmEdit, restore });
  useLayoutEffect(() => {
    current.current = { threadId, open, failed, revision, confirmEdit, restore };
    return () => {
      current.current.threadId = "";
    };
  });
  return useMemo(() => {
    if (!task) return null;
    const fork = async (messageId: string, reply = false) => {
      const { open, failed } = current.current;
      if (pending.current || current.current.threadId !== threadId) return;
      pending.current = true;
      const withFiles = reply && client.getSnapshot().replyFoldersAvailable;
      if (withFiles) setOpeningFor(threadId);
      try {
        const result = await client.dispatch({
          type: "thread.fork",
          ...(withFiles ? { withFiles: true as const } : {}),
          threadId,
          messageId,
          idempotencyKey: mutationIdempotencyKey("fork"),
        });
        if (result.type === "thread.fork" && current.current.threadId === threadId)
          open(result.threadId);
      } catch (error) {
        const failure = refused(error, "fork this task");
        if (failure) failed(failure);
      } finally {
        pending.current = false;
        setOpeningFor(null);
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
        if (pending.current || current.current.threadId !== threadId) return;
        pending.current = true;
        try {
          const result = await client.dispatch({
            type: "thread.rewind",
            threadId,
            messageId,
            expectedRevision: revision,
            idempotencyKey: mutationIdempotencyKey("rewind"),
          });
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
          if (failure) failed(failure);
        } finally {
          pending.current = false;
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
  }, [client, threadId, task, forkable, from, opening]);
}
