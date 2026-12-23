import { clientScopeKey, type ClientScope } from "@opensteer/client/connections";
import { DesktopWebLinkDeliverySchema } from "@opensteer/protocol/desktop";
import { VoiceAsk } from "./voice-ask.js";
import { VoiceIsland } from "./voice.js";
import { WorkspaceVoice } from "./workspace/voice-navigation.js";
import {
  hostMessageOutbox,
  assertMessageLogin,
  changedTaskDraft,
  startAccountSignIn,
  type AccountSignInFlow,
  type RequestedSignIn,
  type LoopbackAuthRelay,
} from "@opensteer/client/host";
import {
  desktopWebLinksReady,
  openDesktopWebLink,
  receiveDesktopWebLinks,
  webLinkSelection,
  type WebLinkFailureActions,
} from "../desktop/web-links.js";
import { openWorkspaceWebLink } from "./workspace/start-page.js";
import { DownloadFeedback } from "./browser/browser-downloads.js";
import { provisionalThreadTitle, RequestIdSchema, type TaskGroupId } from "@opensteer/core";
import { useNativeBrowserOverlay } from "./native-browser-overlays.js";
import {
  createContext,
  useCallback,
  useDeferredValue,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { Outlet, useLocation, useNavigate } from "react-router";
import {
  DesktopNotificationTargetSchema,
  DesktopUseComputerViewInputSchema,
  type DeploymentAccessSnapshot,
  type DesktopDeploymentSummary,
  type DesktopLocalExecutionStatus,
  type DesktopNotificationTarget,
  type OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import { type ExecutionPreferences, type ThreadAccessMode } from "@opensteer/core";
import { conversationPath, useMediaQuery } from "../ui-utils.js";
import {
  ConnectionGateScope,
  ShellConnectionPill,
  type ShellConnectionSource,
} from "./connection-shell.js";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { PointProvider } from "./point/point.js";
import { observeLocalExecutionStatus } from "../desktop/local-execution-status.js";
import { onNotificationActivated, showNotification } from "../desktop/notifications.js";
import { isReadingThread } from "./thread-reading.js";
import {
  canRespondToRequests,
  defaultThreadPlacement,
  machineSelfRunnerId,
  resolveBrowserChoice,
  reviewHostAction,
  sameStableHostSnapshot,
  threadPlacementOptions,
  unwrapRpcResult,
  type ExecutionChoice,
  type ExecutionSelection,
  type TabDestination,
  type HostClient,
  type HostSnapshot,
  type LocalRunnerIdentity,
  type ThreadPlacementOption,
  askTarget,
  attentionKnown,
  attentionTarget,
  readAskWithNoTask,
  taskAttention,
  heldThread,
  listedRowThreadId,
  mutationIdempotencyKey,
  taskAfter,
  taskDoneConfirmation,
  taskList,
  taskUnderWay,
} from "@opensteer/client/host";
import { agentsHomeOf } from "./agents-home.js";
import { Dialog } from "./dialog.js";
import {
  useHostedLaunch,
  useActionReview,
  useClientConnection,
  useHostSelector,
  useHostSelectorWhen,
} from "@opensteer/client/react";
import {
  sendMessageCommand,
  storageUnavailable,
  type PendingSubmission,
} from "../host/message-outbox.js";
import { Sidebar, type SidebarProps } from "./sidebar.js";
import {
  cleanTaskStartJournals,
  composerDrafts,
  reserveComposerTaskStart,
} from "./composer-drafts.js";
import { belongsToPreviousLogin, draftTaskStart, startTask } from "./home/task-start.js";
import { SidebarChromeProvider } from "./sidebar-chrome.js";
import { useChromeConnectEnvironment } from "./chrome/chrome-environment.js";
import { selectedDeploymentFrom } from "../desktop/desktop-deployment-selection.js";
import {
  WorkspaceProvider,
  useWorkspace,
  drawerQuery,
  type LocalMachine,
} from "./workspace/workspace-context.js";
import { WorkspaceLayout } from "./workspace/workspace-layout.js";
import { AppIconProvider } from "./computer-apps/app-icons.js";
import { PlaceStage } from "./workspace/place-stage.js";
import { usePlaceSuccession } from "./workspace/place-succession.js";
import { TabCloserProvider } from "./workspace/tab-closer.js";
import { ShortcutsHelp, useWorkspaceShortcuts } from "./workspace/shortcuts.js";
import { useNewTab } from "./workspace/start-page.js";
import {
  canonicalPlaceSearch,
  isSetupPath,
  placeSelection,
  rememberPlace,
  rememberedPlace,
  rememberedNewTab,
  agentViewPath,
  rememberedTalk,
  rememberNewTab,
  taskAt,
  workspaceSide,
  useSettingsOpen,
  useWorkspaceNavigation,
} from "./workspace/navigation.js";
import { needsYouSearchParam } from "./workspace/paths.js";
import { DeploymentOperationBanner } from "./deployment-operation.js";
import {
  ReviewInterface,
  type InterfaceSelection,
  StandardInterfaceNotice,
  WebInterfaceRefresh,
} from "./settings/sections/interface.js";
import { DeviceRemovedScreen } from "./devices/device-removed.js";
import {
  deviceNotificationsOn,
  migrateStoredDeviceNotificationsToDesktop,
} from "./devices/device-preferences.js";
import { FinishSetupBar, SetUpThisMac } from "./devices/set-up-this-mac.js";
import { DeviceConnectedNoticeBar } from "./devices/device-connected-notice-bar.js";
import { ThisDeviceProvider, useThisDeviceLifecycle } from "./devices/this-device.js";
import {
  PaneResizeHandle,
  usePersistedPaneSize,
  type PaneSizeRange,
} from "./pane-resize-handle.js";
import {
  AccountSignInAside,
  AccountSignInDialog,
  type AddHarnessAccount,
} from "./account-sign-in-dialog.js";
import { PluginConnectWindow, type PluginConnectInput } from "./plugins/plugin-connect.js";
import { useToast } from "./toast.js";
import { presentFailure } from "./use-action.js";
import { openAppLink } from "./apps/app-links.js";
import { browserHere, useBrowserHereFor } from "./computers/here.js";
import { thisComputerRunnerId } from "./this-computer.js";
import { addThisMacWish, forgetAddThisMac } from "./places/add-this-mac.js";

interface TaskStartDraft {
  readonly draftKey: string | null;
  readonly draftRevision: string | undefined;
  readonly confirmLegacy: boolean;
  readonly folder?: string | null;
  /** The group of the person's it starts in. */
  readonly groupId?: TaskGroupId | null;
  readonly scope: ClientScope | null;
}

export interface ShellContext {
  /**
   * Starts a task and keeps its first message, words and files, in the
   * outbox that delivers it. Failures are thrown for the caller's action.
   */
  createThreadAndSend: (
    message: PendingSubmission,
    selection: ExecutionSelection | null,
    accessMode: ThreadAccessMode,
    draft: TaskStartDraft,
  ) => Promise<{
    readonly id: string;
    readonly draftGeneration: string;
    readonly preserveDraft?: true;
  }>;
  defaultPlacement: ThreadPlacementOption | undefined;
  /**
   * The Desktop's deployment-access state, already filtered by one revision
   * guard at the app root. Every surface that needs it reads a selector from
   * this one value rather than opening its own subscription, so two sections of
   * one page can never disagree about which snapshot they are describing.
   * Null in a browser, where there is no Desktop to ask.
   */
  deploymentAccess: DeploymentAccessSnapshot | null;
  desktopBridge: OpensteerDesktopBridge | null;
  desktopDeployment: DesktopDeploymentSummary | null;
  /**
   * The one live read of the local execution preferences. Every surface that
   * seeds a selection from them or writes one back goes through this pair, so
   * two composers on one screen can never disagree about what was last used.
   */
  executionPreferences: ExecutionPreferences;
  /** False until initial environment, harness, and catalog resources have landed. */
  executionResourcesLoaded?: boolean | undefined;
  /** True when environment, harness, or catalog resource reads are unreadable. */
  executionResourcesUnreadable?: boolean | undefined;
  hostClient: HostClient;
  localExecutionStatus: DesktopLocalExecutionStatus | null;
  localRunner?: LocalRunnerIdentity | null;
  /** Returns from Settings to the workspace address left behind, or Home if opened there. */
  leaveSettings: () => void;
  openMobileNavigation: () => void;
  openInterfaceReview: (selection: InterfaceSelection) => void;
  /** Opens the window that connects an account to a plugin, over whatever is showing. */
  openPluginConnect: (input: PluginConnectInput) => void;
  addHarnessAccount: ((input: AddHarnessAccount) => void) | null;
  openHarnessAuthentication:
    | ((
        placement: ThreadPlacementOption,
        options?: { readonly methodId?: string; readonly request?: RequestedSignIn },
      ) => void)
    | null;
  /** Reads the account again; answers whether it was read, a failure having been shown already. */
  refreshHarnessCatalog: (placement: ThreadPlacementOption) => Promise<boolean>;
  placements: ThreadPlacementOption[];
  /** True while the Host realtime connection is connecting or reconnecting. */
  reconnecting?: boolean | undefined;
  rememberExecution: (choice: ExecutionChoice) => void;
  reportActionError: (error: unknown) => void;
  /** Marks shared Done or reopens a task; a refusal is reported here. */
  setTaskDone: (threadId: string, done: boolean) => void;
  /** Environments whose local Runner on this device is actively starting up. */
  startingEnvironmentIds?: ReadonlySet<string> | undefined;
  /** The Runner id supervised on this computer, when Desktop proves one. */
  thisMachineId?: string | null;
  /**
   * The stable projection (`sameStableHostSnapshot`) everywhere but Home and an open ask on a
   * call. A surface that shows a field it leaves out, or a thread field it does not compare,
   * selects that field itself with `useHostSelector`.
   */
  snapshot: HostSnapshot;
}

/**
 * The Deployment whose local Runner slot this window supervises, if any.
 *
 * Every Deployment a desktop attaches to has a slot — a Personal one reached
 * over its access route can be joined as a reachable computer. The one
 * exception is the Personal Deployment hosted on this very computer: its
 * Runner is the hosting computer, which nobody adds or removes.
 */
export function localRunnerSlotDeploymentId(input: {
  readonly desktopBridge: OpensteerDesktopBridge | null;
  readonly desktopDeployment: DesktopDeploymentSummary | null;
}): DesktopDeploymentSummary["id"] | null {
  const { desktopBridge, desktopDeployment } = input;
  if (desktopBridge === null || desktopDeployment === null) return null;
  // A Personal Deployment owns the computer it runs on.
  if (desktopDeployment.onThisComputer) return null;
  return desktopDeployment.id;
}

export const ShellContext = createContext<ShellContext | null>(null);

export function useShell(): ShellContext {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("The shell is not available here.");
  return shell;
}

/** The personal shell. */
export function useOptionalShell(): ShellContext | null {
  return useContext(ShellContext);
}

/**
 * A subtree that follows the full streaming snapshot while `live` holds.
 * AppShell gives everything it draws the stable projection, so the shell and
 * dialogs around a live scope stay outside its subscription boundary.
 */
export function ShellScope({
  children,
  live,
}: {
  readonly children: ReactNode;
  readonly live: boolean;
}) {
  const shell = useShell();
  const liveSnapshot = useHostSelector<HostSnapshot | null>(
    shell.hostClient,
    live ? selectHostSnapshot : selectNothing,
  );
  const value = useMemo(
    () => (liveSnapshot ? { ...shell, snapshot: liveSnapshot } : shell),
    [liveSnapshot, shell],
  );
  return <ShellContext value={value}>{children}</ShellContext>;
}

const sidebarCollapsedKey = "opensteer.sidebar-collapsed";
const sidebarWidthKey = "opensteer.sidebar-width";
const sidebarWidthRange: PaneSizeRange = {
  defaultValue: 248,
  max: 360,
  min: 224,
  step: 8,
};
const selectHostSnapshot = (snapshot: HostSnapshot) => snapshot;
const selectNothing = () => null;
/** Tasks that need the reader, each once: what the sidebar's count and the app's badge both say. */
const selectAttentionCount = (snapshot: HostSnapshot) =>
  snapshot.needsYouCount ?? taskAttention(snapshot).length;

export { needsYouSearchParam };

export function AppShell({
  children = <Outlet />,
  deploymentAccess = null,
  desktopBridge: suppliedDesktopBridge = null,
  desktopDeployment = null,
  hostClient,
  onNotificationTargetOpened,
  notificationTarget = null,
  settings = null,
}: {
  /** The routed page beside the sidebar (Home, a task, Automations…); its outlet as a layout route. */
  children?: ReactNode;
  deploymentAccess?: DeploymentAccessSnapshot | null;
  desktopBridge?: OpensteerDesktopBridge | null;
  desktopDeployment?: DesktopDeploymentSummary | null;
  hostClient: HostClient;
  onNotificationTargetOpened?: (() => void) | undefined;
  /** A clicked Desktop notification, for this Deployment, waiting to be opened. */
  notificationTarget?: DesktopNotificationTarget | null;
  /** Settings' routes, drawn over the workspace while Settings is open. */
  settings?: ReactNode;
}) {
  const snapshot = useHostSelector(hostClient, selectHostSnapshot, sameStableHostSnapshot);
  const attention = useHostSelector(hostClient, selectAttentionCount);
  // Let the router switch from the launcher to the new tab before withdrawing its dock.
  const launchingBrowser = useDeferredValue(!!useHostedLaunch(hostClient));
  const toast = useToast();
  // The address beneath Settings while it is open: the workspace stays exactly where it was.
  const location = useLocation();
  const settingsOpen = useSettingsOpen();
  // Setup covers the workspace: no sidebar, no place beside it.
  const setupMode = isSetupPath(location.pathname);
  const fullWindow = setupMode;
  const coveredRef = useRef(fullWindow || settingsOpen);
  coveredRef.current = fullWindow || settingsOpen;
  const nav = useWorkspaceNavigation({
    deploymentId: snapshot.deploymentId,
    userId: snapshot.user?.id ?? null,
  });
  const webLinkNavigation = useRef(nav);
  webLinkNavigation.current = nav;
  const webLinkHere = useRef<string | null>(null);
  const webLinkView = useRef({
    key: location.key,
    revision: 0,
    changedAt: 0,
  });
  if (webLinkView.current.key !== location.key)
    webLinkView.current = {
      key: location.key,
      revision: webLinkView.current.revision + 1,
      changedAt: Date.now(),
    };
  const [webLinkFailure, setWebLinkFailure] = useState<{
    message: string;
    actions: WebLinkFailureActions;
  } | null>(null);
  const navigateTo = useNavigate();
  // The remembered place reopens once per viewer for the shell's life: setup
  // unmounts the workspace's keys, and coming back from it is not a launch.
  const placeRestored = useRef<string | null>(null);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const mobileNavigation = useMediaQuery(drawerQuery);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem(sidebarCollapsedKey) === "true",
  );
  const [sidebarWidth, commitSidebarWidth] = usePersistedPaneSize(
    sidebarWidthKey,
    sidebarWidthRange,
  );
  // The shell carries the sidebar's width; its seam writes the width it is held at straight here.
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  // A notification or the menu bar asked for a question waiting, for this Deployment: the one a
  // notification names, else the first. It opens once tasks and asks are read (`attentionKnown`),
  // so it lands on the question rather than an empty Home.
  const [askWanted, setAskWanted] = useState<{
    readonly deploymentId: string;
    readonly requestId: string | null;
  } | null>(null);
  const attentionRead = useHostSelector(hostClient, attentionKnown);
  const [accountSignIn, setAccountSignIn] = useState<{
    readonly added: boolean;
    readonly continued: boolean;
    readonly flow: AccountSignInFlow;
    readonly onAdded?: ((harnessInstanceId: string) => void) | undefined;
    readonly otherSources?: (() => void) | undefined;
    readonly title: string;
    readonly whereLabel: string;
  } | null>(null);
  /** The person is finishing this sign-in in a tab of the Home's browser. */
  const [accountSignInAside, setAccountSignInAside] = useState(false);
  const [localExecutionStatus, setLocalExecutionStatus] =
    useState<DesktopLocalExecutionStatus | null>(null);
  const [localStatusFailed, setLocalStatusFailed] = useState(false);
  const nativeDesktopBridge = useMemo(() => desktopBridge(), []);
  const localBridge = useMemo(
    () => suppliedDesktopBridge ?? nativeDesktopBridge,
    [nativeDesktopBridge, suppliedDesktopBridge],
  );
  const desktopWindowChrome = nativeDesktopBridge !== null;
  const localExecutionDeploymentId = localRunnerSlotDeploymentId({
    desktopBridge: localBridge,
    desktopDeployment,
  });
  const viewedLocalExecutionStatus =
    localExecutionStatus?.deploymentId === localExecutionDeploymentId ? localExecutionStatus : null;
  const localRunnerId = viewedLocalExecutionStatus?.runner.runnerId ?? null;
  // The durable name this computer enrolled under, which a restart has to
  // repeat. Before the inventory has caught up, the OS name it enrolled with.
  const localComputerName =
    snapshot.machines.find((machine) => machine.id === localRunnerId)?.name ??
    viewedLocalExecutionStatus?.computerName ??
    null;
  // Every navigation closes the drawer, Settings opening over it included; the destination is on
  // screen now.
  useEffect(() => {
    setMobileNavigationOpen(false);
  }, [location.pathname, settingsOpen]);

  // Calling a work location "this computer" is an identity claim, so it is
  // made only from the Runner id the Desktop supervises here — and the label
  // it wears is the computer's own name, never the words "this computer".
  const localRunner = useMemo<LocalRunnerIdentity | null>(
    () =>
      localRunnerId === null || localComputerName === null
        ? null
        : { label: localComputerName, runnerId: localRunnerId },
    [localComputerName, localRunnerId],
  );
  // This Mac, as the Desktop's supervised Runner for the selected deployment
  // names it, never as a hostname or a guess. Its apps alone can be brought
  // forward, and only where the Desktop can verify and do it.
  // A Personal deployment hosted here has no slot Runner: this Mac is the
  // deployment's own Runner, the one in the environment this Desktop set up.
  const personalSetup = deploymentAccess?.personalSetup ?? null;
  const hostedEnvironmentId =
    localBridge !== null &&
    desktopDeployment?.onThisComputer &&
    personalSetup?.deploymentId === snapshot.deploymentId
      ? personalSetup.environmentId
      : null;
  const hostingRunnerId =
    hostedEnvironmentId === null
      ? null
      : (snapshot.environments.find((environment) => environment.id === hostedEnvironmentId)
          ?.runnerId ?? null);
  const thisMachineId = thisComputerRunnerId({ hostingRunnerId, localRunnerId });
  webLinkHere.current = thisMachineId;
  const openWebLink = useCallback(
    (address: string, threadId: string | null = null) =>
      openWorkspaceWebLink(hostClient, nav, address, thisMachineId, threadId),
    [hostClient, nav, thisMachineId],
  );
  // A window an app opened or a navigation of its frame reaches main, which hands it back here.
  useEffect(
    () =>
      localBridge?.onAppLink?.(({ url, source }) => {
        openAppLink(
          url,
          // Settings and setup cover the workspace, where a tab would open out of sight.
          { open: coveredRef.current ? null : openWebLink },
          { kind: "window", source },
        );
      }),
    [localBridge, openWebLink],
  );
  // A link binds its computer for good, so it waits while this Mac is still saying whether it is one.
  const localWorker = viewedLocalExecutionStatus?.runner;
  const webLinkHereKnown =
    localExecutionDeploymentId === null ||
    localStatusFailed ||
    (localWorker !== undefined &&
      localWorker.state !== "starting" &&
      (localWorker.state !== "running" ||
        snapshot.machines.some(
          (machine) =>
            (machine.id === localWorker.runnerId ||
              machineSelfRunnerId(machine) === localWorker.runnerId) &&
            machine.status === "online",
        )));
  const browserPreference = useSyncExternalStore(
    hostClient.browserPreferences.subscribe,
    () => hostClient.browserPreferences.browserChoice,
    () => hostClient.browserPreferences.browserChoice,
  );
  const appHere = useBrowserHereFor(snapshot.machines, thisMachineId, snapshot.deploymentId);
  const selectWebLinkReady = useCallback(
    (live: HostSnapshot) => desktopWebLinksReady(true, live, appHere, browserPreference),
    [appHere, browserPreference],
  );
  const webLinkReady = useHostSelectorWhen(
    hostClient,
    Boolean(suppliedDesktopBridge?.webLinkDelivery) && webLinkHereKnown,
    selectWebLinkReady,
    false,
  );
  useEffect(() => {
    if (
      !webLinkReady ||
      !snapshot.deploymentId ||
      !snapshot.user ||
      !suppliedDesktopBridge?.webLinkDelivery
    )
      return;
    const deploymentId = DesktopWebLinkDeliverySchema.shape.deploymentId.parse(
      snapshot.deploymentId,
    );
    const userId = snapshot.user.id;
    const bridge = suppliedDesktopBridge;
    setWebLinkFailure(null);
    const selection = webLinkSelection(() => webLinkView.current);
    return receiveDesktopWebLinks(
      bridge,
      {
        deploymentId,
        userId,
        target: () => {
          const current = hostClient.getSnapshot();
          return resolveBrowserChoice({
            snapshot: current,
            here: browserHere(current.machines, webLinkHere.current, current.deploymentId),
            preference: hostClient.browserPreferences.browserChoice,
          });
        },
      },
      () => {
        const select = selection((destination: TabDestination) =>
          webLinkNavigation.current.showPlace(destination),
        );
        return (link, acknowledge) =>
          openDesktopWebLink(link, hostClient, link.request!, select(link.receivedAt), acknowledge);
      },
      (error, actions) => {
        const message = failureWords(error, "open this link");
        if (actions) setWebLinkFailure({ message, actions });
        else toast.error(message);
      },
    );
  }, [
    webLinkReady,
    suppliedDesktopBridge,
    snapshot.deploymentId,
    snapshot.user?.id,
    hostClient,
    toast,
  ]);
  const localActivationReady =
    hostingRunnerId !== null
      ? personalSetup?.state === "ready" && desktopDeployment?.access === "owner"
      : viewedLocalExecutionStatus?.available === true &&
        viewedLocalExecutionStatus.runner.state === "running";
  const useComputerViewOnThisMac = localBridge?.useComputerViewOnThisMac?.bind(localBridge) ?? null;
  const viewedDeploymentId = snapshot.deploymentId;
  const localMachine = useMemo<LocalMachine | null>(
    () =>
      thisMachineId === null
        ? null
        : {
            machineId: thisMachineId,
            useApp:
              useComputerViewOnThisMac && viewedDeploymentId && localActivationReady
                ? async (view, app) => {
                    return useComputerViewOnThisMac(
                      DesktopUseComputerViewInputSchema.parse({
                        ...view,
                        app,
                        deploymentId: viewedDeploymentId,
                        machineId: thisMachineId,
                      }),
                    );
                  }
                : null,
          },
    [thisMachineId, useComputerViewOnThisMac, viewedDeploymentId, localActivationReady],
  );
  const placements = useMemo(
    () => threadPlacementOptions(snapshot.environments, snapshot.harnesses, localRunner),
    [localRunner, snapshot.environments, snapshot.harnesses],
  );
  const defaultPlacement = useMemo(
    () => defaultThreadPlacement(snapshot.environments, snapshot.harnesses, localRunner),
    [localRunner, snapshot.environments, snapshot.harnesses],
  );

  // Only for an action whose own control is gone by the time it answers.
  const reportActionError = useCallback(
    (error: unknown) => {
      const words = failureWords(error);
      if (words) toast.error(words);
    },
    [toast],
  );
  const doneReview = useActionReview(hostClient);
  const { address: currentAddress, openConversation, threadPath } = nav;
  // Done on the task in view moves on to the next one, as the list stood when
  // it was confirmed, once the Host agrees and only if the reader is still there.
  const performTaskDone = useCallback(
    async (threadId: string, done: boolean) => {
      const inView = () => {
        const open = taskAt(currentAddress().pathname);
        return open !== null && listedRowThreadId(hostClient.getSnapshot(), open) === threadId;
      };
      const next =
        done && inView() ? taskAfter(taskList(hostClient.getSnapshot()), threadId) : undefined;
      await hostClient.setTaskDone(threadId, done);
      if (next !== undefined && inView()) openConversation(next === null ? "/" : threadPath(next));
    },
    [currentAddress, hostClient, openConversation, threadPath],
  );
  const setTaskDone = useCallback(
    (threadId: string, done: boolean) => {
      const action = { kind: "task-done", threadId, done } as const;
      const perform = () => performTaskDone(threadId, done);
      const thread = heldThread(hostClient.getSnapshot(), threadId);
      if (done && thread && taskUnderWay(thread)) doneReview.ask(action, perform);
      else void reviewHostAction(hostClient, action, perform)?.confirm().catch(reportActionError);
    },
    [hostClient, performTaskDone, reportActionError, doneReview.ask],
  );
  // The Host owns what this person chose last, for every app they open
  // against this Deployment; the snapshot is the only copy.
  const executionPreferences: ExecutionPreferences = snapshot.executionPreferences;
  const rememberExecution = useCallback(
    (choice: ExecutionChoice) => void hostClient.rememberExecution(choice).catch(reportActionError),
    [hostClient, reportActionError],
  );
  const closeMobileNavigation = useCallback(() => setMobileNavigationOpen(false), []);
  const openMobileNavigation = useCallback(() => setMobileNavigationOpen(true), []);
  // Who may sign in is the Host's call for each work location. Reading the
  // capability flag preserves owner-bound managed Runner authorization.
  const harnessAuthenticationEnvironmentIds = useMemo(
    () =>
      new Set(
        snapshot.environments
          .filter((environment) => environment.harnessAuthenticationAllowed)
          .map((environment) => environment.id),
      ),
    [snapshot.environments],
  );
  const loopbackRelay = useMemo<LoopbackAuthRelay | null>(() => {
    const receive = localBridge?.receiveLoopbackAuthCallback;
    const cancel = localBridge?.cancelLoopbackAuthCallback;
    if (!receive || !cancel) return null;
    return {
      cancel: async (authorizationUrl) => {
        await cancel({ authorizationUrl });
      },
      receive: async (authorizationUrl) => receive({ authorizationUrl }),
    };
  }, [localBridge]);
  // A sign-in that cannot start says so. Dropping the request silently left the
  // reader clicking a control that appeared to do nothing.
  const openHarnessAuthentication = useCallback(
    (
      placement: ThreadPlacementOption,
      options?: { readonly methodId?: string; readonly request?: RequestedSignIn },
    ) => {
      if (!harnessAuthenticationEnvironmentIds.has(placement.environmentId)) {
        toast.error(`${placement.whereLabel} does not allow signing agents in from here.`);
        return;
      }
      if (!placement.setupAvailable) {
        toast.error(
          `Sign in isn’t available for ${placement.accountName} on ${placement.whereLabel}: ${placement.detail}`,
        );
        return;
      }
      const methodId = options?.methodId;
      setAccountSignIn({
        added: false,
        continued: false,
        flow: startAccountSignIn({
          client: hostClient,
          errorMessage: signInFailureWords,
          localRunnerId: thisMachineId,
          ...(loopbackRelay ? { loopbackRelay } : {}),
          target: {
            environmentId: placement.environmentId,
            harnessInstanceId: placement.harnessInstanceId,
            kind: "existing",
            ...(options?.request ? { request: options.request } : {}),
          },
          ...(methodId ? { selectMethod: () => methodId } : {}),
        }),
        title:
          placement.source?.kind === "compatible-endpoint"
            ? `Connect ${placement.accountName}`
            : `Sign in to ${placement.engineName}`,
        whereLabel: placement.whereLabel,
      });
    },
    [harnessAuthenticationEnvironmentIds, hostClient, loopbackRelay, thisMachineId, toast],
  );
  // Leaving a Deployment stops this view and cleans up unfinished new accounts.
  // An existing account's challenge may still be open on another device.
  const accountSignInFlow = useRef<AccountSignInFlow | null>(null);
  useEffect(() => {
    accountSignInFlow.current = accountSignIn?.flow ?? null;
    setAccountSignInAside(false);
  }, [accountSignIn]);
  useEffect(() => () => void accountSignInFlow.current?.cancel("leave"), []);
  const addHarnessAccount = useCallback(
    ({
      continued = false,
      onAdded,
      otherSources,
      request,
      selectMethod,
      title,
      whereLabel,
    }: AddHarnessAccount) => {
      setAccountSignIn({
        added: true,
        continued,
        flow: startAccountSignIn({
          client: hostClient,
          errorMessage: signInFailureWords,
          localRunnerId: thisMachineId,
          ...(loopbackRelay ? { loopbackRelay } : {}),
          target: { kind: "create", request },
          ...(selectMethod ? { selectMethod } : {}),
        }),
        onAdded,
        otherSources,
        title,
        whereLabel,
      });
    },
    [hostClient, loopbackRelay, thisMachineId],
  );
  const refreshHarnessCatalog = useCallback(
    async (placement: ThreadPlacementOption) => {
      try {
        unwrapRpcResult(
          await hostClient.rpc["harness.catalog.refresh"]({
            environmentId: placement.environmentId,
            harnessInstanceId: placement.harnessInstanceId,
          }),
        );
        await hostClient.refresh();
        return true;
      } catch (error) {
        reportActionError(error);
        return false;
      }
    },
    [hostClient, reportActionError],
  );
  const closeAccountSignIn = useCallback(
    (flow: AccountSignInFlow, intent?: "leave") => {
      setAccountSignIn(null);
      // The dialog is gone by now, so a cleanup that failed has only a toast left to say so.
      void flow.cancel(intent).then(() => {
        const state = flow.getState();
        if (state.kind === "failed") toast.error(state.message);
      });
    },
    [toast],
  );
  const finishAccountSignIn = useCallback(
    (label: string | null, added: boolean) => {
      setAccountSignIn(null);
      toast.success(
        added
          ? label
            ? `Added ${label}`
            : "Account added"
          : label
            ? `Signed in as ${label}`
            : "Signed in",
      );
    },
    [toast],
  );

  const createThreadAndSend = useCallback(
    async (
      message: PendingSubmission,
      selection: ExecutionSelection | null,
      accessMode: ThreadAccessMode,
      { draftKey, confirmLegacy, draftRevision, folder, groupId, scope }: TaskStartDraft,
    ) => {
      // The first message is kept, under the login the Host confirmed, before
      // anything sends it; the new task's composer is no part of its delivery.
      const outbox = hostMessageOutbox(hostClient);
      if (!outbox || !draftKey || !scope) throw storageUnavailable();
      if (!draftRevision) throw changedTaskDraft();
      const scopeKey = clientScopeKey(scope)!;
      const assertLogin = () =>
        assertMessageLogin(scope, hostClient.connection.getSnapshot().scope);
      assertLogin();
      const held = composerDrafts.read(draftKey);
      if (
        held?.startGeneration &&
        held.startPending !== false &&
        !held.startScope &&
        (await belongsToPreviousLogin(scopeKey, draftKey, held.startGeneration))
      )
        throw storageUnavailable();
      const { generation, assertCurrent, beginCreation } = await reserveComposerTaskStart(
        composerDrafts,
        draftKey,
        scopeKey,
        draftRevision,
        assertLogin,
      );
      // A new generation can reuse the journal slot only after its predecessor's receipt is retired.
      await cleanTaskStartJournals(draftKey);
      const prepared = sendMessageCommand("", message);
      const thread = await startTask({
        records: draftTaskStart(JSON.stringify([scopeKey, draftKey]), generation),
        message: {
          content: prepared.content,
          ...(prepared.compaction ? { compaction: prepared.compaction } : {}),
          ...(prepared.quotedMessageId ? { quotedMessageId: prepared.quotedMessageId } : {}),
        },
        assertCurrent,
        legacyStart: composerDrafts.read(draftKey)?.start,
        confirmLegacy,
        creation: selection && {
          accessMode,
          environmentId: selection.environmentId,
          ...(folder ? { folder } : {}),
          ...(groupId ? { groupId } : {}),
          harnessInstanceId: selection.harnessInstanceId,
          modelSelection: selection.modelSelection,
          generateTitle: true,
          title: provisionalThreadTitle(message.body || message.attachments[0]?.name || ""),
        },
        creationKey: () => mutationIdempotencyKey("thread"),
        messageKey: message.idempotencyKey,
        createThread: (creation) => beginCreation(() => hostClient.createThread(creation, scope)),
        enqueue: (command) =>
          outbox.enqueue(command, {
            handoff: true,
            expectedLogin: scope,
            assertCurrent,
            consumedDraft: { key: draftKey, revision: draftRevision },
          }),
        hasLegacyHandoff: (key) => outbox.hasHandoff(scope, key, "legacy"),
      });
      assertLogin();
      return { ...thread, draftGeneration: generation };
    },
    [hostClient],
  );

  useEffect(() => {
    void cleanTaskStartJournals().catch(() => {});
    if (nativeDesktopBridge) migrateStoredDeviceNotificationsToDesktop();
  }, [nativeDesktopBridge]);

  /* ---- Notifications ---- */

  // One subscription for this attached client. The Host has already decided
  // that this reader gets this notification — membership, mute and what they
  // have read; what is left to decide here is only whether they are looking at
  // that conversation right now.
  useEffect(() => {
    return hostClient.subscribeNotifications((notification) => {
      if (notification.threadId && isReadingThread(notification.threadId)) return;
      if (
        notification.kind === "device-connected" &&
        notification.deviceId &&
        thisMachineId !== null &&
        notification.deviceId === thisMachineId
      ) {
        return;
      }
      const viewed = hostClient.getSnapshot().deploymentId;
      if (nativeDesktopBridge && viewed && !deviceNotificationsOn(viewed)) return;
      // Parsed here because a notification addresses a destination: one that
      // does not name a Deployment is not worth interrupting anybody with.
      const target = DesktopNotificationTargetSchema.safeParse({
        body: notification.body,
        deploymentId: hostClient.getSnapshot().deploymentId,
        ...(notification.deviceId ? { deviceId: notification.deviceId } : {}),
        kind: notification.kind,
        messageId: notification.messageId,
        notificationId: notification.id,
        requestId: notification.requestId,
        threadId: notification.threadId,
        title: notification.title,
      });
      if (!target.success) return;
      void showNotification(target.data).catch(() => {
        // A notification this browser or desktop declined to show is not
        // worth reporting: what it points at is unread in its Thread either way.
      });
    });
  }, [hostClient, nativeDesktopBridge, thisMachineId]);

  // Opening one notification: its conversation, at the exact message when it
  // names one. A request has no anchor of its own; its Thread shows it pending.
  // A notification for another Deployment never reaches here — in a browser
  // this client is the only Deployment there is, and on the Desktop the
  // surface that owns selection hands the target over once its own app is
  // attached.
  const deploymentId = snapshot.deploymentId;
  const openNotification = useCallback(
    (target: DesktopNotificationTarget) => {
      if (!deploymentId || target.deploymentId !== deploymentId) return;
      if (target.kind === "device-connected") {
        void Promise.resolve(navigateTo("/settings/devices")).catch(reportActionError);
        return;
      }
      // A connected agent's ask or the Home's own belongs to no task: it opens where its
      // Request is answered, once the asks are read.
      if (target.threadId === null) {
        setAskWanted({ deploymentId: target.deploymentId, requestId: target.requestId ?? null });
        return;
      }
      openConversation(
        conversationPath(target.threadId),
        target.messageId
          ? { messageId: target.messageId }
          : target.requestId
            ? { focusRequest: target.requestId }
            : undefined,
      );
    },
    [deploymentId, navigateTo, openConversation, reportActionError],
  );
  useEffect(() => {
    // The Desktop's own activation is subscribed once, above the app; a second
    // subscription here would navigate the same click twice.
    if (nativeDesktopBridge) return;
    return onNotificationActivated(openNotification);
  }, [nativeDesktopBridge, openNotification]);
  useEffect(() => {
    if (!notificationTarget || notificationTarget.deploymentId !== deploymentId) return;
    openNotification(notificationTarget);
    onNotificationTargetOpened?.();
  }, [deploymentId, notificationTarget, onNotificationTargetOpened, openNotification]);
  // The Mac menu bar's count of questions waiting opens the first of them.
  useEffect(() => {
    const search = new URLSearchParams(location.search);
    if (!deploymentId || !search.has(needsYouSearchParam)) return;
    // `?needs-you=<requestId>` names the ask to open (a reference to one outside any task).
    const asked = RequestIdSchema.safeParse(search.get(needsYouSearchParam));
    setAskWanted({ deploymentId, requestId: asked.success ? asked.data : null });
    void Promise.resolve(navigateTo(location.pathname, { replace: true })).catch(reportActionError);
  }, [
    deploymentId,
    location.key,
    location.pathname,
    location.search,
    navigateTo,
    reportActionError,
  ]);
  useEffect(() => {
    if (askWanted === null || askWanted.deploymentId !== deploymentId || !attentionRead) return;
    setAskWanted(null);
    const wanted = askWanted.requestId;
    if (
      wanted !== null &&
      !hostClient.getSnapshot().waitingRequests.some(({ request }) => request.id === wanted)
    ) {
      // Answered or gone since it was named: where it was asked (the agent's view shows its
      // asks, answered ones too), never another ask that happens to be waiting.
      void readAskWithNoTask(hostClient, wanted)
        .then((request) => {
          const target = request ? askTarget(request) : null;
          openConversation(
            target?.kind === "agent"
              ? agentViewPath(target.connectionId)
              : target?.kind === "task"
                ? conversationPath(target.threadId)
                : "/",
            target ? { focusRequest: wanted } : undefined,
          );
        })
        .catch(() => openConversation("/"));
      return;
    }
    // A task's ask opens that task at the Request; a connected agent's, its agent view; the
    // Home's own, Home, where it is answered in place above the composer. Answered since it was
    // announced, with nothing else waiting: Home, where new work starts.
    const target = attentionTarget(hostClient.getSnapshot(), askWanted.requestId);
    switch (target?.kind) {
      case "task":
        openConversation(conversationPath(target.threadId), { focusRequest: target.requestId });
        return;
      case "agent":
        openConversation(agentViewPath(target.connectionId), {
          focusRequest: target.requestId,
        });
        return;
      case "home":
        openConversation("/", { focusRequest: target.requestId });
        return;
      case undefined:
        openConversation("/");
    }
  }, [askWanted, attentionRead, deploymentId, hostClient, openConversation]);

  // Away from the window, the app's icon counts the questions waiting on this
  // person, as the collapsed sidebar does. Leaving this Deployment clears it.
  useEffect(() => {
    if (!localBridge) return;
    // The count names the Home it is for, so the menu bar never credits it to
    // another; clearing on the way out names none.
    const show = (count: number, from: string | null) =>
      void localBridge
        .setBadgeCount({ count, ...(from ? { deploymentId: from } : {}) })
        .catch(() => {
          // A badge the operating system will not draw changes nothing the app shows.
        });
    show(attention, deploymentId ?? null);
    return () => show(0, null);
  }, [attention, deploymentId, localBridge]);

  useEffect(() => {
    if (!localBridge || !localExecutionDeploymentId) {
      setLocalExecutionStatus(null);
      return;
    }
    setLocalStatusFailed(false);
    return observeLocalExecutionStatus(
      localBridge,
      localExecutionDeploymentId,
      setLocalExecutionStatus,
      () => setLocalStatusFailed(true),
    );
  }, [localBridge, localExecutionDeploymentId]);

  const thisDevice = useThisDeviceLifecycle({
    bridge: localBridge,
    deployment: desktopDeployment,
    hostClient,
    hostingRunnerId,
    localStatus: viewedLocalExecutionStatus,
    onLocalStatus: setLocalExecutionStatus,
    snapshot,
  });

  useEffect(() => {
    if (
      thisDevice &&
      addThisMacWish(deploymentAccess?.account ?? null)?.deploymentId === thisDevice.deploymentId
    )
      forgetAddThisMac();
  }, [thisDevice?.deploymentId, deploymentAccess?.account]);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((collapsed) => {
      localStorage.setItem(sidebarCollapsedKey, String(!collapsed));
      return !collapsed;
    });
  }, []);
  const toggleSidebarShortcut = useCallback(() => {
    if (mobileNavigation) setMobileNavigationOpen((open) => !open);
    else toggleSidebar();
  }, [mobileNavigation, toggleSidebar]);

  const executionResourcesLoaded =
    snapshot.loadedResources.includes("environment") &&
    snapshot.loadedResources.includes("harness") &&
    snapshot.loadedResources.includes("harness-catalog");
  const executionResourcesUnreadable =
    snapshot.unreadableResources?.some(
      (kind) => kind === "environment" || kind === "harness" || kind === "harness-catalog",
    ) === true;
  const connectionState = useClientConnection(hostClient.connection ?? null);
  const reconnecting =
    connectionState?.phase === "connecting" || connectionState?.phase === "recovering";
  const startingEnvironmentIds = useMemo(() => {
    const starting = new Set<string>();
    if (
      hostedEnvironmentId !== null &&
      personalSetup !== null &&
      (personalSetup.state === "starting" || personalSetup.components.runner.state === "starting")
    ) {
      starting.add(hostedEnvironmentId);
    }
    if (viewedLocalExecutionStatus?.runner.state === "starting") {
      const runnerId = viewedLocalExecutionStatus.runner.runnerId;
      if (runnerId) {
        for (const environment of snapshot.environments) {
          if (environment.runnerId === runnerId) starting.add(environment.id);
        }
      }
    }
    return starting;
  }, [hostedEnvironmentId, personalSetup, snapshot.environments, viewedLocalExecutionStatus]);

  // The request can settle and disappear while the window is still switching.
  const [interfaceReview, openInterfaceReview] = useState<InterfaceSelection | null>(null);
  const [pluginConnect, openPluginConnect] = useState<PluginConnectInput | null>(null);
  // The one shell for everything AppShell draws, routed or not.
  const shell = useMemo<ShellContext>(
    () => ({
      createThreadAndSend,
      defaultPlacement,
      deploymentAccess,
      desktopBridge: localBridge,
      desktopDeployment,
      executionPreferences,
      executionResourcesLoaded,
      executionResourcesUnreadable,
      hostClient,
      localExecutionStatus: viewedLocalExecutionStatus,
      localRunner,
      leaveSettings: nav.leaveSettings,
      openMobileNavigation,
      openInterfaceReview,
      openPluginConnect,
      addHarnessAccount: harnessAuthenticationEnvironmentIds.size > 0 ? addHarnessAccount : null,
      openHarnessAuthentication:
        harnessAuthenticationEnvironmentIds.size > 0 ? openHarnessAuthentication : null,
      placements,
      reconnecting,
      rememberExecution,
      refreshHarnessCatalog,
      reportActionError,
      setTaskDone,
      snapshot,
      startingEnvironmentIds,
      thisMachineId,
    }),
    [
      createThreadAndSend,
      defaultPlacement,
      deploymentAccess,
      desktopDeployment,
      executionPreferences,
      executionResourcesLoaded,
      harnessAuthenticationEnvironmentIds,
      hostClient,
      localBridge,
      localRunner,
      nav.leaveSettings,
      viewedLocalExecutionStatus,
      openMobileNavigation,
      addHarnessAccount,
      openHarnessAuthentication,
      placements,
      reconnecting,
      rememberExecution,
      refreshHarnessCatalog,
      reportActionError,
      setTaskDone,
      snapshot,
      startingEnvironmentIds,
      thisMachineId,
    ],
  );

  const drawerReady = useNativeBrowserOverlay(
    !fullWindow && mobileNavigation && mobileNavigationOpen,
    navigationDrawerElement,
    "navigation-drawer",
  );
  const overlayOpen =
    (accountSignIn !== null && !accountSignInAside) ||
    (!fullWindow && mobileNavigation && mobileNavigationOpen);
  const shellClassName = setupMode
    ? "app-shell app-shell--settings app-shell--setup"
    : sidebarCollapsed
      ? "app-shell app-shell--sidebar-collapsed"
      : "app-shell";
  const chromeEnvironment = useChromeConnectEnvironment({
    desktopBridge: localBridge,
    hostHere: localBridge
      ? (selectedDeploymentFrom(deploymentAccess, desktopDeployment)?.onThisComputer ?? false)
      : null,
  });
  const hostOnline = canRespondToRequests(snapshot);
  const chromeSignIn = useMemo(
    () => ({ client: hostClient, environment: chromeEnvironment, online: hostOnline }),
    [chromeEnvironment, hostClient, hostOnline],
  );
  const openShortcuts = useCallback(() => setShortcutsOpen(true), []);
  const routes = <ShellRoutes>{children}</ShellRoutes>;

  if (thisDevice && localBridge && thisDevice.membership.state === "removed") {
    return (
      <ShellContext value={shell}>
        <DeviceRemovedScreen
          bridge={localBridge}
          deploymentId={thisDevice.deploymentId}
          name={thisDevice.opensteerName}
          onConnectAgain={thisDevice.openSetup}
          unconfirmed={viewedLocalExecutionStatus?.membership?.leaveUnconfirmed === true}
        />
      </ShellContext>
    );
  }
  if (thisDevice && localBridge && thisDevice.step !== null) {
    return (
      <ShellContext value={shell}>
        <ThisDeviceProvider value={thisDevice}>
          <SetUpThisMac bridge={localBridge} device={thisDevice} />
        </ThisDeviceProvider>
      </ShellContext>
    );
  }

  const workspace = (
    <ThisDeviceProvider value={thisDevice}>
      <WorkspaceProvider
        attention={attention}
        localMachine={localMachine}
        nav={nav}
        openDrawer={openMobileNavigation}
        openWebLink={openWebLink}
        toggleSidebar={toggleSidebarShortcut}
      >
        <WorkspaceInteractions hostClient={hostClient}>
          {webLinkFailure ? (
            <DesktopWebLinkFailureNotice
              {...webLinkFailure}
              onResolve={() => setWebLinkFailure(null)}
            />
          ) : null}
          {doneReview.review ? (
            <Dialog
              labelledBy="task-done-confirmation-title"
              title="Stop and mark Done?"
              onClose={doneReview.dismiss}
              footer={
                <>
                  <button className="btn btn--ghost" onClick={doneReview.dismiss} type="button">
                    Keep working
                  </button>
                  <button
                    className="btn btn--danger"
                    type="button"
                    onClick={() => {
                      const result = doneReview.review?.confirm();
                      doneReview.dismiss();
                      void result?.catch(reportActionError);
                    }}
                  >
                    Mark Done
                  </button>
                </>
              }
            >
              {taskDoneConfirmation}
            </Dialog>
          ) : null}
          <DownloadFeedback />
          <WebInterfaceRefresh />
          <AppIconProvider hostClient={hostClient}>
            <TabCloserProvider hostClient={hostClient}>
              <div
                className={shellClassName}
                ref={shellRef}
                // Put away, the sidebar has no width: one hidden mid-drag comes back at the width kept.
                style={
                  sidebarCollapsed
                    ? undefined
                    : ({ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties)
                }
              >
                {!fullWindow && mobileNavigation && mobileNavigationOpen && drawerReady ? (
                  <button
                    type="button"
                    className="sidebar-scrim"
                    aria-label="Close navigation"
                    onClick={closeMobileNavigation}
                  />
                ) : null}
                {!fullWindow ? (
                  <ShellSidebar
                    collapsed={!mobileNavigation && sidebarCollapsed}
                    deploymentAccess={deploymentAccess}
                    desktopWindowChrome={desktopWindowChrome}
                    hostClient={hostClient}
                    mobile={mobileNavigation}
                    mobileOpen={mobileNavigation && mobileNavigationOpen && drawerReady}
                    onCloseMobile={closeMobileNavigation}
                    onLoadEarlierTasks={async () => {
                      try {
                        await hostClient.loadEarlierTasks();
                      } catch (error) {
                        reportActionError(error);
                        throw error;
                      }
                    }}
                    onSetTaskDone={setTaskDone}
                    onToggleCollapsed={toggleSidebar}
                  />
                ) : null}
                <main className="app-shell__main" aria-hidden={overlayOpen} inert={overlayOpen}>
                  <ShellPill
                    hostClient={hostClient}
                    onThisComputer={desktopDeployment?.onThisComputer ?? false}
                  />
                  {/* The one foreground operation, above whichever page is routed below
              it, because it outlives navigation and every mutating control on
              those pages is disabled while it runs. */}
                  <DeploymentOperationBanner bridge={localBridge} snapshot={deploymentAccess} />
                  <StandardInterfaceNotice />
                  {accountSignIn && accountSignInAside ? (
                    <AccountSignInAside
                      flow={accountSignIn.flow}
                      onCancel={() => closeAccountSignIn(accountSignIn.flow)}
                      onDone={(state) => {
                        finishAccountSignIn(state.accountLabel, accountSignIn.added);
                        accountSignIn.onAdded?.(state.harnessInstanceId);
                      }}
                      onReturn={() => setAccountSignInAside(false)}
                      title={accountSignIn.title}
                    />
                  ) : null}
                  {thisDevice ? <FinishSetupBar device={thisDevice} /> : null}
                  <DeviceConnectedNoticeBar />
                  <VoiceIsland ask={<VoiceAsk />} />
                  <SidebarChromeProvider
                    onRestore={toggleSidebar}
                    restoreVisible={!fullWindow && !mobileNavigation && sidebarCollapsed}
                  >
                    {fullWindow ? (
                      routes
                    ) : (
                      <WorkspaceLayout
                        launchingBrowser={launchingBrowser}
                        middle={
                          <PlaceStage
                            chromeSignIn={chromeSignIn}
                            hostClient={hostClient}
                            hostConnected={snapshot.connection === "connected"}
                            onReportError={reportActionError}
                          />
                        }
                      >
                        {routes}
                      </WorkspaceLayout>
                    )}
                  </SidebarChromeProvider>
                </main>
                {/* After the main column, whose gutter it lies over (shell.css). */}
                {!fullWindow && !mobileNavigation && !sidebarCollapsed ? (
                  <SidebarSeam
                    onCommit={commitSidebarWidth}
                    onHide={toggleSidebar}
                    shell={shellRef}
                    value={sidebarWidth}
                  />
                ) : null}

                {interfaceReview && (
                  <ReviewInterface
                    choice={interfaceReview}
                    onClose={() => openInterfaceReview(null)}
                  />
                )}
                {pluginConnect ? (
                  <PluginConnectWindow
                    input={pluginConnect}
                    onClose={() => openPluginConnect(null)}
                  />
                ) : null}
                {accountSignIn && !accountSignInAside ? (
                  <AccountSignInDialog
                    continued={accountSignIn.continued}
                    flow={accountSignIn.flow}
                    onClose={() => closeAccountSignIn(accountSignIn.flow, "leave")}
                    onCancel={() => closeAccountSignIn(accountSignIn.flow)}
                    onDone={(state) => {
                      finishAccountSignIn(state.accountLabel, accountSignIn.added);
                      accountSignIn.onAdded?.(state.harnessInstanceId);
                    }}
                    onOtherSources={
                      accountSignIn.otherSources
                        ? () => {
                            closeAccountSignIn(accountSignIn.flow);
                            accountSignIn.otherSources?.();
                          }
                        : undefined
                    }
                    onShowTab={(tabId) => {
                      setAccountSignInAside(true);
                      nav.showPlace({ kind: "tab", tabId });
                    }}
                    title={accountSignIn.title}
                    whereLabel={accountSignIn.whereLabel}
                  />
                ) : null}
                {settings}
                {shortcutsOpen ? (
                  <ShortcutsHelp
                    desktop={desktopWindowChrome}
                    onClose={() => setShortcutsOpen(false)}
                  />
                ) : null}
              </div>
              <WorkspaceKeys
                desktop={desktopWindowChrome}
                hostClient={hostClient}
                onShowShortcuts={openShortcuts}
              />
              {fullWindow ? null : (
                <WorkspacePlaceAddress hostClient={hostClient} restored={placeRestored} />
              )}
            </TabCloserProvider>
          </AppIconProvider>
        </WorkspaceInteractions>
      </WorkspaceProvider>
    </ThisDeviceProvider>
  );
  return (
    <ShellContext value={shell}>
      <ConnectionGateScope>{workspace}</ConnectionGateScope>
    </ShellContext>
  );
}

