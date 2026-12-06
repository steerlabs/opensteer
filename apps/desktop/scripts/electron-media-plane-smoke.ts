/**
 * Real Electron end-to-end `/v1/media` plane smoke. Runs only inside a disposable macOS VM.
 *
 * Exercises the shipping capture, encode, transport and Chromium WebCodecs `VideoDecoder`:
 *   WebContentsView -> TabCaptureService (hidden encoder renderer + MediaStreamTrackProcessor
 *   + hardware VideoToolbox VideoEncoder) -> MessagePortMain (40-byte media-wire v1) ->
 *   Chromium renderer VideoDecoder + Canvas pixel verification.
 *
 * Proves, against the `/v1/media` streaming contract (`packages/media`, `tab-stream.ts`, `media-hub.ts`):
 * 1. A static page resting hidden (in the resting window, never on screen) gives a first H.264
 *    keyframe within 800 ms of the stream starting, and decodes; a keyframe request on it once it
 *    is quiet is answered with an IDR at once.
 * 2. Repeated rapid `did-navigate` (`/red` <-> `/blue`) never deadlocks capture.
 * 3. After a resize (`640x900`, then `1440x900`) a correctly sized keyframe follows within 300 ms.
 * 4. Pointer input aimed at the streamed picture (mapped by the runtime's `browser/pointer.ts`
 *    and fenced by `geometryRevision`) clicks the page button, also right after a resize.
 * 5. Stop + restart with `minGeneration: 2` resumes with a strictly higher epoch.
 * 6. With no viewer, a cross-site navigation still converges placement and capture: a stream
 *    started afterwards, without a resize, gets its first picture within 1 s, with the page's
 *    capture geometry.
 * 7. A page that navigates cross-site while streamed has its capture geometry back within 1 s
 *    of the commit, and its stream keeps delivering.
 * 8. A replacement launcher in the same process streams a decodable first keyframe within
 *    800 ms using a fresh lease from the same capture service.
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
  encodeKeyReqRecord,
  isKeyFrame,
  MediaCodec,
  MediaRecordType,
  type MediaConfigBody,
} from "@opensteer/media";
import { BrowserAttachTicketClaimsSchema, BrowserSessionIdSchema } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { app, BrowserWindow, ipcMain, protocol, type MessagePortMain } from "electron";
import { registerDesktopAppScheme } from "../src/app/app-protocol.js";
import {
  TabCaptureService,
  type MediaPortAttachSink,
} from "../src/browser/capture/tab-capture-service.js";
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
let resolveFirstDecodedFrame;
window.__firstDecodedFrame = new Promise((resolve) => { resolveFirstDecodedFrame = resolve; });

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
      if (decodedCount === 1) resolveFirstDecodedFrame(meta);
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
  ptsMeta.set(ptsMicros, { epoch, seq, key: isKey });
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

interface Received {
  readonly stream: number;
  readonly at: number;
  readonly key: boolean;
  readonly epoch: number;
  readonly sequence: number;
  readonly width: number;
  readonly height: number;
  readonly config: MediaConfigBody | null;
}

const cards = (label: string) =>
  Array.from(
    { length: 12 },
    (_, index) =>
      `<article style="margin:12px auto;max-width:560px;padding:16px;border-radius:8px;background:#1b1f23;color:#e8e8e8;font:15px system-ui">${label} card ${index + 1}: Lorem ipsum dolor sit amet.</article>`,
  ).join("");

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
    const html = (body: string) =>
      res
        .writeHead(200, { "content-type": "text/html; charset=utf-8" })
        .end(`<!doctype html><html><body style="margin:0;background:#000">${body}</body></html>`);
    if (req.url === "/viewer") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(viewerHtml);
      return;
    }
    if (req.url === "/red") {
      html(`<div style="width:100vw;height:100vh;background:#dc2626"></div>`);
      return;
    }
    // A page with real content that nothing animates or repaints.
    if (req.url === "/static") {
      html(cards("static"));
      return;
    }
    // A page that keeps loading and painting for a while, as a real site does.
    if (req.url === "/slow") {
      html(
        `${cards("slow")}<script>let n=0;const t=setInterval(()=>{document.body.insertAdjacentHTML("beforeend",'<article style="color:#e8e8e8">late '+(++n)+'</article>');if(n>=6)clearInterval(t)},300)</script>`,
      );
      return;
    }
    html(
      `<button id="btn" style="position:fixed;inset:0;width:100vw;height:100vh;border:0;background:#2563eb;cursor:pointer" ` +
        `onclick="window.__clicks=(window.__clicks||0)+1"></button>`,
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  // 127.0.0.1 and localhost are different sites: navigating between them swaps the renderer.
  const crossOrigin = `http://localhost:${address.port}`;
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

  // Binary records straight off the capture worker's MessagePortMain, acknowledged as the Host does.
  const ports = new Map<number, MessagePortMain>();
  const configs = new Map<string, MediaConfigBody>();
  const received: Received[] = [];
  let openCount = 0;
  let keyframeCount = 0;
  let totalFrameCount = 0;
  let lastFrameEpoch = 0;
  const decodeChain: Array<Promise<void>> = [];

  const portSink: MediaPortAttachSink = {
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
          configs.set(`${stream}:${rec.body.epoch}`, rec.body);
        } else if (rec.type === MediaRecordType.FRAME) {
          const key = isKeyFrame(rec.header);
          received.push({
            stream,
            at: performance.now(),
            key,
            epoch: rec.header.epoch,
            sequence: rec.header.sequence,
            width: rec.header.width,
            height: rec.header.height,
            config: configs.get(`${stream}:${rec.header.epoch}`) ?? null,
          });
          totalFrameCount += 1;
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
  };

  const tabCapture = new TabCaptureService({
    distDir: import.meta.dirname,
    preloadPath: path.join(import.meta.dirname, "browser-media-encoder-preload.cjs"),
  });
  const filesRoot = await mkdtemp(path.join(tmpdir(), "opensteer-media-smoke-files-"));
  const openBrowser = async (owner: string, launchReq: BrowserLaunchRequest) => {
    const { sessionId } = launchReq;
    assert(sessionId);
    const cleanup = new AsyncDisposableStack();
    try {
      const mediaCapture = tabCapture.lease({ owner, portSink });
      let closeLauncher = () => mediaCapture.release();
      cleanup.defer(() => closeLauncher());
      const launcher = new ElectronBrowserLauncher({
        downloads: smokeDesktopDownloads(),
        pagePolicyPreloadPath: path.join(import.meta.dirname, "browser-page-preload.cjs"),
        mediaCapture,
      });
      closeLauncher = () => launcher.close();
      await launcher.prepare();
      const launched = await launcher.launch(launchReq);
      cleanup.defer(() => launched.close());
      const page = launched.context.pages()[0];
      assert(page, "expected root Electron page");

      const cdpRouter = new SessionCdpRouter(launched.cdp);
      cleanup.defer(() => cdpRouter.close());
      const sessionFiles = new SessionFiles(path.join(filesRoot, sessionId));
      cleanup.defer(() => sessionFiles.dispose());
      const ledger = new SurfaceLedger(launched.context, {
        claimTarget: (targetId) => cdpRouter.claimTarget(sessionId, targetId),
        initialViewport: launchReq.initialViewport,
      });
      cleanup.defer(() => ledger.close());
      cdpRouter.registerSession(
        sessionId,
        await page.targetId(),
        (targetId) => ledger.resolveTarget(targetId),
        sessionFiles.root,
      );
      await ledger.start();
      const rootSurface = ledger.snapshot()[0];
      assert(rootSurface, "expected root surface in ledger");
      const surfaceId = rootSurface.id;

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
        sink: { sendServer: async () => undefined },
      });
      cleanup.defer(() => controller.close());
      await controller.start();
      return {
        page,
        controller,
        surfaceId,
        startStream: (stream: number, minGeneration?: number) =>
          controller.handle({
            type: "media.start",
            stream,
            surfaceId,
            maxLongSide: 1920,
            maxBitrateBps: 2_500_000,
            maxFps: 30,
            ...(minGeneration !== undefined ? { minGeneration } : {}),
          }),
        close: () => cleanup.disposeAsync(),
      };
    } catch (error) {
      await cleanup.disposeAsync().catch(() => undefined);
      throw error;
    }
  };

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
  const sampleUntil = async (
    accept: (sample: NonNullable<Awaited<ReturnType<typeof sampleCenter>>>) => boolean,
    label: string,
  ) => {
    let sample: Awaited<ReturnType<typeof sampleCenter>> = null;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      sample = await sampleCenter();
      if (sample && accept(sample)) return sample;
      await delay(50);
    }
    throw new Error(`${label}: got ${JSON.stringify(sample)}`);
  };

  const firstKeyAfter = async (
    stream: number,
    since: number,
    label: string,
    matches: (frame: Received) => boolean = () => true,
  ): Promise<Received> => {
    const find = () =>
      received.find(
        (frame) => frame.stream === stream && frame.at >= since && frame.key && matches(frame),
      );
    await waitFor(() => find() !== undefined, 10_000, label);
    return find()!;
  };
  const within = (ms: number, budgetMs: number, label: string) => {
    process.stdout.write(
      `${JSON.stringify({ event: "media-plane-smoke.timing", label, ms: Math.round(ms), budgetMs })}\n`,
    );
    assert(ms <= budgetMs, `${label} took ${Math.round(ms)} ms; the budget is ${budgetMs} ms`);
  };
  const shows = (frame: Received, width: number, height: number) =>
    frame.config?.viewportWidth === width &&
    frame.config.viewportHeight === height &&
    Math.abs(frame.width / frame.height - width / height) < 0.02;
  let closeBrowser: (() => Promise<void>) | undefined;
  try {
    await tabCapture.start();
    const launchReq: BrowserLaunchRequest = {
      initialViewport: { devicePixelRatio: 1, height: 800, width: 1280 },
      partitionKey: "profile:bpr_00000000-0000-4000-8000-000000000099",
      sessionId: BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000099"),
      storage: { kind: "guest" },
    };
    const onlyRestart = process.argv.includes("--only=restart");
    const browser = await openBrowser("media-plane-smoke-1", launchReq);
    closeBrowser = browser.close;
    const { page: firstPage, controller, startStream, surfaceId } = browser;
    let gen2DecodedCount = 0;
    if (!onlyRestart) {
      const captureEvents: Array<{ readonly at: number; readonly set: boolean }> = [];
      firstPage.capture?.subscribe(() =>
        captureEvents.push({ at: performance.now(), set: firstPage.capture?.read() != null }),
      );
      const cdp = await firstPage.cdp();
      await cdp.send("Page.navigate", { url: `${origin}/red` });
      await waitFor(() => firstPage.url() === `${origin}/red`, 10_000, "navigate-/red");

      const resizeTo = async (width: number, height: number) => {
        const since = performance.now();
        await controller.handle({ type: "viewport.set", surfaceId, width, height });
        const frame = await firstKeyAfter(1, since, `picture-${width}x${height}`, (candidate) =>
          shows(candidate, width, height),
        );
        within(frame.at - since, 300, `resize to ${width}x${height}: correctly sized picture`);
        return frame;
      };
      /** How long the page's capture, cleared at or after `since`, took to be set again. */
      const captureBack = async (since: number, budgetMs: number, label: string) => {
        const cleared = () => captureEvents.findLast((event) => !event.set && event.at >= since);
        const back = () => {
          const at = cleared()?.at;
          return at === undefined ? undefined : captureEvents.find((e) => e.set && e.at > at);
        };
        await waitFor(() => back() !== undefined, 5_000, `${label}: capture set again`);
        within(back()!.at - cleared()!.at, budgetMs, `${label}: capture set again`);
      };

      // 1. A static page resting hidden: this smoke never mounts it, so it stays in its resting
      // window, off screen. First picture within 800 ms, and a keyframe on request.
      progress("test-1-hidden-static-first-picture");
      await delay(1_500);
      const started1 = performance.now();
      await startStream(1);
      const first1 = await firstKeyAfter(1, started1, "first-h264-keyframe");
      within(first1.at - started1, 800, "hidden static page: first picture");
      assert(openCount >= 1 && first1.config, "expected OPEN and CONFIG before the picture");
      assert.equal(first1.config.codec, MediaCodec.H264_ANNEX_B);
      assert.equal(first1.config.viewportWidth, 1280);
      assert.equal(first1.config.viewportHeight, 800);
      await sampleUntil(
        (sample) => sample.r > 180 && sample.b < 80 && sample.lastError === null,
        "Expected decoded red pixels on the hidden static page",
      );

      await waitFor(
        () => performance.now() - received.findLast((frame) => frame.stream === 1)!.at >= 1_000,
        15_000,
        "static page quiet",
      );
      const asked1 = performance.now();
      ports.get(1)!.postMessage(encodeKeyReqRecord(1, lastFrameEpoch));
      const idr = await firstKeyAfter(1, asked1, "keyframe-request-idr");
      within(idr.at - asked1, 300, "static page: keyframe request answered");
      progress("test-1-hidden-static-first-picture-passed");

      // 2. Repeated rapid `did-navigate` (`/red` -> `/blue` -> ...) never deadlocks capture.
      progress("test-2-rapid-navigations");
      for (const target of ["/blue", "/red", "/blue", "/red", "/blue"]) {
        await cdp.send("Page.navigate", { url: `${origin}${target}` });
        await waitFor(() => firstPage.url() === `${origin}${target}`, 10_000, `nav-${target}`);
      }
      await sampleUntil(
        (sample) => sample.b > 180 && sample.r < 80 && sample.lastError === null,
        "Expected decoded blue pixels after rapid navigations",
      );
      progress("test-2-rapid-navigations-passed");

      // 3. A connecting device resizes the page (narrow phone, then wider than the Host stage).
      progress("test-3-viewport-resizes");
      const narrow = await resizeTo(640, 900);
      await sampleUntil(
        (sample) => sample.lastEpoch >= narrow.epoch && sample.height > sample.width,
        "Expected a portrait decoded frame for 640x900",
      );
      const wide = await resizeTo(1440, 900);
      await sampleUntil(
        (sample) => sample.lastEpoch >= wide.epoch && sample.width > sample.height,
        "Expected a landscape decoded frame for 1440x900",
      );
      progress("test-3-viewport-resizes-passed");

      // 4. Pointer input aimed at the streamed picture, mapped by the runtime's browser/pointer.ts.
      progress("test-4-native-media-pointer-input");
      const click = async (config: MediaConfigBody) => {
        assert(
          config.captureRevision !== undefined,
          `Expected captureRevision on ${JSON.stringify(config)}`,
        );
        for (const action of ["down", "up"] as const) {
          await controller.handle({
            type: "input.pointer",
            surfaceId,
            targeted: true,
            action,
            button: "left",
            clickCount: 1,
            x: 0.5,
            y: 0.5,
            viewportWidth: config.viewportWidth,
            viewportHeight: config.viewportHeight,
            geometryRevision: config.geometryRevision,
            captureRevision: config.captureRevision,
          });
        }
        const result = (await cdp.send("Runtime.evaluate", {
          expression: "window.__clicks || 0",
          returnByValue: true,
        })) as { result?: { value?: unknown } };
        return result.result?.value;
      };
      assert.equal(await click(wide.config!), 1, "Expected the first click to reach the page");
      // A resize on a static page brings a picture with a new captureRevision that takes clicks at once.
      const resized = await resizeTo(1024, 768);
      assert.notEqual(resized.config!.captureRevision, wide.config!.captureRevision);
      assert.equal(
        await click(resized.config!),
        2,
        "Expected the click after a resize to reach the page",
      );
      progress("test-4-native-media-pointer-input-passed");

      // 5. Stop + restart with `minGeneration: 2` (sleep -> wake / uplink reconnect).
      progress("test-5-monotonic-restart");
      const prevEpoch = lastFrameEpoch;
      const prevDecoded = (await sampleCenter())?.decodedCount ?? 0;
      await controller.handle({ type: "media.stop", stream: 1, surfaceId });
      await startStream(1, 2);
      const minExpectedEpoch = (2 << 16) | 1;
      await waitFor(
        () => lastFrameEpoch >= minExpectedEpoch && lastFrameEpoch > prevEpoch,
        15_000,
        "gen2-frame",
      );
      const gen2Sample = await sampleUntil(
        (sample) =>
          sample.decodedCount > prevDecoded &&
          sample.lastEpoch >= minExpectedEpoch &&
          sample.lastError === null,
        `Expected a decoded gen2 frame >= ${minExpectedEpoch}`,
      );
      gen2DecodedCount = gen2Sample.decodedCount;
      progress("test-5-monotonic-restart-passed");

      // 6. Nobody watching: a cross-site navigation still converges placement and capture, and a
      // stream started afterwards without a resize gets its first picture from capture.
      progress("test-6-cross-site-navigation-without-viewer");
      await controller.handle({ type: "media.stop", stream: 1, surfaceId });
      const crossUrl = `${crossOrigin}/static`;
      const navigated6 = performance.now();
      await firstPage.nativeSurface!.navigate(crossUrl);
      assert.equal(firstPage.url(), crossUrl);
      await captureBack(navigated6, 1_000, "cross-site navigation with no viewer");
      await delay(2_000);
      const capture6 = firstPage.capture?.read();
      assert(capture6, "The capture went null while nobody watched.");
      const started6 = performance.now();
      await startStream(3);
      const first6 = await firstKeyAfter(
        3,
        started6,
        "first picture after a cross-site navigation",
        (frame) => frame.config?.captureRevision === capture6.revision,
      );
      within(
        first6.at - started6,
        1_000,
        "cross-site navigation with no viewer, then subscribe: first picture",
      );
      progress("test-6-cross-site-navigation-without-viewer-passed");

      // 7. The page navigates cross-site while streamed and keeps its geometry and its picture.
      progress("test-7-cross-site-navigation-while-streamed");
      const slowUrl = `${origin}/slow`;
      const navigated7 = performance.now();
      const navigation = firstPage.nativeSurface!.navigate(slowUrl);
      await waitFor(() => firstPage.url() === slowUrl, 10_000, "commit-/slow");
      await captureBack(navigated7, 1_000, "cross-site navigation while streamed");
      const capture7 = firstPage.capture!.read()!;
      const committed7 = performance.now();
      await waitFor(
        () =>
          received.some(
            (frame) =>
              frame.stream === 3 &&
              frame.at >= committed7 &&
              frame.config?.captureRevision === capture7.revision,
          ),
        1_500,
        "a picture of the new document with its capture geometry",
      );
      await navigation;
      progress("test-7-cross-site-navigation-while-streamed-passed");
    }

    progress("test-8-in-place-launcher-restart");
    if (!onlyRestart) {
      for (const stream of [1, 3])
        await controller.handle({ type: "media.stop", stream, surfaceId });
    }
    await browser.close();
    closeBrowser = undefined;
    await Promise.allSettled(decodeChain);
    await viewerWin.loadURL(`${origin}/viewer`);

    const restartedSessionId = BrowserSessionIdSchema.parse(
      "bsn_00000000-0000-4000-8000-000000000100",
    );
    const restarted = await openBrowser("media-plane-smoke-2", {
      ...launchReq,
      sessionId: restartedSessionId,
      partitionKey: `session:${restartedSessionId}`,
    });
    closeBrowser = restarted.close;
    await restarted.page.nativeSurface!.navigate(`${origin}/red`);

    const started8 = performance.now();
    const decodedFirst = viewerWin.webContents
      .executeJavaScript("window.__firstDecodedFrame")
      .then((frame: unknown) => ({ frame, at: performance.now() }));
    const [decoded8] = await Promise.all([
      withTimeout(decodedFirst, 800, {
        timeoutError: () => new Error("Restarted launcher did not decode a first frame in 800 ms"),
      }),
      restarted.startStream(4),
    ]);
    const first8 = await firstKeyAfter(4, started8, "restarted launcher: first keyframe");
    within(decoded8.at - started8, 800, "restarted launcher: decoded first keyframe");
    assert.deepEqual(decoded8.frame, { epoch: first8.epoch, seq: first8.sequence, key: true });
    await sampleUntil(
      (sample) => sample.r > 180 && sample.b < 80 && sample.lastError === null,
      "Expected decoded red pixels from the restarted launcher",
    );
    progress("test-8-in-place-launcher-restart-passed");

    process.stdout.write(
      `${JSON.stringify({
        event: "media-plane-smoke.passed",
        openCount,
        keyframeCount,
        totalFrameCount,
        finalEpoch: lastFrameEpoch,
        gen2Decoded: gen2DecodedCount,
      })}\n`,
    );
  } finally {
    // Clean teardown on both pass and failure so no child GPU process outlives the smoke.
    try {
      await closeBrowser?.();
    } finally {
      await tabCapture.close();
      for (const port of ports.values()) port.close();
      if (!viewerWin.isDestroyed()) viewerWin.destroy();
      await Promise.allSettled(decodeChain);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(filesRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

void withTimeout(run(), 150_000, {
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
