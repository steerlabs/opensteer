import { openInChrome } from "./app/open-in-chrome.js";
import { DesktopPoint, DesktopPointSettings, syncPointMenu } from "./app/point.js";
import { IphoneService } from "./iphone/iphone-service.js";
import { IphoneStore } from "./iphone/iphone-store.js";
import { IphoneSetup } from "./iphone/iphone-setup.js";
import { iphoneMacSupport } from "./iphone/mac-support.js";
import { IphoneBridgeClient } from "./iphone/bridge-client.js";
import {
  bundledIphoneBridgePath,
  verifyIphoneBridge,
  iphoneOwnershipRoot,
} from "./iphone/bridge-paths.js";
import { forwardMedia } from "./app/media-protocol.js";
import { forwardHostRoute } from "./app/host-route.js";
import { PersonalDataReset } from "./supervisor/personal-data-reset.js";
import {
  macHomePresencePrompt,
  macPresencePrompt,
  platformTouchId,
} from "./app/presence-prompt.js";
import { PresenceWindow, shutPresenceWindowOn } from "./app/presence-window.js";
import {
  AccountDeploymentAbandonResponseSchema,
  AccountDeploymentReclaimResponseSchema,
  AccountTransferViewSchema,
  TransferClaimSchema,
  accountDeploymentAbandonPath,
  accountDeploymentReclaimPath,
  accountTransferClaimPath,
  accountTransferCopyPath,
  AccountTransferCopyResponseSchema,
  accountTransferPath,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type {
  AccountDeploymentMainComputerFacts,
  AccountDestination,
} from "@opensteer/client/connections";
import {
  MainComputerMove,
  MoveArchiveRefusedError,
  MoveUpdateRequiredError,
  classifyAccountFailure,
  moveHoldsHome,
  type ListedOpensteer,
} from "./connections/main-computer-move.js";
import { NativeMoveFiles } from "./connections/main-computer-move-files.js";
import { PersonalHomeShelf } from "./supervisor/personal-home-shelf.js";
import { finishFormerMainHandoff } from "./supervisor/former-main-handoff.js";
import { desktopPersonalDataReset } from "./app/personal-data-reset.js";
import { TabCaptureService } from "./browser/capture/tab-capture-service.js";
import { configureDesktopBrowserUserAgent } from "./browser/electron-browser-launcher.js";
import { resetFileWrites } from "./secrets/reset-file-writes.js";
import { desktopNativeAuthSecretsPath } from "./app/application-paths.js";
import { DesktopBrowserProfileErasure } from "./supervisor/browser-profile-erasure.js";
import { electronProfileRootReleaseState } from "./browser/electron-local-profile.js";
import { DesktopSupervisor } from "./connections/desktop-supervisor.js";
import { DesktopUpdateExecutor } from "./connections/desktop-update-executor.js";
import { DesktopIntegrationAuthorizations } from "./app/integration-authorizations.js";
import { desktopBridgeChannels } from "./bridge/desktop-bridge-channels.js";
import { HeldLink } from "./app/held-link.js";
import { processSupervisorExecutableVariable } from "@opensteer/shared/processControl";
import {
  loadDesktopUpdateFollowRecord,
  loadDesktopUpdatePreference,
} from "./app/desktop-update-preference.js";
import { existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { HostTelemetryPayloadSchema } from "@opensteer/control-plane-protocol/telemetry";
import { DesktopUpdater } from "./app/desktop-updater.js";
import { MacUpdateInstall, readMacAppBundle, yieldToMacInstall } from "./app/mac-update-install.js";
import { updateInstallRequest } from "./app/update-install-request.js";
import { DesktopUpdateFollower } from "./app/desktop-update-follower.js";
import { consumeCrashMarker, writeCrashMarkerSync } from "./telemetry/crash-marker.js";
import { DesktopTelemetryService } from "./telemetry/desktop-telemetry.js";
import {
  attachDesktopUpdateTelemetry,
  type DesktopUpdateFailureReport,
} from "./telemetry/desktop-update-telemetry.js";
import { attachPersonalBootTelemetry } from "./telemetry/personal-boot-telemetry.js";
import { loadDesktopTelemetryStore } from "./telemetry/telemetry-store.js";
import { offerMoveToApplications } from "./app/move-to-applications.js";
import { DesktopWebLinks, routeDesktopUrl } from "./app/web-links.js";
import {
  listInstalledChromiumBrowsers,
  openUrlInChromiumBrowser,
} from "./app/external-browsers.js";
import { DesktopPasskeyRequests } from "./passkeys/passkey-requests.js";
import { createNativePasskeys } from "./passkeys/index.js";
import { DesktopDownloads, desktopWindowDownloadOwner } from "./downloads/desktop-downloads.js";

import { DesktopBrowserPresentationManager } from "./browser/browser-presentation.js";
import { configureElectronBrowserCommandLine } from "./browser/browser-session-policy.js";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir, release } from "node:os";
import { sealedPluginAppGuard } from "./plugin-apps/guard.js";
import { PluginApps } from "./plugin-apps/plugin-apps.js";
import { takeOverEarlierHelpers } from "./plugin-apps/takeover.js";
import { systemHomeDirectory } from "@opensteer/shared/macPluginApps";
import { DictationService } from "./dictation/dictation-service.js";
import { NativeDictationHelperClient } from "./dictation/helper-client.js";
import { LocalWhisperDictationClient } from "./dictation/local-whisper-provider.js";
import { bundledDictationBrokerPath } from "./dictation/paths.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BaseWindow,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  globalShortcut,
  nativeImage,
  net,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
  systemPreferences,
  Tray,
} from "electron";
import {
  acquireDesktopApplicationLock,
  configureDesktopApplicationPaths,
  desktopDeploymentCatalogPath,
  prepareDesktopApplicationDirectories,
} from "./app/application-paths.js";
import type { DeploymentAccessUnavailable, DesktopUpdateMode } from "@opensteer/protocol/desktop";
import { passwordsBrokerProtocolVersion } from "@opensteer/protocol/passwords-broker";
import { DeploymentIdSchema } from "@opensteer/core";
import { AccountDeploymentDirectoryService } from "@opensteer/client/connections";
import { AccountDirectoryRefreshService } from "@opensteer/client/connections";
import { installPublishedAppProtocol } from "./app/published-app-protocol.js";
import {
  admittedDesktopUi,
  installDesktopAppProtocol,
  registerDesktopAppScheme,
} from "./app/app-protocol.js";
import {
  desktopApplicationName,
  nativeHelpersEnabled,
  readDesktopConfiguration,
  readEmbeddedDesktopRelease,
  type DesktopMode,
  type LoadedDesktopConfiguration,
} from "./config.js";
import { ensureConfiguredDeployment } from "@opensteer/client/connections";
import { isNetworkedHome } from "@opensteer/client/connections";
import { DesktopLocalVisibility } from "./app/local-visibility.js";
import { DesktopLoginSession } from "./app/login-session.js";
import { DesktopShutdown } from "./app/desktop-shutdown.js";
import { desktopEnvironment } from "./platform/desktop-environment.js";
import { linuxApplicationsDirectory } from "./platform/linux/desktop-entry.js";
import { stopAppImageChildrenAtExit } from "./platform/linux/exit-children.js";
import { configureDesktopPlatformBeforeReady } from "./platform/pre-ready.js";
import { watchWindowsSessionEnd } from "./platform/windows/session-end.js";
import { DesktopMainProcess } from "./app/desktop-main-process.js";
import { registerDesktopBridge } from "./bridge/registration.js";
import { DeploymentAccessService } from "./connections/deployment-access-service.js";
import { DesktopAccessProjection } from "./connections/access-projection.js";
import { DesktopDeploymentProbe } from "./connections/deployment-probe.js";
import { DeploymentCatalogStore, DesktopUpdatesService } from "@opensteer/client/connections";
import type { DeploymentId } from "@opensteer/core";
import {
  companyJoinPath,
  computerUseIconMaxBase64Length,
  parseAgentConnectionDeepLink,
  parseCompanyDeepLink,
} from "@opensteer/protocol";
import {
  desktopComputerUseOffInTrial,
  resolveDesktopAppBranding,
} from "@opensteer/protocol/desktop";
import { desktopLocalHostRuntime } from "./connections/access-projection.js";
import { ElectronHostNetwork } from "./app/electron-host-network.js";
import { ElectronServiceNetwork } from "./app/electron-service-network.js";
import {
  configureDesktopSession,
  desktopWebPreferences,
  desktopWindowForContents,
  ElectronWindowFactory,
} from "./app/electron-window.js";
import {
  createDesktopApplicationMenu,
  sendHeldTabClose,
  showDesktopHomeUiMenu,
  showDesktopUpdateMenuItem,
} from "./app/application-menu.js";
import { DesktopHomeUi } from "./home-ui/desktop-home-ui.js";
import { homeUiSystemUiRequired } from "./home-ui/home-ui-gate.js";
import { HomeUiBuildCache } from "./home-ui/home-ui-cache.js";
import { HomeUiPreferencesFile } from "./home-ui/home-ui-preferences.js";
import { forwardedHomeUiSource } from "./home-ui/home-ui-source.js";
import { AgentPhoneAdbServer } from "./app/agent-phone-adb-server.js";
import { DesktopUsbDeviceAccess } from "./app/usb-device-access.js";
import {
  bundledAgentPhoneDirectory,
  readBundledAgentPhoneArtifact,
} from "./agent-phone/agent-phone-artifact.js";
import { keepDesktopAliveWithoutWindows } from "./app/window-lifecycle.js";
import { startLocalBrowserRuntime } from "./supervisor/local-browser-runtime.js";
import {
  electronUtilityProcessFork,
  LocalRunnerService,
} from "./supervisor/local-runner-service.js";
import { DesktopLocalRunnerTargetResolver } from "./supervisor/local-runner-authority.js";
import {
  hiddenDesktopLaunchArgument,
  openAtLoginChoiceFileStore,
  OpenAtLoginPolicy,
  OpenAtLoginService,
  shouldOpenDesktopWindowAtLaunch,
} from "./supervisor/open-at-login.js";
import { attachedHostOrigin, DesktopAppOriginPolicy } from "./app/navigation-policy.js";
import { DesktopHostTransport } from "./connections/host-transport.js";
import { HostSessionExchange } from "@opensteer/client/auth";
import { AccountBrokeredHostSessions, HostSession } from "@opensteer/client/auth";
import { DirectHostRouteService } from "@opensteer/client/connections";
import { NativeOAuthManager } from "@opensteer/client/auth";
import { OAuthDeepLinkBroker } from "@opensteer/client/auth";
import { createAuthorizationOpener } from "./account/oauth-browser.js";
import { registerDesktopOAuthProtocolClient } from "./account/oauth-protocol-client.js";
import { DesktopProtectedAuthStore } from "./secrets/protected-auth-store.js";
import { openDesktopLog } from "./app/desktop-log.js";
import { assertDesktopLaunch } from "./app/launch-policy.js";
import { NativePersonalDeploymentCredentials } from "./secrets/personal-deployment-credentials.js";
import {
  NativePersonalDeploymentFilesystem,
  defaultPersonalDeploymentName,
  type PersonalDeploymentFilesystemPort,
  type PersonalDeploymentManifest,
  type PersonalDeploymentManifestRead,
} from "./secrets/personal-deployment-store.js";
import {
  PersonalAdoptionArchiveRefusedError,
  PersonalAdoptionNeedsUpdateError,
  PersonalDeploymentSupervisor,
} from "./supervisor/personal-deployment-supervisor.js";
import { NativePersonalUserEnvironment } from "./supervisor/personal-user-environment.js";
import {
  NodePersonalProcessPort,
  readPersonalProcessSupervisorRelease,
  RotatingPersonalLog,
} from "./supervisor/personal-process-port.js";
import {
  NativePersonalHostControl,
  NativePersonalRemoteHostControl,
} from "./supervisor/personal-host-control.js";
import { PrivateDeploymentConnectionService } from "@opensteer/client/connections";
import { DesktopPersonalAccountLinkStore } from "./account/personal-account-link-store.js";
import {
  FileMainComputerMarks,
  FileSignOutIntent,
  resumesAtLaunch,
  type StoredMainComputerMarks,
} from "./connections/main-computer.js";
import { DesktopPersonalAccountLinkCoordinator } from "./account/personal-account-link.js";
import { DesktopPersonalAccountService } from "./account/personal-account-service.js";
import { DesktopPersonalAccountMutationCoordinator } from "./account/personal-account-mutation.js";
import { DesktopPersonalDirectoryProjection } from "./account/personal-directory-projection.js";
import { DesktopPersonalHostRemoteAdapter } from "./supervisor/personal-host-remote-adapter.js";
import {
  accountLinkProgressDetail,
  DesktopRemoteAdministrationExecutor,
  remoteAccessProgressDetail,
} from "./connections/remote-administration-executor.js";
import { ConnectOperationIdSchema } from "@opensteer/control-plane-protocol";
import { DesktopPersonalRemoteAccessService } from "./connections/personal-remote-access.js";
import { SilentHomeWatch } from "./connections/silent-home-watch.js";
import { TailscaleShare, tailscaleCommand } from "./connections/tailscale.js";
import { DesktopConnectCredentialStore } from "./secrets/connect-credential-store.js";
import { waitForProtectedStorage } from "./secrets/protected-storage-wait.js";
import { VerifiedDesktopSecretCryptography } from "./secrets/verified-secret-cryptography.js";
import { AccountCloudComputerClient, AccountConnectClient } from "@opensteer/client/connections";
import { CloudflaredConnectorSupervisor } from "./supervisor/cloudflared-connector-supervisor.js";
import {
  PersonalHostConnectOrchestrator,
  PersonalHostConnectTeardownCoordinator,
} from "./supervisor/personal-host-connect-orchestrator.js";
import {
  openDesktopPrivateFilesystem,
  openDesktopPrivateFilesystemSync,
} from "./secrets/desktop-private-files.js";
import type { DesktopPrivateFilesystem } from "./secrets/desktop-private-files.js";
import type { PersonalLocalRuntimePort } from "./supervisor/personal-local-runtime.js";
import { probeFullDiskAccess } from "./full-disk-access/full-disk-access-probe.js";
import { DevicePermissions } from "./permissions/device-permissions.js";
import { PermissionGuide } from "./permissions/permission-guide.js";
import { PermissionGuideWindow } from "./permissions/permission-guide-window.js";
import {
  macAsksHowMuch,
  macPermissionSettingsUrl,
  onSystemSettingsShown,
  watchSystemSettings,
} from "./permissions/system-settings.js";
import {
  ComputerUseService,
  computerUseShutdownStep,
} from "./computer-use/computer-use-service.js";
import { ensureHelperInstalled } from "./computer-use/helper-install.js";
import {
  bundledComputerUseHelperPath,
  computerUseHelperAppPath,
} from "./computer-use/helper-paths.js";
import {
  portableComputerUseHelperLocation,
  resolvePortableComputerUseHelper,
} from "./computer-use/platform/sidecar.js";
import { desktopComputerUseTeamId } from "./computer-use/release-identity.js";
import { bundledPasswordsBrokerPath } from "./passwords/paths.js";
import { PasswordsService } from "./passwords/passwords-service.js";
import { OpensteerOwnOrigins } from "./passwords/own-origins.js";
import { PasswordsLoginAuthority } from "./passwords/login-authority.js";
import { AgentBrowserGate } from "./browser/agent-browser-gate.js";
import { DesktopLocalStop, localStopFileStore } from "./app/local-stop.js";
import { parentedQuitQuestion, quitQuestionParentOptions } from "./app/quit-question.js";
import { activityIdle, DesktopActivity } from "./app/desktop-activity.js";
import {
  DesktopNotificationPreferences,
  DesktopNotificationPresenter,
  DesktopNotificationService,
} from "./app/desktop-notifications.js";
import { DesktopQuitRouting } from "./app/quit-routing.js";
import { appRoutes, appRouteScript, taskPath } from "./app/app-route.js";
import {
  backgroundNoticeBody,
  backgroundNoticeFileStore,
  backgroundNoticeTitle,
  DesktopBackgroundMode,
  quitCompletelyConfirmation,
} from "./app/background-mode.js";
import { DesktopBackgroundUpdate, takeHiddenRelaunch } from "./app/background-update.js";
import { DesktopMenuBarService } from "./app/menu-bar-service.js";
import { watchNetworkReturn } from "./app/network-return.js";
import { BrowserVideoPower } from "./app/browser-video-power.js";
import { desktopBrowserExit } from "./browser-exit/macos.js";
import { PowerKeepAwakeService, keepAwakePreferenceFileStore } from "./app/power-keep-awake.js";
import { followSwitchAway, SwitchNotice } from "./app/switch-notice.js";
import { mainComputerWords } from "@opensteer/client/computers";
import { DesktopMenuBar } from "./app/menu-bar.js";
import { homeHostApi, hostApiData } from "./connections/desktop-host-api.js";
import { computerName } from "@opensteer/shared/computerName";
import { SystemFolder } from "@opensteer/shared/systemFolder";
import { systemFolderPlace } from "@opensteer/shared/systemFolderTrust";
import { CompanyAttachRule } from "./company/company-attach.js";
import {
  bundledChromeNativeHostPath,
  chromeNativeHostSocketPath,
  chromeNativeHostSupported,
  registerChromeNativeMessagingManifests,
  removeChromeNativeMessagingManifests,
  verifyChromeNativeHostExecutable,
} from "./chrome-native-host/manifest.js";
import { createChromeNativeConnectHandler } from "./chrome-native-host/pairing.js";
import { ChromeNativeHostServer } from "./chrome-native-host/server.js";

registerDesktopAppScheme(protocol);
configureElectronBrowserCommandLine(app.commandLine);
keepDesktopAliveWithoutWindows(app);
const embeddedRelease = readEmbeddedDesktopRelease(
  fileURLToPath(new URL("./desktop-release.json", import.meta.url)),
);
const desktopPlatform = desktopEnvironment({
  applicationId: embeddedRelease.application.id,
  packaged: app.isPackaged,
  resourcesPath: process.resourcesPath,
});
const oauthDeepLinks = new OAuthDeepLinkBroker({
  ...embeddedRelease.oauth,
  application: "desktop",
});
let openIntegrationReturn: ((deploymentId: string) => Promise<void>) | null = null;
const integrationAuthorizations = new DesktopIntegrationAuthorizations(
  { ...embeddedRelease.oauth, application: "desktop" },
  (deploymentId) => {
    void openIntegrationReturn?.(deploymentId).catch(() =>
      reportEvent("desktop.integration-return.failed", {}),
    );
  },
);
const desktopOAuthLinks = {
  accept: (url: string) => integrationAuthorizations.accept(url) || oauthDeepLinks.accept(url),
};
const linkScheme = new URL(embeddedRelease.oauth.hostCallback).protocol.slice(0, -1);
const mcpAuthorizationLinks = new HeldLink((url) => parseAgentConnectionDeepLink(url, linkScheme));
const companyLinks = new HeldLink((url) => parseCompanyDeepLink(url, linkScheme));
const opensPage = (url: string) => mcpAuthorizationLinks.accept(url) || companyLinks.accept(url);
const webLinks = new DesktopWebLinks((message) => {
  void app
    .whenReady()
    .then(() => {
      activeMainProcess?.focus();
      return dialog.showMessageBox({ type: "info", title: "Opening web links", message });
    })
    .catch(reportFatal);
});
app.once("will-quit", () => webLinks.dispose());
app.once("will-quit", () => void integrationAuthorizations.close());
let activeMainProcess: DesktopMainProcess | null = null;
let desktopLog: RotatingPersonalLog | null = null;
let telemetryCrashDataDirectory: string | null = null;
const telemetryTestGuest = existsSync(path.join(homedir(), ".opensteer-test-guest"));
let telemetryAllowsCrashMarker =
  app.isPackaged &&
  process.platform === "darwin" &&
  !telemetryTestGuest &&
  process.env.OPENSTEER_DESKTOP_MODE?.trim() !== "test" &&
  process.env.CI !== "true";
let activeTelemetry: DesktopTelemetryService | null = null;
let unhandledRejectionReported = false;

