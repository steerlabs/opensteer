import { classifyClientFailure, clientScopeKey } from "@opensteer/client/connections";
import {
  workspaceBrowsers,
  hostedIdentity,
  actingOccupants,
  tabAskStep,
  tabAsleepAfterAnswer,
  tabViewerStands,
  type TabAsk,
} from "@opensteer/client/host";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation } from "react-router";
import type { ReactNode } from "react";
import type { HostClient, HostedBrowser, PlaceItem, PlaceListSource } from "@opensteer/client/host";
import { placeOf } from "@opensteer/client/host";
import { BrowserSurfaceIdSchema, type TabId, type WorkOwner } from "@opensteer/core";
import {
  useClientConnection,
  useHostedLaunch,
  useHostedPage,
  useHostSelector,
  useHostSelectorWhen,
  useOwnerViewReconnect,
  usePlace,
  usePlaceActivity,
  useTabRead,
  useTabSource,
} from "@opensteer/client/react";
import { HostedBrowserView } from "../browser/hosted-browser.js";
import { preconnectWebMediaViewer } from "../../media/media-viewer-registry.js";
import { usePageVisible } from "../../ui-utils.js";
import {
  BrowserOpening,
  BrowserOpeningStill,
  PlaceBrowserView,
  type BrowserChromeSignIn,
} from "../browser/browser-view.js";
import { BrowserToolbar } from "../browser/browser-chrome.js";
import { desktopBridge } from "../../desktop/desktop-bridge.js";
import { useHereId } from "../computers/here.js";
import { Icon } from "../icon.js";
import { useToastToolbar } from "../toast.js";
import { SidebarRestoreButton, useSidebarPutAway } from "../sidebar-chrome.js";
import { ChatToggle } from "./chat-toggle.js";
import { AppTab } from "./app-tab.js";
import { useListedBrowserPresentations } from "./identity.js";
import { OwnerView } from "./owner-view.js";
import { StartPage } from "./start-page.js";
import { TaskAppWatchPane } from "./task-app-watch.js";
import { useWatchPlaceWait } from "./watch-follow.js";
import {
  captureLocalDesktopPreview,
  destinationPlaceKey,
  localOpening,
  registerOpening,
  startPageLink,
  startPageOpening,
  startPageOrigin,
  ownerPath,
  workOwnerAt,
  type StartPageLink,
} from "./navigation.js";
import { OccupantMarks } from "./occupant-marks.js";
import { TabStrip } from "./tab-strip.js";
import { useTaskDirectory, type TaskDirectory } from "./task-directory.js";
import { useWorkspace, useWorkspaceAttention } from "./workspace-context.js";

/**
 * The middle: the one raised object, showing exactly the place the address
 * names. It is mounted above the conversation routes, so changing
 * conversation never remounts it; it never picks another place by itself
 * (the address does, when the place goes: [succession](./place-succession.ts)).
 */
export const PlaceStage = memo(function PlaceStage({
  chromeSignIn,
  hostClient,
  hostConnected,
  onReportError,
}: {
  readonly chromeSignIn: BrowserChromeSignIn | null;
  readonly hostClient: HostClient;
  readonly hostConnected: boolean;
  readonly onReportError: (error: unknown) => void;
}) {
  const { drawer, phone, work } = useWorkspace();
  const directory = useTaskDirectory(hostClient);
  const login = clientScopeKey(useClientConnection(hostClient.connection).scope);
  // The sidebar put away on a wide window: the tabs stand across the top, and the way back to the
  // sidebar and the conversation's toggle stand at the strip's two ends instead of the place's bar.
  const tabStrip = useSidebarPutAway() && work && !phone;
  const toggle = phone ? null : <ChatToggle hostClient={hostClient} />;
  const leading = drawer ? <DrawerButton /> : tabStrip ? null : <SidebarRestoreButton />;
  const trailing = tabStrip ? null : toggle;
  return (
    <>
      {tabStrip ? (
        <TabStrip directory={directory} hostClient={hostClient} trailing={toggle} />
      ) : null}
      <SelectedPlace
        key={login}
        chromeSignIn={chromeSignIn}
        directory={directory}
        hostClient={hostClient}
        hostConnected={hostConnected}
        leading={leading}
        onReportError={onReportError}
        trailing={trailing}
      />
      <AppTabs
        directory={directory}
        hostClient={hostClient}
        leading={leading}
        trailing={trailing}
      />
    </>
  );
});

