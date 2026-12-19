import { KeyedStreamReceiver } from "@opensteer/protocol/keyed-stream";
import type { BrowserTabRecord, BrowserTabStreamMeta } from "@opensteer/protocol/browser-tabs";
import type { BrowserCdpBackend, CdpChannel, CdpParameters } from "@opensteer/browser-core";
import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import {
  BrowserAttachTicketClaimsSchema,
  type RuntimeBrowserAttachTicketClaims as BrowserAttachTicketClaims,
  type BrowserRuntimeServerMessage,
} from "@opensteer/protocol";
import { isRecord } from "@opensteer/shared/isRecord";
import type { PageGoneCause, RendererGoneCause } from "../browser/backend.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  BrowserContext,
  BrowserLaunchRequest,
  BrowserLauncher,
  BrowserPage,
  CdpSession,
  LaunchedBrowser,
} from "../browser/backend.js";
import type { BrowserControllerSink } from "../browser/controller.js";
import type { ViewportCapture, ViewportCaptureRequest } from "../browser/viewport-capture.js";
import type { AttachTicketVerifier } from "../security/attach-ticket.js";
interface SentCdpCommand {
  method: string;
  parameters: Record<string, unknown> | undefined;
}

/**
 * What a page was asked to do, without the ledger's background title samples,
 * which run whenever the page answers and are covered by their own tests.
 */
export function withoutTitleSamples(sent: readonly SentCdpCommand[]): SentCdpCommand[] {
  return sent.filter(
    (command) =>
      command.method !== "Page.getFrameTree" &&
      !(command.method === "Runtime.evaluate" && command.parameters?.uniqueContextId !== undefined),
  );
}

export class FakeCdpSession implements CdpSession {
  detachCount = 0;
  readonly eventListeners = new Set<(method: string, parameters: CdpParameters) => void>();
  readonly listeners = new Map<string, Set<(parameters: unknown) => void>>();
  readonly responses = new Map<
    string,
    unknown | ((parameters: Record<string, unknown> | undefined) => unknown | Promise<unknown>)
  >();
  readonly sent: SentCdpCommand[] = [];

  async detach(): Promise<void> {
    this.detachCount += 1;
  }

  close(): Promise<void> {
    return this.detach();
  }

  onEvent(listener: (method: string, parameters: CdpParameters) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  on(event: string, listener: (parameters: unknown) => void): void {
    let listeners = this.listeners.get(event);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(event, listeners);
    }
    listeners.add(listener);
  }

  off(event: string, listener: (parameters: unknown) => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  async send<Result = unknown>(
    method: string,
    parameters?: Record<string, unknown>,
  ): Promise<Result> {
    this.sent.push({ method, parameters });
    const response = this.responses.get(method);
    if (typeof response === "function") return (await response(parameters)) as Result;
    if (response !== undefined) return response as Result;
    if (method === "Page.getLayoutMetrics") {
      return {
        layoutViewport: { clientWidth: 1_280 },
        cssLayoutViewport: { clientWidth: 1_280 },
        cssVisualViewport: { clientHeight: 720, clientWidth: 1_280, pageX: 0, pageY: 0, scale: 1 },
      } as Result;
    }
    if (method === "Page.getNavigationHistory") {
      return { currentIndex: 1, entries: [{ id: 10 }, { id: 11 }, { id: 12 }] } as Result;
    }
    return {} as Result;
  }

  emit(event: string, parameters: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(parameters);
    if (isRecord(parameters)) {
      for (const listener of this.eventListeners) listener(event, parameters);
    }
  }
}

/**
 * A page's document as its own CDP session sees it, in the order Chromium
 * reports it (measured on Chromium 151): a cross-document commit clears the
 * session's contexts, then reports `Page.frameNavigated` with a new loader,
 * then the new document's main world. `Runtime.enable` replays the main world
 * of the current document, and an evaluation by `uniqueContextId` answers only
 * in that live context.
 */
export class FakePage implements BrowserPage {
  captureRestore?: () => Promise<unknown | null>;
  capturePreview?: NonNullable<BrowserPage["capturePreview"]>;
  keepAwake: NonNullable<BrowserPage["keepAwake"]> = () => null;
  activeTransfers?: NonNullable<BrowserPage["activeTransfers"]>;
  hasOpenerAccess(): boolean {
    return this.openerPage !== null;
  }
  readonly cdpSession: FakeCdpSession;
  closeCount = 0;
  private closed = false;
  private readonly closeListeners = new Set<(cause?: PageGoneCause) => void>();
  private readonly metadataListeners = new Set<() => void>();
  private openerPage: BrowserPage | null;
  private pageTitle: string;
  private pageUrl: string;
  private readonly pageTargetId: string;
  /** The current document's loader and main world; replaced on every commit. */
  private document = { loaderId: "", contextId: 0, uniqueId: "" };
  private nextDocument = 1;

