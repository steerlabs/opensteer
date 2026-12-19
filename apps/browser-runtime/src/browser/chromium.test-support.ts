import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultBrowserViewport,
  SessionCdpRouter,
  type CdpParameters,
} from "@opensteer/browser-core";

import {
  BrowserController,
  HostSignIns,
  SessionFiles,
  SurfaceLedger,
  type BrowserContext,
  type BrowserPage,
  type BrowserLoginAuthority,
  type CdpSession,
} from "@opensteer/browser-runtime-core";
import { FakeSink, validClaims } from "@opensteer/browser-runtime-core/test-support";
import {
  decodeMediaRecord,
  encodeAckRecord,
  MediaRecordType,
  peekMediaRecord,
  readFrameHeader,
} from "@opensteer/media";
import {
  type BrowserAttachTicketClaims,
  type BrowserRuntimeServerMessage,
  type BrowserSurfaceId,
} from "@opensteer/protocol";

import { runHarness, sendAsAgent, startHarnessBridge } from "./browser-harness.test-support.js";
import {
  cleanup,
  findChromium,
  TestChromiumLauncher as PlaywrightChromiumLauncher,
  waitForBrowserState,
} from "./browser-test-lifecycle.js";

const executablePath = findChromium();

interface PageSizeRequest {
  readonly height: number;
  readonly width: number;
}

interface PageState {
  readonly clientWidth: number;
  readonly dpr: number;
  readonly height: number;
  readonly screenHeight: number;
  readonly screenWidth: number;
  readonly width: number;
}

interface PointerEntry {
  readonly buttons: number;
  readonly height: number;
  readonly target: string;
  readonly type: string;
  readonly width: number;
  readonly x: number;
  readonly y: number;
}

interface CdpLogEntry {
  readonly at: number;
  readonly method: string;
  readonly parameters: Record<string, unknown> | undefined;
  readonly targetId: string;
}

/** A picture Chromium cast of a page for its media stream, as the cast's metadata described it. */
interface CastPicture {
  readonly at: number;
  readonly data: Buffer;
  /** Chromium's visible surface size before the encoder applies its dimensional limits. */
  readonly deviceHeight: number;
  readonly deviceWidth: number;
  readonly pageScale: number;
}

/**
 * The cast pictures of one page that its media stream sent, in the order a viewer got them.
 * Chromium can deliver a cast frame after one it painted later; such a frame is never what a
 * viewer is shown, so only the frames the stream sent count as pictured.
 */
class FrameTap {
  readonly trace: CastPicture[] = [];
  /** Every frame of the page's platform channel, as Chromium cast it. */
  readonly #cast: CastPicture[] = [];
  #session: CdpSession | null = null;

  attach(session: CdpSession): void {
    if (this.#session) return;
    this.#session = session;
    session.on("Page.screencastFrame", (parameters) => {
      const frame = asRecord(parameters);
      const metadata = asRecord(frame.metadata);
      this.#cast.push({
        at: performance.now(),
        data: Buffer.from(String(frame.data), "base64"),
        deviceHeight: Number(metadata.deviceHeight),
        deviceWidth: Number(metadata.deviceWidth),
        pageScale: Number(metadata.pageScaleFactor ?? 1),
      });
    });
  }

  /** The media stream sent `payload`: the cast frame with those bytes is now pictured. */
  sent(payload: Uint8Array): void {
    const picture = this.#cast.findLast((cast) => cast.data.equals(payload));
    if (picture) this.trace.push({ ...picture, at: performance.now() });
  }
}

/**
 * One Browser Session wired as the Browser Runtime wires it, on a fixture
 * site. The ledger's page channels are observed, so each test can count the
 * size writes and casts a step caused, and see every picture a media stream cast.
 */
