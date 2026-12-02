/**
 * Headless Electron stealth & anti-detection smoke test.
 *
 * Verifies all root architectural stealth guarantees on the real Electron 45
 * runtime with Opensteer's full ElectronBrowserLauncher + SurfaceLedger +
 * PageEditingObserver + PageStage stack:
 *   1. Human tabs stay 100% debugger-free (`debugger.isAttached() === false`)
 *      and `Runtime.enable`-free (`consoleSerializedStack === false`) across
 *      navigation, title reading, favicon reading, password/autofill editing
 *      observation, and window resizing.
 *   2. Agent CDP attach works without `Runtime.enable` (isolated-world eval
 *      keeps `consoleSerializedStack === false`) and auto-detaches the debugger
 *      as soon as the agent channel closes.
 *   3. `CredentialsContainer.prototype.get/create` remain genuine `[native code]`,
 *      `typeof PublicKeyCredential === "function"`, and Chromium's C++
 *      `Permissions-Policy` rejects WebAuthn with `NotAllowedError` (even when
 *      a server sends a malformed `Permissions-Policy` header).
 *   4. `Accept-CH` high-entropy Client Hints round-trip accurately from the
 *      single identity source and match `navigator.userAgentData` + all workers
 *      (DedicatedWorker, SharedWorker, ServiceWorker), with Chrome >= 156 and
 *      no `Electron/` or `Opensteer/` UA tokens.
 *   5. `PageStage` eliminates the split-pane `outerWidth` gap so
 *      `window.outerWidth === window.innerWidth` and
 *      `window.outerHeight === window.innerHeight`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { app, BaseWindow } from "electron";
import { SurfaceLedger } from "@opensteer/browser-runtime-core";
import { BrowserSessionIdSchema } from "@opensteer/protocol";
import {
  ElectronBrowserLauncher,
  electronPagePresentation,
} from "../src/browser/electron-browser-launcher.js";
import { PageStage } from "../src/browser/page-stage.js";

const tempUserData = mkdtempSync(path.join(tmpdir(), "opensteer-stealth-smoke-"));
app.setPath("userData", tempUserData);
app.commandLine.appendSwitch("headless");
app.commandLine.appendSwitch("disable-gpu");

const preloadPath = path.resolve(import.meta.dirname, "browser-page-preload.cjs");
const fixtureDir = path.resolve(import.meta.dirname, "../scripts/test-support");
const probeHtml = readFileSync(path.join(fixtureDir, "stealth-probe.html"), "utf8");
const snapshotJs = readFileSync(path.join(fixtureDir, "stealth-snapshot.js"), "utf8");
const onePixelPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#2563eb"/></svg>`;

function startProbeServer() {
  const receivedHeaders: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/probe.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(probeHtml);
      return;
    }
    if (url.pathname === "/snapshot.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(snapshotJs);
      return;
    }
    if (url.pathname === "/probe-sw.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(
        `importScripts("/snapshot.js");\n` +
          `self.addEventListener("install", () => self.skipWaiting());\n` +
          `self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));\n` +
          `self.addEventListener("message", (e) => {\n` +
          `  const port = e.ports[0];\n` +
          `  self.__probeSnapshot().then((v) => port.postMessage(v), (err) => port.postMessage({ error: String(err) }));\n` +
          `});\n`,
      );
      return;
    }
    if (url.pathname === "/probe-pixel.png") {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(onePixelPng);
      return;
    }
    if (url.pathname === "/favicon.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end(iconSvg);
      return;
    }
    if (url.pathname === "/accept-ch") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "accept-ch":
          "Sec-CH-UA-Arch, Sec-CH-UA-Bitness, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Model, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version, Sec-CH-UA-Full-Version",
      });
      res.end("<!doctype html><html><head><title>Accept-CH</title></head><body>ok</body></html>");
      return;
    }
    if (url.pathname === "/headers") {
      receivedHeaders.push({ ...req.headers });
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(req.headers));
      return;
    }
    if (url.pathname === "/malformed-policy") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "permissions-policy": "geolocation=(self), broken=",
      });
      res.end(
        "<!doctype html><html><head><title>Malformed Policy</title></head><body><script>" +
          "window.__checkWebAuthn = async () => { try { await navigator.credentials.get({ publicKey: { challenge: new Uint8Array(16) } }); return 'resolved'; } catch (e) { return e.name; } };" +
          "</script></body></html>",
      );
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  return new Promise<{
    origin: string;
    receivedHeaders: typeof receivedHeaders;
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        receivedHeaders,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 8000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const liveness = setInterval(() => undefined, 1_000);
let finished = false;
app.on("before-quit", (event) => {
  if (!finished) event.preventDefault();
});
const watchdog = setTimeout(() => {
  console.error("electron-browser-stealth-smoke timed out after 30s");
  finish(1);
}, 30_000);
watchdog.unref();

function finish(code: number): void {
  if (finished) return;
  finished = true;
  clearInterval(liveness);
  clearTimeout(watchdog);
  try {
    rmSync(tempUserData, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    /* Best-effort temp cleanup. */
  }
  app.exit(code);
}

