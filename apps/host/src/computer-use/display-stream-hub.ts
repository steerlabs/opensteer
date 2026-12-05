import { sameDeviceDriver } from "./device-drivers.js";
import type { DeviceDriverIdentity } from "@opensteer/core";
import { routeTarget, type ComputerTargetId } from "../computer-apps/computer-app-hub.js";
import { type DeviceDisplayAuthorization, type DeviceDriverRoute } from "./device-drivers.js";
import { DisplayLinkRate, macLinkRate } from "./display-link-rate.js";
import { DisplayViewerBitrate } from "./display-viewer-bitrate.js";
import { randomUUID } from "node:crypto";
import {
  OpensteerError,
  type DeviceId,
  type RunnerId,
  DeviceIdSchema,
  type UserId,
} from "@opensteer/core";
import {
  displayFirstFrameTimeoutMs,
  displayInputPatienceMs,
  macOwnerInputViewerReplyMs,
  macDisplayMaxWindows,
  macDisplayMaxWarmWindows,
  macDisplayWarmMs,
  macDisplayProfileHysteresisMs,
  type MacWindowTarget,
  sameRunnerAuxiliaryFence,
  displaySourceKey,
  type DisplayProducerSource,
  type ComputerViewId,
  displayViewerCloseCodes,
  decodeDisplayMediaFrame,
  encodeDisplayViewerFrame,
  DisplayStreamIdSchema,
  displayDefaultMaxFps,
  displayDefaultMaxLongSide,
  displayDemandGraceMs,
  displayRefreshCoalescingMs,
  displaySlowViewerCloseMs,
  displayViewerCreditBytes,
  displayViewerCreditFrames,
  displayViewerWindowFrames,
  type ComputerUseSessionId,
  type DisplayDataTicketClaims,
  type DisplayViewerClientMessage,
  type DisplayViewerState,
  trackHeldDisplayInput,
  type DisplayInputEvent,
  type DisplayInputResult,
  type DisplayClipboard,
  type DisplayEditing,
  type DisplayStreamId,
  type DisplayStreamReason,
  type HostIntegrationsOperation,
  type IntegrationsModuleEvent,
  type RunnerAuxiliaryFrameFence,
} from "@opensteer/protocol";
import type { RunnerStreamLossReason } from "@opensteer/orchestration";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import type { WebSocket } from "ws";
import type { RunnerAuthenticator } from "../agents/runner-authenticator.js";
import type { ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import { installWebSocketLiveness } from "../server/websocket-liveness.js";
import type { ComputerViewService } from "./computer-view-service.js";
import type { ComputerUseService } from "./computer-use-service.js";

// Host-only retention bound: viewers and phones need no cache-size negotiation.
const displayGopCacheBytes = 4 * 1_024 * 1_024;
// Refresh by delta bytes; an unavoidable large IDR must not defeat the bound.
// Leave room for post-motion refinement before forcing another IDR.
const displayGopRefreshBytes = 256 * 1_024;
// Two ten-second GOPs at 30 fps bound metadata and replay work for tiny frames.
const displayGopCacheFrames = 600;
// Eight tabs cover ordinary watching while bounding per-session fan-out work.
const displayMaxViewers = 8;
// Credit is decoder feedback, not proof that the network drained its writes.
const displaySocketBufferedBytes = 8 * 1_024 * 1_024;
const displayReplayBudgetMs = 500;
/**
 * A Mac window makes keys only on demand, so its cache can hold a long chain.
 * Before a viewer's link is measured, replay only what a slow link takes quickly;
 * a phone's own refresh threshold already bounds its chain.
 */
const macUnmeasuredReplayBytes = 512 * 1_024;
const displayKeyframeRetryMs = 1_500;
const displayResumeTimeoutMs = 2_000;
/** How often a Mac viewer's path is re-measured while it sits empty. */
const displayRoundTripPingMs = 2_000;
/** How long after a viewer's input it still counts as driving the window. */
const macDrivingMs = 30_000;

/**
 * The long side a Mac budget keeps legible at ten frames a second, matching the
 * helper's cadence floor (MacVideoRate.cadenceBitsPerPixel). Below it the
 * encoder cannot meet its budget at full size, and the queue it builds costs
 * far more than the pixels.
 */
function macLegibleLongSide(
  bitrate: number | null,
  { width, height }: { width: number; height: number },
): number {
  if (bitrate === null) return Infinity;
  const aspect = width > 0 && height > 0 ? Math.max(width, height) / Math.min(width, height) : 1.5;
  const pixels = bitrate / (0.05 * 10);
  return Math.max(320, Math.floor(Math.sqrt(pixels * aspect) / 16) * 16);
}
/** The original Mac budget, kept while a viewer that cannot report its link watches. */
const macUnmeasuredViewerBitrate = 2_500_000;
const displayDeliveryEstimateLifetimeMs = 5_000;
const displayCongestionRefreshMs = 2_000;

interface CachedFrame {
  readonly sequence: number;
  readonly bytes: Uint8Array;
}

type PhoneEvent = Extract<
  IntegrationsModuleEvent,
  {
    type:
      | "runner.integrations.display.power-result"
      | "runner.integrations.display.input-result"
      | "runner.integrations.display.editing"
      | "runner.integrations.display.clipboard"
      | "runner.integrations.mac-owner.event"
      | "runner.integrations.display.state"
      | "runner.integrations.display.source-ended"
      | "runner.integrations.display.source-changed";
  }
>;
interface Viewer {
  readonly displayWindow: boolean;
  readonly bitrate: DisplayViewerBitrate;
  /** A Mac viewer's measured link; phones keep their own controller. */
  readonly link: DisplayLinkRate | null;
  /** The payload and send time of this viewer's outstanding round-trip ping. */
  ping: { readonly payload: string; readonly at: number } | null;
  pingedAt: number;
  /** When this viewer last sent accepted input; the driver sets a Mac budget. */
  inputAt: number;
  readonly ackDelays: { readonly at: number; readonly delay: number }[];
  readonly sharedInput: boolean;
  readonly phoneOwnerControl: boolean;
  authorized: boolean;
  inputSequence: number;
  checkedAt: number;
  checking: boolean;
  readonly editing: boolean;
  readonly displayCut: boolean;
  readonly inputCounters: {
    operations: Record<string, number>;
    refusals: Record<string, number>;
    clipboard: Record<string, number>;
    contextUpdates: number;
  };
  readonly source: DisplayProducerSource;
  readonly actor: UserId;
  readonly socket: WebSocket;
  readonly outstanding: Map<number, { readonly bytes: number; readonly sentAt: number }>;
  // Sent before a decoder reset; their acks must not credit repeated sequences.
  readonly discarded: number[];
  maxLongSide: number;
  bytes: number;
  keyframeAt: number;
  keyframePending: boolean;
  waiting: boolean;
  replayIndex: number | null;
  replayThrough: number | null;
  slowSince: number | null;
  recoverySample: { readonly bytes: number; readonly sentAt: number } | null;
  deliveryEstimate: { readonly bytesPerMs: number; readonly measuredAt: number } | null;
  removalTrigger?: string;
}
interface PendingInput {
  readonly viewer: Viewer;
  readonly sequence: number;
  readonly geometry: number;
  readonly inputDeadline?: number;
  result: boolean;
  copy: boolean;
  readonly cut: boolean;
}
interface Stream {
  readonly phonePower?: 1;
  readonly displayProfile?: 1;
  maxBitrate: number | null;
  bitrateAt: number;
  readonly sharedInput?: 1;
  readonly phoneOwnerControl?: 1;
  readonly pendingPower: Map<number, { viewer: Viewer; sequence: number }>;
  holder: Viewer | null;
  /** Releases overflowed even their reserved room: this stream takes no more input. */
  inputClosed?: boolean;
  /** The person-lane sequence of the holder's latest batch. */
  holderSequence: number;
  readonly held: Set<string>;
  inputSequence: number;
  readonly pending: Map<number, PendingInput>;
  readonly editingVersion?: 1;
  readonly displayCut?: 1;
  readonly authorities: Map<string, { source: DisplayProducerSource; actor: UserId }>;
  maxLongSide: number;
  profileAt: number | null;
  readonly key: string;
  readonly target: MacWindowTarget | undefined;
  readonly firstFrameDeadline: number;
  firstKey: boolean;
  revision: number;
  demandKey: string;
  readonly deviceId: ComputerTargetId;
  readonly route?: DeviceDriverRoute | undefined;
  readonly streamId: DisplayStreamId;
  readonly fence: RunnerAuxiliaryFrameFence & { readonly module: "integrations" };
  readonly nonce: string;
  readonly expiresAt: number;
  readonly viewers: Set<Viewer>;
  state: DisplayViewerState;
  data: WebSocket | null;
  claimed: boolean;
  sequence: number;
  generation: number;
  mediaGeneration: number;
  /**
   * The newest generation the phone declared protected or ended. The phone ends
   * a generation whenever it closes publication and resumes only in a new one,
   * so media of this generation or older is never published, while a newer
   * generation is capture after the lift and needs no announcement first.
   */
  withheldThrough: number;
  cache: CachedFrame[];
  cacheBytes: number;
  refreshAt: number;
  refreshPendingAt: number | null;
  resumeDeadline: number | null;
  stopAt: number | null;
}
export interface DisplayStreamHubOptions {
  readonly authenticator: Pick<
    RunnerAuthenticator,
    "issueDisplayDataTicket" | "verifyDisplayDataTicket"
  >;
  readonly computerApps: Pick<ComputerAppHub, "displayStream" | "sendDisplay" | "resolveDisplay">;
  readonly computerUse: Pick<ComputerUseService, "noteOwnerActivity" | "isDisplaySessionLive"> & {
    authorizeDisplay(
      sessionId: ComputerUseSessionId,
      actor: UserId,
      appKey?: string,
    ): Promise<DeviceDisplayAuthorization | RunnerId>;
  };
  readonly computerViews: Pick<ComputerViewService, "isDisplayLive" | "endDisplaySource"> & {
    authorizeDisplay(
      source: Extract<DisplayProducerSource, { kind: "owner-view" }>,
      actor: UserId,
    ): Promise<DeviceDisplayAuthorization | RunnerId>;
    authorizeInput?(
      source: Extract<DisplayProducerSource, { kind: "owner-view" }>,
      actor: UserId,
    ): Promise<DeviceDisplayAuthorization | RunnerId>;
  };
  readonly onState?: (
    runnerId: ComputerTargetId,
    streamId: DisplayStreamId,
    state: DisplayViewerState,
  ) => void;
  readonly log?: (event: string, details: Readonly<Record<string, unknown>>) => void;
  readonly now?: () => number;
}

/** One projection per authenticated phone/display; authorities spend decoder credit independently. */
function releasesHeldInput(event: DisplayInputEvent): boolean {
  return event.kind === "pointer" || event.kind === "mouse"
    ? event.phase === "up" || event.phase === "cancel"
    : event.kind === "key" && event.action === "up";
}
/**
 * A stream holds at most this many unanswered batches. A batch of releases only has room beyond
 * it, so a press is never stranded by a full lane, and that room is itself bounded: a person
 * holds at most a few modifiers, keys and buttons at once.
 */
const displayInputLane = 128;
const displayReleaseRoom = 32;

export class DisplayStreamHub {
  readonly #options: DisplayStreamHubOptions;
  readonly #streams = new Map<DisplayStreamId, Stream>();
  readonly #byTarget = new Map<string, Stream>();
  readonly #resolving = new Map<string, Promise<MacWindowTarget>>();
  readonly #now: () => number;
  #timer: NodeJS.Timeout | undefined;
  #closed = false;
  readonly #inputRevisions = new Map<ComputerTargetId, number>();
  constructor(options: DisplayStreamHubOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  hasStreamForDevice(deviceId: DeviceId): boolean {
    for (const stream of this.#streams.values()) if (stream.deviceId === deviceId) return true;
    return false;
  }

  async authorize(
    source: DisplayProducerSource,
    actor: UserId,
  ): Promise<DeviceDisplayAuthorization> {
    if (this.#closed) throw new OpensteerError({ code: "forbidden", message: "Host stopping" });
    const runnerId =
      source.kind === "task-session"
        ? await this.#options.computerUse.authorizeDisplay(source.sessionId, actor, source.appKey)
        : await this.#options.computerViews.authorizeDisplay(source, actor);
    // Authorization can outlive shutdown; it must not recreate demand afterward.
    if (this.#closed) throw new OpensteerError({ code: "forbidden", message: "Host stopping" });
    return typeof runnerId === "string" ? { deviceId: DeviceIdSchema.parse(runnerId) } : runnerId;
  }

  async attachViewer(
    source: DisplayProducerSource,
    actor: UserId,
    socket: WebSocket,
    options: {
      readonly editing?: boolean;
      readonly displayCut?: boolean;
      readonly sharedInput?: boolean;
      readonly phoneOwnerControl?: boolean;
      readonly displayWindow?: boolean;
    } = {},
  ): Promise<{
    handle: (message: DisplayViewerClientMessage, receivedAt?: number) => void;
    close: (trigger?: string, code?: number) => void;
  }> {
    const deadline = this.#now() + displayFirstFrameTimeoutMs;
    const authorization = await this.authorize(source, actor);
    const runnerId = authorization.deviceId;
    if (socket.readyState !== socket.OPEN)
      return { handle: () => undefined, close: () => undefined };
    const live = this.#options.computerApps.displayStream(runnerId);
    if (!live) {
      socket.close(displayViewerCloseCodes.tryAgain, "Display stream unavailable");
      return { handle: () => undefined, close: () => undefined };
    }
    if (live === "unsupported" || !sameDisplayRoute(live.route, authorization.route)) {
      this.#json(socket, {
        type: "display.state",
        state: "unsupported",
        generation: 0,
        width: 0,
        height: 0,
      });
      socket.close(displayViewerCloseCodes.ended, "Display unsupported");
      return { handle: () => undefined, close: () => undefined };
    }
    let target: MacWindowTarget | undefined;
    if (live.mac) {
      const resolvingKey = `${JSON.stringify(live.fence)}:${displaySourceKey(source)}`;
      let resolution = this.#resolving.get(resolvingKey);
      if (!resolution) {
        resolution = this.#options.computerApps.resolveDisplay(
          runnerId,
          source,
          Math.max(1, deadline - this.#now()),
        );
        this.#resolving.set(resolvingKey, resolution);
        void resolution
          .finally(() => {
            if (this.#resolving.get(resolvingKey) === resolution)
              this.#resolving.delete(resolvingKey);
          })
          .catch(() => undefined);
      }
      try {
        target = await resolution;
      } catch {
        const reason = this.#now() >= deadline ? "capture-timeout" : "target-unavailable";
        this.#json(socket, {
          type: "display.state",
          state: "failed",
          reason,
          generation: 0,
          width: 0,
          height: 0,
        });
        if (source.kind === "owner-view")
          this.#options.computerViews.endDisplaySource(source, runnerId, reason);
        socket.close(displayViewerCloseCodes.ended, "Window capture failed");
        return { handle: () => undefined, close: () => undefined };
      }
    }
    if (socket.readyState !== socket.OPEN || !this.#sourceLive(source, actor, runnerId))
      return { handle: () => undefined, close: () => undefined };
    let authorized = !target && source.kind === "task-session";
    const inputRevision = this.#inputRevisions.get(runnerId);
    if (
      source.kind === "owner-view" &&
      (target?.editingVersion === 1 || live.phoneOwnerControl === 1)
    ) {
      try {
        authorized = authorizationMatches(
          await this.#options.computerViews.authorizeInput?.(source, actor),
          runnerId,
          authorization.route,
        );
      } catch {
        authorized = false;
      }
    }
    if (inputRevision !== this.#inputRevisions.get(runnerId)) authorized = false;
    if (this.#closed) throw new OpensteerError({ code: "forbidden", message: "Host stopping" });
    const current = this.#options.computerApps.displayStream(runnerId);
    if (
      !current ||
      current === "unsupported" ||
      !sameRunnerAuxiliaryFence(current.fence, live.fence) ||
      !sameDisplayRoute(current.route, live.route)
    ) {
      socket.close(displayViewerCloseCodes.ended, "Window fence ended");
      return { handle: () => undefined, close: () => undefined };
    }
    const key = `${runnerId}:${live.route?.generation ?? "self"}:${JSON.stringify(live.fence)}:${target?.bindingId ?? "main"}`;
    let stream = this.#byTarget.get(key);
    if (stream && !this.#current(stream)) {
      this.#endUnavailable(stream, "Display stream ended");
      stream = undefined;
    }
    if (!this.#sourceLive(source, actor, runnerId)) {
      socket.close(displayViewerCloseCodes.ended, "Display authority ended");
      return { handle: () => undefined, close: () => undefined };
    }
    let machineStreams = [...this.#streams.values()].filter((entry) => entry.deviceId === runnerId);
    if (
      !stream &&
      target &&
      machineStreams.filter((entry) => entry.target).length >= macDisplayMaxWindows
    ) {
      const warm = machineStreams
        .filter((entry) => entry.target && entry.stopAt !== null)
        .sort((a, b) => a.stopAt! - b.stopAt!)[0];
      if (warm) {
        this.#end(warm, displayViewerCloseCodes.ended, "Warm capacity eviction");
        machineStreams = machineStreams.filter((entry) => entry !== warm);
      }
    }
    if (
      machineStreams.reduce((count, entry) => count + entry.viewers.size, 0) >= displayMaxViewers ||
      (!stream &&
        target &&
        machineStreams.filter((entry) => entry.target).length >= macDisplayMaxWindows)
    ) {
      if (target) {
        this.#json(socket, {
          type: "display.state",
          state: "failed",
          reason: "capacity",
          generation: 0,
          width: 0,
          height: 0,
        });
        this.#options.log?.("computer.display.lifecycle", {
          transition: "failed",
          reason: "capacity",
          machineId: runnerId,
          ...source,
        });
        if (source.kind === "owner-view")
          this.#options.computerViews.endDisplaySource(source, runnerId, "capacity");
      }
      socket.close(
        target ? displayViewerCloseCodes.ended : displayViewerCloseCodes.tryAgain,
        "Too many display viewers",
      );
      return { handle: () => undefined, close: () => undefined };
    }
    const joining = stream !== undefined;
    let start: HostIntegrationsOperation | null = null;
    if (!stream) {
      const streamId = DisplayStreamIdSchema.parse(`dsp_${randomUUID()}`);
      const issued = this.#options.authenticator.issueDisplayDataTicket({
        fence: live.fence,
        display: "main",
        ...(target ? { target } : {}),
        streamId,
      });
      stream = {
        ...(live.displayProfile === 1 ? { displayProfile: 1 as const } : {}),
        maxBitrate: live.displayProfile === 1 && target ? macLinkRate.initialBitrate : null,
        bitrateAt: -Infinity,
        ...(live.sharedInput === 1 && !target ? { sharedInput: 1 as const } : {}),
        ...(live.editingVersion === 1 ? { editingVersion: 1 as const } : {}),
        ...(live.displayCut === 1 && !target ? { displayCut: 1 as const } : {}),
        ...(live.phonePower === 1 ? { phonePower: 1 as const } : {}),
        ...(live.phoneOwnerControl === 1 && !target ? { phoneOwnerControl: 1 as const } : {}),
        pendingPower: new Map(),
        authorities: new Map(),
        maxLongSide: displayDefaultMaxLongSide,
        profileAt: null,
        key,
        target,
        firstFrameDeadline: deadline,
        firstKey: false,
        revision: 0,
        demandKey: "",
        deviceId: runnerId,
        route: live.route,
        streamId,
        fence: live.fence,
        nonce: issued.claims.nonce,
        expiresAt: Date.parse(issued.claims.expiresAt),
        viewers: new Set(),
        state: { type: "display.state", state: "starting", generation: 0, width: 0, height: 0 },
        data: null,
        claimed: false,
        sequence: -1,
        generation: 0,
        mediaGeneration: 0,
        withheldThrough: 0,
        cache: [],
        cacheBytes: 0,
        refreshAt: -Infinity,
        refreshPendingAt: null,
        resumeDeadline: null,
        stopAt: null,
        holder: null,
        holderSequence: -1,
        held: new Set(),
        inputSequence: 0,
        pending: new Map(),
      };
      this.#streams.set(streamId, stream);
      if (!this.#timer) {
        this.#timer = setInterval(() => this.sweep(), 100);
        this.#timer.unref();
      }
      this.#byTarget.set(key, stream);
      this.#options.onState?.(runnerId, streamId, stream.state);
      start = {
        ...stream.fence,
        ...routeTarget(stream.route),
        type: "host.integrations.display.start",
        // An unmeasured Mac viewer starts moderate so a cellular link is not flooded first.
        ...(live.displayProfile === 1
          ? { displayProfile: 1 as const, maxBitrate: target ? macLinkRate.initialBitrate : null }
          : {}),
        ...(live.sharedInput === 1 && !target ? { sharedInput: 1 as const } : {}),
        ...(live.editingVersion === 1 ? { editingVersion: 1 as const } : {}),
        ...(live.displayCut === 1 && !target ? { displayCut: 1 as const } : {}),
        ...(target
          ? {
              target,
              timeoutMs: Math.max(
                1,
                Math.min(displayFirstFrameTimeoutMs, Math.floor(deadline - this.#now())),
              ),
            }
          : {}),
        display: "main",
        revision: 0,
        sources: [source],
        streamId,
        dataTicket: issued.ticket,
        maxLongSide: displayDefaultMaxLongSide,
        maxFps: target && live.displayProfile === 1 ? 60 : displayDefaultMaxFps,
      };
    }
    const attached = stream;
    attached.stopAt = null;
    if (
      this.#streams.get(attached.streamId) !== attached ||
      socket.readyState !== socket.OPEN ||
      !this.#sourceLive(source, actor, runnerId)
    ) {
      socket.close(displayViewerCloseCodes.ended, "Display authority ended");
      return { handle: () => undefined, close: () => undefined };
    }
    const viewer: Viewer = {
      phoneOwnerControl: options.phoneOwnerControl === true,
      displayWindow: options.displayWindow === true,
      ackDelays: [],
      bitrate: new DisplayViewerBitrate(),
      link:
        attached.target && attached.displayProfile === 1 && options.displayWindow === true
          ? new DisplayLinkRate(macLinkRate)
          : null,
      sharedInput: options.sharedInput === true,
      authorized,
      inputSequence: -1,
      checkedAt: this.#now(),
      checking: false,
      editing: options.editing === true,
      displayCut: options.editing === true && options.displayCut === true && !target,
      inputCounters: { operations: {}, refusals: {}, clipboard: {}, contextUpdates: 0 },
      source,
      actor,
      socket,
      outstanding: new Map(),
      discarded: [],
      maxLongSide: displayDefaultMaxLongSide,
      bytes: 0,
      keyframeAt: -Infinity,
      keyframePending: false,
      waiting: true,
      replayIndex: null,
      replayThrough: null,
      slowSince: null,
      recoverySample: null,
      deliveryEstimate: null,
      ping: null,
      pingedAt: -Infinity,
      inputAt: -Infinity,
    };
    if (viewer.link) {
      const link = viewer.link;
      socket.on("pong", (data: Buffer) => {
        if (viewer.ping?.payload !== data.toString()) return;
        link.roundTrip(this.#now() - viewer.ping.at, this.#now());
        viewer.ping = null;
      });
      this.#ping(viewer);
    }
    attached.viewers.add(viewer);
    attached.authorities.set(displaySourceKey(source), { source, actor });
    this.#log(attached, "open");
    if (start) {
      const inputSources = this.#inputSources(attached);
      attached.demandKey = JSON.stringify({
        sources: [source],
        ...(attached.phoneOwnerControl === 1 ? { inputSources } : {}),
        ...(attached.displayProfile === 1 ? { maxBitrate: attached.maxBitrate } : {}),
      });
      this.#send(attached, {
        ...start,
        ...(attached.phoneOwnerControl === 1 ? { phoneOwnerControl: 1, inputSources } : {}),
      });
    } else this.#demand(attached);
    if (!joining || !this.#replay(attached, viewer)) {
      this.#viewerState(attached, viewer, attached.state);
      if (joining && (attached.state.state === "live" || attached.state.state === "warming"))
        this.#refresh(attached);
    }
    const close = (trigger = "detach", code?: number) => {
      if (!attached.viewers.delete(viewer)) return;
      this.#viewerRemoved(attached, viewer, viewer.removalTrigger ?? trigger, code);
      this.#demand(attached);
      if (!attached.target && attached.viewers.size === 0)
        attached.stopAt = this.#now() + displayDemandGraceMs;
    };
    socket.once("close", (code) => close("socket-close", code));
    socket.once("error", () => close("socket-error"));
    return {
      handle: (message, receivedAt = performance.now()) =>
        this.#viewerMessage(attached, viewer, message, receivedAt),
      close,
    };
  }

  claimDataSocket(ticket: string): DisplayDataTicketClaims {
    const claims = this.#options.authenticator.verifyDisplayDataTicket(ticket);
    const stream = this.#streams.get(claims.streamId);
    if (
      !stream ||
      stream.claimed ||
      stream.nonce !== claims.nonce ||
      stream.target?.bindingId !== claims.target?.bindingId ||
      stream.streamId !== claims.streamId ||
      !sameRunnerAuxiliaryFence(stream.fence, claims) ||
      !this.#current(stream)
    ) {
      if (stream && !this.#current(stream)) this.#endUnavailable(stream, "Display fence ended");
      throw new OpensteerError({
        code: "forbidden",
        message: "That display ticket names no waiting live stream",
      });
    }
    stream.claimed = true;
    return claims;
  }

  failDataSocket(claims: DisplayDataTicketClaims): void {
    const stream = this.#streams.get(claims.streamId);
    if (
      !stream ||
      stream.streamId !== claims.streamId ||
      stream.nonce !== claims.nonce ||
      !sameRunnerAuxiliaryFence(stream.fence, claims) ||
      stream.data
    )
      return;
    if (stream.target) this.#failCapture(stream, "capture-failed");
    else this.#end(stream, displayViewerCloseCodes.tryAgain, "Display data socket failed");
  }

  attachDataSocket(claims: DisplayDataTicketClaims, socket: WebSocket): void {
    const stream = this.#streams.get(claims.streamId);
    if (
      !stream ||
      !stream.claimed ||
      stream.target?.bindingId !== claims.target?.bindingId ||
      stream.data ||
      stream.streamId !== claims.streamId ||
      !sameRunnerAuxiliaryFence(stream.fence, claims) ||
      stream.nonce !== claims.nonce ||
      !this.#current(stream)
    ) {
      socket.close(4003, "Display stream ended");
      return;
    }
    stream.data = socket;
    installWebSocketLiveness(socket);
    socket.on("message", (raw, binary) => {
      if (this.#streams.get(stream.streamId) !== stream) return;
      if (!this.#current(stream)) {
        this.#endUnavailable(stream, "Display fence ended");
        return;
      }
      try {
        if (!binary) throw new Error("Binary media required");
        const { header, payload } = decodeDisplayMediaFrame(rawDataBuffer(raw));
        if (
          header.streamId !== stream.streamId ||
          header.sequence <= stream.sequence ||
          header.generation < stream.mediaGeneration
        ) {
          throw new Error("Invalid display sequence or stream");
        }
        if (!stream.viewers.size) {
          stream.sequence = header.sequence;
          stream.mediaGeneration = header.generation;
          this.#json(socket, { type: "display.ack", sequence: header.sequence });
          return;
        }
        stream.sequence = header.sequence;
        stream.mediaGeneration = header.generation;
        if (stream.target && !stream.firstKey && !header.key) {
          this.#json(socket, { type: "display.ack", sequence: header.sequence });
          return;
        }
        if (header.generation > stream.generation) {
          this.#clearCache(stream);
          stream.generation = header.generation;
          for (const viewer of stream.viewers) viewer.waiting = true;
        }
        // Media and the phone's state travel on different sockets, so either may
        // arrive first. A protected generation's media is never published; a newer
        // generation's is, and its first frame makes the stream live.
        if (header.generation === stream.generation && header.generation > stream.withheldThrough) {
          stream.resumeDeadline = null;
          if (header.key && !stream.firstKey) {
            this.#log(stream, "first-frame");
            stream.firstKey = true;
          }
          if (stream.state.state !== "live" || stream.state.generation !== header.generation)
            this.#publishState(stream, {
              type: "display.state",
              state: "live",
              generation: header.generation,
              width: header.width,
              height: header.height,
            });
          const { streamId: _streamId, ...viewerHeader } = header;
          const envelope = encodeDisplayViewerFrame(viewerHeader, payload);
          if (header.key) {
            this.#clearCache(stream);
            stream.refreshPendingAt = null;
          }
          const cachedBytes = this.#cachedDeltaBytes(stream);
          if (header.key || stream.cache.length > 0) {
            if (
              stream.cacheBytes + envelope.byteLength > displayGopCacheBytes ||
              stream.cache.length >= displayGopCacheFrames
            ) {
              const replaying = [...stream.viewers].filter((viewer) => viewer.replayIndex !== null);
              this.#clearCache(stream);
              for (const viewer of replaying) this.#skip(stream, viewer);
            } else {
              stream.cache.push({ sequence: header.sequence, bytes: envelope });
              stream.cacheBytes += envelope.byteLength;
            }
          }
          if (
            !stream.target &&
            !header.key &&
            cachedBytes <= displayGopRefreshBytes &&
            this.#cachedDeltaBytes(stream) > displayGopRefreshBytes
          )
            this.#refresh(stream);
          for (const viewer of stream.viewers) {
            if (!this.#viewerLive(stream, viewer)) continue;
            if (viewer.replayIndex !== null) {
              this.#drainCache(stream, viewer);
              continue;
            }
            if (viewer.waiting && !header.key) continue;
            if (!this.#hasCredit(viewer, envelope.byteLength, false, header.key)) {
              if (viewer.displayWindow) {
                this.#stall(stream, viewer);
              }
              if (!viewer.waiting) {
                const oldest = viewer.outstanding.values().next().value;
                this.#options.log?.("computer.display.viewer-credit-stall", {
                  outstanding: viewer.outstanding.size,
                  bytes: viewer.bytes,
                  oldestAckAgeMs: oldest ? this.#now() - oldest.sentAt : 0,
                });
              }
              this.#skip(stream, viewer);
              continue;
            }
            if (viewer.waiting) {
              viewer.keyframePending = false;
              viewer.recoverySample = null;
            }
            viewer.waiting = false;
            viewer.slowSince = null;
            this.#sendFrame(viewer, { sequence: header.sequence, bytes: envelope });
          }
        } else {
          // Older queued media cannot affect the announced generation's decoder cache.
          // Other withheld media breaks continuity even if its generation is unchanged.
          if (header.generation >= stream.generation) {
            this.#clearCache(stream);
            for (const viewer of stream.viewers) viewer.waiting = true;
          }
        }
        this.#json(socket, { type: "display.ack", sequence: header.sequence });
      } catch {
        if (stream.target) this.#failCapture(stream, "capture-failed");
        else this.#end(stream, displayViewerCloseCodes.tryAgain, "Invalid display media", 4002);
      }
    });
    const lost = () => {
      if (this.#streams.get(stream.streamId) !== stream) return;
      if (stream.target) this.#failCapture(stream, "capture-failed");
      else this.#end(stream, displayViewerCloseCodes.tryAgain, "Display data socket ended");
    };
    socket.once("error", lost);
    socket.once("close", lost);
  }

  handlePhoneEvent(runnerId: ComputerTargetId, event: PhoneEvent): void {
    const stream = this.#streams.get(event.streamId);
    if (
      !stream ||
      stream.deviceId !== runnerId ||
      !this.#current(stream) ||
      (stream.route?.role === "screen" &&
        (!("deviceId" in event) ||
          event.deviceId !== stream.route.deviceId ||
          event.driverGeneration !== stream.route.generation))
    )
      return;
    if (!sameRunnerAuxiliaryFence(stream.fence, event) || !this.#current(stream)) {
      this.#endUnavailable(stream, "Display fence ended");
      return;
    }
    if (event.type === "runner.integrations.display.power-result") {
      const pending = stream.pendingPower.get(event.sequence);
      if (!pending || !this.#sameSource(event.source, pending.viewer.source)) return;
      stream.pendingPower.delete(event.sequence);
      if (this.#viewerLive(stream, pending.viewer))
        this.#json(pending.viewer.socket, {
          type: "display.power.result",
          sequence: pending.sequence,
          outcome: event.outcome,
          ...(event.reason ? { reason: event.reason } : {}),
        });
      return;
    }
    if (event.type === "runner.integrations.mac-owner.event") {
      if (!stream.target) return;
      this.#inputEvent(stream, event.message, undefined, event.source);
      return;
    }
    if (event.type === "runner.integrations.display.editing") {
      if (!stream.target && stream.editingVersion === 1)
        this.#inputEvent(
          stream,
          { type: "display.editing", generation: event.geometry, context: event.context },
          event.geometry,
          event.source ?? { kind: "task-session", sessionId: event.sessionId! },
        );
      return;
    }
    if (
      event.type === "runner.integrations.display.input-result" ||
      event.type === "runner.integrations.display.clipboard"
    ) {
      if (stream.target) return;
      const message =
        event.type === "runner.integrations.display.input-result"
          ? {
              type: "display.input.result" as const,
              sequence: event.sequence,
              outcome: event.outcome,
              ...(event.reason ? { reason: event.reason } : {}),
            }
          : {
              type: "display.clipboard" as const,
              sequence: event.sequence,
              outcome: event.outcome,
              ...(event.text !== undefined ? { text: event.text } : {}),
            };
      this.#inputEvent(
        stream,
        message,
        event.geometry,
        event.source ?? {
          kind: "task-session",
          sessionId: event.sessionId!,
        },
      );
      return;
    }
    if (event.type === "runner.integrations.display.source-changed") {
      stream.authorities.delete(displaySourceKey(event.source));
      for (const viewer of stream.viewers) {
        if (displaySourceKey(viewer.source) !== displaySourceKey(event.source)) continue;
        this.#viewerState(stream, viewer, {
          ...stream.state,
          state: "protected",
          width: 0,
          height: 0,
        });
        stream.viewers.delete(viewer);
        this.#viewerRemoved(stream, viewer, "source-changed", displayViewerCloseCodes.tryAgain);
        viewer.socket.close(displayViewerCloseCodes.tryAgain, "Window target changed");
      }
      this.#demand(stream);
      if (!stream.target && !stream.viewers.size)
        stream.stopAt = this.#now() + displayDemandGraceMs;
      return;
    }
    if (event.type === "runner.integrations.display.source-ended") {
      if (event.source.kind === "owner-view")
        this.#options.computerViews.endDisplaySource(event.source, runnerId, event.reason);
      this.#endSource(stream, event.source, event.reason);
      return;
    }
    if (event.streamId !== stream.streamId) return;
    if (event.generation < stream.generation) return;
    // Media already proves this generation started, regardless of state-socket delay.
    if (event.state === "starting" && event.generation <= stream.mediaGeneration) return;
    if (!stream.target && event.state === "failed" && event.reason === "data-socket-failed") {
      this.#end(stream, displayViewerCloseCodes.tryAgain, "Display data socket ended");
      return;
    }
    if (event.generation !== stream.generation || event.state !== "live") {
      this.#clearCache(stream);
      for (const viewer of stream.viewers) viewer.waiting = true;
    }
    if (
      event.state === "protected" ||
      event.state === "screen-off" ||
      event.state === "stopped" ||
      event.state === "failed"
    )
      stream.withheldThrough = Math.max(stream.withheldThrough, event.generation);
    if (
      (event.state !== "protected" && event.state !== "screen-off") ||
      (event.state === "protected" && event.reason !== "paused") ||
      event.state === "screen-off"
    ) {
      if (
        event.generation > stream.withheldThrough ||
        (event.state === "protected" && event.reason !== "paused") ||
        event.state === "screen-off"
      )
        stream.resumeDeadline = null;
    }
    const waking = event.state === "live" && stream.state.state === "screen-off";
    const becameLive = event.state === "live" && stream.state.state !== "live";
    stream.generation = event.generation;
    this.#publishState(stream, {
      type: "display.state",
      state: event.state,
      generation: event.generation,
      width: event.width,
      height: event.height,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
    });
    if (
      event.state === "live" &&
      (waking || (becameLive && [...stream.viewers].some((viewer) => viewer.keyframePending))) &&
      [...stream.viewers].some((viewer) => viewer.waiting)
    )
      this.#refresh(stream);
    if (event.state === "failed" || event.state === "stopped") {
      const retiredWarm =
        event.state === "stopped" &&
        event.reason === "capacity" &&
        stream.stopAt !== null &&
        !stream.viewers.size;
      if (stream.target && !retiredWarm)
        this.#failOwnerSources(
          stream,
          event.reason === "data-socket-failed"
            ? "capture-failed"
            : (event.reason ?? "capture-failed"),
        );
      this.#end(stream, displayViewerCloseCodes.ended, "Display stopped");
    }
  }

  /**
   * Records and relays the stream's state, unless it already is that state: a
   * phone's late announcement of a generation the Host made live from its media
   * must not reach viewers as a second, replay-less state.
   */
  #publishState(stream: Stream, next: DisplayViewerState): void {
    const current = stream.state;
    if (
      current.state === next.state &&
      current.generation === next.generation &&
      current.width === next.width &&
      current.height === next.height &&
      current.reason === next.reason
    )
      return;
    if (current.generation !== next.generation || next.state !== "live") {
      for (const viewer of stream.viewers) viewer.recoverySample = null;
      this.#resetInput(stream);
      // Every pending batch already went to the producer, and its receipt will not come: what
      // it did is unknown (rule 4), never stale. The viewer ends it as unknown on this state,
      // which takes its input away. Only a copy, which changes nothing, hears it was refused.
      for (const pending of stream.pending.values()) {
        if (!stream.viewers.has(pending.viewer)) continue;
        if (pending.copy && !pending.cut)
          this.#json(pending.viewer.socket, {
            type: "display.clipboard",
            sequence: pending.sequence,
            outcome: "refused",
          });
      }
      stream.pending.clear();
    }
    stream.state = next;
    this.#options.onState?.(stream.deviceId, stream.streamId, next);
    this.#log(
      stream,
      next.state === "live" && !stream.firstKey
        ? "first-frame"
        : next.state === "protected"
          ? "suppressed"
          : next.state,
      next.reason,
    );
    for (const viewer of stream.viewers) this.#viewerState(stream, viewer, next);
  }

  #viewerState(stream: Stream, viewer: Viewer, state: DisplayViewerState): void {
    const {
      editingVersion: _editingVersion,
      displayCut: _displayCut,
      sharedInput: _sharedInput,
      phoneOwnerControl: _phoneOwnerControl,
      displayWindow: _displayWindow,
      ...baseline
    } = state;
    this.#json(viewer.socket, {
      ...baseline,
      ...(viewer.displayWindow ? { displayWindow: 1 } : {}),
      ...(this.#inputAvailable(stream, viewer) ? { sharedInput: 1 } : {}),
      ...(this.#powerAvailable(stream, viewer) ? { phoneOwnerControl: 1 } : {}),
      ...(viewer.displayCut && stream.displayCut === 1 && !stream.target ? { displayCut: 1 } : {}),
      ...(viewer.editing &&
      (stream.editingVersion === 1 ||
        (viewer.source.kind === "owner-view" && stream.target?.editingVersion === 1))
        ? { editingVersion: 1 }
        : {}),
    });
  }

  #viewerMessage(
    stream: Stream,
    viewer: Viewer,
    message: DisplayViewerClientMessage,
    receivedAt: number,
  ): void {
    if (
      viewer.socket.readyState !== viewer.socket.OPEN ||
      !stream.viewers.has(viewer) ||
      !this.#viewerLive(stream, viewer) ||
      !this.#current(stream)
    )
      return;
    if (message.type === "display.viewport") {
      if (stream.target && viewer.maxLongSide !== message.maxLongSide) {
        viewer.maxLongSide = message.maxLongSide;
        stream.profileAt = this.#now() + macDisplayProfileHysteresisMs;
      }
      return;
    }
    if (message.type === "display.keyframe") {
      // A request whose key never arrived may ask again; nothing periodic repairs it.
      const since = this.#now() - viewer.keyframeAt;
      if (since < (viewer.keyframePending ? displayKeyframeRetryMs : displayRefreshCoalescingMs))
        return;
      viewer.keyframeAt = this.#now();
      viewer.keyframePending = true;
      // Discard unsent replay work and reset decoder credit. Writes already sent
      // precede the reset state on the socket and still receive exactly one ack.
      if (
        viewer.discarded.length + viewer.outstanding.size >
        displayGopCacheFrames +
          (viewer.displayWindow ? displayViewerWindowFrames : displayViewerCreditFrames)
      ) {
        viewer.socket.close(
          displayViewerCloseCodes.tryAgain,
          "Display decoder resets did not drain",
        );
        return;
      }
      viewer.discarded.push(...viewer.outstanding.keys());
      viewer.outstanding.clear();
      viewer.link?.forget();
      viewer.bytes = 0;
      viewer.recoverySample = null;
      viewer.replayIndex = null;
      viewer.replayThrough = null;
      viewer.waiting = true;
      if (!this.#replay(stream, viewer) && stream.state.state === "live") this.#refresh(stream);
      return;
    }
    if (message.type === "display.ack") {
      if (viewer.discarded.length > 0) {
        if (viewer.discarded[0] === message.sequence) {
          viewer.discarded.shift();
          viewer.slowSince = null;
          if (viewer.replayIndex !== null) this.#drainCache(stream, viewer);
        }
        return;
      }
      // Only actually sent, unacknowledged sequences can return credit. Replaying
      // a GOP can legitimately output sequences older than a prior acknowledgement.
      const acknowledged = viewer.outstanding.get(message.sequence);
      if (!acknowledged) return;
      const acknowledgedBytes = [...viewer.outstanding].reduce(
        (bytes, [sequence, frame]) => (sequence <= message.sequence ? bytes + frame.bytes : bytes),
        0,
      );
      if (viewer.displayWindow) {
        const at = this.#now();
        const delay = at - acknowledged.sentAt;
        // A monotonic queue keeps the minimum of the recent samples without
        // letting queued decoder/network work permanently inflate the budget.
        while (
          viewer.ackDelays.at(-1)?.delay !== undefined &&
          viewer.ackDelays.at(-1)!.delay >= delay
        )
          viewer.ackDelays.pop();
        viewer.ackDelays.push({ at, delay });
        if (viewer.ackDelays.length > displayGopCacheFrames) viewer.ackDelays.shift();
        if (viewer.link) viewer.link.ack(message.sequence, at);
        else viewer.bitrate.ack(at, acknowledgedBytes, delay, viewer.ackDelays[0]!.delay);
        this.#bitrate(stream);
      }
      // Decoder outputs in stream order: acknowledgement returns all earlier credits.
      for (const [sequence, frame] of viewer.outstanding)
        if (sequence <= message.sequence) {
          viewer.outstanding.delete(sequence);
          viewer.bytes -= frame.bytes;
        }
      // Any valid acknowledgement is progress, even while a byte-only replay
      // still has more than four frames outstanding.
      viewer.slowSince = null;
      if (viewer.outstanding.size === 0) this.#ping(viewer);
      if (viewer.waiting && viewer.outstanding.size === 0) {
        const sample = viewer.recoverySample;
        viewer.recoverySample = null;
        const now = this.#now();
        if (sample && now > sample.sentAt)
          viewer.deliveryEstimate = {
            bytesPerMs: sample.bytes / (now - sample.sentAt),
            measuredAt: now,
          };
        if (!this.#replay(stream, viewer) && stream.state.state === "live")
          this.#refresh(stream, displayCongestionRefreshMs);
      }
      if (viewer.replayIndex !== null) this.#drainCache(stream, viewer);
      return;
    }
    if (message.type === "display.control") {
      if (message.action === "acquire")
        this.#json(viewer.socket, {
          type: "display.control",
          state: "refused",
          reason: "released-by-owner",
        });
      return;
    }
    if (message.type === "display.power") {
      if (!viewer.phoneOwnerControl || message.sequence <= viewer.inputSequence) return;
      viewer.inputSequence = message.sequence;
      if (!this.#powerAvailable(stream, viewer) || stream.pendingPower.size >= 128) {
        this.#json(viewer.socket, {
          type: "display.power.result",
          sequence: message.sequence,
          outcome: "refused",
          reason: "unavailable",
        });
        return;
      }
      if (message.action === "lock") this.#resetInput(stream);
      const sequence = stream.inputSequence++;
      stream.pendingPower.set(sequence, { viewer, sequence: message.sequence });
      this.#send(stream, {
        ...stream.fence,
        type: "host.integrations.display.power",
        streamId: stream.streamId,
        source: viewer.source,
        sequence,
        action: message.action,
      });
      return;
    }
    if (message.type === "display.input-reset") {
      // With no holder, forwarded input either finishes its releases or the helper releases
      // on refusal or expiry. An ended lane cannot renew the helper’s five-second hold deadline.
      if (stream.holder === viewer) this.#resetInput(stream);
      return;
    }
    if (message.type !== "display.input" || "controlId" in message) return;
    if (!viewer.sharedInput || message.sequence <= viewer.inputSequence) return;
    viewer.inputSequence = message.sequence;
    const extended = message.events.some(
      (event) => !["pointer", "scroll", "nav", "text"].includes(event.kind),
    );
    const editing =
      viewer.editing && (stream.editingVersion === 1 || stream.target?.editingVersion === 1);
    const inputDeadline =
      stream.target && viewer.source.kind === "owner-view"
        ? receivedAt + (message.timeoutMs ?? displayInputPatienceMs)
        : undefined;
    const timeoutMs =
      inputDeadline === undefined
        ? undefined
        : Math.floor(inputDeadline - performance.now() - macOwnerInputViewerReplyMs);
    const expired = timeoutMs !== undefined && timeoutMs <= 0;
    const releaseOnly = message.events.length > 0 && message.events.every(releasesHeldInput);
    let reason =
      stream.inputClosed ||
      !this.#inputAvailable(stream, viewer) ||
      stream.state.state !== "live" ||
      expired
        ? "unavailable"
        : message.geometry !== stream.generation
          ? "stale"
          : stream.holder && stream.holder !== viewer
            ? "contended"
            : (extended && !editing) ||
                (!stream.target &&
                  message.events.some(
                    (event) =>
                      event.kind === "mouse" || (event.kind === "paste" && "items" in event),
                  )) ||
                (message.events.some((event) => event.kind === "cut") &&
                  (!viewer.displayCut || stream.displayCut !== 1))
              ? "unsupported"
              : stream.pending.size >= displayInputLane && !releaseOnly
                ? // A full lane sent nothing: the viewer says so, never that it was too large.
                  "unavailable"
                : null;
    if (!reason && releaseOnly && stream.pending.size >= displayInputLane + displayReleaseRoom) {
      stream.inputClosed = true;
      this.#resetInput(stream);
      reason = "unavailable";
    }
    if (reason) {
      viewer.inputCounters.refusals[reason] = (viewer.inputCounters.refusals[reason] ?? 0) + 1;
      this.#json(viewer.socket, {
        type: "display.input.result",
        sequence: message.sequence,
        outcome: reason === "stale" ? "stale" : "refused",
        reason,
      });
      return;
    }
    // Only accepted input makes a viewer the driver whose link sets the budget.
    viewer.inputAt = this.#now();
    const sequence = stream.inputSequence++;
    if (editing)
      stream.pending.set(sequence, {
        viewer,
        sequence: message.sequence,
        geometry: message.geometry,
        ...(inputDeadline === undefined ? {} : { inputDeadline }),
        result: true,
        copy: message.events.some((event) => event.kind === "copy" || event.kind === "cut"),
        cut: message.events.some((event) => event.kind === "cut"),
      });
    for (const event of message.events) {
      viewer.inputCounters.operations[event.kind] =
        (viewer.inputCounters.operations[event.kind] ?? 0) + 1;
      trackHeldDisplayInput(stream.held, event);
    }
    stream.holder = stream.held.size ? viewer : null;
    stream.holderSequence = sequence;
    if (stream.target && viewer.source.kind === "owner-view") {
      this.#send(stream, {
        ...stream.fence,
        type: "host.integrations.mac-owner.input",
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        streamId: stream.streamId,
        source: viewer.source,
        geometry: message.geometry,
        sequence,
        events: message.events,
      });
    } else {
      if (viewer.source.kind === "task-session")
        this.#options.computerUse.noteOwnerActivity(viewer.source.sessionId);
      this.#send(stream, {
        ...stream.fence,
        type: "host.integrations.display.input",
        ...(stream.phoneOwnerControl === 1
          ? { source: viewer.source }
          : viewer.source.kind === "task-session"
            ? { sessionId: viewer.source.sessionId }
            : {}),
        streamId: stream.streamId,
        geometry: message.geometry,
        sequence,
        events: message.events,
      });
    }
  }

  #inputAuthorization(stream: Stream, viewer: Viewer, authorized: boolean): void {
    if (
      !stream.viewers.has(viewer) ||
      this.#streams.get(stream.streamId) !== stream ||
      viewer.authorized === authorized
    )
      return;
    viewer.authorized = authorized;
    if (!authorized && stream.holder === viewer) this.#resetInput(stream);
    this.#demand(stream);
    this.#viewerState(stream, viewer, stream.state);
  }

  #inputAvailable(stream: Stream, viewer: Viewer): boolean {
    return (
      viewer.sharedInput &&
      viewer.authorized &&
      (stream.target
        ? stream.target.editingVersion === 1 && viewer.source.kind === "owner-view"
        : stream.sharedInput === 1 &&
          (viewer.source.kind === "task-session" ||
            (stream.phoneOwnerControl === 1 && viewer.phoneOwnerControl)))
    );
  }

  #powerAvailable(stream: Stream, viewer: Viewer): boolean {
    return (
      stream.phoneOwnerControl === 1 &&
      (stream.route?.role !== "screen" || stream.phonePower === 1) &&
      viewer.phoneOwnerControl &&
      this.#inputAvailable(stream, viewer) &&
      !["stopped", "failed", "unsupported"].includes(stream.state.state) &&
      stream.state.reason !== "paused"
    );
  }

  #inputSources(stream: Stream): DisplayProducerSource[] {
    return [
      ...new Map(
        [...stream.viewers]
          .filter((viewer) => this.#inputAvailable(stream, viewer))
          .map((viewer) => [displaySourceKey(viewer.source), viewer.source]),
      ).values(),
    ];
  }

  /** Called inside the approval mutation's Runner admission turn, before later work can leave. */
  withdrawOwnerInput(runnerId: ComputerTargetId): void {
    this.#inputRevisions.set(runnerId, (this.#inputRevisions.get(runnerId) ?? 0) + 1);
    for (const stream of this.#streams.values()) {
      if (stream.deviceId !== runnerId) continue;
      for (const viewer of stream.viewers)
        if (viewer.source.kind === "owner-view") this.#inputAuthorization(stream, viewer, false);
    }
  }

  #resetInput(stream: Stream): void {
    const holder = stream.holder;
    if (!holder) return;
    stream.holder = null;
    stream.held.clear();
    if (stream.target && holder.source.kind === "owner-view")
      this.#send(stream, {
        ...stream.fence,
        type: "host.integrations.mac-owner.input-reset",
        streamId: stream.streamId,
        source: holder.source,
      });
    else
      this.#send(stream, {
        ...stream.fence,
        type: "host.integrations.display.input-reset",
        ...(stream.phoneOwnerControl === 1
          ? { source: holder.source }
          : holder.source.kind === "task-session"
            ? { sessionId: holder.source.sessionId }
            : {}),
        streamId: stream.streamId,
      });
  }

  #inputEvent(
    stream: Stream,
    message: DisplayInputResult | DisplayClipboard | DisplayEditing,
    geometry?: number,
    source?: DisplayProducerSource,
  ): void {
    if (stream.state.state !== "live" || (geometry !== undefined && geometry !== stream.generation))
      return;
    if (message.type === "display.editing") {
      if (message.generation !== stream.generation) return;
      for (const viewer of stream.viewers)
        if (
          this.#inputAvailable(stream, viewer) &&
          viewer.editing &&
          (!source || this.#sameSource(source, viewer.source)) &&
          this.#viewerLive(stream, viewer)
        ) {
          this.#json(viewer.socket, message);
          viewer.inputCounters.contextUpdates++;
        }
      return;
    }
    // Every producer answers every batch. A refusal of the latest batch from
    // the lane's holder means it holds nothing there, whether or not that
    // viewer receives receipts, and no later batch of its is cut short.
    const holder = stream.holder;
    if (
      message.type === "display.input.result" &&
      message.outcome !== "dispatched" &&
      holder &&
      stream.holderSequence === message.sequence &&
      (!source || this.#sameSource(source, holder.source))
    )
      this.#resetInput(stream);
    const pending = stream.pending.get(message.sequence);
    if (!pending || pending.geometry !== stream.generation) return;
    if (source && !this.#sameSource(source, pending.viewer.source)) return;
    if (
      !stream.viewers.has(pending.viewer) ||
      !this.#inputAvailable(stream, pending.viewer) ||
      !this.#viewerLive(stream, pending.viewer)
    ) {
      // Its viewer left or lost input: the reply is spent here, so the
      // stream's receipt allowance never counts work that is no longer owed.
      stream.pending.delete(message.sequence);
      return;
    }
    const late = pending.inputDeadline !== undefined && performance.now() >= pending.inputDeadline;
    if (message.type === "display.input.result") {
      if (!pending.result) return;
      pending.result = false;
      if (late || message.outcome !== "dispatched") {
        pending.copy = false;
        const counterReason = late ? "unknown" : (message.reason ?? message.outcome);
        pending.viewer.inputCounters.refusals[counterReason] =
          (pending.viewer.inputCounters.refusals[counterReason] ?? 0) + 1;
      }
      this.#json(
        pending.viewer.socket,
        late
          ? { type: "display.input.result", sequence: pending.sequence, outcome: "unknown" }
          : { ...message, sequence: pending.sequence },
      );
    } else {
      if (!pending.copy || (message.outcome === "cut" && !pending.cut)) return;
      pending.copy = false;
      if (!late) this.#json(pending.viewer.socket, { ...message, sequence: pending.sequence });
    }
    if (!pending.result && !pending.copy) stream.pending.delete(message.sequence);
  }

  #sameSource(source: DisplayProducerSource, viewer: DisplayProducerSource): boolean {
    return source.kind === "task-session"
      ? viewer.kind === "task-session" && source.sessionId === viewer.sessionId
      : displaySourceKey(source) === displaySourceKey(viewer);
  }

  #clearCache(stream: Stream): void {
    stream.cache = [];
    stream.cacheBytes = 0;
    for (const viewer of stream.viewers) {
      if (viewer.replayIndex === null) continue;
      viewer.replayIndex = null;
      viewer.replayThrough = null;
      viewer.waiting = true;
    }
  }
  #cachedDeltaBytes(stream: Stream): number {
    return stream.cacheBytes - (stream.cache[0]?.bytes.byteLength ?? 0);
  }
  #hasCredit(viewer: Viewer, bytes: number, replay = false, key = false): boolean {
    // A measured link carries what fits a round trip and a short queue; a fixed
    // megabyte is seconds of stale video on a slow one. A key replaces the
    // chain, is rare, and would otherwise only trigger another key.
    const credit = viewer.link
      ? viewer.link.creditBytes(this.#now(), displayViewerCreditBytes)
      : displayViewerCreditBytes;
    return (
      (replay ||
        (viewer.displayWindow
          ? viewer.outstanding.size < displayViewerWindowFrames && this.#withinCreditAge(viewer)
          : viewer.outstanding.size < displayViewerCreditFrames)) &&
      (viewer.outstanding.size === 0 ||
        (key && viewer.link !== null) ||
        viewer.bytes + bytes <= credit)
    );
  }
  #withinCreditAge(viewer: Viewer): boolean {
    const now = this.#now();
    while (viewer.ackDelays[0] && now - viewer.ackDelays[0].at >= 10_000) viewer.ackDelays.shift();
    const oldest = viewer.outstanding.values().next().value;
    // A measured link knows its round trip net of a slow first key's transfer.
    const base = viewer.link ? viewer.link.baseRtt(now) : (viewer.ackDelays[0]?.delay ?? 400);
    return !oldest || now - oldest.sentAt <= Math.min(1_500, base + 250);
  }
  #stall(stream: Stream, viewer: Viewer): void {
    const now = this.#now();
    const oldest = viewer.outstanding.values().next().value;
    const queued = oldest
      ? Math.max(0, now - oldest.sentAt - (viewer.ackDelays[0]?.delay ?? 400))
      : 0;
    if (viewer.link) viewer.link.stalled(now, oldest?.sentAt ?? now);
    else viewer.bitrate.stall(now, queued, oldest?.sentAt ?? now);
    this.#bitrate(stream);
  }
  #sendFrame(viewer: Viewer, frame: CachedFrame): void {
    viewer.outstanding.set(frame.sequence, {
      bytes: frame.bytes.byteLength,
      sentAt: this.#now(),
    });
    viewer.link?.sent(frame.sequence, frame.bytes.byteLength, this.#now());
    viewer.bytes += frame.bytes.byteLength;
    this.#binary(viewer.socket, frame.bytes);
  }
  #skip(stream: Stream, viewer: Viewer): void {
    // Measure an actual credit stall, not idle time between capture updates.
    // The sample includes network and decoder delay, both of which affect how
    // long this viewer would spend catching up on a cached dependency chain.
    const oldest = viewer.outstanding.values().next().value;
    if (!viewer.recoverySample && oldest)
      viewer.recoverySample = { bytes: viewer.bytes, sentAt: oldest.sentAt };
    viewer.replayIndex = null;
    viewer.replayThrough = null;
    viewer.waiting = true;
    viewer.slowSince ??= this.#now();
    if (stream.cache.length === 0 && stream.state.state === "live") this.#refresh(stream);
  }
  #replay(stream: Stream, viewer: Viewer): boolean {
    if (!this.#viewerLive(stream, viewer)) return false;
    const last = stream.cache.at(-1);
    if (!last) return false;
    const estimate = viewer.deliveryEstimate;
    const fresh = estimate && this.#now() - estimate.measuredAt < displayDeliveryEstimateLifetimeMs;
    const budget = fresh
      ? estimate.bytesPerMs * displayReplayBudgetMs
      : stream.target
        ? macUnmeasuredReplayBytes
        : Infinity;
    if (stream.cache.length > 1 && stream.cacheBytes > budget) {
      viewer.slowSince ??= this.#now();
      return false;
    }
    viewer.recoverySample = null;
    viewer.replayIndex = 0;
    viewer.replayThrough = last.sequence;
    viewer.keyframePending = false;
    viewer.waiting = false;
    this.#viewerState(stream, viewer, { ...stream.state, replayThrough: last.sequence });
    this.#drainCache(stream, viewer);
    return true;
  }
  #drainCache(stream: Stream, viewer: Viewer): void {
    if (viewer.replayIndex === null || !this.#viewerLive(stream, viewer)) return;
    // Indexing visits each cached frame once per replay, independent of ack count.
    while (viewer.replayIndex < stream.cache.length) {
      const frame = stream.cache[viewer.replayIndex]!;
      if (
        !this.#hasCredit(viewer, frame.bytes.byteLength, frame.sequence <= viewer.replayThrough!)
      ) {
        viewer.slowSince ??= this.#now();
        return;
      }
      this.#sendFrame(viewer, frame);
      viewer.replayIndex += 1;
      viewer.slowSince = null;
    }
    // Keep the catch-up lane until its deliveries drain. Newly arriving live
    // frames still pay both credits, but wait here rather than causing a skip
    // merely because the preceding replay used more than four frame slots.
    if (viewer.outstanding.size === 0) {
      viewer.replayIndex = null;
      viewer.replayThrough = null;
    }
  }

  #refresh(stream: Stream, minimumIntervalMs = displayRefreshCoalescingMs): void {
    const after = stream.refreshAt + minimumIntervalMs;
    if (this.#now() < after) {
      stream.refreshPendingAt = Math.min(stream.refreshPendingAt ?? Infinity, after);
      return;
    }
    stream.refreshAt = this.#now();
    stream.refreshPendingAt = null;
    this.#send(stream, {
      ...stream.fence,
      type: "host.integrations.display.refresh",
      display: "main",
      streamId: stream.streamId,
    });
  }
  #current(stream: Stream): boolean {
    const live = this.#options.computerApps.displayStream(stream.deviceId);
    return (
      !this.#closed &&
      this.#streams.get(stream.streamId) === stream &&
      live !== null &&
      live !== "unsupported" &&
      sameRunnerAuxiliaryFence(live.fence, stream.fence) &&
      sameDisplayRoute(live.route, stream.route)
    );
  }
  #send(stream: Stream, message: HostIntegrationsOperation): void {
    void this.#options.computerApps
      .sendDisplay(stream.fence, { ...message, ...routeTarget(stream.route) })
      .then((sent) => {
        if (!sent) {
          if (stream.target) this.#failCapture(stream, "capture-failed");
          else
            this.#end(
              stream,
              displayViewerCloseCodes.tryAgain,
              "Display command could not be sent",
            );
        }
      })
      .catch(() => {
        if (stream.target) this.#failCapture(stream, "capture-failed");
        else
          this.#end(stream, displayViewerCloseCodes.tryAgain, "Display command could not be sent");
      });
  }
  /**
   * Measures a Mac viewer's round trip while nothing is in flight. The client's
   * WebSocket answers below its decoder, and the payload tells this pong from
   * the liveness check's.
   */
  #ping(viewer: Viewer): void {
    const now = this.#now();
    if (!viewer.link || viewer.ping || now - viewer.pingedAt < displayRoundTripPingMs) return;
    if (viewer.socket.readyState !== viewer.socket.OPEN) return;
    viewer.ping = { payload: `rtt:${now}`, at: now };
    viewer.pingedAt = now;
    viewer.socket.ping(viewer.ping.payload);
  }
  #canSend(socket: WebSocket, bytes: number): boolean {
    if (socket.readyState !== socket.OPEN) return false;
    if (socket.bufferedAmount + bytes > displaySocketBufferedBytes) {
      socket.close(displayViewerCloseCodes.tryAgain, "Display socket buffer exceeded");
      return false;
    }
    return true;
  }
  #json(socket: WebSocket, message: unknown): void {
    const frame = JSON.stringify(message);
    if (this.#canSend(socket, Buffer.byteLength(frame)))
      socket.send(frame, (error) => {
        if (error) socket.close(displayViewerCloseCodes.tryAgain, "Display send failed");
      });
  }
  #binary(socket: WebSocket, bytes: Uint8Array): void {
    if (this.#canSend(socket, bytes.byteLength))
      socket.send(bytes, { binary: true }, (error) => {
        if (error) socket.close(displayViewerCloseCodes.tryAgain, "Display send failed");
      });
  }
  sweep(): void {
    for (const stream of this.#streams.values()) {
      if (!this.#current(stream)) {
        this.#endUnavailable(stream, "Display session ended");
        continue;
      }
      for (const viewer of stream.viewers) this.#viewerLive(stream, viewer);
      this.#bitrate(stream);
      for (const viewer of stream.viewers) {
        // Every owner viewer that can type is rechecked, idle or not, so a
        // granted or removed approval reaches it without a reconnect.
        if (
          (stream.target?.editingVersion !== 1 && stream.phoneOwnerControl !== 1) ||
          viewer.source.kind !== "owner-view" ||
          !viewer.sharedInput ||
          viewer.checking ||
          this.#now() - viewer.checkedAt < 5_000
        )
          continue;
        viewer.checking = true;
        const inputRevision = this.#inputRevisions.get(stream.deviceId);
        void this.#options.computerViews
          .authorizeInput?.(viewer.source, viewer.actor)
          .then((runner) => {
            if (inputRevision === this.#inputRevisions.get(stream.deviceId))
              this.#inputAuthorization(
                stream,
                viewer,
                authorizationMatches(runner, stream.deviceId, stream.route),
              );
          })
          .catch(() => this.#inputAuthorization(stream, viewer, false))
          .finally(() => {
            viewer.checkedAt = this.#now();
            viewer.checking = false;
          });
      }
      for (const { source, actor } of stream.authorities.values())
        if (!this.#sourceLive(source, actor, stream.deviceId))
          this.#endSource(
            stream,
            source,
            source.kind === "task-session" ? "session-ended" : "owner-ended",
          );
      if (stream.profileAt !== null && this.#now() >= stream.profileAt && stream.viewers.size) {
        stream.profileAt = null;
        const requested = Math.min(
          Math.max(...[...stream.viewers].map((viewer) => viewer.maxLongSide)),
          stream.target ? macLegibleLongSide(stream.maxBitrate, stream.state) : Infinity,
        );
        if (Math.abs(requested - stream.maxLongSide) >= 160) {
          stream.maxLongSide = requested;
          stream.demandKey = "";
          this.#demand(stream);
        }
      }
      if (stream.target && !stream.firstKey && this.#now() >= stream.firstFrameDeadline) {
        this.#failCapture(stream, "capture-timeout");
        continue;
      }
      if (!stream.data && this.#now() >= stream.expiresAt) {
        this.#end(stream, displayViewerCloseCodes.tryAgain, "Display start timed out");
        continue;
      }
      if (stream.resumeDeadline !== null && this.#now() >= stream.resumeDeadline) {
        if (stream.viewers.size)
          this.#end(stream, displayViewerCloseCodes.tryAgain, "Display resume timed out");
        else stream.resumeDeadline = null;
        continue;
      }
      if (stream.stopAt !== null && this.#now() >= stream.stopAt) {
        this.#end(stream, displayViewerCloseCodes.ended, "Display demand ended");
        continue;
      }
      for (const viewer of stream.viewers) {
        if (viewer.displayWindow && viewer.waiting && !this.#withinCreditAge(viewer)) {
          this.#stall(stream, viewer);
        }
        if (
          viewer.slowSince !== null &&
          this.#now() - viewer.slowSince >= displaySlowViewerCloseMs
        ) {
          viewer.removalTrigger = "slow-viewer";
          viewer.socket.close(displayViewerCloseCodes.tryAgain, "Display viewer stalled");
        }
      }
      if (
        (stream.state.state === "live" || stream.state.state === "warming") &&
        stream.refreshPendingAt !== null &&
        ([...stream.viewers].some((viewer) => viewer.waiting) ||
          (!stream.target && this.#cachedDeltaBytes(stream) > displayGopRefreshBytes)) &&
        this.#now() >= stream.refreshPendingAt
      )
        this.#refresh(stream);
      else if (
        ![...stream.viewers].some((viewer) => viewer.waiting) &&
        (stream.target || this.#cachedDeltaBytes(stream) <= displayGopRefreshBytes)
      )
        stream.refreshPendingAt = null;
    }
  }
  #sourceLive(source: DisplayProducerSource, actor: UserId, runnerId: ComputerTargetId): boolean {
    return source.kind === "task-session"
      ? this.#options.computerUse.isDisplaySessionLive(source.sessionId, runnerId, source.appKey)
      : this.#options.computerViews.isDisplayLive(source, actor, runnerId);
  }
  #viewerLive(stream: Stream, viewer: Viewer): boolean {
    if (!stream.viewers.has(viewer)) return false;
    if (this.#sourceLive(viewer.source, viewer.actor, stream.deviceId)) return true;
    this.#endSource(
      stream,
      viewer.source,
      viewer.source.kind === "task-session" ? "session-ended" : "owner-ended",
    );
    return false;
  }
  #updateBitrate(stream: Stream): boolean {
    if (stream.displayProfile !== 1) return false;
    // The person driving a Mac window sets its budget; spectators on slower
    // links skip frames rather than holding the driver to their rate.
    const now = this.#now();
    const driving = stream.target
      ? [...stream.viewers].filter((viewer) => now - viewer.inputAt < macDrivingMs)
      : [];
    const caps = (driving.length ? driving : [...stream.viewers]).flatMap((viewer) => {
      const cap = viewer.link ? viewer.link.cap : viewer.bitrate.cap;
      if (viewer.displayWindow) return cap === null ? [] : [cap];
      return stream.target ? [macUnmeasuredViewerBitrate] : [];
    });
    const cap = caps.length ? Math.min(...caps) : null;
    if (cap === stream.maxBitrate) return false;
    const decreasing = cap !== null && (stream.maxBitrate === null || cap < stream.maxBitrate);
    if (!decreasing && this.#now() - stream.bitrateAt < 2_000) return false;
    if (
      !decreasing &&
      cap !== null &&
      stream.maxBitrate !== null &&
      Math.abs(cap - stream.maxBitrate) / stream.maxBitrate < 0.15
    )
      return false;
    stream.maxBitrate = cap;
    stream.bitrateAt = this.#now();
    // The picture size follows the budget once it settles, through the same
    // hysteresis as a viewer's own resize, whichever path changed the cap.
    if (stream.target) stream.profileAt = this.#now() + macDisplayProfileHysteresisMs;
    return true;
  }
  #bitrate(stream: Stream): void {
    if (this.#updateBitrate(stream)) this.#demand(stream);
  }
  #demand(stream: Stream): void {
    const sources = [
      ...new Map(
        [...stream.viewers].map((viewer) => [displaySourceKey(viewer.source), viewer.source]),
      ).values(),
    ];
    const warmSources =
      stream.target && !sources.length
        ? [...stream.authorities.values()]
            .filter(({ source, actor }) => this.#sourceLive(source, actor, stream.deviceId))
            .map(({ source }) => source)
        : [];
    if (sources.length) {
      stream.stopAt = null;
      stream.authorities.clear();
      for (const viewer of stream.viewers)
        stream.authorities.set(displaySourceKey(viewer.source), {
          source: viewer.source,
          actor: viewer.actor,
        });
    }
    const warm = warmSources.length
      ? { sources: warmSources, durationMs: macDisplayWarmMs }
      : undefined;
    const inputSources = stream.phoneOwnerControl === 1 ? this.#inputSources(stream) : undefined;
    this.#updateBitrate(stream);
    const maxBitrate = stream.displayProfile === 1 ? stream.maxBitrate : undefined;
    const key = JSON.stringify({ sources, warm, inputSources, maxBitrate });
    if (stream.demandKey === key) return;
    stream.demandKey = key;
    if (!sources.length) {
      this.#clearCache(stream);
      if (stream.target) {
        if (!warm) {
          this.#end(stream, displayViewerCloseCodes.ended, "Display authority ended");
          return;
        }
        stream.stopAt ??= this.#now() + macDisplayWarmMs;
        this.#publishState(stream, { ...stream.state, state: "warming" });
        const warming = [...this.#streams.values()]
          .filter(
            (entry) => entry.deviceId === stream.deviceId && entry.target && entry.stopAt !== null,
          )
          .sort((a, b) => a.stopAt! - b.stopAt!);
        for (const old of warming.slice(0, Math.max(0, warming.length - macDisplayMaxWarmWindows)))
          this.#end(old, displayViewerCloseCodes.ended, "Warm capacity eviction");
      } else {
        // Fence pre-disconnect generations so an in-flight frame cannot leak
        // past a delayed privacy shield on rejoin, while reporting "warming"
        // (never a synthetic privacy shield) until a new generation arrives.
        stream.withheldThrough = Math.max(stream.withheldThrough, stream.generation);
        stream.resumeDeadline = null;
        if (stream.state.state === "live" || stream.state.state === "starting")
          this.#publishState(stream, {
            type: "display.state",
            state: "warming",
            generation: stream.generation,
            width: stream.state.width,
            height: stream.state.height,
          });
      }
    } else if (
      !stream.target &&
      stream.generation > 0 &&
      stream.withheldThrough >= stream.generation &&
      (stream.state.state === "warming" ||
        (stream.state.state === "protected" && stream.state.reason === "paused"))
    ) {
      stream.resumeDeadline ??= this.#now() + displayResumeTimeoutMs;
    }
    this.#send(stream, {
      ...stream.fence,
      type: "host.integrations.display.demand",
      display: "main",
      streamId: stream.streamId,
      revision: ++stream.revision,
      sources,
      ...(inputSources ? { inputSources } : {}),
      ...(maxBitrate !== undefined ? { maxBitrate } : {}),
      ...(warm ? { warm } : {}),
      ...(stream.target ? { maxLongSide: stream.maxLongSide } : {}),
    });
  }
  #log(stream: Stream, transition: string, reason?: string): void {
    const details = {
      transition,
      reason: reason ?? transition,
      machineId: stream.deviceId,
      streamId: stream.streamId,
      mediaGeneration: stream.generation,
    };
    if (!stream.authorities.size) this.#options.log?.("computer.display.lifecycle", details);
    for (const { source } of stream.authorities.values())
      this.#options.log?.("computer.display.lifecycle", {
        ...details,
        ...source,
      });
  }
  #viewerRemoved(
    stream: Stream,
    viewer: Viewer,
    trigger: string,
    code?: number,
    reason?: string,
  ): void {
    const source = viewer.source;
    if (stream.holder === viewer) this.#resetInput(stream);
    for (const [sequence, pending] of stream.pendingPower)
      if (pending.viewer === viewer) stream.pendingPower.delete(sequence);
    for (const [sequence, pending] of stream.pending)
      if (pending.viewer === viewer) stream.pending.delete(sequence);
    this.#options.log?.("computer.display.viewer-removed", {
      streamId: stream.streamId,
      mediaGeneration: stream.generation,
      kind: source.kind,
      ...(source.kind === "task-session"
        ? { sessionId: source.sessionId }
        : { viewId: source.viewId, generation: source.generation }),
      trigger,
      code,
      reason,
      remainingViewers: stream.viewers.size,
      ...(viewer.editing ? { editing: viewer.inputCounters } : {}),
    });
  }
  #endSource(stream: Stream, source: DisplayProducerSource, reason: DisplayStreamReason): void {
    if (this.#streams.get(stream.streamId) !== stream) return;
    let removed = stream.authorities.delete(displaySourceKey(source));
    for (const viewer of stream.viewers) {
      if (displaySourceKey(viewer.source) !== displaySourceKey(source)) continue;
      this.#viewerState(stream, viewer, { ...stream.state, state: "stopped", reason });
      removed = true;
      stream.viewers.delete(viewer);
      this.#viewerRemoved(stream, viewer, "end-source", displayViewerCloseCodes.ended, reason);
      viewer.outstanding.clear();
      viewer.replayIndex = null;
      viewer.socket.close(displayViewerCloseCodes.ended, reason);
    }
    if (!removed) return;
    if (!stream.viewers.size && !stream.authorities.size) {
      this.#end(stream, displayViewerCloseCodes.ended, reason);
      return;
    }
    this.#demand(stream);
  }
  endSession(sessionId: ComputerUseSessionId): void {
    for (const stream of this.#streams.values())
      for (const { source } of stream.authorities.values())
        if (source.kind === "task-session" && source.sessionId === sessionId)
          this.#endSource(stream, source, "session-ended");
  }

  endOwnerView(
    viewId: ComputerViewId,
    generation: number,
    reason: "closed" | "expired" | "revoked" | "disconnected" | "host-restarted",
  ): void {
    for (const stream of this.#streams.values())
      this.#endSource(
        stream,
        { kind: "owner-view", viewId, generation },
        reason === "expired"
          ? "owner-expired"
          : reason === "revoked"
            ? "owner-revoked"
            : "owner-ended",
      );
  }
  forgetDriver(binding: DeviceDriverIdentity): void {
    for (const stream of this.#streams.values())
      if (sameDeviceDriver(stream.route, binding))
        this.#end(stream, displayViewerCloseCodes.ended, "Device driver changed", 4003);
  }

  forgetDevice(deviceId: ComputerTargetId): void {
    this.withdrawOwnerInput(deviceId);
    for (const stream of this.#streams.values())
      if (stream.deviceId === deviceId)
        this.#end(stream, displayViewerCloseCodes.ended, "Device driver changed", 4003);
  }

  forgetRunner(
    runnerId: ComputerTargetId,
    reason: RunnerStreamLossReason = "transport-disconnected",
  ): void {
    const code =
      reason === "revoked"
        ? displayViewerCloseCodes.accessEnded
        : reason === "host-shutdown"
          ? displayViewerCloseCodes.hostShutdown
          : displayViewerCloseCodes.ended;
    for (const stream of this.#streams.values())
      if (stream.route?.runnerId === runnerId || (!stream.route && stream.deviceId === runnerId))
        this.#end(
          stream,
          code,
          reason === "device-restarting" ? "The device is restarting." : "Phone disconnected",
          4003,
          reason === "device-restarting" ? reason : undefined,
        );
  }
  #failOwnerSources(stream: Stream, reason: DisplayStreamReason): void {
    for (const viewer of stream.viewers)
      if (viewer.source.kind === "owner-view")
        this.#options.computerViews.endDisplaySource(viewer.source, stream.deviceId, reason);
  }
  #failCapture(stream: Stream, reason: DisplayStreamReason): void {
    if (this.#streams.get(stream.streamId) !== stream) return;
    this.#clearCache(stream);
    stream.withheldThrough = Number.MAX_SAFE_INTEGER;
    this.#publishState(stream, {
      type: "display.state",
      state: "failed",
      reason,
      generation: stream.generation,
      width: 0,
      height: 0,
    });
    this.#failOwnerSources(stream, reason);
    this.#end(stream, displayViewerCloseCodes.ended, "Window capture failed");
  }

  #endUnavailable(stream: Stream, reason: string): void {
    const code =
      stream.target || this.#options.computerApps.displayStream(stream.deviceId) === "unsupported"
        ? displayViewerCloseCodes.ended
        : displayViewerCloseCodes.tryAgain;
    this.#end(stream, code, reason, 4003);
  }

  /**
   * Ends a stream. A viewer the Host closes for good first learns how it ended:
   * the phone's own final state can lose the race to its session's end, which
   * reaches the Host by another path.
   */
  #end(
    stream: Stream,
    code: number,
    reason: string,
    dataCode = code,
    ended?: DisplayStreamReason,
  ): void {
    if (this.#streams.get(stream.streamId) !== stream) return;
    const endReason =
      ended ??
      (["stopped", "failed", "unsupported"].includes(stream.state.state)
        ? stream.state.reason
        : undefined) ??
      reason;
    this.#log(stream, "closed", endReason);
    const terminal =
      code === displayViewerCloseCodes.ended ||
      code === displayViewerCloseCodes.accessEnded ||
      code === displayViewerCloseCodes.hostShutdown;
    const settled = ["stopped", "failed", "unsupported"].includes(stream.state.state);
    if (terminal && !settled)
      this.#publishState(stream, {
        type: "display.state",
        state: "stopped",
        generation: stream.generation,
        width: stream.state.width,
        height: stream.state.height,
        ...(ended === undefined ? {} : { reason: ended }),
      });
    this.#streams.delete(stream.streamId);
    if (!this.#streams.size) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
    if (this.#byTarget.get(stream.key) === stream) this.#byTarget.delete(stream.key);
    this.#resetInput(stream);
    this.#send(stream, {
      ...stream.fence,
      type: "host.integrations.display.stop",
      display: "main",
      streamId: stream.streamId,
    });
    stream.data?.close(dataCode, reason);
    for (const viewer of stream.viewers) {
      stream.viewers.delete(viewer);
      this.#viewerRemoved(stream, viewer, "end", code, endReason);
      viewer.socket.close(code, reason);
    }
    stream.viewers.clear();
  }
  close(): void {
    if (this.#closed) return;
    for (const stream of this.#streams.values())
      this.#end(stream, displayViewerCloseCodes.hostShutdown, "Host stopping");
    this.#closed = true;
  }
}

function sameDisplayRoute(left?: DeviceDriverRoute, right?: DeviceDriverRoute): boolean {
  return (
    left?.deviceId === right?.deviceId &&
    left?.generation === right?.generation &&
    left?.runnerId === right?.runnerId
  );
}
function authorizationMatches(
  authorization: DeviceDisplayAuthorization | RunnerId | undefined,
  deviceId: ComputerTargetId,
  route?: DeviceDriverRoute,
): boolean {
  return typeof authorization === "string"
    ? !route && authorization === deviceId
    : authorization?.deviceId === deviceId && sameDisplayRoute(authorization?.route, route);
}
