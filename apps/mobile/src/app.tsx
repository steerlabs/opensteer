import { whenQuiet } from "./platform/scroll-activity.js";
import { signInStorage } from "./platform/sign-in-storage.js";
import { thisPhoneNoun } from "./computers/phone-noun.js";
import {
  createPersonalStreamCache,
  dismissDeviceConnectedNotice,
  personalCacheFormat,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { HostedLaunch } from "./browser/hosted-browser.js";
import { visibleDeviceConnectedNotices } from "@opensteer/client/computers";
import {
  CloudComputerSessionProvider,
  useCloudComputerSession,
  useHostSelector,
} from "@opensteer/client/react";
import { confirmRemoveOtherDevice, isThisPhoneDevice } from "./screens/device-removal.js";
import { OpenComputerOverlay } from "./screens/open-computer-overlay.js";
import {
  dropObsoleteCheckpoints,
  fileCheckpointStorage,
  personalSessionLabel,
} from "./client/personal-checkpoint-files.js";
import { AiSharing } from "@opensteer/client/ai-sharing";
import { AiSharingProvider } from "./ui/ai-sharing.js";
import { readAiSharing } from "./client/ai-sharing-storage.js";
import { createBrowsingChoiceStorage } from "./client/browsing-choice-storage.js";
import { browserLoginId, BrowserResume } from "./browser-resume.js";
import { notificationPreviewNative } from "../modules/notification-preview/index.js";
import { NotificationPreviews } from "./notifications/notification-preview.js";
import { dropObsoleteTaskCache } from "./platform/obsolete-task-cache.js";
import { ConnectionPill } from "./ui/connection-shell.js";
import { OverlayPortalProvider } from "./ui/overlay-portal.js";
import { VoiceOverlay } from "./voice/controls.js";
import { VoiceProvider } from "./voice/context.js";

import { DictationProvider } from "./dictation/context.js";
import * as Application from "expo-application";
import type { NativeOAuthIdentity, OAuthDeepLinkBroker } from "@opensteer/client/auth";
import { parseNativeIntegrationAuthorizationCallback } from "@opensteer/client/integrations";
import { pluginSignInEnd } from "@opensteer/client/plugins";
import { AccountNotificationDevicesClient } from "@opensteer/client/connections";
import {
  opensteerMobileAccountOAuthCallback,
  opensteerMobileHostOAuthCallback,
  opensteerMobileOAuthClientId,
} from "@opensteer/core";
import { requireNativeModule } from "expo";
import Constants from "expo-constants";
import { getRandomValues } from "expo-crypto";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import { readDirectoryAsync } from "expo-file-system/legacy";
import * as Linking from "expo-linking";
import * as Network from "expo-network";
import * as Notifications from "expo-notifications";
import * as SecureStore from "expo-secure-store";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import * as WebBrowser from "expo-web-browser";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { AppState, Dimensions, Platform, StyleSheet, View } from "react-native";
import { NavigationContainerRefContext, type InitialState } from "@react-navigation/native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { KeyboardProvider } from "react-native-keyboard-controller";
import {
  initialWindowMetrics,
  SafeAreaProvider,
  useSafeAreaInsets,
} from "react-native-safe-area-context";
import { createNetworkHostPort } from "./client/host-port.js";
import { createMockMobileRuntime } from "./client/mock-host-port.js";
import { MobileClient, type MobileClientState } from "./client/mobile-client.js";
import { mobileOAuthCallbacks } from "./client/oauth-callbacks.js";
import { forgetDraftFiles } from "./thread/draft-attachments.js";
import { readMobileConfiguration } from "./config.js";
import { resolveRefreshedApplicationLink, routeComputerLink } from "./links.js";
import { PendingDestination } from "./pending-destination.js";
import { Navigation, navigationTheme, warmPrimaryRoutes } from "./navigation.js";
import { homePlace } from "./navigation-places.js";
import { sideMemory } from "./side-memory.js";
import { enterSide, navigationRef, reconcileRootSelection, resetRoot } from "./navigation-ref.js";
import { sidebarRef } from "./sidebar/sidebar-context.js";
import { applicationLinkState, deploymentRoot, deploymentsRoot } from "./navigation-state.js";
import { MobileNotifications } from "./notifications/mobile-notifications.js";
import {
  createNotificationsIntroFile,
  NotificationsIntro,
} from "./notifications/notifications-intro.js";
import {
  createExpoNotificationPort,
  createExpoPushPermissions,
} from "./notifications/notification-port.js";
import { PushRegistration } from "./notifications/push-registration.js";
import { accountBrowser } from "./platform/account-browser.js";
import {
  createAuthorizationBrowser,
  createIntegrationAuthorizationBrowser,
} from "./platform/authorization-browser.js";
import { createMobileLifecycle } from "./platform/lifecycle.js";
import { mobileHostFetch } from "./platform/expo-host-fetch.js";
import { checkpointRoot, createDocumentPrivateFilesystem } from "./platform/private-filesystem.js";
import { openReactNativeSocket } from "./platform/react-native-socket.js";
import { createSecureRecordStore } from "./platform/secure-record-store.js";
import { color, space } from "./theme.js";
import { IphoneAppsProvider, useIphoneAppsState } from "./iphone-apps/context.js";
import { IphoneAppsController } from "./iphone-apps/controller.js";
import { createPhoneSetupFile } from "./phone-setup/setup-file.js";
import { createRemovedFile } from "./iphone-apps/removed-file.js";
import { networkLeaveDelivery } from "./platform/phone-leave.js";
import {
  attachPhoneBrowserHost,
  clearPhoneBrowser,
  startPhoneBrowserRuntime,
} from "./phone-browser/runtime.js";
import { createIphoneBrowserPlatform } from "./phone-browser/iphone-platform.js";
import { createAndroidBrowserPlatform } from "./phone-browser/android-platform.js";
import { androidPhoneBridge, enrollAndroidPhone } from "./platform/phone-connection.js";
import { iphoneNotTold, opensteerOn } from "./iphone-apps/model.js";
import { createShownApprovalsFile } from "./iphone-apps/shown-approvals-file.js";
import { iphoneApps } from "./platform/iphone-apps.js";
import { phonePresenceProver } from "./platform/device-presence.js";
import { AppLinksProvider, type AppLinks } from "./ui/app-links-context.js";
import { NativeLayoutProvider } from "./ui/native-layout.js";
import {
  MobileClientProvider,
  useMobileClient,
  useMobileSelector,
  useSelectedHostClient,
} from "./ui/mobile-client-context.js";
import { MobileNotificationsProvider } from "./ui/notifications-context.js";
import { Notice } from "./ui/primitives.js";
import { StartupFailureView } from "./startup-failure.js";
import { failureWords } from "./ui/client-feedback.js";
import {
  subscribeToDraftPastes,
  supportsDraftPastes,
} from "../modules/composer-editor/paste-events.js";
import { receiveNativeDraftPastes } from "./thread/draft-attachments.js";

/**
 * The composition root, and the only place any of this is wired.
 *
 * Every platform capability the shared client needs is built here and injected:
 * protected storage, the private filesystem, the app's lifecycle, the system
 * authorization browser, the Host transport, and the phone's notifications.
 * Downstream of this file nothing constructs a Host client, opens a socket, or
 * reads a credential — screens read `MobileClient`'s snapshot and call its
 * methods, so there is exactly one attachment at a time and exactly one place
 * that owns it.
 */

// Each variable is named as its own member so Metro replaces it with a
// literal; see `readMobileConfiguration`. `__DEV__` is Metro's own bundle-time
// literal and is what says a development bundle from a shipped one.
const configuration = readMobileConfiguration(
  {
    EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN: process.env.EXPO_PUBLIC_OPENSTEER_PORTAL_ORIGIN,
    EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN: process.env.EXPO_PUBLIC_OPENSTEER_ACCOUNT_ORIGIN,
    EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE: process.env.EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE,
    EXPO_PUBLIC_OPENSTEER_MOCK: process.env.EXPO_PUBLIC_OPENSTEER_MOCK,
    EXPO_PUBLIC_OPENSTEER_MOCK_SUBAGENTS: process.env.EXPO_PUBLIC_OPENSTEER_MOCK_SUBAGENTS,
    EXPO_PUBLIC_OPENSTEER_MOCK_PLUGINS: process.env.EXPO_PUBLIC_OPENSTEER_MOCK_PLUGINS,
    EXPO_PUBLIC_OPENSTEER_MOCK_AGENTS: process.env.EXPO_PUBLIC_OPENSTEER_MOCK_AGENTS,
    EXPO_PUBLIC_OPENSTEER_MOCK_CLOUD: process.env.EXPO_PUBLIC_OPENSTEER_MOCK_CLOUD,
    EXPO_PUBLIC_OPENSTEER_MOCK_PHONE: process.env.EXPO_PUBLIC_OPENSTEER_MOCK_PHONE,
    EXPO_PUBLIC_OPENSTEER_MOCK_PHONE_LAYOUT: process.env.EXPO_PUBLIC_OPENSTEER_MOCK_PHONE_LAYOUT,
  },
  { development: __DEV__ },
);

// Keep the native launch background up while local state hydrates, then reveal
// the real root screen immediately with no 400 ms Android exit fade.
SplashScreen.setOptions({ duration: 0, fade: false });
void SplashScreen.preventAutoHideAsync();

let splashHidden = false;
function hideSplash(): void {
  if (splashHidden) return;
  splashHidden = true;
  SplashScreen.hide();
}

const oauthIdentity: NativeOAuthIdentity = {
  accountCallback: opensteerMobileAccountOAuthCallback,
  application: "mobile",
  clientId: opensteerMobileOAuthClientId,
  hostCallback: opensteerMobileHostOAuthCallback,
};

/**
 * Mock mode keeps its own catalog file and its own credential namespace, so a
 * development run can never write into, or read, what a real sign-in left on
 * the device.
 */
const storeName = configuration.mock ? "mock" : "opensteer";

interface MobileRoot {
  readonly broker: OAuthDeepLinkBroker;
  readonly browserResume: BrowserResume;
  readonly client: MobileClient;
  readonly iphone: IphoneAppsController;
  readonly notifications: MobileNotifications;
  readonly onFirstFrame: () => void;
}

let singleton: MobileRoot | null = null;

function mobileClient(): MobileRoot {
  if (singleton !== null) return singleton;
  const root = Paths.document.uri.endsWith("/") ? Paths.document.uri : `${Paths.document.uri}/`;
  const privateFiles = createDocumentPrivateFilesystem({
    root,
    // Android's Directory.list turns a failed listFiles() into an empty array.
    // The native async listing rejects, so unreadable denials stay closed.
    listDirectory: readDirectoryAsync,
    directory: (uri) => new Directory(uri),
    file: (uri) => new File(uri),
    // The adapter only ever moves onto a path it has just freed, which is the
    // one case where Expo's move is a single rename rather than a delete
    // followed by one.
    replace: (sourceUri, targetUri) => new File(sourceUri).moveSync(new File(targetUri)),
  });
  const callbacks = mobileOAuthCallbacks(oauthIdentity, configuration.refusal !== null);
  const broker = callbacks.broker;
  const platform = Platform.OS === "android" ? "android" : "ios";
  // Mock mode's Host, iPhone, Cloud Computer and notification port live behind
  // `./client/mock-host-port.js`, which Metro swaps for a stub in builds made
  // without `EXPO_PUBLIC_OPENSTEER_MOCK=1`.
  const mockRuntime = configuration.mock
    ? createMockMobileRuntime({
        configuration,
        permissions: createExpoPushPermissions(Notifications),
        platform,
      })
    : null;
  const iphone = new IphoneAppsController({
    bridge: mockRuntime?.bridge ?? androidPhoneBridge ?? iphoneApps,
    deliverLeave:
      mockRuntime?.deliverLeave ??
      networkLeaveDelivery((input, init) => mobileHostFetch(input, init)),
    setupFile: createPhoneSetupFile({
      filePath: `${root}${storeName}/phone-setup.json`,
      privateFiles,
    }),
    removedFile: createRemovedFile({
      filePath: `${root}${storeName}/device-removed.json`,
      privateFiles,
    }),
    ...(Platform.OS === "android" && !configuration.mock && androidPhoneBridge !== null
      ? { enrollNative: enrollAndroidPhone }
      : {}),
    shownApprovals: createShownApprovalsFile({
      filePath: `${root}${storeName}/iphone-approvals-shown.json`,
      privateFiles,
    }),
  });
  const phoneBrowserPlatform = configuration.mock
    ? null
    : Platform.OS === "android"
      ? createAndroidBrowserPlatform()
      : createIphoneBrowserPlatform(iphoneApps);
  const lifecycle = createMobileLifecycle({ appState: AppState, network: Network });
  const port =
    mockRuntime?.notificationPort ??
    createExpoNotificationPort({
      application: Application,
      // Stated by `app.config.ts` from the build's
      // `OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE`; a manifest without the fact
      // is a build made before it existed, and an Android token it cannot
      // mint is the honest reading.
      androidPushConfigured: Constants.expoConfig?.extra?.["androidPushConfigured"] === true,
      brandColor: color.ember,
      channelName: "Opensteer",
      notifications: Notifications,
      platform,
      registry: new AccountNotificationDevicesClient({
        accountOrigin: configuration.accountOrigin,
        authorization: {
          accountAuthorizationLease: () => client.oauth.accountAuthorizationLease(),
        },
        fetch: (input, init) => globalThis.fetch(input as RequestInfo, init),
      }),
      signedInSubject: async () => (await client.oauth.state()).account.identity?.subject ?? null,
    });
  const registration = new PushRegistration({
    // A build with no Account service has nobody to register with, and mock
    // mode's Account is the port's own: both are settled answers, not
    // failures, and the Notifications settings says which.
    accountConfigured: configuration.mock || configuration.accountOrigin !== null,
    filePath: `${root}${storeName}/notifications.json`,
    permissions: port.permissions,
    platform,
    privateFiles,
    randomBytes: (size) => getRandomValues(new Uint8Array(size)),
    registry: port.registry,
    signedInSubject: port.signedInSubject,
    tokens: port.tokens,
  });
  const notifications = new MobileNotifications({
    intro: new NotificationsIntro({
      file: createNotificationsIntroFile({
        filePath: `${root}${storeName}/notifications-intro.json`,
        privateFiles,
      }),
      registration,
    }),
    port,
    registration,
  });
  const previews = configuration.mock
    ? null
    : new NotificationPreviews(
        notificationPreviewNative,
        notifications.registration,
        port.signedInSubject,
      );
  const storageRoot = `${root}${storeName}`;
  const browserResume = new BrowserResume(privateFiles, `${storageRoot}/browser-resume.json`);
  const excludedRoot = checkpointRoot(platform, root, () =>
    requireNativeModule<{ checkpointRoot(): string }>("IphoneApps").checkpointRoot(),
  );
  const checkpointFiles = excludedRoot
    ? createDocumentPrivateFilesystem({
        root: excludedRoot,
        listDirectory: (uri) => {
          // Android reports a missing folder and a refused read identically. Ensure the
          // current folder exists, then let a refused listing fail the read or clear.
          if (platform === "android" && uri.endsWith(`/personal-stream-v${personalCacheFormat}`))
            new Directory(uri).create({ intermediates: true, idempotent: true });
          return readDirectoryAsync(uri);
        },
        directory: (uri) => new Directory(uri),
        file: (uri) => new File(uri),
        replace: (source, target) => new File(source).moveSync(new File(target)),
      })
    : null;
  const personalStreamCache = checkpointFiles
    ? createPersonalStreamCache(
        fileCheckpointStorage(
          checkpointFiles,
          `${checkpointFiles.root}${storeName}/personal-stream-v${personalCacheFormat}`,
          (deploymentId) => checkpointSession(deploymentId),
          {
            readHeader: async (path, maxHeaderBytes) => {
              // Settle any journal through the same private filesystem used for atomic writes.
              if (!(await checkpointFiles.fileExists(path))) return null;
              const handle = new File(path).open(FileMode.ReadOnly);
              try {
                const size = handle.size;
                if (size === null) throw new Error("The saved checkpoint could not be opened.");
                return { prefix: await handle.readBytes(maxHeaderBytes), size };
              } finally {
                handle.close();
              }
            },
          },
        ),
        // A phone shows these with no connection, so it keeps more tasks than a browser does.
        { whenQuiet, detailBudget: { entries: 64, bytes: 32 * 1024 * 1024 } },
      )
    : null;
  const client: MobileClient = new MobileClient({
    clearPhoneBrowser,
    afterMessageSent: () => {
      void notifications.registration.sync();
    },
    notificationPreviews: previews,
    lifecycle,
    portalOrigin: configuration.portalOrigin,
    accountOrigin: configuration.accountOrigin,
    ...(mockRuntime ? { cloudComputers: mockRuntime.cloudComputers } : {}),
    catalogFilePath: `${root}${storeName}/deployments.json`,
    quietSeenFilePath: `${root}${storeName}/quiet-seen.json`,
    draftsFilePath: `${root}${storeName}/drafts-v3.json`,
    forgetDraftFiles,
    forgetMessageFiles: forgetDraftFiles,
    usageNoticesFilePath: `${root}${storeName}/usage-notices.json`,
    fetch: (input, init) => globalThis.fetch(input as RequestInfo, init),
    hostPort:
      mockRuntime?.hostPort ??
      createNetworkHostPort({
        browserPreferencesStorage: createBrowsingChoiceStorage(
          new File(`${root}${storeName}/browsing-choices.json`),
        ),
        ...(personalStreamCache ? { streamCache: () => personalStreamCache } : {}),
        localRunnerId: (deploymentId) => {
          const enrollment = phoneBrowserPlatform?.getEnrollment();
          return enrollment?.deploymentId === deploymentId ? enrollment.runnerId : null;
        },
        ...(phoneBrowserPlatform
          ? { subscribeLocalRunner: phoneBrowserPlatform.subscribeEnrollment }
          : {}),
        presence: (deploymentId) =>
          phonePresenceProver({ deploymentId, bridge: androidPhoneBridge ?? iphoneApps }),
        fetch: mobileHostFetch,
        lifecycle,
        now: () => new Date(),
        openWebSocket: openReactNativeSocket,
        origin: {
          app: Platform.OS === "ios" ? "ios" : "android",
          // Android names no tablet; 600dp is its own large-screen breakpoint.
          device: (
            Platform.OS === "ios"
              ? Platform.isPad
              : Math.min(Dimensions.get("screen").width, Dimensions.get("screen").height) >= 600
          )
            ? "tablet"
            : "phone",
        },
      }),
    iphoneApps: iphone.owner,
    oauthIdentity,
    openAuthorization: createAuthorizationBrowser({
      account: accountBrowser,
      broker,
      browser: WebBrowser,
      oauth: oauthIdentity,
      platform: Platform.OS,
    }),
    openIntegrationAuthorization:
      mockRuntime?.openIntegrationAuthorization ??
      createIntegrationAuthorizationBrowser({ browser: WebBrowser, platform: Platform.OS }),
    privateFiles,
    randomBytes: (size) => getRandomValues(new Uint8Array(size)),
    records: createSecureRecordStore({
      keyPrefix: `${storeName}.auth`,
      // Sign-in's Keychain: a refused call reads as one sentence, its exception logged.
      secureStore: signInStorage(SecureStore, thisPhoneNoun),
    }),
    ...(mockRuntime?.seed ? { seed: mockRuntime.seed } : {}),
    selectionFilePath: `${root}${storeName}/selection.json`,
    signInHintFilePath: `${root}${storeName}/sign-in-hint.json`,
    signedOutFilePath: `${root}${storeName}/signed-out.json`,
  });
  const checkpointSession = client.guardCheckpointSession(
    personalSessionLabel(client, () => new Date()),
  );
  // Subscribe immediately so no push registration transition can be missed
  // before `onFirstFrame`; actual native preparation waits until first frame or
  // first authenticated reconcile.
  if (previews) {
    notifications.registration.subscribe(() => {
      void previews.reconcile().catch(() => {});
    });
  }
  let firstFrameStarted = false;
  const onFirstFrame = () => {
    if (firstFrameStarted) return;
    firstFrameStarted = true;
    // Start background runtimes, preview preparation, and idle route warming
    // once the first screen has mounted so they never contend with cold-launch
    // hydration or first-frame rendering.
    if (phoneBrowserPlatform) startPhoneBrowserRuntime(phoneBrowserPlatform);
    if (previews) {
      void previews.start().catch(() => {});
    }
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        warmPrimaryRoutes();
        if (!configuration.mock) void dropObsoleteTaskCache(storeName).catch(() => undefined);
        void dropObsoleteCheckpoints(
          privateFiles,
          storeName,
          personalCacheFormat,
          checkpointFiles,
        ).catch(() => undefined);
        void privateFiles.removeFile(`${storageRoot}/unsent-edits-v1.json`).catch(() => undefined);
      });
    });
  };
  callbacks.deliverTo(client);
  singleton = { broker, browserResume, client, iphone, notifications, onFirstFrame };
  return singleton;
}

