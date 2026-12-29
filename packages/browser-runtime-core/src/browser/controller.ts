import { answerTooLargeMessage, boundedJsonSize } from "@opensteer/browser-core/bounded-json";
import { DeploymentIdSchema } from "@opensteer/core";
import {
  BrowserListTabsParametersSchema,
  BrowserResumeTabParametersSchema,
  pageBrowserTabs,
  type AgentTab,
} from "@opensteer/protocol/browser-actions";
import {
  KeyedStreamPublisher,
  KeyedStreamReceiver,
  keyedStreamBytes,
} from "@opensteer/protocol/keyed-stream";
import type { BrowserTabRecord, BrowserTabStreamMeta } from "@opensteer/protocol/browser-tabs";
import {
  SessionCdpRouter,
  SessionCdpRouterError,
  type CdpCommand,
  type CdpParameters,
  type StandardCdpAttachment,
  type CdpChannel,
} from "@opensteer/browser-core";
import {
  browserCookiesFromCdp,
  cookiesBySite,
  type BrowserCookie,
} from "@opensteer/browser-profile/cookies";
import { maxBrowserSourceCookies } from "@opensteer/browser-profile/source-state";
import type { InitialNavigation, InitialPageReady } from "@opensteer/protocol";
import {
  BrowserCdpResultSchema,
  BrowserClientMessageSchema,
  BrowserContextCandidateSchema,
  browserHostMethods,
  browserTabPreviewLimits,
  BrowserSessionTabOpenCommandSchema,
  browserStateImportRuntimeTimeoutMs,
  BrowserSurfaceIdSchema,
  browserTabOpenClosedReason,
  browserPersonalTabUrlMaxLength,
  LoginFieldSchema,
  CardRefSchema,
  personFillMaxAccounts,
  type PersonFillAnchor,
  type PersonFillAccountView,
  type PersonFillPresence,
  type PersonFillStatus,
  personSaveVerdictMaxMs,
  type PersonSaveStatus,
  CardFieldSchema,
  LoginRefSchema,
  previousReleaseEligibility,
  type BrowserAttachTicketClaims,
  type BrowserClientMessage,
  type BrowserDialog,
  type BrowserRuntimeServerMessage,
  type BrowserSurfaceId,
} from "@opensteer/protocol";
import type { EditingCaret } from "@opensteer/protocol/editing";
import { delay } from "@opensteer/shared/delay";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AsyncMutex } from "../async.js";
import { BrowserRuntimeError, toBrowserRuntimeError } from "../errors.js";
import type { HostRelayAuthenticator } from "../passkeys/host-relay.js";
import {
  isBrowserPlacementRetry,
  pageViewport,
  type BrowserPage,
  type CdpSession,
  type EngineClipboard,
  type PageClipboardWriter,
  type PageGeometry,
} from "./backend.js";
import type { ViewportCapture } from "./viewport-capture.js";
import {
  ClipboardParts,
  engineClipboardCoordinator,
  pageClipboardWrite,
  pageClipboardWriteCoordinator,
  publishClipboardItems,
} from "./editing-clipboard.js";
import {
  cocoaKeyCommands,
  editingCommandParameters,
  editingModifiers,
} from "./editing-commands.js";
import { PageCursorHints } from "./cursor-hints.js";
import {
  InputGraceExpired,
  PageEditingObserver,
  type PersonFillBinding,
  type PersonFillObservation,
  type PersonSaveObservation,
  type PersonSaveSnapshot,
} from "./editing-observer.js";
import type { BrowserLoginAuthority } from "./sign-in.js";
import type { HostSignIns } from "./host-sign-ins.js";
import { FrameCdpSessions } from "./frame-cdp.js";
import {
  previewCandidateSelector,
  previewFrameAllowed,
  type PreviewCheckPhase,
  type PreviewFrameCoverage,
} from "./preview-dom.js";
import { InputDocumentLeft } from "@opensteer/browser-core/input-lane";
import { BrowserInputLane, inputLaneCapacity } from "./input-lane.js";
import { keyEventParameters } from "./key-codes.js";
import { visualViewportMetricsSchema } from "./layout-metrics.js";
import { DialogFollower } from "./dialog-follower.js";
import { readPictureGeometry, resolvePicturePoint } from "./pointer.js";
import { TabStream, type TabStreamDiagnostic, type TabStreamSink } from "../stream/tab-stream.js";
import type { ScriptTarget } from "./script-targets.js";
import { stageFileMethod, type SessionFiles } from "./session-files.js";
import type { SiteStorage } from "./site-storage.js";
import type { PageSize, SurfaceLedger, SurfaceLedgerEvent } from "./surface-ledger.js";

export interface BrowserControllerSink {
  sendServer(message: BrowserRuntimeServerMessage): Promise<void>;
}

interface BrowserControllerOptions {
  sessionState?: (state: import("@opensteer/protocol/browser").BrowserSessionState) => void;
  loginAuthority?: BrowserLoginAuthority | undefined;
  nativePresentation?:
    ((surfaceId: BrowserSurfaceId, consumerToken: string) => boolean) | undefined;
  verifyOpenAuthority?: (ticket: string) => Promise<BrowserAttachTicketClaims>;
  passkeys?: HostRelayAuthenticator | undefined;
  cdpRouter: SessionCdpRouter;
  claims: BrowserAttachTicketClaims;
  clipboard?: EngineClipboard | undefined;
  clipboardWrites?: PageClipboardWriter | undefined;
  /** This session's folder for files its pages may receive. */
  files: SessionFiles;
  ledger: SurfaceLedger;
  maxPendingCommands?: number;
  maxPendingMessageBytes?: number;
  maxPendingMessages?: number;
  /** OS the browser engine runs on; defaults to this process's platform. */
  platform?: NodeJS.Platform;
  /**
   * Replaces one site's cookies in the host browser this session runs inside.
   * Every session on that host sees the result; the runtime serializes calls
   * per host. Once `deadline` aborts, the implementation must not write.
   */
  replaceSiteCookies: (
    site: string,
    cookies: readonly BrowserCookie[],
    deadline: AbortSignal,
  ) => Promise<void>;
  /** Reads raw CDP cookies from the host browser without modifying or closing anything. */
  readCookies?: (deadline: AbortSignal) => Promise<readonly unknown[]>;
  siteStorage?: SiteStorage | undefined;
  /** The saved-password sign-ins of the host this session runs inside. */
  signIns: HostSignIns;
  sink: BrowserControllerSink;
  onStreamDiagnostic?: ((diagnostic: TabStreamDiagnostic) => void) | undefined;
}

interface CommandQueue {
  pending: number;
  overflowReported: boolean;
  tail: Promise<void>;
}

interface QueuedOperation {
  readonly done: Promise<void>;
  /** The page the operation sends its command to, if any. */
  readonly surfaceId: BrowserSurfaceId | null;
}

type PointerButton = "left" | "middle" | "right";

/** One actor's cursor on one page. */
interface AgentPointer {
  readonly surfaceId: BrowserSurfaceId;
  /** Where it rests, as a fraction of the page's view; null until it is placed. */
  point: { x: number; y: number } | null;
  /** When the actor last sent pointer input to the page, by `agentPointerClock`. */
  inputAt: number;
}

/** An agent script running in a page, and the first element a script aimed at meanwhile. */
interface ScriptRun {
  readonly startedAt: number;
  /** Another agent script ran in the page meanwhile, so no target is this one's. */
  contended: boolean;
  target: ScriptTarget | null;
  stop(): void;
}

/** Agent commands whose point is where a person's pointer would be. */
/** TS11: how long an agent's wake waits for the woken page to load. */
const resumeLoadedMs = 15_000;
/** Z2: the one answer of a command a cancel ended. */
const commandCancelled = () =>
  new BrowserRuntimeError("conflict", "The browser command was cancelled.", {
    reason: "browser-command-cancelled",
  });
/** Z2: `work`, unless `signal` ends first: the work goes on for others; this caller stops. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(commandCancelled());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(commandCancelled());
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
const pointerInputMethods = new Set([
  "Input.dispatchMouseEvent",
  "Input.dispatchTouchEvent",
  "Input.dispatchDragEvent",
]);
/** Agent commands that run the agent's script in a page. */
const scriptMethods = new Set([
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.awaitPromise",
]);
const maxAgentPointers = 256;
/** Distinct presses (a key or button of one producer) waiting for their release at once. */
const maxCleanupReservations = 1_024;
const PointSchema = z.object({ x: z.number(), y: z.number() });

/** How long closing waits for one step that Chrome may never answer. */
const closeGraceMs = 2_000;
/** A capture holds the page's geometry lock, so a renderer that stops answering must not keep it. */
const screenshotTimeoutMs = 5_000;

const screenshotParameters = z.object({
  clip: z
    .object({
      x: z.number().finite(),
      y: z.number().finite(),
      width: z.number().positive(),
      height: z.number().positive(),
      scale: z.number().positive(),
    })
    .optional(),
  format: z.enum(["jpeg", "png", "webp"]).default("png"),
  quality: z.number().int().min(0).max(100).optional(),
  optimizeForSpeed: z.boolean().optional(),
});

/** The producer's viewer is gone, or shows this page no longer; a blur or a lost pointer is neither. */
function producerLeft(message: Extract<BrowserClientMessage, { type: "input.cancel" }>): boolean {
  return message.ended === true || message.releaseViewport === true;
}

// A release sent to a departed document is over. Finish clearing ownership
// and release the remaining buttons and keys. Real dispatch errors still fence.
function ignoreDepartedInput(error: unknown): void {
  if (!(error instanceof InputDocumentLeft)) throw error;
}

/**
 * A press the person holds on one page. It is complete before the press is
 * dispatched, so an agent command that ends it concurrently always knows
 * which page and point to release.
 */
interface PointerGesture {
  readonly cdp: Pick<CdpChannel, "send" | "cancelDragging">;
  /** Resize and departure may converge while CDP is acknowledging cleanup. */
  cleanup: Promise<void> | null;
  readonly press: { readonly x: number; readonly y: number };
  readonly buttons: Set<PointerButton>;
  /** Buttons whose mouseReleased has already been dispatched to Chromium. */
  readonly releasing: Set<PointerButton>;
  /** Released by anything other than the person's own pointer-up. */
  ended: boolean;
  readonly surfaceId: BrowserSurfaceId;
  readonly owner: string;
  readonly generation: number;
  x: number;
  y: number;
}

interface PersonOffer {
  readonly offerId: string;
  readonly consumerToken: string;
  readonly presence: PersonFillPresence;
  readonly binding: PersonFillBinding;
  readonly targetId: string;
  readonly abort: AbortController;
  origin: string;
  accounts: PersonFillAccountView[];
  anchor: Promise<PersonFillAnchor | null>;
  claimed: boolean;
}

/** A save offer for one tab, for the one viewer whose typing it was. */
interface SaveOffer {
  readonly offerId: string;
  readonly consumerToken: string;
  readonly abort: AbortController;
  transactionId: string | null;
  expiry: ReturnType<typeof setTimeout> | undefined;
  shown: boolean;
  claimed: boolean;
  ended: boolean;
}
/** Who typed into a password field, or null once anyone else may have. */
type SaveAuthor = { readonly consumerToken: string; readonly native: boolean } | null;
/** Password fields whose authorship one tab keeps; past it, taints alone fill it. */
const personSaveFieldLimit = 256;
/** A setup offer is not backed by a broker deadline. */
const personSaveSetupOfferMs = 2 * 60_000;

const previewFrameTreeSchema = z.object({
  frame: z.object({
    id: z.string(),
    parentId: z.string().optional(),
    loaderId: z.string().optional(),
    url: z.string().optional(),
  }),
  childFrames: z.array(z.unknown()).optional(),
});

const maxPreviewFrames = 64;

interface PreviewFrameTreeEntry {
  readonly id: string;
  readonly parentId: string | undefined;
  readonly fingerprint: string;
  readonly owner: CdpSession;
  readonly childIds: string[];
}

function collectFrameTreeEntries(
  node: unknown,
  owner: CdpSession,
  out: PreviewFrameTreeEntry[],
): boolean {
  const parsed = previewFrameTreeSchema.safeParse(node);
  if (!parsed.success) return false;
  if (out.length > maxPreviewFrames) return false;
  const childIds: string[] = [];
  const children = parsed.data.childFrames ?? [];
  for (const child of children) {
    const childParsed = previewFrameTreeSchema.safeParse(child);
    if (!childParsed.success) return false;
    childIds.push(childParsed.data.frame.id);
  }
  out.push({
    id: parsed.data.frame.id,
    parentId: parsed.data.frame.parentId,
    fingerprint: `${parsed.data.frame.loaderId ?? ""}\0${parsed.data.frame.url ?? ""}`,
    owner,
    childIds,
  });
  for (const child of children) {
    if (!collectFrameTreeEntries(child, owner, out)) return false;
  }
  return true;
}

function racePreviewAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error("Preview capture aborted."));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Preview capture aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function sameCdpSessionSet(a: ReadonlySet<CdpSession>, b: ReadonlySet<CdpSession>): boolean {
  if (a.size !== b.size) return false;
  for (const session of a) if (!b.has(session)) return false;
  return true;
}

function samePreviewFrameMap(
  a: ReadonlyMap<string, PreviewFrameTreeEntry>,
  b: ReadonlyMap<string, PreviewFrameTreeEntry>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [id, left] of a) {
    const right = b.get(id);
    if (
      !right ||
      right.owner !== left.owner ||
      right.fingerprint !== left.fingerprint ||
      right.parentId !== left.parentId ||
      right.childIds.length !== left.childIds.length
    )
      return false;
    for (let i = 0; i < left.childIds.length; i++) {
      if (left.childIds[i] !== right.childIds[i]) return false;
    }
  }
  return true;
}

/**
 * Temporarily attaches all OOPIF targets recursively when no editing observer holds auto-attach.
 * Registers every attacher before awaiting startup and disposes all listeners/sessions on failure
 * or abort so no CDP event listeners ever leak.
 */
async function attachPreviewChildSessions(
  root: CdpSession,
  signal: AbortSignal,
): Promise<{
  readonly sessions: Set<CdpSession>;
  readonly limitExceeded: () => boolean;
  readonly close: () => Promise<void>;
} | null> {
  const sessions = new Set<CdpSession>();
  const attachers: FrameCdpSessions[] = [];
  const pending: Promise<void>[] = [];
  let closed = false;
  let attaching = true;
  let limitExceeded = false;
  let attachFailed = false;

  const closeAll = async () => {
    if (closed) return;
    closed = true;
    attaching = false;
    const toClose = attachers.splice(0, attachers.length).reverse();
    await Promise.allSettled(toClose.map((frames) => frames.close()));
  };

  const attach = (parent: CdpSession): Promise<void> => {
    const frames = new FrameCdpSessions(
      parent,
      (child) => {
        if (closed) return;
        if (sessions.size >= maxPreviewFrames) {
          limitExceeded = true;
          return;
        }
        sessions.add(child);
        if (!attaching) return;
        pending.push(
          attach(child).catch(() => {
            attachFailed = true;
          }),
        );
      },
      (child) => {
        sessions.delete(child);
      },
      () => {
        limitExceeded = true;
      },
    );
    attachers.push(frames);
    return racePreviewAbort(frames.start(), signal).then(() => undefined);
  };

  try {
    await attach(root);
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length);
      await Promise.all(batch);
      if (attachFailed || limitExceeded || signal.aborted) {
        await closeAll();
        return null;
      }
    }
    attaching = false;
    if (attachFailed || limitExceeded || signal.aborted) {
      await closeAll();
      return null;
    }
  } catch {
    await closeAll();
    return null;
  }

  return {
    sessions,
    limitExceeded: () => limitExceeded || attachFailed,
    close: closeAll,
  };
}

/**
 * Inspector searches also visit closed author shadow roots without serializing DOM nodes.
 * Withhold the picture if any sensitive field or frame owner escaped the isolated-world walk.
 */
async function previewCoverageComplete(
  cdp: CdpSession,
  checked: number,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    await racePreviewAbort(cdp.send("DOM.enable"), signal);
  } catch {
    return false;
  }
  try {
    const { searchId, resultCount } = await racePreviewAbort(
      cdp.send<{ searchId?: string; resultCount?: number }>("DOM.performSearch", {
        query: previewCandidateSelector,
        includeUserAgentShadowDOM: false,
      }),
      signal,
    );
    if (!searchId) return false;
    await racePreviewAbort(cdp.send("DOM.discardSearchResults", { searchId }), signal);
    return resultCount === checked;
  } catch {
    return false;
  } finally {
    const disable = cdp.send("DOM.disable").catch(() => undefined);
    if (!signal.aborted) await racePreviewAbort(disable, signal).catch(() => undefined);
  }
}

function serializePreviewFrameEval(
  token: string,
  phase: PreviewCheckPhase,
  timeoutMs: number,
): string {
  // Match editingObserverSource: tsx / esbuild --keep-names emits __name(...) helpers inside
  // serialized functions; define a local shim so the isolated world never throws ReferenceError.
  return `(() => {
  const __name = (target, value) => Object.defineProperty(target, "name", { value, configurable: true });
  return (${previewFrameAllowed.toString()})(${JSON.stringify(token)}, ${JSON.stringify(phase)}, ${timeoutMs}, true, ${JSON.stringify(previewCandidateSelector)});
})()`;
}

function parsePreviewFrameCoverage(value: unknown): PreviewFrameCoverage | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const verdict = record.verdict;
  const checked = record.checked;
  const ownChecked = record.ownChecked;
  if (
    (verdict !== true && verdict !== "cross-origin") ||
    typeof checked !== "number" ||
    !Number.isSafeInteger(checked) ||
    checked < 0 ||
    typeof ownChecked !== "number" ||
    !Number.isSafeInteger(ownChecked) ||
    ownChecked < 0 ||
    ownChecked > checked
  )
    return null;
  return { verdict, checked, ownChecked };
}

export class BrowserController {
  private readonly sessionState: BrowserControllerOptions["sessionState"];
  private readonly personAuthority: BrowserLoginAuthority | undefined;
  private readonly saveAuthority: BrowserLoginAuthority | undefined;
  private readonly saveOffers = new Map<BrowserSurfaceId, SaveOffer>();
  private readonly saveAuthors = new Map<BrowserSurfaceId, Map<string, SaveAuthor>>();
  /** Tabs whose taints outgrew what is kept: nothing there is offered again. */
  private readonly saveRefused = new Set<BrowserSurfaceId>();
  private readonly nativePresentation: BrowserControllerOptions["nativePresentation"];
  private readonly personOffers = new Map<BrowserSurfaceId, PersonOffer>();

  private readonly cursorHints = new Map<
    BrowserSurfaceId,
    { hints: PageCursorHints; unsubscribe: () => void }
  >();
  private cursorAgentCommands = 0;
  private cursorObserver(surfaceId: BrowserSurfaceId): PageCursorHints | null {
    let entry = this.cursorHints.get(surfaceId);
    if (entry) return entry.hints;
    const binding = this.ledger.binding(surfaceId);
    if (!binding || this.closed || this.closePromise) return null;
    const hints = new PageCursorHints(
      binding.cdp,
      (hint) => {
        if (!this.closed)
          void this.send({ type: "browser.cursor", surfaceId, ...hint }).catch(() => undefined);
      },
      binding.page.cursor,
    );
    entry = {
      hints,
      unsubscribe: binding.page.capture?.subscribe(() => hints.invalidate()) ?? (() => {}),
    };
    this.cursorHints.set(surfaceId, entry);
    return hints;
  }

  private readonly openOperations = new Set<AbortController>();
  private readonly verifyOpenAuthority: BrowserControllerOptions["verifyOpenAuthority"];
  private readonly editing: boolean;
  private readonly clipboard: ReturnType<typeof engineClipboardCoordinator> | undefined;
  private readonly clipboardWrites: ReturnType<typeof pageClipboardWriteCoordinator> | undefined;
  private readonly observers = new Map<
    BrowserSurfaceId,
    { observer: PageEditingObserver; ready: Promise<void>; unsubscribeCapture: () => void }
  >();
  private readonly nativePresented = new Set<BrowserSurfaceId>();
  private readonly clipboardTerminals = new WeakSet<object>();
  private readonly clipboardParts = new ClipboardParts((message, outcome) =>
    this.clipboardResult(message, {
      type: "clipboard.result",
      surfaceId: message.surfaceId,
      operationId: message.operationId,
      outcome,
      ...(message.consumerToken ? { consumerToken: message.consumerToken } : {}),
    }),
  );
  private readonly menuConsumers = new Map<
    BrowserSurfaceId,
    { consumerToken: string; release: string }
  >();
  private readonly editingCounters: Record<string, number> = {};

  /**
   * The pages viewers follow on this socket, each with its dialog follower: the viewer gets that
   * page's dialogs and changes, and the page counts as viewed. Pictures travel over the media link.
   */
  private readonly viewerSubscriptions = new Map<BrowserSurfaceId, DialogFollower>();
  private readonly viewerReleases = new Map<BrowserSurfaceId, Promise<void>>();
  private readonly mediaStreams = new Map<number, TabStream>();
  private mediaSink: TabStreamSink | undefined;
  private readonly onStreamDiagnostic: ((diagnostic: TabStreamDiagnostic) => void) | undefined;

  setMediaSink(sink: TabStreamSink | undefined): void {
    this.mediaSink = sink;
  }
  private readonly inventoryLock = new AsyncMutex();
  private readonly openedTabs = new Map<string, { fingerprint: string; tabId: BrowserSurfaceId }>();
  private activitySequence = 0;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  /** Pages the person is closing, until the ledger has let them go. */
  private readonly closingSurfaces = new Set<BrowserSurfaceId>();
  private readonly cdpRouter: SessionCdpRouter;
  /** The browser refuses this Home's addresses from the ticket (G1). */
  private readonly homeAddressesApplied: Promise<void>;
  private readonly agentCommands: CommandQueue = {
    pending: 0,
    overflowReported: false,
    tail: Promise.resolve(),
  };
  private readonly viewerCommands: CommandQueue = {
    pending: 0,
    overflowReported: false,
    tail: Promise.resolve(),
  };
  private readonly disconnectPromise: Promise<void>;
  private disconnected = false;
  private releaseDisconnect: () => void = () => undefined;
  private readonly claims: BrowserAttachTicketClaims;
  private readonly files: SessionFiles;
  private readonly ledger: SurfaceLedger;
  private rootSurfaceId: BrowserSurfaceId | undefined;
  private readonly maxPendingCommands: number;
  private readonly maxPendingMessageBytes: number;
  private readonly maxPendingMessages: number;
  private messageTail: Promise<void> = Promise.resolve();
  private initialSnapshotQueued = false;
  private pendingMessageBytes = 0;
  private pendingMessages = 0;
  /** The dialog on the active page, for the session's own viewers. */
  private readonly sessionDialogs: DialogFollower;
  private sink: BrowserControllerSink;
  /** A dialog on a page no list has named yet; it follows the list that does. */
  private heldDialog: BrowserDialog | null = null;
  private readonly tabRows = new Map<string, BrowserTabRecord>();
  private readonly tabIcons = new Map<string, string>();
  private readonly tabIconReferences = new Map<string, number>();
  private readonly sentIcons = new Set<string>();
  private readonly inFlightIcons = new Set<string>();
  private readonly savedTabs = new KeyedStreamReceiver<
    { id: BrowserSurfaceId },
    Record<string, never>
  >();
  private readonly tabPublisher = new KeyedStreamPublisher<BrowserTabRecord, BrowserTabStreamMeta>({
    ids: () => this.tabRows.keys(),
    read: (id) => this.tabRows.get(id),
    meta: () => ({
      activeId: this.ledger.activeSurfaceId,
      inventoryRevision: this.ledger.inventoryRevision,
    }),
    targetBytes: 64 * 1024,
    envelopeBytes: keyedStreamBytes({ type: "browser.tabs", stream: null }) - 4,
  });
  private tabSend: Promise<void> | null = null;

  /** `closed` has been published; nothing else follows it. */
  private terminated = false;
  private unsubscribeCdp: (() => void) | null = null;
  private unsubscribeLedger: (() => void) | null = null;
  private unsubscribeAgentCommand: (() => void) | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly replaceSiteCookies: BrowserControllerOptions["replaceSiteCookies"];
  private readonly readCookies: BrowserControllerOptions["readCookies"];
  private readonly siteStorage: BrowserControllerOptions["siteStorage"];
  private carriesStorage = false;
  private readonly signIns: HostSignIns;
  private readonly gestures = new Map<BrowserSurfaceId, PointerGesture>();
  private readonly keys = new Map<
    BrowserSurfaceId,
    Map<string, Extract<BrowserClientMessage, { type: "input.key" }>>
  >();
  private readonly keyOwners = new Map<BrowserSurfaceId, string>();
  private readonly lanes = new Map<BrowserSurfaceId, BrowserInputLane>();
  private readonly departedInputReplies = new WeakMap<BrowserClientMessage, Promise<void>>();
  private readonly scriptCommands = new Map<
    string,
    {
      message: Extract<BrowserClientMessage, { type: "cdp.command" }>;
      started: boolean;
      closing?: boolean;
      stopNavigation?: () => Promise<unknown>;
      /** V3: ends a wait the command started (a woken page's load) when the operation ends. */
      cancel?: () => void;
      /** Z2: a cancel that arrived after the command started; every later step checks it. */
      cancelled?: boolean;
    }
  >();
  private readonly cancelledScriptCommands = new WeakSet<BrowserClientMessage>();
  /**
   * A7: commands sent toward the page (or whose own effect began: a tab opening, a wake, a
   * close). An error after this may come after the effect, and is not "unsent".
   */
  private readonly forwarded = new WeakSet<BrowserClientMessage>();
  private readonly canceledGenerations = new Map<string, number>();
  private readonly hoverOwners = new Map<
    BrowserSurfaceId,
    { owner: string; point: { x: number; y: number } }
  >();
  private readonly cleanupReservations = new Set<string>();
  private readonly laneIdleTimers = new Map<BrowserSurfaceId, ReturnType<typeof setTimeout>>();
  private readonly laneGeometries = new Map<BrowserSurfaceId, number>();
  /** Each actor's cursor on each page, least recently used first. */
  private readonly agentPointers = new Map<string, AgentPointer>();
  /** Orders agent pointer input against the scripts agents run. */
  private agentPointerClock = 0;
  /** How many agent scripts run in each page, and the first of them. */
  private readonly scriptRuns = new Map<BrowserSurfaceId, { running: number; first: ScriptRun }>();
  readonly releases: {
    surfaceId: BrowserSurfaceId;
    buttons: number;
    keys: number;
    outcome: "started" | "completed";
  }[] = [];

