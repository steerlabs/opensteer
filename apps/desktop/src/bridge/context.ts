import type { DesktopPointSettings } from "../app/point.js";
import type { DesktopWebLinks } from "../app/web-links.js";
import type { DesktopPasskeyRequests } from "../passkeys/passkey-requests.js";
import type { DesktopDownloads } from "../downloads/desktop-downloads.js";
import type { DesktopUpdater } from "../app/desktop-updater.js";
import type { DesktopTelemetryService } from "../telemetry/desktop-telemetry.js";
import type { DesktopBrowserPresentationManager } from "../browser/browser-presentation.js";
import type { IpcMain, IpcMainInvokeEvent, NativeImage, WebContents, WebFrameMain } from "electron";
import type { DesktopUpdates } from "@opensteer/client/connections";
import type { DeploymentId, DevicePermissionKey } from "@opensteer/core";
import { admittedDesktopUi, type DesktopUiAuthority } from "../app/app-protocol.js";
import type {
  DesktopOpenInChromeResult,
  DesktopPasswordsStatus,
  DesktopPointSubscription,
  DesktopUseComputerViewInput,
  DesktopUseComputerViewResult,
  DesktopAgentPhoneArtifact,
  DesktopChooseUsbDeviceInput,
  DesktopLocalExecutionStatus,
  DesktopTailscaleShareResult,
  DesktopTailscaleStatus,
  DesktopUpdateMode,
  DesktopUpdateState,
} from "@opensteer/protocol/desktop";
import type { DeploymentAccessService } from "../connections/deployment-access-service.js";
import type { DevicePermissions } from "../permissions/device-permissions.js";
import type { PermissionGuide } from "../permissions/permission-guide.js";
import type { DesktopHostTransport } from "../connections/host-transport.js";
import type { LocalRunnerService } from "../supervisor/local-runner-service.js";
import type { ComputerUseRunnerTargetResult } from "../supervisor/local-runner-authority.js";

export interface BridgeEnvelope {
  readonly bridgeToken: string;
  /** Per-document token created once when the preload loads for a main-frame document. */
  readonly documentToken?: string;
  readonly input?: unknown;
}

