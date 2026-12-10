import {
  newTabProfiles,
  newTabTarget,
  normalizeNavigationInput,
  pageOpenTarget,
  sameIdentity,
  startPageChoice,
  startPageIndex,
  startPageLibrary,
  startPagePinLimitReason,
  startPageResults,
  startPageShelfNames,
  startPageShelves,
  type BrowserIdentityChoice,
  type HostClient,
  type HostSnapshot,
  type StartPageComputer,
  type StartPageItem,
  type StartPageProfileChoice,
  type StartPageResult,
  type StartPageShelf,
  webSearchUrl,
} from "@opensteer/client/host";
import { browserPoolRefusalWords } from "@opensteer/client/feedback";
import { computerNotReadyStatus, computerReasonWords } from "@opensteer/client/integrations";
import {
  useHostSelector,
  usePlaceList,
  useStartPagePins,
  useStartPagePlugins,
} from "@opensteer/client/react";
import { DeviceIdSchema, type TabId, type TabTarget } from "@opensteer/core";
import type { ApprovedComputerApp, OwnerWindowInfo, PluginSummaryView } from "@opensteer/protocol";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import Animated from "react-native-reanimated";
import { tabRoute } from "../browser/surface-route.js";
import { MacAppIcon } from "../computers/app-mark.js";
import { useHereDeviceId } from "../computers/here-device.js";
import {
  color,
  controlFontScaleLimit,
  material,
  radius,
  space,
  touchTarget,
  type,
} from "../theme.js";
import { NativeMenu } from "../thread/composer-menu.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { readLine, useScreenAction, useScreenRead } from "../ui/client-feedback.js";
import { GlassSurface } from "../ui/glass.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { appear } from "../ui/motion.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText } from "../ui/primitives.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import {
  LibraryTile,
  QuietTile,
  ShelfHeading,
  ShelfTabs,
  TileGrid,
  tileMetrics,
  libraryInset,
  type TileMenuEntry,
  type TileMetrics,
} from "./new-tab-library.js";
import { AppCoverMark, ownAppsFilter, useOwnApp } from "./own-apps.js";

export type OpenAppScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly guest?: boolean;
}>;

/**
 * New tab: one field for websites, apps and devices at the foot of the sheet, where a thumb is,
 * with the profile sites open with just above it. Over it, what the person pinned, then the
 * library — Recent, their own apps, each computer's apps, their phones — where a site, an app and
 * a phone are the same tile. Typing replaces them with what matches. A choice opens as a tab in
 * the one list and shows it over the screen this came from; the Host reuses a window's or
 * phone's one tab, so nothing opens twice.
 */
export function OpenAppScreen(props: OpenAppScreenProps): ReactNode {
  const { deploymentId, guest } = props.route.params;
  const { selection } = useMobileState();
  if (selection.deploymentId !== deploymentId || selection.hostClient === null) return null;
  return (
    <OpenApp deploymentId={deploymentId} guest={guest === true} hostClient={selection.hostClient} />
  );
}

/** An app's windows as its Mac last said, or null while unknown or unreadable. */
type Windows = ReadonlyMap<string, readonly OwnerWindowInfo[] | null>;

/** What is opening, so its tile says so and a refusal can name it. */
interface Opening {
  readonly key: string;
  readonly name: string;
  readonly machineId: string | null;
  readonly phone: boolean;
}

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectConnection = (snapshot: HostSnapshot) => snapshot.connection;
const selectDeploymentId = (snapshot: HostSnapshot) => snapshot.deploymentId;
const selectUserId = (snapshot: HostSnapshot) => snapshot.user?.id ?? null;
const selectMachinesLoaded = (snapshot: HostSnapshot) =>
  snapshot.loadedResources.includes("machine");
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectBrowsing = (snapshot: HostSnapshot) => snapshot.browserAvailable;
const selectRemoved = (snapshot: HostSnapshot) => snapshot.removedDevices ?? noRemovedDevices;

/** The shelf last chosen, kept while the app runs: New tab comes back to it. */
const rememberedShelf = new WeakMap<HostClient, StartPageShelf>();

const noRemovedDevices: readonly { readonly id: string }[] = [];

/** The sheet's side margins: the stage the tiles are laid in. */
const sheetEdge = space[16];

