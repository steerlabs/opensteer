import { deviceDriverKey } from "../host/device-projection.js";
import type { NativeViewerSource } from "../host/surfaces.js";
import {
  DisplayInputEventSchema,
  trackHeldDisplayInput,
  displaySourceKey,
  displayInputPatienceMs,
  DisplayClientDiagnosticSchema,
  type DisplayClientDiagnostic,
  DisplayViewerClientMessageSchema,
  DisplayViewerServerMessageSchema,
  decodeDisplayViewerFrame,
  displayRefreshCoalescingMs,
  displayViewerCloseCodes,
  isRetryableDisplayViewerClose,
  type DisplayInputEvent,
  type DisplayViewerClientMessage,
  type DisplayViewerFrameHeader,
  type DisplayViewerServerMessage,
  type DisplayViewerState,
} from "@opensteer/protocol/display-stream";
import {
  computerUseSessionAppKey,
  computerUseSessionApps,
  type MachineSummary,
} from "@opensteer/protocol";
import type { HostClient, HostSnapshot } from "../host/client.js";
import type { WebSocketClient } from "../host/host-session-client.js";
import { canWatchComputer } from "./computer-reasons.js";
import type { DisplayUnavailableReason } from "./computer-watch-status.js";

/** The contract's bound on one input batch (`DisplayInputEventsSchema`). */
export const maxDisplayInputEvents = 64;
/**
 * Wire size bound for one client `display.input` batch. Leaves 256 bytes under the Mac helper's
 * 128 KiB `OwnerInputAdmission.maxBytes` for `MacOwnerInput.InputParams` (`streamId` + `source`).
 */
export const maxDisplayInputBytes = 128 * 1_024 - 256;
const utf8Encoder = new TextEncoder();

/** Thrown before sending when a single event or atomic batch exceeds the wire size bound (A4). */
export class DisplayInputTooLargeError extends Error {}
/** Viewer JSON is a state or editing line; anything near this is not one. */
const maxServerTextCharacters = 256 * 1_024;
const retryBaseMs = 300;
const retryMaxMs = 12_000;
/**
 * How many times a lost decoder asks for a keyframe, one coalescing interval
 * apart while the stream is live, before the view says it cannot recover.
 */
const keyframeRequests = 6;

/** One exact task or owner authority through which a reader watches a phone. */
export interface ComputerDisplayTarget {
  /** Deployment, reader and phone identity; any change creates a different pooled socket. */
  readonly scope: string;
  readonly editing?: 1;
  readonly source: NativeViewerSource;
}

export function computerDisplayTargetKey(target: ComputerDisplayTarget): string {
  const source = target.source;
  const key = JSON.stringify(
    source.kind === "task-session"
      ? [target.scope, source.kind, source.sessionId, source.appKey ?? null]
      : [target.scope, source.kind, source.viewId, source.generation],
  );
  return target.editing === 1 ? `${key}:editing=1` : key;
}

/** One H.264 access unit, held by a view until its decoder is done with it. */
export interface DisplayFrame {
  /**
   * The socket that delivered it. A new socket may join a new stream whose
   * generations and sequences start over, so a decoder starts over with it.
   */
  readonly connection: number;
  readonly header: DisplayViewerFrameHeader;
  readonly payload: Uint8Array;
  /**
   * A cached frame older than its replay's `replayThrough`: decode it so the
   * frames after it decode, but never show it, so catching up plays nothing stale.
   */
  readonly replayed: boolean;
  /** Includes the visible tail frame when admitting a cached decode chain. */
  readonly replayWindow?: boolean;
  /**
   * The decoder took this frame off its submission queue, or the view dropped it. The Host
   * gets the frame's credit back once every view is done; repeats are ignored.
   */
  done(): void;
}

export interface DisplaySnapshot {
  /**
   * `waiting` is the backoff after a transient close; `closed` follows a
   * terminal one, and nothing reconnects until every view has let go.
   */
  readonly connection: "connecting" | "open" | "waiting" | "closed";
  /**
   * The last socket's close code: terminal while `closed`, where with `display`
   * it says how the stream ended; otherwise why the next socket is coming.
   */
  readonly closeCode: number | null;
  /** The Host's latest word on the stream, kept across reconnects so it still says why. */
  readonly display: DisplayViewerState | null;
  readonly input: "available" | "unavailable";
  readonly power: "available" | "unavailable";
  /** Repeated keyframe requests went unanswered while live; a keyframe clears it. */
  readonly keyframeFailed: boolean;
}

export type DisplayEditingMessage = Exclude<
  DisplayViewerServerMessage,
  { type: "display.state" | "display.power.result" }
>;

/**
 * One view's hold on a pooled display socket. A phone's socket carries its picture and its
 * control. A Mac window's carries control alone (input, editing, clipboard): its picture comes
 * over the media plane (`MediaLinkClient`), so the lease takes no frames, asks for no keyframe and
 * says no viewport, and its input names the picture the view drew by that picture's
 * `geometryRevision`.
 */
export interface DisplayLease {
  getSnapshot(): DisplaySnapshot;
  subscribe(listener: () => void): () => void;
  /**
   * Frames arrive in stream order; each must be marked done exactly when its decoder is. A Mac
   * window's lease has none.
   */
  onFrame(listener: (frame: DisplayFrame) => void): () => void;
  /** Private editing context, batch receipts and copy results; never replayed. */
  onEditingMessage(listener: (message: DisplayEditingMessage) => void): () => void;
  resetInput(): void;
  power(action: "wake" | "lock"): boolean;
  /**
   * Sends input in picture `geometry` while input is available, in batches the
   * contract allows. False otherwise; events are dropped, never queued. For a Mac
   * window, `geometry` is the `geometryRevision` of the media picture the view drew.
   */
  input(
    geometry: number,
    events: readonly DisplayInputEvent[],
    onSequence?: (sequence: number) => void,
    options?: { readonly atomic?: boolean; readonly inputDeadline?: number },
  ): boolean;
  /** The largest picture this view shows; nothing for a Mac window, whose picture is media's. */
  viewport(maxLongSide: number): void;
  /**
   * The decoder lost its state: asks the Host for a decodable start, and
   * again each coalescing interval while live until a keyframe arrives, a
   * bounded number of times. A socket that is not open carries no request;
   * the next one's join replay starts at a keyframe anyway. Nothing for a Mac window.
   */
  requestKeyframe(): void;
  /** Releases held input; the last view closes the socket. */
  release(): void;
}

