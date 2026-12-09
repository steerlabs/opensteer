import { desktopSystemUiRequiredCode } from "@opensteer/protocol/desktop";
import { desktopBridgeChannels } from "./desktop-bridge-channels.js";

/**
 * **home**: what any UI for the attached Home needs, within the Home's own
 * authority; the Home's own UI (`app://home-ui`) may call it.
 * **system**: powers the Home does not have (this app's Opensteer account,
 * deployment access, device setup, passwords and passkeys, OS grants, USB and
 * phones, Cloud Computers, updates, Tailscale, authorization callbacks, data
 * reset); only Opensteer's own UI (`app://opensteer`) may call it.
 */
export type DesktopBridgeTier = "home" | "system";

/**
 * Every bridge channel, classified once. A channel missing here is a type
 * error, and main refuses a system channel to the Home's own UI before its
 * handler runs (`registration.ts`). Push channels are listed with the call that
 * subscribes to them. When in doubt, a channel is system.
 */
export const desktopBridgeChannelTiers = {
  // Host transport: the Home's own API, under the window's owner session.
  openHostWebSocket: "home",
  sendHostWebSocket: "home",
  closeHostWebSocket: "home",
  hostWebSocketEvent: "home",
  openHostMediaPort: "home",
  hostMediaPort: "home",
  cancelHostRequest: "home",
  // Which Home is attached and how it is reached; changing it is system.
  getDeploymentAccessSnapshot: "home",
  deploymentAccessSnapshotChanged: "home",
  getLocalExecutionStatus: "home",
  localExecutionStatusChanged: "home",
  getLocalVisibility: "home",
  localVisibilityChanged: "home",
  // The window itself.
  workspaceTabCommand: "home",
  appLink: "home",
  webLinkDelivery: "home",
  openStandardUi: "home",
  // Native browser views of the Home's browser sessions.
  browserNavigationAvailable: "home",
  browserIsLocal: "home",
  browserPresent: "home",
  browserPresentationUpdate: "home",
  browserPresentationRelease: "home",
  browserWindowFocused: "home",
  browserAcquireOverlay: "home",
  browserReleaseOverlay: "home",
  browserFind: "home",
  browserStopFind: "home",
  browserExitFullscreen: "home",
  browserSetGlass: "home",
  browserFocusPage: "home",
  browserExtensions: "home",
  browserActivateExtension: "home",
  browserRemoveExtension: "home",
  browserOpenExtensionStore: "home",
  browserPresentationEvent: "home",
  browserSetAutofill: "home",
  // The stock glass and autofill panels' own channels.
  glassScene: "system",
  autofillScene: "system",
  autofillMeasured: "system",
  autofillChoose: "system",
  // Notifications and the badge.
  notificationActivated: "home",
  getNotificationSupport: "home",
  showNotification: "home",
  testNotification: "home",
  openNotificationSettings: "home",
  setNotificationPreference: "home",
  setBadgeCount: "home",
  // Downloads the Home's browser sessions saved on this computer.
  getDownloads: "home",
  downloadsChanged: "home",
  openDownload: "home",
  showDownload: "home",
  cancelDownload: "home",
  // Dictation on this computer.
  dictationAvailability: "home",
  dictationStart: "home",
  dictationDownload: "home",
  dictationStop: "home",
  dictationCancel: "home",
  dictationSettings: "home",
  dictationEvent: "home",
  // Opening links, the viewer's clipboard, picking a folder.
  openExternalUrl: "home",
  openInChrome: "home",
  listInstalledBrowsers: "home",
  clipboardWriteText: "home",
  writeViewerClipboard: "home",
  pasteViewerClipboard: "home",
  setViewerKeyboardActive: "home",
  pickFolder: "home",
  // Telemetry and diagnostics the page reports; changing consent is system.
  getTelemetry: "home",
  telemetryChanged: "home",
  recordTelemetry: "home",
  reportDisplayDiagnostic: "home",
  reportRealtimeDiagnostic: "home",
  reportRendererFailure: "home",
  setTelemetryEnabled: "system",
  acknowledgeTelemetryNotice: "system",
  // The Opensteer account and deployment access.
  signIn: "system",
  signOut: "system",
  reauthorize: "system",
  select: "system",
  addDirect: "system",
  connectPrivate: "system",
  createPersonalDeployment: "system",
  addThisMac: "system",
  restoreHere: "system",
  startNewHere: "system",
  cancelRestoreWait: "system",
  retryMoveHere: "system",
  cancelMoveHere: "system",
  dismissMainComputerNotice: "system",
  checkDeployments: "system",
  refreshDirectory: "system",
  retry: "system",
  cancel: "system",
  linkPersonal: "system",
  unlinkPersonal: "system",
  issuePersonalAccountLinkChallenge: "system",
  completePersonalAccountLink: "system",
  cloudComputerRead: "system",
  cloudComputerAct: "system",
  // Authorization callbacks: agent connections and integrations.
  mcpAuthorization: "system",
  dismissMcpAuthorization: "system",
  receiveLoopbackAuthCallback: "system",
  cancelLoopbackAuthCallback: "system",
  integrationAuthorizationReturn: "system",
  integrationAuthorizationSubscription: "system",
  finishIntegrationAuthorization: "system",
  openIntegrationAuthorization: "system",
  prepareIntegrationAuthorizationReturn: "system",
  // This computer as a device: setup, enrollment, its engines.
  setUpDevice: "system",
  prepareDeviceSetup: "system",
  bindDeviceSession: "system",
  provePresence: "system",
  retryDeviceConnection: "system",
  leaveDeployment: "system",
  accountSignOutPreview: "system",
  recheckLocalEngines: "system",
  // Passwords and passkeys.
  getPasswordsStatus: "system",
  passwordsStatusChanged: "system",
  openPasswords: "system",
  passkeyAvailable: "system",
  passkeyPresent: "system",
  // Starting fresh.
  personalOldData: "system",
  personalStartFresh: "system",
  personalPrepareErase: "system",
  personalCancelErase: "system",
  // OS grants and their panels.
  useComputerViewOnThisMac: "system",
  getComputerUsePermissions: "system",
  requestComputerUsePermissions: "system",
  openComputerUsePermissionsPanel: "system",
  closeComputerUsePermissionsPanel: "system",
  openComputerUseSystemSettings: "system",
  openComputerAppSetup: "system",
  computerAppSetupStatus: "system",
  computerAppSetupBegin: "system",
  computerAppSetupShowAgain: "system",
  computerAppSetupStartDrag: "system",
  closeComputerAppSetup: "system",
  checkFullDiskAccess: "system",
  requestFullDiskAccess: "system",
  closeFullDiskAccessPanel: "system",
  getDeviceAsks: "system",
  deviceAsksChanged: "system",
  openDeviceAskSettings: "system",
  dismissDeviceAsk: "system",
  // USB and phones.
  chooseUsbDevice: "system",
  usbDeviceChoice: "system",
  agentPhoneAdbOpen: "system",
  agentPhoneAdbCall: "system",
  agentPhoneAdbClose: "system",
  agentPhoneAdbAuthorize: "system",
  readAgentPhoneArtifact: "system",
  iphoneDetach: "system",
  iphoneWifiStatus: "system",
  iphoneConfigureWifi: "system",
  iphoneSetupWifi: "system",
  iphoneDetachComplete: "system",
  iphonePendingDetaches: "system",
  iphoneSetupBegin: "system",
  iphoneSetupChoose: "system",
  iphoneSetupAdd: "system",
  iphoneSetupHelp: "system",
  iphoneSetupRetry: "system",
  iphoneSetupComplete: "system",
  iphoneSetupFailed: "system",
  iphoneSetupStatus: "system",
  iphoneSetupCancel: "system",
  iphoneSetupSubscribe: "system",
  iphoneSetupUnsubscribe: "system",
  iphoneSetupChanged: "system",
  // App and deployment updates, relaunching the app.
  getUpdate: "system",
  updateChanged: "system",
  setUpdateChannel: "system",
  downloadUpdate: "system",
  restartToUpdate: "system",
  deploymentUpdateStatus: "system",
  deploymentUpdateRequest: "system",
  deploymentUpdateCancel: "system",
  relaunchApp: "system",
  // Tailscale.
  tailscaleStatus: "system",
  tailscaleShare: "system",
} as const satisfies Record<keyof typeof desktopBridgeChannels, DesktopBridgeTier>;

const tierByWireName: ReadonlyMap<string, DesktopBridgeTier> = new Map(
  (Object.keys(desktopBridgeChannels) as (keyof typeof desktopBridgeChannels)[]).map((name) => [
    desktopBridgeChannels[name],
    desktopBridgeChannelTiers[name],
  ]),
);

/** The tier of one IPC channel by its wire name; a channel not in the table is system. */
export function desktopBridgeTier(channel: string): DesktopBridgeTier {
  return tierByWireName.get(channel) ?? "system";
}

export class DesktopSystemUiRequiredError extends Error {
  readonly code = desktopSystemUiRequiredCode;
  constructor() {
    super(`${desktopSystemUiRequiredCode}: Opensteer's own UI does this, not a custom UI.`);
    this.name = "DesktopSystemUiRequiredError";
  }
}