function WorkspaceInteractions({
  hostClient,
  children,
}: {
  hostClient: HostClient;
  children: ReactNode;
}) {
  return (
    <PointProvider>
      <WorkspaceVoice hostClient={hostClient}>{children}</WorkspaceVoice>
    </PointProvider>
  );
}

/** The one pill, for the connection to this Opensteer. */
function ShellPill({
  hostClient,
  onThisComputer,
}: {
  readonly hostClient: HostClient;
  readonly onThisComputer: boolean;
}) {
  // A Cloud Computer that doesn't answer isn't responding; only a person's own computer sleeps.
  const home = useHostSelector(
    hostClient,
    (snapshot) => agentsHomeOf(snapshot, onThisComputer).kind,
  );
  const personal = useMemo<ShellConnectionSource>(
    () => ({
      key: "personal",
      connection: hostClient.connection,
      mark: onThisComputer || home === "computer" ? "desktop" : "server",
      // Asking again lands on this Opensteer's own sign-in when its session ended.
      onSignIn: () => void hostClient.refresh().catch(() => undefined),
      home,
    }),
    [home, hostClient, onThisComputer],
  );
  return <ShellConnectionPill current={personal} others={[]} />;
}

function failureWords(error: unknown, label = "complete this action"): string {
  return presentFailure(error, label);
}

