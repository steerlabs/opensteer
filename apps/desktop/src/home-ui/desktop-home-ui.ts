import type { DeploymentId } from "@opensteer/core";
import {
  desktopAppEntryUrl,
  desktopAppOrigin,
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
  /** The attached Home has a build of its own this computer can show. */
  readonly available: boolean;
  /** The window shows Opensteer's own UI although the Home has its own. */
  readonly standard: boolean;
}

type Log = (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;

/**
 * Which UI the main window shows for the attached Home: the Home's own build
 * (`app://home-ui`), when it has an active compatible web build that is fully
 * on this computer and the person has not chosen Opensteer's own UI; otherwise
 * Opensteer's own (`app://opensteer`). A build changes what the window shows
 * only at a safe moment — attaching, the window gaining focus, or the person
 * asking — never while they type. Anything that fails leaves Opensteer's own UI.
 */
export class DesktopHomeUi {
  readonly #cache: Pick<HomeUiBuildCache, "load" | "store">;
  readonly #preferencesFile: Pick<HomeUiPreferencesFile, "read" | "write">;
  readonly #source: (deploymentId: DeploymentId) => HomeUiSource;
  readonly #log: Log;
  readonly #now: () => number;
  readonly #checkIntervalMs: number;
  readonly #listeners = new Set<(state: DesktopHomeUiState) => void>();
  /** Builds that failed on this computer this session; never shown again until relaunch. */
  readonly #failed = new Set<UiBuildId>();
  #preferences: Promise<HomeUiPreferences>;
  #window: HomeUiWindow | null = null;
  #attached: DeploymentId | null = null;
  /** The attached Home's build to show, once found and fully cached. */
  #ready: HomeUiCachedBuild | null = null;
  /** The build `app://home-ui` serves now: changes only when the window is switched. */
  #served: HomeUiCachedBuild | null = null;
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
  }) {
    this.#cache = options.cache;
    this.#preferencesFile = options.preferences;
    this.#source = options.source;
    this.#log = options.log ?? (() => undefined);
    this.#now = options.now ?? Date.now;
    this.#checkIntervalMs = options.checkIntervalMs ?? 60_000;
    this.#preferences = options.preferences.read();
  }

  /** What the app protocol serves at `app://home-ui`, or null to send the page to the stock UI. */
  files(): DesktopHomeUiFiles | null {
    return this.#served;
  }

  state(): DesktopHomeUiState {
    return {
      available: this.#ready !== null,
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
    this.#served = build;
    return build ? `${desktopHomeUiOrigin}/` : desktopAppEntryUrl;
  }

  /** A new main window could not open the Home's UI: that build is not used again. */
  entryFailed(url: string, error: unknown): string {
    if (originOf(url) === desktopHomeUiOrigin) this.#fail(this.#served, error);
    this.#served = null;
    return desktopAppEntryUrl;
  }

  /** The window is attached to `deploymentId` (null: to none). A safe moment to switch. */
  async attach(deploymentId: DeploymentId | null): Promise<void> {
    if (this.#disposed) return;
    const changed = deploymentId !== this.#attached;
    if (changed) {
      this.#checking?.controller.abort();
      this.#checking = null;
      this.#attached = deploymentId;
      this.#standardForNow = false;
      this.#ready = null;
      this.#restoring = deploymentId ? this.#restore(deploymentId) : Promise.resolve();
      await this.#restoring;
      this.#emit();
    }
    if (deploymentId === null) {
      await this.#apply("attach");
      return;
    }
    await this.#check();
    await this.#apply("attach");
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

  /** The person asked: look now and show what is current. */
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
    this.#emit();
    const window = this.#window;
    if (!window) return;
    this.#served = null;
    await this.#load(window, `${desktopAppOrigin}${pathname ?? pathOf(window.url())}`);
  }

  dispose(): void {
    this.#disposed = true;
    this.#checking?.controller.abort();
    this.#listeners.clear();
  }

  #wantsHomeUi(): boolean {
    return !this.#standardForNow && !this.#standardPreferred;
  }

  #desired(): HomeUiCachedBuild | null {
    return this.#ready && this.#wantsHomeUi() ? this.#ready : null;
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
                  pinned: [this.#served?.buildId, this.#ready?.buildId].filter(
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
    if (origin !== desktopAppOrigin && origin !== desktopHomeUiOrigin) return;
    const showing = origin === desktopHomeUiOrigin ? this.#served : null;
    if (!force && showing?.buildId === desired?.buildId) return;
    if (force && showing === null && desired === null) return;
    this.#log("desktop.home-ui.switch", {
      reason,
      to: desired ? desired.buildId : "standard",
    });
    this.#served = desired;
    await this.#load(window, `${desired ? desktopHomeUiOrigin : desktopAppOrigin}${pathOf(url)}`);
  }

  async #load(window: HomeUiWindow, url: string): Promise<void> {
    try {
      await window.load(url);
    } catch (error) {
      if (originOf(url) !== desktopHomeUiOrigin) {
        this.#log("desktop.home-ui.standard-load-failed", fields(error));
        return;
      }
      this.#fail(this.#served, error);
      this.#served = null;
      await window
        .load(`${desktopAppOrigin}${pathOf(url)}`)
        .catch((fallback: unknown) =>
          this.#log("desktop.home-ui.standard-load-failed", fields(fallback)),
        );
    }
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
