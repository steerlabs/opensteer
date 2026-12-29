// @vitest-environment happy-dom
import { act } from "react";
import { flushSync } from "react-dom";
import { frontTabCases } from "@opensteer/client/test-support";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createId, TabSchema, ThreadIdSchema } from "@opensteer/core";
import { workspaceBrowsers, hostedTabId, type HostedFrameHost } from "@opensteer/client/host";
import {
  client,
  click,
  goTo,
  history,
  root,
  resize,
  typeInto,
  pressEnter,
  element,
  mount,
  pageTab,
  settle,
  tabSearch,
  until,
} from "../workspace/workspace.interaction.test-support.js";

let receive: (data: unknown) => void;
const wire = vi.hoisted(() => ({
  failNext: vi.fn(),
  silent: vi.fn(),
  presented: vi.fn(),
  loseList: vi.fn(),
  history: vi.fn(),
  post: vi.fn(),
  load: vi.fn(),
  clear: vi.fn(),
}));
vi.mock(import("./hosted-frame-host.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  webFrameHost: (): HostedFrameHost => ({
    parent: "https://app.example",
    keys: [],
    clear: wire.clear,
    load: (address, accept) => {
      receive = accept;
      const initial = wire.load(address);
      if (wire.silent()) return;
      if (wire.failNext()) {
        receive({ os: "browser", t: "start_failed" });
        return;
      }
      receive({ os: "browser", t: "ready", speaks: [1] });
      receive({
        t: "connected",
        v: 1,
        caps: {
          loading: true,
          presented: !!wire.presented(),
          files: true,
          documentId: true,
          history: !!wire.history(),
          find: true,
          print: true,
          ...(initial ? { frontTab: true } : {}),
        },
      });
      if (wire.loseList()) return;
      receive(
        initial ?? {
          t: "tabs",
          active: "one",
          tabs: [
            {
              id: "one",
              url: "https://example.org/read",
              title: "<script>example</script>",
              documentId: "doc",
              loading: false,
              canGoBack: true,
              canGoForward: false,
              icon: "https://example.org/icon",
              crashed: false,
              unresponsive: false,
              openerId: null,
              popup: false,
            },
          ],
        },
      );
    },
    post: wire.post,
  }),
}));

const pageRow = (id: string) => ({
  id,
  url: "https://example.org/" + id,
  title: id,
  icon: "",
  canGoBack: false,
  canGoForward: false,
  popup: false,
  openerId: null,
  crashed: false,
  unresponsive: false,
});

async function hostedWorkspace(
  initial?: (typeof frontTabCases)[number]["initial"],
  firstError?: { code: string; reason: string; message: string },
) {
  vi.clearAllMocks();
  const browserId = "cloud-test";
  if (initial) wire.load.mockReturnValueOnce(initial);
  const tabId = hostedTabId(browserId, initial?.active ?? "one");
  const computerId = createId("runner");
  const profileId = createId("browserProfile");
  const open = vi.fn().mockResolvedValue({
    ok: true,
    data: { url: "https://frame.example/source/slot-3/?door=once" },
  });
  if (firstError) open.mockResolvedValueOnce({ ok: false, error: firstError });
  const activate = vi.fn();
  await mount((source) => {
    const sample = pageTab(source);
    const tab = TabSchema.parse({
      ...sample.tab,
      tabId,
      usedBy: [],
      groupId: null,
      profile: { profileId, name: "Cloud" },
      computer: { name: "Cloud Computer", computerId },
      title: "Cloud",
      url: "https://example.org/",
    });
    source.upsertLocalTab(tab);
    source.browserPreferences.pickBrowser({ kind: "profile", profileId });
    const snapshot = source.getSnapshot();
    vi.spyOn(source, "getSnapshot").mockReturnValue({
      ...snapshot,
      browserProfiles: [
        ...snapshot.browserProfiles,
        { id: profileId, name: "Cloud", homeRunnerId: computerId },
      ],
      browserPlacements: [
        ...snapshot.browserPlacements,
        {
          kind: "runner",
          runnerId: computerId,
          label: "Cloud Computer",
          runtimeId: null,
          available: true,
          environmentIds: [],
          hosted: { browserId, computerId, profileId },
        },
      ],
    });
    const original = source.activateTab.bind(source);
    vi.spyOn(source, "activateTab").mockImplementation((id, options) => {
      if (id === tabId) activate();
      return original(id, options);
    });
    Object.assign(source.rpc, {
      "browser.hosted.open": open,
      "browser.hosted.hint": async () => ({
        ok: true,
        data: { layout: snapshot.tabs.layout, tabs: [tab], closeTabIds: [] },
      }),
    });
    return "/" + tabSearch({ key: tabId });
  });
  const page = await until("the hosted page was never drawn", () =>
    element('[data-browser-tab="' + tabId + '"]'),
  );
  await settle(50);
  return { tabId, activate, open, page, browser: workspaceBrowsers(client).forTab(tabId).hosted! };
}

it("restores a hosted page in the workspace without activating runtime media or rendering page markup", async () => {
  const { tabId, activate, open, page } = await hostedWorkspace();
  expect(wire.load).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  expect(wire.post).toHaveBeenCalledWith(
    expect.objectContaining({ t: "connect", caps: { presence: false, frontTab: true } }),
  );
  expect(activate).not.toHaveBeenCalled();
  expect(client.getSnapshot().tabs.get(tabId)?.title).toBe("<script>example</script>");
  expect(page.closest("section")?.getAttribute("aria-label")).toBe("<script>example</script>");
  expect(document.body.querySelector("script")).toBeNull();
  expect(document.body.innerHTML).not.toContain("door=once");
  expect(page.querySelector("img[src='https://example.org/icon']")).toBeNull();
  expect(page.querySelector("[aria-label='Find in page']")).toBeNull();
  expect(page.querySelector(".browser-toolbar")!.textContent).not.toMatch(/Find|Print/);
  await click(element('[data-browser-tab="' + tabId + '"] [aria-label="Reload page"]'));
  expect(wire.post).toHaveBeenCalledWith({ t: "reload", tabId: "one" });
});

async function openIn(name: string) {
  await click(element(".browser-toolbar .profile-chip"));
  await click(element(".popover--chip [data-submenu]"));
  const choices = element('[aria-label="Open this page in"]');
  const row = [...choices.querySelectorAll("button")].find(
    (button) => button.querySelector(".picker__label")?.textContent === name,
  );
  expect(row).toBeDefined();
  await click(row!);
}

it("opens the cloud page in a local profile and a local page in the cloud", async () => {
  const { page, browser } = await hostedWorkspace();
  const open = vi.spyOn(client, "openTab");
  expect(page.querySelector(".profile-chip")?.getAttribute("aria-label")).toBe(
    "Using Cloud. Profile options",
  );
  await openIn("Personal");
  expect(open).toHaveBeenCalledWith({
    kind: "page",
    profileId: client.getSnapshot().browserProfiles.find((p) => p.name === "Personal")!.id,
    url: "https://example.org/read",
  });
  const local = pageTab();
  await act(async () => goTo!("/" + tabSearch(local)));
  await settle();
  await openIn("Cloud");
  await until("the hosted browser never received the local address", () =>
    expect(wire.post).toHaveBeenCalledWith(
      expect.objectContaining({ t: "new-tab", url: local.tab.url }),
    ),
  );
  const [create] = wire.post.mock.calls.find(([message]) => message.t === "new-tab")!;
  const first = browser.getSnapshot().tabs[0]!;
  await act(async () =>
    receive({
      t: "tabs",
      requestId: create.requestId,
      active: "copy",
      tabId: "copy",
      tabs: [first, { ...first, id: "copy", url: local.tab.url }],
    }),
  );
  await until("did not select the copy", () =>
    element(`[data-browser-tab="${browser.id("copy")}"] .profile-chip`),
  );
  expect(client.getSnapshot().tabs.get(browser.id("one"))?.url).toBe("https://example.org/read");
});

