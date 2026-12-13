import {
  placeAgents,
  requestAgentId,
  requestsWaitingOn,
  samePlaceAgents,
  type HostClient,
  type HostSnapshot,
  type PlaceAgent,
  type PlaceAgents,
} from "@opensteer/client/host";
import {
  useConnectedAgents,
  useHostSelector,
  usePlace,
  usePlaceAgents,
} from "@opensteer/client/react";
import { useCallback, useMemo } from "react";

/** What one agent is doing in a tab: waiting on the person, acting in it, or only holding it. */
export type PlaceStanding = "needs-you" | "acting" | "holding";

/** One task or connected agent in a tab, with what it is doing there. */
export type StandingAgent = PlaceAgent & { readonly standing: PlaceStanding };

/**
 * Who is in a tab, in the order the viewer speaks for them: whoever waits on the person first,
 * then whoever acts in the tab, then the most recent. The first is the tab's lead, whatever
 * screen the tab was opened from. `unnamedActing` is the place's own evidence of an agent acting
 * whom none of them names.
 */
export interface RankedPlaceAgents {
  readonly agents: readonly StandingAgent[];
  readonly unnamedActing: boolean;
}

/** The place's own order (acting, then most recent), with anyone waiting on the person first. */
export function rankPlaceAgents(
  place: PlaceAgents,
  waiting: ReadonlySet<string>,
): RankedPlaceAgents {
  const agents = place.agents.map((agent): StandingAgent => ({
    ...agent,
    standing: waiting.has(agent.key) ? "needs-you" : agent.acting ? "acting" : "holding",
  }));
  return {
    agents: [
      ...agents.filter(({ standing }) => standing === "needs-you"),
      ...agents.filter(({ standing }) => standing !== "needs-you"),
    ],
    unnamedActing: place.unnamedActing,
  };
}

/** An agent's standing in words, as a row in the tab's sheet says it. */
export function standingWords(standing: PlaceStanding): string {
  return standing === "needs-you"
    ? "Asking"
    : standing === "acting"
      ? "Working here"
      : "Holds this tab";
}

/** What the capsule says once when an agent comes to lead a tab; nothing for one only holding it. */
export function standingSentence(agent: StandingAgent): string | null {
  return agent.standing === "needs-you"
    ? `${agent.title} is asking`
    : agent.standing === "acting"
      ? `${agent.title} is working here`
      : null;
}

/** Whether a question of this task's work, or of this connected agent, waits on the person. */
export function placeAgentWaits(
  snapshot: Pick<HostSnapshot, "waitingRequests">,
  agent: PlaceAgent,
): boolean {
  switch (agent.kind) {
    case "task":
      return requestsWaitingOn(snapshot.waitingRequests, agent.owner.threadId).length > 0;
    case "agent":
      return snapshot.waitingRequests.some(
        ({ request }) => requestAgentId(request) === agent.owner.connectionId,
      );
  }
}

/** Who a question waits on among `agents`, as one string so an unchanged answer redraws nothing. */
function waitingAmong(snapshot: HostSnapshot, agents: readonly PlaceAgent[]): string {
  return agents
    .filter((agent) => placeAgentWaits(snapshot, agent))
    .map(({ key }) => key)
    .join("\n");
}

/**
 * The agents in one tab, ranked as the viewer speaks for them. Redraws only when who is there,
 * who acts, or who waits on the person changes.
 */
export function useRankedPlaceAgents(
  hostClient: HostClient,
  tabId: string | null,
): RankedPlaceAgents {
  const place = usePlaceAgents(hostClient, tabId);
  const select = useCallback(
    (snapshot: HostSnapshot) => waitingAmong(snapshot, place.agents),
    [place],
  );
  const waiting = useHostSelector(hostClient, select);
  return useMemo(
    () => rankPlaceAgents(place, new Set(waiting === "" ? [] : waiting.split("\n"))),
    [place, waiting],
  );
}

/**
 * The lead standing color for compact chrome (such as the collapsed mini pill):
 * `"needs-you"` if any agent waits on the person, `"acting"` if any named or
 * unnamed agent is working here, or `null` when only holding or idle.
 */
export function leadPlaceStanding(ranked: RankedPlaceAgents): "acting" | "needs-you" | null {
  const lead = ranked.agents[0];
  if (lead?.standing === "needs-you") return "needs-you";
  if (lead?.standing === "acting" || ranked.unnamedActing) return "acting";
  return null;
}

/** Compact standing for a tab, sharing the same ranking as `PlaceAgentPill`. */
export function usePlaceStanding(
  hostClient: HostClient,
  tabId: string | null,
): "acting" | "needs-you" | null {
  return leadPlaceStanding(useRankedPlaceAgents(hostClient, tabId));
}

/**
 * The first agent in a tab that waits on the person, or null. It reads no activity, so an agent
 * starting or stopping in the tab never redraws what holds it: only a question does.
 */
export function useNeedsYouAgent(hostClient: HostClient, tabId: string | null): PlaceAgent | null {
  const place = usePlace(hostClient, tabId);
  // A connected agent is named from the connections list, read only when one is here.
  const hasAgent = place?.occupants.some(({ owner }) => owner.kind === "agent") ?? false;
  const { connections } = useConnectedAgents(hasAgent ? hostClient : null);
  const select = useCallback(
    (snapshot: HostSnapshot): PlaceAgent | null =>
      place === undefined
        ? null
        : (placeAgents(place, snapshot, connections).agents.find((agent) =>
            placeAgentWaits(snapshot, agent),
          ) ?? null),
    [connections, place],
  );
  return useHostSelector(hostClient, select, samePlaceAgent);
}

function samePlaceAgent(left: PlaceAgent | null, right: PlaceAgent | null): boolean {
  return samePlaceAgents(
    { agents: left === null ? [] : [left], unnamedActing: false },
    { agents: right === null ? [] : [right], unnamedActing: false },
  );
}
