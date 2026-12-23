/**
 * What the platform knows about the app that the Host client cannot observe.
 *
 * A browser tab, an Electron renderer and a React Native app each report being
 * hidden and losing the network in their own vocabulary; this is the whole of
 * what the client needs from any of them. Every listener returns its own
 * disposer, so a client that registers them releases exactly what it took.
 */
export type ClientNetworkState = "offline" | "online" | "unknown";
export type ClientVisibility = "background" | "foreground";
export type ClientNetworkPath = "changed" | "reachable" | "same";

export interface RealtimeLiveness {
  readonly idleMs: number;
  readonly deadlineMs: number;
  readonly urgentDeadlineMs?: number;
  readonly openDeadlineMs?: number;
  readonly diagnosticCooldownMs?: number;
}

export interface ClientLifecycleSnapshot {
  readonly network: ClientNetworkState;
  readonly visibility: ClientVisibility;
}

export interface ClientLifecycle {
  getSnapshot(): ClientLifecycleSnapshot;
  onBackground(listener: () => void): () => void;
  onForeground(listener: () => void): () => void;
  /**
   * The app is still in the foreground and may end with no background first, as under the iOS app
   * switcher, where a person swipes it away. Only for saving: most often the app simply goes on.
   */
  onInactive?(listener: () => void): () => void;
  /**
   * Notifies that the network path may have changed — not that the reported
   * state differs from the last one. A Wi-Fi to cellular handover is `online`
   * on both sides of the move and still invalidates every open socket, so
   * `changed` says the platform saw a move and the client replaces its sockets.
   * `reachable` says an unchanged transport regained internet access.
   * Phones also report updates that look the same, including moves between
   * Wi-Fi networks. `same` lets the client probe a socket or wake a retry.
   */
  onNetworkChange(
    listener: (state: ClientNetworkState, path: ClientNetworkPath) => void,
  ): () => void;
  /**
   * How long this platform keeps a hidden app's sockets, `socketTrustWindowMs`
   * unless it knows better. A desktop app's sockets are never torn down for
   * being hidden, so it trusts them however long it was away.
   */
  readonly socketTrustWindowMs?: number;
  /**
   * The platform is about to stop this page's timers: the web's Page Lifecycle `freeze` (its
   * handler runs before the freeze), or a phone app the system may suspend once it is in the
   * background. A timer the client set would not fire, so it lets go of what it must not keep.
   */
  onFreeze?(listener: () => void): () => void;
  /** The page runs again after a freeze. Its visibility then says whether it is seen. */
  onResume?(listener: () => void): () => void;
}

/**
 * How long a backgrounded client trusts its sockets on a platform that may
 * tear them down. Under this the operating system is unlikely to have done
 * so, so a probe is cheaper than a reconnect; over it a replacement is cheaper
 * than waiting for a probe that a dead socket will never answer.
 */
export const socketTrustWindowMs = 10_000;

/**
 * How long a client nobody can see stays a browser viewer. A client is a viewer only while the
 * person can see the picture: the Home keeps a browser awake (and, on a Cloud Computer, its pooled
 * guest running) for every viewer, so a Home left open in a hidden tab, a minimised window or a
 * page under another screen would otherwise hold it for good. Past this the client lets go of its
 * viewer sockets, and takes them again the moment the picture can be seen. It is long enough that
 * flipping between two tabs does not reconnect, and short against the five idle minutes after
 * which the Home parks a browser nobody holds.
 */
export const browserViewerGraceMs = 30_000;

/** A probe that goes unanswered this long means the socket is dead. */
export const socketProbeDeadlineMs = 3_000;

/** Time for the WebSocket opening handshake, before waiting for the Host to attach. */
export const realtimeOpenDeadlineMs = 5_000;

/**
 * How long a connection may be down before a person is told. A reconnect
 * resumes from its cursor and loses nothing, so one that finishes inside this
 * never happened as far as they can tell. It outlasts an unanswered probe and
 * the reconnect that follows it.
 */
export const connectionInterruptionHoldMs = 5_000;

export const realtimeIdleProbeMs = 25_000;

/**
 * How long that question waits for its answer. Nothing suggested the socket
 * was dead, so this is longer than the foreground probe's: a slow link or a
 * large frame still in flight must not read as a dead one.
 */
export const realtimeIdleProbeDeadlineMs = 10_000;
