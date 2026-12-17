import type { PluginsInstalledFilter, PluginSummaryView } from "@opensteer/protocol";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { canPin, chosenStartPagePlace, type StartPagePlace } from "../host/start-page-library.js";
import { viewerScopeOf } from "../host/viewer-scope.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { usePluginsList } from "./use-tabs.js";

const noPlugins: readonly PluginSummaryView[] = [];

/**
 * The person's own Opensteer apps for New tab: cached results stay visible right away so the page
 * never opens empty-handed, while `fresh` is true only once a full-list read has completed during
 * this opening for the current person and Opensteer.
 */
export function useStartPagePlugins(
  hostClient: HostClient,
  filter: PluginsInstalledFilter,
  scope: {
    readonly connected: boolean;
    readonly deploymentId: string | null;
    readonly userId: string | null;
  },
): {
  readonly plugins: readonly PluginSummaryView[];
  readonly fresh: boolean;
} {
  const scopeKey =
    scope.deploymentId && scope.userId ? JSON.stringify([scope.deploymentId, scope.userId]) : null;
  const active = scope.connected && scopeKey !== null;
  const { list, state } = usePluginsList(hostClient, { ...filter, enabled: active });
  // Remember how many reads had already finished before this opening (or scope) began so cached
  // plugins stay on screen without letting pruning mistake them for this opening's read.
  const [opening, setOpening] = useState(() => ({
    list,
    scopeKey,
    active,
    baseline: state.readCount,
  }));
  const matching =
    opening.list === list && opening.scopeKey === scopeKey && opening.active === active
      ? opening
      : null;
  useEffect(() => {
    setOpening((held) =>
      held.list === list && held.scopeKey === scopeKey && held.active === active
        ? held
        : { list, scopeKey, active, baseline: list.state.readCount },
    );
    // Joins the read `list.subscribe` already started on mount, and forces a fresh read when
    // another open surface (such as All apps) kept the shared list subscribed across reopenings.
    if (active) void list.reload();
  }, [active, list, scopeKey]);
  const fresh =
    active &&
    matching !== null &&
    !state.loading &&
    state.error === null &&
    state.plugins !== null &&
    // Every page of them: a later page may hold the pinned one.
    state.cursor === null &&
    state.readCount > matching.baseline;
  return {
    plugins: state.plugins ?? noPlugins,
    fresh,
  };
}

/**
 * New tab's Favorites, in order, and the one way to add or remove one: kept on this device for
 * this person (`BrowserPreferences`). A pinned tab is another thing, the Host's (`TabLayout`).
 */
export function useStartPagePins(hostClient: HostClient): {
  readonly pinned: readonly string[];
  /** Whether "Add to Favorites" is offered for `key`: false once the pins are full (`startPagePinLimitReason`). */
  readonly canPin: (key: string) => boolean;
  readonly toggle: (key: string) => void;
  /** Unpins what the library found gone (`StartPageLibrary.gone`). */
  readonly forget: (keys: readonly string[]) => void;
} {
  const preferences = hostClient.browserPreferences;
  const get = useCallback(() => preferences.pinnedItems, [preferences]);
  const pinned = useSyncExternalStore(preferences.subscribe, get, get);
  const toggle = useCallback((key: string) => preferences.togglePinnedItem(key), [preferences]);
  const forget = useCallback(
    (keys: readonly string[]) => preferences.forgetPinnedItems(keys),
    [preferences],
  );
  const pinnable = useCallback((key: string) => canPin(pinned, key), [pinned]);
  return { pinned, canPin: pinnable, toggle, forget };
}

const selectViewer = (snapshot: HostSnapshot): string | null => {
  const scope = viewerScopeOf(snapshot);
  return scope ? JSON.stringify([scope.deploymentId, scope.userId]) : null;
};

/**
 * The place this New tab shows the apps of, and the one way to choose another. It opens on the
 * place the person last chose while that is still listed (`chosenStartPagePlace`), and a choice is
 * kept for the next New tab (`BrowserPreferences.lastStartPagePlace`). Each New tab keeps its own
 * choice once open, so one chosen in another New tab never moves it; another person's starts from
 * theirs.
 */
export function useStartPagePlace(
  hostClient: HostClient,
  places: readonly StartPagePlace[],
): {
  readonly place: StartPagePlace | null;
  readonly choose: (key: string) => void;
} {
  const preferences = hostClient.browserPreferences;
  const viewer = useHostSelector(hostClient, selectViewer);
  const [held, setHeld] = useState(() => ({ viewer, key: preferences.lastStartPagePlace }));
  // Preferences take the new person before the snapshot names them, so this reads theirs.
  if (held.viewer !== viewer) setHeld({ viewer, key: preferences.lastStartPagePlace });
  const choose = useCallback(
    (key: string) => {
      setHeld({ viewer, key });
      preferences.lastStartPagePlace = key;
    },
    [preferences, viewer],
  );
  const place = useMemo(() => chosenStartPagePlace(places, held.key), [held.key, places]);
  return { place, choose };
}
