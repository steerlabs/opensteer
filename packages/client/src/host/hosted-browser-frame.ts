import {
  HostedBrowserEventSchema,
  type HostedBrowserCommand,
  type HostedBrowserEvent,
  type HostedBrowserShortcut,
} from "@opensteer/protocol/hosted-browser";
import { classifyClientFailure, hostUnanswered } from "../connections/operation-error.js";
import { HostClientRequestError } from "./client.js";
import { hostedIdentity, type HostedBrowserHome, type HostedOpen } from "./hosted-browser-home.js";

export type HostedPhase =
  | "idle"
  | "opening"
  | "waiting"
  | "growing"
  | "connecting"
  | "live"
  | "waking"
  | "reconnecting"
  | "sleeping"
  | "capacity"
  | "retrying"
  | "offline"
  | "updateRequired"
  | "viewerStopped"
  | "startFailed"
  | "signedOut"
  | "closed"
  | "ended";

export function hostedRetryMessage(phase: HostedPhase) {
  if (phase === "updateRequired") return "Check for updates and try again.";
  if (phase === "retrying") return "Can’t reach your browser right now. Opensteer keeps trying.";
  if (phase === "offline") return "Can’t reach your browser.";
  if (phase === "viewerStopped") return "The browser view keeps stopping.";
  if (phase === "startFailed") return "Your browser couldn't start.";
  return null;
}

export function hostedOpeningMessage(phase: HostedPhase) {
  return phase === "growing"
    ? "Getting more room for your browser. This takes about a minute."
    : "Opening your browser…";
}

export const hostedNoRoom =
  "No room for your browser right now. It opens by itself as soon as there is.";

export interface HostedPasskeysAdapter {
  available(): Promise<boolean>;
  perform(input: {
    readonly frameId: string;
    readonly requestId: string;
    readonly op: "create" | "get";
    readonly origin: string;
    readonly committedUrl: string;
    readonly rpId: string;
    readonly options: Record<string, unknown>;
    readonly timeoutMs: number;
  }): Promise<
    | { readonly responseJson: string }
    | { readonly errorName: string; readonly errorMessage?: string | undefined }
  >;
  cancel(input: {
    readonly frameId: string;
    readonly requestId?: string | undefined;
  }): Promise<void>;
}

interface FramePermit {
  readonly id?: string;
  release(): void;
  readonly holdScreen?: () => () => void;
}
export interface HostedFrameHost {
  /** Absent for the phone's native carrier. */
  readonly parent?: string;
  readonly permit?: (origin: string) => Promise<FramePermit>;
  readonly keys: HostedBrowserShortcut[];
  /** Confirm only after this piece is on disk. Never send the bytes to subscribers. */
  readonly downloadChunk?: (piece: Extract<HostedBrowserEvent, { t: "download-chunk" }>) => boolean;
  /** Only an app with a strip that follows browser-initiated selection. */
  readonly frontTab?: boolean;
  readonly presence?: () => Promise<boolean>;
  /** Entitled native desktop passkeys adapter; absent on web/older apps/watches. */
  readonly passkeys?: HostedPasskeysAdapter;
  /** Native hosts return the release for this video only. Independent of presence. */
  readonly holdScreen?: () => () => void;
  /** The only place a one-use address goes. Never a value in the store. */
  load(
    address: string,
    receive: (message: unknown) => void,
    recovered: () => void,
    terminated: () => void,
  ): void;
  post(command: HostedBrowserCommand): void;
  clear(): void;
}

type Reason = Extract<HostedBrowserEvent, { t: "open" }>["reason"] | "initial" | "waiting";
const minute = 60_000;
const handshakeMs = 10_000;
const admissionMs = 90_000;
const heldTicketMs = 45_000;
const waitingPauseMs = 150;
const waitingHeldMs = 1_000;
const slowRetryStepsMs = [5_000, 10_000, 15_000] as const;