export interface DesktopBridgeOptions {
  readonly pointSettings?: Pick<
    DesktopPointSettings,
    "state" | "subscribe" | "setEnabled" | "setShortcut"
  >;
  readonly pointSubscription?: (sender: WebContents, input: DesktopPointSubscription) => void;
  readonly iphone?: {
    readonly service: import("../iphone/iphone-service.js").IphoneService;
    readonly setup: import("../iphone/iphone-setup.js").IphoneSetup;
  };
  readonly mcpAuthorizationLinks?: Pick<
    import("../app/mcp-authorization-links.js").McpAuthorizationLinks,
    "clear"
  >;
  readonly accountLinkCourier?: Pick<
    import("@opensteer/client/connections").AccountDeploymentDirectoryService,
    "issuePersonalHostAccountLinkChallenge" | "completePersonalHostAccountLink"
  >;
  readonly webLinks?: DesktopWebLinks;
  readonly integrationAuthorizations?: import("../app/integration-authorizations.js").DesktopIntegrationAuthorizations;
  readonly isWorkspaceContents?: (
    sender: Pick<WebContents, "send" | "once" | "removeListener" | "isDestroyed">,
  ) => boolean;
  readonly passkeys?: Pick<DesktopPasskeyRequests, "available" | "present">;
  readonly dictation?: import("../dictation/dictation-service.js").DictationService;
  readonly downloads: Pick<DesktopDownloads, "snapshot" | "subscribe" | "open" | "show" | "cancel">;
  /** Pinned to one Deployment, selected or not, and independent of attachment. */
  readonly reverifyHome?: (
    deploymentId: DeploymentId,
  ) => Promise<import("@opensteer/protocol/desktop").DesktopHomeVerification>;
  readonly deploymentUpdates?: (deploymentId: DeploymentId) => DesktopUpdates;
  readonly updates?: Pick<DesktopUpdater, "state" | "subscribe" | "setChannel"> & {
    /** Drives the local updater to the requested stage (`check`, `stage`, or `install`). */
    update(mode: DesktopUpdateMode): Promise<DesktopUpdateState>;
  };
  readonly telemetry?: Pick<
    DesktopTelemetryService,
    "state" | "subscribe" | "setEnabled" | "acknowledgeNotice" | "record"
  >;
  /** What this computer's system lets agents do, and the guide that turns it on here. */
  readonly permissions: Pick<DevicePermissions, "read" | "subscribe"> & {
    readonly turnOn: (permissions: readonly DevicePermissionKey[]) => Promise<void>;
    readonly guide: Pick<PermissionGuide, "close" | "current" | "dragItem" | "subscribe"> & {
      /** The picture macOS shows under the pointer while one file is dragged. */
      readonly dragIcon: (file: string) => Promise<NativeImage>;
      readonly fit: (height: number) => void;
      /** Whether a page is the guide's own. */
      readonly shows: (contents: WebContents) => boolean;
    };
  };
  /** Shows Opensteer's own UI in the window at `path`, in place of the Home's own UI. */
  readonly openStandardUi?: (path: string | undefined) => void | Promise<void>;
  readonly interfaceWindow?: Pick<
    import("../home-ui/desktop-home-ui.js").DesktopHomeUi,
    "standardUiReason" | "openHomeUi"
  >;
  /** The Home's own UI the window shows; without it no Home's own UI is admitted. */
  readonly homeUi?: {
    /** Whether the Home's own UI at `origin` is the one the window may show now. */
    readonly admits: (origin: string) => boolean;
    /** A document of the Home's own UI at `origin` started, as the stock app's boot does. */
    readonly booted: (origin: string, documentToken?: string) => void;
  };
  readonly log?: (
    event: string,
    fields: Readonly<Record<string, string | number | boolean>>,
  ) => void;
  readonly setBrowserScreenAwake?: (windowId: number, id: string, on: boolean) => void;
  readonly setBrowserOrigin?: (windowId: number, id: string, origin: string | null) => void;
  readonly browserPresentation?: DesktopBrowserPresentationManager;
  readonly access: Pick<
    DeploymentAccessService,
    | "addDirect"
    | "addThisMac"
    | "cancel"
    | "checkDeployments"
    | "connectPrivate"
    | "createPersonalDeployment"
    | "linkPersonal"
    | "reauthorize"
    | "refreshDirectory"
    | "reopenSignIn"
    | "retry"
    | "select"
    | "signIn"
    | "signInLink"
    | "signOut"
    | "snapshot"
    | "subscribe"
    | "unlinkPersonal"
  >;
  /** Setting an Android phone up over USB from this window. */
  readonly agentPhone: {
    readonly adb?: Pick<
      import("../app/agent-phone-adb-server.js").AgentPhoneAdbServer,
      "open" | "call" | "close"
    >;
    /** The Agent Phone app this build carries, verified; null when it carries none. */
    readonly readArtifact: () => Promise<DesktopAgentPhoneArtifact | null>;
    /** The page's pick between several phones, from the frame that was asked. */
    readonly chooseUsbDevice: (
      input: DesktopChooseUsbDeviceInput,
      frame: WebFrameMain | null,
    ) => void;
  };
  readonly localVisibility: {
    readonly getSnapshot: () => boolean;
    readonly subscribe: (listener: (visible: boolean) => void) => () => void;
  };
  readonly bridgeToken: string;
  readonly computerUse: {
    readonly onActivationError: (error: unknown) => void;
    readonly checkLocalComputerViewTarget?: (
      deploymentId: string,
      machineId: string,
    ) => Promise<ComputerUseRunnerTargetResult>;
    readonly useComputerViewOnThisMac?: (
      input: DesktopUseComputerViewInput,
    ) => Promise<DesktopUseComputerViewResult>;
    readonly setupApps?: import("@opensteer/protocol/desktop").OpensteerDesktopBridge["computerUseSetupApps"];
    readonly lockedUseStatus?: () => Promise<
      import("@opensteer/protocol/desktop").DesktopLockedUseStatus
    >;
    readonly setLockedUse?: (
      enabled: boolean,
    ) => Promise<import("@opensteer/protocol/desktop").DesktopLockedUseStatus>;
  };
  /** The person's Cloud Computers through main's Account client; absent without an Account service. */
  readonly cloudComputers?: import("@opensteer/client/connections").CloudComputerAccount | null;
  readonly personalDataReset?: {
    oldData(): import("@opensteer/protocol/desktop").DesktopPersonalOldDataState | null;
    prepareErase?(): Promise<import("@opensteer/protocol/desktop").DesktopPersonalOldDataState>;
    cancelErase?(): void;
    startFresh(): Promise<void | "cancelled">;
  };
  /** Touch ID in main, for an action that needs the person present. */
  readonly presencePrompt?: import("../app/presence-prompt.js").MacHomePresencePrompt;
  /** One Touch ID covering the next few changes to the same device. */
  readonly presenceWindow?: Pick<
    import("../app/presence-window.js").PresenceWindow,
    "covers" | "confirm"
  >;
  /** Opensteer moving onto this Mac, Start new here, and their one sentence. */
  readonly mainComputerMoves?: {
    startNewHere(
      deploymentId: string,
    ): Promise<import("@opensteer/protocol/desktop").DesktopStartNewHereResult>;
    retryMoveHere(): Promise<void>;
    cancelMoveHere(): Promise<void>;
    dismissNotice(): void;
  };
  readonly hostTransport: Pick<
    DesktopHostTransport,
    | "cancelRequest"
    | "closeSocketsForOwner"
    | "closeWebSocket"
    | "current"
    | "integrationAuthorizationOrigin"
    | "openWebSocket"
    | "openMediaPort"
    | "sendWebSocket"
  >;
  readonly ipcMain: Pick<IpcMain, "handle" | "removeHandler">;
  /**
   * Opensteer Passwords on this Mac and its approval cards.
   */
  readonly passwords: {
    readonly open: () => Promise<void>;
    readonly status: () => Promise<DesktopPasswordsStatus>;
    readonly subscribe: (listener: (status: DesktopPasswordsStatus) => void) => () => void;
  };
  readonly notifications: {
    /** This app's page in the system's notification settings, where the system has one. */
    readonly openSettings: () => Promise<void>;
    /** The window's live count of questions waiting for the Home it shows, as it badges the app. */
    /** The Home the count came from, when the window says. */
    readonly badgeCount?: (count: number, deploymentId?: string) => void;
    /** Shared process-wide notification presenter for dedupe and thread replacement. */
    readonly presenter?: import("../app/desktop-notifications.js").DesktopNotificationPresenter;
    /** Opens/recreates the window and delivers a clicked notification target. */
    readonly activate?: (
      target: import("@opensteer/protocol/desktop").DesktopNotificationTarget,
    ) => void | Promise<void>;
    /** Persists a per-Home notification enable/disable toggle for background alerts. */
    readonly setPreference?: (deploymentId: DeploymentId, enabled: boolean) => void | Promise<void>;
  };
  readonly tailscale: {
    readonly share: () => Promise<DesktopTailscaleShareResult>;
    readonly status: () => Promise<DesktopTailscaleStatus>;
  };
  readonly portal: {
    readonly openAuthorization: (url: string) => Promise<void>;
    readonly openExternal: (
      url: string,
      browser?: import("@opensteer/protocol/desktop").DesktopExternalBrowserId,
    ) => Promise<void>;
    /** Opens a page in Google Chrome itself; absent where there is no Chrome to ask for. */
    readonly openInChrome?: (url: string) => Promise<DesktopOpenInChromeResult>;
    readonly listInstalledBrowsers?: () => readonly import("@opensteer/protocol/desktop").DesktopInstalledBrowser[];
    /** The chosen folder, or null when the dialog was closed without one. */
    readonly pickFolder: () => Promise<string | null>;
  };
  readonly runner: Pick<
    LocalRunnerService,
    | "recheckEngines"
    | "status"
    | "subscribe"
    | "setUpDevice"
    | "prepareDeviceSetup"
    | "accountSignOutPreview"
    | "presenceSigner"
    | "leaveDeployment"
    | "retryDeviceConnection"
  >;
}