  readonly #passkeys: HostRelayAuthenticator | undefined;
  sendPasskey(message: BrowserRuntimeServerMessage): Promise<void> {
    return this.send(message);
  }
  constructor(options: BrowserControllerOptions) {
    this.sessionState = options.sessionState;
    this.personAuthority =
      options.claims.personFillVersion &&
      options.loginAuthority?.personFillAccounts &&
      options.loginAuthority.personFill
        ? options.loginAuthority
        : undefined;
    this.saveAuthority =
      options.claims.personFillVersion === 2 &&
      this.personAuthority?.personSaveBegin &&
      this.personAuthority.personSaveCommit &&
      this.personAuthority.personSaveCancel
        ? this.personAuthority
        : undefined;
    this.nativePresentation = options.nativePresentation;
    this.verifyOpenAuthority = options.verifyOpenAuthority;
    this.#passkeys = options.passkeys;
    this.disconnectPromise = new Promise<void>((resolve) => {
      this.releaseDisconnect = resolve;
    });
    this.cdpRouter = options.cdpRouter;
    this.claims = options.claims;
    // This Home's addresses, from its ticket, before any page of this attachment loads (G1):
    // `start` waits for the browser to refuse them, and the first navigation waits for `start`.
    this.homeAddressesApplied = options.claims.homeAddresses
      ? this.cdpRouter.setHomeAddresses(options.claims.homeAddresses)
      : Promise.resolve();
    this.homeAddressesApplied.catch(() => undefined);
    this.editing =
      options.claims.editingVersion === 2 ||
      (options.claims.editingVersion === 1 && options.clipboard !== undefined);
    this.clipboard =
      options.clipboard &&
      (options.claims.editingVersion === 1 || options.claims.clipboard === true)
        ? engineClipboardCoordinator(options.clipboard)
        : undefined;
    this.clipboardWrites =
      !this.clipboard && this.editing && options.clipboardWrites
        ? pageClipboardWriteCoordinator(options.clipboardWrites)
        : undefined;
    this.files = options.files;
    this.ledger = options.ledger;
    this.platform = options.platform ?? process.platform;
    this.replaceSiteCookies = options.replaceSiteCookies;
    this.readCookies = options.readCookies;
    this.siteStorage = options.siteStorage;
    this.signIns = options.signIns;
    this.maxPendingCommands = options.maxPendingCommands ?? 128;
    this.maxPendingMessageBytes = options.maxPendingMessageBytes ?? 2 * 1_024 * 1_024;
    this.maxPendingMessages = options.maxPendingMessages ?? 128;
    if (
      !Number.isSafeInteger(this.maxPendingCommands) ||
      this.maxPendingCommands < 1 ||
      !Number.isSafeInteger(this.maxPendingMessageBytes) ||
      this.maxPendingMessageBytes < 1 ||
      !Number.isSafeInteger(this.maxPendingMessages) ||
      this.maxPendingMessages < 1
    ) {
      throw new Error("Browser queue limits must be positive safe integers.");
    }
    this.sink = options.sink;
    this.onStreamDiagnostic = options.onStreamDiagnostic;
    this.sessionDialogs = new DialogFollower(options.ledger, undefined, (dialog) =>
      this.onDialogChanged(dialog),
    );
  }

  private findMediaStream(surfaceId: BrowserSurfaceId): TabStream | undefined {
    for (const stream of this.mediaStreams.values()) {
      if (stream.surfaceId === surfaceId) return stream;
    }
    return undefined;
  }

  sleepProtection(id: BrowserSurfaceId): "viewer" | "held-input" | "sign-in" | null {
    if (this.findMediaStream(id) !== undefined) return "viewer";
    return this.previewProtection(id);
  }

  /** The media producer can linger after the last viewer leaves. */
  private previewProtection(id: BrowserSurfaceId): "viewer" | "held-input" | "sign-in" | null {
    if (this.viewerSubscriptions.has(id)) return "viewer";
    if (this.gestures.has(id) || this.keyOwners.has(id)) return "held-input";
    if (
      this.personOffers.has(id) ||
      this.signIns.holdsSession(this.claims.sessionId) ||
      this.#passkeys?.holdsSession(this.claims.sessionId)
    )
      return "sign-in";
    return null;
  }
  diagnostics() {
    return [...this.lanes].map(([surfaceId, lane]) => ({
      surfaceId,
      heldButtons: this.liveGesture(surfaceId)?.buttons.size ?? 0,
      heldKeys: this.keys.get(surfaceId)?.size ?? 0,
      input: lane.diagnostics.slice(),
      editing: { ...this.editingCounters },
    }));
  }