/** One visible presentation. A pinned Watch cannot be promoted to an interactive open. */
export class HostedBrowserFrame {
  readonly #input: HostedOpen;
  readonly #home: HostedBrowserHome;
  readonly #phase: (phase: HostedPhase) => void;
  readonly #event: (event: HostedBrowserEvent) => void;
  readonly #reset: (startFailed: boolean) => void;
  #host: HostedFrameHost | undefined;
  #request: AbortController | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #heldUrl: { readonly url: URL; readonly expiresAt: number; readonly started: number } | undefined;
  #heldTimer: ReturnType<typeof setTimeout> | undefined;
  #pause = 1000;
  #waitingSince: number | undefined;
  #growing = false;
  #heartbeat: ReturnType<typeof setTimeout> | undefined;
  #admission: ReturnType<typeof setTimeout> | undefined;
  #startup: ReturnType<typeof setTimeout> | undefined;
  #remaining: number | undefined;
  #startedAt = 0;
  #refreshed = false;
  #losses = 0;
  #connectedAt = 0;
  #lastHere = -Infinity;
  #origin: string | undefined;
  #permit: FramePermit | undefined;
  #screenAwake = false;
  #frontTab = false;
  #downloadChunks = false;
  #passkeysAvailable = false;
  #passkeysNegotiated = false;
  #active: string | undefined;
  #playing: string | undefined;
  #releaseScreen: (() => void) | undefined;
  #generation = 0;
  #reason: Reason | undefined = "initial";
  #ready = false;
  #connected = false;
  #visible = false;
  #visibilityChanged = false;
  #focused = false;
  #terminal = false;
  #needsRetry = false;
  #slowRetry = false;
  #slowStep = 0;
  #networkOffline = false;
  #resume: string | undefined;
  constructor(
    input: HostedOpen,
    home: HostedBrowserHome,
    phase: (phase: HostedPhase) => void,
    event: (message: HostedBrowserEvent) => void,
    reset: (startFailed: boolean) => void,
  ) {
    this.#input = input;
    this.#home = home;
    this.#phase = (next) => {
      this.#growing = next === "growing";
      phase(next);
    };
    this.#event = event;
    this.#reset = reset;
    if (input.watch) this.#resume = hostedIdentity(input.tabId)?.id;
  }
  get watch() {
    return this.#input.watch;
  }
  get mounted() {
    return this.#host !== undefined;
  }
  get visible() {
    return this.#visible;
  }
  get frameId() {
    return this.#permit?.id;
  }
  get passkeys(): HostedPasskeysAdapter | undefined {
    return !this.watch && this.#passkeysNegotiated && this.#permit?.id
      ? this.#host?.passkeys
      : undefined;
  }
  mount(host: HostedFrameHost) {
    this.detach();
    this.#host = host;
    return () => {
      if (this.#host === host) this.detach();
    };
  }
  private clearHeld() {
    clearTimeout(this.#heldTimer);
    this.#heldTimer = undefined;
    this.#heldUrl = undefined;
  }
  private holdUrl(url: URL, started: number) {
    this.clearHeld();
    const now = Date.now();
    const expiresAt = Math.min(now + heldTicketMs, started + minute);
    const ttl = expiresAt - now;
    if (ttl <= 0) return;
    this.#heldUrl = { url, expiresAt, started };
    this.#heldTimer = setTimeout(() => {
      this.clearHeld();
    }, ttl);
    if (typeof this.#heldTimer === "object" && "unref" in this.#heldTimer) {
      (this.#heldTimer as { unref(): void }).unref();
    }
  }
  private pauseRetry() {
    clearTimeout(this.#retry);
    this.#retry = undefined;
  }
  private cancel() {
    this.#pause = 1000;
    this.#waitingSince = undefined;
    this.clearHeld();
    this.pauseRetry();
    this.#request?.abort();
    this.#request = undefined;
  }
  private stopVideo() {
    this.#playing = undefined;
    this.#releaseScreen?.();
    this.#releaseScreen = undefined;
  }
  private get screenHold() {
    return this.#permit?.holdScreen ?? this.#host?.holdScreen;
  }
  private video(message: HostedBrowserEvent) {
    if (!this.#screenAwake || this.#reason) return;
    if (message.t === "tabs") {
      if (this.#playing !== this.#active) this.stopVideo();
    } else if (message.t === "video-playing" && this.#visible) {
      // The shell can report a new video just before publishing the new active tab.
      if (message.on) {
        if (this.#playing !== message.tabId) this.stopVideo();
        this.#playing = message.tabId;
      } else if (message.tabId === this.#playing) this.stopVideo();
    } else if (
      message.t === "status" &&
      message.state !== "live" &&
      (!message.tabId || message.tabId === this.#playing)
    ) {
      this.stopVideo();
    }
    if (this.#playing && this.#playing === this.#active)
      this.#releaseScreen ??= this.screenHold?.();
  }
  private unload() {
    this.clearHeld();
    if (this.#permit?.id && this.#host?.passkeys)
      void this.#host.passkeys.cancel({ frameId: this.#permit.id }).catch(() => undefined);
    this.stopVideo();
    this.#active = undefined;
    this.#screenAwake = false;
    this.#downloadChunks = false;
    this.#passkeysAvailable = false;
    this.#passkeysNegotiated = false;
    this.#generation++;
    this.stopDeadline();
    this.stopHeartbeat();
    this.#connected = false;
    this.#ready = false;
    this.#origin = undefined;
    this.#host?.clear();
    this.#permit?.release();
    this.#permit = undefined;
    this.#reset(this.#needsRetry);
  }
  private detach() {
    if (!this.#host) return;
    this.stopAdmission();
    this.cancel();
    this.unload();
    this.#host = undefined;
    this.#refreshed = false;
    this.#visible = false;
    this.#networkOffline = false;
    if (!this.#needsRetry) {
      this.#slowRetry = false;
      this.#slowStep = 0;
      this.#reason = "initial";
      if (!this.#terminal) this.#phase("idle");
    }
  }
  network(online: boolean) {
    if (this.watch || this.#terminal) return;
    if (!online) {
      if (this.#networkOffline) return;
      this.#networkOffline = true;
      this.clearHeld();
      this.pauseRetry();
      if (this.#slowRetry && this.#origin && !this.#connected) {
        this.unload();
        this.#reason = "startup";
      }
      return;
    }
    const wasOffline = this.#networkOffline;
    this.#networkOffline = false;
    if (!this.#host || !this.#visible || this.#needsRetry) return;
    if (wasOffline && this.#slowRetry && this.#origin && !this.#connected) {
      this.unload();
      this.#reason = "startup";
    }
    if ((wasOffline && (this.#slowRetry || this.#reason)) || this.#retry !== undefined) {
      this.#slowStep = 0;
      this.pauseRetry();
      if (this.#reason && !this.#request) {
        if (this.#slowRetry && this.#origin && !this.#connected) this.unload();
        void this.open();
      }
    }
  }
  visibility(visible: boolean, focused: boolean, resume?: string) {
    if (this.#terminal || !this.#host) return;
    if (!this.watch && resume) {
      this.#resume = resume;
      this.stopAdmission();
    }
    focused = visible && focused && !this.watch;
    const shownNow = !this.#visible && visible;
    const changed = this.#visible !== visible || this.#focused !== focused;
    this.#visible = visible;
    this.#focused = focused;
    if (changed && this.#connected) this.#host.post({ t: "visibility", visible, focused });
    else if (changed && this.#ready) this.#visibilityChanged = true;
    if (!visible) {
      this.stopHeartbeat();
      if (this.#permit?.id && this.#host?.passkeys)
        void this.#host.passkeys.cancel({ frameId: this.#permit.id }).catch(() => undefined);
      this.stopAdmission();
      if (this.#startup !== undefined && this.#remaining !== undefined) {
        this.#remaining = Math.max(0, this.#remaining - (performance.now() - this.#startedAt));
        clearTimeout(this.#startup);
        this.#startup = undefined;
      }
      this.stopVideo();
      if (this.watch) this.cancel();
      else this.pauseRetry();
      // Before ready the sleeping document polls independently. It cannot
      // observe a panel hidden by its parent or receive a visibility message.
      if (this.watch && this.#origin && !this.#ready) {
        this.unload();
        this.#reason = "initial";
        this.#refreshed = false;
      } else if (!this.watch && this.#slowRetry && this.#origin && !this.#connected) {
        this.unload();
        this.#reason = "startup";
      }
      return;
    }
    // A read-only preview has no button. Opening it again is its next attempt.
    if (this.watch && changed && this.#needsRetry && this.#losses >= 3) return this.retry();
    if (this.#remaining !== undefined && this.#startup === undefined)
      this.startDeadline(this.#remaining);
    if (changed) this.presence();
    // On return, wait for a fresh answer before showing the time estimate.
    if (
      this.#reason &&
      !this.#origin &&
      !this.#retry &&
      !this.#slowRetry &&
      (this.#request || this.#growing)
    )
      this.#phase("opening");
    if (!this.watch && this.#heldUrl && !this.#request) {
      const held = this.#heldUrl;
      this.clearHeld();
      if (Date.now() < held.expiresAt) {
        const request = (this.#request = new AbortController());
        void this.admitUrl(held.url, held.started, request)
          .catch(() => {
            if (!request.signal.aborted && this.#visible && !this.#terminal) {
              if (this.#slowRetry) this.retrySlowly();
              else this.again("retrying");
            }
          })
          .finally(() => {
            if (this.#request === request) this.#request = undefined;
          });
        return;
      }
    }
    if (this.#slowRetry && shownNow) this.#slowStep = 0;
    if (
      this.#reason &&
      !this.#request &&
      !this.#retry &&
      !(!this.watch && this.#networkOffline && this.#reason !== "initial")
    ) {
      if (this.#slowRetry && this.#origin && !this.#connected) this.unload();
      void this.open();
    }
  }
  /**
   * Starts a single non-retrying admission request ahead of presentation (e.g.,
   * committed pointerdown or opening a task that owns an already-running browser).
   * Never mutates `#resume`, never loads an iframe while hidden, and never retries
   * if the user does not open.
   */
  preopen() {
    if (
      this.watch ||
      this.#terminal ||
      this.#visible ||
      this.#origin ||
      !this.#reason ||
      this.#request ||
      this.#retry ||
      this.#heldUrl
    )
      return;
    void this.open(true);
  }
  private stopHeartbeat() {
    clearTimeout(this.#heartbeat);
    this.#heartbeat = undefined;
  }
  private presence() {
    const host = this.#host;
    if (!this.#visible || !this.#connected || !host?.presence) return;
    const remaining = minute - (performance.now() - this.#lastHere);
    // After a brief occlusion the existing lease still sets the next deadline.
    this.#heartbeat ??= setTimeout(
      () => {
        this.#heartbeat = undefined;
        this.presence();
      },
      remaining > 0 ? remaining : minute,
    );
    if (remaining > 0) return;
    const generation = this.#generation;
    void host
      .presence()
      .then((here) => {
        if (
          !here ||
          !this.#visible ||
          !this.#connected ||
          generation !== this.#generation ||
          performance.now() - this.#lastHere < minute
        )
          return;
        this.#lastHere = performance.now();
        host.post({ t: "here" });
      })
      .catch(() => undefined);
  }
  signOut(closed = false) {
    if (this.#terminal) return;
    this.#terminal = true;
    this.#slowRetry = false;
    this.#slowStep = 0;
    this.stopAdmission();
    this.cancel();
    if (this.#connected) this.#host?.post({ t: "sign-out" });
    this.unload();
    this.#phase(closed ? "closed" : "signedOut");
  }
  retry() {
    if (this.#terminal) return;
    this.#losses = 0;
    this.#needsRetry = false;
    this.#slowRetry = false;
    this.#slowStep = 0;
    this.#refreshed = false;
    this.stopAdmission();
    this.stopDeadline();
    this.stopVideo();
    if (this.#request) {
      // Join the in-flight request instead of starting a second ticket or retry loop.
      this.pauseRetry();
      this.clearHeld();
      if (!this.#connected && this.#origin) this.unload();
      this.#reason = "initial";
      if (this.#visible && !this.#origin) this.#phase("opening");
      return;
    }
    this.cancel();
    if (!this.#connected && this.#origin) this.unload();
    this.#reason = "initial";
    if (this.#visible) void this.open();
  }
  send(command: HostedBrowserCommand) {
    if (
      (!this.#visible && command.t !== "passkey-cancel") ||
      !this.#connected ||
      this.watch ||
      !this.#host ||
      this.#terminal
    )
      return false;
    if (command.t === "select-tab" && command.tabId !== this.#active) {
      this.stopVideo();
      this.#active = undefined;
    }
    this.#host.post(command);
    return true;
  }
  private stopAdmission() {
    clearTimeout(this.#admission);
    this.#admission = undefined;
  }
  private requireRetry(phase: "viewerStopped" | "startFailed" | "offline" | "updateRequired") {
    this.stopAdmission();
    this.cancel();
    this.#slowRetry = false;
    this.#slowStep = 0;
    this.#needsRetry = true;
    this.#reason = undefined;
    this.unload();
    this.#phase(phase);
  }
  // The cloud tab is still there. Retire the whole local document before
  // asking for a fresh address, even if a probe was already in flight.
  private terminated() {
    if (this.#connected && performance.now() - this.#connectedAt >= 15_000) this.#losses = 0;
    if (++this.#losses >= 3) return this.requireRetry("viewerStopped");
    this.stopAdmission();
    this.cancel();
    this.unload();
    this.#slowRetry = false;
    this.#slowStep = 0;
    this.#refreshed = false;
    this.#reason = "initial";
    if (this.#losses === 1 && this.#visible) void this.open();
    else this.again("reconnecting", 1000);
  }
  private async open(speculative = false, retrying = false) {
    const initialHost = this.#host;
    if (
      (!speculative && (!initialHost || !this.#visible)) ||
      this.#terminal ||
      !this.#reason ||
      this.#request
    )
      return;
    if (this.watch && (!initialHost || !this.#resume)) return;
    const wasSlow = this.#slowRetry;
    // An unsent launch has a total budget. An existing page can outlast a
    // host change. Keep asking while it is visible, with a limit per call.
    if (!this.watch && !this.#resume && !speculative && !this.#slowRetry)
      this.#admission ??= setTimeout(() => this.requireRetry("offline"), admissionMs);
    const request = (this.#request = new AbortController());
    const started = Date.now();
    if (!speculative && !retrying && !this.#origin && this.#reason === "initial" && !this.#retry)
      this.#phase("opening");
    const deadline = setTimeout(() => {
      if (this.#request === request) {
        this.cancel();
        if (this.#visible && this.#host) {
          if (!this.watch && (this.#slowRetry || wasSlow)) this.retrySlowly();
          else this.again(this.watch ? "offline" : "retrying");
        }
      }
    }, minute);
    try {
      const answer = await this.#home.open(this.#input, request.signal);
      const host = this.#host;
      if (
        this.#request !== request ||
        request.signal.aborted ||
        this.#terminal ||
        (!speculative && host !== initialHost) ||
        (this.watch && !this.#visible)
      )
        return;
      if ("signedOut" in answer || "closed" in answer) {
        this.signOut("closed" in answer);
        return;
      }
      if ("asleep" in answer) {
        this.#slowRetry = false;
        this.#slowStep = 0;
        if (this.#visible && host) this.again("sleeping");
        return;
      }
      if ("waiting" in answer) {
        if (!this.#visible || !host) return;
        this.#slowRetry = false;
        this.#slowStep = 0;
        if (this.#reason === "initial") this.#reason = "waiting";
        if (answer.waiting === "full") {
          // Room comes when somebody else is done, so this wait has no end of its own.
          this.stopAdmission();
          this.again("capacity", 5000, false);
        } else if (!this.watch) {
          const phase = answer.waiting === "growing" ? "growing" : "waiting";
          const now = Date.now();
          this.#waitingSince ??= started;
          const withinFirstMinute = now - this.#waitingSince < minute;
          if (withinFirstMinute && now - started >= waitingHeldMs) {
            this.again(phase, waitingPauseMs, false);
          } else {
            this.again(phase);
          }
        } else this.again("waiting");
        return;
      }
      if (Date.now() - started >= minute) {
        if (this.#visible && host) {
          if (!this.watch && (this.#slowRetry || wasSlow)) this.retrySlowly();
          else this.again(this.watch ? "offline" : "retrying");
        }
        return;
      }
      const url = new URL(answer.url);
      if (
        url.username ||
        url.password ||
        url.hash ||
        (host?.parent && url.origin === host.parent) ||
        url.pathname.startsWith("/s/") ||
        !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))
      )
        throw new Error();
      if (!this.#visible || !host) {
        if (!this.watch && !this.#networkOffline) this.holdUrl(url, started);
        return;
      }
      await this.admitUrl(url, started, request);
    } catch (error) {
      const host = this.#host;
      if (
        !request.signal.aborted &&
        host &&
        (!speculative || this.#visible) &&
        (speculative || host === initialHost)
      ) {
        if (!this.watch) {
          if (
            error instanceof HostClientRequestError &&
            error.code === "runner_offline" &&
            error.reason === "incompatible-browser-reply"
          ) {
            this.requireRetry("updateRequired");
            return;
          }
          // After a wait or a lost run, the Home may be back before Account.
          // Keep a first refusal and protocol errors under the person's control.
          const resuming =
            this.#reason !== "initial" &&
            error instanceof HostClientRequestError &&
            error.code === "runner_offline" &&
            !error.reason;
          const unanswered = hostUnanswered(classifyClientFailure(error));
          if ((this.#slowRetry || wasSlow) && (unanswered || resuming)) {
            this.retrySlowly();
            return;
          }
          if (this.#resume && (unanswered || resuming)) {
            this.again("retrying");
            return;
          }
          if (this.#reason === "startup" && unanswered) {
            this.retrySlowly();
            return;
          }
          // A failed probe must not discard a shell still awaiting its first list.
          if (this.#reason === "unreachable") this.#phase("offline");
          else this.requireRetry("offline");
          return;
        }
        this.#reason ??= "initial";
        this.again("offline");
      }
    } finally {
      clearTimeout(deadline);
      if (this.#request === request) this.#request = undefined;
    }
  }
  private async admitUrl(source: URL, started: number, request: AbortController) {
    const host = this.#host;
    if (!host || this.#terminal) return;
    const url = new URL(source.href);
    if (host.parent && url.origin === host.parent) {
      this.requireRetry("offline");
      return;
    }
    if (url.origin === this.#origin) {
      if (this.#reason === "startup") {
        if (this.watch) {
          this.stopAdmission();
          this.#reason = undefined;
          this.#phase("offline");
          return;
        }
        this.retrySlowly(!this.#ready);
        return;
      }
      if (this.#reason === "unreachable") {
        this.again(this.watch ? "offline" : "retrying");
        return;
      }
    }
    // Change only the file at the end of the door's run directory.
    if (!url.pathname.endsWith("/browser.html"))
      url.pathname = url.pathname.replace(/[^/]*$/u, "browser.html");
    for (const key of ["parent", "tab", "pin", "entry", "resumeTab"]) url.searchParams.delete(key);
    if (host.parent) url.searchParams.set("parent", host.parent);
    if (this.#resume) url.searchParams.set("tab", this.#resume);
    if (this.watch) url.searchParams.set("pin", "1");
    const passkeysCheck =
      !this.watch && host.passkeys
        ? host.passkeys.available().catch(() => false)
        : Promise.resolve(false);
    const [permit, available] = await Promise.all([host.permit?.(url.origin), passkeysCheck]);
    const passkeysAvailable = Boolean(!this.watch && permit?.id && available);
    if (
      this.#terminal ||
      this.#host !== host ||
      this.#request !== request ||
      request.signal.aborted
    ) {
      permit?.release();
      return;
    }
    if (!this.#visible) {
      permit?.release();
      if (!this.watch && !this.#networkOffline && Date.now() - started < heldTicketMs)
        this.holdUrl(source, started);
      return;
    }
    if (!this.watch && this.#slowRetry && this.#networkOffline) {
      permit?.release();
      this.scheduleSlowRetry();
      return;
    }
    if (Date.now() - started >= minute) {
      permit?.release();
      if (!this.watch && this.#slowRetry) this.retrySlowly();
      else this.again(this.watch ? "offline" : "retrying");
      return;
    }
    this.clearHeld();
    this.#reason = undefined;
    this.#pause = 1000;
    this.#waitingSince = undefined;
    if (this.#origin) this.unload();
    this.#permit = permit;
    this.#passkeysAvailable = passkeysAvailable;
    const generation = ++this.#generation;
    this.#origin = url.origin;
    if (!this.#slowRetry) this.#phase("connecting");
    this.startDeadline();
    if (request && this.#request === request) this.#request = undefined;
    host.load(
      url.href,
      (value) => {
        if (generation !== this.#generation || this.#terminal) return;
        const parsed = HostedBrowserEventSchema.safeParse(value);
        if (parsed.success) this.receive(parsed.data);
      },
      () => {
        if (generation === this.#generation && this.#connected && this.#reason === "unreachable")
          this.recovered();
      },
      () => {
        if (generation === this.#generation && !this.#terminal) this.terminated();
      },
    );
  }
  private stopDeadline() {
    clearTimeout(this.#startup);
    this.#startup = undefined;
    this.#remaining = undefined;
  }
  private startDeadline(remaining = handshakeMs) {
    this.stopDeadline();
    this.#remaining = remaining;
    if (!this.#visible) return;
    const generation = this.#generation;
    this.#startedAt = performance.now();
    this.#startup = setTimeout(() => {
      if (this.#generation !== generation) return;
      if (this.#ready && !this.#connected) {
        if (!this.watch && this.#slowRetry) {
          this.retrySlowly();
          return;
        }
        this.reopen("startup");
        return;
      }
      // The script or the first list after connected never arrived. Discard
      // this inert frame so a new ticket can work.
      this.unload();
      if (this.#refreshed) {
        if (this.watch) {
          this.stopAdmission();
          this.#phase("offline");
          return;
        }
        this.retrySlowly();
        return;
      }
      this.#refreshed = true;
      this.reopen("startup");
    }, remaining);
  }
  private slowPauseMs() {
    const ceiling = slowRetryStepsMs[Math.min(this.#slowStep, slowRetryStepsMs.length - 1)]!;
    this.#slowStep = Math.min(this.#slowStep + 1, slowRetryStepsMs.length - 1);
    const sample = Math.min(1, Math.max(0, Math.random()));
    return Math.round(ceiling * (0.8 + sample * 0.2));
  }
  private scheduleSlowRetry() {
    this.#phase("retrying");
    if (!this.#visible || this.#terminal || this.#networkOffline) return;
    clearTimeout(this.#retry);
    const pause = this.slowPauseMs();
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      if (this.#origin && !this.#connected) this.unload();
      void this.open(false, true);
    }, pause);
  }
  private retrySlowly(unload = true) {
    this.stopAdmission();
    this.cancel();
    if (unload) this.unload();
    this.#slowRetry = true;
    this.#refreshed = true;
    this.#reason = "startup";
    this.scheduleSlowRetry();
  }
  private again(phase: HostedPhase, pause = this.#pause, grow = true) {
    this.#phase(phase);
    if (!this.#visible || this.#terminal || (!this.watch && this.#networkOffline)) return;
    if (grow && this.#resume && !this.watch) this.#pause = Math.min(pause * 2, 5000);
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      void this.open(false, true);
    }, pause);
  }
  private recovered() {
    this.stopAdmission();
    this.cancel();
    this.#slowRetry = false;
    this.#slowStep = 0;
    this.#reason = undefined;
    this.#phase("live");
  }
  private reopen(reason: Reason) {
    if (this.#reason === reason) return;
    this.stopVideo();
    this.cancel();
    this.#reason = reason;
    this.stopDeadline();
    if (reason === "session" || reason === "ended") {
      // A hidden frame may wait arbitrarily long for the next visible open.
      // Release a revoked document and its origin lease as soon as we know.
      this.unload();
    } else if (this.#origin && reason !== "unreachable") {
      this.#connected = false;
      this.stopHeartbeat();
      this.#reset(false);
    }
    this.#phase("reconnecting");
    if (this.#visible) {
      if (!this.watch && reason === "startup" && this.#networkOffline) this.retrySlowly();
      else void this.open();
    }
  }
  private receive(message: HostedBrowserEvent) {
    const host = this.#host;
    if (!host) return;
    if (
      this.watch &&
      ((message.t === "open" && (message.reason === "ended" || message.reason === "session")) ||
        (this.#connected && message.t === "status" && message.state === "ended"))
    ) {
      this.#terminal = true;
      this.cancel();
      this.unload();
      this.#phase("ended");
      return;
    }
    if (message.t === "open") {
      if (!this.watch && message.tabId) this.#resume = message.tabId;
      // Only a press in the current person document may replace a failed
      // frame on the same origin, including during automatic recovery.
      if (!this.watch && message.reason === "startup" && message.userRetry) {
        this.cancel();
        this.unload();
        this.retry();
        return;
      }
      if (!this.watch && message.reason === "startup" && this.#slowRetry) {
        this.retrySlowly();
        return;
      }
      this.reopen(message.reason);
      return;
    }
    if (message.t === "start_failed") {
      // A document can fail instead of ready. From connect on, only the port
      // (or its native equivalent) can end this attempt. Never retry on show.
      if (this.watch || (message.os === "browser" ? this.#ready : !this.#ready)) return;
      this.requireRetry("startFailed");
      return;
    }
    if (message.t === "asleep") {
      if (this.watch && !this.#ready && !this.#reason) {
        // The transparent shell polls its own session. Leave it mounted until ready.
        this.stopDeadline();
        this.#phase("sleeping");
      }
      return;
    }
    if (message.t === "ready") {
      if (this.#ready || this.#reason) return;
      if (!message.speaks.includes(1)) {
        if (!this.watch) this.requireRetry("updateRequired");
        return;
      }
      // The port handshake has its own deadline after a valid first signal.
      this.startDeadline();
      this.#ready = true;
      this.#visibilityChanged = false;
      host.post({
        os: "browser",
        t: "connect",
        v: 1,
        caps: {
          presence: !!host.presence,
          ...(!this.watch && host.frontTab ? { frontTab: true as const } : {}),
          ...(!this.watch && this.screenHold ? { screenAwake: true } : {}),
          ...(!this.watch && host.downloadChunk ? { downloadChunks: true as const } : {}),
          ...(!this.watch && this.#passkeysAvailable ? { passkeys: true as const } : {}),
        },
        keys: this.watch ? [] : host.keys,
        visible: this.#visible,
        focused: !this.watch && this.#focused,
      });
      return;
    }
    if (message.t === "connected") {
      if (!this.#ready || this.#connected) return;
      // The first list may arrive while the same document is still trying
      // its control link. Only replacement retires that handshake.
      if (this.#reason === "unreachable") {
        this.cancel();
        this.#reason = undefined;
      } else if (this.#reason) return;
      this.stopAdmission();
      // Connected alone cannot uncover a page. Give the first list its own
      // visible deadline, even when a probe cancelled the handshake timer.
      this.startDeadline();
      this.#connected = true;
      this.#connectedAt = performance.now();
      // The first list can take seconds. Reconcile what connect advertised
      // before presence or any queued work can reach the page.
      if (this.#visibilityChanged) {
        this.#visibilityChanged = false;
        host.post({ t: "visibility", visible: this.#visible, focused: this.#focused });
      }
      this.#downloadChunks =
        !this.watch &&
        !!host.downloadChunk &&
        !!message.caps.files &&
        !!message.caps.downloadChunks;
      this.#frontTab = !this.watch && !!host.frontTab && !!message.caps.frontTab;
      this.#screenAwake = !this.watch && !!this.screenHold && !!message.caps.screenAwake;
      this.#passkeysNegotiated = !this.watch && this.#passkeysAvailable && !!message.caps.passkeys;
      this.#phase(this.watch ? "waking" : "live");
      if (!this.watch) {
        const keys = host.keys.filter(
          ({ key, menu }) =>
            menu ||
            (key === "p"
              ? message.caps.print
              : ["+", "=", "-", "0"].includes(key)
                ? message.caps.zoom
                : true),
        );
        if (keys.length !== host.keys.length) host.post({ t: "keys", keys });
      }
      this.presence();
    }
    if (!this.#connected || (message.t === "front-tab" && !this.#frontTab)) return;
    if (message.t === "download-chunk") {
      const { tabId, id, i } = message;
      if (
        !this.#downloadChunks ||
        !this.#visible ||
        this.#reason ||
        this.#active !== tabId ||
        !host.downloadChunk
      )
        return;
      if (host.downloadChunk(message)) {
        if (message.receipt) host.post({ t: "download-receipt", tabId, id, i });
        if (message.last)
          this.#event({
            t: "download",
            tabId,
            id,
            name: message.name,
            state: "done",
            received: message.size,
            total: message.size,
          });
      }
      return;
    }
    if (message.t === "tabs") {
      this.stopDeadline();
      this.#refreshed = false;
      this.#slowRetry = false;
      this.#slowStep = 0;
      this.#active = message.tabs.find(
        (tab) => tab.id === message.active && !tab.popup && !tab.crashed,
      )?.id;
    }
    if (message.t === "status") {
      // A retained background scene can reconnect on its own. Its status
      // neither covers the selected page nor recovers its control link.
      if (message.tabId && this.#active && message.tabId !== this.#active) return;
      if (message.state === "live" && this.#reason === "unreachable") this.recovered();
      else this.#phase(message.state);
    }
    this.video(message);
    this.#event(message);
  }
}
