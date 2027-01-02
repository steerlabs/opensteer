import type { HomeLeaving } from "@opensteer/protocol";
import { clientLoginId, type ClientLoginId } from "@opensteer/core";
export { clientLoginId, type ClientLoginId };
import { clientIssueFromFailure, type ClientIssue } from "../feedback/client-issue.js";
import {
  connectionInterruptionHoldMs,
  realtimeIdleProbeMs,
  realtimeIdleProbeDeadlineMs,
  socketProbeDeadlineMs,
  socketTrustWindowMs,
  type ClientLifecycle,
  type ClientNetworkState,
  type ClientVisibility,
  type RealtimeLiveness,
} from "../host/lifecycle.js";
import { classifyClientFailure, unrefTimer, type ClientFailure } from "./operation-error.js";
import { homeLeavingReasons, HostTransportError } from "./host-transport-error.js";
import { connectionTimer, type ConnectionTimer } from "./connection-timer.js";

export interface ClientScope {
  readonly authorityKey: string;
  readonly deploymentId: string;
  readonly viewerId: string;
  readonly loginId: ClientLoginId;
  readonly accountLoginId?: string;
}
export function clientScopeKey(scope: ClientScope | null): string | null {
  return (
    scope &&
    JSON.stringify([
      scope.authorityKey,
      scope.deploymentId,
      scope.viewerId,
      scope.loginId,
      scope.accountLoginId ?? null,
    ])
  );
}
export type ConnectionPhase = "idle" | "connecting" | "ready" | "recovering" | "blocked";
export interface ConnectionPresentation {
  readonly name: string | null;
  readonly target: "computer";
  readonly route: "same-computer" | "private-network" | "connect" | null;
  /** True when the Account listing observed the main computer asleep. */
  readonly asleep?: boolean;
  /** True when the Account listing says the main computer signed out. */
  readonly signedOut?: boolean;
}
export interface ClientConnectionState extends ConnectionPresentation {
  readonly homeWake?: "quiet" | "waiting" | "delayed" | null;
  readonly sendingInBackground?: boolean;
  readonly phase: ConnectionPhase;
  readonly network: ClientNetworkState;
  readonly visibility: ClientVisibility;
  readonly scope: ClientScope | null;
  readonly epoch: number;
  readonly readyRevision: number;
  readonly showInterruption: boolean;
  readonly issue: ClientIssue | null;
  readonly trying: boolean;
  readonly pathRevision: number;
  readonly lastConnectedAt: number | null;
}
export interface ClientConnection {
  getSnapshot(): ClientConnectionState;
  subscribe(listener: () => void): () => void;
  retry(): void;
  activity?(): void;
  pendingSends?(pending: boolean): void;
}
export interface ClientSession {
  readonly connection: ClientConnection;
}
/** Calls `listener` each time the Home is reached, the first time too. */
export function onReached(connection: ClientConnection, listener: () => void): () => void {
  let reached = connection.getSnapshot().readyRevision;
  return connection.subscribe(() => {
    const now = connection.getSnapshot().readyRevision;
    if (now === reached) return;
    reached = now;
    listener();
  });
}
export interface ConnectionAttempt {
  readonly signal: AbortSignal;
  readonly epoch: number;
  /** Zero-based consecutive attempt count within the current recovery cycle. */
  readonly attempt: number;
  readonly intent: "automatic" | "explicit";
  admit?(lease: ConnectionLease): void;
  fail?(failure: ClientFailure): void;
  /** A definitive answer to a detached handshake diagnostic during the same recovery. */
  failWhileRecovering?(failure: ClientFailure): boolean;
  acceptScope(scope: ClientScope): void;
}
export interface ConnectionLease {
  readonly closed: Promise<ClientFailure>;
  readonly liveness?: RealtimeLiveness;
  /** Last frame on the monotonic clock (performance.now), independent of wall clock changes. */
  lastProgressAt?(): number;
  /** The last thing heard was a reply being written (`RealtimeLiveness.writingIdleMs`). */
  writing?(): boolean;
  /** Something on this Home is at work, which keeps it awake whether this app is connected or not. */
  live?(): boolean;
  reconnectOnForeground?(): boolean;
  probe(signal: AbortSignal): Promise<void>;
  close(): void;
}
export interface ConnectionDriver {
  connect(attempt: ConnectionAttempt): Promise<ConnectionLease>;
}
export interface ConnectionController extends ClientConnection {
  readonly parksWhenIdle?: boolean;
  start(): void;
  wake(): void;
  stop(): void;
  /** Local storage only. A saved scope cannot admit a connection or replace a live one. */
  setLocalScope(scope: ClientScope | null): void;
  invalidateScope(): void;
  setPresentation(presentation: ConnectionPresentation): void;
  dispose(): void;
}
export interface ConnectionControllerOptions {
  readonly driver: ConnectionDriver;
  readonly bookmark?: (() => void) | undefined;
  readonly homeWake?: (() => Promise<unknown>) | undefined;
  /** Native apps learn eligibility from the ordinary directory read, even after admission. */
  readonly watchHomeSleep?:
    ((listen: (sleeps: boolean | undefined) => void) => () => void) | undefined;
  readonly backgroundSend?: (active: boolean) => void;
  readonly lifecycle?: ClientLifecycle;
  readonly random?: () => number;
  readonly presentation?: ConnectionPresentation;
  readonly keepAliveInBackground?: boolean | (() => boolean);
  readonly idleProbes?: boolean;
  readonly liveness?: RealtimeLiveness;
  readonly backoff?: {
    readonly baseMs: number;
    readonly maximumMs: number;
    readonly offlineBaseMs?: number;
    readonly offlineMaximumMs?: number;
  };
}

