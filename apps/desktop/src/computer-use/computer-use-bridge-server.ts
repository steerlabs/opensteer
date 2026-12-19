import { waitForWorkerDrain, type ComputerUseWorkerDrain } from "./worker-drain.js";
export type { ComputerUseWorkerDrain } from "./worker-drain.js";
import type {
  DesktopIphoneRunnerPort,
  DesktopIphoneRunnerConnection,
} from "../iphone/iphone-service.js";
import {
  iphoneRunnerBridgeHeader,
  iphoneRunnerMethodSchema,
  iphoneRunnerResults,
  iphoneRunnerParams,
  type IphoneMediaAttachment,
} from "@opensteer/protocol/iphone-bridge";
import { IphoneServiceError } from "../iphone/iphone-store.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createConnection } from "node:net";
import { once } from "node:events";
import { closeHttpServerNow, refuseConnection } from "@opensteer/shared/httpServer";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import { getDeviceDefinition } from "@opensteer/integration-catalog/devices";
import type { IntegrationAccess } from "@opensteer/integration-core/access";
import { parseComputerAppConfig } from "@opensteer/integration-core/computer-app";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { z } from "zod";
import {
  DisplayAckSchema,
  displayMaxEnvelopeBytes,
  displayMaxHeaderBytes,
  computerUseBridgePasswordsParams,
  type LoginReceiverKey,
  type PasswordSignInAuthorityCommand,
  type PasswordSignInAuthorityEvent,
  type PasswordSignInAuthorityResult,
  macDisplayMaxWindows,
  DisplayDemandSchema,
  macWindowVideoParams,
  type DisplayProducerSource,
  ComputerViewHelperRequestSchema,
  type ComputerViewNativeRequest,
  type DesktopUseComputerViewInput,
  ComputerUseBridgeFrameSchema,
  AppleDataBridgeMethodSchema,
  AppleDataHelperRequestSchema,
  ComputerUseDataAppIdSchema,
  type AppleDataBridgeMethod,
  type AppleDataPluginsMcpParams,
  ComputerUseHelperRequestSchema,
  ComputerUseSessionIdSchema,
  computerUseBridgeMaxFrameBytes,
  computerUseBridgeDriverHeader,
  computerUseBridgeMacSessionHeader,
  computerUseBridgeOwnerInputHeader,
  computerUseBridgePluginsHeader,
  macSessionProblem,
  computerUseBridgeVideoProfileHeader,
  computerUseRequestMayHaveEffect,
  type ComputerUseBridgeDriver,
  type ComputerUseDataAppId,
  type ComputerUseDataGrants,
  type ComputerUseErrorCode,
  type MacSessionState,
  type ComputerUseHelperEvent,
  type ComputerUseHelperMethod,
  type ComputerUseLockedConsole,
  type ComputerUsePermissions,
  type ComputerUseSessionId,
} from "@opensteer/protocol";
import {
  ComputerUseHelperDeadlineFailure,
  ComputerUseHelperFailure,
  computerUseHelperAnswerGraceMs,
  type ComputerUseHelperRequestOptions,
  type ComputerUseHelperResult,
  type ComputerUseMediaAttachment,
} from "./helper-client.js";

export const computerUseBridgePath = "/v1/computer-use";

/**
 * How much longer than a request's deadline this hop waits before it stops
 * waiting. It is longer than the helper client's own grace, so the helper's
 * answer — or the client's verdict that none is coming, or that the request
 * ran out of time installing or connecting before its frame was written —
 * normally arrives first.
 */
export const computerUseBridgeGraceMs = computerUseHelperAnswerGraceMs + 1_000;
/** The deadline of a request whose Runner named none. */
const defaultBridgeTimeoutMs = 30_000;
/** How long ending one session may take; closing bypasses the helper's work queue. */
const sessionCloseTimeoutMs = 10_000;
/**
 * When a close the helper did not confirm is sent again. The final delay is
 * the bounded backoff: secure cleanup keeps an owner until confirmation or
 * authenticated helper loss, so it must always retain a reconciliation path.
 */
const closeRetryDelaysMs = [2_000, 10_000, 30_000] as const;

const lateSentence = "The Mac did not answer in time.";
const lateActSentence =
  "The Mac did not answer in time; the actions may already have taken effect.";
const lateWriteSentence = "The Mac did not answer in time; the change may already have been made.";

/** Minted per slot exactly as the browser bridge's token is. */
export function mintComputerUseBridgeToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface ComputerUseBridgeHelperPort {
  attachDisplay?(
    token: string,
    onFrame: (frame: Buffer) => void,
    onLost: () => void,
    options: ComputerUseHelperRequestOptions,
  ): Promise<ComputerUseMediaAttachment>;
  ownerViewVersion?(): number | undefined;
  ownerInputVersion?(): 2 | undefined;
  videoProfile?(): 1 | undefined;
  computerUseVersion?(): 2 | undefined;
  /**
   * The Driver Protocol v12 description of the driver behind this bridge, for a Runner that
   * opted in with `x-opensteer-computer-use-driver: 12`; undefined until a driver answered.
   */
  driver?(): ComputerUseBridgeDriver | undefined;
  loginReceiver?(): LoginReceiverKey | null;
  onCapabilitiesChanged?(listener: () => void): () => void;
  onDisconnect(listener: () => void): () => void;
  onEvent(listener: (event: ComputerUseHelperEvent) => void): () => void;
  /**
   * The grants as a status probe may read them: without installing a helper
   * that was never set up, and from what it last said while it is asleep.
   */
  readinessPermissions(options: ComputerUseHelperRequestOptions): Promise<ComputerUsePermissions>;
  request<Method extends ComputerUseHelperMethod>(
    method: Method,
    params: unknown,
    options?: ComputerUseHelperRequestOptions,
  ): Promise<ComputerUseHelperResult<Method>>;
}

/** One `plugins.mcp` call, which can be stopped before it starts a change. */
export interface AppleDataPluginCall {
  readonly answer: Promise<unknown>;
  /**
   * Makes sure the call starts no change from now on. True when nothing of it can still change
   * anything: it never reached the helper, the helper stopped it before a change, or it ended.
   * False when a change is under way, or when that cannot be known.
   */
  stop(): Promise<boolean>;
}

/** The Mac's app data, held by `Opensteer Apple Data` and reached beside computer use. */
export interface AppleDataBridgePort {
  /** The grants, read the same way as `readinessPermissions`. */
  readinessDataGrants(options: { readonly deadline: number }): Promise<ComputerUseDataGrants>;
  /** Whether `plugins.mcp` has a helper here to answer it; absent where there is none. */
  servesPlugins?(): Promise<boolean>;
  /** One `plugins.mcp` call that can be stopped; absent where there is no helper to stop it. */
  pluginCall?(
    params: unknown,
    options: { readonly deadline: number; readonly signal?: AbortSignal },
  ): AppleDataPluginCall;
  request(
    method: AppleDataBridgeMethod,
    params: unknown,
    options: { readonly deadline: number },
  ): Promise<unknown>;
}

/**
 * Which bridge connection opened which session, across every slot on this Mac.
 *
 * It is shared rather than per server because every slot's sessions reach the
 * helper over this desktop's one connection: a second Runner naming the first
 * Runner's session must be refused here rather than answered by the helper,
 * which only knows that this one desktop opened it.
 */
/** What this Mac itself knows about one agent session on its apps. */
export interface ComputerUseAgentSession {
  readonly sessionId: ComputerUseSessionId;
  /** The task the session was opened for, as the Run named it. */
  readonly threadTitle: string | null;
  /** The app it last observed or acted on. */
  readonly app: string | null;
  /**
   * `stopping` from the person's Stop until the helper confirms the close,
   * `failed` when it did not confirm; the session is refused all use meanwhile.
   */
}

/** Stable console identity carried only between the native helper lifetimes. */
type LockedUseConsoleIdentity = ComputerUseLockedConsole;

export class ComputerUseSessionOwnership {
  readonly #owners = new Map<ComputerUseSessionId, object>();
  /** Epochs whose native close has not yet been confirmed. */
  readonly #cleanups = new Map<ComputerUseSessionId, number>();
  readonly #generations = new Map<ComputerUseSessionId, number>();
  /** Captured before dispatch, so even an interrupted open has a valid close. */
  readonly #secureRelock = new Map<string, LockedUseConsoleIdentity>();
  #nextGeneration = 0;
  readonly #details = new Map<
    ComputerUseSessionId,
    { threadTitle: string | null; app: string | null }
  >();
  readonly #listeners = new Set<() => void>();
  readonly #viewOwners = new Map<string, object>();
  readonly #videoOwners = new Map<string, object>();
  readonly #passwordOwners = new Map<string, object>();

