import type { HostClient } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { BrowserProfileIdSchema, DeviceIdSchema } from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import { registerMobileMediaHost } from "./media-host-registry.js";

vi.mock("@react-navigation/native", () => ({
  StackActions: {
    pop: () => ({ type: "POP" }),
    push: (name: string, params?: Record<string, unknown>) => ({
      type: "PUSH",
      payload: { name, params },
    }),
    replace: (name: string, params?: Record<string, unknown>) => ({
      type: "REPLACE",
      payload: { name, params },
    }),
  },
}));

const { StackActions } = await import("@react-navigation/native");
const { openMobileTab, preconnectRemotePageMedia } = await import("./open-tab.js");
const { isPopup, openerOf } = await import("./popup-openers.js");

const globalWithExpo = globalThis as {
  expo?: {
    modules?: {
      PhoneDisplay?: {
        preconnectMediaLink?: (
          url: string,
          authHeader: string,
          apiVersion?: string,
        ) => Promise<void> | void;
      };
    };
  };
};
const originalExpo = globalWithExpo.expo;

afterEach(() => {
  if (originalExpo === undefined) {
    delete globalWithExpo.expo;
  } else {
    globalWithExpo.expo = originalExpo;
  }
});

it("replaces OpeningTab with WorkspaceBrowser without prematurely retaining the browser viewer", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  try {
    const work = host.getSnapshot().browserProfiles.find((profile) => profile.name === "Work")!;
    vi.spyOn(host, "tabViewer").mockReturnValue({
      kind: "page",
      sessionId: "sess_1",
      surfaceId: "surf_1",
    } as never);
    const retainBrowserViewer = vi.spyOn(host, "retainBrowserViewer");
    const routes: { key: string; name: string; params?: Record<string, unknown> | undefined }[] = [
      { key: "home", name: "Home" },
    ];
    const dispatch = vi.fn(
      (action: {
        type: string;
        payload?: { name?: string; params?: Record<string, unknown> };
        source?: string;
      }) => {
        if (action.type === "PUSH" && action.payload?.name) {
          routes.push({
            key: `route-${routes.length}`,
            name: action.payload.name,
            params: action.payload.params,
          });
        } else if (action.type === "REPLACE" && action.payload?.name) {
          const index = routes.findIndex((route) => route.key === action.source);
          if (index >= 0) {
            routes[index] = {
              key: `replaced-${index}`,
              name: action.payload.name,
              params: action.payload.params,
            };
          }
        }
      },
    );
    const navigation = {
      dispatch,
      getState: () => ({ key: "stack", index: routes.length - 1, routes }),
    };
    const failed = vi.fn();

    await openMobileTab({
      address: "https://example.com/",
      deploymentId: "dep_1",
      failed,
      hostClient: host as unknown as HostClient,
      navigation: navigation as never,
      target: {
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(work.id),
        url: "https://example.com/",
      },
    });

    expect(failed).not.toHaveBeenCalled();
    expect(retainBrowserViewer).not.toHaveBeenCalled();
    expect(routes.at(-1)?.name).toBe("WorkspaceBrowser");
    const tabId = routes.at(-1)?.params?.["tabId"] as string;
    expect(host.tabViewer(tabId)?.kind).toBe("page");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        ...StackActions.replace("WorkspaceBrowser", {
          deploymentId: "dep_1",
          tabId,
        }),
        source: "route-1",
        target: "stack",
      }),
    );
  } finally {
    host.dispose();
  }
});

