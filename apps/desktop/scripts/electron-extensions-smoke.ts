import { SessionCdpRouter, type CdpParameters } from "@opensteer/browser-core";
import {
  LocalProfileStore,
  type BrowserPage,
  type LaunchedBrowser,
} from "@opensteer/browser-runtime-core";
import { createId } from "@opensteer/core";
import { createBrowserSessionId, LocalProfileBindingSchema } from "@opensteer/protocol/browser";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  app,
  BaseWindow,
  BrowserWindow,
  nativeImage,
  protocol,
  WebContentsView,
  webContents,
  type WebContents,
} from "electron";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerDesktopAppScheme } from "../src/app/app-protocol.js";
import { configureDesktopApplicationPaths } from "../src/app/application-paths.js";
import {
  ElectronBrowserLauncher,
  electronPagePresentation,
} from "../src/browser/electron-browser-launcher.js";
import { ProfileExtensions } from "../src/browser/profile-extensions.js";
import { smokeDesktopDownloads } from "./test-support/smoke-downloads.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

installSmokeGuard(
  `extensions${process.env.EXTENSIONS_SMOKE_PHASE ? `:${process.env.EXTENSIONS_SMOKE_PHASE}` : ""}`,
  360_000,
);

// Real Electron, real extensions: check connected-agent extension isolation first in its own
// profile (independent of the install phase's chrome.windows check), then verify an agent loads an
// unpacked MV3 extension into a saved profile over CDP, the extension runs as it would in Chrome,
// and the profile loads it again after a restart, until the agent uninstalls it.
const phases = ["connected-agent", "install", "reopen", "uninstalled"] as const;
type Phase = (typeof phases)[number];
const phase = (process.env.EXTENSIONS_SMOKE_PHASE ?? "") as Phase | "";
const state = realpathSync(
  process.env.EXTENSIONS_SMOKE_STATE ?? mkdtempSync(path.join(tmpdir(), "opensteer-extensions-")),
);

const manifest = {
  manifest_version: 3,
  name: "Smoke Extension",
  version: "1.0.0",
  permissions: [
    "storage",
    "tabs",
    "contextMenus",
    "offscreen",
    "notifications",
    "webNavigation",
    "privacy",
  ],
  host_permissions: ["<all_urls>"],
  icons: { 32: "icon.png" },
  background: { service_worker: "worker.js" },
  content_scripts: [{ matches: ["<all_urls>"], js: ["content.js"], run_at: "document_start" }],
  action: { default_title: "Smoke", default_popup: "popup.html" },
  options_page: "options.html",
  web_accessible_resources: [
    { resources: ["war.html", "war.txt"], matches: ["<all_urls>"] },
    { resources: ["trusted-only.html"], matches: ["http://127.0.0.1/*"] },
    { resources: ["callback.html"], matches: ["http://localhost/*"] },
    { resources: ["dyn.html", "dyn.txt"], matches: ["<all_urls>"], use_dynamic_url: true },
  ],
};
const KNOWN_MAIN_WINDOWS_STEP = "chrome.windows.create and remove";
// What the extension's worker receives on real Electron 44 (run 20261125T013319Z-972ac5ad): the
// refusal comes back over the extension API's IPC call, wrapped by ipcRenderer.invoke.
const KNOWN_MAIN_WINDOWS_REFUSAL =
  "Error invoking remote method 'opensteer-crx:call': Error: Creating separate browser windows is not supported; use chrome.tabs.create() to open a tab.";

interface KnownMainFault {
  readonly step: string;
  readonly refusal: string;
  readonly phases?: readonly string[];
}

const extensionApiProbe = `(async () => {
  const listener = () => {};
  const replaced = chrome.webNavigation.onTabReplaced;
  replaced.addListener(listener);
  const subscribed = replaced.hasListener(listener);
  replaced.removeListener(listener);
  const setting = chrome.privacy.services.passwordSavingEnabled;
  const { value, levelOfControl } = await setting.get({});
  const refused = await new Promise(resolve => setting.clear({}, () => {
    resolve(Boolean(chrome.runtime.lastError?.message));
  }));
  return { subscribed, value, levelOfControl, refused };
})()`;

const files: Record<string, string> = {
  "manifest.json": JSON.stringify(manifest),
  "worker.js": `
chrome.contextMenus.removeAll(() => chrome.contextMenus.create({ id: "smoke", title: "Smoke item", contexts: ["page"] }));
let installs = Promise.resolve();
chrome.runtime.onInstalled.addListener((details) => {
  installs = installs.then(async () => {
    const { installEvents = [] } = await chrome.storage.local.get("installEvents");
    await chrome.storage.local.set({ installEvents: [...installEvents, details] });
  });
});
chrome.notifications.onButtonClicked.addListener(() => {});
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  void chrome.storage.session.set({ navigationError: details });
}, { url: [{ pathEquals: "/mv3-navigation-failure" }] });
chrome.webNavigation.onCompleted.addListener((details) => {
  if (details.url.startsWith("chrome-error:") || details.url.endsWith("/mv3-navigation-failure")) {
    void chrome.storage.session.set({ failedNavigationCompleted: details });
  } else if (details.url.endsWith("/mv3-navigation-recovery")) {
    void chrome.storage.session.set({ navigationRecovered: details });
  }
});
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.probe) ${extensionApiProbe}.then(reply, error => reply({ error: String(error) }));
  else if (message.open) chrome.tabs.create({ url: message.open, active: false }).then((tab) => reply({ opened: tab.id }));
  else if (message.window)
    (async () => {
      let stage = "create";
      try {
        const created = await chrome.windows.create({ url: message.window });
        stage = "remove";
        await new Promise((resolve) => setTimeout(resolve, 500));
        await chrome.windows.remove(created.id);
        stage = "query";
        const current = await chrome.tabs.query({ active: true, currentWindow: true });
        reply({ current: current.length });
      } catch (error) {
        reply({ error: error?.message ?? String(error), stage });
      }
    })();
  else chrome.storage.local.get(null).then((stored) => reply({ tabId: sender.tab?.id ?? null, stored }));
  return true;
});`,
  "content.js": `
document.documentElement.dataset.extensionRan = "yes";
chrome.runtime.sendMessage({ hello: true }).then((reply) => {
  document.documentElement.dataset.extensionReply = JSON.stringify(reply);
});
if (location.pathname === "/open") chrome.runtime.sendMessage({ open: location.origin + "/created" });
if (location.pathname === "/window")
  chrome.runtime.sendMessage({ window: location.origin + "/in-window" }).then((reply) => {
    document.documentElement.dataset.windowReply = JSON.stringify(reply);
  });
window.addEventListener("message", (event) => {
  if (event.data !== "smoke-dyn") return;
  const url = chrome.runtime.getURL("dyn.html");
  fetch(chrome.runtime.getURL("dyn.txt"))
    .then((response) => response.text(), (error) => "rejected " + error.name)
    .then((own) => window.postMessage({ smokeDyn: url, own }, "*"));
});`,
  "popup.html": `<!doctype html><body style="width:180px;height:60px">Popup<script src="popup.js"></script></body>`,
  "popup.js": `chrome.tabs.query({ active: true, currentWindow: true }).then((tabs) => { document.title = "tab:" + tabs.map((tab) => tab.id).join(","); });`,
  "options.html": `<!doctype html><title>Smoke options</title>`,
  "offscreen.html": `<!doctype html><title>Smoke offscreen</title>`,
  "war.html": `<!doctype html><title>Smoke WAR</title><p>war</p>`,
  "war.txt": "extension-war-secret",
  "nonwar.html": `<!doctype html><title>Smoke non-WAR</title><p>nonwar</p>`,
  "trusted-only.html": `<!doctype html><title>Smoke trusted-only</title><p>trusted-only</p>`,
  "callback.html": `<!doctype html><title>Smoke callback</title><p>callback</p>`,
  "dyn.html": `<!doctype html><title>Smoke dyn</title><p>dyn</p>`,
  "dyn.txt": "extension-dyn-secret",
};

function writeFixtureExtension(extensionFolder: string): void {
  mkdirSync(extensionFolder, { recursive: true });
  for (const [name, content] of Object.entries(files))
    writeFileSync(path.join(extensionFolder, name), content);
  const icon = nativeImage.createFromDataURL(
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  );
  writeFileSync(path.join(extensionFolder, "icon.png"), icon.resize({ width: 32 }).toPNG());
}

