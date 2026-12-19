import {
  type ComputerUseInstalledAppsParams,
  ComputerUseInstalledAppsParamsSchema,
  ComputerUseInstalledAppsResultSchema,
  DesktopIphoneSetupBeginSchema,
  DesktopIphoneDetachInputSchema,
  DesktopIphoneDetachCompleteSchema,
  DesktopIphoneDetachStatusSchema,
  DesktopIphoneSetupChooseSchema,
  DesktopIphoneSetupAddSchema,
  DesktopIphoneSetupHelpSchema,
  DesktopIphoneSetupCompleteSchema,
  DesktopIphoneSetupFailureSchema,
  DesktopIphoneSetupIdSchema,
  DesktopIphoneSetupStatusSchema,
  DesktopIphoneSetupWifiSchema,
  DesktopIphoneWifiInputSchema,
  DesktopIphoneConfigureWifiSchema,
  DesktopIphoneWifiStatusSchema,
  type DesktopIphoneSetupBridge,
} from "@opensteer/protocol/desktop";
import {
  DesktopIntegrationAuthorizationReturnSchema,
  DesktopIntegrationAuthorizationSubscriptionSchema,
  DesktopFinishIntegrationAuthorizationInputSchema,
  type DesktopIntegrationAuthorizationReturn,
  type DesktopFinishIntegrationAuthorizationInput,
} from "@opensteer/protocol/desktop";
import {
  IssuePersonalHostAccountLinkChallengeRequestSchema,
  IssuePersonalHostAccountLinkChallengeResponseSchema,
  CompletePersonalHostAccountLinkRequestSchema,
  CompletePersonalHostAccountLinkResponseSchema,
} from "@opensteer/control-plane-protocol";
import {
  type DesktopAgentPhoneAdbBridge,
  DesktopAgentPhoneAdbOpenSchema,
  DesktopAgentPhoneAdbOpenResultSchema,
  DesktopAgentPhoneAdbCallSchema,
  DesktopAgentPhoneAdbResultSchema,
  DesktopAgentPhoneAdbSessionSchema,
  DesktopWebLinkDeliverySchema,
  DesktopWebLinkSchema,
} from "@opensteer/protocol/desktop";
import type { DictationPort } from "@opensteer/protocol/dictation";
import type { ViewerClipboardBridge } from "@opensteer/client/editing";
import {
  DesktopDownloadsSnapshotSchema,
  DesktopHomeUiTargetSchema,
  DesktopStandardUiReasonSchema,
  DesktopOpenHomeUiResultSchema,
  type DesktopHomeUiTarget,
  DesktopTelemetryStateSchema,
  DesktopUpdateStateSchema,
  DesktopUpdateChannelSchema,
  DesktopUpdateModeSchema,
  RendererTelemetryPayloadSchema,
  DesktopDeploymentUpdateRequestInputSchema,
  DesktopDeploymentUpdateRequestResultSchema,
  DesktopDeploymentUpdateStatusInputSchema,
  DesktopDeploymentUpdateStatusResultSchema,
  AgentConnectionAuthorizationTargetSchema,
  type AgentConnectionAuthorizationTarget,
  DesktopDownloadActionResultSchema,
  DesktopDownloadTargetSchema,
  type DesktopDownloadsBridge,
  type DesktopDeploymentUpdatesBridge,
  type DesktopTelemetryBridge,
  type DesktopUpdatesBridge,
} from "@opensteer/protocol/desktop";
import { BrowserPresentationResultSchema } from "./bridge/browser-presentation-result.js";
import {
  DesktopBrowserNavigationAvailableSchema,
  DesktopBrowserPresentationLocalInputSchema,
  DesktopBrowserPresentInputSchema,
  DesktopBrowserPresentResultSchema,
  DesktopBrowserPresentationUpdateInputSchema,
  DesktopBrowserPresentationUpdateResultSchema,
  DesktopBrowserPresentationTargetSchema,
  DesktopBrowserOverlayInputSchema,
  DesktopBrowserOverlaySourceSchema,
  DesktopBrowserFindInputSchema,
  DesktopBrowserGlassInputSchema,
  DesktopBrowserAutofillInputSchema,
  DesktopBrowserPresentationEventSchema,
  DesktopBrowserExtensionsSchema,
  DesktopBrowserExtensionActivationSchema,
  DesktopBrowserExtensionRemovalSchema,
  type DesktopBrowserPresentationBridge,
} from "@opensteer/protocol/desktop";
import { z } from "zod";
import { contextBridge, ipcRenderer } from "electron";
import type {
  DesktopPersonalTabCommand,
  DesktopAppLink,
  DeploymentAccessSnapshot,
  DesktopAgentPhoneArtifact,
  DesktopChooseUsbDeviceInput,
  DesktopUsbDeviceChoice,
  DesktopComputerAppSetupStatus,
  DesktopComputerAppSetupTarget,
  DesktopOpenComputerAppSetupInput,
  DesktopOpenComputerAppSetupResult,
  DesktopAddDirectRouteInput,
  DesktopCloseHostWebSocketInput,
  DesktopComputerUsePermissionsResult,
  DesktopLockedUseStatus,
  DesktopSetLockedUseInput,
  DesktopConnectPrivateDeploymentInput,
  DesktopDeviceAskDismissInput,
  DesktopDeviceAskOpenSettingsInput,
  DesktopDeviceAskOpenSettingsResult,
  DesktopDeviceAsksResult,
  DesktopFullDiskAccessStatus,
  DesktopOpenComputerUsePermissionsPanelResult,
  DesktopOpenComputerUseSettingsInput,
  DesktopCancelHostRequestInput,
  DesktopHostWebSocketCommand,
  DesktopHostWebSocketEvent,
  DesktopLocalExecutionStatus,
  DesktopLocalExecutionInput,
  DesktopPresenceProveInput,
  DesktopPresenceProveResult,
  DesktopLoopbackAuthCallbackInput,
  DesktopLoopbackAuthCallbackResult,
  DesktopOpenExternalUrlInput,
  DesktopOpenExternalUrlResult,
  DesktopOpenInChromeResult,
  DesktopOpenHostWebSocketInput,
  DesktopOpenHostWebSocketResult,
  DesktopOpenIntegrationAuthorizationInput,
  DesktopOpenIntegrationAuthorizationResult,
  DesktopPrepareIntegrationAuthorizationReturnInput,
  DesktopPrepareIntegrationAuthorizationReturnResult,
  DesktopPickFolderResult,
  DesktopRequestFullDiskAccessResult,
  DesktopAddThisMacInput,
  DesktopMainComputerChoiceInput,
  DesktopBadgeCountInput,
  DesktopNotificationResult,
  DesktopNotificationSupport,
  DesktopNotificationTarget,
  DesktopNotificationTestResult,
  DesktopPasswordsStatus,
  DesktopSelectDeploymentInput,
  DesktopStartLocalRunnerInput,
  DesktopTailscaleShareResult,
  DesktopTailscaleStatus,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import {
  DisplayClientDiagnosticSchema,
  RealtimeFrameDiagnosticSchema,
  RendererFailureDiagnosticSchema,
  DesktopPersonalTabCommandSchema,
  DesktopAppLinkSchema,
  DesktopPointEventSchema,
  DesktopPointStateSchema,
  DesktopPointShortcutSchema,
  type DesktopPointBridge,
  type DesktopPointEvent,
  type DesktopPointSubscription,
  DeploymentAccessSnapshotSchema,
  DesktopHomeVerificationSchema,
  DesktopPersonalOldDataStateSchema,
  DesktopCloudComputerActInputSchema,
  DesktopCloudComputerActResultSchema,
  DesktopCloudComputerReadResultSchema,
  DesktopChooseUsbDeviceInputSchema,
  DesktopReadAgentPhoneArtifactResultSchema,
  DesktopUsbDeviceChoiceSchema,
  DesktopComputerAppSetupStatusSchema,
  DesktopComputerAppSetupTargetSchema,
  DesktopOpenComputerAppSetupInputSchema,
  DesktopOpenComputerAppSetupResultSchema,
  DesktopAddDirectRouteInputSchema,
  DesktopCloseHostWebSocketInputSchema,
  DesktopUseComputerViewInputSchema,
  DesktopUseComputerViewResultSchema,
  DesktopComputerUsePermissionsResultSchema,
  DesktopLockedUseStatusSchema,
  DesktopSetLockedUseInputSchema,
  DesktopOpenComputerUsePermissionsPanelResultSchema,
  DesktopOpenComputerUseSettingsInputSchema,
  DesktopConnectPrivateDeploymentInputSchema,
  DesktopDeviceAskDismissInputSchema,
  DesktopDeviceAskOpenSettingsInputSchema,
  DesktopDeviceAskOpenSettingsResultSchema,
  DesktopDeviceAsksResultSchema,
  DesktopFullDiskAccessStatusSchema,
  DesktopCancelHostRequestInputSchema,
  DesktopHostWebSocketCommandSchema,
  DesktopHostWebSocketEventSchema,
  DesktopLocalExecutionInputSchema,
  DesktopLocalExecutionStatusSchema,
  DesktopLoopbackAuthCallbackInputSchema,
  DesktopLoopbackAuthCallbackResultSchema,
  DesktopInstalledBrowsersResultSchema,
  DesktopOpenExternalUrlInputSchema,
  DesktopOpenExternalUrlResultSchema,
  DesktopOpenInChromeResultSchema,
  settleDesktopAccessAnswer,
  DesktopPickFolderResultSchema,
  DesktopOpenHostWebSocketInputSchema,
  DesktopOpenHostWebSocketResultSchema,
  DesktopOpenIntegrationAuthorizationInputSchema,
  DesktopOpenIntegrationAuthorizationResultSchema,
  DesktopPrepareIntegrationAuthorizationReturnInputSchema,
  DesktopPrepareIntegrationAuthorizationReturnResultSchema,
  DesktopRequestFullDiskAccessResultSchema,
  DesktopAddThisMacInputSchema,
  DesktopAddThisMacResultSchema,
  DesktopMainComputerChoiceInputSchema,
  DesktopStartNewHereResultSchema,
  DesktopBadgeCountInputSchema,
  DesktopNotificationPreferenceInputSchema,
  DesktopNotificationResultSchema,
  DesktopNotificationSupportSchema,
  DesktopNotificationTargetSchema,
  DesktopNotificationTestResultSchema,
  DesktopPasswordsStatusSchema,
  DesktopSelectDeploymentInputSchema,
  DesktopSignInInputSchema,
  DesktopSignInLinkSchema,
  DesktopStartLocalRunnerInputSchema,
  DesktopTailscaleShareResultSchema,
  DesktopTailscaleStatusSchema,
  type DesktopCreatePersonalDeploymentInput,
  type DesktopNotificationPreferenceInput,
  type DesktopSignInInput,
  type DesktopSignInLink,
} from "@opensteer/protocol/desktop";
import {
  DictationAvailabilitySchema,
  DictationEventSchema,
  DictationSessionInputSchema,
} from "@opensteer/protocol/dictation";
import { PasswordsBridgeResultSchema } from "./bridge/passwords-result.js";
import { desktopBridgeChannels } from "./bridge/desktop-bridge-channels.js";

const argumentPrefix = "--opensteer-desktop-bridge-token=";
const bridgeToken = process.argv
  .find((argument) => argument.startsWith(argumentPrefix))
  ?.slice(argumentPrefix.length);

if (!bridgeToken || bridgeToken.length < 32 || bridgeToken.length > 255) {
  throw new Error("Opensteer desktop bridge capability is missing.");
}

// Buffer an activation target that arrives while a freshly recreated window is
// still booting React so clicking an OS notification never races mount.
const notificationActivationListeners = new Set<(target: DesktopNotificationTarget) => void>();
let pendingNotificationActivation: DesktopNotificationTarget | null = null;
ipcRenderer.on(
  desktopBridgeChannels.notificationActivated,
  (_event: Electron.IpcRendererEvent, value: unknown) => {
    const parsed = DesktopNotificationTargetSchema.safeParse(value);
    if (!parsed.success) return;
    if (notificationActivationListeners.size === 0) {
      pendingNotificationActivation = parsed.data;
      return;
    }
    for (const listener of notificationActivationListeners) listener(parsed.data);
  },
);

// Fresh per-document token created once when this preload loads for a main-frame document.
const documentToken = globalThis.crypto.randomUUID();

async function invoke<T>(channel: string, input?: unknown): Promise<T> {
  return ipcRenderer.invoke(channel, {
    bridgeToken,
    documentToken,
    ...(input === undefined ? {} : { input }),
  }) as Promise<T>;
}

/** An access operation: nothing on success, its sentence thrown on a refusal made on purpose. */
async function invokeAccess(channel: string, input?: unknown): Promise<void> {
  settleDesktopAccessAnswer(await invoke(channel, input));
}

async function invokePasswords<T = unknown>(channel: string, input?: unknown): Promise<T> {
  const result = PasswordsBridgeResultSchema.parse(await invoke(channel, input));
  if (!result.ok) throw new Error(result.message);
  return (result.value ?? undefined) as T;
}

async function invokePresentation(channel: string, input?: unknown): Promise<unknown> {
  const result = BrowserPresentationResultSchema.parse(await invoke(channel, input));
  if (!result.ok)
    // ContextBridge copies Error.message but drops custom Error fields.
    throw Object.freeze({
      message: `Native browser presentation unavailable: ${result.reason}`,
      reason: result.reason,
    });
  return result.value;
}

const browserPresentation: DesktopBrowserPresentationBridge =
  Object.freeze<DesktopBrowserPresentationBridge>({
    setNavigationAvailable: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserNavigationAvailable,
        DesktopBrowserNavigationAvailableSchema.parse(input),
      );
    },
    isLocal: async (input) =>
      z
        .boolean()
        .parse(
          await invokePresentation(
            desktopBridgeChannels.browserIsLocal,
            DesktopBrowserPresentationLocalInputSchema.parse(input),
          ),
        ),
    present: async (input) =>
      DesktopBrowserPresentResultSchema.parse(
        await invokePresentation(
          desktopBridgeChannels.browserPresent,
          DesktopBrowserPresentInputSchema.parse(input),
        ),
      ),
    update: async (input) =>
      DesktopBrowserPresentationUpdateResultSchema.parse(
        await invokePresentation(
          desktopBridgeChannels.browserPresentationUpdate,
          DesktopBrowserPresentationUpdateInputSchema.parse(input),
        ),
      ),
    release: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserPresentationRelease,
        DesktopBrowserPresentationTargetSchema.parse(input),
      );
    },
    setFrameOrigin: async (id, origin) => {
      await invokePresentation(desktopBridgeChannels.browserFrameOrigin, { id, origin });
    },
    setFrameScreenAwake: async (id, on) => {
      await invokePresentation(desktopBridgeChannels.browserFrameScreenAwake, { id, on });
    },
    personPresent: async () =>
      z.boolean().parse(await invokePresentation(desktopBridgeChannels.browserPersonPresent)),
    windowFocused: async () =>
      z.boolean().parse(await invokePresentation(desktopBridgeChannels.browserWindowFocused)),
    acquireOverlay: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserAcquireOverlay,
        DesktopBrowserOverlayInputSchema.parse(input),
      );
    },
    releaseOverlay: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserReleaseOverlay,
        DesktopBrowserOverlayInputSchema.parse(input),
      );
    },
    describeOverlay: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserDescribeOverlay,
        DesktopBrowserOverlaySourceSchema.parse(input),
      );
    },
    find: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserFind,
        DesktopBrowserFindInputSchema.parse(input),
      );
    },
    stopFind: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserStopFind,
        DesktopBrowserPresentationTargetSchema.parse(input),
      );
    },
    exitFullscreen: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserExitFullscreen,
        DesktopBrowserPresentationTargetSchema.parse(input),
      );
    },
    focusPage: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserFocusPage,
        DesktopBrowserPresentationTargetSchema.parse(input),
      );
    },
    extensions: async (input) =>
      DesktopBrowserExtensionsSchema.nullable().parse(
        await invokePresentation(
          desktopBridgeChannels.browserExtensions,
          DesktopBrowserPresentationTargetSchema.parse(input),
        ),
      ),
    activateExtension: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserActivateExtension,
        DesktopBrowserExtensionActivationSchema.parse(input),
      );
    },
    removeExtension: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserRemoveExtension,
        DesktopBrowserExtensionRemovalSchema.parse(input),
      );
    },
    openExtensionStore: async (input) => {
      await invokePresentation(
        desktopBridgeChannels.browserOpenExtensionStore,
        DesktopBrowserPresentationTargetSchema.parse(input),
      );
    },
    setAutofill: (input) => {
      void invokePresentation(
        desktopBridgeChannels.browserSetAutofill,
        DesktopBrowserAutofillInputSchema.parse(input),
      ).catch((error: unknown) => console.error(error));
    },
    setGlass: (input) => {
      void invokePresentation(
        desktopBridgeChannels.browserSetGlass,
        DesktopBrowserGlassInputSchema.parse(input),
      ).catch((error: unknown) => console.error(error));
    },
    onEvent: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(DesktopBrowserPresentationEventSchema.parse(value));
      ipcRenderer.on(desktopBridgeChannels.browserPresentationEvent, receive);
      return () => {
        ipcRenderer.removeListener(desktopBridgeChannels.browserPresentationEvent, receive);
      };
    },
  });