  constructor(
    options: {
      cdp?: FakeCdpSession;
      opener?: BrowserPage | null;
      targetId?: string;
      title?: string;
      url?: string;
    } = {},
  ) {
    this.cdpSession = options.cdp ?? new FakeCdpSession();
    this.openerPage = options.opener ?? null;
    this.pageTitle = options.title ?? "New tab";
    this.pageUrl = options.url ?? "about:blank";
    this.pageTargetId = options.targetId ?? `target-${nextFakeTargetId++}`;
    this.document = this.newDocument();
    this.answer("Runtime.enable", () => {
      this.cdpSession.emit("Runtime.executionContextCreated", { context: this.mainWorld() });
      return {};
    });
    this.answer("Page.getFrameTree", () => ({
      frameTree: {
        frame: { id: this.pageTargetId, loaderId: this.document.loaderId, url: this.pageUrl },
      },
    }));
    this.answer("Runtime.evaluate", (parameters) => {
      if (parameters?.uniqueContextId === undefined) return {};
      if (parameters.uniqueContextId !== this.document.uniqueId)
        throw new Error("uniqueContextId not found");
      return { result: { value: { href: this.pageUrl, title: this.pageTitle } } };
    });
  }

  /** Answers `captureViewport`; a test replaces it to see the request or shape the result. */
  captureResult: (request: ViewportCaptureRequest) => Promise<ViewportCapture> | ViewportCapture =
    () => ({ data: jpeg(32, 24).toString("base64") });

  async captureViewport(request: ViewportCaptureRequest): Promise<ViewportCapture> {
    return this.captureResult(request);
  }

  /** The loader of the document the page shows now. */
  get loaderId(): string {
    return this.document.loaderId;
  }

  /**
   * Commits a new document (a navigation, redirect or reload), reporting it as
   * Chromium does. The title is the new document's own.
   */
  navigate(url: string, title: string): void {
    this.cdpSession.emit("Runtime.executionContextsCleared", {});
    this.document = this.newDocument();
    this.pageUrl = url;
    this.pageTitle = title;
    this.cdpSession.emit("Page.frameNavigated", {
      frame: { id: this.pageTargetId, loaderId: this.document.loaderId, url },
      type: "Navigation",
    });
    this.cdpSession.emit("Runtime.executionContextCreated", { context: this.mainWorld() });
    for (const listener of this.metadataListeners) listener();
  }

  /**
   * Restores a cached document as Chromium reports a back/forward-cache
   * restore: its contexts come back after the clear and before the commit.
   */
  restore(url: string, title: string): void {
    this.cdpSession.emit("Runtime.executionContextsCleared", {});
    this.document = this.newDocument();
    this.pageUrl = url;
    this.pageTitle = title;
    this.cdpSession.emit("Runtime.executionContextCreated", { context: this.mainWorld() });
    this.cdpSession.emit("Page.frameNavigated", {
      frame: { id: this.pageTargetId, loaderId: this.document.loaderId, url },
      type: "BackForwardCacheRestore",
    });
  }

  /**
   * Forgets and replays the current document's contexts with no navigation,
   * as Electron's debugger hub does when it resubscribes.
   */
  replayContexts(): void {
    this.cdpSession.emit("Runtime.executionContextsCleared", {});
    this.cdpSession.emit("Runtime.executionContextCreated", { context: this.mainWorld() });
  }

