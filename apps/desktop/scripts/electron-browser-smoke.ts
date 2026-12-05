import { committedBrowserTabs } from "@opensteer/browser-runtime-core/test-support";
import { SessionCdpRouter } from "@opensteer/browser-core";
import {
  assertProfileContract,
  PlatformScripts,
  refusedProfileMessage,
} from "./test-support/profile-probe.js";
import {
  BrowserController,
  BrowserRuntime,
  BrowserRuntimeServer,
  HostSignIns,
  SessionFiles,
  stageFileMethod,
  SurfaceLedger,
  type BrowserLaunchRequest,
} from "@opensteer/browser-runtime-core";
import {
  BrowserAttachTicketClaimsSchema,
  BrowserRuntimeServerMessageSchema,
  BrowserSessionIdSchema,
  type BrowserRuntimeServerMessage,
} from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { app, BaseWindow, BrowserWindow, nativeImage, protocol, session } from "electron";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import {
  desktopAppEntryUrl,
  installDesktopAppProtocol,
  registerDesktopAppScheme,
} from "../src/app/app-protocol.js";
import { ElectronHostNetwork } from "../src/app/electron-host-network.js";
import { configureDesktopSession } from "../src/app/electron-window.js";
import { DesktopAppOriginPolicy } from "../src/app/navigation-policy.js";
import { ElectronBrowserLauncher } from "../src/browser/electron-browser-launcher.js";
import { idleCpuPhase } from "./electron-idle-cpu-smoke.js";
import { smokeDesktopDownloads } from "./test-support/smoke-downloads.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

installSmokeGuard(
  process.env.OPENSTEER_IDLE_CPU_SMOKE === "1" ? "idle" : "browser",
  process.env.OPENSTEER_IDLE_CPU_SMOKE === "1" ? 300_000 : 360_000,
);

const smokeDownloads = smokeDesktopDownloads();

const smokeProfile = mkdtempSync(path.join(tmpdir(), "opensteer-browser-smoke-"));
app.setPath("userData", smokeProfile);
app.setPath("sessionData", smokeProfile);
app.commandLine.appendSwitch("headless");
registerDesktopAppScheme(protocol);