it("preconnects the native media link concurrently with openTab for foreground remote webpages only", async () => {
  const preconnectMediaLink = vi.fn();
  globalWithExpo.expo = { modules: { PhoneDisplay: { preconnectMediaLink } } };

  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  try {
    const work = host.getSnapshot().browserProfiles.find((profile) => profile.name === "Work")!;
    const current = vi.fn(async () => "Bearer async-token");
    registerMobileMediaHost(host, {
      origin: "https://media.example",
      authorization: {
        cached: () => "Bearer cached-token",
        current,
      },
    });

    const events: string[] = [];
    preconnectMediaLink.mockImplementation(() => {
      events.push("preconnect");
    });
    const realOpenTab = host.openTab.bind(host);
    vi.spyOn(host, "openTab").mockImplementation(async (target) => {
      events.push("openTab");
      return realOpenTab(target);
    });

    const routes: { key: string; name: string; params?: Record<string, unknown> | undefined }[] = [
      { key: "home", name: "Home" },
    ];
    const navigation = {
      dispatch: (action: {
        type: string;
        payload?: { name?: string; params?: Record<string, unknown> };
        source?: string;
      }) => {
        if (action.type === "PUSH" && action.payload?.name) {
          routes.push({
            key: `route-${routes.length}`,
            name: action.payload.name,
            params: action.payload.params,
          });
        }
      },
      getState: () => ({ key: "stack", index: routes.length - 1, routes }),
    };

    await openMobileTab({
      address: "https://example.com/",
      deploymentId: "dep_1",
      failed: vi.fn(),
      hostClient: host as unknown as HostClient,
      navigation: navigation as never,
      target: {
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(work.id),
        url: "https://example.com/",
      },
    });

    expect(events).toEqual(["preconnect", "openTab"]);
    expect(preconnectMediaLink).toHaveBeenCalledTimes(1);
    expect(preconnectMediaLink).toHaveBeenCalledWith(
      "wss://media.example/v1/media",
      "Bearer cached-token",
      expect.any(String),
    );
    expect(current).not.toHaveBeenCalled();

    // Skips preconnect when backgrounded, targeting this phone locally, or opening a non-page target.
    preconnectMediaLink.mockClear();
    preconnectRemotePageMedia(
      host as unknown as HostClient,
      {
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(work.id),
        url: "https://example.com/",
      },
      { foreground: false },
    );
    preconnectRemotePageMedia(
      host as unknown as HostClient,
      {
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(work.id),
        url: "https://example.com/",
      },
      { foreground: true, localMachineId: work.homeRunnerId },
    );
    preconnectRemotePageMedia(
      host as unknown as HostClient,
      {
        kind: "page",
        guest: true,
        computerId: DeviceIdSchema.parse(work.homeRunnerId),
        url: "https://example.com/",
      },
      { foreground: true, localMachineId: work.homeRunnerId },
    );
    preconnectRemotePageMedia(
      host as unknown as HostClient,
      {
        kind: "window",
        computerId: DeviceIdSchema.parse(work.homeRunnerId),
        bundleId: "com.apple.Notes",
      },
      { foreground: true },
    );
    expect(preconnectMediaLink).not.toHaveBeenCalled();

    // Falls back to async current() authorization when no cached credential is present yet.
    const coldHost = new MockHostClient({ latencyMs: 0 });
    await coldHost.load();
    try {
      const coldCurrent = vi.fn(async () => "Bearer cold-token");
      registerMobileMediaHost(coldHost, {
        origin: "https://cold-media.example",
        authorization: { cached: () => null, current: coldCurrent },
      });
      preconnectRemotePageMedia(
        coldHost as unknown as HostClient,
        {
          kind: "page",
          profileId: BrowserProfileIdSchema.parse(work.id),
          url: "https://example.com/",
        },
        { foreground: true },
      );
      await vi.waitFor(() => expect(preconnectMediaLink).toHaveBeenCalledTimes(1));
      expect(coldCurrent).toHaveBeenCalledTimes(1);
      expect(preconnectMediaLink).toHaveBeenCalledWith(
        "wss://cold-media.example/v1/media",
        "Bearer cold-token",
        expect.any(String),
      );
    } finally {
      coldHost.dispose();
    }
  } finally {
    host.dispose();
  }
});

it("skips preconnectRemotePageMedia when unauthenticated or when logout/deployment-switch occurs while auth is in flight", async () => {
  const preconnectMediaLink = vi.fn();
  globalWithExpo.expo = { modules: { PhoneDisplay: { preconnectMediaLink } } };

  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  try {
    const work = host.getSnapshot().browserProfiles.find((profile) => profile.name === "Work")!;
    const baseSnapshot = host.getSnapshot();
    const target = {
      kind: "page" as const,
      profileId: BrowserProfileIdSchema.parse(work.id),
      url: "https://example.com/",
    };

    // 1. Unauthenticated / missing user / missing deploymentId: skips preconnect and never calls current().
    let snapshotOverride = {
      ...baseSnapshot,
      session: "authentication-required" as const,
      user: null,
    };
    const snapshotSpy = vi
      .spyOn(host, "getSnapshot")
      .mockImplementation(() => snapshotOverride as unknown as typeof baseSnapshot);
    const unauthCurrent = vi.fn(async () => "Bearer should-not-run");
    registerMobileMediaHost(host, {
      origin: "https://unauth-media.example",
      authorization: { cached: () => "Bearer cached-token", current: unauthCurrent },
    });
    preconnectRemotePageMedia(host as unknown as HostClient, target, { foreground: true });
    snapshotOverride = { ...baseSnapshot, user: null } as unknown as typeof snapshotOverride;
    preconnectRemotePageMedia(host as unknown as HostClient, target, { foreground: true });
    snapshotOverride = {
      ...baseSnapshot,
      deploymentId: null,
    } as unknown as typeof snapshotOverride;
    preconnectRemotePageMedia(host as unknown as HostClient, target, { foreground: true });
    expect(preconnectMediaLink).not.toHaveBeenCalled();
    expect(unauthCurrent).not.toHaveBeenCalled();

    // 2. Logout while authorization.current() is in flight: must NOT preconnect when token resolves.
    snapshotOverride = baseSnapshot as unknown as typeof snapshotOverride;
    let resolveLogoutAuth!: (header: string | null) => void;
    registerMobileMediaHost(host, {
      origin: "https://logout-media.example",
      authorization: {
        cached: () => null,
        current: () =>
          new Promise<string | null>((resolve) => {
            resolveLogoutAuth = resolve;
          }),
      },
    });
    preconnectRemotePageMedia(host as unknown as HostClient, target, { foreground: true });
    snapshotOverride = {
      ...baseSnapshot,
      session: "authentication-required" as const,
      user: null,
    };
    resolveLogoutAuth("Bearer stale-after-logout");
    await Promise.resolve();
    await Promise.resolve();
    expect(preconnectMediaLink).not.toHaveBeenCalled();

    // 3. Deployment switch while authorization.current() is in flight: must NOT preconnect.
    snapshotOverride = baseSnapshot as unknown as typeof snapshotOverride;
    let resolveSwitchAuth!: (header: string | null) => void;
    registerMobileMediaHost(host, {
      origin: "https://switch-media.example",
      authorization: {
        cached: () => null,
        current: () =>
          new Promise<string | null>((resolve) => {
            resolveSwitchAuth = resolve;
          }),
      },
    });
    preconnectRemotePageMedia(host as unknown as HostClient, target, { foreground: true });
    snapshotOverride = {
      ...baseSnapshot,
      deploymentId: "dep_other_deployment",
    } as unknown as typeof snapshotOverride;
    resolveSwitchAuth("Bearer stale-after-switch");
    await Promise.resolve();
    await Promise.resolve();
    expect(preconnectMediaLink).not.toHaveBeenCalled();

    snapshotSpy.mockRestore();
  } finally {
    host.dispose();
  }
});

