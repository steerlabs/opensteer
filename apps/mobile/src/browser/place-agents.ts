import {
  placeAgents,
  requestsWaitingOn,
  samePlaceAgents,
  type HostClient,
  type HostSnapshot,
  type PlaceAgent,
  type PlaceAgents,
} from "@opensteer/client/host";
import { useHostSelector, usePlace, usePlaceAgents } from "@opensteer/client/react";
import { useCallback, useMemo } from "react";

/** What one agent is doing in a tab: waiting on the person, acting in it, or only holding it. */
export type PlaceStanding = "needs-you" | "acting" | "holding";

/** One agent in a tab, with what it is doing there. */
export interface StandingAgent extends PlaceAgent {
  readonly standing: PlaceStanding;
}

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
    standing: waiting.has(agent.threadId) ? "needs-you" : agent.acting ? "acting" : "holding",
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
    ? "Needs you"
    : standing === "acting"
      ? "Working here"
      : "Holds this tab";
}

/** What the capsule says once when an agent comes to lead a tab; nothing for one only holding it. */
export function standingSentence(agent: StandingAgent): string | null {
  return agent.standing === "needs-you"
    ? `${agent.title} needs you`
    : agent.standing === "acting"
      ? `${agent.title} is working here`
      : null;
}

/** The tasks a question waits on among `agents`, as one string so an unchanged answer redraws nothing. */
function waitingAmong(snapshot: HostSnapshot, agents: readonly PlaceAgent[]): string {
  return agents
    .filter(({ threadId }) => requestsWaitingOn(snapshot.waitingRequests, threadId).length > 0)
    .map(({ threadId }) => threadId)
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
 * The first agent in a tab that waits on the person, or null. It reads no activity, so an agent
 * starting or stopping in the tab never redraws what holds it: only a question does.
 */
export function useNeedsYouAgent(hostClient: HostClient, tabId: string | null): PlaceAgent | null {
  const place = usePlace(hostClient, tabId);
  const select = useCallback(
    (snapshot: HostSnapshot): PlaceAgent | null =>
      place === undefined
        ? null
        : (placeAgents(place, snapshot).agents.find(
            ({ threadId }) => requestsWaitingOn(snapshot.waitingRequests, threadId).length > 0,
          ) ?? null),
    [place],
  );
  return useHostSelector(hostClient, select, samePlaceAgent);
}

function samePlaceAgent(left: PlaceAgent | null, right: PlaceAgent | null): boolean {
  return samePlaceAgents(
    { agents: left === null ? [] : [left], unnamedActing: false },
    { agents: right === null ? [] : [right], unnamedActing: false },
  );
}