it("opens a cloud page in a ready local profile directly on this Mac even while its Host placement is unavailable", async () => {
  vi.clearAllMocks();
  const browserId = "cloud-local-open";
  const tabId = hostedTabId(browserId, "one");
  const cloudRunnerId = createId("runner");
  const cloudProfileId = createId("browserProfile");
  const localSessionId = "bsn_00000000-0000-4000-8000-000000000001";
  let macRunnerId = "";
  let personalId = "";
  let deploymentId = "";
  const localUpdate = vi.fn(async () => ({ revision: 0, sessionId: localSessionId }));
  const bridge = {
    setBadgeCount: vi.fn(async () => undefined),
    getLocalExecutionStatus: vi.fn(async () => ({
      available: true,
      computerName: "Mac mini",
      deploymentId,
      platform: "macos",
      runner: {
        detail: "Running.",
        enrolled: true,
        environmentId: null,
        runnerId: macRunnerId,
        state: "running",
      },
      schemaVersion: 5,
    })),
    onLocalExecutionStatusChanged: () => () => undefined,
    browserPresentation: {
      isLocal: vi.fn(async () => true),
      windowFocused: vi.fn(async () => true),
      localProfiles: vi.fn(async () => ({
        deploymentId,
        runnerId: macRunnerId,
        profileIds: [personalId],
      })),
      onEvent: () => () => undefined,
      update: localUpdate,
      present: vi.fn(async () => ({ revision: 0, presentationId: "pres-local" })),
      acquireOverlay: vi.fn(async () => ({ overlayId: "overlay-local" })),
      releaseOverlay: vi.fn(async () => undefined),
      dismiss: vi.fn(async () => undefined),
    },
  };
  vi.stubGlobal("opensteerDesktop", bridge);
  await mount(
    (source) => {
      const base = source.getSnapshot();
      deploymentId = base.deploymentId!;
      const personal = base.browserProfiles.find((p) => p.name === "Personal")!;
      personalId = personal.id;
      macRunnerId = personal.homeRunnerId!;
      const sample = pageTab(source);
      const tab = TabSchema.parse({
        ...sample.tab,
        tabId,
        usedBy: [],
        groupId: null,
        profile: { profileId: cloudProfileId, name: "Cloud" },
        computer: { name: "Cloud Computer", computerId: cloudRunnerId },
        title: "Cloud",
        url: "https://example.org/",
      });
      source.upsertLocalTab(tab);
      source.browserPreferences.pickBrowser({ kind: "profile", profileId: cloudProfileId });
      const originalSnapshot = source.getSnapshot.bind(source);
      let lastRaw: ReturnType<typeof originalSnapshot> | undefined;
      let cachedSnapshot: ReturnType<typeof originalSnapshot> | undefined;
      vi.spyOn(source, "getSnapshot").mockImplementation(() => {
        const current = originalSnapshot();
        if (current !== lastRaw) {
          lastRaw = current;
          cachedSnapshot = {
            ...current,
            browserProfiles: [
              ...current.browserProfiles,
              { id: cloudProfileId, name: "Cloud", homeRunnerId: cloudRunnerId },
            ],
            browserPlacements: [
              ...current.browserPlacements.map((placement) =>
                placement.runnerId === macRunnerId ? { ...placement, available: false } : placement,
              ),
              {
                kind: "runner",
                runnerId: cloudRunnerId,
                label: "Cloud Computer",
                runtimeId: null,
                available: true,
                environmentIds: [],
                hosted: { browserId, computerId: cloudRunnerId, profileId: cloudProfileId },
              },
            ],
          };
        }
        return cachedSnapshot!;
      });
      Object.assign(source.rpc, {
        "browser.hosted.open": async () => ({
          ok: true,
          data: { url: "https://frame.example/source/slot-3/?door=once" },
        }),
        "browser.hosted.hint": async () => ({
          ok: true,
          data: { layout: base.tabs.layout, tabs: [tab], closeTabIds: [] },
        }),
      });
      return "/" + tabSearch({ key: tabId });
    },
    {
      shell: {
        desktopBridge: bridge as never,
        desktopDeployment: {
          access: "owner",
          activeOrigin: "https://cloud.example",
          canonicalOrigin: "https://cloud.example",
          id: "dep_00000000-0000-4000-8000-000000000001",
          kind: "personal",
          lastUsedAt: null,
          name: "Cloud Computer",
          onThisComputer: false,
          routes: [],
        } as never,
      },
    },
  );
  await until("the hosted page was never drawn", () =>
    element('[data-browser-tab="' + tabId + '"]'),
  );
  await settle(50);
  const remoteOpen = vi.spyOn(client, "openTab");
  await openIn("Personal");
  await until("Open this page in did not launch directly on the local desktop runtime", () =>
    expect(localUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        localPage: expect.objectContaining({
          type: "open",
          deploymentId,
          runnerId: macRunnerId,
          profileId: personalId,
          url: "https://example.org/read",
        }),
      }),
    ),
  );
  expect(remoteOpen).not.toHaveBeenCalled();
});

it("names the cloud profile and computer even when signed out", async () => {
  const { page } = await hostedWorkspace(undefined, {
    code: "unauthorized",
    reason: "expired",
    message: "expired",
  });
  expect(page.textContent).toContain("Sign in to use this browser.");
  await click(element(".profile-chip", page));
  const menu = element(".popover--chip");
  expect(menu.textContent).toContain("Using Cloud");
  expect(menu.textContent).toContain("Cloud Computer");
  expect(menu.textContent).toContain("Manage profiles…");
  expect(menu.querySelector("[data-submenu]")).toBeNull();
});

it("offers the desktop’s actual saved files from a cloud page", async () => {
  vi.stubGlobal("opensteerDesktop", {
    setBadgeCount: async () => {},
    downloads: {
      onChanged: () => () => {},
      get: async () => ({
        downloads: [
          {
            id: crypto.randomUUID(),
            filename: "saved.pdf",
            site: "example.org",
            state: "completed",
            receivedBytes: 1024,
            totalBytes: 1024,
          },
        ],
      }),
    },
  });
  const { page } = await hostedWorkspace();
  await click(element('[aria-label="Downloads"]', page));
  expect(document.body.textContent).toContain("Recent downloads");
  expect(document.body.textContent).toContain("saved.pdf");
});

it("only reports a download in the cloud tab it belongs to", async () => {
  const { page } = await hostedWorkspace();
  const download = {
    t: "download",
    id: "a",
    name: "guide.pdf",
    state: "done",
    received: 1024,
    total: 1024,
  };
  await act(async () => receive({ ...download, tabId: "other" }));
  expect(page.textContent).not.toContain("guide.pdf");
  await act(async () => receive({ ...download, tabId: "one" }));
  expect(page.textContent).toContain("Cloud download finished · guide.pdf");
});

it("warns about an insecure address on a cloud page", async () => {
  const { browser, page } = await hostedWorkspace();
  const tab = browser.getSnapshot().tabs[0]!;
  await act(async () =>
    receive({ t: "tabs", active: "one", tabs: [{ ...tab, url: "http://example.org/read" }] }),
  );
  expect(page.querySelector('[aria-label="Not secure"]')).not.toBeNull();
});

it("keeps cloud navigation in Browser options at phone width", async () => {
  const { page } = await hostedWorkspace();
  await resize(390);
  await click(element('[aria-label="Browser options"]', page));
  const rows = [...element('[role=menu][aria-label="Browser options"]').querySelectorAll("button")];
  expect(rows.map((row) => row.textContent)).toEqual([
    "Back",
    "Forward",
    "Reload",
    "Profiles and agent access…",
    "Close tab",
  ]);
  expect(rows[1]?.disabled).toBe(true);
  await click(rows[0]!);
  expect(wire.post).toHaveBeenCalledWith({ t: "back", tabId: "one" });
});