function readPluginPlaces(source: PlaceListSource): readonly PlaceItem[] {
  const plugins: PlaceItem[] = [];
  for (const id of source.tabs.strip.ordered) {
    const tab = source.tabs.get(id);
    if (tab?.kind === "plugin") plugins.push(placeOf(tab, source.browserProfiles));
  }
  return plugins;
}

function samePluginPlaces(left: readonly PlaceItem[], right: readonly PlaceItem[]): boolean {
  return left.length === right.length && left.every((place, index) => place === right[index]);
}

/** Kept in the order first shown, never the list's: moving an iframe reloads it. */
function AppTabs({
  directory,
  hostClient,
  leading,
  trailing,
}: {
  readonly directory: TaskDirectory;
  readonly hostClient: HostClient;
  readonly leading: ReactNode;
  readonly trailing: ReactNode;
}) {
  const { selection } = useWorkspace();
  const source = useTabSource(hostClient);
  const pluginPlaces = useTabRead(source, readPluginPlaces, samePluginPlaces);
  const open = useMemo(
    () => new Map(pluginPlaces.map((place) => [place.key as string, place] as const)),
    [pluginPlaces],
  );
  const selected =
    selection.kind === "place" && open.has(selection.destination.tabId)
      ? selection.destination.tabId
      : null;
  const shown = useRef(new Set<string>());
  for (const tabId of shown.current) if (!open.has(tabId)) shown.current.delete(tabId);
  if (selected && open.has(selected)) shown.current.add(selected);
  return [...shown.current].map((tabId) => {
    const isSelected = tabId === selected;
    return (
      <AppTab
        directory={isSelected ? directory : null}
        hostClient={hostClient}
        key={tabId}
        leading={isSelected ? leading : null}
        place={open.get(tabId)!}
        selected={isSelected}
        trailing={isSelected ? trailing : null}
      />
    );
  });
}

function sameBrowsers(a: readonly HostedBrowser[], b: readonly HostedBrowser[]) {
  return a.length === b.length && a.every((browser, index) => browser === b[index]);
}

/** Like AppTabs, preserve first-presentation order. A catalog row (or a Watch)
 * alone must never mount a person frame. SelectedPlace owns this list per login. */
function usePresentedBrowsers(client: HostClient, active: HostedBrowser | null) {
  const [shown, setShown] = useState<readonly HostedBrowser[]>([]);
  const kept = useHostSelectorWhen(
    client,
    shown.length > 0,
    (snapshot) =>
      shown.filter(
        (browser) =>
          browser === active ||
          (snapshot.browserPlacements.some(
            (p) => p.hosted?.browserId === browser.placement.browserId,
          ) &&
            snapshot.tabs.strip.ordered.some((id) => browser.guest(id))),
      ),
    shown,
    sameBrowsers,
  );
  const next = active && !kept.includes(active) ? [...kept, active] : kept;
  if (!sameBrowsers(shown, next)) setShown(next);
  return next;
}

