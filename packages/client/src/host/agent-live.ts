import type { AgentLiveWork } from "@opensteer/core";
import type { HostSnapshot } from "./client.js";
import { threadInDirectory } from "./host-snapshot-selectors.js";

/** Whether the Home says the connected agent of `threadId`'s current session works now. */
export function sessionActingIn(
  snapshot: Pick<HostSnapshot, "agentLiveWork" | "threads" | "tasks" | "activeTasks">,
  threadId: string,
): boolean {
  const work = threadInDirectory(threadId, snapshot)?.externalWork;
  return (
    work?.status === "active" &&
    sessionActing(sessionLiveWork(snapshot.agentLiveWork, threadId, work.sessionId))
  );
}

/**
 * The one rule every surface uses to say whether a connected agent works a task now. The Home's
 * live record for the task's current session decides it; nothing else may (an open session is a
 * lease, not work). With no record the agent is not shown at work: the Home tells every session's
 * state as a socket attaches, so a missing one is a session that has run nothing in this Home's
 * life, a socket not yet attached, or an older Home that never said; none of them proves work.
 * A record without `acting` is an older Home's place notice, sent only as work moved: at work.
 */
export function sessionLiveWork(
  liveWork: Readonly<Record<string, AgentLiveWork>> | undefined,
  threadId: string,
  sessionId: string | null | undefined,
): AgentLiveWork | null {
  const record = liveWork?.[threadId];
  return record && sessionId && record.sessionId === sessionId && !record.ended ? record : null;
}

export function sessionActing(live: AgentLiveWork | null): boolean {
  return live !== null && (live.acting ?? true);
}

/** What the record says the session works in now, newest last: running work, or its last target. */
export function liveTargets(live: AgentLiveWork | null) {
  if (!live) return [];
  const running = live.operations ?? [];
  if (running.length) return running.map(({ target }) => target);
  // An older Home names a device place's target only on the place itself.
  const last = live.lastTarget ?? live.target;
  return last ? [last] : [];
}
