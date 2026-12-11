import { useMemo } from "react";
import { shownOperations } from "../host/approved-app-names.js";
import type { HostClient } from "../host/client.js";
import {
  connectedAgentRoster,
  type ConnectedAgentRosterLine,
} from "../host/connected-agent-roster.js";
import { useApprovedAppNames } from "./use-approved-app-names.js";
import { useConnectedAgents } from "./use-connected-agents.js";
import { useConnectedAgentsNow } from "./use-connected-agents-now.js";

/**
 * Every connected agent on one line (`connectedAgentRoster`), for a list of agents: who asks, who
 * works, who is stopped, whose latest step failed. It reads the list of connections, which carries
 * each agent's newest step and is read again as an agent's history moves; what an agent does now
 * needs no read of its own. Null until the list of connections is read.
 */
export function useConnectedAgentRoster(
  client: HostClient,
  options: { readonly sharedDeviceName?: string | null } = {},
): readonly ConnectedAgentRosterLine[] | null {
  const { connections, revoked } = useConnectedAgents(client);
  const now = useConnectedAgentsNow(client);

  // The person reads this list: a Mac app in it goes by the name they approved.
  const targets = useMemo(
    () =>
      (connections ?? []).flatMap(({ latestOperation }) =>
        latestOperation ? [latestOperation.target] : [],
      ),
    [connections],
  );
  const names = useApprovedAppNames(client, targets);
  return useMemo(() => {
    if (!connections) return null;
    return connectedAgentRoster({
      connections: connections.map((connection) =>
        connection.latestOperation
          ? {
              ...connection,
              latestOperation: shownOperations([connection.latestOperation], names)[0]!,
            }
          : connection,
      ),
      now,
      revoked,
      sharedDeviceName: options.sharedDeviceName ?? null,
    });
  }, [connections, names, now, options.sharedDeviceName, revoked]);
}
