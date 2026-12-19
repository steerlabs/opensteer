import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  invoke: vi.fn(),
  send: vi.fn(),
  executeInMainWorld: vi.fn(({ func, args }) => func(...args)),
}));
const ipc = new EventEmitter();

vi.mock("electron", () => ({
  ipcRenderer: Object.assign(ipc, { invoke: electron.invoke, send: electron.send }),
  contextBridge: { executeInMainWorld: electron.executeInMainWorld },
}));

interface ExtensionEvent {
  addListener(callback: (...args: unknown[]) => void, filter?: unknown): void;
  removeListener(callback: (...args: unknown[]) => void): void;
  hasListener(callback: (...args: unknown[]) => void): boolean;
  hasListeners(): boolean;
}

interface BooleanSetting {
  get(details: object, callback?: (result: unknown) => void): Promise<unknown> | undefined;
  set(details: object, callback?: () => void): Promise<void> | undefined;
  clear(details: object, callback?: () => void): Promise<void> | undefined;
  onChange: ExtensionEvent;
}

const origin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const popup = {
  contextType: "POPUP",
  contextId: "popup",
  documentId: "popup-document",
  documentOrigin: origin,
  documentUrl: `${origin}/popup.html`,
  frameId: 0,
  incognito: false,
  tabId: -1,
  windowId: 10,
};
const tab = {
  ...popup,
  contextType: "TAB",
  contextId: "tab",
  documentId: "tab-document",
  tabId: 24,
};
const background = {
  contextType: "BACKGROUND",
  contextId: "worker",
  frameId: -1,
  incognito: false,
  tabId: -1,
  windowId: -1,
};
const offscreen = {
  ...popup,
  contextType: "OFFSCREEN_DOCUMENT",
  contextId: "offscreen",
  documentId: "offscreen-document",
  windowId: -1,
};

const deliver = (name: string, ...args: unknown[]) =>
  ipc.emit(`opensteer-crx:event:${name}`, {}, ...args);