it("pops the opening route and reports a synchronous preconnect failure", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  try {
    const failure = new Error("Unable to prepare media");
    registerMobileMediaHost(host, {
      origin: "https://media.example",
      authorization: {
        cached: () => {
          throw failure;
        },
        current: async () => null,
      },
    });
    const failed = vi.fn();
    const dispatch = vi.fn();
    const address = "https://example.com/";
    await openMobileTab({
      address,
      deploymentId: "dep_1",
      failed,
      hostClient: host,
      navigation: {
        dispatch,
        getState: () => ({
          key: "stack",
          index: 0,
          routes: [{ key: "opening", ...dispatch.mock.calls[0]?.[0].payload }],
        }),
      } as never,
      target: {
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(host.getSnapshot().browserProfiles[0]!.id),
        url: address,
      },
    });
    expect(dispatch).toHaveBeenLastCalledWith({ type: "POP", source: "opening", target: "stack" });
    expect(failed).toHaveBeenCalledWith(failure);
  } finally {
    host.dispose();
  }
});

it("keeps a page in front until the new tab exists, and shows it only while that tab still is", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  try {
    const dispatch = vi.fn();
    const failed = vi.fn();
    let params = { tabId: "tab_asked" };
    const open = (focused: boolean) =>
      openMobileTab({
        address: "https://example.com/",
        deploymentId: "dep_1",
        failed,
        hostClient: host,
        navigation: {
          dispatch,
          getState: () => ({
            index: 0,
            routes: [{ key: "page", name: "WorkspaceBrowser", params }],
          }),
          isFocused: () => focused,
        } as never,
        target: {
          kind: "page",
          profileId: BrowserProfileIdSchema.parse(host.getSnapshot().browserProfiles[0]!.id),
          url: "https://example.com/",
        },
      });
    await open(true);
    expect(dispatch).toHaveBeenCalledExactlyOnceWith({
      type: "PUSH",
      payload: {
        name: "WorkspaceBrowser",
        params: { deploymentId: "dep_1", tabId: expect.any(String) },
      },
    });
    // The person left the page for something else while the Host was asked.
    await open(false);
    expect(dispatch).toHaveBeenCalledOnce();
    // Or swiped to another tab in this same screen, and back again.
    const answered = open(true);
    params = { ...params };
    await answered;
    expect(dispatch).toHaveBeenCalledOnce();
    vi.spyOn(host, "openTab").mockRejectedValue(new Error("Refused"));
    await open(true);
    expect(failed).toHaveBeenCalledOnce();
  } finally {
    host.dispose();
  }
});

it("knows the page a link's new tab came from, which Back on its first page returns to", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  try {
    const openerTabId = [...host.getSnapshot().tabs.rows.keys()][0]!;
    const dispatch = vi.fn();
    await openMobileTab({
      address: "https://example.com/",
      deploymentId: "dep_1",
      failed: (error) => {
        throw error;
      },
      hostClient: host,
      navigation: {
        dispatch,
        getState: () => ({ index: 0, routes: [{ key: "page", name: "WorkspaceBrowser" }] }),
        isFocused: () => true,
      } as never,
      openerTabId,
      target: {
        kind: "page",
        profileId: BrowserProfileIdSchema.parse(host.getSnapshot().browserProfiles[0]!.id),
        url: "https://example.com/",
      },
    });
    const { tabId } = dispatch.mock.lastCall![0].payload.params;
    expect(openerOf(host, tabId)).toBe(openerTabId);
    // The person opened it: a restart comes back to it, as to any tab of theirs.
    expect(isPopup(host, tabId)).toBe(false);
  } finally {
    host.dispose();
  }
});
