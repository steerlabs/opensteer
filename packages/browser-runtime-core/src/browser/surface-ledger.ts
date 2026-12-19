import {
  browserHistoryMenuMaxEntries,
  classifyNavigationError,
  deriveBrowserSecurityState,
  type BrowserNavigationError,
  type BrowserTabHistory,
  type BrowserTabResidency,
} from "@opensteer/core";
import {
  browserFrameFits,
  defaultBrowserViewport,
  type CdpParameters,
} from "@opensteer/browser-core";
import {
  BrowserSurfaceIdSchema,
  browserPersonalTabUrlMaxLength,
  type BrowserDialog,
  type BrowserNavigationCommitted,
  type BrowserSurface,
  type BrowserSurfaceId,
  type BrowserTabRecord,
} from "@opensteer/protocol/browser";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { lastResortOnly } from "./page-ownership.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AsyncMutex } from "../async.js";
import { BrowserRuntimeError } from "../errors.js";
import {
  isBrowserPlacementRetry,
  type BrowserContext,
  type BrowserPage,
  type CdpSession,
  type NativeFaviconObserver,
  type PageGeometry,
  type Viewport,
} from "./backend.js";
import { TabLease } from "./tab-lease.js";
import { PageFavicon } from "./favicon.js";
import {
  PageOwnership,
  type PageEnd,
  type PageEndReason,
  type SleepBlocker,
} from "./page-ownership.js";
import { PageTitleReader } from "./page-title.js";
import { PageScriptTargets, type ScriptTarget } from "./script-targets.js";

/** How long Chromium lets one person input open a popup. */
const userActivationLifespanMs = 5_000;
/** Inputs one page's timeline keeps, far more than a person can make in its window. */
const inputTimelineLimit = 1_024;

export type SurfaceLedgerEvent =
  | BrowserNavigationCommitted
  | {
      change: "closed" | "created" | "updated";
      closure?: "page" | "teardown";
      surface: BrowserSurface;
      type: "changed";
    }
  | { surfaces: BrowserSurface[]; type: "snapshot" }
  /** The viewer whose own input opened this popup; see `recordViewerInput`. */
  | {
      consumerToken: string;
      openerId: BrowserSurfaceId | null;
      surfaceId: BrowserSurfaceId;
      type: "popup";
    }
  /** A size that waited for a page's dialog reached it once the dialog closed. */
  | { surfaceId: BrowserSurfaceId; type: "resized" }
  /** A page's JavaScript dialog opened or closed. */
  | { surfaceId: BrowserSurfaceId; type: "dialog" }
  | {
      surfaceId: BrowserSurfaceId;
      type: "geometry";
      geometry: PageGeometry;
      geometryRevision: number;
      sizeHolder: string | null;
    }
  | { type: "closed" }
  | {
      type: "dialog-event";
      targetId: string;
      method: "Page.javascriptDialogOpening" | "Page.javascriptDialogClosed";
      parameters: CdpParameters;
    };

export interface SurfaceBinding {
  cdp: CdpSession;
  /** The native materialization this binding reaches; a wake makes another. */
  incarnation: string;
  page: BrowserPage;
  surface: BrowserSurface;
  targetId: string;
}

interface SurfaceLedgerOptions {
  navigationVersion?: 1 | undefined;
  beforeResize?: (surfaceId: BrowserSurfaceId) => Promise<void>;
  /**
   * Makes a page this ledger registers reachable by the session's agents. It
   * runs before the page is announced; throwing refuses the page.
   */
  claimTarget?: (
    targetId: string,
    openerId?: string,
    /**
     * Only for this ledger's own wake of a tab it put to sleep, from its own record: the slept
     * target, and whether the tab itself woke (not a fresh page opened at its address).
     */
    woke?: { readonly from: string; readonly itself: boolean },
  ) => string | undefined | void;
  /** Makes a popup of one of the session's pages reachable as it is created, until `onEnd`. */
  claimPopup?: (targetId: string, openerId: string, onEnd: () => void) => void;
  /** `asleep`: the ledger put the tab to sleep; its target ends, the tab does not. */
  releaseTarget?: (targetId: string, asleep?: boolean) => void;
  /** The size the session starts at, until the person's view gives it one. */
  initialViewport?: Viewport;
  rootPages?: readonly BrowserPage[];
  initialSurfaceId?: BrowserSurfaceId;
  creationOrigin?: "agent" | "person";
  /** The runtime's page owner; a ledger made alone owns its pages itself. */
  pages?: PageOwnership;
  /** The Browser Session whose pages these are. */
  sessionId?: string;
}

export interface PageSize {
  readonly height: number;
  readonly width: number;
}

/** A viewer's choice of layout for one page, underneath any agent override. */
export interface PersonViewport extends PageSize {
  readonly mobile?: true;
}

interface NavigationBinding {
  url: string;
  documentId: string;
  sequence: number;
  sameDocument: boolean;
  /** Undefined while awaiting the reply; null for a same-document navigation. */
  loaderId: string | null | undefined;
}

interface NavigationCommit {
  documentId: string;
  url: string;
  sequence: number;
  loaderId: string | null;
}

export interface TabRecord {
  documentId: string;
  geometryRevision: number;
  order: number;
  openerId: BrowserSurfaceId | null;
  /** Sequence number of the latest agent command sent to this page. */
  agentSequence: number;
  /**
   * The agent's latest complete device-metrics request, until it clears it or
   * the person fits the page. A later request replaces it whole.
   */
  agentMetrics: CdpParameters | null;
  /** Other pages' snapshots must not expose initialization before size or dialog ownership. */
  announced: boolean;
  /** The page's site icon as a data URL, while it names one that loads. */
  favicon: string | null;
  id: BrowserSurfaceId;
  /** The person's size for this page: where they read it, like a window's size. */
  ordinary: PersonViewport;
  sizeHolder: string | null;
  /** The latest time the person's view changed this page's size. */
  pageResize?: BrowserPageResize;
  /** Sequence number of `pageResize`; 0 while the person has not resized it. */
  pageResizeSequence: number;
  /**
   * Orders this page's size writes. Each page has its own, so a write that
   * Chromium holds, as it holds any under a dialog, keeps no other page waiting.
   */
  readonly sizeLock: AsyncMutex;
  title: string;
  url: string;
  userActivity?: BrowserUserActivity;
  /** Sequence number of `userActivity`; 0 while the person has not acted here. */
  userActivitySequence: number;
  /** The viewer behind this page's latest person input, while it can still open a popup. */
  viewerInput: BrowserViewerInput | null;
  /**
   * When each recent input reached this page, and whose it was: a viewer's,
   * or null for an agent's command or input from no known viewer.
   */
  inputTimeline: {
    readonly at: number;
    readonly consumerToken: string | null;
    readonly native: boolean;
  }[];
  /** When the newest input dropped from the timeline arrived: nothing after it is missing. */
  inputTimelineFloor: number;
  popupInputSequence: number;
  readonly lease: TabLease;
  live: LivePage | null;
  lastTargetId: string;
  origin: "agent" | "person";
  creatorAttachmentId?: string;
  personUsed: boolean;
  agentActed: boolean;
  typed: boolean;
  usedAt: number;
  lastPolicyTouchAt?: number;
  unrestorable: boolean;
  restore: { url: string; engine: unknown | null; bytes: number } | null;
  /** V1: why the last sleep of this tab was refused, for the last resort to weigh. */
  lastRefusal?: SleepBlocker;
  /**
   * TS7: when the last wake opened this tab again at its address, so what it held is gone; the
   * person is told, as after a browser restart. Cleared when the tab next sleeps.
   */
  reopenedAt?: number;
  faviconHash?: string | null;
  faviconHashSource?: string | null;
  /**
   * Z4: a wake began and its page has not been seen to finish loading. Set when the wake begins,
   * before any caller can give up; ended by the tab's next finished load at its address (its
   * woken document, or one it navigated to since), a sleep, or the tab's close.
   */
  wakeLoad?: true;
}

export interface LivePage {
  /** This materialization's native page; a wake makes a new one. */
  readonly incarnation: string;
  commitSequence: number;
  pendingNavigations: Map<string, NavigationBinding>;
  recentCommits: Map<string, NavigationCommit>;
  navigation: { canGoBack: boolean; canGoForward: boolean; history?: BrowserTabHistory } | null;
  nativeAttempt: number;
  pendingUrl: string | null;
  progress: number | null;
  navigationError: BrowserNavigationError | null;
  navigationRevision: number;
  navigationFailed: boolean;
  navigationAttempt: number;
  committedUrl: string;
  /** What a failed navigation meant to reach; the document is Chromium's error page. */
  unreachableUrl: string | null;
  /** The committed document's loader, from its commit or the first title sample. */
  loaderId: string | null;
  titleReader: PageTitleReader | null;
  onSameDocumentNavigation: (parameters: unknown) => void;
  pageScale: number;
  onFrameNavigated: (parameters: unknown) => void;
  onFrameStartedLoading: (parameters: unknown) => void;
  onFrameStoppedLoading: (parameters: unknown) => void;
  /** The page's own document is loading; a frame inside it loading is not. */
  loading: boolean;
  /** The metrics Chromium has acknowledged; null until the starting size reaches it. */
  applied: CdpParameters | null;
  appliedGeometry: PageGeometry | null;
  stopObservingHumanInput: (() => void) | undefined;
  unbindGeometry: (() => void) | undefined;
  cdp: CdpSession;
  /**
   * The JavaScript dialog open on the page, kept from the moment it opens so
   * it can be shown and answered whenever the page is shown. Chromium answers
   * no size write to the page until it closes, so the person's size waits
   * here instead of in a queue. `answering` holds off a second answer.
   */
  dialog: (Omit<BrowserDialog, "surfaceId"> & { answering: boolean }) | null;
  faviconReader: PageFavicon | NativeFaviconObserver | null;
  scriptTargets: PageScriptTargets | null;
  stopNativeSurface: (() => void) | undefined;
  onDialogClosed: (parameters: unknown) => void;
  onDialogOpening: (parameters: unknown) => void;
  onMetadataChanged: () => void;
  page: BrowserPage;
  /**
   * Latest viewport write waiting for this page's size lock or dialog.
   */
  sizeWaiting: ViewportWrite | null;
  sizeApplying: ViewportWrite | null;
  sizeFlush: Promise<PageSizeWrite> | null;
  targetId: string;
  restoring: boolean;
}

type SurfaceRecord = TabRecord & { live: LivePage };

interface ViewportWrite {
  readonly beforeResize?: BeforePageResize | undefined;
  readonly fit: boolean;
  readonly follow: boolean;
  /** The resulting holder, including claims still waiting for the size lock. */
  holder: string | null;
  readonly size: PersonViewport | null;
  readonly followSize?: () => PersonViewport | null;
}

export interface BrowserViewerInput {
  readonly at: number;
  readonly consumerToken: string;
  readonly sequence: number;
  readonly native: boolean;
}

/** The person's latest action on one page. It never carries keys, text or dialog answers. */
export interface BrowserUserActivity {
  readonly at: string;
  readonly kind: "click" | "scroll" | "typing" | "navigation" | "dialog";
  readonly x?: number;
  readonly y?: number;
}

export interface BrowserTargetActivity extends BrowserUserActivity {
  /** The person acted after the latest agent command sent to this page. */
  readonly sinceLastAgentCommand: boolean;
}

/** The person's view resized one page to this size. */
export interface BrowserPageResize {
  /** The person fit the page to their view, which removed the size an agent set. */
  readonly agentSizeRemoved?: true;
  readonly at: string;
  readonly height: number;
  readonly width: number;
}

export interface BrowserTargetResize extends BrowserPageResize {
  /** The resize came after the latest agent command sent to this page. */
  readonly sinceLastAgentCommand: boolean;
}

/** What one size write did. */
export interface PageSizeWrite {
  readonly changed: boolean;
}

/**
 * Runs inside the size lock just before a write changes what a page shows,
 * and only then: a press held there is released before the page reflows.
 */
type BeforePageResize = () => Promise<void>;

const pageAppearanceTimeoutMs = 5_000;
/** How long a close or teardown waits on the engine before its page owner carries on alone. */
const pageCloseWaitMs = 2_000;
/**
 * How long an explicit tab close waits for the engine's confirmation before answering "still
 * closing". A heavy page can take seconds to unload. The Host gives an agent's browser request
 * 15 s (`agentRequestTimeoutMs` in apps/host/src/browser/browser-service.ts); this leaves room
 * for the close's own queueing and the tab's bounded cleanup after confirmation.
 */
const tabCloseWaitMs = 10_000;

/**
 * The pages of one Browser Session. Each page has the person's size, which
 * their view sets the way a window's size is set, and an agent may lay its
 * own device metrics over it. The first page and every page opened without a
 * size start at the size the last desktop view gave this session. A popup
 * starts at the size its opener shows. Nothing resizes a page except a write
 * that names it, and a write that changes nothing reaches no page.
 */
export class SurfaceLedger {
  private readonly navigationVersion: 1 | undefined;
  private nextOrder = 0;
  private inventorySealed = false;
  private inventoryVersion = 0;
  private legacyPersonUntil = 0;
  get closing(): boolean {
    return (
      this.closed ||
      this.tearingDown ||
      this.inventorySealed ||
      this.context.isConnected?.() === false
    );
  }
  get sealed(): boolean {
    return this.inventorySealed;
  }
  get inventoryRevision(): number {
    return this.inventoryVersion;
  }
  recordLegacyPersonActivity(targeted: boolean): void {
    this.legacyPersonUntil = targeted ? 0 : Date.now() + 15_000;
  }
  pageScaleOf(surfaceId: BrowserSurfaceId): number {
    return this.liveRecord(surfaceId)?.live.pageScale ?? 1;
  }
  /**
   * Hears where scripts aim events in one page's top frame, until the
   * returned stop. Installs the page's observer again if its install failed.
   */
  watchScriptTargets(
    surfaceId: BrowserSurfaceId,
    watcher: (target: ScriptTarget) => void,
  ): () => void {
    const live = this.liveRecord(surfaceId)?.live;
    if (!live) return () => undefined;
    if (live.page.nativeSurface?.watchScriptTargets)
      return live.page.nativeSurface.watchScriptTargets(watcher);
    return live.scriptTargets?.watch(watcher) ?? (() => undefined);
  }
  private discoveries = 0;
  private activeId: BrowserSurfaceId | null = null;
  private readonly adoptedTargetIds = new Set<string>();
  /** Popups of this session's pages, by target, until their own pages are registered. */
  private readonly popupTargetIds = new Set<string>();
  private stopPopups: (() => void) | undefined;
  private readonly releaseTarget: SurfaceLedgerOptions["releaseTarget"];
  private readonly claimTarget: SurfaceLedgerOptions["claimTarget"];
  private readonly claimPopup: SurfaceLedgerOptions["claimPopup"];
  private readonly beforeResize: SurfaceLedgerOptions["beforeResize"];
  private closed = false;
  private tearingDown = false;
  private creatingPage: Promise<void> | null = null;
  private readonly creationLock = new AsyncMutex();
  private readonly creationOrigin: "agent" | "person";
  private readonly initialSurfaceId: BrowserSurfaceId | undefined;
  private readonly context: BrowserContext;
  readonly pages: PageOwnership;
  private readonly session: string;
  /** The size the person's view last followed on any page here; new pages start at it. */
  private followedSize: PageSize;
  private readonly listeners = new Set<(event: SurfaceLedgerEvent) => void>();
  private readonly pageIds = new Map<BrowserPage, BrowserSurfaceId>();
  private readonly surfaceIdsByTarget = new Map<string, BrowserSurfaceId>();
  private readonly rootPages: readonly BrowserPage[] | null;
  private readonly records = new Map<BrowserSurfaceId, TabRecord>();
  private readonly registrations = new Map<BrowserPage, Promise<void>>();
  private readonly removals = new Map<BrowserSurfaceId, Promise<void>>();
  private readonly agentCommandListeners = new Set<(surfaceId: BrowserSurfaceId) => void>();
  onAgentCommand(listener: (surfaceId: BrowserSurfaceId) => void): () => void {
    this.agentCommandListeners.add(listener);
    return () => this.agentCommandListeners.delete(listener);
  }
  private sequence = 0;
  private started = false;
  private readonly viewportMutex = new AsyncMutex();
  private poolDrop: (() => void) | undefined;
  private readonly onPage = (page: BrowserPage) => {
    if (this.tearingDown) {
      if (this.pages.sessionOf(page) === this.session && !this.pageIds.has(page)) {
        this.poolDrop?.();
        this.pages.destroy(page, "session-ended");
      }
      return;
    }
    this.discoveries++;
    void this.registerDiscovered(page)
      .finally(() => {
        this.discoveries--;
      })
      .catch(() => undefined);
  };