  startInitialNavigation(
    page: import("./backend.js").BrowserPage,
    navigation: InitialNavigation,
  ): InitialPageReady {
    const surface = this.ledger
      .snapshot()
      .find((entry) => this.ledger.binding(entry.id)?.page === page);
    if (!surface) throw new BrowserRuntimeError("not_found", "The initial browser page closed.");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ url: navigation.url }))
      .digest("hex");
    const previous = this.openedTabs.get(navigation.operationKey);
    if (previous && previous.fingerprint !== fingerprint)
      throw new BrowserRuntimeError("conflict", "Idempotency key already used.");
    const result: InitialPageReady = {
      operationKey: navigation.operationKey,
      surfaceId: previous?.tabId ?? surface.id,
      navigation: navigation.url === undefined ? "blank" : "submitted",
    };
    if (!previous) {
      this.openedTabs.set(navigation.operationKey, { fingerprint, tabId: result.surfaceId });
      // The engine already starts the initial blank document to create its renderer.
      if (navigation.url === undefined || page.localTab?.id === surface.id) return result;
      const url = safeNavigationUrl(navigation.url);
      void this.ledger
        .navigate(
          result.surfaceId,
          url,
          this.claims.navigationAttributionVersion === 1 ? navigation.navigationId : undefined,
        )
        .catch(() => undefined);
    }
    return result;
  }

  /**
   * N1: a page on an address kept from an agent's work (`hides`) is no attached page session to it
   * (a fill into it answers as one that is missing), whatever the router has yet learned of it.
   */
  #onHiddenPage(message: { readonly connection?: true | undefined }, targetId: string): boolean {
    const connection = message.connection === true;
    const surfaceId = this.ledger.surfaceIdForTarget(targetId);
    // Its live address as well as the ledger's record, as resumeTab checks (P7).
    return (
      surfaceId !== undefined &&
      (this.cdpRouter.hides(this.ledger.toRecord(surfaceId)?.url, connection) ||
        this.cdpRouter.hides(this.ledger.binding(surfaceId)?.page.url(), connection))
    );
  }

  async start(): Promise<void> {
    await this.homeAddressesApplied;
    if (this.closed) throw new BrowserRuntimeError("conflict", "The browser controller is closed.");
    this.rootSurfaceId = this.claims.initialSurfaceId ?? this.ledger.snapshot()[0]?.id;
    this.unsubscribeCdp = this.cdpRouter.onEvent(this.claims.sessionId, (event) => {
      if (this.closed || !this.initialSnapshotQueued) return;
      void this.send({ event, type: "cdp.event" }).catch(() => undefined);
    });
    this.unsubscribeAgentCommand = this.ledger.onAgentCommand((surfaceId) => {
      this.clipboard?.invalidate();
      this.clipboardWrites?.invalidate();
      this.withdrawPersonOffer(surfaceId);
      this.agentActedOnSave(surfaceId);
    });
    const publishDialog = this.cdpRouter.useDialogEvents(this.claims.sessionId);
    this.unsubscribeLedger = this.ledger.subscribe((event) => {
      if (event.type === "dialog-event") {
        publishDialog(event.targetId, event.method, event.parameters);
        return;
      }
      this.onLedgerEvent(event);
    });
    if (this.rootSurfaceId)
      this.ledger.binding(this.rootSurfaceId)?.page.localTab?.admitted(this.claims.sessionId);
    this.sessionDialogs.start();
    this.initialSnapshotQueued = true;
    await this.publishSnapshot();
  }

  openStandardCdp(
    wholeContext: boolean,
    onOverflow: () => void,
    scope?: BrowserAttachTicketClaims["standardCdpLineage"],
    signInConsent = false,
  ): StandardCdpAttachment {
    const seed = scope ? this.ledger.binding(scope.seedSurfaceId) : undefined;
    if (scope && !seed) throw new BrowserRuntimeError("not_found", "The browser page closed.");
    const client = this.cdpRouter.openStandardClient(this.claims.sessionId, {
      wholeContext,
      // The Home issues a lineage only for a connected agent's own direct work.
      ...(scope ? { connection: true, signInConsent } : {}),
      ...(scope && seed
        ? { lineage: { attachmentId: scope.attachmentId, seedTargetId: seed.targetId } }
        : {}),
      adoptTarget: (id) => this.ledger.adoptTarget(id, scope?.attachmentId),
      recoverUnadoptedTarget: (id) => this.ledger.retireUnadoptedTarget(id),
      captureScreenshot: (id, parameters, signal) => {
        const surfaceId = this.ledger.surfaceIdForTarget(id);
        if (!surfaceId) throw new BrowserRuntimeError("not_found", "The browser page closed.");
        if (this.ledger.dialogOpen(surfaceId))
          throw new BrowserRuntimeError(
            "conflict",
            "Answer the page's JavaScript dialog before taking a screenshot.",
          );
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(screenshotTimeoutMs)]);
        // Chromium restores emulation through the debugger session that owns it.
        return this.ledger.withGeometry(surfaceId, (cdp) => {
          deadline.throwIfAborted();
          return withTimeout(
            cdp.send("Page.captureScreenshot", { ...parameters }),
            screenshotTimeoutMs,
            {
              signal: deadline,
              timeoutError: () =>
                new BrowserRuntimeError(
                  "conflict",
                  "The page did not answer a screenshot in time.",
                ),
            },
          );
        });
      },
      answerDialog: async (targetId, parameters) => {
        const surfaceId = this.ledger.surfaceIdForTarget(targetId);
        const dialog = surfaceId ? this.ledger.dialogOf(surfaceId) : undefined;
        if (!dialog) throw new BrowserRuntimeError("conflict", "No dialog is showing.");
        await this.ledger.answerDialog(
          dialog.id,
          parameters.accept === true,
          typeof parameters.promptText === "string" ? parameters.promptText : undefined,
        );
        return {};
      },
      onAttachTarget: (targetId) => this.ledger.recordAgentCommand(targetId, true),
      onOverflow,
    });
    /** The buttons and keys this client has down, each with the command that lets it go. */
    const held = new Map<
      string,
      { surfaceId: BrowserSurfaceId; method: string; up: CdpParameters }
    >();
    const hold = (surfaceId: BrowserSurfaceId, { method, parameters = {} }: CdpCommand) => {
      const mouse = method === "Input.dispatchMouseEvent";
      if (!mouse && method !== "Input.dispatchKeyEvent") return;
      const { type } = parameters;
      const key = JSON.stringify([surfaceId, method, mouse ? parameters.button : parameters.code]);
      if (type === "mousePressed" || type === "keyDown" || type === "rawKeyDown") {
        const { text: _text, unmodifiedText: _plain, ...rest } = parameters;
        held.set(key, {
          surfaceId,
          method,
          up: { ...rest, type: mouse ? "mouseReleased" : "keyUp" },
        });
      } else if (type === "mouseReleased" || type === "keyUp") held.delete(key);
    };
    // A client that leaves in the middle of a click, however it ends, leaves no button down.
    client.signal.addEventListener(
      "abort",
      () => {
        for (const { surfaceId, method, up } of held.values())
          void this.ledger
            .binding(surfaceId)
            ?.cdp.send(method, up)
            .catch(() => undefined);
        held.clear();
      },
      { once: true },
    );
    const send: typeof client.send = async (command) => {
      const targetId = command.sessionId ? client.attachedTargetId(command.sessionId) : null;
      if (targetId) this.ledger.recordAgentCommand(targetId);
      const finish = this.clipboard?.agentStarted();
      const finishWrites = this.clipboardWrites?.agentStarted();
      const send = () => {
        if (surfaceId) hold(surfaceId, command);
        return client.send(command, (id) => this.#passkeys?.record(id, "agent"));
      };
      // As every command the Home relays: the tab is held for the command's whole duration,
      // so it is never put to sleep under it (TS12). A sleep already under way is called off.
      const surfaceId = targetId ? this.ledger.surfaceIdForTarget(targetId) : undefined;
      try {
        return await (surfaceId ? this.ledger.use(surfaceId, send) : send());
      } finally {
        finish?.();
        finishWrites?.();
      }
    };
    /** The last input of this client to each of the app's own tabs, until it's answered. */
    const inputs = new Map<string, Promise<unknown>>();
    return {
      ...client,
      send: (command) => {
        const targetId = command.sessionId ? client.attachedTargetId(command.sessionId) : null;
        const surfaceId = targetId ? this.ledger.surfaceIdForTarget(targetId) : undefined;
        if (
          !surfaceId ||
          !command.method.startsWith("Input.") ||
          !this.ledger.binding(surfaceId)?.page.nativeSurface
        )
          return send(command);
        // A client may send a whole click at once. Such a tab holds input back until it is drawn,
        // but never a release, which the app's own cleaning up needs. So here each waits its turn.
        const before = inputs.get(surfaceId);
        const answered = before ? before.then(() => send(command)) : send(command);
        const settled = answered.then(
          () => undefined,
          () => undefined,
        );
        inputs.set(surfaceId, settled);
        void settled.then(() => {
          if (inputs.get(surfaceId) === settled) inputs.delete(surfaceId);
        });
        return answered;
      },
    };
  }

  async reattach(sink: BrowserControllerSink): Promise<void> {
    if (this.closed) throw new BrowserRuntimeError("conflict", "The browser controller is closed.");
    this.sink = sink;
    this.sentIcons.clear();
    this.tabPublisher.reset();
    await this.publishSnapshot();
  }

  private async publishSnapshot(): Promise<void> {
    const surfaces = this.ledger.snapshot();
    await this.send({
      access: this.claims.access,
      dialog: this.sessionDialogs.current(),
      sessionId: this.claims.sessionId,
      state: "ready",
      targetedStreamingVersion: 1,
      cdpReplyBudget: 1,
      scriptAttachments: 1,
      scriptCancellation: 1,
      ...(this.claims.surfaceState === 1 ? { surfaceState: 1 } : {}),
      ...(this.saveAuthority
        ? { personFillVersion: 2 }
        : this.personAuthority
          ? { personFillVersion: 1 }
          : {}),
      ...(this.claims.navigationAttributionVersion === 1
        ? { navigationAttributionVersion: 1 }
        : {}),
      ...(this.editing
        ? {
            editingVersion: this.claims.editingVersion,
            ...(this.claims.editingVersion === 2
              ? { clipboard: this.clipboard !== undefined }
              : {}),
          }
        : {}),
      type: "browser.snapshot",
    });
    if (this.editing || this.personAuthority)
      for (const surface of surfaces) void this.editingObserver(surface.id).catch(() => undefined);
    for (const surface of surfaces) this.updateTab(surface.id);
    await this.drainTabs();
  }

  setNativePresented(surfaceId: BrowserSurfaceId, presented: boolean): void {
    if (presented) this.nativePresented.add(surfaceId);
    else this.nativePresented.delete(surfaceId);
    this.syncRemoteEditing(surfaceId);
  }

  private needsRemoteEditing(surfaceId: BrowserSurfaceId): boolean {
    if (!this.nativePresented.has(surfaceId)) return true;
    return this.viewerSubscriptions.has(surfaceId) || this.findMediaStream(surfaceId) !== undefined;
  }

  private syncRemoteEditing(surfaceId: BrowserSurfaceId): void {
    this.observers.get(surfaceId)?.observer.setRemoteEditing(this.needsRemoteEditing(surfaceId));
  }

  async followPresentedSurface(
    surfaceId: BrowserSurfaceId,
    size: PageSize | (() => PageSize | null),
    holder: string | null = null,
  ): Promise<void> {
    if (this.closed) throw new BrowserRuntimeError("conflict", "The browser controller is closed.");
    await this.ledger.followViewport(surfaceId, holder, size, () => this.prepareResize(surfaceId));
  }

  handleRaw(frame: string | Buffer): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (Buffer.byteLength(frame) > 1_100_000) {
      return this.enqueueFailure(
        new BrowserRuntimeError("bad_message", "The browser command is too large."),
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(typeof frame === "string" ? frame : frame.toString("utf8"));
    } catch {
      return this.enqueueFailure(
        new BrowserRuntimeError("bad_message", "The browser command is not valid JSON."),
      );
    }
    const parsed = BrowserClientMessageSchema.safeParse(value);
    if (!parsed.success) {
      if (this.clipboard) {
        const paste = z
          .object({
            type: z.literal("clipboard.paste-data"),
            surfaceId: BrowserSurfaceIdSchema,
            operationId: z.uuid(),
            consumerToken: z.uuid().optional(),
          })
          .safeParse(value);
        if (paste.success)
          return this.send({
            type: "clipboard.result",
            surfaceId: paste.data.surfaceId,
            operationId: paste.data.operationId,
            outcome: "too-large",
            ...(paste.data.consumerToken ? { consumerToken: paste.data.consumerToken } : {}),
          });
        const part = z
          .object({
            type: z.literal("clipboard.part"),
            producerId: z.uuid().optional(),
            part: z.object({ operationId: z.uuid() }),
          })
          .safeParse(value);
        if (part.success) {
          this.clipboardParts.reject(part.data.producerId, part.data.part.operationId);
          return Promise.resolve();
        }
      }
      return this.enqueueFailure(
        new BrowserRuntimeError("bad_message", "The browser command is invalid."),
      );
    }
    if (parsed.data.type === "passkey.result") {
      this.#passkeys?.result(this.claims.sessionId, parsed.data);
      return Promise.resolve();
    }
    return this.enqueue(parsed.data);
  }

  handle(message: BrowserClientMessage): Promise<void> {
    if (this.closed) return Promise.resolve();
    const parsed = BrowserClientMessageSchema.safeParse(message);
    if (!parsed.success) {
      return this.enqueueFailure(
        new BrowserRuntimeError("bad_message", "The browser command is invalid."),
      );
    }
    if (parsed.data.type === "passkey.result") {
      this.#passkeys?.result(this.claims.sessionId, parsed.data);
      return Promise.resolve();
    }
    return this.enqueue(parsed.data);
  }

  browserDisconnected(): void {
    this.#passkeys?.disconnect(this.claims.sessionId);
    if (this.disconnected) return;
    this.disconnected = true;
    this.sessionDialogs.close();
    for (const dialogs of this.viewerSubscriptions.values()) dialogs.close();
    this.viewerSubscriptions.clear();
    for (const media of this.mediaStreams.values()) void media.close().catch(() => undefined);
    this.mediaStreams.clear();
    this.releaseDisconnect();
  }

  private closeReason: "retired" | undefined;

  close(reason?: "retired"): Promise<void> {
    if (!this.closePromise) {
      this.closeReason = reason;
    }
    for (const surfaceId of this.personOffers.keys()) this.withdrawPersonOffer(surfaceId);
    for (const [surfaceId, offer] of this.saveOffers) this.endPersonSave(surfaceId, offer, "ended");
    for (const entry of this.cursorHints.values()) {
      entry.unsubscribe();
      entry.hints.close();
    }
    this.cursorHints.clear();
    for (const opening of this.openOperations)
      opening.abort(new BrowserRuntimeError("conflict", "The browser session closed."));
    this.openOperations.clear();
    this.#passkeys?.disconnect(this.claims.sessionId);
    if (this.carriesStorage) void this.siteStorage?.close();
    this.closePromise ??= this.closeOnce();
    return this.closePromise;
  }

  /**
   * Never waits for an agent command: one can wait in its page without end,
   * such as a script awaiting the person's click. The Runtime ends the
   * session's CDP routing and closes its pages, which fails it; nothing is
   * sent after `closed`. The person's commands already admitted finish first,
   * unless Chrome stops answering them.
   */
  private async closeOnce(): Promise<void> {
    for (const dialogs of this.viewerSubscriptions.values()) dialogs.close();
    this.viewerSubscriptions.clear();
    for (const media of this.mediaStreams.values()) void media.close().catch(() => undefined);
    this.mediaStreams.clear();
    if (this.closed) return;
    this.clipboardParts.cancel();
    this.clipboard?.invalidate();
    await this.clipboard?.finish().catch(() => undefined);
    this.clipboardWrites?.invalidate();
    await this.clipboardWrites?.finish().catch(() => undefined);
    await Promise.all(
      [...this.observers.values()].map((entry) => {
        entry.unsubscribeCapture();
        return entry.observer.close();
      }),
    );
    this.observers.clear();
    this.closed = true;
    for (const timer of this.laneIdleTimers.values()) clearTimeout(timer);
    this.laneIdleTimers.clear();
    this.unsubscribeCdp?.();
    this.unsubscribeCdp = null;
    this.unsubscribeLedger?.();
    this.unsubscribeLedger = null;
    this.unsubscribeAgentCommand?.();
    this.unsubscribeAgentCommand = null;
    await Promise.race([
      Promise.all([...this.lanes.values()].map((lane) => lane.idle())).then(async () => {
        for (const surfaceId of this.lanes.keys()) await this.releaseSurface(surfaceId);
      }),
      this.disconnectPromise,
      delay(closeGraceMs),
    ]);

    await this.send({ state: "closing", type: "browser.status" }).catch(() => undefined);
    this.sessionDialogs.close();
    this.terminated = true;

    await this.send({
      state: "closed",
      type: "browser.status",
      ...(this.closeReason ? { reason: this.closeReason } : {}),
    }).catch(() => undefined);
  }

  private enqueue(message: BrowserClientMessage): Promise<void> {
    // A route change: the browser holds the new set from now on, ahead of any queued command (G1).
    if (message.type === "home.addresses")
      return this.cdpRouter.setHomeAddresses(message.homeAddresses);
    if (!isCdpRequest(message)) return this.enqueueCommand(message);
    // A passive read must not end an edit, invalidate the clipboard or enter an input lane.
    if (message.command.method === browserHostMethods.tabPreview) {
      const stop = new AbortController();
      return withTimeout(
        this.tabPreview(message.command.parameters, stop.signal),
        browserTabPreviewLimits.captureMs,
        {
          timeoutError: () => {
            stop.abort();
            return new Error("Tab preview timed out.");
          },
        },
      )
        .catch(() => null)
        .then((data) =>
          this.send({ type: "cdp.result", requestId: message.requestId, result: { data } }),
        );
    }
    if (message.command.method === browserHostMethods.cancelScriptCommand)
      return this.cancelScriptCommand(message);
    // An open, and a wake that waits for its page (V3), are cancellable without an attachment.
    if (
      !message.replyBudget ||
      (!message.scriptAttachmentId &&
        message.command.method !== browserHostMethods.openTab &&
        message.command.method !== browserHostMethods.resumeTab)
    )
      return this.enqueueCommand(message);
    if (
      this.scriptCommands.has(message.requestId) ||
      this.scriptCommands.size >= this.maxPendingCommands
    )
      return this.send({
        type: "cdp.error",
        requestId: message.requestId,
        error: new BrowserRuntimeError(
          "conflict",
          "The browser command queue is full or the request ID is already active.",
          { unsent: true },
        ).toProtocolError(),
      });
    this.scriptCommands.set(message.requestId, { message, started: false });
    return this.enqueueCommand(message).finally(() =>
      this.scriptCommands.delete(message.requestId),
    );
  }

  private async cancelScriptCommand(
    message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
  ): Promise<void> {
    const requestId = message.command.parameters?.requestId;
    const command = typeof requestId === "string" ? this.scriptCommands.get(requestId) : undefined;
    if (
      !command ||
      command.message.scriptAttachmentId !== message.scriptAttachmentId ||
      this.cancelledScriptCommands.has(command.message)
    )
      return;
    if (command.started) {
      // Z2: recorded the moment it arrives, whatever the command is doing: a step that has not
      // wired its own cancel yet sees it before it starts, and nothing new starts after it.
      command.cancelled = true;
      command.cancel?.();
      const stopNavigation = command.stopNavigation;
      delete command.stopNavigation;
      // The page lane still holds this navigation. Its original result settles independently.
      void stopNavigation?.().catch(() => undefined);
      return;
    }
    // A physical release is cleanup for an earlier command and has its own reservation.
    if (isInputRelease(command.message)) return;
    this.cancelledScriptCommands.add(command.message);
    for (const lane of this.lanes.values()) lane.cancel((entry) => entry === command.message);
    // Input-lane refusals and general queue cancellation use the same terminal acknowledgement.
    await this.send({
      type: "cdp.error",
      requestId: command.message.requestId,
      error: new BrowserRuntimeError(
        "conflict",
        "The browser command was cancelled before dispatch.",
        {
          reason: "browser-command-cancelled",
          unsent: true,
        },
      ).toProtocolError(),
    });
  }

  private enqueueCommand(message: BrowserClientMessage): Promise<void> {
    if (message.type === "session.state") {
      this.sessionState?.(message);
      return Promise.resolve();
    }
    if (message.type === "tabs.resync") {
      if (!this.closed && !this.ledger.closing) this.tabPublisher.reset();
      return this.drainTabs();
    }
    if (message.type === "session.saved") {
      this.savedTabs.apply(message.stream);
      return Promise.resolve();
    }

    if (message.type === "autofill.fill") return this.fillPersonOffer(message);
    if (message.type === "passwordSave.answer") return this.answerPersonSave(message);
    if (message.type === "input.cancel" && message.producerId) {
      if (message.ended) {
        this.viewerLeftSave(message.producerId);
        this.ledger.releaseViewportHolder(message.producerId);
      } else if (message.releaseViewport && message.surfaceId) {
        this.ledger.releaseViewportHolder(message.producerId, message.surfaceId);
      }
    }
    if (
      (message.type === "navigation.go" || message.type === "cdp.command") &&
      message.navigationId !== undefined &&
      this.claims.navigationAttributionVersion !== 1
    )
      return this.enqueueFailure(
        new BrowserRuntimeError("forbidden", "Browser navigation attribution was not negotiated."),
      );
    const extension =
      editingMessageKinds.has(message.type) ||
      (message.type === "input.key" &&
        (message.modifiers.includes("primary") ||
          message.location !== undefined ||
          message.repeat !== undefined)) ||
      ((message.type === "input.pointer" || message.type === "input.wheel") &&
        Boolean(message.modifiers?.includes("primary")));
    if (!this.editing && extension)
      return this.enqueueFailure(
        new BrowserRuntimeError("forbidden", "Browser editing was not negotiated."),
      );
    if (
      !this.clipboard &&
      (message.type === "clipboard.copy" ||
        message.type === "clipboard.cut" ||
        message.type === "clipboard.paste-data" ||
        message.type === "clipboard.part")
    ) {
      return this.refuseClipboard(message).then(() =>
        this.enqueueFailure(
          new BrowserRuntimeError("forbidden", "The engine clipboard was not negotiated."),
        ),
      );
    }
    if (this.editing && message.type === "clipboard.part") {
      this.clipboardParts.part(message);
      return Promise.resolve();
    }
    if (
      this.editing &&
      message.type === "clipboard.paste-data" &&
      !this.clipboardParts.stage(message)
    )
      return Promise.resolve();
    if (message.type === "cursor.reset") {
      if (message.producerId)
        this.cursorHints.get(message.surfaceId)?.hints.invalidate(message.producerId);
      return Promise.resolve();
    }
    if (message.type.startsWith("input.")) {
      this.clipboardWrites?.invalidateOther(inputProducer(message));
      for (const entry of this.cursorHints.values())
        entry.hints.invalidateOther(inputProducer(message));
    }
    if (message.type === "input.cancel") {
      this.clipboardWrites?.invalidate(message.producerId);
      for (const entry of this.cursorHints.values()) entry.hints.invalidate(message.producerId);
    }
    if (message.type === "cdp.command") {
      this.clipboard?.invalidate();
      this.clipboardWrites?.invalidate();
      for (const entry of this.cursorHints.values()) entry.hints.invalidate();
      // An agent's command ends the person's key bracket: what it does to the page is not theirs.
      for (const { observer } of this.observers.values())
        if (observer.inputOpen) void observer.settleInput();
    }

    if (
      message.type === "surface.activate" ||
      message.type === "stream.subscribe" ||
      message.type === "stream.unsubscribe" ||
      message.type === "media.start" ||
      message.type === "media.stop"
    ) {
      // Selecting or retaining a page cannot wait behind the input that opened
      // its dialog. Selection cancels the departing producer's pending work;
      // input admitted earlier already names its original surface.
      const dispatched = this.run(message, this.pageOf(message));
      if (message.type !== "stream.unsubscribe" || !message.surfaceId) return dispatched;
      // The immediately following preview can arrive in the same socket read, before
      // dispatch has finished removing the viewer. Only that page needs to wait.
      const id = message.surfaceId;
      this.viewerReleases.set(id, dispatched);
      return dispatched.finally(() => {
        if (this.viewerReleases.get(id) === dispatched) this.viewerReleases.delete(id);
      });
    }
    if (
      message.type === "cdp.command" &&
      Object.values(browserHostMethods).some((method) => method === message.command.method)
    )
      return this.run(message);
    if (message.type === "cdp.command" && message.command.method === "Target.detachFromTarget") {
      return this.detachAgent(message);
    }

    if (message.type === "dialog.respond" || isDialogAnswer(message)) {
      // An open dialog stops its page from answering anything else, a size
      // write or a click included; an answer never waits behind what it frees.
      return this.run(message);
    }
    // Closing a tab never waits behind a size write, input or navigation on
    // its lane: a tab that cannot answer them would otherwise refuse to close.
    if (
      message.type === "cdp.command" &&
      message.command.method === "Target.closeTarget" &&
      this.pageOf(message)
    )
      return this.run(message, this.pageOf(message));
    if (message.type === "surface.close") return this.run(message, message.surfaceId);
    if (
      message.type === "navigation.stop" ||
      (message.type === "cdp.command" && message.command.method === "Page.stopLoading")
    )
      return this.run(message, this.pageOf(message));
    if (message.type === "input.cancel") return this.cancelProducer(message);
    if (message.type === "viewport.follow" || message.type === "viewport.set")
      return this.writeViewport(message);
    const surfaceId = this.pageOf(message);
    // Resolve implicit targets now: a later activation cannot retarget admitted work.
    if (surfaceId && (!isCdpRequest(message) || isOrderedAgentMutation(message))) {
      const reservation = this.reservation(message, surfaceId);
      const release = isInputRelease(message);
      const cleanup = release && reservation !== null && this.cleanupReservations.has(reservation);
      if (release && !cleanup)
        return isCdpRequest(message)
          ? this.send({ type: "cdp.result", requestId: message.requestId, result: {} })
          : Promise.resolve();
      if (
        this.ledger.dialogOpen(surfaceId) &&
        !cleanup &&
        (message.type.startsWith("input.") ||
          message.type === "clipboard.paste" ||
          message.type.startsWith("navigation."))
      )
        return this.refuseInput(message, "browser-input-dialog");
      const producer = inputProducer(message);
      if (
        message.inputGeneration !== undefined &&
        message.inputGeneration <= (this.canceledGenerations.get(producer) ?? -1) &&
        !cleanup
      )
        return this.refuseInput(message, "browser-input-canceled");
      // A distinct physical press reserves exactly one release outside ordinary capacity. Every
      // key and button of every viewer held at once stays far below this; only a page that took
      // none of them fills it.
      if (reservation && !release && !this.cleanupReservations.has(reservation)) {
        if (this.cleanupReservations.size >= maxCleanupReservations)
          return this.refuseInput(message, "browser-input-overload");
        this.cleanupReservations.add(reservation);
      }
      const resumeCursor =
        message.type === "input.wheel" || message.type === "input.key"
          ? this.cursorHints.get(surfaceId)?.hints.pause()
          : undefined;
      const dispatched = this.inputLane(surfaceId)
        .enqueue(message, cleanup)
        .finally(() => {
          resumeCursor?.();
          if (release && reservation) this.cleanupReservations.delete(reservation);
        });
      // Finish the lane and release reservation before waiting for a late agent reply.
      return isCdpRequest(message)
        ? dispatched.then(() => this.departedInputReplies.get(message))
        : dispatched;
    }
    const queue = isCdpRequest(message) ? this.agentCommands : this.viewerCommands;
    if (queue.pending >= this.maxPendingCommands && isCdpRequest(message) && message.replyBudget)
      return this.send({
        type: "cdp.error",
        requestId: message.requestId,
        error: new BrowserRuntimeError("conflict", "The browser command queue is full.", {
          unsent: true,
        }).toProtocolError(),
      });
    return this.enqueueOperation(queue, () => ({ done: this.run(message, surfaceId), surfaceId }));
  }

  private async detachAgent(
    message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
  ): Promise<void> {
    const request = this.scriptCommands.get(message.requestId);
    if (request?.message === message) request.started = true;
    const producer = inputProducer(message);
    const cleanups = this.cancelProducerOperations({ type: "input.cancel", producerId: producer });
    const completed = Promise.all(cleanups.map(({ done }) => done));
    if (message.scriptAttachmentId) await completed;
    else
      await Promise.all(cleanups.map(({ surfaceId, done }) => this.untilDialog(surfaceId, done)));
    const holdsInput = () =>
      [...this.gestures.values()].some(
        (gesture) =>
          gesture.owner === producer &&
          !gesture.ended &&
          [...gesture.buttons].some((button) => !gesture.releasing.has(button)),
      ) || [...this.keyOwners.values()].includes(producer);
    if (holdsInput()) {
      if (!message.scriptAttachmentId) {
        // Finish a legacy detach after dialog-held input releases.
        void completed
          .then(async () => {
            if (!holdsInput())
              await this.cdpRouter.send(this.claims.sessionId, {
                method: message.command.method,
                parameters: message.command.parameters ?? {},
                ...(message.command.sessionId === undefined
                  ? {}
                  : { sessionId: message.command.sessionId }),
              });
          })
          .catch(() => undefined);
      }
      await this.send({
        type: "cdp.error",
        requestId: message.requestId,
        // The detach itself was not done: the session stays attached.
        error: new BrowserRuntimeError(
          "conflict",
          "Browser input cleanup failed; the CDP session remains attached.",
          { unsent: true },
        ).toProtocolError(),
      });
      return;
    }
    for (const gesture of this.gestures.values()) {
      if (gesture.owner === producer && !gesture.ended) {
        gesture.ended = true;
        this.gestures.delete(gesture.surfaceId);
      }
    }
    await this.run(message);
  }

  private inputLane(surfaceId: BrowserSurfaceId): BrowserInputLane {
    let lane = this.lanes.get(surfaceId);
    if (!lane) {
      lane = new BrowserInputLane(
        inputLaneCapacity,
        (message) => {
          // A person's keys share one bracket in the page (`PageEditingObserver.input`); anything
          // else on this lane reaches the page only once that bracket is closed.
          const observer =
            message.type === "input.key" ? undefined : this.observers.get(surfaceId)?.observer;
          return observer?.inputOpen
            ? observer.settleInput().then(() => this.run(message, surfaceId))
            : this.run(message, surfaceId);
        },
        (message, reason) => this.refuseInput(message, reason),
        surfaceId,
        () => this.releaseIdleLane(surfaceId),
      );
      this.lanes.set(surfaceId, lane);
      this.laneGeometries.set(
        surfaceId,
        this.ledger.binding(surfaceId)?.surface.geometryRevision ?? 0,
      );
    }
    return lane;
  }

  private releaseIdleLane(surfaceId: BrowserSurfaceId): void {
    clearTimeout(this.laneIdleTimers.get(surfaceId));
    if (this.closed) return;
    // The burst of keys is over: its bracket closes now, off the path of any key.
    const observer = this.observers.get(surfaceId)?.observer;
    if (observer?.inputOpen) void observer.settleInput();
    // Preserve the wheel transaction's anchor during its 200 ms quiet period.
    const timer = setTimeout(() => {
      this.laneIdleTimers.delete(surfaceId);
      const lane = this.lanes.get(surfaceId);
      if (
        !lane ||
        lane.contains(() => true) ||
        this.gestures.has(surfaceId) ||
        this.keyOwners.has(surfaceId)
      )
        return;
      this.lanes.delete(surfaceId);
      this.laneGeometries.delete(surfaceId);
    }, 200);
    timer.unref();
    this.laneIdleTimers.set(surfaceId, timer);
  }

  private reservation(message: BrowserClientMessage, surfaceId: BrowserSurfaceId): string | null {
    if (message.type === "cdp.command") {
      const p = message.command.parameters;
      if (
        message.command.method === "Input.dispatchMouseEvent" &&
        (p?.type === "mousePressed" || p?.type === "mouseReleased") &&
        typeof p.button === "string"
      )
        return JSON.stringify([
          surfaceId,
          inputProducer(message),
          message.inputGeneration ?? 0,
          p.button,
        ]);
      if (
        message.command.method === "Input.dispatchKeyEvent" &&
        (p?.type === "keyDown" || p?.type === "rawKeyDown" || p?.type === "keyUp") &&
        typeof p.code === "string"
      )
        return JSON.stringify([
          surfaceId,
          inputProducer(message),
          message.inputGeneration ?? 0,
          p.code,
        ]);
      return null;
    }
    if (message.type !== "input.pointer" && message.type !== "input.key") return null;
    if (
      message.type === "input.pointer" &&
      (message.action === "move" || message.action === "leave")
    )
      return null;
    return JSON.stringify([
      surfaceId,
      inputProducer(message),
      message.inputGeneration ?? 0,
      message.type === "input.pointer" ? message.button : message.code,
    ]);
  }

  private clipboardResult(
    message: object,
    result: Extract<BrowserRuntimeServerMessage, { type: "clipboard.result" }>,
  ): Promise<void> {
    if (this.clipboardTerminals.has(message)) return Promise.resolve();
    this.clipboardTerminals.add(message);
    return this.send(result);
  }

  private beginPageClipboard(
    active: { readonly page: BrowserPage; readonly surface: { readonly id: BrowserSurfaceId } },
    consumerToken: string,
    owner: string,
  ): Promise<void> | undefined {
    return this.clipboard?.begin(
      active.page,
      (items) =>
        publishClipboardItems(pageClipboardWrite(active.surface.id, consumerToken), items, (m) =>
          this.send(m),
        ),
      owner,
    );
  }

  private refuseClipboard(
    message: BrowserClientMessage,
    outcome: "refused" | "stale" = "refused",
  ): Promise<void> {
    if (
      message.type !== "clipboard.copy" &&
      message.type !== "clipboard.cut" &&
      message.type !== "clipboard.paste-data"
    )
      return Promise.resolve();
    if (message.type === "clipboard.paste-data") this.clipboardParts.discard(message);
    return this.clipboardResult(message, {
      type: "clipboard.result",
      surfaceId: message.surfaceId,
      operationId: message.operationId,
      outcome,
      ...(message.consumerToken ? { consumerToken: message.consumerToken } : {}),
    });
  }

  private async refuseInput(message: BrowserClientMessage, reason: string): Promise<void> {
    if (!isInputRelease(message)) {
      const surfaceId = this.pageOf(message);
      const reservation = surfaceId ? this.reservation(message, surfaceId) : null;
      const held =
        surfaceId &&
        (this.liveGesture(surfaceId)?.owner === inputProducer(message) ||
          this.keyOwners.get(surfaceId) === inputProducer(message));
      const pending =
        surfaceId &&
        this.lanes
          .get(surfaceId)
          ?.contains((entry) => this.reservation(entry, surfaceId) === reservation);
      if (reservation && !held && !pending) this.cleanupReservations.delete(reservation);
    }
    await this.refuseClipboard(message);
    if (this.cancelledScriptCommands.has(message)) return;
    // The lane refused it before it ran (overload, or cancelled while pending).
    const error = new BrowserRuntimeError(
      "conflict",
      "Browser input was not applied. Try the action again.",
      { reason, unsent: true },
    );
    if (isCdpRequest(message)) {
      await this.send({
        type: "cdp.error",
        requestId: message.requestId,
        error: error.toProtocolError(),
      });
    } else
      await this.send({
        type: "browser.error",
        error: error.toProtocolError(),
        ...(message.producerId ? { producerId: message.producerId } : {}),
        ...(message.inputSequence === undefined ? {} : { inputSequence: message.inputSequence }),
        ...(message.inputSequenceStart === undefined
          ? {}
          : { inputSequenceStart: message.inputSequenceStart }),
        ...(message.inputGeneration === undefined
          ? {}
          : { inputGeneration: message.inputGeneration }),
      });
  }

  private async cancelProducer(
    message: Extract<BrowserClientMessage, { type: "input.cancel" }>,
  ): Promise<void> {
    await Promise.all(this.cancelProducerOperations(message).map(({ done }) => done));
  }

  private cancelProducerOperations(
    message: Extract<BrowserClientMessage, { type: "input.cancel" }>,
  ): { surfaceId: BrowserSurfaceId; done: Promise<void> }[] {
    const producer = inputProducer(message);
    this.clipboardParts.cancel(message.producerId);
    this.canceledGenerations.set(producer, message.inputGeneration ?? 0);
    if (this.canceledGenerations.size > 256)
      this.canceledGenerations.delete(this.canceledGenerations.keys().next().value!);
    // The pointer of a viewer that is gone leaves the page, before anything sent after this. One that
    // only pointed may have no lane by now. An agent's stays: each of its programs lets go of the
    // page at its end, and the next goes on in the menu it opened.
    const left = producerLeft(message);
    const pointedAt = new Set<BrowserSurfaceId>();
    if (left)
      for (const [surfaceId, { owner }] of this.hoverOwners)
        if (owner === producer) {
          pointedAt.add(surfaceId);
          this.inputLane(surfaceId);
        }
    return [...this.lanes].flatMap(([surfaceId, lane]) => {
      if (message.surfaceId && message.surfaceId !== surfaceId) return [];
      const concerned =
        pointedAt.has(surfaceId) ||
        lane.contains((entry) => inputProducer(entry) === producer) ||
        this.liveGesture(surfaceId)?.owner === producer ||
        this.keyOwners.get(surfaceId) === producer;
      // A blur releases held keys without dropping a read-only copy already queued behind them.
      lane.cancel(
        (entry) => inputProducer(entry) === producer && (left || entry.type !== "clipboard.copy"),
      );
      return concerned ? [{ surfaceId, done: lane.enqueue(message, true) }] : [];
    });
  }

  private enqueueFailure(error: BrowserRuntimeError): Promise<void> {
    return this.sendError(error);
  }

  private async writeViewport(
    message: Extract<BrowserClientMessage, { type: "viewport.follow" | "viewport.set" }>,
  ): Promise<void> {
    const { surfaceId, width, height, mobile } = message;
    const size = { width, height, ...(mobile ? { mobile } : {}) };
    const holder = message.producerId ?? null;
    const release = () => this.prepareResize(surfaceId);
    try {
      if (message.type === "viewport.follow")
        await this.ledger.followViewport(surfaceId, holder, size, release);
      else await this.ledger.claimViewport(surfaceId, holder, size, release);
    } catch (error) {
      if (isBrowserPlacementRetry(error)) return;
      const failure = normalizeControllerError(error);
      if (failure.code === "not_found" || !this.ledger.binding(surfaceId)) return;
      await this.send({
        type: "browser.error",
        error: failure.toProtocolError(),
        ...(message.producerId ? { producerId: message.producerId } : {}),
        ...(message.inputSequence === undefined ? {} : { inputSequence: message.inputSequence }),
      });
    }
  }

  /**
   * Runs operations one at a time. A page under a JavaScript dialog answers
   * nothing until the dialog closes, so an operation waiting on that page lets
   * the next one start once the dialog opens: what it sent already reached the
   * page in order, and it still counts against the queue until it finishes.
   */
  private enqueueOperation(queue: CommandQueue, start: () => QueuedOperation): Promise<void> {
    if (queue.pending >= this.maxPendingCommands) return this.reportQueueOverflow(queue);
    queue.pending += 1;
    const started = queue.tail.then(start);
    queue.tail = started
      .then(({ done, surfaceId }) => this.untilDialog(surfaceId, done))
      .catch(() => undefined);
    const operation = started.then(({ done }) => done);
    void operation
      .catch(() => undefined)
      .finally(() => {
        queue.pending -= 1;
        if (queue.pending < this.maxPendingCommands) queue.overflowReported = false;
      });
    return operation;
  }

  /**
   * Dispatches one message and reports its failure to whoever sent it. A
   * person's command to a page that is closing or closed has nothing to tell
   * them: a view reports its size for a tab it just closed, and a click held
   * under a dialog fails as they close its tab.
   */
  private async run(
    message: BrowserClientMessage,
    surfaceId: BrowserSurfaceId | null = null,
  ): Promise<void> {
    if (this.cancelledScriptCommands.has(message)) return;
    const command = isCdpRequest(message) ? this.scriptCommands.get(message.requestId) : undefined;
    if (command?.message === message) command.started = true;
    try {
      const target = surfaceId ?? this.pageOf(message);
      const lifecycle =
        message.type === "surface.close" ||
        (message.type === "cdp.command" && message.command.method === "Target.closeTarget");
      // V7: a viewer subscribing while a tab wakes waits for its wake before claiming the lease
      // (both before page creation and mid-wake while it navigates from about:blank).
      if (target && message.type === "stream.subscribe")
        await this.ledger.waking(target)?.catch(() => {});
      // Z2: a cancel that came while the command waited for its tab ends it before it is sent.
      if (target && !lifecycle)
        await this.ledger.use(target, () => {
          if (command?.message === message && command.cancelled) throw commandCancelled();
          return this.dispatch(message, surfaceId);
        });
      else await this.dispatch(message, surfaceId);
    } catch (error) {
      // A normal form submission can replace the document before its keyUp answers.
      // Keep that outcome in the lane diagnostics without asking the viewer to act.
      if (error instanceof InputDocumentLeft) throw error;
      await this.refuseClipboard(message);
      const normalized = normalizeControllerError(error, isCdpRequest(message));
      if (isCdpRequest(message) && message.replyBudget && normalized.code === "internal")
        console.error("browser.script.runtime.failed", error);
      const reservation = surfaceId ? this.reservation(message, surfaceId) : null;
      if (
        reservation &&
        !isInputRelease(message) &&
        surfaceId &&
        !this.ownsHeldPress(surfaceId, message) &&
        !this.lanes
          .get(surfaceId)
          ?.contains(
            (entry) => entry !== message && this.reservation(entry, surfaceId) === reservation,
          )
      )
        this.cleanupReservations.delete(reservation);
      if (process.env.OPENSTEER_BROWSER_DIAGNOSTICS === "1")
        console.info(
          JSON.stringify({
            browserInputFailure: true,
            type: message.type,
            method: message.type === "cdp.command" ? message.command.method : undefined,
            producer: inputProducer(message),
            reason: normalized.toProtocolError().reason,
            code: normalized.toProtocolError().code,
          }),
        );
      if (isCdpRequest(message)) {
        // A7: before the command was sent toward the page nothing happened, and a refusal Chromium
        // itself answered is one too; anything else may have come after its effect.
        const unsent =
          normalized.unsent ||
          !this.forwarded.has(message) ||
          normalized.reason === "browser-cdp-protocol-error";
        await this.send({
          error: Object.assign(
            normalized.toProtocolError(),
            unsent ? { unsent: true as const } : {},
          ),
          requestId: message.requestId,
          type: "cdp.error",
        });
        return;
      }
      const closingTarget = surfaceId ?? this.pageOf(message);
      if (
        closingTarget &&
        (this.closingSurfaces.has(closingTarget) || !this.ledger.binding(closingTarget))
      ) {
        return;
      }
      await this.send({
        type: "browser.error",
        error: normalized.toProtocolError(),
        ...(message.producerId ? { producerId: message.producerId } : {}),
        ...(message.inputSequence === undefined ? {} : { inputSequence: message.inputSequence }),
        ...(message.inputSequenceStart === undefined
          ? {}
          : { inputSequenceStart: message.inputSequenceStart }),
      });
    }
  }

  /** The page a message sends its command to, when it sends one. */
  private pageOf(message: BrowserClientMessage): BrowserSurfaceId | null {
    switch (message.type) {
      case "cdp.command": {
        const closing = [
          "Target.closeTarget",
          "Target.attachToTarget",
          "Target.getTargetInfo",
          "Target.activateTarget",
        ].includes(message.command.method)
          ? message.command.parameters?.targetId
          : null;
        if (typeof closing === "string") return this.ledger.surfaceIdForTarget(closing) ?? null;
        const sessionId = message.command.sessionId;
        const targetId =
          sessionId === undefined
            ? null
            : this.cdpRouter.attachedTargetId(
                this.claims.sessionId,
                sessionId,
                message.scriptAttachmentId,
              );
        return targetId ? (this.ledger.surfaceIdForTarget(targetId) ?? null) : null;
      }
      case "surface.activate":
      case "surface.close":
      case "stream.subscribe":
      case "stream.unsubscribe":
      case "media.start":
      case "media.stop":
      case "dialog.respond":
        return message.surfaceId ?? this.ledger.active()?.surface.id ?? null;
      case "input.command":
      case "input.compose":
      case "input.text":
      case "clipboard.copy":
      case "clipboard.cut":
      case "clipboard.paste-data":
      case "clipboard.paste":
      case "input.key":
        return message.targeted ? message.surfaceId : (this.ledger.active()?.surface.id ?? null);
      case "input.pointer":
      case "input.wheel":
        return message.surfaceId;
      case "navigation.back":
      case "navigation.forward":
      case "navigation.goToHistory":
      case "navigation.go":
      case "navigation.reload":
      case "navigation.stop":
        return message.surfaceId ?? this.ledger.active()?.surface.id ?? null;
      default:
        return null;
    }
  }

  /**
   * Waits for `operation` until it settles or the page shows a JavaScript
   * dialog, whichever comes first.
   */
  private async untilDialog(
    surfaceId: BrowserSurfaceId | null,
    operation: Promise<unknown>,
  ): Promise<void> {
    if (!surfaceId) {
      await operation;
      return;
    }
    let stop: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => {
      if (this.ledger.dialogOpen(surfaceId)) {
        resolve();
        return;
      }
      const unsubscribe = this.ledger.subscribe((event) => {
        if (
          event.type === "dialog" &&
          event.surfaceId === surfaceId &&
          this.ledger.dialogOpen(surfaceId)
        ) {
          resolve();
        }
      });
      stop = () => {
        unsubscribe();
      };
    });
    try {
      await Promise.race([operation, opened]);
    } finally {
      stop();
    }
  }

  private reportQueueOverflow(queue: CommandQueue): Promise<void> {
    if (queue.overflowReported) return Promise.resolve();
    queue.overflowReported = true;
    return this.sendError(
      new BrowserRuntimeError("conflict", "The browser command queue is full.", {
        retryable: true,
      }),
    );
  }

  private dispatch(
    message: BrowserClientMessage,
    admittedSurface: BrowserSurfaceId | null,
  ): Promise<void> {
    const mutatesInventory =
      message.type === "surface.open" ||
      message.type === "surface.close" ||
      (message.type === "cdp.command" &&
        [
          "Target.createTarget",
          "Target.closeTarget",
          browserHostMethods.closeTab,
          browserHostMethods.openTab,
        ].includes(message.command.method));
    return mutatesInventory
      ? this.inventoryLock.run(() => this.dispatchUnlocked(message, admittedSurface))
      : this.dispatchUnlocked(message, admittedSurface);
  }

  private async dispatchUnlocked(
    message: BrowserClientMessage,
    admittedSurface: BrowserSurfaceId | null,
  ): Promise<void> {
    const keepPage =
      admittedSurface &&
      ((message.type === "input.pointer" &&
        (message.action === "move" || message.action === "leave")) ||
        (message.type === "input.key" && message.action === "up"))
        ? this.ledger.binding(admittedSurface)?.page
        : undefined;
    await this.clipboard?.finish(keepPage ? inputProducer(message) : undefined, keepPage);
    if (admittedSurface) {
      const owner = this.menuConsumers.get(admittedSurface);
      if (owner && !preservesMenuConsumer(message, owner))
        this.menuConsumers.delete(admittedSurface);
    }
    if (this.editing)
      this.editingCounters[message.type] = (this.editingCounters[message.type] ?? 0) + 1;
    if (message.type === "input.cancel") {
      this.clipboardParts.cancel(message.producerId);
      if (admittedSurface) {
        await this.releaseSurface(admittedSurface, inputProducer(message), message.inputGeneration);
        if (producerLeft(message)) await this.leavePointer(admittedSurface, inputProducer(message));
      }
      return;
    }
    if (message.type === "input.pointer" && message.action === "leave") {
      await this.leavePointer(message.surfaceId, inputProducer(message));
      return;
    }
    if (
      admittedSurface &&
      (message.type.startsWith("input.") ||
        message.type.startsWith("clipboard.") ||
        (message.type === "cdp.command" && message.command.method.startsWith("Input.")))
    ) {
      await this.admitOwner(admittedSurface, message);
    }
    if (
      message.type === "input.pointer" ||
      message.type === "input.wheel" ||
      message.type === "input.key"
    )
      this.ledger.recordLegacyPersonActivity(message.targeted === true);
    if (
      this.ledger.sealed &&
      (message.type === "surface.open" ||
        message.type === "surface.close" ||
        (message.type === "cdp.command" &&
          [
            "Target.createTarget",
            "Target.closeTarget",
            browserHostMethods.closeTab,
            browserHostMethods.openTab,
          ].includes(message.command.method)))
    )
      throw new BrowserRuntimeError("conflict", "The browser session is closing.", {
        reason: browserTabOpenClosedReason,
      });
    if (
      message.type === "cdp.command" &&
      Object.values(browserHostMethods).some((method) => method === message.command.method)
    ) {
      await this.dispatchHostRead(message);
      return;
    }
    if (
      message.type === "cdp.command" &&
      message.command.method === "Target.closeTarget" &&
      typeof message.command.parameters?.targetId === "string"
    ) {
      if (message.scriptAttachmentId)
        this.cdpRouter.assertScriptTarget(
          this.claims.sessionId,
          message.scriptAttachmentId,
          message.command.parameters.targetId,
        );
      const id = this.ledger.surfaceIdForTarget(message.command.parameters.targetId);
      if (id) {
        await this.ledger.closeSurface(id, "agent-closed");
        await this.drainTabs();
        await this.send({
          type: "cdp.result",
          requestId: message.requestId,
          result: { success: true },
        });
        return;
      }
    }
    if (message.type === "cdp.command" && message.command.method === stageFileMethod) {
      if (message.command.sessionId !== undefined) {
        throw new BrowserRuntimeError(
          "bad_message",
          `${stageFileMethod} belongs to the Browser Session, not to one page.`,
        );
      }
      await this.send({
        requestId: message.requestId,
        result: await this.files.stage(message.command.parameters),
        type: "cdp.result",
      });
      return;
    }
    if (message.type === "cdp.command" && message.command.method === "Opensteer.fillCard") {
      const params = z
        .strictObject({ cardRef: CardRefSchema, field: CardFieldSchema })
        .safeParse(message.command.parameters);
      const targetId =
        message.command.sessionId === undefined
          ? null
          : this.cdpRouter.attachedTargetId(
              this.claims.sessionId,
              message.command.sessionId,
              message.scriptAttachmentId,
            );
      if (!params.success || !targetId || this.#onHiddenPage(message, targetId))
        throw new BrowserRuntimeError(
          "bad_message",
          "fillCard requires a card reference, field and attached page session.",
        );
      if (this.claims.access !== "read-write")
        throw new BrowserRuntimeError("forbidden", "Filling a card requires read-write access.");
      this.ledger.recordAgentCommand(targetId);
      const surface = this.ledger.surfaceIdForTarget(targetId);
      if (surface) this.ledger.recordAgentInput(surface, true);
      const status = await this.signIns.fillCard({
        ...params.data,
        targetId,
        sessionId: this.claims.sessionId,
      });
      await this.send({ type: "cdp.result", requestId: message.requestId, result: { status } });
      return;
    }
    if (message.type === "cdp.command" && message.command.method === "Opensteer.fillLogin") {
      const params = z
        .strictObject({ loginRef: LoginRefSchema, field: LoginFieldSchema })
        .safeParse(message.command.parameters);
      const targetId =
        message.command.sessionId === undefined
          ? null
          : this.cdpRouter.attachedTargetId(
              this.claims.sessionId,
              message.command.sessionId,
              message.scriptAttachmentId,
            );
      if (!params.success || !targetId || this.#onHiddenPage(message, targetId)) {
        throw new BrowserRuntimeError(
          "bad_message",
          "fillLogin requires valid parameters and an attached page session.",
        );
      }
      if (this.claims.access !== "read-write") {
        throw new BrowserRuntimeError("forbidden", "Filling a login requires read-write access.");
      }
      this.ledger.recordAgentCommand(targetId);
      const surface = this.ledger.surfaceIdForTarget(targetId);
      if (surface) this.ledger.recordAgentInput(surface, true);
      const status = await this.signIns.fill({
        ...params.data,
        targetId,
        sessionId: this.claims.sessionId,
      });
      await this.send({ type: "cdp.result", requestId: message.requestId, result: { status } });
      return;
    }
    if (message.type === "cdp.command") {
      await this.dispatchAgentCommand(message);
      return;
    }
    if (message.type === "media.start") {
      const existing = this.mediaStreams.get(message.stream);
      if (existing) {
        if (
          !existing.closed &&
          existing.surfaceId === message.surfaceId &&
          (message.minGeneration === undefined ||
            message.minGeneration <= existing.sessionGeneration)
        ) {
          existing.updateBudget({
            maxLongSide: message.maxLongSide,
            maxBitrateBps: message.maxBitrateBps,
            maxFps: message.maxFps,
          });
          return;
        }
        // Closed, reused for a different surface, or restarted with a higher generation: replace cleanly.
        this.mediaStreams.delete(message.stream);
        this.syncRemoteEditing(existing.surfaceId);
        await existing.close();
      }
      // Also prevent double-capturing the same surface under an orphaned older handle.
      for (const [oldHandle, oldStream] of Array.from(this.mediaStreams.entries())) {
        if (oldStream.surfaceId === message.surfaceId) {
          this.mediaStreams.delete(oldHandle);
          await oldStream.close();
        }
      }
      if (!this.ledger.binding(message.surfaceId)) {
        throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
      }
      const stream = new TabStream({
        stream: message.stream,
        surfaceId: message.surfaceId,
        readBinding: () => this.ledger.binding(message.surfaceId) ?? null,
        readViewport: () => this.ledger.viewportOf(message.surfaceId),
        subscribeLedger: (listener) => this.ledger.subscribe(listener),
        dialogOpen: () => this.ledger.dialogOpen(message.surfaceId),
        onPageScale: (scale) => this.ledger.recordPageScale(message.surfaceId, scale),
        onClosed: () => {
          if (this.mediaStreams.get(message.stream) === stream) {
            this.mediaStreams.delete(message.stream);
            this.syncRemoteEditing(message.surfaceId);
          }
        },
        ...(message.minGeneration !== undefined ? { minGeneration: message.minGeneration } : {}),
        ...(this.mediaSink ? { sink: this.mediaSink } : {}),
        ...(this.onStreamDiagnostic ? { onDiagnostic: this.onStreamDiagnostic } : {}),
      });
      this.mediaStreams.set(message.stream, stream);
      this.syncRemoteEditing(message.surfaceId);
      stream.start({
        maxLongSide: message.maxLongSide,
        maxBitrateBps: message.maxBitrateBps,
        maxFps: message.maxFps,
      });
      return;
    }
    if (message.type === "media.stop") {
      const existing = this.mediaStreams.get(message.stream);
      if (existing) {
        this.mediaStreams.delete(message.stream);
        this.syncRemoteEditing(existing.surfaceId);
        await existing.close();
      }
      return;
    }
    if (message.type === "stream.subscribe" || message.type === "stream.unsubscribe") {
      if (message.surfaceId) {
        const surfaceId = message.surfaceId;
        this.ledger.touch(surfaceId);
        const followed = this.viewerSubscriptions.get(surfaceId);
        if (message.type === "stream.unsubscribe") {
          this.viewerSubscriptions.delete(surfaceId);
          followed?.close();
          this.syncRemoteEditing(surfaceId);
          return;
        }
        if (!this.ledger.binding(surfaceId))
          throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
        if (followed) {
          // A viewer that subscribes again starts from the page's dialog as it is now.
          await this.send({
            type: "browser.dialog.changed",
            surfaceId,
            dialog: followed.current(),
          });
          return;
        }
        const dialogs = new DialogFollower(this.ledger, surfaceId, (dialog) => {
          void this.send({ type: "browser.dialog.changed", surfaceId, dialog }).catch(
            () => undefined,
          );
        });
        this.viewerSubscriptions.set(surfaceId, dialogs);
        this.syncRemoteEditing(surfaceId);
        dialogs.start();
      }
      // The Host follows pages by name (`#reconcileStreaming`); a subscription that names none
      // follows nothing, and protects nothing from sleep.
      return;
    }
    if (message.type === "surface.activate") {
      this.releaseDepartingInput(message, message.surfaceId);
      this.ledger.touch(message.surfaceId, true);
      await this.ledger.activate(message.surfaceId);
      return;
    }
    if (message.type === "surface.close") {
      if (this.ledger.snapshot().length <= 1) {
        throw new BrowserRuntimeError("conflict", "The final browser surface cannot be closed.");
      }
      this.closingSurfaces.add(message.surfaceId);
      try {
        await this.ledger.closeSurface(message.surfaceId, "person-closed");
      } finally {
        this.closingSurfaces.delete(message.surfaceId);
      }
      return;
    }
    if (message.type === "state.import") {
      await this.importSiteState(message);
      return;
    }
    if (message.type === "state.export") {
      await this.exportSiteState(message);
      return;
    }
    if (message.type === "state.storage") {
      await this.carrySiteStorage(message);
      return;
    }
    if (
      message.type === "signin.probe" ||
      message.type === "login.authorize" ||
      message.type === "login.cancel"
    ) {
      this.handleSignIn(message);
      return;
    }
    if (message.type === "surface.open") {
      const url = message.url === undefined ? undefined : safeNavigationUrl(message.url);
      this.releaseDepartingInput(message);
      const opened = await this.ledger.openSurface(
        message.viewport
          ? {
              viewport: {
                devicePixelRatio: 1,
                height: message.viewport.height,
                width: message.viewport.width,
              },
            }
          : {},
      );
      if (url !== undefined) {
        this.ledger.recordHumanActivity(opened.id, { kind: "navigation" });
        void this.ledger.navigate(opened.id, url).catch(() => undefined);
      }
      return;
    }

    const active = admittedSurface ? this.ledger.binding(admittedSurface) : this.ledger.active();
    if (!active) {
      if (message.type === "input.pointer" || message.type === "input.wheel") return;
      throw new BrowserRuntimeError("conflict", "There is no active browser surface.");
    }
    const cdp = active.cdp;
    if (
      this.editing &&
      (message.type === "input.command" ||
        message.type === "input.compose" ||
        message.type === "input.text" ||
        message.type === "clipboard.copy" ||
        message.type === "clipboard.cut" ||
        message.type === "clipboard.paste-data")
    ) {
      if (message.surfaceId !== active.surface.id) {
        if (message.type === "clipboard.paste-data") this.clipboardParts.discard(message);
        if (
          message.type === "clipboard.copy" ||
          message.type === "clipboard.cut" ||
          message.type === "clipboard.paste-data"
        )
          await this.clipboardResult(message, {
            type: "clipboard.result",
            surfaceId: message.surfaceId,
            operationId: message.operationId,
            outcome: "stale",
            ...(message.consumerToken ? { consumerToken: message.consumerToken } : {}),
          });
        return;
      }
      const observer = await this.editingObserver(active.surface.id);
      this.ledger.recordHumanActivity(active.surface.id, { kind: "typing" });
      // Text, composition and paste are a viewer's input as surely as its keys.
      this.ledger.recordViewerInput(active.surface.id, message.producerId);
      if (message.type === "input.compose" || message.type === "input.text") {
        if (
          !(await observer.edit(
            message.type === "input.compose" ? message.composition : message.edit,
            message.type === "input.compose",
            () => this.recordPasskeyInput(message, active.surface.id),
            message.producerId,
            message.type === "input.text" && message.follows === true,
          ))
        )
          this.editingCounters.stale = (this.editingCounters.stale ?? 0) + 1;
        return;
      }
      if (message.type === "input.command") {
        if (message.consumerToken && !this.scriptRuns.has(active.surface.id))
          await this.beginPageClipboard(active, message.consumerToken, inputProducer(message));
        const applied = await observer.command(
          message.contextId,
          message.command,
          () => {
            this.recordPasskeyInput(message, active.surface.id);
            return cdp.send(
              "Input.dispatchKeyEvent",
              editingCommandParameters(message.command, this.platform),
            );
          },
          message.producerId,
          message.follows === true,
        );
        if (!applied) this.editingCounters.stale = (this.editingCounters.stale ?? 0) + 1;
        return;
      }
      const outcome = (result: "refused" | "pasted" | "empty" | "too-large" | "stale") =>
        this.clipboardResult(message, {
          type: "clipboard.result",
          surfaceId: active.surface.id,
          operationId: message.operationId,
          outcome: result,
          ...(message.consumerToken ? { consumerToken: message.consumerToken } : {}),
        });
      if (message.type !== "clipboard.paste-data" && (await observer.sensitive())) {
        await outcome("refused");
        return;
      }
      // CZ5, PH2, PH5: clipboard ops target the field they were made for, or nowhere: refused whole.
      const follows = message.type === "clipboard.paste-data" && message.follows === true;
      if (!observer.admitsInsertion(message.contextId, message.producerId, follows)) {
        if (message.type === "clipboard.paste-data") this.clipboardParts.discard(message);
        await outcome("refused");
        return;
      }
      const input =
        message.type === "clipboard.paste-data" ? await this.clipboardParts.take(message) : null;
      if (message.type === "clipboard.paste-data" && input === null) return;
      // Focus may have moved while bytes arrived: checked again, and again live in page inside run().
      if (!observer.admitsInsertion(message.contextId, message.producerId, follows)) {
        await outcome("refused");
        return;
      }
      const command =
        message.type === "clipboard.paste-data"
          ? "paste"
          : message.type === "clipboard.copy"
            ? "copy"
            : "cut";
      let sent = false;
      try {
        const result = await this.clipboard!.run(active.page, input, () => {
          const dispatch = () => {
            this.recordPasskeyInput(message, active.surface.id);
            sent = true;
            return cdp.send(
              "Input.dispatchKeyEvent",
              editingCommandParameters(command, this.platform),
            );
          };
          if (message.type === "clipboard.paste-data")
            return observer.paste(
              message.contextId,
              dispatch,
              message.producerId,
              message.follows === true,
            );
          return observer.copyOrCut(
            message.contextId,
            dispatch,
            message.producerId,
            command === "cut",
          );
        });
        if (!result.result) await outcome("refused");
        else if (command === "paste") await outcome("pasted");
        else
          await publishClipboardItems(
            {
              type: "clipboard.result",
              surfaceId: active.surface.id,
              operationId: message.operationId,
              outcome: command === "copy" ? "copied" : "cut",
              ...(message.consumerToken ? { consumerToken: message.consumerToken } : {}),
            },
            result.written,
            (m) =>
              m.type === "clipboard.result" ? this.clipboardResult(message, m) : this.send(m),
          );
      } catch (error) {
        if (sent) {
          // The existing wire can say the operation went stale, never that it did not happen.
          this.editingCounters["clipboard.unknown"] =
            (this.editingCounters["clipboard.unknown"] ?? 0) + 1;
          await outcome("stale");
          if (error instanceof InputDocumentLeft) throw error;
          return;
        }
        await outcome(
          error instanceof BrowserRuntimeError &&
            error.toProtocolError().reason === "clipboard-too-large"
            ? "too-large"
            : "refused",
        );
      }
      return;
    }
    if (
      this.editing &&
      ((message.type === "input.key" && message.action === "down") ||
        (message.type === "input.pointer" && message.action === "up"))
    ) {
      if (message.consumerToken && !this.scriptRuns.has(active.surface.id)) {
        const consumerToken = message.consumerToken;
        if (this.clipboard) {
          await this.beginPageClipboard(active, consumerToken, inputProducer(message));
        } else if (
          this.clipboardWrites &&
          ((message.type === "input.pointer" && message.button === "left") ||
            (message.type === "input.key" &&
              message.repeat !== true &&
              (message.key === "Enter" || message.key === " ")))
        ) {
          await this.clipboardWrites.begin(active.page, inputProducer(message), async (items) => {
            const observer = this.observers.get(active.surface.id)?.observer;
            if (observer && (await observer.sensitive())) return;
            await publishClipboardItems(
              pageClipboardWrite(active.surface.id, consumerToken),
              items,
              (m) => this.send(m),
            );
          });
        }
      }
    }
    if (this.editing && contextMenuTrigger(message, this.platform) && message.consumerToken)
      this.menuConsumers.set(active.surface.id, {
        consumerToken: message.consumerToken,
        release:
          message.type === "input.pointer"
            ? `pointer:${message.button}`
            : `key:${message.code || message.key}`,
      });

    if (message.type === "navigation.go") {
      this.ledger.recordHumanActivity(active.surface.id, { kind: "navigation" });
      const navigation = this.ledger.navigate(
        active.surface.id,
        safeNavigationUrl(message.url),
        message.navigationId,
      );
      // Electron's loadURL settles at the end of the load. Its events drive
      // the ledger while the command queue remains available for Stop.
      if (active.page.nativeSurface) void navigation.catch(() => undefined);
      else await navigation;
      return;
    }
    if (message.type === "navigation.reload") {
      if (message.ignoreCache !== undefined && this.claims.navigationVersion !== 1)
        throw new BrowserRuntimeError(
          "conflict",
          "This session does not support cache-bypassing reload.",
        );
      this.ledger.recordHumanActivity(active.surface.id, { kind: "navigation" });
      const retry = active.surface.navigationError?.failedUrl;
      if (active.page.nativeSurface)
        void active.page.nativeSurface.reload(message.ignoreCache === true).catch(() => undefined);
      else if (retry && /^https?:/iu.test(retry))
        await this.ledger.navigate(active.surface.id, safeNavigationUrl(retry));
      else await cdp.send("Page.reload", { ignoreCache: message.ignoreCache === true });
      return;
    }
    if (message.type === "navigation.stop") {
      this.ledger.recordHumanActivity(active.surface.id, { kind: "navigation" });
      if (active.page.nativeSurface) await active.page.nativeSurface.stopLoading();
      else await cdp.send("Page.stopLoading");
      return;
    }
    if (message.type === "navigation.back" || message.type === "navigation.forward") {
      if (active.page.nativeSurface) {
        const moved =
          message.type === "navigation.back"
            ? await active.page.nativeSurface.goBack()
            : await active.page.nativeSurface.goForward();
        if (!moved) {
          throw new BrowserRuntimeError(
            "conflict",
            "There is no browser history entry in that direction.",
          );
        }
        this.ledger.recordHumanActivity(active.surface.id, { kind: "navigation" });
        return;
      }
      const history = await cdp.send<{
        currentIndex?: unknown;
        entries?: Array<{ id?: unknown }>;
      }>("Page.getNavigationHistory");
      const currentIndex = Number.isInteger(history.currentIndex)
        ? (history.currentIndex as number)
        : -1;
      const nextIndex = currentIndex + (message.type === "navigation.back" ? -1 : 1);
      const entryId = history.entries?.[nextIndex]?.id;
      if (!Number.isInteger(entryId)) {
        throw new BrowserRuntimeError(
          "conflict",
          "There is no browser history entry in that direction.",
        );
      }
      this.ledger.recordHumanActivity(active.surface.id, { kind: "navigation" });
      await cdp.send("Page.navigateToHistoryEntry", { entryId });
      return;
    }
    if (message.type === "navigation.goToHistory") {
      this.ledger.recordHumanActivity(active.surface.id, { kind: "navigation" });
      await this.ledger.goToHistory(active.surface.id, message.index);
      return;
    }
    if (message.type === "input.pointer") {
      await this.dispatchPointer(message);
      return;
    }
    if (message.type === "input.wheel") {
      if (Math.abs(message.deltaX) > 100_000 || Math.abs(message.deltaY) > 100_000) {
        throw new BrowserRuntimeError("bad_message", "The browser wheel delta is too large.");
      }
      // Pointer input lands on the page the person aimed at, through its geometry now.
      const binding = this.ledger.binding(message.surfaceId);
      if (!binding) return;
      const geometry = readPictureGeometry(this.ledger, message.surfaceId);
      const point = geometry && resolvePicturePoint(geometry, message);
      if (!point) throw inputGeometryError();
      this.ledger.recordHumanActivity(message.surfaceId, {
        kind: "scroll",
        x: point.x,
        y: point.y,
      });
      const gesture = this.liveGesture(message.surfaceId);
      if (gesture) {
        gesture.x = point.x;
        gesture.y = point.y;
      }
      this.recordPasskeyInput(message, message.surfaceId);
      await binding.cdp.send("Input.dispatchMouseEvent", {
        button: "none",
        buttons: pressedButtonMask(gesture?.buttons ?? noButtons),
        modifiers: editingModifiers(
          message.modifiers ?? [],
          this.platform,
          !message.modifiers?.includes("primary"),
        ),
        deltaX: message.deltaX,
        deltaY: message.deltaY,
        type: "mouseWheel",
        x: point.x,
        y: point.y,
      });
      return;
    }
    if (message.type === "input.key") {
      // Remote input that names a surface the session has moved on from is
      // discarded in silence, exactly as a stale pointer or wheel event is.
      if (message.surfaceId !== active.surface.id) return;
      if (message.action === "down") {
        this.ledger.recordHumanActivity(message.surfaceId, { kind: "typing" });
        this.ledger.recordViewerInput(message.surfaceId, message.producerId);
      }
      // Cut mutates the page as the key lands, so the selection is captured
      // before dispatch and reconciled with any page copy/cut handler after.
      const copyKind = !this.clipboard ? copyChordKind(message, this.platform, this.editing) : null;
      const resolved = keyEventParameters(message);
      const modifiers = editingModifiers(message.modifiers, this.platform, !this.editing);
      const commands =
        this.platform === "darwin" && message.action === "down"
          ? cocoaKeyCommands(message.key, modifiers)
          : undefined;
      // windowsVirtualKeyCode is Chromium's cross-platform key identity.
      // nativeVirtualKeyCode is deliberately absent: it is interpreted in the
      // host OS's own keycode namespace, where a Windows VK number can name a
      // completely different key and fire arbitrary browser-level shortcuts.
      let keys = this.keys.get(message.surfaceId);
      if (!keys) {
        keys = new Map();
        this.keys.set(message.surfaceId, keys);
      }
      if (message.action === "down") {
        keys.set(message.code, message);
        this.keyOwners.set(message.surfaceId, inputProducer(message));
      }
      const dispatch = () => {
        this.recordPasskeyInput(message, message.surfaceId);
        const reply = cdp.send("Input.dispatchKeyEvent", {
          code: message.code,
          key: message.key,
          modifiers,
          ...(commands ? { commands } : {}),
          ...(this.editing
            ? {
                autoRepeat: message.repeat ?? false,
                location: message.location ?? 0,
                isKeypad: message.location === 3,
              }
            : {}),
          ...resolved,
        });
        // Once sent, an unconfirmed release must not be sent again during cleanup.
        if (message.action === "up") {
          keys.delete(message.code);
          if (!keys.size) {
            this.keys.delete(message.surfaceId);
            this.keyOwners.delete(message.surfaceId);
          }
        }
        return reply;
      };
      let selection: string | null = null;
      if (copyKind && this.editing) {
        const observer = await this.editingObserver(active.surface.id);
        const captured = await observer.captureCopy(copyKind, dispatch, message.producerId);
        if (captured.handled) {
          selection = captured.sensitive ? null : captured.text;
        } else {
          selection = await this.readSelection(cdp);
          await observer.input(dispatch, message.producerId);
        }
      } else if (copyKind) {
        selection = await this.readSelection(cdp);
        await dispatch();
      } else if (this.editing)
        await (await this.editingObserver(active.surface.id)).input(dispatch, message.producerId);
      else await dispatch();
      if (selection) {
        await this.send({
          text: selection,
          type: "clipboard.data",
          surfaceId: message.surfaceId,
          ...(message.consumerToken ? { consumerToken: message.consumerToken } : {}),
        });
      }
      return;
    }
    if (message.type === "clipboard.paste") {
      if (message.surfaceId !== active.surface.id) return;
      // CZ5, PH2: into the field it was made for, verified live in page, or nowhere.
      const observer = await this.editingObserver(active.surface.id);
      const applied = await observer.paste(
        message.contextId,
        () => {
          this.ledger.recordHumanActivity(message.surfaceId, { kind: "typing" });
          this.ledger.recordViewerInput(message.surfaceId, message.producerId);
          this.recordPasskeyInput(message, active.surface.id);
          return cdp.send("Input.insertText", { text: message.text });
        },
        message.producerId,
        message.follows === true,
      );
      if (!applied) throw new BrowserRuntimeError("conflict", "The field changed. Paste again.");
      return;
    }
    if (message.type === "dialog.respond") {
      if (message.surfaceId && this.ledger.dialogOf(message.surfaceId)?.id !== message.dialogId)
        throw new BrowserRuntimeError("conflict", "The browser dialog changed.");
      const answered = await this.ledger.answerDialog(
        message.dialogId,
        message.accept,
        message.promptText,
      );
      this.ledger.recordHumanActivity(answered, { kind: "dialog" });
    }
  }

  /**
   * Sign-ins wait for a person, so none of them may hold the command queue:
   * each is admitted here and answers later, and a cancel or a detach is never
   * stuck behind the sign-in it ends.
   */
  private handleSignIn(
    message: Extract<
      BrowserClientMessage,
      { type: "signin.probe" | "login.authorize" | "login.cancel" }
    >,
  ): void {
    if (this.claims.access !== "read-write") {
      throw new BrowserRuntimeError("forbidden", "Sign-ins require read-write access.");
    }
    if (message.type === "login.cancel") {
      this.signIns.cancel(message.operationId, message.reason);
      return;
    }
    if (message.type === "signin.probe") {
      void this.signIns
        .probe({ site: message.site })
        .then((passwords) =>
          this.send({ probeId: message.probeId, passwords, type: "signin.probe.result" }),
        )
        .catch(() => undefined);
      return;
    }
    this.signIns.authorize(
      {
        expiresAt: new Date(message.expiresAt),
        operationId: message.operationId,
        requester: message.requester,
        sessionId: this.claims.sessionId,
        site: message.site,
        deploymentId: DeploymentIdSchema.parse(message.requester.deploymentId),
      },
      (outcome) =>
        this.closed
          ? Promise.resolve()
          : this.send({ operationId: message.operationId, outcome, type: "login.result" }),
      (need) =>
        this.closed
          ? Promise.resolve()
          : this.send({ type: "login.needs", operationId: message.operationId, need }),
      () =>
        this.closed
          ? Promise.resolve()
          : this.send({ type: "login.ended", operationId: message.operationId }),
    );
  }

  /**
   * Answers every outcome with `state.import.result` so the Host can settle the
   * operation it named; a bare `browser.error` would carry no `operationId`.
   */
  private async runStateOperation<T>(
    msg: string,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.claims.access !== "read-write")
      throw new BrowserRuntimeError(
        "forbidden",
        "Browser state transfer requires read-write access.",
        { unsent: true },
      );
    const deadline = new AbortController();
    return withTimeout(run(deadline.signal), browserStateImportRuntimeTimeoutMs, {
      timeoutError: () => {
        deadline.abort();
        return new BrowserRuntimeError("conflict", msg, { retryable: true });
      },
    });
  }

  private async importSiteState(
    message: Extract<BrowserClientMessage, { type: "state.import" }>,
  ): Promise<void> {
    let error: BrowserRuntimeError | null = null;
    try {
      await this.runStateOperation("The browser did not apply the sign-in in time.", (signal) =>
        this.replaceSiteCookies(message.site, message.cookies, signal),
      );
    } catch (caught) {
      error = normalizeControllerError(caught);
    }
    await this.send({
      error: error?.toProtocolError() ?? null,
      operationId: message.operationId,
      type: "state.import.result",
    });
  }

  private async exportSiteState(
    message: Extract<BrowserClientMessage, { type: "state.export" }>,
  ): Promise<void> {
    let error: BrowserRuntimeError | null = null;
    let cookies: BrowserCookie[] | undefined;
    let nextAfterSite: string | undefined;
    let skipped: { readonly site: string; readonly reason: "too-large" }[] | undefined;
    try {
      if (!this.readCookies)
        throw new BrowserRuntimeError("conflict", "This browser runtime cannot export cookies.", {
          reason: "runtime-outdated",
          unsent: true,
        });
      const raw = await this.runStateOperation(
        "The browser did not export cookies in time.",
        this.readCookies,
      );
      const exported = browserCookiesFromCdp(raw);
      // Keep every `state.export.result` frame well below the 1 MiB Host-Runtime text frame limit.
      const chunkMaxBytes = 512 * 1_024;
      const chunkMaxCookies = 2_000;
      const maxSiteBytes = 960 * 1_024;
      const grouped = cookiesBySite(exported, message.sites);
      const remaining = message.afterSite
        ? grouped.filter(([site]) => site > message.afterSite!)
        : grouped;
      const chunkCookies: BrowserCookie[] = [];
      const chunkSkipped: { readonly site: string; readonly reason: "too-large" }[] = [];
      let chunkBytes = 0;
      let lastProcessedSite: string | undefined;
      let hasMore = false;
      for (let i = 0; i < remaining.length; i++) {
        const [site, siteCookies] = remaining[i]!;
        if (siteCookies.length === 0) {
          lastProcessedSite = site;
          continue;
        }
        const siteBytes = Buffer.byteLength(JSON.stringify(siteCookies));
        if (siteCookies.length > maxBrowserSourceCookies || siteBytes > maxSiteBytes) {
          const entry = { site, reason: "too-large" as const };
          const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
          if (
            (chunkCookies.length > 0 || chunkSkipped.length > 0) &&
            (chunkSkipped.length >= 2_000 || chunkBytes + entryBytes > chunkMaxBytes)
          ) {
            hasMore = true;
            break;
          }
          chunkSkipped.push(entry);
          chunkBytes += entryBytes;
          lastProcessedSite = site;
          continue;
        }
        if (
          (chunkCookies.length > 0 || chunkSkipped.length > 0) &&
          (chunkCookies.length + siteCookies.length > chunkMaxCookies ||
            chunkBytes + siteBytes > chunkMaxBytes)
        ) {
          hasMore = true;
          break;
        }
        chunkCookies.push(...siteCookies);
        chunkBytes += siteBytes;
        lastProcessedSite = site;
        if (chunkBytes >= chunkMaxBytes && i + 1 < remaining.length) {
          hasMore = true;
          break;
        }
      }
      cookies = chunkCookies;
      if (chunkSkipped.length > 0) skipped = chunkSkipped;
      if (hasMore && lastProcessedSite) nextAfterSite = lastProcessedSite;
    } catch (caught) {
      error = normalizeControllerError(caught);
    }
    await this.send({
      ...(cookies ? { cookies } : {}),
      ...(nextAfterSite ? { nextAfterSite } : {}),
      ...(skipped ? { skipped } : {}),
      error: error?.toProtocolError() ?? null,
      operationId: message.operationId,
      type: "state.export.result",
    });
  }

  private async carrySiteStorage({
    offset,
    operationId,
    origin,
    write,
  }: Extract<BrowserClientMessage, { type: "state.storage" }>): Promise<void> {
    const answer = { error: null, operationId, type: "state.storage.result" } as const;
    try {
      if (this.claims.access !== "read-write" || !this.siteStorage)
        throw new BrowserRuntimeError("forbidden", "This browser does not carry site storage.");
      this.carriesStorage = origin !== null;
      if (origin === null) {
        await this.siteStorage.close();
        await this.send(answer);
      } else if (write)
        await this.send({
          ...answer,
          written: await this.siteStorage.write(origin, { ...write, offset }),
        });
      else await this.send({ ...answer, read: await this.siteStorage.read(origin, offset) });
    } catch (caught) {
      await this.send({ ...answer, error: normalizeControllerError(caught).toProtocolError() });
    }
  }

  private recordPasskeyInput(message: BrowserClientMessage, surfaceId: BrowserSurfaceId): void {
    const targetId = this.ledger.binding(surfaceId)?.targetId;
    if (targetId)
      this.#passkeys?.record(
        targetId,
        message.producerId ? { person: message.producerId } : "unknown",
      );
  }

  private async dispatchPointer(
    message: Extract<BrowserClientMessage, { type: "input.pointer" }>,
  ): Promise<void> {
    if (
      (message.action === "move" && message.button !== "none") ||
      (message.action !== "move" && message.button === "none")
    ) {
      throw new BrowserRuntimeError("bad_message", "The browser pointer button is invalid.");
    }
    const button = message.button === "none" ? null : message.button;
    // Releasing a button this page never saw pressed — a client's physical
    // pointerup arriving after a resize already ended the gesture — would tell
    // Chromium about a press that no longer exists.
    if (
      message.action === "up" &&
      !(button && this.liveGesture(message.surfaceId)?.buttons.has(button))
    ) {
      return;
    }
    // Pointer input lands on the page the person aimed at, through its geometry now; a release
    // lands where its press did.
    const binding = this.ledger.binding(message.surfaceId);
    if (!binding) return;
    const heldGesture = this.liveGesture(message.surfaceId);
    const geometry = readPictureGeometry(this.ledger, message.surfaceId);
    const point =
      message.action === "up" && heldGesture
        ? { x: heldGesture.x, y: heldGesture.y }
        : geometry && resolvePicturePoint(geometry, message);
    if (!point) throw inputGeometryError();
    // Read again: an agent's metrics write may have ended the gesture while
    // the point resolved.
    let gesture = this.liveGesture(message.surfaceId);
    if (message.action === "up" && !(button && gesture?.buttons.has(button))) return;
    if (message.action === "down" && button) {
      gesture ??= {
        cdp: binding.cdp,
        press: point,
        cleanup: null,
        buttons: new Set(),
        releasing: new Set(),
        ended: false,
        surfaceId: message.surfaceId,
        owner: inputProducer(message),
        generation: message.inputGeneration ?? 0,
        x: point.x,
        y: point.y,
      };
      gesture.buttons.add(button);
      this.gestures.set(message.surfaceId, gesture);
    }
    if (gesture) {
      gesture.x = point.x;
      gesture.y = point.y;
    }
    const held = new Set(gesture?.buttons ?? noButtons);
    if (message.action === "up" && button) held.delete(button);
    // Blink starts a selection or drag only when a move event names the held
    // button; the buttons bitmask alone never begins one. The controller owns
    // the authoritative pressed set, so it names the button on every move.
    const effectiveButton = message.action === "move" ? heldButton(held) : message.button;
    // Recorded as the press is sent: a press that opens a dialog is answered
    // only once the person has answered that dialog.
    if (message.action === "down") {
      this.ledger.recordHumanActivity(message.surfaceId, {
        kind: "click",
        x: point.x,
        y: point.y,
      });
      this.ledger.recordViewerInput(message.surfaceId, message.producerId);
    }
    const hints =
      message.cursorSequence === undefined
        ? this.cursorHints.get(message.surfaceId)?.hints
        : this.cursorObserver(message.surfaceId);
    const settleCursor =
      message.producerId &&
      message.cursorSequence !== undefined &&
      (!binding.page.capture || message.captureRevision !== undefined) &&
      message.geometryRevision !== undefined &&
      binding.surface.documentId &&
      this.cursorAgentCommands === 0
        ? hints?.point(
            {
              consumerToken: message.producerId,
              cursorSequence: message.cursorSequence,
              documentId: binding.surface.documentId,
              geometryRevision: message.geometryRevision,
              captureRevision: message.captureRevision ?? 0,
              x: point.x,
              y: point.y,
            },
            true,
          )
        : (hints?.invalidate(), undefined);
    try {
      this.recordPasskeyInput(message, message.surfaceId);
      const cdp = gesture?.cdp ?? binding.cdp;
      this.hoverOwners.set(message.surfaceId, { owner: inputProducer(message), point });
      await cdp.send("Input.dispatchMouseEvent", {
        button: effectiveButton,
        buttons: pressedButtonMask(held),
        modifiers: editingModifiers(
          message.modifiers ?? [],
          this.platform,
          !message.modifiers?.includes("primary"),
        ),
        clickCount: button ? (message.clickCount ?? 1) : 0,
        type:
          message.action === "down"
            ? "mousePressed"
            : message.action === "up"
              ? "mouseReleased"
              : "mouseMoved",
        x: point.x,
        y: point.y,
      });
      settleCursor?.();
    } catch (error) {
      hints?.invalidate();
      if (!this.ledger.binding(message.surfaceId)) this.gestures.delete(message.surfaceId);
      throw error;
    } finally {
      if (gesture && message.action === "up" && button) {
        gesture.buttons.delete(button);
        if (!gesture.buttons.size) this.gestures.delete(message.surfaceId);
      }
    }
  }

  private liveGesture(surfaceId: BrowserSurfaceId): PointerGesture | null {
    const gesture = this.gestures.get(surfaceId);
    return gesture && !gesture.ended ? gesture : null;
  }

  private releaseDepartingInput(message: BrowserClientMessage, except?: BrowserSurfaceId): void {
    const producer = inputProducer(message);
    for (const [surfaceId, lane] of this.lanes) {
      if (surfaceId === except) continue;
      const concerned =
        lane.contains((entry) => inputProducer(entry) === producer) ||
        this.liveGesture(surfaceId)?.owner === producer ||
        this.keyOwners.get(surfaceId) === producer;
      lane.cancel((entry) => inputProducer(entry) === producer);
      if (!concerned) continue;
      void lane
        .enqueue(
          { type: "input.cancel", producerId: producer, inputGeneration: message.inputGeneration },
          true,
        )
        .catch(() => undefined);
    }
  }

  private async admitOwner(
    surfaceId: BrowserSurfaceId,
    message: BrowserClientMessage,
  ): Promise<void> {
    const owner = this.liveGesture(surfaceId)?.owner ?? this.keyOwners.get(surfaceId);
    if (!owner || owner === inputProducer(message)) return;
    if (message.type === "input.pointer" && message.action === "down") {
      // A person's new press explicitly takes control, after the old owner's cleanup settles.
      this.lanes.get(surfaceId)?.cancel((entry) => inputProducer(entry) === owner);
      await this.releaseSurface(surfaceId, owner);
      return;
    }
    throw new BrowserRuntimeError("conflict", "Another producer holds input on this page.", {
      reason: "browser-input-owner-conflict",
    });
  }

  private ownsHeldPress(surfaceId: BrowserSurfaceId, message: BrowserClientMessage): boolean {
    const button =
      message.type === "input.pointer"
        ? message.button
        : message.type === "cdp.command" && message.command.method === "Input.dispatchMouseEvent"
          ? message.command.parameters?.button
          : null;
    const code =
      message.type === "input.key"
        ? message.code
        : message.type === "cdp.command" && message.command.method === "Input.dispatchKeyEvent"
          ? message.command.parameters?.code
          : null;
    const gesture = this.liveGesture(surfaceId);
    return Boolean(
      (typeof button === "string" &&
        gesture?.owner === inputProducer(message) &&
        [...gesture.buttons].some((held) => held === button)) ||
      (typeof code === "string" &&
        this.keyOwners.get(surfaceId) === inputProducer(message) &&
        this.keys.get(surfaceId)?.has(code)),
    );
  }

  /** `through`: the last generation let go of. A press of a later one is still to be released. */
  private async releaseSurface(
    surfaceId: BrowserSurfaceId,
    owner?: string,
    through?: number,
  ): Promise<void> {
    const buttons = this.liveGesture(surfaceId)?.buttons.size ?? 0;
    const keysCount = this.keys.get(surfaceId)?.size ?? 0;
    if (this.releases.length >= 254) this.releases.splice(0, 2);
    this.releases.push({ surfaceId, buttons, keys: keysCount, outcome: "started" });
    const gesture = this.gestures.get(surfaceId);
    if (gesture && (!owner || gesture.owner === owner)) await this.endGesture(gesture);
    if (!owner || this.keyOwners.get(surfaceId) === owner) {
      const keys = this.keys.get(surfaceId);
      const binding = this.ledger.binding(surfaceId);
      if (keys && binding)
        for (const [code, key] of keys) {
          await binding.cdp
            .send("Input.dispatchKeyEvent", {
              ...keyEventParameters({ ...key, action: "up" }),
              code,
              key: key.key,
              modifiers: 0,
              ...(this.editing
                ? { location: key.location ?? 0, isKeypad: key.location === 3 }
                : {}),
            })
            .catch(ignoreDepartedInput);
          keys.delete(code);
        }
      this.keys.delete(surfaceId);
      this.keyOwners.delete(surfaceId);
    }
    this.releases.push({ surfaceId, buttons, keys: keysCount, outcome: "completed" });
    this.clearReservations(surfaceId, owner, through);
  }

  private clearReservations(
    surfaceId: BrowserSurfaceId,
    owner?: string,
    through = Number.POSITIVE_INFINITY,
  ): void {
    for (const key of this.cleanupReservations) {
      const values: unknown = JSON.parse(key);
      if (
        Array.isArray(values) &&
        values[0] === surfaceId &&
        (!owner || values[1] === owner) &&
        values[2] <= through
      )
        this.cleanupReservations.delete(key);
    }
  }

  async prepareResize(surfaceId: BrowserSurfaceId): Promise<void> {
    await this.releaseSurface(surfaceId);
  }

  private endGesture(gesture: PointerGesture): Promise<void> {
    if (gesture.ended) return Promise.resolve();
    if (gesture.cleanup) return gesture.cleanup;
    const cleanup = this.endGestureOnce(gesture);
    gesture.cleanup = cleanup;
    void cleanup.catch(() => {
      if (gesture.cleanup === cleanup) gesture.cleanup = null;
    });
    return cleanup;
  }

  private async endGestureOnce(gesture: PointerGesture): Promise<void> {
    const binding = this.ledger.binding(gesture.surfaceId);
    if (binding) {
      // HTML DnD must end without a drop. This cannot undo changes a slider or
      // canvas already made during movement; no synthetic DOM cancel is sent.
      if (gesture.cdp.cancelDragging) await gesture.cdp.cancelDragging();
      else await gesture.cdp.send("Input.cancelDragging");
      for (const button of gesture.buttons) {
        if (gesture.releasing.has(button)) continue;
        const remaining = new Set(gesture.buttons);
        remaining.delete(button);
        // Keep ownership fenced until a live target actually acknowledges cleanup.
        await gesture.cdp
          .send("Input.dispatchMouseEvent", {
            button,
            buttons: pressedButtonMask(remaining),
            clickCount: 1,
            type: "mouseReleased",
            x: gesture.x,
            y: gesture.y,
          })
          .catch(ignoreDepartedInput);
        gesture.buttons.delete(button);
      }
    }
    gesture.ended = true;
    this.gestures.delete(gesture.surfaceId);
  }

  private async leavePointer(surfaceId: BrowserSurfaceId, owner: string): Promise<void> {
    const hover = this.hoverOwners.get(surfaceId);
    if (!hover || hover.owner !== owner || this.liveGesture(surfaceId)) return;
    const binding = this.ledger.binding(surfaceId);
    // The person at the page's own window moved over it since: the hover is theirs.
    if (binding && !binding.page.ownPointerHovers?.())
      await binding.cdp
        .send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          button: "none",
          buttons: 0,
          x: -1,
          y: -1,
        })
        .catch(ignoreDepartedInput);
    this.hoverOwners.delete(surfaceId);
  }

  private trackAgentInput(
    surfaceId: BrowserSurfaceId,
    message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
    command: CdpCommand,
  ): (succeeded?: boolean) => void {
    const { method, parameters: p } = message.command;
    if (method === "Input.dispatchMouseEvent") {
      const parsed = z
        .object({
          type: z.string(),
          x: z.number().finite(),
          y: z.number().finite(),
          button: z.enum(["none", "left", "middle", "right"]).optional(),
        })
        .safeParse(p);
      if (!parsed.success) return () => undefined;
      const { type, x, y, button } = parsed.data;
      // Trusted releases go straight to the agent channel, outside its command router.
      const channel = this.cdpRouter.inputChannel(this.claims.sessionId, command);
      const cdp: PointerGesture["cdp"] = {
        ...(channel.cancelDragging && { cancelDragging: channel.cancelDragging.bind(channel) }),
        send: (method, params) => {
          const send = () => channel.send(method, params);
          return this.observers.get(surfaceId)?.observer.guardInput(method, params, send) ?? send();
        },
      };
      this.hoverOwners.set(surfaceId, { owner: inputProducer(message), point: { x, y } });
      let gesture = this.liveGesture(surfaceId);
      if (type === "mousePressed" && button && button !== "none") {
        gesture ??= {
          cdp,
          press: { x, y },
          cleanup: null,
          surfaceId,
          owner: inputProducer(message),
          generation: message.inputGeneration ?? 0,
          buttons: new Set(),
          releasing: new Set(),
          ended: false,
          x,
          y,
        };
        gesture.releasing.delete(button);
        gesture.buttons.add(button);
        this.gestures.set(surfaceId, gesture);
      }
      if (type === "mouseReleased" && button && button !== "none" && gesture?.buttons.has(button)) {
        gesture.releasing.add(button);
      }
      if (gesture) {
        gesture.x = x;
        gesture.y = y;
      }
      return (succeeded = true) => {
        if (type === "mouseReleased" && button && button !== "none" && gesture) {
          gesture.releasing.delete(button);
          if (succeeded) {
            gesture.buttons.delete(button);
            if (!gesture.buttons.size) this.gestures.delete(surfaceId);
          }
        }
      };
    }
    if (method === "Input.dispatchKeyEvent") {
      const parsed = z.object({ type: z.string(), key: z.string(), code: z.string() }).safeParse(p);
      if (!parsed.success) return () => undefined;
      const { type, key, code } = parsed.data;
      if (type === "keyDown" || type === "rawKeyDown") {
        const keys = this.keys.get(surfaceId) ?? new Map();
        keys.set(code, {
          type: "input.key",
          surfaceId,
          action: "down",
          key,
          code,
          modifiers: [],
          ...(message.producerId ? { producerId: message.producerId } : {}),
        });
        this.keys.set(surfaceId, keys);
        this.keyOwners.set(surfaceId, inputProducer(message));
      }
      return () => {
        if (type === "keyUp") {
          this.keys.get(surfaceId)?.delete(code);
          if (!this.keys.get(surfaceId)?.size) {
            this.keys.delete(surfaceId);
            this.keyOwners.delete(surfaceId);
          }
        }
      };
    }
    return () => undefined;
  }

  private readonly previewAutoAttach = new Map<
    BrowserSurfaceId,
    { readonly abort: () => void; readonly done: Promise<void> }
  >();

  private async editingObserver(surfaceId: BrowserSurfaceId): Promise<PageEditingObserver> {
    let entry = this.observers.get(surfaceId);
    if (!entry) {
      // Yield temporary preview OOPIF auto-attach before installing the editing observer so
      // Chromium delivers every attachedToTarget event cleanly to the new observer.
      const activePreview = this.previewAutoAttach.get(surfaceId);
      if (activePreview) {
        activePreview.abort();
        await activePreview.done;
        entry = this.observers.get(surfaceId);
      }
    }
    if (!entry) {
      const binding = this.ledger.binding(surfaceId);
      if (!binding) throw new BrowserRuntimeError("not_found", "The editing surface closed.");
      const observer = new PageEditingObserver(
        binding.cdp,
        (context) => {
          if (this.editing && !this.closed && this.initialSnapshotQueued)
            void this.send({
              type: "browser.editing",
              surfaceId,
              geometryRevision: this.ledger.binding(surfaceId)?.surface.geometryRevision ?? 0,
              context: { ...context, caret: this.editingCoordinates(surfaceId, context.caret) },
            }).catch(() => undefined);
        },
        (menu, coordinates) => {
          const owner = this.menuConsumers.get(surfaceId);
          void coordinates
            .then((point) => {
              const mapped = this.editingCoordinates(surfaceId, point);
              if (owner && this.menuConsumers.get(surfaceId) === owner && mapped && !this.closed) {
                this.menuConsumers.delete(surfaceId);
                return this.send({
                  type: "browser.contextmenu",
                  surfaceId,
                  consumerToken: owner.consumerToken,
                  geometryRevision: this.ledger.binding(surfaceId)?.surface.geometryRevision ?? 0,
                  ...menu,
                  x: mapped.x,
                  y: mapped.y,
                });
              }
              return undefined;
            })
            .catch(() => undefined);
        },
        undefined,
        this.personAuthority ? (event) => this.observePersonFill(surfaceId, event) : undefined,
        this.saveAuthority ? (event) => this.observePersonSave(surfaceId, event) : undefined,
        this.needsRemoteEditing(surfaceId),
        binding.page.nativeEditing,
      );
      observer.pointerTarget = ({ type, x, y }) => {
        if (typeof x !== "number" || typeof y !== "number") return undefined;
        if (type === "mouseWheel") return { x, y };
        const press = this.liveGesture(surfaceId)?.press;
        if (press) return press;
        return x === -1 && y === -1 ? this.hoverOwners.get(surfaceId)?.point : { x, y };
      };
      const unsubscribeCapture =
        binding.page.capture?.subscribe(() => {
          if (binding.page.capture?.read()) observer.refresh();
        }) ?? (() => {});
      const ready = observer.start().catch((error) => {
        unsubscribeCapture();
        if (this.observers.get(surfaceId)?.observer === observer) this.observers.delete(surfaceId);
        void observer.close();
        throw error;
      });
      entry = { observer, ready, unsubscribeCapture };
      this.observers.set(surfaceId, entry);
    }
    await entry.ready;
    return entry.observer;
  }

  /**
   * A password field counts as the person's only while every edit to it
   * followed one viewer's input, with no agent command on the tab just before
   * it (`viewerInputAt`).
   */
  private observePersonSave(surfaceId: BrowserSurfaceId, event: PersonSaveObservation): void {
    if (this.saveRefused.has(surfaceId)) return;
    let authors = this.saveAuthors.get(surfaceId);
    if (event.type === "edit") {
      if (!authors) {
        authors = new Map();
        this.saveAuthors.set(surfaceId, authors);
      }
      const input = this.ledger.viewerInputAt(surfaceId, event.at);
      const previous = authors.get(event.fieldId);
      authors.delete(event.fieldId);
      authors.set(
        event.fieldId,
        !input || previous === null || (previous && previous.consumerToken !== input.consumerToken)
          ? null
          : { consumerToken: input.consumerToken, native: input.native },
      );
      // A field's taint is never forgotten: only attributed fields make room.
      if (authors.size > personSaveFieldLimit) {
        const attributed = [...authors].find(([, author]) => author !== null)?.[0];
        if (attributed) authors.delete(attributed);
        else {
          // Taints alone fill the tab: nothing there is offered again, so none is kept.
          this.saveRefused.add(surfaceId);
          this.saveAuthors.delete(surfaceId);
        }
      }
      return;
    }
    const [first, ...others] = event.snapshot.fieldIds.map((fieldId) => authors?.get(fieldId));
    if (!first || others.some((author) => author?.consumerToken !== first.consumerToken)) return;
    void this.beginPersonSave(surfaceId, event.snapshot, first);
  }

  /** A viewer that left can answer nothing, and nothing it typed counts any more. */
  private viewerLeftSave(consumerToken: string): void {
    for (const authors of this.saveAuthors.values())
      for (const [fieldId, author] of authors)
        if (author?.consumerToken === consumerToken) authors.set(fieldId, null);
    for (const [surfaceId, offer] of this.saveOffers)
      if (offer.consumerToken === consumerToken) this.endPersonSave(surfaceId, offer, "ended");
  }

  private agentActedOnSave(surfaceId: BrowserSurfaceId): void {
    const authors = this.saveAuthors.get(surfaceId);
    if (authors) for (const fieldId of authors.keys()) authors.set(fieldId, null);
    // Once shown, the person's answer stands; until then an agent could steer the verdict.
    const offer = this.saveOffers.get(surfaceId);
    if (offer && !offer.shown) this.endPersonSave(surfaceId, offer, "ended");
  }

  private async beginPersonSave(
    surfaceId: BrowserSurfaceId,
    snapshot: PersonSaveSnapshot,
    author: NonNullable<SaveAuthor>,
  ): Promise<void> {
    const authority = this.saveAuthority;
    const surface = this.ledger.binding(surfaceId);
    if (!authority || !surface || this.closed) return;
    this.endPersonSave(surfaceId, this.saveOffers.get(surfaceId), "ended");
    const offer: SaveOffer = {
      offerId: randomUUID(),
      consumerToken: author.consumerToken,
      abort: new AbortController(),
      transactionId: null,
      expiry: undefined,
      shown: false,
      claimed: false,
      ended: false,
    };
    this.saveOffers.set(surfaceId, offer);
    const { origin, username, verdict } = snapshot;
    try {
      const begun = await authority.personSaveBegin!({
        targetId: surface.targetId,
        origin,
        username,
        password: snapshot.password,
        presence: author.native ? "here" : "elsewhere",
      });
      if (begun.kind === "offer") {
        if (offer.ended) return authority.personSaveCancel!(begun.transactionId);
        offer.transactionId = begun.transactionId;
        begun.ended.addEventListener("abort", () => this.endPersonSave(surfaceId, offer, "ended"), {
          once: true,
        });
      }
      if (begun.kind === "skip" || offer.ended)
        return this.endPersonSave(surfaceId, offer, "ended");
      const done = await verdict(
        AbortSignal.any([offer.abort.signal, AbortSignal.timeout(personSaveVerdictMaxMs)]),
      );
      if (!done || offer.ended) return this.endPersonSave(surfaceId, offer, "ended");
      offer.shown = true;
      offer.expiry = setTimeout(
        () => this.endPersonSave(surfaceId, offer, "ended"),
        begun.kind === "offer" ? Math.max(0, begun.expiresAt - Date.now()) : personSaveSetupOfferMs,
      );
      await this.send({
        type: "browser.passwordSave.offer",
        surfaceId,
        consumerToken: offer.consumerToken,
        offerId: offer.offerId,
        offer: begun.kind === "offer" ? { kind: "save", origin, username } : { kind: "setup" },
      });
    } catch {
      // Authority errors can carry the login; nothing of them crosses the wire.
      this.endPersonSave(surfaceId, offer, "ended");
    }
  }

  private async answerPersonSave(
    message: Extract<BrowserClientMessage, { type: "passwordSave.answer" }>,
  ): Promise<void> {
    const offer = this.saveOffers.get(message.surfaceId);
    if (
      !this.saveAuthority ||
      !offer ||
      !offer.shown ||
      offer.claimed ||
      offer.ended ||
      offer.offerId !== message.offerId ||
      message.producerId !== offer.consumerToken
    )
      return;
    offer.claimed = true;
    if (!message.save || !offer.transactionId)
      return this.endPersonSave(message.surfaceId, offer, "dismissed", true);
    let status: PersonSaveStatus = "unavailable";
    try {
      status = await this.saveAuthority.personSaveCommit!(offer.transactionId);
    } catch {
      status = "unavailable";
    }
    // The commit consumed the transaction, whatever it answered.
    offer.transactionId = null;
    this.endPersonSave(message.surfaceId, offer, status, true);
  }

  /** Ends an offer once; a claimed one ends only with the person's answer. */
  private endPersonSave(
    surfaceId: BrowserSurfaceId,
    offer: SaveOffer | undefined,
    status: PersonSaveStatus,
    answered = false,
  ): void {
    if (!offer || offer.ended || (offer.claimed && !answered)) return;
    offer.ended = true;
    offer.abort.abort();
    clearTimeout(offer.expiry);
    if (this.saveOffers.get(surfaceId) === offer) this.saveOffers.delete(surfaceId);
    if (offer.transactionId) this.saveAuthority?.personSaveCancel?.(offer.transactionId);
    if (offer.shown)
      void this.send({
        type: "browser.passwordSave.ended",
        surfaceId,
        consumerToken: offer.consumerToken,
        offerId: offer.offerId,
        status,
      }).catch(() => undefined);
  }

  private withdrawPersonOffer(surfaceId: BrowserSurfaceId): void {
    const offer = this.personOffers.get(surfaceId);
    if (!offer) return;
    this.personOffers.delete(surfaceId);
    offer.abort.abort();
    offer.binding.release();
    if (offer.accounts.length)
      void this.send({
        type: "browser.autofill.withdrawn",
        surfaceId,
        consumerToken: offer.consumerToken,
        offerId: offer.offerId,
      }).catch(() => undefined);
  }

  private observePersonFill(surfaceId: BrowserSurfaceId, event: PersonFillObservation): void {
    const current = this.personOffers.get(surfaceId);
    if (event.type === "focus") {
      if (current && event.bindingId !== current.binding.bindingId)
        this.withdrawPersonOffer(surfaceId);
      return;
    }
    if (event.type === "withdrawn") {
      if (current?.binding.bindingId === event.bindingId) this.withdrawPersonOffer(surfaceId);
      return;
    }
    if (!event.activated) {
      if (current?.binding === event.binding) {
        current.anchor = event.anchor;
        void this.publishPersonOffer(surfaceId, current).catch(() => undefined);
      }
      return;
    }
    this.withdrawPersonOffer(surfaceId);
    const input = this.ledger.latestViewerInput(surfaceId);
    const surface = this.ledger.binding(surfaceId);
    if (!input || !surface || !this.personAuthority || this.closed) {
      event.binding.release();
      return;
    }
    const offer: PersonOffer = {
      offerId: randomUUID(),
      consumerToken: input.consumerToken,
      presence: input.native ? "here" : "elsewhere",
      binding: event.binding,
      targetId: surface.targetId,
      origin: "",
      accounts: [],
      anchor: event.anchor,
      claimed: false,
      abort: new AbortController(),
    };
    this.personOffers.set(surfaceId, offer);
    void (async () => {
      const origin = await offer.binding.origin();
      if (this.personOffers.get(surfaceId) !== offer) return;
      if (!origin) {
        this.withdrawPersonOffer(surfaceId);
        return;
      }
      offer.origin = origin;
      const accounts = await this.personAuthority!.personFillAccounts!({
        consumerToken: offer.consumerToken,
        targetId: offer.targetId,
        origin,
        role: offer.binding.role,
        presence: offer.presence,
      });
      if (this.personOffers.get(surfaceId) !== offer) return;
      if (!accounts.length) {
        this.withdrawPersonOffer(surfaceId);
        return;
      }
      offer.accounts = accounts.slice(0, personFillMaxAccounts);
      await this.publishPersonOffer(surfaceId, offer);
    })().catch(() => {
      if (this.personOffers.get(surfaceId) === offer) this.withdrawPersonOffer(surfaceId);
    });
  }

  private async publishPersonOffer(surfaceId: BrowserSurfaceId, offer: PersonOffer): Promise<void> {
    const measuring = offer.anchor;
    const box = await measuring;
    if (this.personOffers.get(surfaceId) !== offer || offer.anchor !== measuring) return;
    // A field scrolled out of view takes its offer with it; a new activation offers again.
    if (!box) return this.withdrawPersonOffer(surfaceId);
    if (!offer.accounts.length) return;
    // Viewport-relative, unlike carets: native pages place it in page CSS pixels and
    // streamed viewers map it through the frame's capture themselves.
    await this.send({
      type: "browser.autofill.offer",
      surfaceId,
      offerId: offer.offerId,
      consumerToken: offer.consumerToken,
      role: offer.binding.role,
      accounts: offer.accounts,
      geometryRevision: this.ledger.binding(surfaceId)?.surface.geometryRevision ?? 0,
      anchor: box,
    });
  }

  private async fillPersonOffer(
    message: Extract<BrowserClientMessage, { type: "autofill.fill" }>,
  ): Promise<void> {
    const offer = this.personOffers.get(message.surfaceId);
    if (
      !this.personAuthority ||
      !offer ||
      offer.claimed ||
      offer.offerId !== message.offerId ||
      message.producerId !== offer.consumerToken ||
      !offer.accounts.some(
        (account) => account.id === message.loginId && account.revision === message.revision,
      )
    )
      return;
    offer.claimed = true;
    const nativeLive = () =>
      offer.presence !== "here" ||
      this.nativePresentation?.(message.surfaceId, offer.consumerToken) === true;
    let status: PersonFillStatus = "unavailable";
    try {
      if (nativeLive())
        status = await this.personAuthority.personFill!({
          consumerToken: offer.consumerToken,
          targetId: offer.targetId,
          origin: offer.origin,
          role: offer.binding.role,
          presence: offer.presence,
          loginId: message.loginId,
          revision: message.revision,
          slots: offer.binding.slots,
          reuseOnly: offer.accounts.some(
            (account) => account.id === message.loginId && account.ready,
          ),
          signal: offer.abort.signal,
          write: (slot, value) =>
            !offer.abort.signal.aborted && nativeLive()
              ? offer.binding.write(slot, value, offer.origin)
              : Promise.resolve(false),
        });
    } catch {
      // Authority errors can contain saved values; only a fixed status crosses the wire.
      status = "unavailable";
    }
    try {
      if (this.personOffers.get(message.surfaceId) === offer)
        await this.send({
          type: "browser.autofill.result",
          surfaceId: message.surfaceId,
          offerId: offer.offerId,
          consumerToken: offer.consumerToken,
          status,
        });
    } finally {
      if (this.personOffers.get(message.surfaceId) === offer)
        this.withdrawPersonOffer(message.surfaceId);
    }
  }

  private editingCoordinates(
    surfaceId: BrowserSurfaceId,
    point: EditingCaret | null,
  ): EditingCaret | null {
    if (!point) return null;
    const port = this.ledger.binding(surfaceId)?.page.capture;
    const capture = port?.read();
    const viewport = this.ledger.viewportOf(surfaceId);
    if ((port && !capture) || !viewport) return null;
    if (!capture) return point;
    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    return {
      x: clamp((point.x * viewport.width) / capture.width),
      y: clamp((point.y * viewport.height) / capture.height),
      height: clamp((point.height * viewport.height) / capture.height),
    };
  }

  /** The baseline clipboard publishes a selection without disturbing input. */
  private async readSelection(cdp: CdpSession): Promise<string | null> {
    try {
      const evaluated = await cdp.send<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        expression: selectedTextExpression,
        returnByValue: true,
      });
      const text = evaluated.result?.value;
      if (typeof text !== "string" || text.length === 0) return null;
      return text.slice(0, 1_000_000);
    } catch {
      return null;
    }
  }

  private updateTab(id: BrowserSurfaceId, closed = false): void {
    const previousIcon = this.tabRows.get(id)?.icon;
    const row = closed ? undefined : this.ledger.toRecord(id);
    // Older Hosts parse a strict record. Only the wire copy loses the layout field.
    if (row && this.claims.mobileViewport !== 1) delete row.mobileViewport;
    if (previousIcon !== row?.icon) {
      if (previousIcon) {
        const count = this.tabIconReferences.get(previousIcon)! - 1;
        if (count) this.tabIconReferences.set(previousIcon, count);
        else this.tabIconReferences.delete(previousIcon);
      }
      if (row?.icon)
        this.tabIconReferences.set(row.icon, (this.tabIconReferences.get(row.icon) ?? 0) + 1);
    }
    if (row) {
      this.tabRows.set(id, row);
      if (row.icon) {
        const favicon = this.ledger.faviconOf(id);
        if (favicon) this.tabIcons.set(row.icon, favicon);
      }
    } else this.tabRows.delete(id);
    if (previousIcon) this.pruneTabIcon(previousIcon);
    this.tabPublisher.mark(id);
  }

  private pruneTabIcon(key: string): void {
    if (!this.tabIconReferences.has(key) && !this.inFlightIcons.has(key)) this.tabIcons.delete(key);
  }

  private async drainTabs(): Promise<void> {
    if (this.closed) return;
    if (this.tabSend) {
      await this.tabSend;
      if (this.tabPublisher.pending) await this.drainTabs();
      return;
    }
    const work = (async () => {
      await Promise.resolve();
      for (
        let frame = this.tabPublisher.next();
        frame && !this.closed;
        frame = this.tabPublisher.next()
      ) {
        try {
          const rows =
            frame.op === "rows"
              ? frame.rows
              : frame.op === "change"
                ? [...(frame.add ?? []), ...(frame.update ?? [])]
                : [];
          for (const row of rows) if (row.icon) this.inFlightIcons.add(row.icon);
          for (const row of rows)
            if (row.icon && !this.sentIcons.has(row.icon)) {
              const favicon = this.tabIcons.get(row.icon);
              if (!favicon) throw new Error("Missing browser tab icon.");
              await this.send({ type: "browser.tab.icon", key: row.icon, favicon });
              this.sentIcons.add(row.icon);
            }
          await this.send({ type: "browser.tabs", stream: frame });
          this.tabPublisher.settled(frame, true);
          const keys = [...this.inFlightIcons];
          this.inFlightIcons.clear();
          for (const key of keys) this.pruneTabIcon(key);
        } catch (error) {
          this.tabPublisher.settled(frame, false);
          throw error;
        }
        const held = this.heldDialog;
        if (held && this.tabPublisher.hasSent(held.surfaceId)) {
          this.heldDialog = null;
          await this.send({ dialog: held, type: "browser.dialog.changed" });
        }
      }
    })();
    this.tabSend = work.finally(() => {
      this.tabSend = null;
    });
    await this.tabSend;
    if (this.tabPublisher.pending) await this.drainTabs();
  }

  private onLedgerEvent(event: SurfaceLedgerEvent): void {
    if (event.type === "closed") {
      for (const surfaceId of this.personOffers.keys()) this.withdrawPersonOffer(surfaceId);
      for (const [surfaceId, offer] of this.saveOffers)
        this.endPersonSave(surfaceId, offer, "ended");
      this.saveAuthors.clear();
      this.saveRefused.clear();
    }
    if (event.type === "changed" && event.change === "closed") {
      this.withdrawPersonOffer(event.surface.id);
      this.endPersonSave(event.surface.id, this.saveOffers.get(event.surface.id), "ended");
      this.saveAuthors.delete(event.surface.id);
      this.saveRefused.delete(event.surface.id);
    }

    if (event.type === "navigation.committed") {
      if (!this.closed && this.claims.navigationAttributionVersion === 1)
        void this.send(event).catch(() => undefined);
      return;
    }
    if (event.type === "popup") {
      if (!this.closed && this.claims.popupFollowVersion === 1)
        void this.drainTabs()
          .then(async () => {
            if (this.tabPublisher.hasSent(event.surfaceId))
              await this.send({
                type: "browser.popup.opened",
                surfaceId: event.surfaceId,
                consumerToken: event.consumerToken,
              });
          })
          .catch(() => undefined);
      return;
    }
    if (
      (this.editing || this.personAuthority) &&
      event.type === "changed" &&
      event.change !== "closed"
    )
      void this.editingObserver(event.surface.id).catch(() => undefined);
    if (event.type === "geometry") this.cursorHints.get(event.surfaceId)?.hints.invalidate();
    if (event.type === "geometry") this.observers.get(event.surfaceId)?.observer.refresh();
    if (event.type === "geometry") {
      if (this.initialSnapshotQueued && !this.closed && !this.ledger.closing) {
        this.updateTab(event.surfaceId);
        void this.drainTabs().catch(() => undefined);
      }
      return;
    }
    if (event.type === "closed") return;
    if (
      event.type === "changed" &&
      event.change === "updated" &&
      this.lanes.has(event.surface.id) &&
      this.laneGeometries.get(event.surface.id) !== event.surface.geometryRevision
    ) {
      this.laneGeometries.set(event.surface.id, event.surface.geometryRevision ?? 0);
      const lane = this.lanes.get(event.surface.id)!;
      lane.cancel(
        (message) => message.type.startsWith("input.") || message.type === "clipboard.paste",
      );
      const owners = new Set([
        this.liveGesture(event.surface.id)?.owner,
        this.keyOwners.get(event.surface.id),
      ]);
      for (const owner of owners)
        if (owner) void lane.enqueue({ type: "input.cancel", producerId: owner }, true);
    }
    if (
      event.type === "changed" &&
      (event.change === "closed" || event.surface.state === "suspended")
    ) {
      const surfaceId = event.surface.id;
      this.cursorHints.get(surfaceId)?.unsubscribe();
      this.cursorHints.get(surfaceId)?.hints.close();
      this.cursorHints.delete(surfaceId);
      this.observers.get(surfaceId)?.unsubscribeCapture();
      void this.observers.get(surfaceId)?.observer.close();
      this.observers.delete(surfaceId);
      this.nativePresented.delete(surfaceId);
      this.menuConsumers.delete(surfaceId);
      this.hoverOwners.delete(surfaceId);
      const lane = this.lanes.get(surfaceId);
      lane?.cancel(() => true);
      this.laneGeometries.delete(surfaceId);
      this.clearReservations(surfaceId);
      this.gestures.delete(surfaceId);
      this.keys.delete(surfaceId);
      this.keyOwners.delete(surfaceId);
      for (const [key, pointer] of this.agentPointers)
        if (pointer.surfaceId === surfaceId) this.agentPointers.delete(key);
      if (lane)
        void lane.idle().then(() => {
          if (this.lanes.get(surfaceId) === lane) this.lanes.delete(surfaceId);
        });
    }
    if (!this.initialSnapshotQueued || event.type === "dialog") return;
    if (
      this.closed ||
      this.ledger.closing ||
      (event.type === "changed" && event.closure === "teardown")
    )
      return;
    if (event.type === "changed") this.updateTab(event.surface.id);
    if (event.type === "resized") this.updateTab(event.surfaceId);
    this.tabPublisher.markMeta();
    void this.drainTabs().catch(() => undefined);
  }

  private onDialogChanged(dialog: BrowserDialog | null): void {
    if (this.closed || !this.initialSnapshotQueued) return;
    if (dialog && !this.tabPublisher.hasSent(dialog.surfaceId)) {
      this.heldDialog = dialog;
      void this.drainTabs().catch(() => undefined);
      return;
    }
    this.heldDialog = null;
    void this.send({ dialog, type: "browser.dialog.changed" }).catch(() => undefined);
  }

  private sendError(error: BrowserRuntimeError): Promise<void> {
    return this.send({
      error: error.toProtocolError(),
      type: "browser.error",
    });
  }

  /**
   * Sends one agent CDP command. A page command marks that page as last
   * commanded by the agent, which is what person activity is measured from.
   */
  private async dispatchAgentCommand(
    message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
  ): Promise<void> {
    this.cursorAgentCommands++;
    for (const entry of this.cursorHints.values()) entry.hints.invalidate();
    const finish = this.clipboard?.agentStarted();
    const finishWrites = this.clipboardWrites?.agentStarted();
    try {
      await this.dispatchAgentCommandInScope(message);
    } finally {
      finish?.();
      finishWrites?.();
      this.cursorAgentCommands--;
    }
  }

  // A normal navigation can beat the acknowledgement by a few milliseconds.
  // Only this request waits for it, never the input lane or the physical channel.
  private async answerDepartedInput(
    message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
    reply: Promise<unknown> | null,
  ): Promise<void> {
    const requestId = message.requestId;
    if (reply) {
      try {
        const result = await withTimeout(reply, 1000, {
          timeoutError: () => new Error("Input acknowledgement did not arrive."),
        });
        // Both dispatch methods have an empty result. Never forward arbitrary late data.
        if (z.strictObject({}).safeParse(result).success) {
          this.cdpRouter.admitPageResult({}, message.replyBudget);
          return this.send({ type: "cdp.result", requestId, result: {} });
        }
      } catch {
        // The document left after dispatch. A lost channel cannot prove a refusal.
      }
    }
    const input = message.command.method === "Input.dispatchKeyEvent" ? "key" : "pointer event";
    await this.send({
      type: "cdp.error",
      requestId,
      error: new BrowserRuntimeError(
        "conflict",
        `The page went on before the browser confirmed the ${input}.`,
      ).toProtocolError(),
    });
  }

  private async dispatchAgentCommandInScope(
    message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
  ): Promise<void> {
    const requested = message.command;
    if (message.scriptAttachmentId)
      this.cdpRouter.assertScriptTarget(
        this.claims.sessionId,
        message.scriptAttachmentId,
        typeof requested.parameters?.targetId === "string"
          ? requested.parameters.targetId
          : undefined,
      );
    const inputSurface = this.pageOf(message);
    if (
      inputSurface &&
      (requested.method.startsWith("Input.") || requested.method === "DOM.setFileInputFiles")
    )
      this.ledger.recordAgentInput(
        inputSurface,
        requested.method === "Input.insertText" || typeof requested.parameters?.text === "string",
      );
    const observer = inputSurface ? this.observers.get(inputSurface)?.observer : undefined;
    const dispatchInput = async (send: () => Promise<unknown>) => {
      if (!observer || !inputSurface) return send();
      let reply: Promise<unknown> | undefined;
      try {
        return await observer.guardInput(
          requested.method,
          requested.parameters,
          () => (reply = send()),
        );
      } catch (error) {
        if (error instanceof InputDocumentLeft && reply)
          // Nobody may be waiting for this answer, and a socket that is closing refuses it.
          this.departedInputReplies.set(
            message,
            this.answerDepartedInput(
              message,
              error instanceof InputGraceExpired ? null : reply,
            ).catch(() => undefined),
          );
        throw error;
      }
    };
    const command: CdpCommand = {
      method: requested.method,
      ...(requested.method.startsWith("Input.dispatch") ? { dispatchInput } : {}),
      ...(message.replyBudget ? { replyBudget: message.replyBudget } : {}),
      ...(message.scriptAttachmentId ? { scriptAttachmentId: message.scriptAttachmentId } : {}),
      ...(message.connection ? { connection: true as const } : {}),
      ...(message.signInConsent ? { signInConsent: true as const } : {}),
      ...(message.manageExtensions ? { manageExtensions: true as const } : {}),
      ...(requested.parameters === undefined ? {} : { parameters: requested.parameters }),
      ...(requested.sessionId === undefined ? {} : { sessionId: requested.sessionId }),
    };
    const pageTargetId =
      command.sessionId === undefined
        ? null
        : this.cdpRouter.attachedTargetId(
            this.claims.sessionId,
            command.sessionId,
            command.scriptAttachmentId,
          );
    const pageSurfaceId = pageTargetId ? this.ledger.surfaceIdForTarget(pageTargetId) : undefined;
    const navigation = async <T>(send: () => Promise<T>): Promise<T> => {
      const request = this.scriptCommands.get(message.requestId);
      const binding = pageSurfaceId ? this.ledger.binding(pageSurfaceId) : null;
      if (!request || request.message !== message || !binding) return send();
      if (request.closing)
        throw new BrowserRuntimeError("conflict", "Browser script attachment ended.");
      if (request.cancelled) throw commandCancelled();
      if (command.parameters?.frameId !== undefined) return send();
      request.stopNavigation = () => binding.cdp.send("Page.stopLoading");
      try {
        return await send();
      } finally {
        delete request.stopNavigation;
      }
    };
    if (message.navigationId && command.method === "Page.navigate" && pageTargetId) {
      this.cdpRouter.admitPageCommand(this.claims.sessionId, command);
      if (!pageSurfaceId) throw new BrowserRuntimeError("not_found", "The browser page closed.");
      const result = await navigation(() =>
        this.ledger.navigate(
          pageSurfaceId,
          safeNavigationUrl(z.string().parse(command.parameters?.url)),
          message.navigationId,
        ),
      );
      await this.send({ type: "cdp.result", requestId: message.requestId, result });
      return;
    }
    if (pageTargetId) this.ledger.recordAgentCommand(pageTargetId);
    const attachTargetId =
      command.method === "Target.attachToTarget" && typeof command.parameters?.targetId === "string"
        ? command.parameters.targetId
        : null;
    // A target the session does not own is refused below without waiting.
    if (
      attachTargetId &&
      this.cdpRouter.listOwnedTargets(this.claims.sessionId).includes(attachTargetId)
    ) {
      await this.ledger.settleTarget(attachTargetId);
      // A cancel that came while the target settled ends the command before it attaches.
      const request = this.scriptCommands.get(message.requestId);
      if (request?.message === message && request.cancelled) throw commandCancelled();
    }
    // A new tab opens blank and loads its URL only once it has its size, so
    // the site's first layout already sees the person's size.
    const tabUrl = command.method === "Target.createTarget" ? this.admittedTabUrl(command) : null;
    const settleInput = pageSurfaceId
      ? this.trackAgentInput(pageSurfaceId, message, command)
      : () => undefined;
    const actorToken = message.actorToken;
    if (actorToken && pageSurfaceId && pointerInputMethods.has(command.method))
      this.agentPointer(actorToken, pageSurfaceId).inputAt = ++this.agentPointerClock;
    const script =
      pageSurfaceId && scriptMethods.has(command.method)
        ? this.watchScriptTargets(pageSurfaceId)
        : null;
    // Anything but observation can let page script start a passkey ceremony.
    const agentActivity = (targetId: string) => this.#passkeys?.record(targetId, "agent");
    const send = () =>
      this.cdpRouter.send(
        this.claims.sessionId,
        tabUrl
          ? { ...command, parameters: { ...command.parameters, url: "about:blank" } }
          : command,
        agentActivity,
      );
    let result: unknown;
    this.forwarded.add(message);
    try {
      result =
        pageTargetId &&
        (command.method === "Emulation.setDeviceMetricsOverride" ||
          command.method === "Emulation.clearDeviceMetricsOverride")
          ? await this.sendAgentMetrics(command, pageTargetId, agentActivity)
          : pageTargetId && pageSurfaceId && command.method === "Page.handleJavaScriptDialog"
            ? await this.answerAgentDialog(command, pageSurfaceId, () =>
                agentActivity(pageTargetId),
              )
            : pageTargetId && command.method === "Page.captureScreenshot"
              ? await this.captureAgentViewport(command, pageSurfaceId)
              : command.method === "Page.navigate"
                ? await navigation(send)
                : await send();
    } catch (error) {
      // A release that went to the old widget must not be repeated on the new one.
      settleInput(error instanceof InputDocumentLeft);
      throw error;
    } finally {
      script?.stop();
    }
    settleInput(true);
    if (
      command.method === "Target.closeTarget" &&
      typeof command.parameters?.targetId === "string"
    ) {
      const closing = this.ledger.surfaceIdForTarget(command.parameters.targetId);
      if (closing) await this.ledger.closeSurface(closing, "agent-closed");
    }
    if (attachTargetId) this.ledger.recordAgentCommand(attachTargetId, true);
    if (command.method === "Target.createTarget") {
      const targetId = targetIdFromResult(result);
      if (targetId && (await this.ledger.adoptTarget(targetId))) {
        this.ledger.recordAgentCommand(targetId);
        const surfaceId = this.ledger.surfaceIdForTarget(targetId);
        // As CDP's own createTarget does, the tab loads in the background; a
        // failed load stays visible in the tab.
        if (tabUrl && surfaceId)
          void this.ledger.navigate(surfaceId, tabUrl).catch(() => undefined);
      }
    }
    const createdTargetId =
      command.method === "Target.createTarget" ? targetIdFromResult(result) : null;
    const activitySurfaceId =
      pageSurfaceId ??
      (attachTargetId ? this.ledger.surfaceIdForTarget(attachTargetId) : undefined) ??
      (createdTargetId ? this.ledger.surfaceIdForTarget(createdTargetId) : undefined);
    const surface =
      actorToken && activitySurfaceId && !this.closed
        ? this.ledger.binding(activitySurfaceId)?.surface
        : undefined;
    // A page that closed meanwhile has dropped its cursors; nothing here may recreate them.
    if (actorToken && activitySurfaceId && surface) {
      const input = pointerInputMethods.has(command.method) ? inputPoint(command) : null;
      const inputAt =
        this.agentPointers.get(agentPointerKey(actorToken, activitySurfaceId))?.inputAt ?? 0;
      const aimed = input
        ? { ...input, scale: this.ledger.pageScaleOf(activitySurfaceId) }
        : script?.target && inputAt < script.startedAt
          ? script.target
          : null;
      await this.send({
        type: "browser.activity",
        actorToken,
        surfaceId: activitySurfaceId,
        seq: ++this.activitySequence,
        geometryRevision: surface.geometryRevision ?? 0,
        pointer: this.moveAgentPointer(actorToken, activitySurfaceId, aimed),
      });
    }
    const reply = this.withTargetMetadata(command, result);
    // A7: the command ran and its answer is here, over the caller's limit: a failure of the
    // command that names the answer's size, never an unknown outcome.
    if (message.replyBudget && boundedJsonSize(reply, message.replyBudget) === undefined)
      throw new BrowserRuntimeError(
        "bad_message",
        answerTooLargeMessage(
          reply,
          message.replyBudget.maxBytes,
          message.replyBudget,
          command.method,
        ),
        { reason: "browser-reply-limit" },
      );
    await this.send({
      requestId: message.requestId,
      result: BrowserCdpResultSchema.parse(reply),
      type: "cdp.result",
    });
  }

  /** This actor's cursor on one page, kept as the page's most recently used. */
  private agentPointer(actorToken: string, surfaceId: BrowserSurfaceId): AgentPointer {
    const key = agentPointerKey(actorToken, surfaceId);
    const pointer = this.agentPointers.get(key) ?? { surfaceId, point: null, inputAt: 0 };
    this.agentPointers.delete(key);
    this.agentPointers.set(key, pointer);
    // Every Run brings a new actor token.
    if (this.agentPointers.size > maxAgentPointers)
      this.agentPointers.delete(this.agentPointers.keys().next().value!);
    return pointer;
  }

  /**
   * Moves an actor's cursor to the point its command aimed at, unless that
   * lies outside the page's view, and returns where the cursor is. The point
   * is kept as a fraction of the view, so it keeps its place across
   * navigation, scale changes and resizes, as a resting mouse does.
   */
  private moveAgentPointer(
    actorToken: string,
    surfaceId: BrowserSurfaceId,
    aimed: ScriptTarget | null,
  ): { x: number; y: number } | null {
    const pointer = this.agentPointer(actorToken, surfaceId);
    const viewport = this.ledger.viewportOf(surfaceId);
    if (aimed && viewport) {
      const x = (aimed.x * aimed.scale) / viewport.width;
      const y = (aimed.y * aimed.scale) / viewport.height;
      if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1)
        pointer.point = { x, y };
    }
    return pointer.point;
  }

  /**
   * Hears where scripts aim events in one page while an agent's script runs
   * there. Agent scripts run one at a time unless a dialog holds one; only a
   * script that ran alone throughout can have aimed what it hears, and the
   * first event it hears is the one a person's pointer would have made.
   */
  private watchScriptTargets(surfaceId: BrowserSurfaceId): ScriptRun {
    const page = this.scriptRuns.get(surfaceId);
    const run: ScriptRun = {
      startedAt: ++this.agentPointerClock,
      contended: page !== undefined,
      target: null,
      stop: () => undefined,
    };
    // Every other script still running started contended, except the first.
    if (page) {
      page.running += 1;
      page.first.contended = true;
    } else this.scriptRuns.set(surfaceId, { running: 1, first: run });
    const unwatch = this.ledger.watchScriptTargets(surfaceId, (target) => {
      if (!run.contended) run.target ??= target;
    });
    run.stop = () => {
      unwatch();
      const running = this.scriptRuns.get(surfaceId);
      if (running && --running.running === 0) this.scriptRuns.delete(surfaceId);
    };
    return run;
  }

  private captureAgentViewport(
    command: CdpCommand,
    surfaceId: BrowserSurfaceId | undefined,
  ): Promise<unknown> {
    const { captureBeyondViewport, fromSurface, ...parameters } = command.parameters ?? {};
    if (captureBeyondViewport !== undefined && captureBeyondViewport !== false)
      throw new BrowserRuntimeError(
        "bad_message",
        "Full-page capture would resize the page a person is watching. Scroll and capture each part, or read the page as text.",
        { reason: "browser-full-page-capture", unsent: true },
      );
    if (fromSurface !== undefined && fromSurface !== true)
      throw new BrowserRuntimeError("bad_message", "A screenshot always comes from the surface.");
    const admitted = { ...command, parameters };
    const detached = this.cdpRouter.admitPageCommand(this.claims.sessionId, admitted);
    if (!surfaceId) throw new BrowserRuntimeError("not_found", "The browser page closed.");
    // Chromium's renderer answers neither metrics nor a capture under a dialog.
    if (this.ledger.dialogOpen(surfaceId))
      throw new BrowserRuntimeError(
        "conflict",
        "A JavaScript dialog is open on this page. Answer it with Page.handleJavaScriptDialog, then capture.",
      );
    const parsedCapture = screenshotParameters.safeParse(parameters);
    if (!parsedCapture.success)
      throw new BrowserRuntimeError(
        "bad_message",
        `Invalid screenshot parameters: ${parsedCapture.error.issues.map((issue) => issue.path.join(".")).join(", ")}.`,
      );
    const request = parsedCapture.data;
    const page = this.ledger.binding(surfaceId)?.page;
    // An agent's picture of a page on an address kept from it (its live address, or the
    // ledger's): the same answer as a closed page (N1, P7).
    if (
      !page ||
      this.cdpRouter.hides(page.url(), command.connection === true) ||
      this.cdpRouter.hides(this.ledger.toRecord(surfaceId)?.url, command.connection === true)
    )
      throw new BrowserRuntimeError("not_found", "The browser page closed.");
    const stop = new AbortController();
    const closed = () =>
      stop.abort(new BrowserRuntimeError("not_found", "The browser page closed."));
    page.onClose(closed);
    const ended = AbortSignal.any([stop.signal, detached]);
    // Bounded both queued and running: a capture holds the geometry lock, and a
    // resize ahead of it can wait on a stopped renderer.
    const bounded = <T>(work: Promise<T>) =>
      withTimeout(work, screenshotTimeoutMs, {
        signal: ended,
        timeoutError: () => {
          const late = new BrowserRuntimeError(
            "conflict",
            "The page did not answer a screenshot in time. It may be navigating or showing a dialog.",
            { retryable: true },
          );
          stop.abort(late);
          return late;
        },
      });
    if (command.replyBudget)
      return this.ledger
        .withGeometry(surfaceId, (cdp, geometry) => {
          ended.throwIfAborted();
          this.cdpRouter.admitPageCommand(this.claims.sessionId, admitted);
          return this.lookAt(page, cdp, geometry, request, command.replyBudget, ended);
        })
        .finally(() => page.offClose(closed));
    return bounded(
      this.ledger.withGeometry(surfaceId, (cdp, geometry) => {
        ended.throwIfAborted();
        // Access may have changed while this waited, as `send` would recheck.
        this.cdpRouter.admitPageCommand(this.claims.sessionId, admitted);
        return bounded(this.lookAt(page, cdp, geometry, request, command.replyBudget, ended));
      }),
    ).finally(() => page.offClose(closed));
  }

  private async lookAt(
    page: BrowserPage,
    cdp: CdpSession,
    geometry: PageGeometry | null,
    { clip, format, quality }: z.infer<typeof screenshotParameters>,
    budget?: CdpCommand["replyBudget"],
    signal?: AbortSignal,
  ): Promise<ViewportCapture> {
    if (!geometry)
      throw new BrowserRuntimeError("conflict", "The page has no size yet.", { retryable: true });
    signal?.throwIfAborted();
    const viewport = async () => {
      const { cssVisualViewport } = visualViewportMetricsSchema.parse(
        await cdp.send("Page.getLayoutMetrics"),
      );
      return { ...cssVisualViewport, pageScale: cssVisualViewport.scale * cssVisualViewport.zoom };
    };
    const { pageScale, pageX, pageY } = await viewport();
    signal?.throwIfAborted();
    const capture = await page.captureViewport(
      {
        format,
        layout: pageViewport(geometry),
        pageScale,
        ...(budget?.maxImageBytes === undefined ? {} : { maxImageBytes: budget.maxImageBytes }),
        ...(quality === undefined ? {} : { quality }),
        // CDP's clip is in document coordinates.
        ...(clip ? { clip: { ...clip, x: clip.x - pageX, y: clip.y - pageY } } : {}),
      },
      signal,
    );
    signal?.throwIfAborted();
    // Pixels from a document with another scale would put every click in the wrong place.
    if ((await viewport()).pageScale !== pageScale)
      throw new BrowserRuntimeError("conflict", "The page changed during the screenshot.", {
        retryable: true,
      });
    this.cdpRouter.admitPageResult(capture, budget);
    return capture;
  }

  /** One small picture of an existing document. Never select, wake, resize or retain a tab. */
  private async tabPreview(
    parameters: CdpCommand["parameters"],
    signal: AbortSignal,
  ): Promise<string | null> {
    const id = BrowserSurfaceIdSchema.parse(parameters?.surfaceId);
    await this.viewerReleases.get(id);
    const binding = this.ledger.binding(id);
    const layout = this.ledger.viewportOf(id);
    if (!layout || !binding || !parameters?.documentId) return null;
    const { page, surface } = binding;
    const localAbort = new AbortController();
    const previewSignal = AbortSignal.any([signal, localAbort.signal]);
    const current = () => {
      const now = this.ledger.binding(id);
      return (
        !previewSignal.aborted &&
        !this.closed &&
        now?.page === page &&
        !page.isClosed() &&
        now.surface.documentId === parameters.documentId &&
        now.surface.geometryRevision === surface.geometryRevision &&
        now.surface.state === "live" &&
        !now.surface.loading &&
        !now.surface.navigationFailed &&
        !now.surface.pendingUrl &&
        now.surface.url === surface.url &&
        page.url() === this.ledger.committedUrl(id) &&
        !this.ledger.dialogOpen(id) &&
        !this.ledger.wakeUnfinished(id) &&
        !this.previewProtection(id) &&
        !this.saveOffers.has(id)
      );
    };
    if (!current() || !/^https?:\/\//u.test(surface.url)) return null;
    if (page.capturePreview) {
      if (await this.observers.get(id)?.observer.sensitive()) return null;
      const captured = await page.capturePreview({
        signal: previewSignal,
        expectedUrl: surface.url,
      });
      if (
        !captured ||
        captured.url !== surface.url ||
        !current() ||
        (await this.observers.get(id)?.observer.sensitive())
      )
        return null;
      return Buffer.from(captured.bytes).toString("base64");
    }
    // Some sessions have no editing observer. Require an affirmative isolated-world walk +
    // Chromium DOM.performSearch coverage match on both sides of the capture across the main
    // frame, closed author shadow roots, same-process subframes, and nested OOPIFs.
    const { executionContextId } = await racePreviewAbort(
      binding.cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", {
        frameId: binding.targetId,
        worldName: "opensteer-preview",
      }),
      previewSignal,
    );
    if (!Number.isSafeInteger(executionContextId)) return null;
    const token = randomUUID();
    const installedGuards: { readonly cdp: CdpSession; readonly contextId: number }[] = [];
    let cleanedGuards = false;
    const evalFrame = async (
      cdp: CdpSession,
      contextId: number,
      phase: PreviewCheckPhase,
    ): Promise<PreviewFrameCoverage | null> => {
      const { result, exceptionDetails } = await racePreviewAbort(
        cdp.send<{
          result?: { value?: unknown };
          exceptionDetails?: unknown;
        }>("Runtime.evaluate", {
          contextId,
          expression: serializePreviewFrameEval(token, phase, browserTabPreviewLimits.captureMs),
          returnByValue: true,
          silent: true,
        }),
        previewSignal,
      );
      if (exceptionDetails) return null;
      return parsePreviewFrameCoverage(result?.value);
    };
    const snapshotTargetTrees = async (
      childSessions: ReadonlySet<CdpSession>,
    ): Promise<Map<string, PreviewFrameTreeEntry> | null> => {
      if (childSessions.size > maxPreviewFrames) return null;
      const orderedTargets: CdpSession[] = [...childSessions, binding.cdp];
      const results = await Promise.all(
        orderedTargets.map(async (target) => ({
          target,
          tree: await racePreviewAbort(
            target.send<{ frameTree?: unknown }>("Page.getFrameTree"),
            previewSignal,
          ).catch(() => null),
        })),
      );
      const frames = new Map<string, PreviewFrameTreeEntry>();
      for (const { target, tree } of results) {
        if (!tree?.frameTree) return null;
        const entries: PreviewFrameTreeEntry[] = [];
        if (!collectFrameTreeEntries(tree.frameTree, target, entries)) return null;
        for (const entry of entries) {
          const existing = frames.get(entry.id);
          if (!existing) {
            frames.set(entry.id, entry);
          } else {
            // Preserve the child OOPIF target as the owning session while merging any child IDs.
            const mergedChildren = [...existing.childIds];
            for (const cid of entry.childIds) {
              if (!mergedChildren.includes(cid)) mergedChildren.push(cid);
            }
            frames.set(entry.id, {
              ...existing,
              parentId: existing.parentId ?? entry.parentId,
              childIds: mergedChildren,
            });
          }
          if (frames.size > maxPreviewFrames + 1) return null;
        }
      }
      return frames;
    };
    const currentChildSessions = (
      attached: Awaited<ReturnType<typeof attachPreviewChildSessions>>,
    ): Set<CdpSession> | null => {
      if (attached) {
        if (attached.limitExceeded()) return null;
        return new Set(attached.sessions);
      }
      const observer = this.observers.get(id)?.observer;
      if (!observer || observer.childOverflowed()) return null;
      return new Set(observer.childCdpSessions());
    };
    const verifyTargetsCoverage = async (
      childSessions: ReadonlySet<CdpSession>,
      mainOwnChecked: number,
      children: readonly { readonly cdp: CdpSession; readonly ownChecked: number }[],
    ): Promise<boolean> => {
      const expectedByTarget = new Map<CdpSession, number>([[binding.cdp, mainOwnChecked]]);
      for (const target of childSessions) expectedByTarget.set(target, 0);
      for (const child of children) {
        expectedByTarget.set(child.cdp, (expectedByTarget.get(child.cdp) ?? 0) + child.ownChecked);
      }
      const results = await Promise.all(
        [...expectedByTarget.entries()].map(([target, expected]) =>
          previewCoverageComplete(target, expected, previewSignal),
        ),
      );
      return results.every(Boolean);
    };

    let tempFrames: Awaited<ReturnType<typeof attachPreviewChildSessions>> = null;
    let previewAutoAttachRelease: (() => void) | null = null;
    try {
      if (!current() || (await this.observers.get(id)?.observer.sensitive())) return null;
      const mainBefore = await evalFrame(binding.cdp, executionContextId, "before");
      if (mainBefore) installedGuards.push({ cdp: binding.cdp, contextId: executionContextId });
      if (!mainBefore || !current()) return null;
      const needsMultiFrame = mainBefore.verdict === "cross-origin";
      const checkedChildren: {
        readonly frameId: string;
        readonly cdp: CdpSession;
        readonly contextId: number;
        readonly before: PreviewFrameCoverage;
      }[] = [];
      let beforeSessions: Set<CdpSession> | null = null;
      let beforeFrames: Map<string, PreviewFrameTreeEntry> | null = null;

      if (!needsMultiFrame) {
        if (
          !(await previewCoverageComplete(binding.cdp, mainBefore.checked, previewSignal)) ||
          !current()
        )
          return null;
      } else {
        const observer = this.observers.get(id)?.observer;
        if (!observer) {
          if (this.previewAutoAttach.has(id)) return null;
          const gate = Promise.withResolvers<void>();
          const entry = { abort: () => localAbort.abort(), done: gate.promise };
          this.previewAutoAttach.set(id, entry);
          previewAutoAttachRelease = () => {
            if (this.previewAutoAttach.get(id) === entry) this.previewAutoAttach.delete(id);
            gate.resolve();
          };
          tempFrames = await attachPreviewChildSessions(binding.cdp, previewSignal);
          if (!tempFrames) return null;
        }
        beforeSessions = currentChildSessions(tempFrames);
        if (!beforeSessions) return null;
        beforeFrames = await snapshotTargetTrees(beforeSessions);
        if (!beforeFrames) return null;
        const childFrameEntries = [...beforeFrames.values()].filter(
          (entry) => entry.id !== binding.targetId,
        );
        if (childFrameEntries.length === 0 || childFrameEntries.length > maxPreviewFrames)
          return null;

        const childResults = await Promise.all(
          childFrameEntries.map(async (entry) => {
            if (!current()) return null;
            const world = await racePreviewAbort(
              entry.owner.send<{ executionContextId: number }>("Page.createIsolatedWorld", {
                frameId: entry.id,
                worldName: "opensteer-preview",
              }),
              previewSignal,
            ).catch(() => null);
            if (!world || !Number.isSafeInteger(world.executionContextId)) return null;
            const coverage = await evalFrame(entry.owner, world.executionContextId, "before").catch(
              () => null,
            );
            if (!coverage) return null;
            installedGuards.push({ cdp: entry.owner, contextId: world.executionContextId });
            return {
              frameId: entry.id,
              cdp: entry.owner,
              contextId: world.executionContextId,
              before: coverage,
            };
          }),
        );
        for (const result of childResults) {
          if (!result) return null;
          checkedChildren.push(result);
        }
        const checkedIds = new Set(checkedChildren.map((c) => c.frameId));
        // If any child frame reported a nested cross-origin iframe, require an actual verified
        // descendant frame (same-process childFrame or OOPIF whose parentId is this frame).
        for (const child of checkedChildren) {
          const entry = beforeFrames.get(child.frameId);
          if (!entry) return null;
          if (child.before.verdict === "cross-origin") {
            const hasVerifiedDescendant =
              entry.childIds.some((cid) => checkedIds.has(cid)) ||
              [...beforeFrames.values()].some(
                (other) =>
                  other.id !== child.frameId &&
                  other.parentId === child.frameId &&
                  checkedIds.has(other.id),
              );
            if (!hasVerifiedDescendant) return null;
          }
        }
        if (
          !(await verifyTargetsCoverage(
            beforeSessions,
            mainBefore.ownChecked,
            checkedChildren.map((child) => ({
              cdp: child.cdp,
              ownChecked: child.before.ownChecked,
            })),
          ))
        )
          return null;
        const sessionsAfterSetup = currentChildSessions(tempFrames);
        if (!sessionsAfterSetup || !sameCdpSessionSet(beforeSessions, sessionsAfterSetup))
          return null;
        if (!current()) return null;
      }

      const { width, height, maxHeightRatio, maxBytes } = browserTabPreviewLimits;
      const clipHeight = Math.min(layout.height, Math.round(layout.width * maxHeightRatio));
      // Always race captureViewport against previewSignal so a stalled backend screenshot cannot
      // hold previewAutoAttach or block editingObserver() past abort/timeout.
      const { data } = await racePreviewAbort(
        page.captureViewport(
          {
            format: "jpeg",
            layout,
            pageScale: 1,
            quality: 70,
            maxImageBytes: maxBytes,
            clip: {
              x: 0,
              y: 0,
              width: layout.width,
              height: clipHeight,
              scale: Math.min(1, width / layout.width, height / clipHeight),
            },
          },
          previewSignal,
        ),
        previewSignal,
      );
      if (!current() || (await this.observers.get(id)?.observer.sensitive())) return null;
      const mainAfter = await evalFrame(binding.cdp, executionContextId, "after");
      if (!mainAfter || !current()) return null;
      if (!needsMultiFrame) {
        cleanedGuards = true;
        if (mainAfter.verdict !== true) return null;
        return (await previewCoverageComplete(binding.cdp, mainAfter.checked, previewSignal)) &&
          current()
          ? data
          : null;
      }
      if (!beforeSessions || !beforeFrames) return null;
      const afterSessions = currentChildSessions(tempFrames);
      if (!afterSessions || !sameCdpSessionSet(beforeSessions, afterSessions)) return null;
      const afterFrames = await snapshotTargetTrees(afterSessions);
      if (!afterFrames || !samePreviewFrameMap(beforeFrames, afterFrames)) return null;
      const afterVerdicts = await Promise.all(
        checkedChildren.map(async (child) => ({
          child,
          coverage: await evalFrame(child.cdp, child.contextId, "after").catch(() => null),
        })),
      );
      cleanedGuards = true;
      const afterChildren: { readonly cdp: CdpSession; readonly ownChecked: number }[] = [];
      for (const { child, coverage } of afterVerdicts) {
        if (!coverage) return null;
        if (child.before.verdict === true && coverage.verdict === "cross-origin") return null;
        afterChildren.push({ cdp: child.cdp, ownChecked: coverage.ownChecked });
      }
      if (!(await verifyTargetsCoverage(afterSessions, mainAfter.ownChecked, afterChildren)))
        return null;
      if (!current()) return null;
      return data;
    } finally {
      // Never block previewAutoAttach release or editingObserver() on a stalled renderer:
      // fire-and-forget cleanup RPCs (renderer timers also self-expire) before closing auto-attach.
      if (!cleanedGuards && installedGuards.length > 0) {
        for (const { cdp, contextId } of installedGuards) {
          void cdp
            .send("Runtime.evaluate", {
              contextId,
              expression: serializePreviewFrameEval(token, "cleanup", 0),
              returnByValue: true,
              silent: true,
            })
            .catch(() => undefined);
        }
      }
      await tempFrames?.close();
      previewAutoAttachRelease?.();
    }
  }

  private async dispatchHostRead(
    message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
  ): Promise<void> {
    const parameters = message.command.parameters;
    if (message.command.method === browserHostMethods.fenceTab) {
      this.ledger.fenceDurableClose(BrowserSurfaceIdSchema.parse(parameters?.surfaceId));
      await this.send({ type: "cdp.result", requestId: message.requestId, result: {} });
      return;
    }
    if (message.command.method === browserHostMethods.closeScriptAttachment) {
      if (!message.scriptAttachmentId)
        throw new BrowserRuntimeError("bad_message", "Missing browser script attachment.");
      for (const state of this.scriptCommands.values()) {
        const pending = state.message;
        if (pending.scriptAttachmentId !== message.scriptAttachmentId) continue;
        state.closing = true;
        await this.cancelScriptCommand({
          ...message,
          command: {
            method: browserHostMethods.cancelScriptCommand,
            parameters: { requestId: pending.requestId },
          },
        });
      }
      const cleanups = this.cancelProducerOperations({
        type: "input.cancel",
        producerId: message.scriptAttachmentId,
      });
      void this.cdpRouter.closeScriptAttachment(
        this.claims.sessionId,
        message.scriptAttachmentId,
        Promise.allSettled(cleanups.map(({ done }) => done)),
      );
      await this.send({ type: "cdp.result", requestId: message.requestId, result: {} });
      return;
    }
    if (message.command.method === browserHostMethods.listTabs) {
      const parsed = BrowserListTabsParametersSchema.safeParse(parameters ?? {});
      if (!parsed.success) throw new BrowserRuntimeError("bad_message", "Invalid tab-list cursor.");
      const ledger = this.ledger;
      // N1: an agent is never told of a tab on an address kept from it, nor that one opened a tab.
      const connection = message.connection === true;
      const hidden = (surfaceId: BrowserSurfaceId) =>
        this.cdpRouter.hides(ledger.toRecord(surfaceId)?.url, connection);
      const records = function* () {
        for (const record of ledger.policyRecords()) {
          if (!record.announced || hidden(record.id)) continue;
          const row = ledger.toRecord(record.id)!;
          const dialog = ledger.dialogOf(record.id);
          const tab: AgentTab = {
            surfaceId: record.id,
            targetId: record.lease.state === "closing" ? null : (record.live?.targetId ?? null),
            state: row.state,
            title: row.title,
            url: row.url,
            order: record.order,
            openerId: record.openerId && hidden(record.openerId) ? null : record.openerId,
            userActivity: record.userActivity
              ? {
                  ...record.userActivity,
                  sinceLastAgentCommand: record.userActivitySequence > record.agentHeardSequence,
                }
              : null,
            pageResize: record.pageResize
              ? {
                  ...record.pageResize,
                  sinceLastAgentCommand: record.pageResizeSequence > record.agentHeardSequence,
                }
              : null,
            dialog: dialog ? { id: dialog.id, message: dialog.message, type: dialog.type } : null,
          };
          yield { order: record.order, tab };
        }
      };
      const envelope = (result: { tabs: AgentTab[]; nextCursor: string | null }) => ({
        type: "cdp.result" as const,
        requestId: message.requestId,
        result,
      });
      await this.send(envelope(pageBrowserTabs(records(), parsed.data.cursor, envelope)));
      return;
    }
    if (message.command.method === browserHostMethods.resumeTab) {
      const parsed = BrowserResumeTabParametersSchema.safeParse(parameters);
      if (!parsed.success)
        throw new BrowserRuntimeError("bad_message", "Invalid tab-resume parameters.");
      const surfaceId = parsed.data.surfaceId;
      // Z2: the operation's cancel is wired before the wake; a cancel ends this command at once
      // (the wake itself goes on for anyone else waiting on the tab) and nothing after it starts.
      const request = this.scriptCommands.get(message.requestId);
      const ours = request?.message === message ? request : undefined;
      const cancelled = new AbortController();
      if (ours) {
        ours.cancel = () => cancelled.abort();
        if (ours.cancelled) cancelled.abort();
      }
      const stopIfCancelled = () => {
        if (cancelled.signal.aborted) throw commandCancelled();
      };
      try {
        stopIfCancelled();
        const state = this.ledger.stateOf(surfaceId);
        // N1: to an agent a tab on an address kept from it does not exist: the same answer as a
        // closed tab, before the wake and again once its page has loaded, before any script
        // attachment opens or any target is named.
        const absent = () =>
          new BrowserRuntimeError("not_found", "The browser tab closed.", { unsent: true });
        const hiddenHere = (page?: { url(): string }) =>
          this.cdpRouter.hides(this.ledger.toRecord(surfaceId)?.url, message.connection === true) ||
          this.cdpRouter.hides(page?.url(), message.connection === true);
        if (state === undefined || hiddenHere()) throw absent();
        const reloaded = state === "suspended";
        this.forwarded.add(message);
        let binding = await untilAborted(this.ledger.wake(surfaceId), cancelled.signal);
        stopIfCancelled();
        // Z1, Z4: a wake's unfinished load is the ledger's fact, set when the wake began and
        // ended by the events that end it; a retry waits for that same load.
        const unfinished = this.ledger.wakeUnfinished(surfaceId);
        if (reloaded) await this.drainTabs();
        stopIfCancelled();
        // TS11, V3: an agent acts on a woken page only once it has loaded, on every try (a retry
        // waits for the same load the first try waited for); the wait ends with the operation.
        if (parsed.data.loaded && unfinished) {
          const loaded = await this.ledger.documentLoaded(
            surfaceId,
            resumeLoadedMs,
            cancelled.signal,
          );
          if (loaded === "loading")
            throw new BrowserRuntimeError(
              "conflict",
              "This tab is awake, but its page is still loading. Try again shortly.",
              // A7: no page was handed over; the wake is the tab's own state, shown and kept.
              { retryable: true, unsent: true },
            );
          // Only a binding read now, after its load was confirmed, is handed over.
          const confirmed = loaded === "loaded" ? this.ledger.binding(surfaceId) : null;
          if (!confirmed)
            throw new BrowserRuntimeError(
              "conflict",
              "This tab went back to sleep before its page loaded. Wake it again.",
              { reason: "target-suspended", retryable: true, unsent: true },
            );
          binding = confirmed;
        }
        stopIfCancelled();
        // Z1: an agent that waited for a wake's load is told the page reloaded, also on the retry
        // that saw it finish: no earlier try handed it this page.
        const woke = reloaded || (parsed.data.loaded === true && unfinished);
        const dialog = this.ledger.dialogOf(surfaceId);
        const result = {
          surfaceId,
          targetId: binding.targetId,
          documentId: binding.surface.documentId,
          dialog: dialog ? { id: dialog.id, message: dialog.message, type: dialog.type } : null,
          userActivity: this.ledger.targetActivity(binding.targetId) ?? null,
          pageResize: this.ledger.targetResize(binding.targetId) ?? null,
          reloaded: woke,
          // V4: woken by opening it again at its address, not as itself.
          ...(woke && this.ledger.toRecord(surfaceId)?.reopenedAt !== undefined
            ? { reopened: true }
            : {}),
        };
        // Rule 5: a page outside the connection reads exactly like a closed tab, decided before
        // anything (its answer's size included) is said of it.
        if (hiddenHere(binding.page)) throw absent();
        if (message.replyBudget && boundedJsonSize(result, message.replyBudget) === undefined)
          throw new BrowserRuntimeError(
            "bad_message",
            answerTooLargeMessage(
              result,
              message.replyBudget.maxBytes,
              message.replyBudget,
              browserHostMethods.resumeTab,
            ),
            { reason: "browser-reply-limit" },
          );
        if (message.scriptAttachmentId && message.scriptEventBudget) {
          const scriptRequest = this.scriptCommands.get(message.requestId);
          if (scriptRequest?.closing)
            throw new BrowserRuntimeError("conflict", "Browser script attachment ended.");
          this.cdpRouter.openScriptAttachment(
            this.claims.sessionId,
            message.scriptAttachmentId,
            binding.targetId,
            message.scriptEventBudget,
            (event) => {
              void this.send({ event, type: "cdp.event" }).catch(() => undefined);
            },
            // A connected agent's script attachment, as the Home said when it opened it.
            message.connection ? { connection: true } : {},
          );
        }
        await this.send({ type: "cdp.result", requestId: message.requestId, result });
        return;
      } finally {
        if (ours) delete ours.cancel;
      }
    }
    if (
      ![
        browserHostMethods.openTab,
        browserHostMethods.closeTab,
        browserHostMethods.contextCandidate,
      ].some((method) => method === message.command.method)
    )
      throw new BrowserRuntimeError("bad_message", "Unsupported Opensteer method.");
    if (message.command.method === browserHostMethods.openTab) {
      // An open must never check its replyBudget: the Host makes any `browser-reply-limit` a
      // failure of the command (browser-service.ts), and an open that ran has made a tab.
      const fields = BrowserSessionTabOpenCommandSchema.omit({
        type: true,
        sessionId: true,
      }).extend({ operationAuthority: z.string().max(16384).optional() });
      const parsed = (
        this.claims.tabRestoreVersion === 1
          ? z.union([
              fields,
              fields.extend({
                surfaceId: BrowserSurfaceIdSchema,
                url: z.url().max(browserPersonalTabUrlMaxLength).optional(),
              }),
            ])
          : fields
      ).safeParse(parameters);
      if (!parsed.success)
        throw new BrowserRuntimeError("bad_message", "Invalid tab-open parameters.");
      const { idempotencyKey, url: requestedUrl, viewport, operationAuthority } = parsed.data;
      // Z2: the operation's cancel ends this open at every step, from before its first await.
      const opening = new AbortController();
      const operationSignal = opening.signal;
      const openRequest = this.scriptCommands.get(message.requestId);
      if (openRequest?.message === message) {
        openRequest.cancel = () => opening.abort(commandCancelled());
        if (openRequest.cancelled) opening.abort(commandCancelled());
      }
      if (operationSignal.aborted) throw commandCancelled();
      const started = Date.now();
      let remaining = 18_000;
      let origin: "agent" | "person" = "person";
      if (operationAuthority) {
        if (!this.verifyOpenAuthority)
          throw new BrowserRuntimeError("forbidden", "Browser opening authority is unavailable.");
        const authority = await withTimeout(
          this.verifyOpenAuthority(operationAuthority),
          remaining,
          {
            signal: operationSignal,
            timeoutError: () =>
              new BrowserRuntimeError("conflict", "Browser opening authority timed out."),
          },
        );
        if (
          authority.sessionId !== this.claims.sessionId ||
          authority.initialNavigation?.operationKey !== idempotencyKey ||
          authority.initialNavigation.url !== requestedUrl
        )
          throw new BrowserRuntimeError(
            "forbidden",
            "Browser opening authority does not match this page operation.",
          );
        remaining = Math.min(
          remaining - (Date.now() - started),
          authority.remainingBudgetMs,
          Date.parse(authority.operationExpiresAt) - Date.now(),
        );
        origin = authority.creationOrigin;
      }
      if (remaining <= 0)
        throw new BrowserRuntimeError("conflict", "The browser opening authority expired.");
      if (operationSignal.aborted) throw commandCancelled();
      const url = requestedUrl === undefined ? undefined : safeNavigationUrl(requestedUrl);
      const fingerprint = createHash("sha256")
        .update(JSON.stringify({ url: requestedUrl, viewport }))
        .digest("hex");
      const previous = this.openedTabs.get(idempotencyKey);
      if (previous && previous.fingerprint !== fingerprint)
        throw new BrowserRuntimeError("conflict", "Idempotency key already used.");
      let tabId = previous?.tabId;
      if (!tabId) {
        const surfaceId =
          this.claims.tabRestoreVersion === 1
            ? BrowserSurfaceIdSchema.safeParse(parameters?.surfaceId).data
            : undefined;
        this.openOperations.add(opening);
        // A7: from here a page may exist.
        this.forwarded.add(message);
        const opened = await withTimeout(
          this.ledger.openSurface({
            signal: operationSignal,
            activate: false,
            origin,
            ...(surfaceId ? { surfaceId } : {}),
            ...(viewport ? { viewport: { devicePixelRatio: 1, ...viewport } } : {}),
          }),
          remaining,
          {
            signal: operationSignal,
            timeoutError: () => {
              const error = new BrowserRuntimeError("conflict", "Opening this page timed out.");
              opening.abort(error);
              return error;
            },
          },
        )
          .catch((error) => {
            opening.abort(error);
            throw error;
          })
          .finally(() => this.openOperations.delete(opening));
        operationSignal.throwIfAborted();
        tabId = opened.id;
        // Retain the identity before navigation: a lost response must never create another page.
        this.openedTabs.set(idempotencyKey, { fingerprint, tabId });
        if (this.openedTabs.size > 1_000)
          this.openedTabs.delete(this.openedTabs.keys().next().value!);
        const binding = this.ledger.binding(tabId);
        if (!binding) throw new BrowserRuntimeError("not_found", "The new tab closed.");
        const local = binding.page.localTab;
        if (local?.id === tabId) local.admitted(this.claims.sessionId);
        else if (url !== undefined) {
          if (origin === "person") this.ledger.recordHumanActivity(tabId, { kind: "navigation" });
          const navigation = this.ledger.navigate(tabId, url, message.navigationId);
          if (message.replyBudget) {
            // Stop during the first load stops the load.
            const stop = () => void binding.cdp.send("Page.stopLoading").catch(() => undefined);
            operationSignal.addEventListener("abort", stop, { once: true });
            try {
              await untilAborted(navigation, operationSignal);
            } finally {
              operationSignal.removeEventListener("abort", stop);
            }
          } else void navigation.catch(() => undefined);
        }
      }
      await this.drainTabs();
      await this.send({ type: "cdp.result", requestId: message.requestId, result: { tabId } });
      return;
    }
    const surfaceId = parameters?.surfaceId;
    if (typeof surfaceId !== "string")
      throw new BrowserRuntimeError("bad_message", "A surface is required.");
    const durableClose = parameters?.durable === true;
    if (durableClose && message.command.method === browserHostMethods.closeTab) {
      this.forwarded.add(message);
      await this.ledger.closeDurableSurface(BrowserSurfaceIdSchema.parse(surfaceId));
      const last = this.ledger.sealLastSurface();
      await this.drainTabs();
      await this.send({
        type: "cdp.result",
        requestId: message.requestId,
        result: { outcome: last ? "session-closed" : "tab-closed" },
      });
      if (last) await this.close();
      return;
    }
    const surface = this.ledger.snapshot().find((entry) => entry.id === surfaceId);
    const binding = surface ? this.ledger.binding(surface.id) : null;
    if (!surface) throw new BrowserRuntimeError("not_found", "The browser surface does not exist.");
    if (message.command.method === browserHostMethods.closeTab) {
      const parsed = z
        .object({
          surfaceId: BrowserSurfaceIdSchema,
          inventoryRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        })
        .safeParse(parameters);
      if (!parsed.success)
        throw new BrowserRuntimeError("bad_message", "Invalid tab-close parameters.");
      if (parsed.data.inventoryRevision !== this.ledger.inventoryRevision)
        throw new BrowserRuntimeError("conflict", "The browser inventory changed.");
      let last = this.ledger.snapshot().length === 1;
      if (last) {
        last = this.ledger.sealLastSurface(surface.id);
        if (!last) throw new BrowserRuntimeError("conflict", "The browser inventory changed.");
      }
      this.forwarded.add(message);
      if (!last && this.ledger.stateOf(surface.id))
        await this.ledger.closeSurface(surface.id, "host-closed");
      if (last) {
        this.updateTab(surface.id, true);
      }
      await this.drainTabs();
      await this.send({
        type: "cdp.result",
        requestId: message.requestId,
        result: { outcome: last ? "session-closed" : "tab-closed" },
      });
      if (last) await this.close();
      return;
    }
    // The engine's live address can run ahead of the commit the ledger has
    // taken in; the identity and title belong to that commit, not the address.
    if (!binding)
      throw new BrowserRuntimeError(
        "conflict",
        `Resume tab ${surface.id} before reading its document.`,
        { reason: "target-suspended", retryable: true },
      );
    const url = binding.page.url();
    if (url !== this.ledger.committedUrl(surface.id))
      throw new BrowserRuntimeError("conflict", "The browser page changed while reading context.");
    const result = BrowserContextCandidateSchema.parse({
      sessionId: this.claims.sessionId,
      tabId: surface.id,
      documentId: surface.documentId,
      title: surface.title.slice(0, 256),
      url: url.length <= 2048 ? url : "",
      ...previousReleaseEligibility(new Date()),
    });
    await this.send({ type: "cdp.result", requestId: message.requestId, result });
  }

  /** The address an agent's new tab loads once it has its size, after the router admits it. */
  private admittedTabUrl(command: CdpCommand): string | null {
    this.cdpRouter.admitCreateTarget(this.claims.sessionId, command);
    const url = command.parameters?.url;
    return typeof url === "string" && url !== "about:blank" ? url : null;
  }

  /**
   * Answers the dialog open on one of this session's pages through the ledger,
   * which owns it, so viewers see it close. On Playwright only the CDP session
   * that heard a dialog open can answer it, and an agent's is new each attach.
   */
  private async answerAgentDialog(
    command: CdpCommand,
    surfaceId: BrowserSurfaceId,
    admitted: () => void,
  ): Promise<unknown> {
    const { dialogId, ...parameters } = command.parameters ?? {};
    // dialogId is a Runtime extension; Chromium's standard command has no ID.
    this.cdpRouter.admitPageCommand(this.claims.sessionId, { ...command, parameters });
    admitted();
    const open = this.ledger.dialogOf(surfaceId);
    if (!open) throw new BrowserRuntimeError("conflict", "No dialog is showing.");
    const { accept, promptText } = parameters;
    if (dialogId !== undefined && dialogId !== open.id) {
      throw new BrowserRuntimeError("conflict", "There is no active browser dialog.");
    }
    await this.ledger.answerDialog(
      open.id,
      accept === true,
      typeof promptText === "string" ? promptText : undefined,
    );
    return {};
  }

  /** The same dialog identity in target metadata, opening events and viewer answers. */
  private pageDialog(
    surfaceId: BrowserSurfaceId,
  ): Pick<BrowserDialog, "id" | "message" | "type"> | undefined {
    const dialog = this.ledger.dialogOf(surfaceId);
    return dialog ? { id: dialog.id, message: dialog.message, type: dialog.type } : undefined;
  }

  /**
   * An agent's device metrics size only the page it targets, and its override
   * is what that page shows until it clears it or the person fits the page.
   * The ledger applies them, so they outlive the agent's own CDP session; a
   * clear returns the page to the person's size.
   */
  private async sendAgentMetrics(
    command: CdpCommand,
    targetId: string,
    admitted: (targetId: string) => void,
  ): Promise<unknown> {
    this.cdpRouter.admitPageCommand(this.claims.sessionId, command);
    admitted(targetId);
    const surfaceId = this.ledger.surfaceIdForTarget(targetId);
    const write = await this.ledger.agentMetrics(
      targetId,
      command.method === "Emulation.clearDeviceMetricsOverride" ? null : (command.parameters ?? {}),
      surfaceId ? () => this.prepareResize(surfaceId) : undefined,
    );
    if (!write) return this.cdpRouter.send(this.claims.sessionId, command);
    // Neither method returns values in CDP, whichever engine applied the size.
    return {};
  }

  private withTargetMetadata(command: CdpCommand, result: unknown): unknown {
    const method = command.method;
    if (
      method === "Target.createTarget" &&
      result !== null &&
      typeof result === "object" &&
      !Array.isArray(result)
    ) {
      const targetId = targetIdFromResult(result);
      const surfaceId = targetId ? this.ledger.surfaceIdForTarget(targetId) : undefined;
      if (surfaceId) return { ...result, surfaceId };
    }
    if (method === "Target.attachToTarget" && typeof command.parameters?.targetId === "string") {
      const targetId = command.parameters.targetId;
      const surfaceId = this.ledger.surfaceIdForTarget(targetId);
      if (surfaceId && result !== null && typeof result === "object" && !Array.isArray(result)) {
        const userActivity = this.ledger.targetActivity(targetId);
        const pageResize = this.ledger.targetResize(targetId);
        const dialog = this.pageDialog(surfaceId);
        return {
          ...result,
          surfaceId,
          ...(userActivity ? { userActivity } : {}),
          ...(pageResize ? { pageResize } : {}),
          ...(dialog ? { dialog } : {}),
        };
      }
    }
    if (method !== "Target.getTargets" && method !== "Target.getTargetInfo") return result;
    if (result === null || typeof result !== "object" || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    const decorate = (value: unknown): unknown => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
      const info = value as Record<string, unknown>;
      const targetId = typeof info.targetId === "string" ? info.targetId : null;
      const activity = targetId ? this.ledger.targetActivity(targetId) : undefined;
      const pageResize = targetId ? this.ledger.targetResize(targetId) : undefined;
      const surfaceId = targetId ? this.ledger.surfaceIdForTarget(targetId) : undefined;
      const dialog = surfaceId ? this.pageDialog(surfaceId) : undefined;
      return {
        ...info,
        ...(activity ? { userActivity: activity } : {}),
        ...(pageResize ? { pageResize } : {}),
        ...(surfaceId ? { surfaceId } : {}),
        ...(dialog ? { dialog } : {}),
      };
    };
    return method === "Target.getTargets" && Array.isArray(record.targetInfos)
      ? {
          ...record,
          ...(command.scriptAttachmentId
            ? {
                rootSurfaceId:
                  typeof record.rootTargetId === "string"
                    ? (this.ledger.surfaceIdForTarget(record.rootTargetId) ?? null)
                    : null,
              }
            : {
                rootSurfaceId: this.rootSurfaceId,
                rootTargetId: this.rootSurfaceId
                  ? (this.ledger.binding(this.rootSurfaceId)?.targetId ?? null)
                  : record.rootTargetId,
              }),
          targetInfos: record.targetInfos.map(decorate),
        }
      : method === "Target.getTargetInfo"
        ? { ...record, targetInfo: decorate(record.targetInfo) }
        : result;
  }

  private send(message: BrowserRuntimeServerMessage): Promise<void> {
    if (
      this.editing &&
      (message.type === "browser.editing" ||
        message.type === "clipboard.result" ||
        message.type === "clipboard.written")
    ) {
      const kind =
        message.type === "clipboard.result" ? `clipboard.${message.outcome}` : message.type;
      this.editingCounters[kind] = (this.editingCounters[kind] ?? 0) + 1;
    }
    if ((this.disconnected || this.terminated) && message.type !== "browser.status") {
      return Promise.resolve();
    }
    const bytes = Buffer.byteLength(JSON.stringify(message));
    if (
      this.pendingMessages >= this.maxPendingMessages ||
      this.pendingMessageBytes + bytes > this.maxPendingMessageBytes
    ) {
      return Promise.reject(
        new BrowserRuntimeError("conflict", "The browser output queue is full.", {
          retryable: true,
        }),
      );
    }
    this.pendingMessages += 1;
    this.pendingMessageBytes += bytes;
    const operation = this.messageTail.then(() => this.sink.sendServer(message));
    this.messageTail = operation
      .catch(() => undefined)
      .finally(() => {
        this.pendingMessages -= 1;
        this.pendingMessageBytes -= bytes;
      });
    return operation;
  }
}

