// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { clientTimeoutError } from "@opensteer/client/connections";
import { pinTabInput } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { usePlace, usePlaceAgents } from "@opensteer/client/react";
import { expect, it, vi } from "vitest";
import {
  BrowserSessionIdSchema,
  createLocalTabId,
  TabTargetSchema,
  type TabId,
} from "@opensteer/core";
import {
  DesktopBrowserPresentationIdSchema,
  type DesktopPersonalTabCommand,
  type DesktopBrowserPresentationEvent,
  type DesktopBrowserPresentationBridge,
} from "@opensteer/protocol/desktop";
import { TabSyncLocalInputSchema } from "@opensteer/protocol/tabs";
import {
  beginLocalPage,
  captureLocalDesktopPreview,
  localOpening,
  reconcileClose,
} from "./navigation.js";
import {
  click,
  client,
  element,
  goTo,
  history,
  hostedDeploymentAccess,
  mount,
  pageTab,
  pressEnter,
  tabSearch,
  typeInto,
  until,
} from "./workspace.interaction.test-support.js";

function nativeBridge(initialLocalProfiles?: {
  readonly deploymentId: string | null;
  readonly runnerId: string | null;
  readonly profileIds: readonly string[];
}) {
  const sessionId = BrowserSessionIdSchema.parse(`bsn_${crypto.randomUUID()}`);
  const presentationId = DesktopBrowserPresentationIdSchema.parse(crypto.randomUUID());
  const listeners = new Set<(event: DesktopBrowserPresentationEvent) => void>();
  let localProfilesState =
    initialLocalProfiles?.deploymentId && initialLocalProfiles.runnerId
      ? {
          deploymentId: initialLocalProfiles.deploymentId,
          runnerId: initialLocalProfiles.runnerId,
          profileIds: [...initialLocalProfiles.profileIds],
        }
      : null;
  const emitLocalProfiles = (next: {
    readonly deploymentId: string | null;
    readonly runnerId: string | null;
    readonly profileIds: readonly string[];
  }) => {
    localProfilesState =
      next.deploymentId && next.runnerId
        ? {
            deploymentId: next.deploymentId,
            runnerId: next.runnerId,
            profileIds: [...next.profileIds],
          }
        : null;
    for (const listener of listeners) {
      listener({
        type: "local-profiles",
        deploymentId: next.deploymentId as never,
        runnerId: next.runnerId as never,
        profileIds: [...next.profileIds] as never,
      });
    }
  };
  const bridge = {
    isLocal: vi.fn(async () => true),
    ...(initialLocalProfiles
      ? {
          localProfiles: vi.fn(async () =>
            localProfilesState
              ? ({
                  deploymentId: localProfilesState.deploymentId,
                  runnerId: localProfilesState.runnerId,
                  profileIds: [...localProfilesState.profileIds],
                } as never)
              : { deploymentId: null, runnerId: null, profileIds: [] },
          ),
        }
      : {}),
    update: vi.fn<DesktopBrowserPresentationBridge["update"]>(async () => ({
      revision: 0,
      sessionId,
    })),
    present: vi.fn<DesktopBrowserPresentationBridge["present"]>(async () => ({
      revision: 0,
      presentationId,
    })),
    onEvent: (listener: (event: DesktopBrowserPresentationEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    release: vi.fn(async () => undefined),
    acquireOverlay: vi.fn(async () => undefined),
    releaseOverlay: vi.fn(async () => undefined),
    focusPage: vi.fn(async () => undefined),
  };
  return { sessionId, presentationId, listeners, bridge, emitLocalProfiles };
}

it.each(["profile", "guest"])(
  "presents a new local %s while offline, then registers the same tab without remounting",
  async (identity) => {
    localStorage.setItem("opensteer.sidebar-collapsed", "true");
    await mount("/");
    const snapshot = client.getSnapshot();
    const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId)!;
    const machine = snapshot.machines.find((entry) => entry.selfRunnerId === profile.homeRunnerId)!;
    const { sessionId, listeners, bridge, emitLocalProfiles } = nativeBridge(
      identity === "profile"
        ? {
            deploymentId: snapshot.deploymentId,
            runnerId: profile.homeRunnerId!,
            profileIds: [profile.id],
          }
        : undefined,
    );
    vi.stubGlobal("opensteerDesktop", {
      browserPresentation: bridge,
      setBadgeCount: async () => undefined,
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, 600),
    );
    const url = "https://instant.test/";
    const target = TabTargetSchema.parse(
      identity === "guest"
        ? { kind: "page", guest: true, computerId: machine.id, url }
        : { kind: "page", profileId: profile.id, url },
    );
    const get = vi
      .spyOn(client, "getSnapshot")
      .mockReturnValue({ ...snapshot, connection: "offline" });
    const subscribe = vi.spyOn(client, "subscribe");
    const register = vi.spyOn(client, "registerLocalTab");
    const activate = vi.spyOn(client, "activateTab");
    const open = vi.spyOn(client, "openTab");
    const sync = vi.spyOn(client, "syncLocalTabs");
    expect(beginLocalPage(client, target, "elsewhere")).toBeNull();
    if (identity === "profile") {
      await act(async () => {
        beginLocalPage(client, target, machine.id);
        emitLocalProfiles({
          deploymentId: snapshot.deploymentId,
          runnerId: profile.homeRunnerId!,
          profileIds: [profile.id],
        });
      });
    }
    expect(bridge.update).not.toHaveBeenCalled();
    let tabId!: TabId;
    await act(async () => {
      tabId = beginLocalPage(client, target, machine.id)!;
      expect(bridge.update).toHaveBeenCalledExactlyOnceWith({
        localPage: {
          type: "open",
          deploymentId: snapshot.deploymentId,
          runnerId: profile.homeRunnerId,
          tabId,
          profileId: identity === "guest" ? null : profile.id,
          url,
        },
      });
      await goTo!(`/?panel=browser&tab=${tabId}`);
    });
    await until("Local page was not presented", () =>
      expect(bridge.present).toHaveBeenCalledOnce(),
    );
    expect(bridge.present.mock.calls[0]![0]).toMatchObject({ sessionId, surfaceId: tabId });
    const moved = "https://instant.test/next";
    await act(async () => {
      for (const receive of listeners)
        receive({
          type: "local-tab",
          tabId,
          sessionId,
          title: "Next",
          url: moved,
          loading: false,
          pendingUrl: null,
          progress: null,
          navigationError: null,
        });
    });
    expect(snapshot.tabs.get(tabId)).toMatchObject({
      url: moved,
      title: "Next",
      residency: "live",
      loading: false,
    });
    expect(register).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    await act(async () => {
      get.mockRestore();
      for (const [notify] of subscribe.mock.calls.slice()) notify();
    });
    await until("The local tab never registered", () => expect(sync).toHaveBeenCalledOnce());
    expect(register).not.toHaveBeenCalled();
    expect(sync.mock.calls[0]![0]).toMatchObject({ tabs: [{ tabId, url: moved }] });
    expect(bridge.present).toHaveBeenCalledOnce();
    expect(bridge.release).not.toHaveBeenCalled();
    const close = element<HTMLButtonElement>(
      `.tab-strip__tab[data-place-key="${tabId}"] .tab-strip__close`,
    );
    bridge.update.mockResolvedValueOnce({ revision: 0, closed: false });
    await act(async () => close.click());
    expect(snapshot.tabs.get(tabId)).toBeDefined();
    bridge.update.mockResolvedValueOnce({ revision: 0, closed: true });
    await act(async () => close.click());
    expect(snapshot.tabs.get(tabId)).toBeUndefined();
    expect(sync).toHaveBeenCalledWith({
      runnerId: profile.homeRunnerId,
      tabs: [],
      closedTabs: [{ tabId, generation: 1 }],
    });
  },
);

it.each(["guest", "profile"])(
  "projects %s popups offline, follows only foreground tabs and syncs their live IDs",
  async (kind) => {
    await mount("/");
    const snapshot = client.getSnapshot();
    const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId)!;
    const machine = snapshot.machines.find((entry) => entry.selfRunnerId === profile.homeRunnerId)!;
    const { bridge, listeners, emitLocalProfiles } = nativeBridge(
      kind === "profile"
        ? {
            deploymentId: snapshot.deploymentId,
            runnerId: profile.homeRunnerId!,
            profileIds: [profile.id],
          }
        : undefined,
    );
    vi.stubGlobal("opensteerDesktop", {
      browserPresentation: bridge,
      setBadgeCount: async () => {},
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, 600),
    );
    const get = vi
      .spyOn(client, "getSnapshot")
      .mockReturnValue({ ...snapshot, connection: "offline" });
    const subscribe = vi.spyOn(client, "subscribe");
    const sync = vi.spyOn(client, "syncLocalTabs");
    const target = TabTargetSchema.parse({
      kind: "page",
      ...(kind === "guest" ? { guest: true, computerId: machine.id } : { profileId: profile.id }),
      url: "https://opener.test/",
    });
    let openerTabId!: TabId;
    await act(async () => {
      if (kind === "profile") {
        beginLocalPage(client, target, machine.id);
        emitLocalProfiles({
          deploymentId: snapshot.deploymentId,
          runnerId: profile.homeRunnerId!,
          profileIds: [profile.id],
        });
      }
      openerTabId = beginLocalPage(client, target, machine.id)!;
      await goTo!("/?panel=browser&tab=" + openerTabId);
    });
    await until("Missing opener", () => expect(bridge.present).toHaveBeenCalledOnce());
    const popup = async (background: boolean) => {
      const tabId = createLocalTabId();
      const sessionId = BrowserSessionIdSchema.parse("bsn_" + crypto.randomUUID());
      await act(async () => {
        for (const receive of listeners)
          receive({
            type: "local-tab",
            background,
            openerTabId,
            tabId,
            sessionId,
            url: "https://child.test/",
            title: "Child",
            pendingUrl: null,
            loading: false,
            navigationError: null,
          });
        expect(localOpening(client, tabId)?.sessionId).toBe(sessionId);
        expect(snapshot.tabs.get(tabId)).toMatchObject({
          profile: snapshot.tabs.get(openerTabId)!.profile,
          title: "Child",
          residency: "live",
        });
        expect(snapshot.tabs.strip.ordered.indexOf(tabId)).toBe(
          snapshot.tabs.strip.ordered.indexOf(openerTabId) + 1,
        );
      });
      return { tabId, sessionId };
    };
    const behind = await popup(true);
    expect(bridge.present).toHaveBeenCalledOnce();
    const front = await popup(false);
    await until("The foreground popup did not get the stage", () =>
      expect(bridge.present.mock.calls.at(-1)?.[0]).toMatchObject({
        surfaceId: front.tabId,
        sessionId: front.sessionId,
      }),
    );
    expect(
      bridge.update.mock.calls.filter(
        ([request]) => "localPage" in request && request.localPage.type === "open",
      ),
    ).toHaveLength(1);
    expect(sync).not.toHaveBeenCalled();
    await act(async () => {
      get.mockRestore();
      for (const [notify] of subscribe.mock.calls.slice()) notify();
    });
    await until("Missing popup sync", () => expect(sync).toHaveBeenCalledOnce());
    const sent = TabSyncLocalInputSchema.parse(sync.mock.calls[0]![0]);
    for (const { tabId } of [front, behind])
      expect(sent.tabs.find((row) => row.tabId === tabId)).toMatchObject({
        openerTabId,
        url: "https://child.test/",
      });
    await act(async () => {
      for (const receive of listeners) receive({ type: "local-tab-ended", ...behind });
    });
    expect(snapshot.tabs.get(behind.tabId)).toBeUndefined();
    expect(snapshot.tabs.get(front.tabId)).toBeDefined();
  },
);