function SelectedPlace({
  chromeSignIn,
  directory,
  hostClient,
  hostConnected,
  leading,
  onReportError,
  trailing,
}: {
  readonly chromeSignIn: BrowserChromeSignIn | null;
  readonly directory: TaskDirectory;
  readonly hostClient: HostClient;
  readonly hostConnected: boolean;
  readonly leading: ReactNode;
  readonly onReportError: (error: unknown) => void;
  readonly trailing: ReactNode;
}) {
  const { drawer, nav, phone, selection, localMachine, work } = useWorkspace();
  const toolbarRef = useToastToolbar();
  const presentations = useListedBrowserPresentations(hostClient);
  const pageVisible = usePageVisible();
  const { pathname, state: entryState } = useLocation();
  // Whose work the middle shows the place of: the task open, or the connected agent whose view is.
  const owner = useMemo(() => workOwnerAt(pathname), [pathname]);
  const watchPlaceWait = useWatchPlaceWait(
    hostClient,
    owner?.kind === "agent" ? owner.connectionId : null,
  );
  const known = useRef<PlaceItem | null>(null);
  const placeKey = selection.kind === "place" ? destinationPlaceKey(selection.destination) : null;
  const live = usePlace(hostClient, placeKey) ?? null;
  const hosted = useHostedPage(hostClient, placeKey);
  // The create reply releases the launch before navigation selects the tab. Defer
  // that render with the router so the same iframe and one-use grant survive.
  const openingHosted = useDeferredValue(useHostedLaunch(hostClient));
  const frame = openingHosted ?? hosted;
  const frameTab = hostedIdentity(placeKey ?? undefined) !== null;

  const activity = usePlaceActivity(hostClient, placeKey ?? "");
  const liveOccupants = useMemo(
    () => (live ? actingOccupants(live.occupants, activity) : null),
    [live, activity],
  );
  const viewer = useHostSelector(hostClient, () => {
    const bound =
      placeKey === null ? null : workspaceBrowsers(hostClient).forTab(placeKey).tabViewer(placeKey);
    return bound?.kind === "page" && bound.surfaceId !== placeKey ? null : bound;
  });
  const here = useHereId();
  const opening = placeKey ? localOpening(hostClient, placeKey) : undefined;
  useLayoutEffect(() => {
    if (!opening || !pageVisible || placeKey === null) return;
    return () => captureLocalDesktopPreview(hostClient, placeKey);
  }, [hostClient, opening, pageVisible, placeKey]);
  const local =
    !!opening ||
    (!!desktopBridge()?.browserPresentation &&
      live?.kind === "page" &&
      !!here &&
      live.tab.computer.computerId === here);
  // A reconnect can temporarily remove this device's viewer. Retain only
  // this exact local tab's binding, and only inside the same client.
  const retained = useRef<{ client: HostClient; key: string; session: string } | null>(null);
  if (
    !local ||
    retained.current?.client !== hostClient ||
    retained.current.key !== placeKey ||
    live?.tab.state === "asleep" ||
    (live?.tab.state === "unavailable" && live.tab.unavailableCode !== "computer-offline")
  )
    retained.current = null;
  if (
    local &&
    placeKey &&
    viewer?.kind === "page" &&
    live &&
    (live.tab.state === "open" || live.tab.unavailableCode === "computer-offline")
  )
    retained.current = { client: hostClient, key: placeKey, session: viewer.sessionId };
  const pageSession =
    viewer?.kind === "page"
      ? viewer.sessionId
      : (opening?.sessionId ?? retained.current?.session ?? null);
  const [activation, setActivation] = useState<{
    readonly tabId: string;
    readonly state: "activating" | "failed";
    readonly message?: string;
    /** The ask this state belongs to: only its own answer may end it. */
    readonly request?: unknown;
  } | null>(null);
  const [retry, setRetry] = useState(0);
  // The person's Open of this tab: spent by its first activation, renewed by Try again or Reopen.
  // Only it may wake a phone; reactivating an expired view never does.
  const open = useRef({ tabId: placeKey, wake: true, retries: 0 });
  if (open.current.tabId !== placeKey) open.current = { tabId: placeKey, wake: true, retries: 0 };
  const tabState = live?.tab.state;
  const kind = live?.kind;
  const reconnect = useOwnerViewReconnect(
    hostClient,
    pageVisible &&
      (kind === "window" || kind === "phone") &&
      (tabState !== "unavailable" || live?.tab.unavailableCode === "computer-offline")
      ? placeKey
      : null,
  );
  // V8: this device's last answered ask for the tab in the middle, with what its answer said of
  // the tab and the Try again it answered. What comes next is decided by it and the tab's row.
  const [ask, setAsk] = useState<{
    readonly tabId: string;
    readonly retry: number;
    readonly answer: TabAsk;
  } | null>(null);
  const askOf = ask?.tabId === placeKey ? ask : null;
  // Selecting a tab opens (or wakes) this device's view of it; an unavailable tab says why instead.
  // A viewer this device's own ask did not answer stands as long as its tab is open.
  const step =
    viewer === null
      ? ("ask-again" as const)
      : askOf
        ? tabAskStep(viewer, askOf.answer, live?.tab)
        : tabViewerStands(viewer, tabState, {
              local: local && tabState === "open",
              residency: live?.tab.residency,
            })
          ? ("show" as const)
          : ("ask-again" as const);
  // A tab still asleep after its answer is asked for again only by Try again. Nothing asks while
  // the page is hidden: the Home lets a tab nobody sees sleep, and asking would wake it again.
  // The moment the page is seen, it asks.
  const needsActivation =
    !frameTab &&
    !frame &&
    pageVisible &&
    placeKey !== null &&
    !!kind &&
    (!(local || opening) || hostConnected) &&
    kind !== "plugin" &&
    tabState !== "unavailable" &&
    (step === "ask-again" || (step === "asleep" && askOf?.retry !== retry));
  // A re-render, StrictMode or a second opening while one activation is on its way joins it.
  const pendingActivation = useRef<{
    readonly tabId: string;
    readonly done: Promise<unknown>;
    answeredState: TabAsk["answeredState"];
  } | null>(null);
  useLayoutEffect(() => {
    if (!needsActivation || placeKey === null || reconnect.getSnapshot() !== "idle") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = pendingActivation.current;
    if (pending?.tabId !== placeKey) {
      const asked: {
        tabId: string;
        done: Promise<unknown>;
        answeredState: TabAsk["answeredState"];
      } = { tabId: placeKey, done: Promise.resolve(), answeredState: null };
      const wake = open.current.wake;
      if (wake) open.current.retries = 0;
      const activate = () =>
        workspaceBrowsers(hostClient)
          .forTab(placeKey)
          .activateTab(placeKey, {
            wake,
            answered: (tab) => {
              asked.answeredState = tab.state;
            },
          });
      const registration = registerOpening(hostClient, placeKey);
      asked.done = registration ? registration.then(activate) : activate();
      const done = asked.done;
      open.current.wake = false;
      pending = pendingActivation.current = asked;
      const settled = () => {
        if (pendingActivation.current === pending) pendingActivation.current = null;
      };
      done.then(settled, settled);
    }
    const answered = pending;
    setActivation({ tabId: placeKey, state: "activating", request: answered });
    // An activation this run began ends with its answer even when the run was left: a tab that
    // turned unavailable on its way (its app quit) asks nothing more, and must not say Opening.
    // Only its own: a newer ask of the same tab keeps saying Opening until its own answer.
    const ended = () =>
      setActivation((current) =>
        current?.request === answered && current.state === "activating" ? null : current,
      );
    pending.done.then(
      () => {
        if (cancelled) {
          ended();
          return;
        }
        open.current.retries = 0;
        setActivation(null);
        setAsk({
          tabId: placeKey,
          retry,
          answer: {
            answeredState: answered.answeredState,
            rowAtAnswer: hostClient.getSnapshot().tabs.get(placeKey as TabId),
          },
        });
      },
      (error: unknown) => {
        if (cancelled) {
          ended();
          return;
        }
        // The page is already open here. Retry only its Host binding, never the navigation.
        const delay = [500, 1_000][open.current.retries];
        if (
          delay !== undefined &&
          localOpening(hostClient, placeKey)?.sessionId &&
          classifyClientFailure(error).retryable
        ) {
          ended();
          open.current.retries += 1;
          timer = setTimeout(() => setRetry((value) => value + 1), delay);
          return;
        }
        setActivation({ tabId: placeKey, state: "failed", message: "This tab could not open." });
      },
    );
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [hostClient, needsActivation, placeKey, reconnect.getSnapshot, retry]);
  const activationError = opening?.failed
    ? "This page could not open on this computer."
    : activation?.tabId === placeKey && activation.state === "failed"
      ? (activation.message ?? null)
      : step === "asleep" && !(activation?.tabId === placeKey && activation.state === "activating")
        ? tabAsleepAfterAnswer
        : null;
  // Keep the handshake through activation and the first layout of the bound target.
  const remotePage =
    !frameTab &&
    !frame &&
    pageVisible &&
    live?.kind === "page" &&
    tabState !== "unavailable" &&
    live.tab.computer.computerId !== localMachine?.machineId &&
    !activationError;
  useLayoutEffect(() => {
    if (remotePage) return preconnectWebMediaViewer(hostClient);
    return undefined;
  }, [hostClient, remotePage, placeKey]);
  const reopenView = useCallback(async () => {
    reconnect.reset();
    if (placeKey !== null)
      await workspaceBrowsers(hostClient).forTab(placeKey).activateTab(placeKey, { wake: true });
  }, [hostClient, placeKey, reconnect.reset]);
  // Keep the current chrome for the close transition, then release the row.
  const place = live ?? (known.current?.key === placeKey ? known.current : null);
  known.current = live;
  // The window is named for the tab in the middle, as a browser's window is.
  const windowTitle =
    selection.kind === "place" && place ? `${place.title} — Opensteer` : "Opensteer";
  useEffect(() => {
    document.title = windowTitle;
  }, [windowTitle]);
  useEffect(
    () => () => {
      document.title = "Opensteer";
    },
    [],
  );

  const openMark = useCallback(
    (owner: WorkOwner) => {
      if (place) nav.showPlaceWithConversation(place.destination, ownerPath(owner));
    },
    [nav, place],
  );
  const markPlaces = useMemo(() => (placeKey ? [placeKey] : []), [placeKey]);
  const markFallback = useCallback(
    () => document.querySelector<HTMLElement>(".place .browser-address__input, .place button"),
    [],
  );
  // Who is there now: an ended place has nobody in it. Beside the sidebar or under the tab strip
  // the tab itself wears the marks, so the bar repeats them only where no tab shows (a drawer).
  const marks =
    drawer && live && liveOccupants ? (
      <OccupantMarks
        className="place__marks"
        directory={directory}
        fallbackFocus={markFallback}
        onOpen={openMark}
        occupants={liveOccupants}
        placeTitle={live.title}
        places={markPlaces}
        size={20}
      />
    ) : null;

  const active = frame && (openingHosted || live?.kind === "page") ? frame : null;
  const browsers = usePresentedBrowsers(hostClient, active);
  // Keep both slots stable when the launcher gives way to a page. The first
  // slot owns the local surface and the second owns the hosted documents.
  function stage(content: ReactNode) {
    return (
      <>
        {content}
        {browsers.map((browser) => (
          <HostedBrowserView
            key={browser.placement.browserId}
            browser={browser}
            client={hostClient}
            selected={browser === active}
            tabId={
              live?.kind === "page" && hosted === browser && browser === active
                ? live.tab.tabId
                : null
            }
            leading={browser === active ? leading : null}
            trailing={
              browser === active ? (
                <>
                  {marks}
                  {trailing}
                </>
              ) : null
            }
            visible={browser === active && pageVisible && (work || !!openingHosted)}
            compact={phone}
            onLeavePage={leaveToComposer}
            onReportError={onReportError}
          />
        ))}
      </>
    );
  }
  if (active) return stage(null);
  if (opening && place?.kind === "page" && !pageSession) {
    const url = opening.nextUrl ?? opening.input.url;
    const retryOpening = () => {
      opening.retryOpen?.();
      setRetry((value) => value + 1);
    };
    return stage(
      <section aria-label={place.title} data-place-key={placeKey} className="place place--page">
        <div className="browser-view" data-browser-tab={place.key}>
          <BrowserToolbar
            activeTab={{ active: true, id: place.key, title: place.title, url }}
            leading={leading}
            trailing={trailing}
            compact={phone}
            disabled
            addressEnabled
            localAddress
            loading={!activationError}
            progress={0.15}
            syncing={!hostConnected}
            omnibox={{
              hostClient,
              choice: place.tab.profile
                ? { kind: "profile", profileId: place.tab.profile.profileId }
                : { kind: "guest" },
            }}
            onBack={() => {}}
            onForward={() => {}}
            onReload={() => {}}
            onNavigate={(next) => {
              opening.nextUrl = next;
              hostClient.patchLocalTab(place.key, { pendingUrl: next });
              if (activationError) retryOpening();
            }}
          />
          <div className="browser-stage">
            <div className="place-state" role="status">
              {activationError ? (
                <>
                  <p className="place-state__title">{activationError}</p>
                  <button className="btn btn--small" type="button" onClick={retryOpening}>
                    Try again
                  </button>
                </>
              ) : (
                <BrowserOpening address={url} />
              )}
            </div>
          </div>
        </div>
      </section>,
    );
  }
  if (nav.pendingPlace !== null) {
    return stage(
      <section aria-label="Opening tab" className="place place--page">
        <div className="browser-view">
          <div className="browser-toolbar surface-row">
            {leading}
            <span className="browser-pending-address">{nav.pendingPlace}</span>
            {trailing}
          </div>
          <div className="browser-stage">
            <div className="place-state" role="status">
              <BrowserOpening address={nav.pendingPlace} />
            </div>
          </div>
        </div>
      </section>,
    );
  }
  if (selection.kind === "talk") return stage(null);
  if (selection.kind === "launcher") {
    if (watchPlaceWait && startPageOpening(entryState) === "") {
      return stage(
        <section aria-label="Watch" className="place place--page">
          <div className="browser-toolbar surface-row">
            {leading}
            {trailing}
          </div>
          <div className="browser-stage">
            <div className="place-state" role="status">
              {watchPlaceWait === "waiting"
                ? "Waiting for the agent’s page…"
                : "The agent’s work ended before anything was available to watch."}
            </div>
          </div>
        </section>,
      );
    }
    const startPage = (
      <section aria-label="New tab" className="place place--launcher">
        <StartPageSlot hostClient={hostClient} leading={leading} trailing={trailing} />
      </section>
    );
    // A start page the person asked for (New tab) is one. Otherwise a task whose agent is using
    // a Mac app shows that app where the launcher would be: Watch, the monitor button, a reload.
    if (startPageOpening(entryState) !== "") return stage(startPage);
    return stage(
      <TaskAppWatchPane
        fallback={startPage}
        hostClient={hostClient}
        hostConnected={hostConnected}
        leading={leading}
        onTakeOver={(target) => {
          // Their own view of the same window, as a tab of theirs; a later choice supersedes it.
          const show = nav.beginPlaceOperation({ replace: true, byPerson: true });
          void hostClient
            .openTab(target)
            .then((tab) => show({ kind: "tab", tabId: tab.tabId }), onReportError);
        }}
        owner={owner}
        trailing={trailing}
        visible={pageVisible}
      />,
    );
  }
  const { destination } = selection;
  if (place?.kind === "plugin") return stage(null);
  // The address is the person's to type; a tab id it names is checked before use.
  const tabId = BrowserSurfaceIdSchema.safeParse(destination.tabId).data ?? null;
  return stage(
    <section
      aria-label={place?.title ?? "Tab"}
      className={`place place--${place?.kind ?? "tab"}`}
      data-place-key={placeKey ?? ""}
    >
      {place?.kind === "window" || place?.kind === "phone" ? (
        <OwnerView
          hostClient={hostClient}
          hostConnected={hostConnected}
          key={placeKey}
          leading={leading}
          machineId={place.device.machineId}
          marks={marks}
          onReopen={reopenView}
          opening={activation?.tabId === placeKey && activation.state === "activating"}
          phone={place.kind === "phone"}
          place={place}
          reconnect={reconnect}
          source={
            (viewer?.kind === "window" || viewer?.kind === "phone") && viewer.view
              ? {
                  kind: "owner-view",
                  viewId: viewer.view.viewId,
                  generation: viewer.view.generation,
                }
              : null
          }
          trailing={trailing}
        />
      ) : place?.kind === "page" && tabId && !pageSession ? (
        <div className="browser-view">
          <div className="browser-toolbar surface-row" ref={toolbarRef}>
            {leading}
            <span className="launcher__spacer" />
            {trailing}
          </div>
          <div className="browser-stage">
            {live && pageVisible && !place.unavailableReason && !activationError ? (
              <BrowserOpeningStill hostClient={hostClient} tabId={tabId} />
            ) : null}
            <div className="place-state" role="status">
              {place.unavailableReason || activationError ? (
                <>
                  <p className="place-state__title">{place.unavailableReason ?? activationError}</p>
                  {activationError ? (
                    <button
                      className="btn btn--small"
                      onClick={() => {
                        open.current.wake = true;
                        setRetry((value) => value + 1);
                      }}
                      type="button"
                    >
                      Try again
                    </button>
                  ) : null}
                </>
              ) : (
                <BrowserOpening
                  address={place.asleep ? (place.tab.url ?? place.title) : place.title}
                  waking={place.asleep}
                />
              )}
            </div>
          </div>
        </div>
      ) : place?.kind === "page" && tabId && pageSession ? (
        <PlaceBrowserView
          activationError={activationError}
          localSessionId={opening?.sessionId}
          chromeSignIn={chromeSignIn}
          connected={hostConnected}
          lastingReason={
            local && place.tab.unavailableCode === "computer-offline" && pageSession
              ? null
              : place.unavailableReason
          }
          onRetry={() => {
            open.current.wake = true;
            setRetry((value) => value + 1);
          }}
          compact={phone}
          marks={marks}
          hostClient={hostClient}
          leading={leading}
          onLeavePage={leaveToComposer}
          onReportError={onReportError}
          place={place}
          presentation={presentations.byTab.get(tabId) ?? null}
          sessionId={pageSession}
          tabId={tabId}
          trailing={trailing}
          visible={pageVisible}
        />
      ) : (
        <div className="browser-view">
          <div className="browser-toolbar surface-row" ref={toolbarRef}>
            {leading}
            <span className="launcher__spacer" />
            {trailing}
          </div>
          <div className="browser-stage">
            <div className="place-state" role="status">
              <p className="place-state__title">This tab isn’t available</p>
            </div>
          </div>
        </div>
      )}
    </section>,
  );
}

/**
 * The start page, fresh for each opening and kept through a change of
 * conversation, which carries no history state of its own: the opening's id,
 * the place it was opened from and any link it opens are read once, as it opens.
 */
function StartPageSlot({
  hostClient,
  leading,
  trailing,
}: {
  readonly hostClient: HostClient;
  readonly leading: ReactNode;
  readonly trailing: ReactNode;
}) {
  const { state } = useLocation();
  const opening = useRef<{
    readonly id: string;
    readonly from: string | null;
    readonly link: StartPageLink | null;
  } | null>(null);
  const id = startPageOpening(state);
  if (opening.current === null || (id !== "" && id !== opening.current.id))
    opening.current = { id, from: startPageOrigin(state), link: startPageLink(state) };
  return (
    <StartPage
      link={opening.current.link}
      from={opening.current.from}
      hostClient={hostClient}
      key={opening.current.id}
      leading={leading}
      trailing={trailing}
    />
  );
}

/** F6 from inside a page hands the keyboard to the conversation's composer. */
function leaveToComposer() {
  const composer = document.querySelector<HTMLElement>("[data-composer-input]");
  if (composer) composer.focus();
  else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

/** Below 1200px: the sidebar's way in, carrying how many tasks need the reader. */
/** `countYield` is the rank at which a bar may give up the count for room; the sidebar shows it too. */
export function DrawerButton({ countYield }: { readonly countYield?: number } = {}) {
  const { openDrawer } = useWorkspace();
  const count = useWorkspaceAttention();
  return (
    <button
      aria-controls="app-sidebar"
      aria-label={count > 0 ? `Open sidebar, ${count} waiting for your answer` : "Open sidebar"}
      className="drawer-btn"
      onClick={openDrawer}
      type="button"
    >
      <Icon name="panel" />
      {count > 0 ? (
        <span aria-hidden className="side-needs side-needs--inline" data-yield={countYield}>
          <span className="side-needs__bang">!</span>
          {count}
        </span>
      ) : null}
    </button>
  );
}
