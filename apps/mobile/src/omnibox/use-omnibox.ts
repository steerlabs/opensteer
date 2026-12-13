import {
  everyProfile,
  newTabProfiles,
  newTabTarget,
  pageOpenTarget,
  profileAwayWords,
  sameIdentity,
  startPageChoice,
  startPageEnterRow,
  startPageIndex,
  startPageProfile,
  startPageResultLimit,
  startPageResults,
  webSearchUrl,
  type BrowserHistoryPage,
  type BrowserIdentityChoice,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
  type StartPageIndex,
  type StartPageIndexSnapshot,
  type StartPageProfileChoice,
  type StartPageResult,
} from "@opensteer/client/host";
import { browserPoolRefusalWords } from "@opensteer/client/feedback";
import { computerReasonWords } from "@opensteer/client/integrations";
import {
  useHostSelector,
  useHostSelectorWhen,
  usePlaceList,
  useStartPagePlugins,
} from "@opensteer/client/react";
import type { ClientReadState } from "@opensteer/client/reads";
import { DeviceIdSchema, type TabId, type TabTarget } from "@opensteer/core";
import type { ApprovedComputerApp, PluginSummaryView } from "@opensteer/protocol";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { openOnPhone, useLocalBrowserRunner } from "../browser/local-tabs.js";
import { preconnectRemotePageMedia } from "../browser/preconnect-remote-page-media.js";
import { useHereDeviceId } from "../computers/here-device.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { useScreenAction, useScreenRead } from "../ui/client-feedback.js";

/** Matches `ownAppsFilter` in `screens/own-apps.tsx`, kept free of UI-component imports. */
const ownAppsFilter = { hasPage: true } as const;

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
const selectPlacements = (snapshot: HostSnapshot) => snapshot.browserPlacements;
const selectTabsLayout = (snapshot: HostSnapshot) => snapshot.tabs.layout;
const selectBrowsing = (snapshot: HostSnapshot) => snapshot.browserAvailable;
const selectRemoved = (snapshot: HostSnapshot) => snapshot.removedDevices ?? noRemovedDevices;

const noMachines: HostSnapshot["machines"] = [];
const noBrowserProfiles: HostSnapshot["browserProfiles"] = [];
const noBrowserProfileHomes: HostSnapshot["browserProfileHomes"] = [];
const noBrowserPlacements: HostSnapshot["browserPlacements"] = [];
const emptyTabsLayout: HostSnapshot["tabs"]["layout"] = { items: [], revision: 0 };
const noRemovedDevices: readonly { readonly id: string }[] = [];
const idleConnection: HostSnapshot["connection"] = "connecting";
const emptyHistory: readonly BrowserHistoryPage[] = [];
const noProfiles: readonly StartPageProfileChoice[] = [];
const noResults: readonly StartPageResult[] = [];
const emptyIndex: StartPageIndex = {
  apps: [],
  connected: false,
  groups: [],
  places: [],
  plugins: [],
  profiles: [],
};
const noop = () => undefined;

export interface StartPageSources {
  readonly approved: ClientReadState<readonly ApprovedComputerApp[]> & {
    readonly refresh: () => void;
  };
  readonly approvedApps: readonly ApprovedComputerApp[] | null;
  readonly approvedAppsFresh: boolean;
  readonly browserProfileHomes: HostSnapshot["browserProfileHomes"];
  readonly browsing: boolean;
  readonly localRunner: string | null;
  readonly connected: boolean;
  readonly hereId: string | null;
  readonly machines: HostSnapshot["machines"];
  readonly places: readonly PlaceItem[];
  readonly plugins: readonly PluginSummaryView[];
  readonly pluginsFresh: boolean;
  readonly profilesFresh: boolean;
  readonly removedDevices: readonly { readonly id: string }[];
  readonly removedDevicesFresh: boolean;
  readonly snapshot: StartPageIndexSnapshot;
}

/**
 * Shared read sources for the omnibox and New tab. When `active` is false (Tabs at rest), only
 * `browserAvailable` is observed (shared with the resting Tabs screen) — no other resource-backed
 * host fields, approved-app reads, plugin reads, or tab-list subscriptions run.
 */