const emptySnapshot: DisplaySnapshot = {
  connection: "connecting",
  closeCode: null,
  display: null,
  input: "unavailable",
  power: "unavailable",
  keyframeFailed: false,
};

interface LeaseState {
  readonly editingMessages: Set<(message: DisplayEditingMessage) => void>;
  maxLongSide: number | null;
  readonly frames: Set<(frame: DisplayFrame) => void>;
  readonly listeners: Set<() => void>;
}

/** A delivered frame's credit, returned once no view still holds the frame. */
interface Credit {
  readonly sequence: number;
  readonly holders: Set<LeaseState>;
}

interface Connection {
  readonly id: number;
  confirmed: boolean;
  readonly socket: WebSocketClient;
  /** Unreturned credits in stream order; the Host returns credit cumulatively. */
  readonly credits: Credit[];
  sequence: number;
  generation: number;
  /** The end of the replay announced on this socket, until a frame reaches it. */
  replayThrough: number | null;
  /**
   * A replay was announced: cached frames keep their original sequences, so
   * the next frame may restart at or below what this socket already carried.
   */
  replayRestarts: boolean;
  /** A keyframe request awaiting its keyframe: how often it was asked, and the next ask. */
  keyframe: { attempts: number; timer: ReturnType<typeof setTimeout> | null } | null;
  /** A frame reached this socket. */
  framed: boolean;
}

interface Entry {
  readonly key: string;
  readonly target: ComputerDisplayTarget;
  readonly leases: Set<LeaseState>;
  connection: Connection | null;
  timer: ReturnType<typeof setTimeout> | null;
  attempt: number;
  snapshot: DisplaySnapshot;
  /**
   * What this client's viewer still holds on the display, and the view whose
   * press it is. Views share one viewer at the Host, so another view's input
   * waits for that press to lift and only its holder may reset it.
   */
  readonly held: Set<string>;
  holder: LeaseState | null;
  /** The sequence of the holder's latest batch; its refusal means nothing is held. */
  holderSequence: number;
  /** Increases for every batch this client sends the session, across sockets. */
  inputSequence: number;
  disposed: boolean;
  autoWake: boolean;
  /** A Mac window's control-only socket, once known (`DisplayStreams.#macWindow`). */
  macWindow: boolean | null;
}

type Received =
  | { readonly kind: "message"; readonly message: DisplayViewerServerMessage }
  | {
      readonly kind: "frame";
      readonly header: DisplayViewerFrameHeader;
      readonly payload: Uint8Array;
      readonly replayed: boolean;
      readonly replayWindow: boolean;
    };

/**
 * One viewer socket per exact authority, shared by every view of it in this
 * client. A tile beside the open phone costs one Host viewer; task and owner
 * authorities keep separate sockets while the Host shares their producer.
 *
 * Credit is the flow control: a frame is acknowledged only once each view
 * that received it has decoded or dropped it, in stream order. A transient
 * close is retried with backoff while any view remains, and starts with
 * input unavailable: input is never replayed. A terminal close ends the stream for these views.
 */
