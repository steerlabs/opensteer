import type {
  AgentConnectionId,
  AgentLive,
  AgentLivePlace,
  AgentOperationId,
  UserId,
} from "@opensteer/core";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { AgentWorkService } from "./agent-work-service.js";
import type { AgentLiveWork, AgentWorkGeneration } from "./agent-live-work.js";
import type { StandardCdpLiveWork } from "../browser/standard-cdp-route.js";

/** Where an agent's work is, as Watch follows it. */
export interface AgentPlaceChange {
  readonly connectionId: AgentConnectionId;
  readonly place: AgentLivePlace | null;
}

/**
 * The place a live notice carries, as Watch follows it: one entry each time an agent's place
 * changes (a tab, a device, or none). What an agent is doing (`acting`, its operations, its
 * activity) changes nothing here.
 */
export function placeChanges(
  tell: (ownerUserId: UserId, change: AgentPlaceChange) => void,
): (ownerUserId: UserId, notice: AgentLive) => void {
  const last = new Map<AgentConnectionId, AgentLivePlace | null>();
  return (ownerUserId, notice) => {
    const before = last.get(notice.connectionId);
    last.set(notice.connectionId, notice.place);
    if (
      before === undefined
        ? notice.place === null
        : canonicalJson(before) === canonicalJson(notice.place)
    )
      return;
    tell(ownerUserId, { connectionId: notice.connectionId, place: notice.place });
  };
}

/** Open work that has run once, as `AgentWorkService` makes it known: one operation run. */
export function knowWork(
  live: AgentLiveWork,
  work: AgentWorkGeneration,
  ownerUserId: UserId,
): void {
  const id =
    `aop_${work.connectionId.slice(work.connectionId.indexOf("_") + 1)}` as AgentOperationId;
  live.operationStarted(work, ownerUserId, {
    id,
    tool: "browser_use",
    target: { grant: { kind: "device" }, name: "this resource", device: null },
  });
  live.operationEnded(work.connectionId, id);
}

/** What the standard CDP route is given in production: the service's own record of each connection. */
export function cdpLiveWorkOf(work: AgentWorkService): StandardCdpLiveWork {
  return {
    note: (bindingId, tabId) => work.liveWork.note(bindingId, tabId),
    connectionOpened: (bindingId, browser) => work.connectionOpened(bindingId, browser),
  };
}
