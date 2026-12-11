import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { connectedAgentsClient, type ConnectedAgentsSnapshot } from "../host/connected-agents.js";
import {
  readAgentAppOptions,
  readAgentPluginOptions,
  type AppOption,
  type PluginOptions,
} from "../host/connected-agent-options.js";
import { agentWords } from "../host/connected-agents-copy.js";
import { agentSignInsRead } from "../host/agent-sign-in.js";
import type { AgentConnectionPendingSignIn } from "@opensteer/protocol";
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
  grantsAvailable: false,
};
const detachedSubscribe = () => () => {};
const detachedSnapshot = () => empty;

/** Mounted by Settings and the Agents door while open; construction and Host attachment read nothing. */
export function useConnectedAgents(client: HostClient | null) {
  const resource = useMemo(() => (client ? connectedAgentsClient(client) : null), [client]);
  useEffect(() => resource?.start(), [resource]);
  const state = useSyncExternalStore(
    resource?.subscribe ?? detachedSubscribe,
    resource?.getSnapshot ?? detachedSnapshot,
    resource?.getSnapshot ?? detachedSnapshot,
  );
  return {
    ...state,
    refresh: resource?.refresh,
    revoke: resource?.revoke,
    update: resource?.update,
    remove: resource?.remove,
    stop: resource?.stop,
    resume: resource?.resume,
    dismiss: resource?.dismiss,
  };
}

/** A list read only once the person opens it; `null` data until then. */
export type AgentOptionsRead<T> =
  | { readonly status: "idle" | "loading" }
  | { readonly status: "ready"; readonly data: T }
  | { readonly status: "failed"; readonly error: string; readonly retry: () => void };

function useLazyRead<T>(
  client: HostClient | null,
  wanted: boolean,
  read: (client: HostClient, signal: AbortSignal) => Promise<T>,
  /** Tells when what was read may have changed: a read list is read again, still shown meanwhile. */
  changes?: (client: HostClient, changed: () => void) => () => void,
): AgentOptionsRead<T> {
  const [result, setResult] = useState<{
    client: HostClient;
    state: AgentOptionsRead<T>;
    generation: number;
  }>();
  const [generation, setGeneration] = useState(0);
  const state = result?.client === client ? result.state : { status: "idle" as const };
  const [attempt, setAttempt] = useState(0);
  const current = state.status === "ready" && result?.generation === generation;
  const shown = state.status === "ready";
  useEffect(() => {
    if (!client || !wanted || !changes) return;
    return changes(client, () => setGeneration((n) => n + 1));
  }, [client, wanted, changes]);
  useEffect(() => {
    if (!client || !wanted || current) return;
    const controller = new AbortController();
    const receive = (state: AgentOptionsRead<T>) => {
      if (!controller.signal.aborted) setResult({ client, state, generation });
    };
    // A list already shown stays while it is read again.
    if (!shown) receive({ status: "loading" });
    read(client, controller.signal).then(
      (data) => receive({ status: "ready", data }),
      () =>
        shown
          ? undefined
          : receive({
              status: "failed",
              error: agentWords("consent.edge.listFailed"),
              retry: () => setAttempt((n) => n + 1),
            }),
    );
    return () => controller.abort();
    // `shown` only decides whether a reread says loading; it never starts one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, wanted, current, attempt, read, generation]);
  return state;
}

// A client that can't say when plugins change (a test's) keeps its first read.
const pluginChanges = (client: HostClient, changed: () => void) =>
  typeof client.subscribePluginsChanged === "function"
    ? client.subscribePluginsChanged(changed)
    : () => {};

/** Apps and phone screens approved on the person's Devices, read when `wanted` first holds. */
export function useAgentAppOptions(
  client: HostClient | null,
  wanted: boolean,
): AgentOptionsRead<readonly AppOption[]> {
  return useLazyRead(client, wanted, readAgentAppOptions);
}

/**
 * Installed plugins, local servers and device data accounts, read when `wanted` first holds and
 * again when the Home says plugins changed (the engine became ready, one was installed).
 */
export function useAgentPluginOptions(
  client: HostClient | null,
  wanted: boolean,
): AgentOptionsRead<PluginOptions> {
  return useLazyRead(client, wanted, readAgentPluginOptions, pluginChanges);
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