export interface DesktopBridgeContext {
  readonly downloadsSenders: Set<WebContents>;
  readonly updatesSenders: Set<WebContents>;
  readonly pointSettingsSenders: Set<WebContents>;
  readonly telemetrySenders: Set<WebContents>;
  readonly linkedAndroidDevices: Set<string>;
  readonly accessSenders: Set<WebContents>;
  readonly localExecutionSenders: Map<WebContents, DeploymentId>;
  readonly options: DesktopBridgeOptions;
  readonly passwordsSenders: Set<WebContents>;
  readonly permissionSenders: Set<WebContents>;
  readonly watchPermissionSender?: (sender: WebContents) => void;
  readonly unwatchPermissionSender?: (sender: WebContents) => void;
  readonly permissionGuideSenders: Set<WebContents>;
  /**
   * Sign-in toolbars that read their window through the bridge: the only
   * renderers a window's change is pushed to, and each only its own.
   */
  readonly trackedHostSenders: Set<number>;
}

export type DesktopBridgeHandler = (
  event: IpcMainInvokeEvent,
  envelope: BridgeEnvelope,
) => DesktopLocalExecutionStatus | Promise<unknown> | unknown;

export function assertAuthorizedRenderer(
  context: DesktopBridgeContext,
  event: IpcMainInvokeEvent,
  envelope: BridgeEnvelope,
): DesktopUiAuthority {
  if (!envelope || envelope.bridgeToken !== context.options.bridgeToken) {
    throw new Error("Desktop bridge capability is invalid.");
  }
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame || frame.detached) {
    throw new Error("Desktop bridge calls are allowed only from the main application frame.");
  }
  const caller = admittedDesktopUi(frame.url, context.options.homeUi?.admits);
  if (caller === null) {
    throw new Error("Desktop bridge sender is not the bundled Opensteer application.");
  }
  if (caller.kind === "home") {
    // Any admitted bridge call shows the Home's own UI started running.
    if (typeof envelope.documentToken === "string" && envelope.documentToken.length > 0) {
      context.options.homeUi?.booted(caller.origin, envelope.documentToken);
    } else {
      context.options.homeUi?.booted(caller.origin);
    }
  }
  return caller;
}