// Hidden/headless WebContents do not consistently keep the macOS Electron app
// alive while custom-scheme navigation is pending. The harness owns an
// explicit liveness handle so a zero exit can only happen after all assertions.
const smokeLiveness = setInterval(() => undefined, 1_000);
let smokeFinished = false;
let lastStage = "startup";
app.on("before-quit", (event) => {
  if (!smokeFinished) event.preventDefault();
});
void withTimeout(run(), 90_000, {
  timeoutError: () => new Error(`Electron smoke stalled at ${lastStage}`),
}).then(
  async () => {
    smokeFinished = true;
    clearInterval(smokeLiveness);
    // Chromium may still be writing into the profile as it winds down, so the removal retries
    // for a moment. A profile that still cannot go fails the smoke at once, naming what is left
    // and which of this smoke's child processes still run, instead of hanging or passing.
    const removal = await rm(smokeProfile, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    if (removal !== null) {
      const left = await readdir(smokeProfile, { recursive: true }).catch(() => []);
      process.stderr.write(
        `${JSON.stringify({
          event: "electron-browser-smoke.failed",
          message: `The smoke's browser profile could not be removed: ${String(removal)}`,
          left: left.slice(0, 50),
          leftCount: left.length,
          children: app
            .getAppMetrics()
            .filter((metric) => metric.type !== "Browser")
            .map((metric) => ({ pid: metric.pid, type: metric.type, name: metric.name ?? null })),
        })}\n`,
      );
      app.exit(1);
      return;
    }
    process.stdout.write(`${JSON.stringify({ event: "electron-browser-smoke.passed" })}\n`);
    app.quit();
  },
  (error: unknown) => {
    smokeFinished = true;
    clearInterval(smokeLiveness);
    process.stderr.write(
      `${JSON.stringify({
        event: "electron-browser-smoke.failed",
        message: error instanceof Error ? error.stack : String(error),
      })}\n`,
    );
    app.exit(1);
  },
);

async function run(): Promise<void> {
  await app.whenReady();
  if (process.env.OPENSTEER_IDLE_CPU_SMOKE === "1") {
    progress("idle-cpu-and-lifecycle");
    await idleCpuPhase();
    return;
  }
  progress("app-ready");
  // Keep Electron alive before the first asynchronous filesystem operation.
  // A headless process with no WebContents can otherwise exit before the smoke
  // reaches the security assertions.
  const shell = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    },
  });
  const shellRoot = await mkdtemp(path.join(tmpdir(), "opensteer-shell-smoke-"));
  await mkdir(path.join(shellRoot, "assets"));
  await writeFile(
    path.join(shellRoot, "index.html"),
    '<!doctype html><meta charset="utf-8"><title>Opensteer shell</title><script>globalThis.inlineScriptRan=true</script><script type="module" src="/assets/shell.js"></script>',
  );
  await writeFile(
    path.join(shellRoot, "assets", "shell.js"),
    "globalThis.bundledScriptRan = true;",
  );
  const uninstallAppProtocol = installDesktopAppProtocol(protocol, shellRoot);
  const shellPolicy = new DesktopAppOriginPolicy();
  configureDesktopSession(session.defaultSession, shellPolicy, null, smokeDownloads);
  shell.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  shell.webContents.on("will-navigate", (event, url) => {
    if (!shellPolicy.allowsNavigation(url)) event.preventDefault();
  });
  await shell.loadURL(desktopAppEntryUrl);
  const shellSecurity = (await shell.webContents.executeJavaScript(`(async () => ({
    bundledScriptRan: globalThis.bundledScriptRan === true,
    externalNetworkBlocked: await fetch("http://127.0.0.1:9/v1/leak").then(() => false, () => true),
    inlineScriptBlocked: globalThis.inlineScriptRan !== true,
    nodeHidden: typeof require === "undefined" && typeof process === "undefined",
    origin: location.origin,
    popupBlocked: window.open("https://attacker.example", "_blank") === null,
    permissionDenied: await new Promise((resolve) => navigator.geolocation.getCurrentPosition(
      () => resolve(false),
      () => resolve(true),
    )),
  }))()`)) as Record<string, unknown>;
  if (
    shellSecurity.origin !== "app://opensteer" ||
    shellSecurity.bundledScriptRan !== true ||
    shellSecurity.externalNetworkBlocked !== true ||
    shellSecurity.inlineScriptBlocked !== true ||
    shellSecurity.nodeHidden !== true ||
    shellSecurity.popupBlocked !== true ||
    shellSecurity.permissionDenied !== true
  ) {
    throw new Error(`Electron shell security mismatch: ${JSON.stringify(shellSecurity)}`);
  }
  shell.destroy();
  uninstallAppProtocol();
  await rm(shellRoot, { force: true, recursive: true });
  if (BrowserWindow.getAllWindows().length !== 0) {
    throw new Error("Electron shell security smoke left a native window open.");
  }
  progress("shell-security-passed");
  // A site's icon, served without a type as many servers do: the bytes say what it is.
  const sitePixels = Buffer.alloc(32 * 32 * 4, 255);
  const siteIcon = nativeImage.createFromBitmap(sitePixels, { width: 32, height: 32 }).toPNG();
  const server = createServer((request, response) => {
    if (request.url === "/favicon.ico") {
      response.writeHead(200).end(siteIcon);
      return;
    }
    if (request.url === "/icon.svg") {
      response
        .writeHead(200, { "content-type": "image/svg+xml" })
        .end(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>.background { fill: #00ff00; }</style><rect class="background" width="32" height="32"/></svg>',
        );
      return;
    }
    if (request.url === "/host-cookie-set") {
      response
        .writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "opensteer-host-smoke=authenticated; HttpOnly; Path=/; SameSite=Lax",
        })
        .end('{"ok":true}');
      return;
    }
    if (request.url === "/host-cookie-check") {
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ cookie: request.headers.cookie ?? "" }));
      return;
    }
    if (new URL(request.url ?? "/", "http://fixture").pathname === "/slow-load") {
      // A document that commits and draws at once and loads for three seconds more.
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.write(
        `<!doctype html><title>Slow load</title><body style="margin:0;background:#00c000"><p>Loading</p>${" ".repeat(2_048)}`,
      );
      const end = setTimeout(() => response.end("<p>Loaded</p></body>"), 3_000);
      response.on("close", () => clearTimeout(end));
      return;
    }
    if (new URL(request.url ?? "/", "http://fixture").pathname === "/follow") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(followPage);
      return;
    }
    response
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(
        request.url === "/popup"
          ? "<!doctype html><title>Popup</title><p>Popup</p>"
          : "<!doctype html><title>Electron browser smoke</title><p id=state>Ready</p>",
      );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  progress("server-listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Smoke server address is missing.");
  const origin = `http://127.0.0.1:${address.port}`;
  const hostNetwork = new ElectronHostNetwork();
  const cookieDeployment = "dep_00000000-0000-4000-8000-000000000001";
  const setCookie = await hostNetwork.partitionFetch(
    cookieDeployment,
    new URL("/host-cookie-set", origin),
    { credentials: "include", method: "POST" },
  );
  if (!setCookie.ok) throw new Error("Electron Host session did not accept its cookie response.");
  const checkedCookie = (await (
    await hostNetwork.partitionFetch(cookieDeployment, new URL("/host-cookie-check", origin), {
      credentials: "include",
      method: "GET",
    })
  ).json()) as { cookie?: unknown };
  if (
    typeof checkedCookie.cookie !== "string" ||
    !checkedCookie.cookie.includes("opensteer-host-smoke=authenticated")
  ) {
    throw new Error("Electron Host session did not retain its HttpOnly cookie.");
  }
  await hostNetwork.clearDeploymentSession(cookieDeployment);
  progress("host-session-cookie-passed");
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000002");
  const request: BrowserLaunchRequest = {
    initialViewport: { devicePixelRatio: 1, height: 600, width: 800 },
    partitionKey: "profile:bpr_00000000-0000-4000-8000-000000000001",
    sessionId,
    storage: { kind: "guest" },
  };
  const launcher = new ElectronBrowserLauncher({
    downloads: smokeDownloads,
    pagePolicyPreloadPath: path.join(import.meta.dirname, "browser-page-preload.cjs"),
  });
  let first = await launcher.launch(request);
  if (
    BrowserWindow.getAllWindows().length !== 0 ||
    BaseWindow.getAllWindows().some(
      (candidate) => candidate.isVisible() && candidate.getOpacity() !== 0,
    )
  ) {
    throw new Error("Unpresented runtime exposed a standalone page window.");
  }
  progress("first-launched");
  const firstPage = first.context.pages()[0];
  if (!firstPage) throw new Error("Electron browser did not create its root page.");
  // Production wiring: the session's router owns the root page, and every page
  // the ledger registers, a tab the person opens included, is claimed for it.
  const cdpRouter = new SessionCdpRouter(first.cdp);
  const sessionFiles = new SessionFiles(
    path.join(await mkdtemp(path.join(tmpdir(), "opensteer-smoke-files-")), sessionId),
  );
  let ledger = new SurfaceLedger(first.context, {
    claimTarget: (targetId) => cdpRouter.claimTarget(sessionId, targetId),
    initialViewport: request.initialViewport,
  });
  const firstLedger = ledger;
  cdpRouter.registerSession(
    sessionId,
    await firstPage.targetId(),
    (targetId) => firstLedger.resolveTarget(targetId),
    sessionFiles.root,
  );
  await ledger.start();
  progress("first-ledger-started");
  const platformCdp = await firstPage.cdp();
  await platformCdp.send("Page.navigate", { url: origin });
  await waitFor(() => firstPage.url() === `${origin}/`);
  await waitFor(() =>
    ledger
      .snapshot()
      .some(
        (surface) =>
          surface.openerId == null &&
          surface.title === "Electron browser smoke" &&
          surface.url === `${origin}/`,
      ),
  );
  progress("first-navigated");
  // The tab names its site's icon, fetched by Electron's own browser.
  await waitFor(() =>
    ledger
      .snapshot()
      .some(
        (surface) =>
          surface.url === `${origin}/` &&
          surface.favicon !== undefined &&
          nativeImage.createFromDataURL(surface.favicon).toBitmap().equals(sitePixels),
      ),
  );
  progress("site-icon-read");
  const rasterIcon = ledger.snapshot().find((surface) => surface.url === `${origin}/`)?.favicon;
  const svgPixels = Buffer.alloc(32 * 32 * 4);
  for (let index = 0; index < svgPixels.length; index += 4) {
    svgPixels[index + 1] = 255;
    svgPixels[index + 3] = 255;
  }
  await platformCdp.send("Runtime.evaluate", {
    expression: `(() => {
      const policy=document.createElement('meta');policy.httpEquiv='Content-Security-Policy';policy.content="default-src 'none'; img-src *";document.head.append(policy);
      const link=document.createElement('link');link.rel='icon';link.href=${JSON.stringify(`http://localhost:${address.port}/icon.svg`)};document.head.append(link);
    })()`,
  });
  const pageFetch = await platformCdp.send<{ result: { value: boolean } }>("Runtime.evaluate", {
    expression: `fetch(${JSON.stringify(`http://localhost:${address.port}/icon.svg`)}, {mode:'no-cors'}).then(()=>false,()=>true)`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (pageFetch.result.value !== true) throw new Error("Page CSP did not block the icon fetch.");
  await waitFor(() =>
    ledger
      .snapshot()
      .some(
        (surface) =>
          surface.url === `${origin}/` &&
          surface.favicon !== undefined &&
          nativeImage.createFromDataURL(surface.favicon).toBitmap().equals(svgPixels),
      ),
  );
  const vectorIcon = ledger.snapshot().find((surface) => surface.url === `${origin}/`)?.favicon;
  progress("cross-site-svg-csp-read");
  /**
   * The root tab at `url`, loaded, as a person sees it before they act on it. Chromium can report
   * a document's commit before it takes commands for it ("Not attached to an active page", the
   * walker's run 2 on 4ecf539ae, a command sent as the ledger listed the address); the ledger
   * reads the tab's history again when its loading stops.
   */
  const rootLoaded = (url: string) =>
    waitFor(() =>
      ledger
        .snapshot()
        .some((surface) => surface.openerId == null && surface.url === url && !surface.loading),
    );
  await platformCdp.send("Page.navigate", { url: `${origin}/history` });
  await rootLoaded(`${origin}/history`);
  const history = (await platformCdp.send("Page.getNavigationHistory")) as {
    currentIndex?: unknown;
    entries?: Array<{ id?: unknown }>;
  };
  const previousEntry = history.entries?.[Number(history.currentIndex) - 1]?.id;
  if (!Number.isInteger(previousEntry)) throw new Error("Electron browser history is missing.");
  await platformCdp.send("Page.navigateToHistoryEntry", {
    entryId: previousEntry,
  });
  await waitFor(() => firstPage.url() === `${origin}/`);
  await rootLoaded(`${origin}/`);
  progress("history-metadata-synchronized");
  const blockedNavigation = (await platformCdp.send("Page.navigate", {
    url: "file:///etc/passwd",
  })) as { errorText?: unknown };
  if (
    typeof blockedNavigation.errorText !== "string" ||
    !blockedNavigation.errorText.includes("ERR_BLOCKED_BY_CLIENT")
  ) {
    throw new Error("Electron browser did not block a local-file request.");
  }
  await platformCdp.send("Page.navigate", { url: origin });
  await waitFor(() => firstPage.url() === `${origin}/`);
  await rootLoaded(`${origin}/`);
  await platformCdp.send("Runtime.evaluate", {
    expression: `document.cookie = "session=electron-cookie; SameSite=Lax";
      localStorage.setItem("account", "desktop");`,
  });
  progress("simple-storage-written");
  await platformCdp.send("Runtime.evaluate", {
    awaitPromise: true,
    expression: `new Promise((resolve, reject) => {
      const opening = indexedDB.open("opensteer-electron", 1);
      opening.onupgradeneeded = () => opening.result.createObjectStore("tokens");
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const database = opening.result;
        const transaction = database.transaction("tokens", "readwrite");
        transaction.objectStore("tokens").put({ token: "portable", count: 2n }, "access");
        transaction.onerror = () => reject(transaction.error);
        transaction.oncomplete = () => {
          database.close();
          resolve(true);
        };
      };
    })`,
  });
  progress("indexed-db-written");
  await platformCdp.send("Runtime.evaluate", {
    expression: 'window.open("/popup", "_blank") !== null',
    returnByValue: true,
  });
  progress("popup-requested");
  await waitFor(() => ledger.snapshot().length === 2);
  progress("popup-opened");
  const rootSurface = ledger.snapshot().find((surface) => surface.openerId == null);
  if (!rootSurface) throw new Error("Electron browser root surface is missing.");
  await ledger.activate(rootSurface.id);

  const agentCdp = await first.cdp.attach(await firstPage.targetId());
  await agentCdp.send("Page.enable");
  const title = asEvaluationValue(
    await agentCdp.send("Runtime.evaluate", {
      expression: "document.title",
      returnByValue: true,
    }),
  );
  if (title !== "Electron browser smoke") throw new Error("Agent CDP did not control the page.");
  const readViewport = async () =>
    asEvaluationValue(
      await platformCdp.send("Runtime.evaluate", {
        expression: "({ height: window.innerHeight, width: window.innerWidth })",
        returnByValue: true,
      }),
    ) as { height?: unknown; width?: unknown };
  const restingViewport = await readViewport();
  if (restingViewport.height !== 600 || restingViewport.width !== 800) {
    throw new Error(`Electron resting viewport mismatch: ${JSON.stringify(restingViewport)}`);
  }
  progress("agent-cdp-ready");

  // A channel's command never reaches Chromium ahead of that channel's own
  // enable of its domain, even while the enable waits behind another
  // channel's disable. Profiler.start fails while Profiler is not enabled.
  const profilerProbe = await first.cdp.attach(await firstPage.targetId());
  const startedDisabled = await profilerProbe.send("Profiler.start").then(
    () => null,
    (error: unknown) => error,
  );
  if (!(startedDisabled instanceof Error)) {
    throw new Error(
      "Profiler.start ran without an enabled Profiler; the order probe proves nothing.",
    );
  }
  // The platform's own record of every script and world, kept from before the
  // profile starts, so a returned profile can be checked without the guard.
  const platformScripts = new PlatformScripts();
  const recordContext = (parameters: unknown) =>
    platformScripts.observe("Runtime.executionContextCreated", parameters);
  const recordScript = (parameters: unknown) =>
    platformScripts.observe("Debugger.scriptParsed", parameters);
  platformCdp.on("Runtime.executionContextCreated", recordContext);
  platformCdp.on("Debugger.scriptParsed", recordScript);
  // Enabling again reports every context the page has, with its world's name.
  await platformCdp.send("Runtime.disable");
  await platformCdp.send("Runtime.enable");
  await platformCdp.send("Debugger.enable");
  await platformCdp.send("Debugger.setSkipAllPauses", { skip: true });
  const profilerOwner = await first.cdp.attach(await firstPage.targetId());
  await profilerOwner.send("Profiler.enable");
  const released = profilerOwner.close();
  const enabled = profilerProbe.send("Profiler.enable");
  const started = profilerProbe.send("Profiler.start");
  await Promise.all([released, enabled, started]);
  // What this profile holds is whatever V8 sampled while the probe waited: on
  // a busy machine that can be Opensteer's own worlds, which the guard must
  // refuse. Either outcome keeps the contract; anything else breaks it.
  const stopped = await profilerProbe.send("Profiler.stop").then(
    (result: unknown) => ({ result }),
    (error: unknown) => ({ error }),
  );
  const outcome = assertProfileContract(stopped, platformScripts);
  process.stdout.write(`${JSON.stringify({ event: "electron-browser-smoke.profile", outcome })}\n`);
  await profilerProbe.close();
  await platformCdp.send("Debugger.setSkipAllPauses", { skip: false });
  await platformCdp.send("Debugger.disable");
  platformCdp.off("Runtime.executionContextCreated", recordContext);
  platformCdp.off("Debugger.scriptParsed", recordScript);
  progress("domain-order-kept");

  // The profile's private inventory keeps Debugger on in the page; it must
  // never pause it. A debugger statement runs straight through.
  const pageValue = async (expression: string) =>
    asEvaluationValue(
      await platformCdp.send("Runtime.evaluate", { expression, returnByValue: true }),
    );
  /** A profile is returned or refused in the agent's words; its frames were checked above. */
  const stopKeepsAgentWords = async (channel: { send(method: string): Promise<unknown> }) => {
    const refused = await channel.send("Profiler.stop").then(
      () => null,
      (error: unknown) => error as { code?: unknown; message?: unknown },
    );
    if (refused && (refused.code !== "forbidden" || refused.message !== refusedProfileMessage))
      throw new Error(`Profiler.stop failed: ${String(refused.message)}`);
  };
  const profiled = await first.cdp.attach(await firstPage.targetId());
  await profiled.send("Profiler.enable");
  await profiled.send("Profiler.start");
  await pageValue(
    "window.pausedThrough = false; setTimeout(() => { debugger; window.pausedThrough = true; }, 0); true",
  );
  await waitForAsync(async () => (await pageValue("window.pausedThrough")) === true, 5_000);
  await stopKeepsAgentWords(profiled);
  await profiled.close();
  progress("profile-never-pauses-page");

  // An agent's own breakpoint, set before its profile starts, still pauses
  // for that agent: the inventory's skipping is its session's alone.
  await pageValue(
    "window.breakHere = function breakHere() {\n  return 1;\n};\n//# sourceURL=smoke-break.js",
  );
  const debuggee = await first.cdp.attach(await firstPage.targetId());
  let pausedAt: unknown = null;
  debuggee.onEvent((method, parameters) => {
    if (method === "Debugger.paused") pausedAt = parameters;
  });
  await debuggee.send("Debugger.enable");
  await debuggee.send("Debugger.setBreakpointByUrl", { url: "smoke-break.js", lineNumber: 1 });
  await debuggee.send("Profiler.enable");
  await debuggee.send("Profiler.start");
  await pageValue("setTimeout(() => window.breakHere(), 0); true");
  await waitFor(() => pausedAt !== null, 5_000);
  await debuggee.send("Debugger.resume");
  await stopKeepsAgentWords(debuggee);
  await debuggee.send("Debugger.disable");
  await debuggee.close();
  progress("agent-breakpoint-kept");

  // Exercise the same controller path used by remote Web and Electron panels,
  // not only Electron's raw debugger mechanics.
  const routedMessages: BrowserRuntimeServerMessage[] = [];
  const controller = new BrowserController({
    cdpRouter,
    claims: BrowserAttachTicketClaimsSchema.parse({
      operationExpiresAt: new Date(Date.now() + 18_000).toISOString(),
      remainingBudgetMs: 18_000,
      wireVersion: 2,
      // An editing session, as the Electron panel's: its contexts are what a paste is made for.
      editingVersion: 2,
      clipboard: false,
      access: "read-write",
      audience: "opensteer-browser-runtime",
      creationOrigin: "person",
      expiresAt: "2030-01-01T00:05:00.000Z",
      identity: { kind: "fresh" },
      issuedAt: "2030-01-01T00:00:00.000Z",
      nonce: "nonce_0123456789abcdef",
      runtimeId: "electron-smoke",
      sessionId: request.sessionId,
      subject: "electron-smoke",
    }),
    files: sessionFiles,
    replaceSiteCookies: (site, cookies, deadline) =>
      first.replaceSiteCookies(site, cookies, deadline),
    signIns: new HostSignIns({ authority: undefined, runtimeId: "electron-smoke" }),
    ledger,
    sink: {
      sendServer: async (message) => {
        routedMessages.push(message);
      },
    },
  });
  await controller.start();
  await controller.handle({ type: "stream.subscribe" });
  await controller.handle({
    height: 480,
    surfaceId: rootSurface.id,
    type: "viewport.set",
    width: 640,
  });
  const panelViewport = await readViewport();
  if (panelViewport.height !== 480 || panelViewport.width !== 640) {
    throw new Error(`Electron panel viewport mismatch: ${JSON.stringify(panelViewport)}`);
  }

  const attachRequestId = "00000000-0000-4000-8000-000000000003";
  await controller.handle({
    command: {
      method: "Target.attachToTarget",
      parameters: { targetId: await firstPage.targetId() },
    },
    requestId: attachRequestId,
    type: "cdp.command",
  });
  const attached = routedMessages.find(
    (message) => message.type === "cdp.result" && message.requestId === attachRequestId,
  );
  const routedSessionId =
    attached?.type === "cdp.result" &&
    attached.result &&
    typeof attached.result === "object" &&
    typeof (attached.result as { sessionId?: unknown }).sessionId === "string"
      ? (attached.result as { sessionId: string }).sessionId
      : null;
  if (!routedSessionId) throw new Error("Electron controller did not attach agent CDP.");
  await controller.handle({
    command: {
      method: "Emulation.setDeviceMetricsOverride",
      parameters: {
        deviceScaleFactor: 1,
        height: 400,
        mobile: false,
        width: 500,
      },
      sessionId: routedSessionId,
    },
    requestId: "00000000-0000-4000-8000-000000000004",
    type: "cdp.command",
  });
  await waitForAsync(async () => {
    const viewport = await readViewport();
    return viewport.height === 400 && viewport.width === 500;
  });
  const routedAgentViewport = await readViewport();
  if (routedAgentViewport.height !== 400 || routedAgentViewport.width !== 500) {
    throw new Error(
      `Electron routed agent viewport mismatch: ${JSON.stringify(routedAgentViewport)}`,
    );
  }
  await controller.handle({
    command: {
      method: "Emulation.clearDeviceMetricsOverride",
      sessionId: routedSessionId,
    },
    requestId: "00000000-0000-4000-8000-000000000005",
    type: "cdp.command",
  });
  await waitForAsync(async () => {
    const viewport = await readViewport();
    return viewport.height === 480 && viewport.width === 640;
  });
  const routedRestoredViewport = await readViewport();
  if (routedRestoredViewport.height !== 480 || routedRestoredViewport.width !== 640) {
    throw new Error(
      `Electron routed viewport was not restored: ${JSON.stringify({ viewport: routedRestoredViewport, errors: routedMessages.filter((message) => message.type === "cdp.error") })}`,
    );
  }
  // Files reach Electron pages exactly as they reach Chromium: staged over the
  // session's own CDP channel, then handed to a real input and to the chooser a
  // page button opens. Paths outside the session's folder are refused.
  const routed = async (
    method: string,
    parameters?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<unknown> => {
    const requestId = randomUUID();
    await controller.handle({
      command: {
        method,
        ...(parameters ? { parameters } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
      requestId,
      type: "cdp.command",
    });
    const reply = routedMessages.find(
      (message) =>
        (message.type === "cdp.result" || message.type === "cdp.error") &&
        message.requestId === requestId,
    );
    if (reply?.type === "cdp.error") throw new Error(reply.error.message);
    if (reply?.type !== "cdp.result") throw new Error(`${method} was not answered.`);
    return reply.result;
  };
  const upload = randomBytes(600_001);
  const uploadId = randomUUID();
  let stagedPath: string | undefined;
  for (let offset = 0; offset < upload.byteLength; offset += 256 * 1_024) {
    const part = upload.subarray(offset, offset + 256 * 1_024);
    const last = offset + part.byteLength >= upload.byteLength;
    const result = (await routed(stageFileMethod, {
      data: part.toString("base64"),
      fileId: uploadId,
      name: "listing photo.png",
      offset,
      ...(last ? { size: upload.byteLength } : {}),
    })) as { path?: string };
    if (last) stagedPath = result.path;
  }
  if (!stagedPath?.startsWith(`${sessionFiles.root}${path.sep}`)) {
    throw new Error(`Electron staging returned ${String(stagedPath)}`);
  }
  await routed(
    "Runtime.evaluate",
    {
      awaitPromise: true,
      expression: `(() => {
        document.body.insertAdjacentHTML("beforeend", '<div id="files-check"><input id="single" type="file"><input id="hidden" type="file" style="display:none"><button id="choose" style="position:fixed;left:10px;top:10px;width:160px;height:48px;z-index:2147483647">Add photos</button></div>');
        window.received = {};
        const sum = async (file) => {
          const bytes = new Uint8Array(await file.arrayBuffer());
          let hash = 0;
          for (const byte of bytes) hash = (hash * 31 + byte) >>> 0;
          return { hash, name: file.name, size: file.size };
        };
        for (const id of ["single", "hidden"]) {
          document.getElementById(id).addEventListener("change", async (event) => {
            window.received[id] = { files: await Promise.all([...event.target.files].map(sum)), trusted: event.isTrusted };
          });
        }
        document.getElementById("choose").addEventListener("click", () => document.getElementById("hidden").click());
      })()`,
    },
    routedSessionId,
  );
  const single = (await routed(
    "Runtime.evaluate",
    { expression: "document.getElementById('single')" },
    routedSessionId,
  )) as { result: { objectId?: string } };
  await routed(
    "DOM.setFileInputFiles",
    { files: [stagedPath], objectId: single.result.objectId },
    routedSessionId,
  );
  await routed("Page.enable", {}, routedSessionId);
  await routed("Page.setInterceptFileChooserDialog", { enabled: true }, routedSessionId);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await routed(
      "Input.dispatchMouseEvent",
      { button: "left", clickCount: 1, type, x: 90, y: 34 },
      routedSessionId,
    );
  }
  await waitFor(() =>
    routedMessages.some(
      (message) =>
        message.type === "cdp.event" &&
        message.event.method === "Page.fileChooserOpened" &&
        message.event.sessionId === routedSessionId,
    ),
  );
  const chooserEvent = routedMessages.find(
    (message) => message.type === "cdp.event" && message.event.method === "Page.fileChooserOpened",
  );
  const backendNodeId =
    chooserEvent?.type === "cdp.event" ? chooserEvent.event.parameters.backendNodeId : undefined;
  await routed("DOM.setFileInputFiles", { backendNodeId, files: [stagedPath] }, routedSessionId);
  await routed("Page.setInterceptFileChooserDialog", { enabled: false }, routedSessionId);
  let received: Record<
    string,
    { files: { hash: number; name: string; size: number }[]; trusted: boolean }
  > = {};
  const deadline = Date.now() + 10_000;
  while (!(received.single && received.hidden)) {
    if (Date.now() > deadline)
      throw new Error(`Electron files did not arrive: ${JSON.stringify(received)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    received = (
      (await routed(
        "Runtime.evaluate",
        { expression: "window.received", returnByValue: true },
        routedSessionId,
      )) as { result: { value: typeof received } }
    ).result.value;
  }
  let expectedHash = 0;
  for (const byte of upload) expectedHash = (expectedHash * 31 + byte) >>> 0;
  for (const id of ["single", "hidden"] as const) {
    const [file] = received[id]?.files ?? [];
    if (
      received[id]?.trusted !== true ||
      file?.name !== "listing photo.png" ||
      file.size !== upload.byteLength ||
      file.hash !== expectedHash
    ) {
      throw new Error(`Electron ${id} received ${JSON.stringify(received[id])}`);
    }
  }
  const refused = await routed(
    "DOM.setFileInputFiles",
    { files: ["/etc/hosts"], objectId: single.result.objectId },
    routedSessionId,
  ).then(
    () => null,
    (error: unknown) => error,
  );
  if (!(refused instanceof Error) || !refused.message.includes("staged for this Browser Session")) {
    throw new Error("Electron accepted a file outside the session's folder.");
  }
  await routed(
    "Runtime.evaluate",
    { expression: 'document.getElementById("files-check").remove()' },
    routedSessionId,
  );
  await sessionFiles.dispose();
  progress("session-files-delivered");

  // A maximized panel emulates larger than the hidden BaseWindow resting
  // bounds: the page lays out at that larger size.
  await controller.handle({
    height: 900,
    surfaceId: rootSurface.id,
    type: "viewport.set",
    width: 1440,
  });
  const grownViewport = await readViewport();
  if (grownViewport.height !== 900 || grownViewport.width !== 1440) {
    throw new Error(`Electron grown viewport mismatch: ${JSON.stringify(grownViewport)}`);
  }
  await controller.handle({
    height: 600,
    surfaceId: rootSurface.id,
    type: "viewport.set",
    width: 800,
  });
  progress("controller-viewport-passed");

  // The person and the agent act in one page at once. The agent's evaluation
  // waits in the page for the person's next click, then their next key; the
  // person's input reaches the page through the viewer's channel while it
  // waits. Serialized debugger commands would deadlock here.
  const rootTargetId = await firstPage.targetId();
  const readAwaiting = async () =>
    asEvaluationValue(
      await platformCdp.send("Runtime.evaluate", {
        expression: "document.body.dataset.awaiting ?? null",
        returnByValue: true,
      }),
    );
  await routed(
    "Runtime.evaluate",
    {
      expression: `(() => {
        document.getElementById("concurrency-field")?.remove();
        document.body.insertAdjacentHTML("beforeend", '<input id="concurrency-field" style="position:fixed;left:0;top:0;width:800px;height:600px;opacity:0.01;z-index:2147483647">');
      })()`,
    },
    routedSessionId,
  );
  const awaitPersonInput = (kind: "click" | "key") =>
    routed(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        expression: `new Promise((resolve) => {
          const field = document.getElementById("concurrency-field");
          const started = performance.now();
          field.addEventListener(${JSON.stringify(kind === "click" ? "mousedown" : "keydown")}, (event) => {
            resolve({ trusted: event.isTrusted, waitedMs: Math.round(performance.now() - started) });
          }, { once: true });
          document.body.dataset.awaiting = ${JSON.stringify(kind)};
        })`,
        returnByValue: true,
      },
      routedSessionId,
    );
  const concurrencyBoundMs = 5_000;
  const personActsWhileAgentWaits = async (
    kind: "click" | "key",
    act: () => Promise<void>,
  ): Promise<{
    personInputMs: number;
    resolvedMs: number;
    trusted: boolean;
  }> => {
    const waiting = awaitPersonInput(kind);
    await withTimeout(
      waitForAsync(async () => (await readAwaiting()) === kind),
      concurrencyBoundMs,
      {
        timeoutError: () =>
          new Error(`The viewer's channel waited behind the agent's pending evaluation (${kind}).`),
      },
    );
    const started = performance.now();
    await withTimeout(act(), concurrencyBoundMs, {
      timeoutError: () =>
        new Error(`The person's ${kind} waited behind the agent's pending evaluation.`),
    });
    const personInputMs = Math.round(performance.now() - started);
    const answered = asEvaluationValue(
      await withTimeout(waiting, concurrencyBoundMs, {
        timeoutError: () => new Error(`The agent's evaluation never saw the person's ${kind}.`),
      }),
    ) as { trusted?: unknown };
    const resolvedMs = Math.round(performance.now() - started);
    if (answered.trusted !== true) {
      throw new Error(`The agent saw an untrusted ${kind}: ${JSON.stringify(answered)}`);
    }
    return { personInputMs, resolvedMs, trusted: true };
  };
  const targetInfo = async (targetId: string) =>
    asRecord(asRecord(await routed("Target.getTargetInfo", { targetId })).targetInfo);
  const click = await personActsWhileAgentWaits("click", async () => {
    for (const action of ["down", "up"] as const) {
      await controller.handle({
        action,
        button: "left",
        clickCount: 1,
        // Aimed at the capture region as it is now, as a viewer's picture is.
        captureRevision: ledger.binding(rootSurface.id)?.page.capture?.read()?.revision,
        surfaceId: rootSurface.id,
        type: "input.pointer",
        viewportHeight: 600,
        viewportWidth: 800,
        x: 0.5,
        y: 0.5,
      });
    }
  });
  const afterClick = asRecord((await targetInfo(rootTargetId)).userActivity);
  if (afterClick.kind !== "click" || afterClick.sinceLastAgentCommand !== true) {
    throw new Error(`The agent did not learn of the person's click: ${JSON.stringify(afterClick)}`);
  }
  const key = await personActsWhileAgentWaits("key", async () => {
    for (const action of ["down", "up"] as const) {
      await controller.handle({
        action,
        code: "KeyQ",
        key: "q",
        modifiers: [],
        surfaceId: rootSurface.id,
        ...(action === "down" ? { text: "q" } : {}),
        type: "input.key",
      });
    }
  });
  const pasted = `electron-person-paste-${randomUUID()}`;
  await controller.handle({
    surfaceId: rootSurface.id,
    text: pasted,
    type: "clipboard.paste",
    contextId: await fieldContext(routedMessages, rootSurface.id),
  });
  const afterTyping = await targetInfo(rootTargetId);
  const typingActivity = asRecord(afterTyping.userActivity);
  if (
    typingActivity.kind !== "typing" ||
    typingActivity.sinceLastAgentCommand !== true ||
    JSON.stringify(afterTyping).includes(pasted) ||
    Object.keys(typingActivity).some(
      (field) => !["at", "kind", "sinceLastAgentCommand", "x", "y"].includes(field),
    )
  ) {
    throw new Error(
      `Person typing activity is wrong or leaks content: ${JSON.stringify(afterTyping)}`,
    );
  }
  const reattached = asRecord(
    await routed("Target.attachToTarget", {
      flatten: true,
      targetId: rootTargetId,
    }),
  );
  if (asRecord(reattached.userActivity).sinceLastAgentCommand !== true) {
    throw new Error(`Attach did not report unseen activity: ${JSON.stringify(reattached)}`);
  }
  const seenOnce = asRecord(
    await routed("Target.attachToTarget", {
      flatten: true,
      targetId: rootTargetId,
    }),
  );
  if (asRecord(seenOnce.userActivity).sinceLastAgentCommand !== false) {
    throw new Error(
      `Attach repeated activity the agent already heard: ${JSON.stringify(seenOnce)}`,
    );
  }
  const typedValue = asEvaluationValue(
    await routed(
      "Runtime.evaluate",
      {
        expression: 'document.getElementById("concurrency-field").value',
        returnByValue: true,
      },
      routedSessionId,
    ),
  );
  if (typeof typedValue !== "string" || !typedValue.includes(pasted)) {
    throw new Error(`The person's paste did not reach the page: ${JSON.stringify(typedValue)}`);
  }
  await routed(
    "Runtime.evaluate",
    { expression: 'document.getElementById("concurrency-field").remove()' },
    routedSessionId,
  );
  progress("concurrent-person-input-passed");

  // A tab the person opens starts at the size of their view, is visible to the
  // agent with its popups, and a Fit on it never resizes another page.
  await controller.handle({
    type: "surface.open",
    url: `${origin}/person`,
    viewport: { height: 700, width: 1_000 },
  });
  const personSurface = ledger.active();
  if (!personSurface || personSurface.surface.id === rootSurface.id) {
    throw new Error("The person's new tab did not open.");
  }
  await waitFor(() => personSurface.page.url() === `${origin}/person`);
  const listed = asRecord(await routed("Target.getTargets")).targetInfos;
  const listedPerson = (Array.isArray(listed) ? listed : [])
    .map(asRecord)
    .find((info) => info.targetId === personSurface.targetId);
  if (listedPerson?.surfaceId !== personSurface.surface.id) {
    throw new Error(`The agent cannot see the person's tab: ${JSON.stringify(listed)}`);
  }
  const personAttach = asRecord(
    await routed("Target.attachToTarget", {
      flatten: true,
      targetId: personSurface.targetId,
    }),
  );
  const personSessionId = personAttach.sessionId;
  if (typeof personSessionId !== "string" || personAttach.surfaceId !== personSurface.surface.id) {
    throw new Error(`The agent cannot attach to the person's tab: ${JSON.stringify(personAttach)}`);
  }
  const agentViewport = async (sessionId: string) =>
    asEvaluationValue(
      await routed(
        "Runtime.evaluate",
        {
          expression: "({ height: innerHeight, width: innerWidth })",
          returnByValue: true,
        },
        sessionId,
      ),
    ) as { height?: unknown; width?: unknown };
  const personStartSize = await agentViewport(personSessionId);
  if (personStartSize.width !== 1_000 || personStartSize.height !== 700) {
    throw new Error(
      `The person's tab did not start at their size: ${JSON.stringify(personStartSize)}`,
    );
  }
  await controller.handle({
    height: 650,
    surfaceId: personSurface.surface.id,
    type: "viewport.set",
    width: 900,
  });
  const personFitSize = await agentViewport(personSessionId);
  const rootAfterPersonFit = await readViewport();
  if (
    personFitSize.width !== 900 ||
    personFitSize.height !== 650 ||
    rootAfterPersonFit.width !== 800 ||
    rootAfterPersonFit.height !== 600
  ) {
    throw new Error(
      `Fit reached another page: ${JSON.stringify({ personFitSize, rootAfterPersonFit })}`,
    );
  }
  await routed(
    "Runtime.evaluate",
    {
      expression: `window.open(${JSON.stringify(`${origin}/popup`)}, "_blank") !== null`,
    },
    personSessionId,
  );
  let personPopupTargetId: string | null = null;
  await waitForAsync(async () => {
    const infos = asRecord(await routed("Target.getTargets")).targetInfos;
    const popup = (Array.isArray(infos) ? infos : [])
      .map(asRecord)
      .find((info) => info.openerId === personSurface.targetId);
    personPopupTargetId = typeof popup?.targetId === "string" ? popup.targetId : null;
    return personPopupTargetId !== null;
  });
  // Both agent- and person-opened popups are listed without changing selection.
  await routed("Target.attachToTarget", {
    flatten: true,
    targetId: personPopupTargetId,
  });
  if (ledger.active()?.surface.id !== personSurface.surface.id) {
    throw new Error("A popup the agent opened took the person's view.");
  }
  await personSurface.cdp.send("Runtime.evaluate", {
    expression: `document.addEventListener("click", () => window.open(${JSON.stringify(`${origin}/popup`)}, "_blank"), { once: true })`,
  });
  const popupsBeforeClick = ledger.snapshot().filter((surface) => surface.openerId != null).length;
  for (const action of ["down", "up"] as const) {
    await controller.handle({
      action,
      button: "left",
      clickCount: 1,
      captureRevision: personSurface.page.capture?.read()?.revision,
      surfaceId: personSurface.surface.id,
      // A viewer's input, as the Host stamps every one (`browser-service.ts`).
      targeted: true,
      type: "input.pointer",
      viewportHeight: 650,
      viewportWidth: 900,
      x: 0.5,
      y: 0.5,
    });
  }
  // The selection is read once the person's popup is there, never before it.
  await waitFor(
    () =>
      ledger.snapshot().filter((surface) => surface.openerId != null).length > popupsBeforeClick,
  );
  if (ledger.active()?.surface.id !== personSurface.surface.id)
    throw new Error("A popup changed the person's selection.");
  const openedPopup = ledger.snapshot().findLast((surface) => surface.openerId != null);
  const personOpenedPopup = openedPopup ? ledger.binding(openedPopup.id) : null;
  const personOpenedPopupInfo = personOpenedPopup
    ? asRecord(
        asRecord(
          await routed("Target.getTargetInfo", {
            targetId: personOpenedPopup.targetId,
          }),
        ).targetInfo,
      )
    : {};
  if (personOpenedPopupInfo.openerId !== personSurface.targetId) {
    throw new Error(
      `The popup in front is not the person's: ${JSON.stringify(personOpenedPopupInfo)}`,
    );
  }
  const created = asRecord(await routed("Target.createTarget", { url: "about:blank" }));
  if (typeof created.targetId !== "string") throw new Error("Target.createTarget failed.");
  const agentTab = asRecord(
    await routed("Target.attachToTarget", {
      flatten: true,
      targetId: created.targetId,
    }),
  );
  if (typeof agentTab.sessionId !== "string") throw new Error("Agent tab attach failed.");
  const agentTabSize = await agentViewport(agentTab.sessionId);
  if (
    agentTabSize.width !== request.initialViewport.width ||
    agentTabSize.height !== request.initialViewport.height
  ) {
    throw new Error(
      `The agent's tab did not start at the agent size: ${JSON.stringify(agentTabSize)}`,
    );
  }
  for (const surface of ledger.snapshot()) {
    if (surface.id === rootSurface.id || surface.openerId != null) continue;
    if (
      surface.id === personSurface.surface.id ||
      ledger.binding(surface.id)?.targetId === created.targetId
    ) {
      await controller.handle({ surfaceId: surface.id, type: "surface.close" });
    }
  }
  await controller.handle({
    surfaceId: rootSurface.id,
    type: "surface.activate",
  });
  progress("person-tab-shared-passed");

  const artifactDirectory =
    process.env.OPENSTEER_SHARED_BROWSER_E2E_ARTIFACT_DIR ??
    path.join(tmpdir(), "opensteer-shared-browser-e2e");
  await mkdir(artifactDirectory, { recursive: true });
  if (!rasterIcon || !vectorIcon) throw new Error("Missing verified icon artifacts.");
  await writeFile(
    path.join(artifactDirectory, "electron-site-icon.png"),
    nativeImage.createFromDataURL(rasterIcon).toPNG(),
  );
  await writeFile(
    path.join(artifactDirectory, "electron-cross-site-icon.png"),
    nativeImage.createFromDataURL(vectorIcon).toPNG(),
  );
  await writeFile(
    path.join(artifactDirectory, "electron-shared-browser.json"),
    `${JSON.stringify(
      {
        engine: "electron",
        versions: {
          chrome: process.versions.chrome,
          electron: process.versions.electron,
        },
        generatedAt: new Date().toISOString(),
        siteIcons: { width: 32, height: 32, decodedPixelsMatch: true, crossSiteSvgUnderCsp: true },
        concurrency: { boundMs: concurrencyBoundMs, click, key },
        activity: {
          afterClick,
          afterTyping: typingActivity,
          attachReportsUnseenOnce: true,
          omitsTypedContent: true,
        },
        personTab: {
          listedToAgent: true,
          attachedByAgent: true,
          startSize: personStartSize,
          fitSize: personFitSize,
          rootSizeAfterPersonFit: rootAfterPersonFit,
          popupListedToAgent: personPopupTargetId !== null,
          agentPopupStayedBehind: true,
          personPopupCameForward: true,
        },
        domainOrderKept: true,
        agentTab: { startSize: agentTabSize },
      },
      null,
      2,
    )}\n`,
  );
  await controller.handle({ type: "stream.unsubscribe" });
  await controller.close();
  await cdpRouter.close();

  let screencastFrames = 0;
  let agentScreencastFrames = 0;
  const removeAgentFrameListener = agentCdp.onEvent((method) => {
    if (method === "Page.screencastFrame") agentScreencastFrames += 1;
  });
  const removeFrameListener = platformCdp.onEvent((method, parameters) => {
    if (method !== "Page.screencastFrame") return;
    screencastFrames += 1;
    const sessionId = parameters.sessionId;
    if (typeof sessionId === "number") {
      void platformCdp.send("Page.screencastFrameAck", { sessionId });
    }
  });
  await agentCdp.send("Emulation.setDeviceMetricsOverride", {
    deviceScaleFactor: 1,
    height: 400,
    mobile: false,
    width: 500,
  });
  await platformCdp.send("Page.startScreencast", {
    format: "jpeg",
    quality: 60,
  });
  // A newly subscribed viewer must receive the current static page without a
  // native mount or a synthetic mutation to wake Chromium's compositor.
  await waitFor(() => screencastFrames > 0);
  const initialScreencastFrames = screencastFrames;
  await agentCdp.send("Runtime.evaluate", {
    expression: 'document.querySelector("#state").textContent = String(Math.random())',
  });
  await waitFor(() => screencastFrames > initialScreencastFrames);
  const emulatedViewport = await readViewport();
  if (emulatedViewport.height !== 400 || emulatedViewport.width !== 500) {
    throw new Error(`Electron emulated viewport mismatch: ${JSON.stringify(emulatedViewport)}`);
  }
  await agentCdp.send("Page.startScreencast", { format: "jpeg", quality: 20 });
  await agentCdp.send("Page.stopScreencast");
  const beforeMutation = screencastFrames;
  const agentFramesAfterStop = agentScreencastFrames;
  await agentCdp.send("Runtime.evaluate", {
    expression: 'document.querySelector("#state").textContent = String(Math.random())',
  });
  await waitFor(() => screencastFrames > beforeMutation);
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (agentScreencastFrames !== agentFramesAfterStop) {
    throw new Error("A stopped Electron CDP channel still received screencast frames.");
  }
  progress("screencast-multiplexed");
  await platformCdp.send("Page.stopScreencast");
  const viewportAfterStreaming = await readViewport();
  if (viewportAfterStreaming.height !== 400 || viewportAfterStreaming.width !== 500) {
    throw new Error(
      `Electron viewer changed agent emulation: ${JSON.stringify(viewportAfterStreaming)}`,
    );
  }
  await agentCdp.send("Emulation.clearDeviceMetricsOverride");
  await waitForAsync(async () => {
    const viewport = await readViewport();
    return viewport.height === 600 && viewport.width === 800;
  });
  const restoredViewport = await readViewport();
  if (restoredViewport.height !== 600 || restoredViewport.width !== 800) {
    throw new Error(
      `Electron resting viewport was not restored: ${JSON.stringify(restoredViewport)}`,
    );
  }
  removeFrameListener();
  removeAgentFrameListener();
  await agentCdp.close();

  // Portable legacy profile snapshots (`exportSnapshot` / `storage.kind: "legacy"`)
  // were removed in 2fa8004e2; native profile persistence is covered by profile-restore.
  await ledger.close();
  await first.close();
  await transportAgentSizePhase(origin);
  progress("transport-agent-size-passed");
  if (BaseWindow.getAllWindows().length !== 0) {
    throw new Error("Electron browser runtime left a resting renderer host open.");
  }
  server.closeAllConnections();
  server.close();
  await once(server, "close");
}

