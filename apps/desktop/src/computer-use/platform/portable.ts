import {
  canonicalDesktopAppIdentity,
  desktopAppKey,
  type DesktopAppIdentity,
} from "@opensteer/integration-core/computer-app";
import {
  driverAppIdentity,
  driverRequiresInputSeat,
  driverStreamsOwnerViews,
  driverStreamsWindowVideo,
  legacyPermissionsFromRemedies,
  physicalInputSeatMaxLeaseMs,
  type ComputerUseBridgeDriver,
  type ComputerUseHelperEvent,
  type AppleDataBridgeMethod,
  type ComputerUseHelperMethod,
  type DisplayStreamId,
  type DriverEvent,
  type DriverHelloResult,
  type PermissionRemedy,
  type PhysicalInputSeatLease,
} from "@opensteer/protocol";
import type { Socket } from "node:net";
import {
  ComputerUseHelperFailure,
  type ComputerUseHelperRequestOptions,
  type ComputerUseMediaAttachment,
} from "../helper-client.js";
import { ComputerUseDriverClient, type DriverResult } from "./driver-client.js";
import { attachDriverMedia } from "./driver-media.js";
import type { PortableComputerUseSidecar, PortableComputerUseSidecarState } from "./sidecar.js";
import type { PortableComputerUseStrategy } from "./strategy.js";

export interface PortableComputerUseDriverOptions {
  readonly strategy: PortableComputerUseStrategy;
  readonly clientVersion: string;
  readonly connect?: (endpoint: string) => Socket;
  /** Opens the media endpoint; replaced in tests. */
  readonly connectMedia?: (endpoint: string) => Socket;
  readonly now?: () => number;
  /**
   * The driver this desktop launches when none is listening. Without one, a
   * driver started some other way is reached, and none is launched.
   */
  readonly sidecar?: PortableComputerUseSidecar;
  /** How long after a lost connection the driver is reached again; the last delay repeats. */
  readonly reconnectDelaysMs?: readonly number[];
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
}

/** Why computer use on this computer can or cannot reach its driver right now. */
export type PortableComputerUseDriverStatus =
  | { readonly state: "connected" }
  | { readonly state: "starting" }
  | { readonly state: "unavailable"; readonly reason: string }
  | { readonly state: "idle" };

const defaultReconnectDelaysMs = [250, 1_000, 2_000, 5_000, 10_000, 30_000] as const;
const defaultHandshakeMs = 30_000;
/** How often a just-launched driver is looked for until it listens. */
const listenPollMs = [50, 100, 200, 250, 500] as const;
const helperExitTimeoutMs = 1_000;
/** How long letting go of a refused act's seat may take. */
const seatReleaseTimeoutMs = 2_000;

interface RequestOptions {
  readonly deadline?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  /**
   * Read in the same turn as the frame that may have an effect is written; false (or a throw)
   * means it is never written. As `ComputerUseHelperRequestOptions.admitted`.
   */
  readonly admitted?: (() => boolean) | undefined;
  /**
   * Runs synchronously when the answer to the bridge method's own driver frame is read, before
   * the request settles. As `ComputerUseHelperRequestOptions.onWireSettled`.
   */
  readonly onWireSettled?: (() => void) | undefined;
}