/** The point of a pointer input command, in its own coordinates. */
function inputPoint(command: CdpCommand): { x: number; y: number } | null {
  const parameters = command.parameters;
  if (command.method !== "Input.dispatchTouchEvent")
    return PointSchema.safeParse(parameters).data ?? null;
  const touch = Array.isArray(parameters?.touchPoints) ? parameters.touchPoints[0] : undefined;
  return PointSchema.safeParse(touch).data ?? null;
}

function agentPointerKey(actorToken: string, surfaceId: BrowserSurfaceId): string {
  return JSON.stringify([actorToken, surfaceId]);
}

function targetIdFromResult(result: unknown): string | null {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return null;
  const targetId = (result as Record<string, unknown>).targetId;
  return typeof targetId === "string" ? targetId : null;
}

function isCdpRequest(
  message: BrowserClientMessage,
): message is Extract<BrowserClientMessage, { type: "cdp.command" }> {
  return message.type === "cdp.command";
}

function isDialogAnswer(message: BrowserClientMessage): boolean {
  return message.type === "cdp.command" && message.command.method === "Page.handleJavaScriptDialog";
}

function isChromiumCdpProtocolError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    /^(?:cdpSession\.send:\s*)?Protocol error \([^)]+\):/u.test(error.message) ||
    /Cannot find context with specified id|Cannot find execution context with given id|Execution context was destroyed|Could not find node with given id|No node with given id found|Node with given id does not belong to the document|Cannot find default execution context|Inspected target navigated or closed/u.test(
      error.message,
    )
  );
}

