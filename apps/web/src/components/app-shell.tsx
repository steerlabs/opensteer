import { DesktopWebLinkDeliverySchema } from "@opensteer/protocol/desktop";
import { VoiceAsk } from "./voice-ask.js";
import { VoiceIsland } from "./voice.js";
import { WorkspaceScreen } from "./workspace/workspace-screen.js";
import {
  shouldShowAccessNotice,
  signedInWords,
  startAccountSignIn,
  type AccountSignInFlow,
  type RequestedSignIn,
  type LoopbackAuthRelay,
  type RequestTarget,
} from "@opensteer/client/host";
import {
  desktopWebLinksReady,
  openDesktopWebLink,
  receiveDesktopWebLinks,
  webLinkSelection,
  type WebLinkFailureActions,
} from "../desktop/web-links.js";
import { TaskPreview } from "./workspace/task-preview.js";
import type { TaskPreviewLink } from "@opensteer/client/host";
import { DownloadFeedback } from "./browser/browser-downloads.js";
import { RequestIdSchema, type ExecutionPreferences, type NotificationView } from "@opensteer/core";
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
  type ComponentProps,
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
import { conversationPath, useMediaQuery, windowInForeground } from "../ui-utils.js";
import {
  ConnectionGateScope,
  ShellConnectionPill,
  type ShellConnectionSource,
} from "./connection-shell.js";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { PointProvider } from "./point/point.js";
import { observeLocalExecutionStatus } from "../desktop/local-execution-status.js";
import {
  onNotificationActivated,
  showNotification,
  toldInWindow,
} from "../desktop/notifications.js";
import {
  canRespondToRequests,
  defaultThreadPlacement,
  machineSelfRunnerId,
  resolveBrowserChoice,
  reviewHostAction,
  sameStableHostSnapshot,
  threadPlacementOptions,
  unwrapRpcResult,
  type TabDestination,
  type HostClient,
  type HostSnapshot,
  type LocalRunnerIdentity,
  type ThreadPlacementOption,
  askTarget,
  asksKnown,
  waitingTarget,
  readAskWithNoTask,
  heldThread,
  listedRowThreadId,
  taskAfter,
  checkTaskDone,
  taskList,
  type TaskDoneQuestion,
  type TaskRow,
} from "@opensteer/client/host";
import { agentsHomeOf } from "./agents-home.js";
import { AgentDisconnectDialog } from "./agent-disconnect-dialog.js";
import { Dialog } from "./dialog.js";
import {
  useHostedLaunch,
  useActionReview,
  useClientConnection,
  useHostSelector,
  useHostSelectorWhen,
  useTaskNewsIn,
  useAgentAccessNoticeIn,
} from "@opensteer/client/react";
import { Sidebar, type SidebarProps } from "./sidebar.js";
import { SidebarChromeProvider } from "./sidebar-chrome.js";
import { useChromeConnectEnvironment } from "./chrome/chrome-environment.js";
import { selectedDeploymentFrom } from "../desktop/desktop-deployment-selection.js";
import {
  WorkspaceProvider,
  useConversationShown,
  useWorkspace,
  drawerQuery,
  type LocalMachine,
} from "./workspace/workspace-context.js";
import { WorkspaceLayout } from "./workspace/workspace-layout.js";
import { AppIconProvider } from "./computer-apps/app-icons.js";
import { usePlaceSuccession } from "./workspace/place-succession.js";
import { TabCloserProvider } from "./workspace/tab-closer.js";
import { ShortcutsHelp, useWorkspaceShortcuts } from "./workspace/shortcuts.js";
import { openWorkspaceWebLink, useNewTab } from "./workspace/open-page.js";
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
import { askSearchParam } from "./workspace/paths.js";
import { DeploymentOperation } from "./deployment-operation.js";
import { WebInterfaceRefresh } from "./settings/sections/interface.js";
import { DeviceRemovedScreen } from "./devices/device-removed.js";
import {
  deviceNotificationsOn,
  migrateStoredDeviceNotificationsToDesktop,
} from "./devices/device-preferences.js";
import { CompanyEndedNotice } from "./company/company-lazy.js";
import { DeviceConnected } from "./devices/device-connected.js";
import { ThisDeviceProvider, useThisDeviceLifecycle } from "./devices/this-device.js";
import {
  PaneResizeHandle,
  usePersistedPaneSize,
  type PaneSizeRange,
} from "./pane-resize-handle.js";
import type { AddHarnessAccount } from "./account-sign-in-dialog.js";
import { usePopUps, useStandingPopUp } from "./pop-up.js";
import { act, presentFailure, type ReportFailure, popUpError } from "./use-action.js";
import type { PluginConnectInput } from "./plugins/plugin-connect.js";
import { later } from "./later.js";
import { openAppLink } from "./apps/app-links.js";
import { browserHere, useBrowserHereFor } from "./computers/here.js";
import { thisComputerRunnerId } from "./this-computer.js";
import { addThisMacWish, forgetAddThisMac } from "./places/add-this-mac.js";
import { feedbackActions } from "@opensteer/client/feedback";
import { StandingAsks } from "./task-news.js";

