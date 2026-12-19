import {
  startPageLibrary,
  startPagePinLimitReason,
  startPageRecentRows,
  type HostClient,
  type StartPageItem,
} from "@opensteer/client/host";
import { computerNotReadyStatus } from "@opensteer/client/integrations";
import { useStartPagePins, useStartPagePlace } from "@opensteer/client/react";
import { DeviceIdSchema, type TabId } from "@opensteer/core";
import type { ApprovedComputerApp, OwnerWindowInfo } from "@opensteer/protocol";
import {
  CommonActions,
  StackActions,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  I18nManager,
  Platform,
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
} from "react-native";
import { KeyboardAvoidingView, KeyboardController } from "react-native-keyboard-controller";
import Animated from "react-native-reanimated";
import { useOpeningViewport } from "../browser/opening-viewport.js";
import { ToolbarLeave } from "../browser/place-bar.js";
import { selectedTabParams, tabRoute } from "../browser/surface-route.js";
import { Toolbar, ToolbarButton, ToolbarCapsule } from "../browser/toolbar.js";
import { BrowseWith, CreateLocalProfile } from "../omnibox/browse-with.js";
import { OmniboxField } from "../omnibox/omnibox-field.js";
import { omniboxAccessibilityHint } from "../omnibox/omnibox-placeholder.js";
import { OmniboxRows } from "../omnibox/omnibox-rows.js";
import { useOmnibox } from "../omnibox/use-omnibox.js";
import { color, space, touchTarget } from "../theme.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { readLine } from "../ui/client-feedback.js";
import { EdgeFade } from "../ui/edge-fade.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { appear } from "../ui/motion.js";
import { deriveComposerBottomInset, useDuoBottomBarInset } from "../ui/native-layout.js";
import { useContentInsets } from "../ui/pane.js";
import { physicalMargin } from "../ui/physical-edges.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { useVoiceAction } from "../voice/use-voice-action.js";
import {
  LibraryTile,
  ShelfHeading,
  TileGrid,
  libraryInset,
  tileMetrics,
  type TileMenuEntry,
} from "./new-tab-library.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { NewTabPlaces } from "./new-tab-places.js";

export type OpenAppRoute = {
  readonly deploymentId: string;
  /** Held + always starts in Guest, without changing the remembered choice. */
  readonly guest?: boolean;
  /** New tab from a page opens above its caller, beside the conversation that page came from. */
  readonly fromPage?: {
    readonly threadId?: string;
  };
};

export type OpenAppScreenProps = StaticScreenProps<OpenAppRoute>;

/**
 * New tab: a page of its own, as a phone browser's is, with the bar a tab has at its foot, where a
 * thumb is — Back, then one field for websites, apps and devices where a tab's address stands —
 * and the profile sites open with just above it. Over it, the Favorites the person keeps, Recent across
 * every kind, then the places the rest live — their own apps, each computer, their phones — as a
 * line of chips over what the chosen one holds. A site, an app and a phone are the same tile.
 * Typing replaces them with what matches. A choice opens as a tab in the one list, which takes
 * this page's place; the Host reuses a window's or phone's one tab, so nothing opens twice.
 */
export function OpenAppScreen(props: OpenAppScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null) return <DeploymentGate deploymentId={deploymentId} />;
  return <OpenApp {...props.route.params} hostClient={hostClient} />;
}

/** An app's windows as its Mac last said, or null while unknown or unreadable. */
type Windows = ReadonlyMap<string, readonly OwnerWindowInfo[] | null>;

/** How far above the foot the page fades into its ground. */
const footFade = space[24];

/** The page's side margins: the stage the tiles are laid in. */
const pageEdge = space[16];