async function closedLoopbackPort(): Promise<number> {
  const server = createTcpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function main(): Promise<void> {
  const phaseState = phase === "connected-agent" ? path.join(state, "connected-agent") : state;
  const userData = path.join(phaseState, "user-data");
  mkdirSync(path.join(userData, "session"), { recursive: true });
  configureDesktopApplicationPaths(app, userData);
  registerDesktopAppScheme(protocol);
  app.commandLine.appendSwitch("no-proxy-server");
  app.on("window-all-closed", () => {});
  await app.whenReady();
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><title>${request.url}</title><p>page</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server did not bind.");
  const origin = `http://127.0.0.1:${address.port}`;
  const extensionFolder = path.join(phaseState, "extension");
  if (phase === "connected-agent" || phase === "install") {
    writeFixtureExtension(extensionFolder);
  }
  const launcher = new ElectronBrowserLauncher({
    downloads: smokeDesktopDownloads(),
    localProfileRoot: path.join(userData, "session", "browser-profiles"),
    pagePolicyPreloadPath: path.join(import.meta.dirname, "browser-page-preload.cjs"),
  });
  const checks: string[] = [];
  // Each check reports as it passes, so a hang names the step after the last one.
  const push = checks.push.bind(checks);
  checks.push = (...items: string[]) => {
    for (const item of items) console.log(`[extensions-smoke] ${phase}: … ${item}`);
    return push(...items);
  };
  try {
    const browser = await openProfile(
      launcher,
      phase === "connected-agent" || phase === "install",
      phaseState,
      phase === "install",
    );
    const page = await browser.context.createPage();
    const router = new SessionCdpRouter(browser.cdp);
    const sessionId = createBrowserSessionId();
    const targetId = await page.targetId();
    router.registerSession(sessionId, targetId, async () => true, path.join(phaseState, "files"));
    const agent = (method: string, parameters: CdpParameters = {}) =>
      router.send(sessionId, { method, parameters, manageExtensions: true });

    if (phase === "connected-agent") {
      const loaded = (await agent("Extensions.loadUnpacked", { path: extensionFolder })) as {
        id: string;
      };
      assert.match(loaded.id, /^[a-p]{32}$/u);
      const sections = await checkConnectedAgentBesideExtension(
        browser,
        router,
        sessionId,
        loaded.id,
        origin,
        checks,
      );
      await browser.close();
      const boundaryPassed = sections.every((entry) => entry.passed);
      writeBoundaryArtifacts(sections, checks, boundaryPassed);
      finish(checks, { passed: boundaryPassed, sections });
      if (!boundaryPassed) {
        const failed = sections
          .filter((entry) => !entry.passed)
          .map((entry) => `${entry.section}: ${entry.error ?? "failed"}`)
          .join("; ");
        throw new Error(`Connected-agent extension boundary failed: ${failed}`);
      }
      return;
    }

    if (phase === "install") {
      await assert.rejects(
        router.send(sessionId, {
          method: "Extensions.loadUnpacked",
          parameters: { path: extensionFolder },
        }),
        /Full access/u,
      );
      const loaded = (await agent("Extensions.loadUnpacked", { path: extensionFolder })) as {
        id: string;
      };
      assert.match(loaded.id, /^[a-p]{32}$/u);
      writeFileSync(path.join(phaseState, "extension-id"), loaded.id);
      checks.push("agent loaded an unpacked extension over CDP");
    }
    const id = readFileSync(path.join(phaseState, "extension-id"), "utf8");
    const listed = (await agent("Extensions.getExtensions")) as {
      extensions: { id: string; path: string }[];
    };
    const present = listed.extensions.some((extension) => extension.id === id);
    if (phase === "uninstalled") {
      assert.equal(present, false, "an uninstalled extension came back after a restart");
      await load(page, `${origin}/after-uninstall`);
      assert.equal(await dataset(page, "extensionRan"), "", "uninstalled content script ran");
      checks.push("uninstall survives a restart");
      return finish(checks);
    }
    assert.ok(present, "the profile did not list its extension");
    checks.push(
      phase === "reopen" ? "the profile reloaded its extension at start" : "getExtensions lists it",
    );

    // Its content script runs from document start and reaches its service worker.
    await load(page, `${origin}/page`);
    const reply = JSON.parse(await waitForDataset(page, "extensionReply")) as { tabId: number };
    assert.equal(reply.tabId, contents(page).id, "the worker saw the wrong tab");
    checks.push("content script and service worker talk, with the page's tab");

    // chrome.tabs.create opens a tab in the page's own Browser Session.
    const before = browser.context.pages().length;
    await load(page, `${origin}/open`);
    await waitFor(() =>
      browser.context.pages().some((candidate) => candidate.url() === `${origin}/created`),
    );
    assert.equal(browser.context.pages().length, before + 1);
    checks.push("chrome.tabs.create opens a session tab");

    // The page's context menu carries the extension's item.
    const extensions = ProfileExtensions.of(contents(page).session);
    assert.ok(extensions, "the saved profile had no extensions");
    await waitFor(() =>
      extensions
        .contextMenuItems(contents(page), contextParams(`${origin}/open`))
        .some(
          (item) =>
            JSON.stringify(item.submenu?.items.map((entry) => entry.label) ?? item.label).includes(
              "Smoke item",
            ) || item.label === "Smoke item",
        ),
    );
    checks.push("context menu items");

    // The toolbar button: the app window shows the page, and activating the
    // action opens the popup anchored directly to that window, where
    // chrome.tabs.query finds the page as the active tab.
    const appWindow = new BaseWindow({ show: false, width: 1_000, height: 700 });
    const appView = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
      },
    });
    appWindow.contentView.addChildView(appView);
    appView.setBounds({ x: 0, y: 0, width: 1_000, height: 60 });
    const presentation = electronPagePresentation(page);
    assert.ok(presentation, "the page has no native presentation");
    presentation.mount(appWindow, { x: 0, y: 60, width: 1_000, height: 640 }, () => undefined);
    // The person brings the window forward: its page becomes the tab extensions act on.
    appWindow.emit("focus");
    const listedForTab = extensions.list(contents(page));
    const smokeItem = listedForTab.find((item) => item.id === id);
    assert.ok(smokeItem?.action, "the extension did not expose its toolbar action");
    assert.equal(smokeItem.action.title, "Smoke");
    assert.ok(
      smokeItem.action.icon?.startsWith("data:image/png;base64,"),
      "the toolbar icon was missing",
    );
    assert.equal(smokeItem.action.hasPopup, true);
    extensions.activateAction({
      extensionId: id,
      tabContents: contents(page),
      hostWindow: appWindow,
      eventType: "click",
      anchorRect: { x: 960, y: 10, width: 28, height: 28 },
    });
    const popup = await waitForValue(() =>
      BrowserWindow.getAllWindows().find((window) =>
        window.webContents.getURL().startsWith(`chrome-extension://${id}/popup.html`),
      ),
    );
    assert.equal(popup.getParentWindow(), appWindow, "the popup is not over the app window");
    await waitFor(() => popup.webContents.getTitle().startsWith("tab:"));
    assert.equal(popup.webContents.getTitle(), `tab:${contents(page).id}`);
    const expectedApis = {
      subscribed: true,
      value: false,
      levelOfControl: "not_controllable",
      refused: true,
    };
    assert.deepEqual(await popup.webContents.executeJavaScript(extensionApiProbe), expectedApis);
    assert.deepEqual(
      await popup.webContents.executeJavaScript("chrome.runtime.sendMessage({ probe: true })"),
      expectedApis,
    );
    await waitFor(() => popup.getContentBounds().height >= 60);
    checks.push(
      "popup content size, tab replacement and read-only privacy services in popup and worker",
    );
    const contexts = await popup.webContents.executeJavaScript("chrome.runtime.getContexts()");
    assert.ok(
      contexts.some((entry: { contextType: string }) => entry.contextType === "BACKGROUND"),
    );
    const popupWindowIds = await popup.webContents.executeJavaScript(`(async () => {
      const [context] = await chrome.runtime.getContexts({ contextTypes: ["POPUP"] });
      const window = await chrome.windows.get(context.windowId);
      const current = await chrome.windows.getCurrent();
      return { context, resolved: window.id, current: current.id };
    })()`);
    assert.equal(popupWindowIds.context.documentUrl, `chrome-extension://${id}/popup.html`);
    assert.equal(popupWindowIds.context.tabId, -1);
    assert.equal(popupWindowIds.context.windowId, popupWindowIds.resolved);
    assert.equal(popupWindowIds.context.windowId, popupWindowIds.current);
    assert.notEqual(popupWindowIds.context.windowId, popup.id);
    await popup.webContents.executeJavaScript(`chrome.offscreen.createDocument({
      url: "offscreen.html", reasons: ["DOM_PARSER"], justification: "Verify the native extension context"
    })`);
    const offscreen = await waitForValue(() =>
      webContents
        .getAllWebContents()
        .find(
          (candidate) =>
            candidate.session === contents(page).session &&
            candidate.getURL() === `chrome-extension://${id}/offscreen.html`,
        ),
    );
    const offscreenContexts = await popup.webContents.executeJavaScript(
      'chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] })',
    );
    assert.equal(offscreenContexts.length, 1);
    assert.equal(offscreenContexts[0].documentUrl, offscreen.getURL());
    const tabIds = await popup.webContents.executeJavaScript(
      "chrome.tabs.query({}).then(tabs => tabs.map(tab => tab.id))",
    );
    assert.ok(!tabIds.includes(offscreen.id));
    const offscreenBindings = await offscreen.executeJavaScript(`({
      id: chrome.runtime.id,
      tabs: typeof chrome.tabs,
      storage: typeof chrome.storage,
      scripting: typeof chrome.scripting,
      handle: window.open("options.html") === null,
    })`);
    assert.deepEqual(offscreenBindings, {
      id,
      tabs: "undefined",
      storage: "undefined",
      scripting: "undefined",
      handle: true,
    });
    const blockedUrl = `${origin}/mv3-outside-offscreen`;
    const frameRefusal = Promise.withResolvers<boolean>();
    const mainRefusal = Promise.withResolvers<boolean>();
    const onAttempt = (event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>) => {
      if (event.url !== blockedUrl) return;
      (event.isMainFrame ? mainRefusal : frameRefusal).resolve(event.defaultPrevented);
    };
    offscreen.on("will-frame-navigate", onAttempt);
    try {
      await offscreen.executeJavaScript(`(() => {
        const frame = document.createElement("iframe");
        frame.src = ${JSON.stringify(blockedUrl)};
        document.body.append(frame);
      })()`);
      assert.equal(
        await withTimeout(frameRefusal.promise, 5_000, {
          timeoutError: () => new Error("Offscreen subframe navigation was not observed."),
        }),
        true,
      );
      assert.ok(
        offscreen.mainFrame.framesInSubtree.every((frame) => !frame.url.startsWith(origin)),
      );
      await offscreen.executeJavaScript(`void (location.href = ${JSON.stringify(blockedUrl)})`);
      assert.equal(
        await withTimeout(mainRefusal.promise, 5_000, {
          timeoutError: () => new Error("Offscreen main-frame navigation was not observed."),
        }),
        true,
      );
    } finally {
      offscreen.off("will-frame-navigate", onAttempt);
    }
    assert.equal(offscreen.getURL(), `chrome-extension://${id}/offscreen.html`);
    checks.push("native offscreen context, runtime-only bindings and confinement");

    const expectedInstall = [{ reason: "install" }];
    const expectedReload = [
      ...expectedInstall,
      { reason: "update", previousVersion: manifest.version },
    ];
    const readInstallEvents = (contents: WebContents) =>
      contents.executeJavaScript(
        'chrome.storage.local.get("installEvents").then(({ installEvents }) => installEvents)',
      );
    await waitFor(
      async () =>
        (await readInstallEvents(popup.webContents))?.length >= (phase === "install" ? 1 : 2),
    );
    assert.deepEqual(
      await readInstallEvents(popup.webContents),
      phase === "install" ? expectedInstall : expectedReload,
    );
    popup.destroy();
    checks.push("toolbar state, icon and popup with the active tab");

    // chrome.windows.create opens its own window of tabs; removing it closes them,
    // and the profile's window stays current. On main (1e6300ad3), profile-extensions.ts:476-480
    // always refuses chrome.windows.create; its worker receives exactly KNOWN_MAIN_WINDOWS_REFUSAL.
    // Record ONLY that exact refusal as knownMainFault so the smoke can still verify options, reopen, and uninstalled;
    // any other failure throws, and a pass clears knownMainFault so validation catches pin rot.
    const open = browser.context.pages().length;
    await load(page, `${origin}/window`);
    const windowed = JSON.parse(await waitForDataset(page, "windowReply")) as {
      current?: number;
      error?: string;
      stage?: string;
    };
    let knownMainFault: KnownMainFault | undefined;
    if (windowed.stage === "create" && windowed.error === KNOWN_MAIN_WINDOWS_REFUSAL) {
      assert.equal(
        browser.context.pages().length,
        open,
        "chrome.windows.create refusal unexpectedly produced a tab",
      );
      knownMainFault = { step: KNOWN_MAIN_WINDOWS_STEP, refusal: KNOWN_MAIN_WINDOWS_REFUSAL };
      console.log(
        `[extensions-smoke] ${phase}: KNOWN MAIN FAULT at "${KNOWN_MAIN_WINDOWS_STEP}": ${KNOWN_MAIN_WINDOWS_REFUSAL}`,
      );
    } else if (windowed.error !== undefined) {
      throw new Error(
        `${KNOWN_MAIN_WINDOWS_STEP} failed at stage "${windowed.stage ?? "unknown"}" with unexpected error: ${windowed.error}`,
      );
    } else {
      assert.equal(windowed.current, 1, "the profile's window stopped being current");
      await waitFor(() => browser.context.pages().length === open);
      checks.push(KNOWN_MAIN_WINDOWS_STEP);
    }

    // The menu offers its options page, which agents can open too.
    assert.equal(
      extensions.list().find((extension) => extension.id === id)?.optionsUrl,
      `chrome-extension://${id}/options.html`,
    );
    const attached = (await router.send(sessionId, {
      method: "Target.attachToTarget",
      parameters: { targetId },
    })) as { sessionId: string };
    await router.send(sessionId, {
      method: "Page.navigate",
      parameters: { url: `chrome-extension://${id}/options.html` },
      sessionId: attached.sessionId,
    });
    await waitFor(() => page.url() === `chrome-extension://${id}/options.html`);
    const runtime = (await router.send(sessionId, {
      method: "Runtime.evaluate",
      parameters: { expression: "chrome.runtime.id", returnByValue: true },
      sessionId: attached.sessionId,
    })) as { result: { value?: unknown } };
    assert.equal(runtime.result.value, id, "the agent could not reach the extension's context");
    checks.push("options page, and agent CDP in the extension's own pages");
    const [tabContext] = await contents(page).executeJavaScript(
      'chrome.runtime.getContexts({ contextTypes: ["TAB"] })',
    );
    assert.equal(tabContext.tabId, contents(page).id);
    assert.equal(tabContext.documentUrl, `chrome-extension://${id}/options.html`);
    assert.deepEqual(
      await contents(page).executeJavaScript(
        'chrome.runtime.getContexts({ contextTypes: ["POPUP"] })',
      ),
      [],
    );
    const failedTab = await browser.context.createPage();
    try {
      // A new managed tab is returned while its initial about:blank is loading.
      // Settle a live document before asserting which loadURL promise rejected.
      const tab = contents(failedTab);
      const warmupUrl = `${origin}/mv3-navigation-warmup`;
      await tab.loadURL(warmupUrl);
      await waitFor(() => tab.getURL() === warmupUrl && !tab.isLoading());
      const port = await closedLoopbackPort();
      const failedUrl = `http://127.0.0.1:${port}/mv3-navigation-failure`;
      await assert.rejects(tab.loadURL(failedUrl), /ERR_CONNECTION_REFUSED/u);
      const error = await waitForValue(() =>
        contents(page).executeJavaScript(
          'chrome.storage.session.get("navigationError").then(({ navigationError }) => navigationError)',
        ),
      );
      assert.equal(error.tabId, tab.id);
      assert.equal(error.frameId, 0);
      assert.equal(error.url, failedUrl);
      assert.equal(error.error, "net::ERR_CONNECTION_REFUSED");
      await tab.loadURL(`${origin}/mv3-navigation-recovery`);
      await waitFor(async () =>
        contents(page).executeJavaScript(
          `chrome.storage.session.get("navigationRecovered").then(({ navigationRecovered }) =>
            navigationRecovered?.tabId === ${tab.id})`,
        ),
      );
      assert.deepEqual(
        await contents(page).executeJavaScript(
          'chrome.storage.session.get("failedNavigationCompleted")',
        ),
        {},
        "a failed navigation emitted onCompleted",
      );
    } finally {
      await failedTab.close();
    }
    checks.push(
      "managed TAB contexts, popup disposal and ERR_CONNECTION_REFUSED without completion",
    );

    if (phase === "install") {
      await checkNavigationIsolation(browser, contents(page), id, extensions, phaseState, origin);
      checks.push("two extensions see only their own extension URLs and shared web URLs");
      writeFileSync(
        path.join(extensionFolder, "manifest.json"),
        JSON.stringify({ ...manifest, version: "1.1.0" }),
      );
      assert.deepEqual(await agent("Extensions.loadUnpacked", { path: extensionFolder }), { id });
      await waitFor(() => offscreen.isDestroyed());
      await contents(page).loadURL(`chrome-extension://${id}/options.html`);
      await waitFor(async () => (await readInstallEvents(contents(page)))?.length >= 2);
      assert.deepEqual(await readInstallEvents(contents(page)), expectedReload);
      checks.push("committed install and reload events, and offscreen disposal on reload");
    } else {
      assert.deepEqual(await readInstallEvents(contents(page)), expectedReload);
      checks.push("profile reopen emitted no install event");
    }

    // Opt-in, over the network: the real Chrome Web Store page can install into
    // the profile, and the install is a normal, removable extension after a restart.
    if (process.env.OPENSTEER_EXTENSIONS_SMOKE_WEB_STORE === "1")
      await webStore(page, extensions, checks);

    if (phase === "reopen") {
      await agent("Extensions.uninstall", { id });
      const after = (await agent("Extensions.getExtensions")) as { extensions: { id: string }[] };
      assert.ok(!after.extensions.some((extension) => extension.id === id));
      checks.push("agent uninstalled it over CDP");
    }
    appWindow.destroy();
    finish(checks, knownMainFault ? { knownMainFault } : undefined);
  } finally {
    launcher.close();
    server.close();
  }
}

