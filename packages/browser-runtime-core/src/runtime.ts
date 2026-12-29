import { encodeKeyReqRecord, peekMediaRecord } from "@opensteer/media";
import type {
  StandardCdpAttemptReconciliation,
  StandardCdpLeaseReconciliation,
  StandardCdpMode,
} from "@opensteer/protocol/standard-cdp";
import {
  browserFrameFits,
  defaultBrowserViewport,
  SessionCdpRouter,
  type StandardCdpAttachment,
} from "@opensteer/browser-core";
import {
  type RuntimeBrowserAttachTicketClaims as BrowserAttachTicketClaims,
  type BrowserEngine,
  type BrowserSessionId,
  type BrowserSurfaceId,
  type HeldLocalProfile,
  type InitialPageReady,
  type LocalProfileBinding,
} from "@opensteer/protocol";
import { delay } from "@opensteer/shared/delay";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { AsyncMutex, LifecycleLanes, settleCleanup } from "./async.js";
import type {
  BrowserLauncher,
  BrowserPartitionKey,
  LaunchedBrowser,
  Viewport,
} from "./browser/backend.js";
import { BrowserController, type BrowserControllerSink } from "./browser/controller.js";
import { HostSignIns } from "./browser/host-sign-ins.js";
import type {
  NativePresentationSource,
  PresentedSurface,
  PresentedSurfaceEvent,
} from "./browser/presentation.js";
import { SessionFiles, sessionFilesRoot } from "./browser/session-files.js";
import type { BrowserLoginAuthority } from "./browser/sign-in.js";
import { TabSleeper, type TabSleepPass } from "./browser/tab-sleeper.js";
import { SurfaceLedger } from "./browser/surface-ledger.js";
import {
  PageOwnership,
  type BrowserPageDiagnostic,
  type PageEndReason,
} from "./browser/page-ownership.js";
import { BrowserRuntimeError, toBrowserRuntimeError } from "./errors.js";

import { LocalProfileStore, sameLocalBinding } from "./local-profile-store.js";
import { HostRelayAuthenticator } from "./passkeys/host-relay.js";
import type { AttachTicketVerifier } from "./security/attach-ticket.js";
import type { TabStreamDiagnostic, TabStreamSink } from "./stream/tab-stream.js";
export type BrowserRuntimeState = "closed" | "closing" | "idle" | "ready" | "starting";

const acquisitionTimeoutMs = 18_000;
const cleanupTimeoutMs = 2_000;
const shutdownTimeoutMs = 5_000;
/** Within the shutdown budget, after hosts close, for the last pages to be confirmed. */
const pageShutdownMs = 1_000;
/** One session's teardown on its profile lane, so a dying page never holds the lane. */
const sessionTeardownMs = 5_000;
export interface BrowserRuntimeOptions {
  memoryBudgetBytes?: number | undefined;
  initialViewport?: Viewport;
  launcher: BrowserLauncher;

  /**
   * The caller must own this root exclusively for the process lifetime (desktop
   * application lock or standalone OS lock). Only one live runtime may use it.
   */
  localProfiles?: { readonly root: string };
  runtimeId: string;
  /** Emptied on first use; each live session stages page-bound files beneath it. */
  sessionFilesRoot: string;
  /**
   * Authorizes and fills saved logins on the computer this runtime shares
   * with Opensteer Passwords. Absent on every runtime that cannot.
   */
  loginAuthority?: BrowserLoginAuthority;
  ticketVerifier: AttachTicketVerifier;
  onOpenTiming?: (diagnostic: BrowserOpenTiming) => void;
  /** Each reported sleep pass, with the runtime's native page counts. */
  onSleepPass?: (pass: TabSleepPass) => void;
  /** Page endings, sleep refusals, stuck closes, renderer crashes and exits. */
  onPageDiagnostic?: (diagnostic: BrowserPageDiagnostic) => void;
  /** Media stream retry scheduling and recovery events. */
  onStreamDiagnostic?: (diagnostic: TabStreamDiagnostic) => void;
  onHostCleanupFailure?: (diagnostic: {
    readonly kind: "fresh" | "local";
    readonly stage: string;
    readonly error: unknown;
  }) => void;
  onStartFailure?: (diagnostic: {
    readonly correlationId: string;
    readonly stage: string;
    readonly error: unknown;
  }) => void;
}

export interface BrowserOpenTiming {
  readonly correlationId: string;
  readonly stage: "lane-wait" | "profile-acquire" | "root-page-ready" | "navigation-submitted";
  readonly elapsedMs: number;
  readonly elapsedSinceStartMs: number;
  readonly acquisition?: "warm" | "cold" | "guest";
}

export interface BrowserRuntimeHealth {
  wireVersion: 2;
  mobileViewport: 1;
  tabPreview: 1;
  standardCdp: 1;
  standardCdpLineage: 1;
  standardCdpDefaults: 1;
  connectionCommands: 1;
  signInConsent: 1;
  wholeContextCdp?: 1;
  standardCdpLeaseRecovery: 1;
  standardCdpAttemptRecovery: 1;
  localProfileStorage?: { storageInstanceId: string; engine: BrowserEngine };
  profileHostCount: number;
  runtimeId: string;
  sessionCount: number;
  state: BrowserRuntimeState;
}

interface ActiveSession {
  claims: BrowserAttachTicketClaims;
  controller: BrowserController;
  files: SessionFiles;
  generation: number;
  host: BrowserHost;
  ledger: SurfaceLedger;
  sessionId: string;
  readonly presentations: Set<() => void>;
  reattachUntil?: ReturnType<typeof setTimeout>;
}

interface FreshHostIdentity {
  readonly key: BrowserPartitionKey;
  readonly kind: "fresh";
}

interface NativeHostIdentity {
  readonly key: BrowserPartitionKey;
  readonly kind: "local";
  readonly binding: LocalProfileBinding;
}
type BrowserHostIdentity = FreshHostIdentity | NativeHostIdentity;

export interface BrowserHost {
  acceptingSessions: boolean;
  lastUsed: number;
  passkeys: HostRelayAuthenticator | undefined;
  readonly passkeysEnabled: boolean;
  holdUntilClosed: boolean;
  browser: LaunchedBrowser;
  cleanup: { readonly result: Promise<void> } | null;
  disposal: Promise<void> | null;
  generation: number;
  identity: BrowserHostIdentity;
  onBrowserClose: () => void;
  quiesced: boolean;
  router: SessionCdpRouter;
  sessions: Map<string, ActiveSession>;
  readonly signIns: HostSignIns;
  readonly helperCancellation: AbortController;
  /**
   * Every session on a host shares its cookie jar, so sign-ins arriving through
   * different sessions apply one after another rather than interleaving their
   * read-then-write batches.
   */
  stateImports: AsyncMutex;
  readonly stateMutations: Map<Promise<void>, AbortSignal>;
}

/**
 * Profile identities share one host per profile; every fresh session gets its
 * own. Concurrent fresh sessions are normal, and their namespace is disjoint
 * from the profile namespace.
 */
function browserHostKey(claims: BrowserAttachTicketClaims): BrowserPartitionKey {
  return claims.identity.kind === "fresh"
    ? `session:${claims.sessionId}`
    : `profile:${claims.identity.binding.profileId}`;
}

export class BrowserAttachment {
  readonly initialPage?: InitialPageReady;
  private closePromise: Promise<void> | null = null;
  private readonly controller: BrowserController;
  private readonly detach: (confirmPages: boolean, restarting: boolean) => Promise<void>;

  readonly sessionId: string;

  constructor(
    sessionId: string,
    controller: BrowserController,
    detach: (confirmPages: boolean, restarting: boolean) => Promise<void>,
    initialPage?: InitialPageReady,
  ) {
    if (initialPage) this.initialPage = initialPage;
    this.sessionId = sessionId;
    this.controller = controller;
    this.detach = detach;
  }

  handle(frame: string | Buffer): Promise<void> {
    return this.controller.handleRaw(frame);
  }

  close(confirmPages = false, restarting = false): Promise<void> {
    this.closePromise ??= this.detach(confirmPages, restarting);
    return this.closePromise;
  }
}

