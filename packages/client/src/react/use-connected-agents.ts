import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { readTaskActivity } from "../host/agent-work.js";
import type { AgentOperationView } from "@opensteer/core";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { connectedAgentLive, connectedAgentWorkingTasks } from "../host/connected-agent-view.js";
import { unwrapRpcResult } from "../host/host-session-client.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { shownOperations } from "../host/approved-app-names.js";
import { useApprovedAppNames } from "./use-approved-app-names.js";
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

export function useConnectedAgentLive(client: HostClient, connectionId: string) {
  const tasks = useHostSelector(client, selectActiveTasks);
  const working = connectedAgentWorkingTasks(connectionId, tasks);
  const sessions = working.length
    ? working
        .map(({ thread }) => thread.externalWork?.sessionId)
        .sort()
        .join(",")
    : null;
  const [result, setResult] = useState<{
    client: HostClient;
    connectionId: string;
    sessions: string;
    operations: readonly AgentOperationView[];
  }>();
  useEffect(() => {
    if (sessions === null) return;
    const controller = new AbortController();
    void client.rpc["connections.activity"]({ connectionId }, { signal: controller.signal })
      .then(unwrapRpcResult)
      .then(({ operations }) => {
        if (!controller.signal.aborted) setResult({ client, connectionId, sessions, operations });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [client, connectionId, sessions]);
  return connectedAgentLive(
    working,
    sessions !== null &&
      result?.client === client &&
      result.connectionId === connectionId &&
      result.sessions === sessions
      ? result.operations
      : undefined,
  );
}

/** A connected agent's task's operations as `useTaskActivityRead` reads them, and how that went. */
export interface TaskActivityRead {
  /** Its operations, as the person is shown them; undefined until read, and after a read failed. */
  readonly operations: readonly AgentOperationView[] | undefined;
  /** The latest read failed: what it did could not be read, which is not the same as loading. */
  readonly failed: boolean;
  /** Reads them again, as loading until that read answers. */
  readonly retry: () => void;
}

export function useTaskActivity(
  client: HostClient | null,
  threadId: string,
  revision: string | null,
) {
  return useTaskActivityRead(client, threadId, revision).operations;
}

/**
 * A connected agent's task's operations, read again when `revision` changes, telling a read still
 * under way from one that failed so a reader can offer to try again.
 */
export function useTaskActivityRead(
  client: HostClient | null,
  threadId: string,
  revision: string | null,
): TaskActivityRead {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    client: HostClient;
    threadId: string;
    attempt: number;
    operations: readonly AgentOperationView[] | undefined;
  }>();
  useEffect(() => {
    if (!client || revision === null) return;
    const controller = new AbortController();
    const receive = (operations?: readonly AgentOperationView[]) => {
      if (!controller.signal.aborted) setResult({ client, threadId, attempt, operations });
    };
    void readTaskActivity(client, threadId, controller.signal).then(receive, () => receive());
    return () => controller.abort();
  }, [attempt, client, threadId, revision]);
  const current =
    revision !== null && result?.client === client && result.threadId === threadId
      ? result
      : undefined;
  // A retry is loading until it answers, not still the failure it is answering.
  const retrying = current !== undefined && current.attempt !== attempt;
  const operations = retrying ? undefined : current?.operations;
  // The person watches this task: a Mac app in its activity goes by the name they approved.
  const names = useApprovedAppNames(client, operations?.map(({ target }) => target) ?? []);
  const shown = useMemo(
    () => (operations ? shownOperations(operations, names) : undefined),
    [operations, names],
  );
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const failed = current !== undefined && !retrying && current.operations === undefined;
  return useMemo(() => ({ operations: shown, failed, retry }), [shown, failed, retry]);
}