  /**
   * A popup is its opener's session's from birth, so that session's agents keep it however late
   * its page arrives and whatever its opener does meanwhile.
   */
  private readonly onPopup = (targetId: string, openerId: string) => {
    if (this.closed || this.tearingDown) return;
    // A page this session is still taking in is its own already: it can open one as it loads.
    const ours =
      this.surfaceIdsByTarget.has(openerId) ||
      this.adoptedTargetIds.has(openerId) ||
      this.popupTargetIds.has(openerId);
    if (!ours) return;
    this.popupTargetIds.add(targetId);
    try {
      this.claimPopup?.(targetId, openerId, () => this.popupTargetIds.delete(targetId));
    } catch {
      // Registering its page claims it again, and refuses a page that may not be claimed.
    }
  };

  constructor(context: BrowserContext, options: SurfaceLedgerOptions = {}) {
    this.context = context;
    this.navigationVersion = options.navigationVersion;
    this.initialSurfaceId = options.initialSurfaceId;
    this.creationOrigin = options.creationOrigin ?? "person";
    this.claimTarget = options.claimTarget;
    this.claimPopup = options.claimPopup;
    this.releaseTarget = options.releaseTarget;
    this.beforeResize = options.beforeResize;
    this.pages = options.pages ?? new PageOwnership();
    this.session = options.sessionId ?? randomUUID();
    const initialViewport = options.initialViewport ?? {
      devicePixelRatio: 1,
      ...defaultBrowserViewport,
    };
    assertViewport(initialViewport);
    this.followedSize = {
      height: initialViewport.height,
      width: initialViewport.width,
    };
    this.rootPages = options.rootPages ? [...options.rootPages] : null;
  }

  async start(): Promise<void> {
    if (this.closed) throw new BrowserRuntimeError("conflict", "The surface ledger is closed.");
    if (this.started) return;
    this.started = true;
    this.pages.attachSession(this.context, this.session);
    this.context.onPage(this.onPage);
    this.stopPopups = this.context.onPopup(this.onPopup);
    const pages = this.rootPages ?? this.context.pages();
    for (const [index, page] of pages.entries())
      if (this.pages.claim(page, this.session))
        await this.register(
          page,
          false,
          undefined,
          index === 0 ? this.initialSurfaceId : undefined,
        );
    const initial = [...this.records.values()].findLast((record) => record.announced);
    if (initial) this.activeId = initial.id;
    this.emitSnapshot();
  }

