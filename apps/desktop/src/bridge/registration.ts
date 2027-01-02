import { handleProvePresence } from "./methods/presence.js";
import {
  handleCancelMoveHere,
  handleRetryMoveHere,
  handleDismissMainComputerNotice,
  handleStartNewHere,
} from "./methods/main-computer-move.js";
import { iphoneHandlers } from "./methods/iphone.js";
import {
  handleOldPersonalData,
  handleCancelErase,
  handlePrepareErase,
  handleStartFresh,
} from "./methods/personal-data-reset.js";
import {
  DesktopIntegrationAuthorizationSubscriptionSchema,
  DesktopPointStateSchema,
  DesktopPointSubscriptionSchema,
  DesktopFinishIntegrationAuthorizationInputSchema,
} from "@opensteer/protocol/desktop";
import {
  handleIssuePersonalAccountLinkChallenge,
  handleCompletePersonalAccountLink,
} from "./methods/account-link-courier.js";
import { personalWebLinksAvailable, WebLinkDeliveryOwner } from "./methods/web-links.js";
import { DesktopWebLinkDeliverySchema } from "@opensteer/protocol/desktop";
import { dictationHandlers } from "./methods/dictation.js";
import { passkeyHandlers } from "./methods/passkeys.js";
import { viewerClipboardHandlers } from "./methods/viewer-clipboard.js";
import { downloadsHandlers } from "./methods/downloads.js";
import { deploymentUpdatesHandlers } from "./methods/deployment-updates.js";
import { pointSettingsHandlers } from "./methods/point-settings.js";
import { telemetryHandlers } from "./methods/telemetry.js";
import { updatesHandlers } from "./methods/updates.js";
import { browserPresentationHandlers } from "./methods/browser-presentation.js";
import { z } from "zod";
import type { DeploymentId } from "@opensteer/core";
import { isRealtimeFrameMetadata } from "@opensteer/protocol";
import { admittedDesktopUi } from "../app/app-protocol.js";
import {
  assertAuthorizedRenderer,
  bindHomeDeployment,
  bindToDocument,
  trackRenderer,
} from "./context.js";
import { clipboard, type IpcMainInvokeEvent, type WebContents } from "electron";
import {
  DesktopDevicePermissionsSchema,
  DesktopPermissionGuideSchema,
  DesktopDownloadsSnapshotSchema,
  DesktopHomeUiTargetSchema,
  DesktopOpenStandardUiInputSchema,
  DesktopTelemetryStateSchema,
  DesktopUpdateStateSchema,
  DisplayClientDiagnosticSchema,
  RealtimeFrameDiagnosticSchema,
  RendererFailureDiagnosticSchema,
  DeploymentAccessSnapshotSchema,
  DesktopSelectDeploymentInputSchema,
  DesktopLocalExecutionStatusSchema,
  DesktopPasswordsStatusSchema,
} from "@opensteer/protocol/desktop";
import { desktopBridgeChannels } from "./desktop-bridge-channels.js";
import type { BridgeEnvelope, DesktopBridgeContext, DesktopBridgeOptions } from "./context.js";
import {
  handleAgentPhoneAdbOpen,
  handleAgentPhoneAdbCall,
  handleAgentPhoneAdbClose,
  handleChooseUsbDevice,
  handleReadAgentPhoneArtifact,
} from "./methods/agent-phone.js";
import {
  handleUseComputerViewOnThisMac,
  handleListSetupApps,
  handleGetComputerUseLockedUse,
  handleSetComputerUseLockedUse,
} from "./methods/computer-use.js";
import {
  handleAddDirect,
  handleCancel,
  handleConnectPrivate,
  handleCreatePersonalDeployment,
  handleGetDeploymentAccessSnapshot,
  handleLinkPersonal,
  handleReauthorize,
  handleCheckDeployments,
  handleRefreshDirectory,
  handleRetry,
  handleSelect,
  handleSignIn,
  handleReopenSignIn,
  handleSignInLink,
  handleSignOut,
  handleAddThisMac,
  handleUnlinkPersonal,
} from "./methods/connections.js";
import {
  handleCancelHostRequest,
  handleCloseHostWebSocket,
  handleOpenHostMediaPort,
  handleOpenHostWebSocket,
  handleSendHostWebSocket,
} from "./methods/host.js";
import {
  handleOpenIntegrationAuthorization,
  handlePrepareIntegrationAuthorizationReturn,
} from "./methods/integrations.js";
import {
  handleGetNotificationSupport,
  handleOpenNotificationSettings,
  handleSetBadgeCount,
  handleSetNotificationPreference,
  handleShowNotification,
  handleTestNotification,
} from "./methods/notifications.js";
import { handleTailscaleShare, handleTailscaleStatus } from "./methods/tailscale.js";
import {
  handleWakeHome,
  handleHomeSleep,
  handleCloudComputerAct,
  handleCloudComputerRead,
} from "./methods/cloud-computers.js";
import {
  handleDevicePermissions,
  handlePermissionGuide,
  handlePermissionGuideClose,
  handlePermissionGuideFit,
  handlePermissionGuideStartDrag,
  handleTurnOnPermissions,
} from "./methods/permissions.js";
import {
  handleGetLocalExecutionStatus,
  handleRecheckLocalEngines,
  handleSetUpDevice,
  handleRetryDeviceConnection,
  handlePrepareDeviceSetup,
  handleAccountSignOutPreview,
  handleLeaveDeployment,
} from "./methods/local-execution.js";
import { handleGetPasswordsStatus, handleOpenPasswords } from "./methods/passwords.js";
import {
  handleCancelLoopbackAuthCallback,
  handleReceiveLoopbackAuthCallback,
} from "./methods/loopback-auth.js";
import {
  handleGetWindowFullScreen,
  handleListInstalledBrowsers,
  handleOpenExternalUrl,
  handleOpenAuthorizationUrl,
  handleOpenInChrome,
  handlePickFolder,
} from "./methods/window.js";