const defaultOfflineBackoffBaseMs = 1_500;
/** Attempts that `RealtimeLiveness.retryAtMostMs` holds for: some minutes of an outage. */
const soonAttempts = 24;
/** How long a Home that said why it goes is said to be away for that. */
const homeLeavingMs = 60_000;
export const defaultOfflineBackoffMaximumMs = 15_000;

/** Abort reasons that end a probe without failing the lease. */
const probeAnsweredByProgress = new Error("A frame arrived while the probe was outstanding");
/** A probe ended because frames arrived: the socket is alive, whatever became of its pong. */
export function probeAnsweredByFrames(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === probeAnsweredByProgress;
}
const probeSuspended = new Error("The app went to the background during the probe");

export function createConnectionController(
  options: ConnectionControllerOptions,
): ConnectionController {
  return new SessionConnectionController(options);
}

class SessionConnectionController implements ConnectionController {
  readonly #options: ConnectionControllerOptions;
  readonly #listeners = new Set<() => void>();
  readonly #disposers: (() => void)[] = [];
  #state: ClientConnectionState;
  #osNetwork: ClientNetworkState;
  #desired = false;
  #disposed = false;
  #attempt = 0;
  #controller: AbortController | null = null;
  #lease: ConnectionLease | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #hold: ReturnType<typeof setTimeout> | null = null;
  #idle: ReturnType<typeof setTimeout> | null = null;
  #probe: Promise<void> | null = null;
  #probeAbort: AbortController | null = null;
  #probeFollowsNetwork = false;
  #lastProbeAt = 0;
  #connectedAt: ConnectionTimer | null = null;
  #backgroundAt: ConnectionTimer | null = null;
  /** Why the Home is away, as it said when it went, for as long as that is believed. */
  #leaving: { readonly why: HomeLeaving; readonly end: ReturnType<typeof setTimeout> } | null =
    null;
  #recovery = 0;
  /** `RealtimeLiveness.reconnectingMs` after the connection was last lost. */
  #reconnectingUntil = 0;
  #retryNotBefore = 0;
  #unreadable = 0;