if (app.isPackaged && process.platform === "darwin") {
  process.on("uncaughtExceptionMonitor", () => {
    if (telemetryAllowsCrashMarker && telemetryCrashDataDirectory) {
      writeCrashMarkerSync(telemetryCrashDataDirectory, "uncaught_exception", {
        appVersion: app.getVersion(),
      });
    }
  });
  process.on("unhandledRejection", (reason: unknown) => {
    reportNonFatal("desktop.unhandled-rejection", reason);
    if (!unhandledRejectionReported) {
      unhandledRejectionReported = true;
      activeTelemetry?.record({
        name: "runtime_error",
        properties: { component: "desktop", code: "unhandled_rejection" },
      });
    }
  });
}
const shutdown = new DesktopShutdown({
  application: app,
  power: powerMonitor,
  log: reportEvent,
  hideWindow: () => activeMainProcess?.hideWindow(),
  // An AppImage's children must stop while it is still mounted (`exit-children.ts`).
  ...(desktopPlatform.host.appImage
    ? { beforeExit: (settled: boolean) => stopAppImageChildrenAtExit(process.pid, settled) }
    : {}),
});
const quitQuestionWindow = {
  createParent: () => new BrowserWindow(quitQuestionParentOptions(app.getName())),
  showMessageBox: (parent, options) => dialog.showMessageBox(parent as BrowserWindow, options),
} satisfies Parameters<typeof parentedQuitQuestion>[0];
const confirmQuit = parentedQuitQuestion({
  ...quitQuestionWindow,
  focus: () => app.focus({ steal: true }),
});
/** What Quit hid before the app had started, until a person opens it again meanwhile. */
const putAway = new Set<BaseWindow>();
const quitRouting = new DesktopQuitRouting({
  shutdown,
  confirm: confirmQuit,
  hideWindows: () => {
    for (const window of BaseWindow.getAllWindows()) {
      if (window.isVisible()) putAway.add(window);
      window.hide();
    }
  },
  log: reportEvent,
});
quitRouting.installAtReady(app, (quit) =>
  Menu.setApplicationMenu(createDesktopApplicationMenu({ quit, workspaceContents: () => null })),
);
/** Opened by hand while it was still starting, whether out of sight or put away by Quit. */
let openedBeforeStart = false;
const openBeforeStart = () => {
  if (activeMainProcess) return;
  openedBeforeStart = true;
  quitRouting.openedBeforeStart();
  for (const window of putAway) if (!window.isDestroyed()) window.showInactive();
  putAway.clear();
};
app.on("activate", openBeforeStart);
app.on("second-instance", openBeforeStart);
app.on("window-all-closed", () => {
  // Closing the last window destroys its renderer to reclaim memory; Opensteer
  // stays alive in the menu bar with its local Home, runners, and main-process
  // notification streams until Quit Opensteer Completely is requested.
});
app.on("open-url", (event, url) => {
  if (opensPage(url)) {
    event.preventDefault();
    if (!shutdown.requested) void activeMainProcess?.activate().catch(reportFatal);
    return;
  }
  if (desktopOAuthLinks.accept(url)) {
    event.preventDefault();
    return;
  }
  // A web link, or only our own address, which a page with no sign-in to hand over opens.
  webLinks.accept(url);
  if (!shutdown.requested) void activeMainProcess?.activate().catch(reportFatal);
  event.preventDefault();
});
app.on("second-instance", (_event, argv) => {
  for (const url of argv) if (!opensPage(url)) routeDesktopUrl(url, desktopOAuthLinks, webLinks);
  if (!shutdown.requested) void activeMainProcess?.activate().catch(reportFatal);
});

if (acceptLaunch()) {
  app.setName(
    desktopApplicationName(
      app.isPackaged,
      embeddedRelease.application.name,
      process.env.OPENSTEER_DESKTOP_MODE?.trim() === "test" ? "test" : defaultMode(),
      Boolean(process.env.OPENSTEER_DESKTOP_TRIAL_ROOT?.trim()),
    ),
  );
  configureDesktopPlatformBeforeReady({
    application: app,
    environment: desktopPlatform,
    env: process.env,
    homeDirectory: homedir(),
    name: embeddedRelease.application.name,
    schemes: [new URL(embeddedRelease.oauth.accountCallback).protocol.slice(0, -1)],
    log: reportEvent,
  });
  app.setAboutPanelOptions({
    applicationName: resolveDesktopAppBranding(app.getVersion()).displayName,
  });
  app.enableSandbox();
  void startDesktop().catch((error: unknown) => {
    if (shutdown.requested) return;
    if (telemetryAllowsCrashMarker && telemetryCrashDataDirectory) {
      writeCrashMarkerSync(telemetryCrashDataDirectory, "startup_failed", {
        appVersion: app.getVersion(),
      });
    }
    reportFatal(error);
    shutdown.request("startup-failed");
  });
}

async function startDesktop(): Promise<void> {
  const loaded = readDesktopConfiguration({
    appDataDirectory: app.getPath("appData"),
    defaultMode: defaultMode(),
    packaged: app.isPackaged,
    resourcesDirectory: process.resourcesPath,
  });
  telemetryCrashDataDirectory = loaded.config.dataDirectory;
  if (
    process.platform === "darwin" &&
    app.isPackaged &&
    yieldToMacInstall({
      installRecordPath: updateInstallRecordPath(loaded.config.dataDirectory),
      currentVersion: app.getVersion(),
      onlyCopy: () => {
        configureDesktopApplicationPaths(app, loaded.config.dataDirectory);
        return acquireDesktopApplicationLock(app);
      },
    })
  ) {
    desktopLog = openDesktopLog(loaded.config.dataDirectory, []);
    reportEvent("desktop.update.yielded-to-installer");
    app.exit(0);
    return;
  }
  const privateFiles = openDesktopPrivateFilesystemSync({
    binary: loaded.config.localExecution.nativeFsHelperBinary,
    root: loaded.config.dataDirectory,
  });
  prepareDesktopApplicationDirectories(privateFiles);
  configureDesktopApplicationPaths(app, loaded.config.dataDirectory);
  if (!acquireDesktopApplicationLock(app)) {
    process.stdout.write(`${JSON.stringify({ event: "desktop.already_running" })}\n`);
    app.quit();
    return;
  }
  // What the app ignored from its environment is the log's first word (`desktop-log.ts`).
  desktopLog = openDesktopLog(loaded.config.dataDirectory, loaded.ignored);
  app.once("will-quit", () => desktopLog?.close());
  await app.whenReady();
  if (desktopPlatform.host.os === "windows") {
    watchWindowsSessionEnd({
      createWindow: (options) => new BaseWindow(options),
      terminate: (reason) => shutdown.terminate(reason),
      log: reportEvent,
    });
  }
  await privateFiles
    .removeFile(path.join(loaded.config.dataDirectory, "computer-use-approval-key.v1.json"))
    .catch(() => undefined);
  shutdown.signal.throwIfAborted();
  // Only a build that updates itself needs to live in Applications.
  if (loaded.config.updates && (await offerMoveToApplications(reportEvent))) return;
  shutdown.signal.throwIfAborted();
  for (const url of process.argv)
    if (!opensPage(url)) routeDesktopUrl(url, desktopOAuthLinks, webLinks);
  await runDesktop(loaded, privateFiles);
}

function updateInstallRecordPath(dataDirectory: string): string {
  return path.join(dataDirectory, "update-install.json");
}

