import type { AgentLive, AgentLiveOperation, AgentOperationTarget } from "@opensteer/core";
import { agentActing, liveTargets } from "./agent-live.js";
import { agentPlaceKey, agentRequestQuestion, requestAgentId } from "./agent-work.js";
import { workSentence } from "./agent-work-copy.js";
import type { HostSnapshot, WaitingRequestView } from "./client.js";
import { named, plainSentence, type SentencePart } from "./sentence-parts.js";

/**
 * Where a connected agent stands now, as far as the Home can prove it: `needs-you` while an ask
 * of its waits on the person, `working` while the Home says it acts, `quiet` while its work is
 * open but nothing of it runs. Its own thinking between calls is never seen, so quiet is never
 * called working.
 */
export type ConnectedAgentNowState = "working" | "needs-you" | "quiet";

export interface ConnectedAgentNow {
  readonly connectionId: string;
  readonly state: ConnectedAgentNowState;
  /** Where it works now, or what it asks about; quiet, where it last worked. */
  readonly places: readonly AgentOperationTarget[];
  /** What it is doing now, or the question it asks; null when neither is known. */
  readonly action: string | null;
  readonly actionParts: readonly SentencePart[];
  /** It works somewhere this app no longer has (a deleted browser profile): nothing to watch. */
  readonly watchUnavailable?: boolean;
  /** Its oldest pending ask. */
  readonly waiting: WaitingRequestView | null;
  /** When the Home last saw it work; null when this Home has not seen it work since it started. */
  readonly lastActivityAt: string | null;
}

/**
 * Every agent the Home tells something of now: each with a live record (open work) or a pending
 * ask, the one asking first, then those at work, then the quiet ones. Read from the snapshot
 * alone (`agentLive`, `waitingRequests`); no read of its own.
 */
export function connectedAgentsNow(input: {
  readonly agentLive: HostSnapshot["agentLive"];
  readonly waitingRequests: readonly WaitingRequestView[];
  /** Once read, the profile inventory is authority on which browser targets still exist. */
  readonly profileIds?: ReadonlySet<string> | undefined;
}): readonly ConnectedAgentNow[] {
  const asks = new Map<string, WaitingRequestView>();
  for (const waiting of input.waitingRequests) {
    const connectionId = requestAgentId(waiting.request);
    if (connectionId === null) continue;
    const held = asks.get(connectionId);
    if (!held || waiting.request.createdAt < held.request.createdAt)
      asks.set(connectionId, waiting);
  }
  const ids = new Set([...Object.keys(input.agentLive ?? {}), ...asks.keys()]);
  const exists = (target: AgentOperationTarget) =>
    target.grant.kind !== "browser-profile" ||
    !input.profileIds ||
    input.profileIds.has(target.grant.profileId);
  const needsYou: ConnectedAgentNow[] = [];
  const working: ConnectedAgentNow[] = [];
  const quiet: ConnectedAgentNow[] = [];
  for (const connectionId of [...ids].sort()) {
    const live: AgentLive | null = input.agentLive?.[connectionId] ?? null;
    const waiting = asks.get(connectionId) ?? null;
    const state: ConnectedAgentNowState = waiting
      ? "needs-you"
      : agentActing(live)
        ? "working"
        : "quiet";
    const asked = waiting?.request.agentOperation?.target;
    const wanted: readonly AgentOperationTarget[] =
      state === "needs-you" ? (asked ? [asked] : []) : liveTargets(live);
    const places = distinctAgentPlaces(wanted.filter(exists));
    const watchUnavailable = state === "working" && wanted.length > 0 && places.length === 0;
    // Running work includes each raw browser connection held open, by the target it controls.
    const newest = live?.operations.at(-1);
    const actionParts: readonly SentencePart[] = waiting
      ? [agentRequestQuestion(waiting.request)]
      : state === "working" && !watchUnavailable && newest && exists(newest.target)
        ? liveActionParts(newest)
        : [];
    const entry: ConnectedAgentNow = {
      connectionId,
      state,
      places,
      action: actionParts.length ? plainSentence(actionParts, { quoteNames: false }) : null,
      actionParts,
      waiting,
      lastActivityAt: live?.lastActivityAt ?? null,
      ...(watchUnavailable ? { watchUnavailable } : {}),
    };
    (state === "needs-you" ? needsYou : state === "working" ? working : quiet).push(entry);
  }
  return [...needsYou, ...working, ...quiet];
}

/** Whether two answers say the same thing, so a surface redraws only when an agent's state moves. */
export function sameConnectedAgentsNow(
  left: readonly ConnectedAgentNow[],
  right: readonly ConnectedAgentNow[],
): boolean {
  return (
    left.length === right.length &&
    left.every((entry, index) => {
      const other = right[index]!;
      return (
        entry.connectionId === other.connectionId &&
        entry.state === other.state &&
        entry.action === other.action &&
        entry.waiting === other.waiting &&
        entry.lastActivityAt === other.lastActivityAt &&
        entry.watchUnavailable === other.watchUnavailable &&
        entry.places.length === other.places.length &&
        entry.places.every(
          (place, at) =>
            agentPlaceKey(place) === agentPlaceKey(other.places[at]!) &&
            place.name === other.places[at]!.name,
        )
      );
    })
  );
}

const nowTools = new Set([
  "tab_list",
  "tab_open",
  "tab_close",
  "browser_use",
  "browser_connect",
  "computer_use",
  "plugin_call",
]);

/**
 * What it is doing now: its newest running work, a held raw connection included ("Controlling
 * …", by the target that connection controls).
 */
export function liveActionParts(
  operation: Pick<AgentLiveOperation, "tool" | "target">,
): readonly SentencePart[] {
  const tool = nowTools.has(operation.tool) ? operation.tool : "other";
  return workSentence(`op.now.${tool}` as "op.now.other", {
    target: named(operation.target.name),
  });
}

export function distinctAgentPlaces(
  targets: readonly AgentOperationTarget[],
): AgentOperationTarget[] {
  return [...new Map(targets.map((target) => [agentPlaceKey(target), target])).values()];
}