it("opens Find from the page's own shortcut, also outside the desktop app", async () => {
  const { page } = await hostedWorkspace();
  await act(async () =>
    receive({ t: "key", key: "f", code: "KeyF", mods: ["cmd"], repeat: false }),
  );
  await typeInto(element<HTMLInputElement>("[aria-label='Find in page']"), "word");
  expect(wire.post).toHaveBeenCalledWith({ t: "find", text: "word", forward: true });
  expect(page.querySelector("[aria-label='Find in page']")).not.toBeNull();
});

it("leaves the keyboard where it is on a press on the tab of the cloud page in front only", async () => {
  const { tabId } = await hostedWorkspace();
  const local = pageTab();
  const takes = (tab: string, list: "side-tab" | "tab-strip") =>
    element(`[data-place-key="${tab}"] .${list}__main`).dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, button: 0, cancelable: true }),
    );
  expect(takes(tabId, "side-tab")).toBe(false);
  expect(takes(local.key, "side-tab")).toBe(true);
  await click(element(`[data-place-key="${local.key}"] .side-tab__main`));
  expect(takes(tabId, "side-tab")).toBe(true);
  expect(takes(local.key, "side-tab")).toBe(true);
  await click(element(`[data-place-key="${tabId}"] .side-tab__main`));
  localStorage.setItem("opensteer.sidebar-collapsed", "false");
  await act(async () => receive({ t: "key", key: "\\", code: "", mods: ["cmd"], repeat: false }));
  await until("The strip never came", () => element(".tab-strip"));
  expect(takes(tabId, "tab-strip")).toBe(false);
  expect(takes(local.key, "tab-strip")).toBe(true);
});

it("acts on the app's own chords while the page has the keyboard", async () => {
  const { tabId } = await hostedWorkspace();
  const press = async (key: string, ...more: "alt"[]) => {
    await act(async () =>
      receive({ t: "key", key, code: "", mods: ["cmd", ...more], repeat: false }),
    );
    await settle();
  };
  await press("ArrowDown", "alt");
  expect(history.at(-1)!.path).toMatch(/^\/tasks\//u);
  // With Caps Lock on, the letter comes in upper case.
  await press("N");
  expect(history.at(-1)!.path).toBe("/");
  const collapsed = localStorage.getItem("opensteer.sidebar-collapsed");
  await press("\\");
  expect(localStorage.getItem("opensteer.sidebar-collapsed")).not.toBe(collapsed);
  await press("\\");
  await press(",");
  expect(history.at(-1)!.path).toBe("/settings/general");
  await act(async () => goTo!("/" + tabSearch({ key: tabId })));
  await settle();
  await press(".");
  expect(new URLSearchParams(history.at(-1)!.search).get("tab")).toBeNull();
});

it("acts on the app's own chords while a chosen page is on its way", async () => {
  const { browser } = await hostedWorkspace();
  const first = browser.getSnapshot().tabs[0]!;
  await act(async () =>
    receive({ t: "tabs", active: "one", tabs: [first, { ...first, id: "two" }] }),
  );
  await click(element(`[data-place-key="${browser.id("two")}"] .side-tab__main`));
  const cover = element<HTMLElement>(".browser-input-cover");
  await act(async () => cover.focus());
  const down = (init: KeyboardEventInit) =>
    act(async () => {
      cover.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
      );
    });
  await down({ key: "?", shiftKey: true });
  expect(document.querySelector('[aria-labelledby="shortcuts-title"]')).toBeNull();
  await down({ key: ",", metaKey: true });
  await settle();
  expect(history.at(-1)!.path).toBe("/settings/general");
});

it("opens nothing else for Find while the page beside a task is on its way", async () => {
  const { open, tabId } = await hostedWorkspace();
  const task = client.getSnapshot().threads[0]!.id;
  await act(async () => goTo!(`/tasks/${task}${tabSearch({ key: tabId })}`));
  await settle();
  // Nothing is known yet of what the new connection can do.
  open.mockReturnValueOnce(new Promise(() => undefined));
  await act(async () => receive({ t: "open", reason: "session" }));
  const cover = await until("The cover never came", () =>
    element<HTMLElement>(".browser-input-cover"),
  );
  await act(async () => cover.focus());
  const press = (key: string) =>
    act(async () => {
      cover.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, metaKey: true }),
      );
    });
  await press("f");
  await settle();
  expect(document.querySelector(".thread-find")).toBeNull();
  expect(document.activeElement).toBe(cover);
  await press(",");
  await settle();
  expect(history.at(-1)!.path).toBe("/settings/general");
});

it("says that the browser is opening while another one is awaited, though its tabs are known", async () => {
  const { page, open, browser } = await hostedWorkspace();
  expect(page.textContent).not.toContain("Opening your browser…");
  open.mockResolvedValueOnce({ ok: true, data: { waiting: "starting" } });
  await act(async () => receive({ t: "open", reason: "session" }));
  await settle(50);
  expect(browser.getSnapshot().tabs).toHaveLength(1);
  expect(element(".browser-stage .place-state").textContent).toBe("Opening your browser…");
  expect(element(".profile-chip", page).textContent).toContain("Cloud");
  // It asks again by itself, and the words go when the new document has named its tabs.
  await settle(1_100);
  expect(open).toHaveBeenCalledTimes(3);
  expect(wire.load).toHaveBeenCalledTimes(2);
  expect(page.querySelector(".browser-stage .place-state")).toBeNull();
});

it("reopens the selected page if the replacement connects but never sends its tabs", async () => {
  const { page, open, browser } = await hostedWorkspace();
  vi.useFakeTimers();
  try {
    wire.loseList.mockReturnValueOnce(true);
    await act(async () => receive({ t: "open", reason: "ended", tabId: "one" }));
    expect(open).toHaveBeenCalledTimes(2);
    expect(page.textContent).toContain("Opening your browser…");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(open).toHaveBeenCalledTimes(3);
    expect(browser.inputTab()).toBe("one");
    expect(page.querySelector(".browser-stage .place-state")).toBeNull();
    expect(wire.post).not.toHaveBeenCalledWith(expect.objectContaining({ t: "new-tab" }));
  } finally {
    vi.useRealTimers();
  }
});

it("keeps the same person frame behind New tab, creates once on Enter and releases it with the workspace", async () => {
  wire.presented.mockReturnValueOnce(true);
  const { page, open, browser } = await hostedWorkspace();
  const surface = page.querySelector("[data-live-page]")!;
  await click(element(".side-new__main"));
  const field = element<HTMLInputElement>(".start-page__input");
  expect(surface.isConnected).toBe(true);
  expect(surface.closest("[hidden][inert]")).not.toBeNull();
  expect(browser.frame.visible).toBe(false);
  expect(wire.post).toHaveBeenLastCalledWith({ t: "visibility", visible: false, focused: false });
  await typeInto(field, "https://example.org/next");
  expect(wire.clear).not.toHaveBeenCalled();
  // Let the discrete event commit, then allow React's deferred work. A ready
  // browser can start the new page in the first commit under the opening cover.
  let sentOnEnter = 0;
  await act(async () => {
    flushSync(() => {
      field.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
      );
    });
    sentOnEnter = wire.post.mock.calls.filter(([m]) => m.t === "new-tab").length;
  });
  expect(page.querySelector(".browser-stage .place-state")).not.toBeNull();
  await resize(390);
  expect(page.querySelector(".browser-stage .place-state")).not.toBeNull();
  const creates = wire.post.mock.calls.filter(([m]) => m.t === "new-tab");
  expect(creates).toHaveLength(1);
  expect(creates[0]![0]).toMatchObject({ typed: true, url: "https://example.org/next" });
  expect(browser.frame.visible).toBe(true);
  expect(surface.isConnected).toBe(true);
  const first = browser.getSnapshot().tabs[0]!;
  await act(async () =>
    receive({
      t: "tabs",
      requestId: creates[0]![0].requestId,
      active: "next",
      tabId: "next",
      tabs: [first, { ...first, id: "next", title: "Next" }],
    }),
  );
  await until("did not select new tab", () =>
    element('[data-browser-tab="' + browser.id("next") + '"]'),
  );
  await act(async () => receive({ t: "presented", tabId: "one" }));
  expect(browser.getSnapshot().painted).toBe(false);
  await act(async () => receive({ t: "presented", tabId: "next" }));
  expect(browser.getSnapshot().painted).toBe(true);
  expect(surface.closest("[hidden],[inert]")).toBeNull();
  expect(page.querySelector(".browser-stage .place-state, .browser-input-cover")).toBeNull();
  expect(sentOnEnter).toBe(1);
  expect(surface.isConnected).toBe(true);
  expect(wire.load).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  await act(async () => root!.render(null));
  expect(wire.clear).toHaveBeenCalledOnce();
  expect(browser.frame.mounted).toBe(false);
});

