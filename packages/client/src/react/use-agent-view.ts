import type { AgentConnectionId, AgentOperationView } from "@opensteer/core";
import { useCallback, useMemo } from "react";
import { agentActivityRevision, agentLiveOf } from "../host/agent-live.js";
import { requestAgentId } from "../host/agent-work.js";
import { agentDock, agentHistory } from "../host/agent-view.js";
import { shownOperations } from "../host/approved-app-names.js";
import type { HostClient, HostSnapshot, WaitingRequestView } from "../host/client.js";
import { connectedAgentPhase } from "../host/connected-agent-view.js";
import { useApprovedAppNames } from "./use-approved-app-names.js";
import { useConnectedAgentHistory } from "./use-connected-agent-history.js";
import { useConnectedAgents } from "./use-connected-agents.js";
import { useHostSelector } from "./use-host-snapshot.js";

const sameAsks = (left: readonly WaitingRequestView[], right: readonly WaitingRequestView[]) =>
  left.length === right.length && left.every((entry, index) => entry === right[index]);

/**
 * A connected agent's one view (`agentHistory`, `agentDock`): its history from
 * `connections.activity`, read again only when its live `epoch:activity` moves; its pending asks,
 * oldest first; and the dock with Stop or Resume and where Watch opens. Its days are named where
 * they are drawn (`agentHistoryDayLabel`), so the clock leaves the history as it is.
 */
export function useAgentView(
  client: HostClient,
  connectionId: string,
  options: { readonly sharedDeviceName?: string | null } = {},
) {
  const agents = useConnectedAgents(client);
  const connection = agents.connections?.find(({ id }) => id === connectionId) ?? null;
  const selectLive = useCallback(
    (snapshot: HostSnapshot) => agentLiveOf(snapshot, connectionId),
    [connectionId],
  );
  const live = useHostSelector(client, selectLive);
  const selectAsks = useCallback(
    (snapshot: HostSnapshot) =>
      snapshot.waitingRequests
        .filter(({ request }) => requestAgentId(request) === connectionId)
        .sort((left, right) => left.request.createdAt.localeCompare(right.request.createdAt)),
    [connectionId],
  );
  const asks = useHostSelector(client, selectAsks, sameAsks);
  const read = useConnectedAgentHistory(client, connectionId, agentActivityRevision(live));
  const targets = useMemo(
    () => read.page?.operations.map(({ target }) => target) ?? [],
    [read.page],
  );
  const names = useApprovedAppNames(client, targets);
  const { sharedDeviceName } = options;
  const history = useMemo(
    () =>
      agentHistory({
        page: read.page,
        loadingMore: read.loadingMore,
        failed: read.failed,
        shown: (operations: readonly AgentOperationView[]) => shownOperations(operations, names),
        sharedDeviceName: sharedDeviceName ?? null,
      }),
    [names, read.failed, read.loadingMore, read.page, sharedDeviceName],
  );
  const phase = connection ? connectedAgentPhase(connection, agents.revoked) : null;
  const dock = useMemo(
    () =>
      connection && phase
        ? agentDock({ connection, phase, live, asks, latest: history.latest })
        : null,
    [asks, connection, history.latest, live, phase],
  );
  const { stop: stopAgent, resume: resumeAgent } = agents;
  const id = connectionId as AgentConnectionId;
  const stop = useCallback(() => stopAgent?.(id) ?? Promise.resolve(false), [id, stopAgent]);
  const resume = useCallback(() => resumeAgent?.(id) ?? Promise.resolve(false), [id, resumeAgent]);
  const controlBusy =
    agents.pending === connectionId &&
    (agents.pendingAction === "stop" || agents.pendingAction === "resume");
  return {
    /** The roster's state: whether the connection list is read, and how that went. */
    agents,
    connection,
    phase,
    live,
    asks,
    history,
    dock,
    /** Stop or Resume is on its way to the Home. */
    controlBusy,
    stop,
    resume,
    showEarlier: read.showEarlier,
    retry: read.retry,
  };
}
