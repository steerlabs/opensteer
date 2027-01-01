import type { DeploymentId } from "@opensteer/core";
import type {
  DesktopHomeUiTarget,
  DesktopOpenHomeUiResult,
  DesktopStandardUiReason,
} from "@opensteer/protocol/desktop";
import {
  desktopAppEntryUrl,
  desktopAppOrigin,
  desktopHomeUiDeploymentId,
  desktopHomeUiOrigin,
  desktopUrlOrigin,
  type DesktopHomeUiFiles,
} from "../app/app-protocol.js";
import { ZodError } from "zod";
import {
  HomeUiCacheError,
  type HomeUiBuildCache,
  type HomeUiCachedBuild,
} from "./home-ui-cache.js";
import { usableWebBuild, type UiBuildId } from "./home-ui-contract.js";
import { type HomeUiPreferences, type HomeUiPreferencesFile } from "./home-ui-preferences.js";
import type { HomeUiSource } from "./home-ui-source.js";

/** The main window, as this needs it: where it is, and loading another page. */
export interface HomeUiWindow {
  visible?(): boolean;
  retryRenderer?(): Promise<boolean>;
  url(): string;
  load(url: string): Promise<void>;
}

export interface DesktopHomeUiState {
  readonly deploymentId: DeploymentId | null;
  readonly activeBuildId: UiBuildId | null;
  readonly restoreBuildId: UiBuildId | null;
}

type Log = (event: string, fields: Readonly<Record<string, string | number | boolean>>) => void;

/** null means the Home serves Standard. An interrupted or unsuccessful check confirms nothing. */
type CheckedBuild = UiBuildId | null | undefined;

/** What the window shows when Opensteer's own UI cannot load: nothing, and no Home's code. */
const emptyPage = "about:blank";

type WindowTarget =
  | { readonly kind: "standard" }
  | { readonly kind: "home"; readonly home: DeploymentId; readonly buildId: UiBuildId };

function sameTarget(a: WindowTarget, b: WindowTarget): boolean {
  return a.kind === "standard"
    ? b.kind === "standard"
    : b.kind === "home" && a.home === b.home && a.buildId === b.buildId;
}

/** The page is a Home's own UI (`app://home-ui-<Home>`). */
export function isHomeUiUrl(url: string): boolean {
  return desktopHomeUiDeploymentId(desktopUrlOrigin(url)) !== null;
}