  /** A live operation has one owner: a repeat claim fails, even from that owner. */
  claimPassword(id: string, owner: object): boolean {
    if (this.#passwordOwners.has(id)) return false;
    this.#passwordOwners.set(id, owner);
    return true;
  }
  releasePassword(id: string, owner: object): void {
    if (this.#passwordOwners.get(id) === owner) this.#passwordOwners.delete(id);
  }

  claimVideo(id: string, owner: object): boolean {
    const current = this.#videoOwners.get(id);
    if (current && current !== owner) return false;
    this.#videoOwners.set(id, owner);
    return true;
  }
  ownsVideo(id: string, owner: object): boolean {
    return this.#videoOwners.get(id) === owner;
  }
  releaseVideo(id: string, owner: object): void {
    if (this.#videoOwners.get(id) === owner) this.#videoOwners.delete(id);
  }

  claimView(id: string, owner: object): boolean {
    const current = this.#viewOwners.get(id);
    if (current && current !== owner) return false;
    this.#viewOwners.set(id, owner);
    return true;
  }

  releaseView(id: string, owner: object): void {
    if (this.#viewOwners.get(id) === owner) this.#viewOwners.delete(id);
  }

  /** Live authority and video claims keep the shared helper connection in use. */
  get size(): number {
    return this.#owners.size + this.#cleanups.size + this.#viewOwners.size + this.#videoOwners.size;
  }

  /** Agent sessions alone: views and video are someone watching. */
  get sessions(): number {
    return this.#owners.size;
  }

  claim(
    sessionId: ComputerUseSessionId,
    owner: object,
    lockedUseConsole?: LockedUseConsoleIdentity,
  ): number {
    const previousGeneration = this.#generations.get(sessionId);
    if (previousGeneration !== undefined)
      this.#secureRelock.delete(this.#key(sessionId, previousGeneration));
    this.#nextGeneration += 1;
    this.#generations.set(sessionId, this.#nextGeneration);
    this.#owners.set(sessionId, owner);
    if (lockedUseConsole)
      this.#secureRelock.set(this.#key(sessionId, this.#nextGeneration), lockedUseConsole);
    this.#changed();
    return this.#nextGeneration;
  }

  setCleanupConsole(
    sessionId: ComputerUseSessionId,
    generation: number,
    login: LockedUseConsoleIdentity | undefined,
  ): void {
    if (this.generation(sessionId) !== generation) return;
    const key = this.#key(sessionId, generation);
    if (login) this.#secureRelock.set(key, login);
    else this.#secureRelock.delete(key);
  }

  closeParams(sessionId: ComputerUseSessionId, generation: number) {
    const lockedUseConsole = this.lockedUseConsole(sessionId, generation);
    return lockedUseConsole
      ? {
          sessionId,
          cleanupVersion: 1 as const,
          requireSecureRelock: true as const,
          lockedUseConsole,
        }
      : { sessionId };
  }

  requiresSecureRelock(sessionId: ComputerUseSessionId, generation: number): boolean {
    return this.#secureRelock.has(this.#key(sessionId, generation));
  }

  lockedUseConsole(
    sessionId: ComputerUseSessionId,
    generation: number,
  ): LockedUseConsoleIdentity | undefined {
    return this.#secureRelock.get(this.#key(sessionId, generation));
  }

  /** Any unresolved secure cleanup globally fences fresh native GUI authority. */
  hasSecureCleanup(): boolean {
    for (const [sessionId, generation] of this.#cleanups)
      if (this.#secureRelock.has(this.#key(sessionId, generation))) return true;
    return false;
  }

  /** Changes on every open epoch, including replacement by the same slot. */
  generation(sessionId: ComputerUseSessionId): number {
    return this.#generations.get(sessionId) ?? 0;
  }

  /** Remembers what a session is for, once the helper accepted it. */
  describe(
    sessionId: ComputerUseSessionId,
    owner: object,
    generation: number,
    detail: { readonly threadTitle?: string | null; readonly app?: string },
  ): void {
    if (!this.owns(sessionId, owner, generation)) return;
    const current = this.#details.get(sessionId) ?? { threadTitle: null, app: null };
    const next = {
      threadTitle: detail.threadTitle === undefined ? current.threadTitle : detail.threadTitle,
      app: detail.app ?? current.app,
    };
    if (next.threadTitle === current.threadTitle && next.app === current.app) return;
    this.#details.set(sessionId, next);
    this.#changed();
  }

  agentSessions(): readonly ComputerUseAgentSession[] {
    return [...this.#owners.keys()].map((sessionId) => ({
      sessionId,
      threadTitle: this.#details.get(sessionId)?.threadTitle ?? null,
      app: this.#details.get(sessionId)?.app ?? null,
    }));
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(): void {
    for (const sessionId of this.#details.keys())
      if (!this.#owners.has(sessionId)) this.#details.delete(sessionId);
    for (const listener of this.#listeners) listener();
  }

  /** True when nobody holds it, or this owner does and the person has not stopped it. */
  mayUse(sessionId: ComputerUseSessionId, owner: object): boolean {
    if (this.#cleanups.has(sessionId)) return false;
    const holder = this.#owners.get(sessionId);
    return holder === undefined || holder === owner;
  }

  /**
   * Reserves this public ID while its exact native epoch is being secured.
   * The reservation is shared by every Runner slot and intentionally outlives
   * the owner that initiated cleanup.
   */
  beginCleanup(sessionId: ComputerUseSessionId, generation: number): boolean {
    if (this.generation(sessionId) !== generation) return false;
    const current = this.#cleanups.get(sessionId);
    if (current !== undefined && current !== generation) return false;
    const changed = this.#owners.delete(sessionId) || current === undefined;
    this.#cleanups.set(sessionId, generation);
    if (changed) this.#changed();
    return true;
  }

  /** Releases only the cleanup epoch that the helper securely settled. */
  confirmCleanup(sessionId: ComputerUseSessionId, generation: number): void {
    if (this.#cleanups.get(sessionId) !== generation) return;
    this.#cleanups.delete(sessionId);
    this.#secureRelock.delete(this.#key(sessionId, generation));
    this.#changed();
  }

  isCleaning(sessionId: ComputerUseSessionId, generation: number): boolean {
    return this.#cleanups.get(sessionId) === generation;
  }

  cleanupEpochs(): readonly {
    readonly generation: number;
    readonly sessionId: ComputerUseSessionId;
  }[] {
    return [...this.#cleanups].map(([sessionId, generation]) => ({ generation, sessionId }));
  }

  /** Desktop itself is ending; no caller may mistake abandonment for confirmation. */
  abandonCleanups(): void {
    if (!this.#cleanups.size) return;
    for (const [sessionId, generation] of this.#cleanups)
      this.#secureRelock.delete(this.#key(sessionId, generation));
    this.#cleanups.clear();
    this.#changed();
  }

  /** Gives the session back, but only on behalf of the owner that holds it. */
  release(sessionId: ComputerUseSessionId, owner: object, generation?: number): void {
    if (!this.owns(sessionId, owner, generation)) return;
    const releasedGeneration = generation ?? this.generation(sessionId);
    this.#owners.delete(sessionId);
    if (!this.#cleanups.has(sessionId))
      this.#secureRelock.delete(this.#key(sessionId, releasedGeneration));
    this.#changed();
  }

  releaseAll(
    owner: object,
  ): readonly { readonly sessionId: ComputerUseSessionId; readonly generation: number }[] {
    const released: { sessionId: ComputerUseSessionId; generation: number }[] = [];
    for (const [sessionId, holder] of this.#owners) {
      if (holder !== owner) continue;
      released.push({ sessionId, generation: this.generation(sessionId) });
      this.#owners.delete(sessionId);
    }
    if (released.length) this.#changed();
    return released;
  }

  owns(sessionId: ComputerUseSessionId, owner: object, generation?: number): boolean {
    return (
      this.#owners.get(sessionId) === owner &&
      (generation === undefined || this.generation(sessionId) === generation)
    );
  }

  #key(sessionId: ComputerUseSessionId, generation: number): string {
    return `${sessionId}:${generation}`;
  }
}

type CloseReason = "interrupted" | "late" | "runner-left" | "stopped" | "unconfirmed";

export interface ComputerUseSessionCleanupCoordinatorOptions {
  readonly helper: ComputerUseBridgeHelperPort;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  readonly now?: () => number;
  readonly ownership: ComputerUseSessionOwnership;
}

/**
 * The one cleanup lifetime for this Desktop's shared native helper.
 *
 * Runner slots are disposable, but native sessions and their public IDs are
 * shared through one authenticated helper connection. This coordinator owns
 * the close reservation, retries and helper-loss observation at that same
 * lifetime. A slot may disappear without either freeing an unconfirmed ID or
 * orphaning its only reconciliation path.
 */
export class ComputerUseSessionCleanupCoordinator {
  readonly #callbacks = new Map<string, Set<(confirmed: boolean) => void>>();
  readonly #detachDisconnect: () => void;
  #disposed = false;
  readonly #helper: ComputerUseBridgeHelperPort;
  readonly #inFlight = new Set<string>();
  readonly #log: NonNullable<ComputerUseSessionCleanupCoordinatorOptions["log"]>;
  readonly #now: () => number;
  readonly #ownership: ComputerUseSessionOwnership;
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: ComputerUseSessionCleanupCoordinatorOptions) {
    this.#helper = options.helper;
    this.#log = options.log ?? (() => undefined);
    this.#now = options.now ?? Date.now;
    this.#ownership = options.ownership;
    this.#detachDisconnect = this.#helper.onDisconnect(() => this.#helperDisconnected());
  }

  /** Retires live ownership before the close frame can leave this process. */
  reserve(
    sessionId: ComputerUseSessionId,
    generation: number,
    onSettled?: (confirmed: boolean) => void,
  ): boolean {
    if (this.#disposed) return false;
    const reserved = this.#ownership.beginCleanup(sessionId, generation);
    if (reserved) {
      this.#makeRecord(sessionId, generation);
      this.#rememberCallback(sessionId, generation, onSettled);
    }
    return reserved;
  }

  isReserved(sessionId: ComputerUseSessionId, generation: number): boolean {
    return !this.#disposed && this.#ownership.isCleaning(sessionId, generation);
  }

  /** A reply from the exact helper lifetime proves the native epoch settled. */
  confirm(sessionId: ComputerUseSessionId, generation: number): void {
    if (!this.#ownership.isCleaning(sessionId, generation)) return;
    this.#ownership.confirmCleanup(sessionId, generation);
    this.#finish(sessionId, generation);
  }

  /**
   * Sends a close now and retains reconciliation after the initiating slot is
   * gone. `false` means only this attempt was unconfirmed; retries continue.
   */
  async close(
    sessionId: ComputerUseSessionId,
    generation: number,
    reason: CloseReason,
    onSettled?: (confirmed: boolean) => void,
  ): Promise<boolean> {
    if (!this.reserve(sessionId, generation, onSettled)) {
      onSettled?.(!this.#disposed);
      return true;
    }
    return await this.#attempt(sessionId, generation, reason, 0);
  }

  /** Continues an explicit close that was reserved before its first dispatch. */
  retry(sessionId: ComputerUseSessionId, generation: number, reason: CloseReason): void {
    if (!this.isReserved(sessionId, generation)) return;
    this.#schedule(sessionId, generation, reason, 0);
  }

  /** The owning service has ended the authenticated helper lifetime. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#detachDisconnect();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#ownership.abandonCleanups();
    for (const [key, callbacks] of this.#callbacks) {
      this.#callbacks.delete(key);
      for (const callback of callbacks) callback(false);
    }
  }

  async #attempt(
    sessionId: ComputerUseSessionId,
    generation: number,
    reason: CloseReason,
    nextDelay: number,
  ): Promise<boolean> {
    if (!this.isReserved(sessionId, generation)) return true;
    const key = this.#key(sessionId, generation);
    if (this.#inFlight.has(key)) return false;
    const timer = this.#timers.get(key);
    if (timer) clearTimeout(timer);
    this.#timers.delete(key);
    this.#inFlight.add(key);
    try {
      const requireSecureRelock = this.#ownership.requiresSecureRelock(sessionId, generation);
      const result = await this.#helper.request(
        "session.close",
        this.#ownership.closeParams(sessionId, generation),
        {
          deadline: this.#now() + sessionCloseTimeoutMs,
          admitted: () => {
            if (!this.isReserved(sessionId, generation)) {
              throw new ComputerUseHelperFailure("no-session", "That cleanup lifetime ended.");
            }
            return true;
          },
        },
      );
      if (
        requireSecureRelock &&
        (!("cleanupConfirmed" in result) || result.cleanupConfirmed !== true)
      ) {
        throw new ComputerUseHelperFailure(
          "failed",
          "The helper did not provide a secure cleanup receipt.",
        );
      }
      this.confirm(sessionId, generation);
      return true;
    } catch (error) {
      const failure = asFailure(error);
      if (failure.code === "no-session") {
        // Absence is not relock proof. A replacement helper must answer the
        // security-aware close before this exact Desktop epoch can settle.
        this.#schedule(sessionId, generation, reason, nextDelay);
        return false;
      }
      this.#log("desktop.computer-use.session-close-failed", { code: failure.code, reason });
      this.#schedule(sessionId, generation, reason, nextDelay);
      return false;
    } finally {
      this.#inFlight.delete(key);
    }
  }

  #schedule(
    sessionId: ComputerUseSessionId,
    generation: number,
    reason: CloseReason,
    delayIndex: number,
  ): void {
    if (!this.isReserved(sessionId, generation)) return;
    const key = this.#key(sessionId, generation);
    if (this.#timers.has(key)) return;
    const boundedIndex = Math.min(delayIndex, closeRetryDelaysMs.length - 1);
    const delay = closeRetryDelaysMs[boundedIndex]!;
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      if (this.isReserved(sessionId, generation)) {
        void this.#attempt(sessionId, generation, reason, boundedIndex + 1);
      }
    }, delay);
    timer.unref();
    this.#timers.set(key, timer);
  }

  #helperDisconnected(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    // A socket is only transport. The same client reconnects to the resident
    // helper, whose connection teardown may still be securely relocking. Keep
    // every reservation and drain waiter, and reconcile on the next socket.
    for (const { sessionId, generation } of this.#ownership.cleanupEpochs())
      this.#schedule(sessionId, generation, "unconfirmed", 0);
  }

  #rememberCallback(
    sessionId: ComputerUseSessionId,
    generation: number,
    callback: ((confirmed: boolean) => void) | undefined,
  ): void {
    if (!callback) return;
    this.#makeRecord(sessionId, generation).add(callback);
  }

  #makeRecord(
    sessionId: ComputerUseSessionId,
    generation: number,
  ): Set<(confirmed: boolean) => void> {
    const key = this.#key(sessionId, generation);
    const existing = this.#callbacks.get(key);
    if (existing) return existing;
    const created = new Set<(confirmed: boolean) => void>();
    this.#callbacks.set(key, created);
    return created;
  }

  #finish(sessionId: ComputerUseSessionId, generation: number): void {
    const key = this.#key(sessionId, generation);
    const timer = this.#timers.get(key);
    if (timer) clearTimeout(timer);
    this.#timers.delete(key);
    const callbacks = this.#callbacks.get(key);
    this.#callbacks.delete(key);
    if (callbacks) for (const callback of callbacks) callback(true);
  }

  #key(sessionId: ComputerUseSessionId, generation: number): string {
    return `${sessionId}:${generation}`;
  }
}

export interface PasswordsAuthorityPort {
  control(
    command: PasswordSignInAuthorityCommand,
    emit: (event: PasswordSignInAuthorityEvent) => void,
  ): Promise<PasswordSignInAuthorityResult>;
  end(operationId: string): Promise<void>;
}

export interface ComputerUseBridgeServerOptions {
  /** Shared for every slot; omitted only by standalone harnesses. */
  readonly cleanup?: ComputerUseSessionCleanupCoordinator;
  readonly lockedUse?:
    | {
        /** Whether a new Locked Use turn can start right now without a manual unlock. */
        available?(): boolean;
        /** From the qualified native helper, never from a Runner. */
        console(): ComputerUseLockedConsole | undefined;
        subscribe?(listener: () => void): () => void;
      }
    | undefined;
  readonly macSession?:
    | {
        getSnapshot(): MacSessionState;
        subscribe(listener: (state: MacSessionState) => void): () => void;
      }
    | undefined;
  /** The menu bar's Stop; an agent's work is refused while it is closed. */
  readonly iphone?: DesktopIphoneRunnerPort;
  readonly passwords?: PasswordsAuthorityPort;
  /** How long past a deadline to wait; `computerUseBridgeGraceMs` unless a test shortens it. */
  readonly graceMs?: number;
  readonly appleData: AppleDataBridgePort;
  readonly helper: ComputerUseBridgeHelperPort;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  readonly now?: () => number;
  /**
   * A Runner's call to an app the helper serves found a macOS grant missing.
   * The Host forwards an agent's call whatever the Mac's readiness says, so
   * this is the one place on this Mac that learns an agent needs the grant
   * now; desktop main offers the person setup. The Runner still gets the
   * refusal, and nothing here asks macOS anything.
   */
  readonly onDataPermissionRequired?: (input: {
    readonly access: IntegrationAccess;
    readonly definitionId: ComputerUseDataAppId;
  }) => void;
  readonly ownership: ComputerUseSessionOwnership;
  /**
   * Where this slot's Runner hands the Host's approval frames. Each is taken
   * at once and acknowledged: the panels wait on a person, and the Runner is
   * owed only the acknowledgement; the answer comes back as an event.
   */

  readonly token?: string;
}

interface BridgeConnection {
  readonly drained: Promise<boolean>;
  readonly detachEvents: () => void;
  readonly owner: BridgeOwner;
  readonly socket: WebSocket;
}

/** One Runner connection's exact obligations in the shared cleanup coordinator. */
interface BridgeConnectionCleanup {
  close(
    sessionId: ComputerUseSessionId,
    generation: number,
    reason: CloseReason,
    onConfirmed?: () => void,
  ): Promise<boolean>;
  reserve(sessionId: ComputerUseSessionId, generation: number): boolean;
}

type SessionStoppedEvent = Extract<ComputerUseHelperEvent, { event: "session.stopped" }>;

/** One connection's ownership identity, liveness fence, and in-flight opens. */
interface BridgeOwner {
  alive: boolean;
  cleanupUnconfirmed: boolean;
  /** Exact supervisor lifetime that authenticated this connection. */
  readonly workerEpoch: number;
  readonly lifetime: AbortController;
  readonly ownerInputVersion: 2 | undefined;
  readonly videoProfile: 1 | undefined;
  /** The Runner opted in to the v12 driver description on `permissions.get`. */
  readonly reportDriver: boolean;
  /** The Runner opted in to `pluginsMcp` on `data.status`. */
  readonly reportPlugins: boolean;
  /** The newest in-flight open epoch for each public session ID. */
  readonly opening: Map<ComputerUseSessionId, number>;
  /** A non-user stop received before its repeat-open response. */
  readonly openingStops: Map<
    ComputerUseSessionId,
    { readonly event: SessionStoppedEvent; readonly generation: number }
  >;
  sessionEpoch: number;
  readonly pendingActs: Map<ComputerUseSessionId, Set<Promise<unknown>>>;
  readonly passwords: Set<string>;
  /** This connection's `plugins.mcp` calls under way, by request id: what `plugins.cancel` stops. */
  readonly pluginCalls: Map<number, AppleDataPluginCall>;
  iphone?: DesktopIphoneRunnerConnection | undefined;
}

/** The slot's one authenticated connection, held from the upgrade on. */
interface ConnectionClaim {
  accepted: boolean;
  readonly abort: () => void;
  readonly epoch: number;
  readonly settled: Promise<void>;
}

type Outcome<Value> =
  | { readonly kind: "answer"; readonly value: Value }
  | { readonly error: unknown; readonly kind: "refused" }
  | { readonly kind: "late" };

/**
 * One Runner slot's loopback bridge.
 *
 * The trust model: the Runner is trusted to pass through the app and access
 * the Host resolved for each call, and the helper enforces that target on
 * every observe and act. What keeps anything else on this Mac from speaking
 * for the Runner is the token, which lives only in the Runner's memory — the
 * Runner removes it from its environment once parsed, and its Node cannot be
 * given an inspector by signal — and this bridge taking one authenticated
 * connection per slot at a time. The one thing no Runner may ask for is
 * `permissions.request`: asking macOS for a grant puts a system prompt on the
 * person's screen, and that belongs to somebody at this keyboard.
 *
 * One request running late never ends another's work: a hop that outlives its
 * deadline ends the one session that request belonged to, and neither this
 * socket nor the Mac-wide helper connection is dropped for it.
 */
export class ComputerUseBridgeServer {
  readonly #connections = new Set<BridgeConnection>();
  readonly #cleanup: ComputerUseSessionCleanupCoordinator;
  readonly #ownsCleanup: boolean;
  readonly #passwords: PasswordsAuthorityPort | undefined;
  readonly #iphone: DesktopIphoneRunnerPort | undefined;
  readonly #iphoneMediaSockets = new Set<WebSocket>();
  readonly #graceMs: number;
  readonly #helper: ComputerUseBridgeHelperPort;
  readonly #httpServer: HttpServer;
  readonly #log: NonNullable<ComputerUseBridgeServerOptions["log"]>;
  readonly #appleData: AppleDataBridgePort;
  readonly #onDataPermissionRequired: ComputerUseBridgeServerOptions["onDataPermissionRequired"];
  #closing: Promise<void> | null = null;
  #listening: Promise<unknown> | null = null;
  readonly #now: () => number;
  readonly #leaseNow: () => number;
  readonly #ownership: ComputerUseSessionOwnership;
  readonly #lockedUse: ComputerUseBridgeServerOptions["lockedUse"];
  readonly #macSession: ComputerUseBridgeServerOptions["macSession"];

  readonly #token: string;
  readonly #websocketServer: WebSocketServer;
  #claim: ConnectionClaim | null = null;
  #url: URL | null = null;
  #workerAccepting = true;
  #workerDrain: { readonly epoch: number; readonly handle: ComputerUseWorkerDrain } | null = null;
  #workerEpoch = 0;
  // Live and closing connections are already retained in #connections. A completed
  // connection contributes only a sticky failure, never a growing history of promises.
  #workerCleanupFailed = false;
  readonly #views = new Map<
    string,
    {
      owner: BridgeOwner;
      request: Extract<ComputerViewNativeRequest, { method: "view.open" }>;
      expiresAt: number;
    }
  >();

  readonly #videos = new Map<
    string,
    {
      owner: BridgeOwner;
      attachmentToken?: string;
      mediaTaken?: boolean;
      endLogged?: boolean;
      media?: ComputerUseMediaAttachment;
      socket?: WebSocket;
    }
  >();

  #workerPermits(owner: BridgeOwner): boolean {
    return owner.alive && this.#workerAccepting && owner.workerEpoch === this.#workerEpoch;
  }

  #secureCleanupFences(method: string): boolean {
    if (method === "session.close" || method === "view.close") return false;
    if (method === "display.stop" || method === "display.input-reset") return false;
    return (
      method.startsWith("session.") ||
      method.startsWith("view.") ||
      method.startsWith("display.") ||
      method.startsWith("window.")
    );
  }

  #assertAdmitted(owner: BridgeOwner, method: string): boolean {
    if (!this.#workerPermits(owner)) {
      throw new ComputerUseHelperFailure("unsupported", "This worker is stopping.");
    }
    if (this.#secureCleanupFences(method) && this.#ownership.hasSecureCleanup()) {
      throw new ComputerUseHelperFailure(
        "busy",
        "Secure Locked Use cleanup is still in progress on this Mac.",
      );
    }
    return true;
  }

  #ownsVideoSource(source: DisplayProducerSource, owner: BridgeOwner): boolean {
    if (source.kind === "task-session")
      return source.appKey !== undefined && this.#ownership.owns(source.sessionId, owner);
    const entry = this.#views.get(source.viewId);
    return (
      entry?.owner === owner &&
      entry.request.generation === source.generation &&
      entry.expiresAt > this.#leaseNow()
    );
  }

  #videoEnded(streamId: string, reason: string): void {
    const entry = this.#videos.get(streamId);
    if (!entry || entry.endLogged) return;
    entry.endLogged = true;
    try {
      this.#log("desktop.computer-use.media-ended", { streamId, reason });
    } catch {
      /* Diagnostics cannot interrupt teardown. */
    }
  }

  #stopVideos(owner: BridgeOwner, closeNative: boolean): void {
    for (const [streamId, entry] of this.#videos) {
      if (entry.owner !== owner) continue;
      this.#videoEnded(streamId, "owner-gone");
      this.#ownership.releaseVideo(streamId, owner);
      this.#videos.delete(streamId);
      entry.media?.close();
      entry.socket?.terminate();
      if (closeNative)
        void this.#helper
          .request("display.stop", { streamId }, { deadline: this.#now() + 5_000 })
          .catch(() => undefined);
    }
  }

  async #acceptMedia(token: string, socket: WebSocket): Promise<void> {
    const iphone = this.#iphone?.claimMediaAttachment?.(token);
    if (iphone) {
      this.#relayIphoneMedia(iphone, socket);
      return;
    }
    const found = [...this.#videos.entries()].find(
      ([, entry]) => entry.attachmentToken === token && !entry.mediaTaken,
    );
    const streamId = found?.[0];
    const entry = found?.[1];
    if (
      !streamId ||
      !entry ||
      !this.#workerPermits(entry.owner) ||
      this.#ownership.hasSecureCleanup() ||
      !this.#helper.attachDisplay
    ) {
      socket.close(4003, "Video attachment ended");
      return;
    }
    entry.mediaTaken = true;
    entry.socket = socket;
    const close = (reason: string) => {
      this.#videoEnded(streamId, reason);
      entry.media?.close();
    };
    socket.once("close", () => close("socket-close"));
    socket.once("error", () => close("socket-error"));
    socket.on("message", (raw, binary) => {
      try {
        if (binary) throw new Error("Video credit must be JSON");
        const ack = DisplayAckSchema.parse(JSON.parse(rawDataBuffer(raw).toString()));
        entry.media?.ack(ack.sequence);
      } catch {
        this.#videoEnded(streamId, "invalid-credit");
        socket.close(4002, "Invalid video credit");
      }
    });
    try {
      const media = await this.#helper.attachDisplay(
        token,
        (bytes) => {
          if (
            !entry.owner.alive ||
            socket.readyState !== socket.OPEN ||
            socket.bufferedAmount + bytes.byteLength > displayMaxEnvelopeBytes
          ) {
            this.#videoEnded(
              streamId,
              !entry.owner.alive
                ? "owner-gone"
                : socket.readyState !== socket.OPEN
                  ? "socket-not-open"
                  : "buffer-limit",
            );
            socket.terminate();
            return;
          }
          socket.send(bytes, { binary: true }, (error) => {
            if (error) {
              this.#videoEnded(streamId, "socket-send-error");
              socket.terminate();
            }
          });
        },
        () => {
          this.#videoEnded(streamId, "helper-media-ended");
          socket.terminate();
        },
        {
          deadline: this.#now() + 30_000,
          admitted: () => this.#assertAdmitted(entry.owner, "display.attach"),
        },
      );
      entry.media = media;
      if (!entry.owner.alive || socket.readyState !== socket.OPEN) media.close();
    } catch {
      this.#videoEnded(streamId, "helper-attach-failed");
      socket.terminate();
    }
  }

  #relayIphoneMedia(attachment: IphoneMediaAttachment, socket: WebSocket): void {
    let native: ReturnType<typeof createConnection>;
    try {
      native = createConnection(attachment.socketPath);
    } catch {
      attachment.close();
      socket.terminate();
      return;
    }
    let closed = false;
    this.#iphoneMediaSockets.add(socket);
    const close = () => {
      if (closed) return;
      closed = true;
      this.#iphoneMediaSockets.delete(socket);
      attachment.signal.removeEventListener("abort", close);
      native.destroy();
      socket.terminate();
      attachment.close();
    };
    native.on("error", close);
    native.once("close", close);
    socket.on("error", close);
    socket.once("close", close);
    attachment.signal.addEventListener("abort", close, { once: true });
    if (attachment.signal.aborted) close();

    // Unix data chunks can split either part of a frame or contain multiple frames.
    const header = Buffer.alloc(5);
    let headerUsed = 0;
    let payload: Buffer | undefined;
    let payloadUsed = 0;
    native.on("data", (chunk: Buffer) => {
      let offset = 0;
      while (!closed && offset < chunk.length) {
        if (!payload) {
          const copied = chunk.copy(header, headerUsed, offset, offset + 5 - headerUsed);
          headerUsed += copied;
          offset += copied;
          if (headerUsed < 5) return;
          const size = header.readUInt32BE(1);
          if (header[0] !== 0x01 || size < 7 || size > displayMaxEnvelopeBytes) {
            close();
            return;
          }
          payload = Buffer.allocUnsafe(size);
        }
        const copied = chunk.copy(
          payload,
          payloadUsed,
          offset,
          offset + payload.length - payloadUsed,
        );
        payloadUsed += copied;
        offset += copied;
        if (payloadUsed < payload.length) return;
        if (
          socket.readyState !== socket.OPEN ||
          socket.bufferedAmount + payload.length > displayMaxEnvelopeBytes
        ) {
          close();
          return;
        }
        socket.send(payload, { binary: true }, (error) => {
          if (error) close();
        });
        headerUsed = 0;
        payload = undefined;
        payloadUsed = 0;
      }
    });
    socket.on("message", (raw, binary) => {
      if (closed) return;
      try {
        const bytes = rawDataBuffer(raw);
        if (binary || bytes.length > displayMaxHeaderBytes) throw new Error();
        DisplayAckSchema.parse(JSON.parse(bytes.toString("utf8")));
        if (native.writableLength + 5 + bytes.length > displayMaxHeaderBytes) throw new Error();
        const frame = Buffer.allocUnsafe(5 + bytes.length);
        frame[0] = 0x02;
        frame.writeUInt32BE(bytes.length, 1);
        bytes.copy(frame, 5);
        native.write(frame);
      } catch {
        close();
      }
    });
  }

  #pruneViews(): void {
    for (const [id, entry] of this.#views)
      if (entry.expiresAt <= this.#leaseNow()) {
        this.#views.delete(id);
        this.#ownership.releaseView(id, entry.owner);
      }
  }

  async activateView(input: DesktopUseComputerViewInput): Promise<void> {
    this.#pruneViews();
    const entry = this.#views.get(input.viewId);
    if (
      !entry ||
      !entry.owner.alive ||
      entry.request.generation !== input.generation ||
      entry.expiresAt <= this.#leaseNow() ||
      entry.request.target.kind !== "app" ||
      entry.request.target.app.bundleId !== input.app.bundleId ||
      entry.request.target.app.teamId !== input.app.teamId ||
      entry.request.target.app.displayName !== input.app.displayName
    ) {
      throw new ComputerUseHelperFailure(
        "no-session",
        "That exact local app view is no longer open.",
      );
    }
    this.#assertAdmitted(entry.owner, "view.activate");
    const problem = macSessionProblem(this.#macSession?.getSnapshot());
    if (problem) throw new ComputerUseHelperFailure("unsupported", problem);
    const epoch = entry.owner.sessionEpoch;
    await this.#helper.request(
      "view.activate",
      {
        viewId: input.viewId,
        generation: input.generation,
        leaseDurationMs: Math.max(1, Math.ceil(entry.expiresAt - this.#leaseNow())),
        app: entry.request.target.app,
      },
      {
        deadline: this.#now() + 10_000,
        admitted: () => {
          if (entry.owner.sessionEpoch !== epoch)
            throw new ComputerUseHelperFailure("no-session", "The Mac session changed.");
          return this.#assertAdmitted(entry.owner, "view.activate");
        },
      },
    );
    if (
      this.#views.get(input.viewId) !== entry ||
      !entry.owner.alive ||
      entry.owner.sessionEpoch !== epoch
    )
      throw new ComputerUseHelperFailure("no-session", "That owner view ended during activation.");
  }

  #releaseViews(owner: BridgeOwner, closeNative = true): void {
    this.#stopVideos(owner, closeNative);
    for (const [id, entry] of this.#views) {
      if (entry.owner !== owner) continue;
      this.#views.delete(id);
      this.#ownership.releaseView(id, owner);
      const { viewId, generation } = entry.request;
      const leaseDurationMs = 1;
      if (closeNative && this.#helper.ownerViewVersion?.() === 3)
        void this.#helper
          .request(
            "view.close",
            { viewId, generation, leaseDurationMs },
            { deadline: this.#now() + 10_000 },
          )
          .catch(() => undefined);
    }
  }

  constructor(options: ComputerUseBridgeServerOptions) {
    this.#passwords = options.passwords;
    this.#iphone = options.iphone;
    this.#graceMs = options.graceMs ?? computerUseBridgeGraceMs;
    this.#helper = options.helper;
    this.#log = options.log ?? (() => undefined);
    this.#appleData = options.appleData;
    this.#onDataPermissionRequired = options.onDataPermissionRequired;
    this.#now = options.now ?? Date.now;
    this.#leaseNow = options.now ?? (() => performance.now());
    this.#ownership = options.ownership;
    this.#ownsCleanup = options.cleanup === undefined;
    this.#cleanup =
      options.cleanup ??
      new ComputerUseSessionCleanupCoordinator({
        helper: this.#helper,
        log: this.#log,
        now: this.#now,
        ownership: this.#ownership,
      });
    this.#lockedUse = options.lockedUse;
    this.#macSession = options.macSession;
    this.#token = options.token ?? mintComputerUseBridgeToken();
    this.#httpServer = createServer((_request, response) => {
      response.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      response.end('{"error":"not_found"}');
    });
    this.#websocketServer = new WebSocketServer({
      maxPayload: computerUseBridgeMaxFrameBytes,
      noServer: true,
      perMessageDeflate: false,
    });
    this.#httpServer.on("upgrade", (request, socket, head) => {
      const mediaPath = new RegExp(`^${computerUseBridgePath}/display/([0-9a-f-]{36})$`, "i").exec(
        pathnameOf(request) ?? "",
      );
      if (pathnameOf(request) !== computerUseBridgePath && !mediaPath) {
        refuseConnection(socket, 404, "Not Found");
        return;
      }
      const token = bearerToken(request);
      if (!token || !safeTokenEqual(token, this.#token)) {
        refuseConnection(socket, 401, "Unauthorized");
        return;
      }
      const workerEpoch = this.#workerEpoch;
      if (!this.#workerAccepting) {
        refuseConnection(socket, 409, "Conflict");
        return;
      }
      if (mediaPath) {
        this.#websocketServer.handleUpgrade(request, socket, head, (websocket) => {
          if (!this.#workerAccepting || this.#workerEpoch !== workerEpoch) {
            websocket.close(1012, "Worker is stopping");
            return;
          }
          void this.#acceptMedia(mediaPath[1]!, websocket);
        });
        return;
      }
      // A slot has one Runner, and a live Runner holds one socket. A second
      // holder of the token while the first is connected is somebody else
      // with it, and is refused rather than given the slot's sessions.
      if (this.#claim !== null) {
        refuseConnection(socket, 409, "Conflict");
        return;
      }
      const claimSettled = Promise.withResolvers<void>();
      const claim: ConnectionClaim = {
        abort: () => socket.destroy(),
        accepted: false,
        epoch: workerEpoch,
        settled: claimSettled.promise,
      };
      this.#claim = claim;
      const release = (): void => {
        if (this.#claim === claim) this.#claim = null;
        claimSettled.resolve();
      };
      socket.once("close", () => {
        if (!claim.accepted) release();
      });
      this.#websocketServer.handleUpgrade(request, socket, head, (websocket) => {
        if (!this.#workerAccepting || this.#workerEpoch !== workerEpoch) {
          release();
          websocket.close(1012, "Worker is stopping");
          return;
        }
        claim.accepted = true;
        this.#accept(
          websocket,
          release,
          workerEpoch,
          request.headers[computerUseBridgeOwnerInputHeader] === "2" ? 2 : undefined,
          request.headers[computerUseBridgeVideoProfileHeader] === "1" ? 1 : undefined,
          request.headers[iphoneRunnerBridgeHeader] === "1",
          request.headers[computerUseBridgeMacSessionHeader] === "1",
          request.headers[computerUseBridgeDriverHeader] === "12",
          request.headers[computerUseBridgePluginsHeader] === "1",
        );
      });
    });
  }

  get token(): string {
    return this.#token;
  }

  get url(): URL {
    if (!this.#url) throw new Error("The computer use bridge is not listening.");
    return this.#url;
  }

  async start(): Promise<URL> {
    this.#httpServer.listen(0, "127.0.0.1");
    this.#listening = once(this.#httpServer, "listening");
    await this.#listening;
    const address = this.#httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("The computer use bridge address is unavailable.");
    }
    this.#url = new URL(`ws://127.0.0.1:${address.port}${computerUseBridgePath}`);
    return this.#url;
  }

  /**
   * The person's answer to one approval, to this slot's Runner, which carries
   * it to its Host. False when no Runner is connected: the answer is then
   * lost, and the request is asked again from the Runner's next list.
   */

  /** Tells this slot's Runner to read every app's readiness again. */
  announceGrantsChanged(): void {
    for (const { socket } of this.#connections) {
      if (socket.readyState === socket.OPEN)
        send(socket, { event: "grants.changed", kind: "event" });
    }
  }

  close(): Promise<void> {
    this.#closing ??= this.#dispose();
    return this.#closing;
  }

  async #dispose(): Promise<void> {
    this.beginWorkerShutdown();
    await this.#listening?.catch(() => undefined);
    const closed = [
      new Promise<void>((resolvePromise) => this.#websocketServer.close(() => resolvePromise())),
    ];
    if (this.#httpServer.listening) closed.push(closeHttpServerNow(this.#httpServer));
    // Each socket's own close handler still ends the sessions it held on the
    // helper. The reason goes first as best effort; no answer is waited for.
    for (const { socket } of this.#connections) {
      if (socket.readyState === socket.OPEN) socket.close(1001, "stopping");
      socket.terminate();
    }
    for (const socket of this.#iphoneMediaSockets) socket.terminate();
    await Promise.all(closed);
    if (this.#ownsCleanup) this.#cleanup.dispose();
    this.#url = null;
  }

  #accept(
    socket: WebSocket,
    releaseClaim: () => void,
    workerEpoch: number,
    ownerInputVersion: 2 | undefined,
    videoProfile: 1 | undefined,
    iphoneScreen: boolean,
    reportMacSession: boolean,
    reportDriver = false,
    reportPlugins = false,
  ): void {
    // The owner is the connection's identity for ownership and its liveness
    // fence in one object: `alive` is what tells an answer that arrived after
    // the socket died that it has nobody to go to. `opening` holds the
    // sessions whose `session.open` is still in flight, so the close handler
    // does not try to close a session the helper has not opened yet.
    const owner: BridgeOwner = {
      alive: true,
      cleanupUnconfirmed: false,
      workerEpoch,
      lifetime: new AbortController(),
      ownerInputVersion,
      videoProfile,
      reportDriver,
      reportPlugins,
      opening: new Map(),
      openingStops: new Map(),
      sessionEpoch: 0,
      pendingActs: new Map(),
      passwords: new Set(),
      pluginCalls: new Map(),
    };
    if (iphoneScreen)
      owner.iphone = this.#iphone?.connect((event) => {
        if (owner.alive) send(socket, event);
      });
    // Include interruption cleanup in the same drain as normal requests.
    const requests = new Set<Promise<void>>();
    const track = (work: Promise<void>) => {
      const request = work.catch(() => {
        owner.cleanupUnconfirmed = true;
      });
      requests.add(request);
      void request.then(() => requests.delete(request));
    };
    // A cleanup's first native attempt may fail while the service-owned
    // coordinator keeps its exact epoch reserved and retries. Register that
    // settlement separately from the request that initiated it, so a socket
    // drain cannot mistake an early response for secure cleanup completion.
    const connectionCleanup: BridgeConnectionCleanup = {
      close: (sessionId, generation, reason, onConfirmed) => {
        const settled = Promise.withResolvers<void>();
        const attempt = this.#cleanup.close(sessionId, generation, reason, (confirmed) => {
          if (confirmed) onConfirmed?.();
          else owner.cleanupUnconfirmed = true;
          settled.resolve();
        });
        track(settled.promise);
        return attempt;
      },
      reserve: (sessionId, generation) => {
        const settled = Promise.withResolvers<void>();
        if (
          !this.#cleanup.reserve(sessionId, generation, (confirmed) => {
            if (!confirmed) owner.cleanupUnconfirmed = true;
            settled.resolve();
          })
        )
          return false;
        track(settled.promise);
        return true;
      },
    };
    const reconcileStoppedEpoch = (
      sessionId: ComputerUseSessionId,
      generation: number,
      cleanupPending: boolean,
      lockedUseConsole?: LockedUseConsoleIdentity,
    ): void => {
      if (cleanupPending) {
        // Native has already ended use, but still owns a secure relock. Retire
        // this exact public epoch and join its retained cleanup before the
        // Runner can forget it or this worker can report a confirmed drain.
        if (lockedUseConsole)
          this.#ownership.setCleanupConsole(sessionId, generation, lockedUseConsole);
        void connectionCleanup.close(sessionId, generation, "stopped");
      } else {
        this.#ownership.release(sessionId, owner, generation);
      }
    };
    const drainRequests = async (): Promise<void> => {
      // A tracked request can register its cleanup settlement as it finishes.
      // Re-snapshot until quiescent so the connection drain includes it too.
      while (requests.size) await Promise.all(requests);
    };
    // The first request proves the Runner has installed its message listener.
    // Send the current state before that reply, including on a reconnection.
    let reporting = false;
    const macSession = this.#macSession;
    if (macSession && reportMacSession) {
      socket.once("message", () => {
        const state = this.#reportedMacSession(macSession.getSnapshot());
        reporting = true;
        send(socket, { event: "mac.session", kind: "event", state });
      });
    }
    const detachMacSession = macSession?.subscribe((state) => {
      if (!owner.alive) return;
      if (reporting)
        send(socket, {
          event: "mac.session",
          kind: "event",
          state: this.#reportedMacSession(state),
        });
      if (state === "interactive") return;
      owner.sessionEpoch++;
      // Native closes cancel outstanding work. Never terminate the shared
      // connection, unrelated providers or the owner's protected video.
      for (const { sessionId, generation } of this.#ownership.releaseAll(owner)) {
        // This interruption now owns the one ordered stop notification.
        owner.openingStops.delete(sessionId);
        const acts = owner.pendingActs.get(sessionId) ?? [];
        track(
          Promise.all([
            connectionCleanup.close(sessionId, generation, "interrupted"),
            ...acts,
          ]).then(([closed]) => {
            // This completion belongs to the epoch released above. A fresh
            // open may reuse the public ID while secure cleanup finishes;
            // its Host session must never receive the earlier epoch's end.
            if (!owner.alive || this.#ownership.generation(sessionId) !== generation) return;
            // Preserve delivery receipts ahead of the existing non-user end signal.
            send(socket, {
              event: "session.stopped",
              kind: "event",
              params: {
                reason: "app-quit",
                sessionId,
                ...(!closed ? { unconfirmed: true } : {}),
              },
            });
          }),
        );
      }
    });
    const detachLockedUse = this.#lockedUse?.subscribe?.(() => {
      if (!owner.alive || !reporting || !macSession) return;
      send(socket, {
        event: "mac.session",
        kind: "event",
        state: this.#reportedMacSession(macSession.getSnapshot()),
      });
    });
    const detachEvents = this.#helper.onEvent((event) => {
      if (event.event !== "session.stopped") {
        if (
          this.#videos.get(event.params.streamId)?.owner === owner &&
          this.#ownership.ownsVideo(event.params.streamId, owner)
        ) {
          if (
            event.event === "display.owner-input" &&
            (owner.ownerInputVersion !== 2 || !this.#ownsVideoSource(event.params.source, owner))
          )
            return;
          send(socket, { ...event, kind: "event" });
          if (
            event.event === "display.state" &&
            ["stopped", "failed"].includes(event.params.state)
          ) {
            this.#videoEnded(event.params.streamId, event.params.reason ?? event.params.state);
            this.#ownership.releaseVideo(event.params.streamId, owner);
            this.#videos.delete(event.params.streamId);
          }
        }
        return;
      }
      const sessionId = event.params.sessionId;
      const generation = this.#ownership.generation(sessionId);
      if (!this.#ownership.owns(sessionId, owner, generation)) return;
      // Helper events and replies share one ordered socket. If a repeat open
      // is in flight, a stop observed before that open's reply belongs to the
      // previously committed native session. Keep it on that exact epoch: a
      // successful repeat open supersedes it, while a failed repeat open must
      // still retire the old Desktop claim and tell its Runner.
      // A person's Stop is authoritative even while another open is pending;
      // native records that Stop and rejects the pending open. Only an
      // ordinary app-quit can be the superseded session's lifecycle event.
      if (event.params.reason !== "user" && owner.opening.get(sessionId) === generation) {
        owner.openingStops.set(sessionId, { event, generation });
        return;
      }
      owner.openingStops.delete(sessionId);
      reconcileStoppedEpoch(
        sessionId,
        generation,
        event.params.cleanupPending === true,
        event.params.lockedUseConsole,
      );
      send(socket, { ...event, kind: "event" });
    });
    const changed = () => {
      if (owner.alive) send(socket, { event: "grants.changed", kind: "event" });
    };
    const detachCapabilities = this.#helper.onCapabilitiesChanged?.(changed);
    const detachDisconnect = this.#helper.onDisconnect(() => {
      // A portable v12 driver already announces genuine readiness loss through
      // `onCapabilitiesChanged` and suppresses noise on failed handshakes.
      if (!this.#helper.driver) changed();
      this.#releaseViews(owner, false);
      for (const { sessionId, generation } of this.#ownership.releaseAll(owner)) {
        void connectionCleanup.close(sessionId, generation, "unconfirmed");
        if (!owner.alive) continue;
        send(socket, {
          event: "session.stopped",
          kind: "event",
          params: { reason: "app-quit", sessionId, unconfirmed: true },
        });
      }
      // No response or lifecycle event from the ended authenticated helper
      // socket can settle these epochs now. This also covers a timed-out open
      // whose ownership was already released before the disconnect. Native
      // retains cleanup authority and fences admission on the next socket.
      owner.opening.clear();
      owner.openingStops.clear();
    });
    const drained = Promise.withResolvers<boolean>();
    const connection: BridgeConnection = {
      drained: drained.promise,
      detachEvents: () => {
        detachMacSession?.();
        detachLockedUse?.();
        detachEvents();
        detachDisconnect();
        detachCapabilities?.();
      },
      owner,
      socket,
    };
    this.#connections.add(connection);
    if (this.#workerEpoch !== workerEpoch || !this.#workerAccepting) {
      socket.close(1012, "Worker is stopping");
    }
    socket.on("message", (data: RawData) => {
      if (!this.#workerPermits(owner)) {
        socket.close(1012, "Worker is stopping");
        return;
      }
      track(this.#handle(socket, owner, data, connectionCleanup));
    });
    socket.once("close", () => {
      owner.alive = false;
      owner.lifetime.abort();
      const iphoneClosed = Promise.resolve(owner.iphone?.close()).catch(() => false);
      for (const id of owner.passwords) {
        this.#ownership.releasePassword(id, owner);
        void this.#passwords?.end(id).catch(() => undefined);
      }
      owner.passwords.clear();
      this.#releaseViews(owner);
      connection.detachEvents();
      releaseClaim();
      for (const { sessionId, generation } of this.#ownership.releaseAll(owner))
        void connectionCleanup.close(sessionId, generation, "runner-left");
      void Promise.all([iphoneClosed, drainRequests()]).then(([iphoneConfirmed]) => {
        const confirmed = !owner.cleanupUnconfirmed && iphoneConfirmed !== false;
        if (!confirmed && workerEpoch === this.#workerEpoch) this.#workerCleanupFailed = true;
        this.#connections.delete(connection);
        drained.resolve(confirmed);
      });
    });
    socket.once("error", () => socket.close());
  }

  /**
   * Fences this worker before its supervisor asks it to stop. The exact proof
   * survives the responsive timeout and bridge disposal.
   */
  beginWorkerShutdown(): ComputerUseWorkerDrain {
    const existing = this.#workerDrain;
    if (existing?.epoch === this.#workerEpoch) return existing.handle;

    // Synchronous and first: an upgrade callback already queued for this
    // epoch must observe the fence before it can create a connection.
    this.#workerAccepting = false;
    const claim = this.#claim?.epoch === this.#workerEpoch ? this.#claim : null;
    if (claim && !claim.accepted) claim.abort();
    const previousFailure = this.#workerCleanupFailed;
    const settled = Promise.all([
      ...Array.from(this.#connections, (connection) => connection.drained),
      ...(claim && !claim.accepted ? [claim.settled.then(() => true)] : []),
    ]).then((results) => !previousFailure && results.every(Boolean));
    const withinGrace = this.#within(settled, this.#now() + sessionCloseTimeoutMs).then(
      (outcome) => outcome.kind === "answer" && outcome.value,
    );
    const handle = { settled, withinGrace } satisfies ComputerUseWorkerDrain;
    this.#workerDrain = { epoch: this.#workerEpoch, handle };
    return handle;
  }

  /** Opens the next worker lifetime only after its predecessor settled. */
  async resumeWorker(): Promise<void> {
    if (this.#workerAccepting) return;
    const drain = this.beginWorkerShutdown();
    await waitForWorkerDrain(drain);
    if (this.#closing) throw new Error("The computer-use bridge is shutting down.");
    this.#workerCleanupFailed = false;
    this.#workerDrain = null;
    this.#workerEpoch += 1;
    this.#workerAccepting = true;
  }

  /** Fences this worker and returns its bounded and exact drain promises. */
  workerDisconnected(): ComputerUseWorkerDrain {
    return this.beginWorkerShutdown();
  }

  async #handle(
    socket: WebSocket,
    owner: BridgeOwner,
    data: RawData,
    connectionCleanup: BridgeConnectionCleanup,
  ): Promise<void> {
    const receivedAt = this.#now();
    const inputReceivedAt = performance.now();
    this.#pruneViews();
    let frame: unknown;
    try {
      frame = JSON.parse(rawText(data));
    } catch {
      socket.close(1008, "invalid frame");
      return;
    }
    const parsed = ComputerUseBridgeFrameSchema.safeParse(frame);
    if (!parsed.success || parsed.data.kind !== "request") {
      socket.close(1008, "invalid frame");
      return;
    }
    const { id, method, params } = parsed.data;
    // One instant, fixed as the frame arrives: installing, connecting and the
    // helper frame all spend from it, and the helper frame carries what is left.
    const timeoutMs = parsed.data.timeoutMs ?? defaultBridgeTimeoutMs;
    const deadline = receivedAt + timeoutMs;
    const ownerInputDeadline = inputReceivedAt + timeoutMs;
    const answer = (result: unknown): void => {
      if (owner.alive) send(socket, { id, kind: "response", result });
    };
    const refuse = (code: ComputerUseErrorCode, message: string): void => {
      if (owner.alive) send(socket, { error: { code, message }, id, kind: "response" });
    };
    const phoneMethod = iphoneRunnerMethodSchema.safeParse(method);
    if (phoneMethod.success) {
      if (!owner.iphone) {
        refuse("unsupported", "iPhone control is unavailable on this connection.");
        return;
      }
      const request = new AbortController();
      try {
        const call = owner.iphone.request(
          phoneMethod.data,
          iphoneRunnerParams[phoneMethod.data].parse(params),
          { deadline, signal: AbortSignal.any([request.signal, owner.lifetime.signal]) },
        );
        const outcome = await this.#within(call, deadline);
        if (outcome.kind === "answer")
          answer(iphoneRunnerResults[phoneMethod.data].parse(outcome.value));
        else if (outcome.kind === "late") {
          request.abort();
          const session = iphoneRunnerParams["iphone.session.close"].strip().safeParse(params);
          if (session.success && method !== "iphone.session.close" && method !== "iphone.cancel")
            void owner.iphone
              .request("iphone.cancel", session.data, {
                deadline: this.#now() + sessionCloseTimeoutMs,
              })
              .catch(() => undefined);
          refuse(
            computerUseRequestMayHaveEffect(method, params) ? "outcome-unknown" : "failed",
            "The iPhone did not answer in time.",
          );
        } else {
          const failure = asFailure(outcome.error);
          refuse(failure.code, failure.message);
        }
      } catch (error) {
        const failure = asFailure(error);
        refuse(failure.code, failure.message);
      }
      return;
    }
    if (method.startsWith("iphone.")) {
      refuse("unsupported", "Unsupported iPhone operation.");
      return;
    }
    if (method === "passwords.capabilities") {
      if (!computerUseBridgePasswordsParams[method].safeParse(params).success) {
        answer({ authority: null, receiver: null });
        return;
      }
      answer({
        authority: this.#passwords ? 2 : null,
        receiver: this.#helper.loginReceiver?.() ?? null,
      });
      return;
    }
    if (method === "passwords.control") {
      const command = computerUseBridgePasswordsParams[method].safeParse(params);
      if (!command.success || !this.#passwords) {
        answer({ type: "unavailable" });
        return;
      }
      if (
        command.data.type !== "login.authorize" &&
        command.data.type !== "signin.probe" &&
        command.data.type !== "card.probe" &&
        !owner.passwords.has(command.data.operationId)
      ) {
        answer({ type: "unavailable" });
        return;
      }
      const disown = (operationId: string): void => {
        owner.passwords.delete(operationId);
        this.#ownership.releasePassword(operationId, owner);
      };
      const authorizing = command.data.type === "login.authorize";
      if (command.data.type === "login.authorize") {
        if (!this.#ownership.claimPassword(command.data.operationId, owner)) {
          answer({ type: "unavailable" });
          return;
        }
        owner.passwords.add(command.data.operationId);
      }
      try {
        const result = await this.#passwords.control(command.data, (event) => {
          if (
            event.type === "login.ended" ||
            (event.type === "login.result" && event.outcome.kind !== "authorized")
          )
            disown(event.operationId);
          if (owner.alive) send(socket, { kind: "event", event: "passwords.event", params: event });
        });
        if (
          command.data.type === "login.cancel" ||
          (command.data.type === "login.authorize" && result.type !== "login.authorize.started")
        )
          disown(command.data.operationId);
        answer(result);
      } catch {
        if (authorizing && "operationId" in command.data) disown(command.data.operationId);
        answer({ type: "unavailable" });
      }
      return;
    }
    if (method === "permissions.request" || method === "data.request") {
      refuse(
        "unsupported",
        "Asking for a macOS grant happens on the Mac itself, as the person there chooses to.",
      );
      return;
    }
    const appleDataMethod = AppleDataBridgeMethodSchema.safeParse(method);
    if (appleDataMethod.success) {
      await this.#handleAppleData(
        owner,
        id,
        appleDataMethod.data,
        params,
        deadline,
        answer,
        refuse,
      );
      return;
    }
    if (this.#secureCleanupFences(method) && this.#ownership.hasSecureCleanup()) {
      refuse("busy", "Secure Locked Use cleanup is still in progress on this Mac.");
      return;
    }
    const needsDesktop =
      (method.startsWith("session.") && method !== "session.close") ||
      method === "view.windows" ||
      method === "view.open" ||
      method === "display.input" ||
      method === "window.resolve";
    // An unknown wake sample can recover on the existing readiness probe.
    const state =
      needsDesktop || method === "permissions.get" ? this.#macSession?.getSnapshot() : undefined;
    // Only opening a Run-bound session may ask the native helper to perform a
    // one-shot unlock. Owner views, window pickers and existing session calls
    // never acquire that authority merely because the installation is ready.
    const login =
      method === "session.open" && state === "locked" ? this.#lockedUse?.console() : undefined;
    const mayPrepareLockedUse = login !== undefined;
    const problem = needsDesktop && !mayPrepareLockedUse ? macSessionProblem(state) : null;
    if (problem) {
      if (method === "window.resolve" && state === "locked")
        answer({ windowId: null, app: null, title: null, unavailableReason: "locked" });
      else refuse("unsupported", problem);
      return;
    }
    const epoch = owner.sessionEpoch;
    const interrupted = () => needsDesktop && epoch !== owner.sessionEpoch;
    const interruption = "The Mac session changed. Observe the app again before acting.";
    const admitted = () => {
      if (interrupted()) throw new ComputerUseHelperFailure("unsupported", interruption);
      return this.#assertAdmitted(owner, method);
    };
    if (method.startsWith("display.")) {
      if (
        (method === "display.input-reset" || method === "display.input") &&
        owner.ownerInputVersion !== 2
      ) {
        refuse("unsupported", "Negotiate Mac owner input before controlling this view.");
        return;
      }
      if (method === "display.attach") {
        refuse("unsupported", "Binary media attaches separately.");
        return;
      }
      if (
        method !== "display.input-reset" &&
        method !== "display.input" &&
        method !== "display.resolve" &&
        method !== "display.start" &&
        method !== "display.demand" &&
        method !== "display.refresh" &&
        method !== "display.stop"
      ) {
        refuse("unsupported", "Unsupported window video operation.");
        return;
      }
      const parsed = macWindowVideoParams[method].safeParse(params);
      if (!parsed.success) {
        refuse("failed", "Invalid window video request.");
        return;
      }
      const sources =
        method === "display.demand"
          ? (() => {
              const demand = macWindowVideoParams["display.demand"].parse(parsed.data);
              return [...demand.sources, ...(demand.warm?.sources ?? [])];
            })()
          : DisplayDemandSchema.parse(
              "source" in parsed.data
                ? [parsed.data.source]
                : "sources" in parsed.data
                  ? parsed.data.sources
                  : [],
            );
      if (!sources.every((source) => this.#ownsVideoSource(source, owner))) {
        refuse("no-session", "That window source belongs to another connection.");
        return;
      }
      const streamId = "streamId" in parsed.data ? parsed.data.streamId : null;
      if (streamId && method !== "display.start" && this.#videos.get(streamId)?.owner !== owner) {
        refuse("no-session", "That window video has ended.");
        return;
      }
      if (method === "display.start" && streamId) {
        if (
          this.#videos.has(streamId) ||
          this.#videos.size >= macDisplayMaxWindows ||
          !this.#ownership.claimVideo(streamId, owner)
        ) {
          refuse("busy", "Too many window videos.");
          return;
        }
        this.#videos.set(streamId, { owner });
      }
      const startingVideo =
        method === "display.start" && streamId ? this.#videos.get(streamId) : undefined;
      // Retire logical bookkeeping before awaiting native teardown. The helper
      // alone accounts for unresolved physical lifetimes.
      if (streamId && method === "display.stop") {
        const entry = this.#videos.get(streamId);
        this.#videoEnded(streamId, "display-stop");
        this.#ownership.releaseVideo(streamId, owner);
        this.#videos.delete(streamId);
        entry?.media?.close();
        entry?.socket?.terminate();
      }
      try {
        let forwarded: unknown =
          method === "display.resolve"
            ? (() => {
                const { ownerInputVersion, ...resolved } = macWindowVideoParams[
                  "display.resolve"
                ].parse(parsed.data);
                return {
                  ...resolved,
                  ...(owner.ownerInputVersion === 2 &&
                  this.#helper.ownerInputVersion?.() === 2 &&
                  ownerInputVersion === 2
                    ? { ownerInputVersion }
                    : {}),
                };
              })()
            : parsed.data;
        if (owner.videoProfile !== 1 || this.#helper.videoProfile?.() !== 1) {
          if (method === "display.start") {
            const { maxBitrate: _cap, ...start } =
              macWindowVideoParams["display.start"].parse(forwarded);
            forwarded = { ...start, maxFps: Math.min(30, start.maxFps) };
          } else if (method === "display.demand") {
            const { maxBitrate: _cap, ...demand } =
              macWindowVideoParams["display.demand"].parse(forwarded);
            forwarded = demand;
          }
        }
        const result = await this.#helper.request(
          method,
          forwarded,
          method === "display.input" ? { ownerInputDeadline, admitted } : { deadline, admitted },
        );
        if (method === "display.input" && performance.now() >= ownerInputDeadline) {
          refuse(
            "outcome-unknown",
            "The Mac answered after the input deadline. Check what arrived.",
          );
          return;
        }
        if (streamId && method === "display.start" && "attachmentToken" in result) {
          const entry = this.#videos.get(streamId);
          if (!entry || entry !== startingVideo || !owner.alive || this.#now() >= deadline) {
            if (entry === startingVideo) {
              this.#videoEnded(streamId, !owner.alive ? "owner-gone" : "startup-timeout");
              this.#ownership.releaseVideo(streamId, owner);
              this.#videos.delete(streamId);
              void this.#helper.request("display.stop", { streamId }).catch(() => undefined);
            }
            refuse("failed", "Window sharing startup timed out or ended.");
            return;
          }
          entry.attachmentToken = result.attachmentToken;
        }
        answer(result);
      } catch (error) {
        if (
          streamId &&
          method === "display.start" &&
          this.#videos.get(streamId) === startingVideo
        ) {
          this.#videoEnded(streamId, "startup-failed");
          this.#ownership.releaseVideo(streamId, owner);
          this.#videos.delete(streamId);
          void this.#helper.request("display.stop", { streamId }).catch(() => undefined);
        }
        const failure = asFailure(error);
        refuse(failure.code, failure.message);
      }
      return;
    }
    if (method === "view.windows") {
      const request = ComputerUseHelperRequestSchema.safeParse({ id: 0, method, params });
      if (!request.success || request.data.method !== "view.windows") {
        refuse("failed", "This Mac could not read that owner window request.");
        return;
      }
      const outcome = await this.#within(
        this.#helper.request("view.windows", request.data.params, { deadline, admitted }),
        deadline,
      );
      if (interrupted()) refuse("unsupported", interruption);
      else if (outcome.kind === "answer") answer(outcome.value);
      else this.#refuseWith(refuse, method, params, outcome);
      return;
    }
    if (method.startsWith("view.")) {
      if (method === "view.activate") {
        refuse("unsupported", "Activating an app is available only from this Mac's Desktop app.");
        return;
      }
      if (method !== "view.open" && this.#helper.ownerViewVersion?.() !== 3) {
        refuse("unsupported", "This Mac's helper does not support owner views.");
        return;
      }
      const parsedView = ComputerViewHelperRequestSchema.safeParse({ id: 0, method, params });
      if (!parsedView.success) {
        refuse("failed", "This Mac could not read that owner view request.");
        return;
      }
      const request = parsedView.data;
      const { viewId, generation, leaseDurationMs } = request.params;
      const expiresAt = this.#leaseNow() + leaseDurationMs;
      const old = this.#views.get(viewId);
      if (old && (old.owner !== owner || generation < old.request.generation)) {
        refuse("no-session", "That owner view belongs to another connection or generation.");
        return;
      }
      if (request.method !== "view.open" && (!old || old.request.generation !== generation)) {
        refuse("no-session", "That owner view has ended.");
        return;
      }
      if (request.method === "view.open") {
        if ((this.#views.size >= 64 && !old) || !this.#ownership.claimView(viewId, owner)) {
          refuse("no-session", "That owner view is expired or unavailable.");
          return;
        }
        this.#views.set(viewId, {
          owner,
          request: { method: "view.open", ...request.params },
          expiresAt,
        });
      }
      const entry = this.#views.get(viewId);
      if (request.method === "view.close") {
        this.#views.delete(viewId);
        this.#ownership.releaseView(viewId, owner);
      }
      const outcome = await this.#within(
        this.#helper.request(request.method, request.params, {
          deadline,
          admitted,
        }),
        deadline,
      );
      if (outcome.kind === "answer") {
        if (request.method === "view.renew" && entry && this.#views.get(viewId) === entry)
          entry.expiresAt = Math.max(expiresAt, entry.expiresAt);
        if ((!owner.alive || interrupted()) && request.method === "view.open") {
          if (entry && this.#views.get(viewId) === entry) {
            this.#views.delete(viewId);
            this.#ownership.releaseView(viewId, owner);
          }
          if (owner.alive) refuse("unsupported", interruption);
          void this.#helper
            .request(
              "view.close",
              { viewId, generation, leaseDurationMs },
              { deadline: this.#now() + 10_000 },
            )
            .catch(() => undefined);
          return;
        }
        answer(outcome.value);
      } else {
        if (request.method === "view.open" && entry && this.#views.get(viewId) === entry) {
          this.#views.delete(viewId);
          this.#ownership.releaseView(viewId, owner);
          void this.#helper
            .request(
              "view.close",
              { viewId, generation, leaseDurationMs },
              { deadline: this.#now() + 10_000 },
            )
            .catch(() => undefined);
        }
        this.#refuseWith(refuse, request.method, params, outcome);
      }
      return;
    }
    const request = ComputerUseHelperRequestSchema.safeParse({ id: 0, method, params });
    if (!request.success) {
      refuse("failed", "Opensteer could not read that computer use request.");
      return;
    }
    if (method === "permissions.get") {
      const outcome = await this.#within(this.#helper.readinessPermissions({ deadline }), deadline);
      if (outcome.kind === "answer") {
        const ownerViewVersion = this.#helper.ownerViewVersion?.();
        const ownerInputVersion =
          owner.ownerInputVersion === 2 ? this.#helper.ownerInputVersion?.() : undefined;
        const computerUseVersion = this.#helper.computerUseVersion?.();
        const driver = owner.reportDriver ? this.#helper.driver?.() : undefined;
        answer({
          permissions: outcome.value,
          ...(driver === undefined ? {} : { driver }),
          ...(owner.videoProfile === 1 && this.#helper.videoProfile?.() === 1
            ? { videoProfile: 1 }
            : {}),
          ...(computerUseVersion === undefined ? {} : { computerUseVersion }),
          ...(ownerViewVersion === undefined ? {} : { ownerViewVersion }),
          ...(ownerInputVersion === undefined ? {} : { ownerInputVersion }),
        });
      } else this.#refuseWith(refuse, method, params, outcome);
      return;
    }
    if (
      request.data.method === "session.act" &&
      request.data.params.actions.some(
        (action) => action.type === "type" && typeof action.text !== "string",
      )
    ) {
      const receiver = this.#helper.loginReceiver?.();
      if (!receiver) {
        refuse("unsupported", "Update Opensteer to type saved logins.");
        return;
      }
      if (
        request.data.params.actions.some(
          (action) =>
            action.type === "type" &&
            typeof action.text !== "string" &&
            (action.text.sealed.binding.connectionId !== receiver.connectionId ||
              action.text.sealed.binding.connectionGeneration !== receiver.connectionGeneration),
        )
      ) {
        // The helper reconnected after sealing; the Host seals the next act anew.
        refuse(
          "failed",
          "The saved login was sealed for an earlier connection, so nothing was typed. Act again.",
        );
        return;
      }
    }
    if (
      mayPrepareLockedUse &&
      request.data.method === "session.open" &&
      (!request.data.params.allowLockedUse || !request.data.params.runId)
    ) {
      refuse("unsupported", "Locked Use requires an active Run.");
      return;
    }
    const sessionId = sessionIdOf(request.data.params);
    if (sessionId && !this.#ownership.mayUse(sessionId, owner)) {
      refuse("no-session", "That computer use session belongs to another Run on this Mac.");
      return;
    }
    // Reserved before the await, not after it: an open that only claimed on
    // the way back would let a second Runner pass `mayUse` while the first
    // one's open was still in flight, and both would think they held the Mac.
    const opening = method === "session.open" && sessionId !== null;
    const closing = method === "session.close" && sessionId !== null;
    if (opening && sessionId) {
      const pendingGeneration = owner.opening.get(sessionId);
      if (pendingGeneration !== undefined) {
        // A different owner may have reused the public ID after this slot's
        // abandoned open was cleaned up. That newer epoch proves the old
        // marker can no longer describe native work for this request.
        if (this.#ownership.generation(sessionId) !== pendingGeneration)
          owner.opening.delete(sessionId);
        else {
          refuse("no-session", "That session is already opening on this Mac.");
          return;
        }
      }
    }
    // A close can still be in flight on a fast unlock. Only a fresh open
    // can restore authority, even if the helper still knows the old ID.
    if (sessionId && needsDesktop && !opening && !this.#ownership.owns(sessionId, owner)) {
      refuse("no-session", "That session ended. Observe the app again before acting.");
      return;
    }
    // Only an open that created the reservation may give it back on failure:
    // a repeated open of a session this connection already holds must not
    // hand a live session to whoever asks next.
    const created = opening && sessionId !== null && !this.#ownership.owns(sessionId, owner);
    let requestGeneration: number | null = sessionId ? this.#ownership.generation(sessionId) : null;
    const previousLockedUseConsole =
      sessionId !== null && requestGeneration !== null
        ? this.#ownership.lockedUseConsole(sessionId, requestGeneration)
        : undefined;
    if (opening && sessionId) {
      requestGeneration = this.#ownership.claim(
        sessionId,
        owner,
        previousLockedUseConsole ?? login,
      );
      owner.opening.set(sessionId, requestGeneration);
    }
    // Closing is a state transition, not an ordinary request. Retire the
    // exact owner before the frame can leave, so no slot can advance this ID
    // while its native outcome is unknown.
    if (closing && sessionId) {
      if (!connectionCleanup.reserve(sessionId, requestGeneration!)) {
        refuse("no-session", "That session is already ending on this Mac.");
        return;
      }
    }
    const requestAdmitted = () => {
      const live = admitted();
      if (sessionId !== null && this.#ownership.generation(sessionId) !== requestGeneration) {
        throw new ComputerUseHelperFailure("no-session", "That session was replaced.");
      }
      if (closing && sessionId && !this.#cleanup.isReserved(sessionId, requestGeneration!)) {
        throw new ComputerUseHelperFailure("no-session", "That cleanup lifetime ended.");
      }
      if (!closing && sessionId && !this.#ownership.owns(sessionId, owner, requestGeneration!)) {
        throw new ComputerUseHelperFailure("no-session", "That session ended before dispatch.");
      }
      return live;
    };
    const nativeParams =
      request.data.method === "session.open"
        ? {
            sessionId: request.data.params.sessionId,
            threadTitle: request.data.params.threadTitle,
            ...(request.data.params.runId === undefined
              ? {}
              : { runId: request.data.params.runId }),
            ...(previousLockedUseConsole || mayPrepareLockedUse
              ? { cleanupVersion: 1 as const }
              : {}),
            ...(mayPrepareLockedUse ? { allowLockedUse: true as const } : {}),
          }
        : request.data.method === "session.close" && sessionId && requestGeneration !== null
          ? this.#ownership.closeParams(sessionId, requestGeneration)
          : request.data.params;
    const work = this.#within(
      this.#helper.request(request.data.method, nativeParams, {
        deadline,
        admitted: requestAdmitted,
        ...(opening && sessionId
          ? {
              onWireSettled: () => {
                if (owner.opening.get(sessionId) === requestGeneration)
                  owner.opening.delete(sessionId);
              },
            }
          : {}),
      }),
      deadline,
    );
    // Reuse the bounded helper promise. The request's continuation sends
    // its receipt before any subsequent interruption drains this work.
    if (method === "session.act" && sessionId) {
      const acts = owner.pendingActs.get(sessionId) ?? new Set<Promise<unknown>>();
      acts.add(work);
      owner.pendingActs.set(sessionId, acts);
    }
    const outcome = await work;
    if (method === "session.act" && sessionId) {
      const acts = owner.pendingActs.get(sessionId);
      acts?.delete(work);
      if (!acts?.size) owner.pendingActs.delete(sessionId);
    }
    if (
      opening &&
      sessionId &&
      outcome.kind !== "late" &&
      !(outcome.kind === "refused" && outcome.error instanceof ComputerUseHelperDeadlineFailure) &&
      owner.opening.get(sessionId) === requestGeneration
    )
      owner.opening.delete(sessionId);

    const openingStop = opening && sessionId ? owner.openingStops.get(sessionId) : undefined;
    const stoppedDuringOpen =
      openingStop?.generation === requestGeneration ? openingStop.event : undefined;
    if (opening && sessionId && stoppedDuringOpen) owner.openingStops.delete(sessionId);
    const deliverStoppedOpen = (): void => {
      if (!stoppedDuringOpen || !sessionId || requestGeneration === null) return;
      if (this.#ownership.generation(sessionId) !== requestGeneration) return;
      if (stoppedDuringOpen.params.cleanupPending === true) {
        const original = stoppedDuringOpen.params.lockedUseConsole;
        if (original) this.#ownership.setCleanupConsole(sessionId, requestGeneration, original);
        void connectionCleanup.close(sessionId, requestGeneration, "stopped");
      } else this.#ownership.release(sessionId, owner, requestGeneration);
      if (owner.alive) send(socket, { ...stoppedDuringOpen, kind: "event" });
    };

    if (sessionId && this.#ownership.generation(sessionId) !== requestGeneration) {
      // Delivery already happened in the originating epoch. Its exact native
      // receipt still belongs to the Runner that asked, even though another
      // owner now holds the public ID. Do not describe or otherwise mutate
      // the replacement from this stale continuation.
      if (outcome.kind === "answer" && method === "session.act" && owner.alive)
        answer(outcome.value);
      else if (owner.alive) refuse("no-session", "That session was replaced.");
      if (outcome.kind !== "answer") deliverStoppedOpen();
      return;
    }
    const ownsGeneration =
      sessionId === null || this.#ownership.owns(sessionId, owner, requestGeneration!);
    if (sessionId && method !== "session.close" && !ownsGeneration) {
      // An action already delivered before interruption still owes its exact
      // receipt. No response from an ended epoch may mutate session metadata.
      if (outcome.kind === "answer" && method === "session.act" && owner.alive)
        answer(outcome.value);
      else if (owner.alive) {
        if (interrupted())
          refuse(
            computerUseRequestMayHaveEffect(method, params) ? "outcome-unknown" : "unsupported",
            interruption,
          );
        else refuse("no-session", "That session ended.");
      }
      if (outcome.kind !== "answer") deliverStoppedOpen();
      return;
    }

    if (outcome.kind === "answer") {
      if (closing && sessionId) {
        if (
          this.#ownership.requiresSecureRelock(sessionId, requestGeneration!) &&
          (!("cleanupConfirmed" in outcome.value) || outcome.value.cleanupConfirmed !== true)
        ) {
          this.#cleanup.retry(sessionId, requestGeneration!, "unconfirmed");
          refuse("failed", "The helper did not provide a secure cleanup receipt.");
          return;
        }
        this.#cleanup.confirm(sessionId, requestGeneration!);
        answer(outcome.value);
        return;
      }
      if (interrupted() && method !== "session.act") {
        refuse(
          computerUseRequestMayHaveEffect(method, params) ? "outcome-unknown" : "unsupported",
          interruption,
        );
        return;
      }
      if (opening && sessionId && requestGeneration !== null) {
        const result = outcome.value as ComputerUseHelperResult<"session.open">;
        this.#ownership.setCleanupConsole(sessionId, requestGeneration, result.lockedUseConsole);
      }
      if (sessionId)
        this.#ownership.describe(sessionId, owner, requestGeneration!, sessionDetail(request.data));
      // The Runner that asked is gone, so this session has no owner that can
      // ever use it. Give it back to the Mac rather than leaving the helper
      // busy for a Run nobody can reach.
      if (!owner.alive && opening && sessionId) {
        this.#ownership.release(sessionId, owner, requestGeneration!);
        await connectionCleanup.close(sessionId, requestGeneration!, "runner-left");
        return;
      }
      answer(outcome.value);
      return;
    }

    const late =
      outcome.kind === "late" || outcome.error instanceof ComputerUseHelperDeadlineFailure;
    const nativeCleanupPending =
      outcome.kind === "refused" &&
      outcome.error instanceof ComputerUseHelperFailure &&
      outcome.error.cleanupPending;
    const failedLockedUseConsole = nativeCleanupPending
      ? outcome.error.lockedUseConsole
      : undefined;
    // A passive frame read can finish after its viewer leaves. Dropping that
    // answer must never close the agent's session or its shared bridge.
    const endedLate =
      sessionId !== null && late && method !== "session.close" && (!interrupted() || opening);
    if (endedLate && sessionId) {
      // The helper may still be working on it, and whatever it does next is
      // for a request nobody is waiting for. That one session ends; every
      // other session on the helper connection carries on.
      void connectionCleanup.close(sessionId, requestGeneration!, "late", () => {
        if (owner.opening.get(sessionId) === requestGeneration) owner.opening.delete(sessionId);
      });
    } else if (sessionId && method === "session.close") {
      // Transport loss and absence are not secure cleanup receipts. The
      // service-owned coordinator keeps this exact epoch and reconciles it on
      // the resident or replacement helper.
      this.#cleanup.retry(sessionId, requestGeneration!, "unconfirmed");
    } else if (created && sessionId) {
      if (nativeCleanupPending) {
        if (failedLockedUseConsole)
          this.#ownership.setCleanupConsole(sessionId, requestGeneration!, failedLockedUseConsole);
        void connectionCleanup.close(sessionId, requestGeneration!, "unconfirmed");
      } else this.#ownership.release(sessionId, owner, requestGeneration!);
    }
    const code = late ? "late" : asFailure(outcome.kind === "refused" ? outcome.error : null).code;
    this.#log("desktop.computer-use.bridge-request-failed", { code, method });
    this.#refuseWith(refuse, method, params, outcome);
    deliverStoppedOpen();
    // Fence the binding after the Runner reads the refusal. The helper has
    // not confirmed that the session is gone.
    if (endedLate && sessionId && owner.alive && !stoppedDuringOpen) {
      send(socket, {
        event: "session.stopped",
        kind: "event",
        params: { reason: "app-quit", sessionId, unconfirmed: true },
      });
    }
  }

  /** One request of `Opensteer Apple Data`, which no computer use session or epoch concerns. */
  async #handleAppleData(
    owner: BridgeOwner,
    id: number,
    method: AppleDataBridgeMethod,
    params: unknown,
    deadline: number,
    answer: (result: unknown) => void,
    refuse: (code: ComputerUseErrorCode, message: string) => void,
  ): Promise<void> {
    const request = AppleDataHelperRequestSchema.safeParse({ id: 0, method, params });
    if (!request.success) {
      refuse("failed", "Opensteer could not read that request.");
      return;
    }
    if (request.data.method === "plugins.cancel") {
      // The id is this connection's, never the helper's: only a call this connection sent is
      // stopped, and one no longer held here can no longer be vouched for.
      const call = owner.pluginCalls.get(request.data.params.requestId);
      answer({ stopped: call ? await call.stop() : false });
      return;
    }
    const work = async (): Promise<unknown> => {
      this.#assertAdmitted(owner, method);
      if (method === "plugins.mcp") {
        // Held from the frame's arrival, so a `plugins.cancel` read after it always finds it.
        // The connection going stops it too.
        const call = this.#appleData.pluginCall?.(request.data.params, {
          deadline,
          signal: owner.lifetime.signal,
        }) ?? {
          answer: this.#appleData.request(method, request.data.params, { deadline }),
          stop: async () => false,
        };
        owner.pluginCalls.set(id, call);
        try {
          return await call.answer;
        } finally {
          if (owner.pluginCalls.get(id) === call) owner.pluginCalls.delete(id);
        }
      }
      if (method !== "data.status")
        return await this.#appleData.request(method, request.data.params, { deadline });
      const [grants, plugins] = await Promise.all([
        this.#appleData.readinessDataGrants({ deadline }),
        owner.reportPlugins ? this.#appleData.servesPlugins?.() : false,
      ]);
      return { grants, ...(plugins ? { pluginsMcp: 1 } : {}) };
    };
    const outcome = await this.#within(work(), deadline);
    if (outcome.kind === "answer") {
      const missing =
        request.data.method === "plugins.mcp"
          ? pluginCallMissingGrant(request.data.params, outcome.value)
          : null;
      if (missing) this.#onDataPermissionRequired?.(missing);
      answer(outcome.value);
      return;
    }
    const code = outcome.kind === "late" ? "late" : asFailure(outcome.error).code;
    this.#log("desktop.computer-use.bridge-request-failed", { code, method });
    this.#refuseWith(refuse, method, params, outcome);
  }

  #refuseWith(
    refuse: (code: ComputerUseErrorCode, message: string) => void,
    method: string,
    params: unknown,
    outcome: Exclude<Outcome<unknown>, { readonly kind: "answer" }>,
  ): void {
    if (outcome.kind === "late") {
      if (!computerUseRequestMayHaveEffect(method, params)) {
        refuse("failed", lateSentence);
        return;
      }
      refuse("outcome-unknown", method === "session.act" ? lateActSentence : lateWriteSentence);
      return;
    }
    const failure = asFailure(outcome.error);
    refuse(failure.code, failure.message);
  }

  /**
   * One helper call, waited for no longer than its deadline and this hop's
   * grace. A call still running then is abandoned here, never cancelled: its
   * answer is dropped when it comes.
   */
  async #within<Value>(call: Promise<Value>, deadline: number): Promise<Outcome<Value>> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<Outcome<Value>>((resolvePromise) => {
      timer = setTimeout(
        () => resolvePromise({ kind: "late" }),
        Math.max(0, deadline - this.#now()) + this.#graceMs,
      );
      timer.unref();
    });
    try {
      return await Promise.race([
        call.then(
          (value): Outcome<Value> => ({ kind: "answer", value }),
          (error: unknown): Outcome<Value> => ({ error, kind: "refused" }),
        ),
        late,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  #reportedMacSession(state: MacSessionState): MacSessionState {
    const lockedUseAvailable =
      this.#lockedUse?.available?.() ?? this.#lockedUse?.console() !== undefined;
    return state === "locked" && lockedUseAvailable ? "locked-available" : state;
  }
}

function sessionDetail(request: { readonly method: string; readonly params: unknown }): {
  readonly threadTitle?: string | null;
  readonly app?: string;
} {
  const params = request.params as {
    readonly threadTitle?: unknown;
    readonly app?: { readonly identity?: { readonly displayName?: unknown } };
  };
  const app = params.app?.identity?.displayName;
  return {
    ...(request.method === "session.open" && typeof params.threadTitle === "string"
      ? { threadTitle: params.threadTitle.trim() || null }
      : {}),
    ...(typeof app === "string" ? { app } : {}),
  };
}

function sessionIdOf(params: unknown): ComputerUseSessionId | null {
  if (typeof params !== "object" || params === null) return null;
  const value = (params as { readonly sessionId?: unknown }).sessionId;
  const parsed = ComputerUseSessionIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function iphoneFailureDetail(code: string): {
  readonly code: ComputerUseErrorCode;
  readonly message: string;
} {
  switch (code) {
    case "no-session":
    case "stale-native-epoch":
      return { code: "no-session", message: "The iPhone connection changed; observe again." };
    case "phone-in-use":
    case "input-media-conflict":
    case "owned-by-another-deployment":
      return {
        code: "busy",
        message: "This iPhone is busy with another session or app on its Mac.",
      };
    case "phone-disconnected":
    case "candidate-gone":
    case "wifi-phone-not-found":
    case "tunnel-failed":
      return {
        code: "device-offline",
        message:
          "This iPhone could not be reached over USB or the same Wi-Fi network. Connect it to its Mac with a cable or join the same Wi-Fi, then try again.",
      };
    case "cancelled":
      return { code: "stopped-by-user", message: "The iPhone request was cancelled." };
    case "phone-locked":
      return {
        code: "permission-required",
        message:
          "This iPhone is locked. Use unlock(passcode) if the person supplied its passcode, or ask the person to unlock it physically and observe again.",
      };
    case "passcode-rejected":
      return {
        code: "permission-required",
        message:
          "The iPhone passcode was rejected. Do not guess or retry; ask the person for the correct passcode.",
      };
    case "screen-off":
    case "wake-on-phone-required":
      return {
        code: "failed",
        message:
          "This iPhone's screen is off. Wake it or ask the person to wake it, then observe again.",
      };
    case "deadline-exceeded":
    case "not-initialized":
    case "native-service-failed":
      return {
        code: "failed",
        message: `Could not reach this iPhone's screen service (${code}). Try again, or ask the person to check its cable or Wi-Fi connection.`,
      };
    case "trust-required":
    case "trust-pending":
    case "trust-denied":
    case "pairing-revoked":
    case "wifi-pairing-required":
    case "wifi-pairing-denied":
    case "wifi-pairing-failed":
      return {
        code: "permission-required",
        message:
          "This iPhone needs the person to unlock it and trust its Mac (or finish setup in Opensteer on the Mac).",
      };
    case "developer-mode-required":
    case "developer-mode-status-unknown":
      return {
        code: "permission-required",
        message:
          "Developer Mode is off on this iPhone. Ask the person to fix iPhone setup in Opensteer on its Mac.",
      };
    case "local-network-permission-required":
      return {
        code: "permission-required",
        message:
          "Opensteer needs Local Network permission on the Mac to reach this iPhone over Wi-Fi.",
      };
    case "developer-image-missing":
    case "developer-image-incompatible":
    case "developer-image-mount-failed":
    case "personalization-network-unavailable":
    case "personalization-rejected":
      return {
        code: "failed",
        message: `This iPhone needs Xcode developer support on its Mac (${code}). Ask the person to check iPhone setup in Opensteer on the Mac.`,
      };
    case "unsupported":
    case "unsupported-ios":
    case "qualification-required":
    case "wifi-transport-unsupported":
    case "display-configuration-unsupported":
      return {
        code: "unsupported",
        message: `This iPhone does not support this operation (${code}).`,
      };
    default:
      return { code: "failed", message: `iPhone: ${code}.` };
  }
}

const PermissionRequiredReplySchema = z.object({
  message: z.object({
    result: z.object({
      isError: z.literal(true),
      structuredContent: z.object({
        error: z.object({ code: z.literal("permission-required") }),
      }),
    }),
  }),
});
const PluginToolCallSchema = z.object({
  method: z.literal("tools/call"),
  params: z.object({ name: z.string() }),
});

/**
 * The app and access a plugin call needed and macOS does not allow yet. The
 * refusal is an ordinary tool result, so it is found by looking; which access
 * it was follows from the tool, whose effect the catalog names.
 */
function pluginCallMissingGrant(
  request: AppleDataPluginsMcpParams,
  reply: unknown,
): { readonly access: IntegrationAccess; readonly definitionId: ComputerUseDataAppId } | null {
  if (!PermissionRequiredReplySchema.safeParse(reply).success) return null;
  const app = ComputerUseDataAppIdSchema.safeParse(request.pluginId);
  const call = PluginToolCallSchema.safeParse(request.message);
  const definition = app.success ? getDeviceDefinition(app.data) : undefined;
  if (!app.success || !call.success || !definition) return null;
  const operation = parseComputerAppConfig(definition).operations.find(
    ({ name }) => name === call.data.params.name,
  );
  return {
    access: operation?.effect === "read" ? "read" : "read-write",
    definitionId: app.data,
  };
}

function asFailure(error: unknown): {
  readonly code: ComputerUseErrorCode;
  readonly message: string;
} {
  if (error instanceof IphoneServiceError) {
    if (error.effect !== "not-started")
      return {
        code: "outcome-unknown",
        message: `iPhone: ${error.code}.`,
      };
    return iphoneFailureDetail(error.code);
  }
  if (error instanceof ComputerUseHelperFailure) {
    return { code: error.code, message: error.message };
  }
  return { code: "failed", message: "Computer use failed on this Mac." };
}

function send(socket: WebSocket, frame: unknown): void {
  const encoded = JSON.stringify(frame);
  if (Buffer.byteLength(encoded, "utf8") > computerUseBridgeMaxFrameBytes) {
    // Refusing here is the honest answer: a frame this side cannot send is not
    // one the Runner can be told to read a truncated version of.
    socket.send(
      JSON.stringify({
        error: {
          code: "failed",
          message: "This Mac's answer was too large to send over the computer use bridge.",
        },
        id: (frame as { readonly id?: number }).id ?? 0,
        kind: "response",
      }),
    );
    return;
  }
  socket.send(encoded);
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function bearerToken(request: IncomingMessage): string | null {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
  const token = header.slice("Bearer ".length);
  return token.length > 0 && token.length <= 4_096 ? token : null;
}

function safeTokenEqual(left: string, right: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(left, "utf8").digest(),
    createHash("sha256").update(right, "utf8").digest(),
  );
}

function pathnameOf(request: IncomingMessage): string | null {
  try {
    return new URL(request.url ?? "", "http://computer-use.invalid").pathname;
  } catch {
    return null;
  }
}