/** Admits 120 records per ten seconds, answering how many it held back since the last. */
function diagnosticBudget(): () => number | null {
  let windowAt = 0;
  let admitted = 0;
  let suppressed = 0;
  return () => {
    const now = Date.now();
    if (now - windowAt >= 10_000) {
      windowAt = now;
      admitted = 0;
    }
    if (admitted++ >= 120) {
      suppressed++;
      return null;
    }
    const heldBack = suppressed;
    suppressed = 0;
    return heldBack;
  };
}

export function registerDesktopBridge(options: DesktopBridgeOptions): () => void {
  const context: DesktopBridgeContext = {
    downloadsSenders: new Set(),
    updatesSenders: new Set(),
    pointSettingsSenders: new Set(),
    telemetrySenders: new Set(),
    linkedAndroidDevices: new Set(),
    accessSenders: new Set(),
    localExecutionSenders: new Map(),
    options,
    passwordsSenders: new Set(),
    permissionSenders: new Set(),
    watchPermissionSender: (sender) => {
      if (context.permissionSenders.has(sender)) return;
      context.permissionSenders.add(sender);
      unsubscribePermissions ??= options.permissions.subscribe((state) => {
        const parsed = DesktopDevicePermissionsSchema.parse(state);
        for (const target of context.permissionSenders) {
          if (senderAuthority(target) !== null)
            target.send(desktopBridgeChannels.devicePermissionsChanged, parsed);
        }
      });
      bindToDocument(sender, () => unwatchPermissionSender(sender));
    },
    unwatchPermissionSender: (sender) => unwatchPermissionSender(sender),
    permissionGuideSenders: new Set(),
    trackedHostSenders: new Set(),
  };
  const senderAuthority = (sender: WebContents, forHome?: DeploymentId) =>
    sender.isDestroyed()
      ? null
      : admittedDesktopUi(sender.mainFrame.url, options.homeUi?.admits, forHome);
  const unsubscribeDownloads = options.downloads.subscribe((snapshot) => {
    const parsed = DesktopDownloadsSnapshotSchema.parse(snapshot);
    for (const sender of context.downloadsSenders) {
      const caller = senderAuthority(sender);
      if (!caller) continue;
      sender.send(
        desktopBridgeChannels.downloadsChanged,
        caller.kind === "home"
          ? DesktopDownloadsSnapshotSchema.parse(options.downloads.snapshot(caller.deploymentId))
          : parsed,
      );
    }
  });
  const unsubscribeUpdates = options.updates?.subscribe((state) => {
    const parsed = DesktopUpdateStateSchema.parse(state);
    for (const sender of context.updatesSenders) {
      if (senderAuthority(sender) !== null) {
        sender.send(desktopBridgeChannels.updateChanged, parsed);
      }
    }
  });
  const unsubscribePointSettings = options.pointSettings?.subscribe((state) => {
    const parsed = DesktopPointStateSchema.parse(state);
    for (const sender of context.pointSettingsSenders) {
      if (senderAuthority(sender) !== null) {
        sender.send(desktopBridgeChannels.pointSettingsChanged, parsed);
      }
    }
  });
  const unsubscribeTelemetry = options.telemetry?.subscribe((state) => {
    const parsed = DesktopTelemetryStateSchema.parse(state);
    for (const sender of context.telemetrySenders) {
      if (senderAuthority(sender) !== null) {
        sender.send(desktopBridgeChannels.telemetryChanged, parsed);
      }
    }
  });
  const localExecutionPushGeneration = new WeakMap<WebContents, number>();
  const unsubscribeLocalExecution = options.runner.subscribe(() => {
    for (const [sender, deploymentId] of context.localExecutionSenders) {
      if (senderAuthority(sender, deploymentId) === null) continue;
      const generation = (localExecutionPushGeneration.get(sender) ?? 0) + 1;
      localExecutionPushGeneration.set(sender, generation);
      void options.runner.status(deploymentId).then(
        (status) => {
          if (
            senderAuthority(sender, deploymentId) === null ||
            context.localExecutionSenders.get(sender) !== deploymentId ||
            localExecutionPushGeneration.get(sender) !== generation
          ) {
            return;
          }
          sender.send(
            desktopBridgeChannels.localExecutionStatusChanged,
            DesktopLocalExecutionStatusSchema.parse(status),
          );
        },
        () => undefined,
      );
    }
  });
  const unsubscribeSleep = options.homeSleep?.onHomeSleep((ids) => {
    for (const sender of context.accessSenders)
      if (senderAuthority(sender) !== null && options.isWorkspaceContents?.(sender))
        sender.send(desktopBridgeChannels.homeSleep, ids);
  });
  const unsubscribeAccess = options.access.subscribe((snapshot) => {
    const parsed = DeploymentAccessSnapshotSchema.parse(snapshot);
    for (const sender of context.accessSenders) {
      if (senderAuthority(sender) !== null)
        sender.send(desktopBridgeChannels.deploymentAccessSnapshotChanged, parsed);
    }
  });
  const unsubscribePasswords = options.passwords.subscribe((status) => {
    const parsed = DesktopPasswordsStatusSchema.parse(status);
    for (const sender of context.passwordsSenders) {
      if (senderAuthority(sender) !== null) {
        sender.send(desktopBridgeChannels.passwordsStatusChanged, parsed);
      }
    }
  });
  const visibilitySenders = new Set<WebContents>();
  const unsubscribeVisibility = options.localVisibility.subscribe((visible) => {
    for (const sender of visibilitySenders) {
      if (senderAuthority(sender) !== null)
        sender.send(desktopBridgeChannels.localVisibilityChanged, visible);
    }
  });
  const unwatchPermissionSender = (sender: WebContents) => {
    context.permissionSenders.delete(sender);
    if (context.permissionSenders.size === 0) {
      unsubscribePermissions?.();
      unsubscribePermissions = null;
    }
  };
  let unsubscribePermissions: (() => void) | null = null;
  const unsubscribePermissionGuide = options.permissions.guide.subscribe((guide) => {
    const parsed = DesktopPermissionGuideSchema.nullable().parse(guide);
    for (const sender of context.permissionGuideSenders) {
      if (senderAuthority(sender) !== null)
        sender.send(desktopBridgeChannels.permissionGuideChanged, parsed);
    }
  });
  // One bridge for whichever UI the window shows: `assertAuthorizedRenderer` admits Opensteer's
  // own UI and the attached Home's own UI alike, and neither is refused a method the other may
  // call. A Home's own UI still speaks only to its own Home, and joins or removes this computer
  // only there (`bindHomeDeployment`); this app's places, account and updates are the same to both.
  const register = (channel: string, handler: Parameters<typeof options.ipcMain.handle>[1]) =>
    options.ipcMain.handle(channel, handler);
  // The way back a published build can offer, and the one builds made before the whole bridge
  // was theirs still ask for.
  register(desktopBridgeChannels.openStandardUi, async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const input = DesktopOpenStandardUiInputSchema.parse(envelope.input ?? {});
    await options.openStandardUi?.(input.path);
  });
  const workspaceTarget = (event: IpcMainInvokeEvent, envelope: BridgeEnvelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    if (!options.isWorkspaceContents?.(event.sender))
      throw new Error("Only the workspace can access its interface.");
    const input = DesktopHomeUiTargetSchema.parse(envelope.input);
    bindHomeDeployment(caller, input.deploymentId);
    return input;
  };
  register(desktopBridgeChannels.interfaceMounted, (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    // The release launch check waits for this: a window can be up with nothing in it.
    options.log?.("desktop.interface.mounted", { ui: caller.kind });
    if (
      caller.kind === "home" &&
      typeof envelope.documentToken === "string" &&
      envelope.documentToken
    )
      options.homeUi?.booted(caller.origin, envelope.documentToken);
  });
  register(desktopBridgeChannels.standardUiReason, (event, envelope) => {
    const target = workspaceTarget(event, envelope);
    return options.interfaceWindow?.standardUiReason(target) ?? null;
  });
  register(desktopBridgeChannels.openHomeUi, async (event, envelope) => {
    const target = workspaceTarget(event, envelope);
    return options.interfaceWindow?.openHomeUi(target) ?? "unavailable";
  });
  register(desktopBridgeChannels.pointSubscription, (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    if (!options.isWorkspaceContents?.(event.sender))
      throw new Error("Only the workspace may receive a selection.");
    const input = DesktopPointSubscriptionSchema.parse(envelope.input);
    bindHomeDeployment(caller, input.deploymentId);
    options.pointSubscription?.(event.sender, input);
  });
  register(desktopBridgeChannels.dismissMcpAuthorization, (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    if (!options.isWorkspaceContents?.(event.sender))
      throw new Error("Only the workspace may dismiss agent consent.");
    const closed = z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .parse(envelope.input);
    options.mcpAuthorizationLinks?.clear(({ requestId }) => requestId === closed);
  });
  const admitDisplayDiagnostic = diagnosticBudget();
  register(desktopBridgeChannels.reportDisplayDiagnostic, (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const record = DisplayClientDiagnosticSchema.parse(envelope.input);
    const suppressed = admitDisplayDiagnostic();
    if (suppressed === null) return;
    try {
      const fields: Record<string, string | number | boolean> = {};
      for (const [key, value] of Object.entries(record)) {
        if (value !== undefined) fields[key] = value;
      }
      fields.suppressed = (record.suppressed ?? 0) + suppressed;
      options.log?.("computer.display.client", fields);
    } catch {
      /* Diagnostics must not affect viewing. */
    }
  });
  const admitRealtimeDiagnostic = diagnosticBudget();
  register(desktopBridgeChannels.reportRealtimeDiagnostic, (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const record = RealtimeFrameDiagnosticSchema.parse(envelope.input);
    if (!isRealtimeFrameMetadata(record))
      throw new Error("A realtime diagnostic may only name what the wire schemas declare.");
    const { errorFrames, errorName, event: name, issuePaths, ...read } = record;
    const suppressed = admitRealtimeDiagnostic();
    if (suppressed === null) return;
    try {
      const fields: Record<string, string | number | boolean> = {
        ...read,
        issuePaths: issuePaths.join(";"),
        suppressed,
      };
      if (errorFrames !== undefined) fields.errorFrames = errorFrames.join(";");
      if (errorName !== undefined) fields.errorName = errorName;
      options.log?.(name, fields);
    } catch {
      /* Diagnostics must not affect the channel they describe. */
    }
  });
  const admitRendererFailure = diagnosticBudget();
  register(desktopBridgeChannels.reportRendererFailure, (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const { componentFrames, errorFrames, errorName } = RendererFailureDiagnosticSchema.parse(
      envelope.input,
    );
    const suppressed = admitRendererFailure();
    if (suppressed === null) return;
    try {
      options.log?.("desktop.renderer.failed", {
        componentFrames: componentFrames.join(";"),
        errorFrames: errorFrames.join(";"),
        errorName,
        suppressed,
      });
      options.telemetry?.record({
        name: "runtime_error",
        properties: { component: "renderer", code: "error_boundary" },
      });
    } catch {
      /* Diagnostics must not affect the page's recovery. */
    }
  });
  register(desktopBridgeChannels.getLocalVisibility, (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    trackRenderer(visibilitySenders, event.sender);
    return z.boolean().parse(options.localVisibility.getSnapshot());
  });

  for (const [channel, handler] of passkeyHandlers(context)) register(channel, handler);
  for (const [channel, handler] of dictationHandlers(context)) register(channel, handler);
  register(desktopBridgeChannels.clipboardWriteText, async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    const text = z.string().parse(envelope.input);
    await clipboard.writeText(text);
  });
  for (const [channel, handler] of viewerClipboardHandlers(context)) register(channel, handler);
  const iphone = iphoneHandlers(context);
  for (const [channel, handler] of iphone.handlers) register(channel, handler);
  for (const [channel, handler] of downloadsHandlers(context)) register(channel, handler);
  for (const [channel, handler] of updatesHandlers(context)) register(channel, handler);
  for (const [channel, handler] of pointSettingsHandlers(context)) register(channel, handler);
  for (const [channel, handler] of telemetryHandlers(context)) register(channel, handler);
  for (const [channel, handler] of deploymentUpdatesHandlers(context)) register(channel, handler);
  for (const [channel, handler] of browserPresentationHandlers(context)) register(channel, handler);

  register(desktopBridgeChannels.useComputerViewOnThisMac, handleUseComputerViewOnThisMac(context));
  register(desktopBridgeChannels.devicePermissions, handleDevicePermissions(context));
  register(desktopBridgeChannels.devicePermissionsUnsubscribe, (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    context.unwatchPermissionSender?.(event.sender);
  });
  register(desktopBridgeChannels.turnOnPermissions, handleTurnOnPermissions(context));
  register(desktopBridgeChannels.permissionGuide, handlePermissionGuide(context));
  register(desktopBridgeChannels.permissionGuideStartDrag, handlePermissionGuideStartDrag(context));
  register(desktopBridgeChannels.permissionGuideClose, handlePermissionGuideClose(context));
  register(desktopBridgeChannels.permissionGuideFit, handlePermissionGuideFit(context));
  register(desktopBridgeChannels.listSetupApps, handleListSetupApps(context));
  register(desktopBridgeChannels.getComputerUseLockedUse, handleGetComputerUseLockedUse(context));
  register(desktopBridgeChannels.setComputerUseLockedUse, handleSetComputerUseLockedUse(context));
  register(desktopBridgeChannels.getPasswordsStatus, handleGetPasswordsStatus(context));
  register(desktopBridgeChannels.openPasswords, handleOpenPasswords(context));
  register(desktopBridgeChannels.addDirect, handleAddDirect(context));
  register(desktopBridgeChannels.cancel, handleCancel(context));
  register(desktopBridgeChannels.agentPhoneAdbOpen, handleAgentPhoneAdbOpen(context));
  register(desktopBridgeChannels.agentPhoneAdbCall, handleAgentPhoneAdbCall(context));
  register(desktopBridgeChannels.agentPhoneAdbClose, handleAgentPhoneAdbClose(context));
  register(desktopBridgeChannels.chooseUsbDevice, handleChooseUsbDevice(context));
  register(desktopBridgeChannels.cancelHostRequest, handleCancelHostRequest(context));
  register(desktopBridgeChannels.closeHostWebSocket, handleCloseHostWebSocket(context));
  register(desktopBridgeChannels.connectPrivate, handleConnectPrivate(context));
  register(desktopBridgeChannels.createPersonalDeployment, handleCreatePersonalDeployment(context));
  register(desktopBridgeChannels.reverifyHome, (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    const { deploymentId } = DesktopSelectDeploymentInputSchema.parse(envelope.input);
    bindHomeDeployment(caller, deploymentId);
    if (options.access.snapshot().selectedDeploymentId !== deploymentId) return "unreachable";
    return options.reverifyHome?.(deploymentId) ?? "unreachable";
  });
  register(
    desktopBridgeChannels.getDeploymentAccessSnapshot,
    handleGetDeploymentAccessSnapshot(context),
  );
  register(desktopBridgeChannels.getLocalExecutionStatus, handleGetLocalExecutionStatus(context));
  register(
    desktopBridgeChannels.issuePersonalAccountLinkChallenge,
    handleIssuePersonalAccountLinkChallenge(context),
  );
  register(
    desktopBridgeChannels.completePersonalAccountLink,
    handleCompletePersonalAccountLink(context),
  );
  register(desktopBridgeChannels.linkPersonal, handleLinkPersonal(context));
  const webLinkOwner = options.webLinks
    ? new WebLinkDeliveryOwner(
        options.webLinks,
        (sender) => options.isWorkspaceContents?.(sender) === true,
        (deploymentId) => personalWebLinksAvailable(options.access.snapshot(), deploymentId),
      )
    : null;
  register(desktopBridgeChannels.personalOldData, handleOldPersonalData(context));
  register(desktopBridgeChannels.personalStartFresh, handleStartFresh(context));
  register(desktopBridgeChannels.personalPrepareErase, handlePrepareErase(context));
  register(desktopBridgeChannels.personalCancelErase, handleCancelErase(context));
  register(desktopBridgeChannels.cloudComputerRead, handleCloudComputerRead(context));
  register(desktopBridgeChannels.homeSleep, handleHomeSleep(context));
  register(desktopBridgeChannels.wakeHome, handleWakeHome(context));
  register(desktopBridgeChannels.cloudComputerAct, handleCloudComputerAct(context));
  register(desktopBridgeChannels.webLinkDelivery, (event, envelope) => {
    const caller = assertAuthorizedRenderer(context, event, envelope);
    const parsed = DesktopWebLinkDeliverySchema.parse(envelope.input);
    const deploymentId = bindHomeDeployment(caller, parsed.deploymentId);
    return webLinkOwner?.handle(event.sender, { ...parsed, deploymentId }) ?? null;
  });
  register(desktopBridgeChannels.openExternalUrl, handleOpenExternalUrl(context));
  register(desktopBridgeChannels.openAuthorizationUrl, handleOpenAuthorizationUrl(context));
  register(
    desktopBridgeChannels.receiveLoopbackAuthCallback,
    handleReceiveLoopbackAuthCallback(context),
  );
  register(
    desktopBridgeChannels.cancelLoopbackAuthCallback,
    handleCancelLoopbackAuthCallback(context),
  );
  register(desktopBridgeChannels.openInChrome, handleOpenInChrome(context));
  register(desktopBridgeChannels.listInstalledBrowsers, handleListInstalledBrowsers(context));
  register(desktopBridgeChannels.getNotificationSupport, handleGetNotificationSupport(context));
  register(desktopBridgeChannels.showNotification, handleShowNotification(context));
  register(desktopBridgeChannels.testNotification, handleTestNotification(context));
  register(desktopBridgeChannels.openNotificationSettings, handleOpenNotificationSettings(context));
  register(
    desktopBridgeChannels.setNotificationPreference,
    handleSetNotificationPreference(context),
  );
  register(desktopBridgeChannels.setBadgeCount, handleSetBadgeCount(context));
  register(desktopBridgeChannels.recheckLocalEngines, handleRecheckLocalEngines(context));
  register(desktopBridgeChannels.tailscaleStatus, handleTailscaleStatus(context));
  register(desktopBridgeChannels.tailscaleShare, handleTailscaleShare(context));
  register(desktopBridgeChannels.openHostWebSocket, handleOpenHostWebSocket(context));
  register(desktopBridgeChannels.openHostMediaPort, handleOpenHostMediaPort(context));
  register(
    desktopBridgeChannels.prepareIntegrationAuthorizationReturn,
    handlePrepareIntegrationAuthorizationReturn(context),
  );
  register(
    desktopBridgeChannels.openIntegrationAuthorization,
    handleOpenIntegrationAuthorization(context),
  );
  let integrationSubscription: {
    sender: Electron.WebContents;
    generation: string;
    detach: () => void;
  } | null = null;
  const detachIntegrationSubscription = () => {
    integrationSubscription?.detach();
    integrationSubscription = null;
  };
  register(desktopBridgeChannels.integrationAuthorizationSubscription, (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    if (options.isWorkspaceContents?.(event.sender) !== true)
      throw new Error("Only the workspace window may receive integration returns.");
    const input = DesktopIntegrationAuthorizationSubscriptionSchema.parse(envelope.input);
    if (!input.ready) {
      if (
        integrationSubscription?.sender === event.sender &&
        integrationSubscription.generation === input.generation
      )
        iphone.dispose();
      detachIntegrationSubscription();
      return;
    }
    detachIntegrationSubscription();
    const detach =
      options.integrationAuthorizations?.attach(input, (callback) => {
        if (!event.sender.isDestroyed())
          event.sender.send(desktopBridgeChannels.integrationAuthorizationReturn, callback);
      }) ?? (() => {});
    const cleanup = () => {
      if (integrationSubscription?.generation === input.generation) detachIntegrationSubscription();
    };
    event.sender.once("destroyed", cleanup);
    // Not did-start-loading: Electron fires that for every route change and iframe.
    event.sender.once("did-navigate", cleanup);
    integrationSubscription = {
      sender: event.sender,
      generation: input.generation,
      detach: () => {
        detach();
        event.sender.removeListener("destroyed", cleanup);
        event.sender.removeListener("did-navigate", cleanup);
      },
    };
  });
  register(desktopBridgeChannels.finishIntegrationAuthorization, async (event, envelope) => {
    assertAuthorizedRenderer(context, event, envelope);
    if (options.isWorkspaceContents?.(event.sender) !== true)
      throw new Error("Only the workspace window may finish integration returns.");
    const input = DesktopFinishIntegrationAuthorizationInputSchema.parse(envelope.input);
    if (input.attemptId)
      await options.integrationAuthorizations?.forget({
        ...input,
        attemptId: input.attemptId,
      });
    else await options.integrationAuthorizations?.clear(input.deploymentId);
  });
  register(desktopBridgeChannels.getWindowFullScreen, handleGetWindowFullScreen(context));
  register(desktopBridgeChannels.pickFolder, handlePickFolder(context));
  register(desktopBridgeChannels.readAgentPhoneArtifact, handleReadAgentPhoneArtifact(context));
  register(desktopBridgeChannels.reauthorize, handleReauthorize(context));
  register(desktopBridgeChannels.checkDeployments, handleCheckDeployments(context));
  register(desktopBridgeChannels.refreshDirectory, handleRefreshDirectory(context));
  register(desktopBridgeChannels.retry, handleRetry(context));
  register(desktopBridgeChannels.select, handleSelect(context));
  register(desktopBridgeChannels.sendHostWebSocket, handleSendHostWebSocket(context));
  register(desktopBridgeChannels.signIn, handleSignIn(context));
  register(desktopBridgeChannels.reopenSignIn, handleReopenSignIn(context));
  register(desktopBridgeChannels.signInLink, handleSignInLink(context));
  register(desktopBridgeChannels.signOut, handleSignOut(context));
  register(desktopBridgeChannels.addThisMac, handleAddThisMac(context));
  register(desktopBridgeChannels.startNewHere, handleStartNewHere(context));
  register(desktopBridgeChannels.retryMoveHere, handleRetryMoveHere(context));
  register(desktopBridgeChannels.cancelMoveHere, handleCancelMoveHere(context));
  register(
    desktopBridgeChannels.dismissMainComputerNotice,
    handleDismissMainComputerNotice(context),
  );
  register(desktopBridgeChannels.prepareDeviceSetup, handlePrepareDeviceSetup(context));
  register(desktopBridgeChannels.accountSignOutPreview, handleAccountSignOutPreview(context));
  register(desktopBridgeChannels.retryDeviceConnection, handleRetryDeviceConnection(context));
  register(desktopBridgeChannels.setUpDevice, handleSetUpDevice(context));
  register(desktopBridgeChannels.leaveDeployment, handleLeaveDeployment(context));
  register(desktopBridgeChannels.provePresence, handleProvePresence(context));
  register(desktopBridgeChannels.unlinkPersonal, handleUnlinkPersonal(context));

  return () => {
    detachIntegrationSubscription();
    webLinkOwner?.dispose();
    unsubscribeDownloads();
    context.downloadsSenders.clear();
    unsubscribeUpdates?.();
    context.updatesSenders.clear();
    unsubscribePointSettings?.();
    context.pointSettingsSenders.clear();
    unsubscribeTelemetry?.();
    context.telemetrySenders.clear();
    context.linkedAndroidDevices.clear();
    unsubscribeVisibility();
    visibilitySenders.clear();
    unsubscribePermissions?.();
    unsubscribePermissions = null;
    context.permissionSenders.clear();
    unsubscribePermissionGuide();
    context.permissionGuideSenders.clear();
    unsubscribeSleep?.();
    unsubscribeAccess();
    unsubscribeLocalExecution();
    unsubscribePasswords();
    context.accessSenders.clear();
    context.localExecutionSenders.clear();
    context.passwordsSenders.clear();
    for (const channel of Object.values(desktopBridgeChannels)) {
      options.ipcMain.removeHandler(channel);
    }
  };
}