async function mountDesktop(hosting = false, readyProfileIds?: readonly string[]) {
  const deploymentId = "dep_00000000-0000-4000-8000-000000000001";
  const runnerId = "rnr_88888888-8888-4888-8888-888888888888";
  const native = nativeBridge({
    deploymentId,
    runnerId,
    profileIds: readyProfileIds ?? [],
  });
  type Shell = NonNullable<NonNullable<Parameters<typeof mount>[1]>["shell"]>;
  let command: ((event: DesktopPersonalTabCommand) => void) | undefined;
  const desktopBridge = {
    browserPresentation: native.bridge,
    setBadgeCount: async () => undefined,
    getLocalVisibility: async () => true,
    onLocalVisibilityChanged: () => () => {},
    getLocalExecutionStatus: async () => ({
      available: true,
      computerName: "Studio Mac",
      deploymentId,
      platform: "macos",
      runner: {
        detail: "Running.",
        enrolled: true,
        environmentId: null,
        runnerId,
        state: "running",
      },
      schemaVersion: 5,
    }),
    onLocalExecutionStatusChanged: () => () => {},
    onPersonalTabCommand: (receive: typeof command) => {
      command = receive;
      return () => {
        command = undefined;
      };
    },
  } as unknown as NonNullable<Shell["desktopBridge"]>;
  vi.stubGlobal("opensteerDesktop", desktopBridge);
  const desktopDeployment = {
    access: "owner",
    activeOrigin: "https://mac-mini.example",
    canonicalOrigin: "https://mac-mini.example",
    id: deploymentId,
    kind: "personal",
    lastUsedAt: null,
    name: "Mac mini",
    onThisComputer: hosting,
    routes: [],
  } as unknown as NonNullable<Shell["desktopDeployment"]>;
  await mount("/", {
    shell: {
      desktopBridge,
      desktopDeployment,
      ...(hosting ? { deploymentAccess: hostedDeploymentAccess(deploymentId) } : {}),
    },
  });
  const hostingRunnerId = hosting
    ? (client.getSnapshot().browserProfiles.find((entry) => entry.name === "Personal")
        ?.homeRunnerId ?? runnerId)
    : runnerId;
  const defaultReady =
    readyProfileIds ??
    client
      .getSnapshot()
      .browserProfiles.filter((entry) => entry.homeRunnerId === hostingRunnerId)
      .map((entry) => entry.id);
  await act(async () => {
    native.emitLocalProfiles({
      deploymentId,
      runnerId: hostingRunnerId,
      profileIds: defaultReady,
    });
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 800, 600),
  );
  await until("Missing native tab shortcuts", () => expect(command).toBeDefined());
  const send = (event: DesktopPersonalTabCommand) => act(async () => command!(event));
  const openGuest = async (url: string) => {
    await send({ type: "new-tab" });
    const field = element<HTMLInputElement>(".start-page__input");
    await typeInto(field, url);
    await pressEnter(field);
    await until("Missing native page", () => expect(native.bridge.present).toHaveBeenCalledOnce());
    return native.bridge.present.mock.calls[0]![0].surfaceId;
  };
  return { ...native, deploymentId, runnerId, send, openGuest };
}

