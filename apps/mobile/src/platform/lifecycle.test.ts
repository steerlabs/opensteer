import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMobileLifecycle,
  networkStateOf,
  type AppStateLike,
  type NetworkReading,
  type NetworkSource,
} from "./lifecycle.js";

class FakeAppState implements AppStateLike {
  currentState: string | null = "active";
  #listeners = new Set<(state: string) => void>();

  addEventListener(_type: "change", listener: (state: string) => void): { remove(): void } {
    this.#listeners.add(listener);
    return { remove: () => this.#listeners.delete(listener) };
  }

  change(state: string): void {
    this.currentState = state;
    for (const listener of this.#listeners) listener(state);
  }

  get listenerCount(): number {
    return this.#listeners.size;
  }
}

class FakeNetwork implements NetworkSource {
  reading: NetworkReading = { isConnected: true, isInternetReachable: true };
  reads = 0;
  #listeners = new Set<(reading: NetworkReading) => void>();

  addNetworkStateListener(listener: (reading: NetworkReading) => void): { remove(): void } {
    this.#listeners.add(listener);
    return { remove: () => this.#listeners.delete(listener) };
  }

  async getNetworkStateAsync(): Promise<NetworkReading> {
    this.reads += 1;
    return this.reading;
  }

  emit(reading: NetworkReading): void {
    this.reading = reading;
    for (const listener of this.#listeners) listener(reading);
  }
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const foreground = () => vi.advanceTimersByTimeAsync(50);

describe("networkStateOf", () => {
  it("treats a connected radio with unvalidated internet as unknown, and a disconnected radio as offline", () => {
    expect(networkStateOf({ isConnected: true, isInternetReachable: false })).toBe("unknown");
    expect(networkStateOf({ isConnected: false, isInternetReachable: false })).toBe("offline");
    expect(networkStateOf({ isConnected: false })).toBe("offline");
    expect(networkStateOf({ isInternetReachable: false })).toBe("offline");
    expect(networkStateOf({ isConnected: true, isInternetReachable: true })).toBe("online");
  });
});

describe("createMobileLifecycle", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("treats only `active` as the foreground", async () => {
    const appState = new FakeAppState();
    const lifecycle = createMobileLifecycle({ appState, network: new FakeNetwork() });
    const seen: string[] = [];
    lifecycle.onBackground(() => seen.push("background"));
    lifecycle.onForeground(() => seen.push("foreground"));

    appState.change("inactive");
    appState.change("background");
    appState.change("active");
    await foreground();

    expect(seen).toEqual(["background", "foreground"]);
    expect(lifecycle.getSnapshot().visibility).toBe("foreground");
    lifecycle.dispose();
  });

  it("says the app may be frozen as it goes to the background, and resumed as it returns", async () => {
    const appState = new FakeAppState();
    const lifecycle = createMobileLifecycle({ appState, network: new FakeNetwork() });
    const seen: string[] = [];
    lifecycle.onFreeze?.(() => seen.push(`freeze:${lifecycle.getSnapshot().visibility}`));
    lifecycle.onResume?.(() => seen.push(`resume:${lifecycle.getSnapshot().visibility}`));
    lifecycle.onBackground(() => seen.push("background"));
    lifecycle.onForeground(() => seen.push("foreground"));

    // The switcher or a notification is not the background: nothing is frozen.
    appState.change("inactive");
    appState.change("active");
    // In the background the system may suspend the app at any moment: no timer can be trusted.
    appState.change("background");
    appState.change("active");

    await foreground();
    expect(seen).toEqual(["background", "freeze:background", "resume:foreground", "foreground"]);
    lifecycle.dispose();
  });

  it("keeps iOS inactive in the preceding state, including an initially inactive app", async () => {
    const appState = new FakeAppState();
    appState.currentState = "inactive";
    const lifecycle = createMobileLifecycle({ appState, network: new FakeNetwork() });
    const seen: string[] = [];
    lifecycle.onBackground(() => seen.push("background"));
    lifecycle.onForeground(() => seen.push("foreground"));
    let saves = 0;
    lifecycle.onInactive?.(() => saves++);
    expect(lifecycle.getSnapshot().visibility).toBe("foreground");
    appState.change("active");
    appState.change("inactive");
    // The switcher can end the app from here with nothing more said.
    expect(saves).toBe(1);
    appState.change("active");
    expect(seen).toEqual([]);
    appState.change("background");
    appState.change("inactive");
    expect(lifecycle.getSnapshot().visibility).toBe("background");
    appState.change("active");
    await foreground();
    expect(seen).toEqual(["background", "foreground"]);
    lifecycle.dispose();
  });

  it("re-reads the network on every return to the foreground", async () => {
    const appState = new FakeAppState();
    const network = new FakeNetwork();
    const lifecycle = createMobileLifecycle({ appState, network });
    await settle();

    appState.change("background");
    // The phone moved while the process was suspended and nothing was delivered.
    network.reading = { isConnected: false };
    appState.change("active");
    await foreground();

    expect(network.reads).toBe(2);
    expect(lifecycle.getSnapshot().network).toBe("offline");
    lifecycle.dispose();
  });

  it("ignores an older offline read after a newer foreground read reports online", async () => {
    const appState = new FakeAppState();
    const network = new FakeNetwork();
    const lifecycle = createMobileLifecycle({ appState, network });
    await settle();
    const older = Promise.withResolvers<NetworkReading>();
    vi.spyOn(network, "getNetworkStateAsync").mockReturnValueOnce(older.promise);
    const seen = vi.fn();
    lifecycle.onNetworkChange(seen);

    appState.change("background");
    appState.change("active");
    await foreground();
    appState.change("background");
    appState.change("active");
    await foreground();
    older.resolve({ isConnected: false });
    await settle();

    expect(lifecycle.getSnapshot()).toEqual({ visibility: "foreground", network: "online" });
    expect(seen).not.toHaveBeenCalled();
    lifecycle.dispose();
  });

  it("forwards a Wi-Fi to cellular handover after the foreground coalescing window", async () => {
    const appState = new FakeAppState();
    const network = new FakeNetwork();
    network.reading = { type: "WIFI", isConnected: true, isInternetReachable: true };
    const lifecycle = createMobileLifecycle({ appState, network });
    await settle();
    vi.spyOn(network, "getNetworkStateAsync").mockImplementationOnce(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ ...network.reading, type: "CELLULAR" }), 65),
        ),
    );
    const seen = vi.fn();
    lifecycle.onNetworkChange(seen);

    appState.change("background");
    appState.change("active");
    await foreground();
    expect(lifecycle.getSnapshot().visibility).toBe("foreground");
    expect(seen).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15);

    expect(seen.mock.calls).toEqual([["online", "changed"]]);
    lifecycle.dispose();
  });