export function useStartPageSources(
  hostClient: HostClient,
  deploymentId: string,
  active: boolean,
): StartPageSources {
  const localRunner = useLocalBrowserRunner(hostClient);
  const browsing = useHostSelector(hostClient, selectBrowsing) || localRunner !== null;
  const machines = useHostSelectorWhen(hostClient, active, selectMachines, noMachines);
  const browserProfiles = useHostSelectorWhen(
    hostClient,
    active,
    selectProfiles,
    noBrowserProfiles,
  );
  const browserProfileHomes = useHostSelectorWhen(
    hostClient,
    active,
    selectHomes,
    noBrowserProfileHomes,
  );
  const browserPlacements = useHostSelectorWhen(
    hostClient,
    active,
    selectPlacements,
    noBrowserPlacements,
  );
  const tabsLayout = useHostSelectorWhen(hostClient, active, selectTabsLayout, emptyTabsLayout);
  const connection = useHostSelectorWhen(hostClient, active, selectConnection, idleConnection);
  const currentDeploymentId = useHostSelectorWhen(hostClient, active, selectDeploymentId, null);
  const userId = useHostSelectorWhen(hostClient, active, selectUserId, null);
  const machinesLoaded = useHostSelectorWhen(hostClient, active, selectMachinesLoaded, false);
  const profilesLoaded = useHostSelectorWhen(hostClient, active, selectProfilesLoaded, false);
  const removedDevices = useHostSelectorWhen(hostClient, active, selectRemoved, noRemovedDevices);
  const connected = connection === "connected";
  const scopeDeploymentId = currentDeploymentId === deploymentId ? deploymentId : null;
  const scoped = connected && scopeDeploymentId !== null && userId !== null;
  const hereId = useHereDeviceId(deploymentId);
  const approved = useScreenRead(hostClient, {
    key: "approved-computer-apps",
    label: "your apps",
    read: active ? () => hostClient.listApprovedComputerApps() : null,
    remember: "across-mounts",
  });
  const approvedApps = approved.data;
  const approvedAppsFresh =
    scoped && approved.status === "ready" && !approved.stale && !approved.refreshing;
  const { plugins, fresh: pluginsFresh } = useStartPagePlugins(hostClient, ownAppsFilter, {
    connected: connected && active,
    deploymentId: scopeDeploymentId,
    userId,
  });
  const removedDevicesFresh = scoped && machinesLoaded;
  const profilesFresh = scoped && profilesLoaded;
  const places = usePlaceList(hostClient, active);
  const snapshot = useMemo<StartPageIndexSnapshot>(
    () => ({
      browserPlacements,
      browserProfiles,
      connection,
      machines,
      tabs: { layout: tabsLayout },
    }),
    [browserPlacements, browserProfiles, connection, machines, tabsLayout],
  );
  return {
    approved,
    approvedApps,
    approvedAppsFresh,
    browserProfileHomes,
    localRunner,
    browsing,
    connected,
    hereId,
    machines,
    places,
    plugins,
    pluginsFresh,
    profilesFresh,
    removedDevices,
    removedDevicesFresh,
    snapshot,
  };
}

function initialChoice(hostClient: HostClient, guest: boolean): BrowserIdentityChoice {
  return guest
    ? { kind: "guest" }
    : startPageChoice({ lastChoice: hostClient.browserPreferences.lastBrowsingChoice });
}

/**
 * The profile sites open with. Persists picks to `lastBrowsingChoice` and re-reads preferences
 * whenever `active` turns true so an always-mounted Tabs screen sees choices made on New tab.
 */
export function useBrowseChoice(
  hostClient: HostClient,
  options: { readonly guest?: boolean; readonly active: boolean },
): {
  readonly choice: BrowserIdentityChoice;
  readonly pick: (identity: BrowserIdentityChoice) => void;
} {
  const guest = options.guest === true;
  const [held, setHeld] = useState(() => ({
    active: options.active,
    choice: initialChoice(hostClient, guest),
    guest,
    hostClient,
  }));
  if (held.hostClient !== hostClient || held.guest !== guest || (options.active && !held.active)) {
    setHeld({
      active: options.active,
      choice: initialChoice(hostClient, guest),
      guest,
      hostClient,
    });
  } else if (held.active !== options.active) {
    setHeld((current) => ({ ...current, active: options.active }));
  }
  const pick = useCallback(
    (identity: BrowserIdentityChoice) => {
      setHeld((current) => ({ ...current, choice: identity }));
      hostClient.browserPreferences.lastBrowsingChoice = identity;
    },
    [hostClient],
  );
  return { choice: held.choice, pick };
}

