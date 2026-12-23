import type {
  ClientLifecycle,
  ClientLifecycleSnapshot,
  ClientNetworkPath,
  ClientNetworkState,
} from "@opensteer/client/host";

/** React Native's `AppState`, as this adapter needs it. */
export interface AppStateLike {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): { remove(): void };
}

export interface NetworkReading {
  readonly type?: string | undefined;
  readonly isConnected?: boolean | undefined;
  readonly isInternetReachable?: boolean | undefined;
}

/** `expo-network`, as this adapter needs it. */
export interface NetworkSource {
  addNetworkStateListener(listener: (reading: NetworkReading) => void): { remove(): void };
  getNetworkStateAsync(): Promise<NetworkReading>;
}

export interface MobileLifecycle extends ClientLifecycle {
  dispose(): void;
}

const foregroundNetworkWindowMs = 50;

/**
 * What the phone knows about this app that the Host client cannot see.
 *
 * Two facts, from two places. Only actual background evidence suspends
 * connections. iOS `inactive` preserves the prior visibility through a system
 * prompt or multitasking switcher, and only has unsaved things saved.
 *
 * Network comes from `expo-network`'s listener, which stops being told anything
 * while the process is suspended — the radio can change, or the phone can move
 * between Wi-Fi and cellular, with nothing delivered on the way back. So every
 * return to the foreground re-reads the state instead of trusting the listener
 * to have kept up.
 */
export function createMobileLifecycle(options: {
  readonly appState: AppStateLike;
  readonly network: NetworkSource;
  readonly onReadFailure?: (error: unknown) => void;
}): MobileLifecycle {
  const { appState, network } = options;
  const onReadFailure = options.onReadFailure ?? (() => undefined);
  const backgroundListeners = new Set<() => void>();
  const foregroundListeners = new Set<() => void>();
  const inactiveListeners = new Set<() => void>();
  // In the background the system may suspend the app at any moment, with no word first: a timer
  // set there may never fire, so the background is also the last chance to let go of things.
  const freezeListeners = new Set<() => void>();
  const resumeListeners = new Set<() => void>();
  const networkListeners = new Set<(state: ClientNetworkState, path: ClientNetworkPath) => void>();

  let snapshot: ClientLifecycleSnapshot = {
    network: "unknown",
    visibility: appState.currentState === "background" ? "background" : "foreground",
  };

  // Every notification is forwarded, repeats included, because a move between
  // two Wi-Fi networks reads the same and filtering it out would leave a client
  // holding sockets on a path that no longer exists. The reading only says
  // whether the phone saw a move; the client decides what each is worth.
  const publishNetwork = (state: ClientNetworkState, path: ClientNetworkPath): void => {
    snapshot = { ...snapshot, network: state };
    for (const listener of networkListeners) listener(state, path);
  };

  let lastReading: NetworkReading | undefined;
  let transport: string | undefined;
  let networkGeneration = 0;
  let foregroundTimer: ReturnType<typeof setTimeout> | undefined;
  let foregroundReading: NetworkReading | undefined;

  const applyReading = (reading: NetworkReading, foreground = false): void => {
    const nextTransport = transportOf(reading);
    const state = networkStateOf(reading);
    const path =
      transport && nextTransport && nextTransport !== transport
        ? "changed"
        : (state === "online" || (state === "unknown" && snapshot.network === "offline")) &&
            (snapshot.network !== "online" ||
              (reading.isInternetReachable === true && lastReading?.isInternetReachable !== true))
          ? "reachable"
          : "same";
    transport = nextTransport ?? transport;
    lastReading = reading;
    if (!foreground || path !== "same" || state !== snapshot.network) publishNetwork(state, path);
  };

  const readNetwork = (accept: (reading: NetworkReading) => void): void => {
    const generation = ++networkGeneration;
    void network
      .getNetworkStateAsync()
      .then((reading) => {
        if (generation === networkGeneration) accept(reading);
      })
      .catch(onReadFailure);
  };

  const networkSubscription = network.addNetworkStateListener((reading) => {
    networkGeneration += 1;
    if (foregroundTimer !== undefined) foregroundReading = reading;
    else applyReading(reading);
  });

  const appStateSubscription = appState.addEventListener("change", (state) => {
    if (state === "inactive") for (const listener of inactiveListeners) listener();
    if (state !== "active" && state !== "background") return;
    if (state === "active") {
      if (snapshot.visibility === "foreground" || foregroundTimer !== undefined) return;
      // Coalesce the suspended handover before a foreground listener can open a socket.
      const timer = setTimeout(() => {
        foregroundTimer = undefined;
        const reading = foregroundReading;
        foregroundReading = undefined;
        if (reading) applyReading(reading, true);
        snapshot = { ...snapshot, visibility: "foreground" };
        for (const listener of resumeListeners) listener();
        for (const listener of foregroundListeners) listener();
      }, foregroundNetworkWindowMs);
      foregroundTimer = timer;
      readNetwork((reading) => {
        if (foregroundTimer === timer) foregroundReading = reading;
        else if (snapshot.visibility === "foreground") applyReading(reading, true);
      });
      return;
    }
    networkGeneration += 1;
    clearTimeout(foregroundTimer);
    foregroundTimer = undefined;
    foregroundReading = undefined;
    if (snapshot.visibility === "background") return;
    snapshot = { ...snapshot, visibility: "background" };
    for (const listener of backgroundListeners) listener();
    for (const listener of freezeListeners) listener();
  });

  readNetwork((reading) => {
    if (foregroundTimer === undefined) applyReading(reading);
  });

  return {
    dispose(): void {
      networkGeneration += 1;
      clearTimeout(foregroundTimer);
      foregroundTimer = undefined;
      appStateSubscription.remove();
      networkSubscription.remove();
      backgroundListeners.clear();
      foregroundListeners.clear();
      inactiveListeners.clear();
      freezeListeners.clear();
      resumeListeners.clear();
      networkListeners.clear();
    },
    getSnapshot: () => snapshot,
    onBackground(listener) {
      backgroundListeners.add(listener);
      return () => backgroundListeners.delete(listener);
    },
    onForeground(listener) {
      foregroundListeners.add(listener);
      return () => foregroundListeners.delete(listener);
    },
    onInactive(listener) {
      inactiveListeners.add(listener);
      return () => inactiveListeners.delete(listener);
    },
    onFreeze(listener) {
      freezeListeners.add(listener);
      return () => freezeListeners.delete(listener);
    },
    onResume(listener) {
      resumeListeners.add(listener);
      return () => resumeListeners.delete(listener);
    },
    onNetworkChange(listener) {
      networkListeners.add(listener);
      return () => networkListeners.delete(listener);
    },
  };
}

function transportOf({ type }: NetworkReading): string | undefined {
  return type === "NONE" || type === "UNKNOWN" ? undefined : type;
}

/**
 * Only an explicitly disconnected radio (or an explicit `isInternetReachable: false`
 * with no connected radio) counts as offline. When the radio is connected but the OS
 * has not yet validated internet reachability — e.g. Android's `NET_CAPABILITY_VALIDATED`
 * exponential backoff after leaving a tunnel — return `"unknown"` so the client tries
 * immediately rather than waiting minutes for OS validation to catch up.
 */
export function networkStateOf(reading: NetworkReading): ClientNetworkState {
  if (reading.isConnected === false) return "offline";
  if (reading.isConnected === true && reading.isInternetReachable === false) return "unknown";
  if (reading.isInternetReachable === false) return "offline";
  if (reading.isConnected === true || reading.isInternetReachable === true) return "online";
  return "unknown";
}