/** The page, app or phone beside the conversation. A phone opens on the conversation alone. */
export const PlaceStage = later(
  async () => (await import("./workspace/place-stage.js")).PlaceStage,
);
const SetUpThisMac = later(async () => (await import("./devices/set-up-this-mac.js")).SetUpThisMac);
const FinishSetup = later(async () => (await import("./devices/set-up-this-mac.js")).FinishSetup);
const PluginConnectWindow = later(
  async () => (await import("./plugins/plugin-connect.js")).PluginConnectWindow,
);
const AccountSignInAside = later(
  async () => (await import("./account-sign-in-dialog.js")).AccountSignInAside,
);
const AccountSignInDialog = later(
  async () => (await import("./account-sign-in-dialog.js")).AccountSignInDialog,
);

const taskDoneWords = {
  done: {
    label: "mark this task Done",
    done: "marked Done",
    happened: "this task was marked Done",
  },
  // A chat's Done.
  end: { label: "turn this off", done: "turned off", happened: "this was turned off" },
  reopen: { label: "reopen this task", done: "reopened", happened: "this task was reopened" },
} as const;

export interface HarnessSignInOptions {
  /** One of the account's MCP servers, signed in to instead of the account. */
  readonly mcpServer?: { readonly name: string; readonly title: string };
  readonly methodId?: string;
  readonly onDone?: () => void;
  readonly request?: RequestedSignIn;
}