it("retains through a paired page, drops the frame with its last hosted tab and never opens it for a row alone", async () => {
  const { page, open, browser } = await hostedWorkspace();
  const local = pageTab();
  await act(async () => goTo!("/" + tabSearch(local)));
  await settle();
  expect(page.isConnected).toBe(true);
  expect(browser.frame.visible).toBe(false);
  await act(async () => receive({ t: "tabs", active: null, tabs: [] }));
  await settle();
  expect(page.isConnected).toBe(false);
  expect(wire.clear).toHaveBeenCalledOnce();
  expect(browser.frame.mounted).toBe(false);
  expect(open).toHaveBeenCalledOnce();
});

it("presents each browser only after selection and never reparents the other one's document", async () => {
  const { tabId, page, browser, open } = await hostedWorkspace();
  const second = hostedTabId("second", "one");
  const source = client.getSnapshot();
  const computerId = createId("runner");
  const profileId = createId("browserProfile");
  source.browserPlacements.push({
    kind: "runner",
    runnerId: computerId,
    label: "Other",
    runtimeId: null,
    available: true,
    environmentIds: [],
    hosted: { browserId: "second", computerId, profileId },
  });
  source.browserProfiles.push({ id: profileId, name: "Other", homeRunnerId: computerId });
  await act(async () =>
    client.upsertLocalTab(
      TabSchema.parse({
        ...source.tabs.get(tabId),
        tabId: second,
        profile: { profileId, name: "Other" },
        computer: { computerId, name: "Other" },
      }),
    ),
  );
  const other = workspaceBrowsers(client).forTab(second).hosted!;
  expect(other.frame.mounted).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  await act(async () => goTo!("/" + tabSearch({ key: second })));
  const secondView = await until("missing other frame", () =>
    element('[data-browser-tab="' + second + '"]'),
  );
  expect(browser.frame.visible).toBe(false);
  expect(other.frame.visible).toBe(true);
  await act(async () => goTo!("/" + tabSearch({ key: tabId })));
  await settle();
  expect(browser.frame.visible).toBe(true);
  expect(other.frame.visible).toBe(false);
  expect(page.isConnected && secondView.isConnected).toBe(true);
  expect(open).toHaveBeenCalledTimes(2);
  expect(wire.clear).not.toHaveBeenCalled();
});

it("says why a cloud browser cannot open, and offers to try again only while that can help", async () => {
  const { tabId, page, browser, open } = await hostedWorkspace();
  const source = client.getSnapshot();
  const placement = source.browserPlacements.find(({ hosted }) => hosted)!;
  const main = { ...placement.hosted!, browserId: "main", profileId: createId("browserProfile") };
  const say = async (missing?: "unlisted" | "erased") => {
    vi.mocked(client.getSnapshot).mockReturnValue({
      ...source,
      browserPlacements: [
        { ...placement, hosted: main, hostedOthers: [{ ...browser.placement, missing }] },
      ],
    });
    const state = missing ? "asleep" : "open";
    await act(async () => client.patchLocalTab(tabId, { state, title: String(missing) }));
    await settle();
  };
  const panel = () => page.querySelector(".browser-stage .place-state");
  await say("unlisted");
  expect(element(".profile-chip", page).textContent).toContain("Cloud");
  expect(panel()?.textContent).toBe("This cloud browser isn’t available right now.Try again");
  // It is tried, and still not there.
  open.mockResolvedValueOnce({
    ok: false,
    error: { code: "runner_offline", message: "Cloud browser unavailable." },
  });
  await act(async () => receive({ t: "open", reason: "session" }));
  await click(element(".browser-stage .place-state button"));
  await settle(50);
  expect(page.textContent).toContain("This cloud browser isn’t available right now.Try again");
  expect(page.textContent).not.toContain("Can’t reach your browser.");
  expect(open).toHaveBeenCalledTimes(2);
  await act(async () => browser.cancel());
  await act(async () => browser.frame.retry());
  await settle(50);
  await say("erased");
  expect(panel()?.textContent).toBe(
    "This cloud browser was erased. Delete its profile to remove its tabs.",
  );
  expect(browser.frame.visible).toBe(false);
  await say();
  expect(panel()).toBeNull();
});

it("shows that room is coming until the next ordinary opening reply", async () => {
  const { open } = await hostedWorkspace();
  vi.useFakeTimers();
  try {
    open
      .mockResolvedValueOnce({ ok: true, data: { waiting: "growing" } })
      .mockResolvedValueOnce({ ok: true, data: { waiting: "opening" } });
    await act(async () => receive({ t: "open", reason: "session" }));
    const message = () => element(".browser-stage .place-state").textContent;
    expect(message()).toBe("Getting more room for your browser. This takes about a minute.");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(message()).toBe("Opening your browser…");
  } finally {
    vi.useRealTimers();
  }
});

it("says that there is no room, with nothing to press", async () => {
  const { page, open } = await hostedWorkspace();
  open.mockResolvedValue({ ok: true, data: { waiting: "full" } });
  await act(async () => receive({ t: "open", reason: "session" }));
  await settle(50);
  expect(page.querySelector(".browser-stage .place-state")?.textContent).toBe(
    "No room for your browser right now. It opens by itself as soon as there is.",
  );
});

it("says nothing of the main browser's connection on another browser's page", async () => {
  const { page, browser } = await hostedWorkspace();
  const deviceId = createId("device");
  const words = "Your computer is offline.";
  const source = client.getSnapshot();
  const show = async (browserId: string) => {
    vi.mocked(client.getSnapshot).mockReturnValue({
      ...source,
      browserExit: {
        browserId,
        version: 1,
        appliedVersion: 1,
        mutable: true,
        health: "offline",
        selected: { kind: "device", deviceId, revision: 1 },
        devices: [{ deviceId, revision: 1, enabled: true, online: false, up: false }],
      },
    });
    await act(async () => client.patchLocalTab(browser.id("one"), { title: browserId }));
    await settle();
  };
  await show(browser.placement.browserId);
  expect(page.textContent).toContain(words);
  await show("main");
  expect(page.textContent).not.toContain(words);
});

it("returns to the launcher after cancellation and releases no other frame's commands", async () => {
  const { open, browser } = await hostedWorkspace();
  await click(element(".side-new__main"));
  const field = element<HTMLInputElement>(".start-page__input");
  await typeInto(field, "https://example.org/cancel");
  await pressEnter(field);
  await until("pending create not covered", () => element(".browser-stage .place-state button"));
  await click(element(".browser-stage .place-state button"));
  await until("no launcher after cancellation", () => element(".start-page__input"));
  expect(browser.frame.visible).toBe(false);
  expect(browser.creating).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(wire.post.mock.calls.filter(([command]) => command.t === "new-tab")).toHaveLength(1);
});

