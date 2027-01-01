import {
  browserCapabilities,
  everyProfile,
  machineSelfRunnerId,
  openInputForIdentity,
  profileAwayWords,
  sameIdentity,
  startPageIndex,
  startPageProfile,
  startPageResults,
  webSearchUrl,
  type BrowserHistoryPage,
  type BrowserIdentityChoice,
  type HostClient,
  type HostSnapshot,
  type PlaceItem,
  type StartPageIndex,
  type StartPageProfileChoice,
  type StartPageResult,
} from "@opensteer/client/host";
import { orderDevices } from "@opensteer/client/computers";
import { presentClientIssue } from "@opensteer/client/feedback";
import {
  useBrowserChoice,
  useBrowserStart,
  useHostSelector,
  usePlaceList,
  useSearchSuggestions,
  useStartPagePlugins,
  useSuggestsSearches,
} from "@opensteer/client/react";
import type { ClientReadState } from "@opensteer/client/reads";
import { DeviceIdSchema, type TabId } from "@opensteer/core";
import type { ApprovedComputerApp, PluginSummaryView } from "@opensteer/protocol";
import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { pageTargetFrom, useBrowserHere } from "../browser/browser-here.js";
import { deviceOwnsTab, useBrowsing } from "../browser/local-tabs.js";
import { useHereDeviceId } from "../computers/here-device.js";
import type { ActionLineValue } from "../ui/action-line.js";
import { unreadyIssue, useScreenRead } from "../ui/client-feedback.js";
import { useLocalProfile, type LocalProfile } from "./use-local-profile.js";
import { useTabOpener, type TabOpener } from "./use-tab-opener.js";

/** Matches `ownAppsFilter` in `screens/own-apps.tsx`, kept free of UI-component imports. */
const ownAppsFilter = { hasPage: true } as const;
const noRemovedDevices: readonly { readonly id: string }[] = [];
const guest: BrowserIdentityChoice = { kind: "guest" };

const selectLiveDeployment = (snapshot: HostSnapshot) =>
  snapshot.connection === "connected" && snapshot.user ? snapshot.deploymentId : null;
const selectConnection = (snapshot: HostSnapshot) => snapshot.connection;
const selectLayout = (snapshot: HostSnapshot) => snapshot.tabs.layout;
const selectLoaded = (snapshot: HostSnapshot) => snapshot.loadedResources;
const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectIdentity = (snapshot: HostSnapshot) => snapshot.identityConfig;
const selectPlacements = (snapshot: HostSnapshot) => snapshot.browserPlacements;
const selectProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;
const selectRemoved = (snapshot: HostSnapshot) => snapshot.removedDevices ?? noRemovedDevices;
const selectUserId = (snapshot: HostSnapshot) => snapshot.user?.id ?? null;

/** Everything there is to open, as this phone holds it now, and which of it was just read. */
export interface OmniboxSources {
  readonly approved: ClientReadState<readonly ApprovedComputerApp[]> & {
    readonly refresh: () => void;
  };
  readonly fresh: {
    readonly plugins: boolean;
    readonly approvedApps: boolean;
    readonly removedDevices: boolean;
    readonly profiles: boolean;
  };
  readonly hereId: string | null;
  readonly history: readonly BrowserHistoryPage[];
  readonly index: StartPageIndex;
  readonly machines: HostSnapshot["machines"];
  readonly places: readonly PlaceItem[];
  readonly plugins: readonly PluginSummaryView[];
  readonly removedDevices: readonly { readonly id: string }[];
}

export interface Omnibox {
  readonly browsing: boolean;
  readonly cancelWait: () => void;
  readonly choice: BrowserIdentityChoice;
  readonly choose: (result: StartPageResult) => void;
  readonly dismiss: () => void;
  /** Goes there in the tab whose address is edited, or says why it can't. */
  readonly go: (url: string, typed: boolean) => void;
  /** Computers to browse as Guest on, while the Home needs one named; null otherwise. */
  readonly guestComputers: readonly HostSnapshot["machines"][number][] | null;
  readonly chooseGuestComputer: (computerId: string) => void;
  /** The one identity every site keeps to, or null while each opens in its own. */
  readonly keptTo: BrowserIdentityChoice | null;
  readonly line: ActionLineValue | null;
  readonly localProfile: LocalProfile;
  readonly open: TabOpener["open"];
  readonly openingKey: string | null;
  readonly pick: (identity: BrowserIdentityChoice) => void;
  readonly profiles: readonly StartPageProfileChoice[];
  readonly refuse: TabOpener["refuse"];
  readonly results: readonly StartPageResult[];
  readonly selected: StartPageProfileChoice;
  readonly sources: OmniboxSources;
  readonly submit: (text: string) => void;
  /** Google suggests searches here, whether or not any have arrived yet. */
  readonly suggests: boolean;
}

/**
 * What typing in search finds and what choosing does. `only` is the one identity every site keeps
 * to: Guest where a Guest tab was asked for, or the profile of the tab whose address is edited.
 */