export interface ShellContext {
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
  /** Opens the window that connects an account to a plugin, over whatever is showing. */
  openPluginConnect: (input: PluginConnectInput) => void;
  addHarnessAccount: ((input: AddHarnessAccount) => void) | null;
  openHarnessAuthentication:
    ((placement: ThreadPlacementOption, options?: HarnessSignInOptions) => void) | null;
  /** Reads the account again; answers whether it was read, a failure having been shown already. */
  refreshHarnessCatalog: (placement: ThreadPlacementOption) => Promise<boolean>;
  placements: ThreadPlacementOption[];
  /** True while the Host realtime connection is connecting or reconnecting. */
  reconnecting?: boolean | undefined;
  /** A pop-up for a failure whose own control is gone, naming what failed. */
  reportFailure: ReportFailure;
  /** Marks shared Done or reopens a task; a refusal is reported here. */
  setTaskDone: (threadId: string, done: boolean) => void;
  /** Environments whose local Runner on this device is actively starting up. */
  startingEnvironmentIds?: ReadonlySet<string> | undefined;
  /** The Runner id supervised on this computer, when Desktop proves one. */
  thisMachineId?: string | null;
  /**
   * The stable projection (`sameStableHostSnapshot`) everywhere but an open ask on a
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
const agentSettingsPath = (id: string) => `/settings/external-agents/${encodeURIComponent(id)}`;
const selectHostSnapshot = (snapshot: HostSnapshot) => snapshot;
const selectNothing = () => null;
/** Where a notification leads, or null when what arrived names no place. */
function desktopNotificationTarget(deploymentId: string, notification: NotificationView) {
  const target = DesktopNotificationTargetSchema.safeParse({
    body: notification.body,
    deploymentId,
    agentConnectionId: notification.agentConnectionId,
    ...(notification.deviceId ? { deviceId: notification.deviceId } : {}),
    kind: notification.kind,
    messageId: notification.messageId,
    notificationId: notification.id,
    requestId: notification.requestId,
    threadId: notification.threadId,
    title: notification.title,
  });
  return target.success ? target.data : null;
}

/** How many questions wait on the person: the number on the app's own icon. */
const selectPendingRequests = (snapshot: HostSnapshot) => snapshot.pendingRequestCount ?? 0;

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
  const pendingRequests = useHostSelector(hostClient, selectPendingRequests);
  // Let the router switch from the launcher to the new tab before withdrawing its dock.
  const launchingBrowser = useDeferredValue(!!useHostedLaunch(hostClient));
  const popUps = usePopUps();
  // The address beneath Settings while it is open: the workspace stays exactly where it was.
  const location = useLocation();
  const settingsOpen = useSettingsOpen();
  // Setup covers the workspace: no sidebar, no place beside it.
  const setupMode = isSetupPath(location.pathname);
  const fullWindow = setupMode;
  const coveredRef = useRef(fullWindow || settingsOpen);
  coveredRef.current = fullWindow || settingsOpen;
  const conversation = useRef<OpenConversation>({ shown: true, show: () => undefined });
  const showConversation = useCallback(() => conversation.current.show(), []);
  const nav = useWorkspaceNavigation(
    { deploymentId: snapshot.deploymentId, userId: snapshot.user?.id ?? null },
    showConversation,
  );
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
    words: string;
    actions: WebLinkFailureActions;
  } | null>(null);
  const navigateTo = useNavigate();
  // The remembered place reopens once per viewer for the shell's life: setup
  // unmounts the workspace's keys, and coming back from it is not a launch.
  const placeRestored = useRef<string | null>(null);
  const [entryPath] = useState(location.pathname);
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
  // A notification or a link named an ask, for this Deployment. It opens once tasks and asks are
  // read (`asksKnown`), so it lands on the question rather than an empty Home.
  const [askWanted, setAskWanted] = useState<{
    readonly deploymentId: string;
    readonly requestId: string;
    readonly focusVersion: number;
  } | null>(null);
  const asksRead = useHostSelector(hostClient, asksKnown);
  const [accountSignIn, setAccountSignIn] = useState<{
    readonly added: boolean;
    readonly continued: boolean;
    readonly flow: AccountSignInFlow;
    readonly onAdded?: ((harnessInstanceId: string) => void) | undefined;
    readonly onDone?: (() => void) | undefined;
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
  const [preview, setPreview] = useState<TaskPreviewLink | null>(null);
  const openWebLink = useCallback(
    (address: string, threadId: string | null = null) =>
      openWorkspaceWebLink(hostClient, nav, address, thisMachineId, threadId, setPreview),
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
        if (actions) setWebLinkFailure({ words: message, actions });
        else popUps.failed(message);
      },
    );
  }, [
    webLinkReady,
    suppliedDesktopBridge,
    snapshot.deploymentId,
    snapshot.user?.id,
    hostClient,
    popUps,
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
  const reportFailure = useCallback<ReportFailure>(
    (action) => popUpError(popUps, action),
    [popUps],
  );
  const doneReview = useActionReview(hostClient);
  // In the words of the task it was asked about, whatever becomes of it while it stands.
  const [doneQuestion, setDoneQuestion] = useState<
    (TaskDoneQuestion & { readonly chat: boolean }) | null
  >(null);
  const { address: currentAddress, focusVersion, openConversation, threadPath } = nav;
  // Done moves on only if the reader is still there when Home agrees. Under Settings nothing moves.
  const performTaskDone = useCallback(
    async (threadId: string, done: boolean) => {
      const inView = () => {
        const open = coveredRef.current ? null : taskAt(currentAddress().pathname);
        return open !== null && listedRowThreadId(hostClient.getSnapshot(), open) === threadId;
      };
      const before = done && inView() ? taskList(hostClient.getSnapshot()) : null;
      await hostClient.setTaskDone(threadId, done);
      if (!before || !inView()) return;
      // Changes can reach the list before this reply. Stay on a reopened task, and use the
      // original order to choose among the neighbors that are still in the list.
      const latest = hostClient.getSnapshot();
      if (heldThread(latest, threadId)?.doneAt === null) return;
      const { chats, open } = taskList(latest);
      const listed = new Set([...chats, ...open].map((row) => row.threadId));
      const keep = (row: TaskRow) => row.threadId === threadId || listed.has(row.threadId);
      const next = taskAfter(
        { chats: before.chats.filter(keep), open: before.open.filter(keep) },
        threadId,
      );
      openConversation(next === null ? "/" : threadPath(next));
    },
    [currentAddress, hostClient, openConversation, threadPath],
  );
  const setTaskDone = useCallback(
    (threadId: string, done: boolean) => {
      const action = { kind: "task-done", threadId, done } as const;
      const perform = () => performTaskDone(threadId, done);
      const review = reviewHostAction(hostClient, action, perform);
      const thread = done ? heldThread(hostClient.getSnapshot(), threadId) : null;
      const words = !done
        ? taskDoneWords.reopen
        : thread?.chat
          ? taskDoneWords.end
          : taskDoneWords.done;
      if (!review) {
        // Out of reach there is nothing to review; let the shared action gate explain it wasn't sent.
        void act(hostClient, words, () => Promise.resolve()).catch(reportFailure(words.label));
        return;
      }
      const confirm = () => void review.confirm().catch(reportFailure(words.label));
      if (!thread) return confirm();
      void checkTaskDone(hostClient, threadId, review, (question, accept) => {
        if (!question) return confirm();
        setDoneQuestion({ ...question, chat: thread.chat === true });
        doneReview.ask(action, accept);
      });
    },
    [hostClient, performTaskDone, reportFailure, doneReview.ask],
  );
  // The Host owns what this person chose last, for every app they open
  // against this Deployment; the snapshot is the only copy.
  const executionPreferences: ExecutionPreferences = snapshot.executionPreferences;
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
    (placement: ThreadPlacementOption, options?: HarnessSignInOptions) => {
      if (!harnessAuthenticationEnvironmentIds.has(placement.environmentId)) {
        popUps.failed(`${placement.whereLabel} does not allow signing agents in from here.`);
        return;
      }
      const mcpServer = options?.mcpServer;
      if (!placement.setupAvailable && !mcpServer) {
        popUps.failed(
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
            ...(mcpServer ? { mcpServer: mcpServer.name } : {}),
            ...(options?.request ? { request: options.request } : {}),
          },
          ...(methodId ? { selectMethod: () => methodId } : {}),
        }),
        onDone: options?.onDone,
        title: mcpServer
          ? `Sign in to ${mcpServer.title}`
          : placement.source?.kind === "compatible-endpoint"
            ? `Connect ${placement.accountName}`
            : `Sign in to ${placement.engineName}`,
        whereLabel: placement.whereLabel,
      });
    },
    [harnessAuthenticationEnvironmentIds, hostClient, loopbackRelay, thisMachineId, popUps],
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
        reportFailure("refresh the models")(error);
        return false;
      }
    },
    [hostClient, reportFailure],
  );
  const closeAccountSignIn = useCallback(
    (flow: AccountSignInFlow, intent?: "leave") => {
      setAccountSignIn(null);
      // The dialog is gone by now, so a cleanup that failed has only a pop-up left to say so.
      void flow.cancel(intent).then(() => {
        const state = flow.getState();
        if (state.kind === "failed") popUps.failed(state.message);
      });
    },
    [popUps],
  );
  const finishAccountSignIn = useCallback(
    (...signedIn: Parameters<typeof signedInWords>) => {
      setAccountSignIn(null);
      popUps.done(signedInWords(...signedIn));
    },
    [popUps],
  );

  useEffect(() => {
    if (nativeDesktopBridge) migrateStoredDeviceNotificationsToDesktop();
  }, [nativeDesktopBridge]);

  /* ---- Notifications ---- */

  // One subscription for this attached client. The Host has already decided
  // that this reader gets this notification — membership, mute and what they
  // have read; what is left to decide here is only where to say it: nowhere for
  // the conversation on screen, a pop-up in the window they are in, and the
  // system's own notification when that window is not in front.
  const openTold = useRef<(target: NotificationView) => void>(() => undefined);
  const [disconnectNotice, setDisconnectNotice] = useState<ComponentProps<
    typeof AgentDisconnectDialog
  > | null>(null);
  useAgentAccessNoticeIn(
    popUps,
    hostClient,
    (connectionId) => void navigateTo(agentSettingsPath(connectionId)),
    reportFailure,
    (agent, confirm, cancel) =>
      setDisconnectNotice({
        agent,
        onClose: () => {
          setDisconnectNotice(null);
          cancel();
        },
        onConfirm: () => {
          setDisconnectNotice(null);
          confirm();
        },
      }),
  );
  const tellTaskNews = useTaskNewsIn(
    popUps,
    hostClient,
    useCallback((notification) => openTold.current(notification), []),
  );
  const viewedPath = useRef(location.pathname);
  viewedPath.current = location.pathname;
  useEffect(() => {
    let current = true;
    const unsubscribe = hostClient.subscribeNotifications((notification) => {
      const viewed = hostClient.getSnapshot().deploymentId;
      if (!viewed) return;
      if (windowInForeground()) {
        toldInWindow(viewed, notification.id);
        if (
          notification.threadId === null ||
          viewedPath.current !== conversationPath(notification.threadId) ||
          !conversation.current.shown
        )
          tellTaskNews(notification);
        return;
      }
      if (
        notification.kind === "device-connected" &&
        notification.deviceId &&
        thisMachineId !== null &&
        notification.deviceId === thisMachineId
      ) {
        return;
      }
      if (nativeDesktopBridge && !deviceNotificationsOn(viewed)) return;
      // Parsed here because a notification addresses a destination: one that
      // does not name a Deployment is not worth interrupting anybody with.
      const target = desktopNotificationTarget(viewed, notification);
      if (!target) return;
      const show = () =>
        void showNotification(target).catch(() => {
          // A notification this browser or desktop declined to show is not
          // worth reporting: what it points at is unread in its Thread either way.
        });
      // The foreground tab claims even a notice it leaves out. Only a system alert needs to wait.
      if (notification.kind === "agent-access") {
        void Promise.resolve(shouldShowAccessNotice(hostClient, notification)).then((allowed) => {
          if (current && allowed) show();
        });
      } else show();
    });
    return () => {
      current = false;
      unsubscribe();
    };
  }, [hostClient, nativeDesktopBridge, tellTaskNews, thisMachineId]);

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
      if (target.kind === "agent-access" && target.agentConnectionId) {
        void Promise.resolve(navigateTo(agentSettingsPath(target.agentConnectionId))).catch(
          reportFailure("open this agent"),
        );
        return;
      }
      if (target.kind === "device-connected") {
        void Promise.resolve(navigateTo("/settings/devices")).catch(reportFailure("open Devices"));
        return;
      }
      // A connected agent's ask or the Home's own belongs to no task: it opens where its
      // Request is answered, once the asks are read.
      if (target.threadId === null) {
        if (target.requestId)
          setAskWanted({ deploymentId, requestId: target.requestId, focusVersion: focusVersion() });
        else openConversation("/");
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
    [deploymentId, focusVersion, navigateTo, openConversation, reportFailure],
  );
  openTold.current = (notification) => {
    const target = deploymentId && desktopNotificationTarget(deploymentId, notification);
    if (!target) return;
    openNotification(target);
  };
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
  useEffect(() => {
    const search = new URLSearchParams(location.search);
    if (!deploymentId || !search.has(askSearchParam)) return;
    const asked = RequestIdSchema.safeParse(search.get(askSearchParam));
    if (asked.success)
      setAskWanted({ deploymentId, requestId: asked.data, focusVersion: focusVersion() });
    void Promise.resolve(navigateTo(location.pathname, { replace: true })).catch(
      reportFailure("open this question"),
    );
  }, [
    deploymentId,
    focusVersion,
    location.key,
    location.pathname,
    location.search,
    navigateTo,
    reportFailure,
  ]);
  const openAsk = useCallback(
    (target: RequestTarget, version = focusVersion()) => {
      const options = { focusRequest: target.requestId, focusVersion: version };
      switch (target.kind) {
        case "task":
          openConversation(conversationPath(target.threadId), options);
          return;
        case "agent":
          openConversation(agentViewPath(target.connectionId), options);
          return;
        case "home":
          openConversation("/", options);
      }
    },
    [focusVersion, openConversation],
  );
  useEffect(() => {
    if (askWanted === null || askWanted.deploymentId !== deploymentId || !asksRead) return;
    setAskWanted(null);
    const target = waitingTarget(hostClient.getSnapshot(), askWanted.requestId);
    if (target) {
      openAsk(target, askWanted.focusVersion);
      return;
    }
    // Answered or gone since it was named: where it was asked, which shows its answer, never
    // another ask that happens to be waiting.
    void readAskWithNoTask(hostClient, askWanted.requestId)
      .then((request) =>
        request ? openAsk(askTarget(request), askWanted.focusVersion) : openConversation("/"),
      )
      .catch(() => openConversation("/"));
  }, [askWanted, asksRead, deploymentId, hostClient, openAsk, openConversation]);

  // Away from the window, the app's icon counts the questions waiting on this person. Leaving
  // this Deployment clears it.
  useEffect(() => {
    if (!localBridge) return;
    const show = (count: number) =>
      void localBridge.setBadgeCount({ count }).catch(() => {
        // A badge the operating system will not draw changes nothing the app shows.
      });
    show(pendingRequests);
    return () => show(0);
  }, [localBridge, pendingRequests]);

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
  const [pluginConnect, openPluginConnect] = useState<PluginConnectInput | null>(null);
  // The one shell for everything AppShell draws, routed or not.
  const shell = useMemo<ShellContext>(
    () => ({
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
      openPluginConnect,
      addHarnessAccount: harnessAuthenticationEnvironmentIds.size > 0 ? addHarnessAccount : null,
      openHarnessAuthentication:
        harnessAuthenticationEnvironmentIds.size > 0 ? openHarnessAuthentication : null,
      placements,
      reconnecting,
      refreshHarnessCatalog,
      reportFailure,
      setTaskDone,
      snapshot,
      startingEnvironmentIds,
      thisMachineId,
    }),
    [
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
      refreshHarnessCatalog,
      reportFailure,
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

  if (thisDevice && localBridge && thisDevice.membership.state === "removed") {
    return (
      <ShellContext value={shell}>
        <DeviceRemovedScreen
          bridge={localBridge}
          deploymentId={thisDevice.deploymentId}
          name={thisDevice.opensteerName}
          onConnectAgain={thisDevice.openSetup}
          unconfirmed={viewedLocalExecutionStatus?.membership?.leaveUnconfirmed === true}
          passwordsKept={viewedLocalExecutionStatus?.membership?.passwordsKept === true}
          detail={viewedLocalExecutionStatus?.runner.detail}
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
        localMachine={localMachine}
        nav={nav}
        openDrawer={openMobileNavigation}
        openWebLink={openWebLink}
        toggleSidebar={toggleSidebarShortcut}
      >
        <WorkspaceInteractions hostClient={hostClient}>
          {preview && (
            <TaskPreview
              key={preview.threadId + preview.port + preview.path + preview.hash}
              target={preview}
              client={hostClient}
              onNavigate={setPreview}
              onClose={() => setPreview(null)}
            />
          )}
          <WebLinkFailure failure={webLinkFailure} onResolve={() => setWebLinkFailure(null)} />
          <ConversationShown at={conversation} />
          <StandingAsks hostClient={hostClient} onOpen={openAsk} />
          {doneReview.review && doneQuestion ? (
            <Dialog
              labelledBy="task-done-confirmation-title"
              narrow={doneQuestion.chat}
              title={doneQuestion.title}
              onClose={doneReview.dismiss}
              footer={
                <>
                  <button className="btn btn--ghost" onClick={doneReview.dismiss} type="button">
                    {doneQuestion.keep}
                  </button>
                  <button
                    className={doneQuestion.chat ? "btn btn--primary" : "btn btn--danger"}
                    type="button"
                    onClick={() => {
                      const result = doneReview.review?.confirm();
                      doneReview.dismiss();
                      void result?.catch(
                        reportFailure(doneQuestion.chat ? "turn this off" : "mark this task Done"),
                      );
                    }}
                  >
                    {doneQuestion.confirm}
                  </button>
                </>
              }
            >
              {doneQuestion.detail}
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
                        reportFailure("load earlier tasks")(error);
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
                  <DeploymentOperation bridge={localBridge} snapshot={deploymentAccess} />
                  {accountSignIn && accountSignInAside ? (
                    <AccountSignInAside
                      flow={accountSignIn.flow}
                      onCancel={() => closeAccountSignIn(accountSignIn.flow)}
                      onDone={(state) => {
                        finishAccountSignIn(state, accountSignIn.added);
                        accountSignIn.onAdded?.(state.harnessInstanceId);
                        accountSignIn.onDone?.();
                      }}
                      onReturn={() => setAccountSignInAside(false)}
                      title={accountSignIn.title}
                    />
                  ) : null}
                  {thisDevice ? <FinishSetup device={thisDevice} /> : null}
                  <DeviceConnected />
                  <CompanyEndedNotice />
                  <VoiceIsland ask={<VoiceAsk />} />
                  <SidebarChromeProvider
                    onRestore={toggleSidebar}
                    restoreVisible={!fullWindow && !mobileNavigation && sidebarCollapsed}
                  >
                    {fullWindow ? (
                      children
                    ) : (
                      <WorkspaceLayout
                        launchingBrowser={launchingBrowser}
                        middle={
                          <PlaceStage
                            chromeSignIn={chromeSignIn}
                            hostClient={hostClient}
                            hostConnected={snapshot.connection === "connected"}
                            reportFailure={reportFailure}
                          />
                        }
                      >
                        {children}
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
                      finishAccountSignIn(state, accountSignIn.added);
                      accountSignIn.onAdded?.(state.harnessInstanceId);
                      accountSignIn.onDone?.();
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
                {disconnectNotice ? <AgentDisconnectDialog {...disconnectNotice} /> : null}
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
                <WorkspacePlaceAddress
                  entryPath={entryPath}
                  hostClient={hostClient}
                  restored={placeRestored}
                />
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
      <WorkspaceScreen hostClient={hostClient}>{children}</WorkspaceScreen>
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
  entryPath,
  hostClient,
  restored,
}: {
  readonly entryPath: string;
  readonly hostClient: HostClient;
  /** The viewer whose remembered place has been reopened, kept by the shell. */
  readonly restored: React.RefObject<string | null>;
}) {
  usePlaceSuccession(hostClient);
  const { phone } = useWorkspace();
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
    // On a phone a place would cover the linked conversation. A task reached
    // from Home while the tabs load still gets Home's normal restoration.
    if (phone && opened.pathname === entryPath && taskAt(entryPath) !== null) return;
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
  }, [deploymentId, entryPath, hostClient, known, navigate, phone, userId]);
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

/** The open conversation: whether it is on screen, or put away beside a place, and what shows it. */
interface OpenConversation {
  readonly shown: boolean;
  readonly show: () => void;
}

function ConversationShown({ at }: { readonly at: { current: OpenConversation } }) {
  const { dock } = useWorkspace();
  const shown = useConversationShown();
  useEffect(() => {
    at.current = { shown, show: dock.show };
  }, [at, dock.show, shown]);
  return null;
}

/** A web link another app handed to Opensteer that could not be opened. */
export function WebLinkFailure({
  failure,
  onResolve,
}: {
  readonly failure: { readonly words: string; readonly actions: WebLinkFailureActions } | null;
  readonly onResolve: () => void;
}) {
  useStandingPopUp(
    "web-link",
    failure && {
      title: failure.words,
      tone: "failed",
      action: {
        label: feedbackActions.tryAgain,
        run: () => {
          onResolve();
          void failure.actions.retry();
        },
      },
      onClose: () => {
        onResolve();
        void failure.actions.dismiss();
      },
    },
  );
  return null;
}