it.each(["web", "desktop"])(
  "distinguishes an update from an unavailable browser on %s",
  async (surface) => {
    if (surface === "desktop")
      vi.stubGlobal("opensteerDesktop", {
        browserPresentation: { onEvent: () => () => {} },
        setBadgeCount: async () => {},
      });
    const { open } = await hostedWorkspace(undefined, {
      code: "runner_offline",
      reason: "incompatible-browser-reply",
      message: "private detail",
    });
    const panel = () => element(".browser-stage .place-state");
    const retry = () => element<HTMLButtonElement>(".browser-stage .place-state button");
    expect(panel().closest("[hidden]")).toBeNull();
    expect(panel().textContent).toContain("Check for updates and try again.");
    expect(panel().textContent).not.toContain("private detail");
    expect(retry().textContent).toBe("Try again");
    expect(open).toHaveBeenCalledOnce();
    open.mockResolvedValueOnce({
      ok: false,
      error: { code: "runner_offline", message: "Check for updates and try again." },
    });
    await click(retry());
    await settle(50);
    expect(panel().textContent).toContain("Can’t reach your browser.");
    expect(panel().textContent).not.toContain("Check for updates");
    expect(open).toHaveBeenCalledTimes(2);
    expect(wire.load).not.toHaveBeenCalled();
    await click(retry());
    await settle(50);
    expect(open).toHaveBeenCalledTimes(3);
    expect(wire.load).toHaveBeenCalledOnce();
  },
);

it("keeps Try again on the launch surface and opens once when pressed", async () => {
  const { browser, open } = await hostedWorkspace();
  await click(element(".side-new__main"));
  await act(async () => receive({ t: "open", reason: "session" }));
  wire.failNext.mockReturnValueOnce(true);
  const field = element<HTMLInputElement>(".start-page__input");
  await typeInto(field, "https://example.org/retry");
  await pressEnter(field);
  await settle(50);
  const panel = element(".browser-stage .place-state");
  expect(panel.closest("[hidden]")).toBeNull();
  expect(panel.textContent).toContain("Your browser couldn't start.");
  expect(element(".browser-toolbar .profile-chip").textContent).toContain("Cloud");
  expect(browser.creating).toBe(true);
  expect(open).toHaveBeenCalledTimes(2);
  const retry = element<HTMLButtonElement>(".browser-stage .place-state button");
  expect(retry.textContent).toBe("Try again");
  await click(retry);
  await settle(50);
  expect(open).toHaveBeenCalledTimes(3);
  expect(wire.post.mock.calls.filter(([command]) => command.t === "new-tab")).toHaveLength(1);
  await click(element(".browser-stage .place-state button"));
  expect(browser.creating).toBe(false);
});

it("keeps the group and tells the person when a cloud page refuses Close group", async () => {
  const { tabId } = await hostedWorkspace();
  const tabs = client.getSnapshot().tabs;
  const groupId = createId("tabGroup");
  const group = {
    groupId,
    name: "Reading",
    color: "blue" as const,
    collapsed: false,
    tabIds: [tabId],
  };
  await act(async () => {
    tabs.replaceCurrent({
      layout: { revision: tabs.layout.revision + 1, items: [{ kind: "group", group }] },
      tabs: [{ ...tabs.get(tabId)!, groupId }],
      complete: true,
    });
  });
  const header = () => element(`[data-tab-group-id="${groupId}"]`);
  await act(async () => {
    header().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  });
  const finish = vi.spyOn(client, "closeTabGroup").mockResolvedValue({
    closed: [],
    groupClosed: false,
    failed: [{ tabId, error: { code: "not_found", message: "Still open", next: null } }],
  });
  const close = [...document.querySelectorAll('[role="menuitem"]')].find((row) =>
    row.textContent?.includes("Close group"),
  );
  await click(close!);
  const command = wire.post.mock.calls.find(([m]) => m.t === "close-tab")![0];
  expect(finish).not.toHaveBeenCalled();
  await act(async () =>
    receive({
      t: "refused",
      what: "close-tab",
      tabId: "one",
      requestId: command.requestId,
      address: "",
      why: "The page was kept open.",
    }),
  );
  await until("missing partial close notice", () =>
    expect(element(".pop-up--failed .pop-up__title").textContent).toBe(
      "Some tabs in this group stayed open.",
    ),
  );
  expect(finish).toHaveBeenCalledExactlyOnceWith(groupId, [tabId]);
  expect(header().isConnected).toBe(true);
  expect(tabs.strip.ordered).toContain(tabId);
});

async function endedPin() {
  const { tabId, browser, page, open } = await hostedWorkspace();
  const tabs = client.getSnapshot().tabs;
  const tab = tabs.get(tabId)!;
  const other = { ...browser.getSnapshot().tabs[0]!, id: "other", title: "Another page" };
  await act(async () =>
    tabs.replaceCurrent({
      layout: { revision: 10, items: [{ kind: "tab", tabId, pinned: true }] },
      tabs: [tab],
      complete: true,
    }),
  );
  await act(async () => receive({ t: "tabs", active: "other", tabs: [other] }));
  await settle(40);
  expect(page.textContent).toContain("This page has closed.");
  expect(browser.frame.visible).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(tabs.get(tabId)?.state).toBe("asleep");
  expect(wire.post.mock.calls.filter(([m]) => m.t === "new-tab")).toHaveLength(0);
  const restore = vi.spyOn(client, "reopenTab").mockResolvedValue(tabs.get(tabId)!);
  return { tabId, browser, page, open, tabs, other, restore };
}

it("leaves the pin selected when reopening fails", async () => {
  const { tabId, tabs, restore } = await endedPin();
  restore.mockRejectedValueOnce(new Error("Unavailable"));
  await click(element(".browser-stage .place-state button"));
  expect(tabs.strip.pinned).toEqual([tabId]);
  expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(tabId);
  expect(element(".browser-stage .place-state button").textContent).toBe("Open page");
});

it.each(["receipt only", "list first", "person switched"])(
  "keeps the restored pin selected unless the person moved on (%s)",
  async (order) => {
    const { tabId, browser, page, open, tabs, other, restore } = await endedPin();
    await click(element(".browser-stage .place-state button"));
    await settle(35);
    expect(restore).toHaveBeenCalledExactlyOnceWith(tabId);
    expect(page.textContent).toContain("Opening your browser");
    expect(wire.post.mock.calls.filter(([m]) => m.t === "new-tab")).toHaveLength(1);
    expect(open).toHaveBeenCalledOnce();
    const selected = () => element("[data-browser-tab]").getAttribute("data-browser-tab");
    const list = {
      t: "tabs",
      active: "fresh",
      tabs: [other, { ...other, id: "fresh", title: "Saved" }],
    };
    if (order !== "receipt only") {
      await act(async () => receive(list));
      await settle();
      expect(selected()).toBe(tabId);
      expect(tabs.strip.pinned).toEqual([tabId]);
    }
    if (order === "person switched") {
      await act(async () => goTo!("/" + tabSearch({ key: browser.id("other") })));
      await settle();
      expect(selected()).toBe(browser.id("other"));
    }
    await act(async () => receive({ ...list, tabId: "fresh", requestId: "1" }));
    await settle(50);
    expect(tabs.strip.pinned).toEqual([browser.id("fresh")]);
    expect(selected()).toBe(browser.id(order === "person switched" ? "other" : "fresh"));
    if (order !== "person switched") {
      expect(wire.post).not.toHaveBeenCalledWith({ t: "select-tab", tabId: "other" });
      expect(browser.inputTab()).toBe("fresh");
    }
  },
);

it("refuses typing on the waiting cover and hands the next keys to the restored page only", async () => {
  const { browser, other } = await endedPin();
  await click(element(".browser-stage .place-state button"));
  // A third page is still in front as the restore completes. The frame
  // acknowledges the strip's selection only after the first key.
  const list = {
    t: "tabs",
    active: "third",
    tabs: [other, { ...other, id: "third" }, { ...other, id: "fresh" }],
  };
  await act(async () => receive(list));
  await act(async () => receive({ ...list, requestId: "1", tabId: "fresh" }));
  await settle();
  const cover = element<HTMLElement>(".browser-input-cover");
  await act(async () => {
    cover.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  });
  // A press on the cover is the cover's alone.
  expect(
    cover.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })),
  ).toBe(false);
  expect(document.activeElement).toBe(cover);
  const press = async (key: string) => {
    const down = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key });
    await act(async () => {
      document.activeElement!.dispatchEvent(down);
      document.activeElement!.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key }));
    });
    return down.defaultPrevented;
  };
  expect(await press("a")).toBe(true);
  expect(element(".browser-input-notice").textContent).toContain("Type again");
  const requested = wire.post.mock.calls.findLast(([m]) => m.t === "select-tab")![0].tabId;
  const keys: [string | null, string][] = [];
  // Stand in for the focus transfer at the existing port boundary.
  const child = document.createElement("input");
  child.onkeydown = (event) => {
    keys.push([browser.inputTab(), event.key]);
  };
  document.body.append(child);
  wire.post.mockImplementation((message) => {
    if (message.t === "focus") child.focus();
  });
  try {
    await act(async () => receive({ ...list, active: requested }));
    await settle();
    await press("b");
    await press("c");
    expect(keys).toEqual([
      ["fresh", "b"],
      ["fresh", "c"],
    ]);
  } finally {
    wire.post.mockReset();
    child.remove();
  }
});

