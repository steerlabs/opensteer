import {
  sessionActingIn,
  taskActivityKey,
  threadInDirectory,
  type HostClient,
  type HostSnapshot,
  type SessionTaskView,
} from "@opensteer/client/host";
import {
  useSessionStop,
  useTaskActivityRead,
  type TaskActivityRead,
} from "@opensteer/client/react";
import { useCallback, useMemo } from "react";
import { actionLine } from "../ui/client-feedback.js";
import { useHostValue } from "../ui/mobile-client-context.js";
import { sessionRowOf, sessionTaskOf } from "./agent-session-model.js";

/*
 * What a connected agent's own task reads and does, apart from the pane that draws it, so a
 * task row or a tab's status row never loads the pane's question cards.
 */

/** The task row, from the directory. */
export function useSessionThread(hostClient: HostClient | null, threadId: string) {
  const select = useCallback(
    (snapshot: HostSnapshot) => threadInDirectory(threadId, snapshot),
    [threadId],
  );
  return useHostValue(hostClient, select, null);
}

/** Whether the Home says the task's connected agent works now: an open session is a lease. */
function useSessionActing(hostClient: HostClient | null, threadId: string): boolean {
  const select = useCallback(
    (snapshot: HostSnapshot) => sessionActingIn(snapshot, threadId),
    [threadId],
  );
  return useHostValue(hostClient, select, false);
}

/** A task's session view while a connected agent works it itself; null for any other task. */
export function useSessionTask(
  hostClient: HostClient | null,
  threadId: string,
): SessionTaskView | null {
  return useSessionTaskRead(hostClient, threadId)?.view ?? null;
}

/**
 * The session view with how reading its steps went: still loading, or failed with a way to try
 * again, so the pane can say which rather than show nothing.
 */
export function useSessionTaskRead(
  hostClient: HostClient | null,
  threadId: string,
): { readonly view: SessionTaskView; readonly read: TaskActivityRead } | null {
  const thread = useSessionThread(hostClient, threadId);
  const acting = useSessionActing(hostClient, threadId);
  const read = useTaskActivityRead(hostClient, threadId, taskActivityKey(thread));
  const { operations } = read;
  const view = useMemo(
    () =>
      thread === null ? null : sessionTaskOf({ threads: [thread] }, threadId, acting, operations),
    [acting, operations, thread, threadId],
  );
  return useMemo(() => (view === null ? null : { view, read }), [read, view]);
}

/** A session task's row in Tasks: the agent's mark and what it is using; null for any other. */
export function useSessionRow(
  hostClient: HostClient | null,
  threadId: string,
): ReturnType<typeof sessionRowOf> {
  const thread = useSessionThread(hostClient, threadId);
  const acting = useSessionActing(hostClient, threadId);
  return useMemo(
    () => (thread === null ? null : sessionRowOf({ threads: [thread] }, threadId, acting)),
    [acting, thread, threadId],
  );
}

/** Native feedback for the same session Stop the web renders. */
export function useAgentSessionStop(
  hostClient: HostClient,
  threadId: string,
  sessionId: string | null,
) {
  const stop = useSessionStop(hostClient, threadId, sessionId);
  return {
    ...stop,
    line: actionLine(stop, { check: () => void stop.reconcile() }, stop.key),
  };
}