  private newDocument() {
    const index = this.nextDocument++;
    return {
      loaderId: `${this.pageTargetId}-loader-${index}`,
      contextId: index,
      uniqueId: `${this.pageTargetId}-world-${index}`,
    };
  }

  private mainWorld() {
    return {
      id: this.document.contextId,
      uniqueId: this.document.uniqueId,
      origin: "",
      name: "",
      auxData: { frameId: this.pageTargetId, isDefault: true, type: "default" },
    };
  }

  /** Default answers; a test's own `cdpSession.responses` entry wins. */
  private answer(
    method: string,
    respond: (parameters: Record<string, unknown> | undefined) => unknown,
  ): void {
    const ownResponse = this.cdpSession.responses.get(method);
    if (ownResponse === undefined) this.cdpSession.responses.set(method, respond);
  }

  async agentCdp(): Promise<CdpSession> {
    return this.cdpSession;
  }

  async cdp(): Promise<CdpSession> {
    return this.cdpSession;
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    this.crash();
  }

  /** The native page ends; `context` when its context or browser took it, as when Chromium dies. */
  crash(cause?: PageGoneCause): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) listener(cause);
  }

  isClosed(): boolean {
    return this.closed;
  }

  private readonly rendererListeners = new Set<(cause: RendererGoneCause) => void>();
  /** The renderer goes away; the page stays until it is closed, as in Chromium. */
  crashRenderer(cause: RendererGoneCause = "crashed"): void {
    for (const listener of this.rendererListeners) listener(cause);
  }

  /** The page whose script opened this one, as the engine knows it at creation. */
  openerOf(): BrowserPage | null {
    return this.openerPage;
  }

  onRendererGone(listener: (cause: RendererGoneCause) => void): () => void {
    this.rendererListeners.add(listener);
    return () => this.rendererListeners.delete(listener);
  }

  onClose(listener: (cause?: PageGoneCause) => void): void {
    this.closeListeners.add(listener);
  }

  offClose(listener: (cause?: PageGoneCause) => void): void {
    this.closeListeners.delete(listener);
  }

  onMetadataChanged(listener: () => void): void {
    this.metadataListeners.add(listener);
  }

  offMetadataChanged(listener: () => void): void {
    this.metadataListeners.delete(listener);
  }

  async opener(): Promise<BrowserPage | null> {
    return this.openerPage;
  }

  async title(): Promise<string> {
    return this.pageTitle;
  }

  targetId(): Promise<string> {
    return Promise.resolve(this.pageTargetId);
  }

  url(): string {
    return this.pageUrl;
  }

  setMetadata(title: string, url: string): void {
    const navigated = this.pageUrl !== url;
    this.pageTitle = title;
    this.pageUrl = url;
    if (navigated)
      this.cdpSession.emit("Page.navigatedWithinDocument", { frameId: this.pageTargetId, url });
    for (const listener of this.metadataListeners) listener();
  }
}

export class FakeContext implements BrowserContext {
  connected = true;
  beforeCreatePage: (() => Promise<() => void>) | undefined;
  isConnected(): boolean {
    return this.connected;
  }
  private readonly pageListeners = new Set<(page: BrowserPage) => void>();
  private readonly handOffs = new Set<(page: BrowserPage, opener: BrowserPage | null) => void>();
  private readonly popupListeners = new Set<(targetId: string, openerId: string) => void>();
  private readonly pageList: BrowserPage[];

  constructor(pages: BrowserPage[] = []) {
    this.pageList = [...pages];
  }

  pages(): BrowserPage[] {
    return [...this.pageList];
  }

  async createPage(
    options: { readonly own?: (page: BrowserPage) => void } = {},
  ): Promise<BrowserPage> {
    const page = new FakePage();
    this.pageList.push(page);
    this.handOffPage(page);
    options.own?.(page);
    this.addPage(page);
    return page;
  }

  /** Subscribers still listening for handoffs. */
  get handOffListeners(): number {
    return this.handOffs.size;
  }

  /**
   * The context ends as Chromium dying ends it: each page reports its own end
   * first, then the context is gone.
   */
  end(): void {
    for (const page of this.pageList) if (page instanceof FakePage) page.crash("context");
    this.connected = false;
  }