function OpenApp(props: {
  readonly deploymentId: string;
  readonly guest: boolean;
  readonly hostClient: HostClient;
}) {
  const { deploymentId, hostClient } = props;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const keyboardVisible = useKeyboardVisible();
  const window = useWindowDimensions();
  const machines = useHostSelector(hostClient, selectMachines);
  const browserProfiles = useHostSelector(hostClient, selectProfiles);
  const browserProfileHomes = useHostSelector(hostClient, selectHomes);
  const browsing = useHostSelector(hostClient, selectBrowsing);
  const connection = useHostSelector(hostClient, selectConnection);
  const currentDeploymentId = useHostSelector(hostClient, selectDeploymentId);
  const userId = useHostSelector(hostClient, selectUserId);
  const machinesLoaded = useHostSelector(hostClient, selectMachinesLoaded);
  const connected = connection === "connected";
  const scopeDeploymentId = currentDeploymentId === deploymentId ? deploymentId : null;
  const scoped = connected && scopeDeploymentId !== null && userId !== null;
  const hereId = useHereDeviceId(deploymentId);
  const pins = useStartPagePins(hostClient);
  const approved = useScreenRead(hostClient, {
    key: "approved-computer-apps",
    label: "your apps",
    read: () => hostClient.listApprovedComputerApps(),
  });
  const approvedApps = approved.data;
  const approvedAppsFresh =
    scoped && approved.status === "ready" && !approved.stale && !approved.refreshing;
  // The person's own apps, read while this sheet is open; each opens its page as a tab.
  const { plugins, fresh: pluginsFresh } = useStartPagePlugins(hostClient, ownAppsFilter, {
    connected,
    deploymentId: scopeDeploymentId,
    userId,
  });
  const removedDevicesFresh = scoped && machinesLoaded;
  const removedDevices = useHostSelector(hostClient, selectRemoved);
  const places = usePlaceList(hostClient);
  const [windows, setWindows] = useState<Windows>(new Map());
  const [opening, setOpening] = useState<Opening | null>(null);
  const [query, setQuery] = useState("");
  const [shelf, setShelf] = useState<StartPageShelf>(
    () => rememberedShelf.get(hostClient) ?? "recent",
  );
  const [stage, setStage] = useState<number | null>(null);
  const width = stage ?? window.width - insets.left - insets.right - 2 * sheetEdge;
  const metrics = useMemo(() => tileMetrics(width, window.fontScale), [width, window.fontScale]);
  const measure = useCallback(
    (event: LayoutChangeEvent) =>
      setStage(Math.round(event.nativeEvent.layout.width) - 2 * sheetEdge),
    [],
  );
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The profile a site opens with: Guest where asked for, else the person's last choice, kept for
  // the next new tab once something opens with it.
  const [choice, setChoice] = useState<BrowserIdentityChoice>(() =>
    props.guest
      ? { kind: "guest" }
      : startPageChoice({ lastChoice: hostClient.browserPreferences.lastBrowsingChoice }),
  );
  const pick = useCallback(
    (identity: BrowserIdentityChoice) => {
      setChoice(identity);
      hostClient.browserPreferences.lastBrowsingChoice = identity;
    },
    [hostClient],
  );
  const profileId = choice.kind === "profile" ? choice.profileId : null;

  // Regrouped as the computers change; a streamed reply leaves them, and this, alone.
  const snapshot = useMemo(
    () => ({
      ...hostClient.getSnapshot(),
      browserProfileHomes,
      browserProfiles,
      connection,
      machines,
    }),
    [browserProfileHomes, browserProfiles, connection, hostClient, machines],
  );
  const typing = query.trim() !== "";
  const index = useMemo(
    () =>
      startPageIndex({
        approvedApps: approvedApps ?? [],
        choice,
        localMachineId: hereId,
        places,
        plugins,
        snapshot,
      }),
    [approvedApps, choice, hereId, places, plugins, snapshot],
  );

  // Every profile the Host lists, and Guest: this device's first.
  const profiles = useMemo(
    () => (browsing ? newTabProfiles(snapshot, index.profiles, hereId) : []),
    [browsing, hereId, index.profiles, snapshot],
  );
  const selected =
    profiles.find((profile) => sameIdentity(profile.identity, choice)) ?? profiles[0] ?? null;

  // The profile's history: read while this sheet is open, and redrawn as it arrives.
  const history = hostClient.browserHistory;
  const revision = useSyncExternalStore(
    history.subscribe,
    history.getRevision,
    history.getRevision,
  );
  useEffect(() => {
    if (browsing) void history.load(profileId);
  }, [browsing, history, profileId]);
  const library = useMemo(
    () =>
      startPageLibrary({
        choice,
        // Without a browser to open them in, sites are left out of the shelves.
        history: browsing ? history.entries(profileId) : [],
        index,
        localMachineId: hereId,
        machines,
        pinned: pins.pinned,
        places,
        plugins,
        fresh: {
          plugins: pluginsFresh,
          approvedApps: approvedAppsFresh,
          removedDevices: removedDevicesFresh,
        },
        removedDevices,
      }),
    // Each history change may bring new recents.
    [
      approvedAppsFresh,
      browsing,
      choice,
      hereId,
      history,
      index,
      machines,
      pins.pinned,
      places,
      plugins,
      pluginsFresh,
      profileId,
      removedDevices,
      removedDevicesFresh,
      revision,
    ],
  );
  // A pin that is certainly gone would hold one of the places among the pins without ever being
  // drawn, where it could not be unpinned.
  const { forget: forgetPins } = pins;
  useEffect(() => {
    if (library.gone.length > 0) forgetPins(library.gone);
  }, [forgetPins, library.gone]);
  const shelves = startPageShelves(library);
  const shown = shelves.includes(shelf) ? shelf : (shelves[0] ?? null);
  const chooseShelf = useCallback(
    (next: StartPageShelf) => {
      rememberedShelf.set(hostClient, next);
      setShelf(next);
    },
    [hostClient],
  );
  const results = useMemo(
    () =>
      typing
        ? startPageResults(index, {
            choice,
            history: history.entries(profileId),
            includeApps: true,
            query,
          })
        : [],
    // Each history change may bring new matches.
    [choice, history, index, profileId, query, revision, typing],
  );

  // Each ready Mac app's windows, asked only when approved apps or computer readiness change
  // (never repeated on unrelated tab updates).
  const readyApps = useMemo(
    () =>
      index.groups.flatMap((group) =>
        group.kind !== "apps" || group.readiness !== null
          ? []
          : group.items.filter(
              (app): app is ApprovedComputerApp & { target: { kind: "app" } } =>
                app.target.kind === "app",
            ),
      ),
    [index.groups],
  );
  const readyAppsKey = readyApps
    .map((app) => `${app.machineId}:${app.connectionId}:${app.target.app.bundleId}`)
    .join("\n");
  const readyAppsRef = useRef(readyApps);
  readyAppsRef.current = readyApps;
  useEffect(() => {
    let current = true;
    for (const app of readyAppsRef.current) {
      // Each window by its opaque handle, so a pick opens exactly that window.
      void hostClient.listComputerAppWindows(app.machineId, app.target.app).then(
        (list) => {
          if (current) setWindows((held) => new Map(held).set(app.connectionId, list));
        },
        () => {
          if (current) setWindows((held) => new Map(held).set(app.connectionId, null));
        },
      );
    }
    return () => {
      current = false;
    };
  }, [hostClient, readyAppsKey]);

  const stillHere = useCallback(
    () =>
      mounted.current &&
      navigation.isFocused() &&
      hostClient.getSnapshot().deploymentId === deploymentId,
    [deploymentId, hostClient, navigation],
  );
  const show = useCallback(
    (tabId: TabId) => {
      // This sheet goes first, so the tab opens over the screen it came from.
      navigation.goBack();
      navigation.dispatch(StackActions.push("WorkspaceBrowser", tabRoute(deploymentId, tabId)));
    },
    [deploymentId, navigation],
  );
  /** Leaves this sheet for another screen, which opens over the one it came from. */
  const leaveFor = useCallback(
    (action: ReturnType<typeof StackActions.push>) => {
      navigation.goBack();
      navigation.dispatch(action);
    },
    [navigation],
  );
  const openComputer = useCallback(
    (machineId: string) =>
      leaveFor(StackActions.push("SettingsDeviceDetail", { deploymentId, machineId })),
    [deploymentId, leaveFor],
  );
  const openAllApps = useCallback(
    () => leaveFor(StackActions.push("Apps", { deploymentId })),
    [deploymentId, leaveFor],
  );
  // Why Pin did nothing, said at the foot where an open's refusal is; each refusal is its own.
  const [pinRefusal, setPinRefusal] = useState<ActionLineValue | null>(null);
  const refusals = useRef(0);
  // Opening makes a tab; a lost answer may have made one, which the tab list then shows.
  const opener = useScreenAction<TabTarget, void>(hostClient, "open-app-sheet", {
    label: "open it",
    done: "opened",
    happened: "it opened",
    execute: async (target) => {
      const tab = await hostClient.openTab(target);
      if (stillHere()) show(tab.tabId);
    },
  });
  /** Opens the target as a tab and shows it, unless the person left meanwhile. */
  const openTarget = useCallback(
    async (target: TabTarget, key: string, name: string, phone: boolean) => {
      const machineId = "computerId" in target ? target.computerId : null;
      setOpening({ key, machineId: machineId ?? null, name, phone });
      setPinRefusal(null);
      await opener.run(target);
    },
    [opener],
  );
  const { dismiss: dismissOpen } = opener;
  const dismiss = useCallback(() => {
    setPinRefusal(null);
    dismissOpen();
  }, [dismissOpen]);
  const line = useMemo((): ActionLineValue | null => {
    const { outcome, issue } = opener.state;
    // The target computer's own reason, said about it, where the Host gave one.
    if (outcome?.kind === "rejected" && issue?.reason !== undefined && opening !== null) {
      const poolWords = browserPoolRefusalWords(issue.reason);
      if (poolWords) {
        return {
          key: `rejected:${issue.reason}`,
          text: poolWords,
          tone: "danger",
          haptic: "error",
        };
      }
      const machine = hostClient.getSnapshot().machines.find(({ id }) => id === opening.machineId);
      return {
        key: `rejected:${issue.reason}`,
        text: computerReasonWords(issue.reason, {
          machine: machine?.name ?? "This computer",
          phone: opening.phone,
          target: opening.name,
        }),
        tone: "danger",
        haptic: "error",
      };
    }
    return opener.line ?? pinRefusal;
  }, [hostClient, opener.line, opener.state, opening, pinRefusal]);
  // One thing opens at a time, whichever tile or row started it.
  const openingKey = opener.running ? (opening?.key ?? null) : null;

  /** A site or a search, with the chosen profile, where a new tab of that profile opens. */
  const openUrl = useCallback(
    (url: string, key: string) => {
      if (selected === null || !selected.available) return;
      hostClient.browserPreferences.lastBrowsingChoice = choice;
      const input = newTabTarget({ browserProfileHomes, machines }, choice, hereId);
      void openTarget(pageOpenTarget(input, url, machines), key, "The new tab", false);
    },
    [browserProfileHomes, choice, hereId, hostClient, machines, openTarget, selected],
  );
  const submit = useCallback(() => {
    if (openingKey !== null || !typing) return;
    // What is typed opens as a site where it reads as an address, else as a search.
    const url = normalizeNavigationInput(query);
    if (url !== null) openUrl(url, "address");
  }, [openUrl, openingKey, query, typing]);
  const choose = useCallback(
    (result: StartPageResult) => {
      if (!result.available || result.notReady !== undefined || openingKey !== null) return;
      const { action } = result;
      if (action.kind === "switch-to-place") show(action.placeKey as TabId);
      else if (action.kind === "open-tab")
        void openTarget(action.target, result.key, result.title, result.kind === "phone");
      else if (action.kind === "open-url") openUrl(action.url, result.key);
      else openUrl(webSearchUrl(action.query), result.key);
    },
    [openTarget, openUrl, openingKey, show],
  );
  /** A Mac app opens its one known window, or else lets the Host bind one. */
  const openWindow = useCallback(
    (item: StartPageItem, app: ApprovedComputerApp, window: OwnerWindowInfo) =>
      void openTarget(
        {
          computerId: DeviceIdSchema.parse(app.machineId),
          kind: "window",
          windowId: window.windowId,
        },
        item.result.key,
        app.name,
        false,
      ),
    [openTarget],
  );
  const openItem = useCallback(
    (item: StartPageItem) => {
      const { result } = item;
      const app = item.art.kind === "app" || item.art.kind === "phone" ? item.art.app : null;
      if (result.notReady !== undefined) {
        // Its tile already says why; one its owner can fix opens the computer's page, with the steps.
        if (app !== null && computerNotReadyStatus(result.notReady).tone === "attention")
          openComputer(app.machineId);
        return;
      }
      const only = app === null ? undefined : windows.get(app.connectionId);
      if (
        app !== null &&
        openingKey === null &&
        result.available &&
        result.action.kind === "open-tab" &&
        only?.length === 1
      )
        openWindow(item, app, only[0]!);
      else choose(result);
    },
    [choose, openComputer, openWindow, openingKey, windows],
  );
  const menuFor = useCallback(
    (item: StartPageItem): readonly TileMenuEntry[] => {
      const pinned = pins.pinned.includes(item.key);
      const entries: TileMenuEntry[] = [
        {
          id: "pin",
          image: pinned ? "pin.slash" : "pin",
          // The platform menu has no line under an entry to say why it is off, so Pin stays
          // offered once the pins are full and says why at the foot instead of doing nothing.
          onPress: () => {
            if (pins.canPin(item.key)) {
              setPinRefusal(null);
              pins.toggle(item.key);
            } else
              setPinRefusal({
                key: `pin-limit:${++refusals.current}`,
                text: startPagePinLimitReason,
                tone: "muted",
                haptic: "warning",
              });
          },
          title: pinned ? "Unpin" : "Pin",
        },
      ];
      const app = item.art.kind === "app" ? item.art.app : null;
      const listed = app === null ? null : (windows.get(app.connectionId) ?? null);
      if (app !== null && listed !== null && listed.length > 1 && item.result.available)
        for (const window of listed)
          entries.push({
            id: `window:${window.windowId}`,
            onPress: () => {
              if (openingKey === null) openWindow(item, app, window);
            },
            title: window.title || "Untitled window",
          });
      return entries;
    },
    [openWindow, openingKey, pins, windows],
  );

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
        onOpen={openItem}
        pending={openingKey === item.result.key}
        metrics={metrics}
        profileId={profileId}
        reachable={
          notReady === undefined
            ? item.result.available
            : computerNotReadyStatus(notReady).tone === "attention"
        }
      />
    );
  };

  const panel = (current: StartPageShelf): ReactNode => {
    switch (current) {
      case "recent":
        return (
          <TileGrid metrics={metrics}>
            {library.recent.map((item) => tileFor(item, item.provenance, true))}
          </TileGrid>
        );
      case "apps":
        return (
          <TileGrid metrics={metrics}>
            {library.apps.map((item) => tileFor(item, null, false))}
            <QuietTile
              accessibilityHint="Shows every one of your apps"
              glyph="square.grid.2x2"
              label="All apps"
              metrics={metrics}
              onPress={openAllApps}
            />
          </TileGrid>
        );
      case "computers":
        return (
          <View style={styles.computers}>
            {library.computers.map((computer) => (
              <ComputerShelf
                computer={computer}
                key={computer.machineId}
                metrics={metrics}
                onAddApp={() => openComputer(computer.machineId)}
              >
                {computer.items.map((item) => tileFor(item, null, false))}
              </ComputerShelf>
            ))}
          </View>
        );
      case "phones": {
        const away = library.phones.some((item) => item.result.notReady !== undefined);
        return (
          <TileGrid metrics={metrics}>
            {library.phones.map((item) =>
              tileFor(
                item,
                item.result.notReady === undefined
                  ? null
                  : computerNotReadyStatus(item.result.notReady).label,
                away,
              ),
            )}
          </TileGrid>
        );
      }
    }
  };

  // The chrome at the foot: its height is the sheet's foot, so nothing is left under it.
  const [footHeight, setFootHeight] = useState(touchTarget + space[48]);
  const measureFoot = useCallback(
    (event: LayoutChangeEvent) => setFootHeight(Math.round(event.nativeEvent.layout.height)),
    [],
  );
  const prompt = browsing ? "Search websites, apps and devices" : "Search apps and devices";

  return (
    <KeyboardAvoidingView
      automaticOffset
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      style={[styles.sheet, { paddingTop: insets.top }]}
    >
      <SheetBar onClose={() => navigation.goBack()} title="New tab" />
      {/* Beside iPhone Duo's vertical bar the content keeps clear of the bar's column, as the bar does. */}
      <View style={[styles.flex, { marginLeft: insets.left, marginRight: insets.right }]}>
        <ScrollView
          contentContainerStyle={[styles.page, { paddingBottom: footHeight + space[16] }]}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          onLayout={measure}
          style={styles.flex}
        >
          {typing ? (
            <Matches
              hostClient={hostClient}
              onChoose={choose}
              opening={openingKey}
              results={results}
            />
          ) : approvedApps === null ? (
            approved.status === "failed" ? (
              <ActionLine line={readLine(approved, approved.refresh)!} />
            ) : (
              <PlaceholderRows />
            )
          ) : (
            <>
              {library.pinned.length === 0 ? null : (
                <View testID="new-tab-pinned">
                  <ShelfHeading>Pinned</ShelfHeading>
                  <TileGrid metrics={metrics}>
                    {library.pinned.map((item) => tileFor(item, item.provenance, true))}
                  </TileGrid>
                </View>
              )}
              {shown === null ? (
                library.pinned.length > 0 ? null : (
                  <View style={styles.empty}>
                    <AppText role="secondary" style={styles.centred} tone="muted">
                      {browsing
                        ? "Type a website or a search below."
                        : "On your Mac, choose the apps Opensteer may use. They appear here to open from your phone."}
                    </AppText>
                  </View>
                )
              ) : (
                <View
                  accessibilityLabel={shelves.length > 1 ? undefined : startPageShelfNames[shown]}
                >
                  {shelves.length > 1 ? (
                    <ShelfTabs current={shown} onChoose={chooseShelf} shelves={shelves} />
                  ) : null}
                  {/* A new shelf fades in where the last one stood; nothing moves. */}
                  <Animated.View entering={appear} key={shown} style={styles.panel}>
                    {panel(shown)}
                  </Animated.View>
                </View>
              )}
            </>
          )}
        </ScrollView>
        <View
          onLayout={measureFoot}
          pointerEvents="box-none"
          style={[
            styles.foot,
            { paddingBottom: keyboardVisible ? space[8] : Math.max(insets.bottom, space[12]) },
          ]}
        >
          {line !== null ? (
            <View style={styles.footLine}>
              <ActionLine line={line} onDismiss={dismiss} />
            </View>
          ) : null}
          {selected === null ? null : (
            <BrowseWith onPick={pick} profiles={profiles} selected={selected} />
          )}
          <GlassSurface shape="capsule" style={styles.omnibox}>
            {openingKey === "address" ? (
              <ActivityIndicator color={color.muted} />
            ) : (
              <Symbol name="magnifyingglass" size={16} tint={color.muted} />
            )}
            <TextInput
              accessibilityLabel={prompt}
              autoCapitalize="none"
              autoCorrect={false}
              clearButtonMode="while-editing"
              enterKeyHint="go"
              inputMode={browsing ? "url" : "search"}
              keyboardAppearance="dark"
              maxFontSizeMultiplier={controlFontScaleLimit}
              onChangeText={setQuery}
              onSubmitEditing={submit}
              placeholder={prompt}
              placeholderTextColor={color.muted}
              returnKeyType="go"
              selectionColor={color.ember}
              style={styles.omniInput}
              testID="new-tab-field"
              value={query}
            />
          </GlassSurface>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

/**
 * One computer on the Computers shelf: its name, its apps, and Add app, which opens its page where
 * apps are added. One that can't show its apps now is its name and why, on one quiet line; one
 * waiting on its owner opens that page, where the steps are.
 */
function ComputerShelf(props: {
  readonly children: ReactNode;
  readonly computer: StartPageComputer;
  readonly metrics: TileMetrics;
  readonly onAddApp: () => void;
}): ReactNode {
  const { computer } = props;
  if (computer.readiness !== null) {
    const status = computerNotReadyStatus(computer.readiness);
    const why = computerReasonWords(computer.readiness, {
      machine: computer.name,
      phone: false,
      target: "its apps",
    });
    const words = (
      <>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="secondaryMedium"
          style={styles.shrink}
          tone="muted"
        >
          {computer.name}
        </AppText>
        {status.tone === "attention" ? <View style={styles.asking} /> : null}
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="secondary"
          tone="muted"
        >
          {status.label}
        </AppText>
      </>
    );
    return status.tone === "attention" ? (
      <Pressable
        accessibilityHint={why}
        accessibilityLabel={`${computer.name}, ${status.label}`}
        accessibilityRole="button"
        onPress={props.onAddApp}
        style={({ pressed }) => [styles.away, pressed && styles.dimmed]}
        testID={`new-tab-computer:${computer.machineId}`}
      >
        {words}
      </Pressable>
    ) : (
      <View
        accessibilityLabel={`${computer.name}, ${status.label}. ${why}`}
        accessible
        style={styles.away}
        testID={`new-tab-computer:${computer.machineId}`}
      >
        {words}
      </View>
    );
  }
  return (
    <View testID={`new-tab-computer:${computer.machineId}`}>
      <ShelfHeading>{computer.name}</ShelfHeading>
      <TileGrid metrics={props.metrics}>
        {props.children}
        <QuietTile
          accessibilityHint={`Opens ${computer.name}, where its apps are added`}
          accessibilityLabel={`Add an app on ${computer.name}`}
          glyph="plus"
          label="Add app"
          metrics={props.metrics}
          onPress={props.onAddApp}
        />
      </TileGrid>
    </View>
  );
}

/**
 * The profile a site opens with, quietly on the line over the field: Browse with, its mark and
 * name. A tap opens the profiles to choose from, Guest last; the choice is kept for the next new tab.
 */
function BrowseWith(props: {
  readonly onPick: (identity: BrowserIdentityChoice) => void;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly selected: StartPageProfileChoice;
}): ReactNode {
  const { presentation } = props.selected;
  return (
    <NativeMenu
      accessibilityHint="Chooses the profile new tabs browse with"
      accessibilityLabel={`Browse with ${presentation.name}`}
      options={props.profiles.map((profile) => ({
        disabled: !profile.available,
        id: profile.identity.kind === "guest" ? "guest" : profile.identity.profileId,
        label:
          profile.device === null
            ? profile.presentation.name
            : `${profile.presentation.name} · ${profile.device.name}`,
        onPress: () => props.onPick(profile.identity),
        selected: sameIdentity(profile.identity, props.selected.identity),
      }))}
      style={styles.withMenu}
      title="Browse with"
    >
      <View style={styles.with} testID="new-tab-browse-with">
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          tone="muted"
        >
          Browse with
        </AppText>
        <ProfileDisc profile={props.selected} />
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.withName}
          tone="soft"
        >
          {presentation.name}
        </AppText>
        <Symbol name="chevron.down" size={10} tint={color.muted} weight="semibold" />
      </View>
    </NativeMenu>
  );
}

