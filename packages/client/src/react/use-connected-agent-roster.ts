import type { AgentOperationView } from "@opensteer/core";
import { useEffect, useMemo, useRef, useState } from "react";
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

interface InFlightTaskRead {
  readonly key: string;
  readonly seq: number;
  readonly controller: AbortController;
}

interface RosterReadTracker {
  readonly client: HostClient;
  /** Activity key last settled (succeeded or failed) for each currently listed task. */
  readonly settled: Map<string, string>;
  /** Currently running activity read per listed task. */
  readonly inFlight: Map<string, InFlightTaskRead>;
  /** Latest read sequence started for each listed task so stale responses never overwrite newer ones. */
  readonly seq: Map<string, number>;
  nextSeq: number;
}

function createTracker(client: HostClient): RosterReadTracker {
  return {
    client,
    settled: new Map(),
    inFlight: new Map(),
    seq: new Map(),
    nextSeq: 0,
  };
}

function disposeTracker(tracker: RosterReadTracker | null): void {
  if (!tracker) return;
  for (const entry of tracker.inFlight.values()) entry.controller.abort();
  tracker.inFlight.clear();
  tracker.settled.clear();
  tracker.seq.clear();
}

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
  const trackerRef = useRef<RosterReadTracker | null>(null);
  const latestRef = useRef(latest);
  latestRef.current = latest;
  const readKey = latest.map((task) => `${task.id}:${taskActivityKey(task) ?? ""}`).join(",");

  // Release every in-flight read and cached task entry when the client changes or the hook unmounts.
  useEffect(() => {
    setRead((previous) => (previous && previous.client !== client ? undefined : previous));
    return () => {
      disposeTracker(trackerRef.current);
      trackerRef.current = null;
    };
  }, [client]);

  useEffect(() => {
    let tracker = trackerRef.current;
    if (!tracker || tracker.client !== client) {
      disposeTracker(tracker);
      tracker = createTracker(client);
      trackerRef.current = tracker;
    }
    const active = new Map<string, string>();
    for (const task of latestRef.current) active.set(task.id, taskActivityKey(task) ?? "");

    // Drop entries and abort in-flight reads for tasks no longer listed.
    let dropped = false;
    for (const [id, entry] of tracker.inFlight) {
      if (!active.has(id)) {
        entry.controller.abort();
        tracker.inFlight.delete(id);
        dropped = true;
      }
    }
    for (const id of tracker.settled.keys()) {
      if (!active.has(id)) {
        tracker.settled.delete(id);
        dropped = true;
      }
    }
    for (const id of tracker.seq.keys()) {
      if (!active.has(id)) tracker.seq.delete(id);
    }
    if (dropped || active.size === 0) {
      setRead((previous) => {
        if (previous?.client !== client) return previous;
        let changed = false;
        const byTask = new Map<string, readonly AgentOperationView[]>();
        for (const [id, operations] of previous.byTask) {
          if (active.has(id)) byTask.set(id, operations);
          else changed = true;
        }
        return changed ? { client, byTask } : previous;
      });
    }

    // Read only tasks whose activity key changed (or that have never been read).
    for (const [id, key] of active) {
      const running = tracker.inFlight.get(id);
      if (tracker.settled.get(id) === key) {
        if (running && running.key !== key) {
          running.controller.abort();
          tracker.inFlight.delete(id);
          tracker.seq.set(id, ++tracker.nextSeq);
        }
        continue;
      }
      if (running) {
        if (running.key === key) continue;
        running.controller.abort();
        tracker.inFlight.delete(id);
      }
      const seq = ++tracker.nextSeq;
      const controller = new AbortController();
      tracker.seq.set(id, seq);
      tracker.inFlight.set(id, { key, seq, controller });
      const activeTracker = tracker;
      void readTaskActivity(client, id, controller.signal).then(
        (operations) => {
          if (
            trackerRef.current !== activeTracker ||
            controller.signal.aborted ||
            activeTracker.seq.get(id) !== seq
          )
            return;
          if (activeTracker.inFlight.get(id)?.seq === seq) activeTracker.inFlight.delete(id);
          activeTracker.settled.set(id, key);
          setRead((previous) => {
            const byTask = new Map(previous?.client === client ? previous.byTask : undefined);
            byTask.set(id, operations);
            return { client, byTask };
          });
        },
        () => {
          if (
            trackerRef.current !== activeTracker ||
            controller.signal.aborted ||
            activeTracker.seq.get(id) !== seq
          )
            return;
          if (activeTracker.inFlight.get(id)?.seq === seq) activeTracker.inFlight.delete(id);
          // A read that failed keeps what was shown: what an agent did never blanks, and
          // unrelated task updates do not re-request this unchanged key.
          activeTracker.settled.set(id, key);
        },
      );
    }
  }, [client, readKey]);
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
