import { readTaskActivity, taskActivityKey } from "../host/agent-work.js";
import { shownTarget } from "../host/approved-app-names.js";
import { useApprovedAppNames } from "./use-approved-app-names.js";
import type { ChatScreenHost } from "../host/chat-screen-host.js";
import type { HostSnapshot, ThreadSummary, WaitingRequestView } from "../host/client.js";
import { connectedAgentsNow, connectedAgentsSidebar } from "../host/connected-agents-now.js";
import { threadInDirectory } from "../host/host-snapshot-selectors.js";
import type { HostSnapshotSource } from "../host/host-snapshot-store.js";
import { useHostSelector } from "./use-host-snapshot.js";
import type { AgentLiveWork, AgentOperationView, ConnectedAgentActivity } from "@opensteer/core";
import { useCallback, useEffect, useMemo, useState } from "react";

function selectTasks(snapshot: HostSnapshot, connectionId: string | undefined) {
  const ids = new Set<string>();
  for (const { thread } of snapshot.activeTasks)
    if (thread.externalWork?.status === "active") ids.add(thread.id);
  for (const thread of snapshot.threads)
    if (thread.externalWork?.status === "active" && thread.status !== "idle") ids.add(thread.id);
  for (const { request } of snapshot.waitingRequests)
    if (request.originatingAgentSessionId) ids.add(request.originatingThreadId);

  const tasks: ThreadSummary[] = [];
  for (const id of ids) {
    const task = threadInDirectory(id, snapshot);
    if (
      task?.externalWork?.status === "active" &&
      (connectionId === undefined || task.externalWork.connection.id === connectionId)
    )
      tasks.push(task);
  }
  return tasks;
}

function sameTasks(a: readonly ThreadSummary[], b: readonly ThreadSummary[]) {
  return (
    a.length === b.length &&
    a.every((task, index) => {
      const next = b[index]!;
      return (
        task.id === next.id &&
        task.externalWork === next.externalWork &&
        taskActivityKey(task) === taskActivityKey(next)
      );
    })
  );
}

