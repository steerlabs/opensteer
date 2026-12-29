import {
  standardCdpPageMethods,
  standardCdpRootTargetMethods as standardRootTargets,
} from "./standard-cdp-page-methods.js";
import {
  agentCdpMessageMaxBytes,
  standardCdpMessageMaxBytes,
  standardCdpBufferedMaxBytes,
  standardCdpMaxPending,
} from "./standard-cdp-limits.js";
export {
  agentCdpMessageMaxBytes,
  standardCdpMessageMaxBytes,
  standardCdpBufferedMaxBytes,
  standardCdpMaxPending,
} from "./standard-cdp-limits.js";
import {
  ThisHomeAddressSet,
  noHomeAddresses,
  type ThisHomeAddresses,
} from "@opensteer/shared/homeAddress";
import { contextScopedCdpMethods, pageCookieMethods, profileCookieMethods } from "./cdp-context.js";
export { contextScopedCdpMethods, pageCookieMethods, profileCookieMethods };
import { withoutCookieValues } from "./cookie-values.js";
export { withoutCookieValues };
import { CdpProductIsolation } from "./cdp-product-isolation.js";
import { ConnectionExtensionIsolation, isExtensionUrl } from "./connection-extension-isolation.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  OwnPages,
  OwnRequests,
  clearsAllCookies,
  notAnswering,
  pageUnavailable,
  readsCookies,
} from "./own-pages.js";
export { OwnDocumentGates, ownDocumentPatterns, type OwnPageSession } from "./own-pages.js";
import { answerTooLargeMessage, boundedJsonSize, type JsonSizeBudget } from "./bounded-json.js";
import { utf8Size } from "./bytes.js";
import {
  cdpCommandRefusal,
  connectionAutoAttachParameters,
  connectionCdpRefusal,
  connectionMethodRefusal,
  decodeNestedCdpMessage,
  extensionManagementRefusal,
  invalidNestedMessageRefusal,
  isExtensionMutationCommand,
} from "./cdp-command-refusals.js";
export {
  decodeNestedCdpMessage,
  invalidNestedMessageRefusal,
  nestedTooDeepRefusal,
  cdpCommandRefusal,
  connectionAutoAttachParameters,
  connectionCdpRefusal,
  connectionMethodRefusal,
  connectionNestedAutoAttachRefusal,
  connectionNestedCookiesRefusal,
  nestsCookies,
  usesCookies,
  nestsAutoAttach,
  clipboardPermissionRefusal,
  connectionClipboardRefusal,
  connectionPermissionRefusal,
  extensionManagementRefusal,
  isExtensionMutationCommand,
  isPageCloseCommand,
} from "./cdp-command-refusals.js";

export interface SessionCdpRouterPorts {
  readonly uuid: () => string;
  readonly isNormalizedAbsolutePath: (path: string) => boolean;
  readonly containsFile: (root: string, path: string) => boolean;
}
import { agentObservationMethods } from "./cdp-activity.js";
export { agentObservationMethods } from "./cdp-activity.js";
import { browserFrameFits, browserFrameLimits } from "./browser-frame-limits.js";

export type CdpParameters = Readonly<Record<string, unknown>>;

export interface CdpCommand {
  /** Local only. Observe replacement inside the physical work tracked for this channel. */
  readonly dispatchInput?: (send: () => Promise<unknown>) => Promise<unknown>;
  readonly method: string;
  readonly replyBudget?: JsonSizeBudget & { readonly maxImageBytes?: number | undefined };
  readonly scriptAttachmentId?: string;
  readonly parameters?: CdpParameters;
  readonly sessionId?: string;
  /**
   * The command is sent under a connected agent's authority, as the Home decided it for this
   * command's attachment; nested commands carry it on.
   */
  readonly connection?: true;
  /** As in `StandardCdpAttachmentOptions`: it holds for all of the attachment from here on. */
  readonly signInConsent?: true;
  /**
   * The Home's authority rule admitted this execution to persist or remove profile Chrome
   * extensions (`Extensions.loadUnpacked`, `Extensions.uninstall`). Never defaulted on.
   */
  readonly manageExtensions?: true;
}

export interface CdpEvent {
  readonly method: string;
  readonly parameters: CdpParameters;
  readonly sequence: number;
  readonly scriptAttachmentId?: string;
  readonly sessionId?: string;
}

export interface CdpChannel {
  /** A transport that settles its own pending calls on detach preserves a
   * physical reply received just before the router learns the channel ended. */
  endPending?(): void;
  /** Trusted runtime cleanup, including on an agent channel; never an agent command. */
  cancelDragging?(): Promise<unknown>;
  close(): Promise<void>;
  /** The page has crashed and is not loaded again yet: nothing runs in it. */
  crashed?(): boolean;
  /** For a transport whose `close` does not wait for the browser: settles once the browser ended it. */
  gone?(): Promise<void>;
  onEvent(
    listener: (method: string, parameters: CdpParameters) => void,
    /** The browser ended this session while the target may still be open. */
    detached?: () => void,
  ): () => void;
  send(method: string, parameters?: CdpParameters): Promise<unknown>;
}

/**
 * Ends every agent's session on a page that is about to be the person's own. Settles once the
 * browser has ended them; rejects where that can't be asked of it, and then the page is not loaded.
 */
export type LeaveToPerson = (targetId: string) => Promise<void>;

export interface BrowserCdpBackend {
  /**
   * This Home's addresses, as the Home last told this browser: no page, frame, worker or service
   * worker of any of its profiles loads one, the person's or an agent's (G1). A page that is about
   * to load one where the person acts as themselves (`isPersons`) waits for `leave`, by its target:
   * no agent is on it any more when it loads, nor anything one prepared for the next document.
   */
  setHomeAddresses?(home: ThisHomeAddressSet, leave: LeaveToPerson): void | Promise<void>;
  readonly protectProductWorlds?: boolean;
  /** The browser keeps the profile's Chrome extensions and answers CDP's `Extensions` domain. */
  readonly extensions?: boolean;
  /**
   * Opens a page channel that behaves as a fresh CDP session: its
   * `Runtime.enable` reports every live execution context before it resolves,
   * whatever other channels on the target have enabled.
   */
  readonly dedicatedContext?: boolean;
  attach(targetId: string, waitForPage?: boolean, signal?: AbortSignal): Promise<CdpChannel>;
  /** Notifies the backend when a target enters or leaves connected-agent control (M1a, S1). */
  setConnectionControlled?(targetId: string, controlled: boolean): void;
  assertScope?(method: string, parameters: CdpParameters): void;
  scopeParameters?(method: string, parameters: CdpParameters): Promise<CdpParameters>;
  onEvent(listener: (method: string, parameters: CdpParameters) => void): () => void;
  send(method: string, parameters?: CdpParameters): Promise<unknown>;
}

export interface SessionCdpRouterLimits {
  readonly maxCommandBytes: number;
  readonly maxEventBytes: number;
  readonly maxResultBytes: number;
  /** Upper bound (ms) for internal `Runtime.enable` inventory on connection channels. */
  readonly internalRuntimeEnableTimeoutMs?: number;
}

export interface StandardCdpAttachmentOptions {
  readonly wholeContext: boolean;
  /**
   * The attachment acts under a connected agent's authority, as the Home decided when it was
   * made: it never uses the clipboard in the browser and never changes a browser permission.
   */
  readonly connection?: boolean;
  /** The Home holds a connected agent's cookies, in commands and events, to its person's consent. */
  readonly signInConsent?: boolean;
  readonly lineage?: { readonly attachmentId: string; readonly seedTargetId: string };
  readonly adoptTarget?: (targetId: string) => Promise<boolean>;
  readonly recoverUnadoptedTarget?: (targetId: string) => Promise<void>;
  readonly onOverflow?: () => void;
  readonly captureScreenshot?: (
    targetId: string,
    parameters: CdpParameters,
    signal: AbortSignal,
  ) => Promise<unknown>;
  readonly answerDialog?: (targetId: string, parameters: CdpParameters) => Promise<unknown>;
  /** Told of each page this attachment joins, asked for or by itself. */
  readonly onAttachTarget?: (targetId: string) => void;
}

export interface StandardCdpAttachment {
  readonly signal: AbortSignal;
  /** All it had open has ended; "unknown" where that took too long and it was ended by time. */
  readonly settled: Promise<void | "unknown">;
  /** A transport that settles submitted calls itself can report their handoff,
   * including commands on the browser root that have no page channel. */
  send(
    command: CdpCommand,
    beforeActivity?: (targetId: string) => void,
    submitted?: () => boolean,
  ): Promise<unknown>;
  onEvent(listener: (event: CdpEvent) => void): () => void;
  attachedTargetId(cdpSessionId: string): string | null;
  close(): void;
}

export class SessionCdpRouterError extends Error {
  readonly code: "bad_command" | "conflict" | "forbidden" | "not_found" | "too_large";
  /** A7: refused before the command was handed on toward the browser: nothing happened. */
  readonly unsent: boolean;
  /**
   * A7: the command ran and its answer arrived, over the limit: a failure of that command, never
   * an unknown outcome. Only the answer-size check says so; no other refusal proves the command
   * finished.
   */
  readonly answerTooLarge: boolean;

  constructor(
    code: SessionCdpRouterError["code"],
    message: string,
    options?: ErrorOptions & { readonly unsent?: boolean; readonly answerTooLarge?: boolean },
  ) {
    super(message, options);
    this.name = "SessionCdpRouterError";
    this.code = code;
    this.unsent = options?.unsent === true;
    this.answerTooLarge = options?.answerTooLarge === true;
  }
}

interface AttachedChannel {
  readonly channel: CdpChannel;
  /** Rejects once the router ends the session, answering every command still waiting on it. */
  readonly pending: Set<(reason: unknown) => void>;
  /** Its own commands that the browser is still at. */
  readonly work: Set<Promise<unknown>>;
  /** Those of them that run a script in the page, and those that are input to it. */
  readonly scripts: Set<Promise<unknown>>;
  readonly inputs: Set<Promise<unknown>>;
  readonly replies: SessionReplies;
  autoAttach?: CdpParameters;
  interceptsDrags?: boolean;
  readonly ended: AbortController;
  readonly physicalTargetId: string;
  /** Whether this channel operates under a connected agent's authority (state.connection || command.connection). */
  readonly connection: boolean;
  /** Whether this channel's virtualSessionId has been announced/returned to the caller (S6). */
  announced: boolean;
  removeListener: () => void;
  pageEnabled: boolean;
  agentRuntimeEnabled: boolean;
  /** The agent's Runtime.enable the page has yet to answer; a later enable or disable replaces it. */
  agentRuntimeEnabling?: CdpCommand;
  frameTrees?: Set<Promise<unknown>>;
  internalRuntimeEnabled: boolean;
  /** Underlying `Runtime.enable` send reused across retries after a bounded wait times out (S9). */
  runtimeEnableSent?: Promise<unknown>;
  /** Underlying error when `Runtime.enable` rejected and ended the channel (Q1). */
  runtimeEnableFailure?: unknown;
  internalRuntimeEnable?: Promise<void>;
  readonly rootAttached?: "auto" | "manual";
  readonly rootAlias?: TargetRoot;
  readonly parentSessionId?: string;
  readonly waitingAtStart?: boolean;
  readonly isFrame?: boolean;
  /** A frame's dialog can be reported on its top-level page, even after the tool leaves. */
  readonly dialogPageId?: string;
  readonly childClaim?: TargetClaim;
  readonly extensionIsolation?: ConnectionExtensionIsolation;
  readonly ownRequests: OwnRequests;
  readonly pdfStreams: Set<string>;
  readonly virtualSessionId: string;
}

/**
 * How long a connection that has left waits for its last commands. What is still open then is
 * ended, and what became of it is not known.
 */
const lastCommandsMs = 30_000;
/** How long the browser has to carry that end out. */
const endingMs = 3_000;
/** How long a page that runs no script takes to say so, at most. */
const idleMs = 1_000;
/** How long a page has to answer before an agent works in it whose last input is unanswered. */
const answersMs = 2_000;

const scriptMethods = new Set([
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.awaitPromise",
  "Runtime.runScript",
  "Debugger.evaluateOnCallFrame",
]);

/** A page, frame or worker carries its own replies and those of its children. */
class SessionReplies {
  readonly unanswered = new Set<(reason: unknown) => void>();
  readonly children = new Set<ChildCdpChannel>();

  onEnd?: (crash: SessionCdpRouterError | undefined, cutOff: boolean) => void;

  /** Losing the route alone leaves a frame or worker free to finish what it was sent. */
  end(reason?: SessionCdpRouterError | "cutOff"): void {
    const crash = reason === "cutOff" ? undefined : reason;
    rejectPending(this.unanswered, crash ?? sessionEnded());
    this.onEnd?.(crash, reason === "cutOff");
    for (const child of this.children) child.replies.end(reason);
  }
}

/** Ends all by which one session can keep a page, or one it opens, waiting for it. */
const lettingGo: readonly (readonly [method: string, parameters?: CdpParameters])[] = [
  ["Fetch.disable"],
  ["Debugger.disable"],
  ["Runtime.runIfWaitingForDebugger"],
  ["Input.setInterceptDrags", { enabled: false }],
  ["Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: false }],
  ["Page.setInterceptFileChooserDialog", { enabled: false }],
];

function letGo(attached: AttachedChannel): void {
  for (const [method, defaults] of lettingGo) {
    if (method === "Runtime.runIfWaitingForDebugger" && !attached.waitingAtStart) continue;
    if (method === "Input.setInterceptDrags" && !attached.interceptsDrags) continue;
    let parameters = defaults;
    if (method === "Target.setAutoAttach" && attached.replies.children.size) {
      // Keep the route for the replies, with no new waiting targets.
      if (attached.autoAttach?.waitForDebuggerOnStart !== true) continue;
      parameters = { ...attached.autoAttach, waitForDebuggerOnStart: false };
    }
    void attached.channel.send(method, parameters).catch(() => undefined);
  }
}

function detachChild(parent: CdpChannel, sessionId: string) {
  return parent.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
}

interface TargetClaim {
  readonly sessionId: string;
  parentId?: string;
  scriptParentId?: string;
  creatorAttachmentId?: string;
  exclusiveOwner?: ConnectionState;
  channelReferences?: number;
  onEnd?: () => void;
}

interface ClaimOptions {
  /** The target it is part of, as a frame is of its page: it is reached through it and ends with it. */
  readonly parentId?: string | undefined;
  /** The page that opened it: an agent confined to that page reaches this one too. */
  readonly openerId?: string | undefined;
  /** The target whose scripts reach it; its parent's, unless said. */
  readonly scriptParentId?: string | undefined;
  readonly woke?: { readonly from: string; readonly itself: boolean } | undefined;
  readonly attachPage?: boolean;
}

interface DiscoveryReplay {
  readonly events: { method: string; parameters: CdpParameters }[];
  bytes: number;
}

interface BrowserSessionState {
  readonly connections: Set<ConnectionState>;
  readonly scripts: Map<string, ConnectionState>;
  readonly adopting: Set<string>;
  readonly exclusiveWorkers: Set<string>;
  readonly resolveTarget: (targetId: string) => Promise<boolean>;
  readonly filesRoot: string;
  readonly ownedTargetIds: Set<string>;
  readonly rootTargetId: string;
  readonly sessionId: string;
  ledgerDialogEvents: boolean;
}

interface TargetRoot {
  readonly aliasId?: string;
  downloadEvents?: boolean;
  autoReady: Promise<void> | undefined;
  autoAttached: Map<string, Promise<{ sessionId: string } | undefined>> | undefined;
  discoverTargets: boolean;
  discoveryFilter?: readonly { readonly type?: string; readonly exclude?: boolean }[];
  discoveryReplay: DiscoveryReplay | undefined;
  readonly discoveredTargets: Set<string>;
}

function targetRoot(discoverTargets: boolean, aliasId?: string): TargetRoot {
  return {
    ...(aliasId ? { aliasId } : {}),
    autoAttached: undefined,
    autoReady: undefined,
    discoverTargets,
    discoveryReplay: undefined,
    discoveredTargets: new Set(),
  };
}

function connectionCommand(state: { readonly connection: boolean }, command: CdpCommand): boolean {
  return state.connection || command.connection === true;
}

interface ConnectionState extends TargetRoot {
  readonly session: BrowserSessionState;
  /** Work under a connected agent's authority, settled when the connection was opened. */
  readonly connection: boolean;
  readonly standard?: StandardCdpAttachmentOptions;
  readonly browserTarget?: CdpParameters;
  readonly lineagePages?: Set<string>;
  /**
   * Pages of this lineage the runtime put to sleep: their target ended, the tab did not. Each
   * leaves when the runtime wakes that tab (and the woken target takes its place) or closes it.
   */
  readonly asleepLineage?: Set<string>;
  readonly script?: {
    id: string;
    root: string;
    eventBudget: JsonSizeBudget;
    closing: boolean;
    active: Set<Promise<unknown>>;
  };
  /** The Home says it checks the consent to cookies; until then a connection hears no value. */
  signInConsent: boolean;
  readonly physicalWork: Set<Promise<unknown>>;
  readonly settlement: PromiseWithResolvers<void | "unknown">;
  /** A frame or worker lost its route before answering a script or input. */
  cutOff?: true;
  readonly closed: AbortController;
  readonly pending: Set<(reason: unknown) => void>;
  pendingBytes: number;
  pendingCount: number;
  /** Still counts a print in flight after its channel ends, until the browser answers. */
  printing: number;
  openingChannels: number;
  readonly channels: Map<string, AttachedChannel>;
  /** Page sessions that saw each recent download begin on this connection. */
  downloads?: Map<string, WeakSet<AttachedChannel>>;
  readonly retiredTargets: Map<string, string>;
  /** Target IDs hidden from this connection (an extension's): never in `shownTargets` at once (S4, G1). */
  readonly hiddenTargets: Set<string>;
  /**
   * For a connection: target IDs this state has projected as visible to it (an event's or a
   * reply's `targetInfo`). A terminal event without `targetInfo` reaches a connection only for
   * one of these, its script's root, or a target one of its own channels is on (M1).
   */
  readonly shownTargets: Set<string>;
  readonly aliases: Map<string, TargetRoot>;
  readonly eventListeners: Set<(event: CdpEvent) => void>;
  nextSequence: number;
}

/** How long an agent waits to hear where a page is that set out for one of Opensteer's own. */
const arrivesMs = 2_000;

function originOf(url: string): string {
  return URL.canParse(url) ? new URL(url).origin : url;
}

/** On a session's root, the browser's and the profile's own domains, which need no page (G6). */
const sessionRootDomains =
  /^(?:Browser|SystemInfo|Storage|Extensions|Tracing|IO|Tethering|Memory)\./u;

const standardJsonBudget = { maxBytes: Infinity, maxDepth: 32, maxEntries: 16_384 };

/** Whether any string in a (bounded) CDP value is an address `hides` keeps back. */
function mentionsHiddenUrl(
  value: unknown,
  hides: (url: unknown) => boolean,
  depth: number,
): boolean {
  if (typeof value === "string") return hides(value);
  if (depth > 16 || value === null || typeof value !== "object") return false;
  for (const entry of Array.isArray(value) ? value : Object.values(value))
    if (mentionsHiddenUrl(entry, hides, depth + 1)) return true;
  return false;
}

const defaultLimits: SessionCdpRouterLimits = {
  maxCommandBytes: agentCdpMessageMaxBytes,
  maxEventBytes: agentCdpMessageMaxBytes,
  maxResultBytes: agentCdpMessageMaxBytes,
  internalRuntimeEnableTimeoutMs: 5_000,
};

const browserRootLimit = standardCdpMessageMaxBytes - 4_096;
const maxRetiredTargets = 256;

function readTargetFilter(value: unknown): ConnectionState["discoveryFilter"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64)
    throw new SessionCdpRouterError("bad_command", "Invalid CDP target filter.");
  return value.map((entry: unknown) => {
    const filter = asRecord(entry);
    const { type, exclude } = filter;
    if (
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      (type !== undefined && typeof type !== "string") ||
      (exclude !== undefined && typeof exclude !== "boolean")
    )
      throw new SessionCdpRouterError("bad_command", "Invalid CDP target filter.");
    return {
      ...(type === undefined ? {} : { type }),
      ...(exclude === undefined ? {} : { exclude }),
    };
  });
}