function holdRegistration() {
  const reply = Promise.withResolvers<void>();
  const register = client.registerLocalTab;
  const registration = vi
    .spyOn(client, "registerLocalTab")
    .mockImplementationOnce(async (request) => {
      await reply.promise;
      return register(request);
    });
  return { registration, release: () => act(async () => reply.resolve()) };
}

it.each([
  ["main", "Personal", "example.org", "https://example.org/"],
  ["connected", "Design", "local search", "https://www.google.com/search?q=local%20search"],
] as const)(
  "starts the chosen profile on the %s desktop before Host registration answers",
  async (device, name, input, url) => {
    const { bridge, send } = await mountDesktop(device === "main");
    const snapshot = client.getSnapshot();
    const profile = snapshot.browserProfiles.find((entry) => entry.name === name)!;
    client.browserPreferences.pickBrowser({ kind: "profile", profileId: profile.id });
    const { registration, release } = holdRegistration();
    const open = vi.spyOn(client, "openTab");
    const activate = vi.spyOn(client, "activateTab");
    const before = snapshot.tabs.strip.ordered;
    await send({ type: "new-tab" });
    const field = element<HTMLInputElement>(".start-page__input");
    expect(document.activeElement).toBe(field);
    expect(element(".start-page__pill").textContent).toContain(name);
    expect(snapshot.tabs.strip.ordered).toEqual(before);
    expect(document.querySelector(".browser-sync")).toBeNull();
    expect(bridge.update).not.toHaveBeenCalled();
    expect(registration).not.toHaveBeenCalled();
    await typeInto(field, input);
    await pressEnter(field);
    await until("Local page blocked by Host registration", () =>
      expect(bridge.present).toHaveBeenCalledOnce(),
    );
    const tabId = bridge.present.mock.calls[0]![0].surfaceId;
    const target = { tabId, url, profileId: profile.id, runnerId: profile.homeRunnerId };
    expect(bridge.update).toHaveBeenCalledWith({
      localPage: { type: "open", deploymentId: snapshot.deploymentId, ...target },
    });
    expect(registration).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
    expect(open).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
    expect(document.querySelector(".browser-sync")).toBeNull();
    await release();
    expect(activate).toHaveBeenCalledWith(tabId, expect.anything());
    expect(bridge.present).toHaveBeenCalledOnce();
  },
);

it("keeps the failed address and reloads locally before the Host has registered the page", async () => {
  const { openGuest, bridge, listeners, sessionId, presentationId } = await mountDesktop();
  const { release } = holdRegistration();
  const failedUrl = "https://missing.invalid/path";
  const surfaceId = await openGuest(failedUrl);
  await act(async () => {
    for (const receive of listeners)
      receive({
        type: "navigation",
        sessionId,
        surfaceId,
        presentationId,
        revision: 0,
        url: "chrome-error://chromewebdata/",
        loading: false,
        progress: null,
        pendingUrl: null,
        canGoBack: false,
        canGoForward: false,
        zoomFactor: 1,
        navigationError: { kind: "dns", code: "net::ERR_NAME_NOT_RESOLVED", failedUrl },
      });
  });
  expect(element(".browser-error").textContent).toContain("missing.invalid");
  const address = element<HTMLInputElement>('input[aria-label="Search or enter address"]');
  expect(address.value).toBe(failedUrl);
  expect(address.disabled).toBe(false);
  expect(document.querySelector(".browser-sync")).toBeNull();
  await click(element('.browser-toolbar [aria-label="Reload page"]'));
  expect(bridge.update.mock.lastCall?.[0]).toMatchObject({
    local: { surfaceId, command: { type: "navigation.reload" } },
  });
  await release();
});

it.each(["timeout", "refusal"])(
  "recovers from a Host %s without opening the local page twice",
  async (failure) => {
    localStorage.setItem("opensteer.sidebar-collapsed", "true");
    const { bridge, openGuest, sessionId } = await mountDesktop();
    const register = vi.spyOn(client, "registerLocalTab");
    const first = Promise.withResolvers<never>();
    const activate = vi
      .spyOn(client, "activateTab")
      .mockReturnValueOnce(first.promise)
      .mockImplementation(async (surfaceId) => ({ kind: "page", sessionId, surfaceId }));
    const tabId = await openGuest("https://local.test");
    expect(document.querySelector(".browser-sync")).toBeNull();
    if (failure === "refusal") {
      await act(async () => first.reject(new Error("Denied")));
      expect(element(".browser-notice").textContent).toContain("couldn’t sync");
      await click(element(".browser-notice button"));
    } else {
      vi.useFakeTimers();
      try {
        await act(async () => first.reject(clientTimeoutError("Timed out")));
        expect(document.querySelector(".browser-notice")).toBeNull();
        await act(async () => {
          await vi.advanceTimersByTimeAsync(500);
        });
      } finally {
        vi.useRealTimers();
      }
    }
    expect(activate.mock.calls.map(([id]) => id)).toEqual([tabId, tabId]);
    expect(document.querySelector(".browser-notice")).toBeNull();
    expect(register).toHaveBeenCalledOnce();
    expect(bridge.present).toHaveBeenCalledOnce();
    expect(bridge.release).not.toHaveBeenCalled();
    const before = client.getSnapshot().tabs.strip.ordered;
    await click(element(".tab-strip__new"));
    expect(document.activeElement).toBe(element(".start-page__input"));
    expect(client.getSnapshot().tabs.strip.ordered).toEqual(before);
    expect(
      bridge.update.mock.calls.filter(
        ([request]) => "localPage" in request && request.localPage.type === "open",
      ),
    ).toHaveLength(1);
  },
);

