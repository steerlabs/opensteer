import { useMemo } from "react";
import type { HostClient } from "../host/client.js";
import {
  connectedAgentGroupDistinctions,
  connectedAgentRowDistinctions,
  matchingConnectedAgentGroups,
  matchingConnectedAgentRows,
  type ConnectedAgentNow,
  type ConnectedAgentSidebarGroup,
} from "../host/connected-agents-now.js";
import { useConnectedAgents } from "./use-connected-agents.js";

/** The catalog is only needed if two visible rows would otherwise read the same. */
export function useConnectedAgentRowDistinctions(
  client: HostClient | null,
  agents: readonly ConnectedAgentNow[],
  sharedDeviceName?: string | null,
) {
  const matching = useMemo(
    () => matchingConnectedAgentRows(agents, sharedDeviceName),
    [agents, sharedDeviceName],
  );
  const { connections } = useConnectedAgents(matching.size ? client : null);
  return useMemo(
    () => connectedAgentRowDistinctions(agents, matching, connections),
    [agents, matching, connections],
  );
}

/**
 * Two connections of one agent read as two groups of the same name: each is told apart by when it
 * connected, by connection id. The catalog is read only when two groups would read the same.
 */
export function useConnectedAgentGroupDistinctions(
  client: HostClient | null,
  groups: readonly Pick<ConnectedAgentSidebarGroup, "connectionId" | "agent">[],
) {
  const matching = useMemo(() => matchingConnectedAgentGroups(groups), [groups]);
  const { connections } = useConnectedAgents(matching.size ? client : null);
  return useMemo(
    () => connectedAgentGroupDistinctions(matching, connections),
    [matching, connections],
  );
}