  handOff(listener: (page: BrowserPage, opener: BrowserPage | null) => void): () => void {
    this.handOffs.add(listener);
    for (const page of this.pageList) listener(page, openerOf(page));
    return () => this.handOffs.delete(listener);
  }

  /** The engine has a handle for `page`; it is announced later, if at all. */
  handOffPage(page: BrowserPage): void {
    for (const listener of this.handOffs) listener(page, openerOf(page));
  }

  onPopup(listener: (targetId: string, openerId: string) => void): () => void {
    this.popupListeners.add(listener);
    return () => this.popupListeners.delete(listener);
  }

  /** The engine created `targetId` from `openerId`; its page is announced later, if at all. */
  openPopup(targetId: string, openerId: string): void {
    for (const listener of this.popupListeners) listener(targetId, openerId);
  }

  onPage(listener: (page: BrowserPage) => void): void {
    this.pageListeners.add(listener);
  }

  offPage(listener: (page: BrowserPage) => void): void {
    this.pageListeners.delete(listener);
  }

  addPage(page: BrowserPage): void {
    if (!this.pageList.includes(page)) {
      this.pageList.push(page);
      this.handOffPage(page);
    }
    for (const listener of this.pageListeners) listener(page);
  }
}

function openerOf(page: BrowserPage): BrowserPage | null {
  return page instanceof FakePage ? page.openerOf() : null;
}

export class FakeLaunchedBrowser implements LaunchedBrowser {
  readonly cdp: BrowserCdpBackend;
  readonly closeError: Error | null;
  closeCount = 0;
  readonly context: BrowserContext;
  private closed = false;
  private readonly closeListeners = new Set<() => void>();

  constructor(context: BrowserContext, closeError: Error | null = null) {
    this.context = context;
    this.closeError = closeError;
    this.cdp = new FakeBrowserCdpBackend(context);
  }

  async close(): Promise<void> {
    this.closeCount += 1;
    this.crash();
    if (this.closeError) throw this.closeError;
  }

  async replaceSiteCookies(
    _site: string,
    _cookies: readonly BrowserCookie[],
    _deadline: AbortSignal,
  ): Promise<void> {}

  crash(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) listener();
  }

  onClose(listener: () => void): void {
    this.closeListeners.add(listener);
  }

  offClose(listener: () => void): void {
    this.closeListeners.delete(listener);
  }
}

export class FakeBrowserCdpBackend implements BrowserCdpBackend {
  readonly #context: BrowserContext;
  readonly #listeners = new Set<(method: string, parameters: CdpParameters) => void>();

  constructor(context: BrowserContext) {
    this.#context = context;
  }

  async attach(targetId: string): Promise<CdpChannel> {
    for (const page of this.#context.pages()) {
      if ((await page.targetId()) === targetId) return page.agentCdp();
    }
    throw new Error("Unknown fake target.");
  }

  onEvent(listener: (method: string, parameters: CdpParameters) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async send(method: string, parameters?: CdpParameters): Promise<unknown> {
    if (method === "Target.createTarget") {
      const page = await this.#context.createPage();
      if (page instanceof FakePage && typeof parameters?.url === "string") {
        page.setMetadata("", parameters.url);
      }
      return { targetId: await page.targetId() };
    }
    if (method === "Target.getTargets") {
      return {
        targetInfos: await Promise.all(
          this.#context.pages().map(async (page) => ({
            targetId: await page.targetId(),
            title: await page.title(),
            type: "page",
            url: page.url(),
          })),
        ),
      };
    }
    if (method === "Target.getTargetInfo") {
      const targetId = parameters?.targetId;
      if (typeof targetId !== "string") return {};
      for (const page of this.#context.pages()) {
        if ((await page.targetId()) === targetId) {
          return {
            targetInfo: { targetId, title: await page.title(), type: "page", url: page.url() },
          };
        }
      }
    }
    return {};
  }
}

let nextFakeTargetId = 1;

export class FakeLauncher implements BrowserLauncher {
  readonly browser: FakeLaunchedBrowser;
  launchCount = 0;
  lastRequest: BrowserLaunchRequest | null = null;
  readonly requests: BrowserLaunchRequest[] = [];

