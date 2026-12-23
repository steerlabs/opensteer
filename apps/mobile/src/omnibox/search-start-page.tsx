import {
  startPageLibrary,
  startPagePinLimitReason,
  startPageProfile,
  startPageRecentRows,
  type HostClient,
  type StartPageItem,
} from "@opensteer/client/host";
import { computerNotReadyStatus } from "@opensteer/client/integrations";
import { useStartPagePins, useStartPagePlace } from "@opensteer/client/react";
import { DeviceIdSchema, type TabTarget } from "@opensteer/core";
import type { ApprovedComputerApp, OwnerWindowInfo } from "@opensteer/protocol";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { space } from "../theme.js";
import {
  LibraryTile,
  ShelfHeading,
  TileGrid,
  tileMetrics,
  type TileMenuEntry,
} from "../screens/new-tab-library.js";
import { NewTabPlaces } from "../screens/new-tab-places.js";
import { ActionLine } from "../ui/action-line.js";
import { readLine } from "../ui/client-feedback.js";
import { useShowsLive } from "../ui/connection-live.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText } from "../ui/primitives.js";
import type { Omnibox } from "./use-omnibox.js";

type MacApp = ApprovedComputerApp & { target: { kind: "app" } };

/** An app's windows as its Mac last said, or null while unreadable. */
type Windows = ReadonlyMap<string, readonly OwnerWindowInfo[] | null>;

/**
 * What search shows before anything is typed: the Favorites the person keeps, Recent across every
 * kind, then the places the rest live — their own apps, each computer, their phones — as a line of
 * chips over what the chosen one holds. A site, an app and a phone are the same tile. A Mac app's
 * windows are read for the tiles in view, so a pick opens exactly that window.
 */