export class DisplayStreams {
  readonly #connect: (
    source: NativeViewerSource,
    options?: { readonly editing?: 1 },
  ) => WebSocketClient;
  readonly #retryDelay: (attempt: number) => number;
  readonly #entries = new Map<string, Entry>();
  readonly #autoWake = new Set<string>();
  #hostSnapshot: HostSnapshot | null = null;
  readonly #driverScopes = new Map<string, string>();
  readonly #targetDevices = new Map<string, string>();
  readonly #wakeDevices = new Map<string, string>();
  readonly #terminal = new Map<string, DisplaySnapshot>();
  #connections = 0;
  #suspended = false;
  #diagnostic: ((record: DisplayClientDiagnostic) => void) | undefined;

  constructor(options: {
    readonly connect: (
      source: NativeViewerSource,
      options?: { readonly editing?: 1 },
    ) => WebSocketClient;
    readonly retryDelay?: (attempt: number) => number;
    readonly diagnostic?: (record: DisplayClientDiagnostic) => void;
  }) {
    this.#connect = options.connect;
    this.#diagnostic = options.diagnostic;
    this.#retryDelay = options.retryDelay ?? defaultRetryDelay;
  }

  syncDevices(snapshot: HostSnapshot): void {
    const previous = this.#hostSnapshot;
    this.#hostSnapshot = snapshot;
    if (
      previous &&
      (snapshot.session !== "authenticated" ||
        snapshot.user?.id !== previous.user?.id ||
        snapshot.deploymentId !== previous.deploymentId)
    ) {
      this.invalidate(() => false);
      this.#autoWake.clear();
      this.#wakeDevices.clear();
    }
    if (previous?.machines === snapshot.machines) return;
    const next = new Map<string, string>();
    const changed = new Set<string>();
    for (const machine of snapshot.machines) {
      const key = deviceDriverKey(machine);
      if (!key || !machine.capabilities) continue;
      next.set(machine.id, key);
      if (captureRefused(machine)) changed.add(machine.id);
      if (this.#driverScopes.has(machine.id) && this.#driverScopes.get(machine.id) !== key)
        changed.add(machine.id);
    }
    for (const id of this.#driverScopes.keys()) if (!next.has(id)) changed.add(id);
    if (changed.size) {
      for (const [source, id] of this.#wakeDevices)
        if (changed.has(id)) {
          this.#autoWake.delete(source);
          this.#wakeDevices.delete(source);
        }
      for (const entry of this.#entries.values()) {
        const machine = this.#targetMachine(entry.target);
        if (machine && changed.has(machine.id)) this.cancelAutoWake(entry.target.source);
      }
      this.invalidate((target) => {
        const machine = this.#targetMachine(target);
        return !changed.has(
          this.#targetDevices.get(computerDisplayTargetKey(target)) ?? machine?.id ?? "",
        );
      });
    }
    for (const entry of this.#entries.values()) {
      const machine = this.#targetMachine(entry.target);
      if (
        machine &&
        machine.phoneDisplay !==
          previous?.machines.find(({ id }) => id === machine.id)?.phoneDisplay
      )
        this.#set(entry, {});
    }
    this.#driverScopes.clear();
    for (const [id, key] of next) this.#driverScopes.set(id, key);
  }

  #targetMachine(target: ComputerDisplayTarget): MachineSummary | undefined {
    return this.#hostSnapshot?.machines.find((machine) => {
      const source = target.source;
      return source.kind === "task-session"
        ? machine.computerUse?.sessions.some((session) => session.sessionId === source.sessionId)
        : machine.computerUse?.ownerViews?.some(
            (view) => view.viewId === source.viewId && view.generation === source.generation,
          );
    });
  }

  setDiagnostic(diagnostic: (record: DisplayClientDiagnostic) => void): void {
    this.#diagnostic = diagnostic;
  }

  #log(entry: Entry, record: DisplayClientDiagnostic): void {
    if (!this.#diagnostic) return;
    const source = entry.target.source;
    try {
      this.#diagnostic({
        ...(entry.connection ? { connection: entry.connection.id } : {}),
        ...record,
        ...(source.kind === "task-session"
          ? { kind: source.kind, sessionId: source.sessionId }
          : { kind: source.kind, viewId: source.viewId, generation: source.generation }),
      });
    } catch {
      /* Diagnostic sinks cannot change transport behavior. */
    }
  }

  /** Explicit Open alone grants a one-use wake intent; retention and reconnect never arm it. */
  armAutoWake(source: NativeViewerSource): void {
    if (source.kind !== "owner-view") return;
    const key = displaySourceKey(source);
    const machine = this.#targetMachine({ scope: "", source });
    if (machine?.phoneDisplay) {
      if (!machine.phoneDisplay.wake || machine.phoneDisplay.view.state !== "ready") return;
      this.#wakeDevices.set(key, machine.id);
    }
    this.#autoWake.add(key);
    if (this.#autoWake.size > 256) this.#autoWake.delete(this.#autoWake.values().next().value!);
    for (const entry of this.#entries.values()) {
      if (
        (entry.target.source.kind === "owner-view" ? displaySourceKey(entry.target.source) : "") !==
        key
      )
        continue;
      this.#autoWake.delete(key);
      if (entry.snapshot.connection === "closed") {
        this.#terminal.delete(entry.key);
        this.#close(entry);
        entry.snapshot = emptySnapshot;
        entry.autoWake = true;
        this.#open(entry);
        return;
      }
      entry.autoWake = true;
      this.#maybeAutoWake(entry);
      break;
    }
  }

  cancelAutoWake(source: NativeViewerSource): void {
    if (source.kind !== "owner-view") return;
    this.#autoWake.delete(displaySourceKey(source));
    this.#wakeDevices.delete(displaySourceKey(source));
    for (const entry of this.#entries.values())
      if (
        (entry.target.source.kind === "owner-view" ? displaySourceKey(entry.target.source) : "") ===
        displaySourceKey(source)
      )
        entry.autoWake = false;
  }

  #maybeAutoWake(entry: Entry): void {
    if (!entry.autoWake || !entry.snapshot.display || entry.snapshot.connection !== "open") return;
    entry.autoWake = false;
    if (entry.snapshot.power === "available") this.#power(entry, "wake");
  }

  retain(target: ComputerDisplayTarget): DisplayLease {
    const key = computerDisplayTargetKey(target);
    const autoWake = this.#autoWake.delete(
      target.source.kind === "owner-view" ? displaySourceKey(target.source) : "",
    );
    if (autoWake) this.#terminal.delete(key);
    let entry = this.#entries.get(key);
    if (!entry) {
      entry = {
        key,
        target,
        leases: new Set(),
        connection: null,
        timer: null,
        attempt: 0,
        snapshot: this.#terminal.get(key) ?? emptySnapshot,
        held: new Set(),
        holder: null,
        holderSequence: -1,
        inputSequence: 0,
        disposed: false,
        autoWake,
        macWindow: null,
      };
      this.#entries.set(key, entry);
    }
    const machine = this.#targetMachine(target);
    if (machine) this.#targetDevices.set(key, machine.id);
    const current = entry;
    const lease: LeaseState = {
      editingMessages: new Set(),
      frames: new Set(),
      listeners: new Set(),
      maxLongSide: null,
    };
    current.leases.add(lease);
    if (!current.connection && !current.timer && current.snapshot.connection !== "closed")
      this.#open(current);
    // A new socket starts with the Host's replay; a joining view only sees frames
    // still to come, and a still screen sends none.
    else if (current.leases.size > 1) this.#requestKeyframe(current);
    let released = false;
    return {
      getSnapshot: () => current.snapshot,
      subscribe: (listener) => {
        if (!released) lease.listeners.add(listener);
        return () => lease.listeners.delete(listener);
      },
      onFrame: (listener) => {
        if (!released) lease.frames.add(listener);
        return () => lease.frames.delete(listener);
      },
      onEditingMessage: (listener) => {
        if (!released) lease.editingMessages.add(listener);
        return () => lease.editingMessages.delete(listener);
      },
      power: (action) => !released && this.#power(current, action),
      resetInput: () => {
        // Never another view's press; with none held a reset only releases
        // what this viewer may still hold at the Host.
        if (!released && (current.holder === null || current.holder === lease))
          this.#resetInput(current);
      },
      input: (geometry, events, onSequence, options) => {
        if (released || (current.holder !== null && current.holder !== lease)) return false;
        const sent = this.#input(current, geometry, events, onSequence, options);
        if (!sent) return false;
        for (const event of events) trackHeldDisplayInput(current.held, event);
        current.holder = current.held.size > 0 ? lease : null;
        current.holderSequence = current.inputSequence - 1;
        return true;
      },
      viewport: (maxLongSide) => {
        if (released || !Number.isFinite(maxLongSide)) return;
        lease.maxLongSide = Math.min(1920, Math.max(320, Math.round(maxLongSide)));
        this.#viewport(current);
      },
      requestKeyframe: () => {
        if (!released) this.#requestKeyframe(current);
      },
      release: () => {
        if (released) return;
        released = true;
        if (current.holder === lease) this.#resetInput(current);
        current.leases.delete(lease);
        lease.frames.clear();
        lease.editingMessages.clear();
        lease.listeners.clear();
        const connection = current.connection;
        if (connection) {
          for (const credit of connection.credits) credit.holders.delete(lease);
          this.#acknowledge(current, connection);
        }
        if (current.leases.size > 0 || current.disposed) return;
        this.#close(current);
        if (this.#entries.get(key) === current) {
          this.#entries.delete(key);
          this.#targetDevices.delete(key);
        }
      },
    };
  }

  /**
   * A Mac window's socket is control only: the Home sends its picture over the media plane, so
   * the socket carries no frames, keyframe requests, viewport or acknowledgements. A task's
   * session names its window by app; an owner view says what it shows once the Host lists it.
   */
  #macWindow(entry: Entry): boolean {
    if (entry.macWindow !== null) return entry.macWindow;
    const source = entry.target.source;
    if (source.kind === "task-session") return (entry.macWindow = source.appKey !== undefined);
    const view = this.#hostSnapshot?.machines
      .flatMap((machine) => machine.computerUse?.ownerViews ?? [])
      .find((view) => view.viewId === source.viewId && view.generation === source.generation);
    return view ? (entry.macWindow = view.target.kind === "app") : false;
  }

  #viewport(entry: Entry): void {
    const connection = entry.connection;
    if (!connection || connection.socket.readyState !== 1 || this.#macWindow(entry)) return;
    const requested = [...entry.leases].flatMap((lease) =>
      lease.maxLongSide === null ? [] : [lease.maxLongSide],
    );
    if (!requested.length) return;
    connection.socket.send(
      JSON.stringify({
        type: "display.viewport",
        maxLongSide: Math.max(320, ...requested),
      }),
    );
  }

  /** Only an explicit user action restarts a terminal source. */
  reopen(target: ComputerDisplayTarget): void {
    const key = computerDisplayTargetKey(target);
    this.#terminal.delete(key);
    const entry = this.#entries.get(key);
    if (!entry || entry.snapshot.connection !== "closed") return;
    this.#close(entry);
    entry.snapshot = emptySnapshot;
    this.#open(entry);
  }

  /**
   * Closes every stream whose reader, Deployment or phone no longer matches.
   * Its views read it as access ended, so their pictures leave the screen.
   */
  invalidate(allowed: (target: ComputerDisplayTarget) => boolean): void {
    for (const [key, entry] of this.#entries) {
      if (allowed(entry.target)) continue;
      this.cancelAutoWake(entry.target.source);
      this.#targetDevices.delete(key);
      this.#entries.delete(key);
      entry.disposed = true;
      this.#close(entry, "source-invalidated");
      this.#set(entry, {
        ...emptySnapshot,
        connection: "closed",
        closeCode: displayViewerCloseCodes.accessEnded,
      });
    }
  }

  /**
   * While the app is hidden nobody reads a picture, so no stream holds a
   * socket: each lets its socket go and keeps its views and their last
   * picture, and showing the app opens them all again.
   */
  suspend(suspended: boolean): void {
    if (this.#suspended === suspended) return;
    this.#suspended = suspended;
    if (suspended) {
      this.#autoWake.clear();
      this.#wakeDevices.clear();
    }
    for (const entry of this.#live()) {
      if (suspended) this.#pause(entry, "page-hidden");
      else {
        this.#log(entry, { transition: "retain", reason: "visible" });
        this.#open(entry);
      }
    }
  }

  /**
   * A network change leaves every socket suspect, and a dead one may never
   * report its close: each stream replaces its own at once, keeping its views.
   */
  reconnect(): void {
    for (const entry of this.#live()) {
      this.#pause(entry, "socket");
      this.#open(entry);
    }
  }

  #live(): Entry[] {
    return [...this.#entries.values()].filter(
      (entry) => !entry.disposed && entry.leases.size > 0 && entry.snapshot.connection !== "closed",
    );
  }

  /** The socket goes, input and credit with it as any transient close; the views stay. */
  #pause(entry: Entry, reason: DisplayClientDiagnostic["reason"]): void {
    this.#log(entry, { transition: "release", reason });
    this.#close(entry, reason);
    this.#forgetHeld(entry);
    entry.attempt = 0;
    this.#set(entry, { connection: "connecting", input: "unavailable" });
  }

  dispose(): void {
    this.invalidate(() => false);
    this.#autoWake.clear();
    this.#wakeDevices.clear();
    this.#targetDevices.clear();
    this.#driverScopes.clear();
    this.#hostSnapshot = null;
  }

  #open(entry: Entry): void {
    entry.timer = null;
    if (this.#suspended) return;
    let socket: WebSocketClient;
    try {
      socket =
        entry.target.editing === 1
          ? this.#connect(entry.target.source, { editing: 1 })
          : this.#connect(entry.target.source);
    } catch {
      this.#retry(entry);
      return;
    }
    socket.binaryType = "arraybuffer";
    const connection: Connection = {
      id: this.#connections++,
      confirmed: false,
      socket,
      credits: [],
      sequence: -1,
      generation: 0,
      replayThrough: null,
      replayRestarts: false,
      keyframe: null,
      framed: false,
    };
    entry.connection = connection;
    this.#set(entry, { connection: "connecting", closeCode: null, keyframeFailed: false });
    socket.addEventListener("open", () => {
      if (entry.connection === connection) {
        this.#log(entry, { transition: "socket-open" });
        this.#set(entry, { connection: "open" });
        this.#viewport(entry);
      }
    });
    socket.addEventListener("message", ({ data }) => {
      if (entry.connection !== connection) return;
      let received: Received;
      try {
        received = read(connection, data);
      } catch (error) {
        this.#log(entry, {
          transition: "protocol-violation",
          reason: error instanceof DisplayOrderingError ? "out-of-order" : "invalid-message",
          ...(error instanceof DisplayOrderingError ? error.details : {}),
        });
        this.#drop(entry, connection, displayViewerCloseCodes.protocolViolation);
        connection.socket.close(
          displayViewerCloseCodes.protocolViolation,
          "Invalid display message",
        );
        return;
      }
      if (received.kind === "frame") {
        // A Mac window's picture is the media plane's: its control socket owes no credit.
        if (this.#macWindow(entry)) return;
        connection.framed = true;
        if (received.header.key) this.#keyframeArrived(entry, connection);
        this.#deliver(entry, connection, received);
      } else if (received.message.type === "display.state") {
        connection.confirmed = true;
        if (received.message.state === "live") entry.attempt = 0;
        if (received.message.replayThrough !== undefined) {
          connection.replayThrough = received.message.replayThrough;
          connection.replayRestarts = true;
        }
        // The Host ends the person lane on a new picture or when the stream
        // stops being live, releasing whatever this viewer held.
        const previous = entry.snapshot.display;
        // Which state the Host said, and when: names a passing state in the next run's log.
        if (
          previous?.state !== received.message.state ||
          previous.reason !== received.message.reason
        )
          this.#log(entry, {
            transition: "display-state",
            displayState: received.message.state,
            ...(received.message.reason ? { displayReason: received.message.reason } : {}),
            framed: connection.framed,
          });
        if (
          received.message.state !== "live" ||
          (previous !== null && previous.generation !== received.message.generation)
        )
          this.#forgetHeld(entry);
        this.#set(entry, { display: received.message });
        this.#maybeAutoWake(entry);
      } else if (received.message.type !== "display.power.result") {
        // As at the Host: a refused latest batch from the holder leaves no press.
        if (
          received.message.type === "display.input.result" &&
          received.message.outcome !== "dispatched" &&
          entry.holder !== null &&
          received.message.sequence === entry.holderSequence
        )
          this.#forgetHeld(entry);
        if (
          entry.target.editing === 1 &&
          entry.snapshot.display?.editingVersion === 1 &&
          entry.snapshot.input === "available"
        )
          for (const lease of entry.leases)
            for (const listener of lease.editingMessages) listener(received.message);
      }
    });
    socket.addEventListener("close", ({ code, reason }) => {
      const parsed = DisplayClientDiagnosticSchema.shape.socketReason.safeParse(reason);
      this.#log(entry, {
        transition: "socket-close",
        connection: connection.id,
        code,
        socketReason: parsed.success ? parsed.data : "unrecognized",
      });
      if (entry.connection === connection) this.#drop(entry, connection, code);
    });
  }

  /**
   * The socket is gone, and input and every credit it carried with it. Only
   * a transient close is retried; a terminal one is kept to say how it ended.
   */
  #drop(entry: Entry, connection: Connection, code: number): void {
    entry.autoWake = false;
    if (entry.connection === connection) entry.connection = null;
    stopKeyframeRequests(connection);
    this.#forgetHeld(entry);
    if (isRetryableDisplayViewerClose(code)) {
      this.#set(entry, { closeCode: code, input: "unavailable" });
      this.#retry(entry);
    } else this.#set(entry, { connection: "closed", closeCode: code, input: "unavailable" });
  }

  #retry(entry: Entry): void {
    if (entry.disposed || entry.leases.size === 0 || this.#suspended) return;
    const delayMs = this.#retryDelay(entry.attempt++);
    this.#log(entry, {
      transition: "retry-scheduled",
      reason: "socket",
      delayMs,
      attempt: entry.attempt,
    });
    entry.timer = setTimeout(() => this.#open(entry), delayMs);
    this.#set(entry, { connection: "waiting" });
  }

  #close(entry: Entry, reason: DisplayClientDiagnostic["reason"] = "last-viewer"): void {
    entry.autoWake = false;
    if (entry.timer) {
      this.#log(entry, { transition: "retry-cancelled", reason });
      clearTimeout(entry.timer);
    }
    entry.timer = null;
    if (entry.holder) this.#resetInput(entry);
    const connection = entry.connection;
    entry.connection = null;
    if (!connection) return;
    stopKeyframeRequests(connection);
    connection.socket.close(1000, "Display viewer closed");
  }

  #requestKeyframe(entry: Entry): void {
    const connection = entry.connection;
    if (
      !connection ||
      connection.socket.readyState !== 1 ||
      connection.keyframe ||
      this.#macWindow(entry)
    )
      return;
    connection.keyframe = { attempts: 1, timer: null };
    send(connection, { type: "display.keyframe" });
    this.#scheduleKeyframeRequest(entry, connection);
  }

  /**
   * The Host coalesces keyframe requests and rate-limits them after a replay,
   * so one may go unanswered: it is asked again each interval while the stream
   * is live, and only time spent live counts toward giving up.
   */
  #scheduleKeyframeRequest(entry: Entry, connection: Connection): void {
    const request = connection.keyframe;
    if (!request) return;
    request.timer = setTimeout(() => {
      request.timer = null;
      if (entry.connection !== connection || connection.keyframe !== request) return;
      if (entry.snapshot.display?.state === "live") {
        if (request.attempts >= keyframeRequests) {
          this.#set(entry, { keyframeFailed: true });
          return;
        }
        request.attempts += 1;
        send(connection, { type: "display.keyframe" });
      }
      this.#scheduleKeyframeRequest(entry, connection);
    }, displayRefreshCoalescingMs);
  }

  #keyframeArrived(entry: Entry, connection: Connection): void {
    stopKeyframeRequests(connection);
    if (entry.snapshot.keyframeFailed) this.#set(entry, { keyframeFailed: false });
  }

  #deliver(
    entry: Entry,
    connection: Connection,
    { header, payload, replayed, replayWindow }: Extract<Received, { kind: "frame" }>,
  ): void {
    const credit: Credit = { sequence: header.sequence, holders: new Set() };
    connection.credits.push(credit);
    for (const lease of entry.leases) if (lease.frames.size > 0) credit.holders.add(lease);
    for (const lease of credit.holders) {
      const frame: DisplayFrame = {
        connection: connection.id,
        header,
        payload,
        replayed,
        replayWindow,
        done: () => {
          if (credit.holders.delete(lease)) this.#acknowledge(entry, connection);
        },
      };
      for (const listener of lease.frames) listener(frame);
    }
    this.#acknowledge(entry, connection);
  }

  #acknowledge(entry: Entry, connection: Connection): void {
    while (connection.credits[0]?.holders.size === 0) {
      const credit = connection.credits.shift()!;
      if (entry.connection === connection && connection.socket.readyState === 1)
        send(connection, { type: "display.ack", sequence: credit.sequence });
    }
  }

  #forgetHeld(entry: Entry): void {
    entry.held.clear();
    entry.holder = null;
  }

  #resetInput(entry: Entry): void {
    this.#forgetHeld(entry);
    const connection = entry.connection;
    if (!connection?.confirmed || connection.socket.readyState !== 1) return;
    try {
      send(connection, { type: "display.input-reset" });
    } catch {
      // A broken channel must release this source at the Home on close.
      connection.socket.close(
        displayViewerCloseCodes.tryAgain,
        "Display input reset could not be sent",
      );
    }
  }

  #power(entry: Entry, action: "wake" | "lock"): boolean {
    entry.autoWake = false;
    const display = this.#targetMachine(entry.target)?.phoneDisplay;
    if (display && !(action === "wake" ? display.wake : display.lock === true)) return false;
    const connection = entry.connection;
    if (entry.snapshot.power !== "available" || connection?.socket.readyState !== 1) return false;
    if (action === "lock") this.#forgetHeld(entry);
    send(connection, { type: "display.power", sequence: entry.inputSequence++, action });
    return true;
  }

  #input(
    entry: Entry,
    geometry: number,
    events: readonly DisplayInputEvent[],
    onSequence?: (sequence: number) => void,
    options?: { readonly atomic?: boolean; readonly inputDeadline?: number },
  ): boolean {
    const connection = entry.connection;
    if (
      entry.snapshot.input !== "available" ||
      connection?.socket.readyState !== 1 ||
      events.length === 0
    )
      return false;
    const parsed = events.map((event) => DisplayInputEventSchema.parse(event));
    const display = this.#targetMachine(entry.target)?.phoneDisplay;
    if (
      display &&
      (display.input.state !== "ready" ||
        parsed.some((event) => {
          switch (event.kind) {
            case "nav":
              return (
                !display.actions.includes("navigate") ||
                !display.navigationButtons.some(({ id }) => id === event.to)
              );
            case "scroll":
              return !display.actions.includes("scroll");
            case "pointer":
              return !display.actions.includes("tap");
            default:
              return !display.actions.includes("type");
          }
        }))
    )
      return false;
    if (
      parsed.some((event) => !["text", "pointer", "scroll", "nav"].includes(event.kind)) &&
      (entry.target.editing !== 1 || entry.snapshot.display?.editingVersion !== 1)
    )
      return false;
    const timeoutMs =
      options?.inputDeadline === undefined
        ? displayInputPatienceMs
        : Math.floor(options.inputDeadline - performance.now());
    if (timeoutMs <= 0) return false;
    const batches: string[] = [];
    let batch: DisplayInputEvent[] = [];
    const envelopeBytes = (sequence: number) =>
      utf8Encoder.encode(JSON.stringify(displayInputFrame(geometry, sequence, [], timeoutMs)))
        .byteLength;
    const serialize = (items: DisplayInputEvent[], sequence: number) =>
      JSON.stringify(
        DisplayViewerClientMessageSchema.parse(
          displayInputFrame(geometry, sequence, items, timeoutMs),
        ),
      );
    let batchSequence = entry.inputSequence;
    let batchBytes = envelopeBytes(batchSequence);
    for (const event of parsed) {
      const eventBytes = utf8Encoder.encode(JSON.stringify(event)).byteLength;
      const addedBytes = batch.length === 0 ? eventBytes : 1 + eventBytes;
      if (
        batch.length + 1 > maxDisplayInputEvents ||
        batchBytes + addedBytes > maxDisplayInputBytes
      ) {
        if (options?.atomic)
          throw new DisplayInputTooLargeError(
            "Dependent display input batch exceeds its single-batch limit.",
          );
        if (batch.length === 0)
          throw new DisplayInputTooLargeError("Display input event exceeds its byte limit.");
        batches.push(serialize(batch, batchSequence));
        batchSequence = entry.inputSequence + batches.length;
        const nextBytes = envelopeBytes(batchSequence) + eventBytes;
        if (nextBytes > maxDisplayInputBytes)
          throw new DisplayInputTooLargeError("Display input event exceeds its byte limit.");
        batch = [event];
        batchBytes = nextBytes;
      } else {
        batch.push(event);
        batchBytes += addedBytes;
      }
    }
    const last = serialize(batch, batchSequence);
    if (utf8Encoder.encode(last).byteLength > maxDisplayInputBytes)
      throw new DisplayInputTooLargeError("Display input event exceeds its byte limit.");
    batches.push(last);
    const first = entry.inputSequence;
    entry.inputSequence += batches.length;
    // Register all receipts before a socket can synchronously deliver an answer.
    for (let index = 0; index < batches.length; index++) onSequence?.(first + index);
    for (const batch of batches) connection.socket.send(batch);
    return true;
  }

  #set(entry: Entry, patch: Partial<DisplaySnapshot>): void {
    const next = { ...entry.snapshot, ...patch };
    const phone = this.#targetMachine(entry.target)?.phoneDisplay;
    entry.snapshot = {
      ...next,
      power:
        next.connection === "open" &&
        entry.connection?.confirmed === true &&
        next.display?.phoneOwnerControl === 1 &&
        (!phone || (phone.input.state === "ready" && (phone.wake || phone.lock === true))) &&
        next.display.reason !== "paused" &&
        !["stopped", "failed", "unsupported"].includes(next.display.state)
          ? "available"
          : "unavailable",
      input:
        next.connection === "open" &&
        entry.connection?.confirmed === true &&
        next.display?.sharedInput === 1 &&
        (!phone || phone.input.state === "ready") &&
        next.display.state === "live"
          ? "available"
          : "unavailable",
    };
    const listeners = [...entry.leases].flatMap((lease) => [...lease.listeners]);
    if (entry.snapshot.connection === "closed") {
      this.#terminal.set(entry.key, entry.snapshot);
      if (this.#terminal.size > 256) this.#terminal.delete(this.#terminal.keys().next().value!);
    }
    for (const listener of listeners) listener();
  }
}