function ProfileDisc(props: { readonly profile: StartPageProfileChoice }): ReactNode {
  const { presentation } = props.profile;
  return presentation.kind === "profile" ? (
    <View style={[styles.disc, material.mark, { backgroundColor: presentation.tint }]}>
      <AppText maxFontSizeMultiplier={1} role="caption" style={styles.discText}>
        {presentation.initial}
      </AppText>
    </View>
  ) : (
    <View style={[styles.disc, styles.guestDisc]}>
      <Symbol name="person.crop.circle" size={13} tint={color.textSoft} />
    </View>
  );
}

/** What typing finds: the site or search itself first, then open tabs, apps and recent sites. */
function Matches(props: {
  readonly hostClient: HostClient;
  readonly onChoose: (result: StartPageResult) => void;
  readonly opening: string | null;
  readonly results: readonly StartPageResult[];
}): ReactNode {
  if (props.results.length === 0)
    return (
      <View style={styles.empty}>
        <AppText role="secondary" tone="muted">
          Nothing matches.
        </AppText>
      </View>
    );
  return (
    <Animated.View entering={appear} style={styles.matches}>
      {props.results.map((result, index) => (
        <MatchRow
          first={index === 0}
          hostClient={props.hostClient}
          key={result.key}
          onChoose={props.onChoose}
          opening={props.opening === result.key}
          result={result}
        />
      ))}
    </Animated.View>
  );
}