// A tab and its page share one attachment in this browser.
function wantsPages(filter: ConnectionState["discoveryFilter"]): boolean {
  return (
    targetMatchesFilter({ type: "page" }, filter) || targetMatchesFilter({ type: "tab" }, filter)
  );
}

function targetMatchesFilter(
  info: CdpParameters,
  filter: ConnectionState["discoveryFilter"],
): boolean {
  if (!filter) return info.type !== "browser" && info.type !== "tab";
  const match = filter.find((entry) => entry.type === undefined || entry.type === info.type);
  return match !== undefined && !match.exclude;
}

function isWorkerShared(type: unknown): boolean {
  return type === "shared_worker" || type === "service_worker";
}

function resetsThrottling({ method, parameters = {} }: CdpCommand): boolean {
  if (method === "Emulation.setCPUThrottlingRate")
    return parameters.rate === 1 && Object.keys(parameters).length === 1;
  const online = (p: CdpParameters) =>
    p.offline === false &&
    p.latency === 0 &&
    p.downloadThroughput === -1 &&
    p.uploadThroughput === -1;
  if (method === "Network.overrideNetworkState" || method === "Network.emulateNetworkConditions")
    return online(parameters) && Object.keys(parameters).length === 4;
  if (method !== "Network.emulateNetworkConditionsByRule") return false;
  const rules = parameters.matchedNetworkConditions;
  return (
    Object.keys(parameters).length === 1 &&
    Array.isArray(rules) &&
    rules.length === 1 &&
    isPlainObject(rules[0]) &&
    rules[0].urlPattern === "" &&
    online(rules[0]) &&
    Object.keys(rules[0]).length === 5
  );
}

const requestUnavailable = "That request is not available here.";
const maximumSessionFilesPerCommand = 64;
const maximumCookiesPerCommand = 500;
const maximumStandardChannels = 128;
const maximumPdfStreams = 16;
const maximumStreamPart = 4 * 1024 * 1024;
const maximumReplayEvents = 128;
const maximumRecentDownloads = 128;
const maximumUnclaimedPages = 256;

// Meta subset of Playwright 1.62.1 server/macEditingCommands.ts (without Cocoa colons).
// Kept in sync with the self-contained Browser Harness by the router tests.
const macEditingCommands: Readonly<Record<string, string>> = {
  "4:KeyA": "selectAll",
  "4:KeyC": "copy",
  "4:KeyX": "cut",
  "4:KeyV": "paste",
  "4:KeyZ": "undo",
  "12:KeyZ": "redo",
  "4:Backspace": "deleteToBeginningOfLine",
  "4:ArrowUp": "moveToBeginningOfDocument",
  "4:ArrowDown": "moveToEndOfDocument",
  "4:ArrowLeft": "moveToLeftEndOfLine",
  "4:ArrowRight": "moveToRightEndOfLine",
  "12:Backspace": "deleteToBeginningOfLine",
  "12:ArrowUp": "moveToBeginningOfDocumentAndModifySelection",
  "12:ArrowDown": "moveToEndOfDocumentAndModifySelection",
  "12:ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
  "12:ArrowRight": "moveToRightEndOfLineAndModifySelection",
};
const windowsEditingCodes = new Map([
  [8, "Backspace"],
  [37, "ArrowLeft"],
  [38, "ArrowUp"],
  [39, "ArrowRight"],
  [40, "ArrowDown"],
]);

/**
 * A small CDP namespace boundary. It preserves CDP commands and events while
 * replacing physical target/session identifiers with controller-local ones.
 * Target and attachment ownership stay here; page CDP domains are unrestricted.
 */
export class SessionCdpRouter {
  readonly #ports: SessionCdpRouterPorts;
  readonly #backend: BrowserCdpBackend;
  /** Opensteer's own pages, as the Home last told this browser which they are. */
  #own = new OwnPages(new ThisHomeAddressSet(noHomeAddresses));
  /** Each page's address as last reported, and those that set out for one of Opensteer's own. */
  readonly #addresses = new Map<string, string>();
  readonly #leaving = new Map<string, symbol>();
  /** Sessions an agent has let go of that wait for their last answers, and how each ends at once. */
  readonly #ending = new Map<
    AttachedChannel,
    { readonly of: ConnectionState; readonly end: () => Promise<void> }
  >();
  /** After a connection ends by time, the person's page still waits for the physical close. */
  readonly #confirming = new Map<PromiseWithResolvers<void>, string>();
  /** Pages that never answered an agent's last input: it can still count when they go on. */
  readonly #unanswering = new Set<string>();
  /** Pages under a dialog. They answer nothing, but have got that far with all they were sent. */
  readonly #dialogs = new Set<string>();
  readonly #limits: SessionCdpRouterLimits;
  readonly #browserRootLimits: SessionCdpRouterLimits;
  readonly #ownerByTargetId = new Map<string, TargetClaim>();
  readonly #connectionTargetCounts = new Map<string, number>();
  readonly #workByTarget = new Map<string, Set<Promise<unknown>>>();
  #exclusive: ConnectionState | undefined;
  readonly #removeBackendListener: () => void;
  readonly #sessions = new Map<string, ConnectionState>();
  /**
   * The latest target information of pages no session owns yet. A tab the
   * person opens is claimed only after the browser announced it, so its owner
   * hears `Target.targetCreated` when it claims the page.
   */
  readonly #unclaimedPages = new Map<string, CdpParameters>();
  #closed = false;