/**
 * Supervises many Browser Hosts. One host owns one physical browser context —
 * a saved profile shared by its sessions, or one fresh session's throwaway
 * state. Each attach creates an isolated Browser Session inside its host.
 */
export class BrowserRuntime implements NativePresentationSource {
  private generation = 0;
  readonly standardCdpBootId = randomUUID();
  private readonly standardCdpLeases = new Map<
    BrowserPartitionKey,
    { generation: number; active?: { generation: number; client: StandardCdpAttachment } }
  >();
  private readonly standardCdpAttempts = new Map<
    string,
    { sessionId: BrowserSessionId; client: StandardCdpAttachment }
  >();
  private readonly stoppedStandardCdpAttempts = new Map<string, number>();
  /** Direct connections that were ended by time. The Home can ask about one more than once. */
  private readonly unknownStandardCdpEnds = new Set<string>();
  private readonly initialViewport: Viewport;
  private readonly launcher: BrowserLauncher;
  private readonly lanes = new LifecycleLanes<BrowserPartitionKey>();
  private readonly pendingSessions = new Set<string>();
  private usage = 0;
  private readonly onOpenTiming: NonNullable<BrowserRuntimeOptions["onOpenTiming"]>;
  private readonly localProfilesOptions: BrowserRuntimeOptions["localProfiles"];
  private localStore: LocalProfileStore | undefined;
  private unsubscribeLocalStore: (() => void) | undefined;
  private readonly localProfileListeners = new Set<() => void>();
  private readonly deletedProfiles = new Set<string>();
  private readonly deletions = new Map<
    string,
    {
      binding: LocalProfileBinding;
      deletionId: string;
      result: Promise<"pending-restart" | "deleted">;
    }
  >();
  private readonly initialOperations = new Map<
    string,
    { fingerprint: string; sessionId: string; result?: InitialPageReady }
  >();
  private readonly hosts = new Map<BrowserPartitionKey, BrowserHost>();
  private readonly runtimeId: string;
  private readonly sessionFilesRoot: string;
  private preparation: Promise<void> | undefined;
  private readonly onHostCleanupFailure: NonNullable<BrowserRuntimeOptions["onHostCleanupFailure"]>;
  private readonly onStartFailure: NonNullable<BrowserRuntimeOptions["onStartFailure"]>;
  private readonly onStreamDiagnostic: BrowserRuntimeOptions["onStreamDiagnostic"];
  private readonly sessions = new Map<string, ActiveSession>();

  private readonly sleeper: TabSleeper;
  /** Every native page this runtime holds, across sessions and hosts. */
  readonly pages: PageOwnership;
  private shuttingDown = false;
  private readonly attempts = new Set<AbortController>();
  private shutdownResult: Promise<void> | undefined;
  private readonly nativePresentations = new Set<{
    sessionId: string;
    surfaceId: BrowserSurfaceId;
    consumerToken: string | null;
  }>();
  private readonly loginAuthority: BrowserLoginAuthority | undefined;
  private state: BrowserRuntimeState = "idle";
  private readonly ticketVerifier: AttachTicketVerifier;

  constructor(options: BrowserRuntimeOptions) {
    this.initialViewport = options.initialViewport ?? {
      devicePixelRatio: 1,
      ...defaultBrowserViewport,
    };
    if (
      this.initialViewport.devicePixelRatio !== 1 ||
      !browserFrameFits(
        this.initialViewport.width,
        this.initialViewport.height,
        this.initialViewport.devicePixelRatio,
      )
    ) {
      throw new TypeError("The initial browser viewport is invalid.");
    }
    this.launcher = options.launcher;

    this.pages = new PageOwnership({ onDiagnostic: options.onPageDiagnostic });
    this.sleeper = new TabSleeper({
      memoryBudgetBytes: options.memoryBudgetBytes,
      hostCost: this.launcher.hostCost,
      rendererUsage: this.launcher.rendererUsage?.bind(this.launcher),
      memoryPressure: this.launcher.memoryPressure?.bind(this.launcher),
      onPass: options.onSleepPass,
      pageCounts: () => this.pages.counts(),
      untabbedPages: () => {
        const { provisional, closing } = this.pages.counts().states;
        return provisional + closing;
      },
      hosts: () =>
        [...this.hosts.values()].map((host) => ({
          key: host.identity.key,
          kind: host.identity.kind,
          lastUsed: host.lastUsed,
          sessionIds: [...host.sessions.keys()],
          blocked:
            !host.acceptingSessions ||
            host.holdUntilClosed ||
            host.stateMutations.size > 0 ||
            [...host.sessions.values()].some(
              (session) =>
                session.presentations.size > 0 || host.signIns.holdsSession(session.sessionId),
            ),
        })),
      retireHost: (key) =>
        this.retireHost(key).catch((error: unknown) =>
          this.reportHostCleanupFailure("fresh", "retire", error),
        ),
    });
    this.onOpenTiming = options.onOpenTiming ?? (() => {});
    this.onHostCleanupFailure =
      options.onHostCleanupFailure ??
      (({ kind, stage, error }) => {
        console.error("browser.host.cleanup.failed", {
          kind,
          stage,
          code: error instanceof BrowserRuntimeError ? error.code : "internal",
        });
      });
    this.localProfilesOptions = options.localProfiles;
    this.runtimeId = options.runtimeId;
    if (
      !path.isAbsolute(options.sessionFilesRoot) ||
      path.resolve(options.sessionFilesRoot) !== options.sessionFilesRoot
    ) {
      throw new TypeError("sessionFilesRoot must be an absolute normalized path.");
    }
    this.sessionFilesRoot = options.sessionFilesRoot;
    if (options.localProfiles) {
      const localRoot = options.localProfiles.root;
      if (!path.isAbsolute(localRoot) || path.resolve(localRoot) !== localRoot)
        throw new TypeError("localProfiles.root must be an absolute normalized path.");
      if (
        localRoot === this.sessionFilesRoot ||
        localRoot.startsWith(this.sessionFilesRoot + path.sep) ||
        (this.sessionFilesRoot.startsWith(localRoot + path.sep) &&
          this.sessionFilesRoot !== sessionFilesRoot(localRoot))
      )
        throw new TypeError("Local profiles and disposable session files must use separate roots.");
    }
    this.loginAuthority = options.loginAuthority;
    this.onStreamDiagnostic = options.onStreamDiagnostic;
    this.ticketVerifier = options.ticketVerifier;
    this.onStartFailure =
      options.onStartFailure ??
      ((diagnostic) => {
        console.error("browser.session.start.failed", {
          correlationId: diagnostic.correlationId,
          stage: diagnostic.stage,
          code:
            diagnostic.error instanceof BrowserRuntimeError ? diagnostic.error.code : "internal",
        });
      });
  }

  health(): BrowserRuntimeHealth {
    return {
      wireVersion: 2,
      mobileViewport: 1,
      tabPreview: 1,
      standardCdp: 1,
      standardCdpLineage: 1,
      standardCdpDefaults: 1,
      connectionCommands: 1,
      signInConsent: 1,
      standardCdpLeaseRecovery: 1,
      standardCdpAttemptRecovery: 1,
      ...(this.launcher.hostCost === "process" && this.localProfileStorage?.engine === "chromium"
        ? { wholeContextCdp: 1 as const }
        : {}),
      ...(this.localProfileStorage
        ? {
            localProfileStorage: this.localProfileStorage,
          }
        : {}),
      profileHostCount: this.hosts.size,
      runtimeId: this.runtimeId,
      sessionCount: this.sessions.size,
      state: this.state,
    };
  }

