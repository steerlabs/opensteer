/**
 * Real Electron 45 end-to-end `/v1/media` plane smoke (runs inside a disposable macOS VM).
 *
 * Exercises the exact shipping capture, encode, transport, presentation, and Chromium
 * WebCodecs `VideoDecoder` pipeline:
 *   WebContentsView -> TabCaptureHost (hidden encoder renderer + MediaStreamTrackProcessor
 *   + hardware VideoToolbox VideoEncoder) -> MessagePortMain (40-byte media-wire v1) ->
 *   Chromium renderer VideoDecoder + Canvas pixel verification.
 *
 * Proves:
 * 1. Resting static page (`/red`) emits OPEN + CONFIG (H.264 Annex B) + IDR keyframe and
 *    decodes red pixels rapidly with zero DOM mutation.
 * 2. Repeated rapid `did-navigate` (`/red` <-> `/blue`) never deadlocks capture and delivers
 *    post-navigation blue pixels cleanly.
 * 3. Connecting-device viewport resize (`640x900` narrow and `1440x900` wider than Host stage)
 *    updates `CONFIG` dimensions cleanly and decodes resized frames at the new aspect ratio.
 * 4. Native `/v1/media` pointer input (`TabStream.resolvePoint` with `captureRevision` &
 *    `geometryRevision`, ZERO legacy screencast active) clicks the page button reliably.
 * 5. Stop + restart with `minGeneration: 2` (sleep->wake / uplink reconnect) cleanly resumes
 *    with strictly monotonic epoch `>= (2 << 16) | 1` and decodes a fresh H.264 keyframe.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SessionCdpRouter } from "@opensteer/browser-core";
import {
  BrowserController,
  HostSignIns,
  SessionFiles,
  SurfaceLedger,
  type BrowserLaunchRequest,
} from "@opensteer/browser-runtime-core";
import {
  decodeMediaRecord,
  encodeAckRecord,
  isKeyFrame,
  MediaCodec,
  MediaRecordType,
  type MediaConfigBody,
} from "@opensteer/media";
import { BrowserAttachTicketClaimsSchema, BrowserSessionIdSchema } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { app, BrowserWindow, ipcMain, protocol, type MessagePortMain } from "electron";
import { registerDesktopAppScheme } from "../src/app/app-protocol.js";
import { ElectronBrowserLauncher } from "../src/browser/electron-browser-launcher.js";
import { smokeDesktopDownloads } from "./test-support/smoke-downloads.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

installSmokeGuard("media-plane", 180_000);

const smokeProfile = mkdtempSync(path.join(tmpdir(), "opensteer-media-plane-smoke-"));
app.setPath("userData", smokeProfile);
app.setPath("sessionData", smokeProfile);
registerDesktopAppScheme(protocol);

const liveness = setInterval(() => undefined, 1_000);
let finished = false;
let stage = "startup";
app.on("before-quit", (event) => {
  if (!finished) event.preventDefault();
});

function progress(name: string): void {
  stage = name;
  process.stdout.write(`${JSON.stringify({ event: "media-plane-smoke.stage", stage: name })}\n`);
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 15_000,
  label: string | (() => string) = stage,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(25);
  }
  const desc = typeof label === "function" ? label() : label;
  throw new Error(`Timed out waiting for ${desc}`);
}

const viewerHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Media Viewer Smoke</title></head>
<body style="margin:0;background:#000">
<canvas id="c" width="320" height="200"></canvas>
<script>
const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d", { willReadFrequently: true });
let decoder = null;
let configuredCodec = null;
let decodedCount = 0;
let lastError = null;
let lastWidth = 0;
let lastHeight = 0;
let lastEpoch = 0;
let lastSeq = 0;
let waitingForKey = true;
const ptsMeta = new Map();

function parseSps(bytes) {
  let i = 0;
  while (i + 4 < bytes.length) {
    let sc = 0;
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) sc = 3;
    else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) sc = 4;
    if (sc > 0) {
      const nalStart = i + sc;
      if (nalStart + 3 < bytes.length && (bytes[nalStart] & 0x1f) === 7) {
        const p = bytes[nalStart + 1].toString(16).padStart(2, "0");
        const c = bytes[nalStart + 2].toString(16).padStart(2, "0");
        const l = bytes[nalStart + 3].toString(16).padStart(2, "0");
        return "avc1." + p + c + l;
      }
      i = nalStart;
      continue;
    }
    i++;
  }
  return "avc1.42e01f";
}

function ensureDecoder(codecStr) {
  if (decoder && decoder.state === "configured" && configuredCodec === codecStr) return;
  if (decoder) { try { decoder.close(); } catch {} }
  configuredCodec = codecStr;
  decoder = new VideoDecoder({
    output(frame) {
      const meta = ptsMeta.get(frame.timestamp);
      if (meta) {
        ptsMeta.delete(frame.timestamp);
        lastEpoch = meta.epoch;
        lastSeq = meta.seq;
      }
      lastWidth = frame.displayWidth;
      lastHeight = frame.displayHeight;
      canvas.width = frame.displayWidth;
      canvas.height = frame.displayHeight;
      ctx.drawImage(frame, 0, 0);
      frame.close();
      decodedCount += 1;
    },
    error(err) {
      lastError = String(err);
      waitingForKey = true;
    },
  });
  decoder.configure({ codec: codecStr, optimizeForLatency: true });
}

window.__decodeH264 = (b64, isKey, ptsMicros, epoch, seq) => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (waitingForKey && !isKey) return;
  if (isKey) {
    ensureDecoder(parseSps(bytes));
    waitingForKey = false;
  }
  if (!decoder || decoder.state !== "configured") return;
  ptsMeta.set(ptsMicros, { epoch, seq });
  decoder.decode(new EncodedVideoChunk({
    type: isKey ? "key" : "delta",
    timestamp: ptsMicros,
    data: bytes,
  }));
};

window.__sampleCenter = () => {
  if (decodedCount === 0 || canvas.width === 0 || canvas.height === 0) return null;
  const cx = Math.floor(canvas.width / 2);
  const cy = Math.floor(canvas.height / 2);
  const d = ctx.getImageData(cx, cy, 1, 1).data;
  return {
    r: d[0],
    g: d[1],
    b: d[2],
    width: lastWidth,
    height: lastHeight,
    decodedCount,
    lastEpoch,
    lastSeq,
    lastError,
  };
};
</script>
</body>
</html>`;

async function run(): Promise<void> {
  ipcMain.on("opensteer-media-encoder:event", (_event, payload: unknown) => {
    process.stdout.write(
      `${JSON.stringify({ event: "media-plane-smoke.encoder-event", payload })}\n`,
    );
  });
  app.on("web-contents-created", (_event, contents) => {
    contents.on("console-message", (details) => {
      if (details.level === "error" || details.level === "warning") {
        process.stderr.write(
          `[media-plane-smoke:console:${details.level}] ${details.message} (${details.sourceId}:${details.lineNumber})\n`,
        );
      }
    });
  });
  await app.whenReady();
  progress("app-ready");

  const server = createServer((req, res) => {
    if (req.url === "/viewer") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(viewerHtml);
      return;
    }
    if (req.url === "/red") {
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(
          `<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:#dc2626"></body></html>`,
        );
      return;
    }
    res
      .writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(
        `<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:#2563eb">` +
          `<button id="btn" style="position:fixed;inset:0;width:100vw;height:100vh;border:0;background:#2563eb;cursor:pointer" ` +
          `onclick="window.__clicks=(window.__clicks||0)+1"></button>` +
          `</body></html>`,
      );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  progress("http-server-ready");

  // Viewer renderer window using real Chromium WebCodecs VideoDecoder + Canvas readback.
  const viewerWin = new BrowserWindow({
    show: false,
    width: 640,
    height: 480,
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  await viewerWin.loadURL(`${origin}/viewer`);
  progress("viewer-ready");

  // Capture binary records coming directly off TabCaptureHost's real MessagePortMain.
  const ports = new Map<number, MessagePortMain>();
  let openCount = 0;
  let lastConfig: MediaConfigBody | null = null;
  let keyframeCount = 0;
  let totalFrameCount = 0;
  let lastFrameEpoch = 0;
  const decodeChain: Array<Promise<void>> = [];

  const launcher = new ElectronBrowserLauncher({
    downloads: smokeDesktopDownloads(),
    pagePolicyPreloadPath: path.join(import.meta.dirname, "browser-page-preload.cjs"),
    mediaPortSink: {
      attachMediaStreamPort: (stream, port) => {
        const previous = ports.get(stream);
        previous?.close();
        ports.set(stream, port);
        port.on("message", (event) => {
          const data = event.data;
          const raw =
            data instanceof Uint8Array
              ? data
              : data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : ArrayBuffer.isView(data)
                  ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                  : null;
          if (!raw) return;
          const rec = decodeMediaRecord(raw);
          if (rec.type === MediaRecordType.OPEN) {
            openCount += 1;
          } else if (rec.type === MediaRecordType.CONFIG) {
            lastConfig = rec.body;
          } else if (rec.type === MediaRecordType.FRAME) {
            totalFrameCount += 1;
            const key = isKeyFrame(rec.header);
            if (key) keyframeCount += 1;
            lastFrameEpoch = rec.header.epoch;
            port.postMessage(encodeAckRecord(stream, rec.header.epoch, rec.header.sequence));
            if (rec.header.codec === MediaCodec.H264_ANNEX_B && !viewerWin.isDestroyed()) {
              const b64 = Buffer.from(rec.payload).toString("base64");
              const p = viewerWin.webContents
                .executeJavaScript(
                  `window.__decodeH264(${JSON.stringify(b64)}, ${key}, ${rec.header.ptsMicros}, ${rec.header.epoch}, ${rec.header.sequence})`,
                )
                .then(() => undefined)
                .catch(() => undefined);
              decodeChain.push(p);
            }
          }
        });
        port.start();
        return true;
      },
    },
  });
  await launcher.prepare();

  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000099");
  const launchReq: BrowserLaunchRequest = {
    initialViewport: { devicePixelRatio: 1, height: 800, width: 1280 },
    partitionKey: "profile:bpr_00000000-0000-4000-8000-000000000099",
    sessionId,
    storage: { kind: "guest" },
  };
  const launched = await launcher.launch(launchReq);
  const firstPage = launched.context.pages()[0];
  assert(firstPage, "expected root Electron page");

  const cdpRouter = new SessionCdpRouter(launched.cdp);
  const filesRoot = await mkdtemp(path.join(tmpdir(), "opensteer-media-smoke-files-"));
  const sessionFiles = new SessionFiles(path.join(filesRoot, sessionId));
  const ledger = new SurfaceLedger(launched.context, {
    claimTarget: (targetId) => cdpRouter.claimTarget(sessionId, targetId),
    initialViewport: launchReq.initialViewport,
  });
  cdpRouter.registerSession(
    sessionId,
    await firstPage.targetId(),
    (targetId) => ledger.resolveTarget(targetId),
    sessionFiles.root,
  );
  await ledger.start();

  const cdp = await firstPage.cdp();
  await cdp.send("Page.navigate", { url: `${origin}/red` });
  await waitFor(() => firstPage.url() === `${origin}/red`, 10_000, "navigate-/red");
  const rootSurface = ledger.snapshot()[0];
  assert(rootSurface, "expected root surface in ledger");

  const controller = new BrowserController({
    cdpRouter,
    claims: BrowserAttachTicketClaimsSchema.parse({
      operationExpiresAt: new Date(Date.now() + 18_000).toISOString(),
      remainingBudgetMs: 18_000,
      wireVersion: 2,
      editingVersion: 2,
      clipboard: false,
      access: "read-write",
      audience: "opensteer-browser-runtime",
      creationOrigin: "person",
      expiresAt: "2030-01-01T00:05:00.000Z",
      identity: { kind: "fresh" },
      issuedAt: "2030-01-01T00:00:00.000Z",
      nonce: "nonce_0123456789abcdef",
      runtimeId: "electron-media-smoke",
      sessionId,
      subject: "electron-media-smoke",
    }),
    files: sessionFiles,
    replaceSiteCookies: (site, cookies, deadline) =>
      launched.replaceSiteCookies(site, cookies, deadline),
    signIns: new HostSignIns({ authority: undefined, runtimeId: "electron-media-smoke" }),
    ledger,
    sink: {
      sendFrame: async () => undefined,
      sendServer: async () => undefined,
    },
  });
  await controller.start();

  const sampleCenter = async () =>
    (await viewerWin.webContents.executeJavaScript("window.__sampleCenter()")) as null | {
      r: number;
      g: number;
      b: number;
      width: number;
      height: number;
      decodedCount: number;
      lastEpoch: number;
      lastSeq: number;
      lastError: string | null;
    };

  try {
    // 1. Resting static `/red` page -> start media stream (ZERO legacy screencast!).
    progress("test-1-resting-red-start");
    await controller.handle({
      type: "media.start",
      stream: 1,
      surfaceId: rootSurface.id,
      maxLongSide: 1920,
      maxBitrateBps: 2_500_000,
      maxFps: 30,
    });

    await waitFor(
      () => openCount >= 1 && lastConfig !== null && keyframeCount >= 1,
      15_000,
      () =>
        `first-h264-keyframe(open=${openCount},cfg=${lastConfig !== null},keys=${keyframeCount},frames=${totalFrameCount})`,
    );
    assert.equal(lastConfig!.codec, MediaCodec.H264_ANNEX_B);
    assert.equal(lastConfig!.viewportWidth, 1280);
    assert.equal(lastConfig!.viewportHeight, 800);

    let redSample: Awaited<ReturnType<typeof sampleCenter>> = null;
    const redDeadline = Date.now() + 10_000;
    while (Date.now() < redDeadline) {
      redSample = await sampleCenter();
      if (redSample && redSample.r > 180 && redSample.b < 80) break;
      await delay(50);
    }
    assert(
      redSample && redSample.r > 180 && redSample.b < 80 && redSample.lastError === null,
      `Expected decoded red pixels on resting tab, got ${JSON.stringify(redSample)}`,
    );
    progress("test-1-resting-red-passed");

    // 2. Repeated rapid `did-navigate` (`/red` -> `/blue` -> `/red` -> `/blue`) -> never deadlocks!
    progress("test-2-rapid-navigations");
    for (const target of ["/blue", "/red", "/blue", "/red", "/blue"]) {
      await cdp.send("Page.navigate", { url: `${origin}${target}` });
      await waitFor(() => firstPage.url() === `${origin}${target}`, 10_000, `nav-${target}`);
    }
    let blueSample: Awaited<ReturnType<typeof sampleCenter>> = null;
    const blueDeadline = Date.now() + 15_000;
    while (Date.now() < blueDeadline) {
      blueSample = await sampleCenter();
      if (blueSample && blueSample.b > 180 && blueSample.r < 80) break;
      await delay(50);
    }
    assert(
      blueSample && blueSample.b > 180 && blueSample.r < 80 && blueSample.lastError === null,
      `Expected decoded blue pixels after rapid navigations, got ${JSON.stringify(blueSample)}`,
    );
    progress("test-2-rapid-navigations-passed");

    // 3. Connecting-device viewport width resize (narrow phone 640x900, then wide 1440x900).
    progress("test-3-viewport-resizes");
    await controller.handle({
      type: "viewport.set",
      surfaceId: rootSurface.id,
      width: 640,
      height: 900,
    });
    await waitFor(
      () => lastConfig?.viewportWidth === 640 && lastConfig?.viewportHeight === 900,
      10_000,
      "config-640x900",
    );
    const narrowEpoch = lastConfig!.epoch;
    let narrowSample: Awaited<ReturnType<typeof sampleCenter>> = null;
    const narrowDeadline = Date.now() + 10_000;
    while (Date.now() < narrowDeadline) {
      narrowSample = await sampleCenter();
      if (
        narrowSample &&
        narrowSample.lastEpoch >= narrowEpoch &&
        narrowSample.height > narrowSample.width
      ) {
        break;
      }
      await delay(50);
    }
    assert(
      narrowSample && narrowSample.height > narrowSample.width,
      `Expected portrait decoded frame for 640x900, got ${JSON.stringify(narrowSample)}`,
    );

    await controller.handle({
      type: "viewport.set",
      surfaceId: rootSurface.id,
      width: 1440,
      height: 900,
    });
    await waitFor(
      () => lastConfig?.viewportWidth === 1440 && lastConfig?.viewportHeight === 900,
      10_000,
      "config-1440x900",
    );
    const wideEpoch = lastConfig!.epoch;
    let wideSample: Awaited<ReturnType<typeof sampleCenter>> = null;
    const wideDeadline = Date.now() + 10_000;
    while (Date.now() < wideDeadline) {
      wideSample = await sampleCenter();
      if (wideSample && wideSample.lastEpoch >= wideEpoch && wideSample.width > wideSample.height) {
        break;
      }
      await delay(50);
    }
    assert(
      wideSample && wideSample.width > wideSample.height,
      `Expected landscape decoded frame for 1440x900, got ${JSON.stringify(wideSample)}`,
    );
    progress("test-3-viewport-resizes-passed");

    // 4. Native `/v1/media` pointer input fencing (TabStream.resolvePoint, ZERO legacy screencast!).
    progress("test-4-native-media-pointer-input");
    const activeCfg = lastConfig!;
    assert(
      activeCfg.captureRevision !== undefined,
      `Expected captureRevision on CONFIG after static-page resize, got ${JSON.stringify(activeCfg)}`,
    );
    await controller.handle({
      type: "input.pointer",
      surfaceId: rootSurface.id,
      targeted: true,
      action: "down",
      button: "left",
      clickCount: 1,
      x: 0.5,
      y: 0.5,
      viewportWidth: activeCfg.viewportWidth,
      viewportHeight: activeCfg.viewportHeight,
      geometryRevision: activeCfg.geometryRevision,
      captureRevision: activeCfg.captureRevision,
    });
    await controller.handle({
      type: "input.pointer",
      surfaceId: rootSurface.id,
      targeted: true,
      action: "up",
      button: "left",
      clickCount: 1,
      x: 0.5,
      y: 0.5,
      viewportWidth: activeCfg.viewportWidth,
      viewportHeight: activeCfg.viewportHeight,
      geometryRevision: activeCfg.geometryRevision,
      captureRevision: activeCfg.captureRevision,
    });
    const clickResult = (await cdp.send("Runtime.evaluate", {
      expression: "window.__clicks || 0",
      returnByValue: true,
    })) as { result?: { value?: unknown } };
    assert.equal(
      clickResult.result?.value,
      1,
      `Expected /v1/media TabStream.resolvePoint click to increment window.__clicks to 1, got ${JSON.stringify(clickResult)}`,
    );

    // P1-2: A subsequent resize on a completely static page must emit a fresh CONFIG with updated
    // captureRevision and accept pointer clicks immediately without stalling.
    const prevCaptureRev = activeCfg.captureRevision;
    await controller.handle({
      type: "viewport.set",
      surfaceId: rootSurface.id,
      width: 1024,
      height: 768,
    });
    await waitFor(
      () =>
        lastConfig?.viewportWidth === 1024 &&
        lastConfig?.viewportHeight === 768 &&
        lastConfig.captureRevision !== undefined &&
        lastConfig.captureRevision !== prevCaptureRev,
      10_000,
      "static-page-resize-1024x768-config",
    );
    const resizedCfg = lastConfig!;
    for (const action of ["down", "up"] as const) {
      await controller.handle({
        type: "input.pointer",
        surfaceId: rootSurface.id,
        targeted: true,
        action,
        button: "left",
        clickCount: 1,
        x: 0.5,
        y: 0.5,
        viewportWidth: resizedCfg.viewportWidth,
        viewportHeight: resizedCfg.viewportHeight,
        geometryRevision: resizedCfg.geometryRevision,
        ...(resizedCfg.captureRevision !== undefined
          ? { captureRevision: resizedCfg.captureRevision }
          : {}),
      });
    }
    const clickResult2 = (await cdp.send("Runtime.evaluate", {
      expression: "window.__clicks || 0",
      returnByValue: true,
    })) as { result?: { value?: unknown } };
    assert.equal(
      clickResult2.result?.value,
      2,
      `Expected second click after static-page resize to reach 2, got ${JSON.stringify(clickResult2)}`,
    );
    progress("test-4-native-media-pointer-input-passed");

    // 5. Stop + restart with `minGeneration: 2` (sleep->wake / uplink reconnect).
    progress("test-5-monotonic-restart");
    const prevEpoch = lastFrameEpoch;
    const prevDecoded = (await sampleCenter())?.decodedCount ?? 0;
    await controller.handle({ type: "media.stop", stream: 1, surfaceId: rootSurface.id });
    await controller.handle({
      type: "media.start",
      stream: 1,
      surfaceId: rootSurface.id,
      maxLongSide: 1920,
      maxBitrateBps: 2_500_000,
      maxFps: 30,
      minGeneration: 2,
    });
    const minExpectedEpoch = (2 << 16) | 1;
    await waitFor(
      () => lastFrameEpoch >= minExpectedEpoch && lastFrameEpoch > prevEpoch,
      15_000,
      "gen2-frame",
    );
    let gen2Sample: Awaited<ReturnType<typeof sampleCenter>> = null;
    const gen2Deadline = Date.now() + 10_000;
    while (Date.now() < gen2Deadline) {
      gen2Sample = await sampleCenter();
      if (
        gen2Sample &&
        gen2Sample.decodedCount > prevDecoded &&
        gen2Sample.lastEpoch >= minExpectedEpoch
      ) {
        break;
      }
      await delay(50);
    }
    assert(
      gen2Sample && gen2Sample.lastEpoch >= minExpectedEpoch && gen2Sample.lastError === null,
      `Expected decoded gen2 frame >= ${minExpectedEpoch}, got ${JSON.stringify(gen2Sample)}`,
    );
    progress("test-5-monotonic-restart-passed");

    process.stdout.write(
      `${JSON.stringify({
        event: "media-plane-smoke.passed",
        openCount,
        keyframeCount,
        totalFrameCount,
        finalEpoch: lastFrameEpoch,
        finalDecoded: gen2Sample.decodedCount,
        finalSize: { width: gen2Sample.width, height: gen2Sample.height },
      })}\n`,
    );
  } finally {
    // Clean teardown on both pass and failure so no child GPU process outlives the smoke.
    await controller
      .handle({ type: "media.stop", stream: 1, surfaceId: rootSurface.id })
      .catch(() => undefined);
    await controller.close().catch(() => undefined);
    for (const port of ports.values()) port.close();
    await Promise.allSettled(decodeChain);
    if (!viewerWin.isDestroyed()) viewerWin.destroy();
    await launched.close().catch(() => undefined);
    launcher.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(filesRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

void withTimeout(run(), 120_000, {
  timeoutError: () => new Error(`Electron media-plane smoke stalled at ${stage}`),
}).then(
  async () => {
    finished = true;
    clearInterval(liveness);
    await rm(smokeProfile, { recursive: true, force: true }).catch(() => undefined);
    app.exit(0);
  },
  async (error) => {
    finished = true;
    clearInterval(liveness);
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    await rm(smokeProfile, { recursive: true, force: true }).catch(() => undefined);
    app.exit(1);
  },
);