class DisplayOrderingError extends Error {
  readonly details: Pick<
    DisplayClientDiagnostic,
    "previousSequence" | "incomingSequence" | "previousGeneration" | "incomingGeneration"
  >;
  constructor(details: DisplayOrderingError["details"]) {
    super("Display frames arrived out of order.");
    this.details = details;
  }
}

/** Parses one server message; anything unreadable or out of order ends the socket. */
function read(connection: Connection, data: unknown): Received {
  if (typeof data === "string") {
    if (data.length > maxServerTextCharacters)
      throw new Error("A display message exceeds its limit.");
    const message = DisplayViewerServerMessageSchema.parse(JSON.parse(data));
    return { kind: "message", message };
  }
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : null;
  if (!bytes) throw new Error("Unexpected display message.");
  const { header, payload } = decodeDisplayViewerFrame(bytes);
  // A replay resends cached frames under their own sequences: its first frame
  // may restart the count, and the count increases strictly from there.
  if (
    (header.sequence <= connection.sequence && !connection.replayRestarts) ||
    header.generation < connection.generation
  )
    throw new DisplayOrderingError({
      previousSequence: connection.sequence,
      incomingSequence: header.sequence,
      previousGeneration: connection.generation,
      incomingGeneration: header.generation,
    });
  connection.replayRestarts = false;
  connection.sequence = header.sequence;
  connection.generation = header.generation;
  const replayed = connection.replayThrough !== null && header.sequence < connection.replayThrough;
  const replayWindow =
    connection.replayThrough !== null && header.sequence <= connection.replayThrough;
  if (!replayed) connection.replayThrough = null;
  return { kind: "frame", header, payload, replayed, replayWindow };
}