  subscribe(listener: (event: SurfaceLedgerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private readonly policyListeners = new Set<() => void>();
  onPolicyChanged(listener: () => void): () => void {
    this.policyListeners.add(listener);
    return () => this.policyListeners.delete(listener);
  }
  private policyChanged(): void {
    for (const listener of this.policyListeners) listener();
  }
  policyRecords(): Iterable<TabRecord> {
    return this.records.values();
  }
  stateOf(id: BrowserSurfaceId): "live" | "suspended" | undefined {
    const record = this.records.get(id);
    return record ? surfaceState(record) : undefined;
  }
  faviconOf(id: BrowserSurfaceId): string | null {
    return this.records.get(id)?.favicon ?? null;
  }
  /** V7: the tab's wake in flight, for a viewer to be bound to the tab it wakes into. */
  waking(id: BrowserSurfaceId): Promise<void> | null {
    return this.records.get(id)?.lease.waking ?? null;
  }
  demand(id: BrowserSurfaceId): void {
    this.records.get(id)?.lease.demand();
  }
  use<T>(id: BrowserSurfaceId, operation: () => Promise<T>): Promise<T> {
    const record = this.records.get(id);
    if (!record)
      return Promise.reject(new BrowserRuntimeError("not_found", "The browser tab closed."));
    this.touch(id);
    return record.lease.use(operation).catch((error) => {
      if (error instanceof BrowserRuntimeError && error.reason === "target-suspended")
        throw new BrowserRuntimeError(
          "conflict",
          `Resume tab ${id} before using its new document.`,
          { reason: "target-suspended", retryable: true },
        );
      throw error;
    });
  }
  touch(id: BrowserSurfaceId, person = false): void {
    const record = this.records.get(id);
    if (!record) return;
    const now = Date.now();
    const becamePerson = person && !record.personUsed;
    const notify = becamePerson || now - (record.lastPolicyTouchAt ?? 0) >= 1_000;
    record.usedAt = now;
    if (person) record.personUsed = true;
    if (notify) {
      record.lastPolicyTouchAt = now;
      this.policyChanged();
    }
  }
  markPersonUsed(id: BrowserSurfaceId): void {
    const record = this.records.get(id);
    if (record && !record.personUsed) this.touch(id, true);
  }
  recordAgentInput(id: BrowserSurfaceId, typed = false): void {
    const record = this.records.get(id);
    if (!record) return;
    record.agentActed = true;
    record.typed ||= typed;
    this.touch(id);
  }
  /** Native pages of this session with no live tab, closing ones included: they still use the browser. */
  untabbedPages(): number {
    return this.pages.untabbed(this.session);
  }
  releaseRestore(record: TabRecord): void {
    if (!record.restore || record.restore.engine == null) return;
    const engine = record.restore.engine;
    record.restore.engine = null;
    record.restore.bytes = 0;
    // It can no longer wake as itself: its place in any lineage ends (run 12).
    if (!record.live) this.releaseTarget?.(record.lastTargetId);
    void Promise.resolve(this.context.releaseRestore?.(engine)).catch(() => undefined);
  }
  /** The sleeper's reason for skipping a due page, or null when nothing blocks it. */
  noteSleepBlocker(id: BrowserSurfaceId, reason: SleepBlocker | null): void {
    const page = this.records.get(id)?.live?.page;
    if (page) this.pages.noteSleepBlocker(page, reason);
  }
  /**
   * Everything before the destroy request can still be cancelled and leaves
   * the page in service. The request itself is irreversible: the tab sleeps
   * at once and its page is owned as closing until the engine confirms it,
   * so nothing typed into a page being destroyed can be lost by surprise.
   */
  async sleep(
    id: BrowserSurfaceId,
    blocked: (record: TabRecord) => SleepBlocker | null,
    /** V1: the out-of-memory last resort, where a last-resort protection gives way. */
    options: { readonly lastResort?: boolean } = {},
  ): Promise<boolean> {
    const record = this.liveRecord(id);
    if (!record) {
      this.pages.noteSleepRefusal(null, "closed");
      return false;
    }
    const live = record.live;
    const refused = (reason: SleepBlocker) => {
      this.pages.noteSleepRefusal(live.page, reason);
      record.lastRefusal = reason;
      return false;
    };
    // V1: a page's own protection, as this sleep weighs it (a last-resort one gives way only to
    // the last resort).
    const holds = (reason: SleepBlocker | null) =>
      reason && !(options.lastResort && lastResortOnly(reason)) ? reason : null;
    let thaw: (() => Promise<void>) | undefined;
    if (this.closing) return refused("closing");
    // Desktop owns the live page even when its relay session has no viewers.
    if (live.page.localTab) return refused("native");
    const precheck = blocked(record);
    if (precheck) return refused(precheck);
    if (!record.lease.beginSleep()) return refused("operation");
    const documentId = record.documentId;
    let stage: "protection" | "capture" = "protection";
    let slept = false;
    let captured = false;
    try {
      const protection = holds(await this.engineProtection(record));
      if (protection) return refused(protection);
      stage = "capture";
      const engine = await withTimeout(
        live.page.captureRestore ? live.page.captureRestore() : Promise.resolve(null),
        2_000,
        { timeoutError: () => new Error("Tab capture timed out.") },
      );
      captured = true;
      if (
        live.page.captureRestore &&
        engine === null &&
        record.live === live &&
        record.documentId === documentId
      )
        record.unrestorable = true;
      // V1: decided on a page that can no longer change: frozen first, then every protection is
      // read again on it; a sleep that does not go ahead thaws it.
      thaw = await withTimeout(live.page.freeze?.() ?? Promise.resolve(undefined), 2_000, {
        timeoutError: () => new Error("Tab freeze timed out."),
      });
      stage = "protection";
      const finalProtection = holds(await this.engineProtection(record));
      const late = record.lease.demanded
        ? "demanded"
        : record.lease.state !== "sleeping"
          ? "operation"
          : this.closing
            ? "closing"
            : this.records.get(id) !== record || record.live !== live
              ? "closed"
              : record.documentId !== documentId
                ? "document-changed"
                : (blocked(record) ??
                  finalProtection ??
                  (record.unrestorable ? "unrestorable" : null));
      if (late) {
        await thaw?.().catch(() => undefined);
        return refused(late);
      }
      delete record.lastRefusal;
      this.pages.noteSleepRefusal(live.page, null);
      record.restore = {
        url: record.url,
        engine,
        bytes: engine == null ? 0 : Buffer.byteLength(JSON.stringify(engine)),
      };
      delete record.reopenedAt;
      delete record.wakeLoad;
      // Only a tab that can wake as itself keeps its place in a lineage (run 12); without the
      // helper a sleep closes the tab, and its closed target is kept nowhere (finding 10).
      this.detachLive(record, engine != null && live.page.sleepsAsItself?.() !== false);
      record.lease.endSleep(true);
      this.pages.destroy(live.page, "slept");
      this.emit({ type: "changed", change: "updated", surface: this.toSurface(record) });
      slept = true;
    } catch {
      // Only a capture that failed leaves the tab unrestorable; a freeze or a protection read
      // that timed out is this pass's refusal, and the next pass tries again.
      if (
        stage === "capture" &&
        !captured &&
        record.live === live &&
        record.documentId === documentId
      ) {
        record.unrestorable = true;
        if (record.restore) record.restore = { url: record.url, engine: null, bytes: 0 };
      }
      await thaw?.().catch(() => undefined);
      return refused(`${stage}-failed`);
    } finally {
      if (record.lease.state === "sleeping") record.lease.endSleep(false);
    }
    // The tab already sleeps and nothing is held: the caller learns the page is gone, or, past
    // the bound, that it is still closing, and only then counts what the sleep freed.
    if (slept) await this.pages.confirmed(live.page, pageCloseWaitMs);
    return slept;
  }
  private async engineProtection(record: TabRecord): Promise<SleepBlocker | null> {
    return withTimeout(this.readEngineProtection(record), 2_000, {
      timeoutError: () => new Error("Tab protection read timed out."),
    });
  }
  private async readEngineProtection(record: TabRecord): Promise<SleepBlocker | null> {
    if (!record.live) return "closed";
    if (await record.live.page.hasOpenerAccess?.()) return "opener";
    for (const other of this.records.values()) {
      if (!other.live || !other.openerId || !this.records.get(other.openerId)?.live) continue;
      if (other.id !== record.id && other.openerId !== record.id) continue;
      if (other.live.page.hasOpenerAccess ? await other.live.page.hasOpenerAccess() : true)
        return "opener";
    }
    return (await record.live.page.keepAwake?.()) ?? null;
  }
  async wake(id: BrowserSurfaceId): Promise<SurfaceBinding> {
    const record = this.records.get(id);
    if (!record) throw new BrowserRuntimeError("not_found", "The browser tab closed.");
    if (!record.live && (record.lease.state === "suspended" || record.lease.state === "sleeping"))
      record.wakeLoad = true;
    await record.lease.resume(
      async () => {
        // No new page while an earlier one may live; asking again drives its cleanup.
        if (!(await this.pages.tabSettled(this.session, id, "wake-failed", pageCloseWaitMs)))
          throw stillClosing();
        return this.creationLock.run(async () => {
          if (this.records.get(id) !== record || record.lease.state === "closing")
            throw new BrowserRuntimeError("not_found", "The browser tab closed.");
          const restore = record.restore;
          if (!restore || this.closing)
            throw new BrowserRuntimeError("not_found", "The browser session closed.");
          await withTimeout(Promise.resolve(this.creatingPage), 18_000, {
            timeoutError: () =>
              new BrowserRuntimeError("conflict", "Resuming this tab timed out.", {
                retryable: true,
              }),
          });
          const created = Promise.withResolvers<void>();
          this.creatingPage = created.promise;
          let page: BrowserPage | undefined;
          const creation = this.pages.create(this.session, id, "wake-failed", (own, signal) =>
            this.context.createPage({
              ...(restore.engine === null ? {} : { restore: restore.engine }),
              own,
              signal,
            }),
          );
          try {
            page = await withTimeout(creation.page, 18_000, {
              timeoutError: () =>
                new BrowserRuntimeError("conflict", "Resuming this tab timed out.", {
                  retryable: true,
                }),
            });
            await withTimeout(this.registerOnce(page, false, undefined, id, record), 18_000, {
              timeoutError: () =>
                new BrowserRuntimeError("conflict", "Resuming this tab timed out.", {
                  retryable: true,
                }),
            });
            if (this.records.get(id) !== record || this.closing)
              throw new BrowserRuntimeError("not_found", "The browser tab closed.");
            if ((restore.engine === null || page.openedFresh) && isLive(record)) {
              record.reopenedAt = Date.now();
              const navigation = this.navigateLive(record, restore.url).catch(() => undefined);
              // Chromium acknowledges Page.navigate at the response, before the document
              // finishes loading. Give it a chance to start the replacement document, but
              // keep Stop and address changes available even on a stalled connection.
              if (!record.live.page.nativeSurface) {
                await withTimeout(navigation, 250, {
                  timeoutError: () => new Error("The wake navigation is still pending."),
                }).catch(() => undefined);
              }
            }
            if (this.records.get(id) !== record || !record.live)
              throw new BrowserRuntimeError("not_found", "The browser tab closed.");
            record.restore = null;
            record.usedAt = Date.now();
          } catch (error) {
            // The tab lets go first, so the failed page's confirmation finds no binding.
            if (isLive(record)) this.detachLive(record);
            else this.releaseTarget?.(record.lastTargetId);
            creation.abandon();
            if (record.restore) {
              const stale = record.restore.engine;
              record.restore.engine = null;
              record.restore.bytes = 0;
              if (stale != null) {
                void Promise.resolve(this.context.releaseRestore?.(stale)).catch(() => undefined);
              }
            }
            if (error instanceof BrowserRuntimeError) throw error;
            throw new BrowserRuntimeError(
              "conflict",
              "Resuming this tab failed. Retry to reopen its address.",
              { cause: error, retryable: true },
            );
          } finally {
            this.creatingPage = null;
            created.resolve();
          }
        });
      },
      () => {
        // V2: announced once the lease is live, inside the one resume every caller waits on: the
        // announcement says live, and each caller returns after it.
        const woke = this.binding(id);
        if (woke) this.emit({ type: "changed", change: "updated", surface: woke.surface });
      },
    );
    const binding = this.binding(id);
    if (!binding || record.lease.state === "closing")
      throw new BrowserRuntimeError("not_found", "The browser tab closed.");
    return binding;
  }

  /**
   * TS11: true once the tab's own document has loaded (its main frame is not loading, no
   * navigation is pending, and the document is complete at an address other than the blank one a
   * new page starts at); false past `boundMs`. A tab that closes meanwhile throws.
   */
  async documentLoaded(
    id: BrowserSurfaceId,
    boundMs: number,
    signal?: AbortSignal,
  ): Promise<"loaded" | "loading" | "asleep"> {
    const deadline = Date.now() + boundMs;
    while (Date.now() < deadline) {
      // V3: the wait ends with the operation it was started for.
      if (signal?.aborted)
        throw new BrowserRuntimeError("conflict", "The browser command was cancelled.", {
          reason: "browser-command-cancelled",
        });
      const record = this.records.get(id);
      if (!record || record.lease.state === "closing")
        throw new BrowserRuntimeError("not_found", "The browser tab closed.");
      const live = record.live;
      // V3: a tab that went back to sleep is not waited for: it is said at once.
      if (!live && (record.lease.state === "suspended" || record.lease.state === "sleeping"))
        return "asleep";
      // A page showing a dialog is a running document, and its scripts wait on the answer: it
      // cannot say its ready state until the dialog closes, and the agent must see it to answer.
      if (live?.dialog) return "loaded";
      if (live && !live.loading && live.pendingNavigations.size === 0) {
        const read = (await withTimeout(
          live.cdp.send("Runtime.evaluate", {
            expression: "[document.readyState, location.href]",
            returnByValue: true,
          }),
          // Never past the wait's own deadline or its operation's end.
          Math.max(1, Math.min(1_000, deadline - Date.now())),
          {
            ...(signal ? { signal } : {}),
            timeoutError: () => new Error("The page did not answer in time."),
          },
        ).catch(() => null)) as { result?: { value?: unknown } } | null;
        const [readyState, href] = Array.isArray(read?.result?.value) ? read.result.value : [];
        if (
          readyState === "complete" &&
          (href !== "about:blank" || record.url === "about:blank") &&
          record.live === live
        ) {
          delete record.wakeLoad;
          return "loaded";
        }
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
    return "loading";
  }

  /**
   * The tab lets go of its live page now: no lookup, operation or event
   * reaches it again. Native cleanup of the page is its owner's.
   */
  private detachLive(record: SurfaceRecord, asleep = false): void {
    const live = record.live;
    this.pageIds.delete(live.page);
    if (asleep) this.releaseTarget?.(live.targetId, true);
    else this.releaseTarget?.(live.targetId);
    (record as TabRecord).live = null;
    void this.disposeLive(live).catch(() => undefined);
  }

  get activeSurfaceId(): BrowserSurfaceId | null {
    return this.activeId;
  }
  toRecord(id: BrowserSurfaceId): BrowserTabRecord | undefined {
    const record = this.records.get(id);
    if (!record?.announced) return undefined;
    const url = record.url;
    let icon: string | null = null;
    if (record.favicon) {
      if (record.faviconHashSource !== record.favicon) {
        record.faviconHashSource = record.favicon;
        record.faviconHash = createHash("sha256").update(record.favicon).digest("base64url");
      }
      icon = record.faviconHash ?? null;
    } else if (record.faviconHashSource !== null) {
      record.faviconHashSource = null;
      record.faviconHash = null;
    }
    return {
      id,
      state: surfaceState(record),
      title: record.title.slice(0, 256),
      url: url.length <= browserPersonalTabUrlMaxLength ? url : "opensteer:unavailable-url",
      icon,
      order: record.order,
      openerId: record.openerId,
      ...(record.creatorAttachmentId ? { creatorAttachmentId: record.creatorAttachmentId } : {}),
      documentId: record.documentId,
      geometryRevision: record.geometryRevision,
      loading: record.live?.loading ?? false,
      navigationFailed: record.live?.navigationFailed ?? false,
      ...navigationFields(record),
      canGoBack: record.live?.navigation?.canGoBack ?? false,
      canGoForward: record.live?.navigation?.canGoForward ?? false,
      sizedByAgent: record.agentMetrics !== null,
      mobileViewport: mobileViewport(record),
      sizeHolder: record.sizeHolder,
      ...(record.reopenedAt ? { reopenedAt: record.reopenedAt } : {}),
    };
  }

  /** Correlates only this Page.navigate with the document Chromium says it produced. */
  async navigate(surfaceId: BrowserSurfaceId, url: string, navigationId?: string) {
    const record = this.liveRecord(surfaceId);
    if (!record)
      return this.use(surfaceId, async () => {
        throw new BrowserRuntimeError("not_found", "The browser page closed.");
      });
    return this.use(surfaceId, () => this.navigateLive(record, url, navigationId));
  }
  private async navigateLive(record: SurfaceRecord, url: string, navigationId?: string) {
    const surfaceId = record.id;
    const live = record.live;
    const attempt = ++live.navigationAttempt;
    const sequence = live.commitSequence;
    const current = () =>
      this.records.get(surfaceId) === record &&
      record.live === live &&
      attempt === live.navigationAttempt &&
      sequence === live.commitSequence;
    if (!live.page.nativeSurface) {
      live.pendingUrl = attemptedAddress(url);
      this.navigationChanged(record);
    }
    const pending: NavigationBinding | undefined = navigationId
      ? {
          url,
          documentId: record.documentId,
          sequence: record.live.commitSequence,
          sameDocument: url.split("#", 1)[0] === record.live.committedUrl.split("#", 1)[0],
          loaderId: undefined,
        }
      : undefined;
    if (pending && navigationId) {
      record.live.pendingNavigations.set(navigationId, pending);
      if (record.live.pendingNavigations.size > 32)
        record.live.pendingNavigations.delete(record.live.pendingNavigations.keys().next().value!);
    }
    try {
      const native = record.live.page.nativeSurface;
      const result = native
        ? await native.navigate(url)
        : z
            .object({
              frameId: z.string().optional(),
              loaderId: z.string().optional(),
              errorText: z.string().optional(),
              isDownload: z.boolean().optional(),
            })
            .parse((await record.live.cdp.send("Page.navigate", { url })) ?? {});
      // Native commits, failures and cancellations are authoritative. The load
      // promise can settle much later, even after this incarnation went to sleep.
      if (!native && current() && (result.errorText || result.isDownload)) {
        this.navigationRejected(record, url, result.errorText);
      }
      if (
        record.live !== live ||
        !pending ||
        !navigationId ||
        live.pendingNavigations.get(navigationId) !== pending
      )
        return result;
      if (
        this.records.get(surfaceId) !== record ||
        result.errorText ||
        result.isDownload ||
        (!result.loaderId && (!("frameId" in result && result.frameId) || !pending.sameDocument))
      ) {
        record.live.pendingNavigations.delete(navigationId);
        return result;
      }
      pending.loaderId = result.loaderId || null;
      this.matchNavigation(record, navigationId, pending);
      return result;
    } catch (error) {
      if (navigationId) live.pendingNavigations.delete(navigationId);
      if (current()) {
        const code =
          error && typeof error === "object" && "code" in error
            ? String(error.code)
            : String(error);
        this.navigationRejected(record, url, code);
      }
      throw error;
    }
  }

  private navigationRejected(record: SurfaceRecord, url: string, code?: string): void {
    const live = record.live;
    live.pendingUrl = null;
    live.progress = null;
    live.loading = false;
    if (code && code !== "-3" && !code.includes("ERR_ABORTED")) {
      live.navigationFailed = true;
      live.navigationError = classifyNavigationError({
        code,
        failedUrl: attemptedAddress(url) ?? "",
        platform: "chromium",
      });
    }
    this.navigationChanged(record);
  }

  private navigationChanged(record: SurfaceRecord): void {
    if (
      record.announced &&
      record.lease.state !== "resuming" &&
      this.records.get(record.id) === record
    )
      this.emit({ change: "updated", surface: this.toSurface(record), type: "changed" });
  }

  async goToHistory(surfaceId: BrowserSurfaceId, index: number): Promise<void> {
    const record = this.liveRecord(surfaceId);
    if (!record) throw new BrowserRuntimeError("not_found", "The browser page closed.");
    const { page, cdp } = record.live;
    if (page.nativeSurface) {
      if (await page.nativeSurface.goToHistory(index)) return;
    } else {
      const history = await cdp.send<{ entries?: Array<{ id?: number }> }>(
        "Page.getNavigationHistory",
      );
      const entryId = history.entries?.[index]?.id;
      if (Number.isInteger(entryId)) {
        await cdp.send("Page.navigateToHistoryEntry", { entryId });
        return;
      }
    }
    throw new BrowserRuntimeError("conflict", "There is no browser history entry at that index.");
  }

  private matchNavigation(
    record: SurfaceRecord,
    navigationId: string,
    pending: NavigationBinding,
  ): void {
    if (pending.loaderId === undefined) return;
    const matched =
      pending.loaderId === null
        ? [...record.live.recentCommits.entries()].find(
            ([, commit]) =>
              commit.loaderId === null &&
              commit.sequence > pending.sequence &&
              commit.documentId === pending.documentId &&
              commit.url === pending.url,
          )
        : record.live.recentCommits.has(pending.loaderId)
          ? ([pending.loaderId, record.live.recentCommits.get(pending.loaderId)!] as const)
          : undefined;
    if (!matched) return;
    const [key, commit] = matched;
    if (commit.sequence <= pending.sequence) return;
    record.live.recentCommits.delete(key);
    record.live.pendingNavigations.delete(navigationId);
    this.emit({
      type: "navigation.committed",
      navigationId,
      surfaceId: record.id,
      documentId: commit.documentId,
      url: commit.url,
    });
  }

  private navigationCommitted(record: SurfaceRecord, loaderId: string | null): void {
    const sequence = ++record.live.commitSequence;
    record.live.recentCommits.set(loaderId ?? `same-document:${sequence}`, {
      documentId: record.documentId,
      url: record.live.committedUrl,
      sequence,
      loaderId,
    });
    if (record.live.recentCommits.size > 32)
      record.live.recentCommits.delete(record.live.recentCommits.keys().next().value!);
    for (const [navigationId, pending] of record.live.pendingNavigations)
      this.matchNavigation(record, navigationId, pending);
  }

  snapshot(): BrowserSurface[] {
    return [...this.records.values()]
      .filter((record) => record.announced)
      .map((record) => this.toSurface(record));
  }

  /**
   * The person's view of one page is this size, like a window's: the page
   * takes it unless an agent laid its own size over it, which stays, and
   * returns to this size once the agent clears it.
   */
  followViewport(
    surfaceId: BrowserSurfaceId,
    holder: string | null,
    size: PersonViewport | (() => PersonViewport | null),
    beforeResize?: BeforePageResize,
  ): Promise<PageSizeWrite> {
    if (typeof size !== "function") assertPageSize(size);
    return this.personWrite(surfaceId, holder, size, false, beforeResize);
  }

  /**
   * The person fits one page to their view: it takes this size and loses any
   * size an agent laid over it.
   */
  fitViewport(
    surfaceId: BrowserSurfaceId,
    size: PersonViewport,
    beforeResize?: BeforePageResize,
  ): Promise<PageSizeWrite> {
    return this.claimViewport(surfaceId, null, size, beforeResize);
  }

  claimViewport(
    surfaceId: BrowserSurfaceId,
    holder: string | null,
    size: PersonViewport,
    beforeResize?: BeforePageResize,
  ): Promise<PageSizeWrite> {
    assertPageSize(size);
    return this.personWrite(surfaceId, holder, size, true, beforeResize);
  }

  releaseViewportHolder(holder: string, surfaceId?: BrowserSurfaceId): void {
    if (surfaceId !== undefined) {
      const record = this.records.get(surfaceId);
      if (record) this.replaceViewportHolder(record, holder, null);
    } else {
      for (const record of this.records.values()) this.replaceViewportHolder(record, holder, null);
    }
  }

  transferViewportHolder(surfaceId: BrowserSurfaceId, from: string, to: string): void {
    const record = this.records.get(surfaceId);
    if (record && from !== to) this.replaceViewportHolder(record, from, to);
  }

  private replaceViewportHolder(record: TabRecord, from: string, to: string | null): void {
    for (const write of [record.live?.sizeApplying, record.live?.sizeWaiting])
      if (write?.holder === from) write.holder = to;
    if (record.sizeHolder !== from) return;
    record.sizeHolder = to;
    this.publishSizeHolder(record);
  }

  /**
   * Lays an agent's device metrics over one of this session's pages. They go
   * through the page's own session,
   * not the agent's: an override belongs to the CDP session that set it, and
   * once that session detaches, as an agent's does after every Browser
   * Harness run, Chromium drops it at the page's next navigation. Each
   * request replaces the agent's last one whole, as in Chromium; a zero width
   * or height keeps following the person's size, and `null` clears the
   * agent's size. Null when the target is not one of this session's pages.
   */
  agentMetrics(
    targetId: string,
    metrics: CdpParameters | null,
    beforeResize?: BeforePageResize,
  ): Promise<PageSizeWrite | null> {
    if (metrics?.dontSetVisibleSize === true) {
      // Callers cannot independently control visible geometry. An engine may
      // derive this flag only while providing the complete capture surface.
      throw new BrowserRuntimeError(
        "bad_message",
        "dontSetVisibleSize is not supported: Opensteer shows the size a page is laid out at.",
      );
    }
    const found = this.recordForTarget(targetId);
    if (!found) return Promise.resolve(null);
    return this.use(found.id, () =>
      found.sizeLock.run(async () => {
        if (this.closed) throw new BrowserRuntimeError("conflict", "The surface ledger is closed.");
        const record = this.recordForTarget(targetId);
        if (record !== found) return null;
        if (record.live.dialog) {
          throw new BrowserRuntimeError(
            "conflict",
            "A JavaScript dialog is open on this page. Chromium changes its size only after the dialog is answered with Page.handleJavaScriptDialog.",
          );
        }
        const next = this.metricsFor(record, metrics);
        if (!metricsFit(next)) {
          throw new BrowserRuntimeError(
            "bad_message",
            "CDP device metrics exceed the bounded browser frame size.",
          );
        }
        const write = await this.applyMetrics(record, next, beforeResize, metrics);
        if (this.records.get(record.id) !== record) return write;
        const wasSized = record.agentMetrics !== null;
        record.agentMetrics = metrics;
        if (write.changed || wasSized !== (metrics !== null)) {
          this.emit({
            change: "updated",
            surface: this.toSurface(record),
            type: "changed",
          });
        }
        return write;
      }),
    );
  }

  /**
   * The size one page shows now, in CSS pixels: the whole viewport the stream
   * pictures, a scrollbar included. Null for a page that is gone.
   */
  viewportOf(surfaceId: BrowserSurfaceId): PageSize | null {
    const record = this.liveRecord(surfaceId);
    return record?.live?.applied ? metricsSize(record.live.applied) : null;
  }

  /** Keeps a page read and the operation using it atomic with ledger geometry writes. */
  withGeometry<T>(
    surfaceId: BrowserSurfaceId,
    operation: (cdp: CdpSession, geometry: PageGeometry | null) => Promise<T>,
  ): Promise<T> {
    return this.use(surfaceId, () => {
      const record = this.liveRecord(surfaceId);
      if (!record)
        throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
      const live = record.live;
      return record.sizeLock.run(async () => {
        if (
          this.closed ||
          this.records.get(surfaceId) !== record ||
          record.live !== live ||
          live.page.isClosed()
        )
          throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
        if (live.appliedGeometry === null && !live.dialog) {
          const write = await this.applyMetrics(
            record,
            this.metricsFor(record, record.agentMetrics),
            undefined,
          );
          if (
            this.closed ||
            this.records.get(surfaceId) !== record ||
            record.live !== live ||
            live.page.isClosed()
          )
            throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
          if (write.changed && record.announced)
            this.emit({ surfaceId: record.id, type: "resized" });
        }
        return operation(live.cdp, live.appliedGeometry);
      });
    });
  }

  /** A JavaScript dialog is open on one page, an answer under way included. */
  dialogOpen(surfaceId: BrowserSurfaceId): boolean {
    return (this.liveRecord(surfaceId)?.live.dialog ?? null) !== null;
  }

  /** The JavaScript dialog open on one page, if any, until it is answered. */
  /** Z4: whether a wake of this tab began and its page has not yet been seen to load. */
  wakeUnfinished(surfaceId: BrowserSurfaceId): boolean {
    return this.records.get(surfaceId)?.wakeLoad === true;
  }

  dialogOf(surfaceId: BrowserSurfaceId): BrowserDialog | null {
    const dialog = this.liveRecord(surfaceId)?.live.dialog;
    if (!dialog || dialog.answering) return null;
    return {
      id: dialog.id,
      message: dialog.message,
      surfaceId,
      type: dialog.type,
    };
  }

  /**
   * The person answers the dialog they were shown. An answer that comes late,
   * or twice, finds that dialog gone and reaches no other.
   */
  async answerDialog(
    dialogId: string,
    accept: boolean,
    promptText: string | undefined,
  ): Promise<BrowserSurfaceId> {
    const record = [...this.records.values()]
      .filter(isLive)
      .find((entry) => entry.live.dialog?.id === dialogId);
    const dialog = record?.live.dialog;
    if (!record || !dialog || dialog.answering) {
      throw new BrowserRuntimeError("conflict", "There is no active browser dialog.");
    }
    const surfaceId = record.id;
    dialog.answering = true;
    this.emit({ surfaceId, type: "dialog" });
    try {
      await this.use(surfaceId, () => {
        const native = record.live.page.nativeSurface;
        if (native) return native.handleDialog(accept, promptText);
        return record.live.cdp.send("Page.handleJavaScriptDialog", {
          accept,
          ...(promptText === undefined ? {} : { promptText }),
        });
      });
    } catch (error) {
      dialog.answering = false;
      this.emit({ surfaceId, type: "dialog" });
      throw error;
    }
    return surfaceId;
  }

  active(): SurfaceBinding | null {
    if (!this.activeId) return null;
    return this.binding(this.activeId);
  }

  async resolveTarget(targetId: string): Promise<boolean> {
    await this.settleTarget(targetId);
    return this.recordForTarget(targetId) !== undefined;
  }

  recordHumanActivity(
    surfaceId: BrowserSurfaceId,
    activity: Omit<BrowserUserActivity, "at">,
  ): void {
    const record = this.records.get(surfaceId);
    if (!record) return;
    record.personUsed = true;
    record.typed ||= activity.kind === "typing";
    this.touch(surfaceId, true);
    record.userActivity = { ...activity, at: new Date().toISOString() };
    record.userActivitySequence = ++this.sequence;
  }

  /**
   * Names the viewer behind the person input a page is receiving, before the
   * page can act on it. Null clears it: whoever gave that input is unknown.
   */
  recordViewerInput(
    surfaceId: BrowserSurfaceId,
    consumerToken: string | null | undefined,
    native = false,
  ): void {
    const record = this.records.get(surfaceId);
    if (!record) return;
    this.touch(surfaceId, true);
    const at = Date.now();
    record.viewerInput = consumerToken
      ? { at, consumerToken, sequence: ++this.sequence, native }
      : null;
    this.#recordInput(record, { at, consumerToken: consumerToken ?? null, native });
  }

  /**
   * The viewer whose input opened a popup from this page. Only the page that
   * took the input can answer, and one input opens one popup, as the
   * browser's own user activation does. Nothing separates an agent's timer
   * firing just after that input from the input itself; Chromium reports both
   * as a user gesture.
   */
  private takeViewerInput(record: SurfaceRecord | undefined): string | null {
    const input = record?.viewerInput;
    if (!record || !input || input.sequence <= record.popupInputSequence) return null;
    record.popupInputSequence = input.sequence;
    return input.sequence > record.agentSequence && Date.now() - input.at < userActivationLifespanMs
      ? input.consumerToken
      : null;
  }

  latestViewerInput(surfaceId: BrowserSurfaceId): BrowserViewerInput | null {
    const record = this.liveRecord(surfaceId);
    const input = record?.viewerInput;
    return record &&
      input &&
      input.sequence > record.agentSequence &&
      Date.now() - input.at < userActivationLifespanMs
      ? input
      : null;
  }

  /**
   * The viewer whose input a page acted on at `at` (its own clock, which is
   * this machine's): the latest input recorded at or before then, if a
   * viewer's and recent. Agent commands do not queue behind a viewer's input,
   * so one in that window could be what acted: then it is nobody's. An event
   * is judged by when it happened, never by when its report arrives.
   */
  viewerInputAt(
    surfaceId: BrowserSurfaceId,
    at: number,
  ): { readonly consumerToken: string; readonly native: boolean } | null {
    const since = at - userActivationLifespanMs;
    const record = this.records.get(surfaceId);
    // A window the timeline no longer covers could have held an agent's command.
    if (!record || record.inputTimelineFloor > since) return null;
    let input: TabRecord["inputTimeline"][number] | undefined;
    for (const entry of record.inputTimeline) {
      if (entry.at > at || entry.at <= since) continue;
      if (!entry.consumerToken) return null;
      input = entry;
    }
    return input?.consumerToken
      ? { consumerToken: input.consumerToken, native: input.native }
      : null;
  }

  #recordInput(record: TabRecord, entry: TabRecord["inputTimeline"][number]): void {
    const timeline = record.inputTimeline;
    timeline.push(entry);
    // Input older than any edit still being judged can go; past the cap, the
    // dropped input's time is kept so its window is refused, not trusted.
    while (
      timeline.length > inputTimelineLimit ||
      (timeline[0] && timeline[0].at < entry.at - 2 * userActivationLifespanMs)
    )
      record.inputTimelineFloor = timeline.shift()!.at;
  }

  recordAgentCommand(targetId: string): void {
    const record = this.recordForTarget(targetId);
    if (record) {
      this.touch(record.id);
      this.#recordInput(record, { at: Date.now(), consumerToken: null, native: false });
      record.agentSequence = ++this.sequence;
      for (const listener of this.agentCommandListeners) listener(record.id);
    }
  }

  targetActivity(targetId: string): BrowserTargetActivity | undefined {
    const record = this.recordForTarget(targetId);
    if (!record?.userActivity) return undefined;
    return {
      ...record.userActivity,
      sinceLastAgentCommand: record.userActivitySequence > record.agentSequence,
    };
  }

  /** The latest time the person's view resized one page, kept apart from their input. */
  targetResize(targetId: string): BrowserTargetResize | undefined {
    const record = this.recordForTarget(targetId);
    if (!record?.pageResize) return undefined;
    return {
      ...record.pageResize,
      sinceLastAgentCommand: record.pageResizeSequence > record.agentSequence,
    };
  }

  surfaceIdForTarget(targetId: string): BrowserSurfaceId | undefined {
    return this.surfaceIdsByTarget.get(targetId);
  }

  /**
   * Settles registration before an agent attaches, unless a dialog must be
   * answered first. Initial metrics hold the page's size lock either way,
   * so an agent's later size write cannot race behind the starting size.
   */
  async settleTarget(targetId: string): Promise<void> {
    const record = this.recordForTarget(targetId);
    if (record) {
      if (!record.live.dialog) await this.registrations.get(record.live.page);
      return;
    }
    const page = await this.pageForTarget(targetId);
    if (page) await this.registerDiscovered(page);
  }

  /**
   * Adds a target created through this session's scoped CDP router. The target
   * ID is authoritative because callers may only pass the result of a
   * successful, session-scoped Target.createTarget.
   */
  async adoptTarget(targetId: string, creatorAttachmentId?: string): Promise<boolean> {
    if (this.closed) throw new BrowserRuntimeError("conflict", "The surface ledger is closed.");
    if (this.recordForTarget(targetId)) {
      const record = this.recordForTarget(targetId)!;
      record.origin = "agent";
      if (creatorAttachmentId && !record.creatorAttachmentId) {
        record.creatorAttachmentId = creatorAttachmentId;
        if (record.announced)
          this.emit({ type: "changed", change: "updated", surface: this.toSurface(record) });
      }
      await this.settleTarget(targetId);
      return this.recordForTarget(targetId) !== undefined;
    }
    this.adoptedTargetIds.add(targetId);
    const page = await this.pageForTarget(targetId);
    if (!page || !this.pages.claim(page, this.session)) {
      this.adoptedTargetIds.delete(targetId);
      return false;
    }
    await this.register(page, false);
    if (!this.pageIds.has(page)) this.adoptedTargetIds.delete(targetId);
    return this.pageIds.has(page);
  }

  async retireUnadoptedTarget(targetId: string): Promise<void> {
    this.adoptedTargetIds.delete(targetId);
    const page = await this.pages.findTarget(targetId, this.session, pageAppearanceTimeoutMs);
    if (page) this.pages.destroy(page, "open-failed");
  }

  /** The full address of the document a page has committed, before any display bound. */
  committedUrl(surfaceId: BrowserSurfaceId): string | null {
    return (
      this.records.get(surfaceId)?.live?.committedUrl ?? this.records.get(surfaceId)?.url ?? null
    );
  }

  /** The live page a tab may be used through; none once its close has started. */
  binding(surfaceId: BrowserSurfaceId): SurfaceBinding | null {
    const record = this.liveRecord(surfaceId);
    if (!record || record.lease.state === "closing") return null;
    return {
      cdp: record.live.cdp,
      incarnation: record.live.incarnation,
      page: record.live.page,
      surface: this.toSurface(record),
      targetId: record.live.targetId,
    };
  }

  /** The geometry last applied to a page, with the revision pointer input and activity are measured against. */
  appliedGeometry(
    surfaceId: BrowserSurfaceId,
  ): { geometry: PageGeometry; geometryRevision: number; sizeHolder: string | null } | null {
    const record = this.liveRecord(surfaceId);
    if (!record?.live?.appliedGeometry) return null;
    return {
      geometry: record.live.appliedGeometry,
      geometryRevision: record.geometryRevision,
      sizeHolder: record.sizeHolder,
    };
  }

  async activate(surfaceId: BrowserSurfaceId): Promise<void> {
    if (!this.records.has(surfaceId)) {
      throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
    }
    if (this.activeId === surfaceId) return;
    this.activeId = surfaceId;
    this.emitSnapshot();
  }

  /**
   * Opens a fresh page for the person, or for an agent when `origin` says so,
   * selecting it unless `activate` is false. It starts at `viewport`, the size
   * of the place they will read it, or at the size their view last gave this
   * session without one.
   */
  async openSurface(
    options: {
      readonly signal?: AbortSignal;
      readonly viewport?: Viewport;
      readonly activate?: boolean;
      readonly surfaceId?: BrowserSurfaceId;
      readonly origin?: "agent" | "person";
    } = {},
  ): Promise<BrowserSurface> {
    return this.creationLock.run(() => this.openSurfaceOnce(options));
  }

  private async openSurfaceOnce(options: {
    readonly signal?: AbortSignal;
    readonly viewport?: Viewport;
    readonly activate?: boolean;
    readonly surfaceId?: BrowserSurfaceId;
    readonly origin?: "agent" | "person";
  }): Promise<BrowserSurface> {
    options.signal?.throwIfAborted();
    if (this.closed) throw new BrowserRuntimeError("conflict", "The surface ledger is closed.");
    if (options.surfaceId && this.records.has(options.surfaceId))
      return this.toSurface(this.liveRecord(options.surfaceId)!);
    if (options.viewport) assertViewport(options.viewport);
    // Discovery waits until the creator has assigned the requested identity.
    await withTimeout(Promise.resolve(this.creatingPage), 18_000, {
      ...(options.signal ? { signal: options.signal } : {}),
      timeoutError: () => new BrowserRuntimeError("conflict", "Opening this page timed out."),
    });
    options.signal?.throwIfAborted();
    let created: () => void = () => undefined;
    this.creatingPage = new Promise<void>((resolve) => {
      created = resolve;
    });
    let releaseCreation = () => {
      this.creatingPage = null;
      created();
      releaseCreation = () => undefined;
    };
    let page: BrowserPage;
    // Whatever page this creation yields is the session's; an abandoned one is ended.
    const creation = this.pages.create(
      this.session,
      options.surfaceId ?? null,
      "open-failed",
      (own, signal) => this.context.createPage({ own, signal, surfaceId: options.surfaceId }),
    );
    try {
      page = await withTimeout(creation.page, 18_000, {
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutError: () => new BrowserRuntimeError("conflict", "Opening this page timed out."),
      });
      const abort = () => creation.abandon();
      options.signal?.addEventListener("abort", abort, { once: true });
      try {
        await withTimeout(
          this.register(page, options.activate ?? true, options.viewport, options.surfaceId, {
            explicitOpen: true,
            onAdmitted: () => releaseCreation(),
          }),
          18_000,
          {
            ...(options.signal ? { signal: options.signal } : {}),
            timeoutError: () => new BrowserRuntimeError("conflict", "Opening this page timed out."),
          },
        );
        options.signal?.throwIfAborted();
      } finally {
        options.signal?.removeEventListener("abort", abort);
      }
    } catch (error) {
      creation.abandon();
      throw error;
    } finally {
      releaseCreation();
    }
    const id = this.pageIds.get(page);
    const record = id ? this.liveRecord(id) : undefined;
    if (!record) {
      creation.abandon();
      throw new BrowserRuntimeError("conflict", "The browser could not open a new tab.");
    }
    record.origin = options.origin ?? "person";
    this.touch(record.id, record.origin === "person");
    return this.toSurface(record);
  }

  recordPageScale(surfaceId: BrowserSurfaceId, scale: number): number {
    const record = this.liveRecord(surfaceId);
    if (!record) return 0;
    if (record.live.pageScale !== scale) {
      record.live.pageScale = scale;
      record.geometryRevision++;
      this.emit({ type: "changed", change: "updated", surface: this.toSurface(record) });
    }
    return record.geometryRevision;
  }

  sealLastSurface(surfaceId?: BrowserSurfaceId): boolean {
    if (
      this.inventorySealed ||
      this.records.size !== (surfaceId === undefined ? 0 : 1) ||
      (surfaceId !== undefined && !this.records.has(surfaceId)) ||
      this.discoveries > 0 ||
      this.registrations.size > 0
    )
      return false;
    this.inventorySealed = true;
    return true;
  }

  fenceDurableClose(surfaceId: BrowserSurfaceId): void {
    this.pages.retainTabClose(this.session, surfaceId);
    const record = this.records.get(surfaceId);
    if (!record) return;
    record.lease.close();
    this.releaseTarget?.(record.lastTargetId);
  }

  async closeDurableSurface(surfaceId: BrowserSurfaceId): Promise<void> {
    const record = this.records.get(surfaceId);
    this.fenceDurableClose(surfaceId);
    if (
      !(await this.pages.tabSettled(this.session, surfaceId, "host-closed", tabCloseWaitMs, true))
    )
      throw stillClosing("This tab is still closing.");
    if (record && !(await this.releaseSleepingRestore(record, tabCloseWaitMs)))
      throw stillClosing("This tab is still closing.");
    if (record) await this.remove(record);
  }

  /**
   * Closes one tab. The answer comes from the engine's confirmation, never
   * from the close call: confirmed within the bound, the tab is gone; not
   * yet, the tab stays listed and closing until it is, and its owner keeps
   * asking. Earlier incarnations the tab may still have are asked again too.
   */
  async closeSurface(
    surfaceId: BrowserSurfaceId,
    reason: PageEndReason = "host-closed",
  ): Promise<void> {
    const record = this.records.get(surfaceId);
    if (!record) throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
    if (reason === "person-closed" && record.live?.page.requestHumanClose) {
      // A closing lease cannot be unsealed. Keep the binding usable until
      // Chromium confirms the user did not cancel beforeunload.
      if (!(await record.live.page.requestHumanClose()))
        throw new BrowserRuntimeError("conflict", "The page was kept open.");
      if (this.records.get(surfaceId) !== record) return;
    }
    record.lease.close();
    // As a durable close: its place in any lineage ends now, not once the close is confirmed.
    this.releaseTarget?.(record.lastTargetId);
    const live = record.live;
    // The row stays listed until confirmation; no binding, lookup or attach reaches the page.
    for (const page of this.pages.tabPages(this.session, surfaceId))
      this.pages.destroy(page, reason);
    if (live && !(await this.pages.confirmed(live.page, tabCloseWaitMs)))
      throw stillClosing("This tab is still closing.");
    if (!(await this.releaseSleepingRestore(record, tabCloseWaitMs)))
      throw stillClosing("This tab is still closing.");
    await this.remove(record);
  }

  async refresh(surfaceId: BrowserSurfaceId): Promise<void> {
    const record = this.liveRecord(surfaceId);
    if (!record || record.live.page.isClosed() || record.live.restoring) return;
    const url = surfaceAddress(record);
    if (url !== record.url) {
      record.url = url;
      this.emit({
        change: "updated",
        surface: this.toSurface(record),
        type: "changed",
      });
    }
    record.live.faviconReader?.refresh(record.documentId, normalizeUrl(record.live.committedUrl));
    record.live.titleReader?.sample();
    await this.refreshNavigation(record);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.pages.detachSession(this.context, this.session);
    for (const record of this.records.values()) record.lease.close();
    this.emit({ type: "closed" });
    this.context.offPage(this.onPage);
    this.stopPopups?.();
    const registrations = [...this.registrations.values()];
    const removals = [...this.removals.values()];
    let records: TabRecord[] = [];
    await this.viewportMutex.run(async () => {
      records = [...this.records.values()];
      this.records.clear();
      this.pageIds.clear();
      this.surfaceIdsByTarget.clear();
      this.adoptedTargetIds.clear();
      this.popupTargetIds.clear();
      this.activeId = null;
    });
    await withTimeout(
      Promise.allSettled([
        ...registrations,
        ...removals,
        ...records.filter(isLive).map((record) => this.disposeLive(record.live)),
      ]),
      pageCloseWaitMs,
      { timeoutError: () => new Error("Session cleanup is still running.") },
    ).catch(() => undefined);
    this.listeners.clear();
    this.agentCommandListeners.clear();
  }

  private async releaseSleepingRestore(record: TabRecord, timeoutMs: number): Promise<boolean> {
    const engine = record.restore?.engine;
    if (engine == null) return true;
    const release = this.context.releaseRestore;
    if (!release) {
      if (record.restore) {
        record.restore.engine = null;
        record.restore.bytes = 0;
      }
      return true;
    }
    try {
      const outcome = await withTimeout(
        Promise.resolve(release.call(this.context, engine)),
        timeoutMs,
        { timeoutError: () => new Error("Restore cleanup is still running.") },
      );
      const released = outcome !== false;
      if (released && record.restore?.engine === engine) {
        record.restore.engine = null;
        record.restore.bytes = 0;
      }
      return released;
    } catch {
      return false;
    }
  }

  private async releaseSleepingRestores(
    records: readonly TabRecord[],
    confirm: boolean,
  ): Promise<boolean> {
    const pending = records.filter((record) => record.restore?.engine != null);
    if (pending.length === 0) return true;
    const results = await Promise.all(
      pending.map((record) => this.releaseSleepingRestore(record, pageCloseWaitMs)),
    );
    return confirm ? results.every(Boolean) : true;
  }

  /**
   * Ends every page this session holds, tabs and pages not yet admitted alike;
   * pages the engine has not confirmed by the bound stay owned and retried.
   */
  async closeOwnedPages(reason: PageEndReason = "session-ended", confirm = false): Promise<void> {
    this.tearingDown = true;
    const ended = withTimeout(this.pages.endSession(this.session, reason), pageCloseWaitMs, {
      timeoutError: () => new Error("Pages are still closing."),
    });
    const restores = this.releaseSleepingRestores([...this.records.values()], confirm);
    if (confirm) {
      const [_, confirmed, restoresConfirmed] = await Promise.all([
        ended,
        this.pages.endOtherPages(this.session, new Set(), pageCloseWaitMs, reason),
        restores,
      ]);
      if (!confirmed || !restoresConfirmed) throw new Error("Pages are still closing.");
    } else {
      await Promise.all([ended.catch(() => undefined), restores.catch(() => undefined)]);
    }
  }

  /** A pooled park keeps every page; a page this session opens meanwhile is ended and reported. */
  suspendForPool(onDrop: () => void): void {
    this.tearingDown = true;
    this.poolDrop = onDrop;
  }

  async suspendForRelayRestart(): Promise<void> {
    this.tearingDown = true;
    const records = [...this.records.values()];
    const keep = new Set(
      records
        .filter((record): record is SurfaceRecord => isLive(record) && record.origin === "person")
        .map((record) => record.live.page),
    );
    const agentRecords = records.filter((record) => record.origin === "agent");
    const [confirmed, restoresConfirmed] = await Promise.all([
      this.pages.endOtherPages(this.session, keep, pageCloseWaitMs),
      this.releaseSleepingRestores(agentRecords, true),
    ]);
    if (!confirmed || !restoresConfirmed) throw new Error("Agent pages are still closing.");
    // A copy: removing a record awaits, and records can be added meanwhile.
    for (const record of agentRecords) await this.remove(record);
  }

  resumeAfterRelayRestart(): string[] {
    this.tearingDown = false;
    this.poolDrop = undefined;
    return [...this.records.values()]
      .filter(isLive)
      .flatMap(({ live }) => (live.page.isClosed() ? [] : [live.targetId]));
  }

  private liveRecord(id: BrowserSurfaceId): SurfaceRecord | undefined {
    const record = this.records.get(id);
    return record && isLive(record) ? record : undefined;
  }

  private recordForTarget(targetId: string): SurfaceRecord | undefined {
    const id = this.surfaceIdsByTarget.get(targetId);
    return id ? this.liveRecord(id) : undefined;
  }

  /**
   * This session's page, or an unowned one such as a raw target it created,
   * for `targetId`. A page asked to end is never found, and one page's
   * metadata never delays the lookup of another. An engine can surface a
   * page a moment after CDP announced its target, so it is waited for, briefly.
   */
  private pageForTarget(targetId: string): Promise<BrowserPage | null> {
    if (this.closed) return Promise.resolve(null);
    return this.pages.findTarget(targetId, this.session, pageAppearanceTimeoutMs);
  }

  /** Registers a page the engine announced, if it is this session's: its popup, root or adopted target. */
  private async registerDiscovered(page: BrowserPage): Promise<void> {
    await this.creatingPage;
    if (!this.rootPages) this.pages.claim(page, this.session);
    else if (this.pages.sessionOf(page) === null) {
      // A raw target this session created arrives unowned until it is adopted, as does a popup
      // whose opener the engine can no longer name.
      const targetId = await page.targetId().catch(() => null);
      if (!targetId) return;
      if (!this.adoptedTargetIds.has(targetId) && !this.popupTargetIds.has(targetId)) return;
      if (!this.pages.claim(page, this.session)) this.adoptedTargetIds.delete(targetId);
    }
    if (this.pages.sessionOf(page) !== this.session) return;
    await this.register(page, false);
  }

  private async register(
    page: BrowserPage,
    makeActive: boolean,
    viewport?: Viewport,
    surfaceId?: BrowserSurfaceId,
    options?: { explicitOpen?: boolean; onAdmitted?: () => void },
  ): Promise<void> {
    const existing = this.registrations.get(page);
    if (existing || this.pageIds.has(page)) {
      options?.onAdmitted?.();
      await existing;
      // The engine announced the page and another path registered it first;
      // an explicit open still decides its size and selection.
      const id = this.pageIds.get(page);
      if (!id) return;
      if (viewport) await this.fitViewport(id, viewport);
      if (makeActive) await this.activate(id);
      return;
    }
    const registration = this.registerOnce(
      page,
      makeActive,
      viewport,
      surfaceId,
      undefined,
      options,
    ).finally(() => {
      this.registrations.delete(page);
    });
    this.registrations.set(page, registration);
    await registration;
  }

  private async registerOnce(
    page: BrowserPage,
    makeActive: boolean,
    requestedViewport: Viewport | undefined,
    surfaceId: BrowserSurfaceId | undefined,
    waking?: TabRecord,
    options?: { explicitOpen?: boolean; onAdmitted?: () => void },
  ): Promise<void> {
    // Only this session's page, never one asked to end, however late discovery reaches it.
    if (this.closed || this.pageIds.has(page) || !this.pages.claim(page, this.session)) return;
    const ending = waking ? "wake-failed" : "open-failed";
    if (this.inventorySealed) {
      this.pages.destroy(page, ending);
      throw new BrowserRuntimeError("conflict", "The browser session is closing.");
    }
    const id = surfaceId ?? BrowserSurfaceIdSchema.parse(`surface_${randomUUID()}`);
    let cdp: CdpSession | null = null;
    let registered: SurfaceRecord | undefined;
    try {
      const acquiredCdp = await page.cdp();
      cdp = acquiredCdp;
      // The title is read from the page's own document once it is registered;
      // browser-side target info cannot say which document a title belongs to.
      const [opener, targetId] = await Promise.all([
        page.opener().catch(() => null),
        page.targetId(),
      ]);
      let sawDialog: () => void = () => undefined;
      const dialogOpening = new Promise<void>((resolve) => {
        sawDialog = resolve;
      });
      let announce: () => void = () => undefined;
      await this.viewportMutex.run(async () => {
        if (this.closed || page.isClosed() || this.pageIds.has(page)) {
          void acquiredCdp.detach().catch(() => undefined);
          return;
        }
        if (waking && (this.records.get(id) !== waking || waking.lease.state === "closing"))
          throw new BrowserRuntimeError("not_found", "The browser tab closed.");
        // Admission commits here, after every await, or not at all.
        const incarnation = this.pages.admit(page, this.session, id, (gone, end) =>
          this.nativeGone(id, gone, end),
        );
        if (!incarnation) throw new BrowserRuntimeError("not_found", "The browser page closed.");
        const openerId = opener ? this.pageIds.get(opener) : undefined;
        const openerRecord = openerId ? this.liveRecord(openerId) : undefined;
        const size = requestedViewport
          ? { width: requestedViewport.width, height: requestedViewport.height }
          : this.startingSize(openerRecord);
        // A wake of a tab this ledger put to sleep: the woken target follows the slept one, by
        // this record alone, only when the tab itself woke with its state; a page opened at its
        // address instead is a new page (run 12). A Mac restore from the state the runtime
        // captured (history and session storage into a view it made) is the tab itself, on purpose.
        const woke =
          waking && waking.restore
            ? {
                from: waking.lastTargetId,
                itself: waking.restore.engine != null && page.openedFresh !== true,
              }
            : undefined;
        const creatorAttachmentId = this.claimTarget?.(
          targetId,
          openerRecord?.lastTargetId,
          ...(woke ? [woke] : []),
        );
        const answersPerson =
          openerRecord?.userActivity?.kind === "click" &&
          openerRecord.userActivitySequence > openerRecord.agentSequence;
        const forward =
          makeActive ||
          (!page.openedInBackground &&
            answersPerson &&
            Date.now() < this.legacyPersonUntil &&
            openerId === this.activeId);
        const follower = page.openedInBackground ? null : this.takeViewerInput(openerRecord);
        const previousTargetId = waking?.lastTargetId;
        const record: SurfaceRecord = Object.assign(
          waking ?? {
            documentId: randomUUID(),
            geometryRevision: 0,
            order: this.nextOrder++,
            openerId: opener ? (this.pageIds.get(opener) ?? null) : null,
            agentMetrics: null,
            agentSequence: 0,
            announced: false,
            favicon: null,
            id,
            ordinary: size,
            sizeHolder: null,
            pageResizeSequence: 0,
            sizeLock: new AsyncMutex(),
            title: "",
            url: page.url(),
            userActivitySequence: 0,
            viewerInput: null,
            inputTimeline: [],
            inputTimelineFloor: 0,
            popupInputSequence: 0,
            lease: new TabLease(() => this.policyChanged()),
            lastTargetId: targetId,
            ...(creatorAttachmentId ? { creatorAttachmentId } : {}),
            origin:
              creatorAttachmentId || this.adoptedTargetIds.has(targetId)
                ? "agent"
                : (openerRecord?.origin ?? this.creationOrigin),
            personUsed: false,
            agentActed: false,
            typed: false,
            usedAt: Date.now(),
            unrestorable: false,
            restore: null,
          },
          {
            documentId: randomUUID(),
            geometryRevision: (waking?.geometryRevision ?? -1) + 1,
            lastTargetId: targetId,
            live: {
              incarnation,
              commitSequence: 0,
              pendingNavigations: new Map(),
              recentCommits: new Map(),
              navigation: null,
              navigationRevision: 0,
              navigationFailed: false,
              navigationAttempt: 0,
              nativeAttempt: 0,
              pendingUrl: null,
              progress: null,
              navigationError: null,
              loaderId: null,
              titleReader: null,
              pageScale: 1,
              onFrameNavigated: (parameters: unknown) => {
                if (
                  parameters &&
                  typeof parameters === "object" &&
                  "frame" in parameters &&
                  parameters.frame &&
                  typeof parameters.frame === "object" &&
                  !("parentId" in parameters.frame) &&
                  "url" in parameters.frame &&
                  typeof parameters.frame.url === "string"
                ) {
                  const fragment =
                    "urlFragment" in parameters.frame &&
                    typeof parameters.frame.urlFragment === "string" &&
                    parameters.frame.urlFragment.startsWith("#")
                      ? parameters.frame.urlFragment
                      : "";
                  if (
                    record.live.restoring &&
                    parameters.frame.url === "about:blank" &&
                    record.url !== "about:blank"
                  )
                    return;
                  record.live.restoring = false;
                  record.typed = false;
                  record.agentActed = false;
                  record.unrestorable = false;
                  record.live.committedUrl = parameters.frame.url + fragment;
                  record.live.unreachableUrl =
                    "unreachableUrl" in parameters.frame &&
                    typeof parameters.frame.unreachableUrl === "string"
                      ? attemptedAddress(parameters.frame.unreachableUrl)
                      : null;
                  record.url = surfaceAddress(record);
                }
                if (!parameters || typeof parameters !== "object" || !("frame" in parameters))
                  return;
                const frame = parameters.frame;
                if (!frame || typeof frame !== "object" || "parentId" in frame) return;
                void this.refreshNavigation(record, !record.live.page.nativeSurface).catch(
                  () => undefined,
                );
                record.live.pageScale = 1;
                record.documentId = randomUUID();
                record.live.loaderId =
                  "loaderId" in frame && typeof frame.loaderId === "string" ? frame.loaderId : null;
                // A new document has no title until its own document names one.
                record.title = "";
                record.favicon = null;
                // Reload, history and an agent's own navigation all commit without navigate().
                record.live.navigationFailed =
                  record.live.unreachableUrl !== null ||
                  record.live.committedUrl.startsWith("chrome-error://");
                const failedUrl = record.live.unreachableUrl ?? record.live.pendingUrl;
                record.live.pendingUrl = null;
                if (!record.live.navigationFailed) record.live.navigationError = null;
                else if (failedUrl && record.live.navigationError?.failedUrl !== failedUrl)
                  record.live.navigationError = classifyNavigationError({
                    failedUrl,
                    platform: "chromium",
                  });
                record.live.faviconReader?.refresh(
                  record.documentId,
                  normalizeUrl(record.live.committedUrl),
                );
                record.geometryRevision++;
                if (record.announced)
                  this.emit({
                    change: "updated",
                    surface: this.toSurface(record),
                    type: "changed",
                  });
                if (record.live.loaderId) this.navigationCommitted(record, record.live.loaderId);
                record.live.titleReader?.sample();
              },
              onFrameStartedLoading: (parameters: unknown) =>
                this.loadingChanged(record, parameters, true),
              onFrameStoppedLoading: (parameters: unknown) =>
                this.loadingChanged(record, parameters, false),
              loading: page.navigations?.read().pending ?? false,
              applied: null,
              appliedGeometry: null,
              stopObservingHumanInput: undefined,
              unbindGeometry: undefined,
              cdp: acquiredCdp,
              dialog: null,
              faviconReader: null,
              scriptTargets: null,
              stopNativeSurface: undefined,
              onDialogClosed: (parameters: unknown) => {
                this.emit({
                  type: "dialog-event",
                  targetId: record.live.targetId,
                  method: "Page.javascriptDialogClosed",
                  parameters:
                    parameters !== null && typeof parameters === "object"
                      ? (parameters as CdpParameters)
                      : {},
                });
                void this.dialogClosed(record).catch(() => undefined);
                record.live.titleReader?.sample();
              },
              onDialogOpening: (parameters: unknown) => {
                this.dialogOpened(record, parameters);
                if (!record.live.dialog) return;
                if (!record.live.applied) this.keepInitialSize(record);
                announce();
                record.live.scriptTargets?.start();
                void this.refresh(id).catch(() => undefined);
                sawDialog();
              },
              onMetadataChanged: () => {
                if (record.announced) void this.refresh(record.id).catch(() => undefined);
              },
              page,
              sizeWaiting: null,
              sizeApplying: null,
              sizeFlush: null,
              targetId,
              committedUrl: page.url(),
              unreachableUrl: null,
              onSameDocumentNavigation: (parameters: unknown) => {
                if (
                  !parameters ||
                  typeof parameters !== "object" ||
                  !("frameId" in parameters) ||
                  parameters.frameId !== targetId ||
                  !("url" in parameters) ||
                  typeof parameters.url !== "string"
                )
                  return;
                void this.refreshNavigation(record, !record.live.page.nativeSurface).catch(
                  () => undefined,
                );
                record.live.pendingUrl = null;
                record.live.committedUrl = parameters.url;
                record.live.unreachableUrl = null;
                record.url = record.live.committedUrl;
                if (record.announced)
                  this.emit({
                    type: "changed",
                    change: "updated",
                    surface: this.toSurface(record),
                  });
                if ("navigationType" in parameters && parameters.navigationType === "fragment")
                  this.navigationCommitted(record, null);
                record.live.titleReader?.sample();
              },
              restoring: waking !== undefined,
            },
          },
        );
        announce = () => {
          if (waking || record.announced || this.closed || this.records.get(id) !== record) return;
          record.announced = true;
          if (forward || !this.activeId) this.activeId = id;
          this.emit({
            change: "created",
            surface: this.toSurface(record),
            type: "changed",
          });
          if (forward) this.emitSnapshot();
          if (follower)
            this.emit({
              consumerToken: follower,
              openerId: record.openerId,
              surfaceId: id,
              type: "popup",
            });
        };
        registered = record;
        record.live.unbindGeometry = page.bindGeometry?.(
          (operation) =>
            this.use(id, () =>
              record.sizeLock.run(async () => {
                if (this.closed || this.records.get(id) !== record || page.isClosed()) return;
                await operation();
              }),
            ),
          async () => this.beforeResize?.(id),
          () => (record.live.sizeApplying ? record.live.sizeApplying.holder : record.sizeHolder),
        );
        this.records.set(id, record);
        if (previousTargetId) this.surfaceIdsByTarget.delete(previousTargetId);
        this.surfaceIdsByTarget.set(targetId, id);
        this.popupTargetIds.delete(targetId);
        const native = page.nativeSurface;
        const publishFavicon = (favicon: string | null) => {
          if (
            this.records.get(id) !== record ||
            record.live.restoring ||
            record.favicon === favicon
          )
            return;
          record.favicon = favicon;
          if (record.announced)
            this.emit({ change: "updated", surface: this.toSurface(record), type: "changed" });
        };
        record.live.faviconReader = native
          ? native.observeFavicon(publishFavicon)
          : new PageFavicon(acquiredCdp, targetId, publishFavicon);
        record.live.scriptTargets = native?.watchScriptTargets
          ? null
          : new PageScriptTargets(acquiredCdp);
        const publishTitle = (documentId: string, title: string) => {
          const next = normalizeTitle(title);
          if (this.records.get(id) !== record || record.documentId !== documentId) return;
          if (next === record.title) return;
          record.title = next;
          if (record.announced)
            this.emit({ change: "updated", surface: this.toSurface(record), type: "changed" });
        };
        if (native) {
          record.live.stopNativeSurface = native.onEvent((event) => {
            if (this.records.get(id) !== record || record.live?.page !== page) return;
            let navStateChanged = false;
            if ("attemptId" in event) {
              const live = record.live;
              if (event.attemptId < live.nativeAttempt) return;
              const sameAttempt = event.attemptId === live.nativeAttempt;
              const errorSame = sameNavigationError(live.navigationError, event.navigationError);
              const pendingSame = live.pendingUrl === event.pendingUrl;
              // Skip backwards progress ticks within the same navigation attempt.
              if (
                event.type === "loadingChanged" &&
                sameAttempt &&
                pendingSame &&
                errorSame &&
                live.loading === event.loading &&
                event.progress !== null &&
                live.progress !== null &&
                event.progress <= live.progress
              ) {
                return;
              }
              navStateChanged = !pendingSame || !errorSame || live.progress !== event.progress;
              live.nativeAttempt = event.attemptId;
              live.pendingUrl = event.pendingUrl;
              live.progress = event.progress;
              live.navigationError = event.navigationError;
              live.navigationFailed = event.navigationError !== null;
            }
            switch (event.type) {
              case "frameNavigated":
                record.live.loading = event.progress !== null;
                if (event.navigationError) delete record.wakeLoad;
                record.live.onFrameNavigated({
                  frame: {
                    id: targetId,
                    loaderId: event.loaderId,
                    url: event.url,
                    ...(event.unreachableUrl ? { unreachableUrl: event.unreachableUrl } : {}),
                  },
                });
                break;
              case "sameDocumentNavigation":
                record.live.onSameDocumentNavigation({
                  frameId: targetId,
                  url: event.url,
                  ...(event.fragment ? { navigationType: "fragment" } : {}),
                });
                break;
              case "loadingChanged":
                if (record.live.loading === event.loading) {
                  if (navStateChanged) this.navigationChanged(record);
                } else this.loadingChanged(record, { frameId: targetId }, event.loading);
                break;
              case "titleChanged":
                if (
                  !record.live.restoring &&
                  normalizeUrl(event.href) === normalizeUrl(record.live.committedUrl)
                )
                  publishTitle(record.documentId, event.title);
                break;
              case "dialogOpening":
                record.live.onDialogOpening(event.dialog);
                break;
              case "dialogClosed":
                record.live.onDialogClosed({});
                break;
            }
          });
        } else {
          record.live.titleReader = new PageTitleReader(
            acquiredCdp,
            targetId,
            () =>
              this.records.get(id) === record && !page.isClosed() && !record.live.restoring
                ? {
                    committedUrl: record.live.committedUrl,
                    documentId: record.documentId,
                    loaderId: record.live.loaderId,
                  }
                : null,
            (documentId, loaderId) => {
              if (record.documentId === documentId && record.live.loaderId === null)
                record.live.loaderId = loaderId;
            },
            publishTitle,
          );
          acquiredCdp.on("Page.frameNavigated", record.live.onFrameNavigated);
          acquiredCdp.on("Page.navigatedWithinDocument", record.live.onSameDocumentNavigation);
          acquiredCdp.on("Page.frameStartedLoading", record.live.onFrameStartedLoading);
          acquiredCdp.on("Page.frameStoppedLoading", record.live.onFrameStoppedLoading);
          acquiredCdp.on("Page.javascriptDialogClosed", record.live.onDialogClosed);
          acquiredCdp.on("Page.javascriptDialogOpening", record.live.onDialogOpening);
        }
        this.pageIds.set(page, id);
        record.live.stopObservingHumanInput = page.observeHumanInput?.((observation) => {
          this.recordHumanActivity(id, observation);
        });
        page.onMetadataChanged(record.live.onMetadataChanged);
      });
      const record = registered;
      if (!record) return;
      // Identity is bound to the ledger: release creation ordering before slow
      // renderer initialization so background popup discovery never queues behind it.
      options?.onAdmitted?.();
      // Target metadata is browser-side: announce the tab immediately once admitted
      // so the sidebar and switcher never wait on a busy renderer's Page.enable,
      // getFrameTree, or initial size write.
      if (!waking) announce();
      const runInitialization = async () => {
        const native = page.nativeSurface;
        if (!native) await acquiredCdp.send("Page.enable");
        if (record.live?.page !== page || page.isClosed()) return;
        if (page.navigations) {
          const pending = page.navigations.read().pending;
          if (record.live.loading !== pending) {
            record.live.loading = pending;
            if (!pending && record.wakeLoad && !record.live.committedUrl.startsWith("about:blank"))
              delete record.wakeLoad;
            if (!pending) this.touch(record.id);
            if (record.announced && this.records.get(id) === record)
              this.emit({ change: "updated", surface: this.toSurface(record), type: "changed" });
          }
        }
        await Promise.all([this.initializeDocument(record), this.refreshNavigation(record)]);
        if (this.closed || this.records.get(id) !== record || page.isClosed()) return;
        await record.sizeLock.run(async () => {
          if (
            this.closed ||
            this.records.get(id) !== record ||
            record.live?.page !== page ||
            page.isClosed()
          )
            return;
          if (record.live.dialog) {
            this.keepInitialSize(record);
            return;
          }
          const write = await this.applyMetrics(
            record,
            this.metricsFor(record, record.agentMetrics),
            undefined,
          );
          if (write.changed && record.announced)
            this.emit({ surfaceId: record.id, type: "resized" });
        });
        if (
          this.closed ||
          this.records.get(id) !== record ||
          record.live?.page !== page ||
          page.isClosed()
        )
          return;
        record.live.scriptTargets?.start();
        if (record.announced && !record.live.restoring) {
          const url = surfaceAddress(record);
          if (url !== record.url) {
            record.url = url;
            this.emit({
              change: "updated",
              surface: this.toSurface(record),
              type: "changed",
            });
          }
          record.live.faviconReader?.refresh(
            record.documentId,
            normalizeUrl(record.live.committedUrl),
          );
          record.live.titleReader?.sample();
        }
      };
      // Hold an active lease while initializing so TabSleeper cannot race this incarnation.
      const initialized = waking ? runInitialization() : record.lease.use(runInitialization);
      let dialogResolved = false;
      const dialogRace = dialogOpening.then(() => {
        dialogResolved = true;
      });
      const preserveOnFailure = () =>
        Boolean(
          waking ||
          dialogResolved ||
          (!options?.explicitOpen && record.announced && record.url !== "about:blank"),
        );
      // A dialog or recoverable announced tab lets registration preserve the row
      // as asleep if background initialization later fails on this incarnation.
      void initialized
        .catch(() => {
          if (record.live?.page !== page || !preserveOnFailure()) return;
          // A listed tab whose page failed lets go first and sleeps; nobody asked to close it.
          this.keepAsleep(record);
          this.pages.destroy(page, ending);
        })
        .catch(() => undefined);
      await Promise.race([initialized, dialogRace]);
    } catch (error) {
      const sameIncarnation = registered?.live?.page === page;
      const preserveRow = Boolean(
        waking ||
        (sameIncarnation &&
          !options?.explicitOpen &&
          registered?.announced &&
          registered.url !== "about:blank"),
      );
      // A waking or recoverable announced tab lets go first, so its failed page's
      // confirmation finds no binding and never closes the listed row.
      if (sameIncarnation && registered) {
        if (waking) this.detachLive(registered);
        else if (preserveRow) this.keepAsleep(registered);
      }
      // Owned until confirmed; a caller's creation lock never waits on the engine.
      this.pages.destroy(page, ending);
      const cleanup = await Promise.allSettled(
        registered
          ? preserveRow || !sameIncarnation
            ? []
            : [this.remove(registered)]
          : cdp
            ? [cdp.detach()]
            : [],
      );
      const cleanupFailures = cleanup.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (cleanupFailures.length > 0) {
        throw new AggregateError(
          [error, ...cleanupFailures],
          "Browser surface registration and cleanup both failed.",
        );
      }
      throw error;
    }
  }

  /**
   * A popup inherits the layout its opener shows. An agent's override
   * contributes only its size. Unrelated tabs start at the last desktop size.
   */
  private startingSize(opener: SurfaceRecord | undefined): PersonViewport {
    if (!opener) return { ...this.followedSize };
    const { applied, appliedGeometry } = opener.live;
    if (applied && appliedGeometry?.agent) return metricsSize(applied);
    return { ...(appliedGeometry?.person ?? opener.ordinary) };
  }

  /**
   * One size write from the person's view. The page always keeps the
   * person's size; whether it shows it depends on any size an agent laid over
   * it. Only desktop follows set the session's starting size so a phone
   * never narrows the pages an agent opens next.
   */
  private personWrite(
    surfaceId: BrowserSurfaceId,
    holder: string | null,
    requested: PersonViewport | (() => PersonViewport | null),
    fit: boolean,
    beforeResize: BeforePageResize | undefined,
  ): Promise<PageSizeWrite> {
    const record = this.liveRecord(surfaceId);
    if (!record && this.records.has(surfaceId))
      return this.use(surfaceId, async () => ({ changed: false }));
    if (!record) {
      return Promise.reject(
        new BrowserRuntimeError("not_found", "The browser surface does not exist."),
      );
    }
    const previous = record.live.sizeWaiting;
    const latest = previous ?? record.live.sizeApplying;
    const currentHolder = latest ? latest.holder : record.sizeHolder;
    if (!fit && currentHolder !== null && holder !== null && currentHolder !== holder)
      return Promise.resolve({ changed: false });

    record.live.sizeWaiting = {
      beforeResize,
      fit: fit || previous?.fit === true,
      follow: !fit,
      holder: fit ? holder : (holder ?? currentHolder),
      ...(typeof requested === "function" ? { followSize: requested } : {}),
      size: typeof requested === "function" ? (previous?.size ?? null) : requested,
    };
    // A dialog can hold a Chromium write that owns the lock. Keep only the
    // latest desired size and let the dialog answer through independently.
    return record.live.dialog ? Promise.resolve({ changed: false }) : this.flushPersonSize(record);
  }

  private keepInitialSize(record: SurfaceRecord): void {
    record.live.sizeWaiting ??= {
      fit: false,
      follow: false,
      holder: record.sizeHolder,
      size: record.ordinary,
    };
  }

  private flushPersonSize(record: SurfaceRecord): Promise<PageSizeWrite> {
    const live = record.live;
    if (live.sizeFlush) return live.sizeFlush;
    const flush = this.use(record.id, () =>
      record.sizeLock.run(async () => {
        live.sizeFlush = null;
        if (this.closed) throw new BrowserRuntimeError("conflict", "The surface ledger is closed.");
        if (this.liveRecord(record.id) !== record || live.page.isClosed()) {
          throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
        }
        const waiting = live.sizeWaiting;
        if (!waiting || live.dialog) return { changed: false };
        live.sizeWaiting = null;
        if (
          !waiting.fit &&
          waiting.holder !== null &&
          record.sizeHolder !== null &&
          waiting.holder !== record.sizeHolder
        )
          return { changed: false };
        const followed = waiting.followSize?.();
        const size = followed ?? waiting.size;
        if (!size) return { changed: false };
        assertPageSize(size);
        return this.applyPersonSize(
          record,
          waiting,
          size,
          waiting.follow && (!waiting.followSize || !!followed),
        );
      }),
    ).finally(() => {
      if (live.sizeFlush === flush) live.sizeFlush = null;
    });
    live.sizeFlush = flush;
    return flush;
  }

  private publishSizeHolder(record: TabRecord): void {
    if (!record.announced) return;
    const applied = this.appliedGeometry(record.id);
    if (applied) this.emit({ type: "geometry", surfaceId: record.id, ...applied });
    else this.emit({ change: "updated", surface: this.toSurface(record), type: "changed" });
  }

  /**
   * Shows the person's size, under any agent size, and records when that
   * changed what the page shows. Runs under the size lock.
   */
  private async applyPersonSize(
    record: SurfaceRecord,
    waiting: ViewportWrite,
    size: PersonViewport,
    rememberFollowedSize: boolean,
  ): Promise<PageSizeWrite> {
    const live = record.live;
    const agent = waiting.fit ? null : record.agentMetrics;
    const agentSizeRemoved = waiting.fit && record.agentMetrics !== null;
    const next = this.metricsFor(record, agent, size);
    const before = live.applied;
    const previousGeometry = live.appliedGeometry;
    let changedHolder = false;
    let committed = false;
    const commit = () => {
      changedHolder = record.sizeHolder !== waiting.holder;
      record.sizeHolder = waiting.holder;
      record.ordinary = { ...size };
      record.agentMetrics = agent;
      if (rememberFollowedSize && !size.mobile) this.followedSize = record.ordinary;
      committed = true;
    };
    live.sizeApplying = waiting;
    let write: PageSizeWrite = { changed: false };
    try {
      // An agent's size that would follow a larger view past the frame bound
      // stays where it is until the agent changes it or the person fits.
      if (metricsFit(next))
        write = await this.applyMetrics(record, next, waiting.beforeResize, agent, {
          size,
          commit,
        });
      else commit();
    } catch (error) {
      if (isBrowserPlacementRetry(error) && this.liveRecord(record.id) === record) commit();
      throw error;
    } finally {
      live.sizeApplying = null;
      if (committed && this.liveRecord(record.id) === record) {
        if (agentSizeRemoved)
          this.emit({ type: "changed", change: "updated", surface: this.toSurface(record) });
        if (changedHolder && live.appliedGeometry === previousGeometry)
          this.publishSizeHolder(record);
      }
    }
    if (this.records.get(record.id) !== record || record.live !== live) return write;
    const after = live.applied ? metricsSize(live.applied) : null;
    if (after && before && (agentSizeRemoved || write.changed)) {
      record.pageResize = {
        at: new Date().toISOString(),
        ...after,
        ...(agentSizeRemoved ? { agentSizeRemoved: true as const } : {}),
      };
      record.pageResizeSequence = ++this.sequence;
    }
    if (write.changed) this.emit({ type: "resized", surfaceId: record.id });
    return write;
  }

  private dialogOpened(record: SurfaceRecord, parameters: unknown): void {
    const dialog = parseDialog(parameters);
    if (!dialog) return;
    record.live.dialog = { ...dialog, answering: false, id: randomUUID() };
    record.live.faviconReader?.dialog(true);
    this.emit({
      type: "dialog-event",
      targetId: record.live.targetId,
      method: "Page.javascriptDialogOpening",
      parameters: { ...(parameters as CdpParameters), dialogId: record.live.dialog.id },
    });
    this.emit({ surfaceId: record.id, type: "dialog" });
  }

  /** A page's dialog closed: the person's size that waited for it reaches the page. */
  private async dialogClosed(record: SurfaceRecord): Promise<void> {
    const initializing = record.live.applied === null;
    record.live.dialog = null;
    record.live.faviconReader?.dialog(false);
    if (!initializing) this.emit({ surfaceId: record.id, type: "dialog" });
    if (!record.live.sizeWaiting) return;
    await this.flushPersonSize(record);
    // A first-document dialog closed before the page ever had geometry;
    // its stream can start only once the starting size has reached it.
    if (initializing) this.emit({ surfaceId: record.id, type: "dialog" });
  }

  /** Sends `next` unless the page already shows exactly it. Runs under the size lock. */
  private async applyMetrics(
    record: SurfaceRecord,
    next: CdpParameters,
    beforeResize: BeforePageResize | undefined,
    agent: CdpParameters | null = record.agentMetrics,
    personWrite?: { size: PersonViewport; commit: () => void },
  ): Promise<PageSizeWrite> {
    const live = record.live;
    const person = personWrite?.size ?? record.ordinary;
    const geometry: PageGeometry = {
      person: { ...person },
      agent: agent ? resolveAgentSize(person, agent) : null,
    };
    const same = live.applied && sameMetrics(live.applied, next);
    const unchanged = same && samePageGeometry(live.appliedGeometry, geometry);
    // An unchanged viewport can still change native placement when its holder changes.
    if (unchanged && !(personWrite && live.page.applyGeometry)) {
      personWrite?.commit();
      return { changed: false };
    }
    if (!same) await beforeResize?.();
    if (this.records.get(record.id) !== record || record.live !== live) return { changed: false };
    try {
      if (live.page.applyGeometry)
        await live.page.applyGeometry(geometry, personWrite !== undefined);
      else if (!same) await live.cdp.send("Emulation.setDeviceMetricsOverride", next);
    } catch (error) {
      if (!live.page.isClosed()) throw error;
      throw new BrowserRuntimeError("not_found", "The browser surface does not exist.", {
        cause: error,
      });
    }
    if (this.records.get(record.id) === record && record.live === live) {
      personWrite?.commit();
      if (unchanged) return { changed: false };
      live.applied = next;
      live.appliedGeometry = geometry;
      if (!same) record.geometryRevision++;
      this.emit({
        type: "geometry",
        surfaceId: record.id,
        geometry,
        geometryRevision: record.geometryRevision,
        sizeHolder: record.sizeHolder,
      });
    }
    return { changed: !same };
  }

  private metricsFor(
    record: SurfaceRecord,
    agent: CdpParameters | null,
    ordinary = record.ordinary,
  ): CdpParameters {
    const { page, cdp } = record.live;
    if (!agent)
      return ordinaryMetrics(ordinary, !page.applyGeometry && cdp.rasterScale !== undefined);
    return page.applyGeometry
      ? resolveAgentSize(ordinary, agent)
      : headlessAgentMetrics(ordinary, agent);
  }

  private async remove(record: TabRecord): Promise<void> {
    const existing = this.removals.get(record.id);
    if (existing) return existing;
    const removal = this.removeOnce(record).finally(() => {
      this.removals.delete(record.id);
    });
    this.removals.set(record.id, removal);
    return removal;
  }

  private async removeOnce(record: TabRecord): Promise<void> {
    let disposing: LivePage | null = null;
    let releasedRestore: unknown = null;
    await this.viewportMutex.run(async () => {
      if (!this.records.delete(record.id)) return;
      this.surfaceIdsByTarget.delete(record.lastTargetId);
      record.lease.close();
      this.adoptedTargetIds.delete(record.lastTargetId);
      this.releaseTarget?.(record.lastTargetId);
      if (record.live) this.pageIds.delete(record.live.page);
      if (!this.tearingDown && record.restore?.engine != null) {
        releasedRestore = record.restore.engine;
        record.restore.engine = null;
        record.restore.bytes = 0;
      }
      const wasActive = this.activeId === record.id;
      if (wasActive) this.activeId = null;
      disposing = record.live;
      if (record.announced && !this.tearingDown) {
        const closedSurface = { ...this.toSurface(record), active: false };
        this.emit({
          change: "closed",
          closure: this.context.isConnected?.() === false ? "teardown" : "page",
          surface: closedSurface,
          type: "changed",
        });
      }
      if (wasActive) {
        const next = [...this.records.values()].findLast((entry) => entry.announced);
        if (next) this.activeId = next.id;
        this.emitSnapshot();
      }
    });
    // Never under the viewport lock: a debugger detach can wait on a dying renderer.
    if (disposing)
      await withTimeout(this.disposeLive(disposing), pageCloseWaitMs, {
        timeoutError: () => new Error("Page cleanup is still running."),
      }).catch(() => undefined);
    if (releasedRestore != null) {
      await withTimeout(
        Promise.resolve(this.context.releaseRestore?.(releasedRestore)),
        pageCloseWaitMs,
        {
          timeoutError: () => new Error("Restore cleanup is still running."),
        },
      ).catch(() => undefined);
    }
  }

  /** The engine confirmed an incarnation gone; only the tab's current one ends the tab. */
  /**
   * The one disposition of a confirmed end. A page its context or process took
   * with it, or one gone with no event, leaves its tab open and asleep: that is
   * observed loss, never a close. Only a requested end or the page closing
   * itself, as a popup's `window.close()` does, ends the tab.
   */
  private nativeGone(id: BrowserSurfaceId, incarnation: string, end: PageEnd): void {
    // A released page can change what the sleeper may do with its browser.
    this.policyChanged();
    const record = this.records.get(id);
    if (!record || !isLive(record) || record.live.incarnation !== incarnation) return;
    if (!end.requested && end.confirmedBy !== "page-event") {
      this.keepAsleep(record);
      return;
    }
    void this.remove(record).catch(() => undefined);
  }

  /** The tab keeps its place with no page; waking reloads its address. */
  private keepAsleep(record: SurfaceRecord): void {
    this.detachLive(record);
    record.restore ??= { url: record.url, engine: null, bytes: 0 };
    if (record.lease.state === "live" || record.lease.state === "sleeping")
      record.lease.endSleep(true);
    if (record.announced)
      this.emit({ type: "changed", change: "updated", surface: this.toSurface(record) });
  }

  private async disposeLive(live: LivePage): Promise<void> {
    live.pendingNavigations.clear();
    live.recentCommits.clear();
    live.titleReader?.close();
    live.stopNativeSurface?.();
    live.stopObservingHumanInput?.();
    live.unbindGeometry?.();
    live.page.offMetadataChanged(live.onMetadataChanged);
    live.cdp.off("Page.frameNavigated", live.onFrameNavigated);
    live.cdp.off("Page.navigatedWithinDocument", live.onSameDocumentNavigation);
    live.cdp.off("Page.frameStartedLoading", live.onFrameStartedLoading);
    live.cdp.off("Page.frameStoppedLoading", live.onFrameStoppedLoading);
    live.cdp.off("Page.javascriptDialogOpening", live.onDialogOpening);
    live.cdp.off("Page.javascriptDialogClosed", live.onDialogClosed);
    await Promise.all([live.faviconReader?.close(), live.scriptTargets?.close()]);
    if (!live.page.localTab) await live.cdp.detach().catch(() => undefined);
  }

  /**
   * A page target's main frame shares its target's id, so only that frame's
   * loads are the tab's; an iframe refreshing an ad never spins the tab.
   */
  private loadingChanged(record: SurfaceRecord, parameters: unknown, loading: boolean): void {
    if (
      !parameters ||
      typeof parameters !== "object" ||
      !("frameId" in parameters) ||
      parameters.frameId !== record.live.targetId ||
      record.live.loading === loading
    )
      return;
    record.live.loading = loading;
    // Z4: a finished load at the tab's address ends its wake's wait (the blank page a fresh wake
    // starts on is not it).
    if (!loading && record.wakeLoad && !record.live.committedUrl.startsWith("about:blank"))
      delete record.wakeLoad;
    if (!loading) {
      this.touch(record.id);
      void this.refreshNavigation(record, !record.live.page.nativeSurface).catch(() => undefined);
    }
    this.navigationChanged(record);
  }

  private async initializeDocument(record: SurfaceRecord): Promise<void> {
    const live = record.live;
    const documentId = record.documentId;
    const committedUrl = live.committedUrl;
    const native = live.page.nativeSurface;
    if (native) {
      const current = native.currentDocument();
      live.loading = current.loading;
      live.nativeAttempt = current.attemptId;
      live.progress = current.progress;
      live.pendingUrl = current.pendingUrl;
      live.navigationError = current.navigationError;
      live.navigationFailed = current.navigationError !== null;
      if (
        (live.restoring && current.url !== "about:blank") ||
        current.url !== live.committedUrl ||
        (live.loaderId !== null && current.loaderId !== live.loaderId) ||
        attemptedAddress(current.unreachableUrl ?? "") !== live.unreachableUrl
      ) {
        live.onFrameNavigated({
          frame: {
            id: live.targetId,
            loaderId: current.loaderId,
            url: current.url,
            ...(current.unreachableUrl ? { unreachableUrl: current.unreachableUrl } : {}),
          },
        });
      } else {
        live.loaderId ??= current.loaderId;
      }
      if (!live.restoring && current.title) {
        const next = normalizeTitle(current.title);
        if (next !== record.title) record.title = next;
      }
      return;
    }
    // Page.enable does not replay a commit that raced renderer initialization.
    const snapshot = await live.cdp.send("Page.getFrameTree");
    if (
      this.closed ||
      this.records.get(record.id) !== record ||
      record.live !== live ||
      live.page.isClosed() ||
      record.documentId !== documentId ||
      live.committedUrl !== committedUrl
    )
      return;
    const frame = frameTreeSchema.parse(snapshot).frameTree.frame;
    if (frame.id !== live.targetId || frame.parentId)
      throw new BrowserRuntimeError(
        "conflict",
        "Initial browser document does not belong to the registered root target.",
      );
    delete frame.parentId;
    const url = frame.url + (frame.urlFragment?.startsWith("#") ? frame.urlFragment : "");
    if (
      (live.restoring && url !== "about:blank") ||
      url !== live.committedUrl ||
      (live.loaderId !== null && frame.loaderId !== live.loaderId) ||
      attemptedAddress(frame.unreachableUrl ?? "") !== live.unreachableUrl
    )
      live.onFrameNavigated({ frame });
    else live.loaderId ??= frame.loaderId;
  }

  private async refreshNavigation(record: SurfaceRecord, publish = true): Promise<void> {
    const live = record.live;
    if (this.navigationVersion !== 1 && !live.page.nativeSurface) return;
    const revision = ++live.navigationRevision;
    let navigation: NonNullable<LivePage["navigation"]>;
    if (live.page.navigationState) {
      const history = live.page.nativeSurface?.history();
      navigation = { ...live.page.navigationState(), ...(history ? { history } : {}) };
    } else {
      const history = navigationHistorySchema.parse(
        await live.cdp.send("Page.getNavigationHistory"),
      );
      if (
        this.closed ||
        this.records.get(record.id) !== record ||
        record.live !== live ||
        revision !== live.navigationRevision
      )
        return;
      const first = Math.max(
        0,
        Math.min(
          history.currentIndex - Math.floor(browserHistoryMenuMaxEntries / 2),
          history.entries.length - browserHistoryMenuMaxEntries,
        ),
      );
      const entries = history.entries
        .slice(first, first + browserHistoryMenuMaxEntries)
        .flatMap((entry, offset) =>
          entry.url
            ? [
                {
                  index: first + offset,
                  url: normalizeUrl(attemptedAddress(entry.url) ?? ""),
                  title: (entry.title ?? "").slice(0, 1024),
                },
              ]
            : [],
        );
      navigation = {
        ...(entries.length ? { history: { index: history.currentIndex, entries } } : {}),
        canGoBack: history.currentIndex > 0,
        canGoForward: history.currentIndex + 1 < history.entries.length,
      };
    }
    if (sameNavigationState(live.navigation, navigation)) return;
    live.navigation = navigation;
    if (publish) this.navigationChanged(record);
  }

  private toSurface(record: TabRecord): BrowserSurface {
    return {
      state: surfaceState(record),
      active: record.id === this.activeId,
      ...record.live?.navigation,
      ...navigationFields(record),
      ...(record.favicon === null ? {} : { favicon: record.favicon }),
      ...(record.live?.loading ? { loading: true } : {}),
      ...(record.live?.navigationFailed ? { navigationFailed: true } : {}),
      id: record.id,
      sizedByAgent: record.agentMetrics !== null,
      mobileViewport: mobileViewport(record),
      sizeHolder: record.sizeHolder,
      documentId: record.documentId,
      geometryRevision: record.geometryRevision,
      order: record.order,
      openerId: record.openerId && this.records.has(record.openerId) ? record.openerId : null,
      title: record.title,
      url: normalizeUrl(record.url),
    };
  }

  private emitSnapshot(): void {
    this.emit({ surfaces: this.snapshot(), type: "snapshot" });
  }

  private emit(event: SurfaceLedgerEvent): void {
    if (event.type === "changed" && (event.change === "created" || event.change === "closed"))
      this.inventoryVersion++;

    this.policyChanged();
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A controller cannot corrupt the authoritative surface ledger.
      }
    }
  }
}

function isViewport(viewport: Viewport): boolean {
  return (
    viewport.devicePixelRatio === 1 &&
    Number.isSafeInteger(viewport.width) &&
    Number.isSafeInteger(viewport.height) &&
    viewport.width > 0 &&
    viewport.height > 0 &&
    browserFrameFits(viewport.width, viewport.height, 1)
  );
}

function assertViewport(viewport: Viewport): void {
  if (!isViewport(viewport)) {
    throw new TypeError("The browser viewport must be bounded integer CSS pixels at DPR 1.");
  }
}

function assertPageSize(size: PageSize): void {
  assertViewport({
    devicePixelRatio: 1,
    height: size.height,
    width: size.width,
  });
}

function mobileViewport(record: TabRecord): boolean {
  return (record.live?.applied ?? record.agentMetrics ?? record.ordinary).mobile === true;
}

const ordinaryScreen: PageSize = { height: 1_080, width: 1_920 };

// Keep even a tall phone within a 1080p frame's pixel budget. Larger panes
// retain their CSS size at 1×. Stream rate changes never reflow the page.
function highDensityMobile(size: PersonViewport): boolean {
  return (
    size.mobile === true &&
    size.width < 600 &&
    size.height * 2 <= 1_920 &&
    size.width * size.height * 4 <= 1_080 * 1_920 &&
    browserFrameFits(size.width, size.height, 2)
  );
}

/**
 * The person's size as device metrics. Resizing a window does not resize the
 * monitor it is on, so the screen stays one ordinary monitor, grown only for
 * a page larger than it. A mobile viewport is its own screen. Left unset,
 * headless Chromium reports 800×600.
 */
function ordinaryMetrics(size: PersonViewport, separateRaster: boolean): CdpParameters {
  const dense = separateRaster && highDensityMobile(size);
  return {
    deviceScaleFactor: dense ? 2 : 1,
    ...(dense ? { scale: 2, dontSetVisibleSize: true } : {}),
    height: size.height,
    mobile: size.mobile === true,
    screenHeight: size.mobile ? size.height : Math.max(ordinaryScreen.height, size.height),
    screenWidth: size.mobile ? size.width : Math.max(ordinaryScreen.width, size.width),
    width: size.width,
  };
}

function resolveAgentSize(ordinary: PageSize, agent: CdpParameters): CdpParameters {
  return {
    ...agent,
    height: agent.height === 0 ? ordinary.height : agent.height,
    width: agent.width === 0 ? ordinary.width : agent.width,
  };
}

/** Playwright keeps its emulated person viewport and screen, including DSF 0's legacy 1× scale. */
function headlessAgentMetrics(ordinary: PageSize, agent: CdpParameters): CdpParameters {
  const height = agent.height === 0 ? ordinary.height : agent.height;
  const width = agent.width === 0 ? ordinary.width : agent.width;
  return {
    ...agent,
    deviceScaleFactor: agent.deviceScaleFactor === 0 ? 1 : agent.deviceScaleFactor,
    height,
    // A request that names no screen keeps the person's; Chromium's own is
    // 800×600 on a headless server.
    screenHeight: agent.screenHeight || Math.max(ordinaryScreen.height, Number(height)),
    screenWidth: agent.screenWidth || Math.max(ordinaryScreen.width, Number(width)),
    width,
  };
}

function metricsSize(metrics: CdpParameters): PageSize {
  return { height: metrics.height as number, width: metrics.width as number };
}

function metricsFit(metrics: CdpParameters): boolean {
  const { deviceScaleFactor, height, width } = metrics;
  return (
    typeof width === "number" &&
    typeof height === "number" &&
    typeof deviceScaleFactor === "number" &&
    browserFrameFits(width, height, deviceScaleFactor || 1)
  );
}

function parseDialog(value: unknown): Omit<BrowserDialog, "id" | "surfaceId"> | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.message !== "string" ||
    (record.type !== "alert" &&
      record.type !== "beforeunload" &&
      record.type !== "confirm" &&
      record.type !== "prompt")
  ) {
    return null;
  }
  return { message: record.message.slice(0, 10_000), type: record.type };
}

