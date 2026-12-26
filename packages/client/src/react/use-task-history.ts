import type { ContentPart } from "@opensteer/core";
import { createContext, useLayoutEffect, useMemo, useContext, useRef } from "react";
import type { HostClient, HostSnapshot, MessageEntry } from "../host/client.js";
import { clientIssue, presentClientIssue, type FailureWords } from "../feedback/index.js";
import { mutationIdempotencyKey } from "../host/rpc-result.js";
import { useHostSelector } from "./use-host-snapshot.js";

/** Whether this Home can fork a task, edit it from an earlier message, put it off and the rest. */
export const selectMessageExecution = (snapshot: HostSnapshot) =>
  snapshot.messageExecutionAvailable;

export const TaskHistoryContext = createContext<{
  /** Null where the task isn't the person's alone: a chat's or another agent's can't be copied. */
  fork: ((messageId: string) => void) | null;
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

function refused(error: unknown, action: string): FailureWords | null {
  const issue = clientIssue(error, { operation: "action", label: action });
  if (!issue) return null;
  const { detail, title } = presentClientIssue(issue);
  return { detail, title };
}

export const rewindQuestion = "Edit from here?";
export const rewindDescription =
  "This message returns to the message box and everything after it leaves the chat. Changed files stay as they are.";
export const rewindAction = "Edit";

export function useTaskHistory(
  client: HostClient,
  threadId: string,
  forkable: boolean,
  open: (id: string) => void,
  /** Forking or editing did not happen, in the words that say why. */
  failed: (failure: FailureWords) => void,
  revision: string | undefined,
  confirmEdit: (accept: () => void) => void,
  restore: (words: { text: string; parts: readonly ContentPart[] }) => Promise<boolean>,
) {
  const pending = useRef(false);
  // Menus stay mounted through live revisions. Read the last committed callbacks when
  // clicked, then hold that revision through confirmation so a stale edit is refused.
  const current = useRef({ threadId, open, failed, revision, confirmEdit, restore });
  useLayoutEffect(() => {
    current.current = { threadId, open, failed, revision, confirmEdit, restore };
  });
  const available = useHostSelector(client, selectMessageExecution);
  return useMemo(() => {
    if (!available) return null;
    const fork = async (messageId: string) => {
      const { open, failed } = current.current;
      if (pending.current || current.current.threadId !== threadId) return;
      pending.current = true;
      try {
        const result = await client.dispatch({
          type: "thread.fork",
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
    return { fork: forkable ? fork : null, edit };
  }, [available, client, threadId, forkable]);
}
