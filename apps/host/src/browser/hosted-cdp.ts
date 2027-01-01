import { withTimeout } from "@opensteer/shared/withTimeout";
import { homeAddressesOnWire, type ThisHomeAddresses } from "@opensteer/shared/homeAddress";
import {
  isPageCloseCommand,
  siteCookieReplacementBatch,
  SiteStorage,
  siteStorageStepTimeoutMs,
} from "@opensteer/browser-runtime-core";
import { browserCookiesFromCdp, type BrowserCookie } from "@opensteer/browser-profile/cookies";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import {
  connectionBrokeDuringCommand,
  browserCommandUnconfirmed,
} from "../../../runner/browser-harness/browser-command.mjs";
import { readsBrowserCommand } from "../browser-use/reads-browser-command.js";
import { pinnedTabRefusal } from "../tabs/pinned-tabs.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { z } from "zod";
import {
  ChildCdpCommandInterrupted,
  contextScopedCdpMethods,
  OwnDocumentGates,
  SessionCdpRouter,
  SessionCdpRouterError,
  type CdpCommand,
  type CdpEvent,
  type CdpParameters,
  type StandardCdpAttachment,
  standardCdpMessageMaxBytes,
  standardCdpMaxPending,
  standardCdpBufferedMaxBytes,
} from "@opensteer/browser-core/session-cdp-router";
import {
  OpensteerError,
  raisedBeforeEffect,
  TabIdSchema,
  type TabId,
  type TabOpenedBy,
} from "@opensteer/core";
import { HostedHintSchema, hostedIdentity } from "@opensteer/protocol";
import { browserNotOpened, isBrowserNotOpened } from "./browser-not-opened.js";
import type { HostedCatalog, GuestTarget } from "./hosted-catalog.js";
import {
  standardCdpClientClosed,
  RawCdpRequestSchema,
  type StandardCdpTransport,
} from "./standard-cdp-transport.js";

/** Ends one caller's wait when that caller stops. The work goes on for whoever else waits for it. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

type Options = {
  grant(signal: AbortSignal): Promise<string>;
  authorize(): Promise<void>;
  connect?: (url: string) => WebSocket;
  onEvent: (event: CdpEvent) => void;
  targets: (
    tabs: GuestTarget[],
    closed: string[],
    owners: Map<string, TabOpenedBy>,
  ) => Promise<void>;
  openedBy?: TabOpenedBy;
  connection?: boolean;
  catalog?: HostedCatalog;
  activity?: (tabId: TabId) => void;
  seed?: TabId;
  script?: TabId;
  standard?: boolean;
  /** Whoever holds this keeps a connected agent's cookies to its person's consent. */
  signInConsent?: boolean;
  isolated?: boolean;
  abandonedContexts?: Set<string>;
  /** Where the person acts as themselves: an agent's connection is given none of it. */
  homeAddresses?: () => ThisHomeAddresses;
  /** Internal override for trusted Host-side cookie transfer frames above the agent CDP cap. */
  maxPayload?: number;
  /**
   * The browser ended an open connection. Pages and channels bound through it are gone: whoever
   * holds one binds again, and that asks for a new address.
   */
  lost?: (outcome: OperationOutcomeUnknown | undefined, source: "home" | "browser") => void;
};

export interface ApplySitesCookiesResult {
  readonly status: "applied" | "session-closed" | "runtime-outdated";
  readonly copied: number;
  readonly skipped: readonly {
    readonly site: string;
    readonly reason: "unsupported" | "too-large";
  }[];
}

/** Closed with this code before a word: it let the Home in while it slept, and did not wake. */
const didNotWake = 1013;

const maxCloudCookieChunkCount = 500;
const maxCloudCookieChunkBytes = 512 * 1_024;

function partialTransferUnknownWords(copiedBefore: number, fallback: string): string {
  if (copiedBefore <= 0) return fallback;
  const label = copiedBefore === 1 ? "site" : "sites";
  return `Copied ${copiedBefore} ${label} before the browser stopped confirming. Later sign-ins may have been applied. Check the page before trying again.`;
}
const inventory = z.object({
  tabs: z
    .array(
      HostedHintSchema.shape.tabs.element.extend({
        contextId: z.string().default(""),
        favicon: z.string().nullable().optional(),
        popup: z.boolean().optional(),
        targetId: z.string().min(1).max(512),
      }),
    )
    .max(500),
});
const downloads = z.object({
  files: z.array(z.looseObject({ id: z.string(), tabId: z.string().nullable() })),
});
export class BrowserConnectionLost extends Error {}
const cdpError = (code: unknown, message: unknown) =>
  Object.assign(new Error(String(message ?? "Browser command failed")), {
    cdpCode: typeof code === "number" ? code : -32000,
  });
const cdpCode = (error: unknown) =>
  error instanceof Error && "cdpCode" in error && typeof error.cdpCode === "number"
    ? error.cdpCode
    : undefined;
const lost = () =>
  new BrowserConnectionLost("Browser connection lost. Reattach to the page before continuing.");
const unconfirmed = () => new OperationOutcomeUnknown(browserCommandUnconfirmed);
const tabClosedDuringCommand = "The tab was closed while this ran.";
const tabClosedDuringWrite = `${tabClosedDuringCommand} The action may have happened.`;
const detached = () =>
  new OpensteerError({
    code: "conflict",
    message: "The browser did not confirm the tab's status. Check the tab before continuing.",
  });
const asChild = z.object({ parentId: z.string() });
const asSession = z.object({ sessionId: z.string() });
const asTarget = z.object({ targetId: z.string() });
const asCookies = z.object({ cookies: z.array(z.unknown()) });
// Covers waking a sleeping/cold cloud browser (~8 s RAM/disk, up to ~25 s cold) plus setup and
// cookie transfer (matching HostedBrowser.agent()'s 60 s wake budget; Mac's 30 s timeout assumes
// an already-awake browser).
const hostedSiteCookiesTimeoutMs = 60_000;
const siteCookieTimeout = () =>
  new OpensteerError({
    code: "timeout",
    message: "Cloud browser did not apply the sign-in in time.",
    retryable: true,
  });
type Budget = { maxBytes: number; maxDepth: number; maxEntries: number };
type Pending = PromiseWithResolvers<unknown> & {
  sessionId: string | undefined;
  target: string | undefined;
  mayHaveEffect: boolean;
  input: boolean;
  departure?: NodeJS.Timeout;
};
type Listener = (method: string, params: CdpParameters) => void;
const files = new Set(["Opensteer.stageFile", "Opensteer.downloads", "Opensteer.readDownload"]);

/** One upstream per authorized attachment. Physical target and channel IDs last
 * only for this socket. Reject unanswered commands on loss, never replay them. */
