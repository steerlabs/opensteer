import { homeWakeLabel, type ClientConnection } from "@opensteer/client/connections";
import { presentClientIssue, type ClientIssue } from "@opensteer/client/feedback";
import { useCallback, useRef, useSyncExternalStore } from "react";
import { connectionIssueKey, shellIssue } from "./connection-live.js";

/**
 * What a bar says while its connection is still trying on its own:
 * "Reconnecting…" in the header, never a capsule over the words. Only the
 * connection's own trying is said there ("Reconnecting…", "Mac mini is
 * asleep", "Offline"): the Home keeps asking, and nothing waits on the person.
 * Whatever does wait on them (signing in, an update, lost access) stays the
 * pill's, which floats where every screen shows it.
 */
export interface BarConnectionStatus {
  /** Changes only when the meaning changes. */
  readonly key: string;
  readonly label: string;
  /** The phone has no network: nothing is being tried, so no spinner. */
  readonly offline: boolean;
  /** Asking now could help: the last attempt failed to reach the computer. */
  readonly retry: boolean;
}

/** Whether an issue is the connection's own trying, which a bar says rather than the pill. */
export function saysInBar(issue: ClientIssue): boolean {
  return issue.code === "connection";
}

export function barConnectionStatus(issue: ClientIssue | null): BarConnectionStatus | null {
  if (issue === null || !saysInBar(issue)) return null;
  const words = presentClientIssue(issue);
  return {
    key: connectionIssueKey(issue),
    label: words.title,
    offline: issue.reason === "offline",
    retry: words.action === "retry",
  };
}

/** The bar's status for a connection, re-rendering only when what it says changes. */
export function useBarConnectionStatus(
  connection: ClientConnection | null,
): BarConnectionStatus | null {
  const last = useRef<BarConnectionStatus | null>(null);
  const read = useCallback(() => {
    const wake = connection && homeWakeLabel(connection.getSnapshot());
    const next = wake
      ? { key: "home-wake", label: wake, offline: false, retry: false }
      : connection === null
        ? null
        : barConnectionStatus(shellIssue(connection.getSnapshot(), connection));
    const shown = last.current;
    if (
      next === shown ||
      (next !== null &&
        shown !== null &&
        next.key === shown.key &&
        next.label === shown.label &&
        next.retry === shown.retry)
    )
      return shown;
    last.current = next;
    return next;
  }, [connection]);
  return useSyncExternalStore(connection?.subscribe ?? noSubscribe, read, read);
}
const noSubscribe = () => () => undefined;
