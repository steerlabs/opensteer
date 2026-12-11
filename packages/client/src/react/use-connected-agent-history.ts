import { useEffect, useMemo, useSyncExternalStore } from "react";
import { AgentHistoryReader } from "../host/agent-history-reader.js";
import type { ChatScreenHost } from "../host/chat-screen-host.js";
import { unwrapRpcResult } from "../host/host-session-client.js";

/**
 * A connected agent's history (`connections.activity`), read by one `AgentHistoryReader` per
 * connection: the newest page when opened, again whenever `revision` (the agent's live
 * `epoch:activity`, `agentActivityRevision`) moves or goes away, and an earlier page when asked.
 */
export function useConnectedAgentHistory(
  client: Pick<ChatScreenHost, "rpc">,
  connectionId: string,
  revision?: string | null,
) {
  const reader = useMemo(
    () =>
      new AgentHistoryReader(async (before, signal) =>
        unwrapRpcResult(
          await client.rpc["connections.activity"](
            before ? { connectionId, before } : { connectionId },
            { signal },
          ),
        ),
      ),
    [client, connectionId],
  );
  useEffect(() => reader.open(), [reader]);
  useEffect(() => reader.moved(revision), [reader, revision]);
  const read = useSyncExternalStore(reader.subscribe, reader.getSnapshot);
  return {
    page: read.page,
    loadingMore: read.loadingMore,
    failed: read.failed,
    showEarlier: () => reader.showEarlier(),
    retry: () => reader.retry(),
  };
}