function stopKeyframeRequests(connection: Connection): void {
  if (connection.keyframe?.timer) clearTimeout(connection.keyframe.timer);
  connection.keyframe = null;
}

export function displayInputFrame(
  geometry: number,
  sequence: number,
  events: readonly DisplayInputEvent[],
  timeoutMs = displayInputPatienceMs,
) {
  return { type: "display.input" as const, geometry, sequence, timeoutMs, events };
}

function send(connection: Connection, message: DisplayViewerClientMessage): void {
  connection.socket.send(JSON.stringify(DisplayViewerClientMessageSchema.parse(message)));
}

function defaultRetryDelay(attempt: number): number {
  const ceiling = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(attempt, 8));
  return Math.round(ceiling * (0.8 + Math.random() * 0.2));
}

const pools = new WeakMap<object, DisplayStreams>();
export function sharedDisplayStreams(
  hostClient: Pick<HostClient, "connectComputerDisplay" | "subscribeLifecycle"> &
    Partial<Pick<HostClient, "getSnapshot" | "subscribe">>,
  diagnostic?: (record: DisplayClientDiagnostic) => void,
): DisplayStreams {
  let pool = pools.get(hostClient);
  if (!pool) {
    const created = new DisplayStreams({
      connect: (source, options) => hostClient.connectComputerDisplay(source, options),
    });
    // The pool lives as long as its client, so the subscription does too.
    hostClient.subscribeLifecycle?.((event) => {
      if (event === "network") created.reconnect();
      else created.suspend(event === "background");
    });
    if (hostClient.getSnapshot) {
      created.syncDevices(hostClient.getSnapshot());
      hostClient.subscribe?.(() => created.syncDevices(hostClient.getSnapshot!()));
    }
    pools.set(hostClient, created);
    pool = created;
  }
  if (diagnostic) pool.setDiagnostic(diagnostic);
  return pool;
}