const frameTreeSchema = z.object({
  frameTree: z.object({
    frame: z.object({
      id: z.string(),
      loaderId: z.string(),
      url: z.string(),
      urlFragment: z.string().optional(),
      unreachableUrl: z.string().optional(),
      parentId: z.string().optional(),
    }),
  }),
});

const navigationHistorySchema = z.object({
  currentIndex: z.number().int().nonnegative(),
  entries: z.array(
    z.object({ id: z.number().int(), url: z.string().optional(), title: z.string().optional() }),
  ),
});

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null)
    return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++)
      if (!sameValue(left[index], right[index])) return false;
    return true;
  }
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  let leftKeys = 0;
  for (const key in leftObj) {
    const value = leftObj[key];
    if (value === undefined) continue;
    leftKeys++;
    if (!sameValue(value, rightObj[key])) return false;
  }
  let rightKeys = 0;
  for (const key in rightObj) {
    if (rightObj[key] !== undefined) rightKeys++;
  }
  return leftKeys === rightKeys;
}

function sameMetrics(left: CdpParameters, right: CdpParameters): boolean {
  return sameValue(left, right);
}

function samePageGeometry(left: PageGeometry | null, right: PageGeometry): boolean {
  if (!left) return false;
  if (
    left.person.width !== right.person.width ||
    left.person.height !== right.person.height ||
    left.person.mobile !== right.person.mobile
  )
    return false;
  if (left.agent === null || right.agent === null) return left.agent === right.agent;
  return sameValue(left.agent, right.agent);
}

