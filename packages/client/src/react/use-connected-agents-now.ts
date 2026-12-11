import type { AgentLive, AgentOperationTarget } from "@opensteer/core";
import { useCallback } from "react";
import { agentPlaceKey, requestAgentId } from "../host/agent-work.js";
import { shownTarget, type ApprovedAppNames } from "../host/approved-app-names.js";
import type { HostSnapshot, WaitingRequestView } from "../host/client.js";
import {
  connectedAgentsNow,
  sameConnectedAgentsNow,
  type ConnectedAgentNow,
} from "../host/connected-agents-now.js";
import type { HostSnapshotSource } from "../host/host-snapshot-store.js";
import { useApprovedAppNames, type ApprovedAppNamesHost } from "./use-approved-app-names.js";
import { useHostSelector } from "./use-host-snapshot.js";

type LiveByAgent = NonNullable<HostSnapshot["agentLive"]>;
const noLive: LiveByAgent = {};

const selectLive = (snapshot: HostSnapshot): LiveByAgent => snapshot.agentLive ?? noLive;

/** The asks of connected agents only: a task's or the Home's ask never moves this. */
const selectAgentAsks = (snapshot: HostSnapshot): readonly WaitingRequestView[] =>
  snapshot.waitingRequests.filter(({ request }) => requestAgentId(request) !== null);

/** Every place a live record names, for the approved names of the Mac apps among them. */
const selectTargets = (snapshot: HostSnapshot): readonly AgentOperationTarget[] =>
  Object.values(selectLive(snapshot)).flatMap((record) => [
    ...record.operations.map(({ target }) => target),
    ...(record.lastTarget ? [record.lastTarget] : []),
  ]);

const sameTargets = (
  left: readonly AgentOperationTarget[],
  right: readonly AgentOperationTarget[],
) =>
  left.length === right.length &&
  left.every(
    (target, index) =>
      agentPlaceKey(target) === agentPlaceKey(right[index]!) && target.name === right[index]!.name,
  );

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

/** A Mac app by the name the person approved it under, wherever a live record names it. */
function shownLive(live: LiveByAgent, names: ApprovedAppNames | null): LiveByAgent {
  if (!names?.size) return live;
  const shown: Record<string, AgentLive> = {};
  for (const [id, record] of Object.entries(live))
    shown[id] = {
      ...record,
      operations: record.operations.map((operation) => ({
        ...operation,
        target: shownTarget(operation.target, names),
      })),
      ...(record.lastTarget ? { lastTarget: shownTarget(record.lastTarget, names) } : {}),
    };
  return shown;
}

/**
 * Every connected agent the Home tells something of now (`connectedAgentsNow`): the one asking
 * first, then those at work, then those whose work is open but quiet. Read from the snapshot
 * alone, with Mac apps by their approved names and deleted browser profiles left out. It answers
 * anew only when what it shows moves (`sameConnectedAgentsNow`), not at each step an agent takes.
 */
export function useConnectedAgentsNow(
  client: HostSnapshotSource & ApprovedAppNamesHost,
): readonly ConnectedAgentNow[] {
  const targets = useHostSelector(client, selectTargets, sameTargets);
  const names = useApprovedAppNames(client, targets);
  const profileIds = useHostSelector(client, selectProfileIds, sameIds);
  const select = useCallback(
    (snapshot: HostSnapshot) =>
      connectedAgentsNow({
        agentLive: shownLive(selectLive(snapshot), names),
        waitingRequests: selectAgentAsks(snapshot),
        profileIds: profileIds ? new Set(profileIds) : undefined,
      }),
    [names, profileIds],
  );
  return useHostSelector(client, select, sameConnectedAgentsNow);
}