void run().then(
  () => finish(0),
  (error: unknown) => {
    console.error(error);
    finish(1);
  },
);

async function run(): Promise<void> {
  await app.whenReady();
  const server = await startProbeServer();
  const launcher = new ElectronBrowserLauncher({
    downloads: { accept: () => undefined },
    pagePolicyPreloadPath: preloadPath,
  });
  await launcher.prepare();

  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000511");
  const browser = await launcher.launch({
    initialViewport: { width: 900, height: 650, devicePixelRatio: 1 },
    partitionKey: `session:${sessionId}`,
    sessionId,
    storage: { kind: "guest" },
  });
  const ledger = new SurfaceLedger(browser.context, {
    initialViewport: { width: 900, height: 650, devicePixelRatio: 1 },
    sessionId,
  });
  await ledger.start();

  const surface = ledger.snapshot()[0];
  assert(surface, "Expected initial browser surface");
  const binding = ledger.binding(surface.id);
  assert(binding, "Expected live surface binding");
  const presentation = electronPagePresentation(binding.page);
  assert(presentation, "Expected Electron presentation handle");
  const wc = presentation.view.webContents;

  // Start native preload editing transport (same transport PageEditingObserver uses on desktop).
  const editingEvents: string[] = [];
  assert(binding.page.nativeEditing, "Expected nativeEditing transport on ElectronBrowserPage");
  await binding.page.nativeEditing.start({
    personFill: true,
    personSave: true,
    initialRemote: false,
    onEvent: (_frameId, _contextId, payload) => editingEvents.push(payload),
    onFrameNavigated: () => undefined,
    onFrameDestroyed: () => undefined,
  });

  // Mount inside a PageStage child of a larger 1400x900 parent window (simulating split pane!).
  const parentWindow = new BaseWindow({ x: 100, y: 100, width: 1400, height: 900, show: false });
  parentWindow.showInactive();
  const stage = new PageStage(parentWindow, {
    isGroupFocused: () => true,
    onFocusChange: () => undefined,
    onOrdered: () => undefined,
  });
  let placed = false;
  presentation.mount(
    stage.window,
    { x: 260, y: 60, width: 900, height: 650 },
    (placement) => {
      stage.orderViews([presentation.view]);
      stage.update(placement.bounds, "front");
      placed = true;
    },
    false,
    { localOrigin: true, followsPerson: true, appWindow: parentWindow },
  );

  try {
    // 0. Assert zero debugger attached after launch + ledger + editing observer + stage mount!
    assert.equal(wc.debugger.isAttached(), false, "Debugger attached during idle human setup");

    // 1. Trigger Accept-CH opt-in on this origin, then navigate to stealth probe.
    await ledger.navigate(surface.id, `${server.origin}/accept-ch`);
    await waitFor(() => ledger.snapshot()[0]?.title === "Accept-CH", "Accept-CH title");
    assert.equal(wc.debugger.isAttached(), false, "Debugger attached during Accept-CH navigation");

    await ledger.navigate(surface.id, `${server.origin}/probe.html`);
    await waitFor(
      () => placed && ledger.snapshot()[0]?.title === "Opensteer stealth probe",
      "probe title",
    );
    // Wait for native favicon to resolve too (proving favicon observer stays debugger-free!).
    await waitFor(() => Boolean(ledger.faviconOf(surface.id)), "native favicon");
    assert.equal(
      wc.debugger.isAttached(),
      false,
      "Debugger attached during human navigation / title / favicon / editing observation",
    );

    // Wait for the compositor frame so Chromium's hit-test surface exists before sending input.
    await presentation.waitForPaint();
    // Locate #password in an isolated world so the test harness itself never trips main-world traps.
    const pwdPoint = (await wc.executeJavaScriptInIsolatedWorld(998, [
      {
        code: `(() => { const r = document.getElementById('password').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
      },
    ])) as { x: number; y: number };
    wc.sendInputEvent({
      type: "mouseDown",
      x: pwdPoint.x,
      y: pwdPoint.y,
      button: "left",
      clickCount: 1,
    });
    wc.sendInputEvent({
      type: "mouseUp",
      x: pwdPoint.x,
      y: pwdPoint.y,
      button: "left",
      clickCount: 1,
    });
    await waitFor(
      () => editingEvents.some((payload) => payload.includes('"kind":"person-fill"')),
      "native editing observer password binding",
      5000,
    );
    assert.equal(wc.debugger.isAttached(), false, "Debugger attached during password field click");

    // Fetch /headers from page to verify Accept-CH high-entropy Client Hints on wire!
    const wireHeaders = (await wc.executeJavaScript(
      `fetch(${JSON.stringify(`${server.origin}/headers`)}).then((r) => r.json())`,
    )) as Record<string, string>;

    // Run full anomalyco/browse stealth probe!
    const report = (await wc.executeJavaScript("window.__finishStealthProbe()")) as {
      workers: {
        window: {
          userAgent: string;
          highEntropy: {
            architecture: string;
            bitness: string;
            platform: string;
            platformVersion: string;
            uaFullVersion: string;
            fullVersionList: { brand: string; version: string }[];
          };
        };
        mismatches: unknown[];
      };
      window: {
        outer: [number, number];
        inner: [number, number];
        outerMinusInner: [number, number];
        zeroOuter: boolean;
      };
      native: Record<string, string>;
      artifacts: {
        extraGlobals: string[];
        automationGlobals: string[];
        documentAutomationKeys: string[];
        htmlAttributes: string[];
        unexpectedNodes: unknown[];
        trappedForeignCalls: unknown[];
        consoleSerializedStack: boolean;
        consoleSerializedStackAtFinish: boolean;
      };
      misc: {
        webdriver: boolean;
        publicKeyCredentialType: string;
        webauthnError: string;
        notificationPermissionConsistent: boolean;
      };
    };

    assert.equal(wc.debugger.isAttached(), false, "Debugger attached after stealth probe");

    // ---- Assertions on every single anti-bot signal ----
    // 1. Chrome 156+ UA without Electron/Opensteer tokens
    const chromeMatch = /Chrome\/(\d+)\./.exec(report.workers.window.userAgent);
    assert(
      chromeMatch && Number(chromeMatch[1]) >= 156,
      `Expected Chrome >= 156, got ${report.workers.window.userAgent}`,
    );
    assert(!report.workers.window.userAgent.includes("Electron/"), "UA leaked Electron token");
    assert(!report.workers.window.userAgent.includes("Opensteer/"), "UA leaked Opensteer token");

    // 2. Zero worker mismatches across Window / DedicatedWorker / SharedWorker / ServiceWorker
    //    (DedicatedWorker must match all keys including full languages; SharedWorker and
    //     ServiceWorker inherit Chromium's primary locale on multi-language macOS hosts).
    const significantMismatches = (
      report.workers.mismatches as Array<{
        scope: string;
        key: string;
        window: unknown;
        worker: unknown;
      }>
    ).filter(
      (entry) =>
        !(
          (entry.scope === "shared" || entry.scope === "service") &&
          entry.key === "languages" &&
          typeof entry.window === "string" &&
          typeof entry.worker === "string" &&
          entry.window.startsWith(entry.worker)
        ),
    );
    assert.deepEqual(
      significantMismatches,
      [],
      `Worker mismatches: ${JSON.stringify(significantMismatches)}`,
    );

    // 3. Accept-CH high-entropy headers populated and consistent with navigator.userAgentData
    assert(
      wireHeaders["sec-ch-ua-full-version-list"],
      `Missing sec-ch-ua-full-version-list: ${JSON.stringify(wireHeaders)}`,
    );
    assert(wireHeaders["sec-ch-ua-arch"], `Missing sec-ch-ua-arch: ${JSON.stringify(wireHeaders)}`);
    assert(
      wireHeaders["sec-ch-ua-bitness"],
      `Missing sec-ch-ua-bitness: ${JSON.stringify(wireHeaders)}`,
    );
    assert(
      wireHeaders["sec-ch-ua-platform"],
      `Missing sec-ch-ua-platform: ${JSON.stringify(wireHeaders)}`,
    );
    assert(
      wireHeaders["sec-ch-ua-full-version-list"].includes(
        report.workers.window.highEntropy.uaFullVersion,
      ),
      `Full version list header mismatch: ${wireHeaders["sec-ch-ua-full-version-list"]} vs ${report.workers.window.highEntropy.uaFullVersion}`,
    );

    // 4. Zero Runtime.enable / zero automation artifacts / zero foreign main-world calls
    assert.equal(
      report.artifacts.consoleSerializedStack,
      false,
      "consoleSerializedStack tripped on load",
    );
    assert.equal(
      report.artifacts.consoleSerializedStackAtFinish,
      false,
      "consoleSerializedStack tripped at finish",
    );
    assert.deepEqual(report.artifacts.automationGlobals, [], "Found automation globals");
    assert.deepEqual(report.artifacts.documentAutomationKeys, [], "Found document automation keys");
    assert.deepEqual(
      report.artifacts.extraGlobals,
      [],
      `Found extra window globals: ${JSON.stringify(report.artifacts.extraGlobals)}`,
    );
    assert.deepEqual(
      report.artifacts.unexpectedNodes,
      [],
      `Found unexpected DOM nodes: ${JSON.stringify(report.artifacts.unexpectedNodes)}`,
    );
    assert.deepEqual(
      report.artifacts.trappedForeignCalls,
      [],
      `Found trapped foreign calls: ${JSON.stringify(report.artifacts.trappedForeignCalls)}`,
    );

    // 5. All native checks pass (including CredentialsContainer.prototype.get/create!)
    for (const [name, status] of Object.entries(report.native)) {
      assert.equal(status, "native", `Native check failed for ${name}: ${status}`);
    }
    assert.equal(report.misc.webdriver, false, "navigator.webdriver is not false");
    assert.equal(
      report.misc.publicKeyCredentialType,
      "function",
      "PublicKeyCredential should be native function",
    );
    assert.equal(
      report.misc.webauthnError,
      "NotAllowedError",
      "WebAuthn should reject via C++ Permissions-Policy",
    );
    assert.equal(
      report.misc.notificationPermissionConsistent,
      true,
      "Notification permission inconsistent",
    );

    // 6. Split-pane outerWidth === innerWidth parity via PageStage, non-user-resizable
    //    yet programmatically resizable when Opensteer's pane layout changes!
    assert.equal(stage.window.isResizable(), false, "PageStage must not be user-resizable");
    if (process.platform === "darwin" || process.platform === "win32") {
      assert.equal(stage.window.isMovable(), false, "PageStage must not be user-movable");
    }
    assert.equal(
      report.window.zeroOuter,
      false,
      `outerWidth/outerHeight is zero: ${JSON.stringify(report.window)}`,
    );
    assert.deepEqual(
      report.window.outer,
      [900, 650],
      `Expected outer [900,650], got ${JSON.stringify(report.window.outer)}`,
    );
    assert.deepEqual(
      report.window.inner,
      [900, 650],
      `Expected inner [900,650], got ${JSON.stringify(report.window.inner)}`,
    );
    assert.deepEqual(
      report.window.outerMinusInner,
      [0, 0],
      `Expected outerMinusInner [0,0], got ${JSON.stringify(report.window.outerMinusInner)}`,
    );

    // Programmatic pane resize updates both PageStage and the page's outer/inner dimensions.
    presentation.setStage({ x: 260, y: 60, width: 720, height: 650 }, true);
    await waitFor(
      () => stage.window.getBounds().width === 720 && presentation.view.getBounds().width === 720,
      "PageStage programmatic resize",
    );
    await waitFor(async () => {
      const dims = (await wc.executeJavaScript(
        "[window.innerWidth, window.innerHeight, window.outerWidth, window.outerHeight]",
      )) as number[];
      return dims[0] === 720 && dims[1] === 650 && dims[2] === 720 && dims[3] === 650;
    }, "page inner/outer parity after PageStage resize");
    assert.equal(stage.window.isResizable(), false, "PageStage became resizable after setBounds");
    assert.equal(wc.debugger.isAttached(), false, "Debugger attached during PageStage resize");

    // 6b. Covering overlay mode keeps outerWidth === innerWidth and visibilityState === "visible".
    stage.update({ x: 260, y: 60, width: 720, height: 650 }, "covered");
    const coveredState = (await wc.executeJavaScript(
      "({ dims: [window.innerWidth, window.innerHeight, window.outerWidth, window.outerHeight], vis: document.visibilityState })",
    )) as { dims: number[]; vis: string };
    assert.deepEqual(
      coveredState.dims,
      [720, 650, 720, 650],
      "outer/inner parity broke while covered",
    );
    assert.equal(coveredState.vis, "visible", "visibilityState became hidden while covered");
    stage.update({ x: 260, y: 60, width: 720, height: 650 }, "front");
    assert.equal(
      wc.debugger.isAttached(),
      false,
      "Debugger attached during covered overlay toggle",
    );

    // 7. Agent attach WITHOUT Runtime.enable + auto-detach on close!
    const agent = await binding.page.agentCdp();
    assert.equal(
      wc.debugger.isAttached(),
      true,
      "Expected debugger attached while agent channel open",
    );
    const targetId = await binding.page.targetId();
    const world = (await agent.send("Page.createIsolatedWorld", {
      frameId: targetId,
      worldName: "__opensteer_stealth_check",
    })) as { executionContextId: number };
    const evalRes = (await agent.send("Runtime.evaluate", {
      contextId: world.executionContextId,
      expression: "document.title",
      returnByValue: true,
    })) as { result: { value: string } };
    assert.equal(evalRes.result.value, "Opensteer stealth probe");
    // Even WITH agent attached & running isolated-world JS, Runtime.enable was NEVER sent!
    const stackWhileAgentAttached = await wc.executeJavaScript("window.__checkConsoleStack()");
    assert.equal(
      stackWhileAgentAttached,
      false,
      "consoleSerializedStack tripped while agent ran isolated-world eval without Runtime.enable",
    );
    await agent.close();
    assert.equal(
      wc.debugger.isAttached(),
      false,
      "Debugger did not auto-detach after agent closed",
    );

    // 8. Malformed server Permissions-Policy still denies WebAuthn cleanly in C++!
    await ledger.navigate(surface.id, `${server.origin}/malformed-policy`);
    await waitFor(
      () => ledger.snapshot()[0]?.title === "Malformed Policy",
      "malformed policy title",
    );
    const malformedResult = await wc.executeJavaScript("window.__checkWebAuthn()");
    assert.equal(
      malformedResult,
      "NotAllowedError",
      `Malformed Permissions-Policy bypassed denial: ${malformedResult}`,
    );
    assert.equal(
      wc.debugger.isAttached(),
      false,
      "Debugger attached during malformed-policy check",
    );

    console.log(
      JSON.stringify(
        {
          ok: true,
          chrome: chromeMatch[1],
          window: report.window,
          workerMismatches: report.workers.mismatches.length,
          nativeChecks: Object.keys(report.native).length,
          consoleSerializedStack: report.artifacts.consoleSerializedStack,
          debuggerAttachedAtEnd: wc.debugger.isAttached(),
          acceptChFullVersionList: wireHeaders["sec-ch-ua-full-version-list"],
        },
        null,
        2,
      ),
    );
  } finally {
    presentation.unmount();
    stage.close();
    parentWindow.destroy();
    await binding.page.nativeEditing.close();
    await ledger.close();
    await browser.close();
    launcher.close();
    await server.close();
  }
}