/**
 * Watches and loads the person's cross-profile browser history strictly while `active`. Staying
 * unsubscribed while idle prevents `BrowserHistoryClient.changed()` from triggering RPC reloads on
 * every visit.
 */
export function useHistoryWhile(
  hostClient: HostClient,
  active: boolean,
): readonly BrowserHistoryPage[] {
  const history = hostClient.browserHistory;
  const subscribe = useCallback(
    (listener: () => void) => (active ? history.subscribe(listener) : noop),
    [active, history],
  );
  const revision = useSyncExternalStore(subscribe, history.getRevision, history.getRevision);
  useEffect(() => {
    if (active) void history.load(everyProfile);
  }, [active, history]);
  return useMemo(
    () => (active ? history.entries(everyProfile) : emptyHistory),
    // `revision` updates whenever entries arrive or change while subscribed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [active, history, revision],
  );
}

/** What is opening, so its row or tile says so and a refusal can name it. */
interface Opening {
  readonly key: string;
  readonly name: string;
  readonly machineId: string | null;
  readonly phone: boolean;
  readonly token: number;
}

const cancelledOpen = Symbol("cancelled-open");

export interface TabOpener {
  readonly dismiss: () => void;
  readonly line: ActionLineValue | null;
  readonly openResolvedTarget: (
    input: TabTarget | (() => Promise<TabTarget | null> | TabTarget | null),
    key: string,
    name: string,
    machineId: string | null,
    phone: boolean,
  ) => Promise<void>;
  readonly openTarget: (
    target: TabTarget,
    key: string,
    name: string,
    phone: boolean,
  ) => Promise<void>;
  readonly openUrl: (identity: BrowserIdentityChoice, url: string, key: string) => void;
  readonly openingKey: string | null;
  readonly warnUnavailable: (message?: string | null) => void;
}

/**
 * Serialized tab opening with honest refusal copy for computer views, Cloud Computer pools,
 * away browser profiles and missing browser devices. Each attempt carries a generation token
 * invalidated on dismiss, host change, or unmount so a cancelled in-flight open can never
 * navigate or surface a stale refusal onto a newer query.
 */
