import type { DesktopWebLinks } from "../app/web-links.js";
import type { DesktopPasskeyRequests } from "../passkeys/passkey-requests.js";
import type { DesktopDownloads } from "../downloads/desktop-downloads.js";
import type { DesktopUpdater } from "../app/desktop-updater.js";
import type { DesktopTelemetryService } from "../telemetry/desktop-telemetry.js";
import type { DesktopBrowserPresentationManager } from "../browser/browser-presentation.js";
import type { IpcMain, IpcMainInvokeEvent, NativeImage, WebContents, WebFrameMain } from "electron";
import type { DesktopUpdates } from "@opensteer/client/connections";
import type { DeploymentId } from "@opensteer/core";
import type {
  DesktopOpenInChromeResult,
  DesktopComputerAppSetupStatus,
  DesktopComputerAppSetupTarget,
  DesktopOpenComputerAppSetupInput,
  DesktopOpenComputerAppSetupResult,
  DesktopComputerUseSettingsPane,
  DesktopPasswordsStatus,
  DesktopUseComputerViewInput,
  DesktopUseComputerViewResult,
  DesktopAgentPhoneArtifact,
  DesktopChooseUsbDeviceInput,
  DesktopLocalExecutionStatus,
  DesktopTailscaleShareResult,
  DesktopTailscaleStatus,
} from "@opensteer/protocol/desktop";
import type { DeploymentAccessService } from "../connections/deployment-access-service.js";
import type { DesktopHostTransport } from "../connections/host-transport.js";
import type { LocalRunnerService } from "../supervisor/local-runner-service.js";
import type { ComputerUsePermissions } from "@opensteer/protocol";
import type { ComputerUseRunnerTargetResult } from "../supervisor/local-runner-authority.js";

import { DesktopSystemUiRequiredError } from "./desktop-bridge-tiers.js";

export interface BridgeEnvelope {
  readonly bridgeToken: string;
  readonly input?: unknown;
}