  prepare(): Promise<void> {
    if (this.shuttingDown || this.state === "closed")
      return Promise.reject(new Error("The Browser Runtime is shutting down."));
    if (this.preparation) return this.preparation;
    const preparing = (async () => {
      let acquired: LocalProfileStore | undefined;
      try {
        if (this.localProfilesOptions && this.launcher.localProfiles) {
          let waiting = true;
          const acquiring = LocalProfileStore.acquire(
            this.localProfilesOptions.root,
            this.launcher.localProfiles.engine,
          );
          void acquiring.then(
            (store) => {
              if (!waiting) void store.close();
            },
            () => undefined,
          );
          try {
            acquired = await withTimeout(acquiring, 5_000, {
              timeoutError: () => new Error("Native profile root setup timed out."),
            });
          } catch (error) {
            waiting = false;
            throw error;
          }
          if (this.shuttingDown) throw new Error("Browser Runtime is shutting down.");
          this.localStore = acquired;
          this.unsubscribeLocalStore?.();
          this.unsubscribeLocalStore = acquired.onChanged(() => this.notifyLocalProfilesChanged());
          this.notifyLocalProfilesChanged();
        }
        for (let attempt = 0; ; attempt += 1) {
          try {
            // This root contains only sessions from an earlier runtime. No
            // session is admitted until preparation finishes.
            await rm(this.sessionFilesRoot, { force: true, recursive: true });
            await mkdir(this.sessionFilesRoot, { mode: 0o700, recursive: true });
            break;
          } catch (error) {
            if (attempt >= 2 || !["EBUSY", "EMFILE", "ENFILE"].includes(nodeErrorCode(error) ?? ""))
              throw error;
            await delay(100 * 2 ** attempt);
          }
        }
        await withTimeout(Promise.resolve(this.launcher.prepare?.()), 5_000, {
          timeoutError: () => new Error("Browser engine setup timed out."),
        });
        if (this.shuttingDown) throw new Error("Browser Runtime is shutting down.");
      } catch (error) {
        if (this.localStore === acquired) {
          this.unsubscribeLocalStore?.();
          this.unsubscribeLocalStore = undefined;
          this.localStore = undefined;
          this.notifyLocalProfilesChanged();
        }
        await acquired?.close();
        throw error;
      }
    })();
    this.preparation = preparing;
    void preparing.catch(() => {
      if (this.preparation === preparing) this.preparation = undefined;
    });
    return this.preparation;
  }

  hasSession(sessionId: BrowserSessionId): boolean {
    return !this.shuttingDown && this.sessions.has(sessionId);
  }

  presentSurface(
    sessionId: BrowserSessionId,
    surfaceId: BrowserSurfaceId,
    nativeHolder?: string,
  ): PresentedSurface | null {
    const session = this.sessions.get(sessionId);
    session?.ledger.demand(surfaceId);
    const binding = session?.ledger.binding(surfaceId);
    if (this.shuttingDown || !session || !binding || binding.page.isClosed()) return null;
    const listeners = new Set<(event: PresentedSurfaceEvent) => void>();
    const sizeHolders = new Set(nativeHolder ? [nativeHolder] : []);
    let released = false;
    const native = { sessionId, surfaceId, consumerToken: null as string | null };
    this.nativePresentations.add(native);
    session.controller.setNativePresented(surfaceId, true);
    session.ledger.touch(surfaceId, true);
    const release = (localHolders: Iterable<string> = []) => {
      if (released) return;
      released = true;
      this.nativePresentations.delete(native);
      const stillPresented = [...this.nativePresentations].some(
        (entry) => entry.sessionId === sessionId && entry.surfaceId === surfaceId,
      );
      if (!stillPresented) session.controller.setNativePresented(surfaceId, false);
      this.sleeper.poke();
      unsubscribe();
      for (const holder of localHolders) sizeHolders.add(holder);
      for (const holder of sizeHolders) session.ledger.releaseViewportHolder(holder, surfaceId);
      session.presentations.delete(closed);
      binding.page.offClose(closed);
      listeners.clear();
    };
    const closed = () => {
      if (released) return;
      const recipients = [...listeners];
      release();
      for (const listener of recipients) listener({ type: "closed" });
    };
    const unsubscribe = session.ledger.subscribe((event) => {
      if (
        event.type === "closed" ||
        (event.type === "changed" && event.change === "closed" && event.surface.id === surfaceId)
      )
        closed();
      if (event.type === "geometry" && event.surfaceId === surfaceId) {
        for (const listener of listeners) {
          listener({
            geometry: event.geometry,
            geometryRevision: event.geometryRevision,
            sizeHolder: event.sizeHolder,
            type: "geometry",
          });
        }
      }
    });
    binding.page.onClose(closed);
    session.presentations.add(closed);
    return {
      passkeyInput: (consumerToken) => {
        if (!released && session.claims.passkeys === 1)
          session.host.passkeys?.record(
            binding.targetId,
            consumerToken ? { person: consumerToken } : "unknown",
          );
      },
      viewerInput: (consumerToken) => {
        if (!released) {
          native.consumerToken = consumerToken;
          session.ledger.recordViewerInput(surfaceId, consumerToken, true);
        }
      },
      page: binding.page,
      sessionId,
      surfaceId,
      follow: (size, holder = nativeHolder) => {
        if (released)
          return Promise.reject(
            new BrowserRuntimeError("not_found", "The presentation is released."),
          );
        if (holder) sizeHolders.add(holder);
        return session.controller.followPresentedSurface(
          surfaceId,
          () => (released ? null : typeof size === "function" ? size() : size),
          holder,
        );
      },
      adoptViewportHolder: (holder) => {
        if (released || !nativeHolder) return;
        sizeHolders.add(holder);
        session.ledger.transferViewportHolder(surfaceId, nativeHolder, holder);
      },
      geometry: () => (released ? null : session.ledger.appliedGeometry(surfaceId)),
      onEvent: (listener) => {
        if (!released) listeners.add(listener);
        return () => listeners.delete(listener);
      },
      release,
    };
  }

  get localProfileStorage(): { storageInstanceId: string; engine: BrowserEngine } | undefined {
    return this.localStore && !this.shuttingDown
      ? { storageInstanceId: this.localStore.storageInstanceId, engine: this.localStore.engine }
      : undefined;
  }

  onLocalProfilesChanged(listener: () => void): () => void {
    this.localProfileListeners.add(listener);
    return () => {
      this.localProfileListeners.delete(listener);
    };
  }

  protected notifyLocalProfilesChanged(): void {
    for (const listener of this.localProfileListeners) {
      try {
        listener();
      } catch {
        // Profile listeners never disrupt runtime lifecycle.
      }
    }
  }

  async readyLocalProfileIds(): Promise<readonly string[]> {
    if (this.shuttingDown || this.state === "closed") return [];
    await this.prepare();
    if (!this.localStore || this.shuttingDown) return [];
    const inventory = await this.localStore.inventory();
    return inventory
      .filter(
        (claim) => claim.phase === "ready" && !this.deletedProfiles.has(claim.binding.profileId),
      )
      .map((claim) => claim.binding.profileId)
      .sort();
  }

  async localProfileInventory(): Promise<HeldLocalProfile[]> {
    await this.prepare();
    if (!this.localStore)
      throw new BrowserRuntimeError("conflict", "Native profiles are unavailable.");
    return this.localStore.inventory();
  }

  deleteLocalProfile(
    binding: LocalProfileBinding,
    deletionId: string,
  ): Promise<"pending-restart" | "deleted"> {
    if (this.shuttingDown)
      return Promise.reject(
        new BrowserRuntimeError("conflict", "The Browser Runtime is shutting down."),
      );
    // Fence immediately, before waiting for already admitted page work.
    if (
      !this.localStore ||
      binding.storageInstanceId !== this.localStore.storageInstanceId ||
      binding.engine !== this.localStore.engine
    )
      return Promise.reject(
        new BrowserRuntimeError(
          "conflict",
          "The deletion belongs to another local storage instance.",
        ),
      );
    const previous = this.deletions.get(binding.profileId);
    if (previous) {
      if (previous.deletionId !== deletionId || !sameLocalBinding(previous.binding, binding))
        return Promise.reject(
          new BrowserRuntimeError(
            "conflict",
            "A different profile deletion already owns this binding.",
          ),
        );
      return previous.result;
    }
    this.deletedProfiles.add(binding.profileId);
    this.notifyLocalProfilesChanged();
    const store = this.localStore;
    const durable = store.tombstone(binding, deletionId);
    void durable.catch(() => undefined);
    const result = this.lanes.run(`profile:${binding.profileId}`, async () => {
      const claim = await durable;
      const engine = this.launcher.localProfiles!;
      const host = this.hosts.get(`profile:${binding.profileId}`);
      if (host) {
        if (host.identity.kind !== "local" || !sameLocalBinding(host.identity.binding, binding))
          throw new BrowserRuntimeError(
            "conflict",
            "The deletion binding does not match the browser host.",
          );
        host.helperCancellation.abort();
        await this.cleanupHost(host, "profile-closed");
      }
      if (claim.erasure === "deleted") return "deleted" as const;
      const released = await engine.release(store.directory(binding));
      if (released === "retained-until-exit") {
        store.retainDirectory(binding);
        return "pending-restart" as const;
      }
      await store.erase(binding, deletionId);
      return "deleted" as const;
    });
    const deletion = { binding, deletionId, result };
    this.deletions.set(binding.profileId, deletion);
    void result.catch(() => {
      if (this.deletions.get(binding.profileId) === deletion)
        this.deletions.delete(binding.profileId);
    });
    return result;
  }