export function SearchStartPage(props: {
  readonly edge: number;
  readonly hostClient: HostClient;
  /** Lists the places apps and phones live too: not over a page's own address, which goes to sites. */
  readonly launches: boolean;
  readonly omnibox: Omnibox;
  readonly onAllApps: () => void;
  readonly onComputer: (machineId: string) => void;
  /** Stands at the end of the first heading's line. */
  readonly trailing: ReactNode;
  /** The width the tiles are laid in. */
  readonly width: number;
}): ReactNode {
  const { hostClient, launches, omnibox, onComputer } = props;
  const { fontScale } = useWindowDimensions();
  const metrics = useMemo(() => tileMetrics(props.width, fontScale), [fontScale, props.width]);
  const pins = useStartPagePins(hostClient);
  const { approved, index } = omnibox.sources;
  const homeAway = !useShowsLive(hostClient.connection);
  const { choice, choose, dismiss, keptTo, open, openingKey, refuse, sources } = omnibox;

  const library = useMemo(() => {
    const found = startPageLibrary({
      choice,
      fresh: sources.fresh,
      history: sources.history,
      index: sources.index,
      localMachineId: sources.hereId,
      machines: sources.machines,
      pinned: pins.pinned,
      places: sources.places,
      plugins: sources.plugins,
      removedDevices: sources.removedDevices,
    });
    // A Guest tab, or a tab's own address, takes every site there, so none names another profile or
    // waits for one. A tab whose address it is, is open already.
    const available =
      keptTo !== null && (!launches || startPageProfile(sources.index, keptTo).available);
    const keep = (items: readonly StartPageItem[]) =>
      keptTo === null
        ? items
        : items.map((item) =>
            item.result.action.kind === "open-url"
              ? {
                  ...item,
                  provenance: null,
                  result: {
                    ...item.result,
                    available,
                    action: { ...item.result.action, target: { identity: keptTo } },
                  },
                }
              : item,
          );
    return { ...found, pinned: keep(found.pinned), recent: keep(found.recent) };
  }, [choice, keptTo, launches, pins.pinned, sources]);
  // A pin that is certainly gone would hold one of the places among the pins without ever being
  // drawn, where it could not be unpinned.
  const { forget: forgetPins } = pins;
  useEffect(() => {
    if (library.gone.length > 0) forgetPins(library.gone);
  }, [forgetPins, library.gone]);
  const chosen = useStartPagePlace(hostClient, library.places);
  const place = launches ? chosen.place : null;
  const recent = useMemo(
    () => library.recent.slice(0, metrics.columns * startPageRecentRows),
    [library.recent, metrics.columns],
  );

  // Ready Mac apps' windows for every visible Mac app tile — the chosen computer plus Favorites
  // and Recent — batched in one commit rather than querying every computer eagerly.
  const chosenMachineId = place?.machineId ?? null;
  const readyApps = useMemo(() => {
    const shown = new Set(
      [...library.pinned, ...recent].flatMap(({ art }) =>
        art.kind === "app" ? [art.app.connectionId] : [],
      ),
    );
    return index.groups.flatMap((group) =>
      group.kind === "apps" && group.readiness === null
        ? group.items.filter(
            (app): app is MacApp =>
              app.target.kind === "app" &&
              (app.machineId === chosenMachineId || shown.has(app.connectionId)),
          )
        : [],
    );
  }, [chosenMachineId, index.groups, library.pinned, recent]);
  const { loadWindows, windows } = useAppWindows(hostClient, readyApps);

  const windowTarget = (app: ApprovedComputerApp, { windowId }: OwnerWindowInfo): TabTarget => ({
    computerId: DeviceIdSchema.parse(app.machineId),
    kind: "window",
    windowId,
  });
  const openItem = (item: StartPageItem) => {
    const { art, result } = item;
    const app = art.kind === "app" || art.kind === "phone" ? art.app : null;
    if (result.notReady !== undefined) {
      // Its tile already says why; one its owner can fix opens the computer's page, with the steps.
      if (app !== null && computerNotReadyStatus(result.notReady).tone === "attention")
        onComputer(app.machineId);
      return;
    }
    if (app?.target.kind !== "app" || result.action.kind !== "open-tab") {
      choose(result);
      return;
    }
    // A Mac app opens its one window, or else lets the Home bind one.
    const { target } = result.action;
    open({
      key: result.key,
      name: app.name,
      target: async () => {
        const listed = windows.get(app.connectionId) ?? (await loadWindows(app as MacApp));
        return listed?.length === 1 ? windowTarget(app, listed[0]!) : target;
      },
    });
  };
  const menuFor = (item: StartPageItem): readonly TileMenuEntry[] => {
    const pinned = pins.pinned.includes(item.key);
    const app = item.art.kind === "app" ? item.art.app : null;
    const listed = app === null ? null : (windows.get(app.connectionId) ?? null);
    return [
      {
        id: "pin",
        image: pinned ? "star.slash" : "star",
        // The platform menu has no line under an entry to say why it is off, so this stays
        // offered once Favorites is full and says why beside the field instead of doing nothing.
        onPress: () => {
          if (!pins.canPin(item.key)) return refuse(startPagePinLimitReason);
          dismiss();
          pins.toggle(item.key);
        },
        title: pinned ? "Remove from Favorites" : "Add to Favorites",
      },
      ...(app !== null && listed !== null && listed.length > 1 && item.result.available
        ? listed.map((listedWindow) => ({
            id: `window:${listedWindow.windowId}`,
            onPress: () =>
              open({
                key: item.result.key,
                name: app.name,
                target: () => windowTarget(app, listedWindow),
              }),
            title: listedWindow.title || "Untitled window",
          }))
        : []),
    ];
  };

  const tileFor = (item: StartPageItem, detail: string | null, detailed: boolean) => {
    const notReady = item.result.notReady;
    return (
      <LibraryTile
        detail={detail}
        detailed={detailed}
        disabled={openingKey !== null && openingKey !== item.result.key}
        hostClient={hostClient}
        item={item}
        key={item.key}
        menu={menuFor(item)}
        metrics={metrics}
        onOpen={openItem}
        pending={openingKey === item.result.key}
        reachable={
          notReady === undefined
            ? item.result.available
            : computerNotReadyStatus(notReady).tone === "attention"
        }
      />
    );
  };
  // A line for where each lives only in a row where something says it (a Mac app's computer, a
  // phone), so a row of sites stays short and each row's names stay level.
  const tiles = (items: readonly StartPageItem[]) =>
    items.map((item, at) => {
      const start = at - (at % metrics.columns);
      const row = items.slice(start, start + metrics.columns);
      return tileFor(
        item,
        item.provenance,
        row.some(({ provenance }) => provenance !== null),
      );
    });

  const { pinned } = library;
  const { trailing } = props;
  const afterTiles = pinned.length === 0 && recent.length === 0 ? trailing : null;
  // Only this part waits for the apps the person's computers lend, or says why they didn't come.
  // With the Home away nothing is on its way, so it is left out until the Home is back.
  const none = !launches || (approved.data === null && homeAway);
  const apps = none ? null : approved.data === null ? (
    <View>
      <ShelfHeading trailing={afterTiles}>Apps and devices</ShelfHeading>
      {approved.status === "failed" ? (
        <ActionLine line={readLine(approved, approved.refresh)!} />
      ) : (
        <PlaceholderRows />
      )}
    </View>
  ) : place === null ? null : (
    <NewTabPlaces
      chosen={place}
      edge={props.edge}
      metrics={metrics}
      onAllApps={props.onAllApps}
      onChoose={chosen.choose}
      onComputer={onComputer}
      places={library.places}
      renderItem={tileFor}
      trailing={afterTiles}
    />
  );
  return (
    <View style={styles.page} testID="search-start-page">
      {pinned.length === 0 ? null : (
        <View testID="new-tab-pinned">
          <ShelfHeading trailing={trailing}>Favorites</ShelfHeading>
          <TileGrid metrics={metrics}>{tiles(pinned)}</TileGrid>
        </View>
      )}
      {recent.length === 0 ? null : (
        <View testID="new-tab-section:recent">
          <ShelfHeading trailing={pinned.length === 0 ? trailing : null}>Recent</ShelfHeading>
          <TileGrid metrics={metrics}>{tiles(recent)}</TileGrid>
        </View>
      )}
      {apps}
      {pinned.length === 0 && recent.length === 0 && apps === null ? (
        <View>
          {/* No heading is there to carry it. */}
          <View style={styles.alone}>{trailing}</View>
          <AppText role="secondary" style={styles.empty} tone="muted">
            {omnibox.browsing
              ? "Type a website or a search below."
              : "On your Mac, choose the apps Opensteer may use. They appear here to open from your phone."}
          </AppText>
        </View>
      ) : null}
    </View>
  );
}