it.each([false, true])(
  "bounds retries and stops them when leaving the tab (leave %s)",
  async (leave) => {
    const { send, openGuest } = await mountDesktop();
    const pending = Promise.withResolvers<never>();
    const timeout = clientTimeoutError("Timed out");
    const activate = vi
      .spyOn(client, "activateTab")
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValue(timeout);
    await openGuest("https://local.test");
    expect(activate).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    try {
      await act(async () => pending.reject(timeout));
      if (leave) await send({ type: "new-tab" });
      for (const delay of [500, 1000, 60000])
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
      expect(activate).toHaveBeenCalledTimes(leave ? 1 : 3);
      if (!leave) expect(element(".browser-notice button").textContent).toBe("Try again");
    } finally {
      vi.useRealTimers();
    }
  },
);

it("offers this computer a profile of its own in one press, then browses with it", async () => {
  // Personal is on another Mac: having it never hides either offer.
  const { runnerId } = await mountDesktop();
  const design = client.getSnapshot().browserProfiles.find((entry) => entry.name === "Design")!;
  expect(design.homeRunnerId).toBe(runnerId);
  await act(async () => {
    await client.dispatch({
      type: "browser.profile.delete",
      idempotencyKey: "delete-design",
      profileId: design.id,
    });
  });
  Object.assign(client.rpc, {
    "browser.sources.get": async () => ({ ok: true, data: { sources: [] } }),
  });
  const dispatch = vi
    .spyOn(client, "dispatch")
    .mockRejectedValueOnce(new Error("The answer was lost"));
  await click(element(".side-new__main"));
  const offer = () => element<HTMLButtonElement>(".start-page__link");
  expect(client.getSnapshot().browserProfiles.map(({ name }) => name)).toContain("Personal");
  expect(document.querySelectorAll(".start-page__link")).toHaveLength(1);
  expect(offer().textContent).toBe("Create a profile on this computer");
  await click(element(".start-page__pill"));
  expect(
    [...document.querySelectorAll('[role="menuitem"]')].filter(
      (item) => item.textContent === "Create a profile on this computer",
    ),
  ).toHaveLength(1);
  await click(element(".start-page__pill"));

  await click(offer());
  await until("The lost answer was never said", () => element(".start-page__refusal"));
  expect(client.browserPreferences.browserChoice).toBeNull();
  await click(offer());
  await until("The new profile was never chosen", () =>
    expect(element(".start-page__pill").textContent).toContain("Studio Mac"),
  );
  const [first, second] = dispatch.mock.calls.map(([command]) => command);
  expect(first).toMatchObject({
    type: "browser.profile.create",
    input: { homeRunnerId: runnerId },
  });
  // The same request both times: an answer that was lost never makes a second profile.
  expect(second).toEqual(first);
  const made = client
    .getSnapshot()
    .browserProfiles.filter(({ homeRunnerId }) => homeRunnerId === runnerId);
  expect(made).toHaveLength(1);
  expect(client.browserPreferences.browserChoice).toEqual({
    kind: "profile",
    profileId: made[0]!.id,
  });
  // Chrome's sign-ins take the one line, with a profile here or not.
  await until("Chrome was never offered", () =>
    expect(offer().textContent).toBe("Use Chrome sign-ins"),
  );
  expect(document.querySelectorAll(".start-page__link")).toHaveLength(1);
});

it("opens a profile on its own computer from a connected desktop", async () => {
  const { bridge } = await mountDesktop();
  const snapshot = client.getSnapshot();
  const profile = snapshot.browserProfiles.find((entry) => entry.name === "Personal")!;
  client.browserPreferences.pickBrowser({ kind: "profile", profileId: profile.id });
  const open = vi.spyOn(client, "openTab");
  await click(element(".side-new__main"));
  const field = element<HTMLInputElement>(".start-page__input");
  expect(open).not.toHaveBeenCalled();
  await typeInto(field, "https://remote.test");
  await pressEnter(field);
  expect(open).toHaveBeenCalledExactlyOnceWith(
    { kind: "page", profileId: profile.id, url: "https://remote.test/" },
    { typed: true },
  );
  expect(
    bridge.update.mock.calls.some(
      ([request]) => "localPage" in request && request.localPage.type === "open",
    ),
  ).toBe(false);
});

it("focuses New Tab on a connected desktop offline, then opens Guest locally and honors Stay and Leave on Cmd+W", async () => {
  const { bridge, sessionId, deploymentId, runnerId, send } = await mountDesktop();
  const snapshot = client.getSnapshot();
  const register = vi.spyOn(client, "registerLocalTab");
  const open = vi.spyOn(client, "openTab");
  const activate = vi.spyOn(client, "activateTab");
  const sync = vi.spyOn(client, "syncLocalTabs");
  client.browserPreferences.pickBrowser({ kind: "guest" });
  const get = vi.spyOn(client, "getSnapshot").mockReturnValue({
    ...snapshot,
    connection: "offline",
    browserAvailable: false,
    browserPlacements: [],
  });
  await send({ type: "new-tab" });
  const field = element<HTMLInputElement>(".start-page__input");
  expect(document.activeElement).toBe(field);
  expect(document.body.textContent).not.toContain("No computer can browse right now");
  const length = history.length;
  await typeInto(field, "https://offline.test");
  await click(element(".side-new__main"));
  expect(history).toHaveLength(length);
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe("https://offline.test");
  expect(bridge.update).not.toHaveBeenCalled();
  expect(bridge.present).not.toHaveBeenCalled();
  expect(activate).not.toHaveBeenCalled();
  await pressEnter(field);
  await until("No local Guest page", () =>
    expect(bridge.update).toHaveBeenCalledWith({
      localPage: {
        type: "open",
        tabId: expect.any(String),
        url: "https://offline.test/",
        deploymentId,
        runnerId,
        profileId: null,
      },
    }),
  );
  await until("No local page presentation", () => expect(bridge.present).toHaveBeenCalledOnce());
  const tabId = bridge.present.mock.calls[0]![0].surfaceId;
  expect(snapshot.tabs.get(tabId)).toBeDefined();
  expect(open).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
  bridge.update.mockResolvedValueOnce({ revision: 0, closed: false });
  await send({ type: "close-tab" });
  expect(bridge.update).toHaveBeenLastCalledWith({
    localPage: { type: "requestClose", tabId, sessionId },
  });
  expect(snapshot.tabs.get(tabId)).toBeDefined();
  bridge.update.mockResolvedValueOnce({ revision: 0, closed: true });
  await send({ type: "close-tab" });
  expect(snapshot.tabs.get(tabId)).toBeUndefined();
  expect(sync).not.toHaveBeenCalled();
  get.mockRestore();
});