  /**
   * The start a direct connection has ended in, as the Home takes it: another one than the Home
   * knows says that the end is not known, in every version of the Home.
   */
  private standardCdpEndedIn(connection: string): string {
    return this.unknownStandardCdpEnds.has(connection) ? randomUUID() : this.standardCdpBootId;
  }

  async reconcileStandardCdpLease(lease?: StandardCdpLeaseReconciliation) {
    if (lease) {
      const hostKey = `profile:${lease.profileId}` as const;
      const state = this.standardCdpLeases.get(hostKey) ?? { generation: 0 };
      state.generation = Math.max(state.generation, lease.generation);
      this.standardCdpLeases.set(hostKey, state);
      const active = state.active;
      if (active?.generation === lease.generation) {
        active.client.close();
        await active.client.settled;
      }
      return { runtimeBootId: this.standardCdpEndedIn(`${hostKey}:${lease.generation}`) };
    }
    return { runtimeBootId: this.standardCdpBootId };
  }

  async reconcileStandardCdpAttempt(attempt: StandardCdpAttemptReconciliation) {
    if (attempt.runtimeBootId === this.standardCdpBootId) {
      const active = this.standardCdpAttempts.get(attempt.attachmentId);
      if (active && active.sessionId !== attempt.sessionId)
        throw new BrowserRuntimeError(
          "forbidden",
          "The CDP attachment belongs to another session.",
        );
      const now = Date.now();
      for (const [id, expiresAt] of this.stoppedStandardCdpAttempts)
        if (expiresAt <= now) this.stoppedStandardCdpAttempts.delete(id);
      const expiresAt = Date.parse(attempt.operationExpiresAt);
      if (expiresAt > now) this.stoppedStandardCdpAttempts.set(attempt.attachmentId, expiresAt);
      if (active) {
        active.client.close();
        await active.client.settled;
      }
    }
    return {
      runtimeBootId: this.standardCdpEndedIn(attempt.attachmentId),
      attachmentId: attempt.attachmentId,
    };
  }

