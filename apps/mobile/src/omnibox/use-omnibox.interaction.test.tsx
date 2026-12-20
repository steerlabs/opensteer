// @vitest-environment happy-dom
import { everyProfile, HttpHostClient, resourceBackedFields } from "@opensteer/client/host";
import { MockHostClient, MockPersonalHost } from "@opensteer/client/mock";
import { BrowserProfileIdSchema } from "@opensteer/core";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Alert: { alert: vi.fn() },
}));
vi.mock("expo-haptics", () => ({
  NotificationFeedbackType: { Error: "error", Success: "success", Warning: "warning" },
  notificationAsync: vi.fn(async () => undefined),
  selectionAsync: vi.fn(async () => undefined),
}));
vi.mock("../computers/here-device.js", () => ({ useHereDeviceId: () => null }));

const { useOmnibox } = await import("./use-omnibox.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const roots: Root[] = [];
const hosts: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const host of hosts.splice(0)) host.dispose();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe("useOmnibox network hygiene and lifecycle", () => {
  it("performs zero reads while inactive, loads once on activation, serves cache on reactivation and re-reads the chosen browser", async () => {
    const host = new MockHostClient({ automations: "absent", latencyMs: 0 });
    hosts.push(host);
    await host.load();
    const deploymentId = host.getSnapshot().deploymentId!;
    const work = host.getSnapshot().browserProfiles.find((profile) => profile.name === "Work")!;
    const personal = host
      .getSnapshot()
      .browserProfiles.find((profile) => profile.name === "Personal")!;
    host.browserPreferences.pickBrowser({ kind: "profile", profileId: work.id });

    const listApps = vi.spyOn(host, "listApprovedComputerApps");
    const readPlugins = host.rpc["plugins.installed.list"];
    const listPlugins = vi.fn(readPlugins);
    Object.defineProperty(host.rpc, "plugins.installed.list", { value: listPlugins });
    const loadHistory = vi.spyOn(host.browserHistory, "load");
    const listWindows = vi.spyOn(host, "listComputerAppWindows");

    let latest!: ReturnType<typeof useOmnibox>;
    const visibleCounts: number[] = [];
    function Harness(props: { readonly active: boolean; readonly query: string }) {
      latest = useOmnibox({
        actionKey: "test-omnibox",
        active: props.active,
        deploymentId,
        hostClient: host,
        isCurrent: () => true,
        lead: "open-tab",
        onShow: () => undefined,
        query: props.query,
      });
      useLayoutEffect(() => {
        if (latest.showResults) visibleCounts.push(latest.results.length);
      });
      return null;
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    // 1. Inactive mount + tab updates + history change notice -> zero reads.
    await act(async () => root.render(<Harness active={false} query="" />));
    await act(async () => {
      await host.openTab({
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(work.id),
        url: "https://silent.example/",
      });
      host.browserHistory.changed(work.id);
    });
    expect(listApps).not.toHaveBeenCalled();
    expect(listPlugins).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(listWindows).not.toHaveBeenCalled();

    // 2. Activate -> exactly one read of each source, never listComputerAppWindows.
    await act(async () => root.render(<Harness active query="" />));
    await vi.waitFor(() => {
      expect(latest.sources.approvedApps).not.toBeNull();
      expect(latest.sources.plugins.length).toBeGreaterThan(0);
    });
    expect(listApps).toHaveBeenCalledTimes(1);
    expect(listPlugins).toHaveBeenCalledTimes(1);
    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(loadHistory).toHaveBeenLastCalledWith(everyProfile);
    expect(listWindows).not.toHaveBeenCalled();
    expect(latest.choice).toEqual({ kind: "profile", profileId: work.id });

    // 3. Deactivate -> history unsubscribes, so history.changed triggers nothing further.
    await act(async () => root.render(<Harness active={false} query="" />));
    await act(async () => {
      host.browserHistory.changed(work.id);
      await host.openTab({
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(work.id),
        url: "https://silent-2.example/",
      });
    });
    expect(listApps).toHaveBeenCalledTimes(1);
    expect(listPlugins).toHaveBeenCalledTimes(1);
    expect(loadHistory).toHaveBeenCalledTimes(1);

    // 4. Another surface changes the chosen browser while Tabs stays mounted inactive.
    host.browserPreferences.pickBrowser({ kind: "profile", profileId: personal.id });
    const pendingRevalidate =
      Promise.withResolvers<Awaited<ReturnType<typeof host.listApprovedComputerApps>>>();
    listApps.mockImplementationOnce(() => pendingRevalidate.promise);

    // Reactivate -> cached approvedApps is available immediately while revalidating once,
    // and choice picks up Personal immediately.
    await act(async () => root.render(<Harness active query="calendar" />));
    expect(latest.choice).toEqual({ kind: "profile", profileId: personal.id });
    expect(latest.sources.approvedApps).not.toBeNull();
    expect(latest.results[0]).toMatchObject({ kind: "app", title: "Calendar" });
    // The field renders first. There must be no intermediate "Nothing matches" frame.
    expect(visibleCounts.length).toBeGreaterThan(0);
    expect(visibleCounts).not.toContain(0);
    expect(listApps).toHaveBeenCalledTimes(2);
    expect(loadHistory).toHaveBeenCalledTimes(2);
    expect(loadHistory).toHaveBeenLastCalledWith(everyProfile);
    expect(listWindows).not.toHaveBeenCalled();

    await act(async () => pendingRevalidate.resolve([]));
  });

  it("touches zero non-availability resource-backed fields while inactive, updates Guest when browserPlacements changes, and clears offline warnings on profile switch", async () => {
    const host = new MockHostClient({ automations: "absent", latencyMs: 0 });
    hosts.push(host);
    await host.load();
    const deploymentId = host.getSnapshot().deploymentId!;

    // Track every resource-backed field read via snapshotReader (matching HttpHostClient's
    // production resource-interest mechanism) plus any accidental object spread of getSnapshot().
    const accessedKinds = new Set<string>();
    const rawGetSnapshot = host.getSnapshot.bind(host);
    let placementsOverride: ReturnType<typeof rawGetSnapshot>["browserPlacements"] | null = [];
    const trackedListeners = new Set<() => void>();
    const rawSubscribe = host.subscribe.bind(host);
    vi.spyOn(host, "subscribe").mockImplementation((listener) => {
      trackedListeners.add(listener);
      const unsub = rawSubscribe(listener);
      return () => {
        trackedListeners.delete(listener);
        unsub();
      };
    });
    const emitPlacementUpdate = (
      next: ReturnType<typeof rawGetSnapshot>["browserPlacements"] | null,
    ) => {
      placementsOverride = next;
      for (const listener of Array.from(trackedListeners)) listener();
    };
    vi.spyOn(host, "getSnapshot").mockImplementation(() => {
      const base = rawGetSnapshot();
      const target =
        placementsOverride === null ? base : { ...base, browserPlacements: placementsOverride };
      return new Proxy(target, {
        ownKeys(obj) {
          // Spreading hostClient.getSnapshot() enumerates every resource-backed field on HttpHostClient.
          for (const kinds of Object.values(resourceBackedFields)) {
            for (const kind of kinds) accessedKinds.add(kind);
          }
          return Reflect.ownKeys(obj);
        },
      });
    });
    let openReaders = 0;
    const openKindsByReader = new Map<number, Set<string>>();
    let nextReaderId = 1;
    Object.defineProperty(host, "snapshotReader", {
      configurable: true,
      value: () => {
        const readerId = nextReaderId++;
        const kinds = new Set<string>();
        const views = new WeakMap<object, ReturnType<typeof rawGetSnapshot>>();
        return {
          close: () => {
            openReaders -= 1;
            openKindsByReader.delete(readerId);
          },
          open: () => {
            openReaders += 1;
            openKindsByReader.set(readerId, kinds);
          },
          view: (snapshot: ReturnType<typeof rawGetSnapshot>) => {
            const held = views.get(snapshot);
            if (held) return held;
            const proxy = new Proxy(snapshot, {
              get(obj, prop, receiver) {
                if (typeof prop === "string" && prop in resourceBackedFields) {
                  for (const kind of resourceBackedFields[
                    prop as keyof typeof resourceBackedFields
                  ]) {
                    accessedKinds.add(kind);
                    kinds.add(kind);
                  }
                }
                return Reflect.get(obj, prop, receiver);
              },
            });
            views.set(snapshot, proxy);
            return proxy;
          },
        };
      },
    });

    let latest!: ReturnType<typeof useOmnibox>;
    function Harness(props: { readonly active: boolean; readonly query: string }) {
      latest = useOmnibox({
        actionKey: "test-omnibox-hygiene",
        active: props.active,
        deploymentId,
        hostClient: host,
        isCurrent: () => true,
        lead: "open-tab",
        onShow: () => undefined,
        query: props.query,
      });
      return null;
    }

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);

    // 1. Inactive mount: ONLY browser-availability may be observed — never settings, identity,
    //    machines, profiles, placements, environments, harnesses, or tabs!
    await act(async () => root.render(<Harness active={false} query="" />));
    expect([...accessedKinds]).toEqual(["browser-availability"]);
    expect(openReaders).toBe(1);

    // 2. While inactive with zero placements, supply a placement-only update restoring placements,
    //    then activate: Guest and its Go row must reflect live browserPlacements!
    await act(async () => emitPlacementUpdate(null));
    await act(async () => root.render(<Harness active query="stripe.com" />));
    expect(latest.profiles.find((p) => p.identity.kind === "guest")?.available).toBe(true);
    expect(latest.results.find((r) => r.kind === "address")?.available).toBe(true);

    // Never spread the full snapshot even while active: unrelated resources stay untouched.
    expect(accessedKinds.has("settings")).toBe(false);
    expect(accessedKinds.has("identity")).toBe(false);
    expect(accessedKinds.has("owner-profile")).toBe(false);
    expect(accessedKinds.has("environment")).toBe(false);
    expect(accessedKinds.has("harness")).toBe(false);

    // Removing placements updates Guest availability to false without unrelated changes.
    await act(async () => emitPlacementUpdate([]));
    expect(latest.profiles.find((p) => p.identity.kind === "guest")?.available).toBe(false);

    // Restoring placements makes Guest available again.
    await act(async () => emitPlacementUpdate(null));
    expect(latest.profiles.find((p) => p.identity.kind === "guest")?.available).toBe(true);

    // 3. Offline profile refusal clears immediately when switching to an online profile.
    const travel = rawGetSnapshot().browserProfiles.find((p) => p.name === "Travel")!;
    const work = rawGetSnapshot().browserProfiles.find((p) => p.name === "Work")!;
    await act(async () => latest.pick({ kind: "profile", profileId: travel.id }));
    await act(async () => latest.submit());
    expect(latest.line?.text).toContain("offline");
    await act(async () => latest.pick({ kind: "profile", profileId: work.id }));
    expect(latest.line).toBeNull();

    // 4. Deactivating immediately closes all active-only readers so zero extra resource
    //    subscriptions persist at rest.
    await act(async () => root.render(<Harness active={false} query="" />));
    expect(openReaders).toBe(1);
    expect([...openKindsByReader.values()].flatMap((set) => [...set])).toEqual([
      "browser-availability",
    ]);
  });

  it("releases all search-only wire resource watches (including tabs and profiles) on real HttpHostClient after closing search", async () => {
    vi.useFakeTimers();
    const seed = new MockHostClient({ automations: "absent", latencyMs: 0 });
    await seed.load();
    const host = new MockPersonalHost(seed);
    const watches: (readonly string[])[] = [];
    const detailReads: string[] = [];
    const client = new HttpHostClient({
      baseUrl: "http://scoped-host",
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname.endsWith("/resources.detail.get")) {
          detailReads.push(JSON.parse(url.searchParams.get("input")!).kind as string);
        }
        return host.fetch(input, init);
      },
      webSocketFactory: () => {
        const socket = host.connect();
        const send = socket.send.bind(socket);
        socket.send = (data: string) => {
          const frame = JSON.parse(data) as {
            readonly type?: string;
            readonly interests?: string[];
          };
          if (frame.type === "client.resources.watch" && Array.isArray(frame.interests)) {
            watches.push([...frame.interests].sort());
          }
          send(data);
        };
        return socket;
      },
      capabilities: [],
    });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let latest!: ReturnType<typeof useOmnibox>;
    function Harness(props: { readonly active: boolean; readonly query: string }) {
      latest = useOmnibox({
        actionKey: "test-omnibox-wire-release",
        active: props.active,
        deploymentId: client.getSnapshot().deploymentId ?? "dep_test",
        hostClient: client,
        isCurrent: () => true,
        lead: "open-tab",
        onShow: () => undefined,
        query: props.query,
      });
      return null;
    }

    try {
      await client.load();
      await act(async () => {
        root.render(<Harness active={false} query="" />);
        await Promise.resolve();
      });

      // Idle mount only watches browser-availability — never tabs, profiles, machines or placements.
      expect(watches.at(-1)).toEqual(["browser-availability"]);
      expect(detailReads.filter((kind) => kind !== "browser-availability")).toEqual([]);

      // Activating search watches tabs, tab-layout, browser-profile, machine and browser-placement.
      await act(async () => {
        root.render(<Harness active query="launch" />);
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(watches.at(-1)).toEqual(
        expect.arrayContaining([
          "browser-availability",
          "browser-placement",
          "browser-profile",
          "machine",
          "tab",
          "tab-layout",
        ]),
      );
      expect(latest.results.length).toBeGreaterThan(0);

      // Deactivating search releases every active-only reader; past the 5s reader grace window,
      // wire watches drop back to browser-availability only and fresh revisions fetch nothing else.
      await act(async () => {
        root.render(<Harness active={false} query="" />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(watches.at(-1)).toEqual(["browser-availability"]);

      const readsAfterClose = detailReads.length;
      await act(async () => {
        await client.refresh();
        await vi.advanceTimersByTimeAsync(1_000);
      });
      const postCloseKinds = detailReads.slice(readsAfterClose);
      expect(postCloseKinds).not.toContain("browser-profile");
      expect(postCloseKinds).not.toContain("tab");
      expect(postCloseKinds).not.toContain("tab-layout");
      expect(postCloseKinds).not.toContain("machine");
      expect(postCloseKinds).not.toContain("browser-placement");
    } finally {
      act(() => root.unmount());
      client.dispose();
      host.dispose();
      seed.dispose();
      vi.useRealTimers();
    }
  });
});