export function useTabOpener(config: {
  readonly actionKey: string;
  readonly viewport?: { width: number; height: number } | undefined;
  readonly choice: BrowserIdentityChoice;
  readonly hostClient: HostClient;
  readonly index: Pick<StartPageIndex, "profiles">;
  readonly isCurrent: () => boolean;
  readonly onShow: (tabId: TabId) => void;
  readonly sources: Pick<
    StartPageSources,
    "browserProfileHomes" | "browsing" | "hereId" | "machines" | "localRunner"
  >;
  /** Scopes unavailable warnings to the identity + query that produced them. */
  readonly warningScope?: string;
}): TabOpener {
  const { actionKey, choice, hostClient, index, isCurrent, onShow, sources } = config;
  const warningScope =
    config.warningScope ?? (choice.kind === "guest" ? "guest" : `profile:${choice.profileId}`);
  const [opening, setOpening] = useState<Opening | null>(null);
  const [unavailable, setUnavailable] = useState<{
    readonly line: ActionLineValue;
    readonly scope: string;
  } | null>(null);
  const warnings = useRef(0);
  const generationRef = useRef(0);
  const activeTokenRef = useRef<number | null>(null);
  const cancelListeners = useRef(new Set<() => void>());
  const latestIsCurrentRef = useRef(isCurrent);
  const latestOnShowRef = useRef(onShow);
  const latestWarningScopeRef = useRef(warningScope);
  useEffect(() => {
    latestIsCurrentRef.current = isCurrent;
    latestOnShowRef.current = onShow;
    latestWarningScopeRef.current = warningScope;
  }, [isCurrent, onShow, warningScope]);
  const invalidatePending = useCallback(() => {
    generationRef.current += 1;
    activeTokenRef.current = null;
    const listeners = Array.from(cancelListeners.current);
    cancelListeners.current.clear();
    for (const listener of listeners) listener();
  }, []);
  useEffect(() => () => invalidatePending(), [hostClient, invalidatePending]);

  const raceCancellation = useCallback(
    <T>(promise: Promise<T>, token: number): Promise<T | typeof cancelledOpen> =>
      new Promise((resolve, reject) => {
        if (token !== generationRef.current) {
          resolve(cancelledOpen);
          return;
        }
        const cancel = () => resolve(cancelledOpen);
        cancelListeners.current.add(cancel);
        promise.then(
          (value) => {
            cancelListeners.current.delete(cancel);
            resolve(token === generationRef.current ? value : cancelledOpen);
          },
          (error) => {
            cancelListeners.current.delete(cancel);
            if (token !== generationRef.current) resolve(cancelledOpen);
            else reject(error);
          },
        );
      }),
    [],
  );

  const hereIdRef = useRef(sources.hereId);
  hereIdRef.current = sources.hereId;

  const opener = useScreenAction<
    {
      readonly input: TabTarget | (() => Promise<TabTarget | null> | TabTarget | null);
      readonly token: number;
    },
    void
  >(hostClient, actionKey, {
    label: "open it",
    done: "opened",
    happened: "it opened",
    execute: async ({ input, token }) => {
      if (token !== generationRef.current || !latestIsCurrentRef.current()) return;
      const target =
        typeof input === "function"
          ? await raceCancellation(Promise.resolve().then(input), token)
          : input;
      if (target === cancelledOpen || target === null) return;
      if (token !== generationRef.current || !latestIsCurrentRef.current()) return;
      const local = openOnPhone(
        hostClient,
        target,
        config.viewport ? { viewport: config.viewport } : {},
      );
      if (local) {
        latestOnShowRef.current(local.tabId);
        await raceCancellation(local.opened, token);
        return;
      }
      preconnectRemotePageMedia(hostClient, target, {
        localMachineId: hereIdRef.current,
      });
      const tab = await raceCancellation(hostClient.openTab(target), token);
      if (tab === cancelledOpen) return;
      if (token !== generationRef.current || !latestIsCurrentRef.current()) return;
      latestOnShowRef.current(tab.tabId);
    },
  });
  const openResolvedTarget = useCallback(
    async (
      input: TabTarget | (() => Promise<TabTarget | null> | TabTarget | null),
      key: string,
      name: string,
      machineId: string | null,
      phone: boolean,
    ) => {
      if (activeTokenRef.current !== null) return;
      const token = ++generationRef.current;
      activeTokenRef.current = token;
      setOpening({ key, machineId, name, phone, token });
      setUnavailable(null);
      try {
        await opener.run({ input, token });
      } finally {
        if (activeTokenRef.current === token) activeTokenRef.current = null;
      }
    },
    [opener],
  );
  const openTarget = useCallback(
    (target: TabTarget, key: string, name: string, phone: boolean) => {
      const machineId = "computerId" in target ? target.computerId : null;
      return openResolvedTarget(target, key, name, machineId ?? null, phone);
    },
    [openResolvedTarget],
  );
  const { dismiss: dismissOpen } = opener;
  const dismiss = useCallback(() => {
    invalidatePending();
    setOpening(null);
    setUnavailable(null);
    dismissOpen();
  }, [dismissOpen, invalidatePending]);
  const warnUnavailable = useCallback((message?: string | null) => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    if (message) {
      setUnavailable({
        line: {
          haptic: null,
          key: `unavailable:${++warnings.current}`,
          text: message,
          tone: "muted",
        },
        scope: latestWarningScopeRef.current,
      });
    }
  }, []);
  const openUrl = useCallback(
    (identity: BrowserIdentityChoice, url: string, key: string) => {
      const targetProfile = startPageProfile(index, identity);
      if (!sources.browsing || !targetProfile.available) {
        warnUnavailable(profileAwayWords(targetProfile));
        return;
      }
      hostClient.browserPreferences.lastBrowsingChoice = choice;
      // Built inside the thunk so a throw (e.g. a Runner without a browser device) becomes a
      // refusal line instead of an uncaught exception.
      void openResolvedTarget(
        () => {
          if (sources.localRunner && identity.kind === "guest")
            return {
              kind: "page",
              guest: true,
              computerId: DeviceIdSchema.parse(sources.localRunner),
              url,
            };
          const input = newTabTarget(
            { browserProfileHomes: sources.browserProfileHomes, machines: sources.machines },
            identity,
            sources.hereId,
          );
          return pageOpenTarget(input, url, sources.machines);
        },
        key,
        "The new tab",
        null,
        false,
      );
    },
    [
      choice,
      hostClient,
      index,
      openResolvedTarget,
      sources.browserProfileHomes,
      sources.localRunner,
      sources.browsing,
      sources.hereId,
      sources.machines,
      warnUnavailable,
    ],
  );
  const unavailableLine = unavailable?.scope === warningScope ? unavailable.line : null;
  const line = useMemo((): ActionLineValue | null => {
    const { outcome, issue } = opener.state;
    if (outcome?.kind === "rejected" && issue?.reason !== undefined && opening !== null) {
      const poolWords = browserPoolRefusalWords(issue.reason);
      if (poolWords) {
        return {
          haptic: "error",
          key: `rejected:${issue.reason}`,
          text: poolWords,
          tone: "danger",
        };
      }
      const machine = sources.machines.find(({ id }) => id === opening.machineId);
      return {
        haptic: "error",
        key: `rejected:${issue.reason}`,
        text: computerReasonWords(issue.reason, {
          machine: machine?.name ?? "This computer",
          phone: opening.phone,
          target: opening.name,
        }),
        tone: "danger",
      };
    }
    return opener.line ?? unavailableLine;
  }, [opener.line, opener.state, opening, sources.machines, unavailableLine]);
  const openingKey = opener.running && opening !== null ? opening.key : null;
  return {
    dismiss,
    line,
    openResolvedTarget,
    openTarget,
    openUrl,
    openingKey,
    warnUnavailable,
  };
}