function normalizeControllerError(error: unknown, cdpRequest = false): BrowserRuntimeError {
  if (
    cdpRequest &&
    !(error instanceof SessionCdpRouterError) &&
    !(error instanceof BrowserRuntimeError) &&
    isChromiumCdpProtocolError(error)
  ) {
    return new BrowserRuntimeError("conflict", "The browser rejected the CDP command.", {
      cause: error,
      reason: "browser-cdp-protocol-error",
    });
  }
  if (!(error instanceof SessionCdpRouterError)) return toBrowserRuntimeError(error);
  const code =
    error.code === "bad_command" || error.code === "too_large"
      ? "bad_message"
      : error.code === "not_found"
        ? "not_found"
        : error.code === "forbidden"
          ? "forbidden"
          : "conflict";
  // A7: the router refused it before handing it on (its checks, or a lookup it said was one).
  const unsent = error.unsent || error.code === "bad_command" || error.code === "forbidden";
  return new BrowserRuntimeError(code, error.message, {
    cause: error,
    // Only an answer that arrived over its limit proves the command ran: a failure of the command.
    // The router's other "too large" refusals (too many attached targets, a command over its own
    // limit) prove nothing of the kind and stay unknown.
    ...(error.answerTooLarge ? { reason: "browser-reply-limit" } : {}),
    ...(unsent ? { unsent: true } : {}),
  });
}

