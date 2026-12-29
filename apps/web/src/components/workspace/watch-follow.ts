import {
  agentActing,
  agentLiveOf,
  agentWatchPlace,
  agentWatchTab,
  type HostClient,
} from "@opensteer/client/host";
import type { AgentConnectionId } from "@opensteer/core";
import { useSyncExternalStore } from "react";
import type { WorkspaceNavigation } from "./navigation.js";
import { taskAppWatch } from "./task-app-watch.js";

let following: (() => void) | null = null;
let placeWait: {
  readonly client: HostClient;
  readonly connectionId: string;
  readonly standing: () => boolean;
  readonly state: "waiting" | "ended";
} | null = null;
const listeners = new Set<() => void>();
function setPlaceWait(next: typeof placeWait) {
  placeWait = next;
  for (const listener of listeners) listener();
}

function subscribeWaiting(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether Watch on this connected agent is still waiting for its place, or ended before one. */
export function useWatchPlaceWait(client: HostClient, connectionId: string | null) {
  return useSyncExternalStore(subscribeWaiting, () =>
    placeWait?.client === client && placeWait.connectionId === connectionId && placeWait.standing()
      ? placeWait.state
      : null,
  );
}

/**
 * The person's Watch on a connected agent: the click is an intent that lasts. Before landing it
 * waits for the agent's live record to name a place. Landed, it moves to the place the Home says
 * the agent works in next (`agentLiveOf(...).place`), only while the person has chosen no other
 * place and the agent's view is still the one open; any choice of theirs ends it. An agent that
 * stops working before it reaches a place ends the wait.
 * Nothing moves a place the person did not ask to watch.
 */
export function followWatch(input: {
  readonly client: HostClient;
  readonly nav: Pick<WorkspaceNavigation, "beginPlaceOperation">;
  readonly connectionId: AgentConnectionId;
  /** The page Watch landed on at the click, if any. */
  readonly shown: string | null;
  readonly computerId?: string | null;
}): () => void {
  following?.();
  setPlaceWait(null);
  let shown = input.shown;
  let device = input.shown ? null : (input.computerId ?? null);
  let guard = input.nav.beginPlaceOperation({ replace: true });
  const requested = {
    client: input.client,
    connectionId: input.connectionId,
    standing: () => guard.standing(),
  };
  let pending = shown === null;
  let unsubscribe: () => void = () => {};
  const stop = (ended = false) => {
    unsubscribe();
    if (placeWait?.standing === requested.standing)
      setPlaceWait(ended && pending ? { ...requested, state: "ended" } : null);
    if (following === stop) following = null;
  };
  const check = () => {
    if (!guard.standing()) return stop();
    const snapshot = input.client.getSnapshot();
    const live = agentLiveOf(snapshot, input.connectionId);
    const place = agentWatchPlace(live);
    const page = agentWatchTab(snapshot, input.connectionId, place);
    const computer = place?.kind === "computer" ? place.computerId : null;
    if (page && page.tabId !== shown) {
      guard({ kind: "tab", tabId: page.tabId });
      shown = page.tabId;
      device = null;
      pending = false;
      setPlaceWait(null);
      guard = input.nav.beginPlaceOperation({ replace: true });
    } else if (!page && computer && device !== computer) {
      guard.watch();
      device = computer;
      shown = null;
      guard = input.nav.beginPlaceOperation({ replace: true });
      pending = true;
      setPlaceWait({ ...requested, state: "waiting" });
    }
    if (
      pending &&
      device &&
      taskAppWatch({
        hostConnected: snapshot.connection === "connected",
        machines: snapshot.machines,
        owner: { kind: "agent", connectionId: input.connectionId },
        computerId: device,
      })
    ) {
      pending = false;
      setPlaceWait(null);
    }
    // Still waiting, and the agent no longer works: there is nothing to land on.
    if (pending && !agentActing(live)) stop(true);
  };
  unsubscribe = input.client.subscribe(check);
  following = stop;
  if (pending) setPlaceWait({ ...requested, state: "waiting" });
  check();
  return stop;
}