export function useOmnibox(config: {
  /** The tab whose address is edited: sites go there in it, and it is no result of its own. */
  readonly address: {
    readonly tabId: TabId;
    readonly go: (url: string, typed: boolean) => void;
  } | null;
  readonly active?: boolean;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly onShow: (tabId: TabId, created: boolean) => void;
  readonly only: BrowserIdentityChoice | null;
  readonly query: string;
  readonly viewport: { width: number; height: number };
}): Omnibox {
  const { address, deploymentId, hostClient, onShow, only, query } = config;
  const here = useBrowserHere(hostClient, deploymentId);
  const hereId = useHereDeviceId(deploymentId);
  const canBrowse = useBrowsing(hostClient);
  const oneOff = useMemo(() => (only === null ? null : { identity: only }), [only]);
  const {
    hold,
    pick: prefer,
    profiles,
    target,
  } = useBrowserChoice(hostClient, { active: true, here, oneOff });
  // What the person picks stays, and is refused by name if its computer goes offline.
  const pick = useCallback(
    (identity: BrowserIdentityChoice) => {
      hold();
      prefer(identity);
    },
    [hold, prefer],
  );
  // What is typed opens with what it named when the person began.
  useLayoutEffect(() => {
    if (query !== "") hold();
  }, [hold, query]);
  const { browserChoice } = hostClient.browserPreferences;
  const choice = target?.identity ?? browserChoice ?? guest;
  // Guest, once the person chose it, signs no site in, as a Guest tab they asked for doesn't.
  const kept = only ?? (browserChoice?.kind === "guest" ? guest : null);
  const keptTo = kept !== null && sameIdentity(kept, choice) ? kept : null;
  const sources = useSources(hostClient, deploymentId, hereId, here, keptTo, canBrowse);
  const { index, machines } = sources;
  const localProfile = useLocalProfile(hostClient, here, pick);
  const opener = useTabOpener({
    hereId,
    hostClient,
    onOpened: useCallback((id: TabId) => onShow(id, true), [onShow]),
    viewport: config.viewport,
  });

  const startup = useBrowserStart(hostClient, {
    active: address === null && config.active !== false,
    profiles: index.profiles,
    open: (result, runnerId) => choose(result, runnerId),
    canBrowse,
  });
  const browsing = canBrowse || startup.notice !== null;
  const suggests = useSuggestsSearches(hostClient) && canBrowse;
  const suggestions = useSearchSuggestions(hostClient, query, canBrowse);
  const resultsFor = useCallback(
    (text: string, suggested: readonly string[] = []) =>
      startPageResults(index, {
        choice,
        history: sources.history,
        includeApps: true,
        includeWeb: browsing,
        limit: Infinity,
        query: text,
        suggestions: suggested,
      }).filter((result) => result.key !== address?.tabId),
    [address?.tabId, browsing, choice, index, sources.history],
  );
  const results = useMemo(() => resultsFor(query, suggestions), [query, resultsFor, suggestions]);

  const { dismiss: dismissOpen, guest: asked, open, openingKey, refuse } = opener;
  const go = (url: string, typed: boolean) => {
    if (address === null) return;
    // A page on this phone goes without a connection; any other needs its computer.
    const issue = deviceOwnsTab(hostClient, address.tabId)
      ? null
      : unreadyIssue(hostClient, "opened");
    if (issue === null) address.go(url, typed);
    else refuse(presentClientIssue(issue).title);
  };
  const choose = (result: StartPageResult, runnerId?: string) => {
    const { action } = result;
    if (opener.isOpening()) return;
    startup.cancel();
    if (action.kind === "switch-to-place") {
      onShow(action.placeKey as TabId, false);
      return;
    }
    if (action.kind === "open-tab") {
      open({ key: result.key, name: result.title, target: () => action.target });
      return;
    }
    const url = action.kind === "open-url" ? action.url : webSearchUrl(action.query);
    const typed = result.kind === "address";
    if (address !== null) {
      go(url, typed);
      return;
    }
    const { identity } = action.target;
    const profile = startPageProfile(index, identity);
    if (!profile.available) {
      if (startup.wait(result)) {
        dismissOpen();
        localProfile.dismiss();
        return;
      }
      refuse(unavailableWords(hostClient, profile));
      return;
    }
    const { browserPlacements, browserProfileHomes } = hostClient.getSnapshot();
    const input = runnerId
      ? { identity, placement: { kind: "runner" as const, runnerId } }
      : target?.placement && sameIdentity(target.identity, identity)
        ? target
        : openInputForIdentity(
            { browserPlacements, browserProfileHomes, machines },
            here,
            identity,
          );
    open({
      key: result.key,
      name: "The new tab",
      target: () => pageTargetFrom(input, url, here, machines),
      typed,
    });
  };
  const submit = (text: string) => {
    const unchanged = text === query;
    // Return cannot choose a Guest computer. An edit dismisses the old prompt before rendering.
    if (asked !== null && unchanged) return;
    // The keyboard can submit the last edit before its results have rendered.
    const first = (unchanged ? results : resultsFor(text))[0];
    if (first !== undefined) {
      if (first.available || first.action.kind !== "open-tab") choose(first);
    } else if (browsing && text.trim() !== "") refuse("Enter a valid website address.");
  };

  const { dismiss: dismissCreation } = localProfile;
  const { cancel } = startup;
  const dismiss = useCallback(() => {
    cancel();
    dismissOpen();
    dismissCreation();
  }, [cancel, dismissCreation, dismissOpen]);
  const placements = useHostSelector(hostClient, selectPlacements);
  const guestComputers = useMemo(() => {
    if (asked === null) return null;
    const available = new Set<string>(
      placements
        .filter((place) => place.available && browserCapabilities(place).guest)
        .map((place) => place.runnerId),
    );
    return orderDevices(
      machines.filter((machine) => available.has(machineSelfRunnerId(machine) ?? "")),
      hereId,
    );
  }, [asked, hereId, machines, placements]);
  return {
    browsing,
    cancelWait: cancel,
    choice,
    choose,
    chooseGuestComputer: (computerId) => {
      if (asked === null) return;
      const id = DeviceIdSchema.parse(computerId);
      open({
        ...asked.request,
        target: () => ({ kind: "page", guest: true, computerId: id, url: asked.url }),
      });
    },
    dismiss,
    go,
    guestComputers,
    keptTo,
    line:
      opener.line ??
      localProfile.line ??
      (startup.notice
        ? {
            key: startup.notice,
            tone: "muted",
            text: startup.notice,
            ...(startup.waiting ? { link: { label: "Cancel", onPress: cancel } } : {}),
          }
        : null),
    localProfile,
    open: (request) => {
      cancel();
      return open(request);
    },
    openingKey,
    pick: useCallback(
      (identity: BrowserIdentityChoice) => {
        dismiss();
        pick(identity);
      },
      [dismiss, pick],
    ),
    profiles,
    refuse,
    results,
    selected: startPageProfile({ profiles }, choice),
    sources,
    submit,
    suggests,
  };
}

