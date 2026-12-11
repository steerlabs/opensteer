import { requestOrigin, type Request } from "@opensteer/core";
import { useCallback } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { requestAsker, type RequestAsker } from "../host/subagent-now.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { useThreadTranscript } from "./use-thread-transcript.js";

/**
 * The subagent that asked a Request, or null when the Run's own agent did. The asker and the
 * subagent it runs inside are cards in the asking thread's transcript, never in the snapshot.
 */
export function useRequestAsker(hostClient: HostClient, request: Request): RequestAsker | null {
  // Only a task's ask can come from a subagent: an agent's or the Home's reads no transcript.
  const origin = requestOrigin(request);
  const threadId = origin.kind === "task" ? origin.threadId : null;
  const { entries } = useThreadTranscript(hostClient, threadId, false);
  return useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) =>
        threadId === null
          ? null
          : requestAsker({ ...snapshot, transcripts: { [threadId]: entries } }, request),
      [entries, request, threadId],
    ),
    sameAsker,
  );
}

function sameAsker(left: RequestAsker | null, right: RequestAsker | null): boolean {
  return (
    left === right ||
    (left !== null &&
      right !== null &&
      left.nodeId === right.nodeId &&
      left.title === right.title &&
      left.byline === right.byline)
  );
}
