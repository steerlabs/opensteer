import type { BrowserViewerSurface } from "@opensteer/protocol/browser-tabs";
import {
  type BrowserRasterDensity,
  type BrowserServerMessage,
  BrowserServerMessageSchema,
  TargetedBrowserClientMessageSchema,
  decodeBrowserFrameEnvelope,
} from "@opensteer/protocol";
import { z } from "zod";
import type { BrowserFrameView, BrowserCommand, BrowserRasterDemand } from "./client.js";
import type { WebSocketClient } from "./host-session-client.js";
import { healthySocketMs } from "./realtime-frames.js";
import { browserBasicInputAllows } from "@opensteer/protocol/browser";
import { browserInputMode, type BrowserInputMode } from "./browser-input.js";
import type { ClientIssue } from "../feedback/client-issue.js";
export interface BrowserWatchState {
  readonly input?: BrowserInputMode;
  /** The current socket has received its first authorized snapshot. */
  readonly admitted?: boolean;
  /** Identity of this authorized socket, including reconnects React may batch together. */
  readonly admissionId?: string;
  readonly frame: BrowserFrameView | null;
  readonly status: "connecting" | "live" | "unavailable";
  /** Why this target can't be shown, for the presenter to word: never the failure's own text. */
  readonly error: ClientIssue | null;
  /** Why the page refused the last input, until the next one. */
  readonly inputError?: ClientIssue | null;
}
const openFailed: ClientIssue = { code: "open-failed", resource: "this page" };
/**
 * How long the page's refusal of the person's input stays said after its latest refusal. The
 * browser answers an input only when it refuses it, so nothing tells this view that a later one
 * was taken: the words end with time, never with the person's next key, which would wipe them
 * before they could be read at typing speed.
 */
export const browserInputRefusalShownMs = 4_000;
/**
 * Quiet interval after a `browser-input-overload` key refusal before typing resumes, so the rest of
 * an in-progress burst stops cleanly instead of sending trailing keys past a dropped prefix.
 */
export const browserTypingBurstQuietMs = 300;
const maxTrackedTypingSequences = 512;
function isTypingCommand(command: BrowserCommand): boolean {
  return (
    command.type === "input.key" ||
    command.type === "input.text" ||
    command.type === "input.command" ||
    command.type === "input.compose"
  );
}
/** A Host or Browser Runtime too old for targeted viewing: refused for good, until it updates. */
class TargetedViewingUnsupported extends Error {}
const empty: BrowserWatchState = { frame: null, status: "unavailable", error: null };
/**
 * Cleanup, layout and cursor hints are moot without a live view, so they drop
 * quietly while a view is away; a discrete action must still refuse.
 */