async function runDesktop(
  loaded: LoadedDesktopConfiguration,
  privateFiles: DesktopPrivateFilesystem,
): Promise<void> {
  await app.whenReady();
  shutdown.signal.throwIfAborted();
  configureDesktopBrowserUserAgent();
  const localVisibility = new DesktopLocalVisibility(
    powerMonitor,
    systemPreferences,
    process.platform,
  );
  const tabCapture = new TabCaptureService({
    distDir: import.meta.dirname,
    preloadPath: path.join(import.meta.dirname, "browser-media-encoder-preload.cjs"),
    lockState: localVisibility.screenLock,
    onDiagnostic: ({ event, ...fields }) => reportEvent(event, fields),
  });
  shutdown.add({
    component: "media-capture",
    step: "stop",
    order: 50,
    timeoutMs: 3_000,
    stop: async () => {
      await tabCapture.close();
    },
  });
  const profileErasure = new DesktopBrowserProfileErasure(
    loaded.config.dataDirectory,
    electronProfileRootReleaseState,
  );
  await profileErasure.finishPending();
  registerDesktopOAuthProtocolClient({
    application: app,
    defaultApp: process.defaultApp,
    entryArgument: process.argv[1],
    executablePath: process.execPath,
    scheme: new URL(loaded.config.release.oauth.accountCallback).protocol.slice(0, -1),
    trial: loaded.config.trial !== null,
    platform: process.platform,
    linuxDesktopEntryName: desktopPlatform.linuxDesktopEntryName,
    ...(desktopPlatform.host.appImage
      ? { linuxApplicationsDirectory: linuxApplicationsDirectory(process.env, homedir()) }
      : {}),
    log: reportEvent,
  });
  // The attached Home's own UI, once its build is known (`app://home-ui-<Home>`).
  let homeUi: DesktopHomeUi | null = null;
  const admitsHomeUi = (origin: string) => homeUi?.admits(origin) ?? false;
  const uninstallAppProtocol = installDesktopAppProtocol(
    protocol,
    path.join(import.meta.dirname, "web"),
    (request) => reportEvent("desktop.app-protocol.slow", request),
    {
      host: (request) => forwardHostRoute(request, hostTransport, admitsHomeUi),
      media: (request) =>
        forwardMedia(request, (id) => hostTransport.mediaTransport(id), admitsHomeUi),
      homeUi: (deploymentId) => homeUi?.files(deploymentId) ?? null,
    },
  );
  let onUpdateFailure: ((failure: DesktopUpdateFailureReport) => void) | undefined;
  const followRecord = await loadDesktopUpdateFollowRecord(
    loaded.config.dataDirectory,
    reportEvent,
  );
  const macBundle = process.platform === "darwin" && app.isPackaged ? readMacAppBundle() : null;
  const macInstall = macBundle
    ? new MacUpdateInstall({ bundle: macBundle, log: reportEvent })
    : undefined;
  const updater = new DesktopUpdater({
    following: followRecord.record,
    updates: loaded.config.updates,
    installRecordPath: updateInstallRecordPath(loaded.config.dataDirectory),
    macInstall,
    log: reportEvent,
    onFailure: (failure) => onUpdateFailure?.(failure),
    preference: await loadDesktopUpdatePreference(
      loaded.config.dataDirectory,
      reportEvent,
      resolveDesktopAppBranding(app.getVersion()).track,
    ),
  });
  const downloads = new DesktopDownloads({
    directory: () => loaded.config.trial?.downloads ?? app.getPath("downloads"),
    staging: path.join(loaded.config.dataDirectory, "partial-downloads"),
  });
  shutdown.add({
    component: "downloads",
    step: "close",
    order: 5,
    timeoutMs: 3_000,
    stop: () => downloads.close(),
  });
  const usbDevices = new DesktopUsbDeviceAccess(admitsHomeUi);
  const phoneAdb = new AgentPhoneAdbServer({ isGranted: (device) => usbDevices.isGranted(device) });
  const detachPhoneAdb = usbDevices.onRevoked((device) => phoneAdb.revoke(device));
  const appOriginPolicy = new DesktopAppOriginPolicy();
  const videoPower = new BrowserVideoPower(powerSaveBlocker, appOriginPolicy);
  configureDesktopSession(
    session.defaultSession,
    appOriginPolicy,
    usbDevices,
    {
      accept: (windowSession) =>
        downloads.accept(windowSession, (item) => desktopWindowDownloadOwner(item, admitsHomeUi)),
    },
    () => attachedHostOrigin(hostTransport),
    admitsHomeUi,
    (origin) => reportEvent("desktop.network.windowless-request-refused", { origin }),
  );
  const detachUsbDevices = usbDevices.attach(session.defaultSession);

  let fatal = false;
  let mainProcess: DesktopMainProcess;
  let background: DesktopBackgroundMode | null = null;
  let backgroundUpdate: DesktopBackgroundUpdate | null = null;
  let appWindow: import("./app/electron-window.js").ElectronAppWindow | null = null;
  const windowVisible = () =>
    appWindow !== null &&
    !appWindow.isDestroyed() &&
    appWindow.isVisible() &&
    !appWindow.isMinimized();
  const browserPagePolicyPreloadPath = path.join(import.meta.dirname, "browser-page-preload.cjs");
  const resetWrites = resetFileWrites(privateFiles, [
    desktopDeploymentCatalogPath(loaded.config.dataDirectory),
    desktopNativeAuthSecretsPath(loaded.config.dataDirectory),
    path.join(loaded.config.dataDirectory, "personal-deployment.v1.json"),
  ]);
  const personalFiles = cachedPersonalDeploymentFilesystem(
    new NativePersonalDeploymentFilesystem({
      dataDirectory: loaded.config.dataDirectory,
      privateFiles: resetWrites.files,
    }),
  );
  const deploymentCatalog = new DeploymentCatalogStore({
    filePath: desktopDeploymentCatalogPath(loaded.config.dataDirectory),
    localPersonalManifest: personalFiles,
    privateFiles: resetWrites.files,
  });
  const hostNetwork = new ElectronHostNetwork();
  // A development launch's stand-in account service, pinned on its own session; never a released app.
  const serviceNetwork = new ElectronServiceNetwork({
    accountCertificate:
      !app.isPackaged &&
      loaded.config.accountCertificateKey !== null &&
      loaded.config.accountUrl !== null
        ? { key: loaded.config.accountCertificateKey, origin: loaded.config.accountUrl.origin }
        : null,
  });
  const protectedStorage = new VerifiedDesktopSecretCryptography(safeStorage, {
    onVerificationFailure: ({ error, phase }) => {
      reportNonFatal(
        "desktop.protected-storage.verification-failed",
        new Error(`${phase}: ${safeErrorMessage(error)}`),
      );
    },
  });
  const hiddenRelaunchPath = path.join(loaded.config.dataDirectory, "relaunch-hidden.json");
  const relaunchedHidden = await takeHiddenRelaunch(hiddenRelaunchPath);
  const wasOpenedAtLogin =
    process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin;
  const opensInSight = () =>
    !quitRouting.quitBeforeStart &&
    (openedBeforeStart ||
      (!relaunchedHidden &&
        shouldOpenDesktopWindowAtLaunch({ arguments: process.argv, wasOpenedAtLogin })));
  // Everything below may assume the key's answer is in, whichever it is.
  const keychainAnswered = await waitForProtectedStorage({
    available: () => protectedStorage.isAsyncEncryptionAvailable(),
    ask: parentedQuitQuestion(quitQuestionWindow),
    inSight: opensInSight,
    quit: () => shutdown.request("quit-before-keychain"),
    log: reportEvent,
    process,
    helpers: () =>
      app
        .getAppMetrics()
        .map(({ pid }) => pid)
        .filter((pid) => pid > 0 && pid !== process.pid),
    signal: shutdown.signal,
  });
  shutdown.signal.throwIfAborted();
  const dataReset = new PersonalDataReset({
    dataDirectory: loaded.config.dataDirectory,
    cryptography: protectedStorage,
    privateFiles,
  });
  const pendingReset = await dataReset.pending();
  if (pendingReset) await dataReset.execute(pendingReset);
  const existingPersonalInstall = existsSync(
    path.join(loaded.config.dataDirectory, "personal-deployment.v1.json"),
  );
  const telemetryStore = await loadDesktopTelemetryStore(loaded.config.dataDirectory, reportEvent, {
    defaultNoticeAcknowledged: existingPersonalInstall,
  });
  const telemetry = new DesktopTelemetryService({
    accountUrl: loaded.config.accountUrl,
    appVersion: app.getVersion(),
    arch: process.arch,
    environmentPending: true,
    fetch: serviceNetwork.fetchAnonymous.bind(serviceNetwork),
    osVersion:
      typeof process.getSystemVersion === "function" ? process.getSystemVersion() : release(),
    packaged: app.isPackaged,
    platform: process.platform,
    releaseChannel: updater.state().channel,
    store: telemetryStore,
    testGuest: telemetryTestGuest,
  });
  activeTelemetry = telemetry;
  const syncCrashMarkerPolicy = (state: ReturnType<DesktopTelemetryService["state"]>) => {
    telemetryAllowsCrashMarker =
      state.available && state.envDisabledBy === null && state.preferenceEnabled;
  };
  syncCrashMarkerPolicy(telemetry.state());
  const detachCrashMarkerPolicy = telemetry.subscribe(syncCrashMarkerPolicy);
  if (!keychainAnswered)
    telemetry.record({
      name: "runtime_error",
      properties: { component: "desktop", code: "protected_storage_failed" },
    });
  telemetry.recordAppStarted({
    openedAtLogin: wasOpenedAtLogin,
    firstLaunch:
      !telemetry.state().noticeAcknowledged ||
      (telemetryStore.createdThisLaunch() && !existingPersonalInstall),
  });
  const previousCrash = await consumeCrashMarker(loaded.config.dataDirectory);
  if (previousCrash) {
    telemetry.record(
      {
        name: "runtime_error",
        properties: { component: "desktop", code: previousCrash.code },
      },
      {
        ...(previousCrash.appVersion !== undefined ? { appVersion: previousCrash.appVersion } : {}),
        ...(previousCrash.occurredAt !== undefined ? { occurredAt: previousCrash.occurredAt } : {}),
      },
    );
  }
  const updateTelemetry = attachDesktopUpdateTelemetry({
    initialState: updater.state(),
    subscribe: (listener) => updater.subscribe(listener),
    setReleaseChannel: (channel) => telemetry.setReleaseChannel(channel),
    record: (payload) => telemetry.record(payload),
  });
  onUpdateFailure = (failure) => updateTelemetry.reportFailure(failure);
  if (loaded.config.hostUrl) {
    await ensureConfiguredDeployment({
      catalog: deploymentCatalog,
      hostUrl: loaded.config.hostUrl,
      personalDeploymentName: defaultPersonalDeploymentName(),
    });
  }
  const resourcesDirectory = path.dirname(loaded.config.personal.releaseDirectory);
  const personalUserEnvironment = new NativePersonalUserEnvironment({
    cachePath: path.join(loaded.config.dataDirectory, "shell-environment-cache.json"),
    onUpdated: (env) => {
      if (env) telemetry.applyEnvironment(env);
      else telemetry.failEnvironmentProbe();
    },
  });
  void personalUserEnvironment.resolve().catch(() => undefined);
  const hostControl = new NativePersonalHostControl({
    fetch: (deploymentId, input, init) => hostNetwork.partitionFetch(deploymentId, input, init),
  });
  // Computer use owns the helper for every supervised slot on this Mac, so it
  // is built before anything that supervises one.
  const iphoneFiles =
    process.platform === "darwin"
      ? await openDesktopPrivateFilesystem({
          binary: loaded.config.localExecution.nativeFsHelperBinary,
          root: iphoneOwnershipRoot(loaded.config.dataDirectory),
        })
      : privateFiles;
  const iphoneBridgeLog = new RotatingPersonalLog(
    path.join(loaded.config.dataDirectory, "logs", "iphone-bridge.log"),
    false,
  );
  app.once("will-quit", () => iphoneBridgeLog.close());
  const iphone = new IphoneService({
    store: new IphoneStore(privateFiles, iphoneFiles),
    supported: process.platform === "darwin",
    mac: iphoneMacSupport,
    passcodes: {
      read: (phone, signal) => passwords.phonePasscode(phone, signal),
      refused: (phone, saved) => passwords.phonePasscodeRefused(phone, saved),
    },
    log: (event, fields) => reportEvent(event, fields),
    startNative: async () => {
      const binary = await verifyIphoneBridge({
        binary: bundledIphoneBridgePath({
          developmentRoot: path.resolve(import.meta.dirname, "..", "..", ".."),
          packaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
        }),
        packaged: app.isPackaged,
        log: (line) => iphoneBridgeLog.append("stderr", line),
      });
      return IphoneBridgeClient.start({
        binary,
        log: (line) => iphoneBridgeLog.append("stderr", line),
        supervisorExecutable: readPersonalProcessSupervisorRelease(resourcesDirectory),
        privateRoot: iphoneFiles.root,
        imageRoots: (await iphoneMacSupport.inspect()).imageRoots,
        environment: {
          [processSupervisorExecutableVariable]:
            readPersonalProcessSupervisorRelease(resourcesDirectory),
        },
      });
    },
  });
  const iphoneSetup = new IphoneSetup(iphone);
  shutdown.add({
    component: "iphone",
    step: "stop",
    order: 49,
    timeoutMs: 5000,
    stop: async () => {
      try {
        await iphoneSetup.stop();
      } finally {
        await iphone.stop();
      }
    },
  });
  let iphoneSuspension = Promise.resolve();
  let iphonePowerRevision = 0;
  const suspendIphones = () => {
    iphonePowerRevision++;
    iphoneSuspension = iphoneSuspension
      .then(() => iphoneSetup.stop())
      .finally(() => iphone.suspend())
      .catch(() => undefined);
  };
  powerMonitor.on("suspend", suspendIphones);
  shutdown.add({
    component: "iphone",
    step: "detach-power",
    order: 1,
    timeoutMs: 1000,
    stop: () => {
      powerMonitor.removeListener("suspend", suspendIphones);
    },
  });
  void iphone.start().catch(() => reportEvent("desktop.iphone.unavailable"));
  const nativeHelpers = nativeHelpersEnabled(loaded.config);
  const bundledComputerUseHelper = () =>
    bundledComputerUseHelperPath({
      developmentRoot: path.resolve(import.meta.dirname, "..", "..", ".."),
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    });
  const pluginAppGuard = sealedPluginAppGuard({
    developmentRoot: path.resolve(import.meta.dirname, "..", "..", ".."),
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  });
  // One Apple helper served every plugin before each was an app of its own. Its work passes on
  // once per Mac, whichever Opensteer updates first; a part that failed is tried again when it is
  // needed next.
  let earlierHelpers: Promise<void> | undefined;
  const takeOver = (): Promise<void> => {
    if (!nativeHelpers || !app.isPackaged || process.platform !== "darwin")
      return Promise.resolve();
    earlierHelpers ??= takeOverEarlierHelpers({
      guard: pluginAppGuard,
      log: (event, fields) => reportEvent(event, fields),
      replaceComputerUse: () =>
        ensureHelperInstalled({
          bundledAppPath: bundledComputerUseHelper(),
          deadline: { at: Date.now() + 30_000 },
          homeDirectory: systemHomeDirectory(),
          log: (event, fields) => reportEvent(event, fields),
          teamId: desktopComputerUseTeamId(app.isPackaged),
        }),
    }).catch((error: unknown) => {
      earlierHelpers = undefined;
      reportNonFatal("desktop.plugin-app.take-over-failed", error);
      throw error;
    });
    return earlierHelpers;
  };
  void takeOver().catch(() => undefined);
  const pluginApps = new PluginApps({
    development: !app.isPackaged,
    enabled: nativeHelpers && process.platform === "darwin",
    fetch: serviceNetwork.fetchAnonymous.bind(serviceNetwork),
    guard: pluginAppGuard,
    instance: loaded.config.dataDirectory,
    log: (event, fields) => reportEvent(event, fields),
    permissionsChanged: () => void devicePermissions.pluginsChanged(),
    systemVersion: process.getSystemVersion(),
    takeOver,
    teamId: desktopComputerUseTeamId(app.isPackaged),
  });
  shutdown.add({
    component: "plugin-apps",
    step: "stop",
    order: 50,
    timeoutMs: 1_000,
    stop: () => pluginApps.stop(),
  });
  const computerUse = new ComputerUseService({
    ...(process.platform === "darwin"
      ? { macSession: localVisibility.macSession, pluginApps }
      : {}),
    appBundleId: loaded.config.release.id,
    appVersion: app.getVersion(),
    beforeInstall: () => takeOver().catch(() => undefined),
    bundledHelperPath: bundledComputerUseHelper,
    // Windows and Linux launch the bundled `opensteer-computer-use` driver when none is
    // listening; a build without it reports computer use as unavailable, never a failed start.
    ...(process.platform === "win32" || process.platform === "linux"
      ? {
          portableHelper: () => {
            const platform = process.platform === "win32" ? "win32" : "linux";
            return resolvePortableComputerUseHelper(
              portableComputerUseHelperLocation({
                platform,
                arch: process.arch,
                packaged: app.isPackaged,
                resourcesPath: process.resourcesPath,
                developmentRoot: path.resolve(import.meta.dirname, "..", "..", ".."),
              }),
              { platform, arch: process.arch },
            );
          },
        }
      : {}),
    log: (event, fields) => reportEvent(event, fields),
    teamId: desktopComputerUseTeamId(app.isPackaged),
    ...(nativeHelpers ? {} : { unsupported: desktopComputerUseOffInTrial }),
  });
  shutdown.add(computerUseShutdownStep(computerUse));
  // One Opensteer Passwords connection for this desktop. A development build
  // talks only to the development broker, whose vault holds test data.
  const microphoneSettingsUrl = desktopPlatform.microphoneSettingsUrl;
  const dictation = new DictationService({
    enabled: nativeHelpers,
    platform: process.platform,
    arch: process.arch,
    osMajor: Number(release().split(".")[0]),
    translated: app.runningUnderARM64Translation,
    openSettings: () =>
      microphoneSettingsUrl ? shell.openExternal(microphoneSettingsUrl) : Promise.resolve(),
    client: new NativeDictationHelperClient({
      development: !app.isPackaged,
      bundledAppPath: bundledDictationBrokerPath({
        developmentRoot: path.resolve(import.meta.dirname, "..", "..", ".."),
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
      }),
    }),
    // Windows and Linux dictate with whisper.cpp when the person installed it; without it
    // the button stays hidden. A Mac always uses Apple's on-device speech above.
    ...(process.platform === "win32" || process.platform === "linux"
      ? {
          local: new LocalWhisperDictationClient({
            platform: process.platform === "win32" ? "win32" : "linux",
            userDataPath: app.getPath("userData"),
            locale: app.getLocale(),
            log: (event, fields) => reportEvent(event, fields),
          }),
        }
      : {}),
  });
  const interruptDictation = () => dictation.interrupt();
  powerMonitor.on("suspend", interruptDictation);
  powerMonitor.on("lock-screen", interruptDictation);
  app.once("before-quit", () => {
    dictation.close();
    powerMonitor.removeListener("suspend", interruptDictation);
    powerMonitor.removeListener("lock-screen", interruptDictation);
  });
  const passwords = new PasswordsService({
    appVersion: app.getVersion(),
    bundledBrokerPath: () =>
      bundledPasswordsBrokerPath({
        developmentRoot: path.resolve(import.meta.dirname, "..", "..", ".."),
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
      }),
    development: !app.isPackaged,
    enabled: nativeHelpers,
    protocolVersion: passwordsBrokerProtocolVersion,
    phones: () => iphone.phones(),
    log: (event, fields) => reportEvent(event, fields),
  });
  const ownOrigins = new OpensteerOwnOrigins({
    accountUrl: loaded.config.accountUrl,
    catalog: deploymentCatalog,
  });
  const passwordsLoginAuthority = passwords.supported
    ? new PasswordsLoginAuthority({
        broker: passwords.broker(),
        ownOrigins: ownOrigins.current,
        observeStatus: (listener) => passwords.onStatusChanged(listener),
      })
    : undefined;
  shutdown.add({
    component: "passwords",
    step: "stop",
    order: 60,
    timeoutMs: 2_000,
    stop: async () => {
      await Promise.allSettled([passwordsLoginAuthority?.close(), passwords.stop()]);
    },
  });
  await ownOrigins.refresh();
  shutdown.signal.throwIfAborted();
  const unsubscribeOwnOrigins = deploymentCatalog.subscribe(() => {
    ownOrigins
      .refresh()
      .catch((error: unknown) => reportNonFatal("desktop.passwords.own-origins-failed", error));
  });
  const bridgeToken = randomBytes(32).toString("base64url");
  const preloadPath = path.join(import.meta.dirname, "preload.cjs");
  const panelWebPreferences = desktopWebPreferences(loaded.config, bridgeToken, preloadPath);
  const agentBrowserGate = new AgentBrowserGate();
  let attachRunnerMediaPort: (
    runtimeId: string,
    stream: number,
    port: Electron.MessagePortMain,
  ) => boolean = () => false;
  // Every browser on this Mac, main computer or device, fills from this Mac's own vault.
  const startThisMacBrowser = (
    input: Pick<
      Parameters<typeof startLocalBrowserRuntime>[0],
      "logPath" | "profileRoot" | "runtimeId" | "mediaPortSink"
    > & { readonly deploymentId: DeploymentId },
  ) =>
    startLocalBrowserRuntime({
      ...(input.logPath !== undefined ? { logPath: input.logPath } : {}),
      profileRoot: input.profileRoot,
      runtimeId: input.runtimeId,
      ...(input.mediaPortSink ? { mediaPortSink: input.mediaPortSink } : {}),
      downloads: {
        accept: (browserSession) => downloads.accept(browserSession, input.deploymentId),
        active: (webContentsId) => downloads.active(webContentsId),
      },
      pagePolicyPreloadPath: browserPagePolicyPreloadPath,
      registerPresentationSource: (source) => {
        const readRunnerId = async () => {
          if (input.mediaPortSink) return localRunner.runnerIdFor(input.deploymentId);
          const manifest = await personalFiles.load();
          return manifest?.deploymentId === input.deploymentId ? manifest.runnerId : null;
        };
        return browserPresentation.registerSource(source, {
          deploymentId: input.deploymentId,
          runnerId: readRunnerId,
          onRunnerIdChanged: (listener) => {
            let last: string | null | undefined;
            let seq = 0;
            const check = () => {
              const currentSeq = ++seq;
              void readRunnerId()
                .catch(() => null)
                .then((next) => {
                  if (currentSeq !== seq || next === last) return;
                  last = next;
                  listener();
                });
            };
            return input.mediaPortSink ? localRunner.subscribe(check) : personal.subscribe(check);
          },
        });
      },
      agentGate: agentBrowserGate,
      tabCapture,
      ...(passwordsLoginAuthority ? { loginAuthority: passwordsLoginAuthority } : {}),
    });
  const personalLocalRuntimes: PersonalLocalRuntimePort = {
    startBrowser: (input) =>
      startThisMacBrowser({
        deploymentId: input.deploymentId,
        logPath: path.join(loaded.config.dataDirectory, "logs", "personal-browser.log"),
        profileRoot: input.paths.browserProfileRoot,
        runtimeId: input.runtimeId,
      }),
  };
  const processSupervisorExecutable = readPersonalProcessSupervisorRelease(resourcesDirectory);
  const systemFolderAt = systemFolderPlace(processSupervisorExecutable);
  const computerUseForSlots = {
    startForSlot: (
      id: string,
      owner: { deploymentId: string; hostInstanceId: string; runnerId: string },
    ) => computerUse.startForSlot(id, passwordsLoginAuthority, iphone.forSlot(owner)),
    workerDisconnected: (id: string) => computerUse.workerDisconnected(id),
    stopForSlot: async (id: string) => {
      try {
        await iphoneSetup.stopForSlot(id);
      } finally {
        try {
          await iphone.stopForSlot(id);
        } finally {
          await computerUse.stopForSlot(id);
        }
      }
    },
  };
  const localStopPath = path.join(loaded.config.dataDirectory, "local-stop.json");
  // Where this Mac's own Opensteer goes when it moves away or another is adopted here: set aside
  // beside where it was, never deleted. A trial's Home never moves.
  const personalShelf = loaded.config.trial
    ? undefined
    : new PersonalHomeShelf({
        discardReplies: (cache) =>
          new Promise<void>((resolve) => {
            execFile(
              loaded.config.localExecution.nativeFsHelperBinary,
              ["reply-tree", cache, "", '{"op":"purge"}'],
              { timeout: 30000 },
              () => resolve(),
            );
          }),
        dataDirectory: loaded.config.dataDirectory,
        agentHome: path.join(homedir(), "Opensteer"),
      });
  // Assigned once the move service exists: the running Host said Opensteer moved elsewhere.
  let onPersonalSuperseded: (home: {
    readonly deploymentId: string;
    readonly hostInstanceId: string;
  }) => void = () => undefined;
  // The record of Opensteer moving onto this Mac, the one authority for an unfinished move: while
  // it says the move is adopting, no ordinary start opens a Home here. One that can't be read
  // moves nothing on either (the move waits on it too), so it holds nothing.
  const moveRecords = new NativeMoveFiles({ dataDirectory: loaded.config.dataDirectory });
  const personal = new PersonalDeploymentSupervisor({
    appVersion: app.getVersion(),
    releaseTrack: resolveDesktopAppBranding(app.getVersion()).track,
    ...(personalShelf
      ? {
          shelf: personalShelf,
          moveHoldsHome: async () =>
            moveHoldsHome(await moveRecords.readRecord().catch(() => null)),
        }
      : {}),
    onSuperseded: (home) => onPersonalSuperseded(home),
    agentsStoppedSince: () => localStop.agentsStoppedSince,
    onContainedBoot: (mode: string) => localStop.noteContainedBoot(mode),
    onUncontainedBoot: (mode: string) => localStop.noteUncontainedBoot(mode),
    userDataDirectory: app.getPath("userData"),
    accountIssuer: loaded.config.accountUrl,
    extraCertificateAuthorities: loaded.config.extraCertificateAuthorities,
    // TRIAL ONLY: two computers share this Mac, so each names its agents' folder itself. It is the
    // same place the Home takes by default for a person's own account.
    agentHome: loaded.config.trial?.agentHome ?? path.join(homedir(), "Opensteer"),
    catalog: deploymentCatalog,
    computerUse: computerUseForSlots,
    credentials: new NativePersonalDeploymentCredentials(protectedStorage, {
      privateFiles,
      ...(process.platform === "darwin"
        ? { excludeKeyDirectoryFromBackup: excludeCredentialKeysFromTimeMachine }
        : {}),
    }),
    dataReset,
    files: personalFiles,
    host: hostControl,
    localRuntimes: personalLocalRuntimes,
    processes: new NodePersonalProcessPort({
      environment: systemFolderAt.environment,
      logsDirectory: path.join(loaded.config.dataDirectory, "logs"),
      supervisorExecutable: processSupervisorExecutable,
    }),
    passkeys: loaded.config.personal.passkeys === true,
    portalOrigin: loaded.config.portalUrl,
    releaseDirectory: loaded.config.personal.releaseDirectory,
    userEnvironment: personalUserEnvironment,
    log: reportEvent,
    onFinishingSignIn: (ms) => shutdown.allowLonger(ms),
  });
  shutdown.add({
    component: "personal",
    step: "stop",
    order: 40,
    timeoutMs: 22_000,
    stop: (signal) => personal.stop(signal),
  });
  shutdown.signal.addEventListener("abort", () => personal.quiesce(), { once: true });
  const protectedAuthStore = new DesktopProtectedAuthStore({
    cryptography: protectedStorage,
    dataDirectory: loaded.config.dataDirectory,
    privateFiles: resetWrites.files,
  });
  const personalRemoteHost = new NativePersonalRemoteHostControl({
    runtime: personal,
    executorAuthorization: (runtime) => personal.executorAuthorization(runtime),
    fetch: (deploymentId, input, init) => {
      shutdown.signal.throwIfAborted();
      return hostNetwork.partitionFetch(deploymentId, input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([shutdown.signal, init.signal]) : shutdown.signal,
      });
    },
  });
  let deviceLifecycle: LocalRunnerService | undefined;
  const sessionOwners = new Set<HostSession>();
  const accountBrokeredHostSessions = new AccountBrokeredHostSessions({
    catalog: deploymentCatalog,
    fetch: (deploymentId, input, init) => hostNetwork.partitionFetch(deploymentId, input, init),
    hasSession: (deploymentId, origin) => hostNetwork.hasDeploymentCookies(deploymentId, origin),
    clearDeploymentSession: (deploymentId) => hostNetwork.clearDeploymentSession(deploymentId),
  });
  const openAuthorization = createAuthorizationOpener({
    platform: process.platform,
    isDefaultProtocolClient: (scheme) => app.isDefaultProtocolClient(scheme),
    openExternal: (url) => shell.openExternal(url),
    showMessageBox: (options) => dialog.showMessageBox(options),
    writeText: (url) => clipboard.writeText(url),
  });
  const nativeAuth = new NativeOAuthManager({
    beforeHostChange: async (connection) => {
      hostTransport.closeDeploymentConnections(connection.authority.document.deploymentId);
    },
    beforeAccountIdentityChange: async (next) => {
      const lifecycle = deviceLifecycle;
      if (!lifecycle) throw new Error("Device membership is still loading.");
      await accountBrokeredHostSessions.duringMembershipLeave(() =>
        lifecycle.leaveAccountMemberships(next ?? undefined),
      );
    },
    accountOrigin: loaded.config.accountUrl,
    accountSessions: accountBrokeredHostSessions,
    catalog: deploymentCatalog,
    fetch: serviceNetwork.fetch.bind(serviceNetwork),
    openExternal: openAuthorization,
    oauth: loaded.config.release.oauth,
    store: protectedAuthStore,
  });
  // A Sign out that didn't finish before this launch is finished before the saved sign-in is
  // used again: until then the account stays signed out here. One whose file can't be read
  // counts as pending too; only no file at all means none.
  const signOutIntent = new FileSignOutIntent({
    files: privateFiles,
    path: path.join(loaded.config.dataDirectory, "account-sign-out.json"),
  });
  await nativeAuth.initialize({ withholdAccount: (await signOutIntent.read()) !== null });
  shutdown.signal.throwIfAborted();
  await nativeAuth.reconcileCatalog();
  shutdown.signal.throwIfAborted();
  const personalAccountLinks = new DesktopPersonalAccountLinkStore({
    cryptography: protectedStorage,
    dataDirectory: loaded.config.dataDirectory,
    privateFiles,
  });
  const personalAccountMutations = new DesktopPersonalAccountMutationCoordinator();
  const personalDirectoryProjection = new DesktopPersonalDirectoryProjection({
    host: personalRemoteHost,
    links: personalAccountLinks,
    manifest: personalFiles,
    mutations: personalAccountMutations,
    runtime: personal,
  });
  const accountDirectory = new AccountDeploymentDirectoryService({
    accountOrigin: loaded.config.accountUrl,
    authorization: nativeAuth,
    catalog: deploymentCatalog,
    fetch: serviceNetwork.fetch.bind(serviceNetwork),
    personalProjection: (deployment, source, signal) =>
      personalDirectoryProjection.project(deployment, source, signal),
  });
  const hostSessionExchange = new HostSessionExchange({
    account: accountDirectory,
    application: loaded.config.release.oauth.application,
    fetch: (deploymentId, input, init) => hostNetwork.partitionFetch(deploymentId, input, init),
  });
  const accessProjection = new DesktopAccessProjection({
    catalog: deploymentCatalog,
    localRuntime: personal,
    supervisedDeploymentId: async () => (await personalFiles.load())?.deploymentId ?? null,
  });
  const sessionLost = async ({
    connection,
    resolved,
  }: import("@opensteer/client/auth").SelectedAttachment) => {
    const { access, deploymentId, origin } = resolved;
    if (access !== "owner")
      await deviceLifecycle?.sessionLost(deploymentId, {
        holdsSession: () => hostNetwork.hasDeploymentCookies(deploymentId, origin),
        stillSignedIn: async () =>
          hostSessionExchange.supports(resolved) &&
          (await hostSessionExchange.probe(resolved, { fresh: true })) === "authenticated",
        runsElsewhere: async () => {
          if (
            connection.source.kind !== "account" ||
            (await deploymentProbe.reverifyHome(deploymentId)) !== "identity-mismatch"
          )
            return false;
          // Only the account says which computer that is.
          await accountDirectoryRefresh.refreshNow("host-moved").catch(() => undefined);
          return true;
        },
      });
  };
  const deviceSessionOptions = {
    assertSessionAllowed: async (deploymentId: string) => {
      if (!deviceLifecycle) throw new Error("Device membership is still loading.");
      await deviceLifecycle.assertSessionAllowed(deploymentId);
    },
    onSessionEstablished: async (
      attachment: import("@opensteer/client/auth").SelectedAttachment,
    ) => {
      if (attachment.resolved.access !== "owner")
        await deviceLifecycle?.sessionEstablished(attachment.resolved.deploymentId);
    },
    onSessionEnded: (attachment: import("@opensteer/client/auth").SelectedAttachment) =>
      sessionLost(attachment),
    onUnauthorized: (attachment: import("@opensteer/client/auth").SelectedAttachment) =>
      sessionLost(attachment),
  };
  const sessionsForAttachment = (attachment: import("@opensteer/client/auth").HostAttachment) => {
    const sessions: HostSession = new HostSession({
      ...deviceSessionOptions,
      attachment,
      onDispose: () => sessionOwners.delete(sessions),
      clearDeploymentSession: (id) => hostNetwork.clearDeploymentSession(id),
      exchange: hostSessionExchange,
      localOwner: personal,
      oauth: nativeAuth,
    });
    sessionOwners.add(sessions);
    return sessions;
  };
  const hostSessions = new HostSession({
    ...deviceSessionOptions,
    accountCredentialRejected: () =>
      nativeAuth
        .notifyAccountCredentialRejected()
        .catch((error: unknown) => reportNonFatal("desktop.account.rejected", error)),
    // The transport owns the one resolution and the one fence, so the session
    // reads it rather than resolving the catalog a second time. The closure
    // breaks the construction cycle between the two.
    attachment: {
      current: () => hostTransport.current(),
      currentKey: () => hostTransport.currentKey(),
    },
    clearDeploymentSession: (deploymentId) => hostNetwork.clearDeploymentSession(deploymentId),
    exchange: hostSessionExchange,
    localOwner: personal,
    oauth: nativeAuth,
  });
  sessionOwners.add(hostSessions);
  const hostTransport = new DesktopHostTransport({
    withPreparedEnrollment: (deploymentId, command, operation) => {
      if (!deviceLifecycle) throw new Error("Device membership is still loading.");
      return deviceLifecycle.withPreparedEnrollment(deploymentId, command, operation);
    },
    observeCommand: async (deploymentId, command, result) => {
      if (command.type === "mainComputer.change.start") mainComputerMove.expectChange();
      await deviceLifecycle?.observeHostCommand(deploymentId, command, result);
    },
    catalog: deploymentCatalog,
    log: reportEvent,
    credentials: nativeAuth,
    localRuntime: personal,
    network: hostNetwork,
    projection: accessProjection,
    sessions: hostSessions,
    pinnedSessions: sessionsForAttachment,
  });
  hostTransport.onAttachmentInvalidated(() => appOriginPolicy.setAttachedHost(null));
  const deploymentUpdates = new Map<DeploymentId, DesktopUpdatesService>();
  const deploymentUpdatesFor = (deploymentId: DeploymentId): DesktopUpdatesService => {
    const existing = deploymentUpdates.get(deploymentId);
    if (existing) return existing;
    const created = new DesktopUpdatesService({
      catalog: deploymentCatalog,
      credentials: nativeAuth,
      deploymentId,
      localRuntime: { current: async () => desktopLocalHostRuntime(await personal.current()) },
      network: hostNetwork,
      sessions: (attachment) => {
        const sessions = sessionsForAttachment(attachment);
        return {
          assertSessionAllowed: (deploymentId) => sessions.assertSessionAllowed(deploymentId),
          sessionEnded: (selected) => sessions.sessionEnded(selected),
          recoverUnauthorized: async (selected) => {
            const outcome = await sessions.recoverUnauthorized(selected);
            if (outcome === "account-required") await nativeAuth.notifyAccountCredentialRejected();
            return outcome;
          },
        };
      },
    });
    deploymentUpdates.set(deploymentId, created);
    return created;
  };
  const uninstallPublishedAppProtocol = installPublishedAppProtocol(
    protocol,
    hostTransport,
    () => homeUi?.servedOrigin() ?? null,
  );
  const nativePasskeys = createNativePasskeys();
  const browserPresentation = new DesktopBrowserPresentationManager({
    transport: hostTransport,
    autofillPreload: path.join(import.meta.dirname, "autofill-preload.cjs"),
    glassPreload: path.join(import.meta.dirname, "glass-preload.cjs"),
    onError: (error) => reportNonFatal("desktop.browser.presentation-failed", error),
    log: (event, fields) => reportEvent(event, fields),
    quit: () => quitRouting.actions.hide(),
  });
  const passkeys = new DesktopPasskeyRequests({
    presentations: browserPresentation,
    native: nativePasskeys,
    ownOrigins: ownOrigins.current,
    refreshOwnOrigins: () => ownOrigins.refresh(),
    hasBrowserFrame: (windowId, id) => appOriginPolicy.hasBrowserFrame(windowId, id),
    browserFrameOrigin: (windowId, id) => appOriginPolicy.browserFrameOrigin(windowId, id),
    transport: hostTransport,
    windowForContents: desktopWindowForContents,
  });
  const closeClearedAccountSockets = accountBrokeredHostSessions.subscribe((deploymentIds) => {
    for (const deploymentId of deploymentIds)
      hostTransport.closeDeploymentConnections(DeploymentIdSchema.parse(deploymentId));
  });
  // Main reads and writes each Home under that Home's own sign-in, selected or not.
  const homeApi = homeHostApi(hostTransport);
  const ownerHost = (deploymentId: string) => homeApi(DeploymentIdSchema.parse(deploymentId));
  // Before anything starts here: which company IT tied this computer to, if any.
  const systemFolder = new SystemFolder(systemFolderAt);
  const companyAttach = new CompanyAttachRule({
    folder: () => systemFolder.read(),
    own: async () => (await personalFiles.load())?.deploymentId ?? null,
    api: homeApi,
  });
  await companyAttach.read();
  const powerKeepAwake = new PowerKeepAwakeService({
    powerSaveBlocker,
    powerMonitor,
    store: keepAwakePreferenceFileStore(path.join(loaded.config.dataDirectory, "keep-awake.json")),
    onLog: (event, fields) => reportEvent(event, fields),
  });
  void powerKeepAwake.load();
  shutdown.add({
    component: "desktop",
    step: "dispose-keep-awake",
    order: 69,
    timeoutMs: 1_000,
    stop: () => {
      powerKeepAwake.dispose();
    },
  });
  const browserExit = await desktopBrowserExit({
    changed: (removable) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById("forget-browser-exit");
      if (item) item.visible = removable;
    },
    packaged: app.isPackaged,
    resources: process.resourcesPath,
    dataDirectory: loaded.config.dataDirectory,
    hold: (active) => powerKeepAwake.hold("browser-exit", active),
    confirm: async (homeName) =>
      (
        await dialog.showMessageBox({
          type: "question",
          message: `Use this Mac as a Cloud Browser exit for ${homeName}?`,
          detail:
            "Sites will see this connection’s internet address. All tabs and agents will use your upload bandwidth, including for downloads. This Mac stays awake while carrying traffic on power. Approve the background service in System Settings to continue.",
          buttons: ["Cancel", "Continue"],
          cancelId: 0,
          defaultId: 0,
        })
      ).response === 1,
  }).catch(() => undefined);
  if (browserExit) {
    const suspend = () => void browserExit.suspend().catch(() => undefined);
    const resume = () => browserExit.resume();
    powerMonitor.on("suspend", suspend);
    powerMonitor.on("resume", resume);
    shutdown.add({
      component: "browser-exit",
      step: "stop",
      order: 48,
      timeoutMs: 6000,
      stop: async () => {
        powerMonitor.removeListener("suspend", suspend);
        powerMonitor.removeListener("resume", resume);
        await browserExit.close();
      },
    });
  }
  const localRunner = new LocalRunnerService(loaded.config, {
    appVersion: app.getVersion(),
    ...(browserExit ? { browserExit } : {}),
    assertMayAttach: (deploymentId) => companyAttach.assertMayAttach(deploymentId),
    onFinishingSignIn: (ms) => shutdown.allowLonger(ms),
    agentsStoppedSince: () => localStop.agentsStoppedSince,
    onUncontainedBoot: (mode: string) => localStop.noteUncontainedBoot(mode),
    assertAccountSource: (source) => nativeAuth.assertAccountSource(source),
    fenceDeployment: (deploymentId) => {
      for (const sessions of sessionOwners) sessions.blockDeployment(deploymentId);
      hostTransport.closeDeploymentConnections(deploymentId);
    },
    allowDeployment: async (deploymentId) => {
      await Promise.all(
        [...sessionOwners].map((sessions) => sessions.allowDeployment(deploymentId)),
      );
    },
    clearDeploymentSession: (deploymentId) =>
      accountBrokeredHostSessions.clearOrEndMembershipSession(deploymentId),
    leaveFetch: serviceNetwork.fetch.bind(serviceNetwork),
    // Bind, retire and leave reach a Home the way the window does, with its own sign-in.
    hostApi: (deploymentId) => ownerHost(deploymentId),
    // This Mac as the main computer proves presence with its own Runner's key.
    mainComputer: (deploymentId) => personal.mainComputerKey(deploymentId),
    profileErasure,
    passwords,
    log: reportEvent,
    browser: (input) =>
      startThisMacBrowser({
        deploymentId: input.deploymentId,
        logPath: input.logPath,
        profileRoot: input.profileRoot,
        runtimeId: input.runtimeId,
        mediaPortSink: {
          attachMediaStreamPort: (stream, port) =>
            attachRunnerMediaPort(input.runtimeId, stream, port),
        },
      }),
    computerUse: computerUseForSlots,
    assertStartAllowed: (deploymentId) => personal.assertLocalStartAllowed(deploymentId),
    fork: (module, args, options) =>
      electronUtilityProcessFork(utilityProcess.fork)(module, args, {
        ...options,
        env: {
          ...options.env,
          [processSupervisorExecutableVariable]: processSupervisorExecutable,
        },
      }),
    targets: new DesktopLocalRunnerTargetResolver({
      catalog: deploymentCatalog,
      supervisedDeploymentId: async () => (await personalFiles.load())?.deploymentId ?? null,
    }),
    userEnvironment: personalUserEnvironment,
  });
  shutdown.signal.addEventListener("abort", () => localRunner.quiesce(), { once: true });
  attachRunnerMediaPort = (runtimeId, stream, port) =>
    localRunner.attachMediaStreamPort(runtimeId, stream, port);
  deviceLifecycle = localRunner;
  shutdown.add({
    component: "local-runners",
    step: "stop",
    order: 30,
    timeoutMs: 8_000,
    stop: (signal) => localRunner.shutdown(signal),
  });
  const localStop = new DesktopLocalStop({
    restart: async () => {
      const results = await Promise.allSettled([
        personal.restartForAgentMode(),
        localRunner.restartForAgentMode(),
      ]);
      const errors = results.flatMap((result) =>
        result.status === "rejected"
          ? [
              result.reason instanceof Error
                ? result.reason.message
                : "Couldn't confirm that everything stopped.",
            ]
          : [],
      );
      if (errors.length) throw new Error(errors.join(" "));
    },
    confirm: (stoppedSince, signal) => personal.waitForStopProof(stoppedSince, signal),
    store: localStopFileStore(localStopPath),
    log: reportEvent,
  });
  shutdown.signal.addEventListener("abort", () => localStop.dispose(), { once: true });
  // Before any Runner starts: a Stop the person left in place still holds.
  await localStop.restore();
  shutdown.signal.throwIfAborted();
  const openAtLoginService = new OpenAtLoginService({
    applicationName: app.getName(),
    appImagePath: desktopPlatform.host.appImage,
    environment: process.env,
    executablePath: process.execPath,
    getLoginItemSettings: (...options) => app.getLoginItemSettings(...options),
    homeDirectory: homedir(),
    packaged: app.isPackaged,
    platform: process.platform,
    setLoginItemSettings: (settings) => app.setLoginItemSettings(settings),
  });
  const openAtLogin = new OpenAtLoginPolicy({
    service: openAtLoginService,
    choices: openAtLoginChoiceFileStore(
      path.join(loaded.config.dataDirectory, "open-at-login.json"),
    ),
    systemEnabled: () => openAtLoginService.systemEnabled(),
  });
  const openAtLoginEligibility = async () => ({
    hostsHome: (await personalFiles.load()) !== null,
    enrolledRunners: await localRunner.hasEnrolledRunners(),
  });
  let openAtLoginTail = Promise.resolve();
  const syncOpenAtLogin = () => {
    if (shutdown.requested) return;
    openAtLoginTail = openAtLoginTail
      .then(async () => {
        const eligibility = await openAtLoginEligibility();
        if (!shutdown.requested) await openAtLogin.sync(eligibility);
      })
      .catch((error: unknown) => reportNonFatal("desktop.open-at-login.failed", error));
  };
  const chooseOpenAtLogin = (on: boolean): Promise<void> => {
    const choosing = openAtLoginTail.then(async () => {
      await openAtLogin.choose(on, await openAtLoginEligibility());
    });
    openAtLoginTail = choosing.catch((error: unknown) =>
      reportNonFatal("desktop.open-at-login.failed", error),
    );
    return choosing;
  };
  const detachOpenAtLogin = localRunner.subscribe(syncOpenAtLogin);
  let openAtLoginHome = personal.status.deploymentId;
  const detachOpenAtLoginHome = personal.subscribe((status) => {
    if (status.deploymentId === openAtLoginHome) return;
    openAtLoginHome = status.deploymentId;
    syncOpenAtLogin();
  });
  syncOpenAtLogin();
  // Deployments are created away from this device, so the catalog is kept as a
  // projection of the Account directory: the app syncs when it becomes active
  // again rather than polling, and one cooldown covers every trigger.
  const accountDirectoryRefresh = new AccountDirectoryRefreshService<
    Awaited<ReturnType<DesktopHostTransport["selection"]>>
  >({
    eligible: async () =>
      accountDirectory.accountOrigin !== null &&
      (await nativeAuth.state()).account.status === "signed-in",
    observe: (event) => {
      // Background freshness is best effort and never interrupts the user.
      if (event.outcome !== "failed") return;
      reportEvent("desktop.account-directory.refresh-failed", {
        message: safeErrorMessage(event.error),
        trigger: event.trigger,
      });
    },
  });
  const personalAccountLink = new DesktopPersonalAccountLinkCoordinator({
    account: accountDirectory,
    host: personalRemoteHost,
    manifest: personalFiles,
    mutations: personalAccountMutations,
    runtime: personal,
    store: personalAccountLinks,
  });
  const personalHostRemote = new DesktopPersonalHostRemoteAdapter(personalRemoteHost);
  const personalConnectStore = new DesktopConnectCredentialStore({
    cryptography: protectedStorage,
    dataDirectory: loaded.config.dataDirectory,
    privateFiles,
  });
  const accountConnect = loaded.config.accountUrl
    ? new AccountConnectClient({
        accountOrigin: loaded.config.accountUrl,
        authorization: nativeAuth,
        fetch: serviceNetwork.fetch.bind(serviceNetwork),
      })
    : null;
  const personalRemote = new DesktopPersonalRemoteAccessService({
    connectFactory: (runtime) => {
      let management: PersonalHostConnectOrchestrator | null = null;
      const supervisor = new CloudflaredConnectorSupervisor({
        fetch: serviceNetwork.fetch.bind(serviceNetwork),
        onStatus: (status) => {
          management?.onConnectorStatus(status);
        },
        privateFiles,
        resourcesDirectory,
        runtime: personal,
      });
      const teardown = new PersonalHostConnectTeardownCoordinator({
        home: runtime,
        projection: personalHostRemote,
        revocation: personalHostRemote,
        runtime: personal,
        store: personalConnectStore,
        supervisor,
      });
      management = accountConnect
        ? new PersonalHostConnectOrchestrator({
            controlPlane: {
              provision: (_deploymentId, request) =>
                personalRemoteHost.connectCredential(runtime, request, false),
              rotate: (_deploymentId, request) =>
                personalRemoteHost.connectCredential(runtime, request, true),
            },
            home: runtime,
            onConnectorReachChange: (healthy) => {
              personalRemote.noteConnectorReach(healthy);
            },
            projection: personalHostRemote,
            routes: personalHostRemote,
            runtime: personal,
            store: personalConnectStore,
            supervisor,
            teardown,
          })
        : null;
      return {
        management,
        teardown,
      };
    },
    connectUnavailableDetail: loaded.config.accountUrl
      ? null
      : "Opensteer Connect isn't available yet.",
    host: personalHostRemote,
    log: reportNonFatal,
    mutations: personalAccountMutations,
    runtime: personal,
    tailscale: new TailscaleShare({
      // The person's login PATH, where a Homebrew or package-manager CLI lives.
      command: tailscaleCommand(async () => {
        const login = await personalUserEnvironment.resolve().catch(() => null);
        return { ...process.env, ...(login?.PATH ? { PATH: login.PATH } : {}) };
      }),
      files: privateFiles,
      recordPath: path.join(loaded.config.dataDirectory, "tailscale-share.json"),
    }),
  });
  shutdown.add({
    component: "remote-access",
    step: "stop",
    order: 20,
    timeoutMs: 5_000,
    stop: (signal) => personalRemote.shutdown(signal),
  });
  const personalAccount = new DesktopPersonalAccountService({
    account: accountDirectory,
    host: personalRemoteHost,
    link: personalAccountLink,
    links: personalAccountLinks,
    manifest: personalFiles,
    mutations: personalAccountMutations,
    remote: personalRemote,
    runtime: personal,
  });
  let desktopUpdateExecutor: DesktopUpdateExecutor | null = null;
  let desktopSupervisorReady = false;
  const desktopSupervisor = new DesktopSupervisor({
    state: () => updater.state(),
    authorization: (runtime) => personal.executorAuthorization(runtime),
    network: hostNetwork,
    runtime: personal,
  });
  const detachPersonalBootTelemetry = attachPersonalBootTelemetry({
    subscribe: (listener) => personal.subscribe(listener),
    record: (payload) => telemetry.record(payload),
  });
  const detachSupervisorTelemetry = desktopSupervisor.subscribe((message) => {
    if (message.type !== "telemetry.event") return;
    const parsed = HostTelemetryPayloadSchema.safeParse(message.payload);
    if (parsed.success) telemetry.record(parsed.data);
  });
  const remoteAdministrationExecutor = new DesktopRemoteAdministrationExecutor({
    supervisor: desktopSupervisor,
    execute: async (operation, home, progress) => {
      const report = (detail: string | null) => {
        if (detail) progress(detail);
      };
      const detachRemote = personalRemote.subscribe((status) =>
        report(remoteAccessProgressDetail(status.phase)),
      );
      const detachAccount = personalAccount.subscribe((status) =>
        report(accountLinkProgressDetail(status)),
      );
      try {
        const intent = operation.intent;
        // Recover reuses the failed action's execution ID while issuing a new operation ID.
        if (intent.action === "recover" || operation.executionId !== operation.id)
          await personalAccount.recover(home);
        if (intent.action === "configure") {
          await personalRemote.configure(
            { mode: intent.mode, privateOrigin: intent.privateOrigin },
            home,
          );
        } else if (intent.action === "rotate") {
          await personalRemote.rotate(
            ConnectOperationIdSchema.parse(`cop_${operation.executionId}`),
            home,
          );
        } else if (intent.action === "repair") {
          await personalRemote.repair(
            ConnectOperationIdSchema.parse(`cop_${operation.executionId}`),
            home,
          );
        } else if (intent.action === "unlink") {
          await personalAccount.unlink(home);
        } else {
          await personalRemote.initialize();
        }
      } finally {
        detachRemote();
        detachAccount();
      }
    },
    report: (error) => reportNonFatal("desktop.personal.remote-access.change-failed", error),
  });
  shutdown.add({
    component: "remote-access-intents",
    step: "stop",
    order: 19,
    timeoutMs: 1000,
    stop: async () => {
      remoteAdministrationExecutor.stop();
      desktopUpdateExecutor?.stop();
      desktopSupervisor.stop();
    },
  });
  let personalAccountLinkResumeAttempted = false;
  // Remote access is brought up once each time this Mac's Home becomes ready, not again on
  // every later status change: a helper that can't start says so where the person turns
  // Remote access on, instead of failing over and over in the log.
  let personalWasReady = false;
  const detachPersonalRemoteInitialization = personal.subscribe((status) => {
    const becameReady = status.state === "ready" && !personalWasReady;
    personalWasReady = status.state === "ready";
    if (shutdown.requested || status.state !== "ready") return;
    if (desktopSupervisorReady) void desktopSupervisor.connect();
    if (!becameReady) return;
    void personalRemote
      .initialize()
      .catch((error: unknown) =>
        reportNonFatal("desktop.personal.remote-access.initialize-failed", error),
      );
    // An Account link the last run left activating is finished here rather
    // than waiting for the owner to notice a half-linked computer. Exactly one
    // attempt per launch: a failure is recorded and the link is left alone.
    if (personalAccountLinkResumeAttempted) return;
    personalAccountLinkResumeAttempted = true;
    void personalAccount
      .resumeActivatingLink()
      .catch((error: unknown) =>
        reportNonFatal("desktop.personal.account-link.resume-failed", error),
      )
      .then(async () => personalAccount.adoptComputerName(await computerName()))
      .catch((error: unknown) =>
        reportNonFatal("desktop.personal.adopt-computer-name-failed", error),
      );
  });
  const directRoutes = new DirectHostRouteService({
    catalog: deploymentCatalog,
    fetch: serviceNetwork.fetch.bind(serviceNetwork),
  });
  const privateConnections = new PrivateDeploymentConnectionService({
    catalog: deploymentCatalog,
    fetch: serviceNetwork.fetch.bind(serviceNetwork),
    sessions: hostSessionExchange,
  });
  // The unreachable half of a directory sync has no catalog entry to live in, so
  // the most recent one is held here and handed to the access service on every
  // sync — including the syncs that changed nothing, which is exactly when an
  // unreachable Deployment is the only thing worth saying.
  let lastDirectoryUnavailable: readonly DeploymentAccessUnavailable[] = [];
  // Which Deployments the Account says are this account's own, from the same sync. This Mac's
  // own Opensteer never becomes an account row in the catalog, so the list is held here too.
  let lastDirectoryOwned: readonly string[] = [];
  // Where the account's Opensteer is, from the same sync, by the rule every app shares.
  let lastDirectoryDestination: AccountDestination | null = null;
  // What each listed Opensteer runs on, from the same sync: a Cloud Computer or a server is never
  // said to be asleep.
  let lastDirectoryKinds: ReadonlyMap<string, AccountDeploymentMainComputerFacts["kind"]> =
    new Map();
  // Assigned once the move service exists: each list read tells it where Opensteer runs.
  let observeMainComputers: (facts: readonly AccountDeploymentMainComputerFacts[]) => void = () =>
    undefined;
  const detachAccountDirectoryRefresh = accountDirectoryRefresh.attach(async () => {
    const [sync] = await Promise.all([
      accountDirectory.sync(),
      nativeAuth.accountIdentity()?.signInProvider
        ? Promise.resolve()
        : accountDirectory
            .readAccountProfile()
            .then((read) =>
              read
                ? nativeAuth.setAccountSignInProvider(
                    read.identity,
                    read.profile.signInProvider ?? null,
                  )
                : undefined,
            )
            .catch(() => undefined),
    ]);
    lastDirectoryOwned = sync.ownedDeploymentIds;
    lastDirectoryDestination = sync.destination;
    lastDirectoryKinds = new Map(
      sync.mainComputers.map(({ deploymentId, kind }) => [deploymentId, kind]),
    );
    observeMainComputers(sync.mainComputers);
    lastDirectoryUnavailable = sync.unavailable.map(
      ({ computer, deploymentId, kind, name, reason }) => ({
        computer,
        deploymentId,
        kind,
        name,
        reason,
      }),
    );
    await nativeAuth.reconcileCatalog();
    return hostTransport.selection();
  });
  const readAccessCatalog = () => accessProjection.read();
  const deploymentProbe = new DesktopDeploymentProbe({
    catalog: deploymentCatalog,
    fetch: serviceNetwork.fetch.bind(serviceNetwork),
    localRuntime: personal,
  });
  const desktopHomeUi = new DesktopHomeUi({
    cache: new HomeUiBuildCache({
      directory: path.join(loaded.config.dataDirectory, "home-ui", "builds"),
    }),
    preferences: new HomeUiPreferencesFile(
      path.join(loaded.config.dataDirectory, "home-ui", "preferences.json"),
    ),
    source: (deploymentId) => forwardedHomeUiSource(hostTransport, deploymentId),
    log: reportEvent,
  });
  homeUi = desktopHomeUi;
  const mainComputerMarks = new FileMainComputerMarks({
    files: privateFiles,
    path: path.join(loaded.config.dataDirectory, "main-computer.json"),
  });
  const listedOf = (
    facts: AccountDeploymentMainComputerFacts | undefined,
  ): ListedOpensteer | null =>
    facts
      ? {
          deploymentId: facts.deploymentId,
          name: facts.name,
          epoch: facts.epoch,
          activeHostInstanceId: facts.activeHostInstanceId,
          mainComputer: facts.mainComputer
            ? {
                kind: facts.mainComputer.kind,
                name: facts.mainComputer.name,
                lastSeenAt: facts.mainComputer.lastSeenAt,
              }
            : null,
          leaseExpired: facts.leaseExpired,
          transfer: facts.transfer,
        }
      : null;
  const accountPost = async (requestPath: string, body?: unknown) =>
    accountDirectory.accountRequest(requestPath, {
      method: "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  let listedOpensteer: ReturnType<typeof listedOf> = null;
  let notificationsOn: (deploymentId: string) => boolean = () => false;
  // Held until it goes, or Electron collects it and a click does nothing.
  const switchNotices = new Set<Notification>();
  const switchNotice = new SwitchNotice({
    enabled: (deploymentId) => notificationsOn(deploymentId),
    looking: () => Boolean(appWindow && !appWindow.isDestroyed() && appWindow.isFocused()),
    show: (title) => {
      if (!Notification.isSupported()) return;
      const notification = new Notification({ title });
      switchNotices.add(notification);
      notification.once("close", () => switchNotices.delete(notification));
      notification.once("click", () => {
        switchNotices.delete(notification);
        mainProcess.focus();
      });
      notification.show();
    },
  });
  /**
   * Opensteer moving onto this Mac: a Change aimed here. Its Home is adopted by the
   * supervisor, and this Mac's device Runner of that Opensteer becomes its main one: once this Mac
   * keeps that Opensteer, the device Runner's target resolver refuses it and it stops by itself.
   */
  const mainComputerMove = new MainComputerMove({
    account: {
      identity: () => {
        const identity = nativeAuth.accountIdentity();
        return identity ? { issuer: identity.issuer, subject: identity.subject } : null;
      },
      read: async () => listedOf((await accountDirectory.readMainComputers())[0]),
      transfer: async (transferId) =>
        AccountTransferViewSchema.parse(
          await accountDirectory.accountRequest(accountTransferPath(transferId), {
            method: "GET",
          }),
        ),
      copy: async (transferId, body) =>
        AccountTransferCopyResponseSchema.parse(
          await accountPost(accountTransferCopyPath(transferId), body),
        ).copy,
      claim: async (transferId, body) =>
        TransferClaimSchema.parse(await accountPost(accountTransferClaimPath(transferId), body)),
      cancel: async (transferId) => {
        await accountDirectory.accountRequest(accountTransferPath(transferId), {
          method: "DELETE",
        });
      },
      abandon: async (deploymentId) =>
        AccountDeploymentAbandonResponseSchema.parse(
          await accountPost(accountDeploymentAbandonPath(deploymentId)),
        ),
      reclaim: async (deploymentId, body) =>
        AccountDeploymentReclaimResponseSchema.parse(
          await accountPost(accountDeploymentReclaimPath(deploymentId), body),
        ),
    },
    files: new NativeMoveFiles({
      dataDirectory: loaded.config.dataDirectory,
      fetch: serviceNetwork.fetch.bind(serviceNetwork),
    }),
    home: {
      receive: (offer, arrivedPath, signal) => personal.receiveArriving(offer, arrivedPath, signal),
      forgetArrived: (archiveId) => personal.forgetArriving(archiveId),
      adopt: async (input) => {
        const deploymentId = DeploymentIdSchema.parse(input.deploymentId);
        const environmentId = input.promoteRunnerId
          ? (await localRunner.status(deploymentId)).runner.environmentId
          : null;
        if (input.promoteRunnerId && !environmentId)
          throw new Error("This Mac isn't connected to that Opensteer as a device yet.");
        try {
          await personal.adopt({
            ...input,
            runner:
              input.promoteRunnerId && environmentId
                ? {
                    runnerId: input.promoteRunnerId,
                    environmentId,
                    identityDirectory: path.join(
                      loaded.config.localExecution.dataDirectory,
                      "deployments",
                      deploymentId,
                    ),
                  }
                : null,
          });
        } catch (error) {
          if (error instanceof PersonalAdoptionNeedsUpdateError)
            throw new MoveUpdateRequiredError();
          if (error instanceof PersonalAdoptionArchiveRefusedError)
            throw new MoveArchiveRefusedError();
          throw error;
        }
      },
      start: async () => {
        // This Mac keeps that Opensteer now: its device Runner stands down before the Home's
        // own Runner, with the same identity, starts.
        await localRunner
          .reconcile()
          .catch((error: unknown) =>
            reportNonFatal("desktop.main-computer-move.device-reconcile-failed", error),
          );
        await personal.start();
      },
      hostState: (hostInstanceId) => personal.hostState(hostInstanceId),
      park: (hostInstanceId, kept) => personal.parkAdopted(hostInstanceId, kept),
      kept: async (deploymentId) => (await personalShelf?.kept(deploymentId)) ?? null,
      resume: async () => {
        // Back to a device of that Opensteer, and whatever Home this Mac kept before is back.
        await localRunner.reconcile().catch(() => undefined);
        void personal
          .resumeIfConfigured()
          .catch((error: unknown) => reportNonFatal("desktop.personal.resume-failed", error));
      },
    },
    device: {
      runnerFor: async (deploymentId) =>
        localRunner.runnerIdFor(DeploymentIdSchema.parse(deploymentId)),
    },
    opened: (deploymentId) => {
      access.openMoved(deploymentId);
      switchNotice.done(deploymentId, mainComputerWords("target.thisComputer"));
      // Brought up as the Home became ready, which can be before the Account has confirmed that it
      // runs here: only now is its address sure to be this computer's.
      void personalRemote
        .initialize()
        .catch((error: unknown) =>
          reportNonFatal("desktop.personal.remote-access.initialize-failed", error),
        );
      void accountDirectoryRefresh.request("app-focus").catch(() => undefined);
      void settleDeviceBecameMain().catch((error: unknown) =>
        reportNonFatal("desktop.main-computer-move.device-settle-failed", error),
      );
    },
    startedNew: () => {
      void accountDirectoryRefresh.refreshNow("renderer").catch(() => undefined);
    },
    log: reportNonFatal,
  });
  shutdown.signal.addEventListener("abort", () => mainComputerMove.dispose(), { once: true });
  mainComputerMove.subscribe(() =>
    powerKeepAwake.hold("switch-here", mainComputerMove.holdsUpdate),
  );
  /**
   * The old main computer is an ordinary device of that Opensteer now, with its own key: this Mac
   * carries on as that device, never added again. The shelf wrote the handoff down before the
   * Home's record went, so a quit anywhere in it is finished at the next launch.
   */
  const finishHandoff = async (onSessionCleared?: () => void) => {
    // Preserve this device's enrollment even while its Runner must wait for a restart.
    if (!personalShelf) return;
    await finishFormerMainHandoff({
      shelf: personalShelf,
      retire: (home) => personal.retireMoved(home),
      continueAsDevice: async (input) =>
        localRunner.continueAsDevice({
          ...input,
          runnerName: await computerName(),
          ...(onSessionCleared ? { onSessionCleared } : {}),
        }),
    });
  };
  /** Opensteer moved to another computer: this Mac's own copy stops and is set aside. */
  const retireMovedHome = async (home: {
    readonly deploymentId: string;
    readonly hostInstanceId: string;
  }) => {
    if (mainComputerMove.active) return;
    await access.handoff(home.deploymentId, async () => {
      await personal.retireMoved(home);
      await finishHandoff();
    });
    // Not throttled: the list read before the move still names this Mac.
    await accountDirectoryRefresh.refreshNow("app-focus").catch(() => undefined);
    const now = listedOpensteer?.activeHostInstanceId !== home.hostInstanceId;
    switchNotice.done(
      home.deploymentId,
      (now && listedOpensteer?.mainComputer?.name) || null,
      home.hostInstanceId,
    );
  };
  /** A Change made this Mac the main computer of an Opensteer it was a device of. */
  const settleDeviceBecameMain = async () => {
    // Until a move here finishes, it may still stop and leave this Mac the device it was.
    if (mainComputerMove.active) return;
    const manifest = await personalFiles.load();
    if (manifest) await localRunner.becameMain(manifest.deploymentId, manifest.runnerId);
  };
  // A move here may also be asked for on a phone, while nobody is at this computer. The refresh's own
  // cooldown keeps this to one read in five minutes.
  setInterval(
    () => void accountDirectoryRefresh.request("app-focus").catch(() => undefined),
    60_000,
  ).unref();
  onPersonalSuperseded = (home) => {
    void retireMovedHome(home).catch((error: unknown) =>
      reportNonFatal("desktop.main-computer.retire-failed", error),
    );
  };
  observeMainComputers = (facts) => {
    const listed = listedOf(facts[0]);
    listedOpensteer = listed;
    mainComputerMove.observe(listed);
    // A Mac that was off while Opensteer moved learns it here: the account pins another Host
    // for this Mac's own Opensteer. Its Host is not asked: it may not be running.
    if (!listed || listed.epoch < 2 || mainComputerMove.active) return;
    void (async () => {
      const manifest = await personalFiles.load().catch(() => null);
      if (
        !manifest ||
        manifest.deploymentId !== listed.deploymentId ||
        manifest.hostInstanceId === listed.activeHostInstanceId
      )
        return;
      await retireMovedHome({
        deploymentId: manifest.deploymentId,
        hostInstanceId: manifest.hostInstanceId,
      });
    })().catch((error: unknown) => reportNonFatal("desktop.main-computer.retire-failed", error));
  };
  /** A Start new the Account wanted a recent sign-in for goes again, by itself, after one. */
  const withRecentSignIn = async <T>(
    deploymentId: string,
    operation: () => Promise<T>,
    fromKept?: boolean,
  ) => {
    try {
      return await operation();
    } catch (error) {
      if (classifyAccountFailure(error) !== "sign-in") throw error;
      await nativeAuth.beginAccountReauthorization();
      mainComputerMove.afterSignIn(deploymentId, fromKept);
      return null;
    }
  };
  const access = new DeploymentAccessService({
    moves: {
      startNewOffer: () => {
        const offer = mainComputerMove.startNewOffer();
        return offer
          ? { ...offer, deploymentId: DeploymentIdSchema.parse(offer.deploymentId) }
          : null;
      },
      move: () => {
        const view = mainComputerMove.view();
        return view
          ? {
              kind: "change",
              step: view.step,
              until: null,
              problem: view.problem,
              neededBytes: view.neededBytes,
            }
          : null;
      },
      notice: () => {
        const notice = mainComputerMove.notice();
        return notice
          ? {
              kind: notice.kind,
              computerName: null,
              until: "until" in notice ? notice.until : null,
            }
          : null;
      },
      subscribe: (listener) => mainComputerMove.subscribe(listener),
      suspend: () => mainComputerMove.suspend(),
    },
    account: {
      available: loaded.config.accountUrl !== null,
      portalOrigin: loaded.config.portalUrl?.origin ?? null,
      beginReauthorization: () => nativeAuth.beginAccountReauthorization(),
      beginSignIn: (provider) => nativeAuth.beginAccountSignIn(provider ? { provider } : undefined),
      signInUrl: () => nativeAuth.accountSignInUrl(),
      reopenSignIn: () => nativeAuth.reopenAccountSignIn(),
      currentState: () => nativeAuth.state(),
      signOut: () => nativeAuth.signOutAccount(),
      credentialRetained: () => nativeAuth.accountCredentialRetained,
      subscribe: (listener) => nativeAuth.subscribe(listener),
    },
    catalog: {
      read: readAccessCatalog,
      select: async (deploymentId) => {
        await hostTransport.select({ deploymentId });
        return readAccessCatalog();
      },
      subscribe: (listener) => hostTransport.subscribe(listener),
    },
    devices: {
      joinedDeploymentIds: () => localRunner.joinedDeploymentIds(),
      subscribe: (listener) => localRunner.subscribe(listener),
    },
    direct: {
      addRoute: async (input) => {
        await directRoutes.add(input);
        await hostTransport.setRoute({ deploymentId: input.deploymentId, origin: input.origin });
        return readAccessCatalog();
      },
      connect: async (input) => {
        await privateConnections.connect(input);
        await nativeAuth.reconcileCatalog();
        return readAccessCatalog();
      },
    },
    directory: {
      syncAccountDeployments: async (mode, trigger) => {
        if (mode === "required") {
          await accountDirectoryRefresh.refreshNow(
            trigger === "startup" || trigger === "account-change" ? "account-state" : "renderer",
          );
          return {
            changed: true,
            destination: lastDirectoryDestination,
            owned: lastDirectoryOwned,
            unavailable: lastDirectoryUnavailable,
          };
        }
        const outcome = await accountDirectoryRefresh.request(
          trigger === "wake" ? "system-resume" : "app-focus",
        );
        return {
          changed: outcome === "refreshed",
          destination: lastDirectoryDestination,
          owned: lastDirectoryOwned,
          unavailable: lastDirectoryUnavailable,
        };
      },
    },
    company: companyAttach,
    hostSession: companyAttach.guard({
      abandonAuthorization: (deploymentId) => hostSessions.abandonAuthorization(deploymentId),
      closeCurrent: async () => hostTransport.closeAllConnections(),
      establish: (deploymentId, interactive) => hostSessions.establish(deploymentId, interactive),
      subscribe: (listener) => hostSessions.subscribe(listener),
    }),
    // This computer as the account's main computer: the one reconciler that links it and lets the
    // person's other devices reach it, and Sign out stopping it. Remote access is no longer a
    // switch anyone sets; the reconciler asks for it whenever it is not on, which is also how an
    // "off" or a private network an earlier app stored becomes "on" (turning on rewrites it).
    mainComputer: {
      localHome: async () => {
        const manifest = await personalFiles.load();
        return manifest ? { deploymentId: manifest.deploymentId, name: manifest.name } : null;
      },
      log: reportNonFatal,
      marks: mainComputerMarks,
      park: () => personal.park(),
      reach: async () => {
        const runtime = await personal.current();
        if (!runtime) throw new Error("Opensteer isn’t running on this computer yet.");
        return (await personalRemoteHost.status(runtime)).mode;
      },
      releaseLease: async () => {
        const runtime = await personal.current();
        if (runtime) await personalRemoteHost.releaseMainComputerLease(runtime);
      },
      // The person signed in on this computer, so reaching it from their other devices is their
      // request: sent to its Host as Settings sends it, then carried out by this app's own
      // executor, the one path the Host accepts a widening change through (AD10).
      turnOnReach: async () => {
        const runtime = await personal.current();
        if (!runtime) throw new Error("Opensteer isn’t running on this computer yet.");
        const operation = await personalRemoteHost.requestReach(runtime, randomUUID());
        const result = await remoteAdministrationExecutor.settled(operation.id, 2 * 60_000);
        if (result.state === "failed")
          throw new Error(result.detail ?? "Opensteer couldn’t connect this computer.");
      },
    },
    personal: {
      start: (input) => personal.start(input),
      // Read through, not copied: a status captured at wiring time would be
      // the supervisor's answer from before this app finished starting.
      get status() {
        return personal.status;
      },
      subscribe: (listener) => personal.subscribe(listener),
    },
    personalAccount: {
      link: () => personalAccount.link(),
      resetJournal: () => personalAccount.resetLinkJournal(),
      status: () => personalAccount.status(),
      subscribe: (listener) => personalAccount.subscribe(listener),
      unlink: () => personalAccount.unlink(),
    },
    places: {
      online: () => net.isOnline(),
      probe: (deploymentId, signal) => deploymentProbe.probe(deploymentId, signal),
    },
    askKeychainAgain: keychainAnswered
      ? null
      : async () => {
          // Another Home's agents may work here without the keychain: what stops them asks first.
          const working = Object.values(localActivity()).some(Boolean);
          const work = working ? quitCompletelyConfirmation(await activity.snapshot()) : null;
          if (work && !(await confirmQuit(work, shutdown.signal))) return;
          // A person asked, so it comes back in sight even where this one was opened hidden.
          app.relaunch({
            args: process.argv
              .slice(1)
              .filter((argument) => argument !== hiddenDesktopLaunchArgument),
          });
          shutdown.request("ask-keychain-again");
        },
    signOutIntent,
  });
  const handoffFailed = (error: unknown) =>
    reportNonFatal("desktop.main-computer.handoff-failed", error);
  const pending = await personalShelf?.pendingHandoff().catch(handoffFailed);
  if (pending) {
    // Every client of the Home can open a session at startup. Wait for the stale
    // one to be cleared, leaving the copy itself to run while the window opens.
    const cleared = Promise.withResolvers<void>();
    const done = access
      .handoff(pending.deploymentId, () => finishHandoff(cleared.resolve))
      .catch(handoffFailed);
    await Promise.race([cleared.promise, done]);
  }
  await access.initialize({ awaitStartupRefresh: false });
  shutdown.signal.throwIfAborted();
  // Kick off Personal stack boot immediately after local catalog initialization
  // rather than waiting on external account directory refresh, Chrome native host
  // registration, or UI panel construction.
  // Sign out on the main computer leaves this Mac's Opensteer stopped until its account signs
  // in again (the reconciler starts it then), and one replaced by the account's Opensteer on
  // another computer never starts again. Marks that can't be read leave it stopped too: an
  // account signing in starts it, and its Host then says whose it is. Everything else (no
  // marks file at all, as on a Mac from before marks) starts as it always did.
  void (async () => {
    const [manifest, marks] = await Promise.all([
      personalFiles.load().catch(() => null),
      mainComputerMarks.read().catch((): StoredMainComputerMarks => "unreadable"),
    ]);
    if (!resumesAtLaunch(manifest?.deploymentId ?? null, marks)) return;
    await personal.resumeIfConfigured();
  })().catch((error) => reportNonFatal("desktop.personal.resume-failed", error));
  nativeAuth.subscribe((state) => {
    if (state.account.status === "signed-in") mainComputerMove.signedIn();
    else if (!state.account.identity) mainComputerMove.observe(null);
  });
  void mainComputerMove
    .resume()
    .catch((error: unknown) => reportNonFatal("desktop.main-computer-move.resume-failed", error))
    .then(() => settleDeviceBecameMain())
    .catch((error: unknown) =>
      reportNonFatal("desktop.main-computer-move.device-settle-failed", error),
    );
  if (
    chromeNativeHostSupported(process.platform) &&
    loaded.config.mode !== "test" &&
    loaded.config.trial === null
  ) {
    const rawChromeNativeHelper = bundledChromeNativeHostPath({
      developmentRoot: path.resolve(import.meta.dirname, "..", "..", ".."),
      packaged: app.isPackaged,
      resourcesPath: resourcesDirectory,
    });
    const usableHelper = rawChromeNativeHelper
      ? await verifyChromeNativeHostExecutable(rawChromeNativeHelper).catch((error: unknown) => {
          reportNonFatal("desktop.chrome-native-host.helper-unusable", error);
          return null;
        })
      : null;
    // An installed app without a usable helper leaves Chrome nothing to start: take back the
    // manifests an earlier launch wrote, rather than leave them naming a missing helper.
    if (!usableHelper && app.isPackaged) {
      await removeChromeNativeMessagingManifests().catch((error: unknown) =>
        reportNonFatal("desktop.chrome-native-host.manifest-remove-failed", error),
      );
    }
    if (usableHelper) {
      const helperPath = usableHelper;
      try {
        await registerChromeNativeMessagingManifests({ helperPath }).catch((error: unknown) =>
          reportNonFatal("desktop.chrome-native-host.manifest-failed", error),
        );
        const chromeNativeServer = new ChromeNativeHostServer({
          helperPath,
          log: reportEvent,
          onConnect: createChromeNativeConnectHandler({
            bindDeviceSession: async (deploymentId) => {
              await localRunner.bindDeviceSession(deploymentId);
            },
            computerName: () => computerName(),
            isSignedIn: async () => (await nativeAuth.state()).account.status === "signed-in",
            sources: async (deploymentId) =>
              hostApiData(await ownerHost(deploymentId)["browser.sources.get"]({})).sources,
            pair: async ({ deploymentId, idempotencyKey, replaceSourceId }) => {
              const output = hostApiData(
                await ownerHost(deploymentId)["commands.dispatch"]({
                  idempotencyKey,
                  type: "browser.source.pair",
                  ...(replaceSourceId ? { replaceSourceId } : {}),
                }),
              );
              if (output.type !== "browser.source.pair") {
                throw new Error("Unexpected browser.source.pair output.");
              }
              return output.pairing;
            },
            resolveLocalTarget: async () => {
              const snapshot = access.snapshot();
              if (
                snapshot.mainComputer?.here === "main" &&
                personal.status.state === "ready" &&
                personal.status.deploymentId !== null
              ) {
                const manifest = await personalFiles.load();
                if (manifest && manifest.deploymentId === personal.status.deploymentId) {
                  return {
                    deploymentId: DeploymentIdSchema.parse(manifest.deploymentId),
                    place: "main" as const,
                  };
                }
              }
              const joined = await localRunner.joinedDeploymentIds();
              const catalogIds = new Set(snapshot.deployments.map((deployment) => deployment.id));
              const candidates = [
                ...(snapshot.selectedDeploymentId ? [snapshot.selectedDeploymentId] : []),
                ...joined,
              ];
              for (const candidate of candidates) {
                const parsedId = DeploymentIdSchema.safeParse(candidate);
                if (!parsedId.success) continue;
                const deploymentId = parsedId.data;
                if (!joined.has(deploymentId) || !catalogIds.has(deploymentId)) continue;
                const runnerStatus = await localRunner.status(deploymentId);
                if (runnerStatus.runner.enrolled && runnerStatus.runner.runnerId) {
                  return { deploymentId, place: "device" as const };
                }
              }
              return null;
            },
          }),
          socketPath: chromeNativeHostSocketPath(loaded.config.dataDirectory),
        });
        await chromeNativeServer.start();
        shutdown.add({
          component: "chrome-native-host",
          step: "stop",
          order: 25,
          timeoutMs: 2_000,
          stop: () => chromeNativeServer.close(),
        });
      } catch (error) {
        reportNonFatal("desktop.chrome-native-host.start-failed", error);
      }
    }
  }
  const ownFullDiskAccess = () =>
    probeFullDiskAccess(loaded.config.localExecution.nativeFsHelperBinary);
  const asksHowMuch = process.platform === "darwin" && macAsksHowMuch(process.getSystemVersion());
  const devicePermissions = new DevicePermissions({
    announce: () => computerUse.announceGrantsChanged(),
    computerUse: {
      ask: () => computerUse.permissions(),
      off: () => computerUse.offReason(),
      read: () => computerUse.readinessPermissions({ deadline: Date.now() + 10_000 }),
      request: (pane) => computerUse.requestPermissions(pane),
    },
    asksHowMuch,
    fullDiskAccess: ownFullDiskAccess,
    platform: process.platform,
    pluginApps,
  });
  if (process.platform === "darwin")
    onSystemSettingsShown(systemPreferences, () => devicePermissions.inSystemSettings());
  const permissionGuideWindow = new PermissionGuideWindow({
    onClosed: () => permissionGuide.close(),
    returnToSettings: () => void shell.openPath("/System/Applications/System Settings.app"),
    screen,
    systemPreferences,
    webPreferences: panelWebPreferences,
    windowFactory: (options) => new BrowserWindow(options),
  });
  const helperApp = (file: string) => ({ file, name: path.basename(file, ".app") });
  const permissionGuide: PermissionGuide = new PermissionGuide({
    app: async (permission, plugin) => {
      if (plugin !== null) {
        const file = await pluginApps.bundlePath(plugin);
        if (!file) throw new Error("The plugin's app is not on this Mac.");
        return helperApp(file);
      }
      return permission === "full-disk-access"
        ? { file: path.resolve(process.execPath, "..", "..", ".."), name: app.getName() }
        : helperApp(computerUseHelperAppPath());
    },
    asksHowMuch,
    finished: () => {
      mainProcess.focus();
      app.focus({ steal: true });
    },
    icon: async (file) => {
      for (const size of [128, 64]) {
        const icon = await nativeImage.createThumbnailFromPath(file, { height: size, width: size });
        if (icon.isEmpty()) return null;
        const encoded = icon.toPNG().toString("base64");
        if (encoded.length <= computerUseIconMaxBase64Length) return encoded;
      }
      return null;
    },
    log: (event, fields) => reportEvent(event, fields),
    openSettings: (permission) =>
      shell.openExternal(macPermissionSettingsUrl(permission), { activate: true }),
    permissions: devicePermissions,
    watch: watchSystemSettings,
    window: permissionGuideWindow,
  });
  const loginSession = new DesktopLoginSession(powerMonitor, process.platform);
  const detachLoginSession = integrationAuthorizations.useLoginSession(loginSession);
  let workspaceContents: Electron.WebContents | null = null;
  let activateNotificationTarget: (
    target: import("@opensteer/protocol/desktop").DesktopNotificationTarget,
  ) => Promise<void> = async () => undefined;
  const notificationPreferences = new DesktopNotificationPreferences(
    path.join(loaded.config.dataDirectory, "notification-preferences.json"),
  );
  await notificationPreferences.load();
  notificationsOn = (deploymentId) =>
    notificationPreferences.isEnabled(DeploymentIdSchema.parse(deploymentId));
  const notificationPresenter = new DesktopNotificationPresenter({
    onActivate: (target) => activateNotificationTarget(target),
  });
  const desktopNotifications = new DesktopNotificationService({
    reverifyHome: deploymentProbe.reverifyHome,
    deployments: () =>
      access.snapshot().deployments.map((deployment) => ({
        deploymentId: DeploymentIdSchema.parse(deployment.id),
        currentApiVersion: deployment.currentApiVersion,
        // Skip Homes known to be signed out, awaiting auth, lacking remote
        // access, offline, or a local Personal Home whose Host has not started yet
        // (personal.subscribe triggers sync the moment it transitions to ready).
        signedOut:
          deployment.status === "needs-sign-in" ||
          deployment.status === "authorizing" ||
          deployment.status === "needs-remote-access" ||
          deployment.statusInfo.status === "offline" ||
          (deployment.onThisComputer && personal.status.state !== "ready"),
      })),
    selectedDeploymentId: () => {
      const selected = access.snapshot().selectedDeploymentId;
      return selected ? DeploymentIdSchema.parse(selected) : null;
    },
    isEnabled: (deploymentId) => notificationPreferences.isEnabled(deploymentId),
    localDeviceId: (deploymentId) => localRunner.runnerIdFor(deploymentId),
    presenter: notificationPresenter,
    transport: hostTransport,
    log: reportEvent,
  });
  /** Only older Hosts ask the desktop for Home presence proofs. */
  const touchId = platformTouchId(systemPreferences, process.platform);
  const presencePrompt = macPresencePrompt(touchId);
  /**
   * The Home's "Confirm it's you": Touch ID, or, on a Mac without it, a fresh sign-in to the
   * person's Opensteer account, after which the Home this Mac runs reads the window's session as
   * signed in moments ago. A sign-in left unfinished for five minutes is a cancel.
   */
  const homePresencePrompt = macHomePresencePrompt(touchId, presencePrompt, async (ask) => {
    if (
      personal.status.state !== "ready" ||
      personal.status.deploymentId !== ask.deploymentId ||
      (await nativeAuth.state()).account.status !== "signed-in"
    )
      return "unavailable";
    let expire: NodeJS.Timeout | undefined;
    const signedIn = await Promise.race([
      nativeAuth.reverifyAccount(),
      new Promise<false>((resolve) => {
        expire = setTimeout(() => resolve(false), 5 * 60_000);
      }),
    ]).finally(() => clearTimeout(expire));
    if (!signedIn) return "cancelled";
    return (await personal.markOwnerSessionPresent(ask.deploymentId, ask.sessionId))
      ? "signed-in"
      : "unavailable";
  });
  /** One Touch ID covers the next few changes to the same device (`presence-window.ts`). */
  const presenceWindow = new PresenceWindow();
  shutPresenceWindowOn(presenceWindow, { power: powerMonitor, access, quit: shutdown.signal });
  const personalDataReset = desktopPersonalDataReset({
    personal,
    eraseTarget: () => access.eraseTarget(),
    quiesce: async () => {
      access.dispose();
      detachAccountDirectoryRefresh();
      nativeAuth.dispose();
      for (const sessions of sessionOwners) sessions.dispose();
      hostTransport.dispose();
      await resetWrites.quiesce();
    },
    clearSession: async (deploymentId) => {
      await hostNetwork
        .clearDeploymentSession(deploymentId)
        .catch((error: unknown) => reportNonFatal("desktop.personal.reset-session-failed", error));
    },
    restart: () => {
      app.relaunch();
      shutdown.request("start-fresh");
    },
  });
  const detachEraseIdentity = access.subscribe(() => personalDataReset.identityChanged());
  const cloudComputersBase = new AccountCloudComputerClient({
    transport: loaded.config.accountUrl ? accountDirectory : null,
  });
  const nudgedWaitingCloudComputers = new Set<string>();
  const pointSettings = new DesktopPointSettings({
    available: process.platform === "darwin" && computerUse.supported,
    filePath: path.join(loaded.config.dataDirectory, "point-settings.json"),
    shortcutRegistrar: globalShortcut,
    signal: shutdown.signal,
    pick: () => void point.pick(),
    clear: () => point.clear(),
  });
  const point: DesktopPoint = new DesktopPoint({
    settings: pointSettings,
    computer: computerUse,
    home: () => access.snapshot().selectedDeploymentId ?? null,
    admits: admitsHomeUi,
    locked: () => shutdown.requested || localVisibility.screenLock.isLocked(),
    prepare: () => mainProcess.prepareWindow(),
    show: () => mainProcess.focus(),
    workspaceFocused: () => Boolean(appWindow && !appWindow.isDestroyed() && appWindow.isFocused()),
    turnOnScreenRecording: () => permissionGuide.turnOn(["screen-recording"]),
  });
  const detachPointMenu = pointSettings.subscribe((state) =>
    syncPointMenu(Menu.getApplicationMenu(), state),
  );
  const detachPointLock = localVisibility.screenLock.subscribe((locked) => {
    if (locked) point.clear();
  });
  let pointHome = access.snapshot().selectedDeploymentId;
  const detachPointHome = access.subscribe((snapshot) => {
    if (snapshot.selectedDeploymentId !== pointHome) {
      pointHome = snapshot.selectedDeploymentId;
      point.clear();
    }
  });
  shutdown.signal.addEventListener(
    "abort",
    () => {
      detachPointMenu();
      detachPointLock();
      detachPointHome();
      point.clear();
    },
    { once: true },
  );
  const unregisterBridge = registerDesktopBridge({
    reverifyHome: deploymentProbe.reverifyHome,
    pointSettings,
    pointSubscription: (sender, input) => point.subscribe(sender, input),
    updates: {
      state: () => updater.state(),
      subscribe: (listener) => updater.subscribe(listener),
      setChannel: (channel) => updater.setChannel(channel),
      update: (mode) => runLocalUpdate(mode),
    },
    telemetry: {
      state: () => telemetry.state(),
      subscribe: (listener) => telemetry.subscribe(listener),
      setEnabled: (enabled) => telemetry.setEnabled(enabled),
      acknowledgeNotice: () => telemetry.acknowledgeNotice(),
      record: (payload) => telemetry.record(payload),
    },
    webLinks,
    cloudComputers: {
      act: (input) => cloudComputersBase.act(input),
      read: async () => {
        const result = await cloudComputersBase.read();
        if (result.ok) {
          const runtime = await personal.current().catch(() => null);
          if (runtime) {
            const waiting = result.data.computers.find(
              (computer) =>
                computer.status === "waiting-for-opensteer" &&
                computer.adoptsDeploymentId === runtime.discovery.deploymentId,
            );
            if (waiting && !nudgedWaitingCloudComputers.has(waiting.id)) {
              nudgedWaitingCloudComputers.add(waiting.id);
              void personalRemoteHost.renewMainComputerLease(runtime).catch(() => undefined);
            }
          }
        }
        return result;
      },
    },
    personalDataReset,
    presencePrompt: homePresencePrompt,
    presenceWindow,
    mainComputerMoves: {
      startNewHere: async (deploymentId, fromKept) => {
        const answer = await withRecentSignIn(
          deploymentId,
          async () =>
            fromKept
              ? await mainComputerMove.reclaim(deploymentId)
              : await mainComputerMove.startNew(deploymentId),
          fromKept,
        );
        if (answer?.status === "lease-active")
          return { outcome: "lease-active", leaseEndsAt: answer.leaseEndsAt };
        if (answer?.status === "abandoned") await accountDirectoryRefresh.refreshNow("renderer");
        return { outcome: "started" };
      },
      retryMoveHere: () => mainComputerMove.retryDownload(),
      cancelMoveHere: () => mainComputerMove.cancel(),
      dismissNotice: () => mainComputerMove.dismissNotice(),
    },
    integrationAuthorizations,
    mcpAuthorizationLinks,
    isWorkspaceContents: (sender) => sender === workspaceContents,
    openStandardUi: (pathname) => desktopHomeUi.openStandard(pathname),
    interfaceWindow: desktopHomeUi,
    homeUi: {
      admits: (origin) => desktopHomeUi.admits(origin),
      booted: (origin, documentToken) =>
        desktopHomeUi.booted(origin, {
          documentId: desktopHomeUi.documentId(),
          ...(documentToken ? { documentToken } : {}),
        }),
    },
    passkeys,
    localVisibility,
    access,
    iphone: { service: iphone, setup: iphoneSetup },
    agentPhone: {
      adb: phoneAdb,
      chooseUsbDevice: (input, frame) => usbDevices.choose(input, frame),
      readArtifact: () =>
        readBundledAgentPhoneArtifact(
          bundledAgentPhoneDirectory({
            developmentRoot: path.resolve(import.meta.dirname, "..", "..", ".."),
            packaged: app.isPackaged,
            resourcesPath: process.resourcesPath,
          }),
        ),
    },
    bridgeToken,
    accountLinkCourier: accountDirectory,
    permissions: {
      read: () => devicePermissions.read(),
      subscribe: (listener) => devicePermissions.subscribe(listener),
      turnOn: async (permissions, plugin) => {
        if (process.platform === "darwin") {
          await permissionGuide.turnOn(permissions, plugin ?? null);
          return;
        }
        // Linux asks through the desktop's own portal; Windows has nothing to turn on.
        for (const permission of permissions)
          if (permission === "accessibility" || permission === "screen-recording")
            await devicePermissions.request(permission);
      },
      guide: {
        close: () => permissionGuide.close(),
        current: () => permissionGuide.current(),
        dragIcon: (file) => app.getFileIcon(file, { size: "normal" }),
        dragItem: () => {
          permissionGuideWindow.dragged();
          return permissionGuide.dragItem();
        },
        shows: (contents) => permissionGuideWindow.shows(contents),
        fit: (height) => permissionGuideWindow.fit(height),
        subscribe: (listener) => permissionGuide.subscribe(listener),
      },
    },
    computerUse: {
      onActivationError: (error) => reportNonFatal("desktop.computer-use.activation-failed", error),
      checkLocalComputerViewTarget: (deploymentId, machineId) =>
        (personal.status.deploymentId === deploymentId
          ? personal
          : localRunner
        ).checkComputerUseRunnerTarget(deploymentId, machineId),
      useComputerViewOnThisMac: (input) => {
        telemetry.record({ name: "feature_used", properties: { feature: "computer_use" } });
        return computerUse.useComputerViewOnThisMac(input);
      },
      setupApps: (input) => computerUse.setupApps(input),
      lockedUseStatus: () => computerUse.lockedUseStatus(),
      setLockedUse: (enabled) => computerUse.setLockedUse(enabled),
    },
    browserPresentation,
    setBrowserOrigin: (windowId, id, origin) => {
      passkeys.cancelHostedFrame(windowId, id);
      videoPower.setOrigin(windowId, id, origin);
    },
    setBrowserScreenAwake: (windowId, id, on) => videoPower.set(windowId, id, on),
    deploymentUpdates: deploymentUpdatesFor,
    hostTransport,
    log: reportEvent,
    ipcMain,
    downloads,
    dictation,
    passwords: {
      open: () => {
        telemetry.record({ name: "feature_used", properties: { feature: "passwords" } });
        return passwords.open();
      },
      status: () => passwords.status(),
      subscribe: (listener) => passwords.onStatusChanged(listener),
    },
    notifications: {
      openSettings: async () => {
        if (process.platform !== "darwin") return;
        await shell.openExternal(
          `x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=${encodeURIComponent(loaded.config.release.id)}`,
          { activate: true },
        );
      },
      presenter: notificationPresenter,
      activate: (target) => activateNotificationTarget(target),
      setPreference: async (deploymentId, enabled) => {
        await notificationPreferences.setEnabled(deploymentId, enabled);
        desktopNotifications.sync();
      },
    },
    tailscale: {
      share: () => personalRemote.shareOverTailscale(),
      status: () => personalRemote.tailscaleStatus(),
    },
    portal: {
      openAuthorization,
      listInstalledBrowsers: () => listInstalledChromiumBrowsers(),
      openExternal: async (url, browser) => {
        if (browser) {
          await openUrlInChromiumBrowser(url, browser);
          return;
        }
        await shell.openExternal(url, { activate: true });
      },
      openInChrome: (url) => openInChrome(url),
      pickFolder: async () => {
        const chosen = await dialog.showOpenDialog({
          properties: ["openDirectory", "createDirectory"],
        });
        return chosen.canceled ? null : (chosen.filePaths[0] ?? null);
      },
    },
    runner: localRunner,
  });
  // Resolves once the initial Home-UI system-gate evaluation completes so the first
  // window entry URL knows both the cached build and whether Standard UI is required.
  let firstHomeUiSystemCheck: Promise<void> = Promise.resolve();
  const mainWindows = new ElectronWindowFactory(loaded.config, {
    openPanel: (sender, details) => point.openPanel(sender, details),
    log: reportEvent,
    policy: appOriginPolicy,
    entry: {
      url: async () => {
        await firstHomeUiSystemCheck;
        return desktopHomeUi.entryUrl();
      },
      failed: (url, error) => desktopHomeUi.entryFailed(url, error),
    },
    onCreated: (window) => {
      const contents = window.webContents;
      videoPower.attach(window);
      workspaceContents = contents;
      appWindow = window;
      sendHeldTabClose(contents);
      // Chromium treats `loadURL` to an identical URL with a `#fragment` as a
      // same-document scroll instead of a full navigation, which would skip
      // reloading when switching custom builds on a hashed route.
      const reloadContents = (): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            contents.off("did-finish-load", onFinish);
            contents.off("did-fail-load", onFail);
            contents.off("destroyed", onDestroyed);
          };
          const onFinish = () => {
            cleanup();
            resolve();
          };
          const onFail = (
            _event: Electron.Event,
            errorCode: number,
            errorDescription: string,
            _validatedURL: string,
            isMainFrame: boolean,
          ) => {
            if (!isMainFrame) return;
            cleanup();
            reject(new Error(`ERR_FAILED (${errorCode}): ${errorDescription}`));
          };
          const onDestroyed = () => {
            cleanup();
            reject(new Error("WebContents destroyed before reload finished."));
          };
          contents.on("did-finish-load", onFinish);
          contents.on("did-fail-load", onFail);
          contents.once("destroyed", onDestroyed);
          contents.reload();
        });
      const homeUiWindow = {
        async retryRenderer() {
          const { response } = await dialog.showMessageBox(window, {
            type: "warning",
            message: "The Opensteer window keeps stopping.",
            buttons: ["Try Again", "Close Window"],
            cancelId: 1,
          });
          if (response === 1 && !window.isDestroyed()) window.close();
          return response === 0 && !shutdown.requested;
        },
        visible: windowVisible,
        url: () => contents.getURL(),
        load: (url: string) =>
          url === contents.getURL() && url.includes("#") ? reloadContents() : contents.loadURL(url),
      };
      desktopHomeUi.setWindow(homeUiWindow);
      contents.once("destroyed", () => desktopHomeUi.releaseWindow(homeUiWindow));
      for (const event of ["show", "hide", "minimize", "restore"] as const)
        window.on(event as "show", () => {
          background?.windowVisibility(windowVisible());
          if (!windowVisible()) {
            backgroundUpdate?.evaluate();
            void desktopHomeUi
              .hidden()
              .catch((error) => reportNonFatal("desktop.home-ui.hidden", error));
          }
        });
      window.once("closed", () => {
        if (appWindow === window) {
          appWindow = null;
        }
        background?.windowVisibility(false);
        backgroundUpdate?.evaluate();
        desktopNotifications.setWindowOpen(false);
      });
      let detachMcpAuthorization = () => {};
      let detachCompany = () => {};
      contents.on("did-finish-load", () => {
        detachCompany();
        detachCompany = companyLinks.attach((server) => {
          const page = contents.isDestroyed()
            ? null
            : admittedDesktopUi(contents.getURL(), admitsHomeUi);
          if (!page) return;
          companyLinks.clear();
          // Signed out or in setup, the app opens at this address once it is ready.
          const route = companyJoinPath(server);
          void (
            page.kind === "home"
              ? desktopHomeUi.openStandard(route)
              : contents.executeJavaScript(appRouteScript(route))
          ).catch((error: unknown) => reportNonFatal("desktop.company-link", error));
        });
        detachMcpAuthorization();
        detachMcpAuthorization = mcpAuthorizationLinks.attach((target) => {
          if (contents.isDestroyed()) return;
          const caller = admittedDesktopUi(contents.getURL(), admitsHomeUi);
          // The pending link is delivered again when Standard finishes loading.
          if (caller?.kind === "home")
            void desktopHomeUi
              .openStandard("/")
              .catch((error) => reportNonFatal("desktop.home-ui.consent", error));
          else if (caller?.kind === "stock")
            contents.send(desktopBridgeChannels.mcpAuthorization, target);
        });
      });
      contents.once("destroyed", () => {
        point.documentEnded(contents);
        if (workspaceContents === contents) {
          workspaceContents = null;
        }
        detachMcpAuthorization();
        detachCompany();
      });
      // Electron never tells main's Host route its page went away, so neither does the page's
      // cancel; what that page asked for ends with it. The bundled app runs in this one window,
      // and `did-navigate` is a committed main-frame document, never a blocked navigation.
      const abandonHostRequests = () => hostTransport.cancelForwardedRequests();
      window.webContents.on("did-navigate", (_event, url) => {
        point.documentEnded(contents);
        abandonHostRequests();
        desktopHomeUi.committed(url);
      });
      contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
        if (mainFrame)
          void desktopHomeUi
            .navigatedInPage(url)
            .catch((error: unknown) => reportNonFatal("desktop.home-ui.navigation-failed", error));
      });
      window.webContents.on(
        "did-fail-load",
        (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
          // ERR_ABORTED (-3) is an expected cancellation on switch or reload.
          if (!isMainFrame || errorCode === -3 || shutdown.requested) return;
          void desktopHomeUi
            .rendererFailed(
              validatedURL || contents.getURL(),
              new Error(`did-fail-load (${errorCode}): ${errorDescription}`),
            )
            .catch((error: unknown) => reportNonFatal("desktop.home-ui.fallback-failed", error));
        },
      );
      window.webContents.on("preload-error", (_event, _preloadPath, error) => {
        if (shutdown.requested) return;
        void desktopHomeUi
          .rendererFailed(contents.getURL(), error)
          .catch((fallback: unknown) =>
            reportNonFatal("desktop.home-ui.fallback-failed", fallback),
          );
      });
      window.webContents.on("render-process-gone", (_event, details) => {
        point.documentEnded(contents);
        abandonHostRequests();
        if (!shutdown.requested && details.reason !== "clean-exit") {
          telemetry.record({
            name: "runtime_error",
            properties: { component: "renderer", code: "render_process_gone" },
          });
          void desktopHomeUi
            .rendererFailed(
              contents.getURL(),
              new Error(`render-process-gone: ${details.reason}`),
              details.reason,
            )
            .catch((fallback: unknown) =>
              reportNonFatal("desktop.home-ui.fallback-failed", fallback),
            );
        }
      });
      window.webContents.once("destroyed", abandonHostRequests);
      browserPresentation.attachWindow(window);
      passkeys.attachWindow(window);
      window.on("focus", () => {
        if (shutdown.requested) return;
        access.networkChanged();
        devicePermissions.refresh();
        void desktopHomeUi
          .focus()
          .catch((error: unknown) => reportNonFatal("desktop.home-ui.focus-failed", error));
      });
    },
    bridgeToken,
    preloadPath,
    quit: () => quitRouting.actions.hide(),
  });
  shutdown.setUpdateRecovery(() => {
    updater.recordInstallFailed();
    app.relaunch();
  });
  const requestInstall = updateInstallRequest({
    updater,
    shutdown,
    macInstall,
    windowVisible,
    destroyWindows: () => {
      for (const window of BaseWindow.getAllWindows()) window.destroy();
    },
    hiddenRelaunchPath,
    reportNonFatal,
  });
  desktopUpdateExecutor = new DesktopUpdateExecutor({
    supervisor: desktopSupervisor,
    updater,
    install: () => requestInstall(),
  });
  const installWithTelemetry = () => {
    telemetry.record({
      name: "update_event",
      properties: { action: "restart_requested", channel: updater.state().channel },
    });
    return requestInstall();
  };
  const updateFollower = new DesktopUpdateFollower({
    updater,
    access,
    localRunner,
    powerMonitor,
    deploymentUpdatesFor,
    onInstallChange: () => backgroundUpdate?.evaluate(),
    record: { initial: followRecord.record, save: followRecord.save },
    log: reportEvent,
  });
  const runLocalUpdate = async (mode: DesktopUpdateMode) => {
    if (mode === "check") await updateFollower.refresh();
    return updater.update(mode, installWithTelemetry);
  };
  const restartFromMenu = () => {
    void runLocalUpdate("install").catch(() => reportEvent("desktop.update.restart-refused", {}));
  };
  const checkForUpdates = async () => {
    const state = await runLocalUpdate("check");
    const name = app.getName();
    if (state.status === "available") {
      const version = state.availableVersion ? ` ${state.availableVersion}` : "";
      const { response } = await dialog.showMessageBox({
        type: "info",
        message: "Update available",
        detail: `${name}${version} is available.`,
        buttons: ["Download and Restart", "Download", "Later"],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 0) {
        void mainProcess.activate().catch(() => undefined);
        void runLocalUpdate("install").catch(() =>
          reportEvent("desktop.update.restart-refused", {}),
        );
      } else if (response === 1) {
        void mainProcess.activate().catch(() => undefined);
        void runLocalUpdate("stage").catch(() =>
          reportEvent("desktop.update.download-refused", {}),
        );
      }
      return;
    }
    if (state.status === "downloaded") {
      const version = state.availableVersion ? ` ${state.availableVersion}` : "";
      const { response } = await dialog.showMessageBox({
        type: "info",
        message: "Update ready to install",
        detail: `${name}${version} has been downloaded.`,
        buttons: ["Restart to Update", "Later"],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0) restartFromMenu();
      return;
    }
    const follows = state.follows;
    const result =
      follows && state.status !== "error" && state.status !== "unavailable"
        ? follows.version === null
          ? {
              message: `Waiting for ${follows.name}`,
              detail: `This computer updates to match ${follows.name}, where your agents run, once it can reach it.`,
            }
          : state.status === "ahead"
            ? {
                message: `Newer than ${follows.name}`,
                detail: `${name} ${state.currentVersion} stays as it is until ${follows.name} catches up.`,
              }
            : follows.relation === "matched"
              ? {
                  message: "You're up to date",
                  detail: `${name} ${state.currentVersion} matches ${follows.name}, where your agents run.`,
                }
              : {
                  message: `Updating to match ${follows.name}`,
                  detail: `${name} ${follows.version} downloads in the background and installs when no one's using this computer.`,
                }
        : state.status === "ahead"
          ? {
              message: `${state.channel === "stable" ? "Stable" : "Beta"} selected`,
              detail: `You’re on ${state.currentVersion}; latest is ${state.latestVersion}. Updates resume after it passes your version.`,
            }
          : state.status === "up-to-date"
            ? {
                message: "You're up to date",
                detail: `${name} ${state.currentVersion} is the newest version.`,
              }
            : state.status === "error"
              ? {
                  message: "Couldn't check for updates",
                  detail: "Check your internet connection, then try again.",
                }
              : state.status === "unavailable"
                ? {
                    message: "Updates unavailable",
                    detail:
                      state.unavailableReason === "outside-applications"
                        ? `Move ${name} to your Applications folder to get updates.`
                        : `Automatic updates aren’t available for this copy. Download the latest release at opensteer.com/download.`,
                  }
                : null;
    if (result)
      await dialog.showMessageBox({
        type: state.status === "error" ? "warning" : "info",
        buttons: ["OK"],
        ...result,
      });
  };
  const hostedHome = async () => {
    const manifest = await personalFiles.load();
    return manifest
      ? {
          deploymentId: manifest.deploymentId,
          name: personal.status.name ?? (await computerName()),
          state: personal.status.state,
          runnerId: manifest.runnerId,
        }
      : null;
  };
  const deviceHomes = async () => {
    const snapshot = access.snapshot();
    return await Promise.all(
      [...(await localRunner.joinedDeploymentIds())].map(async (deploymentId) => {
        const status = await localRunner.status(deploymentId);
        const listed = snapshot.deployments.find((deployment) => deployment.id === deploymentId);
        const networked =
          listed !== undefined &&
          isNetworkedHome({
            canonicalOrigin: listed.canonicalOrigin,
            deploymentShape: { kind: listed.kind },
          } as Parameters<typeof isNetworkedHome>[0]);
        return {
          deploymentId,
          name: listed?.name ?? "your Opensteer",
          // As the account's list says; until it has, one at its own address is a server.
          kind: lastDirectoryKinds.get(deploymentId) ?? (networked ? "server" : "computer"),
          runner: status.runner.state,
          signedOut: status.membership?.sessionState === "sign-in-again",
          runnerId: status.runner.runnerId,
        };
      }),
    );
  };
  const selectedHome = () => {
    const snapshot = access.snapshot();
    return (
      snapshot.deployments.find((deployment) => deployment.id === snapshot.selectedDeploymentId) ??
      null
    );
  };
  const localActivity = () => ({
    appSessions: computerUse.agentSessions,
    browserTabs: agentBrowserGate.agentTabs,
    runs: localRunner.localActivity().length,
    browserExitCarrying: browserExit?.carrying === true,
    movingHere: mainComputerMove.holdsUpdate,
  });
  const observeSwitchAway = followSwitchAway((current) => {
    powerKeepAwake.hold("switch-away", Boolean(current?.mainComputer?.change));
    switchNotice.observe(
      current?.deploymentId ?? null,
      current?.mainComputer ?? null,
      current?.machine?.name ?? mainComputerWords("target.thisComputer"),
    );
  });
  const menuBarService = new DesktopMenuBarService({
    hostedHome,
    deviceHomes,
    selected: () => {
      const selected = selectedHome();
      return selected ? { deploymentId: selected.id } : null;
    },
    host: ownerHost,
    local: () => ({
      apps: computerUse.agentSessionDetails(),
      tabs: agentBrowserGate.agentTabDetails(),
      runs: localRunner.localActivity().map((run) => ({ ...run, threadId: run.threadId ?? null })),
    }),
    stop: () => ({
      phase: localStop.phase,
      stoppedAt: localStop.stoppedAt,
      problem: localStop.problem,
      confirming: localStop.confirming,
      confirmOverdue: localStop.confirmOverdue,
    }),
    openAtLogin: async () => openAtLogin.effective(await openAtLoginEligibility()),
    onPowerStateObserved: ({ keepAwakeWhilePluggedIn }) => {
      if (keepAwakeWhilePluggedIn !== powerKeepAwake.enabled)
        void powerKeepAwake.setEnabled(keepAwakeWhilePluggedIn);
    },
    onHostedRead: (read) => observeSwitchAway(access.snapshot(), read),
    log: reportEvent,
  });
  const syncKeepAwakePolicy = () => {
    if (!shutdown.requested) void menuBarService.refresh().catch(() => undefined);
  };
  const keepAwakeSyncTimer = setInterval(syncKeepAwakePolicy, 120_000);
  keepAwakeSyncTimer.unref();
  syncKeepAwakePolicy();
  powerMonitor.on("on-ac", syncKeepAwakePolicy);
  powerMonitor.on("unlock-screen", syncKeepAwakePolicy);
  const detachKeepAwakeAccess = access.subscribe((snapshot) => {
    observeSwitchAway(snapshot);
    syncKeepAwakePolicy();
  });
  const detachKeepAwakeRunner = localRunner.subscribe(syncKeepAwakePolicy);
  shutdown.add({
    component: "desktop",
    step: "stop-keep-awake",
    order: 68,
    timeoutMs: 1_000,
    stop: () => {
      clearInterval(keepAwakeSyncTimer);
      powerMonitor.off("on-ac", syncKeepAwakePolicy);
      powerMonitor.off("unlock-screen", syncKeepAwakePolicy);
      detachKeepAwakeAccess();
      detachKeepAwakeRunner();
    },
  });
  // Quitting and updating read what is using this Mac fresh, from one place.
  const activity = new DesktopActivity({
    hostedHome,
    deviceHomes,
    host: ownerHost,
    local: localActivity,
  });
  const backgroundNotice = backgroundNoticeFileStore(
    path.join(loaded.config.dataDirectory, "menu-bar-notice.json"),
  );
  const dock = process.platform === "darwin" ? app.dock : undefined;
  background = new DesktopBackgroundMode({
    shutdown,
    window: {
      hide: () => {
        if (appWindow && !appWindow.isDestroyed()) appWindow.close();
      },
    },
    ...(dock
      ? {
          dock: {
            hide: () => dock.hide(),
            show: () => dock.show(),
            isVisible: () => dock.isVisible(),
          },
        }
      : {}),
    notice: {
      ...backgroundNotice,
      show: () => {
        if (Notification.isSupported())
          new Notification({
            title: backgroundNoticeTitle,
            body: backgroundNoticeBody,
            silent: true,
          }).show();
      },
    },
    work: () => activity.snapshot(),
    confirm: confirmQuit,
    log: reportEvent,
  });
  quitRouting.attach(background);
  const useStandardInterface = async () => {
    const { deploymentId, activeBuildId } = desktopHomeUi.state();
    if (!deploymentId || !activeBuildId) return;
    const { response } = await dialog.showMessageBox({
      type: "question",
      message: "Use Standard on desktop and web?",
      detail: "You can go back to Custom from the View menu. Your phone sidebar stays the same.",
      buttons: ["Use Standard", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
    const result = await desktopHomeUi.useStandard({ deploymentId, buildId: activeBuildId });
    if (result === "saved" || desktopHomeUi.state().deploymentId !== deploymentId) return;
    await dialog.showMessageBox({
      type: "info",
      message:
        result === "changed"
          ? "The interface selection changed."
          : "Couldn’t confirm the change for desktop and web.",
      detail:
        result === "changed"
          ? "Check Interface Settings before switching."
          : "This Mac can use Standard offline. Check Interface Settings when connected to try again.",
    });
  };
  Menu.setApplicationMenu(
    createDesktopApplicationMenu({
      ...(browserExit
        ? {
            exit: {
              visible: browserExit.removable,
              forget: () =>
                void browserExit
                  .forget()
                  .catch(() =>
                    dialog.showErrorBox(
                      "Removal pending",
                      "The browser exit couldn’t be removed. Check System Settings and try again.",
                    ),
                  ),
            },
          }
        : {}),
      quit: quitRouting.actions,
      pointSettings,
      displayName: resolveDesktopAppBranding(app.getVersion()).displayName,
      workspaceContents: (window) => (mainWindows.owns(window) ? window.webContents : null),
      browserKey: (key) => browserPresentation.menuKey(key),
      homeUi: {
        useStandard: () =>
          void useStandardInterface().catch((error: unknown) =>
            reportNonFatal("desktop.home-ui.menu-failed", error),
          ),
        settings: (restore) =>
          void mainProcess
            .activate()
            .then(() => desktopHomeUi.interfaceSettings(restore))
            .catch((error: unknown) => {
              reportNonFatal("desktop.home-ui.settings-failed", error);
              if (restore)
                dialog.showErrorBox(
                  "Couldn’t switch interfaces.",
                  "Check Interface Settings and try again.",
                );
            }),
        reload: () =>
          void desktopHomeUi
            .reload()
            .catch((error: unknown) => reportNonFatal("desktop.home-ui.reload-failed", error)),
      },
      ...(loaded.config.updates
        ? {
            updates: {
              check: () =>
                void checkForUpdates().catch((error: unknown) =>
                  reportNonFatal("desktop.update.menu-check-failed", error),
                ),
              download: () =>
                void runLocalUpdate("stage").catch(() =>
                  reportEvent("desktop.update.download-refused", {}),
                ),
              restart: restartFromMenu,
            },
          }
        : {}),
    }),
  );
  const updateReopenMenu = (snapshot: ReturnType<typeof access.snapshot>) => {
    const available =
      snapshot.deployments
        .find((deployment) => deployment.id === snapshot.selectedDeploymentId)
        ?.capabilities?.includes("tab-reopen-v1") === true;
    const item = Menu.getApplicationMenu()?.getMenuItemById("reopen-closed-tab");
    if (item) {
      item.visible = available;
      item.enabled = available;
    }
  };
  updateReopenMenu(access.snapshot());
  const detachReopenMenu = access.subscribe(updateReopenMenu);
  showDesktopHomeUiMenu(Menu.getApplicationMenu(), desktopHomeUi.state());
  const detachHomeUiMenu = desktopHomeUi.subscribe((state) =>
    showDesktopHomeUiMenu(Menu.getApplicationMenu(), state),
  );
  // The Home the window is attached to: asked for its own UI when it is selected, when it
  // connects, and whenever its `"settings"` resource changes over `/v1/realtime`, applying
  // any new active build right away. Attachment runs synchronously on change so any previous
  // Home UI loses authority at once and `#restoring` starts before `entryUrl()`. Blocking
  // system states (setup, sign-in, removal) are evaluated in parallel and keep or switch the
  // window on Standard Opensteer from main.
  let homeUiAttachment: string | null = null;
  let homeUiSyncGeneration = 0;
  const syncHomeUi = (): Promise<void> => {
    const generation = ++homeUiSyncGeneration;
    const snapshot = access.snapshot();
    const selected = snapshot.deployments.find(({ id }) => id === snapshot.selectedDeploymentId);
    const key = selected ? `${selected.id}\u0000${selected.status === "connected"}` : null;
    const selectedId = selected ? DeploymentIdSchema.parse(selected.id) : null;
    if (key !== homeUiAttachment) {
      homeUiAttachment = key;
      void desktopHomeUi.attach(selectedId).catch((error: unknown) => {
        if (homeUiAttachment === key) homeUiAttachment = null;
        reportNonFatal("desktop.home-ui.attach-failed", error);
      });
    }
    const check = (async () => {
      const localStatus =
        selected && !selected.onThisComputer && selectedId
          ? await localRunner.status(selectedId).catch(() => null)
          : null;
      if (generation !== homeUiSyncGeneration) return;
      const systemRequired = homeUiSystemUiRequired({ access: snapshot, localStatus });
      await desktopHomeUi.setSystemRequired(systemRequired);
    })().catch((error: unknown) => reportNonFatal("desktop.home-ui.attach-failed", error));
    return check;
  };
  firstHomeUiSystemCheck = syncHomeUi();
  const detachHomeUiAccess = access.subscribe(() => void syncHomeUi());
  const detachHomeUiRunner = localRunner.subscribe(() => void syncHomeUi());
  const detachHomeUiResources = hostTransport.observeRealtimeResources((event) => {
    if (!event.kinds.includes("settings")) return;
    void desktopHomeUi
      .homeChanged(event.deploymentId)
      .catch((error: unknown) => reportNonFatal("desktop.home-ui.sync-failed", error));
  });
  const detachHomeUi = () => {
    detachHomeUiAccess();
    detachHomeUiRunner();
    detachHomeUiResources();
  };
  mainProcess = new DesktopMainProcess({
    onServiceError: (error) => reportNonFatal("desktop.local-services.failed", error),
    services: {
      start: async () => {
        void localRunner
          .startIfEnabled()
          .catch((error: unknown) => reportNonFatal("desktop.local-runner.start-failed", error));
      },
      stop: async () => undefined,
    },
    windows: {
      create: (onClosed, options) => mainWindows.create(onClosed, options),
    },
  });
  activeMainProcess = mainProcess;
  openIntegrationReturn = async (deploymentId) => {
    if (shutdown.requested) return;
    if (access.snapshot().selectedDeploymentId !== deploymentId) await access.select(deploymentId);
    await mainProcess.activate();
  };
  activateNotificationTarget = async (target) => {
    if (shutdown.requested) return;
    if (access.snapshot().selectedDeploymentId !== target.deploymentId) {
      await access.select(target.deploymentId).catch(() => undefined);
    }
    if (appWindow && !appWindow.isDestroyed() && appWindow.isMinimized()) {
      appWindow.restore();
    }
    app.focus({ steal: true });
    await mainProcess.activate();
    await desktopHomeUi.settled();
    const contents = workspaceContents;
    if (
      contents &&
      !contents.isDestroyed() &&
      admittedDesktopUi(contents.getURL(), admitsHomeUi, target.deploymentId) !== null
    ) {
      contents.send(desktopBridgeChannels.notificationActivated, target);
    }
  };
  const workspaceRealtimeSockets = new Set<string>();
  const detachNotificationRealtime = hostTransport.observeRealtimeSockets((event) => {
    const activeWorkspace = workspaceContents;
    if (event.type === "opened") {
      if (
        activeWorkspace &&
        !activeWorkspace.isDestroyed() &&
        event.ownerId === activeWorkspace.id
      ) {
        workspaceRealtimeSockets.add(event.connectionId);
        desktopNotifications.setWindowOpen(true);
      }
      return;
    }
    if (
      workspaceRealtimeSockets.delete(event.connectionId) &&
      workspaceRealtimeSockets.size === 0
    ) {
      desktopNotifications.setWindowOpen(false);
    }
  });
  const silentHome = new SilentHomeWatch({
    account: () => {
      const identity = nativeAuth.accountIdentity();
      return identity ? JSON.stringify([identity.issuer, identity.subject]) : null;
    },
    kept: async (deploymentId) => Boolean(await personalShelf?.kept(deploymentId)),
    look: () => access.checkDeployments(),
  });
  const detachSilentHome = hostTransport.observeRealtimeSockets((event) =>
    silentHome.observe(event),
  );
  const detachNotificationAccess = access.subscribe(() => desktopNotifications.sync());
  const detachNotificationPersonal = personal.subscribe(() => desktopNotifications.sync());
  desktopNotifications.sync();

  updater.subscribe((state) => showDesktopUpdateMenuItem(Menu.getApplicationMenu(), state));
  updater.start(shutdown.signal);
  updateFollower.start(shutdown.signal);
  shutdown.signal.throwIfAborted();
  const workStartedMessage = "Agent work started before the update could install.";
  /** Keeps new work off this computer until released; throws when something is under way. */
  const holdIdleForUpdate = async () => {
    const results = await Promise.allSettled([
      personal.holdIdleForUpdate(),
      localRunner.holdIdleForUpdate(),
    ]);
    const holds = results.flatMap((result) =>
      result.status === "fulfilled" && result.value ? [result.value] : [],
    );
    const release = async () =>
      void (await Promise.allSettled(holds.map((hold) => hold.release())));
    if (holds.length < results.length) {
      await release();
      throw new Error(workStartedMessage);
    }
    return { current: () => holds.every((hold) => hold.current()), release };
  };
  backgroundUpdate = new DesktopBackgroundUpdate({
    updater,
    install: async (stillDue) => {
      // Preparing unpacks the whole app, so first ask whether everything here would let go of it.
      await (await holdIdleForUpdate()).release();
      await requestInstall((handOver) =>
        localStop.whileModeStable(async () => {
          const held = await holdIdleForUpdate();
          try {
            if (!(await stillDue()) || !held.current()) throw new Error(workStartedMessage);
            await handOver();
          } catch (error) {
            await held.release();
            throw error;
          }
        }),
      );
    },
    windowVisible,
    urgent: () => updateFollower.urgent(),
    personAway: () => powerMonitor.getSystemIdleTime() >= 60,
    idle: async () => {
      const { blockedDeploymentId } = updateFollower;
      const snapshot = await activity.snapshot({ blockedDeploymentId });
      return (
        blockedDeploymentId === updateFollower.blockedDeploymentId &&
        updateFollower.allowsBackgroundInstall(updater.state().availableVersion) &&
        activityIdle(snapshot)
      );
    },
    stopping: () => shutdown.requested,
    log: reportEvent,
  });
  backgroundUpdate.start(shutdown.signal);
  const openAppAt = async (route: Parameters<typeof appRouteScript>[0], deploymentId?: string) => {
    if (deploymentId && access.snapshot().selectedDeploymentId !== deploymentId)
      await access.select(deploymentId);
    app.focus({ steal: true });
    await mainProcess.activate();
    const contents = workspaceContents;
    if (contents && !contents.isDestroyed())
      await contents.executeJavaScript(appRouteScript(route)).catch(() => undefined);
  };
  const menuBarChanged = () => menuBarService.changed();
  const detachMenuBarSources = [
    agentBrowserGate.subscribe(() => {
      menuBarChanged();
      backgroundUpdate?.evaluate();
    }),
    localStop.subscribe(menuBarChanged),
    computerUse.onAgentSessionsChanged(menuBarChanged),
    localRunner.subscribe(menuBarChanged),
    personal.subscribe(menuBarChanged),
    access.subscribe(menuBarChanged),
  ];
  const menuBar = new DesktopMenuBar({
    service: menuBarService,
    actions: {
      stop: () => localStop.stop(),
      resume: () => localStop.resume(),
      setOpenAtLogin: chooseOpenAtLogin,
      openApp: async () => {
        app.focus({ steal: true });
        await mainProcess.activate();
      },
      openRow: ({ deploymentId, threadId }) => openAppAt(taskPath(threadId), deploymentId),
      openSettings: () => openAppAt(appRoutes.settings),
      quitCompletely: async () => {
        await background?.quitCompletely();
      },
    },
    ipcMain,
    screen,
    platform: process.platform,
    createTray: (image) => new Tray(image),
    createImage: (bitmap, scaleFactor) =>
      nativeImage.createFromBitmap(bitmap, {
        width: 32,
        height: 32,
        scaleFactor,
      }),
    createMenu: (template) => Menu.buildFromTemplate(template),
    createWindow: (options) => new BrowserWindow(options),
    webPreferences: {
      ...desktopWebPreferences(
        loaded.config,
        bridgeToken,
        path.join(import.meta.dirname, "menu-bar-preload.cjs"),
      ),
      additionalArguments: [],
    },
    log: reportEvent,
  });
  menuBar.start();
  const detachOAuthDeepLinks = oauthDeepLinks.attach(async (url) => {
    const handled = await nativeAuth.handleCallback(url);
    // The window may have been closed while the person signed in, or the sign-in over already.
    if (handled && !shutdown.requested) void mainProcess.activate().catch(reportFatal);
    return handled;
  });

  const connectedDeployments = new Set<DeploymentId>(
    access
      .snapshot()
      .deployments.filter((deployment) => deployment.status === "connected")
      .map((deployment) => deployment.id),
  );
  const detachLocalRunnerWake = access.subscribe((snapshot) => {
    if (shutdown.requested) return;
    const nextConnected = new Set<DeploymentId>();
    for (const deployment of snapshot.deployments) {
      if (deployment.status !== "connected") continue;
      nextConnected.add(deployment.id);
      if (!connectedDeployments.has(deployment.id)) {
        void localRunner
          .wakeDeployment(deployment.id, { probeIfRunning: true })
          .catch((error: unknown) => reportNonFatal("desktop.local-runner.wake-failed", error));
      }
    }
    connectedDeployments.clear();
    for (const id of nextConnected) connectedDeployments.add(id);
  });

  // Returning to the app, or waking the machine, is when a Deployment created
  // on the portal should already be there. Both are throttled by the service.
  // Returning is also when a grant switched on in System Settings should show.
  const resumePersonalRemoteAccess = () => {
    if (shutdown.requested) return;
    void personalRemote
      .resumeDesiredConnect()
      .catch((error: unknown) =>
        reportNonFatal("desktop.personal.remote-access.resume-failed", error),
      );
  };
  const refreshOnSystemResume = () => {
    if (shutdown.requested) return;
    access.wake();
    resumePersonalRemoteAccess();
    const iphoneResumeRevision = ++iphonePowerRevision;
    void iphoneSuspension
      .then(async () => {
        if (!shutdown.requested && iphoneResumeRevision === iphonePowerRevision)
          await iphone.resume();
      })
      .catch(() => reportEvent("desktop.iphone.resume-failed"));
    void localRunner
      .resume()
      .catch((error: unknown) => reportNonFatal("desktop.local-runner.resume-failed", error));
  };
  const notifyRunnersSleeping = () => {
    if (shutdown.requested) return;
    localRunner.notifySleeping();
  };
  const stopWatchingNetwork = watchNetworkReturn(
    () => net.isOnline(),
    () => {
      if (shutdown.requested) return;
      access.networkChanged();
      resumePersonalRemoteAccess();
    },
  );
  powerMonitor.on("suspend", notifyRunnersSleeping);
  powerMonitor.on("resume", refreshOnSystemResume);
  powerMonitor.on("unlock-screen", resumePersonalRemoteAccess);
  shutdown.add({
    component: "remote-access-wake",
    step: "stop",
    order: 18,
    timeoutMs: 500,
    stop: async () => {
      stopWatchingNetwork();
      powerMonitor.off("unlock-screen", resumePersonalRemoteAccess);
    },
  });

  app.on("activate", () => {
    if (!shutdown.requested) void mainProcess.activate().catch(handleAsyncFatal);
  });
  shutdown.add({
    component: "desktop",
    step: "flush-telemetry",
    order: 65,
    timeoutMs: 2_000,
    stop: (signal) => telemetry.stop(signal),
  });
  shutdown.add({
    component: "desktop",
    step: "stop-window",
    order: 70,
    timeoutMs: 1_000,
    stop: () => mainProcess.stop(),
  });
  shutdown.add({
    component: "desktop",
    step: "stop-browser-presentation",
    order: 75,
    timeoutMs: 1_000,
    stop: () => {
      passkeys.dispose();
      browserPresentation.dispose();
    },
  });
  shutdown.add({
    component: "desktop",
    step: "close-network",
    order: 80,
    timeoutMs: 1_000,
    stop: () => serviceNetwork.close(),
  });
  shutdown.add({
    component: "desktop",
    step: "stop-admission",
    order: 0,
    timeoutMs: 1_000,
    stop: () => {
      browserPresentation.endAll();
      powerMonitor.off("suspend", notifyRunnersSleeping);
      powerMonitor.off("resume", refreshOnSystemResume);
      detachPersonalRemoteInitialization();
      detachPersonalBootTelemetry();
      detachSupervisorTelemetry();
      updateTelemetry.detach();
      onUpdateFailure = undefined;
      detachCrashMarkerPolicy();
      activeTelemetry = null;
      detachAccountDirectoryRefresh();
      detachOpenAtLogin();
      detachReopenMenu();
      detachHomeUiMenu();
      detachHomeUi();
      desktopHomeUi.dispose();
      detachEraseIdentity();
      permissionGuide.close();
      unsubscribeOwnOrigins();
      access.dispose();
      for (const sessions of sessionOwners) sessions.dispose();
      closeClearedAccountSockets();
      hostTransport.dispose();
      unregisterBridge();
      localVisibility.dispose();
      detachLoginSession();
      loginSession.dispose();
      phoneAdb.dispose();
      detachPhoneAdb();
      detachUsbDevices();
      if (activeMainProcess === mainProcess) activeMainProcess = null;
      detachNotificationRealtime();
      detachSilentHome();
      silentHome.dispose();
      detachNotificationAccess();
      detachNotificationPersonal();
      desktopNotifications.dispose();
      notificationPresenter.closeAll();
      for (const detach of detachMenuBarSources) detach();
      detachLocalRunnerWake();
      detachOpenAtLoginHome();
      menuBar.dispose();
      detachOAuthDeepLinks();
      nativeAuth.dispose();
      uninstallPublishedAppProtocol();
      uninstallAppProtocol();
      localRunner.dispose();
    },
  });

  desktopSupervisorReady = true;
  if (!shutdown.requested) void desktopSupervisor.connect();
  const openWindow = opensInSight();
  // Opened at login or back from a background update: straight to the menu bar.
  if (!openWindow) background.windowVisibility(false);
  const starting = mainProcess.start({ openWindow });
  if (webLinks.pending || mcpAuthorizationLinks.pending || companyLinks.pending)
    void mainProcess.activate();
  await starting;
  if (!shutdown.requested) {
    // Pre-warm the hidden encoder renderer and codec probe off the launch critical path so
    // the first opened tab avoids hidden-window cold-start latency.
    void tabCapture.start().catch(() => undefined);
  }

  function handleAsyncFatal(error: unknown): void {
    if (shutdown.requested || fatal) return;
    fatal = true;
    reportFatal(error);
    shutdown.request("fatal");
  }
}

function defaultMode(): DesktopMode {
  return app.isPackaged ? "production" : "development";
}

function reportFatal(error: unknown): void {
  const message = safeErrorMessage(error);
  writeDiagnostic("stderr", { event: "desktop.failed", message });
}

/** Diagnostic main-process record. It never reaches the window or the user. */
function reportEvent(
  event: string,
  fields: Readonly<Record<string, string | number | boolean>> = {},
): void {
  writeDiagnostic("stdout", { event, ...fields });
}

const timeMachineExcludeXattr = "com.apple.metadata:com_apple_backup_excludeItem";

function excludeCredentialKeysFromTimeMachine(directory: string): Promise<void> {
  return new Promise((resolve) => {
    // Check the exclusion extended attribute directly first (~3 ms) so restarts
    // skip `tmutil` (whose XPC handshake with `backupd` frequently stalls 2-10s).
    execFile(
      "/usr/bin/xattr",
      ["-p", timeMachineExcludeXattr, directory],
      { timeout: 500 },
      (checkError) => {
        if (!checkError) {
          resolve();
          return;
        }
        // On first-time key creation (attribute absent), await bounded `tmutil`
        // so the directory is excluded before credential key files are written.
        execFile("/usr/bin/tmutil", ["addexclusion", directory], { timeout: 2_000 }, (error) => {
          if (error) {
            reportNonFatal(
              "desktop.credential-keys.backup-exclusion-failed",
              new Error(
                "Time Machine did not confirm the Personal credential key directory exclusion.",
              ),
            );
          }
          resolve();
        });
      },
    );
  });
}

function reportNonFatal(event: string, error: unknown): void {
  writeDiagnostic("stderr", { event, message: safeErrorMessage(error) });
}

function writeDiagnostic(
  stream: "stdout" | "stderr",
  record: Readonly<Record<string, string | number | boolean>>,
): void {
  const line = JSON.stringify(record);
  process[stream].write(`${line}\n`);
  desktopLog?.append(stream, line);
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "The desktop app failed.";
  return message
    .replace(/Bearer\s+[^\s]+/giu, "Bearer [redacted]")
    .replace(/os_secret_[A-Za-z0-9_-]+/gu, "os_secret_[redacted]")
    .slice(0, 2_000);
}

function acceptLaunch(): boolean {
  try {
    assertDesktopLaunch({
      argv: process.argv,
      callbackScheme: new URL(embeddedRelease.oauth.accountCallback).protocol.slice(0, -1),
      environment: process.env,
      packaged: app.isPackaged,
    });
    return true;
  } catch (error) {
    reportFatal(error);
    // A refused launch must not leave a modal process intercepting later quits.
    app.exit(1);
    return false;
  }
}

async function manifestStatSignature(manifestPath: string): Promise<string | null> {
  try {
    const metadata = await lstat(manifestPath);
    if (metadata.isSymbolicLink() || !metadata.isFile()) return null;
    return `${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}:${metadata.ctimeMs}`;
  } catch (error) {
    return nodeErrorCode(error) === "ENOENT" ? "absent" : null;
  }
}

function cachedPersonalDeploymentFilesystem(
  delegate: NativePersonalDeploymentFilesystem,
): PersonalDeploymentFilesystemPort & { readonly manifestPath: string } {
  let cached: { readonly signature: string; readonly read: PersonalDeploymentManifestRead } | null =
    null;
  let inFlight: Promise<PersonalDeploymentManifestRead> | null = null;
  let generation = 0;

  const inspectManifest = async (): Promise<PersonalDeploymentManifestRead> => {
    const signature = await manifestStatSignature(delegate.manifestPath);
    if (signature !== null && cached !== null && cached.signature === signature) {
      return cached.read;
    }
    if (inFlight !== null) return inFlight;
    const readGeneration = generation;
    const pending = delegate
      .inspectManifest()
      .then(async (read) => {
        if (generation === readGeneration && read.kind !== "invalid") {
          const after = await manifestStatSignature(delegate.manifestPath);
          if (after !== null && (signature === null || after === signature)) {
            cached = { signature: after, read };
          }
        }
        return read;
      })
      .finally(() => {
        if (inFlight === pending) inFlight = null;
      });
    inFlight = pending;
    return pending;
  };

  const writeThrough = async (
    operation: () => Promise<PersonalDeploymentManifest>,
  ): Promise<PersonalDeploymentManifest> => {
    generation += 1;
    cached = null;
    inFlight = null;
    const writeGeneration = generation;
    const manifest = await operation();
    if (generation === writeGeneration) {
      const signature = await manifestStatSignature(delegate.manifestPath);
      if (signature !== null && signature !== "absent") {
        cached = { signature, read: { kind: "present", manifest } };
      }
    }
    return manifest;
  };

  return {
    get manifestPath() {
      return delegate.manifestPath;
    },
    commitCompatibleRelease: (previous, release, updatedAt) =>
      writeThrough(() => delegate.commitCompatibleRelease(previous, release, updatedAt)),
    create: (input) => writeThrough(() => delegate.create(input)),
    discardDatabaseInitPassword: (manifest) => delegate.discardDatabaseInitPassword(manifest),
    inspectDatabase: (manifest) => delegate.inspectDatabase(manifest),
    inspectManifest,
    load: async () => {
      const read = await inspectManifest();
      return read.kind === "present" ? read.manifest : null;
    },
    markPersonalStateConverted: (manifest) => delegate.markPersonalStateConverted(manifest),
    personalStateConverted: (manifest) => delegate.personalStateConverted(manifest),
    pinnedSnapshotSourceVersion: (manifest) => delegate.pinnedSnapshotSourceVersion(manifest),
    prepare: (manifest) => delegate.prepare(manifest),
    save: (previous, next) => writeThrough(() => delegate.save(previous, next)),
    snapshotDatabase: (manifest, toRelease, createdAt, pinned) =>
      delegate.snapshotDatabase(manifest, toRelease, createdAt, pinned),
    stageDatabaseInitPassword: (manifest, password) =>
      delegate.stageDatabaseInitPassword(manifest, password),
  };
}
