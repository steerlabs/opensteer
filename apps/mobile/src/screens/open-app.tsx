import {
  everyProfile,
  newTabProfiles,
  newTabTarget,
  normalizeNavigationInput,
  pageOpenTarget,
  sameIdentity,
  siteItemName,
  startPageChoice,
  startPageIndex,
  startPageLibrary,
  startPagePinLimitReason,
  startPageRecentRows,
  startPageProfile,
  startPageResults,
  type BrowserIdentityChoice,
  type HostClient,
  type HostSnapshot,
  type StartPageItem,
  type StartPageProfileChoice,
  type StartPageResult,
  webSearchUrl,
} from "@opensteer/client/host";
import { browserPoolRefusalWords } from "@opensteer/client/feedback";
import { computerNotReadyStatus, computerReasonWords } from "@opensteer/client/integrations";
import {
  useHostSelector,
  usePlaceList,
  useStartPagePins,
  useStartPagePlace,
  useStartPagePlugins,
} from "@opensteer/client/react";
import { DeviceIdSchema, type TabId, type TabTarget } from "@opensteer/core";
import type { ApprovedComputerApp, OwnerWindowInfo } from "@opensteer/protocol";
import {
  CommonActions,
  StackActions,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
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
import { openOnPhone, useLocalBrowserRunner } from "../browser/local-tabs.js";
import { ToolbarLeave } from "../browser/place-bar.js";
import { tabRoute } from "../browser/surface-route.js";
import { Toolbar, ToolbarButton, ToolbarCapsule } from "../browser/toolbar.js";
import { useVoiceAction } from "../voice/use-voice-action.js";
import { MacAppIcon } from "../computers/app-mark.js";
import { useHereDeviceId } from "../computers/here-device.js";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { NativeMenu } from "../thread/composer-menu.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { EdgeFade } from "../ui/edge-fade.js";
import { readLine, useScreenAction, useScreenRead } from "../ui/client-feedback.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { appear } from "../ui/motion.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText } from "../ui/primitives.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import {
  LibraryTile,
  ShelfHeading,
  SiteArt,
  TileGrid,
  libraryInset,
  tileMetrics,
  type TileMenuEntry,
} from "./new-tab-library.js";
import { NewTabPlaces } from "./new-tab-places.js";
import { OwnAppMark, ownAppsFilter } from "./own-apps.js";

export type OpenAppScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly guest?: boolean;
}>;

/**
 * New tab: a page of its own, as a phone browser's is, with the bar a tab has at its foot, where a
 * thumb is — Back, then one field for websites, apps and devices where a tab's address stands —
 * and the profile sites open with just above it. Over it, what the person pinned, Recent across
 * every kind, then the places the rest live — their own apps, each computer, their phones — as a
 * line of chips over what the chosen one holds. A site, an app and a phone are the same tile.
 * Typing replaces them with what matches. A choice opens as a tab in the one list, which takes
 * this page's place; the Host reuses a window's or phone's one tab, so nothing opens twice.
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
const selectProfilesLoaded = (snapshot: HostSnapshot) =>
  snapshot.loadedResources.includes("browser-profile");
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectHomes = (snapshot: HostSnapshot) => snapshot.browserProfileHomes;
const selectBrowsing = (snapshot: HostSnapshot) => snapshot.browserAvailable;
const selectRemoved = (snapshot: HostSnapshot) => snapshot.removedDevices ?? noRemovedDevices;

const noRemovedDevices: readonly { readonly id: string }[] = [];

/** How far above the foot the page fades into its ground. */
const footFade = space[24];

/** The page's side margins: the stage the tiles are laid in. */
const pageEdge = space[16];

