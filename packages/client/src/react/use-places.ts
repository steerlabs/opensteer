import { workspaceBrowsers } from "../host/browser-controller.js";
import { isListable, namedOnce } from "../composer-shelf/places.js";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { TabId } from "@opensteer/core";
import type { RunPlace } from "../host/run-place.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { placeList, placeByKey, type PlaceItem } from "../host/places.js";
import { actingOccupants, type PlaceActivity } from "../host/place-activity.js";
import {
  actingTabCount,
  placeAgents,
  samePlaceAgents,
  type PlaceAgents,
} from "../host/place-agents.js";
import { runPlaceDestination, runPlaceSessionId } from "../host/run-place.js";
import { hostSnapshotStore } from "../host/host-snapshot-store.js";
import { useConnectedAgents } from "./use-connected-agents.js";
import { useHostSelector, useHostSelectorWhen, useSnapshotSelector } from "./use-host-snapshot.js";

const noPlaces: readonly PlaceItem[] = [];
/** Every listed tab as drawn, in layout order. */
export function usePlaceList(hostClient: HostClient | null, enabled = true) {
  return useHostSelectorWhen(hostClient, enabled, placeList, noPlaces);
}
const selectPagesNamed = (snapshot: HostSnapshot) => snapshot.pageByTabAvailable !== false;
/** Everything a message can take from a list now, each once, in the sidebar's order. */
export function useListedPlaces(hostClient: HostClient | null, enabled = true) {
  const places = usePlaceList(hostClient, enabled);
  const pageByTabAvailable = useHostSelectorWhen(hostClient, enabled, selectPagesNamed, true);
  return useMemo(
    () => namedOnce(places.filter((place) => isListable(place, { pageByTabAvailable }))),
    [pageByTabAvailable, places],
  );
}
const selectAnyListed = (snapshot: HostSnapshot) =>
  placeList(snapshot).some((place) => isListable(place, snapshot));
/** Whether there is anything for a message to take from a list. */
export function useAnyListedPlace(hostClient: HostClient | null): boolean {
  return useHostSelectorWhen(hostClient, true, selectAnyListed, false);
}
function subscribePlace(hostClient: HostClient, key: string | null, listener: () => void) {
  if (key === null) return () => {};
  const row = hostClient.getSnapshot().tabs.subscribeTab(key as TabId, listener);
  const host = hostSnapshotStore(hostClient).subscribe(listener);
  return () => {
    row();
    host();
  };
}
/** A display row shared with the strip. Address-bar changes keep this snapshot stable. */
export function usePlace(hostClient: HostClient, key: string | null) {
  const subscribe = useCallback(
    (listener: () => void) => subscribePlace(hostClient, key, listener),
    [hostClient, key],
  );
  const get = useCallback(
    () => (key === null ? undefined : placeByKey(hostClient.getSnapshot(), key)),
    [hostClient, key],
  );
  return useSyncExternalStore(subscribe, get, get);
}
export function usePlaces(hostClient: HostClient, keys: readonly string[]): readonly PlaceItem[] {
  const held = useRef<readonly PlaceItem[]>(noPlaces);
  const subscribe = useCallback(
    (listener: () => void) => {
      const releases = keys.map((key) => subscribePlace(hostClient, key, listener));
      return () => {
        for (const release of releases) release();
      };
    },
    [hostClient, keys],
  );
  const get = useCallback(() => {
    const source = hostClient.getSnapshot();
    const next = keys.flatMap((key) => placeByKey(source, key) ?? []);
    if (next.length !== held.current.length || next.some((place, i) => place !== held.current[i]))
      held.current = next;
    return held.current;
  }, [hostClient, keys]);
  return useSyncExternalStore(subscribe, get, get);
}
function useActivitySource(hostClient: HostClient, placeKey: string) {
  return useMemo(
    () => ({
      subscribe: (listener: () => void) => hostClient.subscribePlaceActivity(placeKey, listener),
      getSnapshot: () => hostClient.placeActivity(placeKey),
    }),
    [hostClient, placeKey],
  );
}