export class HostedCdp {
  readonly #command = new AsyncLocalStorage<{
    signal: AbortSignal | undefined;
    written: () => void;
    /** It waits for its page, and the commands to others go on meanwhile. */
    held: () => void;
  }>();
  // A child command can still be waiting after the enclosing CDP message was acknowledged.
  #submittedWrites = 0;
  #queued = Promise.resolve();

  readonly #options: Options;
  readonly #pending = new Map<number, Pending>();
  readonly #events = new Map<string, Listener>();
  readonly #staged = new Set<string>();
  readonly #scriptId = randomUUID();
  readonly #id = randomUUID();
  readonly #owners = new Map<string, TabOpenedBy>();
  readonly #abandoned: Set<string>;
  #router: SessionCdpRouter | undefined;
  /** The addresses the router holds, and what waits on an agent's pages before one loads. */
  #home: string | undefined;
  readonly #gates = new OwnDocumentGates(async (targetId, onPaused) => {
    const { sessionId } = asSession.parse(
      await this.#wire("Target.attachToTarget", { targetId, flatten: true }),
    );
    this.#events.set(sessionId, (method, params) => {
      if (method === "Fetch.requestPaused") onPaused(params);
    });
    return {
      send: (method, params) => this.#wire(method, params, sessionId, false, targetId),
      close: async () => {
        this.#events.delete(sessionId);
        await this.#wire("Target.detachFromTarget", { sessionId });
      },
    };
  });
  #standard: StandardCdpAttachment | undefined;
  #opening: Promise<void> | undefined;
  #socket: WebSocket | undefined;
  #inventory: z.infer<typeof inventory>["tabs"] = [];
  /** Targets Chrome has said are gone, until the browser's own list has been seen without them. */
  readonly #destroyed = new Set<string>();
  /** When Chrome reuses a target id, the next inventory must still account for its former tab. */
  readonly #reusedTargetTabs = new Set<string>();
  /** The tab of each target that has left the list without a word of why, until Chrome says it. */
  readonly #left = new Map<string, string>();
  #stopObserving: (() => void) | undefined;
  #refreshing: Promise<void> = Promise.resolve();
  #inventoryDirty = false;
  #popupLooks = 0;
  #nextPopupLook = 0;
  readonly #closingTargets = new Set<string>();
  #context: string | undefined;
  #eventBudget = { maxBytes: 1024 * 1024 - 4096, maxEntries: 16384, maxDepth: 32 };
  #closed = false;
  readonly #ending = new AbortController();
  #next = 0;
  /**
   * The browser said something, here or on a connection before this one. An agent's command is only
   * sent once the browser has answered the Home's own first questions, so until then none was.
   */
  #heard = false;
  constructor(options: Options) {
    this.#options = options;
    this.#abandoned = options.abandonedContexts ?? new Set();
  }
  #endPending(matches: (call: Pending) => boolean, cause: "tab" | "connection" | "detach") {
    let interrupted: OperationOutcomeUnknown | undefined;
    for (const [id, call] of this.#pending) {
      if (!matches(call)) continue;
      this.#pending.delete(id);
      if (call.mayHaveEffect) {
        interrupted ??= new OperationOutcomeUnknown(
          cause === "tab"
            ? tabClosedDuringWrite
            : cause === "connection"
              ? connectionBrokeDuringCommand
              : browserCommandUnconfirmed,
        );
        call.reject(interrupted);
      } else if (cause === "tab")
        call.reject(new OpensteerError({ code: "conflict", message: tabClosedDuringCommand }));
      else call.reject(cause === "connection" ? lost() : detached());
    }
    return interrupted;
  }
  #disconnect(socket: WebSocket, source: "home" | "browser" = "home") {
    if (socket !== this.#socket) return;
    this.#socket = undefined;
    this.#stopObserving?.();
    this.#stopObserving = undefined;
    if (this.#context) this.#abandoned.add(this.#context);
    this.#context = undefined;
    this.#opening = undefined;
    const interrupted = this.#endPending(() => true, this.#closed ? "detach" : "connection");
    this.#staged.clear();
    this.#events.clear();
    this.#inventory = [];
    this.#inventoryDirty = false;
    this.#popupLooks = 0;
    this.#nextPopupLook = 0;
    this.#closingTargets.clear();
    this.#destroyed.clear();
    this.#reusedTargetTabs.clear();
    this.#left.clear();
    this.#owners.clear();
    this.#standard = undefined;
    const router = this.#router;
    this.#router = undefined;
    this.#home = undefined;
    this.#gates.clear();
    void router?.close().catch(() => {});
    socket.terminate();
    if (router && !this.#closed) {
      this.#options.lost?.(
        interrupted ??
          (this.#submittedWrites
            ? new OperationOutcomeUnknown(connectionBrokeDuringCommand)
            : undefined),
        source,
      );
    }
  }
  #finishing: Promise<void> | undefined;
  get settled() {
    return this.#finishing?.then(() => this.#refreshing) ?? this.#refreshing;
  }
  close(orderly = true) {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopObserving?.();
    this.#stopObserving = undefined;
    this.#ending.abort();
    const socket = this.#socket;
    if (!socket) return;
    if (!orderly) return this.#disconnect(socket);
    // Only the catalog needs this last snapshot. No agent command or event follows it.
    if (
      !this.#context &&
      this.#router &&
      (this.#inventoryDirty || this.#destroyed.size) &&
      socket.readyState === WebSocket.OPEN
    ) {
      this.#finishing = withTimeout(
        this.#refreshing.then(async () => {
          if (this.#socket === socket && (this.#inventoryDirty || this.#destroyed.size))
            await this.#refresh();
        }),
        1000,
        { timeoutError: lost },
      )
        .catch(() => {})
        .finally(() => this.#disconnect(socket));
      return;
    }
    // The browser also disposes the context on transport loss.
    if (this.#context && socket.readyState === WebSocket.OPEN) {
      const timer = setTimeout(() => this.#disconnect(socket), 1000);
      timer.unref();
      void this.#wire("Target.disposeBrowserContext", { browserContextId: this.#context })
        .then(() => {
          if (this.#socket === socket) this.#context = undefined;
        })
        .catch(() => {})
        .finally(() => {
          clearTimeout(timer);
          this.#disconnect(socket);
        });
    } else this.#disconnect(socket);
  }
  async #wire(
    method: string,
    params?: CdpParameters,
    sessionId?: string,
    mayHaveEffect = false,
    attachedTarget?: string,
  ) {
    const socket = this.#socket;
    if (
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      this.#pending.size >= standardCdpMaxPending
    )
      throw raisedBeforeEffect(lost());
    const id = ++this.#next;
    const frame = JSON.stringify({ id, method, params, sessionId });
    if (Buffer.byteLength(frame) + socket.bufferedAmount > standardCdpBufferedMaxBytes)
      throw raisedBeforeEffect(lost());
    const pending: Pending = {
      ...Promise.withResolvers<unknown>(),
      mayHaveEffect,
      sessionId,
      target: attachedTarget,
      input: method === "Input.dispatchKeyEvent" || method === "Input.dispatchMouseEvent",
    };
    // Only a submitted command can be uncertain. Setup and inventory requests stay ordinary failures.
    this.#pending.set(id, pending);
    try {
      socket.send(frame, (error) => {
        if (error) this.#disconnect(socket, "browser");
      });
      return await pending.promise;
    } finally {
      clearTimeout(pending.departure);
      this.#pending.delete(id);
    }
  }
  // A renderer swap can strand the acknowledgement. A real reply often follows
  // the frame event, so give only the input already on its way a second to answer.
  #frameLeft(target: string, destroyed = false) {
    for (const pending of this.#pending.values()) {
      if ((!pending.input && !destroyed) || pending.target !== target || pending.departure)
        continue;
      pending.departure = setTimeout(
        () => pending.reject(pending.mayHaveEffect ? unconfirmed() : detached()),
        1000,
      );
      pending.departure.unref();
    }
  }
  /** Looks at the browser's own list. A tab counts as closed only once Chrome has said that its
   * target is gone, and the list no longer has it, in whichever order the two come. */
  #refresh() {
    const socket = this.#socket;
    const next = this.#refreshing.then(async () => {
      if (!socket || socket !== this.#socket) throw lost();
      // A notice received after the question belongs to the next snapshot.
      this.#inventoryDirty = false;
      const all = inventory.parse(await this.#wire("Opensteer.tabs", { icons: true }));
      const tabs = all.tabs.filter((t) => t.contextId === "");
      if (socket !== this.#socket) throw lost();
      const previous = this.#inventory;
      const surviving = previous.filter((tab) => !this.#destroyed.has(tab.targetId));
      for (const { targetId, id, popup } of previous)
        if (!popup && !tabs.some((t) => t.targetId === targetId)) this.#left.set(targetId, id);
      const closed = [...this.#reusedTargetTabs].filter((id) => !tabs.some((tab) => tab.id === id));
      this.#reusedTargetTabs.clear();
      for (const targetId of this.#destroyed) {
        if (tabs.some((t) => t.targetId === targetId)) continue;
        const id = this.#left.get(targetId);
        const gone = id !== undefined && !tabs.some((t) => t.id === id);
        if (gone) closed.push(id);
        this.#endPending((call) => call.target === targetId, gone ? "tab" : "detach");
        this.#left.delete(targetId);
        this.#destroyed.delete(targetId);
      }
      const owners = new Map<string, TabOpenedBy>();
      for (const t of tabs) {
        const actor = this.#owners.get(t.targetId);
        if (actor) owners.set(t.id, actor);
      }
      // A sheet is still a CDP target with its own downloads. It has no independently
      // selectable Home tab. An ordinary child with an opener does.
      await this.#options.targets(
        tabs.filter((tab) => !tab.popup),
        closed,
        owners,
      );
      if (socket !== this.#socket) throw lost();
      this.#inventory = tabs;
      for (const p of previous)
        if (!tabs.some((t) => t.targetId === p.targetId))
          this.#router?.releaseTarget(this.#id, p.targetId);
      if (!this.#closed) this.#claim(surviving);
    });
    this.#refreshing = next.catch(() => {
      if (socket === this.#socket) this.#inventoryDirty = true;
    });
    return next;
  }
  #claim(previous = this.#inventory) {
    const router = this.#router;
    if (!router) return;
    const owned = new Set(router.listOwnedTargets(this.#id));
    if (!this.#options.seed && !this.#options.script) {
      for (const tab of this.#inventory)
        if (!owned.has(tab.targetId) && !this.#destroyed.has(tab.targetId))
          router.claimTarget(this.#id, tab.targetId);
      return;
    }
    // Only the guest registry in this browser context can extend a seed. Its
    // opener is a stable tab id, not a CDP target id. A sheet already open
    // when the client attached stays outside its grant.
    const known = new Set(previous.map((tab) => tab.id));
    const children = new Map<string, typeof previous>();
    const parents = [];
    for (const tab of this.#inventory) {
      if (this.#destroyed.has(tab.targetId)) continue;
      if (owned.has(tab.targetId)) parents.push(tab);
      else if (tab.openerId && !known.has(tab.id)) {
        const siblings = children.get(tab.openerId) ?? [];
        siblings.push(tab);
        children.set(tab.openerId, siblings);
      }
    }
    for (const parent of parents) {
      for (const child of children.get(parent.id) ?? []) {
        router.claimPopup(this.#id, child.targetId, parent.targetId);
        parents.push(child);
      }
      children.delete(parent.id);
    }
  }
  async #send(method: string, params?: CdpParameters, sessionId?: string, attachedTarget?: string) {
    const socket = this.#socket;
    const catalog = this.#options.catalog;
    const closing =
      !this.#context && (method === "Target.closeTarget" || isPageCloseCommand(method, params))
        ? method === "Target.closeTarget"
          ? params?.targetId
          : attachedTarget
        : undefined;
    if (catalog && closing !== undefined) {
      const tab = this.#inventory.find((row) => row.targetId === closing);
      if (tab && (await catalog.tabs.isPinned(catalog.ownerId, catalog.id(tab.id))))
        throw this.#standard
          ? new SessionCdpRouterError("forbidden", pinnedTabRefusal("close").message)
          : pinnedTabRefusal("close");
    }
    await this.#options.authorize();
    if (this.#closed || this.#socket !== socket) throw lost();
    if (sessionId && !this.#events.has(sessionId)) throw lost();
    const command = this.#command.getStore();
    command?.signal?.throwIfAborted();
    if (method === "Target.getBrowserContexts") return { browserContextIds: [] };
    if (this.#context && (method === "Target.createTarget" || contextScopedCdpMethods.has(method)))
      params = { ...params, browserContextId: this.#context };
    const closingId = typeof closing === "string" ? closing : undefined;
    if (closingId) this.#closingTargets.add(closingId);
    try {
      const reply = this.#wire(
        method,
        params,
        sessionId,
        !!command && !readsBrowserCommand(method, params),
        attachedTarget,
      );
      command?.written();
      const value = await reply;
      // A page reply stands even if the socket closed in the same turn. A channel
      // belongs to its socket, and opening a Home tab still needs the catalog.
      if (method === "Target.attachToTarget" && this.#socket !== socket) throw lost();
      // An agent's script may end with its close. The Home has to hear of it while the connection
      // stands, or the tab stays in the person's list. A page that asks before it closes stays open.
      if (closing !== undefined) await this.#leaves(closing);
      if (method === "Target.createTarget" && !this.#context) {
        const target = asTarget.safeParse(value);
        if (!target.success || this.#socket !== socket) throw unconfirmed();
        if (this.#options.openedBy) this.#owners.set(target.data.targetId, this.#options.openedBy);
        await this.#confirmTabChange();
      }
      return value;
    } finally {
      if (closingId) this.#closingTargets.delete(closingId);
    }
  }
  /** A close can be confirmed only after the stable tab has left the guest list. */
  async #lookGone(targetId: string) {
    this.#destroyed.add(targetId);
    // The router retires this target on the event itself. Only an outstanding command
    // needs to distinguish a closed tab from a change of renderer before the next request.
    if (
      !this.#closingTargets.has(targetId) &&
      ![...this.#pending.values()].some((call) => call.target === targetId)
    )
      return;
    // Give the tab list a chance to confirm a close, without stranding a
    // command when the list never answers or the target is still listed.
    this.#frameLeft(targetId, true);
    await this.#refresh();
    for (
      const until = performance.now() + 1_500;
      this.#destroyed.has(targetId) && performance.now() < until;
    ) {
      await delay(50, undefined, { ref: false });
      if (this.#destroyed.has(targetId)) await this.#refresh();
    }
  }
  async #leaves(targetId: unknown) {
    for (const until = performance.now() + 1_500; performance.now() < until; await delay(25)) {
      const listed = this.#inventory.some((tab) => tab.targetId === targetId);
      if (!this.#socket || (!listed && !this.#left.has(targetId as string))) break;
    }
    await this.#refreshing;
  }
  async #confirmTabChange() {
    try {
      await this.#refresh();
    } catch {
      throw unconfirmed();
    }
  }
  async #disposeAbandoned() {
    const abandoned = [...this.#abandoned];
    if (!abandoned.length) return;
    const { browserContextIds } = z
      .object({ browserContextIds: z.array(z.string()) })
      .parse(await this.#wire("Target.getBrowserContexts"));
    for (const browserContextId of abandoned) {
      if (browserContextIds.includes(browserContextId))
        await this.#wire("Target.disposeBrowserContext", { browserContextId });
      this.#abandoned.delete(browserContextId);
    }
  }
  // The guest shelf belongs to the browser. A link, script or isolated run
  // must never list or read a download from a page it could not attach to.
  async #downloads(router: SessionCdpRouter) {
    const result = downloads.parse(await this.#wire("Opensteer.downloads"));
    if (!result.files.length) return result;
    const { tabs } = inventory.parse(await this.#wire("Opensteer.tabs"));
    const owned = new Set(router.listOwnedTargets(this.#id));
    const allowed = new Set(
      tabs
        .filter(
          (t) =>
            t.contextId === (this.#context ?? "") &&
            owned.has(t.targetId) &&
            !router.hides(t.url, !!this.#options.connection),
        )
        .map((t) => t.id),
    );
    return { files: result.files.filter((file) => file.tabId !== null && allowed.has(file.tabId)) };
  }
  async #target(id: TabId, documentId?: string) {
    const targetId = await this.#options.catalog!.target(id, documentId);
    if (
      !this.#inventory.some(
        (t) =>
          this.#options.catalog!.id(t.id) === id &&
          t.targetId === targetId &&
          (documentId === undefined || t.documentId === documentId),
      )
    )
      throw lost();
    return targetId;
  }
  async #open() {
    const options = this.#options;
    const url = await options.grant(this.#ending.signal).catch(async (error: unknown) => {
      if (this.#closed) throw lost();
      // Whoever lost access while waiting hears of that, and nothing of the browser.
      await options.authorize();
      throw error;
    });
    await options.authorize();
    if (this.#closed) throw lost();
    const socket = (this.#socket =
      options.connect?.(url) ??
      new WebSocket(url, {
        origin: "https://" + new URL(url).host,
        handshakeTimeout: 5000,
        maxPayload: options.maxPayload ?? standardCdpMessageMaxBytes,
        perMessageDeflate: false,
        // One message a turn, also of several in one packet. An answer passes through promises and
        // an event does not, so in one turn an event would overtake the answer sent before it.
        allowSynchronousEvents: false,
      }));
    // Discovery is always on. Destroyed and crashed events carry only the id.
    const parents = new Map<string, string>();
    let heard = false;
    socket.on("message", (data) => {
      if (socket !== this.#socket) return;
      this.#heard = heard = true;
      try {
        const msg = JSON.parse(data.toString());
        if (msg.id !== undefined) {
          const pending = this.#pending.get(msg.id);
          // A session error after its target ended cannot rule out an effect.
          // Keep waiting for the tab list or the bounded fallback.
          if (
            msg.error &&
            pending?.mayHaveEffect &&
            pending.target &&
            this.#destroyed.has(pending.target)
          )
            return;
          this.#pending.delete(msg.id);
          if (msg.error) pending?.reject(cdpError(msg.error.code, msg.error.message));
          else pending?.resolve(msg.result);
          return;
        }
        if (this.#closed) return;
        if (
          this.#context &&
          msg.params?.targetInfo?.browserContextId !== this.#context &&
          msg.params?.targetInfo
        )
          return;
        if (!msg.sessionId && msg.method === "Opensteer.tabIconsChanged") {
          if (!options.isolated) this.#inventoryDirty = true;
          return;
        }
        if (!msg.sessionId && msg.method.startsWith("Target.target")) {
          const info = msg.params?.targetInfo;
          const id = info?.targetId ?? msg.params?.targetId;
          const created = msg.method === "Target.targetCreated";
          const changed = msg.method === "Target.targetInfoChanged";
          const destroyed = msg.method === "Target.targetDestroyed";
          if (destroyed) this.#gates.drop(id);
          if ((created || changed) && info?.type === "iframe") {
            const parent = info.parentId ?? info.parentFrameId;
            if (parent) parents.set(id, parent);
          }
          // Iframes are not tabs. Asking for inventory here would disconnect
          // a full attachment before the outstanding input could settle.
          if (parents.has(id)) {
            if (changed || destroyed || msg.method === "Target.targetCrashed") {
              let parent = parents.get(id);
              for (let depth = 0; parent && depth < parents.size; depth++) {
                this.#frameLeft(parent);
                parent = parents.get(parent);
              }
            }
            if (destroyed) parents.delete(id);
          } else if (!options.isolated && (created || changed || destroyed)) {
            this.#inventoryDirty = true;
            if (created && this.#destroyed.delete(id)) {
              const old =
                this.#left.get(id) ??
                this.#inventory.find((t) => !t.popup && t.targetId === id)?.id;
              if (old) this.#reusedTargetTabs.add(old);
              this.#left.delete(id);
              this.#inventory = this.#inventory.filter((tab) => tab.targetId !== id);
              this.#endPending((call) => call.target === id, "detach");
            }
            if (destroyed) {
              this.#owners.delete(id);
              if (this.#inventory.some((tab) => tab.targetId === id) || this.#left.has(id))
                void this.#lookGone(id).catch(() => this.#disconnect(socket));
            } else if (
              created &&
              info?.type === "page" &&
              this.#router?.watchesNewPages(this.#id)
            ) {
              // The registry confirms the opener. Queue a look even if the previous
              // snapshot is in flight, but bound the work until the next command.
              if (this.#router.listOwnedTargets(this.#id).includes(info.openerId)) {
                if (this.#popupLooks < 8) {
                  this.#popupLooks++;
                  void this.#refresh().catch(() => this.#disconnect(socket));
                }
              } else if (
                !(options.seed ?? options.script) &&
                performance.now() >= this.#nextPopupLook
              ) {
                this.#nextPopupLook = performance.now() + 6 * 60_000;
                void this.#refresh().catch(() => this.#disconnect(socket));
              }
            }
          }
        }
        this.#events.get(msg.sessionId ?? "")?.(msg.method, msg.params ?? {});
      } catch {
        this.#disconnect(socket);
      }
    });
    let unopened = false;
    const connected = new Promise<void>((resolve, reject) => {
      let open = socket.readyState === WebSocket.OPEN;
      const end = (code: unknown) => {
        unopened ||= !open || (!heard && code === didNotWake);
        this.#disconnect(socket, "browser");
        reject(browserNotOpened(false));
      };
      socket.once("error", end);
      socket.once("close", end);
      const opened = () => {
        open = true;
        resolve();
      };
      if (open) opened();
      else socket.once("open", opened);
    });
    await connected
      .then(() => this.#setUp(socket))
      .catch(async (error: unknown) => {
        if (!unopened) throw error;
        // As for the address: whoever lost access meanwhile hears of that only.
        if (this.#closed) throw lost();
        await options.authorize();
        if (this.#closed) throw lost();
        throw browserNotOpened(false);
      });
  }
  /** The Home's own first questions to a browser it has reached. */
  async #setUp(socket: WebSocket) {
    const options = this.#options;
    await this.#disposeAbandoned();
    let isolatedTarget: string | undefined;
    if (options.isolated) {
      this.#context = z
        .object({ browserContextId: z.string().min(1) })
        .parse(
          await this.#wire("Target.createBrowserContext", { disposeOnDetach: true }),
        ).browserContextId;
      isolatedTarget = asTarget.parse(
        await this.#send("Target.createTarget", { url: "about:blank" }),
      ).targetId;
    }
    const listen = (key: string, listener: Listener) => {
      this.#events.set(key, listener);
      return () => {
        this.#events.delete(key);
      };
    };
    const router = new SessionCdpRouter(
      {
        dedicatedContext: !!this.#context,
        assertScope: (method, params) => {
          if (
            params.browserContextId !== undefined ||
            method === "Target.createBrowserContext" ||
            method === "Target.disposeBrowserContext"
          )
            throw new Error("Browser context is managed by the Home.");
        },
        setHomeAddresses: (home, leave) => this.#gates.set(home, leave),
        send: (method, params) => this.#send(method, params),
        onEvent: (listener) => listen("", listener),
        attach: async (targetId) => {
          const { sessionId } = asSession.parse(
            await this.#send("Target.attachToTarget", { targetId, flatten: true }),
          );
          // The page and each child channel listen on the same physical session.
          const listeners = new Set<Listener>();
          this.#events.set(sessionId, (method, params) => {
            if (
              method === "Page.frameDetached" ||
              (method === "Page.frameNavigated" && asChild.safeParse(params.frame).success)
            )
              this.#frameLeft(targetId);
            for (const listener of listeners) listener(method, params);
          });
          const line = this.#gates.line(targetId);
          return {
            send: (method, params) => {
              const command = this.#command.getStore();
              return line(
                method,
                params,
                (sent) =>
                  command
                    ? this.#command.run(
                        { ...command, written: () => (command.written(), sent()) },
                        () => this.#send(method, params, sessionId, targetId),
                      )
                    : this.#send(method, params, sessionId, targetId),
                command?.held,
              );
            },
            endPending: () => {
              // A destroyed target awaits the stable tab's status in #refresh.
              if (this.#socket === socket && !this.#destroyed.has(targetId))
                this.#endPending((call) => call.sessionId === sessionId, "detach");
            },
            onEvent: (listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            close: async () => {
              this.#events.delete(sessionId);
              if (this.#socket === socket)
                await this.#wire("Target.detachFromTarget", { sessionId });
            },
          };
        },
      },
      {
        uuid: randomUUID,
        isNormalizedAbsolutePath: (value) => value === "/" || this.#staged.has(value),
        containsFile: (_, value) => this.#staged.has(value),
      },
    );
    // Discovery reports existing tabs before its reply. Listen for their addresses first.
    await this.#wire("Target.setDiscoverTargets", { discover: true });
    if (!options.isolated) {
      // A window supplies its own catalog hints. Don't leave an idle standard client
      // registered as a reader that every change of document can wake.
      if (!options.standard && !options.script && !options.lost)
        this.#stopObserving = options.catalog?.observeTargets(async () => {
          await options.authorize();
          if (this.#socket !== socket) throw lost();
          await withTimeout(this.#refresh(), 5_000, { timeoutError: lost });
        });
      await this.#refresh();
    }
    const root = options.seed ?? options.script;
    const target =
      isolatedTarget ??
      (root ? await this.#target(root) : (this.#inventory[0]?.targetId ?? this.#id));
    this.#router = router;
    router.registerSession(
      this.#id,
      target,
      async (id) =>
        this.#context
          ? router.listOwnedTargets(this.#id).includes(id)
          : this.#inventory.some((t) => t.targetId === id),
      "/",
    );
    await this.#followHomeAddresses(router);
    this.#claim();
    if (options.standard) {
      this.#standard = router.openStandardClient(this.#id, {
        wholeContext: false,
        connection: !!options.connection,
        signInConsent: options.signInConsent === true,
        ...(root ? { lineage: { attachmentId: this.#id, seedTargetId: target } } : {}),
        adoptTarget: async (id) => this.#inventory.some((t) => t.targetId === id),
      });
      this.#standard.onEvent(options.onEvent);
    } else if (options.script) {
      router.openScriptAttachment(
        this.#id,
        this.#scriptId,
        target,
        this.#eventBudget,
        (event) => {
          // This last event closes the script's relay. Retire the target in
          // the router immediately, but let its bounded replies settle first.
          if (event.method === "Target.targetDestroyed" && event.parameters.targetId === target) {
            const replies = [...this.#pending.values()]
              .filter((call) => call.target === target)
              .map((call) => call.promise);
            if (replies.length) {
              void Promise.allSettled(replies)
                .then(() => {
                  if (socket === this.#socket) options.onEvent(event);
                })
                .catch(() => this.#disconnect(socket));
              return;
            }
          }
          options.onEvent(event);
        },
        { connection: !!options.connection },
      );
    } else router.onEvent(this.#id, options.onEvent);
  }
  /** Where the person acts as themselves, as the Home knows it now: its address can change. */
  async #followHomeAddresses(router: SessionCdpRouter) {
    const now = this.#options.homeAddresses?.();
    if (!now) return;
    // What is on a cloud browser's own loopback is no page of the Home's.
    const home = { ...(homeAddressesOnWire(now) ?? { origins: [] }), loopbackPorts: [] };
    const known = JSON.stringify(home);
    if (known === this.#home) return;
    this.#home = known;
    await router.setHomeAddresses(home);
  }
  async #ready() {
    if (this.#closed) throw lost();
    await this.#options.authorize();
    if (!this.#opening) {
      const opening = this.#open().catch((error) => {
        if (this.#opening === opening) {
          if (this.#socket) this.#disconnect(this.#socket);
          this.#opening = undefined;
        }
        throw error;
      });
      this.#opening = opening;
    }
    await this.#opening;
    if (!this.#router || this.#closed) throw lost();
    await this.#followHomeAddresses(this.#router);
    await this.#options.authorize();
    return this.#router;
  }
  /**
   * Connects, and asks for nothing yet: if the browser does not open here, nothing was done. That
   * holds as long as no browser ever answered on this connection or one before it.
   */
  async open() {
    await this.#ready().catch((error: unknown) => {
      if (!this.#heard && isBrowserNotOpened(error)) raisedBeforeEffect(error);
      throw error;
    });
  }
  /** Keep command order up to the physical write. A pending browser reply must
   * not block later commands (for example, an answer to an open dialog). */
  async dispatch(command: CdpCommand, signal?: AbortSignal, eventBudget?: Budget) {
    const written = Promise.withResolvers<void>();
    const result = this.#queued.then(() =>
      this.#request(command, signal, eventBudget, written.resolve),
    );
    this.#queued = written.promise;
    void result.then(
      () => written.resolve(),
      () => written.resolve(),
    );
    await written.promise;
    return { result };
  }
  async request(command: CdpCommand, signal?: AbortSignal, eventBudget?: Budget) {
    return (await this.dispatch(command, signal, eventBudget)).result;
  }
  async #request(
    command: CdpCommand,
    signal: AbortSignal | undefined,
    eventBudget: Budget | undefined,
    written: () => void,
  ): Promise<unknown> {
    if (eventBudget) this.#eventBudget = eventBudget;
    signal?.throwIfAborted();
    const router = await untilStopped(this.#ready(), signal);
    signal?.throwIfAborted();
    const { method, parameters } = command;
    const { catalog, script, seed } = this.#options;
    this.#popupLooks = 0;
    this.#nextPopupLook = 0;
    if (!this.#context) {
      await untilStopped(this.#refreshing, signal);
      signal?.throwIfAborted();
      if (
        this.#inventoryDirty ||
        this.#destroyed.size ||
        (method === "Opensteer.resumeTab" && catalog)
      )
        await untilStopped(this.#refresh(), signal);
      signal?.throwIfAborted();
      if (router !== this.#router) throw lost();
    }
    if (method === "Opensteer.fillCard" || method === "Opensteer.fillLogin")
      return { status: "unavailable", reason: "no-passwords-in-this-browser" };
    if (method === "Opensteer.resumeTab" && catalog) {
      const id = TabIdSchema.parse(parameters?.surfaceId);
      if ((script ?? seed) && id !== (script ?? seed)) throw lost();
      const targetId = await this.#target(
        id,
        typeof parameters?.documentId === "string" ? parameters.documentId : undefined,
      );
      const current = this.#inventory.find((t) => t.targetId === targetId);
      if (!current) throw lost();
      return {
        surfaceId: id,
        targetId,
        documentId: current.documentId ?? null,
        reloaded: false,
        dialog: null,
        userActivity: null,
        pageResize: null,
      };
    }
    if (files.has(method)) {
      if (command.sessionId)
        throw new SessionCdpRouterError(
          "bad_command",
          "Send browser file methods without a session id.",
        );
      if (method === "Opensteer.downloads") return this.#downloads(router);
      if (method === "Opensteer.readDownload") {
        if (!(await this.#downloads(router)).files.some((file) => file.id === parameters?.id))
          throw new SessionCdpRouterError(
            "not_found",
            "Download unavailable in this browser attachment.",
          );
        signal?.throwIfAborted();
        await this.#options.authorize();
        if (this.#closed || router !== this.#router) throw lost();
      }
      const pending = this.#wire(method, parameters, undefined, method === "Opensteer.stageFile");
      written();
      const result = await pending;
      if (method === "Opensteer.stageFile") {
        const path = z.object({ path: z.string() }).safeParse(result);
        if (path.success) this.#staged.add(path.data.path);
      }
      return result;
    }
    const activity = (targetId: string) => {
      const t = this.#inventory.find((t) => t.targetId === targetId);
      if (t && !t.popup && catalog) this.#options.activity?.(catalog.id(t.id));
    };
    const write = !readsBrowserCommand(method, parameters);
    let submitted = false;
    const onWrite = () => {
      if (!submitted && write) this.#submittedWrites++;
      submitted = true;
      written();
    };
    return this.#command
      .run({ signal, written: onWrite, held: written }, () => {
        if (this.#standard) return this.#standard.send(command, activity, () => submitted);
        return router.send(
          this.#id,
          {
            ...command,
            ...(script ? { scriptAttachmentId: this.#scriptId } : {}),
            ...(this.#options.connection ? { connection: true } : {}),
            ...(this.#options.signInConsent ? { signInConsent: true } : {}),
          },
          activity,
        );
      })
      .catch((error: unknown) => {
        if (error instanceof ChildCdpCommandInterrupted && submitted && write) throw unconfirmed();
        throw error;
      })
      .finally(() => {
        if (submitted && write) this.#submittedWrites--;
      });
  }
  async create(url: string) {
    const { targetId } = asTarget.parse(
      await this.request({ method: "Target.createTarget", parameters: { url } }),
    );
    const tab = this.#inventory.find((t) => t.targetId === targetId);
    if (!tab) throw unconfirmed();
    return tab.id;
  }
  #has(id: TabId) {
    const guestId = hostedIdentity(id)?.id;
    return this.#inventory.some((tab) => tab.id === guestId);
  }
  /** Whether the browser itself still has this tab, by the list it gives now. */
  async has(id: TabId) {
    await this.open();
    if (this.#inventoryDirty || this.#destroyed.size) await this.#refresh();
    return this.#has(id);
  }
  /** Closes the tab. One the browser no longer has is closed, whatever the Home still lists. */
  async closeTab(id: TabId) {
    if (!(await this.has(id))) return;
    const targetId = await this.#target(id);
    const answer = await this.request({ method: "Target.closeTarget", parameters: { targetId } });
    const closed = z.object({ success: z.boolean() }).safeParse(answer);
    if (!closed.success) throw unconfirmed();
    if (!closed.data.success) throw lost();
    await this.#confirmTabChange();
    if (this.#has(id)) throw unconfirmed();
  }
  /**
   * Replaces one site's cookies in the person's context and flushes the jar on
   * an open web tab when one exists (otherwise Chromium's ~30 s commit and the
   * cloud browser's sleep/shutdown flush cover it).
   */
  async #withCookieConnection<T>(
    timeoutMs: number,
    run: (deadline: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
      this.close(false);
    }, timeoutMs);
    timer.unref();
    const onAbort = new Promise<never>((_, reject) => {
      deadline.signal.addEventListener("abort", () => reject(siteCookieTimeout()), { once: true });
    });
    onAbort.catch(() => {});
    try {
      const ready = this.#ready();
      ready.catch(() => {});
      await Promise.race([ready, onAbort]);
      return await run(deadline.signal);
    } catch (error) {
      if (error instanceof OperationOutcomeUnknown) throw error;
      if (deadline.signal.aborted) throw siteCookieTimeout();
      if (cdpCode(error) === -32601)
        throw new OpensteerError({
          code: "conflict",
          reason: "runtime-outdated",
          message: "Cloud browser unavailable.",
        });
      if (cdpCode(error) !== undefined)
        throw new OpensteerError({ code: "runner_offline", message: "Cloud browser unavailable." });
      throw error;
    } finally {
      clearTimeout(timer);
      this.close(false);
    }
  }

  /** Lends what this browser's sites keep, through a page the person is not told of. */
  async withStorage<T>(run: (storage: SiteStorage) => Promise<T>): Promise<T> {
    let ours: string | undefined;
    const storage = new SiteStorage({
      openStoragePage: async () => {
        const { targetId } = asTarget.parse(
          await this.#wire("Target.createTarget", { hidden: true, url: "about:blank" }),
        );
        ours = targetId;
        const { sessionId } = asSession.parse(
          await this.#wire("Target.attachToTarget", { flatten: true, targetId }).catch(
            async (error: unknown) => {
              await this.#wire("Target.closeTarget", { targetId }).catch(() => {});
              throw error;
            },
          ),
        );
        const listeners = new Map<string, (parameters: CdpParameters) => void>();
        this.#events.set(sessionId, (method, parameters) => listeners.get(method)?.(parameters));
        return {
          send: (method, parameters) => this.#wire(method, parameters, sessionId),
          on: (method, listener) => void listeners.set(method, listener),
          close: () => {
            this.#events.delete(sessionId);
            return withTimeout(this.#wire("Target.closeTarget", { targetId }), 5_000, {
              timeoutError: lost,
            });
          },
        };
      },
      openAddresses: async () => {
        await this.#refresh();
        return this.#inventory.filter(({ targetId }) => targetId !== ours).map(({ url }) => url);
      },
    });
    try {
      // Each step has its time in `SiteStorage`; the way there and back has it here, since the
      // next copy waits for this one.
      await withTimeout(this.#ready(), siteStorageStepTimeoutMs, { timeoutError: lost });
      return await run(storage);
    } finally {
      await storage.close();
      this.close(false);
    }
  }

  /** Reads the cloud browser's cookie jar without modifying or closing any tab. */
  async readCookies(timeoutMs = hostedSiteCookiesTimeoutMs): Promise<readonly BrowserCookie[]> {
    try {
      return await this.#withCookieConnection(timeoutMs, async () =>
        browserCookiesFromCdp(asCookies.parse(await this.#wire("Storage.getCookies", {})).cookies),
      );
    } catch (error) {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    }
  }

  /** Replaces one site's cookies; shares the cloud write road with bulk transfer. */
  async applySiteCookies(
    site: string,
    cookies: readonly BrowserCookie[],
    unknownOutcomeWords: string,
    timeoutMs = hostedSiteCookiesTimeoutMs,
  ): Promise<"applied" | "session-closed" | "runtime-outdated"> {
    try {
      siteCookieReplacementBatch(site, [], cookies);
    } catch (error) {
      throw error instanceof Error ? raisedBeforeEffect(error) : error;
    }
    const result = await this.#applySitesCookies(
      [{ site, cookies }],
      unknownOutcomeWords,
      timeoutMs,
      false,
    );
    return result.status;
  }

  /**
   * Replaces cookies for one or more sites in one cloud connection and one flush.
   * Invalid sites are skipped without costing valid sites; if a multi-site batch
   * hits a synchronous CDP cookie refusal, that batch falls back site by site.
   */
  applySitesCookies(
    entries: readonly { readonly site: string; readonly cookies: readonly BrowserCookie[] }[],
    unknownOutcomeWords: string,
    timeoutMs = hostedSiteCookiesTimeoutMs,
  ): Promise<ApplySitesCookiesResult> {
    return this.#applySitesCookies(entries, unknownOutcomeWords, timeoutMs, true);
  }

  async #applySitesCookies(
    entries: readonly { readonly site: string; readonly cookies: readonly BrowserCookie[] }[],
    unknownOutcomeWords: string,
    timeoutMs: number,
    skipBadSites: boolean,
  ): Promise<ApplySitesCookiesResult> {
    if (entries.length === 0) return { status: "applied", copied: 0, skipped: [] };
    const validEntries: { readonly site: string; readonly cookies: readonly BrowserCookie[] }[] =
      [];
    const skipped: { readonly site: string; readonly reason: "unsupported" | "too-large" }[] = [];
    for (const entry of entries) {
      try {
        siteCookieReplacementBatch(entry.site, [], entry.cookies);
        validEntries.push(entry);
      } catch (error) {
        if (!skipBadSites) throw error instanceof Error ? raisedBeforeEffect(error) : error;
        skipped.push({ site: entry.site, reason: "unsupported" });
      }
    }
    if (validEntries.length === 0) return { status: "applied", copied: 0, skipped };
    let writeEntered = false;
    try {
      return await this.#withCookieConnection(timeoutMs, async (signal) => {
        const { cookies: live } = asCookies.parse(await this.#wire("Storage.getCookies", {}));
        const siteBatches: {
          readonly site: string;
          readonly cookies: ReturnType<typeof siteCookieReplacementBatch>;
        }[] = [];
        let emptyCopied = 0;
        for (const { site, cookies } of validEntries) {
          try {
            const batch = siteCookieReplacementBatch(site, live, cookies);
            if (batch.length === 0) emptyCopied++;
            else siteBatches.push({ site, cookies: batch });
          } catch (error) {
            if (!skipBadSites) throw error;
            skipped.push({ site, reason: "unsupported" });
          }
        }
        if (siteBatches.length === 0) return { status: "applied", copied: emptyCopied, skipped };
        const flushTab =
          this.#inventory.find((t) => /^https?:\/\//iu.test(t.url.trim())) ??
          this.#inventory.find((t) => /^about:blank(?:[?#]|$)/iu.test(t.url.trim()));
        const flushSessionId = flushTab
          ? asSession.safeParse(
              await this.#wire("Target.attachToTarget", {
                targetId: flushTab.targetId,
                flatten: true,
              }).catch((error) => {
                if (error instanceof BrowserConnectionLost) throw error;
              }),
            ).data?.sessionId
          : undefined;
        await this.#options.authorize();
        if (signal.aborted) throw siteCookieTimeout();
        if (this.#closed) return { status: "session-closed", copied: 0, skipped };

        // Pack site-aligned chunks under both the 500-cookie and 512 KiB limits so a synchronous
        // CDP cookie refusal on one site can be isolated cleanly by replaying only that chunk
        // site by site.
        const splitSiteChunks = (cookies: ReturnType<typeof siteCookieReplacementBatch>) => {
          const parts: ReturnType<typeof siteCookieReplacementBatch>[] = [];
          let current: ReturnType<typeof siteCookieReplacementBatch> = [];
          let currentBytes = 0;
          for (const item of cookies) {
            const itemBytes = Buffer.byteLength(JSON.stringify(item)) + 1;
            if (
              current.length > 0 &&
              (current.length >= maxCloudCookieChunkCount ||
                currentBytes + itemBytes > maxCloudCookieChunkBytes)
            ) {
              parts.push(current);
              current = [];
              currentBytes = 0;
            }
            current.push(item);
            currentBytes += itemBytes;
          }
          if (current.length > 0) parts.push(current);
          return parts;
        };
        const groups: {
          readonly sites: typeof siteBatches;
          readonly cookies: ReturnType<typeof siteCookieReplacementBatch>;
        }[] = [];
        let accSites: typeof siteBatches = [];
        let accCookies: ReturnType<typeof siteCookieReplacementBatch> = [];
        let accBytes = 0;
        const flushAcc = () => {
          if (accSites.length === 0) return;
          groups.push({ sites: accSites, cookies: accCookies });
          accSites = [];
          accCookies = [];
          accBytes = 0;
        };
        for (const item of siteBatches) {
          const itemBytes = Buffer.byteLength(JSON.stringify(item.cookies));
          if (
            item.cookies.length > maxCloudCookieChunkCount ||
            itemBytes > maxCloudCookieChunkBytes
          ) {
            flushAcc();
            groups.push({ sites: [item], cookies: item.cookies });
            continue;
          }
          if (
            accSites.length > 0 &&
            (accCookies.length + item.cookies.length > maxCloudCookieChunkCount ||
              accBytes + itemBytes > maxCloudCookieChunkBytes)
          ) {
            flushAcc();
          }
          accSites.push(item);
          accCookies.push(...item.cookies);
          accBytes += itemBytes;
        }
        flushAcc();

        writeEntered = true;
        let sentAny = false;
        let confirmedSites = emptyCopied;
        const sendOneSite = async (item: (typeof siteBatches)[number]): Promise<boolean> => {
          const parts = splitSiteChunks(item.cookies);
          let sentForSite = false;
          for (const part of parts) {
            try {
              await this.#wire("Storage.setCookies", { cookies: part }, undefined, true);
              sentAny = true;
              sentForSite = true;
            } catch (error) {
              if (!sentAny && cdpCode(error) === -32601) throw error;
              if (!sentAny && error instanceof BrowserConnectionLost)
                throw raisedBeforeEffect(error);
              if (
                skipBadSites &&
                !sentForSite &&
                cdpCode(error) !== undefined &&
                cdpCode(error) !== -32601
              ) {
                skipped.push({ site: item.site, reason: "unsupported" });
                return false;
              }
              throw new OperationOutcomeUnknown(
                partialTransferUnknownWords(confirmedSites, unknownOutcomeWords),
              );
            }
          }
          confirmedSites++;
          return true;
        };

        try {
          for (const group of groups) {
            if (group.sites.length === 1) {
              await sendOneSite(group.sites[0]!);
              continue;
            }
            try {
              await this.#wire("Storage.setCookies", { cookies: group.cookies }, undefined, true);
              sentAny = true;
              confirmedSites += group.sites.length;
            } catch (error) {
              if (!sentAny && cdpCode(error) === -32601)
                return { status: "runtime-outdated", copied: 0, skipped };
              if (!sentAny && error instanceof BrowserConnectionLost)
                throw raisedBeforeEffect(error);
              if (skipBadSites && cdpCode(error) !== undefined && cdpCode(error) !== -32601) {
                // One cookie in a multi-site batch was refused by CDP: isolate it site by site.
                for (const item of group.sites) await sendOneSite(item);
                continue;
              }
              throw new OperationOutcomeUnknown(
                partialTransferUnknownWords(confirmedSites, unknownOutcomeWords),
              );
            }
          }
        } catch (error) {
          if (!sentAny && cdpCode(error) === -32601)
            return { status: "runtime-outdated", copied: 0, skipped };
          if (error instanceof OperationOutcomeUnknown) throw error;
          if (!sentAny && error instanceof BrowserConnectionLost) throw raisedBeforeEffect(error);
          throw new OperationOutcomeUnknown(
            partialTransferUnknownWords(confirmedSites, unknownOutcomeWords),
          );
        }

        if (flushSessionId && confirmedSites > emptyCopied) {
          try {
            await this.#wire(
              "Storage.clearDataForOrigin",
              { origin: `https://${randomUUID()}.invalid`, storageTypes: "cookies" },
              flushSessionId,
              true,
            );
          } catch {
            throw new OperationOutcomeUnknown(
              partialTransferUnknownWords(confirmedSites, unknownOutcomeWords),
            );
          }
          await this.#wire("Target.detachFromTarget", { sessionId: flushSessionId }).catch(
            () => {},
          );
        }
        return { status: "applied", copied: confirmedSites, skipped };
      });
    } catch (error) {
      if (error instanceof OpensteerError && error.reason === "runtime-outdated")
        return { status: "runtime-outdated", copied: 0, skipped };
      if (!writeEntered && error instanceof Error && !(error instanceof OperationOutcomeUnknown))
        throw raisedBeforeEffect(error);
      throw error;
    }
  }
}

export function hostedStandard(
  options: Omit<Options, "onEvent">,
  life: AbortSignal,
): StandardCdpTransport {
  const ending = Promise.withResolvers<void>();
  let receive: ((frame: Buffer) => void) | undefined;
  const deliver = (value: unknown) => {
    if (!life.aborted) receive?.(Buffer.from(JSON.stringify(value)));
  };
  const cdp = new HostedCdp({
    ...options,
    standard: true,
    lost: (outcome, source) => {
      finish(false);
      options.lost?.(outcome, source);
    },
    onEvent: ({ method, parameters, sessionId }) =>
      deliver({ method, params: parameters, sessionId }),
  });
  const finish = (orderly: boolean) => {
    cdp.close(orderly);
    ending.resolve(cdp.settled);
  };
  const stop = () => finish(life.reason === standardCdpClientClosed);
  if (life.aborted) stop();
  else life.addEventListener("abort", stop, { once: true });
  return {
    mode: "session",
    signal: life,
    settled: ending.promise,
    onFrame: (listener) => {
      receive = listener;
    },
    close: () => finish(true),
    send: async (frame) => {
      const { id, sessionId, method, params } = RawCdpRequestSchema.parse(
        JSON.parse(frame.toString()),
      );
      const { result } = await cdp.dispatch(
        {
          method,
          ...(params ? { parameters: params } : {}),
          ...(sessionId ? { sessionId } : {}),
        },
        life,
      );
      void result.then(
        (value) => deliver({ id, sessionId, result: value }),
        (error: unknown) =>
          deliver({
            id,
            sessionId,
            error:
              error instanceof OperationOutcomeUnknown
                ? {
                    code: -32000,
                    reason: "outcome-unknown",
                    message:
                      error.message === tabClosedDuringWrite
                        ? tabClosedDuringWrite
                        : browserCommandUnconfirmed,
                  }
                : {
                    code: -32000,
                    message:
                      error instanceof SessionCdpRouterError
                        ? error.message
                        : "Browser command refused or interrupted.",
                  },
          }),
      );
    },
  };
}