function OpenApp(props: OpenAppRoute & { readonly hostClient: HostClient }) {
  const { deploymentId, hostClient, fromPage } = props;
  const voice = useVoiceAction();
  const navigation = useNavigation();
  const insets = useContentInsets();
  const keyboardVisible = useKeyboardVisible();
  const barBottom = deriveComposerBottomInset(insets.bottom, useDuoBottomBarInset());
  const window = useWindowDimensions();
  const viewport = useOpeningViewport(window, insets);
  const pins = useStartPagePins(hostClient);
  const [windows, setWindows] = useState<Windows>(new Map());
  const [query, setQuery] = useState("");
  const [stage, setStage] = useState<number | null>(null);
  const width = stage ?? window.width - insets.left - insets.right - 2 * pageEdge;
  const metrics = useMemo(() => tileMetrics(width, window.fontScale), [width, window.fontScale]);
  const measure = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.width) - 2 * pageEdge;
    setStage((current) => (current === next ? current : next));
  }, []);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const stillHere = useCallback(
    () =>
      mounted.current &&
      navigation.isFocused() &&
      hostClient.getSnapshot().deploymentId === deploymentId,
    [deploymentId, hostClient, navigation],
  );
  /**
   * The chosen tab takes this page's place, fading in where it stood, as a phone browser's new tab
   * becomes the page typed into it. The tab sheet changes the existing selection in place.
   * New tab from a page's own menu keeps that page underneath for Back.
   */
  const show = useCallback(
    (tabId: TabId) => {
      // Dismiss through the native input manager before the page takes hardware
      // focus. A React TextInput blur can be lost when the stack replaces it.
      void KeyboardController.dismiss();
      const state = navigation.getState();
      const under = state?.routes[state.index - 1];
      if (!fromPage && under?.name === "WorkspaceBrowser") {
        navigation.setOptions({ animation: "fade" });
        navigation.dispatch({
          ...CommonActions.setParams(selectedTabParams(tabId)),
          source: under.key,
        });
        navigation.goBack();
        return;
      }
      navigation.dispatch(
        StackActions.replace("WorkspaceBrowser", {
          ...tabRoute(deploymentId, tabId, fromPage?.threadId),
          arrival: "new-tab",
        }),
      );
    },
    [deploymentId, fromPage, navigation],
  );
  const omnibox = useOmnibox({
    viewport,
    actionKey: "open-app-sheet",
    active: true,
    deploymentId,
    guest: props.guest === true,
    hostClient,
    isCurrent: stillHere,
    lead: fromPage ? "web" : "exact-tab",
    onShow: show,
    query,
  });
  const {
    approved,
    approvedApps,
    approvedAppsFresh,
    browsing,
    hereId,
    machines,
    places,
    plugins,
    pluginsFresh,
    profilesFresh,
    removedDevices,
    removedDevicesFresh,
  } = omnibox.sources;
  const {
    choice,
    choose,
    dismiss: dismissOpen,
    history,
    index,
    openResolvedTarget,
    openTarget,
    openingKey,
    pick,
    profileId,
    profiles,
    results,
    selected,
    submit,
    showResults,
  } = omnibox;

  // Leaving New tab invalidates any in-flight open immediately so even blur -> refocus cannot
  // let a stale resolution replace the screen later.
  useEffect(() => navigation.addListener?.("blur", dismissOpen), [dismissOpen, navigation]);
  const rtl = I18nManager?.isRTL === true;

  const library = useMemo(
    () =>
      startPageLibrary({
        choice,
        // Without a browser to open them in, sites are left out of the shelves.
        history: browsing ? history : [],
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
          profiles: profilesFresh,
        },
        removedDevices,
      }),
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
      profilesFresh,
      removedDevices,
      removedDevicesFresh,
    ],
  );
  // A pin that is certainly gone would hold one of the places among the pins without ever being
  // drawn, where it could not be unpinned.
  const { forget: forgetPins } = pins;
  useEffect(() => {
    if (library.gone.length > 0) forgetPins(library.gone);
  }, [forgetPins, library.gone]);
  const { place, choose: choosePlace } = useStartPagePlace(hostClient, library.places);

  const recent = useMemo(
    () => library.recent.slice(0, metrics.columns * startPageRecentRows),
    [library.recent, metrics.columns],
  );
  // Ready Mac apps' windows for every visible Mac app tile — the chosen computer plus Pinned and
  // Recent — batched in one commit rather than querying every computer eagerly.
  const chosenMachineId = place?.machineId ?? null;
  const readyApps = useMemo(() => {
    const visibleConnections = new Set<string>();
    for (const item of [...library.pinned, ...recent]) {
      if (item.art.kind === "app" && item.result.available && item.result.notReady === undefined) {
        visibleConnections.add(item.art.app.connectionId);
      }
    }
    const seen = new Set<string>();
    const apps: (ApprovedComputerApp & { target: { kind: "app" } })[] = [];
    for (const group of index.groups) {
      if (group.kind !== "apps" || group.readiness !== null) continue;
      for (const app of group.items) {
        if (app.target.kind !== "app") continue;
        if (app.machineId !== chosenMachineId && !visibleConnections.has(app.connectionId))
          continue;
        if (seen.has(app.connectionId)) continue;
        seen.add(app.connectionId);
        apps.push(app as ApprovedComputerApp & { target: { kind: "app" } });
      }
    }
    return apps;
  }, [chosenMachineId, index.groups, library.pinned, recent]);
  const readyAppsKey = readyApps
    .map((app) => `${app.machineId}:${app.connectionId}:${app.target.app.bundleId}`)
    .join("\n");
  const readyAppsRef = useRef(readyApps);
  readyAppsRef.current = readyApps;
  const pendingWindowsRef = useRef(new Map<string, Promise<readonly OwnerWindowInfo[] | null>>());
  useEffect(() => {
    pendingWindowsRef.current.clear();
  }, [hostClient]);
  const loadAppWindows = useCallback(
    (app: ApprovedComputerApp & { target: { kind: "app" } }) => {
      const key = `${app.machineId}:${app.connectionId}:${app.target.app.bundleId}`;
      const existing = pendingWindowsRef.current.get(key);
      if (existing !== undefined) return existing;
      // Each window by its opaque handle, so a pick opens exactly that window.
      const request = hostClient
        .listComputerAppWindows(app.machineId, app.target.app)
        .catch(() => null)
        .finally(() => {
          if (pendingWindowsRef.current.get(key) === request) pendingWindowsRef.current.delete(key);
        });
      pendingWindowsRef.current.set(key, request);
      return request;
    },
    [hostClient],
  );
  useEffect(() => {
    const apps = readyAppsRef.current;
    if (apps.length === 0) return;
    let current = true;
    void Promise.allSettled(apps.map((app) => loadAppWindows(app))).then((settled) => {
      if (!current) return;
      setWindows((held) => {
        const next = new Map(held);
        settled.forEach((outcome, at) => {
          const app = apps[at]!;
          next.set(app.connectionId, outcome.status === "fulfilled" ? outcome.value : null);
        });
        return next;
      });
    });
    return () => {
      current = false;
    };
  }, [loadAppWindows, readyAppsKey]);

  // A computer's page and All apps open over New tab, and Back returns to it.
  const openComputer = useCallback(
    (machineId: string) =>
      navigation.dispatch(StackActions.push("SettingsDeviceDetail", { deploymentId, machineId })),
    [deploymentId, navigation],
  );
  const openAllApps = useCallback(
    () => navigation.dispatch(StackActions.push("Apps", { deploymentId })),
    [deploymentId, navigation],
  );
  // Why Pin did nothing, said at the foot where an open's refusal is; each refusal is its own.
  const [pinRefusal, setPinRefusal] = useState<ActionLineValue | null>(null);
  const refusals = useRef(0);
  const dismiss = useCallback(() => {
    setPinRefusal(null);
    dismissOpen();
  }, [dismissOpen]);
  const line = omnibox.line ?? pinRefusal;

  /** A Mac app opens its one known window, or else lets the Host bind one. */
  const openWindow = useCallback(
    (item: StartPageItem, app: ApprovedComputerApp, targetWindow: OwnerWindowInfo) => {
      setPinRefusal(null);
      void openTarget(
        {
          computerId: DeviceIdSchema.parse(app.machineId),
          kind: "window",
          windowId: targetWindow.windowId,
        },
        item.result.key,
        app.name,
        false,
      );
    },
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
      if (
        app !== null &&
        app.target.kind === "app" &&
        openingKey === null &&
        result.available &&
        result.action.kind === "open-tab"
      ) {
        const known = windows.get(app.connectionId);
        if (known !== undefined) {
          if (known?.length === 1) openWindow(item, app, known[0]!);
          else {
            setPinRefusal(null);
            choose(result);
          }
          return;
        }
        const computerApp = app as ApprovedComputerApp & { target: { kind: "app" } };
        const fallbackTarget = result.action.target;
        setPinRefusal(null);
        void openResolvedTarget(
          async () => {
            const listed = await loadAppWindows(computerApp);
            if (mounted.current) {
              setWindows((held) => {
                if (held.get(computerApp.connectionId) === listed) return held;
                const next = new Map(held);
                next.set(computerApp.connectionId, listed);
                return next;
              });
            }
            if (!stillHere()) return null;
            return listed?.length === 1
              ? {
                  computerId: DeviceIdSchema.parse(computerApp.machineId),
                  kind: "window",
                  windowId: listed[0]!.windowId,
                }
              : fallbackTarget;
          },
          result.key,
          computerApp.name,
          computerApp.machineId,
          false,
        );
        return;
      }
      setPinRefusal(null);
      choose(result);
    },
    [
      choose,
      loadAppWindows,
      openComputer,
      openResolvedTarget,
      openWindow,
      openingKey,
      stillHere,
      windows,
    ],
  );
  const menuFor = useCallback(
    (item: StartPageItem): readonly TileMenuEntry[] => {
      const pinned = pins.pinned.includes(item.key);
      const entries: TileMenuEntry[] = [
        {
          id: "pin",
          image: pinned ? "star.slash" : "star",
          // The platform menu has no line under an entry to say why it is off, so this stays
          // offered once Favorites is full and says why at the foot instead of doing nothing.
          onPress: () => {
            if (pins.canPin(item.key)) {
              setPinRefusal(null);
              pins.toggle(item.key);
            } else
              setPinRefusal({
                haptic: "warning",
                key: `pin-limit:${++refusals.current}`,
                text: startPagePinLimitReason,
                tone: "muted",
              });
          },
          title: pinned ? "Remove from Favorites" : "Add to Favorites",
        },
      ];
      const app = item.art.kind === "app" ? item.art.app : null;
      const listed = app === null ? null : (windows.get(app.connectionId) ?? null);
      if (app !== null && listed !== null && listed.length > 1 && item.result.available)
        for (const listedWindow of listed)
          entries.push({
            id: `window:${listedWindow.windowId}`,
            onPress: () => {
              if (openingKey === null) openWindow(item, app, listedWindow);
            },
            title: listedWindow.title || "Untitled window",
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
  const rowSays = (items: readonly StartPageItem[]): readonly boolean[] =>
    items.map((_, at) => {
      const start = at - (at % metrics.columns);
      return items.slice(start, start + metrics.columns).some((item) => item.provenance !== null);
    });
  const recentWhere = rowSays(recent);
  const pinnedWhere = rowSays(library.pinned);

  // The chrome at the foot: its height is the page's foot, so nothing is left under it.
  const [footHeight, setFootHeight] = useState(touchTarget + space[48]);
  const measureFoot = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height);
    setFootHeight((current) => (current === next ? current : next));
  }, []);
  const prompt = browsing ? "Search websites, apps and devices" : "Search apps and devices";

  return (
    <KeyboardAvoidingView
      automaticOffset
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      style={[styles.screen, { paddingTop: insets.top }]}
    >
      {/* Beside iPhone Duo's vertical bar the content keeps clear of the bar's column, as the bar does. */}
      <View
        onLayout={measure}
        style={[styles.flex, physicalMargin(insets.left, insets.right, rtl)]}
      >
        {showResults ? (
          <Animated.View
            entering={appear}
            style={[styles.results, { paddingBottom: footHeight + space[16] }]}
          >
            <OmniboxRows
              guestPicker={omnibox.guestPicker}
              hostClient={hostClient}
              onChoose={choose}
              opening={openingKey}
              profileId={profileId}
              results={results}
              testID="new-tab-results"
            />
          </Animated.View>
        ) : (
          <ScrollView
            contentContainerStyle={[styles.page, { paddingBottom: footHeight + space[16] }]}
            keyboardDismissMode="on-drag"
            keyboardShouldPersistTaps="handled"
            style={styles.flex}
          >
            {approvedApps === null ? (
              approved.status === "failed" ? (
                <ActionLine line={readLine(approved, approved.refresh)!} />
              ) : (
                <PlaceholderRows />
              )
            ) : (
              <>
                {library.pinned.length === 0 ? null : (
                  <View testID="new-tab-pinned">
                    <ShelfHeading>Favorites</ShelfHeading>
                    <TileGrid metrics={metrics}>
                      {library.pinned.map((item, at) =>
                        tileFor(item, item.provenance, pinnedWhere[at]!),
                      )}
                    </TileGrid>
                  </View>
                )}
                {recent.length === 0 ? null : (
                  <View testID="new-tab-section:recent">
                    <ShelfHeading>Recent</ShelfHeading>
                    <TileGrid metrics={metrics}>
                      {recent.map((item, at) => tileFor(item, item.provenance, recentWhere[at]!))}
                    </TileGrid>
                  </View>
                )}
                {place === null ? null : (
                  <NewTabPlaces
                    chosen={place}
                    edge={pageEdge}
                    metrics={metrics}
                    onAllApps={openAllApps}
                    onChoose={choosePlace}
                    onComputer={openComputer}
                    places={library.places}
                    renderItem={tileFor}
                  />
                )}
                {library.pinned.length === 0 && recent.length === 0 && place === null ? (
                  <View style={styles.empty}>
                    <AppText role="secondary" style={styles.centred} tone="muted">
                      {browsing
                        ? "Type a website or a search below."
                        : "On your Mac, choose the apps Opensteer may use. They appear here to open from your phone."}
                    </AppText>
                  </View>
                ) : null}
              </>
            )}
          </ScrollView>
        )}
        {/* The foot stands on the page's own ground, so tiles scroll under it and out of sight;
            a short fade above it says the page goes on. Its bar is a tab's, where a tab's is, so
            the field is where the chosen tab's address then stands. */}
        <View
          onLayout={measureFoot}
          style={[styles.foot, { paddingBottom: keyboardVisible ? 0 : barBottom }]}
        >
          <View pointerEvents="none" style={styles.footFade}>
            <EdgeFade edge="bottom" height={footFade} tint={color.background} />
          </View>
          {line !== null ? (
            <View style={styles.overField}>
              <ActionLine line={line} onDismiss={dismiss} />
            </View>
          ) : null}
          {selected === null ? null : (
            <View style={[styles.overField, styles.browseWith]}>
              <BrowseWith
                localProfile={omnibox.localProfile}
                onPick={pick}
                profiles={profiles}
                selected={selected}
              />
              {query === "" && props.guest !== true ? (
                <CreateLocalProfile localProfile={omnibox.localProfile} />
              ) : null}
            </View>
          )}
          <Toolbar edge="bottom" testID="new-tab-bar">
            <ToolbarLeave ownRow />
            <ToolbarCapsule style={styles.field}>
              <View style={styles.fieldGlyph}>
                <Symbol name="magnifyingglass" size={15} tint={color.muted} weight="medium" />
              </View>
              <OmniboxField
                autoFocus
                accessibilityHint={omniboxAccessibilityHint}
                accessibilityLabel={prompt}
                loading={showResults && openingKey !== null}
                onChangeText={setQuery}
                onSubmitEditing={submit}
                // What is drawn is as short as a browser's own, so it is never cut off beside
                // Back and Voice; a screen reader hears everything the field finds.
                placeholder={
                  width < 343 * window.fontScale
                    ? "Search"
                    : browsing
                      ? "Search or enter website"
                      : prompt
                }
                style={styles.fieldInput}
                testID="new-tab-field"
                value={query}
              />
            </ToolbarCapsule>
            {voice ? (
              <ToolbarButton label={voice.label} onPress={voice.onPress} symbol={voice.icon} />
            ) : null}
          </Toolbar>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  browseWith: {
    alignItems: "center",
    columnGap: space[14],
    flexDirection: "row",
    flexWrap: "wrap",
  },
  centred: { textAlign: "center" },
  empty: { alignItems: "center", paddingHorizontal: space[16], paddingVertical: space[32] },
  flex: { flex: 1, minWidth: 0 },
  // The field as a tab's address field is, glyph and words alike.
  fieldGlyph: { paddingEnd: space[8], paddingStart: space[14] },
  fieldInput: {
    alignSelf: "stretch",
    color: color.text,
    flex: 1,
    fontSize: 16,
    minWidth: 0,
  },
  foot: {
    backgroundColor: color.background,
    bottom: 0,
    left: 0,
    paddingTop: space[4],
    position: "absolute",
    right: 0,
  },
  footFade: { height: footFade, left: 0, position: "absolute", right: 0, top: -footFade },
  field: { flex: 1, minWidth: 0, paddingEnd: space[14] },
  // What stands over the bar (the profile line, a refusal) starts on the page's one edge.
  overField: { paddingHorizontal: pageEdge + libraryInset },
  // Shelves stand 28 apart; the first starts a little under the status bar, as a browser's own
  // start page does.
  page: { gap: space[28], paddingHorizontal: pageEdge, paddingTop: space[16] },
  results: {
    flex: 1,
    justifyContent: "flex-end",
    paddingHorizontal: pageEdge,
    paddingTop: space[8],
  },
  screen: { backgroundColor: color.background, flex: 1 },
});
