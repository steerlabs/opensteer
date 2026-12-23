import {
  workOwnerKey,
  type AgentConnectionId,
  type ThreadId,
  type WorkOwnerKey,
} from "@opensteer/core";
import { agentActing, agentActsIn } from "./agent-live.js";
import { namedAgent, type NamedAgent, type NamedConnection } from "./agent-work.js";
import type { HostClient, HostSnapshot } from "./client.js";
import { threadInDirectory } from "./host-snapshot-selectors.js";
import { actingOccupants } from "./place-activity.js";
import { placeByKey, type PlaceItem } from "./places.js";
import { taskMark, type TaskMark } from "./task-marks.js";

interface PlaceAgentBase {
  /** One string per task or agent (`workOwnerKey`). */
  readonly key: WorkOwnerKey;
  readonly acting: boolean;
  /** A task's title, or a connected agent's name. */
  readonly title: string;
  readonly lastActiveAt: string;
}

/**
 * One task or connected agent in a tab, app or phone that the reader can open: a task opens its
 * conversation, a connected agent its own view.
 */
export type PlaceAgent =
  | (PlaceAgentBase & {
      readonly kind: "task";
      readonly owner: { readonly kind: "task"; readonly threadId: ThreadId };
      readonly mark: TaskMark | null;
    })
  | (PlaceAgentBase & {
      readonly kind: "agent";
      readonly owner: { readonly kind: "agent"; readonly connectionId: AgentConnectionId };
      readonly agent: NamedAgent;
    });

/**
 * Who is in a place, as its bar and the Tabs list say it.
 *
 * `agents` are the occupants the reader can open, acting first and then most
 * recently active. `unnamedActing` says a task acts here that this reader's directory does not
 * hold. It is evidence, never an identity, so it can be said ("Agent working") but not opened.
 */
export interface PlaceAgents {
  readonly agents: readonly PlaceAgent[];
  readonly unnamedActing: boolean;
}

export type PlaceAgentSource = Pick<
  HostSnapshot,
  "activeTasks" | "tasks" | "threads" | "agentLive"
>;

/**
 * The agents in a place, from its `occupants` and nothing else: never the
 * route it was opened from, and never a Thread picked for being nearby. A connected agent is
 * named from the connections list (`connections`); before that is read it is "An external agent".
 * It acts here while its live record says it acts with this tab as its place.
 */
export function placeAgents(
  place: Pick<PlaceItem, "destination" | "occupants">,
  snapshot: PlaceAgentSource,
  connections: readonly NamedConnection[] | null = null,
): PlaceAgents {
  const agents: PlaceAgent[] = [];
  let unnamedActing = false;
  const tabId = place.destination.kind === "tab" ? place.destination.tabId : null;
  for (const occupant of place.occupants) {
    const { owner } = occupant;
    const key = workOwnerKey(owner);
    switch (owner.kind) {
      case "task": {
        const thread = threadInDirectory(owner.threadId, snapshot);
        if (thread === null) {
          unnamedActing ||= occupant.acting;
          continue;
        }
        agents.push({
          kind: "task",
          key,
          owner,
          acting: occupant.acting,
          lastActiveAt: occupant.lastActiveAt,
          mark: taskMark(thread),
          title: thread.title.trim() || "Task",
        });
        break;
      }
      case "agent": {
        const live = snapshot.agentLive?.[owner.connectionId] ?? null;
        const connection = connections?.find(({ id }) => id === owner.connectionId);
        const agent = namedAgent(connection ?? null);
        agents.push({
          kind: "agent",
          key,
          owner,
          acting: occupant.acting || agentActsIn(live, tabId === null ? [] : [tabId]),
          lastActiveAt: occupant.lastActiveAt,
          agent,
          title: agent.name,
        });
        break;
      }
    }
  }
  agents.sort(
    (a, b) =>
      Number(b.acting) - Number(a.acting) ||
      b.lastActiveAt.localeCompare(a.lastActiveAt) ||
      a.key.localeCompare(b.key),
  );
  return { agents, unnamedActing };
}

/**
 * How many tabs an agent works in now, each as its own card says so (`placeAgents`). It starts from
 * the few agents at work, never from the tabs: a person can have a thousand open.
 */
export function actingTabCount(
  client: Pick<HostClient, "activePlaces" | "getSnapshot" | "placeActivity">,
): number {
  // One read of each field: a snapshot counts every read as interest in it.
  const { agentLive, browserProfiles, tabs } = client.getSnapshot();
  // A tab still on its way into the list is not one of the open tabs yet.
  const occupants = (tabId: string) =>
    (tabs.strip.ordered as readonly string[]).includes(tabId)
      ? (placeByKey({ browserProfiles, tabs }, tabId)?.occupants ?? [])
      : [];
  const acting = new Set<string>();
  for (const key of client.activePlaces())
    if (actingOccupants(occupants(key), client.placeActivity(key)).some((each) => each.acting))
      acting.add(key);
  for (const [connectionId, live] of Object.entries(agentLive ?? {})) {
    if (!agentActing(live) || live.place?.kind !== "tab") continue;
    const { tabId } = live.place;
    if (
      occupants(tabId).some(
        ({ owner }) => owner.kind === "agent" && owner.connectionId === connectionId,
      )
    )
      acting.add(tabId);
  }
  return acting.size;
}

/** Whether two answers say the same thing, so a bar redraws only when who is here changes. */
export function samePlaceAgents(left: PlaceAgents, right: PlaceAgents): boolean {
  return (
    left.unnamedActing === right.unnamedActing &&
    left.agents.length === right.agents.length &&
    left.agents.every((agent, index) => {
      const other = right.agents[index]!;
      if (
        agent.key !== other.key ||
        agent.acting !== other.acting ||
        agent.title !== other.title ||
        agent.lastActiveAt !== other.lastActiveAt
      )
        return false;
      switch (agent.kind) {
        case "task":
          return (
            other.kind === "task" &&
            agent.mark?.icon === other.mark?.icon &&
            agent.mark?.color === other.mark?.color
          );
        case "agent":
          return (
            other.kind === "agent" &&
            agent.agent.providerId === other.agent.providerId &&
            agent.agent.who?.verified === other.agent.who?.verified
          );
      }
    })
  );
}

/**
 * What a place's agent pill says: who and whether working, in two short lines,
 * and as one sentence for a screen reader. Null when no agent is here.
 */
export function placeAgentsWords(
  value: PlaceAgents,
): { readonly title: string; readonly detail: string | null; readonly label: string } | null {
  const { agents } = value;
  if (agents.length === 0)
    return value.unnamedActing
      ? { detail: null, label: "Agent working", title: "Agent working" }
      : null;
  if (agents.length === 1) {
    const agent = agents[0]!;
    const detail = !agent.acting && value.unnamedActing ? "Agent working" : placeAgentState(agent);
    return { detail, label: `${agent.title}, ${detail.toLowerCase()}`, title: agent.title };
  }
  const working = agents.filter(({ acting }) => acting).length;
  const title = `${agents.length} agents`;
  const detail =
    working === 0 ? (value.unnamedActing ? "Agent working" : "Idle") : `${working} working`;
  return { detail, label: `${title}, ${detail.toLowerCase()}`, title };
}

/** One agent's state in its place, as a menu row or the pill says it. */
export function placeAgentState(agent: Pick<PlaceAgent, "acting">): string {
  return agent.acting ? "Working here" : "Idle";
}