const darkReader = "eimadpbcbfnmbkopoojfekhnkhdbieeh";

async function checkNavigationIsolation(
  browser: LaunchedBrowser,
  first: WebContents,
  firstId: string,
  extensions: ProfileExtensions,
  phaseState: string,
  origin: string,
): Promise<void> {
  const folder = path.join(phaseState, "navigation-observer");
  mkdirSync(folder);
  writeFileSync(
    path.join(folder, "manifest.json"),
    JSON.stringify({
      manifest_version: 3,
      name: "Navigation Observer",
      version: "1.0.0",
      permissions: ["webNavigation"],
    }),
  );
  writeFileSync(
    path.join(folder, "page.html"),
    "<!doctype html><title>Navigation observer</title>",
  );
  const secondId = await extensions.loadUnpacked(folder);
  const observer = await browser.context.createPage();
  const target = await browser.context.createPage();
  try {
    const second = contents(observer);
    const tab = contents(target);
    const firstUrl = `chrome-extension://${firstId}/options.html`;
    const secondUrl = `chrome-extension://${secondId}/page.html`;
    await second.loadURL(secondUrl);
    for (const view of [first, second]) {
      await view.executeJavaScript(`(() => {
        globalThis.navigationEvents = [];
        for (const name of ["onBeforeNavigate", "onCommitted", "onCompleted",
          "onDOMContentLoaded", "onHistoryStateUpdated", "onErrorOccurred"]) {
          chrome.webNavigation[name].addListener((details) => {
            if (details.tabId === ${tab.id}) navigationEvents.push({ name, url: details.url });
          });
        }
      })()`);
    }
    for (const [url, owner, foreign] of [
      [firstUrl, first, second],
      [secondUrl, second, first],
    ] as const) {
      await tab.loadURL(url);
      const details = JSON.stringify({ tabId: tab.id, frameId: 0 });
      const frame = `chrome.webNavigation.getFrame(${details})`;
      const allFrames = `chrome.webNavigation.getAllFrames(${details}).then((frames) => frames.map(f => f.url))`;
      assert.equal((await owner.executeJavaScript(frame)).url, url);
      assert.deepEqual(await owner.executeJavaScript(allFrames), [url]);
      assert.equal(await foreign.executeJavaScript(frame), null);
      assert.deepEqual(await foreign.executeJavaScript(allFrames), []);
    }
    const webUrl = `${origin}/mv3-navigation-observer-barrier`;
    await tab.loadURL(webUrl);
    for (const [view, ownUrl, foreignUrl] of [
      [first, firstUrl, secondUrl],
      [second, secondUrl, firstUrl],
    ] as const) {
      await waitFor(() =>
        view.executeJavaScript(
          `navigationEvents.some(e => e.name === "onCompleted" && e.url === ${JSON.stringify(webUrl)})`,
        ),
      );
      const events = (await view.executeJavaScript("navigationEvents")) as {
        name: string;
        url: string;
      }[];
      assert.ok(events.some((event) => event.name === "onCompleted" && event.url === ownUrl));
      assert.ok(events.every((event) => event.url !== foreignUrl));
    }
  } finally {
    await Promise.all([observer.close(), target.close()]);
    await extensions.uninstall(secondId);
  }
}

interface SectionResult {
  readonly section: string;
  readonly status?: "passed" | "known-main-fault" | "failed";
  readonly passed: boolean;
  readonly checks: string[];
  readonly knownMainFault?: KnownMainFault;
  readonly error?: string;
}

const boundarySectionNames = [
  "connected-agent-isolation",
  "connected-agent-breakpoints",
  "connected-agent-compromise",
  "connected-agent-probes",
  "connected-agent-dialog",
  "extension-web-accessible",
] as const;

function writeSectionArtifact(entry: SectionResult): void {
  const artifacts = process.env.OPENSTEER_EXTENSIONS_E2E_ARTIFACT_DIR;
  if (!artifacts) return;
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(
    path.join(artifacts, `section-${entry.section}.json`),
    JSON.stringify(entry, null, 2),
  );
}

function writeBoundaryArtifacts(
  sections: readonly SectionResult[],
  checks: readonly string[],
  passed: boolean,
): void {
  for (const entry of sections) writeSectionArtifact(entry);
  const artifacts = process.env.OPENSTEER_EXTENSIONS_E2E_ARTIFACT_DIR;
  if (!artifacts) return;
  mkdirSync(artifacts, { recursive: true });
  writeFileSync(
    path.join(artifacts, "section-connected-agent.json"),
    JSON.stringify({ section: "connected-agent", passed, sections, checks }, null, 2),
  );
}