export interface DesktopBridgeOptions {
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
  readonly deploymentUpdates?: (deploymentId: DeploymentId) => DesktopUpdates;
  readonly updates?: Pick<DesktopUpdater, "state" | "subscribe" | "download" | "setChannel"> & {
    /** Restarts into the downloaded version, refusing an unavailable or reserved action. */
    restart(): void | Promise<void>;
  };
  readonly telemetry?: Pick<
    DesktopTelemetryService,
    "state" | "subscribe" | "setEnabled" | "acknowledgeNotice" | "record"
  >;
  readonly deviceAsks?: {
    readonly activeAsks: () => readonly import("@opensteer/protocol/desktop").DesktopDeviceAsk[];
    readonly subscribe: (
      listener: (asks: readonly import("@opensteer/protocol/desktop").DesktopDeviceAsk[]) => void,
    ) => () => void;
    readonly openSystemSettings: (
      permission: import("@opensteer/core").DevicePermissionKey,
    ) => Promise<boolean>;
    readonly dismiss: (requestId?: import("@opensteer/core").RequestId) => void;
  };
  readonly relaunchApp?: () => void;
  /** Shows Opensteer's own UI in the window at `path`, in place of the Home's own UI. */
  readonly openStandardUi?: (path: string | undefined) => void | Promise<void>;
  readonly log?: (
    event: string,
    fields: Readonly<Record<string, string | number | boolean>>,
  ) => void;
  readonly browserPresentation?: DesktopBrowserPresentationManager;
  readonly access: Pick<
    DeploymentAccessService,
    | "addDirect"
    | "cancel"
    | "checkDeployments"
    | "connectPrivate"
    | "createPersonalDeployment"
    | "linkPersonal"
    | "reauthorize"
    | "refreshDirectory"
    | "removeFromAccount"
    | "retry"
    | "select"
    | "signIn"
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
  readonly computerApps: {
    /** This desktop's approval key's public half, for the page on this Mac to register. */

    /**
     * Waits for this Mac's answer to one of the Deployment's setup requests by
     * id, which reaches this Mac through its Runner like every other.
     */

    /**
     * The setup guide for apps the helper serves: one panel on this Mac that
     * takes every macOS step an app's access needs.
     */
    /** The picture macOS shows under the pointer while one file is dragged. */
    readonly dragIcon: (file: string) => Promise<NativeImage>;
    readonly setup: {
      readonly begin: (input: DesktopComputerAppSetupTarget) => Promise<void>;
      readonly close: (input: DesktopComputerAppSetupTarget) => Promise<void>;
      /** The installed helper to drag, while that is the step; null otherwise. */
      readonly dragItem: () => { readonly file: string } | null;
      readonly open: (
        input: DesktopOpenComputerAppSetupInput,
      ) => Promise<DesktopOpenComputerAppSetupResult>;
      readonly showAgain: () => Promise<void>;
      readonly status: () => Promise<DesktopComputerAppSetupStatus>;
    };
  };
  /**
   * The two computer-use panels' own surface. The approval reads and answers a
   * token the main process minted; the permissions panel reads, asks and opens
   * one System Settings pane by name.
   */
  readonly computerUse: {
    readonly onActivationError: (error: unknown) => void;
    readonly checkLocalComputerViewTarget?: (
      deploymentId: string,
      machineId: string,
    ) => Promise<ComputerUseRunnerTargetResult>;
    readonly useComputerViewOnThisMac?: (
      input: DesktopUseComputerViewInput,
    ) => Promise<DesktopUseComputerViewResult>;
    /** Reads the presentation for the panel whose own contents are `sender`. */

    /** Answers for the panel whose own contents are `sender`, and no other. */

    readonly closePermissionsPanel: () => Promise<void>;
    readonly openPermissionsPanel: () => Promise<void>;
    /** Throws `AdHocSignedHelperError` when this build would refuse its own helper. */
    readonly verifyBundledHelper: () => Promise<void>;
    readonly openSystemSettings: (pane: DesktopComputerUseSettingsPane) => Promise<void>;
    readonly permissions: () => Promise<ComputerUsePermissions>;
    readonly requestPermissions: (
      pane: DesktopComputerUseSettingsPane,
    ) => Promise<ComputerUsePermissions>;
  };
  readonly fullDiskAccess: {
    readonly check: () => Promise<boolean>;
    readonly closePanel: () => Promise<void>;
    readonly request: () => Promise<void>;
  };
  /** The person's Cloud Computers through main's Account client; absent without an Account service. */
  readonly cloudComputers?: import("@opensteer/client/connections").CloudComputerAccount | null;
  readonly personalDataReset?: {
    oldData(): import("@opensteer/protocol/desktop").DesktopPersonalOldDataState | null;
    startFresh(): Promise<void>;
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
    /** The window's live Needs you count for the Home it shows, as it badges the app. */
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
    | "bindDeviceSession"
    | "leaveDeployment"
    | "retryDeviceConnection"
  >;
}

export interface DesktopBridgeContext {
  readonly downloadsSenders: Set<WebContents>;
  readonly updatesSenders: Set<WebContents>;
  readonly telemetrySenders: Set<WebContents>;
  readonly linkedAndroidDevices: Set<string>;
  readonly accessSenders: Set<WebContents>;
  readonly localExecutionSenders: Map<WebContents, DeploymentId>;
  readonly options: DesktopBridgeOptions;
  readonly passwordsSenders: Set<WebContents>;
  /**
   * Sign-in toolbars that read their window through the bridge: the only
   * renderers a window's change is pushed to, and each only its own.
   */
  readonly trackedHostSenders: Set<number>;
  /**
   * Calls on a home-tier channel, marked by the registration before their
   * handler runs: the only calls the Home's own UI may make.
   */
  readonly homeTierCalls: WeakSet<IpcMainInvokeEvent>;
}

export type DesktopBridgeHandler = (
  event: IpcMainInvokeEvent,
  envelope: BridgeEnvelope,
) => DesktopLocalExecutionStatus | Promise<unknown> | unknown;

export function assertAuthorizedRenderer(
  context: DesktopBridgeContext,
  event: IpcMainInvokeEvent,
  envelope: BridgeEnvelope,
): void {
  if (!envelope || envelope.bridgeToken !== context.options.bridgeToken) {
    throw new Error("Desktop bridge capability is invalid.");
  }
  const frame = event.senderFrame;
  if (!frame || frame !== event.sender.mainFrame) {
    throw new Error("Desktop bridge calls are allowed only from the main application frame.");
  }
  let senderUrl: URL;
  try {
    senderUrl = new URL(frame.url);
  } catch {
    throw new Error("Desktop bridge sender URL is invalid.");
  }
  if (
    senderUrl.protocol !== "app:" ||
    (senderUrl.hostname !== "opensteer" && senderUrl.hostname !== "home-ui") ||
    senderUrl.port ||
    senderUrl.username ||
    senderUrl.password
  ) {
    throw new Error("Desktop bridge sender is not the bundled Opensteer application.");
  }
  // The Home's own UI holds the Home's authority and no more.
  if (senderUrl.hostname === "home-ui" && !context.homeTierCalls.has(event))
    throw new DesktopSystemUiRequiredError();
}

/** The call came from a frame of the Home's own UI (`app://home-ui`). */
export function senderIsHomeUi(event: Pick<IpcMainInvokeEvent, "senderFrame">): boolean {
  try {
    const url = new URL(event.senderFrame?.url ?? "");
    return url.protocol === "app:" && url.hostname === "home-ui";
  } catch {
    return false;
  }
}

export function trackRenderer(senders: Set<WebContents>, sender: WebContents): void {
  if (senders.has(sender)) return;
  senders.add(sender);
  sender.once("destroyed", () => senders.delete(sender));
}

export function trackLocalExecutionRenderer(
  senders: Map<WebContents, DeploymentId>,
  sender: WebContents,
  deploymentId: DeploymentId,
): void {
  const tracked = senders.has(sender);
  senders.set(sender, deploymentId);
  if (!tracked) sender.once("destroyed", () => senders.delete(sender));
}