it.each([
  ["an older Home", false],
  ["a Home that takes the opening a close is of", true],
])("never resurrects Guest when Leave wins a race with a registration at %s", async (_, takes) => {
  localStorage.setItem("opensteer.sidebar-collapsed", "true");
  await mount((source) => `/${tabSearch(pageTab(source))}`);
  const { bridge, sessionId } = nativeBridge();
  vi.stubGlobal("opensteerDesktop", { browserPresentation: bridge, setBadgeCount: async () => {} });
  if (!takes) {
    const current = client.getSnapshot;
    const older = new WeakMap<object, ReturnType<typeof current>>();
    vi.spyOn(client, "getSnapshot").mockImplementation(() => {
      const now = current();
      if (!older.has(now)) older.set(now, { ...now, tabCloseGenerationAvailable: false });
      return older.get(now)!;
    });
  }
  const snapshot = client.getSnapshot();
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId)!;
  const target = TabTargetSchema.parse({
    kind: "page",
    guest: true,
    computerId: machine.id,
    url: "https://guest.test/",
  });
  const respond = Promise.withResolvers<void>();
  const register = client.registerLocalTab;
  const pending = vi.spyOn(client, "registerLocalTab").mockImplementationOnce(async (input) => {
    await respond.promise;
    return register(input);
  });
  const sync = vi.spyOn(client, "syncLocalTabs");
  let id!: TabId;
  await act(async () => {
    id = beginLocalPage(client, target, machine.id)!;
    await localOpening(client, id)!.ready;
  });
  expect(pending).toHaveBeenCalledOnce();
  expect(sync).not.toHaveBeenCalled();
  const row = element(`.tab-strip__tab[data-place-key="${id}"]`);
  const closedTab = snapshot.tabs.get(id)!;
  bridge.update.mockResolvedValueOnce({ revision: 0, closed: true });
  await act(async () => {
    row.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
  });
  expect(bridge.update).toHaveBeenLastCalledWith({
    localPage: { type: "requestClose", tabId: id, sessionId },
  });
  expect(snapshot.tabs.get(id)).toBeUndefined();
  expect(sync).not.toHaveBeenCalled();
  // Opened again on another device before the close is sent.
  const get = snapshot.tabs.get.bind(snapshot.tabs);
  const reopened = vi
    .spyOn(snapshot.tabs, "get")
    .mockImplementation((tabId) => (tabId === id ? { ...closedTab, generation: 3 } : get(tabId)));
  await act(async () => respond.resolve());
  await until("Missing ordered Guest close", () =>
    expect(sync).toHaveBeenCalledExactlyOnceWith({
      runnerId: machine.selfRunnerId,
      tabs: [],
      ...(takes ? { closedTabs: [{ tabId: id, generation: 1 }] } : { closedTabIds: [id] }),
    }),
  );
  reopened.mockRestore();
  expect(snapshot.tabs.get(id)).toBeUndefined();
});

it("routes background events through one listener and discards only the tab closed remotely", async () => {
  await mount("/");
  const { bridge, listeners } = nativeBridge();
  vi.stubGlobal("opensteerDesktop", { browserPresentation: bridge, setBadgeCount: async () => {} });
  const snapshot = client.getSnapshot();
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId)!;
  const get = vi
    .spyOn(client, "getSnapshot")
    .mockReturnValue({ ...snapshot, connection: "offline" });
  const target = TabTargetSchema.parse({
    kind: "page",
    guest: true,
    computerId: machine.id,
    url: "https://guest.test/",
  });
  const open = async () => {
    const sessionId = BrowserSessionIdSchema.parse(`bsn_${crypto.randomUUID()}`);
    bridge.update.mockResolvedValueOnce({ revision: 0, sessionId });
    const tabId = beginLocalPage(client, target, machine.id)!;
    await localOpening(client, tabId)!.ready;
    return { tabId, sessionId };
  };
  await act(async () => {
    const first = await open();
    const second = await open();
    expect(listeners.size).toBe(1);
    for (const receive of listeners)
      receive({
        type: "local-tab",
        ...second,
        title: "Second page",
        url: "https://guest.test/second",
        loading: false,
        pendingUrl: null,
        progress: null,
        navigationError: null,
      });
    expect(snapshot.tabs.get(first.tabId)?.title).toBe("guest.test");
    expect(snapshot.tabs.get(second.tabId)?.title).toBe("Second page");
    client.markLocalClosed(first.tabId);
    expect(bridge.update).toHaveBeenLastCalledWith({ localPage: { type: "discard", ...first } });
    expect(listeners.size).toBe(1);
    expect(snapshot.tabs.get(second.tabId)).toBeDefined();
    client.markLocalClosed(second.tabId);
    expect(bridge.update).toHaveBeenLastCalledWith({ localPage: { type: "discard", ...second } });
    expect(listeners.size).toBe(0);
  });
  get.mockRestore();
});

it("bounds reconnect batches with 550 open pages and 20 offline closes", async () => {
  const host = new MockHostClient({ latencyMs: 0 });
  await host.load();
  const { bridge, listeners, sessionId } = nativeBridge();
  vi.stubGlobal("opensteerDesktop", { browserPresentation: bridge });
  const snapshot = host.getSnapshot();
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId)!;
  const target = TabTargetSchema.parse({
    kind: "page",
    guest: true,
    computerId: machine.id,
    url: "https://guest.test/",
  });
  const get = vi.spyOn(host, "getSnapshot").mockReturnValue({ ...snapshot, connection: "offline" });
  const subscribe = vi.spyOn(host, "subscribe");
  const sync = vi.spyOn(host, "syncLocalTabs").mockResolvedValue({
    tabs: [],
    closeTabIds: [],
    layout: { revision: 1, items: [] },
  });
  vi.useFakeTimers();
  try {
    const ids = Array.from({ length: 570 }, () => beginLocalPage(host, target, machine.id)!);
    await Promise.all(ids.map((id) => localOpening(host, id)!.ready));
    const closed = ids.splice(550);
    for (const tabId of closed)
      for (const receive of listeners) receive({ type: "local-tab-ended", tabId, sessionId });
    await vi.advanceTimersByTimeAsync(0);
    expect(sync).not.toHaveBeenCalled();
    get.mockRestore();
    for (const [notify] of subscribe.mock.calls.slice()) notify();
    await vi.advanceTimersByTimeAsync(100);
    const batches = sync.mock.calls.map(([input]) => TabSyncLocalInputSchema.parse(input));
    expect(batches.flatMap((batch) => batch.closedTabs ?? [])).toEqual(
      closed.map((tabId) => ({ tabId, generation: 1 })),
    );
    expect(batches.filter((batch) => batch.tabs.length).map((batch) => batch.tabs.length)).toEqual([
      500, 50,
    ]);
    expect(batches.flatMap((batch) => batch.tabs.map(({ tabId }) => tabId))).toEqual(ids);
  } finally {
    vi.useRealTimers();
    host.dispose();
  }
});