it.each(frontTabCases)(
  "follows the browser on the web strip — $what",
  async ({ initial, messages, expected, selects }) => {
    const { browser, open } = await hostedWorkspace(initial);
    await act(async () => {
      for (const message of messages) receive(message);
    });
    await settle();
    expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(
      browser.id(expected),
    );
    expect(wire.post.mock.calls.flatMap(([m]) => (m.t === "select-tab" ? [m.tabId] : []))).toEqual(
      selects,
    );
    expect(open).toHaveBeenCalledOnce();
    expect(wire.post).toHaveBeenCalledWith(
      expect.objectContaining({ t: "connect", caps: expect.objectContaining({ frontTab: true }) }),
    );
  },
);

it("continues to switch tabs by hand when the frame does not accept frontTab", async () => {
  const { browser } = await hostedWorkspace();
  const first = browser.getSnapshot().tabs[0]!;
  await act(async () =>
    receive({ t: "tabs", active: first.id, tabs: [first, { ...first, id: "two" }] }),
  );
  expect(browser.getSnapshot().caps.frontTab).toBeUndefined();
  await act(async () => goTo!("/" + tabSearch({ key: browser.id("two") })));
  await settle();
  expect(wire.post).toHaveBeenCalledWith({ t: "select-tab", tabId: "two" });
});

it.each(["history", "refused"])("shows the %s reply to a history jump as text", async (reply) => {
  wire.history.mockReturnValueOnce(true);
  await hostedWorkspace();
  const sent = () =>
    wire.post.mock.calls.filter(([message]) => message.t === "history").map(([message]) => message);
  const entry = { url: "https://old.example/", title: "Earlier" };
  const current = { url: "https://example.org/read", title: "Current" };
  const answer = {
    t: "history",
    tabId: "one",
    index: 1,
    requestId: sent()[0].requestId,
    entries: [entry, current],
  };
  await act(async () => receive(answer));
  await act(async () => {
    element('button[aria-label="Go back"]').dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
    );
  });
  const item = element<HTMLButtonElement>('.browser-history [role="menuitem"]');
  expect(item.textContent).toBe("Earlier");
  await click(item);
  expect(sent()[1]).toMatchObject({ t: "history", tabId: "one", index: 0, url: entry.url });
  const error = "The page has moved on. Open the list again.";
  await act(async () =>
    receive(
      reply === "history"
        ? { t: "history", tabId: "one", requestId: sent()[1].requestId, error }
        : {
            t: "refused",
            what: "history",
            tabId: "one",
            requestId: sent()[1].requestId,
            why: error,
            address: entry.url,
          },
    ),
  );
  expect(element(".browser-notice").textContent).toBe(error);
  expect(sent()).toHaveLength(3);
  expect(sent()[2]).not.toHaveProperty("index");
});

it("blocks input until the frame catches up with a rapid return to the selected tab", async () => {
  const { browser, tabId } = await hostedWorkspace();
  const first = browser.getSnapshot().tabs[0]!;
  const tabs = [first, { ...first, id: "two" }];
  const list = (active: string) => act(async () => receive({ t: "tabs", active, tabs }));
  await list("one");
  await act(async () => goTo!("/" + tabSearch({ key: browser.id("two") })));
  await settle();
  expect(document.querySelector(".browser-input-cover")).not.toBeNull();
  await act(async () => goTo!("/" + tabSearch({ key: tabId })));
  await settle();
  await list("two");
  expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(tabId);
  expect(document.querySelector(".browser-input-cover")).not.toBeNull();
  await list("one");
  expect(document.querySelector(".browser-input-cover")).toBeNull();
});