  it("coalesces an unchanged foreground reread but forwards a handover", async () => {
    const appState = new FakeAppState();
    const network = new FakeNetwork();
    network.reading = { type: "WIFI", isConnected: true, isInternetReachable: true };
    const lifecycle = createMobileLifecycle({ appState, network });
    await settle();
    const seen: string[] = [];
    lifecycle.onNetworkChange((state) => seen.push(state));
    appState.change("background");
    appState.change("active");
    await foreground();
    expect(seen).toEqual([]);
    network.emit({ type: "CELLULAR", isConnected: true, isInternetReachable: true });
    expect(seen).toEqual(["online"]);
    // The phone moved back to Wi-Fi while suspended, with nothing delivered.
    appState.change("background");
    network.reading = { type: "WIFI", isConnected: true, isInternetReachable: true };
    appState.change("active");
    await foreground();
    expect(seen).toEqual(["online", "online"]);
    lifecycle.dispose();
  });

  it("forwards every network notification, saying which ones the phone saw move", () => {
    // A Wi-Fi to cellular handover reports `online` on both sides and invalidates
    // every socket, while a repeat leaves them working unless the phone moved
    // between two Wi-Fi networks, so the client has to see both and tell them apart.
    const network = new FakeNetwork();
    const lifecycle = createMobileLifecycle({ appState: new FakeAppState(), network });
    const seen: string[] = [];
    lifecycle.onNetworkChange((state, path) => seen.push(`${state} ${path}`));

    const wifi = { isConnected: true, isInternetReachable: true, type: "WIFI" };
    network.emit(wifi);
    network.emit(wifi);
    network.emit({ ...wifi, type: "CELLULAR" });
    network.emit({ isConnected: false, type: "NONE" });
    network.emit({ isConnected: false, type: "NONE" });

    expect(seen).toEqual([
      "online reachable",
      "online same",
      "online changed",
      "offline same",
      "offline same",
    ]);
    expect(lifecycle.getSnapshot().network).toBe("offline");
    lifecycle.dispose();
  });

  it("publishes the suspended handover before foreground and treats validation as reachability", async () => {
    const appState = new FakeAppState();
    const network = new FakeNetwork();
    network.reading = { type: "WIFI", isConnected: true };
    const lifecycle = createMobileLifecycle({ appState, network });
    await settle();
    const seen: string[] = [];
    lifecycle.onForeground(() => seen.push("foreground"));
    lifecycle.onNetworkChange((state, path) => seen.push(`${state} ${path}`));
    appState.change("background");
    appState.change("active");
    await settle();
    network.emit({ type: "CELLULAR", isConnected: true });
    expect(seen).toEqual([]);
    await foreground();
    network.emit({ type: "CELLULAR", isConnected: true, isInternetReachable: true });
    network.emit({ type: "CELLULAR", isConnected: true, isInternetReachable: false });
    network.emit({ type: "CELLULAR", isConnected: true });
    expect(seen).toEqual([
      "online changed",
      "foreground",
      "online reachable",
      "unknown same",
      "online reachable",
    ]);
    lifecycle.dispose();
  });

  it("publishes unknown reachable when cellular attaches after offline before OS validation finishes", async () => {
    const appState = new FakeAppState();
    const network = new FakeNetwork();
    network.reading = { type: "NONE", isConnected: false, isInternetReachable: false };
    const lifecycle = createMobileLifecycle({ appState, network });
    await settle();
    expect(lifecycle.getSnapshot().network).toBe("offline");
    const seen: string[] = [];
    lifecycle.onNetworkChange((state, path) => seen.push(`${state} ${path}`));

    network.emit({ type: "CELLULAR", isConnected: true, isInternetReachable: false });
    network.emit({ type: "CELLULAR", isConnected: true, isInternetReachable: true });

    expect(seen).toEqual(["unknown reachable", "online reachable"]);
    lifecycle.dispose();
  });

  it("releases every platform subscription it took", () => {
    const appState = new FakeAppState();
    const lifecycle = createMobileLifecycle({ appState, network: new FakeNetwork() });

    expect(appState.listenerCount).toBe(1);
    lifecycle.dispose();
    expect(appState.listenerCount).toBe(0);
  });

  it("reports a failed network read instead of swallowing it", async () => {
    const failures: unknown[] = [];
    const network = new FakeNetwork();
    network.getNetworkStateAsync = () => Promise.reject(new Error("no radio"));
    const lifecycle = createMobileLifecycle({
      appState: new FakeAppState(),
      network,
      onReadFailure: (error) => failures.push(error),
    });
    await settle();

    expect(failures).toHaveLength(1);
    expect(lifecycle.getSnapshot().network).toBe("unknown");
    lifecycle.dispose();
  });
});