/*
 * A size reply can be valid only in memory and end the session on the wire;
 * the page can miss or keep the agent's size; views can miss sizedByAgent
 * changes; an override can disappear on navigation; Fit can fail to remove it.
 */
async function transportAgentSizePhase(origin: string): Promise<void> {
  const runtimeId = "electron-size-transport-smoke";
  const sessionId = BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`);
  const launcher = new ElectronBrowserLauncher({
    downloads: smokeDownloads,
    pagePolicyPreloadPath: path.join(import.meta.dirname, "browser-page-preload.cjs"),
  });
  const runtime = new BrowserRuntime({
    initialViewport: { devicePixelRatio: 1, height: 600, width: 800 },
    launcher,
    runtimeId,
    sessionFilesRoot: path.join(smokeProfile, "transport-session-files"),
    ticketVerifier: {
      verify: async (ticket) => {
        if (ticket !== "electron-size-smoke-ticket") throw new Error("Unexpected smoke ticket.");
        const now = Date.now();
        return BrowserAttachTicketClaimsSchema.parse({
          operationExpiresAt: new Date(Date.now() + 18_000).toISOString(),
          remainingBudgetMs: 18_000,
          wireVersion: 2,
          access: "read-write",
          audience: "opensteer-browser-runtime",
          creationOrigin: "person",
          expiresAt: new Date(now + 300_000).toISOString(),
          identity: { kind: "fresh" },
          issuedAt: new Date(now).toISOString(),
          nonce: "electron_size_smoke_nonce",
          runtimeId,
          sessionId,
          subject: "electron-size-smoke",
        });
      },
    },
  });
  const server = new BrowserRuntimeServer({ host: "127.0.0.1", port: 0, runtime });
  const frames: BrowserRuntimeServerMessage[] = [];
  const wireFrames: unknown[] = [];
  const steps: Array<{
    step: string;
    size: { width: number; height: number };
    sizedByAgent: boolean;
  }> = [];
  let socket: WebSocket | undefined;
  let refused: unknown;
  let closed = false;
  let failure: string | undefined;
  const healthy = () => {
    if (refused) throw new Error(`Runner bridge would refuse a frame: ${String(refused)}`);
    if (closed || socket?.readyState !== WebSocket.OPEN) {
      throw new Error("Browser Runtime socket closed during the agent size journey.");
    }
  };
  const until = (predicate: () => boolean) =>
    waitFor(() => {
      healthy();
      return predicate();
    });
  try {
    const address = await server.start();
    socket = new WebSocket(`ws://${address.host}:${address.port}/v1/browser`, {
      headers: { authorization: "Bearer electron-size-smoke-ticket" },
    });
    socket.on("message", (data, isBinary) => {
      if (isBinary) return;
      try {
        const frame: unknown = JSON.parse(String(data));
        wireFrames.push(frame);
        frames.push(BrowserRuntimeServerMessageSchema.parse(frame));
      } catch (error) {
        refused = error;
      }
    });
    socket.on("close", () => {
      closed = true;
    });
    socket.on("error", (error) => {
      refused = error;
    });
    await once(socket, "open");
    await until(() => frames.some((frame) => frame.type === "browser.snapshot"));
    const snapshot = frames.find((frame) => frame.type === "browser.snapshot");
    if (snapshot?.type !== "browser.snapshot") throw new Error("Runtime omitted its snapshot.");
    const surface = [...committedBrowserTabs(frames).rows.values()].find(
      (candidate) => candidate.openerId == null,
    );
    if (!surface) throw new Error("Runtime omitted the root surface.");

    const command = async (
      method: string,
      parameters?: Record<string, unknown>,
      pageSessionId?: string,
    ) => {
      healthy();
      const requestId = randomUUID();
      socket!.send(
        JSON.stringify({
          command: {
            method,
            ...(parameters ? { parameters } : {}),
            ...(pageSessionId ? { sessionId: pageSessionId } : {}),
          },
          requestId,
          type: "cdp.command",
        }),
      );
      await until(() =>
        frames.some(
          (frame) =>
            (frame.type === "cdp.result" || frame.type === "cdp.error") &&
            frame.requestId === requestId,
        ),
      );
      const reply = frames.find(
        (frame) =>
          (frame.type === "cdp.result" || frame.type === "cdp.error") &&
          frame.requestId === requestId,
      );
      if (reply?.type !== "cdp.result")
        throw new Error(`${method} failed: ${JSON.stringify(reply)}`);
      return reply;
    };
    const targets = await command("Target.getTargets");
    const targetId = asRecord(targets.result).rootTargetId;
    if (typeof targetId !== "string") throw new Error("Runtime omitted the root target.");
    const attach = async () => {
      const reply = await command("Target.attachToTarget", { flatten: true, targetId });
      const id = asRecord(reply.result).sessionId;
      if (typeof id !== "string") throw new Error("Target attach omitted its session ID.");
      return id;
    };
    let pageSessionId = await attach();
    await command("Page.navigate", { url: `${origin}/follow` }, pageSessionId);
    const evaluate = async (expression: string) =>
      asEvaluationValue(
        (await command("Runtime.evaluate", { expression, returnByValue: true }, pageSessionId))
          .result,
      );
    await waitForAsync(async () => (await evaluate("location.pathname")) === "/follow");
    const readSize = async () => {
      const value = asRecord(await evaluate("({ width: innerWidth, height: innerHeight })"));
      if (typeof value.width !== "number" || typeof value.height !== "number") {
        throw new Error(`Runtime did not return a page size: ${JSON.stringify(value)}`);
      }
      return { width: value.width, height: value.height };
    };
    const latestSurface = () => committedBrowserTabs(frames).rows.get(surface.id);
    const expectStep = async (
      step: string,
      width: number,
      height: number,
      sizedByAgent: boolean,
    ) => {
      const size = await readSize();
      if (size.width !== width || size.height !== height) {
        throw new Error(`${step} page size mismatch: ${JSON.stringify(size)}`);
      }
      const observed = latestSurface()?.sizedByAgent;
      if (observed !== sizedByAgent) {
        throw new Error(`${step} sizedByAgent mismatch: ${JSON.stringify(observed)}`);
      }
      const probe = await evaluate("1+1");
      if (probe !== 2) throw new Error(`${step} ordinary command failed: ${JSON.stringify(probe)}`);
      healthy();
      steps.push({ step, size, sizedByAgent: observed });
    };
    /**
     * A write the person makes has no reply, and the ledger announces the
     * agent's size gone before the page has its new size: wait for a later
     * geometry revision as well as the flag.
     */
    const expectSurface = async (after: number, sizedByAgent: boolean, beyondRevision = -1) => {
      await until(() => {
        const changed = latestSurface();
        return (
          frames.length > after &&
          changed?.sizedByAgent === sizedByAgent &&
          changed.geometryRevision > beyondRevision
        );
      });
    };
    const expectEmptyReply = (reply: Awaited<ReturnType<typeof command>>) => {
      if (
        Object.keys(reply).length !== 3 ||
        reply.type !== "cdp.result" ||
        JSON.stringify(reply.result) !== "{}"
      ) {
        throw new Error(`Size write did not return CDP's empty object: ${JSON.stringify(reply)}`);
      }
    };
    await expectStep("initial", 800, 600, false);
    const metrics = { deviceScaleFactor: 0, height: 900, mobile: false, width: 1_280 };
    let after = frames.length;
    expectEmptyReply(await command("Emulation.setDeviceMetricsOverride", metrics, pageSessionId));
    await expectSurface(after, true);
    await expectStep("agent set", 1_280, 900, true);
    expectEmptyReply(await command("Emulation.setDeviceMetricsOverride", metrics, pageSessionId));
    await expectStep("identical set", 1_280, 900, true);
    after = frames.length;
    expectEmptyReply(
      await command("Emulation.clearDeviceMetricsOverride", undefined, pageSessionId),
    );
    await expectSurface(after, false);
    await expectStep("agent clear", 800, 600, false);
    after = frames.length;
    expectEmptyReply(await command("Emulation.setDeviceMetricsOverride", metrics, pageSessionId));
    await expectSurface(after, true);
    await expectStep("set before detach", 1_280, 900, true);
    await command("Target.detachFromTarget", { sessionId: pageSessionId });
    pageSessionId = await attach();
    await expectStep("reattached before navigation", 1_280, 900, true);
    await command("Page.navigate", { url: `${origin}/history` }, pageSessionId);
    await waitForAsync(async () => (await evaluate("location.pathname")) === "/history");
    await command("Target.detachFromTarget", { sessionId: pageSessionId });
    pageSessionId = await attach();
    await expectStep("reattached after navigation", 1_280, 900, true);
    after = frames.length;
    const sizedRevision = latestSurface()?.geometryRevision ?? 0;
    socket.send(
      JSON.stringify({ type: "viewport.set", surfaceId: surface.id, width: 800, height: 600 }),
    );
    await expectSurface(after, false, sizedRevision);
    await expectStep("person Fit", 800, 600, false);
    const info = await command("Target.getTargetInfo", { targetId });
    if (
      asRecord(asRecord(info.result).targetInfo).pageResize === undefined ||
      asRecord(asRecord(asRecord(info.result).targetInfo).pageResize).agentSizeRemoved !== true
    ) {
      throw new Error(`Fit did not report agentSizeRemoved: ${JSON.stringify(info.result)}`);
    }
    await expectStep("Fit target metadata", 800, 600, false);
    healthy();
  } catch (error) {
    failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
    throw error;
  } finally {
    try {
      const artifactDirectory =
        process.env.OPENSTEER_SHARED_BROWSER_E2E_ARTIFACT_DIR ??
        path.join(tmpdir(), "opensteer-shared-browser-e2e");
      await mkdir(artifactDirectory, { recursive: true });
      await writeFile(
        path.join(artifactDirectory, "electron-agent-size-transport.json"),
        `${JSON.stringify(
          {
            engine: "electron",
            generatedAt: new Date().toISOString(),
            versions: { chrome: process.versions.chrome, electron: process.versions.electron },
            frames: wireFrames,
            steps,
            ...(failure ? { failure } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } finally {
      socket?.terminate();
      try {
        await server.close();
      } finally {
        launcher.close();
      }
    }
  }
}

/**
 * A page with a styled scrollbar, a button beside it, a marker in its far
 * corner, the size it first laid out at, and a log of its resizes and of
 * every trusted pointer event.
 */
const followPage = `<!doctype html><meta charset="utf-8"><title>Follow view</title>
<style>
html,body{margin:0}
::-webkit-scrollbar{width:17px;height:17px;background:#ccc}
::-webkit-scrollbar-thumb{background:#888}
#tall{height:5000px}
#edge{position:fixed;top:40px;right:0;width:12px;height:40px;padding:0;border:0;background:#c00}
#corner{position:fixed;right:0;bottom:0;width:60px;height:60px;background:rgb(0,200,0)}
</style>
<div id="tall"><p id="state">Follow view</p></div>
<button id="edge" aria-label="Edge"></button><div id="corner"></div>
<script>
window.loadSize = { width: innerWidth, height: innerHeight };
window.resizes = [];
addEventListener("resize", () => resizes.push({ width: innerWidth, height: innerHeight }));
window.pointerLog = [];
for (const type of ["mousedown", "mouseup", "mousemove"]) {
  addEventListener(type, (event) => {
    if (event.isTrusted) pointerLog.push({ type, buttons: event.buttons, x: event.clientX, y: event.clientY, t: performance.now(), target: event.target.id || event.target.tagName });
  }, true);
}
</script>`;

function progress(stage: string, extra?: Record<string, unknown>): void {
  lastStage = stage;
  process.stdout.write(
    `${JSON.stringify({ event: "electron-browser-smoke.progress", stage, at: performance.now(), ...extra })}\n`,
  );
}

function asEvaluationValue(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const result = (value as { result?: unknown }).result;
  if (!result || typeof result !== "object") return undefined;
  return (result as { value?: unknown }).value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function waitForAsync(predicate: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Electron browser smoke condition timed out.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Electron browser smoke condition timed out.");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** The page's latest editing context once a field holds focus: a paste is made for it (CZ5). */
async function fieldContext(
  messages: readonly BrowserRuntimeServerMessage[],
  surfaceId: string,
): Promise<string> {
  let contextId: string | undefined;
  await waitFor(() => {
    const published = messages
      .filter((message) => message.type === "browser.editing" && message.surfaceId === surfaceId)
      .at(-1);
    contextId =
      published?.type === "browser.editing" && published.context.field !== null
        ? published.context.contextId
        : undefined;
    return contextId !== undefined;
  });
  return contextId!;
}