/**
 * The signed-in reader, Deployment, phone and exact live authority for this
 * view. Task replacement never changes an owner view into a task viewer. A
 * realtime reconnect keeps the scope: the display socket is admitted on its own.
 */
export function computerDisplayScope(
  snapshot: HostSnapshot,
  source: NativeViewerSource | null,
): string | null {
  if (!source || snapshot.session !== "authenticated" || !snapshot.user) return null;
  const machine = snapshot.machines.find(
    (candidate) =>
      canWatchComputer(candidate) &&
      !captureRefused(candidate) &&
      (source.kind === "task-session"
        ? candidate.computerUse?.sessions.some(
            (session) =>
              session.sessionId === source.sessionId &&
              (source.appKey === undefined
                ? session.display
                : // A task Watch names its app by the session's bounded key, on any OS.
                  !session.display &&
                  computerUseSessionApps(session).some(
                    (app) => computerUseSessionAppKey(app) === source.appKey,
                  )),
          )
        : candidate.computerUse?.ownerViews?.some(
            (view) =>
              view.viewId === source.viewId &&
              view.generation === source.generation &&
              view.state === "ready" &&
              Date.parse(view.expiresAt) > Date.now(),
          )),
  );
  return machine
    ? JSON.stringify([
        snapshot.deploymentId,
        snapshot.user.id,
        machine.id,
        source.kind === "task-session" ? (source.appKey ?? "main") : "owner",
        source.kind,
        source.kind === "task-session" ? source.sessionId : source.viewId,
        source.kind === "owner-view" ? source.generation : null,
        ...(machine.capabilities ? [deviceDriverKey(machine)] : []),
      ])
    : null;
}

