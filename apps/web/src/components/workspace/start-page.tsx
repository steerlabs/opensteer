import { rememberTaskLink } from "./task-link-origin.js";
import { OmniboxResults, useOmnibox, omniboxChoosable as choosable } from "../browser/omnibox.js";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefCallback,
} from "react";
import { useNavigate } from "react-router";
import { DeviceIdSchema } from "@opensteer/core";
import { observeResize } from "@opensteer/shared/resizeObserver";
import {
  offeredPreviewLink,
  type TaskPreviewLink,
  workspaceBrowsers,
  browserCapabilities,
  browserProfileSettingsRows,
  commonProfileDevice,
  profileHomeChoice,
  profileRoomRefusal,
  noComputerCanBrowse,
  approvedAppItemKey,
  everyProfile,
  conversationComputerId,
  linkOnComputerNetwork,
  localProfileOffer,
  machineSelfRunnerId,
  openInputForIdentity,
  pageOpenTarget,
  profileAwayWords,
  replyLinkTarget,
  sameIdentity,
  startPageIndex,
  startPageLibrary,
  startPagePinLimitReason,
  startPageProfile,
  startPageRecentRows,
  startPageResultProfile,
  threadMark,
  webSearchUrl,
  type BrowserIdentityChoice,
  type HostClient,
  type HostSnapshot,
  type StartPageItem,
  type StartPageProfileChoice,
  type StartPageResult,
} from "@opensteer/client/host";
import { computerNotReadyStatus, computerReasonWords } from "@opensteer/client/integrations";
import {
  useBrowserChoice,
  useBrowserStart,
  useNewProfileSignIns,
  useHostSelector,
  usePlaceList,
  useStartPagePins,
  useStartPagePlace,
  useStartPagePlugins,
} from "@opensteer/client/react";
import { computerGlyph, orderDevices } from "@opensteer/client/computers";
import type { ApprovedComputerApp, OwnerWindowInfo } from "@opensteer/protocol";
import { classifyClientFailure } from "@opensteer/client/connections";
import {
  clientIssue,
  cloudBrowserMissingWords,
  presentClientIssue,
} from "@opensteer/client/feedback";
import { act, failureWords } from "../use-action.js";
import { AppMark } from "../computer-apps/app-icons.js";
import { ownAppsFilter } from "../apps/own-apps.js";
import { deviceRoute, devicesRoute } from "../devices/device-routes.js";
import { OwnAppMark } from "../apps/app-cover.js";
import { computerIcon } from "../computers/device-art.js";
import { DeviceLabel } from "../computers/device-label.js";
import { preconnectPage } from "../../media/media-viewer-registry.js";
import { browserHere, hereMachine, useBrowserHere, useHereId } from "../computers/here.js";
import { Icon, type IconName } from "../icon.js";
import { Popover } from "../popover.js";
import { SiteMark } from "../site-mark.js";
import { usePopUpToolbar } from "../pop-up.js";
import { TaskMark, WorkingRing } from "./task-mark.js";
import { InlineFailure } from "../notice.js";
import { NewProfileForm, useNewProfile, CopyResult } from "../new-profile.js";
import { ProfileAvatar } from "./identity.js";
import {
  beginLocalPage,
  type WorkspaceNavigation,
  type PlaceMemoryScope,
  type StartPageLink,
} from "./navigation.js";
import { AgentOccupantGlyph, useFocusRescue } from "./occupant-marks.js";
import { StartPlaces } from "./start-places.js";
import { useLocalProfile, useNoChrome } from "./start-page-sign-ins.js";
import { useWorkspace } from "./workspace-context.js";

/**
 * A web page a person followed, from a reply or an app, opens in its input turn where this device
 * would open a new tab; an address on a private network opens on the conversation's computer.
 */
export function openWorkspaceWebLink(
  hostClient: HostClient,
  nav: WorkspaceNavigation,
  url: string,
  hereId: string | null,
  threadId: string | null,
  preview?: (target: TaskPreviewLink) => void,
): void {
  const snapshot = hostClient.getSnapshot();
  const localLink = preview && offeredPreviewLink(snapshot, threadId, url);
  if (localLink && preview) return preview(localLink);
  const conversationRunnerId =
    threadId === null ? null : conversationComputerId(snapshot, threadId);
  const input = replyLinkTarget({
    snapshot,
    here: browserHere(snapshot.machines, hereId, snapshot.deploymentId),
    preference: hostClient.browserPreferences.browserChoice,
    conversationRunnerId,
    url,
  });
  if (!input) {
    nav.showLauncher({ address: url, open: false });
    return;
  }
  const target = pageOpenTarget(input, url, snapshot.machines);
  const local = beginLocalPage(hostClient, target, hereId);
  if (local) {
    rememberTaskLink(hostClient, local, threadId);
    nav.beginPlaceOperation()({ kind: "tab", tabId: local });
    return;
  }
  // The start page opens what is typed on this device, where a conversation's own network isn't.
  const elsewhere = conversationRunnerId !== null && linkOnComputerNetwork(url);
  const show = nav.beginPlaceOperation({ address: url });
  const release = preconnectPage(hostClient, target, hereId);
  void workspaceBrowsers(hostClient)
    .forTarget(target)
    .openTab(target, { typed: true })
    .then(
      (tab) => {
        rememberTaskLink(hostClient, tab.tabId, threadId);
        if (!show.standing()) release?.();
        show({ kind: "tab", tabId: tab.tabId });
      },
      // The start page explains a refusal and offers its way through (a computer, a profile);
      // an outcome it cannot know is never repeated, only kept for the person to send again.
      (error: unknown) => {
        release?.();
        show.launcher({
          address: url,
          open: !elsewhere && classifyClientFailure(error).kind === "rejection",
        });
      },
    );
}

/* ---- New tab ---- */

/** New Tab opens the launcher. Only a choice there starts a browser page. */
export function useNewTab() {
  const { nav, selection, startPage } = useWorkspace();
  return useCallback(() => {
    // An agent's app can occupy the launcher slot without a mounted start page.
    if (selection.kind === "launcher" && startPage.focus()) return;
    nav.showLauncher();
  }, [nav, selection, startPage]);
}

/* ---- The start page ---- */

