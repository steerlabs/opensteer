/**
 * Fast, single-Electron-boot real-Electron capture lifecycle contract smoke.
 *
 * Runs cleanly on both macOS and headless Linux (`ubuntu-24.04` under `xvfb-run -a`).
 * Proves the real Electron + Chromium compositing + WebCodecs H.264 encoder contract for
 * `TabCaptureService` and `TabStream`:
 * 0. Electron session/protocol contract parity + unexpected `getDisplayMedia` denial.
 * 1. Basic real WebContents capture on Lease A (`stream: 1`) with `OPEN`, `CONFIG`, H.264 keyframe.
 * 2. In-place restart regression: 3x lease release & re-lease on the same service with 0 respawns.
 * 3. Concurrent cross-Home isolation: Leases A & B both on `stream: 1` at `640x480` vs `960x540`.
 * 4. Independent teardown: releasing Lease A leaves Lease B delivering keyframes on `KEYREQ`.
 * 5. Encoder renderer crash & automatic `TabStream` recovery + diagnostics + higher epoch.
 * 6. Full teardown (`isProtocolHandled === false`) & clean recreation of a new `TabCaptureService`.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  TabStream,
  type BrowserPage,
  type CdpSession,
  type PageMediaStartRequest,
  type SurfaceBinding,
  type TabStreamDiagnostic,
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
import type { BrowserSurface, BrowserSurfaceId } from "@opensteer/protocol/browser";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  app,
  BrowserWindow,
  protocol,
  session,
  webContents,
  type MessagePortMain,
  type WebContents,
} from "electron";
import { internalEncoderScheme, registerDesktopAppScheme } from "../src/app/app-protocol.js";
import {
  encoderPartition,
  TabCaptureService,
  type MediaPortAttachSink,
  type TabCaptureDiagnostic,
  type TabCaptureLease,
} from "../src/browser/capture/tab-capture-service.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

const releaseSmokeGuard = installSmokeGuard("capture-lifecycle", 90_000);

const smokeProfile = mkdtempSync(path.join(tmpdir(), "opensteer-capture-lifecycle-smoke-"));
app.setPath("userData", smokeProfile);
app.setPath("sessionData", smokeProfile);
registerDesktopAppScheme(protocol);

const liveness = setInterval(() => undefined, 1_000);
let finished = false;
let stage = "startup";
const startedAt = performance.now();

app.on("before-quit", (event) => {
  if (!finished) event.preventDefault();
});
app.on("window-all-closed", () => undefined);

function progress(name: string, detail?: Record<string, unknown>): void {
  stage = name;
  process.stdout.write(
    `${JSON.stringify({
      event: "capture-lifecycle-smoke.stage",
      stage: name,
      elapsedMs: Math.round(performance.now() - startedAt),
      ...detail,
    })}\n`,
  );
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

type MediaCodecValue = (typeof MediaCodec)[keyof typeof MediaCodec];

interface ReceivedOpen {
  readonly stream: number;
  readonly codec: MediaCodecValue | undefined;
  readonly at: number;
}

interface ReceivedConfig {
  readonly stream: number;
  readonly body: MediaConfigBody;
  readonly at: number;
}

interface ReceivedFrame {
  readonly stream: number;
  readonly epoch: number;
  readonly sequence: number;
  readonly key: boolean;
  readonly codec: MediaCodecValue;
  readonly width: number;
  readonly height: number;
  readonly payloadLength: number;
  readonly config: MediaConfigBody | null;
  readonly at: number;
}

interface LeaseHarness {
  readonly lease: TabCaptureLease;
  readonly opens: ReceivedOpen[];
  readonly configs: ReceivedConfig[];
  readonly frames: ReceivedFrame[];
  readonly diagnostics: TabCaptureDiagnostic[];
  sendKeyReq(stream: number, epoch: number): void;
  closePorts(): void;
  release(): void;
}

function createLeaseHarness(
  service: TabCaptureService,
  owner: string,
  options?: { readonly onFrame?: (frame: ReceivedFrame, payload: Uint8Array) => void },
): LeaseHarness {
  const ports = new Map<number, MessagePortMain>();
  const configByStreamEpoch = new Map<string, MediaConfigBody>();
  const opens: ReceivedOpen[] = [];
  const configs: ReceivedConfig[] = [];
  const frames: ReceivedFrame[] = [];
  const diagnostics: TabCaptureDiagnostic[] = [];

  const portSink: MediaPortAttachSink = {
    attachMediaStreamPort: (stream, port) => {
      const previous = ports.get(stream);
      previous?.close();
      ports.set(stream, port);
      port.on("message", (event) => {
        const data: unknown = event.data;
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
        const at = performance.now();
        if (rec.type === MediaRecordType.OPEN) {
          opens.push({ stream, codec: rec.body.codec, at });
        } else if (rec.type === MediaRecordType.CONFIG) {
          configByStreamEpoch.set(`${stream}:${rec.body.epoch}`, rec.body);
          configs.push({ stream, body: rec.body, at });
        } else if (rec.type === MediaRecordType.FRAME) {
          const key = isKeyFrame(rec.header);
          const receivedFrame: ReceivedFrame = {
            stream,
            epoch: rec.header.epoch,
            sequence: rec.header.sequence,
            key,
            codec: rec.header.codec,
            width: rec.header.width,
            height: rec.header.height,
            payloadLength: rec.payload.byteLength,
            config: configByStreamEpoch.get(`${stream}:${rec.header.epoch}`) ?? null,
            at,
          };
          frames.push(receivedFrame);
          options?.onFrame?.(receivedFrame, new Uint8Array(rec.payload));
          port.postMessage(encodeAckRecord(stream, rec.header.epoch, rec.header.sequence));
        }
      });
      port.start();
      return true;
    },
  };

  const lease = service.lease({
    owner,
    portSink,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
  });

  const closePorts = () => {
    for (const port of ports.values()) port.close();
    ports.clear();
  };

  return {
    lease,
    opens,
    configs,
    frames,
    diagnostics,
    sendKeyReq: (stream, epoch) => {
      const port = ports.get(stream);
      assert(port, `No active MessagePortMain for owner=${owner} stream=${stream}`);
      port.postMessage(encodeKeyReqRecord(stream, epoch));
    },
    closePorts,
    release: () => {
      lease.release();
      closePorts();
    },
  };
}

function createTabStreamForWindow(options: {
  readonly lease: TabCaptureLease;
  readonly win: BrowserWindow;
  readonly stream: number;
  readonly surfaceId: BrowserSurfaceId;
  readonly width: number;
  readonly height: number;
  readonly onDiagnostic?: (diagnostic: TabStreamDiagnostic) => void;
}): TabStream {
  const { lease, win, stream, surfaceId, width, height, onDiagnostic } = options;
  const page = {
    media: {
      start: (request: PageMediaStartRequest) =>
        lease.startCapture(win.webContents, () => undefined, request),
      readPageScale: () => 1,
    },
    captureViewport: async () => {
      throw new Error(
        "Still fallback is disabled in capture-lifecycle smoke; live video frames are required.",
      );
    },
  } as unknown as BrowserPage;

  const binding: SurfaceBinding = {
    cdp: {} as CdpSession,
    incarnation: `inc-${surfaceId}`,
    page,
    surface: { geometryRevision: 1 } as BrowserSurface,
    targetId: `target-${surfaceId}`,
  };

  const tabStream = new TabStream({
    stream,
    surfaceId,
    readBinding: () => (win.isDestroyed() ? null : binding),
    readViewport: () => ({ width, height }),
    subscribeLedger: () => () => undefined,
    ...(onDiagnostic ? { onDiagnostic } : {}),
    retryBaseMs: 100,
    retryMaxMs: 500,
  });
  tabStream.start({
    maxLongSide: 1920,
    maxBitrateBps: 2_000_000,
    maxFps: 30,
  });
  return tabStream;
}

async function createCapturedPage(
  url: string,
  width: number,
  height: number,
): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    useContentSize: true,
    width,
    height,
    frame: false,
    focusable: false,
    skipTaskbar: true,
    show: false,
    paintWhenInitiallyHidden: true,
    enableLargerThanScreen: true,
    ...(process.platform === "darwin"
      ? { type: "panel", opacity: 0, hiddenInMissionControl: true }
      : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.setIgnoreMouseEvents(true);
  await win.loadURL(url);
  if (process.platform === "darwin") {
    win.showInactive();
  }
  win.webContents.invalidate();
  return win;
}

function findEncoderWebContents(): WebContents | undefined {
  return webContents
    .getAllWebContents()
    .find((wc) => !wc.isDestroyed() && wc.getURL().startsWith(`${internalEncoderScheme}://`));
}

function matchesAspect(
  width: number,
  height: number,
  expectedW: number,
  expectedH: number,
): boolean {
  if (width <= 0 || height <= 0) return false;
  return Math.abs(width / height - expectedW / expectedH) < 0.02;
}

function pageHtml(label: string, color: string): string {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>${label}</title></head>
<body style="margin:0;width:100vw;height:100vh;background:${color};display:flex;align-items:center;justify-content:center;color:#fff;font:700 32px system-ui">
  <div id="badge">${label} <span id="tick">0</span></div>
  <script>
    let tick = 0;
    setInterval(() => {
      tick += 1;
      document.getElementById("tick").textContent = String(tick);
    }, 100);
  </script>
</body>
</html>`;
}

const decoderHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>H264 Decoder</title></head>
<body>
<canvas id="c" width="32" height="32"></canvas>
<script>
const canvas = document.getElementById("c");
const ctx = canvas.getContext("2d", { willReadFrequently: true });
let decoder = null;
let configuredCodec = null;
let waitingForKey = true;
let decodedCount = 0;
let lastError = null;
let lastColor = null;

function parseSps(bytes) {
  for (let i = 0; i + 4 < bytes.length; i++) {
    let sc = 0;
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) sc = 3;
    else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) sc = 4;
    if (sc > 0) {
      const n = i + sc;
      if (n + 3 < bytes.length && (bytes[n] & 0x1f) === 7) {
        const h = (v) => v.toString(16).padStart(2, "0");
        return "avc1." + h(bytes[n + 1]) + h(bytes[n + 2]) + h(bytes[n + 3]);
      }
    }
  }
  return "avc1.42e01f";
}

function ensureDecoder(codec) {
  if (decoder && decoder.state === "configured" && configuredCodec === codec) return;
  if (decoder) { try { decoder.close(); } catch {} }
  configuredCodec = codec;
  waitingForKey = true;
  decoder = new VideoDecoder({
    output(frame) {
      ctx.drawImage(frame, 0, 0, 32, 32);
      const px = ctx.getImageData(4, 4, 1, 1).data;
      lastColor = { r: px[0], g: px[1], b: px[2] };
      decodedCount += 1;
      frame.close();
    },
    error(err) {
      lastError = err && err.message ? err.message : String(err);
    },
  });
  decoder.configure({ codec, hardwareAcceleration: "prefer-software", optimizeForLatency: true });
}

window.__feed = (b64, key, ts) => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (key) {
    ensureDecoder(parseSps(bytes));
    waitingForKey = false;
  }
  if (!decoder || decoder.state !== "configured" || waitingForKey) return;
  decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: ts, data: bytes }));
};
window.__sample = () => ({ decodedCount, lastError, lastColor });
</script>
</body>
</html>`;

async function run(): Promise<void> {
  app.on("web-contents-created", (_event, contents) => {
    contents.on("console-message", (details) => {
      if (details.level === "error") {
        process.stderr.write(
          `[capture-lifecycle-smoke:console:error] ${details.message} (${details.sourceId}:${details.lineNumber})\n`,
        );
      }
    });
  });

  await app.whenReady();
  progress("app-ready");

  const distDir = import.meta.dirname;
  const preloadPath = path.join(distDir, "browser-media-encoder-preload.cjs");

  // Local HTTP server serving two distinct colored pages.
  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/decoder") {
      res.end(decoderHtml);
      return;
    }
    if (req.url === "/b") {
      res.end(pageHtml("Page B (960x540)", "#2563eb"));
      return;
    }
    res.end(pageHtml("Page A (640x480)", "#dc2626"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;

  const createdWindows: BrowserWindow[] = [];
  const activeServices: TabCaptureService[] = [];
  const activeStreams: TabStream[] = [];
  const activeLeases: LeaseHarness[] = [];

  try {
    // -------------------------------------------------------------------------
    // Stage 0: Electron contract parity checks
    // -------------------------------------------------------------------------
    progress("stage-0-electron-contract-parity");
    const parityPartition = "opensteer-contract-parity-test";
    const s1 = session.fromPartition(parityPartition, { cache: false });
    const s2 = session.fromPartition(parityPartition, { cache: false });
    assert.strictEqual(s1, s2, "session.fromPartition must return the same Session instance");
    assert.equal(s1.protocol.isProtocolHandled(internalEncoderScheme), false);

    s1.protocol.handle(internalEncoderScheme, () => new Response("first"));
    assert.equal(s1.protocol.isProtocolHandled(internalEncoderScheme), true);
    assert.throws(
      () => s1.protocol.handle(internalEncoderScheme, () => new Response("duplicate")),
      "Registering protocol.handle a second time on the same scheme must throw",
    );
    s1.protocol.unhandle(internalEncoderScheme);
    assert.equal(s1.protocol.isProtocolHandled(internalEncoderScheme), false);
    s1.protocol.handle(internalEncoderScheme, () => new Response("re-registered"));
    assert.equal(s1.protocol.isProtocolHandled(internalEncoderScheme), true);
    s1.protocol.unhandle(internalEncoderScheme);
    assert.equal(s1.protocol.isProtocolHandled(internalEncoderScheme), false);

    const serviceDiagnostics: TabCaptureDiagnostic[] = [];
    const service = new TabCaptureService({
      distDir,
      preloadPath,
      onDiagnostic: (diagnostic) => {
        serviceDiagnostics.push(diagnostic);
        progress("service-diagnostic", { diagnostic });
      },
    });
    activeServices.push(service);
    await service.start();
    assert.equal(service.health().state, "ready", "TabCaptureService.start() must reach ready");

    const encoderWcInitial = findEncoderWebContents();
    assert(encoderWcInitial, "Expected hidden encoder webContents after start()");
    const unexpectedDisplayMedia = (await encoderWcInitial.executeJavaScript(
      `navigator.mediaDevices.getDisplayMedia({ video: true, audio: false }).then(() => "granted", (err) => "denied:" + (err && err.name ? err.name : String(err)))`,
    )) as string;
    assert(
      unexpectedDisplayMedia.startsWith("denied:"),
      `Unexpected getDisplayMedia with no active acquire must be denied, got ${unexpectedDisplayMedia}`,
    );
    assert.equal(service.health().state, "ready");
    progress("stage-0-passed", { unexpectedDisplayMedia });

    // -------------------------------------------------------------------------
    // Stage 1: Basic real WebContents capture on Lease A (stream: 1)
    // -------------------------------------------------------------------------
    progress("stage-1-basic-capture");
    const pageA = await createCapturedPage(`${origin}/a`, 640, 480);
    createdWindows.push(pageA);

    type EncodedPacket = { readonly b64: string; readonly key: boolean; readonly ts: number };
    const bufferedStage1Packets: EncodedPacket[] = [];
    let decoderWin: BrowserWindow | null = null;
    let decoderReady = false;
    let stage1Collecting = true;
    let decodeChain = Promise.resolve();
    const enqueuePacket = (packet: EncodedPacket) => {
      const win = decoderWin;
      if (!win || win.isDestroyed()) return;
      decodeChain = decodeChain
        .then(() =>
          win.isDestroyed()
            ? undefined
            : win.webContents.executeJavaScript(
                `window.__feed(${JSON.stringify(packet.b64)}, ${packet.key ? "true" : "false"}, ${packet.ts})`,
              ),
        )
        .catch(() => undefined);
    };
    const onStage1Frame = (frame: ReceivedFrame, payload: Uint8Array) => {
      if (!stage1Collecting || frame.codec !== MediaCodec.H264_ANNEX_B) return;
      const packet: EncodedPacket = {
        b64: Buffer.from(payload).toString("base64"),
        key: frame.key,
        ts: frame.sequence * 33_333,
      };
      if (decoderReady) {
        enqueuePacket(packet);
      } else {
        bufferedStage1Packets.push(packet);
      }
    };

    const leaseA = createLeaseHarness(service, "home-a", { onFrame: onStage1Frame });
    activeLeases.push(leaseA);
    const streamADiagnostics: TabStreamDiagnostic[] = [];
    const streamA = createTabStreamForWindow({
      lease: leaseA.lease,
      win: pageA,
      stream: 1,
      surfaceId: "tab_a" as BrowserSurfaceId,
      width: 640,
      height: 480,
      onDiagnostic: (d) => {
        streamADiagnostics.push(d);
        progress("stream-a-diagnostic", { diagnostic: d });
      },
    });
    activeStreams.push(streamA);

    await waitFor(
      () =>
        leaseA.opens.length >= 1 &&
        leaseA.configs.length >= 1 &&
        leaseA.frames.some(
          (frame) =>
            frame.key && frame.codec === MediaCodec.H264_ANNEX_B && frame.payloadLength > 0,
        ),
      15_000,
      () =>
        `stage-1 OPEN/CONFIG/keyframe (opens=${leaseA.opens.length}, configs=${leaseA.configs.length}, frames=${leaseA.frames.length}, streamDiag=${JSON.stringify(streamADiagnostics)}, serviceDiag=${JSON.stringify(serviceDiagnostics)})`,
    );
    const firstKeyA = leaseA.frames.find(
      (frame) => frame.key && frame.codec === MediaCodec.H264_ANNEX_B,
    )!;
    assert.equal(leaseA.opens[0]!.codec, MediaCodec.H264_ANNEX_B);
    assert(firstKeyA.config, "Expected CONFIG before first keyframe on Lease A");
    assert.equal(firstKeyA.config.viewportWidth, 640);
    assert.equal(firstKeyA.config.viewportHeight, 480);
    assert(
      matchesAspect(firstKeyA.width, firstKeyA.height, 640, 480),
      `Expected 4:3 frame for Page A, got ${firstKeyA.width}x${firstKeyA.height}`,
    );
    assert.equal(
      streamADiagnostics.length,
      0,
      `Expected zero stage-1 streamA diagnostics, got ${JSON.stringify(streamADiagnostics)} (serviceDiag=${JSON.stringify(serviceDiagnostics)})`,
    );

    // Open the headless VideoDecoder window after initial capture is live so it never contends
    // with cold GPU/SwiftShader startup during Stage 1 acquire, then replay buffered packets.
    decoderWin = new BrowserWindow({
      show: false,
      width: 64,
      height: 64,
      frame: false,
      focusable: false,
      skipTaskbar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    createdWindows.push(decoderWin);
    await decoderWin.loadURL(`${origin}/decoder`);
    decoderReady = true;
    for (const packet of bufferedStage1Packets.splice(0)) {
      enqueuePacket(packet);
    }
    const sampleDecoded = async () =>
      (await decoderWin!.webContents.executeJavaScript("window.__sample()")) as {
        readonly decodedCount: number;
        readonly lastError: string | null;
        readonly lastColor: { readonly r: number; readonly g: number; readonly b: number } | null;
      };

    const waitForDecodedColor = async (
      accept: (color: { readonly r: number; readonly g: number; readonly b: number }) => boolean,
      label: string,
    ) => {
      const deadline = Date.now() + 15_000;
      let last: Awaited<ReturnType<typeof sampleDecoded>> | null = null;
      while (Date.now() < deadline) {
        last = await sampleDecoded();
        if (last.lastError) {
          throw new Error(`${label}: VideoDecoder error: ${last.lastError}`);
        }
        if (last.lastColor && accept(last.lastColor)) return last.lastColor;
        await delay(25);
      }
      throw new Error(`Timed out waiting for ${label} (sample=${JSON.stringify(last)})`);
    };

    // Decode the initial live H.264 stream and prove Page A starts red (#dc2626).
    const redPixel = await waitForDecodedColor(
      (c) => c.r > 150 && c.g < 90 && c.b < 90,
      "stage-1 decoded initial red pixel",
    );

    // Mutate Page A to green (#16a34a) and prove decoded live H.264 frames reflect the mutation.
    await pageA.webContents.executeJavaScript(
      `document.body.style.background = "#16a34a"; const badge = document.getElementById("badge"); if (badge && badge.firstChild) badge.firstChild.textContent = "MUTATED-" + Date.now() + " ";`,
    );
    pageA.webContents.invalidate();
    const greenPixel = await waitForDecodedColor(
      (c) => c.g > 110 && c.r < 90 && c.b < 110,
      "stage-1 decoded mutated green pixel",
    );
    stage1Collecting = false;
    decoderReady = false;
    await decodeChain;
    if (!decoderWin.isDestroyed()) decoderWin.destroy();
    progress("stage-1-passed", {
      frameSize: `${firstKeyA.width}x${firstKeyA.height}`,
      payloadBytes: firstKeyA.payloadLength,
      liveFrames: leaseA.frames.length,
      redPixel,
      greenPixel,
    });

    // -------------------------------------------------------------------------
    // Stage 2: In-place restart regression (3x lease release & re-lease)
    // -------------------------------------------------------------------------
    progress("stage-2-in-place-restarts");
    await streamA.close();
    leaseA.release();

    for (const owner of ["home-a2", "home-a3", "home-a4"]) {
      const restartedLease = createLeaseHarness(service, owner);
      activeLeases.push(restartedLease);
      const restartedStream = createTabStreamForWindow({
        lease: restartedLease.lease,
        win: pageA,
        stream: 1,
        surfaceId: "tab_a" as BrowserSurfaceId,
        width: 640,
        height: 480,
      });
      activeStreams.push(restartedStream);

      await waitFor(
        () =>
          restartedLease.opens.length >= 1 &&
          restartedLease.configs.length >= 1 &&
          restartedLease.frames.some(
            (frame) =>
              frame.key && frame.codec === MediaCodec.H264_ANNEX_B && frame.payloadLength > 0,
          ),
        15_000,
        () =>
          `stage-2 restart ${owner} (opens=${restartedLease.opens.length}, configs=${restartedLease.configs.length}, frames=${restartedLease.frames.length})`,
      );
      await restartedStream.close();
      restartedLease.release();
    }
    assert.equal(service.health().state, "ready");
    assert.equal(
      service.health().respawns,
      0,
      `Expected 0 encoder respawns across 3 lease restarts, got ${service.health().respawns}`,
    );
    progress("stage-2-passed", { respawns: service.health().respawns });

    // -------------------------------------------------------------------------
    // Stage 3: Concurrent cross-Home isolation (Leases A & B both on stream: 1)
    // -------------------------------------------------------------------------
    progress("stage-3-concurrent-isolation");
    const pageB = await createCapturedPage(`${origin}/b`, 960, 540);
    createdWindows.push(pageB);

    const concurrentA = createLeaseHarness(service, "home-concurrent-a");
    const concurrentB = createLeaseHarness(service, "home-concurrent-b");
    activeLeases.push(concurrentA, concurrentB);

    const streamConcurrentA = createTabStreamForWindow({
      lease: concurrentA.lease,
      win: pageA,
      stream: 1,
      surfaceId: "tab_concurrent_a" as BrowserSurfaceId,
      width: 640,
      height: 480,
    });
    const streamBDiagnostics: TabStreamDiagnostic[] = [];
    const streamConcurrentB = createTabStreamForWindow({
      lease: concurrentB.lease,
      win: pageB,
      stream: 1,
      surfaceId: "tab_concurrent_b" as BrowserSurfaceId,
      width: 960,
      height: 540,
      onDiagnostic: (d) => streamBDiagnostics.push(d),
    });
    activeStreams.push(streamConcurrentA, streamConcurrentB);

    await waitFor(
      () =>
        concurrentA.configs.length >= 1 &&
        concurrentA.frames.some((frame) => frame.key) &&
        concurrentB.configs.length >= 1 &&
        concurrentB.frames.some((frame) => frame.key),
      15_000,
      () =>
        `stage-3 concurrent frames (A=${concurrentA.frames.length}, B=${concurrentB.frames.length})`,
    );
    // Let both streams run concurrently briefly so any cross-routing would surface.
    await delay(250);

    assert(concurrentA.configs.length >= 1 && concurrentA.frames.some((f) => f.key));
    for (const cfg of concurrentA.configs) {
      assert.equal(cfg.body.viewportWidth, 640, "Lease A must never see Lease B viewportWidth");
      assert.equal(cfg.body.viewportHeight, 480, "Lease A must never see Lease B viewportHeight");
      assert(
        matchesAspect(cfg.body.captureWidth, cfg.body.captureHeight, 640, 480),
        `Lease A CONFIG capture size ${cfg.body.captureWidth}x${cfg.body.captureHeight} did not match 640x480`,
      );
    }
    for (const frame of concurrentA.frames) {
      assert(
        matchesAspect(frame.width, frame.height, 640, 480),
        `Lease A frame ${frame.width}x${frame.height} did not match 640x480`,
      );
      assert(
        !matchesAspect(frame.width, frame.height, 960, 540),
        `Lease A received 960x540 frame ${frame.width}x${frame.height}`,
      );
    }

    assert(concurrentB.configs.length >= 1 && concurrentB.frames.some((f) => f.key));
    for (const cfg of concurrentB.configs) {
      assert.equal(cfg.body.viewportWidth, 960, "Lease B must never see Lease A viewportWidth");
      assert.equal(cfg.body.viewportHeight, 540, "Lease B must never see Lease A viewportHeight");
      assert(
        matchesAspect(cfg.body.captureWidth, cfg.body.captureHeight, 960, 540),
        `Lease B CONFIG capture size ${cfg.body.captureWidth}x${cfg.body.captureHeight} did not match 960x540`,
      );
    }
    for (const frame of concurrentB.frames) {
      assert(
        matchesAspect(frame.width, frame.height, 960, 540),
        `Lease B frame ${frame.width}x${frame.height} did not match 960x540`,
      );
      assert(
        !matchesAspect(frame.width, frame.height, 640, 480),
        `Lease B received 640x480 frame ${frame.width}x${frame.height}`,
      );
    }
    progress("stage-3-passed", {
      leaseAFrames: concurrentA.frames.length,
      leaseASize: `${concurrentA.frames[0]!.width}x${concurrentA.frames[0]!.height}`,
      leaseBFrames: concurrentB.frames.length,
      leaseBSize: `${concurrentB.frames[0]!.width}x${concurrentB.frames[0]!.height}`,
    });

    // -------------------------------------------------------------------------
    // Stage 4: Independent teardown (release Lease A, Lease B stays live)
    // -------------------------------------------------------------------------
    progress("stage-4-independent-teardown");
    await streamConcurrentA.close();
    concurrentA.release();

    const lastBFrameBeforeKeyReq = concurrentB.frames.at(-1)!;
    const afterReleaseA = performance.now();
    concurrentB.sendKeyReq(1, lastBFrameBeforeKeyReq.epoch);
    pageB.webContents.invalidate();

    await waitFor(
      () =>
        concurrentB.frames.some(
          (frame) =>
            frame.at >= afterReleaseA &&
            frame.key &&
            matchesAspect(frame.width, frame.height, 960, 540),
        ),
      10_000,
      "stage-4 Lease B keyframe after Lease A release",
    );
    assert.equal(streamConcurrentB.state, "live");
    assert.equal(streamBDiagnostics.length, 0);
    progress("stage-4-passed");

    // -------------------------------------------------------------------------
    // Stage 4b: Peer-side MessagePort close detection & automatic recovery
    // -------------------------------------------------------------------------
    progress("stage-4b-peer-port-close-recovery");
    const epochBeforePortClose = concurrentB.frames.at(-1)!.epoch;
    concurrentB.closePorts();
    await waitFor(
      () =>
        concurrentB.diagnostics.some(
          (d) => d.event === "media.capture.capture-ended" && d.reason === "uplink-port-closed",
        ) &&
        concurrentB.frames.some(
          (frame) =>
            frame.key &&
            frame.epoch > epochBeforePortClose &&
            matchesAspect(frame.width, frame.height, 960, 540),
        ) &&
        streamBDiagnostics.some((d) => d.event === "browser.stream.recovered"),
      15_000,
      () =>
        `stage-4b peer-port-close recovery (leaseDiag=${JSON.stringify(concurrentB.diagnostics)}, streamDiag=${JSON.stringify(streamBDiagnostics)}, maxEpoch=${concurrentB.frames.at(-1)?.epoch ?? 0} vs before=${epochBeforePortClose})`,
    );
    progress("stage-4b-passed", {
      epochBeforePortClose,
      recoveredEpoch: concurrentB.frames.at(-1)!.epoch,
    });

    // Clear Stage 4b stream diagnostics so Stage 5 asserts fresh crash diagnostics.
    streamBDiagnostics.length = 0;

    // -------------------------------------------------------------------------
    // Stage 5: Encoder renderer crash & automatic TabStream recovery
    // -------------------------------------------------------------------------
    progress("stage-5-encoder-crash-recovery");
    const epochBeforeCrash = concurrentB.frames.at(-1)!.epoch;
    const encoderWcToCrash = findEncoderWebContents();
    assert(encoderWcToCrash, "Expected live encoder webContents before crash");
    const encoderPid = encoderWcToCrash.getOSProcessId();
    assert(
      encoderPid > 0 &&
        encoderPid !== process.pid &&
        encoderPid !== pageB.webContents.getOSProcessId(),
      `Expected distinct encoder renderer OS PID, got ${encoderPid}`,
    );
    // SIGKILL terminates the renderer immediately on both Linux (without Crashpad stalls) and macOS.
    process.kill(encoderPid, "SIGKILL");

    await waitFor(
      () =>
        serviceDiagnostics.some((d) => d.event === "media.capture.renderer-lost") &&
        streamBDiagnostics.some(
          (d) => d.event === "browser.stream.retry-scheduled" && d.reason.length > 0,
        ) &&
        concurrentB.frames.some(
          (frame) =>
            frame.key &&
            frame.epoch > epochBeforeCrash &&
            matchesAspect(frame.width, frame.height, 960, 540),
        ) &&
        streamBDiagnostics.some((d) => d.event === "browser.stream.recovered"),
      20_000,
      () =>
        `stage-5 recovery (serviceDiag=${JSON.stringify(serviceDiagnostics.map((d) => d.event))}, streamDiag=${JSON.stringify(streamBDiagnostics)}, maxEpoch=${concurrentB.frames.at(-1)?.epoch ?? 0} vs before=${epochBeforeCrash})`,
    );

    const retryDiag = streamBDiagnostics.find((d) => d.event === "browser.stream.retry-scheduled");
    assert(
      retryDiag?.event === "browser.stream.retry-scheduled" && retryDiag.reason.length > 0,
      "Expected non-empty retry-scheduled reason",
    );
    const recoveredDiag = streamBDiagnostics.find((d) => d.event === "browser.stream.recovered");
    assert(
      recoveredDiag?.event === "browser.stream.recovered" && recoveredDiag.afterAttempts >= 1,
      "Expected browser.stream.recovered diagnostic",
    );
    const recoveredFrame = concurrentB.frames.find(
      (frame) => frame.key && frame.epoch > epochBeforeCrash,
    )!;
    assert.equal(service.health().state, "ready");
    assert(service.health().respawns >= 1, "Expected encoder respawn count >= 1 after crash");
    progress("stage-5-passed", {
      epochBeforeCrash,
      recoveredEpoch: recoveredFrame.epoch,
      respawns: service.health().respawns,
      retryReason: retryDiag.reason,
      afterAttempts: recoveredDiag.afterAttempts,
    });

    // -------------------------------------------------------------------------
    // Stage 6: Full teardown & service recreation
    // -------------------------------------------------------------------------
    progress("stage-6-teardown-and-recreation");
    await streamConcurrentB.close();
    concurrentB.release();
    await service.close();

    assert.equal(service.health().state, "closed");
    const encoderSession = session.fromPartition(encoderPartition, { cache: false });
    assert.equal(
      encoderSession.protocol.isProtocolHandled(internalEncoderScheme),
      false,
      "Expected encoder scheme protocol to be unhandled after service.close()",
    );

    const service2 = new TabCaptureService({ distDir, preloadPath });
    activeServices.push(service2);
    await service2.start();
    assert.equal(service2.health().state, "ready");

    const lease2 = createLeaseHarness(service2, "home-recreated");
    activeLeases.push(lease2);
    const stream2 = createTabStreamForWindow({
      lease: lease2.lease,
      win: pageA,
      stream: 1,
      surfaceId: "tab_recreated" as BrowserSurfaceId,
      width: 640,
      height: 480,
    });
    activeStreams.push(stream2);

    await waitFor(
      () =>
        lease2.opens.length >= 1 &&
        lease2.configs.length >= 1 &&
        lease2.frames.some(
          (frame) =>
            frame.key && frame.codec === MediaCodec.H264_ANNEX_B && frame.payloadLength > 0,
        ),
      15_000,
      "stage-6 keyframe from recreated TabCaptureService",
    );

    await stream2.close();
    lease2.release();
    await service2.close();
    assert.equal(service2.health().state, "closed");
    assert.equal(
      encoderSession.protocol.isProtocolHandled(internalEncoderScheme),
      false,
      "Expected encoder scheme protocol to be unhandled after second service.close()",
    );

    for (const win of createdWindows.splice(0)) {
      if (!win.isDestroyed()) win.destroy();
    }
    await waitFor(
      () => webContents.getAllWebContents().filter((wc) => !wc.isDestroyed()).length === 0,
      5_000,
      () =>
        `all smoke webContents destroyed (remaining=${webContents.getAllWebContents().filter((wc) => !wc.isDestroyed()).length})`,
    );

    progress("passed", { totalElapsedMs: Math.round(performance.now() - startedAt) });
  } finally {
    for (const stream of activeStreams) await stream.close().catch(() => undefined);
    for (const lease of activeLeases) lease.release();
    for (const svc of activeServices) await svc.close().catch(() => undefined);
    for (const win of createdWindows) {
      if (!win.isDestroyed()) win.destroy();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

void withTimeout(run(), 80_000, {
  timeoutError: () => new Error(`Electron capture lifecycle smoke stalled at ${stage}`),
}).then(
  async () => {
    finished = true;
    clearInterval(liveness);
    releaseSmokeGuard();
    await rm(smokeProfile, { recursive: true, force: true }).catch(() => undefined);
    app.exit(0);
  },
  async (error) => {
    finished = true;
    clearInterval(liveness);
    releaseSmokeGuard();
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    await rm(smokeProfile, { recursive: true, force: true }).catch(() => undefined);
    app.exit(1);
  },
);