const matchGlyph: Record<StartPageResult["kind"], SFSymbolName> = {
  address: "globe",
  app: "square.grid.2x2",
  phone: "smartphone",
  recent: "clock",
  search: "magnifyingglass",
  tab: "rectangle.on.rectangle",
};

function MatchRow(props: {
  readonly first: boolean;
  readonly hostClient: HostClient;
  readonly onChoose: (result: StartPageResult) => void;
  readonly opening: boolean;
  readonly result: StartPageResult;
}): ReactNode {
  const { hostClient, result } = props;
  const disabled = !result.available || result.notReady !== undefined;
  const app = result.app;
  const mark =
    result.place !== undefined ? (
      <PlaceMark hostClient={hostClient} icon={result.place.icon} size={20} />
    ) : result.plugin !== undefined ? (
      <MatchCover hostClient={hostClient} plugin={result.plugin} />
    ) : app !== undefined && app.target.kind === "app" ? (
      <MacAppIcon
        app={app.target.app}
        hostClient={hostClient}
        machineId={app.machineId}
        size={26}
      />
    ) : (
      <Symbol name={matchGlyph[result.kind]} size={16} tint={color.textSoft} />
    );
  return (
    <Pressable
      accessibilityLabel={[result.title, result.detail, result.label]
        .filter((part) => part !== null && part !== "")
        .join(", ")}
      accessibilityRole="button"
      accessibilityState={{ busy: props.opening, disabled }}
      disabled={disabled}
      onPress={() => props.onChoose(result)}
      style={({ pressed }) => [
        styles.match,
        !props.first && styles.matchSeparated,
        pressed && styles.matchPressed,
      ]}
    >
      <View style={[styles.matchMark, disabled && styles.dimmed]}>{mark}</View>
      <View style={styles.words}>
        <AppText numberOfLines={1} role="secondaryMedium" tone={disabled ? "muted" : "default"}>
          {result.title}
        </AppText>
        {result.detail === null ? null : (
          <AppText numberOfLines={1} role="caption" tone="muted">
            {result.detail}
          </AppText>
        )}
      </View>
      {props.opening ? (
        <ActivityIndicator color={color.muted} />
      ) : (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.matchTag}
          tone={disabled ? "muted" : "ember"}
        >
          {result.label}
        </AppText>
      )}
    </Pressable>
  );
}