const selectStart = (snapshot: HostSnapshot) => snapshot;
function sameStart(left: HostSnapshot, right: HostSnapshot): boolean {
  return (
    left.threads === right.threads &&
    left.tasks === right.tasks &&
    left.activeTasks === right.activeTasks &&
    left.browserSessions === right.browserSessions &&
    left.browserProfiles === right.browserProfiles &&
    left.browserSignInCopyAvailable === right.browserSignInCopyAvailable &&
    left.browserPlacements === right.browserPlacements &&
    left.identityConfig === right.identityConfig &&
    left.browserProfileHomes === right.browserProfileHomes &&
    left.browserAvailable === right.browserAvailable &&
    left.machines === right.machines &&
    left.removedDevices === right.removedDevices &&
    left.loadedResources === right.loadedResources &&
    left.connection === right.connection &&
    left.deploymentShape === right.deploymentShape &&
    left.deploymentId === right.deploymentId &&
    left.user === right.user
  );
}

const guest: BrowserIdentityChoice = { kind: "guest" };
/** What has to be read before this device's default is known. */
const browsingKinds = ["browser-profile", "browser-placement", "machine"] as const;
const createLocalProfileLabel = "Create a profile on this computer";

const approvedAppsStaleMs = 30_000;

/** Read once per client and scope and reused while fresh; refreshed if stale, absent, or missing a pinned app. */
const approvedAppsCache = new WeakMap<
  HostClient,
  {
    readonly scopeKey: string;
    readonly apps: readonly ApprovedComputerApp[];
    readonly fetchedAt: number;
    readonly machinesSignature: string;
  }
>();

function approvedAppsMachinesSignature(machines: HostSnapshot["machines"]): string {
  return machines.map((machine) => `${machine.id}:${machine.status}`).join("|");
}

function hasUnresolvedAppPin(
  pinned: readonly string[],
  apps: readonly ApprovedComputerApp[],
): boolean {
  let hasAppPin = false;
  for (const key of pinned) {
    if (key.startsWith("app:")) {
      hasAppPin = true;
      break;
    }
  }
  if (!hasAppPin) return false;
  const known = new Set(apps.map((app) => approvedAppItemKey(app)));
  return pinned.some((key) => key.startsWith("app:") && !known.has(key));
}

const noApprovedApps: readonly ApprovedComputerApp[] = [];
const noRemovedDevices: NonNullable<HostSnapshot["removedDevices"]> = [];

type Refusal =
  | { readonly kind: "message" | "no-browser"; readonly text: string; readonly pick?: boolean }
  | {
      readonly kind: "choose-computer";
      readonly result: StartPageResult;
      readonly text: string;
    };

/** A computer's own page: its apps, and the steps when it needs its owner. */
const computerPage = deviceRoute;

interface TileMenu {
  readonly item: StartPageItem;
  readonly anchor: HTMLElement;
  readonly x: number;
  readonly y: number;
}

/**
 * New tab: one field for websites and apps, the profile it browses with, what
 * the person keeps in Favorites, Recent across every kind, and the places the rest live —
 * their own apps, each computer, their phones — listed beside what the chosen
 * one holds. A site, an app and a phone are the same kind of tile. Typing
 * replaces the tiles with one list whose rows say what Enter does. Nothing
 * here changes any browser until the person opens something, and what opens
 * is exactly what the tile or row said.
 */