async function startFollowSession(
  options: {
    readonly path?: string;
    readonly claims?: Partial<BrowserAttachTicketClaims>;
    readonly loginAuthority?: BrowserLoginAuthority;
    readonly args?: readonly string[];
  } = {},
) {
  const site = await serveFollowFixture();
  cleanup.push(() => site.close());
  const claims = { ...validClaims(), popupFollowVersion: 1 as const, ...options.claims };
  const browser = await new PlaywrightChromiumLauncher({
    chromiumSandbox: false,
    executablePath,
    headless: true,
    ...(options.args ? { args: [...options.args] } : {}),
  }).launch({
    initialViewport: { devicePixelRatio: 1, ...defaultBrowserViewport },
    partitionKey: `session:${claims.sessionId}`,
    sessionId: claims.sessionId,
    storage: { kind: "guest" },
  });
  cleanup.push(() => browser.close());
  const cdpLog: CdpLogEntry[] = [];
  const frameTaps = new Map<string, FrameTap>();
  const context = observeContext(browser.context, cdpLog, frameTaps);
  const root = context.pages()[0];
  if (!root) throw new Error("Missing root page");
  const rootTargetId = await root.targetId();
  const files = new SessionFiles(join(tmpdir(), `opensteer-follow-files-${randomUUID()}`));
  const cdpRouter = new SessionCdpRouter(browser.cdp);
  cleanup.push(() => cdpRouter.close());
  const ledger = new SurfaceLedger(context, {
    claimTarget: (targetId, openerId, woke) =>
      cdpRouter.claimTarget(claims.sessionId, targetId, openerId, woke),
    claimPopup: (targetId, openerId) => cdpRouter.claimPopup(claims.sessionId, targetId, openerId),
    rootPages: [root],
  });
  cdpRouter.registerSession(
    claims.sessionId,
    rootTargetId,
    (targetId) => ledger.resolveTarget(targetId),
    files.root,
  );
  await ledger.start();
  cleanup.push(() => ledger.close());
  const sink = new FakeSink();
  const controller = new BrowserController({
    cdpRouter,
    claims,
    files,
    ledger,
    loginAuthority: options.loginAuthority,
    replaceSiteCookies: (target, cookies, deadline) =>
      browser.replaceSiteCookies(target, cookies, deadline),
    signIns: testSignIns(),
    sink,
  });
  await controller.start();
  cleanup.push(() => controller.close());
  // The media link's far end acknowledges each picture as the Host does for a viewer that keeps up.
  const mediaControls = new Map<number, (record: Uint8Array) => void>();
  const streamedSurfaces = new Map<number, BrowserSurfaceId>();
  controller.setMediaSink({
    sendRecord: (record) => {
      if (peekMediaRecord(record).type !== MediaRecordType.FRAME) return;
      const { stream, epoch, sequence } = readFrameHeader(record);
      const surfaceId = streamedSurfaces.get(stream);
      const targetId = surfaceId ? ledger.binding(surfaceId)?.targetId : undefined;
      const frame = decodeMediaRecord(record);
      if (targetId && frame.type === MediaRecordType.FRAME)
        frameTaps.get(targetId)?.sent(frame.payload);
      // After the send returns, as an ACK crossing the link would: the producer holds Chromium's
      // acknowledgement for this picture only once its send has returned.
      queueMicrotask(() => mediaControls.get(stream)?.(encodeAckRecord(stream, epoch, sequence)));
    },
    registerControl: (stream, onControl) => {
      mediaControls.set(stream, onControl);
      return () => {
        if (mediaControls.get(stream) === onControl) mediaControls.delete(stream);
      };
    },
  });
  let mediaStreams = 0;
  const rootSurfaceId = ledger.surfaceIdForTarget(rootTargetId);
  if (!rootSurfaceId) throw new Error("Missing root surface");
  const targetOf = (surfaceId: BrowserSurfaceId) => {
    const binding = ledger.binding(surfaceId);
    if (!binding) throw new Error(`Surface ${surfaceId} is gone.`);
    return binding.targetId;
  };
  const sent = (surfaceId: BrowserSurfaceId, method: string) => {
    const targetId = targetOf(surfaceId);
    return cdpLog
      .filter((entry) => entry.targetId === targetId && entry.method === method)
      .map((entry) => entry.parameters ?? {});
  };
  const frameTap = (surfaceId: BrowserSurfaceId) => {
    const tap = frameTaps.get(targetOf(surfaceId));
    if (!tap) throw new Error(`Surface ${surfaceId} has no observed channel.`);
    return tap;
  };
  const read = async (surfaceId: BrowserSurfaceId, expression: string): Promise<unknown> => {
    const binding = ledger.binding(surfaceId);
    if (!binding) throw new Error(`Surface ${surfaceId} is gone.`);
    // The platform's own channel: reading a page is not an agent command.
    const result = await binding.cdp.send<{
      exceptionDetails?: unknown;
      result?: { value?: unknown };
    }>("Runtime.evaluate", {
      awaitPromise: true,
      expression,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(`Page evaluation failed: ${expression}`);
    return result.result?.value;
  };
  const origin = site.origin;
  const session = {
    agent: (method: string, parameters?: CdpParameters, sessionId?: string) =>
      sendAsAgent(
        (message) => controller.handle(message),
        sink.messages,
        method,
        parameters,
        sessionId,
      ),
    browser,
    cdpRouter,
    claims,
    files,
    closeBrowser: () => browser.close(),
    /** Every command the platform sent the page, in order. */
    commands: (surfaceId: BrowserSurfaceId) => {
      const targetId = targetOf(surfaceId);
      return cdpLog.filter((entry) => entry.targetId === targetId);
    },
    controller,
    errors: () => sink.messages.filter((message) => message.type === "browser.error"),
    fit: (surfaceId: BrowserSurfaceId, size: PageSizeRequest) =>
      controller.handle({ ...size, surfaceId, type: "viewport.set" }),
    follow: (surfaceId: BrowserSurfaceId, size: PageSizeRequest) =>
      controller.handle({ ...size, surfaceId, type: "viewport.follow" }),
    /** Waits until the page is laid out at `size`. */
    laidOut: (surfaceId: BrowserSurfaceId, size: PageSizeRequest) =>
      waitForAsync(async () => {
        const state = asRecord(
          await read(surfaceId, "({ width: innerWidth, height: innerHeight })").catch(() => ({})),
        );
        return state.width === size.width && state.height === size.height;
      }),
    ledger,
    loaded: (surfaceId: BrowserSurfaceId) =>
      waitForAsync(async () => {
        const state = asRecord(
          await read(surfaceId, "({ ready: document.readyState, href: location.href })").catch(
            () => ({}),
          ),
        );
        return state.ready === "complete" && String(state.href).startsWith(origin);
      }),
    metricsWrites: (surfaceId: BrowserSurfaceId) =>
      sent(surfaceId, "Emulation.setDeviceMetricsOverride"),
    /** Opens a popup from the agent's page and answers its surface once registered. */
    openPopup: async (agentSessionId: string): Promise<BrowserSurfaceId> => {
      const before = new Set(ledger.snapshot().map((surface) => surface.id));
      await sendAsAgent(
        (message) => controller.handle(message),
        sink.messages,
        "Runtime.evaluate",
        {
          expression: `window.open(${JSON.stringify(`${origin}/plain?popup`)}, "_blank") !== null`,
        },
        agentSessionId,
      );
      let popup: BrowserSurfaceId | undefined;
      await waitFor(() => {
        popup = ledger
          .snapshot()
          .find((surface) => surface.openerId != null && !before.has(surface.id))?.id;
        return popup !== undefined;
      });
      await waitForAsync(async () => {
        const surface = ledger.snapshot().find((candidate) => candidate.id === popup);
        if (!surface || (surface.geometryRevision ?? 0) < 1) return false;
        const state = asRecord(
          await read(popup!, "({ ready: document.readyState, href: location.href })").catch(
            () => ({}),
          ),
        );
        return state.ready === "complete" && String(state.href).startsWith(origin);
      });
      return popup!;
    },
    origin,
    pageState: async (surfaceId: BrowserSurfaceId) =>
      (await read(
        surfaceId,
        "({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, screenWidth: screen.width, screenHeight: screen.height, clientWidth: document.documentElement.clientWidth })",
      )) as PageState,
    /** Every picture Chromium cast of the page that its media stream sent, in the order sent. */
    pictures: (surfaceId: BrowserSurfaceId) => frameTap(surfaceId).trace,
    read,
    rootSurfaceId,
    rootTargetId,
    screencastStarts: (surfaceId: BrowserSurfaceId) => sent(surfaceId, "Page.startScreencast"),
    sink,
    /** A person watches the page: its media stream starts, as the Host starts one for a viewer. */
    watch: (surfaceId: BrowserSurfaceId, maxLongSide = 2_560) => {
      streamedSurfaces.set(++mediaStreams, surfaceId);
      return controller.handle({
        type: "media.start",
        stream: mediaStreams,
        surfaceId,
        maxLongSide,
        maxBitrateBps: 2_500_000,
        maxFps: 30,
      });
    },
  };
  if (options.path) {
    await rootCdpNavigate(ledger, rootSurfaceId, `${origin}${options.path}`);
    await session.loaded(rootSurfaceId);
  }
  return session;
}

async function rootCdpNavigate(
  ledger: SurfaceLedger,
  surfaceId: BrowserSurfaceId,
  url: string,
): Promise<void> {
  const binding = ledger.binding(surfaceId);
  if (!binding) throw new Error("Missing the page to navigate");
  await binding.cdp.send("Page.navigate", { url });
}

/** The fixture pages: each records its size at first layout and every trusted pointer event. */
async function serveFollowFixture(): Promise<{
  readonly origin: string;
  close(): Promise<void>;
}> {
  const page = (title: string, head: string, body: string) =>
    `<!doctype html><meta charset="utf-8"><title>${title}</title>${head}<style>html,body{margin:0}</style>
<script>
window.loadSize = { width: innerWidth, height: innerHeight };
window.resizes = [];
addEventListener("resize", () => resizes.push({ width: innerWidth, height: innerHeight }));
window.pointerLog = [];
for (const type of ["mousedown", "mouseup", "mousemove"]) {
  addEventListener(type, (event) => {
    if (event.isTrusted) pointerLog.push({ type, buttons: event.buttons, x: event.clientX, y: event.clientY, width: innerWidth, height: innerHeight, target: event.target.id || event.target.tagName });
  }, true);
}
</script>${body}`;
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://fixture").pathname;
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (path === "/press") {
      response.end(page("Press", "", '<div id="pad" style="position:fixed;inset:0"></div>'));
      return;
    }
    if (path === "/mobile") {
      response.end(
        page(
          "Phone layout",
          '<meta name="viewport" content="width=device-width,initial-scale=1">',
          "<p>Phone layout</p>",
        ),
      );
      return;
    }
    if (path === "/scrollbar") {
      response.end(
        page(
          "Styled scrollbar",
          "<style>::-webkit-scrollbar{width:17px;height:17px;background:#ccc}::-webkit-scrollbar-thumb{background:#888}#tall{height:5000px}#edge{position:fixed;top:40px;right:0;width:12px;height:40px;padding:0;border:0;background:#c00}</style>",
          '<div id="tall"><p id="state">styled scrollbar</p></div><button id="edge" aria-label="Edge"></button>',
        ),
      );
      return;
    }
    response.end(page("Plain", "", '<p id="state">static</p>'));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  return {
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
    origin: `http://127.0.0.1:${address.port}`,
  };
}

/**
 * The engine's context as the ledger sees it, with every command the ledger's
 * page channels send recorded against the page's target, and every
 * screencast frame passing through that page's tap.
 */
function observeContext(
  context: BrowserContext,
  log: CdpLogEntry[],
  taps: Map<string, FrameTap>,
): BrowserContext {
  const wrapped = new WeakMap<BrowserPage, BrowserPage>();
  const listeners = new Map<(page: BrowserPage) => void, (page: BrowserPage) => void>();
  const wrap = (page: BrowserPage): BrowserPage => {
    const existing = wrapped.get(page);
    if (existing) return existing;
    const observed: BrowserPage = {
      agentCdp: () => page.agentCdp(),
      captureViewport: (request) => page.captureViewport(request),
      cdp: async () => {
        const targetId = await page.targetId();
        let tap = taps.get(targetId);
        if (!tap) {
          tap = new FrameTap();
          taps.set(targetId, tap);
        }
        return observeCdp(await page.cdp(), targetId, log, tap);
      },
      close: () => page.close(),
      isClosed: () => page.isClosed(),
      offClose: (listener) => page.offClose(listener),
      offMetadataChanged: (listener) => page.offMetadataChanged(listener),
      onClose: (listener) => page.onClose(listener),
      onMetadataChanged: (listener) => page.onMetadataChanged(listener),
      opener: async () => {
        const opener = await page.opener();
        return opener ? wrap(opener) : null;
      },
      ...(page.hasOpenerAccess ? { hasOpenerAccess: () => page.hasOpenerAccess!() } : {}),
      get openedInBackground() {
        return page.openedInBackground === true;
      },
      targetId: () => page.targetId(),
      title: () => page.title(),
      url: () => page.url(),
    };
    wrapped.set(page, observed);
    return observed;
  };
  return {
    createPage: async (options) => {
      const own = options?.own;
      return wrap(
        await context.createPage({
          ...(options?.restore === undefined ? {} : { restore: options.restore }),
          ...(own ? { own: (page: BrowserPage) => own(wrap(page)) } : {}),
        }),
      );
    },
    handOff: (listener) =>
      context.handOff((page, opener, inferred) =>
        listener(wrap(page), opener ? wrap(opener) : null, inferred),
      ),
    onPopup: (listener) => context.onPopup(listener),
    offPage: (listener) => {
      const observed = listeners.get(listener);
      if (!observed) return;
      listeners.delete(listener);
      context.offPage(observed);
    },
    onPage: (listener) => {
      const observed = (page: BrowserPage) => listener(wrap(page));
      listeners.set(listener, observed);
      context.onPage(observed);
    },
    pages: () => context.pages().map(wrap),
  };
}

function observeCdp(
  session: CdpSession,
  targetId: string,
  log: CdpLogEntry[],
  tap: FrameTap,
): CdpSession {
  tap.attach(session);
  return {
    get rasterScale() {
      return session.rasterScale;
    },
    close: () => session.close(),
    detach: () => session.detach(),
    off: (event, listener) => session.off(event, listener),
    on: (event, listener) => session.on(event, listener),
    onEvent: (listener) => session.onEvent(listener),
    send: <Result = unknown>(method: string, parameters?: Record<string, unknown>) => {
      log.push({ at: performance.now(), method, parameters, targetId });
      return session.send<Result>(method, parameters);
    },
  };
}

/**
 * The picture has its page's shape. Scaling rounds each side by under a
 * pixel, which moves the cross product by at most the sum of the page's sides.
 */
function sameShape(raster: PageSizeRequest, page: PageSizeRequest): boolean {
  const error = Math.abs(raster.width * page.height - raster.height * page.width);
  return error <= page.width + page.height;
}

/** A JPEG's pixel size, read from its start-of-frame marker. */
function jpegSize(data: Buffer): {
  readonly height: number;
  readonly width: number;
} {
  let offset = 2;
  while (offset + 9 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = data[offset + 1]!;
    const length = data.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: data.readUInt16BE(offset + 5),
        width: data.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  throw new Error("The frame is not a JPEG with a frame header.");
}

/** A box of a frame's pixels, and the frame's own pixel size. */
interface PictureBox {
  readonly bottom: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly width: number;
}

/**
 * Where a frame pictures pure red, in its pixels, or null if nowhere. A page
 * decodes the JPEG, as a viewer's image element does; JPEG and colour
 * conversion move the exact value, never the hue.
 */
async function redBoxInFrame(
  read: (expression: string) => Promise<unknown>,
  frame: { readonly data: Buffer },
): Promise<PictureBox | null> {
  const box = await read(`(async () => {
    const bytes = Uint8Array.from(atob(${JSON.stringify(frame.data.toString("base64"))}), (character) => character.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 0, bitmap.width, bitmap.height).data;
    let left = bitmap.width, top = bitmap.height, right = 0, bottom = 0;
    for (let y = 0; y < bitmap.height; y += 1) {
      for (let x = 0; x < bitmap.width; x += 1) {
        const offset = (y * bitmap.width + x) * 4;
        const red = pixels[offset], green = pixels[offset + 1], blue = pixels[offset + 2];
        if (red > 150 && red - green > 100 && red - blue > 100) {
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x + 1);
          bottom = Math.max(bottom, y + 1);
        }
      }
    }
    return right === 0 ? null : { bottom, height: bitmap.height, left, right, top, width: bitmap.width };
  })()`);
  return box ? (box as PictureBox) : null;
}

function testSignIns(): HostSignIns {
  return new HostSignIns({ authority: undefined, runtimeId: "test" });
}

function boundarySecrets() {
  return {
    corsHeader: `fake-acao-${randomBytes(16).toString("hex")}`,
    privateWorld: `fake-private-world-${randomBytes(16).toString("hex")}`,
    rotatedSessionA: `fake-rotated-a-${randomBytes(16).toString("hex")}`,
    sessionA: `fake-session-a-${randomBytes(16).toString("hex")}`,
    sessionB: `fake-session-b-${randomBytes(16).toString("hex")}`,
    storageB: `fake-storage-b-${randomBytes(16).toString("hex")}`,
  };
}

/**
 * Two sites the person is signed in to. Site A's page says whether its
 * session cookie arrived, never what it was, and rotates it on every load.
 */
function serveBoundaryFixture(
  secrets: ReturnType<typeof boundarySecrets>,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const host = request.headers.host?.split(":", 1)[0];
  const sessionCookie = (name: string, value: string) =>
    `${name}=${value}; HttpOnly; Path=/; SameSite=Lax`;
  const html = (title: string, body = "") =>
    `<!doctype html><meta charset="utf-8"><title>${title}</title>${body}`;
  if (host === "site-b.test" && request.url === "/login") {
    response
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": sessionCookie("session_b", secrets.sessionB),
      })
      .end(
        html(
          "Site B login",
          `<script>localStorage.setItem("token_b", ${JSON.stringify(secrets.storageB)})</script>`,
        ),
      );
    return;
  }
  if (host === "site-a.test" && request.url === "/login") {
    response
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": [
          sessionCookie("session_a", secrets.sessionA),
          "visible_a=page-visible; Path=/; SameSite=Lax",
        ],
      })
      .end(html("Site A login"));
    return;
  }
  if (host === "site-b.test" && request.url === "/cors") {
    // Not the requesting origin: the page's fetch fails without seeing it.
    response
      .writeHead(200, {
        "access-control-allow-origin": secrets.corsHeader,
        "content-type": "text/plain; charset=utf-8",
      })
      .end("cross-origin body");
    return;
  }
  if (host === "site-a.test" && request.url === "/app") {
    const cookie = request.headers.cookie ?? "";
    const signedIn =
      cookie.includes(`session_a=${secrets.sessionA}`) ||
      cookie.includes(`session_a=${secrets.rotatedSessionA}`);
    response
      .writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": sessionCookie("session_a", secrets.rotatedSessionA),
      })
      .end(
        html(
          "Site A app",
          `<body data-signed-in="${signedIn ? "yes" : "no"}">
<button id="count" style="position:fixed;left:20px;top:20px;width:160px;height:40px">Count</button>
<input id="name" style="position:fixed;left:20px;top:80px;width:200px;height:30px">
<input id="file" type="file" style="position:fixed;left:20px;top:130px">
<input id="hidden" type="file" style="display:none">
<button id="choose" style="position:fixed;left:20px;top:180px;width:160px;height:40px">Add file</button>
<script>
window.clicks = 0;
window.keys = [];
document.getElementById("name").addEventListener("keydown", (event) => { if (event.isTrusted) window.keys.push(event.key); });
document.getElementById("count").addEventListener("click", () => { window.clicks += 1; });
document.getElementById("choose").addEventListener("click", () => document.getElementById("hidden").click());
console.log("site-a page ready");
</script>`,
        ),
      );
    return;
  }
  response.writeHead(404, { "content-type": "text/plain" }).end("not found");
}