  constructor(browser = new FakeLaunchedBrowser(new FakeContext([new FakePage()]))) {
    this.browser = browser;
  }

  async launch(request: BrowserLaunchRequest, _signal?: AbortSignal): Promise<LaunchedBrowser> {
    this.launchCount += 1;
    this.lastRequest = request;
    this.requests.push(request);
    return this.browser;
  }
}

/** Launches a distinct browser per partition key, so hosts stay isolated. */
export class FakeIsolatingLauncher implements BrowserLauncher {
  readonly browsersByPartition = new Map<string, FakeLaunchedBrowser>();
  launchCount = 0;
  readonly requests: BrowserLaunchRequest[] = [];

  async launch(request: BrowserLaunchRequest, _signal?: AbortSignal): Promise<LaunchedBrowser> {
    this.launchCount += 1;
    this.requests.push(request);
    const browser = new FakeLaunchedBrowser(new FakeContext([new FakePage()]));
    this.browsersByPartition.set(request.partitionKey, browser);
    return browser;
  }
}

export function committedBrowserTabs(messages: readonly BrowserRuntimeServerMessage[]) {
  const receiver = new KeyedStreamReceiver<BrowserTabRecord, BrowserTabStreamMeta>();
  for (const message of messages)
    if (message.type === "browser.tabs") receiver.apply(message.stream);
  return receiver;
}

export class FakeSink implements BrowserControllerSink {
  get tabs() {
    return committedBrowserTabs(this.messages);
  }
  readonly messages: BrowserRuntimeServerMessage[] = [];
  sendServerImplementation: ((message: BrowserRuntimeServerMessage) => Promise<void>) | null = null;

  async sendServer(message: BrowserRuntimeServerMessage): Promise<void> {
    this.messages.push(message);
    await this.sendServerImplementation?.(message);
  }
}

export class FakeTicketVerifier implements AttachTicketVerifier {
  claims: BrowserAttachTicketClaims;
  readonly #claimsByToken = new Map<string, BrowserAttachTicketClaims>();
  readonly tokens: string[] = [];

  constructor(claims = validClaims()) {
    this.claims = claims;
  }

  async verify(token: string): Promise<BrowserAttachTicketClaims> {
    this.tokens.push(token);
    return this.#claimsByToken.get(token) ?? this.claims;
  }

  setClaims(token: string, claims: BrowserAttachTicketClaims): void {
    this.#claimsByToken.set(token, claims);
  }
}

export function validClaims(
  overrides: Partial<BrowserAttachTicketClaims> = {},
): BrowserAttachTicketClaims {
  return BrowserAttachTicketClaimsSchema.parse({
    operationExpiresAt: new Date(Date.now() + 18_000).toISOString(),
    remainingBudgetMs: 18_000,
    wireVersion: 2,
    creationOrigin: "person",
    audience: "opensteer-browser-runtime",
    access: "read-write",
    expiresAt: "2030-01-01T00:05:00.000Z",
    issuedAt: "2030-01-01T00:00:00.000Z",
    identity: { kind: "fresh" },
    nonce: "nonce_0123456789abcdef",
    runtimeId: "runtime_test",
    sessionId: "bsn_00000000-0000-4000-8000-000000000002",
    subject: "host_test",
    ...overrides,
  });
}

/** Claims for a fresh Browser Session: no profile, no lease, no state URL. */
export function freshClaims(
  overrides: Partial<BrowserAttachTicketClaims> = {},
): BrowserAttachTicketClaims {
  return validClaims({ identity: { kind: "fresh" }, ...overrides });
}

export function jpeg(width: number, height: number): Buffer {
  return Buffer.from([
    0xff,
    0xd8,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03,
    0x01,
    0x11,
    0x00,
    0x02,
    0x11,
    0x00,
    0x03,
    0x11,
    0x00,
    0xff,
    0xd9,
  ]);
}

export async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** A private, empty folder for one test runtime's staged session files. */
export function testSessionFilesRoot(): string {
  return path.resolve(mkdtempSync(path.join(tmpdir(), "opensteer-session-files-")));
}