export const StartPage = memo(function StartPage({
  from,
  hostClient,
  leading,
  link,
  trailing,
}: {
  /** The place query this page was opened over, where Esc and × return. */
  readonly from: string | null;
  readonly hostClient: HostClient;
  readonly leading: ReactNode;
  /** A link's address, typed in; opened on arrival unless this entry already did. */
  readonly link: StartPageLink | null;
  readonly trailing: ReactNode;
}) {
  const { nav, startPage } = useWorkspace();
  const pins = useStartPagePins(hostClient);
  const hereId = useHereId();
  const toolbarRef = usePopUpToolbar();
  const navigate = useNavigate();
  const arrived = useRef(false);
  const snapshot = useHostSelector(hostClient, selectStart, sameStart);
  const places = usePlaceList(hostClient);
  const scope = useMemo<PlaceMemoryScope>(
    () => ({ deploymentId: snapshot.deploymentId, userId: snapshot.user?.id ?? null }),
    [snapshot.deploymentId, snapshot.user?.id],
  );
  const connected = snapshot.connection === "connected";
  const scopeKey =
    scope.deploymentId && scope.userId ? JSON.stringify([scope.deploymentId, scope.userId]) : null;
  const { plugins, fresh: pluginsFresh } = useStartPagePlugins(hostClient, ownAppsFilter, {
    connected,
    deploymentId: scope.deploymentId,
    userId: scope.userId,
  });
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Where the keyboard goes when the tile or line it was on leaves.
  const toField = useRef(() => inputRef.current);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();

  const here = useBrowserHere(snapshot.machines, snapshot.deploymentId);
  const computer = hereMachine(snapshot.machines, hereId);
  const localMachineId = computer?.id ?? null;
  // What a new tab browses with follows this device until the person starts: then it is theirs.
  const browsingWith = useBrowserChoice(hostClient, { here, active: true });
  const target = browsingWith.target;
  const choice: BrowserIdentityChoice =
    target?.identity ?? hostClient.browserPreferences.browserChoice ?? guest;
  const [pending, setPending] = useState<string | null>(null);
  const [lastRefusal, setRefusal] = useState<Refusal | null>(null);
  const [pickerOpen, setPickerOpen] = useState<boolean | "new">(false);
  const adding = pickerOpen === "new";
  const signIns = useNewProfileSignIns(
    hostClient,
    adding ? browserProfileSettingsRows(snapshot, hereId).filter((row) => !row.missing) : [],
    adding && snapshot.browserSignInCopyAvailable === true,
  );
  const [menu, setMenu] = useState<TileMenu | null>(null);
  const pickerRef = useRef<HTMLButtonElement | null>(null);
  const cancelPreconnect = useRef<(() => void) | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelPreconnect.current?.();
    };
  }, []);

  // The field has the keyboard as the page appears, before anything is read.
  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const machinesSignature = useMemo(
    () => approvedAppsMachinesSignature(snapshot.machines),
    [snapshot.machines],
  );
  const pinnedRef = useRef(pins.pinned);
  pinnedRef.current = pins.pinned;
  const cachedIsFresh = (
    cached:
      | {
          readonly scopeKey: string;
          readonly apps: readonly ApprovedComputerApp[];
          readonly fetchedAt: number;
          readonly machinesSignature: string;
        }
      | undefined,
    expectedScope: string,
  ): boolean =>
    cached !== undefined &&
    cached.scopeKey === expectedScope &&
    cached.machinesSignature === machinesSignature &&
    Date.now() - cached.fetchedAt < approvedAppsStaleMs &&
    !hasUnresolvedAppPin(pinnedRef.current, cached.apps);

  // Cached apps keep New tab from opening empty-handed; reuse a warm cache without firing
  // another RPC unless it is absent, stale, machines changed, or an app pin needs confirmation.
  const [approvedAppsState, setApprovedAppsState] = useState<{
    readonly client: HostClient;
    readonly scopeKey: string;
    readonly apps: readonly ApprovedComputerApp[];
    readonly fresh: boolean;
  } | null>(() => {
    if (!scopeKey) return null;
    const cached = approvedAppsCache.get(hostClient);
    return cached && cached.scopeKey === scopeKey
      ? {
          client: hostClient,
          scopeKey,
          apps: cached.apps,
          fresh: cachedIsFresh(cached, scopeKey),
        }
      : null;
  });
  useEffect(() => {
    if (!connected || !scopeKey) return;
    const cached = approvedAppsCache.get(hostClient);
    if (cached && cachedIsFresh(cached, scopeKey)) {
      setApprovedAppsState((held) =>
        held &&
        held.client === hostClient &&
        held.scopeKey === scopeKey &&
        held.apps === cached.apps &&
        held.fresh
          ? held
          : { client: hostClient, scopeKey, apps: cached.apps, fresh: true },
      );
      return;
    }
    setApprovedAppsState((held) => {
      if (held && held.client === hostClient && held.scopeKey === scopeKey) {
        return held.fresh ? { ...held, fresh: false } : held;
      }
      return cached && cached.scopeKey === scopeKey
        ? { client: hostClient, scopeKey, apps: cached.apps, fresh: false }
        : null;
    });
    let current = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const read = (failures: number) =>
      void hostClient.listApprovedComputerApps().then(
        (apps) => {
          if (!current) return;
          approvedAppsCache.set(hostClient, {
            scopeKey,
            apps,
            fetchedAt: Date.now(),
            machinesSignature,
          });
          setApprovedAppsState({ client: hostClient, scopeKey, apps, fresh: true });
        },
        // Meanwhile the tiles stay as last known and typing still finds open places.
        // A Host or Runner restarting (an update does both) refuses reads for a moment,
        // so a tab that stays open reads again rather than never showing its apps.
        () => {
          if (current)
            retry = setTimeout(() => read(failures + 1), Math.min(30_000, 1_000 * 2 ** failures));
        },
      );
    read(0);
    return () => {
      current = false;
      clearTimeout(retry);
    };
  }, [connected, hostClient, machinesSignature, scopeKey]);
  const matchingApprovedApps =
    scopeKey !== null &&
    approvedAppsState?.client === hostClient &&
    approvedAppsState.scopeKey === scopeKey
      ? approvedAppsState
      : null;
  const approvedApps = matchingApprovedApps?.apps ?? null;
  const approvedAppsFresh = connected && matchingApprovedApps?.fresh === true;
  const removedDevicesFresh =
    connected && scopeKey !== null && snapshot.loadedResources.includes("machine");
  const profilesFresh =
    connected && scopeKey !== null && snapshot.loadedResources.includes("browser-profile");

  const index = useMemo(
    () =>
      startPageIndex({
        snapshot,
        places,
        approvedApps: approvedApps ?? noApprovedApps,
        plugins,
        here,
        localMachineId,
      }),
    [approvedApps, here, localMachineId, places, plugins, snapshot],
  );
  const historyRevision = useSyncExternalStore(
    hostClient.browserHistory.subscribe,
    hostClient.browserHistory.getRevision,
  );
  const canBrowse =
    here.local ||
    (snapshot.browserAvailable && snapshot.browserPlacements.some((p) => p.available));
  const startup = useBrowserStart(hostClient, {
    canBrowse,
    active: true,
    profiles: index.profiles,
    open: (result, runnerId) =>
      void run(result, runnerId ? { kind: "runner", runnerId } : undefined),
  });
  const { waiting, cancel } = startup;
  useEffect(() => {
    if (!waiting) return;
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("keydown", cancel, true);
    document.addEventListener("visibilitychange", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("keydown", cancel, true);
      document.removeEventListener("visibilitychange", cancel);
      window.removeEventListener("blur", cancel);
    };
  }, [waiting, cancel]);
  const omnibox = useOmnibox({
    hostClient,
    index,
    choice,
    inputRef,
    initialValue: link?.address ?? "",
    history: everyProfile,
    historyActive: true,
    includeApps: true,
    onChoose: (result) => void run(result),
    onEdit: () => {
      arrived.current = true;
      startup.cancel();
      browsingWith.hold();
      setRefusal(null);
    },
    onFocusPage: () => leave(),
    onEmptyDown: () => stageRef.current?.querySelector<HTMLElement>("[data-start-tile]")?.focus(),
  });
  const { raw: query, setText: setQuery, rows: results } = omnibox;
  const library = useMemo(
    () =>
      startPageLibrary({
        index,
        machines: snapshot.machines,
        places,
        plugins,
        history: hostClient.browserHistory.entries(everyProfile),
        choice,
        pinned: pins.pinned,
        localMachineId,
        fresh: {
          plugins: pluginsFresh,
          approvedApps: approvedAppsFresh,
          removedDevices: removedDevicesFresh,
          profiles: profilesFresh,
        },
        removedDevices: snapshot.removedDevices ?? noRemovedDevices,
      }),
    [
      approvedAppsFresh,
      choice,
      historyRevision,
      hostClient,
      index,
      localMachineId,
      pins.pinned,
      places,
      plugins,
      pluginsFresh,
      profilesFresh,
      removedDevicesFresh,
      snapshot.machines,
      snapshot.removedDevices,
    ],
  );
  // A pin that is certainly gone would hold one of the places among the pins without ever being
  // drawn, where it could not be unpinned.
  const { forget: forgetPins } = pins;
  useEffect(() => {
    if (library.gone.length > 0) forgetPins(library.gone);
  }, [forgetPins, library.gone]);
  const selected = startPageProfile(index, choice);
  const { place, choose: choosePlace } = useStartPagePlace(hostClient, library.places);
  const [recentGrid, recentAcross] = useTilesAcross();
  const leave = useCallback(() => nav.leaveLauncher(from), [from, nav]);
  useEffect(
    () =>
      startPage.register(leave, () => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }),
    [leave, startPage],
  );

  const pick = (identity: BrowserIdentityChoice) => {
    startup.cancel();
    browsingWith.pick(identity);
    setRefusal(null);
    inputRef.current?.focus();
  };

  // Each explicit pick, even of the same profile, gets its own preference object.
  const preference = hostClient.browserPreferences.browserChoice;
  const creation = useNewProfile(hostClient, signIns, (id) => {
    setPickerOpen(false);
    if (hostClient.browserPreferences.browserChoice === preference) {
      pick({ kind: "profile", profileId: id });
    }
  });

  const cancelProfile = () => {
    creation.cancel();
    setPickerOpen(true);
  };

  const fail = (error: unknown, result: StartPageResult) => {
    // Closing the opening tab is the person's choice, not a refusal to explain.
    if (!mounted.current || (error instanceof Error && error.name === "AbortError")) return;
    // The start page words the Host's refusals itself; anything else is the shared presenter's.
    const failure = classifyClientFailure(error);
    const reason = failure.kind === "rejection" ? failure.reason : undefined;
    const issue = clientIssue(error, { operation: "action", label: "open this" });
    const words = issue ? presentClientIssue(issue).title : "";
    // A site names the profile it opens in; choosing another profile helps only what is typed.
    const profile = startPageResultProfile(index, result, choice);
    const name = profile.presentation.name;
    const pick = sameIdentity(profile.identity, choice);

    if (reason === "browser-placement-ambiguous")
      setRefusal({
        kind: "choose-computer",
        result,
        text: `Which computer should ${name} browse on?`,
      });
    else if (reason === "browser-profile-home-unavailable")
      setRefusal({
        kind: "message",
        text: profileAwayWords(profile) ?? words,
        pick,
      });
    else if (reason === "cloud-browser-missing")
      setRefusal({ kind: "message", text: cloudBrowserMissingWords, pick });
    else if (reason === "browser-placement-unavailable")
      setRefusal({
        kind: "message",
        text: pick
          ? `${name}’s computer isn’t available right now. Choose another profile, or try again when it’s back.`
          : `${name}’s computer isn’t available right now. Try again when it’s back.`,
        pick,
      });
    else if (reason === "browser-profile-unavailable")
      setRefusal({
        kind: "message",
        text: pick
          ? `${name} isn’t available anymore. Choose another profile.`
          : `${name} isn’t available anymore.`,
        pick,
      });
    else if (reason?.startsWith("computer-view"))
      setRefusal({
        kind: "message",
        text: computerReasonWords(reason, {
          machine:
            snapshot.machines.find(
              (machine) =>
                result.action.kind === "open-tab" &&
                "computerId" in result.action.target &&
                machine.id === result.action.target.computerId,
            )?.name ?? "This computer",
          phone: result.kind === "phone",
          target: result.title,
        }),
      });
    else setRefusal({ kind: "message", text: words });
  };

  const run = async (
    result: StartPageResult,
    placement?: { readonly kind: "runner"; readonly runnerId: string },
  ) => {
    const { action } = result;
    if (pending !== null) return;
    startup.cancel();
    browsingWith.hold();
    setRefusal(null);
    if (result.notReady) {
      // Its tile already says why; one its owner can fix opens the computer's page, with the steps.
      if (choosable(result) && action.kind === "open-tab" && "computerId" in action.target)
        void navigate(computerPage(action.target.computerId ?? ""));
      return;
    }
    const typedHere =
      action.kind !== "open-tab" &&
      action.kind !== "switch-to-place" &&
      sameIdentity(action.target.identity, choice);
    if (!result.available || (typedHere && !target && !placement)) {
      if (!placement && startup.wait(result)) return;
      setRefusal({
        kind:
          startup.unavailable && (action.kind === "open-url" || action.kind === "search-web")
            ? "no-browser"
            : "message",
        text: unavailableWords(
          result,
          startPageResultProfile(index, result, choice),
          snapshot,
          startup.unavailable,
        ),
      });
      return;
    }
    if (action.kind === "switch-to-place") {
      nav.beginPlaceOperation({ replace: true, byPerson: true })(action.destination);
      return;
    }
    const show = nav.beginPlaceOperation({ replace: true, byPerson: true });
    setPending(result.key);
    try {
      const live = hostClient.getSnapshot();
      const opening =
        action.kind === "open-tab"
          ? action.target
          : pageOpenTarget(
              placement
                ? { identity: action.target.identity, placement }
                : typedHere && target
                  ? target
                  : openInputForIdentity(live, here, action.target.identity),
              action.kind === "open-url" ? action.url : webSearchUrl(action.query),
              live.machines,
            );
      const local = beginLocalPage(hostClient, opening, hereId);
      if (local) {
        show({ kind: "tab", tabId: local });
        return;
      }
      cancelPreconnect.current = preconnectPage(hostClient, opening, hereId);
      const tab =
        action.kind === "open-tab"
          ? await workspaceBrowsers(hostClient).forTarget(opening).openTab(opening)
          : await workspaceBrowsers(hostClient)
              .forTarget(opening)
              .openTab(opening, { typed: result.kind === "address" });
      if (!show.standing()) cancelPreconnect.current?.();
      cancelPreconnect.current = undefined;
      show({ kind: "tab", tabId: tab.tabId });
    } catch (error) {
      cancelPreconnect.current?.();
      cancelPreconnect.current = undefined;
      fail(error, result);
    } finally {
      if (mounted.current) setPending(null);
    }
  };

  // A link that arrives with the app waits for the browsers it could open in.
  const known =
    target !== null ||
    !connected ||
    browsingKinds.every((kind) => snapshot.loadedResources.includes(kind));
  useEffect(() => {
    if (!link?.open || arrived.current || !known) return;
    const result = results.find((item) => item.key === "navigate");
    if (!result) return;
    // History owns consumption across reload and Back; the ref absorbs StrictMode's second effect.
    arrived.current = true;
    nav.mergeEntryState({ startOpen: false });
    void run(result);
  }, [known, link, nav, results, run]);

  const typed = query.trim() !== "";
  const onPageKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (query) {
        setQuery("");
        setRefusal(null);
        inputRef.current?.focus();
      } else leave();
      return;
    }
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      target.dataset.startTile !== undefined &&
      ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(event.key)
    ) {
      event.preventDefault();
      const moved = moveBetweenTiles(target, event.key, stageRef.current);
      if (!moved && event.key === "ArrowUp") inputRef.current?.focus();
    }
  };

  const firstRun = snapshot.browserProfiles.length === 0;
  const offer = localProfileOffer(snapshot, here);
  const localProfile = useLocalProfile(hostClient, offer, {
    onCreated: (created) => {
      setRefusal(null);
      browsingWith.pick(created);
    },
    onFailed: (words) => setRefusal({ kind: "message", text: words }),
  });
  const noChrome = useNoChrome(hostClient, scopeKey, connected && !offer);
  const manageProfiles = () => {
    setPickerOpen(false);
    void navigate("/settings/sign-ins/browsers");
  };
  const browsing = !startup.unavailable || startup.notice !== null;
  const refusal = lastRefusal?.kind === "no-browser" && browsing ? null : lastRefusal;

  const tile = (item: StartPageItem, detail: string | null) => (
    <StartTile
      detail={detail}
      hostClient={hostClient}
      item={item}
      key={item.key}
      onMenu={(anchor, x, y) => setMenu({ item, anchor, x, y })}
      onOpen={() => void run(item.result)}
      onPin={() => pins.toggle(item.key)}
      pending={pending === item.result.key}
      pinnable={pins.canPin(item.key)}
      pinned={pins.pinned.includes(item.key)}
      rescue={toField}
      snapshot={snapshot}
    />
  );

  return (
    <div className="browser-view start-page-view">
      <div className="browser-toolbar surface-row start-page__bar" ref={toolbarRef}>
        {leading}
        <div aria-hidden className="browser-controls start-page__controls">
          <button disabled tabIndex={-1} type="button">
            <Icon name="arrow-left" />
          </button>
          <button disabled tabIndex={-1} type="button">
            <Icon name="arrow-right" />
          </button>
          <button disabled tabIndex={-1} type="button">
            <Icon name="reload" />
          </button>
        </div>
        <span className="launcher__spacer" />
        {trailing}
      </div>
      <div className="start-page" onKeyDown={onPageKey} ref={stageRef}>
        <div className="start-page__column">
          <div className="start-page__search">
            <form
              className="start-page__field"
              onSubmit={(event) => event.preventDefault()}
              role="search"
            >
              {pending !== null ? (
                <span aria-hidden className="spinner start-page__spinner" />
              ) : (
                <Icon className="start-page__glass" name="search" />
              )}
              <input
                {...omnibox.inputProps}
                data-untouched={omnibox.dirty ? undefined : ""}
                aria-label="Search websites, apps and devices"
                className="start-page__input"
                enterKeyHint="go"
                placeholder="Search websites, apps and devices"
                ref={inputRef}
              />
              {query ? (
                <button
                  aria-label="Clear"
                  className="start-page__clear"
                  onClick={() => {
                    setQuery("");
                    setRefusal(null);
                    inputRef.current?.focus();
                  }}
                  type="button"
                >
                  <Icon name="close" />
                </button>
              ) : null}
            </form>

            {/* Keep the profile next to the query, or just below it in a narrow pane. */}
            <div className="start-page__with">
              <span className="start-page__with-label">Browse with</span>
              <button
                aria-expanded={!!pickerOpen}
                aria-haspopup="menu"
                aria-label={`Browse with ${selected.presentation.name}. Change`}
                className={pickerOpen ? "start-page__pill is-open" : "start-page__pill"}
                onClick={() => {
                  if (!creation.pending) signIns.choose("");
                  setPickerOpen((open) => !open);
                }}
                ref={pickerRef}
                title={selected.presentation.name}
                type="button"
              >
                <ProfileAvatar identity={selected.presentation} size={18} />
                <span className="start-page__pill-name">{selected.presentation.name}</span>
                <Icon className="start-page__chevron" name="chevron-down" />
              </button>
            </div>
          </div>
          {/* One quiet line at most: a browser of this computer's own first, then Chrome's sign-ins. */}
          {!pickerOpen && creation.error ? (
            <InlineFailure>{creation.error}</InlineFailure>
          ) : !adding && creation.pending ? (
            <span className="card__row-detail" role="status">
              Creating profile…
            </span>
          ) : signIns.pending ? (
            <span className="card__row-detail" role="status">
              Copying sign-ins…
            </span>
          ) : signIns.result &&
            choice.kind === "profile" &&
            signIns.result.to === choice.profileId ? (
            <div className="start-page__sign-ins">
              <CopyResult result={signIns.result} />
            </div>
          ) : typed ? null : offer ? (
            <button
              className="start-page__link start-page__sign-ins"
              disabled={localProfile.pending || creation.pending}
              onClick={localProfile.create}
              type="button"
            >
              {localProfile.pending ? "Creating profile…" : createLocalProfileLabel}
            </button>
          ) : noChrome ? (
            <button
              className="start-page__link start-page__sign-ins"
              onClick={() => void navigate("/settings/sign-ins/chrome")}
              type="button"
            >
              Use Chrome sign-ins
            </button>
          ) : null}

          {startup.notice && !refusal ? (
            <p className="start-page__quiet" role="status">
              {startup.notice}{" "}
              {startup.waiting ? (
                <button className="start-page__link" type="button" onClick={startup.cancel}>
                  Cancel
                </button>
              ) : null}
            </p>
          ) : null}
          {refusal ? (
            <div className="start-page__refusal" role="alert">
              <span>{refusal.text}</span>
              {refusal.kind === "choose-computer" ? (
                <span className="start-page__refusal-actions">
                  {orderDevices(
                    snapshot.browserPlacements
                      .filter(
                        (placement) => placement.available && browserCapabilities(placement).guest,
                      )
                      .map((placement) => ({
                        ...placement,
                        id: placement.runnerId,
                        name: placement.label,
                      })),
                    here.runnerId,
                  ).map((placement) => {
                    const machine = snapshot.machines.find(
                      (candidate) => machineSelfRunnerId(candidate) === placement.runnerId,
                    );
                    return (
                      <button
                        className="btn btn--small"
                        key={placement.runnerId}
                        onClick={() =>
                          void run(refusal.result, {
                            kind: "runner",
                            runnerId: placement.runnerId,
                          })
                        }
                        type="button"
                      >
                        <Icon name={computerIcon(machine ? computerGlyph(machine) : "computer")} />
                        {placement.label}
                      </button>
                    );
                  })}
                </span>
              ) : refusal.pick ? (
                <button
                  className="btn btn--small"
                  onClick={() => setPickerOpen(true)}
                  type="button"
                >
                  Choose a profile
                </button>
              ) : null}
            </div>
          ) : null}

          {typed ? (
            <OmniboxResults controller={omnibox} hostClient={hostClient} pending={pending} />
          ) : (
            <>
              {!browsing ? (
                <p className="start-page__quiet">
                  {noComputerCanBrowse}{" "}
                  <button
                    className="start-page__link"
                    onClick={() => void navigate(devicesRoute)}
                    type="button"
                  >
                    Devices
                  </button>
                </p>
              ) : null}
              {library.pinned.length > 0 ? (
                <Shelf id={`${listId}-pinned`} name="Favorites">
                  <TileGrid>{library.pinned.map((item) => tile(item, item.provenance))}</TileGrid>
                </Shelf>
              ) : null}
              {library.recent.length > 0 ? (
                <Shelf id={`${listId}-recent`} name="Recent">
                  <TileGrid ref={recentGrid}>
                    {library.recent
                      .slice(
                        0,
                        recentAcross === null ? undefined : recentAcross * startPageRecentRows,
                      )
                      .map((item) => tile(item, item.provenance))}
                  </TileGrid>
                </Shelf>
              ) : null}
              {place ? (
                <Shelf id={`${listId}-places`} name="Apps and devices">
                  <StartPlaces
                    chosen={place}
                    idBase={listId}
                    labelledBy={`${listId}-places`}
                    onAllApps={() => nav.openConversation("/apps")}
                    onChoose={choosePlace}
                    onComputer={(machineId) => void navigate(computerPage(machineId))}
                    places={library.places}
                    renderItem={tile}
                    rescue={toField}
                  />
                </Shelf>
              ) : null}
            </>
          )}
        </div>
      </div>
      {adding && pickerRef.current ? (
        <Popover
          anchor={pickerRef.current}
          align="end"
          below
          className="popover--surface popover--profiles"
          label="New profile"
          role="dialog"
          onClose={() => {
            if (!creation.pending) signIns.choose("");
            setPickerOpen(false);
          }}
          onEscape={cancelProfile}
        >
          <NewProfileForm
            creation={creation}
            homes={profileHomeChoice(snapshot, hereId)}
            noRoom={profileRoomRefusal(snapshot)}
            onClose={cancelProfile}
          />
        </Popover>
      ) : pickerOpen && pickerRef.current ? (
        <BrowseWithMenu
          anchor={pickerRef.current}
          noRoom={creation.pending ? null : profileRoomRefusal(snapshot)}
          creationError={creation.error}
          choice={choice}
          firstRun={firstRun}
          creating={localProfile.pending || signIns.pending}
          hereIcon={computerIcon(computer ? computerGlyph(computer) : "computer")}
          onAddProfile={() => setPickerOpen("new")}
          onCreateLocal={
            offer && !creation.pending
              ? () => {
                  setPickerOpen(false);
                  localProfile.create();
                  inputRef.current?.focus();
                }
              : null
          }
          onClose={() => setPickerOpen(false)}
          onManage={manageProfiles}
          onPick={(identity) => {
            setPickerOpen(false);
            pick(identity);
          }}
          profiles={index.profiles}
        />
      ) : null}
      {menu ? (
        <TileMenuPopover
          hostClient={hostClient}
          menu={menu}
          onClearHistory={() => {
            void act(
              hostClient,
              {
                label: "clear recent sites",
                done: "cleared",
                happened: "recent sites were cleared",
              },
              () => {
                // A site's history is its profile's: the one the tile opens in.
                const { identity } = startPageResultProfile(index, menu.item.result, choice);
                return hostClient.browserHistory.clear(
                  identity.kind === "profile" ? identity.profileId : null,
                );
              },
            ).catch((error: unknown) => {
              if (mounted.current) setRefusal({ kind: "message", text: failureWords(error) ?? "" });
            });
            setMenu(null);
            inputRef.current?.focus();
          }}
          onClose={() => setMenu(null)}
          onOpen={(result) => {
            setMenu(null);
            void run(result);
          }}
          onPin={() => {
            pins.toggle(menu.item.key);
            setMenu(null);
          }}
          pinnable={pins.canPin(menu.item.key)}
          pinned={pins.pinned.includes(menu.item.key)}
          profileName={startPageResultProfile(index, menu.item.result, choice).presentation.name}
        />
      ) : null}
    </div>
  );
});

