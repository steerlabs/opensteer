import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import type { HeldConnection } from "../host/connected-agent-view.js";
import { companyRefuses } from "../host/from-company.js";
import { useHostSelector, useHostSelectorWhen } from "./use-host-snapshot.js";
import { connectedAgentsClient, type ConnectedAgentsSnapshot } from "../host/connected-agents.js";
import { agentSignInsRead } from "../host/agent-sign-in.js";
import type { AgentConnectionListing, AgentConnectionPendingSignIn } from "@opensteer/protocol";
import { useClientRead } from "./use-client-read.js";
const empty: ConnectedAgentsSnapshot = {
  connections: null,
  error: null,
  readFailed: false,
  issue: null,
  pending: null,
  pendingAction: null,
  revoked: new Set(),
  conflict: null,
};
const detachedSubscribe = () => () => {};
const detachedSnapshot = () => empty;
const selectRefused = ({ company }: HostSnapshot) => companyRefuses(company, "agents");

/** Mounted by Settings and the Agents door while open; construction and Host attachment read nothing. */
export function useConnectedAgents(client: HostClient | null, { observeOnly = false } = {}) {
  const resource = useMemo(() => (client ? connectedAgentsClient(client) : null), [client]);
  useEffect(() => (observeOnly ? undefined : resource?.start()), [resource, observeOnly]);
  const state = useSyncExternalStore(
    resource?.subscribe ?? detachedSubscribe,
    resource?.getSnapshot ?? detachedSnapshot,
    resource?.getSnapshot ?? detachedSnapshot,
  );
  const refused = useHostSelectorWhen(client, client !== null, selectRefused, null);
  const connections = useMemo(
    (): readonly HeldConnection<AgentConnectionListing>[] | null =>
      refused && state.connections
        ? state.connections.map((connection) => ({ ...connection, refused }))
        : state.connections,
    [refused, state.connections],
  );
  return {
    ...state,
    connections,
    refresh: resource?.refresh,
    revoke: resource?.revoke,
    update: resource?.update,
    remove: resource?.remove,
    stop: resource?.stop,
    resume: resource?.resume,
    dismiss: resource?.dismiss,
  };
}

/**
 * Sign-ins waiting for the person's answer, oldest first, read again whenever the Home says
 * connections changed. `null` until read, and while it can't be.
 */
export function useAgentSignIns(
  client: HostClient | null,
): readonly AgentConnectionPendingSignIn[] | null {
  const resource = useMemo(() => (client ? agentSignInsRead(client) : null), [client]);
  const state = useClientRead(resource);
  return state.status === "ready" ? state.data : null;
}

const selectActiveTasks = (snapshot: HostSnapshot) => snapshot.activeTasks;
const selectThreads = (snapshot: HostSnapshot) => snapshot.threads;
const selectTaskList = (snapshot: HostSnapshot) => snapshot.tasks;

/**
 * The tasks as the Home's live task updates hold them (`threadInDirectory` reads it): a chat's
 * page reads from it whether its tasks run, so a Stop ends when the Run does, with no poll.
 */
export function useLiveTasks(
  client: HostClient,
): Pick<HostSnapshot, "threads" | "tasks" | "activeTasks"> {
  const threads = useHostSelector(client, selectThreads);
  const tasks = useHostSelector(client, selectTaskList);
  const activeTasks = useHostSelector(client, selectActiveTasks);
  return useMemo(() => ({ threads, tasks, activeTasks }), [threads, tasks, activeTasks]);
}