it("batches offline pages on reconnect and leaves bound pages to their Host session", async () => {
  await mount("/");
  const { bridge, listeners, sessionId } = nativeBridge();
  vi.stubGlobal("opensteerDesktop", { browserPresentation: bridge, setBadgeCount: async () => {} });
  const snapshot = client.getSnapshot();
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId)!;
  const get = vi
    .spyOn(client, "getSnapshot")
    .mockReturnValue({ ...snapshot, connection: "offline" });
  const subscribe = vi.spyOn(client, "subscribe");
  const sync = vi.spyOn(client, "syncLocalTabs");
  const register = vi.spyOn(client, "registerLocalTab");
  const ids: TabId[] = [];
  const publish = (tabId: TabId, title: string) => {
    for (const receive of listeners)
      receive({
        type: "local-tab",
        sessionId,
        tabId,
        title,
        url: "https://guest.test/next",
        loading: false,
        pendingUrl: null,
        navigationError: null,
        progress: 0.8,
      });
  };
  await act(async () => {
    for (let n = 0; n < 3; n++) {
      const target = TabTargetSchema.parse({
        kind: "page",
        guest: true,
        computerId: machine.id,
        url: "https://guest.test/",
      });
      const id = beginLocalPage(client, target, machine.id)!;
      ids.push(id);
      await localOpening(client, id)!.ready;
      publish(id, "Offline");
    }
    get.mockRestore();
    for (const [notify] of subscribe.mock.calls.slice()) notify();
  });
  await until("Missing reconnect batch", () => expect(sync).toHaveBeenCalledOnce());
  expect(sync.mock.calls[0]![0].tabs.map((row) => row.tabId)).toEqual(ids);
  expect(register).not.toHaveBeenCalled();
  const viewer = vi
    .spyOn(client, "tabViewer")
    .mockImplementation((id) =>
      id === ids[0] ? { kind: "page", surfaceId: ids[0], sessionId } : null,
    );
  await act(async () => {
    for (const id of ids) {
      publish(id, "First");
      publish(id, "Latest");
    }
  });
  await until("Missing navigation batch", () => expect(sync).toHaveBeenCalledTimes(2));
  const updates = sync.mock.calls[1]![0].tabs;
  expect(updates).toMatchObject(ids.slice(1).map((tabId) => ({ tabId, title: "Latest" })));
  for (const row of updates) {
    expect(row).not.toHaveProperty("progress");
    expect(snapshot.tabs.get(row.tabId)?.progress).not.toBe(0.8);
  }
  viewer.mockRestore();
  await act(async () => {
    for (const id of ids) client.markLocalClosed(id);
  });
});