/** Why `result` can't open now, naming `selected`: the profile it opens with. */
function unavailableWords(
  result: StartPageResult,
  selected: StartPageProfileChoice,
  snapshot: HostSnapshot,
  noBrowser: boolean,
): string {
  if (snapshot.connection !== "connected")
    return "Opensteer is reconnecting. Try again in a moment.";
  if (result.action.kind === "switch-to-place") return `${result.title} isn’t available right now.`;
  if (result.action.kind === "open-tab") return `${result.title} can’t open right now.`;
  if (selected.presentation.kind === "profile" && !selected.presentation.available)
    return `${selected.presentation.name} isn’t available anymore. Choose another profile.`;
  const away = profileAwayWords(selected);
  if (away) return away;
  if (noBrowser) return noComputerCanBrowse;
  if (!snapshot.browserAvailable || snapshot.browserPlacements.length === 0)
    return "Check the browser and open the page again.";
  return `${selected.presentation.name}’s computer isn’t available right now.`;
}

/* ---- The library ---- */

/**
 * One section of New tab under its quiet name: Favorites, Recent, Apps and
 * devices. Every section is on the page at once, one under the next.
 */
function Shelf({
  children,
  id,
  name,
}: {
  readonly children: ReactNode;
  readonly id: string;
  readonly name: string;
}) {
  return (
    <section aria-labelledby={id} className="start-shelf">
      <h2 className="start-shelf__heading" id={id}>
        {name}
      </h2>
      {children}
    </section>
  );
}