  constructor(options: ConnectionControllerOptions) {
    this.#options = options;
    const lifecycle = options.lifecycle?.getSnapshot();
    this.#osNetwork = lifecycle?.network ?? "unknown";
    this.#state = {
      phase: "idle",
      network: this.#osNetwork,
      visibility: lifecycle?.visibility ?? "foreground",
      scope: null,
      epoch: 0,
      readyRevision: 0,
      showInterruption: false,
      issue: null,
      trying: false,
      pathRevision: 0,
      lastConnectedAt: null,
      name: options.presentation?.name ?? null,
      target: options.presentation?.target ?? "computer",
      route: options.presentation?.route ?? null,
      ...(options.presentation?.asleep !== undefined
        ? { asleep: options.presentation.asleep }
        : {}),
      ...(options.presentation?.signedOut !== undefined
        ? { signedOut: options.presentation.signedOut }
        : {}),
    };
    if (options.watchHomeSleep) this.#disposers.push(options.watchHomeSleep(this.#directorySleep));
    if ((options.homeWake || options.bookmark) && options.lifecycle) {
      const life = options.lifecycle;
      if (life.onInput) this.#disposers.push(life.onInput(this.activity));
      if (life.onFocusChange)
        this.#disposers.push(
          life.onFocusChange(() => {
            if (life.getSnapshot().focused) this.activity();
          }),
        );
    }
    if (options.lifecycle)
      this.#disposers.push(
        options.lifecycle.onBackground(() => this.#background()),
        options.lifecycle.onForeground(() => this.#foreground()),
        options.lifecycle.onNetworkChange((network, path) => {
          const previousOs = this.#osNetwork;
          this.#osNetwork = network;
          const epoch = this.#state.epoch;
          if (network === "offline") this.#stopWake();
          if (this.#parked) {
            this.#publish({ network });
            return;
          }
          if (network === "offline") {
            if (this.#lease && !this.#suspended()) {
              // Keep a live foreground socket until an urgent probe confirms it is actually broken:
              // OS offline signals often lag or fire transiently while packets still flow.
              if (this.#desired && this.#state.phase !== "blocked") this.#checkLease(true);
              return;
            }
            if (this.#lease && this.#suspended()) {
              // Suspended in the background: we cannot probe the lease, so release it cleanly
              // and transition to waiting offline so unseen viewers drop immediately.
              this.#recovery++;
              this.#cancel();
              if (this.#state.epoch === epoch + 1) this.#waiting({ network });
              return;
            }
            this.#publish({
              network,
              ...(this.#state.issue?.code === "connection"
                ? {
                    issue: this.#connectionIssue(
                      this.#state.issue.reason === "unreachable",
                      network,
                    ),
                  }
                : {}),
            });
            return;
          }
          this.#publish({
            network,
            pathRevision: this.#state.pathRevision + (path === "changed" ? 1 : 0),
          });
          if (
            !this.#desired ||
            this.#state.phase === "blocked" ||
            this.#state.epoch !== epoch ||
            this.#state.network !== network
          )
            return;
          const cameOnline = previousOs === "offline";
          const regained = path === "reachable" || cameOnline;
          const resetRecovery =
            path === "changed" || (cameOnline && !this.#lease) || (regained && !this.#controller);
          if (resetRecovery) this.#recovery++;
          if (path === "changed" || regained || this.#retry !== null) this.#attempt = 0;
          if (resetRecovery || this.#retry !== null) this.#restart(false);
          else if (this.#lease) this.#checkLease(true);
        }),
      );
  }
  getSnapshot = (): ClientConnectionState => this.#state;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  get parksWhenIdle() {
    return !!(this.#options.homeWake || this.#options.bookmark);
  }
  #parked = false;
  /** The Account says this Home may sleep. Until then everything stays as on any other Home. */
  #sleeps: boolean | undefined;
  /** Started behind other windows: it connects, but nobody is there to wake a Home for. */
  #unseen = false;
  #pending = false;
  #parkTimer?: ReturnType<typeof setTimeout>;
  #pollTimer?: ReturnType<typeof setTimeout>;
  #checking = false;
  #generation = 0;
  #stopWake() {
    this.#generation++;
    this.#checking = false;
    clearTimeout(this.#pollTimer);
    if (this.#state.homeWake) this.#publish({ homeWake: null });
  }
  #directorySleep = (sleeps: boolean | undefined) => {
    if (this.#disposed || this.#sleeps === sleeps) return;
    const parked = this.#parked;
    this.#stopWake();
    this.#sleeps = sleeps;
    this.#presence();
    if (!this.#desired || this.#state.phase === "blocked") return;
    if ((parked && !this.#parked) || (this.#state.sendingInBackground && !this.#controller))
      this.#restart(false);
    else if (sleeps) this.#askWake();
  };
  #learn = (result: unknown) => {
    if (this.#options.watchHomeSleep) return;
    if (this.#parked || !result || typeof result !== "object" || !("sleeps" in result)) return;
    const sleeps = result.sleeps === true;
    if (sleeps === this.#sleeps) return;
    this.#sleeps = sleeps;
    this.#presence();
    // Backgrounding before this reply cancelled admission. The outbox still needs a line.
    if (this.#state.sendingInBackground && !this.#controller && this.#state.phase !== "blocked")
      this.#restart(false);
  };
  // Connection attempts own admission. Account can only change the words.
  #askWake() {
    const ask = this.#options.homeWake;
    if (
      !ask ||
      (this.#options.watchHomeSleep && !this.#sleeps) ||
      this.#checking ||
      this.#unseen ||
      this.#osNetwork === "offline" ||
      this.#lease ||
      this.#suspended() ||
      !this.#desired ||
      this.#state.phase === "blocked"
    )
      return;
    this.#checking = true;
    const generation = this.#generation;
    const start = Date.now();
    const poll = async () => {
      let result: unknown;
      try {
        result = await ask();
      } catch {
        /* Account can be down while the Home is up. */
      }
      this.#learn(result);
      if (generation !== this.#generation) return;
      const waiting =
        result && typeof result === "object" && "waiting" in result && result.waiting === true;
      const delayed =
        waiting &&
        typeof result === "object" &&
        result &&
        "delayed" in result &&
        result.delayed === true;
      this.#publish({
        homeWake: waiting
          ? delayed
            ? "delayed"
            : Date.now() - start >= 2500
              ? "waiting"
              : "quiet"
          : null,
      });
      if (generation === this.#generation)
        this.#pollTimer = setTimeout(() => void poll(), waiting ? 1500 : 15000);
    };
    void poll();
  }
  #park() {
    clearTimeout(this.#parkTimer);
    this.#parked = true;
    this.#stopWake();
    if (this.#state.phase === "blocked") return;
    this.#recovery++;
    this.#cancel();
    this.#clearHold();
    this.#publish({ phase: "idle", trying: false, showInterruption: false, issue: null });
  }
  #presence() {
    clearTimeout(this.#parkTimer);
    if (!this.#desired) return;
    const background = this.#state.visibility === "background";
    const sending =
      !!this.#options.homeWake && this.#sleeps !== false && background && this.#pending;
    if (sending !== !!this.#state.sendingInBackground) {
      this.#options.backgroundSend?.(sending);
      this.#publish({ sendingInBackground: sending });
    }
    if (this.#options.bookmark) {
      if (this.#parked && !background) this.#options.bookmark();
      else if (!this.#parked && !this.#pending) this.#parkLater(900000);
      return;
    }
    if (!this.#sleeps) {
      this.#parked = false;
      return;
    }
    if (!this.#pending && background) {
      this.#park();
      return;
    }
    this.#parked = false;
    if (!this.#pending) this.#parkLater(300000);
  }
  #parkLater(ms: number) {
    this.#parkTimer = setTimeout(() => {
      if (this.#checking || this.#state.homeWake || this.#lease?.live?.()) this.#parkLater(60000);
      else this.#park();
    }, ms);
  }
  activity = () => {
    const waiting = this.#parked || (this.#unseen && !this.#lease);
    this.#unseen = false;
    this.#presence();
    if (waiting && !this.#parked && this.#desired && this.#state.phase !== "blocked")
      this.#restart(false);
  };
  pendingSends = (pending: boolean) => {
    if (this.#pending === pending) return;
    this.#pending = pending;
    this.activity();
  };
  setPresentation = (presentation: ConnectionPresentation): void => {
    const issue =
      this.#state.issue?.code === "connection"
        ? {
            ...this.#state.issue,
            ...(presentation.name ? { name: presentation.name } : {}),
            ...(presentation.route ? { route: presentation.route } : {}),
            ...(presentation.asleep !== undefined ? { asleep: presentation.asleep } : {}),
            ...(presentation.signedOut !== undefined ? { signedOut: presentation.signedOut } : {}),
            target: presentation.target,
          }
        : this.#state.issue;
    this.#publish({ ...presentation, ...(issue !== this.#state.issue ? { issue } : {}) });
  };
  start = (): void => {
    if (this.#disposed || this.#desired) return;
    this.#desired = true;
    this.#unseen =
      this.parksWhenIdle &&
      !this.#pending &&
      this.#options.lifecycle?.getSnapshot().focused === false;
    this.#presence();
    this.#restart(false);
  };
  wake = (): void => {
    if (this.#desired && this.#lease && !this.#suspended()) {
      this.#checkLease(false, true);
      this.#scheduleIdleProbe();
    }
    if (this.#desired && !this.#controller && this.#state.phase !== "blocked") this.#restart(false);
  };
  retry = (): void => {
    if (this.#disposed) return;
    this.#desired = true;
    this.#presence();
    this.#attempt = 0;
    this.#restart(true);
  };
  stop = (): void => {
    this.#clearLeaving();
    this.#recovery++;
    this.#desired = false;
    clearTimeout(this.#parkTimer);
    this.#stopWake();
    if (this.#state.sendingInBackground) {
      this.#options.backgroundSend?.(false);
      this.#publish({ sendingInBackground: false });
    }
    this.#attempt = 0;
    this.#unreadable = 0;
    this.#retryNotBefore = 0;
    this.#cancel();
    this.#clearHold();
    this.#publish({ phase: "idle", trying: false, showInterruption: false, issue: null });
  };
  setLocalScope = (scope: ClientScope | null): void => {
    if (
      this.#disposed ||
      (scope && (this.#state.phase === "ready" || this.#state.phase === "blocked"))
    )
      return;
    if (clientScopeKey(scope) !== clientScopeKey(this.#state.scope)) this.#publish({ scope });
  };
  invalidateScope = (): void => {
    this.#recovery++;
    this.#cancel(true);
    this.#clearHold();
    this.#publish({
      scope: null,
      phase: "blocked",
      issue: { code: "sign-in" },
      showInterruption: true,
    });
  };
  dispose = (): void => {
    if (this.#disposed) return;
    this.stop();
    this.#disposed = true;
    this.#disposers.splice(0).forEach((dispose) => dispose());
    this.#listeners.clear();
  };
  #publish(patch: Partial<ClientConnectionState>): void {
    if (
      Object.entries(patch).every(
        ([key, value]) => this.#state[key as keyof ClientConnectionState] === value,
      )
    )
      return;
    this.#state = { ...this.#state, ...patch };
    this.#listeners.forEach((listener) => listener());
  }
  #keepsAlive(): boolean {
    return typeof this.#options.keepAliveInBackground === "function"
      ? this.#options.keepAliveInBackground()
      : this.#options.keepAliveInBackground === true;
  }
  #suspended(): boolean {
    return (
      this.#parked ||
      (this.#state.visibility === "background" &&
        !this.#state.sendingInBackground &&
        !this.#keepsAlive())
    );
  }
  #cancel(clearScope = false, unreadable = false): void {
    if (this.#lease) {
      // A handover or a long sleep can retire a live socket before it reports a failure.
      if (this.#desired && !clearScope)
        this.#reconnectingUntil = performance.now() + (this.#options.liveness?.reconnectingMs ?? 0);
      // Only a connection that lasted ends the slowing down. One that synced and failed at once, on a
      // frame this app cannot read, would otherwise be made again every fraction of a second. One that
      // ended any other way was no such failure.
      const lasted = this.#connectedAt !== null && this.#connectedAt.elapsedMs() >= 10_000;
      if (lasted) this.#attempt = 0;
      if (lasted || !unreadable) this.#unreadable = 0;
    }
    if (this.#retry) clearTimeout(this.#retry);
    if (this.#idle) clearTimeout(this.#idle);
    this.#retry = null;
    this.#idle = null;
    const controller = this.#controller,
      lease = this.#lease;
    this.#controller = null;
    this.#lease = null;
    this.#probe = null;
    this.#probeFollowsNetwork = false;
    this.#publish({
      epoch: this.#state.epoch + 1,
      ...(clearScope ? { scope: null } : {}),
      trying: false,
      phase:
        this.#state.phase === "blocked"
          ? "blocked"
          : this.#desired
            ? this.#state.readyRevision
              ? "recovering"
              : "connecting"
            : "idle",
    });
    controller?.abort(new HostTransportError("cancelled"));
    lease?.close();
  }
  #restart(explicit: boolean): void {
    if (this.#parked) return;
    if (!explicit && this.#unreadable > 0 && performance.now() < this.#retryNotBefore) {
      if (!this.#retry && !this.#suspended())
        this.#retry = setTimeout(() => {
          this.#retry = null;
          this.#restart(false);
        }, this.#retryNotBefore - performance.now());
      // Returning to the foreground restarts the notice timer even if the retry must wait.
      this.#waiting();
      return;
    }
    if (explicit) {
      this.#retryNotBefore = 0;
      this.#recovery++;
    }
    const recovery = this.#recovery;
    const epoch = this.#state.epoch + 1;
    this.#cancel();
    if (this.#state.epoch !== epoch) return;
    this.#waiting();
    if (this.#state.epoch !== epoch) return;
    if (!this.#desired || this.#suspended()) {
      if (explicit && this.#state.visibility === "foreground")
        this.#publish({ showInterruption: true });
      return;
    }
    const controller = new AbortController();
    this.#controller = controller;
    const current = () =>
      this.#controller === controller &&
      !controller.signal.aborted &&
      this.#desired &&
      !this.#disposed;
    this.#publish({ trying: true });
    if (!current()) return;
    const admit = (lease: ConnectionLease): void => {
      if (!current()) {
        lease.close();
        return;
      }
      if (this.#lease === lease) return;
      this.#recovery++;
      this.#lease = lease;
      this.#connectedAt = connectionTimer();
      this.#stopWake();
      if (this.#unseen && !this.#options.watchHomeSleep)
        void this.#options.homeWake?.().then(this.#learn, () => undefined);
      this.#clearHold();
      this.#clearLeaving();
      this.#publish({
        phase: "ready",
        ...(this.#state.homeWake ? { homeWake: null } : {}),
        trying: false,
        issue: null,
        showInterruption: false,
        // Live Host traffic overrides a stale or lagging OS offline signal so
        // ready-gated reads, outbox sends and viewers stay unblocked.
        ...(this.#state.network === "offline" ? { network: "online" } : {}),
        ...(this.#state.asleep ? { asleep: false } : {}),
        readyRevision: this.#state.readyRevision + 1,
        lastConnectedAt: this.#connectedAt.startedAt,
      });
      this.#scheduleIdleProbe();
      void lease.closed.then(
        (failure) => {
          if (current()) this.#failed(failure);
        },
        (error) => {
          if (current()) this.#failed(classifyClientFailure(error));
        },
      );
    };
    let operation: Promise<ConnectionLease>;
    try {
      operation = this.#options.driver.connect({
        signal: controller.signal,
        epoch: this.#state.epoch,
        attempt: this.#attempt,
        intent: explicit ? "explicit" : "automatic",
        admit,
        fail: (failure) => {
          if (current()) this.#failed(failure, explicit && !this.#lease);
        },
        failWhileRecovering: (failure) => {
          if (
            recovery !== this.#recovery ||
            failure.retryable ||
            !this.#desired ||
            this.#suspended() ||
            this.#state.phase === "blocked"
          )
            return false;
          this.#failed(failure);
          return true;
        },
        acceptScope: (scope) => {
          if (current() && clientScopeKey(scope) !== clientScopeKey(this.#state.scope))
            this.#publish({ scope });
        },
      });
    } catch (error) {
      if (current()) this.#failed(classifyClientFailure(error), explicit);
      return;
    } finally {
      this.#askWake();
    }
    void operation.then(admit, (error) => {
      if (current()) this.#failed(classifyClientFailure(error), explicit && !this.#lease);
    });
  }
  #waiting(patch?: Partial<ClientConnectionState>): void {
    if (!this.#desired) return;
    if (this.#state.visibility === "foreground" && !this.#hold && !this.#state.showInterruption) {
      const hold = setTimeout(() => {
        if (this.#hold !== hold) return;
        this.#hold = null;
        if (
          (this.#state.phase === "connecting" || this.#state.phase === "recovering") &&
          this.#state.visibility === "foreground"
        )
          this.#publish({ showInterruption: true });
      }, connectionInterruptionHoldMs);
      this.#hold = hold;
      unrefTimer(hold);
    }
    const network = patch?.network ?? this.#state.network;
    this.#publish({
      phase: this.#state.readyRevision === 0 ? "connecting" : "recovering",
      issue: this.#connectionIssue(
        this.#state.issue?.code === "connection" && this.#state.issue.reason === "unreachable",
        network,
      ),
      trying: false,
      ...patch,
    });
  }
  #connectionIssue(
    unreachable = false,
    network: ClientNetworkState = this.#state.network,
  ): ClientIssue {
    return {
      code: "connection",
      reason:
        network === "offline"
          ? "offline"
          : (this.#leaving?.why ?? (unreachable ? "unreachable" : "reconnecting")),
      ...(this.#state.name ? { name: this.#state.name } : {}),
      ...(this.#state.route ? { route: this.#state.route } : {}),
      ...(this.#state.asleep !== undefined ? { asleep: this.#state.asleep } : {}),
      ...(this.#state.signedOut ? { signedOut: true } : {}),
      target: this.#state.target,
    };
  }
  /** Both take seconds. One that isn't over after a minute is said to be what it looks like. */
  #left(why: HomeLeaving): void {
    this.#clearLeaving();
    const end = setTimeout(() => {
      this.#clearLeaving();
      if (this.#state.issue?.reason === why) this.#publish({ issue: this.#connectionIssue(true) });
    }, homeLeavingMs);
    unrefTimer(end);
    this.#leaving = { why, end };
  }
  #clearLeaving(): void {
    if (this.#leaving) clearTimeout(this.#leaving.end);
    this.#leaving = null;
  }
  #failed(failure: ClientFailure, explicit = false): void {
    const accessLost =
      failure.code === "unauthorized" ||
      (!failure.retryable &&
        ((failure.provenance === "host" && ["forbidden", "not_found"].includes(failure.code)) ||
          failure.reason === "identity-mismatch"));
    const epoch = this.#state.epoch + 1;
    this.#cancel(accessLost, failure.reason === "unreadable-frame");
    if (!this.#desired || this.#state.epoch !== epoch) return;
    if (!failure.retryable && failure.kind !== "cancelled") {
      this.#stopWake();
      this.#clearHold();
      const issue = clientIssueFromFailure(failure, { operation: "action", label: "connect" });
      this.#publish({
        phase: "blocked",
        showInterruption: true,
        trying: false,
        issue:
          accessLost && failure.code !== "unauthorized"
            ? { code: "access-lost" }
            : issue?.code === "unconfirmed" ||
                issue?.code === "rejected" ||
                issue?.code === "action-failed"
              ? { code: "open-failed" }
              : issue,
        ...(accessLost ? { scope: null } : {}),
      });
      return;
    }
    for (const why of ["updating", "switching"] as const)
      if (failure.reason === homeLeavingReasons[why]) this.#left(why);
    this.#waiting({
      phase: "recovering",
      network: this.#osNetwork,
      issue: this.#connectionIssue(
        failure.kind === "transport" && performance.now() >= this.#reconnectingUntil,
        this.#osNetwork,
      ),
      ...(explicit ? { showInterruption: true } : {}),
    });
    if (this.#state.epoch !== epoch || this.#suspended()) return;
    if (failure.reason === "unreadable-frame") this.#unreadable++;
    const offline = this.#osNetwork === "offline" && this.#unreadable === 0;
    const base = offline
      ? (this.#options.backoff?.offlineBaseMs ?? defaultOfflineBackoffBaseMs)
      : (this.#options.backoff?.baseMs ?? 300);
    const maximum = this.#unreadable
      ? 300_000
      : offline
        ? (this.#options.backoff?.offlineMaximumMs ?? defaultOfflineBackoffMaximumMs)
        : (this.#options.backoff?.maximumMs ?? 12_000);
    const soon =
      this.#unreadable === 0 && !offline && this.#attempt < soonAttempts
        ? (this.#options.liveness?.retryAtMostMs ?? maximum)
        : maximum;
    const delay =
      Math.min(
        maximum,
        soon,
        base * 2 ** Math.min(Math.max(this.#attempt++, this.#unreadable - 1), 16),
      ) *
      (0.5 + (this.#options.random ?? Math.random)() * 0.5);
    this.#retryNotBefore = performance.now() + delay;
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.#restart(false);
    }, delay);
    unrefTimer(this.#retry);
  }
  #background(): void {
    if (this.#disposed) return;
    this.#backgroundAt = connectionTimer();
    this.#clearHold();
    this.#publish({
      visibility: "background",
      showInterruption: this.#state.phase === "blocked" && this.#state.showInterruption,
    });
    if (this.#sleeps || (this.#options.homeWake && this.#sleeps !== false && this.#pending)) {
      this.#presence();
      return;
    }
    if (!this.#keepsAlive()) {
      if (!this.#pending) this.#stopWake();
      this.#recovery++;
      if (this.#retry) clearTimeout(this.#retry);
      this.#retry = null;
      if (!this.#lease) this.#cancel();
      if (this.#idle) clearTimeout(this.#idle);
      this.#idle = null;
      // A suspended app cannot answer; its probe ends here instead of failing
      // the lease in the background or on resume, which probes afresh.
      this.#probeAbort?.abort(probeSuspended);
    }
  }
  #foreground(): void {
    if (this.#disposed) return;
    const background = this.#backgroundAt;
    const trustMs = this.#options.lifecycle?.socketTrustWindowMs ?? socketTrustWindowMs;
    // If the clock went back during suspension, even a short measured gap may hide a long sleep.
    const expired =
      trustMs !== Infinity &&
      ((background?.elapsedMs() ?? 0) >= trustMs ||
        (background !== null && Date.now() < background.startedAt));
    this.#backgroundAt = null;
    this.#recovery++;
    if (performance.now() >= this.#retryNotBefore || this.#unreadable === 0) this.#attempt = 0;
    this.#publish({ visibility: "foreground" });
    this.#presence();
    if (!this.#desired || this.#state.phase === "blocked") return;
    if (this.#lease && !this.#lease.reconnectOnForeground?.() && !expired) {
      this.#checkLease(false, true);
      this.#scheduleIdleProbe();
    } else this.#restart(false);
  }
  #scheduleIdleProbe(): void {
    if (this.#options.idleProbes === false || this.#idle || !this.#lease || this.#suspended())
      return;
    const left = () => {
      const last = Math.max(
        this.#lastProbeAt,
        this.#lease?.lastProgressAt?.() ?? performance.now(),
      );
      return this.#idleMs() - (performance.now() - last);
    };
    // A reply may start meanwhile, which shortens the wait: looked at again by then.
    const writingIdleMs = (this.#lease.liveness ?? this.#options.liveness)?.writingIdleMs;
    const remaining = Math.max(1, Math.min(left(), writingIdleMs ?? Infinity));
    this.#idle = setTimeout(() => {
      this.#idle = null;
      if (writingIdleMs !== undefined && !this.#probe && left() > 0) {
        this.#scheduleIdleProbe();
        return;
      }
      if (this.#probe) {
        void this.#probe.finally(() => this.#scheduleIdleProbe());
        return;
      }
      this.#checkLease();
      const probe = this.#probe;
      if (probe) void (probe as Promise<void>).finally(() => this.#scheduleIdleProbe());
      else this.#scheduleIdleProbe();
    }, remaining);
    unrefTimer(this.#idle);
  }
  /** The silence after which a socket is asked whether it is still there. */
  #idleMs(): number {
    const liveness = this.#lease?.liveness ?? this.#options.liveness;
    return (
      (this.#lease?.writing?.() === true ? liveness?.writingIdleMs : undefined) ??
      liveness?.idleMs ??
      realtimeIdleProbeMs
    );
  }
  #checkLease(followsNetwork = false, force = false): void {
    this.#probeFollowsNetwork ||= followsNetwork;
    const lease = this.#lease,
      controller = this.#controller;
    if (!lease || !controller || this.#probe || this.#suspended()) return;
    const liveness = lease.liveness ?? this.#options.liveness;
    if (
      !force &&
      !followsNetwork &&
      lease.lastProgressAt &&
      performance.now() - lease.lastProgressAt() < this.#idleMs()
    )
      return;
    const probe = new AbortController();
    const aborted = () => probe.abort(controller.signal.reason);
    controller.signal.addEventListener("abort", aborted, { once: true });
    const sentAt = performance.now();
    // A return to foreground or a network change is a moment the person is
    // waiting, so its probe keeps the short deadline; only a quiet socket's
    // routine probe gets the longer, weak-link allowance.
    const timer = setTimeout(
      () =>
        // A frame that arrived after the ping proves the socket alive, however
        // slow the link is to carry the matching pong.
        probe.abort(
          (lease.lastProgressAt?.() ?? 0) > sentAt
            ? probeAnsweredByProgress
            : new HostTransportError("timed-out"),
        ),
      force || followsNetwork
        ? (liveness?.urgentDeadlineMs ?? socketProbeDeadlineMs)
        : (liveness?.deadlineMs ?? realtimeIdleProbeDeadlineMs),
    );
    unrefTimer(timer);
    const failed = new Promise<never>((_, reject) =>
      probe.signal.addEventListener("abort", () => reject(probe.signal.reason), { once: true }),
    );
    const pending = Promise.race([lease.probe(probe.signal), failed])
      .catch((error) => {
        if (error === probeAnsweredByProgress || error === probeSuspended) return;
        if (this.#controller === controller) {
          const unanswered =
            liveness?.sayWhenUnanswered === true &&
            performance.now() - sentAt >= connectionInterruptionHoldMs;
          if (this.#osNetwork === "offline") {
            this.#failed(classifyClientFailure(error), unanswered);
          } else if (this.#probeFollowsNetwork) {
            this.#publish({ pathRevision: this.#state.pathRevision + 1 });
            this.#restart(false);
          } else {
            this.#failed(classifyClientFailure(error), unanswered);
            this.#restart(false);
          }
        }
      })
      .finally(() => {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", aborted);
        if (this.#probe === pending) {
          this.#probe = null;
          this.#probeAbort = null;
          this.#probeFollowsNetwork = false;
        }
      });
    this.#lastProbeAt = performance.now();
    this.#probe = pending;
    this.#probeAbort = probe;
  }
  #clearHold(): void {
    if (this.#hold) clearTimeout(this.#hold);
    this.#hold = null;
  }
}