it("distinguishes a person's return from a restored workspace with the same address", async () => {
  const { browser, tabId } = await hostedWorkspace();
  const elsewhere = "/" + tabSearch(pageTab());
  const go = async (path: string) => {
    await act(async () => goTo!(path));
    await settle();
  };
  const release = async () => {
    await act(async () => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    expect(document.activeElement).toBe(document.body);
    wire.post.mockClear();
  };
  await go(elsewhere);
  await release();
  await go("/" + tabSearch({ key: tabId }));
  expect(browser.frame.visible).toBe(true);
  expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
  await go(elsewhere);
  await release();
  await click(element('[data-place-key="' + tabId + '"] .side-tab__main'));
  expect(browser.frame.visible).toBe(true);
  expect(wire.post).toHaveBeenCalledWith({ t: "focus" });
});

it.each(["choice", "field", "passive"])(
  "waits for the right tab before handing off a %s return",
  async (mode) => {
    const { browser } = await hostedWorkspace();
    const first = browser.getSnapshot().tabs[0]!;
    const tabs = [first, { ...first, id: "two" }];
    const tabId = browser.id("two");
    await act(async () => receive({ t: "tabs", active: "one", tabs }));
    await act(async () => goTo!("/" + tabSearch(pageTab())));
    await settle();
    await act(async () => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    wire.post.mockClear();
    if (mode === "passive") await act(async () => goTo!("/" + tabSearch({ key: tabId })));
    else await click(element('[data-place-key="' + tabId + '"] .side-tab__main'));
    await settle();
    expect(wire.post).toHaveBeenCalledWith({ t: "select-tab", tabId: "two" });
    expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
    if (mode === "field")
      await act(async () =>
        element<HTMLInputElement>('[aria-label="Search or enter address"]').focus(),
      );
    await act(async () => receive({ t: "tabs", active: "two", tabs }));
    await settle();
    expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toHaveLength(
      mode === "choice" ? 1 : 0,
    );
  },
);

describe("a tab the browser brings forward", () => {
  type Holder = "page" | "field" | "dialog" | "nothing";
  const cases: { what: string; hands: boolean; by?: string; holder?: Holder; pressed?: boolean }[] =
    [
      { what: "a link pressed in the page", hands: true },
      { what: "nothing pressed here just now", hands: false, pressed: false },
      { what: "an agent in the page's tab", by: "agent", hands: false },
      { what: "a notification", by: "notification", hands: false },
      { what: "a caret in the message box", hands: false, holder: "field" },
      { what: "an open dialog", hands: false, holder: "dialog" },
      { what: "a keyboard that nothing has", hands: false, holder: "nothing" },
    ];
  it.each(cases)(
    "hands over the keyboard only for the person's own act: $what",
    async ({ by, hands, holder = "page", pressed = true }) => {
      const { browser, tabId } = await hostedWorkspace({
        t: "tabs",
        active: "one",
        tabs: [pageRow("one")],
      });
      if (by === "agent") {
        const taskId = ThreadIdSchema.parse(client.getSnapshot().threads[0]!.id);
        const tab = client.getSnapshot().tabs.get(tabId)!;
        await act(async () => client.upsertLocalTab({ ...tab, usedBy: [{ taskId }] }));
        expect(client.getSnapshot().tabs.get(tabId)?.usedBy).toHaveLength(1);
      }
      Object.defineProperty(navigator, "userActivation", {
        configurable: true,
        value: { isActive: pressed },
      });
      onTestFinished(() => void Reflect.deleteProperty(navigator, "userActivation"));
      const dialog = document.createElement("div");
      dialog.innerHTML = '<div aria-modal="true" role="dialog"><button>Close</button></div>';
      const frame = document.createElement("iframe");
      await act(async () => {
        (document.activeElement as HTMLElement).blur();
        element(".browser-stage [data-live-page]").append(frame);
        if (holder === "page") frame.focus();
        if (holder === "field") element<HTMLElement>("[data-composer-input]").focus();
        if (holder === "dialog") {
          document.body.append(dialog);
          dialog.querySelector("button")!.focus();
        }
      });
      onTestFinished(() => dialog.remove());
      const had = document.activeElement;
      wire.post.mockClear();
      const opened = { ...pageRow("two"), openerId: by === "notification" ? null : "one" };
      await act(async () => {
        receive({
          t: "tabs",
          active: by === "notification" ? "one" : "two",
          tabs: [pageRow("one"), opened],
        });
        if (by === "notification")
          receive({ t: "front-tab", from: "one", id: "two", why: "notification" });
      });
      if (by === "notification")
        await act(async () =>
          receive({ t: "tabs", active: "two", tabs: [pageRow("one"), opened] }),
        );
      // The keyboard comes after a pause of half a second.
      await settle(700);
      expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(
        browser.id("two"),
      );
      expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toHaveLength(hands ? 1 : 0);
      if (holder !== "page") expect(document.activeElement).toBe(had);
    },
  );
});

it.each(["https://example.org/two", "about:blank"])(
  "keeps Settings and a question in it open while the browser changes behind them to %s",
  async (url) => {
    const { browser } = await hostedWorkspace();
    const frame = document.createElement("iframe");
    await act(async () => {
      element(".browser-stage [data-live-page]").append(frame);
      frame.focus();
    });
    // Opened while the page has the keyboard.
    await act(async () => goTo!("/settings/sign-ins/browsers"));
    await click(
      await until("The profiles never came", () => element('[aria-label="Manage Work"]')),
    );
    await click(element(".picker__row--danger"));
    const erase = await until("The question never came", () =>
      element<HTMLButtonElement>(".settings-item__confirm .btn--danger"),
    );
    await act(async () => erase.focus());
    wire.post.mockClear();
    const first = browser.getSnapshot().tabs[0]!;
    await act(async () =>
      receive({
        t: "tabs",
        active: "two",
        tabs: [first, { ...first, id: "two", openerId: "one", url }],
      }),
    );
    await settle(1_000);
    expect(history.at(-1)!.path).toBe("/settings/sign-ins/browsers");
    expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(browser.id("two"));
    expect(erase.isConnected).toBe(true);
    expect(document.activeElement).toBe(erase);
    expect(
      wire.post.mock.calls.filter(([m]) => m.t === "focus" || (m.t === "visibility" && m.focused)),
    ).toEqual([]);
  },
);

it.each(["the message box", "the page"])(
  "leaves the keyboard with the person when a blank tab comes unasked: %s",
  async (holder) => {
    const { browser } = await hostedWorkspace();
    const frame = document.createElement("iframe");
    await act(async () => {
      element(".browser-stage [data-live-page]").append(frame);
      if (holder === "the page") frame.focus();
      else element<HTMLElement>("[data-composer-input]").focus();
    });
    const had = document.activeElement;
    const first = browser.getSnapshot().tabs[0]!;
    const blank = { ...first, id: "two", openerId: "one", url: "about:blank" };
    await act(async () => receive({ t: "tabs", active: "two", tabs: [first, blank] }));
    await settle(100);
    expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(browser.id("two"));
    expect(document.activeElement).toBe(holder === "the page" ? document.body : had);
  },
);

it.each(["the person", "an agent"])(
  "gives the next page the keyboard only for a tab that the person closed: %s",
  async (who) => {
    const { browser, tabId } = await hostedWorkspace();
    const first = browser.getSnapshot().tabs[0]!;
    const next = { ...first, id: "two" };
    await act(async () => receive({ t: "tabs", active: "one", tabs: [first, next] }));
    const frame = document.createElement("iframe");
    await act(async () => {
      element(".browser-stage [data-live-page]").append(frame);
      frame.focus();
    });
    wire.post.mockClear();
    let answer = {};
    if (who === "the person") {
      await click(element(`[data-place-key="${tabId}"] .side-tab__close`));
      const [close] = wire.post.mock.calls.find(([m]) => m.t === "close-tab")!;
      answer = { requestId: close.requestId, tabId: "one" };
    }
    await act(async () => receive({ t: "tabs", active: "two", tabs: [next], ...answer }));
    await until("The next page never came", () =>
      expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(
        browser.id("two"),
      ),
    );
    await settle(100);
    expect(document.activeElement).not.toBe(frame);
    expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toHaveLength(
      who === "the person" ? 1 : 0,
    );
  },
);

async function followLink({ neighbor = false, pressed = true, quick = false } = {}) {
  const first = pageRow("one");
  const tabs = neighbor ? [first, pageRow("other")] : [first];
  const { browser, tabId } = await hostedWorkspace({ t: "tabs", active: "one", tabs });
  const child = { ...pageRow("two"), openerId: "one" };
  const frame = document.createElement("iframe");
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive: pressed },
  });
  onTestFinished(() => void Reflect.deleteProperty(navigator, "userActivation"));
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const pause = (ms = 500) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  wire.post.mockClear();
  await act(async () => {
    element(".browser-stage [data-live-page]").append(frame);
    frame.focus();
    receive({ t: "tabs", active: "two", tabs: [...tabs, child] });
  });
  expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(browser.id("two"));
  if (!quick) {
    await pause();
    if (pressed) expect(wire.post).toHaveBeenCalledWith({ t: "focus" });
    // Stand in for the frame taking the keyboard after the pause.
    await act(async () => frame.focus());
  }
  wire.post.mockClear();
  return { browser, tabId, frame, tabs, first, child, pause };
}

it("returns through nested links when each child closes itself", async () => {
  const { browser, first, child, frame, pause } = await followLink();
  const third = { ...pageRow("three"), openerId: "two" };
  await act(async () => receive({ t: "tabs", active: "three", tabs: [first, child, third] }));
  await pause();
  expect(wire.post).toHaveBeenCalledWith({ t: "focus" });
  for (const tabs of [[first, child], [first]]) {
    await act(async () => frame.focus());
    wire.post.mockClear();
    const active = tabs.at(-1)!.id;
    await act(async () => receive({ t: "tabs", active, tabs }));
    expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(browser.id(active));
    await pause(499);
    expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
    await pause(1);
    expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toHaveLength(1);
  }
});

it("forgets the link when the person switches away and chooses its child again", async () => {
  const { browser, first, child, frame, pause } = await followLink();
  for (const active of ["one", "two"]) {
    await act(async () =>
      element<HTMLElement>(`[data-place-key="${browser.id(active)}"] .side-tab__main`).click(),
    );
    await act(async () => receive({ t: "tabs", active, tabs: [first, child] }));
    expect(wire.post).toHaveBeenCalledWith({ t: "focus" });
    await act(async () => frame.focus());
    wire.post.mockClear();
  }
  await act(async () => receive({ t: "tabs", active: "one", tabs: [first] }));
  await pause();
  expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
});

it("lets a new link replace the return pause without reviving the old timer", async () => {
  const { first, frame, pause } = await followLink();
  await act(async () => receive({ t: "tabs", active: "one", tabs: [first] }));
  await pause(250);
  const next = { ...pageRow("three"), openerId: "one" };
  await act(async () => {
    frame.focus();
    receive({ t: "tabs", active: "three", tabs: [first, next] });
  });
  await pause(250);
  expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
  await pause(250);
  expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toHaveLength(1);
});

it("leaves the keyboard in the composer when chosen during the return pause", async () => {
  const { first, pause } = await followLink();
  await act(async () => receive({ t: "tabs", active: "one", tabs: [first] }));
  await pause(250);
  const field = element<HTMLElement>("[data-composer-input]");
  await act(async () => field.focus());
  await pause(250);
  expect(document.activeElement).toBe(field);
  expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
});

