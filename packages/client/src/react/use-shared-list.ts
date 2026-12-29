import { ThreadIdSchema } from "@opensteer/core";
import { useCallback, useMemo } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import type { ConnectedAgentRosterLine } from "../host/connected-agent-roster.js";
import { companyRefuses } from "../host/from-company.js";
import {
  agentHoldings,
  sameSharedList,
  sharedList,
  type AgentHolding,
  type SharedList,
  type SharedListTask,
} from "../host/shared-list.js";
import { useConnectedAgentsNow } from "./use-connected-agents-now.js";
import { useHostSelector } from "./use-host-snapshot.js";

/** What one agent is at now, for its own page (`agentHoldings`); nothing while the Home is away. */
export function useAgentHoldings(
  client: HostClient,
  connectionId: string,
  tasks?: readonly SharedListTask[],
): readonly AgentHolding[] {
  const select = useCallback(
    (snapshot: HostSnapshot) =>
      snapshot.connection === "connected"
        ? agentHoldings(
            connectionId,
            snapshot.tabs.rows.values(),
            runningTasks(snapshot.activeTasks),
            snapshot.agentLive?.[connectionId],
            tasks,
          )
        : noHoldings,
    [connectionId, tasks],
  );
  return useHostSelector(client, select, sameHoldings);
}
const noHoldings: readonly AgentHolding[] = [];
const sameHoldings = (left: readonly AgentHolding[], right: readonly AgentHolding[]) =>
  left.length === right.length &&
  left.every(({ id, name }, index) => right[index]!.id === id && right[index]!.name === name);

/** The tasks at work, as `sharedList` reads them. */
export function runningTasks(activeTasks: HostSnapshot["activeTasks"]): readonly SharedListTask[] {
  return activeTasks.flatMap(({ thread }) =>
    thread.status === "running"
      ? [
          {
            id: ThreadIdSchema.parse(thread.id),
            title: thread.title,
            originConnectionId: thread.originConnectionId,
          },
        ]
      : [],
  );
}

/** Live use beside the agents, once browsers and devices have loaded. */
export function useSharedList(
  client: HostClient,
  roster: readonly ConnectedAgentRosterLine[] | null,
  hereId: string | null = null,
): SharedList | null {
  const now = useConnectedAgentsNow(client);
  const agents = useMemo(
    () =>
      (roster ?? [])
        .filter(({ state }) => state !== "stopped")
        .map(({ connectionId, name }) => ({
          id: connectionId,
          name,
        })),
    [roster],
  );
  const select = useCallback(
    (snapshot: HostSnapshot): SharedList | null => {
      const { activeTasks, loadedResources } = snapshot;
      if (!loadedResources.includes("browser-profile") || !loadedResources.includes("machine"))
        return null;
      const refused = companyRefuses(snapshot.company, "agents");
      return sharedList({
        snapshot,
        tabs: snapshot.tabs.rows.values(),
        agents: refused ? [] : agents,
        now,
        runningTasks: runningTasks(activeTasks),
        live: snapshot.connection === "connected",
        hereId,
      });
    },
    [agents, hereId, now],
  );
  return useHostSelector(client, select, sameSharedList);
}
