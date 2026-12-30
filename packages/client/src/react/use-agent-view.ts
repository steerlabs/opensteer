import { accessProposal } from "../access/requests.js";
import { useAccessReceipt } from "./use-access-request.js";
import { taskStopped, type AgentConnectionId, type AgentOperationView } from "@opensteer/core";
import { scriptReviewText } from "@opensteer/protocol/command-review";
import { useCallback, useMemo, useState, useEffect, useRef } from "react";
import { agentActivityRevision, agentLiveOf } from "../host/agent-live.js";
import { requestAgentId, shownTarget } from "../host/agent-work.js";
import { grantDevices } from "../host/agent-grant-coverage.js";
import { agentUseLine } from "../access/agent-use.js";
import { accessRead } from "../access/client.js";
import { useClientRead } from "./use-client-read.js";
import { agentDock, agentHistory, holdingCount } from "../host/agent-view.js";
import type { HostClient, HostSnapshot, WaitingRequestView } from "../host/client.js";
import { connectedAgentPhase, connectedAgentConnected } from "../host/connected-agent-view.js";
import { unwrapRpcResult } from "../host/host-session-client.js";
import { workWords } from "../host/agent-work-copy.js";
import { livePage } from "../host/shared-list.js";
import { useAgentHoldings } from "./use-shared-list.js";
import { useConnectedAgentHistory } from "./use-connected-agent-history.js";
import { threadInDirectory } from "../host/host-snapshot-selectors.js";
import { useResumeDelay } from "./use-resume-delay.js";
import { useConnectedAgents, useLiveTasks } from "./use-connected-agents.js";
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
  options: {
    readonly sharedDeviceName?: string | null;
    readonly requestId?: string | null;
    /** The phone app's `useHeldTouch`, from around the dock. */
    readonly touched?: boolean;
  } = {},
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
  // A connected agent has no task transcript to hold the receipt. Read the answer
  // when the ask leaves the live list, even if a different device answered it.
  const previous = useRef(asks);
  const [last, setLast] = useState<string | null>(null);
  useEffect(() => setLast(null), [connectionId, options.requestId]);
  useEffect(() => {
    const settled = previous.current.find(
      ({ request }) =>
        requestAgentId(request) === connectionId &&
        request.command &&
        accessProposal(request.command) &&
        !asks.some((item) => item.request.id === request.id),
    );
    previous.current = asks;
    if (settled) setLast(settled.request.id);
  }, [connectionId, asks]);
  const focused = last ?? options.requestId ?? null;
  const receipt = useAccessReceipt(
    client,
    null,
    asks.some(({ request }) => request.id === focused) ? null : focused,
    connectionId,
  );
  const read = useConnectedAgentHistory(client, connectionId, agentActivityRevision(live));
  const tasks = useLiveTasks(client);
  const { sharedDeviceName } = options;
  const holdings = useAgentHoldings(client, connectionId, connection?.tasks);
  const [expanded, setExpanded] = useState<string | null>(null);
  const phase = connection ? connectedAgentPhase(connection, agents.revoked) : null;
  const profiles = useHostSelector(client, (s) => s.browserProfiles);
  const machines = useHostSelector(client, (s) => s.machines);
  const { data: permissions } = useClientRead(connection ? accessRead(client) : null);
  const access = useMemo(() => {
    if (!connection || !phase || !connectedAgentConnected(phase)) return [];
    return agentUseLine(
      connection.grant,
      { profiles, devices: grantDevices(machines) },
      permissions,
      "full",
    );
  }, [connection, phase, profiles, machines, permissions]);
  // The Home writes down the page as an operation ends. Until then, with one running, it is the
  // tab its latest command went to.
  const page = useHostSelector(
    client,
    (s) => livePage(live, s.tabs),
    (a, b) => a?.tabId === b?.tabId && a?.title === b?.title,
  );
  const liveId = live?.operations.at(-1)?.id;
  const history = useMemo(
    () =>
      agentHistory({
        page: read.page && {
          ...read.page,
          commands: read.page.commands.map((command) => {
            const task = command.task;
            if (!task) return command;
            const thread = threadInDirectory(task.id, tasks);
            return thread
              ? {
                  ...command,
                  task: {
                    ...task,
                    title: thread.title.trim() || task.title,
                    stopped: taskStopped(thread),
                    queuedForAgent: thread.queuedForAgent ?? undefined,
                  },
                }
              : command;
          }),
        },
        liveId,
        tasks: connection?.tasks,
        loadingMore: read.loadingMore,
        failed: read.failed,
        shown: (operations: readonly AgentOperationView[]) =>
          operations.map((operation) => ({
            ...operation,
            target: shownTarget(operation.target),
            ...(page &&
            operation.id === liveId &&
            operation.state === "handed-off" &&
            !operation.outcome
              ? { page }
              : {}),
          })),
        sharedDeviceName: sharedDeviceName ?? null,
      }),
    [
      read.failed,
      read.loadingMore,
      read.page,
      sharedDeviceName,
      page,
      liveId,
      tasks,
      connection?.tasks,
    ],
  );
  const dock = useMemo(
    () =>
      connection && phase
        ? agentDock({
            connection,
            phase,
            live,
            asks,
            pageTitle: page?.title,
            current: history.current,
            latest: history.latest,
          })
        : null,
    [asks, connection, history, live, page, phase],
  );
  const { stop: stopAgent, resume: resumeAgent } = agents;
  const id = connectionId as AgentConnectionId;
  const stop = useCallback(() => stopAgent?.(id) ?? Promise.resolve(false), [id, stopAgent]);
  const resume = useCallback(() => resumeAgent?.(id) ?? Promise.resolve(false), [id, resumeAgent]);
  const pending = agents.pending === connectionId ? agents.pendingAction : null;
  const controlBusy =
    useResumeDelay(
      pending === "stop" ? "stop" : dock?.control?.kind,
      { client, connectionId },
      options.touched,
    ) ||
    pending === "stop" ||
    pending === "resume";
  return {
    /** The roster's state: whether the connection list is read, and how that went. */
    agents,
    connection,
    phase,
    live,
    asks,
    receipt,
    history,
    access,
    holdings,
    disclosure:
      holdings.length && dock && dock.state !== "ended"
        ? {
            label: holdingCount(holdings),
            expanded: expanded === connectionId,
            toggle: () => setExpanded(expanded === connectionId ? null : connectionId),
          }
        : null,
    dock,
    /** A control is pending or Resume just took the place of Stop. */
    controlBusy,
    stop,
    resume,
    showEarlier: read.showEarlier,
    retry: read.retry,
  };
}

/** Mounted only for an open line. A Home that did not offer calls gets no extra input. */
export function useOperationCalls(
  client: HostClient,
  connectionId: string,
  operationId: AgentOperationView["id"] | null,
) {
  const [calls, setCalls] = useState<string | null>(null);
  useEffect(() => {
    setCalls(null);
    if (!operationId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void client.rpc["connections.activity"]({ connectionId, operationId }, { signal })
      .then((result) => unwrapRpcResult(result).calls)
      .catch(() => undefined)
      .then((text) => {
        if (signal.aborted) return;
        setCalls(text === undefined ? workWords("trace.callsUnavailable") : scriptReviewText(text));
      });
    return () => controller.abort();
  }, [client, connectionId, operationId]);
  return calls;
}