function normalizeTitle(value: string): string {
  return value.slice(0, 1_000);
}

/** Chromium reports what was typed, so credentials are kept out before it is shown or saved. */
function attemptedAddress(address: string): string | null {
  try {
    const url = new URL(address);
    if (!url.username && !url.password) return address;
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return null;
  }
}

function surfaceAddress(record: Pick<SurfaceRecord, "live">): string {
  return record.live.unreachableUrl ?? record.live.committedUrl;
}

function normalizeUrl(value: string): string {
  return value.slice(0, browserPersonalTabUrlMaxLength);
}

function isLive(record: TabRecord): record is SurfaceRecord {
  return record.live !== null;
}

function sameNavigationError(
  left: BrowserNavigationError | null,
  right: BrowserNavigationError | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.kind === right.kind &&
    left.code === right.code &&
    left.failedUrl === right.failedUrl &&
    left.detail === right.detail
  );
}

function sameNavigationState(left: LivePage["navigation"], right: LivePage["navigation"]): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (left.canGoBack !== right.canGoBack || left.canGoForward !== right.canGoForward) return false;
  const lh = left.history;
  const rh = right.history;
  if (lh === rh) return true;
  if (!lh || !rh) return false;
  if (lh.index !== rh.index || lh.entries.length !== rh.entries.length) return false;
  for (let i = 0; i < lh.entries.length; i++) {
    const a = lh.entries[i]!;
    const b = rh.entries[i]!;
    if (a.index !== b.index || a.url !== b.url || a.title !== b.title) return false;
  }
  return true;
}

function navigationFields(record: TabRecord) {
  const live = record.live;
  const navigationError = live?.navigationError ?? null;
  const history = live?.navigation?.history;
  const residency: BrowserTabResidency = !live
    ? "sleeping"
    : navigationError?.kind === "crashed"
      ? "crashed"
      : live.restoring
        ? "starting"
        : "live";
  return {
    residency,
    pendingUrl: live?.pendingUrl ? normalizeUrl(live.pendingUrl) : null,
    progress: live?.progress ?? null,
    navigationError,
    security: deriveBrowserSecurityState(record.url, navigationError),
    ...(history ? { history } : {}),
  };
}

function surfaceState(record: TabRecord): "live" | "suspended" {
  return record.live && record.lease.state !== "resuming" ? "live" : "suspended";
}

/** A close or wake that must wait for an earlier native page: the caller may retry shortly. */
function stillClosing(message = "This tab's previous page is still closing."): BrowserRuntimeError {
  return new BrowserRuntimeError("conflict", `${message} Retry shortly.`, {
    retryable: true,
    reason: "tab-still-closing",
  });
}