/**
 * Which UI the main window shows for the attached Home: the Home's own build
 * (`app://home-ui-<Home>`, an origin per Home), when it has an active
 * compatible web build available on this computer. Otherwise the window loads
 * the bundled interface (`app://opensteer`).
 *
 * A Home's own UI is this app to the person at this computer: it is given the
 * whole desktop bridge, as Opensteer's own UI is. That is sound only because
 * every Home this app attaches is the person's own, so the build is one they or
 * their own agents published. A place this app's account does not list is never
 * attached by address where an account service exists (`connectPrivate`), and a
 * route added by hand must prove the listed Home's own key (`DirectHostRouteService`).
 * Attaching a Home someone else runs needs a decision here first: whether its
 * build is shown at all.
 *
 * A Home's own UI holds authority only while it is the build served for the
 * attached Home: the moment it stops being that, its origin reaches no Host,
 * bridge or file, and the window is replaced. Remote changes wait for the window to hide,
 * except for Disconnect and system gates. Built-in pages and setup are local navigation. Recovery
 * only stops the exact version that failed or that we could not switch away from.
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
  #preferences: HomeUiPreferences = { lastBuild: {}, recovery: {} };
  readonly #loaded: Promise<void>;
  #activeBuildId: UiBuildId | null = null;
  #restoreBuildId: UiBuildId | null = null;
  #retry: DesktopHomeUiTarget | null = null;
  #checked = false;
  #window: HomeUiWindow | null = null;
  #attached: DeploymentId | null = null;
  /** The attached Home's build to show, once found and fully cached. */
  #ready: HomeUiCachedBuild | null = null;
  /** The build a Home's own UI origin serves now, and whose Home: changes only when the window does. */
  #served: { readonly home: DeploymentId; readonly build: HomeUiCachedBuild } | null = null;
  /** Monotonic id of the main window's committed main-frame document. */
  #documentId = 0;
  /** Preload document tokens bound to the committed document id that first presented them. */
  readonly #documentTokens = new Map<string, number>();
  /** The navigation target currently in flight in the window, if any. */
  #pending: { readonly generation: number; readonly target: WindowTarget } | null = null;
  /** A served build's document that has not started yet. */
  #booting: {
    readonly origin: string;
    readonly build: HomeUiCachedBuild;
    /** Set once `committed()` observes the incoming document for this load. */
    committedDocumentId: number | null;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null = null;
  /** The Home's own UI asked for Opensteer's own; holds until the next attachment. */
  #stockPage: "settings" | "page" | null = null;
  /** Main requires Opensteer's own UI while a blocking system state (setup, sign-in, removal) holds. */
  #systemRequired = false;
  /** A later local choice takes precedence over a switch still fetching its build. */
  #choice = 0;
  #restoring: Promise<void> = Promise.resolve();
  #switching: Promise<void> = Promise.resolve();
  #loadGeneration = 0;
  #entryGeneration: number | null = null;
  #checking: { readonly controller: AbortController; readonly done: Promise<CheckedBuild> } | null =
    null;
  #recheckNeeded = false;
  #recheckApply = false;
  #lastCheckAt = Number.NEGATIVE_INFINITY;
  #revivedAt = Number.NEGATIVE_INFINITY;
  #revivals = 0;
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
    this.#loaded = options.preferences.read().then((value) => {
      this.#preferences = value;
    });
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

  /** Monotonic id of the main window's currently committed main-frame document. */
  documentId(): number {
    return this.#documentId;
  }

  /**
   * The main window committed a main-frame document (`did-navigate`). Advances the
   * document id so only boot signals from this newly committed document satisfy an
   * active boot wait.
   */
  committed(url: string): number {
    const nextId = ++this.#documentId;
    for (const [token, seenId] of this.#documentTokens) {
      if (seenId < nextId - 8) this.#documentTokens.delete(token);
    }
    if (this.#entryGeneration !== null && this.#pending?.generation === this.#entryGeneration) {
      this.#entryGeneration = null;
      this.#pending = null;
    }
    if (
      this.#booting !== null &&
      this.#booting.committedDocumentId === null &&
      desktopUrlOrigin(url) === this.#booting.origin
    ) {
      this.#booting.committedDocumentId = nextId;
    }
    return nextId;
  }

  /**
   * A document of a Home's own UI mounted its app.
   * Signals arriving before the incoming document commits, or belonging to an older document
   * id or preload token, are ignored so an outgoing document cannot mask a broken reload.
   */
  booted(
    origin: string,
    signal?: { readonly documentId?: number; readonly documentToken?: string },
  ): void {
    let effectiveDocumentId = signal?.documentId;
    if (signal?.documentToken) {
      const existing = this.#documentTokens.get(signal.documentToken);
      if (existing !== undefined) {
        effectiveDocumentId = existing;
      } else {
        const bound = effectiveDocumentId ?? this.#documentId;
        this.#documentTokens.set(signal.documentToken, bound);
        effectiveDocumentId = bound;
      }
    }
    const booting = this.#booting;
    if (!booting || booting.origin !== origin) return;
    if (booting.committedDocumentId === null) return;
    if (effectiveDocumentId !== undefined && effectiveDocumentId !== booting.committedDocumentId)
      return;
    this.#cancelBoot();
  }

  state(): DesktopHomeUiState {
    return {
      deploymentId: this.#attached,
      activeBuildId: this.#activeBuildId,
      restoreBuildId: this.#restoreBuildId,
    };
  }

  subscribe(listener: (state: DesktopHomeUiState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  setWindow(window: HomeUiWindow | null): void {
    if (this.#window && this.#window !== window) {
      // Closing a window can abort its load or leave it waiting for a boot signal.
      // Neither says anything about whether the build works.
      ++this.#loadGeneration;
      this.#entryGeneration = null;
      this.#pending = null;
      this.#cancelBoot();
    }
    this.#window = window;
  }

  /** A window that went away; a newer window keeps its place. */
  releaseWindow(window: HomeUiWindow): void {
    if (this.#window === window) this.setWindow(null);
  }

  /** Resolves once any in-flight Home UI restore or window switch has settled. */
  async settled(): Promise<void> {
    let current = this.#switching;
    while (true) {
      await current;
      if (this.#switching === current) return;
      current = this.#switching;
    }
  }

  /** Where a new main window opens: from what this computer already has, never the network. */
  async entryUrl(): Promise<string> {
    const window = this.#window;
    await this.#restoring;
    if (!window || window !== this.#window || this.#disposed) return desktopAppEntryUrl;
    const build = this.#desired();
    this.#serve(build);
    if (!build || !this.#served) {
      this.#entryGeneration = null;
      this.#pending = null;
      return desktopAppEntryUrl;
    }
    const origin = desktopHomeUiOrigin(this.#served.home);
    const generation = ++this.#loadGeneration;
    this.#entryGeneration = generation;
    this.#pending = {
      generation,
      target: { kind: "home", home: this.#served.home, buildId: build.buildId },
    };
    this.#awaitBoot(origin, build);
    return `${origin}/`;
  }

  /**
   * A new main window could not open the Home's UI: that build is not used again, unless
   * a newer attachment or switch already superseded this load (returns null).
   */
  entryFailed(url: string, error: unknown): string | null {
    if (this.#entryGeneration !== null && this.#entryGeneration !== this.#loadGeneration)
      return null;
    const supersededEntry = this.#entryGeneration;
    this.#entryGeneration = null;
    if (supersededEntry !== null && this.#pending?.generation === supersededEntry)
      this.#pending = null;
    ++this.#loadGeneration;
    if (isHomeUiUrl(url)) this.#fail(this.#served?.build ?? null, error);
    this.#serve(null);
    return desktopAppEntryUrl;
  }

  /**
   * The window is attached to `deploymentId` (null: to none). Another Home's UI loses its
   * authority now and the window shows what this computer has for the new one, then checks
   * the Home and applies any newer build right away.
   */
  async attach(deploymentId: DeploymentId | null): Promise<void> {
    if (this.#disposed) return;
    if (deploymentId !== this.#attached) {
      ++this.#choice;
      ++this.#loadGeneration;
      this.#stopCheck();
      this.#activeBuildId = null;
      this.#restoreBuildId = null;
      this.#retry = null;
      this.#attached = deploymentId;
      this.#checked = false;
      this.#stockPage = null;
      this.#ready = null;
      this.#emit();
      if (this.#served && this.#served.home !== deploymentId) this.#serve(null);
      const transition = (async () => {
        this.#restoring = deploymentId ? this.#restore(deploymentId) : Promise.resolve();
        await this.#restoring;
        if (this.#disposed || this.#attached !== deploymentId) return;
        this.#emit();
        await this.#apply("attach");
      })();
      await this.#trackSwitch(transition);
      if (this.#disposed || this.#attached !== deploymentId) return;
    }
    if (deploymentId !== null) await this.#check();
  }

  async hidden() {
    await this.#trackSwitch(this.#apply("updated"));
  }

  async homeChanged(deploymentId: DeploymentId): Promise<void> {
    if (this.#disposed || this.#attached !== deploymentId) return;
    await this.#check({ apply: true, rerunIfInFlight: true });
  }

  async focus(): Promise<void> {
    if (this.#disposed || this.#attached === null) return;
    const applied = this.#window?.visible?.() ? undefined : this.#trackSwitch(this.#apply("focus"));
    const checked =
      this.#now() - this.#lastCheckAt >= this.#checkIntervalMs ? this.#check() : undefined;
    await Promise.all([applied, checked]);
  }

  /** The person asked (View → Reload Opensteer): look now and load what is current. */
  async reload(): Promise<void> {
    await this.#check({ apply: false, rerunIfInFlight: true });
    await this.#trackSwitch(this.#apply("reload", true));
  }

  standardUiReason({ deploymentId, buildId }: DesktopHomeUiTarget): DesktopStandardUiReason {
    if (this.#disposed || this.#attached !== deploymentId) return null;
    if (this.#systemRequired) return "blocked";
    const recovery = this.#preferences.recovery[deploymentId];
    if (recovery?.buildId === buildId) return recovery.reason;
    return this.#stockPage ? "stock-page" : null;
  }

  /** Apply, restore and a deliberate retry must refer to the Home's current approved build. */
  async openHomeUi(target: DesktopHomeUiTarget): Promise<DesktopOpenHomeUiResult> {
    const { deploymentId, buildId } = target;
    const window = this.#window;
    if (this.#disposed || !window || this.#attached !== deploymentId) return "changed";
    if (this.#systemRequired) return "blocked";
    const choice = ++this.#choice;
    // Only an explicit retry can load a held build. A failed check keeps the hold in place.
    this.#retry = target;
    const active = await this.#check({ apply: this.#served !== null, rerunIfInFlight: true });
    if (this.#retry === target) this.#retry = null;
    if (
      choice !== this.#choice ||
      this.#disposed ||
      this.#window !== window ||
      this.#attached !== deploymentId
    )
      return "changed";
    if (this.#systemRequired) return "blocked";
    if (active === undefined) return "unavailable";
    if (active !== buildId) return "changed";
    if (this.#ready?.buildId !== buildId)
      return this.standardUiReason(target) === "failed" ? "failed" : "unavailable";
    this.#stockPage = null;
    this.#remember(deploymentId, buildId);
    await this.#trackSwitch(this.#apply("selection"));
    if (choice !== this.#choice) return "changed";
    return this.#served?.build.buildId === buildId ? "opened" : "failed";
  }

  /** From the native menu after confirmation. Never depend on a working renderer or
   * a round trip to leave Custom. The expected build guards concurrent changes. */
  async useStandard({
    deploymentId,
    buildId,
  }: DesktopHomeUiTarget): Promise<"saved" | "changed" | "unsaved"> {
    if (this.#disposed || this.#attached !== deploymentId || this.#activeBuildId !== buildId)
      return "changed";
    const choice = ++this.#choice;
    this.#retry = null;
    this.#stopCheck();
    this.#stockPage = null;
    this.#ready = null;
    this.#serve(null);
    this.#remember(deploymentId, buildId, "unsaved");
    // A document commit cancels old forwarded requests. Start the command on the new document.
    await this.#trackSwitch(this.#apply("menu"));
    if (
      choice !== this.#choice ||
      this.#attached !== deploymentId ||
      this.#activeBuildId !== buildId
    )
      return "changed";
    try {
      await this.#source(deploymentId).select(buildId, null);
      if (choice === this.#choice && this.#activeBuildId === buildId) {
        this.#stopCheck();
        this.#activeBuildId = null;
        this.#restoreBuildId = null;
        this.#remember(deploymentId, null);
        this.#emit();
        // Only the Home knows if this version can be restored. The renderer we
        // just replaced may have missed the settings event.
        await this.homeChanged(deploymentId);
      }
      return "saved";
    } catch (error) {
      this.#log("desktop.home-ui.standard-unconfirmed", fields(error));
      if (choice !== this.#choice) return "changed";
      // A reply can be lost after commit, or a newer selection may have won.
      await this.homeChanged(deploymentId);
      if (choice !== this.#choice) return "changed";
      if (!this.#activeBuildId) return "saved";
      return this.#activeBuildId === buildId ? "unsaved" : "changed";
    }
  }

  async interfaceSettings(restore = false): Promise<void> {
    const id = this.#restoreBuildId;
    const deploymentId = this.#attached;
    if (restore && id && deploymentId) {
      try {
        await this.#source(deploymentId).select(null, id);
        if ((await this.openHomeUi({ deploymentId, buildId: id })) !== "opened")
          throw new Error("Couldn’t open the custom interface.");
      } catch (error) {
        await this.homeChanged(deploymentId);
        throw error;
      }
      return;
    }
    await this.openStandard("/settings/general#settings-general-interface", "settings");
  }

  /** The native settings shortcut must never turn into a lasting local UI choice. */
  async navigatedInPage(url: string): Promise<void> {
    if (
      this.#stockPage !== "settings" ||
      desktopUrlOrigin(url) !== desktopAppOrigin ||
      /^\/settings(?:\/|$)/u.test(new URL(url).pathname)
    )
      return;
    this.#stockPage = null;
    await this.#trackSwitch(this.#apply("selection"));
  }

  /**
   * Main requires Opensteer's own UI while a blocking system state holds
   * (device setup, sign-in again, removal, account gate). Entering a blocking
   * state revokes any served Home UI immediately and switches the window to
   * Standard Opensteer; leaving it lets the next safe moment switch back so
   * post-enrollment setup steps (e.g. macOS permissions) are never cut off.
   */
  async setSystemRequired(required: boolean): Promise<void> {
    if (this.#disposed || this.#systemRequired === required) return;
    this.#systemRequired = required;
    if (required && this.#served) {
      this.#serve(null);
      await this.#trackSwitch(this.#apply("system"));
    }
  }

  /** Opensteer's own UI at `path`, when the Home's own UI asks for it. */
  async openStandard(
    pathname: string | undefined,
    page: "settings" | "page" = "page",
  ): Promise<void> {
    ++this.#choice;
    this.#retry = null;
    const generation = ++this.#loadGeneration;
    this.#stockPage = this.#activeBuildId ? page : null;
    this.#serve(null);
    const window = this.#window;
    if (!window) {
      this.#pending = null;
      return;
    }
    await this.#trackSwitch(
      this.#load(window, `${desktopAppOrigin}${pathname ?? pathOf(window.url())}`, generation, {
        kind: "standard",
      }),
    );
  }

  /**
   * The served Home UI crashed, failed to load, or failed its preload script:
   * keep that build out of automatic startup until a retry or selection change.
   */
  async rendererFailed(
    url: string,
    error: unknown,
    reason?: Electron.RenderProcessGoneDetails["reason"],
  ): Promise<void> {
    if (this.#disposed) return;
    const origin = desktopUrlOrigin(url);
    if (!this.#served) {
      // Opensteer's own page whose process ended shows nothing until it is loaded again.
      if (!reason || origin !== desktopAppOrigin || !this.#window) return;
      if (!this.#mayRevive()) {
        const window = this.#window;
        const generation = this.#loadGeneration;
        const document = this.#documentId;
        if (this.#revivals === 1) await new Promise((resolve) => setTimeout(resolve, 1000));
        else if (!(await window.retryRenderer?.())) return;
        // Another navigation, window or attachment may have won during the pause or prompt.
        if (
          this.#disposed ||
          this.#window !== window ||
          generation !== this.#loadGeneration ||
          document !== this.#documentId ||
          window.url() !== url
        )
          return;
        if (this.#revivals >= 2) this.#revivals = 0;
      }
      await this.#revive();
      return;
    }
    const servedOrigin = desktopHomeUiOrigin(this.#served.home);
    if (origin !== servedOrigin && !(this.#booting && (url === "" || url === emptyPage))) return;
    // A process ended from outside says nothing about the build, unless it keeps ending.
    if (reason === "killed" && this.#mayRevive()) return this.#revive();
    const generation = ++this.#loadGeneration;
    this.#fail(this.#served.build, error);
    this.#serve(null);
    const window = this.#window;
    if (!window) {
      this.#pending = null;
      return;
    }
    const current = window.url();
    const place =
      origin === servedOrigin
        ? pathOf(url)
        : current === "" || current === emptyPage
          ? "/"
          : pathOf(current);
    await this.#trackSwitch(
      this.#load(window, `${desktopAppOrigin}${place}`, generation, { kind: "standard" }),
    );
  }

  /** One immediate revival per minute. A custom build that keeps dying falls back to stock. */
  #mayRevive(): boolean {
    return this.#now() - this.#revivedAt >= 60_000;
  }

  #revive(): Promise<void> {
    this.#revivals = this.#mayRevive() ? 1 : this.#revivals + 1;
    this.#revivedAt = this.#now();
    return this.#trackSwitch(this.#apply("reload", true));
  }

  dispose(): void {
    this.#disposed = true;
    this.#stopCheck();
    this.#cancelBoot();
    this.#listeners.clear();
  }

  #desired(): HomeUiCachedBuild | null {
    if (!this.#ready || this.#systemRequired || this.#stockPage) return null;
    const recovery = this.#preferences.recovery[this.#ready.deploymentId];
    return recovery?.buildId === this.#ready.buildId ? null : this.#ready;
  }

  /** What a Home's own UI origin serves from now on: `build` of the attached Home, or nothing. */
  #serve(build: HomeUiCachedBuild | null): void {
    const home = this.#attached;
    this.#served = build && home ? { home, build } : null;
    if (this.#booting && this.#booting.build !== this.#served?.build) this.#cancelBoot();
  }

  async #restore(deploymentId: DeploymentId): Promise<void> {
    await this.#loaded;
    if (this.#attached !== deploymentId) return;
    const recovery = this.#preferences.recovery[deploymentId];
    const buildId = this.#preferences.lastBuild[deploymentId];
    this.#activeBuildId = recovery?.buildId ?? buildId ?? null;
    if (!buildId || recovery) return;
    const build = await this.#cache.load(deploymentId, buildId).catch(() => null);
    if (this.#attached === deploymentId && build) this.#ready = build;
  }

  #stopCheck(): void {
    this.#checking?.controller.abort();
    this.#checking = null;
    this.#recheckNeeded = false;
    this.#recheckApply = false;
  }

  /** Asks the attached Home for its active build, caches it, and applies it when requested. */
  #check(
    options: { readonly apply?: boolean; readonly rerunIfInFlight?: boolean } = {},
  ): Promise<CheckedBuild> {
    const deploymentId = this.#attached;
    if (deploymentId === null || this.#disposed) return Promise.resolve(undefined);
    const apply = options.apply ?? true;
    if (this.#checking) {
      if (options.rerunIfInFlight) {
        this.#recheckNeeded = true;
        this.#recheckApply = this.#recheckApply || apply;
      }
      return this.#checking.done;
    }
    const controller = new AbortController();
    this.#lastCheckAt = this.#now();
    const done = (async () => {
      // A realtime notification can arrive while startup is still reading the local cache.
      await this.#restoring;
      if (controller.signal.aborted || this.#attached !== deploymentId) return;
      let nextApply = apply;
      for (;;) {
        const checked = await this.#checkOnce(deploymentId, controller.signal, nextApply);
        if (
          !this.#recheckNeeded ||
          controller.signal.aborted ||
          this.#disposed ||
          this.#attached !== deploymentId
        )
          return checked;
        this.#recheckNeeded = false;
        nextApply = this.#recheckApply;
        this.#recheckApply = false;
        this.#lastCheckAt = this.#now();
      }
    })().finally(() => {
      if (this.#checking?.controller === controller) this.#checking = null;
    });
    this.#checking = { controller, done };
    return done;
  }

  async #checkOnce(
    deploymentId: DeploymentId,
    signal: AbortSignal,
    apply: boolean,
  ): Promise<CheckedBuild> {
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
    const web = found.platforms.web;
    const selected = web.active?.buildId ?? null;
    const recovery = this.#preferences.recovery[deploymentId];
    if (recovery && recovery.buildId !== selected) this.#remember(deploymentId, null);
    if (!selected) this.#stockPage = null;
    const restore =
      !selected &&
      web.restoreBuildId &&
      web.builds.some((b) => b.buildId === web.restoreBuildId && !b.revoked && b.compatible)
        ? web.restoreBuildId
        : null;
    if (this.#activeBuildId !== selected || this.#restoreBuildId !== restore) {
      this.#activeBuildId = selected;
      this.#restoreBuildId = restore;
      this.#emit();
    }
    const build = usableWebBuild(found);
    let ready: HomeUiCachedBuild | null = null;
    if (build && (recovery?.buildId !== build.buildId || this.#retry?.buildId === build.buildId)) {
      try {
        ready =
          this.#ready?.deploymentId === deploymentId && this.#ready.buildId === build.buildId
            ? this.#ready
            : ((await this.#cache.load(deploymentId, build.buildId)) ??
              (await this.#cache.store(
                deploymentId,
                await source.manifest(build.buildId, signal),
                (file, fileSignal) => source.file(build.buildId, file, fileSignal),
                {
                  signal,
                  pinned: [this.#served?.build, this.#ready]
                    .filter(
                      (entry): entry is HomeUiCachedBuild => entry !== null && entry !== undefined,
                    )
                    .map(({ deploymentId: id, buildId }) => ({ deploymentId: id, buildId })),
                },
              )));
      } catch (error) {
        if (!current()) return;
        this.#log("desktop.home-ui.build-failed", { buildId: build.buildId, ...fields(error) });
        // Invalid content needs an explicit retry. A transient fetch failure
        // keeps the working build until the next check.
        if (error instanceof HomeUiCacheError || error instanceof ZodError) {
          this.#remember(deploymentId, build.buildId, "failed");
          ready = null;
        } else {
          return;
        }
      }
    } else if (found.platforms.web.active && !found.platforms.web.active.compatible) {
      this.#log("desktop.home-ui.build-incompatible", {
        buildId: found.platforms.web.active.buildId,
      });
    }
    if (!current()) return;
    const changed = (this.#ready?.buildId ?? null) !== (ready?.buildId ?? null);
    this.#ready = ready;
    const showing = this.#served?.build.buildId;
    const revoked = showing && web.builds.some((b) => b.buildId === showing && b.revoked);
    const removed = this.#served !== null && (revoked || (selected !== null && !build));
    const initial = !this.#checked;
    this.#checked = true;
    if (
      !initial &&
      !removed &&
      this.#window?.visible?.() &&
      this.#retry === null &&
      !this.#systemRequired
    ) {
      if (!this.#preferences.recovery[deploymentId])
        this.#remember(deploymentId, ready?.buildId ?? null);
      return build?.buildId ?? null;
    }
    if (removed) {
      // Revoke the served UI's authority before reloading the window.
      this.#serve(null);
    }
    if (removed || (apply && changed)) {
      await this.#trackSwitch(this.#apply(removed ? "removed" : "updated"));
    }
    if (!current()) return;
    if (!this.#preferences.recovery[deploymentId])
      this.#remember(deploymentId, this.#ready?.buildId ?? null);
    return build?.buildId ?? null;
  }

  /** Persist either a bootable cache entry or a reason to skip that specific build.
   * Update memory synchronously so a later navigation always wins an outstanding write. */
  #remember(
    deploymentId: DeploymentId,
    buildId: UiBuildId | null,
    reason?: "failed" | "unsaved",
  ): void {
    const previous = this.#preferences;
    const held = previous.recovery[deploymentId];
    if (
      (held?.buildId ?? previous.lastBuild[deploymentId] ?? null) === buildId &&
      held?.reason === reason
    )
      return;
    const lastBuild = { ...previous.lastBuild };
    const recovery = { ...previous.recovery };
    delete lastBuild[deploymentId];
    delete recovery[deploymentId];
    if (buildId && reason) recovery[deploymentId] = { buildId, reason };
    else if (buildId) lastBuild[deploymentId] = buildId;
    this.#preferences = { lastBuild, recovery };
    void this.#preferencesFile
      .write(this.#preferences)
      .catch((error: unknown) => this.#log("desktop.home-ui.preferences-failed", fields(error)));
  }

  /** Switches the window when what it shows (or is loading) is not what it should, keeping its place. */
  async #apply(
    reason: "attach" | "focus" | "menu" | "selection" | "reload" | "removed" | "system" | "updated",
    force = false,
  ): Promise<void> {
    const window = this.#window;
    if (!window || this.#disposed) return;
    const attached = this.#attached;
    await this.#loaded;
    if (this.#disposed || this.#attached !== attached || this.#window !== window) return;
    const desired = this.#desired();
    const url = window.url();
    const origin = desktopUrlOrigin(url);
    // What the window is loading or currently shows: the pending target takes precedence over
    // the still-committed URL so switching away from a pending custom load supersedes it.
    let showing: WindowTarget | null;
    if (this.#pending !== null) {
      showing = this.#pending.target;
    } else if (origin === desktopAppOrigin) {
      showing = this.#served === null ? { kind: "standard" } : null;
    } else if (this.#served && origin === desktopHomeUiOrigin(this.#served.home)) {
      showing = { kind: "home", home: this.#served.home, buildId: this.#served.build.buildId };
    } else if (
      isHomeUiUrl(url) ||
      url === emptyPage ||
      (url === "" && this.#entryGeneration !== null)
    ) {
      showing = null;
    } else {
      return;
    }
    const target: WindowTarget = desired
      ? { kind: "home", home: desired.deploymentId, buildId: desired.buildId }
      : { kind: "standard" };
    if (!force && showing !== null && sameTarget(showing, target)) return;
    const generation = ++this.#loadGeneration;
    this.#log("desktop.home-ui.switch", {
      reason,
      to: target.kind === "home" ? target.buildId : "standard",
    });
    this.#serve(desired);
    const place = url === emptyPage || url === "" ? "/" : pathOf(url);
    const served = this.#served;
    await this.#load(
      window,
      `${served ? desktopHomeUiOrigin(served.home) : desktopAppOrigin}${place}`,
      generation,
      target,
    );
  }

  async #load(
    window: HomeUiWindow,
    url: string,
    generation: number,
    target: WindowTarget,
  ): Promise<void> {
    const served = this.#served;
    const homeUi = served !== null && desktopUrlOrigin(url) === desktopHomeUiOrigin(served.home);
    const documentBefore = this.#documentId;
    this.#pending = { generation, target };
    if (homeUi) this.#awaitBoot(desktopHomeUiOrigin(served.home), served.build);
    try {
      await window.load(url);
      if (
        !this.#disposed &&
        generation === this.#loadGeneration &&
        this.#documentId === documentBefore
      ) {
        this.committed(url);
      }
    } catch (error) {
      // A superseded load (e.g. Electron's ERR_ABORTED from a newer switch or reload) must
      // never fail a healthy build or clobber the newer attachment.
      if (this.#disposed || generation !== this.#loadGeneration) return;
      if (!homeUi) {
        await this.#standardFailed(window, error, generation);
        return;
      }
      const fallbackGeneration = ++this.#loadGeneration;
      this.#fail(served.build, error);
      this.#serve(null);
      this.#pending = { generation: fallbackGeneration, target: { kind: "standard" } };
      try {
        const fallbackBefore = this.#documentId;
        const fallbackUrl = `${desktopAppOrigin}${pathOf(url)}`;
        await window.load(fallbackUrl);
        if (
          !this.#disposed &&
          fallbackGeneration === this.#loadGeneration &&
          this.#documentId === fallbackBefore
        ) {
          this.committed(fallbackUrl);
        }
      } catch (fallback: unknown) {
        await this.#standardFailed(window, fallback, fallbackGeneration);
      } finally {
        if (this.#pending?.generation === fallbackGeneration) this.#pending = null;
      }
    } finally {
      if (this.#pending?.generation === generation) this.#pending = null;
    }
  }

  /** Opensteer's own UI did not load: the window keeps nothing of a Home's UI, and focus tries again. */
  async #standardFailed(window: HomeUiWindow, error: unknown, generation: number): Promise<void> {
    if (this.#disposed || generation !== this.#loadGeneration) return;
    this.#log("desktop.home-ui.standard-load-failed", fields(error));
    if (!isHomeUiUrl(window.url())) return;
    await window
      .load(emptyPage)
      .catch((cleared: unknown) => this.#log("desktop.home-ui.clear-failed", fields(cleared)));
  }

  #cancelBoot(): void {
    if (this.#booting) clearTimeout(this.#booting.timer);
    this.#booting = null;
  }

  /** A served build's document has `bootTimeoutMs` to start, or the window shows the stock UI. */
  #awaitBoot(origin: string, build: HomeUiCachedBuild): void {
    this.#cancelBoot();
    const timer = setTimeout(() => {
      if (this.#booting?.timer !== timer) return;
      this.#booting = null;
      if (this.#served?.build !== build) return;
      const generation = ++this.#loadGeneration;
      this.#fail(build, new Error("The Home's UI did not start."));
      this.#serve(null);
      const window = this.#window;
      if (!window) return;
      const current = window.url();
      if (current !== "" && current !== emptyPage && desktopUrlOrigin(current) !== origin) return;
      const place = current === "" || current === emptyPage ? "/" : pathOf(current);
      void this.#trackSwitch(
        this.#load(window, `${desktopAppOrigin}${place}`, generation, { kind: "standard" }),
      );
    }, this.#bootTimeoutMs);
    this.#booting = { origin, build, committedDocumentId: null, timer };
  }

  #trackSwitch(work: Promise<void>): Promise<void> {
    const settled = work.catch(() => undefined);
    this.#switching = this.#switching.then(() => settled);
    return work;
  }

  #fail(build: HomeUiCachedBuild | null, error: unknown): void {
    if (!build) return;
    this.#remember(build.deploymentId, build.buildId, "failed");
    if (this.#ready?.deploymentId === build.deploymentId && this.#ready.buildId === build.buildId)
      this.#ready = null;
    this.#log("desktop.home-ui.load-failed", { buildId: build.buildId, ...fields(error) });
  }

  #emit(): void {
    const state = this.state();
    for (const listener of this.#listeners) listener(state);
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