/** Why there is no app on screen, in the two words above the sentence. */
interface StartupFailure {
  readonly detail: string;
  readonly title: string;
}

const startupRefusal: StartupFailure | null =
  configuration.refusal === null
    ? null
    : { detail: configuration.refusal, title: "This build cannot run" };

const selectAccountSubject = (state: MobileClientState) => state.account.account;
const selectSelectedDeploymentId = (state: MobileClientState) => state.selection.deploymentId;

function MobileCloudSession({ children }: { readonly children: ReactNode }) {
  const client = useMobileClient();
  const account = useMobileSelector(selectAccountSubject);
  const session = useCloudComputerSession(
    client.cloudComputers,
    account.status === "signed-in"
      ? account.identity
      : account.status === "signed-out"
        ? null
        : undefined,
  );
  return <CloudComputerSessionProvider value={session}>{children}</CloudComputerSessionProvider>;
}

export function App(): ReactNode {
  const [{ broker, browserResume, client, iphone, notifications, onFirstFrame }] =
    useState(mobileClient);
  useEffect(() => {
    if (supportsDraftPastes())
      return receiveNativeDraftPastes(client.drafts, subscribeToDraftPastes);
    return undefined;
  }, [client]);
  const [startupFailure, setStartupFailure] = useState<StartupFailure | null>(startupRefusal);
  const [initialNavigationState, setInitialNavigationState] = useState<InitialState | null>(null);
  const [linkFailure, setLinkFailure] = useState<string | null>(null);
  const [integrationNotice, setIntegrationNotice] = useState<{
    readonly detail: string;
    readonly title: string;
  } | null>(null);
  const destinations = useMemo(
    () =>
      new PendingDestination({
        receive: (url) => {
          setLinkFailure(null);
          if (broker.accept(url)) return "callback";
          // Connect intent must exist before initialization's singleton-computer shortcut.
          return routeComputerLink(url, (id, provider) => client.openComputer(id, provider));
        },
        resolve: async (url, current, release) => {
          if (parseNativeIntegrationAuthorizationCallback(url) !== null) {
            release();
            setIntegrationNotice(null);
            const result = await client.handleIntegrationAuthorizationCallback(url);
            if (!current() || result === null) return null;
            const end = pluginSignInEnd(result);
            await client.getSnapshot().selection.hostClient?.refresh();
            if (!current()) return null;
            setIntegrationNotice(
              end.kind === "completed"
                ? { detail: "The plugin can use it now.", title: "Account connected" }
                : { detail: end.message, title: "Account wasn't connected" },
            );
            return null;
          }
          const outcome = await resolveRefreshedApplicationLink(url, {
            knownDeployments: async () =>
              (await client.catalog.load()).deployments.map(
                ({ authority }) => authority.document.deploymentId,
              ),
            refreshDirectory: () => {
              release();
              return client.refreshDirectory();
            },
          });
          if (!current() || outcome.kind === "ignore") return null;
          if (outcome.kind === "unknown-deployment") {
            setLinkFailure(outcome.detail);
            return null;
          }
          return applicationLinkState(outcome, {
            selectedDeploymentId: client.getSnapshot().selection.deploymentId,
            select: (id) =>
              client.select(id).catch((error: unknown) => {
                if (!current()) return;
                destinations.selectionFailed();
                setLinkFailure(
                  failureWords(
                    error,
                    { label: "open that computer", done: "opened" },
                    "That computer could not be opened. You can try again there.",
                  ) ?? "",
                );
                observeRootSelection();
              }),
          });
        },
        present: (state) => {
          sidebarRef.current?.close();
          // Over the Home already shown, the destination enters over it and keeps it mounted;
          // a destination that is Tasks itself returns to it.
          const target = state.routes[1] ?? state.routes[0];
          const base = state.routes[0];
          const shown = navigationRef.getRootState()?.routes[0];
          if (
            target !== undefined &&
            base?.name === "Home" &&
            shown?.name === "Home" &&
            base.params &&
            "deploymentId" in base.params &&
            shown.params &&
            "deploymentId" in shown.params &&
            base.params.deploymentId === shown.params.deploymentId
          )
            enterSide({ name: target.name, params: target.params ?? {} });
          else resetRoot(state);
        },
        failed: (error) =>
          setLinkFailure(
            failureWords(
              error,
              { label: "open that link", done: "opened" },
              "That link could not be opened. Try opening it again.",
            ) ?? "",
          ),
        settled: () => observeRootSelection(),
      }),
    [broker, client],
  );

  const appLinks = useMemo<AppLinks>(
    () => ({
      openComputer: (id) => {
        void destinations
          .submit(`com.opensteer.mobile:/open?d=${encodeURIComponent(id)}`)
          .catch(() => undefined);
      },
      captureNavigationIntent: destinations.capture,
    }),
    [destinations],
  );

  const observeRootSelection = useCallback((): void => {
    reconcileRootSelection({ destinations, selection: client.getSnapshot().selection });
  }, [client, destinations]);

  const recordNavigation = (): void => {
    const state = navigationRef.getRootState();
    if (state !== undefined) {
      sideMemory.record(state);
      const { selection } = client.getSnapshot();
      void browserResume.record(state, selection, browserLoginId(selection, client.oauth));
    }
    observeRootSelection();
  };

  useEffect(() => {
    if (startupRefusal !== null) return;
    const accept = (url: string): Promise<void> => destinations.submit(url);
    const subscription = Linking.addEventListener("url", ({ url }) => {
      void accept(url).catch(() => undefined);
    });
    const detachOpened = notifications.onOpened(({ deepLink }) => accept(deepLink));
    // Start loading browser-resume state immediately so it overlaps with both
    // `getInitialURL()` and `client.initialize()`. Hand any Connect link to
    // `destinations` before `client.initialize()` runs its singleton-computer
    // shortcut, and keep URL-read or notification startup errors from tearing
    // down a healthy navigator.
    const browserResumeLoaded = browserResume.load();
    void Linking.getInitialURL()
      .catch(() => null)
      .then(async (url) => {
        if (!destinations.received && url !== null) void accept(url).catch(() => undefined);
        await Promise.all([client.initialize(), browserResumeLoaded]);
        destinations.hydrated();
        const initialState = await destinations.initialState(() => {
          const { selection } = client.getSnapshot();
          return browserResume.initialState(
            selection,
            browserLoginId(selection, client.oauth),
            destinations.received,
          );
        });
        // Give Home up to 150 ms to open directly on the restored composer.
        const rootRoute = initialState.routes[0];
        if (
          initialState.routes.length === 1 &&
          rootRoute?.name === "Home" &&
          homePlace(rootRoute) === "NewTask"
        )
          await client.waitForInitialShell();
        setInitialNavigationState(initialState);
        void notifications.start().catch(() => undefined);
      })
      .catch((error: unknown) => {
        setStartupFailure({
          detail:
            failureWords(
              error,
              { label: "read this device's storage" },
              "Opensteer could not read this device's storage.",
            ) ?? "Opensteer could not read this device's storage.",
          title: "This device's storage did not answer",
        });
      });
    return () => {
      subscription.remove();
      detachOpened();
      notifications.stop();
    };
  }, [browserResume, client, destinations, notifications]);

  useEffect(() => {
    /**
     * The registration is re-checked whenever something that decides it may
     * have changed: a return to the foreground, where a permission can have
     * been granted or revoked in the system's own Settings, and a change of
     * signed-in Account. Both are cheap — a pass that would register the same
     * tuple again sends nothing.
     */
    const { registration } = notifications;
    const appState = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      void registration.sync();
      // Retry any persisted signed device-leave proof even while signed out on Welcome.
      void iphone.retryLeave();
    });
    const detachForeground = client.lifecycle?.onForeground(() => {
      // Let the connection observe the lifecycle transition before waking it.
      queueMicrotask(() => {
        void client.foregrounded();
      });
    });
    let subject = client.getSnapshot().account.account.identity?.subject ?? null;
    const detachClient = client.subscribe(() => {
      const next = client.getSnapshot().account.account.identity?.subject ?? null;
      if (next === subject) return;
      subject = next;
      void registration.sync();
    });
    return () => {
      appState.remove();
      detachForeground?.();
      detachClient();
    };
  }, [client, iphone, notifications]);

  useEffect(() => {
    let previousSubject: string | null | undefined;
    let previousHost: HostClient | null | undefined;
    let previousId: string | null | undefined;
    let previousStatus: string | undefined;
    const sync = (): void => {
      const { account, selection } = client.getSnapshot();
      const subject = account.account.identity?.subject ?? null;
      if (
        selection.status === "ready" &&
        (selection.row?.signedOut ||
          selection.row?.signIn ||
          selection.deploymentId === null ||
          (previousSubject != null && subject !== previousSubject))
      ) {
        void browserResume.clear();
      } else if (selection.hostClient !== previousHost || selection.deploymentId !== previousId) {
        browserResume.stopWaiting();
        // A page can be in front before its Host attaches, or across a reconnect.
        if (selection.hostClient && navigationRef.isReady()) {
          const state = navigationRef.getRootState();
          if (state)
            void browserResume.record(state, selection, browserLoginId(selection, client.oauth));
        }
      }
      previousHost = selection.hostClient;
      if (
        subject === previousSubject &&
        selection.deploymentId === previousId &&
        selection.status === previousStatus
      )
        return;
      previousSubject = subject;
      previousId = selection.deploymentId;
      previousStatus = selection.status;
      sideMemory.account(subject);
      if (
        destinations.account(subject) &&
        navigationRef.isReady() &&
        destinations.mayReconcileSelection(selection.deploymentId)
      ) {
        const id = selection.deploymentId;
        resetRoot(id === null ? deploymentsRoot() : deploymentRoot(id));
      }
      observeRootSelection();
    };
    sync();
    const detach = client.subscribe(sync);
    return () => {
      detach();
      browserResume.stopWaiting();
    };
  }, [browserResume, client, destinations, observeRootSelection]);

  useEffect(() => {
    if (startupRefusal !== null) return;
    void iphone.load().catch(() => undefined);
    // The open Deployment's session is the one this iPhone's controller may
    // use. Opening another Deployment changes that session, never the
    // Deployment the iPhone was added to.
    let previousId: string | null | undefined;
    let previousHost:
      ReturnType<MobileClient["getSnapshot"]>["selection"]["hostClient"] | undefined;
    const attach = (): void => {
      const { selection } = client.getSnapshot();
      if (selection.deploymentId === previousId && selection.hostClient === previousHost) return;
      previousId = selection.deploymentId;
      previousHost = selection.hostClient;
      const host =
        selection.deploymentId === null || selection.hostClient === null
          ? null
          : { deploymentId: selection.deploymentId, hostClient: selection.hostClient };
      iphone.attachHost(host);
      attachPhoneBrowserHost(host);
    };
    attach();
    const detach = client.subscribe(attach);
    return () => {
      detach();
      attachPhoneBrowserHost(null);
    };
  }, [client, iphone]);

  if (startupFailure !== null) {
    return (
      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
        <View onLayout={hideSplash} style={styles.root}>
          {Platform.OS === "ios" ? null : <StatusBar style="light" />}
          <StartupFailureView detail={startupFailure.detail} title={startupFailure.title} />
        </View>
      </SafeAreaProvider>
    );
  }

  if (initialNavigationState === null) return null;

  // The gesture root encloses the navigator, so the sidebar's drag — which
  // lives inside the stack as its layout — is recognised on the UI thread.
  // KeyboardProvider defaults to `preload={true}`, which focuses and blurs a
  // hidden UITextField in the active window on mount and sends spurious
  // keyboard show/hide notifications right as the first New Task screen opens.
  return (
    <GestureHandlerRootView style={styles.root}>
      <KeyboardProvider preload={false}>
        <DictationProvider>
          <MobileClientProvider client={client}>
            <MobileCloudSession>
              <AiSharingProvider
                create={(confirm) => {
                  const file = new File(Paths.document, `${storeName}-ai-sharing.json`);
                  return new AiSharing({
                    records: readAiSharing(file),
                    confirm,
                    now: () => new Date().toISOString(),
                    save: (records) => {
                      if (!file.exists) file.create({ intermediates: true });
                      file.writeSync(JSON.stringify(records));
                    },
                  });
                }}
              >
                <VoiceProvider>
                  <IphoneAppsProvider controller={iphone}>
                    <MobileNotificationsProvider notifications={notifications}>
                      <SafeAreaProvider initialMetrics={initialWindowMetrics}>
                        <NativeLayoutProvider>
                          <AndroidOverlayLayer>
                            {Platform.OS === "ios" ? null : <StatusBar style="light" />}
                            <IphoneAppsNotice controller={iphone} />
                            <DeviceConnectedNotice controller={iphone} />
                            {linkFailure === null ? null : (
                              <LinkFailure
                                detail={linkFailure}
                                onDismiss={() => setLinkFailure(null)}
                              />
                            )}
                            {integrationNotice === null ? null : (
                              <IntegrationNotice
                                detail={integrationNotice.detail}
                                onDismiss={() => setIntegrationNotice(null)}
                                title={integrationNotice.title}
                              />
                            )}
                            <AppLinksProvider value={appLinks}>
                              <Navigation
                                initialState={initialNavigationState}
                                onReady={() => {
                                  destinations.ready();
                                  recordNavigation();
                                  hideSplash();
                                  onFirstFrame();
                                }}
                                onStateChange={recordNavigation}
                                ref={navigationRef}
                                theme={navigationTheme}
                              />
                              <ConnectionPill />
                            </AppLinksProvider>
                            <OpenComputerOverlay load={loadOpenComputer} />
                            {/* Outside the navigator: a Request card on the bar still navigates. */}
                            <NavigationContainerRefContext value={navigationRef}>
                              <VoiceOverlay />
                            </NavigationContainerRefContext>
                            <IphoneAppsPrompt controller={iphone} />
                          </AndroidOverlayLayer>
                        </NativeLayoutProvider>
                      </SafeAreaProvider>
                    </MobileNotificationsProvider>
                  </IphoneAppsProvider>
                </VoiceProvider>
              </AiSharingProvider>
            </MobileCloudSession>
          </MobileClientProvider>
        </DictationProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

/**
 * Android's menus opened over the keyboard draw in this layer, above every screen, and the
 * system's Back closes them before it reaches the screen beneath. iOS presents its own menus.
 */
function AndroidOverlayLayer(props: { readonly children: ReactNode }): ReactNode {
  if (Platform.OS !== "android") return props.children;
  return <OverlayPortalProvider hardwareBack>{props.children}</OverlayPortalProvider>;
}

function useDeploymentName(deploymentId: string | null): string | undefined {
  const client = useMobileClient();
  const read = useCallback(
    () =>
      deploymentId === null
        ? undefined
        : client.getSnapshot().rows.find((row) => row.deploymentId === deploymentId)?.name,
    [client, deploymentId],
  );
  return useSyncExternalStore(client.subscribe, read, read);
}

/** The Open your computer sheet, deferred until a deep link needs it. */
function loadOpenComputer(): ComponentType {
  return (require("./screens/open-computer.js") as typeof import("./screens/open-computer.js"))
    .OpenComputer;
}

/** A request waiting on this iPhone, over whatever is open. */
function IphoneAppsPrompt(props: { readonly controller: IphoneAppsController }): ReactNode {
  const state = useIphoneAppsState(props.controller);
  const [mounted, setMounted] = useState(state.prompt !== null);
  useEffect(() => {
    if (state.prompt !== null && !mounted) setMounted(true);
  }, [mounted, state.prompt]);
  const enrollment = state.snapshot.enrollment;
  const name = useDeploymentName(enrollment?.deploymentId ?? null);
  const opensteerFor = useCallback(
    (deploymentId: string) =>
      opensteerOn(
        enrollment?.deploymentId === deploymentId
          ? (name ?? enrollment.deploymentName ?? "Opensteer")
          : "Opensteer",
      ),
    [name, enrollment],
  );
  if (!mounted && state.prompt === null) return null;
  const { IphoneApprovalPrompt } =
    require("./iphone-apps/approval-prompt.js") as typeof import("./iphone-apps/approval-prompt.js");
  return <IphoneApprovalPrompt controller={props.controller} opensteerFor={opensteerFor} />;
}

/** The iPhone stopped sharing, but the Host it was added to could not be told. */
function IphoneAppsNotice(props: { readonly controller: IphoneAppsController }): ReactNode {
  const notice = useIphoneAppsState(props.controller).notice;
  const name = useDeploymentName(notice?.deploymentId ?? null);
  if (notice === null) return null;
  const words = iphoneNotTold(notice, name ?? notice.deploymentName ?? "your computer");
  return (
    <IntegrationNotice
      detail={words.detail}
      onDismiss={() => props.controller.dismissNotice()}
      title={words.title}
    />
  );
}

const selectConnectedNotices = (snapshot: HostSnapshot) => snapshot.deviceConnectedNotices;
const selectConnectedMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectConnectedProfiles = (snapshot: HostSnapshot) => snapshot.browserProfiles;

/** Unobtrusive passing notice shown on your other devices when a new device signs in. */
function DeviceConnectedNotice(props: { readonly controller: IphoneAppsController }): ReactNode {
  const deploymentId = useMobileSelector(selectSelectedDeploymentId);
  const hostClient = useSelectedHostClient();
  if (deploymentId === null || hostClient === null) return null;
  return (
    <>
      <HostedLaunch client={hostClient} />
      <DeploymentDeviceConnectedNotice
        controller={props.controller}
        deploymentId={deploymentId}
        hostClient={hostClient}
      />
    </>
  );
}

function DeploymentDeviceConnectedNotice(props: {
  readonly controller: IphoneAppsController;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
}): ReactNode {
  const insets = useSafeAreaInsets();
  const enrollment = useIphoneAppsState(props.controller).snapshot.enrollment;
  const notices = useHostSelector(props.hostClient, selectConnectedNotices);
  const machines = useHostSelector(props.hostClient, selectConnectedMachines);
  const profiles = useHostSelector(props.hostClient, selectConnectedProfiles);
  const [busyId, setBusyId] = useState<string | null>(null);

  const visible = visibleDeviceConnectedNotices(notices, null).filter(
    (entry) =>
      !isThisPhoneDevice(
        enrollment,
        props.deploymentId,
        machines.find(({ id }) => id === entry.deviceId) ?? { id: entry.deviceId },
      ),
  );
  const notice = visible[0] ?? null;
  if (notice === null) return null;

  const dismiss = () => {
    if (busyId === notice.deviceId) return;
    setBusyId(notice.deviceId);
    void dismissDeviceConnectedNotice(props.hostClient, notice.deviceId)
      .then(() => props.hostClient.refresh().catch(() => undefined))
      .catch(() => undefined)
      .finally(() => setBusyId((current) => (current === notice.deviceId ? null : current)));
  };

  const remove = () => {
    if (busyId === notice.deviceId) return;
    const live = machines.find((candidate) => candidate.id === notice.deviceId);
    const target = live ?? {
      id: notice.deviceId,
      device: null,
      kind: "computer" as const,
      name: notice.name,
      ownership: "mine" as const,
      revocable: true,
      selfRunnerId: null,
      status: "online" as const,
    };
    confirmRemoveOtherDevice({
      hostClient: props.hostClient,
      machine: target,
      profiles,
      run: (work) => {
        setBusyId(notice.deviceId);
        void work()
          .then(() => props.hostClient.refresh().catch(() => undefined))
          .catch(() => undefined)
          .finally(() => setBusyId((current) => (current === notice.deviceId ? null : current)));
      },
    });
  };

  return (
    <View
      style={[
        styles.linkFailure,
        {
          paddingLeft: space[16] + insets.left,
          paddingRight: space[16] + insets.right,
          paddingTop: insets.top + space[8],
        },
      ]}
    >
      <Notice
        action={{ label: "Remove", onPress: remove }}
        detail="Signed in to your Opensteer."
        secondaryAction={{ label: "Dismiss", onPress: dismiss }}
        title={`${notice.name} connected`}
        tone="neutral"
      />
    </View>
  );
}

function IntegrationNotice(props: {
  readonly detail: string;
  readonly onDismiss: () => void;
  readonly title: string;
}): ReactNode {
  const insets = useSafeAreaInsets();
  return (
    <View
      style={[
        styles.linkFailure,
        {
          paddingLeft: space[16] + insets.left,
          paddingRight: space[16] + insets.right,
          paddingTop: insets.top + space[8],
        },
      ]}
    >
      <Notice
        action={{ label: "Dismiss", onPress: props.onDismiss }}
        detail={props.detail}
        title={props.title}
        tone="neutral"
      />
    </View>
  );
}

/**
 * A link this app was handed and could not act on. It sits above the whole
 * navigator, so it takes the safe area itself rather than borrowing a screen's.
 */
function LinkFailure(props: {
  readonly detail: string;
  readonly onDismiss: () => void;
}): ReactNode {
  const insets = useSafeAreaInsets();
  return (
    <View
      style={[
        styles.linkFailure,
        {
          paddingLeft: space[16] + insets.left,
          paddingRight: space[16] + insets.right,
          paddingTop: insets.top + space[8],
        },
      ]}
    >
      <Notice
        action={{ label: "Dismiss", onPress: props.onDismiss }}
        detail={props.detail}
        title="That link could not be opened"
        tone="neutral"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { backgroundColor: color.background, flex: 1 },
  linkFailure: { backgroundColor: color.background, paddingBottom: space[8] },
});