export function usePlaceActivity(hostClient: HostClient, placeKey: string) {
  const { subscribe, getSnapshot } = useActivitySource(hostClient, placeKey);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** How many tabs an agent works in now, for any control that opens Tabs. */
export function useActingTabCount(hostClient: HostClient): number {
  const subscribe = useCallback(
    (listener: () => void) => {
      const host = hostSnapshotStore(hostClient).subscribe(listener);
      const activity = hostClient.subscribeActivePlaces(listener);
      return () => {
        host();
        activity();
      };
    },
    [hostClient],
  );
  const get = useCallback(() => actingTabCount(hostClient), [hostClient]);
  return useSyncExternalStore(subscribe, get, get);
}

type ActingTask = Pick<PlaceActivity, "threadId">;
const actingTasks = (activity: readonly PlaceActivity[]): readonly ActingTask[] => activity;
function sameActingTasks(a: readonly ActingTask[], b: readonly ActingTask[]): boolean {
  if (a.length !== b.length) return false;
  if (a.length <= 1) return a[0]?.threadId === b[0]?.threadId;
  // The store has one record per task and moves the latest pointer to the end.
  const ids = new Set(a.map((task) => task.threadId));
  return b.every((task) => ids.has(task.threadId));
}

/** Page controls care who is working, independently of cursor motion and frame geometry. */
export function usePlaceActingTasks(hostClient: HostClient, placeKey: string) {
  return useSnapshotSelector(useActivitySource(hostClient, placeKey), actingTasks, sameActingTasks);
}

const nobody: PlaceAgents = { agents: [], unnamedActing: false };
/**
 * The tasks and connected agents using one tab that the reader can open, each working while the
 * Host reports it acting in that very tab, working first. Redraws only when who is there, or who
 * works, changes. A connected agent here is named from the connections list, read only then.
 */
export function usePlaceAgents(hostClient: HostClient, placeKey: string | null): PlaceAgents {
  const place = usePlace(hostClient, placeKey);
  const activity = usePlaceActingTasks(hostClient, placeKey ?? "");
  const hasAgent = place?.occupants.some(({ owner }) => owner.kind === "agent") ?? false;
  const { connections } = useConnectedAgents(hasAgent ? hostClient : null);
  const select = useCallback(
    (snapshot: HostSnapshot) =>
      place
        ? placeAgents(
            {
              destination: place.destination,
              occupants: actingOccupants(place.occupants, activity),
            },
            snapshot,
            connections,
          )
        : nobody,
    [activity, connections, place],
  );
  return useHostSelector(hostClient, select, samePlaceAgents);
}
/** A tab's Watch socket, retained only while visible. */
export function useBrowserWatch(
  hostClient: HostClient,
  sessionId: string,
  surfaceId: string,
  enabled = true,
) {
  const controller = workspaceBrowsers(hostClient).forTab(surfaceId);
  const subscribe = useCallback(
    (listener: () => void) => controller.subscribeBrowserWatch(sessionId, surfaceId, listener),
    [controller, sessionId, surfaceId],
  );
  const get = useCallback(
    () => controller.browserWatchState(sessionId, surfaceId),
    [controller, sessionId, surfaceId],
  );
  const state = useSyncExternalStore(subscribe, get, get);
  useEffect(
    () => (enabled ? controller.retainBrowserWatch(sessionId, surfaceId) : undefined),
    [controller, sessionId, surfaceId, enabled],
  );
  return state;
}

/** The newest place.entered for a nonterminal Run, regardless of loaded history or viewing eligibility.
 * Null clients/Run ids subscribe to nothing. The event carries data.place, title/site, and sequence.
 */
export function useRunPlace(hostClient: HostClient | null, runId: string | null) {
  const subscribe = useCallback(
    (listener: () => void) =>
      hostClient === null || runId === null
        ? () => undefined
        : hostClient.subscribeRunPlace(runId, listener),
    [hostClient, runId],
  );
  const get = useCallback(
    () => (hostClient === null || runId === null ? null : hostClient.runPlace(runId)),
    [hostClient, runId],
  );
  return useSyncExternalStore(subscribe, get, get);
}

const selectSource = (snapshot: HostSnapshot) => snapshot;
/**
 * Catalog changes retarget a picture without subscribing the card to streaming text. A phone place
 * also names the Run's own session at the phone, whose display stream shows its screen.
 */
export function useRunPlaceBinding(hostClient: HostClient, entry: RunPlace | null) {
  const source = useHostSelector(hostClient, selectSource, (a, b) => a.machines === b.machines);
  const tabId = entry?.data.tabId ?? null;
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback(
    (listener: () => void) =>
      tabId === null ? () => {} : tabs.subscribeTab(tabId as TabId, listener),
    [tabs, tabId],
  );
  const read = useCallback(
    () => (tabId === null ? undefined : tabs.get(tabId as TabId)),
    [tabs, tabId],
  );
  const tab = useSyncExternalStore(subscribe, read, read);
  const destination = useMemo(
    () => (entry ? runPlaceDestination(entry, { tabs }) : null),
    // The tab row decides whether the destination is listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entry, tabs, tab],
  );
  const sessionId = useMemo(
    () => (entry ? runPlaceSessionId(entry, source) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [entry, source, tab],
  );
  const key = entry ? `${entry.runId}:${entry.data.tabId}` : null;
  const retained = useRef({ key, destination, sessionId });
  if (retained.current.key !== key) retained.current = { key, destination, sessionId };
  else
    retained.current = {
      key,
      destination: destination ?? retained.current.destination,
      sessionId: sessionId ?? retained.current.sessionId,
    };
  return {
    destination,
    binding: retained.current.destination,
    sessionId: retained.current.sessionId,
  };
}