  constructor(
    backend: BrowserCdpBackend,
    ports: SessionCdpRouterPorts,
    limits: Partial<SessionCdpRouterLimits> = {},
  ) {
    this.#ports = ports;
    this.#backend = backend;
    this.#limits = validateLimits({ ...defaultLimits, ...limits });
    this.#browserRootLimits = {
      maxCommandBytes: browserRootLimit,
      maxEventBytes: browserRootLimit,
      maxResultBytes: browserRootLimit,
      ...limits,
    };
    this.#removeBackendListener = backend.onEvent((method, parameters) => {
      this.#handleBrowserEvent(method, parameters);
    });
  }

  /**
   * `filesRoot` is the only directory whose files this session's page commands
   * may hand to the browser: file inputs and drag data name paths on the
   * Browser Runtime machine, never anywhere else on it.
   */
  registerSession(
    sessionId: string,
    rootTargetId: string,
    resolveTarget: (targetId: string) => Promise<boolean>,
    filesRoot: string,
  ): void {
    this.#assertOpen();
    assertIdentifier(sessionId, "Browser Session ID");
    assertIdentifier(rootTargetId, "CDP target ID");
    if (!this.#ports.isNormalizedAbsolutePath(filesRoot)) {
      throw new TypeError("Browser Session files root must be an absolute normalized path.");
    }
    if (this.#exclusive)
      throw new SessionCdpRouterError(
        "conflict",
        "This browser profile has a whole-context CDP attachment.",
      );
    if (this.#sessions.has(sessionId)) {
      throw new SessionCdpRouterError("conflict", "Browser Session is already registered.");
    }
    this.#assertTargetAvailable(rootTargetId);
    if (this.#ownerByTargetId.has(rootTargetId)) {
      throw new SessionCdpRouterError("conflict", "Root target already belongs to a session.");
    }
    const session: BrowserSessionState = {
      resolveTarget,
      connections: new Set(),
      scripts: new Map(),
      adopting: new Set(),
      exclusiveWorkers: new Set(),
      ledgerDialogEvents: false,
      filesRoot,
      ownedTargetIds: new Set([rootTargetId]),
      rootTargetId,
      sessionId,
    };
    this.#sessions.set(sessionId, this.#openConnection(session));
    this.#ownerByTargetId.set(rootTargetId, { sessionId });
    this.#unclaimedPages.delete(rootTargetId);
  }

  /**
   * Ends a session's routing. `abandon` gives up the targets' claim of work still in flight, for
   * a session whose channel was lost while its pages are kept: that work's outcome is already
   * unknown to its sender, its replies reach no connection, and the same session may register
   * the targets again at once.
   */
  async unregisterSession(sessionId: string, confirm = false, abandon = false): Promise<void> {
    const state = this.#sessions.get(sessionId);
    if (!state) return;
    this.#sessions.delete(sessionId);
    const connections = [...state.session.connections];
    for (const connection of connections) this.#closeConnection(connection);
    for (const targetId of state.session.ownedTargetIds) {
      this.#ownerByTargetId.delete(targetId);
      if (abandon) this.#workByTarget.delete(targetId);
    }
    if (confirm) await Promise.all(connections.map((connection) => connection.settlement.promise));
  }

  get hasExclusiveContextClient(): boolean {
    return this.#exclusive !== undefined;
  }

  openStandardClient(
    sessionId: string,
    options: StandardCdpAttachmentOptions,
  ): StandardCdpAttachment {
    this.#assertOpen();
    const session = this.#requireSession(sessionId);
    if (
      options.wholeContext &&
      (!this.#backend.dedicatedContext || this.#sessions.size !== 1 || this.#exclusive)
    )
      throw new SessionCdpRouterError(
        "forbidden",
        "Whole-context CDP requires an exclusive saved profile.",
      );
    if (options.lineage) this.#assertOwnedTarget(session, options.lineage.seedTargetId);
    const state = this.#openConnection(session.session, options);
    if (options.wholeContext) this.#exclusive = state;
    return {
      signal: state.closed.signal,
      settled: state.settlement.promise,
      send: (command, beforeActivity, submitted) => {
        const send = () => this.#send(state, command, beforeActivity, submitted);
        const page =
          command.method === "Page.getFrameTree" && command.sessionId
            ? state.channels.get(command.sessionId)
            : undefined;
        return page?.connection ? trackPromise((page.frameTrees ??= new Set()), send) : send();
      },
      onEvent: (listener) => this.#observe(state, listener),
      attachedTargetId: (id) => this.#attachedTargetId(state, id),
      close: () => this.#closeConnection(state),
    };
  }

  #openConnection(
    session: BrowserSessionState,
    standard?: StandardCdpAttachmentOptions,
    script?: ConnectionState["script"],
    connection = standard?.connection === true,
  ): ConnectionState {
    const state: ConnectionState = {
      session,
      signInConsent: standard?.signInConsent === true,
      connection,
      ...(standard
        ? {
            standard,
            browserTarget: Object.freeze({
              targetId: `browser_${session.sessionId}`,
              type: "browser",
              title: "",
              url: "",
              attached: true,
              canAccessOpener: false,
            }),
          }
        : {}),
      ...(standard?.lineage
        ? { lineagePages: new Set([standard.lineage.seedTargetId]), asleepLineage: new Set() }
        : {}),
      ...(script ? { script } : {}),
      physicalWork: new Set(),
      settlement: Promise.withResolvers(),
      closed: new AbortController(),
      pending: new Set(),
      pendingBytes: 0,
      pendingCount: 0,
      printing: 0,
      openingChannels: 0,
      channels: new Map(),
      retiredTargets: new Map(),
      hiddenTargets: new Set(),
      shownTargets: new Set(),
      aliases: new Map(),
      ...targetRoot(standard === undefined),
      eventListeners: new Set(),
      nextSequence: 1,
    };
    session.connections.add(state);
    if (connection) {
      if (state.lineagePages)
        for (const targetId of state.lineagePages) this.#retainConnectionTarget(targetId);
      if (state.script) this.#retainConnectionTarget(state.script.root);
    }
    return state;
  }

  #retainConnectionTarget(targetId: string): void {
    const next = (this.#connectionTargetCounts.get(targetId) ?? 0) + 1;
    this.#connectionTargetCounts.set(targetId, next);
    if (next === 1) this.#backend.setConnectionControlled?.(targetId, true);
  }

  #releaseConnectionTarget(targetId: string): void {
    const count = this.#connectionTargetCounts.get(targetId);
    if (!count) return;
    if (count === 1) {
      this.#connectionTargetCounts.delete(targetId);
      this.#backend.setConnectionControlled?.(targetId, false);
    } else {
      this.#connectionTargetCounts.set(targetId, count - 1);
    }
  }

  #closeConnection(state: ConnectionState): void {
    if (state.closed.signal.aborted) return;
    const error = new SessionCdpRouterError("not_found", "CDP connection closed.");
    state.closed.abort(error);
    rejectPending(state.pending, error);
    state.session.connections.delete(state);
    if (state.script) {
      state.session.scripts.delete(state.script.id);
      if (state.connection) this.#releaseConnectionTarget(state.script.root);
    }
    if (state.connection && state.lineagePages) {
      for (const targetId of state.lineagePages) this.#releaseConnectionTarget(targetId);
      state.lineagePages.clear();
    }
    state.autoAttached = undefined;
    state.autoReady = undefined;
    state.discoveryReplay = undefined;
    state.discoveredTargets.clear();
    state.shownTargets.clear();
    state.hiddenTargets.clear();
    state.eventListeners.clear();
    for (const aliasId of state.aliases.keys()) this.#detachRootAlias(state, aliasId);
    state.retiredTargets.clear();
    for (const attached of state.channels.values()) void this.#endChannel(state, attached);
    if (this.#exclusive === state) {
      for (const targetId of state.session.exclusiveWorkers) this.#releaseTarget(targetId);
    }
    const release = (end?: void | "unknown") => {
      if (this.#exclusive === state) this.#exclusive = undefined;
      state.settlement.resolve(end ?? (state.cutOff ? "unknown" : undefined));
    };
    if (state.physicalWork.size) void this.#lastCommands(state).then(release);
    else release();
  }

  /** The one end of all a connection left open: by the browser's answers, or by time. */
  async #lastCommands(state: ConnectionState): Promise<void | "unknown"> {
    if (await inTime(Promise.allSettled(state.physicalWork), lastCommandsMs)) return;
    await inTime(this.#endByTime(state), endingMs);
    return "unknown";
  }

  async #endByTime(state: ConnectionState): Promise<void> {
    const sessions = [...this.#ending].filter(([, { of }]) => of === state);
    // A frame or worker still needs its parent to reach its own script.
    await Promise.all(sessions.map(([attached]) => this.#stopScript(attached)));
    const closing = sessions.map(([attached, { end }]) => {
      // The browser can confirm the close directly or by removing the target.
      const closed = Promise.withResolvers<void>();
      this.#confirming.set(closed, attached.physicalTargetId);
      this.#ending.delete(attached);
      void end().then(closed.resolve, closed.reject);
      attached.replies.end();
      return closed.promise.finally(() => {
        this.#confirming.delete(closed);
      });
    });
    await Promise.all(closing);
  }

  async #stopScript(attached: AttachedChannel): Promise<void> {
    // A page that answers runs no script of this session, and stopping one would stop the page's
    // own next one; under a dialog it would stop what your answer sets off. Any other is stopped
    // before its session goes: nobody could then.
    const mayStop = () =>
      attached.scripts.size > 0 &&
      !this.#dialogs.has(attached.physicalTargetId) &&
      !(attached.dialogPageId && this.#dialogs.has(attached.dialogPageId));
    if (
      mayStop() &&
      !(await inTime(attached.channel.send("Runtime.getIsolateId"), idleMs)) &&
      mayStop()
    )
      await inTime(attached.channel.send("Runtime.terminateExecution"), idleMs);
  }

  #dialogChanged(targetId: string, method: string): void {
    if (method === "Page.javascriptDialogClosed") return void this.#dialogs.delete(targetId);
    this.#dialogs.add(targetId);
    this.#unanswering.delete(targetId);
  }

  /** An input nobody got an answer to can still count, and a second one beside it would be one too many. */
  async #assertAnswering(targetId: string, channel: CdpChannel, signal: AbortSignal) {
    if (!this.#unanswering.has(targetId)) return;
    // Any answer is one: a page that has crashed says so, and then nothing it was sent counts.
    const answer = channel.send("Page.getFrameTree").catch(() => undefined);
    await withTimeout(answer, answersMs, { signal, timeoutError: () => new PageNotAnswering() });
    signal.throwIfAborted();
    this.#unanswering.delete(targetId);
  }

  #trackPhysicalWork<T>(state: ConnectionState, start: () => Promise<T>): Promise<T> {
    return trackPromise(state.physicalWork, start);
  }

  /**
   * This Home's addresses and its Account's, from the attach ticket or a route change: from now on
   * no agent here is given a page on one (`OwnPages`), and a browser the Home owns loads none of
   * the Home's (G1). Settles once the browser refuses those.
   */
  async setHomeAddresses(home: ThisHomeAddresses): Promise<void> {
    const set = new ThisHomeAddressSet(home);
    this.#own = new OwnPages(set);
    await this.#backend.setHomeAddresses?.(set, (targetId) => this.#setOut(targetId));
  }

  /** A page sets out for one of Opensteer's own: the agents leave it before it loads. */
  async #setOut(targetId: string): Promise<void> {
    this.#leaving.set(targetId, Symbol(targetId));
    const left = [...this.#sessions.values()].map(({ session }) =>
      this.#leaveToPerson(session, targetId),
    );
    for (const [attached, { end }] of this.#ending)
      if (attached.physicalTargetId === targetId) left.push(end());
    for (const [closed, id] of this.#confirming) if (id === targetId) left.push(closed.promise);
    await Promise.all(left);
  }

  /**
   * Refuses an agent a page that is on one of Opensteer's own, or on its way there. One that set
   * out may never arrive, stopped or answered with a file: a page under way answers nothing until
   * it is somewhere, so its answer says where it is, however long the way took.
   */
  async #assertNotWithPerson(targetId: string, channel: CdpChannel, signal: AbortSignal) {
    const gone = () => new SessionCdpRouterError("not_found", pageUnavailable);
    if (this.#own.hides(this.#addresses.get(targetId))) throw gone();
    const leaving = this.#leaving.get(targetId);
    if (!leaving) return;
    const { frameTree } = asRecord(
      await withTimeout(channel.send("Page.getFrameTree"), arrivesMs, {
        signal,
        timeoutError: gone,
      }),
    );
    const { url } = asRecord(asRecord(frameTree).frame);
    if (typeof url !== "string" || this.#own.hides(url) || this.#leaving.get(targetId) !== leaving)
      throw gone();
    this.#leaving.delete(targetId);
  }

  /**
   * An address kept from an agent's work: one of Opensteer's own pages, from any agent's; an
   * extension's, from a connected agent's. The runtime's own commands ask it too.
   */
  hides(url: unknown, connection: boolean): boolean {
    return this.#own.hides(url) || (connection && isExtensionUrl(url));
  }

  /** The person is on one of Opensteer's own pages: every agent's session there ends, at once. */
  async #leaveToPerson(session: BrowserSessionState, targetId: string): Promise<void> {
    const ended: (Promise<void> | undefined)[] = [];
    for (const connection of session.connections)
      for (const attached of connection.channels.values()) {
        if (attached.physicalTargetId !== targetId) continue;
        attached.extensionIsolation?.markCompromised();
        ended.push(this.#endChannel(connection, attached, true, true));
      }
    await Promise.all(ended);
  }

  /** Every cookie of the profile goes but the person's sign-in to Opensteer. */
  async #clearCookies(
    method: string,
    parameters: CdpParameters | undefined,
    send: (method: string, parameters?: CdpParameters) => Promise<unknown>,
  ): Promise<unknown> {
    const [read, write] = method.startsWith("Storage.")
      ? ["Storage.getCookies", "Storage.setCookies"]
      : ["Network.getAllCookies", "Network.setCookies"];
    // Theirs are never taken out, so nothing that breaks off half way can lose them.
    if (this.#own.home.empty) return send(method, parameters);
    const before = await send(read!, parameters);
    const cookies = this.#own.expired(before);
    if (cookies.length === 0) return {};
    const drop = (some: typeof cookies) => send(write!, { ...parameters, cookies: some });
    for (let from = 0; from < cookies.length; from += maximumCookiesPerCommand) {
      const some = cookies.slice(from, from + maximumCookiesPerCommand);
      // A browser takes all of a list or none: one it can't name again keeps no other from going.
      await drop(some).catch(async () => {
        for (const cookie of some) await drop([cookie]).catch(() => undefined);
      });
    }
    // It may also take one and mean another, so what is left tells.
    if (this.#own.anySurvive(before, await send(read!, parameters)))
      throw new SessionCdpRouterError("conflict", "Some cookies could not be cleared.");
    return {};
  }

  /** What a command that reads or clears the profile's cookies came to, the person's left out. */
  async #sendKeepingOwn(
    method: string,
    parameters: CdpParameters | undefined,
    send: (method: string, parameters?: CdpParameters) => Promise<unknown>,
  ): Promise<unknown> {
    if (clearsAllCookies.has(method)) return this.#clearCookies(method, parameters, send);
    return this.#own.without(await send(method, parameters));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#removeBackendListener();
    this.#unclaimedPages.clear();
    await Promise.all(
      [...this.#sessions.keys()].map((sessionId) => this.unregisterSession(sessionId)),
    );
    for (const attached of this.#ending.keys())
      if (attached.channel instanceof ChildCdpChannel) attached.replies.end("cutOff");
  }

  listOwnedTargets(sessionId: string): readonly string[] {
    return [...this.#requireSession(sessionId).session.ownedTargetIds];
  }

  releaseTarget(sessionId: string, targetId: string, asleep = false): void {
    // A page the runtime puts to sleep keeps its place in each lineage that holds it, for its own
    // wake to take over; any other release (a close, a failed wake) ends that place.
    for (const connection of this.#sessions.get(sessionId)?.session.connections ?? []) {
      if (asleep && connection.lineagePages?.has(targetId)) connection.asleepLineage?.add(targetId);
      else if (!asleep) connection.asleepLineage?.delete(targetId);
    }
    if (this.#ownerByTargetId.get(targetId)?.sessionId === sessionId) this.#releaseTarget(targetId);
  }

  /**
   * Makes a page the session's, reachable by its agents, and by an agent confined to `openerId`.
   * This, `claimPopup` and the session's own root and `Target.createTarget` are the only ways a
   * page becomes a session's.
   *
   * `woke` is given only by the runtime's own wake of a tab it put to sleep, from its own record of
   * that tab: `from` is the slept target, `itself` whether the tab itself woke (not a fresh page
   * opened at its address). Then the woken target takes the slept one's place in each lineage that
   * held it. Nothing a page can set decides this.
   */
  claimTarget(
    sessionId: string,
    targetId: string,
    openerId?: string,
    woke?: { readonly from: string; readonly itself: boolean },
  ): string | undefined {
    this.#assertOpen();
    assertIdentifier(targetId, "CDP target ID");
    const state = this.#requireSession(sessionId);
    return this.#claimTarget(state, targetId, { openerId, woke }).creatorAttachmentId;
  }

  /**
   * Makes a popup its opener's session's as it is created, before its page arrives: whatever is
   * confined to the opener, an agent or a script, reaches it too. It does not end with its opener.
   * `onEnd` is told when the claim ends, as it does if the popup closes before its page arrives.
   */
  claimPopup(sessionId: string, targetId: string, openerId: string, onEnd?: () => void): void {
    this.#assertOpen();
    assertIdentifier(targetId, "CDP target ID");
    const claim = this.#claimTarget(this.#requireSession(sessionId), targetId, {
      openerId,
      scriptParentId: openerId,
    });
    if (onEnd) claim.onEnd = onEnd;
  }

  /**
   * Uses the ledger's single dialog observation for every attached channel.
   * Separate CDP subscriptions can deliver the same opening at different times;
   * assigning its identity here from another subscription could name a later dialog.
   */
  useDialogEvents(
    sessionId: string,
  ): (
    targetId: string,
    method: "Page.javascriptDialogOpening" | "Page.javascriptDialogClosed",
    parameters: CdpParameters,
  ) => void {
    const state = this.#requireSession(sessionId);
    state.session.ledgerDialogEvents = true;
    return (targetId, method, parameters) => {
      this.#dialogChanged(targetId, method);
      for (const connection of state.session.connections) {
        for (const attached of connection.channels.values()) {
          if (attached.physicalTargetId === targetId && attached.pageEnabled) {
            this.#appendEvent(connection, method, parameters, attached.virtualSessionId);
          }
        }
      }
    };
  }

  openScriptAttachment(
    sessionId: string,
    id: string,
    root: string,
    eventBudget: JsonSizeBudget,
    onEvent: (event: CdpEvent) => void,
    options: { readonly connection?: boolean } = {},
  ): void {
    const session = this.#requireSession(sessionId);
    this.#assertOwnedTarget(session, root);
    if (session.session.scripts.has(id))
      throw new SessionCdpRouterError("conflict", "Browser script attachment already exists.");
    if (session.session.scripts.size >= 128)
      throw new SessionCdpRouterError("too_large", "Too many browser script attachments.", {
        unsent: true,
      });
    const state = this.#openConnection(
      session.session,
      undefined,
      { id, root, eventBudget, closing: false, active: new Set() },
      options.connection === true,
    );
    session.session.scripts.set(id, state);
    this.#observe(state, onEvent);
  }

  async closeScriptAttachment(
    sessionId: string,
    id: string,
    cleanup: Promise<unknown>,
  ): Promise<void> {
    const state = this.#sessions.get(sessionId)?.session.scripts.get(id);
    if (!state?.script || state.script.closing) return;
    state.script.closing = true;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([cleanup, ...state.script.active]),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 5_000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      this.#closeConnection(state);
    }
  }

  assertScriptTarget(sessionId: string, attachmentId: string, targetId?: string): void {
    const state = this.#commandState(sessionId, attachmentId);
    if (targetId !== undefined) this.#assertOwnedTarget(state, targetId);
  }

  #commandState(sessionId: string, attachmentId?: string): ConnectionState {
    const state = this.#requireSession(sessionId);
    if (!attachmentId) return state;
    const script = state.session.scripts.get(attachmentId);
    if (!script || script.script?.closing)
      throw new SessionCdpRouterError("not_found", "Browser script attachment ended.", {
        unsent: true,
      });
    return script;
  }

  /** The page an agent's attached CDP session drives, or null when it is not attached here. */
  attachedTargetId(sessionId: string, cdpSessionId: string, attachmentId?: string): string | null {
    const state = this.#sessions.get(sessionId);
    return this.#attachedTargetId(
      attachmentId ? state?.session.scripts.get(attachmentId) : state,
      cdpSessionId,
    );
  }

  #attachedTargetId(state: ConnectionState | undefined, cdpSessionId: string): string | null {
    let attached = state?.channels.get(cdpSessionId);
    while (attached?.channel instanceof ChildCdpChannel) {
      const parent: CdpChannel = attached.channel.parent;
      attached = [...(state?.channels.values() ?? [])].find(
        (candidate) => candidate.channel === parent,
      );
    }
    return attached?.physicalTargetId ?? state?.retiredTargets.get(cdpSessionId) ?? null;
  }

  /** Retains the actual Input handler for cleanup after an admitted agent press. */
  inputChannel(sessionId: string, command: CdpCommand): CdpChannel {
    this.#assertOpen();
    const state = this.#commandState(sessionId, command.scriptAttachmentId);
    validateCommand(command, this.#sessionLimits(state).maxCommandBytes);
    return this.#admitAttachedCommand(state, command).channel;
  }

  /**
   * Refuses exactly what `send` would refuse of an agent's command to one of
   * its attached pages, without sending it, for a command the caller applies
   * to that page through a session of its own. The signal aborts when the
   * agent's session ends, as `send` would then answer.
   */
  admitPageCommand(sessionId: string, command: CdpCommand): AbortSignal {
    this.#assertOpen();
    const state = this.#commandState(sessionId, command.scriptAttachmentId);
    validateCommand(command, this.#sessionLimits(state).maxCommandBytes);
    return this.#admitAttachedCommand(state, command).ended.signal;
  }

  /** Refuses exactly what `send` would refuse of a result the caller produced itself. */
  admitPageResult(result: unknown, budget?: JsonSizeBudget): void {
    this.#assertResultSize(result, this.#limits.maxResultBytes, budget);
  }

  #assertResultSize(
    result: unknown,
    maxResultBytes: number,
    budget?: JsonSizeBudget,
    method?: string,
  ): void {
    const tooLarge = budget
      ? boundedJsonSize(result, {
          ...budget,
          maxBytes: Math.min(maxResultBytes, budget.maxBytes),
        }) === undefined
      : serializedBytes(result) > maxResultBytes;
    if (tooLarge)
      throw new SessionCdpRouterError(
        "too_large",
        answerTooLargeMessage(
          result,
          Math.min(maxResultBytes, budget?.maxBytes ?? Infinity),
          budget ?? standardJsonBudget,
          method,
        ),
        { answerTooLarge: true },
      );
  }

  /**
   * Refuses exactly what `send` would refuse of an agent's
   * `Target.createTarget`, without sending it, for a tab the caller opens
   * blank and then loads at `url` itself.
   */
  admitCreateTarget(sessionId: string, command: CdpCommand): void {
    this.#assertOpen();
    const state = this.#commandState(sessionId, command.scriptAttachmentId);
    validateCommand(command, this.#sessionLimits(state).maxCommandBytes);
    this.#assertNotOwn(command);
    assertSafeNavigationUrl(
      command.parameters?.url,
      true,
      true,
      !connectionCommand(state, command),
    );
  }

  onEvent(sessionId: string, listener: (event: CdpEvent) => void): () => void {
    return this.#observe(this.#requireSession(sessionId), listener);
  }

  #observe(state: ConnectionState, listener: (event: CdpEvent) => void): () => void {
    state.closed.signal.throwIfAborted();
    state.eventListeners.add(listener);
    return () => state.eventListeners.delete(listener);
  }

  async send(
    sessionId: string,
    command: CdpCommand,
    beforeActivity?: (targetId: string) => void,
  ): Promise<unknown> {
    return this.#send(
      this.#commandState(sessionId, command.scriptAttachmentId),
      command,
      beforeActivity,
    );
  }

  async #send(
    state: ConnectionState,
    command: CdpCommand,
    beforeActivity?: (targetId: string) => void,
    submitted?: () => boolean,
  ): Promise<unknown> {
    this.#assertOpen();
    state.closed.signal.throwIfAborted();
    const bytes = validateCommand(command, this.#sessionLimits(state).maxCommandBytes);
    if (command.signInConsent) state.signInConsent = true;
    if (state.script) {
      const operation = this.#dispatch(state, command, beforeActivity);
      state.script.active.add(operation);
      try {
        return await operation;
      } finally {
        state.script.active.delete(operation);
      }
    }
    if (!state.standard) return this.#dispatch(state, command, beforeActivity);
    if (
      state.pendingBytes + bytes > standardCdpBufferedMaxBytes ||
      state.pendingCount >= standardCdpMaxPending
    )
      throw new SessionCdpRouterError(
        "too_large",
        "CDP connection has too many commands in flight.",
        { unsent: true },
      );
    state.pendingBytes += bytes;
    state.pendingCount++;
    try {
      const alias = command.sessionId ? state.aliases.get(command.sessionId) : undefined;
      return await whileOpen(
        state.pending,
        (release) =>
          this.#trackPhysicalWork(state, async () => {
            // A transport that reports its own write can still be checking
            // authority after channel.send starts. Keep that wait cancellable.
            const result = await this.#dispatch(
              state,
              command,
              beforeActivity,
              alias,
              submitted ? undefined : release,
            );
            if (alias?.aliasId && !state.aliases.has(alias.aliasId))
              throw new SessionCdpRouterError("not_found", "Browser CDP session detached.");
            return result;
          }),
        submitted,
      );
    } finally {
      state.pendingBytes -= bytes;
      state.pendingCount--;
    }
  }

  async #dispatch(
    state: ConnectionState,
    command: CdpCommand,
    beforeActivity?: (targetId: string) => void,
    alias?: TargetRoot,
    release?: () => void,
  ): Promise<unknown> {
    if (alias) {
      const { sessionId: _aliasId, ...rootCommand } = command;
      command = rootCommand;
    }
    this.#assertScope(state, command);
    // Clients reset throttling before changing media features. The shared browser stays as it is.
    if (state.standard && command.sessionId && resetsThrottling(command)) {
      const page = state.channels.get(command.sessionId);
      if (page && !page.parentSessionId)
        return command.method === "Network.emulateNetworkConditionsByRule"
          ? { ruleIds: [this.#ports.uuid()] }
          : {};
    }
    if (state.standard && command.parameters?.browserContextId !== undefined) {
      const { browserContextId, ...parameters } = command.parameters;
      if (browserContextId !== state.session.sessionId)
        throw new SessionCdpRouterError(
          "forbidden",
          "CDP command requested another browser context.",
        );
      command = { ...command, parameters };
    }
    // The browser keeps its own download destination and audit settings.
    if (state.standard) {
      if (command.method === "Target.createBrowserContext")
        throw new SessionCdpRouterError(
          "forbidden",
          "This browser already has its context. Open a page in it: browser.contexts()[0].newPage() in Playwright, browser.newPage() in Puppeteer.",
        );
      if (
        !command.sessionId &&
        command.method === "Browser.setDownloadBehavior" &&
        command.parameters?.behavior === "allowAndName" &&
        command.parameters.eventsEnabled === true
      ) {
        (alias ?? state).downloadEvents = true;
        return {};
      }
      if (
        command.sessionId &&
        (command.method === "Audits.enable" || command.method === "Audits.disable")
      ) {
        const page = state.channels.get(command.sessionId);
        if (page && (!page.parentSessionId || page.isFrame)) return {};
      }
    }
    this.#assertAllowed(state, command);
    this.#backend.assertScope?.(command.method, command.parameters ?? {});
    // A command that needs a page names a page session (G6): neither a script nor a Run's relay on
    // the session's root has its root command run in whatever page a browser would pick (Electron's
    // first page: the person's own tab, or another task's). On a session's root the browser's and
    // the profile's own domains go without one; a script keeps its narrower list.
    if (
      !state.standard &&
      !command.sessionId &&
      !command.method.startsWith("Target.") &&
      command.method !== "Browser.getVersion" &&
      (state.script
        ? !(this.#backend.dedicatedContext && contextScopedCdpMethods.has(command.method))
        : !sessionRootDomains.test(command.method))
    )
      throw new SessionCdpRouterError(
        "forbidden",
        "CDP command is outside this browser attachment.",
      );
    if (
      [
        "Browser.close",
        "Browser.crash",
        "Browser.crashGpuProcess",
        "Target.exposeDevToolsProtocol",
        "Browser.setDockTile",
        "Target.createBrowserContext",
        "Target.disposeBrowserContext",
        "Target.setRemoteLocations",
        "Browser.executeBrowserCommand",
      ].includes(command.method)
    )
      throw new SessionCdpRouterError(
        "forbidden",
        state.connection
          ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
          : `${command.method} would reach the shared browser engine or runtime control channel.`,
      );
    if (
      command.method === "Target.attachToBrowserTarget" &&
      (!state.standard || command.sessionId || alias)
    )
      throw new SessionCdpRouterError(
        "forbidden",
        state.standard
          ? "Open a browser CDP session from the connection root."
          : connectionMethodRefusal(command.method, command.sessionId !== undefined, false),
      );

    if (state.standard) {
      if (command.sessionId && !state.channels.has(command.sessionId))
        throw new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
          unsent: true,
        });
      if (command.method === "Opensteer.fillLogin" || command.method === "Opensteer.fillCard")
        throw new SessionCdpRouterError(
          "forbidden",
          state.connection
            ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
            : "Saved login and card fills use browser_use on the personal hosting Mac. Open the approved tab there and call page.cdp.",
        );
      if (contextScopedCdpMethods.has(command.method)) {
        if (this.#outsideStandardLists(state, command))
          throw new SessionCdpRouterError(
            "forbidden",
            state.connection
              ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
              : `${command.method} requires a whole browser context grant.`,
          );
        if (command.method === "Browser.setDownloadBehavior") {
          throw new SessionCdpRouterError(
            "forbidden",
            state.connection
              ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
              : "Remote CDP cannot configure browser download destinations.",
          );
        }
        if (command.method === "Browser.cancelDownload")
          throw new SessionCdpRouterError(
            "forbidden",
            state.connection
              ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
              : "Remote CDP does not manage browser downloads.",
          );
        const result = await this.#sendKeepingOwn(command.method, command.parameters, (m, p) =>
          this.#backend.send(m, p),
        );
        this.#assertResultSize(
          result,
          this.#sessionLimits(state).maxResultBytes,
          command.replyBudget ?? standardJsonBudget,
          command.method,
        );
        return result;
      }
      if (this.#outsideStandardLists(state, command))
        throw new SessionCdpRouterError(
          "forbidden",
          state.connection
            ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
            : `${command.method} cannot be scoped to this CDP attachment.`,
        );
    } else {
      if (command.method === "Browser.setDownloadBehavior")
        throw new SessionCdpRouterError(
          "forbidden",
          state.connection
            ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
            : "Remote CDP cannot configure browser download destinations.",
        );
      if (command.method === "Browser.cancelDownload")
        throw new SessionCdpRouterError(
          "forbidden",
          state.connection
            ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
            : "Remote CDP does not manage browser downloads.",
        );
    }
    if (this.#backend.scopeParameters && command.sessionId) {
      command = {
        ...command,
        parameters: await this.#backend.scopeParameters(command.method, command.parameters ?? {}),
      };
      state.closed.signal.throwIfAborted();
    }
    // The nested send installs its own close listener. Its reply, including
    // an uncertain write, must also be the enclosing command's answer.
    if (command.method === "Target.sendMessageToTarget") release?.();
    const targetRouting = [
      "Target.attachToTarget",
      "Target.getTargets",
      "Target.getTargetInfo",
      "Target.getBrowserContexts",
      "Target.createTarget",
      "Target.closeTarget",
      "Target.activateTarget",
      "Target.setDiscoverTargets",
    ].includes(command.method);
    // Extensions belong to the profile's browser, so a page's session reaches
    // them as the browser target does.
    const result = command.method.startsWith("Extensions.")
      ? await this.#sendExtensionsCommand(state, command)
      : targetRouting
        ? await this.#sendTargetCommand(state, command, alias)
        : command.sessionId
          ? await this.#sendAttachedCommand(state, command, beforeActivity, release)
          : command.method.startsWith("Target.")
            ? await this.#sendTargetCommand(state, command, alias)
            : await this.#sendKeepingOwn(command.method, command.parameters, (m, p) =>
                this.#backend.send(m, p),
              );
    this.#assertResultSize(
      result,
      this.#sessionLimits(state).maxResultBytes,
      command.replyBudget ?? (state.standard ? standardJsonBudget : undefined),
      command.method,
    );
    return result;
  }

  #sendExtensionsCommand(state: ConnectionState, command: CdpCommand): Promise<unknown> {
    if (connectionCommand(state, command))
      throw new SessionCdpRouterError(
        "forbidden",
        connectionMethodRefusal(command.method, command.sessionId !== undefined),
      );
    if (
      isExtensionMutationCommand(command.method, command.parameters) &&
      command.manageExtensions !== true
    )
      throw new SessionCdpRouterError("forbidden", extensionManagementRefusal);
    if (command.parameters) this.#assertScope(state, command);
    let parameters = command.parameters;
    let attachedTargetId: string | undefined;
    if (command.sessionId !== undefined) {
      const attached = this.#admitAttachedCommand(state, command);
      attachedTargetId = attached.physicalTargetId;
    }
    if (command.method === "Extensions.triggerAction") {
      if (parameters?.targetId !== undefined) {
        if (typeof parameters.targetId !== "string" || !parameters.targetId) {
          throw new SessionCdpRouterError(
            "bad_command",
            "Extensions.triggerAction targetId must be a non-empty string.",
          );
        }
      } else {
        const defaultTargetId =
          attachedTargetId ?? state.script?.root ?? state.session.rootTargetId;
        if (!defaultTargetId || !this.#canReach(state, defaultTargetId)) {
          throw new SessionCdpRouterError(
            "not_found",
            "No Browser Session tab is available for Extensions.triggerAction.",
          );
        }
        parameters = { ...parameters, targetId: defaultTargetId };
      }
    }
    if (!this.#backend.extensions)
      throw new SessionCdpRouterError(
        "bad_command",
        "This browser keeps no extensions: they live in the desktop app's saved profiles.",
      );
    return this.#backend.send(command.method, parameters);
  }

  async #sendTargetCommand(
    state: ConnectionState,
    command: CdpCommand,
    root: TargetRoot = state,
  ): Promise<unknown> {
    const parameters = command.parameters ?? {};
    const connection = connectionCommand(state, command);
    switch (command.method) {
      case "Target.attachToBrowserTarget": {
        this.#assertChannelCapacity(state);
        const sessionId = `cdp_${this.#ports.uuid()}`;
        state.aliases.set(sessionId, targetRoot(false, sessionId));
        return { sessionId };
      }
      case "Target.getTargets": {
        const response = await this.#ownedTargetInfos(state, parameters, connection);
        if (state.standard) return { targetInfos: response.targetInfos };
        // A connection's script is told only its own root, never another of its session's pages.
        if (state.connection && state.script)
          return { ...response, rootTargetId: state.script.root };
        const root = state.script?.root ?? state.session.rootTargetId;
        const current = this.#ownerByTargetId.get(root);
        const rootTargetId =
          current && current.sessionId !== state.session.sessionId
            ? state.session.ownedTargetIds.values().next().value
            : root;
        return { ...response, rootTargetId };
      }
      case "Target.sendMessageToTarget": {
        const virtualSessionId = requiredString(parameters, "sessionId");
        const attached = state.channels.get(virtualSessionId);
        if (!attached || (root.aliasId && attached.rootAlias !== root))
          throw new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
            unsent: true,
          });
        const nested = decodeNestedCdpMessage(parameters.message);
        if (!nested) throw new SessionCdpRouterError("bad_command", invalidNestedMessageRefusal);
        const result = await this.#send(state, {
          method: this.#nestedMethod(state, nested.method),
          parameters: nested.params ?? {},
          ...(command.replyBudget ? { replyBudget: command.replyBudget } : {}),
          ...(command.connection ? { connection: true as const } : {}),
          ...(command.manageExtensions ? { manageExtensions: true as const } : {}),
          sessionId: virtualSessionId,
        });
        if (!root.aliasId || state.aliases.has(root.aliasId))
          this.#nestedReply(state, virtualSessionId, { id: nested.id, result }, root.aliasId);
        return {};
      }
      case "Target.getBrowserContexts":
        // A connection is told of no browser context: another profile's would be outside it.
        if (state.standard || connection) return { browserContextIds: [] };
        return this.#backend.send(command.method, parameters);
      case "Target.getTargetInfo": {
        if (state.browserTarget && !command.sessionId && parameters.targetId === undefined)
          return { targetInfo: state.browserTarget };
        const targetId = requiredTargetId(parameters);
        const claim = this.#assertOwnedTarget(state, targetId);
        return this.#readTargetInfo(state, targetId, claim, parameters, connection);
      }
      case "Target.createTarget": {
        assertSafeNavigationUrl(parameters.url, true, true, !connection);
        const response = asRecord(await this.#backend.send(command.method, parameters));
        const targetId = readString(response, "targetId");
        if (!targetId) {
          throw new SessionCdpRouterError("bad_command", "Browser did not return a target ID.");
        }
        // A session that ended while the tab opened has already closed its
        // pages; this one would outlive it in a profile other sessions share.
        if (!this.#sessions.has(state.session.sessionId) || state.closed.signal.aborted) {
          if (!this.#ownerByTargetId.has(targetId))
            await this.#backend.send("Target.closeTarget", { targetId }).catch(() => undefined);
          throw new SessionCdpRouterError("not_found", "Browser Session is not registered.");
        }
        const claim = this.#claimTarget(state, targetId, {
          parentId: state.script?.root,
          attachPage: !state.standard,
        });
        if (state.standard) {
          state.session.adopting.add(targetId);
          let adopted = false;
          try {
            try {
              adopted = !state.standard.adoptTarget || (await state.standard.adoptTarget(targetId));
            } finally {
              state.session.adopting.delete(targetId);
            }
            if (!adopted)
              throw new SessionCdpRouterError(
                "not_found",
                "The new browser page could not be adopted.",
              );
            this.#assertCurrentClaim(state, targetId, claim);
            for (const connection of state.session.connections)
              for (const subscriber of this.#targetRoots(connection))
                if (subscriber !== root)
                  void this.#autoAttachTarget(connection, targetId, undefined, subscriber)?.catch(
                    () => undefined,
                  );
            // Adoption is a session outcome. A lost client or failed auto-attach must not close it.
            await this.#autoAttachTarget(state, targetId, undefined, root)?.catch(() => undefined);
          } catch (error) {
            if (!adopted && this.#ownerByTargetId.get(targetId) === claim) {
              await this.#closeTarget(targetId, claim, {}).catch(() => undefined);
              if (this.#ownerByTargetId.get(targetId) === claim) {
                this.#releaseTarget(targetId);
                if (state.standard.recoverUnadoptedTarget)
                  await this.#trackTargetWork(targetId, () =>
                    state.standard!.recoverUnadoptedTarget!(targetId),
                  );
              }
            }
            throw error;
          }
        }
        // S-1: a connection's own new page is shown to it by this reply.
        if (state.connection) this.#setTargetVisibility(state, targetId, true);
        return response;
      }
      case "Target.attachToTarget": {
        const targetId = requiredTargetId(parameters);
        if (state.lineagePages) this.#assertOwnedTarget(state, targetId);
        const existing = [...state.channels.values()].find(
          (channel) =>
            channel.physicalTargetId === targetId &&
            channel.channel instanceof ChildCdpChannel &&
            channel.connection === connection &&
            channel.rootAlias === (root.aliasId ? root : undefined),
        );
        if (existing) return { sessionId: existing.virtualSessionId };
        if (state.standard) {
          const claim = this.#assertOwnedTarget(state, targetId);
          const { targetInfo } = await this.#readTargetInfo(
            state,
            targetId,
            claim,
            undefined,
            connection,
          );
          this.#assertCurrentClaim(state, targetId, claim);
          if (targetInfo.type !== "page")
            throw new SessionCdpRouterError(
              "forbidden",
              "Use its parent page to attach a child target.",
            );
          return this.#attachTarget(state, targetId, targetInfo, undefined, root, connection);
        }
        if (connection || !this.#own.home.empty) {
          const claim = this.#assertOwnedTarget(state, targetId);
          await this.#readTargetInfo(state, targetId, claim, undefined, connection);
          this.#assertCurrentClaim(state, targetId, claim);
        }
        return this.#attachTarget(state, targetId, undefined, undefined, root, connection);
      }
      case "Target.detachFromTarget": {
        const virtualSessionId = requiredString(parameters, "sessionId");
        const alias = state.aliases.get(virtualSessionId);
        if (alias) {
          if (root.aliasId)
            throw new SessionCdpRouterError(
              "forbidden",
              "CDP session belongs to another browser root.",
            );
          this.#detachRootAlias(state, virtualSessionId);
          return {};
        }
        const attached = state.channels.get(virtualSessionId);
        if (root.aliasId && attached && attached.rootAlias !== root)
          throw new SessionCdpRouterError(
            "forbidden",
            "CDP session belongs to another browser root.",
          );
        if (!attached) {
          if (state.retiredTargets.delete(virtualSessionId)) return {};
          throw new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
            unsent: true,
          });
        }
        // A connection that detaches a child session (an auto-attached frame or worker) itself is
        // told that it ended, as it is for its pages.
        void this.#endChannel(state, attached, attached.connection);
        return {};
      }
      case "Target.setAutoAttach": {
        if (!state.standard) break;
        if (
          typeof parameters.autoAttach !== "boolean" ||
          (parameters.autoAttach && parameters.flatten !== true)
        ) {
          throw new SessionCdpRouterError(
            "bad_command",
            "Browser auto-attach supports flat page attachments.",
          );
        }
        const filter = readTargetFilter(parameters.filter);
        if (parameters.autoAttach && wantsPages(filter)) {
          root.autoAttached ??= new Map();
          if (!root.autoReady) {
            let ready = Promise.resolve();
            let attached = false;
            let silent: PageNotAnswering | undefined;
            const asked: Promise<void>[] = [];
            for (const targetId of state.session.ownedTargetIds) {
              // One that may not answer is asked beside the others, which don't wait for it.
              const beside = this.#unanswering.has(targetId);
              const attaching = this.#autoAttachTarget(
                state,
                targetId,
                beside ? Promise.resolve() : ready,
                root,
              )?.then(
                (session) => {
                  attached ||= session !== undefined;
                },
                // A page that closed meanwhile, that the person has to themselves, or that doesn't
                // answer, keeps the agent from none of the others.
                (error: unknown) => {
                  if (error instanceof PageNotAnswering) silent = error;
                  else if (!(error instanceof SessionCdpRouterError) || error.code !== "not_found")
                    throw error;
                },
              );
              if (!attaching) continue;
              if (beside) asked.push(attaching);
              else ready = attaching;
            }
            // Where no page is left because one doesn't answer, the client hears just that.
            root.autoReady = Promise.all([ready, ...asked]).then(() => {
              if (silent && !attached) throw silent;
            });
          }
          const ready = root.autoReady;
          try {
            await ready;
          } catch (error) {
            if (root.autoReady === ready) root.autoReady = undefined;
            throw error;
          }
        } else {
          root.autoAttached = undefined;
          root.autoReady = undefined;
          for (const attached of state.channels.values()) {
            if (
              attached.rootAttached === "auto" &&
              attached.rootAlias === (root.aliasId ? root : undefined)
            )
              void this.#endChannel(state, attached);
          }
        }
        return {};
      }
      case "Target.setDiscoverTargets": {
        const discover = parameters.discover;
        if (typeof discover !== "boolean") {
          throw new SessionCdpRouterError("bad_command", "Target discovery requires a boolean.");
        }
        const requested =
          state.standard && discover ? readTargetFilter(parameters.filter) : undefined;
        // Apply the same page projection to the backend snapshot and later events.
        const filter =
          requested && wantsPages(requested) && !targetMatchesFilter({ type: "page" }, requested)
            ? [{ type: "page" }, ...requested]
            : requested;
        if (
          root.discoverTargets === discover &&
          JSON.stringify(root.discoveryFilter) === JSON.stringify(filter)
        )
          return {};
        const previous = root.discoveryFilter;
        if (filter) root.discoveryFilter = filter;
        else delete root.discoveryFilter;
        root.discoverTargets = discover;
        root.discoveredTargets.clear();
        if (!state.standard) return {};
        const replay: DiscoveryReplay | undefined = discover ? { events: [], bytes: 0 } : undefined;
        root.discoveryReplay = replay;
        if (!replay) return {};
        try {
          const browser = state.browserTarget;
          if (
            browser &&
            targetMatchesFilter(browser, filter) &&
            !targetMatchesFilter(browser, previous)
          )
            this.#appendEvent(state, "Target.targetCreated", { targetInfo: browser }, root.aliasId);
          const { targetInfos } = await this.#ownedTargetInfos(state, {
            filter,
          });
          if (root.discoveryReplay !== replay) return {};
          for (const targetInfo of targetInfos) {
            this.#publishDiscovery(state, "Target.targetCreated", { targetInfo }, root);
          }
          for (const event of replay.events) {
            this.#publishDiscovery(state, event.method, event.parameters, root);
          }
        } finally {
          if (root.discoveryReplay === replay) root.discoveryReplay = undefined;
        }
        return {};
      }
      case "Target.activateTarget":
        return this.#activateTarget(state, requiredTargetId(parameters));
      case "Target.closeTarget": {
        const targetId = requiredTargetId(parameters);
        const claim = this.#assertOwnedTarget(state, targetId);
        return this.#closeTarget(targetId, claim, parameters);
      }
      default:
        if (!state.standard && typeof parameters.targetId === "string")
          return this.#backend.send(command.method, parameters);
    }
    throw new SessionCdpRouterError(
      "forbidden",
      `${command.method} cannot be safely scoped to one Browser Session.`,
    );
  }

  async #closeTarget(targetId: string, claim: TargetClaim, parameters: CdpParameters) {
    const result = await this.#trackTargetWork(targetId, () =>
      this.#backend.send("Target.closeTarget", { ...parameters, targetId }),
    );
    if (this.#ownerByTargetId.get(targetId) === claim) {
      if (asRecord(result).success !== false) this.#releaseTarget(targetId);
    } else if (this.#ownerByTargetId.has(targetId))
      throw new SessionCdpRouterError("not_found", "The target claim changed while closing.");
    return result;
  }

  async #ownedTargetInfos(
    state: ConnectionState,
    parameters?: CdpParameters,
    connection = state.connection,
  ) {
    const claims = new Map(
      [...state.session.ownedTargetIds]
        .filter((id) => this.#canReach(state, id))
        .map((id) => [id, this.#ownerByTargetId.get(id)]),
    );
    const response = asRecord(await this.#backend.send("Target.getTargets", parameters));
    state.closed.signal.throwIfAborted();
    const entries: unknown[] = Array.isArray(response.targetInfos) ? response.targetInfos : [];
    const targetInfos = entries.flatMap((entry) => {
      const target = asRecord(entry);
      const id = readString(target, "targetId");
      if (!id || !claims.has(id) || claims.get(id) !== this.#ownerByTargetId.get(id)) return [];
      const info = this.#projectTargetInfo(state, target, connection);
      return info ? [info] : [];
    });
    return { ...response, targetInfos };
  }

  async #readTargetInfo(
    state: ConnectionState,
    targetId: string,
    claim: TargetClaim,
    parameters?: CdpParameters,
    connection = state.connection,
  ) {
    const response = asRecord(
      await this.#backend.send("Target.getTargetInfo", { ...parameters, targetId }),
    );
    this.#assertCurrentClaim(state, targetId, claim);
    if (response.targetInfo === undefined && !state.standard) {
      return { ...response, targetInfo: asRecord(response.targetInfo) };
    }
    const targetInfo =
      readString(asRecord(response.targetInfo), "targetId") === targetId
        ? this.#projectTargetInfo(state, asRecord(response.targetInfo), connection)
        : undefined;
    if (!targetInfo) throw new SessionCdpRouterError("not_found", pageUnavailable);
    return { ...response, targetInfo };
  }

  #projectTargetInfo(
    state: ConnectionState,
    info: CdpParameters,
    connection = state.connection,
  ): CdpParameters | undefined {
    const targetId = readString(info, "targetId");
    if (!targetId || !this.#canReach(state, targetId)) return;
    if (this.hides(info.url, connection)) {
      // An event's or a reply's projection is where a connection learns a target is an
      // extension's: from here its id is named to this state nowhere (G2).
      if (state.connection || this.#own.hides(info.url))
        this.#setTargetVisibility(state, targetId, false);
      return;
    }
    const projected: Record<string, unknown> = {
      ...info,
      ...(state.standard ? { browserContextId: state.session.sessionId } : {}),
    };
    for (const key of ["openerId", "parentId"]) {
      const relatedId = readString(info, key);
      if (
        relatedId &&
        (!this.#canReach(state, relatedId) ||
          // A connection is told a related target's id only where it may be told of that target.
          (state.connection && !this.#mayName(state, relatedId)))
      ) {
        delete projected[key];
        if (key === "openerId") {
          delete projected.openerFrameId;
          projected.canAccessOpener = false;
        } else {
          delete projected.parentFrameId;
        }
      }
    }
    if (projected.openerId === undefined) delete projected.openerFrameId;
    const parentFrameId = readString(projected, "parentFrameId");
    if (parentFrameId) {
      const frameClaim = this.#ownerByTargetId.get(parentFrameId);
      if (frameClaim && frameClaim.sessionId !== state.session.sessionId)
        delete projected.parentFrameId;
    }
    if (state.connection) this.#confineFrameIds(state, projected);
    // Also a page any agent was kept from while the person was alone on it.
    if (state.connection || state.hiddenTargets.has(targetId))
      this.#setTargetVisibility(state, targetId, true);
    return projected;
  }

  /**
   * A frame ID is told to a connection only where it is the related page's own main frame or a
   * target the connection may be told of (N4): a frame in another process (an extension's iframe
   * inside a shown page, say) is a target of its own, claimed or not; a frame the connection
   * cannot name is left out, whatever it is.
   */
  #confineFrameIds(state: ConnectionState, projected: Record<string, unknown>): void {
    for (const [key, relatedKey] of [
      ["openerFrameId", "openerId"],
      ["parentFrameId", "parentId"],
    ] as const) {
      const frameId = readString(projected, key);
      if (!frameId) continue;
      if (frameId === readString(projected, relatedKey) || this.#mayName(state, frameId)) continue;
      delete projected[key];
    }
  }

  /**
   * The one rule for what a connection state may be told of (M1, G2): a target it was shown and
   * that is not hidden from it, its script's root, or a target one of its own channels is on.
   * Terminal events, browser-level events naming a target or frame, and every target-valued
   * field of a projected `targetInfo` go through it. Every other door through which a connection
   * is given a target, frame, session, address or title is listed at `isExtensionUrl`
   * (`@opensteer/shared/extensionUrl`), with where the same rule is applied there.
   */
  #mayName(state: ConnectionState, targetId: string): boolean {
    if (state.hiddenTargets.has(targetId)) return false;
    if (state.shownTargets.has(targetId) || state.script?.root === targetId) return true;
    for (const channel of state.channels.values())
      if (channel.physicalTargetId === targetId) return true;
    return false;
  }

  /** Shown and hidden are exclusive: setting one always clears the other (G1). */
  #setTargetVisibility(state: ConnectionState, targetId: string, visible: boolean): void {
    const into = visible ? state.shownTargets : state.hiddenTargets;
    (visible ? state.hiddenTargets : state.shownTargets).delete(targetId);
    if (into.has(targetId)) return;
    if (into.size >= 4_096) {
      const oldest = into.values().next().value;
      if (oldest !== undefined) into.delete(oldest);
    }
    into.add(targetId);
  }

  #forgetTargetVisibility(state: ConnectionState, targetId: string): void {
    state.shownTargets.delete(targetId);
    state.hiddenTargets.delete(targetId);
  }

  #autoAttachTarget(
    state: ConnectionState,
    targetId: string,
    initialAfter?: Promise<void>,
    root: TargetRoot = state,
  ): Promise<{ sessionId: string } | undefined> | undefined {
    const pending = root.autoAttached;
    if (!pending || state.session.adopting.has(targetId)) return;
    const claim = this.#ownerByTargetId.get(targetId);
    if (!claim || !this.#canReach(state, targetId)) return;
    const existing = pending.get(targetId);
    if (existing) return existing;
    const ready = initialAfter ?? root.autoReady;
    const current = () =>
      root.autoAttached === pending &&
      pending.get(targetId) === attaching &&
      !state.closed.signal.aborted &&
      this.#ownerByTargetId.get(targetId) === claim;
    const attaching: Promise<{ sessionId: string } | undefined> = Promise.resolve().then(
      async () => {
        if (!current()) return;
        try {
          await ready;
          if (!current()) return;
          const { targetInfo } = await this.#readTargetInfo(state, targetId, claim);
          if (!current() || targetInfo.type !== "page") return;
          return await this.#trackPhysicalWork(state, () =>
            this.#attachTarget(state, targetId, targetInfo, current, root),
          );
        } catch (error) {
          if (!current()) return;
          pending.delete(targetId);
          throw error;
        }
      },
    );
    pending.set(targetId, attaching);
    return attaching;
  }

  /** Whether a new page can be needed before another command arrives, including on an alias. */
  watchesNewPages(sessionId: string): boolean {
    for (const state of this.#requireSession(sessionId).session.connections) {
      if (!state.standard && !state.script) continue;
      for (const root of this.#targetRoots(state))
        if (root.autoAttached || (root.discoverTargets && wantsPages(root.discoveryFilter)))
          return true;
    }
    return false;
  }

  *#targetRoots(state: ConnectionState): IterableIterator<TargetRoot> {
    yield state;
    yield* state.aliases.values();
  }

  #assertChannelCapacity(state: ConnectionState): void {
    if (state.openingChannels + state.channels.size + state.aliases.size >= maximumStandardChannels)
      throw new SessionCdpRouterError(
        "too_large",
        `This connection already has ${maximumStandardChannels} CDP sessions. Detach one first.`,
      );
  }

  #detachRootAlias(state: ConnectionState, aliasId: string): void {
    const root = state.aliases.get(aliasId);
    if (!root) return;
    state.aliases.delete(aliasId);
    root.autoAttached = undefined;
    root.autoReady = undefined;
    root.discoveryReplay = undefined;
    for (const channel of state.channels.values())
      if (channel.rootAlias === root) void this.#endChannel(state, channel);
    this.#appendEvent(state, "Target.detachedFromTarget", { sessionId: aliasId });
  }

  /** Each attachment owns its page channel and all child channels opened through it. */
  async #attachTarget(
    state: ConnectionState,
    targetId: string,
    rootInfo?: CdpParameters,
    current?: () => boolean,
    root: TargetRoot = state,
    connection = state.connection,
  ): Promise<{ sessionId: string }> {
    const claim = this.#assertOwnedTarget(state, targetId);
    const assertRoot = () => {
      this.#assertCurrentClaim(state, targetId, claim);
      if (root.aliasId && !state.aliases.has(root.aliasId))
        throw new SessionCdpRouterError("not_found", "Browser CDP session detached.");
      if (current && !current())
        throw new SessionCdpRouterError("not_found", "Browser auto-attach ended.");
    };
    assertRoot();
    if (state.standard) this.#assertChannelCapacity(state);
    let channel: CdpChannel | undefined;
    state.openingChannels++;
    try {
      channel = await this.#backend.attach(
        targetId,
        Boolean(state.standard),
        state.standard ? state.closed.signal : undefined,
      );
      assertRoot();
      await this.#assertNotWithPerson(targetId, channel, state.closed.signal);
      await this.#assertAnswering(targetId, channel, state.closed.signal);
      assertRoot();
    } catch (error) {
      const closing = channel?.close().catch(() => undefined);
      if (root.aliasId || state.closed.signal.aborted) await closing;
      if (state.closed.signal.aborted) await channel?.gone?.();
      throw error;
    } finally {
      state.openingChannels--;
    }
    const virtualSessionId = `cdp_${this.#ports.uuid()}`;
    const attached: AttachedChannel = {
      channel,
      pending: new Set(),
      work: new Set(),
      scripts: new Set(),
      inputs: new Set(),
      replies: new SessionReplies(),
      ended: new AbortController(),
      physicalTargetId: targetId,
      connection,
      announced: false,
      ...(rootInfo ? { rootAttached: current ? "auto" : "manual" } : {}),
      ...(root.aliasId ? { rootAlias: root } : {}),
      ...(connection
        ? {
            extensionIsolation: new ConnectionExtensionIsolation(
              `agent-world:${virtualSessionId}:`,
              { targetId, hides: (url) => this.#own.hides(url) },
            ),
          }
        : {}),
      ownRequests: new OwnRequests(),
      pdfStreams: new Set(),
      removeListener: () => undefined,
      pageEnabled: false,
      agentRuntimeEnabled: false,
      internalRuntimeEnabled: false,
      virtualSessionId,
    };
    attached.removeListener = channel.onEvent(
      (method, parameters) => this.#handlePageEvent(state, attached, method, parameters),
      () => {
        attached.replies.end("cutOff");
        void this.#endChannel(state, attached, true);
      },
    );
    state.channels.set(attached.virtualSessionId, attached);
    if (connection) this.#retainConnectionTarget(targetId);
    // N2 + S9: start Runtime inventory at attach WITHOUT blocking attach so dialog-blocked pages
    // still accept Page.handleJavaScriptDialog; script and ID-bearing commands wait behind it.
    if (connection) {
      void this.#ensureRuntimeInventory(state, attached).catch(() => undefined);
      // S6: if Runtime.enable synchronously revealed a main-frame extension commit before attach
      // returned, refuse with the single missing-target sentence and no stray detach event.
      if (attached.extensionIsolation?.compromised || !state.channels.has(virtualSessionId)) {
        void this.#endChannel(state, attached);
        throw new SessionCdpRouterError("not_found", pageUnavailable);
      }
    }
    const latest = this.#addresses.get(targetId);
    if (this.hides(latest, connection)) {
      this.#setTargetVisibility(state, targetId, false);
      void this.#endChannel(state, attached);
      throw new SessionCdpRouterError("not_found", pageUnavailable);
    }
    attached.announced = true;
    state.standard?.onAttachTarget?.(targetId);
    if (rootInfo) {
      // A popup can commit while its channel opens. A client waiting for its first
      // URL cannot use a targetInfoChanged that preceded attachedToTarget.
      const url = rootInfo.url === "" ? latest : undefined;
      this.#appendEvent(
        state,
        "Target.attachedToTarget",
        {
          sessionId: attached.virtualSessionId,
          targetInfo: {
            ...rootInfo,
            ...(url ? { url } : {}),
            targetId,
            attached: true,
            browserContextId: readString(rootInfo, "browserContextId") ?? state.session.sessionId,
          },
          waitingForDebugger: false,
        },
        root.aliasId,
      );
    }
    return { sessionId: attached.virtualSessionId };
  }

  #handlePageEvent(
    state: ConnectionState,
    attached: AttachedChannel,
    method: string,
    parameters: CdpParameters,
  ): void {
    if (method === "Page.javascriptDialogOpening" || method === "Page.javascriptDialogClosed") {
      this.#dialogChanged(attached.physicalTargetId, method);
      if (state.session.ledgerDialogEvents) return;
    }
    if (state.standard && method.startsWith("Browser.download")) return;
    if (!state.channels.has(attached.virtualSessionId)) {
      // Auto-attach can still announce a waiting child while earlier replies come in.
      if (method === "Target.attachedToTarget") {
        const sessionId = readString(parameters, "sessionId");
        if (sessionId) void detachChild(attached.channel, sessionId);
      }
      return;
    }
    if (method === "Target.attachedToTarget") {
      const info = asRecord(parameters.targetInfo);
      const targetId = readString(info, "targetId");
      const physicalSessionId = readString(parameters, "sessionId");
      if (
        !targetId ||
        !physicalSessionId ||
        !["iframe", "worker", "shared_worker", "service_worker"].includes(String(info.type))
      )
        return;
      const owner = this.#ownerByTargetId.get(targetId);
      if (
        (owner && !this.#canReach(state, targetId)) ||
        (!owner && this.#workByTarget.has(targetId)) ||
        (state.standard &&
          state.openingChannels + state.channels.size + state.aliases.size >=
            maximumStandardChannels) ||
        (isWorkerShared(info.type) && (this.#exclusive !== state || attached.connection)) ||
        this.hides(info.url, attached.connection)
      ) {
        void detachChild(attached.channel, physicalSessionId);
        // A frame in a process of its own, on a page the person has to themselves: its parent's
        // agent heard it leave and would wait for it to come back.
        if (info.type === "iframe" && this.#own.hides(info.url))
          this.#frameGone(state, attached, targetId);
        return;
      }
      const childClaim = this.#claimTarget(state, targetId, {
        parentId: attached.physicalTargetId,
        attachPage: false,
      });
      childClaim.channelReferences = (childClaim.channelReferences ?? 0) + 1;
      if (isWorkerShared(info.type)) {
        childClaim.exclusiveOwner = state;
        state.session.exclusiveWorkers.add(targetId);
      }
      const channel = new ChildCdpChannel(
        attached,
        physicalSessionId,
        () => {
          state.cutOff = true;
        },
        this.#backend.protectProductWorlds === true,
      );
      const childSessionId = `cdp_${this.#ports.uuid()}`;
      const child: AttachedChannel = {
        channel,
        pending: new Set(),
        work: new Set(),
        scripts: new Set(),
        inputs: new Set(),
        replies: channel.replies,
        ended: new AbortController(),
        physicalTargetId: targetId,
        connection: attached.connection,
        announced: true,
        childClaim,
        parentSessionId: attached.virtualSessionId,
        waitingAtStart: parameters.waitingForDebugger === true,
        isFrame: info.type === "iframe",
        ...(info.type === "iframe"
          ? { dialogPageId: attached.dialogPageId ?? attached.physicalTargetId }
          : {}),
        ...(attached.rootAlias ? { rootAlias: attached.rootAlias } : {}),
        ...(attached.connection
          ? {
              extensionIsolation: new ConnectionExtensionIsolation(
                `agent-world:${childSessionId}:`,
                {
                  targetId,
                  isWorker: info.type !== "iframe",
                  hides: (url) => this.#own.hides(url),
                },
              ),
            }
          : {}),
        ownRequests: new OwnRequests(),
        pdfStreams: new Set(),
        virtualSessionId: childSessionId,
        pageEnabled: false,
        agentRuntimeEnabled: false,
        internalRuntimeEnabled: false,
        removeListener: () => undefined,
      };
      if (state.standard && !child.connection && child.isFrame) {
        child.ownRequests.frame = {
          id: targetId,
          parent: () =>
            state.channels.get(childSessionId) === child &&
            state.channels.get(attached.virtualSessionId) === attached &&
            this.#canReach(state, targetId) &&
            this.#canReach(state, attached.physicalTargetId)
              ? attached.ownRequests
              : undefined,
        };
      }
      child.removeListener = channel.onEvent((method, params) =>
        this.#handlePageEvent(state, child, method, params),
      );
      state.channels.set(child.virtualSessionId, child);
      if (attached.connection) {
        this.#retainConnectionTarget(targetId);
        void this.#ensureRuntimeInventory(state, child).catch(() => undefined);
      }
      this.#appendEvent(
        state,
        method,
        { ...parameters, sessionId: child.virtualSessionId },
        attached.virtualSessionId,
      );
      return;
    }
    if (method === "Target.receivedMessageFromTarget") return;
    if (method === "Target.detachedFromTarget") {
      const child = [...state.channels.values()].find(
        (candidate) =>
          candidate.channel instanceof ChildCdpChannel &&
          candidate.channel.parent === attached.channel &&
          candidate.channel.id === parameters.sessionId,
      );
      if (!(child?.channel instanceof ChildCdpChannel)) return;
      child.replies.end();
      this.#appendEvent(
        state,
        method,
        { ...parameters, sessionId: child.virtualSessionId },
        attached.virtualSessionId,
      );
      void this.#endChannel(state, child);
      return;
    }
    const heard = attached.ownRequests.observe(this.#own, method, parameters);
    // Nothing of the person's own page waits for an agent that is not told of it.
    if (heard.length === 0 && method.startsWith("Fetch."))
      this.#releaseRequest(attached, method, parameters);
    for (const event of heard) this.#tell(state, attached, event.method, event.parameters);
  }

  #tell(
    state: ConnectionState,
    attached: AttachedChannel,
    method: string,
    parameters: CdpParameters,
  ): void {
    const frame = asRecord(parameters.frame);
    if (
      (method === "Page.frameNavigated" || method === "Page.documentOpened") &&
      !frame.parentId &&
      this.#own.hides(frame.url)
    ) {
      void this.#leaveToPerson(state.session, attached.physicalTargetId);
      return;
    }
    if (attached.extensionIsolation) {
      const outcome = attached.extensionIsolation.observeEvent(method, parameters);
      if (outcome.action === "compromised") {
        this.#compromiseTargetConnections(state.session, attached.physicalTargetId);
        return;
      }
      if (outcome.action === "drop") return;
      if (outcome.action === "frame-gone") {
        this.#frameGone(state, attached, outcome.frameId);
        return;
      }
      if (!attached.agentRuntimeEnabled && method.startsWith("Runtime.")) return;
      parameters = outcome.params;
    }
    if (attached.connection && !state.signInConsent)
      parameters = withoutCookieValues(method, parameters);
    if (
      state.standard &&
      (method === "Page.downloadWillBegin" || method === "Page.downloadProgress")
    )
      return this.#tellDownload(state, attached, method, parameters);
    this.#appendEvent(state, method, parameters, attached.virtualSessionId);
  }

  #tellDownload(
    state: ConnectionState,
    page: AttachedChannel,
    method: string,
    params: CdpParameters,
  ): void {
    const { physicalTargetId: target, virtualSessionId: session } = page;
    const guid = readString(params, "guid");
    if (
      !guid ||
      !page.pageEnabled ||
      !this.#canReach(state, target) ||
      !this.#mayName(state, target) ||
      this.hides(this.#addresses.get(target), true)
    )
      return;
    const heard = state.downloads?.get(guid);
    if (method === "Page.downloadProgress") {
      if (!heard?.has(page)) return;
      const { totalBytes, receivedBytes, state: status } = params;
      this.#appendEvent(state, method, { guid, totalBytes, receivedBytes, state: status }, session);
      return;
    }
    const { frameId, url, suggestedFilename } = params;
    if (
      frameId !== target ||
      (page.parentSessionId && !page.isFrame) ||
      typeof url !== "string" ||
      !/^(?:https?:|blob:https?:|blob:null\/|data:)/u.test(url) ||
      this.hides(url, true) ||
      typeof suggestedFilename !== "string" ||
      /[/\\]/u.test(suggestedFilename) ||
      !/^[a-z0-9_-]+$/iu.test(guid)
    )
      return;
    const start = { frameId, guid, url, suggestedFilename };
    const sessions = heard ?? new WeakSet<AttachedChannel>();
    if (sessions.has(page)) return;
    sessions.add(page);
    const downloads = (state.downloads ??= new Map());
    downloads.set(guid, sessions);
    if (downloads.size > maximumRecentDownloads) downloads.delete(downloads.keys().next().value!);
    this.#appendEvent(state, method, start, session);
    if (heard) return;
    // Multiple page sessions see the same start. Each subscribed browser session gets one
    // answer about its own copy, independent of the browser's file.
    for (const root of this.#targetRoots(state)) {
      if (!root.downloadEvents || !state.channels.has(session)) continue;
      this.#appendEvent(state, "Browser.downloadWillBegin", start, root.aliasId);
      this.#appendEvent(
        state,
        "Browser.downloadProgress",
        { guid, totalBytes: 0, receivedBytes: 0, state: "canceled" },
        root.aliasId,
      );
    }
  }

  #frameGone(state: ConnectionState, attached: AttachedChannel, frameId: string): void {
    this.#appendEvent(
      state,
      "Page.frameDetached",
      { frameId, reason: "remove" },
      attached.virtualSessionId,
    );
  }

  #releaseRequest(attached: AttachedChannel, method: string, paused: CdpParameters): void {
    const { requestId } = paused;
    const answered = paused.responseStatusCode !== undefined || paused.responseErrorReason;
    const release =
      method === "Fetch.authRequired"
        ? attached.channel.send("Fetch.continueWithAuth", {
            requestId,
            authChallengeResponse: { response: "Default" },
          })
        : attached.channel.send(answered ? "Fetch.continueResponse" : "Fetch.continueRequest", {
            requestId,
          });
    void release.catch(() => undefined);
  }

  /** History traversal follows the navigation rule: the entry's address passes `Page.navigate`'s. */
  async #assertSafeHistoryEntry(
    state: ConnectionState,
    attached: AttachedChannel,
    parameters: CdpParameters | undefined,
  ): Promise<void> {
    const entryId = parameters?.entryId;
    const claim = this.#assertOwnedTarget(state, attached.physicalTargetId);
    const { entries } = asRecord(await attached.channel.send("Page.getNavigationHistory", {})) as {
      entries?: unknown;
    };
    // The read awaited the page: the session and its target must still be the caller's.
    state.closed.signal.throwIfAborted();
    attached.ended.signal.throwIfAborted();
    if (state.channels.get(attached.virtualSessionId) !== attached)
      throw new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
        unsent: true,
      });
    this.#assertCurrentClaim(state, attached.physicalTargetId, claim);
    const entry = Array.isArray(entries)
      ? entries.find((candidate: unknown) => asRecord(candidate).id === entryId)
      : undefined;
    if (!entry || this.#own.hides(asRecord(entry).url))
      throw new SessionCdpRouterError("not_found", "No such navigation history entry.");
    assertSafeNavigationUrl(
      asRecord(entry).url,
      false,
      Boolean(state.standard || state.script),
      !attached.connection,
    );
  }

  /** Refused before any effect: see `cdp-command-refusals.ts`. */
  #assertAllowed(state: ConnectionState, command: CdpCommand): void {
    const connection = connectionCommand(state, command);
    const refusal =
      cdpCommandRefusal(command.method, command.parameters, connection) ??
      // Where the Home said a command is a connection's, the runtime holds the standard lists
      // itself; a standard client holds them in its own admission below.
      (connection && !state.standard
        ? connectionCdpRefusal(command.method, command.parameters, command.sessionId !== undefined)
        : undefined) ??
      // For a connection the list comes first, before the backend's own scope check and every
      // later refusal, so that no other sentence (one a backend adds later included) answers a
      // command outside it. A listed command still meets those checks.
      (connection && state.standard && this.#outsideStandardLists(state, command)
        ? connectionMethodRefusal(command.method, command.sessionId !== undefined)
        : undefined);
    if (refusal) throw new SessionCdpRouterError("forbidden", refusal);
    this.#assertNotOwn(command);
  }

  /** One of Opensteer's own pages, or its cookie, is not there for an agent to act on. */
  #assertNotOwn(command: Pick<CdpCommand, "method" | "parameters">): void {
    // A read of cookies is answered without the person's, whatever else it asked for.
    if (readsCookies.test(command.method)) return;
    const { method, parameters } = command;
    if (!this.#own.isNamedBy(parameters) && !this.#own.isChangedBy(method, parameters)) return;
    throw new SessionCdpRouterError("not_found", pageUnavailable, {
      unsent: true,
    });
  }

  /** Whether a standard client's command is outside its lists, as its admission below reads them. */
  #outsideStandardLists(state: ConnectionState, command: CdpCommand): boolean {
    // A connected agent uses the cookies only where its Home says it checks the consent to it.
    const cookies = state.connection ? state.signInConsent : state.standard?.wholeContext === true;
    if (profileCookieMethods.has(command.method)) return !cookies;
    if (contextScopedCdpMethods.has(command.method)) return state.standard?.wholeContext !== true;
    // Playwright's storage state sets the last one on a page of its own.
    if (
      pageCookieMethods.has(command.method) ||
      command.method === "Network.setBypassServiceWorker"
    )
      return !command.sessionId || !cookies;
    if (
      command.method === "Page.printToPDF" ||
      command.method === "IO.read" ||
      command.method === "IO.close"
    )
      return !command.sessionId;
    return command.sessionId
      ? !standardCdpPageMethods.has(command.method)
      : !standardRootTargets.has(command.method) && command.method !== "Browser.getVersion";
  }

  #admitAttachedCommand(state: ConnectionState, command: CdpCommand): AttachedChannel {
    const attached = state.channels.get(command.sessionId ?? "");
    if (!attached) {
      throw new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
        unsent: true,
      });
    }
    if (attached.extensionIsolation?.compromised) {
      throw new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
        unsent: true,
      });
    }
    if (command.connection === true && !attached.connection) {
      throw new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
        unsent: true,
      });
    }
    const parameters = command.parameters ?? {};
    this.#assertOwnedTarget(state, attached.physicalTargetId);
    this.#assertScope(state, command);
    this.#assertAllowed(state, command);
    if (command.method === "Page.navigate") {
      assertSafeNavigationUrl(
        parameters.url,
        false,
        Boolean(state.standard || state.script),
        !connectionCommand(attached, command),
      );
    }
    if (
      (state.standard || state.script) &&
      [
        "Page.navigate",
        "Page.createIsolatedWorld",
        "Page.setDocumentContent",
        "DOM.getFrameOwner",
      ].includes(command.method) &&
      typeof parameters.frameId === "string" &&
      this.#ownerByTargetId.has(parameters.frameId)
    )
      this.#assertOwnedTarget(state, parameters.frameId);
    const remote = state.standard !== undefined && state.connection;
    if (command.method === "DOM.setFileInputFiles") {
      assertSessionFiles(
        parameters.files,
        state.session.filesRoot,
        command.method,
        this.#ports,
        remote,
      );
    }
    if (command.method === "Input.dispatchDragEvent") {
      const data = parameters.data;
      if (data !== undefined) {
        assertSessionFiles(
          asRecord(data).files ?? [],
          state.session.filesRoot,
          command.method,
          this.#ports,
          remote,
        );
      }
    }
    assertBoundedRenderingCommand(command.method, parameters);
    if (state.standard && command.method === "Page.captureScreenshot") {
      if (parameters.fromSurface !== undefined && parameters.fromSurface !== true)
        throw new SessionCdpRouterError(
          "bad_command",
          "A screenshot must come from the page surface.",
        );
      if (parameters.captureBeyondViewport === true && parameters.clip === undefined)
        throw new SessionCdpRouterError(
          "bad_command",
          "Full-page capture requires a bounded screenshot clip.",
        );
      if (parameters.clip !== undefined) {
        const { x, y, width, height, scale } = asRecord(parameters.clip);
        const maxEdge = browserFrameLimits.maxWidth * browserFrameLimits.maxDevicePixelRatio;
        if (
          typeof x !== "number" ||
          typeof y !== "number" ||
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          typeof width !== "number" ||
          typeof height !== "number" ||
          typeof scale !== "number" ||
          !Number.isFinite(width) ||
          !Number.isFinite(height) ||
          !Number.isFinite(scale) ||
          width <= 0 ||
          height <= 0 ||
          scale <= 0 ||
          scale > browserFrameLimits.maxDevicePixelRatio ||
          Math.max(width, height) * Math.max(1, scale) > maxEdge ||
          width * height * scale ** 2 > browserFrameLimits.maxPhysicalPixels
        )
          throw new SessionCdpRouterError(
            "bad_command",
            "CDP screenshot clip exceeds the raster limit.",
          );
      }
    }
    return attached;
  }

  #compromiseTargetConnections(session: BrowserSessionState, targetId: string): void {
    for (const connection of session.connections) {
      for (const attached of connection.channels.values()) {
        if (attached.physicalTargetId !== targetId) continue;
        if (attached.extensionIsolation) {
          attached.extensionIsolation.markCompromised();
          void this.#endChannel(connection, attached, true);
        }
      }
    }
  }

  async #ensureRuntimeInventory(state: ConnectionState, attached: AttachedChannel): Promise<void> {
    if (attached.internalRuntimeEnabled) return;
    if (!attached.internalRuntimeEnable) {
      const timeoutMs = this.#limits.internalRuntimeEnableTimeoutMs ?? 5_000;
      if (!attached.runtimeEnableSent) {
        const sent = attached.channel.send("Runtime.enable").then(
          () => {
            attached.internalRuntimeEnabled = true;
          },
          (error: unknown) => {
            if (attached.runtimeEnableSent === sent) delete attached.runtimeEnableSent;
            // Q1: when the underlying `Runtime.enable` rejects (not a bounded timeout), end the
            // channel so no un-held command can run without main-frame compromise detection.
            attached.runtimeEnableFailure = error;
            if (state.channels.get(attached.virtualSessionId) === attached) {
              void this.#endChannel(state, attached, true);
            }
            throw error;
          },
        );
        // Prevent unhandled rejection when a caller's bounded wait rejects before `sent` settles.
        void sent.catch(() => undefined);
        attached.runtimeEnableSent = sent;
      }
      const pendingEnable = attached.runtimeEnableSent;
      const enabling = this.#trackPhysicalWork(state, () =>
        this.#trackTargetWork(attached.physicalTargetId, async () => {
          const timeout = Promise.withResolvers<never>();
          const timer = setTimeout(() => {
            timeout.reject(
              new SessionCdpRouterError("conflict", "The page is not answering; try again.", {
                unsent: false,
              }),
            );
          }, timeoutMs);
          if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
            timer.unref();
          }
          const onAbort = () => {
            timeout.reject(
              attached.runtimeEnableFailure ??
                new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
                  unsent: true,
                }),
            );
          };
          const signals = [state.closed.signal, attached.ended.signal];
          for (const signal of signals) {
            if (signal.aborted) {
              onAbort();
              break;
            }
            signal.addEventListener("abort", onAbort, { once: true });
          }
          try {
            await Promise.race([pendingEnable, timeout.promise]);
          } finally {
            clearTimeout(timer);
            for (const signal of signals) signal.removeEventListener("abort", onAbort);
          }
        }),
      ).finally(() => {
        if (attached.internalRuntimeEnable === enabling) delete attached.internalRuntimeEnable;
      });
      attached.internalRuntimeEnable = enabling;
    }
    await attached.internalRuntimeEnable;
    if (
      !state.channels.has(attached.virtualSessionId) ||
      attached.extensionIsolation?.compromised
    ) {
      throw new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
        unsent: true,
      });
    }
  }

  /** A stream is the printing channel's alone, and one that comes after its end is closed for it. */
  async #print(
    state: ConnectionState,
    attached: AttachedChannel,
    forward: () => Promise<unknown>,
  ): Promise<unknown> {
    let count = state.printing;
    for (const channel of state.channels.values()) count += channel.pdfStreams.size;
    if (count >= maximumPdfStreams)
      throw new SessionCdpRouterError("too_large", "Close a PDF stream before printing again.", {
        unsent: true,
      });
    state.printing += 1;
    try {
      const answer = await forward();
      const stream = readString(asRecord(answer), "stream");
      if (stream && !stream.startsWith("blob:")) {
        if (attached.ended.signal.aborted)
          void attached.channel.send("IO.close", { handle: stream }).catch(() => undefined);
        else attached.pdfStreams.add(stream);
      }
      return answer;
    } finally {
      state.printing -= 1;
    }
  }

  async #sendAttachedCommand(
    state: ConnectionState,
    command: CdpCommand,
    beforeActivity?: (targetId: string) => void,
    release?: () => void,
  ): Promise<unknown> {
    const attached = this.#admitAttachedCommand(state, command);
    const namesOwnRequest = () =>
      attached.ownRequests.isNamedBy(this.#own, command.method, command.parameters);
    if (namesOwnRequest())
      throw new SessionCdpRouterError("not_found", requestUnavailable, { unsent: true });
    attached.ownRequests.sent(command.method);
    if (state.standard && (command.method === "IO.read" || command.method === "IO.close")) {
      const handle = command.parameters?.handle;
      if (typeof handle !== "string" || !attached.pdfStreams.has(handle))
        throw new SessionCdpRouterError("forbidden", "That PDF stream is not available here.", {
          unsent: true,
        });
      if (command.method === "IO.close") attached.pdfStreams.delete(handle);
      else {
        // What it reads at once has to fit in one message, in base64.
        const { size } = command.parameters ?? {};
        const part = typeof size === "number" && size > 0 ? size : maximumStreamPart;
        command = {
          ...command,
          parameters: { ...command.parameters, size: Math.min(part, maximumStreamPart) },
        };
      }
    }
    if (command.method === "Page.bringToFront") {
      return this.#activateTarget(state, attached.physicalTargetId);
    }
    if (command.method === "Page.enable") attached.pageEnabled = true;
    if (command.method === "Page.disable") attached.pageEnabled = false;
    const isolation = attached.extensionIsolation;
    const trees =
      command.method === "Runtime.enable" && attached.frameTrees?.size
        ? Promise.allSettled(attached.frameTrees)
        : undefined;
    if (isolation) {
      if (command.method === "Runtime.enable") {
        if (
          attached.internalRuntimeEnabled ||
          attached.internalRuntimeEnable ||
          attached.runtimeEnableSent
        ) {
          attached.agentRuntimeEnabling = command;
          await this.#ensureRuntimeInventory(state, attached);
        } else {
          attached.agentRuntimeEnabled = true;
          attached.internalRuntimeEnabled = true;
        }
      } else if (command.method === "Runtime.disable") {
        attached.agentRuntimeEnabled = false;
        delete attached.agentRuntimeEnabling;
        if (attached.internalRuntimeEnabled || attached.runtimeEnableSent) return {};
      } else if (
        isolation.needsRuntimeInventory(command.method, command.parameters) &&
        !attached.internalRuntimeEnabled
      ) {
        await this.#ensureRuntimeInventory(state, attached);
      }
    }
    let parameters = isolation
      ? isolation.assertAndRewriteCommand(command.method, command.parameters ?? {})
      : command.parameters;
    if (command.method === "Target.setAutoAttach")
      parameters = {
        ...(connectionCommand(attached, command)
          ? connectionAutoAttachParameters(parameters)
          : parameters),
        flatten: false,
      };
    if (command.method === "Page.navigateToHistoryEntry")
      await this.#assertSafeHistoryEntry(state, attached, parameters);
    if (
      command.method === "Target.sendMessageToTarget" ||
      command.method === "Target.detachFromTarget"
    ) {
      const child = state.channels.get(String(parameters?.sessionId));
      if (!(child?.channel instanceof ChildCdpChannel) || child.channel.parent !== attached.channel)
        throw new SessionCdpRouterError("forbidden", "CDP attachment is outside this page.");
      if (command.method === "Target.sendMessageToTarget") {
        const message = decodeNestedCdpMessage(parameters?.message);
        if (!message) throw new SessionCdpRouterError("bad_command", invalidNestedMessageRefusal);
        const result = await this.#send(
          state,
          {
            method: this.#nestedMethod(state, message.method),
            parameters: message.params ?? {},
            ...(command.replyBudget ? { replyBudget: command.replyBudget } : {}),
            ...(command.connection ? { connection: true as const } : {}),
            ...(command.manageExtensions ? { manageExtensions: true as const } : {}),
            sessionId: child.virtualSessionId,
          },
          beforeActivity,
        );
        this.#nestedReply(
          state,
          child.virtualSessionId,
          { id: message.id, result },
          attached.virtualSessionId,
        );
        return {};
      }
      void this.#endChannel(state, child);
      return {};
    }

    if (command.method === "Input.dispatchKeyEvent") {
      // Like viewer input.key, agent keys belong to the page. Native OS codes
      // opt macOS into browser shortcut routing and synchronous cursor IPC.
      const pageKeys = { ...parameters };
      delete pageKeys.nativeVirtualKeyCode;
      if (
        pageKeys.commands === undefined &&
        (pageKeys.type === "keyDown" || pageKeys.type === "rawKeyDown")
      ) {
        const modifiers = typeof pageKeys.modifiers === "number" ? pageKeys.modifiers & 15 : 0;
        const windowsCode = pageKeys.windowsVirtualKeyCode;
        const fallback =
          typeof windowsCode === "number"
            ? (windowsEditingCodes.get(windowsCode) ??
              (windowsCode >= 65 && windowsCode <= 90 ? String.fromCharCode(windowsCode) : ""))
            : "";
        for (const candidate of [pageKeys.code, pageKeys.key, fallback]) {
          if (typeof candidate !== "string") continue;
          const code = /^[a-z]$/iu.test(candidate) ? `Key${candidate.toUpperCase()}` : candidate;
          const editing = macEditingCommands[`${modifiers}:${code}`];
          if (editing) {
            pageKeys.commands = [editing];
            break;
          }
        }
      }
      // Inference must not turn a previously unrecognized chord into a paste.
      this.#admitAttachedCommand(state, { ...command, parameters: pageKeys });
      parameters = pageKeys;
    }
    // Admission includes inferred editing commands: a refused command must not
    // attribute a later passkey ceremony to this agent. Script, navigation and
    // DOM changes can start one as surely as input can.
    if (!agentObservationMethods.has(command.method)) beforeActivity?.(attached.physicalTargetId);
    const captureScreenshot = state.standard?.captureScreenshot;
    const answerDialog = state.standard?.answerDialog;
    const child = attached.channel instanceof ChildCdpChannel ? attached.channel : undefined;
    const interrupted = child && Promise.withResolvers<never>();
    let queued = command.dispatchInput !== undefined;
    const send = (handedOff: () => void, open: () => boolean) => {
      if (captureScreenshot && command.method === "Page.captureScreenshot")
        return captureScreenshot(
          attached.physicalTargetId,
          parameters ?? {},
          attached.ended.signal,
        );
      if (answerDialog && command.method === "Page.handleJavaScriptDialog")
        return answerDialog(attached.physicalTargetId, parameters ?? {});
      const forward = () => {
        // Its sender has been told that it never went out: the next page doesn't get it either.
        if (!open()) return Promise.reject(sessionEnded());
        if (
          attached.ended.signal.aborted ||
          state.closed.signal.aborted ||
          !state.channels.has(attached.virtualSessionId)
        )
          return Promise.reject(
            new SessionCdpRouterError("not_found", "CDP session is not attached here.", {
              unsent: true,
            }),
          );
        queued = false;
        if (command.method === "Target.setAutoAttach") attached.autoAttach = parameters ?? {};
        // Once handed off, this transport settles the call even on detach.
        // Neither a channel nor a connection close should override its answer.
        if (attached.channel.endPending) {
          release?.();
          handedOff();
        }
        if (command.method === "Input.setInterceptDrags")
          attached.interceptsDrags = parameters?.enabled === true;
        const sent = () =>
          this.#sendKeepingOwn(
            command.method,
            agentObjectGroups(parameters, attached.virtualSessionId),
            (method, params) =>
              child
                ? child.send(method, params, interrupted?.reject)
                : attached.channel.send(method, params),
          );
        if (scriptMethods.has(command.method)) return trackPromise(attached.scripts, sent);
        return command.method.startsWith("Input.") ? trackPromise(attached.inputs, sent) : sent();
      };
      if (state.standard && command.method === "Page.printToPDF")
        return this.#print(state, attached, forward);
      if (!command.dispatchInput) return forward();
      // The channel knows whether this input was still queued when the connection ended.
      release?.();
      return command.dispatchInput(forward);
    };
    const tracked = () =>
      this.#trackPhysicalWork(state, () =>
        this.#trackTargetWork(attached.physicalTargetId, () =>
          trackPromise(attached.work, () =>
            whileOpen(attached.replies.unanswered, send, undefined, () => queued),
          ),
        ),
      );
    const answersDirectly = () =>
      !queued && Boolean(command.replyBudget || attached.channel.endPending);
    const result = answersDirectly()
      ? tracked()
      : whileOpen(attached.pending, tracked, answersDirectly, () => queued);
    // Only the caller leaves. The command itself still counts until the browser answers it.
    const answered = await (interrupted ? Promise.race([result, interrupted.promise]) : result);
    // What was still told on the way there counts no more either.
    attached.ownRequests.sent(command.method);
    // It may have gone on to one of the person's pages after the command set out.
    if (namesOwnRequest()) throw new SessionCdpRouterError("not_found", requestUnavailable);
    if (trees) {
      // Playwright subscribes to contexts on receipt of the frame tree. Let the transport send
      // those earlier replies before replaying the live inventory, even if Runtime answered first.
      await trees;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      attached.ended.signal.throwIfAborted();
    }
    if (isolation && attached.agentRuntimeEnabling === command) {
      delete attached.agentRuntimeEnabling;
      attached.agentRuntimeEnabled = true;
      for (const event of isolation.allowedContextEvents())
        this.#appendEvent(
          state,
          "Runtime.executionContextCreated",
          event,
          attached.virtualSessionId,
        );
    }
    return isolation ? isolation.sanitizeResult(command.method, answered) : answered;
  }

  // An agent's target selection cannot change a viewer's tab or native focus.
  // CDP activation only verifies that its explicitly named surface still exists.
  async #activateTarget(state: ConnectionState, targetId: string): Promise<Record<string, never>> {
    const claim = this.#assertOwnedTarget(state, targetId);
    if (!(await state.session.resolveTarget(targetId))) {
      throw new SessionCdpRouterError("not_found", pageUnavailable);
    }
    this.#assertCurrentClaim(state, targetId, claim);
    return {};
  }

  #handleBrowserEvent(method: string, parameters: CdpParameters): void {
    if (this.#closed) return;
    if (!method.startsWith("Target.")) {
      const targetId = readString(parameters, "targetId") ?? readString(parameters, "frameId");
      const owner = targetId
        ? this.#sessions.get(this.#ownerByTargetId.get(targetId)?.sessionId ?? "")
        : undefined;
      if (owner && targetId)
        for (const state of owner.session.connections) {
          // Standard clients hear only the download their page session reported.
          if (state.standard && method.startsWith("Browser.download")) continue;
          if (!state.lineagePages || this.#canReach(state, targetId))
            this.#appendEvent(state, method, parameters);
          if (this.#canReach(state, targetId))
            for (const aliasId of state.aliases.keys())
              this.#appendEvent(state, method, parameters, aliasId);
        }
      return;
    }
    if (
      method !== "Target.targetCreated" &&
      method !== "Target.targetInfoChanged" &&
      method !== "Target.targetDestroyed" &&
      method !== "Target.targetCrashed"
    )
      return;
    const info = asRecord(parameters.targetInfo);
    const targetId = readString(info, "targetId") ?? readString(parameters, "targetId");
    if (!targetId) return;

    // A frame or worker is part of the page it runs in. A page is only ever its session's own to
    // claim: the opener its target names says who opened it, never whose it is.
    if (method === "Target.targetCreated" && (info.type === "iframe" || info.type === "worker")) {
      const parentId = readString(info, "parentId");
      const owner =
        parentId && this.#sessions.get(this.#ownerByTargetId.get(parentId)?.sessionId ?? "");
      if (owner && !this.#ownerByTargetId.has(targetId) && !this.#workByTarget.has(targetId))
        this.#claimTarget(owner, targetId, { parentId, attachPage: false });
    }

    const owner = this.#sessions.get(this.#ownerByTargetId.get(targetId)?.sessionId ?? "");
    let left = false;
    if (method === "Target.targetDestroyed") {
      this.#addresses.delete(targetId);
      this.#leaving.delete(targetId);
      for (const [closed, id] of this.#confirming) if (id === targetId) closed.resolve();
    } else if (typeof info.url === "string") {
      const before = this.#addresses.get(targetId);
      this.#addresses.set(targetId, info.url);
      const own = this.#own.hides(info.url);
      // It arrived, or went elsewhere: a page can give itself another address of its own origin
      // while it is on its way, never one of another.
      if (own || (before !== undefined && originOf(before) !== originOf(info.url)))
        this.#leaving.delete(targetId);
      left = !own && this.#own.hides(before);
      if (own && owner) void this.#leaveToPerson(owner.session, targetId);
    }
    if (owner) {
      for (const state of owner.session.connections)
        for (const root of this.#targetRoots(state)) {
          // The person left Opensteer's own page: the tab is there again for whoever has them all.
          const back = left && info.type === "page";
          this.#discover(
            state,
            back && state.standard ? "Target.targetCreated" : method,
            parameters,
            root,
          );
          if (back)
            void this.#autoAttachTarget(state, targetId, undefined, root)?.catch(() => undefined);
        }
    } else this.#trackUnclaimedPage(method, targetId, parameters);
    if (method === "Target.targetDestroyed") this.#releaseTarget(targetId);
    // A crash ends the outstanding commands. A session can have new ones after reload.
    if (method === "Target.targetDestroyed" || method === "Target.targetCrashed") {
      this.#unanswering.delete(targetId);
      this.#dialogs.delete(targetId);
      const attached = [...(owner?.session.connections ?? [])].flatMap(({ channels }) => [
        ...channels.values(),
      ]);
      const crash =
        method === "Target.targetCrashed"
          ? new SessionCdpRouterError("conflict", "The page crashed before it answered.")
          : undefined;
      for (const { physicalTargetId, replies } of [...this.#ending.keys(), ...attached])
        if (physicalTargetId === targetId) replies.end(crash);
    }
  }

  #discover(
    state: ConnectionState,
    method: string,
    parameters: CdpParameters,
    root: TargetRoot = state,
  ): void {
    if (
      state.script &&
      method === "Target.targetDestroyed" &&
      parameters.targetId === state.script.root
    ) {
      this.#appendEvent(state, method, parameters);
      this.#closeConnection(state);
      return;
    }
    if (!root.discoverTargets) return;
    const replay = root.discoveryReplay;
    if (replay) {
      replay.bytes += serializedBytes({ method, parameters });
      if (
        replay.bytes > standardCdpBufferedMaxBytes ||
        replay.events.length >= maximumReplayEvents
      ) {
        state.standard?.onOverflow?.();
        this.#closeConnection(state);
      } else {
        replay.events.push({ method, parameters });
      }
    } else {
      this.#publishDiscovery(state, method, parameters, root);
    }
  }

  #publishDiscovery(
    state: ConnectionState,
    method: string,
    parameters: CdpParameters,
    root: TargetRoot,
  ): void {
    if (state.standard) {
      const targetId =
        readString(asRecord(parameters.targetInfo), "targetId") ??
        readString(parameters, "targetId");
      if (!targetId) return;
      const seen = root.discoveredTargets;
      if (method === "Target.targetCreated") {
        if (
          seen.has(targetId) ||
          !this.#canReach(state, targetId) ||
          !targetMatchesFilter(asRecord(parameters.targetInfo), root.discoveryFilter) ||
          this.hides(asRecord(parameters.targetInfo).url, state.connection)
        ) {
          if (
            this.#canReach(state, targetId) &&
            this.hides(asRecord(parameters.targetInfo).url, state.connection)
          ) {
            this.#setTargetVisibility(state, targetId, false);
          }
          return;
        }
        seen.add(targetId);
      } else if (!seen.has(targetId)) {
        // A connection's target that was hidden when it was created (an extension page) is
        // announced when it is first shown, so it hears that target's later end.
        const info = asRecord(parameters.targetInfo);
        // A connection learns a target went to an extension's page even if it never discovered
        // it (one of its own channels may be on it), so that target is hidden from it alike.
        if (this.hides(info.url, state.connection) && this.#canReach(state, targetId)) {
          this.#setTargetVisibility(state, targetId, false);
          return;
        }
        if (
          method !== "Target.targetInfoChanged" ||
          !state.hiddenTargets.has(targetId) ||
          this.hides(info.url, state.connection) ||
          !this.#canReach(state, targetId) ||
          !targetMatchesFilter(info, root.discoveryFilter)
        )
          return;
        seen.add(targetId);
        method = "Target.targetCreated";
        parameters = { targetInfo: info };
      } else if (method === "Target.targetDestroyed") seen.delete(targetId);
      else if (this.#own.hides(asRecord(parameters.targetInfo).url)) {
        // Its events say what its lists do: the tab is gone, until the person leaves that page.
        seen.delete(targetId);
        this.#setTargetVisibility(state, targetId, true);
        this.#appendEvent(state, "Target.targetDestroyed", { targetId }, root.aliasId);
        this.#setTargetVisibility(state, targetId, false);
        return;
      }
    }
    this.#appendEvent(state, method, parameters, root.aliasId);
  }

  #trackUnclaimedPage(method: string, targetId: string, parameters: CdpParameters): void {
    const targetInfo = asRecord(parameters.targetInfo);
    const tracked =
      (method === "Target.targetCreated" && targetInfo.type === "page") ||
      (method === "Target.targetInfoChanged" && this.#unclaimedPages.has(targetId));
    this.#unclaimedPages.delete(targetId);
    if (!tracked) return;
    this.#unclaimedPages.set(targetId, targetInfo);
    for (const oldest of this.#unclaimedPages.keys()) {
      if (this.#unclaimedPages.size <= maximumUnclaimedPages) break;
      this.#unclaimedPages.delete(oldest);
    }
  }

  #assertTargetAvailable(targetId: string): void {
    if (this.#workByTarget.has(targetId))
      throw new SessionCdpRouterError("conflict", "Previous CDP work still holds this target.");
  }

  #trackTargetWork<T>(targetId: string, start: () => Promise<T>): Promise<T> {
    let work = this.#workByTarget.get(targetId);
    if (!work) {
      work = new Set();
      this.#workByTarget.set(targetId, work);
    }
    const tracked = work;
    return trackPromise(tracked, start).finally(() => {
      // Abandoned work settling late leaves the target's newer work alone.
      if (!tracked.size && this.#workByTarget.get(targetId) === tracked)
        this.#workByTarget.delete(targetId);
    });
  }

  #claimTarget(
    state: ConnectionState,
    targetId: string,
    { parentId, openerId, scriptParentId = parentId, woke, attachPage = true }: ClaimOptions = {},
  ): TargetClaim {
    const existing = this.#ownerByTargetId.get(targetId);
    if (!existing) this.#assertTargetAvailable(targetId);
    if (existing && existing.sessionId !== state.session.sessionId)
      throw new SessionCdpRouterError("conflict", "CDP target belongs to another session.");
    const claim: TargetClaim = existing ?? {
      sessionId: state.session.sessionId,
      ...(parentId ? { parentId } : {}),
    };
    if (scriptParentId) claim.scriptParentId ??= scriptParentId;
    if (!parentId && state.lineagePages && state.standard?.lineage) {
      if (!state.lineagePages.has(targetId)) {
        state.lineagePages.add(targetId);
        if (state.connection) this.#retainConnectionTarget(targetId);
      }
      claim.creatorAttachmentId ??= state.standard.lineage.attachmentId;
    }
    if (openerId) {
      for (const connection of state.session.connections) {
        const lineage = connection.standard?.lineage;
        if (!lineage || !connection.lineagePages || !this.#canReach(connection, openerId)) continue;
        if (!connection.lineagePages.has(targetId)) {
          connection.lineagePages.add(targetId);
          if (connection.connection) this.#retainConnectionTarget(targetId);
        }
        claim.creatorAttachmentId ??= lineage.attachmentId;
      }
    }
    // A place kept under this id is stale unless this claim wakes from it: ids are not trusted
    // to be unique for ever.
    if (woke?.from !== targetId)
      for (const connection of state.session.connections)
        connection.asleepLineage?.delete(targetId);
    if (woke) {
      for (const connection of state.session.connections) {
        if (!connection.asleepLineage?.delete(woke.from) || !woke.itself) continue;
        if (connection.lineagePages && !connection.lineagePages.has(targetId)) {
          connection.lineagePages.add(targetId);
          if (connection.connection) this.#retainConnectionTarget(targetId);
        }
      }
    }
    if (!parentId) delete claim.parentId;
    this.#ownerByTargetId.set(targetId, claim);
    state.session.ownedTargetIds.add(targetId);
    const announced = this.#unclaimedPages.get(targetId);
    this.#unclaimedPages.delete(targetId);
    for (const connection of state.session.connections) {
      for (const root of this.#targetRoots(connection)) {
        if (announced)
          this.#discover(connection, "Target.targetCreated", { targetInfo: announced }, root);
        if (attachPage)
          void this.#autoAttachTarget(connection, targetId, undefined, root)?.catch(
            () => undefined,
          );
      }
    }
    return claim;
  }

  #releaseTarget(targetId: string): void {
    const claim = this.#ownerByTargetId.get(targetId);
    if (!claim) return;
    this.#ownerByTargetId.delete(targetId);
    claim.onEnd?.();
    const state = this.#sessions.get(claim.sessionId);
    state?.session.ownedTargetIds.delete(targetId);
    if (!state) return;
    state.session.exclusiveWorkers.delete(targetId);
    for (const connection of state.session.connections) {
      if (connection.script?.root === targetId)
        this.#discover(connection, "Target.targetDestroyed", { targetId });
      for (const root of this.#targetRoots(connection)) {
        if (connection.standard && root.discoveredTargets.has(targetId))
          this.#discover(connection, "Target.targetDestroyed", { targetId }, root);
        root.autoAttached?.delete(targetId);
      }
      for (const attached of connection.channels.values()) {
        if (attached.physicalTargetId === targetId) {
          const retired = connection.retiredTargets;
          retired.set(attached.virtualSessionId, targetId);
          if (retired.size > maxRetiredTargets) {
            const oldest = retired.keys().next().value;
            if (oldest !== undefined) retired.delete(oldest);
          }
          // A connection's auto-attached child whose target the browser ended before its page
          // said so is told now: the page's own detach then finds no child, so it is told once.
          void this.#endChannel(
            connection,
            attached,
            attached.connection && attached.parentSessionId !== undefined,
          );
        }
      }
      if (connection.lineagePages?.delete(targetId) && connection.connection) {
        this.#releaseConnectionTarget(targetId);
      }
      if (connection.script?.root === targetId) this.#closeConnection(connection);
    }
    for (const childId of state.session.ownedTargetIds)
      if (this.#ownerByTargetId.get(childId)?.parentId === targetId) this.#releaseTarget(childId);
  }

  /**
   * Ends one agent page session here at once. Its channel finishes closing on
   * its own: a backend can need the page to answer first, and a page under a
   * JavaScript dialog answers nothing until the dialog closes.
   */
  #endChannel(
    state: ConnectionState,
    attached: AttachedChannel,
    forceDetachEvent = false,
    atOnce = false,
  ): Promise<void> | undefined {
    if (state.channels.get(attached.virtualSessionId) !== attached) return;
    state.channels.delete(attached.virtualSessionId);
    // The page's own session may be shared, and would keep what this one never closed.
    if (!atOnce)
      for (const handle of attached.pdfStreams)
        void attached.channel.send("IO.close", { handle }).catch(() => undefined);
    attached.pdfStreams.clear();
    if (attached.inputs.size && !this.#dialogs.has(attached.physicalTargetId))
      this.#unanswering.add(attached.physicalTargetId);
    // A crashed page has no running commands left, including in its child sessions.
    atOnce ||= attached.channel.crashed?.() === true;
    const nested = attached.channel instanceof ChildCdpChannel ? attached.channel : undefined;
    if (attached.connection) this.#releaseConnectionTarget(attached.physicalTargetId);
    if (attached.rootAttached || state.script || forceDetachEvent) {
      if (attached.rootAttached === "auto")
        (attached.rootAlias ?? state).autoAttached?.delete(attached.physicalTargetId);
      if (attached.announced) {
        this.#appendEvent(
          state,
          "Target.detachedFromTarget",
          {
            sessionId: attached.virtualSessionId,
            targetId: attached.physicalTargetId,
          },
          attached.parentSessionId ?? attached.rootAlias?.aliasId,
        );
      }
    }
    // When the parent stays for a reply, detach idle children now and busy ones as
    // they finish. No child waits for a detach reply from a parent that is leaving.
    const idle: string[] = [];
    let staying = false;
    for (const child of attached.replies.children)
      child.withParent = () => {
        if (staying) void detachChild(attached.channel, child.id);
        else idle.push(child.id);
      };
    const descendants: Promise<void>[] = [];
    for (const child of state.channels.values()) {
      if (child.channel instanceof ChildCdpChannel && child.channel.parent === attached.channel) {
        const closing = this.#endChannel(state, child, false, atOnce);
        if (closing) descendants.push(closing);
      }
    }
    // Only this session and the children that still need it can keep it open. An idle
    // child also lets go of its holds while the rest of the page finishes.
    const own =
      !atOnce && (attached.rootAttached || nested || attached.replies.children.size)
        ? [...attached.work]
        : [];
    if (!atOnce) for (const child of attached.replies.children) own.push(child.finished.promise);
    if (own.length) {
      staying = true;
      for (const id of idle) void detachChild(attached.channel, id);
    }
    if (!atOnce && (own.length || nested?.withParent)) letGo(attached);
    atOnce ||= attached.rootAttached !== undefined || nested !== undefined;
    const ended = sessionEnded();
    attached.channel.endPending?.();
    rejectPending(attached.pending, ended);
    attached.ended.abort(ended);
    let closing: Promise<void> | undefined;
    const close = () => {
      if (closing) return closing;
      attached.removeListener();
      closing = attached.channel
        .close()
        .catch((error: unknown) => console.error("CDP channel cleanup failed", error));
      return closing;
    };
    let confirmation: Promise<void> | undefined;
    const confirm = async () => {
      await close();
      await attached.channel.gone?.();
      for (const child of attached.replies.children) child.replies.end("cutOff");
    };
    const end = () => (confirmation ??= confirm());
    const work = this.#workByTarget.get(attached.physicalTargetId);
    const closure = this.#trackPhysicalWork(state, () =>
      own.length
        ? Promise.allSettled(own).then(end)
        : !atOnce && (state.standard || state.script) && (work?.size || descendants.length)
          ? Promise.allSettled([...descendants, ...(work ?? [])]).then(close)
          : atOnce
            ? end()
            : close(),
    );
    this.#ending.set(attached, { of: state, end });
    const forget = () => void this.#ending.delete(attached);
    void closure.then(forget, forget);
    const claim = attached.childClaim;
    if (
      claim &&
      this.#ownerByTargetId.get(attached.physicalTargetId) === claim &&
      claim.channelReferences !== undefined &&
      --claim.channelReferences === 0
    )
      this.#releaseTarget(attached.physicalTargetId);
    return closure;
  }

  #appendEvent(
    state: ConnectionState,
    method: string,
    parameters: CdpParameters,
    sessionId?: string,
  ): void {
    if (state.script?.closing) return;
    if (
      state.script &&
      !sessionId &&
      method !== "Target.detachedFromTarget" &&
      method !== "Target.receivedMessageFromTarget" &&
      // The durable close fence has already released the claim for this terminal event.
      !(method === "Target.targetDestroyed" && parameters.targetId === state.script.root)
    ) {
      const id =
        readString(asRecord(parameters.targetInfo), "targetId") ??
        readString(parameters, "targetId");
      if (!id || !this.#canReach(state, id)) return;
    }
    if (
      state.script &&
      boundedJsonSize({ method, parameters, sessionId }, state.script.eventBudget) === undefined
    )
      return;
    if (method.startsWith("Target.")) {
      if (parameters.targetInfo !== undefined) {
        const connection =
          state.connection ||
          (sessionId !== undefined && state.channels.get(sessionId)?.connection === true);
        const rawInfo = asRecord(parameters.targetInfo);
        // Only the router's own browser description has no backing target claim.
        const info =
          rawInfo === state.browserTarget
            ? rawInfo
            : this.#projectTargetInfo(state, rawInfo, connection);
        if (!info) {
          // A state that is not a connection's hides only what a connection's channel on it was
          // shown in an event, as before.
          const hiddenId = readString(rawInfo, "targetId");
          if (!state.connection && connection && hiddenId && isExtensionUrl(rawInfo.url))
            this.#setTargetVisibility(state, hiddenId, false);
          return;
        }
        parameters = { ...parameters, targetInfo: info };
      } else {
        const targetId = readString(parameters, "targetId");
        // A target this connection was told is an extension's stays hidden for its terminal
        // events too. That holds for a script's own root the router has hidden (its address
        // became a `chrome-extension:` page): its own `Target.targetDestroyed` and its channels'
        // `Target.detachedFromTarget` naming it are dropped here, as they were before the
        // allow-list below; the root's destroy still closes the attachment (`#discover`), so its
        // later commands answer as a missing session.
        // It stays hidden through its destroy: its channels' detaches, which follow, are dropped
        // as well (E1). The bounded set and the connection's close forget it.
        if (targetId && state.hiddenTargets.has(targetId)) return;
        if (
          state.connection &&
          targetId &&
          (method === "Target.targetDestroyed" || method === "Target.targetCrashed")
        ) {
          // M1: an allow-list, not a deny-list. A target claimed under this connection's pages
          // before it was opened was never projected to it, so its end is not this
          // connection's to hear unless it was shown, is its root, or one of its channels is on it.
          if (!this.#mayName(state, targetId)) return;
          if (method === "Target.targetDestroyed") this.#forgetTargetVisibility(state, targetId);
        }
      }
    } else if (
      state.connection &&
      (sessionId === undefined || state.aliases.has(sessionId)) &&
      !this.#connectionMayHearBrowserEvent(state, parameters)
    )
      return;
    const event: CdpEvent = {
      method,
      parameters,
      sequence: state.nextSequence++,
      ...(state.script ? { scriptAttachmentId: state.script.id } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    const maxBytes = this.#sessionLimits(state).maxEventBytes;
    const budget = state.script?.eventBudget ?? (state.standard ? standardJsonBudget : undefined);
    const tooLarge = budget
      ? boundedJsonSize(event, { ...budget, maxBytes: Math.min(maxBytes, budget.maxBytes) }) ===
        undefined
      : serializedBytes(event) > maxBytes;
    if (tooLarge) {
      if (state.standard) {
        state.standard.onOverflow?.();
        this.#closeConnection(state);
      }
      return;
    }
    for (const listener of state.eventListeners) {
      try {
        listener(event);
      } catch {
        // A downstream listener is an observation boundary. It cannot break
        // target ownership or the browser backend's event pump.
      }
    }
  }

  /**
   * A browser-level event (not `Target.*`, outside any page session) that names a target or a
   * frame reaches a connection only when it may be told of that target, and never with an
   * extension's address in it (G2).
   */
  #connectionMayHearBrowserEvent(state: ConnectionState, parameters: CdpParameters): boolean {
    const subject = readString(parameters, "targetId") ?? readString(parameters, "frameId");
    if (subject !== null && !this.#mayName(state, subject)) return false;
    return !mentionsHiddenUrl(parameters, (url) => this.hides(url, true), 0);
  }

  #nestedMethod(state: ConnectionState, method: string): string {
    if (state.script && method === "Page.captureScreenshot")
      throw new SessionCdpRouterError("bad_command", "Capture a screenshot on an attached page.");
    return method;
  }

  #nestedReply(
    state: ConnectionState,
    childId: string,
    reply: CdpParameters,
    sessionId?: string,
  ): void {
    const envelope = {
      method: "Target.receivedMessageFromTarget",
      parameters: { sessionId: childId, message: "" },
      sequence: state.nextSequence,
      scriptAttachmentId: state.script?.id,
      sessionId,
    };
    if (state.script) {
      const budget = state.script.eventBudget;
      const limit = Math.min(budget.maxBytes, this.#sessionLimits(state).maxEventBytes);
      const overhead = boundedJsonSize(envelope, { ...budget, maxBytes: limit });
      this.#assertResultSize(reply, Math.floor((limit - (overhead ?? limit)) / 2), budget);
    }
    this.#appendEvent(
      state,
      envelope.method,
      { ...envelope.parameters, message: JSON.stringify(reply) },
      sessionId,
    );
  }

  #assertScope(state: ConnectionState, command: CdpCommand): void {
    const { parameters = {}, method } = command;
    const allowAlias = method === "Target.detachFromTarget";
    for (const key of ["targetId", "openerId"]) {
      const target = parameters[key];
      if (typeof target === "string") {
        if (
          (state.standard && state.hiddenTargets.has(target)) ||
          this.hides(this.#addresses.get(target), connectionCommand(state, command))
        )
          throw new SessionCdpRouterError("not_found", pageUnavailable, {
            unsent: true,
          });
        this.#assertOwnedTarget(state, target);
      }
    }
    // Page.screencastFrameAck names a numeric screencast frame sessionId, not a
    // CDP target attachment session.
    const isScreencastAck =
      method === "Page.screencastFrameAck" && typeof parameters.sessionId === "number";
    // Browser contexts are checked and supplied by the profile-owned backend.
    if (
      parameters.sessionId !== undefined &&
      !isScreencastAck &&
      !state.channels.has(String(parameters.sessionId)) &&
      !state.retiredTargets.has(String(parameters.sessionId)) &&
      !(allowAlias && state.aliases.has(String(parameters.sessionId)))
    )
      throw new SessionCdpRouterError(
        "forbidden",
        "CDP attachment is outside this Browser Session.",
      );
  }

  #canReach(state: ConnectionState, targetId: string): boolean {
    for (let id: string | undefined = targetId, hops = 0; id && hops < 128; hops++) {
      const claim = this.#ownerByTargetId.get(id);
      if (
        claim?.sessionId !== state.session.sessionId ||
        (claim.exclusiveOwner && claim.exclusiveOwner !== state)
      )
        return false;
      if (state.lineagePages) {
        if (state.lineagePages.has(id)) return true;
        id = claim.parentId;
        continue;
      }
      if (!state.script || id === state.script.root) return true;
      id = claim.scriptParentId;
    }
    return false;
  }

  #assertOwnedTarget(state: ConnectionState, targetId: string): TargetClaim {
    const claim = this.#ownerByTargetId.get(targetId);
    if (!claim || !this.#canReach(state, targetId))
      throw new SessionCdpRouterError(
        "forbidden",
        state.standard ? pageUnavailable : "CDP target is outside this Browser Session.",
      );
    return claim;
  }

  #assertCurrentClaim(state: ConnectionState, targetId: string, claim: TargetClaim): void {
    state.closed.signal.throwIfAborted();
    if (this.#ownerByTargetId.get(targetId) !== claim)
      throw new SessionCdpRouterError("not_found", "The target claim changed during the command.");
  }

  #sessionLimits(state: ConnectionState): SessionCdpRouterLimits {
    return state.standard ? this.#browserRootLimits : this.#limits;
  }

  #requireSession(sessionId: string): ConnectionState {
    const state = this.#sessions.get(sessionId);
    if (!state) throw new SessionCdpRouterError("not_found", "Browser Session is not registered.");
    return state;
  }

  #assertOpen(): void {
    if (this.#closed) throw new SessionCdpRouterError("conflict", "CDP router is closed.");
  }
}