/** Each app's open windows, read once while its tile is in view and shared with a pick. */
function useAppWindows(hostClient: HostClient, apps: readonly MacApp[]) {
  const [windows, setWindows] = useState<Windows>(new Map());
  const reads = useRef(new Map<string, Promise<readonly OwnerWindowInfo[] | null>>());
  const loadWindows = useCallback(
    (app: MacApp) => {
      const held = reads.current.get(app.connectionId);
      if (held !== undefined) return held;
      // Each window by its opaque handle, so a pick opens exactly that window.
      const read = hostClient
        .listComputerAppWindows(app.machineId, app.target.app)
        .catch(() => null)
        .finally(() => reads.current.delete(app.connectionId));
      reads.current.set(app.connectionId, read);
      return read;
    },
    [hostClient],
  );
  const latest = useRef(apps);
  latest.current = apps;
  const wanted = apps.map(({ connectionId }) => connectionId).join("\n");
  useEffect(() => {
    let current = true;
    const shown = latest.current;
    void Promise.all(shown.map(loadWindows)).then((listed) => {
      if (current && shown.length > 0)
        setWindows((before) => {
          const next = new Map(before);
          shown.forEach(({ connectionId }, at) => next.set(connectionId, listed[at] ?? null));
          return next;
        });
    });
    return () => {
      current = false;
    };
  }, [loadWindows, wanted]);
  return { loadWindows, windows };
}

const styles = StyleSheet.create({
  alone: { alignItems: "flex-end" },
  empty: {
    paddingHorizontal: space[16],
    paddingVertical: space[32],
    textAlign: "center",
  },
  // Shelves stand 28 apart, as a browser's own start page's do.
  page: { gap: space[28] },
});