export interface Omnibox {
  readonly browsing: boolean;
  readonly choice: BrowserIdentityChoice;
  readonly choose: (result: StartPageResult) => void;
  readonly dismiss: () => void;
  readonly enterRow: StartPageResult | null;
  readonly history: readonly BrowserHistoryPage[];
  readonly index: StartPageIndex;
  readonly line: ActionLineValue | null;
  readonly openResolvedTarget: TabOpener["openResolvedTarget"];
  readonly openTarget: TabOpener["openTarget"];
  readonly openUrl: TabOpener["openUrl"];
  readonly openingKey: string | null;
  readonly pick: (identity: BrowserIdentityChoice) => void;
  readonly profileId: string | null;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly results: readonly StartPageResult[];
  readonly selected: StartPageProfileChoice | null;
  readonly showBrowseWith: boolean;
  readonly sources: StartPageSources;
  readonly submit: () => void;
  readonly typing: boolean;
}

/**
 * Shared omnibox controller backing both New tab and the Tabs bottom bar. Reads, history
 * subscription, indexing and ranking run strictly while `active` is true.
 */
export function useOmnibox(config: {
  readonly actionKey: string;
  readonly viewport?: { width: number; height: number } | undefined;
  readonly active: boolean;
  readonly deploymentId: string;
  readonly guest?: boolean;
  readonly hostClient: HostClient;
  readonly isCurrent: () => boolean;
  readonly lead: "web" | "exact-tab" | "open-tab";
  readonly limit?: number;
  readonly onShow: (tabId: TabId) => void;
  readonly preferredPlaceKeys?: ReadonlySet<string> | null;
  readonly query: string;
}): Omnibox {
  const {
    actionKey,
    active,
    deploymentId,
    guest,
    hostClient,
    isCurrent,
    lead,
    limit = startPageResultLimit,
    onShow,
    preferredPlaceKeys,
    query,
  } = config;
  const sources = useStartPageSources(hostClient, deploymentId, active);
  const { choice, pick } = useBrowseChoice(hostClient, { active, guest: guest === true });
  const profileId = choice.kind === "profile" ? choice.profileId : null;
  const history = useHistoryWhile(hostClient, active && sources.browsing);
  const catalog = useMemo(
    () =>
      active
        ? startPageIndex({
            approvedApps: sources.approvedApps ?? [],
            choice,
            localMachineId: sources.hereId,
            places: sources.places,
            plugins: sources.plugins,
            snapshot: sources.snapshot,
          })
        : emptyIndex,
    [
      active,
      choice,
      sources.approvedApps,
      sources.hereId,
      sources.places,
      sources.plugins,
      sources.snapshot,
    ],
  );
  // Local pages remain available when the Host cannot see this phone's placement.
  const index = useMemo(() => {
    const { localRunner, snapshot } = sources;
    if (!active || !localRunner) return catalog;
    const localProfiles = new Set(
      snapshot.browserProfiles
        .filter((item) => item.homeRunnerId === localRunner)
        .map((item) => item.id),
    );
    return {
      ...catalog,
      profiles: catalog.profiles.map((profile) =>
        profile.identity.kind === "guest" || localProfiles.has(profile.identity.profileId)
          ? { ...profile, available: true, away: null }
          : profile,
      ),
    };
  }, [active, catalog, sources.localRunner, sources.snapshot]);
  const profiles = useMemo(
    () =>
      active && sources.browsing
        ? newTabProfiles(sources.snapshot, index.profiles, sources.hereId)
        : noProfiles,
    [active, index.profiles, sources.browsing, sources.hereId, sources.snapshot],
  );
  const selected =
    profiles.find((profile) => sameIdentity(profile.identity, choice)) ?? profiles[0] ?? null;
  const choiceKey = choice.kind === "guest" ? "guest" : `profile:${choice.profileId}`;
  const opener = useTabOpener({
    viewport: config.viewport,
    actionKey,
    choice,
    hostClient,
    index,
    isCurrent,
    onShow,
    sources,
    warningScope: `${choiceKey}\0${query}`,
  });
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && !active) opener.dismiss();
    wasActive.current = active;
  }, [active, opener]);
  const typing = query.trim() !== "";
  const deferredQuery = useDeferredValue(query);
  const deferredTyping = deferredQuery.trim() !== "";
  const results = useMemo(
    () =>
      active && deferredTyping
        ? startPageResults(index, {
            choice,
            history,
            includeApps: true,
            includeWeb: sources.browsing,
            lead,
            limit,
            preferredPlaceKeys: preferredPlaceKeys ?? null,
            query: deferredQuery,
          })
        : noResults,
    [
      active,
      choice,
      deferredQuery,
      deferredTyping,
      history,
      index,
      lead,
      limit,
      preferredPlaceKeys,
      sources.browsing,
    ],
  );
  const enterRow = useMemo(() => startPageEnterRow(results), [results]);
  const choose = useCallback(
    (result: StartPageResult) => {
      if (!result.available || result.notReady !== undefined || opener.openingKey !== null) return;
      const { action } = result;
      if (action.kind === "switch-to-place") onShow(action.placeKey as TabId);
      else if (action.kind === "open-tab")
        void opener.openTarget(action.target, result.key, result.title, result.kind === "phone");
      else if (action.kind === "open-url")
        opener.openUrl(action.target.identity, action.url, result.key);
      else opener.openUrl(action.target.identity, webSearchUrl(action.query), result.key);
    },
    [onShow, opener],
  );
  const submit = useCallback(() => {
    if (opener.openingKey !== null || !typing) return;
    // Compute against the live `query` if Return arrived before the deferred render committed.
    const liveRows =
      deferredQuery === query
        ? results
        : startPageResults(index, {
            choice,
            history,
            includeApps: true,
            includeWeb: sources.browsing,
            lead,
            limit,
            preferredPlaceKeys: preferredPlaceKeys ?? null,
            query,
          });
    const target = startPageEnterRow(liveRows);
    if (target !== null) {
      choose(target);
      return;
    }
    const first = liveRows[0];
    const away =
      first && (first.kind === "address" || first.kind === "search") && selected
        ? profileAwayWords(selected)
        : null;
    opener.warnUnavailable(away);
  }, [
    choice,
    choose,
    deferredQuery,
    history,
    index,
    lead,
    limit,
    opener,
    preferredPlaceKeys,
    query,
    results,
    selected,
    sources.browsing,
    typing,
  ]);
  const showBrowseWith = typing && sources.browsing && profiles.length > 1;
  return {
    browsing: sources.browsing,
    choice,
    choose,
    dismiss: opener.dismiss,
    enterRow,
    history,
    index,
    line: opener.line,
    openResolvedTarget: opener.openResolvedTarget,
    openTarget: opener.openTarget,
    openUrl: opener.openUrl,
    openingKey: opener.openingKey,
    pick,
    profileId,
    profiles,
    results,
    selected,
    showBrowseWith,
    sources,
    submit,
    typing,
  };
}