function trackPromise<T>(work: Set<Promise<unknown>>, start: () => Promise<T>): Promise<T> {
  let dispatch!: () => void;
  const operation = new Promise<T>((resolve, reject) => {
    dispatch = () => {
      try {
        resolve(start());
      } catch (error) {
        reject(error);
      }
    };
  });
  work.add(operation);
  dispatch();
  return operation.finally(() => {
    work.delete(operation);
  });
}

async function whileOpen<T>(
  pending: Set<(reason: unknown) => void>,
  operation: (release: () => void, open: () => boolean) => Promise<T>,
  submitted?: () => boolean,
  queued?: () => boolean,
): Promise<T> {
  const ended = Promise.withResolvers<never>();
  const reject = (reason: unknown) => {
    if (submitted?.()) return;
    ended.reject(
      queued?.() && reason instanceof SessionCdpRouterError
        ? new SessionCdpRouterError(reason.code, reason.message, { unsent: true })
        : reason,
    );
  };
  pending.add(reject);
  const release = () => pending.delete(reject);
  try {
    return await Promise.race([ended.promise, operation(release, () => pending.has(reject))]);
  } finally {
    release();
  }
}

/** The one refusal that keeps a client from this page only, and not from the others. */
class PageNotAnswering extends SessionCdpRouterError {
  constructor() {
    const { code, message, unsent } = notAnswering();
    super(code, message, { unsent });
  }
}