it.each([
  [{ code: "not_found" }, 1],
  [{ code: "forbidden" }, 1],
  [{ status: 403 }, 1],
  [{ status: 503 }, 6],
] as const)("limits close retries after %j", async (error, attempts) => {
  await mount("/");
  const snapshot = client.getSnapshot();
  const send = vi.fn(async () => {
    throw error;
  });
  vi.useFakeTimers();
  try {
    reconcileClose(
      client,
      { deploymentId: snapshot.deploymentId, userId: snapshot.user!.id },
      send,
    );
    for (const delay of [1000, 2000, 4000, 8000, 16000]) {
      const before = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(send).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
    }
    await vi.advanceTimersByTimeAsync(60000);
    expect(send).toHaveBeenCalledTimes(attempts);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps place and agent consumers asleep during address and pointer updates", async () => {
  await mount("/");
  const { key: id } = pageTab(client);
  const [initial] = client.placeActivity(id);
  const { placeKey: _placeKey, ...activity } = initial!;
  const script = await act(async () => client.scriptPlaces());
  const move = (seq: number) =>
    script.apply({
      type: "host.place-activity",
      activity: { ...activity, seq, order: seq, pointer: { x: seq / 4, y: 0.5 } },
    });
  await act(async () => move(1));
  const root = createRoot(document.createElement("div"));
  const placeRender = vi.fn();
  const agentRender = vi.fn();
  function Place() {
    placeRender(usePlace(client, id)?.title);
    return null;
  }
  function Agents() {
    agentRender(usePlaceAgents(client, id));
    return null;
  }
  try {
    await act(async () =>
      root.render(
        <>
          <Place />
          <Agents />
        </>,
      ),
    );
    placeRender.mockClear();
    agentRender.mockClear();
    const url = "https://loading.test/";
    await act(async () => {
      client.patchLocalTab(id, { progress: 0.5, pendingUrl: url });
      client.patchLocalTab(id, {
        history: { index: 0, entries: [{ index: 0, url, title: "Loading" }] },
      });
      client.patchLocalTab(id, {
        navigationError: { kind: "dns", code: "net::ERR_NAME_NOT_RESOLVED", failedUrl: url },
      });
    });
    await act(async () => move(2));
    expect(client.placeActivity(id)[0]?.seq).toBe(2);
    expect(placeRender).not.toHaveBeenCalled();
    expect(agentRender).not.toHaveBeenCalled();
    await act(async () =>
      script.apply({
        type: "host.place-activity-cleared",
        tabId: activity.tabId,
        runId: activity.runId,
        generation: activity.generation,
        seq: 3,
      }),
    );
    expect(agentRender).toHaveBeenCalledTimes(1);
    await act(async () => client.patchLocalTab(id, { title: "New display title" }));
    expect(placeRender).toHaveBeenLastCalledWith("New display title");
  } finally {
    await act(async () => root.unmount());
  }
});

it("captures and uploads a preview when a local saved Desktop tab settles or leaves, and never for Guest", async () => {
  await mount("/");
  const snapshot = client.getSnapshot();
  const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId)!;
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId === profile.homeRunnerId)!;
  const { sessionId, listeners, bridge, emitLocalProfiles } = nativeBridge({
    deploymentId: snapshot.deploymentId,
    runnerId: profile.homeRunnerId!,
    profileIds: [profile.id],
  });
  bridge.update = vi.fn<NonNullable<DesktopBrowserPresentationBridge["update"]>>(async (input) => {
    if ("localPage" in input && input.localPage.type === "open") {
      return { revision: 0, sessionId };
    }
    if ("localPage" in input && input.localPage.type === "capturePreview") {
      return {
        revision: 0,
        preview: {
          base64: btoa("jpeg-bytes"),
          width: 512,
          height: 288,
          url: input.localPage.url,
        },
      };
    }
    return { revision: 0 };
  });
  vi.stubGlobal("opensteerDesktop", {
    browserPresentation: bridge,
    setBadgeCount: async () => undefined,
  });
  const uploadTabPreview = vi
    .spyOn(client, "uploadTabPreview")
    .mockResolvedValue({ ref: "desktop-ref", width: 512, height: 288 });
  vi.spyOn(client, "syncLocalTabs").mockResolvedValue({
    tabs: [],
    closeTabIds: [],
    layout: snapshot.tabs.layout,
  });
  const savedTarget = TabTargetSchema.parse({
    kind: "page",
    profileId: profile.id,
    url: "https://saved-desktop.test/",
  });
  const guestTarget = TabTargetSchema.parse({
    kind: "page",
    guest: true,
    computerId: machine.id,
    url: "https://guest-desktop.test/",
  });
  let savedId!: TabId;
  let guestId!: TabId;
  await act(async () => {
    beginLocalPage(client, savedTarget, machine.id);
    emitLocalProfiles({
      deploymentId: snapshot.deploymentId,
      runnerId: profile.homeRunnerId!,
      profileIds: [profile.id],
    });
    savedId = beginLocalPage(client, savedTarget, machine.id)!;
    guestId = beginLocalPage(client, guestTarget, machine.id)!;
    await Promise.all([localOpening(client, savedId)!.ready, localOpening(client, guestId)!.ready]);
    for (const listener of listeners) {
      listener({
        type: "local-tab",
        sessionId,
        tabId: savedId,
        title: "Saved Page",
        url: "https://saved-desktop.test/",
        loading: false,
        pendingUrl: null,
        navigationError: null,
      });
      listener({
        type: "local-tab",
        sessionId,
        tabId: guestId,
        title: "Guest Page",
        url: "https://guest-desktop.test/",
        loading: false,
        pendingUrl: null,
        navigationError: null,
      });
    }
  });
  await until("Expected local Desktop tab preview upload after settle", () =>
    expect(uploadTabPreview).toHaveBeenCalledOnce(),
  );
  expect(uploadTabPreview).toHaveBeenCalledWith(savedId, expect.any(Uint8Array), "image/jpeg", {
    url: "https://saved-desktop.test/",
  });
  // Guest local page must never trigger capturePreview or upload.
  expect(
    bridge.update.mock.calls.some(
      ([req]) =>
        "localPage" in req &&
        req.localPage.type === "capturePreview" &&
        req.localPage.tabId === guestId,
    ),
  ).toBe(false);
  // Leaving the saved tab after >500ms captures a fresh frame cleanly.
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 600);
  try {
    await act(async () => {
      captureLocalDesktopPreview(client, savedId);
    });
    await until("Expected second preview upload on tab leave", () =>
      expect(uploadTabPreview).toHaveBeenCalledTimes(2),
    );
  } finally {
    nowSpy.mockRestore();
  }

  // Navigating A -> B while A's capturePreview IPC is still in flight must discard A and capture B.
  const delayedA = Promise.withResolvers<{
    revision: number;
    preview: { base64: string; width: number; height: number; url: string };
  }>();
  const baseUpdate = bridge.update.getMockImplementation()!;
  bridge.update.mockImplementation(async (input) => {
    if (
      "localPage" in input &&
      input.localPage.type === "capturePreview" &&
      input.localPage.url === "https://saved-desktop.test/"
    ) {
      return delayedA.promise;
    }
    return baseUpdate(input);
  });
  const nowSpy2 = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5_000);
  try {
    await act(async () => {
      captureLocalDesktopPreview(client, savedId);
    });
    // Navigate to page B while page A's capture IPC is in flight.
    await act(async () => {
      for (const listener of listeners) {
        listener({
          type: "local-tab",
          sessionId,
          tabId: savedId,
          title: "Page B",
          url: "https://saved-desktop.test/page-b",
          loading: false,
          pendingUrl: null,
          navigationError: null,
        });
      }
    });
    // Resolve A's stale IPC response late: must NOT upload A, and must flush queued capture for B.
    await act(async () => {
      delayedA.resolve({
        revision: 0,
        preview: {
          base64: btoa("stale-page-a"),
          width: 512,
          height: 288,
          url: "https://saved-desktop.test/",
        },
      });
    });
    await until(
      "Expected queued capture for page B after stale page A response was discarded",
      () => expect(uploadTabPreview).toHaveBeenCalledTimes(3),
    );
    expect(uploadTabPreview).toHaveBeenLastCalledWith(
      savedId,
      expect.any(Uint8Array),
      "image/jpeg",
      { url: "https://saved-desktop.test/page-b" },
    );
  } finally {
    nowSpy2.mockRestore();
  }
});

it("keeps a pinned page's tab when the page closes itself, and closes it when the person does", async () => {
  const { bridge, listeners, sessionId, send, emitLocalProfiles } = await mountDesktop();
  const snapshot = client.getSnapshot();
  const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId)!;
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId === profile.homeRunnerId)!;
  await act(async () => {
    emitLocalProfiles({
      deploymentId: snapshot.deploymentId,
      runnerId: profile.homeRunnerId!,
      profileIds: [profile.id],
    });
  });
  const sync = vi.spyOn(client, "syncLocalTabs");
  const url = "https://pinned.test/";
  const target = TabTargetSchema.parse({ kind: "page", profileId: profile.id, url });
  const pinnedPage = async () => {
    const tabId = beginLocalPage(client, target, machine.id)!;
    const opening = localOpening(client, tabId)!;
    await act(async () => opening.ready);
    await act(async () => opening.registration);
    await act(async () => client.organizeTabs(pinTabInput(tabId)));
    expect(snapshot.tabs.strip.pinned).toContain(tabId);
    sync.mockClear();
    return tabId;
  };
  const end = (tabId: TabId) => {
    for (const receive of listeners) receive({ type: "local-tab-ended", tabId, sessionId });
  };

  const kept = await pinnedPage();
  await act(async () => end(kept));
  expect(snapshot.tabs.strip.pinned).toContain(kept);
  expect(localOpening(client, kept)).toBeUndefined();
  expect(sync).toHaveBeenCalledExactlyOnceWith({
    runnerId: profile.homeRunnerId,
    tabs: [{ tabId: kept, profileId: profile.id, url, title: expect.any(String) }],
  });

  // The page says it has ended before its close is answered: that close is still the person's.
  const closed = await pinnedPage();
  await act(async () => goTo!(`/?panel=browser&tab=${closed}`));
  bridge.update.mockImplementation(async (request) => {
    const closing = JSON.stringify(request).includes("requestClose");
    if (closing) end(closed);
    return { revision: 0, sessionId, ...(closing ? { closed: true } : {}) };
  });
  await send({ type: "close-tab" });
  await send({ type: "close-tab", held: true });
  expect(snapshot.tabs.strip.pinned).toContain(closed);
  await send({ type: "close-tab" });
  await until("The person's close never closed the pin", () =>
    expect(snapshot.tabs.strip.pinned).toEqual([kept]),
  );
});

