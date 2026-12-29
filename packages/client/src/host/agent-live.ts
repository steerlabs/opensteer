import type { AgentLive, AgentLivePlace } from "@opensteer/core";
import type { HostSnapshot } from "./client.js";

/**
 * What the Home said on this socket a connected agent is doing now, or null when it has said
 * nothing: an agent with no open work, a socket not yet attached, or one that just attached
 * (the Home tells each agent with open work again as a socket attaches).
 */
export function agentLiveOf(
  snapshot: Pick<HostSnapshot, "agentLive">,
  connectionId: string,
): AgentLive | null {
  return snapshot.agentLive?.[connectionId] ?? null;
}

/**
 * The one rule every surface uses to say whether a connected agent works now: the Home's live
 * record decides it; nothing else may. Without one it is not shown at work.
 */
export function agentActing(live: AgentLive | null): boolean {
  return live?.acting === true;
}

/** Whether the agent works now in one of these tabs: acting, with one of them as its place. */
export function agentActsIn(live: AgentLive | null, tabIds: readonly string[]): boolean {
  return agentActing(live) && live?.place?.kind === "tab" && tabIds.includes(live.place.tabId);
}

/** A running app call can precede the first command that moves Watch off the last tab. */
export function agentWatchPlace(live: AgentLive | null): AgentLivePlace | null {
  const operation = live?.operations.at(-1);
  return operation?.tool === "computer_use" && operation.target.grant.kind === "device-thing"
    ? { kind: "computer", computerId: operation.target.grant.deviceId, target: operation.target }
    : (live?.place ?? null);
}

/** Running work, newest last. Between calls prefer the computer Watch is following. */
export function liveTargets(live: AgentLive | null) {
  if (!live) return [];
  if (live.operations.length) return live.operations.map(({ target }) => target);
  if (live.place?.kind === "computer") return [live.place.target];
  return live.lastTarget ? [live.lastTarget] : [];
}

/**
 * When the agent's history or asks may have changed, as one key: a reader rereads
 * `connections.activity` when it moves. Null while the Home has said nothing of the agent.
 */
export function agentActivityRevision(live: AgentLive | null): string | null {
  return live ? `${live.epoch}:${live.activity}` : null;
}