function OpenApp(props: {
  readonly deploymentId: string;
  readonly guest: boolean;
  readonly hostClient: HostClient;
}) {
  const { deploymentId, hostClient } = props;
  const voice = useVoiceAction();
  const navigation = useNavigation();
  const insets = useContentInsets();
  const keyboardVisible = useKeyboardVisible();
  const window = useWindowDimensions();
  const machines = useHostSelector(hostClient, selectMachines);
  const browserProfiles = useHostSelector(hostClient, selectProfiles);
  const browserProfileHomes = useHostSelector(hostClient, selectHomes);
  const localRunner = useLocalBrowserRunner(hostClient);
  const browsing = useHostSelector(hostClient, selectBrowsing) || localRunner !== null;
  const connection = useHostSelector(hostClient, selectConnection);
  const currentDeploymentId = useHostSelector(hostClient, selectDeploymentId);
  const userId = useHostSelector(hostClient, selectUserId);
  const machinesLoaded = useHostSelector(hostClient, selectMachinesLoaded);
  const profilesLoaded = useHostSelector(hostClient, selectProfilesLoaded);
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
  // The person's own apps, read while New tab is open; each opens its page as a tab.
  const { plugins, fresh: pluginsFresh } = useStartPagePlugins(hostClient, ownAppsFilter, {
    connected,
    deploymentId: scopeDeploymentId,
    userId,
  });
  const removedDevicesFresh = scoped && machinesLoaded;
  const profilesFresh = scoped && profilesLoaded;
  const removedDevices = useHostSelector(hostClient, selectRemoved);
  const places = usePlaceList(hostClient);
  const [windows, setWindows] = useState<Windows>(new Map());
  const [opening, setOpening] = useState<Opening | null>(null);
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
  const catalog = useMemo(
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

  // Local profiles and Guest stay usable even while this phone is absent from the Host's
  // online placements. Other devices retain the Host's exact availability.
  const index = useMemo(() => {
    if (!localRunner) return catalog;
    return {
      ...catalog,
      profiles: catalog.profiles.map((profile) => {
        const { identity } = profile;
        return identity.kind === "guest" ||
          browserProfiles.some(
            (item) => item.id === identity.profileId && item.homeRunnerId === localRunner,
          )
          ? { ...profile, available: true, away: null }
          : profile;
      }),
    };
  }, [browserProfiles, catalog, localRunner]);

  // Every profile the Host lists, and Guest: this device's first.
  const profiles = useMemo(
    () => (browsing ? newTabProfiles(snapshot, index.profiles, hereId) : []),
    [browsing, hereId, index.profiles, snapshot],
  );
  const selected =
    profiles.find((profile) => sameIdentity(profile.identity, choice)) ?? profiles[0] ?? null;

  // The person's history across every profile, whichever one typing opens with: read while this
  // page is open, and redrawn as it arrives.
  const history = hostClient.browserHistory;
  const revision = useSyncExternalStore(
    history.subscribe,
    history.getRevision,
    history.getRevision,
  );
  useEffect(() => {
    if (browsing) void history.load(everyProfile);
  }, [browsing, history]);
  const library = useMemo(
    () =>
      startPageLibrary({
        choice,
        // Without a browser to open them in, sites are left out of the shelves.
        history: browsing ? history.entries(everyProfile) : [],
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
      profilesFresh,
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
  const { place, choose: choosePlace } = useStartPagePlace(hostClient, library.places);
  const results = useMemo(
    () =>
      typing
        ? startPageResults(index, {
            choice,
            history: history.entries(everyProfile),
            includeApps: true,
            query,
          })
        : [],
    // Each history change may bring new matches.
    [choice, history, index, query, revision, typing],
  );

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
        settled.forEach((outcome, index) => {
          const app = apps[index]!;
          next.set(app.connectionId, outcome.status === "fulfilled" ? outcome.value : null);
        });
        return next;
      });
    });
    return () => {
      current = false;
    };
  }, [loadAppWindows, readyAppsKey]);

  const stillHere = useCallback(
    () =>
      mounted.current &&
      navigation.isFocused() &&
      hostClient.getSnapshot().deploymentId === deploymentId,
    [deploymentId, hostClient, navigation],
  );
  /**
   * The chosen tab takes this page's place, fading in where it stood, as a phone browser's new tab
   * becomes the page typed into it. Over a tab, that tab's screen shows it, as choosing in its Tabs
   * does, so a tab is never stacked on a tab; anywhere else it replaces this page.
   */
  const show = useCallback(
    (tabId: TabId) => {
      const state = navigation.getState();
      const under = state?.routes[state.index - 1];
      if (under?.name === "WorkspaceBrowser") {
        navigation.setOptions({ animation: "fade" });
        navigation.dispatch({
          ...CommonActions.setParams({ editAddress: false, popup: false, tabId }),
          source: under.key,
        });
        navigation.goBack();
        return;
      }
      navigation.dispatch(
        StackActions.replace("WorkspaceBrowser", {
          ...tabRoute(deploymentId, tabId),
          arrival: "new-tab",
        }),
      );
    },
    [deploymentId, navigation],
  );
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
  // Opening makes a tab; a lost answer may have made one, which the tab list then shows.
  const opener = useScreenAction<TabTarget | (() => Promise<TabTarget | null>), void>(
    hostClient,
    "open-app-sheet",
    {
      label: "open it",
      done: "opened",
      happened: "it opened",
      execute: async (input) => {
        const target = typeof input === "function" ? await input() : input;
        if (target === null) return;
        const tab = await hostClient.openTab(target);
        if (stillHere()) show(tab.tabId);
      },
    },
  );
  const openingRef = useRef(false);
  /** Resolves and opens a target as a tab, serialized so double-taps cannot race. */
  const openResolvedTarget = useCallback(
    async (
      input: TabTarget | (() => Promise<TabTarget | null>),
      key: string,
      name: string,
      machineId: string | null,
      phone: boolean,
    ) => {
      if (openingRef.current) return;
      openingRef.current = true;
      setOpening({ key, machineId, name, phone });
      setPinRefusal(null);
      try {
        await opener.run(input);
      } finally {
        openingRef.current = false;
      }
    },
    [opener],
  );
  /** Opens the target as a tab and shows it, unless the person left meanwhile. */
  const openTarget = useCallback(
    (target: TabTarget, key: string, name: string, phone: boolean) => {
      const machineId = "computerId" in target ? target.computerId : null;
      return openResolvedTarget(target, key, name, machineId ?? null, phone);
    },
    [openResolvedTarget],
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

  /**
   * A site or a search, where a new tab of `identity` opens: a site from Recent or history in the
   * profile it was visited in, anything typed with the chosen profile, which is kept for next time.
   */
  const openUrl = useCallback(
    (identity: BrowserIdentityChoice, url: string, key: string) => {
      if (!browsing || !startPageProfile(index, identity).available) return;
      hostClient.browserPreferences.lastBrowsingChoice = choice;
      const target: TabTarget =
        localRunner && identity.kind === "guest"
          ? { kind: "page", guest: true, computerId: DeviceIdSchema.parse(localRunner), url }
          : pageOpenTarget(
              newTabTarget({ browserProfileHomes, machines }, identity, hereId),
              url,
              machines,
            );
      if (openingRef.current || !stillHere()) return;
      const local = openOnPhone(hostClient, target, {
        viewport: { width: Math.round(window.width), height: Math.round(window.height) },
      });
      if (local) {
        openingRef.current = true;
        show(local.tabId);
        void local.opened
          .catch(() => {
            if (mounted.current)
              setPinRefusal({
                key: String(++refusals.current),
                text: "Couldn’t open this page. Try again.",
                tone: "danger",
                haptic: "error",
              });
          })
          .finally(() => {
            openingRef.current = false;
          });
        return;
      }
      void openTarget(target, key, "The new tab", false);
    },
    [
      browserProfileHomes,
      browsing,
      choice,
      hereId,
      hostClient,
      index,
      machines,
      openTarget,
      localRunner,
      show,
      stillHere,
      window.width,
      window.height,
    ],
  );
  const submit = useCallback(() => {
    if (openingKey !== null || !typing) return;
    // What is typed opens as a site where it reads as an address, else as a search.
    const url = normalizeNavigationInput(query);
    if (url !== null) openUrl(choice, url, "address");
  }, [choice, openUrl, openingKey, query, typing]);
  const choose = useCallback(
    (result: StartPageResult) => {
      if (!result.available || result.notReady !== undefined || openingKey !== null) return;
      const { action } = result;
      if (action.kind === "switch-to-place") show(action.placeKey as TabId);
      else if (action.kind === "open-tab")
        void openTarget(action.target, result.key, result.title, result.kind === "phone");
      else if (action.kind === "open-url") openUrl(action.target.identity, action.url, result.key);
      else openUrl(action.target.identity, webSearchUrl(action.query), result.key);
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
          else choose(result);
          return;
        }
        const computerApp = app as ApprovedComputerApp & { target: { kind: "app" } };
        const fallbackTarget = result.action.target;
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
    items.map((_, index) => {
      const start = index - (index % metrics.columns);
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
                    {library.pinned.map((item, index) =>
                      tileFor(item, item.provenance, pinnedWhere[index]!),
                    )}
                  </TileGrid>
                </View>
              )}
              {recent.length === 0 ? null : (
                <View testID="new-tab-section:recent">
                  <ShelfHeading>Recent</ShelfHeading>
                  <TileGrid metrics={metrics}>
                    {recent.map((item, index) =>
                      tileFor(item, item.provenance, recentWhere[index]!),
                    )}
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
        {/* The foot stands on the page's own ground, so tiles scroll under it and out of sight;
            a short fade above it says the page goes on. Its bar is a tab's, where a tab's is, so
            the field is where the chosen tab's address then stands. */}
        <View
          onLayout={measureFoot}
          style={[styles.foot, { paddingBottom: keyboardVisible ? 0 : insets.bottom }]}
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
            <View style={styles.overField}>
              <BrowseWith onPick={pick} profiles={profiles} selected={selected} />
            </View>
          )}
          <Toolbar edge="bottom" testID="new-tab-bar">
            <ToolbarLeave ownRow />
            <ToolbarCapsule style={styles.grow}>
              <View style={styles.fieldGlyph}>
                {openingKey === "address" ? (
                  <ActivityIndicator color={color.muted} size="small" />
                ) : (
                  <Symbol name="magnifyingglass" size={15} tint={color.muted} weight="medium" />
                )}
              </View>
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
                // What is drawn is as short as a browser's own, so it is never cut off beside
                // Back and Voice; a screen reader hears everything the field finds.
                placeholder={
                  width < 343 * window.fontScale
                    ? "Search"
                    : browsing
                      ? "Search or enter website"
                      : prompt
                }
                placeholderTextColor={color.muted}
                returnKeyType="go"
                selectionColor={color.ember}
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
        <View style={styles.profile}>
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
  const history = hostClient.browserHistory;
  const disabled = !result.available || result.notReady !== undefined;
  const app = result.app;
  const mark =
    result.place !== undefined ? (
      <PlaceMark hostClient={hostClient} icon={result.place.icon} size={20} />
    ) : result.plugin !== undefined ? (
      <OwnAppMark hostClient={hostClient} plugin={result.plugin} size={32} />
    ) : app !== undefined && app.target.kind === "app" ? (
      <MacAppIcon
        app={app.target.app}
        hostClient={hostClient}
        iconPng={app.iconPng}
        machineId={app.machineId}
        size={32}
        fitArtwork
      />
    ) : result.historyUrl ? (
      <SiteArt
        compact
        favicon={history.icon(history.iconRef(result.historyProfileId ?? null, result.historyUrl))}
        name={siteItemName(result.historyUrl)}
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

const styles = StyleSheet.create({
  centred: { textAlign: "center" },
  dimmed: { opacity: 0.45 },
  disc: { alignItems: "center", borderRadius: 9, height: 18, justifyContent: "center", width: 18 },
  discText: { color: color.inkOnEmber, fontSize: 10, fontWeight: "700", lineHeight: 13 },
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
    paddingEnd: space[12],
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
  grow: { flex: 1, minWidth: 0 },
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
    height: 32,
    justifyContent: "center",
    width: 32,
  },
  matchPressed: { backgroundColor: color.surfacePressed },
  matchSeparated: { borderColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
  matchTag: { flexShrink: 0, maxWidth: "35%" },
  matches: {
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  // What stands over the bar (the profile line, a refusal) starts on the page's one edge.
  overField: { paddingHorizontal: pageEdge + libraryInset },
  // Shelves stand 28 apart; the first starts a little under the status bar, as a browser's own
  // start page does.
  page: { gap: space[28], paddingHorizontal: pageEdge, paddingTop: space[16] },
  profile: {
    ...material.quiet,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    minHeight: 32,
    paddingLeft: space[6],
    paddingRight: space[10],
  },
  screen: { backgroundColor: color.background, flex: 1 },
  with: { alignItems: "center", flexDirection: "row", gap: space[6], minHeight: touchTarget },
  withMenu: { alignSelf: "flex-start", maxWidth: "100%" },
  withName: { flexShrink: 1, fontWeight: "600" },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