/** The person's own app in a match row: its face, small. */
function MatchCover(props: {
  readonly hostClient: HostClient;
  readonly plugin: PluginSummaryView;
}): ReactNode {
  const { cover } = useOwnApp(props.hostClient, props.plugin);
  return <AppCoverMark cover={cover} glyph={16} radius={radius.sm} size={32} />;
}

const styles = StyleSheet.create({
  asking: { backgroundColor: color.amber, borderRadius: 3, height: 6, width: 6 },
  away: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingHorizontal: libraryInset,
  },
  centred: { textAlign: "center" },
  computers: { gap: space[24] },
  dimmed: { opacity: 0.45 },
  disc: { alignItems: "center", borderRadius: 9, height: 18, justifyContent: "center", width: 18 },
  discText: { color: color.inkOnEmber, fontSize: 10, fontWeight: "700", lineHeight: 13 },
  empty: { alignItems: "center", paddingHorizontal: space[16], paddingVertical: space[32] },
  flex: { flex: 1, minWidth: 0 },
  foot: {
    bottom: 0,
    gap: space[4],
    left: 0,
    paddingBottom: space[12],
    paddingHorizontal: sheetEdge,
    paddingTop: space[8],
    position: "absolute",
    right: 0,
  },
  footLine: { paddingHorizontal: libraryInset },
  guestDisc: { backgroundColor: color.surfaceRaised },
  match: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[8],
    paddingHorizontal: space[12],
    paddingVertical: space[8],
  },
  matchMark: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.sm,
    height: 32,
    justifyContent: "center",
    overflow: "hidden",
    width: 32,
  },
  matchPressed: { backgroundColor: color.surfacePressed },
  matchSeparated: { borderColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
  matchTag: { flexShrink: 0, maxWidth: "40%" },
  matches: {
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  omniInput: { ...type.body, color: color.text, flex: 1, minWidth: 0, paddingVertical: 0 },
  omnibox: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[10],
    height: 50,
    paddingHorizontal: libraryInset,
  },
  // Shelves stand 32 apart; the first starts just under the sheet's bar.
  page: { gap: space[32], paddingHorizontal: sheetEdge, paddingTop: space[12] },
  panel: { paddingTop: space[12] },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
  shrink: { flexShrink: 1 },
  // Its words start where the field's own words do.
  with: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    minHeight: touchTarget,
    paddingHorizontal: libraryInset,
  },
  withMenu: { alignSelf: "flex-start" },
  withName: { flexShrink: 1, fontWeight: "600" },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
