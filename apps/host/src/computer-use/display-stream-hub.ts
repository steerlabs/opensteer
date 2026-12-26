import { sameDeviceDriver } from "./device-drivers.js";
import type { DeviceDriverIdentity } from "@opensteer/core";
import { routeTarget, type ComputerTargetId } from "../computer-apps/computer-app-hub.js";
import { type DeviceDisplayAuthorization, type DeviceDriverRoute } from "./device-drivers.js";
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
  displayInputPatienceMs,
  macOwnerInputViewerReplyMs,
  type NativeWindowTarget,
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
import type { NativeCapture, NativeCaptures } from "../media/native-captures.js";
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
const displayKeyframeRetryMs = 1_500;
const displayResumeTimeoutMs = 2_000;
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
  bytes: number;
  keyframeAt: number;
  keyframePending: boolean;
  waiting: boolean;
  replayIndex: number | null;
  replayThrough: number | null;
  slowSince: number | null;
  nextStallAt: number;
  lastReductionAt: number;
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
/** What a viewer's control rides on: a phone's stream, or one exact Mac window's control lane. */
interface LaneBase {
  readonly phonePower?: 1;
  readonly sharedInput?: 1;
  readonly phoneOwnerControl?: 1;
  readonly editingVersion?: 1;
  readonly displayCut?: 1;
  readonly pendingPower: Map<number, { viewer: Viewer; sequence: number }>;
  holder: Viewer | null;
  /** Releases overflowed even their reserved room: this lane takes no more input. */
  inputClosed?: boolean;
  /** The person-lane sequence of the holder's latest batch. */
  holderSequence: number;
  readonly held: Set<string>;
  inputSequence: number;
  readonly pending: Map<number, PendingInput>;
  readonly authorities: Map<string, { source: DisplayProducerSource; actor: UserId }>;
  readonly key: string;
  readonly deviceId: ComputerTargetId;
  readonly route?: DeviceDriverRoute | undefined;
  readonly fence: RunnerAuxiliaryFrameFence & { readonly module: "integrations" };
  readonly viewers: Set<Viewer>;
  state: DisplayViewerState;
  generation: number;
}
interface Stream extends LaneBase {
  readonly target?: undefined;
  readonly displayProfile?: 1;
  maxBitrate: number | null;
  bitrateAt: number;
  bitrateRetryAt: number;
  firstKey: boolean;
  revision: number;
  demandKey: string;
  readonly streamId: DisplayStreamId;
  readonly nonce: string;
  readonly expiresAt: number;
  data: WebSocket | null;
  claimed: boolean;
  sequence: number;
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
/**
 * Control of one exact Mac window target. Its picture comes from the media plane: this lane
 * never starts, demands or stops a capture, and carries the person's input only to the capture
 * of its target that is live, at the generation of that capture's picture.
 */
interface MacControl extends LaneBase {
  readonly target: NativeWindowTarget;
  /** The capture of this target last seen: its events are about this lane. */
  capture: DisplayStreamId | null;
  /** The capture the holder's input went to: its release goes there too. */
  inputStreamId: DisplayStreamId | null;
}
type Lane = Stream | MacControl;
export interface DisplayStreamHubOptions {
  readonly authenticator: Pick<
    RunnerAuthenticator,
    "issueDisplayDataTicket" | "verifyDisplayDataTicket"
  >;
  readonly computerApps: Pick<ComputerAppHub, "displayStream" | "sendDisplay">;
  /** Where a Mac window's capture lives; display control only follows it. */
  readonly nativeCaptures: NativeCaptures;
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
  /**
   * A viewer's input or power leaving the Home: counted until it is handed to the computer, or
   * refused (undefined) while this Home is sealed for a move (`SealedHome.admit`). Releasing
   * what is already held is never refused.
   */
  readonly admitInput?: () => (() => void) | undefined;
}

/** One projection per authenticated phone/display; authorities spend decoder credit independently. */
function releasesHeldInput(event: DisplayInputEvent): boolean {
  return event.kind === "pointer" || event.kind === "mouse"
    ? event.phase === "up" || event.phase === "cancel"
    : event.kind === "key" && event.action === "up";
}
/**
 * A lane holds at most this many unanswered batches. A batch of releases only has room beyond
 * it, so a press is never stranded by a full lane, and that room is itself bounded: a person
 * holds at most a few modifiers, keys and buttons at once.
 */
const displayInputLane = 128;
const displayReleaseRoom = 32;

type ViewerOptions = {
  readonly editing?: boolean;
  readonly displayCut?: boolean;
  readonly sharedInput?: boolean;
  readonly phoneOwnerControl?: boolean;
  readonly displayWindow?: boolean;
};
type ViewerAttachment = {
  handle: (message: DisplayViewerClientMessage, receivedAt?: number) => void;
  close: (trigger?: string, code?: number) => void;
};
const detached: ViewerAttachment = { handle: () => undefined, close: () => undefined };

export class DisplayStreamHub {
  readonly #options: DisplayStreamHubOptions;
  readonly #streams = new Map<DisplayStreamId, Stream>();
  readonly #byTarget = new Map<string, Stream>();
  /** Mac window control lanes by exact capture target key. */
  readonly #controls = new Map<string, MacControl>();
  readonly #unsubscribe: () => void;
  readonly #now: () => number;
  #timer: NodeJS.Timeout | undefined;
  #timerAt = Infinity;
  #sweeping = false;
  #closed = false;
  readonly #inputRevisions = new Map<ComputerTargetId, number>();
  constructor(options: DisplayStreamHubOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#unsubscribe = options.nativeCaptures.subscribe((targetKey) => {
      const control = this.#controls.get(targetKey);
      if (control) this.#follow(control);
    });
  }

  hasStreamForDevice(deviceId: DeviceId): boolean {
    for (const stream of this.#lanes()) if (stream.deviceId === deviceId) return true;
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
    const authorization =
      typeof runnerId === "string" ? { deviceId: DeviceIdSchema.parse(runnerId) } : runnerId;
    // A renewed fence changes the target map key without detaching the runner. Check the
    // old lanes on admission and on the route's existing five-second authorization renewal.
    for (const lane of this.#lanes())
      if (lane.deviceId === authorization.deviceId && !this.#current(lane))
        this.#endUnavailable(lane, "Display fence ended");
    return authorization;
  }

  async attachViewer(
    source: DisplayProducerSource,
    actor: UserId,
    socket: WebSocket,
    options: ViewerOptions = {},
  ): Promise<ViewerAttachment> {
    const authorization = await this.authorize(source, actor);
    const runnerId = authorization.deviceId;
    if (socket.readyState !== socket.OPEN) return detached;
    const live = this.#options.computerApps.displayStream(runnerId);
    if (!live) {
      socket.close(displayViewerCloseCodes.tryAgain, "Display stream unavailable");
      return detached;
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
      return detached;
    }
    if (live.mac || live.nativeWindow)
      return await this.#attachControl(source, actor, socket, options, runnerId, live);
    if (socket.readyState !== socket.OPEN || !this.#sourceLive(source, actor, runnerId))
      return detached;
    let authorized = source.kind === "task-session";
    const inputRevision = this.#inputRevisions.get(runnerId);
    if (source.kind === "owner-view" && live.phoneOwnerControl === 1) {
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
      return detached;
    }
    const key = `${runnerId}:${live.route?.generation ?? "self"}:${JSON.stringify(live.fence)}:main`;
    let stream = this.#byTarget.get(key);
    if (stream && !this.#current(stream)) {
      this.#endUnavailable(stream, "Display stream ended");
      stream = undefined;
    }
    if (!this.#sourceLive(source, actor, runnerId)) {
      socket.close(displayViewerCloseCodes.ended, "Display authority ended");
      return detached;
    }
    const machineStreams = [...this.#streams.values()].filter(
      (entry) => entry.deviceId === runnerId,
    );
    if (
      machineStreams.reduce((count, entry) => count + entry.viewers.size, 0) >= displayMaxViewers
    ) {
      socket.close(displayViewerCloseCodes.tryAgain, "Too many display viewers");
      return detached;
    }
    const joining = stream !== undefined;
    let start: HostIntegrationsOperation | null = null;
    if (!stream) {
      const streamId = DisplayStreamIdSchema.parse(`dsp_${randomUUID()}`);
      const issued = this.#options.authenticator.issueDisplayDataTicket({
        fence: live.fence,
        display: "main",
        streamId,
      });
      stream = {
        ...(live.displayProfile === 1 ? { displayProfile: 1 as const } : {}),
        maxBitrate: null,
        bitrateAt: -Infinity,
        bitrateRetryAt: Infinity,
        ...(live.sharedInput === 1 ? { sharedInput: 1 as const } : {}),
        ...(live.editingVersion === 1 ? { editingVersion: 1 as const } : {}),
        ...(live.displayCut === 1 ? { displayCut: 1 as const } : {}),
        ...(live.phonePower === 1 ? { phonePower: 1 as const } : {}),
        ...(live.phoneOwnerControl === 1 ? { phoneOwnerControl: 1 as const } : {}),
        pendingPower: new Map(),
        authorities: new Map(),
        key,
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
      this.#byTarget.set(key, stream);
      this.#options.onState?.(runnerId, streamId, stream.state);
      start = {
        ...stream.fence,
        ...routeTarget(stream.route),
        type: "host.integrations.display.start",
        ...(live.displayProfile === 1 ? { displayProfile: 1 as const, maxBitrate: null } : {}),
        ...(live.sharedInput === 1 ? { sharedInput: 1 as const } : {}),
        ...(live.editingVersion === 1 ? { editingVersion: 1 as const } : {}),
        ...(live.displayCut === 1 ? { displayCut: 1 as const } : {}),
        display: "main",
        revision: 0,
        sources: [source],
        streamId,
        dataTicket: issued.ticket,
        maxLongSide: displayDefaultMaxLongSide,
        maxFps: displayDefaultMaxFps,
      };
    }
    const attached = stream;
    if (
      this.#streams.get(attached.streamId) !== attached ||
      socket.readyState !== socket.OPEN ||
      !this.#sourceLive(source, actor, runnerId)
    ) {
      socket.close(displayViewerCloseCodes.ended, "Display authority ended");
      this.#armSweep();
      return detached;
    }
    attached.stopAt = null;
    const viewer = this.#viewer(source, actor, socket, options, authorized);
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
    this.#armSweep();
    const close = (trigger = "detach", code?: number) => {
      if (!attached.viewers.delete(viewer)) return;
      this.#viewerRemoved(attached, viewer, viewer.removalTrigger ?? trigger, code);
      this.#demand(attached);
      if (attached.viewers.size === 0) attached.stopAt = this.#now() + displayDemandGraceMs;
      this.#armSweep();
    };
    socket.once("close", (code) => close("socket-close", code));
    socket.once("error", () => close("socket-error"));
    return {
      handle: (message, receivedAt = performance.now()) =>
        this.#viewerMessage(attached, viewer, message, receivedAt),
      close,
    };
  }

  /**
   * A Mac window's display socket carries control only: it resolves its source to the exact
   * capture target and follows that target's capture, which the media plane starts and stops.
   */
  async #attachControl(
    source: DisplayProducerSource,
    actor: UserId,
    socket: WebSocket,
    options: ViewerOptions,
    runnerId: ComputerTargetId,
    live: Exclude<ReturnType<ComputerAppHub["displayStream"]>, null | "unsupported">,
  ): Promise<ViewerAttachment> {
    const resolved = await this.#options.nativeCaptures
      .resolve({ ownerId: actor, runnerId, source })
      .catch(() => null);
    if (this.#closed) throw new OpensteerError({ code: "forbidden", message: "Host stopping" });
    if (socket.readyState !== socket.OPEN || !this.#sourceLive(source, actor, runnerId))
      return detached;
    if (!resolved) {
      this.#json(socket, {
        type: "display.state",
        state: "failed",
        reason: "target-unavailable",
        generation: 0,
        width: 0,
        height: 0,
      });
      socket.close(displayViewerCloseCodes.ended, "Window unavailable");
      return detached;
    }
    let authorized = false;
    const inputRevision = this.#inputRevisions.get(runnerId);
    if (source.kind === "owner-view" && resolved.target.editingVersion === 1) {
      try {
        authorized = authorizationMatches(
          await this.#options.computerViews.authorizeInput?.(source, actor),
          runnerId,
          live.route,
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
      !sameRunnerAuxiliaryFence(resolved.fence, live.fence) ||
      !sameDisplayRoute(current.route, live.route)
    ) {
      socket.close(displayViewerCloseCodes.ended, "Window fence ended");
      return detached;
    }
    let control = this.#controls.get(resolved.targetKey);
    if (control && !this.#current(control)) {
      this.#endUnavailable(control, "Display control ended");
      control = undefined;
    }
    if (socket.readyState !== socket.OPEN || !this.#sourceLive(source, actor, runnerId)) {
      socket.close(displayViewerCloseCodes.ended, "Display authority ended");
      return detached;
    }
    if (!control) {
      control = {
        target: resolved.target,
        capture: null,
        inputStreamId: null,
        pendingPower: new Map(),
        authorities: new Map(),
        key: resolved.targetKey,
        deviceId: runnerId,
        route: live.route,
        fence: live.fence,
        viewers: new Set(),
        state: { type: "display.state", state: "starting", generation: 0, width: 0, height: 0 },
        generation: 0,
        holder: null,
        holderSequence: -1,
        held: new Set(),
        inputSequence: 0,
        pending: new Map(),
      };
      this.#controls.set(control.key, control);
    }
    const attached = control;
    this.#follow(attached);
    const viewer = this.#viewer(source, actor, socket, options, authorized);
    attached.viewers.add(viewer);
    attached.authorities.set(displaySourceKey(source), { source, actor });
    this.#log(attached, "open");
    this.#viewerState(attached, viewer, attached.state);
    this.#armSweep();
    const close = (trigger = "detach", code?: number) => {
      if (!attached.viewers.delete(viewer)) return;
      this.#viewerRemoved(attached, viewer, viewer.removalTrigger ?? trigger, code);
      if (!attached.viewers.size) {
        this.#end(attached, displayViewerCloseCodes.ended, "Display control ended");
        return;
      }
      attached.authorities.clear();
      for (const remaining of attached.viewers)
        attached.authorities.set(displaySourceKey(remaining.source), {
          source: remaining.source,
          actor: remaining.actor,
        });
      this.#armSweep();
    };
    socket.once("close", (code) => close("socket-close", code));
    socket.once("error", () => close("socket-error"));
    return {
      handle: (message, receivedAt = performance.now()) =>
        this.#viewerMessage(attached, viewer, message, receivedAt),
      close,
    };
  }

  #viewer(
    source: DisplayProducerSource,
    actor: UserId,
    socket: WebSocket,
    options: ViewerOptions,
    authorized: boolean,
  ): Viewer {
    return {
      phoneOwnerControl: options.phoneOwnerControl === true,
      displayWindow: options.displayWindow === true,
      ackDelays: [],
      bitrate: new DisplayViewerBitrate(),
      sharedInput: options.sharedInput === true,
      authorized,
      inputSequence: -1,
      checkedAt: this.#now(),
      checking: false,
      editing: options.editing === true,
      displayCut: options.editing === true && options.displayCut === true,
      inputCounters: { operations: {}, refusals: {}, clipboard: {}, contextUpdates: 0 },
      source,
      actor,
      socket,
      outstanding: new Map(),
      discarded: [],
      bytes: 0,
      keyframeAt: -Infinity,
      keyframePending: false,
      waiting: true,
      replayIndex: null,
      replayThrough: null,
      slowSince: null,
      nextStallAt: -Infinity,
      lastReductionAt: -Infinity,
      recoverySample: null,
      deliveryEstimate: null,
    };
  }

  /**
   * Brings a Mac control lane to its target's capture as it is now: live at the generation of
   * the capture's current picture, else starting (the media plane tells viewers why there is no
   * picture). Returns that capture.
   */
  #follow(control: MacControl): NativeCapture | null {
    if (!this.#open(control)) return null;
    const capture = this.#options.nativeCaptures.capture(control.key);
    if (capture) control.capture = capture.streamId;
    const next: DisplayViewerState =
      capture?.generation != null
        ? {
            type: "display.state",
            state: "live",
            generation: capture.generation,
            width: 0,
            height: 0,
          }
        : {
            type: "display.state",
            state: "starting",
            generation: control.generation,
            width: 0,
            height: 0,
          };
    if (next.state === "live") control.generation = next.generation;
    this.#publishState(control, next);
    return capture;
  }

  claimDataSocket(ticket: string): DisplayDataTicketClaims {
    const claims = this.#options.authenticator.verifyDisplayDataTicket(ticket);
    const stream = this.#streams.get(claims.streamId);
    if (
      !stream ||
      stream.claimed ||
      stream.nonce !== claims.nonce ||
      claims.target !== undefined ||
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
    this.#end(stream, displayViewerCloseCodes.tryAgain, "Display data socket failed");
  }

  attachDataSocket(claims: DisplayDataTicketClaims, socket: WebSocket): void {
    const stream = this.#streams.get(claims.streamId);
    if (
      !stream ||
      !stream.claimed ||
      claims.target !== undefined ||
      stream.data ||
      stream.streamId !== claims.streamId ||
      !sameRunnerAuxiliaryFence(stream.fence, claims) ||
      stream.nonce !== claims.nonce ||
      !this.#current(stream)
    ) {
      if (stream && !this.#current(stream)) this.#endUnavailable(stream, "Display fence ended");
      socket.close(4003, "Display stream ended");
      return;
    }
    stream.data = socket;
    this.#armSweep();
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
            if (!this.#hasCredit(viewer, envelope.byteLength, false)) {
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
        this.#end(stream, displayViewerCloseCodes.tryAgain, "Invalid display media", 4002);
      } finally {
        this.#armSweep();
      }
    });
    const lost = () => {
      if (this.#streams.get(stream.streamId) !== stream) return;
      this.#end(stream, displayViewerCloseCodes.tryAgain, "Display data socket ended");
    };
    socket.once("error", lost);
    socket.once("close", lost);
  }

  handlePhoneEvent(runnerId: ComputerTargetId, event: PhoneEvent): void {
    const stream = this.#streams.get(event.streamId);
    if (!stream) {
      this.#controlEvent(runnerId, event);
      return;
    }
    if (
      stream.deviceId !== runnerId ||
      (stream.route?.relayed &&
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
    if (event.type === "runner.integrations.mac-owner.event") return;
    if (event.type === "runner.integrations.display.editing") {
      if (stream.editingVersion === 1)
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
      this.#sourceChanged(stream, event.source);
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
    if (event.state === "failed" && event.reason === "data-socket-failed") {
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
    if (event.state === "failed" || event.state === "stopped")
      this.#end(stream, displayViewerCloseCodes.ended, "Display stopped");
    this.#armSweep();
  }

  /** A Mac capture's event reaches the control lane following that capture. */
  #controlEvent(runnerId: ComputerTargetId, event: PhoneEvent): void {
    let control: MacControl | undefined;
    for (const entry of this.#controls.values())
      if (entry.deviceId === runnerId && entry.capture === event.streamId) control = entry;
    if (!control) return;
    if (!this.#current(control) || !sameRunnerAuxiliaryFence(control.fence, event)) {
      this.#endUnavailable(control, "Display fence ended");
      return;
    }
    if (event.type === "runner.integrations.mac-owner.event") {
      this.#inputEvent(control, event.message, undefined, event.source);
      return;
    }
    if (event.type === "runner.integrations.display.source-changed") {
      this.#sourceChanged(control, event.source);
      return;
    }
    // The native media provider owns the capture: it ends an owner view whose source ended.
    if (event.type === "runner.integrations.display.source-ended")
      this.#endSource(control, event.source, event.reason);
  }

  /** A source whose window moved leaves this lane; its viewers reconnect and resolve again. */
  #sourceChanged(stream: Lane, source: DisplayProducerSource): void {
    stream.authorities.delete(displaySourceKey(source));
    for (const viewer of stream.viewers) {
      if (displaySourceKey(viewer.source) !== displaySourceKey(source)) continue;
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
    if (stream.target) {
      this.#armSweep();
      if (!stream.viewers.size)
        this.#end(stream, displayViewerCloseCodes.tryAgain, "Window target changed");
      return;
    }
    this.#demand(stream);
    if (!stream.viewers.size) stream.stopAt = this.#now() + displayDemandGraceMs;
    this.#armSweep();
  }

  /**
   * Records and relays the lane's state, unless it already is that state: a
   * phone's late announcement of a generation the Host made live from its media
   * must not reach viewers as a second, replay-less state.
   */
  #publishState(stream: Lane, next: DisplayViewerState): void {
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
    if (!stream.target) this.#options.onState?.(stream.deviceId, stream.streamId, next);
    this.#log(
      stream,
      next.state === "live" && !stream.target && !stream.firstKey
        ? "first-frame"
        : next.state === "protected"
          ? "suppressed"
          : next.state,
      next.reason,
    );
    for (const viewer of stream.viewers) this.#viewerState(stream, viewer, next);
  }

  #viewerState(stream: Lane, viewer: Viewer, state: DisplayViewerState): void {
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
      ...(viewer.displayCut && stream.displayCut === 1 ? { displayCut: 1 } : {}),
      ...(viewer.editing &&
      (stream.editingVersion === 1 ||
        (viewer.source.kind === "owner-view" && stream.target?.editingVersion === 1))
        ? { editingVersion: 1 }
        : {}),
    });
  }

  #viewerMessage(
    stream: Lane,
    viewer: Viewer,
    message: DisplayViewerClientMessage,
    receivedAt: number,
  ): void {
    if (
      viewer.socket.readyState !== viewer.socket.OPEN ||
      !stream.viewers.has(viewer) ||
      !this.#viewerLive(stream, viewer)
    )
      return;
    if (!this.#current(stream)) return this.#endUnavailable(stream, "Display fence ended");
    if (
      message.type === "display.viewport" ||
      message.type === "display.keyframe" ||
      message.type === "display.ack"
    ) {
      // A Mac window's picture and its decoder feedback travel on the media plane.
      if (!stream.target) {
        this.#pictureMessage(stream, viewer, message);
        this.#armSweep();
      }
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
      const release = this.#options.admitInput ? this.#options.admitInput() : () => undefined;
      // Released here on every path unless handed to `#send`, which then owns it.
      let held = release;
      try {
        if (
          stream.target ||
          !release ||
          !this.#powerAvailable(stream, viewer) ||
          stream.pendingPower.size >= 128
        ) {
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
        held = undefined;
        this.#send(
          stream,
          {
            ...stream.fence,
            type: "host.integrations.display.power",
            streamId: stream.streamId,
            source: viewer.source,
            sequence,
            action: message.action,
          },
          release,
        );
        return;
      } finally {
        held?.();
      }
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
    // Input reaches only the capture live for this exact target now, at its picture's generation.
    const capture = stream.target ? this.#follow(stream) : null;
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
    const release =
      releaseOnly || !this.#options.admitInput ? () => undefined : this.#options.admitInput();
    // Released here on every path unless handed to `#send`, which then owns it.
    let held = release;
    try {
      let reason =
        stream.inputClosed ||
        !release ||
        !this.#inputAvailable(stream, viewer) ||
        stream.state.state !== "live" ||
        expired
          ? "unavailable"
          : message.geometry !== stream.generation
            ? "stale"
            : stream.target &&
                !capture?.sources.some(
                  (source) => displaySourceKey(source) === displaySourceKey(viewer.source),
                )
              ? // The helper takes owner input only for a source its capture serves.
                "unavailable"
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
      if (stream.target) {
        if (!capture || viewer.source.kind !== "owner-view") return;
        stream.inputStreamId = capture.streamId;
        held = undefined;
        this.#send(
          stream,
          {
            ...stream.fence,
            type: "host.integrations.mac-owner.input",
            ...(timeoutMs === undefined ? {} : { timeoutMs }),
            streamId: capture.streamId,
            source: viewer.source,
            geometry: message.geometry,
            sequence,
            events: message.events,
          },
          release,
        );
      } else {
        if (viewer.source.kind === "task-session")
          this.#options.computerUse.noteOwnerActivity(viewer.source.sessionId);
        held = undefined;
        this.#send(
          stream,
          {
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
          },
          release,
        );
      }
    } finally {
      held?.();
    }
  }

  #pictureMessage(
    stream: Stream,
    viewer: Viewer,
    message: Extract<
      DisplayViewerClientMessage,
      { type: "display.viewport" | "display.keyframe" | "display.ack" }
    >,
  ): void {
    if (message.type === "display.viewport") return;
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
      viewer.bytes = 0;
      viewer.recoverySample = null;
      viewer.replayIndex = null;
      viewer.replayThrough = null;
      viewer.waiting = true;
      if (!this.#replay(stream, viewer) && stream.state.state === "live") this.#refresh(stream);
      return;
    }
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
      viewer.nextStallAt = -Infinity;
      const before = viewer.bitrate.cap ?? Infinity;
      viewer.bitrate.ack(at, acknowledgedBytes, delay, viewer.ackDelays[0]!.delay);
      if ((viewer.bitrate.cap ?? Infinity) < before) viewer.lastReductionAt = at;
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
  }

  #inputAuthorization(stream: Lane, viewer: Viewer, authorized: boolean): void {
    if (!stream.viewers.has(viewer) || !this.#open(stream) || viewer.authorized === authorized)
      return;
    viewer.authorized = authorized;
    if (!authorized && stream.holder === viewer) this.#resetInput(stream);
    if (!stream.target) this.#demand(stream);
    this.#armSweep();
    this.#viewerState(stream, viewer, stream.state);
  }

  #inputAvailable(stream: Lane, viewer: Viewer): boolean {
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

  #powerAvailable(stream: Lane, viewer: Viewer): boolean {
    return (
      stream.phoneOwnerControl === 1 &&
      (!stream.route?.relayed || stream.phonePower === 1) &&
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
    for (const stream of this.#lanes()) {
      if (stream.deviceId !== runnerId) continue;
      for (const viewer of stream.viewers)
        if (viewer.source.kind === "owner-view") this.#inputAuthorization(stream, viewer, false);
    }
  }

  #resetInput(stream: Lane): void {
    const holder = stream.holder;
    if (!holder) return;
    stream.holder = null;
    stream.held.clear();
    if (stream.target) {
      if (holder.source.kind === "owner-view" && stream.inputStreamId)
        this.#send(stream, {
          ...stream.fence,
          type: "host.integrations.mac-owner.input-reset",
          streamId: stream.inputStreamId,
          source: holder.source,
        });
    } else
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
    stream: Lane,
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
      // lane's receipt allowance never counts work that is no longer owed.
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
  #hasCredit(viewer: Viewer, bytes: number, replay = false): boolean {
    return (
      (replay ||
        (viewer.displayWindow
          ? viewer.outstanding.size < displayViewerWindowFrames && this.#withinCreditAge(viewer)
          : viewer.outstanding.size < displayViewerCreditFrames)) &&
      (viewer.outstanding.size === 0 || viewer.bytes + bytes <= displayViewerCreditBytes)
    );
  }
  #withinCreditAge(viewer: Viewer): boolean {
    return this.#now() < this.#creditExpiresAt(viewer);
  }
  #creditExpiresAt(viewer: Viewer): number {
    const now = this.#now();
    while (viewer.ackDelays[0] && now - viewer.ackDelays[0].at >= 10_000) viewer.ackDelays.shift();
    const oldest = viewer.outstanding.values().next().value;
    const base = viewer.ackDelays[0]?.delay ?? 400;
    return oldest ? Math.floor(oldest.sentAt + Math.min(1_500, base + 250)) + 1 : Infinity;
  }
  #stall(stream: Stream, viewer: Viewer): void {
    const now = this.#now();
    const oldest = viewer.outstanding.values().next().value;
    const queued = oldest
      ? Math.max(0, now - oldest.sentAt - (viewer.ackDelays[0]?.delay ?? 400))
      : 0;
    const before = viewer.bitrate.cap ?? Infinity;
    viewer.bitrate.stall(now, queued, oldest?.sentAt ?? now);
    if ((viewer.bitrate.cap ?? Infinity) < before) viewer.lastReductionAt = now;
    // DisplayViewerBitrate confirms 500 ms of queue and holds cuts for two seconds.
    // If neither can change the cap, only a newer delivery can confirm the stall.
    if (oldest && !this.#withinCreditAge(viewer)) {
      const retryAt = Math.max(now - queued + 500, viewer.lastReductionAt + 2_000);
      viewer.nextStallAt = retryAt > now ? retryAt : Infinity;
    }
    this.#bitrate(stream);
  }
  #sendFrame(viewer: Viewer, frame: CachedFrame): void {
    if (!viewer.outstanding.size) viewer.nextStallAt = -Infinity;
    viewer.outstanding.set(frame.sequence, {
      bytes: frame.bytes.byteLength,
      sentAt: this.#now(),
    });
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
    const budget = fresh ? estimate.bytesPerMs * displayReplayBudgetMs : Infinity;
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
  *#lanes(): Iterable<Lane> {
    yield* this.#streams.values();
    yield* this.#controls.values();
  }
  #open(stream: Lane): boolean {
    return stream.target
      ? this.#controls.get(stream.key) === stream
      : this.#streams.get(stream.streamId) === stream;
  }
  #current(stream: Lane): boolean {
    const live = this.#options.computerApps.displayStream(stream.deviceId);
    return (
      !this.#closed &&
      this.#open(stream) &&
      live !== null &&
      live !== "unsupported" &&
      sameRunnerAuxiliaryFence(live.fence, stream.fence) &&
      sameDisplayRoute(live.route, stream.route)
    );
  }
  /** `handedOff` runs once the computer took it or it could not be sent. */
  #send(stream: Lane, message: HostIntegrationsOperation, handedOff?: () => void): void {
    let sending: Promise<boolean>;
    try {
      sending = this.#options.computerApps.sendDisplay(stream.fence, {
        ...message,
        ...routeTarget(stream.route),
      });
    } catch (error) {
      sending = Promise.reject(error);
    }
    void sending
      .finally(() => handedOff?.())
      .then((sent) => {
        if (!sent)
          this.#end(stream, displayViewerCloseCodes.tryAgain, "Display command could not be sent");
      })
      .catch(() => {
        this.#end(stream, displayViewerCloseCodes.tryAgain, "Display command could not be sent");
      });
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
  #inputCheckAt(stream: Lane, viewer: Viewer): number {
    return (stream.target?.editingVersion === 1 || stream.phoneOwnerControl === 1) &&
      viewer.source.kind === "owner-view" &&
      viewer.sharedInput &&
      !viewer.checking &&
      this.#options.computerViews.authorizeInput
      ? viewer.checkedAt + 5_000
      : Infinity;
  }

  // Session/view ends and runner/driver loss are pushed. Every delivery still checks
  // the live source and fence, and the viewer route independently renews authorization.
  #armSweep(afterSweep = false): void {
    if (this.#closed || this.#sweeping) return;
    let at = Infinity;
    for (const stream of this.#lanes()) {
      let waiting = false;
      for (const viewer of stream.viewers) {
        // Attach and async authorization completion. Mac controls have no picture deadlines.
        at = Math.min(at, this.#inputCheckAt(stream, viewer));
        if (stream.target || viewer.removalTrigger) continue;
        // Frame admission, replay, key requests and ACKs change credit and progress.
        if (viewer.slowSince !== null)
          at = Math.min(at, viewer.slowSince + displaySlowViewerCloseMs);
        if (!viewer.waiting) continue;
        waiting = true;
        if (viewer.displayWindow && viewer.outstanding.size)
          at = Math.min(at, Math.max(this.#creditExpiresAt(viewer), viewer.nextStallAt));
      }
      if (stream.target) continue;
      // Viewer/data attach, demand changes and detach, bitrate recovery after ACK.
      at = Math.min(
        at,
        stream.data ? Infinity : stream.expiresAt,
        stream.resumeDeadline ?? Infinity,
        stream.stopAt ?? Infinity,
        stream.bitrateRetryAt,
      );
      // Media, replay, viewer feedback and phone state can arm or retire a coalesced refresh.
      if (stream.refreshPendingAt !== null) {
        if (!waiting && this.#cachedDeltaBytes(stream) <= displayGopRefreshBytes)
          stream.refreshPendingAt = null;
        else if (stream.state.state === "live" || stream.state.state === "warming")
          at = Math.min(at, stream.refreshPendingAt);
      }
    }
    if (at === this.#timerAt) return;
    clearTimeout(this.#timer);
    this.#timerAt = at;
    this.#timer = undefined;
    if (at === Infinity) return;
    // A condition that survived its own sweep must not turn into a 1 ms retry loop.
    const delay = Math.ceil(at - this.#now());
    this.#timer = setTimeout(
      () => {
        this.#timer = undefined;
        this.#timerAt = Infinity;
        this.sweep();
      },
      // The clock can be set, so it is looked at again within a minute.
      delay <= 0 ? (afterSweep ? 100 : 1) : Math.min(delay, 60_000),
    );
    this.#timer.unref();
  }
  sweep(): void {
    this.#sweeping = true;
    try {
      this.#sweepDue();
    } finally {
      this.#sweeping = false;
      this.#armSweep(true);
    }
  }

  #sweepDue(): void {
    for (const stream of this.#lanes()) {
      if (!this.#current(stream)) {
        this.#endUnavailable(stream, "Display session ended");
        continue;
      }
      for (const viewer of stream.viewers) this.#viewerLive(stream, viewer);
      if (!stream.target) this.#bitrate(stream);
      for (const viewer of stream.viewers) {
        // Every owner viewer that can type is rechecked, idle or not, so a
        // granted or removed approval reaches it without a reconnect.
        if (this.#now() < this.#inputCheckAt(stream, viewer) || viewer.source.kind !== "owner-view")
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
            this.#armSweep();
          });
      }
      for (const { source, actor } of stream.authorities.values())
        if (!this.#sourceLive(source, actor, stream.deviceId))
          this.#endSource(
            stream,
            source,
            source.kind === "task-session" ? "session-ended" : "owner-ended",
          );
      if (stream.target) continue;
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
          this.#cachedDeltaBytes(stream) > displayGopRefreshBytes) &&
        this.#now() >= stream.refreshPendingAt
      )
        this.#refresh(stream);
      else if (
        ![...stream.viewers].some((viewer) => viewer.waiting) &&
        this.#cachedDeltaBytes(stream) <= displayGopRefreshBytes
      )
        stream.refreshPendingAt = null;
    }
  }
  #sourceLive(source: DisplayProducerSource, actor: UserId, runnerId: ComputerTargetId): boolean {
    return source.kind === "task-session"
      ? this.#options.computerUse.isDisplaySessionLive(source.sessionId, runnerId, source.appKey)
      : this.#options.computerViews.isDisplayLive(source, actor, runnerId);
  }
  #viewerLive(stream: Lane, viewer: Viewer): boolean {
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
    stream.bitrateRetryAt = Infinity;
    if (stream.displayProfile !== 1) return false;
    const caps = [...stream.viewers].flatMap((viewer) =>
      viewer.displayWindow && viewer.bitrate.cap !== null ? [viewer.bitrate.cap] : [],
    );
    const cap = caps.length ? Math.min(...caps) : null;
    if (cap === stream.maxBitrate) return false;
    const decreasing = cap !== null && (stream.maxBitrate === null || cap < stream.maxBitrate);
    if (
      !decreasing &&
      cap !== null &&
      stream.maxBitrate !== null &&
      Math.abs(cap - stream.maxBitrate) / stream.maxBitrate < 0.15
    )
      return false;
    if (!decreasing && this.#now() - stream.bitrateAt < 2_000) {
      stream.bitrateRetryAt = stream.bitrateAt + 2_000;
      return false;
    }
    stream.maxBitrate = cap;
    stream.bitrateAt = this.#now();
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
    if (sources.length) {
      stream.stopAt = null;
      stream.authorities.clear();
      for (const viewer of stream.viewers)
        stream.authorities.set(displaySourceKey(viewer.source), {
          source: viewer.source,
          actor: viewer.actor,
        });
    }
    const inputSources = stream.phoneOwnerControl === 1 ? this.#inputSources(stream) : undefined;
    this.#updateBitrate(stream);
    const maxBitrate = stream.displayProfile === 1 ? stream.maxBitrate : undefined;
    const key = JSON.stringify({ sources, inputSources, maxBitrate });
    if (stream.demandKey === key) return;
    stream.demandKey = key;
    if (!sources.length) {
      this.#clearCache(stream);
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
    } else if (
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
    });
  }
  #log(stream: Lane, transition: string, reason?: string): void {
    const details = {
      transition,
      reason: reason ?? transition,
      machineId: stream.deviceId,
      streamId: stream.target ? stream.capture : stream.streamId,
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
    stream: Lane,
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
      streamId: stream.target ? stream.capture : stream.streamId,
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
  #endSource(stream: Lane, source: DisplayProducerSource, reason: DisplayStreamReason): void {
    if (!this.#open(stream)) return;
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
    if (!stream.target) this.#demand(stream);
    this.#armSweep();
  }
  endSession(sessionId: ComputerUseSessionId): void {
    for (const stream of this.#lanes())
      for (const { source } of stream.authorities.values())
        if (source.kind === "task-session" && source.sessionId === sessionId)
          this.#endSource(stream, source, "session-ended");
  }

  // An unavailable owner view stays listed for retry, but its old input lane is over.
  ownerViewUnavailable(
    viewId: ComputerViewId,
    generation: number,
    reason: DisplayStreamReason,
  ): void {
    for (const lane of this.#lanes())
      this.#endSource(lane, { kind: "owner-view", viewId, generation }, reason);
  }

  routeChanged(runnerId: RunnerId): void {
    for (const lane of this.#lanes()) {
      if ((lane.route?.runnerId ?? lane.deviceId) !== runnerId) continue;
      if (!this.#current(lane)) this.#endUnavailable(lane, "Display fence ended");
    }
  }

  endOwnerView(
    viewId: ComputerViewId,
    generation: number,
    reason: "closed" | "expired" | "revoked" | "disconnected" | "host-restarted",
  ): void {
    for (const stream of this.#lanes())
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
    for (const stream of this.#lanes())
      if (sameDeviceDriver(stream.route, binding))
        this.#end(stream, displayViewerCloseCodes.ended, "Device driver changed", 4003);
  }

  forgetDevice(deviceId: ComputerTargetId): void {
    this.withdrawOwnerInput(deviceId);
    for (const stream of this.#lanes())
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
    for (const stream of this.#lanes())
      if (stream.route?.runnerId === runnerId || (!stream.route && stream.deviceId === runnerId))
        this.#end(
          stream,
          code,
          reason === "device-restarting" ? "The device is restarting." : "Phone disconnected",
          4003,
          reason === "device-restarting" ? reason : undefined,
        );
  }

  #endUnavailable(stream: Lane, reason: string): void {
    const code =
      stream.target || this.#options.computerApps.displayStream(stream.deviceId) === "unsupported"
        ? displayViewerCloseCodes.ended
        : displayViewerCloseCodes.tryAgain;
    this.#end(stream, code, reason, 4003);
  }

  /**
   * Ends a lane. A viewer the Host closes for good first learns how it ended:
   * the phone's own final state can lose the race to its session's end, which
   * reaches the Host by another path.
   */
  #end(
    stream: Lane,
    code: number,
    reason: string,
    dataCode = code,
    ended?: DisplayStreamReason,
  ): void {
    if (!this.#open(stream)) return;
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
    if (stream.target) this.#controls.delete(stream.key);
    else {
      this.#streams.delete(stream.streamId);
      if (this.#byTarget.get(stream.key) === stream) this.#byTarget.delete(stream.key);
    }
    this.#armSweep();
    this.#resetInput(stream);
    if (!stream.target) {
      this.#send(stream, {
        ...stream.fence,
        type: "host.integrations.display.stop",
        display: "main",
        streamId: stream.streamId,
      });
      stream.data?.close(dataCode, reason);
    }
    for (const viewer of stream.viewers) {
      stream.viewers.delete(viewer);
      this.#viewerRemoved(stream, viewer, "end", code, endReason);
      viewer.socket.close(code, reason);
    }
    stream.viewers.clear();
  }
  close(): void {
    if (this.#closed) return;
    this.#unsubscribe();
    for (const stream of this.#lanes())
      this.#end(stream, displayViewerCloseCodes.hostShutdown, "Host stopping");
    this.#closed = true;
    clearTimeout(this.#timer);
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