/**
 * The Home a bridge call speaks for: for Opensteer's own UI, whatever it named;
 * for a Home's own UI, its own Home (refusing a call that names another).
 */
export function bindHomeDeployment(caller: DesktopUiAuthority, named: DeploymentId): DeploymentId;
export function bindHomeDeployment(
  caller: DesktopUiAuthority,
  named: DeploymentId | undefined,
): DeploymentId | undefined;
export function bindHomeDeployment(
  caller: DesktopUiAuthority,
  named: string | undefined,
): string | undefined;
export function bindHomeDeployment(
  caller: DesktopUiAuthority,
  named: string | undefined,
): string | undefined {
  if (caller.kind === "stock") return named;
  if (named !== undefined && named !== caller.deploymentId)
    throw new Error("A Home's own UI may name only its own Home.");
  return caller.deploymentId;
}

/**
 * Pushes `sender` receives while the document that asked is the one it shows:
 * a main-frame document that replaces it (Opensteer's own UI giving way to a
 * Home's own UI, or a reload) asks again for what it wants.
 */
export function trackRenderer(senders: Set<WebContents>, sender: WebContents): void {
  if (senders.has(sender)) return;
  senders.add(sender);
  bindToDocument(sender, () => senders.delete(sender));
}

export function trackLocalExecutionRenderer(
  senders: Map<WebContents, DeploymentId>,
  sender: WebContents,
  deploymentId: DeploymentId,
): void {
  const tracked = senders.has(sender);
  senders.set(sender, deploymentId);
  if (!tracked) bindToDocument(sender, () => senders.delete(sender));
}

/** Calls `forget` once, when `sender`'s main-frame document is replaced, crashes, or goes away. */
export function bindToDocument(
  sender: Pick<WebContents, "once" | "removeListener">,
  forget: () => void,
): void {
  const end = () => {
    sender.removeListener("did-navigate", end);
    sender.removeListener("render-process-gone", end);
    sender.removeListener("destroyed", end);
    forget();
  };
  // Not did-start-loading: Electron fires that for every route change and iframe; did-navigate
  // is a committed main-frame document, never a blocked or same-document navigation.
  sender.once("did-navigate", end);
  sender.once("render-process-gone", end);
  sender.once("destroyed", end);
}