function sameWaiting(a: readonly WaitingRequestView[], b: readonly WaitingRequestView[]) {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

type LiveWorkByTask = Readonly<Record<string, AgentLiveWork>>;

function sameLive(a: LiveWorkByTask, b: LiveWorkByTask) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

const noLiveWork: LiveWorkByTask = {};

/**
 * The directory and what the Home says each session is doing now: enough to name and count
 * sessions and say whether each works, waits on the person, or is quiet. No read of its own.
 */
export function useActiveConnectedAgentSessions(
  hostClient: HostSnapshotSource,
  connectionId?: string,
) {
  const select = useCallback(
    (snapshot: HostSnapshot) => selectTasks(snapshot, connectionId),
    [connectionId],
  );
  const tasks = useHostSelector(hostClient, select, sameTasks);
  const selectWaiting = useCallback(
    (snapshot: HostSnapshot) =>
      snapshot.waitingRequests.filter(({ request }) =>
        tasks.some(
          ({ externalWork }) => externalWork?.sessionId === request.originatingAgentSessionId,
        ),
      ),
    [tasks],
  );
  const waitingRequests = useHostSelector(hostClient, selectWaiting, sameWaiting);
  const selectLive = useCallback(
    (snapshot: HostSnapshot): LiveWorkByTask => {
      const all = snapshot.agentLiveWork;
      if (!all) return noLiveWork;
      const live: Record<string, AgentLiveWork> = {};
      for (const { id } of tasks) if (all[id]) live[id] = all[id];
      return live;
    },
    [tasks],
  );
  const liveWork = useHostSelector(hostClient, selectLive, sameLive);
  const view = useMemo(
    () => connectedAgentsNow({ tasks, waitingRequests, liveWork }),
    [tasks, waitingRequests, liveWork],
  );
  return { tasks, waitingRequests, liveWork, view };
}

/** A Mac app by the name the person approved it under, wherever a live record names it. */
function shownLiveWork(
  live: LiveWorkByTask,
  names: Parameters<typeof shownTarget>[1],
): LiveWorkByTask {
  if (!names?.size) return live;
  const shown: Record<string, AgentLiveWork> = {};
  for (const [id, work] of Object.entries(live))
    shown[id] = {
      ...work,
      ...(work.operations
        ? {
            operations: work.operations.map((operation) => ({
              ...operation,
              target: shownTarget(operation.target, names),
            })),
          }
        : {}),
      ...(work.target ? { target: shownTarget(work.target, names) } : {}),
      ...(work.lastTarget ? { lastTarget: shownTarget(work.lastTarget, names) } : {}),
    };
  return shown;
}

/**
 * The sessions as `useActiveConnectedAgentSessions` reads them, with Mac apps by their approved
 * names and deleted browser profiles left out. `readActivity` also reads each open session's
 * operations, for a page that lists them; what each session does now never needs that read.
 */
export function useConnectedAgentWork(
  hostClient: HostSnapshotSource & {
    readonly rpc: Pick<
      ChatScreenHost["rpc"],
      "threads.activity" | "integration.computer.apps.approved"
    >;
  },
  connectionId?: string,
  readActivity = true,
) {
  const { tasks, waitingRequests, liveWork } = useActiveConnectedAgentSessions(
    hostClient,
    connectionId,
  );
  const [activityRead, setActivityRead] = useState(0);
  const refresh = useCallback(() => setActivityRead((revision) => revision + 1), []);
  const [read, setRead] = useState<{
    client: typeof hostClient;
    byTask: ReadonlyMap<string, readonly AgentOperationView[]>;
  }>();
  useEffect(() => {
    if (!readActivity || !tasks.length) return;
    const controller = new AbortController();
    void Promise.all(
      tasks.map(async ({ id }) => {
        const operations = await readTaskActivity(hostClient, id, controller.signal).catch(
          () => undefined,
        );
        return [id, operations] as const;
      }),
    ).then((pages) => {
      if (controller.signal.aborted) return;
      setRead((previous) => {
        const cached = previous?.client === hostClient ? previous.byTask : undefined;
        const byTask = new Map<string, readonly AgentOperationView[]>();
        for (const [id, operations] of pages) {
          const activity = operations ?? cached?.get(id);
          if (activity) byTask.set(id, activity);
        }
        return { client: hostClient, byTask };
      });
    });
    return () => controller.abort();
  }, [hostClient, tasks, activityRead, readActivity]);
  const activity = read?.client === hostClient ? read.byTask : undefined;
  const profiles = useHostSelector(hostClient, (snapshot) => {
    const inventory = snapshot.browserProfiles;
    return snapshot.loadedResources.includes("browser-profile") ? inventory : null;
  });
  // What each agent is working in, as the person sees it: a Mac app by the name they approved.
  const liveTargets = useMemo(
    () =>
      Object.values(liveWork).flatMap((work) => [
        ...(work.operations ?? []).map(({ target }) => target),
        ...(work.target ? [work.target] : []),
        ...(work.lastTarget ? [work.lastTarget] : []),
      ]),
    [liveWork],
  );
  const names = useApprovedAppNames(hostClient, liveTargets);
  const view = useMemo(
    () =>
      connectedAgentsNow({
        tasks,
        waitingRequests,
        liveWork: shownLiveWork(liveWork, names),
        profileIds: profiles ? new Set(profiles.map(({ id }) => id)) : undefined,
      }),
    [liveWork, names, profiles, tasks, waitingRequests],
  );
  return { view, tasks, activity, refresh };
}

type ConnectedActivityByConnection = Readonly<Record<string, ConnectedAgentActivity>>;
const noConnectedActivity: ConnectedActivityByConnection = {};

function sameConnectedActivity(a: ConnectedActivityByConnection, b: ConnectedActivityByConnection) {
  if (a === b) return true;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * Unified connected-agents sidebar state: combines live direct-work sessions, pending requests,
 * and witnessed MCP activity across all tools with zero extra RPC reads while idle.
 */
export function useConnectedAgentsSidebar(
  hostClient: HostSnapshotSource & {
    readonly rpc: Pick<
      ChatScreenHost["rpc"],
      "threads.activity" | "integration.computer.apps.approved"
    >;
  },
  dismissedBefore?: Readonly<Record<string, string>>,
) {
  const work = useConnectedAgentWork(hostClient, undefined, false);
  const connectedActivity = useHostSelector(
    hostClient,
    (snapshot) => snapshot.connectedAgentActivity ?? noConnectedActivity,
    sameConnectedActivity,
  );
  const hasCalmRecent = useMemo(
    () =>
      Object.values(connectedActivity).some(
        (notice) => !notice.cleared && notice.items.some((item) => !item.inFlight),
      ),
    [connectedActivity],
  );
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!hasCalmRecent) return;
    const timer = setInterval(() => setTick((value) => value + 1), 30_000);
    return () => clearInterval(timer);
  }, [hasCalmRecent]);
  const sidebar = useMemo(
    () =>
      connectedAgentsSidebar({
        work: work.view,
        activity: connectedActivity,
        dismissedBefore,
        now: new Date(),
      }),
    // `tick` intentionally refreshes relative timestamps ("just now" -> "1m") while calm rows dwell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [work.view, connectedActivity, dismissedBefore, tick],
  );
  return { sidebar, work: work.view, connectedActivity };
}