/** Whether it has ended by then, whichever way. */
function inTime(work: Promise<unknown>, ms: number): Promise<boolean> {
  const ended = work.then(
    () => true,
    () => true,
  );
  return withTimeout(ended, ms, { timeoutError: sessionEnded }).catch(() => false);
}

const sessionEnded = () =>
  new SessionCdpRouterError("not_found", "The CDP session ended before the page answered.");

function rejectPending(pending: Set<(reason: unknown) => void>, error: Error): void {
  for (const reject of pending) reject(error);
  pending.clear();
}

function validateCommand(command: CdpCommand, maxBytes: number): number {
  if (!/^[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*$/.test(command.method)) {
    throw new SessionCdpRouterError("bad_command", "CDP method is invalid.");
  }
  if (command.sessionId !== undefined) assertIdentifier(command.sessionId, "CDP session ID");
  if (command.parameters !== undefined && !isPlainObject(command.parameters)) {
    throw new SessionCdpRouterError("bad_command", "CDP parameters must be an object.");
  }
  const bytes = serializedBytes(command);
  if (bytes > maxBytes) {
    throw new SessionCdpRouterError("too_large", "CDP command exceeds its byte limit.");
  }
  return bytes;
}

function validateLimits(limits: SessionCdpRouterLimits): SessionCdpRouterLimits {
  for (const [name, value] of Object.entries(limits)) {
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new TypeError(`${name} must be a positive safe integer.`);
    }
  }
  return limits;
}

