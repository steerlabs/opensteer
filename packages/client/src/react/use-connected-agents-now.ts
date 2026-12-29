import type { AgentLive } from "@opensteer/core";
import { useCallback } from "react";
import { requestAgentId, shownTarget } from "../host/agent-work.js";
import type { HostSnapshot, WaitingRequestView } from "../host/client.js";
import {
  connectedAgentsNow,
  sameConnectedAgentsNow,
  type ConnectedAgentNow,
} from "../host/connected-agents-now.js";
import type { HostSnapshotSource } from "../host/host-snapshot-store.js";
import { useHostSelector } from "./use-host-snapshot.js";

type LiveByAgent = NonNullable<HostSnapshot["agentLive"]>;
const noLive: LiveByAgent = {};

const selectLive = (snapshot: HostSnapshot): LiveByAgent => snapshot.agentLive ?? noLive;

/** The asks of connected agents only: a task's or the Home's ask never moves this. */
const selectAgentAsks = (snapshot: HostSnapshot): readonly WaitingRequestView[] =>
  snapshot.waitingRequests.filter(({ request }) => requestAgentId(request) !== null);

const selectProfileIds = (snapshot: HostSnapshot): readonly string[] | null =>
  snapshot.loadedResources.includes("browser-profile")
    ? snapshot.browserProfiles.map(({ id }) => id)
    : null;

const sameIds = (left: readonly string[] | null, right: readonly string[] | null) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.length === right.length &&
    left.every((id, index) => id === right[index]));

/** A Mac app by its own name, wherever a live record names it. */
function shownLive(live: LiveByAgent): LiveByAgent {
  const shown: Record<string, AgentLive> = {};
  for (const [id, record] of Object.entries(live))
    shown[id] = {
      ...record,
      place:
        record.place?.kind === "computer"
          ? { ...record.place, target: shownTarget(record.place.target) }
          : record.place,
      operations: record.operations.map((operation) => ({
        ...operation,
        target: shownTarget(operation.target),
      })),
      ...(record.lastTarget ? { lastTarget: shownTarget(record.lastTarget) } : {}),
    };
  return shown;
}

/**
 * Every connected agent the Home tells something of now (`connectedAgentsNow`): the one asking
 * first, then those at work, then those whose work is open but quiet. Read from the snapshot
 * alone, with Mac apps by their own names and deleted browser profiles left out. It answers
 * anew only when what it shows moves (`sameConnectedAgentsNow`), not at each step an agent takes.
 */
export function useConnectedAgentsNow(client: HostSnapshotSource): readonly ConnectedAgentNow[] {
  const profileIds = useHostSelector(client, selectProfileIds, sameIds);
  const select = useCallback(
    (snapshot: HostSnapshot) =>
      connectedAgentsNow({
        tabs: snapshot.tabs,
        agentLive: shownLive(selectLive(snapshot)),
        waitingRequests: selectAgentAsks(snapshot),
        profileIds: profileIds ? new Set(profileIds) : undefined,
      }),
    [profileIds],
  );
  return useHostSelector(client, select, sameConnectedAgentsNow);
}