async function install({
  isolated = true,
  type = "renderer",
  location = origin,
  nativeStorageAreas = true,
  manifest = {},
  privacy = undefined as Record<string, unknown> | undefined,
} = {}) {
  const native = {
    runtime: {
      id: "extension-id",
      getManifest: () => manifest,
      getContexts: vi.fn(async (_filter?: unknown) => [background, offscreen, offscreen]),
      onInstalled: { addListener: vi.fn() },
    },
    ...(privacy ? { privacy } : {}),
    storage: { local: {}, ...(nativeStorageAreas ? { sync: {}, managed: {}, session: {} } : {}) },
    scripting: { executeScript: vi.fn() },
    tabs: { sendMessage: vi.fn() },
    alarms: {},
    idle: {},
    offscreen: { createDocument: vi.fn() },
  };
  const chrome = { ...native, runtime: { ...native.runtime }, tabs: { ...native.tabs } };
  vi.stubGlobal("chrome", chrome);
  vi.stubGlobal("location", new URL(location));
  vi.stubGlobal(
    "process",
    Object.assign(Object.create(process), { type, contextIsolated: isolated }),
  );
  await import("./chrome-extension-api-preload.js");
  return {
    native,
    chrome: chrome as unknown as {
      runtime: {
        getContexts(
          filter?: unknown,
          callback?: (result: unknown) => void,
        ): Promise<unknown[]> | undefined;
        lastError?: { message: string };
        onInstalled: ExtensionEvent;
      };
      webNavigation: {
        onBeforeNavigate: ExtensionEvent;
        onErrorOccurred: ExtensionEvent;
        onTabReplaced: ExtensionEvent;
      };
      privacy: { services: Record<string, BooleanSetting>; network?: unknown };
      notifications: { onButtonClicked: ExtensionEvent };
      storage: typeof native.storage;
      tabs: typeof native.tabs;
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  electron.invoke.mockReset().mockResolvedValue([popup, tab, popup]);
});
afterEach(() => {
  ipc.removeAllListeners();
  vi.unstubAllGlobals();
});

describe("extension API preload", () => {
  it("keeps the native APIs and never substitutes a storage area", async () => {
    const { native, chrome } = await install();
    expect(chrome.storage).toBe(native.storage);
    expect(chrome.tabs.sendMessage).toBe(native.tabs.sendMessage);
    expect(chrome.runtime).toHaveProperty("id", "extension-id");
  });

  it("keeps absent native storage bindings absent", async () => {
    const { chrome } = await install({ nativeStorageAreas: false });
    expect(chrome.storage).toEqual({ local: {} });
  });

  it("skips the entire bridge in offscreen and ordinary web frames", async () => {
    const { native, chrome } = await install({ isolated: false });
    expect(chrome.runtime.getContexts).toBe(native.runtime.getContexts);
    expect(chrome.runtime.onInstalled).toBe(native.runtime.onInstalled);
    expect(chrome.tabs).toEqual(native.tabs);
    expect(chrome.notifications).toBeUndefined();
    expect(electron.executeInMainWorld).not.toHaveBeenCalled();
    expect(electron.invoke).not.toHaveBeenCalled();
    expect(electron.send).not.toHaveBeenCalled();

    vi.resetModules();
    const web = await install({ location: "https://example.test/" });
    expect(web.chrome.notifications).toBeUndefined();
    expect(electron.executeInMainWorld).not.toHaveBeenCalled();
  });

  it("exposes notification buttons and only delivers committed install events", async () => {
    const { native, chrome } = await install({ isolated: false, type: "service-worker" });
    const installed = vi.fn();
    const clicked = vi.fn();
    chrome.runtime.onInstalled.addListener(installed);
    chrome.notifications.onButtonClicked.addListener(clicked);
    expect(native.runtime.onInstalled.addListener).not.toHaveBeenCalled();
    deliver("runtime.onInstalled", { reason: "install" });
    deliver("notifications.onButtonClicked", "notice", 1);
    expect(installed).toHaveBeenCalledExactlyOnceWith({ reason: "install" });
    expect(clicked).toHaveBeenCalledExactlyOnceWith("notice", 1);
  });

  it("merges and deduplicates native and hosted contexts without collapsing tabs at the same URL", async () => {
    const { native, chrome } = await install();
    await expect(chrome.runtime.getContexts()).resolves.toEqual([
      background,
      offscreen,
      popup,
      tab,
    ]);
    expect(native.runtime.getContexts).toHaveBeenCalledWith({});
    expect(electron.invoke).toHaveBeenCalledWith("opensteer-crx:call", "runtime.getContexts");
    native.runtime.getContexts.mockClear();
    await expect(chrome.runtime.getContexts({ contextTypes: ["POPUP", "TAB"] })).resolves.toEqual([
      popup,
      tab,
    ]);
    expect(native.runtime.getContexts).not.toHaveBeenCalled();
    await expect(
      chrome.runtime.getContexts({ documentIds: [offscreen.documentId] }),
    ).resolves.toEqual([offscreen]);
  });

  it.each([
    ["contextTypes", ["POPUP"]],
    ["contextIds", [popup.contextId]],
    ["documentIds", [popup.documentId]],
    ["documentOrigins", [origin]],
    ["documentUrls", [popup.documentUrl]],
    ["frameIds", [0]],
    ["incognito", false],
    ["tabIds", [-1]],
    ["windowIds", [10]],
  ])("enforces the %s context filter for Promise and callback callers", async (key, value) => {
    const { chrome } = await install();
    const filter = { contextTypes: ["POPUP"], [key]: value };
    const expected = [popup];
    await expect(chrome.runtime.getContexts(filter)).resolves.toEqual(expected);
    const callbackResult = new Promise((resolve) => {
      expect(chrome.runtime.getContexts(filter, resolve)).toBeUndefined();
    });
    await expect(callbackResult).resolves.toEqual(expected);
    await expect(
      chrome.runtime.getContexts({
        contextTypes: ["POPUP"],
        [key]: key === "incognito" ? true : [],
      }),
    ).resolves.toEqual([]);
  });

  it("reports callback errors through temporary runtime.lastError", async () => {
    const { chrome } = await install();
    const callback = vi.fn(() => chrome.runtime.lastError?.message);
    void chrome.runtime.getContexts({ frameIds: 0 }, callback);
    await vi.waitFor(() => expect(callback.mock.results[0]?.value).toMatch(/frameIds/u));
    expect(chrome.runtime.lastError).toBeUndefined();
  });
});

describe.each([
  { type: "renderer", isolated: true },
  { type: "service-worker", isolated: false },
])("extension settings and navigation in $type", (context) => {
  const manifest = { permissions: ["privacy"] };

  it("subscribes to tab replacements without compiling or applying a URL filter", async () => {
    const { chrome } = await install(context);
    const event = chrome.webNavigation.onTabReplaced;
    const listener = vi.fn();
    event.addListener(listener, { url: "not a URL filter" });
    expect(event.hasListener(listener)).toBe(true);
    const details = { tabId: 2, replacedTabId: 1, timeStamp: 123 };
    deliver("webNavigation.onTabReplaced", details);
    event.removeListener(listener);
    deliver("webNavigation.onTabReplaced", details);
    expect(listener).toHaveBeenCalledExactlyOnceWith(details);
  });

  it("requires privacy in the required permissions", async () => {
    const { chrome } = await install({
      ...context,
      manifest: { permissions: ["tabs"], optional_permissions: ["privacy"] },
    });
    expect(chrome.privacy).toBeUndefined();
  });

  it("keeps native services and sibling namespaces intact", async () => {
    const privacy = Object.freeze({ services: { native: true }, network: {} });
    const { chrome } = await install({ ...context, manifest, privacy });
    expect(chrome.privacy).toBe(privacy);
    expect(chrome.privacy.services).toBe(privacy.services);
  });

  it("preserves native getters when adding missing services", async () => {
    const network = {};
    const privacy = Object.freeze(Object.defineProperty({}, "network", { get: () => network }));
    const { chrome } = await install({ ...context, manifest, privacy });
    expect(chrome.privacy.network).toBe(network);
    expect(chrome.privacy.services).toBeDefined();
  });

  it("exposes read-only boolean services with callback and Promise support", async () => {
    const { chrome } = await install({ ...context, manifest });
    const { services } = chrome.privacy;
    expect(Object.keys(services).sort()).toEqual([
      "alternateErrorPagesEnabled",
      "autofillAddressEnabled",
      "autofillCreditCardEnabled",
      "autofillEnabled",
      "passwordSavingEnabled",
      "safeBrowsingEnabled",
      "safeBrowsingExtendedReportingEnabled",
      "searchSuggestEnabled",
      "spellingServiceEnabled",
      "translationServiceEnabled",
    ]);
    const expected = { value: false, levelOfControl: "not_controllable" };
    for (const setting of Object.values(services)) {
      const listener = vi.fn();
      setting.onChange.addListener(listener);
      expect(setting.onChange.hasListener(listener)).toBe(true);
      await expect(setting.get({})).resolves.toEqual(expected);
      await expect(
        new Promise((resolve) => {
          expect(setting.get({}, resolve)).toBeUndefined();
        }),
      ).resolves.toEqual(expected);
      for (const method of ["set", "clear"] as const) {
        const details = method === "set" ? { value: true } : {};
        await expect(setting[method](details)).rejects.toThrow(/not controllable/);
        const message = await new Promise((resolve) => {
          expect(
            setting[method](details, () => resolve(chrome.runtime.lastError?.message)),
          ).toBeUndefined();
        });
        expect(message).toMatch(/not controllable/);
        expect(chrome.runtime.lastError).toBeUndefined();
      }
      setting.onChange.removeListener(listener);
      expect(setting.onChange.hasListeners()).toBe(false);
      expect(listener).not.toHaveBeenCalled();
    }
    expect(electron.invoke).not.toHaveBeenCalled();
  });
});

describe("webNavigation event URL filters", () => {
  const url = "https://user:secret@www.example.test:443/a/b?x=1&y=2#fragment";
  it.each([
    ["hostEquals", "www.example.test"],
    ["hostContains", ".www."],
    ["hostPrefix", "www."],
    ["hostSuffix", "example.test"],
    ["pathEquals", "/a/b"],
    ["pathContains", "a/"],
    ["pathPrefix", "/a"],
    ["pathSuffix", "/b"],
    ["queryEquals", "x=1&y=2"],
    ["queryContains", "1&y"],
    ["queryPrefix", "x=1"],
    ["querySuffix", "y=2"],
    ["urlEquals", "https://www.example.test/a/b?x=1&y=2"],
    ["urlContains", "test/a/b"],
    ["urlPrefix", "https://www."],
    ["urlSuffix", "y=2"],
    ["urlMatches", "^https://www\\.example\\.test/a/b\\?x="],
    ["urlMatches", "^https?://www\\.example\\.test/"],
    ["originAndPathMatches", "^https://www\\.example\\.test/a/b$"],
    ["schemes", ["https"]],
    ["ports", [80, [442, 444]]],
  ])("matches %s against a canonicalized navigation URL", async (field, value) => {
    const { chrome } = await install();
    const callback = vi.fn();
    chrome.webNavigation.onErrorOccurred.addListener(callback, { url: [{ [field]: value }] });
    deliver("webNavigation.onErrorOccurred", { url });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ url });
  });

  it.each([
    null,
    { url: "https://example.test" },
    { url: Array.from({ length: 33 }, () => ({})) },
    { url: [null] },
    { url: [{ hostStartsWith: "example.test" }] },
    { url: [{ pathPrefix: 1 }] },
    { url: [{ pathPrefix: "x".repeat(2_049) }] },
    { url: [{ schemes: [false] }] },
    { url: [{ ports: [[90, 80]] }] },
    { url: [{ ports: [65_536] }] },
    { url: [{ urlMatches: 42 }] },
    { url: [{ urlMatches: "x".repeat(257) }] },
    { url: [{ originAndPathMatches: "[" }] },
  ])("rejects invalid filter %j before subscribing", async (filter) => {
    const { chrome } = await install();
    const event = chrome.webNavigation.onBeforeNavigate;
    const listener = vi.fn();
    expect(() => event.addListener(listener, filter)).toThrow(TypeError);
    expect(event.hasListener(listener)).toBe(false);
    expect(electron.send).not.toHaveBeenCalled();
  });

  it("rejects regexes with unbounded backtracking and handles a long near match", async () => {
    const { chrome } = await install();
    const event = chrome.webNavigation.onBeforeNavigate;
    const listener = vi.fn();
    expect(() =>
      event.addListener(listener, { url: [{ urlMatches: "^https://example\\.test/(a+)+$" }] }),
    ).toThrow(TypeError);
    expect(() =>
      event.addListener(listener, {
        url: [{ originAndPathMatches: "^https://example\\.test/a*a+$" }],
      }),
    ).toThrow(TypeError);
    event.addListener(listener, { url: [{ urlMatches: "^https://example\\.test/a+z$" }] });
    deliver("webNavigation.onBeforeNavigate", {
      url: `https://example.test/${"a".repeat(8_000)}b`,
    });
    expect(listener).not.toHaveBeenCalled();
    deliver("webNavigation.onBeforeNavigate", { url: "https://example.test/az" });
    expect(listener).toHaveBeenCalledOnce();
  });

  it("ands conditions, ors rules, and applies the filter per callback", async () => {
    const { chrome } = await install();
    const event = chrome.webNavigation.onBeforeNavigate;
    const filtered = vi.fn();
    const unfiltered = vi.fn();
    event.addListener(filtered, {
      url: [
        { hostEquals: "www.example.test", ports: [80] },
        { pathEquals: "/other", schemes: ["http"] },
      ],
    });
    event.addListener(unfiltered);
    event.addListener(filtered);
    expect(event.hasListener(filtered)).toBe(true);
    deliver("webNavigation.onBeforeNavigate", { url });
    deliver("webNavigation.onBeforeNavigate", { url: "https://example.test/other" });
    deliver("webNavigation.onBeforeNavigate", { url: "http://example.test/other" });
    expect(filtered).toHaveBeenCalledExactlyOnceWith({ url: "http://example.test/other" });
    expect(unfiltered).toHaveBeenCalledTimes(3);
    event.removeListener(filtered);
    event.removeListener(unfiltered);
    expect(event.hasListeners()).toBe(false);
    expect(electron.send).toHaveBeenCalledWith(
      "opensteer-crx:unlisten",
      "webNavigation.onBeforeNavigate",
    );
  });
});