it("routes a fresh unprovisioned local profile through Host openTab on first use, then switches to 0-RTT local open once provisioned", async () => {
  const { bridge, send, emitLocalProfiles } = await mountDesktop(false, []);
  const snapshot = client.getSnapshot();
  const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId)!;
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId === profile.homeRunnerId)!;
  const openTab = vi.spyOn(client, "openTab");
  const target = TabTargetSchema.parse({
    kind: "page",
    profileId: profile.id,
    url: "https://google.com/",
  });

  // Before provisioning on disk: beginLocalPage refuses so Start Page routes through Host openTab().
  expect(beginLocalPage(client, target, machine.id)).toBeNull();
  expect(bridge.update).not.toHaveBeenCalled();

  await send({ type: "new-tab" });
  const address = element<HTMLInputElement>(".start-page__input");
  await typeInto(address, "https://google.com");
  await pressEnter(address);
  await until("Unprovisioned profile did not route through Host openTab", () =>
    expect(openTab).toHaveBeenCalledOnce(),
  );
  expect(bridge.update).not.toHaveBeenCalled();

  // Wrong deploymentId never unlocks local open for this deployment.
  await act(async () => {
    emitLocalProfiles({
      deploymentId: "dep_00000000-0000-4000-8000-000000000099",
      runnerId: profile.homeRunnerId!,
      profileIds: [profile.id],
    });
  });
  expect(beginLocalPage(client, target, machine.id)).toBeNull();

  // Once the local runtime provisions the profile and emits local-profiles, Tab #2 opens locally.
  await act(async () => {
    emitLocalProfiles({
      deploymentId: snapshot.deploymentId,
      runnerId: profile.homeRunnerId!,
      profileIds: [profile.id],
    });
  });
  let localTabId!: TabId;
  await act(async () => {
    localTabId = beginLocalPage(client, target, machine.id)!;
  });
  expect(localTabId).toMatch(/^bsf_/);
  expect(bridge.update).toHaveBeenCalledOnce();
  expect(openTab).toHaveBeenCalledOnce();

  // If the profile is deleted or wiped, direct local open stops immediately.
  await act(async () => {
    emitLocalProfiles({
      deploymentId: snapshot.deploymentId,
      runnerId: profile.homeRunnerId!,
      profileIds: [],
    });
  });
  expect(beginLocalPage(client, target, machine.id)).toBeNull();
  // Guest still opens locally while the matching runtime tuple is live.
  const guestTarget = TabTargetSchema.parse({
    kind: "page",
    guest: true,
    computerId: machine.id,
    url: "https://guest-still-live.test/",
  });
  let guestTabId!: TabId;
  await act(async () => {
    guestTabId = beginLocalPage(client, guestTarget, machine.id)!;
  });
  expect(guestTabId).toMatch(/^bsf_/);

  // Unregistering the runtime (null tuple) invalidates BOTH saved-profile AND Guest local opens.
  await act(async () => {
    emitLocalProfiles({
      deploymentId: null,
      runnerId: null,
      profileIds: [],
    });
  });
  expect(beginLocalPage(client, target, machine.id)).toBeNull();
  expect(beginLocalPage(client, guestTarget, machine.id)).toBeNull();
});

it("defers offline Guest fallback until a matching local runtime registers, and gates deployment switches cleanly", async () => {
  const { bridge, runnerId, send, emitLocalProfiles } = await mountDesktop(false, []);
  const snapshot = client.getSnapshot();
  const profile = snapshot.browserProfiles.find((entry) => entry.homeRunnerId === runnerId)!;
  const machine = snapshot.machines.find((entry) => entry.selfRunnerId === runnerId)!;
  const get = vi
    .spyOn(client, "getSnapshot")
    .mockReturnValue({ ...snapshot, connection: "offline", loadedResources: [] });
  try {
    // Simulate cold boot / deployment switch where main returned a null tuple before registerSource.
    await act(async () => {
      emitLocalProfiles({ deploymentId: null, runnerId: null, profileIds: [] });
    });
    await send({ type: "new-tab" });
    const field = element<HTMLInputElement>(".start-page__input");
    // First keystroke while local runtime is still registering does NOT latch Guest.
    await typeInto(field, "https://offline-boot.test");
    expect(element(".start-page__pill").textContent).not.toContain("Guest");

    // Local runtime finishes registering with the provisioned profile -> latches profile, not Guest.
    await act(async () => {
      emitLocalProfiles({
        deploymentId: snapshot.deploymentId,
        runnerId: profile.homeRunnerId!,
        profileIds: [profile.id],
      });
    });
    await until("Saved profile did not latch after runtime registered", () =>
      expect(element(".start-page__pill").textContent).toContain(profile.name),
    );
    await pressEnter(field);
    await until("Provisioned profile did not open locally after cold boot", () =>
      expect(bridge.update).toHaveBeenCalledWith({
        localPage: expect.objectContaining({
          type: "open",
          profileId: profile.id,
          url: "https://offline-boot.test/",
        }),
      }),
    );

    // Switching to another deployment's cached tuple blocks local opens (including Guest) until this deployment answers.
    const guestTarget = TabTargetSchema.parse({
      kind: "page",
      guest: true,
      computerId: machine.id,
      url: "https://switch-guest.test/",
    });
    await act(async () => {
      emitLocalProfiles({
        deploymentId: "dep_00000000-0000-4000-8000-000000000099",
        runnerId: profile.homeRunnerId!,
        profileIds: [profile.id],
      });
    });
    expect(beginLocalPage(client, guestTarget, machine.id)).toBeNull();
    // Matching empty inventory for this deployment unlocks Guest while keeping unprovisioned profiles out.
    await act(async () => {
      emitLocalProfiles({
        deploymentId: snapshot.deploymentId,
        runnerId: profile.homeRunnerId!,
        profileIds: [],
      });
    });
    let switchedGuest!: TabId;
    await act(async () => {
      switchedGuest = beginLocalPage(client, guestTarget, machine.id)!;
    });
    expect(switchedGuest).toMatch(/^bsf_/);
  } finally {
    get.mockRestore();
  }
});
