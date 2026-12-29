import {
  defaultBrowserViewport,
  SessionCdpRouterError,
  cdpProfileRefusal,
  contextScopedCdpMethods,
  CdpProductIsolation,
  isExtensionUrl,
  opensteerProductToken,
  type CdpProfileRefusal,
  type LeaveToPerson,
  ExecutionContextInventory,
  type BrowserCdpBackend,
  type CdpChannel,
  type CdpParameters,
} from "@opensteer/browser-core";
import { type BrowserCookie } from "@opensteer/browser-profile";
import {
  sameLocalBinding,
  type NativePresentationSource,
  BrowserPaintTimeoutError,
  BrowserPlacementRetryError,
  isBrowserPlacementRetry,
  BrowserRuntimeError,
  pageViewport,
  pageWithTarget,
  normalizeElectronCursor,
  screenshotImageLimit,
  siteCookieReplacementBatch,
  SiteStorage,
  viewportCapturePlan,
  viewportImageScript,
  type BrowserContext,
  type BrowserLauncher,
  type BrowserLaunchRequest,
  type BrowserPage,
  type BrowserPartitionKey,
  type BrowserRendererUsage,
  type RendererExit,
  type PageGoneCause,
  type RendererGoneCause,
  type CdpSession,
  type EngineClipboard,
  type HumanInputObservation,
  type LaunchedBrowser,
  type LocalProfileEngine,
  type NativeEditingTransport,
  type PageCapture,
  type PageClipboardWriter,
  type PageGeometry,
  type PageMediaPort,
  type PageNavigationPort,
  type PagePreviewCapture,
  type Viewport,
  type ViewportCapture,
  type ViewportCaptureRequest,
} from "@opensteer/browser-runtime-core";
import {
  browserPageDisabledBlinkFeatures,
  browserPagePolicyScriptFor,
} from "@opensteer/browser-runtime-core/page-policy";
import { previewDomTreeAllows } from "@opensteer/browser-runtime-core/preview-dom";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { ThisHomeAddressSet, noHomeAddresses } from "@opensteer/shared/homeAddress";
import {
  app,
  dialog,
  ipcMain,
  BaseWindow,
  session as electronSession,
  screen,
  webContents,
  WebContentsView,
  type BrowserWindowConstructorOptions,
  type Debugger,
  type NativeImage,
  type Session,
  type WebContents,
  type WebFrameMain,
  type WebPreferences,
} from "electron";
import { createHash, randomUUID } from "node:crypto";
import { createLocalTabId } from "@opensteer/core";
import {
  browserTabPreviewLimits,
  type BrowserSurfaceId,
  type LocalProfileBinding,
} from "@opensteer/protocol/browser";
import type { DesktopLocalPageOpen } from "@opensteer/protocol/desktop";
import { LocalDesktopPage } from "./local-desktop-page.js";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { desktopBrowserAppShortcut } from "../app/application-menu.js";
import { desktopPanelOptions } from "../app/auxiliary-window.js";
import type { DesktopDownloads } from "../downloads/desktop-downloads.js";
import {
  extensionNavigationEnded,
  extensionNavigationStarted,
  extensionRedirectedIntoDynamic,
  forgetExtensionNavigations,
  isDynamicExtensionUrl,
  takeExtensionRedirect,
  type ExtensionRedirect,
} from "./extensions/extension-redirects.js";
import { isPdfViewerUrl } from "./extensions/pdf-viewer.js";
import { mayReachExtensionResource } from "./extensions/web-accessible.js";
import { boundPageRestore, ElectronPageRestoreSchema, WakeSeeds } from "./page-restore.js";
import {
  applyBrowserSessionPolicy,
  forgetHomeSessionCookies,
  homeElsewhereText,
  takeHomeRefusal,
  bindBrowserSessionRequestGate,
  browserAcceptLanguages,
  chromeUserAgent,
  updateBrowserPasskeyPolicy,
  type BrowserSessionRequestGate,
} from "./browser-session-policy.js";
import { ElectronClipboardWrites } from "./electron-clipboard-writes.js";
import { ElectronPageBridge, PageRefusedError } from "./electron-page-bridge.js";
import type { TabCaptureLease } from "./capture/tab-capture-service.js";
import {
  acquireElectronLocalProfile,
  createEmptySessionCookieMirror,
  electronSessionCookieCommand,
  releaseElectronLocalProfile,
  requireElectronLocalProfiles,
  type ElectronLocalProfile,
  type ElectronLocalProfileDiagnostic,
} from "./electron-local-profile.js";
import {
  extensionPreloadPaths,
  isExtensionId,
  type ProfileExtensions,
} from "./profile-extensions.js";

import type { BrowserPagePolicyConfig } from "@opensteer/browser-runtime-core/page-policy";
import {
  createPasskeyProviderConfig,
  PasskeyBridge,
} from "@opensteer/browser-runtime-core/passkey-bridge";
import type { PasskeyAuthenticator } from "@opensteer/browser-runtime-core/passkeys";
import { DebuggerSessionState } from "./electron-debugger-session.js";

export interface ElectronLocalProfileOpenTiming {
  readonly stage:
    | "session-created"
    | "mirror-restored"
    | "admitted"
    | "page-create-started"
    | "web-contents-view-created"
    | "resting-host-created"
    | "page-policy-dispatched"
    | "page-policy-ready"
    | "blank-navigation-submitted"
    | "blank-loaded"
    | "renderer-ready"
    | "page-announced"
    | "first-page-created";
  /** Cumulative time from local launch; preparation and the real open share this clock. */
  readonly elapsedMs: number;
}

type PageOpenTiming = (stage: ElectronLocalProfileOpenTiming["stage"]) => void;
const paintWaitMs = 5_000;
const placementWaitMs = 5_000;
/**
 * A rejected placement pass is tried again after 100 ms, doubling to 2 s until it converges.
 * A commit or `dom-ready` tries at once.
 */
const placementRetryBaseMs = 100;
const placementRetryMaxMs = 2_000;
const pageCloseGraceMs = 1_000;
/** A raw target is looked up briefly; the router reports a miss rather than waiting on it. */
const targetLookupMs = 5_000;
const pageDestroyMs = 500;
/** Dedicated isolated world ID for layout fences before preload check-in (never 0 or Electron's 999). */
const opensteerLayoutWorldId = 998;

/** Why an agent's CPU profile was refused, for the Home's own log and never the agent. */
export type ElectronProfileRefusal = CdpProfileRefusal | "page-changed";

interface LocalGuest {
  readonly session: Session;
  readonly deploymentId: string;
  readonly runnerId: string;
  tabs: number;
}

interface ElectronBrowserLauncherOptions {
  readonly onPageCleanupFailure?: (() => void) | undefined;
  readonly onProfileRefused?: ((reason: ElectronProfileRefusal) => void) | undefined;
  readonly onLocalProfileOpenTiming?: (timing: ElectronLocalProfileOpenTiming) => void;
  readonly onLocalProfileDiagnostic?: (diagnostic: ElectronLocalProfileDiagnostic) => void;
  readonly authenticator?: PasskeyAuthenticator;
  readonly clipboard?: EngineClipboard;
  readonly downloads: Pick<DesktopDownloads, "accept"> & Partial<Pick<DesktopDownloads, "active">>;
  readonly localProfileRoot?: string;
  /** Scoped to the verified root creation, never selected from a URL. */
  readonly initialSurface?: () => BrowserSurfaceId | undefined;
  /** Absolute path of the bundled `browser-page-preload.cjs`. */
  readonly pagePolicyPreloadPath: string;
  readonly mediaCapture?: TabCaptureLease;
}

let browserProductToken: string | undefined;

/** Configures the app fallback and default session once, after Electron is ready. */
export function configureDesktopBrowserUserAgent(): string {
  if (browserProductToken !== undefined) return browserProductToken;
  // Popups' first documents and other pages without a session override use the app fallback.
  // The default session keeps the branded agent so device lists label app traffic correctly.
  const brandedFallback = app.userAgentFallback;
  const productToken = opensteerProductToken(brandedFallback, {
    ...(typeof app.getName === "function" ? { name: app.getName() } : {}),
    ...(typeof app.getVersion === "function" ? { version: app.getVersion() } : {}),
  });
  electronSession.defaultSession.setUserAgent(brandedFallback);
  app.userAgentFallback = chromeUserAgent(brandedFallback);
  browserProductToken = productToken;
  return productToken;
}

/**
 * Names the Electron session partition for a launch. The partition key already
 * namespaces profile identities apart from fresh ones
 * (`profile:<profileId>` vs `session:<sessionId>`), so hashing it whole keeps a
 * fresh partition from ever colliding with a profile partition.
 */
export function electronBrowserPartition(partitionKey: BrowserPartitionKey): string {
  return `opensteer-browser-${createHash("sha256").update(partitionKey).digest("hex").slice(0, 32)}`;
}

/** Electron-native BrowserEngine used only by the connected desktop composition root. */
export class ElectronBrowserLauncher implements BrowserLauncher {
  readonly hostCost = "partition";
  readonly #wakeSeeds: WakeSeeds;
  readonly #pageBridge: ElectronPageBridge;
  readonly #mediaCapture: TabCaptureLease | undefined;
  readonly #methods = new Map<number, string>();
  readonly #uploads = new Map<number, number>();
  readonly #connectionWebContents = new Set<number>();
  readonly #authenticator: PasskeyAuthenticator | undefined;
  readonly #clipboard: EngineClipboard | undefined;
  readonly #clipboardWrites: ElectronClipboardWrites;
  readonly #downloads: ElectronBrowserLauncherOptions["downloads"];
  readonly #configuredSessions = new WeakSet<Session>();
  /** Sessions the Home has said where it is to, once each. */
  readonly #toldSessions = new WeakSet<Session>();
  /** This Home's addresses: no page of any browser profile here loads one (G1). */
  #home = new ThisHomeAddressSet(noHomeAddresses);
  /** How the agents leave a tab, for each context whose router can end their sessions there. */
  readonly #leave = new Map<ElectronBrowserContext, LeaveToPerson>();
  readonly #pagePolicyPreloadPath: string;
  readonly #browserProductToken: string;
  readonly #views: ElectronBrowserViewPool;
  readonly #localProfileRoot: string | undefined;
  readonly #initialSurface: ElectronBrowserLauncherOptions["initialSurface"];
  #stopping = false;
  readonly #localCleanup = new Set<Promise<void>>();
  readonly #localPages = new Map<
    BrowserSurfaceId,
    {
      local: LocalDesktopPage;
      page: ElectronBrowserPage;
      session: Session;
      binding: LocalProfileBinding | null;
    }
  >();
  #guest: LocalGuest | undefined;
  readonly #onPageCleanupFailure: ElectronBrowserLauncherOptions["onPageCleanupFailure"];
  readonly #onProfileRefused: ElectronBrowserLauncherOptions["onProfileRefused"];
  readonly #onLocalProfileOpenTiming: ElectronBrowserLauncherOptions["onLocalProfileOpenTiming"];
  readonly #onLocalProfileDiagnostic: ElectronBrowserLauncherOptions["onLocalProfileDiagnostic"];
  readonly localProfiles: LocalProfileEngine = {
    engine: "electron",
    release: releaseElectronLocalProfile,
    createFiles: async (directory, binding, signal) => {
      await requireElectronLocalProfiles();
      signal.throwIfAborted();
      await createEmptySessionCookieMirror(directory, binding, signal);
    },
  };
  #preparation: Promise<void> | undefined;
  #nativeProfilesAvailable = false;

  get nativeProfilesAvailable(): boolean {
    return this.#nativeProfilesAvailable;
  }

  rendererUsage(): BrowserRendererUsage {
    const owned = this.#views.contents();
    const ownPids = new Set<number>();
    const assignedPids = new Set<number>();
    for (const contents of new Set([...webContents.getAllWebContents(), ...owned])) {
      if (contents.isDestroyed()) continue;
      for (const frame of contents.mainFrame?.framesInSubtree ?? []) {
        if (frame.isDestroyed()) continue;
        const pid = frame.osProcessId;
        if (pid <= 0) continue;
        assignedPids.add(pid);
        if (owned.has(contents)) ownPids.add(pid);
      }
    }

    const measured = new Map<number, number | null>();
    let unassignedProcesses = 0;
    for (const { type, pid, memory } of app.getAppMetrics()) {
      if (type !== "Tab" || pid <= 0 || measured.has(pid)) continue;
      const resident = ownPids.has(pid)
        ? (memory?.workingSetSize ?? (process.platform === "linux" ? linuxRendererRss(pid) : null))
        : null;
      measured.set(pid, resident && resident > 0 ? resident * 1024 : null);
      if (!assignedPids.has(pid)) unassignedProcesses++;
    }
    let total = 0;
    let count = 0;
    for (const pid of ownPids) {
      const resident = measured.get(pid);
      if (resident == null) continue;
      total += resident;
      count++;
    }
    const bytes = count > 0 && count === ownPids.size ? total : null;
    return { bytes, processes: ownPids.size, unassignedProcesses };
  }