/** Options for a preparatory driver request (a seat take, a seat release): no wire callbacks. */
function preparatory(options: RequestOptions): RequestOptions {
  return {
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}

/** What only a Mac has; a Windows or Linux computer refuses it in these words. */
const appleOnly = new Set<ComputerUseHelperMethod | AppleDataBridgeMethod>([
  "data.status",
  "data.request",
  "imessage.account",
  "imessage.poll",
  "imessage.send",
  "plugins.mcp",
  "plugins.cancel",
  "point.pick",
  "view.open",
  "view.renew",
  "view.close",
  "view.activate",
]);

function isAppleOnly(
  method: ComputerUseHelperMethod | AppleDataBridgeMethod,
): method is AppleDataBridgeMethod {
  return appleOnly.has(method);
}

/**
 * A Windows or Linux computer's driver, behind the same bridge a Mac's helper
 * is behind.
 *
 * The Runner speaks the bridge's protocol-11 method names; this adapter says
 * each in protocol 12: identities go tagged, observations come back with their
 * identity folded to the stored spelling, permissions come back as the two
 * legacy flags *and* as structured remedies (`description()`), and an act takes
 * the Physical Input Seat first when the driver acts through the shared
 * pointer, naming the one app the act is for. Nothing here promises background
 * input: a driver that reports `sharedDesktopInput` acts only while it holds
 * the seat, and yields it the moment the person touches their own mouse or
 * keyboard.
 */
export class PortableComputerUseDriver {
  readonly #client: ComputerUseDriverClient;
  readonly #strategy: PortableComputerUseStrategy;
  readonly #events = new Set<(event: ComputerUseHelperEvent) => void>();
  readonly #changes = new Set<() => void>();
  /** The Run each open session belongs to, which its seat names. */
  readonly #sessionRuns = new Map<string, string | null>();
  /** The stream each unused attachment token `display.start` answered belongs to. */
  readonly #attachments = new Map<string, DisplayStreamId>();
  readonly #options: PortableComputerUseDriverOptions;
  readonly #now: () => number;
  #description: ComputerUseBridgeDriver | undefined;
  /** Whether the connected driver's media pipe streams task-window video this app can relay. */
  #video = false;
  /** Whether the connected driver's media pipe streams owner-selected views (e.g., Wayland portal). */
  #ownerViewVideo = false;
  #videoProfile: 1 | undefined;
  #reconnectTimer: NodeJS.Timeout | undefined;
  #reconnectAttempt = 0;
  #unavailable: string | undefined;
  #closed = false;
  /** Permissions reads in flight, whose description changes wait for their answers. */
  #holdingChanges = 0;
  #changeHeld = false;
  #heldBefore: string | undefined;

  constructor(options: PortableComputerUseDriverOptions) {
    this.#options = options;
    this.#strategy = options.strategy;
    this.#now = options.now ?? Date.now;
    this.#client = new ComputerUseDriverClient({
      endpoint: options.strategy.endpoint,
      clientVersion: options.clientVersion,
      ...(options.connect ? { connect: options.connect } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
    this.#client.onEvent((event) => this.#receive(event));
    this.#client.onDisconnect(() => {
      // Only a driver that answered is reached again: one of another protocol never will be.
      const described = this.#description !== undefined;
      this.#description = undefined;
      this.#video = false;
      this.#ownerViewVideo = false;
      this.#videoProfile = undefined;
      this.#sessionRuns.clear();
      this.#attachments.clear();
      if (described) {
        if (this.#holdingChanges > 0) this.#changeHeld = true;
        else this.#announceChange();
        this.#scheduleReconnect();
      }
    });
    options.sidecar?.onStateChanged((state) => this.#sidecarChanged(state));
  }

  get strategy(): PortableComputerUseStrategy {
    return this.#strategy;
  }

  get connected(): boolean {
    return this.#client.connected;
  }

  /** The driver as a Runner reads it on `permissions.get`, once it has said hello. */
  description(): ComputerUseBridgeDriver | undefined {
    return this.#description;
  }

  /** Bridge events, in the protocol-11 shapes the Runner reads. */
  onEvent(listener: (event: ComputerUseHelperEvent) => void): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  /** The description changed: a session locked, a remedy was granted, the seat moved. */
  onChanged(listener: () => void): () => void {
    this.#changes.add(listener);
    return () => this.#changes.delete(listener);
  }

  onDisconnect(listener: () => void): () => void {
    return this.#client.onDisconnect(listener);
  }

  async handshake(deadline?: number): Promise<DriverHelloResult> {
    const fresh = !this.#client.connected || this.#description === undefined;
    const hello = await this.#reach(deadline ?? this.#now() + defaultHandshakeMs);
    // Only a new connection's hello describes the driver; after that, its events and
    // answers do, so a later request never resets a seat or a remedy it already reported.
    if (!fresh) return hello;
    // Clear any pending reconnect timer without resetting the backoff counter: backoff resets
    // only once a real permissions read succeeds so a driver that answers hello and drops on
    // permissions.get still backs off exponentially.
    this.#clearReconnectTimer();
    this.#unavailable = undefined;
    this.#video = driverStreamsWindowVideo(hello);
    this.#ownerViewVideo = driverStreamsOwnerViews(hello);
    this.#videoProfile = this.#video && hello.videoProfile === 1 ? 1 : undefined;
    this.#describe({
      capabilities: hello.capabilities,
      remedies: hello.remedies,
      session: hello.session,
      seat: hello.seat,
    });
    return hello;
  }

  /** Whether the driver can stream task-window video, and so whether it is offered at all. */
  get streamsWindowVideo(): boolean {
    return this.#video && this.#client.connected;
  }

  /** Whether the driver can stream owner-selected views (such as a Wayland portal stream). */
  get streamsOwnerViews(): boolean {
    return this.#ownerViewVideo && this.#client.connected;
  }

  /** The bitrate-capped video profile, when the driver streams video and agreed to it. */
  videoProfile(): 1 | undefined {
    return this.#client.connected ? this.#videoProfile : undefined;
  }

  /** Whether this computer reaches its driver now, and if not, why not in the person's words. */
  status(): PortableComputerUseDriverStatus {
    if (this.#client.connected) return { state: "connected" };
    if (this.#unavailable !== undefined) return { state: "unavailable", reason: this.#unavailable };
    const sidecar = this.#options.sidecar?.state;
    if (sidecar?.state === "starting" || sidecar?.state === "restarting")
      return { state: "starting" };
    return { state: "idle" };
  }

  /**
   * One window video stream from the driver's media pipe, by the token its
   * `display.start` answered, in the attachment shape the bridge relays.
   */
  async attachDisplay(
    token: string,
    onFrame: (frame: Buffer) => void,
    onLost: () => void,
    options: ComputerUseHelperRequestOptions = {},
  ): Promise<ComputerUseMediaAttachment> {
    const streamId = this.#attachments.get(token);
    // A token is used once, whether or not the attachment then works.
    this.#attachments.delete(token);
    if (streamId === undefined || !(this.streamsWindowVideo || this.streamsOwnerViews))
      throw new ComputerUseHelperFailure("no-session", "That window video is no longer available.");
    options.admitted?.();
    return await attachDriverMedia({
      endpoint: this.#strategy.mediaEndpoint,
      token,
      streamId,
      deadline: options.deadline ?? this.#now() + defaultHandshakeMs,
      now: this.#now,
      ...(this.#options.connectMedia ? { connect: this.#options.connectMedia } : {}),
      onRecord: onFrame,
      onLost: (reason) => {
        this.#options.log?.("desktop.computer-use.driver-media-ended", { reason });
        onLost();
      },
    });
  }

  /**
   * This app is quitting: a driver this app launched is asked to exit, then
   * ended if it does not; one somebody else runs is only disconnected from.
   */
  async close(): Promise<void> {
    this.#closed = true;
    this.#cancelReconnect();
    const sidecar = this.#options.sidecar;
    if (sidecar?.running && this.#client.connected) {
      await this.#client
        .request("helper.exit", {}, { deadline: this.#now() + helperExitTimeoutMs })
        .catch(() => undefined);
    }
    await this.#client.close();
    await sidecar?.stop();
  }

  /**
   * Reaches the driver: the one already listening, or — when nobody is and this
   * desktop has one to launch — the one it launches, looked for until it
   * listens or the deadline passes.
   */
  async #reach(deadline: number): Promise<DriverHelloResult> {
    if (this.#closed)
      throw new ComputerUseHelperFailure("failed", "Computer use is shutting down.");
    try {
      return await this.#client.handshake(deadline);
    } catch (error) {
      if (!this.#options.sidecar || !notListening(error)) throw error;
    }
    try {
      await this.#options.sidecar.ensureStarted();
    } catch (error) {
      if (error instanceof ComputerUseHelperFailure && error.code === "unsupported")
        this.#unavailable = error.message;
      throw error;
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#client.handshake(deadline);
      } catch (error) {
        const wait = listenPollMs[Math.min(attempt, listenPollMs.length - 1)]!;
        const sidecar = this.#options.sidecar.state;
        if (sidecar.state === "unavailable") {
          this.#unavailable = sidecar.reason;
          throw new ComputerUseHelperFailure("unsupported", sidecar.reason, { cause: error });
        }
        if (!notListening(error) || this.#closed || this.#now() + wait >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  #scheduleReconnect(): void {
    if (this.#closed || this.#reconnectTimer) return;
    const delays = this.#options.reconnectDelaysMs ?? defaultReconnectDelaysMs;
    const delay = delays[Math.min(this.#reconnectAttempt, delays.length - 1)]!;
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      if (this.#closed || this.#client.connected) return;
      void this.handshake(this.#now() + defaultHandshakeMs).then(
        () => {
          this.#options.log?.("desktop.computer-use.driver-reconnected");
        },
        () => this.#scheduleReconnect(),
      );
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
  }

  #cancelReconnect(): void {
    this.#clearReconnectTimer();
    this.#reconnectAttempt = 0;
  }

  #sidecarChanged(state: PortableComputerUseSidecarState): void {
    const before = this.#unavailable;
    if (state.state === "unavailable") this.#unavailable = state.reason;
    else if (state.state === "running") this.#unavailable = undefined;
    if (before !== this.#unavailable) for (const listener of this.#changes) listener();
  }

  /** One bridge request, said in protocol 12. */
  async request(
    method: ComputerUseHelperMethod | AppleDataBridgeMethod,
    params: unknown,
    options: RequestOptions = {},
  ): Promise<unknown> {
    if (isAppleOnly(method))
      throw new ComputerUseHelperFailure("unsupported", "This is only available on a Mac.");
    if (method !== "permissions.get" && method !== "permissions.request")
      return await this.#request(method, params, options);
    // A permissions read answers with the description itself — a first connection's hello
    // included. What it changes is announced only once that answer has gone out: told first, the
    // Runner that asked would set the answer aside as older than the change, and ask again.
    if (this.#holdingChanges === 0) {
      this.#heldBefore = this.#description ? stableJson(this.#description) : undefined;
    }
    this.#holdingChanges += 1;
    try {
      return await this.#request(method, params, options);
    } finally {
      this.#holdingChanges -= 1;
      if (this.#holdingChanges === 0) {
        const announce = this.#changeHeld;
        this.#changeHeld = false;
        const before = this.#heldBefore;
        this.#heldBefore = undefined;
        const after = this.#description ? stableJson(this.#description) : undefined;
        if (announce && after !== before) {
          // The bridge sends the answer in this same turn; the change follows it.
          setImmediate(() => this.#announceChange());
        }
      }
    }
  }

  async #request(
    method: ComputerUseHelperMethod,
    params: unknown,
    options: RequestOptions,
  ): Promise<unknown> {
    await this.handshake(options.deadline);
    // A preparatory request (the remedy read before a prompt, the seat around an act or a close)
    // carries neither wire callback: those belong to the frame of the bridge method itself.
    const prep = preparatory(options);
    switch (method) {
      case "permissions.get":
      case "permissions.request": {
        const result =
          method === "permissions.get"
            ? await this.#client.request("permissions.get", {}, options)
            : await this.#requestRemedy(params, options, prep);
        this.#reconnectAttempt = 0;
        this.#describe({ ...result, seat: this.#description?.seat ?? null });
        return {
          computerUseVersion: 2,
          permissions: legacyPermissionsFromRemedies(result.remedies),
        };
      }
      case "apps.installed": {
        const result = await this.#client.request("apps.installed", params, options);
        return {
          total: result.total,
          apps: result.apps.map(({ identity, ...app }) => ({
            ...app,
            identity: canonicalDesktopAppIdentity(identity),
          })),
        };
      }
      case "app.resolve": {
        const result = await this.#client.request("app.resolve", params, options);
        return {
          app: { ...result.app, identity: canonicalDesktopAppIdentity(result.app.identity) },
        };
      }
      case "session.open": {
        const open = params as { readonly sessionId: string; readonly runId?: string };
        const result = await this.#client.request("session.open", params, options);
        this.#sessionRuns.set(open.sessionId, open.runId ?? null);
        return result;
      }
      case "session.close": {
        const { sessionId } = params as { readonly sessionId: string };
        await this.#releaseSeatOf(sessionId, prep);
        this.#sessionRuns.delete(sessionId);
        return await this.#client.request("session.close", params, options);
      }
      case "session.windows":
      case "session.windowsExisting":
        return await this.#client.request("session.windows", tagSessionApp(params), options);
      case "session.bind":
        return await this.#client.request("session.bind", tagSessionApp(params), options);
      case "session.bindExisting":
        // Read-only window discovery binds only a window the app already has: v12 says it with
        // `noLaunch`, so the driver never launches an app nobody asked to open.
        return await this.#client.request(
          "session.bind",
          { ...(tagSessionApp(params) as object), noLaunch: true },
          options,
        );
      case "session.observe": {
        const result = await this.#client.request(
          "session.observe",
          tagSessionApp(params),
          options,
        );
        const { transform: _transform, app, ...observation } = result.observation;
        return { observation: { ...observation, app: canonicalDesktopAppIdentity(app) } };
      }
      case "session.act": {
        const tagged = tagSessionApp(params) as {
          readonly sessionId: string;
          readonly app: { readonly identity: DesktopAppIdentity };
        };
        // Nothing is acquired for a request the person has already stopped.
        if (options.admitted && !options.admitted())
          throw new ComputerUseHelperFailure(
            "stopped-by-user",
            "Agents were stopped on this computer from Opensteer.",
          );
        const seat = await this.#takeSeat(tagged.sessionId, tagged.app.identity, prep);
        // A refusal that performed nothing — an error frame, or a result naming its error with
        // no completed action (how a driver answers `stale-observation`) — is one the Host undoes
        // this act's seat take on: a lease taken for this act alone is let go too, before the
        // refusal is answered, so the next task's take reaches a free seat. Only an act that may
        // have happened (`outcome-unknown`) keeps its lease, as the Host keeps its take.
        let result: DriverResult<"session.act">;
        try {
          result = await this.#client.request(
            "session.act",
            seat ? { ...tagged, seatLeaseId: seat.leaseId } : tagged,
            options,
          );
        } catch (error) {
          if (seat?.acquired && definitelyRefused(error))
            await this.#releaseLease(seat.leaseId, tagged.sessionId, options.deadline);
          throw error;
        }
        if (seat?.acquired && refusedBeforeAnyAction(result))
          await this.#releaseLease(seat.leaseId, tagged.sessionId, options.deadline);
        return result;
      }
      case "window.resolve": {
        const result = await this.#client.request("window.resolve", tagApp(params), options);
        return { ...result, app: result.app ? canonicalDesktopAppIdentity(result.app) : null };
      }
      case "view.windows":
        return await this.#client.request("view.windows", tagApp(params), options);
      case "display.start": {
        const { streamId, sources } = params as {
          readonly streamId: DisplayStreamId;
          readonly sources?: readonly { readonly kind: string }[] | undefined;
        };
        const ownerViewOnly =
          Array.isArray(sources) &&
          sources.length > 0 &&
          sources.every((source) => source.kind === "owner-view");
        if (
          !(ownerViewOnly
            ? this.streamsOwnerViews || this.streamsWindowVideo
            : this.streamsWindowVideo)
        )
          throw new ComputerUseHelperFailure(
            "unsupported",
            "This computer's driver does not stream window video.",
          );
        const result = await this.#client.request("display.start", params, options);
        this.#attachments.set(result.attachmentToken, streamId);
        return result;
      }
      case "display.stop": {
        const { streamId } = params as { readonly streamId: DisplayStreamId };
        for (const [token, stream] of this.#attachments)
          if (stream === streamId) this.#attachments.delete(token);
        return await this.#client.request("display.stop", params, options);
      }
      case "display.resolve":
      case "display.demand":
      case "display.refresh":
      case "display.input":
      case "display.input-reset":
        return await this.#client.request(method, params, options);
      default:
        throw new ComputerUseHelperFailure(
          "unsupported",
          "This computer's driver does not offer that.",
        );
    }
  }

  async #requestRemedy(params: unknown, options: RequestOptions, prep: RequestOptions) {
    // The protocol-11 pane names a macOS grant; a Windows or Linux driver is asked for the
    // remedy it can raise a prompt for that unblocks the same part of the work — seeing for
    // `screen-recording` (a Wayland portal's screen sharing), operating for `accessibility`
    // (its remote control) — else the first it can, and otherwise only re-read.
    const current = await this.#client.request("permissions.get", {}, prep);
    const pane =
      typeof params === "object" && params !== null && "pane" in params ? params.pane : undefined;
    const blocks: readonly PermissionRemedy["blocks"][number][] =
      pane === "screen-recording" ? ["capture"] : pane === "accessibility" ? ["input", "tree"] : [];
    const requestable =
      blocks.length > 0
        ? current.remedies.find(
            (remedy) => remedy.requestable && remedy.blocks.some((part) => blocks.includes(part)),
          )
        : current.remedies.find((remedy) => remedy.requestable);
    if (!requestable) {
      // The read is the answer: its frame settled the request on the wire.
      options.onWireSettled?.();
      return current;
    }
    return await this.#client.request("permissions.request", { remedy: requestable.code }, options);
  }

  /**
   * The seat this act rides on, or null for a driver that does not need one; `acquired` says
   * whether this act took it (fresh, or moved from another app) rather than reusing a lease the
   * session already held for this same app.
   *
   * The consent is exactly one app: the app this act's approval names. A seat
   * held for another app is re-taken for this one rather than widened, and a
   * seat another holder has is the driver's refusal (`busy`), not a wait.
   */
  async #takeSeat(
    sessionId: string,
    identity: DesktopAppIdentity,
    options: RequestOptions,
  ): Promise<{ readonly leaseId: string; readonly acquired: boolean } | null> {
    const description = this.#description;
    if (!description || !driverRequiresInputSeat(description.capabilities)) return null;
    const appKey = desktopAppKey(identity);
    const seat = description.seat;
    if (
      seat?.state === "held" &&
      seat.holder?.sessionId === sessionId &&
      seat.consent?.appKey === appKey &&
      seat.leaseId &&
      Date.parse(seat.consent?.expiresAt ?? "") > this.#now()
    )
      return { leaseId: seat.leaseId, acquired: false };
    // A seat this same holder holds for another app is re-taken for this one: the driver
    // replaces a holder's lease atomically (app A, then app B, in one task), and still refuses a
    // seat another holder has (`busy`). Nothing is released first, so no other task can slip in.
    const result = await this.#client.request(
      "seat.acquire",
      {
        sessionId,
        runId: this.#sessionRuns.get(sessionId) ?? null,
        consent: { scope: "app", appKey },
        ttlMs: physicalInputSeatMaxLeaseMs,
      },
      options,
    );
    this.#setSeat(result.seat);
    if (
      result.seat.state !== "held" ||
      !result.seat.leaseId ||
      result.seat.holder?.sessionId !== sessionId ||
      result.seat.consent?.appKey !== appKey
    )
      throw new ComputerUseHelperFailure(
        "busy",
        "Another task is using the pointer and keyboard on this computer. Nothing was performed.",
      );
    return { leaseId: result.seat.leaseId, acquired: true };
  }

  /**
   * Lets go of the one lease an act took, best-effort: only while it is still the seat this
   * session holds, so a later take or the driver's own release is never undone. A release that
   * cannot be sent changes nothing here; the driver ends a holder's seat with its session.
   */
  async #releaseLease(leaseId: string, sessionId: string, deadline?: number): Promise<void> {
    const seat = this.#description?.seat;
    if (seat?.state !== "held" || seat.leaseId !== leaseId || seat.holder?.sessionId !== sessionId)
      return;
    try {
      const result = await this.#client.request(
        "seat.release",
        { leaseId },
        // Its own short budget: the act's may be spent, and the release must not be skipped.
        { deadline: Math.max(deadline ?? 0, this.#now() + seatReleaseTimeoutMs) },
      );
      this.#setSeat(result.seat);
    } catch {
      // Unsent or unanswered: the driver still ends this seat with its session.
    }
  }

  async #releaseSeatOf(sessionId: string, options: RequestOptions): Promise<void> {
    const seat = this.#description?.seat;
    if (seat?.state !== "held" || seat.holder?.sessionId !== sessionId || !seat.leaseId) return;
    try {
      const result = await this.#client.request("seat.release", { leaseId: seat.leaseId }, options);
      this.#setSeat(result.seat);
    } catch {
      // The driver ends a holder's seat with its session either way.
    }
  }

  #receive(event: DriverEvent): void {
    switch (event.event) {
      case "desktop.session":
        if (this.#description)
          this.#describe({ ...this.#description, session: event.params.session });
        return;
      case "permissions.changed":
        if (this.#description)
          this.#describe({ ...this.#description, remedies: event.params.remedies });
        return;
      case "seat.changed":
        this.#setSeat(event.params.seat);
        return;
      case "session.stopped": {
        const { sessionId, reason } = event.params;
        // The driver ended it: its Run is no longer this session's, and a seat it held is gone.
        this.#sessionRuns.delete(sessionId);
        const seat = this.#description?.seat;
        if (seat?.state === "held" && seat.holder?.sessionId === sessionId)
          this.#setSeat({
            leaseId: null,
            graphicalSessionId: seat.graphicalSessionId,
            state: "free",
            holder: null,
            consent: null,
            since: new Date(this.#now()).toISOString(),
            reason: "holder-ended",
          });
        this.#emit({
          event: "session.stopped",
          params: {
            sessionId,
            // The person taking their pointer back is the person stopping the task there. An app
            // that quit, or a session the driver expired idle, retires cleanly: the Run is not
            // stopped and may open a new session.
            reason: reason === "user" || reason === "seat-lost" ? "user" : "app-quit",
          },
        } as ComputerUseHelperEvent);
        return;
      }
      default:
        this.#emit(event as ComputerUseHelperEvent);
    }
  }

  #emit(event: ComputerUseHelperEvent): void {
    for (const listener of this.#events) listener(event);
  }

  #setSeat(seat: PhysicalInputSeatLease): void {
    if (this.#description) this.#describe({ ...this.#description, seat });
  }

  /**
   * Adopts a description and tells listeners — each bridge, which then sends its Runner
   * `grants.changed` — only when it says something new. A re-read that answers what was
   * already described (every `permissions.get` a Runner's readiness probe makes) is not a
   * change: announcing it would make that Runner discard the very answer it asked for and
   * probe again, forever. A change a permissions read finds waits for that read's answer.
   */
  #describe(input: {
    readonly capabilities: ComputerUseBridgeDriver["capabilities"];
    readonly remedies: readonly PermissionRemedy[];
    readonly session: ComputerUseBridgeDriver["session"];
    readonly seat: PhysicalInputSeatLease | null;
  }): void {
    const next: ComputerUseBridgeDriver = {
      protocolVersion: 12,
      // Live task-window video requires both the driver's own task-window capture capability
      // and an H.264 media pipe this app can relay. Never elevate a Wayland portal's
      // owner-views-only media pipe into task-window video.
      capabilities: {
        ...input.capabilities,
        capture: {
          ...input.capabilities.capture,
          video:
            this.#video &&
            input.capabilities.capture.video &&
            input.capabilities.capture.scopes.includes("window"),
        },
      },
      remedies: [...input.remedies],
      session: input.session,
      seat: input.seat,
    };
    if (this.#description && stableJson(this.#description) === stableJson(next)) return;
    this.#description = next;
    if (this.#holdingChanges > 0) this.#changeHeld = true;
    else this.#announceChange();
  }

  #announceChange(): void {
    for (const listener of this.#changes) listener();
  }
}

/** A value's JSON with every object's keys in one order, so equal descriptions compare equal. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, field: unknown) =>
    typeof field === "object" && field !== null && !Array.isArray(field)
      ? Object.fromEntries(
          Object.entries(field as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0,
          ),
        )
      : field,
  );
}

/** The driver is not listening: nothing answered on its endpoint. */
function notListening(error: unknown): boolean {
  return error instanceof ComputerUseHelperFailure && error.code === "unsupported";
}

/** A refusal that says the request performed nothing: every coded failure but `outcome-unknown`. */
function definitelyRefused(error: unknown): boolean {
  return error instanceof ComputerUseHelperFailure && error.code !== "outcome-unknown";
}

/** An act answer that names its refusal and completed nothing: nothing reached the app. */
function refusedBeforeAnyAction(result: {
  readonly error: { readonly code: string } | null;
  readonly performed: readonly unknown[];
}): boolean {
  return (
    result.error !== null &&
    result.error.code !== "outcome-unknown" &&
    result.performed.length === 0
  );
}

/** A session call's app, with its identity in the tagged v12 spelling. */
function tagSessionApp(params: unknown): unknown {
  if (typeof params !== "object" || params === null || !("app" in params)) return params;
  const { app } = params as { readonly app: { readonly identity: DesktopAppIdentity } };
  return { ...params, app: { ...app, identity: driverAppIdentity(app.identity) } };
}

/** A call naming an app directly, with that app in the tagged v12 spelling. */
function tagApp(params: unknown): unknown {
  if (typeof params !== "object" || params === null || !("app" in params)) return params;
  const { app } = params as { readonly app: DesktopAppIdentity };
  return { ...params, app: driverAppIdentity(app) };
}