let pendingMcpAuthorization: AgentConnectionAuthorizationTarget | null = null;
const mcpAuthorizationListeners = new Set<(target: AgentConnectionAuthorizationTarget) => void>();
ipcRenderer.on(desktopBridgeChannels.mcpAuthorization, (_event, value: unknown) => {
  const target = AgentConnectionAuthorizationTargetSchema.safeParse(value);
  if (!target.success) return;
  pendingMcpAuthorization = target.data;
  for (const listener of mcpAuthorizationListeners) listener(target.data);
});

const bridge: OpensteerDesktopBridge & ViewerClipboardBridge = Object.freeze({
  writeViewerClipboard: (items: Parameters<ViewerClipboardBridge["writeViewerClipboard"]>[0]) =>
    invoke<void>(desktopBridgeChannels.writeViewerClipboard, items),
  pasteViewerClipboard: () => invoke<void>(desktopBridgeChannels.pasteViewerClipboard),
  setViewerKeyboardActive: (active: boolean) =>
    invoke<void>(desktopBridgeChannels.setViewerKeyboardActive, z.boolean().parse(active)),
  personalDataReset: {
    oldData: async () =>
      DesktopPersonalOldDataStateSchema.nullable().parse(
        await invoke(desktopBridgeChannels.personalOldData),
      ),
    prepareErase: async () =>
      DesktopPersonalOldDataStateSchema.parse(
        await invoke(desktopBridgeChannels.personalPrepareErase),
      ),
    cancelErase: () => invoke<void>(desktopBridgeChannels.personalCancelErase),
    startFresh: () => invoke<void | "cancelled">(desktopBridgeChannels.personalStartFresh),
  },
  addThisMac: async (input: DesktopAddThisMacInput) => {
    const answer = await invoke(
      desktopBridgeChannels.addThisMac,
      DesktopAddThisMacInputSchema.parse(input),
    );
    settleDesktopAccessAnswer(answer);
    return DesktopAddThisMacResultSchema.parse(answer);
  },
  startNewHere: async (input: DesktopMainComputerChoiceInput) =>
    DesktopStartNewHereResultSchema.parse(
      await invoke(
        desktopBridgeChannels.startNewHere,
        DesktopMainComputerChoiceInputSchema.parse(input),
      ),
    ),
  retryMoveHere: () => invoke<void>(desktopBridgeChannels.retryMoveHere),
  cancelMoveHere: () => invoke<void>(desktopBridgeChannels.cancelMoveHere),
  dismissMainComputerNotice: () => invoke<void>(desktopBridgeChannels.dismissMainComputerNotice),
  cloudComputerRead: async () =>
    DesktopCloudComputerReadResultSchema.parse(
      await invoke(desktopBridgeChannels.cloudComputerRead),
    ),
  cloudComputerAct: async (
    input: import("@opensteer/protocol/desktop").DesktopCloudComputerActInput,
  ) =>
    DesktopCloudComputerActResultSchema.parse(
      await invoke(
        desktopBridgeChannels.cloudComputerAct,
        DesktopCloudComputerActInputSchema.parse(input),
      ),
    ),
  openStandardUi: (path?: string) =>
    invoke<void>(desktopBridgeChannels.openStandardUi, path === undefined ? {} : { path }),
  standardUiReason: async (target: DesktopHomeUiTarget) =>
    DesktopStandardUiReasonSchema.parse(
      await invoke(desktopBridgeChannels.standardUiReason, DesktopHomeUiTargetSchema.parse(target)),
    ),
  openHomeUi: async (input: DesktopHomeUiTarget) =>
    DesktopOpenHomeUiResultSchema.parse(
      await invoke(desktopBridgeChannels.openHomeUi, DesktopHomeUiTargetSchema.parse(input)),
    ),
  webLinkDelivery: async (input: import("@opensteer/protocol/desktop").DesktopWebLinkDelivery) => {
    const result = await invoke(
      desktopBridgeChannels.webLinkDelivery,
      DesktopWebLinkDeliverySchema.parse(input),
    );
    return result === null ? null : DesktopWebLinkSchema.parse(result);
  },
  dismissMcpAuthorization: async (requestId: string) => {
    await invoke<void>(
      desktopBridgeChannels.dismissMcpAuthorization,
      z
        .string()
        .regex(/^[A-Za-z0-9_-]{43}$/)
        .parse(requestId),
    );
    if (pendingMcpAuthorization?.requestId === requestId) pendingMcpAuthorization = null;
  },
  onMcpAuthorization: (listener: (target: AgentConnectionAuthorizationTarget) => void) => {
    mcpAuthorizationListeners.add(listener);
    if (pendingMcpAuthorization) listener(pendingMcpAuthorization);
    return () => {
      mcpAuthorizationListeners.delete(listener);
    };
  },
  onPersonalTabCommand: (listener: (command: DesktopPersonalTabCommand) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
      listener(DesktopPersonalTabCommandSchema.parse(value));
    ipcRenderer.on(desktopBridgeChannels.workspaceTabCommand, receive);
    return () => ipcRenderer.removeListener(desktopBridgeChannels.workspaceTabCommand, receive);
  },
  onPoint: (
    deploymentId: DesktopPointSubscription["deploymentId"],
    listener: (
      event: DesktopPointEvent,
      showWorkspace: () => void,
      fitPanel: (height: number) => void,
    ) => void,
  ) => {
    const generation = globalThis.crypto.randomUUID();
    const send = (action: DesktopPointSubscription["action"], height?: number) => {
      void invoke(desktopBridgeChannels.pointSubscription, {
        deploymentId,
        generation,
        action,
        ...(height === undefined ? {} : { height }),
      }).catch(() => {});
    };
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
      const point = DesktopPointEventSchema.parse(value);
      if (point.generation !== generation) return;
      listener(
        point,
        () => send("show"),
        (height) => {
          if (Number.isFinite(height)) send("fit", Math.max(96, Math.min(640, Math.round(height))));
        },
      );
    };
    ipcRenderer.on(desktopBridgeChannels.pointPicked, receive);
    send("listen");
    return () => {
      ipcRenderer.removeListener(desktopBridgeChannels.pointPicked, receive);
      send("release");
    };
  },
  onAppLink: (listener: (link: DesktopAppLink) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
      listener(DesktopAppLinkSchema.parse(value));
    ipcRenderer.on(desktopBridgeChannels.appLink, receive);
    return () => ipcRenderer.removeListener(desktopBridgeChannels.appLink, receive);
  },
  clipboard: Object.freeze({
    writeText: async (text: string) => {
      await invoke(desktopBridgeChannels.clipboardWriteText, z.string().parse(text));
    },
  }),
  passkeys: Object.freeze({
    available: async () => z.boolean().parse(await invoke(desktopBridgeChannels.passkeyAvailable)),
    present: async (input: { readonly requestId: string }) => {
      await invoke(
        desktopBridgeChannels.passkeyPresent,
        z.strictObject({ requestId: z.uuid() }).parse(input),
      );
    },
  }),
  browserPresentation,
  reportDisplayDiagnostic: async (record: z.input<typeof DisplayClientDiagnosticSchema>) => {
    await invoke(
      desktopBridgeChannels.reportDisplayDiagnostic,
      DisplayClientDiagnosticSchema.parse(record),
    );
  },
  reportRealtimeDiagnostic: async (record: z.input<typeof RealtimeFrameDiagnosticSchema>) => {
    await invoke(
      desktopBridgeChannels.reportRealtimeDiagnostic,
      RealtimeFrameDiagnosticSchema.parse(record),
    );
  },
  reportRendererFailure: async (record: z.input<typeof RendererFailureDiagnosticSchema>) => {
    await invoke(
      desktopBridgeChannels.reportRendererFailure,
      RendererFailureDiagnosticSchema.parse(record),
    );
  },
  getLocalVisibility: async () =>
    z.boolean().parse(await invoke<boolean>(desktopBridgeChannels.getLocalVisibility)),
  onLocalVisibilityChanged: (listener: (visible: boolean) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
      listener(z.boolean().parse(value));
    ipcRenderer.on(desktopBridgeChannels.localVisibilityChanged, receive);
    return () => {
      ipcRenderer.removeListener(desktopBridgeChannels.localVisibilityChanged, receive);
    };
  },
  isWindowFullScreen: async () =>
    z.boolean().parse(await invoke<boolean>(desktopBridgeChannels.getWindowFullScreen)),
  onWindowFullScreenChanged: (listener: (fullScreen: boolean) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
      listener(z.boolean().parse(value));
    ipcRenderer.on(desktopBridgeChannels.windowFullScreenChanged, receive);
    return () => {
      ipcRenderer.removeListener(desktopBridgeChannels.windowFullScreenChanged, receive);
    };
  },
  iphoneSetup: {
    wifiStatus: async (input) =>
      DesktopIphoneWifiStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneWifiStatus,
          DesktopIphoneWifiInputSchema.parse(input),
        ),
      ),
    configureWifi: async (input) =>
      DesktopIphoneWifiStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneConfigureWifi,
          DesktopIphoneConfigureWifiSchema.parse(input),
        ),
      ),
    wifi: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupWifi,
          DesktopIphoneSetupWifiSchema.parse(input),
        ),
      ),
    detach: async (input) =>
      DesktopIphoneDetachStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneDetach,
          DesktopIphoneDetachInputSchema.parse(input),
        ),
      ),
    completeDetach: async (input) => {
      await invoke(
        desktopBridgeChannels.iphoneDetachComplete,
        DesktopIphoneDetachCompleteSchema.parse(input),
      );
    },
    pendingDetaches: async (input) =>
      DesktopIphoneDetachStatusSchema.array()
        .max(64)
        .parse(
          await invoke(
            desktopBridgeChannels.iphonePendingDetaches,
            DesktopIphoneSetupBeginSchema.parse(input),
          ),
        ),
    begin: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupBegin,
          DesktopIphoneSetupBeginSchema.parse(input),
        ),
      ),
    choose: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupChoose,
          DesktopIphoneSetupChooseSchema.parse(input),
        ),
      ),
    add: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupAdd,
          DesktopIphoneSetupAddSchema.parse(input),
        ),
      ),
    help: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupHelp,
          DesktopIphoneSetupHelpSchema.parse(input),
        ),
      ),
    retry: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupRetry,
          DesktopIphoneSetupIdSchema.parse(input),
        ),
      ),
    complete: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupComplete,
          DesktopIphoneSetupCompleteSchema.parse(input),
        ),
      ),
    failed: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupFailed,
          DesktopIphoneSetupFailureSchema.parse(input),
        ),
      ),
    status: async (input) =>
      DesktopIphoneSetupStatusSchema.parse(
        await invoke(
          desktopBridgeChannels.iphoneSetupStatus,
          DesktopIphoneSetupIdSchema.parse(input),
        ),
      ),
    cancel: async (input) => {
      await invoke(
        desktopBridgeChannels.iphoneSetupCancel,
        DesktopIphoneSetupIdSchema.parse(input),
      );
    },
    subscribe: (input, listener) => {
      const target = DesktopIphoneSetupIdSchema.parse(input);
      const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
        const state = DesktopIphoneSetupStatusSchema.parse(value);
        if (state.setupId === target.setupId) listener(state);
      };
      ipcRenderer.on(desktopBridgeChannels.iphoneSetupChanged, receive);
      void invoke(desktopBridgeChannels.iphoneSetupSubscribe, target).catch(() => undefined);
      return () => {
        ipcRenderer.removeListener(desktopBridgeChannels.iphoneSetupChanged, receive);
        void invoke(desktopBridgeChannels.iphoneSetupUnsubscribe, target).catch(() => undefined);
      };
    },
  } satisfies DesktopIphoneSetupBridge,
  agentPhoneAdb: {
    open: async (input) =>
      DesktopAgentPhoneAdbOpenResultSchema.parse(
        await invoke(
          desktopBridgeChannels.agentPhoneAdbOpen,
          DesktopAgentPhoneAdbOpenSchema.parse(input),
        ),
      ),
    call: async (input) =>
      DesktopAgentPhoneAdbResultSchema.parse(
        await invoke(
          desktopBridgeChannels.agentPhoneAdbCall,
          DesktopAgentPhoneAdbCallSchema.parse(input),
        ),
      ),
    close: async (input) => {
      await invoke(
        desktopBridgeChannels.agentPhoneAdbClose,
        DesktopAgentPhoneAdbSessionSchema.parse(input),
      );
    },
    onAuthorize: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(DesktopAgentPhoneAdbSessionSchema.parse(value));
      ipcRenderer.on(desktopBridgeChannels.agentPhoneAdbAuthorize, receive);
      return () =>
        ipcRenderer.removeListener(desktopBridgeChannels.agentPhoneAdbAuthorize, receive);
    },
  } satisfies DesktopAgentPhoneAdbBridge,
  readAgentPhoneArtifact: async () =>
    DesktopReadAgentPhoneArtifactResultSchema.parse(
      await invoke<DesktopAgentPhoneArtifact | null>(desktopBridgeChannels.readAgentPhoneArtifact),
    ),
  onUsbDeviceChoice: (listener: (choice: DesktopUsbDeviceChoice) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
      listener(DesktopUsbDeviceChoiceSchema.parse(value));
    };
    ipcRenderer.on(desktopBridgeChannels.usbDeviceChoice, receive);
    return () => ipcRenderer.removeListener(desktopBridgeChannels.usbDeviceChoice, receive);
  },
  chooseUsbDevice: (input: DesktopChooseUsbDeviceInput) =>
    invoke<void>(
      desktopBridgeChannels.chooseUsbDevice,
      DesktopChooseUsbDeviceInputSchema.parse(input),
    ),
  updates: {
    setChannel: async (channel) =>
      DesktopUpdateStateSchema.parse(
        await invoke(
          desktopBridgeChannels.setUpdateChannel,
          DesktopUpdateChannelSchema.parse(channel),
        ),
      ),
    get: async () => DesktopUpdateStateSchema.parse(await invoke(desktopBridgeChannels.getUpdate)),
    onChanged: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(DesktopUpdateStateSchema.parse(value));
      ipcRenderer.on(desktopBridgeChannels.updateChanged, receive);
      return () => ipcRenderer.removeListener(desktopBridgeChannels.updateChanged, receive);
    },
    update: async (mode) =>
      DesktopUpdateStateSchema.parse(
        await invoke(desktopBridgeChannels.runUpdate, DesktopUpdateModeSchema.parse(mode)),
      ),
  } satisfies DesktopUpdatesBridge,
  point: Object.freeze({
    get: async () =>
      DesktopPointStateSchema.parse(await invoke(desktopBridgeChannels.getPointSettings)),
    setEnabled: async (enabled) =>
      DesktopPointStateSchema.parse(
        await invoke(desktopBridgeChannels.setPointEnabled, z.boolean().parse(enabled)),
      ),
    setShortcut: async (shortcut) =>
      DesktopPointStateSchema.parse(
        await invoke(
          desktopBridgeChannels.setPointShortcut,
          DesktopPointShortcutSchema.parse(shortcut),
        ),
      ),
    onChanged: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(DesktopPointStateSchema.parse(value));
      ipcRenderer.on(desktopBridgeChannels.pointSettingsChanged, receive);
      return () => ipcRenderer.removeListener(desktopBridgeChannels.pointSettingsChanged, receive);
    },
  } satisfies DesktopPointBridge),
  telemetry: {
    get: async () =>
      DesktopTelemetryStateSchema.parse(await invoke(desktopBridgeChannels.getTelemetry)),
    setEnabled: async (enabled) =>
      DesktopTelemetryStateSchema.parse(
        await invoke(desktopBridgeChannels.setTelemetryEnabled, z.boolean().parse(enabled)),
      ),
    acknowledgeNotice: async () =>
      DesktopTelemetryStateSchema.parse(
        await invoke(desktopBridgeChannels.acknowledgeTelemetryNotice),
      ),
    onChanged: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(DesktopTelemetryStateSchema.parse(value));
      ipcRenderer.on(desktopBridgeChannels.telemetryChanged, receive);
      return () => ipcRenderer.removeListener(desktopBridgeChannels.telemetryChanged, receive);
    },
    record: (payload) =>
      invoke<void>(
        desktopBridgeChannels.recordTelemetry,
        RendererTelemetryPayloadSchema.parse(payload),
      ),
  } satisfies DesktopTelemetryBridge,
  deploymentUpdates: {
    status: async (input) =>
      DesktopDeploymentUpdateStatusResultSchema.parse(
        await invoke(
          desktopBridgeChannels.deploymentUpdateStatus,
          DesktopDeploymentUpdateStatusInputSchema.parse(input),
        ),
      ),
    request: async (input) =>
      DesktopDeploymentUpdateRequestResultSchema.parse(
        await invoke(
          desktopBridgeChannels.deploymentUpdateRequest,
          DesktopDeploymentUpdateRequestInputSchema.parse(input),
        ),
      ),
    cancel: (waitId) => invoke<void>(desktopBridgeChannels.deploymentUpdateCancel, waitId),
  } satisfies DesktopDeploymentUpdatesBridge,
  downloads: {
    get: async () =>
      DesktopDownloadsSnapshotSchema.parse(await invoke(desktopBridgeChannels.getDownloads)),
    onChanged: (listener) => {
      const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
        listener(DesktopDownloadsSnapshotSchema.parse(value));
      ipcRenderer.on(desktopBridgeChannels.downloadsChanged, receive);
      return () => ipcRenderer.removeListener(desktopBridgeChannels.downloadsChanged, receive);
    },
    open: async (input) =>
      DesktopDownloadActionResultSchema.parse(
        await invoke(desktopBridgeChannels.openDownload, DesktopDownloadTargetSchema.parse(input)),
      ),
    show: async (input) =>
      DesktopDownloadActionResultSchema.parse(
        await invoke(desktopBridgeChannels.showDownload, DesktopDownloadTargetSchema.parse(input)),
      ),
    cancel: async (input) =>
      DesktopDownloadActionResultSchema.parse(
        await invoke(
          desktopBridgeChannels.cancelDownload,
          DesktopDownloadTargetSchema.parse(input),
        ),
      ),
  } satisfies DesktopDownloadsBridge,
  dictation: {
    availability: async () =>
      DictationAvailabilitySchema.parse(await invoke(desktopBridgeChannels.dictationAvailability)),
    start: async (session) => {
      await invoke(
        desktopBridgeChannels.dictationStart,
        DictationSessionInputSchema.parse({ session }),
      );
    },
    download: async (session) => {
      await invoke(
        desktopBridgeChannels.dictationDownload,
        DictationSessionInputSchema.parse({ session }),
      );
    },
    stop: async (session) => {
      await invoke(
        desktopBridgeChannels.dictationStop,
        DictationSessionInputSchema.parse({ session }),
      );
    },
    cancel: async (session) => {
      await invoke(
        desktopBridgeChannels.dictationCancel,
        DictationSessionInputSchema.parse({ session }),
      );
    },
    openMicrophoneSettings: async () => {
      await invoke(desktopBridgeChannels.dictationSettings);
    },
    subscribe: (listener) => {
      const receive = (_event: unknown, value: unknown) =>
        listener(DictationEventSchema.parse(value));
      ipcRenderer.on(desktopBridgeChannels.dictationEvent, receive);
      return () => ipcRenderer.removeListener(desktopBridgeChannels.dictationEvent, receive);
    },
  } satisfies DictationPort,
  passwordsStatus: async () =>
    DesktopPasswordsStatusSchema.parse(
      await invokePasswords<DesktopPasswordsStatus>(desktopBridgeChannels.getPasswordsStatus),
    ),
  onPasswordsStatusChanged: (listener: (status: DesktopPasswordsStatus) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
      listener(DesktopPasswordsStatusSchema.parse(value));
    };
    ipcRenderer.on(desktopBridgeChannels.passwordsStatusChanged, receive);
    return () => ipcRenderer.removeListener(desktopBridgeChannels.passwordsStatusChanged, receive);
  },
  passwordsOpen: () => invokePasswords<void>(desktopBridgeChannels.openPasswords),
  useComputerViewOnThisMac: async (input: unknown) =>
    DesktopUseComputerViewResultSchema.parse(
      await invoke(
        desktopBridgeChannels.useComputerViewOnThisMac,
        DesktopUseComputerViewInputSchema.parse(input),
      ),
    ),

  openComputerAppSetup: async (input: DesktopOpenComputerAppSetupInput) =>
    DesktopOpenComputerAppSetupResultSchema.parse(
      await invoke<DesktopOpenComputerAppSetupResult>(
        desktopBridgeChannels.openComputerAppSetup,
        DesktopOpenComputerAppSetupInputSchema.parse(input),
      ),
    ),
  computerAppSetupStatus: async () =>
    DesktopComputerAppSetupStatusSchema.parse(
      await invoke<DesktopComputerAppSetupStatus>(desktopBridgeChannels.computerAppSetupStatus),
    ),
  computerAppSetupBegin: (input: DesktopComputerAppSetupTarget) =>
    invoke<void>(
      desktopBridgeChannels.computerAppSetupBegin,
      DesktopComputerAppSetupTargetSchema.parse(input),
    ),
  computerAppSetupShowAgain: () => invoke<void>(desktopBridgeChannels.computerAppSetupShowAgain),
  computerAppSetupStartDrag: () => invoke<void>(desktopBridgeChannels.computerAppSetupStartDrag),
  closeComputerAppSetup: (input: DesktopComputerAppSetupTarget) =>
    invoke<void>(
      desktopBridgeChannels.closeComputerAppSetup,
      DesktopComputerAppSetupTargetSchema.parse(input),
    ),

  computerUseOpenSystemSettings: (input: DesktopOpenComputerUseSettingsInput) =>
    invoke<void>(
      desktopBridgeChannels.openComputerUseSystemSettings,
      DesktopOpenComputerUseSettingsInputSchema.parse(input),
    ),
  computerUseSetupApps: async (input: ComputerUseInstalledAppsParams) =>
    ComputerUseInstalledAppsResultSchema.parse(
      await invoke<unknown>(
        desktopBridgeChannels.listSetupApps,
        ComputerUseInstalledAppsParamsSchema.parse(input),
      ),
    ),
  computerUsePermissionsGet: async () =>
    DesktopComputerUsePermissionsResultSchema.parse(
      await invoke<DesktopComputerUsePermissionsResult>(
        desktopBridgeChannels.getComputerUsePermissions,
      ),
    ),
  computerUseLockedUseStatus: async () =>
    DesktopLockedUseStatusSchema.parse(
      await invoke<DesktopLockedUseStatus>(desktopBridgeChannels.getComputerUseLockedUse),
    ),
  computerUseLockedUseSet: async (input: DesktopSetLockedUseInput) =>
    DesktopLockedUseStatusSchema.parse(
      await invoke<DesktopLockedUseStatus>(
        desktopBridgeChannels.setComputerUseLockedUse,
        DesktopSetLockedUseInputSchema.parse(input),
      ),
    ),
  computerUsePermissionsRequest: async (input: DesktopOpenComputerUseSettingsInput) =>
    DesktopComputerUsePermissionsResultSchema.parse(
      await invoke<DesktopComputerUsePermissionsResult>(
        desktopBridgeChannels.requestComputerUsePermissions,
        DesktopOpenComputerUseSettingsInputSchema.parse(input),
      ),
    ),
  openComputerUsePermissionsPanel: async () =>
    DesktopOpenComputerUsePermissionsPanelResultSchema.parse(
      await invoke<DesktopOpenComputerUsePermissionsPanelResult>(
        desktopBridgeChannels.openComputerUsePermissionsPanel,
      ),
    ),
  closeComputerUsePermissionsPanel: () =>
    invoke<void>(desktopBridgeChannels.closeComputerUsePermissionsPanel),
  deviceAsksGet: async () =>
    DesktopDeviceAsksResultSchema.parse(
      await invoke<DesktopDeviceAsksResult>(desktopBridgeChannels.getDeviceAsks),
    ),
  onDeviceAsksChanged: (listener: (result: DesktopDeviceAsksResult) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
      listener(DesktopDeviceAsksResultSchema.parse(value));
    };
    ipcRenderer.on(desktopBridgeChannels.deviceAsksChanged, receive);
    return () => ipcRenderer.removeListener(desktopBridgeChannels.deviceAsksChanged, receive);
  },
  deviceAskOpenSettings: async (input: DesktopDeviceAskOpenSettingsInput) =>
    DesktopDeviceAskOpenSettingsResultSchema.parse(
      await invoke<DesktopDeviceAskOpenSettingsResult>(
        desktopBridgeChannels.openDeviceAskSettings,
        DesktopDeviceAskOpenSettingsInputSchema.parse(input),
      ),
    ),
  deviceAskDismiss: (input?: DesktopDeviceAskDismissInput) =>
    invoke<void>(
      desktopBridgeChannels.dismissDeviceAsk,
      input ? DesktopDeviceAskDismissInputSchema.parse(input) : undefined,
    ),
  relaunchApp: () => invoke<void>(desktopBridgeChannels.relaunchApp),
  addDirect: (input: DesktopAddDirectRouteInput) =>
    invokeAccess(desktopBridgeChannels.addDirect, DesktopAddDirectRouteInputSchema.parse(input)),
  cancel: () => invokeAccess(desktopBridgeChannels.cancel),
  checkFullDiskAccess: async () =>
    DesktopFullDiskAccessStatusSchema.parse(
      await invoke<DesktopFullDiskAccessStatus>(desktopBridgeChannels.checkFullDiskAccess),
    ),
  closeFullDiskAccessPanel: () => invoke<void>(desktopBridgeChannels.closeFullDiskAccessPanel),
  cancelHostRequest: (input: DesktopCancelHostRequestInput) =>
    invoke<void>(
      desktopBridgeChannels.cancelHostRequest,
      DesktopCancelHostRequestInputSchema.parse(input),
    ),
  closeHostWebSocket: (input: DesktopCloseHostWebSocketInput) =>
    invoke<void>(
      desktopBridgeChannels.closeHostWebSocket,
      DesktopCloseHostWebSocketInputSchema.parse(input),
    ),
  issuePersonalAccountLinkChallenge: async (
    input: import("@opensteer/control-plane-protocol").IssuePersonalHostAccountLinkChallengeRequest,
  ) =>
    IssuePersonalHostAccountLinkChallengeResponseSchema.parse(
      await invoke(
        desktopBridgeChannels.issuePersonalAccountLinkChallenge,
        IssuePersonalHostAccountLinkChallengeRequestSchema.parse(input),
      ),
    ),
  completePersonalAccountLink: async (
    input: import("@opensteer/control-plane-protocol").CompletePersonalHostAccountLinkRequest,
  ) =>
    CompletePersonalHostAccountLinkResponseSchema.parse(
      await invoke(
        desktopBridgeChannels.completePersonalAccountLink,
        CompletePersonalHostAccountLinkRequestSchema.parse(input),
      ),
    ),
  connectPrivate: (input: DesktopConnectPrivateDeploymentInput) =>
    invokeAccess(
      desktopBridgeChannels.connectPrivate,
      DesktopConnectPrivateDeploymentInputSchema.parse(input),
    ),
  createPersonalDeployment: (input?: DesktopCreatePersonalDeploymentInput) =>
    invokeAccess(desktopBridgeChannels.createPersonalDeployment, input ?? {}),
  reverifyHome: async (input: DesktopSelectDeploymentInput) =>
    DesktopHomeVerificationSchema.parse(
      await invoke<unknown>(
        desktopBridgeChannels.reverifyHome,
        DesktopSelectDeploymentInputSchema.parse(input),
      ),
    ),
  getDeploymentAccessSnapshot: async () =>
    DeploymentAccessSnapshotSchema.parse(
      await invoke<DeploymentAccessSnapshot>(desktopBridgeChannels.getDeploymentAccessSnapshot),
    ),
  getLocalExecutionStatus: (input: DesktopLocalExecutionInput) =>
    invoke<DesktopLocalExecutionStatus>(
      desktopBridgeChannels.getLocalExecutionStatus,
      DesktopLocalExecutionInputSchema.parse(input),
    ),
  onDeploymentAccessSnapshotChanged: (listener: (snapshot: DeploymentAccessSnapshot) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
      listener(DeploymentAccessSnapshotSchema.parse(value));
    };
    ipcRenderer.on(desktopBridgeChannels.deploymentAccessSnapshotChanged, receive);
    return () =>
      ipcRenderer.removeListener(desktopBridgeChannels.deploymentAccessSnapshotChanged, receive);
  },
  onHostWebSocketEvent: (listener: (event: DesktopHostWebSocketEvent) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
      listener(DesktopHostWebSocketEventSchema.parse(value));
    };
    ipcRenderer.on(desktopBridgeChannels.hostWebSocketEvent, receive);
    return () => ipcRenderer.removeListener(desktopBridgeChannels.hostWebSocketEvent, receive);
  },
  onLocalExecutionStatusChanged: (listener: (status: DesktopLocalExecutionStatus) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) => {
      listener(DesktopLocalExecutionStatusSchema.parse(value));
    };
    ipcRenderer.on(desktopBridgeChannels.localExecutionStatusChanged, receive);
    return () =>
      ipcRenderer.removeListener(desktopBridgeChannels.localExecutionStatusChanged, receive);
  },
  onNotificationActivated: (listener: (target: DesktopNotificationTarget) => void) => {
    notificationActivationListeners.add(listener);
    if (pendingNotificationActivation) {
      const pending = pendingNotificationActivation;
      pendingNotificationActivation = null;
      queueMicrotask(() => {
        if (notificationActivationListeners.has(listener)) listener(pending);
      });
    }
    return () => {
      notificationActivationListeners.delete(listener);
    };
  },
  getNotificationSupport: async () =>
    DesktopNotificationSupportSchema.parse(
      await invoke<DesktopNotificationSupport>(desktopBridgeChannels.getNotificationSupport),
    ),
  showNotification: async (input: DesktopNotificationTarget) =>
    DesktopNotificationResultSchema.parse(
      await invoke<DesktopNotificationResult>(
        desktopBridgeChannels.showNotification,
        DesktopNotificationTargetSchema.parse(input),
      ),
    ),
  testNotification: async () =>
    DesktopNotificationTestResultSchema.parse(
      await invoke<DesktopNotificationTestResult>(desktopBridgeChannels.testNotification),
    ),
  openNotificationSettings: () => invoke<void>(desktopBridgeChannels.openNotificationSettings),
  recheckLocalEngines: () => invoke<void>(desktopBridgeChannels.recheckLocalEngines),
  tailscaleStatus: async () =>
    DesktopTailscaleStatusSchema.parse(
      await invoke<DesktopTailscaleStatus>(desktopBridgeChannels.tailscaleStatus),
    ),
  tailscaleShare: async () =>
    DesktopTailscaleShareResultSchema.parse(
      await invoke<DesktopTailscaleShareResult>(desktopBridgeChannels.tailscaleShare),
    ),
  setBadgeCount: (input: DesktopBadgeCountInput) =>
    invoke<void>(desktopBridgeChannels.setBadgeCount, DesktopBadgeCountInputSchema.parse(input)),
  setNotificationPreference: (input: DesktopNotificationPreferenceInput) =>
    invoke<void>(
      desktopBridgeChannels.setNotificationPreference,
      DesktopNotificationPreferenceInputSchema.parse(input),
    ),
  openExternalUrl: async (input: DesktopOpenExternalUrlInput) =>
    DesktopOpenExternalUrlResultSchema.parse(
      await invoke<DesktopOpenExternalUrlResult>(
        desktopBridgeChannels.openExternalUrl,
        DesktopOpenExternalUrlInputSchema.parse(input),
      ),
    ),
  openAuthorizationUrl: async (input: DesktopOpenExternalUrlInput) =>
    DesktopOpenExternalUrlResultSchema.parse(
      await invoke<DesktopOpenExternalUrlResult>(
        desktopBridgeChannels.openAuthorizationUrl,
        DesktopOpenExternalUrlInputSchema.parse(input),
      ),
    ),
  receiveLoopbackAuthCallback: async (input: DesktopLoopbackAuthCallbackInput) =>
    DesktopLoopbackAuthCallbackResultSchema.parse(
      await invoke<DesktopLoopbackAuthCallbackResult>(
        desktopBridgeChannels.receiveLoopbackAuthCallback,
        DesktopLoopbackAuthCallbackInputSchema.parse(input),
      ),
    ),
  cancelLoopbackAuthCallback: async (input: DesktopLoopbackAuthCallbackInput) =>
    invoke<void>(
      desktopBridgeChannels.cancelLoopbackAuthCallback,
      DesktopLoopbackAuthCallbackInputSchema.parse(input),
    ),
  openInChrome: async (input: DesktopOpenExternalUrlInput) =>
    DesktopOpenInChromeResultSchema.parse(
      await invoke<DesktopOpenInChromeResult>(
        desktopBridgeChannels.openInChrome,
        DesktopOpenExternalUrlInputSchema.parse(input),
      ),
    ),
  listInstalledBrowsers: async () =>
    DesktopInstalledBrowsersResultSchema.parse(
      await invoke(desktopBridgeChannels.listInstalledBrowsers),
    ),
  openHostWebSocket: async (input: DesktopOpenHostWebSocketInput) =>
    DesktopOpenHostWebSocketResultSchema.parse(
      await invoke<DesktopOpenHostWebSocketResult>(
        desktopBridgeChannels.openHostWebSocket,
        DesktopOpenHostWebSocketInputSchema.parse(input),
      ),
    ),
  openHostMediaPort: async (
    input: {
      readonly requestId?: string;
      readonly expectedDeploymentId?: string;
    } = {},
  ): Promise<{ readonly requestId: string }> => {
    const requestId = input.requestId ?? crypto.randomUUID();
    const listener = (event: Electron.IpcRendererEvent, payload: unknown) => {
      if (
        payload &&
        typeof payload === "object" &&
        (payload as { requestId?: unknown }).requestId === requestId
      ) {
        ipcRenderer.removeListener(desktopBridgeChannels.hostMediaPort, listener);
        const port = event.ports[0];
        if (port) {
          // Under contextIsolation, window.postMessage is Electron's canonical
          // zero-copy channel to transfer a MessagePort into the renderer world.
          window.postMessage(
            { type: desktopBridgeChannels.hostMediaPort, requestId },
            window.location.origin,
            [port],
          );
        }
      }
    };
    ipcRenderer.on(desktopBridgeChannels.hostMediaPort, listener);
    try {
      await invoke(desktopBridgeChannels.openHostMediaPort, {
        requestId,
        ...(input.expectedDeploymentId !== undefined
          ? { expectedDeploymentId: input.expectedDeploymentId }
          : {}),
      });
      return { requestId };
    } catch (error) {
      ipcRenderer.removeListener(desktopBridgeChannels.hostMediaPort, listener);
      throw error;
    }
  },
  prepareIntegrationAuthorizationReturn: async (
    input: DesktopPrepareIntegrationAuthorizationReturnInput,
  ) =>
    DesktopPrepareIntegrationAuthorizationReturnResultSchema.parse(
      await invoke<DesktopPrepareIntegrationAuthorizationReturnResult>(
        desktopBridgeChannels.prepareIntegrationAuthorizationReturn,
        DesktopPrepareIntegrationAuthorizationReturnInputSchema.parse(input),
      ),
    ),
  openIntegrationAuthorization: async (input: DesktopOpenIntegrationAuthorizationInput) =>
    DesktopOpenIntegrationAuthorizationResultSchema.parse(
      await invoke<DesktopOpenIntegrationAuthorizationResult>(
        desktopBridgeChannels.openIntegrationAuthorization,
        DesktopOpenIntegrationAuthorizationInputSchema.parse(input),
      ),
    ),
  onIntegrationAuthorizationReturn: (
    identity: { readonly deploymentId: string; readonly userId: string },
    listener: (callback: DesktopIntegrationAuthorizationReturn) => void,
  ) => {
    const input = DesktopIntegrationAuthorizationSubscriptionSchema.parse({
      ...identity,
      generation: crypto.randomUUID(),
      ready: true,
    });
    const receive = (_event: Electron.IpcRendererEvent, value: unknown) =>
      listener(DesktopIntegrationAuthorizationReturnSchema.parse(value));
    ipcRenderer.on(desktopBridgeChannels.integrationAuthorizationReturn, receive);
    void invoke(desktopBridgeChannels.integrationAuthorizationSubscription, input).catch(
      () => undefined,
    );
    return () => {
      ipcRenderer.removeListener(desktopBridgeChannels.integrationAuthorizationReturn, receive);
      void invoke(desktopBridgeChannels.integrationAuthorizationSubscription, {
        ...input,
        ready: false,
      }).catch(() => undefined);
    };
  },
  finishIntegrationAuthorization: (input: DesktopFinishIntegrationAuthorizationInput) =>
    invoke<void>(
      desktopBridgeChannels.finishIntegrationAuthorization,
      DesktopFinishIntegrationAuthorizationInputSchema.parse(input),
    ),
  pickFolder: async () =>
    DesktopPickFolderResultSchema.parse(
      await invoke<DesktopPickFolderResult>(desktopBridgeChannels.pickFolder),
    ),
  reauthorize: () => invokeAccess(desktopBridgeChannels.reauthorize),
  checkDeployments: () => invokeAccess(desktopBridgeChannels.checkDeployments),
  refreshDirectory: () => invokeAccess(desktopBridgeChannels.refreshDirectory),
  linkPersonal: () => invokeAccess(desktopBridgeChannels.linkPersonal),
  retry: () => invokeAccess(desktopBridgeChannels.retry),
  requestFullDiskAccess: async () =>
    DesktopRequestFullDiskAccessResultSchema.parse(
      await invoke<DesktopRequestFullDiskAccessResult>(desktopBridgeChannels.requestFullDiskAccess),
    ),
  select: (input: DesktopSelectDeploymentInput) =>
    invokeAccess(desktopBridgeChannels.select, DesktopSelectDeploymentInputSchema.parse(input)),
  sendHostWebSocket: (input: DesktopHostWebSocketCommand) =>
    invoke<void>(
      desktopBridgeChannels.sendHostWebSocket,
      DesktopHostWebSocketCommandSchema.parse(input),
    ),
  signIn: (input?: DesktopSignInInput) =>
    invokeAccess(desktopBridgeChannels.signIn, DesktopSignInInputSchema.parse(input ?? {})),
  reopenSignIn: () => invokeAccess(desktopBridgeChannels.reopenSignIn),
  signInLink: async () =>
    DesktopSignInLinkSchema.parse(
      await invoke<DesktopSignInLink>(desktopBridgeChannels.signInLink),
    ),
  signOut: () => invokeAccess(desktopBridgeChannels.signOut),
  // Compatibility shim for Home UI builds published before desktop main owned
  // device session binding: main binds automatically on HostSession establishment,
  // so this makes no IPC call and keeps already-published Home UI builds silent.
  bindDeviceSession: () => Promise.resolve("already-bound" as const),
  provePresence: (input: DesktopPresenceProveInput) =>
    invoke<DesktopPresenceProveResult>(desktopBridgeChannels.provePresence, input),
  retryDeviceConnection: (input: DesktopLocalExecutionInput) =>
    invoke<void>(desktopBridgeChannels.retryDeviceConnection, input),
  leaveDeployment: (input: DesktopLocalExecutionInput) =>
    invoke<void>(desktopBridgeChannels.leaveDeployment, input),
  prepareDeviceSetup: (input: DesktopStartLocalRunnerInput) =>
    invoke<import("@opensteer/protocol").DevicePreparedIdentity>(
      desktopBridgeChannels.prepareDeviceSetup,
      DesktopStartLocalRunnerInputSchema.parse(input),
    ),
  accountSignOutPreview: () =>
    invoke<readonly { deploymentId: string; name: string }[]>(
      desktopBridgeChannels.accountSignOutPreview,
    ),
  setUpDevice: (input: DesktopStartLocalRunnerInput) =>
    invoke<DesktopLocalExecutionStatus>(desktopBridgeChannels.setUpDevice, input),
  unlinkPersonal: () => invokeAccess(desktopBridgeChannels.unlinkPersonal),
});

contextBridge.exposeInMainWorld("opensteerDesktop", bridge);