function captureRefused(machine: MachineSummary): boolean {
  if (machine.phoneDisplay) {
    const { state, reason } = machine.phoneDisplay.view;
    return (
      state !== "ready" &&
      reason?.kind !== "driver-offline" &&
      reason?.kind !== "driver-asleep" &&
      reason?.kind !== "driver-stopped"
    );
  }
  return (
    machine.computerUse?.permissions?.screenRecording === "denied" ||
    machine.computerUse?.state === "permission-required"
  );
}

/** A temporary task binding gap does not withdraw the viewer's authority over its picture. */
export function computerDisplayAuthorityKey(
  snapshot: HostSnapshot,
  source: NativeViewerSource | null,
  machineId?: string | null,
): string | null {
  if (!source || snapshot.session !== "authenticated" || !snapshot.user) return null;
  if (source.kind === "owner-view") return computerDisplayScope(snapshot, source);
  const machine = snapshot.machines.find((machine) =>
    machineId
      ? machine.id === machineId
      : machine.computerUse?.sessions.some((session) => session.sessionId === source.sessionId),
  );
  if (machine?.capabilities) {
    if (captureRefused(machine)) return null;
    return JSON.stringify([
      snapshot.deploymentId,
      snapshot.user.id,
      machine.id,
      deviceDriverKey(machine),
    ]);
  }
  if (
    machine &&
    (captureRefused(machine) ||
      (machine.allowedModules && !machine.allowedModules.includes("integrations")) ||
      (machine.status === "online" && machine.computerUse === null))
  )
    return null;
  return JSON.stringify([snapshot.deploymentId, snapshot.user.id]);
}

