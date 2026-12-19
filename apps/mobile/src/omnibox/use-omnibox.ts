import {
  workspaceBrowsers,
  browserCapabilities,
  everyProfile,
  machineSelfRunnerId,
  newTabProfiles,
  newTabTarget,
  pageOpenTarget,
  profileAwayWords,
  sameIdentity,
  startPageChoice,
  availableBrowserChoice,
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
import { orderDevices } from "@opensteer/client/computers";
import { browserPoolRefusalWords } from "@opensteer/client/feedback";
import { computerReasonWords } from "@opensteer/client/integrations";
import {
  useHostSelector,
  useHostSelectorWhen,
  usePlaceList,
  useStartPagePlugins,
} from "@opensteer/client/react";
import type { ClientReadState } from "@opensteer/client/reads";
import { DeviceIdSchema, type DeviceId, type TabId, type TabTarget } from "@opensteer/core";
import type { ApprovedComputerApp, PluginSummaryView } from "@opensteer/protocol";
import * as Haptics from "expo-haptics";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { withOpeningViewport } from "../browser/browser-viewport.js";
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

/** A saved profile has its own home. Guest is scoped to the opener's computer. */
export type NewTabBrowser = { readonly profileId: string } | { readonly computerId: DeviceId };

function initialChoice(
  hostClient: HostClient,
  guest: boolean,
  browser: NewTabBrowser | undefined,
): BrowserIdentityChoice {
  if (browser)
    return "profileId" in browser
      ? { kind: "profile", profileId: browser.profileId }
      : { kind: "guest" };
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
  options: {
    readonly guest?: boolean;
    readonly active: boolean;
    readonly browser?: NewTabBrowser | undefined;
  },
): {
  readonly choice: BrowserIdentityChoice;
  readonly pick: (identity: BrowserIdentityChoice) => void;
} {
  const guest = options.guest === true;
  const [held, setHeld] = useState(() => ({
    active: options.active,
    choice: initialChoice(hostClient, guest, options.browser),
    guest,
    hostClient,
  }));
  if (held.hostClient !== hostClient || held.guest !== guest || (options.active && !held.active)) {
    setHeld({
      active: options.active,
      choice: initialChoice(hostClient, guest, options.browser),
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
  readonly guest: { readonly url: string; readonly typed: boolean } | null;
  readonly key: string;
  readonly name: string;
  readonly machineId: string | null;
  readonly phone: boolean;
  readonly token: number;
}

export interface GuestPicker {
  readonly computers: readonly HostSnapshot["machines"][number][];
  readonly choose: (computerId: string) => void;
  readonly dismiss: () => void;
}

const cancelledOpen = Symbol("cancelled-open");

export interface TabOpener {
  readonly dismiss: () => void;
  readonly guestPicker: GuestPicker | null;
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
  readonly openUrl: (
    identity: BrowserIdentityChoice,
    url: string,
    key: string,
    typed?: boolean,
  ) => void;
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
  readonly guestComputerId?: DeviceId | undefined;
  readonly viewport?: { width: number; height: number } | undefined;
  readonly choice: BrowserIdentityChoice;
  readonly hostClient: HostClient;
  readonly index: Pick<StartPageIndex, "profiles">;
  readonly isCurrent: () => boolean;
  readonly onShow: (tabId: TabId) => void;
  readonly sources: Pick<
    StartPageSources,
    "browserProfileHomes" | "browsing" | "hereId" | "machines" | "localRunner" | "snapshot"
  >;
  /** The query and identity the person is still editing. */
  readonly scope: string;
}): TabOpener {
  const { actionKey, choice, hostClient, index, isCurrent, onShow, scope, sources } = config;
  const [opening, setOpening] = useState<Opening | null>(null);
  const [unavailable, setUnavailable] = useState<ActionLineValue | null>(null);
  const warnings = useRef(0);
  const generationRef = useRef(0);
  const activeTokenRef = useRef<number | null>(null);
  const cancelListeners = useRef(new Set<() => void>());
  const latestIsCurrentRef = useRef(isCurrent);
  const latestOnShowRef = useRef(onShow);
  const lastScope = useRef(scope);
  useEffect(() => {
    latestIsCurrentRef.current = isCurrent;
    latestOnShowRef.current = onShow;
  }, [isCurrent, onShow]);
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
      readonly typed: boolean;
    },
    void
  >(hostClient, actionKey, {
    label: "open it",
    done: "opened",
    happened: "it opened",
    execute: async ({ input, token, typed }) => {
      if (token !== generationRef.current || !latestIsCurrentRef.current()) return;
      const resolved =
        typeof input === "function"
          ? await raceCancellation(Promise.resolve().then(input), token)
          : input;
      if (resolved === cancelledOpen || resolved === null) return;
      if (token !== generationRef.current || !latestIsCurrentRef.current()) return;
      const target = withOpeningViewport(resolved, config.viewport);
      const local = openOnPhone(hostClient, target);
      if (local) {
        latestOnShowRef.current(local.tabId);
        await raceCancellation(local.opened, token);
        return;
      }
      preconnectRemotePageMedia(hostClient, target, {
        localMachineId: hereIdRef.current,
      });
      const tab = await raceCancellation(
        typed
          ? workspaceBrowsers(hostClient).forTarget(target).openTab(target, { typed })
          : workspaceBrowsers(hostClient).forTarget(target).openTab(target),
        token,
      );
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
      page?: { readonly typed: boolean; readonly guestUrl?: string | undefined },
    ) => {
      if (activeTokenRef.current !== null) return;
      const token = ++generationRef.current;
      activeTokenRef.current = token;
      const guest = page?.guestUrl ? { url: page.guestUrl, typed: page.typed } : null;
      setOpening({ guest, key, machineId, name, phone, token });
      setUnavailable(null);
      try {
        await opener.run({ input, token, typed: page?.typed === true });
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
  // A reply can still add the requested tab on the Host. Once the person edits
  // the address or profile it must never take over their field, even briefly.
  useLayoutEffect(() => {
    if (lastScope.current === scope) return;
    lastScope.current = scope;
    if (opening || unavailable) dismiss();
  }, [dismiss, opening, scope, unavailable]);
  const warnUnavailable = useCallback((message?: string | null) => {
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    if (message) {
      setUnavailable({
        haptic: null,
        key: `unavailable:${++warnings.current}`,
        text: message,
        tone: "muted",
      });
    }
  }, []);
  const openUrl = useCallback(
    (identity: BrowserIdentityChoice, url: string, key: string, typed = false) => {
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
          const guestComputer = config.guestComputerId ?? sources.localRunner;
          if (guestComputer && identity.kind === "guest")
            return {
              kind: "page",
              guest: true,
              computerId: DeviceIdSchema.parse(guestComputer),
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
        { typed, guestUrl: identity.kind === "guest" ? url : undefined },
      );
    },
    [
      choice,
      config.guestComputerId,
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
  // Only the Host knows whether Guest already has a default. If it needs a choice,
  // offer live, available placements for this request and keep the original address.
  const ambiguous =
    opener.state.outcome?.kind === "rejected" &&
    opener.state.issue?.reason === "browser-placement-ambiguous" &&
    opening?.guest
      ? opening.guest
      : null;
  const guestPicker = useMemo((): GuestPicker | null => {
    if (!ambiguous || !opening) return null;
    const available = new Set(
      sources.snapshot.browserPlacements
        .filter((place) => place.available && browserCapabilities(place).guest)
        .map((p) => p.runnerId),
    );
    const computers = orderDevices(
      sources.machines.filter((machine) => {
        const runnerId = machineSelfRunnerId(machine);
        return runnerId !== null && available.has(runnerId);
      }),
      sources.hereId,
    );
    return {
      computers,
      dismiss,
      choose: (computerId) => {
        if (opening.token !== generationRef.current) return;
        void openResolvedTarget(
          () => ({
            kind: "page",
            guest: true,
            computerId: DeviceIdSchema.parse(computerId),
            url: ambiguous.url,
          }),
          opening.key,
          opening.name,
          computerId,
          false,
          { typed: ambiguous.typed },
        );
      },
    };
  }, [
    ambiguous,
    dismiss,
    opening,
    openResolvedTarget,
    sources.hereId,
    sources.machines,
    sources.snapshot.browserPlacements,
  ]);
  const line = useMemo((): ActionLineValue | null => {
    if (ambiguous) return null;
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
    return opener.line ?? unavailable;
  }, [ambiguous, opener.line, opener.state, opening, sources.machines, unavailable]);
  const openingKey = opener.running && opening !== null ? opening.key : null;
  return {
    dismiss,
    guestPicker,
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
  readonly guestPicker: GuestPicker | null;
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
  readonly showResults: boolean;
}

/**
 * Shared omnibox controller backing both New tab and the Tabs bottom bar. Reads, history
 * subscription, indexing and ranking run strictly while `active` is true.
 */
export function useOmnibox(config: {
  readonly actionKey: string;
  readonly browser?: NewTabBrowser | undefined;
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
  const { choice: selectedChoice, pick } = useBrowseChoice(hostClient, {
    active,
    guest: guest === true,
    browser: config.browser,
  });
  const choice = useMemo(
    () => availableBrowserChoice(selectedChoice, sources.snapshot.browserPlacements),
    [selectedChoice, sources.snapshot.browserPlacements],
  );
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
    guestComputerId:
      config.browser && "computerId" in config.browser ? config.browser.computerId : undefined,
    actionKey,
    choice,
    hostClient,
    index,
    isCurrent,
    onShow,
    sources,
    scope: `${choiceKey}\0${query}`,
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
        opener.openUrl(action.target.identity, action.url, result.key, result.kind === "address");
      else opener.openUrl(action.target.identity, webSearchUrl(action.query), result.key);
    },
    [onShow, opener],
  );
  const submit = useCallback(() => {
    if (opener.openingKey !== null || opener.guestPicker || !typing) return;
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
    guestPicker: opener.guestPicker,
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
    // Don't draw or announce an empty state before the first ranking has run.
    // Return always uses the live query, even during this deferred render.
    showResults: opener.guestPicker !== null || (typing && deferredTyping),
  };
}