  constructor(options: ElectronBrowserLauncherOptions) {
    if (!path.isAbsolute(options.pagePolicyPreloadPath)) {
      throw new TypeError("The browser page policy preload path must be absolute.");
    }
    this.#browserProductToken = configureDesktopBrowserUserAgent();
    this.#localProfileRoot = options.localProfileRoot;
    this.#initialSurface = options.initialSurface;
    this.#onPageCleanupFailure = options.onPageCleanupFailure;
    this.#onProfileRefused = options.onProfileRefused;
    this.#onLocalProfileOpenTiming = options.onLocalProfileOpenTiming;
    this.#onLocalProfileDiagnostic = options.onLocalProfileDiagnostic;
    this.#authenticator = options.authenticator;
    this.#pagePolicyPreloadPath = options.pagePolicyPreloadPath;
    this.#clipboard = options.clipboard;
    this.#clipboardWrites = new ElectronClipboardWrites({
      webContentsInfo: (page) => {
        if (!(page instanceof ElectronBrowserPage)) return null;
        const contents = page.view.webContents;
        if (!contents || contents.isDestroyed()) return null;
        let origin: string | null = null;
        try {
          const parsed = new URL(contents.getURL());
          if (parsed.origin && parsed.origin !== "null") origin = parsed.origin;
        } catch {
          origin = null;
        }
        return { id: contents.id, origin };
      },
    });
    this.#downloads = options.downloads;
    this.#views = new ElectronBrowserViewPool();
    this.#wakeSeeds = new WakeSeeds(ipcMain);
    this.#pageBridge = new ElectronPageBridge(ipcMain, {
      onClipboardCopy: (webContentsId, payload) =>
        this.#clipboardWrites.notifyTrustedCopy(webContentsId, payload),
    });
    this.#mediaCapture = options.mediaCapture;
  }

  prepare(): Promise<void> {
    this.#preparation ??= (async () => {
      await app.whenReady();
      // Engine support is stable. Each acquisition checks whether the keychain gave its key.
      this.#nativeProfilesAvailable = true;
    })();
    return this.#preparation;
  }

  hasLocalPage(id: BrowserSurfaceId): boolean {
    return this.#localPages.has(id);
  }

  /** Detach the old deployment's jar before any asynchronous page teardown. Its last page wipes it. */
  retireLocalGuest(): void {
    this.#guest = undefined;
  }

  async closeLocalPages(): Promise<void> {
    this.#stopping = true;
    this.retireLocalGuest();
    await Promise.allSettled([...this.#localPages.values()].map(({ page }) => page.close()));
    await Promise.allSettled(this.#localCleanup);
  }

  /** Cancels native work when the owning shutdown deadline expires. */
  close(): void {
    this.#stopping = true;
    const guest = this.#guest;
    this.#guest = undefined;
    this.#localPages.clear();
    if (guest) {
      void Promise.allSettled([guest.session.clearCache(), guest.session.clearStorageData()]).catch(
        () => undefined,
      );
    }
    this.#mediaCapture?.release();
    this.#clipboardWrites.close();
    this.#wakeSeeds.close();
    this.#pageBridge.close();
    this.#methods.clear();
    this.#uploads.clear();
    this.#views.close();
  }

  /** Open independently of Runner admission, using only the runtime's verified disk inventory. */
  async openLocalPage(
    input: DesktopLocalPageOpen,
    runtime: NativePresentationSource,
    binding: LocalProfileBinding | null,
    current: () => boolean = () => true,
  ): Promise<LocalDesktopPage> {
    if (this.#stopping) throw new Error("The local browser is stopping.");
    if (this.#localPages.has(input.tabId)) throw new Error("This tab is already open.");
    const initialViewport = { ...defaultBrowserViewport, devicePixelRatio: 1 };
    let context: ElectronBrowserContext;
    let closeContext: () => Promise<void>;
    let guest: LocalGuest | undefined;
    if (input.profileId) {
      if (
        !this.#localProfileRoot ||
        !binding ||
        binding.engine !== "electron" ||
        binding.profileId !== input.profileId ||
        binding.runnerId !== input.runnerId ||
        binding.deploymentId !== input.deploymentId
      )
        throw new Error("This profile is not on this computer.");
      const browser = await this.launch({
        initialViewport,
        partitionKey: `profile:${binding.profileId}`,
        storage: {
          kind: "local",
          binding,
          directory: path.join(this.#localProfileRoot, "profiles", binding.profileId, "native"),
        },
      });
      closeContext = () => browser.close();
      context = browser.context as ElectronBrowserContext;
      try {
        if (this.#stopping || !current()) throw new Error("This computer is no longer available.");
        await browser.profile!.admit();
      } catch (error) {
        await closeContext();
        throw error;
      }
    } else {
      if (binding) throw new Error("Guest cannot use a saved profile.");
      const existingGuest = this.#guest;
      if (
        existingGuest &&
        (existingGuest.deploymentId !== input.deploymentId ||
          existingGuest.runnerId !== input.runnerId)
      )
        throw new Error("Guest belongs to another computer.");
      guest = existingGuest ?? {
        session: electronSession.fromPartition(`opensteer-human-guest-${randomUUID()}`, {
          cache: false,
        }),
        tabs: 0,
        deploymentId: input.deploymentId,
        runnerId: input.runnerId,
      };
      this.#configureSession(guest.session, false);
      context = this.#context(guest.session, initialViewport);
      if (!existingGuest) this.#guest = guest;
      closeContext = () => context.close();
    }
    // A popup outlives its opener. The context belongs to this whole family,
    // while the in-memory Guest partition is shared across families.
    let pages = 0;
    const cleanup = async () => {
      const wipe = guest && !guest.tabs;
      if (wipe && this.#guest === guest) this.#guest = undefined;
      try {
        if (!pages) await closeContext();
      } finally {
        if (wipe && guest)
          await Promise.allSettled([guest.session.clearCache(), guest.session.clearStorageData()]);
      }
    };
    const track = (tabId: BrowserSurfaceId, page: ElectronBrowserPage) => {
      const local = new LocalDesktopPage(tabId, page, runtime, binding?.profileId ?? null);
      page.localTab = local;
      pages++;
      if (guest) guest.tabs++;
      this.#localPages.set(tabId, { local, page, session: context.profileSession, binding });
      page.onClose(() => {
        this.#localPages.delete(tabId);
        pages--;
        if (guest) guest.tabs--;
        const done = cleanup().catch(() => this.#onPageCleanupFailure?.());
        this.#localCleanup.add(done);
        void done.finally(() => this.#localCleanup.delete(done));
      });
      return local;
    };
    try {
      if (this.#localPages.has(input.tabId)) throw new Error("This tab is already open.");
      if (this.#stopping || !current()) throw new Error("This computer is no longer available.");
      const page = context.createLocalPage((child, opener) => {
        if (this.#stopping || !current() || !opener.localTab?.onPopup) {
          void child.close().catch(() => this.#onPageCleanupFailure?.());
          return;
        }
        opener.localTab.onPopup(track(createLocalTabId(), child));
      });
      const local = track(input.tabId, page);
      // This is the first real navigation. Its network result never gates placement.
      void page.nativeSurface.navigate(input.url).catch(() => undefined);
      return local;
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  async launch(request: BrowserLaunchRequest, signal?: AbortSignal): Promise<LaunchedBrowser> {
    signal?.throwIfAborted();
    const id = this.#initialSurface?.();
    const held = id && this.#localPages.get(id);
    if (held) {
      if (request.storage.kind === "guest" && !held.binding) {
        // The actual Guest tab owns the in-memory jar. A relay losing its
        // attachment must neither erase the jar nor start a blank renderer.
        return new ElectronLaunchedBrowser(
          this.#context(held.session, request.initialViewport, request.authenticator),
          held.session,
          this.#clipboard,
          this.#clipboard ? undefined : this.#clipboardWrites,
          undefined,
          undefined,
          true,
        );
      }
      if (
        request.storage.kind !== "local" ||
        !held.binding ||
        !sameLocalBinding(held.binding, request.storage.binding)
      )
        throw new Error("The local tab belongs to another partition.");
    }
    signal?.throwIfAborted();
    if (request.storage.kind === "local") {
      await requireElectronLocalProfiles();
      signal?.throwIfAborted();
      const started = performance.now();
      const timing: PageOpenTiming = (stage) =>
        this.#onLocalProfileOpenTiming?.({ stage, elapsedMs: performance.now() - started });
      const profile = acquireElectronLocalProfile({
        ...request.storage,
        root: this.#localProfileRoot,
        extensionPreloads: extensionPreloadPaths(this.#pagePolicyPreloadPath),
        ...(this.#onLocalProfileDiagnostic ? { onDiagnostic: this.#onLocalProfileDiagnostic } : {}),
        configure: (session, gate) =>
          this.#configureSession(
            session,
            request.authenticator !== undefined || this.#authenticator !== undefined,
            gate,
          ),
      });
      timing("session-created");
      const sharedOwner = profile.hasContexts;
      let context: ElectronBrowserContext | undefined;
      const cancel = () => {
        if (sharedOwner) void context?.close().catch(() => undefined);
        else void profile.retire().catch(() => undefined);
      };
      const removeCancellation = () => signal?.removeEventListener("abort", cancel);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      try {
        await withTimeout(profile.ready(), 5_000, {
          ...(signal ? { signal } : {}),
          timeoutError: () => new Error("Browser profile restore timed out. Retry to reopen it."),
        });
        signal?.throwIfAborted();
        timing("mirror-restored");
        this.#configureSession(
          profile.session,
          request.authenticator !== undefined || this.#authenticator !== undefined,
          profile.gate,
        );
        context = this.#context(
          profile.session,
          request.initialViewport,
          request.authenticator ?? this.#authenticator,
          profile,
          timing,
        );
        const browser = new ElectronLaunchedBrowser(
          context,
          profile.session,
          this.#clipboard,
          this.#clipboard ? undefined : this.#clipboardWrites,
          profile,
          {
            admitted: () => {
              signal?.throwIfAborted();
              removeCancellation();
              timing("admitted");
            },
            closed: removeCancellation,
          },
        );
        signal?.throwIfAborted();
        return browser;
      } catch (error) {
        removeCancellation();
        if (!sharedOwner)
          void profile
            .retire(signal?.aborted ? "cancelled" : "startup-failed", error)
            .catch(() => undefined);
        await context?.close().catch(() => undefined);
        throw error;
      }
    }
    const authenticator = request.authenticator ?? this.#authenticator;
    const partition = electronBrowserPartition(request.partitionKey);
    const profileSession = electronSession.fromPartition(partition, {
      cache: true,
    });
    this.#configureSession(profileSession, authenticator !== undefined);
    await Promise.all([profileSession.clearCache(), profileSession.clearStorageData()]);
    const context = this.#context(profileSession, request.initialViewport, authenticator);
    try {
      // Guest begins on a blank page before it receives attach authority.
      await context.createPage();
      signal?.throwIfAborted();
      return new ElectronLaunchedBrowser(
        context,
        profileSession,
        this.#clipboard,
        this.#clipboard ? undefined : this.#clipboardWrites,
      );
    } catch (error) {
      await context.close().catch(() => undefined);
      await Promise.allSettled([profileSession.clearCache(), profileSession.clearStorageData()]);
      throw error;
    }
  }

  #context(
    profileSession: Session,
    viewport: Viewport,
    authenticator?: PasskeyAuthenticator,
    localProfile?: ElectronLocalProfile,
    onPageTiming?: PageOpenTiming,
  ): ElectronBrowserContext {
    const context: ElectronBrowserContext = new ElectronBrowserContext({
      wakeSeeds: this.#wakeSeeds,
      pageBridge: this.#pageBridge,
      mediaCapture: this.#mediaCapture,
      onPageCleanupFailure: this.#onPageCleanupFailure,
      onProfileRefused: this.#onProfileRefused,
      protection: (contents) => this.#protection(contents),
      createView: (options, opener, timing, startRenderer) =>
        this.#views.create(options, opener, viewport, timing, startRenderer),
      createHelper: (options) => this.#views.createHelper(options),
      onConnectionWebContents: (id, controlled) => {
        if (controlled) this.#connectionWebContents.add(id);
        else this.#connectionWebContents.delete(id);
      },
      setHomeAddresses: async (home, leave) => {
        this.#home = home;
        this.#leave.set(context, leave);
        // A page opened before the Home first said where it is may have signed in to it here.
        if (home.empty || this.#toldSessions.has(profileSession)) return;
        this.#toldSessions.add(profileSession);
        await forgetHomeSessionCookies(profileSession).catch(() => undefined);
      },
      profileSession,
      adopt: async (surfaceId) => {
        const id = surfaceId ?? this.#initialSurface?.();
        const entry = id && this.#localPages.get(id);
        if (!entry) return null;
        if (
          entry.session !== profileSession ||
          (entry.binding
            ? !localProfile || !sameLocalBinding(entry.binding, localProfile.binding)
            : !!localProfile)
        )
          throw new Error("The local tab belongs to another partition.");
        await entry.local.borrow();
        return entry;
      },
      ...(authenticator ? { authenticator } : {}),
      ...(localProfile ? { localProfile } : {}),
      ...(onPageTiming ? { onPageTiming } : {}),
    });
    context.onClose(() => this.#leave.delete(context));
    return context;
  }

  /**
   * Every agent leaves the tab, in each context that has it: two can share a borrowed one. The
   * debugger goes with them, at once, so the page waits for nothing an agent could hold up.
   */
  #leaveToPerson(webContentsId: number): void {
    let page: ElectronBrowserPage | undefined;
    for (const [context, leave] of this.#leave) {
      const held = context.pageOf(webContentsId);
      if (!held) continue;
      page = held;
      // An agent is on it only by its target, which its attach has read.
      const left = held.knownTargetId ? leave(held.knownTargetId) : held.targetId().then(leave);
      void left.catch(() => undefined);
    }
    page?.endAgentWork();
  }

  #configureSession(
    profileSession: Session,
    provider: boolean,
    requestGate?: BrowserSessionRequestGate,
  ): void {
    if (requestGate) bindBrowserSessionRequestGate(profileSession, requestGate);
    if (this.#configuredSessions.has(profileSession)) {
      updateBrowserPasskeyPolicy(profileSession, provider);
      return;
    }
    applyBrowserSessionPolicy(profileSession, {
      acceptLanguages: browserAcceptLanguages(app.getPreferredSystemLanguages()),
      browserProductToken: this.#browserProductToken,
      isConnectionWebContents: (id) => this.#connectionWebContents.has(id),
      onClipboardWriteRequest: (id) => this.#clipboardWrites.prepareWriteRequest(id),
      homeAddresses: () => this.#home,
      onOwnPage: (id) => this.#leaveToPerson(id),
      onMainFrameRequest: (id, method) => {
        if (this.#methods.has(id)) this.#methods.set(id, method);
      },
      onUploadRequest: (id, requestId) => {
        if (this.#methods.has(id)) this.#uploads.set(requestId, id);
      },
      onRequestFinished: (requestId) => this.#uploads.delete(requestId),
      provider,
      downloads: this.#downloads,
      pagePolicyPreloadPath: this.#pagePolicyPreloadPath,
      ...(requestGate ? { requestGate } : {}),
    });
    this.#configuredSessions.add(profileSession);
    // A profile from before G1 may hold this Home's session cookie: it goes, once (G1).
    void forgetHomeSessionCookies(profileSession).catch(() => undefined);
  }

  #protection(contents: WebContents) {
    const contentsId = contents.id;
    this.#methods.set(contentsId, "GET");
    contents.once("destroyed", () => {
      this.#methods.delete(contentsId);
      for (const [requestId, id] of this.#uploads)
        if (id === contentsId) this.#uploads.delete(requestId);
    });
    return {
      method: () => this.#methods.get(contents.id) ?? "GET",
      uploading: () => [...this.#uploads.values()].includes(contents.id),
      downloading: () => this.#downloads.active?.(contents.id) === true,
    };
  }
}

function linuxRendererRss(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    return Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1]) || null;
  } catch {
    // A renderer can exit between the census and the memory read.
    return null;
  }
}

/**
 * Keeps every browser page attached to its own non-interactive resting window.
 * A page can be reparented into the app for native presentation. A fully
 * transparent visible host keeps demanded pages compositing for CDP screencasts
 * wherever Electron implements window opacity. Hosts without capture or agent
 * demand stay hidden and background-throttled. Linux hosts remain hidden.
 */
interface ElectronBrowserView {
  readonly initialLoad?: Promise<void>;
  readonly view: WebContentsView;
  readonly host: BaseWindow;
}

export interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElectronPagePresentation {
  readonly view: WebContentsView;
  waitForPaint(signal?: AbortSignal): Promise<void>;
  mount(
    window: BaseWindow,
    stage: WindowRect,
    onPlaced: (placement: NativePlacement) => void,
    options?: NativeStageOptions & { readonly hidden?: boolean },
  ): void;
  invalidateSurface(): Promise<void>;
  setStage(stage: WindowRect, options?: Pick<NativeStageOptions, "focused">): void;
  /**
   * The window this page is mounted in went out of sight. A parked page rests
   * in its own host so it still composites for a phone's Watch and an agent's
   * screencast; unparking puts it back where the window shows it.
   */
  setParked(parked: boolean): void;
  unmount(): void;
  inputOutstanding(): boolean;
  takeContextMenuTrigger(): "person" | "agent" | null;
  openInNewTab(
    url: string,
    options?: { readonly background?: boolean; readonly referrer?: string },
  ): void;
  isFullscreen(): boolean;
  exitFullscreen(): Promise<void>;
}

export interface NativeStageOptions {
  readonly focused: boolean;
  readonly holdsSize?: (holder: string) => boolean;
}

export interface NativePlacement {
  readonly bounds: WindowRect;
  readonly crop: { readonly right: boolean; readonly bottom: boolean };
  readonly emulation: CdpParameters | null;
  readonly parked: boolean;
  /** True only when parked because a remote or unfocused viewport overflows the stage. */
  readonly overflowParked?: boolean;
}

/** How far inside the stage an overflow-parked viewport must fit before it returns to the window. */
const overflowExitMarginPx = 8;

export function nativePlacement(
  mount: ({ readonly stage: WindowRect } & NativeStageOptions) | null,
  geometry: PageGeometry,
  options: {
    readonly hidden?: boolean;
    readonly sizeHolder?: string | null;
    /** Already parked for overflow: a size that wavers at the stage's edge keeps it there. */
    readonly wasOverflowParked?: boolean;
  } = {},
): NativePlacement {
  const holder = options.sizeHolder;
  const remote = holder != null && !mount?.holdsSize?.(holder);
  // A local unfocused window whose panel closed returns to its exact stage size;
  // do not leave it parked while remote-held views keep the 8 px jitter margin.
  const localExactFit =
    !remote &&
    mount !== null &&
    geometry.person.width <= mount.stage.width &&
    geometry.person.height <= mount.stage.height &&
    (geometry.person.width === mount.stage.width || geometry.person.height === mount.stage.height);
  const margin = options.wasOverflowParked && !localExactFit ? overflowExitMarginPx : 0;
  const overflow =
    mount !== null &&
    (geometry.person.width > mount.stage.width - margin ||
      geometry.person.height > mount.stage.height - margin);
  const overflowParked = overflow && (remote || !mount.focused);
  const parked = !mount || options.hidden === true || overflowParked;
  const stage = parked ? undefined : mount.stage;
  const layout = pageViewport(geometry);
  const width = stage ? Math.min(stage.width, layout.width) : layout.width;
  const height = stage ? Math.min(stage.height, layout.height) : layout.height;
  const crop = {
    right: !!stage && layout.width > stage.width,
    bottom: !!stage && layout.height > stage.height,
  };
  // The view keeps the display's native raster density even when its CSS
  // screen is the size of a phone. An agent's metrics take precedence.
  const emulation =
    geometry.agent ??
    (geometry.person.mobile
      ? {
          ...layout,
          deviceScaleFactor: 0,
          mobile: true,
          screenWidth: layout.width,
          screenHeight: layout.height,
        }
      : crop.right || crop.bottom
        ? { ...layout, deviceScaleFactor: 0, mobile: false }
        : null);
  return {
    bounds: {
      x: stage ? stage.x + Math.floor((stage.width - width) / 2) : 0,
      y: stage?.y ?? 0,
      width,
      height,
    },
    crop,
    parked,
    overflowParked,
    // Native bounds own visible size. Letting CDP resize the widget also caches
    // its old size, which Chromium restores on clear even after a native resize.
    emulation: emulation && { ...emulation, dontSetVisibleSize: true },
  };
}

export function electronPagePresentation(page: BrowserPage): ElectronPagePresentation | null {
  return page instanceof ElectronBrowserPage && !page.isClosed() ? page : null;
}

// Electron's native disposal is scoped to this WebContents even when its
// renderer process is shared with another page.
function destroyWebContents(contents: WebContents): void {
  (contents as WebContents & { destroy(): void }).destroy();
}

class ElectronBrowserViewPool {
  #closed = false;
  readonly #views = new Map<WebContentsView, BaseWindow>();
  /**
   * Storage helpers never draw and live for one save or restore, at most
   * three at a time per profile, so they take no page slot: a save never
   * fails or crowds out pages because many pages are open.
   */
  readonly #helpers = new Set<WebContentsView>();

  contents(): ReadonlySet<WebContents> {
    return new Set(
      [...this.#views.keys(), ...this.#helpers].flatMap((view) =>
        view.webContents ? [view.webContents] : [],
      ),
    );
  }

  close(): void {
    this.#closed = true;
    for (const view of this.#views.keys()) {
      const contents = view.webContents;
      if (contents && !contents.isDestroyed()) destroyWebContents(contents);
    }
    for (const view of this.#helpers) {
      const contents = view.webContents;
      if (contents && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
    }
  }

  /** A view for hidden storage work; a native window per helper costs more than its load. */
  createHelper(options: ElectronBrowserViewOptions): WebContentsView {
    if (this.#closed) throw new Error("The Electron browser is stopping.");
    const view = new WebContentsView(options);
    this.#helpers.add(view);
    view.webContents.once("destroyed", () => this.#helpers.delete(view));
    return view;
  }

  create(
    options: ElectronBrowserViewOptions,
    opener: WebContentsView | null,
    restingBounds: { readonly height: number; readonly width: number },
    timing?: PageOpenTiming,
    startRenderer = false,
  ): ElectronBrowserView {
    if (this.#closed) throw new Error("The Electron browser is stopping.");
    const view = new WebContentsView(options);
    timing?.("web-contents-view-created");
    const size = opener?.getBounds() ?? restingBounds;
    const bounds = { height: Math.round(size.height), width: Math.round(size.width) };
    let host: BaseWindow | null = null;
    let initialLoad: Promise<void> | undefined;
    try {
      if (startRenderer) {
        // The Session preload guards this blank before the page debugger attaches.
        initialLoad = view.webContents.loadURL("about:blank");
        timing?.("blank-navigation-submitted");
        void initialLoad.catch(() => undefined);
      }
      const transparentRestingHost = process.platform !== "linux";
      host = new BaseWindow({
        ...desktopPanelOptions(),
        ...bounds,
        enableLargerThanScreen: true,
        focusable: false,
        ...(transparentRestingHost ? { opacity: 0 } : {}),
      });
      host.setIgnoreMouseEvents(true);
      host.contentView.addChildView(view);
      // Hiding the child view gives its renderer a zero-size viewport. The
      // resting host owns visibility; even an undrawn tab needs real layout.
      view.setBounds({ ...bounds, x: 0, y: 0 });
      // Unviewed pages stay hidden, as normal background tabs do. Capture or
      // an attached agent explicitly acquires compositing demand below.
    } catch (error) {
      if (host && !host.isDestroyed()) host.destroy();
      if (!view.webContents.isDestroyed()) {
        view.webContents.close({ waitForBeforeUnload: false });
      }
      throw error;
    }
    if (!host) throw new Error("Electron failed to create a browser resting host.");
    const restingHost = host;
    this.#views.set(view, restingHost);
    view.webContents.once("destroyed", () => {
      this.#views.delete(view);
      if (!restingHost.isDestroyed()) restingHost.destroy();
    });
    timing?.("resting-host-created");
    return { view, host: restingHost, ...(initialLoad ? { initialLoad } : {}) };
  }
}

type StorageCommand = (method: string, parameters?: Record<string, unknown>) => Promise<unknown>;

interface ElectronBrowserViewOptions {
  readonly webContents?: WebContents;
  readonly webPreferences?: WebPreferences;
}

type ElectronPopupWindowOptions = BrowserWindowConstructorOptions & {
  readonly webContents?: WebContents;
};

class ElectronLaunchedBrowser implements LaunchedBrowser {
  readonly clipboard?: EngineClipboard;
  readonly clipboardWrites?: PageClipboardWriter;
  readonly cdp: BrowserCdpBackend;
  readonly context: ElectronBrowserContext;
  readonly #events = new EventEmitter();
  readonly #profileSession: Session;
  readonly #borrowedGuest: boolean;
  #closePromise: Promise<void> | null = null;
  readonly #localProfile: ElectronLocalProfile | undefined;
  readonly #onProfileClose: (() => void) | undefined;
  readonly profile?: NonNullable<LaunchedBrowser["profile"]>;
  #admitted = false;
  #closedNotified = false;

  constructor(
    context: ElectronBrowserContext,
    profileSession: Session,
    clipboard?: EngineClipboard,
    clipboardWrites?: PageClipboardWriter,
    localProfile?: ElectronLocalProfile,
    lifecycle?: { admitted(): void; closed(): void },
    borrowedGuest = false,
  ) {
    this.#borrowedGuest = borrowedGuest;
    if (clipboard) this.clipboard = clipboard;
    if (clipboardWrites) this.clipboardWrites = clipboardWrites;
    this.#localProfile = localProfile;
    this.#onProfileClose = lifecycle?.closed;
    if (localProfile)
      this.profile = {
        ready: () => localProfile.ready(),
        admit: async (signal) => {
          if (this.#closePromise) throw new Error("Electron browser profile is closed.");
          await localProfile.admit(signal);
          if (!this.#admitted) {
            lifecycle?.admitted();
            this.#admitted = true;
          }
        },
      };
    this.context = context;
    context.onClose(() => this.#notifyClosed());
    this.#profileSession = profileSession;
    this.cdp = new ElectronBrowserCdpBackend(context);
  }

  replaceSiteCookies(
    site: string,
    cookies: readonly BrowserCookie[],
    deadline: AbortSignal,
  ): Promise<void> {
    return this.context.replaceSiteCookies(site, cookies, deadline);
  }

  readCookies(deadline: AbortSignal): Promise<readonly unknown[]> {
    return this.context.readCookies(deadline);
  }

  get siteStorage(): SiteStorage | undefined {
    return this.#localProfile && this.context.siteStorage;
  }

  onClose(listener: () => void): void {
    this.#events.on("close", listener);
  }

  offClose(listener: () => void): void {
    this.#events.off("close", listener);
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#close().catch((error: unknown) => {
      this.#closePromise = null;
      throw error;
    });
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    const failures: unknown[] = [];
    await (this.cdp as ElectronBrowserCdpBackend).close().catch((error) => failures.push(error));
    try {
      await this.context.close();
      // Save only after the closing pages had their last chance to write.
      await (this.#localProfile
        ? this.#finalSave(this.#localProfile)
        : this.#borrowedGuest
          ? undefined
          : Promise.all([
              this.#profileSession.clearCache(),
              this.#profileSession.clearStorageData(),
            ]));
    } catch (error) {
      failures.push(error);
    } finally {
      this.#notifyClosed();
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length)
      throw new AggregateError(failures, "Electron browser close did not complete cleanly.");
  }

  async #finalSave(profile: ElectronLocalProfile): Promise<void> {
    if (!this.#admitted || profile.retired) return;
    let saving = true;
    try {
      await withTimeout(
        (async () => {
          await this.#profileSession.cookies.flushStore();
          if (saving && !profile.retired) await profile.mirror.flush();
        })(),
        5_000,
        { timeoutError: () => new Error("Browser profile final save timed out.") },
      );
    } catch (cause) {
      if (profile.retired) return;
      throw new BrowserRuntimeError(
        "conflict",
        "Browser profile storage is unavailable. The profile was preserved.",
        { cause, reason: "browser-profile-persistence-failed" },
      );
    } finally {
      saving = false;
    }
  }

  #notifyClosed(): void {
    if (this.#closedNotified) return;
    this.#closedNotified = true;
    this.#onProfileClose?.();
    this.#events.emit("close");
    this.#events.removeAllListeners();
  }
}

interface ElectronBrowserContextOptions {
  readonly onPageCleanupFailure?: (() => void) | undefined;
  readonly onProfileRefused?: ElectronBrowserLauncherOptions["onProfileRefused"];
  readonly wakeSeeds: WakeSeeds;
  readonly pageBridge: ElectronPageBridge;
  readonly mediaCapture: TabCaptureLease | undefined;
  readonly protection: (contents: WebContents) => {
    method(): string;
    uploading(): boolean;
    downloading(): boolean;
  };
  readonly authenticator?: PasskeyAuthenticator;
  readonly createView: (
    options: ElectronBrowserViewOptions,
    opener: WebContentsView | null,
    timing?: PageOpenTiming,
    startRenderer?: boolean,
  ) => ElectronBrowserView;
  readonly createHelper: (options: ElectronBrowserViewOptions) => WebContentsView;
  readonly onConnectionWebContents?: (webContentsId: number, controlled: boolean) => void;
  /**
   * This Home's addresses, as the Home last told this browser: kept by the launcher for every
   * profile session it configures (G1). Required: no context of a browser the Home owns exists
   * without it, a Guest's or a saved profile's.
   */
  readonly setHomeAddresses: (home: ThisHomeAddressSet, leave: LeaveToPerson) => Promise<void>;
  readonly profileSession: Session;
  readonly localProfile?: ElectronLocalProfile;
  readonly adopt?: (
    id?: BrowserSurfaceId,
  ) => Promise<{ local: LocalDesktopPage; page: ElectronBrowserPage } | null>;
  readonly onPageTiming?: PageOpenTiming;
}

class ElectronBrowserContext implements BrowserContext {
  readonly #options: ElectronBrowserContextOptions;
  isConnected(): boolean {
    return !this.#closed;
  }
  readonly #authenticator: PasskeyAuthenticator | undefined;
  // Popups inherit the session preload preferences before a page wrapper exists.
  // A random name per isolated browser context covers that first-document race.
  readonly #providerConfig: BrowserPagePolicyConfig;
  readonly #createView: ElectronBrowserContextOptions["createView"];
  readonly #createHelper: ElectronBrowserContextOptions["createHelper"];
  readonly #events = new EventEmitter();
  readonly #pages = new Set<ElectronBrowserPage>();
  readonly #pagesByTargetId = new Map<string, ElectronBrowserPage>();
  readonly #connectionControlledTargets = new Set<string>();
  readonly #handOffs = new Set<(page: BrowserPage, opener: BrowserPage | null) => void>();
  readonly #profileSession: Session;
  readonly #localProfile: ElectronLocalProfile | undefined;
  readonly #untrack: (() => void) | undefined;
  #closePromise: Promise<void> | undefined;
  #closed = false;
  #onPageTiming: PageOpenTiming | undefined;
  readonly #storageViews = new Set<WebContentsView>();
  readonly #displayChanged = () => {
    for (const page of this.#pages) page.displayChanged();
  };

  constructor(options: ElectronBrowserContextOptions) {
    this.#options = options;
    this.#authenticator = options.authenticator;
    this.#providerConfig = options.authenticator ? createPasskeyProviderConfig() : undefined;
    this.#createView = options.createView;
    this.#createHelper = options.createHelper;
    this.#profileSession = options.profileSession;
    this.#localProfile = options.localProfile;
    this.#onPageTiming = options.onPageTiming;
    this.#untrack = options.localProfile?.trackContext(() => this.close());
    screen.on("display-metrics-changed", this.#displayChanged);
    screen.on("display-added", this.#displayChanged);
    screen.on("display-removed", this.#displayChanged);
  }
  /** This Home's addresses, from its ticket or a route change (G1). */
  setHomeAddresses(home: ThisHomeAddressSet, leave: LeaveToPerson): Promise<void> {
    return this.#options.setHomeAddresses(home, leave);
  }

  /** A tab of this context, by its WebContents. */
  pageOf(webContentsId: number): ElectronBrowserPage | undefined {
    return [...this.#pages].find(
      (page) => !page.isClosed() && page.webContentsId === webContentsId,
    );
  }

  pages(): BrowserPage[] {
    return [...this.#pages].filter((page) => !page.isClosed());
  }

  /** The saved profile's Chrome extensions; Guest has none. */
  get extensions(): ProfileExtensions | null {
    return this.#localProfile?.extensions ?? null;
  }

  get profileSession() {
    return this.#profileSession;
  }

  #localChild?: (child: ElectronBrowserPage, opener: ElectronBrowserPage) => void;

  createLocalPage(
    onChild: (child: ElectronBrowserPage, opener: ElectronBrowserPage) => void,
  ): ElectronBrowserPage {
    this.#localChild = onChild;
    this.#localProfile?.assertAdmitted();
    return this.#newPage(null, { webPreferences: this.#securePreferences() });
  }

  readonly #borrowed = new Set<ElectronBrowserPage>();
  readonly #followed = new Map<ElectronBrowserPage, () => void>();

  async createPage(options?: {
    readonly surfaceId?: BrowserSurfaceId;
    readonly signal?: AbortSignal;
    readonly restore?: unknown;
    readonly own?: (page: BrowserPage) => void;
  }): Promise<BrowserPage> {
    await this.#localProfile?.ready();
    this.#assertOpen();
    this.#localProfile?.assertAdmitted();
    const restore =
      options?.restore === undefined ? null : ElectronPageRestoreSchema.parse(options.restore);
    if (!restore && options?.own) {
      const entry = await this.#options.adopt?.(options.surfaceId);
      if (entry) return this.#takeIn(entry, options.own, options.signal);
    }
    const timing = this.#onPageTiming;
    this.#onPageTiming = undefined;
    timing?.("page-create-started");
    const page = this.#newPage(
      null,
      {
        webPreferences: this.#securePreferences(restore !== null),
      },
      timing,
      restore === null,
    );
    options?.own?.(page);
    try {
      // Electron needs a renderer to answer Page.enable. Start it while target
      // identity and ledger ownership are established; the real navigation may
      // supersede this blank load before it finishes.
      if (restore) {
        this.#options.wakeSeeds.offer(page.view.webContents, restore.sessionStorage);
        page.restoreHistory(restore.entries, restore.index);
      } else {
        const loading = page.initialLoad ?? page.loadInitialUrl("about:blank");
        void loading.then(() => timing?.("blank-loaded")).catch(() => undefined);
      }
      await this.#announcePage(page);
      timing?.("page-announced");
      timing?.("first-page-created");
      return page;
    } catch (error) {
      await page.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Takes a desktop tab, already open, into this context until its session gives it back. Its
   * owner is settled before anyone hears of it, and no page here opened it, whichever tab it came
   * from. Either all of this happens or the tab goes back as it was.
   */
  async #takeIn(
    { local, page }: { local: LocalDesktopPage; page: ElectronBrowserPage },
    own: (page: BrowserPage) => void,
    signal: AbortSignal | undefined,
  ): Promise<BrowserPage> {
    const release = () => local.release();
    local.onRelease = () => {
      this.#borrowed.delete(page);
      page.offClose(release);
      this.#unfollow(page);
      this.#pages.delete(page);
      for (const [targetId, held] of this.#pagesByTargetId) {
        if (held !== page) continue;
        this.#pagesByTargetId.delete(targetId);
        // It leaves as it came: told here, though the tab itself lives on in its window.
        this.#events.emit("target", "Target.targetDestroyed", { targetId });
      }
      page.setConnectionControlled(false);
    };
    this.#borrowed.add(page);
    page.onClose(release);
    try {
      this.#assertOpen();
      signal?.throwIfAborted();
      if (page.isClosed()) throw new Error("This local page closed.");
      this.#pages.add(page);
      own(page);
      for (const listener of this.#handOffs) listener(page, null);
      await this.#announcePage(page);
      return page;
    } catch (error) {
      release();
      throw error;
    }
  }

  onPage(listener: (page: BrowserPage) => void): void {
    this.#events.on("page", listener);
  }

  onPopup(listener: (targetId: string, openerId: string) => void): () => void {
    this.#events.on("popup", listener);
    return () => this.#events.off("popup", listener);
  }

  handOff(listener: (page: BrowserPage, opener: BrowserPage | null) => void): () => void {
    this.#handOffs.add(listener);
    for (const page of this.#pages)
      if (!page.isClosed()) listener(page, this.#borrowed.has(page) ? null : page.openerPage);
    return () => this.#handOffs.delete(listener);
  }

  offPage(listener: (page: BrowserPage) => void): void {
    this.#events.off("page", listener);
  }

  onClose(listener: () => void): void {
    this.#events.on("close", listener);
  }

  onTargetEvent(listener: (method: string, parameters: CdpParameters) => void): () => void {
    this.#events.on("target", listener);
    return () => this.#events.off("target", listener);
  }

  async replaceSiteCookies(
    site: string,
    cookies: readonly BrowserCookie[],
    deadline: AbortSignal,
  ): Promise<void> {
    deadline.throwIfAborted();
    // Invalid sign-in input cannot compromise the persistent store or its mirror lane.
    siteCookieReplacementBatch(site, [], cookies);
    const replace = async () =>
      this.#withCookieTarget(deadline, async (command) => {
        // This target addresses the Session's complete jar without loading a document.
        const live = asRecord(await command("Network.getAllCookies")).cookies;
        const batch = siteCookieReplacementBatch(site, Array.isArray(live) ? live : [], cookies);
        if (batch.length === 0) return;
        deadline.throwIfAborted();
        await command("Network.setCookies", { cookies: batch });
      });
    if (this.#localProfile) {
      await this.#localProfile.mirror.mutate(async () => {
        await replace();
        await this.#profileSession.cookies.flushStore();
      }, deadline);
    } else await replace();
  }

  readCookies(deadline: AbortSignal): Promise<readonly unknown[]> {
    return this.#withCookieTarget(deadline, async (command) => {
      const live = asRecord(await command("Network.getAllCookies")).cookies;
      return Array.isArray(live) ? live : [];
    });
  }

  readonly siteStorage = new SiteStorage({
    openStoragePage: async () => {
      await this.#localProfile?.ready();
      this.#assertOpen();
      const view = this.#createHelper({ webPreferences: this.#securePreferences() });
      this.#storageViews.add(view);
      const contents = view.webContents;
      const close = async () => {
        this.#profileSession.flushStorageData();
        this.#storageViews.delete(view);
        if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      };
      const inspector = contents.debugger;
      try {
        // A view that never loaded has no page process, and Page.enable would wait for ever.
        await contents.loadURL("about:blank");
        inspector.attach("1.3");
      } catch (error) {
        await close();
        throw error;
      }
      return {
        send: (method, parameters) => inspector.sendCommand(method, parameters),
        on: (method, listener) =>
          inspector.on("message", (_event, name, parameters) => {
            if (name === method) listener(parameters);
          }),
        close,
      };
    },
    openAddresses: () => {
      const ours = new Set([...this.#storageViews].map((view) => view.webContents));
      return webContents
        .getAllWebContents()
        .filter((contents) => contents.session === this.#profileSession && !ours.has(contents))
        .map((contents) => contents.getURL());
    },
  });

  close(): Promise<void> {
    this.#closePromise ??= this.#close().catch((error: unknown) => {
      this.#closePromise = undefined;
      throw error;
    });
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    if (!this.#closed) {
      this.#closed = true;
      this.#events.emit("close");
      screen.off("display-metrics-changed", this.#displayChanged);
      screen.off("display-added", this.#displayChanged);
      screen.off("display-removed", this.#displayChanged);
      this.#events.removeAllListeners();
    }
    for (const view of this.#storageViews) {
      const contents = view.webContents;
      if (contents && !contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
    }
    const owned = [...this.#pages].filter((page) => !this.#borrowed.has(page));
    for (const page of owned) page.endWithContext();
    const results = await Promise.allSettled(owned.map((page) => page.close()));
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length)
      throw new AggregateError(failures, "Electron browser pages failed to close.");
    this.#untrack?.();
  }

  /** A page asked to close is never found, and no page's target lookup delays another's. */
  pageByTargetId(targetId: string): Promise<ElectronBrowserPage | null> {
    return pageWithTarget(
      this.#pages,
      targetId,
      targetLookupMs,
      (page) => !page.isClosed() && !page.closeRequested,
    );
  }

  /**
   * Authoritative target-level connection control driven solely by the router's retain/release
   * counts (S-e). Syncs immediately when the page is indexed, or applies the current authoritative
   * state once `pageByTargetId` resolves so concurrent flips never land out of order.
   */
  setTargetConnectionControlled(targetId: string, controlled: boolean): void {
    if (controlled) this.#connectionControlledTargets.add(targetId);
    else this.#connectionControlledTargets.delete(targetId);
    const known = this.#pagesByTargetId.get(targetId);
    if (known) {
      known.setConnectionControlled(controlled);
      return;
    }
    void this.pageByTargetId(targetId)
      .then((page) => {
        if (!page) return;
        this.#pagesByTargetId.set(targetId, page);
        page.setConnectionControlled(this.#connectionControlledTargets.has(targetId));
      })
      .catch(() => undefined);
  }

  async targetInfos(): Promise<Record<string, unknown>[]> {
    return Promise.all(
      [...this.#pages].filter((page) => !page.isClosed()).map((page) => page.targetInfo()),
    );
  }

  #newPage(
    opener: ElectronBrowserPage | null,
    options: ElectronBrowserViewOptions,
    timing?: PageOpenTiming,
    startRenderer = false,
    handOffOpener: ElectronBrowserPage | null = opener,
  ): ElectronBrowserPage {
    this.#assertOpen();
    const page = new ElectronBrowserPage(
      this.#createView(options, opener?.view ?? null, timing, startRenderer),
      opener,
      this.#options.pageBridge,
      this.#authenticator,
      this.#providerConfig,
      timing,
      this.#options.protection,
      this.#options.onPageCleanupFailure,
      this.#options.onProfileRefused,
      (options) => {
        if (this.#closed) return;
        try {
          this.#openChildPage(page, options);
        } catch {
          /* A session closing concurrently owns its own teardown. */
        }
      },
      this.#options.onConnectionWebContents,
      this.#options.mediaCapture,
    );
    this.#pages.add(page);
    for (const listener of this.#handOffs) listener(page, handOffOpener);
    const extensions = this.#localProfile?.extensions;
    const contents = page.view.webContents;
    const removeTab = extensions?.addTab({
      contents,
      open: (url, active) =>
        this.#openExtensionPage(page, { url, background: !active }).view.webContents,
      close: () => void page.close().catch(() => undefined),
      presentedWindow: () => page.presentedWindow(),
    });
    const removePresented = extensions
      ? page.onPresented(() => extensions.selectTab(contents))
      : undefined;
    page.onClose(() => {
      removeTab?.();
      removePresented?.();
      this.#unfollow(page);
      this.#pages.delete(page);
      for (const [id, entry] of this.#pagesByTargetId) {
        if (entry === page) {
          this.#pagesByTargetId.delete(id);
          this.#connectionControlledTargets.delete(id);
        }
      }
      void page
        .targetId()
        .then((targetId) => {
          this.#pagesByTargetId.delete(targetId);
          this.#connectionControlledTargets.delete(targetId);
          this.#events.emit("target", "Target.targetDestroyed", { targetId });
        })
        .catch(() => undefined);
    });
    const securePreferences = this.#securePreferences();
    page.installPopupHandler(securePreferences, (popupOptions, details) => {
      const popup = this.#openChildPage(page, {
        ...(popupOptions.webContents ? { webContents: popupOptions.webContents } : {}),
        url: details.url,
        background: details.disposition === "background-tab",
        ...(details.referrer?.url ? { referrer: details.referrer } : {}),
      });
      return popup.view.webContents;
    });
    return page;
  }

  /**
   * Opens a tab for a Chrome extension (`chrome.tabs.create`, Web Store external link) with NO
   * opener (`opener = null`), so it is always the person's tab and never joins a connected agent's
   * lineage even when a connected agent's page was active. `sessionAnchor` only attributes the
   * page to this profile's session handoff.
   */
  #openExtensionPage(
    sessionAnchor: ElectronBrowserPage,
    options: {
      readonly url: string;
      readonly background: boolean;
    },
  ): ElectronBrowserPage {
    const child = this.#newPage(
      null,
      { webPreferences: this.#securePreferences() },
      undefined,
      false,
      sessionAnchor,
    );
    child.openedInBackground = options.background;
    if (options.url && options.url !== "about:blank") {
      void child.loadInitialUrl(options.url).catch(() => undefined);
    }
    return this.#announceChild(child, sessionAnchor);
  }

  #openChildPage(
    opener: ElectronBrowserPage,
    options: {
      readonly webContents?: WebContents;
      readonly url: string;
      readonly background: boolean;
      readonly referrer?: string | Electron.Referrer;
    },
  ): ElectronBrowserPage {
    const securePreferences = this.#securePreferences();
    // A view wrapping existing contents resets their preferences unless it is
    // given them again; the next cross-site navigation would apply defaults.
    const child = this.#newPage(
      opener,
      options.webContents
        ? {
            webContents: options.webContents,
            webPreferences: securePreferences,
          }
        : { webPreferences: securePreferences },
    );
    child.openedInBackground = options.background;
    // OpenURLFromTab dispositions (background-tab, foreground-tab, new-window)
    // and context-menu opens supply no pre-created WebContents, so the child
    // loads its target address directly.
    if (!options.webContents && options.url && options.url !== "about:blank") {
      const referrer =
        options.referrer &&
        (typeof options.referrer === "string" ? options.referrer : options.referrer.url)
          ? options.referrer
          : undefined;
      void child
        .loadInitialUrl(options.url, referrer ? { httpReferrer: referrer } : undefined)
        .catch(() => undefined);
    }
    return this.#announceChild(child, opener);
  }

  #announceChild(child: ElectronBrowserPage, opener: ElectronBrowserPage) {
    // Register synchronously, before an opener can close or target lookup can stall.
    this.#localChild?.(child, opener);
    setImmediate(() => {
      void this.#announcePage(child, true).catch(() => child.close());
    });
    return child;
  }

  /** `born`: a page here opened it just now, when it has an opener. */
  async #announcePage(page: ElectronBrowserPage, born = false): Promise<void> {
    const targetInfo = await page.targetInfo();
    const targetId = typeof targetInfo.targetId === "string" ? targetInfo.targetId : undefined;
    if (targetId) {
      this.#pagesByTargetId.set(targetId, page);
      if (this.#connectionControlledTargets.has(targetId)) page.setConnectionControlled(true);
    }
    if (born && targetId && typeof targetInfo.openerId === "string")
      this.#events.emit("popup", targetId, targetInfo.openerId);
    this.#events.emit("target", "Target.targetCreated", { targetInfo });
    if (targetId) this.#tellWhereItGoes(page, targetId);
    this.#events.emit("page", page);
    // S5: if a popup inherited connection control from its opener at creation, but no connected
    // agent retained it when announced (for example after Disconnect), release the inherited flag.
    if (
      targetId &&
      page.isConnectionControlled() &&
      !this.#connectionControlledTargets.has(targetId)
    ) {
      page.setConnectionControlled(false);
    }
  }

  #unfollow(page: ElectronBrowserPage): void {
    const tell = this.#followed.get(page);
    if (!tell) return;
    this.#followed.delete(page);
    page.offMetadataChanged(tell);
  }

  /** As every browser does (`Target.targetInfoChanged`): a client's list of tabs follows it. */
  #tellWhereItGoes(page: ElectronBrowserPage, targetId: string): void {
    if (this.#followed.has(page)) return;
    let telling = false;
    const tell = () => {
      if (telling) return;
      telling = true;
      queueMicrotask(() => {
        telling = false;
        if (page.isClosed()) return;
        void page
          .targetInfo()
          .then((targetInfo) => {
            if (this.#pagesByTargetId.get(targetId) === page)
              this.#events.emit("target", "Target.targetInfoChanged", { targetInfo });
          })
          .catch(() => undefined);
      });
    };
    this.#followed.set(page, tell);
    page.onMetadataChanged(tell);
  }

  #securePreferences(wake = false): WebPreferences {
    return {
      additionalArguments: [
        ...(wake ? ["--opensteer-wake"] : []),
        ...(this.#providerConfig
          ? [`--opensteer-passkey-provider=${JSON.stringify(this.#providerConfig)}`]
          : []),
      ],
      allowRunningInsecureContent: false,
      autoplayPolicy: "document-user-activation-required",
      backgroundThrottling: true,
      contextIsolation: true,
      devTools: false,
      disableHtmlFullscreenWindowResize: true,
      disableBlinkFeatures: browserPageDisabledBlinkFeatures,
      focusOnNavigation: false,
      navigateOnDragDrop: false,
      nodeIntegration: false,
      // Sandboxed frame preload runs in main frames and every subframe/OOPIF. With
      // `sandbox: true`, `nodeIntegration: false`, and `contextIsolation: true`, enabling
      // `nodeIntegrationInSubFrames` exposes zero Node APIs to page scripts while allowing
      // the registered `type: "frame"` preload to execute and exchange IPC in subframes.
      nodeIntegrationInSubFrames: true,
      nodeIntegrationInWorker: false,
      offscreen: false,
      safeDialogs: true,
      sandbox: true,
      session: this.#profileSession,
      webSecurity: true,
      webviewTag: false,
    };
  }

  async #withCookieTarget<T>(
    deadline: AbortSignal,
    operation: (command: StorageCommand) => Promise<T>,
  ): Promise<T> {
    await this.#localProfile?.ready();
    this.#assertOpen();
    deadline.throwIfAborted();
    const view = this.#createHelper({ webPreferences: this.#securePreferences() });
    this.#storageViews.add(view);
    const contents = view.webContents;
    const inspector = contents.debugger;
    const command: StorageCommand = (method, parameters) => {
      deadline.throwIfAborted();
      return withTimeout(
        electronSessionCookieCommand(this.#profileSession, method, () =>
          inspector.sendCommand(method, parameters),
        ),
        5_000,
        { signal: deadline, timeoutError: () => new Error("Browser cookie operation timed out.") },
      );
    };
    try {
      // Cookie commands need this exact Session, without a renderer or website request.
      inspector.attach("1.3");
      return await operation(command);
    } finally {
      this.#storageViews.delete(view);
      if (!contents.isDestroyed()) {
        const destroyed = new Promise<void>((resolve) =>
          contents.once("destroyed", () => resolve()),
        );
        contents.close({ waitForBeforeUnload: false });
        await withTimeout(destroyed, 2_000, {
          timeoutError: () => new Error("Browser cookie target did not close."),
        });
      }
    }
  }

  #assertOpen(): void {
    this.#localProfile?.assertReady();
    if (this.#closed) throw new Error("Electron browser profile is closed.");
  }
}

class ElectronBrowserPage implements BrowserPage, ElectronPagePresentation {
  readonly media: PageMediaPort | undefined;
  #activeMediaSessions = 0;
  readonly #protection: { method(): string; uploading(): boolean; downloading(): boolean };
  #documentMethod = "GET";
  #mediaPlaying = false;
  #restore: Promise<void> | undefined;
  #cursor: import("@opensteer/protocol/browser").BrowserCursor = "default";
  readonly #cursorListeners = new Set<
    (cursor: import("@opensteer/protocol/browser").BrowserCursor | null) => void
  >();
  readonly cursor = {
    read: () => (this.#mount ? "default" : this.#cursor),
    subscribe: (
      listener: (cursor: import("@opensteer/protocol/browser").BrowserCursor | null) => void,
    ) => {
      this.#cursorListeners.add(listener);
      return () => {
        this.#cursorListeners.delete(listener);
      };
    },
  };
  #invalidateCursor(): void {
    this.#cursor = "default";
    for (const listener of this.#cursorListeners) listener(null);
  }

  readonly initialLoad: Promise<void> | undefined;
  readonly view: WebContentsView;
  /**
   * Kept from creation: a destroyed view no longer exposes its WebContents,
   * and closing a page still needs it to remove listeners and report closed.
   */
  readonly #webContents: WebContents;
  readonly #onPageCleanupFailure: (() => void) | undefined;
  readonly #openChild:
    | ((options: {
        readonly url: string;
        readonly background: boolean;
        readonly referrer?: string;
      }) => void)
    | undefined;
  #closePromise: Promise<void> | undefined;
  /** The main frame's renderer when the page was asked to close; a destroyed page cannot say. */
  #rendererPid = 0;
  /** The page whose script opened this one, known from creation. */
  get openerPage(): ElectronBrowserPage | null {
    return this.#opener;
  }
  /** A close was asked for; the page may still exist until `destroyed`. */
  get closeRequested(): boolean {
    return this.#closeRequested;
  }
  /** Set by the first close and never cleared: a page asked to close never returns to service. */
  #closeRequested = false;
  /** Its context is ending, so its end is the context's, not the page's own. */
  #contextEnding = false;
  readonly #goneListeners = new Map<(cause?: PageGoneCause) => void, () => void>();
  endWithContext(): void {
    this.#contextEnding = true;
  }
  localTab?: LocalDesktopPage;
  readonly nativeSurface: ReturnType<ElectronPageBridge["createNativeSurface"]>;
  readonly nativeEditing: NativeEditingTransport;
  readonly #pageBridge: ElectronPageBridge;
  #passkeyBridge: PasskeyBridge | undefined;
  readonly #hub: ElectronDebuggerHub;
  readonly #opener: ElectronBrowserPage | null;
  openedInBackground = false;
  readonly #presentedListeners = new Set<() => void>();
  readonly #cdpPromise: Promise<CdpSession>;
  #dialog: unknown = null;
  #targetIdPromise: Promise<string> | null = null;
  readonly #passkeyInput = new Set<() => void>();
  readonly #humanInput = new Set<(observation: HumanInputObservation) => void>();
  /** The last pointer over the page was this window's own, not one a viewer or agent sent. */
  #ownPointerHovers = false;
  #frameWorld: number | null = null;
  readonly #restingHost: BaseWindow;
  #requestedRestingSize: { width: number; height: number };
  readonly #paintWaiters = new Set<{
    resolve(): void;
    reject(error: Error): void;
  }>();
  #capture: PageCapture | null = null;
  #captureRevision = 0;
  #captureKey: {
    readonly width: number;
    readonly height: number;
    readonly rasterScale: number;
    readonly geometry: PageGeometry;
  } | null = null;
  readonly #captureListeners = new Set<() => void>();
  readonly capture = {
    read: (): PageCapture | null => this.#capture,
    subscribe: (listener: () => void): (() => void) => {
      this.#captureListeners.add(listener);
      return () => this.#captureListeners.delete(listener);
    },
  };
  #navigation: ReturnType<PageNavigationPort["read"]> = {
    blankDocument: true,
    finished: 0,
    pending: false,
  };
  readonly #navigationListeners = new Set<() => void>();
  /**
   * The page's navigations as Electron's browser side reports them. A main-frame navigation to
   * another document is pending from `did-start-navigation` until it ends: `did-navigate` and
   * `did-fail-load` come from the browser side's end of it, when the committed document is the
   * frame's active one and takes commands (the page's own session hears of the commit,
   * Page.frameNavigated, before that); `did-stop-loading` ends one that committed nothing.
   */
  readonly navigations = {
    read: () => this.#navigation,
    subscribe: (listener: () => void): (() => void) => {
      this.#navigationListeners.add(listener);
      return () => this.#navigationListeners.delete(listener);
    },
  };
  #navigationChanged(next: Partial<ReturnType<PageNavigationPort["read"]>>): void {
    this.#navigation = { ...this.#navigation, ...next };
    for (const listener of this.#navigationListeners) listener();
  }
  #frameSubscriptionRevision: number | null = null;
  /** For paintEvidence(): frames a paint wait saw at another size than the placement. */
  #paintFramesOtherSize = 0;
  #paintLastOtherSize: { readonly raster: string; readonly bounds: string } | null = null;
  /**
   * For paintEvidence(): when the last paint wait began and when a frame subscription last began
   * (ms on this process's clock), with the revisions at each moment. A wait that timed out with no
   * subscription begun since it started never asked for a frame.
   */
  #paintWaitBegan: Record<string, number | boolean> | null = null;
  #paintSubscriptionBegan: Record<string, number | boolean> | null = null;
  #paintRevisions(): Record<string, number | boolean> {
    return {
      at: Math.round(performance.now()),
      surfaceRevision: this.#surfaceRevision,
      appliedSurfaceRevision: this.#appliedSurfaceRevision,
      metricsSurfaceRevision: this.#metricsSurfaceRevision,
      paintedSurfaceRevision: this.#paintedSurfaceRevision,
      serializesGeometry: this.#serializeGeometry !== null,
      attached: this.#mount?.attached ?? false,
    };
  }
  #paintedSurfaceRevision = -1;
  #paintedRendererGeneration = -1;
  #metricsSurfaceRevision = 0;
  #renderingDemand = false;
  #capturingRestore = false;
  #placementDemand = 0;
  #previewDemand = 0;
  #hidden = false;
  #awaitingRendererMetrics = false;
  #activeSurfaceCopies = 0;
  #stalledSurfaceCopies = 0;
  #controlDown = false;
  #connectionControlled = false;
  readonly #onConnectionWebContents:
    ((webContentsId: number, controlled: boolean) => void) | undefined;
  #contextMenuTrigger: "person" | "agent" | null = null;
  #contextMenuCandidate: "person" | "agent" | null = null;
  #fullscreen = false;
  #geometry: PageGeometry;
  #metricsOverride: CdpParameters | null = null;
  #boundsRevision = 0;
  #metricsBoundsRevision = 0;
  #fenceRequired = false;
  #desiredPlacement: NativePlacement;
  #surfaceRevision = 0;
  #appliedSurfaceRevision = -1;
  #surfaceAbort = new AbortController();
  #pageLifecycle = new AbortController();
  #paintLifecycle = new AbortController();
  #reconciliation: Promise<void> | null = null;
  #reconcileRetry: ReturnType<typeof setTimeout> | null = null;
  #reconcileFailures = 0;
  #serializeGeometry: ((operation: () => Promise<void>) => Promise<void>) | null = null;
  #beforeResize: (() => Promise<void>) | null = null;
  #sizeHolder: (() => string | null) | undefined;
  #mount: {
    window: BaseWindow;
    stage: WindowRect;
    focused: boolean;
    holdsSize?: (holder: string) => boolean;
    attached: boolean;
    onPlaced: (placement: NativePlacement) => void;
    dispose(): void;
  } | null = null;

  constructor(
    { view, host, initialLoad }: ElectronBrowserView,
    opener: ElectronBrowserPage | null,
    pageBridge: ElectronPageBridge,
    authenticator?: PasskeyAuthenticator,
    providerConfig?: BrowserPagePolicyConfig,
    timing?: PageOpenTiming,
    protection: ElectronBrowserContextOptions["protection"] = () => ({
      method: () => "GET",
      uploading: () => false,
      downloading: () => false,
    }),
    onPageCleanupFailure?: () => void,
    onProfileRefused?: ElectronBrowserLauncherOptions["onProfileRefused"],
    openChild?: (options: {
      readonly url: string;
      readonly background: boolean;
      readonly referrer?: string;
    }) => void,
    onConnectionWebContents?: (webContentsId: number, controlled: boolean) => void,
    mediaCapture?: TabCaptureLease,
  ) {
    this.view = view;
    this.initialLoad = initialLoad;
    this.#restingHost = host;
    this.#webContents = view.webContents;
    if (
      typeof view.webContents.setMaxListeners === "function" &&
      typeof view.webContents.getMaxListeners === "function" &&
      view.webContents.getMaxListeners() < 20
    ) {
      view.webContents.setMaxListeners(20);
    }
    this.#pageBridge = pageBridge;
    this.media = mediaCapture
      ? {
          readPageScale: () => this.#pageBridge.pageScale(view.webContents),
          start: (request) => {
            this.#activeMediaSessions += 1;
            this.#syncRenderingDemand();
            let released = false;
            const releaseRender = () => {
              if (released) return;
              released = true;
              this.#activeMediaSessions = Math.max(0, this.#activeMediaSessions - 1);
              this.#syncRenderingDemand();
            };
            return mediaCapture
              .startCapture(view.webContents, releaseRender, request)
              .then((session) => ({
                ...session,
                // A picture needs placement first: a stream owing one never waits on a null capture.
                nudge: () => {
                  if (!this.#capture) void this.#reconcile().catch(() => undefined);
                  session.nudge();
                },
              }));
          },
        }
      : undefined;
    this.#onPageCleanupFailure = onPageCleanupFailure;
    this.#openChild = openChild;
    this.#onConnectionWebContents = onConnectionWebContents;
    this.#protection = protection(view.webContents);
    if (opener?.isConnectionControlled()) this.setConnectionControlled(true);
    const webContentsId = view.webContents.id;
    view.webContents.once("destroyed", () => {
      this.#onConnectionWebContents?.(webContentsId, false);
    });
    this.#opener = opener;
    const { width, height } = view.getBounds();
    this.#requestedRestingSize = { width, height };
    this.#geometry = { person: { width, height }, agent: null };
    this.#desiredPlacement = nativePlacement(null, this.#geometry);
    const inspector = view.webContents.debugger;
    this.#hub = new ElectronDebuggerHub(
      view.webContents,
      (demanded, force = false) => {
        this.#renderingDemand = demanded;
        this.#syncRenderingDemand(force);
      },
      () => this.#prepareInput(),
      () => this.#displayScale(),
      authenticator ? ["Page", "Network", "Security", "Runtime"] : [],
      () => timing?.("renderer-ready"),
      onProfileRefused,
      (accept, promptText) =>
        pageBridge.tryHandleNativeDialog(view.webContents, accept, promptText),
      () => this.#dialog !== null,
      () => ({
        ready: pageBridge.hasMainFrame(view.webContents),
        pageScale: pageBridge.pageScale(view.webContents),
      }),
    );
    // Native surface & editing bridges keep human tabs 100% debugger-free:
    // titles, favicons, navigation, dialogs, script targets, and editing/autofill
    // all run via Electron's native APIs and sandboxed preload IPC.
    this.nativeSurface = pageBridge.createNativeSurface(view.webContents, {
      targetId: () => this.targetId(),
      isPageDomainEnabled: () => this.#hub.isPageDomainEnabled(),
      cdp: () => this.cdp(),
      isAllowedUrl: (url) => isAllowedBrowserNavigation(url, false, !this.#connectionControlled),
      onDialogState: (dialog) => {
        const hadDialog = this.#dialog !== null;
        this.#dialog = dialog;
        if (hadDialog && dialog === null) {
          this.#hub.noteDialogClosed();
          void this.#reconcile().catch(() => undefined);
        }
      },
    });
    this.nativeEditing = pageBridge.createNativeEditingTransport(view.webContents, () =>
      this.view.getBounds(),
    );
    const installBridge = (channel: ElectronCdpChannel) => {
      if (!authenticator || !providerConfig) return;
      this.#passkeyBridge = new PasskeyBridge(channel, authenticator, {
        targetId: () => this.targetId(),
        config: providerConfig,
        contexts: this.#hub.executionContexts,
      });
      view.webContents.once("destroyed", () => this.#passkeyBridge?.close());
      inspector.once("detach", () => this.#passkeyBridge?.close());
    };
    // Only opt-in passkey providers (`OPENSTEER_PASSKEYS=1`) bootstrap the CDP
    // debugger eagerly and inject the main-world WebAuthn provider script.
    // Default human tabs open a passive platform channel with zero debugger attached.
    const platform = authenticator
      ? Promise.resolve(this.#hub.bootstrapPlatform(installBridge))
      : this.#hub.open("platform");
    if (authenticator && providerConfig) {
      const pending = inspector.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
        source: browserPagePolicyScriptFor(providerConfig),
        runImmediately: true,
      });
      timing?.("page-policy-dispatched");
      void pending
        .then(() => timing?.("page-policy-ready"))
        .catch(() => this.close())
        .catch(() => undefined);
    }
    if (this.#passkeyBridge)
      void this.#passkeyBridge
        .start()
        .catch(() => this.close())
        .catch(() => undefined);
    this.#cdpPromise = platform.then((channel) => {
      const on = channel.on.bind(channel);
      channel.on = (event, listener) => {
        on(event, listener);
        if (event === "Page.javascriptDialogOpening" && this.#dialog) listener(this.#dialog);
      };
      return channel;
    });
    void this.#cdpPromise.catch(() => this.close()).catch(() => undefined);
    // A page reaches an extension address only as Chrome lets a web page: an extension's own
    // pages always, any other page only a resource the extension lists as web-accessible for it.
    // A connection-controlled page reaches no extension address at all (M1a).
    const pageContents = view.webContents;
    view.webContents.on("will-navigate", (event, url) => {
      if (
        !isAllowedBrowserNavigation(url, false, !this.#connectionControlled) ||
        !mayPageReachExtension(pageContents, url, [event.initiator])
      )
        event.preventDefault();
    });
    // Observed on Electron: `will-frame-navigate` fires for `data:`/`blob:` iframes (not `srcdoc`),
    // and Electron itself refuses nothing at the navigation level. The built-in PDF viewer is the
    // browser's, not the profile's: it shows a PDF in a connection-controlled page too.
    view.webContents.on("will-frame-navigate", (details) => {
      if (!isExtensionUrl(details.url)) return;
      if (
        (this.#connectionControlled && !isPdfViewerUrl(details.url)) ||
        !mayPageReachExtension(pageContents, details.url, [details.initiator])
      )
        details.preventDefault();
    });
    // The records a redirect into an extension is judged by (extension-redirects.ts): how each
    // of the page's navigations started, kept until the frame starts or ends another, and dropped
    // with the page.
    const pageId = pageContents.id;
    let pageSession: Session | undefined;
    const navigationSession = (): Session | undefined => {
      if (!pageSession && !pageContents.isDestroyed()) pageSession = pageContents.session;
      return pageSession;
    };
    const frameEnded = (frame: WebFrameMain | undefined) => {
      const session = navigationSession();
      if (!session) return;
      const frameTreeNodeId = frameTreeNodeIdOf(frame);
      if (frameTreeNodeId === undefined) forgetExtensionNavigations(session, pageId);
      else extensionNavigationEnded(session, pageId, frameTreeNodeId);
    };
    view.webContents.on("did-start-navigation", (details) => {
      if (details.isSameDocument) return;
      const session = navigationSession();
      const frameTreeNodeId = frameTreeNodeIdOf(details.frame);
      if (!session || frameTreeNodeId === undefined) return;
      // No initiator: the browser started it. A null one: the frame that started it is gone.
      extensionNavigationStarted(
        session,
        pageId,
        frameTreeNodeId,
        details.url,
        details.initiator === undefined
          ? { browserStarted: true }
          : { initiatorOrigin: frameOrigin(details.initiator) },
      );
    });
    // A main frame's commit ends its navigation; a subframe's records go at its next start.
    view.webContents.on("did-navigate", () =>
      frameEnded(pageContents.isDestroyed() ? undefined : pageContents.mainFrame),
    );
    view.webContents.on(
      "did-fail-load",
      (_event, _code, _text, _url, _isMainFrame, processId, routingId) =>
        frameEnded(frameById(pageContents, processId, routingId)),
    );
    view.webContents.once("destroyed", () => {
      if (pageSession) forgetExtensionNavigations(pageSession, pageId);
    });
    view.webContents.on("will-redirect", (event, url) => {
      if (!isExtensionUrl(url)) return;
      const session = navigationSession();
      const frameTreeNodeId = frameTreeNodeIdOf(event.frame);
      // Taken on every exit, so no record outlives the redirect it was made for.
      const redirect = session
        ? takeExtensionRedirect(session, pageId, frameTreeNodeId, url)
        : undefined;
      if (this.#connectionControlled) {
        event.preventDefault();
        return;
      }
      if (
        !session ||
        frameTreeNodeId === undefined ||
        !mayRedirectIntoExtension(pageContents, session, frameTreeNodeId, url, redirect)
      )
        event.preventDefault();
    });
    view.webContents.on("cursor-changed", (_event, type) => {
      this.#cursor = normalizeElectronCursor(type);
      for (const listener of this.#cursorListeners) listener(this.#mount ? null : this.#cursor);
    });
    view.webContents.on("before-mouse-event", (event, mouse) => {
      // Nobody's pointer is on a page in its resting window. Showing and hiding that window still
      // makes macOS send it this Mac's own cursor, which would end the hover a viewer elsewhere
      // holds on the page.
      if (
        !this.#mount?.attached &&
        !this.inputOutstanding() &&
        (mouse.type === "mouseMove" || mouse.type === "mouseEnter" || mouse.type === "mouseLeave")
      ) {
        event.preventDefault();
        return;
      }
      if (mouse.type === "mouseMove" || mouse.type === "mouseEnter" || mouse.type === "mouseLeave")
        this.#ownPointerHovers = mouse.type !== "mouseLeave" && !this.inputOutstanding();
      // Native and injected input cannot be disambiguated while a local view
      // is mounted. Remote hints remain default until native viewing ends.
      if (this.#mount || !this.inputOutstanding()) this.#invalidateCursor();
      if (mouse.type !== "mouseDown") return;
      const origin = this.inputOutstanding() ? "agent" : "person";
      const controlContextMenu =
        process.platform === "darwin" &&
        (mouse.modifiers?.includes("control") ||
          mouse.modifiers?.includes("ctrl") ||
          this.#controlDown);
      if (mouse.button === "right" || controlContextMenu) this.#contextMenuCandidate = origin;
      else this.#contextMenuCandidate = null;
      if (origin === "person") {
        for (const listener of this.#humanInput)
          listener({ kind: "click", x: mouse.x, y: mouse.y });
      }
    });
    view.webContents.on("before-input-event", (_event, input) => {
      if (this.#mount || !this.inputOutstanding()) this.#invalidateCursor();
      this.#controlDown = input.control;
      if (input.type !== "keyDown" && input.type !== "rawKeyDown") return;
      const origin = this.inputOutstanding() ? "agent" : "person";
      this.#contextMenuCandidate =
        input.key === "ContextMenu" || (input.key === "F10" && input.shift) ? origin : null;
      if (
        origin === "person" &&
        !desktopBrowserAppShortcut(input) &&
        ![
          "Shift",
          "Control",
          "Alt",
          "Meta",
          "OS",
          "AltGraph",
          "CapsLock",
          "NumLock",
          "ScrollLock",
          "Fn",
        ].includes(input.key)
      ) {
        for (const listener of this.#humanInput) listener({ kind: "typing" });
      }
    });
    view.webContents.on("input-event", (_event, input) => {
      if (!["keyDown", "rawKeyDown", "mouseDown", "touchStart"].includes(input.type)) return;
      // input-event follows shortcut interception. The hub marks injected CDP
      // input, so only input from the person at the native view is attributed.
      if (!this.inputOutstanding()) for (const listener of this.#passkeyInput) listener();
      this.#contextMenuTrigger = this.#contextMenuCandidate;
      this.#contextMenuCandidate = null;
    });
    view.webContents.on("blur", () => {
      this.#controlDown = false;
    });
    view.webContents.on("enter-html-full-screen", () => {
      this.#fullscreen = true;
    });
    view.webContents.on("leave-html-full-screen", () => {
      this.#fullscreen = false;
    });
    view.webContents.on("did-navigate", () => {
      // A new document can reuse the same renderer. Its first input still needs a paint.
      this.#paintedRendererGeneration = -1;
      this.#paintedSurfaceRevision = -1;
      this.#lastEffectiveDemanded = null;
      this.#lastAttached = null;
      this.#documentMethod = this.#protection.method();
      this.#mediaPlaying = false;
      this.#invalidateCursor();
      // A rejected pass is retried inside `#reconcile`, never left as a null capture.
      void this.invalidateSurface().catch(() => undefined);
    });
    view.webContents.on("dom-ready", () => {
      void this.#reconcile().catch(() => undefined);
    });
    view.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument)
        this.#navigationChanged({ pending: true });
    });
    view.webContents.on("did-navigate", (_event, url) => {
      this.#navigationChanged({
        blankDocument: url === "" || url === "about:blank",
        finished: this.#navigation.finished + 1,
        pending: false,
      });
    });
    view.webContents.on("did-fail-load", (_event, code, _text, _url, mainFrame) => {
      // A page refused this Home's address says where the Home opens instead (G1).
      if (mainFrame && takeHomeRefusal(view.webContents.id))
        void view.webContents
          .loadURL("about:blank")
          .then(() =>
            view.webContents.executeJavaScript(
              `document.title = "Opensteer Home"; document.body.textContent = ${JSON.stringify(homeElsewhereText)};`,
            ),
          )
          .catch(() => undefined);
      // An aborted navigation (ERR_ABORTED) gave way to another, whose own end follows, or to a
      // stop, which did-stop-loading ends. Any other failure committed an error page.
      if (mainFrame && code !== -3)
        this.#navigationChanged({
          blankDocument: false,
          finished: this.#navigation.finished + 1,
          pending: false,
        });
    });
    view.webContents.on("did-stop-loading", () => {
      if (this.#navigation.pending) this.#navigationChanged({ pending: false });
    });
    view.webContents.on("media-started-playing", () => {
      this.#mediaPlaying = true;
    });
    view.webContents.on("media-paused", () => {
      this.#mediaPlaying = false;
    });
    view.webContents.on("render-process-gone", () => {
      this.#invalidateCursor();
      this.#lastEffectiveDemanded = null;
      this.#lastAttached = null;
      // The hub rejects placement while crashed; navigation can recover it.
      this.#cancelPaint("crash");
      // No navigation is under way in a renderer that is gone: a reload is the next one.
      if (this.#navigation.pending) this.#navigationChanged({ pending: false });
      this.#fullscreen = false;
      this.#mediaPlaying = false;
      this.#contextMenuTrigger = null;
      this.#contextMenuCandidate = null;
    });
    view.webContents.once("destroyed", () => {
      this.#cancelPaint();
      this.#activeSurfaceCopies = 0;
      this.#stalledSurfaceCopies = 0;
      this.#passkeyInput.clear();
      this.#humanInput.clear();
      this.#invalidateCursor();
      this.#cursorListeners.clear();
      this.#contextMenuTrigger = null;
      this.#contextMenuCandidate = null;
      this.#mount?.dispose();
      this.#mount = null;
    });
    void view.webContents.setVisualZoomLevelLimits(1, 3).catch(() => undefined);
  }

  bindGeometry(
    serialize: (operation: () => Promise<void>) => Promise<void>,
    beforeResize: () => Promise<void>,
    sizeHolder?: () => string | null,
  ): () => void {
    if (this.#serializeGeometry) throw new Error("Electron page geometry already has an owner.");
    const ledger = this.localTab?.borrowed ? this.localTab : undefined;
    ledger?.ledgerBound(true);
    this.#serializeGeometry = serialize;
    this.#beforeResize = beforeResize;
    this.#sizeHolder = sizeHolder;
    if (this.#surfaceAbort.signal.aborted) {
      // A released owner left its epoch terminal; a new owner starts a live one.
      this.#surfaceRevision += 1;
      this.#surfaceAbort = new AbortController();
    }
    return () => {
      this.#serializeGeometry = null;
      this.#beforeResize = null;
      this.#sizeHolder = undefined;
      this.#cancelPaint();
      ledger?.ledgerBound(false);
    };
  }

  async applyGeometry(geometry: PageGeometry, deferPlacement = false): Promise<void> {
    const previous = this.#geometry;
    this.#geometry = geometry;
    if (deferPlacement && samePageGeometry(geometry, previous) && this.#placementCurrent()) return;
    this.#reconcileFailures = 0;
    try {
      await this.#applyPlacement(true);
      this.#reconcileFailures = 0;
    } catch (error) {
      if (
        deferPlacement &&
        isBrowserPlacementRetry(error) &&
        this.#serializeGeometry &&
        !this.#surfaceAbort.signal.aborted &&
        !this.isClosed() &&
        !this.#hub.isCrashed()
      ) {
        // The ledger accepted a desired size. Keep it through renderer churn
        // and let reconciliation finish it under the same geometry lock.
        if (this.#capture) this.#invalidateAppliedSurface();
        this.#retryReconcile();
        return;
      }
      this.#geometry = previous;
      if (!this.isClosed()) void this.#applyPlacement().catch(() => undefined);
      throw error;
    }
  }

  invalidateSurface(): Promise<void> {
    this.#fenceRequired = true;
    this.#reconcileFailures = 0;
    this.#invalidateAppliedSurface();
    return this.#reconcile();
  }

  #invalidateAppliedSurface(): void {
    if (
      this.#surfaceAbort.signal.aborted ||
      !this.#serializeGeometry ||
      this.isClosed() ||
      this.#hub.isCrashed()
    )
      return;
    this.#surfaceRevision += 1;
    this.#surfaceAbort.abort();
    this.#surfaceAbort = new AbortController();
    this.#hub.invalidateInput();
    this.#capture = null;
    for (const listener of this.#captureListeners) listener();
    this.#endPaintSubscription();
  }

  /** The same placement and parent the apply path would choose, already in place. */
  #placementCurrent(): boolean {
    const next = this.#placement();
    const current = this.#desiredPlacement;
    return (
      current !== null &&
      (!this.#mount || this.#mount.attached === !next.parked) &&
      this.#appliedSurfaceRevision === this.#surfaceRevision &&
      current.parked === next.parked &&
      sameWindowRect(current.bounds, next.bounds) &&
      sameCrop(current.crop, next.crop) &&
      sameCdpParameters(current.emulation, next.emulation)
    );
  }

  #reconcile(): Promise<void> {
    // Chromium holds renderer geometry requests under a dialog. Keep its
    // existing content and apply the latest placement after the answer.
    if (this.#dialog || this.#surfaceAbort.signal.aborted) return Promise.resolve();
    if (this.#placementCurrent()) return Promise.resolve();
    if (this.#reconciliation) return this.#reconciliation;
    if (!this.#serializeGeometry)
      return Promise.reject(new Error("Electron page geometry has no ledger owner."));
    const operation = this.#serializeGeometry(() => this.#applyPlacement(true));
    let completed = false;
    const reconciliation = operation
      .then(() => {
        completed = true;
        this.#reconcileFailures = 0;
      })
      .finally(() => {
        if (this.#reconciliation !== reconciliation) return;
        this.#reconciliation = null;
        if (
          this.#surfaceAbort.signal.aborted ||
          !this.#serializeGeometry ||
          this.isClosed() ||
          this.#hub.isCrashed() ||
          this.#placementCurrent()
        )
          return;
        if (completed) void this.#reconcile().catch(() => undefined);
        else this.#retryReconcile();
      });
    this.#reconciliation = reconciliation;
    return reconciliation;
  }

  /**
   * A pass rejects when the frame it fenced navigated, the renderer swapped or it timed out. Its
   * demanders hear why; placement and capture are still converged for the current document.
   */
  #retryReconcile(): void {
    if (this.#reconcileRetry !== null || this.#placementCurrent()) return;
    const delay = Math.min(
      placementRetryMaxMs,
      placementRetryBaseMs * 2 ** this.#reconcileFailures,
    );
    if (delay < placementRetryMaxMs) this.#reconcileFailures += 1;
    this.#reconcileRetry = setTimeout(() => {
      this.#reconcileRetry = null;
      void this.#reconcile().catch(() => undefined);
    }, delay);
    this.#reconcileRetry.unref?.();
  }

  async #readyPlacement(signal: AbortSignal): Promise<void> {
    while (this.#appliedSurfaceRevision !== this.#surfaceRevision) {
      signal.throwIfAborted();
      if (this.isClosed()) throw new Error("Electron browser page is closed.");
      if (this.#hub.isCrashed()) throw new Error("Electron browser page crashed.");
      if (this.#dialog) return;
      await this.#reconcile();
    }
  }

  waitForPaint(signal?: AbortSignal): Promise<void> {
    return this.#waitForPaint(signal, this.#paintLifecycle.signal);
  }

  #prepareInput(): Promise<void> {
    if (
      this.#activeMediaSessions > 0 &&
      this.#paintedRendererGeneration === this.#hub.rendererGeneration &&
      !this.isClosed() &&
      !this.#hub.isCrashed()
    ) {
      return Promise.resolve();
    }
    return this.waitForPaint();
  }

  async #waitForPaint(signal?: AbortSignal, lifecycle?: AbortSignal): Promise<void> {
    const deadline = performance.now() + paintWaitMs;
    const canceled =
      signal && lifecycle ? AbortSignal.any([signal, lifecycle]) : (signal ?? lifecycle);
    for (;;) {
      // Live native resizing skips synchronous renderer layout fences while no
      // caller is waiting on deterministic pixels; fence on demand once a paint
      // or capture consumer actually asks for a painted frame.
      if (
        this.#boundsRevision !== this.#metricsBoundsRevision &&
        !this.#fenceRequired &&
        this.#appliedSurfaceRevision === this.#surfaceRevision &&
        this.#serializeGeometry
      ) {
        this.#fenceRequired = true;
        this.#invalidateAppliedSurface();
      }
      const epoch = this.#surfaceAbort.signal;
      const pending = canceled ? AbortSignal.any([canceled, epoch]) : epoch;
      try {
        // Cancellation never waits for a renderer command.
        if (this.#serializeGeometry)
          void this.#readyPlacement(pending).catch((error: unknown) => {
            if (!pending.aborted)
              for (const waiter of this.#paintWaiters)
                waiter.reject(error instanceof Error ? error : new Error(String(error)));
          });
        await this.#paint(pending, deadline);
        return;
      } catch (error) {
        if (
          epoch === this.#surfaceAbort.signal ||
          !epoch.aborted ||
          canceled?.aborted ||
          this.isClosed() ||
          this.#hub.isCrashed()
        )
          throw error;
      }
    }
  }

  #subscribePaint(): void {
    if (
      this.#paintWaiters.size === 0 ||
      this.isClosed() ||
      this.#hub.isCrashed() ||
      this.#surfaceAbort.signal.aborted ||
      !this.#serializeGeometry ||
      this.#appliedSurfaceRevision !== this.#surfaceRevision ||
      this.#metricsSurfaceRevision !== this.#surfaceRevision
    )
      return;
    const revision = this.#surfaceRevision;
    if (this.#frameSubscriptionRevision === revision) return;
    this.#endPaintSubscription();
    this.#frameSubscriptionRevision = revision;
    this.#paintSubscriptionBegan = this.#paintRevisions();
    const scale = this.#displayScale();
    this.#webContents.beginFrameSubscription((image) => {
      if (
        this.#frameSubscriptionRevision !== revision ||
        revision !== this.#surfaceRevision ||
        this.#surfaceAbort.signal.aborted ||
        !this.#serializeGeometry ||
        this.isClosed() ||
        this.#hub.isCrashed() ||
        this.#appliedSurfaceRevision !== revision ||
        this.#metricsSurfaceRevision !== revision ||
        scale !== this.#displayScale()
      )
        return;
      const raster = image.getSize(scale);
      const pixels = (dips: number) => Math.round(Math.fround(dips * Math.fround(scale)));
      const bounds = this.#desiredPlacement.bounds;
      const width = pixels(bounds.width);
      const height = pixels(bounds.height);
      const fits = (by: number) =>
        Math.abs(raster.width - Math.round(width * by)) <= 1 &&
        Math.abs(raster.height - Math.round(height * by)) <= 1;
      // Tab capture renders a page above its own scale for a sharper picture (Chromium's
      // capture scale override), so while the media plane captures it every frame is this
      // size, uniformly larger: still this geometry's paint.
      const captureScale = width > 0 ? raster.width / width : 1;
      if (
        !fits(1) &&
        !(captureScale > 1 && this.#webContents.isBeingCaptured() && fits(captureScale))
      ) {
        this.#paintFramesOtherSize++;
        this.#paintLastOtherSize = {
          raster: `${raster.width}x${raster.height}`,
          bounds: `${pixels(bounds.width)}x${pixels(bounds.height)}`,
        };
        return;
      }
      this.#paintedSurfaceRevision = revision;
      this.#paintedRendererGeneration = this.#hub.rendererGeneration;
      for (const waiter of this.#paintWaiters) waiter.resolve();
    });
    // Kick the owner compositor for both mounted and resting views so static
    // pages emit a fresh frame immediately rather than waiting passively.
    if (!this.isClosed() && typeof this.#webContents.invalidate === "function")
      this.#webContents.invalidate();
  }

  #endPaintSubscription(): void {
    if (this.#frameSubscriptionRevision === null) return;
    this.#frameSubscriptionRevision = null;
    if (!this.isClosed()) this.#webContents.endFrameSubscription();
  }

  #paint(signal: AbortSignal, deadline: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.isClosed()) throw new Error("Electron browser page is closed.");
      if (this.#hub.isCrashed())
        throw new Error("Electron browser page crashed; reload the page to continue.");
      signal.throwIfAborted();
      if (
        this.#paintedSurfaceRevision === this.#surfaceRevision &&
        this.#appliedSurfaceRevision === this.#surfaceRevision
      ) {
        resolve();
        return;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw new BrowserPaintTimeoutError("Electron browser paint wait timed out.");
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#paintWaiters.delete(waiter);
        signal.removeEventListener("abort", abort);
        if (this.#paintWaiters.size === 0) this.#endPaintSubscription();
        this.#syncRenderingDemand();
        if (error) reject(error);
        else resolve();
      };
      const abort = () => settle(new Error("Electron browser paint wait was canceled."));
      const waiter = {
        resolve: () => settle(),
        reject: (error: Error) => settle(error),
      };
      const timer = setTimeout(
        () => settle(new BrowserPaintTimeoutError("Electron browser paint wait timed out.")),
        remaining,
      );
      timer.unref();
      this.#paintWaitBegan = this.#paintRevisions();
      this.#paintWaiters.add(waiter);
      this.#syncRenderingDemand();
      signal.addEventListener("abort", abort, { once: true });
      try {
        this.#subscribePaint();
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * What a paint wait depends on, as plain facts: read by a check that saw no picture, so its
   * record says which condition held the paint back. Reading it changes nothing.
   */
  paintEvidence(): Record<string, unknown> {
    return {
      surfaceRevision: this.#surfaceRevision,
      appliedSurfaceRevision: this.#appliedSurfaceRevision,
      metricsSurfaceRevision: this.#metricsSurfaceRevision,
      paintedSurfaceRevision: this.#paintedSurfaceRevision,
      frameSubscriptionRevision: this.#frameSubscriptionRevision,
      serializesGeometry: this.#serializeGeometry !== null,
      paintWaiters: this.#paintWaiters.size,
      framesAtOtherSize: this.#paintFramesOtherSize,
      lastOtherSize: this.#paintLastOtherSize,
      waitBegan: this.#paintWaitBegan,
      subscriptionBegan: this.#paintSubscriptionBegan,
      renderingDemand: this.#renderingDemand,
      parked: this.#mount !== null && !this.#mount.attached,
      mounted: this.#mount !== null,
      attached: this.#mount?.attached ?? false,
      desiredBounds: this.#desiredPlacement.bounds,
      surfaceAborted: this.#surfaceAbort.signal.aborted,
      closed: this.isClosed(),
      crashed: this.#hub.isCrashed(),
      capturing: !this.isClosed() && this.#webContents.isBeingCaptured(),
      loading: !this.isClosed() && this.#webContents.isLoading(),
      dialog: this.#dialog !== null && this.#dialog !== undefined,
    };
  }

  settleRendering(signal?: AbortSignal): Promise<void> {
    // A remote cast survives reparenting; native handoff waiters cancel with it.
    return this.#waitForPaint(signal);
  }

  #cancelPaint(reason: "terminal" | "crash" | "reparent" = "terminal"): void {
    this.#paintLifecycle.abort();
    this.#paintLifecycle = new AbortController();
    if (reason === "terminal") this.#surfaceAbort.abort();
    if (reason !== "reparent") {
      if (this.#reconcileRetry !== null) clearTimeout(this.#reconcileRetry);
      this.#reconcileRetry = null;
      this.#pageLifecycle.abort();
      this.#pageLifecycle = new AbortController();
      this.#capture = null;
      this.#captureKey = null;
      for (const listener of this.#captureListeners) listener();
    }
    this.#endPaintSubscription();
    for (const waiter of this.#paintWaiters)
      waiter.reject(new Error("Electron browser page is closed."));
  }

  observePasskeyInput(listener: () => void): () => void {
    this.#passkeyInput.add(listener);
    return () => {
      this.#passkeyInput.delete(listener);
    };
  }
  ownPointerHovers(): boolean {
    return this.#ownPointerHovers && Boolean(this.#mount?.attached);
  }

  observeHumanInput(listener: (observation: HumanInputObservation) => void): () => void {
    this.#humanInput.add(listener);
    return () => this.#humanInput.delete(listener);
  }

  /** The app window showing this page now, if any. */
  presentedWindow(): BaseWindow | null {
    const window = this.#mount?.window;
    return window && !window.isDestroyed() ? window : null;
  }

  /** Calls `listener` whenever this page is shown in, or its window takes, focus. */
  onPresented(listener: () => void): () => void {
    this.#presentedListeners.add(listener);
    return () => this.#presentedListeners.delete(listener);
  }

  mount(
    window: BaseWindow,
    stage: WindowRect,
    onPlaced: (placement: NativePlacement) => void,
    options?: NativeStageOptions & { readonly hidden?: boolean },
  ): void {
    if (this.isClosed() || window.isDestroyed())
      throw new Error("The browser presentation is closed.");
    this.#invalidateCursor();
    const displayChanged = () => this.displayChanged();
    // The page in front of the person: the focused window's page.
    const presented = () => {
      for (const listener of this.#presentedListeners) listener();
    };
    window.on("resize", displayChanged);
    window.on("move", displayChanged);
    window.on("focus", presented);
    const initiallyFocused = window.isFocused();
    // The view stays in its resting host until placement moves it here: it
    // keeps resting bounds until then, and placement can wait on agent work.
    this.#hidden = options?.hidden ?? false;
    this.#mount = {
      window,
      stage: { ...stage },
      focused: options?.focused ?? initiallyFocused,
      ...(options?.holdsSize && { holdsSize: options.holdsSize }),
      attached: false,
      onPlaced,
      dispose: () => {
        if (!window.isDestroyed()) {
          window.off("resize", displayChanged);
          window.off("move", displayChanged);
          window.off("focus", presented);
        }
      },
    };
    const placement = this.#placement();
    if (
      !placement.parked &&
      this.#capture &&
      this.#capture.rasterScale !== screen.getDisplayMatching(window.getBounds()).scaleFactor
    )
      this.#invalidateAppliedSurface();
    // When placement already holds the size lock only to wait on renderer layout
    // metrics (e.g. a newly opened or navigating page), attaching at unchanged
    // dimensions does not alter viewport geometry and must not block switching.
    if (placement.parked && this.#placementCurrent()) {
      // A parked mount can already be at the right bounds in the resting host.
      this.#desiredPlacement = placement;
      onPlaced(placement);
    } else if (this.#awaitingRendererMetrics && !placement.parked) {
      const bounds = placement.bounds;
      const actual = this.view.getBounds();
      if (
        actual.width === bounds.width &&
        actual.height === bounds.height &&
        sameCdpParameters(placement.emulation, this.#metricsOverride)
      ) {
        this.#desiredPlacement = placement;
        if (actual.x !== bounds.x || actual.y !== bounds.y) this.view.setBounds(bounds);
        this.view.setBorderRadius(15);
        window.contentView.addChildView(this.view);
        this.#mount.attached = true;
        this.#syncRenderingDemand();
        onPlaced(placement);
      }
    }
    void this.#reconcile().catch(() => undefined);
    this.#syncRenderingDemand();
    if (initiallyFocused) presented();
  }

  setStage(stage: WindowRect, options?: Pick<NativeStageOptions, "focused">): void {
    const mount = this.#mount;
    if (!mount || this.isClosed()) return;
    const sameStage =
      mount.stage.x === stage.x &&
      mount.stage.y === stage.y &&
      mount.stage.width === stage.width &&
      mount.stage.height === stage.height &&
      (!options || mount.focused === options.focused);
    if (sameStage && this.#placementCurrent()) return;
    const previous = this.#placement();
    mount.stage = { ...stage };
    if (options) mount.focused = options.focused;
    const next = this.#placement();
    if (
      previous.bounds.width !== next.bounds.width ||
      previous.bounds.height !== next.bounds.height ||
      !sameCdpParameters(previous.emulation, next.emulation)
    )
      this.#invalidateAppliedSurface();
    void this.#reconcile().catch(() => undefined);
  }

  setParked(parked: boolean): void {
    if (this.isClosed() || this.#hidden === parked) return;
    this.#hidden = parked;
    const mount = this.#mount;
    if (!mount) return;
    if (parked && mount.attached && !this.#restingHost.isDestroyed()) {
      mount.attached = false;
      this.#cancelPaint("reparent");
      const { width, height } = this.view.getBounds();
      this.#resizeRestingHost({ width, height });
      this.view.setBorderRadius(0);
      this.#restingHost.contentView.addChildView(this.view);
      this.view.setBounds({ ...this.#placement().bounds, width, height });
      if (this.#capture && this.#capture.rasterScale !== this.#displayScale())
        this.#invalidateAppliedSurface();
      this.#syncRenderingDemand();
    } else if (
      !this.#placement().parked &&
      !mount.window.isDestroyed() &&
      this.#capture &&
      this.#capture.rasterScale !== screen.getDisplayMatching(mount.window.getBounds()).scaleFactor
    ) {
      this.#invalidateAppliedSurface();
    }
    // Unparking returns the view to the window through the one apply path.
    void this.#reconcile().catch(() => undefined);
  }

  #placement(): NativePlacement {
    return nativePlacement(this.#mount, this.#geometry, {
      hidden: this.#hidden,
      sizeHolder: this.#sizeHolder?.() ?? null,
      wasOverflowParked: this.#desiredPlacement.overflowParked === true,
    });
  }

  unmount(): void {
    if (!this.#mount) return;
    this.#hidden = false;
    this.#mount.dispose();
    this.#mount = null;
    // Reparenting cancels paint waits but keeps the geometry owner live.
    this.#cancelPaint("reparent");
    if (this.isClosed() || this.#restingHost.isDestroyed()) return;
    const { width, height } = this.view.getBounds();
    this.#resizeRestingHost({ width, height });
    this.#restingHost.contentView.addChildView(this.view);
    this.view.setBorderRadius(0);
    const next = this.#placement();
    if (
      width === next.bounds.width &&
      height === next.bounds.height &&
      sameCdpParameters(next.emulation, this.#desiredPlacement.emulation)
    ) {
      this.view.setBounds(next.bounds);
      this.#desiredPlacement = next;
      if (this.#capture && this.#capture.rasterScale !== this.#displayScale())
        this.#invalidateAppliedSurface();
    }
    void this.#reconcile().catch(() => undefined);
    this.#syncRenderingDemand();
  }

  inputOutstanding(): boolean {
    return this.#hub.inputOutstanding();
  }

  takeContextMenuTrigger(): "person" | "agent" | null {
    const origin = this.#contextMenuTrigger;
    this.#contextMenuTrigger = null;
    return origin;
  }

  openInNewTab(
    url: string,
    options?: { readonly background?: boolean; readonly referrer?: string },
  ): void {
    if (this.isClosed() || this.#closeRequested || !isAllowedBrowserNavigation(url)) return;
    this.#openChild?.({
      url,
      background: options?.background ?? true,
      ...(options?.referrer ? { referrer: options.referrer } : {}),
    });
  }

  isFullscreen(): boolean {
    return this.#fullscreen;
  }

  keepAwake(): import("@opensteer/browser-runtime-core").KeepAwakeReason | null {
    if (this.#protection.uploading()) return "upload";
    if (!["GET", "HEAD"].includes(this.#documentMethod)) return "post";
    if (this.#protection.downloading()) return "download";
    if (this.#webContents.isCurrentlyAudible() || this.#mediaPlaying) return "media";
    if (this.#fullscreen) return "fullscreen";
    if (this.#webContents.isBeingCaptured()) {
      // A timed-out internal capturePage copy can leave Chromium's native capturer
      // count elevated until the renderer closes; do not let a wedged internal copy
      // block TabSleeper forever when no active copy, paint wait, or screencast holds it.
      const wedgedInternalCapture =
        this.#stalledSurfaceCopies > 0 &&
        this.#activeSurfaceCopies === 0 &&
        this.#paintWaiters.size === 0 &&
        this.#activeMediaSessions === 0 &&
        !this.#hub.isScreencasting();
      if (!wedgedInternalCapture) return "capturing";
    }
    return null;
  }

  hasOpenerAccess(): boolean {
    return this.#webContents.opener !== null;
  }

  navigationState(): { readonly canGoBack: boolean; readonly canGoForward: boolean } {
    return {
      canGoBack: this.#webContents.navigationHistory.canGoBack(),
      canGoForward: this.#webContents.navigationHistory.canGoForward(),
    };
  }

  restoreHistory(
    entries: z.infer<typeof ElectronPageRestoreSchema>["entries"],
    index: number,
  ): void {
    this.#restore = this.#webContents.navigationHistory.restore({
      entries: entries.map(({ url, title, pageState }) => ({
        url,
        title,
        ...(pageState === undefined ? {} : { pageState }),
      })),
      index,
    });
    void this.#restore.catch(() => this.close()).catch(() => undefined);
  }

  async captureRestore(): Promise<unknown | null> {
    // A page that stays silent is not asked again beside it: its late answer may be of a document
    // that has gone.
    if (this.#capturingRestore) throw new Error("The page has not answered the last capture.");
    this.#capturingRestore = true;
    try {
      return await this.#readRestore();
    } catch (error) {
      // Null refuses this document, which only its own answer can.
      if (error instanceof PageRefusedError || error instanceof z.ZodError) return null;
      throw error;
    } finally {
      this.#capturingRestore = false;
    }
  }

  async #readRestore(): Promise<unknown | null> {
    if (this.#pageBridge.hasMainFrame(this.#webContents)) {
      const storage = await this.#pageBridge.readSessionStorage(this.#webContents);
      return boundPageRestore({
        entries: this.#webContents.navigationHistory.getAllEntries(),
        index: this.#webContents.navigationHistory.getActiveIndex(),
        sessionStorage: ElectronPageRestoreSchema.shape.sessionStorage.parse(storage),
      });
    }
    const cdp = await this.cdp();
    const frame = z
      .object({ frameTree: z.object({ frame: z.object({ id: z.string() }) }) })
      .parse(await cdp.send("Page.getFrameTree"));
    const world = z.object({ executionContextId: z.number() }).parse(
      await cdp.send("Page.createIsolatedWorld", {
        frameId: frame.frameTree.frame.id,
        worldName: "opensteer-restore",
      }),
    );
    const result = z
      .object({
        result: z.object({ value: z.unknown().optional() }),
        exceptionDetails: z.unknown().optional(),
      })
      .parse(
        await cdp.send("Runtime.evaluate", {
          contextId: world.executionContextId,
          returnByValue: true,
          expression: `(() => {
        if (location.origin === 'null') return null;
        const items = [];
        let bytes = 0;
        for (let i = 0; i < sessionStorage.length; i++) {
          const key = sessionStorage.key(i);
          const value = sessionStorage.getItem(key);
          bytes += new TextEncoder().encode(JSON.stringify([key, value])).length;
          if (bytes > 262144) throw new Error('Session storage exceeds restore limit');
          items.push([key, value]);
        }
        return { origin: location.origin, items };
      })()`,
        }),
      );
    if (result.exceptionDetails) return null;
    return boundPageRestore({
      entries: this.#webContents.navigationHistory.getAllEntries(),
      index: this.#webContents.navigationHistory.getActiveIndex(),
      sessionStorage: ElectronPageRestoreSchema.shape.sessionStorage.parse(result.result.value),
    });
  }

  async exitFullscreen(): Promise<void> {
    if (this.#pageBridge.hasMainFrame(this.#webContents)) {
      await this.#pageBridge.exitFullscreen(this.#webContents);
      return;
    }
    const cdp = await this.cdp();
    const world = z.object({ executionContextId: z.number().int() }).parse(
      await cdp.send("Page.createIsolatedWorld", {
        frameId: await this.targetId(),
        worldName: "opensteer-paint",
      }),
    );
    await cdp.send("Runtime.evaluate", {
      contextId: world.executionContextId,
      expression: "document.fullscreenElement ? document.exitFullscreen() : undefined",
      awaitPromise: true,
    });
  }

  async #layoutFence(signal?: AbortSignal): Promise<unknown> {
    // Prefer the preload's document_start IPC fence even while the page is still
    // streaming (`isLoadingMainFrame() === true`), because Electron's
    // `executeJavaScriptInIsolatedWorld` waits for `DidFinishLoad`.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal?.aborted || this.isClosed() || this.#hub.isCrashed()) {
        throw new Error("Electron browser layout fence aborted.");
      }
      const ready =
        this.#pageBridge.hasMainFrame(this.#webContents) ||
        (typeof this.#webContents.isLoadingMainFrame === "function" &&
          this.#webContents.isLoadingMainFrame() &&
          (await this.#pageBridge.waitForMainFrame(this.#webContents, signal)));
      if (ready) {
        try {
          return await this.#pageBridge.layoutFence(this.#webContents);
        } catch (error) {
          if (signal?.aborted || this.isClosed() || this.#hub.isCrashed()) throw error;
          if (
            attempt === 0 &&
            error instanceof Error &&
            (error.message === "Frame navigated." ||
              error.message === "Electron page preload is not active.")
          ) {
            continue;
          }
        }
      }
      break;
    }
    if (typeof this.#webContents.executeJavaScriptInIsolatedWorld === "function") {
      return this.#webContents.executeJavaScriptInIsolatedWorld(opensteerLayoutWorldId, [
        { code: "void document.documentElement?.offsetWidth" },
      ]);
    }
    return undefined;
  }

  #assertPlacementLive(owner = this.#serializeGeometry): void {
    if (owner !== this.#serializeGeometry)
      throw new Error("Electron page geometry owner was replaced.");
    this.#surfaceAbort.signal.throwIfAborted();
    if (!this.#serializeGeometry) throw new Error("Electron page geometry has no ledger owner.");
    if (this.isClosed()) throw new Error("Electron browser page is closed.");
    if (this.#hub.isCrashed()) throw new Error("Electron browser page crashed.");
  }

  #resizeRestingHost(size: { width: number; height: number }): void {
    if (
      this.#restingHost.isDestroyed() ||
      (this.#requestedRestingSize.width === size.width &&
        this.#requestedRestingSize.height === size.height)
    )
      return;
    this.#restingHost.setContentSize(size.width, size.height);
    // An OS-constrained host may report a smaller size. The child and ledger
    // retain their full layout; repeating this request cannot prove acceptance.
    this.#requestedRestingSize = { ...size };
  }

  async #applyPlacement(geometryLocked = false): Promise<void> {
    if (!geometryLocked) return this.#reconcile();
    const owner = this.#serializeGeometry;
    this.#assertPlacementLive(owner);
    if (this.#dialog) return;
    const deadline = performance.now() + placementWaitMs;
    const wait = <T>(start: () => Promise<T>, epoch?: AbortSignal): Promise<T> => {
      const remaining = deadline - performance.now();
      const timeoutError = () =>
        new BrowserPaintTimeoutError("Electron browser geometry timed out.");
      if (remaining <= 0) throw timeoutError();
      const lifecycle = this.#pageLifecycle.signal;
      const signal = epoch ? AbortSignal.any([lifecycle, epoch]) : lifecycle;
      signal.throwIfAborted();
      return withTimeout(start(), remaining, { signal, timeoutError });
    };
    this.#placementDemand += 1;
    this.#syncRenderingDemand();
    try {
      do {
        this.#assertPlacementLive(owner);
        if (this.#dialog) return;
        let placement = this.#placement();
        const previous = this.view.getBounds();
        if (
          previous.width !== placement.bounds.width ||
          previous.height !== placement.bounds.height
        ) {
          const epoch = this.#surfaceAbort.signal;
          try {
            await wait(() => this.#beforeResize?.() ?? Promise.resolve(), epoch);
          } catch (error) {
            this.#assertPlacementLive(owner);
            if (epoch !== this.#surfaceAbort.signal) continue;
            throw error;
          }
          this.#assertPlacementLive(owner);
          if (epoch !== this.#surfaceAbort.signal) continue;
          if (this.#dialog) return;
          placement = this.#placement();
        }
        const bounds = placement.bounds;
        if (!samePlacement(placement, this.#desiredPlacement)) {
          const resized = previous.width !== bounds.width || previous.height !== bounds.height;
          const metricsChanged = !sameCdpParameters(
            placement.emulation,
            this.#desiredPlacement.emulation,
          );
          this.#desiredPlacement = placement;
          if (resized) this.#boundsRevision += 1;
          if (resized || metricsChanged) this.#invalidateAppliedSurface();
        }
        const mount = this.#mount;
        const justAttached = Boolean(mount && !mount.attached && !placement.parked);
        if (placement.parked) {
          this.#resizeRestingHost(bounds);
          if (mount?.attached) {
            mount.attached = false;
            this.#cancelPaint("reparent");
            this.view.setBorderRadius(0);
            this.#restingHost.contentView.addChildView(this.view);
            this.#syncRenderingDemand();
          }
        }
        // Reparenting moves the view without this pass: what it has is read, not assumed.
        const actual = this.view.getBounds();
        if (
          actual.x !== bounds.x ||
          actual.y !== bounds.y ||
          actual.width !== bounds.width ||
          actual.height !== bounds.height
        )
          this.view.setBounds(bounds);
        if (justAttached && this.#mount) {
          this.view.setBorderRadius(15);
          this.#mount.window.contentView.addChildView(this.view);
          this.#mount.attached = true;
          this.#syncRenderingDemand();
          // Reparenting a view whose bounds changed while inside the hidden restingHost
          // needs an explicit invalidation + layout fence inside the destination window so
          // Chromium flushes the new visual properties to Blink immediately.
          if (typeof this.#webContents.invalidate === "function") this.#webContents.invalidate();
        }
        if (this.#capture && this.#capture.rasterScale !== this.#displayScale())
          this.#invalidateAppliedSurface();
        this.#mount?.onPlaced(placement);
        if (this.#appliedSurfaceRevision === this.#surfaceRevision) return;
        const revision = this.#surfaceRevision;
        const signal = this.#surfaceAbort.signal;
        const metrics = placement.emulation;
        if (!metrics && this.#metricsOverride === null) this.#metricsSurfaceRevision = revision;
        const needsLayoutFence =
          this.#fenceRequired ||
          justAttached ||
          !this.#mount?.attached ||
          placement.parked ||
          this.#paintWaiters.size > 0 ||
          this.#activeMediaSessions > 0 ||
          this.#hub.isScreencasting();
        this.#awaitingRendererMetrics = true;
        try {
          if (metrics !== null || this.#metricsOverride !== null) {
            // Only attach/use CDP when device emulation or crop override is active
            // (or being cleared). Normal human sizing stays 100% debugger-free.
            const cdp = await wait(() => this.cdp(), signal);
            this.#assertPlacementLive(owner);
            if (signal.aborted) continue;
            if (this.#boundsRevision !== this.#metricsBoundsRevision)
              await wait(() => cdp.send("Page.getLayoutMetrics"), signal);
            this.#assertPlacementLive(owner);
            if (signal.aborted) continue;
            if (metrics) {
              // A timed-out command can apply later. A subsequent non-emulated
              // placement must still ask Chromium to clear it.
              this.#metricsOverride = metrics;
              await wait(
                () => cdp.send("Emulation.setDeviceMetricsOverride", { ...metrics }),
                signal,
              );
            } else if (this.#metricsOverride !== null) {
              await wait(() => cdp.send("Emulation.clearDeviceMetricsOverride"), signal);
              this.#metricsOverride = null;
            }
            this.#assertPlacementLive(owner);
            if (signal.aborted) continue;
            this.#metricsSurfaceRevision = revision;
            await wait(() => cdp.send("Page.getLayoutMetrics"), signal);
            this.#assertPlacementLive(owner);
            if (signal.aborted) continue;
            this.#fenceRequired = false;
            this.#metricsBoundsRevision = this.#boundsRevision;
          } else if (needsLayoutFence) {
            this.#metricsSurfaceRevision = revision;
            await wait(() => this.#layoutFence(signal), signal);
            this.#assertPlacementLive(owner);
            if (signal.aborted) continue;
            this.#fenceRequired = false;
            this.#metricsBoundsRevision = this.#boundsRevision;
          } else {
            // Live native resizing without active emulation, paint waiters, or
            // streaming lets Chromium resize the WebContentsView asynchronously
            // at display refresh rate without forcing synchronous main-thread
            // layout reflows on every drag tick. `#metricsBoundsRevision` stays
            // behind `#boundsRevision` so any subsequent paint/capture/emulation
            // consumer fences on demand.
            this.#metricsSurfaceRevision = revision;
          }
          this.#appliedSurfaceRevision = revision;
          const rasterScale = this.#displayScale();
          const prevKey = this.#captureKey;
          if (
            prevKey === null ||
            prevKey.width !== bounds.width ||
            prevKey.height !== bounds.height ||
            prevKey.rasterScale !== rasterScale ||
            !samePageGeometry(prevKey.geometry, this.#geometry)
          ) {
            this.#captureRevision += 1;
            this.#captureKey = {
              width: bounds.width,
              height: bounds.height,
              rasterScale,
              geometry: this.#geometry,
            };
          }
          this.#capture = {
            width: bounds.width,
            height: bounds.height,
            rasterScale,
            revision: this.#captureRevision,
          };
          for (const listener of this.#captureListeners) listener();
          this.#subscribePaint();
        } catch (error) {
          this.#assertPlacementLive(owner);
          if (!signal.aborted) {
            const retryable =
              /Frame navigated|preload is not active|Execution context was destroyed|Cannot find context|Not attached to an active page/i;
            if (error instanceof Error && error.message.match(retryable))
              throw new BrowserPlacementRetryError(error.message, { cause: error });
            throw error;
          }
        } finally {
          this.#awaitingRendererMetrics = false;
        }
      } while (this.#appliedSurfaceRevision !== this.#surfaceRevision);
    } finally {
      this.#placementDemand = Math.max(0, this.#placementDemand - 1);
      this.#syncRenderingDemand();
    }
  }

  displayChanged(): void {
    if (this.#capture && this.#capture.rasterScale !== this.#displayScale())
      void this.invalidateSurface().catch(() => undefined);
  }

  #displayScale(): number {
    const owner = this.#mount?.attached ? this.#mount.window : this.#restingHost;
    return screen.getDisplayMatching(owner.getBounds()).scaleFactor;
  }

  #lastEffectiveDemanded: boolean | null = null;
  #lastAttached: boolean | null = null;

  #syncRenderingDemand(force = false): void {
    if (this.isClosed() || this.#restingHost.isDestroyed()) return;
    const demanded =
      this.#renderingDemand ||
      this.#placementDemand > 0 ||
      this.#previewDemand > 0 ||
      this.#paintWaiters.size > 0 ||
      this.#activeMediaSessions > 0;
    const attached = Boolean(this.#mount?.attached);
    if (!force && this.#lastEffectiveDemanded === demanded && this.#lastAttached === attached)
      return;
    this.#lastEffectiveDemanded = demanded;
    this.#lastAttached = attached;
    this.#webContents.backgroundThrottling = !demanded;
    if (attached) {
      if (this.#restingHost.isVisible()) this.#restingHost.hide();
    } else if (demanded && process.platform !== "linux") {
      if (!this.#restingHost.isVisible()) this.#restingHost.showInactive();
    } else if (this.#restingHost.isVisible()) this.#restingHost.hide();
  }

  /**
   * Copies the surface: unlike `Page.captureScreenshot`, this never resizes the
   * view, whatever its emulation. The bitmap is view DIPs at the display's
   * scale, whatever device scale factor a page emulates, cropped from the
   * top left when the view is smaller than the page.
   */
  async captureViewport(
    { clip, format, layout, pageScale, quality, maxImageBytes }: ViewportCaptureRequest,
    signal?: AbortSignal,
  ): Promise<ViewportCapture> {
    signal?.throwIfAborted();
    const cdp = await raceAbort(this.cdp(), signal);
    const release = cdp.retainRendering?.();
    try {
      await this.#drawnFrame(cdp, signal);
      const image = await this.#surfaceImage(signal);
      signal?.throwIfAborted();
      const bounds = this.view.getBounds();
      const visible = {
        height: Math.round(bounds.height / pageScale),
        width: Math.round(bounds.width / pageScale),
      };
      const plan = viewportCapturePlan(image.getSize(), visible, clip);
      const { crop } = this.#desiredPlacement;
      const size = image.getSize();
      const x = Math.min(size.width - 1, Math.round(plan.source.x));
      const y = Math.min(size.height - 1, Math.round(plan.source.y));
      const picture = image
        .crop({
          x,
          y,
          width: Math.max(1, Math.min(size.width - x, Math.round(plan.source.width))),
          height: Math.max(1, Math.min(size.height - y, Math.round(plan.source.height))),
        })
        .resize({ ...plan.output, quality: "better" });
      return {
        data: await this.#encode(cdp, picture, format, quality, maxImageBytes, signal),
        ...(crop.right || crop.bottom
          ? {
              cropped: {
                page: {
                  height: Math.round(layout.height / pageScale),
                  width: Math.round(layout.width / pageScale),
                },
                visible,
              },
            }
          : {}),
      };
    } finally {
      release?.();
    }
  }

  /**
   * Debugger-free, multi-frame privacy-checked JPEG preview capture directly from the native
   * compositor surface. Used for both bound Host previews (`Opensteer.tabPreview`) and local
   * Desktop tabs without attaching CDP or waking/flashing hidden windows.
   */
  async capturePreview(options?: {
    readonly signal?: AbortSignal;
    readonly expectedUrl?: string;
  }): Promise<PagePreviewCapture | null> {
    const timeoutMs = browserTabPreviewLimits.captureMs;
    const captureSignal = options?.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    const deadlineMs = Date.now() + timeoutMs;
    if (captureSignal.aborted) return null;
    const readEligibleUrl = (): string | null => {
      if (
        captureSignal.aborted ||
        this.isClosed() ||
        this.#webContents.isDestroyed() ||
        this.#dialog !== null
      )
        return null;
      const doc = this.nativeSurface.currentDocument();
      if (doc.loading || doc.pendingUrl || doc.navigationError) return null;
      if (!/^https?:\/\//u.test(doc.url)) return null;
      if (options?.expectedUrl !== undefined && doc.url !== options.expectedUrl) return null;
      if (this.#webContents.getURL() !== doc.url) return null;
      return doc.url;
    };
    const checkAttachedDebuggerDom = async (includeChildTargets: boolean): Promise<boolean> => {
      // Never attach webContents.debugger for previews. When a debugger is already attached
      // (for example, an active agent session), use DOM.getDocument(pierce: true) on the root
      // target (and any OOPIF child targets when cross-origin frames are present) to reject
      // author closed shadow roots without adding attachments or main-world JS.
      if (!this.#webContents.debugger?.isAttached()) return true;
      return this.#hub.inspectAttachedPreviewDom(includeChildTargets, captureSignal);
    };
    const url = readEligibleUrl();
    if (!url) return null;
    const token = randomUUID();
    let checked: Awaited<ReturnType<ElectronPageBridge["checkPreviewAllowed"]>> = null;
    this.#previewDemand += 1;
    this.#syncRenderingDemand();
    try {
      checked = await this.#pageBridge.checkPreviewAllowed(
        this.#webContents,
        token,
        true,
        timeoutMs,
        {
          signal: captureSignal,
          deadlineMs,
        },
      );
      if (!checked || readEligibleUrl() !== url) return null;
      const domBeforeOk = await checkAttachedDebuggerDom(checked.frames.size > 0);
      if (!domBeforeOk || readEligibleUrl() !== url) return null;
      // Require a freshly painted compositor frame within the guarded interval so capturePage
      // cannot return stale pixels predating the "before" DOM privacy check.
      const painted = await this.#pageBridge.waitPreviewPaint(this.#webContents, checked, {
        signal: captureSignal,
        deadlineMs,
      });
      if (!painted || readEligibleUrl() !== url) return null;
      let image: NativeImage;
      try {
        image = await this.#surfaceImage(captureSignal);
      } catch {
        return null;
      }
      if (readEligibleUrl() !== url) return null;
      const size = image.getSize();
      if (size.width < 1 || size.height < 1) return null;
      const {
        width: maxWidth,
        height: maxHeight,
        maxHeightRatio,
        maxBytes,
      } = browserTabPreviewLimits;
      const cropHeight = Math.min(size.height, Math.round(size.width * maxHeightRatio));
      const scale = Math.min(1, maxWidth / size.width, maxHeight / cropHeight);
      const targetWidth = Math.max(1, Math.round(size.width * scale));
      const targetHeight = Math.max(1, Math.round(cropHeight * scale));
      const cropped =
        cropHeight < size.height
          ? image.crop({ x: 0, y: 0, width: size.width, height: cropHeight })
          : image;
      const picture =
        targetWidth !== size.width || targetHeight !== cropHeight
          ? cropped.resize({ width: targetWidth, height: targetHeight, quality: "better" })
          : cropped;
      const bytes = picture.toJPEG(70);
      if (bytes.byteLength === 0 || bytes.byteLength > maxBytes) return null;
      const [stillAllowed, domAfterOk] = await Promise.all([
        this.#pageBridge.checkPreviewAllowed(this.#webContents, token, false, timeoutMs, {
          previous: checked,
          signal: captureSignal,
          deadlineMs,
        }),
        checkAttachedDebuggerDom(checked.frames.size > 0),
      ]);
      if (!stillAllowed || !domAfterOk || readEligibleUrl() !== url) return null;
      return {
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        width: targetWidth,
        height: targetHeight,
        url,
      };
    } finally {
      this.#previewDemand = Math.max(0, this.#previewDemand - 1);
      this.#syncRenderingDemand();
      // Unconditionally dispatch token-gated cleanup so any child frame skipped on an early
      // post-check rejection immediately releases its renderer MutationObserver (frames whose
      // post-check already ran ignore the matching token as a no-op).
      if (checked) {
        this.#pageBridge.releasePreviewGuard(this.#webContents, token, checked);
      }
    }
  }

  /** A world page scripts and agents never reach. */
  async #inFrameWorld(cdp: CdpSession, expression: string, signal?: AbortSignal): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        this.#frameWorld ??= z.object({ executionContextId: z.number().int() }).parse(
          await raceAbort(
            cdp.send("Page.createIsolatedWorld", {
              frameId: await raceAbort(this.targetId(), signal),
              worldName: "opensteer-frame",
            }),
            signal,
          ),
        ).executionContextId;
        const { exceptionDetails, result } = z
          .object({
            exceptionDetails: z.unknown().optional(),
            result: z.object({ value: z.unknown().optional() }),
          })
          .parse(
            await raceAbort(
              cdp.send("Runtime.evaluate", {
                awaitPromise: true,
                contextId: this.#frameWorld,
                expression,
                returnByValue: true,
              }),
              signal,
            ),
          );
        if (exceptionDetails) throw new Error("The page could not run a capture step.");
        return result.value;
      } catch (error) {
        if (signal?.aborted) throw error;
        // A navigation takes the world with it.
        this.#frameWorld = null;
        if (attempt > 0) throw error;
      }
    }
  }

  /** `capturePage` copies the last frame drawn, which can predate the page's latest change. */
  async #drawnFrame(cdp: CdpSession, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const frames =
      "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))";
    // A page that draws nothing has nothing newer to show.
    try {
      await withTimeout(this.#inFrameWorld(cdp, frames, signal), 1_000, {
        ...(signal ? { signal } : {}),
        timeoutError: () => new Error("No frame."),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }

  async #surfaceImage(signal?: AbortSignal): Promise<NativeImage> {
    const copy = async (): Promise<NativeImage> => {
      signal?.throwIfAborted();
      this.#activeSurfaceCopies += 1;
      let rawSettled = false;
      let handedToStalled = false;
      const raw = this.#webContents.capturePage(undefined, { stayHidden: true });
      const markSettled = () => {
        rawSettled = true;
      };
      void raw.then(markSettled, markSettled);
      try {
        return await raceAbort(raw, signal);
      } catch (error) {
        if (signal?.aborted && !rawSettled) {
          handedToStalled = true;
          this.#stalledSurfaceCopies += 1;
          const finishStalled = () => {
            this.#stalledSurfaceCopies = Math.max(0, this.#stalledSurfaceCopies - 1);
          };
          void raw.then(finishStalled, finishStalled);
        }
        throw error;
      } finally {
        this.#activeSurfaceCopies = Math.max(0, this.#activeSurfaceCopies - 1);
        if (!handedToStalled) void raw.catch(() => undefined);
      }
    };
    // Chromium fails one copy while a navigation swaps the surface.
    const image = await copy().catch((error) => {
      if (signal?.aborted) throw error;
      return copy();
    });
    if (image.isEmpty()) throw new Error("The page has no picture yet.");
    return image;
  }

  async #encode(
    cdp: CdpSession,
    image: NativeImage,
    format: ViewportCaptureRequest["format"],
    quality: number | undefined,
    maxImageBytes?: number,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    const bytes = format === "jpeg" ? image.toJPEG(quality ?? 80) : image.toPNG();
    if (format !== "webp" && maxImageBytes !== undefined && bytes.length > maxImageBytes)
      throw screenshotImageLimit(bytes.length, maxImageBytes);
    const data = bytes.toString("base64");
    if (format !== "webp") return data;
    const size = image.getSize();
    const plan = { output: size, source: { x: 0, y: 0, ...size } };
    // nativeImage has no WebP encoder; the page's own does.
    const encoded = z.union([z.string(), z.number().int().positive()]).parse(
      await this.#inFrameWorld(
        cdp,
        viewportImageScript(data, plan, {
          format,
          ...(maxImageBytes === undefined ? {} : { maxImageBytes }),
          ...(quality === undefined ? {} : { quality }),
        }),
        signal,
      ),
    );
    if (typeof encoded === "number") {
      if (maxImageBytes === undefined) throw new Error("The page returned no screenshot.");
      throw screenshotImageLimit(encoded, maxImageBytes);
    }
    return encoded;
  }

  loadInitialUrl(url: string, options?: Electron.LoadURLOptions): Promise<void> {
    if (!isAllowedBrowserNavigation(url)) {
      return Promise.reject(new Error("Electron browser navigation scheme is not allowed."));
    }
    return this.nativeSurface.loadInitialUrl(url, options);
  }

  cdp(): Promise<CdpSession> {
    return this.#cdpPromise;
  }

  agentCdp(role: "agent" | "standard" = "agent"): Promise<CdpSession> {
    return this.#hub.open(role);
  }

  #humanClose: Promise<boolean> | null = null;

  requestHumanClose(): Promise<boolean> {
    const contents = this.#webContents;
    if (contents.isDestroyed()) return Promise.resolve(true);
    if (this.#humanClose) return this.#humanClose;
    const result = Promise.withResolvers<boolean>();
    const closed = () => result.resolve(true);
    const prevented = (event: Electron.Event) => {
      const leave = dialog.showMessageBoxSync({
        type: "question",
        message: "Leave this page?",
        detail: "Changes you made may not be saved.",
        buttons: ["Stay", "Leave"],
        defaultId: 0,
        cancelId: 0,
      });
      if (leave === 1) event.preventDefault();
      else result.resolve(false);
    };
    this.#humanClose = result.promise.finally(() => {
      this.#humanClose = null;
      if (!contents.isDestroyed()) {
        contents.off("destroyed", closed);
        contents.off("will-prevent-unload", prevented);
      }
    });
    contents.once("destroyed", closed);
    contents.once("will-prevent-unload", prevented);
    try {
      contents.close({ waitForBeforeUnload: true });
    } catch (error) {
      result.reject(error);
    }
    return this.#humanClose;
  }

  close(): Promise<void> {
    this.#closeRequested = true;
    this.#closePromise ??= this.#close().catch((error: unknown) => {
      this.#closePromise = undefined;
      throw error;
    });
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    if (this.#webContents.isDestroyed()) return;
    this.#passkeyBridge?.close();
    this.#webContents.stopFindInPage("clearSelection");
    this.#renderingDemand = false;
    this.unmount();
    this.#cancelPaint();
    this.#syncRenderingDemand();
    // Closing the page ends commands still waiting for that renderer.
    const cleanup = this.#hub.close().catch(() => this.#onPageCleanupFailure?.());
    await this.#disposeContents();
    await cleanup;
  }

  async #disposeContents(): Promise<void> {
    const contents = this.#webContents;
    if (contents.isDestroyed()) return;
    try {
      this.#rendererPid = contents.getOSProcessId();
    } catch {
      this.#rendererPid = 0;
    }
    const destroyed = Promise.withResolvers<void>();
    contents.once("destroyed", destroyed.resolve);
    try {
      try {
        contents.close({ waitForBeforeUnload: false });
        await withTimeout(destroyed.promise, pageCloseGraceMs, {
          timeoutError: () => new Error("Electron browser page didn't close."),
        });
      } catch {
        if (!contents.isDestroyed()) destroyWebContents(contents);
        await withTimeout(destroyed.promise, pageDestroyMs, {
          timeoutError: () => new Error("Electron browser page wasn't destroyed."),
        });
      }
    } finally {
      if (!contents.isDestroyed()) contents.off("destroyed", destroyed.resolve);
    }
  }

  /** The confirmation is the WebContents' own `destroyed`; a settled close or destroy call is not. */
  isClosed(): boolean {
    return this.#webContents.isDestroyed();
  }

  onClose(listener: (cause?: PageGoneCause) => void): void {
    if (this.#goneListeners.has(listener)) return;
    const destroyed = () => listener(this.#contextEnding ? "context" : "page");
    this.#goneListeners.set(listener, destroyed);
    this.#webContents.on("destroyed", destroyed);
  }

  onRendererGone(listener: (cause: RendererGoneCause) => void): () => void {
    const gone = (_event: unknown, details: Electron.RenderProcessGoneDetails) =>
      listener(details.reason === "clean-exit" ? "exited" : "crashed");
    this.#webContents.on("render-process-gone", gone);
    return () => this.#webContents.off("render-process-gone", gone);
  }

  rendererExit(): RendererExit | null {
    const pid = this.#rendererPid;
    if (pid <= 0) return null;
    if (!app.getAppMetrics().some((metric) => metric.pid === pid)) return "exited";
    for (const contents of webContents.getAllWebContents()) {
      if (contents.isDestroyed()) continue;
      for (const frame of contents.mainFrame?.framesInSubtree ?? [])
        if (!frame.isDestroyed() && frame.osProcessId === pid) return "shared";
    }
    return "running";
  }

  offClose(listener: (cause?: PageGoneCause) => void): void {
    const destroyed = this.#goneListeners.get(listener);
    if (!destroyed) return;
    this.#goneListeners.delete(listener);
    this.#webContents.off("destroyed", destroyed);
  }

  onMetadataChanged(listener: () => void): void {
    this.#webContents.on("page-title-updated", listener);
    this.#webContents.on("did-navigate", listener);
    this.#webContents.on("did-navigate-in-page", listener);
    this.#webContents.on("did-finish-load", listener);
  }

  offMetadataChanged(listener: () => void): void {
    this.#webContents.off("page-title-updated", listener);
    this.#webContents.off("did-navigate", listener);
    this.#webContents.off("did-navigate-in-page", listener);
    this.#webContents.off("did-finish-load", listener);
  }

  onFrameNavigated(listener: (url: string) => void): void {
    this.#webContents.on("did-frame-navigate", (_event, url) => listener(url));
  }

  opener(): Promise<BrowserPage | null> {
    return Promise.resolve(this.#opener);
  }

  /** Its target, once anyone has asked for it. */
  knownTargetId: string | undefined;

  targetId(): Promise<string> {
    if (!this.#targetIdPromise) {
      const nativeTargetId = this.#webContents.isDestroyed()
        ? undefined
        : (
            this.#webContents as WebContents & { getOrCreateDevToolsTargetId?: () => string }
          ).getOrCreateDevToolsTargetId?.();
      if (
        typeof nativeTargetId === "string" &&
        nativeTargetId.length >= 1 &&
        nativeTargetId.length <= 512
      ) {
        this.#targetIdPromise = Promise.resolve(nativeTargetId);
        this.knownTargetId = nativeTargetId;
      } else {
        this.#targetIdPromise = this.#hub.open("platform").then(async (channel) => {
          try {
            const response = asRecord(await channel.send("Target.getTargetInfo"));
            const targetId = asRecord(response.targetInfo).targetId;
            if (typeof targetId !== "string" || targetId.length < 1 || targetId.length > 512) {
              throw new Error("Electron WebContents did not expose a valid CDP target ID.");
            }
            return targetId;
          } finally {
            await channel.close();
          }
        });
      }
      this.#targetIdPromise.then(
        (targetId) => (this.knownTargetId = targetId),
        () => undefined,
      );
    }
    return this.#targetIdPromise;
  }

  async targetInfo(): Promise<Record<string, unknown>> {
    await this.#restore;
    return {
      attached: this.#webContents.debugger.isAttached(),
      browserContextId: "opensteer-electron-profile",
      canAccessOpener: !!this.#opener && !this.#opener.isClosed(),
      openerId:
        this.#opener && !this.#opener.isClosed() ? await this.#opener.targetId() : undefined,
      targetId: await this.targetId(),
      title: await this.title(),
      type: "page",
      url: this.url(),
    };
  }

  title(): Promise<string> {
    return Promise.resolve(this.#webContents.getTitle());
  }

  url(): string {
    return this.#webContents.getURL() || "about:blank";
  }

  get webContentsId(): number {
    return this.#webContents.id;
  }

  /** All that agents had under way or prepared here ends. */
  endAgentWork(): void {
    this.#hub.endAgentWork();
  }

  isConnectionControlled(): boolean {
    return this.#connectionControlled;
  }

  setConnectionControlled(controlled: boolean): void {
    this.#connectionControlled = controlled;
    if (!this.#webContents.isDestroyed())
      this.#onConnectionWebContents?.(this.#webContents.id, controlled);
  }

  installPopupHandler(
    securePreferences: WebPreferences,
    create: (options: ElectronPopupWindowOptions, details: ElectronPopupDetails) => WebContents,
  ): void {
    const contents = this.#webContents;
    this.#webContents.setWindowOpenHandler((details) => {
      if (!isAllowedBrowserNavigation(details.url, true, !this.#connectionControlled))
        return { action: "deny" };
      const opener = isExtensionUrl(details.url) ? windowOpenerVerdict(contents, details) : "allow";
      if (opener === "deny") return { action: "deny" };
      return {
        action: "allow",
        // A window Electron navigates itself (window.open, a target=_blank link) is judged again
        // by its own first navigation, which names the frame that opened it. One Opensteer would
        // load itself (OpenURLFromTab) starts blank instead when that frame is unknown.
        createWindow: (options) =>
          create(
            options as ElectronPopupWindowOptions,
            opener === "popup-judges" && !(options as ElectronPopupWindowOptions).webContents
              ? { ...details, url: "about:blank" }
              : details,
          ),
        outlivesOpener: true,
        overrideBrowserWindowOptions: {
          show: false,
          webPreferences: securePreferences,
        },
      };
    });
  }
}

interface ElectronPopupDetails {
  readonly disposition: string;
  readonly referrer?: Electron.Referrer;
  readonly url: string;
}

type ChannelRole = "agent" | "platform";

interface ProfileInventory {
  /** The agent channel whose Profiler.start opened it. */
  readonly channel: ElectronCdpChannel;
  readonly sessionId: string;
  readonly scripts: CdpProductIsolation;
  readonly isolate: string;
  readonly renderer: number;
  readonly context: number;
}

/**
 * Standard clients each use a separate Chromium session on the page. The other
 * channels share the main session of `webContents.debugger`. Each channel must
 * behave as a fresh CDP session, which the agent CDP router relies on to know
 * every frame's main world: Chromium reports every live execution context to
 * a session that enables Runtime. Only the first enable of a shared session
 * reaches Chromium, so the hub enables Runtime itself for as long as the
 * debugger is attached, keeps the contexts, and reports them to each channel
 * that enables Runtime.
 *
 * Commands go to Chromium as they are issued, without waiting for earlier
 * answers: an agent's evaluation awaiting a promise never holds the person's
 * input, navigation or another channel's screencast acknowledgements, and a
 * promise that waits for the person's input can settle. Shared state, domain enables and
 * disables, screencast ownership and Runtime subscription, changes one
 * operation at a time, so such a change can wait behind another channel's. A
 * channel's later command of the same domain waits for it; a command of
 * another domain does not, and can reach Chromium first.
 *
 * Agents' screencasts pass through here; a person's picture of the page is the
 * media plane's tab capture and never a CDP screencast. Channels that ask for
 * the same settings share one cast, and one that joins a cast is handed its
 * latest frame, so an agent joining a static page gets its first frame at
 * once. Chromium counts one acknowledgement per frame it sent, so it hears
 * one for each, from the first of the cast's owners to acknowledge it.
 */
class ElectronDebuggerHub {
  readonly #channels = new Set<ElectronCdpChannel>();
  readonly #contexts = new ExecutionContextInventory();
  readonly #agentWorlds = new CdpProductIsolation();
  readonly #profileInspections = new Map<
    string,
    (method: string, parameters: CdpParameters) => void
  >();
  #profileContextGeneration = 0;
  /**
   * The page's scripts as they are parsed, from an agent's Profiler.start to
   * its stop, so a script the page ran and dropped meanwhile is still known.
   */
  #profileInventory: ProfileInventory | null = null;
  #profileInventoryOpening: Promise<unknown> | null = null;
  /** Each agent channel's Profiler.start under way; its later Profiler commands follow it. */
  readonly #profileStarts = new Map<ElectronCdpChannel, Promise<unknown>>();
  readonly #onProfileRefused: ElectronBrowserLauncherOptions["onProfileRefused"];
  readonly #tryHandleNativeDialog:
    ((accept: boolean, promptText?: string) => Promise<boolean>) | undefined;
  readonly #hasOpenDialog: (() => boolean) | undefined;
  readonly #debugger: Debugger;
  readonly #detachedSessions = new Set<string>();
  /** The turn in which Chromium told of an end here; settles with the next one (`#letGo`). */
  #telling: Promise<void> | null = null;
  /** The idle debugger is let go of once that turn is over; a channel that opens waits for it. */
  #leaving: Promise<void> | null = null;
  readonly #closing = Promise.withResolvers<void>();
  readonly #destroyed: Promise<void>;
  readonly #domainOwners = new Map<string, Set<ElectronCdpChannel>>();
  /**
   * True when the last owner of CDP `Page` released it while a screencast still owned
   * the page's own session (`lane.id === undefined`). Chromium's `PageHandler::Disable()`
   * stops any active screencast on that session, so `Page.disable` is deferred until
   * that screencast finishes.
   */
  #pageDisableDeferred = false;
  readonly #persistentPlatformDomains: ReadonlySet<string>;
  readonly #onRendererReady: (() => void) | undefined;
  readonly #events = new EventEmitter();
  /**
   * Chromium's own answers to input it has not answered yet. Callers can be
   * rejected sooner; the input stays the page's until its answer arrives.
   */
  readonly #outstandingInput = new Set<Promise<void>>();
  readonly #pending = new Set<(error: Error) => void>();
  #rendererGeneration = 0;
  #crashed = false;
  readonly #renderingOwners = new Map<ElectronCdpChannel, number>();
  /**
   * The page's screencasts, one for each set of settings someone asked for (`castKey`): an owner
   * gets frames in the format and size it asked for, always, and owners who asked for the same
   * share one. At most `maxCastsPerPage` at once.
   */
  readonly #casts = new Set<Screencast>();
  /** Each screencasting channel's cast. */
  readonly #castOf = new Map<ElectronCdpChannel, Screencast>();
  /**
   * What each owner was handed, in order: which run's frame, by Chromium's frame `sessionId`. An
   * ack names only that id, and two runs in two sessions can share one, so this is what tells
   * which run an ack belongs to.
   */
  readonly #handed = new Map<
    ElectronCdpChannel,
    { readonly run: CastRun; readonly frame: number }[]
  >();
  #castStarts = 0;
  /** Per-channel cast generation, bumped when `#ownSessionGone` ends that channel's cast (U2). */
  readonly #castGenerations = new WeakMap<ElectronCdpChannel, number>();
  /** Per-channel pending cast commands, failed when `#ownSessionGone` ends that channel's cast (U2). */
  readonly #castPending = new Map<ElectronCdpChannel, Set<(error: Error) => void>>();
  /**
   * What belongs to the debugger session now attached, and dies with it: made when the hub attaches
   * the debugger, discarded at every detach, the hub's own and Electron's (`#debuggerSessionEnded`).
   */
  #session = new DebuggerSessionState();
  readonly #webContents: WebContents;
  readonly #setRenderingDemand: (demanded: boolean, force?: boolean) => void;
  readonly #prepareInput: () => Promise<void>;
  readonly #displayScale: () => number;
  readonly #readWheelMetrics:
    (() => { readonly ready: boolean; readonly pageScale: number }) | undefined;
  #inputReady: Promise<void> | null = null;
  #deviceScaleFactor: number | null = null;
  readonly #deviceMetricsOwners = new Set<ElectronCdpChannel>();
  readonly #focusEmulationOwners = new Set<ElectronCdpChannel>();
  #inFlightCommands = 0;
  /** Settles once an explicit Runtime.enable has reported every live context. */
  #runtimeAttachment: Promise<void> | null = null;
  #closed = false;
  readonly #forcedDisposal = Promise.withResolvers<void>();
  #forced = false;
  #closePromise: Promise<void> | undefined;
  /**
   * Resolves when the next Runtime command may go to Chromium. Browser-side
   * target identity and dialog ownership never wait for renderer contexts.
   */
  #gate: Promise<void> | null = null;
  #ownershipPending = 0;
  #ownershipTail: Promise<void> = Promise.resolve();
  /** The detach once no channel is left; a channel opened meanwhile waits for it. */
  #teardown: Promise<void> | null = null;
  #autoAttachRequest = 0;

  constructor(
    webContents: WebContents,
    setRenderingDemand: (demanded: boolean, force?: boolean) => void,
    prepareInput: () => Promise<void>,
    displayScale: () => number,
    persistentPlatformDomains: readonly string[] = [],
    onRendererReady?: () => void,
    onProfileRefused?: ElectronBrowserLauncherOptions["onProfileRefused"],
    tryHandleNativeDialog?: (accept: boolean, promptText?: string) => Promise<boolean>,
    hasOpenDialog?: () => boolean,
    readWheelMetrics?: () => { readonly ready: boolean; readonly pageScale: number },
  ) {
    this.#onProfileRefused = onProfileRefused;
    this.#tryHandleNativeDialog = tryHandleNativeDialog;
    this.#hasOpenDialog = hasOpenDialog;
    this.#readWheelMetrics = readWheelMetrics;
    this.#persistentPlatformDomains = new Set(persistentPlatformDomains);
    this.#onRendererReady = onRendererReady;
    this.#webContents = webContents;
    this.#setRenderingDemand = setRenderingDemand;
    this.#prepareInput = prepareInput;
    this.#displayScale = displayScale;
    this.#debugger = webContents.debugger;
    this.#destroyed = new Promise((resolve) => {
      webContents.once("destroyed", () => resolve());
    });
    this.#debugger.on("message", (_event, method, parameters, sessionId) => {
      const childId = method.startsWith("Target.") ? asRecord(parameters).sessionId : undefined;
      if (method === "Target.detachedFromTarget" && typeof childId === "string") {
        this.#toldOfAnEnd();
        this.#recordDetach(childId);
        if (!sessionId)
          for (const channel of this.#channels)
            if (channel.standard && channel.targetSessionId === childId) channel.targetEnded();
      } else if (method === "Target.attachedToTarget" && typeof childId === "string") {
        this.#detachedSessions.delete(childId);
      }
      if (sessionId) {
        // A cast's private session runs only its cast: its frames are for that cast's owners alone.
        if (
          this.#session.ownSessionsSeen.has(sessionId) &&
          !this.#profileInspections.has(sessionId)
        ) {
          if (method === "Page.screencastFrame") this.#laneFrame(sessionId, asRecord(parameters));
          return;
        }
        const inspectProfile = this.#profileInspections.get(sessionId);
        if (inspectProfile) {
          // It skips every pause; should one arrive anyway, the page never waits on it.
          if (method === "Debugger.paused")
            void this.#debugger
              .sendCommand("Debugger.resume", {}, sessionId)
              .catch(() => undefined);
          inspectProfile(method, asRecord(parameters));
          return;
        }
        const event = asRecord(parameters);
        for (const channel of this.#channels) {
          if (channel.targetSessionId !== sessionId) continue;
          const told =
            channel.standard || this.#agentWorlds.observe(method, event)
              ? event
              : this.#agentWorlds.withoutStack(method, event);
          if (told) channel.emit(method, told);
          else if (method === "Debugger.paused")
            void this.#debugger
              .sendCommand("Debugger.resume", {}, sessionId)
              .catch(() => undefined);
          return;
        }
        return;
      }
      const record = asRecord(parameters);
      if (method === "Runtime.executionContextsCleared") {
        this.#profileContextGeneration++;
        // Its scripts belonged to documents that are gone; a stop reads what is alive then.
        if (this.#profileInventory) void this.#closeProfileInventory(this.#profileInventory);
      }
      // The hub's own sessions are no channel's: none hears of them, by their identity. While an
      // attach of the hub's own is unanswered, any Target event may be about it: every one waits,
      // in order, until the answer says which session is the hub's.
      if (method.startsWith("Target.") && this.#session.ownAttaching > 0) {
        this.#session.held.push({ method, record });
        return;
      }
      this.#targetOrPageEvent(method, record);
    });
    this.#debugger.on("detach", (_event, reason) => {
      this.#sessionGone(new Error(`Electron CDP debugger detached: ${reason}.`));
      this.#events.emit("detach", reason);
    });
    webContents.on("render-process-gone", (_event, details) => {
      this.#toldOfAnEnd();
      this.#crashed = true;
      this.#deviceMetricsOwners.clear();
      this.#focusEmulationOwners.clear();
      this.#castsEnded("crashed");
      this.#interrupt(
        new Error(
          `Electron browser page crashed (${details.reason}); reload the page to continue.`,
        ),
      );
      this.#forgetContexts();
      this.#maybeDetachIdle();
    });
    webContents.once("destroyed", () =>
      this.#interrupt(new Error("Electron CDP target is closed.")),
    );
    // Electron applies background throttling to the renderer the page has when
    // it is set. A navigation can give the page a new renderer, which starts
    // hidden in the transparent resting window: until throttling is set again
    // it draws nothing, takes no clicks and gives a screencast no frame.
    webContents.on("did-navigate", () => {
      // The latest frame was the last document's: no one is handed it now.
      this.#forgetLatestFrames();
      this.#crashed = false;
      for (const channel of this.#channels) {
        channel.recovery?.resolve();
        channel.recovery = undefined;
      }
      this.#inputReady = null;
      this.#updateThrottling(true);
      // Only re-inventory execution contexts if a channel actively subscribes to Runtime.
      if (
        !this.#closed &&
        (this.#domainOwners.get("Runtime")?.size ?? 0) > 0 &&
        !this.#runtimeAttachment
      )
        void this.#enableRuntime().catch(() => undefined);
    });
  }

  get executionContexts(): Pick<ExecutionContextInventory, "entries"> {
    return this.#contexts;
  }

  get rendererGeneration(): number {
    return this.#rendererGeneration;
  }

  inputOutstanding(): boolean {
    return this.#outstandingInput.size > 0;
  }

  invalidateInput(): void {
    this.#inputReady = null;
  }

  isCrashed(): boolean {
    return this.#crashed;
  }

  isScreencasting(): boolean {
    return this.#castOf.size > 0 || this.#castStarts > 0;
  }

  isPageDomainEnabled(): boolean {
    return (this.#domainOwners.get("Page")?.size ?? 0) > 0 || this.#pageDisableDeferred;
  }

  noteDialogClosed(): void {
    if (!this.#pageDisableDeferred || this.#mustDeferPageDisable()) return;
    const generation = this.#rendererGeneration;
    void this.#serializeOwnership(() => this.#flushDeferredPageDisable(generation), false).catch(
      () => undefined,
    );
  }

  /** Only the fresh page's provider bootstrap may dispatch this initial batch. */
  bootstrapPlatform(install: (channel: ElectronCdpChannel) => void): ElectronCdpChannel {
    if (this.#channels.size || this.#runtimeAttachment || this.#ownershipPending || this.#closed)
      throw new Error("Electron platform bootstrap is already initialized.");
    const channel = new ElectronCdpChannel(this, "platform");
    this.#channels.add(channel);
    const domains = ["Page", "Network", "Security"];
    for (const domain of [...domains, "Runtime"]) {
      this.#domainOwners.set(domain, new Set([channel]));
      channel.enabledDomains.add(domain);
    }
    install(channel);
    this.#ensureAttached();
    // All owners and listeners exist before the first command can emit. This
    // fresh-session exception dispatches independent initial enables together;
    // their accounting and every later ownership change remain serialized.
    const completions = domains.map((domain) => {
      const owners = this.#domainOwners.get(domain)!;
      const command = this.#dispatch(`${domain}.enable`).catch((error: unknown) => {
        owners.delete(channel);
        channel.enabledDomains.delete(domain);
        if (owners.size === 0 && this.#domainOwners.get(domain) === owners)
          this.#domainOwners.delete(domain);
        void this.close().catch(() => undefined);
        throw error;
      });
      void command.catch(() => undefined);
      return { domain, command };
    });
    for (const { domain, command } of completions) {
      void this.#changeDomain(channel, domain, () => command).catch(() => undefined);
    }
    void this.#enableRuntime()
      .catch(() => this.close())
      .catch(() => undefined);
    return channel;
  }

  async open(role: ChannelRole | "standard"): Promise<ElectronCdpChannel> {
    // A channel never joins the session its predecessors gave up: a command
    // they abandoned can still take effect there, and Chromium reports the
    // contexts only to a fresh Runtime.enable.
    while (this.#teardown || this.#leaving) await (this.#teardown ?? this.#leaving);
    if (this.#closed || this.#webContents.isDestroyed())
      throw new Error("Electron CDP target is closed.");
    const channel = new ElectronCdpChannel(this, role, this.#agentWorlds);
    // Counted before any command runs, so a release cannot detach under it.
    this.#channels.add(channel);
    if (channel.role === "agent") {
      if (!channel.standard)
        for (const context of this.#contexts.entries()) channel.observeContext(context.description);
      // Agent channels attach the debugger on demand, WITHOUT calling Runtime.enable.
      // Passive platform channels never attach the debugger until a CDP command is sent.
      try {
        if (!this.#crashed) this.#ensureAttached();
      } catch (error) {
        await channel.close();
        throw error;
      }
    }
    this.#updateThrottling();
    return channel;
  }

  retainRendering(channel: ElectronCdpChannel): () => void {
    if (this.#closed || !this.#channels.has(channel)) return () => undefined;
    this.#renderingOwners.set(channel, (this.#renderingOwners.get(channel) ?? 0) + 1);
    this.#updateThrottling();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = this.#renderingOwners.get(channel) ?? 0;
      if (count <= 1) this.#renderingOwners.delete(channel);
      else this.#renderingOwners.set(channel, count - 1);
      this.#updateThrottling();
      this.#maybeDetachIdle();
    };
  }

  send(
    channel: ElectronCdpChannel,
    method: string,
    parameters?: Record<string, unknown>,
    cleanup = false,
  ): Promise<unknown> {
    // A new size makes the latest frame the wrong shape for anyone who joins after it.
    if (method.startsWith("Emulation.set") || method === "Emulation.clearDeviceMetricsOverride")
      this.#forgetLatestFrames();
    const command = Promise.withResolvers<unknown>();
    this.#pending.add(command.reject);
    const finish = (outcome: () => void) => {
      this.#pending.delete(command.reject);
      outcome();
      this.#maybeDetachIdle();
    };
    try {
      void this.#send(channel, method, parameters, cleanup).then(
        (result) => {
          if (channel.role === "agent" && !channel.standard && method !== "Profiler.stop") {
            try {
              this.#agentWorlds.observeResult(method, parameters ?? {}, result);
            } catch (error) {
              finish(() => command.reject(error));
              return;
            }
          }
          finish(() => command.resolve(result));
        },
        (error: unknown) => finish(() => command.reject(error)),
      );
    } catch (error) {
      finish(() => command.reject(error));
    }
    return command.promise;
  }

  #send(
    channel: ElectronCdpChannel,
    method: string,
    parameters?: Record<string, unknown>,
    cleanup = false,
  ): Promise<unknown> {
    if (channel.role === "agent" && method.startsWith("Profiler.") && method !== "Profiler.start") {
      // A command sent behind a Profiler.start reaches Chromium after it, as it was sent.
      const starting = this.#profileStarts.get(channel);
      if (starting)
        return starting.then(
          () => this.#send(channel, method, parameters, cleanup),
          () => this.#send(channel, method, parameters, cleanup),
        );
    }
    const sent = this.#route(channel, method, parameters, cleanup);
    if (channel.role !== "agent" || method !== "Profiler.disable") return sent;
    // Disabling the profiler ends its profile with no stop to classify.
    return sent.finally(() => {
      const live = this.#profileInventory;
      if (live?.channel === channel) void this.#closeProfileInventory(live);
    });
  }

  #route(
    channel: ElectronCdpChannel,
    method: string,
    parameters?: Record<string, unknown>,
    _cleanup = false,
  ): Promise<unknown> {
    const generation = this.#rendererGeneration;
    if (channel.role === "platform") this.#agentWorlds.observePlatformCommand(method, parameters);
    if (
      channel.role === "agent" &&
      !channel.standard &&
      !method.startsWith("Debugger.") &&
      method !== "Runtime.runScript" &&
      method !== "Page.removeScriptToEvaluateOnNewDocument"
    )
      this.#agentWorlds.assertCommand(method, parameters);
    const send = (method: string, parameters?: Record<string, unknown>) => {
      if (channel.standard) return this.#sendInTarget(channel, method, parameters);
      if (channel.role === "agent" && method === "Profiler.stop")
        return this.#stopAgentProfile(channel, parameters);
      if (channel.role === "agent" && method === "Profiler.start")
        return this.#startAgentProfile(channel, parameters);
      return this.#command(method, parameters);
    };
    if (channel.role === "agent" && method.startsWith("Target."))
      return this.#sendInTarget(channel, method, parameters);
    if (this.#closed || !this.#channels.has(channel))
      return Promise.reject(new Error("CDP channel is closed."));
    if (
      channel.role === "agent" &&
      (method === "Page.bringToFront" || method === "Target.activateTarget")
    )
      return Promise.resolve({});
    // A first-document dialog can hold Runtime.enable or Page.enable. Its
    // answer releases those waits, so it must reach the browser ahead of them.
    // When human-tab dialogs were intercepted natively via Electron's `-run-dialog`
    // (no CDP `Page.enable` active), resolve that native dialog callback first.
    if (method === "Page.handleJavaScriptDialog") {
      if (this.#tryHandleNativeDialog) {
        const accept = parameters?.accept === true;
        const promptText =
          typeof parameters?.promptText === "string" ? parameters.promptText : undefined;
        return this.#tryHandleNativeDialog(accept, promptText).then((handled) =>
          handled ? {} : send(method, parameters),
        );
      }
      return send(method, parameters);
    }
    if (method === "Emulation.setDeviceMetricsOverride") {
      this.#deviceMetricsOwners.add(channel);
      if (
        typeof parameters?.deviceScaleFactor === "number" &&
        Number.isFinite(parameters.deviceScaleFactor) &&
        parameters.deviceScaleFactor >= 0
      )
        this.#deviceScaleFactor = parameters.deviceScaleFactor || null;
    }
    if (method === "Emulation.clearDeviceMetricsOverride") {
      this.#deviceMetricsOwners.delete(channel);
      if (this.#deviceMetricsOwners.size === 0) this.#deviceScaleFactor = null;
    }
    if (method === "Emulation.setFocusEmulationEnabled") {
      if (parameters?.enabled === true) this.#focusEmulationOwners.add(channel);
      else this.#focusEmulationOwners.delete(channel);
    }
    const releasesInput =
      (method === "Input.dispatchMouseEvent" && parameters?.type === "mouseReleased") ||
      (method === "Input.dispatchKeyEvent" && parameters?.type === "keyUp") ||
      (method === "Input.dispatchTouchEvent" &&
        (parameters?.type === "touchEnd" || parameters?.type === "touchCancel")) ||
      method === "Input.cancelDragging";
    // Resize/revocation releases run before geometry changes. Waiting for that
    // geometry's paint here would make the ledger wait on its own lock.
    if (releasesInput) return send(method, parameters);
    if (method.startsWith("Input.")) {
      // A background document can finish before its native hit-test surface
      // exists. Its first input waits for paint; dialog answers and the other
      // domains remain independent of that wait.
      if (!this.#inputReady) {
        const ready = this.#prepareInput();
        this.#inputReady = ready;
        void ready.catch(() => {
          if (this.#inputReady === ready) this.#inputReady = null;
        });
      }
      return this.#inputReady.then(async () => {
        if (generation !== this.#rendererGeneration)
          throw new Error("Electron CDP renderer changed before command dispatch.");
        if (this.#closed || !this.#channels.has(channel)) throw new Error("CDP channel is closed.");
        const release = this.retainRendering(channel);
        try {
          if (
            method === "Input.dispatchMouseEvent" &&
            parameters?.type === "mouseWheel" &&
            typeof parameters.deltaX === "number" &&
            typeof parameters.deltaY === "number"
          ) {
            const rawZoom =
              typeof this.#webContents.getZoomFactor === "function"
                ? this.#webContents.getZoomFactor()
                : 1;
            const zoom = Number.isFinite(rawZoom) && rawZoom > 0 ? rawZoom : 1;
            const wheelMetrics = this.#readWheelMetrics?.();
            let visualZoom = zoom;
            let visualScale = wheelMetrics?.pageScale ?? 1;
            if (!wheelMetrics?.ready && (zoom !== 1 || this.#deviceScaleFactor !== null)) {
              const { cssVisualViewport } = z
                .object({
                  cssVisualViewport: z.object({
                    zoom: z.number().positive(),
                    scale: z.number().positive(),
                  }),
                })
                .parse(await send("Page.getLayoutMetrics"));
              visualZoom = cssVisualViewport.zoom;
              visualScale = cssVisualViewport.scale;
            }
            // Chromium divides native wheel deltas by the emulated/native DPR ratio
            // and visual page scale. CDP pointer anchors already use CSS coordinates.
            const density =
              this.#deviceScaleFactor === null ? 1 : this.#deviceScaleFactor / this.#displayScale();
            const scale = density * visualZoom * visualScale;
            parameters = {
              ...parameters,
              deltaX: parameters.deltaX * scale,
              deltaY: parameters.deltaY * scale,
            };
          }
          if (generation !== this.#rendererGeneration)
            throw new Error("Electron CDP renderer changed before command dispatch.");
          if (this.#closed || !this.#channels.has(channel))
            throw new Error("CDP channel is closed.");
          return await send(method, parameters);
        } finally {
          release();
        }
      });
    }
    if (
      method === "Page.captureScreenshot" ||
      method === "Page.printToPDF" ||
      (channel.role === "agent" &&
        (method === "Runtime.evaluate" ||
          method === "Runtime.callFunctionOn" ||
          method === "Runtime.awaitPromise"))
    ) {
      const release = this.retainRendering(channel);
      return send(method, parameters).finally(release);
    }
    // Chromium manages subscriptions and interception on the channel's own session.
    if (channel.standard) return send(method, parameters);
    if (method === "Page.startScreencast") {
      return this.#castCommand(channel, (castGeneration) =>
        this.#startCast(channel, parameters, send, castGeneration),
      );
    }
    if (method === "Page.stopScreencast") {
      return this.#castCommand(channel, async () => {
        await this.#leaveCast(channel, this.#rendererGeneration, parameters);
        return {};
      });
    }
    if (method === "Page.screencastFrameAck") return this.#ackCast(channel, parameters);
    if (method === "Target.setAutoAttach" || method === "Target.sendMessageToTarget") {
      // Out-of-process frames' sessions are the platform's, as the agent
      // router already keeps them.
      if (channel.role === "agent")
        return Promise.reject(new Error(`${method} is unavailable on an Electron page channel.`));
      if (method === "Target.setAutoAttach") return this.#autoAttach(channel, parameters);
    }
    if (method === "Runtime.enable") {
      return this.#subscribe(channel);
    }
    if (method === "Runtime.disable") {
      return this.#changeDomain(channel, "Runtime", async () => {
        channel.runtimeEpoch += 1;
        const owners = this.#domainOwners.get("Runtime");
        if (!owners?.has(channel)) return {};
        if (channel.role === "platform" && this.#persistentPlatformDomains.has("Runtime"))
          return {};
        owners.delete(channel);
        channel.enabledDomains.delete("Runtime");
        if (owners.size === 0) {
          this.#domainOwners.delete("Runtime");
          this.#runtimeAttachment = null;
          this.#contexts.clear();
          if (this.#isAttached() && !this.#crashed) await send("Runtime.disable");
        }
        return {};
      });
    }
    const separator = method.indexOf(".");
    const domain = separator > 0 ? method.slice(0, separator) : "";
    const operation = separator > 0 ? method.slice(separator + 1) : "";
    if (operation === "enable") {
      return this.#changeDomain(channel, domain, async () => {
        const owners = this.#domainOwners.get(domain) ?? new Set<ElectronCdpChannel>();
        const reconfigure =
          domain === "Network" && parameters !== undefined && Object.keys(parameters).length > 0;
        if (owners.has(channel)) return reconfigure ? send(method, parameters) : {};
        const first = owners.size === 0;
        if (domain === "Page") this.#pageDisableDeferred = false;
        owners.add(channel);
        channel.enabledDomains.add(domain);
        this.#domainOwners.set(domain, owners);
        try {
          if (first || reconfigure) await send(method, parameters);
          return {};
        } catch (error) {
          owners.delete(channel);
          channel.enabledDomains.delete(domain);
          if (owners.size === 0 && this.#domainOwners.get(domain) === owners)
            this.#domainOwners.delete(domain);
          throw error;
        }
      });
    }
    if (operation === "disable") {
      return this.#changeDomain(channel, domain, async () => {
        const owners = this.#domainOwners.get(domain);
        if (!owners?.has(channel)) return {};
        // Provider TLS/page observations outlive short platform consumers such as
        // favicon acquisition. The same channel releases them when it closes.
        if (channel.role === "platform" && this.#persistentPlatformDomains.has(domain)) return {};
        if (owners.size === 1) {
          if (domain === "Page" && this.#mustDeferPageDisable()) {
            this.#pageDisableDeferred = true;
          } else {
            if (domain === "Page") this.#pageDisableDeferred = false;
            await send(method, parameters);
          }
        }
        owners.delete(channel);
        channel.enabledDomains.delete(domain);
        if (owners.size === 0 && this.#domainOwners.get(domain) === owners)
          this.#domainOwners.delete(domain);
        return {};
      });
    }
    const change = channel.domainChanges.get(domain);
    if (!change) return send(method, parameters);
    return change.then(() => {
      if (generation !== this.#rendererGeneration)
        throw new Error("Electron CDP renderer changed before command dispatch.");
      if (this.#closed || !this.#channels.has(channel)) throw new Error("CDP channel is closed.");
      return send(method, parameters);
    });
  }

  #startAgentProfile(
    channel: ElectronCdpChannel,
    parameters: CdpParameters | undefined,
  ): Promise<unknown> {
    const start = (async () => {
      const opened = await this.#openProfileInventory(channel).catch(() => null);
      try {
        // A channel that left while its inventory opened starts nothing.
        if (this.#closed || !this.#channels.has(channel)) throw new Error("CDP channel is closed.");
        return await this.#command("Profiler.start", parameters);
      } catch (error) {
        if (opened) await this.#closeProfileInventory(opened);
        throw error;
      }
    })();
    this.#profileStarts.set(channel, start);
    const settle = () => {
      if (this.#profileStarts.get(channel) === start) this.#profileStarts.delete(channel);
    };
    void start.then(settle, settle);
    return start;
  }

  /**
   * A private session that reports each script of the page with its world
   * from now on, and every script alive now. Without it, stop falls back to
   * the scripts still alive then.
   */
  async #openProfileInventory(channel: ElectronCdpChannel): Promise<ProfileInventory | null> {
    if (this.#profileInventory || this.#profileInventoryOpening) return null;
    const opening = Promise.withResolvers<void>();
    this.#profileInventoryOpening = opening.promise;
    let inventory: ProfileInventory | null = null;
    try {
      const renderer = this.#rendererGeneration;
      const context = this.#profileContextGeneration;
      const isolate = asRecord(await this.#dispatch("Runtime.getIsolateId")).id;
      if (typeof isolate !== "string") return null;
      // A session of the hub's own: attached and let go through its one register.
      const sessionId = await this.#attachOwn();
      const scripts = new CdpProductIsolation();
      inventory = { channel, sessionId, scripts, isolate, renderer, context };
      this.#profileInspections.set(sessionId, (method, parameters) => {
        scripts.observe(method, parameters);
      });
      const inspected = asRecord(await this.#dispatch("Runtime.getIsolateId", {}, sessionId));
      if (inspected.id !== isolate) throw new Error("The profile inventory reached another page.");
      await this.#dispatch("Runtime.enable", {}, sessionId);
      await this.#dispatch("Debugger.setSkipAllPauses", { skip: true }, sessionId);
      await this.#dispatch("Debugger.setBreakpointsActive", { active: false }, sessionId);
      await this.#dispatch("Debugger.enable", { maxScriptsCacheSize: 0 }, sessionId);
      // Again once Debugger is on, which is when a pause could first reach it.
      await this.#dispatch("Debugger.setSkipAllPauses", { skip: true }, sessionId);
      // Only a complete inventory, for a profile still wanted on the same documents, is used.
      if (
        this.#closed ||
        !this.#channels.has(channel) ||
        !channel.enabledDomains.has("Profiler") ||
        renderer !== this.#rendererGeneration ||
        context !== this.#profileContextGeneration
      ) {
        await this.#closeProfileInventory(inventory);
        return null;
      }
      this.#profileInventory = inventory;
      return inventory;
    } catch (error) {
      if (inventory) await this.#closeProfileInventory(inventory);
      throw error;
    } finally {
      this.#profileInventoryOpening = null;
      opening.resolve();
    }
  }

  async #closeProfileInventory(inventory: ProfileInventory): Promise<void> {
    if (this.#profileInventory === inventory) this.#profileInventory = null;
    try {
      await this.#detachOwn(inventory.sessionId);
    } finally {
      this.#profileInspections.delete(inventory.sessionId);
    }
  }

  async #stopAgentProfile(
    channel: ElectronCdpChannel,
    parameters: CdpParameters | undefined,
  ): Promise<unknown> {
    // Only the channel that started a profile reads, or ends, its inventory.
    const live = this.#profileInventory?.channel === channel ? this.#profileInventory : null;
    const renderer = this.#rendererGeneration;
    const context = this.#profileContextGeneration;
    const isolate = this.#dispatch("Runtime.getIsolateId").catch(() => undefined);
    try {
      const result = await this.#dispatch("Profiler.stop", parameters);
      // Script ids name scripts only within one isolate and its documents'
      // lifetimes; anything else is judged on what is alive now, as before.
      if (
        live &&
        live.renderer === renderer &&
        live.context === context &&
        renderer === this.#rendererGeneration &&
        context === this.#profileContextGeneration &&
        asRecord(await isolate).id === live.isolate
      ) {
        await this.#agentWorlds.observeProfileResult(result, live.scripts);
        return result;
      }
      await this.#agentWorlds.observeProfileResult(result, async (observe) => {
        const isolateId = asRecord(await isolate).id;
        if (typeof isolateId !== "string") return;
        const sessionId = await this.#attachOwn().catch(() => null);
        if (sessionId === null) return;

        this.#profileInspections.set(sessionId, observe);
        try {
          const inspected = asRecord(await this.#dispatch("Runtime.getIsolateId", {}, sessionId));
          if (inspected.id !== isolateId) return;
          await this.#dispatch("Runtime.enable", {}, sessionId);
          await this.#dispatch("Debugger.setSkipAllPauses", { skip: true }, sessionId);
          await this.#dispatch("Debugger.setBreakpointsActive", { active: false }, sessionId);
          await this.#dispatch("Debugger.enable", { maxScriptsCacheSize: 0 }, sessionId);
          if (renderer !== this.#rendererGeneration || context !== this.#profileContextGeneration)
            throw new SessionCdpRouterError(
              "forbidden",
              "The page changed while reading its profile.",
            );
        } finally {
          await this.#detachOwn(sessionId);
          this.#profileInspections.delete(sessionId);
        }
      });
      return result;
    } catch (error) {
      if (error instanceof SessionCdpRouterError && error.code === "forbidden")
        this.#onProfileRefused?.(cdpProfileRefusal(error) ?? "page-changed");
      throw error;
    } finally {
      if (live) await this.#closeProfileInventory(live);
    }
  }

  #releaseTargets(channel: ElectronCdpChannel): Promise<void> | undefined {
    // The last channel releases all target sessions with the debugger.
    const sessionId = channel.targetSessionId;
    channel.targetSessionId = undefined;
    if (!sessionId) return undefined;
    return this.#letGo(() => {
      if (this.#channels.size > 0 && this.#isAttached())
        void this.#command("Target.detachFromTarget", { sessionId }).catch(() => undefined);
    });
  }

  #toldOfAnEnd(): void {
    this.#telling ??= new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
      this.#telling = null;
    });
  }

  /**
   * Chromium tells of the end of a page while it is still taking it down, and all that follows from
   * that here runs before it goes on: what is let go of then waits until it is through, and for its
   * debugger session to be there still. At any other time it goes at once, and a close never waits.
   */
  #letGo(action: () => void): Promise<void> | undefined {
    if (!this.#telling || this.#closed) {
      action();
      return undefined;
    }
    const session = this.#session;
    return Promise.race([this.#telling, this.#closing.promise]).then(() => {
      if (!this.#closed && this.#session === session) action();
    });
  }

  async #sendInTarget(
    channel: ElectronCdpChannel,
    method: string,
    parameters?: Record<string, unknown>,
  ): Promise<unknown> {
    // A fresh channel can restore the page before the renderer is ready for its inventory.
    if (channel.standard && this.#crashed) {
      if (!channel.targetSessionId && (method === "Page.reload" || method === "Page.navigate"))
        return this.#dispatch(method, parameters, undefined, channel);
      if (method === "Runtime.enable") {
        await (channel.recovery ??= Promise.withResolvers<void>()).promise;
        this.#assertOpen(channel);
      }
    }
    channel.targetConnection ??= (async () => {
      const info = asRecord(await this.#command("Target.getTargetInfo"));
      this.#assertOpen(channel);
      const targetId = asRecord(info.targetInfo).targetId;
      if (typeof targetId !== "string") throw new Error("Browser page target is unavailable");
      const attached = asRecord(
        await this.#command("Target.attachToTarget", { targetId, flatten: true }),
      );
      if (typeof attached.sessionId !== "string")
        throw new Error("Page debugger did not return a session");
      if (this.#detachedSessions.has(attached.sessionId)) {
        if (channel.standard) channel.targetEnded();
        throw new Error("Page debugger session ended while attaching.");
      }
      channel.targetSessionId = attached.sessionId;
      if (!this.#channels.has(channel)) {
        void this.#releaseTargets(channel);
        throw new Error("Page channel closed while attaching");
      }
      return attached.sessionId;
    })().catch((error: unknown) => {
      channel.targetConnection = undefined;
      throw error;
    });
    const sessionId = await channel.targetConnection;
    if (channel.targetSessionId !== sessionId || !this.#channels.has(channel)) {
      if (method === "Target.detachFromTarget") return {};
      throw new Error("Page debugger session ended.");
    }
    return channel.standard
      ? this.#dispatch(method, parameters, sessionId, channel)
      : this.#command(method, parameters, sessionId);
  }

  /**
   * Ending the debugger releases every session and what it prepared for the next document.
   * The person's tab starts its own subscriptions again.
   */
  endAgentWork(): void {
    if (!this.#isAttached()) return;
    this.#detachDebugger();
    this.#sessionGone(new Error("The page is the person's own now."));
    // What the person's own side had on starts again in a session that holds nothing else.
    for (const [domain, owners] of this.#domainOwners) {
      for (const channel of owners) if (!this.#channels.has(channel)) owners.delete(channel);
      // Only an agent follows a page's frames as targets.
      if (owners.size === 0 || domain === "Target") this.#domainOwners.delete(domain);
      else if (domain === "Runtime") void this.#enableRuntime().catch(() => undefined);
      else void this.#command(`${domain}.enable`).catch(() => undefined);
    }
  }

  /** Every session the debugger held is gone with it, the hub's own among them, and every cast. */
  #sessionGone(error: Error): void {
    this.#deviceMetricsOwners.clear();
    this.#focusEmulationOwners.clear();
    this.#castsEnded("detached");
    for (const channel of this.#channels) if (channel.standard) channel.targetEnded();
    this.#debuggerSessionEnded();
    this.#interrupt(error);
    this.#forgetContexts();
  }

  async release(channel: ElectronCdpChannel): Promise<void> {
    if (!this.#channels.delete(channel)) return;
    channel.markReleased();
    if (this.#profileInventory?.channel === channel)
      void this.#closeProfileInventory(this.#profileInventory);
    const released = this.#releaseTargets(channel);
    this.#renderingOwners.delete(channel);
    const clearedMetrics =
      this.#deviceMetricsOwners.delete(channel) && this.#deviceMetricsOwners.size === 0;
    const clearedFocus =
      this.#focusEmulationOwners.delete(channel) && this.#focusEmulationOwners.size === 0;
    if (clearedMetrics) this.#deviceScaleFactor = null;
    if (this.#channels.size === 0) {
      channel.clearListeners();
      await this.#terminate(new Error("Electron CDP channel was released."));
      return;
    }
    // Letting go of what the channel owned always completes, in order with the
    // other ownership changes, or a later enable would count it and send
    // nothing. Chromium is asked to stop or disable only while the generation
    // the release began in lasts; a renderer change or the last channel's
    // teardown has already asked nothing more of it.
    const generation = this.#rendererGeneration;
    const current = () => generation === this.#rendererGeneration;
    await this.#serializeOwnership(async () => {
      await this.#leaveCast(channel, generation).catch(() => undefined);
      this.#handed.delete(channel);
      // If another active demand will keep the debugger attached, explicitly
      // clear abandoned emulation; otherwise idle detach resets it natively.
      if (!channel.standard && current() && this.#isAttached() && this.#hasActiveDemand()) {
        if (clearedMetrics)
          await this.#command("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
        if (clearedFocus)
          await this.#command("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(
            () => undefined,
          );
      }
      for (const domain of channel.enabledDomains) {
        const owners = this.#domainOwners.get(domain);
        owners?.delete(channel);
        if (!owners || owners.size > 0) continue;
        this.#domainOwners.delete(domain);
        if (domain === "Runtime") {
          this.#runtimeAttachment = null;
          this.#contexts.clear();
        }
        if (!current() || !this.#isAttached()) continue;
        if (domain === "Page" && this.#mustDeferPageDisable()) {
          this.#pageDisableDeferred = true;
          continue;
        }
        if (domain === "Page") this.#pageDisableDeferred = false;
        await (
          domain === "Target"
            ? this.#command("Target.setAutoAttach", {
                autoAttach: false,
                waitForDebuggerOnStart: false,
              })
            : this.#command(`${domain}.disable`)
        ).catch(() => undefined);
      }
      channel.enabledDomains.clear();
    }, false);
    await released;
    channel.clearListeners();
    this.#updateThrottling();
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#close();
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#closing.resolve();
    const channels = [...this.#channels];
    this.#channels.clear();
    for (const channel of channels) {
      channel.markReleased();
      channel.clearListeners();
    }
    try {
      await withTimeout(this.#terminate(new Error("Electron CDP target is closing.")), 2_000, {
        timeoutError: () => new Error("Electron CDP target teardown timed out."),
      });
    } catch (error) {
      this.#forced = true;
      this.#forcedDisposal.resolve();
      throw error;
    } finally {
      this.#detachDebugger();
      this.#forgetContexts();
      this.#events.removeAllListeners();
    }
  }

  /**
   * Ends the session once no channel is left. Nothing still waiting on the
   * renderer is waited for: every caller is rejected, operations already
   * running ask nothing more, and no cleanup is sent, since the detach ends the
   * cast and every domain. Only input waits for Chromium's own answer (or the
   * page's destruction), which ends its exclusion. Concurrent callers share it.
   */
  #terminate(error: Error): Promise<void> {
    if (this.#teardown) return this.#teardown;
    this.#deviceMetricsOwners.clear();
    this.#focusEmulationOwners.clear();
    this.#interrupt(error);
    this.#domainOwners.clear();
    this.#pageDisableDeferred = false;
    // No cast is left; a private session one ran in is let go now, whether or not the
    // debugger itself is detached after (a channel opened meanwhile keeps it attached).
    this.#castsEnded("crashed");
    this.#castOf.clear();
    this.#casts.clear();
    this.#renderingOwners.clear();
    this.#updateThrottling();
    const teardown = (async () => {
      await Promise.race([this.#ownershipTail, this.#forcedDisposal.promise]);
      while (this.#outstandingInput.size > 0 && !this.#webContents.isDestroyed() && !this.#forced)
        await Promise.race([
          Promise.all(this.#outstandingInput),
          this.#destroyed,
          this.#forcedDisposal.promise,
        ]);
      await this.#letGo(() => {
        if (!this.#closed && this.#channels.size === 0) this.#detachDebugger();
      });
      this.#forgetContexts();
    })().finally(() => {
      if (this.#teardown === teardown) this.#teardown = null;
    });
    this.#teardown = teardown;
    return teardown;
  }

  #ensureAttached(): void {
    if (this.#closed || this.#webContents.isDestroyed())
      throw new Error("Electron CDP target is closed.");
    this.#attachDebugger();
  }

  #hasActiveDemand(): boolean {
    if (this.#closed) return false;
    for (const channel of this.#channels) {
      if (channel.role === "agent") return true;
    }
    return (
      this.#domainOwners.size > 0 ||
      this.#pageDisableDeferred ||
      this.#castOf.size > 0 ||
      this.#castStarts > 0 ||
      this.#casts.size > 0 ||
      this.#renderingOwners.size > 0 ||
      this.#outstandingInput.size > 0 ||
      this.#pending.size > 0 ||
      this.#inFlightCommands > 0 ||
      this.#ownershipPending > 0 ||
      this.#deviceMetricsOwners.size > 0 ||
      this.#focusEmulationOwners.size > 0 ||
      this.#profileInventory !== null ||
      this.#profileInventoryOpening !== null ||
      this.#profileStarts.size > 0 ||
      this.#session.ownSessions.size > 0 ||
      this.#session.ownAttaching > 0 ||
      this.#runtimeAttachment !== null
    );
  }

  #maybeDetachIdle(): void {
    if (this.#closed || this.#teardown || this.#leaving || this.#hasActiveDemand()) return;
    if (!this.#isAttached()) return;
    const left = this.#letGo(() => {
      if (this.#teardown || this.#hasActiveDemand()) return;
      this.#detachDebugger();
      this.#forgetContexts();
    });
    if (left)
      this.#leaving = left
        .then(() => {
          this.#leaving = null;
          this.#maybeDetachIdle();
        })
        .catch(() => {
          // Chromium refused, and the next client asks anew.
          this.#leaving = null;
        });
  }

  #enableRuntime(): Promise<void> {
    if (this.#runtimeAttachment) return this.#runtimeAttachment;
    this.#ensureAttached();
    this.#contexts.clear();
    // Runtime commands wait until every context has been inventoried.
    const attachment = this.#dispatch("Runtime.enable").then(() => {
      this.#onRendererReady?.();
    });
    this.#runtimeAttachment = attachment;
    const settled = attachment.then(
      () => undefined,
      () => undefined,
    );
    const earlier = this.#gate;
    this.#holdCommandsUntil(earlier ? earlier.then(() => settled) : settled);
    attachment.catch(() => {
      if (this.#runtimeAttachment === attachment) this.#forgetContexts();
    });
    return attachment;
  }

  /**
   * Reports the contexts that exist to a channel that enables Runtime, then each change.
   * Waits for `#runtimeAttachment` BEFORE entering `#serializeOwnership` (P1) so a held Chromium
   * `Runtime.enable` never blocks `release()` or other channels' domain/screencast work.
   *
   * An agent's client relies on a page answering in the order it asked, and may listen for contexts
   * only once it has an earlier answer. What the hub knows already is therefore told only after the
   * page answered a question that changes nothing.
   */
  #subscribe(channel: ElectronCdpChannel): Promise<Record<string, never>> {
    const answered =
      channel.role === "agent" && this.#runtimeAttachment
        ? this.#command("Runtime.getIsolateId")
        : null;
    if (this.#domainOwners.get("Runtime")?.has(channel))
      return Promise.resolve(answered).then(() => ({}));
    const epoch = channel.runtimeEpoch;
    const subscription = (async (): Promise<Record<string, never>> => {
      const attachment = answered ?? this.#runtimeAttachment ?? this.#enableRuntime();
      await Promise.race([attachment, channel.released]);
      if (this.#closed || !this.#channels.has(channel)) throw new Error("CDP channel is closed.");
      return this.#serializeOwnership(async () => {
        if (this.#closed || !this.#channels.has(channel)) throw new Error("CDP channel is closed.");
        if (channel.runtimeEpoch !== epoch || this.#domainOwners.get("Runtime")?.has(channel)) {
          return {};
        }
        const owners = this.#domainOwners.get("Runtime") ?? new Set<ElectronCdpChannel>();
        owners.add(channel);
        channel.enabledDomains.add("Runtime");
        this.#domainOwners.set("Runtime", owners);
        for (const context of this.#contexts.entries()) {
          channel.emit("Runtime.executionContextCreated", {
            context: context.description,
          });
        }
        return {};
      });
    })();
    const completed = subscription.then(
      () => undefined,
      () => undefined,
    );
    channel.domainChanges.set("Runtime", completed);
    void completed.then(() => {
      if (channel.domainChanges.get("Runtime") === completed)
        channel.domainChanges.delete("Runtime");
    });
    return subscription;
  }

  /**
   * Auto-attach is the debugger session's own state: Chromium announces each
   * out-of-process frame once and relays that frame's session as one stream.
   * So one channel at a time owns it and alone hears the Target events, and a
   * different channel's request is refused rather than silently replacing it.
   * Its answer can wait for the renderer, so it never joins the ownership
   * changes other channels wait behind.
   */
  #autoAttach(
    channel: ElectronCdpChannel,
    parameters: Record<string, unknown> | undefined,
  ): Promise<unknown> {
    const owners = this.#domainOwners.get("Target");
    if (owners && !owners.has(channel))
      return Promise.reject(new Error("Another channel owns this page's out-of-process frames."));
    // Only the latest request's answer may change ownership: a later request
    // has already set it as Chromium will apply them, in order.
    const request = ++this.#autoAttachRequest;
    const latest = () => request === this.#autoAttachRequest;
    const release = () => {
      if (this.#domainOwners.get("Target")?.has(channel)) this.#domainOwners.delete("Target");
      channel.enabledDomains.delete("Target");
    };
    if (parameters?.autoAttach !== true) {
      if (!owners) return Promise.resolve({});
      // Each frame's detachment arrives before the answer, for the owner.
      return this.#command("Target.setAutoAttach", parameters).finally(() => {
        if (latest()) release();
      });
    }
    // Frames that already exist are announced before the answer.
    this.#domainOwners.set("Target", owners ?? new Set([channel]));
    channel.enabledDomains.add("Target");
    return this.#command("Target.setAutoAttach", parameters).catch((error: unknown) => {
      if (latest() && !owners) release();
      throw error;
    });
  }

  /**
   * The debugger is gone, and with it every context it reported: subscribed
   * channels hear them cleared, and the next attachment reports them afresh.
   */
  #forgetContexts(): void {
    this.#runtimeAttachment = null;
    if (this.#contexts.entries().length === 0) return;
    this.#contexts.clear();
    for (const channel of this.#domainOwners.get("Runtime") ?? []) {
      channel.emit("Runtime.executionContextsCleared", {});
    }
  }

  /**
   * A channel's start: it joins the running cast of the settings it asked for, or that cast
   * starts. A run's identity is fixed at its start: the session it runs in, and Chromium's frame
   * `sessionId` (`#laneFrame`); nothing is delivered or kept before the start has resolved. An
   * owner alone in its cast hands that cast's session to the new one, so the start replaces its
   * settings with no stop between; otherwise it keeps its old cast's frames until the new one has
   * started, and joins a cast only once it has left its old one. A start that fails leaves the
   * channel in the cast it had.
   */
  async #startCast(
    channel: ElectronCdpChannel,
    parameters: Record<string, unknown> | undefined,
    send: (method: string, parameters?: Record<string, unknown>) => Promise<unknown>,
    castGeneration: number,
  ): Promise<unknown> {
    const generation = this.#rendererGeneration;
    const key = castKey(parameters);
    // A channel closed while its start was queued does nothing: it joins nothing, resolves
    // nothing and sends Chromium nothing, on every branch below.
    this.#assertOpen(channel);
    this.#assertCastCurrent(channel, castGeneration);
    // Nothing read before an await is used after it unless read again.
    const running = () =>
      [...this.#casts].find(
        (cast) => cast.key === key && cast.run?.started === true && cast.run.lane !== null,
      );
    if (running() !== undefined) {
      // Out of its old cast first, then into the running one, as both are after the leaving.
      if (this.#castOf.get(channel) !== running()) {
        await this.#leaveCast(channel, generation);
        this.#assertCurrent(generation);
        this.#assertCastCurrent(channel, castGeneration);
        this.#assertOpen(channel);
      }
      const joined = running();
      if (joined?.run) {
        this.#joinCast(channel, joined);
        // One that asks again has reset what it shows: it is handed the latest frame too.
        this.#replay(channel, joined.run);
        return {};
      }
      // It ended while the channel left its old cast: it starts afresh, below.
    }
    const previous = this.#castOf.get(channel);
    const same = [...this.#casts].find((cast) => cast.key === key);
    const leavingAlone = previous !== undefined && previous !== same && previous.owners.size === 1;
    // Casts that run or are starting: one whose renderer died runs nothing and holds no place.
    const live = [...this.#casts].filter((cast) => cast.run !== null);
    if (
      same === undefined &&
      channel.role !== "platform" &&
      live.length - (leavingAlone && previous.run !== null ? 1 : 0) >= maxCastsPerPage
    )
      throw new Error(
        `This page is already pictured in ${maxCastsPerPage} formats or sizes at once, the most it gives. Ask for one of those, or ask again when one of them ends.`,
      );
    const cast: Screencast = same ?? { key, owners: new Set(), run: null };
    const left = previous !== undefined && previous !== cast ? previous : undefined;
    const handed = leavingAlone && left?.run?.lane ? left.run : null;
    const run: CastRun = {
      awaitingAck: 0,
      cast,
      floor: 0,
      frameSession: null,
      lane: null,
      lastFrame: null,
      started: false,
      unhanded: false,
    };
    if (handed && left) {
      run.lane = handed.lane;
      handed.lane = null;
      left.run = null;
      left.owners.delete(channel);
      this.#castOf.delete(channel);
      this.#casts.delete(left);
    }
    this.#casts.add(cast);
    cast.run = run;
    this.#castStarts += 1;
    this.#updateThrottling();
    let ending: Screencast | null = null;
    let released = false;
    let sentToChromium = false;
    try {
      this.#assertCurrent(generation);
      this.#assertCastCurrent(channel, castGeneration);
      if (run.lane === null) {
        run.lane = this.#pageSessionFree(run)
          ? { id: undefined }
          : { id: await this.#attachOwn(generation) };
        // A crash or the debugger's detach while it attached ended this run.
        if (cast.run !== run)
          throw new Error("Electron CDP renderer changed before command dispatch.");
        this.#assertCastCurrent(channel, castGeneration);
        this.#assertOpen(channel);
      }
      const lane = run.lane;
      const laneKey = lane.id ?? "";
      // Chromium numbers a session's casts upward, one more for each start it answers: every
      // earlier run's frames carry at most the higher of what it sent and what it answered.
      // The count is the debugger session's: one that lets go and attaches again counts afresh.
      const session = this.#session;
      const starts = session.laneStarts;
      run.floor = Math.max(session.laneFrames.get(laneKey) ?? 0, starts.get(laneKey) ?? 0);
      await (lane.id === undefined
        ? send("Page.startScreencast", parameters)
        : this.#command("Page.startScreencast", parameters, lane.id));
      sentToChromium = true;
      // Counted while its session lives: one let go meanwhile keeps no count.
      if (lane.id === undefined || session.ownSessions.has(lane.id))
        starts.set(laneKey, (starts.get(laneKey) ?? 0) + 1);
      this.#assertCurrent(generation);
      this.#assertCastCurrent(channel, castGeneration);
      if (cast.run !== run || run.lane !== lane)
        throw new Error("Electron CDP renderer changed before command dispatch.");
      run.started = true;
      if (this.#closed || !this.#channels.has(channel)) {
        // A channel released while it waited joins nothing (its release leaves its old cast);
        // the cast Chromium now runs for it ends unless someone else is in it.
        released = true;
        if (cast.owners.size === 0) ending = cast;
      } else {
        // The channel moves in one step, out of its old cast and into this one, so no frame of
        // this run reaches no one; the old cast, if no one is left in it, ends after.
        if (left && !handed) ending = this.#leaveMembership(channel);
        this.#joinCast(channel, cast);
      }
      // A frame of this run that came before its start resolved is handed now, to each owner.
      for (const owner of cast.owners) this.#replay(owner, run);
    } catch (error) {
      if (cast.run === run) cast.run = null;
      const lane = run.lane;
      // A frame of this run that came before its start failed was handed to no one: Chromium
      // waits for its ack, which it gets before the run is forgotten.
      if (run.unhanded && lane && run.frameSession !== null && run.awaitingAck > 0)
        void this.#command(
          "Page.screencastFrameAck",
          { sessionId: run.frameSession },
          lane.id,
        ).catch(() => undefined);
      run.lane = null;
      // A renderer change, debugger detach, or private-session detach has ended the cast already.
      const interrupted =
        generation !== this.#rendererGeneration ||
        (this.#castGenerations.get(channel) ?? 0) !== castGeneration;
      if (handed && left && !interrupted && lane !== null) {
        handed.lane = lane;
        left.run = handed;
        this.#casts.add(left);
        // A released channel's cast is not restored for anyone to inherit.
        if (this.#channels.has(channel)) this.#joinCast(channel, left);
        else await this.#endCast(left, generation).catch(() => undefined);
      } else if (lane?.id !== undefined) {
        // A session attached for this start is let go, whoever else is in the cast.
        await this.#detachOwn(lane.id);
      } else if (
        sentToChromium &&
        lane !== null &&
        generation === this.#rendererGeneration &&
        this.#pageSessionFree(run)
      ) {
        // W3: a start the hub sent on the page's own session and then failed still took effect in
        // Chromium; stop it when no other run owns that session.
        await this.#command("Page.stopScreencast", undefined, undefined).catch(() => undefined);
      }
      if (cast.owners.size === 0) this.#casts.delete(cast);
      throw error;
    } finally {
      this.#castStarts -= 1;
      this.#updateThrottling();
      if (this.#pageDisableDeferred && !this.#mustDeferPageDisable()) {
        void this.#serializeOwnership(
          () => this.#flushDeferredPageDisable(generation),
          false,
        ).catch(() => undefined);
      }
    }
    // The start is done whatever ending the old cast comes to.
    if (ending) await this.#endCast(ending, generation).catch(() => undefined);
    if (released) throw new Error("CDP channel is closed.");
    return {};
  }

  #joinCast(channel: ElectronCdpChannel, cast: Screencast): void {
    cast.owners.add(channel);
    this.#castOf.set(channel, cast);
    this.#updateThrottling();
  }

  /** The channel leaves its cast, and a cast no one is left in ends. */
  async #leaveCast(
    channel: ElectronCdpChannel,
    generation: number,
    parameters?: Record<string, unknown>,
  ): Promise<void> {
    const empty = this.#leaveMembership(channel);
    if (empty) await this.#endCast(empty, generation, parameters);
  }

  /**
   * The channel is no longer one of its cast's owners, at once; the cast, if no one is left in it,
   * is returned to be ended. What it was handed stays: its late acks go to that run, or nowhere.
   */
  #leaveMembership(channel: ElectronCdpChannel): Screencast | null {
    const cast = this.#castOf.get(channel);
    if (!cast) return null;
    cast.owners.delete(channel);
    this.#castOf.delete(channel);
    this.#updateThrottling();
    return cast.owners.size === 0 ? cast : null;
  }

  /** Whether the page's own session runs no cast but `run`. */
  #pageSessionFree(run: CastRun): boolean {
    for (const cast of this.#casts)
      if (cast.run && cast.run !== run && cast.run.lane && cast.run.lane.id === undefined)
        return false;
    return true;
  }

  /** The run cast in `lane` (undefined: the page's own session), if one is. */
  #runIn(lane: string | undefined): CastRun | null {
    for (const cast of this.#casts)
      if (cast.run?.lane && cast.run.lane.id === lane) return cast.run;
    return null;
  }

  /**
   * A frame Chromium sent in `lane`. It belongs to the run cast there only once that run's start
   * has resolved and it carries the run's frame `sessionId`: Chromium numbers a session's casts
   * upward, so a run's first frame names it, and anything at or below the highest id the session
   * had sent before the run started is an earlier run's, late. A frame that is not the run's is
   * not delivered, kept or counted.
   */
  #laneFrame(lane: string | undefined, frame: Record<string, unknown>): void {
    const id = Number(frame.sessionId);
    if (!Number.isFinite(id)) return;
    const key = lane ?? "";
    // A session of the hub's own it has let go keeps no count: no cast runs in it again.
    if (lane !== undefined && !this.#session.ownSessions.has(lane)) return;
    if (id > (this.#session.laneFrames.get(key) ?? 0)) this.#session.laneFrames.set(key, id);
    const run = this.#runIn(lane);
    if (!run) return;
    if (run.frameSession === null) {
      if (id <= run.floor) return;
      run.frameSession = id;
    } else if (id !== run.frameSession) return;
    if (!run.started) {
      // This run's, though its start has not resolved: it is kept, to be handed once it has, and
      // reaches no one before. Chromium waits for an ack of each frame it sends, and stops for
      // good at two: one this one replaces is acked here.
      if (run.unhanded && run.lastFrame !== null && run.lane)
        void this.#command("Page.screencastFrameAck", { sessionId: id }, run.lane.id).catch(
          () => undefined,
        );
      else run.awaitingAck += 1;
      run.lastFrame = frame;
      run.unhanded = true;
      return;
    }
    run.lastFrame = frame;
    run.unhanded = false;
    run.awaitingAck += 1;
    for (const owner of run.cast.owners) this.#hand(owner, run, id, frame);
  }

  #hand(
    owner: ElectronCdpChannel,
    run: CastRun,
    frame: number,
    parameters: Record<string, unknown>,
  ): void {
    const handed = this.#handed.get(owner) ?? [];
    handed.push({ frame, run });
    // An owner that never acks keeps no more than this.
    if (handed.length > 16) handed.shift();
    this.#handed.set(owner, handed);
    owner.emit("Page.screencastFrame", parameters);
  }

  #replay(channel: ElectronCdpChannel, run: CastRun): void {
    if (run.lastFrame !== null && run.frameSession !== null) run.unhanded = false;
    if (run.lastFrame !== null && run.frameSession !== null)
      this.#hand(channel, run, run.frameSession, run.lastFrame);
  }

  /**
   * An owner's ack goes to the run that handed it that frame, in that run's session, once for each
   * frame Chromium sent there, from whichever of its owners acks first (a slow one holds no one
   * up). An ack of a run that has ended, or of a frame the owner was never handed, goes nowhere.
   */
  #ackCast(channel: ElectronCdpChannel, parameters: CdpParameters | undefined): Promise<unknown> {
    const frame = Number(asRecord(parameters).sessionId);
    const handed = this.#handed.get(channel) ?? [];
    const at = handed.findIndex((entry) => entry.frame === frame);
    if (at < 0) return Promise.resolve({});
    const run = handed.splice(0, at + 1).at(-1)!.run;
    if (run.cast.run !== run || !run.started || !run.lane || run.awaitingAck === 0)
      return Promise.resolve({});
    run.awaitingAck -= 1;
    return this.#command("Page.screencastFrameAck", parameters, run.lane.id);
  }

  /**
   * No one is left in `cast`: it ends. Its private session is let go on every path; the page's own
   * session is asked to stop only while the generation it was asked in lasts (a renderer change
   * or the debugger's detach has ended that cast already).
   */
  async #endCast(
    cast: Screencast,
    generation: number,
    parameters?: Record<string, unknown>,
  ): Promise<void> {
    this.#casts.delete(cast);
    const run = cast.run;
    cast.run = null;
    const lane = run?.lane ?? null;
    if (run) run.lane = null;
    if (lane === null) return;
    if (lane.id !== undefined) return this.#detachOwn(lane.id);
    if (generation !== this.#rendererGeneration) return;
    await this.#command("Page.stopScreencast", parameters);
    await this.#flushDeferredPageDisable(generation);
  }

  #pageSessionHasScreencast(): boolean {
    return this.#runIn(undefined) !== null || this.#castStarts > 0;
  }

  #mustDeferPageDisable(): boolean {
    return this.#pageSessionHasScreencast() || this.#hasOpenDialog?.() === true;
  }

  async #flushDeferredPageDisable(generation: number): Promise<void> {
    if (
      !this.#pageDisableDeferred ||
      (this.#domainOwners.get("Page")?.size ?? 0) > 0 ||
      this.#mustDeferPageDisable()
    )
      return;
    this.#pageDisableDeferred = false;
    if (generation !== this.#rendererGeneration || this.#closed || !this.#isAttached()) return;
    await this.#command("Page.disable").catch(() => undefined);
  }

  /**
   * Chromium casts no more: no cast is left, and no channel owns one until it asks again (its
   * start is then sent anew); no old frame is handed to anyone. A private session a cast ran in is let go (`crashed`, and on the last channel's
   * release), or is already gone with the debugger (`detached`).
   */
  #castsEnded(how: "crashed" | "detached"): void {
    this.#pageDisableDeferred = false;
    for (const cast of this.#casts) {
      const lane = cast.run?.lane ?? null;
      if (cast.run) cast.run.lane = null;
      cast.run = null;
      if (how === "crashed" && lane?.id !== undefined) void this.#detachOwn(lane.id);
      // Ownership ends with the run: a channel owns a cast again only by asking after this.
      cast.owners.clear();
    }
    this.#casts.clear();
    this.#castOf.clear();
    this.#handed.clear();
    this.#updateThrottling();
  }

  /** The hub attaches the debugger, if it is not: a new session, counted afresh. */
  #attachDebugger(): void {
    if (this.#debugger.isAttached()) return;
    this.#debugger.attach("1.3");
    this.#session = new DebuggerSessionState();
  }

  /**
   * The hub lets the debugger go. Electron says nothing of a detach it was asked for (no "detach"
   * event), so what the session counted ends here too.
   */
  #detachDebugger(): void {
    try {
      if (this.#isAttached()) this.#debugger.detach();
    } finally {
      this.#debuggerSessionEnded();
    }
  }

  /**
   * The debugger session is gone, however it went: its frame and start counts, the hub's own
   * sessions and every event held for them go with it, and the next session starts from nothing.
   * A start or attach still answering counts in the session it was asked in, never the next.
   */
  #debuggerSessionEnded(): void {
    this.#pageDisableDeferred = false;
    this.#session = new DebuggerSessionState();
  }

  /**
   * No one is handed a cast's latest frame any more. One kept for a start not yet answered was
   * never handed to anyone, and Chromium waits for its ack: it is acked here, not forgotten.
   */
  #forgetLatestFrames(): void {
    for (const cast of this.#casts) {
      const run = cast.run;
      if (!run || run.lastFrame === null) continue;
      if (run.unhanded && run.lane && run.frameSession !== null && run.awaitingAck > 0) {
        run.awaitingAck -= 1;
        void this.#command(
          "Page.screencastFrameAck",
          { sessionId: run.frameSession },
          run.lane.id,
        ).catch(() => undefined);
      }
      run.lastFrame = null;
      run.unhanded = false;
    }
  }

  /**
   * A session of the hub's own on this page. Its attach event reaches no channel, even one that
   * arrives before the attach answers. The attach goes straight to the debugger: a session it
   * opens is the hub's whatever happens to its caller meanwhile, and one that answers after its
   * caller was interrupted is let go at once, never left attached.
   */
  async #attachOwn(generation = this.#rendererGeneration): Promise<string> {
    const info = asRecord(await this.#command("Target.getTargetInfo"));
    const targetId = asRecord(info.targetInfo).targetId;
    if (typeof targetId !== "string") throw new Error("Browser page target is unavailable");
    const session = this.#session;
    return new Promise<string>((resolve, reject) => {
      {
        let interrupted = false;
        const interrupt = (error: Error) => {
          interrupted = true;
          reject(error);
        };
        this.#pending.add(interrupt);
        const answered = (sessionId: unknown) => {
          this.#pending.delete(interrupt);
          if (typeof sessionId !== "string") {
            reject(new Error("Page debugger did not return a session"));
            return;
          }
          session.ownSessions.add(sessionId);
          session.ownSessionsSeen.add(sessionId);
          if (interrupted || generation !== this.#rendererGeneration || session !== this.#session) {
            void this.#detachOwn(sessionId);
            reject(new Error("Electron CDP renderer changed before command dispatch."));
            return;
          }
          resolve(sessionId);
        };
        if (this.#webContents.isDestroyed() || !this.#debugger.isAttached()) {
          this.#pending.delete(interrupt);
          reject(new Error("Electron CDP target is closed."));
          return;
        }
        // Counted until Chromium answers, not until the caller stops waiting: an interrupted
        // caller's session is still announced, and is still the hub's.
        session.ownAttaching += 1;
        const settled = () => {
          session.ownAttaching -= 1;
          if (session.ownAttaching === 0 && session === this.#session) this.#releaseHeldEvents();
        };
        const failed = (error: unknown) => {
          this.#pending.delete(interrupt);
          reject(error instanceof Error ? error : new Error(String(error)));
          settled();
        };
        // Released on every exit: an answer, a refusal, or a throw before anything was sent.
        let sent: Promise<unknown>;
        try {
          sent = this.#debugger.sendCommand("Target.attachToTarget", { targetId, flatten: true });
        } catch (error) {
          failed(error);
          return;
        }
        void sent.then((result) => {
          answered(asRecord(result).sessionId);
          settled();
        }, failed);
      }
    });
  }

  /** An event of the page's own session, to the channels that hear it. */
  #pageEvent(method: string, record: Record<string, unknown>): void {
    this.#contexts.observe(method, record);
    const pageEvent = this.#agentWorlds.observe(method, record)
      ? record
      : this.#agentWorlds.withoutStack(method, record);
    if (method.startsWith("Runtime.executionContext"))
      for (const channel of this.#channels)
        if (!channel.standard) channel.observeContextEvent(method, record);
    if (method === "Page.screencastFrame") {
      this.#laneFrame(undefined, record);
      return;
    }
    const recipients = this.#domainOwners.get(method.split(".", 1)[0] ?? "");
    for (const channel of recipients ?? []) {
      if (channel.role === "agent" && !pageEvent) {
        if (method === "Debugger.paused")
          void this.#command("Debugger.resume").catch(() => undefined);
        continue;
      }
      channel.emit(method, channel.role === "agent" && pageEvent ? pageEvent : record);
    }
  }

  /** The Target events held while the hub's own attach was unanswered, in the order they came. */
  #releaseHeldEvents(): void {
    const held = this.#session.held;
    this.#session.held = [];
    for (const { method, record } of held) this.#targetOrPageEvent(method, record);
  }

  /** A Target event about one of the hub's own sessions reaches no channel; any other does. */
  #targetOrPageEvent(method: string, record: Record<string, unknown>): void {
    const own = typeof record.sessionId === "string" ? record.sessionId : null;
    if (
      (method === "Target.attachedToTarget" || method === "Target.detachedFromTarget") &&
      own !== null &&
      this.#session.ownSessionsSeen.has(own)
    ) {
      if (method === "Target.detachedFromTarget") this.#ownSessionGone(own);
      return;
    }
    this.#pageEvent(method, record);
  }

  /**
   * Inspects already-attached CDP DOM trees (root + optional OOPIF children via an isolated own
   * session) to fail closed on author closed shadow roots without attaching the debugger or
   * leaking events to active agent channels.
   */
  async inspectAttachedPreviewDom(
    includeChildTargets: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (this.#webContents.isDestroyed() || !this.#debugger.isAttached()) return true;
    const inspectDom = async (sessionId?: string): Promise<boolean> => {
      try {
        const doc = (await raceAbort(
          sessionId
            ? this.#debugger.sendCommand("DOM.getDocument", { depth: -1, pierce: true }, sessionId)
            : this.#debugger.sendCommand("DOM.getDocument", { depth: -1, pierce: true }),
          signal,
        )) as { root?: unknown } | null;
        return previewDomTreeAllows(doc?.root);
      } catch {
        return false;
      }
    };
    if (!(await inspectDom())) return false;
    if (!includeChildTargets) return true;
    let ownSessionId: string | null = null;
    let finished = false;
    const session = this.#session;
    const childSessionIds = new Set<string>();
    const seenChildSessionIds = new Set<string>();
    const pendingNested: Promise<void>[] = [];
    let overflowed = false;
    let attachFailed = false;
    const enableAutoAttach = (parentSessionId: string): Promise<void> =>
      raceAbort(
        this.#debugger.sendCommand(
          "Target.setAutoAttach",
          {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
            filter: [{ type: "iframe", exclude: false }],
          },
          parentSessionId,
        ),
        signal,
      )
        .then(() => undefined)
        .catch(() => {
          attachFailed = true;
        });
    try {
      const attachPromise = this.#attachOwn();
      void attachPromise.then(
        (lateSessionId) => {
          if (finished && lateSessionId !== ownSessionId) {
            void this.#detachOwn(lateSessionId);
          }
        },
        () => undefined,
      );
      ownSessionId = await raceAbort(attachPromise, signal);
      const rootOwnSessionId = ownSessionId;
      const onOwnEvent = (method: string, params: Record<string, unknown>) => {
        if (method !== "Target.attachedToTarget") return;
        const childId = typeof params.sessionId === "string" ? params.sessionId : null;
        if (!childId || seenChildSessionIds.has(childId)) return;
        seenChildSessionIds.add(childId);
        session.ownSessionsSeen.add(childId);
        if (childSessionIds.size >= 64) {
          overflowed = true;
          return;
        }
        childSessionIds.add(childId);
        this.#profileInspections.set(childId, onOwnEvent);
        pendingNested.push(enableAutoAttach(childId));
      };
      this.#profileInspections.set(rootOwnSessionId, onOwnEvent);
      await enableAutoAttach(rootOwnSessionId);
      while (pendingNested.length > 0 && !overflowed && !attachFailed && !signal.aborted) {
        const batch = pendingNested.splice(0);
        await Promise.all(batch);
      }
      if (overflowed || attachFailed || signal.aborted) return false;
      const verdicts = await Promise.all([...childSessionIds].map((id) => inspectDom(id)));
      return verdicts.every(Boolean);
    } catch {
      return false;
    } finally {
      finished = true;
      for (const childId of childSessionIds) {
        this.#profileInspections.delete(childId);
      }
      if (ownSessionId) {
        this.#profileInspections.delete(ownSessionId);
        await this.#detachOwn(ownSessionId);
      }
      for (const childId of seenChildSessionIds) {
        session.ownSessionsSeen.delete(childId);
      }
    }
  }

  /**
   * One of the hub's own sessions is let go: once, whatever path asks, and straight to the
   * debugger, since a crashed page or a teardown refuses every other command.
   */
  async #detachOwn(sessionId: string): Promise<void> {
    if (!this.#session.ownSessions.has(sessionId)) return;
    this.#session.letGo(sessionId);
    if (this.#webContents.isDestroyed() || !this.#debugger.isAttached()) return;
    await this.#sendToDebugger("Target.detachFromTarget", { sessionId })
      .then(() => undefined)
      .catch(() => undefined);
  }

  /** Chromium detached one of the hub's own sessions itself: nothing is left to let go. */
  #ownSessionGone(sessionId: string): void {
    this.#session.gone(sessionId);
    const run = this.#runIn(sessionId);
    if (run) {
      run.lane = null;
      if (run.cast.run === run) run.cast.run = null;
      // Ownership ends with the run, as when a crash ends the casts: a channel owns a cast again
      // only by asking after this.
      const told = [...run.cast.owners];
      for (const owner of told) this.#castOf.delete(owner);
      run.cast.owners.clear();
      this.#casts.delete(run.cast);
      this.#updateThrottling();
      this.#failChannelCasts(told, new Error("Electron screencast session detached."));
    }
    this.#maybeDetachIdle();
  }

  #updateThrottling(force = false): void {
    if (this.#closed || this.#webContents.isDestroyed()) return;
    // Demand hidden compositing only for active visual operations (screencasts,
    // screenshots, paint waits, or in-flight input), never for an idle agent CDP channel.
    const demanded =
      this.#castOf.size > 0 || this.#castStarts > 0 || this.#renderingOwners.size > 0;
    this.#setRenderingDemand(demanded, force);
  }

  #isAttached(): boolean {
    return !this.#webContents.isDestroyed() && this.#debugger.isAttached();
  }

  /** Only Runtime commands wait for the attachment to inventory execution contexts. */
  #command(
    method: string,
    parameters?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    const generation = this.#rendererGeneration;
    const gate = method.startsWith("Runtime.") ? this.#gate : null;
    if (!gate) return this.#dispatch(method, parameters, sessionId);
    let dispatched: () => void = () => undefined;
    this.#holdCommandsUntil(
      new Promise<void>((resolve) => {
        dispatched = resolve;
      }),
    );
    return gate.then(() => {
      try {
        if (generation !== this.#rendererGeneration)
          throw new Error("Electron CDP renderer changed before command dispatch.");
        return this.#dispatch(method, parameters, sessionId);
      } finally {
        dispatched();
      }
    });
  }

  #holdCommandsUntil(gate: Promise<void>): void {
    this.#gate = gate;
    void gate.then(() => {
      if (this.#gate === gate) this.#gate = null;
    });
  }

  #recordDetach(id: string): void {
    this.#detachedSessions.add(id);
    if (this.#detachedSessions.size > maxDetachedSessions) {
      const oldest = this.#detachedSessions.values().next().value;
      if (oldest !== undefined) this.#detachedSessions.delete(oldest);
    }
  }

  #sendToDebugger(
    method: string,
    parameters?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> {
    if (method === "Target.detachFromTarget" && typeof parameters?.sessionId === "string") {
      if (this.#detachedSessions.has(parameters.sessionId)) return Promise.resolve({});
      this.#recordDetach(parameters.sessionId);
    }
    return sessionId
      ? this.#debugger.sendCommand(method, parameters, sessionId)
      : this.#debugger.sendCommand(method, parameters);
  }

  #dispatch(
    method: string,
    parameters?: Record<string, unknown>,
    sessionId?: string,
    owner?: ElectronCdpChannel,
  ): Promise<unknown> {
    if (this.#webContents.isDestroyed())
      return Promise.reject(new Error("Electron CDP target is closed."));
    if (this.#crashed && method !== "Page.reload" && method !== "Page.navigate")
      return Promise.reject(
        new Error("Electron browser page crashed; reload the page to continue."),
      );
    try {
      this.#ensureAttached();
    } catch (error) {
      return Promise.reject(error);
    }
    const command = Promise.withResolvers<unknown>();
    const input = method.startsWith("Input.");
    // Register before sendCommand: Electron may call input hooks synchronously.
    // Only the underlying response removes input exclusion, even after a
    // channel is disposed or the caller is rejected on renderer loss.
    const answered = input ? Promise.withResolvers<void>() : null;
    if (answered) this.#outstandingInput.add(answered.promise);
    this.#inFlightCommands += 1;
    this.#pending.add(command.reject);
    const cancel = (error: Error) => {
      command.reject(error);
      if (!input) settle();
    };
    owner?.pending.add(cancel);
    const settle = () => {
      if (owner && !owner.pending.delete(cancel)) return;
      this.#pending.delete(command.reject);
      this.#inFlightCommands = Math.max(0, this.#inFlightCommands - 1);
      if (answered) {
        this.#outstandingInput.delete(answered.promise);
        answered.resolve();
      }
      this.#maybeDetachIdle();
    };
    try {
      void this.#sendToDebugger(method, parameters, sessionId).then(
        (result) => {
          settle();
          command.resolve(result);
        },
        (error: unknown) => {
          settle();
          command.reject(error);
        },
      );
    } catch (error) {
      settle();
      command.reject(error);
    }
    return command.promise;
  }

  #interrupt(error: Error): void {
    this.#rendererGeneration += 1;
    if (this.#profileInventory) void this.#closeProfileInventory(this.#profileInventory);
    this.#inputReady = null;
    this.#gate = null;
    for (const reject of this.#pending) reject(error);
    this.#pending.clear();
  }

  #assertOpen(channel: ElectronCdpChannel): void {
    if (this.#closed || !this.#channels.has(channel)) throw new Error("CDP channel is closed.");
  }

  #assertCurrent(generation: number): void {
    if (generation !== this.#rendererGeneration)
      throw new Error("Electron CDP renderer changed before command dispatch.");
  }

  #assertCastCurrent(channel: ElectronCdpChannel, castGeneration: number): void {
    if ((this.#castGenerations.get(channel) ?? 0) !== castGeneration)
      throw new Error("Electron screencast session ended before command dispatch.");
  }

  /**
   * Serializes one channel's cast start or stop on `#ownershipTail` under that channel's own cast
   * generation, so ending that channel's cast fails its queued cast commands before they take
   * effect without touching any other channel's commands (U2).
   */
  #castCommand<T>(
    channel: ElectronCdpChannel,
    operation: (castGeneration: number) => Promise<T>,
  ): Promise<T> {
    const castGeneration = this.#castGenerations.get(channel) ?? 0;
    const command = Promise.withResolvers<T>();
    let pending = this.#castPending.get(channel);
    if (!pending) {
      pending = new Set();
      this.#castPending.set(channel, pending);
    }
    pending.add(command.reject);
    const settle = () => {
      const set = this.#castPending.get(channel);
      set?.delete(command.reject);
      if (set?.size === 0) this.#castPending.delete(channel);
    };
    void command.promise.then(settle, settle);
    void this.#serializeOwnership(() => {
      this.#assertCastCurrent(channel, castGeneration);
      return operation(castGeneration);
    }).then(command.resolve, command.reject);
    return command.promise;
  }

  /** Ends cast commands held for `channels` alone (U2). */
  #failChannelCasts(channels: readonly ElectronCdpChannel[], error: Error): void {
    const pending: Array<(error: Error) => void> = [];
    for (const channel of channels) {
      this.#castGenerations.set(channel, (this.#castGenerations.get(channel) ?? 0) + 1);
      const set = this.#castPending.get(channel);
      if (set) {
        for (const reject of set) pending.push(reject);
        this.#castPending.delete(channel);
      }
    }
    for (const reject of pending) reject(error);
  }

  /**
   * Changes a channel's subscription to one domain after the shared-state
   * changes before it. Until it completes, the channel's later commands of
   * that domain wait for it, so none reaches Chromium ahead of it.
   */
  #changeDomain<T>(
    channel: ElectronCdpChannel,
    domain: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const result = this.#serializeOwnership(operation);
    const completed = result.then(
      () => undefined,
      () => undefined,
    );
    channel.domainChanges.set(domain, completed);
    void completed.then(() => {
      if (channel.domainChanges.get(domain) === completed) channel.domainChanges.delete(domain);
    });
    return result;
  }

  /**
   * Runs one shared-state change after the ones before it. When none is
   * pending it starts at once, so its command keeps its place among commands
   * issued after it. A fenced change is refused once the renderer changes
   * before its turn; a release is not, since it only lets go.
   */
  #serializeOwnership<T>(operation: () => Promise<T>, fenced = true): Promise<T> {
    const generation = this.#rendererGeneration;
    const run = () => {
      if (fenced && generation !== this.#rendererGeneration)
        throw new Error("Electron CDP renderer changed before command dispatch.");
      return operation();
    };
    const result = this.#ownershipPending === 0 ? run() : this.#ownershipTail.then(run, run);
    this.#ownershipPending += 1;
    this.#ownershipTail = result.then(
      () => {
        this.#ownershipPending -= 1;
        if (this.#ownershipPending === 0) this.#maybeDetachIdle();
      },
      () => {
        this.#ownershipPending -= 1;
        if (this.#ownershipPending === 0) this.#maybeDetachIdle();
      },
    );
    return result;
  }
}

class ElectronCdpChannel implements CdpSession, CdpChannel {
  /** This channel's domain enables and disables that have not completed. */
  readonly domainChanges = new Map<string, Promise<void>>();
  readonly enabledDomains = new Set<string>();
  runtimeEpoch = 0;
  readonly role: ChannelRole;
  readonly standard: boolean;
  readonly pending = new Set<(error: Error) => void>();
  targetSessionId: string | undefined;
  targetConnection: Promise<string> | undefined;
  recovery: PromiseWithResolvers<void> | undefined;
  readonly #released = Promise.withResolvers<never>();
  readonly #worlds: CdpProductIsolation;
  readonly #events = new EventEmitter();
  readonly #hub: ElectronDebuggerHub;
  #closed = false;

  constructor(
    hub: ElectronDebuggerHub,
    role: ChannelRole | "standard",
    platform?: CdpProductIsolation,
  ) {
    this.#hub = hub;
    this.standard = role === "standard";
    this.role = role === "standard" ? "agent" : role;
    this.#worlds = new CdpProductIsolation(this.standard ? platform : undefined);
    void this.#released.promise.catch(() => undefined);
  }

  get released(): Promise<never> {
    return this.#released.promise;
  }

  markReleased(): void {
    const error = new Error("CDP channel is closed.");
    this.#released.reject(error);
    this.recovery?.reject(error);
    for (const cancel of this.pending) cancel(error);
  }

  crashed(): boolean {
    return this.#hub.isCrashed();
  }

  close(): Promise<void> {
    if (this.#closed) return Promise.resolve();
    this.#closed = true;
    return this.#hub.release(this);
  }

  detach(): Promise<void> {
    return this.close();
  }

  retainRendering(): () => void {
    return this.#hub.retainRendering(this);
  }

  cancelDragging(): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("CDP channel is closed."));
    return this.#hub.send(this, "Input.cancelDragging", undefined, true);
  }

  send<Result = unknown>(method: string, parameters?: Record<string, unknown>): Promise<Result> {
    if (this.#closed) return Promise.reject(new Error("CDP channel is closed."));
    // The page's own commands mean the profile the page is in.
    const ofPage = cookieCommandsOfPage[method];
    if (ofPage) {
      const { browserContextId: _profile, ...rest } = parameters ?? {};
      return this.send(ofPage, rest);
    }
    if (this.role === "agent") {
      this.#worlds.assertCommand(method, parameters);
      if (
        method === "Runtime.addBinding" &&
        parameters?.executionContextId === undefined &&
        parameters?.executionContextName === undefined
      )
        parameters = { ...parameters, executionContextName: "" };
    }
    return this.#hub.send(this, method, parameters).then((result) => {
      if (this.role === "agent" && method !== "Profiler.stop")
        this.#worlds.observeResult(method, parameters ?? {}, result);
      return result as Result;
    });
  }

  targetEnded(): void {
    this.targetSessionId = undefined;
    this.#events.emit("detached");
  }

  onEvent(
    listener: (method: string, parameters: CdpParameters) => void,
    detached?: () => void,
  ): () => void {
    this.#events.on("event", listener);
    if (detached) this.#events.once("detached", detached);
    return () => {
      this.#events.off("event", listener);
      if (detached) this.#events.off("detached", detached);
    };
  }

  on(event: string, listener: (parameters: unknown) => void): void {
    this.#events.on(event, listener);
  }

  off(event: string, listener: (parameters: unknown) => void): void {
    this.#events.off(event, listener);
  }

  observeContext(context: CdpParameters): void {
    this.#worlds.observe("Runtime.executionContextCreated", { context });
  }
  observeContextEvent(method: string, params: CdpParameters): void {
    this.#worlds.observe(method, params);
  }

  emit(method: string, parameters: CdpParameters): void {
    if (this.#closed) return;
    if (this.role === "agent" && !this.#worlds.observe(method, parameters)) {
      if (method === "Debugger.paused")
        void this.#hub.send(this, "Debugger.resume").catch(() => undefined);
      const bare = this.#worlds.withoutStack(method, parameters);
      if (!bare) return;
      parameters = bare;
    }
    this.#events.emit("event", method, parameters);
    this.#events.emit(method, parameters);
  }

  clearListeners(): void {
    this.#events.removeAllListeners();
  }
}

const cookieCommandsOfPage: Readonly<Record<string, string>> = {
  "Storage.getCookies": "Network.getAllCookies",
  "Storage.setCookies": "Network.setCookies",
  "Storage.clearCookies": "Network.clearBrowserCookies",
};

class ElectronBrowserCdpBackend implements BrowserCdpBackend {
  readonly protectProductWorlds = true;
  readonly extensions = true;
  readonly #context: ElectronBrowserContext;
  readonly #listeners = new Set<(method: string, parameters: CdpParameters) => void>();
  readonly #removeTargetListener: () => void;
  #closed = false;

  constructor(context: ElectronBrowserContext) {
    this.#context = context;
    this.#removeTargetListener = context.onTargetEvent((method, parameters) => {
      for (const listener of this.#listeners) listener(method, parameters);
    });
  }

  setHomeAddresses(home: ThisHomeAddressSet, leave: LeaveToPerson): Promise<void> {
    return this.#context.setHomeAddresses(home, leave);
  }

  async attach(targetId: string, standard = false, signal?: AbortSignal): Promise<CdpChannel> {
    this.#assertOpen();
    const page = await raceAbort(this.#context.pageByTargetId(targetId), signal);
    signal?.throwIfAborted();
    if (!page) throw new Error("CDP target is not an attachable page in this Profile Host.");
    return page.agentCdp(standard ? "standard" : "agent");
  }

  setConnectionControlled(targetId: string, controlled: boolean): void {
    if (this.#closed) return;
    this.#context.setTargetConnectionControlled(targetId, controlled);
  }

  assertScope(method: string, parameters: CdpParameters): void {
    if (method === "Browser.getBrowserCommandLine" || method.startsWith("SystemInfo."))
      throw new Error(`${method} describes the Opensteer process, outside browser page ownership.`);
    if (
      parameters.browserContextId !== undefined &&
      parameters.browserContextId !== "opensteer-electron-profile"
    )
      throw new SessionCdpRouterError(
        "forbidden",
        "CDP command requested another browser context.",
      );
    if (parameters.windowId !== undefined)
      throw new SessionCdpRouterError(
        "forbidden",
        "Opensteer windows are outside the browser page context.",
      );
  }

  async scopeParameters(method: string, parameters: CdpParameters): Promise<CdpParameters> {
    if (!contextScopedCdpMethods.has(method)) return parameters;
    const page = this.#context.pages()[0] as ElectronBrowserPage | undefined;
    if (!page) throw new SessionCdpRouterError("not_found", "Browser profile has no page target.");
    const platform = await page.cdp();
    const result = asRecord(await platform.send("Target.getTargetInfo"));
    const browserContextId = asRecord(result.targetInfo).browserContextId;
    if (typeof browserContextId !== "string" || !browserContextId.length)
      throw new SessionCdpRouterError(
        "forbidden",
        `${method} cannot be scoped to this browser profile by this Electron version.`,
      );
    return { ...parameters, browserContextId };
  }

  onEvent(listener: (method: string, parameters: CdpParameters) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async send(method: string, parameters: CdpParameters = {}): Promise<unknown> {
    this.#assertOpen();
    if (method === "Target.getBrowserContexts") {
      return { browserContextIds: ["opensteer-electron-profile"] };
    }
    if (method === "Target.getTargets") return { targetInfos: await this.#context.targetInfos() };
    if (method === "Target.createTarget") {
      const requestedContext = parameters.browserContextId;
      if (requestedContext !== undefined && requestedContext !== "opensteer-electron-profile") {
        throw new Error("CDP target requested another browser context.");
      }
      const url = typeof parameters.url === "string" ? parameters.url : "about:blank";
      if (!isAllowedBrowserNavigation(url)) {
        throw new Error("Electron browser navigation scheme is not allowed.");
      }
      const page = (await this.#context.createPage()) as ElectronBrowserPage;
      const targetId = await page.targetId();
      // As CDP's own createTarget does, the tab loads in the background; a
      // failed load stays visible in the tab.
      if (url !== "about:blank") void page.loadInitialUrl(url).catch(() => undefined);
      return { targetId };
    }
    const targetId = typeof parameters.targetId === "string" ? parameters.targetId : null;
    if (method === "Target.getTargetInfo") {
      if (!targetId) throw new Error("Target.getTargetInfo requires targetId.");
      const page = await this.#context.pageByTargetId(targetId);
      if (!page) throw new Error("CDP target does not exist in this Profile Host.");
      return { targetInfo: await page.targetInfo() };
    }
    if (method === "Target.closeTarget") {
      if (!targetId) throw new Error("Target.closeTarget requires targetId.");
      const page = await this.#context.pageByTargetId(targetId);
      if (!page) throw new Error("CDP target does not exist in this Profile Host.");
      await page.close();
      return { success: true };
    }
    if (method === "Browser.getVersion") {
      const page = this.#context.pages()[0] as ElectronBrowserPage | undefined;
      if (!page) throw new Error("Electron profile has no page target.");
      const channel = await page.agentCdp();
      try {
        return await channel.send(method, { ...parameters });
      } finally {
        await channel.close();
      }
    }
    if (method === "Target.activateTarget")
      throw new Error("Target.activateTarget is unavailable at Electron browser scope.");
    if (method.startsWith("Extensions.")) return this.#extensions(method, parameters);
    this.assertScope(method, parameters);
    const routed = await this.scopeParameters(method, parameters);
    const page = this.#context.pages()[0] as ElectronBrowserPage | undefined;
    if (!page) throw new Error("Electron profile has no page target.");
    const channel = await page.agentCdp();
    try {
      return await channel.send(method, routed);
    } catch (error) {
      // Electron discards the CDP error code and rejects with only its message.
      if (
        (method === "Browser.setDownloadBehavior" || method === "Browser.cancelDownload") &&
        error instanceof Error &&
        (error.message === `'${method}' wasn't found` ||
          error.message === "Not allowed" ||
          error.message === "Browser context management is not supported.")
      )
        throw new SessionCdpRouterError(
          "forbidden",
          `${method} cannot be scoped to this browser profile by this Electron version.`,
          { cause: error },
        );
      throw error;
    } finally {
      await channel.close();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#removeTargetListener();
    this.#listeners.clear();
  }

  /** Chrome's CDP Extensions domain, over the profile's own extensions. */
  async #extensions(method: string, parameters: CdpParameters): Promise<unknown> {
    const extensions = this.#context.extensions;
    if (!extensions) throw new Error("Extensions need a saved browser profile; Guest keeps none.");
    switch (method) {
      case "Extensions.loadUnpacked": {
        if (typeof parameters.path !== "string")
          throw new Error("Extensions.loadUnpacked requires path.");
        return { id: await extensions.loadUnpacked(parameters.path) };
      }
      case "Extensions.uninstall": {
        if (!isExtensionId(parameters.id)) throw new Error("Extensions.uninstall requires id.");
        await extensions.uninstall(parameters.id);
        return {};
      }
      case "Extensions.getExtensions":
        await extensions.ready();
        return { extensions: extensions.describe() };
      case "Extensions.triggerAction": {
        if (!isExtensionId(parameters.id)) throw new Error("Extensions.triggerAction requires id.");
        let targetContents: WebContents | undefined;
        if (parameters.targetId !== undefined) {
          if (typeof parameters.targetId !== "string" || !parameters.targetId) {
            throw new Error("Extensions.triggerAction targetId must be a non-empty string.");
          }
          const targetPage = await this.#context.pageByTargetId(parameters.targetId);
          if (!targetPage || targetPage.isClosed()) {
            throw new Error("CDP target does not exist in this Profile Host.");
          }
          const contents = targetPage.view.webContents;
          if (!contents || contents.isDestroyed()) {
            throw new Error("CDP target does not exist in this Profile Host.");
          }
          targetContents = contents;
        }
        await extensions.triggerAction(parameters.id, targetContents);
        return {};
      }
      default:
        throw new Error(`${method} is not available in Opensteer's browser.`);
    }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("Electron browser CDP backend is closed.");
  }
}

/**
 * Whether the page in `contents` may reach `url` when the navigation or window was started by a
 * frame of one of `initiators` (all of them must be allowed; none known is a refusal). Anything
 * that is not an extension address is not this rule's to decide.
 */
function mayPageReachExtension(
  contents: WebContents,
  url: string,
  initiators: readonly (WebFrameMain | null | undefined)[],
): boolean {
  if (!isExtensionUrl(url)) return true;
  const manifestOf = profileManifests(contents);
  return (
    initiators.length > 0 &&
    initiators.every((frame) => mayReachExtensionResource(url, frameOrigin(frame), manifestOf))
  );
}

/**
 * Whether a redirect of the page's navigation to the extension address `url` may go on.
 * A web response's redirect is judged by its origin (W1); into a dynamic address, that origin is
 * carried to the hop that follows. Chromium's own dynamic-to-static hop is judged as the static
 * address by how the navigation came to the dynamic one: the frame that started it, the web
 * origin whose redirect led there (a `use_dynamic_url` entry counts as listed for this hop), or
 * the browser itself (Opensteer's own load, let through as at a static address). A redirect the
 * session did not see is refused.
 */
function mayRedirectIntoExtension(
  contents: WebContents,
  session: Session,
  frameTreeNodeId: number,
  url: string,
  redirect: ExtensionRedirect | undefined,
): boolean {
  const manifests = profileManifests(contents);
  if (redirect?.dynamicHop) {
    const judge = redirect.judge;
    if (!judge) return false;
    if (judge.kind === "browser") return true;
    return mayReachExtensionResource(url, judge.origin, manifests, {
      dynamicAlias: true,
      ...(judge.kind === "redirect" ? { redirect: true } : {}),
    });
  }
  const from = redirect?.from;
  if (from === undefined || !mayReachExtensionResource(url, from, manifests, { redirect: true }))
    return false;
  if (isDynamicExtensionUrl(url))
    extensionRedirectedIntoDynamic(session, contents.id, frameTreeNodeId, url, from);
  return true;
}

/** A frame's tree node id, or undefined when there is no frame or it is gone. */
function frameTreeNodeIdOf(frame: WebFrameMain | null | undefined): number | undefined {
  try {
    return frame?.frameTreeNodeId;
  } catch {
    return undefined;
  }
}

/** The page's frame with this process and routing id, if it is still there. */
function frameById(
  contents: WebContents,
  processId: number,
  routingId: number,
): WebFrameMain | undefined {
  try {
    if (contents.isDestroyed()) return undefined;
    return contents.mainFrame.framesInSubtree.find(
      (frame) => frame.processId === processId && frame.routingId === routingId,
    );
  } catch {
    return undefined;
  }
}

/** The manifests of the extensions loaded in the page's own profile. */
function profileManifests(contents: WebContents): (extensionId: string) => unknown {
  return (extensionId) =>
    contents.isDestroyed()
      ? undefined
      : contents.session.extensions.getExtension(extensionId)?.manifest;
}

/** A frame's origin, or undefined when there is no frame or it is gone. */
function frameOrigin(frame: WebFrameMain | null | undefined): string | undefined {
  try {
    return frame?.origin;
  } catch {
    return undefined;
  }
}

/**
 * Whether a window the page opens at the extension address `details.url` may open (Electron does
 * not say which frame opened it). The referrer the browser reports names the opener's origin
 * when present; it must be the origin of a live frame of the page, and is judged as that frame.
 * Without one (no-referrer, a sandboxed or extension opener), every frame of the page must be
 * allowed; when one is not, the window's own first navigation decides ("popup-judges").
 */
function windowOpenerVerdict(
  contents: WebContents,
  details: { readonly url: string; readonly referrer?: Electron.Referrer },
): "allow" | "deny" | "popup-judges" {
  // A dynamic address is an alias whose static address only its first navigation's hop shows:
  // never loaded by Opensteer, judged there (R1).
  if (isDynamicExtensionUrl(details.url)) return "popup-judges";
  const frames = openerFrames(contents);
  const manifests = profileManifests(contents);
  const referrer = details.referrer?.url;
  if (referrer) {
    let origin: string;
    try {
      origin = new URL(referrer).origin;
    } catch {
      return "deny";
    }
    if (!frames.some((frame) => frameOrigin(frame) === origin)) return "deny";
    return mayReachExtensionResource(details.url, origin, manifests) ? "allow" : "deny";
  }
  const allowed = frames.filter((frame) =>
    mayReachExtensionResource(details.url, frameOrigin(frame), manifests),
  );
  if (allowed.length === 0) return "deny";
  return allowed.length === frames.length ? "allow" : "popup-judges";
}

/** Every frame of the page that may have opened a window. */
function openerFrames(contents: WebContents): readonly WebFrameMain[] {
  try {
    return contents.isDestroyed() ? [] : contents.mainFrame.framesInSubtree;
  } catch {
    return [];
  }
}

function isAllowedBrowserNavigation(value: string, popup = false, allowExtensions = true): boolean {
  if (value === "about:blank") return true;
  if (!allowExtensions && isExtensionUrl(value)) return false;
  try {
    const protocol = new URL(value).protocol;
    // Electron does not keep web pages from extension pages (its Chromium has no extension
    // navigation throttle): the page's own navigations also pass mayPageReachExtension.
    // Connection-controlled pages never navigate to extension pages at all (M1a).
    return (
      protocol === "http:" ||
      protocol === "https:" ||
      (allowExtensions && protocol === "chrome-extension:") ||
      (popup && protocol === "blob:")
    );
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * The most casts one page runs at once, each its own capture and encode on every frame the page
 * draws. A request for a fourth is refused and takes nothing from the casts that run; the
 * runtime's own platform channel is never the one refused.
 */
const maxCastsPerPage = 3;

/** Recent target sessions remembered by each page for pending detach commands. */
const maxDetachedSessions = 1024;

/** One of a page's screencasts: the settings it was asked for, its owners, and its current run. */
interface Screencast {
  readonly key: string;
  readonly owners: Set<ElectronCdpChannel>;
  run: CastRun | null;
}

/** A cast as Chromium runs it, from one start: its identity is fixed there. */
interface CastRun {
  readonly cast: Screencast;
  /** Where it runs: the page's own session (`id` undefined) or a private one; null once ended. */
  lane: { readonly id: string | undefined } | null;
  /** Whether its start has resolved: nothing is delivered or kept before. */
  started: boolean;
  /** Chromium's frame `sessionId` for it, from its first frame above `floor`. */
  frameSession: number | null;
  /** The highest frame id its session had sent when it started: anything at or below is earlier runs'. */
  floor: number;
  /** Its latest frame, for an owner that joins it: a still page sends no other. */
  lastFrame: Record<string, unknown> | null;
  /** Whether `lastFrame` reached no one yet: kept before its start resolved. */
  unhanded: boolean;
  /**
   * Frames Chromium sent in it and has had no ack for. Chromium sends no more while two wait:
   * every one it sent is acked once.
   */
  awaitingAck: number;
}

/** A cast's settings with Chromium's defaults filled in, so equal settings compare equal. */
function castKey(parameters: Record<string, unknown> | undefined): string {
  const value = parameters ?? {};
  const format = value.format === "jpeg" ? "jpeg" : "png";
  return JSON.stringify({
    everyNthFrame: value.everyNthFrame ?? 1,
    format,
    maxHeight: value.maxHeight ?? null,
    maxWidth: value.maxWidth ?? null,
    quality: format === "jpeg" ? (value.quality ?? 80) : null,
  });
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason ?? new Error("Operation aborted."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new Error("Operation aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function sameWindowRect(left: WindowRect, right: WindowRect): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

function sameCrop(left: NativePlacement["crop"], right: NativePlacement["crop"]): boolean {
  return left.right === right.right && left.bottom === right.bottom;
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJsonValue(left[index], right[index])) return false;
    }
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  const rightKeys = Object.keys(rightObj);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(rightObj, key)) return false;
    if (!sameJsonValue(leftObj[key], rightObj[key])) return false;
  }
  return true;
}

function sameCdpParameters(left: CdpParameters | null, right: CdpParameters | null): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  return sameJsonValue(left, right);
}

function samePageGeometry(left: PageGeometry, right: PageGeometry): boolean {
  return (
    left.person.width === right.person.width &&
    left.person.height === right.person.height &&
    left.person.mobile === right.person.mobile &&
    sameCdpParameters(left.agent, right.agent)
  );
}

function samePlacement(left: NativePlacement, right: NativePlacement): boolean {
  return (
    left.parked === right.parked &&
    left.overflowParked === right.overflowParked &&
    sameWindowRect(left.bounds, right.bounds) &&
    sameCrop(left.crop, right.crop) &&
    sameCdpParameters(left.emulation, right.emulation)
  );
}
