import type { DeploymentId } from "@opensteer/core";
import {
  desktopAppEntryUrl,
  desktopAppOrigin,
  desktopHomeUiDeploymentId,
  desktopHomeUiOrigin,
  type DesktopHomeUiFiles,
} from "../app/app-protocol.js";
import { ZodError } from "zod";
import {
  HomeUiCacheError,
  type HomeUiBuildCache,
  type HomeUiCachedBuild,
} from "./home-ui-cache.js";
import { usableWebBuild, type UiBuildId } from "./home-ui-contract.js";
import {
  lastBuild,
  preferredStandard,
  type HomeUiPreferences,
  type HomeUiPreferencesFile,
} from "./home-ui-preferences.js";
import type { HomeUiSource } from "./home-ui-source.js";

/** The main window, as this needs it: where it is, and loading another page. */
export interface HomeUiWindow {
  url(): string;
  load(url: string): Promise<void>;
}

export interface DesktopHomeUiState {
  /** The attached Home has a build of its own this computer can show, or the window shows one. */
  readonly available: boolean;
  /** The window shows Opensteer's own UI although the Home has its own. */
  readonly standard: boolean;
}

type Log = (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;

/** What the window shows when Opensteer's own UI cannot load: nothing, and no Home's code. */
const emptyPage = "about:blank";

/** The page is a Home's own UI (`app://home-ui-<Home>`). */
export function isHomeUiUrl(url: string): boolean {
  return desktopHomeUiDeploymentId(originOf(url)) !== null;
}

/**
 * Which UI the main window shows for the attached Home: the Home's own build
 * (`app://home-ui-<Home>`, an origin per Home), when it has an active
 * compatible web build that is fully on this computer and the person has not
 * chosen Opensteer's own UI; otherwise Opensteer's own (`app://opensteer`).
 *
 * A Home's own UI holds authority only while it is the build served for the
 * attached Home: the moment it stops being that, its origin reaches no Host,
 * bridge or file, and the window is replaced. What a check finds changes the
 * window only at a safe moment — a new attachment, the window gaining focus or
 * opening, or the person asking — never while they type. A build that does not
 * load, or does not start within `bootTimeoutMs`, is not shown again this
 * session, and anything that fails leaves Opensteer's own UI.
 */
export class DesktopHomeUi {
  readonly #cache: Pick<HomeUiBuildCache, "load" | "store">;
  readonly #preferencesFile: Pick<HomeUiPreferencesFile, "read" | "write">;
  readonly #source: (deploymentId: DeploymentId) => HomeUiSource;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #checkIntervalMs: number;
  readonly #bootTimeoutMs: number;
  readonly #listeners = new Set<(state: DesktopHomeUiState) => void>();
  /** Builds that failed on this computer this session; never shown again until relaunch. */
  readonly #failed = new Set<UiBuildId>();
  #preferences: Promise<HomeUiPreferences>;
  #window: HomeUiWindow | null = null;
  #attached: DeploymentId | null = null;
  /** The attached Home's build to show, once found and fully cached. */
  #ready: HomeUiCachedBuild | null = null;
  /** The build a Home's own UI origin serves now, and whose Home: changes only when the window does. */
  #served: { readonly home: DeploymentId; readonly build: HomeUiCachedBuild } | null = null;
  /** A served build's document that has not started yet. */
  #booting: {
    readonly origin: string;
    readonly build: HomeUiCachedBuild;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null = null;
  /** Opensteer's own UI was opened for a system screen; holds until the next attachment. */
  #standardForNow = false;
  /** The person chose Opensteer's own UI for the attached Home (View → Standard Opensteer). */
  #standardPreferred = false;
  #restoring: Promise<void> = Promise.resolve();
  #checking: { readonly controller: AbortController; readonly done: Promise<void> } | null = null;
  #lastCheckAt = Number.NEGATIVE_INFINITY;
  #disposed = false;

  constructor(options: {
    readonly cache: Pick<HomeUiBuildCache, "load" | "store">;
    readonly preferences: Pick<HomeUiPreferencesFile, "read" | "write">;
    readonly source: (deploymentId: DeploymentId) => HomeUiSource;
    readonly log?: Log;
    readonly now?: () => number;
    readonly checkIntervalMs?: number;
    readonly bootTimeoutMs?: number;
  }) {
    this.#cache = options.cache;
    this.#preferencesFile = options.preferences;
    this.#source = options.source;
    this.#log = options.log ?? (() => undefined);
    this.#now = options.now ?? Date.now;
    this.#checkIntervalMs = options.checkIntervalMs ?? 60_000;
    this.#bootTimeoutMs = options.bootTimeoutMs ?? 15_000;
    this.#preferences = options.preferences.read();
  }

  /** What `deploymentId`'s own UI origin serves now, or null: its pages then open in the stock UI. */
  files(deploymentId: DeploymentId): DesktopHomeUiFiles | null {
    return this.#served?.home === deploymentId ? this.#served.build : null;
  }

  /** The Home's own UI origin that holds its Home's authority now, or null for none. */
  servedOrigin(): string | null {
    return this.#served ? desktopHomeUiOrigin(this.#served.home) : null;
  }

  /** Whether a Home's own UI at `origin` holds that Home's authority now. */
  admits(origin: string): boolean {
    return origin === this.servedOrigin();
  }

  /** A document of a Home's own UI started: it read the window's place, as the stock app does. */
  booted(origin: string): void {
    if (this.#booting?.origin !== origin) return;
    clearTimeout(this.#booting.timer);
    this.#booting = null;
  }

  state(): DesktopHomeUiState {
    return {
      available: this.#ready !== null || this.#served !== null,
      standard: this.#ready !== null && !this.#wantsHomeUi(),
    };
  }

  subscribe(listener: (state: DesktopHomeUiState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setWindow(window: HomeUiWindow | null): void {
    this.#window = window;
  }

  /** A window that went away; a newer window keeps its place. */
  releaseWindow(window: HomeUiWindow): void {
    if (this.#window === window) this.#window = null;
  }

  /** Where a new main window opens: from what this computer already has, never the network. */
  async entryUrl(): Promise<string> {
    await this.#restoring;
    const build = this.#desired();
    this.#serve(build);
    if (!build || !this.#served) return desktopAppEntryUrl;
    const origin = desktopHomeUiOrigin(this.#served.home);
    this.#awaitBoot(origin, build);
    return `${origin}/`;
  }

  /** A new main window could not open the Home's UI: that build is not used again. */
  entryFailed(url: string, error: unknown): string {
    if (isHomeUiUrl(url)) this.#fail(this.#served?.build ?? null, error);
    this.#serve(null);
    return desktopAppEntryUrl;
  }

  /**
   * The window is attached to `deploymentId` (null: to none). Another Home's UI loses its
   * authority now and the window shows what this computer has for the new one; what the
   * check then finds waits for the next safe moment.
   */
  async attach(deploymentId: DeploymentId | null): Promise<void> {
    if (this.#disposed) return;
    if (deploymentId !== this.#attached) {
      this.#checking?.controller.abort();
      this.#checking = null;
      this.#attached = deploymentId;
      this.#standardForNow = false;
      this.#ready = null;
      if (this.#served && this.#served.home !== deploymentId) this.#serve(null);
      this.#restoring = deploymentId ? this.#restore(deploymentId) : Promise.resolve();
      await this.#restoring;
      this.#emit();
      await this.#apply("attach");
    }
    if (deploymentId !== null) await this.#check();
  }

  /**
   * The window gained focus: show what changed since, then look again at most
   * once a minute. What that look finds waits for the next safe moment.
   */
  async focus(): Promise<void> {
    if (this.#disposed || this.#attached === null) return;
    const applied = this.#apply("focus");
    const checked =
      this.#now() - this.#lastCheckAt >= this.#checkIntervalMs ? this.#check() : undefined;
    await Promise.all([applied, checked]);
  }

  /** The person asked (View → Reload Opensteer): look now and load what is current. */
  async reload(): Promise<void> {
    await this.#check();
    await this.#apply("reload", true);
  }

  /** View → Standard Opensteer, remembered for this Home. */
  async setStandard(standard: boolean): Promise<void> {
    const deploymentId = this.#attached;
    if (deploymentId === null) return;
    const preferences = await this.#preferences;
    const next: HomeUiPreferences = {
      ...preferences,
      standard: Object.fromEntries(
        Object.entries(preferences.standard).filter(([id]) => id !== deploymentId),
      ),
    };
    if (standard) next.standard[deploymentId] = true;
    this.#preferences = Promise.resolve(next);
    this.#standardPreferred = standard;
    this.#standardForNow = false;
    this.#emit();
    await this.#apply("menu");
    await this.#preferencesFile
      .write(next)
      .catch((error: unknown) => this.#log("desktop.home-ui.preferences-failed", fields(error)));
  }

  /** Opensteer's own UI at `path`, for something the Home's UI may not do. */
  async openStandard(pathname: string | undefined): Promise<void> {
    this.#standardForNow = true;
    this.#serve(null);
    this.#emit();
    const window = this.#window;
    if (!window) return;
    await this.#load(window, `${desktopAppOrigin}${pathname ?? pathOf(window.url())}`);
  }

  dispose(): void {
    this.#disposed = true;
    this.#checking?.controller.abort();
    if (this.#booting) clearTimeout(this.#booting.timer);
    this.#booting = null;
    this.#listeners.clear();
  }

  #wantsHomeUi(): boolean {
    return !this.#standardForNow && !this.#standardPreferred;
  }

  #desired(): HomeUiCachedBuild | null {
    return this.#ready && this.#wantsHomeUi() ? this.#ready : null;
  }

  /** What a Home's own UI origin serves from now on: `build` of the attached Home, or nothing. */
  #serve(build: HomeUiCachedBuild | null): void {
    const home = this.#attached;
    this.#served = build && home ? { home, build } : null;
    if (this.#booting && this.#booting.build !== this.#served?.build) {
      clearTimeout(this.#booting.timer);
      this.#booting = null;
    }
  }

  async #restore(deploymentId: DeploymentId): Promise<void> {
    const preferences = await this.#preferences;
    if (this.#attached !== deploymentId) return;
    this.#standardPreferred = preferredStandard(preferences, deploymentId);
    const buildId = lastBuild(preferences, deploymentId);
    if (!buildId || this.#failed.has(buildId)) return;
    const build = await this.#cache.load(buildId).catch(() => null);
    if (this.#attached === deploymentId && build) this.#ready = build;
  }

  /** Asks the attached Home for its active build and caches it; shows nothing by itself. */
  #check(): Promise<void> {
    const deploymentId = this.#attached;
    if (deploymentId === null || this.#disposed) return Promise.resolve();
    if (this.#checking) return this.#checking.done;
    const controller = new AbortController();
    this.#lastCheckAt = this.#now();
    const done = this.#checkOnce(deploymentId, controller.signal).finally(() => {
      if (this.#checking?.controller === controller) this.#checking = null;
    });
    this.#checking = { controller, done };
    return done;
  }

  async #checkOnce(deploymentId: DeploymentId, signal: AbortSignal): Promise<void> {
    const current = () => !signal.aborted && this.#attached === deploymentId;
    const source = this.#source(deploymentId);
    let found: Awaited<ReturnType<HomeUiSource["get"]>>;
    try {
      found = await source.get(signal);
    } catch (error) {
      // Unreachable or not asked yet: what was known stays known.
      if (current()) this.#log("desktop.home-ui.check-failed", fields(error));
      return;
    }
    if (!current()) return;
    const build = usableWebBuild(found);
    let ready: HomeUiCachedBuild | null = null;
    if (build && !this.#failed.has(build.buildId)) {
      try {
        ready =
          this.#ready?.buildId === build.buildId
            ? this.#ready
            : ((await this.#cache.load(build.buildId)) ??
              (await this.#cache.store(
                await source.manifest(build.buildId, signal),
                (file, fileSignal) => source.file(build.buildId, file, fileSignal),
                {
                  signal,
                  pinned: [this.#served?.build.buildId, this.#ready?.buildId].filter(
                    (id): id is UiBuildId => id !== undefined,
                  ),
                },
              )));
      } catch (error) {
        if (!current()) return;
        // A build that does not match its own manifest is not tried again this session;
        // one that could not be fetched is tried at the next check.
        if (error instanceof HomeUiCacheError || error instanceof ZodError)
          this.#failed.add(build.buildId);
        this.#log("desktop.home-ui.build-failed", { buildId: build.buildId, ...fields(error) });
        ready = null;
      }
    } else if (found.platforms.web.active && !found.platforms.web.active.compatible) {
      this.#log("desktop.home-ui.build-incompatible", {
        buildId: found.platforms.web.active.buildId,
      });
    }
    if (!current()) return;
    this.#ready = ready;
    this.#emit();
    await this.#remember(deploymentId, ready?.buildId ?? null);
  }

  async #remember(deploymentId: DeploymentId, buildId: UiBuildId | null): Promise<void> {
    const preferences = await this.#preferences;
    if (lastBuild(preferences, deploymentId) === buildId) return;
    const others = Object.fromEntries(
      Object.entries(preferences.lastBuild).filter(([id]) => id !== deploymentId),
    );
    const next = {
      ...preferences,
      lastBuild: buildId ? { ...others, [deploymentId]: buildId } : others,
    };
    this.#preferences = Promise.resolve(next);
    await this.#preferencesFile
      .write(next)
      .catch((error: unknown) => this.#log("desktop.home-ui.preferences-failed", fields(error)));
  }

  /** Switches the window when what it shows is not what it should, keeping its place. */
  async #apply(reason: "attach" | "focus" | "menu" | "reload", force = false): Promise<void> {
    const window = this.#window;
    if (!window || this.#disposed) return;
    // The preference read is settled by now; it is read here, synchronously, from then on.
    this.#standardPreferred =
      this.#attached !== null && preferredStandard(await this.#preferences, this.#attached);
    const desired = this.#desired();
    const url = window.url();
    const origin = originOf(url);
    // What the window shows: the stock UI, the build served now, or nothing it should keep
    // (another Home's or build's UI, or the empty page).
    let showing: UiBuildId | "standard" | null;
    if (origin === desktopAppOrigin) showing = "standard";
    else if (this.#served && origin === desktopHomeUiOrigin(this.#served.home))
      showing = this.#served.build.buildId;
    else if (isHomeUiUrl(url) || url === emptyPage) showing = null;
    else return;
    const target = desired?.buildId ?? "standard";
    if (!force && showing === target) return;
    this.#log("desktop.home-ui.switch", { reason, to: target });
    this.#serve(desired);
    const place = url === emptyPage ? "/" : pathOf(url);
    const served = this.#served;
    await this.#load(
      window,
      `${served ? desktopHomeUiOrigin(served.home) : desktopAppOrigin}${place}`,
    );
  }

  async #load(window: HomeUiWindow, url: string): Promise<void> {
    const served = this.#served;
    const homeUi = served !== null && originOf(url) === desktopHomeUiOrigin(served.home);
    if (homeUi) this.#awaitBoot(desktopHomeUiOrigin(served.home), served.build);
    try {
      await window.load(url);
    } catch (error) {
      if (!homeUi) {
        await this.#standardFailed(window, error);
        return;
      }
      this.#fail(served.build, error);
      this.#serve(null);
      await window
        .load(`${desktopAppOrigin}${pathOf(url)}`)
        .catch((fallback: unknown) => this.#standardFailed(window, fallback));
    }
  }

  /** Opensteer's own UI did not load: the window keeps nothing of a Home's UI, and focus tries again. */
  async #standardFailed(window: HomeUiWindow, error: unknown): Promise<void> {
    this.#log("desktop.home-ui.standard-load-failed", fields(error));
    if (!isHomeUiUrl(window.url())) return;
    await window
      .load(emptyPage)
      .catch((cleared: unknown) => this.#log("desktop.home-ui.clear-failed", fields(cleared)));
  }

  /** A served build's document has `bootTimeoutMs` to start, or the window shows the stock UI. */
  #awaitBoot(origin: string, build: HomeUiCachedBuild): void {
    if (this.#booting) clearTimeout(this.#booting.timer);
    const timer = setTimeout(() => {
      if (this.#booting?.timer !== timer) return;
      this.#booting = null;
      if (this.#served?.build !== build) return;
      this.#fail(build, new Error("The Home's UI did not start."));
      this.#serve(null);
      const window = this.#window;
      if (!window || originOf(window.url()) !== origin) return;
      void this.#load(window, `${desktopAppOrigin}${pathOf(window.url())}`);
    }, this.#bootTimeoutMs);
    this.#booting = { origin, build, timer };
  }

  #fail(build: HomeUiCachedBuild | null, error: unknown): void {
    if (!build) return;
    this.#failed.add(build.buildId);
    if (this.#ready?.buildId === build.buildId) this.#ready = null;
    this.#log("desktop.home-ui.load-failed", { buildId: build.buildId, ...fields(error) });
    this.#emit();
  }

  #emit(): void {
    const state = this.state();
    for (const listener of this.#listeners) listener(state);
  }
}

/** Node reads `app:` as a non-special scheme, whose `origin` is "null". */
function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname || "/"}${parsed.search}${parsed.hash}`;
  } catch {
    return "/";
  }
}

function fields(error: unknown): Readonly<Record<string, string>> {
  return {
    error: error instanceof Error ? error.name : typeof error,
    detail: error instanceof Error ? error.message.slice(0, 300) : "",
  };
}