  /** A signed raw CDP ticket attaches to a live Browser Session without taking its lifecycle lease. */
  async attachStandardCdp(
    ticket: string,
    onOverflow: () => void,
    signal: AbortSignal,
  ): Promise<StandardCdpAttachment & { readonly mode?: StandardCdpMode }> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(acquisitionTimeoutMs)]);
    const claims = await waitForAcquisition(
      this.ticketVerifier.verify(ticket, { runtimeId: this.runtimeId }),
      deadline,
    );
    if (!claims.standardCdp || claims.access !== "read-write" || claims.initialNavigation)
      throw new BrowserRuntimeError("forbidden", "This ticket does not authorize standard CDP.");
    const mode = claims.standardCdp;
    const hostKey = browserHostKey(claims);
    return this.lanes.run(hostKey, async () => {
      deadline.throwIfAborted();

      const active = this.sessions.get(claims.sessionId);
      if (
        this.shuttingDown ||
        !active ||
        // The Home asked to end it: no channel of any kind is admitted to it again.

        !active.host.acceptingSessions ||
        active.host.identity.key !== hostKey ||
        active.claims.subject !== claims.subject ||
        Date.parse(claims.operationExpiresAt) <= Date.now() ||
        (claims.identity.kind === "profile-local" &&
          (active.host.identity.kind !== "local" ||
            !sameLocalBinding(active.host.identity.binding, claims.identity.binding)))
      )
        throw new BrowserRuntimeError(
          "forbidden",
          "This ticket does not authorize a live Browser Session.",
        );
      const attempt = claims.standardCdpAttempt;
      if (
        attempt &&
        (mode !== "session" ||
          attempt.runtimeBootId !== this.standardCdpBootId ||
          this.stoppedStandardCdpAttempts.has(attempt.attachmentId) ||
          this.standardCdpAttempts.has(attempt.attachmentId))
      )
        throw new BrowserRuntimeError("forbidden", "This browser attachment has ended.");
      const wholeContext = claims.standardCdp === "whole-context";
      const exclusive = claims.standardCdpLease;
      const state = this.standardCdpLeases.get(hostKey);
      if (
        wholeContext &&
        (claims.identity.kind !== "profile-local" ||
          !exclusive ||
          exclusive.bootId !== this.standardCdpBootId ||
          state?.active !== undefined ||
          exclusive.generation <= (state?.generation ?? 0))
      )
        throw new BrowserRuntimeError(
          "forbidden",
          "Whole-context CDP requires an exclusive saved profile.",
        );
      const client = active.controller.openStandardCdp(
        wholeContext,
        onOverflow,
        claims.standardCdpLineage,
        claims.signInConsent === 1,
      );

      if (attempt) {
        this.standardCdpAttempts.set(attempt.attachmentId, { sessionId: claims.sessionId, client });
        void client.settled.then((end) => {
          if (end) this.unknownStandardCdpEnds.add(attempt.attachmentId);
          this.standardCdpAttempts.delete(attempt.attachmentId);
        });
      }
      if (wholeContext && exclusive) {
        const entry = { generation: exclusive.generation, client };
        const lease = { generation: exclusive.generation, active: entry };
        this.standardCdpLeases.set(hostKey, lease);
        void client.settled.then((end) => {
          if (end) this.unknownStandardCdpEnds.add(`${hostKey}:${exclusive.generation}`);
          const current = this.standardCdpLeases.get(hostKey);
          if (current?.active === entry) delete current.active;
        });
      }
      return { ...client, mode };
    });
  }

  async attach(
    ticket: string,
    sink: BrowserControllerSink,
    options: {
      passkeys?: boolean;
      signal?: AbortSignal;
      waitForCleanup?: boolean;
    } = {},
  ): Promise<BrowserAttachment> {
    const cancellation = new AbortController();
    this.attempts.add(cancellation);
    const abort = () => cancellation.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    const timer = setTimeout(
      () =>
        cancellation.abort(
          new BrowserRuntimeError(
            "conflict",
            "Opening this browser timed out. Retry or close the tab.",
            { retryable: true, reason: "browser-open.timeout" },
          ),
        ),
      acquisitionTimeoutMs,
    );
    timer.unref?.();
    const signal = cancellation.signal;
    const wait = <T>(operation: Promise<T>) => waitForAcquisition(operation, signal);
    try {
      const attempt = this.attachAttempt(ticket, sink, options, signal);
      return await (options.waitForCleanup ? attempt : wait(attempt));
    } finally {
      clearTimeout(timer);
      this.attempts.delete(cancellation);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  private async attachAttempt(
    ticket: string,
    sink: BrowserControllerSink,
    options: NonNullable<Parameters<BrowserRuntime["attach"]>[2]>,
    parentSignal: AbortSignal,
  ): Promise<BrowserAttachment> {
    let signal = parentSignal;
    const wait = <T>(operation: Promise<T>) => waitForAcquisition(operation, signal);
    const started = performance.now();
    let correlationId = "unverified";
    const timing = (
      stage: BrowserOpenTiming["stage"],
      since: number,
      acquisition?: BrowserOpenTiming["acquisition"],
    ) => {
      const now = performance.now();
      try {
        this.onOpenTiming({
          correlationId,
          stage,
          elapsedMs: now - since,
          elapsedSinceStartMs: now - started,
          ...(acquisition ? { acquisition } : {}),
        });
      } catch {
        // Diagnostics cannot change browser ownership or readiness.
      }
    };
    const verified = await wait(this.ticketVerifier.verify(ticket, { runtimeId: this.runtimeId }));

    if (verified.standardCdp)
      throw new BrowserRuntimeError("forbidden", "This ticket is for the standard CDP endpoint.");
    const claims = options.passkeys ? verified : { ...verified, passkeys: undefined };
    if (claims.wireVersion !== 2)
      throw new BrowserRuntimeError(
        "conflict",
        "Update this Browser Runtime to use the current browser contract.",
      );
    correlationId = claims.initialNavigation?.operationKey ?? claims.sessionId;
    const remaining = Math.min(
      acquisitionTimeoutMs,
      claims.remainingBudgetMs,
      Date.parse(claims.operationExpiresAt) - Date.now(),
    );
    if (remaining <= 0)
      throw new BrowserRuntimeError("conflict", "The browser opening authority expired.", {
        reason: "browser-open.timeout",
      });
    signal = AbortSignal.any([parentSignal, AbortSignal.timeout(remaining)]);
    const hostKey = browserHostKey(claims);
    const queued = performance.now();

    return this.lanes.run(hostKey, async () => {
      timing("lane-wait", queued);
      signal.throwIfAborted();

      if (this.shuttingDown || this.state === "closed") {
        throw new BrowserRuntimeError("conflict", "The Browser Runtime is shutting down.");
      }
      if (!/^[A-Za-z0-9_-]{1,128}$/u.test(claims.sessionId))
        throw new BrowserRuntimeError("bad_message", "The Browser Session ID is invalid.");
      const operationKey = claims.initialNavigation
        ? `${claims.subject}:${claims.initialNavigation.operationKey}`
        : undefined;
      const fingerprint = JSON.stringify({
        sessionId: claims.sessionId,
        identity: claims.identity.kind === "profile-local" ? claims.identity.binding : "fresh",
        navigation: claims.initialNavigation,
      });
      const previous = operationKey ? this.initialOperations.get(operationKey) : undefined;
      const active = previous && this.sessions.get(previous.sessionId);

      if (claims.reattach && active?.sessionId !== claims.sessionId)
        throw new BrowserRuntimeError("not_found", "The browser session has ended.");
      if (
        claims.identity.kind !== "fresh" &&
        this.deletedProfiles.has(hostKey.slice("profile:".length))
      )
        throw new BrowserRuntimeError("conflict", "This browser profile has been deleted.");
      if (previous) {
        if (previous.fingerprint !== fingerprint || !active || !previous.result)
          throw new BrowserRuntimeError(
            "conflict",
            "The initial browser operation already has an outcome; it cannot start another browser.",
          );
        this.sleeper.resetSessionState(active.sessionId);
        if (active.reattachUntil) {
          if (claims.actor !== "person" || active.claims.actor !== "person")
            throw new BrowserRuntimeError(
              "forbidden",
              "This browser is reconnecting for the person.",
            );
          const [root, ...others] = active.ledger.resumeAfterRelayRestart();
          if (!root) throw new BrowserRuntimeError("not_found", "The browser page closed.");
          const router = active.host.router;
          try {
            router.registerSession(
              active.sessionId,
              root,
              active.ledger.resolveTarget.bind(active.ledger),
              active.files.root,
            );
            for (const target of others) router.claimTarget(active.sessionId, target);
            const controller = this.createController(
              active.host,
              claims,
              active.files,
              active.ledger,
              sink,
            );
            active.controller = controller;
            await wait(controller.start());
          } catch (error) {
            await router.unregisterSession(active.sessionId);
            throw error;
          }
          clearTimeout(active.reattachUntil);
          delete active.reattachUntil;
        } else {
          await wait(active.controller.reattach(sink));
        }
        active.generation = ++this.generation;
        const generation = active.generation;
        return new BrowserAttachment(
          active.sessionId,
          active.controller,
          (confirmPages, restarting) =>
            this.detach(active.sessionId, generation, confirmPages, restarting),
          previous.result,
        );
      }
      if (this.sessions.has(claims.sessionId) || this.pendingSessions.has(claims.sessionId))
        throw new BrowserRuntimeError("conflict", "The Browser Session is already attached.");
      this.pendingSessions.add(claims.sessionId);
      if (operationKey)
        this.initialOperations.set(operationKey, { fingerprint, sessionId: claims.sessionId });
      try {
        try {
          await wait(this.prepare());
        } catch (error) {
          throw this.startFailure(claims.sessionId, "runtime-preparation", error);
        }
        if (claims.identity.kind === "profile-local" && !this.localStore)
          throw new BrowserRuntimeError(
            "conflict",
            "Native browser profile storage is unavailable.",
          );
        const files = new SessionFiles(path.join(this.sessionFilesRoot, claims.sessionId));
        this.state = "starting";

        const acquiring = performance.now();
        let pageStarting = acquiring;
        let host = this.hosts.get(hostKey);
        let createdHost = false;
        let ledger: SurfaceLedger | null = null;
        let controller: BrowserController | null = null;
        let rootPage = null as Awaited<ReturnType<LaunchedBrowser["context"]["createPage"]>> | null;
        const sessionGeneration = ++this.generation;
        let stage = "profile-state";
        try {
          const acquired = await this.acquireHost(claims, hostKey, signal);
          if (!acquired.host) throw new Error("Browser acquisition returned no host.");
          host = acquired.host;
          createdHost = acquired.createdHost;
          signal.throwIfAborted();
          const acquisition = acquired.acquisition;
          timing("profile-acquire", acquiring, acquisition);
          pageStarting = performance.now();
          stage = "profile-admission";
          await wait(Promise.resolve(host.browser.profile?.admit(signal)));
          if (
            signal.aborted ||
            this.shuttingDown ||
            (claims.identity.kind !== "fresh" &&
              this.deletedProfiles.has(hostKey.slice("profile:".length)))
          )
            throw new BrowserRuntimeError(
              "conflict",
              "This browser profile has been deleted or stopped.",
            );
          if (host.router.hasExclusiveContextClient)
            throw new BrowserRuntimeError(
              "conflict",
              "This browser profile has a whole-context CDP attachment.",
            );
          stage = "page-create";
          // A new host's launch page is this session's root unless another already owns it.
          const launchPage = createdHost ? host.browser.context.pages()[0] : undefined;
          if (launchPage && this.pages.claim(launchPage, claims.sessionId)) rootPage = launchPage;
          else {
            // Owned by this session from its handle on; rollback ends it.
            const context = host.browser.context;
            const creation = this.pages.create(
              claims.sessionId,
              null,
              "open-failed",
              (own, signal) => context.createPage({ own, signal }),
            );
            rootPage = await wait(creation.page);
          }

          signal.throwIfAborted();
          stage = "session-initialize";
          const sessionRouter = host.router;
          ledger = new SurfaceLedger(host.browser.context, {
            pages: this.pages,
            sessionId: claims.sessionId,
            creationOrigin: claims.creationOrigin,
            navigationVersion: claims.navigationVersion,
            beforeResize: async (surfaceId) =>
              (this.sessions.get(claims.sessionId)?.controller ?? controller)?.prepareResize(
                surfaceId,
              ),
            // Every page the session holds, a tab the person opened included, is
            // one its agents can list and attach to.
            claimTarget: (targetId, openerId, woke) =>
              sessionRouter.claimTarget(claims.sessionId, targetId, openerId, woke),
            claimPopup: (targetId, openerId, onEnd) =>
              sessionRouter.claimPopup(claims.sessionId, targetId, openerId, onEnd),
            releaseTarget: (targetId, asleep) =>
              sessionRouter.releaseTarget(claims.sessionId, targetId, asleep),
            // A person who started the browser from a view gets its first page
            // at that view's size, before anything loads there.
            initialViewport: claims.viewport
              ? { devicePixelRatio: 1, ...claims.viewport }
              : this.initialViewport,
            rootPages: [rootPage],
            ...(claims.tabRestoreVersion === 1 && claims.initialSurfaceId
              ? { initialSurfaceId: claims.initialSurfaceId }
              : {}),
          });
          sessionRouter.registerSession(
            claims.sessionId,
            await wait(rootPage.targetId()),
            ledger.resolveTarget.bind(ledger),
            files.root,
          );
          await wait(ledger.start());
          controller = this.createController(host, claims, files, ledger, sink);
          const active: ActiveSession = {
            claims,
            controller,
            files,
            generation: sessionGeneration,
            host,
            ledger,
            sessionId: claims.sessionId,
            presentations: new Set(),
          };

          host.sessions.set(claims.sessionId, active);
          this.sessions.set(claims.sessionId, active);
          const sleepContext = host.browser.context;
          this.sleeper.add(claims.sessionId, {
            ledger,
            restoreVersion: claims.tabRestoreVersion,
            sleepReady: () => sleepContext.sleepReady?.() ?? null,
            blocked: (id) =>
              [...this.nativePresentations].some(
                (p) => p.sessionId === claims.sessionId && p.surfaceId === id,
              )
                ? "native"
                : active.controller.sleepProtection(id),
          });
          stage = "session-snapshot";
          await wait(controller.start());
          timing("root-page-ready", pageStarting);
          let initialPage: InitialPageReady | undefined;
          if (claims.initialNavigation) {
            const navigating = performance.now();
            initialPage = controller.startInitialNavigation(rootPage, claims.initialNavigation);
            timing("navigation-submitted", navigating);
            this.initialOperations.set(operationKey!, {
              fingerprint,
              sessionId: claims.sessionId,
              result: initialPage,
            });
          }
          host.lastUsed = ++this.usage;
          this.state = "ready";
          return new BrowserAttachment(
            claims.sessionId,
            controller,
            (confirmPages, restarting) =>
              this.detach(claims.sessionId, sessionGeneration, confirmPages, restarting),
            initialPage,
          );
        } catch (error) {
          if (host) {
            host.sessions.delete(claims.sessionId);
            await boundedCleanup(host.router.unregisterSession(claims.sessionId)).catch(
              () => undefined,
            );
          }
          this.sleeper.remove(claims.sessionId);
          this.sessions.delete(claims.sessionId);
          await boundedCleanup(
            settleCleanup([
              async () => controller?.close(),
              async () => ledger?.closeOwnedPages("open-failed"),
              async () => ledger?.close(),
              () => files.dispose(),
              async () => {
                // Pages still being created or registered for this session end too.
                void this.pages.endSession(claims.sessionId, "open-failed");
                if (createdHost && host) await this.cleanupHost(host, "open-failed");
              },
            ]),
          ).catch((cleanupError: unknown) => {
            if (host)
              this.reportHostCleanupFailure(host.identity.kind, "session-rollback", cleanupError);
          });
          this.updateState();
          throw this.startFailure(correlationId, stage, error);
        }
      } finally {
        this.pendingSessions.delete(claims.sessionId);
      }
    });
  }

  private mediaSink: TabStreamSink | undefined;
  private readonly mediaControlListeners = new Map<number, (record: Uint8Array) => void>();
  private readonly delegateMediaSink: TabStreamSink = {
    sendRecord: (record) => {
      this.mediaSink?.sendRecord(record);
    },
    registerControl: (stream, onControl) => {
      this.mediaControlListeners.set(stream, onControl);
      return () => {
        if (this.mediaControlListeners.get(stream) === onControl) {
          this.mediaControlListeners.delete(stream);
        }
      };
    },
  };

  /** Shared binary media transport for loopback-connected producers (Playwright & Personal Runner). */
  get mediaTransport(): TabStreamSink {
    return this.delegateMediaSink;
  }

  /** Binds the binary loopback media sink used by non-utilityProcess (Playwright & Personal) streams. */
  setMediaSink(sink: TabStreamSink | undefined): void {
    this.mediaSink = sink;
    if (sink) {
      // Nudge every active stream to reset credit and emit fresh OPEN + CONFIG + IDR on pipe connect.
      for (const [stream, onControl] of this.mediaControlListeners) {
        onControl(encodeKeyReqRecord(stream, 0));
      }
    }
  }

  /** Routes an inbound Host `ACK` / `KEYREQ` / `RATE` binary record to its active stream. */
  handleMediaControl(raw: Uint8Array): void {
    let stream: number;
    try {
      stream = peekMediaRecord(raw).stream;
    } catch {
      return;
    }
    this.mediaControlListeners.get(stream)?.(raw);
  }

  private createController(
    host: BrowserHost,
    claims: BrowserAttachTicketClaims,
    files: SessionFiles,
    ledger: SurfaceLedger,
    sink: BrowserControllerSink,
  ): BrowserController {
    const hostBrowser = host.browser;
    const stateImports = host.stateImports;
    const stateHost = host;
    const controller = new BrowserController({
      sessionState: (state) => this.sleeper.setSessionState(claims.sessionId, state),
      loginAuthority: this.loginAuthority,
      onStreamDiagnostic: this.onStreamDiagnostic,
      nativePresentation: (surfaceId, consumerToken) => {
        const live = [...this.nativePresentations].filter(
          (presentation) =>
            presentation.sessionId === claims.sessionId && presentation.surfaceId === surfaceId,
        );
        return live.length === 1 && live[0]?.consumerToken === consumerToken;
      },
      passkeys: claims.passkeys === 1 ? host.passkeys : undefined,
      verifyOpenAuthority: (ticket) =>
        this.ticketVerifier.verify(ticket, { runtimeId: this.runtimeId }),

      cdpRouter: host.router,
      clipboard: hostBrowser.clipboard,
      clipboardWrites: hostBrowser.clipboardWrites,
      claims,
      files,
      ledger,
      replaceSiteCookies: (site, cookies, deadline) => {
        if (!stateHost.acceptingSessions) {
          throw new BrowserRuntimeError("conflict", "The browser host is shutting down.", {
            retryable: true,
          });
        }
        const mutation = stateImports.run(() => {
          deadline.throwIfAborted();
          return hostBrowser.replaceSiteCookies(site, cookies, deadline);
        });
        stateHost.stateMutations.set(mutation, deadline);
        const finished = () => {
          stateHost.stateMutations.delete(mutation);
        };
        void mutation.then(finished, finished);
        return mutation;
      },
      ...(hostBrowser.readCookies
        ? {
            readCookies: (deadline: AbortSignal) => {
              if (!stateHost.acceptingSessions) {
                throw new BrowserRuntimeError("conflict", "The browser host is shutting down.", {
                  retryable: true,
                });
              }
              return hostBrowser.readCookies!(deadline);
            },
          }
        : {}),
      siteStorage: hostBrowser.siteStorage,
      signIns: host.signIns,
      sink,
    });
    controller.setMediaSink(this.delegateMediaSink);
    return controller;
  }

  private async acquireHost(
    claims: BrowserAttachTicketClaims,
    hostKey: BrowserPartitionKey,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<{
    host: BrowserHost | undefined;
    createdHost: boolean;
    acquisition: BrowserOpenTiming["acquisition"];
  }> {
    const wait = <T>(operation: Promise<T>) => waitForAcquisition(operation, signal);
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (
        this.shuttingDown ||
        (claims.identity.kind !== "fresh" &&
          this.deletedProfiles.has(hostKey.slice("profile:".length)))
      )
        throw new BrowserRuntimeError(
          "conflict",
          "This browser profile has been deleted or stopped.",
        );
    };
    assertCurrent();
    let host = this.hosts.get(hostKey);
    let createdHost = false;
    let stage = "profile-state";
    let acquisition: BrowserOpenTiming["acquisition"] =
      claims.identity.kind === "profile-local" ? "cold" : "guest";
    try {
      const passkeysEnabled = claims.passkeys === 1;
      if (host && !host.acceptingSessions && host.disposal) {
        await wait(host.disposal).catch(() => undefined);
        host = this.hosts.get(hostKey);
        if (host && !host.acceptingSessions)
          throw new BrowserRuntimeError(
            "conflict",
            "The browser session is finishing its shutdown.",
            { retryable: true },
          );
        assertCurrent();
      }
      if (host && host.passkeysEnabled !== passkeysEnabled) {
        if (!host.acceptingSessions || host.sessions.size > 0) {
          throw new BrowserRuntimeError(
            "conflict",
            "The browser profile is in use with a different passkey mode. Close its sessions and retry.",
            { retryable: true },
          );
        }
        stage = "profile-close";
        host.holdUntilClosed = true;
        await wait(this.cleanupHost(host, "profile-closed"));
        host = undefined;
        stage = "profile-state";
      }
      if (!host) {
        let localDirectory: string | undefined;
        if (claims.identity.kind === "profile-local") {
          const identity = claims.identity;
          localDirectory = await this.localStore!.provision(
            identity.binding,
            identity.initialized,
            (directory) =>
              this.launcher.localProfiles!.createFiles(directory, identity.binding, signal),
            signal,
          );
        }
        assertCurrent();
        stage = "context-launch";
        const passkeys =
          claims.passkeys === 1
            ? new HostRelayAuthenticator((targetId) => {
                for (const session of this.sessions.values()) {
                  if (session.host.identity.key !== hostKey || session.claims.passkeys !== 1)
                    continue;
                  const surfaceId = session.ledger.surfaceIdForTarget(targetId);
                  if (surfaceId)
                    return {
                      sessionId: session.sessionId,
                      surfaceId,
                      send: (message) => {
                        void session.controller
                          .sendPasskey(message)
                          .catch(() => passkeys?.disconnect(session.sessionId));
                      },
                    };
                }
                return undefined;
              })
            : undefined;
        if (localDirectory && claims.identity.kind === "profile-local")
          this.localStore!.engineOwnsDirectory(claims.identity.binding);
        const launching = this.launcher.launch(
          {
            ...(passkeys ? { authenticator: passkeys } : {}),
            initialViewport: this.initialViewport,
            remainingBudgetMs: Math.max(
              1,
              Math.min(
                claims.remainingBudgetMs,
                Date.parse(claims.operationExpiresAt) - Date.now(),
              ),
            ),
            partitionKey: hostKey,
            ...("sessionId" in claims ? { sessionId: claims.sessionId } : {}),
            storage:
              claims.identity.kind === "profile-local" && localDirectory
                ? { kind: "local", binding: claims.identity.binding, directory: localDirectory }
                : { kind: "guest" },
          },
          signal,
        );
        void launching.then(
          (browser) => {
            if (signal.aborted)
              void boundedCleanup(browser.close()).catch((error: unknown) =>
                this.reportHostCleanupFailure(
                  claims.identity.kind === "profile-local" ? "local" : "fresh",
                  "cancelled-launch",
                  error,
                ),
              );
          },
          () => undefined,
        );
        const browser = await wait(launching);
        this.pages.adopt(browser.context);
        assertCurrent();
        const generation = ++this.generation;
        const stateImports = new AsyncMutex();
        const router = new SessionCdpRouter(browser.cdp);
        const onBrowserClose = () => {
          // Signal controllers before waiting for this profile's lifecycle
          // lane: detach may already be waiting on dead Chromium CDP.
          for (const session of host?.sessions.values() ?? []) {
            endPresentations(session);
            session.controller.browserDisconnected();
          }
          void this.closeHost(hostKey, generation).catch((error: unknown) =>
            this.reportHostCleanupFailure(launchedHost.identity.kind, "browser-close", error),
          );
        };
        const launchedHost: BrowserHost = {
          passkeys,
          passkeysEnabled,
          holdUntilClosed: false,
          acceptingSessions: true,
          lastUsed: ++this.usage,
          browser,
          cleanup: null,
          disposal: null,
          generation,
          identity:
            claims.identity.kind === "profile-local"
              ? { key: hostKey, kind: "local", binding: claims.identity.binding }
              : { key: hostKey, kind: "fresh" },
          onBrowserClose,
          quiesced: false,
          router,
          sessions: new Map(),
          signIns: new HostSignIns({
            authority: this.loginAuthority,
            runtimeId: this.runtimeId,
          }),
          stateImports,
          helperCancellation: new AbortController(),
          stateMutations: new Map(),
        };
        host = launchedHost;
        browser.onClose(onBrowserClose);
        // The pressure rule also runs as each page is created, not only on its timer (C9), and a
        // page Chromium opened (a popup, a new-tab link) counts as new growth like one we open (Q4).
        if (this.launcher.memoryPressure) {
          browser.context.beforeCreatePage = (signal) => this.sleeper.beforePageOpen(signal);
          browser.context.onPage(() => this.sleeper.notePageArrived());
        }
        this.hosts.set(hostKey, host);
        createdHost = true;
        await wait(Promise.resolve(browser.profile?.ready()));
        assertCurrent();
      } else {
        if (claims.identity.kind === "profile-local") {
          await this.localStore!.requireReady(claims.identity.binding);
        }
        if (
          host.identity.kind === "local" &&
          (claims.identity.kind !== "profile-local" ||
            !sameLocalBinding(host.identity.binding, claims.identity.binding))
        )
          throw new BrowserRuntimeError("conflict", "The browser host binding does not match.");
        if (!host.acceptingSessions) {
          throw new BrowserRuntimeError(
            "conflict",
            "The browser session is finishing its shutdown.",
            { retryable: true },
          );
        }
        acquisition = "warm";
      }

      assertCurrent();
      return { host, createdHost, acquisition };
    } catch (error) {
      if (createdHost && host) {
        const { kind } = host.identity;
        await boundedCleanup(this.cleanupHost(host, "open-failed")).catch((error: unknown) =>
          this.reportHostCleanupFailure(kind, "acquire-rollback", error),
        );
      }
      this.updateState();
      throw this.startFailure("sessionId" in claims ? claims.sessionId : hostKey, stage, error);
    }
  }

  private reportHostCleanupFailure(kind: "fresh" | "local", stage: string, error: unknown): void {
    try {
      this.onHostCleanupFailure({ kind, stage, error });
    } catch {
      // Reporting cannot change browser ownership.
    }
  }

  private startFailure(correlationId: string, stage: string, error: unknown): BrowserRuntimeError {
    if (error instanceof BrowserRuntimeError && error.reason?.startsWith("session-start."))
      return error;
    try {
      this.onStartFailure({ correlationId, stage, error });
    } catch {
      /* Reporting cannot change session ownership or cleanup. */
    }
    const normalized = toBrowserRuntimeError(error);
    if (normalized.code !== "internal") return normalized;
    return new BrowserRuntimeError(
      normalized.code,
      `Browser Session ${correlationId} could not initialize (${stage}).`,
      { cause: error, retryable: false, reason: `session-start.${stage}` },
    );
  }

  shutdown(): Promise<void> {
    this.sleeper.close();

    if (this.shutdownResult) return this.shutdownResult;
    this.shuttingDown = true;
    this.unsubscribeLocalStore?.();
    this.unsubscribeLocalStore = undefined;
    this.notifyLocalProfilesChanged();
    // Refuse new replay-ledger writes immediately and drain any in-flight writeAtomic before
    // shutdown() resolves, so stopping or cleaning up the state directory never races the ledger.
    const ticketsClosed = this.ticketVerifier.close?.();
    void ticketsClosed?.catch(() => undefined);
    for (const attempt of this.attempts) attempt.abort();
    for (const host of this.hosts.values()) {
      host.acceptingSessions = false;
      host.helperCancellation.abort();
      for (const session of host.sessions.values()) endPresentations(session);
    }
    this.state = "closing";
    const operation = (async () => {
      try {
        await this.lanes.drain();
        await this.preparation?.catch(() => undefined);
        const results = await Promise.allSettled(
          [...this.hosts.values()].map((host) => this.cleanupHost(host, "runtime-shutdown")),
        );
        const failures = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        // Every page still held is asked again. Pages still unconfirmed are reported
        // and stay owned, but never fail the shutdown: the engine's own teardown and a
        // supervisor restart must still run after it.
        await this.pages.shutdown(pageShutdownMs);
        if (failures.length)
          throw new AggregateError(
            failures,
            `Browser resources could not be closed: ${failures.map((error) => (error instanceof Error ? error.message : String(error))).join("; ")}`,
          );
        this.hosts.clear();
        this.sessions.clear();
      } finally {
        try {
          await ticketsClosed;
        } finally {
          // A failed shutdown (Chromium died under it) still lets the profile go, so the same
          // process can start a runtime on it again.
          await this.localStore?.close();
        }
      }
      this.state = "closed";
    })();
    this.shutdownResult = withTimeout(operation, shutdownTimeoutMs, {
      timeoutError: () =>
        new BrowserRuntimeError("conflict", "Browser shutdown persistence did not finish.", {
          retryable: true,
          reason: "runtime-shutdown.queue-timeout",
        }),
    });
    void this.shutdownResult.catch(() => {
      this.shutdownResult = undefined;
    });
    return this.shutdownResult;
  }

  private detach(
    sessionId: string,
    generation: number,
    confirmPages: boolean,
    restarting = false,
  ): Promise<void> {
    const current = this.sessions.get(sessionId);
    if (current?.generation === generation) endPresentations(current);
    if (!current) return Promise.resolve();
    return this.lanes.run(current.host.identity.key, async () => {
      const active = this.sessions.get(sessionId);
      if (!active || active.generation !== generation) return;

      if (restarting && active.claims.actor === "person") {
        active.controller.browserDisconnected();
        const router = active.host.router.unregisterSession(sessionId, true);
        void router.catch(() => undefined);
        try {
          await withTimeout(
            settleCleanup([
              () => active.controller.close(),
              () => active.ledger.suspendForRelayRestart(),
              () => router,
            ]),
            sessionTeardownMs,
            { timeoutError: () => new Error("Browser session teardown did not finish.") },
          );
        } catch (error) {
          void this.detach(sessionId, generation, false).catch(() => undefined);
          throw error;
        }
        this.sleeper.resetSessionState(sessionId);
        active.reattachUntil = setTimeout(() => {
          void this.detach(sessionId, generation, false).catch(() => undefined);
        }, 20_000);
        active.reattachUntil.unref();
        return;
      }
      await this.endActiveSession(active, confirmPages);
    });
  }

  /** Ends a held session, in its lane: its routing, controller, pages, files and idle host. */
  private async endActiveSession(active: ActiveSession, confirmPages: boolean): Promise<void> {
    const sessionId = active.sessionId;
    clearTimeout(active.reattachUntil);

    this.sleeper.remove(sessionId);
    this.sessions.delete(sessionId);
    const host = active.host;
    host.sessions.delete(sessionId);
    host.signIns.sessionDetached(sessionId);
    const closeHost = host.sessions.size === 0;
    try {
      await settleCleanup([
        () =>
          withTimeout(
            settleCleanup(closeSession(active, "session-ended", confirmPages)),

            sessionTeardownMs,
            {
              timeoutError: () => new Error("Browser session teardown did not finish."),
            },
          ),
        () => active.files.dispose(),
        ...((closeHost && (host.identity.kind === "fresh" || this.launcher.hostCost === "process")
          ? [() => this.cleanupHost(host)]
          : []) satisfies (() => Promise<void>)[]),
      ]);
    } finally {
      if (closeHost) host.lastUsed = ++this.usage;
      this.updateState();
    }
  }

  private closeHost(key: BrowserPartitionKey, generation: number): Promise<void> {
    return this.lanes.run(key, async () => {
      const host = this.hosts.get(key);
      if (!host || host.generation !== generation) return;
      await this.cleanupHost(host);
      this.updateState();
    });
  }
  private retireHost(key: string): Promise<void> {
    const host = [...this.hosts.values()].find((host) => host.identity.key === key);
    if (!host || this.launcher.hostCost !== "process") return Promise.resolve();
    return this.lanes.run(host.identity.key, async () => {
      if (this.hosts.get(host.identity.key) !== host || !this.sleeper.canRetireHost(key)) return;
      host.acceptingSessions = false;
      await Promise.all(
        [...host.sessions.values()].map((session) => session.controller.close("retired")),
      );
      await this.cleanupHost(host, "host-retired");
      this.updateState();
    });
  }
  private cleanupHost(host: BrowserHost, reason: PageEndReason = "session-ended"): Promise<void> {
    if (this.hosts.get(host.identity.key) !== host) return Promise.resolve();
    if (host.cleanup) return host.cleanup.result;
    const result = (async () => {
      host.acceptingSessions = false;
      host.passkeys?.close();
      host.signIns.close();
      host.helperCancellation.abort();
      const quiesced = boundedCleanup(this.quiesceHost(host, reason), "session teardown");
      const importsDrained = boundedCleanup(
        host.stateImports.run(async () => {}),
        "cookie import drain",
      );
      if (!host.disposal) {
        host.disposal = this.disposeHost(host);
        void host.disposal.catch((error: unknown) =>
          this.reportHostCleanupFailure(host.identity.kind, "engine-close", error),
        );
      }
      const settled = await Promise.allSettled([
        quiesced,
        importsDrained,
        boundedCleanup(host.disposal, `${host.identity.kind} browser process teardown`),
      ]);
      const failures = settled.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length)
        throw new AggregateError(
          failures,
          `Browser cleanup did not complete cleanly: ${failures.map((error) => (error instanceof Error ? error.message : String(error))).join("; ")}`,
        );
    })();
    host.cleanup = { result };
    const release = () => {
      if (host.cleanup?.result === result) host.cleanup = null;
    };
    void result.then(release, release);
    return result;
  }
  private async disposeHost(host: BrowserHost): Promise<void> {
    const closed = () => {
      if (this.hosts.get(host.identity.key) === host) this.hosts.delete(host.identity.key);
    };
    const onClose = () => {
      if (host.identity.kind !== "local" && !host.holdUntilClosed) closed();
    };
    host.browser.onClose(onClose);
    host.browser.offClose(host.onBrowserClose);
    try {
      await settleCleanup([() => host.router.close(), () => host.browser.close()]);
    } finally {
      closed();
      host.browser.offClose(onClose);
      // The context is done; the registry lets it go once its last page is confirmed gone.
      this.pages.release(host.browser.context);
    }
  }

  private async quiesceHost(host: BrowserHost, reason: PageEndReason): Promise<void> {
    if (host.quiesced) return;
    const sessions = [...host.sessions.values()];
    for (const session of sessions) endPresentations(session);
    await settleCleanup(
      sessions.flatMap((session) => [
        ...closeSession(session, reason),

        () => session.files.dispose(),
      ]),
    );
    for (const session of sessions) {
      this.sleeper.remove(session.sessionId);
      this.sessions.delete(session.sessionId);
    }
    host.sessions.clear();
    host.quiesced = true;
  }

  private updateState(): void {
    if (this.shuttingDown) {
      this.state = this.hosts.size ? "closing" : "closed";
      return;
    }
    this.state = this.sessions.size ? "ready" : "idle";
  }
}