function signInFailureWords(error: unknown): string {
  return presentFailure(error, "sign in");
}

/**
 * The sidebar repaints with the task list it draws, apart from the shell, so a
 * task changing never re-renders the routed page beside it.
 */
function ShellSidebar({
  hostClient,
  ...props
}: Omit<SidebarProps, "onNewTab" | "onOpenSearch" | "onCloseSearch" | "search">) {
  const newTab = useNewTab();
  const { openDrawer } = useWorkspace();
  const [search, setSearch] = useState<SidebarProps["search"]>(null);
  const { collapsed, mobile, mobileOpen, onToggleCollapsed } = props;
  const openSearch = useCallback(() => {
    if (collapsed) onToggleCollapsed();
    if (mobile && !mobileOpen) openDrawer();
    const focused = document.activeElement;
    setSearch({
      opener: focused instanceof HTMLElement && focused !== document.body ? focused : null,
    });
  }, [collapsed, mobile, mobileOpen, onToggleCollapsed, openDrawer]);
  const closeSearch = useCallback(() => setSearch(null), []);
  return (
    <Sidebar
      {...props}
      hostClient={hostClient}
      onNewTab={() => newTab()}
      onOpenSearch={openSearch}
      onCloseSearch={closeSearch}
      search={search}
    />
  );
}