function requiredTargetId(parameters: CdpParameters): string {
  return requiredString(parameters, "targetId");
}

function requiredString(parameters: CdpParameters, key: string): string {
  const value = parameters[key];
  if (typeof value !== "string" || value.length < 1 || value.length > 512) {
    throw new SessionCdpRouterError("bad_command", `${key} is invalid.`);
  }
  return value;
}

function assertSafeNavigationUrl(
  value: unknown,
  allowOmitted: boolean,
  allowAboutBlank = allowOmitted,
  allowExtensions = true,
): void {
  if (value === undefined && allowOmitted) return;
  if (typeof value !== "string" || value.length < 1 || value.length > 16_384) {
    throw new SessionCdpRouterError("bad_command", "CDP navigation URL is invalid.");
  }
  if (allowAboutBlank && value === "about:blank") return;
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new SessionCdpRouterError("bad_command", "CDP navigation URL is invalid.", {
      cause: error,
    });
  }
  const allowed = allowExtensions ? ["http:", "https:", "chrome-extension:"] : ["http:", "https:"];
  // Extension pages are the browser's own; connected agents stay limited to HTTP(S).
  if (!allowed.includes(url.protocol) || url.username || url.password) {
    throw new SessionCdpRouterError(
      "forbidden",
      allowExtensions
        ? "CDP navigation is limited to HTTP(S) and extension pages, without embedded credentials."
        : "CDP navigation is limited to HTTP and HTTPS URLs without embedded credentials.",
    );
  }
}

