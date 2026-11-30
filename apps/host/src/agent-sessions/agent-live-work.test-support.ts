import type {
  AgentLiveWork as AgentLiveWorkNotice,
  AgentOperationId,
  AgentSessionId,
  ThreadId,
  UserId,
} from "@opensteer/core";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import type { AgentSessionService } from "./agent-session-service.js";
import type { AgentLiveWork, AgentPlace } from "./agent-live-work.js";
import type { StandardCdpLiveWork } from "../browser/standard-cdp-route.js";

/**
 * The place a live-work notice carries, as Watch follows it: one entry each time a session's place
 * changes (a tab, a device, or none), and one with no place at the end of a session that had one.
 * What a session is doing (`acting`, its operations) changes nothing here.
 */
export function placeChanges(
  tell: (ownerUserId: UserId, place: AgentPlace) => void,
): (ownerUserId: UserId, notice: AgentLiveWorkNotice) => void {
  const last = new Map<string, AgentPlace>();
  return (ownerUserId, notice) => {
    const { threadId, sessionId } = notice;
    const before = last.get(sessionId);
    const placed = (place: AgentPlace | undefined) =>
      place !== undefined && (place.tabId !== null || place.computerId !== undefined);
    if (notice.ended) {
      last.delete(sessionId);
      if (placed(before)) tell(ownerUserId, { threadId, sessionId, tabId: null });
      return;
    }
    const place: AgentPlace = {
      threadId,
      sessionId,
      tabId: notice.tabId,
      ...(notice.computerId ? { computerId: notice.computerId } : {}),
      ...(notice.computerId && notice.target ? { target: notice.target } : {}),
    };
    last.set(sessionId, place);
    if (before === undefined ? !placed(place) : canonicalJson(before) === canonicalJson(place))
      return;
    tell(ownerUserId, place);
  };
}

/** A session that has worked once, as `AgentSessionService` makes it known: one operation run. */
export function knowSession(
  live: AgentLiveWork,
  sessionId: AgentSessionId,
  taskId: ThreadId,
  ownerUserId: UserId,
): void {
  const id = `aop_${sessionId.slice(sessionId.indexOf("_") + 1)}` as AgentOperationId;
  live.operationStarted(sessionId, taskId, ownerUserId, {
    id,
    tool: "browser_use",
    target: { grant: { kind: "device" }, name: "this resource", device: null },
  });
  live.operationEnded(sessionId, id);
}

/** What the standard CDP route is given in production: the service's own record of each connection. */
export function cdpLiveWorkOf(sessions: AgentSessionService): StandardCdpLiveWork {
  return {
    note: (bindingId, tabId) => sessions.liveWork.note(bindingId, tabId),
    connectionOpened: (bindingId, browser) => sessions.connectionOpened(bindingId, browser),
  };
}