/** The stream's state in the terms of the shared Watch words (`computerWatchStatus`). */
export function computerDisplayStatus(
  snapshot: DisplaySnapshot,
  phone = true,
): {
  readonly reason:
    | "screen-off"
    | "paused"
    | "ended"
    | "busy"
    | "locked"
    | DisplayUnavailableReason
    | "unsupported"
    | "capture-timeout"
    | "capture-failed"
    | "window-closed"
    | "minimized"
    | "permission-required"
    | "target-unavailable"
    | "sharing-stopped"
    | null;
  readonly retrying: boolean;
} {
  const display = snapshot.display;
  const say = (reason: ReturnType<typeof computerDisplayStatus>["reason"]) => ({
    reason,
    retrying: false,
  });
  if (snapshot.connection === "closed") {
    // The Host ends the stream with 1000 once it has said why, or because the session ended.
    if (snapshot.closeCode === displayViewerCloseCodes.ended)
      switch (display?.state) {
        case "stopped":
        case "failed":
        case "unsupported":
          break;
        default:
          return say("ended");
      }
    else if (snapshot.closeCode === displayViewerCloseCodes.accessEnded) return say("ended");
    else return say("display-failed");
  }
  switch (display?.state) {
    case undefined:
    case "starting":
    case "warming":
    case "live":
      if (snapshot.keyframeFailed) return say("display-failed");
      return { reason: null, retrying: snapshot.connection === "waiting" };
    case "protected":
      switch (display.reason) {
        case "paused":
        case "opensteer-app":
        case "target-unavailable":
          return say(display.reason);
        case "locked-screen":
          return say("locked");
        case "session-ended":
        case "owner-ended":
        case "owner-expired":
        case "owner-revoked":
          return say("ended");
        default:
          return say("protected");
      }
    case "screen-off":
    case "unsupported":
      return say(display.state);
    case "stopped":
      return say(display.reason === "projection-ended" ? "projection-ended" : "ended");
    case "failed":
      if (display.reason === "locked-screen") return say("locked");
      if (!phone && display.reason === "encoder-failed") return say("encoder-failed");
      if (
        display.reason === "capacity" ||
        display.reason === "capture-timeout" ||
        display.reason === "capture-failed" ||
        display.reason === "window-closed" ||
        display.reason === "minimized" ||
        display.reason === "target-unavailable" ||
        display.reason === "sharing-stopped"
      )
        return say(display.reason);
      return say(
        display.reason === "permission-required"
          ? phone
            ? "projection-permission"
            : "permission-required"
          : "display-failed",
      );
  }
}
