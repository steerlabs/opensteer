import type { DesktopBrowserExtension } from "@opensteer/protocol/desktop";
import {
  readPrivateFileText,
  replacePrivateFileAtomically,
} from "@opensteer/shared/atomicPrivateFile";
import {
  BaseWindow,
  BrowserWindow,
  dialog,
  type ContextMenuParams,
  type Extension,
  type MenuItem,
  type Session,
  type WebContents,
} from "electron";
import { realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { auxiliaryWindowOptions } from "../app/auxiliary-window.js";
import {
  ChromeExtensionApis,
  resolveExtensionIconImage,
  type AnchorRect,
  type ManagedTab,
} from "./extensions/chrome-apis.js";
import { ExtensionContexts } from "./extensions/extension-contexts.js";
import { ExtensionRouter } from "./extensions/extension-router.js";
import { OffscreenDocuments } from "./extensions/offscreen.js";
import {
  assertExtensionId,
  compareVersions,
  isExtensionId,
  isRecord,
  permissionWarnings,
  permissionsExpanded,
  resolveExtensionPageUrl,
  siteAccess,
} from "./extensions/permissions.js";
import {
  WebStoreController,
  applyStoreUpdateIfSafe,
  crxDownloadUrl,
  discoverStoreExtensions,
  ensureStoreManifestWebStoreExclusion,
  fetchStoreUpdates,
  readStoreLedger,
  stageCrx3FromUrl,
  writeStoreLedger,
  type StagedCrxInstall,
  type StoreLedger,
  type WebStoreInstallRequest,
} from "./extensions/web-store.js";

export { isExtensionId, permissionWarnings, siteAccess };
export type { AnchorRect, ManagedTab as ExtensionTab };

const UNPACKED_LIST_FILE = "unpacked.json";
const API_PRELOAD_ID = "opensteer-chrome-extension-api";
const API_WORKER_PRELOAD_ID = `${API_PRELOAD_ID}-sw`;
/** Chrome's own cadence for Web Store update checks. */
const UPDATE_INTERVAL_MS = 5 * 60 * 60 * 1_000;
const MAX_UNPACKED = 256;
const UnpackedPathSchema = z.string().min(1).max(4_096);
const UnpackedEntrySchema = z.object({
  path: UnpackedPathSchema,
  id: z.string().refine(isExtensionId),
  version: z.string().min(1).max(64),
});
const UnpackedListSchema = z
  .array(
    z.union([
      UnpackedEntrySchema,
      UnpackedPathSchema,
      z.object({ folder: UnpackedPathSchema, version: z.string().min(1).max(64) }),
    ]),
  )
  .max(MAX_UNPACKED);

type UnpackedIdentity = Pick<z.infer<typeof UnpackedEntrySchema>, "id" | "version">;

const sessions = new WeakMap<Session, ProfileExtensions>();
const closingSessions = new WeakMap<Session, Promise<void>>();
const MAX_EXTENSION_NAME_LEN = 256;
const MAX_EXTENSION_VERSION_LEN = 64;
const MAX_OPTIONS_URL_LEN = 2_048;

function clampText(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

export interface ProfileExtensionsPreloads {
  readonly apiPreloadPath: string;
  readonly webStorePreloadPath: string;
}

export interface ProfileExtensionsOptions {
  readonly preloads?: ProfileExtensionsPreloads;
  readonly canAccessCookies?: () => boolean;
}

export function extensionPreloadPaths(siblingPreloadPath?: string): ProfileExtensionsPreloads {
  const dir = siblingPreloadPath ? path.dirname(siblingPreloadPath) : import.meta.dirname;
  return {
    apiPreloadPath: path.join(dir, "chrome-extension-api-preload.cjs"),
    webStorePreloadPath: path.join(dir, "chrome-web-store-preload.cjs"),
  };
}

/**
 * Chrome extensions of one saved profile, kept as Chrome keeps them: Web Store
 * extensions under `<profile>/Extensions/<id>/<version>_0` tracked by `store.json`,
 * and unpacked folders loaded in place from paths listed in `unpacked.json`.
 */
export class ProfileExtensions {
  readonly #session: Session;
  readonly #directory: string;
  readonly #preloads: ProfileExtensionsPreloads;
  readonly #canAccessCookies: () => boolean;
  readonly #tabs = new Map<WebContents, { readonly tab: ManagedTab; window: BaseWindow | null }>();
  readonly #extensionWindows = new Set<BaseWindow>();
  readonly #listeners = new Set<() => void>();
  #firstUpdateTimer: NodeJS.Timeout | null = null;
  #updateInterval: NodeJS.Timeout | null = null;
  /** Durable active Store installs: extensionId -> { version, dirName }. */
  #storeLedger: StoreLedger = {};
  readonly #ready: Promise<void>;
  #attached: {
    readonly router: ExtensionRouter;
    readonly apis: ChromeExtensionApis;
    readonly webStore: WebStoreController;
    readonly sharedWindow: BaseWindow;
    readonly lifetime: DisposableStack;
  } | null = null;
  #active: ManagedTab | null = null;
  #openingWindow: BaseWindow | null = null;
  #unpacked = new Map<string, UnpackedIdentity | undefined>();
  /** Why a list could not be read. It is never written over then: what it names would be lost. */
  readonly #unreadable = new Map<"store" | "unpacked", unknown>();
  /** Every load, Store install, update, uninstall and close runs through one queue. */
  #mutation: Promise<unknown> = Promise.resolve();
  #closed = false;
  #closePromise: Promise<void> | undefined;

  /** The extensions of a saved profile's Session; null for Guest and the app's own Sessions. */
  static of(session: Session): ProfileExtensions | null {
    const current = sessions.get(session) ?? null;
    return current && !current.#closed ? current : null;
  }

  static for(
    session: Session,
    profileDirectory: string,
    options: ProfileExtensionsOptions = {},
  ): ProfileExtensions {
    let extensions = sessions.get(session);
    if (!extensions || extensions.#closed) {
      extensions = new ProfileExtensions(
        session,
        path.join(profileDirectory, "Extensions"),
        options.preloads ?? extensionPreloadPaths(),
        options.canAccessCookies ?? (() => true),
      );
      sessions.set(session, extensions);
    }
    return extensions;
  }

  private constructor(
    session: Session,
    directory: string,
    preloads: ProfileExtensionsPreloads,
    canAccessCookies: () => boolean,
  ) {
    this.#session = session;
    this.#directory = directory;
    this.#preloads = preloads;
    this.#canAccessCookies = canAccessCookies;
    // A profile whose extensions fail to load still opens without them.
    const retiring = closingSessions.get(session);
    this.#ready = this.#mutate(() => this.#start(retiring)).catch((error: unknown) =>
      reportFailure(directory, error),
    );
  }

  /** Resolves once installed extensions have loaded so first pages run their content scripts. */
  ready(): Promise<void> {
    return this.#ready;
  }

  onChange(listener: () => void): () => void {
    if (this.#closed) return () => undefined;
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  addTab(tab: ManagedTab): () => void {
    if (this.#closed) return () => undefined;
    const window = this.#openingWindow ?? this.#attached?.sharedWindow ?? null;
    this.#tabs.set(tab.contents, { tab, window });
    if (window) this.#attached?.apis.addTab(tab, window);
    this.#active ??= tab;
    return () => {
      const entry = this.#tabs.get(tab.contents);
      this.#tabs.delete(tab.contents);
      this.#attached?.apis.removeTab(tab.contents);
      if (
        entry?.window &&
        this.#extensionWindows.has(entry.window) &&
        !this.#tabsOf(entry.window).length
      ) {
        this.#dropExtensionWindow(entry.window);
      }
      if (this.#active === tab) {
        const next = [...this.#tabs.values()].find(
          ({ tab: candidate }) => !candidate.contents.isDestroyed(),
        );
        this.#active = null;
        if (next) this.selectTab(next.tab.contents);
      }
    };
  }

  /** The person is looking at this tab: it is the one extensions act on. */
  selectTab(contents: WebContents): void {
    const entry = this.#tabs.get(contents);
    if (!entry || contents.isDestroyed() || entry.window?.isDestroyed()) return;
    this.#active = entry.tab;
    this.#attached?.apis.selectTab(contents);
  }

  /** Lists installed extensions with their resolved per-tab toolbar actions for `tabContents`. */
  list(tabContents?: WebContents): DesktopBrowserExtension[] {
    const apis = this.#attached?.apis;
    return this.#loaded()
      .map((extension) => {
        const options = optionsPage(extension);
        const rawOptionsUrl = options ? resolveExtensionPageUrl(extension.id, options) : null;
        const optionsUrl =
          rawOptionsUrl && rawOptionsUrl.length <= MAX_OPTIONS_URL_LEN ? rawOptionsUrl : null;
        const rawName = typeof extension.name === "string" ? extension.name.trim() : "";
        const name = clampText(rawName || extension.id, MAX_EXTENSION_NAME_LEN);
        const rawVersion = typeof extension.version === "string" ? extension.version.trim() : "";
        const version = clampText(rawVersion || "0", MAX_EXTENSION_VERSION_LEN);
        let icon: string | null = null;
        let action: DesktopBrowserExtension["action"] = null;
        try {
          icon = apis?.extensionIconDataUrl(extension) ?? null;
          action = apis?.resolveAction(extension, tabContents) ?? null;
        } catch {
          // One malformed extension icon/action must never break management of the others.
        }
        return {
          id: extension.id,
          name,
          version,
          icon,
          action,
          optionsUrl,
          unpacked: this.#isUnpacked(extension),
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  /** `Extensions.getExtensions`, in CDP's shape. */
  describe(): { id: string; name: string; version: string; path: string; enabled: boolean }[] {
    return this.#loaded().map((extension) => ({
      id: extension.id,
      name: extension.name,
      version: extension.version,
      path: extension.path,
      enabled: true,
    }));
  }

  /** Clicks or right-clicks an extension's toolbar button anchored directly to `hostWindow`. */
  activateAction(options: {
    readonly extensionId: string;
    readonly tabContents: WebContents;
    readonly hostWindow: BaseWindow;
    readonly eventType: "click" | "contextmenu";
    readonly anchorRect: AnchorRect;
  }): void {
    this.#assertAttached();
    this.#attached!.apis.activateAction(options);
  }

  /** `Extensions.triggerAction`, for CDP agents. */
  async triggerAction(extensionId: string, tabContents?: WebContents): Promise<void> {
    assertExtensionId(extensionId);
    await this.#ready;
    this.#assertAttached();
    this.#attached!.apis.triggerAction(extensionId, tabContents);
  }

  /**
   * `Extensions.loadUnpacked`: loads the folder in place, as Chrome's Load unpacked
   * does, and keeps it across restarts. Reloads retain storage for the same extension ID.
   */
  async loadUnpacked(requested: string): Promise<string> {
    if (!path.isAbsolute(requested) || path.resolve(requested) !== requested) {
      throw new Error("Extension path must be an absolute, normalized folder path.");
    }
    const folder = await realpath(requested).catch(() => requested);
    const manifestStat = await stat(path.join(folder, "manifest.json")).catch(() => null);
    if (!manifestStat?.isFile()) throw new Error(`No manifest.json in ${requested}.`);
    await this.#ready;
    return this.#mutate(async () => {
      this.#ensureRuntimeAttached();
      this.#assertReadable("unpacked");
      const known = this.#unpacked.has(folder);
      if (!known && this.#unpacked.size >= MAX_UNPACKED) {
        throw new Error(`A profile keeps at most ${MAX_UNPACKED} unpacked extensions.`);
      }
      const previous = this.#loaded().find((extension) => extension.path === folder);
      if (previous) this.#session.extensions.removeExtension(previous.id);
      const extension = await this.#session.extensions.loadExtension(folder);
      const recorded = this.#unpacked.get(folder);
      const previousInstall = [...this.#unpacked].find(([, entry]) => entry?.id === extension.id);
      const previousVersion =
        previousInstall &&
        (previous?.id === extension.id ? previous.version : previousInstall[1]?.version);
      try {
        // Into one list before out of the other, so a failed write loses it from neither.
        const before = this.#unpacked;
        if (recorded?.id !== extension.id || recorded.version !== extension.version) {
          const next = new Map(this.#unpacked);
          if (previousInstall) next.delete(previousInstall[0]);
          next.set(folder, { id: extension.id, version: extension.version });
          await this.#saveUnpacked(next);
        }
        if (this.#storeLedger[extension.id]) {
          const nextLedger = { ...this.#storeLedger };
          delete nextLedger[extension.id];
          await this.#saveStoreLedger(nextLedger).catch(async (error: unknown) => {
            if (this.#unpacked !== before) await this.#saveUnpacked(before).catch(() => undefined);
            throw error;
          });
        }
      } catch (error) {
        this.#session.extensions.removeExtension(extension.id);
        throw error;
      }
      this.#emitInstalled(extension.id, previousInstall ? "update" : "install", previousVersion);
      return extension.id;
    });
  }

  /** Removes an extension, and deletes a Store extension's managed folder. */
  async uninstall(extensionId: string): Promise<void> {
    assertExtensionId(extensionId);
    await this.#ready;
    await this.#mutate(async () => {
      this.#assertAttached();
      const extension = this.#session.extensions.getExtension(extensionId);
      if (!extension) throw new Error(`No extension ${extensionId} in this profile.`);
      if (this.#isUnpacked(extension)) {
        const next = new Map(this.#unpacked);
        next.delete(extension.path);
        await this.#saveUnpacked(next);
        this.#session.extensions.removeExtension(extensionId);
      } else {
        const nextLedger = { ...this.#storeLedger };
        delete nextLedger[extensionId];
        await this.#saveStoreLedger(nextLedger);
        this.#session.extensions.removeExtension(extensionId);
        await rm(path.join(this.#directory, extensionId), { recursive: true, force: true });
      }
    });
  }

  /** Installs a Store package by ID (used by smoke tests and programmatic installs). */
  async installFromStore(
    extensionId: string,
    expectedManifest?: Record<string, unknown>,
  ): Promise<Extension> {
    assertExtensionId(extensionId);
    await this.#ready;
    const staged = await stageCrx3FromUrl(
      crxDownloadUrl(extensionId),
      extensionId,
      expectedManifest ? { expectedManifest } : {},
    );
    return this.#commitStagedInstall(staged);
  }

  /** Asks the person in `window` to confirm, as Chrome does, then removes the extension. */
  async confirmUninstall(extensionId: string, window: BaseWindow): Promise<void> {
    const extension = this.#session.extensions.getExtension(extensionId);
    if (!extension) return;
    const icon = resolveExtensionIconImage(extension);
    const { response } = await dialog.showMessageBox(window, {
      buttons: ["Remove", "Cancel"],
      cancelId: 1,
      defaultId: 0,
      ...(icon ? { icon } : {}),
      message: `Remove “${extension.name}”?`,
      type: "none",
    });
    if (response === 0) await this.uninstall(extensionId);
  }

  /** Opens the Chrome Web Store in an isolated, extension-free window bound to this profile. */
  openWebStore(parent?: BaseWindow, url?: string): BrowserWindow {
    this.#ensureRuntimeAttached();
    return this.#attached!.webStore.openWindow({
      ...(parent ? { parent } : {}),
      ...(url ? { url } : {}),
      onOpenExternalUrl: (externalUrl) => {
        try {
          this.#openTab(externalUrl, true, null);
        } catch {
          // Ignore when no browser tab is open in this profile.
        }
      },
    });
  }

  /** Extension items for a page's right-click context menu. */
  contextMenuItems(contents: WebContents, params: ContextMenuParams): MenuItem[] {
    if (!this.#attached || !this.#tabs.has(contents)) return [];
    return this.#attached.apis.contextMenuItems(contents, params);
  }

  /** The profile is being retired or deleted: stop updates, dispose IPC, and unload extensions. */
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    if (this.#firstUpdateTimer) clearTimeout(this.#firstUpdateTimer);
    if (this.#updateInterval) clearInterval(this.#updateInterval);
    this.#firstUpdateTimer = null;
    this.#updateInterval = null;
    this.#listeners.clear();

    const finishClose = this.#mutation
      .then(() => {
        const attached = this.#attached;
        this.#attached = null;
        if (attached) {
          // Stop delivery before disposing tabs, windows and native offscreen documents.
          attached.router.dispose();
          attached.lifetime.dispose();
          for (const win of this.#extensionWindows) {
            if (!win.isDestroyed()) win.destroy();
          }
          const extensions = this.#session.extensions;
          for (const extension of extensions.getAllExtensions()) {
            extensions.removeExtension(extension.id);
          }
        }
        this.#tabs.clear();
        this.#extensionWindows.clear();
        this.#active = null;
        this.#openingWindow = null;
        this.#storeLedger = {};
        this.#unpacked.clear();
      })
      .finally(() => {
        if (sessions.get(this.#session) === this) sessions.delete(this.#session);
        if (closingSessions.get(this.#session) === finishClose) {
          closingSessions.delete(this.#session);
        }
      });
    this.#closePromise = finishClose;
    closingSessions.set(this.#session, finishClose);
    return finishClose;
  }

  #emitInstalled(id: string, reason: "install" | "update", previousVersion?: string): void {
    if (this.#closed) return;
    this.#attached?.router.sendToExtension(id, "runtime.onInstalled", {
      reason,
      ...(reason === "update" && previousVersion !== undefined ? { previousVersion } : {}),
    });
  }

  async #commitStagedInstall(staged: StagedCrxInstall): Promise<Extension> {
    try {
      return await this.#mutate(async () => {
        this.#ensureRuntimeAttached();
        const existing = this.#session.extensions.getExtension(staged.extensionId);
        if (existing) {
          await staged.cleanup();
          return existing;
        }
        // Ensure store.json exists BEFORE publishing any directory on disk so a crash
        // between commit and ledger update can never trigger a legacy directory scan on restart.
        await this.#saveStoreLedger(this.#storeLedger);
        const committed = await staged.commit(this.#directory);
        let loaded: Extension | null = null;
        try {
          loaded = await this.#session.extensions.loadExtension(committed.path);
          await this.#saveStoreLedger({
            ...this.#storeLedger,
            [loaded.id]: { version: staged.version, dirName: committed.dirName },
          });
        } catch (error) {
          if (loaded) this.#session.extensions.removeExtension(loaded.id);
          await rm(committed.path, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
        this.#ensureStoreUpdateTimers();
        this.#emitInstalled(loaded.id, "install");
        return loaded;
      });
    } catch (error) {
      await staged.cleanup();
      throw error;
    }
  }

  #mutate<T>(change: () => Promise<T>): Promise<T> {
    const next = this.#mutation.then(change);
    this.#mutation = next.catch(() => undefined);
    return next;
  }

  #attachRuntime() {
    using setup = new DisposableStack();
    setup.defer(() => this.#unregisterApiPreloads());
    this.#registerApiPreload();

    const sharedWindow = new BaseWindow({ ...auxiliaryWindowOptions, width: 1_280, height: 800 });
    setup.defer(() => {
      if (!sharedWindow.isDestroyed()) sharedWindow.destroy();
    });
    const contexts = new ExtensionContexts();
    setup.defer(() => contexts.dispose());
    const offscreen = new OffscreenDocuments(this.#session, contexts);
    setup.defer(() => offscreen.dispose());
    const router = new ExtensionRouter(this.#session, offscreen.allowsBridgeAccess);
    setup.defer(() => router.dispose());
    const apis = new ChromeExtensionApis({
      session: this.#session,
      router,
      contexts,
      sharedWindow,
      openTab: (url, active, targetWindow) => this.#openTab(url, active, targetWindow),
      createExtensionWindow: () => {
        throw new Error(
          "Creating separate browser windows is not supported; use chrome.tabs.create() to open a tab.",
        );
      },
      closeExtensionWindow: (closing) => {
        if (closing === sharedWindow) return false;
        const tabs = this.#tabsOf(closing);
        for (const { tab } of tabs) tab.close();
        if (!tabs.length) this.#dropExtensionWindow(closing);
        return true;
      },
      onActionChanged: () => this.#notifyListeners(),
      isClosed: () => this.#closed,
      canAccessCookies: () => !this.#closed && this.#canAccessCookies(),
    });
    setup.defer(() => apis.dispose());
    const webStore = new WebStoreController({
      profileSession: this.#session,
      preloadPath: this.#preloads.webStorePreloadPath,
      confirmInstall: (request) => this.#confirmInstall(request),
      commitStagedInstall: (staged) => this.#commitStagedInstall(staged),
    });

    setup.defer(() => webStore.dispose());

    const onChanged = () => this.#notifyListeners();
    setup.defer(() => {
      this.#session.extensions.off("extension-loaded", onChanged);
      this.#session.extensions.off("extension-unloaded", onChanged);
    });
    this.#session.extensions.on("extension-loaded", onChanged);
    this.#session.extensions.on("extension-unloaded", onChanged);
    return { router, apis, webStore, sharedWindow, lifetime: setup.move() };
  }

  #ensureRuntimeAttached(): void {
    if (this.#closed) {
      throw new Error("Extensions are unavailable in this browser profile.");
    }
    if (this.#attached) return;
    this.#attached = this.#attachRuntime();
    const { apis, sharedWindow } = this.#attached;
    for (const entry of this.#tabs.values()) {
      entry.window = sharedWindow;
      apis.addTab(entry.tab, sharedWindow);
    }
    if (this.#active) apis.selectTab(this.#active.contents);
  }

  #ensureStoreUpdateTimers(): void {
    if (this.#closed || this.#firstUpdateTimer || this.#updateInterval) return;
    const scheduleUpdateCheck = () => {
      if (this.#closed) return;
      void this.#checkForStoreUpdates().catch((error: unknown) =>
        reportFailure(this.#directory, error),
      );
    };
    const first = setTimeout(scheduleUpdateCheck, 60_000);
    const later = setInterval(scheduleUpdateCheck, UPDATE_INTERVAL_MS);
    first.unref();
    later.unref();
    this.#firstUpdateTimer = first;
    this.#updateInterval = later;
  }

  async #start(retiring: Promise<void> | undefined): Promise<void> {
    // Wait for any retiring controller on the same Session to finish unloading extensions first.
    await retiring?.catch(() => undefined);
    if (this.#closed) return;

    const unreadable = (list: "store" | "unpacked") => (error: unknown) => {
      this.#unreadable.set(list, error);
      reportFailure(this.#directory, error);
      return null;
    };
    // Load Store installs and unpacked folders in parallel so startup stays fast.
    const [store, unpacked] = await Promise.all([
      readStoreLedger(this.#directory)
        .then(async (ledger) => ({
          ledger,
          candidates: await discoverStoreExtensions(this.#directory, ledger),
        }))
        .catch(unreadable("store")),
      this.#readUnpacked().catch(unreadable("unpacked")),
    ]);
    if (this.#closed) return;
    const existingLedger = store?.ledger ?? null;
    const storeCandidates = store?.candidates ?? [];
    const unpackedFolders = unpacked ?? new Map<string, UnpackedIdentity | undefined>();
    this.#unpacked = unpackedFolders;
    const nextUnpacked = new Map(unpackedFolders);

    // Preserve every Store entry in the ledger so a transient load failure never permanently
    // erases an installed extension; explicit uninstall() is what removes entries.
    const nextLedger: StoreLedger = { ...existingLedger };
    for (const candidate of storeCandidates) {
      nextLedger[candidate.id] = {
        version: candidate.version,
        dirName: path.basename(candidate.path),
      };
    }

    // Lazily allocate the shared window, preloads, and observers only when extensions exist.
    if (storeCandidates.length === 0 && unpackedFolders.size === 0) {
      this.#storeLedger = nextLedger;
      return;
    }

    this.#ensureRuntimeAttached();

    const storeLoads = storeCandidates.map(async (candidate) => {
      if (this.#closed) return;
      if (this.#session.extensions.getExtension(candidate.id)) return;
      try {
        await ensureStoreManifestWebStoreExclusion(candidate.path);
        const loaded = await this.#session.extensions.loadExtension(candidate.path);
        if (!this.#closed) {
          nextLedger[loaded.id] = {
            version: candidate.version,
            dirName: path.basename(candidate.path),
          };
        }
      } catch (error) {
        reportFailure(candidate.path, error);
      }
    });

    const unpackedLoads = [...unpackedFolders.keys()].map(async (folder) => {
      if (this.#closed) return;
      try {
        const extension = await this.#session.extensions.loadExtension(folder);
        const recorded = unpackedFolders.get(folder);
        if (recorded?.id !== extension.id || recorded.version !== extension.version) {
          nextUnpacked.set(folder, { id: extension.id, version: extension.version });
        }
      } catch (error) {
        // Keep the saved unpacked path intact so transient errors (e.g., an unmounted drive)
        // recover automatically on the next startup; only explicit uninstall removes it.
        reportFailure(folder, error);
      }
    });

    await Promise.all([...storeLoads, ...unpackedLoads]);
    if (this.#closed) return;

    this.#storeLedger = nextLedger;
    if (
      Object.keys(nextLedger).length > 0 &&
      (existingLedger === null || !sameStoreLedger(existingLedger, nextLedger))
    ) {
      await this.#saveStoreLedger(nextLedger).catch((error: unknown) =>
        reportFailure(this.#directory, error),
      );
    }
    if (this.#closed) return;
    if ([...nextUnpacked].some(([folder, entry]) => entry !== unpackedFolders.get(folder))) {
      this.#unpacked = nextUnpacked;
      await this.#saveUnpacked(nextUnpacked).catch((error: unknown) =>
        reportFailure(this.#directory, error),
      );
    }
    if (this.#closed) return;

    if (storeCandidates.length > 0) this.#ensureStoreUpdateTimers();
  }

  async #checkForStoreUpdates(): Promise<void> {
    if (this.#closed || !this.#attached) return;
    const storeOwned = this.#loaded().filter(
      (extension) => Boolean(this.#storeLedger[extension.id]) && !this.#isUnpacked(extension),
    );
    if (!storeOwned.length) return;
    const updates = await fetchStoreUpdates(storeOwned);
    for (const update of updates) {
      if (this.#closed) return;
      try {
        await applyStoreUpdateIfSafe({
          update,
          commitUnderLock: (staged) =>
            this.#mutate(async () => {
              if (this.#closed || !this.#attached) {
                await staged.cleanup();
                return "skipped-stale";
              }
              const liveRecord = this.#storeLedger[staged.extensionId];
              const liveExt = this.#session.extensions.getExtension(staged.extensionId);
              if (!liveRecord || !liveExt || this.#isUnpacked(liveExt)) {
                await staged.cleanup();
                return "skipped-stale";
              }
              // Re-check version advance & permissions against the CURRENT live extension under lock.
              if (compareVersions(liveExt.version, staged.version) >= 0) {
                await staged.cleanup();
                return "skipped-stale";
              }
              if (permissionsExpanded(liveExt.manifest, staged.manifest)) {
                await staged.cleanup();
                return "skipped-permissions";
              }
              // Ensure store.json exists durably on disk BEFORE publishing any updated directory
              // so a crash after commit can never resurrect an uncommitted version via legacy scan.
              await this.#saveStoreLedger(this.#storeLedger);
              const oldPath = liveExt.path;
              const committed = await staged.commit(this.#directory);
              this.#session.extensions.removeExtension(staged.extensionId);
              try {
                await this.#session.extensions.loadExtension(committed.path);
                await this.#saveStoreLedger({
                  ...this.#storeLedger,
                  [staged.extensionId]: { version: staged.version, dirName: committed.dirName },
                });
              } catch (error) {
                // Roll back disk and restore the previous working extension.
                if (this.#session.extensions.getExtension(staged.extensionId)) {
                  this.#session.extensions.removeExtension(staged.extensionId);
                }
                await rm(committed.path, { recursive: true, force: true }).catch(() => undefined);
                await this.#session.extensions.loadExtension(oldPath).catch(() => undefined);
                throw error;
              }
              this.#emitInstalled(staged.extensionId, "update", liveExt.version);
              if (path.resolve(oldPath) !== path.resolve(committed.path)) {
                await rm(oldPath, { recursive: true, force: true }).catch(() => undefined);
              }
              return "updated";
            }),
        });
      } catch (error) {
        reportFailure(update.id, error);
      }
    }
  }

  #unregisterApiPreloads(): void {
    for (const preload of this.#session.getPreloadScripts()) {
      if (preload.id === API_PRELOAD_ID || preload.id === API_WORKER_PRELOAD_ID) {
        this.#session.unregisterPreloadScript(preload.id);
      }
    }
  }

  #registerApiPreload(): void {
    this.#unregisterApiPreloads();
    this.#session.registerPreloadScript({
      id: API_PRELOAD_ID,
      type: "frame",
      filePath: this.#preloads.apiPreloadPath,
    });
    this.#session.registerPreloadScript({
      id: API_WORKER_PRELOAD_ID,
      type: "service-worker",
      filePath: this.#preloads.apiPreloadPath,
    });
  }

  #notifyListeners(): void {
    if (this.#closed) return;
    for (const listener of this.#listeners) listener();
  }

  #dropExtensionWindow(window: BaseWindow): void {
    this.#extensionWindows.delete(window);
    if (!window.isDestroyed()) window.destroy();
  }

  #tabsOf(window: BaseWindow): { readonly tab: ManagedTab }[] {
    return [...this.#tabs.values()].filter((entry) => entry.window === window);
  }

  async #confirmInstall(request: WebStoreInstallRequest): Promise<boolean> {
    if (this.#closed) return false;
    const window = request.window;
    if (!window || window.isDestroyed()) return false;
    const warnings = permissionWarnings(request.manifest);
    const detail = warnings.length ? warnings.join("\n") : undefined;
    const { response } = await dialog.showMessageBox(window, {
      buttons: ["Add Extension", "Cancel"],
      cancelId: 1,
      defaultId: 0,
      ...(detail ? { detail } : {}),
      ...(request.icon.isEmpty() ? {} : { icon: request.icon.resize({ width: 64 }) }),
      message: `Add “${request.localizedName}”?`,
      type: "none",
    });
    return response === 0 && !this.#closed;
  }

  #isUnpacked(extension: Extension): boolean {
    if (this.#unpacked.has(extension.path)) return true;
    return !this.#storeLedger[extension.id];
  }

  #assertAttached(): void {
    if (this.#closed || !this.#attached) {
      throw new Error("Extensions are unavailable in this browser profile.");
    }
  }

  #loaded(): Extension[] {
    return this.#attached && !this.#closed ? this.#session.extensions.getAllExtensions() : [];
  }

  #openTab(
    url: string | undefined,
    active: boolean,
    window: BaseWindow | null = null,
  ): WebContents {
    const from = this.#active ?? this.#tabs.values().next().value?.tab;
    if (!from) throw new Error("This profile has no open tab to open another beside.");
    this.#openingWindow = window && window !== this.#attached?.sharedWindow ? window : null;
    try {
      return from.open(url ?? "about:blank", active);
    } finally {
      this.#openingWindow = null;
    }
  }

  #assertReadable(list: "store" | "unpacked"): void {
    if (this.#unreadable.has(list)) throw this.#unreadable.get(list);
  }

  async #saveStoreLedger(next: StoreLedger): Promise<void> {
    this.#assertReadable("store");
    await writeStoreLedger(this.#directory, next);
    this.#storeLedger = next;
  }

  async #readUnpacked(): Promise<Map<string, UnpackedIdentity | undefined>> {
    const file = path.join(this.#directory, UNPACKED_LIST_FILE);
    const text = await readPrivateFileText(file, 1_024 * 1_024, {
      invalid: () => new Error("The unpacked extensions list is unreadable."),
      exposed: () => new Error("The unpacked extensions list is not private."),
    });
    if (!text) return new Map();
    const parsed = UnpackedListSchema.safeParse(JSON.parse(text));
    if (!parsed.success) throw new Error("The unpacked extensions list is malformed.");
    const entries = new Map<string, UnpackedIdentity | undefined>();
    for (const item of parsed.data) {
      const folder = typeof item === "string" ? item : "path" in item ? item.path : item.folder;
      if (!path.isAbsolute(folder)) continue;
      entries.set(
        folder,
        typeof item !== "string" && "id" in item
          ? { id: item.id, version: item.version }
          : undefined,
      );
    }
    return entries;
  }

  async #saveUnpacked(next: Map<string, UnpackedIdentity | undefined>): Promise<void> {
    this.#assertReadable("unpacked");
    const entries = Array.from(next, ([folder, entry]) =>
      entry ? { path: folder, ...entry } : folder,
    );
    const content = `${JSON.stringify(UnpackedListSchema.parse(entries), null, 2)}\n`;
    await replacePrivateFileAtomically(path.join(this.#directory, UNPACKED_LIST_FILE), content);
    this.#unpacked = next;
  }
}

function sameStoreLedger(left: StoreLedger, right: StoreLedger): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const a = left[key];
    const b = right[key];
    if (!a || !b || a.version !== b.version || a.dirName !== b.dirName) return false;
  }
  return true;
}

function optionsPage(extension: Extension): string | null {
  const manifest: unknown = extension.manifest;
  if (!isRecord(manifest)) return null;
  const ui = manifest.options_ui;
  const page = isRecord(ui) && typeof ui.page === "string" ? ui.page : manifest.options_page;
  return typeof page === "string" && page.length > 0 ? page.replace(/^\/+/u, "") : null;
}

function reportFailure(location: string, error: unknown): void {
  process.stderr.write(
    `${JSON.stringify({
      event: "browser.extension.load-failed",
      location: path.basename(location),
      error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    })}\n`,
  );
}