const selectedTextExpression = `(() => {
  let doc = document, active = doc.activeElement;
  while (active) {
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (active?.tagName === "IFRAME") {
      try {
        const nextDoc = active.contentDocument;
        if (nextDoc && nextDoc !== doc) {
          doc = nextDoc;
          active = doc.activeElement;
          continue;
        }
      } catch {}
    }
    break;
  }
  if (active?.type === "password" || /(?:current-password|new-password|one-time-code|cc-number|cc-csc)/.test(active?.autocomplete ?? "")) return "";
  if (active?.editContext) {
    const ec = active.editContext;
    const start = Math.min(ec.selectionStart, ec.selectionEnd);
    const end = Math.max(ec.selectionStart, ec.selectionEnd);
    if (end > start) return ec.text.slice(start, end);
  }
  if (active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA")) {
    const start = active.selectionStart;
    const end = active.selectionEnd;
    if (typeof start === "number" && typeof end === "number" && end > start) {
      return active.value.slice(start, end);
    }
  }
  const roots = [];
  for (let node = active; node; ) {
    const rootNode = node.getRootNode?.();
    if (rootNode && rootNode !== doc && typeof rootNode.getSelection === "function") {
      roots.push(rootNode);
      node = rootNode.host;
    } else break;
  }
  for (const rootNode of roots) {
    const s = rootNode.getSelection();
    const text = s ? String(s) : "";
    if (text) return text;
  }
  const selection = doc.getSelection();
  const text = selection ? String(selection) : "";
  if (text) return text;
  if (selection && typeof selection.getComposedRanges === "function" && roots.length) {
    try {
      const ranges = selection.getComposedRanges({ shadowRoots: roots });
      if (ranges.length && !ranges[0].collapsed) {
        const range = doc.createRange();
        range.setStart(ranges[0].startContainer, ranges[0].startOffset);
        range.setEnd(ranges[0].endContainer, ranges[0].endOffset);
        return range.toString();
      }
    } catch {}
  }
  return "";
})()`;