function foundSecrets(secrets: Record<string, string>, value: unknown): string[] {
  const serialized = JSON.stringify(value);
  return Object.entries(secrets)
    .filter(([, secret]) => serialized.includes(secret))
    .map(([label]) => label)
    .sort();
}

function evaluationValue(value: unknown): unknown {
  return asRecord(asRecord(value).result).value;
}

/** The dialog the person sees now, as the latest `browser.dialog.changed` named it. */
function shownDialog(messages: readonly BrowserRuntimeServerMessage[]) {
  const latest = messages.findLast((message) => message.type === "browser.dialog.changed");
  if (latest?.type !== "browser.dialog.changed" || !latest.dialog) {
    throw new Error("No browser dialog is shown.");
  }
  return latest.dialog;
}

function asJsonRecord(line: string): Record<string, unknown> {
  return asRecord(JSON.parse(line));
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const waitForAsync = waitForBrowserState;
const waitFor = waitForBrowserState;

export {
  asJsonRecord,
  asRecord,
  boundarySecrets,
  evaluationValue,
  executablePath,
  foundSecrets,
  jpegSize,
  redBoxInFrame,
  rootCdpNavigate,
  runHarness,
  sameShape,
  sendAsAgent,
  serveBoundaryFixture,
  serveFollowFixture,
  shownDialog,
  startFollowSession,
  startHarnessBridge,
  testSignIns,
  waitFor,
  waitForAsync,
  type CastPicture,
  type PageSizeRequest,
  type PageState,
  type PictureBox,
  type PointerEntry,
};