function WorkspaceKeys({
  desktop,
  hostClient,
  onShowShortcuts,
}: {
  readonly desktop: boolean;
  readonly hostClient: HostClient;
  readonly onShowShortcuts: () => void;
}) {
  const newTab = useNewTab();
  useWorkspaceShortcuts({ desktop, hostClient, onNewTab: () => newTab(), onShowShortcuts });
  return null;
}

/** Restores the place and keeps its address current while the workspace is shown. */
function WorkspacePlaceAddress({
  hostClient,
  restored,
}: {
  readonly hostClient: HostClient;
  /** The viewer whose remembered place has been reopened, kept by the shell. */
  readonly restored: React.RefObject<string | null>;
}) {
  usePlaceSuccession(hostClient);
  const navigate = useNavigate();
  const { key, pathname, search } = useLocation();
  const known = useHostSelector(hostClient, selectBrowsersKnown);
  const deploymentId = useHostSelector(hostClient, selectDeploymentId);
  const userId = useHostSelector(hostClient, selectUserId);
  const canonicalized = useRef<string | null>(null);
  // The restore answers after a read; by then the address may have moved on
  // (Home names its draft), and the place joins that address, not the old one.
  const address = useRef({ pathname, search });
  address.current = { pathname, search };
  useEffect(() => {
    if (!known || !deploymentId || !userId) return;
    const viewer = `${deploymentId}:${userId}`;
    if (restored.current === viewer) return;
    restored.current = viewer;
    const opened = address.current;
    // A remembered place belongs to Tasks; a full-window page keeps its own address.
    if (
      workspaceSide(opened.pathname) !== "tasks" ||
      new URLSearchParams(opened.search).has("panel")
    )
      return;
    const scope = { deploymentId, userId };
    if (rememberedTalk(scope)) return;
    const remembered = rememberedPlace(scope);
    if (remembered) {
      // The remembered tab returns while it is listed; a closed one leaves only the panel.
      const now = address.current;
      const params = new URLSearchParams(now.search);
      params.set("panel", "browser");
      if (hostClient.getSnapshot().tabs.get(remembered.tabId)) params.set("tab", remembered.tabId);
      void navigate({ pathname: now.pathname, search: `?${params}` }, { replace: true });
    } else if (rememberedNewTab(scope)) {
      const params = new URLSearchParams(opened.search);
      params.set("panel", "browser");
      void navigate({ pathname: opened.pathname, search: `?${params}` }, { replace: true });
    }
  }, [deploymentId, hostClient, known, navigate, userId]);
  useEffect(() => {
    // A redirect owns its own address change; nothing else rewrites it meanwhile.
    if (canonicalized.current === key || pathname === "/live") return;
    const next = canonicalPlaceSearch(search);
    if (next === null) return;
    canonicalized.current = key;
    void navigate({ pathname, search: next }, { replace: true });
  }, [key, navigate, pathname, search]);
  // The place the person put in the middle — by a row, a link, Back or a
  // typed address — is the one Show computer returns to.
  useEffect(() => {
    const selection = placeSelection(new URLSearchParams(search));
    if (selection.kind === "launcher") {
      rememberNewTab({ deploymentId, userId });
      return;
    }
    if (selection.kind !== "place") return;
    rememberPlace({ deploymentId, userId }, selection.destination);
  }, [deploymentId, search, userId]);
  return null;
}