/**
 * Equal tiles in rows of up to eight, on the field's own edges; a narrower
 * pane holds fewer to a row. A row is as tall as its tallest tile, so only a
 * row where something says where it lives keeps a line for it.
 */
function TileGrid({
  children,
  ref,
}: {
  readonly children: ReactNode;
  readonly ref?: RefCallback<HTMLUListElement>;
}) {
  return (
    <ul className="start-grid" ref={ref}>
      {children}
    </ul>
  );
}

/**
 * How many tiles a row of a grid holds, as the browser laid it out, kept as the pane is resized;
 * null until it is laid out, and wherever nothing lays it out.
 */
function useTilesAcross(): readonly [RefCallback<HTMLUListElement>, number | null] {
  const [across, setAcross] = useState<number | null>(null);
  const ref = useCallback((grid: HTMLUListElement | null) => {
    if (!grid) return;
    const measure = () => {
      // Laid out, the tracks read as lengths, one a column ("86px 86px …").
      const tracks = getComputedStyle(grid)
        .gridTemplateColumns.split(" ")
        .filter((track) => track.endsWith("px")).length;
      setAcross(tracks > 0 ? tracks : null);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    return observeResize([grid], measure);
  }, []);
  return [ref, across];
}

/**
 * Anything New tab opens — a site, the person's app, a Mac app, a phone — as
 * one tile: its picture, its name, and where it lives when kinds mix. What is
 * happening there now sits on the picture: how many tabs it is open in, and
 * the task working in it. Pin sits in its corner while it is pointed at or
 * focused; the context menu (or Shift+F10) offers the same and more.
 */
function StartTile({
  detail,
  hostClient,
  item,
  onMenu,
  onOpen,
  onPin,
  pending,
  pinnable,
  pinned,
  rescue,
  snapshot,
}: {
  /** The quiet second line: where it lives, or why it can't open. */
  readonly detail: string | null;
  readonly hostClient: HostClient;
  readonly item: StartPageItem;
  readonly onMenu: (anchor: HTMLElement, x: number, y: number) => void;
  readonly onOpen: () => void;
  readonly onPin: () => void;
  readonly pending: boolean;
  /** False once the pins are full: Pin stays in its place and says why it does nothing. */
  readonly pinnable: boolean;
  readonly pinned: boolean;
  readonly rescue: { readonly current: () => HTMLElement | null };
  readonly snapshot: HostSnapshot;
}) {
  const ref = useRef<HTMLLIElement | null>(null);
  useFocusRescue(ref, rescue);
  const { result } = item;
  const occupant = item.occupants[0] ?? null;
  const available = result.available || (result.notReady !== undefined && choosable(result));
  const where = item.kind === "app" ? `${item.name} on ${item.provenance}` : item.name;
  const live = [
    item.tabs === 1 ? "open" : item.tabs > 1 ? `open in ${item.tabs} tabs` : null,
    occupant
      ? `${occupant.owner.kind === "agent" ? "an agent" : "a task"} is ${occupant.acting ? "working " : ""}here`
      : null,
    result.notReady ? computerNotReadyStatus(result.notReady).label : null,
  ].filter(Boolean);
  return (
    <li className="start-grid__cell" ref={ref}>
      <button
        aria-busy={pending || undefined}
        aria-label={[where, ...live].join(", ")}
        className={available ? "start-tile" : "start-tile is-unavailable"}
        data-item-key={item.key}
        data-kind={item.kind}
        data-start-tile=""
        onClick={() => {
          if (!pending) onOpen();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu(event.currentTarget, event.clientX, event.clientY);
        }}
        onKeyDown={(event) => {
          if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
            event.preventDefault();
            const box = event.currentTarget.getBoundingClientRect();
            onMenu(event.currentTarget, box.left + 8, box.bottom);
          }
        }}
        title={detail ? `${item.name} · ${detail}` : item.name}
        type="button"
      >
        <span aria-hidden className="start-tile__icon">
          <TileArt hostClient={hostClient} item={item} />
          {pending ? (
            <span className="start-tile__busy">
              <span className="spinner" />
            </span>
          ) : null}
          {occupant?.owner.kind === "agent" ? (
            <span className="start-tile__task start-tile__task--agent">
              <AgentOccupantGlyph connectionId={occupant.owner.connectionId} />
              {occupant.acting ? <WorkingRing /> : null}
            </span>
          ) : occupant ? (
            <span className="start-tile__task">
              {occupant.acting ? (
                <WorkingRing mark={threadMark(occupant.owner.threadId, snapshot)} />
              ) : null}
              <TaskMark mark={threadMark(occupant.owner.threadId, snapshot)} size={16} />
            </span>
          ) : null}
          {item.tabs > 1 ? <span className="start-tile__count">{item.tabs}</span> : null}
        </span>
        <span className="start-tile__name">{item.name}</span>
        {detail ? <span className="start-tile__where">{detail}</span> : null}
      </button>
      <button
        aria-disabled={!pinnable || undefined}
        aria-label={`Favorite ${item.name}`}
        aria-pressed={pinned}
        className="start-tile__pin"
        onClick={pinnable ? onPin : undefined}
        tabIndex={-1}
        title={
          pinned ? "Remove from Favorites" : pinnable ? "Add to Favorites" : startPagePinLimitReason
        }
        type="button"
      >
        <Icon name="star" />
      </button>
    </li>
  );
}