it.each(["self-close", "requested close", "no keyboard"])(
  "keeps the first keyboard decision across same-turn tab updates: %s",
  async (mode) => {
    const { first, frame, pause } = await followLink();
    const update = { t: "tabs", active: "one", tabs: [first] };
    await act(async () => {
      if (mode === "no keyboard") frame.blur();
      receive(
        mode === "requested close" ? { ...update, requestId: "close", tabId: "two" } : update,
      );
      if (mode === "no keyboard") frame.focus();
      receive(mode === "self-close" ? { ...update, requestId: "other", tabId: "one" } : update);
    });
    await pause(499);
    expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
    await pause(1);
    expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toHaveLength(
      mode === "self-close" ? 1 : 0,
    );
  },
);

it("gives a manual close of a followed tab immediate focus only once", async () => {
  const { browser, first, pause } = await followLink();
  await act(async () =>
    element<HTMLElement>(`[data-place-key="${browser.id("two")}"] .side-tab__close`).click(),
  );
  const [close] = wire.post.mock.calls.find(([m]) => m.t === "close-tab")!;
  await act(async () => {
    receive({ t: "tabs", active: "one", tabs: [first], requestId: close.requestId, tabId: "two" });
    receive({ t: "tabs", active: "one", tabs: [first] });
  });
  expect(wire.post).toHaveBeenCalledWith({ t: "focus" });
  await pause();
  expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toHaveLength(1);
});

it.each([
  "page",
  "typing",
  "agent",
  "field",
  "switch",
  "neighbor",
  "quick",
  "opener busy",
  "busy during pause",
  "unasked",
  "blank",
])("returns the keyboard to the opener after a link's tab closes itself: %s", async (mode) => {
  const { browser, tabId, first, tabs, pause } = await followLink({
    neighbor: mode === "neighbor",
    pressed: mode !== "unasked",
    quick: mode === "quick",
  });
  if (mode === "agent" || mode === "opener busy") {
    const taskId = ThreadIdSchema.parse(client.getSnapshot().threads[0]!.id);
    const tab = client.getSnapshot().tabs.get(mode === "agent" ? browser.id("two") : tabId)!;
    await act(async () => client.upsertLocalTab({ ...tab, usedBy: [{ taskId }] }));
  }
  const field = element<HTMLElement>("[data-composer-input]");
  if (mode === "field") await act(async () => field.focus());
  wire.post.mockClear();
  const remaining =
    mode === "switch"
      ? [first, pageRow("other")]
      : mode === "blank"
        ? [{ ...first, url: "about:blank" }]
        : tabs;
  await act(async () =>
    receive({ t: "tabs", active: mode === "switch" ? "other" : "one", tabs: remaining }),
  );
  expect(element("[data-browser-tab]").getAttribute("data-browser-tab")).toBe(
    mode === "neighbor" ? browser.id("other") : tabId,
  );
  expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
  const focused = { t: "visibility", visible: true, focused: true };
  if (mode === "busy during pause") {
    expect(wire.post).toHaveBeenCalledWith(focused);
    const taskId = ThreadIdSchema.parse(client.getSnapshot().threads[0]!.id);
    const tab = client.getSnapshot().tabs.get(tabId)!;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
      client.upsertLocalTab({ ...tab, usedBy: [{ taskId }] });
    });
  } else if (mode === "page" || mode === "typing" || mode === "quick")
    expect(wire.post).toHaveBeenCalledWith(focused);
  else expect(wire.post).not.toHaveBeenCalledWith(focused);
  if (mode === "switch") {
    expect(wire.post).toHaveBeenCalledWith({ t: "select-tab", tabId: "one" });
    await pause();
    expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
    await act(async () => receive({ t: "tabs", active: "one", tabs: remaining }));
    expect(wire.post).toHaveBeenCalledWith(focused);
    expect(wire.post).not.toHaveBeenCalledWith({ t: "focus" });
  }
  if (mode === "typing") {
    const key = new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true });
    await act(async () => {
      document.activeElement!.dispatchEvent(key);
    });
    expect(key.defaultPrevented).toBe(true);
  }
  await pause();
  if (mode === "field") expect(document.activeElement).toBe(field);
  expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toHaveLength(
    mode === "page" || mode === "quick" || mode === "switch" ? 1 : 0,
  );
});

it("leaves the keyboard of a blank page to its address field", async () => {
  const { browser, tabId } = await hostedWorkspace({
    t: "tabs",
    active: "one",
    tabs: [{ ...pageRow("one"), url: "about:blank" }],
  });
  // The browser still has the blank page in front when the person returns to it.
  await act(async () => goTo!("/" + tabSearch(pageTab())));
  await settle();
  await act(async () => (document.activeElement as HTMLElement).blur());
  wire.post.mockClear();
  await click(element(`[data-place-key="${tabId}"] .side-tab__main`));
  expect(browser.frame.visible).toBe(true);
  expect(wire.post.mock.calls.filter(([m]) => m.t === "focus")).toEqual([]);
  expect(document.activeElement).toBe(element('[aria-label="Search or enter address"]'));
});

it("shows the known address in the toolbar at once while the browser is still opening", async () => {
  const { page, open, browser } = await hostedWorkspace();
  open.mockResolvedValue({ ok: true, data: { waiting: "opening" } });
  // Re-opening an existing tab: place already knows its URL before tabs list returns.
  await act(async () => receive({ t: "open", reason: "session" }));
  await settle(50);
  expect(element(".browser-stage .place-state").textContent).toBe("Opening your browser…");
  expect(element<HTMLInputElement>('[aria-label="Search or enter address"]', page).value).toBe(
    "https://example.org/read",
  );
  // Pending address has not been loaded or verified yet: never show a security indicator.
  expect(
    page.querySelector('[aria-label="Not secure"], [aria-label="Page unavailable"]'),
  ).toBeNull();
  // Pending new-tab launch also exposes its openingUrl before tabs arrive, without security state.
  let created!: Promise<unknown>;
  await act(async () => {
    created = browser.create("http://example.org/second");
  });
  expect(browser.openingUrl).toBe("http://example.org/second");
  expect(
    page.querySelector('[aria-label="Not secure"], [aria-label="Page unavailable"]'),
  ).toBeNull();
  await act(async () => {
    browser.cancel();
    await expect(created).rejects.toThrow();
  });
  expect(browser.openingUrl).toBeUndefined();
});

it("keeps trying slowly on web with steady copy and Try again, responds to offline/online, and stops on a definite refusal", async () => {
  const { page, open } = await hostedWorkspace();
  vi.useFakeTimers();
  const random = vi.spyOn(Math, "random").mockReturnValue(1);
  try {
    wire.silent.mockReturnValue(true);
    await act(async () => receive({ t: "open", reason: "session" }));
    // Two 10 s silent startup deadlines enter slow retry.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    const panel = () => page.querySelector(".browser-stage .place-state");
    expect(panel()?.textContent).toBe(
      "Can’t reach your browser right now. Opensteer keeps trying.Try again",
    );
    const countAtRetry = open.mock.calls.length;

    // Going offline pauses automatic retries; coming back online asks immediately.
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(open).toHaveBeenCalledTimes(countAtRetry);

    wire.silent.mockReturnValue(false);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(open).toHaveBeenCalledTimes(countAtRetry + 1);
    expect(panel()).toBeNull();

    // Definite refusal in the middle switches to its own sentence and stops.
    wire.silent.mockReturnValue(true);
    await act(async () => receive({ t: "open", reason: "session" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(panel()?.textContent).toContain(
      "Can’t reach your browser right now. Opensteer keeps trying.",
    );
    open.mockResolvedValueOnce({ ok: true, data: { closed: true } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(panel()?.textContent).toBe("This browser has closed.");
    expect(panel()?.textContent).not.toContain("Opensteer keeps trying.");
    const countAfterClosed = open.mock.calls.length;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(open).toHaveBeenCalledTimes(countAfterClosed);
  } finally {
    wire.silent.mockReset();
    random.mockRestore();
    vi.useRealTimers();
  }
});