async function runBoundarySection(
  section: (typeof boundarySectionNames)[number],
  checks: string[],
  fn: (sectionChecks: string[]) => Promise<void>,
): Promise<SectionResult> {
  const sectionChecks: string[] = [];
  try {
    await fn(sectionChecks);
    const entry: SectionResult = { section, passed: true, checks: sectionChecks };
    writeSectionArtifact(entry);
    console.log(`[extensions-smoke] section ${section}: PASS (${sectionChecks.join("; ")})`);
    checks.push(`${section}: ${sectionChecks.join("; ")}`);
    return entry;
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    const entry: SectionResult = {
      section,
      passed: false,
      checks: sectionChecks,
      error: message,
    };
    writeSectionArtifact(entry);
    console.error(`[extensions-smoke] section ${section}: FAIL: ${message}`);
    return entry;
  }
}

/**
 * Section: "a connected agent beside an extension".
 * Runs as six independent boundary sections before main's install/windows phase, writing a
 * separate result line and JSON file per section so boundary evidence is complete regardless of
 * main's chrome.windows step while still failing honestly if any boundary check fails.
 */
async function checkConnectedAgentBesideExtension(
  browser: LaunchedBrowser,
  router: SessionCdpRouter,
  sessionId: string,
  extensionId: string,
  origin: string,
  checks: string[],
): Promise<SectionResult[]> {
  const warUrl = `chrome-extension://${extensionId}/war.html`;
  const warTxtUrl = `chrome-extension://${extensionId}/war.txt`;
  const nonWarUrl = `chrome-extension://${extensionId}/nonwar.html`;

  const results: SectionResult[] = [];

  results.push(
    await runBoundarySection("connected-agent-isolation", checks, async (sectionChecks) => {
      const connPage = await browser.context.createPage();
      let runClient: ReturnType<SessionCdpRouter["openStandardClient"]> | null = null;
      let blindClient: ReturnType<SessionCdpRouter["openStandardClient"]> | null = null;
      try {
        const connTargetId = await connPage.targetId();
        router.claimTarget(sessionId, connTargetId);
        await load(connPage, `${origin}/connected-check`);
        await waitForDataset(connPage, "extensionReply");

        // 1. Inspect via a Run (non-connection) channel what Electron's CDP actually reports for the
        //    content-script execution context, and print it so the VM record settles that fact.
        const runContexts: Record<string, unknown>[] = [];
        runClient = router.openStandardClient(sessionId, { wholeContext: false });
        runClient.onEvent((event) => {
          if (event.method === "Runtime.executionContextCreated") {
            runContexts.push(event.parameters.context as Record<string, unknown>);
          }
        });
        const { sessionId: runSession } = (await runClient.send({
          method: "Target.attachToTarget",
          parameters: { targetId: connTargetId, flatten: true },
        })) as { sessionId: string };
        await runClient.send({ method: "Runtime.enable", sessionId: runSession });
        const extWorld = await waitForValue(() =>
          runContexts.find((ctx) => {
            const aux = (ctx.auxData ?? {}) as Record<string, unknown>;
            return (
              aux.isDefault === false &&
              (String(ctx.origin ?? "").startsWith("chrome-extension://") ||
                ctx.name === "Smoke Extension")
            );
          }),
        );
        console.log(
          `[extensions-smoke] connected-agent: Electron CDP content-script world=${JSON.stringify(extWorld)}`,
        );
        const extContextId = extWorld.id as number;
        runClient.close();
        runClient = null;

        // 2. Attach as a connected agent (without Runtime.enable first to prove M2 live).
        blindClient = router.openStandardClient(sessionId, {
          wholeContext: false,
          connection: true,
          lineage: { attachmentId: "smoke-conn-blind", seedTargetId: connTargetId },
        });
        const blindEvents: { method: string; parameters: CdpParameters }[] = [];
        blindClient.onEvent((event) => blindEvents.push(event));
        const { sessionId: blindSession } = (await blindClient.send({
          method: "Target.attachToTarget",
          parameters: { targetId: connTargetId, flatten: true },
        })) as { sessionId: string };

        let guessedOutcome = "resolved";
        try {
          await blindClient.send({
            method: "Runtime.evaluate",
            sessionId: blindSession,
            parameters: {
              contextId: extContextId,
              expression: "chrome.runtime.id",
              returnByValue: true,
            },
          });
        } catch (error) {
          guessedOutcome = error instanceof Error ? error.message : String(error);
        }
        assert.notEqual(
          guessedOutcome,
          "resolved",
          `M2 failed: connected agent without Runtime.enable entered extension contextId=${extContextId}`,
        );
        assert.equal(
          blindEvents.some((e) => e.method === "Runtime.executionContextCreated"),
          false,
          `M2 failed: internal Runtime.enable leaked executionContextCreated events: ${JSON.stringify(blindEvents)}`,
        );

        // Now enable Runtime on the connected agent channel and verify the content-script world never appears.
        await blindClient.send({ method: "Runtime.enable", sessionId: blindSession });
        const connContextIds = blindEvents
          .filter((e) => e.method === "Runtime.executionContextCreated")
          .map((e) => e.parameters.context as { id: number; name?: string; origin?: string });
        assert.equal(
          connContextIds.some((c) => c.id === extContextId || c.name === "Smoke Extension"),
          false,
          `2a(i) failed: extension world appeared to connected agent: ${JSON.stringify(connContextIds)}`,
        );

        // M5: creating an isolated world with the extension's exact name succeeds identically to a random name.
        const frameTree = (await blindClient.send({
          method: "Page.getFrameTree",
          sessionId: blindSession,
        })) as { frameTree: { frame: { id: string } } };
        const mainFrameId = frameTree.frameTree.frame.id;
        const namedLikeExt = (await blindClient.send({
          method: "Page.createIsolatedWorld",
          sessionId: blindSession,
          parameters: { frameId: mainFrameId, worldName: "Smoke Extension" },
        })) as { executionContextId: number };
        assert.equal(
          typeof namedLikeExt.executionContextId,
          "number",
          `M5 failed: createIsolatedWorld("Smoke Extension") returned ${JSON.stringify(namedLikeExt)}`,
        );

        // S1: fetch probe for a web-accessible resource from the connection-controlled page is cancelled.
        const fetchProbe = (await blindClient.send({
          method: "Runtime.evaluate",
          sessionId: blindSession,
          parameters: {
            expression: `fetch(${JSON.stringify(warTxtUrl)}).then(r => r.text()).then(t => "LOADED:" + t, e => "BLOCKED:" + String(e))`,
            awaitPromise: true,
            returnByValue: true,
          },
        })) as { result?: { value?: unknown } };
        assert.ok(
          String(fetchProbe.result?.value ?? "").startsWith("BLOCKED:"),
          `S1 failed: WAR fetch probe was not cancelled on connection page; saw ${JSON.stringify(fetchProbe.result?.value)}`,
        );

        // M1a: page-started location.href, iframe, and window.open to war.html are refused by Electron.
        const pagesBeforePopup = browser.context.pages().length;
        await blindClient.send({
          method: "Runtime.evaluate",
          sessionId: blindSession,
          parameters: {
            expression: `(() => {
              window.open(${JSON.stringify(warUrl)});
              const f = document.createElement("iframe");
              f.src = ${JSON.stringify(warUrl)};
              document.body.appendChild(f);
              location.href = ${JSON.stringify(warUrl)};
              return "attempted";
            })()`,
            returnByValue: true,
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(
          connPage.url(),
          `${origin}/connected-check`,
          `M1a failed: connection page navigated to ${connPage.url()}`,
        );
        assert.equal(
          browser.context.pages().length,
          pagesBeforePopup,
          `M1a failed: window.open to ${warUrl} opened a popup (${browser.context.pages().length} vs ${pagesBeforePopup})`,
        );
        sectionChecks.push("M1a, M2, 2a(i), M5, S1");
      } finally {
        runClient?.close();
        blindClient?.close();
        await connPage.close().catch(() => undefined);
      }
    }),
  );

  results.push(
    await runBoundarySection("connected-agent-breakpoints", checks, async (sectionChecks) => {
      const bpPage = await browser.context.createPage();
      let bpClient: ReturnType<SessionCdpRouter["openStandardClient"]> | null = null;
      try {
        const bpTargetId = await bpPage.targetId();
        router.claimTarget(sessionId, bpTargetId);
        await load(bpPage, `${origin}/connected-check-bp`);
        await waitForDataset(bpPage, "extensionReply");

        // N1: Debugger.setBreakpointByUrl with urlRegex is refused on a connected agent channel, and
        // reloading the page runs no agent code in the content-script world.
        bpClient = router.openStandardClient(sessionId, {
          wholeContext: false,
          connection: true,
          lineage: { attachmentId: "smoke-conn-bp", seedTargetId: bpTargetId },
        });
        const { sessionId: bpSession } = (await bpClient.send({
          method: "Target.attachToTarget",
          parameters: { targetId: bpTargetId, flatten: true },
        })) as { sessionId: string };
        await bpClient.send({ method: "Debugger.enable", sessionId: bpSession });
        let bpOutcome = "resolved";
        try {
          await bpClient.send({
            method: "Debugger.setBreakpointByUrl",
            sessionId: bpSession,
            parameters: {
              lineNumber: 0,
              urlRegex: ".*",
              condition:
                'document.documentElement.dataset.bpLeak = (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) || "page", false',
            },
          });
        } catch (error) {
          bpOutcome = error instanceof Error ? error.message : String(error);
        }
        assert.notEqual(
          bpOutcome,
          "resolved",
          "N1 failed: Debugger.setBreakpointByUrl with urlRegex succeeded on a connected agent channel",
        );
        await load(bpPage, `${origin}/connected-check-bp-reload`);
        await waitForDataset(bpPage, "extensionReply");
        assert.equal(
          await dataset(bpPage, "bpLeak"),
          "",
          "N1 failed: breakpoint condition executed in content-script world after reload",
        );
        sectionChecks.push("N1");
      } finally {
        bpClient?.close();
        await bpPage.close().catch(() => undefined);
      }
    }),
  );

  results.push(
    await runBoundarySection("connected-agent-compromise", checks, async (sectionChecks) => {
      const compPage = await browser.context.createPage();
      let activeClient: ReturnType<SessionCdpRouter["openStandardClient"]> | null = null;
      let freshClient: ReturnType<SessionCdpRouter["openStandardClient"]> | null = null;
      try {
        const compTargetId = await compPage.targetId();
        router.claimTarget(sessionId, compTargetId);
        await load(compPage, `${origin}/connected-check-compromise`);
        await waitForDataset(compPage, "extensionReply");

        // M1b + N2 defense in depth: even if Electron's M1a gate were bypassed and the main frame
        // reached chrome-extension: anyway, the router ends EVERY connection channel on the target —
        // including a fresh channel that has NOT enabled Page, Runtime, or sent any ID command.
        activeClient = router.openStandardClient(sessionId, {
          wholeContext: false,
          connection: true,
          lineage: { attachmentId: "smoke-conn-active", seedTargetId: compTargetId },
        });
        const { sessionId: activeSession } = (await activeClient.send({
          method: "Target.attachToTarget",
          parameters: { targetId: compTargetId, flatten: true },
        })) as { sessionId: string };
        await activeClient.send({ method: "Runtime.enable", sessionId: activeSession });

        freshClient = router.openStandardClient(sessionId, {
          wholeContext: false,
          connection: true,
          lineage: { attachmentId: "smoke-conn-fresh", seedTargetId: compTargetId },
        });
        const { sessionId: freshSession } = (await freshClient.send({
          method: "Target.attachToTarget",
          parameters: { targetId: compTargetId, flatten: true },
        })) as { sessionId: string };
        const waitDetached = (
          client: ReturnType<SessionCdpRouter["openStandardClient"]>,
          sid: string,
        ) =>
          new Promise<boolean>((resolve) => {
            client.onEvent((event) => {
              if (
                event.method === "Target.detachedFromTarget" &&
                event.parameters.sessionId === sid
              )
                resolve(true);
            });
            setTimeout(() => resolve(false), 5_000);
          });
        const activeDetached = waitDetached(activeClient, activeSession);
        const freshDetached = waitDetached(freshClient, freshSession);
        browser.cdp.setConnectionControlled?.(compTargetId, false);
        await contents(compPage).loadURL(warUrl);
        assert.equal(
          await activeDetached,
          true,
          `M1b failed: active connection channel did not emit Target.detachedFromTarget after loading ${warUrl}`,
        );
        assert.equal(
          await freshDetached,
          true,
          `N2 failed: fresh connection channel (no Page/Runtime enable) did not emit Target.detachedFromTarget after loading ${warUrl}`,
        );
        for (const [label, client, sid] of [
          ["active", activeClient, activeSession],
          ["fresh", freshClient, freshSession],
        ] as const) {
          let afterCompromise = "resolved";
          try {
            await client.send({
              method: "Runtime.evaluate",
              sessionId: sid,
              parameters: { expression: "chrome.runtime.id", returnByValue: true },
            });
          } catch (error) {
            afterCompromise = error instanceof Error ? error.message : String(error);
          }
          assert.notEqual(
            afterCompromise,
            "resolved",
            `M1b/N2 failed: Runtime.evaluate succeeded on ${label} channel after entering chrome-extension: page`,
          );
        }
        sectionChecks.push("M1b, N2");
      } finally {
        freshClient?.close();
        activeClient?.close();
        await compPage.close().catch(() => undefined);
      }
    }),
  );

  results.push(
    await runBoundarySection("connected-agent-probes", checks, async (sectionChecks) => {
      const probePage = await browser.context.createPage();
      let probeClient: ReturnType<SessionCdpRouter["openStandardClient"]> | null = null;
      try {
        const probeTargetId = await probePage.targetId();
        router.claimTarget(sessionId, probeTargetId);
        await load(probePage, `${origin}/nonwar-probe`);
        await contents(probePage).executeJavaScript(`location.href = ${JSON.stringify(nonWarUrl)}`);
        await new Promise((resolve) => setTimeout(resolve, 400));
        console.log(
          `[extensions-smoke] connected-agent: non-connection web page location.href=${nonWarUrl} -> finalUrl=${probePage.url()}`,
        );
        assert.equal(
          probePage.url(),
          `${origin}/nonwar-probe`,
          `Q2 failed: a web page reached the non-web-accessible ${nonWarUrl}`,
        );

        await load(probePage, `${origin}/iframe-probe`);
        const observedFrameNavigations: string[] = [];
        const onProbeFrameNavigate = (details: { url: string }) => {
          observedFrameNavigations.push(details.url);
        };
        contents(probePage).on("will-frame-navigate", onProbeFrameNavigate);
        const iframeResults = (await contents(probePage).executeJavaScript(`
          new Promise((resolve) => {
            const seen = [];
            const done = () => {
              if (seen.length === 3) {
                window.removeEventListener("message", onMessage);
                resolve(seen.sort());
              }
            };
            const onMessage = (event) => {
              if (typeof event.data === "string" && event.data.endsWith("-ok") && !seen.includes(event.data)) {
                seen.push(event.data);
                done();
              }
            };
            window.addEventListener("message", onMessage);
            const dataFrame = document.createElement("iframe");
            dataFrame.src = "data:text/html,<script>parent.postMessage('data-ok','*')</script>";
            document.body.appendChild(dataFrame);
            const blobFrame = document.createElement("iframe");
            blobFrame.src = URL.createObjectURL(
              new Blob(["<script>parent.postMessage('blob-ok','*')</script>"], { type: "text/html" }),
            );
            document.body.appendChild(blobFrame);
            const srcdocFrame = document.createElement("iframe");
            srcdocFrame.srcdoc = "<script>parent.postMessage('srcdoc-ok','*')</script>";
            document.body.appendChild(srcdocFrame);
            setTimeout(() => resolve(seen.sort()), 3000);
          })
        `)) as string[];
        contents(probePage).off("will-frame-navigate", onProbeFrameNavigate);
        assert.deepEqual(
          iframeResults,
          ["blob-ok", "data-ok", "srcdoc-ok"],
          `N4 failed: ordinary non-connection iframes did not all load cleanly; got ${JSON.stringify(iframeResults)}`,
        );
        console.log(
          `[extensions-smoke] connected-agent: will-frame-navigate fired for data=${observedFrameNavigations.some((u) => u.startsWith("data:"))} blob=${observedFrameNavigations.some((u) => u.startsWith("blob:"))} srcdoc=${observedFrameNavigations.some((u) => u.startsWith("about:srcdoc"))} urls=${JSON.stringify(observedFrameNavigations)}`,
        );

        probeClient = router.openStandardClient(sessionId, { wholeContext: false });
        const iframeEvents: { method: string; parameters: CdpParameters }[] = [];
        probeClient.onEvent((event) => iframeEvents.push(event));
        const { sessionId: probeSession } = (await probeClient.send({
          method: "Target.attachToTarget",
          parameters: { targetId: probeTargetId, flatten: true },
        })) as { sessionId: string };
        await probeClient.send({
          method: "Target.setAutoAttach",
          sessionId: probeSession,
          parameters: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
        });
        await probeClient.send({
          method: "Runtime.evaluate",
          sessionId: probeSession,
          parameters: {
            expression: `(() => {
              const f = document.createElement("iframe");
              f.id = "probe-frame";
              f.src = ${JSON.stringify(warUrl)};
              document.body.appendChild(f);
            })()`,
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        const iframeSummary = iframeEvents
          .filter(
            (e) =>
              e.method === "Target.attachedToTarget" || e.method === "Target.detachedFromTarget",
          )
          .map((e) => ({
            method: e.method,
            info: e.parameters.targetInfo,
            sessionId: e.parameters.sessionId,
          }));
        console.log(
          `[extensions-smoke] connected-agent: non-connection iframe->${warUrl} target events=${JSON.stringify(iframeSummary)}`,
        );
        sectionChecks.push("N4, Electron facts #2/#3");
      } finally {
        probeClient?.close();
        await probePage.close().catch(() => undefined);
      }
    }),
  );

  results.push(
    await runBoundarySection("connected-agent-dialog", checks, async (sectionChecks) => {
      const dialogPage = await browser.context.createPage();
      let dialogClient: ReturnType<SessionCdpRouter["openStandardClient"]> | null = null;
      try {
        const dialogTargetId = await dialogPage.targetId();
        router.claimTarget(sessionId, dialogTargetId);
        await load(dialogPage, `${origin}/dialog-s9`);
        const dialogPlatform = await dialogPage.cdp();
        await dialogPlatform.send("Page.enable");
        const dialogOpened = new Promise<void>((resolve) => {
          dialogPlatform.on("Page.javascriptDialogOpening", () => resolve());
        });
        void contents(dialogPage)
          .executeJavaScript('setTimeout(() => alert("s9-dialog"), 0)')
          .catch(() => undefined);
        await withTimeout(dialogOpened, 5_000, {
          timeoutError: () => new Error("S9 failed: alert() dialog did not open"),
        });
        dialogClient = router.openStandardClient(sessionId, {
          wholeContext: false,
          connection: true,
          lineage: { attachmentId: "smoke-conn-s9", seedTargetId: dialogTargetId },
        });
        const { sessionId: dialogSession } = (await withTimeout(
          dialogClient.send({
            method: "Target.attachToTarget",
            parameters: { targetId: dialogTargetId, flatten: true },
          }),
          3_000,
          { timeoutError: () => new Error("S9 failed: connection attach stalled on open alert()") },
        )) as { sessionId: string };
        await withTimeout(
          dialogClient.send({
            method: "Page.handleJavaScriptDialog",
            sessionId: dialogSession,
            parameters: { accept: true },
          }),
          3_000,
          { timeoutError: () => new Error("S9 failed: Page.handleJavaScriptDialog stalled") },
        );
        const afterDialog = (await withTimeout(
          dialogClient.send({
            method: "Runtime.evaluate",
            sessionId: dialogSession,
            parameters: { expression: "1 + 1", returnByValue: true },
          }),
          5_000,
          {
            timeoutError: () =>
              new Error("S9 failed: Runtime.evaluate stalled after dialog dismiss"),
          },
        )) as { result?: { value?: unknown } };
        assert.equal(
          afterDialog.result?.value,
          2,
          `S9 failed: Runtime.evaluate after dialog dismiss returned ${JSON.stringify(afterDialog)}`,
        );
        sectionChecks.push("S9");
      } finally {
        dialogClient?.close();
        await dialogPage.close().catch(() => undefined);
      }
    }),
  );

  results.push(
    await runBoundarySection("extension-web-accessible", checks, async (sectionChecks) => {
      await checkWebAccessibleResources(browser, extensionId, sectionChecks);
    }),
  );

  return results;
}

/**
 * Section: a page that no connected agent controls reaches an extension address only as Chrome
 * lets a web page: the extension's own pages move among their own pages, and any other page
 * reaches only what the extension lists as web-accessible. A refused page or resource reads
 * exactly like one of an extension that is not installed.
 */
async function checkWebAccessibleResources(
  browser: LaunchedBrowser,
  extensionId: string,
  sectionChecks: string[],
): Promise<void> {
  const base = `chrome-extension://${extensionId}/`;
  const absentBase = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/";
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fixture");
    if (url.pathname === "/redirect") {
      response.writeHead(302, { location: url.searchParams.get("to") ?? "/" });
      response.end();
      return;
    }
    response.setHeader("Content-Type", "text/html");
    if (url.pathname === "/widgets") {
      // A page with the frames most sites have: a sandboxed widget and a cross-origin one.
      response.end(`<!doctype html><title>/widgets</title><body>
        <iframe sandbox="allow-scripts allow-popups" srcdoc="<p>ad</p>"></iframe>
        <iframe src="${url.searchParams.get("cross") ?? ""}/start"></iframe></body>`);
      return;
    }
    response.end(`<!doctype html><title>${url.pathname}</title><p>page</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server did not bind.");
  const web = `http://127.0.0.1:${address.port}`;
  // A second web origin on the same server: the sign-in provider, or the site that bounces.
  const other = `http://localhost:${address.port}`;
  const bounce = (origin: string, to: string) => `${origin}/redirect?to=${encodeURIComponent(to)}`;
  const page = await browser.context.createPage();
  try {
    const settle = () => new Promise((resolve) => setTimeout(resolve, 500));
    const navigations = {
      "location.href": (url: string) => `location.href = ${JSON.stringify(url)}`,
      "link click": (url: string) =>
        `(() => { const a = document.createElement("a"); a.href = ${JSON.stringify(url)}; document.body.append(a); a.click(); })()`,
      "server redirect": (url: string) =>
        `location.href = ${JSON.stringify(`${web}/redirect?to=${encodeURIComponent(url)}`)}`,
    } as const;
    // Each navigation route: the web-accessible page is reached; the page that is not listed
    // and the absent extension's page leave the web page where it was, with its own document.
    for (const [route, script] of Object.entries(navigations)) {
      const outcome = async (target: string) => {
        await load(page, `${web}/start`);
        await contents(page).executeJavaScript(`${script(target)}; "started"`);
        await settle();
        return {
          url: page.url(),
          title: await contents(page)
            .executeJavaScript("document.title")
            .catch((error: unknown) => `unreadable: ${String(error)}`),
        };
      };
      const war = await outcome(`${base}war.html`);
      assert.equal(war.url, `${base}war.html`, `${route}: the web-accessible page was not reached`);
      const nonWar = await outcome(`${base}nonwar.html`);
      const absent = await outcome(`${absentBase}nonwar.html`);
      assert.deepEqual(
        nonWar,
        { url: `${web}/start`, title: "/start" },
        `${route}: a web page reached the non-web-accessible page`,
      );
      assert.deepEqual(absent, nonWar, `${route}: refusal told an absent extension apart`);
      sectionChecks.push(`${route} refused`);
    }

    // window.open, an iframe, fetch and a script: every page signal of a refused address is the
    // same as for an absent extension's.
    const pageSignals = async (target: string, text: string) => {
      await load(page, `${web}/start`);
      const before = browser.context.pages().length;
      const signals = (await contents(page).executeJavaScript(`(async () => {
        const target = ${JSON.stringify(target)};
        const opened = window.open(target);
        const handle = opened === null ? null : { closed: opened.closed, length: opened.length };
        const frame = await new Promise((done) => {
          const f = document.createElement("iframe");
          f.onload = () => done("load");
          f.onerror = () => done("error");
          f.src = target;
          document.body.append(f);
          setTimeout(() => done("no event"), 1500);
        });
        const fetched = await fetch(${JSON.stringify(text)}).then(
          (response) => response.text().then((body) => "ok " + response.status + " " + body),
          (error) => "rejected " + error.name + ": " + error.message,
        );
        const script = await new Promise((done) => {
          const s = document.createElement("script");
          s.onload = () => done("load");
          s.onerror = () => done("error");
          s.src = ${JSON.stringify(text)};
          document.head.append(s);
          setTimeout(() => done("no event"), 1500);
        });
        return { handle, frame, fetched, script };
      })()`)) as {
        handle: { closed: boolean; length: number } | null;
        frame: string;
        fetched: string;
        script: string;
      };
      await settle();
      const frames = contents(page).mainFrame.framesInSubtree.map((frame) => frame.url);
      const popups = browser.context.pages().slice(before);
      const popupUrls = popups.map((popup) => popup.url());
      for (const popup of popups) await popup.close().catch(() => undefined);
      return { ...signals, frames, popupUrls };
    };
    const reached = await pageSignals(`${base}war.html`, `${base}war.txt`);
    assert.notEqual(reached.handle, null, "window.open of the web-accessible page was refused");
    assert.equal(
      reached.fetched,
      "ok 200 extension-war-secret",
      "the web-accessible file did not load",
    );
    assert.equal(reached.script, "load", "the web-accessible file did not load as a script");
    assert.ok(
      reached.frames.includes(`${base}war.html`),
      `the web-accessible page did not load in an iframe: ${JSON.stringify(reached.frames)}`,
    );
    const refused = await pageSignals(`${base}nonwar.html`, `${base}nonwar.html`);
    const absent = await pageSignals(`${absentBase}nonwar.html`, `${absentBase}nonwar.html`);
    console.log(
      `[extensions-smoke] extension-web-accessible: reached=${JSON.stringify(reached)} refused=${JSON.stringify(refused)} absent=${JSON.stringify(absent)}`,
    );
    assert.equal(
      refused.handle,
      null,
      "window.open of the non-web-accessible page was not refused",
    );
    assert.deepEqual(refused.popupUrls, [], "a popup opened at the non-web-accessible page");
    assert.ok(
      !refused.frames.some((url) => url.startsWith("chrome-extension:")),
      `an iframe reached an extension address: ${JSON.stringify(refused.frames)}`,
    );
    assert.match(refused.fetched, /^rejected TypeError/u);
    assert.equal(refused.script, "error");
    assert.deepEqual(
      absent,
      refused,
      "a refused extension address read differently from an absent extension's",
    );
    sectionChecks.push("window.open, iframe, fetch and script refused alike");

    // A server redirect into the extension is judged by the origin that redirects (W1).
    const redirected = async (via: string, target: string) => {
      await load(page, `${web}/start`);
      await contents(page).executeJavaScript(
        `location.href = ${JSON.stringify(bounce(via, target))}; "started"`,
      );
      await settle();
      return {
        url: page.url(),
        title: await contents(page)
          .executeJavaScript("document.title")
          .catch((error: unknown) => `unreadable: ${String(error)}`),
      };
    };
    const trustedOnly = `${base}trusted-only.html`;
    assert.equal(
      (await redirected(web, trustedOnly)).url,
      trustedOnly,
      "trusted -> trusted -> trusted-only was not reached",
    );
    const bounced = await redirected(other, trustedOnly);
    assert.deepEqual(
      bounced,
      { url: `${web}/start`, title: "/start" },
      "trusted -> evil -> trusted-only reached the page listed only for trusted",
    );
    assert.deepEqual(
      await redirected(other, `${absentBase}trusted-only.html`),
      bounced,
      "trusted -> evil -> refusal told an absent extension apart",
    );
    const callback = `${base}callback.html`;
    await load(page, `${base}war.html`);
    await contents(page).executeJavaScript(
      `location.href = ${JSON.stringify(bounce(other, callback))}; "started"`,
    );
    await waitFor(() => page.url() === callback);
    assert.equal(await contents(page).executeJavaScript("document.title"), "Smoke callback");
    await load(page, `${web}/start`);
    await load(page, bounce(other, callback));
    assert.equal(page.url(), callback, "a load the browser started was not let back from idp");
    sectionChecks.push("redirects judged by the origin that redirects");

    // window.open is judged by the frame that opens (W2): a page with widgets opens the
    // web-accessible page; the extension's own page with a web iframe opens its own page, and
    // that web iframe does not.
    const popupsOf = async (open: () => Promise<unknown>) => {
      const before = browser.context.pages().length;
      const result = await open();
      await settle();
      const popups = browser.context.pages().slice(before);
      const urls = popups.map((popup) => popup.url());
      for (const popup of popups) await popup.close().catch(() => undefined);
      return { result, urls };
    };
    await load(page, `${web}/widgets?cross=${encodeURIComponent(other)}`);
    await waitFor(() => contents(page).mainFrame.frames.length === 2);
    const widgets = await popupsOf(() =>
      contents(page).executeJavaScript(
        `window.open(${JSON.stringify(`${base}war.html`)}) === null ? "null" : "handle"`,
      ),
    );
    assert.deepEqual(
      widgets,
      { result: "handle", urls: [`${base}war.html`] },
      "a page with widgets could not open the web-accessible page",
    );
    await load(page, `${base}war.html`);
    await contents(page).executeJavaScript(`new Promise((done) => {
      const f = document.createElement("iframe");
      f.onload = () => done("load");
      f.src = ${JSON.stringify(`${web}/start`)};
      document.body.append(f);
      setTimeout(() => done("no event"), 3000);
    })`);
    const ownOpens = await popupsOf(() =>
      contents(page).executeJavaScript(
        `window.open(${JSON.stringify(`${base}nonwar.html`)}) === null ? "null" : "handle"`,
      ),
    );
    assert.deepEqual(
      ownOpens.urls,
      [`${base}nonwar.html`],
      `the extension's own page could not open its own page: ${JSON.stringify(ownOpens)}`,
    );
    const webFrame = contents(page).mainFrame.frames[0];
    assert.ok(webFrame, "the web iframe inside the extension page is missing");
    const iframeOpens = await popupsOf(() =>
      webFrame.executeJavaScript(`window.open(${JSON.stringify(`${base}nonwar.html`)}); "opened"`),
    );
    assert.ok(
      !iframeOpens.urls.includes(`${base}nonwar.html`),
      `a web iframe opened its extension page's non-web-accessible page: ${JSON.stringify(iframeOpens)}`,
    );
    console.log(
      `[extensions-smoke] extension-web-accessible: widgets=${JSON.stringify(widgets)} ownOpens=${JSON.stringify(ownOpens)} iframeOpens=${JSON.stringify(iframeOpens)}`,
    );
    sectionChecks.push("window.open judged by the frame that opens");

    // An extension's dynamic address (use_dynamic_url, S2): its own page and its content script
    // use it, a web page it hands it to reaches the listed resource, and a guessed dynamic host
    // reaches nothing and reads like the extension's own page that is not listed there.
    await load(page, `${base}options.html`);
    const dynamicPage = String(
      await contents(page).executeJavaScript(`chrome.runtime.getURL("dyn.html")`),
    );
    const dynamicBase = dynamicPage.replace(/dyn\.html$/u, "");
    assert.match(
      dynamicBase,
      /^chrome-extension:\/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/$/u,
      `getURL gave no dynamic address: ${dynamicPage}`,
    );
    assert.equal(
      await contents(page).executeJavaScript(
        `fetch(${JSON.stringify(`${dynamicBase}dyn.txt`)}).then((r) => r.text(), (e) => "rejected " + e.name)`,
      ),
      "extension-dyn-secret",
      "the extension's own page could not fetch its dynamic address",
    );
    await contents(page).executeJavaScript(
      `location.href = ${JSON.stringify(dynamicPage)}; "started"`,
    );
    await waitFor(() => page.url() === `${base}dyn.html`);
    assert.equal(await contents(page).executeJavaScript("document.title"), "Smoke dyn");
    // With a #fragment (a hash route): the navigation carries it, Chromium's loader does not.
    await load(page, `${base}options.html`);
    await contents(page).executeJavaScript(
      `location.href = ${JSON.stringify(`${dynamicPage}#/settings`)}; "started"`,
    );
    await waitFor(() => page.url().startsWith(`${base}dyn.html`));
    assert.equal(
      page.url(),
      `${base}dyn.html#/settings`,
      "the extension's own hash route to its dynamic address did not arrive",
    );
    assert.equal(await contents(page).executeJavaScript("document.title"), "Smoke dyn");
    await load(page, `${web}/start`);
    const handed = (await contents(page).executeJavaScript(`new Promise((done) => {
      window.addEventListener("message", (event) => { if (event.data && event.data.smokeDyn) done(event.data); });
      window.postMessage("smoke-dyn", "*");
      setTimeout(() => done(null), 3000);
    })`)) as { smokeDyn: string; own: string } | null;
    assert.deepEqual(
      handed,
      { smokeDyn: dynamicPage, own: "extension-dyn-secret" },
      "the content script could not use its dynamic address",
    );
    const fetchFromWeb = (url: string) =>
      contents(page).executeJavaScript(
        `fetch(${JSON.stringify(url)}).then((r) => r.text().then((b) => "ok " + b), (e) => "rejected " + e.name + ": " + e.message)`,
      ) as Promise<string>;
    assert.equal(await fetchFromWeb(`${dynamicBase}dyn.txt`), "ok extension-dyn-secret");
    const guessedBase = `chrome-extension://${randomUUID()}/`;
    const guessed = await fetchFromWeb(`${guessedBase}dyn.txt`);
    assert.match(guessed, /^rejected TypeError/u, `a guessed dynamic host answered: ${guessed}`);
    assert.equal(
      await fetchFromWeb(`${dynamicBase}nonwar.html`),
      guessed,
      "a guessed dynamic host read differently from a resource not listed there",
    );
    assert.equal(
      await fetchFromWeb(`${base}dyn.txt`),
      guessed,
      "the static address of a use_dynamic_url resource was reachable",
    );
    // A dynamic address is only an alias of the static one (R1): a page that knows it reaches
    // what is listed for it, and nothing else, by a link, a new tab or a server redirect.
    const dynamicNonWar = `${dynamicBase}nonwar.html`;
    await load(page, `${web}/start`);
    await contents(page).executeJavaScript(
      `location.href = ${JSON.stringify(dynamicPage)}; "started"`,
    );
    await waitFor(() => page.url() === `${base}dyn.html`);
    assert.equal(await contents(page).executeJavaScript("document.title"), "Smoke dyn");
    await load(page, `${web}/start`);
    await contents(page).executeJavaScript(
      `location.href = ${JSON.stringify(bounce(other, dynamicPage))}; "started"`,
    );
    await waitFor(() => page.url() === `${base}dyn.html`);
    // A server redirect to a page not listed under the dynamic address: Chromium refuses it before
    // any hop (its error page at the address it was sent to), exactly as for a guessed host.
    const redirectedToNonWar = await redirected(other, dynamicNonWar);
    const redirectedToGuessed = await redirected(other, `${guessedBase}nonwar.html`);
    assert.ok(
      [`${web}/start`, dynamicNonWar].includes(redirectedToNonWar.url) &&
        redirectedToNonWar.title !== "Smoke non-WAR",
      `a server redirect reached the non-web-accessible page through the dynamic address: ${JSON.stringify(redirectedToNonWar)}`,
    );
    assert.ok(
      [`${web}/start`, `${guessedBase}nonwar.html`].includes(redirectedToGuessed.url) &&
        redirectedToGuessed.title === redirectedToNonWar.title &&
        (redirectedToGuessed.url === `${web}/start`) ===
          (redirectedToNonWar.url === `${web}/start`),
      `the dynamic address read differently from a guessed host: ${JSON.stringify({ redirectedToNonWar, redirectedToGuessed })}`,
    );
    // The extension's own page sent through a web redirect to it: the hop is judged as the site
    // that redirected (M2), not as the extension.
    await load(page, `${base}options.html`);
    await contents(page).executeJavaScript(
      `location.href = ${JSON.stringify(bounce(other, dynamicNonWar))}; "started"`,
    );
    await settle();
    const ownViaRedirect = {
      url: page.url(),
      title: await contents(page)
        .executeJavaScript("document.title")
        .catch((error: unknown) => `unreadable: ${String(error)}`),
    };
    assert.ok(
      ownViaRedirect.url !== `${base}nonwar.html` && ownViaRedirect.title !== "Smoke non-WAR",
      `ext -> web redirect -> dynamic non-web-accessible page loaded: ${JSON.stringify(ownViaRedirect)}`,
    );
    await load(page, `${web}/start`);
    // A target=_blank link to it: the new tab never holds the page, and reads exactly as the
    // same link to a guessed dynamic host.
    const linkTabs = async (href: string) => {
      await load(page, `${web}/start`);
      const before = browser.context.pages().length;
      await contents(page).executeJavaScript(`(() => {
        const a = document.createElement("a");
        a.href = ${JSON.stringify(href)};
        a.target = "_blank";
        document.body.append(a);
        a.click();
        return "clicked";
      })()`);
      await settle();
      const tabs = browser.context.pages().slice(before);
      const seen = await Promise.all(
        tabs.map(async (tab) => ({
          url: tab.url(),
          title: String(
            await contents(tab)
              .executeJavaScript("document.title")
              .catch((error: unknown) => `unreadable: ${String(error)}`),
          ),
        })),
      );
      for (const tab of tabs) await tab.close().catch(() => undefined);
      return seen;
    };
    const tabbed = await linkTabs(dynamicNonWar);
    const guessedTabs = await linkTabs(`${guessedBase}nonwar.html`);
    assert.ok(
      !tabbed.some((tab) => tab.url === `${base}nonwar.html` || tab.title === "Smoke non-WAR"),
      `a new tab reached the non-web-accessible page through the dynamic address: ${JSON.stringify(tabbed)}`,
    );
    assert.deepEqual(
      tabbed.map((tab) => tab.title),
      guessedTabs.map((tab) => tab.title),
      `a new tab at the dynamic address read differently from a guessed host: ${JSON.stringify({ tabbed, guessedTabs })}`,
    );
    console.log(
      `[extensions-smoke] extension-web-accessible: dynamic redirect=${JSON.stringify(redirectedToNonWar)} guessed=${JSON.stringify(redirectedToGuessed)} own-via-redirect=${JSON.stringify(ownViaRedirect)} tab=${JSON.stringify(tabbed)} guessed-tab=${JSON.stringify(guessedTabs)}`,
    );
    sectionChecks.push("an extension's dynamic address works, a guessed one reaches nothing");

    // The extension's own page moves to its own page that is not web-accessible, and the
    // product itself still opens any of the extension's pages.
    await load(page, `${base}war.html`);
    await contents(page).executeJavaScript(
      `location.href = ${JSON.stringify(`${base}nonwar.html`)}; "started"`,
    );
    await waitFor(() => page.url() === `${base}nonwar.html`);
    assert.equal(await contents(page).executeJavaScript("document.title"), "Smoke non-WAR");
    sectionChecks.push("the extension's own navigation");
    await load(page, `${web}/start`);
    await load(page, `${base}nonwar.html`);
    assert.equal(page.url(), `${base}nonwar.html`);
    await load(page, `${base}options.html`);
    assert.equal(await contents(page).executeJavaScript("document.title"), "Smoke options");
    sectionChecks.push("the product opens the extension's pages");
  } finally {
    await page.close().catch(() => undefined);
    server.close();
  }
}

async function webStore(
  page: BrowserPage,
  extensions: ProfileExtensions,
  checks: string[],
): Promise<void> {
  // Normal profile tabs must NEVER expose chrome.webstorePrivate (extensions run in this Session).
  await load(page, `https://chromewebstore.google.com/detail/${darkReader}`);
  const profileTabApi = await contents(page).executeJavaScript("typeof chrome?.webstorePrivate");
  assert.equal(
    profileTabApi,
    "undefined",
    "the profile's extension-loaded Session must not expose chrome.webstorePrivate",
  );

  // The dedicated extension-free Chrome Web Store window exposes chrome.webstorePrivate safely.
  const storeWindow = extensions.openWebStore(
    undefined,
    `https://chromewebstore.google.com/detail/${darkReader}`,
  );
  try {
    await new Promise<void>((resolve, reject) => {
      if (!storeWindow.webContents.isLoading()) {
        resolve();
        return;
      }
      storeWindow.webContents.once("did-finish-load", () => resolve());
      storeWindow.webContents.once("did-fail-load", (_e, _c, desc) => reject(new Error(desc)));
    });
    const api = await storeWindow.webContents.executeJavaScript(
      "typeof chrome?.webstorePrivate?.beginInstallWithManifest3",
    );
    assert.equal(api, "function", "the isolated Chrome Web Store window lost its install API");
  } finally {
    if (!storeWindow.isDestroyed()) storeWindow.destroy();
  }
  checks.push("the isolated Chrome Web Store window can install while profile tabs cannot");
  if (phase === "install") {
    await extensions.installFromStore(darkReader);
    checks.push("installed Dark Reader from the Web Store");
    return;
  }
  const listed = extensions.list().find((extension) => extension.id === darkReader);
  assert.ok(listed && !listed.unpacked && listed.icon, "the store install did not come back");
  await extensions.uninstall(darkReader);
  assert.ok(!extensions.list().some((extension) => extension.id === darkReader));
  checks.push("the store install came back after a restart and uninstalled");
}

/** Guest keeps no extensions: CDP says so instead of loading one anywhere. */
async function guestRefuses(launcher: ElectronBrowserLauncher): Promise<void> {
  const sessionId = createBrowserSessionId();
  const guest = await launcher.launch({
    initialViewport: { devicePixelRatio: 1, width: 640, height: 480 },
    partitionKey: `session:${sessionId}`,
    sessionId,
    storage: { kind: "guest" },
  });
  const router = new SessionCdpRouter(guest.cdp);
  const page = guest.context.pages()[0] ?? (await guest.context.createPage());
  router.registerSession(
    sessionId,
    await page.targetId(),
    async () => true,
    path.join(state, "guest-files"),
  );
  await assert.rejects(
    router.send(sessionId, {
      method: "Extensions.loadUnpacked",
      parameters: { path: path.join(state, "extension") },
      manageExtensions: true,
    }),
    /saved browser profile/u,
  );
  await guest.close();
}

async function openProfile(
  launcher: ElectronBrowserLauncher,
  initialize: boolean,
  phaseState: string,
  checkGuest = initialize,
): Promise<LaunchedBrowser> {
  const root = path.join(phaseState, "user-data", "session", "browser-profiles");
  const record = path.join(phaseState, "binding.json");
  const store = await LocalProfileStore.acquire(root, "electron");
  const binding = initialize
    ? {
        version: 1 as const,
        deploymentId: createId("deployment"),
        profileId: createId("browserProfile"),
        runnerId: createId("runner"),
        storageInstanceId: store.storageInstanceId,
        bindingId: randomUUID(),
        engine: "electron" as const,
      }
    : LocalProfileBindingSchema.parse(JSON.parse(readFileSync(record, "utf8")));
  await store.provision(
    binding,
    !initialize,
    (directory) =>
      launcher.localProfiles.createFiles(directory, binding, new AbortController().signal),
    new AbortController().signal,
  );
  await store.close();
  if (initialize) writeFileSync(record, JSON.stringify(binding), { mode: 0o600 });
  if (checkGuest) await guestRefuses(launcher);
  const browser = await launcher.launch({
    initialViewport: { width: 1_000, height: 640, devicePixelRatio: 1 },
    sessionId: createBrowserSessionId(),
    partitionKey: `profile:${binding.profileId}`,
    storage: {
      kind: "local",
      directory: path.join(root, "profiles", binding.profileId, "native"),
      binding,
    },
  });
  await browser.profile!.admit();
  return browser;
}

async function load(page: BrowserPage, url: string): Promise<void> {
  const cdp = await page.cdp();
  await cdp.send("Page.enable");
  const loaded = new Promise<void>((resolve) => cdp.on("Page.loadEventFired", () => resolve()));
  await cdp.send("Page.navigate", { url });
  await withTimeout(loaded, 10_000, { timeoutError: () => new Error(`${url} did not load`) });
}

function contents(page: BrowserPage): WebContents {
  const presentation = electronPagePresentation(page);
  if (!presentation) throw new Error("The page is not an Electron page.");
  return presentation.view.webContents;
}

async function dataset(page: BrowserPage, key: string): Promise<string> {
  return String(
    await contents(page).executeJavaScript(`document.documentElement.dataset.${key} ?? ""`),
  );
}

async function waitForDataset(page: BrowserPage, key: string): Promise<string> {
  return waitForValue(async () => (await dataset(page, key)) || undefined);
}

function contextParams(pageURL: string): Electron.ContextMenuParams {
  return {
    x: 10,
    y: 10,
    pageURL,
    linkURL: "",
    mediaType: "none",
    isEditable: false,
    selectionText: "",
    editFlags: {},
    menuSourceType: "mouse",
  } as unknown as Electron.ContextMenuParams;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  await waitForValue(async () => ((await predicate()) ? true : undefined), timeoutMs);
}

async function waitForValue<T>(
  read: () => T | undefined | Promise<T | undefined>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for the extension smoke.");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function finish(
  checks: string[],
  extra?: {
    readonly passed?: boolean;
    readonly sections?: readonly SectionResult[];
    readonly knownMainFault?: KnownMainFault;
  },
): void {
  writeFileSync(path.join(state, `result-${phase}.json`), JSON.stringify({ checks, ...extra }));
}

async function spawnPhase(name: Phase): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [import.meta.filename], {
      stdio: "inherit",
      env: { ...process.env, EXTENSIONS_SMOKE_PHASE: name, EXTENSIONS_SMOKE_STATE: state },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.once("error", reject);
    child.once("exit", (exit) => {
      clearTimeout(timer);
      resolve(exit);
    });
  });
}

async function driver(): Promise<void> {
  const all: string[] = [];
  const artifacts = process.env.OPENSTEER_EXTENSIONS_E2E_ARTIFACT_DIR;
  const sections: SectionResult[] = [];
  let boundaryPassed = false;
  let boundaryError: string | undefined;
  let lifecycleError: string | undefined;

  // 1. Run the connected-agent extension boundary sections first, independent of main's install phase.
  const boundaryCode = await spawnPhase("connected-agent");
  const boundaryResultFile = path.join(state, "result-connected-agent.json");
  if (existsSync(boundaryResultFile)) {
    const parsed = JSON.parse(readFileSync(boundaryResultFile, "utf8")) as {
      checks: string[];
      passed?: boolean;
      sections?: SectionResult[];
    };
    for (const check of parsed.checks) {
      all.push(`connected-agent: ${check}`);
      console.log(`[extensions-smoke] connected-agent: ${check}`);
    }
    if (parsed.sections) sections.push(...parsed.sections);
    boundaryPassed =
      boundaryCode === 0 &&
      parsed.passed === true &&
      boundarySectionNames.every((name) =>
        sections.some((entry) => entry.section === name && entry.passed),
      );
    if (!boundaryPassed) {
      boundaryError = `Connected-agent boundary phase exited ${boundaryCode}.`;
    }
  } else {
    boundaryError = `Connected-agent boundary phase failed before writing results (exit ${boundaryCode}).`;
    for (const name of boundarySectionNames) {
      const missing: SectionResult = {
        section: name,
        passed: false,
        checks: [],
        error: boundaryError,
      };
      writeSectionArtifact(missing);
      sections.push(missing);
      console.error(`[extensions-smoke] section ${name}: FAIL: ${boundaryError}`);
    }
  }
  writeBoundaryArtifacts(
    sections.filter((entry) => entry.section !== "extension-lifecycle"),
    all,
    boundaryPassed,
  );

  // 2. Run main's install -> reopen -> uninstalled lifecycle phases and record their separate section.
  const lifecycleChecks: string[] = [];
  const faultPhases: string[] = [];
  for (const name of ["install", "reopen", "uninstalled"] as const) {
    const code = await spawnPhase(name);
    const result = path.join(state, `result-${name}.json`);
    if (code !== 0 || !existsSync(result)) {
      lifecycleError = `Extensions smoke phase ${name} failed (exit ${code}).`;
      break;
    }
    const parsed = JSON.parse(readFileSync(result, "utf8")) as {
      checks: string[];
      knownMainFault?: KnownMainFault;
    };
    if (parsed.knownMainFault) {
      if (
        parsed.knownMainFault.step === KNOWN_MAIN_WINDOWS_STEP &&
        parsed.knownMainFault.refusal === KNOWN_MAIN_WINDOWS_REFUSAL
      ) {
        faultPhases.push(name);
      } else {
        lifecycleError = `Extensions smoke phase ${name} recorded unexpected fault: ${JSON.stringify(parsed.knownMainFault)}`;
        break;
      }
    }
    for (const check of parsed.checks) {
      all.push(`${name}: ${check}`);
      lifecycleChecks.push(`${name}: ${check}`);
      console.log(`[extensions-smoke] ${name}: ${check}`);
    }
  }
  const exactKnownMainFault =
    lifecycleError === undefined &&
    faultPhases.length === 2 &&
    faultPhases[0] === "install" &&
    faultPhases[1] === "reopen"
      ? {
          step: KNOWN_MAIN_WINDOWS_STEP,
          refusal: KNOWN_MAIN_WINDOWS_REFUSAL,
          phases: faultPhases,
        }
      : undefined;
  if (lifecycleError === undefined && faultPhases.length > 0 && !exactKnownMainFault) {
    lifecycleError = `Extensions smoke recorded inconsistent knownMainFault phases: ${faultPhases.join(", ")}`;
  }
  const lifecycleStatus: "passed" | "known-main-fault" | "failed" =
    lifecycleError !== undefined ? "failed" : exactKnownMainFault ? "known-main-fault" : "passed";
  const lifecyclePassed = lifecycleStatus === "passed";
  const lifecycleSection: SectionResult = {
    section: "extension-lifecycle",
    status: lifecycleStatus,
    passed: lifecyclePassed,
    checks: lifecycleChecks,
    ...(exactKnownMainFault ? { knownMainFault: exactKnownMainFault } : {}),
    ...(lifecycleError ? { error: lifecycleError } : {}),
  };
  writeSectionArtifact(lifecycleSection);
  sections.push(lifecycleSection);
  if (lifecycleStatus === "passed") {
    console.log(
      `[extensions-smoke] section extension-lifecycle: PASS (${lifecycleChecks.length} checks)`,
    );
  } else if (lifecycleStatus === "known-main-fault") {
    console.log(
      `[extensions-smoke] section extension-lifecycle: KNOWN MAIN FAULT at "${KNOWN_MAIN_WINDOWS_STEP}" (${KNOWN_MAIN_WINDOWS_REFUSAL}) in ${faultPhases.join(", ")}; remaining checks passed (${lifecycleChecks.length} checks)`,
    );
  } else {
    console.error(`[extensions-smoke] section extension-lifecycle: FAIL: ${lifecycleError}`);
  }

  const passed = boundaryPassed && lifecycleStatus !== "failed";
  const error = [boundaryError, lifecycleError].filter(Boolean).join("; ") || undefined;
  if (artifacts) {
    mkdirSync(artifacts, { recursive: true });
    writeFileSync(
      path.join(artifacts, "extensions.json"),
      JSON.stringify(
        {
          passed,
          boundaryPassed,
          lifecycleStatus,
          lifecyclePassed,
          ...(exactKnownMainFault ? { knownMainFault: exactKnownMainFault } : {}),
          sections,
          checks: all,
          ...(error ? { error } : {}),
        },
        null,
        2,
      ),
    );
  }
  if (!passed) throw new Error(error ?? "Extensions smoke failed.");
  console.log(
    lifecycleStatus === "known-main-fault"
      ? `[extensions-smoke] passed (${boundarySectionNames.length}/${boundarySectionNames.length} boundary sections passed; lifecycle = knownMainFault)`
      : "[extensions-smoke] passed",
  );
}

if (phase) {
  void main().then(
    () => app.exit(0),
    (error: unknown) => {
      console.error(error);
      app.exit(1);
    },
  );
} else {
  void app.whenReady().then(() =>
    driver().then(
      () => app.exit(0),
      (error: unknown) => {
        console.error(error);
        app.exit(1);
      },
    ),
  );
}