function assertSessionFiles(
  value: unknown,
  filesRoot: string,
  method: string,
  ports: SessionCdpRouterPorts,
  /** A client of its own, which has only its own files and no way to stage one. */
  remote: boolean,
): void {
  if (!Array.isArray(value) || value.length > maximumSessionFilesPerCommand) {
    throw new SessionCdpRouterError("bad_command", `${method} files are invalid.`);
  }
  for (const file of value) {
    if (
      remote ||
      typeof file !== "string" ||
      file.includes("\0") ||
      !ports.isNormalizedAbsolutePath(file) ||
      !ports.containsFile(filesRoot, file)
    ) {
      throw new SessionCdpRouterError(
        "forbidden",
        remote
          ? `This browser can't read files on your computer. Send the file's contents instead: ${
              method === "Input.dispatchDragEvent"
                ? "dispatch a drop event in the page with a DataTransfer that holds them."
                : "Playwright's setInputFiles does that, or set input.files in the page from a DataTransfer."
            }`
          : `${method} accepts only files staged for this Browser Session. Use Browser Harness setInputFiles, or pass the paths stageFiles returns.`,
      );
    }
  }
}

function assertBoundedRenderingCommand(method: string, parameters: CdpParameters): void {
  if (method === "Emulation.setDeviceMetricsOverride") {
    const width = parameters.width;
    const height = parameters.height;
    const devicePixelRatio = parameters.deviceScaleFactor;
    if (
      typeof width === "number" &&
      typeof height === "number" &&
      width > 0 &&
      height > 0 &&
      typeof devicePixelRatio === "number" &&
      devicePixelRatio > 0 &&
      !browserFrameFits(width, height, devicePixelRatio)
    ) {
      throw new SessionCdpRouterError(
        "bad_command",
        "CDP device metrics exceed the bounded browser frame size.",
      );
    }
    return;
  }
  if (method !== "Page.startScreencast") return;
  const maxWidth = parameters.maxWidth;
  const maxHeight = parameters.maxHeight;
  const outputWidthLimit = browserFrameLimits.maxWidth * browserFrameLimits.maxDevicePixelRatio;
  const outputHeightLimit = browserFrameLimits.maxHeight * browserFrameLimits.maxDevicePixelRatio;
  if (
    (typeof maxWidth === "number" && maxWidth > outputWidthLimit) ||
    (typeof maxHeight === "number" && maxHeight > outputHeightLimit) ||
    (typeof maxWidth === "number" &&
      typeof maxHeight === "number" &&
      maxWidth > 0 &&
      maxHeight > 0 &&
      maxWidth * maxHeight > browserFrameLimits.maxPhysicalPixels)
  ) {
    throw new SessionCdpRouterError(
      "bad_command",
      "CDP screencast dimensions exceed the bounded browser frame size.",
    );
  }
}