/** Why a profile, or Guest, can't open anything now. */
function unavailableWords(hostClient: HostClient, profile: StartPageProfileChoice): string {
  const away = profileAwayWords(profile);
  if (away !== null) return away;
  const issue = unreadyIssue(hostClient, "opened");
  return issue === null
    ? `${profile.presentation.name} isn’t available right now.`
    : presentClientIssue(issue).title;
}

function useSources(
  hostClient: HostClient,
  deploymentId: string,
  hereId: string | null,
  here: ReturnType<typeof useBrowserHere>,
  only: BrowserIdentityChoice | null,
  browsing: boolean,
): OmniboxSources {
  const machines = useHostSelector(hostClient, selectMachines);
  const browserPlacements = useHostSelector(hostClient, selectPlacements);
  const identityConfig = useHostSelector(hostClient, selectIdentity);
  const browserProfiles = useHostSelector(hostClient, selectProfiles);
  const connection = useHostSelector(hostClient, selectConnection);
  const layout = useHostSelector(hostClient, selectLayout);
  const loaded = useHostSelector(hostClient, selectLoaded);
  const removedDevices = useHostSelector(hostClient, selectRemoved);
  const userId = useHostSelector(hostClient, selectUserId);
  // Read live for this person and this Home, not kept from another or from before a disconnect.
  const live = useHostSelector(hostClient, selectLiveDeployment) === deploymentId;
  const places = usePlaceList(hostClient);
  const { plugins, fresh: pluginsFresh } = useStartPagePlugins(hostClient, ownAppsFilter, {
    connected: connection === "connected",
    deploymentId,
    userId,
  });
  const approved = useScreenRead(hostClient, {
    key: "approved-computer-apps",
    label: "your apps",
    read: () => hostClient.listApprovedComputerApps(),
    remember: "across-mounts",
  });
  const { browserHistory } = hostClient;
  const revision = useSyncExternalStore(browserHistory.subscribe, browserHistory.getRevision);
  useEffect(() => {
    void browserHistory.load(everyProfile);
  }, [browserHistory]);
  const history = useMemo(() => {
    if (!browsing) return [];
    const pages = browserHistory.entries(everyProfile);
    // Guest keeps no history, and a tab's own address finds only its profile's.
    return only === null
      ? pages
      : pages.filter(({ profileId }) => only.kind === "profile" && only.profileId === profileId);
    // `revision` changes whenever the entries do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browserHistory, browsing, only, revision]);
  const index = useMemo(
    () =>
      startPageIndex({
        approvedApps: approved.data ?? [],
        here,
        localMachineId: hereId,
        places,
        plugins,
        snapshot: {
          browserPlacements,
          browserProfiles,
          connection,
          identityConfig,
          machines,
          tabs: { layout },
        },
      }),
    [
      approved.data,
      browserPlacements,
      browserProfiles,
      connection,
      here,
      hereId,
      identityConfig,
      layout,
      machines,
      places,
      plugins,
    ],
  );
  return {
    approved,
    fresh: {
      approvedApps: live && approved.status === "ready" && !approved.stale && !approved.refreshing,
      plugins: pluginsFresh,
      profiles: live && loaded.includes("browser-profile"),
      removedDevices: live && loaded.includes("machine"),
    },
    hereId,
    history,
    index,
    machines,
    places,
    plugins,
    removedDevices,
  };
}