export function browserCommandNeedsNoView(command: BrowserCommand): boolean {
  return (
    command.type === "input.cancel" ||
    command.type === "stream.unsubscribe" ||
    command.type === "viewport.follow" ||
    command.type.startsWith("cursor.")
  );
}
interface ControlConnection {
  readonly sessionId: string;
  readonly socket: WebSocketClient;
  readonly icons: Map<string, string>;
  readonly openedAt: number;
  readonly input: BrowserInputMode;
  readonly snapshot: Extract<BrowserServerMessage, { type: "browser.snapshot" }>;
  target: Watch | null;
  /** Monotonic per-socket revision sent on every Control stream.subscribe. */
  subscriptionRevision: number;
  /** Highest subscriptionRevision confirmed by a non-null browser.surface for the current target. */
  confirmedRevision: number;
  /** Surface currently confirmed admitted by a non-null browser.surface, or null while pending/rejected. */
  confirmedSurfaceId: string | null;
  /** Retired surfaces on this socket (fallback fencing when a Host/mock omits subscriptionRevision). */
  readonly retiredSurfaces: Set<string>;
  admissionId: string;
  /** Outlet-wide monotonic input sequence matching the Host's outlet.inputSequence. */
  sequence: number;
  generation: number;
  closed: boolean;
}
interface Watch {
  readonly sessionId: string;
  readonly surfaceId: string;
  holds: number;
  pictureHolds: number;
  asleepHolds: number;
  /** Holds that keep this target and its last picture without asking for a socket. */
  socketlessHolds: number;
  captureRegionHolds: number;
  frameWindowHolds: number;
  rasterDemandHolds: number;
  videoHolds: number;
  videoNegotiated: boolean;
  videoFallbackSticky: boolean;
  videoGeneration: number;
  videoLastSeq: number;
  videoAwaitingKey: boolean;
  selectedHolds: number;
  /** The density this socket last asked for since its latest subscription. */
  demanded: BrowserRasterDensity | null;
  synchronized: boolean;
  socket: WebSocketClient | null;
  connection: ControlConnection | null;
  state: BrowserWatchState;
  readonly awaiting: Map<string, { readonly receivedAt: number; claimed: boolean }>;
  timer: ReturnType<typeof setTimeout> | null;
  attempt: number;
  /** Frames this target could not read since a socket last stayed up. */
  unreadableFrames: number;
  /** While frames are unreadable, when the next attempt may start. */
  unreadableRetryAt: number;
  terminal: boolean;
  sequence: number;
  generation: number;
  /** Ends the shown refusal of the person's input. */
  refusalTimer: ReturnType<typeof setTimeout> | null;
  /** Physical key codes whose press left this viewer and whose release has not yet gone out. */
  readonly heldKeys: Set<string>;
  /** Recent typing command sequences so overload replies map accurately back to typing. */
  readonly typingSequences: Set<number>;
  lastInputKind: "typing" | "other" | null;
  /** True after a typing overload refusal until the burst goes quiet or a new pointer/cancel runs. */
  typingStopped: boolean;
  typingQuietTimer: ReturnType<typeof setTimeout> | null;
}
/** One producer per exact target, with newest-frame storage and Watch credit. */
export class BrowserWatchStore {
  readonly diagnostics: {
    stage: string;
    frameId?: number;
    bytes?: number;
    durationMs?: number;
    holds?: number;
    code?: number;
    reason?: string;
  }[] = [];
  #diagnose(record: (typeof this.diagnostics)[number]): void {
    if (this.diagnostics.length === 256) this.diagnostics.shift();
    this.diagnostics.push(record);
  }
  #clearVersion = 0;
  readonly #revoked = new Map<string, number>();
  readonly invalidationKey = (sessionId: string, surfaceId: string): string =>
    `${this.#clearVersion}:${this.#revoked.get(this.#key(sessionId, surfaceId)) ?? 0}`;
  #revoke(target: Watch): void {
    const key = this.#key(target.sessionId, target.surfaceId);
    this.#revoked.set(key, (this.#revoked.get(key) ?? 0) + 1);
  }
  readonly #authorityDenied = new Set<string>();
  #authorized: (sessionId: string, surfaceId: string) => boolean = () => true;
  /** No socket at all: the client is offline, or nobody can see it. */
  #suspended = false;
  /** Sockets already open stay, and nothing opens: the client is hidden, inside its grace. */
  #keeping = false;
  #allowed: (sessionId: string, surfaceId: string, asleep: boolean) => boolean = () => true;
  #isAllowed(target: Watch): boolean {
    return this.#allowed(target.sessionId, target.surfaceId, target.asleepHolds > 0);
  }
  readonly #surfaces = new Map<string, Map<string, BrowserViewerSurface>>();
  surface(sessionId: string, surfaceId: string): BrowserViewerSurface | undefined {
    return this.#surfaces.get(sessionId)?.get(surfaceId);
  }
  #disconnect(target: Watch): void {
    const surfaces = this.#surfaces.get(target.sessionId);
    const hadSurface = surfaces?.delete(target.surfaceId) ?? false;
    if (!surfaces?.size) this.#surfaces.delete(target.sessionId);
    this.onDisconnect?.(target.sessionId, target.surfaceId, hadSurface);
  }
  readonly #targets = new Map<string, Watch>();
  /** Admitted Control sockets parked for same-turn handoff to another surface in the same session. */
  readonly #handoff = new Map<string, ControlConnection[]>();
  /** Presenter leases by exact target; a lease may exist before or after its target. */
  readonly #demands = new Map<string, Map<object, BrowserRasterDensity>>();
  readonly #demandPending = new Set<string>();
  readonly #listeners = new Map<string, Set<() => void>>();
  readonly #videoListeners = new Map<string, Set<(frame: BrowserFrameView) => void>>();
  readonly #statusListeners = new Map<string, Set<() => void>>();
  readonly #statuses = new Map<string, BrowserWatchState>();
  status = (sessionId: string, surfaceId: string): BrowserWatchState =>
    this.#statuses.get(this.#key(sessionId, surfaceId)) ?? empty;
  subscribeStatus = (sessionId: string, surfaceId: string, listener: () => void): (() => void) => {
    const key = this.#key(sessionId, surfaceId);
    const listeners = this.#statusListeners.get(key) ?? new Set();
    listeners.add(listener);
    this.#statusListeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#statusListeners.delete(key);
    };
  };
  readonly connect: (sessionId: string, surfaceId: string, asleep: boolean) => WebSocketClient;
  readonly mode: "watch" | "control";
  readonly retryDelay: (attempt: number, unreadableFrames: number) => number;
  readonly captureRegions: () => boolean;
  readonly frameWindows: () => boolean;
  readonly rasterDemands: () => boolean;
  readonly controlRetarget: () => boolean;
  readonly onMessage:
    ((sessionId: string, message: BrowserServerMessage, surfaceId: string) => void) | undefined;
  readonly onDisconnect:
    ((sessionId: string, surfaceId: string, hadSurface: boolean) => void) | undefined;
  readonly onTerminal: ((sessionId: string, surfaceId: string, code: number) => void) | undefined;
  constructor(
    connect: (sessionId: string, surfaceId: string, asleep: boolean) => WebSocketClient,
    mode: "watch" | "control",
    onMessage:
      ((sessionId: string, message: BrowserServerMessage, surfaceId: string) => void) | undefined,
    retryDelay: (attempt: number, unreadableFrames: number) => number,
    captureRegions: () => boolean = () => false,
    onDisconnect?: (sessionId: string, surfaceId: string, hadSurface: boolean) => void,
    frameWindows: () => boolean = () => false,
    rasterDemands: () => boolean = () => false,
    onTerminal?: (sessionId: string, surfaceId: string, code: number) => void,
    controlRetarget: () => boolean = () => false,
  ) {
    this.rasterDemands = rasterDemands;
    this.controlRetarget = controlRetarget;
    this.onDisconnect = onDisconnect;
    this.onTerminal = onTerminal;
    this.captureRegions = captureRegions;
    this.frameWindows = frameWindows;
    this.connect = connect;
    this.mode = mode;
    this.onMessage = onMessage;
    this.retryDelay = retryDelay;
  }
  has(sessionId: string, surfaceId: string): boolean {
    return this.#targets.has(this.#key(sessionId, surfaceId));
  }
  send(sessionId: string, surfaceId: string, command: BrowserCommand): void {
    const target = this.#targets.get(this.#key(sessionId, surfaceId));
    if (
      this.mode !== "control" ||
      !target?.synchronized ||
      target.socket?.readyState !== 1 ||
      (target.connection &&
        (target.connection.confirmedSurfaceId !== target.surfaceId ||
          target.connection.confirmedRevision !== target.connection.subscriptionRevision))
    ) {
      // A connecting or re-targeting socket has admitted no input; a departed socket's
      // Host producer cleanup releases its held state.
      if (command.type === "input.cancel" && target) target.generation++;
      if (browserCommandNeedsNoView(command)) return;
      throw new Error("The targeted browser control is not synchronized.");
    }
    if (target.state.input === "basic" && !browserBasicInputAllows(command)) return;
    if (target.typingStopped && isTypingCommand(command)) {
      this.#holdTypingStop(target);
      // Keep reserved releases for keys already sent before overload so no key stays stuck down.
      if (
        command.type === "input.key" &&
        command.action === "up" &&
        command.code &&
        target.heldKeys.has(command.code)
      ) {
        target.heldKeys.delete(command.code);
      } else {
        return;
      }
    } else if (command.type === "input.cancel") {
      this.#clearTypingStop(target);
      target.heldKeys.clear();
      target.lastInputKind = "other";
    } else if (command.type === "input.pointer" && command.action === "down") {
      this.#clearTypingStop(target);
      target.lastInputKind = "other";
    } else if (isTypingCommand(command)) {
      target.lastInputKind = "typing";
      if (command.type === "input.key" && command.code) {
        if (command.action === "down") target.heldKeys.add(command.code);
        else if (command.action === "up") target.heldKeys.delete(command.code);
      }
    } else if (command.type.startsWith("input.")) {
      target.lastInputKind = "other";
    }
    const sequence = target.connection ? ++target.connection.sequence : ++target.sequence;
    if (isTypingCommand(command)) this.#rememberTypingSequence(target, sequence);
    target.socket.send(
      JSON.stringify(
        TargetedBrowserClientMessageSchema.parse({
          ...command,
          inputSequence: sequence,
          inputGeneration: target.generation,
        }),
      ),
    );
    if (command.type === "input.cancel") target.generation++;
  }
  #rememberTypingSequence(target: Watch, sequence: number): void {
    target.typingSequences.add(sequence);
    if (target.typingSequences.size > maxTrackedTypingSequences) {
      const oldest = target.typingSequences.values().next().value;
      if (oldest !== undefined) target.typingSequences.delete(oldest);
    }
  }
  #clearTypingStop(target: Watch): void {
    if (target.typingQuietTimer) clearTimeout(target.typingQuietTimer);
    target.typingQuietTimer = null;
    target.typingStopped = false;
  }
  #holdTypingStop(target: Watch): void {
    target.typingStopped = true;
    if (target.typingQuietTimer) clearTimeout(target.typingQuietTimer);
    target.typingQuietTimer = setTimeout(() => {
      target.typingQuietTimer = null;
      target.typingStopped = false;
    }, browserTypingBurstQuietMs);
  }
  #clearTypingState(target: Watch): void {
    this.#clearTypingStop(target);
    target.heldKeys.clear();
    target.typingSequences.clear();
    target.lastInputKind = null;
  }
  #endRefusalLater(target: Watch): void {
    if (target.refusalTimer) clearTimeout(target.refusalTimer);
    target.refusalTimer = setTimeout(() => {
      target.refusalTimer = null;
      if (
        this.#targets.get(this.#key(target.sessionId, target.surfaceId)) === target &&
        target.state.inputError
      )
        this.#set(target, { ...target.state, inputError: null });
    }, browserInputRefusalShownMs);
  }
  #key(sessionId: string, surfaceId: string): string {
    return JSON.stringify([sessionId, surfaceId]);
  }
  get = (sessionId: string, surfaceId: string): BrowserWatchState =>
    this.#targets.get(this.#key(sessionId, surfaceId))?.state ?? empty;
  subscribe = (sessionId: string, surfaceId: string, listener: () => void): (() => void) => {
    const key = this.#key(sessionId, surfaceId);
    const listeners = this.#listeners.get(key) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#listeners.delete(key);
    };
  };
  retain(
    sessionId: string,
    surfaceId: string,
    options: {
      readonly picture?: boolean;
      readonly asleep?: boolean;
      readonly captureRegion?: boolean;
      readonly frameWindow?: boolean;
      /** This holder's presenter states its raster density through `rasterDemand`. */
      readonly rasterDemand?: boolean;
      /** Opt into H.264 video streaming when both Host/Runtime and presenter support it. */
      readonly video?: boolean;
      /** Marks the tab as interactively selected by the person on Control admission. */
      readonly selected?: boolean;
      /**
       * False: keep this target and its last picture, and no socket for it. A view nobody can
       * see holds its page this way, so it is no viewer to the Home and still has its picture.
       */
      readonly connect?: boolean;
    } = {},
  ): () => void {
    const socketless = options.connect === false;
    const picture = !socketless && options.picture !== false;
    const asleep = !picture && !socketless && options.asleep === true;
    const selected = !socketless && options.selected === true;
    const key = this.#key(sessionId, surfaceId);
    let target = this.#targets.get(key);
    if (!target) {
      if (this.#targets.size >= 16)
        throw new Error("Too many browser capture targets are retained.");
      target = {
        sessionId,
        surfaceId,
        holds: 0,
        pictureHolds: 0,
        asleepHolds: 0,
        socketlessHolds: 0,
        captureRegionHolds: 0,
        frameWindowHolds: 0,
        rasterDemandHolds: 0,
        videoHolds: 0,
        videoNegotiated: false,
        videoFallbackSticky: false,
        videoGeneration: 0,
        videoLastSeq: 0,
        videoAwaitingKey: true,
        selectedHolds: 0,
        demanded: null,
        synchronized: false,
        socket: null,
        connection: null,
        state: empty,
        awaiting: new Map(),
        timer: null,
        attempt: 0,
        unreadableFrames: 0,
        unreadableRetryAt: 0,
        terminal: false,
        sequence: 0,
        generation: 0,
        refusalTimer: null,
        heldKeys: new Set(),
        typingSequences: new Set(),
        lastInputKind: null,
        typingStopped: false,
        typingQuietTimer: null,
      };
      this.#targets.set(key, target);
    }
    const hadPictures = target.pictureHolds > 0;
    const hadSelected = target.selectedHolds > 0;
    const previouslyOptedIn = target.captureRegionHolds === target.pictureHolds;
    const previouslyWindowed = target.frameWindowHolds === target.pictureHolds;
    const previouslyVideo = target.pictureHolds > 0 && target.videoHolds === target.pictureHolds;
    const captureRegion = picture && options.captureRegion === true;
    const frameWindow = picture && options.frameWindow === true;
    const rasterDemand = picture && options.rasterDemand === true;
    const video = picture && options.video === true;
    target.holds++;
    if (socketless) target.socketlessHolds++;
    if (picture) target.pictureHolds++;
    if (asleep) target.asleepHolds++;
    if (captureRegion) target.captureRegionHolds++;
    if (frameWindow) target.frameWindowHolds++;
    if (rasterDemand) target.rasterDemandHolds++;
    if (video) target.videoHolds++;
    if (selected) target.selectedHolds++;
    if (
      target.synchronized &&
      (hadPictures !== target.pictureHolds > 0 ||
        (!hadSelected && target.selectedHolds > 0) ||
        previouslyOptedIn !== (target.captureRegionHolds === target.pictureHolds) ||
        previouslyWindowed !== (target.frameWindowHolds === target.pictureHolds) ||
        previouslyVideo !== (target.pictureHolds > 0 && target.videoHolds === target.pictureHolds))
    )
      this.#subscribeTarget(target);
    this.#diagnose({ stage: "retain", holds: target.holds });
    if (picture) this.#scheduleDemand(key);
    if (this.#mayOpen(target) && this.#isAllowed(target) && !target.socket && !target.timer)
      this.#open(target);
    const current = target;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#diagnose({ stage: "release", holds: current.holds - 1 });
      const previouslyOptedIn = current.captureRegionHolds === current.pictureHolds;
      const previouslyWindowed = current.frameWindowHolds === current.pictureHolds;
      const previouslyVideo =
        current.pictureHolds > 0 && current.videoHolds === current.pictureHolds;
      if (socketless) current.socketlessHolds--;
      if (picture) current.pictureHolds--;
      if (asleep) current.asleepHolds--;
      if (captureRegion) current.captureRegionHolds--;
      if (frameWindow) current.frameWindowHolds--;
      if (rasterDemand) current.rasterDemandHolds--;
      if (video) current.videoHolds--;
      if (selected) current.selectedHolds--;
      if (--current.holds > 0) {
        // Only socketless holds are left: the socket goes, the target and its picture stay.
        if (!this.#needsSocket(current)) {
          if (current.socket || current.timer) {
            this.#close(current);
            this.#set(current, this.#kept(current));
          }
          return;
        }
        if (asleep && current.asleepHolds === 0 && !this.#isAllowed(current)) {
          this.#close(current);
          this.#set(current, this.#kept(current));
          return;
        }
        if (picture) this.#scheduleDemand(key);
        if (
          (picture && current.pictureHolds === 0) ||
          (selected && current.selectedHolds === 0 && this.controlRetarget()) ||
          previouslyOptedIn !== (current.captureRegionHolds === current.pictureHolds) ||
          previouslyWindowed !== (current.frameWindowHolds === current.pictureHolds) ||
          previouslyVideo !==
            (current.pictureHolds > 0 && current.videoHolds === current.pictureHolds)
        )
          this.#subscribeTarget(current);
        return;
      }
      if (
        this.mode === "control" &&
        current.connection &&
        !current.connection.closed &&
        current.synchronized &&
        current.socket?.readyState === 1 &&
        !this.#suspended &&
        !this.#keeping
      )
        this.#parkHandoff(current);
      else this.#close(current);
      this.#targets.delete(key);
      this.#statuses.delete(key);
      for (const listener of this.#statusListeners.get(key) ?? []) listener();
      this.#notify(current);
    };
  }
  /**
   * One presenter's raster need for an exact target. It asks for the densest
   * raster until it has measured; the target asks for its leases' maximum.
   */
  rasterDemand(sessionId: string, surfaceId: string): BrowserRasterDemand {
    const key = this.#key(sessionId, surfaceId);
    const lease = {};
    let leases = this.#demands.get(key);
    if (!leases) {
      leases = new Map();
      this.#demands.set(key, leases);
    }
    leases.set(lease, 2);
    this.#scheduleDemand(key);
    let released = false;
    return {
      update: (density) => {
        if (released || leases.get(lease) === density) return;
        leases.set(lease, density);
        this.#scheduleDemand(key);
      },
      release: () => {
        if (released) return;
        released = true;
        leases.delete(lease);
        if (!leases.size && this.#demands.get(key) === leases) this.#demands.delete(key);
        this.#scheduleDemand(key);
      },
    };
  }
  /** React remounts and resize bursts settle within one turn; only the result is sent. */
  #scheduleDemand(key: string): void {
    if (this.#demandPending.has(key)) return;
    this.#demandPending.add(key);
    queueMicrotask(() => {
      this.#demandPending.delete(key);
      const target = this.#targets.get(key);
      if (target) this.#sendDemand(target);
    });
  }
  #sendDemand(target: Watch): void {
    if (
      !this.rasterDemands() ||
      !target.synchronized ||
      target.socket?.readyState !== 1 ||
      target.pictureHolds === 0 ||
      (target.connection &&
        (target.connection.confirmedSurfaceId !== target.surfaceId ||
          target.connection.confirmedRevision !== target.connection.subscriptionRevision))
    )
      return;
    const leases = this.#demands.get(this.#key(target.sessionId, target.surfaceId));
    // A holder that never states its need, such as an older presenter, keeps the densest raster.
    const density: BrowserRasterDensity =
      target.rasterDemandHolds === target.pictureHolds && leases?.size
        ? [...leases.values()].reduce((max, value) => (value > max ? value : max))
        : 2;
    if (density === target.demanded) return;
    target.demanded = density;
    target.socket.send(
      JSON.stringify(
        TargetedBrowserClientMessageSchema.parse({
          type: "stream.demand",
          surfaceId: target.surfaceId,
          density,
        }),
      ),
    );
  }
  claim(sessionId: string, surfaceId: string, token: string): void {
    const receipt = this.#targets.get(this.#key(sessionId, surfaceId))?.awaiting.get(token);
    if (receipt) receipt.claimed = true;
  }
  accept(sessionId: string, surfaceId: string, token: string): void {
    const target = this.#targets.get(this.#key(sessionId, surfaceId));
    const receipt = target?.awaiting.get(token);
    if (!target || !receipt) return;
    this.#diagnose({ stage: "credit", durationMs: performance.now() - receipt.receivedAt });
    target.awaiting.delete(token);
    if (target.socket?.readyState === 1)
      target.socket.send(
        JSON.stringify(
          TargetedBrowserClientMessageSchema.parse({ type: "stream.ack", surfaceId, token }),
        ),
      );
  }
  /** No socket while suspended: the client is offline, or nobody can see it. */
  suspend(suspended: boolean): void {
    this.presence(suspended ? "closed" : "open");
  }
  /**
   * Whether this client is a viewer. `open`: sockets open as holds need them. `keep`: nobody
   * can see the client, inside its grace: sockets already open stay, and nothing opens, not even
   * a reconnect or a new hold. `closed`: no socket at all. Targets and their last pictures stay
   * in every mode.
   */
  presence(mode: "open" | "keep" | "closed"): void {
    this.#suspended = mode === "closed";
    this.#keeping = mode === "keep";
    if (this.#suspended || this.#keeping) this.#closeHandoffs();
    this.reconcile(this.#allowed, this.#authorized);
  }
  #needsSocket(target: Watch): boolean {
    return target.holds > target.socketlessHolds;
  }
  #mayOpen(target: Watch): boolean {
    return !this.#suspended && !this.#keeping && this.#needsSocket(target);
  }
  reconcile(
    allowed: (sessionId: string, surfaceId: string, asleep: boolean) => boolean = this.#allowed,
    authorized: (sessionId: string, surfaceId: string) => boolean = this.#authorized,
  ): void {
    this.#allowed = allowed;
    this.#authorized = authorized;
    // A displayed canvas can outlive its transport lease. Revoke those listeners too.
    for (const key of new Set([...this.#targets.keys(), ...this.#listeners.keys()])) {
      const [sessionId, surfaceId] = JSON.parse(key) as [string, string];
      if (authorized(sessionId, surfaceId)) {
        this.#authorityDenied.delete(key);
        continue;
      }
      if (this.#authorityDenied.has(key)) continue;
      this.#authorityDenied.add(key);
      this.#revoked.set(key, (this.#revoked.get(key) ?? 0) + 1);
      const target = this.#targets.get(key);
      if (target) {
        this.#close(target);
        this.#set(target, empty);
      } else for (const listener of this.#listeners.get(key) ?? []) listener();
    }
    for (const target of this.#targets.values()) {
      if (!authorized(target.sessionId, target.surfaceId)) continue;
      if (!this.#isAllowed(target)) {
        this.#close(target);
        this.#set(target, this.#kept(target));
      } else if (this.#suspended || !this.#needsSocket(target)) {
        if (!target.socket && !target.timer) continue;
        this.#close(target);
        this.#set(target, this.#kept(target));
      } else if (this.#keeping) continue;
      else if (!target.socket && !target.timer && !target.terminal) this.#open(target);
    }
  }
  /**
   * Every socket is suspect after a network change: each is replaced at once,
   * and its picture stays until the new socket draws one.
   */
  reconnect(): void {
    this.#closeHandoffs();
    for (const target of this.#targets.values()) {
      if (target.terminal) continue;
      this.#close(target);
      this.#set(target, this.#kept(target));
    }
    this.reconcile(this.#allowed, this.#authorized);
  }
  capabilitiesChanged(): void {
    for (const target of this.#targets.values()) {
      if (
        target.synchronized &&
        target.socket?.readyState === 1 &&
        !this.#suspended &&
        this.#isAllowed(target)
      )
        this.#subscribeTarget(target);
    }
  }
  clear(): void {
    this.#closeHandoffs();
    this.#clearVersion++;
    this.#revoked.clear();
    this.#authorityDenied.clear();
    for (const target of this.#targets.values()) {
      this.#close(target);
      this.#set(target, empty);
    }
    for (const [key, listeners] of this.#listeners)
      if (!this.#targets.has(key)) for (const listener of listeners) listener();
  }
  dispose(): void {
    for (const target of this.#targets.values())
      if (target.refusalTimer) clearTimeout(target.refusalTimer);
    this.clear();
    this.#targets.clear();
    this.#listeners.clear();
    this.#statuses.clear();
    this.#statusListeners.clear();
    this.#demands.clear();
  }
  #takeHandoff(sessionId: string): ControlConnection | null {
    const parked = this.#handoff.get(sessionId);
    while (parked?.length) {
      const connection = parked.pop()!;
      if (!parked.length) this.#handoff.delete(sessionId);
      if (!connection.closed && connection.socket.readyState === 1) return connection;
    }
    return null;
  }
  #parkHandoff(target: Watch): void {
    const connection = target.connection;
    if (!connection) return;
    this.#disconnect(target);
    this.#clearTypingState(target);
    if (target.timer) clearTimeout(target.timer);
    target.timer = null;
    for (const token of target.awaiting.keys())
      this.accept(target.sessionId, target.surfaceId, token);
    target.awaiting.clear();
    connection.generation = Math.max(connection.generation, target.generation);
    connection.retiredSurfaces.add(target.surfaceId);
    connection.target = null;
    connection.confirmedSurfaceId = null;
    target.socket = null;
    target.connection = null;
    target.synchronized = false;
    const parked = this.#handoff.get(target.sessionId) ?? [];
    parked.push(connection);
    this.#handoff.set(target.sessionId, parked);
    queueMicrotask(() => {
      const list = this.#handoff.get(connection.sessionId);
      const index = list?.indexOf(connection) ?? -1;
      if (index === -1 || connection.target !== null || connection.closed) return;
      list!.splice(index, 1);
      if (!list!.length) this.#handoff.delete(connection.sessionId);
      connection.closed = true;
      this.#diagnose({ stage: "local-close", code: 1000, reason: "target-released" });
      connection.socket.close(1000, "Target released");
    });
  }
  #closeHandoffs(): void {
    for (const list of this.#handoff.values()) {
      for (const connection of list) {
        if (connection.closed) continue;
        connection.closed = true;
        this.#diagnose({ stage: "local-close", code: 1000, reason: "target-released" });
        connection.socket.close(1000, "Target released");
      }
    }
    this.#handoff.clear();
  }
  #open(initialTarget: Watch): void {
    if (
      !this.#mayOpen(initialTarget) ||
      !this.#isAllowed(initialTarget) ||
      !this.#authorized(initialTarget.sessionId, initialTarget.surfaceId)
    )
      return;
    const wait =
      initialTarget.unreadableFrames > 0 ? initialTarget.unreadableRetryAt - Date.now() : 0;
    if (wait > 0) {
      initialTarget.timer ??= setTimeout(() => {
        initialTarget.timer = null;
        this.#open(initialTarget);
      }, wait);
      return;
    }
    if (this.mode === "control" && this.controlRetarget()) {
      const reused = this.#takeHandoff(initialTarget.sessionId);
      if (reused) {
        const admissionId = crypto.randomUUID();
        reused.target = initialTarget;
        reused.confirmedSurfaceId = null;
        reused.admissionId = admissionId;
        initialTarget.socket = reused.socket;
        initialTarget.connection = reused;
        initialTarget.synchronized = true;
        initialTarget.videoNegotiated = reused.snapshot.video?.includes("h264") === true;
        initialTarget.attempt = 0;
        initialTarget.generation = Math.max(initialTarget.generation, reused.generation + 1);
        this.onMessage?.(initialTarget.sessionId, reused.snapshot, initialTarget.surfaceId);
        this.#subscribeTarget(initialTarget);
        // A re-targeted Control socket waits for the Host's confirmed browser.surface
        // at this subscriptionRevision before publishing B as admitted.
        this.#set(initialTarget, {
          ...this.#kept(initialTarget),
          input: reused.input,
          status: "connecting",
        });
        return;
      }
    }
    let socket: WebSocketClient;
    try {
      socket = this.connect(
        initialTarget.sessionId,
        initialTarget.surfaceId,
        initialTarget.asleepHolds > 0,
      );
    } catch {
      this.#set(initialTarget, { ...empty, error: openFailed });
      return;
    }
    initialTarget.socket = socket;
    if (initialTarget.unreadableFrames > 0)
      initialTarget.unreadableRetryAt =
        Date.now() + this.retryDelay(initialTarget.attempt, initialTarget.unreadableFrames);
    const initialAdmissionId = crypto.randomUUID();
    socket.binaryType = "arraybuffer";
    this.#set(initialTarget, { ...this.#kept(initialTarget), status: "connecting" });
    let synchronized = false;
    let connection: ControlConnection | null = null;
    const icons = new Map<string, string>();
    const openedAt = Date.now();
    // Until the Host answers the subscription for this surface, it treats the
    // socket as a viewer of the previous/active surface; such events are not ours.
    let localSubscribed = false;
    const activeTarget = (): Watch | null => (connection ? connection.target : initialTarget);
    const isSubscribed = (): boolean =>
      connection
        ? connection.confirmedRevision === connection.subscriptionRevision &&
          connection.subscriptionRevision > 0
        : localSubscribed;
    const isStaleRevision = (revision: number | undefined): boolean => {
      if (!connection || revision === undefined) return false;
      if (revision < connection.subscriptionRevision) return true;
      if (revision > connection.subscriptionRevision)
        throw new Error("The browser subscription revision is ahead of this viewer.");
      return false;
    };
    const isRetiredSurface = (surfaceId: string, revision: number | undefined): boolean => {
      if (revision !== undefined) return isStaleRevision(revision);
      return (
        connection !== null &&
        connection.retiredSurfaces.has(surfaceId) &&
        connection.confirmedRevision < connection.subscriptionRevision
      );
    };
    const currentAdmissionId = (): string =>
      connection ? connection.admissionId : initialAdmissionId;
    const forgetFailures = (target: Watch) => {
      if (Date.now() - openedAt >= healthySocketMs) target.unreadableFrames = 0;
    };
    const fail = (
      error: unknown,
      unreadable = error instanceof z.ZodError || error instanceof SyntaxError,
    ) => {
      const target = activeTarget();
      if (!target || target.socket !== socket) return;
      if (connection) connection.closed = true;
      this.#disconnect(target);
      this.#clearTypingState(target);
      target.socket = null;
      target.connection = null;
      target.synchronized = false;
      target.awaiting.clear();
      // A new socket's snapshot and subscription replace everything a frame
      // could have carried. Any other failure is a refusal or a wrong target.
      if (unreadable) {
        target.unreadableFrames += 1;
        this.#diagnose({ stage: "unreadable-frame" });
        socket.close(4002, "Invalid browser protocol frame");
        this.#set(target, this.#kept(target));
        this.#retry(target);
        return;
      }
      target.terminal = true;
      this.#revoke(target);
      socket.close(4002, "Targeted browser protocol required");
      this.#set(target, {
        ...empty,
        error: error instanceof TargetedViewingUnsupported ? { code: "update-server" } : openFailed,
      });
    };
    socket.addEventListener("message", ({ data }) => {
      if (connection?.closed) return;
      const target = activeTarget();
      if (!target) {
        // Parked for same-turn handoff: keep icon cache coherent, drop or close on status.
        if (typeof data === "string" && data.length <= 1024 * 1024) {
          try {
            const parsed = BrowserServerMessageSchema.parse(JSON.parse(data));
            if (parsed.type === "browser.tab.icon") icons.set(parsed.key, parsed.favicon);
            else if (parsed.type === "browser.status" && connection) {
              connection.closed = true;
              const list = this.#handoff.get(connection.sessionId);
              const index = list?.indexOf(connection) ?? -1;
              if (index !== -1) list!.splice(index, 1);
              if (list && !list.length) this.#handoff.delete(connection.sessionId);
              socket.close(1000, "Target released");
            }
          } catch {
            // A malformed frame on a parked socket will close on eviction if unclaimed.
          }
        }
        return;
      }
      if (target.socket !== socket) return;
      try {
        if (typeof data === "string") {
          if (data.length > 1024 * 1024)
            return fail(new Error("Browser message exceeds its byte limit."), true);
          let message = BrowserServerMessageSchema.parse(JSON.parse(data));
          forgetFailures(target);
          const messageRevision =
            "subscriptionRevision" in message ? message.subscriptionRevision : undefined;
          if (message.type !== "browser.snapshot" && isStaleRevision(messageRevision)) return;
          if (message.type === "browser.snapshot") {
            if (
              synchronized ||
              message.sessionId !== target.sessionId ||
              message.targetedStreamingVersion !== 1
            )
              throw new TargetedViewingUnsupported(
                "Update the Host and Browser Runtime for targeted viewing.",
              );
            synchronized = true;
            target.synchronized = true;
            target.videoNegotiated = message.video?.includes("h264") === true;
            target.attempt = 0;
            const input = browserInputMode(message.editingVersion, message.basicInput);
            if (this.mode === "control" && this.controlRetarget()) {
              connection = {
                sessionId: target.sessionId,
                socket,
                icons,
                openedAt,
                input,
                snapshot: message,
                target,
                subscriptionRevision: 0,
                confirmedRevision: 0,
                confirmedSurfaceId: null,
                retiredSurfaces: new Set(),
                admissionId: initialAdmissionId,
                sequence: target.sequence,
                generation: target.generation,
                closed: false,
              };
              target.connection = connection;
              this.#subscribeTarget(target);
              // Wait for Host-confirmed browser.surface at revision 1 before publishing
              // admission or sending stream.demand, matching Desktop's input attribution boundary.
              this.#set(target, {
                ...this.#kept(target),
                input,
                status: "connecting",
              });
            } else {
              this.#subscribeTarget(target);
              this.#set(target, {
                ...this.#kept(target),
                admitted: true,
                admissionId: currentAdmissionId(),
                input,
                status: target.pictureHolds ? "connecting" : "live",
              });
            }
          } else if (!synchronized) throw new Error("Browser event arrived before its snapshot.");
          else if (message.type === "browser.tab.icon") {
            icons.set(message.key, message.favicon);
            return;
          } else if (message.type === "browser.surface") {
            if (
              message.surfaceId !== target.surfaceId ||
              (message.surface && message.surface.id !== target.surfaceId)
            ) {
              if (
                isRetiredSurface(message.surfaceId, messageRevision) &&
                (!message.surface || message.surface.id === message.surfaceId)
              )
                return;
              throw new Error("The surface metadata does not match the subscribed target.");
            }
            if (connection && messageRevision !== connection.subscriptionRevision) return;
            if (message.surface && message.icon !== undefined) {
              const favicon = message.icon === null ? null : icons.get(message.icon);
              if (favicon === undefined) throw new Error("The viewer icon has not been delivered.");
              message = { ...message, surface: { ...message.surface, favicon } };
            }
            const surfaces =
              this.#surfaces.get(target.sessionId) ?? new Map<string, BrowserViewerSurface>();
            if (message.surface) surfaces.set(target.surfaceId, message.surface);
            else surfaces.delete(target.surfaceId);
            if (surfaces.size) this.#surfaces.set(target.sessionId, surfaces);
            else this.#surfaces.delete(target.sessionId);
            if (connection) {
              if (message.surface) {
                const wasUnadmitted =
                  connection.confirmedSurfaceId !== target.surfaceId ||
                  connection.confirmedRevision !== connection.subscriptionRevision;
                connection.confirmedRevision = connection.subscriptionRevision;
                connection.confirmedSurfaceId = target.surfaceId;
                connection.retiredSurfaces.clear();
                const capacityRefused =
                  target.state.status === "unavailable" &&
                  target.state.error?.reason === "browser-capture-limit";
                if (wasUnadmitted || !target.state.admitted) {
                  this.#set(target, {
                    ...this.#kept(target),
                    admitted: true,
                    admissionId: connection.admissionId,
                    input: connection.input,
                    ...(capacityRefused
                      ? { status: "unavailable" as const, error: target.state.error }
                      : {
                          status:
                            target.pictureHolds && !target.state.frame ? "connecting" : "live",
                        }),
                  });
                }
                this.#scheduleDemand(this.#key(target.sessionId, target.surfaceId));
              } else {
                connection.confirmedSurfaceId = null;
                if (target.state.admitted) {
                  this.#set(target, {
                    ...this.#kept(target),
                    input: connection.input,
                    status: "connecting",
                  });
                }
              }
            } else {
              localSubscribed = true;
            }
          } else if (message.type === "browser.status") {
            this.#close(target);
            this.#revoke(target);
            this.#set(target, empty);
          } else if (message.type === "browser.stream.state") {
            if (message.surfaceId !== target.surfaceId) {
              if (isRetiredSurface(message.surfaceId, messageRevision)) return;
              throw new Error("The capture outcome does not match the subscribed target.");
            }
            if (connection && messageRevision !== connection.subscriptionRevision) return;
            if (message.state === "capacity") {
              for (const token of target.awaiting.keys())
                this.accept(target.sessionId, target.surfaceId, token);
              const admitted =
                !connection ||
                (connection.confirmedSurfaceId === target.surfaceId &&
                  connection.confirmedRevision === connection.subscriptionRevision);
              this.#set(target, {
                ...this.#kept(target),
                ...(admitted ? { admitted: true, admissionId: currentAdmissionId() } : {}),
                status: "unavailable",
                error: { code: "rejected", reason: "browser-capture-limit", done: "shown" },
              });
            } else if (target.pictureHolds && target.state.status !== "live") {
              const admitted =
                !connection ||
                (connection.confirmedSurfaceId === target.surfaceId &&
                  connection.confirmedRevision === connection.subscriptionRevision);
              if (admitted || target.state.error?.reason === "browser-capture-limit")
                this.#set(target, {
                  ...this.#kept(target),
                  ...(admitted ? { admitted: true, admissionId: currentAdmissionId() } : {}),
                  status: "connecting",
                });
            }
          } else if (message.type === "browser.error") {
            if (
              message.error.reason === "unsupported-operation" ||
              message.error.reason === "target-suspended"
            ) {
              this.onMessage?.(target.sessionId, message, target.surfaceId);
              return;
            }
            if (message.error.reason === "browser-target-control-unsupported")
              throw new TargetedViewingUnsupported(message.error.message);
            if (
              message.error.reason === "browser-input-canceled" &&
              message.inputGeneration !== undefined
            )
              target.generation = Math.max(target.generation, message.inputGeneration + 1);
            if (this.mode === "control") {
              const isTypingOverload =
                message.error.reason === "browser-input-overload" &&
                (message.inputSequence !== undefined
                  ? target.typingSequences.has(message.inputSequence)
                  : target.typingStopped ||
                    target.heldKeys.size > 0 ||
                    target.lastInputKind === "typing");
              if (isTypingOverload) {
                const alreadyStopped =
                  target.typingStopped &&
                  target.state.inputError?.reason === "browser-typing-overload";
                this.#holdTypingStop(target);
                if (!alreadyStopped) {
                  this.#set(target, {
                    ...target.state,
                    inputError: {
                      code: "rejected",
                      action: "send that to the page",
                      done: "sent",
                      reason: "browser-typing-overload",
                    },
                  });
                }
                this.#endRefusalLater(target);
              } else {
                this.#set(target, {
                  ...target.state,
                  inputError: {
                    code: "rejected",
                    action: "send that to the page",
                    done: "sent",
                    ...(message.error.reason ? { reason: message.error.reason } : {}),
                  },
                });
                this.#endRefusalLater(target);
              }
            }
            this.onMessage?.(target.sessionId, message, target.surfaceId);
            return;
          }
          if (
            !connection &&
            message.type === "browser.dialog.changed" &&
            message.surfaceId === target.surfaceId
          )
            localSubscribed = true;
          const surface =
            message.type === "browser.dialog.changed"
              ? (message.dialog?.surfaceId ?? message.surfaceId)
              : [
                    "browser.cursor",
                    "browser.editing",
                    "browser.contextmenu",
                    "clipboard.result",
                    "clipboard.written",
                    "clipboard.data",
                  ].includes(message.type) && "surfaceId" in message
                ? message.surfaceId
                : target.surfaceId;
          if (surface !== target.surfaceId) {
            if (
              !isSubscribed() ||
              (typeof surface === "string" && isRetiredSurface(surface, messageRevision))
            )
              return;
            throw new Error(
              message.type === "browser.dialog.changed"
                ? "The dialog event does not match the controlled surface."
                : message.type === "clipboard.data"
                  ? "The clipboard event does not match the controlled surface."
                  : "The editing event does not match the controlled surface.",
            );
          }
          this.onMessage?.(target.sessionId, message, target.surfaceId);
          return;
        }
        if (!synchronized || !(data instanceof ArrayBuffer))
          throw new Error("Unexpected browser frame.");
        let frame: ReturnType<typeof decodeBrowserFrameEnvelope>;
        try {
          frame = decodeBrowserFrameEnvelope(new Uint8Array(data), 8 * 1024 * 1024);
        } catch (error) {
          // The decoder reports bad bytes as plain errors, and bad bytes refuse nothing.
          fail(error, true);
          return;
        }
        forgetFailures(target);
        if (isStaleRevision(frame.header.subscriptionRevision)) return;
        if (
          frame.header.surfaceId !== target.surfaceId &&
          isRetiredSurface(frame.header.surfaceId, frame.header.subscriptionRevision)
        )
          return;
        if (
          frame.header.surfaceId !== target.surfaceId ||
          frame.header.geometryRevision === undefined ||
          !frame.header.watchToken
        )
          throw new Error("The browser frame does not match the subscribed target and geometry.");
        if (target.awaiting.has(frame.header.watchToken) || target.awaiting.size >= 8)
          throw new Error("Browser frame receipts exceeded the negotiated window.");
        target.awaiting.set(frame.header.watchToken, {
          receivedAt: performance.now(),
          claimed: false,
        });
        this.#diagnose({
          stage: "receipt",
          frameId: frame.header.frameId,
          bytes: frame.data.byteLength,
        });
        // A cached frame can arrive ahead of browser.surface (e.g. while Host sends a favicon).
        // Buffer the frame without admitting until Host confirms browser.surface at this revision.
        const admitted =
          !connection ||
          (connection.confirmedSurfaceId === target.surfaceId &&
            connection.confirmedRevision === connection.subscriptionRevision);
        const frameView: BrowserFrameView = {
          header: frame.header,
          data: new Uint8Array(data, 4 + new DataView(data).getUint32(0)),
        };
        if (frame.header.encoding === "h264") {
          const gen = frame.header.generation!;
          const seq = frame.header.seq!;
          const key = frame.header.key!;
          let videoAccepted = false;
          if (gen > target.videoGeneration) {
            if (key && seq === 1) {
              target.videoGeneration = gen;
              target.videoLastSeq = 1;
              target.videoAwaitingKey = false;
              videoAccepted = true;
            }
          } else if (
            gen === target.videoGeneration &&
            !target.videoAwaitingKey &&
            seq === target.videoLastSeq + 1
          ) {
            target.videoLastSeq = seq;
            videoAccepted = true;
          }
          if (!videoAccepted) {
            target.videoAwaitingKey = true;
            this.accept(target.sessionId, target.surfaceId, frame.header.watchToken);
            this.requestKeyframe(target.sessionId, target.surfaceId);
            return;
          }
          const videoKey = this.#key(target.sessionId, target.surfaceId);
          const videoListeners = this.#videoListeners.get(videoKey);
          if (videoListeners && videoListeners.size > 0) {
            // Claim BEFORE #set so #set never auto-acks an undecoded H.264 chunk.
            this.claim(target.sessionId, target.surfaceId, frame.header.watchToken);
            this.#set(target, {
              ...(admitted ? { admitted: true, admissionId: currentAdmissionId() } : {}),
              ...(target.state.input ? { input: target.state.input } : {}),
              error:
                target.state.error?.reason === "browser-capture-limit" ? null : target.state.error,
              inputError: target.state.inputError ?? null,
              status: admitted ? "live" : "connecting",
              frame: frameView,
            });
            for (const listener of Array.from(videoListeners)) listener(frameView);
          } else {
            this.#set(target, {
              ...(admitted ? { admitted: true, admissionId: currentAdmissionId() } : {}),
              ...(target.state.input ? { input: target.state.input } : {}),
              error:
                target.state.error?.reason === "browser-capture-limit" ? null : target.state.error,
              inputError: target.state.inputError ?? null,
              status: admitted ? "live" : "connecting",
              frame: frameView,
            });
            this.accept(target.sessionId, target.surfaceId, frame.header.watchToken);
          }
          return;
        }
        this.#set(target, {
          ...(admitted ? { admitted: true, admissionId: currentAdmissionId() } : {}),
          ...(target.state.input ? { input: target.state.input } : {}),
          error: target.state.error?.reason === "browser-capture-limit" ? null : target.state.error,
          inputError: target.state.inputError ?? null,
          status: admitted ? "live" : "connecting",
          frame: frameView,
        });
      } catch (error) {
        fail(error);
      }
    });
    socket.addEventListener("close", (event) => {
      if (connection?.closed) return;
      const target = activeTarget();
      if (!target) {
        if (connection) {
          connection.closed = true;
          const list = this.#handoff.get(connection.sessionId);
          const index = list?.indexOf(connection) ?? -1;
          if (index !== -1) list!.splice(index, 1);
          if (list && !list.length) this.#handoff.delete(connection.sessionId);
        }
        return;
      }
      if (target.socket !== socket) return;
      if (connection) connection.closed = true;
      this.#diagnose({
        stage: "peer-close",
        code: event.code,
        reason:
          event.code === 4003 ? "access-ended" : event.code === 4002 ? "protocol" : "transport",
      });
      this.#disconnect(target);
      this.#clearTypingState(target);
      target.socket = null;
      target.connection = null;
      target.synchronized = false;
      target.awaiting.clear();
      target.terminal = event.code === 4002 || event.code === 4003 || event.code === 1008;
      if (target.terminal) this.#revoke(target);
      this.#set(target, {
        ...(target.terminal ? empty : this.#kept(target)),
        error: target.terminal ? { code: "access-lost" } : null,
      });
      if (target.terminal) this.onTerminal?.(target.sessionId, target.surfaceId, event.code);
      if (target.state.error === null) this.#retry(target);
    });
  }
  #retry(target: Watch): void {
    if (!this.#mayOpen(target) || !target.holds) return;
    const delay = this.retryDelay(target.attempt++, target.unreadableFrames);
    if (target.unreadableFrames > 0) target.unreadableRetryAt = Date.now() + delay;
    target.timer = setTimeout(() => {
      target.timer = null;
      this.#open(target);
    }, delay);
  }
  #subscribeTarget(target: Watch): void {
    for (const token of target.awaiting.keys())
      this.accept(target.sessionId, target.surfaceId, token);
    target.videoGeneration = 0;
    target.videoLastSeq = 0;
    target.videoAwaitingKey = true;
    const subscriptionRevision = target.connection
      ? ++target.connection.subscriptionRevision
      : undefined;
    if (target.connection) {
      target.connection.confirmedSurfaceId = null;
      if (target.state.admitted || target.state.error?.reason === "browser-capture-limit") {
        this.#set(target, {
          ...this.#kept(target),
          input: target.connection.input,
          status: "connecting",
        });
      }
    }
    const wantVideo =
      target.pictureHolds > 0 &&
      target.videoHolds === target.pictureHolds &&
      target.videoNegotiated &&
      !target.videoFallbackSticky;
    target.socket?.send(
      JSON.stringify(
        TargetedBrowserClientMessageSchema.parse({
          type: "stream.subscribe",
          ...(target.pictureHolds > 0 &&
          target.captureRegionHolds === target.pictureHolds &&
          this.captureRegions()
            ? { captureRegion: true }
            : {}),
          ...(target.pictureHolds > 0 &&
          target.frameWindowHolds === target.pictureHolds &&
          this.frameWindows()
            ? { frameWindow: 1 }
            : {}),
          ...(wantVideo ? { video: "h264" as const } : {}),
          ...(subscriptionRevision !== undefined ? { subscriptionRevision } : {}),
          ...(this.mode === "control" && target.selectedHolds > 0 && this.controlRetarget()
            ? { selected: true }
            : {}),
          surfaceId: target.surfaceId,
          ...(target.pictureHolds ? {} : { frames: false }),
        }),
      ),
    );
    // Each subscription states its demand afresh rather than trusting what the Host kept.
    target.demanded = null;
    this.#scheduleDemand(this.#key(target.sessionId, target.surfaceId));
  }

  subscribeVideo(
    sessionId: string,
    surfaceId: string,
    listener: (frame: BrowserFrameView) => void,
  ): () => void {
    const key = this.#key(sessionId, surfaceId);
    const listeners = this.#videoListeners.get(key) ?? new Set();
    listeners.add(listener);
    this.#videoListeners.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.#videoListeners.delete(key);
    };
  }

  requestKeyframe(sessionId: string, surfaceId: string): void {
    const target = this.#targets.get(this.#key(sessionId, surfaceId));
    if (
      !target ||
      !target.synchronized ||
      !target.videoNegotiated ||
      target.videoFallbackSticky ||
      target.socket?.readyState !== 1
    )
      return;
    target.socket.send(
      JSON.stringify(
        TargetedBrowserClientMessageSchema.parse({
          type: "stream.keyframe",
          surfaceId: target.surfaceId,
        }),
      ),
    );
  }

  fallbackVideoToJpeg(sessionId: string, surfaceId: string): void {
    const target = this.#targets.get(this.#key(sessionId, surfaceId));
    if (!target || target.videoFallbackSticky) return;
    target.videoFallbackSticky = true;
    if (target.synchronized && target.pictureHolds > 0) {
      this.#subscribeTarget(target);
    }
  }
  #close(target: Watch): void {
    this.#disconnect(target);
    this.#clearTypingState(target);
    if (target.timer) clearTimeout(target.timer);
    target.timer = null;
    const socket = target.socket;
    if (target.connection) {
      target.connection.closed = true;
      target.connection.target = null;
      target.connection = null;
    }
    for (const token of target.awaiting.keys())
      this.accept(target.sessionId, target.surfaceId, token);
    target.socket = null;
    target.awaiting.clear();
    target.synchronized = false;
    this.#diagnose({ stage: "local-close", code: 1000, reason: "target-released" });
    socket?.close(1000, "Target released");
  }
  /**
   * A paused or reconnecting target keeps its last picture until a newer one
   * replaces it; nothing about it is current, so it takes no input.
   */
  #kept(target: Watch): BrowserWatchState {
    return {
      ...empty,
      frame: target.state.frame,
      status: "connecting",
      ...(target.state.input ? { input: target.state.input } : {}),
    };
  }
  #set(target: Watch, state: BrowserWatchState): void {
    const before = target.state;
    target.state = state;
    if (before.frame !== state.frame) {
      // An imperative presenter may still be decoding the previous delivery.
      // A batched subscriber may never see it: only unclaimed replacements
      // are the store's to discard. Clearing retires all deliveries.
      if (state.frame === null)
        for (const token of target.awaiting.keys())
          this.accept(target.sessionId, target.surfaceId, token);
      else if (before.frame?.header.watchToken) {
        const token = before.frame.header.watchToken;
        if (!target.awaiting.get(token)?.claimed)
          this.accept(target.sessionId, target.surfaceId, token);
      }
    }
    if (
      before.admitted !== state.admitted ||
      before.admissionId !== state.admissionId ||
      before.status !== state.status ||
      before.error !== state.error ||
      before.inputError !== state.inputError ||
      before.input !== state.input ||
      before.frame?.header.surfaceId !== state.frame?.header.surfaceId ||
      before.frame?.header.geometryRevision !== state.frame?.header.geometryRevision
    ) {
      const key = this.#key(target.sessionId, target.surfaceId);
      this.#statuses.set(key, { ...state, frame: null });
      for (const listener of this.#statusListeners.get(key) ?? []) listener();
    }
    this.#notify(target);
  }
  #notify(target: Watch): void {
    for (const listener of this.#listeners.get(this.#key(target.sessionId, target.surfaceId)) ?? [])
      listener();
  }
}