function TileArt({
  hostClient,
  item,
}: {
  readonly hostClient: HostClient;
  readonly item: StartPageItem;
}) {
  const { art } = item;
  switch (art.kind) {
    case "site":
      return (
        <span className="start-tile__plate start-tile__site">
          <SiteMark
            name={item.name}
            favicon={hostClient.browserHistory.icon(
              hostClient.browserHistory.iconRef(art.profileId, art.origin),
            )}
          />
        </span>
      );
    case "opensteer-app":
      return (
        <OwnAppMark className="start-tile__own-app" hostClient={hostClient} plugin={art.plugin} />
      );
    case "app":
      return art.app.target.kind === "app" ? (
        <span className="start-tile__app">
          <AppMark
            iconPng={art.app.iconPng ?? undefined}
            identity={art.app.target.app}
            machineId={art.app.machineId}
          />
        </span>
      ) : null;
    case "phone":
      return (
        <span className="start-tile__plate start-tile__phone">
          <Icon name="phone" />
        </span>
      );
  }
}

/**
 * What a tile offers besides opening: keep it in Favorites or let it go, a Mac app's own
 * windows when it has several, and for a site the profile's history.
 */
function TileMenuPopover({
  hostClient,
  menu,
  onClearHistory,
  onClose,
  onOpen,
  onPin,
  pinnable,
  pinned,
  profileName,
}: {
  readonly hostClient: HostClient;
  readonly menu: TileMenu;
  readonly onClearHistory: () => void;
  readonly onClose: () => void;
  readonly onOpen: (result: StartPageResult) => void;
  readonly onPin: () => void;
  readonly pinnable: boolean;
  readonly pinned: boolean;
  readonly profileName: string;
}) {
  const { item } = menu;
  const app = item.art.kind === "app" ? item.art.app : null;
  const [windows, setWindows] = useState<readonly OwnerWindowInfo[]>([]);
  useEffect(() => {
    if (!app || app.target.kind !== "app" || !item.result.available) return;
    let cancelled = false;
    void hostClient.listComputerAppWindows(app.machineId, app.target.app).then(
      (listed) => {
        if (!cancelled) setWindows(listed);
      },
      () => {
        if (!cancelled) setWindows([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [app, hostClient, item.result.available]);
  return (
    <Popover
      anchor={menu.anchor}
      at={menu}
      className="popover--surface start-tile-menu"
      label={item.name}
      onClose={onClose}
    >
      <div className="picker__section">
        <button
          className="picker__row"
          disabled={!pinnable}
          onClick={onPin}
          role="menuitem"
          type="button"
        >
          <span className="picker__check picker__check--icon">
            <Icon name="star" />
          </span>
          {pinnable ? (
            <span className="picker__label">
              {pinned ? "Remove from Favorites" : "Add to Favorites"}
            </span>
          ) : (
            <span className="picker__label-stack">
              <span className="picker__label">Add to Favorites</span>
              <span className="picker__detail">{startPagePinLimitReason}</span>
            </span>
          )}
        </button>
      </div>
      {app && app.target.kind === "app" && windows.length > 1 ? (
        <div className="picker__section">
          {windows.map((window) => {
            const title = window.title || "Untitled window";
            return (
              <button
                aria-label={`${app.name} — ${title}`}
                className="picker__row"
                key={window.windowId}
                onClick={() =>
                  onOpen({
                    key: item.key,
                    kind: "app",
                    title: `${app.name} — ${title}`,
                    detail: item.provenance,
                    label: "Open window",
                    available: true,
                    app,
                    action: {
                      kind: "open-tab",
                      target: {
                        kind: "window",
                        computerId: DeviceIdSchema.parse(app.machineId),
                        windowId: window.windowId,
                      },
                    },
                  })
                }
                role="menuitem"
                type="button"
              >
                <span className="picker__label-stack">
                  <span className="picker__label">{title}</span>
                  {window.minimized ? (
                    <span className="picker__detail">Minimized</span>
                  ) : window.onScreen === false ? (
                    <span className="picker__detail">Other Space</span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      {item.kind === "site" ? (
        <div className="picker__section">
          <button className="picker__row" onClick={onClearHistory} role="menuitem" type="button">
            <span className="picker__check picker__check--icon">
              <Icon name="trash" />
            </span>
            <span className="picker__label-stack">
              <span className="picker__label">Clear browsing history</span>
              <span className="picker__detail">For {profileName}</span>
            </span>
          </button>
        </div>
      ) : null}
    </Popover>
  );
}

/** Arrow keys between tiles: the nearest tile that way, by where it is on screen. */
function moveBetweenTiles(from: HTMLElement, key: string, root: HTMLElement | null): boolean {
  if (!root) return false;
  const a = from.getBoundingClientRect();
  const ax = a.left + a.width / 2;
  const ay = a.top + a.height / 2;
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  let best: HTMLElement | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const tile of root.querySelectorAll<HTMLElement>("[data-start-tile]")) {
    if (tile === from) continue;
    const b = tile.getBoundingClientRect();
    const dx = b.left + b.width / 2 - ax;
    const dy = b.top + b.height / 2 - ay;
    const ahead =
      key === "ArrowRight"
        ? dx > 4
        : key === "ArrowLeft"
          ? dx < -4
          : key === "ArrowDown"
            ? dy > 4
            : dy < -4;
    if (!ahead) continue;
    // Along a row first; down and up keep to the column.
    const score = horizontal ? Math.abs(dx) + Math.abs(dy) * 4 : Math.abs(dy) * 2 + Math.abs(dx);
    if (horizontal && Math.abs(dy) > a.height / 2) continue;
    if (score < bestScore) {
      best = tile;
      bestScore = score;
    }
  }
  best?.focus();
  return best !== null;
}

/* ---- Browse with ---- */

function BrowseWithMenu({
  anchor,
  noRoom,
  creationError,
  choice,
  creating,
  firstRun,
  hereIcon,
  onAddProfile,
  onCreateLocal,
  onClose,
  onManage,
  onPick,
  profiles,
}: {
  readonly anchor: HTMLElement;
  readonly choice: BrowserIdentityChoice;
  readonly creating: boolean;
  readonly creationError: string | undefined;
  readonly firstRun: boolean;
  readonly hereIcon: IconName;
  readonly onAddProfile: () => void;
  /** Offered while this computer keeps no profile of its own. */
  readonly onCreateLocal: (() => void) | null;
  readonly noRoom: string | null;
  readonly onClose: () => void;
  readonly onManage: () => void;
  readonly onPick: (identity: BrowserIdentityChoice) => void;
  readonly profiles: readonly StartPageProfileChoice[];
}) {
  const common = commonProfileDevice(profiles);
  return (
    <Popover
      anchor={anchor}
      align="end"
      below
      className="popover--surface popover--profiles"
      label={common ? `Browse with · ${common.name}` : "Browse with"}
      onClose={onClose}
    >
      <div className="picker__section">
        {common && (
          <span aria-hidden className="picker__heading">
            <DeviceLabel device={common} />
          </span>
        )}
        {profiles.map((profile) => {
          const checked = sameIdentity(profile.identity, choice);
          return (
            <button
              aria-checked={checked}
              className="picker__row"
              key={profile.identity.kind === "profile" ? profile.identity.profileId : "guest"}
              onClick={() => onPick(profile.identity)}
              role="menuitemradio"
              type="button"
            >
              <ProfileAvatar identity={profile.presentation} size={18} />
              <span className="picker__label" dir="auto" title={profile.presentation.name}>
                {profile.presentation.name}
              </span>
              {profile.device && !common ? (
                <DeviceLabel className="picker__device" device={profile.device} />
              ) : null}
              <span className="picker__tick">{checked ? <Icon name="check" /> : null}</span>
            </button>
          );
        })}
      </div>
      <div className="picker__section">
        <button
          className="picker__row"
          disabled={creating || !!noRoom}
          onClick={onAddProfile}
          role="menuitem"
          type="button"
        >
          <span className="picker__check picker__check--icon">
            <Icon name="plus" />
          </span>
          <span className="picker__label-stack">
            <span className="picker__label">New profile</span>
            {noRoom && <span className="picker__detail">{noRoom}</span>}
          </span>
        </button>
        <InlineFailure>{creationError}</InlineFailure>
        {onCreateLocal ? (
          <button
            className="picker__row"
            disabled={creating}
            onClick={onCreateLocal}
            role="menuitem"
            type="button"
          >
            <span className="picker__check picker__check--icon">
              <Icon name={hereIcon} />
            </span>
            <span className="picker__label">{createLocalProfileLabel}</span>
          </button>
        ) : null}
        {firstRun ? null : (
          <button className="picker__row" onClick={onManage} role="menuitem" type="button">
            <span className="picker__check picker__check--icon">
              <Icon name="settings" />
            </span>
            <span className="picker__label">Manage profiles…</span>
          </button>
        )}
      </div>
    </Popover>
  );
}
