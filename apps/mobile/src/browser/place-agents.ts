import type { HostClient, PlaceAgent, PlaceAgents } from "@opensteer/client/host";
import { usePlaceAgents } from "@opensteer/client/react";
import { useMemo } from "react";

/** What one agent is doing in a tab: acting in it, or only holding it. */
export type PlaceStanding = "acting" | "holding";

/** One task or connected agent in a tab, with what it is doing there. */
export type StandingAgent = PlaceAgent & { readonly standing: PlaceStanding };

/**
 * Who is in a tab, in the order the viewer speaks for them: whoever acts in the tab, then the
 * most recent. The first is the tab's lead, whatever
 * screen the tab was opened from. `unnamedActing` is the place's own evidence of an agent acting
 * whom none of them names.
 */
export interface RankedPlaceAgents {
  readonly agents: readonly StandingAgent[];
  readonly unnamedActing: boolean;
}

/** The place's own order: acting, then most recent. */
export function rankPlaceAgents(place: PlaceAgents): RankedPlaceAgents {
  return {
    agents: place.agents.map((agent) => ({
      ...agent,
      standing: agent.acting ? "acting" : "holding",
    })),
    unnamedActing: place.unnamedActing,
  };
}

/** An agent's standing in words, as a row in the tab's sheet says it. */
export function standingWords(standing: PlaceStanding): string {
  return standing === "acting" ? "Working here" : "Holds this tab";
}

/** What the capsule says once when an agent comes to lead a tab; nothing for one only holding it. */
export function standingSentence(agent: StandingAgent): string | null {
  return agent.standing === "acting" ? `${agent.title} is working here` : null;
}

/** The agents in one tab, redrawn only when who is there, or who acts, changes. */
export function useRankedPlaceAgents(
  hostClient: HostClient,
  tabId: string | null,
): RankedPlaceAgents {
  const place = usePlaceAgents(hostClient, tabId);
  return useMemo(() => rankPlaceAgents(place), [place]);
}

/**
 * The lead standing for compact chrome (such as the collapsed mini pill): `"acting"` if any named
 * or unnamed agent is working here, or `null` when only holding or idle. A task that waits for the
 * person says so on its own row.
 */
export function leadPlaceStanding(ranked: RankedPlaceAgents): "acting" | null {
  return ranked.agents[0]?.standing === "acting" || ranked.unnamedActing ? "acting" : null;
}

/** Compact standing for a tab, sharing the same ranking as `PlaceAgentPill`. */
export function usePlaceStanding(hostClient: HostClient, tabId: string | null): "acting" | null {
  return leadPlaceStanding(useRankedPlaceAgents(hostClient, tabId));
}