function copyChordKind(
  message: Extract<BrowserClientMessage, { type: "input.key" }>,
  platform: NodeJS.Platform,
  editing: boolean,
): "copy" | "cut" | null {
  if (message.action !== "down") return null;
  const key = message.key.toLowerCase();
  if (key !== "c" && key !== "x") return null;
  if (message.modifiers.includes("alt") || message.modifiers.includes("shift")) return null;
  const primary = editing
    ? message.modifiers.includes("primary") ||
      (platform === "darwin"
        ? message.modifiers.includes("meta") && !message.modifiers.includes("control")
        : message.modifiers.includes("control") && !message.modifiers.includes("meta"))
    : message.modifiers.includes("primary") ||
      message.modifiers.includes("meta") ||
      message.modifiers.includes("control");
  if (!primary) return null;
  return key === "c" ? "copy" : "cut";
}

const noButtons: ReadonlySet<PointerButton> = new Set();

function heldButton(buttons: ReadonlySet<PointerButton>): PointerButton | "none" {
  if (buttons.has("left")) return "left";
  if (buttons.has("middle")) return "middle";
  if (buttons.has("right")) return "right";
  return "none";
}

function pressedButtonMask(buttons: ReadonlySet<PointerButton>): number {
  let mask = 0;
  if (buttons.has("left")) mask |= 1;
  if (buttons.has("right")) mask |= 2;
  if (buttons.has("middle")) mask |= 4;
  return mask;
}

function safeNavigationUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BrowserRuntimeError(
      "forbidden",
      "Only HTTP and HTTPS browser navigation is allowed.",
    );
  }
  if (url.username || url.password) {
    throw new BrowserRuntimeError(
      "forbidden",
      "Browser navigation URLs cannot contain credentials.",
    );
  }
  return url.href;
}

/** A point aimed at a picture of an earlier geometry, which names another spot now. */
function inputGeometryError(): BrowserRuntimeError {
  return new BrowserRuntimeError("conflict", "The browser picture changed.", {
    reason: "browser-input-stale-geometry",
  });
}

function inputProducer(message: BrowserClientMessage): string {
  if (message.producerId) return message.producerId;
  if (message.type !== "cdp.command") return "legacy-viewer";
  if (message.scriptAttachmentId) return message.scriptAttachmentId;
  if (message.actorToken) return message.actorToken;
  const detached =
    message.command.method === "Target.detachFromTarget"
      ? message.command.parameters?.sessionId
      : null;
  const hash = createHash("sha256")
    .update(typeof detached === "string" ? detached : (message.command.sessionId ?? "agent"))
    .digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
function isOrderedAgentMutation(
  message: Extract<BrowserClientMessage, { type: "cdp.command" }>,
): boolean {
  return (
    message.command.method.startsWith("Input.") ||
    message.command.method.startsWith("Emulation.") ||
    [
      "Page.navigate",
      "Page.reload",
      "Page.navigateToHistoryEntry",
      "Page.setDocumentContent",
    ].includes(message.command.method)
  );
}

function isInputRelease(message: BrowserClientMessage): boolean {
  if (message.type === "input.pointer" || message.type === "input.key")
    return message.action === "up";
  return (
    message.type === "cdp.command" &&
    ((message.command.method === "Input.dispatchMouseEvent" &&
      message.command.parameters?.type === "mouseReleased") ||
      (message.command.method === "Input.dispatchKeyEvent" &&
        message.command.parameters?.type === "keyUp"))
  );
}

const editingMessageKinds = new Set([
  "input.command",
  "input.compose",
  "input.text",
  "clipboard.copy",
  "clipboard.cut",
  "clipboard.paste-data",
  "clipboard.part",
]);

function preservesMenuConsumer(
  message: BrowserClientMessage,
  owner: { readonly consumerToken: string; readonly release: string },
): boolean {
  if (message.type === "cursor.reset") return true;
  if (message.type === "input.pointer") {
    if (message.consumerToken !== owner.consumerToken) return false;
    return (
      message.action === "move" ||
      (message.action === "up" && owner.release === `pointer:${message.button}`)
    );
  }
  if (message.type === "input.key") {
    if (message.consumerToken !== owner.consumerToken) return false;
    return message.action === "up" && owner.release === `key:${message.code || message.key}`;
  }
  return false;
}

function contextMenuTrigger(
  message: BrowserClientMessage,
  platform: NodeJS.Platform,
): message is Extract<BrowserClientMessage, { type: "input.pointer" | "input.key" }> {
  if (message.type === "input.pointer")
    return (
      message.action === "down" &&
      (message.button === "right" ||
        (platform === "darwin" &&
          message.button === "left" &&
          message.modifiers?.includes("control") === true))
    );
  if (message.type !== "input.key" || message.action !== "down") return false;
  return (
    message.key === "ContextMenu" || (message.key === "F10" && message.modifiers.includes("shift"))
  );
}