// Whether the remembered tab is still listed can be answered only once the whole tab list has
// arrived; deciding earlier opened New tab and overwrote the memory on every launch.
const selectBrowsersKnown = (snapshot: HostSnapshot) =>
  snapshot.deploymentShape !== null &&
  snapshot.connection === "connected" &&
  snapshot.tabs.complete;
const selectDeploymentId = (snapshot: HostSnapshot) => snapshot.deploymentId;
const selectUserId = (snapshot: HostSnapshot) => snapshot.user?.id ?? null;

/**
 * Home at the root streams; every other route, a task's included, follows the stable projection.
 * A task's view reads its live parts through selectors keyed to that task (`useThreadRow`,
 * `useThreadScope`), so another task, tab or assignment changing never redraws it.
 */
function ShellRoutes({ children }: { readonly children: ReactNode }) {
  const { pathname } = useLocation();
  return <ShellScope live={pathname === "/"}>{children}</ShellScope>;
}

/**
 * The seam between the sidebar and the page beside it. While it moves the sidebar, the place
 * beside it is moving too, so a page sized to the place slows down until it lands.
 */
function SidebarSeam({
  onCommit,
  onHide,
  shell,
  value,
}: {
  readonly onCommit: (width: number) => void;
  readonly onHide: () => void;
  readonly shell: RefObject<HTMLDivElement | null>;
  readonly value: number;
}) {
  const { layout } = useWorkspace();
  return (
    <PaneResizeHandle
      ariaControls="app-sidebar"
      ariaLabel="Resize navigation sidebar"
      max={sidebarWidthRange.max}
      min={sidebarWidthRange.min}
      onCommit={onCommit}
      onHide={onHide}
      onMovingChange={layout.hold}
      range={sidebarWidthRange}
      show={(width) => shell.current?.style.setProperty("--sidebar-width", `${width}px`)}
      side="left"
      value={value}
    />
  );
}

function navigationDrawerElement() {
  return document.getElementById("app-sidebar");
}

export function DesktopWebLinkFailureNotice({
  message,
  actions,
  onResolve,
}: {
  message: string;
  actions: WebLinkFailureActions;
  onResolve: () => void;
}) {
  return (
    <div className="notice" role="alert">
      <p>Could not open a web link. {message}</p>
      <button
        type="button"
        onClick={() => {
          onResolve();
          void actions.retry();
        }}
      >
        Retry
      </button>
      <button
        type="button"
        onClick={() => {
          onResolve();
          void actions.dismiss();
        }}
      >
        Dismiss
      </button>
    </div>
  );
}