/**
 * Ends a session's browser work. Its CDP routing ends first, so an agent
 * command still queued reaches no page and cannot open one the session would
 * never close. A pending one, such as a script awaiting the person's click,
 * fails at the latest when its page closes; no step waits on it.
 */
function endPresentations(session: ActiveSession): void {
  for (const close of session.presentations) close();
}

function closeSession(
  session: ActiveSession,
  reason: PageEndReason,
  confirmPages = false,
): Array<() => Promise<void>> {
  let routing: Promise<void> | undefined;
  return [
    async () => {
      routing = session.host.router.unregisterSession(session.sessionId, confirmPages);
      void routing.catch(() => undefined);
    },
    () => session.controller.close(),

    () => session.ledger.closeOwnedPages(reason, confirmPages),
    () => session.ledger.close(),
    async () => {
      await routing;
    },
  ];
}

function waitForAcquisition<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return withTimeout(operation, acquisitionTimeoutMs, {
    signal,
    timeoutError: () =>
      new BrowserRuntimeError("conflict", "Browser acquisition timed out.", {
        retryable: true,
        reason: "browser-open.timeout",
      }),
  });
}
function boundedCleanup<T>(operation: Promise<T>, stage = "resource cleanup"): Promise<T> {
  return withTimeout(operation, cleanupTimeoutMs, {
    timeoutError: () => new Error(`Browser ${stage} did not finish.`),
  });
}
