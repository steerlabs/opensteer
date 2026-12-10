import type { AgentOperationView } from "@opensteer/core";
import { useCallback, useEffect, useMemo, useState } from "react";
import { readTaskActivity, taskActivityKey } from "../host/agent-work.js";
import { shownOperations } from "../host/approved-app-names.js";
import type { HostClient, HostSnapshot, ThreadSummary } from "../host/client.js";
import {
  connectedAgentRoster,
  type ConnectedAgentLatestSession,
  type ConnectedAgentRosterLine,
} from "../host/connected-agent-roster.js";
import { useApprovedAppNames } from "./use-approved-app-names.js";
import { useConnectedAgentWork } from "./use-connected-agent-sessions.js";
import { useConnectedAgents } from "./use-connected-agents.js";
import { useHostSelector } from "./use-host-snapshot.js";

type LatestTask = Pick<ThreadSummary, "id" | "updatedAt" | "revision" | "status" | "externalWork">;

/** Each connection's latest session, by the task it works, from the tasks this app holds. */
function selectLatest(snapshot: HostSnapshot): readonly LatestTask[] {
  const byConnection = new Map<string, LatestTask>();
  const consider = (thread: LatestTask) => {
    const id = thread.externalWork?.connection.id;
    if (!id) return;
    const held = byConnection.get(id);
    if (!held || Date.parse(thread.updatedAt) > Date.parse(held.updatedAt))
      byConnection.set(id, thread);
  };
  snapshot.threads.forEach(consider);
  snapshot.tasks?.entries.forEach(({ thread }) => consider(thread));
  snapshot.activeTasks.forEach(({ thread }) => consider(thread));
  for (const list of Object.values(snapshot.doneTasks ?? {}))
    list.entries.forEach(({ thread }) => consider(thread));
  return [...byConnection.values()].sort((left, right) => left.id.localeCompare(right.id));
}

function sameLatest(left: readonly LatestTask[], right: readonly LatestTask[]): boolean {
  return (
    left.length === right.length &&
    left.every((task, index) => {
      const other = right[index]!;
      return (
        task.id === other.id &&
        task.externalWork?.sessionId === other.externalWork?.sessionId &&
        taskActivityKey(task) === taskActivityKey(other)
      );
    })
  );
}

/**
 * Every connected agent on one line (`connectedAgentRoster`), for a list of agents: who asks, who
 * works, whose latest step failed, and what opening each one opens. It reads the list of
 * connections and, for each agent, its latest session's operations, again whenever the Home
 * publishes that task; what an agent does now needs no read of its own. Null until the list of
 * connections is read.
 */
export function useConnectedAgentRoster(
  client: HostClient,
  options: { readonly sharedDeviceName?: string | null } = {},
): readonly ConnectedAgentRosterLine[] | null {
  const { connections, revoked } = useConnectedAgents(client);
  const { view } = useConnectedAgentWork(client, undefined, false);
  const latest = useHostSelector(client, selectLatest, sameLatest);
  const [read, setRead] = useState<{
    readonly client: HostClient;
    readonly byTask: ReadonlyMap<string, readonly AgentOperationView[]>;
  }>();
  const readKey = latest.map((task) => `${task.id}:${taskActivityKey(task) ?? ""}`).join(",");
  const readLatest = useCallback(
    (signal: AbortSignal) =>
      Promise.all(
        latest.map(
          async ({ id }) =>
            [id, await readTaskActivity(client, id, signal).catch(() => undefined)] as const,
        ),
      ),
    // `readKey` says when a task's activity may have changed; `latest` alone changes with it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, readKey],
  );
  useEffect(() => {
    if (!latest.length) return;
    const controller = new AbortController();
    void readLatest(controller.signal).then((pages) => {
      if (controller.signal.aborted) return;
      setRead((previous) => {
        const cached = previous?.client === client ? previous.byTask : undefined;
        const byTask = new Map<string, readonly AgentOperationView[]>();
        // A read that failed keeps what was shown: what an agent did never blanks.
        for (const [id, operations] of pages) {
          const shown = operations ?? cached?.get(id);
          if (shown) byTask.set(id, shown);
        }
        return { client, byTask };
      });
    });
    return () => controller.abort();
  }, [client, latest.length, readLatest]);
  const byTask = read?.client === client ? read.byTask : undefined;
  // The person reads this list: a Mac app in it goes by the name they approved.
  const targets = useMemo(
    () => [...(byTask?.values() ?? [])].flatMap((page) => page.map(({ target }) => target)),
    [byTask],
  );
  const names = useApprovedAppNames(client, targets);
  return useMemo(() => {
    if (!connections) return null;
    const sessions = new Map<string, ConnectedAgentLatestSession>();
    for (const task of latest) {
      const work = task.externalWork;
      if (!work) continue;
      const operations = byTask?.get(task.id);
      sessions.set(work.connection.id, {
        threadId: task.id,
        sessionId: work.sessionId,
        // `threads.activity` lists newest first; a trace reads oldest first.
        ...(operations
          ? {
              operations: [...shownOperations(operations, names)]
                .filter(({ sessionId }) => sessionId === work.sessionId)
                .reverse(),
            }
          : {}),
      });
    }
    return connectedAgentRoster({
      connections,
      now: view.agents,
      latest: sessions,
      revoked,
      sharedDeviceName: options.sharedDeviceName ?? null,
    });
  }, [byTask, connections, latest, names, options.sharedDeviceName, revoked, view.agents]);
}