function assertIdentifier(value: string, label: string): void {
  if (value.length < 1 || value.length > 512 || /\p{Cc}/u.test(value)) {
    throw new SessionCdpRouterError("bad_command", `${label} is invalid.`);
  }
}

function serializedBytes(value: unknown): number {
  try {
    return utf8Size(JSON.stringify(value));
  } catch (error) {
    throw new SessionCdpRouterError("bad_command", "CDP payload is not serializable.", {
      cause: error,
    });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Object groups are named per debugger session, and Electron shares one
 * session per page between the agent and the platform, so an agent's groups
 * carry its own prefix: releasing one can never release a group the platform
 * holds in another world.
 */
function agentObjectGroups(
  parameters: CdpParameters | undefined,
  virtualSessionId: string,
): CdpParameters | undefined {
  const group = parameters?.objectGroup;
  if (typeof group !== "string") return parameters;
  return { ...parameters, objectGroup: `opensteer-agent:${virtualSessionId}:${group}` };
}

function readString(value: Readonly<Record<string, unknown>>, key: string): string | null {
  const candidate = value[key];
  return typeof candidate === "string" && candidate.length <= 512 ? candidate : null;
}

/** A submitted child command has no answer after a crash or detach. */
export class ChildCdpCommandInterrupted extends SessionCdpRouterError {
  constructor(crash?: SessionCdpRouterError) {
    super(
      crash?.code ?? "not_found",
      crash?.message ?? "The CDP session ended before the page answered.",
    );
  }
}

/** A nested page target has its own CDP namespace, never the browser's control session. */
class ChildCdpChannel implements CdpChannel {
  readonly #pending = new Map<
    number,
    {
      method: string;
      parameters: CdpParameters;
      reply: PromiseWithResolvers<unknown>;
      interrupt: ((error: Error) => void) | undefined;
    }
  >();
  readonly #listeners = new Set<(method: string, parameters: CdpParameters) => void>();
  #next = 1;
  #closed = false;
  readonly #isolation: CdpProductIsolation | undefined;
  readonly parent: CdpChannel;
  readonly id: string;
  readonly replies = new SessionReplies();
  /** Resolves when this session no longer needs its parent to carry replies. */
  readonly finished = Promise.withResolvers<void>();
  withParent?: () => void;
  constructor(
    owner: AttachedChannel,
    id: string,
    onCutOff: () => void,
    protectProductWorlds = false,
  ) {
    const parent = owner.channel;
    owner.replies.children.add(this);
    this.#isolation = protectProductWorlds ? new CdpProductIsolation() : undefined;
    this.parent = parent;
    this.id = id;
    const remove = parent.onEvent((method, params) => {
      if (params.sessionId !== id) return;
      if (method === "Target.detachedFromTarget") return this.replies.end();
      if (method !== "Target.receivedMessageFromTarget") return;
      let message: Record<string, unknown>;
      try {
        message = asRecord(JSON.parse(String(params.message)));
      } catch {
        return;
      }
      if (typeof message.id === "number") {
        const pending = this.#pending.get(message.id);
        this.#pending.delete(message.id);
        if (message.error)
          pending?.reply.reject(
            new Error(String(asRecord(message.error).message ?? "Child CDP command failed")),
          );
        else if (pending) {
          try {
            this.#isolation?.observeResult(pending.method, pending.parameters, message.result);
            pending.reply.resolve(message.result ?? {});
          } catch (error) {
            pending.reply.reject(error);
          }
        }
      } else if (typeof message.method === "string") {
        let parameters = asRecord(message.params);
        if (this.#isolation && !this.#isolation.observe(message.method, parameters)) {
          if (message.method !== "Page.frameAttached") return;
          const frame = this.#isolation.withoutStack(message.method, parameters);
          if (!frame) return;
          parameters = frame;
        }
        for (const listener of this.#listeners) listener(message.method, parameters);
      }
    });
    this.replies.onEnd = (crash, cutOff) => {
      // An answer leaves the map synchronously, even on a detach in the same turn.
      for (const [id, pending] of this.#pending) {
        // A crash ends the tool's commands. The child's own Runtime.enable still
        // determines whether the router can use the session after recovery.
        if (crash && !pending.interrupt) continue;
        if (
          cutOff &&
          pending.interrupt &&
          (scriptMethods.has(pending.method) || pending.method.startsWith("Input."))
        )
          onCutOff();
        this.#pending.delete(id);
        pending.reply.reject(new ChildCdpCommandInterrupted(crash));
      }
      if (crash || this.#closed) return;
      this.#closed = true;
      remove();
      owner.replies.children.delete(this);
      this.#listeners.clear();
      this.finished.resolve();
    };
  }
  onEvent(listener: (method: string, parameters: CdpParameters) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  async send(
    method: string,
    parameters?: CdpParameters,
    interrupt?: (error: Error) => void,
  ): Promise<unknown> {
    if (this.#closed) throw new Error("Child CDP attachment closed");
    const id = this.#next++;
    const pending = Promise.withResolvers<unknown>();
    this.#isolation?.assertCommand(method, parameters ?? {});
    if (
      this.#isolation &&
      method === "Runtime.addBinding" &&
      parameters?.executionContextId === undefined &&
      parameters?.executionContextName === undefined
    )
      parameters = { ...parameters, executionContextName: "" };
    this.#pending.set(id, { method, parameters: parameters ?? {}, reply: pending, interrupt });
    void this.parent
      .send("Target.sendMessageToTarget", {
        sessionId: this.id,
        message: JSON.stringify({ id, method, params: parameters }),
      })
      .catch((error: unknown) => {
        if (this.#pending.delete(id)) pending.reject(error);
      });
    return pending.promise;
  }
  endPending(): void {
    for (const pending of this.#pending.values())
      pending.interrupt?.(new ChildCdpCommandInterrupted());
  }
  async close(): Promise<void> {
    if (this.#closed) return;
    this.replies.end("cutOff");
    if (this.withParent) return this.withParent();
    await detachChild(this.parent, this.id);
  }
}
